/**
 * 0.8 公开邀请，只推进到待审批。每个服务分区使用独立连接。
 * 仅受信宿主注入同步校验器。外部请求不得自报档案，不能直接调用管理方法。
 */
import { randomBytes, randomInt } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const 窗口 = 300_000;
const 邀请格式 = /^WB-[0-9a-f]{32}$/;
const 编号格式 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const 不可用 = Object.freeze({ status: "unavailable" });
const 合法 = (值, 格式) => typeof 值 === "string" && 格式.test(值);
const 固定权限 = Object.freeze(["dispatch", "status", "reply"]);
const 默认期限 = Object.freeze({ bindingUntil: null, timeoutMinutes: null });
function 合法期限(设置, now) {
  if (!设置 || Object.keys(设置).sort().join(",") !== "bindingUntil,timeoutMinutes") return false;
  const { bindingUntil: end, timeoutMinutes: minutes } = 设置;
  return (end === null || (Number.isSafeInteger(end) && end > now && end <= 253402300799999)) &&
    (minutes === null || (Number.isSafeInteger(minutes) && minutes > 0 && minutes <= 35791));
}

export function 公开邀请指令(inviteId) {
  if (!合法(inviteId, 邀请格式)) throw new TypeError("无效的公开邀请号");
  return "请只调用 Waybill 的 waybill_apply 申请绑定，inviteId 为 " + inviteId +
    "。报告申请状态、客户端编号和核对号，等待我在 DSH 批准。不要派单。";
}

export function 创建公开邀请服务({ db, 核对管理, 核对目标, 验证申请方, 时钟 = Date.now }) {
  if (![核对管理, 核对目标, 验证申请方, 时钟].every(f => typeof f === "function")) {
    throw new TypeError("缺少公开邀请的宿主校验器");
  }
  // 旧开发库未记录拟授予的期限，不能将旧申请解释为永久授权。
  const 列 = db.prepare("PRAGMA table_info(public_invites)").all().map(x => x.name);
  if (列.length && 列.join(",") !== "id,target,created,revision,state,until_ms,client,request,comparison,thread_id,binding_until,timeout_minutes,policy_rev,policy")
    throw new Error("公开邀请库版本不符，请保留原库");
  db.exec(`
    CREATE TABLE IF NOT EXISTS public_invites (
      id TEXT PRIMARY KEY, target TEXT NOT NULL, created INTEGER NOT NULL, revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('open','pending','cancelled','expired','rejected')),
      until_ms INTEGER NOT NULL, client TEXT, request TEXT, comparison TEXT,
      thread_id TEXT, binding_until INTEGER, timeout_minutes INTEGER,
      policy_rev INTEGER NOT NULL DEFAULT 1, policy TEXT NOT NULL DEFAULT 'dialog-v1' CHECK(policy='dialog-v1'),
      CHECK(binding_until IS NULL OR until_ms<=binding_until),
      CHECK(timeout_minutes IS NULL OR timeout_minutes BETWEEN 1 AND 35791),
      UNIQUE(client, request)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS one_open_invite ON public_invites(target)
      WHERE state IN ('open','pending');
    CREATE INDEX IF NOT EXISTS public_expiry ON public_invites(until_ms)
      WHERE state IN ('open','pending');
    CREATE TABLE IF NOT EXISTS public_attempts (
      client TEXT PRIMARY KEY, started INTEGER NOT NULL, attempts INTEGER NOT NULL
    ) STRICT;
  `);
  const 取 = db.prepare("SELECT * FROM public_invites WHERE id=?");
  const 过期 = db.prepare("UPDATE public_invites SET state='expired',thread_id=NULL WHERE state IN ('open','pending') AND until_ms<=?");
  const 记录 = db.prepare("SELECT * FROM public_invites WHERE client=? AND request=?");
  const 对象 = row => Object.freeze({ sessionId: row.target, createdAt: row.created, revision: row.revision });
  const 有效 = row => 核对目标(对象(row)) === true;
  function 事务(执行) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const now = 时钟();
      if (!Number.isSafeInteger(now) || now < 0) throw new Error("时钟不可用");
      过期.run(now);
      const result = 执行(now);
      db.exec("COMMIT");
      return result;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function 生成(owner, { sessionId, createdAt, revision }, 设置 = 默认期限) {
    if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 256 ||
        ![createdAt, revision].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    const target = Object.freeze({ sessionId, createdAt, revision });
    return 事务(now => {
      if (!合法期限(设置, now) || 核对管理(owner, target) !== true || 核对目标(target) !== true) return null;
      const inviteId = "WB-" + randomBytes(16).toString("hex");
      const deadline = Math.min(now + 窗口, 设置.bindingUntil ?? Infinity);
      const r = db.prepare(`INSERT INTO public_invites(id,target,created,revision,state,until_ms,binding_until,timeout_minutes)
        VALUES(?,?,?,?,'open',?,?,?) ON CONFLICT DO NOTHING`).run(inviteId, sessionId, createdAt, revision,
        deadline, 设置.bindingUntil, 设置.timeoutMinutes);
      return r.changes === 1 ? { inviteId, deadline, instruction: 公开邀请指令(inviteId), ...设置, actions: 固定权限 } : null;
    });
  }
  function 回执(row) {
    if (row.state !== "pending") return { status: row.state };
    if (!有效(row)) return 不可用;
    return { status: "pending", clientId: row.client, comparison: row.comparison, confirmBy: row.until_ms };
  }
  function 处理(peer, 输入) {
    if (!输入 || typeof 输入 !== "object" || Object.keys(输入).length !== 3) return 不可用;
    const { op, inviteId, requestId } = 输入;
    if (!["apply", "check"].includes(op) || !合法(inviteId, 邀请格式) || !合法(requestId, 编号格式)) return 不可用;
    return 事务(now => {
      const client = 验证申请方(peer, Object.freeze({ op, inviteId, requestId }));
      if (!合法(client, 编号格式)) return 不可用;
      const 原 = 记录.get(client, requestId);
      if (原) return 原.id === inviteId ? 回执(原) : 不可用;
      if (op === "check") return 不可用;
      // 同一已验证档案跨连接计数，避免不断换连接重置次数。
      const 计 = db.prepare("SELECT * FROM public_attempts WHERE client=?").get(client);
      if (!计 || now >= 计.started + 60_000) {
        db.prepare("INSERT OR REPLACE INTO public_attempts VALUES(?,?,1)").run(client, now);
      } else {
        if (计.attempts >= 5) return 不可用;
        db.prepare("UPDATE public_attempts SET attempts=attempts+1 WHERE client=?").run(client);
      }
      const row = 取.get(inviteId);
      if (!row || row.state !== "open" || !有效(row)) return 不可用;
      const comparison = String(randomInt(1_000_000)).padStart(6, "0");
      const r = db.prepare(`UPDATE public_invites SET state='pending',client=?,request=?,comparison=?,thread_id=?,until_ms=?
        WHERE id=? AND state='open' AND until_ms>?`).run(client, requestId, comparison, peer.threadId ?? null,
        Math.min(now + 窗口, row.binding_until ?? Infinity), inviteId, now);
      return r.changes === 1 ? 回执(取.get(inviteId)) : 不可用;
    });
  }
  // 列表仅供宿主投影。失效目标仍可撤销原邀请，不能借此激活目标或批准申请。
  function 快照(row) {
    return { ...对象(row), inviteId: row.id, status: row.state, deadline: row.until_ms,
      requestId: row.request, clientId: row.client, comparison: row.comparison, threadId: row.thread_id,
      bindingUntil: row.binding_until, timeoutMinutes: row.timeout_minutes, policyRevision: row.policy_rev,
      actions: 固定权限 };
  }
  function 改期(owner, 原页, 设置) {
    return 事务(now => {
      if (!合法期限(设置, now)) return null;
      const row = 取.get(原页.inviteId);
      if (!row || !["open", "pending"].includes(row.state) || !isDeepStrictEqual(快照(row), 原页) ||
          核对管理(owner, 对象(row)) !== true || !有效(row)) return null;
      // 改期只允许缩短当前窗口，延长拟授权时间不能重新打开邀请或审批。
      const deadline = Math.min(row.until_ms, 设置.bindingUntil ?? Infinity);
      db.prepare(`UPDATE public_invites SET binding_until=?,timeout_minutes=?,until_ms=?,policy_rev=policy_rev+1
        WHERE id=?`).run(设置.bindingUntil, 设置.timeoutMinutes, deadline, row.id);
      return { status: "updated", ...设置, deadline };
    });
  }
  function 列出(owner) {
    const now = 时钟();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("时钟不可用");
    const rows = db.prepare(`SELECT * FROM public_invites WHERE state IN ('open','pending')
      AND until_ms>? ORDER BY rowid`).all(now);
    if (rows.some(row => 核对管理(owner, 对象(row)) !== true)) return null;
    return rows.map(快照);
  }
  function 管理(owner, inviteId, 操作 = "view", 原请求 = null, 原页) {
    if (!合法(inviteId, 邀请格式)) return null;
    return 事务(() => {
      const row = 取.get(inviteId);
      if (!row || 核对管理(owner, 对象(row)) !== true) return null;
      if (操作 === "view") {
        if (row.state === "pending" && !有效(row)) return null;
        return { ...对象(row), inviteId, requestId: row.request, ...回执(row) };
      }
      if ((原页 !== undefined && !isDeepStrictEqual(原页, 快照(row))) ||
          原请求 !== row.request || !(操作 === "cancel" && row.state === "open" ||
          操作 === "reject" && row.state === "pending")) return null;
      const status = 操作 === "cancel" ? "cancelled" : "rejected";
      db.prepare("UPDATE public_invites SET state=?,thread_id=NULL WHERE id=?").run(status, inviteId);
      return { status };
    });
  }
  // 只在同一宿主内互斥旧入口。与事务内的过期条件一致，不因读列表而写库。
  function 占用() {
    const now = 时钟();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("时钟不可用");
    return new Set(db.prepare("SELECT target FROM public_invites WHERE state IN ('open','pending') AND until_ms>?")
      .all(now).map(row => row.target));
  }
  return Object.freeze({ 生成, 处理, 管理, 占用, 列出, 改期 });
}

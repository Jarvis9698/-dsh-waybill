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

export function 公开邀请指令(inviteId) {
  if (!合法(inviteId, 邀请格式)) throw new TypeError("无效的公开邀请号");
  return "请只调用 Waybill 的 waybill_apply 申请绑定，inviteId 为 " + inviteId +
    "。报告申请状态、客户端编号和核对号，等待我在 DSH 批准。不要派单。";
}

export function 创建公开邀请服务({ db, 核对管理, 核对目标, 验证申请方, 时钟 = Date.now }) {
  if (![核对管理, 核对目标, 验证申请方, 时钟].every(f => typeof f === "function")) {
    throw new TypeError("缺少公开邀请的宿主校验器");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS public_invites (
      id TEXT PRIMARY KEY, target TEXT NOT NULL, created INTEGER NOT NULL, revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('open','pending','cancelled','expired','rejected')),
      until_ms INTEGER NOT NULL, client TEXT, request TEXT, comparison TEXT,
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
  const 过期 = db.prepare("UPDATE public_invites SET state='expired' WHERE state IN ('open','pending') AND until_ms<=?");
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
  function 生成(owner, { sessionId, createdAt, revision }) {
    if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 256 ||
        ![createdAt, revision].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    const target = Object.freeze({ sessionId, createdAt, revision });
    return 事务(now => {
      if (核对管理(owner, target) !== true || 核对目标(target) !== true) return null;
      const inviteId = "WB-" + randomBytes(16).toString("hex");
      const deadline = now + 窗口;
      const r = db.prepare(`INSERT INTO public_invites(id,target,created,revision,state,until_ms)
        VALUES(?,?,?,?,'open',?) ON CONFLICT DO NOTHING`).run(inviteId, sessionId, createdAt, revision, deadline);
      return r.changes === 1 ? { inviteId, deadline, instruction: 公开邀请指令(inviteId) } : null;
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
      const r = db.prepare(`UPDATE public_invites SET state='pending',client=?,request=?,comparison=?,until_ms=?
        WHERE id=? AND state='open' AND until_ms>?`).run(client, requestId, comparison, now + 窗口, inviteId, now);
      return r.changes === 1 ? 回执(取.get(inviteId)) : 不可用;
    });
  }
  // 列表仅供宿主投影。失效目标仍可撤销原邀请，不能借此激活目标或批准申请。
  function 快照(row) {
    return { ...对象(row), inviteId: row.id, status: row.state, deadline: row.until_ms,
      requestId: row.request, clientId: row.client, comparison: row.comparison };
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
      db.prepare("UPDATE public_invites SET state=? WHERE id=?").run(status, inviteId);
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
  return Object.freeze({ 生成, 处理, 管理, 占用, 列出 });
}

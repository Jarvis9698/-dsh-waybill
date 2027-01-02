/**
 * 0.8 公开邀请与批准记录。用户确认的关系不签发任务访问凭据。
 * 仅受信宿主注入同步校验器。外部请求不得自报档案，不能直接调用管理方法。
 */
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const 窗口 = 300_000;
const 邀请格式 = /^WB-[0-9a-f]{32}$/;
const 编号格式 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const 扩展列表号 = /^WB4:list:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const 任务号格式 = /^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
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

export function 创建公开邀请服务({ db, 核对管理, 核对目标, 目标简称, 验证申请方, 档案印记, 在途任务 = null, 时钟 = Date.now }) {
  if (![核对管理, 核对目标, 验证申请方, 时钟].every(f => typeof f === "function")) {
    throw new TypeError("缺少公开邀请的宿主校验器");
  }
  // 旧开发库未记录拟授予的期限，不能将旧申请解释为永久授权。
  const 列 = db.prepare("PRAGMA table_info(public_invites)").all().map(x => x.name);
  if (列.length && 列.join(",") !== "id,target,created,revision,state,until_ms,client,request,comparison,thread_id,binding_until,timeout_minutes,policy_rev,policy,profile_stamp,binding_id,approved_at,calls")
    throw new Error("公开邀请库版本不符，请保留原库");
  db.exec(`
    CREATE TABLE IF NOT EXISTS public_invites (
      id TEXT PRIMARY KEY, target TEXT NOT NULL, created INTEGER NOT NULL, revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('open','pending','cancelled','expired','rejected','approved','revoked')),
      until_ms INTEGER NOT NULL, client TEXT, request TEXT, comparison TEXT,
      thread_id TEXT, binding_until INTEGER, timeout_minutes INTEGER,
      policy_rev INTEGER NOT NULL DEFAULT 1, policy TEXT NOT NULL DEFAULT 'dialog-v1' CHECK(policy='dialog-v1'),
      profile_stamp TEXT, binding_id TEXT UNIQUE, approved_at INTEGER, calls INTEGER NOT NULL DEFAULT 0 CHECK(calls>=0),
      CHECK(state!='approved' OR (binding_id IS NOT NULL AND approved_at IS NOT NULL AND profile_stamp IS NOT NULL
        AND client IS NOT NULL AND request IS NOT NULL AND thread_id IS NULL)),
      CHECK(binding_id IS NOT NULL OR binding_until IS NULL OR until_ms<=binding_until),
      CHECK(timeout_minutes IS NULL OR timeout_minutes BETWEEN 1 AND 35791),
      UNIQUE(client, request)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS one_open_invite ON public_invites(target)
      WHERE state IN ('open','pending','approved');
    CREATE INDEX IF NOT EXISTS public_expiry ON public_invites(until_ms)
      WHERE state IN ('open','pending');
    CREATE TABLE IF NOT EXISTS public_attempts (
      client TEXT PRIMARY KEY, started INTEGER NOT NULL, attempts INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS public_clock(singleton INTEGER PRIMARY KEY CHECK(singleton=1), seen INTEGER NOT NULL) STRICT;
    INSERT OR IGNORE INTO public_clock VALUES(1,0);
  `);
  const 取 = db.prepare("SELECT * FROM public_invites WHERE id=?");
  const 过期 = db.prepare("UPDATE public_invites SET state='expired',thread_id=NULL WHERE state IN ('open','pending') AND until_ms<=?");
  const 关系到期 = db.prepare("UPDATE public_invites SET state='expired' WHERE state='approved' AND binding_until<=?");
  const 存时 = db.prepare("UPDATE public_clock SET seen=? WHERE seen<?");
  let 最近 = db.prepare("SELECT seen FROM public_clock").get().seen;
  function 当前时间() {
    const now = 时钟();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("时钟不可用");
    return 最近 = Math.max(now, 最近);
  }
  const 记录 = db.prepare("SELECT * FROM public_invites WHERE client=? AND request=?");
  const 对象 = row => Object.freeze({ sessionId: row.target, createdAt: row.created, revision: row.revision });
  const 有效 = row => 核对目标(对象(row), row.binding_id) === true;
  let 通知;
  const 读保护 = db.prepare("SELECT target,created,binding_until FROM public_invites WHERE state='approved'");
  function 事务(执行, 同步 = false) {
    db.exec("BEGIN IMMEDIATE");
    let result, targets;
    try {
      const now = 当前时间();
      存时.run(now, now);
      过期.run(now);
      const expired = 关系到期.run(now).changes;
      result = 执行(now);
      if (通知 && (同步 || expired)) targets = 读保护.all();
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    // 同步更新内存保护。提交失败绝不能提前解除旧保护。
    if (targets) {
      try { 通知(targets); }
      catch (e) { 通知 = undefined; throw e; }
    }
    return result;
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
    if (row.state === "approved") {
      if (!通知 || !仍认档(row) || !有效(row) || (row.binding_until ?? Infinity) <= 当前时间()) return 不可用;
      return { status: "approved", clientId: row.client, bindingId: row.binding_id };
    }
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
      const stamp = 档案印记?.(client, peer.threadId);
      if (档案印记 && !stamp) return 不可用;
      const r = db.prepare(`UPDATE public_invites SET state='pending',client=?,request=?,comparison=?,thread_id=?,profile_stamp=?,until_ms=?
        WHERE id=? AND state='open' AND until_ms>?`).run(client, requestId, comparison, peer.threadId ?? null,
        stamp ?? null, Math.min(now + 窗口, row.binding_until ?? Infinity), inviteId, now);
      return r.changes === 1 ? 回执(取.get(inviteId)) : 不可用;
    });
  }
  function 仍认档(row) {
    return !!row.profile_stamp && row.profile_stamp === 档案印记?.(row.client, row.thread_id);
  }
  const 按绑定 = db.prepare("SELECT * FROM public_invites WHERE client=? AND binding_id=?");
  const 本人页 = db.prepare(`SELECT * FROM public_invites WHERE client=? AND state='approved'
    AND binding_id>? ORDER BY binding_id`);
  function 可访问(row) {
    return !!通知 && row?.state === "approved" && row.policy === "dialog-v1" && 仍认档(row) &&
      有效(row) && (row.binding_until ?? Infinity) > 当前时间();
  }
  // 只读本档案已批准的目标。每页最多四条，留出固定入口转义中文的空间。
  function 本人绑定(peer, after, requestId) {
    return 事务(() => {
      const client = 验证申请方(peer, { op: "list", ref: after, requestId });
      if (!通知 || !合法(client, 编号格式) || (after && !按绑定.get(client, after))) return 不可用;
      const 扩展 = 合法(requestId, 扩展列表号);
      const items = [];
      let next = null;
      for (const row of 本人页.iterate(client, after)) {
        if (!可访问(row)) continue;
        if (items.length === 4) { next = items.at(-1).bindingId; break; }
        const title = 目标简称?.(对象(row));
        if (typeof title !== "string" || !title.trim() || title === row.target) return 不可用;
        const 简称 = Array.from(title.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, " ").trim()).slice(0, 24).join("");
        if (!简称) return 不可用;
        const 项 = { bindingId: row.binding_id, title: 简称,
          actions: 固定权限, bindingUntil: row.binding_until, timeoutMinutes: row.timeout_minutes };
        if (扩展 && typeof 在途任务 === "function") {
          let 活 = null;
          try { 活 = 在途任务(client, row.binding_id); } catch { 活 = null; }
          if (活 && typeof 活 === "object" && typeof 活.taskId === "string" &&
              任务号格式.test(活.taskId) && (活.state === "accepted" || 活.state === "running")) {
            项.activeTask = Object.freeze({ taskId: 活.taskId, state: 活.state });
          }
        }
        items.push(项);
      }
      if (items.some(x => !可访问(按绑定.get(client, x.bindingId))) ||
          !(peer.deadline > 当前时间()) || items.some(x => (x.bindingUntil ?? Infinity) <= 当前时间())) return 不可用;
      return { status: "ok", items, next };
    });
  }

  // 任务凭据只存在于本次宿主调用内。原请求、动作和修订不可替换，异步交接后必须再核对。
  function 任务修订(client, bindingId) {
    const row = 按绑定.get(client, bindingId);
    return 通知 && row?.state === "approved" ? row.policy_rev : null;
  }
  // 仅供原执行核对到期收尾、暂存答复。不能据此派单或向外返回内容。
  function 本单关系有效({ clientId, bindingId, target }) {
    const row = 按绑定.get(clientId, bindingId);
    return 可访问(row) && isDeepStrictEqual(对象(row), target);
  }
  function 任务访问(peer, action, bindingId, requestId) {
    if (!固定权限.includes(action) || !合法(bindingId, 编号格式)) return null;
    return 事务(() => {
      const client = 验证申请方(peer, { op: action, ref: bindingId, requestId });
      if (!合法(client, 编号格式)) return null;
      const row = 按绑定.get(client, bindingId);
      if (!row || row.policy_rev !== peer.revision || !可访问(row)) return null;
      const deadline = Math.min(peer.deadline, row.binding_until ?? Infinity);
      if (!(deadline > 当前时间())) return null;
      const target = 对象(row);
      let 失效 = false;
      const 复核 = () => {
        try {
          if (失效) return false;
          失效 = true;
          if (当前时间() >= deadline) return false;
          const r = 按绑定.get(client, bindingId);
          const ok = !!r && r.policy_rev === row.policy_rev && r.profile_stamp === row.profile_stamp &&
            r.binding_until === row.binding_until && r.timeout_minutes === row.timeout_minutes &&
            isDeepStrictEqual(对象(r), target) && 可访问(r) && 当前时间() < deadline;
          失效 = !ok;
          return ok;
        } catch { return false; }
      };
      return Object.freeze({ target, bindingId, clientId: client, action, requestDigest: requestId, deadline,
        policyRevision: row.policy_rev, timeoutMinutes: row.timeout_minutes, 复核 });
    });
  }
  // 列表仅供宿主投影。失效目标仍可撤销原邀请或关系，不能借此激活目标。
  function 快照(row) {
    return { ...对象(row), inviteId: row.id, status: row.state, deadline: row.until_ms,
      requestId: row.request, clientId: row.client, comparison: row.comparison, threadId: row.thread_id,
      bindingUntil: row.binding_until, timeoutMinutes: row.timeout_minutes, policyRevision: row.policy_rev,
      ...(row.binding_id && { bindingId: row.binding_id, approvedAt: row.approved_at, callCount: row.calls }),
      actions: 固定权限 };
  }
  function 决定(owner, 原页, decision, 复核) {
    if (!原页 || typeof 复核 !== "function") return null;
    return 事务(now => {
      const row = 取.get(原页.inviteId);
      if (!row || !isDeepStrictEqual(快照(row), 原页) || 核对管理(owner, 对象(row)) !== true) return null;
      if (decision === "revoke" && row.state === "approved" && 复核() === true) {
        db.prepare("UPDATE public_invites SET state='revoked',policy_rev=policy_rev+1 WHERE id=?").run(row.id);
        return { status: "revoked" };
      }
      if (decision !== "approve" || row.state !== "pending" || !row.thread_id || !通知 ||
          !有效(row) || !仍认档(row) || 复核() !== true || 当前时间() >= row.until_ms) return null;
      db.prepare(`UPDATE public_invites SET state='approved',binding_id=?,approved_at=?,thread_id=NULL,
        policy_rev=policy_rev+1 WHERE id=?`).run(randomUUID(), now, row.id);
      return { status: "approved" };
    }, true);
  }
  function 关系有效(原页) {
    const row = 取.get(原页.inviteId);
    return !!通知 && row?.state === "approved" && isDeepStrictEqual(快照(row), 原页) && 仍认档(row) &&
      有效(row) && (row.binding_until === null || row.binding_until > 当前时间());
  }
  function 改期(owner, 原页, 设置) {
    return 事务(now => {
      if (!合法期限(设置, now)) return null;
      const row = 取.get(原页.inviteId);
      if (!row || !["open", "pending", "approved"].includes(row.state) || !isDeepStrictEqual(快照(row), 原页) ||
          核对管理(owner, 对象(row)) !== true || !有效(row)) return null;
      if (row.state === "approved") {
        if (!通知 || !仍认档(row) || (row.binding_until ?? Infinity) <= 当前时间() || !合法期限(设置, 当前时间())) return null;
        db.prepare("UPDATE public_invites SET binding_until=?,timeout_minutes=?,policy_rev=policy_rev+1 WHERE id=?")
          .run(设置.bindingUntil, 设置.timeoutMinutes, row.id);
        return { status: "updated", ...设置 };
      }
      if (row.until_ms <= 当前时间() || !合法期限(设置, 当前时间())) return null;
      // 改期只允许缩短当前窗口，延长拟授权时间不能重新打开邀请或审批。
      const deadline = Math.min(row.until_ms, 设置.bindingUntil ?? Infinity);
      db.prepare(`UPDATE public_invites SET binding_until=?,timeout_minutes=?,until_ms=?,policy_rev=policy_rev+1
        WHERE id=?`).run(设置.bindingUntil, 设置.timeoutMinutes, deadline, row.id);
      return { status: "updated", ...设置, deadline };
    }, true);
  }
  function 列出(owner) {
    const now = 当前时间();
    const rows = db.prepare(`SELECT * FROM public_invites WHERE (state IN ('open','pending') AND until_ms>?)
      OR (state='approved' AND (binding_until IS NULL OR binding_until>?)) ORDER BY rowid`).all(now, now);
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
    const now = 当前时间();
    return new Set(db.prepare(`SELECT target FROM public_invites WHERE (state IN ('open','pending') AND until_ms>?)
      OR (state='approved' AND (binding_until IS NULL OR binding_until>?))`).all(now, now).map(row => row.target));
  }
  function 恢复保护(接收) {
    if (typeof 接收 !== "function") throw new Error("缺少绑定保护");
    通知 = 接收;
    事务(() => {}, true);
  }
  return Object.freeze({ 生成, 处理, 管理, 占用, 列出, 改期, 决定, 关系有效, 恢复保护, 本人绑定, 任务修订, 任务访问, 本单关系有效 });
}

/**
 * 仅受信宿主使用。兑换前由接入端验证客户端，签发范围由宿主按目标查询。
 * 所有状态转换同步完成。持久消费成功才能进入审批，拒绝或失败均不退码。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { addAbortListener } from "node:events";
import { 核准动作快照 } from "./panel-access.js";

const 五分钟 = 300000;
const 编号长度 = 22; // 16 字节 base64url，无填充
const 码长度 = 编号长度 + 1 + 32; // 分隔符及另 24 字节随机值
const 摘要 = code => createHash("sha256").update(code).digest("hex");
const 非空 = s => typeof s === "string" && s.trim() === s && s.length > 0 && !/[\x00-\x1f\x7f]/u.test(s);

function 取范围(数据, sessionId, scopeKind) {
  const { worktree, branch, actions, expiresAt } = 数据;
  const 动作 = 核准动作快照(actions, scopeKind);
  if (数据.sessionId !== sessionId || !非空(sessionId) || !动作 ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return null;
  if (scopeKind === "session") {
    const { kind, createdAt, targetSignal } = 数据;
    if (kind !== "session" || !Number.isSafeInteger(createdAt) || createdAt < 0 ||
        !(targetSignal instanceof AbortSignal) || targetSignal.aborted ||
        "worktree" in 数据 || "branch" in 数据 || "cwd" in 数据) return null;
    return Object.freeze({ kind, sessionId, createdAt, actions: 动作, expiresAt });
  }
  if (数据.kind === "session" || ![worktree, branch].every(非空)) return null;
  return Object.freeze({ sessionId, worktree, branch, actions: 动作, expiresAt });
}

export function 创建邀请服务({ 存储, 管理入口, 读取邀请范围, 可申请, 接收, scopeKind }) {
  const 按目标 = new Map(), 按编号 = new Map();
  const 客户失败 = new WeakMap();
  let 已关闭 = false, 忙 = false;

  function 串行(操作) {
    if (已关闭 || 忙) return null;
    忙 = true;
    try { return 操作(); } catch { return null; }
    finally { 忙 = false; }
  }

  function 作废(项) {
    if (!按编号.delete(项.id)) return false;
    按目标.delete(项.范围.sessionId);
    clearTimeout(项.定时);
    项.目标监听?.[Symbol.dispose]();
    项.控制.abort();
    return 项.已消费 || 存储.消费(项);
  }

  function 当前(sessionId) {
    const 项 = 按目标.get(sessionId);
    if (项 && Date.now() >= 项.deadline) { 作废(项); return; }
    return 项;
  }

  function 定时(项) {
    clearTimeout(项.定时);
    项.定时 = setTimeout(() => 作废(项), Math.max(1, 项.deadline - Date.now()));
    项.定时.unref();
  }

  function 生成(owner, sessionId, 前版) {
    const 路由 = 管理入口(owner);
    if (!路由 || !非空(sessionId)) return null;
    const 旧 = 当前(sessionId);
    if (前版 === null ? !!旧 : !旧 || 旧.id !== 前版) return null;
    const 数据 = 读取邀请范围(owner, sessionId);
    const 范围 = 取范围(数据, sessionId, scopeKind);
    const targetSignal = 数据.targetSignal;
    if (targetSignal !== undefined && (!(targetSignal instanceof AbortSignal) || targetSignal.aborted)) return null;
    if (!范围 || 管理入口(owner) !== 路由 || 已关闭 || 旧 !== 当前(sessionId)) return null;
    if (旧 && targetSignal && 旧.scope !== JSON.stringify(范围)) return null;
    // 明确重发后，旧复核页和原码均不能继续使用。写入失败不恢复旧版本。
    if (旧 && !作废(旧)) return null;
    if (!可申请(sessionId)) return null;
    const id = randomBytes(16).toString("base64url");
    const code = id + "." + randomBytes(24).toString("base64url");
    const deadline = Math.min(范围.expiresAt, Date.now() + 五分钟);
    const 项 = { id, 范围, targetSignal, deadline, digest: 摘要(code), scope: JSON.stringify(范围), 控制: new AbortController() };
    if (!存储.登记(项)) return null;
    按目标.set(sessionId, 项);
    按编号.set(id, 项);
    if (targetSignal) 项.目标监听 = addAbortListener(targetSignal, () => 作废(项));
    定时(项);
    if (管理入口(owner) !== 路由 || 已关闭 || 当前(sessionId) !== 项) { 作废(项); return null; }
    return Object.freeze({ inviteId: id, sessionId, deadline, code });
  }

  function 失败(计数) {
    计数.次数 = (计数.次数 ?? 0) + 1;
    if (计数.次数 >= 5) {
      计数.冷却至 = Date.now() + 60000;
      计数.次数 = 0;
    }
  }

  function 兑换(peer, 身份, code, 凭据期限) {
    const 计数 = 客户失败.get(身份) ?? {};
    if (计数.冷却至 > Date.now()) return null;
    const 项 = typeof code === "string" && code.length === 码长度 && code[编号长度] === "." &&
      按编号.get(code.slice(0, 编号长度));
    if (!项 || 项.已消费 || 当前(项.范围.sessionId) !== 项 || 项.冷却至 > Date.now() ||
        !timingSafeEqual(Buffer.from(项.digest, "hex"), Buffer.from(摘要(code), "hex"))) {
      失败(计数);
      客户失败.set(身份, 计数);
      if (项 && !项.已消费 && !(项.冷却至 > Date.now())) 失败(项);
      return null;
    }
    项.已消费 = true;
    try {
      if (!存储.消费(项) || Date.now() >= 项.deadline) return null;
      const expiresAt = Math.min(项.范围.expiresAt, 凭据期限);
      项.deadline = Math.min(expiresAt, Date.now() + 五分钟);
      定时(项);
      项.applicationId = 接收({ ...项.范围, targetSignal: 项.targetSignal, peer, 身份, expiresAt, confirmBy: 项.deadline, signal: 项.控制.signal });
      if (!项.applicationId) return null;
      客户失败.delete(身份);
      return 项.applicationId;
    } finally { if (!项.applicationId) 作废(项); }
  }

  function 待绑定(owner) {
    const 路由 = 管理入口(owner);
    if (!路由) return null;
    const 行 = [];
    for (const sessionId of 按目标.keys()) {
      const 项 = 当前(sessionId);
      if (项) 行.push({ sessionId, inviteId: 项.id, deadline: 项.deadline, applicationId: 项.applicationId ?? null });
    }
    return 管理入口(owner) === 路由 ? 行 : null;
  }

  return Object.freeze({
    管理: Object.freeze({
      生成: (owner, sessionId) => 串行(() => 生成(owner, sessionId, null)),
      重发: (owner, sessionId, id) => typeof id === "string" ? 串行(() => 生成(owner, sessionId, id)) : null,
      取消: (owner, sessionId, id) => 串行(() => {
        if (!管理入口(owner)) return false;
        const 项 = 当前(sessionId);
        return !!项 && 项.id === id && 作废(项);
      }) === true,
      待绑定: owner => 串行(() => 待绑定(owner)),
    }),
    兑换: (...参数) => 串行(() => 兑换(...参数)),
    结束(sessionId, 申请号) {
      const 项 = 按目标.get(sessionId);
      if (项 && 项.applicationId === 申请号) 作废(项);
    },
    关闭() {
      已关闭 = true;
      for (const 项 of 按目标.values()) 作废(项);
    },
  });
}

/**
 * 宿主内部的绑定申请复核。上游负责认证、独占存储、一次性兑换和管理请求来源校验。
 * 只从受信服务取 Peer、身份和范围。没有从请求正文登记身份或授予工具审批的入口。
 */
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { 核准动作快照 } from "./panel-access.js";
import { 创建持久调用授权域 } from "./panel-reservations.js";
import { 创建邀请服务 } from "./panel-invitations.js";

const 在线 = signal => signal instanceof AbortSignal && !signal.aborted;
const 非空 = s => typeof s === "string" && s.length > 0 && s.trim() === s && !/[\x00-\x1f\x7f]/u.test(s);
export const 受保护资源 = Object.freeze(["credentials", "queue", "reservations"]);

export async function 创建接入审批(库, {
  accessMode = "strict", scopeKind,
  读取身份, 核验隔离, 消费申请, 读取邀请范围, 当前管理入口, 核验目标, 已安全收尾, 核实遗留收尾,
}) {
  if (!["personal", "strict"].includes(accessMode)) throw new Error("接入模式无效");
  const 对话 = scopeKind === "session";
  if (对话 && typeof 读取邀请范围 !== "function") throw new Error("对话授权须经本机绑定码确认");
  const 待定 = new Map();
  const 按目标 = new Map();
  const 决定 = new Map();
  const 确认 = new WeakMap();
  let 关闭中 = false;

  // 身份由受信接入端按连接对象返回。认证、隔离证明换代时必须撤销原 signal。
  function 识别(peer) {
    if (关闭中 || peer?.principal?.kind !== "waybill-client" || peer.interactions !== "none" || !在线(peer.signal)) return;
    const 身份 = 读取身份(peer);
    if (身份 && Object.isFrozen(身份) && 在线(身份.signal) && 非空(身份.clientId) && 非空(身份.clientName) &&
        (accessMode === "personal" || 受保护资源.every(资源 => 核验隔离(peer, 身份, 资源) === true)) &&
        在线(身份.signal) && 在线(peer.signal)) return 身份;
  }

  function 核验范围(身份, 范围) {
    const { clientId, clientName } = 范围.约束;
    return clientId === 身份.clientId && clientName === 身份.clientName &&
      核验目标(身份, 范围) === true && 在线(身份.signal);
  }

  const 域 = await 创建持久调用授权域(库, {
    识别, 核验范围, 已安全收尾, 核实遗留收尾,
    消费确认(引用) {
      const 记录 = 确认.get(引用);
      确认.delete(引用);
      return 记录;
    },
  });

  function 管理入口(owner) {
    try {
      if (关闭中 || owner?.principal?.kind !== "owner" || owner.interactions !== "answer" || !在线(owner.signal)) return;
      const 路由 = 当前管理入口(owner);
      if (在线(路由) && 在线(owner.signal)) return 路由;
    } catch { /* 管理入口未知时拒绝 */ }
  }

  const 邀请 = 读取邀请范围 && 创建邀请服务({
    存储: 域.邀请存储, 管理入口, 读取邀请范围, scopeKind,
    可申请: id => !按目标.has(id) && 域.管理.可申请(id),
    接收: 登记申请,
  });

  function 移除(项) {
    if (!待定.delete(项.id)) return;
    按目标.delete(项.范围.sessionId);
    决定.delete(项.复核?.id);
    clearTimeout(项.定时);
    项.监听?.[Symbol.dispose]();
    邀请?.结束(项.范围.sessionId, 项.id);
  }

  function 仍可确认(项) {
    try {
      return !关闭中 && 在线(项.信号) && 识别(项.peer) === 项.身份 &&
        核验范围(项.身份, 项.范围) && 在线(项.信号) && Date.now() < 项.confirmBy;
    } catch { return false; }
  }

  // 仅由兑换服务交付已核准的申请引用，客户端既不能指定目标也不能修改允许动作。
  function 接收申请(引用) {
    if (关闭中) return null;
    try {
      const 记录 = 消费申请(引用);
      if (邀请) {
        if (!记录?.身份 || 识别(记录.peer) !== 记录.身份) return null;
        return 邀请.兑换(记录.peer, 记录.身份, 记录.code, 记录.expiresAt);
      }
      return 登记申请(记录);
    } catch { return null; }
  }

  function 登记申请(记录) {
    try {
      const { peer, 身份, sessionId, worktree, branch, actions, expiresAt, confirmBy, signal } = 记录;
      const 动作 = 核准动作快照(actions, scopeKind);
      if (!身份 || !动作 || !非空(sessionId) || !在线(signal) ||
          !Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(confirmBy) ||
          confirmBy <= Date.now() || confirmBy > expiresAt || confirmBy - Date.now() > 2147483647 ||
          识别(peer) !== 身份) return null;
      const targetSignal = 记录.targetSignal;
      const { kind, createdAt } = 记录;
      if (对话 ? (kind !== "session" || !Number.isSafeInteger(createdAt) || createdAt < 0 ||
          !在线(targetSignal) || "worktree" in 记录 || "branch" in 记录 || "cwd" in 记录)
        : (kind === "session" || ![worktree, branch].every(非空))) return null;
      const 约束 = Object.freeze({ clientId: 身份.clientId, clientName: 身份.clientName,
        ...(对话 ? { kind, createdAt } : { worktree, branch }), accessMode });
      const 范围 = Object.freeze({ sessionId, actions: 动作, expiresAt, 约束, ...(targetSignal && { targetSignal }) });
      const 信号 = AbortSignal.any([peer.signal, 身份.signal, signal, ...(targetSignal ? [targetSignal] : [])]);
      const 项 = { id: randomUUID(), peer, 身份, 范围, confirmBy, 信号 };
      if (!仍可确认(项) || 按目标.has(sessionId) || !域.管理.可申请(sessionId)) return null;
      待定.set(项.id, 项);
      按目标.set(sessionId, 项);
      项.监听 = addAbortListener(信号, () => 移除(项));
      项.定时 = setTimeout(() => 移除(项), Math.max(1, confirmBy - Date.now()));
      项.定时.unref();
      return 项.id;
    } catch { return null; }
  }

  // 一次打开复核页对应一次决定。重复打开使旧页面失效，不在列表轮询中调用。
  function 查阅(owner, 申请号) {
    const 路由 = 管理入口(owner);
    const 项 = 待定.get(申请号);
    if (!路由 || !项 || 项.处理中) return null;
    if (!仍可确认(项) || !域.管理.可申请(项.范围.sessionId)) { 移除(项); return null; }
    if (管理入口(owner) !== 路由 || 待定.get(申请号) !== 项) return null;
    决定.delete(项.复核?.id);
    const reviewId = randomUUID();
    项.复核 = { id: reviewId, owner, 路由 };
    决定.set(reviewId, 项);
    const { sessionId, actions, expiresAt, 约束 } = 项.范围;
    return Object.freeze({ reviewId, sessionId, actions, expiresAt, ...约束,
      identityScope: "client", confirmBy: 项.confirmBy, disableDynamicQuestions: true });
  }

  function 答复(owner, reviewId, 选择) {
    const 项 = 决定.get(reviewId);
    if (!项 || 项.复核.owner !== owner || !["approve", "reject"].includes(选择)) return null;
    const { 路由 } = 项.复核;
    if (管理入口(owner) !== 路由 || 决定.get(reviewId) !== 项) return null;
    决定.delete(reviewId);
    项.处理中 = true;
    try {
      if (!在线(项.信号) || Date.now() >= 项.confirmBy) return null;
      if (选择 === "reject") {
        if (项.回执) 项.回执.rejected = true;
        return { approved: false };
      }
      if (!仍可确认(项) || 管理入口(owner) !== 路由) return null;
      const 引用 = {};
      确认.set(引用, { peer: 项.peer, 身份: 项.身份, ...项.范围 });
      const 定位 = 域.管理.生效(引用);
      if (!定位) return null;
      // 落盘期间路由、原申请或其有效期也可能失效。保留收尾占位，不返回定位。
      if (管理入口(owner) !== 路由 || !在线(项.信号) || Date.now() >= 项.confirmBy) {
        域.管理.撤销(定位);
        return null;
      }
      if (项.回执) 项.回执.binding = 定位;
      return { approved: true, binding: 定位 };
    } finally { 移除(项); }
  }

  // 回执只关联原申请。申请结束后不保留其范围、会话对象或复核页。
  function 取本人回执(peer, id) {
    const 项 = 待定.get(id);
    if (!项 || 项.peer !== peer || 项.回执) return null;
    const 回执 = 项.回执 = {};
    function 查询() {
      const 当前 = 待定.get(id);
      if (当前?.回执 === 回执) {
        if (仍可确认(当前)) return { state: "pending", confirmBy: 当前.confirmBy };
        移除(当前);
      }
      if (回执.rejected) return { state: "rejected" };
      const 范围 = 回执.binding && 域.管理.本人授权(peer, 回执.binding);
      return 范围 ? { state: "approved", actions: 范围.actions, expiresAt: 范围.expiresAt } : { state: "inactive" };
    }
    // 仅交给宿主内部操作，执行时仍须按原身份和版本重新认证。
    return Object.freeze({ 查询, 定位: () => 回执.binding });
  }

  function 关闭() {
    关闭中 = true;
    邀请?.关闭();
    for (const 项 of 待定.values()) 移除(项);
    域.管理.关闭();
  }

  return Object.freeze({
    宿主: Object.freeze({
      接收申请, 取本人回执, 关闭, 释放: 域.管理.释放, 待收尾: 域.管理.待收尾, 占用目标: 域.管理.占用目标,
      复核范围(owner, id) {
        const 项 = 决定.get(id);
        return 项 && 项.复核.owner === owner && 管理入口(owner) === 项.复核.路由 ? 项.范围 : null;
      },
    }),
    管理: Object.freeze({
      ...邀请?.管理, 查阅, 答复,
      有效绑定(owner) {
        const 路由 = 管理入口(owner);
        if (!路由) return null;
        const 行 = 域.管理.有效绑定();
        return 管理入口(owner) === 路由 ? 行 : null;
      },
      撤销: (owner, 定位) => !!管理入口(owner) && 域.管理.撤销(定位),
    }),
    执行: 域.执行,
  });
}

/**
 * 宿主内部的临时授权域。仅给受信适配器使用，未挂载到 HTTP、CLI 或旧队列。
 * 所有策略都是同步的宿主查询。Peer、身份对象、确认记录及操作函数不能来自请求正文。
 * 一个域对应一个宿主生命周期。持久入口由 panel-reservations.js 提供。
 * 适配器负责隔离存储、操作审批和真实任务收尾。单参数内存入口仅供隔离实验。
 */
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";

const 可授权动作 = new Set(["dispatch", "status", "result", "evidence", "nudge", "cancel", "interrupt", "subscribe"]);
export const 对话动作 = Object.freeze(["dispatch", "status", "reply"]);
const 拒绝 = Object.freeze({ ok: false });

export function 核准动作快照(actions, scopeKind) {
  // 仅受信宿主选中的对话授权能读答复，旧项目授权连同交付档位均保持原义。
  if (scopeKind === "session") {
    return Array.isArray(actions) && actions.length === 对话动作.length &&
      对话动作.every((a, i) => a === actions[i]) ? 对话动作 : null;
  }
  if (scopeKind !== undefined) return null;
  if (!Array.isArray(actions) || !actions.length || actions.length > 可授权动作.size) return null;
  const 动作 = Object.freeze([...actions]);
  if (动作.some(a => !可授权动作.has(a)) || new Set(动作).size !== 动作.length) return null;
  return 动作;
}

export function 创建调用授权域({ 识别, 消费确认, 核验范围, 已安全收尾, 核实遗留收尾 }, 占位库) {
  const 按目标 = new Map();
  const 按编号 = new Map();
  let 版本 = 0;
  let 已关闭 = false;
  let 在途总数 = 0;

  // 进程退出前无论是否已撤销，都只恢复占位。旧身份、允许动作和连接一律不恢复。
  for (const 范围 of 占位库?.遗留 ?? []) {
    const 项 = { 范围, 遗留: true, 控制: new AbortController(), 在途: 0 };
    项.控制.abort();
    按目标.set(范围.sessionId, 项);
    按编号.set(范围.bindingId, 项);
  }

  function 待收尾(仅空闲 = false) {
    if (已关闭 || (占位库 && !访问存储(占位库.核验库))) return null;
    return Array.from(按目标.values())
      .filter(项 => 项.控制.signal.aborted && (仅空闲 !== true || 项.在途 === 0))
      .map(({ 范围: { sessionId, bindingId, revision } }) => ({ sessionId, bindingId, revision }));
  }

  function 可申请(sessionId) {
    return !已关闭 && !按目标.has(sessionId) && (!占位库 || 访问存储(占位库.核验库));
  }

  function 占用目标() {
    if (已关闭 || (占位库 && !访问存储(占位库.核验库))) return null;
    return new Set(按目标.keys());
  }

  // 仅供宿主管理侧。不能从持久占位推断授权，撤销后可能还有在途工作。
  function 有效绑定() {
    if (已关闭 || (占位库 && !访问存储(占位库.核验库))) return null;
    const 项们 = [...按目标.values()].filter(x => !x.单次 && 有效(x));
    if (已关闭 || 项们.some(项 => 项.控制.signal.aborted || Date.now() >= 项.范围.expiresAt)) return null;
    return 项们.map(项 => 项.范围);
  }

  function 访问存储(操作) {
    // 明确的资源竞争只拒绝本次请求。读写异常仍须关闭整个域。
    try { return 操作() !== false; }
    catch { 关闭(); return false; }
  }

  function 查找(定位) {
    if (!定位 || typeof 定位 !== "object" || Array.isArray(定位) ||
        Object.keys(定位).length !== 2 || !Object.hasOwn(定位, "bindingId") || !Object.hasOwn(定位, "revision")) return;
    const 项 = 按编号.get(定位.bindingId);
    if (项 && 项.范围.revision === 定位.revision) return 项;
  }

  function 停用(项) {
    if (项.控制.signal.aborted) return;
    clearTimeout(项.定时);
    项.断开?.[Symbol.dispose]();
    // 保留目标占位。即使操作忽略取消，也不能立即把同一对话交给另一个调用方。
    项.控制.abort();
    if (!已关闭 && !项.在途) 占位库?.安排收尾?.(项.范围);
  }

  function 有效(项) {
    if (已关闭 || 项.控制.signal.aborted) return false;
    try {
      const { peer, 身份, 范围 } = 项;
      if (peer.principal.kind === "waybill-client" && !peer.signal.aborted &&
          识别(peer) === 身份 && 核验范围(身份, 范围) === true &&
          (!项.已登记 || 访问存储(() => 占位库.核对(范围))) &&
          Date.now() < 范围.expiresAt && !peer.signal.aborted && !项.控制.signal.aborted && !已关闭) return true;
    } catch { /* 身份或策略状态不明时停用，恢复后须重新确认。 */ }
    停用(项);
    return false;
  }

  function 安排到期(项) {
    const 剩余 = 项.范围.expiresAt - Date.now();
    if (剩余 <= 0) return 停用(项);
    项.定时 = setTimeout(安排到期, Math.min(剩余, 2147483647), 项);
    项.定时.unref();
  }

  // 只接受宿主已核准的一次性确认引用。失败不退回确认记录。
  function 生效(确认) {
    if (已关闭) return null;
    try {
      const { peer, 身份, sessionId, actions, expiresAt, 约束, targetSignal } = 消费确认(确认);
      if (targetSignal !== undefined && (!(targetSignal instanceof AbortSignal) || targetSignal.aborted)) return null;
      if (!身份 || typeof 身份 !== "object" || !peer || !(peer.signal instanceof AbortSignal) ||
          typeof sessionId !== "string" || !sessionId || sessionId.trim() !== sessionId || sessionId.includes("\0") ||
          !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return null;
      const 动作 = 核准动作快照(actions, 约束?.kind);
      if (!动作) return null;
      const 定位 = Object.freeze({ bindingId: randomUUID(), revision: ++版本 });
      const 范围 = Object.freeze({ ...定位, sessionId, actions: 动作, expiresAt, 约束, ...(targetSignal && { targetSignal }) });
      const 项 = { peer, 身份, 范围, 控制: new AbortController(), 在途: 0 };
      if (!有效(项) || 按目标.has(sessionId)) return null;
      if (占位库) {
        if (!访问存储(() => 占位库.登记(范围))) return null;
        项.已登记 = true;
      }
      按目标.set(sessionId, 项);
      按编号.set(定位.bindingId, 项);
      try {
        const 生命周期 = AbortSignal.any([peer.signal, 身份.signal, targetSignal].filter(Boolean));
        项.断开 = addAbortListener(生命周期, () => 停用(项));
        安排到期(项);
        return 有效(项) ? 定位 : null;
      } catch {
        停用(项);
        return null;
      }
    } catch { return null; }
  }

  function 撤销(定位) {
    const 项 = 查找(定位);
    if (!项) return false;
    停用(项);
    return true;
  }

  function 释放(定位) {
    const 项 = 查找(定位);
    if (!项 || !项.控制.signal.aborted || 项.在途) return false;
    try {
      const 复核 = 项.遗留 ? 核实遗留收尾 : 已安全收尾;
      if (复核(项.范围) !== true || 按目标.get(项.范围.sessionId) !== 项) return false;
    } catch { return false; }
    if (占位库 && !访问存储(() => 占位库.释放(项.范围))) return false;
    按目标.delete(项.范围.sessionId);
    按编号.delete(项.范围.bindingId);
    return true;
  }

  // 查询只核对这个客户端的原授权版本，不能通过管理列表反查其他目标。
  function 本人授权(peer, 定位) {
    const 项 = 查找(定位);
    if (!项 || 项.单次 || 项.遗留 || 项.peer !== peer || !有效(项)) return null;
    return 项.范围;
  }

  function 关闭() {
    if (已关闭) return;
    已关闭 = true;
    for (const 项 of 按编号.values()) 停用(项);
    按编号.clear();
    按目标.clear();
    // 忽略取消的旧操作仍有机会触及旧资源，其退出前不交出存储独占权。
    if (!在途总数) 占位库?.关闭();
  }

  // 动作与操作由宿主路由配对。跨异步边界后，实际提交副作用前还须同步调用仍有效。
  async function 执行(peer, 定位, 动作, 操作) {
    const 项 = 查找(定位);
    if (!项 || 项.单次 || 项.遗留 || 项.peer !== peer || !项.范围.actions.includes(动作) || !有效(项)) return 拒绝;
    const { signal } = 项.控制;
    let 已结束 = false;
    const 仍有效 = () => !已结束 && 有效(项);
    const 取消 = Promise.withResolvers();
    const 监听 = addAbortListener(signal, () => 取消.resolve(拒绝));
    项.在途++;
    在途总数++;
    async function 运行() {
      try {
        const value = await 操作(项.范围, signal, 仍有效);
        return 仍有效() ? { ok: true, value } : 拒绝;
      } catch { return 拒绝; }
      finally {
        已结束 = true;
        项.在途--;
        监听[Symbol.dispose]();
        在途总数--;
        if (已关闭 && !在途总数) 占位库?.关闭();
        if (!已关闭 && (动作 === "dispatch" || (signal.aborted && !项.在途))) 占位库?.安排收尾?.(项.范围);
      }
    }
    const 结果 = await Promise.race([取消.promise, 运行()]);
    return 结果.ok && 有效(项) ? 结果 : 拒绝;
  }

  // 公开绑定已由独立服务批准。仅向本域的消费者借用一次会话占位，不创建旧 Peer 或可复用授权。
  // 每次使用独立占位号，迟到的收尾不能影响同一绑定的下一单。
  async function 单次占位(target, 复核, 工作, 收尾) {
    const { sessionId, createdAt } = target;
    if (!占位库 || !可申请(sessionId) || !复核()) return "not_sent";
    const 范围 = Object.freeze({ sessionId, bindingId: randomUUID(), revision: ++版本,
      约束: Object.freeze({ kind: "session", createdAt }) });
    if (!访问存储(() => 占位库.登记(范围))) return "not_sent";
    const 项 = { 范围, 单次: true, 控制: new AbortController(), 在途: 1 };
    按目标.set(sessionId, 项);
    按编号.set(范围.bindingId, 项);
    在途总数++;
    let 结果;
    try {
      const 仍占位 = () => !已关闭 && !项.控制.signal.aborted && 按目标.get(sessionId) === 项 &&
        按编号.get(范围.bindingId) === 项;
      结果 = await 工作(范围, () => 仍占位() && 复核(), 仍占位);
    } finally {
      停用(项);
      项.在途--;
      在途总数--;
      if (已关闭 && !在途总数) 占位库.关闭();
      if (!已关闭) 收尾(范围);
    }
    return 已关闭 || 按编号.has(范围.bindingId) ? "needs_review" : 结果;
  }

  return Object.freeze({ 管理: Object.freeze({ 可申请, 占用目标, 有效绑定, 本人授权, 生效, 撤销, 待收尾, 释放, 关闭 }), 执行, 单次占位 });
}

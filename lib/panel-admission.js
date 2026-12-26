/**
 * Waybill 专用的客户端认证。只接受宿主提供的来源对象和隔离依据。
 * 不向 DSH 全局认证服务注册，不接受 owner Cookie、客户端自报名称或会话 ID。
 * 每个凭据仅代表当前宿主中一个客户端，实际访问范围仍由逐对话审批决定。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { 创建接入审批, 受保护资源 } from "./panel-approval.js";

const 在线 = signal => signal instanceof AbortSignal && !signal.aborted;
const 索引 = 凭据 => createHash("sha256").update(凭据).digest("hex");
const 拒绝 = Object.freeze({ ok: false });

export async function 创建客户端接入端(库, 选项) {
  const { connection, 取隔离依据, 消费兑换, 读取邀请范围, 当前管理入口, 核验目标, 已安全收尾, 核实遗留收尾 } = 选项;
  // 内置绑定码与上游已兑换记录不能混用，避免后者绕过一次性消费。
  if ("读取邀请范围" in 选项 && (typeof 读取邀请范围 !== "function" || "消费兑换" in 选项)) {
    throw new Error("邀请来源无效");
  }
  // 模式只能由宿主在创建时选择。只有未配置才使用个人模式，配置读取失败不能按未配置处理。
  const accessMode = "accessMode" in 选项 ? 选项.accessMode : "personal";
  if (accessMode !== "personal" && accessMode !== "strict") throw new Error("接入模式无效");
  if (accessMode === "strict" && typeof 取隔离依据 !== "function") throw new Error("严格隔离不可用");
  // 仅供已通过本机来源检查的宿主路由持有。个人模式下同账号各客户端共享此信任域。
  const 本机来源 = accessMode === "personal" ? Object.freeze({}) : null;
  const 必需依据 = accessMode === "strict" ? 受保护资源 : [];
  const 凭据表 = new Map(), 客户端表 = new Map(), 连接表 = new WeakMap();
  const 申请表 = new WeakMap(), 清理中 = new Set();
  let 已关闭 = false;

  function 回收连接(peer) {
    if (!peer || peer.signal?.aborted) return;
    const 清理 = Promise.resolve().then(() => peer.dispose()).catch(() => {
      // 即使宿主卸载失败，也不重新登记该 Peer。
    }).finally(() => 清理中.delete(清理));
    清理中.add(清理);
  }

  function 注销(项) {
    if (!项 || !凭据表.delete(项.索引)) return false;
    客户端表.delete(项.身份.clientId);
    连接表.delete(项.peer);
    clearTimeout(项.定时);
    项.监听?.[Symbol.dispose]();
    项.控制.abort();
    回收连接(项.peer);
    return true;
  }

  function 定时失效(项) {
    const 剩余 = 项.expiresAt - Date.now();
    if (剩余 <= 0) return 注销(项);
    项.定时 = setTimeout(定时失效, Math.min(剩余, 2147483647), 项);
    项.定时.unref();
  }

  // 依据必须来自受信宿主，且与签发时为同一代。缺项、替换或查询异常都使原凭据失效。
  function 有效(项) {
    if (!项 || 已关闭 || 连接表.get(项.peer) !== 项) return false;
    try {
      const 可信 = accessMode === "personal" ? 项.来源 === 本机来源 :
        必需依据.every(k => 在线(项.依据.get(k)) && 取隔离依据(项.来源, k) === 项.依据.get(k));
      if (可信 && 在线(项.身份.signal) && Date.now() < 项.expiresAt && 连接表.get(项.peer) === 项) return true;
    } catch { /* 不能确认当前隔离状态 */ }
    注销(项);
    return false;
  }

  const 审批 = await 创建接入审批(库, {
    accessMode, 读取邀请范围, 当前管理入口, 核验目标, 已安全收尾, 核实遗留收尾,
    读取身份(peer) {
      const 项 = 连接表.get(peer);
      return 有效(项) ? 项.身份 : undefined;
    },
    核验隔离(peer, 身份, 资源) {
      const 项 = 连接表.get(peer);
      return accessMode === "strict" && 项?.身份 === 身份 && 在线(项.依据.get(资源));
    },
    消费申请(引用) {
      const 申请 = 申请表.get(引用);
      申请表.delete(引用);
      return 申请;
    },
  });

  // 仅受信宿主可调用。交付函数同步复制到受保护通道，返回 true 表示已接收。
  // 明文不进入返回值、日志、占位库或 Peer。失败时连同可能交付的副本一并失效。
  function 签发(来源, expiresAt, 交付) {
    if (已关闭 || !来源 || typeof 来源 !== "object" || typeof 交付 !== "function" ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return null;
    let peer, 项, 明文;
    try {
      if (accessMode === "personal" && 来源 !== 本机来源) return null;
      const 依据 = new Map(必需依据.map(k => [k, 取隔离依据(来源, k)]));
      if (![...依据.values()].every(在线)) return null;
      // 只接管保留本次 principal 对象的新 Peer，禁止误回收宿主浏览器或其他客户端的连接。
      const principal = Object.freeze({ kind: "waybill-client" });
      const 新建 = connection.createPeer({ principal, interactions: "none" });
      if (新建?.principal !== principal || 连接表.has(新建)) return null;
      peer = 新建;
      if (已关闭 || peer.interactions !== "none" || !在线(peer.signal) || typeof peer.dispose !== "function") {
        回收连接(peer);
        return null;
      }
      const 控制 = new AbortController();
      const signal = AbortSignal.any([控制.signal, peer.signal, ...依据.values()]);
      const clientId = randomUUID();
      const 身份 = Object.freeze({ clientId, clientName: "外部客户端", signal });
      明文 = randomBytes(32);
      项 = { 来源, 依据, peer, 控制, 身份, expiresAt, 索引: 索引(明文) };
      凭据表.set(项.索引, 项);
      客户端表.set(clientId, 项);
      连接表.set(peer, 项);
      项.监听 = addAbortListener(signal, () => 注销(项));
      定时失效(项);
      if (!有效(项) || 交付(明文) !== true || !有效(项)) {
        注销(项);
        return null;
      }
      项.就绪 = true;
      return Object.freeze({ clientId, expiresAt });
    } catch {
      if (项) 注销(项);
      else 回收连接(peer);
      return null;
    } finally { 明文?.fill(0); }
  }

  function 认证(来源, 凭据) {
    if (已关闭 || !Buffer.isBuffer(凭据) || 凭据.length !== 32) return null;
    const 项 = 凭据表.get(索引(凭据));
    if (!项?.就绪 || 项.来源 !== 来源 || !有效(项)) return null;
    return 项;
  }

  function 申请(来源, 凭据, 引用) {
    const 项 = 认证(来源, 凭据);
    if (!项) return null;
    try {
      const 记录 = 读取邀请范围 ? { code: 引用, expiresAt: 项.expiresAt } : 消费兑换(引用, 项.身份);
      if (!记录 || !Number.isSafeInteger(记录.expiresAt) || 记录.expiresAt > 项.expiresAt) return null;
      const 当前 = {};
      申请表.set(当前, { ...记录, peer: 项.peer, 身份: 项.身份 });
      return 审批.宿主.接收申请(当前);
    } catch { return null; }
  }

  // 动作和处理器由宿主路由固定配对，不能由网络请求指定处理器。
  function 执行(来源, 凭据, 定位, 动作, 处理器) {
    const 项 = 认证(来源, 凭据);
    if (!项) return Promise.resolve(拒绝);
    return 审批.执行(项.peer, 定位, 动作, 处理器);
  }

  async function 关闭() {
    已关闭 = true;
    for (const 项 of 客户端表.values()) 注销(项);
    审批.宿主.关闭();
    await Promise.all(清理中);
  }

  // 仅由本机专用路由调用。一次连接一个非交互客户端，凭据与原连接必须同时匹配。
  // 申请编号由本次连接局部保存，面板的内部编号、定位和确认记录均不交给客户端。
  function 建立临时客户端(交付, 处理任务) {
    if (!本机来源) return null;
    const 证 = 签发(本机来源, Date.now() + 8 * 3600000, 交付);
    if (!证) return null;
    const 原 = 客户端表.get(证.clientId);
    const 回执们 = new Map();
    return {
      ...证, signal: 原.身份.signal, 关闭: () => 注销(原),
      // 请求处理与写回之间可能发生撤权。路由最后一次检查通过后同步调用，随后立即写回。
      核对答复(x, 结果) {
        if (!结果 || !有效(原)) return null;
        if (x.op === "status" || x.op === "dispatch" || x.op === "task" || x.op === "wait" || x.op === "result" || x.op === "evidence") {
          const 授权 = 回执们.get(x.requestId)?.查询();
          if (x.op === "status") return 授权 ?? { state: "unavailable" };
          const 动作 = ["task", "wait"].includes(x.op) ? "status" : x.op;
          if (授权?.state !== "approved" || !授权.actions.includes(动作)) {
            return { state: "unavailable" };
          }
        }
        if (typeof 结果 === "function") {
          const 答复 = 结果();
          const 授权 = 回执们.get(x.requestId)?.查询();
          if (!有效(原) || 授权?.state !== "approved" || !授权.actions.includes(x.op)) return { state: "unavailable" };
          return 答复;
        }
        return 结果;
      },
      async 请求(x, 连接信号) {
        if (typeof x.credential !== "string" || !/^[\w-]{43}$/.test(x.credential)) return null;
        const 密钥 = Buffer.from(x.credential, "base64url");
        try {
          if (密钥.toString("base64url") !== x.credential || 认证(本机来源, 密钥) !== 原) return null;
          const 数 = Object.keys(x).length;
          if (数 === 2 && x.op === "ready") return { state: "ready" };
          if (数 === 2 && x.op === "logout") return { state: "closed" };
          if (x.op === "dispatch" || x.op === "task" || x.op === "wait" || x.op === "result" || x.op === "evidence") {
            const 定位 = 回执们.get(x.requestId)?.定位();
            if (!定位) return { state: "unavailable" };
            return await 处理任务(本机来源, 密钥, 定位, x, 连接信号);
          }
          if (数 !== 3) return null;
          if (x.op === "apply" && typeof x.code === "string" && /^[\w-]{22}\.[\w-]{32}$/.test(x.code)) {
            if (回执们.size >= 64) return { state: "limit" };
            const id = 申请(本机来源, 密钥, x.code);
            const 回执 = id && 审批.宿主.取本人回执(原.peer, id);
            if (!回执) return { state: "unavailable" };
            const requestId = randomUUID();
            回执们.set(requestId, 回执);
            return { requestId, ...回执.查询() };
          }
          if (x.op === "status" && typeof x.requestId === "string") return {}; // 写回时读取最新回执
          return null;
        } finally { 密钥.fill(0); }
      },
    };
  }

  return Object.freeze({
    宿主: Object.freeze({
      accessMode, 本机来源, 签发, 注销: id => 注销(客户端表.get(id)), 关闭,
      释放: 审批.宿主.释放, 待收尾: 审批.宿主.待收尾, 占用目标: 审批.宿主.占用目标, 复核范围: 审批.宿主.复核范围,
    }),
    管理: 审批.管理, 申请, 执行, 建立临时客户端,
  });
}

/**
 * 面板宿主侧共享登记表：只读运行快照 + 管理入口成员池（可交接）。
 *
 * - 挂在宿主根上下文的 well-known symbol 上（宿主根不可写时回退 WeakMap）：
 *   同一宿主内跨模块实例 / HMR 共享，多宿主天然隔离；不写盘、不创建文件。
 * - 管理入口成员池：同一宿主允许多个管理条目存在，但只保留一套有效路由；
 *   当前拥有者卸载时自动交接给仍有效的成员，最后一个成员卸载后清理。
 * - 配置摘要/修订：消费者登记快照与面板投影使用同一套规范化算法，
 *   修订为脱敏短哈希，不含令牌或原始配置。
 */
import { realpathSync } from "node:fs";
import { resolve as 路径解析, join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { createHash } from "node:crypto";

const 根符号 = Symbol.for("cordis.root");
const 登记表键 = Symbol.for("dsh-waybill.host-registry");
const 回退宿主表 = new WeakMap();
const 服务原始符号 = Symbol.for("cordis.original");

/** 服务身份归一化：仅用于比较，不替换实际注册所用服务代理；普通对象回退自身。 */
export function 服务身份(服务) {
  if (!服务 || (typeof 服务 !== "object" && typeof 服务 !== "function")) return 服务 ?? null;
  try {
    const 原始 = 服务[服务原始符号];
    if (原始 !== undefined && 原始 !== null) return 原始;
  } catch { /* ignore */ }
  return 服务;
}

/** 规范化路径（与消费者实例一致）：realpath → 正斜杠 → 去尾斜杠 → Windows 小写。 */
export function 规范化路径(原始) {
  let p = String(原始 ?? "").trim();
  if (!p) return "";
  try { p = realpathSync.native(p); } catch { try { p = realpathSync(p); } catch { /* 不存在按原样 */ } }
  p = 路径解析(p).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") p = p.toLowerCase();
  return p;
}

/** 与 lib/index.js 一致的有效配置字段（用于修订、运行时一致性比较）。 */
export function 规范配置摘要(配置) {
  const c = 配置 && typeof 配置 === "object" && !Array.isArray(配置) ? 配置 : {};
  const 轮询毫秒 = Number.isFinite(c.pollMs) ? Math.max(500, c.pollMs) : 3000;
  const 自动抓回复 = c.autoCaptureReply !== false;
  const 单任务超时 = Number.isFinite(c.taskTimeoutMs) ? Math.max(5000, c.taskTimeoutMs) : 20 * 60 * 1000;
  const 告警深度 = Number.isFinite(c.queueWarnDepth) ? c.queueWarnDepth : 5;
  const 工作区 = typeof c.worktree === "string" ? c.worktree.trim() : "";
  const 期望分支 = typeof c.expectedBranch === "string" ? c.expectedBranch.trim() : "";
  const 脏基线即失败 = c.failOnDirtyBaseline === true;
  const 补丁上限 = Number.isFinite(c.maxPatchBytes) ? c.maxPatchBytes : 2000000;
  const Git模式 = c.gitMode === "off" ? "off" : "required";
  const 收敛等待毫秒 = Number.isFinite(c.convergeWaitMs) ? Math.max(0, c.convergeWaitMs) : 30000;
  const 禁用动态提问 = c.disableDynamicQuestions !== false;
  const 协调目录 = typeof c.coordDir === "string" && c.coordDir ? c.coordDir : join(tmpdir(), "dsh-waybill-coordinator");
  const 管理目录 = typeof c.adminDir === "string" && c.adminDir ? c.adminDir : join(homedir(), ".dsh-waybill-admin");
  const 队列目录 = typeof c.queueDir === "string" ? c.queueDir : "";
  const 会话 = typeof c.sessionId === "string" ? c.sessionId : "";
  const 实例标识 = String(c.instanceId || (队列目录 + "|" + 会话));
  return {
    队列目录, 会话, 工作区, 期望分支, Git模式, 禁用动态提问,
    轮询毫秒, 自动抓回复, 单任务超时, 告警深度, 脏基线即失败, 补丁上限, 收敛等待毫秒,
    协调目录, 管理目录, 实例标识,
  };
}

/** 脱敏配置修订：由有效配置摘要计算，输出 16 位十六进制，不含原始敏感值。 */
function 由摘要算修订(摘要) {
  const 键序 = ["队列目录", "会话", "工作区", "期望分支", "Git模式", "禁用动态提问", "轮询毫秒", "自动抓回复", "单任务超时", "告警深度", "脏基线即失败", "补丁上限", "收敛等待毫秒", "协调目录", "管理目录", "实例标识"];
  const 文本 = JSON.stringify(键序.map((k) => [k, 摘要[k]]));
  return createHash("sha256").update(文本, "utf8").digest("hex").slice(0, 16);
}

export function 配置修订(配置) {
  return 由摘要算修订(规范配置摘要(配置));
}

/** 同一次配置摘要与修订计算（供面板单次请求复用的配置索引使用）。 */
export function 配置摘要与修订(配置) {
  const 摘要 = 规范配置摘要(配置);
  return { 摘要, 修订: 由摘要算修订(摘要) };
}

function 宿主根(ctx) {
  try {
    const 根 = ctx?.[根符号];
    if (根 && (typeof 根 === "object" || typeof 根 === "function")) return 根;
  } catch { /* ignore */ }
  return (ctx && (typeof ctx === "object" || typeof ctx === "function")) ? ctx : null;
}

/**
 * 取当前宿主的登记表；宿主不可定位时返回 null。
 * 优先挂在宿主根上下文的 well-known symbol 上（同一宿主内跨模块实例 / HMR 共享，多宿主天然隔离）。
 */
export function 取宿主登记表(ctx) {
  const 根 = 宿主根(ctx);
  if (!根) return null;
  try {
    let 表 = 根[登记表键];
    if (!表 || typeof 表 !== "object") {
 表 = { 快照们: new Map(), 管理站: { 成员们: new Map(), 拥有者: null, 路由撤销: null, 路由服务: null, 重试: null, 重试计数: 0, 已记冲突: false, 上次服务: null, 握手撤销: null, 握手服务: null, 握手状态: null } };
      根[登记表键] = 表;
    }
    if (!表.管理站 || typeof 表.管理站 !== "object") {
  表.管理站 = { 成员们: new Map(), 拥有者: null, 路由撤销: null, 路由服务: null, 重试: null, 重试计数: 0, 已记冲突: false, 上次服务: null, 握手撤销: null, 握手服务: null, 握手状态: null };
    }
    return 表;
  } catch { /* 宿主根不可写 → 回退 */ }
  let 回退 = 回退宿主表.get(根);
  if (!回退) {
  回退 = { 快照们: new Map(), 管理站: { 成员们: new Map(), 拥有者: null, 路由撤销: null, 路由服务: null, 重试: null, 重试计数: 0, 已记冲突: false, 上次服务: null, 握手撤销: null, 握手服务: null, 握手状态: null } };
    回退宿主表.set(根, 回退);
  }
  return 回退;
}

// 同一宿主、同一占位库共用一份拦截。旧任务可能跨接入端重载继续运行，故由根上下文持有。
function 建立提问拦截(根, 各库, key) {
  const 目标 = new Set();
  const 绑定 = new Map();
  const 运行状态 = 根.fiber.state;
  const 探针 = Object.freeze({ name: "dsh-waybill/guard-probe" });
  const 命中 = Object.freeze({ reason: "dsh-waybill guard" });
  let 当前, 已告警 = false, 切换中 = false, 已关闭 = false;

  function 拦截(exec) {
    if (exec === 探针) return 命中;
    if (exec?.name !== "ask_user_question") return;
    const header = exec.agent?.session?.header;
    const id = header?.id, row = 绑定.get(id);
    if (目标.has(id) || (row && (header.createdAt === undefined || row.created === header.createdAt) &&
        (row.binding_until ?? Infinity) > Date.now())) {
      return "当前会话受自动派工插件（dsh-waybill）保护，禁止交互式提问。缺少必要信息时请在最终回复中列出「待确认事项」。";
    }
  }

  function 停用() {
    const 旧 = 当前;
    当前 = undefined;
    旧?.控制.abort();
    try { 旧?.注销(); } catch { /* 旧回调还须核对代次 */ }
  }

  function 告警() {
    if (已告警 || 已关闭 || 根.fiber.state !== 运行状态) return;
    已告警 = true;
    console.error("[dsh-waybill] 动态提问保护不可用或已换代，旧授权已停用。请核实工具服务和遗留任务。");
  }

  // 只走同步 guard 查询，不执行工具、不请求审批。用私有对象核实本次注册确实在生效。
  function 核实() {
    if (切换中 || 已关闭 || 根.fiber.state !== 运行状态) return;
    切换中 = true;
    try {
      const tools = 根.get("tools");
      if (当前 && 当前.服务 === 服务身份(tools)) {
        const 结果 = tools.checkGuards(探针);
        if (结果 === 命中) {
          if (当前.控制.signal.aborted) 当前.控制 = new AbortController();
          已告警 = false;
          return 当前;
        }
        // 其他拦截器提前返回时，本拦截仍可能正常工作，不能直接拆除。
        if (结果 !== undefined) { 当前.控制.abort(); 告警(); return; }
      }
      if (当前) { 停用(); 告警(); }
      if (typeof tools?.guard !== "function" || typeof tools.checkGuards !== "function") {
        告警();
        return;
      }
      const 项 = { 服务: 服务身份(tools), 控制: new AbortController() };
      项.注销 = tools.guard(exec => 当前 === 项 ? 拦截(exec) : undefined);
      当前 = 项;
      if (typeof 项.注销 !== "function" || tools.checkGuards(探针) !== 命中 ||
          服务身份(根.get("tools")) !== 项.服务) {
        停用();
        告警();
        return;
      }
      已告警 = false;
      return 项;
    } catch {
      // 查询异常不代表拦截一定已卸载。停用访问，保留仍可能起效的旧任务保护。
      当前?.控制.abort();
      告警();
    }
    finally { 切换中 = false; }
  }

  const 注销监听 = 根.on("internal/service", 名 => { if (名 === "tools") 核实(); });
  const 关闭 = 根.effect(() => () => {
    已关闭 = true;
    各库.delete(key);
    停用();
    注销监听();
  });
  return { 目标, 绑定, 核实, 关闭 };
}

export function 创建提问保护(ctx, 库) {
  const 根 = 宿主根(ctx);
  const 表 = 取宿主登记表(ctx);
  const 各库 = 表.动态提问 ??= new Map();
  const key = JSON.stringify([库.目录, 库.库号]);
  let 站;

  function 取信号() {
    const 项 = 站?.核实();
    if (项 && 服务身份(ctx.get("tools")) === 项.服务) return 项.控制.signal;
  }

  return Object.freeze({
    取信号,
    // 仅在独占且核实库身份后调用。接管失败不能改动原实例的拦截。
    恢复(ids) {
      站 = 各库.get(key) ?? 建立提问拦截(根, 各库, key);
      各库.set(key, 站);
      站.目标.clear();
      for (const id of ids) 站.目标.add(id);
      站.核实();
    },
    占用(id) { 站.目标.add(id); },
    释放(id) { 站.目标.delete(id); },
    // 保持与旧任务占位分离。热重载接管前继续保护上次已确认的目标。
    同步绑定(rows) {
      站.绑定.clear();
      for (const row of rows) 站.绑定.set(row.target, row);
    },
    关闭() {
      if (站 && !站.目标.size && !站.绑定?.size) 站.关闭();
      站 = undefined;
    },
  });
}

/** 登记一个只读运行快照提供者；返回幂等注销函数。元数据仅保存静态条目与目标身份，不缓存快照或资格。 */
export function 登记运行快照(ctx, 队列键, 取快照, 元数据 = null) {
  const 表 = 取宿主登记表(ctx);
  if (!表 || typeof 队列键 !== "string" || !队列键 || typeof 取快照 !== "function") return () => {};
  const 身份 = 元数据 && typeof 元数据 === "object" && typeof 元数据.条目ID === "string" && 元数据.条目ID.length > 0 ? 元数据.条目ID : null;
  const 标记 = Symbol("waybill-snapshot");
  let 组 = 表.快照们.get(队列键);
  if (!组) { 组 = new Map(); 表.快照们.set(队列键, 组); }
  const 会话 = typeof 元数据?.会话 === "string" ? 元数据.会话 : null;
  组.set(标记, { 队列键, 身份, 会话, 协调目录: 元数据?.协调目录, 取: 取快照 });
  let 已删 = false;
  return () => {
    if (已删) return;
    已删 = true;
    const 现组 = 表.快照们.get(队列键);
    if (!现组) return;
    现组.delete(标记);
    if (现组.size === 0) 表.快照们.delete(队列键);
  };
}

/** 读取某队列键下的全部快照提供者。 */
export function 取运行快照们(ctx, 队列键) {
  const 表 = 取宿主登记表(ctx);
  if (!表) return [];
  const 组 = 表.快照们.get(队列键);
  return 组 ? [...组.values()].map((记录) => 记录.取) : [];
}

/** 读取当前宿主登记表内的全部运行快照提供者（仅内存登记，不扫描队列目录）。 */
export function 取全部运行快照(ctx) {
  const 表 = 取宿主登记表(ctx);
  if (!表) return [];
  const 出 = [];
  for (const 组 of 表.快照们.values()) {
    for (const 记录 of 组.values()) 出.push(记录.取);
  }
  return 出;
}

/** 读取当前宿主全部运行快照记录（队列键 + 静态身份元数据 + 提供者），供单次请求建立索引。 */
export function 取运行快照记录们(ctx) {
  const 表 = 取宿主登记表(ctx);
  if (!表) return [];
  const 出 = [];
  for (const 组 of 表.快照们.values()) {
    for (const 记录 of 组.values()) 出.push({ 队列键: 记录.队列键, 身份: 记录.身份, 会话: 记录.会话, 取: 记录.取 });
  }
  return 出;
}

// ── 管理入口成员池（可交接） ─────────────────────────────────────

// 路由冲突时先快速重试，随后指数退避并以最大间隔低频重试（不设硬上限，冲突解除后自动恢复）。
const 重试间隔表 = [100, 200, 400, 800, 1600, 2000];

function 释放在位(站) {
  const 撤 = 站.路由撤销;
  站.路由撤销 = null;
  站.路由服务 = null;
  if (typeof 撤 === "function") { try { 撤(); } catch { /* ignore */ } }
  释放握手路由(站);
  清重试(站);
  站.重试计数 = 0;
  站.已记冲突 = false;
}

function 清重试(站) {
  if (站 && 站.重试) { try { clearTimeout(站.重试); } catch { /* ignore */ } 站.重试 = null; }
}

function 注册可撤销握手(服, 处理) {
  // 只有拿到宿主的撤销函数后才允许响应。异常宿主即使保留回调也不能误报成功。
  let 可用 = false;
  const 撤 = 服.register({
    kind: "exact", path: 握手路由路径, auth: "anonymous",
    handler(req, res) { return 可用 ? 处理(req, res) : 拒绝握手(res, 503); },
  });
  if (typeof 撤 !== "function") throw new Error("missing-handshake-disposer");
  可用 = true;
  return () => {
    if (!可用) return;
    可用 = false;
    try { 撤(); } catch { /* ignore */ }
  };
}

function 释放握手路由(站) {
  const 撤 = 站 && 站.握手撤销;
  if (站) {
    站.握手撤销 = null;
    站.握手服务 = null;
    站.握手状态 = null;
  }
  if (typeof 撤 === "function") { try { 撤(); } catch { /* ignore */ } }
}

function 尝试挂载握手(站, 成员, 服) {
  if (!成员 || 成员.自动挂载握手 !== true) return false;
  if (typeof 站.握手撤销 === "function") {
    if (站.握手服务 && 服务身份(站.握手服务) === 服务身份(服)) return true;
    释放握手路由(站);
  }
  const 处理 = 创建本机握手处理器(服);
  if (!处理) {
    站.握手状态 = "skipped";
    return false;
  }
  try {
    站.握手撤销 = 注册可撤销握手(服, 处理);
    站.握手服务 = 服;
    站.握手状态 = "mounted";
    return true;
  } catch {
    站.握手撤销 = null;
    站.握手服务 = null;
    站.握手状态 = "failed";
    try { 成员.记?.("warn", "管理入口：本机握手路由注册失败（可能路由冲突），仅停用握手，管理接口保持可用。"); } catch { /* ignore */ }
    return false;
  }
}

function 安排重试(站, 尝试) {
  清重试(站);
  if (!站 || !站.成员们 || 站.成员们.size === 0) return;
  const 序 = Math.max(0, 站.重试计数 | 0);
  const 间隔 = 重试间隔表[Math.min(序, 重试间隔表.length - 1)];
  站.重试计数 = 序 + 1;
  let 定时 = null;
  定时 = setTimeout(function () {
    if (站.重试 !== 定时) return;
    站.重试 = null;
    if (站.成员们.size > 0 && !站.拥有者) { try { 尝试(); } catch { /* ignore */ } }
  }, 间隔);
  定时.unref?.();
  站.重试 = 定时;
}

function 注册给(站, 成员, 服) {
  // 每次注册独享一个生命周期，旧请求不能借下一任拥有者的权限继续。
  const 生命周期 = new AbortController();
  let 撤客户端;
  const 路由 = {
    signal: 生命周期.signal,
    get 握手已挂载() { return !生命周期.signal.aborted && 站.握手状态 === "mounted"; },
    get 客户端已挂载() {
      return !生命周期.signal.aborted && (成员.公开入口 ? 成员.公开入口() === true : typeof 撤客户端 === "function");
    },
  };
  let 撤 = null;
  try {
    if (!服 || typeof 服.register !== "function") throw new Error("webServer-unavailable");
    撤 = 服.register({
      kind: "prefix", path: "/api/waybill/v1", auth: "required",
      handler: (req, res, peer) => 成员.处理(req, res, peer, 路由),
    });
    if (typeof 撤 !== "function") throw new Error("missing-panel-disposer");
    // 只有实际在位的隔离执行宿主能提供客户端通道。冲突时保留管理侧的撤权入口。
    try { 撤客户端 = 成员.挂载客户端?.(服, 路由.signal); } catch { /* 客户端入口不可用 */ }
    站.路由撤销 = () => {
      if (生命周期.signal.aborted) return;
      生命周期.abort();
      try { 撤客户端?.(); } finally { 撤(); }
    };
    站.路由服务 = 服;
    站.上次服务 = 服;
    清重试(站);
    站.重试计数 = 0;
    站.已记冲突 = false;
    成员.记?.("info", "管理入口：只读接口已注册（/api/waybill/v1）。");
    try { 尝试挂载握手(站, 成员, 服); } catch { 站.握手状态 = "failed"; }
    return true;
  } catch (e) {
    生命周期.abort();
    try { if (typeof 撤 === "function") 撤(); } catch { /* ignore */ }
    return false;
  }
}

function 尝试维持(表, 站, 记) {
  清重试(站);
  // 拥有者已不存在 → 释放
  if (站.拥有者 && !站.成员们.has(站.拥有者)) {
    释放在位(站);
    站.拥有者 = null;
  }
  // 拥有者存在：核对服务是否仍可用 / 路由是否仍在对应服务上
  if (站.拥有者) {
    const 主 = 站.成员们.get(站.拥有者);
    let 服 = null;
    try { 服 = 主?.取网服?.() ?? null; } catch { 服 = null; }
    if (服 && 站.路由撤销 && 服务身份(站.路由服务) === 服务身份(服)) return;
    释放在位(站);
    if (服 && 注册给(站, 主, 服)) return;
    站.拥有者 = null;   // 拥有者当前无法服务 → 交给其它成员
  }
  // 挑选一个仍有可用服务的成员接管
  let 有服务 = false;
  let 注册失败 = false;
  let 首个服务 = null;
  for (const 成员 of 站.成员们.values()) {
    let 服 = null;
    try { 服 = 成员?.取网服?.() ?? null; } catch { 服 = null; }
    if (!服) continue;
    有服务 = true;
    if (!首个服务) {
      首个服务 = 服;
      if (服务身份(站.上次服务) !== 服务身份(服)) {
        // 服务替换后重新从短间隔开始尝试，避免沿用旧冲突的退避进度。
        站.重试计数 = 0;
        站.已记冲突 = false;
        站.上次服务 = 服;
      }
    }
    if (注册给(站, 成员, 服)) {
      站.拥有者 = 成员.标记;
      return;
    }
    注册失败 = true;
  }
  if (有服务 && 注册失败) {
    if (!站.已记冲突) {
      站.已记冲突 = true;
      记?.("warn", "管理入口：只读接口注册失败（可能路由冲突），已保留成员并自动重试恢复。");
    }
    安排重试(站, () => 尝试维持(表, 站, 记));
  }
}

/**
 * 加入一个管理入口成员（同一宿主可有多个）。返回幂等注销函数。
 * 成员字段：{ 标记, 取网服() -> webServer|null, 处理(req,res,peer,路由), 记? }
 * 首个可用成员成为拥有者并注册路由；拥有者卸载时自动交接给其它有效成员。
 */
export function 加入管理成员(ctx, 成员) {
  const 表 = 取宿主登记表(ctx);
  if (!表 || !成员 || typeof 成员 !== "object") return () => {};
  const 站 = 表.管理站;
  if (!站.成员们 || typeof 站.成员们.set !== "function") {
    表.管理站 = { 成员们: new Map(), 拥有者: null, 路由撤销: null, 路由服务: null, 重试: null, 重试计数: 0, 已记冲突: false, 上次服务: null, 握手撤销: null, 握手服务: null, 握手状态: null };
  }
  const 现站 = 表.管理站;
  const 标记 = 成员.标记 ?? Symbol("waybill-panel-member");
  成员.标记 = 标记;
  现站.成员们.set(标记, 成员);
  try { 尝试维持(表, 现站, 成员.记); } catch { /* ignore */ }
  let 已撤 = false;
  return () => {
    if (已撤) return;
    已撤 = true;
    现站.成员们.delete(标记);
    if (现站.拥有者 === 标记) {
      释放在位(现站);
      现站.拥有者 = null;
    }
    清重试(现站);
    现站.重试计数 = 0;
    现站.已记冲突 = false;
    if (现站.成员们.size === 0) {
      现站.上次服务 = null;
      释放握手路由(现站);
    }
    try { 尝试维持(表, 现站, 成员.记); } catch { /* ignore */ }
  };
}

/** 测试/诊断用：读取当前宿主管理站状态摘要（不暴露给 HTTP）。 */
export function 取管理站摘要(ctx) {
  const 表 = 取宿主登记表(ctx);
  const 站 = 表?.管理站;
  if (!站) return { 成员数: 0, 拥有者: null, 有路由: false, 有握手路由: false, 握手状态: null };
  return {
    成员数: 站.成员们.size, 拥有者: 站.拥有者 ?? null,
    有路由: typeof 站.路由撤销 === "function",
    有握手路由: typeof 站.握手撤销 === "function", 握手状态: 站.握手状态 ?? null,
  };
}

// ── 本机握手应答，管理入口与显式注册共用精确路由 ─────────────────

export const 握手路由路径 = "/api/waybill/handshake";
const 握手响应正文 = '{"service":"dsh-waybill","protocol":1}';
const 握手允许头 = new Set([
  "host", "connection", "accept", "accept-encoding", "accept-language", "user-agent", "content-length",
]);

function 规范握手头(源) {
  if (!源 || typeof 源 !== "object" || Array.isArray(源)) return null;
  const 头 = Object.create(null);
  for (const [原名, 值] of Object.entries(源)) {
    if (typeof 原名 !== "string" || !原名) return null;
    const 名 = 原名.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(头, 名)) return null;
    if (typeof 值 === "string") 头[名] = 值;
    else if (Array.isArray(值) && 值.length > 0 && 值.every((x) => typeof x === "string")) 头[名] = 值.join(", ");
    else return null;
  }
  return 头;
}

function 发握手响应(res, 状态码, 正文, 额外头) {
  if (!res || res.destroyed || res.headersSent) return;
  const 头 = Object.assign({ "Cache-Control": "no-store" }, 额外头 || {});
  try {
    if (typeof res.writeHead === "function") res.writeHead(状态码, 头);
    else {
      res.statusCode = 状态码;
      if (typeof res.setHeader === "function") {
        for (const 键 of Object.keys(头)) res.setHeader(键, 头[键]);
      }
    }
  } catch { /* ignore */ }
  try { if (typeof res.end === "function") res.end(正文); } catch { /* ignore */ }
}

function 拒绝握手(res, 状态码) {
  发握手响应(res, 状态码, "");
}

export function 取本机监听端口(服) {
  if (!服 || (typeof 服 !== "object" && typeof 服 !== "function")) return null;
  if (typeof 服.register !== "function") return null;
  let host, protocol, port, origin;
  try {
    host = 服.host;
    protocol = 服.protocol;
    port = 服.port;
  } catch { return null; }
  if (host !== "127.0.0.1" || protocol !== "http:") return null;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  try { origin = 服.getOrigin(); } catch { return null; }
  if (origin !== "http://127.0.0.1:" + String(port)) return null;
  return port;
}

/** 创建握手处理器（导出供测试显式校验；不注册路由）。 */
export function 创建本机握手处理器(服) {
  const 端口 = 取本机监听端口(服);
  if (端口 === null) return null;
  const 期望Host = "127.0.0.1:" + String(端口);
  return function 握手处理(req, res) {
    try {
      if (!res || res.destroyed) return;
      if (!req || typeof req !== "object") return 拒绝握手(res, 403);
      if (req.method !== "GET") return 拒绝握手(res, 405);
      if (req.url !== 握手路由路径) return 拒绝握手(res, 400);
      const 头 = 规范握手头(req.headers);
      if (!头) return 拒绝握手(res, 403);
      const 套 = req.socket;
      if (!套 || typeof 套 !== "object") return 拒绝握手(res, 403);
      if (套.localAddress !== "127.0.0.1" || 套.remoteAddress !== "127.0.0.1" || 套.localPort !== 端口) {
        return 拒绝握手(res, 403);
      }
      if (头.host !== 期望Host) return 拒绝握手(res, 403);

      // 请求体错误分类保持不变。
      if (头["transfer-encoding"] !== undefined || 头["expect"] !== undefined) return 拒绝握手(res, 400);
      const 长度 = 头["content-length"];
      if (长度 !== undefined) {
        if (!/^[0-9]+$/.test(长度) || Number(长度) !== 0) return 拒绝握手(res, 400);
      }

      // 请求头按文档允许清单校验，未知头默认拒绝；仅兼容 Node 原生 fetch 单独附带的 Sec-Fetch-Mode。
      for (const 名 of Object.keys(头)) {
        if (名 === "sec-fetch-mode") {
          if (头[名] !== "cors" || 头["user-agent"] !== "node") return 拒绝握手(res, 403);
          continue;
        }
        if (!握手允许头.has(名)) return 拒绝握手(res, 403);
      }

      return 发握手响应(res, 200, 握手响应正文, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(握手响应正文)),
      });
    } catch {
      拒绝握手(res, 403);
    }
  };
}

/**
 * 显式注册本机握手精确路由；仅对明确绑定 127.0.0.1 且已监听的 HTTP 服务启用。
 * 不自动调用；返回撤销函数。服务未确认或传输不符时返回空操作，不注册路由。
 */
export function 注册本机握手路由(服) {
  const 处理 = 创建本机握手处理器(服);
  if (!处理) return () => {};
  return 注册可撤销握手(服, 处理);
}

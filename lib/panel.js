/**
 * dsh-waybill 面板管理入口（A 批整改 + B 批）。
 *
 * 设计要点：
 *   - 默认只读管理入口：只在严格管理配置 { mode: "panel" } 下启用，与消费者实例完全分离。
 *   - personal-panel 由入口显式装配执行宿主并挂载项目管理。
 *   - 默认管理入口不创建队列 / 锁 / 统计 / 定时扫描 / 工具拦截。首次准备须本机所有者单独确认。
 *   - 个人模式仅允许本机所有者单独核对并确认移除已停用的旧配置。
 *   - 路由挂在宿主 webServer 上：prefix /api/waybill/v1，显式 auth: required，处理器再核验 owner。
 *   - 管理入口成员池按宿主隔离，支持多个管理条目、卸载交接、服务替换与失败恢复。
 *   - 绑定身份使用原始条目 ID（不截断、不 trim、不替换）；重复或非法 ID 标记为不可寻址。
 *   - 运行状态来自消费者实例登记的只读快照，按配置修订 + 实例标识精确匹配，不借用其他实例快照。
 *   - 会话标题优先使用宿主 sessionQuery.readTitleSnapshots（仅询问已绑定会话 ID），失败回退短标识。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, lstatSync, realpathSync, opendirSync } from "node:fs";
import { join, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { 取协调器 } from "./coordinator.js";
import { 创建首次准备 } from "./panel-setup.js";
import { tmpdir, homedir } from "node:os";
import {
  规范化路径, 取运行快照记录们, 加入管理成员, 规范配置摘要, 配置摘要与修订,
  服务身份, 取本机监听端口,
} from "./panel-host.js";

const 路由前缀 = "/api/waybill/v1";
const 管理标识 = "panel";
const 最大ID长度 = 1024;

function 读包身份() {
  try {
    const j = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return { 名称: String(j?.name ?? "dsh-waybill"), 版本: String(j?.version ?? "0.0.0") };
  } catch {
    return { 名称: "dsh-waybill", 版本: "0.0.0" };
  }
}
const 包身份 = 读包身份();

function 是普通对象(x) {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

/**
 * 识别插件配置角色：
 *   - "管理"：严格管理配置 { mode: "panel" }（仅此一个字段）；
 *   - "个人"：单独校验的宿主配置，失败时绝不降级为消费者；
 *   - "冲突"：声明了 mode: "panel" 但还带其它字段；
 *   - "消费者"：其余（走原有消费者入口）。
 */
export function 识别配置角色(config) {
  if (!是普通对象(config)) return "消费者";
  if (config.mode === "personal-panel") return "个人";
  if (config.mode !== 管理标识) return "消费者";
  return Object.keys(config).length === 1 ? "管理" : "冲突";
}

/** 是否像一个绑定（消费者）配置：必须有非空的 queueDir 与 sessionId。 */
export function 是绑定配置(config) {
  if (!是普通对象(config)) return false;
  if (config.mode === 管理标识 || config.mode === "personal-panel") return false;
  return typeof config.queueDir === "string" && config.queueDir.trim().length > 0
    && typeof config.sessionId === "string" && config.sessionId.trim().length > 0;
}

function 清理展示文本(值, 上限 = 500) {
  return String(值 ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 上限);
}

function 清理标题(值) {
  if (typeof 值 !== "string") return null;
  const s = String(值).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return null;
  return s.slice(0, 500);
}

/** 原始条目 ID 是否可无损寻址（不修改 ID 本身，只判断是否支持）。 */
export function 检查条目编号(id) {
  if (typeof id !== "string" || id.length === 0) return { ok: false, issue: "id-invalid" };
  if (id.length > 最大ID长度) return { ok: false, issue: "id-too-long" };
  if (id === "." || id === ".." || /[\u0000-\u001f\u007f]/.test(id)) return { ok: false, issue: "id-invalid" };
  return { ok: true, issue: null };
}

function 会话短标识(sessionId) {
  const s = String(sessionId ?? "");
  const 去前缀 = s.startsWith("session-") ? s.slice(8) : s;
  const 短 = (去前缀.slice(0, 8) || s.slice(0, 8)).replace(/[\u0000-\u001f\u007f]/g, " ");
  return 短 || "—";
}

function 工作区短名(worktree) {
  const s = String(worktree ?? "").trim();
  if (!s) return "";
  const 段 = s.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean);
  const 名 = 段.length ? 段[段.length - 1] : s.replace(/[\\/]+$/, "");
  return 名.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300);
}

/** 从条目配置投影白名单行为选项（与 lib/index.js 的默认值一致；不返回未知字段）。 */
export function 白名单配置(配置, 摘要输入 = null) {
  const s = 摘要输入 || 规范配置摘要(配置);
  return {
    pollMs: s.轮询毫秒, autoCaptureReply: s.自动抓回复, taskTimeoutMs: s.单任务超时,
    queueWarnDepth: s.告警深度, failOnDirtyBaseline: s.脏基线即失败, maxPatchBytes: s.补丁上限,
    gitMode: s.Git模式, convergeWaitMs: s.收敛等待毫秒, disableDynamicQuestions: s.禁用动态提问,
    coordDir: s.协调目录, adminDir: s.管理目录,
  };
}

function 取服务(ctx, 名称) {
  try {
    if (ctx && typeof ctx.get === "function") {
      const 值 = ctx.get(名称);
      if (值 !== undefined && 值 !== null) return 值;
    }
  } catch { /* ignore */ }
  try {
    const 值 = ctx?.[名称];
    if (值 !== undefined && 值 !== null) return 值;
  } catch { /* ignore */ }
  return null;
}

function 取配置编辑器(ctx) {
  return 取服务(ctx, "configEditor");
}

/**
 * 条目的规范运行身份：使用 Loader Entry.id（嵌套 include 时包含父级完整前缀，如 include:A），
 * 与消费者在快照中登记的 ctx.fiber.entry.id 使用同一完整标识，不拆分或截断冒号。
 * 仅在测试替身没有 Entry.id 时回退到 options.id。
 */
function 取条目运行身份(条目) {
  try {
    const 身份 = 条目?.id;
    if (typeof 身份 === "string" && 身份.length > 0) return 身份;
  } catch { /* ignore */ }
  const 本地 = 条目?.options?.id;
  return typeof 本地 === "string" && 本地.length > 0 ? 本地 : null;
}

/**
 * 从宿主 configEditor 的 Loader 条目里挑出本包的绑定条目（只读；不解析 YAML、不扫目录）。
 * ID 保持原样（不截断、不 trim、不替换）；重复或非法 ID 显式标记不可寻址。
 */
export function 列出绑定条目(编辑器, 包名 = 包身份.名称) {
  const 原始们 = 编辑器.entries();
  if (!原始们 || typeof 原始们[Symbol.iterator] !== "function") throw new Error("entries-unavailable");
  const 结果 = [];
  let 序 = 0;
  for (const 条目 of Array.from(原始们)) {
    const 选项 = 条目?.options;
    if (!选项 || 选项.name !== 包名) continue;
    const 配置 = 选项.config;
    if (!是绑定配置(配置)) continue;
    if (typeof 选项.id !== "string") continue;
    const id = 选项.id;
    结果.push({ 条目, 配置, id, 序号: 序++, 校验: 检查条目编号(id) });
  }
  const 计数 = new Map();
  for (const 项 of 结果) 计数.set(项.id, (计数.get(项.id) ?? 0) + 1);
  for (const 项 of 结果) {
    if (计数.get(项.id) > 1) 项.校验 = { ok: false, issue: "duplicate-id" };
  }
  结果.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.序号 - b.序号));
  for (const 项 of 结果) Object.defineProperty(项, "全部绑定条目", { value: 结果, enumerable: false, configurable: true });
  return 结果;
}

/** 仅按已绑定会话 ID 读取宿主会话标题；不使用 listSessions，不激活会话。 */
async function 取会话标题(ctx, 会话IDs, peer, 路由) {
  const 结果 = new Map();
  const 唯一 = [];
  const 已见 = new Set();
  for (const id of 会话IDs) {
    if (typeof id === "string" && id && !已见.has(id)) { 已见.add(id); 唯一.push(id); }
  }
  if (!唯一.length) return 结果;
  const 服务 = 取服务(ctx, "sessionQuery");
  if (!服务 || typeof 服务.readTitleSnapshots !== "function") return 结果;
  const 信号 = AbortSignal.any([peer.signal, 路由?.signal, AbortSignal.timeout(3000)].filter(Boolean));
  if (信号.aborted) return 结果;
  // 标题服务可能不响应取消。失权立即结束等待，迟到结果不得参与投影。
  let 结束等待;
  const 已取消 = new Promise((resolve) => { 结束等待 = () => resolve(null); });
  信号.addEventListener("abort", 结束等待, { once: true });
  try {
    const 列 = await Promise.race([服务.readTitleSnapshots(唯一, 信号), 已取消]);
    if (信号.aborted) return 结果;
    if (!Array.isArray(列)) return 结果;
    for (const 项 of 列) {
      if (!项 || 项.status !== "fulfilled") continue;
      const 会话id = 项.sessionId;
      if (typeof 会话id !== "string" || !已见.has(会话id)) continue;
      const 原题 = 项.value && 项.value.title && typeof 项.value.title.title === "string" ? 项.value.title.title : null;
      if (原题) {
        const 标题 = 清理标题(原题);
        if (标题) 结果.set(会话id, 标题);
      }
    }
  } catch { /* 标题服务失败 → 回退短标识 */ }
  finally { 信号.removeEventListener("abort", 结束等待); }
  return 结果;
}

function 取条目绑定指纹(项) {
  let 修订 = "";
  try { 修订 = 配置摘要与修订(项.配置).修订; } catch { 修订 = "!"; }
  return [
    typeof 项.id === "string" ? 项.id : "",
    项.校验 && 项.校验.ok ? "1" : "0",
    项.校验 && 项.校验.issue ? 项.校验.issue : "",
    取条目运行身份(项.条目) ?? "",
    修订,
  ].join("\u0000");
}

function 取绑定列表指纹(条目们) {
  return 条目们.map(取条目绑定指纹).join("\u0001");
}

function 建配置信息(项, 路径缓存) {
  const 配置 = 项.配置;
  const { 摘要, 修订 } = 配置摘要与修订(配置);
  let 键;
  if (路径缓存 && 路径缓存.has(配置.queueDir)) {
    键 = 路径缓存.get(配置.queueDir);
  } else {
    键 = 规范化路径(配置.queueDir);
    if (路径缓存) 路径缓存.set(配置.queueDir, 键);
  }
  return {
    项, 条目: 项.条目, 配置, 身份: 取条目运行身份(项.条目),
    摘要, 修订, 键, 会话: 配置.sessionId, 实例: 摘要.实例标识,
  };
}

function 建配置索引(项们, 预置 = null) {
  const 路径缓存 = new Map();
  const 全部 = [];
  const 按项 = new Map();
  const 按条目 = new Map();
  const 身份计数 = new Map();
  for (const 项 of 项们) {
    const 信息 = (预置 && 预置.get(项)) || 建配置信息(项, 路径缓存);
    按项.set(项, 信息);
    if (项 && 项.条目 !== undefined) 按条目.set(项.条目, 信息);
    全部.push(信息);
    if (信息.身份) 身份计数.set(信息.身份, (身份计数.get(信息.身份) || 0) + 1);
  }
  const 索引 = {
    按项, 全部, 身份计数,
    取信息(项, 条目) {
      if (项 && 按项.has(项)) return 按项.get(项);
      if (条目 !== undefined && 按条目.has(条目)) return 按条目.get(条目);
      return null;
    },
    _分组: null,
    _确保分组() {
      if (this._分组) return this._分组;
      const 修订组 = new Map();
      const 实例组 = new Map();
      const 键 = (队列, 会话, 值) => 队列 + "\u0000" + 会话 + "\u0000" + 值;
      for (const 信息 of 全部) {
        const rk = 键(信息.键, 信息.会话, 信息.修订);
        let r = 修订组.get(rk); if (!r) { r = []; 修订组.set(rk, r); } r.push(信息);
        const ik = 键(信息.键, 信息.会话, 信息.实例);
        let i = 实例组.get(ik); if (!i) { i = []; 实例组.set(ik, i); } i.push(信息);
      }
      this._分组 = { 修订组, 实例组 };
      return this._分组;
    },
    有竞争无ID(当前信息, 快照) {
      const { 修订组, 实例组 } = this._确保分组();
      const 当前条目 = 当前信息.条目;
      const 队列 = 快照.队列;
      const 会话 = 快照.会话;
      const r = 修订组.get(队列 + "\u0000" + 会话 + "\u0000" + 快照.配置修订);
      if (r && r.some((x) => x.条目 !== 当前条目)) return true;
      const i = 实例组.get(队列 + "\u0000" + 会话 + "\u0000" + 快照.实例);
      return !!(i && i.some((x) => x.条目 !== 当前条目));
    },
  };
  return 索引;
}

function 建详情配置索引(项们, 当前项) {
  const 当前信息 = 建配置信息(当前项, new Map());
  const 身份计数 = new Map();
  for (const 项 of 项们) {
    const 身份 = 取条目运行身份(项.条目);
    if (身份) 身份计数.set(身份, (身份计数.get(身份) || 0) + 1);
  }
  let 全量 = null;
  const 取全量 = () => {
    if (!全量) 全量 = 建配置索引(项们, new Map([[当前项, 当前信息]]));
    return 全量;
  };
  return {
    当前信息, 身份计数,
    取信息(项, 条目) {
      if (项 === 当前项 || 条目 === 当前项.条目) return 当前信息;
      return 取全量().取信息(项, 条目);
    },
    有竞争无ID(信息, 快照) {
      if (信息 !== 当前信息) return 取全量().有竞争无ID(信息, 快照);
      return 取全量().有竞争无ID(当前信息, 快照);
    },
  };
}

function 有身份ID(快照) {
  return typeof 快照.条目ID === "string" && 快照.条目ID.length > 0;
}

function 建快照索引(快照表) {
  const 按身份 = new Map();
  const 按队列 = new Map();
  const 推入 = (表, 键, 值) => {
    let 列 = 表.get(键);
    if (!列) { 列 = []; 表.set(键, 列); }
    列.push(值);
  };
  for (const s of 快照表) {
    if (!s || typeof s !== "object" || typeof s.队列 !== "string" || typeof s.会话 !== "string") continue;
    推入(按队列, s.队列, s);
    if (有身份ID(s)) 推入(按身份, s.条目ID, s);
  }
  return { 按身份, 按队列 };
}

function 读取快照记录(记录, 快照表) {
  try {
    const s = 记录.取();
    if (s && typeof s === "object" && typeof s.队列 === "string" && typeof s.会话 === "string" && s.队列 === 记录.队列键) 快照表.push(s);
  } catch { /* 单个快照失败不影响接口 */ }
}

function 读全部快照索引(ctx) {
  const 已调用 = new Set();
  const 快照表 = [];
  for (const 记录 of 取运行快照记录们(ctx)) {
    if (已调用.has(记录.取)) continue;
    已调用.add(记录.取);
    读取快照记录(记录, 快照表);
  }
  return 建快照索引(快照表);
}

function 读总览快照索引(ctx, 条目们) {
  const 活跃身份 = new Set();
  let 有活跃 = false;
  for (const 项 of 条目们) {
    if (条目前置状态(项.条目)) continue;
    有活跃 = true;
    const 身份 = 取条目运行身份(项.条目);
    if (身份) 活跃身份.add(身份);
  }
  if (!有活跃) return 建快照索引([]);
  const 已调用 = new Set();
  const 快照表 = [];
  for (const 记录 of 取运行快照记录们(ctx)) {
    // 明确属于其他条目的具名提供者与当前总览无关；无身份元数据的提供者仍需保留以兼容未知归属。
    if (记录.身份 !== null && !活跃身份.has(记录.身份)) continue;
    if (已调用.has(记录.取)) continue;
    已调用.add(记录.取);
    读取快照记录(记录, 快照表);
  }
  return 建快照索引(快照表);
}

function 读详情快照索引(ctx, 当前身份) {
  const 已调用 = new Set();
  const 快照表 = [];
  for (const 记录 of 取运行快照记录们(ctx)) {
    // 只读取明确属于当前条目的记录，以及未登记身份元数据（可能返回当前身份/无 ID 快照）的记录；
    // 明确属于其他条目的提供者不读取。
    const 可相关 = 记录.身份 === null || (当前身份 !== null && 记录.身份 === 当前身份);
    if (!可相关) continue;
    if (已调用.has(记录.取)) continue;
    已调用.add(记录.取);
    读取快照记录(记录, 快照表);
  }
  return 建快照索引(快照表);
}

function 取评估索引(ctx, 条目, 配置, 选项) {
  if (选项.请求索引 && 选项.请求索引.配置索引 && 选项.请求索引.快照索引) return 选项.请求索引;
  const 当前项 = { 条目, 配置 };
  const 项们 = [当前项];
  const 已见条目 = new Set([条目]);
  const 兼收 = (列表) => {
    if (!Array.isArray(列表)) return;
    for (const 项 of 列表) {
      if (!项 || typeof 项 !== "object" || !项.配置) continue;
      if (已见条目.has(项.条目)) continue;
      已见条目.add(项.条目);
      项们.push({ 条目: 项.条目, 配置: 项.配置 });
    }
  };
  兼收(选项.全部绑定条目);
  兼收(选项.其他绑定条目);
  const 配置索引 = 建配置索引(项们);
  const 快照索引 = 读全部快照索引(ctx);
  return { 配置索引, 快照索引 };
}

function 条目前置状态(条目) {
  if (条目?.disabled === true) return { state: "waiting-load", reasonCode: "entry-disabled" };
  const 状态 = 条目?.fiber?.state;
  if (状态 === undefined || 状态 === 0 || 状态 === 5) return { state: "waiting-load", reasonCode: "waiting-runtime" };
  if (状态 === 3 || 状态 === 4) return { state: "unknown", reasonCode: "entry-failed" };
  return null;
}

/**
 * 结合 Loader 条目与消费者只读快照评估运行状态。
 * 身份匹配：Loader 条目（entry.id，含嵌套 include 完整前缀）与快照条目ID直接比较；
 * 对外绑定 ID 仍是 options.id。无条目 ID 的快照只有在本面板全部绑定条目中唯一归属时才可采用，
 * 其他条目也可认领时标记 runtime-ambiguous，不借用其它实例快照。
 * 请求内通过选项.请求索引复用配置与快照索引，每个快照提供者每请求最多读取一次。
 */
export function 评估运行状态(ctx, 条目, 配置, 选项 = {}) {
  const 前置 = 条目前置状态(条目);
  if (前置) return { state: 前置.state, reasonCode: 前置.reasonCode, 快照: null };
  const 索引 = 取评估索引(ctx, 条目, 配置, 选项);
  const 配置索引 = 索引.配置索引;
  const 快照索引 = 索引.快照索引;
  const 当前项 = 选项.当前项 || null;
  const 信息 = 配置索引.取信息(当前项, 条目);
  if (!信息) return { state: "unknown", reasonCode: "runtime-ambiguous", 快照: null };
  const 当前身份 = 信息.身份;
  const 摘要 = 信息.摘要;
  const 修订 = 信息.修订;
  const 键 = 信息.键;
  const 具名本条目 = 当前身份 ? (快照索引.按身份.get(当前身份) || []) : [];
  const 本队快照们 = 快照索引.按队列.get(键) || [];
  const 候选快照们 = 具名本条目.length > 0 ? 具名本条目 : 本队快照们;
  const 身份重复 = !!当前身份 && (配置索引.身份计数.get(当前身份) || 0) > 1;
  const 快照归属 = (s) => {
    if (有身份ID(s)) {
      if (!当前身份 || s.条目ID !== 当前身份) return "none";
      return 身份重复 ? "ambiguous" : "unique";
    }
    if (!(s.会话 === 信息.会话 && (s.配置修订 === 修订 || s.实例 === 摘要.实例标识))) return "none";
    return 配置索引.有竞争无ID(信息, s) ? "ambiguous" : "unique";
  };
  const 带归属 = 候选快照们.map((s) => ({ s, 归属: 快照归属(s) }));
  let 快照 = null;
  let 待生效 = false;
  let 歧义 = false;
  const 精确 = 带归属.filter((x) => x.归属 !== "none" && x.s.队列 === 键 && x.s.会话 === 信息.会话 && x.s.配置修订 === 修订);
  if (精确.length === 1 && 精确[0].归属 === "unique") {
    快照 = 精确[0].s;
  } else if (精确.length > 0) {
    歧义 = true;
  } else {
    if (当前身份) {
      const 按条目 = 带归属.filter((x) => x.归属 !== "none" && 有身份ID(x.s) && x.s.条目ID === 当前身份 && x.s.会话 === 信息.会话);
      if (按条目.length === 1 && 按条目[0].归属 === "unique") {
        快照 = 按条目[0].s;
        待生效 = true;
      } else if (按条目.length > 0) {
        歧义 = true;
      }
    }
    if (!快照 && !歧义) {
      const 按实例 = 带归属.filter((x) => x.归属 !== "none" && !有身份ID(x.s) && x.s.队列 === 键 && x.s.实例 === 摘要.实例标识 && x.s.会话 === 信息.会话);
      if (按实例.length === 1 && 按实例[0].归属 === "unique") {
        快照 = 按实例[0].s;
        待生效 = true;
      } else if (按实例.length > 0) {
        歧义 = true;
      }
    }
    if (!快照 && !歧义 && 当前身份) {
      const 按条目全部 = 带归属.filter((x) => x.归属 !== "none" && 有身份ID(x.s) && x.s.条目ID === 当前身份);
      if (按条目全部.length === 1 && 按条目全部[0].归属 === "unique") {
        快照 = 按条目全部[0].s;
        待生效 = true;
      } else if (按条目全部.length > 0) {
        歧义 = true;
      }
    }
  }
  if (歧义) return { state: "unknown", reasonCode: "runtime-ambiguous", 快照: null };
  if (!快照) return { state: "waiting-load", reasonCode: "waiting-runtime", 快照: null };
  if (快照.停机 === true) return { state: "waiting-load", reasonCode: "runtime-stopped", 快照 };
  if (待生效) return { state: "waiting-restart", reasonCode: "config-mismatch", 快照 };
  if (快照.队列 !== 键 || 快照.会话 !== 信息.会话) {
    return { state: "waiting-restart", reasonCode: "config-mismatch", 快照 };
  }
  if (快照.生命周期有效 !== true) return { state: "unknown", reasonCode: "lifecycle-invalid", 快照 };
  if (快照.消费者资格 !== true) {
    if (快照.消费者 === true) return { state: "unknown", reasonCode: "consumer-lock-lost", 快照 };
    return { state: "passive", reasonCode: "passive", 快照 };
  }
  if (快照.拦截保护 === "不可用") return { state: "unknown", reasonCode: "guard-unavailable", 快照 };
  if (快照.当前阶段 === "等待核查" || 快照.阻塞类别 === "等待核查") {
    return { state: "need-review", reasonCode: "awaiting-review", 快照 };
  }
  return { state: "running", reasonCode: null, 快照 };
}


const 诊断文案 = {
  "entry-disabled": "条目已停用。",
  "entry-failed": "条目启动失败或已卸载。",
  "waiting-runtime": "尚未取得该绑定的运行快照（可能未加载或配置无效）。",
  "runtime-stopped": "实例已停止。",
  "config-mismatch": "配置已修改，等待实例重启生效。",
  "lifecycle-invalid": "实例生命周期失效（可能已停机或失去资格）。",
  "consumer-lock-lost": "消费者锁已丢失或被接管。",
  "guard-unavailable": "动态提问拦截不可用，实例已拒绝派单。",
  "awaiting-review": "有任务等待人工核查。",
  "runtime-ambiguous": "存在多个可匹配的运行实例，无法唯一确认此条目的运行状态。",
};

function 状态诊断(state, reasonCode) {
  if (!reasonCode) return null;
  if (reasonCode === "passive") return { code: "passive", message: "该队列由其它实例持有，本实例为被动。", needsAttention: false };
  return { code: reasonCode, message: 诊断文案[reasonCode] || "运行状态需要核查。", needsAttention: true };
}

function 快照投影(状态, 快照) {
  if (!快照) return null;
  return {
    state: 状态.state,
    reasonCode: 状态.reasonCode,
    consumer: 快照.消费者 === true,
    qualified: 快照.消费者资格 === true,
    lifecycleValid: 快照.生命周期有效 === true,
    guard: 快照.拦截保护 === "可用" ? "available" : (快照.拦截保护 === "不可用" ? "unavailable" : "disabled"),
    stage: typeof 快照.当前阶段 === "string" ? 清理展示文本(快照.当前阶段, 40) : null,
    blocked: 快照.阻塞类别 === "等待核查" ? "awaiting-review" : null,
  };
}

function 概要行(条目项, 标题, ctx, 请求索引) {
  const 配置 = 条目项.配置;
  const 信息 = 请求索引.配置索引.取信息(条目项, 条目项.条目);
  const 摘要 = 信息.摘要;
  const 状态 = 评估运行状态(ctx, 条目项.条目, 配置, { 请求索引, 当前项: 条目项 });
  return {
    id: 条目项.id,
    addressable: 条目项.校验.ok,
    issue: 条目项.校验.issue ?? null,
    revision: 信息.修订,
    bindingStatus: "legacy-queue",
    legacy: true,
    title: 标题 ?? null,
    sessionShort: 会话短标识(配置.sessionId),
    worktreeShort: 工作区短名(摘要.工作区),
    branch: 摘要.期望分支,
    externalAgent: null,
    callCount: null,
    state: 状态.state,
    reasonCode: 状态.reasonCode,
    diagnostic: 状态诊断(状态.state, 状态.reasonCode),
  };
}

function 详情对象(条目项, 标题, ctx, 请求索引) {
  const 配置 = 条目项.配置;
  const 信息 = 请求索引.配置索引.取信息(条目项, 条目项.条目);
  const 摘要 = 信息.摘要;
  const 状态 = 评估运行状态(ctx, 条目项.条目, 配置, { 请求索引, 当前项: 条目项 });
  const 白 = 白名单配置(配置, 摘要);
  return {
    id: 条目项.id,
    addressable: true,
    issue: null,
    revision: 信息.修订,
    bindingStatus: "legacy-queue",
    legacy: true,
    title: 标题 ?? null,
    sessionId: 配置.sessionId,
    sessionShort: 会话短标识(配置.sessionId),
    worktree: 摘要.工作区,
    worktreeShort: 工作区短名(摘要.工作区),
    expectedBranch: 摘要.期望分支,
    queueDir: 配置.queueDir,
    configSource: "legacy-loader-entry",
    dynamicQuestions: 白.disableDynamicQuestions ? "restricted" : "allowed",
    externalAgent: null,
    callCount: null,
    config: 白,
    runtime: 快照投影(状态, 状态.快照),
    diagnostic: 状态诊断(状态.state, 状态.reasonCode),
    state: 状态.state,
    reasonCode: 状态.reasonCode,
  };
}

function 回JSON(res, 状态码, 主体) {
  const 文本 = JSON.stringify(主体);
  res.statusCode = 状态码;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(文本);
}

function 回错误(res, 状态码, 代码, 提示) {
  回JSON(res, 状态码, { error: { code: 代码, message: 提示 } });
}

function 是有效所有者(peer, 路由) {
  return peer?.principal?.kind === "owner" && !peer.signal?.aborted && !路由?.signal.aborted;
}

const 管理操作 = new Map([
  ["/cleanup/list", (m, peer, x, fn) => m.列出核查(peer, fn)],
  ["/cleanup/preview", (m, peer, x, fn) => m.预览核查(peer, x.choiceId, fn)],
  ["/cleanup/confirm", (m, peer, x, fn) => m.确认核查(peer, x.reviewId, fn)],
  ["/sessions/list", (m, peer) => m.列出对话(peer)],
  ["/sessions/install", (m, peer, x, fn) => m.请求安装(peer, x.installId, fn)],
  ["/sessions/preview", (m, peer, x) => m.预览对话(peer, x.choiceId, x.flow)],
  ["/sessions/instruction", (m, peer, x, fn) => m.核对公开指令(peer, x.publicView, fn)],
  ["/sessions/invite", (m, peer, x, fn) => m.生成公开邀请(peer, x.selectionId, fn, x.terms)],
  ["/sessions/terms", (m, peer, x, fn) => m.公开邀请改期(peer, x.actionId, x.terms, fn)],
  ["/sessions/source", (m, peer, x, fn) => m.核对公开来源(peer, x.publicView, fn)],
  ["/sessions/inspect", (m, peer, x, fn) => m.查看公开邀请(peer, x.inviteId, fn)],
  ["/sessions/dismiss", (m, peer, x, fn) => m.结束公开邀请(peer, x.actionId, x.decision, fn)],
  ["/sessions/decide", (m, peer, x, fn) => m.决定公开绑定(peer, x.actionId, x.decision, fn)],
  ["/projects/list", (m, peer) => m.列出项目(peer)],
  ["/projects/preview", (m, peer, x) => m.预览项目规则(peer, x.choiceId, x.mode, x.hours)],
  ["/projects/decide", (m, peer, x) => m.答复项目规则(peer, x.reviewId, x.decision, x.continueToTargets)],
  ["/projects/resume", (m, peer, x) => m.续选项目(peer, x.resumeId)],
  ["/targets/list", (m, peer, x) => m.列出项目对话(peer, x.choiceId)],
  ["/targets/preview", (m, peer, x) => m.预览项目对话(peer, x.choiceId)],
  ["/invitations/issue", (m, peer, x) => m.签发绑定码(peer, x.selectionId, x.timeoutMinutes)],
  ["/grants/timeout", (m, peer, x, fn) => m.修改时限(peer, x.timeoutId, x.timeoutMinutes, fn)],
  ["/invitations/list", (m, peer) => m.列出待绑定(peer)],
  ["/invitations/cancel", (m, peer, x) => m.取消绑定码(peer, x.actionId)],
  ["/invitations/reissue", (m, peer, x) => m.重发绑定码(peer, x.actionId)],
  ["/invitations/review", (m, peer, x) => m.核对申请(peer, x.reviewChoiceId)],
  ["/invitations/decide", (m, peer, x) => m.决定申请(peer, x.reviewId, x.decision)],
  ["/grants/list", (m, peer) => m.列出已绑定(peer)],
  ["/grants/overview", (m, peer) => m.绑定总表(peer)],
  ["/grants/rebind", (m, peer, x) => m.换绑(peer, x.actionId, x.rowId)],
  ["/grants/revoke", (m, peer, x) => m.解除绑定(peer, x.actionId)],
]);
const 编号格式 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// 只接收前端生成的扁平 JSON。字段和值都不含空白或转义，拒绝重复键和歧义表示。
function 解析项目请求(操作, 原文) {
  try {
    const x = JSON.parse(原文);
    if (!x || typeof x !== "object" || Array.isArray(x) ||
        JSON.stringify(x) !== 原文.replace(/[ \n\r\t]/g, "")) return;
    const 仅有 = (...键) => Object.keys(x).length === 键.length && 键.every(k => Object.hasOwn(x, k));
    const 编号 = id => typeof id === "string" && 编号格式.test(id);
    if (操作 === "/setup/status" && (仅有() || (仅有("reviewId") && 编号(x.reviewId)))) return x;
    if (操作 === "/cleanup/list" && 仅有()) return x;
    if (操作 === "/sessions/install" && 仅有("installId") && 编号(x.installId)) return x;
    if (操作 === "/cleanup/preview" && 仅有("choiceId") && 编号(x.choiceId)) return x;
    if (操作 === "/cleanup/confirm" && 仅有("reviewId", "confirmed") && 编号(x.reviewId) && x.confirmed === true) return x;
    if (操作 === "/setup/preview" && 仅有()) return x;
    if (操作 === "/projects/decide" && 仅有("reviewId", "decision", "continueToTargets") &&
        编号(x.reviewId) && x.decision === "approve" && x.continueToTargets === true) return x;
    if (操作 === "/projects/resume" && 仅有("resumeId") && 编号(x.resumeId)) return x;
    if (操作 === "/setup/confirm" && 仅有("reviewId", "confirmed") && 编号(x.reviewId) && x.confirmed === true) return x;
    if (操作 === "/setup/confirm" && 仅有("reviewId", "confirmed", "resetLegacy") &&
        编号(x.reviewId) && x.confirmed === true && x.resetLegacy === true) return x;
    if (操作 === "/legacy/preview" && 仅有("target", "revision") &&
        typeof x.target === "string" && encodeURIComponent(decodeURIComponent(x.target)) === x.target &&
        检查条目编号(decodeURIComponent(x.target)).ok &&
        typeof x.revision === "string" && /^[a-f0-9]{16}$/.test(x.revision)) return x;
    if (操作 === "/legacy/remove" && 仅有("reviewId", "confirmed") && 编号(x.reviewId) && x.confirmed === true) return x;
    if (["/projects/list", "/sessions/list", "/invitations/list", "/grants/list", "/grants/overview", "/grants/indicators"].includes(操作) && 仅有()) return x;
    if (操作 === "/grants/rebind" && 仅有("actionId", "rowId") && 编号(x.actionId) && 编号(x.rowId)) return x;
    if (操作 === "/invitations/issue" && 仅有("selectionId") && 编号(x.selectionId)) return x;
    if (操作 === "/sessions/preview" && 仅有("choiceId", "flow") && 编号(x.choiceId) && x.flow === "public") return x;
    if (["/sessions/source", "/sessions/instruction"].includes(操作) && 仅有("publicView") && 编号(x.publicView)) return x;
    if (操作 === "/sessions/decide" && 仅有("actionId", "decision") && 编号(x.actionId) &&
        ["approve", "revoke"].includes(x.decision)) return x;
    if (操作 === "/sessions/dismiss" && 仅有("actionId", "decision") && 编号(x.actionId) &&
        ["cancel", "reject"].includes(x.decision)) return x;
    if (操作 === "/sessions/inspect" && 仅有("inviteId") && typeof x.inviteId === "string" && /^WB-[0-9a-f]{32}$/.test(x.inviteId)) return x;
    if (x.timeoutMinutes === null || (Number.isSafeInteger(x.timeoutMinutes) && x.timeoutMinutes > 0 &&
        x.timeoutMinutes <= Math.floor(2147483647 / 60000))) {
      if (操作 === "/sessions/invite" || 操作 === "/sessions/terms") {
        const key = 操作 === "/sessions/invite" ? "selectionId" : "actionId";
        if (仅有(key, "bindingUntil", "timeoutMinutes") && 编号(x[key]) &&
            (x.bindingUntil === null || Number.isSafeInteger(x.bindingUntil))) {
          return { ...x, terms: { bindingUntil: x.bindingUntil, timeoutMinutes: x.timeoutMinutes } };
        }
        return;
      }
      if (操作 === "/grants/timeout" && 仅有("timeoutId", "timeoutMinutes") && 编号(x.timeoutId)) return x;
      if (操作 === "/invitations/issue" && 仅有("selectionId", "timeoutMinutes") && 编号(x.selectionId)) return x;
    }
    if (操作 === "/invitations/review" && 仅有("reviewChoiceId") && 编号(x.reviewChoiceId)) return x;
    if (["/invitations/cancel", "/invitations/reissue", "/grants/revoke"].includes(操作) && 仅有("actionId") && 编号(x.actionId)) return x;
    if (["/targets/list", "/targets/preview", "/sessions/preview"].includes(操作) && 仅有("choiceId") && 编号(x.choiceId)) return x;
    if (操作 === "/projects/preview" && 编号(x.choiceId)) {
      if (仅有("choiceId", "mode") && x.mode === "remove") return x;
      if (仅有("choiceId", "mode", "hours") && ["status", "dispatch", "delivery"].includes(x.mode) &&
          [1, 8].includes(x.hours)) return x;
    }
    if (["/projects/decide", "/invitations/decide"].includes(操作) && 仅有("reviewId", "decision") && 编号(x.reviewId) &&
        ["approve", "reject"].includes(x.decision)) return x;
  } catch { /* 不回显输入 */ }
}

function 接入摘要来源校验(行) {
  if (!Array.isArray(行)) return null;
  const 现在 = Date.now(), 已见 = new Set(), 结果 = [];
  for (const 项 of 行) {
    if (!是普通对象(项) || typeof 项.sessionId !== "string" || !项.sessionId ||
        项.sessionId.trim() !== 项.sessionId || /[\u0000-\u001f\u007f]/.test(项.sessionId) ||
        !Number.isSafeInteger(项.expiresAt) || 项.expiresAt <= 现在 || 已见.has(项.sessionId)) return null;
    已见.add(项.sessionId);
    结果.push({ sessionId: 项.sessionId, expiresAt: 项.expiresAt, 原: 项 });
  }
  return 结果;
}

function 接入摘要范围一致(a, b) {
  if (a === b) return true;
  if (!是普通对象(a) || !是普通对象(b) || a.sessionId !== b.sessionId || a.expiresAt !== b.expiresAt ||
      a.bindingId !== b.bindingId || a.revision !== b.revision || a.targetSignal !== b.targetSignal) return false;
  const ca = a.约束, cb = b.约束;
  if (!!ca !== !!cb || (ca && (!是普通对象(ca) || !是普通对象(cb) ||
      ["clientId", "clientName", "kind", "createdAt", "worktree", "branch", "accessMode"].some(k => ca[k] !== cb[k])))) return false;
  if (Array.isArray(a.actions) !== Array.isArray(b.actions)) return false;
  if (Array.isArray(a.actions) && (a.actions.length !== b.actions.length || a.actions.some((v, i) => v !== b.actions[i]))) return false;
  return true;
}

// 只读摘要不创建或轮换任何解绑、审批或发码操作编号。这里只读取当前有效授权集合。
async function 读取接入摘要(管理, peer, 复核) {
  try {
    if (!复核()) return { ok: false, reason: "forbidden" };
    if (typeof 管理?.有效绑定 !== "function") return { ok: false, reason: "unavailable" };
    const 截止 = Date.now() + 60000;
    const 读取 = () => 管理.接入标记 ? 管理.接入标记(peer, 截止) : 管理.有效绑定(peer);
    const 初 = await 读取();
    if (!复核()) return { ok: false, reason: "forbidden" };
    const 行 = 接入摘要来源校验(初);
    if (!行) return { ok: false, reason: "unavailable" };
    const nonce = randomBytes(16).toString("hex");
    const items = 行.map(项 => ({
      key: createHash("sha256").update(JSON.stringify([nonce, 项.sessionId]), "utf8").digest("hex"),
      expiresAt: 项.expiresAt,
    }));
    const 新 = await 读取();
    if (!复核()) return { ok: false, reason: "forbidden" };
    const 新行 = 接入摘要来源校验(新);
    const 新表 = 新行 && new Map(新行.map(项 => [项.sessionId, 项]));
    if (!新行 || !新表 || 新表.size !== 行.length || 行.some(项 => {
      const 后 = 新表.get(项.sessionId);
      return !后 || 后.expiresAt !== 项.expiresAt || !接入摘要范围一致(项.原, 后.原);
    })) return { ok: false, reason: "unavailable" };
    if (行.some(项 => 项.expiresAt <= Date.now())) return { ok: false, reason: "unavailable" };
    return { ok: true, nonce, items };
  } catch { return { ok: false, reason: "unavailable" }; }
}

function 同源面板请求(req, 端口) {
  const 套 = req.socket, host = "127.0.0.1:" + 端口;
  const 头 = req.headersDistinct;
  const 唯一 = (名, 值) => 头[名]?.length === 1 && 头[名][0] === 值;
  return 套.localAddress === "127.0.0.1" && 套.localPort === 端口 && 套.remoteAddress === "127.0.0.1" &&
    唯一("host", host) && 唯一("origin", "http://" + host) && 唯一("sec-fetch-site", "same-origin") &&
    唯一("x-waybill-panel", "1");
}

async function 读项目正文(req, signal) {
  const 头 = req.headersDistinct;
  if (头["content-type"]?.length !== 1 || 头["content-type"][0] !== "application/json" ||
      头["content-encoding"] || 头["transfer-encoding"] || 头.expect ||
      头["content-length"]?.length !== 1 || !/^[1-9]\d{0,3}$/.test(头["content-length"][0])) return;
  const 长度 = Number(头["content-length"][0]);
  if (长度 > 1024) return;
  const 停止 = () => req.destroy();
  const 限时 = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  限时.throwIfAborted();
  限时.addEventListener("abort", 停止, { once: true });
  try {
    const 块 = [];
    let 已读 = 0;
    for await (const b of req) {
      已读 += b.length;
      if (已读 > 长度) return;
      块.push(b);
    }
    if (req.complete && 已读 === 长度) return Buffer.concat(块).toString("utf8");
  } finally { 限时.removeEventListener("abort", 停止); }
}

// 当前 DSH 的 lookup 只给设备展示信息，API owner 也能声明 answer。
// 仅查本次已认证 Peer 对应的登录登记。内部字段变化或服务缺失时停止项目管理，不读 Cookie。
function 取浏览器登录(hub, peer) {
  if (peer?.principal?.kind !== "owner" || peer.interactions !== "answer" ||
      !(peer.signal instanceof AbortSignal) || peer.signal.aborted) return;
  const 登记 = hub?.peers?.get(peer);
  if (登记?.source === "login" && 登记.ended?.signal instanceof AbortSignal &&
      !登记.ended.signal.aborted && hub.lookup(peer)) return 登记;
}

// 专用 Upgrade 协议只由隔离执行宿主显式启用。宿主先做来源检查，客户端另行认证。
// 不接受浏览器 WebSocket、代理头、Cookie、预发数据或带参数的路径。
const 客户端路径 = "/api/waybill/client";
const 客户端协议 = "waybill-client-v1";
const 登记协议 = "waybill-open-v1";
const 单次协议 = "waybill-call-v1";
const 接入限额 = new WeakMap();
function 每分钟(上限) {
  const 次数 = [];
  return () => {
    const 当前 = performance.now();
    while (次数.length && 当前 - 次数[0] >= 60000) 次数.shift();
    if (次数.length >= 上限) return false;
    次数.push(当前);
    return true;
  };
}

function 挂载本机客户端(服, signal, 在位, 建立) {
  const 端口 = 取本机监听端口(服);
  if (!端口 || typeof 服.registerUpgrade !== "function") return;
  if (!接入限额.has(建立)) 接入限额.set(建立, { 尝试: 每分钟(60), 签发: 每分钟(12) });
  const 限额 = 接入限额.get(建立);
  const 连接们 = new Set();
  // 单次命令共用原非交互 Peer、回执和去重表，不在新连接上重新签发或续期。
  // 随路由换代的公开标识只防端口误用，不能代替受信启动器核实本机服务。
  const instanceId = randomUUID(), 已登记 = new Map();
  function 保留(客户) {
    if (客户.signal.aborted || 已登记.size >= 8 || 已登记.has(客户.clientId)) return false;
    const id = 客户.clientId;
    已登记.set(id, 客户);
    客户.signal.addEventListener("abort", () => 已登记.delete(id), { once: true });
    return true;
  }
  let 可用 = false;
  const 在线 = () => 可用 && !signal.aborted && 在位() && 取本机监听端口(服) === 端口;

  function 接入(req, socket, head, peer) {
    let 客户, 定时, 随连接注销 = true;
    // 分次连接中断只撤掉该连接的等待，登记身份和执行生命周期保持独立。
    const 连接 = new AbortController();
    function 关闭(答复) {
      连接.abort();
      if (连接们.delete(关闭)) {
        clearTimeout(定时);
        客户?.signal.removeEventListener("abort", 中止);
        if (随连接注销) 客户?.关闭();
      }
      if (答复) socket.end(JSON.stringify(答复) + "\n");
      else socket.destroy();
    }
    const 中止 = () => 关闭();
    try {
      if (!在线() || !限额.尝试() || peer != null || req.method !== "GET" || req.url !== 客户端路径 ||
          req.httpVersion !== "1.1" || head.length || socket.destroyed || socket.localPort !== 端口 ||
          socket.localAddress !== "127.0.0.1" || socket.remoteAddress !== "127.0.0.1") return 关闭();
      const 头 = req.headersDistinct;
      const 协议 = 头.upgrade?.[0];
      const 登记 = 协议 === 登记协议, 单次 = 协议 === 单次协议;
      if (req.rawHeaders.length !== 6 || Object.keys(头).length !== 3 ||
          头.host?.[0] !== "127.0.0.1:" + 端口 || 头.connection?.[0] !== "Upgrade" ||
          (!登记 && !单次 && 协议 !== 客户端协议) || 连接们.size >= 8 ||
          (登记 && 已登记.size >= 8) || (!单次 && !限额.签发())) return 关闭();

      连接们.add(关闭);
      socket.once("close", 中止);
      socket.once("end", 中止);
      socket.once("error", 中止);
      let 欢迎;
      if (单次) {
        随连接注销 = false;
        欢迎 = { instanceId };
      } else {
        let credential;
        客户 = 建立(b => { credential = b.toString("base64url"); return true; });
        if (!客户 || !在线() || !连接们.has(关闭) || 客户.signal.aborted) {
          客户?.关闭();
          return 关闭();
        }
        客户.signal.addEventListener("abort", 中止, { once: true });
        const { clientId, expiresAt } = 客户;
        欢迎 = { clientId, expiresAt, credential, ...(登记 && { instanceId }) };
      }
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + 协议 +
        "\r\nCache-Control: no-store\r\n\r\n" + JSON.stringify(欢迎) + "\n");
      欢迎 = undefined;
      // 单次连接认证失败只关闭本次连接，不能凭公开编号注销别人的授权。
      let 缓冲 = "", 就绪 = 单次, 忙 = false;
      const 可请求 = 每分钟(120);
      定时 = setTimeout(中止, 5000).unref();
      socket.on("data", async 块 => {
        try {
          if (忙 || !在线() || !连接们.has(关闭) || 缓冲.length + 块.length > (就绪 ? 22528 : 512)) return 关闭();
          if (!单次 && 就绪 && !缓冲) 定时 = setTimeout(中止, 5000).unref();
          缓冲 += 块.toString("latin1");
          if (!缓冲.startsWith("{")) return 关闭();
          if (!缓冲.includes("\n")) return;
          clearTimeout(定时);
          if (!可请求() || !/^[\x20-\x7e]+\n$/.test(缓冲)) return 关闭();
          const x = JSON.parse(缓冲);
          if (!x || typeof x !== "object" || Array.isArray(x) || JSON.stringify(x) + "\n" !== 缓冲 ||
              (x.op !== "dispatch" && 缓冲.length > 512) ||
              (!就绪 && x.op !== "ready") || (就绪 && x.op === "ready")) return 关闭();
          缓冲 = "";
          忙 = true;
          if (单次) {
            客户 = 已登记.get(x.clientId);
            if (!客户 || 客户.signal.aborted) return 关闭();
            客户.signal.addEventListener("abort", 中止, { once: true });
            delete x.clientId;
          }
          const 答复 = await 客户.请求(x, 连接.signal);
          忙 = false;
          // 注销已认证即生效，即使调用进程没有等到响应。
          if (答复?.state === "closed") {
            随连接注销 = true;
            return 关闭(答复);
          }
          if (!答复 || !在线() || !连接们.has(关闭) || 客户.signal.aborted) return 关闭();
          const 结果 = 客户.核对答复(x, 答复);
          if (!结果 || 客户.signal.aborted) return 关闭();
          if (登记) {
            if (结果.state !== "ready" || !保留(客户)) return 关闭();
            随连接注销 = false;
          }
          if (登记 || 单次) return 关闭(结果);
          就绪 = true;
          if (!socket.write(JSON.stringify(结果) + "\n")) 关闭();
        } catch { 关闭(); }
      });
    } catch { 关闭(); }
  }

  const 撤销 = 服.registerUpgrade({ path: 客户端路径, auth: "anonymous", handler: 接入 });
  if (typeof 撤销 !== "function") return;
  可用 = true;
  return () => {
    可用 = false;
    for (const 关闭 of 连接们) 关闭();
    for (const 客户 of 已登记.values()) 客户.关闭();
    撤销();
  };
}

// 仅 personal-panel 的本机所有者可以主动复核。常规列表、详情和默认只读入口不探测队列。
function 创建旧配置维护(ctx, 宿主, 协调目录, 协调一致) {
  const 复核表 = new WeakMap();
  const 编辑器 = 服务身份(取配置编辑器(ctx));
  const 支持 = () => 编辑器 && 服务身份(取配置编辑器(ctx)) === 编辑器 &&
    ["entries", "configuration", "load", "exclusive", "synchronize", "commit"].every(k => typeof 编辑器[k] === "function") &&
    typeof 宿主.占用目标 === "function";
  function 要求(条件, 原因 = "legacy_changed") {
    if (!条件) throw new Error(原因);
  }
  function 规范目录(p) {
    要求(typeof p === "string" && isAbsolute(p) && resolve(p) === p &&
      lstatSync(p).isDirectory() && realpathSync.native(p) === p, "legacy_path");
    return 规范化路径(p);
  }
  function 空目录(p) {
    const 目录 = opendirSync(p);
    try { 要求(!目录.readSync(), "legacy_files"); }
    finally { 目录.closeSync(); }
  }
  function 核对空闲(目标, 移除后 = false) {
    const { 会话, 工作区, 队列目录, 管理目录, 协调目录: 旧协调 } = 目标.摘要;
    要求(协调一致() && 规范目录(旧协调) === 规范目录(协调目录), "legacy_path");
    const q = 规范目录(队列目录), w = 规范目录(工作区);
    规范目录(管理目录);
    要求(会话.trim() === 会话 && 宿主.占用目标()?.has(会话) === false, "legacy_busy");
    for (const x of 列出绑定条目(编辑器)) {
      if (!移除后 && x.条目 === 目标.条目) continue;
      要求(x.id !== 目标.id && x.配置.sessionId.trim() !== 会话 && 规范化路径(x.配置.queueDir) !== q, "legacy_busy");
    }
    for (const x of 取运行快照记录们(ctx)) {
      要求(x.会话 && x.会话 !== 会话 && x.队列键 !== q && x.身份 !== 目标.身份, "legacy_busy");
    }
    // 不判锁死活、不夺锁。不读取任何任务内容，非空目录转人工核查。
    const 协调 = 取协调器(协调目录);
    if (lstatSync(协调.锁目录, { throwIfNoEntry: false })) 规范目录(协调.锁目录);
    for (const 键 of ["consumer:" + q, "recover:" + q, "session:" + 会话, "worktree:" + w])
      要求(!lstatSync(协调.原子锁文件(键), { throwIfNoEntry: false }), "legacy_busy");
    空目录(队列目录);
    空目录(管理目录);
  }

  // 只接受当前 profile 直接插入、自身已停用的单条声明。不连带清除同 ID 覆写或位置依赖。
  function 来源(目标, 补丁们) {
    let 位置;
    function 检查子组(行们) {
      if (!Array.isArray(行们)) return;
      for (const row of 行们) {
        要求(row?.id !== 目标.id, "legacy_source");
        if (row?.group) 检查子组(row.config);
      }
    }
    for (const [i, p] of 补丁们.entries()) {
      要求(p.id !== 目标.id && p.before !== 目标.id && p.after !== 目标.id, "legacy_source");
      检查子组(p.config);
      for (const [j, row] of (p.insert ?? []).entries()) {
        if (row.group) 检查子组(row.config);
        if (row.id !== 目标.id) continue;
        要求(!位置 && row.name === 包身份.名称 && row.disabled === true && !row.group &&
          isDeepStrictEqual(row.config, 目标.条目.options.config), "legacy_source");
        位置 = { i, j };
      }
    }
    return 位置;
  }
  function 核实(id, revision, 原) {
    要求(支持(), "legacy_source");
    const 项 = 列出绑定条目(编辑器).find(x => x.id === id);
    要求(项?.校验.ok && 项.条目.disabled === true && !项.条目.fiber && (!原 || 原.条目 === 项.条目));
    const { 摘要, 修订 } = 配置摘要与修订(项.配置);
    要求(修订 === revision && !项.配置.mode);
    const 目标 = { id, revision, 摘要, 条目: 项.条目, 身份: 取条目运行身份(项.条目) };
    const 声明 = 编辑器.configuration().filter(x => x.entry === 项.条目);
    要求(声明.length === 1 && 声明[0].inserted === true, "legacy_source");
    const { profile, home } = 编辑器.load();
    const 位置 = 来源(目标, profile.patches);
    要求(位置 && !来源(目标, home) && !来源(目标, profile.layers.flatMap(x => x.patches)), "legacy_source");
    const 路径 = 编辑器.documentPath;
    要求(lstatSync(路径).isFile() && realpathSync.native(路径) === 路径, "legacy_path");
    const 指纹 = createHash("sha256").update(readFileSync(路径)).digest("hex");
    要求(!原 || (原.指纹 === 指纹 && 原.路径 === 路径 && 原.身份 === 目标.身份));
    核对空闲(目标);
    return { ...目标, 路径, 指纹, 位置 };
  }

  async function 操作(登录, x, 仍有效) {
    let 已尝试写入 = false;
    try {
      const 原 = 复核表.get(登录);
      if (!x.reviewId) {
        复核表.delete(登录);
        const 目标 = 核实(decodeURIComponent(x.target), x.revision);
        要求(仍有效(), "forbidden");
        const reviewId = randomUUID();
        复核表.set(登录, { ...目标, reviewId, 截止: performance.now() + 60000 });
        return { ok: true, reviewId, target: x.target, revision: x.revision };
      }
      要求(原 && 原.reviewId === x.reviewId);
      复核表.delete(登录);
      function 复核() {
        要求(仍有效(), "forbidden");
        要求(performance.now() < 原.截止);
        return 核实(原.id, 原.revision, 原);
      }
      复核();
      // DSH 0.3.0-rc.2 的 remove(entry) 会连带删除覆写，且拿锁后没有条件检查。
      // 复用宿主的加锁、加载、原子提交和失败回退；内部接口不匹配时不退回无条件删除。
      let 核实完成 = false;
      await 编辑器.exclusive(async () => {
        复核();
        const 补丁 = await 编辑器.synchronize(原.条目);
        复核();
        要求(来源(原, 补丁), "legacy_source");
        let 预期;
        await 编辑器.commit(补丁, new Map(), (文档, 列表) => {
          const { 位置: { i, j } } = 复核();
          要求(isDeepStrictEqual(文档.toJS(), 编辑器.load().profile.patches), "legacy_source");
          const 插入 = 列表.items[i].get("insert");
          要求(插入.items[j].get("id") === 原.id && 插入.items[j].get("disabled") === true);
          插入.items.splice(j, 1);
          if (!插入.items.length) 列表.items.splice(i, 1);
          预期 = 文档.toJS();
          已尝试写入 = true;
        });
        要求(已尝试写入 && 支持());
        const 当前 = 编辑器.load().profile.patches;
        要求(isDeepStrictEqual(当前, 预期) && !来源(原, 当前) && !编辑器.entries().some(e => e.options.id === 原.id));
        核对空闲(原, true);
        核实完成 = true;
      });
      要求(核实完成);
      return { ok: true, removed: true, reviewId: x.reviewId };
    } catch (e) {
      const 允许 = ["legacy_changed", "legacy_path", "legacy_files", "legacy_busy", "legacy_source", "forbidden"];
      return { ok: false, reason: 已尝试写入 ? "legacy_uncertain" : 允许.includes(e?.message) ? e.message : "legacy_unavailable" };
    }
  }
  return { 支持, 操作 };
}

// 首次准备不依赖已有动态权限。旧入口撤下时只允许提示重新核实，不能沿用旧凭证。
function 接入首次准备(ctx, 原处理, 准备, 在位 = () => true) {
  if (!准备) return 原处理;
  return async (req, res, peer, 路由) => {
    if (!req.url?.startsWith(路由前缀 + "/setup/")) return 原处理(req, res, peer, 路由);
    const 拒绝 = () => 回错误(res, 403, "forbidden", "需要当前本机管理页面");
    const 无效 = () => 回错误(res, 400, "invalid_request", "首次准备请求无效");
    try {
      const 端口 = 取本机监听端口(ctx.get("webServer"));
      const 登记 = 取浏览器登录(ctx.get("deviceHub"), peer);
      const 在线 = () => !res.destroyed && 在位() && 是有效所有者(peer, 路由) &&
        取浏览器登录(ctx.get("deviceHub"), peer) === 登记 && 取本机监听端口(ctx.get("webServer")) === 端口;
      if (!登记 || !端口 || !在线() || !同源面板请求(req, 端口)) return 拒绝();
      if (req.method !== "POST") {
        res.setHeader("Allow", "POST");
        return 回错误(res, 405, "method_not_allowed", "只支持 POST");
      }
      const 操作 = req.url.slice(路由前缀.length);
      const 原文 = await 读项目正文(req, AbortSignal.any([路由.signal, peer.signal, 登记.ended.signal]));
      if (res.destroyed) return;
      if (!在线()) return 拒绝();
      const x = 原文 && 解析项目请求(操作, 原文);
      if (!x) return 无效();
      const 结果 = await 准备(操作.slice("/setup/".length), x, 登记, 路由, 在线);
      if (res.destroyed) return;
      if (结果.ok && 路由.signal.aborted && 操作 === "/setup/confirm")
        return 回JSON(res, 202, { ok: true, state: "verify" });
      if (!在线() || 结果.reason === "forbidden") return 拒绝();
      return 回JSON(res, 结果.ok ? (结果.state === "verify" ? 202 : 200) :
        (["setup_review", "setup_coordination", "setup_pending", "setup_stale"].includes(结果.reason) ? 409 : 503), 结果);
    } catch { if (!res.destroyed && !res.headersSent) return 拒绝(); }
  };
}

// 先把 当前管理入口 传给启动执行宿主，恢复完成后挂载返回的端。
// 一次挂载占用现有管理成员池中的一个席位，不另开端口、不替换现任成员。
export function 创建项目管理入口(ctx) {
  const 登录们 = new WeakMap();

  function 当前管理入口(peer) {
    const 项 = 登录们.get(peer);
    if (!项 || 项.signal.aborted) return;
    try {
      if (项.在位() && 取浏览器登录(项.ctx.get("deviceHub"), peer) === 项.登记) return 项.signal;
    } catch { /* 服务不可用时不再信任旧页 */ }
    登录们.delete(peer);
    项.失效.abort();
  }

  function 挂载({ 管理, 宿主, 建立临时客户端, 公开入口, 协调一致 = () => true, 旧配置维护目录, 准备 }, 挂载环境 = ctx) {
    const ctx = 挂载环境;
    const 服务 = ["webServer", "deviceHub", "connection"];
    const 原 = 服务.map(k => 服务身份(ctx.get(k)));
    const 服 = ctx.get("webServer"), 端口 = 取本机监听端口(服);
    // 路由类型固定在宿主挂载时。不能由页面开关或请求字段把项目选择切换为对话直选。
    const 对话入口 = typeof 管理?.列出对话 === "function" && typeof 管理?.预览对话 === "function";
    const 项目入口 = typeof 管理?.答复项目规则 === "function";
    if (!端口 || !原.every(Boolean) || 对话入口 === 项目入口 || !宿主?.已关闭) {
      throw new Error("绑定管理入口未就绪");
    }
    const 生命周期 = new AbortController();
    const 在位 = () => !生命周期.signal.aborted && 服务.every((k, i) => 服务身份(ctx.get(k)) === 原[i]) &&
      取本机监听端口(服) === 端口;
    const 维护 = 旧配置维护目录 && 创建旧配置维护(ctx, 宿主, 旧配置维护目录, 协调一致);
    const 只读 = 建面板处理器({ ctx, 管理能力(req, peer, 路由) {
      const 动态 = 在位() && typeof 管理.绑定总表 === "function" && typeof 管理.解除绑定 === "function" &&
        req.headers.host === "127.0.0.1:" + 端口 && req.headers["sec-fetch-site"] === "same-origin" &&
        !!取浏览器登录(ctx.get("deviceHub"), peer);
      const projectScope = 动态 && typeof 管理.列出项目 === "function" &&
        typeof 管理.预览项目规则 === "function" && typeof 管理.答复项目规则 === "function";
      const sessionScope = 动态 && 对话入口;
      const targetSelection = sessionScope || (projectScope && typeof 管理.列出项目对话 === "function" && typeof 管理.预览项目对话 === "function");
      const applicationReview = 动态 && ["列出待绑定", "核对申请", "决定申请"].every(k => typeof 管理[k] === "function");
      const 可管理码 = targetSelection &&
        ["签发绑定码", "列出待绑定", "取消绑定码", "重发绑定码"].every(k => typeof 管理[k] === "function");
      const 一致 = 动态 && 协调一致();
      const 可用 = 一致 && 路由.客户端已挂载;
      return { dynamicBinding: 动态, projectScope, sessionScope, targetSelection,
        legacyRemoval: 动态 && !!维护?.支持(),
        pendingCleanup: 动态 && 宿主.待收尾?.()?.length > 0, coordinationConflict: 动态 && !一致,
        invitationCodes: 可管理码 && 可用, invitationCancelOnly: 可管理码 && !可用,
        rebind: !公开入口 && applicationReview && targetSelection && typeof 管理.换绑 === "function",
        applicationReview, applicationApproval: applicationReview && 一致 };
    } });
    async function 处理(req, res, peer, 路由) {
      const 操作 = req.url?.startsWith(路由前缀) ? req.url.slice(路由前缀.length) : "";
      const 是维护 = 维护 && 操作.startsWith("/legacy/");
      if (!是维护 && !/^\/(projects|targets|sessions|invitations|grants|cleanup)\//.test(操作)) return 只读(req, res, peer, 路由);
      const 拒绝 = () => 回错误(res, 403, "forbidden", "需要当前本机管理页面");
      const 无效 = () => 回错误(res, 400, "invalid_request", 对话入口 ? "对话请求无效" : "项目请求无效");
      try {
        if (!在位() || 路由.signal.aborted || !同源面板请求(req, 端口)) return 拒绝();
        const 登记 = 取浏览器登录(ctx.get("deviceHub"), peer);
        if (!登记) return 拒绝();
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST");
          return 回错误(res, 405, "method_not_allowed", "只支持 POST");
        }
        const 是摘要 = 操作 === "/grants/indicators";
        // 0.8 的设置页只允许公开邀请与原对话任务核查。过期页面不能降回旧绑定码。
        if (公开入口 && !是摘要 && 操作 !== "/grants/overview" &&
            !操作.startsWith("/sessions/") && !操作.startsWith("/cleanup/")) return 无效();
        if ((项目入口 && 操作.startsWith("/sessions/")) ||
            (对话入口 && /^\/(projects|targets)\//.test(操作))) return 无效();
        if (操作.startsWith("/cleanup/") && (!对话入口 || !管理.列出核查)) return 无效();
        const 执行 = 管理操作.get(操作);
        if (!执行 && !是摘要 && !是维护) return 无效();
        const 原文 = await 读项目正文(req, AbortSignal.any([路由.signal, peer.signal, 登记.ended.signal, 生命周期.signal]));
        if (res.destroyed) return;
        if (!在位() || 路由.signal.aborted || 取浏览器登录(ctx.get("deviceHub"), peer) !== 登记) return 拒绝();
        const x = 原文 && 解析项目请求(操作, 原文);
        if (公开入口 && 操作 === "/sessions/preview" && x?.flow !== "public") return 无效();
        if (!x || ((操作 === "/grants/timeout" || Object.hasOwn(x, "timeoutMinutes")) &&
            (!对话入口 || !管理.修改时限))) return 无效();
        if ((["/invitations/issue", "/invitations/reissue", "/grants/rebind"].includes(操作) ||
            (操作 === "/invitations/decide" && x.decision === "approve")) && !协调一致())
          return 回错误(res, 503, "coordination_conflict", "请先核对旧队列与普通模式的协调目录。");
        // 客户端通道冲突时仍能取消旧码、解绑。换绑必须在撤销原授权之前拒绝。
        if (!路由.客户端已挂载 && (["/sessions/instruction", "/sessions/invite", "/sessions/install"].includes(操作) || x.flow === "public"))
          return 回错误(res, 503, "client_unavailable", "客户端通道暂不可用，无法发出邀请。");
        if (!路由.客户端已挂载 && ["/invitations/issue", "/invitations/reissue", "/grants/rebind"].includes(操作))
          return 回错误(res, 503, "client_unavailable", "客户端通道暂不可用，无法生成绑定码。");
        let 项 = 登录们.get(peer);
        if (项?.路由 !== 路由 || 项.登记 !== 登记 || 项.signal.aborted) {
          项?.失效.abort();
          const 失效 = new AbortController();
          const signal = AbortSignal.any([路由.signal, 生命周期.signal, 登记.ended.signal, peer.signal, 失效.signal]);
          项 = { 路由, 在位, 登记, 失效, signal, ctx };
          登录们.set(peer, 项);
          signal.addEventListener("abort", () => {
            if (登录们.get(peer) === 项) 登录们.delete(peer);
          }, { once: true });
        }
        const 复核 = () => 在位() && !路由.signal.aborted && !登记.ended.signal.aborted && !peer.signal.aborted &&
          取浏览器登录(ctx.get("deviceHub"), peer) === 登记 && 当前管理入口(peer) === 项.signal;
        const 结果 = 是维护 ? await 维护.操作(项.signal, x, () => !res.destroyed && 复核()) :
          是摘要 ? await 读取接入摘要(管理, peer, 复核) : await 执行(管理, peer, x, () => !res.destroyed && 复核() && 协调一致());
        if (res.destroyed) return;
        if (当前管理入口(peer) !== 项.signal || 结果.reason === "forbidden") return 拒绝();
        return 回JSON(res, 结果.ok ? 200 : 409, 结果);
      } catch {
        if (!res.destroyed && !res.headersSent) 回错误(res, 503, "unavailable", 对话入口 ? "对话管理暂不可用" : "项目管理暂不可用");
      }
    }

    let 退出, 停听, 注销;
    function 关闭() {
      if (生命周期.signal.aborted) return;
      生命周期.abort();
      退出?.();
      停听?.();
      注销?.();
    }
    try {
      注销 = ctx.effect(() => 关闭);
      停听 = ctx.on("internal/service", k => {
        if (服务.includes(k) && !在位()) 关闭();
      });
      const 挂载客户端 = !公开入口 && typeof 建立临时客户端 === "function"
        ? (网服, signal) => 挂载本机客户端(网服, signal, 在位, 建立临时客户端) : undefined;
      退出 = 加入管理成员(ctx, { 取网服: () => 在位() ? 服 : null,
        处理: 接入首次准备(ctx, 处理, 准备, 在位), 自动挂载握手: !公开入口, 公开入口, 挂载客户端 });
      宿主.已关闭.then(关闭, 关闭);
      return 关闭;
    } catch (e) { 关闭(); throw e; }
  }
  return Object.freeze({ 当前管理入口, 挂载 });
}

/**
 * 构建只读 API 处理器（GET /api/waybill/v1/overview 与 /bindings/:id）。
 * 路由由 webServer 以 auth: required 注册；处理器内再核验 owner 身份。
 */
export function 建面板处理器({ ctx, 包名 = 包身份.名称, 版本 = 包身份.版本, 记 = null, 管理能力 } = {}) {
  const 日志 = (级别, 文字) => {
    try {
      if (typeof 记 === "function") { 记(级别, 文字); return; }
      ctx?.logger?.[级别]?.("dsh-waybill: " + 文字);
    } catch { /* ignore */ }
  };
  return async function 处理(req, res, peer, 路由) {
    const 拒绝 = () => 回错误(res, 403, "forbidden", "需要 DSH 所有者身份");
    try {
      if (!是有效所有者(peer, 路由)) return 拒绝();
      if (req?.method !== "GET") {
        try { res.setHeader("Allow", "GET"); } catch { /* ignore */ }
        return 回错误(res, 405, "method_not_allowed", "只支持 GET");
      }
      let 地址;
      try { 地址 = new URL(String(req.url ?? "/"), "http://localhost"); }
      catch { return 回错误(res, 400, "invalid_request", "请求地址无效"); }
      if (地址.search !== "") return 回错误(res, 400, "invalid_query", "不支持的查询参数");
      const 路径 = 地址.pathname;
      const 是总览 = 路径 === 路由前缀 + "/overview";
      const 详情匹配 = /^\/api\/waybill\/v1\/bindings\/([^/]+)$/.exec(路径);
      if (!是总览 && !详情匹配) return 回错误(res, 404, "not_found", "接口不存在");
      let 绑定编号 = null;
      if (详情匹配) {
        let 原文;
        try { 原文 = decodeURIComponent(详情匹配[1]); } catch { return 回错误(res, 400, "invalid_id", "绑定 ID 无效"); }
        const 校验 = 检查条目编号(原文);
        if (!校验.ok) return 回错误(res, 400, "invalid_id", "绑定 ID 无效");
        绑定编号 = 原文;
      }
      const 编辑器 = 取配置编辑器(ctx);
      if (!编辑器 || typeof 编辑器.entries !== "function") {
        return 回错误(res, 503, "host_unavailable", "管理服务暂不可用：宿主配置服务缺失");
      }
      const 读取绑定列表 = () => {
        try { return { ok: true, 条目们: 列出绑定条目(编辑器, 包名) }; }
        catch (e) { 日志("warn", "读取绑定列表失败：宿主配置不可用"); return { ok: false }; }
      };
      const 无法读取 = () => 回错误(res, 503, "host_unavailable", "管理服务暂不可用：无法读取配置");
      const 时间 = new Date().toISOString();
      if (是总览) {
        const 最大尝试 = 3;
        let 稳定 = null;
        for (let 尝试 = 0; 尝试 < 最大尝试; 尝试++) {
          const 初读 = 读取绑定列表();
          if (!初读.ok) return 无法读取();
          const 初指纹 = 取绑定列表指纹(初读.条目们);
          const 标题表 = await 取会话标题(ctx, 初读.条目们.map((x) => x.配置.sessionId), peer, 路由);
          if (!是有效所有者(peer, 路由)) return 拒绝();
          const 复读 = 读取绑定列表();
          if (!复读.ok) return 无法读取();
          if (取绑定列表指纹(复读.条目们) === 初指纹) {
            稳定 = { 条目们: 复读.条目们, 标题表 };
            break;
          }
        }
        if (!稳定) return 回错误(res, 409, "bindings_changed", "绑定配置持续变化，请刷新后重试");
        const 条目们 = 稳定.条目们;
        const 标题表 = 稳定.标题表;
        const 配置索引 = 建配置索引(条目们);
        const 快照索引 = 条目们.length > 0 ? 读总览快照索引(ctx, 条目们) : 建快照索引([]);
        const 请求索引 = { 配置索引, 快照索引 };
        const 绑定们 = 条目们.map((项) => 概要行(项, 标题表.get(项.配置.sessionId) ?? null, ctx, 请求索引));
        if (!是有效所有者(peer, 路由)) return 拒绝();
        const 能力 = 管理能力?.(req, peer, 路由);
        const 动态 = 能力?.dynamicBinding === true;
        const 直选 = 动态 && 能力.sessionScope === true && !能力.projectScope;
        const 可选 = 动态 && (直选 || 能力.projectScope === true) && 能力.targetSelection === true;
        return 回JSON(res, 200, {
          apiVersion: 1, pluginVersion: 版本, generatedAt: 时间,
          readOnly: true,
          capabilities: { addBinding: false, editBinding: false, removeBinding: 动态, tasks: false,
            ...(!动态 && 能力?.firstSetup === true && { firstSetup: true }),
            handshake: 路由?.握手已挂载 === true, dynamicBinding: 动态, projectScope: 动态 && 能力.projectScope === true,
            ...(直选 && { sessionScope: true }),
            targetSelection: 可选,
            invitationCodes: 可选 && 能力.invitationCodes === true,
            ...(动态 && 能力.invitationCancelOnly === true && { invitationCancelOnly: true }),
            ...(动态 && 能力.pendingCleanup === true && { pendingCleanup: true }),
            ...(动态 && 能力.legacyRemoval === true && { legacyRemoval: true }),
            ...(动态 && 能力.coordinationConflict === true && { coordinationConflict: true }),
            ...(动态 && 能力.rebind === true && 能力.invitationCodes === true && 能力.applicationReview === true && { rebind: true }),
            applicationReview: 动态 && 能力.applicationReview === true,
            applicationApproval: 动态 && 能力.applicationReview === true && 能力.applicationApproval === true },
          bindingCount: 绑定们.length,
          legacyQueueCount: 绑定们.length,
          bindings: 绑定们,
        });
      }
      const 初读 = 读取绑定列表();
      if (!初读.ok) return 无法读取();
      const 条目们 = 初读.条目们;
      const 命中们 = 条目们.filter((项) => 项.id === 绑定编号);
      if (命中们.length === 0) return 回错误(res, 404, "binding_not_found", "未找到该绑定");
      if (命中们.length > 1) return 回错误(res, 409, "binding_ambiguous", "存在多个同 ID 的配置条目，无法确定目标");
      const 命中 = 命中们[0];
      if (!命中.校验.ok) return 回错误(res, 400, "invalid_id", "绑定 ID 无效");
      const 初始修订 = 配置摘要与修订(命中.配置).修订;
      const 标题表 = await 取会话标题(ctx, [命中.配置.sessionId], peer, 路由);
      if (!是有效所有者(peer, 路由)) return 拒绝();
      const 复核 = 读取绑定列表();
      if (!复核.ok) return 无法读取();
      const 复核条目们 = 复核.条目们;
      const 复核命中们 = 复核条目们.filter((项) => 项.id === 绑定编号);
      if (复核命中们.length === 0) return 回错误(res, 404, "binding_not_found", "未找到该绑定");
      if (复核命中们.length > 1) return 回错误(res, 409, "binding_ambiguous", "存在多个同 ID 的配置条目，无法确定目标");
      const 复核命中 = 复核命中们[0];
      if (!复核命中.校验.ok) return 回错误(res, 400, "invalid_id", "绑定 ID 无效");
      const 复核修订 = 配置摘要与修订(复核命中.配置).修订;
      if (复核修订 !== 初始修订) return 回错误(res, 409, "binding_changed", "绑定配置已变化，请刷新后重试");
      const 配置索引 = 建详情配置索引(复核条目们, 复核命中);
      const 当前信息 = 配置索引.取信息(复核命中, 复核命中.条目);
      const 前置 = 条目前置状态(复核命中.条目);
      const 快照索引 = 前置 ? 建快照索引([]) : 读详情快照索引(ctx, 当前信息.身份);
      const 请求索引 = { 配置索引, 快照索引 };
      const 详情 = 详情对象(复核命中, 标题表.get(复核命中.配置.sessionId) ?? null, ctx, 请求索引);
      if (!是有效所有者(peer, 路由)) return 拒绝();
      return 回JSON(res, 200, {
        apiVersion: 1, pluginVersion: 版本, generatedAt: 时间,
        readOnly: true,
        binding: 详情,
      });
    } catch (e) {
      日志("warn", "处理只读接口请求失败");
      try { if (!res.headersSent) 回错误(res, 500, "internal_error", "服务暂时不可用"); else res.end(); } catch { /* ignore */ }
    }
  };
}

/**
 * 管理入口：严格管理配置下启用；与消费者实例分离，不触碰队列/锁/统计/拦截。
 * 同一宿主多个管理条目共享成员池：只保留一套有效路由，拥有者卸载时交接给仍有效的成员。
 */
export function 应用管理入口(ctx, config, { 包名 = 包身份.名称, 版本 = 包身份.版本, 仅重置 = false } = {}) {
  const 日志 = (级别, 文字) => {
    try { ctx?.logger?.[级别]?.("dsh-waybill: " + 文字); } catch { /* ignore */ }
  };
  if (识别配置角色(config) !== (仅重置 ? "个人" : "管理")) {
    日志("warn", "管理入口：配置不是严格管理模式（仅允许 mode=panel），不启动。");
    return;
  }
  const handler = 接入首次准备(ctx, 建面板处理器({ ctx, 包名, 版本, 管理能力: () => ({ firstSetup: true }) }),
    创建首次准备(ctx, Object.freeze({ ...config }), 仅重置));
  const 建立成员 = (服务ctx) => ({
    标记: Symbol("waybill-panel-member"),
    取网服: () => 取服务(服务ctx, "webServer"),
    处理: handler,
    记: 日志,
    自动挂载握手: !ctx.get?.("profileContext"),
  });
  if (typeof ctx?.inject === "function") {
    try {
      ctx.inject(["webServer"], (子ctx) => {
        try {
          if (typeof 子ctx.effect === "function") {
            子ctx.effect(() => 加入管理成员(子ctx, 建立成员(子ctx)), "dsh-waybill: 管理入口成员");
          } else {
            加入管理成员(子ctx, 建立成员(子ctx));
          }
        } catch { 日志("warn", "管理入口：挂载只读接口成员失败，已降级。"); }
      });
    } catch { 日志("warn", "管理入口：无法等待 webServer 服务，已降级。"); }
    return;
  }
  // 非 Cordis 简化上下文（测试替身 / 直接调用）
  const 成员 = 建立成员(ctx);
  if (typeof ctx?.effect === "function") {
    ctx.effect(() => 加入管理成员(ctx, 成员), "dsh-waybill: 管理入口成员");
  } else if (取服务(ctx, "webServer")) {
    加入管理成员(ctx, 成员);
  } else {
    日志("warn", "管理入口：宿主缺少 webServer 服务，已降级。");
  }
}

/**
 * 动态绑定的宿主适配器。只接收受信策略，不挂载 HTTP。目标许可由宿主按完整 ID
 * 同步提供。对话策略只绑定当前实例。旧项目策略另核对工作树和有效 cwd。
 */
import { execFile } from "node:child_process";
import { 公开邀请指令 } from "./public-invitations.js";
import { addAbortListener } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { 交付答复, 取证参数有效 } from "./panel-delivery.js";
import { 对话动作, 核准动作快照 } from "./panel-access.js";
import { 创建客户端接入端 } from "./panel-admission.js";
import { 创建动态消费者 } from "./panel-reservations.js";
import { 核查受阻, 封存答复, 答复分页 } from "./panel-dialog.js";
import { 创建提问保护, 取运行快照记录们, 服务身份 } from "./panel-host.js";

const 跑 = promisify(execFile);
const 在线 = s => s instanceof AbortSignal && !s.aborted;
const 文本 = s => typeof s === "string" && s.length > 0 && s.trim() === s && !/[\x00-\x1f\x7f]/u.test(s);
const 规范 = p => 文本(p) && isAbsolute(p) && !/^[\\/]{2}/.test(p) && resolve(p) === p;
const 同动作 = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const 失败 = reason => ({ ok: false, reason });
const 对话时限 = 8 * 3600000;
const 有效分钟 = x => x === null || (Number.isSafeInteger(x) && x > 0 && x <= Math.floor(2147483647 / 60000));
const 不可读 = Object.freeze({ state: "unavailable" });

function 项目范围(p) {
  if (!Number.isSafeInteger(p?.expiresAt) || p.expiresAt <= Date.now()) return;
  const actions = 核准动作快照(p.actions);
  if (!actions || !文本(p.branch) || !规范(p.cwd) || !规范(p.worktree)) return;
  const 子 = relative(p.worktree, p.cwd);
  if (isAbsolute(子) || 子 === ".." || 子.startsWith(".." + sep)) return;
  return Object.freeze({ cwd: p.cwd, worktree: p.worktree,
    branch: p.branch, actions, expiresAt: p.expiresAt });
}

function 范围快照(p, sessionId) {
  if (!文本(sessionId) || p?.sessionId !== sessionId || !Number.isSafeInteger(p.createdAt) || p.createdAt < 0) return;
  const 范围 = 项目范围(p);
  if (范围) return Object.freeze({ ...范围, sessionId, createdAt: p.createdAt });
}

function 许可快照(策略, sessionId) {
  if (!文本(sessionId)) return;
  const p = 策略(sessionId);
  if (p?.localVerified !== true || !在线(p.signal)) return;
  const 范围 = 范围快照(p, sessionId);
  if (范围) return Object.freeze({ ...范围, signal: p.signal });
}

function 相同(a, b) {
  if (a?.kind === "session" || b?.kind === "session") return a === b && 在线(a.signal);
  return !!a && !!b && a.signal === b.signal && 在线(a.signal) && a.sessionId === b.sessionId &&
    a.createdAt === b.createdAt && a.cwd === b.cwd && a.worktree === b.worktree && a.branch === b.branch &&
    a.expiresAt === b.expiresAt && 同动作(a.actions, b.actions);
}

function 匹配(h, p) {
  return h?.id === p.sessionId && h.createdAt === p.createdAt && (p.kind === "session" || h.cwd === p.cwd) &&
    (h.origin === undefined || h.origin === "rewind") && (h.delegationDepth === undefined || h.delegationDepth === 0);
}

function 安排到期(表, key, 项, expiresAt, 撤销) {
  function 检查() {
    if (表.get(key) !== 项) return;
    const 剩余 = expiresAt - Date.now();
    if (剩余 <= 0) return 撤销(key);
    项.计时 = setTimeout(检查, Math.min(剩余, 2147483647)).unref();
  }
  检查();
}

// 仅供宿主策略层持有。显式给出每个目标的上限，不从列表、请求或当前 Git 分支推导权限。
// 只把取目标许可交给接入端。换代或撤销后，即使同一 ID 和目录重新出现也须重新核准。
export function 创建目标许可源(ctx) {
  return 创建许可源(ctx, false);
}

function 创建许可源(ctx, 对话) {
  const 记录 = new Map(), 监听 = [];
  let 最新归档;
  const 服务 = new Map();
  const 依赖 = ["sessions", "sessionQuery", "workspaceRegistry", "sessionProjections", "configEditor"];
  if (!对话) 依赖.push("workingDirectory");
  for (const 名 of 依赖) {
    const 提供者 = 服务身份(ctx.get(名));
    if (!提供者) throw new Error("目标服务未就绪");
    服务.set(名, 提供者);
  }
  const 生命周期 = new AbortController();

  function 撤销(id) {
    const 项 = 记录.get(id);
    if (!项) return;
    记录.delete(id);
    clearTimeout(项.计时);
    项.控制.abort();
  }

  function 关闭() {
    if (生命周期.signal.aborted) return;
    生命周期.abort();
    for (const id of 记录.keys()) 撤销(id);
    for (const 注销 of 监听.splice(0)) 注销();
  }

  function 同宿主() {
    if (生命周期.signal.aborted) return false;
    try {
      for (const [名, 原] of 服务) {
        if (服务身份(ctx.get(名)) !== 原) { 关闭(); return false; }
      }
      return true;
    } catch { 关闭(); return false; }
  }

  function 取目标许可(id) {
    const 项 = 记录.get(id);
    if (!项 || !同宿主()) return;
    const { live, 许可 } = 项;
    try {
      const 归档 = ctx.get("workspaceRegistry").archivedSessionIds;
      const 目录 = !对话 && ctx.get("workingDirectory");
      if (Array.isArray(归档) && !归档.includes(id) && !最新归档?.has(id) && ctx.get("sessions").get(id) === live &&
          匹配(live.header, 许可) && (对话 ? live.id === id :
            目录.host(live) === undefined && 目录.get(live) === 许可.cwd && 许可.expiresAt > Date.now()) &&
          在线(许可.signal)) return 许可;
    } catch { /* 失去验证依据即撤销，不等待下次恢复 */ }
    if (记录.get(id) === 项) 撤销(id);
  }

  function 核准(规则) {
    const id = 规则?.sessionId;
    // 先撤旧，更新失败也不能留下宽权限。中止回调可能同步关闭许可源或替换记录。
    撤销(id);
    const 范围 = 对话 ? 文本(id) && Number.isSafeInteger(规则.createdAt) && 规则.createdAt >= 0 &&
      { kind: "session", sessionId: id, createdAt: 规则.createdAt, actions: 对话动作 } : 范围快照(规则, id);
    if (!范围 || !同宿主()) return null;
    let live;
    try { live = ctx.get("sessions").get(id); } catch { return null; }
    if (!live || live.id !== id || 记录.has(id) || 生命周期.signal.aborted) return null;
    const 控制 = new AbortController();
    const 许可 = Object.freeze({ ...范围, localVerified: true, signal: 控制.signal });
    const 项 = { live, 控制, 许可 };
    记录.set(id, 项);
    if (!取目标许可(id)) return null;
    if (!对话) 安排到期(记录, id, 项, 许可.expiresAt, 撤销);
    return 在线(许可.signal) ? 许可 : null;
  }

  try {
    // 归档落盘后，stopActivity 路径可能先等待其他服务，不能只等最后的归档通知。
    for (const 名 of ["workspace/session-stop", "workspace/session-archived"]) {
      监听.push(ctx.on(名, ({ sessionId }) => 撤销(sessionId)));
    }
    监听.push(ctx.on("session/disposed", s => 撤销(s.id)));
    if (对话) 监听.push(ctx.on("domain/changed", change => {
      // 归档持久化早于宿主缓存和停会话事件。复核时两处均须未归档。
      if (change.domain !== "workspace" || change.table !== "") return;
      if (change.operation !== "put" || !Array.isArray(change.value?.archivedSessionIds)) return 关闭();
      最新归档 = new Set(change.value.archivedSessionIds);
      for (const id of 最新归档) 撤销(id);
    }));
    else 监听.push(ctx.on("session/event", (s, event) => {
      if (记录.has(s.id) && event.type === "workspace-root/change") 撤销(s.id);
    }));
    监听.push(ctx.on("internal/service", 名 => { if (服务.has(名)) 同宿主(); }));
    监听.push(ctx.effect(() => 关闭));
  } catch (e) { 关闭(); throw e; }
  return Object.freeze({ 核准, 撤销, 取目标许可, 同宿主, 关闭, signal: 生命周期.signal });
}

// 这里只固定实例身份。选中后才单独计算本次授权期限，刷新候选列表不会续期或改变其他绑定。
function 创建对话策略(ctx) {
  const 源 = 创建许可源(ctx, true);
  return {
    signal: 源.signal, 关闭: 源.关闭, 取目标许可: 源.取目标许可,
    刷新(记录, 归档) {
      if (!源.同宿主()) throw new Error("对话服务已失效");
      for (const [sessionId, r] of 记录) {
        if (r?.live !== true || 归档.has(sessionId) ||
            (r.formatStatus !== undefined && r.formatStatus !== "current")) continue;
        if (!源.取目标许可(sessionId)) 源.核准({ sessionId, createdAt: r.header.createdAt });
      }
    },
  };
}

// 项目策略仅由宿主写入。项目成员决定候选范围，绑定还要经过用户选择、发码和审批。
function 创建项目策略(ctx, 保护目录) {
  const 源 = 创建目标许可源(ctx);
  const 项目表 = new Map(), 归属 = new Map();
  let 版本 = 0;

  // 列表只比较登记路径。预览再检查真实 Git 根，写规则时宿主与面板共用相同限制。
  function 包含(root, path) {
    const r = relative(root, path);
    return !isAbsolute(r) && r !== ".." && !r.startsWith(".." + sep);
  }
  function 与数据重叠(path) {
    return 保护目录.some(dir => 包含(dir, path) || 包含(path, dir));
  }

  function 移除项目(key) {
    const 项 = 项目表.get(key);
    if (!项) return;
    版本++;
    项目表.delete(key);
    clearTimeout(项.计时);
    for (const id of 项.许可目标) 源.撤销(id);
  }

  function 写规则(key, 规则, 面板) {
    if (!文本(key) || !源.同宿主()) return false;
    if (面板 && 项目表.has(key) && !项目表.get(key).面板) return false;
    移除项目(key);
    if (规则 === null) return true;
    try {
      const 范围 = 项目范围(规则);
      const 项目 = ctx.get("workspaceRegistry").get(key);
      if (!范围 || 与数据重叠(范围.cwd) || 与数据重叠(范围.worktree) ||
          项目?.id !== key || 项目.path !== 范围.cwd || 项目表.has(key)) return false;
      const 项 = { 项目, 范围, 面板, 许可目标: new Set() };
      // 仅在已有同目录规则时检查登记交集，不为写规则加载会话。
      for (const 旧 of 项目表.values()) {
        if (旧.范围.cwd === 范围.cwd) {
          const 成员 = new Set(项目.sessionIds);
          for (const id of 旧.许可目标) if (成员.has(id)) 源.撤销(id);
        }
      }
      if (项目表.has(key) || !源.同宿主()) return false;
      项目表.set(key, 项);
      版本++;
      安排到期(项目表, key, 项, 范围.expiresAt, 移除项目);
      return 项目表.get(key) === 项;
    } catch { return false; }
  }

  // 持久写入先发通知，WorkspaceEntity 随后才换缓存。撤销使用新快照，新增只在重新列举时核实。
  const 注销 = ctx.on("domain/changed", change => {
    if (change.domain !== "workspace") return;
    const { table, key, operation, value } = change;
    if (table === "workspaces") {
      const 项 = 项目表.get(key);
      if (!项) return;
      if (operation !== "put" || value?.path !== 项.范围.cwd || !Array.isArray(value.sessionIds)) return 移除项目(key);
      项.最新成员 = new Set(value.sessionIds);
      for (const id of 项.许可目标) if (!项.最新成员.has(id)) 源.撤销(id);
      for (const id of 项.最新成员) {
        const 旧 = 归属.get(id);
        if (旧 && 旧 !== 项 && 旧.范围.cwd === 项.范围.cwd) 源.撤销(id);
      }
    } else if (table === "") {
      const 正常 = operation === "put" && Array.isArray(value?.workspaceIds) && Array.isArray(value.archivedSessionIds);
      const 保留 = new Set(正常 ? value.workspaceIds : []);
      for (const id of 项目表.keys()) if (!保留.has(id)) 移除项目(id);
      if (正常) for (const id of value.archivedSessionIds) 源.撤销(id);
    }
  });

  // 同一目录可能有多个项目。成员归属冲突时不能按遍历顺序把已有许可转交给另一个项目。
  function 归属明确(项, id) {
    for (const 其他 of 项目表.values()) {
      if (其他 !== 项 && 其他.范围.cwd === 项.范围.cwd &&
          (其他.最新成员?.has(id) ?? 其他.项目.sessionIds.includes(id))) return false;
    }
    return true;
  }

  function 取目标许可(id) {
    const 项 = 归属.get(id);
    if (!项) return;
    try {
      const 当前 = ctx.get("workspaceRegistry").get(项.项目.id);
      if (项目表.get(项.项目.id) === 项 && 当前 === 项.项目 && 当前.path === 项.范围.cwd &&
          (!项.最新成员 || 项.最新成员.has(id)) && 当前.sessionIds.includes(id) && 归属明确(项, id)) return 源.取目标许可(id);
    } catch { /* 缺少项目成员依据即撤销 */ }
    源.撤销(id);
  }

  function 刷新(记录, 归档, 限项) {
    if (!源.同宿主()) throw new Error("目标服务已交接");
    for (const [key, 项] of 项目表) {
      if (限项 && 项 !== 限项) continue;
      const { 项目, 范围, 许可目标 } = 项;
      if (范围.expiresAt <= Date.now() || ctx.get("workspaceRegistry").get(key) !== 项目 || 项目.path !== 范围.cwd) {
        移除项目(key);
        continue;
      }
      // 列表查询是异步的，迟到的列表可能缺少后加入的成员，不能据此撤销有效授权。
      for (const h of 项目.getSessionHeaders()) {
        const id = h.id, r = 记录.get(id);
        if (r?.live !== true || 归档.has(id) || (项.最新成员 && !项.最新成员.has(id)) ||
            (r.formatStatus !== undefined && r.formatStatus !== "current")) continue;
        const p = { ...范围, sessionId: id, createdAt: h.createdAt };
        if (!匹配(h, p) || !匹配(r.header, p)) continue;
        if (!归属明确(项, id)) { 源.撤销(id); continue; }
        const 旧 = 源.取目标许可(id);
        if (旧 && 归属.get(id) === 项 && 旧.createdAt === p.createdAt) continue;
        const 新 = 源.核准(p);
        if (!新) continue;
        归属.set(id, 项);
        许可目标.add(id);
        新.signal.addEventListener("abort", () => { 许可目标.delete(id); 归属.delete(id); }, { once: true });
      }
    }
  }

  源.signal.addEventListener("abort", () => {
    for (const 项 of 项目表.values()) clearTimeout(项.计时);
    项目表.clear();
    注销();
  }, { once: true });
  return {
    与数据重叠,
    更新项目规则: (key, 规则) => 写规则(key, 规则, false),
    应用面板规则: (key, 规则) => 写规则(key, 规则, true),
    清理到期() {
      for (const [key, 项] of 项目表) if (项.范围.expiresAt <= Date.now()) 移除项目(key);
    },
    现行: key => 项目表.get(key), 属于: (id, 项) => 归属.get(id) === 项, 同宿主: 源.同宿主,
    取目标许可, 刷新, 关闭: 源.关闭, signal: 源.signal, get 版本() { return 版本; },
  };
}

// 使用标题投影，禁止为补标题回放历史。缓存缺失时回退短标识。
function 标题(ctx, header, live) {
  try {
    const 服务 = ctx.get("sessionProjections");
    const 块 = live ? 服务.getProjections(live, ["title"]) : 服务.getProjectionsFromCache(header, ["title"]);
    const t = 块?.values?.title;
    return typeof t === "string" ? t.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, " ").trim().slice(0, 500) : "";
  } catch { return ""; }
}

// 对话选择和待绑定列表共用短号生成规则。短号仅用于显示，不能用来定位目标。
const 短前缀 = id => id.replace(/^session-/, "").slice(0, 8) || id;
// 同时创建的 Codex 对话常有相同前缀。只为展示延长后缀，同一来源的多个邀请共用短号。
export function 外部对话短号(ids) {
  const 对照 = new Map();
  const 值 = [...new Set(ids)].map(id => ({ id, text: id.replaceAll("-", "") }));
  for (let n = 8; n <= 28; n += 4) {
    const 次数 = new Map();
    for (const { text } of 值) {
      const s = text.slice(-n);
      次数.set(s, (次数.get(s) ?? 0) + 1);
    }
    for (const { id, text } of 值) {
      const s = text.slice(-n);
      if (次数.get(s) === 1 && !对照.has(id)) 对照.set(id, s);
    }
    if (对照.size === 值.length) break;
  }
  // 只在详情按需返回完整原生号。极端冲突时使用两端，仍不返回完整值。
  const 两端 = new Map();
  for (const { id, text } of 值) if (!对照.has(id)) {
    const s = text.slice(0, 4) + "…" + text.slice(-24);
    const 前一条 = 两端.get(s);
    if (前一条) 对照.set(前一条, s + "（重号）");
    两端.set(s, id);
    对照.set(id, 前一条 ? s + "（重号）" : s);
  }
  return 对照;
}

function 面板短号(ids) {
  const 次数 = new Map(), 已用 = new Set();
  for (const id of ids) {
    const 短 = 短前缀(id);
    次数.set(短, (次数.get(短) ?? 0) + 1);
  }
  return id => {
    let 短 = 短前缀(id);
    if (短 === id || 次数.get(短) > 1) 短 = "#" + createHash("sha256").update(id).digest("hex").slice(0, 10);
    if (已用.has(短)) throw new Error("无法区分对话");
    已用.add(短);
    return 短;
  };
}

// 静态条目即使处于等待加载状态也不能与动态入口共用一个对话。只查看宿主内存，不触碰队列。
function 旧目标(ctx) {
  const ids = new Set();
  for (const entry of ctx.get("configEditor").entries()) {
    const option = entry?.options;
    if (option?.name !== "dsh-waybill") continue;
    const id = option.config?.sessionId;
    if (typeof id === "string" && 文本(id.trim())) ids.add(id.trim());
  }
  // 不能调用运行快照提供者，它可能为核实消费者资格去读协调锁。
  for (const { 会话: id } of 取运行快照记录们(ctx)) {
    if (!文本(id)) throw new Error("旧队列状态未知");
    ids.add(id);
  }
  return ids;
}

// 只对选中的宿主目录探测，首次建议范围没有预设工作树。绑定和执行仍按原许可限制查找范围。
async function 读取Git(cwd, signal, worktree) {
  try {
    if (!在线(signal) || !规范(cwd)) return "unavailable";
    if ((worktree && await realpath(worktree) !== worktree) || await realpath(cwd) !== cwd) return "path-alias";
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    if (worktree) env.GIT_CEILING_DIRECTORIES = dirname(worktree);
    const { stdout } = await 跑("git", ["--no-optional-locks", "-C", cwd, "rev-parse",
      "--show-toplevel", "--symbolic-full-name", "HEAD"], {
      env, signal, timeout: 3000, windowsHide: true, maxBuffer: 16384,
    });
    const [root, ref, end, ...more] = stdout.split(/\r?\n/);
    if (!在线(signal) || end !== "" || more.length || !isAbsolute(root)) return "unavailable";
    const 根 = resolve(root);
    if (!规范(根) || (worktree && 根 !== worktree) || await realpath(cwd) !== cwd || await realpath(root) !== 根) return "worktree";
    const 前缀 = "refs/heads/";
    const branch = ref.startsWith(前缀) && ref.slice(前缀.length);
    return 文本(branch) ? { worktree: 根, branch } : "branch";
  } catch { return "git-unavailable"; }
}

async function 核对工作树(p, signal) {
  const 结果 = await 读取Git(p.cwd, signal, p.worktree);
  if (typeof 结果 === "string") return 结果;
  return 结果.branch === p.branch ? null : "branch";
}

async function 检查Git(p, signal) {
  if (!在线(p.signal) || !在线(signal)) return "unavailable";
  return 核对工作树(p, AbortSignal.any([signal, p.signal]));
}

// 项目规则只决定可选范围。owner 选择宿主给出的档位，不能传入目录、分支、动作数组或绝对期限。
function 创建项目管理(ctx, 项目, 在位, 列出) {
  const 页面 = new WeakMap();
  const 档位 = new Map([["status", ["status"]], ["dispatch", ["dispatch", "status"]],
    ["delivery", ["dispatch", "status", "result", "evidence"]]]);
  const 五分钟 = 300000;
  const 标题 = p => (p.title || basename(p.path)).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, " ").slice(0, 500);

  function 列出项目(owner) {
    const 路由 = 在位(owner);
    if (!路由) return 失败("forbidden");
    页面.delete(owner);
    try {
      if (!项目.同宿主()) return 失败("unavailable");
      项目.清理到期();
      const 注册表 = ctx.get("workspaceRegistry");
      const 页 = { 路由, 版本: 项目.版本, choices: new Map(), targets: new Map(), deadline: Date.now() + 五分钟,
        signal: AbortSignal.any([owner.signal, 路由, 项目.signal, AbortSignal.timeout(五分钟)]) };
      const items = [], 编号 = new Set();
      // list 只读宿主已加载的项目索引，不枚举会话、不对未选中的目录做文件或 Git 查询。
      for (const p of 注册表.list()) {
        if (!文本(p.id) || 编号.has(p.id) || 注册表.get(p.id) !== p) return 失败("unavailable");
        编号.add(p.id);
        if (!规范(p.path)) continue;
        if (项目.与数据重叠(p.path)) {
          items.push({ title: 标题(p), cwd: p.path, rule: null, blocked: "waybill-data" });
          continue;
        }
        const 旧 = 项目.现行(p.id);
        if (旧 && 旧.项目 !== p) return 失败("unavailable");
        const 行 = { title: 标题(p), cwd: p.path, rule: 旧?.范围 ?? null };
        const 选择 = { p, key: p.id, title: 行.title, cwd: p.path, 旧 };
        if (旧) {
          行.targetsId = randomUUID();
          页.targets.set(行.targetsId, 选择);
        }
        if (旧 && !旧.面板) 行.blocked = "host-policy";
        else {
          行.choiceId = randomUUID();
          页.choices.set(行.choiceId, 选择);
        }
        items.push(行);
      }
      if (在位(owner) !== 路由 || 页.版本 !== 项目.版本 || !在线(页.signal)) return 失败("unavailable");
      页面.set(owner, 页);
      return { ok: true, items, selectBy: 页.deadline };
    } catch { return 失败("unavailable"); }
  }

  function 仍准(owner, 页, 选择 = 页.选择) {
    try {
      const { p, key, title, cwd, 旧 } = 选择;
      const 剩余 = 页.deadline - Date.now();
      if (页面.get(owner) === 页 && 在线(页.signal) && 在位(owner) === 页.路由 &&
        剩余 > 0 && 剩余 <= 五分钟 && (!旧 || 旧.范围.expiresAt > Date.now()) &&
        项目.同宿主() && 页.版本 === 项目.版本 &&
        ctx.get("workspaceRegistry").get(key) === p && p.id === key && p.path === cwd &&
        标题(p) === title && 项目.现行(key) === 旧) return true;
    } catch { /* 不能核实的旧页也作废，不能因时间或服务恢复再启用 */ }
    if (页面.get(owner) === 页) 页面.delete(owner);
    return false;
  }

  async function 列出项目对话(owner, choiceId) {
    if (!在位(owner)) return 失败("forbidden");
    const 页 = 页面.get(owner);
    const 选择 = 页?.targets?.get(choiceId);
    const 有效 = () => 页.targets?.get(choiceId) === 选择 && 仍准(owner, 页, 选择);
    if (!选择 || !有效()) return 失败("unavailable");
    return 列出(owner, { 项: 选择.旧, 有效, deadline: 页.deadline, 时限: 页.signal });
  }

  async function 预览项目规则(owner, choiceId, mode, hours) {
    if (!在位(owner)) return 失败("forbidden");
    const 页 = 页面.get(owner);
    const 选择 = 页?.choices?.get(choiceId);
    if (!选择) return 失败("unavailable");
    delete 页.choices;
    delete 页.targets;
    页.选择 = 选择;
    if (!仍准(owner, 页)) return 失败("unavailable");
    const { cwd, title, 旧 } = 选择;
    let rule = null;
    if (mode === "remove") {
      if (!旧?.面板 || hours !== undefined) return 失败("unavailable");
    } else {
      if (!档位.has(mode) || ![1, 8].includes(hours)) return 失败("invalid-scope");
      const git = await 读取Git(cwd, 页.signal);
      if (!仍准(owner, 页)) return 失败("unavailable");
      if (typeof git === "string") return 失败(git);
      if (项目.与数据重叠(git.worktree)) return 失败("waybill-data");
      rule = 项目范围({ ...git, cwd, actions: 档位.get(mode), expiresAt: Date.now() + hours * 3600000 });
      if (!rule) return 失败("unavailable");
    }
    页.reviewId = randomUUID();
    页.rule = rule;
    return { ok: true, reviewId: 页.reviewId, title, cwd, previous: 旧?.范围 ?? null, rule,
      ...(!旧 && rule && { canResume: true }), confirmBy: 页.deadline };
  }

  async function 答复项目规则(owner, reviewId, decision, 续选 = false) {
    if (!在位(owner)) return 失败("forbidden");
    const 页 = 页面.get(owner);
    if (!文本(reviewId) || 页?.reviewId !== reviewId || !仍准(owner, 页)) return 失败("unavailable");
    delete 页.reviewId;
    if (decision === "reject") return { ok: true, applied: false };
    if (decision !== "approve") return 失败("invalid-decision");
    if (续选 && (页.选择.旧 || !页.rule)) return 失败("unavailable");
    // 移除不依赖 Git，切换分支、仓库离线时仍可撤销。更新前重新核实预览时的根和分支。
    if (页.rule) {
      const 原因 = await 核对工作树(页.rule, 页.signal);
      if (!仍准(owner, 页)) return 失败("unavailable");
      if (原因) return 失败(原因);
    }
    页面.delete(owner);
    if (!项目.应用面板规则(页.选择.key, 页.rule)) return 失败("unavailable");
    const 结果 = { ok: true, applied: true };
    if (续选 && 项目.版本 === 页.版本 + 1 && !页面.has(owner)) {
      const 旧 = 项目.现行(页.选择.key);
      const resumeId = randomUUID();
      页面.set(owner, { 路由: 页.路由, 版本: 项目.版本, signal: 页.signal,
        deadline: Math.min(页.deadline, 页.rule.expiresAt), 选择: { ...页.选择, 旧 },
        rule: 页.rule, resumeId, 续选截止: performance.now() + 30000 });
      结果.resumeId = resumeId;
    }
    return 结果;
  }

  // 单次续选只关联刚批准的项目。不能靠展示标题找项目，不能覆盖另一页的新选择。
  async function 续选项目(owner, resumeId) {
    if (!在位(owner)) return 失败("forbidden");
    const 页 = 页面.get(owner);
    if (!文本(resumeId) || 页?.resumeId !== resumeId) return 失败("unavailable");
    delete 页.resumeId;
    const { p, key, title, cwd, 旧 } = 页.选择;
    function 一致() {
      if (!仍准(owner, 页) || performance.now() >= 页.续选截止 || !旧?.面板 || 旧.项目 !== p) return false;
      const r = 旧.范围;
      if (r.cwd !== cwd || r.worktree !== 页.rule.worktree || r.branch !== 页.rule.branch ||
          r.expiresAt !== 页.rule.expiresAt || !同动作(r.actions, 页.rule.actions)) return false;
      const 匹配 = [...ctx.get("workspaceRegistry").list()].filter(x =>
        x.id === key || (x.path === cwd && 标题(x) === title));
      return 匹配.length === 1 && 匹配[0] === p && 仍准(owner, 页);
    }
    try {
      if (!一致() || await 核对工作树(页.rule, 页.signal) || !一致()) return 失败("unavailable");
      const targetsId = randomUUID();
      页.targets = new Map([[targetsId, 页.选择]]);
      return { ok: true, title, cwd, rule: 旧.范围, targetsId, selectBy: 页.deadline };
    } catch { return 失败("unavailable"); }
  }
  return { 列出项目, 预览项目规则, 答复项目规则, 续选项目, 列出项目对话 };
}

export async function 创建项目接入端(ctx, 库, 选项) {
  if (选项.scopeKind === "session") throw new Error("项目入口不接受对话授权");
  const 保护目录 = [库.目录, 选项.协调目录];
  if (选项.普通数据目录) 保护目录.push(选项.普通数据目录);
  return 装配托管端(ctx, 库, 选项, 创建项目策略(ctx, 保护目录));
}

// 只由宿主显式装配。不根据项目、路径或 Git 检查结果切换策略。
export async function 创建对话接入端(ctx, 库, 选项) {
  const 执行器 = 选项?.对话执行;
  if (执行器?.自动收尾 !== true || !["运行", "复核", "复核领取"].every(k => typeof 执行器[k] === "function")) {
    throw new Error("缺少对话执行器");
  }
  return 装配托管端(ctx, 库, { ...选项, scopeKind: "session" }, 创建对话策略(ctx));
}

async function 装配托管端(ctx, 库, 选项, 项目) {
  try {
    const 自动 = 选项.scopeKind === "session" || 选项.单次执行?.自动收尾 === true;
    const 控制器 = 自动 && 服务身份(ctx.get("sessionController"));
    const 提问保护 = 创建提问保护(ctx, 库);
    const 消费者 = 创建动态消费者(库.库号, 选项);
    const { 核验目标, 已安全收尾, 核实遗留收尾 } = 选项;
    const 端 = await 建立接入端(ctx, { ...库, 提问保护, 消费者 }, {
      ...选项, 取目标许可: 项目.取目标许可,
      核验目标: (身份, 范围) => (核验目标 === undefined || 核验目标(身份, 范围) === true) && 消费者.有资格(范围),
      已安全收尾: 范围 => (已安全收尾 === undefined || 已安全收尾(范围) === true) && 消费者.可释放(范围),
      核实遗留收尾: 范围 => (核实遗留收尾 === undefined || 核实遗留收尾(范围) === true) && 消费者.可释放(范围),
    }, 项目);
    if (!自动) return 端;
    return await 托管执行端(ctx, 端, 项目, 消费者, 提问保护, 控制器);
  } catch (e) { 项目.关闭(); throw e; }
}

// 在独占库及提问保护恢复后才交出入口。服务一旦失效，旧端不能随替代服务重新生效。
async function 托管执行端(ctx, 端, 项目, 消费者, 提问保护, 控制器) {
  const 完成 = Promise.withResolvers();
  let 关闭中 = false, 注销服务, 注销卸载, 保护;
  function 关闭() {
    if (关闭中) return 完成.promise;
    关闭中 = true;
    项目.signal.removeEventListener("abort", 停用);
    保护?.removeEventListener("abort", 停用);
    try { 注销服务?.(); } catch { /* 关闭中的旧监听不能再启用入口 */ }
    // 先中止操作，再等待所有在途处理器退出、交还独占库。重复关闭共用同一结果。
    Promise.all([端.宿主.关闭(), 消费者.已关闭]).then(() => 完成.resolve(), 完成.reject);
    try { 注销卸载?.(); } catch { /* 宿主可能已经开始卸载 */ }
    return 完成.promise;
  }
  function 停用() { void 关闭().catch(() => {}); }
  function 在位() {
    try {
      if (!关闭中 && 在线(项目.signal) && 在线(保护) && 提问保护.取信号() === 保护 &&
          typeof 控制器?.resolveAgent === "function" && 服务身份(ctx.get("sessionController")) === 控制器 &&
          typeof ctx.get("sessions")?.flush === "function") return true;
    } catch { /* 无法确认就关闭 */ }
    停用();
    return false;
  }
  try {
    保护 = 提问保护.取信号();
    项目.signal.addEventListener("abort", 停用, { once: true });
    保护?.addEventListener("abort", 停用, { once: true });
    注销服务 = ctx.on("internal/service", 名 => { if (名 === "sessionController") 在位(); });
    注销卸载 = ctx.effect(() => 关闭);
    消费者.已关闭.then(停用);
    消费者.启动收尾(在位);
    return Object.freeze({ ...端, 宿主: Object.freeze({ ...端.宿主, 关闭, 已关闭: 完成.promise }) });
  } catch {
    await 关闭();
    throw new Error("执行宿主未就绪");
  }
}

// 保留宿主已逐目标提供许可的底层入口。项目选择入口只接受本次列表生成的编号。
export function 创建目标接入端(ctx, 库, 选项) {
  if (选项.scopeKind === "session") throw new Error("目标许可入口不接受对话授权");
  return 建立接入端(ctx, 库, 选项);
}

async function 建立接入端(ctx, 库, 选项, 项目) {
  const { 取目标许可, 当前管理入口, 核验目标 } = 选项;
  const 直接 = 选项.scopeKind === "session";
  const 公开模式 = 直接 && typeof 选项.公开接入 === "function";
  const 托管 = 直接 || 选项.单次执行?.自动收尾;
  const 原选择 = new WeakMap();
  // 旧宿主显式指定的执行预算不能由页面覆盖。普通对话的设置与本次授权同寿命。
  const 可设时限 = 直接 && 选项.taskTimeoutMs === undefined;
  const 当前许可 = id => 直接 ? 取目标许可(id) : 许可快照(取目标许可, id);
  const 位置展示 = p => 直接 ? {} : { worktreeShort: basename(p.worktree), branch: p.branch };
  if (![取目标许可, 当前管理入口, 核验目标].every(f => typeof f === "function")) throw new Error("缺少目标策略");
  const 生命周期 = new AbortController();
  const 预览表 = new WeakMap(), 已签 = new WeakMap();
  const 安装页 = new WeakMap();
  let 签发中;

  function 在位(owner) {
    try {
      if (生命周期.signal.aborted || owner?.principal?.kind !== "owner" || owner.interactions !== "answer" || !在线(owner.signal)) return;
      const 路由 = 当前管理入口(owner);
      if (在线(路由) && 在线(owner.signal)) return 路由;
    } catch { /* 不接受身份未知的管理者 */ }
  }

  // 每次列出、预览或提交都使同登录的上一步编号失效。只在确认时允许释放。
  const 核查页 = new WeakMap();
  function 暂存核查(owner, 页) {
    核查页.set(owner, 页);
    页.计时 = setTimeout(() => 核查页.delete(owner), 60000);
    页.计时.unref?.();
  }
  function 核查标题(live, 短号) {
    const 名 = 标题(ctx, live.header, live);
    return 名 && 名 !== live.id ? 名 : 短号;
  }
  function 列出核查(owner, 连通) {
    const 路由 = 在位(owner);
    if (!直接 || !路由 || !连通()) return 失败("forbidden");
    clearTimeout(核查页.get(owner)?.计时);
    核查页.delete(owner);
    const 原件 = 库.消费者.待人工核查();
    if (!原件) return 失败("unavailable");
    const 短号 = 面板短号(原件.map(x => x.sessionId)), 可选 = new Map(), items = [];
    for (const 定位 of 原件) {
      const live = ctx.get("sessions").get(定位.sessionId);
      if (!live || live.header.id !== 定位.sessionId) continue;
      const sessionShort = 短号(定位.sessionId), title = 核查标题(live, sessionShort);
      const choiceId = randomUUID();
      items.push({ choiceId, title, sessionShort });
      可选.set(choiceId, { 定位, title, sessionShort, live });
    }
    if (在位(owner) !== 路由 || !连通()) return 失败("forbidden");
    暂存核查(owner, { 路由, 可选, 截止: performance.now() + 60000 });
    return { ok: true, items };
  }

  async function 旧单核查(owner, id, 连通, 确认) {
    const 页 = 核查页.get(owner);
    const 项 = 确认 ? (页?.reviewId === id && 页?.项) : 页?.可选?.get(id);
    if (!直接 || !项 || !文本(id)) return 失败("review_stale");
    const { 定位, title, sessionShort, live } = 项;
    const 尝试 = {};
    clearTimeout(页.计时);
    核查页.set(owner, 尝试);
    const 可用 = () => 核查页.get(owner) === 尝试 && performance.now() < 页.截止 &&
      在位(owner) === 页.路由 && 连通() === true &&
      ctx.get("sessions").get(定位.sessionId) === live && !旧目标(ctx).has(定位.sessionId) &&
      核查标题(live, sessionShort) === title;
    try {
      if (!可用()) return 失败("review_changed");
      const 结果 = await 库.消费者.人工核查(定位, 可用, 确认 ? 页.依据 : undefined);
      if (!结果 || !可用()) return 失败("review_changed");
      if (确认) return 结果 === true ? { ok: true, released: true } : 失败("unavailable");
      const reviewId = randomUUID();
      暂存核查(owner, { 路由: 页.路由, reviewId, 项, 依据: 结果, 截止: performance.now() + 60000 });
      return { ok: true, reviewId, title, sessionShort, turn: 结果.turn,
        ...(结果.userAborted === true ? { userAborted: true } : {}) };
    } catch (err) {
      return 失败(err instanceof 核查受阻 ? err.reason : "unavailable");
    }
    finally { if (核查页.get(owner) === 尝试) 核查页.delete(owner); }
  }

  function 取归档() {
    const ids = ctx.get("workspaceRegistry").archivedSessionIds;
    if (!Array.isArray(ids)) throw new Error("归档状态未知");
    return new Set(ids);
  }

  function 仍准(p, 归档 = 取归档()) {
    if (归档.has(p.sessionId) || !相同(p, 当前许可(p.sessionId))) return false;
    if (直接) return true;
    const live = ctx.get("sessions").get(p.sessionId);
    // 冷会话必须由上游独立核实本机有效目录。缓存可能滞后，不能用标题或创建目录替代。
    if (!live) return true;
    const 目录 = ctx.get("workingDirectory");
    return 匹配(live.header, p) && 目录.host(live) === undefined && 目录.get(live) === p.cwd;
  }

  const 端 = await 创建客户端接入端(库, {
    ...选项,
    读取邀请范围(owner, id) {
      if (!签发中 || 签发中.owner !== owner || 签发中.p.sessionId !== id || !仍准(签发中.p) || 旧目标(ctx).has(id)) return null;
      const { p, targetSignal, expiresAt } = 签发中;
      return { ...p, targetSignal, expiresAt };
    },
    核验目标(身份, 范围) {
      const p = 已签.get(范围.targetSignal)?.p;
      return !!p && (!项目 || 在线(库.提问保护.取信号())) && 在线(范围.targetSignal) &&
        p.sessionId === 范围.sessionId && 仍准(p) &&
        (直接 ? 范围.约束.kind === "session" && 范围.约束.createdAt === p.createdAt :
          范围.约束.worktree === p.worktree && 范围.约束.branch === p.branch) && 同动作(p.actions, 范围.actions) &&
        !旧目标(ctx).has(p.sessionId) && 核验目标(身份, 范围) === true;
    },
  });
  const 管理 = 端.管理;

  // 只使用宿主列举的头信息；按完整 ID 过滤权限后再读标题。整个异步操作均受发起连接、路由和时限约束。
  async function 查询(owner, 操作) {
    const 路由 = 在位(owner);
    if (!路由) return 失败("forbidden");
    const signal = AbortSignal.any([owner.signal, 路由, 生命周期.signal, AbortSignal.timeout(6000)]);
    let 中止;
    try {
      const 服务 = ctx.get("sessionQuery");
      const 取消 = new Promise(resolve => {
        中止 = () => resolve(失败("unavailable"));
        signal.addEventListener("abort", 中止, { once: true });
      });
      // Cordis 每次取服务可能生成新代理。只比较实际提供者，调用仍通过原代理。
      const 提供者 = 服务身份(服务);
      const 当前 = () => 在线(signal) && 在位(owner) === 路由 && 服务身份(ctx.get("sessionQuery")) === 提供者;
      const 工作 = async () => {
        const 行 = await 服务.listSessions(signal);
        if (!当前() || !Array.isArray(行)) return 失败("unavailable");
        const 记录 = new Map();
        for (const r of 行) {
          const id = r?.header?.id;
          if (文本(id)) 记录.set(id, 记录.has(id) ? null : r);
        }
        const 结果 = await 操作(记录, signal, 当前, 路由);
        return 当前() ? 结果 : 失败("unavailable");
      };
      return await Promise.race([工作(), 取消]);
    } catch { return 失败("unavailable"); }
    finally { signal.removeEventListener("abort", 中止); }
  }

  function 候选(记录, id, 归档 = 取归档()) {
    const r = 记录.get(id);
    if (归档.has(id) || !r || (r.live !== true && (项目 || r.persisted !== true)) ||
        (r.formatStatus !== undefined && r.formatStatus !== "current")) return;
    const p = 当前许可(id);
    if (p && 匹配(r.header, p) && 仍准(p, 归档) && (!r.live || ctx.get("sessions").get(id))) return p;
  }

  function 阻止(owner) {
    const 旧 = 旧目标(ctx);
    const 收尾 = new Set(端.宿主.待收尾().map(x => x.sessionId));
    const 占用 = 端.宿主.占用目标();
    if (!占用) throw new Error("目标状态未知");
    const 待定 = new Set(管理.待绑定(owner).map(x => x.sessionId));
    const 服务 = 选项.公开接入?.();
    const 新绑定 = new Set();
    if (服务) {
      const rows = 服务.列出(owner);
      if (!rows) throw new Error("公开绑定状态未知");
      for (const x of rows) (x.status === "approved" ? 新绑定 : 待定).add(x.sessionId);
    }
    return id => 旧.has(id) ? "legacy" : 收尾.has(id) ? "unfinished" :
      待定.has(id) ? "pending" : 占用.has(id) || 新绑定.has(id) ? "bound" : null;
  }

  function 页面有效(owner, 页) {
    if (!页 || 预览表.get(owner) !== 页) return false;
    if (Date.now() < 页.deadline && 在线(页.时限) && (!页.限制 || 页.限制.有效())) return true;
    预览表.delete(owner);
    return false;
  }

  // 绑定总览只带回当前选择页的展示编号。不能用它预览或发码，不为轮询重新列举会话。
  function 当前对话页(owner, 路由) {
    const 页 = 预览表.get(owner);
    if (!页?.targetView || 页.路由 !== 路由 || !页面有效(owner, 页) ||
        页.信号.some(s => !在线(s))) return;
    return 页.targetView;
  }

  function 列出(owner, 限制) {
    if (!在位(owner)) return Promise.resolve(失败("forbidden"));
    const 页 = { choices: new Map(), 版本: 项目?.版本, 限制 };
    const 信号 = [];
    const 公开显示键源 = 公开模式 ? new Map() : null;
    if (项目) 预览表.set(owner, 页);
    return 查询(owner, (记录, signal, 当前, 路由) => {
      if (项目 && (页.版本 !== 项目.版本 || 预览表.get(owner) !== 页 || (限制 && !限制.有效()))) return 失败("unavailable");
      const 原因 = 阻止(owner), 归档 = 取归档(), items = [];
      项目?.刷新(记录, 归档, 限制?.项);
      if (项目) {
        页.版本 = 项目.版本;
        页.路由 = 路由;
        页.deadline = 限制?.deadline ?? Date.now() + 300000;
        页.时限 = 限制?.时限 ?? AbortSignal.timeout(300000);
      }
      const 取短号 = 直接 ? 面板短号(记录.keys()) :
        限制 ? 面板短号([...记录.keys()].filter(id => 项目.属于(id, 限制.项))) : 短前缀;
      for (const [sessionId, r] of 记录) {
        if (限制 && !项目.属于(sessionId, 限制.项)) continue;
        const p = 候选(记录, sessionId, 归档);
        if (!p) continue;
        if (项目) 信号.push(p.signal);
        const sessionShort = 取短号(sessionId);
        const 名 = 标题(ctx, r.header, ctx.get("sessions").get(sessionId));
        const title = 名 && (!(限制 || 直接) || 名 !== sessionId) ? 名 : sessionShort;
        const blocked = 原因(sessionId);
        const 行 = { ...(!项目 && { sessionId }), sessionShort, title, ...位置展示(p), blocked };
        if (项目 && !blocked) {
          行.choiceId = randomUUID();
          页.choices.set(行.choiceId, { p, sessionShort, title });
        }
        if (公开显示键源) 公开显示键源.set(行, sessionId);
        items.push(行);
      }
      return { ok: true, items };
    }).then(结果 => {
      if (项目 && 结果.ok && (项目.版本 !== 页.版本 || 在位(owner) !== 页.路由 ||
          !页面有效(owner, 页) || 信号.some(s => !在线(s)))) return 失败("unavailable");
      if ((直接 || 限制) && 结果.ok) {
        页.信号 = 信号;
        页.targetView = randomUUID();
        const 输出行们 = 公开显示键源 && Array.isArray(结果.items) ? 结果.items.map(行 => {
          const 完整号 = 公开显示键源.get(行);
          if (typeof 完整号 !== "string") return 行;
          return { ...行, displayKey: createHash("sha256").update(JSON.stringify([页.targetView, 完整号]), "utf8").digest("hex") };
        }) : 结果.items;
        return { ...结果, items: 输出行们, targetView: 页.targetView, confirmBy: 页.deadline };
      }
      return 结果;
    });
  }

  function 预览(owner, 编号, 面板 = 直接, flow) {
    const 公开 = flow === "public" && 直接 && 选项.公开接入?.();
    if (flow !== undefined && (!公开 || !公开.已配对())) return Promise.resolve(失败("unavailable"));
    const 入口 = 在位(owner);
    if (!入口) return Promise.resolve(失败("forbidden"));
    const 页 = 项目 && 预览表.get(owner);
    const 行 = 页?.choices?.get(编号);
    const 所选 = 行?.p;
    if (项目 && (!所选 || 面板 !== (直接 || !!页.限制) || 页.路由 !== 入口 || !页面有效(owner, 页) || !在线(所选.signal))) {
      return Promise.resolve(失败("unavailable"));
    }
    const id = 项目 ? 所选.sessionId : 编号;
    const 请求 = { 限制: 页?.限制, deadline: 页?.deadline, 时限: 页?.时限 };
    预览表.set(owner, 请求);
    return 查询(owner, async (记录, signal, 当前, 路由) => {
      const p = 候选(记录, id);
      if (!p || (项目 && (!相同(所选, p) || 入口 !== 路由))) return 失败("unavailable");
      const 原因 = 阻止(owner)(id) || (!直接 && await 检查Git(p, signal));
      if (原因) return 失败(原因);
      if (!当前() || !仍准(p) || 阻止(owner)(id) || 预览表.get(owner) !== 请求 ||
          (项目 && !页面有效(owner, 请求))) return 失败("unavailable");
      const selectionId = randomUUID();
      const targetView = 面板 ? randomUUID() : undefined;
      if (公开) {
        if (公开 !== 选项.公开接入() || !公开.已配对() || 公开标题(id, 行.sessionShort) !== 行.title)
          return 失败("unavailable");
        预览表.set(owner, { ...请求, selectionId, p, 路由, targetView, 公开, title: 行.title,
          sessionShort: 行.sessionShort, 信号: [p.signal] });
        return { ok: true, flow, selectionId, targetView, title: 行.title, sessionShort: 行.sessionShort,
          bindingUntil: null, timeoutMinutes: null, confirmBy: 页.deadline, actions: p.actions, disableDynamicQuestions: true };
      }
      const expiresAt = 直接 ? Date.now() + 对话时限 : p.expiresAt;
      预览表.set(owner, { ...请求, selectionId, p, 路由, targetView, expiresAt, sessionShort: 行?.sessionShort, 信号: [p.signal] });
      if (直接) return { ok: true, selectionId, targetView, title: 行.title, sessionShort: 行.sessionShort,
        ...(可设时限 && { timeoutMinutes: null }),
        confirmBy: 页.deadline, actions: p.actions, expiresAt, disableDynamicQuestions: true };
      const 展示 = 面板 ? { targetView, title: 行.title, sessionShort: 行.sessionShort, cwd: p.cwd, confirmBy: 页.deadline } : { sessionId: id };
      return { ok: true, selectionId, ...展示, worktree: p.worktree, branch: p.branch,
        actions: p.actions, expiresAt: p.expiresAt, disableDynamicQuestions: true };
    });
  }

  function 发码(owner, id, { 旧编号, 选定, 复查操作, 换绑, 分钟 }) {
    return 查询(owner, async (记录, signal, 当前, 路由) => {
      const p = 候选(记录, id);
      if (!p || (选定 && (选定.路由 !== 路由 || !相同(选定.p, p)))) return 失败("unavailable");
      const 原因 = !直接 && await 检查Git(p, signal);
      if (原因) return 失败(原因);
      const 保护 = 项目 && 库.提问保护.取信号();
      if (项目 && !在线(保护)) return 失败("guard-unavailable");
      // 保护核验也会调用宿主工具服务。其返回后再核对当前选择或待绑定页，随即同步签发。
      if (!当前() || !仍准(p) || 签发中 || (项目 && 选定 && !页面有效(owner, 选定)) ||
          (复查操作 && !复查操作(p))) return 失败("unavailable");
      if (直接 && 选项.公开接入?.()?.占用().has(id)) return 失败("pending");
      const 控制 = new AbortController();
      const targetSignal = AbortSignal.any([控制.signal, p.signal, 保护].filter(Boolean));
      const 上次 = 原选择.get(p);
      if (可设时限 && 旧编号 && 上次?.inviteId !== 旧编号) return 失败("unavailable");
      const 设置 = 可设时限 ? { 分钟: 旧编号 ? 已签.get(上次.targetSignal)?.设置?.分钟 : 分钟 ?? null } : null;
      if (设置 && !有效分钟(设置.分钟)) return 失败("unavailable");
      已签.set(targetSignal, { p, 控制, 设置 });
      const expiresAt = 直接 ? (选定?.expiresAt ?? 原选择.get(p)?.expiresAt) : p.expiresAt;
      签发中 = { owner, p, targetSignal, expiresAt };
      try {
        const 结果 = 选定 || 换绑 ? 管理.生成(owner, id) : 管理.重发(owner, id, 旧编号);
        if (结果 && 直接) 原选择.set(p, { expiresAt, sessionShort: 选定?.sessionShort ?? 上次?.sessionShort,
          inviteId: 结果.inviteId, targetSignal });
        return 结果 ? { ok: true, ...结果 } : 失败("unavailable");
      } finally { 签发中 = undefined; }
    });
  }

  function 生成(owner, selectionId, 仅面板 = false, 分钟) {
    if (分钟 !== undefined && (!可设时限 || !有效分钟(分钟))) return Promise.resolve(失败("unavailable"));
    const 选择 = 预览表.get(owner);
    if (!选择 || 选择.公开 || (仅面板 && !直接 && !选择.限制) || !文本(selectionId) || 选择.selectionId !== selectionId ||
        (项目 && !页面有效(owner, 选择))) return Promise.resolve(失败("unavailable"));
    delete 选择.selectionId;
    delete 选择.targetView;
    return 发码(owner, 选择.p.sessionId, { 选定: 选择, 分钟 });
  }

  // 只按已选目标复核。服务重载后不激活冷会话，也不枚举其他对话。
  const 在派 = new Map();
  function 核对公开目标({ sessionId: id, createdAt, revision }, bindingId) {
    if (!直接 || revision !== 1 || !在线(项目.signal) || !在线(库.提问保护.取信号()) ||
        旧目标(ctx).has(id) || 端.宿主.待收尾()?.some(x => x.sessionId === id) !== false) return false;
    const 占用 = 端.宿主.占用目标();
    if (!占用 || (占用.has(id) && (!bindingId || 在派.get(id) !== bindingId))) return false;
    const live = ctx.get("sessions").get(id);
    const 归档 = 取归档();
    if (!live || live.id !== id || 归档.has(id) ||
        !匹配(live.header, { kind: "session", sessionId: id, createdAt })) return false;
    const 当前 = 当前许可(id);
    if (!当前) 项目.刷新(new Map([[id, { live: true, header: live.header }]]), 归档);
    const p = 当前许可(id);
    return !!p && p.createdAt === createdAt && 仍准(p, 归档);
  }

  async function 发送对话(许可, 正文, 记领取, 报事件, 记领取失败) {
    const { target, bindingId, timeoutMinutes, 复核 } = 许可;
    const id = target.sessionId;
    if (许可.action !== "dispatch" || !有效分钟(timeoutMinutes) || 在派.has(id)) return "not_sent";
    if (!复核()) return "needs_review";
    在派.set(id, bindingId);
    try {
      return await 库.消费者.单次对话(target, 复核, async (范围, 可投, 仍占位) => {
        let 答复;
        const 报 = 码 => { try { if (typeof 报事件 === "function") 报事件(码); } catch { /* 诊断失败完全隔离。 */ } };
        const 记失败 = () => { try { if (typeof 记领取失败 === "function") 记领取失败(); } catch { /* 诊断失败完全隔离。 */ } };
        const 进度 = { 记领取, 暂存本单: value => { 答复 = value; },
          可按时收尾: () => 仍占位() && 许可.可按时收尾() && 仍占位(),
          任务时限: timeoutMinutes === null ? null : timeoutMinutes * 60000,
          记尝试: () => 报("attempted"), 记已投递: () => 报("delivered"),
          记领取失败: 记失败 };
        try {
          await 库.消费者.派工(范围, 可投, 正文, 生命周期.signal, 进度);
          const state = 按证据结单(进度);
          return state === "completed" && 答复 ? { state, 答复 } : state;
        } catch {
          return 进度.可能已投递 || 进度.已领取 || 进度.终态 !== undefined ? "needs_review" : "not_sent";
        }
      });
    } finally { 在派.delete(id); }
  }

  function 生成公开邀请(owner, selectionId, 复核, 设置) {
    const api = 选项.公开接入?.();
    const 页 = 预览表.get(owner);
    if (!api?.已配对() || !页?.p || 页.公开 !== api || !文本(selectionId) || 页.selectionId !== selectionId ||
        !页面有效(owner, 页)) return 失败("unavailable");
    delete 页.selectionId;
    delete 页.targetView;
    return 查询(owner, (记录, signal, 当前, 路由) => {
      const id = 页.p.sessionId, p = 候选(记录, id);
      if (公开标题(id, 页.sessionShort) !== 页.title) return 失败("unavailable");
      if (!p || !相同(页.p, p) || 页.路由 !== 路由 || 阻止(owner)(id) ||
          !当前() || !页面有效(owner, 页) || !复核() || api !== 选项.公开接入()) return 失败("unavailable");
      const result = api.生成(owner, { sessionId: id, createdAt: p.createdAt, revision: 1 }, 设置);
      if (!result) return 失败("unavailable");
      const publicView = randomUUID();
      新邀请页.set(owner, { 路由, 服务: api, id: result.inviteId, publicView, title: 页.title, short: 页.sessionShort });
      return { ok: true, ...result, publicView };
    });
  }

  function 查看公开邀请(owner, inviteId, 复核) {
    if (!在位(owner) || !复核()) return 失败("forbidden");
    const row = 选项.公开接入?.()?.管理(owner, inviteId);
    if (!row || !核对公开目标(row) || !复核()) return 失败("unavailable");
    const { sessionId, status, clientId, comparison, confirmBy } = row;
    const live = ctx.get("sessions").get(sessionId);
    const sessionShort = 面板短号([sessionId])(sessionId);
    const name = 标题(ctx, live.header, live);
    return { ok: true, inviteId, status, sessionShort, title: name && name !== sessionId ? name : sessionShort,
      ...(status === "pending" && { clientId, comparison, confirmBy }) };
  }

  // 操作编号只在当前登录的最近一页有效。页面不保留原码，不接收客户端自报的会话或邀请编号。
  const 邀请页 = new WeakMap();
  // 目标和截止时间都可能相同。仅用当前登录的随机展示编号关联总览、签发结果和操作列表。
  // inviteView 仅保留仍未兑换的邀请；applicationView 仅保留仍待核对的申请，按邀请及申请版
  // 本稳定复用。入口交接或登录变化后不沿用；原码与内部编号均不用于浏览器寻址。
  const 展示页 = new WeakMap();
  function 申请展示键(项) {
    return 项.inviteId + "\u0000" + 项.applicationId;
  }
  function 邀请展示(owner, 路由, 行) {
    const 旧 = 展示页.get(owner), 编号 = new Map(), 申请 = new Map();
    const 同路由 = 旧?.路由 === 路由;
    for (const 项 of 行) {
      if (项.applicationId !== null) {
        const 键 = 申请展示键(项);
        const 原 = 同路由 && 旧.申请?.get(键);
        申请.set(键, 原 || randomUUID());
      } else {
        const 原 = 同路由 && 旧.编号?.get(项.inviteId);
        编号.set(项.inviteId, 原 || randomUUID());
      }
    }
    展示页.set(owner, { 路由, 编号, 申请 });
    return { 邀请: 编号, 申请 };
  }
  function 对话摘要(id, sessionShort) {
    const p = 取目标许可(id), live = ctx.get("sessions").get(id);
    if (!live || !p || !仍准(p)) return null;
    if (直接) sessionShort = 原选择.get(p)?.sessionShort ?? sessionShort;
    const 名 = 标题(ctx, live.header, live);
    return { title: 名 && 名 !== id ? 名 : sessionShort, sessionShort, ...位置展示(p) };
  }

  function 列出待绑定(owner) {
    const 路由 = 在位(owner);
    if (!路由) return 失败("forbidden");
    邀请页.delete(owner);
    const 行 = 管理.待绑定(owner);
    if (!行) return 失败("unavailable");
    const 页 = { 路由, 操作: new Map(), 申请: new Map() };
    const 取短号 = 面板短号(行.map(x => x.sessionId));
    const 展示 = 邀请展示(owner, 路由, 行);
    const items = [];
    for (const 项 of 行) {
      const sessionShort = 取短号(项.sessionId);
      const 对话 = 对话摘要(项.sessionId, sessionShort);
      if (!对话) return 失败("unavailable");
      const 摘要 = { ...对话, deadline: 项.deadline, hasApplication: 项.applicationId !== null };
      if (摘要.hasApplication) {
        // 仅给打开复核页的编号。轮询列表不生成决定，也不能替换已经打开的决定。
        const applicationView = 展示.申请.get(申请展示键(项));
        if (!applicationView) return 失败("unavailable");
        摘要.applicationView = applicationView;
        摘要.reviewChoiceId = randomUUID();
        页.申请.set(摘要.reviewChoiceId, { ...项, sessionShort });
      } else {
        摘要.inviteView = 展示.邀请.get(项.inviteId);
        摘要.actionId = randomUUID();
        页.操作.set(摘要.actionId, 项);
      }
      items.push(摘要);
    }
    // 标题投影期间也可能撤权或收到申请，不能把旧操作交给新状态。
    const 复读 = 管理.待绑定(owner);
    if (在位(owner) !== 路由 || !复读 || 行.length !== 复读.length ||
        行.some((x, i) => x.inviteId !== 复读[i].inviteId || x.applicationId !== 复读[i].applicationId)) {
      return 失败("unavailable");
    }
    邀请页.set(owner, 页);
    return { ok: true, items };
  }

  function 未兑换(owner, 项) {
    return 管理.待绑定(owner)?.some(x => x.sessionId === 项.sessionId &&
      x.inviteId === 项.inviteId && x.applicationId === null);
  }

  async function 返回绑定码(owner, 路由, 任务) {
    const 结果 = await 任务;
    if (在位(owner) !== 路由) return 失败("forbidden");
    if (!结果.ok) return 失败(结果.reason);
    const 行 = 管理.待绑定(owner);
    if (!行?.some(x => x.sessionId === 结果.sessionId && x.inviteId === 结果.inviteId &&
        x.applicationId === null && x.deadline === 结果.deadline) || 在位(owner) !== 路由) return 失败("unavailable");
    const inviteView = 邀请展示(owner, 路由, 行).邀请.get(结果.inviteId);
    if (!inviteView) return 失败("unavailable");
    return { ok: true, code: 结果.code, deadline: 结果.deadline, inviteView };
  }

  function 操作绑定码(owner, actionId, 重发) {
    const 路由 = 在位(owner);
    if (!路由) return 失败("forbidden");
    const 页 = 邀请页.get(owner);
    const 项 = 页?.操作.get(actionId);
    if (!项 || 页.路由 !== 路由) return 失败("unavailable");
    页.操作.delete(actionId);
    // 只对未兑换的短期码开放操作，原邀请的服务端期限就是操作上限，刷新不能续期。
    const 仍可操作 = () => 邀请页.get(owner) === 页 && 在位(owner) === 路由 && 未兑换(owner, 项);
    if (!仍可操作()) return 失败("unavailable");
    // 重发要异步核对会话，旧项目策略另查 Git。写入前再核对原页和兑换状态。
    if (重发) return 返回绑定码(owner, 路由, 发码(owner, 项.sessionId, { 旧编号: 项.inviteId, 复查操作: 仍可操作 }));
    return 管理.取消(owner, 项.sessionId, 项.inviteId) ? { ok: true } : 失败("unavailable");
  }

  async function 答复(owner, reviewId, 选择, 复核设置) {
    if (选择 !== "approve") return 管理.答复(owner, reviewId, 选择);
    const 范围 = 端.宿主.复核范围(owner, reviewId);
    const 目标 = 已签.get(范围?.targetSignal);
    if (!目标) return null;
    const 通过 = await 查询(owner, async (记录, signal, 当前) => {
      const p = 候选(记录, 范围.sessionId);
      if (!相同(目标.p, p) || (!直接 && await 检查Git(p, signal))) return null;
      if (!当前() || !仍准(p) || 端.宿主.复核范围(owner, reviewId) !== 范围) return null;
      return true;
    });
    // 复核期间其他页面保存时限时，旧审批失效。申请仍保留，需重新打开核对。
    if (复核设置 && 目标.设置 !== 复核设置) return null;
    if (通过 === true) return 管理.答复(owner, reviewId, 选择);
    管理.答复(owner, reviewId, "reject");
    return null;
  }

  const 面板决定 = new WeakMap(), 绑定页 = new WeakMap(), 新邀请页 = new WeakMap();
  function 核对申请(owner, reviewChoiceId) {
    const 页 = 邀请页.get(owner);
    const 项 = 页?.申请.get(reviewChoiceId);
    if (!项 || 在位(owner) !== 页.路由) return 失败("unavailable");
    页.申请.delete(reviewChoiceId);
    const 对话 = 对话摘要(项.sessionId, 项.sessionShort);
    if (!对话 || 邀请页.get(owner) !== 页 || 在位(owner) !== 页.路由) return 失败("unavailable");
    const 审 = 管理.查阅(owner, 项.applicationId);
    if (!审 || 审.sessionId !== 项.sessionId) return 失败("unavailable");
    const 范围 = 端.宿主.复核范围(owner, 审.reviewId);
    if (!范围 || 在位(owner) !== 页.路由) return 失败("unavailable");
    const 设置 = 已签.get(范围.targetSignal)?.设置;
    if (可设时限 && !有效分钟(设置?.分钟)) return 失败("unavailable");
    面板决定.set(范围, { reviewId: 审.reviewId, 设置 });
    const { reviewId, clientId, clientName, identityScope, accessMode, worktree, actions,
      expiresAt, confirmBy, disableDynamicQuestions } = 审;
    return { ok: true, ...对话, reviewId, clientId, clientName, identityScope, accessMode,
      ...(可设时限 && { timeoutMinutes: 设置.分钟 }),
      ...(!直接 && { worktree }), actions, expiresAt, confirmBy, disableDynamicQuestions };
  }

  async function 决定申请(owner, reviewId, decision) {
    const 范围 = 端.宿主.复核范围(owner, reviewId);
    const 复核 = 面板决定.get(范围);
    if (!复核 || 复核.reviewId !== reviewId || !["approve", "reject"].includes(decision)) return 失败("unavailable");
    // 在异步核验目标前消费面板决定。同一申请被重新打开时，底层也会使旧决定失效。
    面板决定.delete(范围);
    const 结果 = await 答复(owner, reviewId, decision, 复核.设置);
    return 结果 ? { ok: true, approved: 结果.approved } : 失败("unavailable");
  }

  function 修改时限(owner, id, 分钟, 连通) {
    const 页 = 绑定页.get(owner), 项 = 页?.时限.get(id);
    if (!可设时限 || !项 || !有效分钟(分钟) || 在位(owner) !== 页.路由 || !连通()) return 失败("unavailable");
    const { 原, 目标, 设置 } = 项;
    const 存在 = 项.待定
      ? 管理.待绑定(owner)?.some(x => x.inviteId === 原.inviteId && x.applicationId === 原.applicationId)
      : 管理.有效绑定(owner)?.includes(原);
    if (!存在 || !仍准(目标.p) || !在线(项.信号) || !连通() || 在位(owner) !== 页.路由 ||
        绑定页.get(owner) !== 页 || 目标.设置 !== 设置) return 失败("unavailable");
    // 替换对象使所有旧页面失效，包括从限时改回不限时后再次提交的旧值。
    目标.设置 = { 分钟 };
    页.时限.delete(id);
    return { ok: true, timeoutMinutes: 分钟 };
  }

  // 列表不传邀请号。只有主动生成或复制时返回公开指令。
  function 公开标题(id, short) {
    const live = ctx.get("sessions").get(id);
    const name = live && 标题(ctx, live.header, live);
    return name && name !== id ? name : short;
  }
  function 公开绑定行(页, 上页, row, sessionShort, 短号, 新, callCount) {
    const hasApplication = row.status === "pending";
    const 绑定 = row.status === "approved";
    const targetAvailable = 绑定 ? 页.服务.关系有效(row) : 核对公开目标(row);
    const title = targetAvailable ? 公开标题(row.sessionId, sessionShort) : "原对话暂不可核实";
    const program = hasApplication && 页.服务.申请程序(row.clientId, row.threadId) === "codex" ? "codex" : null;
    const threadShort = program ? 短号.get(row.threadId) : null;
    const 旧 = 上页?.路由 === 页.路由 && 上页.服务 === 页.服务 && 上页.公开行.get(row.inviteId);
    const 当前 = { row, sessionShort, title, program, threadShort, targetAvailable, callCount };
    // 候选列表和待绑定列表的重号集合不同，按原选择的短号复核无标题对话。
    const publicView = 新?.id === row.inviteId && 新.服务 === 页.服务 && 新.路由 === 页.路由 &&
      row.status === "open" && row.policyRevision === 1 && targetAvailable &&
      公开标题(row.sessionId, 新.short) === 新.title ? 新.publicView :
      旧 && isDeepStrictEqual(旧.当前, 当前) ? 旧.publicView : randomUUID();
    const publicAction = randomUUID();
    页.公开行.set(row.inviteId, { 当前, publicView });
    页.公开操作.set(publicAction, row);
    if (绑定) return { title, sessionShort, targetAvailable, publicView, publicAction,
      clientId: row.clientId, program: "codex", callCount,
      ...(callCount === null && { callCountReason: "unverified" }),
      bindingUntil: row.bindingUntil, timeoutMinutes: row.timeoutMinutes, actions: row.actions };
    return { title, sessionShort, targetAvailable, publicView, publicAction, deadline: row.deadline, hasApplication,
      bindingUntil: row.bindingUntil, timeoutMinutes: row.timeoutMinutes, actions: row.actions,
      ...(hasApplication && { program, threadShort, clientId: row.clientId, comparison: row.comparison }) };
  }

  function 核对公开指令(owner, publicView, 复核) {
    const 页 = 绑定页.get(owner);
    if (!页?.服务 || 页.路由 !== 在位(owner) || 页.服务 !== 选项.公开接入?.() || !复核()) return 失败("unavailable");
    const 当前 = [...页.公开行.values()].find(x => x.publicView === publicView)?.当前;
    const row = 当前?.row;
    if (row?.status !== "open" || !当前.targetAvailable || !核对公开目标(row) ||
        公开标题(row.sessionId, 当前.sessionShort) !== 当前.title || !页.服务.已配对() ||
        !页.服务.列出(owner)?.some(x => isDeepStrictEqual(x, row)) || !复核()) return 失败("unavailable");
    return { ok: true, publicView, deadline: row.deadline, inviteId: row.inviteId, instruction: 公开邀请指令(row.inviteId) };
  }

  function 核对公开来源(owner, publicView, 复核) {
    const 页 = 绑定页.get(owner);
    if (!页?.服务 || 页.路由 !== 在位(owner) || 页.服务 !== 选项.公开接入?.() || !复核()) return 失败("unavailable");
    const row = [...页.公开行.values()].find(x => x.publicView === publicView)?.当前.row;
    if (row?.status !== "pending" || !页.服务.列出(owner)?.some(x => isDeepStrictEqual(x, row)) ||
        页.服务.申请程序(row.clientId, row.threadId) !== "codex" || !复核()) return 失败("unavailable");
    return { ok: true, publicView, threadId: row.threadId };
  }

  function 公开邀请改期(owner, actionId, 设置, 复核) {
    const 页 = 绑定页.get(owner), row = 页?.公开操作.get(actionId);
    if (!row || !页.服务 || 页.路由 !== 在位(owner) || 页.服务 !== 选项.公开接入?.() ||
        (row.status === "pending" && 页.服务.申请程序(row.clientId, row.threadId) !== "codex") ||
        !复核()) return 失败("unavailable");
    页.公开操作.delete(actionId);
    const result = 页.服务.改期(owner, row, 设置);
    return result ? { ok: true, ...result } : 失败("unavailable");
  }

  function 决定公开绑定(owner, actionId, decision, 复核) {
    const 页 = 绑定页.get(owner), row = 页?.公开操作.get(actionId);
    const 当前 = () => 绑定页.get(owner) === 页 && 页.路由 === 在位(owner) &&
      页.服务 === 选项.公开接入?.() && 复核();
    if (!row || !页.服务 || !当前() || (decision === "approve" ? row.status !== "pending" :
        decision !== "revoke" || row.status !== "approved")) return 失败("unavailable");
    页.公开操作.delete(actionId);
    const 原 = 页.公开行.get(row.inviteId)?.当前;
    if (decision === "approve" && (!原?.targetAvailable || 原.program !== "codex" ||
        !核对公开目标(row) || 公开标题(row.sessionId, 原.sessionShort) !== 原.title)) return 失败("unavailable");
    const result = 页.服务.决定(owner, row, decision, 当前);
    return result ? { ok: true, status: result.status } : 失败("unavailable");
  }

  function 结束公开邀请(owner, actionId, decision, 复核) {
    const 页 = 绑定页.get(owner), row = 页?.公开操作.get(actionId);
    if (!row || !页.服务 || 页.路由 !== 在位(owner) || 页.服务 !== 选项.公开接入?.() ||
        decision !== (row.status === "pending" ? "reject" : "cancel") || !复核()) return 失败("unavailable");
    页.公开操作.delete(actionId);
    // 只撤销原申请，无需唤醒已卸载的目标。即使先后两次选择了同名对话也不能操作新记录。
    const result = 页.服务.结束邀请(owner, row, decision);
    return result ? { ok: true, status: result.status } : 失败("unavailable");
  }

  function 列出已绑定(owner, 合并 = false) {
    const 路由 = 在位(owner);
    if (!路由) return 失败("forbidden");
    const 上页 = 绑定页.get(owner);
    const targetView = 合并 && 当前对话页(owner, 路由);
    绑定页.delete(owner);
    const 行 = 管理.有效绑定(owner);
    const 邀请 = 合并 ? 管理.待绑定(owner) : [];
    const 服务 = 合并 && 直接 && 选项.公开接入?.();
    const 公开 = 服务 ? 服务.列出(owner) : [];
    if (!行 || !邀请 || !公开) return 失败("unavailable");
    const ids = [...行, ...邀请, ...公开].map(x => x.sessionId);
    if (new Set(ids).size !== ids.length) return 失败("unavailable");
    const 页 = { 路由, 服务, 公开行: new Map(), 公开操作: new Map(),
      操作: new Map(), 行号: new WeakMap(), 时限: new Map(), 版本: new WeakMap() };
    function 附时限(对话, 原, 待定) {
      if (!合并 || !可设时限) return true;
      const 选择 = 原选择.get(取目标许可(原.sessionId));
      const 信号 = 待定 ? 选择?.targetSignal : 原.targetSignal;
      const 目标 = 已签.get(信号);
      if (!目标 || !在线(信号) || (待定 && 选择.inviteId !== 原.inviteId) ||
          !有效分钟(目标.设置?.分钟)) return false;
      // 轮询不打断正在编辑的表单。兑换、审批、重发、改期或换登录后均换号。
      const 上版 = 上页?.路由 === 路由 && 上页.版本.get(目标.设置);
      const 阶段 = 待定 ? 原.applicationId ?? 原.inviteId : 原.bindingId;
      const id = 上版?.阶段 === 阶段 ? 上版.id : randomUUID();
      页.版本.set(目标.设置, { 阶段, id });
      页.时限.set(id, { 原, 待定, 目标, 信号, 设置: 目标.设置 });
      对话.timeoutId = id;
      对话.timeoutMinutes = 目标.设置.分钟;
      return true;
    }
    const 取短号 = 面板短号(ids);
    // 两种入口不共用操作编号。批准后的记录移至已绑定列表。
    const 短号 = 外部对话短号(公开.map(row => row.threadId).filter(Boolean));
    const 数量 = 服务 && 服务.核实次数(公开);
    const pending = [], items = [];
    for (const row of 公开) (row.status === "approved" ? items : pending)
      .push(公开绑定行(页, 上页, row, 取短号(row.sessionId), 短号, 新邀请页.get(owner), 数量.get(row.bindingId) ?? null));
    const 展示 = 合并 && 邀请展示(owner, 路由, 邀请);
    for (const 项 of 邀请) {
      const 对话 = 对话摘要(项.sessionId, 取短号(项.sessionId));
      if (!对话 || !附时限(对话, 项, true)) return 失败("unavailable");
      if (项.applicationId === null) {
        const inviteView = 展示.邀请.get(项.inviteId);
        if (!inviteView) return 失败("unavailable");
        pending.push({ ...对话, deadline: 项.deadline, hasApplication: false, inviteView });
      } else {
        const applicationView = 展示.申请.get(申请展示键(项));
        if (!applicationView) return 失败("unavailable");
        pending.push({ ...对话, deadline: 项.deadline, hasApplication: true, applicationView });
      }
    }
    for (const 项 of 行) {
      const 对话 = 对话摘要(项.sessionId, 取短号(项.sessionId));
      if (!对话 || !附时限(对话, 项, false)) return 失败("unavailable");
      const { clientId, clientName, accessMode, worktree } = 项.约束;
      const actionId = randomUUID();
      页.操作.set(actionId, { bindingId: 项.bindingId, revision: 项.revision });
      const callCount = 库.消费者.调用次数(项);
      // 仅同一管理页、同一授权对象可沿用展示行号。操作编号每次刷新仍然轮换。
      if (合并) 页.行号.set(项, (上页?.路由 === 路由 && 上页.行号.get(项)) || randomUUID());
      items.push({ ...对话, ...(合并 && { rowId: 页.行号.get(项) }), clientId, clientName, identityScope: "client", accessMode,
        ...(!直接 && { worktree }),
        callCount, ...(callCount === null && { callCountReason: "unverified" }),
        actions: 项.actions, expiresAt: 项.expiresAt, disableDynamicQuestions: true, actionId });
    }
    // 标题投影可能触发撤权。按原授权对象比较，避免同一目标换绑后展示上一任客户端。
    const 复读 = 合并 ? 管理.待绑定(owner) : [];
    if (!复读 || 复读.length !== 邀请.length || 邀请.some((x, i) =>
      x.inviteId !== 复读[i].inviteId || x.applicationId !== 复读[i].applicationId)) return 失败("unavailable");
    const 最新 = 管理.有效绑定(owner);
    if (!最新 || 最新.length !== 行.length || 行.some((项, i) => 项 !== 最新[i]) ||
        在位(owner) !== 路由) return 失败("unavailable");
    if (服务 && (服务 !== 选项.公开接入() || !isDeepStrictEqual(公开, 服务.列出(owner)) ||
        在位(owner) !== 路由)) return 失败("unavailable");
    绑定页.set(owner, 页);
    if (服务) 新邀请页.delete(owner);
    return 合并 ? { ok: true, bound: items, pending, ...(targetView && { targetView }),
      ...(服务 && { invitationMode: 服务.已配对() ? "public" : "unpaired" }) } : { ok: true, items };
  }

  // 侧栏只需要短期标记。即使永久绑定也不发放无限期缓存，读摘要不改变管理页操作号。
  // 普通模式重载时身份服务异步恢复：等待恢复完成后才读取公开绑定，避免首次摘要误判为空或暂不可用。
  function 接入标记结果(owner, 缓存截止) {
    const 原 = 管理.有效绑定(owner);
    const 公开 = 选项.公开接入;
    const 服务 = 公开?.();
    if (!原 || !服务) return 公开 ? null : 原;
    const rows = 服务.列出(owner);
    if (!rows) return null;
    const 已批 = rows.filter(x => x.status === "approved" && 服务.关系有效(x));
    return 原.concat(已批.map(x => ({ sessionId: x.sessionId, bindingId: x.bindingId, revision: x.policyRevision,
      expiresAt: Math.min(缓存截止, x.bindingUntil ?? Infinity) })));
  }
  function 接入标记(owner, 缓存截止) {
    const 服务 = 选项.公开接入?.();
    if (服务 && 服务.恢复完成 && typeof 服务.恢复完成.then === "function") {
      return Promise.resolve(服务.恢复完成).then(() => {
        if (选项.公开接入?.() !== 服务) return null;
        return 接入标记结果(owner, 缓存截止);
      }, () => null);
    }
    return 接入标记结果(owner, 缓存截止);
  }

  async function 撤销原绑定(owner, actionId, 换绑行) {
    const 页 = 绑定页.get(owner);
    const 定位 = 页?.操作.get(actionId);
    if (!定位 || 在位(owner) !== 页.路由) return 失败("unavailable");
    // 仅总览的同一行和同一次操作可换绑。不接受客户端提供目标、目录或授权范围。
    const 原 = 管理.有效绑定(owner)?.find(x => x.bindingId === 定位.bindingId && x.revision === 定位.revision);
    const 换绑 = 换绑行 !== null;
    if (!原 || (换绑 && (!文本(换绑行) || 页.行号.get(原) !== 换绑行))) return 失败("unavailable");
    const 目标 = 已签.get(原.targetSignal)?.p;
    页.操作.delete(actionId);
    // 先撤销。不论发码成功与否，都不能恢复旧授权或替旧任务放锁。
    if (绑定页.get(owner) !== 页 || 在位(owner) !== 页.路由 || !管理.撤销(owner, 定位)) return 失败("unavailable");
    await Promise.resolve();
    const 收尾 = 端.宿主.待收尾();
    const pendingCleanup = !收尾 || 收尾.some(x => x.bindingId === 定位.bindingId && x.revision === 定位.revision);
    if (!换绑) return { ok: true, pendingCleanup };
    const 结果 = { ok: true, rowId: 换绑行, pendingCleanup, invitation: null };
    if (pendingCleanup || !目标) return 结果;
    // 同步复核原许可的实例、动作和信号，旧项目策略另核实工作树与分支。
    // 随后沿用新邀请的独占检查，不重发或覆盖其他人的新码。
    const 可签 = p => 相同(目标, p) && 在位(owner) === 页.路由 && 绑定页.get(owner) === 页 &&
      !阻止(owner)(原.sessionId);
    const 码 = await 返回绑定码(owner, 页.路由, 发码(owner, 原.sessionId, { 换绑: true, 复查操作: 可签 }));
    if (码.ok) 结果.invitation = 码;
    return 结果;
  }

  function 执行(来源, 凭据, 定位, 动作, 操作, 进度) {
    return 端.执行(来源, 凭据, 定位, 动作, async (范围, signal, 仍有效) => {
      const 目标 = 已签.get(范围.targetSignal);
      async function 复查() {
        if (!目标 || (!直接 && await 检查Git(目标.p, signal)) || !仍有效()) {
          目标?.控制.abort();
          throw new Error("目标已失效");
        }
      }
      await 复查();
      const 结果 = 项目 && 动作 === "dispatch"
        ? await 库.消费者.派工(范围, 仍有效, 直接 || 选项.单次执行 ? 操作 :
          executionId => 操作(范围, signal, 仍有效, executionId), 生命周期.signal, 进度)
        : await 操作(范围, signal, 仍有效);
      await 复查();
      return 结果;
    });
  }

  // 每个客户端独立去重。不淘汰旧编号，也不因请求超时补投。对话答复仅随原授权保留在内存。
  const 终态 = { 已完成: "completed", 失败: "failed", 已中断: "interrupted", 超时: "timeout", 未开始: "expired_unclaimed" };
  const 已领取终态 = new Set(["completed", "failed", "interrupted", "timeout"]);
  // 只用本次进度中的投递、领取和终态证据判定，不把矛盾报告当成已知结果。
  function 按证据结单(进度) {
    const state = 终态[进度?.终态];
    if (!state) return "needs_review";
    if (进度?.已领取) {
      if (进度?.可能已投递 !== true || !已领取终态.has(state)) return "needs_review";
      return state;
    }
    return state === "expired_unclaimed" ? "expired_unclaimed" : "needs_review";
  }
  function 创建任务处理器() {
    const 任务们 = new Map(), 已监听 = new WeakSet();
    const 已作废 = Object.freeze({ requestId: null });
    // 每个授权只监听一次。失权后仅保留已用任务号防止重投，立即断开对执行证明、
    // 自述和交付引用的访问。在途执行自行收尾，不能清理同一客户端的其他授权。
    function 登记撤权(signal, requestId) {
      if (已监听.has(signal)) return;
      已监听.add(signal);
      addAbortListener(signal, () => {
        for (const [id, 项] of 任务们) if (项.requestId === requestId) 任务们.set(id, 已作废);
      });
    }
    const 编号 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    // 短查询与等待共用同一个任务对象。每个等待者可单独撤销，不在未完成的 Promise 上堆积回调。
    async function 等待终态(项, 截止, 信号) {
      if (项.结果 || 信号.aborted || performance.now() >= 截止) return;
      const { promise, resolve } = Promise.withResolvers();
      let 定时;
      function 检查() {
        const 剩余 = 截止 - performance.now();
        if (项.结果 || 信号.aborted || 剩余 <= 0) resolve();
        else 定时 = setTimeout(检查, Math.ceil(剩余)).unref();
      }
      try {
        项.等待者.add(resolve);
        信号.addEventListener("abort", resolve, { once: true });
        检查();
        await promise;
      } finally {
        clearTimeout(定时);
        信号.removeEventListener("abort", resolve);
        项.等待者.delete(resolve);
      }
    }
    return async (来源, 凭据, 定位, x, 连接信号) => {
      const { taskId, requestId } = x;
      const 派单 = x.op === "dispatch", 等待 = x.op === "wait";
      if (typeof taskId !== "string" || !编号.test(taskId)) return null;
      if (x.op === "reply") {
        const { offset, limit } = x;
        if (!直接 || Object.keys(x).length !== 6 || !Number.isSafeInteger(offset) || offset < 0 ||
            !Number.isInteger(limit) || limit < 4 || limit > 8192) return 不可读;
        const 核验 = await 执行(来源, 凭据, 定位, "reply", 范围 => {
          const 项 = 任务们.get(taskId);
          if (项?.requestId !== requestId || 项?.结果 !== "completed" || !项.回传 ||
              项.绑定 !== 范围 || !编号.test(项.执行号)) return;
          // 真正发送前还会由接入端核验本人授权。不要让迟到的读取闭包绕过撤权。
          return () => 连接信号?.aborted || 任务们.get(taskId) !== 项 ? 不可读 :
            答复分页({ taskId, offset, limit }, 项.回传);
        });
        return 核验.ok && 核验.value && !连接信号?.aborted ? 核验.value : 不可读;
      }
      if (x.op === "result" || x.op === "evidence") {
        if (直接) return 不可读;
        if (x.op === "result" ? Object.keys(x).length !== 4 : !取证参数有效(x)) return null;
        const 核验 = await 执行(来源, 凭据, 定位, x.op, 范围 => {
          const 项 = 任务们.get(taskId);
          if (!项?.ref || 项.requestId !== requestId || (x.op === "evidence" && x.ref !== 项.ref)) return;
          // 在 Git 和授权复查之后、写回之前才同步打开原件。拒绝旧代次和跨绑定复用。
          return () => 交付答复(x, 项, () => {
            const 原 = 项.交付?.原范围;
            if (!原 || 原.bindingId !== 范围.bindingId || 原.revision !== 范围.revision ||
                原.sessionId !== 范围.sessionId || !项.交付.proof) return;
            return 选项.单次执行.读取(原, 项.交付.proof);
          });
        });
        return 核验.ok && 核验.value && !连接信号?.aborted ? 核验.value : { state: "unavailable" };
      }
      if (Object.keys(x).length !== (派单 || 等待 ? 5 : 4)) return null;
      if (等待) {
        if (!Number.isInteger(x.waitSeconds) || x.waitSeconds < 0 || x.waitSeconds > 28800) return null;
        const 截止 = performance.now() + x.waitSeconds * 1000;
        const 核验 = await 执行(来源, 凭据, 定位, "status", async (_, signal) => {
          const 项 = 任务们.get(taskId);
          if (!项 || 项.requestId !== requestId) return null;
          await 等待终态(项, 截止, 连接信号 ? AbortSignal.any([signal, 连接信号]) : signal);
          return 项;
        });
        // 执行() 已在等待后复查原授权与目标。最后读取终态，避免截止与完成同刻误报。
        const 项 = 核验.ok && 核验.value;
        if (!项 || 连接信号?.aborted || 项 !== 任务们.get(taskId)) return { state: "unavailable" };
        if (项.结果) return { taskId, state: 项.结果 };
        return { taskId, state: "wait_elapsed", progress: 项.已领取 ? "running" : "accepted", canResume: true };
      }
      let 正文, 摘要;
      if (派单) {
        if (typeof x.body !== "string") return null;
        const bytes = Buffer.from(x.body, "base64url");
        正文 = bytes.toString("utf8");
        if (bytes.length > 16384 || !正文.trim() || 正文.includes("\0") ||
            Buffer.from(正文).toString("base64url") !== x.body) return null;
        摘要 = createHash("sha256").update(bytes).digest("hex");
      }
      // 即使命中旧回执也要复查原授权与目标，不凭客户端传入的编号直接查表。
      const 核验 = await 执行(来源, 凭据, 定位, "status", (范围, signal) => ({ 范围, signal }));
      if (!核验.ok || 核验.value.signal.aborted) return { state: "unavailable" };
      const { 范围, signal } = 核验.value;
      if (派单 && !范围.actions.includes("dispatch")) return { state: "unavailable" };
      const 旧 = 任务们.get(taskId);
      if (旧) {
        if (旧.requestId !== requestId) return { state: "unavailable" };
        if (派单 && 摘要 !== 旧.摘要) return { state: "conflict" };
        return { taskId, state: 旧.结果 ?? (旧.已领取 ? "running" : "accepted") };
      }
      if (!派单) return { state: "unavailable" };
      if (任务们.size >= 256) return { state: "limit" };
      登记撤权(signal, requestId);
      const 进度 = { requestId, 摘要, 等待者: new Set() };
      if (直接) 进度.绑定 = 范围;
      if (可设时限) {
        const 分钟 = 已签.get(范围.targetSignal)?.设置?.分钟;
        if (!有效分钟(分钟)) return { state: "unavailable" };
        进度.任务时限 = 分钟 === null ? null : 分钟 * 60000;
      }
      if (范围.actions.includes("result") && 范围.actions.includes("evidence")) 进度.ref = randomUUID();
      任务们.set(taskId, 进度);
      // 不排队。忙时固定本编号的未投递结果，避免稍后重试意外变成新任务。
      if (!库.消费者.可释放(范围) || [...任务们.values()].some(
        项 => 项 !== 进度 && 项.requestId === requestId && !项.结果)) {
        进度.结果 = "not_sent";
        return { taskId, state: 进度.结果 };
      }
      执行(来源, 凭据, 定位, "dispatch", 正文, 进度).then(r => {
        // 操作退出会先触发自动收尾。无法证实本次执行已释放时，不能向外宣告结单。
        if (!库.消费者.可释放(范围)) 进度.结果 = "needs_review";
        else if (!r.ok) 进度.结果 = 进度.可能已投递 || 进度.已领取 || 进度.终态 !== undefined ? "needs_review" : "not_sent";
        else 进度.结果 = 按证据结单(进度);
        if (直接 && 进度.结果 === "completed" && 任务们.get(taskId) === 进度) {
          进度.执行号 = r.value?.executionId;
          进度.回传 = 封存答复(进度.答复);
        }
      }).catch(() => { 进度.结果 = "needs_review"; }).finally(() => {
        if (直接) delete 进度.答复;
        for (const 唤醒 of 进度.等待者) 唤醒();
        进度.等待者.clear();
      });
      return { taskId, state: "accepted" };
    };
  }

  return Object.freeze({
    宿主: Object.freeze({
      ...端.宿主, ...(项目 && { ...(直接 ? { 核对公开目标, 发送对话, 同步绑定: 库.提问保护.同步绑定,
        目标简称: ({ sessionId }) => 公开标题(sessionId, 面板短号([sessionId])(sessionId))
      } : { 更新项目规则: 项目.更新项目规则 }),
        待核查执行: () => 端.宿主.待收尾() && 库.消费者.待核查执行(),
        核实结单: 记录 => !!端.宿主.待收尾() && 库.消费者.核实结单(记录) }),
      async 关闭() { 生命周期.abort(); 项目?.关闭(); await 端.宿主.关闭(); },
    }),
    管理: Object.freeze({
      ...管理, 列出: owner => 列出(owner), 预览: (owner, id) => 预览(owner, id), 答复,
      ...(项目 && 托管 && {
        ...(直接 ? { 列出对话: owner => 列出(owner), 预览对话: (owner, id, flow) => 预览(owner, id, true, flow), 核对公开指令,
          生成公开邀请, 查看公开邀请, 结束公开邀请, 公开邀请改期, 核对公开来源, 决定公开绑定, 接入标记,
          请求安装(owner, id, 复核) {
            const 页 = 安装页.get(owner);
            if (!页 || 页.id !== id) return 失败("unavailable");
            安装页.delete(owner);
            const 在线 = () => 在位(owner) === 页.路由 && 页.服务 === 选项.公开接入() && 复核();
            if (Date.now() >= 页.截止 || !在线()) return 失败("unavailable");
            return 页.服务.请求安装(owner, 在线, 页.修复);
          },
          修改时限, 列出核查, 预览核查: (o, id, fn) => 旧单核查(o, id, fn, false),
          确认核查: (o, id, fn) => 旧单核查(o, id, fn, true) }
          : { ...创建项目管理(ctx, 项目, 在位, 列出), 预览项目对话: (owner, id) => 预览(owner, id, true) }),
        列出待绑定,
        核对申请, 决定申请, 列出已绑定: owner => 列出已绑定(owner),
        解除绑定: (owner, id) => 撤销原绑定(owner, id, null),
        换绑: (owner, id, rowId) => 文本(rowId) ? 撤销原绑定(owner, id, rowId) : 失败("unavailable"),
        绑定总表(owner) {
          const 服务 = 直接 && 选项.公开接入?.();
          if (!服务) return 列出已绑定(owner, true);
          // 热重载首屏可能早于身份库恢复。等待本次恢复完成，不用空列表代替未知状态。
          const 路由 = 在位(owner);
          return 服务.恢复完成.then(async () => {
            if (!路由 || 在位(owner) !== 路由 || 服务 !== 选项.公开接入()) return 失败("unavailable");
            const 总表 = await 列出已绑定(owner, true);
            if (总表.ok && ["unpaired", "public"].includes(总表.invitationMode) && typeof 服务.请求安装 === "function" &&
                在位(owner) === 路由 && 服务 === 选项.公开接入()) {
              const id = randomUUID();
              安装页.set(owner, { id, 路由, 服务, 修复: 总表.invitationMode === "public", 截止: Date.now() + 300000 });
              return { ...总表, installId: id };
            }
            return 总表;
          });
        },
        签发绑定码(owner, selectionId, 分钟) {
          const 路由 = 在位(owner);
          if (!路由) return 失败("forbidden");
          return 返回绑定码(owner, 路由, 生成(owner, selectionId, true, 分钟));
        },
        取消绑定码: (owner, id) => 操作绑定码(owner, id, false),
        重发绑定码: (owner, id) => 操作绑定码(owner, id, true),
      }),
      生成: (owner, selectionId) => 生成(owner, selectionId),
      重发: (owner, id, inviteId) => 发码(owner, id, { 旧编号: inviteId }),
    }),
    申请: 端.申请, 执行,
    ...(项目 && 托管 && 端.宿主.accessMode === "personal" &&
      { 建立临时客户端: 交付 => 端.建立临时客户端(交付, 创建任务处理器()) }),
  });
}

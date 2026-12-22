/**
 * 动态绑定的宿主适配器。只接收受信策略，不挂载 HTTP。目标许可由宿主按完整 ID
 * 同步提供，删除、归档、移动、缩权或有效 cwd 变化时必须主动撤销原许可 signal。
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { 核准动作快照 } from "./panel-access.js";
import { 创建客户端接入端 } from "./panel-admission.js";
import { 取运行快照记录们, 服务身份 } from "./panel-host.js";

const 跑 = promisify(execFile);
const 在线 = s => s instanceof AbortSignal && !s.aborted;
const 文本 = s => typeof s === "string" && s.length > 0 && s.trim() === s && !/[\x00-\x1f\x7f]/u.test(s);
const 规范 = p => 文本(p) && isAbsolute(p) && !/^[\\/]{2}/.test(p) && resolve(p) === p;
const 同动作 = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const 失败 = reason => ({ ok: false, reason });

function 范围快照(p, sessionId) {
  if (!文本(sessionId) || p?.sessionId !== sessionId || !Number.isSafeInteger(p.createdAt) ||
      p.createdAt < 0 || !Number.isSafeInteger(p.expiresAt) || p.expiresAt <= Date.now()) return;
  const actions = 核准动作快照(p.actions);
  if (!actions || !文本(p.branch) || !规范(p.cwd) || !规范(p.worktree)) return;
  const 子 = relative(p.worktree, p.cwd);
  if (isAbsolute(子) || 子 === ".." || 子.startsWith(".." + sep)) return;
  return Object.freeze({ sessionId, cwd: p.cwd, createdAt: p.createdAt, worktree: p.worktree,
    branch: p.branch, actions, expiresAt: p.expiresAt });
}

function 许可快照(策略, sessionId) {
  if (!文本(sessionId)) return;
  const p = 策略(sessionId);
  if (p?.localVerified !== true || !在线(p.signal)) return;
  const 范围 = 范围快照(p, sessionId);
  if (范围) return Object.freeze({ ...范围, signal: p.signal });
}

function 相同(a, b) {
  return !!a && !!b && a.signal === b.signal && 在线(a.signal) && a.sessionId === b.sessionId &&
    a.createdAt === b.createdAt && a.cwd === b.cwd && a.worktree === b.worktree && a.branch === b.branch &&
    a.expiresAt === b.expiresAt && 同动作(a.actions, b.actions);
}

function 匹配(h, p) {
  return h?.id === p.sessionId && h.createdAt === p.createdAt && h.cwd === p.cwd &&
    (h.origin === undefined || h.origin === "rewind") && (h.delegationDepth === undefined || h.delegationDepth === 0);
}

// 仅供宿主策略层持有。显式给出每个目标的上限，不从列表、请求或当前 Git 分支推导权限。
// 只把取目标许可交给接入端。换代或撤销后，即使同一 ID 和目录重新出现也须重新核准。
export function 创建目标许可源(ctx) {
  const 记录 = new Map(), 监听 = [];
  const 服务 = new Map();
  for (const 名 of ["sessions", "sessionQuery", "workingDirectory", "workspaceRegistry", "sessionProjections", "configEditor"]) {
    const 提供者 = 服务身份(ctx.get(名));
    if (!提供者) throw new Error("目标服务未就绪");
    服务.set(名, 提供者);
  }
  let 已关闭 = false;

  function 撤销(id) {
    const 项 = 记录.get(id);
    if (!项) return;
    记录.delete(id);
    clearTimeout(项.计时);
    项.控制.abort();
  }

  function 关闭() {
    if (已关闭) return;
    已关闭 = true;
    for (const id of 记录.keys()) 撤销(id);
    for (const 注销 of 监听.splice(0)) 注销();
  }

  function 同宿主() {
    if (已关闭) return false;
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
      const 目录 = ctx.get("workingDirectory");
      if (Array.isArray(归档) && !归档.includes(id) && ctx.get("sessions").get(id) === live &&
          匹配(live.header, 许可) && 目录.host(live) === undefined && 目录.get(live) === 许可.cwd &&
          许可.expiresAt > Date.now() && 在线(许可.signal)) return 许可;
    } catch { /* 失去验证依据即撤销，不等待下次恢复 */ }
    if (记录.get(id) === 项) 撤销(id);
  }

  function 核准(规则) {
    const id = 规则?.sessionId;
    // 先撤旧，更新失败也不能留下宽权限。中止回调可能同步关闭许可源或替换记录。
    撤销(id);
    const 范围 = 范围快照(规则, id);
    if (!范围 || !同宿主()) return null;
    let live;
    try { live = ctx.get("sessions").get(id); } catch { return null; }
    if (!live || live.id !== id || 记录.has(id) || 已关闭) return null;
    const 控制 = new AbortController();
    const 许可 = Object.freeze({ ...范围, localVerified: true, signal: 控制.signal });
    const 项 = { live, 控制, 许可 };
    记录.set(id, 项);
    if (!取目标许可(id)) return null;
    function 到期检查() {
      if (记录.get(id) !== 项) return;
      const 剩余 = 许可.expiresAt - Date.now();
      if (剩余 <= 0) return 撤销(id);
      项.计时 = setTimeout(到期检查, Math.min(剩余, 2147483647)).unref();
    }
    到期检查();
    return 在线(许可.signal) ? 许可 : null;
  }

  try {
    // 归档落盘后，stopActivity 路径可能先等待其他服务，不能只等最后的归档通知。
    for (const 名 of ["workspace/session-stop", "workspace/session-archived"]) {
      监听.push(ctx.on(名, ({ sessionId }) => 撤销(sessionId)));
    }
    监听.push(ctx.on("session/disposed", s => 撤销(s.id)));
    监听.push(ctx.on("session/event", (s, event) => {
      if (记录.has(s.id) && event.type === "workspace-root/change") 撤销(s.id);
    }));
    监听.push(ctx.on("internal/service", 名 => { if (服务.has(名)) 同宿主(); }));
    ctx.effect(() => 关闭);
  } catch (e) { 关闭(); throw e; }
  return Object.freeze({ 核准, 撤销, 取目标许可, 关闭 });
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

// 不遍历项目，不查脏文件。只在用户选择后按许可固定的 cwd 查根和分支。
async function 检查Git(p, signal) {
  try {
    if (!在线(signal) || !在线(p.signal)) return "unavailable";
    if (await realpath(p.worktree) !== p.worktree || await realpath(p.cwd) !== p.cwd) return "path-alias";
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    env.GIT_CEILING_DIRECTORIES = dirname(p.worktree);
    const { stdout } = await 跑("git", ["--no-optional-locks", "-C", p.cwd, "rev-parse",
      "--show-toplevel", "--symbolic-full-name", "HEAD"], {
      env, signal: AbortSignal.any([signal, p.signal]), timeout: 3000, windowsHide: true, maxBuffer: 16384,
    });
    const [root, ref, end, ...more] = stdout.split(/\r?\n/);
    if (!在线(signal) || !在线(p.signal) || end !== "" || more.length || !isAbsolute(root)) return "unavailable";
    if (resolve(root) !== p.worktree || await realpath(p.cwd) !== p.cwd || await realpath(root) !== p.worktree) return "worktree";
    return ref === "refs/heads/" + p.branch ? null : "branch";
  } catch { return "git-unavailable"; }
}

export async function 创建目标接入端(ctx, 库, 选项) {
  const { 取目标许可, 当前管理入口, 核验目标 } = 选项;
  if (![取目标许可, 当前管理入口, 核验目标].every(f => typeof f === "function")) throw new Error("缺少目标策略");
  const 生命周期 = new AbortController();
  const 预览表 = new WeakMap(), 已签 = new WeakMap();
  let 签发中;

  function 在位(owner) {
    try {
      if (生命周期.signal.aborted || owner?.principal?.kind !== "owner" || owner.interactions !== "answer" || !在线(owner.signal)) return;
      const 路由 = 当前管理入口(owner);
      if (在线(路由) && 在线(owner.signal)) return 路由;
    } catch { /* 不接受身份未知的管理者 */ }
  }

  function 取归档() {
    const ids = ctx.get("workspaceRegistry").archivedSessionIds;
    if (!Array.isArray(ids)) throw new Error("归档状态未知");
    return new Set(ids);
  }

  function 仍准(p, 归档 = 取归档()) {
    if (归档.has(p.sessionId) || !相同(p, 许可快照(取目标许可, p.sessionId))) return false;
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
      const { p, targetSignal } = 签发中;
      return { ...p, targetSignal };
    },
    核验目标(身份, 范围) {
      const p = 已签.get(范围.targetSignal)?.p;
      return !!p && 在线(范围.targetSignal) && p.sessionId === 范围.sessionId && 仍准(p) &&
        范围.约束.worktree === p.worktree && 范围.约束.branch === p.branch && 同动作(p.actions, 范围.actions) &&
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
    if (归档.has(id) || !r || (r.live !== true && r.persisted !== true) ||
        (r.formatStatus !== undefined && r.formatStatus !== "current")) return;
    const p = 许可快照(取目标许可, id);
    if (p && 匹配(r.header, p) && 仍准(p, 归档) && (!r.live || ctx.get("sessions").get(id))) return p;
  }

  function 阻止(owner) {
    const 旧 = 旧目标(ctx);
    const 收尾 = new Set(端.宿主.待收尾().map(x => x.sessionId));
    const 占用 = 端.宿主.占用目标();
    if (!占用) throw new Error("目标状态未知");
    const 待定 = new Set(管理.待绑定(owner).map(x => x.sessionId));
    return id => 旧.has(id) ? "legacy" : 收尾.has(id) ? "unfinished" :
      待定.has(id) ? "pending" : 占用.has(id) ? "bound" : null;
  }

  function 列出(owner) {
    return 查询(owner, 记录 => {
      const 原因 = 阻止(owner), 归档 = 取归档(), items = [];
      for (const [sessionId, r] of 记录) {
        const p = 候选(记录, sessionId, 归档);
        if (!p) continue;
        const sessionShort = sessionId.replace(/^session-/, "").slice(0, 8) || sessionId;
        const title = 标题(ctx, r.header, ctx.get("sessions").get(sessionId)) || sessionShort;
        items.push({ sessionId, sessionShort, title, worktreeShort: basename(p.worktree), branch: p.branch, blocked: 原因(sessionId) });
      }
      return { ok: true, items };
    });
  }

  function 预览(owner, id) {
    if (!在位(owner)) return Promise.resolve(失败("forbidden"));
    const 请求 = {};
    预览表.set(owner, 请求);
    return 查询(owner, async (记录, signal, 当前, 路由) => {
      const p = 候选(记录, id);
      if (!p) return 失败("unavailable");
      const 原因 = 阻止(owner)(id) || await 检查Git(p, signal);
      if (原因) return 失败(原因);
      if (!当前() || !仍准(p) || 阻止(owner)(id) || 预览表.get(owner) !== 请求) return 失败("unavailable");
      const selectionId = randomUUID();
      预览表.set(owner, { selectionId, p, 路由 });
      return { ok: true, selectionId, sessionId: id, worktree: p.worktree, branch: p.branch,
        actions: p.actions, expiresAt: p.expiresAt, disableDynamicQuestions: true };
    });
  }

  function 发码(owner, id, 旧编号, 选定) {
    return 查询(owner, async (记录, signal, 当前, 路由) => {
      const p = 候选(记录, id);
      if (!p || (选定 && (选定.路由 !== 路由 || !相同(选定.p, p)))) return 失败("unavailable");
      const 原因 = await 检查Git(p, signal);
      if (原因) return 失败(原因);
      if (!当前() || !仍准(p) || 签发中) return 失败("unavailable");
      const 控制 = new AbortController();
      const targetSignal = AbortSignal.any([控制.signal, p.signal]);
      已签.set(targetSignal, { p, 控制 });
      签发中 = { owner, p, targetSignal };
      try {
        const 结果 = 选定 ? 管理.生成(owner, id) : 管理.重发(owner, id, 旧编号);
        return 结果 ? { ok: true, ...结果 } : 失败("unavailable");
      } finally { 签发中 = undefined; }
    });
  }

  async function 答复(owner, reviewId, 选择) {
    if (选择 !== "approve") return 管理.答复(owner, reviewId, 选择);
    const 范围 = 端.宿主.复核范围(owner, reviewId);
    const 目标 = 已签.get(范围?.targetSignal);
    if (!目标) return null;
    const 通过 = await 查询(owner, async (记录, signal, 当前) => {
      const p = 候选(记录, 范围.sessionId);
      if (!相同(目标.p, p) || await 检查Git(p, signal)) return null;
      if (!当前() || !仍准(p) || 端.宿主.复核范围(owner, reviewId) !== 范围) return null;
      return true;
    });
    if (通过 === true) return 管理.答复(owner, reviewId, 选择);
    管理.答复(owner, reviewId, "reject");
    return null;
  }

  function 执行(来源, 凭据, 定位, 动作, 操作) {
    return 端.执行(来源, 凭据, 定位, 动作, async (范围, signal, 仍有效) => {
      const 目标 = 已签.get(范围.targetSignal);
      async function 复查() {
        if (!目标 || await 检查Git(目标.p, signal) || !仍有效()) {
          目标?.控制.abort();
          throw new Error("目标已失效");
        }
      }
      await 复查();
      const 结果 = await 操作(范围, signal, 仍有效);
      await 复查();
      return 结果;
    });
  }

  return Object.freeze({
    宿主: Object.freeze({ ...端.宿主, async 关闭() { 生命周期.abort(); await 端.宿主.关闭(); } }),
    管理: Object.freeze({
      ...管理, 列出, 预览, 答复,
      生成(owner, selectionId) {
        const 选择 = 预览表.get(owner);
        if (!选择 || !文本(selectionId) || 选择.selectionId !== selectionId) return Promise.resolve(失败("unavailable"));
        预览表.delete(owner);
        return 发码(owner, 选择.p.sessionId, null, 选择);
      },
      重发: (owner, id, inviteId) => 发码(owner, id, inviteId),
    }),
    申请: 端.申请, 执行,
  });
}

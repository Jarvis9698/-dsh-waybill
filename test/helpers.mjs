// 测试辅助：隔离的 @deepseek-ai/dsh-llm 桩（module.register resolve hook，不碰 node_modules）、
// 临时 Git 仓库、假 ctx / agent / 事件系统。所有临时目录在进程退出时清理。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { register } from "node:module";

const 此处 = dirname(fileURLToPath(import.meta.url));
export const 仓库根 = join(此处, "..");

// 只重定向 @deepseek-ai/dsh-llm 到 test/stubs/dsh-llm.mjs —— 仓库的 node_modules 一个字节都不写
register(new URL("./loader.mjs", import.meta.url));

export const { apply } = await import("./legacy-index.mjs");
export const { 清空协调器缓存 } = await import("../lib/coordinator.js");

// ── 临时目录登记与清理 ─────────────────────────────────────────
const 临时目录们 = [];
function 记临时(目录) { 临时目录们.push(目录); return 目录; }
export function 记临时目录(目录) { return 记临时(目录); }

/** 模拟 DSH 的 ctx.tools：guard 注册 + 检查调用（可多个实例共享同一个服务）。 */
export function 造工具服务() {
  const 守卫们 = [];
  return {
    守卫们,
    guard(函数) {
      守卫们.push(函数);
      return () => { const i = 守卫们.indexOf(函数); if (i >= 0) 守卫们.splice(i, 1); };
    },
    /** 返回 undefined=放行；字符串=拒绝原因 */
    检查调用(调用) {
      for (const g of 守卫们.slice()) {
        const 结果 = g(调用);
        if (结果 !== undefined) return typeof 结果 === "string" ? 结果 : (结果?.reason ?? "denied");
      }
      return undefined;
    },
  };
}
export function 清理全部临时() {
  for (const 目录 of 临时目录们.splice(0)) {
    try { rmSync(目录, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
process.once("exit", 清理全部临时);

// ── Git 临时仓库 ────────────────────────────────────────────────
export function 建仓库() {
  const 目录 = 记临时(mkdtempSync(join(tmpdir(), "dsh-waybill-repo-")));
  const git = (...args) => execFileSync("git", ["-C", 目录, ...args], { encoding: "utf8" });
  execFileSync("git", ["init", "-q", "-b", "main", 目录]);
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(目录, "a.txt"), "1\n");
  git("add", ".");
  git("commit", "-qm", "init");
  const 分支 = git("branch", "--show-current").trim();
  return { 目录, 分支, git };
}

// ── 测试环境 ───────────────────────────────────────────────────
export function 建环境(opt = {}) {
  const 根 = 记临时(mkdtempSync(join(tmpdir(), "dsh-waybill-env-")));
  const 队列 = opt.队列 ?? join(根, "queue");
  mkdirSync(队列, { recursive: true });
  const 协调目录 = opt.协调目录 ?? join(根, "coord");
  const 管理目录 = opt.管理目录 ?? join(根, "admin");
  const sessionId = opt.sessionId ?? "session-test";
  const cwd = opt.cwd ?? opt.worktree ?? "";

  const 计数 = { followup: 0, cancel: 0, steer: 0, flush: 0, remove: 0 };
  const 记录 = { followup消息: [], cancel参数: [], remove调用: [] };
  const 事件处理器 = [];

  const 行为 = {
    whenIdle: opt.whenIdle,
    inboxRemove: opt.inboxRemove,
    followup后: opt.followup后,
    flush时: opt.flush时,
    cancel抛错: opt.cancel抛错 === true,
    whenIdle不存在: opt.whenIdle不存在 === true,
    flush永不回: opt.flush永不回 === true,
    followup抛错: opt.followup抛错 === true,
  };

  const 会话 = { id: sessionId, header: { id: sessionId, cwd } };

  function 发射(类型, 数据) {
    for (const cb of 事件处理器.slice()) cb({ header: { id: sessionId } }, { type: 类型, data: 数据 });
  }

  const agent = {
    session: 会话,
    followup(消息) {
      计数.followup += 1;
      记录.followup消息.push(消息);
      if (行为.followup后) 行为.followup后(消息, 发射);
      if (行为.followup抛错) throw new Error("followup boom（但可能已经入队）");
    },
    steer(消息) { 计数.steer += 1; },
    cancel(cause, options) {
      计数.cancel += 1;
      记录.cancel参数.push({ cause, options });
      if (行为.cancel抛错) throw new Error("cancel boom");
    },
    inbox: {
      remove(id) {
        计数.remove += 1;
        记录.remove调用.push(id);
        return 行为.inboxRemove ? 行为.inboxRemove(id) === true : false;
      },
    },
  };
  if (!行为.whenIdle不存在) {
    agent.whenIdle = () => (行为.whenIdle ? 行为.whenIdle() : Promise.resolve());
  }

  const 清理们 = [];
  const 日志 = [];
  const 工具服务 = opt.工具服务 ?? 造工具服务();
  const ctx = {
    logger: {
      info(...a) { 日志.push(["info", a.join(" ")]); },
      warn(...a) { 日志.push(["warn", a.join(" ")]); },
      error(...a) { 日志.push(["error", a.join(" ")]); },
    },
    effect(fn) { const off = fn(); if (typeof off === "function") 清理们.push(off); return off ?? (() => {}); },
    on(名, cb) {
      if (名 === "session/event") 事件处理器.push(cb);
      return () => {};
    },
    sessionController: {
      async resolveAgent(...参数们) {
        if (opt.resolveAgent) return opt.resolveAgent(...参数们);   // 自定义（可延迟）
        if (opt.解析失败) return { error: "session/not-found" };
        return { agent };
      },
    },
    sessions: {
      async flush() {
        计数.flush += 1;
        if (行为.flush永不回) return new Promise(() => {});
        if (行为.flush时) await 行为.flush时(发射);
      },
    },
  };

  if (!opt.无工具服务) ctx.tools = 工具服务;

  const 配置 = {
    queueDir: 队列,
    disableDynamicQuestions: opt.disableDynamicQuestions,
    sessionId,
    worktree: opt.worktree,
    expectedBranch: opt.expectedBranch,
    failOnDirtyBaseline: opt.failOnDirtyBaseline,
    pollMs: 3600000,                       // 测试自己调 扫一轮，不靠定时器
    taskTimeoutMs: opt.taskTimeoutMs ?? 600000,
    convergeWaitMs: opt.convergeWaitMs ?? 20,
    coordDir: 协调目录,
    adminDir: 管理目录,
    instanceId: opt.instanceId ?? ("实例-" + sessionId),
    gitMode: opt.gitMode,
    autoCaptureReply: opt.autoCaptureReply,
    maxPatchBytes: opt.maxPatchBytes,
    故障注入: opt.故障注入,
  };

  const 控制 = apply(ctx, 配置);

  /** 模拟插件卸载：跑 ctx.effect 登记的清理（工具拦截器随之注销）。 */
  function 卸载() { for (const f of 清理们.splice(0)) { try { f(); } catch { /* ignore */ } } }

  return { 根, 队列, 协调目录, 管理目录, sessionId, agent, ctx, 计数, 记录, 发射, 控制, 配置,
    工具服务, 日志, 卸载 };
}

// ── 小工具 ─────────────────────────────────────────────────────
export function 写文件(队列, 名, 内容) {
  writeFileSync(join(队列, 名), typeof 内容 === "string" ? 内容 : JSON.stringify(内容, null, 2), "utf8");
}
export function 写请求(队列, 编号, 内容, 序号) {
  写文件(队列, 编号 + "-请求.json", { 内容, 序号: 序号 ?? 编号 });
}
export function 读JSON(路径) {
  try { return JSON.parse(readFileSync(路径, "utf8")); } catch { return null; }
}
export function 读状态(队列, 编号) { return 读JSON(join(队列, 编号 + "-状态.json")); }
export function 文件存在(队列, 名) { return existsSync(join(队列, 名)); }
export function 列文件(队列) { return readdirSync(队列).sort(); }
/** 除 consumer/recover 之外的任务锁数量。 */
export function 任务锁数(环境) {
  return (环境.控制?.协调?.列锁?.() ?? []).filter((r) => r && !String(r.键).startsWith("consumer:") && !String(r.键).startsWith("recover:")).length;
}
export function 睡(毫秒) { return new Promise((r) => setTimeout(r, 毫秒)); }

/** 扫一轮 + 等异步（投递/结单）跑完。 */
export async function 扫(环境, 次数 = 1, 等毫秒 = 40) {
  for (let i = 0; i < 次数; i++) {
    await 环境.控制.扫一轮();
    await 睡(等毫秒);
  }
}
/** 发事件 + 等异步收尾。 */
export async function 事件(环境, 类型, 数据, 等毫秒 = 25) {
  环境.发射(类型, 数据);
  await 睡(等毫秒);
}

/** 临时把 Date.now 拨快，用来触发超时分支。 */
export async function 拨快时钟(毫秒, 动作) {
  const 原 = Date.now;
  Date.now = () => 原() + 毫秒;
  try { return await 动作(); } finally { Date.now = 原; }
}

// 管理目录文件名（按队列身份隔离）——与插件内部一致
export const { 管理命名键, 人工解除决定文件名, 拒绝归档文件名, 采集账本文件名, 采集意图文件名, 采集暂存文件名, 算审计摘要, 取审计字段 } = await import("./legacy-index.mjs");

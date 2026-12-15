// 测试辅助：@deepseek-ai/dsh-llm 桩、临时 Git 仓库、假 ctx / agent / 事件系统。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, renameSync } from "node:fs";

/** 并发安全地写桩文件：多测试文件并行时不能把 package.json 写坏。 */
function 写桩文件(路径, 内容) {
  try { if (readFileSync(路径, "utf8") === 内容) return; } catch { /* 还没有 */ }
  const 临时 = 路径 + "." + process.pid + ".tmp";
  writeFileSync(临时, 内容, "utf8");
  try { renameSync(临时, 路径); }
  catch { try { writeFileSync(路径, 内容, "utf8"); } catch { /* ignore */ } }
}
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const 此处 = dirname(fileURLToPath(import.meta.url));
export const 仓库根 = join(此处, "..");

// ── @deepseek-ai/dsh-llm 桩（仓库本身没有 node_modules） ─────────────
const 桩目录 = join(仓库根, "node_modules", "@deepseek-ai", "dsh-llm");
mkdirSync(桩目录, { recursive: true });
写桩文件(join(桩目录, "package.json"), JSON.stringify({
  name: "@deepseek-ai/dsh-llm", version: "0.0.0-test", type: "module",
  main: "index.js", exports: "./index.js",
}));
写桩文件(join(桩目录, "index.js"), [
  "let 序 = 0;",
  "export function createUserMessage(o) { 序 += 1; return { id: 'msg-' + 序, ...o }; }",
  "",
].join("\n"));

export const { apply } = await import("../lib/index.js");
export const { 清空协调器缓存 } = await import("../lib/coordinator.js");

// ── Git 临时仓库 ────────────────────────────────────────────────
export function 建仓库() {
  const 目录 = mkdtempSync(join(tmpdir(), "dsh-waybill-repo-"));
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
  const 根 = mkdtempSync(join(tmpdir(), "dsh-waybill-env-"));
  const 队列 = opt.队列 ?? join(根, "queue");
  mkdirSync(队列, { recursive: true });
  const 协调目录 = opt.协调目录 ?? join(根, "coord");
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

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) { fn(); return () => {}; },
    on(名, cb) {
      if (名 === "session/event") 事件处理器.push(cb);
      return () => {};
    },
    sessionController: {
      async resolveAgent() {
        if (opt.解析失败) return { error: "session/not-found" };
        return { agent };
      },
    },
    sessions: {
      async flush() {
        计数.flush += 1;
        if (行为.flush时) await 行为.flush时(发射);
      },
    },
  };

  const 配置 = {
    queueDir: 队列,
    sessionId,
    worktree: opt.worktree,
    expectedBranch: opt.expectedBranch,
    failOnDirtyBaseline: opt.failOnDirtyBaseline,
    pollMs: 3600000,
    taskTimeoutMs: opt.taskTimeoutMs ?? 600000,
    convergeWaitMs: opt.convergeWaitMs ?? 30,
    coordDir: 协调目录,
    instanceId: opt.instanceId ?? ("实例-" + sessionId),
    gitMode: opt.gitMode,
    autoCaptureReply: opt.autoCaptureReply,
  };

  const 控制 = apply(ctx, 配置);

  return { 根, 队列, 协调目录, sessionId, agent, ctx, 计数, 记录, 发射, 控制, 配置 };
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
export function 睡(毫秒) { return new Promise((r) => setTimeout(r, 毫秒)); }

/** 临时把 Date.now 拨快，用来触发超时分支。 */
export async function 拨快时钟(毫秒, 动作) {
  const 原 = Date.now;
  Date.now = () => 原() + 毫秒;
  try { return await 动作(); } finally { Date.now = 原; }
}

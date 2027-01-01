// 历史队列专用；0.8 宿主入口由首次准备、打包声明和面板接口专项验证。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { 建仓库, 写请求, 读状态, 记临时目录, 睡 } from "./helpers.mjs";

const 仓库根 = join(dirname(fileURLToPath(import.meta.url)), "..");

/** 找本机 DSH 运行时依赖：环境变量优先，其次从 node 可执行文件位置推。 */
function 找运行时() {
  const 候选 = [
    process.env.DSH_RUNTIME_NODE_MODULES,
    process.env.DSH_NODE_MODULES,
    join(dirname(process.execPath), "..", "dsh", "node_modules"),
  ].filter(Boolean);
  for (const p of 候选) if (existsSync(join(p, "@deepseek-ai", "cordis"))) return p;
  throw new Error("找不到 DSH 运行时 node_modules（可用 DSH_RUNTIME_NODE_MODULES 指定）");
}

const 运行时 = 找运行时();
const { Context } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "cordis", "lib", "index.js")).href);
const { ToolsService } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "dsh-tools", "lib", "index.js")).href);
const 插件 = await import("./legacy-index.mjs");

function 起根(选项 = {}) {
  const 根 = new Context();
  // 服务提供方是独立插件上下文（不能直接在根上 provide，否则会掩盖 inject 问题）
  根.plugin({
    name: "测试服务提供方",
    apply(ctx) {
      ctx.provide("systemPrompt", { tools() {}, section() {}, getSectionOrder: () => 0 });
      ctx.provide("sessionController", {
        async resolveAgent() { return 选项.agent ? { agent: 选项.agent } : { error: "none" }; },
      });
      ctx.provide("sessions", { async flush() {} });
    },
  });
  if (!选项.无工具服务) 根.plugin(ToolsService);
  return 根;
}

function 配置() {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-cordis-")));
  return { 根目录 };
}
function 实例配置(根目录, 会话, 额外 = {}) {
  return Object.assign({
    queueDir: join(根目录, "queue-" + 会话),
    sessionId: 会话,
    pollMs: 500,                    // 插件里有 Math.max(500, pollMs) 的下限
    taskTimeoutMs: 60000,
    convergeWaitMs: 20,
    coordDir: join(根目录, "coord"),
    adminDir: join(根目录, "admin"),
    instanceId: "cd-" + 会话,
  }, 额外);
}

test("真实 Cordis：默认配置加载 → 绑定会话 legacy/timed 提问被拒，其它会话/工具/审批放行", async () => {
  const 根 = 起根();
  await 睡(30);
  assert.equal(typeof 根.tools?.checkGuards, "function");

  const { 根目录 } = 配置();
  const 纤维 = 根.plugin(插件, 实例配置(根目录, "s-绑定"));
  await 睡(50);

  const 检查 = (名, 会话) => 根.tools.checkGuards({ name: 名, agent: { session: { header: { id: 会话 } } } });
  // legacy 形态
  const 拒1 = 检查("ask_user_question", "s-绑定");
  assert.ok(拒1 && 拒1.reason);
  assert.match(String(拒1.reason), /待确认事项|禁止/);
  // timed 形态（同一工具名 + questions 数组 + timeout）
  const 拒2 = 根.tools.checkGuards({
    name: "ask_user_question", agent: { session: { header: { id: "s-绑定" } } },
    input: { questions: [{ id: "q1", options: [{ label: "A" }] }] }, timeoutMs: 30000,
  });
  assert.ok(拒2 && 拒2.reason);

  assert.equal(检查("ask_user_question", "别的会话"), undefined);   // 未绑定会话放行
  assert.equal(检查("bash", "s-绑定"), undefined);                 // 普通工具放行
  assert.equal(检查("approval", "s-绑定"), undefined);             // 权限审批放行

  纤维.dispose();
  await 睡(30);
});

test("真实 Cordis：插件可以正常投递任务（消息带禁问提示）", async () => {
  const 库 = 建仓库();
  const { 根目录 } = 配置();
  const 收到 = [];
  const 假agent = {
    session: { id: "s-投递", header: { id: "s-投递", cwd: 库.目录 } },
    followup(消息) { 收到.push(消息); },
    steer() {}, cancel() {}, inbox: { remove: () => false },
    whenIdle: () => Promise.resolve(),
  };
  const 根 = 起根({ agent: 假agent });
  await 睡(30);
  const 配置们 = 实例配置(根目录, "s-投递", { worktree: 库.目录 });
  const 纤维 = 根.plugin(插件, 配置们);
  await 睡(50);

  写请求(配置们.queueDir, "C1", "做点事");
  await 睡(1400);                             // 等真实的轮询定时器跑一轮

  assert.equal(收到.length, 1);
  assert.match(String(收到[0].content[0].text), /禁止使用动态提问工具/);
  assert.match(String(收到[0].content[0].text), /待确认事项/);
  const 状态 = 读状态(配置们.queueDir, "C1");
  assert.equal(状态.状态, "执行中");
  assert.equal(状态.阶段, "已投递");

  纤维.dispose();
  await 睡(30);
});

test("真实 Cordis：多实例各自绑定不同会话；卸载一个只解除对应限制，全卸载后全部解除", async () => {
  const 根 = 起根();
  await 睡(30);
  const { 根目录 } = 配置();
  const 甲 = 根.plugin(插件, 实例配置(根目录, "s-甲"));
  const 乙 = 根.plugin(插件, 实例配置(根目录, "s-乙"));
  await 睡(50);

  const 检查 = (会话) => 根.tools.checkGuards({ name: "ask_user_question", agent: { session: { header: { id: 会话 } } } });
  assert.ok(检查("s-甲"));
  assert.ok(检查("s-乙"));
  assert.equal(检查("s-丙"), undefined);

  甲.dispose();
  await 睡(30);
  assert.equal(检查("s-甲"), undefined);
  assert.ok(检查("s-乙"));

  乙.dispose();
  await 睡(30);
  assert.equal(检查("s-乙"), undefined);
});

test("真实 Cordis：disableDynamicQuestions=false → 不注册拦截，提问放行", async () => {
  const 根 = 起根();
  await 睡(30);
  const { 根目录 } = 配置();
  const 纤维 = 根.plugin(插件, 实例配置(根目录, "s-关", { disableDynamicQuestions: false }));
  await 睡(50);
  assert.equal(根.tools.checkGuards({ name: "ask_user_question", agent: { session: { header: { id: "s-关" } } } }), undefined);
  纤维.dispose();
  await 睡(20);
});

test("真实 Cordis：没有 tools 服务时插件不启动，也不会无保护派单", async () => {
  const 库 = 建仓库();
  const { 根目录 } = 配置();
  const 根 = 起根({ 无工具服务: true });
  await 睡(30);
  assert.equal(根.tools, undefined);

  const 配置们 = 实例配置(根目录, "s-无工具", { worktree: 库.目录 });
  const 纤维 = 根.plugin(插件, 配置们);
  await 睡(50);
  mkdirSync(配置们.queueDir, { recursive: true });     // 插件没启动 → 目录也不会被它创建
  写请求(配置们.queueDir, "C2", "做点事");
  await 睡(700);
  assert.equal(读状态(配置们.queueDir, "C2"), null);   // 没启动 → 不写状态、不派单
  纤维.dispose();
});

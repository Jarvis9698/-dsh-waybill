// 面板宿主状态联动（A 批整改 + B 批）：真实消费者实例与只读快照、管理入口。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { 记临时目录, 睡, 建环境 } from "./helpers.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 仓库根 = join(此处, "..");
const 包版本 = JSON.parse(readFileSync(join(仓库根, "package.json"), "utf8")).version;
const 运行时 = (() => {
  for (const p of [process.env.DSH_RUNTIME_NODE_MODULES, process.env.DSH_NODE_MODULES,
    join(dirname(process.execPath), "..", "dsh", "node_modules")].filter(Boolean)) {
    if (existsSync(join(p, "@deepseek-ai", "cordis"))) return p;
  }
  throw new Error("找不到 DSH 运行时 node_modules（可用 DSH_RUNTIME_NODE_MODULES 指定）");
})();
const { Context } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "cordis", "lib", "index.js")).href);
const 面板 = await import("../lib/panel.js");
const 宿主 = await import("../lib/panel-host.js");
const { 取协调器 } = await import("../lib/coordinator.js");
const 插件 = await import("./legacy-index.mjs");

const 所有者 = { principal: { kind: "owner" } };

async function 发请求(handler, opt = {}) {
  const 头 = {};
  let 正文 = "";
  const res = {
    statusCode: 0, headersSent: false,
    setHeader(k, v) { 头[String(k).toLowerCase()] = v; },
    end(t) { 正文 = t === undefined ? "" : String(t); this.headersSent = true; },
  };
  const 返 = handler({ method: "GET", url: opt.url || "/api/waybill/v1/overview", headers: {} }, res, 所有者);
  if (返 && typeof 返.then === "function") await 返;
  let json = null;
  try { json = 正文 ? JSON.parse(正文) : null; } catch { json = null; }
  return { status: res.statusCode, headers: 头, json, raw: 正文 };
}

function 造条目(id, config) {
  return { options: { id, name: "dsh-waybill", config }, disabled: false, fiber: { state: 2 } };
}

function 起联动() {
  const 根 = new Context();
  const 路由们 = new Map();
  const 记录 = { resolveAgent: 0, flush: 0, guard: 0, 标题查询: [], listSessions: 0 };
  const 网服 = {
    register(route) {
      const key = route.kind + " " + route.path;
      if (路由们.has(key)) throw new Error("duplicate route");
      路由们.set(key, route);
      let 已撤 = false;
      return () => { if (已撤) return; 已撤 = true; 路由们.delete(key); };
    },
  };
  const 条目状态 = { 当前: [] };
  const 编辑器 = { entries() { return 条目状态.当前; } };
  const 工具服务 = {
    guards: [],
    guard(fn) {
      记录.guard += 1;
      this.guards.push(fn);
      return () => { const i = this.guards.indexOf(fn); if (i >= 0) this.guards.splice(i, 1); };
    },
  };
  const 标题映射 = { };
  const sessionQuery = {
    async readTitleSnapshots(ids) {
      记录.标题查询.push([...ids]);
      return ids.map((id) => ({ sessionId: id, status: "fulfilled", value: { session: { id }, ...(标题映射[id] ? { title: { title: 标题映射[id] } } : {}) } }));
    },
    listSessions() { 记录.listSessions += 1; throw new Error("不应调用"); },
  };
  const 服务 = 根.plugin({
    name: "联动宿主服务",
    apply(ctx) {
      ctx.provide("sessionController", { resolveAgent() { 记录.resolveAgent += 1; return Promise.resolve({ error: "none" }); } });
      ctx.provide("sessions", { async flush() { 记录.flush += 1; } });
      ctx.provide("tools", 工具服务);
      ctx.provide("webServer", 网服);
      ctx.provide("configEditor", 编辑器);
      ctx.provide("sessionQuery", sessionQuery);
    },
  });
  return { 根, 路由们, 条目状态, 编辑器, 记录, 工具服务, 服务, 标题映射 };
}

async function 起管理(环境) {
  const 纤维 = 环境.根.plugin(插件, { mode: "panel" });
  await 睡(40);
  const 路由 = 环境.路由们.get("prefix /api/waybill/v1");
  assert.ok(路由, "管理入口路由应存在");
  return { 纤维, 路: 路由.handler };
}

function 造配置(根目录, 名, 额外 = {}) {
  return Object.assign({
    queueDir: join(根目录, "queue-" + 名),
    sessionId: "session-" + 名,
    worktree: join(根目录, "wt-" + 名),
    expectedBranch: "main",
    pollMs: 300000,
    taskTimeoutMs: 60000,
    convergeWaitMs: 20,
    coordDir: join(根目录, "coord"),
    adminDir: join(根目录, "admin-" + 名),
    instanceId: "inst-" + 名,
  }, 额外);
}

function 锁与生命周期(coordDir, 队列路径) {
  const 协调 = 取协调器(coordDir);
  const 键 = "consumer:" + 宿主.规范化路径(队列路径);
  const 读 = 协调.读锁(键);
  return { 协调, 键, 读 };
}

async function 停根(根) { try { await 根.fiber?.dispose?.(); } catch { /* ignore */ } }

test("B1 零绑定→已有手工配置：消费实例只读快照驱动状态与标题；查询不触发会话解析与队列扫描", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-link-b1-")));
  const 环境 = 起联动();
  const 管理 = await 起管理(环境);
  assert.equal((await 发请求(管理.路)).json.bindings.length, 0);

  const 配置 = 造配置(根目录, "a");
  const 消费 = 环境.根.plugin(插件, 配置);
  await 睡(70);
  环境.标题映射[配置.sessionId] = "联动标题 A";
  环境.条目状态.当前 = [造条目("waybill-a", 配置)];
  环境.记录.resolveAgent = 0; 环境.记录.flush = 0;

  const 总览 = await 发请求(管理.路);
  assert.equal(总览.status, 200);
  assert.equal(总览.json.pluginVersion, 包版本);
  assert.equal(总览.json.bindingCount, 1);
  assert.equal(总览.json.legacyQueueCount, 1);
  const 行 = 总览.json.bindings[0];
  assert.equal(行.id, "waybill-a");
  assert.equal(行.title, "联动标题 A");
  assert.equal(行.bindingStatus, "legacy-queue");
  assert.equal(行.legacy, true);
  assert.equal(行.externalAgent, null);
  assert.equal(行.callCount, null);
  assert.equal(行.state, "running");
  assert.equal(行.reasonCode, null);
  assert.equal(行.sessionShort, "a");
  assert.equal(行.diagnostic, null);

  const 详情 = await 发请求(管理.路, { url: "/api/waybill/v1/bindings/waybill-a" });
  assert.equal(详情.status, 200);
  const rt = 详情.json.binding.runtime;
  assert.deepEqual(Object.keys(rt).sort(), ["blocked", "consumer", "guard", "lifecycleValid", "qualified", "reasonCode", "stage", "state"].sort());
  assert.equal(rt.state, "running");
  assert.equal(rt.consumer, true);
  assert.equal(rt.qualified, true);
  assert.equal(rt.lifecycleValid, true);
  assert.equal(rt.guard, "available");
  assert.equal(rt.stage, null);
  assert.equal(rt.blocked, null);
  assert.equal(详情.json.binding.title, "联动标题 A");
  const { 读 } = 锁与生命周期(配置.coordDir, 配置.queueDir);
  assert.equal(读.状态, "好");
  const 文本 = JSON.stringify(详情.json);
  assert.ok(!文本.includes(读.值.令牌));
  assert.ok(!文本.includes(读.值.生命周期));
  assert.ok(!文本.includes("consumer:"));
  assert.ok(!文本.includes("故障注入"));
  assert.equal(环境.记录.resolveAgent, 0);
  assert.equal(环境.记录.flush, 0);
  assert.equal(环境.记录.listSessions, 0);
  assert.deepEqual(环境.记录.标题查询[0], [配置.sessionId]);
  await 消费.dispose();
  await 管理.纤维.dispose();
  await 停根(环境.根);
  await 睡(30);
});

test("B2 多实例：两个活跃消费者 + 被动实例 + 仅配置无运行实例", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-link-b2-")));
  const 环境 = 起联动();
  const 配置A = 造配置(根目录, "a");
  const 配置B = 造配置(根目录, "b");
  const 配置P = 造配置(根目录, "p", { queueDir: 配置A.queueDir, sessionId: "session-passive" });
  const 配置M = 造配置(根目录, "manual");
  const 消费A = 环境.根.plugin(插件, 配置A);
  const 消费B = 环境.根.plugin(插件, 配置B);
  await 睡(60);
  const 消费P = 环境.根.plugin(插件, 配置P);
  await 睡(70);
  环境.条目状态.当前 = [
    造条目("waybill-a", 配置A),
    造条目("waybill-b", 配置B),
    造条目("waybill-p", 配置P),
    造条目("waybill-m", 配置M),
  ];
  const 管理 = await 起管理(环境);
  const r = await 发请求(管理.路);
  assert.equal(r.status, 200);
  const 表 = Object.fromEntries(r.json.bindings.map((x) => [x.id, x]));
  assert.equal(表["waybill-a"].state, "running");
  assert.equal(表["waybill-b"].state, "running");
  assert.equal(表["waybill-p"].state, "passive");
  assert.equal(表["waybill-p"].reasonCode, "passive");
  assert.equal(表["waybill-p"].diagnostic.needsAttention, false);
  assert.equal(表["waybill-m"].state, "waiting-load");
  assert.equal(表["waybill-m"].reasonCode, "waiting-runtime");
  const 详情P = await 发请求(管理.路, { url: "/api/waybill/v1/bindings/waybill-p" });
  assert.equal(详情P.json.binding.runtime.consumer, false);
  assert.equal(详情P.json.binding.runtime.qualified, false);
  assert.equal(详情P.json.binding.runtime.lifecycleValid, true);
  for (const 纤 of [消费A, 消费B, 消费P, 管理.纤维]) await 纤.dispose();
  await 停根(环境.根);
  await 睡(30);
});

test("B3 消费者丢锁：状态未知 consumer-lock-lost（不是凭 PID/apply 成功）", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-link-b3-")));
  const 环境 = 起联动();
  const 配置 = 造配置(根目录, "lost");
  const 消费 = 环境.根.plugin(插件, 配置);
  await 睡(70);
  环境.条目状态.当前 = [造条目("waybill-lost", 配置)];
  const 管理 = await 起管理(环境);
  assert.equal((await 发请求(管理.路)).json.bindings[0].state, "running");
  const { 协调, 键, 读 } = 锁与生命周期(配置.coordDir, 配置.queueDir);
  assert.equal(读.状态, "好");
  assert.equal(协调.释放锁(键, 读.值.令牌), true);
  const 之后 = (await 发请求(管理.路)).json.bindings[0];
  assert.equal(之后.state, "unknown");
  assert.equal(之后.reasonCode, "consumer-lock-lost");
  assert.equal(之后.diagnostic.needsAttention, true);
  const 详情 = await 发请求(管理.路, { url: "/api/waybill/v1/bindings/waybill-lost" });
  assert.equal(详情.json.binding.runtime.consumer, true);
  assert.equal(详情.json.binding.runtime.qualified, false);
  assert.equal(详情.json.binding.runtime.lifecycleValid, true);
  await 消费.dispose();
  await 管理.纤维.dispose();
  await 停根(环境.根);
  await 睡(30);
});

test("B4 生命周期失效：状态未知 lifecycle-invalid", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-link-b4-")));
  const 环境 = 起联动();
  const 配置 = 造配置(根目录, "dead");
  const 消费 = 环境.根.plugin(插件, 配置);
  await 睡(70);
  环境.条目状态.当前 = [造条目("waybill-dead", 配置)];
  const 管理 = await 起管理(环境);
  assert.equal((await 发请求(管理.路)).json.bindings[0].state, "running");
  const { 协调, 读 } = 锁与生命周期(配置.coordDir, 配置.queueDir);
  assert.equal(读.状态, "好");
  协调.注销生命周期(读.值.生命周期);
  const 之后 = (await 发请求(管理.路)).json.bindings[0];
  assert.equal(之后.state, "unknown");
  assert.equal(之后.reasonCode, "lifecycle-invalid");
  const 详情 = await 发请求(管理.路, { url: "/api/waybill/v1/bindings/waybill-dead" });
  assert.equal(详情.json.binding.runtime.lifecycleValid, false);
  await 消费.dispose();
  await 管理.纤维.dispose();
  await 停根(环境.根);
  await 睡(30);
});

test("B5 提问保护不可用：状态未知 guard-unavailable（实例已拒绝派单）", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-link-b5-")));
  const 根 = new Context();
  const 路由们 = new Map();
  const 网服 = {
    register(route) {
      const key = route.kind + " " + route.path;
      if (路由们.has(key)) throw new Error("duplicate route");
      路由们.set(key, route);
      return () => 路由们.delete(key);
    },
  };
  const 配置 = 造配置(根目录, "guard");
  const 条目状态 = { 当前: [造条目("waybill-guard", 配置)] };
  const 服务 = 根.plugin({
    name: "无 guard 宿主",
    apply(ctx) {
      ctx.provide("sessionController", { resolveAgent() { return Promise.resolve({ error: "none" }); } });
      ctx.provide("sessions", { async flush() {} });
      ctx.provide("tools", {});
      ctx.provide("webServer", 网服);
      ctx.provide("configEditor", { entries() { return 条目状态.当前; } });
    },
  });
  await 睡(20);
  const 消费 = 根.plugin(插件, 配置);
  await 睡(70);
  const 管理 = await 起管理({ 根, 路由们 });
  const 行 = (await 发请求(路由们.get("prefix /api/waybill/v1").handler)).json.bindings[0];
  assert.equal(行.state, "unknown");
  assert.equal(行.reasonCode, "guard-unavailable");
  const 详情 = await 发请求(路由们.get("prefix /api/waybill/v1").handler, { url: "/api/waybill/v1/bindings/waybill-guard" });
  assert.equal(详情.json.binding.runtime.guard, "unavailable");
  assert.equal(详情.json.binding.runtime.qualified, true);
  for (const 纤 of [消费, 管理.纤维]) await 纤.dispose();
  await 停根(根);
  await 睡(30);
});

test("B6 卸载最后一个消费者：管理入口仍在；零绑定/运行快照消失状态正确；管理入口卸载后路由注销", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-link-b6-")));
  const 环境 = 起联动();
  const 配置 = 造配置(根目录, "last");
  const 消费 = 环境.根.plugin(插件, 配置);
  await 睡(70);
  环境.条目状态.当前 = [造条目("waybill-last", 配置)];
  const 管理 = await 起管理(环境);
  assert.equal((await 发请求(管理.路)).json.bindings[0].state, "running");
  await 消费.dispose();
  await 睡(60);
  assert.ok(环境.路由们.has("prefix /api/waybill/v1"), "卸载消费者不得影响管理入口");
  const 后 = (await 发请求(管理.路)).json.bindings[0];
  assert.equal(后.state, "waiting-load");
  assert.equal(后.reasonCode, "waiting-runtime");
  const 详情 = await 发请求(管理.路, { url: "/api/waybill/v1/bindings/waybill-last" });
  assert.equal(详情.json.binding.runtime, null);
  环境.条目状态.当前 = [];
  const 零 = await 发请求(管理.路);
  assert.equal(零.status, 200);
  assert.equal(零.json.bindingCount, 0);
  await 管理.纤维.dispose();
  await 睡(20);
  assert.equal(环境.路由们.has("prefix /api/waybill/v1"), false);
  await 停根(环境.根);
  await 睡(30);
});

test("B7 配置修改（工作树/分支/动态提问）而运行实例仍旧配置：waiting-restart / config-mismatch", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-link-b7-")));
  const 环境 = 起联动();
  const 配置 = 造配置(根目录, "mismatch", { disableDynamicQuestions: true });
  const 消费 = 环境.根.plugin(插件, 配置);
  await 睡(70);
  环境.条目状态.当前 = [造条目("waybill-mismatch", Object.assign({}, 配置, {
    worktree: join(根目录, "new-wt"), expectedBranch: "new-branch", disableDynamicQuestions: false,
  }))];
  const 管理 = await 起管理(环境);
  const 行 = (await 发请求(管理.路)).json.bindings[0];
  assert.equal(行.state, "waiting-restart");
  assert.equal(行.reasonCode, "config-mismatch");
  assert.equal(行.diagnostic.needsAttention, true);
  const 详情 = await 发请求(管理.路, { url: "/api/waybill/v1/bindings/waybill-mismatch" });
  const rt = 详情.json.binding.runtime;
  assert.ok(rt);
  assert.equal(rt.qualified, true);
  assert.equal(rt.state, "waiting-restart");
  assert.equal(详情.json.binding.dynamicQuestions, "allowed");
  await 消费.dispose();
  await 管理.纤维.dispose();
  await 停根(环境.根);
  await 睡(30);
});

test("B8 消费者停机后快照注销（状态回到等待加载）", async () => {
  const 环境 = 建环境({ sessionId: "s-stop" });
  const 条目 = 造条目("waybill-stop", 环境.配置);
  环境.ctx.configEditor = { entries() { return [条目]; } };
  const 路 = 面板.建面板处理器({ ctx: 环境.ctx, 包名: "dsh-waybill", 版本: 包版本 });
  const 前 = await 发请求(路);
  assert.equal(前.status, 200);
  assert.equal(前.json.bindings[0].state, "running");
  assert.ok(环境.控制);
  环境.控制.停机();
  const 后 = await 发请求(路);
  assert.equal(后.json.bindings[0].state, "waiting-load");
  assert.equal(后.json.bindings[0].reasonCode, "waiting-runtime");
  const 详情 = await 发请求(路, { url: "/api/waybill/v1/bindings/waybill-stop" });
  assert.equal(详情.json.binding.runtime, null);
  环境.卸载();
  await 睡(20);
});

test("B9 真实消费者 P1-1：同队列同 sessionId 两实例（不同 instanceId）→ 运行/被动分别显示", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-link-b9-")));
  const 环境 = 起联动();
  const 共同 = { queueDir: join(根目录, "shared-q"), sessionId: "session-shared" };
  const 配置A = 造配置(根目录, "sa", { ...共同, instanceId: "inst-sa" });
  const 配置B = 造配置(根目录, "sb", { ...共同, instanceId: "inst-sb" });
  const 消费A = 环境.根.plugin(插件, 配置A);
  await 睡(60);
  const 消费B = 环境.根.plugin(插件, 配置B);
  await 睡(70);
  环境.条目状态.当前 = [造条目("bind-sa", 配置A), 造条目("bind-sb", 配置B)];
  const 管理 = await 起管理(环境);
  const 总 = await 发请求(管理.路);
  const 表 = Object.fromEntries(总.json.bindings.map((x) => [x.id, x]));
  assert.equal(表["bind-sa"].state, "running");
  assert.equal(表["bind-sb"].state, "passive", "同队列同会话的第二实例不得显示为 running");
  assert.equal(表["bind-sb"].reasonCode, "passive");
  for (const 纤 of [消费A, 消费B, 管理.纤维]) await 纤.dispose();
  await 停根(环境.根);
  await 睡(30);
});

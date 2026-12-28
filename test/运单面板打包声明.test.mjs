// A 批：包声明 / bundle patch / 客户端包注册格式 的隔离校验（真实 Cordis + DSH YAML 解析器 + vm 沙箱）。
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { 记临时目录, 睡 } from "./helpers.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 仓库根 = join(此处, "..");
const 运行时 = (() => {
  for (const p of [process.env.DSH_RUNTIME_NODE_MODULES, process.env.DSH_NODE_MODULES,
    join(dirname(process.execPath), "..", "dsh", "node_modules")].filter(Boolean)) {
    if (existsSync(join(p, "@deepseek-ai", "cordis"))) return p;
  }
  throw new Error("找不到 DSH 运行时 node_modules（可用 DSH_RUNTIME_NODE_MODULES 指定）");
})();
const { Context } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "cordis", "lib", "index.js")).href);
const { parseEntryYaml } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "cordis-plugin-include", "lib", "index.js")).href);
const 插件 = await import("../lib/index.js");

const 所有者 = { principal: { kind: "owner" } };

test("D1 package.json 客户端声明、exports、files 与本地信息排查", () => {
  const pj = JSON.parse(readFileSync(join(仓库根, "package.json"), "utf8"));
  const 客导出 = pj.exports["./client"];
  const 客路径 = typeof 客导出 === "string" ? 客导出 : 客导出 && 客导出.default;
  assert.equal(客路径, "./lib/client.js");
  assert.equal(pj.exports["."].default, "./lib/index.js");
  assert.equal(pj.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(pj.dsh.client.platform, "web");
  assert.ok(Array.isArray(pj.dsh.client.inject));
  assert.ok(pj.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-settings"));
  assert.ok(pj.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-slots"));
  assert.ok(pj.files.includes("lib"));
  assert.ok(existsSync(join(仓库根, "lib", "client.js")));
  // 新增产品文件不得夹带本机用户目录、真实会话标识等本机信息（用模式而非本机字面量检查）
  const 禁则 = [
    { 名: "Windows 用户目录路径", 式: /[A-Za-z]:[\\/]Users[\\/]/i },
    { 名: "桌面绝对路径", 式: /[A-Za-z]:[\\/]Desktop[\\/]/i },
    { 名: "真实会话 UUID", 式: /session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i },
  ];
  for (const 相对 of ["lib/client-identity.js", "lib/identity-host.js", "lib/identity-panel.js", "lib/public-invitations.js", "lib/service-identity.js", "lib/client.js", "lib/panel.js", "lib/panel-access.js", "lib/panel-admission.js", "lib/panel-approval.js", "lib/panel-delivery.js", "lib/panel-dialog.js", "lib/panel-host.js", "lib/panel-invitations.js", "lib/panel-reservations.js", "lib/panel-setup.js", "lib/panel-targets.js", "cordis.patch.yml", "package.json"]) {
    const 文本 = readFileSync(join(仓库根, 相对), "utf8");
    for (const 项 of 禁则) assert.ok(!项.式.test(文本), 相对 + " 含本机信息模式：" + 项.名);
  }
});

test("D2 bundle patch 解析：唯一管理条目、严格管理模式、无消费者字段", () => {
  const 文本 = readFileSync(join(仓库根, "cordis.patch.yml"), "utf8");
  const 文档 = parseEntryYaml(文本);
  assert.ok(Array.isArray(文档));
  const 插入们 = [];
  for (const 补丁 of 文档) {
    if (!补丁 || typeof 补丁 !== "object") continue;
    if (Array.isArray(补丁.insert)) 插入们.push(...补丁.insert);
  }
  assert.equal(插入们.length, 1);
  const 行 = 插入们[0];
  assert.equal(行.id, "waybill-panel");
  assert.equal(行.name, "dsh-waybill");
  assert.deepEqual(行.config, { mode: "panel" });
  assert.equal(行.disabled, undefined);
  for (const 消费者键 of ["queueDir", "sessionId", "worktree", "expectedBranch", "pollMs", "coordDir", "adminDir", "instanceId"]) {
    assert.ok(!(消费者键 in 行.config), "bundle 管理配置不得含消费者字段：" + 消费者键);
  }
});

test("D3 从 bundle patch 解析结果启动真实 Cordis：零绑定可服务、卸载注销", async () => {
  const 文档 = parseEntryYaml(readFileSync(join(仓库根, "cordis.patch.yml"), "utf8"));
  const 行 = 文档[0].insert[0];
  const 根 = new Context();
  const 路由们 = new Map();
  const 网服 = {
    register(route) {
      const key = route.kind + " " + route.path;
      if (路由们.has(key)) throw new Error("duplicate");
      路由们.set(key, route);
      return () => 路由们.delete(key);
    },
  };
  const 服务 = 根.plugin({
    name: "打包验证宿主",
    apply(ctx) {
      ctx.provide("sessionController", { resolveAgent() { throw new Error("不应调用"); } });
      ctx.provide("sessions", { flush() { throw new Error("不应调用"); } });
      ctx.provide("tools", { guard() { throw new Error("管理入口不得注册拦截"); } });
      ctx.provide("webServer", 网服);
      ctx.provide("configEditor", { entries() { return []; } });
    },
  });
  await 睡(20);
  const 纤维 = 根.plugin(插件, 行.config);
  await 睡(40);
  const 路由 = 路由们.get("prefix /api/waybill/v1");
  assert.ok(路由);
  assert.equal(路由.auth, "required");
  const 头 = {}; let 正文 = "";
  const res = { statusCode: 0, headersSent: false, setHeader(k, v) { 头[String(k).toLowerCase()] = v; }, end(t) { 正文 = String(t ?? ""); this.headersSent = true; } };
  await 路由.handler({ method: "GET", url: "/api/waybill/v1/overview", headers: {} }, res, 所有者);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(正文).bindingCount, 0);
  await 纤维.dispose();
  await 睡(20);
  assert.equal(路由们.has("prefix /api/waybill/v1"), false);
  await 根.fiber.dispose();
  await 睡(20);
});

test("D4 客户端包注册格式：vm 执行 __ModuleLoader__.load，factory 导出 apply/inject 并注册设置分区", () => {
  const 源 = readFileSync(join(仓库根, "lib", "client.js"), "utf8");
  assert.ok(!/^\s*import\s/m.test(源), "客户端包应为可加载脚本，不应含顶层 import");
  assert.ok(!/\brequire\(\s*["']node:/.test(源), "客户端不得引用 node 内建模块");
  const 注册们 = [];
  const 沙箱 = {
    window: { __ModuleLoader__: { load(reg) { 注册们.push(reg); } } },
    console,
  };
  沙箱.globalThis = 沙箱;
  vm.runInNewContext(源, 沙箱, { filename: "lib/client.js" });
  assert.equal(注册们.length, 1);
  const 注册 = 注册们[0];
  assert.equal(注册.id, "dsh-waybill");
  assert.equal(typeof 注册.factory, "function");
  // 执行 factory：仅需最小 React 桩（组件函数不在此调用 hooks）
  const React桩 = { createElement() { return null; }, useState() {}, useEffect() {}, useRef() {} };
  const 模块 = 注册.factory((name) => {
    if (name === "react") return React桩;
    throw new Error("unexpected require: " + name);
  });
  assert.equal(typeof 模块.apply, "function");
  assert.deepEqual(Array.from(模块.inject), ["slots"]);
  const 注册调用 = [];
  const ctx = { slots: { inject(name, cb) { 注册调用.push(["inject", name]); return cb(); }, register(options, Component) { 注册调用.push(["register", options, Component]); return () => {}; } } };
  模块.apply(ctx);
  assert.deepEqual(注册调用[0], ["inject", "settings.section"]);
  const 注册项 = 注册调用[1];
  assert.equal(注册项[1].name, "settings.section");
  assert.equal(注册项[1].id, "waybill");
  assert.equal(注册项[1].order, 35);
  assert.equal(注册项[1].label(), "Waybill 运单");
  assert.equal(typeof 注册项[2], "function");
  // 缺 slots 服务时不抛错（明确降级）
  assert.doesNotThrow(() => 模块.apply({}));
});

test("D5 真实宿主客户端发现服务：ClientModuleRegistry 从包声明发现 dsh-waybill 并提供客户端 bundle", async () => {
  const { ClientModuleRegistry } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "dsh-client-modules", "lib", "index.js")).href);
  const 根 = new Context();
  const baseUrl = pathToFileURL(join(仓库根, "package.json")).href;
  const 清单路径 = pathToFileURL(join(仓库根, "package.json")).href;
  let 条目 = null;
  const loader = {
    entries: () => (条目 ? [条目] : []),
    internal: { version: "v2", resolveSync: () => ({ url: 清单路径 }) },
  };
  const 服 = 根.plugin({ name: "测试 loader", apply(ctx) { ctx.provide("loader", loader); } });
  await 睡(20);
  const 纤维 = 根.plugin({ name: "dsh-waybill", apply() {} });
  await 睡(20);
  条目 = {
    options: { id: "waybill-panel", name: "dsh-waybill" },
    disabled: false,
    fiber: 纤维,
    parent: { tree: { ctx: { baseUrl } } },
  };
  try { 纤维.ctx.fiber.entry = 条目; } catch { /* ignore */ }
  const 发现纤维 = 根.plugin(ClientModuleRegistry);
  await 睡(80);
  assert.equal(发现纤维.state, 2, "真实 ClientModuleRegistry 应正常激活：" + String(发现纤维._error || ""));
  const 注册表 = 根.get("clientModules");
  assert.ok(注册表);
  const 图 = 注册表.graph();
  const 行 = 图.entries.find((e) => e.id === "dsh-waybill");
  assert.ok(行, "启动图应包含 dsh-waybill 客户端行：" + JSON.stringify(图.entries));
  assert.equal(行.immediately, undefined);
  assert.ok(Array.isArray(行.external) ? 行.external.every((x) => typeof x === "string") : true);
  const 客户端路径 = 注册表.clientPath("dsh-waybill");
  assert.equal(客户端路径, join(仓库根, "lib", "client.js"));
  // 通过真实 bundle 资源接口取回客户端 bundle（隔离在内存请求）
  const 响应 = await 注册表.fetchBundle(new Request("http://local/" + 行.url.replace(/^\/+/, "")));
  assert.equal(响应.status, 200);
  assert.match(String(响应.headers.get("content-type")), /javascript/);
  const 文本 = await 响应.text();
  assert.ok(文本.includes("__ModuleLoader__.load"), "bundle 应包含客户端注册包装");
  assert.ok(文本.includes("dsh-waybill"), "bundle 应声明包 id");
  // 入口禁用后图应移除（真实增量协调）
  条目.disabled = true;
  纤维.ctx.fiber.entry = 条目;
  try { 纤维.ctx.emit?.("internal/plugin", 纤维.ctx.fiber); } catch { /* ignore */ }
  根.emit?.("internal/plugin", 纤维.ctx.fiber);
  await 睡(80);
  const 图2 = 注册表.graph();
  assert.equal(图2.entries.some((e) => e.id === "dsh-waybill"), false, "条目禁用后应从发现图移除");
  await 发现纤维.dispose();
  await 纤维.dispose();
  await 服.dispose();
  await 根.fiber.dispose();
  await 睡(30);
});

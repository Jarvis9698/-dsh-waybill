// 面板宿主侧回归（A 批整改 + B 批旧版兼容视图）。
// 使用真实 Cordis；webServer/configEditor 在多数用例为受控测试替身，P10/P12 使用真实宿主模块。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { request as 发起HTTP } from "node:http";
import { 记临时目录, 睡 } from "./helpers.mjs";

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
const { WebServer } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "dsh-host-webserver", "lib", "index.js")).href);
const 连接模块 = await import(pathToFileURL(join(运行时, "@deepseek-ai", "dsh-client-connection", "lib", "index.js")).href);
const { Loader: 真实Loader } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "cordis-plugin-loader", "lib", "index.js")).href);
const { ConfigEditor: 真实ConfigEditor } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "dsh-config-editor", "lib", "index.js")).href);
const 面板 = await import("../lib/panel.js");
const 宿主 = await import("../lib/panel-host.js");
const { 创建调用授权域 } = await import("../lib/panel-access.js");
const 面板宿主 = 宿主;
const 插件 = await import("../lib/index.js");

const 所有者 = { principal: { kind: "owner" } };
const 非所有者 = { principal: { kind: "member" } };

function 造假服务(entries = [], 选项 = {}) {
  const 路由们 = new Map();
  const 记录 = { 注册: [], 注销: [], guard调用: 0, resolveAgent调用: 0, flush调用: 0, listSessions调用: 0, 标题查询: [] };
  const 网服 = {
    路由们,
    register(route) {
      const key = route.kind + " " + route.path;
      if (路由们.has(key)) throw new Error("duplicate route");
      路由们.set(key, route);
      记录.注册.push(route);
      let 已撤 = false;
      return () => {
        if (已撤) return;
        已撤 = true;
        路由们.delete(key);
        记录.注销.push(route);
      };
    },
    ...(选项.网服额外 || {}),
  };
  const 条目 = { 当前: entries };
  const 编辑器 = 选项.无编辑器 ? null : {
    entries() {
      if (选项.条目抛错) throw new Error("entries boom secret-detail");
      return 条目.当前;
    },
  };
  const 会话标题 = 选项.会话标题 || null;
  const sessionQuery = 选项.无标题服务 ? null : (选项.会话查询 || {
    async readTitleSnapshots(ids) {
      记录.标题查询.push([...ids]);
      if (选项.标题抛错) throw new Error("title boom secret");
      return ids.map((id) => {
        if (会话标题 && typeof 会话标题 === "function") {
          const v = 会话标题(id);
          if (v && v.rejected) return { sessionId: id, status: "rejected", reason: new Error("secret") };
          if (v && typeof v === "object") return { sessionId: id, status: "fulfilled", value: { session: { id }, title: v.title ? { title: v.title } : undefined } };
          if (typeof v === "string") return { sessionId: id, status: "fulfilled", value: { session: { id }, title: { title: v } } };
        }
        return { sessionId: id, status: "fulfilled", value: { session: { id } } };
      });
    },
    listSessions() { 记录.listSessions调用 += 1; throw new Error("不应调用 listSessions"); },
  });
  return { 网服, 编辑器, 条目, 记录, sessionQuery };
}

function 起根(选项 = {}) {
  const 根 = new Context();
  const 假 = 造假服务(选项.entries || [], 选项);
  const 编辑器 = 假.编辑器;
  const 网服 = 选项.无Web ? null : (选项.网服 || 假.网服);
  const 工具服务 = 选项.工具服务 !== undefined ? 选项.工具服务 : {
    guards: [],
    guard(fn) { 假.记录.guard调用 += 1; this.guards.push(fn); return () => { this.guards = this.guards.filter((x) => x !== fn); }; },
  };
  const 服务纤维 = 根.plugin({
    name: "测试宿主服务",
    apply(ctx) {
      ctx.provide("sessionController", { resolveAgent() { 假.记录.resolveAgent调用 += 1; throw new Error("不应调用"); } });
      ctx.provide("sessions", { flush() { 假.记录.flush调用 += 1; throw new Error("不应调用"); } });
      ctx.provide("tools", 工具服务);
      if (网服) ctx.provide("webServer", 网服);
      if (编辑器) ctx.provide("configEditor", 编辑器);
      if (假.sessionQuery) ctx.provide("sessionQuery", 假.sessionQuery);
    },
  });
  return { 根, ...假, 工具服务, 服务纤维 };
}

async function 发请求(handler, opt = {}) {
  const 头 = {};
  let 正文 = "";
  const res = {
    statusCode: 0, headersSent: false,
    setHeader(k, v) { 头[String(k).toLowerCase()] = v; },
    end(t) { 正文 = t === undefined ? "" : String(t); this.headersSent = true; },
  };
  const peer = Object.prototype.hasOwnProperty.call(opt, "peer") ? opt.peer : 所有者;
  const 返 = handler({ method: opt.method || "GET", url: opt.url || "/api/waybill/v1/overview", headers: opt.headers || {} }, res, peer);
  if (返 && typeof 返.then === "function") await 返;
  let json = null;
  try { json = 正文 ? JSON.parse(正文) : null; } catch { json = null; }
  return { status: res.statusCode, headers: 头, raw: 正文, json };
}

function 造条目(id, config, 额外 = {}) {
  return {
    options: { id, name: 额外.name || "dsh-waybill", config },
    disabled: 额外.disabled === true,
    ...(额外.fiber === null ? {} : { fiber: { state: 额外.fiberState === undefined ? 2 : 额外.fiberState } }),
  };
}

function 基础配置(覆盖 = {}) {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-")));
  return Object.assign({
    queueDir: join(根目录, "queue"),
    sessionId: "session-" + Math.random().toString(16).slice(2, 10) + "-12345678",
    worktree: join(根目录, "worktree"),
    expectedBranch: "main",
    pollMs: 3000,
  }, 覆盖);
}

function 基础绑定(id, 覆盖 = {}) {
  return 造条目(id, 基础配置(覆盖));
}

async function 停根(根) { try { await 根.fiber?.dispose?.(); } catch { /* ignore */ } }

async function 取路由(环境) {
  const 纤维 = 环境.根.plugin(插件, { mode: "panel" });
  await 睡(35);
  const 路由 = 环境.网服?.路由们?.get("prefix /api/waybill/v1");
  return { 纤维, 路由, 路: 路由?.handler };
}

// ── 1. 只读接口投影、标题与身份 ─────────────────────────────────

test("P1 总览：零绑定、多实例、旧版队列标记、字段白名单、标题服务与回退", async () => {
  // 零绑定
  {
    const 零 = 起根({ entries: [造条目("waybill-panel", { mode: "panel" })] });
    await 睡(20);
    const 管理 = await 取路由(零);
    assert.ok(管理.路由, "管理入口应注册 prefix 路由");
    assert.equal(管理.路由.auth, "required");
    const r = await 发请求(管理.路);
    assert.equal(r.status, 200);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.match(String(r.headers["content-type"]), /application\/json/);
    assert.equal(r.json.apiVersion, 1);
    assert.equal(r.json.pluginVersion, 包版本);
    assert.equal(r.json.readOnly, true);
    assert.equal(r.json.bindingCount, 0);
    assert.equal(r.json.legacyQueueCount, 0);
    assert.deepEqual(r.json.bindings, []);
    assert.equal(r.json.capabilities.addBinding, false);
    assert.equal(r.json.capabilities.projectScope, false);
    assert.equal(r.json.capabilities.targetSelection, false);
    assert.equal(r.json.capabilities.invitationCodes, false);
    assert.equal(r.json.capabilities.applicationReview, false);
    assert.equal(r.json.capabilities.applicationApproval, false);
    assert.equal(r.json.capabilities.handshake, false);
    await 管理.纤维.dispose();
    await 停根(零.根);
    await 睡(20);
  }
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-p1-")));
  const 甲配置 = { queueDir: join(根目录, "qa"), sessionId: "session-aaaa1111-0000", worktree: join(根目录, "wt-a"), expectedBranch: "feature/x", secretToken: "TOKEN-LEAK-1", displayName: "不应作为身份" };
  const 乙配置 = { queueDir: join(根目录, "qb"), sessionId: "session-bbbb2222-0000", worktree: join(根目录, "wt-b"), expectedBranch: "main" };
  const 标题映射 = { "session-aaaa1111-0000": "运单插件开发", "session-bbbb2222-0000": "甲对话" };
  const 条目们 = [
    造条目("waybill-b", 乙配置),
    造条目("waybill-a", 甲配置),
    造条目("waybill-panel", { mode: "panel" }),
    造条目("other-plugin", { queueDir: "/x", sessionId: "session-x" }, { name: "other-pkg" }),
    造条目("bad-missing-session", { queueDir: "/x" }),
  ];
  const 环 = 起根({ entries: 条目们, 会话标题: (id) => 标题映射[id] || null });
  await 睡(20);
  const 管理 = await 取路由(环);
  const r = await 发请求(管理.路);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.bindings.map((x) => x.id), ["waybill-a", "waybill-b"]);
  assert.equal(r.json.bindingCount, 2);
  assert.equal(r.json.legacyQueueCount, 2);
  const 甲行 = r.json.bindings.find((x) => x.id === "waybill-a");
  assert.deepEqual(Object.keys(甲行).sort(), ["addressable", "bindingStatus", "branch", "callCount", "diagnostic", "externalAgent", "id", "issue", "legacy", "reasonCode", "revision", "sessionShort", "state", "title", "worktreeShort"]);
  assert.equal(甲行.addressable, true);
  assert.equal(甲行.issue, null);
  assert.equal(甲行.bindingStatus, "legacy-queue");
  assert.equal(甲行.legacy, true);
  assert.equal(甲行.title, "运单插件开发");
  assert.equal(甲行.sessionShort, "aaaa1111");
  assert.equal(甲行.worktreeShort, "wt-a");
  assert.equal(甲行.branch, "feature/x");
  assert.equal(甲行.externalAgent, null, "旧版队列不得猜测调用方身份");
  assert.equal(甲行.callCount, null, "旧版队列不得伪造调用次数");
  assert.equal(甲行.state, "waiting-load");
  assert.equal(甲行.reasonCode, "waiting-runtime");
  assert.equal(甲行.diagnostic.code, "waiting-runtime");
  assert.equal(甲行.diagnostic.needsAttention, true);
  assert.match(甲行.revision, /^[0-9a-f]{16}$/);
  const 乙行 = r.json.bindings.find((x) => x.id === "waybill-b");
  assert.equal(乙行.title, "甲对话");
  const 文本 = JSON.stringify(r.json);
  assert.ok(!文本.includes("TOKEN-LEAK-1"));
  assert.ok(!文本.includes("secretToken"));
  assert.ok(!文本.includes("displayName"));
  assert.ok(!文本.includes("不应作为身份"));
  assert.ok(!文本.includes("other-pkg"));
  assert.deepEqual(环.记录.标题查询[0].sort(), ["session-aaaa1111-0000", "session-bbbb2222-0000"]);
  assert.equal(环.记录.listSessions调用, 0, "不得调用 listSessions 做全量扫描");
  assert.equal(环.记录.resolveAgent调用, 0, "不得调用 resolveAgent 激活会话");
  assert.equal(环.记录.guard调用, 0);

  // 标题变化后刷新应更新；无标题/拒绝回退短标识
  标题映射["session-aaaa1111-0000"] = "运单插件开发（已改名）";
  delete 标题映射["session-bbbb2222-0000"];
  const r2 = await 发请求(管理.路);
  assert.equal(r2.json.bindings.find((x) => x.id === "waybill-a").title, "运单插件开发（已改名）");
  assert.equal(r2.json.bindings.find((x) => x.id === "waybill-b").title, null);
  await 管理.纤维.dispose();
  await 停根(环.根);
  await 睡(20);
});

test("P2 详情：原始字段不截断、白名单配置、未知字段不回传、错误码", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-detail-")));
  const 长目录 = "E:/" + "x".repeat(1400);
  const 长工作树 = "E:/" + "w".repeat(1300);
  const 长分支 = "  feature/" + "b".repeat(1200) + "  ";
  const 条目 = 造条目("waybill-detail", {
    queueDir: "  " + 长目录 + "  ",
    sessionId: "session-detail-abcdef12",
    worktree: " " + 长工作树 + " ",
    expectedBranch: 长分支,
    pollMs: 0,
    autoCaptureReply: false,
    convergeWaitMs: 0,
    failOnDirtyBaseline: true,
    maxPatchBytes: 123456,
    unknownField: "UNKNOWN-LEAK",
    apiToken: "TOKEN-LEAK-2",
    coordDir: join(根目录, "coord"),
    adminDir: join(根目录, "admin"),
    instanceId: "inst-1",
    displayName: "旧显示名",
    故障注入: "secret",
  });
  const 环 = 起根({ entries: [条目], 会话标题: () => "详情对话" });
  await 睡(20);
  const 管理 = await 取路由(环);
  const r = await 发请求(管理.路, { url: "/api/waybill/v1/bindings/waybill-detail" });
  assert.equal(r.status, 200);
  const b = r.json.binding;
  assert.deepEqual(Object.keys(b).sort(), ["addressable", "bindingStatus", "callCount", "config", "configSource", "diagnostic", "dynamicQuestions", "expectedBranch", "externalAgent", "id", "issue", "legacy", "queueDir", "reasonCode", "revision", "runtime", "sessionId", "sessionShort", "state", "title", "worktree", "worktreeShort"]);
  assert.equal(b.id, "waybill-detail");
  assert.equal(b.title, "详情对话");
  assert.equal(b.sessionId, "session-detail-abcdef12");
  assert.equal(b.sessionShort, "detail-a");
  assert.equal(b.queueDir, "  " + 长目录 + "  ", "队列路径必须原样返回，不得 trim/截断");
  assert.equal(b.worktree, 长工作树, "工作树按消费者有效值 trim，不得截断");
  assert.equal(b.expectedBranch, "feature/" + "b".repeat(1200), "分支按消费者有效值 trim，不得截断");
  assert.equal(b.config.pollMs, 500);
  assert.equal(b.config.autoCaptureReply, false);
  assert.equal(b.config.convergeWaitMs, 0);
  assert.equal(b.config.queueWarnDepth, 5);
  assert.equal(b.config.taskTimeoutMs, 1200000);
  assert.equal(b.config.gitMode, "required");
  assert.equal(b.config.disableDynamicQuestions, true);
  assert.equal(b.config.maxPatchBytes, 123456);
  assert.equal(b.config.failOnDirtyBaseline, true);
  assert.equal(b.dynamicQuestions, "restricted");
  assert.equal(b.configSource, "legacy-loader-entry");
  assert.equal(b.runtime, null);
  assert.equal(b.diagnostic.code, "waiting-runtime");
  const 文本 = JSON.stringify(r.json);
  for (const 禁 of ["UNKNOWN-LEAK", "TOKEN-LEAK-2", "unknownField", "apiToken", "旧显示名", "故障注入"]) {
    assert.ok(!文本.includes(禁), "响应泄漏了 " + 禁);
  }
  assert.equal((await 发请求(管理.路, { url: "/api/waybill/v1/bindings/not-exist" })).status, 404);
  assert.equal((await 发请求(管理.路, { url: "/api/waybill/v1/bindings/not-exist" })).json.error.code, "binding_not_found");
  for (const 坏 of ["bad%ZZ", "x".repeat(1025), "a%00b"]) {
    const q = await 发请求(管理.路, { url: "/api/waybill/v1/bindings/" + 坏 });
    assert.equal(q.status, 400, 坏.slice(0, 20));
    assert.equal(q.json.error.code, "invalid_id");
  }
  { const 点 = await 发请求(管理.路, { url: "/api/waybill/v1/bindings/.." }); assert.ok(点.status === 400 || 点.status === 404); }
  assert.equal((await 发请求(管理.路, { url: "/api/waybill/v1/overview?x=1" })).status, 400);
  assert.equal((await 发请求(管理.路, { url: "/api/waybill/v1/overview?a=1&a=2" })).status, 400);
  assert.equal((await 发请求(管理.路, { url: "/api/waybill/v1/unknown" })).status, 404);
  assert.equal((await 发请求(管理.路, { url: "/api/waybill/v1/bindings" })).status, 404);
  const 坏方法 = await 发请求(管理.路, { method: "POST", url: "/api/waybill/v1/overview" });
  assert.equal(坏方法.status, 405);
  assert.equal(坏方法.headers.allow, "GET");
  assert.equal(坏方法.json.error.code, "method_not_allowed");
  await 管理.纤维.dispose();
  await 停根(环.根);
  await 睡(20);
});

test("P0-2 身份寻址：128/129 字符、首尾空格、斜杠、中文、特殊对象属性名、重复/超长 ID", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-id-")));
  const 特殊IDs = [
    "a".repeat(128),
    "a".repeat(129),
    "alpha",
    " alpha ",
    "普通ID",
    "with/slash",
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
    "a%2Fb",
    "a b?c#d",
  ];
  const 条目们 = 特殊IDs.map((id, i) => 造条目(id, {
    queueDir: join(根目录, "q-" + i), sessionId: "session-id-" + i + "-00000000",
    worktree: join(根目录, "wt-" + i), expectedBranch: "branch-" + i,
  }));
  const 环 = 起根({ entries: 条目们, 会话标题: (id) => "标题 " + id.slice(0, 8) });
  await 睡(20);
  const 管理 = await 取路由(环);
  const 总览 = await 发请求(管理.路);
  assert.equal(总览.status, 200);
  assert.equal(总览.json.bindings.length, 特殊IDs.length);
  const 得IDs = 总览.json.bindings.map((x) => x.id);
  assert.deepEqual([...得IDs].sort(), [...特殊IDs].sort(), "总览必须原样返回所有不同 ID，不得截断/trim/碰撞");
  assert.equal(new Set(得IDs).size, 特殊IDs.length);
  for (let i = 0; i < 特殊IDs.length; i++) {
    const id = 特殊IDs[i];
    const 行 = 总览.json.bindings.find((x) => x.id === id);
    assert.equal(行.addressable, true, "ID 应可寻址：" + JSON.stringify(id.slice(0, 20)));
    assert.equal(行.issue, null);
    const 详情 = await 发请求(管理.路, { url: "/api/waybill/v1/bindings/" + encodeURIComponent(id) });
    assert.equal(详情.status, 200, "详情失败：" + id.slice(0, 30));
    assert.equal(详情.json.binding.id, id, "详情必须无损往返 ID");
    if (特殊IDs.indexOf("queueDir") < 0) {
      assert.equal(详情.json.binding.queueDir, join(根目录, "q-" + i));
      assert.equal(详情.json.binding.worktree, join(根目录, "wt-" + i));
      assert.equal(详情.json.binding.expectedBranch, "branch-" + i);
    }
  }
  await 管理.纤维.dispose();
  await 停根(环.根);
  await 睡(20);

  // 重复 ID、超长 ID、控制字符 ID
  const 根目录2 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-id2-")));
  const 重复 = [
    造条目("dup-id", { queueDir: join(根目录2, "q1"), sessionId: "session-d1", worktree: join(根目录2, "w1") }),
    造条目("dup-id", { queueDir: join(根目录2, "q2"), sessionId: "session-d2", worktree: join(根目录2, "w2") }),
    造条目("x".repeat(1100), { queueDir: join(根目录2, "q3"), sessionId: "session-d3", worktree: join(根目录2, "w3") }),
    造条目("bad\u0001id", { queueDir: join(根目录2, "q4"), sessionId: "session-d4", worktree: join(根目录2, "w4") }),
    造条目("ok-id", { queueDir: join(根目录2, "q5"), sessionId: "session-d5", worktree: join(根目录2, "w5") }),
  ];
  const 环2 = 起根({ entries: 重复 });
  await 睡(20);
  const 管理2 = await 取路由(环2);
  const 总2 = await 发请求(管理2.路);
  assert.equal(总2.status, 200);
  const 重复行 = 总2.json.bindings.filter((x) => x.id === "dup-id");
  assert.equal(重复行.length, 2);
  for (const 行 of 重复行) {
    assert.equal(行.addressable, false);
    assert.equal(行.issue, "duplicate-id");
  }
  const 详情重复 = await 发请求(管理2.路, { url: "/api/waybill/v1/bindings/dup-id" });
  assert.equal(详情重复.status, 409);
  assert.equal(详情重复.json.error.code, "binding_ambiguous");
  assert.equal(详情重复.json.binding, undefined, "重复 ID 不得返回任一绑定详情");
  const 超长行 = 总2.json.bindings.find((x) => x.id.length === 1100);
  assert.equal(超长行.addressable, false);
  assert.equal(超长行.issue, "id-too-long");
  const 控制行 = 总2.json.bindings.find((x) => x.id.startsWith("bad"));
  assert.equal(控制行.addressable, false);
  assert.equal(控制行.issue, "id-invalid");
  assert.equal((await 发请求(管理2.路, { url: "/api/waybill/v1/bindings/bad%01id" })).status, 400);
  assert.equal((await 发请求(管理2.路, { url: "/api/waybill/v1/bindings/" + "x".repeat(1100) })).status, 400);
  await 管理2.纤维.dispose();
  await 停根(环2.根);
  await 睡(20);
});

test("P3 权限：缺 Peer / 非 owner / 伪造请求头一律 403，响应不泄漏数据", async () => {
  const 条目 = 基础绑定("waybill-perm", { secretToken: "TOKEN-LEAK-3" });
  const 环 = 起根({ entries: [条目] });
  await 睡(20);
  const 管理 = await 取路由(环);
  for (const 用例 of [
    { peer: undefined },
    { peer: null },
    { peer: {} },
    { peer: { principal: { kind: "user" } } },
    { peer: 非所有者, headers: { "x-dsh-principal": "owner", cookie: "dsh_owner=1", authorization: "Bearer owner" } },
  ]) {
    const r = await 发请求(管理.路, Object.assign({ headers: {} }, 用例));
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, "forbidden");
    assert.equal(r.headers["cache-control"], "no-store");
    assert.ok(!r.raw.includes("waybill-perm") && !r.raw.includes("TOKEN-LEAK-3") && !r.raw.includes("queueDir"));
  }
  assert.equal((await 发请求(管理.路, { peer: 所有者 })).status, 200);
  await 管理.纤维.dispose();
  await 停根(环.根);
  await 睡(20);
});

test("P4 宿主能力缺失：无 configEditor / entries 异常 / 标题服务异常 → 正确降级", async () => {
  {
    const 环 = 起根({ entries: [基础绑定("waybill-x")], 无编辑器: true });
    await 睡(20);
    const 管理 = await 取路由(环);
    const r = await 发请求(管理.路);
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, "host_unavailable");
    assert.ok(!r.raw.includes("configEditor"));
    await 管理.纤维.dispose();
    await 停根(环.根);
    await 睡(20);
  }
  {
    const 环 = 起根({ entries: [基础绑定("waybill-y")], 条目抛错: true });
    await 睡(20);
    const 管理 = await 取路由(环);
    const r = await 发请求(管理.路);
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, "host_unavailable");
    assert.ok(!r.raw.includes("entries boom") && !r.raw.includes("secret-detail"));
    await 管理.纤维.dispose();
    await 停根(环.根);
    await 睡(20);
  }
  {
    const 环 = 起根({ entries: [基础绑定("waybill-z")], 标题抛错: true });
    await 睡(20);
    const 管理 = await 取路由(环);
    const r = await 发请求(管理.路);
    assert.equal(r.status, 200, "标题服务异常不应导致总览失败");
    assert.equal(r.json.bindings[0].title, null);
    assert.equal(r.json.bindings[0].sessionShort.length > 0, true);
    assert.ok(!r.raw.includes("title boom"));
    await 管理.纤维.dispose();
    await 停根(环.根);
    await 睡(20);
  }
});

// ── 2. 运行状态精确匹配（P1-1） ─────────────────────────────────

function 造状态上下文(快照们) {
  const ctx = {};
  const 注销们 = [];
  for (const 项 of 快照们) {
    const 键 = 宿主.规范化路径(项.队列路径);
    注销们.push(宿主.登记运行快照(ctx, 键, () => 项.快照));
  }
  return { ctx, 注销们 };
}

function 快照为(配置, 额外 = {}) {
  const 摘要 = 宿主.规范配置摘要(配置);
  return Object.assign({
    队列: 宿主.规范化路径(配置.queueDir), 会话: 配置.sessionId, 实例: 摘要.实例标识,
    条目ID: null, 配置修订: 宿主.配置修订(配置),
    消费者: true, 消费者资格: true, 生命周期有效: true, 停机: false,
    拦截保护: "可用", 当前阶段: null, 阻塞类别: null,
  }, 额外);
}

test("P5 运行状态：精确匹配、歧义不借用、配置不一致待生效、生命周期/重载交错", () => {
  const 队列 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-state-")));
  const 配置 = { queueDir: join(队列, "q"), sessionId: "session-1", worktree: join(队列, "wt"), expectedBranch: "main", instanceId: "inst-a" };
  mkdirSync(配置.queueDir, { recursive: true });
  const 条目 = 造条目("b", 配置);
  const 评 = (条目x, 快照们, 选项 = {}) => {
    const { ctx } = 造状态上下文(快照们.map((s) => ({ 队列路径: 配置.queueDir, 快照: s })));
    return 面板.评估运行状态(ctx, 条目x, 条目x.options.config, 选项);
  };
  const 好 = 快照为(配置);
  assert.equal(评(条目, [好]).state, "running");
  assert.equal(评(条目, []).state, "waiting-load");
  assert.equal(评(条目, []).reasonCode, "waiting-runtime");
  assert.equal(评(造条目("b", 配置, { disabled: true }), [好]).reasonCode, "entry-disabled");
  assert.equal(评(造条目("b", 配置, { fiberState: 3 }), [好]).reasonCode, "entry-failed");
  assert.equal(评(条目, [Object.assign({}, 好, { 当前阶段: "等待核查" })]).state, "need-review");
  assert.equal(评(条目, [Object.assign({}, 好, { 消费者: false, 消费者资格: false })]).state, "passive");
  assert.equal(评(条目, [Object.assign({}, 好, { 消费者: true, 消费者资格: false })]).reasonCode, "consumer-lock-lost");
  assert.equal(评(条目, [Object.assign({}, 好, { 生命周期有效: false })]).reasonCode, "lifecycle-invalid");
  assert.equal(评(条目, [Object.assign({}, 好, { 拦截保护: "不可用" })]).reasonCode, "guard-unavailable");
  assert.equal(评(条目, [Object.assign({}, 好, { 停机: true })]).reasonCode, "runtime-stopped");
  assert.equal(评(条目, [Object.assign({}, 好, { 拦截保护: "未启用" })]).state, "running");

  // 同队列同 sessionId 两个不同实例：按实例配置分别匹配（A 合格，B 被动，不都显示 running）
  const 配置A = { ...配置, instanceId: "inst-a" };
  const 配置B = { ...配置, queueDir: 配置.queueDir, sessionId: 配置.sessionId, instanceId: "inst-b", adminDir: join(队列, "admin-b") };
  mkdirSync(配置.queueDir, { recursive: true });
  const 条目A = 造条目("bind-a", 配置A);
  const 条目B = 造条目("bind-b", 配置B);
  const 快照A = 快照为(配置A, { 消费者: true, 消费者资格: true });
  const 快照B = 快照为(配置B, { 消费者: false, 消费者资格: false });
  const 双 = 造状态上下文([
    { 队列路径: 配置.queueDir, 快照: 快照A },
    { 队列路径: 配置.queueDir, 快照: 快照B },
  ]);
  const 状A = 面板.评估运行状态(双.ctx, 条目A, 配置A, { 同队列会话条目数: 2 });
  const 状B = 面板.评估运行状态(双.ctx, 条目B, 配置B, { 同队列会话条目数: 2 });
  assert.equal(状A.state, "running");
  assert.equal(状B.state, "passive");
  assert.equal(状B.reasonCode, "passive");

  // 相同配置两个条目且无条目 ID 归属：无法唯一定位 → 都不借用
  const 配置同 = { ...配置, instanceId: "inst-same" };
  const 条目同1 = 造条目("same-1", 配置同);
  const 条目同2 = 造条目("same-2", 配置同);
  const 快照同1 = 快照为(配置同, { 消费者: true, 消费者资格: true });
  const 快照同2 = 快照为(配置同, { 消费者: false, 消费者资格: false });
  const 同 = 造状态上下文([
    { 队列路径: 配置.queueDir, 快照: 快照同1 },
    { 队列路径: 配置.queueDir, 快照: 快照同2 },
  ]);
  for (const 条 of [条目同1, 条目同2]) {
    const 状 = 面板.评估运行状态(同.ctx, 条, 配置同, { 同队列会话条目数: 1 });
    assert.equal(状.state, "unknown");
    assert.equal(状.reasonCode, "runtime-ambiguous");
  }

  // 两个相同配置条目仅存在一个无条目 ID 快照：同伴条目参与归属判定，两条都不得借用
  const 单 = 造状态上下文([{ 队列路径: 配置.queueDir, 快照: 快照同1 }]);
  const 同伴们 = [{ 条目: 条目同1, 配置: 配置同 }, { 条目: 条目同2, 配置: 配置同 }];
  for (const 条 of [条目同1, 条目同2]) {
    const 状 = 面板.评估运行状态(单.ctx, 条, 配置同, { 全部绑定条目: 同伴们 });
    assert.equal(状.state, "unknown");
    assert.equal(状.reasonCode, "runtime-ambiguous");
  }

  // Loader Entry.id 含 include 父级前缀：与快照条目ID完整比较；不拆分冒号也不回退本地 ID
  const 全条目 = { ...造条目("A", 配置), id: "include:A" };
  const 完整ID上下文 = 造状态上下文([{ 队列路径: 配置.queueDir, 快照: 快照为(配置, { 条目ID: "include:A" }) }]);
  assert.equal(面板.评估运行状态(完整ID上下文.ctx, 全条目, 配置, {}).state, "running");
  const 本地ID上下文 = 造状态上下文([{ 队列路径: 配置.queueDir, 快照: 快照为(配置, { 条目ID: "A" }) }]);
  assert.equal(面板.评估运行状态(本地ID上下文.ctx, 全条目, 配置, {}).state, "waiting-load");
  assert.equal(面板.评估运行状态(本地ID上下文.ctx, 全条目, 配置, {}).reasonCode, "waiting-runtime");

  // 有条目 ID 归属时（生产 Loader），即使配置相同也能精确关联
  const 带ID = 造状态上下文([
    { 队列路径: 配置.queueDir, 快照: 快照为(配置同, { 条目ID: "same-1", 消费者: true, 消费者资格: true }) },
    { 队列路径: 配置.queueDir, 快照: 快照为(配置同, { 条目ID: "same-2", 消费者: false, 消费者资格: false }) },
  ]);
  assert.equal(面板.评估运行状态(带ID.ctx, 条目同1, 配置同, { 同队列会话条目数: 1 }).state, "running");
  assert.equal(面板.评估运行状态(带ID.ctx, 条目同2, 配置同, { 同队列会话条目数: 1 }).state, "passive");

  // Loader 配置修改（工作树/分支/动态提问）而运行实例仍是旧配置 → 待生效，不显示 running
  const 旧配置 = { ...配置, instanceId: "inst-c", worktree: join(队列, "old-wt"), expectedBranch: "old", disableDynamicQuestions: true };
  const 新配置 = { ...旧配置, worktree: join(队列, "new-wt"), expectedBranch: "new", disableDynamicQuestions: false };
  const 条目改 = 造条目("bind-c", 新配置);
  const 旧快照 = 快照为(旧配置, { 条目ID: "bind-c" });
  const 改 = 造状态上下文([{ 队列路径: 旧配置.queueDir, 快照: 旧快照 }]);
  const 状改 = 面板.评估运行状态(改.ctx, 条目改, 新配置, { 同队列会话条目数: 1 });
  assert.equal(状改.state, "waiting-restart");
  assert.equal(状改.reasonCode, "config-mismatch");

  // 生命周期替换 / 重载交错：旧快照与重载后新快照并存 → 歧义；旧注销后只剩新 → running
  const 重载 = 造状态上下文([
    { 队列路径: 配置.queueDir, 快照: 快照为(配置, { 消费者: true, 消费者资格: true }) },
    { 队列路径: 配置.queueDir, 快照: 快照为(配置, { 消费者: false, 消费者资格: false }) },
  ]);
  assert.equal(面板.评估运行状态(重载.ctx, 条目, 配置, { 同队列会话条目数: 1 }).reasonCode, "runtime-ambiguous");
  重载.注销们[1]();
  assert.equal(面板.评估运行状态(重载.ctx, 条目, 配置, { 同队列会话条目数: 1 }).state, "running");
});

test("P1-1 端到端：同队列同会话两实例、配置修改、重载交错与敏感字段", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-p11-")));
  const 队列路径 = join(根目录, "q");
  mkdirSync(队列路径, { recursive: true });
  const 配置A = { queueDir: 队列路径, sessionId: "session-shared", worktree: join(根目录, "wt-a"), expectedBranch: "main", instanceId: "inst-a", adminDir: join(根目录, "admin-a") };
  const 配置B = { queueDir: 队列路径, sessionId: "session-shared", worktree: join(根目录, "wt-b"), expectedBranch: "main", instanceId: "inst-b", adminDir: join(根目录, "admin-b") };
  const 条目A = 造条目("bind-a", 配置A);
  const 条目B = 造条目("bind-b", 配置B);
  const 环 = 起根({ entries: [条目A, 条目B] });
  const 登记 = (s) => 宿主.登记运行快照(环.根, 宿主.规范化路径(队列路径), () => s);
  const 注A = 登记(快照为(配置A, { 消费者: true, 消费者资格: true, 令牌: "SECRET-TOKEN-A", 生命周期: "SECRET-LIFE-A" }));
  const 注B = 登记(快照为(配置B, { 消费者: false, 消费者资格: false, 令牌: "SECRET-TOKEN-B" }));
  await 睡(20);
  const 管理 = await 取路由(环);
  const 总 = await 发请求(管理.路);
  const 行A = 总.json.bindings.find((x) => x.id === "bind-a");
  const 行B = 总.json.bindings.find((x) => x.id === "bind-b");
  assert.equal(行A.state, "running");
  assert.equal(行B.state, "passive");
  assert.ok(!总.raw.includes("SECRET-TOKEN") && !总.raw.includes("SECRET-LIFE"));
  const 详A = await 发请求(管理.路, { url: "/api/waybill/v1/bindings/bind-a" });
  const 详B = await 发请求(管理.路, { url: "/api/waybill/v1/bindings/bind-b" });
  assert.equal(详A.json.binding.runtime.qualified, true);
  assert.equal(详B.json.binding.runtime.qualified, false);
  assert.ok(!详A.raw.includes("SECRET-TOKEN") && !详A.raw.includes("SECRET-LIFE"));

  // 修改 Loader 条目配置（分支/动态提问）→ 待生效
  条目A.options.config = Object.assign({}, 配置A, { expectedBranch: "changed", disableDynamicQuestions: false });
  条目B.options.config = Object.assign({}, 配置B, { disableDynamicQuestions: false });
  条目标题: {
    const 总2 = await 发请求(管理.路);
    const 行A2 = 总2.json.bindings.find((x) => x.id === "bind-a");
    assert.equal(行A2.state, "waiting-restart");
    assert.equal(行A2.reasonCode, "config-mismatch");
    assert.equal(行A2.diagnostic.needsAttention, true);
  }
  // 旧快照注销 + 新配置快照登记 → running
  注A();
  条目A.options.config = Object.assign({}, 配置A, { expectedBranch: "changed", disableDynamicQuestions: false });
  登记(快照为(条目A.options.config, { 消费者: true, 消费者资格: true }));
  await 睡(10);
  const 总3 = await 发请求(管理.路);
  assert.equal(总3.json.bindings.find((x) => x.id === "bind-a").state, "running");
  await 管理.纤维.dispose();
  注B();
  await 停根(环.根);
  await 睡(20);
});

// ── 3. 管理入口生命周期 / 重复 / 隔离 / 非 Web ─────────────────────

test("P6 管理入口交接：重复条目只保留一套路由，先后卸载/重载/多个重复条目", async () => {
  const 环 = 起根({ entries: [基础绑定("waybill-life")] });
  await 睡(20);
  const 甲 = 环.根.plugin(插件, { mode: "panel" });
  await 睡(35);
  assert.equal(环.网服.路由们.size, 1);
  const 首路 = 环.网服.路由们.get("prefix /api/waybill/v1");
  assert.equal(首路.auth, "required");
  const 乙 = 环.根.plugin(插件, { mode: "panel" });
  const 丙 = 环.根.plugin(插件, { mode: "panel" });
  await 睡(35);
  assert.equal(环.网服.路由们.size, 1);
  assert.equal(环.网服.路由们.get("prefix /api/waybill/v1"), 首路);
  // 先卸载首个（拥有者）→ 仍有效的另一个成员接管，路由仍在
  await 甲.dispose();
  await 睡(25);
  assert.equal(环.网服.路由们.size, 1, "首个管理入口卸载后路由必须交接给仍有效的入口");
  const 接手路 = 环.网服.路由们.get("prefix /api/waybill/v1");
  assert.ok(接手路 && typeof 接手路.handler === "function");
  assert.equal((await 发请求(接手路.handler)).status, 200);
  // 再卸载一个 → 最后一个仍有效
  await 丙.dispose();
  await 睡(25);
  assert.equal(环.网服.路由们.size, 1);
  assert.equal((await 发请求(环.网服.路由们.get("prefix /api/waybill/v1").handler)).status, 200);
  await 乙.dispose();
  await 睡(25);
  assert.equal(环.网服.路由们.size, 0, "最后一个有效管理入口卸载后精确清理");

  // 先卸载新实例：路由保持，继续服务；连续重载
  const 新1 = 环.根.plugin(插件, { mode: "panel" });
  await 睡(30);
  const 新2 = 环.根.plugin(插件, { mode: "panel" });
  await 睡(30);
  assert.equal(环.网服.路由们.size, 1);
  await 新2.dispose();
  await 睡(20);
  assert.equal(环.网服.路由们.size, 1, "卸载新实例不应影响旧拥有者");
  assert.equal((await 发请求(环.网服.路由们.get("prefix /api/waybill/v1").handler)).status, 200);
  await 新1.dispose();
  await 睡(20);
  assert.equal(环.网服.路由们.size, 0);
  for (let i = 0; i < 3; i++) {
    const 纤 = 环.根.plugin(插件, { mode: "panel" });
    await 睡(30);
    assert.equal(环.网服.路由们.size, 1, "重载第 " + i + " 次应可用");
    assert.equal((await 发请求(环.网服.路由们.get("prefix /api/waybill/v1").handler)).status, 200);
    await 纤.dispose();
    await 睡(20);
    assert.equal(环.网服.路由们.size, 0);
  }
  await 停根(环.根);
  await 睡(20);
});

test("P7 管理入口副作用/冲突配置/缺 Web 后补/路由冲突恢复/服务替换", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-sideeffect-")));
  const 队列 = join(根目录, "queue"), 协调 = join(根目录, "coord"), 管理 = join(根目录, "admin");
  const 条目 = 造条目("waybill-noeffect", { queueDir: 队列, sessionId: "session-noeffect", worktree: join(根目录, "wt"), coordDir: 协调, adminDir: 管理, instanceId: "inst-noeffect" });
  const 环 = 起根({ entries: [条目] });
  await 睡(20);
  const 管理1 = await 取路由(环);
  assert.equal(环.记录.guard调用, 0);
  assert.equal(环.记录.resolveAgent调用, 0);
  assert.equal(环.记录.flush调用, 0);
  assert.equal(existsSync(队列), false, "管理入口不得创建队列目录");
  assert.equal(existsSync(协调), false, "管理入口不得创建协调目录/锁");
  assert.equal(existsSync(管理), false, "管理入口不得创建管理目录");
  assert.deepEqual(readdirSync(根目录), [], "管理入口不得落盘任何文件");
  await 管理1.纤维.dispose();
  await 停根(环.根);
  await 睡(20);

  // 冲突配置既不启动管理也不启动消费者
  const 队列2 = join(记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-conflict-"))), "queue");
  const 冲突环 = 起根({ entries: [] });
  await 睡(20);
  await 冲突环.根.plugin(插件, { mode: "panel", queueDir: 队列2, sessionId: "session-x" });
  await 睡(30);
  assert.equal(冲突环.网服.路由们.size, 0);
  assert.equal(冲突环.记录.guard调用, 0);
  assert.equal(existsSync(队列2), false);
  await 停根(冲突环.根);
  await 睡(20);

  // 缺 Web 服务：先不注册不崩溃；webServer 出现后自动安装；服务消失/替换后恢复
  const 根 = new Context();
  const 假 = 造假服务([基础绑定("waybill-late")]);
  const 工具服务 = { guards: [], guard(fn) { 假.记录.guard调用 += 1; this.guards.push(fn); return () => { const i = this.guards.indexOf(fn); if (i >= 0) this.guards.splice(i, 1); }; } };
  let 网服当前 = null;
  const 服 = 根.plugin({
    name: "延迟宿主服务",
    apply(ctx) {
      ctx.provide("sessionController", { resolveAgent() { throw new Error("不应调用"); } });
      ctx.provide("sessions", { flush() { throw new Error("不应调用"); } });
      ctx.provide("tools", 工具服务);
      ctx.provide("configEditor", 假.编辑器);
    },
  });
  await 睡(20);
  await 根.plugin(插件, { mode: "panel" });
  await 睡(30);
  assert.equal(假.网服.路由们.size, 0);
  const 网服提供者1 = 根.plugin({ name: "后补网服1", apply(ctx) { ctx.provide("webServer", 假.网服); } });
  await 睡(50);
  assert.equal(假.网服.路由们.size, 1);
  const 路1 = 假.网服.路由们.get("prefix /api/waybill/v1");
  assert.equal((await 发请求(路1.handler)).status, 200);
  // 替换 webServer（先销毁提供者，再提供新的服务对象）
  await 网服提供者1.dispose();
  await 睡(40);
  // 旧服务被我方撤销？fake 服务对象在被替换时我们应等待新服务；旧 route disposer 可能已撤
  const 假网服2 = 造假服务([基础绑定("waybill-late")], {}).网服;
  const 网服提供者2 = 根.plugin({ name: "后补网服2", apply(ctx) { ctx.provide("webServer", 假网服2); } });
  await 睡(60);
  assert.equal(假网服2.路由们.size, 1, "webServer 服务替换后应重新注册");
  assert.equal((await 发请求(假网服2.路由们.get("prefix /api/waybill/v1").handler)).status, 200);
  assert.equal(假.记录.guard调用, 0);
  await 网服提供者2.dispose();
  await 停根(根);
  await 睡(20);

  // 路由冲突：注册失败不崩，冲突解除后自动恢复
  const 根2 = new Context();
  const 假2 = 造假服务([基础绑定("waybill-conflict")]);
  const 占位 = 假2.网服.register({ kind: "prefix", path: "/api/waybill/v1", handler() { /* 外部占位 */ } });
  const 服2 = 根2.plugin({
    name: "冲突宿主服务",
    apply(ctx) {
      ctx.provide("sessionController", { resolveAgent() { throw new Error("不应调用"); } });
      ctx.provide("sessions", { flush() { throw new Error("不应调用"); } });
      ctx.provide("tools", { guard() { throw new Error("不应调用"); } });
      ctx.provide("configEditor", 假2.编辑器);
      ctx.provide("webServer", 假2.网服);
    },
  });
  await 睡(20);
  const 管理2 = 根2.plugin(插件, { mode: "panel" });
  await 睡(40);
  assert.equal(假2.网服.路由们.size, 1, "冲突期间保留外部路由，不覆盖不崩溃");
  assert.equal(假2.记录.注册.length, 1, "冲突期间只保留外部占位注册");
  const 占位路由 = 假2.网服.路由们.get("prefix /api/waybill/v1");
  占位();
  await 睡(350);
  assert.equal(假2.网服.路由们.size, 1, "冲突解除后应自动恢复注册");
  assert.equal(假2.记录.注册.length >= 2, true);
  assert.notEqual(假2.网服.路由们.get("prefix /api/waybill/v1"), 占位路由);
  assert.equal((await 发请求(假2.网服.路由们.get("prefix /api/waybill/v1").handler)).status, 200);
  await 管理2.dispose();
  await 停根(根2);
  await 睡(20);
});

test("P8 多宿主隔离：独立根上下文的路由、登记表与快照互不可见", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-isolate-")));
  const 队列 = join(根目录, "queue");
  mkdirSync(队列, { recursive: true });
  const 配置 = { queueDir: 队列, sessionId: "session-iso", worktree: join(根目录, "wt"), instanceId: "inst-iso" };
  const 条目 = 造条目("waybill-iso", 配置);
  const 甲 = 起根({ entries: [条目] });
  const 乙 = 起根({ entries: [条目] });
  await 睡(20);
  宿主.登记运行快照(甲.根, 宿主.规范化路径(队列), () => 快照为(配置));
  await 甲.根.plugin(插件, { mode: "panel" });
  await 乙.根.plugin(插件, { mode: "panel" });
  await 睡(35);
  assert.equal(甲.网服.路由们.size, 1);
  assert.equal(乙.网服.路由们.size, 1);
  assert.notEqual(甲.网服.路由们.get("prefix /api/waybill/v1"), 乙.网服.路由们.get("prefix /api/waybill/v1"));
  const 甲结果 = await 发请求(甲.网服.路由们.get("prefix /api/waybill/v1").handler);
  const 乙结果 = await 发请求(乙.网服.路由们.get("prefix /api/waybill/v1").handler);
  assert.equal(甲结果.json.bindings[0].state, "running");
  assert.equal(乙结果.json.bindings[0].state, "waiting-load");
  assert.equal(乙结果.json.bindings[0].reasonCode, "waiting-runtime");
  await 停根(甲.根);
  await 睡(20);
  assert.equal(乙.网服.路由们.size, 1);
  assert.equal((await 发请求(乙.网服.路由们.get("prefix /api/waybill/v1").handler)).status, 200);
  await 停根(乙.根);
  await 睡(20);
});

test("P9 非 Web 宿主：消费者仍可加载；管理条目缺 webServer 不崩溃", async () => {
  const 根 = new Context();
  const 工具服务 = { guards: [], guard(fn) { this.guards.push(fn); return () => { const i = this.guards.indexOf(fn); if (i >= 0) this.guards.splice(i, 1); }; } };
  根.plugin({
    name: "无 Web 宿主服务",
    apply(ctx) {
      ctx.provide("sessionController", { async resolveAgent() { return { error: "none" }; } });
      ctx.provide("sessions", { async flush() {} });
      ctx.provide("tools", 工具服务);
    },
  });
  await 睡(30);
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-noweb-")));
  const 纤维 = 根.plugin(插件, {
    queueDir: join(根目录, "queue"), sessionId: "session-noweb",
    pollMs: 500, taskTimeoutMs: 60000, convergeWaitMs: 20,
    coordDir: join(根目录, "coord"), adminDir: join(根目录, "admin"), instanceId: "inst-noweb",
  });
  await 睡(60);
  assert.ok(工具服务.guards.length >= 1, "消费者应照常注册动态提问拦截");
  await 纤维.dispose();
  await 睡(40);
  assert.equal(工具服务.guards.length, 0);
  await 停根(根);
  await 睡(20);
});

test("P10 真实 webServer：路由 auth required 生效（未认证 503，非 owner 403，owner 200）", async () => {
  const 根 = new Context();
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-http-")));
  const 条目 = 造条目("waybill-http", {
    queueDir: join(根目录, "queue"), sessionId: "session-http-1234",
    worktree: join(根目录, "wt"), expectedBranch: "main",
  });
  const 编辑器 = { entries() { return [条目]; } };
  const 网服纤维 = 根.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  const 服务 = 根.plugin({
    name: "HTTP 测试服务",
    apply(ctx) {
      ctx.provide("sessionController", { resolveAgent() { throw new Error("不应调用"); } });
      ctx.provide("sessions", { flush() { throw new Error("不应调用"); } });
      ctx.provide("tools", { guard() { return () => {}; } });
      ctx.provide("configEditor", 编辑器);
      ctx.provide("sessionQuery", { async readTitleSnapshots(ids) { return ids.map((id) => ({ sessionId: id, status: "fulfilled", value: { session: { id }, title: { title: "真实 HTTP 标题" } } })); } });
    },
  });
  let 关听众 = null;
  try {
    await 睡(250);
    const 网服 = 根.get("webServer");
    assert.ok(网服 && typeof 网服.getOrigin === "function", "真实 WebServer 应已启动");
    const 起源 = 网服.getOrigin();
    await 根.plugin(插件, { mode: "panel" });
    await 睡(50);
    const 地址 = 起源 + "/api/waybill/v1/overview";
    const 无认证 = await fetch(地址);
    assert.equal(无认证.status, 503);
    assert.equal(无认证.headers.get("cache-control"), "no-store");
    assert.ok(!(await 无认证.text()).includes("waybill-http"));

    let 决定 = { kind: "allow" };
    关听众 = 根.on("webserver/authorize", () => 决定);
    const 无Peer = await fetch(地址);
    assert.equal(无Peer.status, 503);
    const 中止 = new AbortController();
    const 非OwnerPeer = { id: "p2", principal: { kind: "member" }, signal: 中止.signal, interactions: "none", answers: false, dispose: async () => {}, ctx: 根 };
    决定 = { kind: "allow", peer: 非OwnerPeer };
    const 非Owner = await fetch(地址);
    assert.equal(非Owner.status, 403);
    assert.ok(!(await 非Owner.text()).includes("waybill-http"));

    const OwnerPeer = { id: "p1", principal: { kind: "owner" }, signal: 中止.signal, interactions: "none", answers: false, dispose: async () => {}, ctx: 根 };
    决定 = { kind: "allow", peer: OwnerPeer };
    const 正常 = await fetch(地址);
    assert.equal(正常.status, 200);
    assert.equal(正常.headers.get("cache-control"), "no-store");
    const 体 = await 正常.json();
    assert.equal(体.pluginVersion, 包版本);
    assert.equal(体.bindings.length, 1);
    assert.equal(体.bindings[0].id, "waybill-http");
    assert.equal(体.bindings[0].title, "真实 HTTP 标题");
    assert.equal(体.bindings[0].bindingStatus, "legacy-queue");
    assert.equal((await fetch(起源 + "/api/waybill/v1/overview?bad=1")).status, 400);
    assert.equal((await fetch(起源 + "/api/waybill/v1/bindings/a%00b")).status, 400);
    assert.equal((await fetch(起源 + "/api/waybill/v1/nope")).status, 404);
    assert.equal((await fetch(地址, { method: "POST" })).status, 405);
  } finally {
    try { if (typeof 关听众 === "function") 关听众(); } catch { /* ignore */ }
    try { await 网服纤维.dispose(); } catch { /* ignore */ }
    try { await 服务.dispose(); } catch { /* ignore */ }
    try { await 停根(根); } catch { /* ignore */ }
    await 睡(120);
  }
});

test("P11 宿主登记表：跨模块实例共享、按宿主隔离、成员注销按标记精确", async () => {
  const 宿主副本 = await import("../lib/panel-host.js?copy=1");
  const 根甲 = {};
  const 根乙 = {};
  const 标记1 = Symbol("m1");
  const 标记2 = Symbol("m2");
  assert.equal(宿主.取宿主登记表(根甲).管理站.成员们.size, 0);
  const 假网服 = { register(route) { return () => {}; } };
  const 注销1 = 宿主.加入管理成员(根甲, { 标记: 标记1, 取网服: () => 假网服, 处理: () => {} });
  assert.equal(宿主副本.取管理站摘要(根甲).成员数, 1);
  assert.equal(宿主副本.取管理站摘要(根甲).有路由, true);
  assert.equal(宿主副本.取管理站摘要(根乙).成员数, 0, "不跨宿主共享");
  const 注销2 = 宿主副本.加入管理成员(根甲, { 标记: 标记2, 取网服: () => 假网服, 处理: () => {} });
  assert.equal(宿主取管理站摘要(根甲).成员数, 2);
  注销1();
  注销1();
  assert.equal(宿主取管理站摘要(根甲).成员数, 1);
  assert.equal(宿主取管理站摘要(根甲).有路由, true, "注销旧成员不影响仍有效成员");
  注销2();
  assert.equal(宿主取管理站摘要(根甲).成员数, 0);
  assert.equal(宿主取管理站摘要(根甲).有路由, false);
  const 注销快照 = 宿主副本.登记运行快照(根乙, "q", () => ({ ok: 1 }));
  assert.equal(宿主.取运行快照们(根乙, "q").length, 1);
  assert.equal(宿主.取运行快照们(根甲, "q").length, 0);
  assert.equal(宿主副本.取全部运行快照(根乙).length, 1);
  assert.equal(宿主.取全部运行快照(根甲).length, 0, "全宿主视图不跨宿主共享");
  注销快照();
  注销快照();
  assert.equal(宿主.取运行快照们(根乙, "q").length, 0);
  assert.equal(宿主.取全部运行快照(根乙).length, 0, "注销后全宿主视图精确清理");
});

function 宿主取管理站摘要(根) { return 宿主.取管理站摘要(根); }

test("P12 真实 ConfigEditor.entries()：管理入口从宿主公开配置服务识别绑定（重复 ID 由宿主过滤）", async () => {
  const { ConfigEditor } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "dsh-config-editor", "lib", "index.js")).href);
  const 根 = new Context();
  const 假条目 = (id, config) => ({
    options: { id, name: "dsh-waybill", config },
    disabled: false,
    fiber: { state: 2 },
    parent: { tree: { ctx: { fiber: { entry: { id: "include" } } } } },
  });
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-ce-")));
  const 条目们 = [
    假条目("waybill-real-a", { queueDir: join(根目录, "q"), sessionId: "session-real", worktree: join(根目录, "wt"), expectedBranch: "main" }),
    假条目("waybill-dup", { queueDir: join(根目录, "q2"), sessionId: "session-d1" }),
    假条目("waybill-dup", { queueDir: join(根目录, "q3"), sessionId: "session-d2" }),
    假条目("waybill-panel", { mode: "panel" }),
  ];
  const 路由们 = new Map();
  const 网服 = {
    register(route) {
      const key = route.kind + " " + route.path;
      if (路由们.has(key)) throw new Error("duplicate");
      路由们.set(key, route);
      return () => 路由们.delete(key);
    },
  };
  const 服 = 根.plugin({
    name: "配置编辑器测试服务",
    apply(ctx) {
      ctx.provide("loader", { entries: () => 条目们 });
      ctx.provide("profileContext", { dir: 根目录, home: 根目录, patchPath: join(根目录, "cordis.patch.yml"), installAnchor: 根目录 });
      ctx.provide("sessionController", { resolveAgent() { throw new Error("不应调用"); } });
      ctx.provide("sessions", { flush() { throw new Error("不应调用"); } });
      ctx.provide("tools", { guard() { throw new Error("不应调用"); } });
      ctx.provide("webServer", 网服);
    },
  });
  await 睡(20);
  const 编辑器纤维 = 根.plugin(ConfigEditor);
  await 睡(60);
  const 编辑器 = 根.get("configEditor");
  assert.ok(编辑器 && typeof 编辑器.entries === "function", "真实 ConfigEditor 应已挂载");
  assert.deepEqual(编辑器.entries().map((e) => e.options.id).sort(), ["waybill-panel", "waybill-real-a"].sort());
  const 管理 = 根.plugin(插件, { mode: "panel" });
  await 睡(40);
  const 路由 = 路由们.get("prefix /api/waybill/v1");
  assert.ok(路由);
  const 总览 = await 发请求(路由.handler);
  assert.equal(总览.status, 200);
  assert.equal(总览.json.bindingCount, 1);
  assert.equal(总览.json.bindings[0].id, "waybill-real-a");
  assert.equal(总览.json.bindings[0].bindingStatus, "legacy-queue");
  assert.equal(总览.json.bindings[0].state, "waiting-load");
  const 详情 = await 发请求(路由.handler, { url: "/api/waybill/v1/bindings/waybill-real-a" });
  assert.ok(详情.json.binding.queueDir.includes("q"));
  await 管理.dispose();
  await 编辑器纤维.dispose();
  await 睡(20);
  await 服.dispose();
  await 停根(根);
  await 睡(20);
});

// ── 4. 真实 Loader / Entry / ConfigEditor + 模拟 include 父级（B-2） ─────────

async function 起真实加载器环境({ 模块 = 插件 } = {}) {
  const 根 = new Context();
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-loader-")));
  const 工具服务 = {
    guards: [],
    guard(fn) {
      this.guards.push(fn);
      return () => { const i = this.guards.indexOf(fn); if (i >= 0) this.guards.splice(i, 1); };
    },
  };
  const 记录 = { listSessions: 0, resolveAgent: 0 };
  const 服务纤维 = 根.plugin({
    name: "真实加载器宿主服务",
    apply(ctx) {
      ctx.provide("sessionController", { resolveAgent() { 记录.resolveAgent += 1; return Promise.resolve({ error: "none" }); } });
      ctx.provide("sessions", { async flush() {} });
      ctx.provide("tools", 工具服务);
      ctx.provide("profileContext", { dir: 根目录, home: 根目录, patchPath: join(根目录, "cordis.patch.yml"), installAnchor: 根目录 });
      ctx.provide("sessionQuery", {
        async readTitleSnapshots(ids) { return ids.map((id) => ({ sessionId: id, status: "fulfilled", value: { session: { id } } })); },
        listSessions() { 记录.listSessions += 1; throw new Error("不应调用 listSessions"); },
      });
    },
  });
  await 睡(25);
  await 根.plugin(真实Loader, { baseUrl: pathToFileURL(根目录 + "/").href });
  const 代理 = 根.get("loader") || 根.loader;
  const 实际Loader = 代理.root.tree;
  // 模拟 DSH profile 的 include 父级：根树挂在一个 id 为 include 的父 Entry 下，
  // 子 Entry.id 因此为 include:<options.id>，与消费者 ctx.fiber.entry.id 一致。
  const 假include = {
    id: "include",
    options: { id: "include", name: "include", disabled: false },
    parent: { ctx: { fiber: { entry: null } }, tree: {} },
    getOuterStack() { return []; },
  };
  实际Loader.ctx.fiber.entry = 假include;
  const 原import = 实际Loader.import.bind(实际Loader);
  实际Loader.import = function (name, ...args) {
    if (name === "dsh-waybill") return Promise.resolve(模块);
    return 原import(name, ...args);
  };
  await 根.plugin(真实ConfigEditor);
  await 睡(45);
  const 编辑器 = 根.get("configEditor");
  assert.ok(编辑器 && typeof 编辑器.entries === "function", "真实 ConfigEditor 应已挂载");
  const 条目项们 = [];
  const 建条目 = async (id, config) => {
    const 完整id = await 实际Loader.create({ id, name: "dsh-waybill", config });
    条目项们.push({ id, 完整id });
    return 完整id;
  };
  const 处理 = (url = "/api/waybill/v1/overview") => {
    const 处理器 = 面板.建面板处理器({ ctx: 根, 包名: "dsh-waybill", 版本: 包版本 });
    return 发请求(处理器, { url });
  };
  const 停 = async () => {
    for (const 项 of [...条目项们]) { try { 实际Loader.remove(项.id); } catch { /* ignore */ } }
    try { await 根.fiber?.dispose?.(); } catch { /* ignore */ }
    try { await 服务纤维?.dispose?.(); } catch { /* ignore */ }
    await 睡(25);
  };
  return { 根, 根目录, 编辑器, 实际Loader, 工具服务, 记录, 建条目, 停, 处理, 条目项们 };
}

test("P13 真实 Loader/Entry/ConfigEditor + 模拟 include 父级：完整 Entry.id 匹配运行实例并保留原始绑定 ID", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-p13-")));
  const 队列 = join(根目录, "queue");
  const 工作树 = join(根目录, "wt");
  mkdirSync(队列, { recursive: true });
  mkdirSync(工作树, { recursive: true });
  const 配置 = {
    queueDir: 队列, sessionId: "session-loader-12345678", worktree: 工作树, expectedBranch: "main",
    pollMs: 300000, taskTimeoutMs: 60000, convergeWaitMs: 20,
    coordDir: join(根目录, "coord"), adminDir: join(根目录, "admin"), instanceId: "inst-loader",
  };
  const 环 = await 起真实加载器环境({ 模块: 插件 });
  try {
    const 完整id = await 环.建条目("waybill-a", 配置);
    assert.equal(完整id, "include:waybill-a", "真实 Loader 子条目完整 ID 应带 include 前缀");
    const 条目们 = 环.编辑器.entries();
    assert.equal(条目们.length, 1);
    assert.equal(条目们[0].options.id, "waybill-a", "原始对外绑定 ID 不变");
    assert.equal(条目们[0].id, "include:waybill-a", "Loader Entry.id 为 include:A");
    let 快照 = null;
    for (let i = 0; i < 100 && !快照; i++) {
      for (const 取 of 宿主.取运行快照们(环.根, 宿主.规范化路径(队列))) {
        const s = 取();
        if (s && s.条目ID === "include:waybill-a" && s.消费者 === true) { 快照 = s; break; }
      }
      if (!快照) await 睡(30);
    }
    assert.ok(快照, "真实消费者应登记完整 Entry.id 快照");
    assert.equal(快照.配置修订, 宿主.配置修订(配置));
    let 总览 = await 环.处理("/api/waybill/v1/overview");
    for (let i = 0; i < 60 && !(总览.json.bindings[0] && 总览.json.bindings[0].state === "running"); i++) {
      await 睡(50);
      总览 = await 环.处理("/api/waybill/v1/overview");
    }
    assert.equal(总览.status, 200);
    assert.equal(总览.json.bindingCount, 1);
    const 行 = 总览.json.bindings[0];
    assert.equal(行.id, "waybill-a", "对外绑定 ID 保留 options.id");
    assert.equal(行.revision, 宿主.配置修订(配置));
    assert.equal(行.state, "running", "完整 Entry.id 应精确匹配快照，不得误报 waiting-load");
    assert.equal(行.reasonCode, null);
    assert.equal(行.diagnostic, null);
    const 详情 = await 环.处理("/api/waybill/v1/bindings/waybill-a");
    assert.equal(详情.status, 200);
    assert.equal(详情.json.binding.id, "waybill-a");
    assert.equal(详情.json.binding.state, "running");
    assert.equal(详情.json.binding.runtime.state, "running");
    assert.equal(详情.json.binding.runtime.qualified, true);
    assert.equal(详情.json.binding.runtime.lifecycleValid, true);
  } finally {
    await 环.停();
  }
});


async function 等C3条件(检查, 超时 = 3500) {
  const 截止 = Date.now() + 超时;
  while (Date.now() < 截止) {
    if (检查()) return true;
    await 睡(25);
  }
  return 检查();
}

function 装C3基础服务(根) {
  return 根.plugin({
    name: "C3 测试基础服务",
    apply(ctx) {
      ctx.provide("sessionController", { resolveAgent() { throw new Error("握手不应读取会话"); } });
      ctx.provide("sessions", { flush() { throw new Error("握手不应读取会话"); } });
      ctx.provide("tools", { guard() { return () => {}; } });
      ctx.provide("configEditor", { entries() { return []; } });
      ctx.provide("sessionQuery", { async readTitleSnapshots(ids) { return ids.map((id) => ({ sessionId: id, status: "fulfilled", value: { session: { id } } })); } });
    },
  });
}

test("P27 C-3 管理入口自动挂载：严格 panel、重复实例、拥有者交接与卸载清理", async () => {
  const 根 = new Context();
  const 网服纤维 = 根.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  const 连接纤维 = 根.plugin(连接模块, { trustedHosts: [] });
  const 服务纤维 = 装C3基础服务(根);
  let 管理1 = null;
  let 管理2 = null;
  try {
    await 睡(320);
    const 网服 = 根.get("webServer");
    const 起源 = 网服.getOrigin();
    const 端口 = Number(new URL(起源).port);
    assert.equal((await fetch(起源 + "/api/waybill/handshake")).status, 401, "未加载管理入口时不得自动挂载握手");
    assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 401);

    管理1 = 根.plugin(插件, { mode: "panel" });
    assert.equal(await 等C3条件(() => {
      const d = 宿主.取管理站摘要(根);
      return d.有路由 && d.有握手路由 && d.握手状态 === "mounted";
    }), true, "严格 mode: panel 管理入口注册成功后应自动挂载握手");
    const 站 = 宿主.取宿主登记表(根).管理站;
    const 拥有者1 = 站.拥有者;
    const 管理撤1 = 站.路由撤销;
    const 握手撤1 = 站.握手撤销;
    assert.ok(拥有者1);
    assert.equal(typeof 管理撤1, "function");
    assert.equal(typeof 握手撤1, "function");

    const 成功响应 = await fetch(起源 + "/api/waybill/handshake");
    assert.equal(成功响应.status, 200);
    assert.equal(await 成功响应.text(), '{"service":"dsh-waybill","protocol":1}');
    assert.ok(String(成功响应.headers.get("content-type")).startsWith("application/json"));
    assert.equal(成功响应.headers.get("cache-control"), "no-store");
    assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 401, "管理接口仍要求 required 鉴权");
    assert.equal((await fetch(起源 + "/api/waybill/handshake?x=1")).status, 400);
    assert.equal((await fetch(起源 + "/api/waybill/handshake/extra")).status, 401);

    // 重复实例：不重复注册握手或管理路由
    管理2 = 根.plugin(插件, { mode: "panel" });
    assert.equal(await 等C3条件(() => 站.成员们.size === 2), true);
    assert.equal(站.拥有者, 拥有者1, "原拥有者保持");
    assert.equal(站.路由撤销, 管理撤1, "重复实例不得重复注册管理路由");
    assert.equal(站.握手撤销, 握手撤1, "重复实例不得重复注册握手路由");
    assert.equal(站.握手状态, "mounted");
    assert.equal((await fetch(起源 + "/api/waybill/handshake")).status, 200);
    assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 401);

    // 拥有者卸载：旧路由撤销，接管者重新注册管理与握手
    await 管理1.dispose();
    管理1 = null;
    assert.equal(await 等C3条件(() => (
      站.成员们.size === 1 && 站.拥有者 && 站.拥有者 !== 拥有者1
      && typeof 站.路由撤销 === "function" && 站.路由撤销 !== 管理撤1
      && typeof 站.握手撤销 === "function" && 站.握手撤销 !== 握手撤1
      && 站.握手状态 === "mounted"
    )), true, "拥有者交接后应由新拥有者重新注册管理路由与握手");
    const 拥有者2 = 站.拥有者;
    assert.ok(拥有者2 && 拥有者2 !== 拥有者1);
    assert.equal((await fetch(起源 + "/api/waybill/handshake")).status, 200, "交接后握手应继续可用");
    assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 401, "交接后管理鉴权不变");

    // 最后成员卸载：撤销管理与握手，恢复受保护状态
    await 管理2.dispose();
    管理2 = null;
    assert.equal(await 等C3条件(() => {
      const d = 宿主.取管理站摘要(根);
      return d.成员数 === 0 && !d.有路由 && !d.有握手路由 && d.握手状态 === null;
    }), true, "最后成员卸载后应清理管理路由与握手路由");
    assert.equal(站.握手撤销, null);
    assert.equal((await fetch(起源 + "/api/waybill/handshake")).status, 401, "卸载后握手恢复 /api required");
    assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 401);
  } finally {
    try { await 管理1?.dispose(); } catch { /* ignore */ }
    try { await 管理2?.dispose(); } catch { /* ignore */ }
    try { await 连接纤维.dispose(); } catch { /* ignore */ }
    try { await 网服纤维.dispose(); } catch { /* ignore */ }
    try { await 服务纤维.dispose(); } catch { /* ignore */ }
    try { await 停根(根); } catch { /* ignore */ }
    await 睡(120);
  }
});

test("P28 C-3 路由冲突：握手失败不影响管理接口，管理冲突恢复后再挂载握手", async () => {
  // 1) 握手路由被占用：仅停用握手，管理接口继续工作；下一次接管时重试
  {
    const 根 = new Context();
    const 网服纤维 = 根.plugin(WebServer, { host: "127.0.0.1", port: 0 });
    const 连接纤维 = 根.plugin(连接模块, { trustedHosts: [] });
    const 服务纤维 = 装C3基础服务(根);
    let 外国撤 = null;
    let 管理1 = null;
    let 管理2 = null;
    try {
      await 睡(320);
      const 网服 = 根.get("webServer");
      const 起源 = 网服.getOrigin();
      外国撤 = 网服.register({
        kind: "exact", path: "/api/waybill/handshake", auth: "anonymous",
        handler(req, res) { res.statusCode = 418; res.end("foreign-handshake-placeholder"); },
      });
      管理1 = 根.plugin(插件, { mode: "panel" });
      assert.equal(await 等C3条件(() => {
        const d = 宿主.取管理站摘要(根);
        return d.有路由 && d.握手状态 === "failed";
      }), true, "管理路由成功而握手冲突时应标记失败");
      const 站 = 宿主.取宿主登记表(根).管理站;
      assert.equal(宿主.取管理站摘要(根).有握手路由, false, "冲突不得记为握手注册成功");
      assert.equal(站.握手撤销, null);
      assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 401, "握手冲突不得影响管理接口");
      const 外国响应 = await fetch(起源 + "/api/waybill/handshake");
      assert.equal(外国响应.status, 418, "不得覆盖其他插件占位路由");
      assert.equal(await 外国响应.text(), "foreign-handshake-placeholder");
      await 睡(250);
      assert.equal(站.握手状态, "failed", "握手冲突不得新增轮询重试");
      assert.equal(站.握手撤销, null);

      // 第二个实例加入但不触发重试；移除占位并交接拥有者后重试成功
      管理2 = 根.plugin(插件, { mode: "panel" });
      assert.equal(await 等C3条件(() => 站.成员们.size === 2), true);
      assert.equal(站.握手状态, "failed");
      外国撤();
      外国撤 = null;
      await 睡(120);
      assert.equal(宿主.取管理站摘要(根).有握手路由, false, "非接管事件不得自动轮询握手");
      await 管理1.dispose();
      管理1 = null;
      assert.equal(await 等C3条件(() => {
        const d = 宿主.取管理站摘要(根);
        return d.有握手路由 && d.握手状态 === "mounted";
      }), true, "下一次管理入口接管时应重新尝试挂载握手");
      assert.equal((await fetch(起源 + "/api/waybill/handshake")).status, 200);
      assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 401);
    } finally {
      try { if (typeof 外国撤 === "function") 外国撤(); } catch { /* ignore */ }
      try { await 管理1?.dispose(); } catch { /* ignore */ }
      try { await 管理2?.dispose(); } catch { /* ignore */ }
      try { await 连接纤维.dispose(); } catch { /* ignore */ }
      try { await 网服纤维.dispose(); } catch { /* ignore */ }
      try { await 服务纤维.dispose(); } catch { /* ignore */ }
      try { await 停根(根); } catch { /* ignore */ }
      await 睡(120);
    }
  }
  // 2) 管理路由冲突：保持原有退避恢复，恢复后再挂载握手
  {
    const 根 = new Context();
    const 网服纤维 = 根.plugin(WebServer, { host: "127.0.0.1", port: 0 });
    const 连接纤维 = 根.plugin(连接模块, { trustedHosts: [] });
    const 服务纤维 = 装C3基础服务(根);
    let 外国管理撤 = null;
    let 管理 = null;
    try {
      await 睡(320);
      const 网服 = 根.get("webServer");
      const 起源 = 网服.getOrigin();
      外国管理撤 = 网服.register({
        kind: "prefix", path: "/api/waybill/v1", auth: "anonymous",
        handler(req, res) { res.statusCode = 418; res.end("foreign-management-placeholder"); },
      });
      管理 = 根.plugin(插件, { mode: "panel" });
      assert.equal(await 等C3条件(() => 宿主.取管理站摘要(根).成员数 === 1), true);
      const 站 = 宿主.取宿主登记表(根).管理站;
      assert.equal(宿主.取管理站摘要(根).有路由, false, "管理路由冲突时不得宣称已持有");
      assert.equal(宿主.取管理站摘要(根).有握手路由, false, "管理路由未成功时不得挂载握手");
      assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 418, "不得覆盖外部管理占位路由");
      assert.equal((await fetch(起源 + "/api/waybill/handshake")).status, 401, "管理未注册时握手保持受保护");
      assert.equal(站.握手状态, null);
      外国管理撤();
      外国管理撤 = null;
      assert.equal(await 等C3条件(() => {
        const d = 宿主.取管理站摘要(根);
        return d.有路由 && d.有握手路由 && d.握手状态 === "mounted";
      }, 3500), true, "管理冲突退避恢复后应挂载握手");
      assert.equal((await fetch(起源 + "/api/waybill/handshake")).status, 200);
      assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 401);
    } finally {
      try { if (typeof 外国管理撤 === "function") 外国管理撤(); } catch { /* ignore */ }
      try { await 管理?.dispose(); } catch { /* ignore */ }
      try { await 连接纤维.dispose(); } catch { /* ignore */ }
      try { await 网服纤维.dispose(); } catch { /* ignore */ }
      try { await 服务纤维.dispose(); } catch { /* ignore */ }
      try { await 停根(根); } catch { /* ignore */ }
      await 睡(120);
    }
  }
});

test("P29 C-3 服务替换：旧握手路由撤销，新 WebServer 自动重新挂载", async () => {
  const 根 = new Context();
  const 连接纤维 = 根.plugin(连接模块, { trustedHosts: [] });
  const 服务纤维 = 装C3基础服务(根);
  let 网服1 = null;
  let 网服2 = null;
  let 管理 = null;
  try {
    await 睡(40);
    网服1 = 根.plugin(WebServer, { host: "127.0.0.1", port: 0 });
    await 睡(320);
    const 旧代理 = 根.get("webServer");
    const 旧起源 = 旧代理.getOrigin();
    const 旧原对象 = 旧代理[Symbol.for("cordis.original")];
    管理 = 根.plugin(插件, { mode: "panel" });
    assert.equal(await 等C3条件(() => {
      const d = 宿主.取管理站摘要(根);
      return d.有路由 && d.有握手路由 && d.握手状态 === "mounted";
    }), true, "新服务启动后面板应自动挂载握手");
    assert.equal((await fetch(旧起源 + "/api/waybill/handshake")).status, 200);
    assert.equal(旧原对象.exact.has("/api/waybill/handshake"), true);

    // 撤销旧 WebServer 服务，随后在同根上提供新 WebServer 服务
    await 网服1.dispose();
    网服1 = null;
    assert.equal(await 等C3条件(() => {
      const d = 宿主.取管理站摘要(根);
      return d.成员数 === 0 && !d.有路由 && !d.有握手路由;
    }, 2500), true, "旧服务撤销时应清理管理成员与握手路由");
    assert.equal(旧原对象.exact.has("/api/waybill/handshake"), false, "旧服务上的握手路由应被撤销");
    assert.equal(旧原对象.prefixes.has("/api/waybill/v1"), false, "旧服务上的管理路由应被撤销");

    网服2 = 根.plugin(WebServer, { host: "127.0.0.1", port: 0 });
    await 睡(320);
    const 新代理 = 根.get("webServer");
    const 新起源 = 新代理.getOrigin();
    assert.notEqual(新代理[Symbol.for("cordis.original")], 旧原对象, "系统可能复用旧端口，应核对服务实例");
    assert.equal(await 等C3条件(() => {
      const d = 宿主.取管理站摘要(根);
      return d.成员数 === 1 && d.有路由 && d.有握手路由 && d.握手状态 === "mounted";
    }, 3500), true, "服务替换后应在新的 WebServer 上重新挂载握手");
    assert.equal((await fetch(新起源 + "/api/waybill/handshake")).status, 200);
    assert.equal(await (await fetch(新起源 + "/api/waybill/handshake")).text(), '{"service":"dsh-waybill","protocol":1}');
    assert.equal((await fetch(新起源 + "/api/waybill/v1/overview")).status, 401);
    const 新原对象 = 新代理[Symbol.for("cordis.original")];
    assert.equal(新原对象.exact.has("/api/waybill/handshake"), true);
    assert.equal(新原对象.prefixes.has("/api/waybill/v1"), true);
  } finally {
    try { await 管理?.dispose(); } catch { /* ignore */ }
    try { await 网服1?.dispose(); } catch { /* ignore */ }
    try { await 网服2?.dispose(); } catch { /* ignore */ }
    try { await 连接纤维.dispose(); } catch { /* ignore */ }
    try { await 服务纤维.dispose(); } catch { /* ignore */ }
    try { await 停根(根); } catch { /* ignore */ }
    await 睡(150);
  }
});


test("P30 宿主未提供握手撤销函数时，不报告成功且残留回调不可用", () => {
  let 残留, 清理, 管理已撤 = false;
  const 服 = {
    host: "127.0.0.1", port: 34567, protocol: "http:",
    getOrigin() { return "http://127.0.0.1:34567"; },
    register(route) {
      if (route.kind === "prefix") return () => { 管理已撤 = true; };
      残留 = route.handler;
    },
  };
  const ctx = { get: (k) => k === "webServer" ? 服 : undefined, effect(fn) { 清理 = fn(); } };
  面板.应用管理入口(ctx, { mode: "panel" });
  try {
    const 站 = 宿主.取管理站摘要(ctx);
    assert.equal(站.有路由, true);
    assert.equal(站.有握手路由, false);
    assert.equal(站.握手状态, "failed");
    const 响应 = 造握手假响应();
    残留(造握手假请求(), 响应);
    assert.equal(响应.statusCode, 503);
    assert.equal(响应.body, "");
  } finally {
    清理();
  }
  assert.equal(管理已撤, true);
});

test("P31 等待标题时原 owner Peer 被释放，新 owner 不能接续旧请求", async () => {
  const 控制 = 造可控标题服务();
  const 环 = 起根({ 无Web: true, entries: [基础绑定("waybill-private")], 会话查询: 控制.服务 });
  const 网 = 环.根.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  const 连接 = 环.根.plugin(连接模块, { trustedHosts: [] });
  const 管理 = 环.根.plugin(插件, { mode: "panel" });
  let 当前;
  try {
    assert.ok(await 等C3条件(() => 宿主.取管理站摘要(环.根).有握手路由 && 环.根.get("connection")));
    const 起源 = 环.根.get("webServer").getOrigin();
    const 新建 = () => 环.根.get("connection").createPeer({ principal: { kind: "owner" } });
    环.根.get("connection.authentication").register({ authenticate: () => 当前 });
    当前 = 新建();
    const 获取 = (路径) => fetch(起源 + "/api/waybill/v1/" + 路径, { signal: AbortSignal.timeout(5000) });
    for (const 路径 of ["overview", "bindings/waybill-private"]) {
      控制.状态.挂起首轮 = true;
      控制.状态.调用 = 0;
      控制.状态.请求们.length = 0;
      const 在途 = 获取(路径);
      await 等待标题请求(控制);
      const 旧 = 当前;
      当前 = 新建();
      await 旧.dispose();
      const 查询 = 控制.状态.请求们[0];
      // 替身忽略取消。不能等到它返回才结束旧请求。
      const 响应 = await 在途;
      assert.equal(响应.status, 403, 路径);
      查询.resolve();
      assert.equal(响应.headers.get("cache-control"), "no-store");
      assert.ok(!(await 响应.text()).includes("waybill-private"));
      assert.equal(查询.signal.aborted, true);
      const 新请求 = await 获取(路径);
      assert.equal(新请求.status, 200);
      const 数据 = await 新请求.json();
      if (路径 === "overview") {
        assert.equal(数据.capabilities.handshake, true);
        assert.equal(数据.capabilities.dynamicBinding, false);
      }
    }
  } finally {
    for (const 查询 of 控制.状态.请求们) 查询.resolve();
    await 当前?.dispose();
    await 管理.dispose();
    await 连接.dispose();
    await 网.dispose();
    await 停根(环.根);
  }
});

test("P32 管理成员交接时撤销旧请求，拒绝旧路由重用，未失效的 owner 仍可从新路由读取", async () => {
  const 控制 = 造可控标题服务();
  控制.状态.挂起首轮 = true;
  const 环 = 起根({ entries: [基础绑定("waybill-private")], 会话查询: 控制.服务 });
  const 甲 = await 取路由(环);
  const 乙 = await 取路由(环);
  try {
    const 在途 = 发请求(甲.路, { url: "/api/waybill/v1/bindings/waybill-private" });
    await 等待标题请求(控制);
    await 甲.纤维.dispose();
    const 查询 = 控制.状态.请求们[0];
    查询.reject(new Error("已撤销的标题查询不得回退到详情"));
    const 旧 = await 在途;
    assert.equal(旧.status, 403);
    assert.ok(!旧.raw.includes("waybill-private"));
    assert.equal(查询.signal.aborted, true);
    assert.equal((await 发请求(甲.路)).status, 403);
    assert.equal(控制.状态.调用, 1);
    const 新路 = 环.网服.路由们.get("prefix /api/waybill/v1").handler;
    assert.equal((await 发请求(新路)).status, 200);
    assert.equal((await 发请求(新路, { peer: { ...所有者, signal: AbortSignal.abort() } })).status, 403);
    assert.equal(控制.状态.调用, 2);
  } finally {
    for (const 查询 of 控制.状态.请求们) 查询.resolve();
    await 乙.纤维.dispose();
    await 停根(环.根);
  }
});

test("P33 真实 Peer 断开后拒绝迟到回复，重建同名 Peer 或 owner 不能接续授权", { timeout: 10000 }, async () => {
  const 环 = 起根({ 无Web: true });
  const 网 = 环.根.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  const 连接 = 环.根.plugin(连接模块, { trustedHosts: [] });
  const 在途 = Promise.withResolvers();
  const 身份 = {};
  const 确认 = new Map();
  const 域 = 创建调用授权域({
    识别: () => 身份, // 故意复用同一身份，仍须逐个比较发起请求的 Peer
    消费确认(引用) { const 记录 = 确认.get(引用); 确认.delete(引用); return 记录; },
    核验范围: () => true, 已安全收尾: () => true,
  });
  try {
    assert.ok(await 等C3条件(() => 环.根.get("connection")));
    const 服务 = 环.根.get("connection");
    const 新建 = () => 服务.createPeer({ principal: { kind: "waybill-client", name: "相同" }, interactions: "none" });
    const 甲 = 新建(), 乙 = 新建();
    function 授权(peer) {
      const 引用 = {};
      确认.set(引用, { peer, 身份, sessionId: "target", actions: ["result"], expiresAt: Date.now() + 60000 });
      return 域.管理.生效(引用);
    }
    assert.equal(授权(服务.browserPeer), null);
    const 旧 = 授权(甲);
    assert.ok(旧);
    assert.deepEqual(await 域.执行(甲, 旧, "result", () => 42), { ok: true, value: 42 });
    for (const peer of [服务.browserPeer, 乙, { ...甲 }]) {
      assert.deepEqual(await 域.执行(peer, 旧, "result", () => 42), { ok: false });
    }
    let 信号;
    const 等待 = 域.执行(甲, 旧, "result", (_, signal) => { 信号 = signal; return 在途.promise; });
    await 甲.dispose();
    assert.equal(信号.aborted, true);
    assert.deepEqual(await 等待, { ok: false });
    assert.equal(域.管理.释放(旧), false);
    在途.resolve("迟到数据");
    await 睡(0);
    assert.equal(域.管理.释放(旧), true);
    assert.equal(授权(甲), null);
    const 新 = 授权(乙);
    assert.ok(新);
    assert.deepEqual(await 域.执行(乙, 旧, "result", () => 42), { ok: false });
    assert.deepEqual(await 域.执行(乙, 新, "result", () => 43), { ok: true, value: 43 });
    await 乙.dispose();
  } finally {
    在途.resolve();
    域.管理.关闭();
    await 连接.dispose();
    await 网.dispose();
    await 停根(环.根);
  }
});

function 握手HTTP请求(端口, 选项 = {}) {
  return new Promise((resolve, reject) => {
    const req = 发起HTTP({
      host: "127.0.0.1", port: 端口,
      method: 选项.method || "GET",
      path: 选项.path === undefined ? "/api/waybill/handshake" : 选项.path,
      headers: 选项.headers || {},
    }, (res) => {
      const 块们 = [];
      res.on("data", (c) => 块们.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(块们).toString("utf8"),
      }));
    });
    req.on("error", reject);
    if (选项.body !== undefined) req.write(选项.body);
    req.end();
  });
}

function 造握手假响应() {
  const 结果 = {
    statusCode: 200, headers: {}, body: "", headersSent: false, destroyed: false,
    writeHead(code, h) { this.statusCode = code; for (const k of Object.keys(h || {})) this.headers[k.toLowerCase()] = h[k]; this.headersSent = true; },
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    end(v) { this.body = v === undefined ? "" : String(v); this.headersSent = true; },
  };
  return 结果;
}

function 造握手假请求(覆盖 = {}) {
  const 端口 = 覆盖.port === undefined ? 34567 : 覆盖.port;
  return {
    method: 覆盖.method === undefined ? "GET" : 覆盖.method,
    url: 覆盖.url === undefined ? "/api/waybill/handshake" : 覆盖.url,
    headers: 覆盖.headers === undefined ? { host: "127.0.0.1:" + 端口 } : 覆盖.headers,
    socket: 覆盖.socket === undefined
      ? { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1", localPort: 端口 }
      : 覆盖.socket,
  };
}

test("P25 本机握手：真实 Cordis/WebServer/client-connection 的精确路由、拒绝、撤销与管理接口隔离", async () => {
  const 根 = new Context();
  const 网服纤维 = 根.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  const 连接纤维 = 根.plugin(连接模块, { trustedHosts: [] });
  let 管理占位撤 = null;
  let 撤握手 = null;
  try {
    await 睡(320);
    const 网服 = 根.get("webServer");
    assert.ok(网服 && typeof 网服.getOrigin === "function", "真实 WebServer 应已启动");
    assert.equal(网服.host, "127.0.0.1");
    assert.equal(网服.protocol, "http:");
    const 起源 = 网服.getOrigin();
    const 端口 = Number(new URL(起源).port);
    assert.ok(端口 > 0);

    // 显式注册用例不启动会自动挂载握手的管理面板；用受保护模拟管理路由验证隔离。
    管理占位撤 = 网服.register({
      kind: "prefix", path: "/api/waybill/v1", auth: "required",
      handler(req, res) { res.statusCode = 200; res.end("protected-management-fixture"); },
    });

    // 未显式注册：握手路径和受保护管理路径都落到 required 路由，为 401
    assert.equal((await fetch(起源 + "/api/waybill/handshake")).status, 401);
    assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 401, "管理接口未认证应为 401");

    // 显式注册
    撤握手 = 宿主.注册本机握手路由(网服);
    assert.equal(typeof 撤握手, "function");

    for (const 方式 of ["fetch", "http"]) {
      const 响应 = 方式 === "fetch"
        ? await fetch(起源 + "/api/waybill/handshake")
        : await 握手HTTP请求(端口, {});
      const 正文 = 方式 === "fetch" ? await 响应.text() : 响应.body;
      assert.equal(响应.status, 200, 方式 + " 合法本机直连应返回 200");
      assert.equal(正文, '{"service":"dsh-waybill","protocol":1}');
      const 类型 = 方式 === "fetch" ? 响应.headers.get("content-type") : 响应.headers["content-type"];
      const 缓存 = 方式 === "fetch" ? 响应.headers.get("cache-control") : 响应.headers["cache-control"];
      assert.ok(String(类型).startsWith("application/json"), "应设置 JSON 类型");
      assert.equal(缓存, "no-store");
    }

    // 允许清单内的常见客户端请求头组合应兼容
    for (const [说明, 头们] of [
      ["Node HTTP", { connection: "close" }],
      ["Node 原生 fetch", { accept: "*/*", "accept-language": "*", "accept-encoding": "gzip, deflate", "sec-fetch-mode": "cors", "user-agent": "node" }],
      ["Python urllib", { "accept-encoding": "identity", "user-agent": "Python-urllib/3.12", connection: "close" }],
      ["Python http.client", { "accept-encoding": "identity" }],
    ]) {
      const 兼容请求 = await 握手HTTP请求(端口, { headers: 头们 });
      assert.equal(兼容请求.status, 200, 说明 + " 常见头组合应允许");
      assert.equal(兼容请求.body, '{"service":"dsh-waybill","protocol":1}');
    }

    // 与管理接口、额外子路径、查询串、方法及浏览器/转发/凭据请求隔离
    assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 401, "握手不得放宽管理接口鉴权");
    assert.equal((await fetch(起源 + "/api/waybill/handshake/extra")).status, 401, "精确路由之外的子路径不得匹配握手");
    assert.equal((await fetch(起源 + "/api/waybill/v1/extra")).status, 401);
    const 查询响应 = await fetch(起源 + "/api/waybill/handshake?x=1");
    assert.equal(查询响应.status, 400, "拒绝查询串");
    assert.equal(await 查询响应.text(), "", "拒绝响应不回显输入或环境信息");
    assert.equal((await fetch(起源 + "/api/waybill/handshake", { method: "POST" })).status, 405, "只允许 GET");
    assert.equal((await fetch(起源 + "/api/waybill/handshake", { headers: { origin: 起源 } })).status, 403, "同源浏览器来源也拒绝");
    assert.equal((await fetch(起源 + "/api/waybill/handshake", { headers: { origin: "http://example.invalid" } })).status, 403, "跨来源拒绝");
    assert.equal((await fetch(起源 + "/api/waybill/handshake", { headers: { authorization: "Bearer secret" } })).status, 403, "拒绝携带凭据");
    assert.equal((await fetch(起源 + "/api/waybill/handshake", { headers: { cookie: "sid=secret" } })).status, 403, "拒绝 Cookie");
    assert.equal((await fetch(起源 + "/api/waybill/handshake", { headers: { "x-forwarded-for": "127.0.0.1" } })).status, 403, "拒绝转发头");
    assert.equal((await fetch(起源 + "/api/waybill/handshake", { headers: { forwarded: "for=127.0.0.1" } })).status, 403, "拒绝 Forwarded");
    for (const [名, 值] of [
      ["X-Access-Key", "SECRET-ACCESS-MARKER"],
      ["X-Session-Id", "SECRET-SESSION-MARKER"],
      ["X-Original-URL", "/SECRET-ORIGINAL-URL"],
      ["X-Unknown-Header", "SECRET-UNKNOWN-MARKER"],
    ]) {
      const 未知头响应 = await fetch(起源 + "/api/waybill/handshake", { headers: { [名]: 值 } });
      assert.equal(未知头响应.status, 403, "默认拒绝未知头：" + 名);
      assert.equal(await 未知头响应.text(), "", "未知头拒绝不回显输入：" + 名);
    }
    const 错误Host = await 握手HTTP请求(端口, { headers: { host: "localhost:" + 端口 } });
    assert.equal(错误Host.status, 403, "Host 不匹配应拒绝");
    const 带体请求 = await 握手HTTP请求(端口, { headers: { "content-length": "1" }, body: "x" });
    assert.equal(带体请求.status, 400, "拒绝请求体");
    assert.equal(带体请求.body, "");
    const 分块请求 = await 握手HTTP请求(端口, {
      headers: { "transfer-encoding": "chunked" },
      body: "x",
    });
    assert.equal(分块请求.status, 400, "拒绝分块请求体");
    assert.equal(分块请求.body, "");
    assert.equal(分块请求.headers["cache-control"], "no-store");
    assert.equal((await 握手HTTP请求(端口, { headers: { "content-length": "0" } })).status, 200, "无请求体仍允许");

    // 撤销后恢复受保护状态，管理接口不变
    撤握手();
    撤握手 = null;
    await 睡(30);
    assert.equal((await fetch(起源 + "/api/waybill/handshake")).status, 401, "撤销后应恢复 /api 的 required 鉴权");
    assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 401, "撤销握手不影响管理接口");
  } finally {
    try { if (typeof 撤握手 === "function") 撤握手(); } catch { /* ignore */ }
    try { if (typeof 管理占位撤 === "function") 管理占位撤(); } catch { /* ignore */ }
    try { await 连接纤维.dispose(); } catch { /* ignore */ }
    try { await 网服纤维.dispose(); } catch { /* ignore */ }
    try { await 停根(根); } catch { /* ignore */ }
    await 睡(120);
  }
});

test("P26 本机握手处理器：非本机测试替身与请求格式拒绝规则", async () => {
  const 注册路由 = [];
  const 假服 = {
    host: "127.0.0.1", protocol: "http:", port: 34567,
    getOrigin() { return "http://127.0.0.1:34567"; },
    register(route) { 注册路由.push(route); let 已撤 = false; return () => { if (已撤) return; 已撤 = true; 注册路由.splice(注册路由.indexOf(route), 1); }; },
  };
  const 撤 = 宿主.注册本机握手路由(假服);
  assert.equal(注册路由.length, 1);
  assert.equal(注册路由[0].kind, "exact");
  assert.equal(注册路由[0].path, "/api/waybill/handshake");
  assert.equal(注册路由[0].auth, "anonymous");
  const 处理 = 注册路由[0].handler;
  const 调用 = (覆盖) => {
    const 响应 = 造握手假响应();
    const 请求 = 造握手假请求(覆盖);
    处理(请求, 响应);
    return 响应;
  };
  try {
    let 响应 = 调用({});
    assert.equal(响应.statusCode, 200);
    assert.equal(响应.body, '{"service":"dsh-waybill","protocol":1}');
    assert.equal(响应.headers["cache-control"], "no-store");
    assert.ok(响应.headers["content-type"].startsWith("application/json"));
    // Node 直连 fetch 的 sec-fetch-mode: cors 单独出现应放行
    assert.equal(调用({ headers: { host: "127.0.0.1:34567", "sec-fetch-mode": "cors", "user-agent": "node" } }).statusCode, 200);
    for (const [说明, 头们] of [
      ["Node HTTP 默认头", { host: "127.0.0.1:34567" }],
      ["Node HTTP Connection", { host: "127.0.0.1:34567", connection: "close" }],
      ["Node 原生 fetch", { host: "127.0.0.1:34567", connection: "keep-alive", accept: "*/*", "accept-language": "*", "accept-encoding": "gzip, deflate", "sec-fetch-mode": "cors", "user-agent": "node" }],
      ["Python urllib", { host: "127.0.0.1:34567", "accept-encoding": "identity", "user-agent": "Python-urllib/3.12", connection: "close" }],
      ["Python http.client", { host: "127.0.0.1:34567", "accept-encoding": "identity" }],
      ["零 Content-Length", { host: "127.0.0.1:34567", "content-length": "0" }],
    ]) {
      assert.equal(调用({ headers: 头们 }).statusCode, 200, 说明 + " 应允许");
    }

    const 拒绝们 = [
      [{ socket: { localAddress: "127.0.0.1", remoteAddress: "192.0.2.10", localPort: 34567 } }, 403, "远端非本机"],
      [{ socket: { localAddress: "127.0.0.1", remoteAddress: "::1", localPort: 34567 } }, 403, "IPv6 回环不属已确认服务"],
      [{ socket: { localAddress: "0.0.0.0", remoteAddress: "127.0.0.1", localPort: 34567 } }, 403, "监听地址不一致"],
      [{ socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1", localPort: 34568 } }, 403, "端口不一致"],
      [{ headers: { host: "localhost:34567" } }, 403, "Host 名称不匹配"],
      [{ headers: { host: "127.0.0.1:34568" } }, 403, "Host 端口不匹配"],
      [{ headers: {} }, 403, "缺少 Host"],
      [{ headers: { host: "127.0.0.1:34567", origin: "http://127.0.0.1:34567" } }, 403, "同源浏览器来源"],
      [{ headers: { host: "127.0.0.1:34567", referer: "http://127.0.0.1:34567/" } }, 403, "Referer"],
      [{ headers: { host: "127.0.0.1:34567", "sec-fetch-site": "same-origin" } }, 403, "浏览器 Sec-Fetch-Site"],
      [{ headers: { host: "127.0.0.1:34567", "sec-fetch-dest": "empty" } }, 403, "浏览器 Sec-Fetch-Dest"],
      [{ headers: { host: "127.0.0.1:34567", "sec-fetch-mode": "navigate" } }, 403, "非 cors 的 Sec-Fetch-Mode"],
      [{ headers: { host: "127.0.0.1:34567", "sec-fetch-mode": "cors" } }, 403, "非 Node fetch 的 Sec-Fetch-Mode"],
      [{ headers: { host: "127.0.0.1:34567", "sec-ch-ua": "\"Chromium\"" } }, 403, "Client Hints 浏览器标记"],
      [{ headers: { host: "127.0.0.1:34567", "x-forwarded-for": "SECRET-MARKER" } }, 403, "转发头"],
      [{ headers: { host: "127.0.0.1:34567", forwarded: "for=SECRET-MARKER" } }, 403, "Forwarded 头"],
      [{ headers: { host: "127.0.0.1:34567", via: "proxy" } }, 403, "Via 头"],
      [{ headers: { host: "127.0.0.1:34567", "x-real-ip": "127.0.0.1" } }, 403, "真实 IP 头"],
      [{ headers: { host: "127.0.0.1:34567", authorization: "Bearer SECRET-MARKER" } }, 403, "Authorization"],
      [{ headers: { host: "127.0.0.1:34567", cookie: "sid=SECRET-MARKER" } }, 403, "Cookie"],
      [{ headers: { host: "127.0.0.1:34567", "x-api-key": "SECRET-MARKER" } }, 403, "API Key"],
      [{ headers: { host: "127.0.0.1:34567", "x-secret-token": "SECRET-MARKER" } }, 403, "Token 头"],
      [{ headers: { host: "127.0.0.1:34567", "x-dsh-auth": "SECRET-MARKER" } }, 403, "Auth 头"],
      [{ headers: { host: "127.0.0.1:34567", "X-Access-Key": "SECRET-MARKER" } }, 403, "X-Access-Key 未知头"],
      [{ headers: { host: "127.0.0.1:34567", "X-Session-Id": "SECRET-MARKER" } }, 403, "X-Session-Id 未知头"],
      [{ headers: { host: "127.0.0.1:34567", "X-Original-URL": "/SECRET-MARKER" } }, 403, "X-Original-URL 未知头"],
      [{ headers: { host: "127.0.0.1:34567", "X-Unknown-Header": "SECRET-MARKER" } }, 403, "其他未知头"],
      [{ headers: { host: "127.0.0.1:34567", "x-custom": "SECRET-MARKER" } }, 403, "自定义未知头"],
      [{ headers: { host: "127.0.0.1:34567", "content-type": "text/plain" } }, 403, "未在允许清单的 Content-Type"],
      [{ url: "/api/waybill/handshake?x=1" }, 400, "查询串"],
      [{ url: "http://127.0.0.1:34567/api/waybill/handshake" }, 400, "绝对形式请求目标"],
      [{ method: "POST" }, 405, "POST 方法"],
      [{ method: "HEAD" }, 405, "HEAD 方法"],
      [{ headers: { host: "127.0.0.1:34567", "content-length": "1" } }, 400, "声明请求体"],
      [{ headers: { host: "127.0.0.1:34567", "transfer-encoding": "chunked" } }, 400, "分块请求体"],
      [{ headers: { host: "127.0.0.1:34567", expect: "100-continue" } }, 400, "Expect 请求体"],
      [{ headers: { host: "127.0.0.1:34567", "content-length": "bad" } }, 400, "非法长度"],
      [{ headers: null }, 403, "缺少请求头对象"],
      [{ headers: { Host: "127.0.0.1:34567" } }, 0, "大小写 Host 需兼容 Node 风格"] ,
    ];
    for (const [覆盖, 期望状态, 说明] of 拒绝们) {
      if (期望状态 === 0) {
        // 大小写混合的头在 Node 中通常已规范化；当前规范化允许唯一键转小写，应成功。
        assert.equal(调用(覆盖).statusCode, 200, 说明);
        continue;
      }
      const 结果 = 调用(覆盖);
      assert.equal(结果.statusCode, 期望状态, 说明);
      if (期望状态 >= 400) {
        assert.equal(结果.body, "", 说明 + " 不应回显输入");
        assert.equal(结果.headers["cache-control"], "no-store");
      }
    }
    // 未确认或非回环/非 HTTP/未监听服务：不注册
    for (const 不适用 of [
      { host: "0.0.0.0", protocol: "http:", port: 1, getOrigin() { return "http://0.0.0.0:1"; }, register() { throw new Error("不应注册"); } },
      { host: "::1", protocol: "http:", port: 1, getOrigin() { return "http://[::1]:1"; }, register() { throw new Error("不应注册"); } },
      { host: "127.0.0.1", protocol: "https:", port: 1, getOrigin() { return "http://127.0.0.1:1"; }, register() { throw new Error("不应注册"); } },
      { host: "127.0.0.1", protocol: "http:", port: undefined, getOrigin() { throw new Error("尚未监听"); }, register() { throw new Error("不应注册"); } },
      { host: "127.0.0.1", protocol: "http:", port: 1, getOrigin() { return "http://127.0.0.1:2"; }, register() { throw new Error("不应注册"); } },
    ]) {
      const 空撤 = 宿主.注册本机握手路由(不适用);
      assert.equal(typeof 空撤, "function");
      空撤();
    }
  } finally {
    撤();
  }
  assert.equal(注册路由.length, 0);
});


test("P24 真实 Cordis/WebServer：服务代理身份归一化下的退避、告警去重、恢复与非拥有者路由保持", async () => {
  const 根 = new Context();
  const 网服纤维 = 根.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  let 注销1 = null;
  let 注销2 = null;
  let 外部撤 = null;
  let 关听众 = null;
  let 原注册 = null;
  let 原方法 = null;
  let 原对象 = null;
  try {
    await 睡(250);
    const 代理甲 = 根.get("webServer");
    const 代理乙 = 根.get("webServer");
    assert.ok(代理甲 && 代理乙, "真实 WebServer 应已启动");
    assert.notEqual(代理甲, 代理乙, "真实 Cordis 每次获取服务代理应为不同对象");
    const 符号 = Symbol.for("cordis.original");
    assert.equal(代理甲[符号], 代理乙[符号], "代理底层应指向同一个真实服务对象");
    原对象 = 代理甲[符号];
    assert.equal(typeof 原对象.register, "function");
    const 起源 = 代理甲.getOrigin();

    // 外部插件路由占用相同前缀
    外部撤 = 代理甲.register({
      kind: "prefix", path: "/api/waybill/v1", auth: "anonymous",
      handler(req, res) { res.statusCode = 204; res.end(); },
    });
    assert.equal(typeof 外部撤, "function");

    // 统计管理入口实际注册尝试次数（实际注册仍走原服务代理）
    原方法 = 原对象.register;
    原注册 = 原方法.bind(原对象);
    let 注册次数 = 0;
    原对象.register = function (...args) {
      注册次数 += 1;
      return 原注册(...args);
    };

    const 告警们 = [];
    const 记 = (级别, 文字) => { if (级别 === "warn") 告警们.push(文字); };
    const 处理 = (req, res) => { res.statusCode = 200; res.end("waybill-panel-ok"); };
    const 成员1 = { 标记: Symbol("m1"), 取网服: () => 根.get("webServer"), 处理, 记 };
    注销1 = 宿主.加入管理成员(根, 成员1);

    // 冲突持续 2.6 秒（超过原 20×100ms 窗口）
    await 睡(2600);
    const 站 = 宿主.取宿主登记表(根).管理站;
    assert.equal(注册次数 >= 4 && 注册次数 <= 8, true, "真实服务上的退避注册次数应有限且进入低频：" + 注册次数);
    assert.equal(告警们.length, 1, "同一真实服务的持续冲突应只告警一次：" + 告警们.length);
    assert.ok(站.重试计数 > 1, "同一服务持续冲突时退避计数不得被代理身份误判反复清零：" + 站.重试计数);
    assert.equal(宿主.取管理站摘要(根).成员数, 1);
    assert.ok(站.重试, "冲突期间应保留一个重试定时器");
    const 外部占位路由 = 原对象.prefixes.get("/api/waybill/v1");
    assert.ok(外部占位路由, "冲突期间应保持外部路由");
    // 非拥有者存在且路由已恢复前，外部路由响应保持 204
    assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 204);

    // 解除冲突：不增删成员，自动恢复；随后验证权限校验与非拥有者增删不更换路由
    外部撤();
    外部撤 = null;
    const 恢复条件 = async () => {
      for (let i = 0; i < 80; i++) {
        const 现有 = 原对象.prefixes.get("/api/waybill/v1");
        if (现有 && 现有 !== 外部占位路由 && 现有.auth === "required") return 现有;
        await 睡(25);
      }
      return null;
    };
    const 恢复路由 = await 恢复条件();
    assert.ok(恢复路由, "真实服务冲突解除后应自动恢复注册");
    assert.equal(告警们.length, 1, "冲突期间仍只应有一次告警");
    assert.equal(站.重试, null, "注册成功后应清理重试定时器");
    assert.equal(注册次数 >= 5 && 注册次数 <= 10, true, "自动恢复应只增加一次成功注册尝试：" + 注册次数);
    const 恢复后注册数 = 注册次数;
    // 建立 owner 授权以通过真实 WebServer auth required
    const 允许 = {
      kind: "allow",
      peer: {
        id: "p-b61", principal: { kind: "owner" }, signal: new AbortController().signal,
        interactions: "none", answers: false, dispose: async () => {}, ctx: 根,
      },
    };
    关听众 = 根.on("webserver/authorize", () => 允许);
    const 恢复后响应 = await fetch(起源 + "/api/waybill/v1/overview");
    assert.equal(恢复后响应.status, 200);
    assert.equal(await 恢复后响应.text(), "waybill-panel-ok");
    const 恢复路由引用 = 原对象.prefixes.get("/api/waybill/v1");

    // 新增非拥有者：已有有效路由不得被撤销重注册
    注销2 = 宿主.加入管理成员(根, { 标记: Symbol("m2"), 取网服: () => 根.get("webServer"), 处理, 记 });
    assert.equal(注册次数, 恢复后注册数, "新增非拥有者不得重复注册路由");
    assert.equal(原对象.prefixes.get("/api/waybill/v1"), 恢复路由引用, "新增非拥有者不得替换已有路由");
    assert.equal(宿主.取管理站摘要(根).成员数, 2);
    assert.equal((await fetch(起源 + "/api/waybill/v1/overview")).status, 200);

    // 移除非拥有者：已有有效路由保持，不撤销重注册
    注销2();
    注销2 = null;
    assert.equal(注册次数, 恢复后注册数, "移除非拥有者不得重新注册路由");
    assert.equal(原对象.prefixes.get("/api/waybill/v1"), 恢复路由引用, "移除非拥有者不得撤销或替换已有路由");
    assert.equal(宿主.取管理站摘要(根).成员数, 1);
    const 保持响应 = await fetch(起源 + "/api/waybill/v1/overview");
    assert.equal(保持响应.status, 200);
    assert.equal(await 保持响应.text(), "waybill-panel-ok");
  } finally {
    try { if (typeof 关听众 === "function") 关听众(); else 关听众?.dispose?.(); } catch { /* ignore */ }
    if (原对象 && 原方法) { try { 原对象.register = 原方法; } catch { /* ignore */ } }
    try { if (外部撤) 外部撤(); } catch { /* ignore */ }
    try { if (注销2) 注销2(); } catch { /* ignore */ }
    try { if (注销1) 注销1(); } catch { /* ignore */ }
    try { await 网服纤维.dispose(); } catch { /* ignore */ }
    try { await 停根(根); } catch { /* ignore */ }
    await 睡(120);
  }
});


function 造可冲突网服() {
  const 路由们 = new Map();
  const 记录 = { 注册次数: 0 };
  const 网服 = {
    路由们, 记录,
    register(route) {
      记录.注册次数 += 1;
      const key = route.kind + " " + route.path;
      if (路由们.has(key)) throw new Error("duplicate route");
      路由们.set(key, route);
      let 已撤 = false;
      return () => {
        if (已撤) return;
        已撤 = true;
        if (路由们.get(key) === route) 路由们.delete(key);
      };
    },
  };
  return 网服;
}

function 占位路由(网服) {
  const 路由 = { kind: "prefix", path: "/api/waybill/v1", handler() {} };
  网服.register(路由);
  return 路由;
}

async function 起路由宿主() {
  const 根 = new Context();
  const 工具服务 = { guards: [], guard(fn) { this.guards.push(fn); return () => {}; } };
  const 基 = 根.plugin({
    name: "路由测试基础服务",
    apply(ctx) {
      ctx.provide("sessionController", { resolveAgent() { return Promise.resolve({ error: "none" }); } });
      ctx.provide("sessions", { async flush() {} });
      ctx.provide("tools", 工具服务);
      ctx.provide("configEditor", { entries() { return []; } });
    },
  });
  await 睡(20);
  const 加网服 = (网服) => 根.plugin({ name: "路由测试网服", apply(ctx) { ctx.provide("webServer", 网服); } });
  const 停 = async () => { try { await 停根(根); } catch { /* ignore */ } await 睡(20); };
  return { 根, 基, 工具服务, 加网服, 停 };
}

async function 等路由条件(检查, 超时 = 3000, 间隔 = 20) {
  const 截止 = Date.now() + 超时;
  while (Date.now() < 截止) {
    if (检查()) return true;
    await 睡(间隔);
  }
  return 检查();
}

test("P22 路由冲突退避：短时冲突与超出原重试窗口的冲突解除后自动恢复", async () => {
  // 1) 短时冲突：释放后自动恢复，不需要增删管理成员
  {
    const 宿主 = await 起路由宿主();
    const 网服 = 造可冲突网服();
    const 占位 = 占位路由(网服);
    const 提供 = 宿主.加网服(网服);
    await 睡(20);
    const 管理 = 宿主.根.plugin(插件, { mode: "panel" });
    try {
      await 睡(60);
      assert.equal(网服.路由们.get("prefix /api/waybill/v1"), 占位, "冲突期间不得覆盖外部路由");
      assert.equal(面板宿主.取管理站摘要(宿主.根).成员数, 1, "冲突期间应保留管理成员");
      const 占位撤 = () => { if (网服.路由们.get("prefix /api/waybill/v1") === 占位) 网服.路由们.delete("prefix /api/waybill/v1"); };
      占位撤();
      const 恢复 = await 等路由条件(() => {
        const r = 网服.路由们.get("prefix /api/waybill/v1");
        return !!r && r !== 占位 && typeof r.handler === "function";
      }, 1200);
      assert.equal(恢复, true, "短时冲突解除后应自动注册路由");
      const 路由 = 网服.路由们.get("prefix /api/waybill/v1");
      assert.equal(路由.auth, "required");
      assert.ok(路由.handler);
      const 总览 = await 发请求(路由.handler);
      assert.equal(总览.status, 200);
    } finally {
      await 管理.dispose();
      await 提供.dispose();
      await 宿主.停();
    }
  }
  // 2) 冲突持续超过原 2 秒重试窗口（2.6 秒）后解除：仍在成员不变时自动恢复，且退避不刷屏注册
  {
    const 宿主 = await 起路由宿主();
    const 网服 = 造可冲突网服();
    const 占位 = 占位路由(网服);
    const 提供 = 宿主.加网服(网服);
    await 睡(20);
    const 管理 = 宿主.根.plugin(插件, { mode: "panel" });
    try {
      await 睡(2600);
      const 冲突路由 = 网服.路由们.get("prefix /api/waybill/v1");
      assert.equal(冲突路由, 占位, "冲突持续期间应保持外部路由");
      assert.equal(面板宿主.取管理站摘要(宿主.根).成员数, 1, "超过原重试窗口期间管理成员应保持不变");
      assert.ok(网服.记录.注册次数 >= 4, "应进行快速重试：" + 网服.记录.注册次数);
      assert.ok(网服.记录.注册次数 <= 8, "退避后不应高频刷注册（不能用增加次数替代退避）：" + 网服.记录.注册次数);
      // 移除外部占位路由（模拟冲突解除），不增删管理成员
      if (网服.路由们.get("prefix /api/waybill/v1") === 占位) 网服.路由们.delete("prefix /api/waybill/v1");
      const 恢复 = await 等路由条件(() => {
        const r = 网服.路由们.get("prefix /api/waybill/v1");
        return !!r && r !== 占位 && typeof r.handler === "function";
      }, 2000);
      assert.equal(恢复, true, "超过原重试窗口的冲突解除后应自动恢复");
      const 路由 = 网服.路由们.get("prefix /api/waybill/v1");
      assert.equal(路由.auth, "required");
      const 总览 = await 发请求(路由.handler);
      assert.equal(总览.status, 200);
    } finally {
      await 管理.dispose();
      await 提供.dispose();
      await 宿主.停();
    }
  }
});

test("P23 路由冲突重试清理：重试期间卸载最后成员与服务替换", async () => {
  // 1) 重试期间卸载最后成员：旧重试停止，冲突解除后也不应再尝试注册
  {
    const 宿主 = await 起路由宿主();
    const 网服 = 造可冲突网服();
    const 占位 = 占位路由(网服);
    const 提供 = 宿主.加网服(网服);
    await 睡(20);
    const 管理 = 宿主.根.plugin(插件, { mode: "panel" });
    try {
      await 睡(250);
      assert.ok(网服.记录.注册次数 >= 2, "应已进入重试");
      assert.ok(面板宿主.取宿主登记表(宿主.根).管理站.重试, "冲突重试期间应存在单一定时器");
      await 管理.dispose();
      await 睡(40);
      assert.equal(面板宿主.取管理站摘要(宿主.根).成员数, 0, "最后成员应已卸载");
      assert.equal(面板宿主.取宿主登记表(宿主.根).管理站.重试, null, "最后成员卸载后应清理重试定时器");
      const 次数卸载后 = 网服.记录.注册次数;
      if (网服.路由们.get("prefix /api/waybill/v1") === 占位) 网服.路由们.delete("prefix /api/waybill/v1");
      await 睡(500);
      assert.equal(网服.记录.注册次数, 次数卸载后, "卸载最后成员后旧重试定时器必须清理");
      assert.equal(网服.路由们.has("prefix /api/waybill/v1"), false, "卸载后不得残留路由或迟到注册");
    } finally {
      await 管理.dispose();
      await 提供.dispose();
      await 宿主.停();
    }
  }
  // 2) 重试期间服务替换：旧服务上的重试清理，新服务可用后自动注册
  {
    const 宿主 = await 起路由宿主();
    const 网服1 = 造可冲突网服();
    const 占位1 = 占位路由(网服1);
    const 提供1 = 宿主.加网服(网服1);
    await 睡(20);
    const 管理 = 宿主.根.plugin(插件, { mode: "panel" });
    let 提供2 = null;
    try {
      await 睡(250);
      assert.ok(网服1.记录.注册次数 >= 2, "旧服务应进入冲突重试");
      assert.equal(网服1.路由们.get("prefix /api/waybill/v1"), 占位1);
      // 移除旧 webServer 服务，随后提供不含冲突的新服务
      await 提供1.dispose();
      await 睡(30);
      const 旧注册数 = 网服1.记录.注册次数;
      const 网服2 = 造可冲突网服();
      提供2 = 宿主.加网服(网服2);
      const 恢复 = await 等路由条件(() => {
        const r = 网服2.路由们.get("prefix /api/waybill/v1");
        return !!r && typeof r.handler === "function";
      }, 1500);
      assert.equal(恢复, true, "服务替换后应在可用新服务上注册");
      assert.equal(面板宿主.取管理站摘要(宿主.根).成员数, 1, "新服务上应保留一个管理成员");
      assert.equal(面板宿主.取宿主登记表(宿主.根).管理站.重试, null, "注册成功后不应残留重试定时器");
      await 睡(300);
      assert.equal(网服1.记录.注册次数, 旧注册数, "旧服务上的重试必须随服务替换清理");
      const 新路由 = 网服2.路由们.get("prefix /api/waybill/v1");
      assert.equal(新路由.auth, "required");
      const 总览 = await 发请求(新路由.handler);
      assert.equal(总览.status, 200);
    } finally {
      await 管理.dispose();
      try { await 提供1.dispose(); } catch { /* ignore */ }
      try { await 提供2?.dispose(); } catch { /* ignore */ }
      await 宿主.停();
    }
  }
});


function 造可控标题服务() {
  const 状态 = { 调用: 0, 调用id们: [], 请求们: [], 挂起首轮: false, 标题函数: (id) => "标题:" + id };
  const 生成 = (ids) => ids.map((id) => ({
    sessionId: id, status: "fulfilled",
    value: { session: { id }, title: { title: 状态.标题函数(id) } },
  }));
  const 服务 = {
    readTitleSnapshots(ids, signal) {
      状态.调用 += 1;
      状态.调用id们.push([...ids]);
      if (状态.挂起首轮 && 状态.调用 === 1) {
        return new Promise((resolve, reject) => {
          状态.请求们.push({ ids: [...ids], signal, resolve: (值) => resolve(值 === undefined ? 生成(ids) : 值), reject });
        });
      }
      return Promise.resolve(生成(ids));
    },
    listSessions() { throw new Error("不应调用 listSessions"); },
  };
  return { 服务, 状态, 生成 };
}

async function 等待标题请求(控制器, 数量 = 1) {
  for (let i = 0; i < 300; i++) {
    if (控制器.状态.请求们.length >= 数量) return;
    await 睡(5);
  }
  throw new Error("等待挂起的标题查询超时");
}

function 造B4配置(根目录, 名, 覆盖 = {}) {
  const queue = join(根目录, "q-" + 名);
  mkdirSync(queue, { recursive: true });
  return {
    queueDir: queue, sessionId: "session-b4-" + 名 + "-0000", worktree: join(根目录, "wt-" + 名),
    expectedBranch: "main", pollMs: 300000, taskTimeoutMs: 60000, convergeWaitMs: 20,
    coordDir: join(根目录, "coord"), adminDir: join(根目录, "admin"), instanceId: "inst-b4-" + 名,
    ...覆盖,
  };
}

async function 起B4环境(条目们, 控制器) {
  const 环 = 起根({ entries: 条目们, 会话查询: 控制器.服务 });
  await 睡(25);
  const 处理器 = 面板.建面板处理器({ ctx: 环.根, 包名: "dsh-waybill", 版本: 包版本 });
  return { 环, 处理器 };
}

async function 停B4环境(环) {
  await 停根(环.根);
  await 睡(15);
}

test("P20 详情在异步标题查询后复核绑定：删除/重复/换目标/原地修改/标题失败", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-b4-detail-")));
  // 1) 正常未变化
  {
    const 控制器 = 造可控标题服务();
    const 配置 = 造B4配置(根目录, "normal");
    const 条目 = 造条目("waybill-a", 配置);
    const 环境 = await 起B4环境([条目], 控制器);
    try {
      const 响应 = await 发请求(环境.处理器, { url: "/api/waybill/v1/bindings/waybill-a" });
      assert.equal(响应.status, 200);
      assert.equal(响应.json.binding.id, "waybill-a");
      assert.equal(响应.json.binding.title, "标题:" + 配置.sessionId);
      assert.deepEqual(控制器.状态.调用id们[0], [配置.sessionId]);
      assert.equal(控制器.状态.调用, 1);
    } finally { await 停B4环境(环境.环); }
  }
  // 2) 标题查询期间删除目标 → 404
  {
    const 控制器 = 造可控标题服务();
    控制器.状态.挂起首轮 = true;
    const 条目 = 造条目("waybill-a", 造B4配置(根目录, "delete"));
    const 环境 = await 起B4环境([条目], 控制器);
    try {
      const 保证 = 发请求(环境.处理器, { url: "/api/waybill/v1/bindings/waybill-a" });
      await 等待标题请求(控制器);
      环境.环.条目.当前 = [];
      控制器.状态.请求们[0].resolve();
      const 响应 = await 保证;
      assert.equal(响应.status, 404);
      assert.equal(响应.json.error.code, "binding_not_found");
      assert.equal(响应.json.binding, undefined);
    } finally { await 停B4环境(环境.环); }
  }
  // 3) 标题查询期间出现同 ID 重复 → 409 binding_ambiguous
  {
    const 控制器 = 造可控标题服务();
    控制器.状态.挂起首轮 = true;
    const 条目 = 造条目("waybill-a", 造B4配置(根目录, "dup1"));
    const 环境 = await 起B4环境([条目], 控制器);
    try {
      const 保证 = 发请求(环境.处理器, { url: "/api/waybill/v1/bindings/waybill-a" });
      await 等待标题请求(控制器);
      环境.环.条目.当前 = [条目, 造条目("waybill-a", 造B4配置(根目录, "dup2"))];
      控制器.状态.请求们[0].resolve();
      const 响应 = await 保证;
      assert.equal(响应.status, 409);
      assert.equal(响应.json.error.code, "binding_ambiguous");
    } finally { await 停B4环境(环境.环); }
  }
  // 4) 同 ID 换目标（配置对象被替换）→ 409 binding_changed，不返回旧详情
  {
    const 控制器 = 造可控标题服务();
    控制器.状态.挂起首轮 = true;
    const 旧配置 = 造B4配置(根目录, "replace-old");
    const 新配置 = 造B4配置(根目录, "replace-new", { expectedBranch: "next" });
    const 环境 = await 起B4环境([造条目("waybill-a", 旧配置)], 控制器);
    try {
      const 保证 = 发请求(环境.处理器, { url: "/api/waybill/v1/bindings/waybill-a" });
      await 等待标题请求(控制器);
      环境.环.条目.当前 = [造条目("waybill-a", 新配置)];
      控制器.状态.请求们[0].resolve();
      const 响应 = await 保证;
      assert.equal(响应.status, 409);
      assert.equal(响应.json.error.code, "binding_changed");
      assert.match(响应.json.error.message, /配置已变化/);
      assert.match(响应.json.error.message, /刷新/);
      assert.equal(响应.json.binding, undefined);
    } finally { await 停B4环境(环境.环); }
  }
  // 5) 原地修改配置对象 → 同样检测为配置已变化
  {
    const 控制器 = 造可控标题服务();
    控制器.状态.挂起首轮 = true;
    const 配置 = 造B4配置(根目录, "inplace");
    const 条目 = 造条目("waybill-a", 配置);
    const 环境 = await 起B4环境([条目], 控制器);
    try {
      const 保证 = 发请求(环境.处理器, { url: "/api/waybill/v1/bindings/waybill-a" });
      await 等待标题请求(控制器);
      条目.options.config.expectedBranch = "inplace-changed";
      控制器.状态.请求们[0].resolve();
      const 响应 = await 保证;
      assert.equal(响应.status, 409);
      assert.equal(响应.json.error.code, "binding_changed");
      assert.match(响应.json.error.message, /配置已变化/);
      assert.equal(响应.json.binding, undefined);
    } finally { await 停B4环境(环境.环); }
  }
  // 6) 标题查询失败：仍返回当前详情，标题回退为 null，不抛错
  {
    const 配置 = 造B4配置(根目录, "fail");
    const 会话查询 = {
      async readTitleSnapshots() { throw new Error("title-boom"); },
      listSessions() { throw new Error("不应调用 listSessions"); },
    };
    const 环 = 起根({ entries: [造条目("waybill-a", 配置)], 会话查询 });
    await 睡(25);
    const 处理器 = 面板.建面板处理器({ ctx: 环.根, 包名: "dsh-waybill", 版本: 包版本 });
    try {
      const 响应 = await 发请求(处理器, { url: "/api/waybill/v1/bindings/waybill-a" });
      assert.equal(响应.status, 200);
      assert.equal(响应.json.binding.id, "waybill-a");
      assert.equal(响应.json.binding.title, null);
    } finally { await 停B4环境(环); }
  }
});

test("P21 总览在异步标题查询后复核绑定：删除/换目标/原地修改/持续变化/标题失败", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-b4-overview-")));
  // 1) 正常未变化
  {
    const 控制器 = 造可控标题服务();
    const 配置A = 造B4配置(根目录, "normal-a");
    const 配置B = 造B4配置(根目录, "normal-b");
    const 环境 = await 起B4环境([造条目("waybill-a", 配置A), 造条目("waybill-b", 配置B)], 控制器);
    try {
      const 响应 = await 发请求(环境.处理器);
      assert.equal(响应.status, 200);
      assert.equal(响应.json.bindingCount, 2);
      const 表 = Object.fromEntries(响应.json.bindings.map((x) => [x.id, x]));
      assert.equal(表["waybill-a"].title, "标题:" + 配置A.sessionId);
      assert.equal(表["waybill-b"].title, "标题:" + 配置B.sessionId);
      assert.deepEqual([...控制器.状态.调用id们[0]].sort(), [配置A.sessionId, 配置B.sessionId].sort());
      assert.equal(控制器.状态.调用, 1);
    } finally { await 停B4环境(环境.环); }
  }
  // 2) 标题查询期间删除绑定：总览不得保留已删除项，重试后返回其余项新标题
  {
    const 控制器 = 造可控标题服务();
    控制器.状态.挂起首轮 = true;
    const 配置A = 造B4配置(根目录, "del-a");
    const 配置B = 造B4配置(根目录, "del-b");
    const 条目A = 造条目("waybill-a", 配置A);
    const 条目B = 造条目("waybill-b", 配置B);
    const 环境 = await 起B4环境([条目A, 条目B], 控制器);
    try {
      const 保证 = 发请求(环境.处理器);
      await 等待标题请求(控制器);
      环境.环.条目.当前 = [条目B];
      控制器.状态.请求们[0].resolve();
      const 响应 = await 保证;
      assert.equal(响应.status, 200);
      assert.deepEqual(响应.json.bindings.map((x) => x.id), ["waybill-b"]);
      assert.equal(响应.json.bindingCount, 1);
      assert.equal(响应.json.bindings[0].title, "标题:" + 配置B.sessionId);
      assert.ok(!响应.raw.includes("标题:" + 配置A.sessionId) && !响应.raw.includes("session-b4-del-a"));
    } finally { await 停B4环境(环境.环); }
  }
  // 3) 同 ID 换目标（配置对象替换）：总览返回新目标与新标题，不关联旧标题
  {
    const 控制器 = 造可控标题服务();
    控制器.状态.挂起首轮 = true;
    const 旧配置 = 造B4配置(根目录, "swap-old");
    const 新配置 = 造B4配置(根目录, "swap-new", { expectedBranch: "next" });
    const 环境 = await 起B4环境([造条目("waybill-a", 旧配置)], 控制器);
    try {
      const 保证 = 发请求(环境.处理器);
      await 等待标题请求(控制器);
      环境.环.条目.当前 = [造条目("waybill-a", 新配置)];
      控制器.状态.请求们[0].resolve();
      const 响应 = await 保证;
      assert.equal(响应.status, 200);
      assert.equal(响应.json.bindingCount, 1);
      const 行 = 响应.json.bindings[0];
      assert.equal(行.id, "waybill-a");
      assert.equal(行.revision, 宿主.配置修订(新配置));
      assert.equal(行.branch, "next");
      assert.equal(行.title, "标题:" + 新配置.sessionId);
      assert.ok(!响应.raw.includes("标题:" + 旧配置.sessionId));
      assert.ok(响应.raw.includes(新配置.sessionId.slice(8, 16)));
    } finally { await 停B4环境(环境.环); }
  }
  // 4) 原地修改配置对象（sessionId 等）：总览按新配置重新查询标题并返回新修订
  {
    const 控制器 = 造可控标题服务();
    控制器.状态.挂起首轮 = true;
    const 配置 = 造B4配置(根目录, "mutate");
    const 旧会话 = 配置.sessionId;
    const 条目 = 造条目("waybill-a", 配置);
    const 环境 = await 起B4环境([条目], 控制器);
    try {
      const 保证 = 发请求(环境.处理器);
      await 等待标题请求(控制器);
      条目.options.config.sessionId = "session-b4-mutated-0000";
      条目.options.config.expectedBranch = "mutated";
      控制器.状态.请求们[0].resolve();
      const 响应 = await 保证;
      assert.equal(响应.status, 200);
      assert.equal(响应.json.bindings[0].revision, 宿主.配置修订(条目.options.config));
      assert.equal(响应.json.bindings[0].branch, "mutated");
      assert.equal(响应.json.bindings[0].title, "标题:session-b4-mutated-0000");
      assert.ok(!响应.raw.includes("标题:" + 旧会话));
      assert.ok(!响应.raw.includes("session-b4-mutate-0000"));
    } finally { await 停B4环境(环境.环); }
  }
  // 5) 配置持续变化：有界重试后返回可重试错误，禁止无限重试
  {
    const 配置 = 造B4配置(根目录, "persist");
    const 条目 = 造条目("waybill-a", 配置);
    let 标题调用 = 0;
    const 会话查询 = {
      async readTitleSnapshots(ids) {
        标题调用 += 1;
        条目.options.config.sessionId = "session-b4-persist-" + 标题调用;
        return ids.map((id) => ({ sessionId: id, status: "fulfilled", value: { session: { id }, title: { title: "T" + 标题调用 } } }));
      },
      listSessions() { throw new Error("不应调用 listSessions"); },
    };
    const 环 = 起根({ entries: [条目], 会话查询 });
    await 睡(25);
    const 处理器 = 面板.建面板处理器({ ctx: 环.根, 包名: "dsh-waybill", 版本: 包版本 });
    try {
      const 响应 = await 发请求(处理器);
      assert.equal(响应.status, 409);
      assert.equal(响应.json.error.code, "bindings_changed");
      assert.match(响应.json.error.message, /刷新/);
      assert.equal(响应.json.bindings, undefined);
      assert.equal(标题调用, 3, "持续变化应有界重试后返回错误");
    } finally { await 停B4环境(环); }
  }
  // 6) 标题查询失败：返回当前绑定列表，标题回退 null
  {
    const 配置A = 造B4配置(根目录, "fail-a");
    const 配置B = 造B4配置(根目录, "fail-b");
    const 会话查询 = {
      async readTitleSnapshots() { throw new Error("title-boom"); },
      listSessions() { throw new Error("不应调用 listSessions"); },
    };
    const 环 = 起根({ entries: [造条目("waybill-a", 配置A), 造条目("waybill-b", 配置B)], 会话查询 });
    await 睡(25);
    const 处理器 = 面板.建面板处理器({ ctx: 环.根, 包名: "dsh-waybill", 版本: 包版本 });
    try {
      const 响应 = await 发请求(处理器);
      assert.equal(响应.status, 200);
      assert.equal(响应.json.bindingCount, 2);
      for (const 行 of 响应.json.bindings) assert.equal(行.title, null);
    } finally { await 停B4环境(环); }
  }
});


test("P18 16 独立消费者：目标停用/未加载/失败/缺快照时详情不读取无关提供者", async () => {
  const n = 16;
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-b31-")));
  const 条目们 = [];
  const 配置们 = [];
  const 键们 = [];
  const 调用们 = [];
  for (let i = 0; i < n; i++) {
    const queue = join(根目录, "q-" + i);
    mkdirSync(queue, { recursive: true });
    const 配置 = {
      queueDir: queue, sessionId: "session-b31-" + i + "-0000", worktree: join(根目录, "wt-" + i),
      expectedBranch: "main", pollMs: 300000, taskTimeoutMs: 60000, convergeWaitMs: 20,
      coordDir: join(根目录, "coord"), adminDir: join(根目录, "admin"), instanceId: "inst-b31-" + i,
    };
    配置们.push(配置);
    条目们.push({ ...造条目("waybill-" + i, 配置), id: "include:waybill-" + i });
    键们.push(宿主.规范化路径(queue));
    const 序号 = i;
    调用们.push(0);
  }
  const 环 = 起根({ entries: 条目们 });
  await 睡(25);
  const 注销们 = [];
  try {
    for (let i = 0; i < n; i++) {
      const 配置 = 配置们[i];
      const 摘要 = 宿主.规范配置摘要(配置);
      const 修订 = 宿主.配置修订(配置);
      const 键 = 键们[i];
      const 序号 = i;
      注销们.push(宿主.登记运行快照(环.根, 键, () => {
        调用们[序号] += 1;
        return {
          队列: 键, 会话: 配置.sessionId, 实例: 摘要.实例标识, 条目ID: "include:waybill-" + 序号,
          配置修订: 修订, 消费者: true, 消费者资格: true, 生命周期有效: true,
          停机: false, 拦截保护: "可用", 当前阶段: null, 阻塞类别: null,
        };
      }, { 条目ID: "include:waybill-" + 序号 }));
    }
    const 处理器 = 面板.建面板处理器({ ctx: 环.根, 包名: "dsh-waybill", 版本: 包版本 });
    const 重置 = () => 调用们.fill(0);
    const 总调用 = () => 调用们.reduce((a, b) => a + b, 0);
    const 查目标 = () => 发请求(处理器, { url: "/api/waybill/v1/bindings/waybill-0" });

    // 正常详情只应调用目标自身提供者一次
    重置();
    const 正常 = await 查目标();
    assert.equal(正常.status, 200);
    assert.equal(正常.json.binding.state, "running");
    assert.equal(总调用(), 1, "正常详情只应读取目标提供者");
    assert.equal(调用们[0], 1);

    // 停用目标：直接返回 entry-disabled，不调用任何快照提供者
    条目们[0].disabled = true;
    重置();
    const 停用 = await 查目标();
    assert.equal(停用.status, 200);
    assert.equal(停用.json.binding.state, "waiting-load");
    assert.equal(停用.json.binding.reasonCode, "entry-disabled");
    assert.equal(总调用(), 0, "停用目标不得调用任何快照提供者：" + JSON.stringify(调用们));
    // 总览也只跳过停用目标的提供者，仍为运行中的其他条目读取
    重置();
    const 停用总览 = await 发请求(处理器);
    assert.equal(停用总览.json.bindings.find((x) => x.id === "waybill-0").reasonCode, "entry-disabled");
    assert.equal(调用们[0], 0, "总览不得调用停用目标的提供者");
    assert.equal(总调用(), n - 1);

    // 卸载/启动失败（entry-failed）：不调用任何快照提供者
    条目们[0].disabled = false;
    条目们[0].fiber = { state: 3 };
    重置();
    const 失败 = await 查目标();
    assert.equal(失败.status, 200);
    assert.equal(失败.json.binding.state, "unknown");
    assert.equal(失败.json.binding.reasonCode, "entry-failed");
    assert.equal(总调用(), 0, "entry-failed 不得调用任何快照提供者");

    // 未加载（fiber 状态缺失）：不调用任何快照提供者
    条目们[0].fiber = { state: undefined };
    重置();
    const 未加载 = await 查目标();
    assert.equal(未加载.status, 200);
    assert.equal(未加载.json.binding.state, "waiting-load");
    assert.equal(未加载.json.binding.reasonCode, "waiting-runtime");
    assert.equal(总调用(), 0, "未加载不得调用任何快照提供者");

    // 运行中但缺少目标快照：明确属于其他条目的 15 个提供者也不得读取
    条目们[0].fiber = { state: 2 };
    注销们[0]();
    重置();
    const 缺快照 = await 查目标();
    assert.equal(缺快照.status, 200);
    assert.equal(缺快照.json.binding.state, "waiting-load");
    assert.equal(缺快照.json.binding.reasonCode, "waiting-runtime");
    assert.equal(总调用(), 0, "目标缺快照时不得读取明确属于其他条目的提供者：" + JSON.stringify(调用们));

    // 全部目标都不能运行的总览也不调用任何提供者
    for (const 条 of 条目们) 条.disabled = true;
    重置();
    const 全停总览 = await 发请求(处理器);
    assert.equal(全停总览.status, 200);
    assert.equal(全停总览.json.bindingCount, n);
    assert.equal(总调用(), 0, "全部停用时总览不应调用快照提供者");
  } finally {
    for (const 注销 of 注销们) { try { 注销(); } catch { /* ignore */ } }
    await 停根(环.根);
    await 睡(20);
  }
});

test("P19 未登记身份元数据的快照参与归属：总览与详情均识别双旧队列具名歧义", async () => {
  const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-b31-dual-")));
  const Q1 = join(根目录, "q1");
  const Q2 = join(根目录, "q2");
  const Q3 = join(根目录, "q3");
  const 工作树 = join(根目录, "wt");
  for (const d of [Q1, Q2, Q3, 工作树]) mkdirSync(d, { recursive: true });
  const 基础 = {
    sessionId: "session-dual-9999", worktree: 工作树, expectedBranch: "main",
    disableDynamicQuestions: true, pollMs: 300000, taskTimeoutMs: 60000, convergeWaitMs: 20,
    coordDir: join(根目录, "coord"), adminDir: join(根目录, "admin"), instanceId: "inst-dual",
  };
  const 配置Q3 = { ...基础, queueDir: Q3 };
  const 条目 = { ...造条目("waybill-a", 配置Q3), id: "include:waybill-a" };
  const 环 = 起根({ entries: [条目] });
  await 睡(25);
  const 键1 = 宿主.规范化路径(Q1);
  const 键2 = 宿主.规范化路径(Q2);
  const 摘要 = 宿主.规范配置摘要(配置Q3);
  const 修订Q1 = 宿主.配置修订({ ...基础, queueDir: Q1 });
  const 修订Q2 = 宿主.配置修订({ ...基础, queueDir: Q2 });
  const 构造快照 = (键, 修订) => ({
    队列: 键, 会话: 配置Q3.sessionId, 实例: 摘要.实例标识, 条目ID: "include:waybill-a",
    配置修订: 修订, 消费者: true, 消费者资格: true, 生命周期有效: true, 停机: false,
    拦截保护: "可用", 当前阶段: null, 阻塞类别: null,
  });
  let 调用1 = 0;
  let 调用2 = 0;
  let 注销1 = null;
  let 注销2 = null;
  try {
    const 处理器 = 面板.建面板处理器({ ctx: 环.根, 包名: "dsh-waybill", 版本: 包版本 });
    const 重置 = () => { 调用1 = 0; 调用2 = 0; };
    // Q1 登记身份元数据；Q2 不登记身份元数据，但返回同一完整条目身份和会话
    注销1 = 宿主.登记运行快照(环.根, 键1, () => { 调用1 += 1; return 构造快照(键1, 修订Q1); }, { 条目ID: "include:waybill-a" });
    注销2 = 宿主.登记运行快照(环.根, 键2, () => { 调用2 += 1; return 构造快照(键2, 修订Q2); });

    // 总览：两个旧队列具名快照都在 → 无法唯一确认
    重置();
    const 总1 = await 发请求(处理器);
    const 行1 = 总1.json.bindings.find((x) => x.id === "waybill-a");
    assert.equal(行1.state, "unknown");
    assert.equal(行1.reasonCode, "runtime-ambiguous");
    assert.equal(调用1, 1);
    assert.equal(调用2, 1);

    // 详情：不得因为已找到 Q1 具名元数据快照就忽略未登记元数据的 Q2 记录
    重置();
    const 详1 = await 发请求(处理器, { url: "/api/waybill/v1/bindings/waybill-a" });
    assert.equal(详1.status, 200);
    assert.equal(详1.json.binding.state, "unknown", "详情应与总览一样识别双具名快照歧义");
    assert.equal(详1.json.binding.reasonCode, "runtime-ambiguous");
    assert.equal(详1.json.binding.runtime, null);
    assert.equal(调用1, 1, "详情应读取当前身份元数据提供者一次");
    assert.equal(调用2, 1, "详情应读取未登记身份元数据的可能相关提供者一次");

    // 注销未登记元数据的 Q2 后，两端一致按剩余 Q1 具名快照判断为等待生效
    注销2();
    注销2 = null;
    重置();
    const 总2 = await 发请求(处理器);
    const 行2 = 总2.json.bindings.find((x) => x.id === "waybill-a");
    assert.equal(行2.state, "waiting-restart");
    assert.equal(行2.reasonCode, "config-mismatch");
    assert.equal(调用1, 1);
    assert.equal(调用2, 0);
    重置();
    const 详2 = await 发请求(处理器, { url: "/api/waybill/v1/bindings/waybill-a" });
    assert.equal(详2.json.binding.state, "waiting-restart");
    assert.equal(详2.json.binding.reasonCode, "config-mismatch");
    assert.equal(详2.json.binding.runtime.state, "waiting-restart");
    assert.equal(详2.json.binding.runtime.qualified, true);
    assert.equal(调用1, 1);
    assert.equal(调用2, 0);

    // 反向核对：只保留未登记元数据的 Q2 时，详情仍读取该未知记录并与总览一致
    注销1();
    注销1 = null;
    注销2 = 宿主.登记运行快照(环.根, 键2, () => { 调用2 += 1; return 构造快照(键2, 修订Q2); });
    重置();
    const 总3 = await 发请求(处理器);
    assert.equal(总3.json.bindings.find((x) => x.id === "waybill-a").state, "waiting-restart");
    assert.equal(调用1, 0);
    assert.equal(调用2, 1);
    重置();
    const 详3 = await 发请求(处理器, { url: "/api/waybill/v1/bindings/waybill-a" });
    assert.equal(详3.json.binding.state, "waiting-restart");
    assert.equal(详3.json.binding.reasonCode, "config-mismatch");
    assert.equal(调用1, 0);
    assert.equal(调用2, 1);
  } finally {
    if (注销1) { try { 注销1(); } catch { /* ignore */ } }
    if (注销2) { try { 注销2(); } catch { /* ignore */ } }
    await 停根(环.根);
    await 睡(20);
  }
});


test("P17 面板读取复用：8/16 队列调用次数近线性增长且连续请求反映最新状态", async () => {
  async function 测队列数(n) {
    const 根目录 = 记临时目录(mkdtempSync(join(tmpdir(), "wb-panel-count-" + n + "-")));
    const 条目们 = [];
    const 调用们 = [];
    const 合格们 = [];
    const 配置们 = [];
    const 键们 = [];
    for (let i = 0; i < n; i++) {
      const queue = join(根目录, "q-" + i);
      mkdirSync(queue, { recursive: true });
      const 配置 = {
        queueDir: queue, sessionId: "session-count-" + n + "-" + i + "-0000",
        worktree: join(根目录, "wt-" + i), expectedBranch: "main",
        pollMs: 300000, taskTimeoutMs: 60000, convergeWaitMs: 20,
        coordDir: join(根目录, "coord"), adminDir: join(根目录, "admin"),
        instanceId: "inst-count-" + n + "-" + i,
      };
      配置们.push(配置);
      条目们.push({ ...造条目("waybill-" + i, 配置), id: "include:waybill-" + i });
      调用们.push(0);
      合格们.push(true);
      键们.push(宿主.规范化路径(queue));
    }
    const 环 = 起根({ entries: 条目们 });
    await 睡(25);
    const 注销们 = [];
    try {
      for (let i = 0; i < n; i++) {
        const 配置 = 配置们[i];
        const 摘要 = 宿主.规范配置摘要(配置);
        const 修订 = 宿主.配置修订(配置);
        const 键 = 键们[i];
        const 序号 = i;
        注销们.push(宿主.登记运行快照(环.根, 键, () => {
          调用们[序号] += 1;
          return {
            队列: 键, 会话: 配置.sessionId, 实例: 摘要.实例标识, 条目ID: "include:waybill-" + 序号,
            配置修订: 修订, 消费者: true, 消费者资格: 合格们[序号], 生命周期有效: true,
            停机: false, 拦截保护: "可用", 当前阶段: null, 阻塞类别: null,
          };
        }, { 条目ID: "include:waybill-" + 序号 }));
      }
      const 处理器 = 面板.建面板处理器({ ctx: 环.根, 包名: "dsh-waybill", 版本: 包版本 });
      const 原native = realpathSync.native;
      let 实际路径调用 = 0;
      realpathSync.native = function (...args) { 实际路径调用 += 1; return 原native.apply(realpathSync, args); };
      try {
        const 重置计数 = () => { 调用们.fill(0); 实际路径调用 = 0; };
        // 第一次总览
        重置计数();
        const 总览1 = await 发请求(处理器);
        const 总览路径1 = 实际路径调用;
        const 总览调用1 = 调用们.reduce((a, b) => a + b, 0);
        const 总览分布1 = 调用们.slice();
        assert.equal(总览1.status, 200);
        assert.equal(总览1.json.bindingCount, n);
        for (const 行 of 总览1.json.bindings) assert.equal(行.state, "running");
        // 单条详情只应读取目标队列相关的具名快照
        重置计数();
        const 详情1 = await 发请求(处理器, { url: "/api/waybill/v1/bindings/waybill-" + Math.floor(n / 2) });
        const 详情路径1 = 实际路径调用;
        const 详情调用1 = 调用们.reduce((a, b) => a + b, 0);
        const 详情分布1 = 调用们.slice();
        assert.equal(详情1.status, 200);
        assert.equal(详情1.json.binding.state, "running");
        // 连续请求反映最新状态：先改消费者资格，再改条目配置修订
        合格们[0] = false;
        重置计数();
        const 总览2 = await 发请求(处理器);
        const 总览路径2 = 实际路径调用;
        const 总览调用2 = 调用们.reduce((a, b) => a + b, 0);
        const 总览分布2 = 调用们.slice();
        const 行0 = 总览2.json.bindings.find((x) => x.id === "waybill-0");
        assert.equal(行0.state, "unknown");
        assert.equal(行0.reasonCode, "consumer-lock-lost");
        assert.equal(总览2.json.bindings.find((x) => x.id === "waybill-1").state, "running");
        合格们[0] = true;
        条目们[0].options.config = { ...配置们[0], expectedBranch: "changed" };
        重置计数();
        const 总览3 = await 发请求(处理器);
        const 总览路径3 = 实际路径调用;
        const 总览调用3 = 调用们.reduce((a, b) => a + b, 0);
        const 总览分布3 = 调用们.slice();
        const 行0b = 总览3.json.bindings.find((x) => x.id === "waybill-0");
        assert.equal(行0b.state, "waiting-restart");
        assert.equal(行0b.reasonCode, "config-mismatch");
        assert.equal(总览3.json.bindings.find((x) => x.id === "waybill-1").state, "running");
        // 详情连续请求也反映最新状态
        重置计数();
        const 详情2 = await 发请求(处理器, { url: "/api/waybill/v1/bindings/waybill-0" });
        const 详情路径2 = 实际路径调用;
        const 详情调用2 = 调用们.reduce((a, b) => a + b, 0);
        const 详情分布2 = 调用们.slice();
        assert.equal(详情2.json.binding.state, "waiting-restart");
        assert.equal(详情2.json.binding.runtime.qualified, true);
        return {
          n, 总览调用1, 总览路径1, 详情调用1, 详情路径1,
          总览调用2, 总览路径2, 总览调用3, 总览路径3, 详情调用2, 详情路径2,
          总览分布1, 详情分布1, 总览分布2, 总览分布3, 详情分布2,
        };
      } finally {
        realpathSync.native = 原native;
      }
    } finally {
      for (const 注销 of 注销们) { try { 注销(); } catch { /* ignore */ } }
      await 停根(环.根);
      await 睡(20);
    }
  }
  const 八 = await 测队列数(8);
  const 十六 = await 测队列数(16);
  // 同一请求内每个快照提供者最多调用一次；总览 O(n) 路径解析；详情只读取相关队列
  assert.equal(八.总览调用1, 8);
  assert.equal(十六.总览调用1, 16);
  assert.equal(八.详情调用1, 1);
  assert.equal(十六.详情调用1, 1);
  for (const [名, 结果] of [["八", 八], ["十六", 十六]]) {
    assert.equal(结果.总览分布1.length, 结果.n);
    assert.ok(结果.总览分布1.every((c) => c === 1), 名 + "：同一请求每个快照提供者只应调用一次 => " + 结果.总览分布1.join(","));
    assert.equal(结果.详情分布1.length, 结果.n);
    assert.ok(结果.详情分布1.filter((c) => c === 1).length === 1, 名 + "：详情只应读取目标相关的一个快照提供者 => " + 结果.详情分布1.join(","));
  }
  assert.equal(八.总览路径1, 8, "8 队列总览路径解析应为线性：" + JSON.stringify(八));
  assert.equal(十六.总览路径1, 16, "16 队列总览路径解析应为线性：" + JSON.stringify(十六));
  assert.equal(八.详情路径1, 1, "8 队列详情只应做一次路径解析：" + JSON.stringify(八));
  assert.equal(十六.详情路径1, 1, "16 队列详情只应做一次路径解析：" + JSON.stringify(十六));
  assert.equal(十六.总览路径1, 八.总览路径1 * 2, "路径调用应接近线性增长：" + JSON.stringify({ 八, 十六 }));
  assert.equal(八.总览路径2, 8);
  assert.equal(八.总览路径3, 8);
  assert.equal(八.详情路径2, 1);
  assert.equal(十六.总览路径2, 16);
  assert.equal(十六.总览路径3, 16);
  assert.equal(十六.详情路径2, 1);
  // 连续请求不复用跨请求快照/状态，每个请求重新读取提供者与配置
  assert.equal(八.总览调用2, 8);
  assert.equal(八.总览调用3, 8);
  assert.equal(八.详情调用2, 1);
  assert.equal(十六.总览调用2, 16);
  assert.equal(十六.总览调用3, 16);
  assert.equal(十六.详情调用2, 1);
});


test("P16 队列目录变更：具名快照仍登记在旧队列时优先识别为等待生效", async () => {
  const 环 = await 起真实加载器环境({ 模块: 插件 });
  const 根目录 = 环.根目录;
  const Q1 = join(根目录, "queue-q1");
  const Q2 = join(根目录, "queue-q2");
  const 工作树 = join(根目录, "wt-shared");
  mkdirSync(Q1, { recursive: true });
  mkdirSync(Q2, { recursive: true });
  mkdirSync(工作树, { recursive: true });
  const 基础 = {
    sessionId: "session-queue-move-9999", worktree: 工作树, expectedBranch: "main",
    disableDynamicQuestions: true, pollMs: 300000, taskTimeoutMs: 60000, convergeWaitMs: 20,
    coordDir: join(根目录, "coord"), adminDir: join(根目录, "admin"), instanceId: "inst-queue-move",
  };
  const 配置Q1 = { ...基础, queueDir: Q1 };
  const 配置Q2 = { ...基础, queueDir: Q2 };
  assert.equal(宿主.配置修订(配置Q1) === 宿主.配置修订(配置Q2), false);
  const Q1键 = 宿主.规范化路径(Q1);
  const Q2键 = 宿主.规范化路径(Q2);
  let 无名Q1 = null;
  let 无名Q2 = null;
  try {
    const 等快照 = async (描述, 条件) => {
      for (let i = 0; i < 120; i++) {
        for (const 取 of 宿主.取全部运行快照(环.根)) {
          try { const s = 取(); if (s && 条件(s)) return s; } catch { /* ignore */ }
        }
        await 睡(25);
      }
      throw new Error("等待快照失败 " + 描述);
    };
    // 1) Q1 中直接加载无条目 ID 的活跃消费者，使后续 Loader 条目 A 在 Q1 成为被动实例
    无名Q1 = 环.根.plugin(插件, 配置Q1);
    const Q1无名快照 = await 等快照("Q1 无名", (s) => !s.条目ID && s.队列 === Q1键 && s.配置修订 === 宿主.配置修订(配置Q1) && s.消费者资格 === true);
    assert.equal(Q1无名快照.消费者, true);
    const 完整id = await 环.建条目("waybill-a", { ...配置Q1 });
    assert.equal(完整id, "include:waybill-a");
    const A旧快照 = await 等快照("A 具名旧队列", (s) => s.条目ID === "include:waybill-a" && s.队列 === Q1键 && s.配置修订 === 宿主.配置修订(配置Q1));
    assert.equal(A旧快照.消费者资格, false, "A 在 Q1 应为被动实例");
    // 2) Q2 直接加载另一个无条目 ID 的活跃消费者，配置与 A 仅 queueDir 不同
    无名Q2 = 环.根.plugin(插件, 配置Q2);
    const Q2无名快照 = await 等快照("Q2 无名", (s) => !s.条目ID && s.队列 === Q2键 && s.配置修订 === 宿主.配置修订(配置Q2) && s.消费者资格 === true);
    assert.equal(Q2无名快照.消费者, true);
    // 初始 A 在 Q1 为被动
    const 初总览 = await 环.处理("/api/waybill/v1/overview");
    assert.equal(初总览.status, 200);
    const 初行 = 初总览.json.bindings.find((x) => x.id === "waybill-a");
    assert.ok(初行);
    assert.equal(初行.state, "passive");
    // 3) 只把 A 的 queueDir 改为 Q2（新配置与 Q2 无名消费者完全相同），暂不重载
    const 条目A = 环.编辑器.entries().find((e) => e.options.id === "waybill-a");
    assert.ok(条目A);
    assert.equal(条目A.id, "include:waybill-a");
    条目A.options.config = { ...配置Q2 };
    // 确认旧具名快照仍在 Q1，且 Q2 无名快照修订与 A 新配置一致（旧实现会误借用）
    assert.equal(A旧快照.队列, Q1键);
    assert.equal(Q2无名快照.配置修订, 宿主.配置修订(条目A.options.config));
    // 4) 总览与详情必须显示 waiting-restart/config-mismatch，不得借用 Q2 消费者资格
    const 总览 = await 环.处理("/api/waybill/v1/overview");
    assert.equal(总览.status, 200);
    const 行 = 总览.json.bindings.find((x) => x.id === "waybill-a");
    assert.equal(行.id, "waybill-a");
    assert.equal(行.state, "waiting-restart", "队列变更后不得借用新队列无 ID 快照判 running");
    assert.equal(行.reasonCode, "config-mismatch");
    assert.equal(行.diagnostic.code, "config-mismatch");
    const 详情 = await 环.处理("/api/waybill/v1/bindings/waybill-a");
    assert.equal(详情.status, 200);
    const b = 详情.json.binding;
    assert.equal(b.id, "waybill-a");
    assert.equal(b.state, "waiting-restart");
    assert.equal(b.reasonCode, "config-mismatch");
    assert.ok(b.runtime, "详情应投影 A 的旧具名快照");
    assert.equal(b.runtime.state, "waiting-restart");
    assert.equal(b.runtime.qualified, false, "不得借用 Q2 无 ID 消费者的消费者资格");
    // 5) 移除 Q2 无 ID 消费者后，仍依据 A 的旧具名快照显示等待生效
    await 无名Q2.dispose();
    无名Q2 = null;
    await 睡(80);
    const 后总览 = await 环.处理("/api/waybill/v1/overview");
    const 后行 = 后总览.json.bindings.find((x) => x.id === "waybill-a");
    assert.equal(后行.state, "waiting-restart");
    assert.equal(后行.reasonCode, "config-mismatch");
    const 后详情 = await 环.处理("/api/waybill/v1/bindings/waybill-a");
    assert.equal(后详情.json.binding.state, "waiting-restart");
    assert.equal(后详情.json.binding.runtime.qualified, false);
  } finally {
    if (无名Q2) { try { await 无名Q2.dispose(); } catch { /* ignore */ } }
    if (无名Q1) { try { await 无名Q1.dispose(); } catch { /* ignore */ } }
    await 环.停();
  }
});


test("P15 具名快照优先：无 ID 消费者与 Loader 条目共存时配置变更显示等待生效", async () => {
  async function 跑场景(名, 覆盖) {
    const 环 = await 起真实加载器环境({ 模块: 插件 });
    const 根目录 = 环.根目录;
    const 队列 = join(根目录, "q-mixed");
    const 工作树 = join(根目录, "wt-mixed");
    mkdirSync(队列, { recursive: true });
    mkdirSync(工作树, { recursive: true });
    const 基础 = {
      queueDir: 队列, sessionId: "session-mixed-" + 名, worktree: 工作树, expectedBranch: "next",
      disableDynamicQuestions: true, pollMs: 300000, taskTimeoutMs: 60000, convergeWaitMs: 20,
      coordDir: join(根目录, "coord"), adminDir: join(根目录, "admin"), instanceId: "inst-mixed",
    };
    const 无名配置 = { ...基础, ...(覆盖.无ID || {}) };
    const A初始配置 = { ...基础, ...覆盖.初始 };
    const A新配置 = { ...基础, ...覆盖.修改 };
    assert.equal(宿主.配置修订(A新配置), 宿主.配置修订(无名配置), 名 + "：修改后的 A 配置修订应与无 ID 快照一致");
    assert.notEqual(宿主.配置修订(A初始配置), 宿主.配置修订(A新配置), 名 + "：初始 A 配置修订应不同");
    let 无名 = null;
    try {
      // 1) 直接加载无条目 ID 的消费者（非 Loader 挂载），成为活跃消费者
      无名 = 环.根.plugin(插件, 无名配置);
      const 队列键 = 宿主.规范化路径(队列);
      const 等快照 = async (描述, 条件) => {
        for (let i = 0; i < 120; i++) {
          for (const 取 of 宿主.取运行快照们(环.根, 队列键)) {
            try { const s = 取(); if (s && 条件(s)) return s; } catch { /* ignore */ }
          }
          await 睡(25);
        }
        throw new Error(名 + "：等待快照失败 " + 描述);
      };
      const 无名快照 = await 等快照("无名", (s) => !s.条目ID && s.配置修订 === 宿主.配置修订(无名配置) && s.消费者资格 === true);
      assert.equal(无名快照.条目ID, null);
      assert.equal(无名快照.消费者资格, true);

      // 2) 通过 Loader 加载条目 A（完整身份 include:A），因锁被无名消费者持有而成为被动实例
      const 完整id = await 环.建条目("waybill-a", A初始配置);
      assert.equal(完整id, "include:waybill-a");
      const A旧快照 = await 等快照("具名 A", (s) => s.条目ID === "include:waybill-a" && s.配置修订 === 宿主.配置修订(A初始配置));
      assert.equal(A旧快照.消费者资格, false, 名 + "：A 应为被动实例");
      const 初始总览 = await 环.处理("/api/waybill/v1/overview");
      assert.equal(初始总览.status, 200);
      const 初始行 = 初始总览.json.bindings.find((x) => x.id === "waybill-a");
      assert.ok(初始行);
      assert.equal(初始行.state, "passive");

      // 3) 仅修改 A 的条目配置，暂不重载（保持旧具名快照仍在、无 ID 快照配置恰好相同）
      const 条目A = 环.编辑器.entries().find((e) => e.options.id === "waybill-a");
      assert.ok(条目A);
      assert.equal(条目A.id, "include:waybill-a");
      条目A.options.config = A新配置;

      // 4) 总览与详情都必须优先依据具名快照判断为等待生效，不得借用无 ID 快照的资格
      const 总览 = await 环.处理("/api/waybill/v1/overview");
      assert.equal(总览.status, 200);
      const 行 = 总览.json.bindings.find((x) => x.id === "waybill-a");
      assert.equal(行.id, "waybill-a");
      assert.equal(行.state, "waiting-restart", 名 + "：存在具名快照时不得借用无 ID 快照判 running");
      assert.equal(行.reasonCode, "config-mismatch");
      assert.equal(行.diagnostic.code, "config-mismatch");
      const 详情 = await 环.处理("/api/waybill/v1/bindings/waybill-a");
      assert.equal(详情.status, 200);
      const b = 详情.json.binding;
      assert.equal(b.id, "waybill-a");
      assert.equal(b.state, "waiting-restart", 名 + "：详情状态");
      assert.equal(b.reasonCode, "config-mismatch");
      assert.ok(b.runtime, 名 + "：详情应投影具名 A 快照");
      assert.equal(b.runtime.state, "waiting-restart");
      assert.equal(b.runtime.qualified, false, 名 + "：不得借用无 ID 消费者的资格");

      // 5) 移除无 ID 实例后状态保持等待生效
      await 无名.dispose();
      无名 = null;
      await 睡(80);
      const 后总览 = await 环.处理("/api/waybill/v1/overview");
      assert.equal(后总览.json.bindings.find((x) => x.id === "waybill-a").state, "waiting-restart");
      const 后详情 = await 环.处理("/api/waybill/v1/bindings/waybill-a");
      assert.equal(后详情.json.binding.state, "waiting-restart");
      assert.equal(后详情.json.binding.runtime.qualified, false);
    } finally {
      if (无名) { try { await 无名.dispose(); } catch { /* ignore */ } }
      await 环.停();
    }
  }

  await 跑场景("分支", { 初始: { expectedBranch: "main" }, 修改: { expectedBranch: "next" } });
  await 跑场景("动态提问", { 初始: { disableDynamicQuestions: false }, 修改: { disableDynamicQuestions: true } });
});

test("P14 真实 Loader/Entry/ConfigEditor：无条目 ID 快照的同配置多条目归属歧义与正常匹配对照", async () => {
  const 无操作模块 = { apply() {}, inject: [] };
  const 环 = await 起真实加载器环境({ 模块: 无操作模块 });
  try {
    const 队列 = join(环.根目录, "q-shared");
    const 工作树 = join(环.根目录, "wt-shared");
    mkdirSync(队列, { recursive: true });
    mkdirSync(工作树, { recursive: true });
    const 配置 = {
      queueDir: 队列, sessionId: "session-shared-9999", worktree: 工作树, expectedBranch: "main",
      pollMs: 300000, taskTimeoutMs: 60000, convergeWaitMs: 20,
      coordDir: join(环.根目录, "coord"), adminDir: join(环.根目录, "admin"), instanceId: "inst-shared",
    };
    const 甲全 = await 环.建条目("waybill-a", { ...配置 });
    const 乙全 = await 环.建条目("waybill-b", { ...配置 });
    assert.equal(甲全, "include:waybill-a");
    assert.equal(乙全, "include:waybill-b");
    const 条目们 = 环.编辑器.entries();
    assert.equal(条目们.length, 2);
    assert.deepEqual(条目们.map((e) => e.id).sort(), ["include:waybill-a", "include:waybill-b"]);
    assert.deepEqual(条目们.map((e) => e.options.id).sort(), ["waybill-a", "waybill-b"]);
    const 摘要 = 宿主.规范配置摘要(配置);
    const 修订 = 宿主.配置修订(配置);
    const 队列键 = 宿主.规范化路径(队列);
    const 基快照 = {
      队列: 队列键, 会话: 配置.sessionId, 实例: 摘要.实例标识, 配置修订: 修订,
      消费者: true, 消费者资格: true, 生命周期有效: true, 停机: false,
      拦截保护: "可用", 当前阶段: null, 阻塞类别: null,
    };
    const 登记 = (快照) => 宿主.登记运行快照(环.根, 队列键, () => 快照);
    // 1) 两个配置完全相同条目，仅一个没有条目 ID 的快照 → 两条均无法确认，禁止借用
    let 注销 = 登记({ ...基快照, 条目ID: null });
    let 总览 = await 环.处理("/api/waybill/v1/overview");
    assert.equal(总览.status, 200);
    assert.equal(总览.json.bindingCount, 2);
    for (const 行 of 总览.json.bindings) {
      assert.equal(行.state, "unknown", "无条目 ID 的同配置快照不得判 running：" + 行.id);
      assert.equal(行.reasonCode, "runtime-ambiguous");
      assert.equal(行.diagnostic.code, "runtime-ambiguous");
      assert.equal(行.diagnostic.needsAttention, true);
    }
    const 详情甲 = await 环.处理("/api/waybill/v1/bindings/waybill-a");
    assert.equal(详情甲.status, 200);
    assert.equal(详情甲.json.binding.id, "waybill-a");
    assert.equal(详情甲.json.binding.state, "unknown");
    assert.equal(详情甲.json.binding.reasonCode, "runtime-ambiguous");
    assert.equal(详情甲.json.binding.runtime, null);
    注销();
    // 2) 旧式本地 ID（不含 include 前缀）不得靠拆分冒号匹配 include:A
    注销 = 登记({ ...基快照, 条目ID: "waybill-a" });
    总览 = await 环.处理("/api/waybill/v1/overview");
    for (const 行 of 总览.json.bindings) {
      assert.equal(行.state, "waiting-load");
      assert.equal(行.reasonCode, "waiting-runtime");
    }
    注销();
    // 3) 正常对照：携带完整 Entry.id 的快照只归属对应条目，不串到另一条
    注销 = 登记({ ...基快照, 条目ID: "include:waybill-a", 消费者: true, 消费者资格: true });
    总览 = await 环.处理("/api/waybill/v1/overview");
    const 表1 = Object.fromEntries(总览.json.bindings.map((x) => [x.id, x]));
    assert.equal(表1["waybill-a"].state, "running");
    assert.equal(表1["waybill-a"].reasonCode, null);
    assert.equal(表1["waybill-b"].state, "waiting-load");
    assert.equal(表1["waybill-b"].reasonCode, "waiting-runtime");
    注销();
    // 4) 完整 Entry.id 的被动实例快照保持 passive 判断
    注销 = 登记({ ...基快照, 条目ID: "include:waybill-b", 消费者: false, 消费者资格: false });
    总览 = await 环.处理("/api/waybill/v1/overview");
    const 表2 = Object.fromEntries(总览.json.bindings.map((x) => [x.id, x]));
    assert.equal(表2["waybill-a"].state, "waiting-load");
    assert.equal(表2["waybill-b"].state, "passive");
    assert.equal(表2["waybill-b"].reasonCode, "passive");
    注销();
  } finally {
    await 环.停();
  }
});

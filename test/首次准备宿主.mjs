// RC.4 机制、接口、浏览器及双包演练。只有临时 profile 和模拟身份。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { setTimeout as 等待 } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { 取宿主登记表, 取管理站摘要, 服务身份 } from "../lib/panel-host.js";
import { 初始化个人面板, 核对个人面板 } from "../lib/panel-reservations.js";

const 场景 = process.argv[2];
const 跨代 = 场景.startsWith("B-跨代");
const 双包 = 场景.startsWith("D-") ? await import("./RC4解包复验.mjs") : null;
const 同代 = process.send && ["B-同代空闲", "B-同代在途", "B-同代核查", "B-同代撤权"].includes(场景) ? await import("./同代解包.mjs") : null;
const 浏览器演练 = !!同代 || (场景 === "B-浏览器" && !!process.send);
const 页面请求 = 浏览器演练 && once(process, "message");
const 依赖 = [process.env.DSH_RUNTIME_NODE_MODULES, process.env.DSH_NODE_MODULES,
  join(dirname(process.execPath), "..", "dsh", "node_modules")].find(p => p && existsSync(join(p, "@deepseek-ai", "cordis")));
const 地址 = 名 => pathToFileURL(join(依赖, "@deepseek-ai", 名, "lib/index.js")).href;
const 加载 = 名 => import(地址(名));
const { Context } = await 加载("cordis");
const { Loader } = await 加载("cordis-plugin-loader");
const { ConfigEditor } = await 加载("dsh-config-editor");
const boot = await 加载("dsh-app-boot");
let ctx = new Context();
const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-setup-")));
// 单独进程模拟持久目录和临时目录分离，所有写入仍留在测试根下。
if (双包 || 场景.startsWith("面板05") || (场景.startsWith("B-") && 场景 !== "B-临时目录")) {
  const 临时 = join(根, "tmp");
  mkdirSync(临时);
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = 临时;
}
const home = join(根, "模拟宿主"), dir = boot.resolveProfileDir("web", home);
const 清单 = join(dir, "package.json"), patchPath = join(dir, "cordis.patch.yml");
const 包名 = "dsh-waybill", id = "waybill-panel", 包 = join(dir, "node_modules", 包名);
const 声明 = { id, name: 包名, config: { mode: "panel" } };
async function 安装演练(request, 库号, pin, 请求) {
  const { 安装本机Codex } = await import(pathToFileURL(join(包, "lib/index.js")).href);
  const local = dirname(request.package), home = join(local, "home"), config = join(home, "config.toml");
  assert.match(local, /[\\/]waybill-ordinary-[a-z0-9_]+$/i);
  assert.equal(request.package, join(local, "waybill-codex.pyz"));
  const params = { 库号, python: request.python, 安装包: request.package, 摘要: request.digest,
    用户环境: { LOCALAPPDATA: local, CODEX_HOME: home, USERPROFILE: home } };
  const root = join(local, "Waybill-Codex");
  const before = readFileSync(config);
  const 允许 = existing => preview => {
    assert.deepEqual(preview, { config, root, store: 库号, existing });
    return true;
  };
  if (pin) {
    await assert.rejects(安装本机Codex(ctx, { ...params, 摘要: "0".repeat(64), 本人确认: () => assert.fail() }));
    assert.deepEqual(await 安装本机Codex(ctx, { ...params, 本人确认: () => false }), { cancelled: true });
    assert.equal(existsSync(pin) || existsSync(root), false);
    assert.deepEqual(readFileSync(config), before);
    // 模拟另一编辑器在本机配对确认与写配置之间保存。原配置不被覆盖，服务不得开放申请。
    const 并发修改 = Buffer.concat([before, Buffer.from("# concurrent edit\n")]);
    let 已改 = false;
    await assert.rejects(安装本机Codex(ctx, { ...params, 本人确认: 允许(false), 仍允许() {
      if (!已改 && existsSync(join(root, "install.json"))) {
        writeFileSync(config, 并发修改);
        已改 = true;
      }
      return true;
    } }));
    assert.ok(已改);
    assert.deepEqual(readFileSync(config), 并发修改);
    assert.equal((await (await 请求("grants/overview", "POST")).json()).invitationMode, "unpaired");
    writeFileSync(config, before);
  }
  const result = await 安装本机Codex(ctx, { ...params, 本人确认: 允许(!!pin) });
  if (pin) {
    const installed = readFileSync(config);
    assert.deepEqual(await 安装本机Codex(ctx, { ...params, 本人确认: 允许(true) }), { installed: true, changed: false });
    // 用隔离安装留下的公开登记复验嵌套安装和二次提交，绝不提供私钥。
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(root, "requests.sqlite"), { readOnly: true });
    try {
      const record = db.prepare("SELECT installation, service, program, public AS programKey FROM installation").get();
      const 原安装 = 取宿主登记表(ctx).安装Codex;
      await 原安装({ 库号, 核对许可: () => true, async 交付(描述, 提交) {
        await assert.rejects(原安装({ 库号, 核对许可: () => true, 交付: () => assert.fail() }));
        assert.equal(描述.service.service, record.service);
        assert.equal(提交({ ...record, installation: randomUUID() }), false);
        assert.equal(提交(record), true);
        assert.equal(提交(record), false);
      } });
    } finally {
      db.close();
    }
    assert.deepEqual(readFileSync(config), installed);
    if (request.upgrade) return result; // 升级专项在申请及派单后才提供新组件。
    // 从真实管理路由恢复本机配置。测试只提供隔离目录、本人确认和受信解释器。
    const { 本机安装环境 } = await import(pathToFileURL(join(包, "lib/identity-panel.js")).href);
    const 原环境 = 本机安装环境.取得;
    const 检查 = async () => {
      const { installId } = await (await 请求("grants/overview", "POST")).json();
      const 提交 = () => 请求("sessions/install", "POST", { installId });
      const r = await 提交();
      assert.equal((await 提交()).status, 409);
      return r.json();
    };
    const changed = Buffer.concat([before, Buffer.from("# keep other changes\n")]);
    const archive = join(包, "lib/waybill-codex.pyz");
    writeFileSync(archive, readFileSync(request.package), { flag: "wx" });
    const 原件 = ["config.before", "install.json", "requests.sqlite", "active.json", "endpoint.json"];
    const 身份原件 = () => 原件.map(f => readFileSync(join(root, f)));
    const 旧值 = 身份原件();
    let 同意 = false;
    本机安装环境.取得 = () => ({ python: params.python, 用户环境: params.用户环境,
      本人确认: preview => 允许(true)(preview) && 同意 });
    try {
      writeFileSync(config, changed);
      assert.deepEqual(await 检查(), { ok: true, status: "cancelled" });
      assert.deepEqual(readFileSync(config), changed);
      同意 = true;
      assert.deepEqual(await 检查(), { ok: true, status: "repaired" });
      const repaired = readFileSync(config);
      assert.deepEqual(repaired, Buffer.concat([changed, installed.subarray(before.length)]));
      assert.deepEqual(readFileSync(join(root, "config.before-" + createHash("sha256").update(changed).digest("hex"))), changed);
      assert.deepEqual(await 检查(), { ok: true, status: "verified" });
      assert.deepEqual(readFileSync(config), repaired);
      const conflict = Buffer.from("[mcp_servers.waybill]\ncommand='elsewhere'\n");
      writeFileSync(config, conflict);
      assert.equal((await 检查()).ok, false);
      assert.deepEqual(readFileSync(config), conflict);
      writeFileSync(config, installed);
      assert.deepEqual(身份原件(), 旧值);
      // 宿主已有配对时，原程序目录丢失也禁止重新建档。
      renameSync(root, root + ".original");
      try {
        assert.equal((await 检查()).ok, false);
        assert.equal(existsSync(root), false);
      } finally { renameSync(root + ".original", root); }
      assert.deepEqual(身份原件(), 旧值);
    } finally { 本机安装环境.取得 = 原环境; }
  }
  return result;
}
const profile = { name: "web", dir, home, patchPath, installAnchor: join(根, "app", "package.json"),
  overlayPaths: [], startedBundles: [包名] };
const hook = registerHooks({ resolve(name, context, next) {
  return name === "@deepseek-ai/dsh-llm" ? { shortCircuit: true, url: 地址("dsh-llm") } : next(name, context);
} });

async function 等到(fn, 说明) {
  for (let i = 0; i < 400; i++) {
    const 结果 = fn();
    if (结果) return 结果;
    await 等待(10);
  }
  assert.fail(说明);
}
const 服务 = 名 => 等到(() => ctx.get(名), 名);

async function 启动服务() {
  const 样本 = 双包 ? await 双包.准备会话(ctx, 根, 加载, 服务) : await 启动替身();
  return 启动网服(样本);
}

async function 启动替身() {
  const 重叠 = 场景 === "B-同项目路径";
  const 示例 = 浏览器演练 || 重叠 || 场景 === "B-程序安装";
  const header = { id: "session-" + randomUUID(), createdAt: Date.now(), ...(重叠 && { cwd: home }) };
  const live = { id: header.id, header };
  const 历史 = [];
  if (场景 === "B-同代核查") {
    Object.assign(live, { seq: 0, inheritedEventCount: 0,
      isOwnSeq: seq => seq >= 0 && seq < 历史.length,
      readEvents: async (from, to) => 历史.slice(from, to) });
    ctx.provide("jobs", { list: id => { assert.equal(id, live.id); return []; } });
  }
  ctx.provide("systemPrompt", { tools() {}, section() {}, getSectionOrder: () => 0 });
  ctx.plugin((await 加载("dsh-tools")).ToolsService);
  const messages = [], agents = new Map();
  const agent = { session: live, status: "idle", inbox: { nextTurn: [], nextStep: [] },
    async whenIdle() {},
    followup(msg) {
      messages.push(msg);
      const 发 = (type, data) => {
        const event = { type, data, ...(type.endsWith("/message") && { surfaceOp: "append" }) };
        if (场景 === "B-同代核查") 历史.push({ ...event, seq: live.seq++ });
        ctx.emit("session/event", live, event);
      };
      this.status = "running";
      const turn = messages.length;
      发("turn/start", { turn });
      发("step/start", { turn, step: 1 });
      发("user/message", msg);
      const finish = () => {
        发("assistant/message", { turn, step: 1, message: { role: "assistant", source: { kind: "model" },
          content: [{ type: "reasoning", text: "不可回传" },
            { type: "text", text: turn === 1 ? "汉🧵".repeat(9363) : "下一轮公开答复" }] } });
        发("turn/end", { turn, reason: { kind: "completed" } });
        this.status = "idle";
      };
      if (turn === 4) {
        this.cancel = (reason, options) => {
          assert.deepEqual(options, { keepInbox: true });
          assert.equal(this.status, "running");
          this.cancelled = (this.cancelled ?? 0) + 1;
          发("turn/end", { turn, reason: { kind: "aborted", reason } });
          this.status = "idle";
        };
      } else if (turn === 3 && 场景 !== "B-同代空闲") this.finish = finish;
      else setTimeout(finish, !浏览器演练 && turn === 1 ? 31500 : 20);
    } };
  ctx.provide("sessionController", { resolveAgent(id) {
    assert.ok(浏览器演练 || 场景 === "B-程序安装");
    assert.equal(id, live.id);
    agents.set(id, agent);
    return { agent };
  } });
  const 撤回代理 = 场景 !== "B-缺代理" && ctx.provide("agents", agents);
  ctx.provide("sessions", { flush: async s => s === live, get: id => 示例 && id === live.id ? live : undefined });
  ctx.provide("sessionQuery", { listSessions: () => 示例 ? [{ header, live: true }] :
    ["B-全新", "B-断线"].includes(场景) ? [] : assert.fail("不应读取对话") });
  ctx.provide("sessionProjections", { getProjections: () => ({ values: { title: "临时示例对话" } }) });
  // 普通模式只需知道已归档对话，不提供 workingDirectory，也不允许查项目或读取工作树。
  ctx.provide("workspaceRegistry", { archivedSessionIds: [],
    get: () => assert.fail("不应查询项目"),
    list: () => assert.fail("不应列举项目") });
  await 服务("tools");
  return { 撤回代理, live, messages, agent };
}

async function 启动网服(样本) {
  const { WebServer } = await 加载("dsh-host-webserver");
  let origin;
  for (let i = 0; ; i++) {
    const web = ctx.plugin(WebServer, { host: "127.0.0.1", port: 0 });
    origin = (await 服务("webServer")).getOrigin();
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    try {
      await fetch(origin + "/port-check", { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(3000) });
      break;
    } catch (e) {
      await web.dispose();
      if (e.cause?.message !== "bad port" || i >= 2) throw e;
    }
  }
  ctx.plugin(await 加载("dsh-client-connection"), { trustedHosts: [] });
  ctx.plugin((await 加载("dsh-device-hub")).default);
  const hub = await 服务("deviceHub"), auth = await 服务("connection.authentication");
  const owner = ctx.get("connection").createPeer({ principal: { kind: "owner" }, interactions: "answer" });
  hub.bindLogin(owner, { id: randomUUID(), kind: "browser", secure: false, loginAt: Date.now() });
  const key = randomUUID(), otherKey = randomUUID();
  const other = ctx.get("connection").createPeer({ principal: { kind: "owner" }, interactions: "answer" });
  hub.bindLogin(other, { id: randomUUID(), kind: "browser", secure: false, loginAt: Date.now() });
  auth.register({ authenticate: req => req.headers["x-test"] === key ? owner :
    req.headers["x-test"] === otherKey ? other :
    浏览器演练 && req.headers["sec-fetch-site"] === "same-origin" &&
      req.headers.referer === origin + "/fixture/index.html" ? owner : undefined });
  const headers = { Origin: origin, "Sec-Fetch-Site": "same-origin", "X-Waybill-Panel": "1",
    "X-Test": key, "Content-Type": "application/json" };
  const 请求 = (path, method = "GET", data = {}) => fetch(origin + "/api/waybill/v1/" + path,
    { headers, method, body: method === "POST" ? JSON.stringify(data) : undefined, redirect: "error", signal: AbortSignal.timeout(8000) });
  const 设置 = async (op, x = {}, extra = {}) => {
    const r = await fetch(origin + "/api/waybill/v1/setup/" + op, { method: "POST", headers: { ...headers, ...extra },
      body: typeof x === "string" ? x : JSON.stringify(x), redirect: "error", signal: AbortSignal.timeout(10000) });
    const text = await r.text();
    if (r.status === 403 && text === "forbidden") return { status: 403 }; // 宿主在插件之前拒绝跨站请求
    assert.ok(!text.includes("storeId") && !text.includes("locationId") && !text.includes("stateDir") && !text.includes("coordDir"));
    return { status: r.status, ...JSON.parse(text) };
  };
  return { 请求, key, origin, 设置, otherKey, owner, 样本 };
}

async function 加载宿主(缺库 = false) {
  const baseUrl = pathToFileURL(dir + "/").href;
  await ctx.plugin(Loader, { baseUrl });
  ctx.provide("profileContext", profile);
  const installed = boot.loadProfileDirectory("dsh", dir, profile.installAnchor);
  assert.deepEqual(installed.skippedBundles, []);
  const layer = installed.layers.find(x => x.packageName === 包名);
  assert.equal(realpathSync.native(layer.packageDir), 包);
  assert.deepEqual(layer.patches, [{ insert: [声明] }]);
  const resolution = await boot.createRuntimeResolution({ installAnchor: profile.installAnchor, home, profile: installed });
  ctx.plugin(boot.PluginPackages, { resolution });
  await 服务("pluginPackages");
  ctx.plugin(ConfigEditor);
  const ce = 服务身份(await 服务("configEditor"));
  const http = await 启动服务();
  ctx.plugin((await 加载("cordis-plugin-timer")).default);
  let ready;
  ctx.provide("appReady", { onReady(cb) { ready = cb; return () => {}; } });
  ctx.plugin((await 加载("dsh-hmr")).default, { base: baseUrl, root: [], debounce: 50 });
  await 服务("hmr");
  await 等到(() => ready, "HMR 未注册");
  await boot.mountRootInclude(ctx, join(dir, "cordis.yml"), boot.readProfilePatches("dsh", profile),
    pathToFileURL(join(dir, "app.js")).href);
  if (缺库) {
    await 等到(() => ce.entries().some(x => x.options.id === id && x.fiber?.state === 2), "等待管理条目启动");
    assert.equal(取管理站摘要(ctx).成员数, 0);
  } else await 等到(() => 取管理站摘要(ctx).有路由, "默认管理入口未挂载");
  ready();
  return { ...http, ce };
}

function 路径(ctx) {
  const p = ctx.get("profileContext");
  assert.equal(p.dir, boot.resolveProfileDir(p.name, p.home));
  assert.equal(p.patchPath, join(p.dir, "cordis.patch.yml"));
  for (const x of [p.home, p.dir]) assert.equal(realpathSync.native(x), x);
  const data = join(p.home, "waybill");
  const parent = join(data, "profiles-v8", p.name);
  return { parent, state: join(parent, "state"), mark: join(parent, "setup.json"), coord: join(data, "coord") };
}

function 写准备依据(parent, config) {
  const { storeId, locationId, stateDir, coordDir } = config;
  const request = "a".repeat(64), marker = join(parent, "setup.json");
  writeFileSync(marker, JSON.stringify({ request }), { flag: "wx" });
  const ids = [parent, marker, join(stateDir, "reservations.sqlite")].map(f => {
    const s = fs.lstatSync(f, { bigint: true });
    return [f, String(s.dev), String(s.ino)];
  });
  const digest = createHash("sha256").update(JSON.stringify([request, "personal-panel", stateDir, coordDir,
    storeId, locationId, ...ids])).digest("hex");
  writeFileSync(join(parent, "identity.json"), JSON.stringify({ digest }), { flag: "wx" });
}

async function 演练() {
  if (场景 === "配置读取副作用") {
    // 仅在独立临时目录复现。configEditor.load() 也走此函数，不能用于无写入预检。
    mkdirSync(dir, { recursive: true });
    const retired = "@deepseek-ai/dsh-experimental-schedule-bundle";
    writeFileSync(清单, JSON.stringify({ dsh: { profile: { bundles: [retired] } } }));
    const 前 = readFileSync(清单, "utf8");
    assert.deepEqual(boot.readProfileManifest("dsh", dir).dsh.profile.bundles, [retired]);
    assert.equal(readFileSync(清单, "utf8"), 前);
    boot.loadProfileDirectory("dsh", dir, profile.installAnchor);
    assert.deepEqual(JSON.parse(readFileSync(清单, "utf8")).dsh.profile.bundles, []);
    return;
  }
  mkdirSync(包, { recursive: true });
  mkdirSync(dirname(profile.installAnchor));
  writeFileSync(profile.installAnchor, JSON.stringify({ name: "fixture", version: "0.3.0-rc.2" }));
  // 临时启动器按自己的安装锚点解析两个宿主模块，仅转出已核准的运行时依赖。
  for (const host of ["dsh-app-boot", "dsh-official-bundles"]) {
    const path = join(dirname(profile.installAnchor), "node_modules", "@deepseek-ai", host);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "package.json"), JSON.stringify({ name: "@deepseek-ai/" + host, type: "module", main: "index.js" }));
    writeFileSync(join(path, "index.js"), "export * from " + JSON.stringify(地址(host)));
  }
  if (同代) 同代.装入(包, 0);
  else if (双包) 双包.装入旧包(包);
  else for (const f of ["lib", "cordis.patch.yml", "package.json"]) {
    cpSync(fileURLToPath(new URL("../" + f, import.meta.url)), join(包, f), { recursive: true });
  }
  if (场景 === "B-多插件" || 场景 === "B-兼容变化") {
    const other = join(dir, "node_modules", "other");
    mkdirSync(other);
    writeFileSync(join(other, "package.json"), JSON.stringify({ name: "other", version: "1.0.0",
      type: "module", main: "index.js", dsh: { bundle: { patch: "./cordis.patch.yml" } } }));
    writeFileSync(join(other, "index.js"), "export function apply(ctx) { ctx.provide('fixture', {}); }");
    writeFileSync(join(other, "cordis.patch.yml"), JSON.stringify([{ insert: [{ id: "other", name: "other" }] }]));
    profile.startedBundles.unshift("other");
  }
  const manifest = JSON.stringify({ name: "demo", dependencies: { [包名]: "file:test.tgz" }, dsh: { profile: { bundles: profile.startedBundles } } });
  if (场景 === "B-热安装") profile.startedBundles = [];
  writeFileSync(清单, manifest);
  writeFileSync(join(dir, "cordis.yml"), "[]\n");
  const 原 = [];
  if (双包 || 场景 === "清理后升级" || 场景 === "B-多插件") {
    原.push({ insert: [{ id: "fixture", name: "fixture", disabled: true, config: { keep: 1 } }] });
    mkdirSync(join(home, "waybill", "coord", "locks"), { recursive: true });
    writeFileSync(join(home, "waybill", "coord", "locks", "unrelated"), "keep");
  }
  const 手工配置 = 场景 === "已有配置" || 场景 === "B-手工旧库";
  const old = join(home, "waybill", "profiles", "web");
  const oldDB = join(old, "state", "reservations.sqlite");
  let 旧配置;
  if (跨代) {
    // 复刻 0.7.0-rc.8 首次准备格式，测试独立计算旧版物理身份摘要。
    const path = join(home, "waybill", "coord");
    mkdirSync(join(path, "locks"), { recursive: true });
    writeFileSync(join(path, "locks", "unrelated"), "keep");
    mkdirSync(old, { recursive: true });
    旧配置 = await 初始化个人面板(join(old, "state"), path);
    写准备依据(old, 旧配置);
    const db = new DatabaseSync(oldDB);
    try {
      // 模拟已经运行过的旧库，保留历史领取和未兑换邀请，二者都不应进入新库。
      db.exec("CREATE TABLE invitations (id TEXT PRIMARY KEY, digest TEXT NOT NULL, scope TEXT NOT NULL, deadline INTEGER NOT NULL) STRICT");
      db.exec("CREATE TABLE claims (binding TEXT, revision INTEGER, execution TEXT, checksum TEXT NOT NULL, PRIMARY KEY(binding, revision, execution)) STRICT");
      db.exec("INSERT INTO invitations VALUES ('fixture','expired','old',1)");
      db.exec("INSERT INTO claims VALUES ('fixture',1,'old','history')");
    } finally { db.close(); }
    原.push({ insert: [{ id: "fixture", name: "fixture", disabled: true, config: { keep: 1 } }] });
    if (场景 !== "B-跨代重装") 原.push({ id, name: 包名, config: 旧配置 });
  }
  if (手工配置) {
    const coord = join(根, "existing-coord");
    mkdirSync(coord);
    原.push({ id, name: 包名, config: await 初始化个人面板(join(根, "existing-state"), coord) });
  }
  if (场景 === "面板05-普通") {
    const data = join(home, "waybill");
    const parent = join(data, "profiles-v8", "web");
    const coord = join(data, "coord");
    mkdirSync(parent, { recursive: true });
    mkdirSync(coord, { recursive: true });
    const config = await 初始化个人面板(join(parent, "state"), coord);
    写准备依据(parent, config);
    原.push({ id, name: 包名, config });
  }
  if (场景 === "来源冲突" || 场景 === "B-上层覆盖") writeFileSync(join(home, "cordis.patch.yml"), JSON.stringify([声明]));
  if (场景 === "显式只读" || 场景 === "B-已有只读") 原.push(声明);
  if (场景 === "B-协调冲突") 原.push({ insert: [{ id: "old", name: 包名, disabled: true,
    config: { queueDir: join(根, "queue"), sessionId: "old", coordDir: join(根, "old-coord") } }] });
  if (场景 !== "全新" && 场景 !== "B-全新") writeFileSync(patchPath, "# fixture\n" + JSON.stringify(原));
  const { ce, 请求, key, origin, 设置, otherKey, owner, 样本 } = await 加载宿主();
  assert.equal((await fetch(origin + "/api/waybill/v1/overview", { redirect: "error", signal: AbortSignal.timeout(3000) })).status, 401);
  const 表 = 取宿主登记表(ctx);
  const 条目 = () => {
    const rows = ce.entries().filter(e => e.options.id === id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].fiber.state, 2);
    return rows[0];
  };
  const { parent, state, mark, coord } = 路径(条目().fiber.ctx);
  assert.equal(服务身份(条目().fiber.ctx.get("configEditor")), ce);
  const 服务器 = 服务身份(ctx.get("webServer"));
  const 管理器 = 服务身份(ctx.get("hmr"));
  async function 复核(config, patches, 待核对) {
    await 等到(() => 取管理站摘要(ctx).有路由, "应重新挂载管理入口");
    assert.equal(服务身份(ctx.get("webServer")), 服务器);
    assert.equal(服务身份(ctx.get("hmr")), 管理器);
    assert.deepEqual(条目().options.config, config);
    assert.deepEqual(ce.load().profile.patches, patches);
    assert.equal(readFileSync(清单, "utf8"), manifest);
    assert.equal(取管理站摘要(ctx).成员数, 1);
    const r = await 请求("overview");
    assert.equal(r.status, 200);
    const x = await r.json();
    assert.equal(x.pluginVersion, JSON.parse(readFileSync(join(包, "package.json"), "utf8")).version);
    const 动态 = config.mode === "personal-panel" && config.stateDir !== 旧配置?.stateDir && !手工配置;
    assert.equal(x.capabilities.dynamicBinding, 动态);
    if (场景.startsWith("B-")) assert.equal(x.capabilities.firstSetup, 动态 ? undefined : true);
    if (动态) {
      if (!双包) {
        assert.equal(x.capabilities.sessionScope, true);
        assert.equal(x.capabilities.projectScope, false);
      }
      assert.equal(x.capabilities.invitationCodes, true);
      assert.equal(x.capabilities.handshake, false);
      assert.equal(x.capabilities.rebind, undefined);
      assert.equal(核对个人面板(config).库号, config.storeId);
      const grants = await 请求("grants/overview", "POST");
      assert.equal(grants.status, 200);
      const 总表 = await grants.json();
      if ("invitationMode" in 总表) {
        assert.equal(总表.invitationMode, existsSync(join(home, "waybill", "profiles-v8", "web", "identity-pin.json")) ? "public" : "unpaired");
        assert.match(总表.installId, /^[0-9a-f-]{36}$/);
        delete 总表.installId;
        delete 总表.invitationMode;
      }
      if (浏览器演练 && "targetView" in 总表) {
        assert.match(总表.targetView, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        delete 总表.targetView;
      }
      if (待核对?.program && !待核对.hasApplication) {
        const [row] = 总表.bound;
        assert.ok(row.publicAction && row.publicView);
        assert.notEqual(row.publicView, 待核对.publicView);
        assert.deepEqual(总表, { ok: true, pending: [], bound: [{ ...待核对,
          publicAction: row.publicAction, publicView: row.publicView }] });
      } else if (待核对) {
        assert.equal(总表.pending.length, 1);
        const [row] = 总表.pending;
        assert.ok(row.publicAction && row.publicView);
        assert.notEqual(row.publicAction, 待核对.publicAction);
        assert.notEqual(row.publicView, 待核对.publicView);
        assert.deepEqual(总表, { ok: true, bound: [], pending: [{ ...待核对,
          publicAction: row.publicAction, publicView: row.publicView }] });
      } else assert.deepEqual(总表, { ok: true, bound: [], pending: [] });
    }
  }
  await 复核(原.find(r => r.id === id)?.config ?? 声明.config, 原);
  if (场景.startsWith("面板05")) {
    const config = 原.find(r => r.id === id)?.config ?? 声明.config;
    const 清单路径 = join(包, "package.json");
    const 原清单 = JSON.parse(readFileSync(清单路径, "utf8"));
    const 入口内容 = readFileSync(join(包, "lib", "index.js"));
    const 面板模块内容 = readFileSync(join(包, "lib", "panel.js"));
    const 面板脚本内容 = readFileSync(join(包, "lib", "client.js"));
    const 包补丁内容 = readFileSync(join(包, "cordis.patch.yml"));
    const 原origin = origin;
    const 服务器 = 服务身份(ctx.get("webServer"));
    const 管理器 = 服务身份(ctx.get("hmr"));
    const 原进程 = process.pid;
    const 读版本 = async () => {
      const r = await 请求("overview");
      assert.equal(r.status, 200);
      const x = await r.json();
      assert.equal(typeof x.pluginVersion, "string");
      return x.pluginVersion;
    };
    assert.equal(await 读版本(), 原清单.version, "更新前旧路由应报告原版本");
    const 基线 = await 管理器.runExclusive(async () => 管理器.reconcileProfile(["waybill-panel"]));
    assert.deepEqual(基线.pending, [], "基线重组不得有 pending");
    assert.equal(基线.restartReason, undefined, "基线重组不得要求重启");
    assert.equal(await 读版本(), 原清单.version, "基线重组后旧版本保持不变");
    const 换版 = async 版本 => {
      const 当前版本 = await 读版本();
      const 新清单 = { ...原清单, version: 版本 };
      writeFileSync(清单路径, JSON.stringify(新清单, null, 2) + "\n");
      await 等待(150);
      assert.equal(await 读版本(), 当前版本, "仅改清单、重组前旧路由仍应报告旧版本");
      assert.deepEqual(JSON.parse(readFileSync(清单路径, "utf8")), 新清单, "只改清单版本");
      assert.ok(readFileSync(join(包, "lib", "index.js")).equals(入口内容), "入口脚本不得被改动");
      assert.ok(readFileSync(join(包, "lib", "panel.js")).equals(面板模块内容), "面板模块不得被改动");
      assert.ok(readFileSync(join(包, "lib", "client.js")).equals(面板脚本内容), "面板脚本不得被改动");
      assert.ok(readFileSync(join(包, "cordis.patch.yml")).equals(包补丁内容), "包补丁不得被改动");
      const 结果 = await 管理器.runExclusive(async () => 管理器.reconcileProfile(["waybill-panel"]));
      assert.deepEqual(结果.pending, [], "连续清单更新后重组不得有 pending");
      assert.equal(结果.restartReason, undefined, "连续清单更新不得要求重启");
      await 复核(config, 原);
      assert.equal(await 读版本(), 版本, "重组后同一服务唯一入口应报告新版本");
      assert.equal(origin, 原origin, "不得更换服务地址");
      assert.equal(服务身份(ctx.get("webServer")), 服务器, "不得重启网络服务");
      assert.equal(服务身份(ctx.get("hmr")), 管理器, "不得重启或替换 HMR 管理器");
      assert.equal(process.pid, 原进程, "不得重启进程");
      assert.equal(取管理站摘要(ctx).有路由, true);
      assert.equal(取管理站摘要(ctx).成员数, 1);
      assert.deepEqual(条目().options.config, config, "原配置应保留");
    };
    await 换版("0.8.1");
    await 换版("0.8.2");
    return;
  }
  if (双包) return 双包.演练({ 场景, 样本, 根, home, 包, patchPath, ce, 管理器, 条目, 声明, 原, 复核, 请求, origin, 设置 });
  if (场景.startsWith("B-")) {
    const fixed = join(home, "waybill", "profiles-v8", "web");
    if (跨代) {
      const before = readFileSync(patchPath, "utf8");
      const 原件 = readFileSync(oldDB);
      const 空闲 = () => {
        assert.equal(readFileSync(patchPath, "utf8"), before);
        assert.equal(existsSync(fixed), false);
        assert.equal(readFileSync(join(coord, "locks", "unrelated"), "utf8"), "keep");
      };
      const 占用 = (待补记 = false, consumer) => {
        const db = new DatabaseSync(oldDB);
        const bindingId = "23b56beb-814e-45e9-8c57-844729760eb8";
        const entries = JSON.stringify(待补记 ?
          { entries: [], claims: [[bindingId, 1, "8e539db5-0c08-4b36-9467-4317b20ceb8f"]] } :
          [{ sessionId: "old", bindingId, revision: 1, consumer }]);
        try {
          db.prepare("UPDATE reservations SET entries=?, checksum=?").run(entries,
            createHash("sha256").update(旧配置.storeId).update(entries).digest("hex"));
        } finally { db.close(); }
      };
      if (场景 === "B-跨代占位" || 场景 === "B-跨代待补记") {
        async function 核实阻止(consumer, reason = "setup_pending") {
          占用(场景 === "B-跨代待补记", consumer);
          const 写入后 = readFileSync(oldDB);
          for (const op of ["status", "preview"]) {
            assert.deepEqual(await 设置(op), { status: 409, ok: false, reason });
            assert.deepEqual(readFileSync(oldDB), 写入后);
            空闲();
          }
        }
        await 核实阻止();
        if (场景 === "B-跨代占位") {
          // 按 RC.8 的字段顺序和物理目录标记构造已投递、尚未确认收尾的对话。
          const s = fs.lstatSync(coord, { bigint: true });
          const 标记 = createHash("sha256").update(旧配置.storeId)
            .update(JSON.stringify([coord, String(s.dev), String(s.ino)])).digest("hex");
          const consumer = { kind: "session", coord: 标记, life: randomUUID(), token: randomUUID(),
            pending: { id: randomUUID(), proof: null }, releasing: false };
          await 核实阻止(consumer);
          // 外层校验值仍正确，但缺少 RC.8 对话执行所需的 proof 字段。
          await 核实阻止({ ...consumer, pending: { id: consumer.pending.id } }, "setup_review");
        }
        return;
      }
      if (场景 === "B-跨代在用") {
        const db = new DatabaseSync(oldDB);
        try {
          db.exec("BEGIN EXCLUSIVE");
          assert.equal((await 设置("preview")).reason, "setup_review");
          空闲();
        } finally { db.close(); }
        return;
      }
      assert.equal((await 设置("status")).state, "reset");
      const 首次 = await 设置("preview");
      assert.equal(首次.state, "confirm-reset");
      assert.equal((await 设置("confirm", { reviewId: 首次.reviewId, confirmed: true })).reason, "setup_stale");
      空闲();
      assert.deepEqual(readFileSync(oldDB), 原件);
      const { reviewId } = await 设置("preview");
      const 确认 = { reviewId, confirmed: true, resetLegacy: true };
      if (场景 === "B-跨代变化") {
        占用();
        assert.equal((await 设置("confirm", 确认)).status, 409);
        空闲();
        return;
      }
      if (场景 === "B-跨代损坏") {
        writeFileSync(join(old, "identity.json"), "{}");
        assert.equal((await 设置("confirm", 确认)).status, 409);
        assert.equal((await 设置("preview")).reason, "setup_review");
        空闲();
        return;
      }
      if (场景 === "B-跨代中断") {
        ce.commit = async () => { throw new Error("模拟配置保存失败"); };
        assert.equal((await 设置("confirm", 确认)).reason, "setup_review");
        assert.equal(readFileSync(patchPath, "utf8"), before);
        assert.deepEqual(readFileSync(oldDB), 原件);
        assert.deepEqual(JSON.parse(readFileSync(join(fixed, "pre-0.8.json"))), 旧配置);
        assert.equal((await 设置("preview")).reason, "setup_review");
        return;
      }
      assert.equal((await 设置("confirm", 确认)).status, 202);
      const config = ce.load().profile.patches.at(-1).config;
      assert.notEqual(config.storeId, 旧配置.storeId);
      assert.equal(config.stateDir, join(fixed, "state"));
      await 复核(config, [原[0], { id, name: 包名, config }]);
      assert.equal((await 设置("status", { reviewId })).state, "ready");
      assert.equal((await 设置("confirm", 确认)).reason, "setup_stale");
      assert.equal((await 设置("preview")).reason, "setup_stale");
      assert.deepEqual(JSON.parse(readFileSync(join(fixed, "pre-0.8.json"))), 旧配置);
      assert.deepEqual(readFileSync(oldDB), 原件);
      assert.equal(readFileSync(join(coord, "locks", "unrelated"), "utf8"), "keep");
      await ctx.fiber.dispose();
      const fresh = new DatabaseSync(join(config.stateDir, "reservations.sqlite"), { readOnly: true });
      try {
        for (const name of ["claims", "invitations"]) {
          assert.equal(fresh.prepare("SELECT count(*) AS n FROM " + name).get().n, 0);
        }
      } finally { fresh.close(); }
      // 旧归档留在原处。同代启动只核对新库，不能再次提示跨代重置。
      ctx = new Context();
      const 新 = await 加载宿主();
      assert.equal((await 新.设置("status")).state, "ready");
      assert.equal((await 新.设置("preview")).status, 409);
      assert.equal(新.ce.load().profile.patches.at(-1).config.storeId, config.storeId);
      return;
    }
    if (浏览器演练) {
      // 静态页面由同一临时 WebServer 提供。Waybill 的 HTTP 请求均走产品路由。
      const [html] = await 页面请求;
      ctx.get("webServer").register({ kind: "prefix", path: "/fixture", auth: "anonymous",
        handler(req, res) {
          if (同代 && req.url === "/fixture/client.js") {
            return res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" })
              .end(readFileSync(join(包, "lib/client.js")));
          }
          if (req.url !== "/fixture/index.html") return res.writeHead(404).end();
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
        } });
      const 结束 = once(process, "disconnect");
      const 配对 = once(process, "message");
      process.send(origin);
      const [接入] = await Promise.race([配对, 结束]);
      if (同代) return 同代.演练({ 安装: 接入.installer, 场景, 样本, 包, 根, home, patchPath,
        管理器, 条目, 复核, 请求, 设置, 结束 });
      if (接入?.installer) {
        // 只替代临时用户、解释器及 Windows 本人确认，网页点击必须走产品路由。
        const { python, package: 来源 } = 接入.installer;
        const local = dirname(来源), codex = join(local, "home");
        assert.match(local, /[\\/]waybill-ordinary-[a-z0-9_]+$/i);
        assert.equal(来源, join(local, "waybill-codex.pyz"));
        const { 本机安装环境 } = await import(pathToFileURL(join(包, "lib/identity-panel.js")).href);
        const { storeId } = ce.load().profile.patches.at(-1).config;
        let count = 0;
        process.env.LOCALAPPDATA = local;
        本机安装环境.取得 = () => ({ python, 用户环境: { LOCALAPPDATA: local, USERPROFILE: codex, CODEX_HOME: codex },
          本人确认: x => {
            assert.deepEqual(x, { config: join(codex, "config.toml"), root: join(local, "Waybill-Codex"),
              store: storeId, existing: count >= 2 });
            return ++count >= 2;
          } });
        writeFileSync(join(包, "lib/waybill-codex.pyz"), readFileSync(来源), { flag: "wx" });
        process.send({ staged: true });
        await 结束;
        assert.equal(count, 3);
      }
      await 结束;
      const config = ce.load().profile.patches.at(-1).config;
      assert.equal(config.mode, "personal-panel");
      await 复核(config, [{ id, name: 包名, config }]);
      assert.equal((await 设置("status")).state, "ready");
      return;
    }
    const 未动 = () => {
      assert.equal(existsSync(fixed), false);
      assert.equal(readFileSync(清单, "utf8"), manifest);
      if (场景 === "B-全新") assert.equal(existsSync(patchPath), false);
      else assert.equal(readFileSync(patchPath, "utf8"), "# fixture\n" + JSON.stringify(原));
    };
    const 其他 = ce.entries().find(x => x.options.id === "other")?.fiber?.uid;
    if (手工配置) {
      assert.equal((await 设置("status")).reason, "setup_review");
      assert.equal((await 设置("preview")).reason, "setup_review");
      assert.equal(existsSync(join(home, "waybill")), false);
      未动();
      return;
    }
    if (场景 === "B-同项目路径") mkdirSync(join(coord, "locks"), { recursive: true });
    if (场景 === "B-实际仓库") mkdirSync(join(根, ".git"));
    const 拒绝原因 = { "B-临时目录": "setup_directory", "B-上层覆盖": "setup_profile", "B-实际仓库": "setup_git",
      "B-缺代理": "setup_host" }[场景];
    if (拒绝原因) {
      for (const op of ["status", "preview"]) assert.deepEqual(await 设置(op), { status: 503, ok: false, reason: 拒绝原因 });
      未动();
      return;
    }
    if (场景 === "B-协调缺失") {
      mkdirSync(join(home, "waybill", "queues"), { recursive: true });
      assert.equal((await 设置("preview")).reason, "setup_coordination");
      assert.equal(existsSync(coord), false);
      未动();
      return;
    }
    if (场景 === "B-已有只读" || 场景 === "B-协调冲突") {
      assert.equal((await 设置("preview")).reason, 场景 === "B-已有只读" ? "setup_profile" : "setup_coordination");
      未动();
      return;
    }
    if (场景 === "B-清单迁移") {
      const m = JSON.parse(manifest);
      m.dependencies["@deepseek-ai/dsh-cua-bundle"] = "1";
      writeFileSync(清单, JSON.stringify(m));
      assert.equal((await 设置("preview")).reason, "setup_profile");
      assert.equal(readFileSync(清单, "utf8"), JSON.stringify(m));
      return;
    }
    if (场景 === "B-残留") {
      mkdirSync(fixed, { recursive: true });
      writeFileSync(join(fixed, "setup.json"), "interrupted");
      assert.equal((await 设置("status")).reason, "setup_review");
      assert.equal((await 设置("preview")).reason, "setup_review");
      assert.deepEqual(readdirSync(fixed), ["setup.json"]);
      return;
    }
    if (场景 === "B-目录替换") mkdirSync(coord, { recursive: true });
    const 目录快照 = () => readdirSync(home, { recursive: true }).sort();
    const 预检前 = 目录快照();
    assert.deepEqual(await 设置("status"), { status: 200, ok: true, state: "available" });
    const preview = await 设置("preview");
    assert.equal(preview.state, "confirm");
    const { reviewId } = preview, x = { reviewId, confirmed: true };
    assert.deepEqual(目录快照(), 预检前);
    未动();
    if (场景 === "B-代理更换") {
      样本.撤回代理();
      ctx.provide("agents", new Map());
      assert.equal((await 设置("confirm", x)).reason, "setup_stale");
      assert.equal((await 设置("status")).state, "available");
      未动();
      return;
    }
    if (场景 === "B-兼容变化") {
      const file = join(dir, "node_modules", "other", "package.json");
      const pkg = JSON.parse(readFileSync(file, "utf8"));
      pkg.engines = { dsh: ">=99.0.0" };
      writeFileSync(file, JSON.stringify(pkg));
      assert.equal((await 设置("confirm", x)).status, 409);
      assert.equal((await 设置("preview")).status, 503);
      assert.equal(ce.entries().find(e => e.options.id === "other").fiber.uid, 其他);
      未动();
      return;
    }
    const 故障 = {
      "B-记录失败": ["writeFileSync", join(fixed, "setup.json")],
      "B-建库失败": ["mkdirSync", join(fixed, "state")],
      "B-独立依据失败": ["writeFileSync", join(fixed, "identity.json")],
      "B-协调创建失败": ["mkdirSync", coord],
      "B-库文件失败": ["openSync", join(fixed, "state", "reservations.sqlite")],
    }[场景];
    if (故障) {
      const [method, target] = 故障;
      const orig = fs[method];
      let 注入 = 0;
      try {
        fs[method] = function (path, ...args) {
          if (path === target) { 注入++; throw new Error("模拟磁盘故障"); }
          return orig(path, ...args);
        };
        syncBuiltinESMExports();
        assert.equal((await 设置("confirm", x)).reason, "setup_review");
      } finally { fs[method] = orig; syncBuiltinESMExports(); }
      assert.equal(注入, 1);
      assert.equal(existsSync(target), false);
      assert.equal(existsSync(join(fixed, "state", "reservations.sqlite")), 场景 === "B-独立依据失败");
      await 复核(声明.config, 原);
      await ctx.fiber.dispose();
      ctx = new Context();
      const 新 = await 加载宿主();
      assert.equal((await 新.设置("preview")).reason, "setup_review");
      assert.equal(existsSync(target), false);
      return;
    }
    if (场景 === "B-通道冲突")
      ctx.get("webServer").registerUpgrade({ path: "/api/waybill/client", auth: "anonymous", handler() {} });
    if (场景 === "B-拒绝") {
      assert.equal((await 设置("confirm", x, { Origin: "http://localhost" })).status, 403);
      assert.equal((await 设置("confirm", x, { "X-Test": otherKey })).status, 409);
      for (const bad of [{ ...x, stateDir: 根 }, { ...x, confirmed: false }, { ...x, mode: "personal-panel" },
        JSON.stringify(x).replace("{", '{"confirmed":false,')]) assert.equal((await 设置("confirm", bad)).status, 400);
      assert.equal((await 设置("status", { path: 根 })).status, 400);
      assert.equal((await 设置("preview")).status, 200);
      assert.equal((await 设置("confirm", x)).reason, "setup_stale");
      未动();
      return;
    }
    if (场景 === "B-失权") {
      const 原独占 = ce.exclusive.bind(ce);
      ce.exclusive = fn => 原独占(() => { ctx.get("deviceHub").peers.get(owner).ended.abort(); return fn(); });
      assert.equal((await 设置("confirm", x)).status, 403);
      未动();
      return;
    }
    if (场景 === "B-目录替换" || 场景 === "B-过期" || 场景 === "B-失效") {
      if (场景 === "B-目录替换") { renameSync(coord, coord + "-old"); mkdirSync(coord); }
      if (场景 === "B-过期") {
        const now = performance.now.bind(performance);
        performance.now = () => now() + 61000;
      }
      if (场景 === "B-失效") writeFileSync(patchPath, "# changed\n[]");
      assert.equal((await 设置("confirm", x)).reason, "setup_stale");
      assert.equal((await 设置("confirm", x)).reason, "setup_stale");
      assert.equal(existsSync(fixed), false);
      return;
    }
    if (场景 === "B-未生效覆盖") {
      writeFileSync(patchPath, JSON.stringify([{ insert: [{ id: "more", name: "fixture", disabled: true }] }]));
      assert.notEqual((await 设置("confirm", x)).status, 202);
      assert.equal(existsSync(fixed), false);
      return;
    }
    if (场景 === "B-跨进程") {
      const lock = 地址("dsh-atomic-write");
      const child = spawn(process.execPath, ["--input-type=module", "-e",
        'import { withFileLock } from ' + JSON.stringify(lock) + ';' +
        'import { mkdirSync, writeFileSync } from "node:fs";' +
        'await withFileLock(process.argv[1], async () => { console.log("locked");' +
        'await new Promise(r => setTimeout(r, 300)); mkdirSync(process.argv[2], {recursive:true});' +
        'writeFileSync(process.argv[3], "other", {flag:"wx"}); });',
        清单, fixed, join(fixed, "setup.json")], { windowsHide: true });
      const exit = once(child, "exit");
      assert.equal((await once(child.stdout, "data"))[0].toString().trim(), "locked");
      const [r, [code]] = await Promise.all([设置("confirm", x), exit]);
      assert.equal(code, 0);
      assert.equal(r.reason, "setup_review");
      assert.deepEqual(readdirSync(fixed), ["setup.json"]);
      return;
    }
    if (场景 === "B-配置写入失败") {
      const commit = ce.commit.bind(ce);
      ce.commit = (before, expected, rewrite) => commit(before, expected, doc => {
        rewrite(doc);
        throw new Error("模拟配置提交中断");
      });
      assert.equal((await 设置("confirm", x)).reason, "setup_review");
      await 复核(声明.config, 原);
      assert.equal((await 设置("preview")).reason, "setup_review");
      assert.ok(existsSync(join(fixed, "identity.json")));
      return;
    }
    if (场景 === "B-重组失败") {
      const 原重组 = ce.reconcile.bind(ce);
      ce.reconcile = (patches, required) => {
        if (required?.includes(id)) throw new Error("模拟提交失败");
        return 原重组(patches, required);
      };
      assert.equal((await 设置("confirm", x)).reason, "setup_review");
      await 复核(声明.config, 原);
      assert.equal((await 设置("preview")).reason, "setup_review");
      assert.ok(existsSync(join(fixed, "state", "reservations.sqlite")));
      return;
    }
    if (场景 === "B-断线") {
      const 旧 = 表.管理站.成员们.get(表.管理站.拥有者), fn = 旧.处理;
      旧.处理 = (req, res, peer, route) => {
        route.signal.addEventListener("abort", () => res.destroy(), { once: true });
        return fn(req, res, peer, route);
      };
      await assert.rejects(设置("confirm", x), /fetch failed/);
      await 等到(() => 取管理站摘要(ctx).有路由, "新路由");
    } else if (场景 === "B-并发") {
      const results = await Promise.all([设置("confirm", x), 设置("confirm", x)]);
      assert.equal(results.filter(r => r.status === 202).length, 1);
    } else if (场景 === "B-双登录") {
      const 第二 = { "X-Test": otherKey };
      const y = await 设置("preview", {}, 第二);
      assert.equal(y.state, "confirm");
      const results = await Promise.all([设置("confirm", x), 设置("confirm", { ...x, reviewId: y.reviewId }, 第二)]);
      assert.equal(results.filter(r => r.status === 202).length, 1);
      const 首个 = results[0].status === 202;
      const config = ce.load().profile.patches.at(-1).config;
      await 复核(config, [...原, { id, name: 包名, config }]);
      const checks = await Promise.all([设置("status", { reviewId }), 设置("status", { reviewId: y.reviewId }, 第二)]);
      assert.equal(checks[首个 ? 0 : 1].state, "ready");
      assert.equal(checks[首个 ? 1 : 0].status, 409);
      return;
    } else {
      assert.deepEqual(await 设置("confirm", x), { status: 202, ok: true, state: "verify" });
    }
    const config = ce.load().profile.patches.at(-1).config;
    await 复核(config, [...原, { id, name: 包名, config }]);
    assert.deepEqual(await 设置("status", { reviewId }), { status: 200, ok: true,
      state: "ready" });
    if (场景 === "B-程序安装") {
      const { 安装Codex接入 } = await import(pathToFileURL(join(包, "lib/index.js")).href);
      const pin = join(fixed, "identity-pin.json");
      const lines = createInterface({ input: process.stdin });
      const input = lines[Symbol.asyncIterator]();
      const send = data => console.log("WB:" + JSON.stringify(data));
      const receive = async () => JSON.parse((await input.next()).value);
      try {
        const 预检 = { 库号: config.storeId, 核对许可: () => false, 交付: () => assert.fail("未授权安装") };
        await assert.rejects(安装Codex接入(ctx, 预检));
        await assert.rejects(安装Codex接入(ctx, { ...预检, 库号: randomUUID(), 核对许可: () => true }));
        assert.equal(existsSync(pin), false);
        assert.equal(existsSync(join(fixed, "identity-v1")), false);
        const 安装页 = async () => (await (await 请求("grants/overview", "POST")).json()).installId;
        const 原号 = await 安装页(), installId = await 安装页();
        const 安装 = data => 请求("sessions/install", "POST", data);
        assert.notEqual(原号, installId);
        assert.equal((await 安装({ installId: 原号 })).status, 409);
        for (const extra of [{ approved: true }, { python: "x" }, { package: "x" }, { digest: "x" }])
          assert.equal((await 安装({ installId, ...extra })).status, 400);
        assert.deepEqual(await (await 安装({ installId })).json(), { ok: false, reason: "package" });
        assert.equal((await 安装({ installId })).status, 409);
        assert.equal(existsSync(pin), false);
        const 选中 = async (post = 请求, 公开 = true) => {
          const { items } = await (await post("sessions/list", "POST")).json();
          assert.equal(items.length, 1);
          const res = await post("sessions/preview", "POST", { choiceId: items[0].choiceId, ...(公开 && { flow: "public" }) });
          if (!公开) {
            assert.equal(res.status, 400);
            assert.ok(!("selectionId" in await res.json()));
            return;
          }
          const page = await res.json();
          assert.ok(page.selectionId);
          if (公开) {
            assert.equal(page.flow, "public");
            assert.equal(page.bindingUntil, null);
            assert.equal(page.timeoutMinutes, null);
            assert.ok(!("expiresAt" in page));
          }
          return { selectionId: page.selectionId };
        };
        const 邀请 = (selection, post = 请求, terms = { bindingUntil: null, timeoutMinutes: null }) =>
          post("sessions/invite", "POST", { ...selection, ...terms });
        await 选中(请求, false);
        const { installer } = await receive();
        send(await 安装演练(installer, config.storeId, pin, 请求));
        assert.ok(existsSync(pin));
        const 另一登录 = (path, method, body = {}) => fetch(origin + "/api/waybill/v1/" + path, {
          method, headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "X-Waybill-Panel": "1",
            "X-Test": otherKey, "Content-Type": "application/json" },
          body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(5000)
        });
        // 旧页面无法生成选择号或取回旧码，另一登录页也不能抢占目标。
        await 选中(另一登录, false);
        assert.equal((await 另一登录("invitations/list", "POST")).status, 400);
        const overview = async (post = 请求) => {
          const data = await (await post("grants/overview", "POST", {})).json();
          assert.equal(data.ok, true);
          assert.deepEqual(data.bound, []);
          for (const item of data.pending) {
            for (const k of ["inviteId", "requestId", "sessionId", "source", "threadId", "programKey", "actionId", "applicationView", "inviteView"])
              assert.ok(!(k in item), k);
          }
          return data.pending;
        };
        const dismiss = (row, decision, post = 请求) =>
          post("sessions/dismiss", "POST", { actionId: row.publicAction, decision });
        const decide = (row, decision, post = 请求) =>
          post("sessions/decide", "POST", { actionId: row.publicAction, decision });
        const 改期 = (row, bindingUntil, timeoutMinutes, post = 请求) =>
          post("sessions/terms", "POST", { actionId: row.publicAction, bindingUntil, timeoutMinutes });
        const 来源 = (row, post = 请求) => post("sessions/source", "POST", { publicView: row.publicView });
        const 指令 = (row, post = 请求) => post("sessions/instruction", "POST", { publicView: row.publicView });
        const issued = await (await 邀请(await 选中())).json();
        const [first] = await overview(), [next] = await overview();
        assert.equal(first.publicView, issued.publicView);
        assert.equal((await 指令(first, 另一登录)).status, 409);
        assert.equal((await (await 指令(first)).json()).instruction, issued.instruction);
        assert.ok(first.publicView && first.publicView === next.publicView);
        assert.notEqual(first.publicAction, next.publicAction);
        assert.equal((await dismiss(first, "cancel")).status, 409);
        assert.equal((await dismiss(next, "cancel", 另一登录)).status, 409);
        assert.equal((await dismiss(next, "approve")).status, 400);
        assert.equal((await dismiss(next, "reject")).status, 409);
        assert.deepEqual(await (await dismiss(next, "cancel")).json(), { ok: true, status: "cancelled" });
        assert.equal((await dismiss(next, "cancel")).status, 409);
        assert.deepEqual(await overview(), []);
        const stale = await 选中(), chosen = await 选中(), concurrent = await 选中(另一登录);
        assert.equal((await 指令(first)).status, 409);
        assert.equal((await 请求("invitations/issue", "POST", chosen)).status, 400);
        assert.equal((await 邀请(chosen, 另一登录)).status, 409);
        assert.equal((await 邀请(stale)).status, 409);
        assert.equal((await 邀请({ ...chosen, sessionId: 样本.live.id })).status, 400);
        assert.equal((await 请求("sessions/invite", "POST", chosen)).status, 400);
        const end = Date.now() + 86400000;
        const result = await (await 邀请(chosen, 请求, { bindingUntil: end, timeoutMinutes: 13 })).json();
        assert.ok(result.ok);
        assert.equal(result.bindingUntil, end);
        assert.equal(result.timeoutMinutes, 13);
        assert.deepEqual(result.actions, ["dispatch", "status", "reply"]);
        assert.equal((await 另一登录("invitations/issue", "POST", concurrent)).status, 400);
        assert.equal((await 邀请(concurrent, 另一登录)).status, 409);
        assert.equal((await 邀请(chosen)).status, 409);
        const list = await (await 请求("sessions/list", "POST")).json();
        assert.equal(list.items[0].blocked, "pending");
        assert.ok(!list.items[0].choiceId);
        const inspect = () => 请求("sessions/inspect", "POST", { inviteId: result.inviteId });
        assert.equal((await (await inspect()).json()).status, "open");
        const [open] = await overview();
        assert.equal(open.hasApplication, false);
        assert.equal(open.bindingUntil, end);
        assert.equal(open.timeoutMinutes, 13);
        assert.equal((await 来源(open)).status, 409);
        assert.equal((await 改期(open, null, 13, 另一登录)).status, 409);
        assert.equal((await 改期(open, null, 0)).status, 400);
        assert.equal((await 改期(open, null, 13)).status, 200);
        assert.equal((await 指令(open)).status, 409);
        const [extended] = await overview();
        assert.equal((await (await 指令(extended)).json()).instruction, result.instruction);
        assert.equal(extended.deadline, open.deadline);
        assert.equal(extended.bindingUntil, null);
        assert.notEqual(open.publicView, first.publicView);
        assert.equal((await dismiss(next, "cancel")).status, 409);
        send(result);
        const receipt = await receive();
        assert.equal((await 指令(extended)).status, 409);
        assert.equal((await dismiss(open, "cancel")).status, 409);
        const [initial] = await overview();
        assert.equal(initial.timeoutMinutes, 13);
        assert.equal(initial.bindingUntil, null);
        assert.equal((await 来源(initial, 另一登录)).status, 409);
        const source = await (await 来源(initial)).json();
        assert.ok(source.threadId === receipt.threadId && initial.threadShort === receipt.threadId.slice(-8));
        const [oldPage] = await overview(另一登录);
        assert.equal((await 改期(initial, end, null)).status, 200);
        assert.equal((await decide(oldPage, "approve", 另一登录)).status, 409);
        assert.equal((await 改期(oldPage, null, 5, 另一登录)).status, 409);
        assert.equal((await 来源(initial)).status, 409);
        const [pending] = await overview();
        assert.notEqual(pending.publicView, initial.publicView);
        assert.equal(pending.bindingUntil, end);
        assert.equal(pending.timeoutMinutes, null);
        assert.deepEqual(pending.actions, result.actions);
        assert.notEqual(pending.publicView, open.publicView);
        assert.equal(pending.program, "codex");
        assert.equal(pending.targetAvailable, true);
        assert.equal(pending.deadline, receipt.confirmBy);
        assert.equal(pending.comparison, receipt.comparison);
        assert.equal(pending.clientId, receipt.clientId);
        assert.equal((await dismiss(pending, "cancel")).status, 409);
        const view = await (await inspect()).json();
        assert.equal(view.title, "临时示例对话");
        assert.equal(view.status, "pending");
        for (const k of ["status", "clientId", "comparison", "confirmBy"]) assert.equal(view[k], receipt[k]);
        for (const k of ["sessionId", "requestId", "runtime", "serverKey", "programKey"]) assert.ok(!(k in view));
        // 在同一隔离宿主卸载和重新装配普通模式，无需安装者再次交付。
        const before = readFileSync(pin);
        await ce.edit(条目(), () => 声明.config);
        await 复核(声明.config, 原);
        assert.equal(表.安装Codex, undefined);
        await ce.edit(条目(), () => config);
        await 复核(config, [...原, { id, name: 包名, config }], pending);
        const restored = await (await inspect()).json();
        assert.deepEqual(restored, view);
        assert.ok(readFileSync(pin).equals(before));
        assert.equal((await dismiss(pending, "reject")).status, 409);
        const [again] = await overview();
        assert.equal(again.comparison, receipt.comparison);
        assert.ok((await (await 来源(again)).json()).threadId === receipt.threadId);
        assert.notEqual(again.publicView, pending.publicView);
        样本.live.header.createdAt++;
        assert.equal((await inspect()).status, 409);
        const [offline] = await overview();
        assert.equal(offline.targetAvailable, false);
        assert.equal((await decide(offline, "approve")).status, 409);
        assert.notEqual(offline.title, view.title);
        assert.notEqual(offline.publicView, again.publicView);
        const [other] = await overview(另一登录);
        const decisions = await Promise.all([dismiss((await overview())[0], "reject"), dismiss(other, "reject", 另一登录)]);
        assert.deepEqual(decisions.map(r => r.status).sort(), [200, 409]);
        assert.equal((await dismiss(offline, "reject")).status, 409);
        assert.equal((await dismiss(other, "reject", 另一登录)).status, 409);
        assert.deepEqual(await overview(), []);
        样本.live.header.createdAt--;
        assert.equal((await (await inspect()).json()).status, "rejected");
        send({ verified: true });
        assert.deepEqual(await receive(), { status: "rejected" });
        assert.deepEqual(await overview(), []);
        const second = await (await 邀请(await 选中())).json();
        assert.ok(second.ok);
        send(second);
        const fresh = await receive();
        const [ready] = await overview(), [also] = await overview(另一登录);
        assert.equal(ready.clientId, receipt.clientId);
        assert.equal(ready.comparison, fresh.comparison);
        const ask = (id = 样本.live.id, createdAt = 样本.live.header.createdAt) => ctx.get("tools").checkGuards({
          name: "ask_user_question", agent: { session: { header: { id, createdAt } } }
        });
        assert.equal(ask(), undefined);
        assert.equal((await decide(ready, "approve", 另一登录)).status, 409);
        const approvals = await Promise.all([decide(ready, "approve"), decide(also, "approve", 另一登录)]);
        assert.deepEqual(approvals.map(r => r.status).sort(), [200, 409]);
        assert.ok(ask());
        assert.equal(ask("not-this-target"), undefined);
        assert.equal(ask(样本.live.id, 样本.live.header.createdAt + 1), undefined);
        const bound = async (次数 = 0) => {
          const data = await (await 请求("grants/overview", "POST")).json();
          assert.deepEqual(data.pending, []);
          assert.equal(data.bound.length, 1);
          const [row] = data.bound;
          assert.ok(row.targetAvailable);
          assert.equal(row.callCount, 次数);
          assert.equal(row.clientId, receipt.clientId);
          for (const k of ["inviteId", "bindingId", "threadId", "requestId", "sessionId"]) assert.ok(!(k in row));
          return row;
        };
        const firstGrant = await bound();
        assert.equal(firstGrant.bindingUntil, null);
        const indicators = async () => (await (await 请求("grants/indicators", "POST")).json()).items;
        const marks = await indicators();
        assert.equal(marks.length, 1);
        assert.ok(marks[0].expiresAt > Date.now() && marks[0].expiresAt <= Date.now() + 60000);
        assert.deepEqual(Object.keys(marks[0]).sort(), ["expiresAt", "key"]);
        assert.equal((await 改期(firstGrant, end, 12)).status, 200);
        const updated = await bound();
        assert.equal(updated.bindingUntil, end);
        assert.equal(updated.timeoutMinutes, 12);
        assert.equal((await decide(firstGrant, "revoke")).status, 409);
        assert.equal((await (await 请求("sessions/list", "POST")).json()).items[0].blocked, "bound");
        assert.equal(样本.messages.length, 0);
        send({ approved: true });
        const approved = await receive();
        assert.equal(approved.status, "approved");
        assert.equal(approved.clientId, ready.clientId);
        assert.equal(样本.messages.length, 2);
        assert.ok(样本.messages[0].content[0].text.endsWith("\n\n只接收一次。\n第二行"));
        const afterTask = await bound(2);
        await ce.edit(条目(), () => 声明.config);
        await 复核(声明.config, 原);
        assert.ok(ask());
        await ce.edit(条目(), () => config);
        await 复核(config, [...原, { id, name: 包名, config }], afterTask);
        assert.ok(ask());
        assert.equal((await decide(updated, "revoke")).status, 409);
        send({ restored: true });
        assert.deepEqual(await receive(), approved);
        assert.equal(样本.messages.length, 2);
        // 只观察本临时宿主的 HTTP 生命周期，不读取报文。先确认已阻塞，再要求断开。
        const 请求开始 = channel("http.server.request.start"), 活跃 = new Map();
        function 观察({ request, response }) {
          if (request.url !== "/waybill/task") return;
          活跃.set(response, Date.now());
          response.once("close", () => 活跃.delete(response));
        }
        const 已等待 = () => 等到(() => [...活跃.values()].some(t => Date.now() - t > 150), "未收到阻塞等待");
        请求开始.subscribe(观察);
        try {
          send({ verified: true });
          if (installer.upgrade) {
            assert.deepEqual(await receive(), { update: true });
            assert.equal(样本.agent.status, "running");
            const local = dirname(installer.package), codex = join(local, "home");
            const component = join(包, "lib/waybill-codex.pyz");
            writeFileSync(component, readFileSync(join(local, "update.pyz")), { flag: "wx" });
            const { 本机安装环境 } = await import(pathToFileURL(join(包, "lib/identity-panel.js")).href);
            const 原环境 = 本机安装环境.取得;
            let 同意 = false, 核对数 = 0;
            本机安装环境.取得 = () => ({ python: installer.python, 用户环境: {
              LOCALAPPDATA: local, USERPROFILE: codex, CODEX_HOME: codex
            }, 本人确认: preview => {
              assert.ok(preview.existing && preview.store === config.storeId);
              assert.equal(preview.update === true, 核对数++ < 2);
              return 同意;
            } });
            try {
              const active = join(local, "Waybill-Codex", "active.json");
              const 原指针 = readFileSync(active);
              const 检查 = async () => (await 安装({ installId: await 安装页() })).json();
              assert.deepEqual(await 检查(), { ok: true, status: "cancelled" });
              assert.deepEqual(readFileSync(active), 原指针);
              同意 = true;
              assert.deepEqual(await 检查(), { ok: true, status: "updated" });
              const next = JSON.parse(readFileSync(active));
              assert.equal(next.previous, JSON.parse(原指针).current);
              assert.notEqual(next.current, next.previous);
              assert.deepEqual(await 检查(), { ok: true, status: "verified" });
              assert.equal(核对数, 3);
              assert.equal(样本.messages.length, 3);
              assert.equal(样本.agent.status, "running");
              await bound(3);
              send({ updated: true });
            } finally { 本机安装环境.取得 = 原环境; }
          }
          for (const mode of ["cancel", "eof"]) {
            assert.deepEqual(await receive(), { checking: mode });
            await 已等待();
            send({ waiting: true });
            assert.deepEqual(await receive(), { closed: true });
            await 等到(() => !活跃.size, "停止等待后连接仍在");
            assert.equal(样本.agent.status, "running");
            send({ disconnected: true });
          }
          assert.deepEqual(await receive(), { running: true });
          assert.equal(样本.messages.length, 3);
          assert.equal(样本.agent.status, "running");
          send({ revoking: true });
          await 已等待();
        } finally {
          请求开始.unsubscribe(观察);
        }
        assert.equal((await decide(await bound(3), "revoke")).status, 200);
        assert.ok(ask());
        assert.ok((await (await 请求("sessions/list", "POST")).json()).items[0].blocked);
        assert.deepEqual(await indicators(), []);
        assert.deepEqual(await overview(), []);
        send({ revoked: true });
        assert.deepEqual(await receive(), { status: "revoked" });
        assert.equal(样本.messages.length, 3);
        样本.agent.finish();
        await 等到(() => !ask(), "撤权后确认原任务已收尾才解除保护");
        assert.deepEqual(await overview(), []);
        const timed = await (await 邀请(await 选中())).json();
        send(timed);
        const last = await receive();
        const [lastRow] = await overview();
        assert.equal(lastRow.comparison, last.comparison);
        assert.equal((await decide(lastRow, "approve")).status, 200);
        assert.ok(ask());
        assert.equal((await 改期(await bound(), null, 1)).status, 200);
        send({ timed: true });
        assert.deepEqual(await receive(), { timedOut: true });
        assert.equal(样本.agent.cancelled, 1);
        assert.equal(样本.messages.length, 4);
        const third = await bound(1);
        const limit = Date.now() + 1800;
        assert.equal((await 改期(third, limit, null)).status, 200);
        await 等到(() => !ask(), "限时授权到期后恢复提问");
        assert.ok(Date.now() >= limit);
        assert.deepEqual(await overview(), []);
        assert.deepEqual(await indicators(), []);
        assert.equal((await decide(third, "revoke")).status, 409);
        send({ expired: true });
        assert.deepEqual(await receive(), { status: "expired" });
        send({ empty: true });
      } finally { lines.close(); }
      return;
    }
    if (场景 === "B-同项目路径") {
      assert.equal((await 请求("projects/list", "POST")).status, 400);
      const { items } = await (await 请求("sessions/list", "POST")).json();
      assert.equal(items.length, 1);
      assert.equal(items[0].title, "临时示例对话");
      assert.equal((await 请求("sessions/preview", "POST", { choiceId: items[0].choiceId })).status, 400);
      assert.equal((await 请求("sessions/preview", "POST", { choiceId: items[0].choiceId, flow: "public" })).status, 409);
      for (const 行 of items) {
        for (const k of ["sessionId", "cwd", "branch", "worktree", "worktreeShort"]) assert.ok(!(k in 行), k);
      }
      assert.deepEqual(readdirSync(join(coord, "locks")), []);
    }
    if (场景 === "B-全新" || 场景 === "B-断线") {
      const { capabilities } = await (await 请求("overview")).json();
      for (const key of ["sessionScope", "targetSelection", "invitationCodes", "applicationReview", "applicationApproval"])
        assert.equal(capabilities[key], true, key);
      const 列表 = await (await 请求("sessions/list", "POST")).json();
      assert.equal(列表.ok, true);
      assert.deepEqual(列表.items, []);
      assert.ok(列表.confirmBy > Date.now());
    }
    if (场景 === "B-全新" && process.platform === "win32") {
      // 只测安装前的管理路由。临时包占位和不存在的解释器都不能运行。
      const { 本机安装环境 } = await import(pathToFileURL(join(包, "lib/identity-panel.js")).href);
      const 原环境 = 本机安装环境.取得, user = join(根, "临时客户端");
      mkdirSync(user);
      const 组件 = join(包, "lib/waybill-codex.pyz");
      if (!existsSync(组件)) writeFileSync(组件, "", { flag: "wx" });
      async function 检查目录(CODEX_HOME, reason = "codex_home_missing") {
        本机安装环境.取得 = () => ({ python: join(user, "unused.exe"),
          用户环境: { USERPROFILE: user, LOCALAPPDATA: user, CODEX_HOME } });
        const { installId, invitationMode } = await (await 请求("grants/overview", "POST")).json();
        assert.equal(invitationMode, "unpaired");
        const r = await 请求("sessions/install", "POST", { installId });
        assert.equal(r.status, 409);
        assert.deepEqual(await r.json(), { ok: false, reason });
        assert.equal(existsSync(join(fixed, "identity-pin.json")) || existsSync(join(fixed, "identity-v1")), false);
      }
      try {
        await 检查目录();
        assert.deepEqual(readdirSync(user), []);
        mkdirSync(join(user, ".codex"));
        await 检查目录(join(user, "自定义目录"));
        // 默认目录存在但没有 config.toml，继续到既有的解释器校验，不能误报目录缺失。
        await 检查目录(undefined, "install_unknown");
        assert.deepEqual(readdirSync(user), [".codex"]);
        assert.deepEqual(readdirSync(join(user, ".codex")), []);
      } finally { 本机安装环境.取得 = 原环境; }
    }
    assert.equal((await 设置("status", { reviewId }, { "X-Test": otherKey })).status, 409);
    assert.equal((await 设置("confirm", x)).status, 409);
    if (场景 === "B-多插件") {
      assert.ok(其他);
      assert.equal(ce.entries().find(x => x.options.id === "other").fiber.uid, 其他);
      assert.equal(readFileSync(join(coord, "locks", "unrelated"), "utf8"), "keep");
    }
    if (场景 === "B-重启") {
      await ctx.fiber.dispose();
      ctx = new Context();
      const 新 = await 加载宿主();
      assert.equal((await 新.设置("status")).state, "ready");
      assert.equal((await 新.设置("status", { reviewId })).status, 409);
      assert.equal((await 新.设置("preview")).status, 409);
    }
    if (场景 === "B-缺库重启") {
      await ctx.fiber.dispose();
      const db = join(fixed, "state", "reservations.sqlite");
      renameSync(db, db + ".bak");
      ctx = new Context();
      const 新 = await 加载宿主(true);
      assert.notEqual((await 新.请求("overview")).status, 200);
      assert.equal(existsSync(db), false);
      assert.ok(existsSync(join(fixed, "identity.json")));
    }
    if (场景 === "B-损坏") {
      writeFileSync(join(fixed, "identity.json"), "{}");
      assert.equal((await 设置("status")).status, 503);
      assert.equal((await 设置("preview")).status, 409);
      assert.equal((await (await 请求("overview")).json()).capabilities.invitationCodes, false);
    }
    if (场景 === "B-实际重放") {
      await ce.edit(条目(), () => 声明.config);
      await 复核(声明.config, 原);
      assert.equal((await 设置("confirm", x)).reason, "setup_stale");
      assert.equal((await 设置("preview")).reason, "setup_review");
      assert.equal(核对个人面板(config).库号, config.storeId);
    }
    return;
  }
  assert.equal(existsSync(parent), false);
  // 演练用受控输入。生产端还须检查目录身份、来源、登录及并发，不能直接照搬。
  const 可准备 = () => {
    if (existsSync(mark) || existsSync(state) || 条目().options.config.mode !== "panel") return false;
    // 演练仅有单一 bundle 和简单补丁。直接读取已有文件，不调用可能写盘的 load()。
    if (profile.overlayPaths.length || profile.startedBundles.length !== 1) return false;
    return ![patchPath, ce.homePatchPath].some(path => existsSync(path) &&
      boot.loadOptionalPatches("dsh", path).some(row => row.id === id || row.insert?.some(x => x.id === id)));
  };
  if (["已有配置", "来源冲突", "显式只读"].includes(场景)) {
    assert.equal(可准备(), false);
    assert.equal(existsSync(parent), false);
    return;
  }
  assert.ok(可准备());
  if (场景 === "残留记录") {
    mkdirSync(parent, { recursive: true });
    writeFileSync(mark, "interrupted", { flag: "wx" });
    assert.equal(可准备(), false);
    assert.equal(existsSync(state), false);
    renameSync(mark, join(parent, "kept"));
    mkdirSync(state);
    assert.equal(可准备(), false);
    assert.deepEqual(readdirSync(state), []);
    return;
  }
  const 首次 = 条目(), 旧成员 = 表.管理站.成员们.get(表.管理站.拥有者);
  const 锁检查 = () => {
    assert.ok(existsSync(清单 + ".lock"));
    assert.ok(existsSync(join(home, "cordis.patch.yml.lock")));
  };
  let config;
  let 已入锁 = false;
  async function 准备() {
    await ce.exclusive(async () => {
      已入锁 = true;
      锁检查();
      assert.equal(readFileSync(清单, "utf8"), manifest);
      assert.ok(可准备(), "锁内复核拒绝");
      const before = await ce.synchronize(首次);
      assert.ok(可准备());
      mkdirSync(parent, { recursive: true });
      if (!existsSync(coord)) mkdirSync(coord);
      config = await 初始化个人面板(state, coord);
      写准备依据(parent, config);
      const row = { id, name: 包名, config };
      await ce.commit(before, new Map([[id, config]]), doc => {
        锁检查();
        assert.deepEqual(doc.toJS(), 原);
        doc.add(doc.createNode(row));
      });
    });
  }
  if (场景 === "等待写锁") {
    const { withFileLock } = await 加载("dsh-atomic-write");
    let 尝试;
    await withFileLock(清单, async () => {
      尝试 = assert.rejects(准备(), /锁内复核拒绝/);
      await 等待(100);
      assert.equal(已入锁, false);
      assert.equal(existsSync(parent), false);
      mkdirSync(parent, { recursive: true });
      writeFileSync(mark, "other writer", { flag: "wx" });
    });
    await 尝试;
    assert.equal(已入锁, true);
    assert.equal(readFileSync(mark, "utf8"), "other writer");
    assert.equal(existsSync(state), false);
    await 复核(声明.config, 原);
    return;
  }
  const 原重组 = ce.reconcile.bind(ce);
  if (场景 === "重组拒绝" || 场景 === "切换后拒绝") {
    ce.reconcile = async (patches, required) => {
      if (required?.includes(id)) {
        assert.equal(ce.load().profile.patches.at(-1).config.storeId, config.storeId);
        if (场景 === "切换后拒绝") {
          await 原重组(patches, required);
          await 复核(config, [{ id, name: 包名, config }]);
        }
        throw new Error("注入重组失败");
      }
      return 原重组(patches, required);
    };
    const 原文 = readFileSync(patchPath, "utf8");
    await assert.rejects(准备(), /注入重组失败/);
    assert.equal(readFileSync(patchPath, "utf8"), 原文);
    await 复核(声明.config, 原);
    assert.ok(existsSync(mark) && existsSync(join(state, "reservations.sqlite")));
    assert.equal(可准备(), false);
    return;
  }
  if (场景 === "启动未就绪") {
    // 让真实执行端无法取得独占库，观察宿主是否仍认为插件已启动。
    let lock;
    ce.reconcile = async (patches, required) => {
      if (required?.includes(id)) {
        lock = new DatabaseSync(join(state, "reservations.sqlite"));
        lock.exec("BEGIN EXCLUSIVE");
      }
      return 原重组(patches, required);
    };
    try {
      await 准备();
      await 等待(300);
      assert.deepEqual(条目().options.config, config);
      assert.equal(取管理站摘要(ctx).成员数, 0);
      assert.notEqual((await 请求("overview")).status, 200);
      assert.equal(可准备(), false);
    } finally { lock?.close(); }
    return;
  }
  // 仅当前测试进程的一次请求可进入。真实旧成员注销时路由 signal 应终止。
  const 完成 = Promise.withResolvers(), 处理 = 旧成员.处理;
  旧成员.处理 = async (req, res, peer, 路由) => {
    if (req.method !== "POST" || req.url !== "/api/waybill/v1/probe" || req.headers["x-test"] !== key)
      return 处理(req, res, peer, 路由);
    旧成员.处理 = 处理;
    try {
      assert.equal(路由.signal.aborted, false);
      await 准备();
      assert.equal(路由.signal.aborted, true);
      完成.resolve();
    } catch (e) { 完成.reject(e); }
    finally { res.destroy(); }
  };
  await Promise.all([完成.promise, assert.rejects(请求("probe", "POST"), /fetch failed/)]);
  await 复核(config, [...原, { id, name: 包名, config }]);
  assert.ok(!表.管理站.成员们.has(旧成员.标记));
  assert.equal(可准备(), false);
  await 等待(250);
  await 复核(config, [...原, { id, name: 包名, config }]);
  if (场景 === "清理后升级") {
    assert.equal(readFileSync(join(coord, "locks", "unrelated"), "utf8"), "keep");
    assert.ok(readFileSync(patchPath, "utf8").includes("# fixture"));
  }
  // 仅回退无授权、无任务的临时现场，恢复包声明的默认配置。
  await ce.edit(条目(), () => 声明.config);
  await 复核(声明.config, 原);
  assert.equal(可准备(), false);
  assert.ok(readdirSync(state).includes("reservations.sqlite"));
}

try { await 演练(); }
finally {
  await ctx.fiber.dispose();
  hook.deregister();
  // 卸载期间可能仍在异步关闭临时库，重试间让出事件循环，避免阻塞文件句柄释放。
  await fs.promises.rm(根, { recursive: true, force: true, maxRetries: 5 });
}

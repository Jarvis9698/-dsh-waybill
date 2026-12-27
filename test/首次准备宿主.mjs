// RC.4-A 可行性演练。只有临时 profile 和模拟身份。这里的检查点不是产品 API。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as 等待 } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { 取宿主登记表, 取管理站摘要, 服务身份 } from "../lib/panel-host.js";
import { 初始化个人面板, 核对个人面板 } from "../lib/panel-reservations.js";

const 场景 = process.argv[2];
const 依赖 = [process.env.DSH_RUNTIME_NODE_MODULES, process.env.DSH_NODE_MODULES,
  join(dirname(process.execPath), "..", "dsh", "node_modules")].find(p => p && existsSync(join(p, "@deepseek-ai", "cordis")));
const 地址 = 名 => pathToFileURL(join(依赖, "@deepseek-ai", 名, "lib/index.js")).href;
const 加载 = 名 => import(地址(名));
const { Context } = await 加载("cordis");
const { Loader } = await 加载("cordis-plugin-loader");
const { ConfigEditor } = await 加载("dsh-config-editor");
const boot = await 加载("dsh-app-boot");
const ctx = new Context();
const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-setup-")));
const home = join(根, "模拟宿主"), dir = boot.resolveProfileDir("web", home);
const 清单 = join(dir, "package.json"), patchPath = join(dir, "cordis.patch.yml");
const 包名 = "dsh-waybill", id = "waybill-panel", 包 = join(dir, "node_modules", 包名);
const 声明 = { id, name: 包名, config: { mode: "panel" } };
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
  ctx.provide("systemPrompt", { tools() {}, section() {}, getSectionOrder: () => 0 });
  ctx.plugin((await 加载("dsh-tools")).ToolsService);
  ctx.provide("sessionController", { resolveAgent: () => assert.fail("不允许启动模型") });
  ctx.provide("sessions", { flush() {}, get() {} });
  ctx.provide("sessionQuery", { listSessions: () => assert.fail("不应读取对话") });
  ctx.provide("sessionProjections", {});
  ctx.provide("workspaceRegistry", { archivedSessionIds: new Set() });
  ctx.provide("workingDirectory", {});
  await 服务("tools");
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
  const key = randomUUID();
  auth.register({ authenticate: req => req.headers["x-test"] === key ? owner : undefined });
  const headers = { Origin: origin, "Sec-Fetch-Site": "same-origin", "X-Waybill-Panel": "1",
    "X-Test": key, "Content-Type": "application/json" };
  const 请求 = (path, method = "GET") => fetch(origin + "/api/waybill/v1/" + path,
    { headers, method, body: method === "POST" ? "{}" : undefined, redirect: "error", signal: AbortSignal.timeout(8000) });
  return { 请求, key, origin };
}

async function 加载宿主() {
  const baseUrl = pathToFileURL(dir + "/").href;
  await ctx.plugin(Loader, { baseUrl });
  ctx.provide("profileContext", profile);
  const installed = boot.loadProfileDirectory("dsh", dir, profile.installAnchor);
  assert.deepEqual(installed.skippedBundles, []);
  assert.equal(realpathSync.native(installed.layers[0].packageDir), 包);
  assert.deepEqual(installed.layers.map(x => x.patches), [[{ insert: [声明] }]]);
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
  await 等到(() => 取管理站摘要(ctx).有路由, "默认管理入口未挂载");
  ready();
  return { ...http, ce };
}

function 路径(ctx) {
  const p = ctx.get("profileContext");
  assert.equal(p.dir, boot.resolveProfileDir(p.name, p.home));
  assert.equal(p.patchPath, join(p.dir, "cordis.patch.yml"));
  for (const x of [p.home, p.dir]) assert.equal(realpathSync.native(x), x);
  const data = join(p.home, "waybill");
  const parent = join(data, "profiles", p.name);
  return { parent, state: join(parent, "state"), mark: join(parent, "setup.json"), coord: join(data, "coord") };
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
  for (const f of ["lib", "cordis.patch.yml", "package.json"]) {
    cpSync(fileURLToPath(new URL("../" + f, import.meta.url)), join(包, f), { recursive: true });
  }
  const manifest = JSON.stringify({ name: "demo", dependencies: { [包名]: "file:test.tgz" }, dsh: { profile: { bundles: [包名] } } });
  writeFileSync(清单, manifest);
  writeFileSync(join(dir, "cordis.yml"), "[]\n");
  const 原 = [];
  if (场景 === "清理后升级") {
    原.push({ insert: [{ id: "fixture", name: "fixture", disabled: true, config: { keep: 1 } }] });
    mkdirSync(join(home, "waybill", "coord", "locks"), { recursive: true });
    writeFileSync(join(home, "waybill", "coord", "locks", "unrelated"), "keep");
  }
  if (场景 === "已有配置") {
    const coord = join(根, "existing-coord");
    mkdirSync(coord);
    原.push({ id, name: 包名, config: await 初始化个人面板(join(根, "existing-state"), coord) });
  }
  if (场景 === "来源冲突") writeFileSync(join(home, "cordis.patch.yml"), JSON.stringify([声明]));
  if (场景 === "显式只读") 原.push(声明);
  if (场景 !== "全新") writeFileSync(patchPath, "# fixture\n" + JSON.stringify(原));
  const { ce, 请求, key, origin } = await 加载宿主();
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
  async function 复核(config, patches) {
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
    const 动态 = config.mode === "personal-panel";
    assert.equal(x.capabilities.dynamicBinding, 动态);
    if (动态) {
      assert.equal(x.capabilities.invitationCodes, true);
      assert.equal(核对个人面板(config).库号, config.storeId);
      const grants = await 请求("grants/overview", "POST");
      assert.equal(grants.status, 200);
      assert.deepEqual(await grants.json(), { ok: true, bound: [], pending: [] });
    }
  }
  await 复核(场景 === "已有配置" ? 原[0].config : 声明.config, 原);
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
      writeFileSync(mark, JSON.stringify({ started: true }), { flag: "wx" });
      if (!existsSync(coord)) mkdirSync(coord);
      config = await 初始化个人面板(state, coord);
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
  rmSync(根, { recursive: true, force: true, maxRetries: 3 });
}

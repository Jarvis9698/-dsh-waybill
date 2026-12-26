// Windows 双包解包后独立运行，需另放同一快照的 client/it_master.py。见 docs/第七批隔离验收.md。
// 不使用现有端口、凭据或 profile。仅模拟存储、认证、配置来源、代理和系统提示服务。
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as 等待 } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { 取管理站摘要, 取宿主登记表, 登记运行快照 } from "../lib/panel-host.js";
import { 初始化个人面板 } from "../lib/panel-reservations.js";

const 依赖 = 名 => pathToFileURL(join(process.env.DSH_RUNTIME_NODE_MODULES, "@deepseek-ai", 名, "lib/index.js")).href;
const 加载 = 名 => import(依赖(名));
const 包内 = 路径 => new URL("../" + 路径, import.meta.url);
const 声明 = JSON.parse(readFileSync(包内("package.json"), "utf8"));

async function 等服务(ctx, 名) {
  for (let i = 0; i < 300 && !ctx.get(名); i++) await 等待(10);
  assert.ok(ctx.get(名), 名);
  return ctx.get(名);
}

async function 加载插件(ctx, 插件, config) {
  const 实例 = ctx.plugin(插件, config);
  for (let i = 0; i < 300 && 实例.state !== 2; i++) await 等待(10);
  assert.equal(实例.state, 2);
  return 实例;
}

async function 启动(ctx, 树, agent, id) {
  const { SessionDataService, ArraySessionData } = await 加载("dsh-session-data");
  const { DomainFacility } = await 加载("dsh-storage-domain");
  const unit = { loadAll: async () => ({ global: null, tables: {} }),
    async setGlobal() {}, async putRecord() {}, async deleteRecord() {}, async close() {} };
  ctx.provide("storage", { backend: { get: () => ({ kv: { open: async () => unit } }) } });
  ctx.provide("storageDomain", new DomainFacility(ctx, { backend: "memory" }));
  ctx.provide("fs", {});
  ctx.provide("sessionPersistence", { list: async () => [] });
  const entries = [];
  ctx.provide("configEditor", { entries: () => entries });
  ctx.provide("systemPrompt", { tools() {}, section() {}, getSectionOrder: () => 0 });
  ctx.provide("sessionController", { resolveAgent: async key => key === id ? { agent } : { error: "wrong target" } });
  ctx.plugin((await 加载("dsh-tools")).ToolsService);
  ctx.plugin(SessionDataService);
  for (const 名 of ["session-store", "session-projection", "session-query", "working-directory", "workspace"]) {
    ctx.plugin((await 加载("dsh-" + 名)).default, 名 === "working-directory" ? { defaultDirectory: 树 } : {});
  }
  for (const 名 of ["tools", "sessions", "sessionQuery", "workingDirectory", "workspaceRegistry"]) await 等服务(ctx, 名);
  const store = ctx.get("sessions");
  const data = new ArraySessionData({ header: { id, cwd: 树, createdAt: 100 }, inheritedEventCount: 0, events: [] }, ctx.get("sessionData"));
  agent.session = store.prepare(data, { mode: "create" });
  store.enter(agent.session);
  store.announce(agent.session);
  const 停写 = ctx.on("session/flush", s => assert.equal(s, agent.session));
  const 项目 = await ctx.get("workspaceRegistry").create(树);
  await 项目.attachSession(id);

  const { WebServer } = await 加载("dsh-host-webserver");
  let origin;
  for (let i = 0; ; i++) {
    const web = ctx.plugin(WebServer, { host: "127.0.0.1", port: 0 });
    origin = (await 等服务(ctx, "webServer")).getOrigin();
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    try {
      await fetch(origin + "/waybill-test-port", { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(5000) });
      break;
    } catch (e) {
      await web.dispose();
      if (e.cause?.message !== "bad port" || i >= 2) throw e;
    }
  }
  ctx.plugin(await 加载("dsh-client-connection"), { trustedHosts: [] });
  ctx.plugin((await 加载("dsh-device-hub")).default, {});
  const hub = await 等服务(ctx, "deviceHub");
  const auth = await 等服务(ctx, "connection.authentication");
  const owner = ctx.get("connection").createPeer({ principal: { kind: "owner" }, interactions: "answer" });
  hub.bindLogin(owner, { id: randomUUID(), kind: "browser", secure: false, loginAt: Date.now() });
  auth.register({ authenticate: () => owner });
  return { origin, 停写, entries };
}

// 按客户端每行 JSON 加一个 LF 计字节。只传入本次创建的端口与目录，绑定码只走标准输入。
function 客户端(t, origin, 目录) {
  const 脚本 = fileURLToPath(包内("client/it_master.py"));
  // 与本轮独立核对过的配套单文件对应。脚本更新时需复审来源和摘要。
  assert.equal(createHash("sha256").update(readFileSync(脚本)).digest("hex"),
    "d9c55e1d75acad1ef3be684aac878a2d26c1d51001fc97217752a9744a35f1f2");
  const env = { ...process.env, DSH_WAYBILL_CLIENT: 脚本, DSH_WAYBILL_PORT: new URL(origin).port, DSH_WAYBILL_PROFILE: 目录 };
  function 运行(op, args = []) {
    const p = spawn("python", ["-I", "-B", env.DSH_WAYBILL_CLIENT, op, "--json", ...args], {
      env, cwd: 包内("client/"), windowsHide: true, stdio: ["pipe", "pipe", "ignore"], signal: t.signal,
    });
    p.stdin.on("error", () => p.kill());
    return p;
  }
  async function 单次(op, id, 消息, 预期 = 0) {
    const p = 运行(op, id ? [id] : []);
    const 输出 = [];
    p.stdout.on("data", b => 输出.push(b));
    const 退出 = new Promise((resolve, reject) => { p.once("close", resolve); p.once("error", reject); });
    p.stdin.end(消息 ? JSON.stringify(消息) + "\n" : "");
    assert.equal(await 退出, 预期, op);
    return JSON.parse(Buffer.concat(输出).toString("utf8"));
  }
  async function 临时() {
    const p = 运行("binding-session");
    t.after(() => p.kill());
    p.once("error", err => p.stdout.destroy(err));
    const 行 = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
    async function 收发(消息) {
      if (消息) p.stdin.write(JSON.stringify(消息) + "\n");
      const r = await 行.next();
      assert.ok(!r.done);
      return { 内容: JSON.parse(r.value), 字节: Buffer.byteLength(r.value) + 1 };
    }
    const 初始 = (await 收发()).内容;
    assert.equal(初始.state, "ready");
    return { 收发, clientId: 初始.clientId };
  }
  return { 单次, 临时 };
}

test("解包联调：同一包入口默认只读、显式启用、双客户端派单、撤权与重启保护", { timeout: 120000 }, async t => {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "waybill-unpack-")));
  const 树 = join(根, "临时 工作树"), 目录 = join(根, "库"), 协调目录 = join(根, "coord"), 身份 = join(根, "client");
  const { Context } = await 加载("cordis");
  const ctx = new Context();
  const 收尾 = Promise.withResolvers(), 到达空闲检查 = Promise.withResolvers();
  t.after(async () => {
    收尾.resolve();
    await ctx.fiber.dispose();
    rmSync(根, { recursive: true, force: true });
  });
  for (const d of [树, 协调目录, 身份]) mkdirSync(d);
  const git = (...args) => execFileSync("git", ["-C", 树, ...args], { windowsHide: true, stdio: "pipe" });
  git("init", "-b", "develop");
  const 文件 = join(树, "sample.txt");
  writeFileSync(文件, "before\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "baseline");

  let 投递 = 0;
  const id = "session-" + randomUUID(), 样本 = "中文🚀".repeat(5400);
  const agent = {
    followup(消息) {
      const turn = ++投递;
      agent.session.append("turn/start", { turn });
      agent.session.append("user/message", { id: 消息.id }, { surfaceOp: "append" });
      writeFileSync(文件, turn === 1 ? 样本 : "B\n");
      agent.session.append("assistant/message", { turn, message: { content: [{ type: "text", text: "完成" }] } }, { surfaceOp: "append" });
      agent.session.append("turn/end", { turn, reason: { kind: "completed" } });
    },
    whenIdle() { 到达空闲检查.resolve(); return 收尾.promise; },
  };
  const { origin, 停写, entries } = await 启动(ctx, 树, agent, id);
  const { 单次, 临时 } = 客户端(t, origin, 身份);
  const headers = { Origin: origin, "Sec-Fetch-Site": "same-origin", "X-Waybill-Panel": "1", "Content-Type": "application/json" };
  async function 请求(path, data, 预期 = 200) {
    const r = await fetch(origin + "/api/waybill/v1/" + path, {
      headers, signal: AbortSignal.timeout(10000), redirect: "error",
      ...data && { method: "POST", body: JSON.stringify(data) },
    });
    assert.equal(r.status, 预期, path);
    return r.json();
  }
  const 能力 = async () => (await 请求("overview")).capabilities;
  const { parseEntryYaml, applyEntryPatches } = await 加载("cordis-plugin-include");
  const patch = parseEntryYaml(readFileSync(包内(声明.dsh.bundle.patch), "utf8"));
  const [行] = applyEntryPatches([], patch).data;
  assert.equal(行.id, "waybill-panel");
  assert.equal(行.name, 声明.name);
  assert.deepEqual(行.config, { mode: "panel" });
  const hook = registerHooks({
    resolve: (name, c, next) => name === "@deepseek-ai/dsh-llm" ? { shortCircuit: true, url: 依赖("dsh-llm") } : next(name, c),
  });
  let 插件;
  try { 插件 = await import(包内(声明.exports["."].default)); }
  finally { hook.deregister(); }
  const 默认 = await 加载插件(ctx, 插件, 行.config);
  assert.equal((await 单次("help")).handshakeAvailable, true);
  const 握手 = await 单次("handshake");
  assert.ok(握手.ok && 握手.hostReachable && 握手.compatible && 握手.protocol === 1);
  assert.equal((await 能力()).dynamicBinding, false);
  assert.equal((await 单次("binding-open", null, null, 1)).state, "failed");
  assert.deepEqual(readdirSync(身份), []);

  assert.ok(!readdirSync(根).includes("库"));
  await 默认.dispose();
  const config = await 初始化个人面板(目录, 协调目录);
  await assert.rejects(初始化个人面板(目录, 协调目录));
  const 宿主覆盖 = { id: 行.id, name: 行.name, config };
  const 结果 = applyEntryPatches([], [...patch, ...parseEntryYaml(JSON.stringify([宿主覆盖]))]).data;
  assert.equal(结果.length, 1);
  assert.deepEqual(结果[0].config, config);
  async function 等到(判断) {
    for (let i = 0; i < 300 && !判断(); i++) await 等待(10);
    assert.ok(判断(), 判断.toString());
  }
  async function 启用() {
    const 实例 = await 加载插件(ctx, 插件, 结果[0].config);
    await 等到(() => 取管理站摘要(ctx).有路由);
    assert.equal(取管理站摘要(ctx).成员数, 1);
    return 实例;
  }
  async function 退出(实例) {
    await 实例.dispose();
    await 等到(() => !取宿主登记表(ctx).个人入口 && !取管理站摘要(ctx).成员数);
  }
  const 首启 = await 启用();
  assert.equal((await 能力()).invitationCodes, true);
  await 退出(首启);
  const 回退 = await 加载插件(ctx, 插件, 行.config);
  assert.equal((await 能力()).dynamicBinding, false);
  assert.equal((await 单次("handshake")).ok, true);
  await 回退.dispose();
  const 动态 = await 启用();
  const 重复 = await 加载插件(ctx, 插件, config);
  const 多余只读 = await 加载插件(ctx, 插件, 行.config);
  assert.equal(取管理站摘要(ctx).成员数, 1);
  await 多余只读.dispose();
  await 重复.dispose();
  const 旧队列 = { options: { name: 行.name, id: "old", config: { queueDir: 树, sessionId: "old", coordDir: 根 } } };
  entries.push(旧队列);
  assert.equal((await 能力()).coordinationConflict, true);
  assert.equal((await 能力()).invitationCodes, false);
  assert.equal((await 能力()).applicationApproval, false);
  entries.pop();
  const 撤 = 登记运行快照(ctx, "old", () => assert.fail(), { 会话: "old", 协调目录: 根 });
  assert.equal((await 能力()).coordinationConflict, true);
  撤();
  const 开放 = await 能力();
  for (const key of ["handshake", "dynamicBinding", "projectScope", "targetSelection", "invitationCodes", "applicationReview", "rebind"])
    assert.equal(开放[key], true, key);
  assert.equal((await 单次("handshake")).compatible, true);
  const 项目 = async () => (await 请求("projects/list", {})).items.find(x => x.cwd === 树);
  const 预览 = await 请求("projects/preview", { choiceId: (await 项目()).choiceId, mode: "delivery", hours: 1 });
  assert.ok((await 请求("projects/decide", { reviewId: 预览.reviewId, decision: "approve" })).applied);
  const [目标] = (await 请求("targets/list", { choiceId: (await 项目()).targetsId })).items;
  const { selectionId } = await 请求("targets/preview", { choiceId: 目标.choiceId });
  entries.push(旧队列);
  await 请求("invitations/issue", { selectionId }, 503);
  entries.pop();
  const 码 = await 请求("invitations/issue", { selectionId });
  const 已绑定 = async () => (await 请求("grants/list", {})).items;
  const 标记数 = async () => (await 请求("grants/indicators", {})).items.length;
  async function 确认(clientId) {
    const [申请] = (await 请求("invitations/list", {})).items;
    const 页 = await 请求("invitations/review", { reviewChoiceId: 申请.reviewChoiceId });
    assert.equal(页.clientId, clientId);
    entries.push(旧队列);
    await 请求("invitations/decide", { reviewId: 页.reviewId, decision: "approve" }, 503);
    entries.pop();
    assert.equal(await 标记数(), 0);
    assert.ok((await 请求("invitations/decide", { reviewId: 页.reviewId, decision: "approve" })).approved);
    assert.equal(await 标记数(), 1);
    assert.equal((await 已绑定())[0].callCount, 0);
  }

  const A = await 临时();
  const 问 = async x => (await A.收发(x)).内容;
  const 甲 = await 问({ op: "apply", code: 码.code });
  assert.equal(甲.state, "pending");
  await 确认(A.clientId);
  const a = { taskId: randomUUID(), requestId: 甲.requestId };
  assert.equal((await 问({ ...a, op: "dispatch", text: "测试 A" })).state, "accepted");
  assert.equal(await Promise.race([到达空闲检查.promise.then(() => true), 等待(15000, false, { ref: false })]), true);
  assert.equal(投递, 1);
  const 截止 = await 问({ ...a, op: "wait", waitSeconds: 0 });
  assert.equal(截止.state, "wait_elapsed");
  assert.equal(截止.canResume, true);
  setTimeout(() => 收尾.resolve(), 6100).unref();
  const 开始 = performance.now();
  assert.equal((await 问({ ...a, op: "wait", waitSeconds: 30 })).state, "completed");
  const 经过 = Math.round(performance.now() - 开始);
  assert.ok(经过 > 5900);
  assert.equal((await 问({ ...a, op: "wait", waitSeconds: 0 })).state, "completed");
  const 摘要 = await A.收发({ ...a, op: "result" });
  assert.equal(摘要.内容.cleanup, "released");
  const d = 摘要.内容.delivery;
  const 取证 = { ...a, op: "evidence", ref: d.ref, part: "full" };
  let offset = 0, 总计 = 0;
  const 分页 = [];
  do {
    const { 内容, 字节 } = await A.收发({ ...取证, offset });
    assert.equal(内容.state, "page");
    总计 += 字节;
    分页.push(Buffer.from(内容.data, "base64"));
    assert.ok(内容.next === null || (内容.next > offset && 内容.next < d.bytes));
    offset = 内容.next;
  } while (offset !== null);
  const 原件 = Buffer.concat(分页);
  assert.equal(createHash("sha256").update(原件).digest("hex"), d.sha256);
  assert.equal(原件.length, d.bytes);
  assert.ok(分页.length > 1 && 原件.toString().includes(样本));
  assert.equal(投递, 1);
  assert.equal((await 已绑定())[0].callCount, 1);
  t.diagnostic(JSON.stringify({ 经过, 摘要: 摘要.字节, 原件: 原件.length, 页数: 分页.length, 总计 }));

  const [{ actionId, rowId }] = (await 请求("grants/overview", {})).bound;
  entries.push(旧队列);
  await 请求("grants/rebind", { actionId, rowId }, 503);
  entries.pop();
  assert.equal(await 标记数(), 1);
  const 换绑 = await 请求("grants/rebind", { actionId, rowId });
  assert.equal(换绑.pendingCleanup, false);
  assert.equal(await 标记数(), 0);
  assert.equal((await 问(取证)).state, "unavailable");
  const B = await 单次("binding-open");
  assert.equal(B.state, "ready");
  assert.equal(readdirSync(身份).length, 1);
  const 调用 = 消息 => 单次("binding-call", B.clientId, 消息);
  const 乙 = await 调用({ op: "apply", code: 换绑.invitation.code });
  assert.equal(乙.state, "pending");
  const b = { requestId: 乙.requestId, taskId: randomUUID() };
  const 新单 = { ...b, op: "dispatch", text: "测试 B" };
  assert.equal((await 调用(新单)).state, "unavailable");
  assert.equal(投递, 1);
  await 确认(B.clientId);
  assert.equal((await 问({ ...a, op: "result" })).state, "unavailable");
  assert.equal((await 调用({ ...取证, requestId: b.requestId })).state, "unavailable");
  assert.equal((await 调用(新单)).state, "accepted");
  assert.equal((await 调用({ ...b, op: "wait", waitSeconds: 30 })).state, "completed");
  assert.equal((await 调用({ ...b, op: "result" })).cleanup, "released");
  assert.equal(投递, 2);
  assert.equal((await 已绑定())[0].callCount, 1);

  // 真实会话服务缺少落盘监听时，即便模拟代理已发出完成事件，也不能签收或重投。
  停写();
  const c = { requestId: b.requestId, taskId: randomUUID() };
  const 异常单 = { ...c, op: "dispatch", text: "无落盘确认" };
  assert.equal((await 调用(异常单)).state, "accepted");
  assert.equal((await 调用({ ...c, op: "wait", waitSeconds: 30 })).state, "needs_review");
  const 异常摘要 = await 调用({ ...c, op: "result" });
  assert.equal(异常摘要.cleanup, "needs_review");
  assert.equal(异常摘要.delivery, null);
  assert.equal((await 调用(异常单)).state, "needs_review");
  assert.equal(投递, 3);
  const [行B] = await 已绑定();
  await 请求("grants/revoke", { actionId: 行B.actionId });
  assert.equal(await 标记数(), 0);
  assert.equal((await 调用({ ...b, op: "result" })).state, "unavailable");
  assert.equal((await 调用({ op: "logout" })).state, "closed");
  assert.deepEqual(readdirSync(身份), []);
  assert.equal((await 问({ op: "logout" })).state, "closed");
  assert.equal((await 能力()).pendingCleanup, true);
  await 退出(动态);
  await 启用();
  assert.equal((await 能力()).dynamicBinding, true);
  assert.equal((await 能力()).pendingCleanup, true);
  assert.deepEqual(await 已绑定(), []);
  assert.match(ctx.get("tools").checkGuards({ name: "ask_user_question", agent }).reason, /待确认事项/);
  const 重审 = await 请求("projects/preview", { choiceId: (await 项目()).choiceId, mode: "delivery", hours: 1 });
  assert.ok((await 请求("projects/decide", { reviewId: 重审.reviewId, decision: "approve" })).applied);
  const [遗留] = (await 请求("targets/list", { choiceId: (await 项目()).targetsId })).items;
  assert.equal(遗留.blocked, "unfinished");
  assert.equal(遗留.choiceId, undefined);
  assert.equal(投递, 3);
});

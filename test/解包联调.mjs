// Windows 双包解包后独立运行，需另放同一快照的 client/it_master.py。见 docs/RC6直接对话.md。
// 不使用现有端口、凭据或 profile。仅模拟存储、认证、配置来源、代理和系统提示服务。
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { 客户端, 加载会话, 模拟答复 } from "./解包服务.mjs";
import { 模拟接收端 } from "./RC6终态接收.mjs";
import { setTimeout as 等待 } from "node:timers/promises";
import { pathToFileURL } from "node:url";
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

async function 启动(ctx, agent, id) {
  const entries = [];
  ctx.provide("configEditor", { entries: () => entries });
  const 停写 = await 加载会话(ctx, undefined, agent, id, 加载, 等服务);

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

test("解包联调：默认入口、普通模式直选、双客户端等待和按需答复、撤权与重启保护", { timeout: 120000 }, async t => {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "waybill-unpack-")));
  const 队列 = join(根, "旧队列"), 目录 = join(根, "库"), 协调目录 = join(根, "coord"), 身份 = join(根, "client");
  const { Context } = await 加载("cordis");
  const ctx = new Context();
  const 收尾 = Promise.withResolvers(), 到达空闲检查 = Promise.withResolvers();
  t.after(async () => {
    收尾.resolve();
    await ctx.fiber.dispose();
    rmSync(根, { recursive: true, force: true });
  });
  for (const d of [队列, 协调目录, 身份]) mkdirSync(d);

  // 不创建项目、工作目录或 Git 仓库。真实会话确认持久化，模拟代理只写入本轮事件。
  let 投递 = 0;
  const id = "session-" + randomUUID(), 样本 = "中文🚀".repeat(5400);
  const agent = {
    status: "idle", inbox: { nextTurn: [], nextStep: [] },
    followup(消息) {
      const turn = ++投递;
      模拟答复(agent, 消息, turn, turn === 1 || turn === 5 ? 样本 : "本轮答复 " + turn);
    },
    whenIdle() { 到达空闲检查.resolve(); return 收尾.promise; },
  };
  const { origin, 停写, entries } = await 启动(ctx, agent, id);
  assert.equal(agent.session.header.cwd, undefined);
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
  const 旧队列 = { options: { name: 行.name, id: "old", config: { queueDir: 队列, sessionId: "old", coordDir: 根 } } };
  entries.push(旧队列);
  assert.equal((await 能力()).coordinationConflict, true);
  assert.equal((await 能力()).invitationCodes, false);
  assert.equal((await 能力()).applicationApproval, false);
  entries.pop();
  const 撤 = 登记运行快照(ctx, "old", () => assert.fail(), { 会话: "old", 协调目录: 根 });
  assert.equal((await 能力()).coordinationConflict, true);
  撤();
  const 开放 = await 能力();
  for (const key of ["handshake", "dynamicBinding", "sessionScope", "targetSelection", "invitationCodes", "applicationReview", "rebind"])
    assert.equal(开放[key], true, key);
  assert.equal((await 单次("handshake")).compatible, true);
  assert.equal(开放.projectScope, false);
  await 请求("projects/list", {}, 400);
  await 请求("targets/list", { choiceId: randomUUID() }, 400);
  await 请求("sessions/preview", { sessionId: id }, 400);
  const 动作 = ["dispatch", "status", "reply"];
  const 对话列表 = async () => (await 请求("sessions/list", {})).items;
  const 目标们 = await 对话列表();
  assert.equal(目标们.length, 1);
  const [目标] = 目标们;
  assert.equal(目标.sessionShort, id.slice(8, 16));
  assert.deepEqual(Object.keys(目标).sort(), ["blocked", "choiceId", "sessionShort", "title"]);
  const 起点 = Date.now();
  const 预览 = await 请求("sessions/preview", { choiceId: 目标.choiceId });
  const { selectionId } = 预览;
  assert.equal(预览.sessionShort, 目标.sessionShort);
  assert.deepEqual(预览.actions, 动作);
  assert.equal(预览.disableDynamicQuestions, true);
  assert.ok(预览.expiresAt >= 起点 + 8 * 3600000 && 预览.expiresAt <= Date.now() + 8 * 3600000);
  for (const key of ["worktree", "branch", "cwd", "sessionId"]) assert.ok(!(key in 预览));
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
    assert.equal(页.sessionShort, 预览.sessionShort);
    assert.deepEqual(页.actions, 动作);
    assert.ok(页.expiresAt <= 预览.expiresAt);
    for (const key of ["worktree", "branch", "cwd", "sessionId"]) assert.ok(!(key in 页));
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
  const 接收端 = 模拟接收端(t, 根);
  const 甲通知 = 接收端.登记(a, 问);
  const 权限 = await 问({ op: "status", requestId: a.requestId });
  assert.equal(权限.state, "approved");
  assert.deepEqual(权限.actions, 动作);
  const 首单 = { ...a, op: "dispatch", text: "测试 A" };
  assert.deepEqual(await 问(首单), { taskId: a.taskId, state: "accepted" });
  assert.equal(await Promise.race([到达空闲检查.promise.then(() => true), 等待(15000, false, { ref: false })]), true);
  assert.equal(投递, 1);
  const 取答复 = { ...a, op: "reply" };
  assert.deepEqual(await 问(取答复), { state: "unavailable" });
  const 截止 = await 问({ ...a, op: "wait", waitSeconds: 0 });
  assert.deepEqual(截止, { taskId: a.taskId, state: "wait_elapsed", progress: "running", canResume: true });
  assert.equal(await 甲通知.投递("wait", 截止), false);
  assert.deepEqual(接收端.列表(), []);
  setTimeout(() => 收尾.resolve(), 6100).unref();
  const 开始 = performance.now();
  const 等到终态 = await A.收发({ ...a, op: "wait", waitSeconds: 30 });
  const 经过 = Math.round(performance.now() - 开始);
  assert.ok(经过 > 5900);
  const 完成 = { taskId: a.taskId, state: "completed" };
  assert.deepEqual(等到终态.内容, 完成);
  // 先模拟收件前断线，再模拟持久化后丢失回执。复核原任务后重投，合并 task 与 wait。
  assert.equal(await 甲通知.投递("wait", 等到终态.内容, "before"), false);
  assert.deepEqual(接收端.列表(), []);
  assert.equal(await 甲通知.投递("wait", 等到终态.内容, "after"), false);
  const 甲记录 = { target: 甲通知.target, ...完成 };
  assert.deepEqual(接收端.列表(), [甲记录]);
  const 重试 = 接收端.登记(a, 问);
  assert.equal(重试.id, 甲通知.id);
  assert.equal(await 重试.投递("wait", 等到终态.内容), true);
  assert.equal(await 甲通知.投递("task", await 问({ ...a, op: "task" })), true);
  assert.deepEqual(接收端.列表(), [甲记录]);
  for (const 无效 of [截止, { state: "failed" }, { state: "unavailable" },
    { ...完成, text: "附带正文" }, { ...完成, taskId: randomUUID() }, { ...完成, state: "failed" }]) {
    assert.equal(await 甲通知.投递("wait", 无效), false);
  }
  assert.equal(await 甲通知.投递("reply", 完成), false);
  await 接收端.核实拒收(甲通知, a.taskId);
  assert.deepEqual(await 问({ ...a, op: "task" }), 完成);
  assert.deepEqual(await 问({ ...a, op: "wait", waitSeconds: 0 }), 完成);
  assert.deepEqual(await 问(首单), 完成);
  assert.deepEqual(await 问({ ...首单, text: "不同正文" }), { state: "conflict" });
  assert.deepEqual(await 问({ ...a, op: "result" }), { state: "unavailable" });
  assert.deepEqual(await 问({ ...a, op: "evidence", ref: randomUUID(), part: "full" }), { state: "unavailable" });
  assert.equal(投递, 1);
  assert.equal((await 已绑定())[0].callCount, 1);

  // 首单跳过答复也能继续派单。完成第二轮后回读前一轮，不应串入第二轮、工具或思考。
  const 续单 = { requestId: a.requestId, taskId: randomUUID() };
  const 待补 = 接收端.登记(续单, 问);
  assert.equal(待补.target, 甲通知.target);
  assert.notEqual(待补.id, 甲通知.id);
  assert.equal((await 问({ ...续单, op: "dispatch", text: "测试 A 第二轮" })).state, "accepted");
  const 续单完成 = await 问({ ...续单, op: "wait", waitSeconds: 30 });
  assert.deepEqual(续单完成, { taskId: 续单.taskId, state: "completed" });
  assert.equal(await 待补.投递("wait", 续单完成, "before"), false);
  assert.equal((await 问({ ...续单, op: "reply" })).text, "本轮答复 2");
  let offset = 0, 总计 = 0;
  const 分页 = [];
  for (;;) {
    const { 内容, 字节 } = await A.收发({ ...取答复, offset, limit: 8192 });
    assert.equal(内容.taskId, a.taskId);
    assert.equal(内容.state, "completed");
    assert.equal(内容.truncated, false);
    assert.equal(内容.offset, offset);
    assert.equal(内容.nextOffset, offset + Buffer.byteLength(内容.text));
    assert.ok(内容.nextOffset > offset && 内容.nextOffset <= Buffer.byteLength(样本));
    总计 += 字节;
    分页.push(内容.text);
    offset = 内容.nextOffset;
    if (!内容.more) break;
  }
  assert.ok(分页.length > 1 && 分页.join("") === 样本);
  assert.equal(投递, 2);
  assert.equal((await 已绑定())[0].callCount, 2);
  t.diagnostic(JSON.stringify({ 经过, 短回执: 等到终态.字节, 正文: offset, 页数: 分页.length, 总计 }));

  const [{ actionId, rowId }] = (await 请求("grants/overview", {})).bound;
  entries.push(旧队列);
  await 请求("grants/rebind", { actionId, rowId }, 503);
  entries.pop();
  assert.equal(await 标记数(), 1);
  const 换绑 = await 请求("grants/rebind", { actionId, rowId });
  assert.equal(换绑.pendingCleanup, false);
  assert.equal(await 标记数(), 0);
  assert.equal((await 问(取答复)).state, "unavailable");
  assert.equal(await 甲通知.投递("wait", 完成), false, "换绑后不得补发旧授权通知");
  assert.equal(await 待补.投递("wait", 续单完成), false);
  assert.deepEqual(接收端.列表(), [甲记录]);
  const B = await 单次("binding-open");
  assert.equal(B.state, "ready");
  assert.equal(readdirSync(身份).length, 1);
  const 同号操作 = [];
  const 调用 = 消息 => {
    if (消息.taskId === a.taskId) 同号操作.push(消息.op);
    return 单次("binding-call", B.clientId, 消息);
  };
  // 接入02 通过管道只提交一次，回执待核实前不给任何任务权限。
  const 乙 = await 单次("apply", B.clientId, { op: "apply", code: 换绑.invitation.code });
  assert.equal(乙.state, "pending");
  assert.equal(乙.clientId, B.clientId);
  assert.equal(投递, 2);
  const b = { requestId: 乙.requestId, taskId: randomUUID() };
  const 新单 = { ...b, op: "dispatch", text: "测试 B" };
  assert.equal((await 调用(新单)).state, "unavailable");
  assert.equal(投递, 2);
  await 确认(B.clientId);
  assert.equal((await 问({ ...续单, op: "reply" })).state, "unavailable");
  assert.equal((await 调用({ ...续单, op: "reply", requestId: b.requestId })).state, "unavailable");
  assert.equal((await 调用(新单)).state, "accepted");
  assert.deepEqual(await 调用({ ...b, op: "wait", waitSeconds: 30 }), { taskId: b.taskId, state: "completed" });
  assert.equal((await 调用({ ...b, op: "reply" })).text, "本轮答复 3");
  assert.equal(投递, 3);
  assert.equal((await 已绑定())[0].callCount, 1);

  // 新客户端独立使用相同任务号。全程只等通知，不取答复，也不沿用甲的事件号。
  const 只通知 = { requestId: 乙.requestId, taskId: a.taskId };
  assert.deepEqual(await 调用({ ...只通知, op: "task" }), { state: "unavailable" });
  const 乙通知 = 接收端.登记(只通知, 调用);
  assert.notEqual(乙通知.id, 甲通知.id);
  assert.notEqual(乙通知.target, 甲通知.target);
  const 放行 = Promise.withResolvers(), 正在收尾 = Promise.withResolvers();
  agent.whenIdle = () => { 正在收尾.resolve(); return 放行.promise; };
  try {
    assert.equal((await 调用({ ...只通知, op: "dispatch", text: "测试 B 仅通知" })).state, "accepted");
    assert.equal(await Promise.race([正在收尾.promise.then(() => true), 等待(15000, false, { ref: false })]), true);
    const 短等 = await 调用({ ...只通知, op: "wait", waitSeconds: 0 });
    assert.deepEqual(短等, { taskId: 只通知.taskId, state: "wait_elapsed", progress: "running", canResume: true });
    assert.equal(await 乙通知.投递("wait", 短等), false);
    assert.deepEqual(接收端.列表(), [甲记录]);
  } finally { 放行.resolve(); }
  const 乙完成 = await 调用({ ...只通知, op: "wait", waitSeconds: 30 });
  assert.deepEqual(乙完成, { taskId: 只通知.taskId, state: "completed" });
  assert.equal(await 乙通知.投递("wait", 乙完成), true);
  const 两条 = [甲记录, { target: 乙通知.target, ...乙完成 }];
  assert.deepEqual(接收端.列表(), 两条);
  assert.equal((await 已绑定())[0].callCount, 2);
  assert.equal(投递, 4);

  // 派单01 每次一个独立客户端进程。记录先落盘，重复短号不投递，读取时才合并多页。
  const 工作 = (消息, 退出 = 0) => 单次("work", B.clientId, { ref: "trial-1", ...消息 }, 退出);
  const 发送 = { op: "send", requestId: 乙.requestId, text: "仅处理一次", waitSeconds: 30 };
  const 工作回执 = await 工作(发送);
  assert.equal(工作回执.state, "completed");
  assert.deepEqual(Object.keys(工作回执).sort(), ["state", "taskId"]);
  assert.equal((await 工作(发送, 1)).state, "already_recorded");
  assert.deepEqual(await 工作({ op: "resume", waitSeconds: 0 }), 工作回执);
  const 多页 = await 工作({ op: "read", limit: 65536 });
  assert.equal(多页.text, 样本);
  assert.equal(多页.taskId, 工作回执.taskId);
  assert.equal(多页.nextOffset, Buffer.byteLength(样本));
  assert.equal(多页.more, false);
  assert.equal(投递, 5);
  assert.equal((await 已绑定())[0].callCount, 3);

  // 真实会话服务缺少落盘监听时，即便模拟代理已发出完成事件，也不能签收或重投。
  停写();
  const c = { requestId: b.requestId, taskId: randomUUID() };
  const 异常通知 = 接收端.登记(c, 调用);
  const 异常单 = { ...c, op: "dispatch", text: "无落盘确认" };
  assert.equal((await 调用(异常单)).state, "accepted");
  const 待核查 = await 调用({ ...c, op: "wait", waitSeconds: 30 });
  assert.equal(待核查.state, "needs_review");
  assert.equal(await 异常通知.投递("wait", 待核查), false);
  assert.deepEqual(await 调用({ ...c, op: "reply" }), { state: "unavailable" });
  assert.equal((await 调用(异常单)).state, "needs_review");
  assert.equal(投递, 6);
  const [行B] = await 已绑定();
  await 请求("grants/revoke", { actionId: 行B.actionId });
  assert.equal(await 标记数(), 0);
  assert.equal((await 调用({ ...b, op: "reply" })).state, "unavailable");
  assert.equal(await 乙通知.投递("wait", 乙完成), false);
  assert.deepEqual(同号操作, ["task", "dispatch", "wait", "wait", "task", "task"]);
  assert.deepEqual(接收端.列表(), 两条);
  t.diagnostic(JSON.stringify({ 接收记录: 两条.length, B仅通知任务显式reply次数: 同号操作.filter(x => x === "reply").length,
    终态JSON重算字节含LF: Buffer.byteLength(JSON.stringify(乙完成)) + 1 }));
  assert.equal((await 调用({ op: "logout" })).state, "closed");
  assert.equal((await 工作({ op: "read" }, 2)).state, "not_submitted");
  const 剩余 = readdirSync(身份);
  assert.equal(剩余.length, 1);
  assert.match(剩余[0], /^work-[\da-f]{64}\.wb$/);
  assert.equal((await 问({ op: "logout" })).state, "closed");
  assert.equal((await 能力()).pendingCleanup, true);
  await 退出(动态);
  await 启用();
  assert.equal((await 能力()).dynamicBinding, true);
  assert.equal((await 能力()).pendingCleanup, true);
  assert.deepEqual(await 已绑定(), []);
  assert.match(ctx.get("tools").checkGuards({ name: "ask_user_question", agent }).reason, /待确认事项/);
  const [遗留] = await 对话列表();
  assert.equal(遗留.blocked, "unfinished");
  assert.equal(遗留.choiceId, undefined);
  assert.equal(投递, 6);
});

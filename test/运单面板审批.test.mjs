import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as 等待 } from "node:timers/promises";
import { 初始化占位库 } from "../lib/panel-reservations.js";
import { 创建接入审批 } from "../lib/panel-approval.js";

// 宿主身份登记表、隔离证明、已兑换申请与目标核验使用替身。占位库和复核流程使用实际模块。
async function 环境(t, 新建 = (kind, interactions) => ({
  principal: { kind }, interactions, signal: new AbortController().signal,
})) {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-review-")));
  const 目录 = join(根, "host");
  const 库 = { 目录, 库号: await 初始化占位库(目录) };
  const 身份表 = new WeakMap(), 申请表 = new WeakMap();
  const 认证 = new AbortController();
  const owner = 新建("owner", "answer"), 另一个 = 新建("owner", "answer");
  const 甲 = 新建("waybill-client", "none"), 乙 = 新建("waybill-client", "none");
  身份表.set(甲, Object.freeze({ clientId: "client-1", clientName: "同名", signal: 认证.signal }));
  身份表.set(乙, Object.freeze({ clientId: "client-2", clientName: "同名", signal: new AbortController().signal }));
  const 状态 = { 路由: new AbortController(), 隔离: true, 分支: "main", 工作区: 根, 保护: true };
  const 策略 = {
    读取身份: peer => 身份表.get(peer),
    核验隔离: (peer, 身份, 资源) => 资源 === 状态.未核实 ? undefined : 状态.隔离,
    当前管理入口: peer => [owner, 另一个].includes(peer) ? 状态.路由.signal : null,
    消费申请(引用) { const 记录 = 申请表.get(引用); 申请表.delete(引用); return 记录; },
    核验目标(身份, 范围) {
      状态.检查?.(范围);
      return 范围.约束.branch === 状态.分支 && 范围.约束.worktree === 状态.工作区 && 状态.保护;
    },
    已安全收尾: () => true,
  };
  const 服务 = await 创建接入审批(库, 策略);
  t.after(() => { 服务.宿主.关闭(); rmSync(根, { recursive: true, force: true }); });
  function 申请(覆盖) {
    const 引用 = {};
    申请表.set(引用, {
      peer: 甲, 身份: 身份表.get(甲), sessionId: "session-A", branch: "main", worktree: 根, actions: ["status"],
      expiresAt: Date.now() + 60000, confirmBy: Date.now() + 30000, signal: new AbortController().signal, ...覆盖,
    });
    return 引用;
  }
  const 登记 = 覆盖 => 服务.宿主.接收申请(申请(覆盖));
  const 查阅 = 覆盖 => 服务.管理.查阅(owner, 登记(覆盖));
  return { ...服务, 甲, 乙, owner, 另一个, 状态, 认证, 身份表, 申请, 登记, 查阅 };
}

test("D04 只有接入端核实的非交互连接可以申请，隔离未知、伪造身份、错配目标一律拒绝", async t => {
  const { 宿主, 甲, 乙, owner, 登记, 申请, 身份表, 状态 } = await 环境(t);
  assert.equal(宿主.接收申请({ peer: 甲, actions: ["dispatch"] }), null);
  for (const 覆盖 of [
    { peer: owner }, { peer: 乙 }, { peer: { ...甲 } }, { 身份: { ...身份表.get(甲) } },
    { actions: ["approve"] }, { actions: ["status", "status"] }, { branch: "other" }, { worktree: "other" },
    { confirmBy: Date.now() }, { signal: AbortSignal.abort() },
  ]) assert.equal(登记(覆盖), null);
  const 旧 = 申请();
  状态.隔离 = "true";
  assert.equal(宿主.接收申请(旧), null);
  状态.隔离 = true;
  assert.equal(宿主.接收申请(旧), null);
  for (const 资源 of ["credentials", "queue", "reservations"]) {
    状态.未核实 = 资源;
    assert.equal(登记(), null);
  }
  状态.未核实 = null;
  assert.ok(登记());
  assert.equal(登记(), null);
});

test("D04 唯一确认绑定原 owner、最新页面和固定范围，外部连接不得确认、撤权或扩大权限", async t => {
  const { owner, 另一个, 管理, 宿主, 甲, 乙, 登记, 执行 } = await 环境(t);
  const actions = ["status"];
  const id = 登记({ actions });
  actions.push("dispatch");
  assert.equal(管理.查阅(甲, id), null);
  assert.equal(管理.查阅({ ...owner }, id), null);
  const 旧 = 管理.查阅(owner, id);
  const 页 = 管理.查阅(owner, id);
  assert.deepEqual(页.actions, ["status"]);
  assert.ok(Object.isFrozen(页) && Object.isFrozen(页.actions));
  assert.equal(页.clientId, "client-1");
  assert.equal(页.identityScope, "client");
  assert.equal(页.disableDynamicQuestions, true);
  assert.equal(管理.答复(owner, 旧.reviewId, "approve"), null);
  for (const peer of [另一个, 甲, 乙, { ...owner }]) assert.equal(管理.答复(peer, 页.reviewId, "approve"), null);
  assert.equal(管理.答复(owner, 页.reviewId, { approve: true, sessionId: "other" }), null);
  const { binding } = 管理.答复(owner, 页.reviewId, "approve");
  assert.equal(管理.答复(owner, 页.reviewId, "approve"), null);
  assert.equal(管理.查阅(owner, id), null);
  assert.equal(登记(), null);
  assert.deepEqual(await 执行(甲, binding, "dispatch", () => true), { ok: false });
  assert.deepEqual(await 执行(乙, binding, "status", () => true), { ok: false });
  assert.equal(管理.撤销(甲, binding), false);
  assert.deepEqual(await 执行(甲, binding, "status", s => s.sessionId), { ok: true, value: 页.sessionId });
  assert.equal(管理.撤销(owner, binding), true);
  assert.equal(登记(), null);
  assert.equal(宿主.释放(binding), true);
  assert.ok(登记());
});

test("D04 路由交接必须重看，拒绝、重发和过期后旧决定均不能复用", async t => {
  const { 另一个, owner, 状态, 登记, 管理, 查阅 } = await 环境(t);
  const id = 登记();
  const 旧 = 管理.查阅(owner, id);
  状态.路由.abort();
  状态.路由 = new AbortController();
  assert.equal(管理.答复(owner, 旧.reviewId, "approve"), null);
  const 新 = 管理.查阅(另一个, id);
  assert.deepEqual(管理.答复(另一个, 新.reviewId, "reject"), { approved: false });
  assert.equal(管理.答复(另一个, 新.reviewId, "approve"), null);
  const 代次 = new AbortController();
  const 重发前 = 查阅({ signal: 代次.signal });
  代次.abort();
  assert.equal(管理.答复(owner, 重发前.reviewId, "approve"), null);
  const 即将过期 = 查阅();
  t.mock.timers.enable({ apis: ["Date"], now: 即将过期.confirmBy });
  assert.equal(管理.答复(owner, 即将过期.reviewId, "approve"), null);
});

test("D04 确认前换身份、丢失隔离或分支改变作废，落盘中管理连接失效需要收尾", async t => {
  const { 状态, 甲, 乙, owner, 管理, 宿主, 查阅, 身份表 } = await 环境(t);
  for (const [键, 值] of [["隔离", false], ["保护", false], ["分支", "other"], ["工作区", "other"]]) {
    const 页 = 查阅(), 原值 = 状态[键];
    状态[键] = 值;
    assert.equal(管理.答复(owner, 页.reviewId, "approve"), null);
    状态[键] = 原值;
    assert.equal(管理.答复(owner, 页.reviewId, "approve"), null);
  }
  const 旧 = 查阅(), 身份 = 身份表.get(甲);
  身份表.set(甲, 身份表.get(乙));
  assert.equal(管理.答复(owner, 旧.reviewId, "approve"), null);
  身份表.set(甲, 身份);
  const 新 = 查阅();
  let 次数 = 0;
  状态.检查 = s => { if (s.bindingId && ++次数 === 2) 状态.路由.abort(); };
  assert.equal(管理.答复(owner, 新.reviewId, "approve"), null);
  assert.deepEqual(宿主.待收尾().map(s => s.sessionId), ["session-A"]);
});

test("D04 宿主撤销认证立即取消在途操作，原连接存活也不能继续取结果", { timeout: 5000 }, async t => {
  const { 甲, owner, 管理, 认证, 查阅, 执行 } = await 环境(t);
  const { binding } = 管理.答复(owner, 查阅().reviewId, "approve");
  const 闸 = Promise.withResolvers();
  let 信号;
  const 在途 = 执行(甲, binding, "status", (_, signal) => { 信号 = signal; return 闸.promise; });
  认证.abort();
  assert.equal(信号.aborted, true);
  assert.equal(甲.signal.aborted, false);
  assert.deepEqual(await 在途, { ok: false });
  闸.resolve("不应返回");
  await 等待(0);
  assert.deepEqual(await 执行(甲, binding, "status", () => 1), { ok: false });
});

test("D04 授权后持续核对原分支和三类隔离，确认不允许跨申请或跨目标复用", async t => {
  const { 甲, 管理, owner, 状态, 宿主, 查阅, 执行 } = await 环境(t);
  const 其他 = 查阅({ sessionId: "不处理" });
  for (const 资源 of ["credentials", "queue", "reservations", "branch"]) {
    const 页 = 查阅({ sessionId: 资源 });
    const { binding } = 管理.答复(owner, 页.reviewId, "approve");
    const 读取 = () => 执行(甲, binding, "status", s => s.sessionId);
    assert.deepEqual(await 读取(), { ok: true, value: 资源 });
    if (资源 === "branch") 状态.分支 = "changed";
    else 状态.未核实 = 资源;
    assert.deepEqual(await 读取(), { ok: false });
    状态.分支 = "main";
    状态.未核实 = null;
    assert.deepEqual(await 读取(), { ok: false });
  }
  assert.deepEqual(宿主.待收尾().map(s => s.sessionId), ["credentials", "queue", "reservations", "branch"]);
  assert.deepEqual(管理.答复(owner, 其他.reviewId, "reject"), { approved: false });
});

test("D04 真实 Cordis Peer 和宿主审批服务，确认绑定不回答工具审批、不改策略", { timeout: 15000 }, async t => {
  const 依赖 = [process.env.DSH_RUNTIME_NODE_MODULES, process.env.DSH_NODE_MODULES,
    join(dirname(process.execPath), "..", "dsh", "node_modules")].find(p => p && existsSync(join(p, "@deepseek-ai", "cordis")));
  const 加载 = 名 => import(pathToFileURL(join(依赖, "@deepseek-ai", 名, "lib", "index.js")).href);
  const { Context } = await 加载("cordis");
  const { WebServer } = await 加载("dsh-host-webserver");
  const 连接 = await 加载("dsh-client-connection");
  const { ApprovalService } = await 加载("dsh-user-approval");
  const 根 = new Context();
  const 投影 = { policy: "never", turnOpen: true };
  const 事件 = [];
  const session = { append: (name, data) => 事件.push({ name, data }) };
  const agent = { session };
  const 工具审批 = () => 根.get("approval").request({ agent, toolName: "test-only" });
  let 已注册 = false;
  根.plugin({ name: "模拟审批投影", apply(ctx) {
    ctx.provide("sessionProjections", { register() {
      已注册 = true;
      return { stateOf: () => 投影 };
    } });
  } });
  根.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  根.plugin(连接, { trustedHosts: [] });
  根.plugin(ApprovalService, { policy: "ask" });
  try {
    for (let i = 0; i < 200 && !(已注册 && 根.get("approval") && 根.get("connection")); i++) await 等待(15);
    const { 甲, owner, 另一个, 管理, 查阅, 执行 } = await 环境(t, (kind, interactions) =>
      根.get("connection").createPeer({ principal: { kind }, interactions }));
    assert.equal(await 工具审批(), "rejected");
    const 页 = 查阅();
    assert.equal(管理.答复(另一个, 页.reviewId, "approve"), null);
    const { binding } = 管理.答复(owner, 页.reviewId, "approve");
    assert.deepEqual(事件.map(x => x.name), ["approval/asked", "approval/decided"]);
    assert.deepEqual(await 执行(甲, binding, "status", () => 1), { ok: true, value: 1 });
    assert.equal(await 工具审批(), "rejected");
    投影.policy = "ask";
    assert.equal(await 工具审批(), "unavailable");
    投影.turnOpen = false;
    await assert.rejects(工具审批(), /open turn/);
    assert.equal(事件.length, 6);
    await 甲.dispose();
    assert.deepEqual(await 执行(甲, binding, "status", () => 1), { ok: false });
  } finally { await 根.fiber.dispose(); }
});

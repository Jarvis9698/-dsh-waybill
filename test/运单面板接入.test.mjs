import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as 等待 } from "node:timers/promises";
import { 初始化占位库 } from "../lib/panel-reservations.js";
import { 创建客户端接入端 } from "../lib/panel-admission.js";

// 使用真实认证、审批和占位库。来源、三类隔离依据、已兑换记录和目标保护由宿主替身提供。
async function 环境(t, connection) {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-admit-")));
  const 目录 = join(根, "host"), 库 = { 目录, 库号: await 初始化占位库(目录) };
  const 来源表 = new WeakMap(), 兑换表 = new WeakMap(), 连接们 = [];
  const owner = { principal: { kind: "owner" }, interactions: "answer", signal: new AbortController().signal };
  const 路由 = new AbortController();
  function 新来源() {
    const 来源 = Object.freeze({});
    const 依据 = { credentials: new AbortController(), queue: new AbortController(), reservations: new AbortController() };
    来源表.set(来源, 依据);
    return { 来源, 依据 };
  }
  function 兑换(sessionId = "模拟甲", 覆盖 = {}) {
    const 引用 = {};
    兑换表.set(引用, {
      sessionId, worktree: 根, branch: "main", actions: ["status"],
      confirmBy: Date.now() + 10000, expiresAt: Date.now() + 20000, signal: new AbortController().signal, ...覆盖,
    });
    return 引用;
  }
  const 策略 = {
    accessMode: "strict",
    connection: { createPeer(options) {
      const 控制 = new AbortController();
      const peer = connection ? connection.createPeer(options) : { ...options, signal: 控制.signal, dispose: () => 控制.abort() };
      连接们.push(peer);
      return peer;
    } },
    取隔离依据: (来源, k) => 来源表.get(来源)?.[k]?.signal,
    当前管理入口: peer => owner === peer ? 路由.signal : null,
    核验目标: (_, s) => s.约束.branch === "main" && s.约束.worktree === 根,
    消费兑换(引用) { const 记录 = 兑换表.get(引用); 兑换表.delete(引用); return 记录; },
    已安全收尾: () => true,
  };
  const 端 = await 创建客户端接入端(库, 策略);
  t.after(async () => { await 端.宿主.关闭(); rmSync(根, { recursive: true, force: true }); });
  function 新客户端(源 = 新来源()) {
    let 凭据, 临时;
    const 结果 = 端.宿主.签发(源.来源, Date.now() + 60000, 明文 => {
      临时 = 明文;
      凭据 = Buffer.from(明文);
      return true;
    });
    assert.ok(结果);
    assert.deepEqual(Object.keys(结果), ["clientId", "expiresAt"]);
    assert.ok(临时.every(b => b === 0));
    return { ...源, ...结果, 凭据 };
  }
  function 授权(客户端, 目标) {
    const 申请号 = 端.申请(客户端.来源, 客户端.凭据, 兑换(目标));
    const 页 = 端.管理.查阅(owner, 申请号);
    assert.equal(页.clientId, 客户端.clientId);
    assert.equal(页.identityScope, "client");
    assert.ok(!JSON.stringify(页).includes(客户端.凭据.toString("base64url")));
    return 端.管理.答复(owner, 页.reviewId, "approve").binding;
  }
  const 读取 = (客户端, 定位) => 端.执行(客户端.来源, 客户端.凭据, 定位, "status", s => s.sessionId);
  return { ...端, 库, 策略, 新来源, 新客户端, 连接们, 兑换, 授权, 读取, owner };
}

test("D05 未登记来源、自报依据、失效依据、交付失败均无有效凭据，交付期间不可提前使用", async t => {
  const { 新来源, 连接们, 宿主, 申请, 兑换 } = await 环境(t);
  assert.equal(宿主.接收申请, undefined);
  const 到期 = Date.now() + 60000;
  const 缺项 = 新来源();
  delete 缺项.依据.credentials;
  const 失效 = 新来源();
  失效.依据.queue.abort();
  for (const 来源 of [null, {}, 缺项.来源, 失效.来源, 新来源().依据]) {
    assert.equal(宿主.签发(来源, 到期, () => true), null);
  }
  assert.equal(连接们.length, 0);
  for (const 模式 of ["false", "throw", "abort"]) {
    const { 来源, 依据 } = 新来源();
    let 拷贝, 交付时;
    const 引用 = 兑换();
    assert.equal(宿主.签发(来源, 到期, 明文 => {
      拷贝 = Buffer.from(明文);
      交付时 = 申请(来源, 拷贝, 引用);
      if (模式 === "throw") throw new Error("模拟通道错误");
      if (模式 === "abort") 依据.reservations.abort();
      return 模式 === "abort";
    }), null);
    assert.ok(拷贝);
    assert.equal(交付时, null);
    assert.equal(申请(来源, 拷贝, 引用), null);
  }
  await 宿主.关闭();
  assert.ok(连接们.every(p => p.signal.aborted));
});

test("D05 来源与凭据同时匹配，公开编号、复用兑换、他人定位和未经确认的动作都不能授权", async t => {
  const { 新客户端, 新来源, 申请, 管理, owner, 读取, 执行, 兑换, 库 } = await 环境(t);
  const 源 = 新来源(), 甲 = 新客户端(源), 乙 = 新客户端(源), 丙 = 新客户端();
  const 引用 = 兑换(undefined, { peer: owner, 身份: { clientId: "自报" } });
  for (const 值 of [甲.clientId, Buffer.from(甲.clientId), null, Buffer.alloc(32), Buffer.alloc(31)]) {
    assert.equal(申请(源.来源, 值, 引用), null);
  }
  assert.equal(申请(丙.来源, 甲.凭据, 引用), null);
  assert.equal(申请(源.来源, 甲.凭据, 兑换("乙", { expiresAt: 甲.expiresAt + 1 })), null);
  const id = 申请(甲.来源, 甲.凭据, 引用);
  assert.equal(申请(甲.来源, 甲.凭据, 引用), null);
  const 页 = 管理.查阅(owner, id);
  assert.equal(页.clientId, 甲.clientId);
  assert.deepEqual(await 读取(甲, { bindingId: id, revision: 1 }), { ok: false });
  const { binding } = 管理.答复(owner, 页.reviewId, "approve");
  assert.deepEqual(await 读取(甲, binding), { ok: true, value: "模拟甲" });
  for (const 他人 of [乙, 丙, { ...丙, 凭据: 甲.凭据 }, { ...甲, 来源: {} }]) {
    assert.deepEqual(await 读取(他人, binding), { ok: false });
  }
  assert.deepEqual(await 执行(甲.来源, 甲.凭据, binding, "dispatch", () => 1), { ok: false });
  const 文件 = readFileSync(join(库.目录, "reservations.sqlite"));
  assert.ok(!文件.includes(甲.凭据) && !文件.includes(甲.凭据.toString("base64url")));
});

test("D05 分别撤销单项授权和整个客户端，不波及其他客户端，重启拒绝旧凭据", async t => {
  const { 新客户端, 授权, 管理, owner, 读取, 宿主, 兑换, 库, 策略 } = await 环境(t);
  const 甲 = 新客户端(), 乙 = 新客户端();
  const 一 = 授权(甲, "一"), 二 = 授权(甲, "二"), 三 = 授权(乙, "三");
  assert.ok(管理.撤销(owner, 一));
  assert.deepEqual(await 读取(甲, 一), { ok: false });
  assert.equal((await 读取(甲, 二)).value, "二");
  assert.ok(宿主.注销(甲.clientId));
  assert.deepEqual(await 读取(甲, 二), { ok: false });
  assert.equal((await 读取(乙, 三)).value, "三");
  assert.deepEqual(宿主.待收尾().map(s => s.sessionId), ["一", "二"]);
  await 宿主.关闭();
  const 重开 = await 创建客户端接入端(库, 策略);
  try {
    assert.equal(重开.申请(乙.来源, 乙.凭据, 兑换("新目标")), null);
    assert.deepEqual(重开.宿主.待收尾().map(s => s.sessionId), ["一", "二", "三"]);
  } finally { await 重开.宿主.关闭(); }
});

test("D05 三类隔离依据逐项撤回立即终止等待，更换同名依据不恢复旧凭据", { timeout: 8000 }, async t => {
  const { 新客户端, 授权, 执行, 申请, 兑换, 读取 } = await 环境(t);
  for (const k of ["credentials", "queue", "reservations"]) {
    const 甲 = 新客户端(), 定位 = 授权(甲, k);
    const 闸 = Promise.withResolvers();
    let 信号;
    const 在途 = 执行(甲.来源, 甲.凭据, 定位, "status", (_, signal) => { 信号 = signal; return 闸.promise; });
    甲.依据[k].abort();
    assert.equal(信号.aborted, true);
    assert.deepEqual(await 在途, { ok: false });
    闸.resolve("迟到");
    甲.依据[k] = new AbortController();
    assert.equal(申请(甲.来源, 甲.凭据, 兑换("新目标")), null);
    const 乙 = 新客户端(), 第二项 = 授权(乙, k + "-2");
    const 原 = 乙.依据[k];
    乙.依据[k] = new AbortController();
    assert.deepEqual(await 读取(乙, 第二项), { ok: false });
    乙.依据[k] = 原;
    assert.deepEqual(await 读取(乙, 第二项), { ok: false });
  }
});

test("D05 凭据到期清除待审申请，时间回拨后不复活", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10000 });
  const { 新客户端, 申请, 管理, owner, 兑换, 连接们 } = await 环境(t);
  const 甲 = 新客户端();
  const id = 申请(甲.来源, 甲.凭据, 兑换());
  assert.ok(管理.查阅(owner, id));
  t.mock.timers.tick(60000);
  await Promise.resolve();
  assert.equal(连接们[0].signal.aborted, true);
  t.mock.timers.setTime(10001);
  assert.equal(管理.查阅(owner, id), null);
  assert.equal(申请(甲.来源, 甲.凭据, 兑换("其他")), null);
});

test("D05 连接服务误返浏览器或旧客户端时拒绝签发且不回收外部连接", async t => {
  const 浏览器 = new AbortController();
  let 错误返回 = { principal: { kind: "owner" }, interactions: "answer",
    signal: 浏览器.signal, dispose: () => 浏览器.abort() };
  const { 新来源, 宿主, 新客户端, 授权, 读取, 连接们 } = await 环境(t, { createPeer(options) {
    if (错误返回) return 错误返回;
    const 生命周期 = new AbortController();
    return { ...options, signal: 生命周期.signal, dispose: () => 生命周期.abort() };
  } });
  const 尝试 = () => 宿主.签发(新来源().来源, Date.now() + 60000, () => true);
  assert.equal(尝试(), null);
  错误返回 = null;
  const 甲 = 新客户端(), 一 = 授权(甲, "一");
  错误返回 = 连接们[1];
  assert.equal(尝试(), null);
  await 等待(0);
  assert.equal(浏览器.signal.aborted, false);
  assert.equal((await 读取(甲, 一)).value, "一");
});

test("D05 真实 Cordis 客户端相互独立，释放 Peer 立即作废且未复用浏览器权限", async t => {
  const 依赖 = [process.env.DSH_RUNTIME_NODE_MODULES, process.env.DSH_NODE_MODULES,
    join(dirname(process.execPath), "..", "dsh", "node_modules")].find(p => p && existsSync(join(p, "@deepseek-ai", "cordis")));
  const 加载 = 名 => import(pathToFileURL(join(依赖, "@deepseek-ai", 名, "lib", "index.js")).href);
  const { Context } = await 加载("cordis");
  const { WebServer } = await 加载("dsh-host-webserver");
  const 连接 = await 加载("dsh-client-connection");
  const 根 = new Context();
  根.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  根.plugin(连接, { trustedHosts: [] });
  try {
    for (let i = 0; i < 200 && !根.get("connection"); i++) await 等待(15);
    const 服务 = 根.get("connection");
    assert.ok(服务);
    const { 新客户端, 连接们, 授权, 读取, 宿主 } = await 环境(t, 服务);
    const 甲 = 新客户端(), 乙 = 新客户端(), 一 = 授权(甲, "一"), 二 = 授权(乙, "二");
    assert.notEqual(连接们[0], 连接们[1]);
    for (const peer of 连接们) {
      assert.equal(peer.principal.kind, "waybill-client");
      assert.equal(peer.interactions, "none");
      assert.notEqual(peer, 服务.browserPeer);
    }
    assert.equal((await 读取(甲, 一)).value, "一");
    await 连接们[0].dispose();
    assert.deepEqual(await 读取(甲, 一), { ok: false });
    assert.equal((await 读取(乙, 二)).value, "二");
    await 宿主.关闭();
    assert.ok(连接们.every(p => p.signal.aborted));
    assert.equal(服务.browserPeer.signal.aborted, false);
  } finally { await 根.fiber.dispose(); }
});

test("D05 默认个人可信，只允许宿主本机来源，逐目标确认和解绑仍然必需", async t => {
  const { 宿主, 库, 策略, owner, 兑换 } = await 环境(t);
  await 宿主.关闭();
  const 选项 = { ...策略 };
  delete 选项.accessMode;
  delete 选项.取隔离依据;
  const 端 = await 创建客户端接入端(库, 选项);
  try {
    const { 本机来源, 签发, accessMode } = 端.宿主;
    assert.equal(accessMode, "personal");
    const 到期 = Date.now() + 60000;
    assert.equal(签发({}, 到期, () => true), null);
    assert.equal(签发(null, 到期, () => true), null);
    let 甲, 乙;
    const 客户端 = 签发(本机来源, 到期, b => { 甲 = Buffer.from(b); return true; });
    assert.ok(签发(本机来源, 到期, b => { 乙 = Buffer.from(b); return true; }));
    const 引用 = 兑换("个人试用", { accessMode: "strict" });
    assert.equal(端.申请({}, 甲, 引用), null);
    const 申请号 = 端.申请(本机来源, 甲, 引用);
    const 读取 = (凭据, 定位) => 端.执行(本机来源, 凭据, 定位, "status", s => s.约束.accessMode);
    assert.deepEqual(await 读取(甲, { bindingId: 申请号, revision: 1 }), { ok: false });
    const 页 = 端.管理.查阅(owner, 申请号);
    assert.equal(页.accessMode, "personal");
    assert.equal(页.clientId, 客户端.clientId);
    const { binding } = 端.管理.答复(owner, 页.reviewId, "approve");
    assert.deepEqual(await 读取(甲, binding), { ok: true, value: "personal" });
    assert.deepEqual(await 读取(乙, binding), { ok: false });
    assert.deepEqual(await 端.执行(本机来源, 甲, binding, "dispatch", () => true), { ok: false });
    assert.ok(端.管理.撤销(owner, binding));
    assert.deepEqual(await 读取(甲, binding), { ok: false });
  } finally { await 端.宿主.关闭(); }
});

test("D05 严格模式不降级，切换模式不能继承凭据、待审批或绕过旧任务收尾", async t => {
  const { 宿主, 库, 策略, 新客户端, 授权, owner, 申请, 兑换, 管理 } = await 环境(t);
  assert.equal(宿主.accessMode, "strict");
  assert.equal(宿主.本机来源, null);
  const 旧 = 新客户端();
  const 绑定 = 授权(旧, "旧目标");
  const id = 申请(旧.来源, 旧.凭据, 兑换("另一个", { accessMode: "personal" }));
  const 页 = 管理.查阅(owner, id);
  assert.equal(页.accessMode, "strict");
  await 宿主.关闭();
  assert.equal(管理.答复(owner, 页.reviewId, "approve"), null);
  for (const accessMode of [undefined, null, true, "", "STRlCT", "unknown"]) {
    await assert.rejects(创建客户端接入端(库, { ...策略, accessMode }), /模式无效/);
  }
  await assert.rejects(创建客户端接入端(库, { ...策略, 取隔离依据: undefined }), /严格隔离不可用/);
  const 端 = await 创建客户端接入端(库, { ...策略, accessMode: "personal" });
  try {
    const { 本机来源, 签发 } = 端.宿主;
    assert.equal(端.管理.答复(owner, 页.reviewId, "approve"), null);
    assert.equal(端.申请(本机来源, 旧.凭据, 兑换("另一个")), null);
    assert.deepEqual(端.宿主.待收尾(), [{ sessionId: "旧目标", ...绑定 }]);
    let 新;
    assert.ok(签发(本机来源, Date.now() + 60000, b => { 新 = Buffer.from(b); return true; }));
    assert.equal(端.申请(本机来源, 新, 兑换("旧目标")), null);
    assert.ok(端.申请(本机来源, 新, 兑换("未占用")));
  } finally { await 端.宿主.关闭(); }
});

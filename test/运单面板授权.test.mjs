import test from "node:test";
import assert from "node:assert/strict";
import { 创建调用授权域 } from "../lib/panel-access.js";

// 受信接入、用户确认、受保护存储和收尾状态是替身。没有在宿主注册任何授权入口。
function 隔离域(t) {
  const 认证 = new WeakMap(), 确认 = new Map();
  const 策略 = { 范围: true, 收尾: false };
  function 新连接() {
    const peer = { principal: { kind: "waybill-client" }, signal: new AbortController().signal };
    认证.set(peer, {});
    return peer;
  }
  function 批准(peer, 覆盖) {
    const 引用 = {};
    确认.set(引用, {
      peer, 身份: 认证.get(peer), sessionId: "target", actions: ["status"], expiresAt: Date.now() + 60000, ...覆盖,
    });
    return 引用;
  }
  const { 管理, 执行 } = 创建调用授权域({
    识别: peer => 认证.get(peer),
    消费确认(引用) { const 记录 = 确认.get(引用); 确认.delete(引用); return 记录; },
    核验范围: () => 策略.范围, 已安全收尾: () => 策略.收尾,
  });
  t.after(管理.关闭);
  return { 甲: 新连接(), 乙: 新连接(), 管理, 执行, 批准, 认证, 策略 };
}

test("D0 无认证、错配身份、伪造确认、过期、未知操作、重复确认均不得生效", t => {
  const { 甲, 乙, 管理, 批准, 认证, 策略 } = 隔离域(t);
  assert.equal(管理.生效({ peer: 甲, sessionId: "target" }), null);
  for (const 覆盖 of [
    { 身份: 认证.get(乙) }, { expiresAt: Date.now() }, { expiresAt: Infinity }, { sessionId: " target " },
    { actions: [] }, { actions: ["status", "revoke"] }, { actions: ["status", "status"] }, { actions: "status" },
  ]) assert.equal(管理.生效(批准(甲, 覆盖)), null);
  认证.delete(乙);
  assert.equal(管理.生效(批准(乙)), null);
  const 引用 = 批准(甲);
  策略.范围 = "true";
  assert.equal(管理.生效(引用), null);
  策略.范围 = true;
  assert.equal(管理.生效(引用), null);
  const 有效 = 批准(甲);
  assert.ok(管理.生效(有效));
  assert.equal(管理.生效(有效), null);
});

test("D0 同一调用方多个目标逐动作隔离，禁止客户端改选目标、版本、队列和管理权限", async t => {
  const { 甲, 乙, 管理, 执行, 批准 } = 隔离域(t);
  const actions = ["status"];
  const 一 = 管理.生效(批准(甲, { actions }));
  actions.push("dispatch");
  assert.equal(管理.生效(批准(乙)), null);
  const 二 = 管理.生效(批准(甲, { sessionId: "target2", actions: ["dispatch"] }));
  assert.deepEqual(Object.keys(一).sort(), ["bindingId", "revision"]);
  const 队列 = [];
  const 投递 = (范围) => 队列.push(范围.sessionId);
  for (const 动作 of ["dispatch", "result", "evidence", "nudge", "cancel", "interrupt", "subscribe", "revoke", "approve", "constructor"]) {
    assert.deepEqual(await 执行(甲, 一, 动作, 投递), { ok: false });
  }
  for (const 定位 of [null, {}, { ...二, revision: 一.revision }, { ...二, bindingId: 一.bindingId },
    { ...二, queueDir: "other" }, { ...二, sessionId: "other" }, { ...二, callerId: "self" }]) {
    assert.deepEqual(await 执行(甲, 定位, "dispatch", 投递), { ok: false });
  }
  assert.deepEqual(await 执行(乙, 二, "dispatch", 投递), { ok: false });
  assert.deepEqual(队列, []);
  assert.deepEqual(await 执行(甲, 二, "dispatch", 投递), { ok: true, value: 1 });
  assert.deepEqual(队列, ["target2"]);
  assert.deepEqual(await 执行(甲, 一, "status", 范围 => 范围.sessionId), { ok: true, value: "target" });
});

test("D0 撤销先拒绝旧数据，待忽略中止的操作结束且确认安全收尾后才允许换绑", { timeout: 3000 }, async t => {
  const { 甲, 乙, 管理, 执行, 批准, 策略 } = 隔离域(t);
  const 旧 = 管理.生效(批准(甲, { actions: ["dispatch"] }));
  let 写入 = 0;
  const 闸 = Promise.withResolvers();
  const 预备 = 执行(甲, 旧, "dispatch", async (_, signal, 仍有效) => {
    await 闸.promise;
    if (仍有效()) 写入++;
    return "旧数据";
  });
  assert.equal(管理.撤销({ ...旧, revision: 旧.revision + 1 }), false);
  assert.equal(管理.撤销(旧), true);
  assert.deepEqual(await 预备, { ok: false });
  策略.收尾 = true;
  assert.equal(管理.释放(旧), false);
  assert.equal(管理.生效(批准(乙)), null);
  闸.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(写入, 0);
  策略.收尾 = false;
  assert.equal(管理.释放(旧), false);
  策略.收尾 = true;
  assert.equal(管理.释放(旧), true);
  const 新 = 管理.生效(批准(乙));
  assert.notEqual(新.bindingId, 旧.bindingId);
  assert.notEqual(新.revision, 旧.revision);
  assert.equal(管理.撤销(旧), false);
  assert.deepEqual(await 执行(甲, 旧, "dispatch", () => ++写入), { ok: false });
  assert.deepEqual(await 执行(甲, 新, "status", () => ++写入), { ok: false });
  assert.deepEqual(await 执行(乙, 新, "status", () => 42), { ok: true, value: 42 });
  assert.equal(写入, 0);
});

test("D0 失去身份或策略、策略抛错后不复活，业务异常不回显", async t => {
  for (const 原因 of ["身份", "策略", "异常"]) {
    const { 甲, 管理, 执行, 批准, 认证, 策略 } = 隔离域(t);
    const 旧身份 = 认证.get(甲);
    const 旧 = 管理.生效(批准(甲));
    assert.deepEqual(await 执行(甲, 旧, "status", () => { throw new Error("内部原因"); }), { ok: false });
    let 次数 = 0;
    const 结果 = await 执行(甲, 旧, "status", () => {
      次数++;
      if (原因 === "身份") 认证.set(甲, {});
      if (原因 === "策略") 策略.范围 = false;
      if (原因 === "异常") Object.defineProperty(策略, "范围", { configurable: true, get() { throw new Error("内部原因"); } });
      return "受保护结果";
    });
    assert.deepEqual(结果, { ok: false });
    认证.set(甲, 旧身份);
    Object.defineProperty(策略, "范围", { value: true });
    assert.deepEqual(await 执行(甲, 旧, "status", () => ++次数), { ok: false });
    assert.equal(次数, 1);
  }
});

test("D0 到期恰好取消等待，时间回拨不恢复已失效授权", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const { 甲, 管理, 执行, 批准 } = 隔离域(t);
  const 旧 = 管理.生效(批准(甲, { expiresAt: 2000 }));
  const 闸 = Promise.withResolvers();
  let 信号;
  const 等待 = 执行(甲, 旧, "status", (_, signal) => { 信号 = signal; return 闸.promise; });
  t.mock.timers.tick(999);
  assert.equal(信号.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(信号.aborted, true);
  assert.deepEqual(await 等待, { ok: false });
  闸.reject(new Error("迟到错误"));
  t.mock.timers.setTime(1500);
  assert.deepEqual(await 执行(甲, 旧, "status", () => 1), { ok: false });
});

test("D0 宿主隔离与关闭后重建，旧定位即使版本相同也不能重用", async t => {
  const { 甲, 管理, 执行, 批准, 认证 } = 隔离域(t);
  const 旧 = 管理.生效(批准(甲));
  const 另 = 隔离域(t);
  另.认证.set(甲, 认证.get(甲));
  const 新 = 另.管理.生效(另.批准(甲));
  assert.equal(旧.revision, 新.revision);
  assert.deepEqual(await 另.执行(甲, 旧, "status", () => 1), { ok: false });
  const 在途 = 执行(甲, 旧, "status", () => "旧数据");
  管理.关闭();
  assert.deepEqual(await 在途, { ok: false });
  assert.equal(管理.生效(批准(甲)), null);
  assert.deepEqual(await 另.执行(甲, 新, "status", () => 1), { ok: true, value: 1 });
});

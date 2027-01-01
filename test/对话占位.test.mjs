import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { 取协调器 } from "../lib/coordinator.js";
import { 规范化路径 } from "../lib/panel-host.js";
import { 初始化占位库, 创建动态消费者, 创建持久调用授权域 } from "../lib/panel-reservations.js";

// 模拟受信执行器，仅用完整的执行键生成测试摘要，真实投递与答复识别另测。
const 摘要 = 键 => createHash("sha256").update(JSON.stringify(键)).digest("hex");
const 对话 = Object.freeze({ kind: "session" });
const 等收尾 = () => new Promise(resolve => setImmediate(resolve));

function 执行器(覆盖 = {}) {
  return {
    自动收尾: true,
    运行(键, 约束, 正文, 仍有效, 仍持锁, 关闭, 标记, 进度, 领取) {
      if (!标记()) return;
      领取(true);
      return 摘要(键);
    },
    复核: 摘要, 复核领取: () => true,
    ...覆盖,
  };
}

async function 环境(t) {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-session-res-")));
  const 目录 = join(根, "state"), 协调目录 = join(根, "coord"), 工作树 = join(根, "共享目录");
  const 域们 = [];
  t.after(() => {
    for (const 域 of 域们) 域.管理.关闭();
    rmSync(根, { recursive: true, force: true });
  });
  mkdirSync(协调目录);
  mkdirSync(工作树);
  const 库号 = await 初始化占位库(目录);
  const 协调 = 取协调器(协调目录);
  const peer = { principal: { kind: "waybill-client" }, signal: new AbortController().signal };
  const 身份 = {};
  async function 打开({ 启动 = true, ...选项 } = {}) {
    const 消费者 = 创建动态消费者(库号, { 协调目录, 对话执行: 执行器(), ...选项 });
    const 保护 = new Set();
    const 提问保护 = {
      恢复: ids => { for (const id of ids) 保护.add(id); },
      占用: id => 保护.add(id), 释放: id => 保护.delete(id), 关闭: () => 保护.clear(),
    };
    const 域 = await 创建持久调用授权域({ 目录, 库号, 消费者, 提问保护 }, {
      识别: () => 身份,
      消费确认: 引用 => ({
        ...引用, peer, 身份, expiresAt: Date.now() + 60000,
        actions: 引用.约束.kind === "session" ? ["dispatch", "status", "reply"] : ["dispatch"],
      }),
      核验范围: (_, 范围) => 消费者.有资格(范围),
      已安全收尾: 消费者.可释放, 核实遗留收尾: 消费者.可释放,
    });
    域们.push(域);
    if (启动) 消费者.启动收尾(() => true);
    const 绑定 = (sessionId, 约束 = 对话) => 域.管理.生效({ sessionId, 约束 });
    const 派工 = (引用, 进度 = {}) => 域.执行(peer, 引用, "dispatch",
      (范围, 信号, 仍有效) => 消费者.派工(范围, 仍有效, "任务正文不入库", 信号, 进度));
    const 次数 = 引用 => 消费者.调用次数(域.管理.本人授权(peer, 引用));
    return { 管理: 域.管理, 消费者, 保护, 绑定, 派工, 次数 };
  }
  function 读取() {
    const 库 = new DatabaseSync(join(目录, "reservations.sqlite"), { readOnly: true });
    try {
      const 占位 = JSON.parse(库.prepare("SELECT entries FROM reservations").get().entries);
      const 领取 = 库.prepare("SELECT execution FROM claims").all().map(x => x.execution);
      return { 占位, 领取 };
    } finally { 库.close(); }
  }
  return { 打开, 读取, 协调, 旧项目: { worktree: 工作树, branch: "develop" } };
}

test("RC6 同目录两条对话并行，不访问工作树，不抢旧项目的锁，同一会话仍然互斥", async t => {
  const { 打开, 协调, 旧项目 } = await 环境(t);
  const 闸 = Promise.withResolvers(), 已执行 = [];
  const 模拟 = 执行器({
    async 运行(键, 约束, 正文, 有效, 在位, 信号, 标记, 进度, 领取) {
      if (!标记()) return;
      已执行.push(键);
      领取(true);
      领取(true);
      await 闸.promise;
      return 摘要(键);
    },
  });
  const 端 = await 打开({ 单次执行: 模拟, 对话执行: 模拟 });
  let 读路径 = 0;
  const 共享 = { ...对话, get worktree() { 读路径++; return 旧项目.worktree; } };
  const 旧 = 端.绑定("旧", 旧项目), 甲 = 端.绑定("甲", 共享), 乙 = 端.绑定("乙", 共享);
  assert.equal(端.绑定("甲", 旧项目), null);
  assert.equal(端.绑定("缺路径", {}), null);
  assert.equal(端.绑定("未知类型", { ...旧项目, kind: "unknown" }), null);
  const 同时 = [旧, 甲, 乙].map(引用 => 端.派工(引用));
  try {
    assert.deepEqual(已执行.map(k => k.sessionId), ["旧", "甲", "乙"]);
    for (const 键 of 已执行.slice(1)) {
      assert.deepEqual(Object.keys(键), ["kind", "sessionId", "bindingId", "revision", "executionId", "life"]);
      assert.equal(键.kind, "session");
    }
    assert.equal((await 端.派工(甲)).ok, false);
    assert.equal(已执行.length, 3);
    const 树 = "worktree:" + 规范化路径(旧项目.worktree);
    assert.deepEqual(协调.列锁().map(x => x.键).sort(), ["session:旧", "session:甲", "session:乙", 树].sort());
    assert.equal(协调.读锁(树).值.会话, "旧");
    assert.equal(读路径, 0);
  } finally { 闸.resolve(); }
  assert.ok((await Promise.all(同时)).every(r => r.ok));
  assert.deepEqual(端.消费者.待核查执行(), []);
  assert.equal(协调.列锁().length, 3);
  assert.equal(端.次数(甲), 1);
  assert.ok((await 端.派工(甲)).ok);
  assert.equal(端.次数(甲), 2);
  assert.equal(端.次数(乙), 1);
  assert.equal(读路径, 0);
});

test("RC6 新旧占位混合重载，分别复核摘要和领取，缺少对话执行器不得降级到旧回调", async t => {
  const { 打开, 读取, 协调, 旧项目 } = await 环境(t);
  const 未确认 = 执行器({ 复核: () => null });
  const 原 = await 打开({ 单次执行: 未确认, 对话执行: 未确认 });
  const 甲 = 原.绑定("甲"), 旧 = 原.绑定("旧", 旧项目);
  assert.ok((await 原.派工(甲, { 答复: "答复不入库" })).ok);
  assert.ok((await 原.派工(旧)).ok);
  assert.equal(原.消费者.待核查执行().length, 2);
  原.管理.关闭();
  const { 占位, 领取 } = 读取();
  const c = 占位[0].consumer, old = 占位[1].consumer;
  assert.deepEqual(Object.keys(c), ["kind", "coord", "life", "token", "pending", "releasing"]);
  assert.deepEqual(Object.keys(c.pending), ["id", "proof"]);
  assert.deepEqual(Object.keys(old), ["coord", "tree", "life", "token", "pending", "releasing"]);
  assert.deepEqual(Object.keys(old.pending), ["id", "token", "releasing", "proof"]);
  assert.doesNotMatch(JSON.stringify(占位), /任务正文|答复不入库/);
  assert.equal(领取.length, 2);
  const 复核 = [], 旧领取 = [];
  let 旧回调 = 0;
  const 仅旧 = await 打开({
    对话执行: undefined,
    单次执行: 执行器({
      复核: 键 => { 复核.push(键); return 摘要(键); },
      复核领取: 键 => { 旧领取.push(键); return true; },
    }),
    读取结单依据: () => { 旧回调++; },
  });
  assert.deepEqual(复核.map(k => k.sessionId), ["旧"]);
  assert.deepEqual(旧领取, 复核);
  assert.equal(旧回调, 0);
  assert.deepEqual(仅旧.保护, new Set(["甲"]));
  assert.equal(仅旧.绑定("乙"), null);
  assert.equal(仅旧.绑定("甲", 旧项目), null);
  assert.equal(协调.列锁().length, 1);
  仅旧.管理.关闭();
  const 仍错 = await 打开({ 对话执行: 执行器({ 复核: () => old.pending.proof }) });
  assert.equal(仍错.消费者.待核查执行().length, 1);
  仍错.管理.关闭();
  const 新 = await 打开();
  assert.deepEqual(新.管理.待收尾(), []);
  assert.deepEqual(协调.列锁(), []);
  assert.equal((await 新.派工(甲)).ok, false);
  新.管理.关闭();
  assert.deepEqual(读取(), { 占位: [], 领取 });
});

test("RC6 撤权时等待已投递操作退出，复核后释放会话锁，迟到的收尾不影响新绑定", async t => {
  const { 打开, 协调 } = await 环境(t);
  const 闸 = Promise.withResolvers();
  const 端 = await 打开({ 对话执行: 执行器({
    async 运行(键, 约束, 正文, 有效, 在位, 信号, 标记) {
      if (!标记()) return;
      await 闸.promise;
      return 摘要(键);
    },
  }) });
  const 甲 = 端.绑定("甲"), 在途 = 端.派工(甲);
  const [旧] = 端.消费者.待核查执行();
  try {
    assert.ok(端.管理.撤销(甲));
    assert.equal((await 在途).ok, false);
    assert.equal(端.管理.释放(甲), false);
    assert.equal(端.绑定("甲"), null);
    assert.ok(端.保护.has("甲"));
  } finally { 闸.resolve(); }
  await 等收尾();
  assert.equal(端.保护.size, 0);
  assert.equal(协调.列锁().length, 0);
  const 新 = 端.绑定("甲");
  assert.ok(新);
  assert.equal(端.消费者.核实结单(旧), false);
  assert.equal(协调.读锁("session:甲").值.实例, 新.bindingId);
});

test("RC6 仅投递前标记允许无凭据收尾，标记已提交但投递结果不明时连续重开不再派工", async t => {
  const { 打开, 协调, 读取 } = await 环境(t);
  let 次数 = 0;
  const 原 = await 打开({ 启动: false, 对话执行: 执行器({
    运行(键, 约束, 正文, 有效, 在位, 信号, 标记) {
      if (键.sessionId === "已标记" && 标记()) 次数++;
      throw new Error("模拟突发中断");
    },
  }) });
  for (const id of ["未标记", "已标记"]) assert.equal((await 原.派工(原.绑定(id))).ok, false);
  原.管理.关闭();
  assert.deepEqual(读取().占位.map(x => x.consumer.pending.beforeSend), [true, undefined]);
  for (let i = 0; i < 2; i++) {
    const 再开 = await 打开({ 对话执行: 执行器({ 运行: () => { 次数++; } }) });
    assert.deepEqual(再开.保护, new Set(["已标记"]));
    assert.equal(再开.绑定("已标记"), null);
    assert.deepEqual(协调.列锁().map(s => s.键), ["session:已标记"]);
    再开.管理.关闭();
  }
  assert.equal(次数, 1);
});

test("RC6 对话占位各步写入失败或丢回执，重启只按持久记录收尾，不因回滚误删会话锁", async t => {
  const 准备 = DatabaseSync.prototype.prepare;
  let 剩余, 丢回执;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    const 语句 = 准备.call(this, sql);
    if (!sql.startsWith("UPDATE reservations SET")) return 语句;
    return { run(...参数) {
      if (!剩余 || --剩余) return 语句.run(...参数);
      if (丢回执) 语句.run(...参数);
      throw new Error("模拟占位库写入异常");
    } };
  });
  const 环节 = ["绑定", "登记执行", "标记投递", "保存摘要", "清执行", "释放意图", "释放完成"];
  for (const 位置 of 环节) {
    for (丢回执 of [false, true]) {
      const { 打开, 协调, 读取 } = await 环境(t);
      const 原 = await 打开();
      剩余 = 环节.indexOf(位置) + 1;
      const 甲 = 原.绑定("甲");
      if (甲) {
        await 原.派工(甲);
        if (剩余) 原.管理.撤销(甲);
      }
      await 等收尾();
      const 场景 = 位置 + (丢回执 ? "提交后" : "写入前");
      assert.equal(剩余, 0, 场景);
      assert.equal(原.管理.待收尾(), null, 场景);
      const 有锁 = 位置 !== "释放完成" && (位置 !== "绑定" || 丢回执);
      assert.deepEqual(协调.列锁().map(s => s.键), 有锁 ? ["session:甲"] : [], 场景);
      const 未决 = (位置 === "标记投递" && 丢回执) || (位置 === "保存摘要" && !丢回执);
      const 新 = await 打开();
      assert.equal(新.管理.可申请("甲"), !未决, 场景);
      assert.equal(新.保护.has("甲"), 未决, 场景);
      assert.equal(协调.列锁().length, 未决 ? 1 : 0, 场景);
      新.管理.关闭();
      assert.equal(读取().占位.length, 未决 ? 1 : 0, 场景);
    }
  }
});

test("RC6 重载复核遇到会话锁已归他人，保留待核查记录与提问保护", async t => {
  const { 打开, 协调 } = await 环境(t);
  const 原 = await 打开({ 启动: false });
  const 甲 = 原.绑定("甲");
  assert.ok((await 原.派工(甲)).ok);
  原.管理.关闭();
  const 键 = "session:甲";
  assert.ok(协调.释放锁(键, 协调.读锁(键).值.令牌));
  const 他方 = 协调.尝试取锁(键, { 编号: 甲.bindingId });
  assert.ok(他方.ok);
  const 新 = await 打开();
  assert.equal(新.消费者.待核查执行().length, 1);
  assert.equal(新.管理.释放(甲), false);
  assert.ok(新.保护.has("甲"));
  assert.equal(协调.读锁(键).值.令牌, 他方.令牌);
});

test("RC6 领取计数丢回执时重载只补已确认的执行，补记不等于可收尾", async t => {
  const { 打开, 读取 } = await 环境(t);
  const 原 = await 打开({ 对话执行: 执行器({
    运行(键, 约束, 正文, 有效, 在位, 信号, 标记, 进度, 领取) {
      if (标记()) 领取(false);
    },
  }) });
  const 甲 = 原.绑定("甲"), 乙 = 原.绑定("乙");
  for (const 引用 of [甲, 乙]) {
    assert.equal((await 原.派工(引用)).ok, false);
    assert.equal(原.次数(引用), null);
  }
  const [首单] = 原.消费者.待核查执行();
  原.管理.关闭();
  assert.deepEqual(读取().领取, []);
  for (let i = 0; i < 2; i++) {
    const 新 = await 打开({ 对话执行: 执行器({
      复核领取: 键 => 键.kind === "session" && 键.executionId === 首单.executionId,
    }) });
    assert.deepEqual(新.保护, new Set(["甲", "乙"]));
    assert.equal(新.消费者.待核查执行().length, 2);
    新.管理.关闭();
    assert.deepEqual(读取().领取, [首单.executionId]);
  }
});

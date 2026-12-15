import test from "node:test";
import assert from "node:assert/strict";
import { 建环境, 建仓库, 写请求, 读状态, 扫, 睡, 任务锁数 } from "./helpers.mjs";

async function 装好并等收敛点(环境, 编号) {
  写请求(环境.队列, 编号, "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(30);                                  // 推进停在 await 等收敛
}

test("H1 停机后旧 whenIdle resolve → 不得结单、不得放锁", async () => {
  const 库 = 建仓库();
  let 放行;
  const 甲 = 建环境({ worktree: 库.目录, convergeWaitMs: 60000,
    whenIdle: () => new Promise((r) => { 放行 = r; }) });
  await 装好并等收敛点(甲, "H1");
  assert.equal(读状态(甲.队列, "H1").阶段, "已领取");

  甲.控制.停机();
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录, convergeWaitMs: 20 });
  assert.equal(乙.控制.是消费者, true);
  await 扫(乙);
  assert.equal(读状态(甲.队列, "H1").阶段, "等待核查");

  放行();                                        // 旧实例的 whenIdle 现在才兑现
  await 睡(60);

  const 状态 = 读状态(甲.队列, "H1");
  assert.equal(状态.阶段, "等待核查");            // 没被旧实例结单
  assert.notEqual(状态.状态, "已完成");
  assert.equal(状态.工作区可接单, false);
  assert.equal(任务锁数(乙), 2);                  // 锁还在（旧实例没有释放）
  assert.ok(乙.控制.取当前());                     // 新实例的恢复上下文还在
});

test("H2 停机后旧 whenIdle reject → 同样不得结单、不得放锁", async () => {
  const 库 = 建仓库();
  let 拒绝;
  const 甲 = 建环境({ worktree: 库.目录, convergeWaitMs: 60000,
    whenIdle: () => new Promise((_, rej) => { 拒绝 = rej; }) });
  await 装好并等收敛点(甲, "H2");

  甲.控制.停机();
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录, convergeWaitMs: 20 });
  await 扫(乙);
  assert.equal(读状态(甲.队列, "H2").阶段, "等待核查");

  拒绝(new Error("whenIdle 失败"));
  await 睡(60);

  const 状态 = 读状态(甲.队列, "H2");
  assert.equal(状态.阶段, "等待核查");
  assert.notEqual(状态.状态, "已完成");
  assert.equal(任务锁数(乙), 2);
});

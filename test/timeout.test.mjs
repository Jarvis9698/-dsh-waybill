import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 拨快时钟, 扫, 事件, 睡, 任务锁数 } from "./helpers.mjs";

async function 派单并领取(环境, 编号, 轮次 = 1) {
  写请求(环境.队列, 编号, "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 轮次 });
  环境.发射("user/message", { id: 消息ID });
  await 睡(10);
}

test("16 执行超时且确认停止后安全释放", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, taskTimeoutMs: 5000 });
  await 派单并领取(环境, "T16");

  await 拨快时钟(6000, async () => { await 扫(环境, 1, 120); });

  const 状态 = 读状态(环境.队列, "T16");
  assert.equal(状态.状态, "超时");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  assert.equal(环境.计数.cancel, 1);
  assert.equal(任务锁数(环境), 0);
});

test("17 执行超时但会话仍在运行 → 等待核查，下一单保持等待", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({
    worktree: 库.目录, taskTimeoutMs: 5000, convergeWaitMs: 20,
    whenIdle: () => new Promise(() => {}),
  });
  await 派单并领取(环境, "T17");

  await 拨快时钟(6000, async () => { await 扫(环境, 1, 120); });

  let 状态 = 读状态(环境.队列, "T17");
  assert.equal(状态.状态, "执行中");            // 未结单前对外仍是执行中（旧客户端不会误判完成）
  assert.equal(状态.拟定终态, "超时");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.equal(状态.收敛状态, "未确认");
  assert.equal(任务锁数(环境), 2);

  写请求(环境.队列, "T17b", "下一单");
  await 扫(环境);
  assert.equal((读状态(环境.队列, "T17b") || { 状态: "排队中" }).状态, "排队中");
  assert.equal(环境.计数.followup, 1);

  // 多扫几轮也不会自己放行（不再有 0 毫秒 whenIdle 竞速）
  await 扫(环境, 3, 20);
  状态 = 读状态(环境.队列, "T17");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(环境.计数.followup, 1);
});

test("18 中断未领取任务：只移除对应消息，不 cancel", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, inboxRemove: () => true });
  写请求(环境.队列, "T18", "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, "T18").消息ID;

  写文件(环境.队列, "T18-中断.json", { 编号: "T18", 原因: "别干了" });
  await 扫(环境, 1, 80);

  assert.equal(环境.计数.remove, 1);
  assert.equal(环境.记录.remove调用[0], 消息ID);
  assert.equal(环境.计数.cancel, 0);
  const 状态 = 读状态(环境.队列, "T18");
  assert.equal(状态.状态, "已中断");
  assert.equal(状态.阶段, "已结束");
  assert.equal(任务锁数(环境), 0);
});

test("19 中断已领取任务：cancel 后等待确认停止", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  await 派单并领取(环境, "T19");

  写文件(环境.队列, "T19-中断.json", { 编号: "T19", 原因: "停" });
  await 扫(环境, 1, 80);

  assert.equal(环境.计数.cancel, 1);
  const 状态 = 读状态(环境.队列, "T19");
  assert.equal(状态.状态, "已中断");
  assert.equal(状态.阶段, "已结束");
  assert.equal(任务锁数(环境), 0);
});

test("20 whenIdle 超过等待上限 → 保持阻塞", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({
    worktree: 库.目录, convergeWaitMs: 20,
    whenIdle: () => new Promise(() => {}),
  });
  await 派单并领取(环境, "T20");
  写文件(环境.队列, "T20-中断.json", { 编号: "T20", 原因: "停" });
  await 扫(环境, 1, 80);

  const 状态 = 读状态(环境.队列, "T20");
  assert.equal(状态.状态, "执行中");
  assert.equal(状态.拟定终态, "已中断");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.equal(任务锁数(环境), 2);
});

test("21 cancel 异常时保持阻塞", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({
    worktree: 库.目录, convergeWaitMs: 20, cancel抛错: true,
    whenIdle: () => new Promise(() => {}),
  });
  await 派单并领取(环境, "T21");
  写文件(环境.队列, "T21-中断.json", { 编号: "T21", 原因: "停" });
  await 扫(环境, 1, 80);

  const 状态 = 读状态(环境.队列, "T21");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
});

test("21b whenIdle 不可用 → 保持阻塞", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, whenIdle不存在: true });
  await 派单并领取(环境, "T21b");
  写文件(环境.队列, "T21b-中断.json", { 编号: "T21b", 原因: "停" });
  await 扫(环境, 1, 80);

  const 状态 = 读状态(环境.队列, "T21b");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
});

test("22 中断与正常完成同时到达 → 只结单一次", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  await 派单并领取(环境, "T22");
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完成" }] } });

  写文件(环境.队列, "T22-中断.json", { 编号: "T22", 原因: "停" });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(80);

  const 完成后状态 = 读状态(环境.队列, "T22");
  const 完成后证据 = 读JSON(join(环境.队列, "T22-证据.json"));
  assert.equal(完成后状态.状态, "已完成");

  await 扫(环境, 1, 40);   // 残留的中断标记不能再结一次
  assert.deepEqual(读状态(环境.队列, "T22"), 完成后状态);
  assert.deepEqual(读JSON(join(环境.队列, "T22-证据.json")), 完成后证据);
});

test("23 中断过程中 turn/end 提前到达但会话未停止 → 不得绕过收敛核查", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({
    worktree: 库.目录, convergeWaitMs: 60,
    whenIdle: () => new Promise(() => {}),
  });
  await 派单并领取(环境, "T23");

  写文件(环境.队列, "T23-中断.json", { 编号: "T23", 原因: "停" });
  await 扫(环境, 1, 5);            // 触发 中断 → cancel → 正在等收敛
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "看起来做完了" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(150);                    // 等 convergeWaitMs 到点

  const 状态 = 读状态(环境.队列, "T23");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.equal(状态.拟定终态, "已中断");   // 第一个结论（已中断）为准（状态字段还没到终态）
});

test("24 inbox 移除失败 → 持续阻塞，不会因 whenIdle 自动放行", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, inboxRemove: () => false, taskTimeoutMs: 5000 });   // whenIdle 立即兑现
  写请求(环境.队列, "T24", "做点事");
  await 扫(环境);
  assert.equal(环境.计数.followup, 1);

  await 拨快时钟(6000, async () => { await 扫(环境, 1, 60); });   // 超时（未领取）

  let 状态 = 读状态(环境.队列, "T24");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);

  await 扫(环境, 3, 20);           // whenIdle 立即兑现也不能自动放行
  assert.equal(读状态(环境.队列, "T24").阶段, "等待核查");
  assert.equal(任务锁数(环境), 2);
});

test("25 flush 永久不返回时，超时仍可被识别（扫描不被 flush 卡死）", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, taskTimeoutMs: 5000, flush永不回: true });
  写请求(环境.队列, "T25", "做点事");
  await 扫(环境, 1, 60);               // 投递：followup 成功，flush 永远挂着
  assert.equal(环境.计数.followup, 1);
  assert.equal(读状态(环境.队列, "T25").阶段, "已投递");

  await 拨快时钟(6000, async () => { await 扫(环境, 1, 100); });   // 扫描还能继续跑

  const 状态 = 读状态(环境.队列, "T25");
  assert.equal(状态.状态, "执行中");
  assert.equal(状态.拟定终态, "超时");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
});

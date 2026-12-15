import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 拨快时钟 } from "./helpers.mjs";

test("16 执行超时且确认停止后安全释放", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, taskTimeoutMs: 5000 });
  写请求(环境.队列, "T16", "做点事");
  await 环境.控制.扫一轮();
  const 消息ID = 读状态(环境.队列, "T16").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });

  await 拨快时钟(6000, async () => { await 环境.控制.扫一轮(); });

  const 状态 = 读状态(环境.队列, "T16");
  assert.equal(状态.状态, "超时");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  assert.equal(环境.计数.cancel, 1);
  assert.equal(环境.控制.协调.列锁().length, 0);
});

test("17 执行超时但会话仍在运行 → 等待核查，下一单保持等待", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({
    worktree: 库.目录, taskTimeoutMs: 5000, convergeWaitMs: 20,
    whenIdle: () => new Promise(() => {}),
  });
  写请求(环境.队列, "T17", "做点事");
  await 环境.控制.扫一轮();
  const 消息ID = 读状态(环境.队列, "T17").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });

  await 拨快时钟(6000, async () => { await 环境.控制.扫一轮(); });

  const 状态 = 读状态(环境.队列, "T17");
  assert.equal(状态.状态, "超时");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.equal(状态.收敛状态, "未确认");
  assert.equal(环境.控制.协调.列锁().length, 2);   // 锁还握着

  写请求(环境.队列, "T17b", "下一单");
  await 环境.控制.扫一轮();
  assert.equal((读状态(环境.队列, "T17b") || { 状态: "排队中" }).状态, "排队中");
  assert.equal(环境.计数.followup, 1);
});

test("18 中断未领取任务：只移除对应消息，不 cancel", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, inboxRemove: () => true });
  写请求(环境.队列, "T18", "做点事");
  await 环境.控制.扫一轮();
  const 消息ID = 读状态(环境.队列, "T18").消息ID;

  写文件(环境.队列, "T18-中断.json", { 编号: "T18", 原因: "别干了" });
  await 环境.控制.扫一轮();

  assert.equal(环境.计数.remove, 1);
  assert.equal(环境.记录.remove调用[0], 消息ID);
  assert.equal(环境.计数.cancel, 0);
  const 状态 = 读状态(环境.队列, "T18");
  assert.equal(状态.状态, "已中断");
  assert.equal(状态.阶段, "已结束");
  assert.equal(环境.控制.协调.列锁().length, 0);
});

test("19 中断已领取任务：cancel 后等待确认停止", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "T19", "做点事");
  await 环境.控制.扫一轮();
  const 消息ID = 读状态(环境.队列, "T19").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });

  写文件(环境.队列, "T19-中断.json", { 编号: "T19", 原因: "停" });
  await 环境.控制.扫一轮();

  assert.equal(环境.计数.cancel, 1);
  const 状态 = 读状态(环境.队列, "T19");
  assert.equal(状态.状态, "已中断");
  assert.equal(状态.阶段, "已结束");
  assert.equal(环境.控制.协调.列锁().length, 0);
});

test("20 whenIdle 超过等待上限 → 保持阻塞（不因等待超时而放锁）", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({
    worktree: 库.目录, convergeWaitMs: 20,
    whenIdle: () => new Promise(() => {}),
  });
  写请求(环境.队列, "T20", "做点事");
  await 环境.控制.扫一轮();
  const 消息ID = 读状态(环境.队列, "T20").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  写文件(环境.队列, "T20-中断.json", { 编号: "T20", 原因: "停" });

  await 环境.控制.扫一轮();

  const 状态 = 读状态(环境.队列, "T20");
  assert.equal(状态.状态, "已中断");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.equal(环境.控制.协调.列锁().length, 2);
});

test("21 cancel 异常时保持阻塞", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({
    worktree: 库.目录, convergeWaitMs: 20, cancel抛错: true,
    whenIdle: () => new Promise(() => {}),
  });
  写请求(环境.队列, "T21", "做点事");
  await 环境.控制.扫一轮();
  const 消息ID = 读状态(环境.队列, "T21").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  写文件(环境.队列, "T21-中断.json", { 编号: "T21", 原因: "停" });

  await 环境.控制.扫一轮();
  const 状态 = 读状态(环境.队列, "T21");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
});

test("21b whenIdle 不可用 → 保持阻塞", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, whenIdle不存在: true });
  写请求(环境.队列, "T21b", "做点事");
  await 环境.控制.扫一轮();
  const 消息ID = 读状态(环境.队列, "T21b").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  写文件(环境.队列, "T21b-中断.json", { 编号: "T21b", 原因: "停" });

  await 环境.控制.扫一轮();
  const 状态 = 读状态(环境.队列, "T21b");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
});

test("22 中断与正常完成同时到达 → 只结单一次", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "T22", "做点事");
  await 环境.控制.扫一轮();
  const 消息ID = 读状态(环境.队列, "T22").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完成" }] } });

  写文件(环境.队列, "T22-中断.json", { 编号: "T22", 原因: "停" });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });   // 正常完成先到

  const 完成后状态 = 读状态(环境.队列, "T22");
  const 完成后证据 = 读JSON(join(环境.队列, "T22-证据.json"));
  assert.equal(完成后状态.状态, "已完成");

  await 环境.控制.扫一轮();   // 扫描看到残留的中断标记，不能再结单一次
  assert.deepEqual(读状态(环境.队列, "T22"), 完成后状态);
  assert.deepEqual(读JSON(join(环境.队列, "T22-证据.json")), 完成后证据);
});


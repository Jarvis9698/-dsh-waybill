import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 读状态, 读JSON } from "./helpers.mjs";

function 配套(环境, 消息ID, 轮次 = 1) {
  环境.发射("turn/start", { turn: 轮次 });
  环境.发射("user/message", { id: 消息ID });
}

test("09 followup 期间立即收到领取事件", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({
    worktree: 库.目录,
    followup后: (消息, 发射) => {
      发射("turn/start", { turn: 1 });
      发射("user/message", { id: 消息.id });
    },
  });
  写请求(环境.队列, "E9", "做点事");
  await 环境.控制.扫一轮();
  const 状态 = 读状态(环境.队列, "E9");
  assert.equal(状态.阶段, "已领取");     // 阶段不能因为后续的「已投递」写盘而倒退
  assert.equal(状态.状态, "执行中");
});

test("10 flush 返回前任务已完成", async () => {
  let 环境;
  环境 = 建环境({
    worktree: 建仓库().目录,
    flush时: (发射) => {
      const 消息ID = 环境.记录.followup消息.at(-1).id;
      发射("turn/start", { turn: 1 });
      发射("user/message", { id: 消息ID });
      发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "好了" }] } });
      发射("turn/end", { turn: 1, reason: { kind: "completed" } });
    },
  });
  写请求(环境.队列, "E10", "做点事");
  await 环境.控制.扫一轮();
  const 状态 = 读状态(环境.队列, "E10");
  assert.equal(状态.状态, "已完成");
  assert.equal(状态.阶段, "已结束");
  assert.equal(环境.控制.协调.列锁().length, 0);
});

test("11 followup 成功但 flush 失败 → 等待核查，不重发，不接下一单", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({
    worktree: 库.目录,
    flush时: () => { throw new Error("flush boom"); },
  });
  写请求(环境.队列, "E11", "做点事");
  await 环境.控制.扫一轮();

  let 状态 = 读状态(环境.队列, "E11");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.match(String(状态.阻塞原因), /flush/);
  assert.equal(环境.计数.followup, 1);

  写请求(环境.队列, "E11b", "下一单");
  await 环境.控制.扫一轮();
  assert.equal((读状态(环境.队列, "E11b") || { 状态: "排队中" }).状态, "排队中");
  assert.equal(环境.计数.followup, 1);   // 没有自动重发、没有投下一单
});

test("12 重复 turn/end 不会重复结单", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "E12", "做点事");
  await 环境.控制.扫一轮();
  const 消息ID = 读状态(环境.队列, "E12").消息ID;

  配套(环境, 消息ID, 1);
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "好了" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });

  const 证据前 = 读JSON(join(环境.队列, "E12-证据.json"));
  const 状态前 = 读状态(环境.队列, "E12");
  assert.equal(状态前.状态, "已完成");

  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });

  assert.deepEqual(读JSON(join(环境.队列, "E12-证据.json")), 证据前);
  assert.deepEqual(读状态(环境.队列, "E12"), 状态前);
});

test("13 旧任务迟到事件不会影响新任务", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "E13-1", "第一单");
  await 环境.控制.扫一轮();
  const 消息1 = 读状态(环境.队列, "E13-1").消息ID;
  配套(环境, 消息1, 1);
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  assert.equal(读状态(环境.队列, "E13-1").状态, "已完成");

  写请求(环境.队列, "E13-2", "第二单");
  await 环境.控制.扫一轮();
  const 消息2 = 读状态(环境.队列, "E13-2").消息ID;
  配套(环境, 消息2, 2);
  assert.equal(读状态(环境.队列, "E13-2").阶段, "已领取");

  // 第一单的迟到 turn/end（turn=1）不该结掉第二单
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  assert.equal(读状态(环境.队列, "E13-2").状态, "执行中");

  环境.发射("assistant/message", { turn: 2, step: 1, message: { content: [{ type: "text", text: "完2" }] } });
  环境.发射("turn/end", { turn: 2, reason: { kind: "completed" } });
  assert.equal(读状态(环境.队列, "E13-2").状态, "已完成");
});

test("14 人工轮次不会被当作派工任务完成", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "E14", "做点事");
  await 环境.控制.扫一轮();
  const 消息ID = 读状态(环境.队列, "E14").消息ID;

  // 没领取之前，人工在会话里跑了一轮
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: "人工消息-1" });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "人工轮次的回答" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });

  assert.equal(读状态(环境.队列, "E14").状态, "执行中");
  assert.equal(读状态(环境.队列, "E14").阶段, "已投递");

  // 之后我们的消息才被领取（turn 2）
  配套(环境, 消息ID, 2);
  环境.发射("assistant/message", { turn: 2, step: 1, message: { content: [{ type: "text", text: "任务完成" }] } });
  环境.发射("turn/end", { turn: 2, reason: { kind: "completed" } });
  assert.equal(读状态(环境.队列, "E14").状态, "已完成");
});

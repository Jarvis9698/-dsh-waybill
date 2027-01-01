import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 事件, 睡, 任务锁数 } from "./helpers.mjs";

async function 领取(环境, 轮次 = 1) {
  const 状态 = 读状态(环境.队列, Object.keys(环境.计数).length ? 环境.当前编号 ?? "" : "");
  return 状态;
}
async function 领取消息(环境, 编号, 轮次 = 1) {
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 轮次 });
  await 事件(环境, "user/message", { id: 消息ID }, 5);
  return 消息ID;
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
  await 扫(环境);
  const 状态 = 读状态(环境.队列, "E9");
  assert.equal(状态.阶段, "已领取");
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
  await 扫(环境, 1, 80);
  const 状态 = 读状态(环境.队列, "E10");
  assert.equal(状态.状态, "已完成");
  assert.equal(状态.阶段, "已结束");
  assert.equal(任务锁数(环境), 0);
});

test("11 followup 成功但 flush 失败 → 等待核查，不重发，不接下一单", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({
    worktree: 库.目录,
    flush时: () => { throw new Error("flush boom"); },
  });
  写请求(环境.队列, "E11", "做点事");
  await 扫(环境);

  let 状态 = 读状态(环境.队列, "E11");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.match(String(状态.阻塞原因), /flush/);
  assert.equal(环境.计数.followup, 1);

  写请求(环境.队列, "E11b", "下一单");
  await 扫(环境);
  assert.equal((读状态(环境.队列, "E11b") || { 状态: "排队中" }).状态, "排队中");
  assert.equal(环境.计数.followup, 1);
});

test("12 重复 turn/end 不会重复结单", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "E12", "做点事");
  await 扫(环境);
  const 消息ID = await 领取消息(环境, "E12", 1);
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "好了" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(80);

  const 证据前 = 读JSON(join(环境.队列, "E12-证据.json"));
  const 状态前 = 读状态(环境.队列, "E12");
  assert.equal(状态前.状态, "已完成");

  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(20);

  assert.deepEqual(读JSON(join(环境.队列, "E12-证据.json")), 证据前);
  assert.deepEqual(读状态(环境.队列, "E12"), 状态前);
});

test("13 旧任务迟到事件不会影响新任务", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "E13-1", "第一单");
  await 扫(环境);
  await 领取消息(环境, "E13-1", 1);
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(80);
  assert.equal(读状态(环境.队列, "E13-1").状态, "已完成");

  写请求(环境.队列, "E13-2", "第二单");
  await 扫(环境);
  const 消息2 = 读状态(环境.队列, "E13-2").消息ID;
  环境.发射("turn/start", { turn: 2 });
  环境.发射("user/message", { id: 消息2 });
  await 睡(10);
  assert.equal(读状态(环境.队列, "E13-2").阶段, "已领取");

  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });   // 迟到的旧 turn/end
  await 睡(30);
  assert.equal(读状态(环境.队列, "E13-2").状态, "执行中");

  环境.发射("assistant/message", { turn: 2, step: 1, message: { content: [{ type: "text", text: "完2" }] } });
  环境.发射("turn/end", { turn: 2, reason: { kind: "completed" } });
  await 睡(80);
  assert.equal(读状态(环境.队列, "E13-2").状态, "已完成");
});

test("14 人工轮次不会被当作派工任务完成", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "E14", "做点事");
  await 扫(环境);

  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: "人工消息-1" });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "人工轮次的回答" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(80);

  assert.equal(读状态(环境.队列, "E14").状态, "执行中");
  assert.equal(读状态(环境.队列, "E14").阶段, "已投递");

  const 消息ID = 读状态(环境.队列, "E14").消息ID;
  环境.发射("turn/start", { turn: 2 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 2, step: 1, message: { content: [{ type: "text", text: "任务完成" }] } });
  环境.发射("turn/end", { turn: 2, reason: { kind: "completed" } });
  await 睡(80);
  assert.equal(读状态(环境.队列, "E14").状态, "已完成");
});

test("15a 轮次归属不明（无 turn 号）→ 不结算、不 cancel、持续阻塞", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "E15", "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, "E15").消息ID;

  // 没有 turn/start，直接给 user/message → 归属轮次为 null
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完成?" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(50);

  let 状态 = 读状态(环境.队列, "E15");
  assert.equal(状态.状态, "执行中");
  assert.equal(状态.阶段, "已领取");

  // 此时发起中断：轮次归属不明 → 只能等待核查
  写文件(环境.队列, "E15-中断.json", { 编号: "E15", 原因: "停" });
  await 扫(环境, 1, 80);
  状态 = 读状态(环境.队列, "E15");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.equal(环境.计数.cancel, 0);
});

test("15b followup 同步完成时不得出现「执行中 + 已结束」", async () => {
  const 库 = 建仓库();
  let 环境;
  环境 = 建环境({
    worktree: 库.目录,
    followup后: (消息, 发射) => {
      发射("turn/start", { turn: 1 });
      发射("user/message", { id: 消息.id });
      发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完成" }] } });
      发射("turn/end", { turn: 1, reason: { kind: "completed" } });
    },
  });
  写请求(环境.队列, "E15b", "做点事");
  await 扫(环境, 1, 120);

  const 状态 = 读状态(环境.队列, "E15b");
  assert.equal(状态.状态, "已完成");
  assert.equal(状态.阶段, "已结束");
  assert.notEqual(状态.状态, "执行中");
});

test("15c 终态后 flush 抛异常不得把状态改回执行中", async () => {
  const 库 = 建仓库();
  let 环境;
  环境 = 建环境({
    worktree: 库.目录,
    followup后: (消息, 发射) => {
      发射("turn/start", { turn: 1 });
      发射("user/message", { id: 消息.id });
      发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完成" }] } });
      发射("turn/end", { turn: 1, reason: { kind: "completed" } });
    },
    flush时: () => { throw new Error("flush 又炸了"); },
  });
  写请求(环境.队列, "E15c", "做点事");
  await 扫(环境, 1, 120);

  const 状态 = 读状态(环境.队列, "E15c");
  assert.equal(状态.状态, "已完成");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
});

test("15d 一次催问只生效一次；第二次催问正常生效且只生效一次", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "E15d", "做点事");
  await 扫(环境);
  await 领取消息(环境, "E15d", 1);

  写文件(环境.队列, "E15d-催.json", { 编号: "E15d", 内容: "说下进展", 时间: "t1" });
  await 扫(环境, 5, 15);
  assert.equal(环境.计数.steer, 1);

  const 结果1 = 读JSON(join(环境.队列, "E15d-催结果.json"));
  assert.equal(结果1.状态, "已插话");

  写文件(环境.队列, "E15d-催.json", { 编号: "E15d", 内容: "再说一句", 时间: "t2" });
  await 扫(环境, 5, 15);
  assert.equal(环境.计数.steer, 2);

  const 结果2 = 读JSON(join(环境.队列, "E15d-催结果.json"));
  assert.equal(结果2.状态, "已插话");
  assert.notEqual(结果2.请求ID, 结果1.请求ID);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 文件存在 } from "./helpers.mjs";

test("23/25 Host 重启后发现未结束任务 → 确认停止后补采证据并释放", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录, sessionId: "s-重启" });
  写请求(甲.队列, "T23", "做点事");
  await 甲.控制.扫一轮();
  assert.equal(读状态(甲.队列, "T23").状态, "执行中");
  assert.equal(甲.控制.协调.列锁().length, 2);

  // 模拟重启：同一队列、同一协调目录、同一会话，换一个插件实例
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, sessionId: "s-重启", worktree: 库.目录 });
  await 乙.控制.扫一轮();

  const 状态 = 读状态(甲.队列, "T23");
  assert.equal(状态.状态, "已中断");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);

  const 证据 = 读JSON(join(甲.队列, "T23-证据.json"));
  assert.equal(证据.补采, true);
  assert.equal(证据.补采来源, "重启补采");
  assert.ok(证据.补采时间);
  assert.equal(乙.控制.协调.列锁().length, 0);
});

test("24 重启后无法确认旧任务停止 → 新任务不得执行", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录, sessionId: "s-重启2" });
  写请求(甲.队列, "T24", "做点事");
  await 甲.控制.扫一轮();

  const 乙 = 建环境({
    队列: 甲.队列, 协调目录: 甲.协调目录, sessionId: "s-重启2", worktree: 库.目录,
    whenIdle: () => new Promise(() => {}),
  });
  await 乙.控制.扫一轮();

  const 状态 = 读状态(甲.队列, "T24");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.equal(乙.控制.协调.列锁().length, 2);

  写请求(甲.队列, "T24b", "新任务");
  await 乙.控制.扫一轮();
  assert.equal((读状态(甲.队列, "T24b") || { 状态: "排队中" }).状态, "排队中");
  assert.equal(乙.计数.followup, 0);
});

test("26 状态 JSON 损坏 → 不会当新任务重复派单", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "T26", "做点事");
  写文件(环境.队列, "T26-状态.json", "{ 这不是 JSON");

  await 环境.控制.扫一轮();
  assert.equal(环境.计数.followup, 0);
  assert.equal(读状态(环境.队列, "T26"), null);   // 损坏文件没被当成排队中改写

  await 环境.控制.扫一轮();
  assert.equal(环境.计数.followup, 0);
});

test("27 基线写入失败 → 不投递", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "T27", "做点事");
  mkdirSync(join(环境.队列, "T27-基线.json"));   // 让基线写盘失败

  await 环境.控制.扫一轮();

  const 状态 = 读状态(环境.队列, "T27");
  assert.equal(状态.状态, "失败");
  assert.match(String(状态.说明), /基线/);
  assert.equal(环境.计数.followup, 0);
  assert.equal(环境.控制.协调.列锁().length, 0);
});

test("28 交付证据写入失败 → 不会误报完整成功", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "T28", "做点事");
  await 环境.控制.扫一轮();
  const 消息ID = 读状态(环境.队列, "T28").消息ID;

  mkdirSync(join(环境.队列, "T28-diff.txt"));    // 让交付记录写盘失败
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });

  const 状态 = 读状态(环境.队列, "T28");
  assert.equal(状态.状态, "已完成");
  const 证据 = 读JSON(join(环境.队列, "T28-证据.json"));
  assert.equal(证据.证据完整, false);
  assert.equal(证据.交付记录已写, false);
  assert.ok(证据.采集失败项.includes("交付记录写入失败"));
});

test("29 人工解除阻塞：只影响指定任务和它的工作区", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({
    worktree: 库.目录, convergeWaitMs: 20,
    whenIdle: () => new Promise(() => {}),
  });
  写请求(环境.队列, "T29", "做点事");
  await 环境.控制.扫一轮();
  const 消息ID = 读状态(环境.队列, "T29").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  写文件(环境.队列, "T29-中断.json", { 编号: "T29", 原因: "停" });
  await 环境.控制.扫一轮();
  assert.equal(读状态(环境.队列, "T29").阶段, "等待核查");

  // 不完整的解除文件 → 忽略
  写文件(环境.队列, "T29-解除阻塞.json", { 编号: "T29", 依据: "x", 已核实: { 会话已停止: true } });
  await 环境.控制.扫一轮();
  assert.equal(读状态(环境.队列, "T29").阶段, "等待核查");

  // 完整的解除文件 → 只放行 T29
  写文件(环境.队列, "T29-解除阻塞.json", {
    编号: "T29", 操作人: "tester", 依据: "已核实会话已停止、无残留消息",
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
  await 环境.控制.扫一轮();

  const 状态 = 读状态(环境.队列, "T29");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  assert.equal(状态.阻塞原因, "");
  assert.equal(环境.控制.协调.列锁().length, 0);
  assert.equal(读状态(环境.队列, "T29").状态, "已中断");
});

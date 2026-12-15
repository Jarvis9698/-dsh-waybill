import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 文件存在, 列文件 } from "./helpers.mjs";

test("01 正常派单 → 领取 → 完成 → 采证 → 释放锁", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, expectedBranch: 库.分支 });
  const { 队列, 控制, 发射 } = 环境;

  写请求(队列, "T1", "做点事");
  await 控制.扫一轮();

  let 状态 = 读状态(队列, "T1");
  assert.equal(状态.状态, "执行中");
  assert.equal(状态.阶段, "已投递");
  assert.ok(状态.消息ID);
  assert.equal(环境.计数.followup, 1);
  assert.equal(环境.控制.协调.列锁().length, 2);

  const 消息ID = 状态.消息ID;
  发射("turn/start", { turn: 1 });
  发射("user/message", { id: 消息ID });
  状态 = 读状态(队列, "T1");
  assert.equal(状态.阶段, "已领取");
  assert.equal(状态.状态, "执行中");
  assert.ok(状态.领取时间);

  发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "做完了" }] } });
  发射("turn/end", { turn: 1, reason: { kind: "completed" } });

  状态 = 读状态(队列, "T1");
  assert.equal(状态.状态, "已完成");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  assert.ok(状态.结束时间);

  const 证据 = 读JSON(join(队列, "T1-证据.json"));
  assert.equal(证据.证据完整, true);
  assert.ok(证据.startSha);
  assert.ok(文件存在(队列, "T1-diff.txt"));
  assert.equal(控制.协调.列锁().length, 0);
});

test("02 空白任务失败", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "T2", "   ");
  await 环境.控制.扫一轮();
  const 状态 = 读状态(环境.队列, "T2");
  assert.equal(状态.状态, "失败");
  assert.equal(状态.阶段, "已结束");
  assert.equal(环境.计数.followup, 0);
  assert.equal(环境.控制.协调.列锁().length, 0);
});

test("03 Git 基线采集失败 → 拒绝派单", async () => {
  const 非git = mkdtempSync(join(tmpdir(), "dsh-waybill-nogit-"));
  const 环境 = 建环境({ worktree: 非git });
  写请求(环境.队列, "T3", "做点事");
  await 环境.控制.扫一轮();
  const 状态 = 读状态(环境.队列, "T3");
  assert.equal(状态.状态, "失败");
  assert.equal(状态.阶段, "已结束");
  assert.match(String(状态.说明), /工作区校验失败|不是 Git 工作区/);
  assert.equal(环境.计数.followup, 0);
  assert.equal(环境.控制.协调.列锁().length, 0);
});

test("04 期望分支错误 → 拒绝派单", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, expectedBranch: "不存在的分支" });
  写请求(环境.队列, "T4", "做点事");
  await 环境.控制.扫一轮();
  const 状态 = 读状态(环境.队列, "T4");
  assert.equal(状态.状态, "失败");
  assert.match(String(状态.说明), /分支不符/);
  assert.equal(环境.计数.followup, 0);
  assert.equal(环境.控制.协调.列锁().length, 0);
  // 基线已落盘
  const 基线 = 读JSON(join(环境.队列, "T4-基线.json"));
  assert.equal(基线.采集成功, true);
  assert.equal(基线.分支, 库.分支);
});

test("05 起始脏且 failOnDirtyBaseline=true → 拒绝派单", async () => {
  const 库 = 建仓库();
  写文件(库.目录, "dirty.txt", "未提交");
  const 环境 = 建环境({ worktree: 库.目录, failOnDirtyBaseline: true });
  写请求(环境.队列, "T5", "做点事");
  await 环境.控制.扫一轮();
  const 状态 = 读状态(环境.队列, "T5");
  assert.equal(状态.状态, "失败");
  assert.match(String(状态.说明), /failOnDirtyBaseline/);
  assert.equal(环境.计数.followup, 0);
});

test("05b 起始脏但 failOnDirtyBaseline=false → 照常投递并记录脏基线", async () => {
  const 库 = 建仓库();
  写文件(库.目录, "dirty.txt", "未提交");
  const 环境 = 建环境({ worktree: 库.目录, failOnDirtyBaseline: false });
  写请求(环境.队列, "T5b", "做点事");
  await 环境.控制.扫一轮();
  const 状态 = 读状态(环境.队列, "T5b");
  assert.equal(状态.状态, "执行中");
  assert.equal(环境.计数.followup, 1);
  const 基线 = 读JSON(join(环境.队列, "T5b-基线.json"));
  assert.equal(基线.起始脏, true);
});

test("06 两个实例指向同一工作区 → 不能并发", async () => {
  const 库 = 建仓库();
  const 共享协调 = mkdtempSync(join(tmpdir(), "dsh-waybill-coord-"));
  const 甲 = 建环境({ worktree: 库.目录, sessionId: "s-甲", 协调目录: 共享协调 });
  const 乙 = 建环境({ worktree: 库.目录, sessionId: "s-乙", 协调目录: 共享协调 });
  写请求(甲.队列, "A1", "甲的任务");
  写请求(乙.队列, "B1", "乙的任务");

  await 甲.控制.扫一轮();
  await 乙.控制.扫一轮();

  assert.equal(读状态(甲.队列, "A1").状态, "执行中");
  assert.equal(甲.计数.followup, 1);
  assert.equal(读状态(乙.队列, "B1").状态, "排队中");
  assert.equal(乙.计数.followup, 0);
});

test("07 两个实例指向同一会话 → 不能并发", async () => {
  const 库甲 = 建仓库();
  const 库乙 = 建仓库();
  const 共享协调 = mkdtempSync(join(tmpdir(), "dsh-waybill-coord-"));
  const 甲 = 建环境({ worktree: 库甲.目录, sessionId: "同一会话", 协调目录: 共享协调 });
  const 乙 = 建环境({ worktree: 库乙.目录, sessionId: "同一会话", 协调目录: 共享协调 });
  写请求(甲.队列, "A2", "甲的任务");
  写请求(乙.队列, "B2", "乙的任务");

  await 甲.控制.扫一轮();
  await 乙.控制.扫一轮();

  assert.equal(甲.计数.followup, 1);
  assert.equal(乙.计数.followup, 0);
  assert.equal(读状态(乙.队列, "B2").状态, "排队中");
});

test("08 两个独立工作树 + 两个会话 → 允许并行", async () => {
  const 库甲 = 建仓库();
  const 库乙 = 建仓库();
  const 共享协调 = mkdtempSync(join(tmpdir(), "dsh-waybill-coord-"));
  const 甲 = 建环境({ worktree: 库甲.目录, sessionId: "s-甲2", 协调目录: 共享协调 });
  const 乙 = 建环境({ worktree: 库乙.目录, sessionId: "s-乙2", 协调目录: 共享协调 });
  写请求(甲.队列, "A3", "甲的任务");
  写请求(乙.队列, "B3", "乙的任务");

  await 甲.控制.扫一轮();
  await 乙.控制.扫一轮();

  assert.equal(甲.计数.followup, 1);
  assert.equal(乙.计数.followup, 1);
  assert.equal(读状态(甲.队列, "A3").状态, "执行中");
  assert.equal(读状态(乙.队列, "B3").状态, "执行中");
});

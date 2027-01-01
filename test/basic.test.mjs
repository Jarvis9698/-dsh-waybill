import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 文件存在, 扫, 事件, 任务锁数, 记临时目录 } from "./helpers.mjs";

async function 领取并完成(环境, 编号, 轮次 = 1) {
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 轮次 });
  await 事件(环境, "user/message", { id: 消息ID }, 5);
  await 事件(环境, "assistant/message", { turn: 轮次, step: 1, message: { content: [{ type: "text", text: "做完了" }] } }, 5);
  await 事件(环境, "turn/end", { turn: 轮次, reason: { kind: "completed" } }, 80);
}

test("01 正常派单 → 领取 → 完成 → 采证 → 释放锁", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, expectedBranch: 库.分支 });
  const { 队列, 控制 } = 环境;

  写请求(队列, "T1", "做点事");
  await 扫(环境);

  let 状态 = 读状态(队列, "T1");
  assert.equal(状态.状态, "执行中");
  assert.equal(状态.阶段, "已投递");
  assert.ok(状态.消息ID);
  assert.equal(环境.计数.followup, 1);
  assert.equal(任务锁数(环境), 2);

  环境.发射("turn/start", { turn: 1 });
  await 事件(环境, "user/message", { id: 状态.消息ID }, 5);
  assert.equal(读状态(队列, "T1").阶段, "已领取");

  await 事件(环境, "assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "做完了" }] } }, 5);
  await 事件(环境, "turn/end", { turn: 1, reason: { kind: "completed" } }, 80);

  状态 = 读状态(队列, "T1");
  assert.equal(状态.状态, "已完成");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  assert.ok(状态.结束时间);

  const 证据 = 读JSON(join(队列, "T1-证据.json"));
  assert.equal(证据.证据完整, true);
  assert.ok(证据.startSha);
  assert.ok(文件存在(队列, "T1-diff.txt"));
  assert.equal(任务锁数(环境), 0);
});

test("02 空白任务失败", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "T2", "   ");
  await 扫(环境);
  const 状态 = 读状态(环境.队列, "T2");
  assert.equal(状态.状态, "失败");
  assert.equal(状态.阶段, "已结束");
  assert.equal(环境.计数.followup, 0);
  assert.equal(任务锁数(环境), 0);
});

test("03 Git 基线采集失败 → 拒绝派单", async () => {
  const 非git = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-nogit-")));
  const 环境 = 建环境({ worktree: 非git });
  写请求(环境.队列, "T3", "做点事");
  await 扫(环境);
  const 状态 = 读状态(环境.队列, "T3");
  assert.equal(状态.状态, "失败");
  assert.equal(状态.阶段, "已结束");
  assert.match(String(状态.说明), /工作区校验失败|不是 Git 工作区/);
  assert.equal(环境.计数.followup, 0);
  assert.equal(任务锁数(环境), 0);
});

test("04 期望分支错误 → 拒绝派单", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, expectedBranch: "不存在的分支" });
  写请求(环境.队列, "T4", "做点事");
  await 扫(环境);
  const 状态 = 读状态(环境.队列, "T4");
  assert.equal(状态.状态, "失败");
  assert.match(String(状态.说明), /分支不符/);
  assert.equal(环境.计数.followup, 0);
  assert.equal(任务锁数(环境), 0);
  const 基线 = 读JSON(join(环境.队列, "T4-基线.json"));
  assert.equal(基线.采集成功, true);
  assert.equal(基线.分支, 库.分支);
});

test("05 起始脏且 failOnDirtyBaseline=true → 拒绝派单", async () => {
  const 库 = 建仓库();
  写文件(库.目录, "dirty.txt", "未提交");
  const 环境 = 建环境({ worktree: 库.目录, failOnDirtyBaseline: true });
  写请求(环境.队列, "T5", "做点事");
  await 扫(环境);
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
  await 扫(环境);
  const 状态 = 读状态(环境.队列, "T5b");
  assert.equal(状态.状态, "执行中");
  assert.equal(环境.计数.followup, 1);
  const 基线 = 读JSON(join(环境.队列, "T5b-基线.json"));
  assert.equal(基线.起始脏, true);
});

test("06 两个实例指向同一工作区 → 不能并发", async () => {
  const 库 = 建仓库();
  const 共享协调 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-coord-")));
  const 甲 = 建环境({ worktree: 库.目录, sessionId: "s-甲", 协调目录: 共享协调 });
  const 乙 = 建环境({ worktree: 库.目录, sessionId: "s-乙", 协调目录: 共享协调 });
  写请求(甲.队列, "A1", "甲的任务");
  写请求(乙.队列, "B1", "乙的任务");

  await 扫(甲);
  await 扫(乙);

  assert.equal(读状态(甲.队列, "A1").状态, "执行中");
  assert.equal(甲.计数.followup, 1);
  assert.equal((读状态(乙.队列, "B1") || { 状态: "排队中" }).状态, "排队中");
  assert.equal(乙.计数.followup, 0);
});

test("07 两个实例指向同一会话 → 不能并发", async () => {
  const 库甲 = 建仓库();
  const 库乙 = 建仓库();
  const 共享协调 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-coord-")));
  const 甲 = 建环境({ worktree: 库甲.目录, sessionId: "同一会话", 协调目录: 共享协调 });
  const 乙 = 建环境({ worktree: 库乙.目录, sessionId: "同一会话", 协调目录: 共享协调 });
  写请求(甲.队列, "A2", "甲的任务");
  写请求(乙.队列, "B2", "乙的任务");

  await 扫(甲);
  await 扫(乙);

  assert.equal(甲.计数.followup, 1);
  assert.equal(乙.计数.followup, 0);
  assert.equal((读状态(乙.队列, "B2") || { 状态: "排队中" }).状态, "排队中");
});

test("08 两个独立工作树 + 两个会话 → 允许并行", async () => {
  const 库甲 = 建仓库();
  const 库乙 = 建仓库();
  const 共享协调 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-coord-")));
  const 甲 = 建环境({ worktree: 库甲.目录, sessionId: "s-甲2", 协调目录: 共享协调 });
  const 乙 = 建环境({ worktree: 库乙.目录, sessionId: "s-乙2", 协调目录: 共享协调 });
  写请求(甲.队列, "A3", "甲的任务");
  写请求(乙.队列, "B3", "乙的任务");

  await 扫(甲);
  await 扫(乙);

  assert.equal(甲.计数.followup, 1);
  assert.equal(乙.计数.followup, 1);
  assert.equal(读状态(甲.队列, "A3").状态, "执行中");
  assert.equal(读状态(乙.队列, "B3").状态, "执行中");
});

test("09 相同编号不同锁所有者不能互相释放", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  const 协调 = 环境.控制.协调;
  const 键 = "session:某会话";
  const 一 = 协调.尝试取锁(键, { 编号: "同样编号", 生命周期: 环境.控制.生命周期 });
  assert.equal(一.ok, true);
  assert.equal(协调.释放锁(键, "不是它的令牌", "同样编号"), false);
  assert.equal(协调.读锁(键).状态, "好");           // 还在
  assert.equal(协调.夺锁(键, "不是它的令牌"), false);
  assert.equal(协调.读锁(键).状态, "好");
  assert.equal(协调.释放锁(键, 一.令牌, "同样编号"), true);
  assert.equal(协调.读锁(键).状态, "不存在");
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数, 记临时目录 } from "./helpers.mjs";

function 锁列表(协调目录) {
  try {
    return readdirSync(join(协调目录, "locks")).map((n) =>
      JSON.parse(readFileSync(join(协调目录, "locks", n), "utf8")));
  } catch { return []; }
}

function 共享协调() { return 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-coord2-"))); }

/** 某会话名下的任务锁数（共享 coordDir 下要按归属分）。 */
function 会话锁数(协调目录, 会话) {
  return 锁列表(协调目录).filter((l) => l && l.会话 === 会话 && !String(l.键).startsWith("consumer:")).length;
}

// B. 不同队列、相同编号、不同会话和工作树 → 恢复甲不得影响乙的任何锁
test("B 不同队列相同编号：恢复甲的锁，不动乙的锁", async () => {
  const 库甲 = 建仓库();
  const 库乙 = 建仓库();
  const 协调 = 共享协调();
  const 甲 = 建环境({ worktree: 库甲.目录, sessionId: "s-甲", 协调目录: 协调 });
  const 乙 = 建环境({ worktree: 库乙.目录, sessionId: "s-乙", 协调目录: 协调 });

  写请求(甲.队列, "SAME", "甲的任务");
  await 扫(甲);
  写请求(乙.队列, "SAME", "乙的任务");
  await 扫(乙);
  assert.equal(甲.计数.followup, 1);
  assert.equal(乙.计数.followup, 1);
  assert.equal(会话锁数(协调, "s-甲"), 2);
  assert.equal(会话锁数(协调, "s-乙"), 2);

  甲.控制.模拟死亡();
  const 丙 = 建环境({ 队列: 甲.队列, 协调目录: 协调, sessionId: "s-甲", worktree: 库甲.目录 });
  assert.equal(丙.控制.是消费者, true);
  await 扫(丙);

  assert.equal(读状态(甲.队列, "SAME").阶段, "等待核查");
  assert.equal(会话锁数(协调, "s-乙"), 2);             // 乙的锁一个都不能少
  assert.equal(读状态(乙.队列, "SAME").状态, "执行中");  // 乙的任务不受影响
  assert.equal(会话锁数(协调, "s-甲"), 2);             // 甲的两把还在，等人来解

  // 人工解除甲 → 只放甲的锁
  const 状态 = 读状态(甲.队列, "SAME");
  const 令牌 = String(状态.锁令牌).split(",")[0];
  mkdirSync(丙.管理目录, { recursive: true });
  写文件(丙.管理目录, "SAME-解除阻塞.json", {
    编号: "SAME", 操作人: "运维", 依据: "已核实", 原锁令牌: 令牌,
    阻塞事件ID: 状态.阻塞事件ID,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
  await 扫(丙, 1, 100);
  assert.equal(读状态(甲.队列, "SAME").阶段, "已结束");
  assert.equal(读状态(甲.队列, "SAME").工作区可接单, true);
  assert.equal(会话锁数(协调, "s-甲"), 0);
  assert.equal(会话锁数(协调, "s-乙"), 2);             // 乙的两把锁仍在
  assert.equal(读状态(乙.队列, "SAME").状态, "执行中");
});

// C. 不同队列同时恢复时不得互相接管
test("C 不同队列（同 coordDir）同时恢复互不干扰", async () => {
  const 库1 = 建仓库(); const 库2 = 建仓库();
  const 协调 = 共享协调();
  const 甲1 = 建环境({ worktree: 库1.目录, sessionId: "s-1", 协调目录: 协调 });
  const 甲2 = 建环境({ worktree: 库2.目录, sessionId: "s-2", 协调目录: 协调 });
  写请求(甲1.队列, "Q1", "任务1"); await 扫(甲1);
  写请求(甲2.队列, "Q2", "任务2"); await 扫(甲2);
  甲1.控制.模拟死亡(); 甲2.控制.模拟死亡();

  const 乙1 = 建环境({ 队列: 甲1.队列, 协调目录: 协调, sessionId: "s-1", worktree: 库1.目录 });
  const 乙2 = 建环境({ 队列: 甲2.队列, 协调目录: 协调, sessionId: "s-2", worktree: 库2.目录 });
  assert.equal(乙1.控制.是消费者, true);
  assert.equal(乙2.控制.是消费者, true);

  await 扫(乙1); await 扫(乙2);
  assert.equal(读状态(甲1.队列, "Q1").阶段, "等待核查");
  assert.equal(读状态(甲2.队列, "Q2").阶段, "等待核查");
  assert.equal(会话锁数(协调, "s-1"), 2);
  assert.equal(会话锁数(协调, "s-2"), 2);
  // 两边都还在各自队列里能看到对方吗？不能
  assert.equal(读状态(甲1.队列, "Q2"), null);
});

// D. 锁的所属队列无法确认（老版本锁没有 队列 字段）→ 不得误删
test("D 队列身份不明的锁不得误删", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  const 协调 = 环境.控制.协调;
  const 老锁 = 协调.尝试取锁("session:老会话", { 编号: "OLD1", 生命周期: "旧生命周期", 会话: "老会话", 工作区: 库.目录 });
  assert.equal(老锁.ok, true);

  写请求(环境.队列, "OLD1", "老任务");
  写文件(环境.队列, "OLD1-状态.json", { 编号: "OLD1", 状态: "执行中", 阶段: "已投递" });

  await 扫(环境, 1, 60);
  assert.equal(协调.读锁("session:老会话").状态, "好");   // 没被当孤儿锁删掉
  assert.equal(读状态(环境.队列, "OLD1").阶段, "等待核查");  // 但任务被保守阻塞
});

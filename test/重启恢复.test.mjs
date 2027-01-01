import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 扫, 睡, 拨快时钟, 任务锁数 } from "./helpers.mjs";

function 人工解除(环境, 编号) {
  const 状态 = 读状态(环境.队列, 编号);
  const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
  mkdirSync(环境.管理目录, { recursive: true });
  写文件(环境.管理目录, 编号 + "-解除阻塞.json", {
    编号, 操作人: "运维甲", 依据: "已核实会话停止", 原锁令牌: 令牌,
    阻塞事件ID: 状态.阻塞事件ID,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
}
function 重启(甲, 库) {
  return 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录 });
}

test("R1 超时阻塞后重启 → 上下文恢复、人工解除、下一单放行", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录, taskTimeoutMs: 5000, convergeWaitMs: 20,
    whenIdle: () => new Promise(() => {}) });
  写请求(甲.队列, "R1", "做点事"); await 扫(甲);
  const 消息ID = 读状态(甲.队列, "R1").消息ID;
  甲.发射("turn/start", { turn: 1 });
  甲.发射("user/message", { id: 消息ID });
  await 睡(10);
  await 拨快时钟(6000, async () => { await 扫(甲, 1, 120); });
  assert.equal(读状态(甲.队列, "R1").阶段, "等待核查");

  甲.控制.模拟死亡();
  const 乙 = 重启(甲, 库);
  await 扫(乙);
  assert.equal(读状态(甲.队列, "R1").阶段, "等待核查");
  assert.equal(任务锁数(乙), 2);
  assert.ok(乙.控制.取当前());                    // 恢复上下文在

  人工解除(乙, "R1");
  await 扫(乙, 1, 120);
  const 状态 = 读状态(甲.队列, "R1");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.状态, "超时");                // 原结论保留
  assert.equal(状态.工作区可接单, true);
  assert.equal(任务锁数(乙), 0);

  写请求(甲.队列, "R1b", "下一单");
  await 扫(乙);
  assert.equal(乙.计数.followup, 1);              // 阻塞解除后下一单可以派
});

test("R2 中断阻塞后重启 → 人工解除 → 已中断收尾", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录, convergeWaitMs: 20,
    whenIdle: () => new Promise(() => {}) });
  写请求(甲.队列, "R2", "做点事"); await 扫(甲);
  const 消息ID = 读状态(甲.队列, "R2").消息ID;
  甲.发射("turn/start", { turn: 1 });
  甲.发射("user/message", { id: 消息ID });
  写文件(甲.队列, "R2-中断.json", { 编号: "R2", 原因: "停" });
  await 扫(甲, 1, 80);
  assert.equal(读状态(甲.队列, "R2").阶段, "等待核查");

  甲.控制.模拟死亡();
  const 乙 = 重启(甲, 库);
  await 扫(乙);
  assert.equal(读状态(甲.队列, "R2").阶段, "等待核查");

  人工解除(乙, "R2");
  await 扫(乙, 1, 120);
  assert.equal(读状态(甲.队列, "R2").状态, "已中断");
  assert.equal(读状态(甲.队列, "R2").阶段, "已结束");
  assert.equal(任务锁数(乙), 0);
});

test("R3 证据写入失败阻塞后重启 → 修复后人工解除收尾", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录 });
  写请求(甲.队列, "R3", "做点事"); await 扫(甲);
  const 消息ID = 读状态(甲.队列, "R3").消息ID;
  甲.发射("turn/start", { turn: 1 });
  甲.发射("user/message", { id: 消息ID });
  mkdirSync(join(甲.队列, "R3-证据.json"));      // 写证据失败
  甲.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  甲.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(120);
  assert.equal(读状态(甲.队列, "R3").阶段, "等待核查");
  assert.equal(读状态(甲.队列, "R3").状态, "执行中");
  assert.equal(读状态(甲.队列, "R3").拟定终态, "已完成");

  甲.控制.模拟死亡();
  const 乙 = 重启(甲, 库);
  await 扫(乙);
  assert.equal(读状态(甲.队列, "R3").阶段, "等待核查");
  assert.ok(乙.控制.取当前());                    // 已完成但阻塞的任务也要恢复

  rmSync(join(甲.队列, "R3-证据.json"), { recursive: true, force: true });
  人工解除(乙, "R3");
  await 扫(乙, 1, 150);
  assert.equal(读状态(甲.队列, "R3").阶段, "已结束");
  assert.equal(读状态(甲.队列, "R3").状态, "已完成");
  assert.equal(读状态(甲.队列, "R3").工作区可接单, true);
  assert.equal(任务锁数(乙), 0);
});

test("R4 终态写入失败后重启 → 人工解除 → 收尾成功", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录,
    故障注入: (e) => e.操作 === "写状态" && e.阶段 === "已结束" });
  写请求(甲.队列, "R4", "做点事"); await 扫(甲);
  const 消息ID = 读状态(甲.队列, "R4").消息ID;
  甲.发射("turn/start", { turn: 1 });
  甲.发射("user/message", { id: 消息ID });
  甲.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  甲.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(120);
  assert.equal(读状态(甲.队列, "R4").阶段, "结单中");

  甲.控制.模拟死亡();
  const 乙 = 重启(甲, 库);
  await 扫(乙);
  assert.equal(读状态(甲.队列, "R4").阶段, "结单中");   // 阶段单调：不倒退成等待核查
  assert.equal(读状态(甲.队列, "R4").工作区可接单, false);
  assert.ok(乙.控制.取当前());

  人工解除(乙, "R4");
  await 扫(乙, 1, 150);
  assert.equal(读状态(甲.队列, "R4").状态, "已完成");
  assert.equal(读状态(甲.队列, "R4").阶段, "已结束");
  assert.equal(读状态(甲.队列, "R4").工作区可接单, true);
});

test("R5 请求文件丢失但还有状态/恢复记录 → 不能无视遗留占用", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录 });
  写请求(甲.队列, "R5", "做点事"); await 扫(甲);
  assert.equal(读状态(甲.队列, "R5").状态, "执行中");
  rmSync(join(甲.队列, "R5-请求.json"));        // 请求文件丢了

  甲.控制.模拟死亡();
  const 乙 = 重启(甲, 库);
  await 扫(乙);
  assert.equal(读状态(甲.队列, "R5").阶段, "等待核查");
  assert.equal(任务锁数(乙), 2);
  assert.ok(乙.控制.取当前());

  人工解除(乙, "R5");
  await 扫(乙, 1, 120);
  assert.equal(读状态(甲.队列, "R5").阶段, "已结束");
  assert.equal(任务锁数(乙), 0);
});

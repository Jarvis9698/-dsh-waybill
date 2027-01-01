import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 文件存在, 扫, 睡, 任务锁数, 记临时目录, 人工解除决定文件名, 拒绝归档文件名 } from "./helpers.mjs";

async function 派单并完成一轮(环境, 编号) {
  写请求(环境.队列, 编号, "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(120);
}
function 写解除(环境, 编号) {
  const 状态 = 读状态(环境.队列, 编号);
  const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
  mkdirSync(环境.管理目录, { recursive: true });
  写文件(环境.管理目录, 编号 + "-解除阻塞.json", {
    编号, 操作人: "运维甲", 依据: "已核实会话停止", 原锁令牌: 令牌,
    阻塞事件ID: 状态.阻塞事件ID,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
}
function 发布失败开关(开关) {
  return (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束";
}

test("J1 人工解除后发布又失败 → 决定已持久化，恢复写盘后自动重试收尾", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 甲 = 建环境({ worktree: 库.目录, 故障注入: 发布失败开关(开关) });
  await 派单并完成一轮(甲, "J1");
  assert.equal(读状态(甲.队列, "J1").阶段, "结单中");

  甲.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录, 故障注入: 发布失败开关(开关) });
  await 扫(乙);
  assert.ok(乙.控制.取当前());

  写解除(乙, "J1");
  await 扫(乙, 1, 100);                              // 收尾第一次尝试 → 发布又失败
  assert.equal(文件存在(乙.管理目录, "J1-解除阻塞.json"), false);   // 指令已消费
  assert.ok(文件存在(乙.队列, "J1-人工恢复记录.json"));              // 决定已持久化
  assert.equal(读状态(甲.队列, "J1").阶段, "结单中");                // 还没发布
  assert.equal(任务锁数(乙), 2);                                     // 互斥还在

  开关.开 = false;
  await 扫(乙, 4, 60);                               // 不用再交一次人工解除
  assert.equal(读状态(甲.队列, "J1").阶段, "已结束");
  assert.equal(读状态(甲.队列, "J1").工作区可接单, true);
  assert.equal(读状态(甲.队列, "J1").状态, "已完成");
  assert.equal(任务锁数(乙), 0);
});

test("J2 人工解除决定持久化后重启 → 自动沿用，不用重复提交", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 甲 = 建环境({ worktree: 库.目录, 故障注入: 发布失败开关(开关) });
  await 派单并完成一轮(甲, "J2");

  写解除(甲, "J2");
  await 扫(甲, 1, 100);                              // 人工解除被接受；发布失败
  assert.equal(文件存在(甲.管理目录, "J2-解除阻塞.json"), false);
  assert.ok(文件存在(甲.队列, "J2-人工恢复记录.json"));
  assert.equal(读状态(甲.队列, "J2").阶段, "结单中");

  甲.控制.模拟死亡();
  开关.开 = false;
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录 });
  await 扫(乙, 2, 80);                               // 重启后自动沿用已确认的解除决定
  assert.equal(读状态(甲.队列, "J2").阶段, "已结束");
  assert.equal(读状态(甲.队列, "J2").工作区可接单, true);
  assert.equal(任务锁数(乙), 0);
});

test("J3 人工恢复记录写盘失败 → 解除指令保留，下次扫描重试成功", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 甲 = 建环境({ worktree: 库.目录, 故障注入: 发布失败开关(开关) });
  await 派单并完成一轮(甲, "J3");
  assert.equal(读状态(甲.队列, "J3").阶段, "结单中");

  mkdirSync(join(甲.管理目录, 人工解除决定文件名(甲.队列, "J3")), { recursive: true });   // 让决定写盘失败
  写解除(甲, "J3");
  await 扫(甲, 1, 400);

  assert.equal(文件存在(甲.管理目录, "J3-解除阻塞.json"), true);   // 指令没丢
  assert.equal(读状态(甲.队列, "J3").阶段, "结单中");
  assert.equal(读状态(甲.队列, "J3").工作区可接单, false);

  rmSync(join(甲.管理目录, 人工解除决定文件名(甲.队列, "J3")), { recursive: true, force: true });
  开关.开 = false;
  await 扫(甲, 2, 80);
  assert.equal(读状态(甲.队列, "J3").阶段, "已结束");
  assert.equal(读状态(甲.队列, "J3").工作区可接单, true);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数, 事件 } from "./helpers.mjs";

async function 派单并领取(环境, 编号) {
  写请求(环境.队列, 编号, "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  await 睡(10);
  return 消息ID;
}
function 完成一轮(环境) {
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
}
function 编号锁数(环境, 编号) {
  return (环境.控制.协调.列锁() || []).filter((l) => l && l.编号 === 编号 && !String(l.键).startsWith("consumer:")).length;
}
function 人工解除(环境, 编号) {
  const 状态 = 读状态(环境.队列, 编号);
  const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
  mkdirSync(环境.管理目录, { recursive: true });
  写文件(环境.管理目录, 编号 + "-解除阻塞.json", {
    编号, 操作人: "运维甲", 依据: "已核实会话停止",
    原锁令牌: 令牌,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
}

test("F1 终态写盘失败 → 锁不放、不放行下一单；恢复后重试成功且不重采证据", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: false };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" && e.可接单 !== true });
  await 派单并领取(环境, "F1");

  开关.开 = true;
  完成一轮(环境);
  await 睡(120);

  let 状态 = 读状态(环境.队列, "F1");
  assert.equal(状态.阶段, "采集证据");
  assert.equal(状态.状态, "执行中");            // 未结单前对外还是执行中
  assert.equal(状态.拟定终态, "已完成");
  assert.equal(状态.工作区可接单, false);
  assert.equal(任务锁数(环境), 2);             // 锁还握着 → 别的进程进不来
  assert.ok(环境.控制.取当前());
  const 证据1 = 读JSON(join(环境.队列, "F1-证据.json"));

  写请求(环境.队列, "F1b", "下一单");
  await 扫(环境);
  assert.equal(环境.计数.followup, 1);          // 下一单没被派出去

  开关.开 = false;
  await 扫(环境, 1, 60);
  状态 = 读状态(环境.队列, "F1");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  assert.equal(状态.状态, "已完成");
  assert.equal(编号锁数(环境, "F1"), 0);        // F1 的锁这次真的清掉了
  assert.deepEqual(读JSON(join(环境.队列, "F1-证据.json")), 证据1);   // 没重采覆盖
  await 扫(环境, 1, 60);
  assert.equal(环境.计数.followup, 2);          // 现在才派下一单
});

test("F2 只有工作树锁清理失败 → 残留保护锁挡住别人；重试后可清掉", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "释放锁" && String(e.键).startsWith("worktree:") });
  await 派单并领取(环境, "F2");
  完成一轮(环境);
  await 睡(120);

  const 状态 = 读状态(环境.队列, "F2");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  assert.equal(任务锁数(环境), 1);
  const 当前 = 环境.控制.取当前();
  assert.ok(当前, "上下文要留着继续重试");
  assert.equal(当前.锁们.length, 1);
  assert.ok(String(当前.锁们[0].键).startsWith("worktree:"));

  写请求(环境.队列, "F2b", "下一单");
  await 扫(环境);
  assert.equal(环境.计数.followup, 1);           // 清理没完 → 本实例不派下一单

  开关.开 = false;
  await 扫(环境, 1, 60);
  assert.equal(编号锁数(环境, "F2"), 0);        // 残留的工作树保护锁被清掉
  assert.equal(环境.计数.followup, 2);          // 清理完，F2b 正常派出
});

test("F3 只有会话锁清理失败 → 只剩会话锁；重试后可清掉", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "释放锁" && String(e.键).startsWith("session:") });
  await 派单并领取(环境, "F3");
  完成一轮(环境);
  await 睡(120);

  assert.equal(任务锁数(环境), 1);
  assert.ok(String(环境.控制.取当前().锁们[0].键).startsWith("session:"));

  开关.开 = false;
  await 扫(环境, 2, 60);
  assert.equal(编号锁数(环境, "F3"), 0);
});

test("F4 两把锁清理都失败 → 两把都保留，不得丢失", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "释放锁" });
  await 派单并领取(环境, "F4");
  完成一轮(环境);
  await 睡(120);

  assert.equal(任务锁数(环境), 2);
  assert.equal(环境.控制.取当前().锁们.length, 2);

  开关.开 = false;
  await 扫(环境, 2, 60);
  assert.equal(编号锁数(环境, "F4"), 0);
});

test("F5 终态已写、对外放行前崩溃 → 重启后人工解除收尾（证据不重采）", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 甲 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" && e.可接单 === true });
  await 派单并领取(甲, "F5");
  完成一轮(甲);
  await 睡(120);

  let 状态 = 读状态(甲.队列, "F5");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, false);       // 还没对外放行
  assert.equal(状态.状态, "已完成");
  assert.equal(任务锁数(甲), 2);                // 锁还在（保护态）
  const 证据 = 读JSON(join(甲.队列, "F5-证据.json"));

  甲.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录 });
  await 扫(乙);
  assert.equal(读状态(甲.队列, "F5").工作区可接单, false);
  assert.ok(乙.控制.取当前());

  人工解除(乙, "F5");
  await 扫(乙, 1, 150);
  状态 = 读状态(甲.队列, "F5");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  assert.equal(任务锁数(乙), 0);
  assert.deepEqual(读JSON(join(甲.队列, "F5-证据.json")), 证据);
});

test("F6 放锁清理失败后崩溃 → 重启自动清掉残留锁（任务已完成）", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录,
    故障注入: (e) => e.操作 === "释放锁" && String(e.键).startsWith("worktree:") });
  await 派单并领取(甲, "F6");
  完成一轮(甲);
  await 睡(120);

  assert.equal(任务锁数(甲), 1);                  // 工作树锁残留
  assert.equal(读状态(甲.队列, "F6").工作区可接单, true);

  甲.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录 });
  await 扫(乙);
  assert.equal(任务锁数(乙), 0);                  // 重启后自动清理
  assert.equal(读状态(甲.队列, "F6").阶段, "已结束");

  写请求(甲.队列, "F6b", "下一单");
  await 扫(乙);
  assert.equal(乙.计数.followup, 1);              // 现在能正常接单
});

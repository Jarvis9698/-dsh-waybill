import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 扫, 睡, 记临时目录, 任务锁数 } from "./helpers.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 工人 = join(此处, "双进程工人.mjs");

function 起工人(参数) {
  const 子 = spawn(process.execPath, [工人, JSON.stringify(参数)], {
    cwd: join(此处, ".."), stdio: ["ignore", "pipe", "pipe"],
  });
  let 输出 = "";
  子.stdout.on("data", (d) => { 输出 += String(d); });
  子.stderr.on("data", () => {});
  return { 子, 取输出: () => 输出 };
}
async function 等就绪(工, 超时 = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < 超时) {
    const m = 工.取输出().match(/\{"ready":true[^\n]*\}/);
    if (m) return JSON.parse(m[0]);
    await 睡(50);
  }
  throw new Error("工人没就绪: " + 工.取输出());
}
async function 等退出(工, 超时 = 5000) {
  if (工.子.exitCode !== null) return;
  await Promise.race([new Promise((r) => 工.子.once("exit", r)), 睡(超时)]);
}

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

test("G1 终态写盘失败 + 另一进程（不同队列/会话，共享工作树）不能接班", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-close-")));
  const 库 = 建仓库();
  const 协调 = join(根, "coord");
  const qa = join(根, "qa"); mkdirSync(qa);

  const 甲 = 建环境({ 队列: qa, 协调目录: 协调, sessionId: "s-a", worktree: 库.目录,
    故障注入: (e) => e.操作 === "写状态" && e.阶段 === "已结束" && e.可接单 !== true });
  await 派单并完成一轮(甲, "A1");

  assert.equal(读状态(qa, "A1").阶段, "采集证据");
  assert.equal(任务锁数(甲), 2);                 // 锁还在

  const 乙 = 起工人({ 队列: join(根, "qb"), 协调目录: 协调, sessionId: "s-b",
    worktree: 库.目录, 临时根: 根, 编号: "B1", 内容: "抢同一个工作树" });
  const 绪 = await 等就绪(乙);
  assert.equal(绪.是消费者, true);
  assert.equal(绪.followup, 0);                  // 被子进程自己的锁检查挡住，没投递

  乙.子.kill(); await 等退出(乙);
});

test("G2 终态写盘失败 + 另一进程（同会话，不同工作树）不能接班", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-close-")));
  const 库 = 建仓库();
  const 库2 = 建仓库();
  const 协调 = join(根, "coord");
  const qa = join(根, "qa"); mkdirSync(qa);

  const 甲 = 建环境({ 队列: qa, 协调目录: 协调, sessionId: "s-a", worktree: 库.目录,
    故障注入: (e) => e.操作 === "写状态" && e.阶段 === "已结束" && e.可接单 !== true });
  await 派单并完成一轮(甲, "A2");
  assert.equal(任务锁数(甲), 2);

  const 乙 = 起工人({ 队列: join(根, "qb"), 协调目录: 协调, sessionId: "s-a",
    worktree: 库2.目录, 临时根: 根, 编号: "B2", 内容: "抢同一个会话" });
  const 绪 = await 等就绪(乙);
  assert.equal(绪.followup, 0);
  乙.子.kill(); await 等退出(乙);
});

test("G3 部分锁清理失败后，另一进程仍被残留保护锁挡住；清理完才能接单", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-close-")));
  const 库 = 建仓库();
  const 协调 = join(根, "coord");
  const qa = join(根, "qa"); mkdirSync(qa);
  const 开关 = { 开: true };

  const 甲 = 建环境({ 队列: qa, 协调目录: 协调, sessionId: "s-a", worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "释放锁" && String(e.键).startsWith("worktree:") });
  await 派单并完成一轮(甲, "A3");
  assert.equal(任务锁数(甲), 1);                 // 工作树保护锁残留

  const 乙1 = 起工人({ 队列: join(根, "qb1"), 协调目录: 协调, sessionId: "s-b",
    worktree: 库.目录, 临时根: 根, 编号: "B3", 内容: "抢工作树" });
  const 绪1 = await 等就绪(乙1);
  assert.equal(绪1.followup, 0);
  乙1.子.kill(); await 等退出(乙1);

  开关.开 = false;
  await 扫(甲, 2, 60);                           // 清理残留锁
  assert.equal(任务锁数(甲), 0);

  const 乙2 = 起工人({ 队列: join(根, "qb2"), 协调目录: 协调, sessionId: "s-b",
    worktree: 库.目录, 临时根: 根, 编号: "B4", 内容: "现在可以了" });
  const 绪2 = await 等就绪(乙2);
  assert.equal(绪2.followup, 1);                 // 清理后别的进程可以正常接单
  乙2.子.kill(); await 等退出(乙2);
});

test("G4 放行前崩溃 → 人工解除后，另一进程才能接单", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-close-")));
  const 库 = 建仓库();
  const 协调 = join(根, "coord");
  const qa = join(根, "qa"); mkdirSync(qa);

  const 甲 = 建环境({ 队列: qa, 协调目录: 协调, sessionId: "s-a", worktree: 库.目录,
    故障注入: (e) => e.操作 === "写状态" && e.阶段 === "已结束" && e.可接单 === true });
  await 派单并完成一轮(甲, "A4");
  assert.equal(读状态(qa, "A4").工作区可接单, false);
  assert.equal(任务锁数(甲), 2);
  甲.控制.模拟死亡();

  const 乙 = 建环境({ 队列: qa, 协调目录: 协调, 管理目录: 甲.管理目录, sessionId: "s-a", worktree: 库.目录 });
  await 扫(乙);
  assert.ok(乙.控制.取当前());

  // 人工解除前，别的进程进不来
  const 丙1 = 起工人({ 队列: join(根, "qb1"), 协调目录: 协调, sessionId: "s-b",
    worktree: 库.目录, 临时根: 根, 编号: "B5", 内容: "抢工作树" });
  assert.equal((await 等就绪(丙1)).followup, 0);
  丙1.子.kill(); await 等退出(丙1);

  // 人工解除 → 收尾 → 锁清掉 → 别的进程可以接单
  const 状态 = 读状态(qa, "A4");
  const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
  mkdirSync(乙.管理目录, { recursive: true });
  写文件(乙.管理目录, "A4-解除阻塞.json", {
    编号: "A4", 操作人: "运维甲", 依据: "已核实", 原锁令牌: 令牌,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
  await 扫(乙, 1, 150);
  assert.equal(读状态(qa, "A4").工作区可接单, true);
  assert.equal(任务锁数(乙), 0);

  const 丙2 = 起工人({ 队列: join(根, "qb2"), 协调目录: 协调, sessionId: "s-b",
    worktree: 库.目录, 临时根: 根, 编号: "B6", 内容: "恢复后接单" });
  assert.equal((await 等就绪(丙2)).followup, 1);
  丙2.子.kill(); await 等退出(丙2);
});

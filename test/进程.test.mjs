import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { 建仓库, 读状态, 睡, 记临时目录 } from "./helpers.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 工人 = join(此处, "双进程工人.mjs");

function 起工人(参数) {
  const 子 = spawn(process.execPath, [工人, JSON.stringify(参数)], {
    cwd: join(此处, ".."), stdio: ["ignore", "pipe", "pipe"],
  });
  let 输出 = "";
  子.stdout.on("data", (d) => { 输出 += String(d); });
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
  await Promise.race([
    new Promise((r) => 工.子.once("exit", r)),
    睡(超时),
  ]);
}

test("双进程 1：活跃 Host 不能被另一个 Host 接管（同队列同工作区）", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-2p-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录: join(根, "admin"),
    sessionId: "s-2p", worktree: 库.目录 };

  const 甲 = 起工人({ ...公共, 临时根: 根, 编号: "W1", 内容: "工人1的任务" });
  const 甲绪 = await 等就绪(甲);
  assert.equal(甲绪.是消费者, true);
  await 睡(150);
  assert.equal(读状态(队列, "W1").状态, "执行中");

  const 乙 = 起工人({ ...公共, 临时根: 根, 编号: "W2", 内容: "工人2的任务" });
  const 乙绪 = await 等就绪(乙);
  assert.equal(乙绪.是消费者, false);        // 甲还活着 → 乙被动，不得接管
  await 睡(250);

  const 状态1 = 读状态(队列, "W1");
  assert.equal(状态1.状态, "执行中");        // 没被误标「已中断」
  assert.equal(状态1.阶段, "已投递");
  assert.equal(读状态(队列, "W2"), null);   // 乙没派单

  甲.子.kill(); 乙.子.kill();
  await 等退出(甲); await 等退出(乙);
});

test("双进程 2：原 Host 确实停止后，新 Host 才能接管并进入等待核查", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-2p-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录: join(根, "admin"),
    sessionId: "s-2p-b", worktree: 库.目录 };

  const 甲 = 起工人({ ...公共, 临时根: 根, 编号: "W3", 内容: "工人1的任务" });
  const 甲绪 = await 等就绪(甲);
  assert.equal(甲绪.是消费者, true);
  await 睡(150);
  assert.equal(读状态(队列, "W3").状态, "执行中");

  甲.子.kill();
  await 等退出(甲);

  const 丙 = 起工人({ ...公共, 临时根: 根, 编号: "W4", 内容: "新 Host 的任务" });
  const 丙绪 = await 等就绪(丙);
  assert.equal(丙绪.是消费者, true);         // 甲已死 → 接管
  await 睡(300);

  const 状态 = 读状态(队列, "W3");
  assert.equal(状态.阶段, "等待核查");       // 遗留任务 → 等人工核查
  assert.equal(状态.工作区可接单, false);
  assert.equal(读状态(队列, "W4"), null);   // 阻塞期间新任务不得投递

  丙.子.kill();
  await 等退出(丙);
});

function 锁列表(协调目录) {
  try {
    return readdirSync(join(协调目录, "locks")).map((n) =>
      JSON.parse(readFileSync(join(协调目录, "locks", n), "utf8")));
  } catch { return []; }
}

test("双进程 3（跨队列）：甲死了待恢复，乙队列不得删甲的锁、也不得开工", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-2p-")));
  const qa = join(根, "qa"); mkdirSync(qa);
  const qb = join(根, "qb"); mkdirSync(qb);
  const 协调 = join(根, "coord");
  const 库 = 建仓库();
  const 公共 = { 协调目录: 协调, worktree: 库.目录 };

  const 甲 = 起工人({ ...公共, 临时根: 根, 队列: qa, sessionId: "s-a", 编号: "A1", 内容: "甲任务" });
  const 甲绪 = await 等就绪(甲);
  assert.equal(甲绪.是消费者, true);
  await 睡(150);
  assert.equal(读状态(qa, "A1").状态, "执行中");

  甲.子.kill(); await 等退出(甲);                 // 甲进程死掉，任务没做完

  const 乙 = 起工人({ ...公共, 临时根: 根, 队列: qb, sessionId: "s-b", 编号: "B1", 内容: "乙任务" });
  const 乙绪 = await 等就绪(乙);
  assert.equal(乙绪.是消费者, true);
  await 睡(250);

  assert.equal(读状态(qa, "A1").状态, "执行中");   // 没被乙「恢复」成已中断
  assert.equal(读状态(qa, "A1").阶段, "已投递");
  assert.equal((读状态(qb, "B1") || {}).状态, "排队中");   // 乙没派出去（工作树锁还在甲手里）

  const 甲锁 = 锁列表(协调).filter((l) => l && l.编号 === "A1");
  assert.equal(甲锁.length, 2);                    // 甲的两把锁都在
  assert.ok(甲锁.some((l) => String(l.队列).includes("qa")));   // 锁带着队列身份

  乙.子.kill(); await 等退出(乙);
});

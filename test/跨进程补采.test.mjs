import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { 建仓库, 读状态, 读JSON, 记临时目录, 睡, 人工解除决定文件名 } from "./helpers.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 工人 = join(此处, "跨进程补采工人.mjs");
const 仓库根 = join(此处, "..");

function 起工人(参数) {
  const 子 = spawn(process.execPath, [工人, JSON.stringify(参数)], {
    cwd: 仓库根, stdio: ["ignore", "pipe", "pipe"],
  });
  let 出 = ""; let 错 = "";
  子.stdout.on("data", (d) => { 出 += String(d); });
  子.stderr.on("data", (d) => { 错 += String(d); });
  return { 子, 输出: () => 出, 错: () => 错 };
}
function 解析行们(出) {
  return String(出).trim().split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
async function 跑完(工, 超时 = 30000) {
  const t0 = Date.now();
  while (工.子.exitCode === null && Date.now() - t0 < 超时) await 睡(50);
  const 行们 = 解析行们(工.输出());
  if (工.子.exitCode !== 0) throw new Error("工人退出码 " + 工.子.exitCode + "：\n" + 工.错().slice(0, 600) + "\n" + 工.输出().slice(0, 400));
  return 行们[行们.length - 1];
}

test("跨进程 1：子进程造出第 2 代现场后退出，另一个独立 Node 进程接管后旧授权不得再次补采", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-xp-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录: join(根, "admin"),
    sessionId: "s-跨进程", worktree: 库.目录, 编号: "X1" };

  // 进程 1：造现场（首次采集 → 受损 → 确认补采 → 第 2 代落盘、进度写失败、发布失败）
  const 一 = await 跑完(起工人({ ...公共, 模式: "造现场" }));
  assert.equal(一.状态代次, 1);
  assert.equal(一.证据代次, 2);
  assert.equal(一.补采已占用, true);
  assert.equal(一.followup, 1);
  const 二代摘要 = 一.证据摘要;

  // 进程 2：接管同一批目录（工作树追加 LATER + 损坏交付证据）
  const 二 = await 跑完(起工人({ ...公共, 模式: "接管验证" }));
  assert.notEqual(二.pid, 一.pid);
  assert.notEqual(二.pid, process.pid);
  assert.equal(二.工作区可接单, false);
  assert.equal(二.需要人工核查, true);
  assert.equal(二.锁数, 2);
  assert.equal(二.证据摘要, 二代摘要);
  assert.equal(二.证据代次, 2);
  assert.equal(二.采集代次, 1);
  assert.equal(二.B状态, "排队中");
  assert.equal(二.followup, 0);
  assert.equal(二.决定占用, true);

  // 进程 3：新授权接管（等它进入等待核查后，父进程再写新的合法人工确认）
  const 三 = 起工人({ ...公共, 模式: "新授权接管" });
  let 绪 = null;
  for (let i = 0; i < 200 && !绪; i++) {
    await 睡(50);
    绪 = 解析行们(三.输出()).find((x) => x.ready === true);
  }
  assert.ok(绪, "第三个进程没就绪：" + 三.输出().slice(0, 300));
  assert.notEqual(绪.pid, 二.pid);
  assert.notEqual(绪.pid, 一.pid);
  assert.notEqual(绪.pid, process.pid);

  const 状态 = 读状态(队列, "X1");
  const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
  writeFileSync(join(公共.管理目录, "X1-解除阻塞.json"), JSON.stringify({
    编号: "X1", 操作人: "运维乙", 依据: "重新核实后确认补采", 原锁令牌: 令牌,
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: true,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  }), "utf8");

  const 末 = await 跑完(三);
  assert.equal(末.阶段, "已结束");
  assert.equal(末.状态代次, 3);
  assert.equal(末.证据代次, 3);
  assert.equal(末.凭证代次, 3);
  assert.equal(末.补采原代次, 2);
  assert.equal(末.补采原摘要, 二代摘要);
  assert.notEqual(末.证据摘要, 二代摘要);
  assert.equal(末.followup, 1);                 // 收尾后放行 B（只投一次）
  assert.equal(末.B状态, "执行中");
  assert.equal(读JSON(join(公共.管理目录, 人工解除决定文件名(队列, "X1"))), null);   // 收尾后决定已清理
});

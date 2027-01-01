import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { 建仓库, 读状态, 读JSON, 记临时目录, 写请求, 人工解除决定文件名, 采集账本文件名 } from "./helpers.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 工人 = join(此处, "跨进程账本工人.mjs");
const 仓库根 = join(此处, "..");

function 起工人(参数) {
  const 子 = spawn(process.execPath, [工人, JSON.stringify(参数)], { cwd: 仓库根, stdio: ["ignore", "pipe", "pipe"] });
  let 出 = ""; let 错 = "";
  子.stdout.on("data", (d) => { 出 += String(d); });
  子.stderr.on("data", (d) => { 错 += String(d); });
  return { 子, 输出: () => 出, 错: () => 错 };
}
async function 跑完(工, 超时 = 30000) {
  const t0 = Date.now();
  while (工.子.exitCode === null && Date.now() - t0 < 超时) await new Promise((r) => setTimeout(r, 50));
  const 行们 = String(工.输出()).trim().split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (工.子.exitCode !== 0) throw new Error("工人退出码 " + 工.子.exitCode + "：\n" + 工.错().slice(0, 600) + "\n" + 工.输出().slice(0, 400));
  return 行们[行们.length - 1];
}
function 写人工解除(队列, 管理目录, 编号, 确认补采 = true) {
  const 状态 = 读状态(队列, 编号);
  const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
  mkdirSync(管理目录, { recursive: true });
  writeFileSync(join(管理目录, 编号 + "-解除阻塞.json"), JSON.stringify({
    编号, 操作人: "运维乙", 依据: "重新核实后确认", 原锁令牌: 令牌,
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: 确认补采,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  }), "utf8");
}

test("跨进程 2：首次进度失败后由另一进程接管 —— 三件套删光也不能当首次重采", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-xp2-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-xp2", worktree: 库.目录, 编号: "X2" };

  const 一 = await 跑完(起工人({ ...公共, 模式: "首采进度失败" }));
  assert.equal(一.状态代次, null);
  assert.equal(一.采集进度, null);
  assert.equal(一.证据代次, 1);
  const 首摘要 = 读JSON(join(管理目录, 采集账本文件名(队列, "X2", 读状态(队列, "X2").执行ID))).最近摘要;

  rmSync(join(队列, "X2-diff.txt"));
  rmSync(join(队列, "X2-证据.json"));
  rmSync(join(队列, "X2-证据凭证.json"));
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  写请求(队列, "X2-B", "下一个");

  const 二 = await 跑完(起工人({ ...公共, 模式: "扫描", 轮数: 3 }));
  assert.notEqual(二.pid, 一.pid);
  assert.notEqual(二.pid, process.pid);
  assert.equal(二.工作区可接单, false);
  assert.equal(二.需要人工核查, true);
  assert.equal(二.锁数, 2);
  assert.equal(二.证据代次, null);              // 没有未授权重采
  assert.equal(二.B状态, "排队中");
  assert.equal(二.followup, 0);

  // 新授权要在新进程恢复完之后再写（每次恢复会发新的阻塞事件ID）
  const 三工 = 起工人({ ...公共, 模式: "等待授权扫描" });
  let 绪 = null;
  for (let i = 0; i < 200 && !绪; i++) {
    await new Promise((r) => setTimeout(r, 50));
    绪 = String(三工.输出()).split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean).find((x) => x.ready === true);
  }
  assert.ok(绪, "第三个进程没就绪：" + String(三工.输出()).slice(0, 300));
  assert.notEqual(绪.pid, 二.pid);
  写人工解除(队列, 管理目录, "X2", true);
  const 三 = await 跑完(三工);
  assert.notEqual(三.pid, 二.pid);
  assert.equal(三.阶段, "已结束");
  assert.equal(三.采集代次, 2);
  assert.equal(三.证据代次, 2);
  assert.equal(三.followup, 1);
  assert.equal(三.B状态, "执行中");
  const 证据2 = 读JSON(join(队列, "X2-证据.json"));
  assert.equal(证据2.补采, true);
  assert.equal(证据2.补采原代次, 1);
  assert.equal(证据2.补采原摘要, 首摘要);
  assert.equal(证据2.补采, true);
});

test("跨进程 3：消费标记被删但占用记录还在 → 换进程恢复也不得再采", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-xp3-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-xp3", worktree: 库.目录, 编号: "X3" };

  const 一 = await 跑完(起工人({ ...公共, 模式: "gen2进度失败" }));
  assert.equal(一.状态代次, 1);
  assert.equal(一.证据代次, 2);
  const 决径 = join(管理目录, 人工解除决定文件名(队列, "X3"));
  const 决 = 读JSON(决径);
  assert.equal(决.补采已占用, true);
  delete 决.补采已占用;
  writeFileSync(决径, JSON.stringify(决), "utf8");                        // 只删布尔标记，占用记录还在

  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  writeFileSync(join(队列, "X3-diff.txt"), "改坏", "utf8");

  const 二 = await 跑完(起工人({ ...公共, 模式: "扫描", 轮数: 3 }));
  assert.notEqual(二.pid, 一.pid);
  assert.equal(二.工作区可接单, false);
  assert.equal(二.需要人工核查, true);
  assert.equal(二.锁数, 2);
  assert.equal(二.证据代次, 2);                 // 没生成第 3 代
  assert.equal(二.followup, 0);
});

test("跨进程 4：连续两代进度写盘失败 → 新进程接管后自动同步到第 3 代并完成", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-xp4-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-xp4", worktree: 库.目录, 编号: "X4" };

  const 一 = await 跑完(起工人({ ...公共, 模式: "两代进度失败" }));
  assert.equal(一.状态代次, 1);
  assert.equal(一.证据代次, 3);
  const 摘要3 = 一.证据摘要;
  assert.equal(读JSON(join(管理目录, 采集账本文件名(队列, "X4", 读状态(队列, "X4").执行ID))).最近代次, 3);

  const 二 = await 跑完(起工人({ ...公共, 模式: "扫描", 轮数: 3 }));
  assert.notEqual(二.pid, 一.pid);
  assert.equal(二.阶段, "已结束");
  assert.equal(二.采集代次, 3);
  assert.equal(二.证据代次, 3);
  assert.equal(二.证据摘要, 摘要3);
  assert.equal(二.followup, 1);                 // 收尾后放行 B（一次）
  assert.equal(二.B状态, "执行中");
  assert.equal(读JSON(join(管理目录, 采集账本文件名(队列, "X4", 读状态(队列, "X4").执行ID))).最近代次, 3);
});

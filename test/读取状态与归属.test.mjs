import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, appendFileSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数,
  记临时目录, 人工解除决定文件名, 采集账本文件名 } from "./helpers.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 工人 = join(此处, "跨进程账本工人.mjs");
const 仓库根 = join(此处, "..");

async function 派单完成一轮(环境, 编号) {
  写请求(环境.队列, 编号, "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(120);
}
function 写人工解除(环境, 编号, 确认补采) {
  const 状态 = 读状态(环境.队列, 编号);
  const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
  mkdirSync(环境.管理目录, { recursive: true });
  const 指令 = {
    编号, 操作人: "运维甲", 依据: "已核实会话停止", 原锁令牌: 令牌,
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: 确认补采 === true,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  };
  写文件(环境.管理目录, 编号 + "-解除阻塞.json", 指令);
  return 指令;
}
/** 有明确超时的条件等待：失败时输出状态与日志，避免依赖固定睡眠。 */
async function 等条件(条件, 说明, 超时 = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < 超时) {
    try { if (条件()) return; } catch { /* keep waiting */ }
    await 睡(10);
  }
  throw new Error("等待条件超时：" + 说明);
}
const 账本路径 = (环境, 编号) => join(环境.管理目录,
  采集账本文件名(环境.队列, 编号, 读状态(环境.队列, 编号).执行ID));

test("T1 账本损坏（无法解析）时：首次进度失败 + 三件套被删 → 不得当成首次重采", async () => {
  const 库 = 建仓库();
  const 进度开关 = { 卡: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => e.操作 === "写状态" && e.采集进度 === "已采集" && 进度开关.卡 });
  await 派单完成一轮(环境, "T1");
  assert.equal(读状态(环境.队列, "T1").采集进度, null);
  assert.equal(读JSON(账本路径(环境, "T1")).最近代次, 1);
  writeFileSync(账本路径(环境, "T1"), "{", "utf8");              // 账本写坏
  rmSync(join(环境.队列, "T1-diff.txt"));
  rmSync(join(环境.队列, "T1-证据.json"));
  rmSync(join(环境.队列, "T1-证据凭证.json"));
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  写请求(环境.队列, "T1-B", "下一个");
  进度开关.卡 = false;
  await 扫(环境, 3, 80);

  const 状态 = 读状态(环境.队列, "T1");
  assert.equal(状态.工作区可接单, false);
  assert.equal(状态.需要人工核查, true);
  assert.equal(任务锁数(环境), 2);
  assert.equal((读状态(环境.队列, "T1-B") || { 状态: "排队中" }).状态, "排队中");
  assert.equal(环境.计数.followup, 1);
  assert.equal(existsSync(join(环境.队列, "T1-证据.json")), false);   // 没有生成新证据
  assert.equal(readFileSync(账本路径(环境, "T1"), "utf8"), "{");       // 原账本没被覆盖/伪造
});

test("T2 账本第一次读取 EBUSY（读失败一次/连续多次后恢复）→ 读失败期间不得重新采集", async () => {
  for (const 次数 of [1, 3]) {
    const 库 = 建仓库();
    const 进度开关 = { 卡: true };
    const 读故障 = { 剩: 0 };
    const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
      if (e.操作 === "写状态" && e.采集进度 === "已采集" && 进度开关.卡) return true;
      if (e.操作 === "读管理" && String(e.路径).includes("采集账本") && 读故障.剩 > 0) { 读故障.剩 -= 1; return true; }
      return false;
    } });
    await 派单完成一轮(环境, "T2");
    const 首摘要 = 读JSON(账本路径(环境, "T2")).最近摘要;
    rmSync(join(环境.队列, "T2-diff.txt"));
    rmSync(join(环境.队列, "T2-证据.json"));
    rmSync(join(环境.队列, "T2-证据凭证.json"));
    writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
    写请求(环境.队列, "T2-B", "下一个");
    进度开关.卡 = false;
    读故障.剩 = 次数;
    await 扫(环境, 1, 60);                               // 第一轮：读账本失败 → 受损阻塞，没有重采

    assert.equal(读状态(环境.队列, "T2").工作区可接单, false, "次数 " + 次数);
    assert.equal(读状态(环境.队列, "T2").需要人工核查, true, "次数 " + 次数);
    assert.equal(existsSync(join(环境.队列, "T2-证据.json")), false, "次数 " + 次数);
    assert.equal(读JSON(账本路径(环境, "T2")).最近代次, 1, "次数 " + 次数);

    写人工解除(环境, "T2", true);                        // 读失败还没清完 → 受理也会被挡住
    await 扫(环境, 次数 + 4, 60);                        // 读取恢复后按合法授权补采第 2 代并结单
    const 状态 = 读状态(环境.队列, "T2");
    assert.equal(状态.阶段, "已结束", "次数 " + 次数);
    assert.equal(读故障.剩, 0, "次数 " + 次数);
    const 证据2 = 读JSON(join(环境.队列, "T2-证据.json"));
    assert.equal(证据2.采集代次, 2, "次数 " + 次数);
    assert.equal(证据2.补采, true, "次数 " + 次数);
    assert.equal(证据2.补采原摘要, 首摘要, "次数 " + 次数);
    assert.deepEqual(读JSON(账本路径(环境, "T2")).条们.map((x) => x.代次), [1, 2], "次数 " + 次数);
    assert.equal(环境.计数.followup, 2, "次数 " + 次数);
  }
});

test("T3 账本缺失或损坏时不能凭空续代（不能伪造 [2] 账本）", async () => {
  for (const 方式 of ["删除", "损坏"]) {
    const 库 = 建仓库();
    const 开关 = { 开: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "T3");
    assert.equal(读JSON(账本路径(环境, "T3")).最近代次, 1, 方式);
    const 账径 = 账本路径(环境, "T3");
    if (方式 === "删除") rmSync(账径); else writeFileSync(账径, "{ 坏", "utf8");
    开关.开 = false;
    await 扫(环境, 1, 80);
    assert.equal(读状态(环境.队列, "T3").工作区可接单, false, 方式);

    写人工解除(环境, "T3", true);                      // 新的合法确认补采
    await 扫(环境, 3, 80);
    const 状态 = 读状态(环境.队列, "T3");
    assert.notEqual(状态.阶段, "已结束", 方式);
    assert.equal(状态.工作区可接单, false, 方式);
    assert.equal(任务锁数(环境), 2, 方式);
    assert.equal(读JSON(join(环境.队列, "T3-证据.json")).采集代次, 1, 方式);
    if (方式 === "删除") assert.equal(existsSync(账径), false, 方式);         // 没有凭空写 [2] 账本
    else assert.equal(readFileSync(账径, "utf8"), "{ 坏", 方式);              // 没覆盖损坏账本
  }
});

test("T4 当前执行的决定文件损坏 → 不覆盖、不补采、不结单", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "T4");
  rmSync(join(环境.队列, "T4-diff.txt"));
  await 扫(环境, 1, 80);                              // 历史证据受损 → 等待核查
  assert.equal(读状态(环境.队列, "T4").工作区可接单, false);

  mkdirSync(环境.管理目录, { recursive: true });
  const 决径 = join(环境.管理目录, 人工解除决定文件名(环境.队列, "T4"));
  writeFileSync(决径, "{ 坏决定", "utf8");
  写人工解除(环境, "T4", true);                       // 当前合法的解除指令
  开关.开 = false;
  await 扫(环境, 3, 80);

  const 状态 = 读状态(环境.队列, "T4");
  assert.notEqual(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, false);
  assert.equal(任务锁数(环境), 2);
  assert.equal(readFileSync(决径, "utf8"), "{ 坏决定");   // 损坏决定原样保留
  assert.equal(读JSON(join(环境.队列, "T4-证据.json")).采集代次, 1);
});

function 起工人(参数) {
  const 子 = spawn(process.execPath, [工人, JSON.stringify(参数)], { cwd: 仓库根, stdio: ["ignore", "pipe", "pipe"] });
  let 出 = ""; let 错 = "";
  子.stdout.on("data", (d) => { 出 += String(d); });
  子.stderr.on("data", (d) => { 错 += String(d); });
  return { 子, 输出: () => 出, 错: () => 错 };
}
const 解析行们 = (出) => String(出).trim().split("\n").filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
async function 跑完(工, 超时 = 30000) {
  const t0 = Date.now();
  while (工.子.exitCode === null && Date.now() - t0 < 超时) await 睡(50);
  const 行们 = 解析行们(工.输出());
  if (工.子.exitCode !== 0) throw new Error("工人退出码 " + 工.子.exitCode + "：" + 工.错().slice(0, 500));
  return 行们[行们.length - 1];
}

test("T5 跨进程：账本损坏 + 只确认停止（未确认补采）→ 接管进程也不得重采", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-r12-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-t5", worktree: 库.目录, 编号: "T5" };

  const 一 = await 跑完(起工人({ ...公共, 模式: "首采进度失败" }));
  assert.equal(一.证据代次, 1);
  const 账径 = join(管理目录, 采集账本文件名(队列, "T5", 读状态(队列, "T5").执行ID));
  writeFileSync(账径, "{", "utf8");
  rmSync(join(队列, "T5-diff.txt"));
  rmSync(join(队列, "T5-证据.json"));
  rmSync(join(队列, "T5-证据凭证.json"));
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");

  const 工 = 起工人({ ...公共, 模式: "等待授权扫描", 期限毫秒: 1500 });
  let 绪 = null;
  for (let i = 0; i < 200 && !绪; i++) {
    await 睡(50);
    绪 = 解析行们(工.输出()).find((x) => x.ready === true);
  }
  assert.ok(绪, "进程没就绪");
  const 状态 = 读状态(队列, "T5");
  writeFileSync(join(管理目录, "T5-解除阻塞.json"), JSON.stringify({
    编号: "T5", 操作人: "运维乙", 依据: "已核实会话停止", 原锁令牌: String(状态.锁令牌 ?? "").split(",")[0],
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: false,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  }), "utf8");
  const 末 = await 跑完(工);
  assert.notEqual(末.pid, 一.pid);
  assert.notEqual(末.阶段, "已结束");
  assert.equal(末.证据代次, null);              // 没有重采
  assert.equal(末.followup, 0);
  assert.equal(readFileSync(账径, "utf8"), "{");
});

test("U1 跨队列同编号：乙先扫描不得动甲的解除指令；甲受理后才清理", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-u1-" + Date.now())));
  const 管理目录 = join(根, "admin");
  const 协调目录 = join(根, "coord");
  const 库甲 = 建仓库(), 库乙 = 建仓库();
  const 开关甲 = { 开: true };
  const 甲 = 建环境({ 队列: join(根, "q-甲"), 协调目录, 管理目录, sessionId: "s-甲", worktree: 库甲.目录,
    故障注入: (e) => 开关甲.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  const 乙 = 建环境({ 队列: join(根, "q-乙"), 协调目录, 管理目录, sessionId: "s-乙", worktree: 库乙.目录 });

  await 派单完成一轮(甲, "A");                           // 甲：第 1 代，终态发布失败 → 结单中
  await 等条件(() => 读状态(甲.队列, "A")?.阶段 === "结单中" && existsSync(join(甲.队列, "A-diff.txt")),
    "甲进入结单中且交付记录落盘｜状态 " + JSON.stringify(读状态(甲.队列, "A")) + "｜日志 " + JSON.stringify(甲.日志.slice(-3)));
  rmSync(join(甲.队列, "A-diff.txt"));
  await 扫(甲, 1, 80);                                  // 甲：历史证据受损 → 等待核查
  assert.equal(读状态(甲.队列, "A").工作区可接单, false);

  写请求(乙.队列, "A", "做点事");
  await 扫(乙);                                         // 乙：同编号、已投递（执行中）
  await 等条件(() => 读状态(乙.队列, "A")?.阶段 === "已投递",
    "乙进入已投递｜状态 " + JSON.stringify(读状态(乙.队列, "A")) + "｜日志 " + JSON.stringify(乙.日志.slice(-3)));
  assert.equal(读状态(乙.队列, "A").阶段, "已投递");

  const 指令 = 写人工解除(甲, "A", true);                // 用甲的阻塞事件ID + 甲的锁令牌
  assert.equal(甲.管理目录, 乙.管理目录);
  await 扫(乙, 2, 60);                                  // 乙先扫描

  const 指令径 = join(管理目录, "A-解除阻塞.json");
  assert.equal(existsSync(指令径), true);               // 乙没有删甲的指令
  assert.deepEqual(读JSON(指令径), 指令);                // 内容原样没变
  assert.equal(读状态(乙.队列, "A").阶段, "已投递");      // 乙的执行不受影响
  assert.equal(任务锁数(乙), 4);                         // 甲、乙各两把任务锁都在
  assert.equal(读JSON(join(管理目录, 人工解除决定文件名(乙.队列, "A"))), null);

  开关甲.开 = false;
  await 扫(甲, 2, 90);                                  // 甲扫描 → 正确受理
  assert.equal(读状态(甲.队列, "A").阶段, "已结束");
  assert.equal(existsSync(指令径), false);               // 甲受理后才清理
  assert.equal(读状态(乙.队列, "A").阶段, "已投递");
});

test("U2 跨队列同编号：两边都在等待核查，乙先扫描也不得吞掉甲的指令", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-u2-" + Date.now())));
  const 管理目录 = join(根, "admin");
  const 协调目录 = join(根, "coord");
  const 库甲 = 建仓库(), 库乙 = 建仓库();
  const 开关甲 = { 开: true }, 开关乙 = { 开: true };
  const 甲 = 建环境({ 队列: join(根, "q-甲"), 协调目录, 管理目录, sessionId: "s-甲2", worktree: 库甲.目录,
    故障注入: (e) => 开关甲.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  const 乙 = 建环境({ 队列: join(根, "q-乙"), 协调目录, 管理目录, sessionId: "s-乙2", worktree: 库乙.目录,
    故障注入: (e) => 开关乙.开 && e.操作 === "写状态" && e.阶段 === "已结束" });

  await 派单完成一轮(甲, "A");
  await 派单完成一轮(乙, "A");
  await 等条件(() => 读状态(甲.队列, "A")?.阶段 === "结单中" && existsSync(join(甲.队列, "A-diff.txt")),
    "甲进入结单中且交付记录落盘｜状态 " + JSON.stringify(读状态(甲.队列, "A")) + "｜日志 " + JSON.stringify(甲.日志.slice(-3)));
  await 等条件(() => 读状态(乙.队列, "A")?.阶段 === "结单中" && existsSync(join(乙.队列, "A-diff.txt")),
    "乙进入结单中且交付记录落盘｜状态 " + JSON.stringify(读状态(乙.队列, "A")) + "｜日志 " + JSON.stringify(乙.日志.slice(-3)));
  rmSync(join(甲.队列, "A-diff.txt"));
  rmSync(join(乙.队列, "A-diff.txt"));
  await 扫(甲, 1, 80);
  await 扫(乙, 1, 80);
  assert.equal(读状态(甲.队列, "A").工作区可接单, false);
  assert.equal(读状态(乙.队列, "A").工作区可接单, false);

  const 指令 = 写人工解除(甲, "A", true);                // 甲的指令（甲的锁令牌 + 甲的事件ID）
  await 扫(乙, 2, 60);                                  // 乙先扫描

  const 指令径 = join(管理目录, "A-解除阻塞.json");
  assert.deepEqual(读JSON(指令径), 指令);                // 乙没动它
  assert.notEqual(读状态(乙.队列, "A").阶段, "已结束");

  开关甲.开 = false;
  await 扫(甲, 2, 90);
  assert.equal(读状态(甲.队列, "A").阶段, "已结束");
  assert.equal(existsSync(指令径), false);
  assert.equal(读状态(乙.队列, "A").工作区可接单, false);    // 乙仍按自己的流程阻塞
  assert.equal(任务锁数(乙), 2);
});

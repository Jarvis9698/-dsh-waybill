import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, appendFileSync, readFileSync, writeFileSync, rmSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数,
  记临时目录, 采集账本文件名, 采集暂存文件名 } from "./helpers.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 工人 = join(此处, "跨进程账本工人.mjs");
const 仓库根 = join(此处, "..");
const sha = (t) => createHash("sha256").update(t, "utf8").digest("hex");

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
  写文件(环境.管理目录, 编号 + "-解除阻塞.json", {
    编号, 操作人: "运维甲", 依据: "已核实会话停止", 原锁令牌: 令牌,
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: 确认补采 === true,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
}
const 账本路径 = (环境, 编号) => join(环境.管理目录, 采集账本文件名(环境.队列, 编号, 读状态(环境.队列, 编号).执行ID));
const 暂存路径 = (环境, 编号) => join(环境.管理目录, 采集暂存文件名(环境.队列, 编号, 读状态(环境.队列, 编号).执行ID));
const 改JSON = (路径, 改) => { const j = JSON.parse(readFileSync(路径, "utf8")); 改(j); writeFileSync(路径, JSON.stringify(j), "utf8"); };
/** 把队列里的 diff 换成新内容，并同步改写证据/凭证里的摘要和字节（「自洽的被替换成果」） */
function 替换成果(队列, 编号, 新内容) {
  writeFileSync(join(队列, 编号 + "-diff.txt"), 新内容, "utf8");
  const 摘要 = sha(新内容), 字节 = Buffer.byteLength(新内容, "utf8");
  for (const 尾 of ["-证据.json", "-证据凭证.json"]) {
    const p = join(队列, 编号 + 尾);
    if (!existsSync(p)) continue;
    改JSON(p, (j) => { j.diff摘要 = 摘要; j.diff字节 = 字节; });
  }
  return { 摘要, 字节 };
}

test("A 首次证据 JSON 写入失败（真实 rename 失败）→ 只确认停止后从可信暂存恢复原始成果（无 LATER）", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "A", "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, "A").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  writeFileSync(join(环境.队列, "A-证据.json"), "{}", "utf8");   // 占位文件
  chmodSync(join(环境.队列, "A-证据.json"), 0o444);               // rename 覆盖只读文件 → EPERM（连续 5 次）
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(150);

  assert.equal(读状态(环境.队列, "A").阶段, "等待核查");
  const 暂 = 读JSON(暂存路径(环境, "A"));
  assert.ok(暂, "可信暂存要在");
  const 首摘要 = 暂.证据.diff摘要;
  assert.deepEqual(读JSON(join(环境.队列, "A-证据.json")), {});     // 占位 {} 不是真证据

  chmodSync(join(环境.队列, "A-证据.json"), 0o666);
  rmSync(join(环境.队列, "A-证据.json"), { force: true });
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  写人工解除(环境, "A", false);                        // 只确认停止
  await 扫(环境, 3, 90);

  const 状态 = 读状态(环境.队列, "A");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.采集代次, 1);
  const 证据 = 读JSON(join(环境.队列, "A-证据.json"));
  assert.equal(证据.diff摘要, 首摘要);                  // 恢复的是原始成果
  assert.ok(!readFileSync(join(环境.队列, "A-diff.txt"), "utf8").includes("LATER"));
  assert.equal(读JSON(账本路径(环境, "A")).最近代次, 1);
  assert.equal(existsSync(暂存路径(环境, "A")), false); // 账本提交后暂存清掉
});

test("C 首次凭证写入失败 → 原成果未变，安全恢复并结单", async () => {
  const 库 = 建仓库();
  const 开关 = { 写凭证: true };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => e.操作 === "写凭证" && 开关.写凭证 });
  await 派单完成一轮(环境, "C");
  assert.equal(读状态(环境.队列, "C").阶段, "等待核查");
  const 首摘要 = 读JSON(join(环境.队列, "C-证据.json")).diff摘要;
  assert.equal(existsSync(暂存路径(环境, "C")), true);

  开关.写凭证 = false;
  写人工解除(环境, "C", false);
  await 扫(环境, 3, 90);
  const 状态 = 读状态(环境.队列, "C");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.采集代次, 1);
  assert.equal(读JSON(join(环境.队列, "C-证据.json")).diff摘要, 首摘要);
  assert.equal(读JSON(join(环境.队列, "C-证据凭证.json")).采集代次, 1);
  assert.deepEqual(读JSON(账本路径(环境, "C")).条们.map((x) => x.代次), [1]);
});

test("D 首次凭证写入失败后 diff 与证据被同步替换 → 不得错误采信", async () => {
  const 库 = 建仓库();
  const 开关 = { 写凭证: true };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => e.操作 === "写凭证" && 开关.写凭证 });
  await 派单完成一轮(环境, "D");
  assert.equal(读状态(环境.队列, "D").阶段, "等待核查");

  开关.写凭证 = false;
  替换成果(环境.队列, "D", "被替换的交付内容 LATER\n");   // diff + 证据 同步改成自洽
  写人工解除(环境, "D", false);
  await 扫(环境, 3, 80);

  const 状态 = 读状态(环境.队列, "D");
  assert.notEqual(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, false);
  assert.equal(任务锁数(环境), 2);
  assert.equal(existsSync(账本路径(环境, "D")), false);
});

test("E 首次账本写入失败后三件套被同步替换 → 不得补记为可信历史", async () => {
  const 库 = 建仓库();
  const 开关 = { 写账本: true };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => e.操作 === "写账本" && 开关.写账本 });
  await 派单完成一轮(环境, "E");
  assert.equal(读状态(环境.队列, "E").阶段, "等待核查");
  assert.equal(existsSync(账本路径(环境, "E")), false);

  开关.写账本 = false;
  替换成果(环境.队列, "E", "被替换的交付 E LATER\n");
  写人工解除(环境, "E", false);
  await 扫(环境, 3, 80);
  const 状态 = 读状态(环境.队列, "E");
  assert.notEqual(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, false);
  assert.equal(existsSync(账本路径(环境, "E")), false);
  assert.equal(任务锁数(环境), 2);
});

test("G 第2代凭证写入失败且旧凭证仍在 → 不采信旧凭证，安全重写第 2 代凭证并结单", async () => {
  const 库 = 建仓库();
  const 开关 = { 发布: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "G");
  assert.equal(读JSON(join(环境.队列, "G-证据凭证.json")).采集代次, 1);
  appendFileSync(join(环境.队列, "G-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);

  chmodSync(join(环境.队列, "G-证据凭证.json"), 0o444);     // 第 2 代凭证写不进去（真实 rename 失败）
  写人工解除(环境, "G", true);
  await 扫(环境, 1, 150);
  assert.notEqual(读状态(环境.队列, "G").阶段, "已结束");
  assert.equal(读JSON(join(环境.队列, "G-证据凭证.json")).采集代次, 1);   // 还是旧一代凭证

  chmodSync(join(环境.队列, "G-证据凭证.json"), 0o666);
  开关.发布 = false;
  写人工解除(环境, "G", false);                        // 阻塞后要人工解除才继续
  await 扫(环境, 3, 90);
  const 状态 = 读状态(环境.队列, "G");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.采集代次, 2);
  assert.equal(读JSON(join(环境.队列, "G-证据凭证.json")).采集代次, 2);
  assert.deepEqual(读JSON(账本路径(环境, "G")).条们.map((x) => x.代次), [1, 2]);
});

test("H 可信暂存写盘失败 → 阻塞（不重采），重启后仍阻塞", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录 });
  写请求(甲.队列, "H", "做点事");
  await 扫(甲);
  const 消息ID = 读状态(甲.队列, "H").消息ID;
  甲.发射("turn/start", { turn: 1 });
  甲.发射("user/message", { id: 消息ID });
  const 环 = 读状态(甲.队列, "H");
  mkdirSync(join(甲.管理目录, "采集暂存"), { recursive: true });
  mkdirSync(join(甲.管理目录, 采集暂存文件名(甲.队列, "H", 环.执行ID)));   // 暂存 JSON 写不进去
  甲.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  甲.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(150);
  const 状态 = 读状态(甲.队列, "H");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.equal(existsSync(join(甲.队列, "H-证据.json")), false);
  assert.equal(任务锁数(甲), 2);

  甲.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录 });
  await 扫(乙, 2, 80);
  assert.notEqual(读状态(甲.队列, "H").阶段, "已结束");
  assert.equal(existsSync(join(甲.队列, "H-证据.json")), false);   // 没有未经授权重采
  assert.equal(任务锁数(乙), 2);
});

test("I/J/K 完整性/不完整类别必须与可信记录一致（删 diff 伪造 基线缺失 / gitModeOff / 真实截断改标完整）", async () => {
  // I：删 diff + 伪造 基线缺失
  {
    const 库 = 建仓库();
    const 开关 = { 发布: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "I");
    rmSync(join(环境.队列, "I-diff.txt"));
    改JSON(join(环境.队列, "I-证据.json"), (j) => { j.证据完整 = false; j.不完整类别 = "基线缺失"; });
    开关.发布 = false;
    await 扫(环境, 2, 80);
    const 状态 = 读状态(环境.队列, "I");
    assert.equal(状态.工作区可接单, false);
    assert.equal(状态.需要人工核查, true);
    assert.notEqual(状态.阶段, "已结束");
  }
  // J：删 diff + 伪造 gitModeOff
  {
    const 库 = 建仓库();
    const 开关 = { 发布: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "J");
    rmSync(join(环境.队列, "J-diff.txt"));
    改JSON(join(环境.队列, "J-证据.json"), (j) => { j.证据完整 = false; j.不完整类别 = "gitModeOff"; });
    开关.发布 = false;
    await 扫(环境, 2, 80);
    const 状态 = 读状态(环境.队列, "J");
    assert.equal(状态.工作区可接单, false);
    assert.equal(状态.需要人工核查, true);
    assert.notEqual(状态.阶段, "已结束");
  }
  // K：真实截断交付被改标为完整
  {
    const 库 = 建仓库();
    writeFileSync(join(库.目录, "a.txt"), "这是一段很长的补丁内容，用来触发真实截断。\n".repeat(20), "utf8");
    const 开关 = { 发布: true };
    const 环境 = 建环境({ worktree: 库.目录, maxPatchBytes: 16,
      故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "K");
    assert.equal(读JSON(join(环境.队列, "K-证据.json")).补丁截断, true);
    改JSON(join(环境.队列, "K-证据.json"), (j) => {
      j.证据完整 = true; j.不完整类别 = null; j.补丁截断 = false; j.采集失败项 = [];
    });
    开关.发布 = false;
    await 扫(环境, 2, 80);
    const 状态 = 读状态(环境.队列, "K");
    assert.equal(状态.工作区可接单, false);
    assert.equal(状态.需要人工核查, true);
    assert.notEqual(状态.阶段, "已结束");
  }
});

test("L 对照组：正常完整交付 / 合法 gitMode=off / 合法截断 / 连续两代补采仍能正常结单", async () => {
  // 正常完整
  {
    const 库 = 建仓库();
    const 环境 = 建环境({ worktree: 库.目录 });
    await 派单完成一轮(环境, "L1");
    assert.equal(读状态(环境.队列, "L1").状态, "已完成");
    assert.equal(读JSON(账本路径(环境, "L1")).条们[0].完整, true);
  }
  // gitMode off
  {
    const 库 = 建仓库();
    const 环境 = 建环境({ worktree: 库.目录, gitMode: "off" });
    await 派单完成一轮(环境, "L2");
    assert.equal(读状态(环境.队列, "L2").状态, "已完成");
    assert.equal(读JSON(join(环境.队列, "L2-证据.json")).不完整类别, "gitModeOff");
  }
  // 真实截断（不改标）
  {
    const 库 = 建仓库();
    writeFileSync(join(库.目录, "a.txt"), "很长的内容行。\n".repeat(40), "utf8");
    const 环境 = 建环境({ worktree: 库.目录, maxPatchBytes: 16 });
    await 派单完成一轮(环境, "L3");
    assert.equal(读状态(环境.队列, "L3").状态, "已完成");
    assert.equal(读JSON(join(环境.队列, "L3-证据.json")).补丁截断, true);
  }
  // 连续两代补采
  {
    const 库 = 建仓库();
    const 开关 = { 发布: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "L4");
    appendFileSync(join(环境.队列, "L4-diff.txt"), "\n乱改\n");
    await 扫(环境, 1, 80);
    写人工解除(环境, "L4", true);
    await 扫(环境, 1, 150);
    writeFileSync(join(环境.队列, "L4-diff.txt"), "改坏", "utf8");
    await 扫(环境, 1, 80);
    写人工解除(环境, "L4", true);
    await 扫(环境, 1, 150);
    开关.发布 = false;
    await 扫(环境, 2, 80);
    assert.equal(读状态(环境.队列, "L4").阶段, "已结束");
    assert.deepEqual(读JSON(账本路径(环境, "L4")).条们.map((x) => x.代次), [1, 2, 3]);
  }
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

test("B 跨进程：首采证据 JSON 写失败（真实 rename 失败）→ 另一 Node 进程接管，只确认停止 → 恢复原始成果结单", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-b14-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-b14", worktree: 库.目录, 编号: "B14" };

  const 一 = await 跑完(起工人({ ...公共, 模式: "首采证据写失败" }));
  assert.equal(一.阶段, "等待核查");
  assert.equal(一.证据代次, null);
  const 首摘要 = 读JSON(join(管理目录, 采集暂存文件名(队列, "B14", 读状态(队列, "B14").执行ID))).证据.diff摘要;

  chmodSync(join(队列, "B14-证据.json"), 0o666);
  rmSync(join(队列, "B14-证据.json"), { force: true });
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  写请求(队列, "B14-B", "下一个");

  const 工 = 起工人({ ...公共, 模式: "等待授权扫描", 期限毫秒: 1500 });
  let 绪 = null;
  for (let i = 0; i < 200 && !绪; i++) { await 睡(50); 绪 = 解析行们(工.输出()).find((x) => x.ready === true); }
  assert.ok(绪, "进程没就绪");
  const 状态 = 读状态(队列, "B14");
  writeFileSync(join(管理目录, "B14-解除阻塞.json"), JSON.stringify({
    编号: "B14", 操作人: "运维乙", 依据: "已核实会话停止", 原锁令牌: String(状态.锁令牌 ?? "").split(",")[0],
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: false,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  }), "utf8");
  const 末 = await 跑完(工);
  assert.notEqual(末.pid, 一.pid);
  assert.equal(末.阶段, "已结束");
  assert.equal(末.证据代次, 1);
  assert.equal(末.证据摘要, 首摘要);
  assert.equal(末.followup, 1);
  assert.equal(末.B状态, "执行中");
});

test("F 跨进程：第2代补采账本写失败后三件套被同步替换 → 接管进程不得采信", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-f14-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-f14", worktree: 库.目录, 编号: "F14" };

  const 开关 = { 发布: true, 写账本: false };
  const 甲 = 建环境({ 队列, 协调目录: 公共.协调目录, 管理目录, sessionId: 公共.sessionId, worktree: 库.目录,
    故障注入: (e) => {
      if (e.操作 === "写状态" && e.阶段 === "已结束" && 开关.发布) return true;
      if (e.操作 === "写账本" && 开关.写账本) return true;
      return false;
    } });
  await 派单完成一轮(甲, "F14");
  appendFileSync(join(队列, "F14-diff.txt"), "\n乱改\n");
  await 扫(甲, 1, 80);
  写请求(队列, "F14-B", "下一个");
  开关.写账本 = true;
  写人工解除(甲, "F14", true);
  await 扫(甲, 1, 150);                                 // 第 2 代落盘，账本写失败
  assert.equal(读状态(队列, "F14").采集代次, 1);
  assert.equal(读JSON(join(队列, "F14-证据.json")).采集代次, 2);
  assert.equal(读JSON(join(管理目录, 采集账本文件名(队列, "F14", 读状态(队列, "F14").执行ID))).最近代次, 1);

  开关.写账本 = false;
  替换成果(队列, "F14", "被替换的第2代成果 F LATER\n");     // 第 2 代三件套被同步替换
  甲.控制.模拟死亡();

  const 末 = await 跑完(起工人({ ...公共, 模式: "扫描", 轮数: 3 }));
  assert.notEqual(末.阶段, "已结束");
  assert.equal(末.工作区可接单, false);
  assert.equal(末.锁数, 2);
  assert.equal(末.followup, 0);
  assert.equal(读JSON(join(管理目录, 采集账本文件名(队列, "F14", 读状态(队列, "F14").执行ID))).最近代次, 1);
});

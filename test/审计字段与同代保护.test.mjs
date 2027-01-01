import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数,
  记临时目录, 人工解除决定文件名, 采集账本文件名, 采集暂存文件名 } from "./helpers.mjs";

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
function 替换成果(队列, 编号, 新内容) {
  writeFileSync(join(队列, 编号 + "-diff.txt"), 新内容, "utf8");
  const 摘要 = sha(新内容), 字节 = Buffer.byteLength(新内容, "utf8");
  for (const 尾 of ["-证据.json", "-证据凭证.json"]) {
    const p = join(队列, 编号 + 尾);
    if (!existsSync(p)) continue;
    改JSON(p, (j) => { j.diff摘要 = 摘要; j.diff字节 = 字节; });
  }
}
async function 造完整现场(编号, 选项 = {}) {
  const 库 = 建仓库();
  if (选项.大补丁) writeFileSync(join(库.目录, "a.txt"), "很长的内容行，用来触发截断。\n".repeat(30), "utf8");
  const 开关 = { 发布: true };
  const 环境 = 建环境({ worktree: 库.目录, maxPatchBytes: 选项.maxPatchBytes,
    故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, 编号);
  return { 库, 开关, 环境 };
}
function 断言阻塞(环境, 编号, 名) {
  const 状态 = 读状态(环境.队列, 编号);
  assert.equal(状态.工作区可接单, false, 名);
  assert.equal(状态.需要人工核查, true, 名);
  assert.notEqual(状态.阶段, "已结束", 名);
  assert.equal(任务锁数(环境), 2, 名);
}

test("A/B/C/D 完整证据的 截断标记 / 不完整类别 / 失败项 / endSha 被改 → 均受损阻塞", async () => {
  const 变体们 = [
    ["A 截断标记改 true", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { j.补丁截断 = true; })],
    ["B 不完整类别改 gitModeOff", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { j.不完整类别 = "gitModeOff"; })],
    ["C 失败项改 [diff]", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { j.采集失败项 = ["diff"]; })],
    ["D endSha 改 40 个 0", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { j.endSha = "0".repeat(40); })],
  ];
  for (const [名, 改] of 变体们) {
    const { 开关, 环境 } = await 造完整现场("V");
    改(环境.队列, "V");
    开关.发布 = false;
    await 扫(环境, 2, 80);
    断言阻塞(环境, "V", 名);
  }
});

test("E 布尔字段被替换成字符串 / 数字 → 不得用 ===true 隐式归为 false", async () => {
  // E1 完整证据：证据完整 = "true"
  {
    const { 开关, 环境 } = await 造完整现场("E1");
    改JSON(join(环境.队列, "E1-证据.json"), (j) => { j.证据完整 = "true"; });
    开关.发布 = false;
    await 扫(环境, 2, 80);
    断言阻塞(环境, "E1", "E1");
  }
  // E2 真实截断证据：证据完整 = "true"（凭证里还是布尔 false）
  {
    const { 开关, 环境 } = await 造完整现场("E2", { 大补丁: true, maxPatchBytes: 16 });
    assert.equal(读JSON(join(环境.队列, "E2-证据凭证.json")).证据完整, false);
    改JSON(join(环境.队列, "E2-证据.json"), (j) => { j.证据完整 = "true"; });
    开关.发布 = false;
    await 扫(环境, 2, 80);
    断言阻塞(环境, "E2", "E2");
  }
  // E3 补丁截断 = 1（数字）
  {
    const { 开关, 环境 } = await 造完整现场("E3");
    改JSON(join(环境.队列, "E3-证据.json"), (j) => { j.补丁截断 = 1; });
    开关.发布 = false;
    await 扫(环境, 2, 80);
    断言阻塞(环境, "E3", "E3");
  }
});

test("F 可信暂存尚未入账时，改队列审计字段不得污染可信账本", async () => {
  const 变体们 = [
    ["截断标记", (j) => { j.补丁截断 = true; }],
    ["不完整类别", (j) => { j.不完整类别 = "gitModeOff"; }],
    ["失败项", (j) => { j.采集失败项 = ["diff"]; }],
  ];
  for (const [名, 改] of 变体们) {
    const 库 = 建仓库();
    const 开关 = { 写账本: true };
    const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => e.操作 === "写账本" && 开关.写账本 });
    await 派单完成一轮(环境, "F");
    assert.equal(读状态(环境.队列, "F").阶段, "等待核查");
    const 暂 = 读JSON(暂存路径(环境, "F"));
    const 原摘要 = 暂.证据.diff摘要, 原审计 = 暂.审计摘要;

    assert.equal(existsSync(账本路径(环境, "F")), false);
    改JSON(join(环境.队列, "F-证据.json"), 改);
    开关.写账本 = false;
    写人工解除(环境, "F", false);
    await 扫(环境, 3, 80);
    断言阻塞(环境, "F", 名);
    assert.equal(existsSync(账本路径(环境, "F")), false, 名);           // 没有把被改的字段写进账本
    assert.equal(读JSON(暂存路径(环境, "F")).审计摘要, 原审计, 名);      // 可信暂存原样
    assert.equal(读JSON(暂存路径(环境, "F")).证据.diff摘要, 原摘要, 名);
  }
});

test("G 第2代账本写失败 + 暂存存在 + 队列被改 + 再次授权补采 → 不得同代覆盖", async () => {
  const 库 = 建仓库();
  const 开关 = { 发布: true, 写账本: false };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
    if (e.操作 === "写状态" && e.阶段 === "已结束" && 开关.发布) return true;
    if (e.操作 === "写账本" && 开关.写账本) return true;
    return false;
  } });
  await 派单完成一轮(环境, "G");
  appendFileSync(join(环境.队列, "G-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  开关.写账本 = true;
  写人工解除(环境, "G", true);
  await 扫(环境, 1, 150);
  assert.equal(读状态(环境.队列, "G").采集代次, 1);
  assert.equal(读JSON(join(环境.队列, "G-证据.json")).采集代次, 2);
  const 原二代摘要 = 读JSON(暂存路径(环境, "G")).证据.diff摘要;
  assert.equal(读JSON(账本路径(环境, "G")).最近代次, 1);

  开关.写账本 = false; 开关.发布 = false;
  替换成果(环境.队列, "G", "被替换的第2代成果 LATER\n");
  写人工解除(环境, "G", true);                    // 针对新阻塞事件再次明确授权补采
  await 扫(环境, 3, 80);

  断言阻塞(环境, "G", "G");
  assert.equal(读JSON(暂存路径(环境, "G")).证据.diff摘要, 原二代摘要);   // 未提交的可信成果没被覆盖
  assert.equal(读JSON(账本路径(环境, "G")).最近代次, 1);
  assert.equal(读JSON(join(环境.管理目录, 人工解除决定文件名(环境.队列, "G"))).补采已占用 !== true, true);
  assert.equal(环境.计数.followup, 1);
});

test("I 第2代账本写失败 + 证据读一次 EBUSY + 再次授权 → 不覆盖；读取恢复后按可信暂存补记结单", async () => {
  const 库 = 建仓库();
  const 开关 = { 发布: true, 写账本: false };
  const 读故障 = { 证: 0 };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
    if (e.操作 === "写状态" && e.阶段 === "已结束" && 开关.发布) return true;
    if (e.操作 === "写账本" && 开关.写账本) return true;
    if (e.操作 === "读管理" && String(e.路径).endsWith("I-证据.json") && 读故障.证 > 0) { 读故障.证 -= 1; return true; }
    return false;
  } });
  await 派单完成一轮(环境, "I");
  appendFileSync(join(环境.队列, "I-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  开关.写账本 = true;
  写人工解除(环境, "I", true);
  await 扫(环境, 1, 150);
  const 原二代摘要 = 读JSON(暂存路径(环境, "I")).证据.diff摘要;

  开关.写账本 = false;
  读故障.证 = 1;
  写人工解除(环境, "I", true);                    // 再次授权
  await 扫(环境, 1, 80);
  断言阻塞(环境, "I", "I-EBUSY");
  assert.equal(读JSON(暂存路径(环境, "I")).证据.diff摘要, 原二代摘要);

  开关.发布 = false;
  写人工解除(环境, "I", false);                    // 只确认停止 → 按可信暂存补记第 2 代
  await 扫(环境, 3, 90);
  const 状态 = 读状态(环境.队列, "I");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.采集代次, 2);
  assert.deepEqual(读JSON(账本路径(环境, "I")).条们.map((x) => x.代次), [1, 2]);
  assert.equal(读JSON(join(环境.队列, "I-证据.json")).diff摘要, 原二代摘要);
});

test("J 可信第 2 代成功入账后再次真实损坏 + 新授权 → 正确生成第 3 代", async () => {
  const 库 = 建仓库();
  const 开关 = { 发布: true, 写账本: false };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
    if (e.操作 === "写状态" && e.阶段 === "已结束" && 开关.发布) return true;
    if (e.操作 === "写账本" && 开关.写账本) return true;
    return false;
  } });
  await 派单完成一轮(环境, "J");
  appendFileSync(join(环境.队列, "J-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  开关.写账本 = true;
  写人工解除(环境, "J", true);
  await 扫(环境, 1, 150);                          // 第 2 代成果落盘、账本失败
  开关.写账本 = false;
  写人工解除(环境, "J", false);                    // 恢复：补记第 2 代
  await 扫(环境, 2, 90);
  assert.deepEqual(读JSON(账本路径(环境, "J")).条们.map((x) => x.代次), [1, 2]);
  const 二代摘要 = 读JSON(join(环境.队列, "J-证据.json")).diff摘要;

  writeFileSync(join(环境.队列, "J-diff.txt"), "改坏", "utf8");   // 真实损坏第 2 代交付
  await 扫(环境, 1, 80);
  断言阻塞(环境, "J", "J-损坏");
  写人工解除(环境, "J", true);                    // 合法新授权 → 第 3 代
  await 扫(环境, 1, 150);
  开关.发布 = false;
  await 扫(环境, 2, 80);
  const 状态 = 读状态(环境.队列, "J");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.采集代次, 3);
  const 证据3 = 读JSON(join(环境.队列, "J-证据.json"));
  assert.equal(证据3.采集代次, 3);
  assert.equal(证据3.补采原代次, 2);
  assert.equal(证据3.补采原摘要, 二代摘要);
  assert.deepEqual(读JSON(账本路径(环境, "J")).条们.map((x) => x.代次), [1, 2, 3]);
});

test("K 对照组：正常完整 / 合法截断 / 连续两代补采 都能正常结单", async () => {
  {
    const { 开关, 环境 } = await 造完整现场("K1");
    开关.发布 = false;
    await 扫(环境, 2, 80);
    assert.equal(读状态(环境.队列, "K1").阶段, "已结束");
    assert.equal(读状态(环境.队列, "K1").状态, "已完成");
  }
  {
    const 库 = 建仓库();
    writeFileSync(join(库.目录, "a.txt"), "很长的内容行，用来触发截断。\n".repeat(30), "utf8");
    const 环境 = 建环境({ worktree: 库.目录, maxPatchBytes: 16 });
    await 派单完成一轮(环境, "K2");
    assert.equal(读状态(环境.队列, "K2").状态, "已完成");
    assert.equal(读JSON(join(环境.队列, "K2-证据.json")).补丁截断, true);
  }
  {
    const 库 = 建仓库();
    const 开关 = { 发布: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "K3");
    appendFileSync(join(环境.队列, "K3-diff.txt"), "\n乱改\n");
    await 扫(环境, 1, 80);
    写人工解除(环境, "K3", true);
    await 扫(环境, 1, 150);
    writeFileSync(join(环境.队列, "K3-diff.txt"), "改坏", "utf8");
    await 扫(环境, 1, 80);
    写人工解除(环境, "K3", true);
    await 扫(环境, 1, 150);
    开关.发布 = false;
    await 扫(环境, 2, 80);
    assert.equal(读状态(环境.队列, "K3").阶段, "已结束");
    assert.deepEqual(读JSON(账本路径(环境, "K3")).条们.map((x) => x.代次), [1, 2, 3]);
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

test("H 跨进程：第2代账本写失败 + 队列被改 + 再次授权 → 接管进程也不得同代覆盖", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-h15-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-h15", worktree: 库.目录, 编号: "H15" };

  const 开关 = { 发布: true, 写账本: false };
  const 甲 = 建环境({ 队列, 协调目录: 公共.协调目录, 管理目录, sessionId: 公共.sessionId, worktree: 库.目录,
    故障注入: (e) => {
      if (e.操作 === "写状态" && e.阶段 === "已结束" && 开关.发布) return true;
      if (e.操作 === "写账本" && 开关.写账本) return true;
      return false;
    } });
  await 派单完成一轮(甲, "H15");
  appendFileSync(join(队列, "H15-diff.txt"), "\n乱改\n");
  await 扫(甲, 1, 80);
  开关.写账本 = true;
  写人工解除(甲, "H15", true);
  await 扫(甲, 1, 150);
  const 原二代摘要 = 读JSON(join(管理目录, 采集暂存文件名(队列, "H15", 读状态(队列, "H15").执行ID))).证据.diff摘要;

  开关.写账本 = false; 开关.发布 = false;
  替换成果(队列, "H15", "被替换的第2代成果 H LATER\n");
  甲.控制.模拟死亡();

  const 工 = 起工人({ ...公共, 模式: "等待授权扫描", 期限毫秒: 1500 });
  let 绪 = null;
  for (let i = 0; i < 200 && !绪; i++) { await 睡(50); 绪 = 解析行们(工.输出()).find((x) => x.ready === true); }
  assert.ok(绪, "进程没就绪");
  const 状态 = 读状态(队列, "H15");
  writeFileSync(join(管理目录, "H15-解除阻塞.json"), JSON.stringify({
    编号: "H15", 操作人: "运维乙", 依据: "重新核实后确认补采", 原锁令牌: String(状态.锁令牌 ?? "").split(",")[0],
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: true,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  }), "utf8");
  const 末 = await 跑完(工);
  assert.notEqual(末.阶段, "已结束");
  assert.equal(末.证据代次, 2);                     // 没有采出第 3 代
  assert.equal(读JSON(join(管理目录, 采集暂存文件名(队列, "H15", 读状态(队列, "H15").执行ID))).证据.diff摘要, 原二代摘要);
  assert.equal(读JSON(join(管理目录, 采集账本文件名(队列, "H15", 读状态(队列, "H15").执行ID))).最近代次, 1);
});

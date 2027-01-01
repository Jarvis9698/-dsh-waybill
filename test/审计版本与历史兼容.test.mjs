import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, appendFileSync, readFileSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数,
  记临时目录, 采集账本文件名, 采集暂存文件名 } from "./helpers.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 工人 = join(此处, "跨进程账本工人.mjs");
const 仓库根 = join(此处, "..");
const sha = (t) => createHash("sha256").update(t, "utf8").digest("hex");

/** 独立的历史（v1）审计摘要参考实现：不调用 lib 的算审计摘要（用于验证真实旧记录兼容）。 */
function 历史v1审计摘要(证) {
  const 布尔或空 = (x) => (typeof x === "boolean" ? x : null);
  let 工作;
  try { 工作 = realpathSync.native(String(证?.工作区 ?? "")); } catch { 工作 = String(证?.工作区 ?? ""); }
  工作 = 工作.replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") 工作 = 工作.toLowerCase();
  const 字段 = {
    编号: 证?.编号 ?? null,
    执行ID: 证?.执行ID ?? null,
    执行生命周期: 证?.执行生命周期 ?? null,
    工作区: 工作,
    startSha: 证?.startSha ?? null,
    endSha: 证?.endSha ?? null,
    分支: 证?.分支 ?? null,
    采集代次: Number.isInteger(证?.采集代次) ? 证.采集代次 : null,
    时间: 证?.时间 ?? null,
    证据完整: 布尔或空(证?.证据完整),
    不完整类别: 证?.不完整类别 ?? null,
    补丁截断: 布尔或空(证?.补丁截断),
    采集失败项: Array.isArray(证?.采集失败项) && 证.采集失败项.every((x) => typeof x === "string")
      ? 证.采集失败项.slice() : null,
    diff摘要: 证?.diff摘要 ?? null,
    diff字节: 证?.diff字节 ?? null,
    补采: 证?.补采 === true,                    // 旧版语义：缺省即 false
  };
  const 键们 = ["编号", "执行ID", "执行生命周期", "工作区", "startSha", "endSha", "分支",
    "采集代次", "时间", "证据完整", "不完整类别", "补丁截断", "采集失败项", "diff摘要", "diff字节", "补采"];
  return sha(键们.map((k) => k + "=" + JSON.stringify(字段[k] ?? null)).join("\n"));
}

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
function 断言阻塞(环境, 编号, 名) {
  const 状态 = 读状态(环境.队列, 编号);
  assert.equal(状态.工作区可接单, false, 名);
  assert.equal(状态.需要人工核查, true, 名);
  assert.notEqual(状态.阶段, "已结束", 名);
  assert.equal(任务锁数(环境), 2, 名);
}
async function 造现场(编号, 选项 = {}) {
  const 库 = 建仓库();
  if (选项.dirty) writeFileSync(join(库.目录, "a.txt"), "PREEXISTING\n", "utf8");
  if (选项.大补丁) writeFileSync(join(库.目录, "a.txt"), "很长的内容行，用来触发截断。\n".repeat(30), "utf8");
  const 开关 = { 发布: true };
  const 环境 = 建环境({ worktree: 库.目录, maxPatchBytes: 选项.maxPatchBytes,
    故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, 编号);
  return { 库, 开关, 环境 };
}
function 改成旧版账本(环境, 编号) {
  const 证据 = 读JSON(join(环境.队列, 编号 + "-证据.json"));
  const 径 = 账本路径(环境, 编号);
  改JSON(径, (j) => { j.条们[0].审计摘要 = 历史v1审计摘要(证据); delete j.条们[0].审计版本; });
}

// ─────────────── P1-01 真实旧版 v1 摘要兼容 ───────────────

test("旧版 1：完整首采，补采字段缺省 + v1 摘要（独立实现）→ 正常恢复结单", async () => {
  const { 开关, 环境 } = await 造现场("H1");
  assert.equal("补采" in 读JSON(join(环境.队列, "H1-证据.json")), false);   // 首采没有补采字段
  改成旧版账本(环境, "H1");
  开关.发布 = false;
  await 扫(环境, 2, 80);
  assert.equal(读状态(环境.队列, "H1").阶段, "已结束");
  assert.equal(读状态(环境.队列, "H1").状态, "已完成");
});

test("旧版 2：合法截断首采 + v1 摘要 → 正常恢复结单", async () => {
  const { 开关, 环境 } = await 造现场("H2", { 大补丁: true, maxPatchBytes: 16 });
  assert.equal(读JSON(join(环境.队列, "H2-证据.json")).补丁截断, true);
  改成旧版账本(环境, "H2");
  开关.发布 = false;
  await 扫(环境, 2, 80);
  assert.equal(读状态(环境.队列, "H2").阶段, "已结束");
});

test("旧版 3：首采可信暂存存在（v1 摘要）但账本未写入 → 补记账本并结单", async () => {
  const 库 = 建仓库();
  const 开关 = { 写账本: true };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => e.操作 === "写账本" && 开关.写账本 });
  await 派单完成一轮(环境, "H3");
  const 暂径 = 暂存路径(环境, "H3");
  const 暂证据 = 读JSON(暂径).证据;
  改JSON(暂径, (j) => { j.审计摘要 = 历史v1审计摘要(暂证据); delete j.审计版本; });
  开关.写账本 = false;
  写人工解除(环境, "H3", false);
  await 扫(环境, 3, 90);
  const 状态 = 读状态(环境.队列, "H3");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.采集代次, 1);
  assert.deepEqual(读JSON(账本路径(环境, "H3")).条们.map((x) => x.代次), [1]);
  assert.equal(读JSON(账本路径(环境, "H3")).条们[0].审计版本, 2);   // 补记入账用当前 v2 记录
});

test("旧版 4：合法第二代补采（含补采字段）+ v1 摘要 → 正常恢复结单", async () => {
  const 库 = 建仓库();
  const 开关 = { 发布: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "H4");
  appendFileSync(join(环境.队列, "H4-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  写人工解除(环境, "H4", true);
  await 扫(环境, 1, 150);
  const 证据2 = 读JSON(join(环境.队列, "H4-证据.json"));
  assert.equal(证据2.采集代次, 2);
  assert.equal(证据2.补采, true);
  // 把第 1、2 代账本都换成 v1 摘要（模拟旧版两条记录）
  const 径 = 账本路径(环境, "H4");
  const 账 = 读JSON(径);
  改JSON(径, (j) => {
    for (const 条 of j.条们) { 条.审计摘要 = 历史v1审计摘要(条.代次 === 2 ? 证据2 : undefined); delete 条.审计版本; }
  });
  // 第 1 代旧摘要需要原第 1 代证据：能从账本条无法重建 v1 摘要（缺字段）→ 保留原摘要亦可，
  // 这里只把最近一条（第 2 代）换成 v1。恢复时核验的是最近一代。
  改JSON(径, (j) => { j.条们[0].审计摘要 = 账.条们[0].审计摘要; });
  开关.发布 = false;
  await 扫(环境, 2, 80);
  assert.equal(读状态(环境.队列, "H4").阶段, "已结束");
});

test("旧版 6：v1 记录里被 v1 覆盖的字段被篡改（endSha）→ 仍阻塞", async () => {
  const { 开关, 环境 } = await 造现场("H6");
  改成旧版账本(环境, "H6");
  改JSON(join(环境.队列, "H6-证据.json"), (j) => { j.endSha = "0".repeat(40); });
  开关.发布 = false;
  await 扫(环境, 2, 80);
  断言阻塞(环境, "H6", "H6");
});

// ─────────────── P1-02 v2 摘要损坏不得降级 ───────────────

test("v2 摘要损坏（缺失/null/空串/数字/非法字符/长度不对/不匹配）→ 均受损阻塞", async () => {
  const 变体们 = [
    ["删除摘要", (条) => { delete 条.审计摘要; }],
    ["摘要 null", (条) => { 条.审计摘要 = null; }],
    ["摘要空串", (条) => { 条.审计摘要 = ""; }],
    ["摘要数字 123", (条) => { 条.审计摘要 = 123; }],
    ["摘要非法字符", (条) => { 条.审计摘要 = "z".repeat(64); }],
    ["摘要长度不对", (条) => { 条.审计摘要 = "a".repeat(63); }],
    ["摘要不匹配", (条) => { 条.审计摘要 = "0".repeat(64); }],
  ];
  for (const [名, 改] of 变体们) {
    const { 开关, 环境 } = await 造现场("V", { dirty: true });
    改JSON(账本路径(环境, "V"), (j) => 改(j.条们[0]));
    改JSON(join(环境.队列, "V-证据.json"), (j) => { j.起始脏 = false; });   // 顺手篡改 v2 新字段
    开关.发布 = false;
    await 扫(环境, 2, 80);
    断言阻塞(环境, "V", 名);
  }
});

test("审计版本非法（3 / \"2\" / null）→ 受损阻塞；仅删版本 / 仅删摘要 / 两者删 → 受损阻塞", async () => {
  const 变体们 = [
    ["版本 3", (条) => { 条.审计版本 = 3; }],
    ["版本字符串 2", (条) => { 条.审计版本 = "2"; }],
    ["版本 null", (条) => { 条.审计版本 = null; }],
    ["仅删版本", (条) => { delete 条.审计版本; }],
    ["仅删摘要", (条) => { delete 条.审计摘要; }],
    ["版本和摘要都删", (条) => { delete 条.审计版本; delete 条.审计摘要; }],
  ];
  for (const [名, 改] of 变体们) {
    const { 开关, 环境 } = await 造现场("W");
    改JSON(账本路径(环境, "W"), (j) => 改(j.条们[0]));
    开关.发布 = false;
    await 扫(环境, 2, 80);
    断言阻塞(环境, "W", 名);
  }
});

test("可信暂存 v2 摘要损坏同样不得降级（不静默补算摘要）", async () => {
  const 变体们 = [
    ["暂存摘要空串", (暂) => { 暂.审计摘要 = ""; }],
    ["暂存摘要删除", (暂) => { delete 暂.审计摘要; }],
    ["暂存摘要数字", (暂) => { 暂.审计摘要 = 123; }],
    ["暂存版本未知", (暂) => { 暂.审计版本 = 9; }],
  ];
  for (const [名, 改] of 变体们) {
    const 库 = 建仓库();
    const 开关 = { 写账本: true };
    const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => e.操作 === "写账本" && 开关.写账本 });
    await 派单完成一轮(环境, "S");
    assert.equal(读状态(环境.队列, "S").阶段, "等待核查");
    改JSON(暂存路径(环境, "S"), 改);
    开关.写账本 = false;
    写人工解除(环境, "S", false);
    await 扫(环境, 3, 80);
    断言阻塞(环境, "S", 名);
    assert.equal(existsSync(账本路径(环境, "S")), false, 名);
  }
});

test("v2 对照：正常完整 / 正常截断 / 正常补采 都能结单（版本 2 记录）", async () => {
  {
    const { 开关, 环境 } = await 造现场("N1", { dirty: true });
    assert.equal(读JSON(账本路径(环境, "N1")).条们[0].审计版本, 2);
    开关.发布 = false;
    await 扫(环境, 2, 80);
    assert.equal(读状态(环境.队列, "N1").状态, "已完成");
  }
  {
    const 库 = 建仓库();
    writeFileSync(join(库.目录, "a.txt"), "很长的内容行，用来触发截断。\n".repeat(30), "utf8");
    const 环境 = 建环境({ worktree: 库.目录, maxPatchBytes: 16 });
    await 派单完成一轮(环境, "N2");
    assert.equal(读状态(环境.队列, "N2").状态, "已完成");
  }
  {
    const 库 = 建仓库();
    const 开关 = { 发布: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "N3");
    appendFileSync(join(环境.队列, "N3-diff.txt"), "\n乱改\n");
    await 扫(环境, 1, 80);
    写人工解除(环境, "N3", true);
    await 扫(环境, 1, 150);
    开关.发布 = false;
    await 扫(环境, 2, 80);
    assert.equal(读状态(环境.队列, "N3").阶段, "已结束");
    assert.equal(读状态(环境.队列, "N3").采集代次, 2);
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

test("跨进程：旧版 v1 摘要记录 → 新进程接管正常结单", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-x1-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-x1", worktree: 库.目录, 编号: "X1" };

  const 一 = await 跑完(起工人({ ...公共, 模式: "首采终态失败" }));
  assert.equal(一.阶段, "结单中");
  const 证据 = 读JSON(join(队列, "X1-证据.json"));
  const 账径 = join(管理目录, 采集账本文件名(队列, "X1", 读状态(队列, "X1").执行ID));
  改JSON(账径, (j) => { j.条们[0].审计摘要 = 历史v1审计摘要(证据); delete j.条们[0].审计版本; });

  const 工 = 起工人({ ...公共, 模式: "等待授权扫描", 期限毫秒: 1500 });
  let 绪 = null;
  for (let k = 0; k < 200 && !绪; k++) { await 睡(50); 绪 = 解析行们(工.输出()).find((x) => x.ready === true); }
  assert.ok(绪, "接管进程没就绪");
  const 状态 = 读状态(队列, "X1");
  writeFileSync(join(管理目录, "X1-解除阻塞.json"), JSON.stringify({
    编号: "X1", 操作人: "运维乙", 依据: "已核实会话停止", 原锁令牌: String(状态.锁令牌 ?? "").split(",")[0],
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: false,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  }), "utf8");
  const 末 = await 跑完(工);
  assert.notEqual(末.pid, 一.pid);
  assert.equal(末.阶段, "已结束");
  assert.equal(末.采集代次, 1);
});

test("跨进程：v2 摘要缺失 + 起始脏篡改 → 新进程接管仍阻塞", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-x2-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  writeFileSync(join(库.目录, "a.txt"), "PREEXISTING\n", "utf8");
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-x2", worktree: 库.目录, 编号: "X2" };

  const 一 = await 跑完(起工人({ ...公共, 模式: "首采终态失败" }));
  assert.equal(一.阶段, "结单中");
  assert.equal(读JSON(join(队列, "X2-证据.json")).起始脏, true);
  const 账径 = join(管理目录, 采集账本文件名(队列, "X2", 读状态(队列, "X2").执行ID));
  改JSON(账径, (j) => { delete j.条们[0].审计摘要; });
  改JSON(join(队列, "X2-证据.json"), (j) => { j.起始脏 = false; });

  const 工 = 起工人({ ...公共, 模式: "等待授权扫描", 期限毫秒: 1500 });
  let 绪 = null;
  for (let k = 0; k < 200 && !绪; k++) { await 睡(50); 绪 = 解析行们(工.输出()).find((x) => x.ready === true); }
  assert.ok(绪, "接管进程没就绪");
  const 状态 = 读状态(队列, "X2");
  writeFileSync(join(管理目录, "X2-解除阻塞.json"), JSON.stringify({
    编号: "X2", 操作人: "运维乙", 依据: "已核实会话停止", 原锁令牌: String(状态.锁令牌 ?? "").split(",")[0],
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: false,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  }), "utf8");
  const 末 = await 跑完(工);
  assert.notEqual(末.pid, 一.pid);
  assert.notEqual(末.阶段, "已结束");
  assert.equal(末.锁数, 2);
  assert.equal(读JSON(join(队列, "X2-证据.json")).起始脏, false);
});

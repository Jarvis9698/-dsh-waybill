import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, appendFileSync, readFileSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数,
  记临时目录, 人工解除决定文件名, 采集账本文件名, 采集暂存文件名, 算审计摘要 } from "./helpers.mjs";

const sha = (t) => createHash("sha256").update(t, "utf8").digest("hex");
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
/** 造「完整第 1 代 + 发布失败（结单中）」的现场；dirty=true 时派单前就有未提交改动 */
async function 造完整现场(编号, 选项 = {}) {
  const 库 = 建仓库();
  if (选项.dirty) writeFileSync(join(库.目录, "a.txt"), "PREEXISTING\n", "utf8");
  if (选项.大补丁) writeFileSync(join(库.目录, "a.txt"), "很长的内容行，用来触发截断。\n".repeat(30), "utf8");
  const 开关 = { 发布: true };
  const 环境 = 建环境({ worktree: 库.目录, maxPatchBytes: 选项.maxPatchBytes,
    故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, 编号);
  return { 库, 开关, 环境 };
}
/** 造「第 2 代补采已落盘（发布失败 → 结单中）」的现场 */
async function 造补采现场(编号) {
  const 库 = 建仓库();
  const 开关 = { 发布: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, 编号);
  appendFileSync(join(环境.队列, 编号 + "-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  写人工解除(环境, 编号, true);
  await 扫(环境, 1, 150);
  assert.equal(读JSON(join(环境.队列, 编号 + "-证据.json")).采集代次, 2);
  return { 库, 开关, 环境 };
}

test("A 起始脏被改成 false（工作区本来就脏）→ 受损阻塞", async () => {
  const { 开关, 环境 } = await 造完整现场("A", { dirty: true });
  assert.equal(读JSON(join(环境.队列, "A-证据.json")).起始脏, true);
  改JSON(join(环境.队列, "A-证据.json"), (j) => { j.起始脏 = false; });
  开关.发布 = false;
  await 扫(环境, 2, 80);
  断言阻塞(环境, "A", "A");
});

test("B 起始脏被改成字符串 / 数字 → 类型非法阻塞", async () => {
  for (const 值 of ["false", 0]) {
    const { 开关, 环境 } = await 造完整现场("B", { dirty: true });
    改JSON(join(环境.队列, "B-证据.json"), (j) => { j.起始脏 = 值; });
    开关.发布 = false;
    await 扫(环境, 2, 80);
    断言阻塞(环境, "B", "B " + String(值));
  }
});

test("C/D/E 补采原因 / 补采时间 / 补采可信度被改写 → 受损阻塞", async () => {
  const 变体们 = [
    ["C 补采原因", (j) => { j.补采原因 = "另一个不实的补采原因"; }],
    ["D 补采时间", (j) => { j.补采时间 = new Date(Date.parse(j.时间) + 90000).toISOString(); }],
    ["E 补采可信度", (j) => { j.补采可信度 = "低：模拟改写"; }],
  ];
  for (const [名, 改] of 变体们) {
    const { 开关, 环境 } = await 造补采现场("P");
    改JSON(join(环境.队列, "P-证据.json"), 改);
    开关.发布 = false;
    await 扫(环境, 2, 80);
    断言阻塞(环境, "P", 名);
  }
});

test("F/G 布尔字段：原始证据补采改字符串、凭证补采缺失/数字/字符串、双改 true", async () => {
  const 变体们 = [
    ["F 证据补采改字符串", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { j.补采 = "true"; })],
    ["G1 凭证补采缺失", (q, a) => 改JSON(join(q, a + "-证据凭证.json"), (j) => { delete j.补采; })],
    ["G2 凭证补采改数字1", (q, a) => 改JSON(join(q, a + "-证据凭证.json"), (j) => { j.补采 = 1; })],
    ["G3 凭证补采改字符串", (q, a) => 改JSON(join(q, a + "-证据凭证.json"), (j) => { j.补采 = "true"; })],
    ["G4 证据与凭证都改字符串true", (q, a) => {
      改JSON(join(q, a + "-证据.json"), (j) => { j.补采 = "true"; });
      改JSON(join(q, a + "-证据凭证.json"), (j) => { j.补采 = "true"; });
    }],
  ];
  for (const [名, 改] of 变体们) {
    const { 开关, 环境 } = await 造完整现场("G");
    改(环境.队列, "G");
    开关.发布 = false;
    await 扫(环境, 2, 80);
    断言阻塞(环境, "G", 名);
  }
});

test("H 真实截断交付：凭证的证据完整被改成字符串 \"true\" → 阻塞", async () => {
  const { 开关, 环境 } = await 造完整现场("H", { 大补丁: true, maxPatchBytes: 16 });
  assert.equal(读JSON(join(环境.队列, "H-证据.json")).证据完整, false);
  assert.equal(读JSON(join(环境.队列, "H-证据凭证.json")).证据完整, false);
  改JSON(join(环境.队列, "H-证据凭证.json"), (j) => { j.证据完整 = "true"; });
  开关.发布 = false;
  await 扫(环境, 2, 80);
  断言阻塞(环境, "H", "H");
});

test("I 可信暂存尚未入账时改队列审计字段 → 阻塞且不得污染账本", async () => {
  // I1：首次账本写失败（起始脏被改）
  {
    const 库 = 建仓库();
    writeFileSync(join(库.目录, "a.txt"), "PREEXISTING\n", "utf8");
    const 开关 = { 写账本: true };
    const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => e.操作 === "写账本" && 开关.写账本 });
    await 派单完成一轮(环境, "I1");
    assert.equal(读状态(环境.队列, "I1").阶段, "等待核查");
    const 原审计 = 读JSON(暂存路径(环境, "I1")).审计摘要;
    改JSON(join(环境.队列, "I1-证据.json"), (j) => { j.起始脏 = false; });
    开关.写账本 = false;
    写人工解除(环境, "I1", false);
    await 扫(环境, 3, 80);
    断言阻塞(环境, "I1", "I1");
    assert.equal(existsSync(账本路径(环境, "I1")), false);
    assert.equal(读JSON(暂存路径(环境, "I1")).审计摘要, 原审计);
  }
  // I2：第 2 代账本写失败（补采原因被改）
  {
    const 库 = 建仓库();
    const 开关 = { 发布: true, 写账本: false };
    const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
      if (e.操作 === "写状态" && e.阶段 === "已结束" && 开关.发布) return true;
      if (e.操作 === "写账本" && 开关.写账本) return true;
      return false;
    } });
    await 派单完成一轮(环境, "I2");
    appendFileSync(join(环境.队列, "I2-diff.txt"), "\n乱改\n");
    await 扫(环境, 1, 80);
    开关.写账本 = true;
    写人工解除(环境, "I2", true);
    await 扫(环境, 1, 150);
    const 原审计 = 读JSON(暂存路径(环境, "I2")).审计摘要;
    改JSON(join(环境.队列, "I2-证据.json"), (j) => { j.补采原因 = "不实的补采原因"; });
    开关.写账本 = false; 开关.发布 = false;
    写人工解除(环境, "I2", false);
    await 扫(环境, 3, 80);
    断言阻塞(环境, "I2", "I2");
    assert.equal(读JSON(账本路径(环境, "I2")).最近代次, 1);
    assert.equal(读JSON(暂存路径(环境, "I2")).审计摘要, 原审计);
  }
});

test("表驱动：稳定审计字段被改值 / 删除 → 均受损阻塞", async () => {
  const 字段们 = [
    ["endSha", "f".repeat(40)],
    ["分支", "其他分支"],
    ["起始脏", false],
    ["提交数", 99],
    ["补丁字节", 999999],
    ["未跟踪数", 7],
    ["收敛", "被改过的收敛"],
    ["交付记录已写", false],
  ];
  for (const [字段, 新值] of 字段们) {
    for (const 操作 of ["改值", "删除"]) {
      const { 开关, 环境 } = await 造完整现场("T", { dirty: true });
      改JSON(join(环境.队列, "T-证据.json"), (j) => {
        if (操作 === "改值") j[字段] = 新值; else delete j[字段];
      });
      开关.发布 = false;
      await 扫(环境, 2, 80);
      断言阻塞(环境, "T", 字段 + "/" + 操作);
    }
  }
});

test("表驱动：补采审计字段被改值 / 删除 → 均受损阻塞", async () => {
  const 字段们 = [
    ["补采原因", "改过的原因"],
    ["补采来源", "自动采集"],
    ["补采可信度", "低：改过的可信度"],
    ["补采原代次", 88],
    ["补采原摘要", "0".repeat(64)],
    ["补采原字节", 12345],
  ];
  for (const [字段, 新值] of 字段们) {
    for (const 操作 of ["改值", "删除"]) {
      const { 开关, 环境 } = await 造补采现场("P");
      改JSON(join(环境.队列, "P-证据.json"), (j) => {
        if (操作 === "改值") j[字段] = 新值; else delete j[字段];
      });
      开关.发布 = false;
      await 扫(环境, 2, 80);
      断言阻塞(环境, "P", 字段 + "/" + 操作);
    }
  }
});

// —— 独立的历史（v1）审计摘要参考实现：故意不调用 lib 的算审计摘要，用于验证真实旧记录兼容 ——
function 历史v1审计摘要(证) {
  const 实数或空 = (x) => (typeof x === "boolean" ? x : null);
  const 路径 = (原始) => {
    try { return realpathSync.native(String(原始 ?? "")); } catch { return String(原始 ?? ""); }
  };
  let 工作 = 路径(证?.工作区).replace(/\\/g, "/").replace(/\/+$/, "");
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
    证据完整: 实数或空(证?.证据完整),
    不完整类别: 证?.不完整类别 ?? null,
    补丁截断: 实数或空(证?.补丁截断),
    采集失败项: Array.isArray(证?.采集失败项) && 证.采集失败项.every((x) => typeof x === "string")
      ? 证.采集失败项.slice() : null,
    diff摘要: 证?.diff摘要 ?? null,
    diff字节: 证?.diff字节 ?? null,
    补采: 证?.补采 === true,
  };
  const 键们 = ["编号", "执行ID", "执行生命周期", "工作区", "startSha", "endSha", "分支",
    "采集代次", "时间", "证据完整", "不完整类别", "补丁截断", "采集失败项", "diff摘要", "diff字节", "补采"];
  return sha(键们.map((k) => k + "=" + JSON.stringify(字段[k] ?? null)).join("\n"));
}

test("K 审计摘要版本规则：真旧版 v1 摘要（独立参考实现）认；删版本不绕过；缺摘要不降级", async () => {
  // K1：账本条目换成「真实旧版」摘要（独立参考算法 + 删版本号）→ 旧记录兼容，仍可结单
  {
    const { 开关, 环境 } = await 造完整现场("K1", { dirty: true });
    const 证据 = 读JSON(join(环境.队列, "K1-证据.json"));
    const 账径 = 账本路径(环境, "K1");
    const 旧 = 读JSON(账径);
    改JSON(账径, (j) => {
      j.条们[0].审计摘要 = 历史v1审计摘要(证据);
      delete j.条们[0].审计版本;
    });
    assert.equal(旧.条们[0].审计版本, 2);
    开关.发布 = false;
    await 扫(环境, 2, 80);
    assert.equal(读状态(环境.队列, "K1").阶段, "已结束");
  }
  // K2：只删审计版本号（保留 v2 摘要）→ 不能绕过，阻塞
  {
    const { 开关, 环境 } = await 造完整现场("K2");
    const 账径 = 账本路径(环境, "K2");
    改JSON(账径, (j) => { delete j.条们[0].审计版本; });
    开关.发布 = false;
    await 扫(环境, 2, 80);
    断言阻塞(环境, "K2", "K2");
  }
  // K3：版本号 + 摘要一起删 → 无法区分真实旧记录与损坏记录 → 保守阻塞（不再走逐字段降级）
  {
    const { 开关, 环境 } = await 造完整现场("K3");
    const 账径 = 账本路径(环境, "K3");
    改JSON(账径, (j) => { delete j.条们[0].审计版本; delete j.条们[0].审计摘要; });
    开关.发布 = false;
    await 扫(环境, 2, 80);
    断言阻塞(环境, "K3", "K3");
  }
  // K4：连完整性字段也删掉 → 受损阻塞
  {
    const { 开关, 环境 } = await 造完整现场("K4");
    const 账径 = 账本路径(环境, "K4");
    改JSON(账径, (j) => {
      delete j.条们[0].审计版本; delete j.条们[0].审计摘要;
      delete j.条们[0].完整; delete j.条们[0].类别; delete j.条们[0].截断; delete j.条们[0].失败项;
    });
    开关.发布 = false;
    await 扫(环境, 2, 80);
    断言阻塞(环境, "K4", "K4");
  }
});

test("L 对照组：正常完整 / 合法截断 / 合法补采 仍能正常结单", async () => {
  {
    const { 开关, 环境 } = await 造完整现场("L1", { dirty: true });
    开关.发布 = false;
    await 扫(环境, 2, 80);
    assert.equal(读状态(环境.队列, "L1").阶段, "已结束");
    assert.equal(读状态(环境.队列, "L1").状态, "已完成");
  }
  {
    const 库 = 建仓库();
    writeFileSync(join(库.目录, "a.txt"), "很长的内容行，用来触发截断。\n".repeat(30), "utf8");
    const 环境 = 建环境({ worktree: 库.目录, maxPatchBytes: 16 });
    await 派单完成一轮(环境, "L2");
    assert.equal(读状态(环境.队列, "L2").状态, "已完成");
    assert.equal(读JSON(join(环境.队列, "L2-证据.json")).补丁截断, true);
  }
  {
    const { 开关, 环境 } = await 造补采现场("L3");
    开关.发布 = false;
    await 扫(环境, 2, 80);
    assert.equal(读状态(环境.队列, "L3").阶段, "已结束");
    assert.equal(读状态(环境.队列, "L3").采集代次, 2);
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

test("J 跨进程：起始脏被改 → 新进程接管仍判定受损阻塞", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-j16-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  writeFileSync(join(库.目录, "a.txt"), "PREEXISTING\n", "utf8");
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-j16", worktree: 库.目录, 编号: "J16" };

  const 一 = await 跑完(起工人({ ...公共, 模式: "首采终态失败" }));
  assert.equal(一.阶段, "结单中");
  assert.equal(读JSON(join(队列, "J16-证据.json")).起始脏, true);
  改JSON(join(队列, "J16-证据.json"), (j) => { j.起始脏 = false; });

  const 工 = 起工人({ ...公共, 模式: "等待授权扫描", 期限毫秒: 1500 });
  let 绪 = null;
  for (let k = 0; k < 200 && !绪; k++) { await 睡(50); 绪 = 解析行们(工.输出()).find((x) => x.ready === true); }
  assert.ok(绪, "接管进程没就绪");
  const 状态 = 读状态(队列, "J16");
  writeFileSync(join(管理目录, "J16-解除阻塞.json"), JSON.stringify({
    编号: "J16", 操作人: "运维乙", 依据: "已核实会话停止", 原锁令牌: String(状态.锁令牌 ?? "").split(",")[0],
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: false,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  }), "utf8");
  const 末 = await 跑完(工);
  assert.notEqual(末.pid, 一.pid);
  assert.notEqual(末.阶段, "已结束");
  assert.equal(末.锁数, 2);
});

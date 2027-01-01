import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, appendFileSync, readFileSync, writeFileSync, rmSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数,
  记临时目录, 采集账本文件名, 采集暂存文件名, 采集意图文件名 } from "./helpers.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 工人 = join(此处, "跨进程账本工人.mjs");
const 仓库根 = join(此处, "..");
const sha = (t) => createHash("sha256").update(t, "utf8").digest("hex");

/** 独立的历史（v1）审计摘要参考实现（不复用 lib 的算审计摘要）。 */
function 历史v1审计摘要(证) {
  const 布尔或空 = (x) => (typeof x === "boolean" ? x : null);
  let 工作;
  try { 工作 = realpathSync.native(String(证?.工作区 ?? "")); } catch { 工作 = String(证?.工作区 ?? ""); }
  工作 = 工作.replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") 工作 = 工作.toLowerCase();
  const 字段 = {
    编号: 证?.编号 ?? null, 执行ID: 证?.执行ID ?? null, 执行生命周期: 证?.执行生命周期 ?? null,
    工作区: 工作, startSha: 证?.startSha ?? null, endSha: 证?.endSha ?? null, 分支: 证?.分支 ?? null,
    采集代次: Number.isInteger(证?.采集代次) ? 证.采集代次 : null, 时间: 证?.时间 ?? null,
    证据完整: 布尔或空(证?.证据完整), 不完整类别: 证?.不完整类别 ?? null,
    补丁截断: 布尔或空(证?.补丁截断),
    采集失败项: Array.isArray(证?.采集失败项) && 证.采集失败项.every((x) => typeof x === "string")
      ? 证.采集失败项.slice() : null,
    diff摘要: 证?.diff摘要 ?? null, diff字节: 证?.diff字节 ?? null, 补采: 证?.补采 === true,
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
const 意图路径 = (环境, 编号) => join(环境.管理目录, 采集意图文件名(环境.队列, 编号, 读状态(环境.队列, 编号).执行ID));
const 改JSON = (路径, 改) => { const j = JSON.parse(readFileSync(路径, "utf8")); 改(j); writeFileSync(路径, JSON.stringify(j), "utf8"); };

/** 首采账本写失败现场 → 返回环境与原始快照 */
async function 造账本失败现场(编号, 选项 = {}) {
  const 库 = 建仓库();
  if (选项.dirty) writeFileSync(join(库.目录, "a.txt"), "PREEXISTING\n", "utf8");
  const 开关 = { 写账本: true };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => e.操作 === "写账本" && 开关.写账本 });
  await 派单完成一轮(环境, 编号);
  assert.equal(读状态(环境.队列, 编号).阶段, "等待核查");
  const 快照 = {
    临时摘要: 读JSON(暂存路径(环境, 编号)).审计摘要,
    diff: readFileSync(join(环境.队列, 编号 + "-diff.txt"), "utf8"),
    证据: readFileSync(join(环境.队列, 编号 + "-证据.json"), "utf8"),
  };
  return { 库, 开关, 环境, 快照 };
}
/** 断言未被错误写入/清理：账本未建、暂存与摘要原样、意图仍在、diff 未变、锁未放、未投递 */
function 断言原样保留(环境, 编号, 快照, 名) {
  const 状态 = 读状态(环境.队列, 编号);
  assert.equal(状态.工作区可接单, false, 名);
  assert.equal(状态.需要人工核查, true, 名);
  assert.notEqual(状态.阶段, "已结束", 名);
  assert.equal(任务锁数(环境), 2, 名);
  assert.equal(existsSync(账本路径(环境, 编号)), false, 名 + "：不得创建账本");
  assert.equal(existsSync(暂存路径(环境, 编号)), true, 名 + "：暂存不得清理");
  assert.equal(读JSON(暂存路径(环境, 编号)).审计摘要, 快照.临时摘要, 名 + "：暂存原摘要不得改写");
  assert.equal(existsSync(意图路径(环境, 编号)), true, 名 + "：采集意图仍在");
  assert.equal(readFileSync(join(环境.队列, 编号 + "-diff.txt"), "utf8"), 快照.diff, 名 + "：原始 diff 不得被替换");
  assert.equal(环境.计数.followup, 1, 名 + "：不得投递下一任务");
}

test("1 首采账本写失败，仅暂存原件「分支」被改 → 阻塞且原样保留", async () => {
  const { 开关, 环境, 快照 } = await 造账本失败现场("Z1");
  改JSON(暂存路径(环境, "Z1"), (j) => { j.证据.分支 = "wrong"; });
  开关.写账本 = false;
  写人工解除(环境, "Z1", false);
  await 扫(环境, 3, 80);
  断言原样保留(环境, "Z1", 快照, "Z1");
});

test("2 首采账本写失败，仅暂存原件「起始脏」true→false → 阻塞且原样保留", async () => {
  const { 开关, 环境, 快照 } = await 造账本失败现场("Z2", { dirty: true });
  assert.equal(读JSON(暂存路径(环境, "Z2")).证据.起始脏, true);
  改JSON(暂存路径(环境, "Z2"), (j) => { j.证据.起始脏 = false; });
  开关.写账本 = false;
  写人工解除(环境, "Z2", false);
  await 扫(环境, 3, 80);
  断言原样保留(环境, "Z2", 快照, "Z2");
});

test("3 首采账本写失败，暂存原件布尔字段类型非法 → 阻塞且原样保留", async () => {
  for (const [名, 改] of [
    ["起始脏字符串", (j) => { j.证据.起始脏 = "false"; }],
    ["证据完整字符串", (j) => { j.证据.证据完整 = "true"; }],
  ]) {
    const { 开关, 环境, 快照 } = await 造账本失败现场("Z3", { dirty: true });
    改JSON(暂存路径(环境, "Z3"), 改);
    开关.写账本 = false;
    写人工解除(环境, "Z3", false);
    await 扫(环境, 3, 80);
    断言原样保留(环境, "Z3", 快照, "Z3/" + 名);
  }
});

test("4 第 2 代补采账本写失败，暂存原件被改 → 阻塞，账本停在第 1 代", async () => {
  const 库 = 建仓库();
  const 开关 = { 发布: true, 写账本: false };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
    if (e.操作 === "写状态" && e.阶段 === "已结束" && 开关.发布) return true;
    if (e.操作 === "写账本" && 开关.写账本) return true;
    return false;
  } });
  await 派单完成一轮(环境, "Z4");
  appendFileSync(join(环境.队列, "Z4-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  开关.写账本 = true;
  写人工解除(环境, "Z4", true);
  await 扫(环境, 1, 150);
  assert.equal(读JSON(join(环境.队列, "Z4-证据.json")).采集代次, 2);
  const 原摘要 = 读JSON(暂存路径(环境, "Z4")).审计摘要;
  const 原diff = readFileSync(join(环境.队列, "Z4-diff.txt"), "utf8");

  开关.写账本 = false; 开关.发布 = false;
  改JSON(暂存路径(环境, "Z4"), (j) => { j.证据.分支 = "wrong2"; });
  写人工解除(环境, "Z4", false);
  await 扫(环境, 3, 80);
  const 状态 = 读状态(环境.队列, "Z4");
  assert.notEqual(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, false);
  assert.equal(任务锁数(环境), 2);
  assert.equal(读JSON(账本路径(环境, "Z4")).最近代次, 1);              // 补采不得追加新代次
  assert.equal(读JSON(暂存路径(环境, "Z4")).审计摘要, 原摘要);
  assert.equal(readFileSync(join(环境.队列, "Z4-diff.txt"), "utf8"), 原diff);
});

test("6 v1 旧版暂存的「分支」被改（v1 摘要覆盖的字段）→ 阻塞且原样保留", async () => {
  const { 开关, 环境, 快照 } = await 造账本失败现场("Z6");
  改JSON(暂存路径(环境, "Z6"), (j) => {
    j.审计摘要 = 历史v1审计摘要(j.证据);
    delete j.审计版本;
  });
  const v1摘要 = 读JSON(暂存路径(环境, "Z6")).审计摘要;
  改JSON(暂存路径(环境, "Z6"), (j) => { j.证据.分支 = "wrong"; });
  开关.写账本 = false;
  写人工解除(环境, "Z6", false);
  await 扫(环境, 3, 80);
  断言原样保留(环境, "Z6", { ...快照, 临时摘要: v1摘要 }, "Z6");
});

test("7 首次阻塞后把队列证据也改成错误暂存内容，再确认停止（不授权补采）→ 仍阻塞", async () => {
  const { 开关, 环境, 快照 } = await 造账本失败现场("Z7");
  改JSON(暂存路径(环境, "Z7"), (j) => { j.证据.分支 = "wrong"; });
  开关.写账本 = false;
  写人工解除(环境, "Z7", false);
  await 扫(环境, 3, 80);
  assert.notEqual(读状态(环境.队列, "Z7").阶段, "已结束");

  改JSON(join(环境.队列, "Z7-证据.json"), (j) => { j.分支 = "wrong"; });   // 队列证据同步改成同错值
  写人工解除(环境, "Z7", false);
  await 扫(环境, 3, 80);
  断言原样保留(环境, "Z7", 快照, "Z7-二次");
});

test("8 对照组：正常 v2 暂存恢复、正常 v1 暂存恢复都成功", async () => {
  {
    const { 开关, 环境 } = await 造账本失败现场("Z8");
    开关.写账本 = false;
    写人工解除(环境, "Z8", false);
    await 扫(环境, 3, 90);
    assert.equal(读状态(环境.队列, "Z8").阶段, "已结束");
    assert.equal(读JSON(账本路径(环境, "Z8")).最近代次, 1);
  }
  {
    const { 开关, 环境 } = await 造账本失败现场("Z8V");
    改JSON(暂存路径(环境, "Z8V"), (j) => {
      j.审计摘要 = 历史v1审计摘要(j.证据);
      delete j.审计版本;
    });
    开关.写账本 = false;
    写人工解除(环境, "Z8V", false);
    await 扫(环境, 3, 90);
    assert.equal(读状态(环境.队列, "Z8V").阶段, "已结束");
    const 条 = 读JSON(账本路径(环境, "Z8V")).条们[0];
    assert.equal(条.审计版本, 2);              // 旧版暂存恢复后按 v2 正式入账
    assert.equal(条.代次, 1);
  }
});

test("9/10 队列证据缺失：暂存合法可恢复；暂存损坏不得恢复", async () => {
  // 9：暂存合法 → 按暂存原件恢复队列证据并结单
  {
    const { 开关, 环境, 快照 } = await 造账本失败现场("Z9");
    const 暂证 = 读JSON(暂存路径(环境, "Z9")).证据;
    rmSync(join(环境.队列, "Z9-证据.json"));
    开关.写账本 = false;
    写人工解除(环境, "Z9", false);
    await 扫(环境, 3, 90);
    assert.equal(读状态(环境.队列, "Z9").阶段, "已结束");
    assert.deepEqual(读JSON(join(环境.队列, "Z9-证据.json")), 暂证);
    assert.equal(读JSON(账本路径(环境, "Z9")).最近代次, 1);
  }
  // 10：暂存损坏 + 队列证据缺失 → 不得恢复
  {
    const { 开关, 环境, 快照 } = await 造账本失败现场("ZA");
    rmSync(join(环境.队列, "ZA-证据.json"));
    改JSON(暂存路径(环境, "ZA"), (j) => { j.证据.分支 = "wrong"; });
    开关.写账本 = false;
    写人工解除(环境, "ZA", false);
    await 扫(环境, 3, 80);
    断言原样保留(环境, "ZA", 快照, "ZA");
    assert.equal(existsSync(join(环境.队列, "ZA-证据.json")), false, "不得把损坏的暂存原件写回队列");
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

test("5 跨进程：首采账本写失败 + 暂存原件被改 → 新进程接管仍阻塞且原样保留", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-z5-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-z5", worktree: 库.目录, 编号: "Z5" };

  const 一 = await 跑完(起工人({ ...公共, 模式: "首采账本失败" }));
  assert.equal(一.阶段, "等待核查");
  const 暂径 = join(管理目录, 采集暂存文件名(队列, "Z5", 读状态(队列, "Z5").执行ID));
  const 原摘要 = 读JSON(暂径).审计摘要;
  const 原diff = readFileSync(join(队列, "Z5-diff.txt"), "utf8");
  改JSON(暂径, (j) => { j.证据.分支 = "wrong"; });

  const 工 = 起工人({ ...公共, 模式: "等待授权扫描", 期限毫秒: 1500 });
  let 绪 = null;
  for (let k = 0; k < 200 && !绪; k++) { await 睡(50); 绪 = 解析行们(工.输出()).find((x) => x.ready === true); }
  assert.ok(绪, "接管进程没就绪");
  const 状态 = 读状态(队列, "Z5");
  writeFileSync(join(管理目录, "Z5-解除阻塞.json"), JSON.stringify({
    编号: "Z5", 操作人: "运维乙", 依据: "已核实会话停止", 原锁令牌: String(状态.锁令牌 ?? "").split(",")[0],
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: false,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  }), "utf8");
  const 末 = await 跑完(工);
  assert.notEqual(末.pid, 一.pid);
  assert.notEqual(末.阶段, "已结束");
  assert.equal(末.锁数, 2);
  assert.equal(existsSync(join(管理目录, 采集账本文件名(队列, "Z5", 读状态(队列, "Z5").执行ID))), false);
  assert.equal(读JSON(暂径).审计摘要, 原摘要);
  assert.equal(readFileSync(join(队列, "Z5-diff.txt"), "utf8"), 原diff);
});

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, appendFileSync, readFileSync, writeFileSync, rmSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数,
  记临时目录, 人工解除决定文件名, 采集账本文件名, 采集意图文件名 } from "./helpers.mjs";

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
const 意图路径 = (环境, 编号) => join(环境.管理目录, 采集意图文件名(环境.队列, 编号, 读状态(环境.队列, 编号).执行ID));
const 改JSON = (路径, 改) => { const j = JSON.parse(readFileSync(路径, "utf8")); 改(j); writeFileSync(路径, JSON.stringify(j), "utf8"); };

test("A 首次账本写失败、三件套完整、只确认停止 → 安全补记账本并复用原成果（不混入 LATER）", async () => {
  const 库 = 建仓库();
  const 开关 = { 写账本: true };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => e.操作 === "写账本" && 开关.写账本 });
  await 派单完成一轮(环境, "A1");
  const 中间 = 读状态(环境.队列, "A1");
  assert.equal(中间.阶段, "等待核查");
  assert.equal(中间.采集进度, null);
  assert.equal(existsSync(账本路径(环境, "A1")), false);
  assert.equal(existsSync(意图路径(环境, "A1")), true);            // 采集意图还在
  const 首证据 = 读JSON(join(环境.队列, "A1-证据.json"));
  assert.equal(首证据.采集代次, 1);
  assert.notEqual(首证据.补采, true);
  const 首摘要 = 首证据.diff摘要;

  写请求(环境.队列, "A1-B", "下一个");
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  开关.写账本 = false;
  写人工解除(环境, "A1", false);                                   // 只确认停止
  await 扫(环境, 2, 90);

  const 状态 = 读状态(环境.队列, "A1");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.采集代次, 1);
  assert.equal(状态.采集进度, "已采集");
  const 账本 = 读JSON(账本路径(环境, "A1"));
  assert.equal(账本.最近代次, 1);
  assert.deepEqual(账本.条们.map((x) => x.代次), [1]);
  assert.equal(账本.条们[0].补采, false);
  const 证据 = 读JSON(join(环境.队列, "A1-证据.json"));
  assert.equal(证据.diff摘要, 首摘要);                               // 原成果，没重采（没有 LATER）
  assert.notEqual(证据.补采, true);
  assert.equal(existsSync(意图路径(环境, "A1")), false);              // 账本提交后意图清掉
  assert.equal(环境.计数.followup, 2);                              // A + 收尾后放行的 B
  assert.equal(读状态(环境.队列, "A1-B").状态, "执行中");             // 锁已经转给 B
});

test("B/E 首次账本写失败、三件套全丢、只确认停止 → 从可信暂存恢复原始成果（不重采、无 LATER）", async () => {
  const 库 = 建仓库();
  const 开关 = { 写账本: true };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => e.操作 === "写账本" && 开关.写账本 });
  await 派单完成一轮(环境, "B1");
  assert.equal(读状态(环境.队列, "B1").阶段, "等待核查");
  const 首摘要 = 读JSON(join(环境.队列, "B1-证据.json")).diff摘要;

  rmSync(join(环境.队列, "B1-diff.txt"));
  rmSync(join(环境.队列, "B1-证据.json"));
  rmSync(join(环境.队列, "B1-证据凭证.json"));
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  写请求(环境.队列, "B1-B", "下一个");
  开关.写账本 = false;
  写人工解除(环境, "B1", false);                     // 只确认停止
  await 扫(环境, 3, 80);

  const 状态 = 读状态(环境.队列, "B1");
  assert.equal(状态.阶段, "已结束");                  // 可信暂存里有原件 → 恢复原始成果后结单
  assert.equal(状态.采集代次, 1);
  const 证据 = 读JSON(join(环境.队列, "B1-证据.json"));
  assert.equal(证据.diff摘要, 首摘要);                // 恢复的是原始交付，不是 LATER
  assert.notEqual(证据.补采, true);
  assert.deepEqual(读JSON(账本路径(环境, "B1")).条们.map((x) => x.代次), [1]);
  assert.equal(环境.计数.followup, 2);

  写人工解除(环境, "B1", true);                      // 已经结单，不会再补采
  await 扫(环境, 2, 60);
  assert.equal(读状态(环境.队列, "B1").采集代次, 1);
  assert.equal(读JSON(join(环境.队列, "B1-证据.json")).diff摘要, 首摘要);
});

test("C 首次账本写失败 + 证据/凭证各读取失败一次（只确认停止）→ 不重采，恢复读取后补记结单", async () => {
  const 库 = 建仓库();
  const 开关 = { 写账本: true };
  const 读故障 = { 证: 0, 凭: 0 };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
    if (e.操作 === "写账本" && 开关.写账本) return true;
    if (e.操作 === "读管理") {
      const p = String(e.路径);
      if (p.endsWith("C1-证据.json") && 读故障.证 > 0) { 读故障.证 -= 1; return true; }
      if (p.endsWith("C1-证据凭证.json") && 读故障.凭 > 0) { 读故障.凭 -= 1; return true; }
    }
    return false;
  } });
  await 派单完成一轮(环境, "C1");
  const 首摘要 = 读JSON(join(环境.队列, "C1-证据.json")).diff摘要;
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  开关.写账本 = false;
  读故障.证 = 1; 读故障.凭 = 1;
  写人工解除(环境, "C1", false);
  写人工解除(环境, "C1", false);
  await 扫(环境, 1, 60);                                            // 证据/凭证都读失败 → 阻塞，不重采
  assert.equal(读状态(环境.队列, "C1").工作区可接单, false);
  assert.equal(读故障.证, 0);
  assert.equal(读故障.凭, 0);
  assert.equal(读JSON(join(环境.队列, "C1-证据.json")).diff摘要, 首摘要);   // 没重采（没有 LATER）
  assert.equal(existsSync(账本路径(环境, "C1")), false);
  写人工解除(环境, "C1", false);
  await 扫(环境, 2, 90);                                            // 读取恢复 → 补记账本 + 复用原成果
  const 状态 = 读状态(环境.队列, "C1");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.采集代次, 1);
  assert.equal(读JSON(join(环境.队列, "C1-证据.json")).diff摘要, 首摘要);
  assert.equal(读JSON(账本路径(环境, "C1")).最近代次, 1);
  assert.equal(环境.计数.followup, 1);
});

test("F 补记账本后终态写入失败一次 → 重试时核验结论一致，正常结单", async () => {
  const 库 = 建仓库();
  const 开关 = { 写账本: true, 发布: false };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
    if (e.操作 === "写账本" && 开关.写账本) return true;
    if (e.操作 === "写状态" && e.阶段 === "已结束" && 开关.发布) return true;
    return false;
  } });
  await 派单完成一轮(环境, "F1");
  const 首摘要 = 读JSON(join(环境.队列, "F1-证据.json")).diff摘要;
  开关.写账本 = false; 开关.发布 = true;
  写人工解除(环境, "F1", false);
  await 扫(环境, 1, 80);
  assert.notEqual(读状态(环境.队列, "F1").阶段, "已结束");
  assert.equal(读JSON(账本路径(环境, "F1")).最近代次, 1);           // 账本补记成功
  开关.发布 = false;
  await 扫(环境, 2, 80);
  assert.equal(读状态(环境.队列, "F1").阶段, "已结束");
  assert.equal(读JSON(join(环境.队列, "F1-证据.json")).diff摘要, 首摘要);
  assert.equal(读状态(环境.队列, "F1").采集代次, 1);
});

test("G 补采时账本写失败 + 重启：只补记第 2 代，旧授权不重复使用", async () => {
  const 库 = 建仓库();
  const 开关 = { 写账本: false, 发布: true };
  const 甲 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
    if (e.操作 === "写账本" && 开关.写账本) return true;
    if (e.操作 === "写状态" && e.阶段 === "已结束" && 开关.发布) return true;
    return false;
  } });
  await 派单完成一轮(甲, "G1");
  appendFileSync(join(甲.队列, "G1-diff.txt"), "\n乱改\n");
  await 扫(甲, 1, 80);
  开关.写账本 = true;
  写人工解除(甲, "G1", true);
  await 扫(甲, 1, 150);                                            // 第 2 代成果落盘，账本写失败
  assert.equal(读状态(甲.队列, "G1").采集代次, 1);
  assert.equal(读JSON(join(甲.队列, "G1-证据.json")).采集代次, 2);
  assert.equal(读JSON(账本路径(甲, "G1")).最近代次, 1);
  assert.equal(读JSON(join(甲.管理目录, 人工解除决定文件名(甲.队列, "G1"))).补采已占用, true);

  开关.写账本 = false; 开关.发布 = false;
  甲.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录 });
  await 扫(乙, 2, 90);

  const 状态 = 读状态(甲.队列, "G1");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.采集代次, 2);
  const 账本 = 读JSON(账本路径(甲, "G1"));
  assert.deepEqual(账本.条们.map((x) => x.代次), [1, 2]);
  assert.equal(账本.条们[1].补采, true);
  const 证据 = 读JSON(join(甲.队列, "G1-证据.json"));
  assert.equal(证据.补采, true);
  assert.equal(证据.补采原代次, 1);
  await 扫(乙, 2, 60);
  assert.equal(读JSON(join(甲.队列, "G1-证据.json")).采集代次, 2);   // 没有第 3 代
  assert.equal(读JSON(账本路径(甲, "G1")).最近代次, 2);
});

test("H 补采可信度 / 来源 / 时间语义非法 → 受损阻塞（3 个变体）", async () => {
  const 变体们 = [
    ["补采可信度改成高", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { j.补采可信度 = "高：原始交付"; })],
    ["补采来源改成自动", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { j.补采来源 = "自动采集，未经人工确认"; })],
    ["补采时间非法", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { j.补采时间 = "not-a-timestamp"; })],
  ];
  for (const [名, 改] of 变体们) {
    const 库 = 建仓库();
    const 开关 = { 发布: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "H1");
    appendFileSync(join(环境.队列, "H1-diff.txt"), "\n乱改\n");
    await 扫(环境, 1, 80);
    写人工解除(环境, "H1", true);
    await 扫(环境, 1, 150);
    assert.equal(读JSON(join(环境.队列, "H1-证据.json")).采集代次, 2, 名);
    改(环境.队列, "H1");
    开关.发布 = false;
    await 扫(环境, 2, 80);
    const 状态 = 读状态(环境.队列, "H1");
    assert.equal(状态.工作区可接单, false, 名);
    assert.equal(状态.需要人工核查, true, 名);
    assert.notEqual(状态.阶段, "已结束", 名);
    assert.equal(任务锁数(环境), 2, 名);
  }
});

test("I 对照组：正常首次采集 / 正常补采 / 连续两代恢复仍能正确结单", async () => {
  const 库 = 建仓库();
  const 开关 = { 发布: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.发布 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "I1");
  assert.equal(读JSON(账本路径(环境, "I1")).最近代次, 1);
  appendFileSync(join(环境.队列, "I1-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  写人工解除(环境, "I1", true);
  await 扫(环境, 1, 150);
  assert.equal(读JSON(join(环境.队列, "I1-证据.json")).采集代次, 2);
  开关.发布 = false;
  await 扫(环境, 2, 80);
  const 状态 = 读状态(环境.队列, "I1");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.采集代次, 2);
  assert.deepEqual(读JSON(账本路径(环境, "I1")).条们.map((x) => x.代次), [1, 2]);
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

test("D1 跨进程：首采账本写失败 → 另一 Node 进程接管，只确认停止 → 补记第 1 代并结单", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-d1-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-d1", worktree: 库.目录, 编号: "D1" };

  const 一 = await 跑完(起工人({ ...公共, 模式: "首采账本失败" }));
  assert.equal(一.阶段, "等待核查");
  assert.equal(一.证据代次, 1);
  const 首摘要 = 读JSON(join(队列, "D1-证据.json")).diff摘要;
  写请求(队列, "D1-B", "下一个");
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");

  const 工 = 起工人({ ...公共, 模式: "等待授权扫描", 期限毫秒: 1500 });
  let 绪 = null;
  for (let i = 0; i < 200 && !绪; i++) { await 睡(50); 绪 = 解析行们(工.输出()).find((x) => x.ready === true); }
  assert.ok(绪, "进程没就绪");
  const 状态 = 读状态(队列, "D1");
  writeFileSync(join(管理目录, "D1-解除阻塞.json"), JSON.stringify({
    编号: "D1", 操作人: "运维乙", 依据: "已核实会话停止", 原锁令牌: String(状态.锁令牌 ?? "").split(",")[0],
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: false,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  }), "utf8");
  const 末 = await 跑完(工);
  assert.notEqual(末.pid, 一.pid);
  assert.equal(末.阶段, "已结束");
  assert.equal(末.采集代次, 1);
  assert.equal(读JSON(join(队列, "D1-证据.json")).diff摘要, 首摘要);
  assert.equal(读JSON(join(管理目录, 采集账本文件名(队列, "D1", 读状态(队列, "D1").执行ID))).最近代次, 1);
  assert.equal(末.followup, 1);
  assert.equal(末.B状态, "执行中");
});

test("D2 跨进程：首采账本写失败 + 三件套清光 → 只确认停止也从可信副本恢复、不重采", async () => {
  const 根 = 记临时目录(mkdtempSync(join(tmpdir(), "dsh-waybill-d2-")));
  const 队列 = join(根, "queue"); mkdirSync(队列);
  const 管理目录 = join(根, "admin");
  const 库 = 建仓库();
  const 公共 = { 队列, 协调目录: join(根, "coord"), 管理目录, sessionId: "s-d2", worktree: 库.目录, 编号: "D2" };

  await 跑完(起工人({ ...公共, 模式: "首采账本失败" }));
  const 首摘要 = 读JSON(join(队列, "D2-证据.json")).diff摘要;
  rmSync(join(队列, "D2-diff.txt"));
  rmSync(join(队列, "D2-证据.json"));
  rmSync(join(队列, "D2-证据凭证.json"));
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");

  const 工 = 起工人({ ...公共, 模式: "等待授权扫描", 期限毫秒: 1500 });
  let 绪 = null;
  for (let i = 0; i < 200 && !绪; i++) { await 睡(50); 绪 = 解析行们(工.输出()).find((x) => x.ready === true); }
  assert.ok(绪);
  const 状态 = 读状态(队列, "D2");
  writeFileSync(join(管理目录, "D2-解除阻塞.json"), JSON.stringify({
    编号: "D2", 操作人: "运维乙", 依据: "已核实会话停止", 原锁令牌: String(状态.锁令牌 ?? "").split(",")[0],
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: false,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  }), "utf8");
  const 末 = await 跑完(工);
  assert.equal(末.阶段, "已结束");
  assert.equal(末.证据代次, 1);
  assert.equal(末.证据摘要, 首摘要);                    // 恢复的是原始交付（不含 LATER）
  assert.equal(读JSON(join(管理目录, 采集账本文件名(队列, "D2", 读状态(队列, "D2").执行ID))).最近代次, 1);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数 } from "./helpers.mjs";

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
const 改JSON = (路径, 改) => { const j = JSON.parse(readFileSync(路径, "utf8")); 改(j); writeFileSync(路径, JSON.stringify(j), "utf8"); };

/** 造出「第 2 代补采已经落盘、终态发布失败」的现场 */
async function 造二代现场(编号) {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, 编号);
  appendFileSync(join(环境.队列, 编号 + "-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  写人工解除(环境, 编号, true);
  await 扫(环境, 1, 150);
  assert.equal(读状态(环境.队列, 编号).采集代次, 2);
  assert.equal(读JSON(join(环境.队列, 编号 + "-证据.json")).采集代次, 2);
  return { 库, 开关, 环境 };
}

test("V1 补采标记 / 补采历史字段被改动 → 必须受损阻塞（11 个变体）", async () => {
  const 变体们 = [
    ["删除补采标记", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { delete j.补采; })],
    ["补采标记改false", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { j.补采 = false; })],
    ["凭证补采标记不一致", (q, a) => 改JSON(join(q, a + "-证据凭证.json"), (j) => { j.补采 = false; })],
    ["凭证补采标记缺失", (q, a) => 改JSON(join(q, a + "-证据凭证.json"), (j) => { delete j.补采; })],
    ["补采原代次错误", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { j.补采原代次 = 88; })],
    ["补采原摘要错误", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { j.补采原摘要 = "0".repeat(64); })],
    ["补采原字节错误", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { j.补采原字节 = 999999; })],
    ["删补采原因", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { delete j.补采原因; })],
    ["删补采来源", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { delete j.补采来源; })],
    ["删补采时间", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { delete j.补采时间; })],
    ["删补采可信度", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { delete j.补采可信度; })],
    ["删状态采集时间", (q, a) => 改JSON(join(q, a + "-状态.json"), (j) => { delete j.采集时间; })],
    ["状态采集时间非法", (q, a) => 改JSON(join(q, a + "-状态.json"), (j) => { j.采集时间 = "不是时间"; })],
  ];
  for (const [名, 改] of 变体们) {
    const { 开关, 环境 } = await 造二代现场("V");
    改(环境.队列, "V");
    开关.开 = false;
    await 扫(环境, 2, 80);
    const 状态 = 读状态(环境.队列, "V");
    assert.equal(状态.工作区可接单, false, 名);
    assert.equal(状态.需要人工核查, true, 名);
    assert.notEqual(状态.阶段, "已结束", 名);
    assert.equal(任务锁数(环境), 2, 名);
  }
});

test("V2 对照组：不改动时第 2 代正常收尾结单", async () => {
  const { 开关, 环境 } = await 造二代现场("V2");
  开关.开 = false;
  await 扫(环境, 2, 80);
  assert.equal(读状态(环境.队列, "V2").阶段, "已结束");
  assert.equal(读状态(环境.队列, "V2").采集代次, 2);
  assert.equal(读JSON(join(环境.队列, "V2-证据.json")).补采, true);
});

test("V3 正常第 1 代 / 第 2 代 / 第 3 代仍能正确结单", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "V3");                       // 第 1 代
  appendFileSync(join(环境.队列, "V3-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  写人工解除(环境, "V3", true);
  await 扫(环境, 1, 150);                               // 第 2 代
  assert.equal(读状态(环境.队列, "V3").采集代次, 2);
  writeFileSync(join(环境.队列, "V3-diff.txt"), "改坏", "utf8");
  await 扫(环境, 1, 80);                                // 第 2 代受损 → 阻塞
  assert.equal(读状态(环境.队列, "V3").工作区可接单, false);
  写人工解除(环境, "V3", true);
  await 扫(环境, 1, 150);                               // 第 3 代
  const 证据3 = 读JSON(join(环境.队列, "V3-证据.json"));
  assert.equal(证据3.采集代次, 3);
  assert.equal(证据3.补采原代次, 2);
  开关.开 = false;
  await 扫(环境, 2, 80);
  assert.equal(读状态(环境.队列, "V3").阶段, "已结束");
  assert.equal(读状态(环境.队列, "V3").采集代次, 3);
});

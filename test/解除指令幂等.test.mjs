import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, appendFileSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数, 人工解除决定文件名 } from "./helpers.mjs";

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
    阻塞事件ID: 状态.阻塞事件ID,
    已确认补采: 确认补采 === true,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  };
  写文件(环境.管理目录, 编号 + "-解除阻塞.json", 指令);
  return 指令;
}

/** 场景：发布失败 + 进度写入可卡 + 解除指令删除可失败。 */
function 场景() {
  const 库 = 建仓库();
  const 开关 = { 发布: true, 进度: false, 删失败: 0 };
  const 故障 = (e) => {
    if (e.操作 === "写状态") {
      if (e.阶段 === "已结束") return 开关.发布;
      if (e.采集进度 === "已采集") return 开关.进度;
      return false;
    }
    if (e.操作 === "删指令") { if (开关.删失败 > 0) { 开关.删失败 -= 1; return true; } return false; }
    return false;
  };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: 故障 });
  return { 库, 开关, 环境 };
}
const 指令在 = (环境, 编号) => existsSync(join(环境.管理目录, 编号 + "-解除阻塞.json"));
const 决定 = (环境, 编号) => 读JSON(join(环境.管理目录, 人工解除决定文件名(环境.队列, 编号)));

test("R1 解除指令第一次删除失败：残留指令不会重置补采占用，LATER 不混入，新确认才到第 3 代", async () => {
  const { 库, 开关, 环境 } = 场景();
  写请求(环境.队列, "R1-B", "下一个");
  await 派单完成一轮(环境, "R1");
  assert.equal(读状态(环境.队列, "R1").采集代次, 1);

  appendFileSync(join(环境.队列, "R1-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  assert.match(String(读状态(环境.队列, "R1").阻塞原因), /受损/);

  开关.删失败 = 1;
  写人工解除(环境, "R1", true);
  await 扫(环境, 1, 120);
  assert.equal(读状态(环境.队列, "R1").采集代次, 2);
  const 决定1 = 决定(环境, "R1");
  assert.equal(决定1.补采已占用, true);
  assert.ok(指令在(环境, "R1"));                       // 第一次删除失败 → 指令还在

  await 扫(环境, 2, 60);                                // 残留指令被再次读到（幂等） → 删除成功
  assert.equal(指令在(环境, "R1"), false);
  const 决定2 = 决定(环境, "R1");
  assert.equal(决定2.补采已占用, true);
  assert.deepEqual(决定2.补采占用, 决定1.补采占用);      // 占用记录没被重置
  assert.equal(读状态(环境.队列, "R1").采集代次, 2);     // 也没有再采

  const 二代摘要 = 读JSON(join(环境.队列, "R1-证据.json")).diff摘要;
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  appendFileSync(join(环境.队列, "R1-diff.txt"), "\n再破坏\n");
  开关.发布 = false;
  await 扫(环境, 4, 80);

  const 状态 = 读状态(环境.队列, "R1");
  assert.equal(状态.工作区可接单, false);
  assert.equal(状态.需要人工核查, true);
  assert.equal(任务锁数(环境), 2);
  assert.equal((读状态(环境.队列, "R1-B") || { 状态: "排队中" }).状态, "排队中");
  assert.equal(读JSON(join(环境.队列, "R1-证据.json")).diff摘要, 二代摘要);  // 没被重采

  // 新的人工确认（新核查事件）→ 第 3 代，才收尾放行 B
  写人工解除(环境, "R1", true);
  await 扫(环境, 2, 90);
  assert.equal(读状态(环境.队列, "R1").阶段, "已结束");
  assert.equal(环境.计数.followup, 2);
  const 证据3 = 读JSON(join(环境.队列, "R1-证据.json"));
  assert.equal(证据3.采集代次, 3);
  assert.notEqual(证据3.diff摘要, 二代摘要);
  assert.equal(证据3.补采原摘要, 二代摘要);
});

test("R2 补采进度还没恢复时删除失败：残留指令同样不能重置占用", async () => {
  const { 库, 开关, 环境 } = 场景();
  写请求(环境.队列, "R2-B", "下一个");
  await 派单完成一轮(环境, "R2");
  开关.进度 = true;                                     // 补采后进度写盘会被拒
  appendFileSync(join(环境.队列, "R2-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);

  开关.删失败 = 1;
  写人工解除(环境, "R2", true);
  await 扫(环境, 1, 120);
  assert.equal(读状态(环境.队列, "R2").采集代次, 1);      // 状态还停在第 1 代
  assert.equal(读JSON(join(环境.队列, "R2-证据.json")).采集代次, 2);
  assert.equal(决定(环境, "R2").补采已占用, true);
  assert.ok(指令在(环境, "R2"));

  await 扫(环境, 2, 60);
  assert.equal(决定(环境, "R2").补采已占用, true);        // 残留指令重新出现也没重置
  assert.equal(指令在(环境, "R2"), false);

  const 二代摘要 = 读JSON(join(环境.队列, "R2-证据.json")).diff摘要;
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  appendFileSync(join(环境.队列, "R2-diff.txt"), "\n再破坏\n");
  开关.进度 = false;
  开关.发布 = false;
  await 扫(环境, 4, 80);

  const 状态 = 读状态(环境.队列, "R2");
  assert.equal(状态.工作区可接单, false);
  assert.equal(状态.需要人工核查, true);
  assert.equal(任务锁数(环境), 2);
  assert.equal(读JSON(join(环境.队列, "R2-证据.json")).diff摘要, 二代摘要);

  写人工解除(环境, "R2", true);
  await 扫(环境, 2, 90);
  assert.equal(读状态(环境.队列, "R2").阶段, "已结束");
  assert.equal(读状态(环境.队列, "R2").采集代次, 3);
  assert.equal(读JSON(join(环境.队列, "R2-证据.json")).采集代次, 3);
  assert.equal(环境.计数.followup, 2);              // A + 收尾后放行的 B
});

test("R3 解除指令连续多次删除失败：每轮都幂等，占用不变，直到删掉为止", async () => {
  const { 开关, 环境 } = 场景();
  await 派单完成一轮(环境, "R3");
  appendFileSync(join(环境.队列, "R3-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);

  开关.删失败 = 3;
  写人工解除(环境, "R3", true);
  写请求(环境.队列, "R3-B", "下一个");
  await 扫(环境, 1, 120);
  const 首 = 决定(环境, "R3");
  assert.equal(首.补采已占用, true);
  assert.equal(读状态(环境.队列, "R3").采集代次, 2);

  await 扫(环境, 2, 60);
  assert.ok(指令在(环境, "R3"));                        // 还删不掉
  assert.equal(决定(环境, "R3").补采已占用, true);
  assert.deepEqual(决定(环境, "R3").补采占用, 首.补采占用);

  await 扫(环境, 2, 60);                                 // 第三次失败后这次成功
  assert.equal(指令在(环境, "R3"), false);
  assert.equal(读状态(环境.队列, "R3").采集代次, 2);
  assert.equal(决定(环境, "R3").补采已占用, true);

  writeFileSync(join(环境.队列, "R3-diff.txt"), "改坏", "utf8");
  开关.发布 = false;
  await 扫(环境, 3, 80);
  assert.equal(读状态(环境.队列, "R3").工作区可接单, false);
  assert.equal(读状态(环境.队列, "R3").需要人工核查, true);
  assert.equal(任务锁数(环境), 2);
});

test("R4 已消费的指令被原样写回原位置：不得重新拿到补采权限", async () => {
  const { 库, 开关, 环境 } = 场景();
  await 派单完成一轮(环境, "R4");
  appendFileSync(join(环境.队列, "R4-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);

  const 指令 = 写人工解除(环境, "R4", true);
  await 扫(环境, 1, 120);
  assert.equal(读状态(环境.队列, "R4").采集代次, 2);
  assert.equal(指令在(环境, "R4"), false);               // 已经受理删掉了

  const 二代摘要 = 读JSON(join(环境.队列, "R4-证据.json")).diff摘要;
  写文件(环境.管理目录, "R4-解除阻塞.json", 指令);        // 原样写回原位置（同阻塞事件）
  await 扫(环境, 3, 60);
  assert.equal(决定(环境, "R4").补采已占用, true);
  assert.equal(读状态(环境.队列, "R4").采集代次, 2);
  assert.equal(读JSON(join(环境.队列, "R4-证据.json")).diff摘要, 二代摘要);

  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  writeFileSync(join(环境.队列, "R4-diff.txt"), "改坏", "utf8");
  开关.发布 = false;
  await 扫(环境, 4, 80);
  assert.equal(读状态(环境.队列, "R4").工作区可接单, false);
  assert.equal(读状态(环境.队列, "R4").需要人工核查, true);
  assert.equal(读JSON(join(环境.队列, "R4-证据.json")).diff摘要, 二代摘要);
  assert.equal(任务锁数(环境), 2);
});

test("R5 重新授权：状态/证据/凭证都到第 3 代，补采原摘要=第 2 代、新摘要不同、只消费一次", async () => {
  const { 库, 开关, 环境 } = 场景();
  await 派单完成一轮(环境, "R5");
  开关.进度 = true;                                     // 进度写盘被拒，状态停在第 1 代
  appendFileSync(join(环境.队列, "R5-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  写人工解除(环境, "R5", true);
  await 扫(环境, 2, 80);
  const 证据2 = 读JSON(join(环境.队列, "R5-证据.json"));
  assert.equal(证据2.采集代次, 2);
  const 二代摘要 = 证据2.diff摘要;
  const 二代字节 = 证据2.diff字节;

  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  writeFileSync(join(环境.队列, "R5-diff.txt"), "改坏", "utf8");
  开关.进度 = false;
  开关.发布 = false;
  await 扫(环境, 4, 80);
  assert.equal(读状态(环境.队列, "R5").工作区可接单, false);

  写人工解除(环境, "R5", true);                          // 新的合法授权
  await 扫(环境, 2, 90);
  const 状态 = 读状态(环境.队列, "R5");
  const 证据3 = 读JSON(join(环境.队列, "R5-证据.json"));
  const 凭证3 = 读JSON(join(环境.队列, "R5-证据凭证.json"));
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.采集代次, 3);
  assert.equal(证据3.采集代次, 3);
  assert.equal(凭证3.采集代次, 3);
  assert.equal(证据3.补采原代次, 2);
  assert.equal(证据3.补采原摘要, 二代摘要);
  assert.equal(证据3.补采原字节, 二代字节);
  assert.notEqual(证据3.diff摘要, 二代摘要);
  assert.equal(证据3.补采, true);

  await 扫(环境, 3, 60);                                 // 新授权也只消费一次
  assert.equal(读状态(环境.队列, "R5").采集代次, 3);
  assert.equal(读JSON(join(环境.队列, "R5-证据.json")).采集代次, 3);
});

test("R6 新版证据字段被损坏时不得降级成旧版兼容（11 个变体）", async () => {
  const 改文件 = (路径, 改) => { const j = JSON.parse(readFileSync(路径, "utf8")); 改(j); writeFileSync(路径, JSON.stringify(j), "utf8"); };
  const 变体们 = [
    ["删证据采集代次", (q, a, 状) => 改文件(join(q, a + "-证据.json"), (j) => { delete j.采集代次; })],
    ["证据代次null", (q, a) => 改文件(join(q, a + "-证据.json"), (j) => { j.采集代次 = null; })],
    ["证据代次字符串", (q, a) => 改文件(join(q, a + "-证据.json"), (j) => { j.采集代次 = "1"; })],
    ["删证据代次和凭证", (q, a) => { 改文件(join(q, a + "-证据.json"), (j) => { delete j.采集代次; }); rmSync(join(q, a + "-证据凭证.json")); }],
    ["删证据执行ID", (q, a) => 改文件(join(q, a + "-证据.json"), (j) => { delete j.执行ID; })],
    ["删凭证执行ID", (q, a) => 改文件(join(q, a + "-证据凭证.json"), (j) => { delete j.执行ID; })],
    ["改凭证执行生命周期", (q, a) => 改文件(join(q, a + "-证据凭证.json"), (j) => { j.执行生命周期 = "别处的生命周期"; })],
    ["改凭证工作区", (q, a) => 改文件(join(q, a + "-证据凭证.json"), (j) => { j.工作区 = "D:/别的地方"; })],
    ["改状态执行ID", (q, a) => 改文件(join(q, a + "-状态.json"), (j) => { j.执行ID = "别的执行"; })],
    ["状态进度清空留矛盾代次", (q, a) => 改文件(join(q, a + "-状态.json"), (j) => { j.采集进度 = null; })],
    ["证据凭证自行领先一代", (q, a) => {
      改文件(join(q, a + "-证据.json"), (j) => { j.采集代次 = 2; });
      改文件(join(q, a + "-证据凭证.json"), (j) => { j.采集代次 = 2; });
    }],
  ];
  for (const [名, 改] of 变体们) {
    const 库 = 建仓库();
    const 开关 = { 开: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "V");
    assert.equal(读状态(环境.队列, "V").采集代次, 1, 名);
    改(环境.队列, "V", 读状态(环境.队列, "V"));
    开关.开 = false;
    await 扫(环境, 2, 80);
    const 状态 = 读状态(环境.队列, "V");
    assert.equal(状态.工作区可接单, false, 名);
    assert.equal(状态.需要人工核查, true, 名);
    assert.notEqual(状态.阶段, "已结束", 名);
    assert.equal(任务锁数(环境), 2, 名);
  }
});

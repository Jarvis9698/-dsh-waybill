import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, appendFileSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数,
  记临时目录, 人工解除决定文件名, 采集账本文件名 } from "./helpers.mjs";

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
const 账本路径 = (环境, 编号) => join(环境.管理目录,
  采集账本文件名(环境.队列, 编号, 读状态(环境.队列, 编号).执行ID));
const 改JSON = (路径, 改) => { const j = JSON.parse(readFileSync(路径, "utf8")); 改(j); writeFileSync(路径, JSON.stringify(j), "utf8"); };

test("S1 首次进度没写进去但账本在：三件套被删也不得当成首次重采（同实例）", async () => {
  const 库 = 建仓库();
  const 进度开关 = { 卡: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => e.操作 === "写状态" && e.采集进度 === "已采集" && 进度开关.卡 });
  写请求(环境.队列, "S1", "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, "S1").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(120);
  assert.equal(读状态(环境.队列, "S1").采集进度, null);           // 进度没写进去
  const 账本1 = 读JSON(账本路径(环境, "S1"));
  assert.equal(账本1.最近代次, 1);                                // 账本/证据/凭证都在
  const 首摘要 = 账本1.最近摘要, 首字节 = 账本1.最近字节;

  写请求(环境.队列, "S1-B", "下一个");
  rmSync(join(环境.队列, "S1-diff.txt"));
  rmSync(join(环境.队列, "S1-证据.json"));
  rmSync(join(环境.队列, "S1-证据凭证.json"));
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  进度开关.卡 = false;
  await 扫(环境, 3, 80);

  const 状态 = 读状态(环境.队列, "S1");
  assert.equal(状态.工作区可接单, false);
  assert.equal(状态.需要人工核查, true);
  assert.equal(任务锁数(环境), 2);
  assert.equal((读状态(环境.队列, "S1-B") || { 状态: "排队中" }).状态, "排队中");
  assert.equal(环境.计数.followup, 1);
  assert.equal(读JSON(账本路径(环境, "S1")).最近代次, 1);         // 没有未授权重采
  assert.equal(existsSync(join(环境.队列, "S1-证据.json")), false);
  assert.equal(existsSync(join(环境.队列, "S1-diff.txt")), false); // LATER 没进交付

  写人工解除(环境, "S1", false);                                   // 只确认停止
  await 扫(环境, 2, 60);
  assert.equal(读状态(环境.队列, "S1").工作区可接单, false);
  assert.equal(环境.计数.followup, 1);
  assert.equal(读JSON(账本路径(环境, "S1")).最近代次, 1);

  写人工解除(环境, "S1", true);                                    // 明确确认补采
  await 扫(环境, 2, 90);
  const 证据2 = 读JSON(join(环境.队列, "S1-证据.json"));
  assert.equal(证据2.采集代次, 2);
  assert.equal(证据2.补采, true);
  assert.equal(证据2.补采原代次, 1);
  assert.equal(证据2.补采原摘要, 首摘要);
  assert.equal(证据2.补采原字节, 首字节);
  assert.match(String(证据2.补采可信度), /低/);
  assert.equal(读状态(环境.队列, "S1").阶段, "已结束");
  assert.equal(环境.计数.followup, 2);
});

test("S2 首次进度没写进去：凭证和证据丢了但 diff 还在 → 也必须等新授权才补采", async () => {
  const 库 = 建仓库();
  const 进度开关 = { 卡: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => e.操作 === "写状态" && e.采集进度 === "已采集" && 进度开关.卡 });
  写请求(环境.队列, "S2", "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, "S2").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(120);
  const 首摘要 = 读JSON(账本路径(环境, "S2")).最近摘要;

  rmSync(join(环境.队列, "S2-证据凭证.json"));
  rmSync(join(环境.队列, "S2-证据.json"));
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  进度开关.卡 = false;
  await 扫(环境, 3, 80);
  assert.equal(读状态(环境.队列, "S2").工作区可接单, false);
  assert.equal(读状态(环境.队列, "S2").需要人工核查, true);
  assert.equal(读JSON(账本路径(环境, "S2")).最近代次, 1);
  assert.equal(任务锁数(环境), 2);

  写人工解除(环境, "S2", true);
  await 扫(环境, 2, 90);
  const 证据2 = 读JSON(join(环境.队列, "S2-证据.json"));
  assert.equal(证据2.采集代次, 2);
  assert.equal(证据2.补采原摘要, 首摘要);
  assert.equal(读状态(环境.队列, "S2").阶段, "已结束");
});

test("S3 人工决定的消费状态矛盾 → 旧授权不得重新生效（6 个变体）", async () => {
  const 变体们 = [
    ["只删补采已占用", (p) => 改JSON(p, (j) => { delete j.补采已占用; })],
    ["布尔false但记录在", (p) => 改JSON(p, (j) => { j.补采已占用 = false; })],
    ["布尔true但记录缺", (p) => 改JSON(p, (j) => { delete j.补采占用; })],
    ["消费字段类型非法", (p) => 改JSON(p, (j) => { j.补采占用.目标代次 = "x"; })],
    ["代次关系被改", (p) => 改JSON(p, (j) => { j.补采占用.来源代次 = 5; j.补采占用.目标代次 = 5; })],
    ["消费字段全丢", (p) => 改JSON(p, (j) => { delete j.补采已占用; delete j.补采占用; })],
  ];
  for (const [名, 改] of 变体们) {
    const 库 = 建仓库();
    const 发布开关 = { 开: true }; const 进度开关 = { 卡: true };
    const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
      if (e.操作 !== "写状态") return false;
      if (e.阶段 === "已结束") return 发布开关.开;
      if (e.采集进度 === "已采集") return 进度开关.卡;
      return false;
    } });
    进度开关.卡 = false;
    await 派单完成一轮(环境, "T");                     // 第 1 代
    appendFileSync(join(环境.队列, "T-diff.txt"), "\n乱改\n");
    await 扫(环境, 1, 80);
    进度开关.卡 = true;
    写人工解除(环境, "T", true);
    await 扫(环境, 1, 150);                            // 第 2 代（进度没写进去）
    const 决径 = join(环境.管理目录, 人工解除决定文件名(环境.队列, "T"));
    assert.equal(读JSON(决径).补采已占用, true, 名);

    改(决径);
    writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
    writeFileSync(join(环境.队列, "T-diff.txt"), "改坏", "utf8");   // 第 2 代交付又坏了
    进度开关.卡 = false; 发布开关.开 = false;
    await 扫(环境, 3, 80);

    const 状态 = 读状态(环境.队列, "T");
    const 证据 = 读JSON(join(环境.队列, "T-证据.json"));
    assert.equal(证据.采集代次, 2, 名);                 // 没有再采第 3 代
    assert.equal(状态.工作区可接单, false, 名);
    assert.equal(状态.需要人工核查, true, 名);
    assert.equal(任务锁数(环境), 2, 名);
    assert.equal(环境.计数.followup, 1, 名);
  }
});

test("S4 跨队列同编号：账本按队列+执行隔离，甲到第 3 代、乙仍是第 1 代", async () => {
  const 根 = 记临时目录(join(tmpdir(), "dsh-waybill-xq-" + Date.now()));
  const 管理目录 = join(根, "admin");
  const 协调目录 = join(根, "coord");
  const 库甲 = 建仓库(), 库乙 = 建仓库();
  const 发布开关 = { 开: true }; const 进度开关 = { 卡: false };
  const 甲 = 建环境({ 队列: join(根, "q-甲"), 协调目录, 管理目录, sessionId: "s-甲", worktree: 库甲.目录,
    故障注入: (e) => {
      if (e.操作 !== "写状态") return false;
      if (e.阶段 === "已结束") return 发布开关.开;
      if (e.采集进度 === "已采集") return 进度开关.卡;
      return false;
    } });
  const 乙 = 建环境({ 队列: join(根, "q-乙"), 协调目录, 管理目录, sessionId: "s-乙", worktree: 库乙.目录 });

  await 派单完成一轮(甲, "A");                          // 甲：第 1 代
  appendFileSync(join(甲.队列, "A-diff.txt"), "\n乱改\n");
  await 扫(甲, 1, 80);
  进度开关.卡 = true;
  写人工解除(甲, "A", true);
  await 扫(甲, 1, 150);                                 // 甲：第 2 代（进度停在第 1 代）
  const 甲摘要2 = 读JSON(join(甲.队列, "A-证据.json")).diff摘要;
  assert.equal(读JSON(账本路径(甲, "A")).最近代次, 2);
  assert.equal(读状态(甲.队列, "A").采集代次, 1);

  await 派单完成一轮(乙, "A");                          // 乙：同编号、正常完成第 1 代
  assert.equal(读状态(乙.队列, "A").阶段, "已结束");
  assert.equal(读JSON(账本路径(乙, "A")).最近代次, 1);
  assert.equal(读JSON(join(乙.队列, "A-证据.json")).采集代次, 1);
  assert.equal(读JSON(账本路径(甲, "A")).最近代次, 2);    // 甲的账本没被乙覆盖
  assert.equal(读JSON(账本路径(甲, "A")).最近摘要, 甲摘要2);
  assert.notEqual(读状态(甲.队列, "A").执行ID, 读状态(乙.队列, "A").执行ID);
  assert.notEqual(读JSON(join(乙.队列, "A-证据.json")).diff摘要, 甲摘要2);

  // 甲：第 2 代交付再次损坏 → 阻塞（乙的完成没影响甲）
  writeFileSync(join(甲.队列, "A-diff.txt"), "改坏", "utf8");
  进度开关.卡 = false; 发布开关.开 = false;
  await 扫(甲, 2, 80);
  assert.equal(读状态(甲.队列, "A").工作区可接单, false);
  assert.equal(任务锁数(甲), 2);
  assert.equal(读状态(乙.队列, "A").状态, "已完成");

  写人工解除(甲, "A", true);                            // 甲的新授权 → 第 3 代
  await 扫(甲, 2, 90);
  const 证据3 = 读JSON(join(甲.队列, "A-证据.json"));
  assert.equal(读状态(甲.队列, "A").阶段, "已结束");
  assert.equal(读状态(甲.队列, "A").采集代次, 3);
  assert.equal(证据3.采集代次, 3);
  assert.equal(证据3.补采原代次, 2);
  assert.equal(证据3.补采原摘要, 甲摘要2);
  assert.deepEqual(读JSON(账本路径(甲, "A")).条们.map((x) => x.代次), [1, 2, 3]);
  assert.deepEqual(读JSON(账本路径(乙, "A")).条们.map((x) => x.代次), [1]);
  assert.equal(读JSON(join(乙.队列, "A-证据.json")).采集代次, 1);
});

test("S5 连续两代进度写盘失败：恢复后幂等同步到第 3 代，不产生第 4 代", async () => {
  const 库 = 建仓库();
  const 发布开关 = { 开: true }; const 进度开关 = { 卡: false };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
    if (e.操作 !== "写状态") return false;
    if (e.阶段 === "已结束") return 发布开关.开;
    if (e.采集进度 === "已采集") return 进度开关.卡;
    return false;
  } });
  await 派单完成一轮(环境, "S5");
  写请求(环境.队列, "S5-B", "下一个");
  appendFileSync(join(环境.队列, "S5-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  进度开关.卡 = true;
  写人工解除(环境, "S5", true);
  await 扫(环境, 1, 150);                               // 第 2 代，进度失败
  writeFileSync(join(环境.队列, "S5-diff.txt"), "改坏", "utf8");
  await 扫(环境, 1, 80);                                // 第 2 代受损 → 阻塞
  写人工解除(环境, "S5", true);
  await 扫(环境, 1, 150);                               // 第 3 代，进度又失败
  assert.equal(读状态(环境.队列, "S5").采集代次, 1);
  assert.equal(读JSON(账本路径(环境, "S5")).最近代次, 3);
  const 摘要3 = 读JSON(join(环境.队列, "S5-证据.json")).diff摘要;

  进度开关.卡 = false; 发布开关.开 = false;
  await 扫(环境, 3, 80);                                // 恢复写盘 → 自动补齐到第 3 代
  const 状态 = 读状态(环境.队列, "S5");
  const 证据 = 读JSON(join(环境.队列, "S5-证据.json"));
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.采集代次, 3);
  assert.equal(状态.证据摘要, 摘要3);
  assert.equal(状态.采集时间, 证据.时间);
  assert.equal(证据.采集代次, 3);
  assert.equal(证据.diff摘要, 摘要3);
  assert.equal(读JSON(账本路径(环境, "S5")).最近代次, 3);          // 没有第 4 代
  assert.equal(环境.计数.followup, 2);
  await 扫(环境, 2, 60);
  assert.equal(读状态(环境.队列, "S5").采集代次, 3);              // 不重复消费授权
});

test("S5b 可信账本历史断代时仍必须阻塞（不能盲目取最大代次）", async () => {
  const 库 = 建仓库();
  const 发布开关 = { 开: true }; const 进度开关 = { 卡: true };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
    if (e.操作 !== "写状态") return false;
    if (e.阶段 === "已结束") return 发布开关.开;
    if (e.采集进度 === "已采集") return 进度开关.卡;
    return false;
  } });
  await 派单完成一轮(环境, "S5b");
  appendFileSync(join(环境.队列, "S5b-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  写人工解除(环境, "S5b", true);
  await 扫(环境, 1, 150);
  writeFileSync(join(环境.队列, "S5b-diff.txt"), "改坏", "utf8");
  await 扫(环境, 1, 80);
  写人工解除(环境, "S5b", true);
  await 扫(环境, 1, 150);
  assert.equal(读JSON(账本路径(环境, "S5b")).最近代次, 3);

  改JSON(账本路径(环境, "S5b"), (j) => { j.条们 = j.条们.filter((x) => x.代次 !== 2); });
  进度开关.卡 = false; 发布开关.开 = false;
  await 扫(环境, 2, 80);
  const 状态 = 读状态(环境.队列, "S5b");
  assert.equal(状态.工作区可接单, false);
  assert.equal(状态.需要人工核查, true);
  assert.equal(任务锁数(环境), 2);
});

test("S6 补充一致性：证据时间/状态时间/账本损坏/新版降级 都不能放行", async () => {
  const 变体们 = [
    ["删新版证据采集时间", (q, a) => 改JSON(join(q, a + "-证据.json"), (j) => { delete j.时间; })],
    ["改状态采集时间", (q, a) => 改JSON(join(q, a + "-状态.json"), (j) => { j.采集时间 = "2020-01-01T00:00:00.000Z"; })],
    ["账本坏JSON", (q, a, 环境) => writeFileSync(账本路径(环境, a), "{ 不是 json", "utf8")],
    ["新版降级尝试", (q, a) => {
      改JSON(join(q, a + "-状态.json"), (j) => { delete j.采集代次; j.采集进度 = null; });
      改JSON(join(q, a + "-证据.json"), (j) => { delete j.采集代次; });
      rmSync(join(q, a + "-证据凭证.json"));
    }],
  ];
  for (const [名, 改] of 变体们) {
    const 库 = 建仓库();
    const 开关 = { 开: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "V");
    改(环境.队列, "V", 环境);
    开关.开 = false;
    await 扫(环境, 2, 80);
    const 状态 = 读状态(环境.队列, "V");
    assert.equal(状态.工作区可接单, false, 名);
    assert.equal(状态.需要人工核查, true, 名);
    assert.notEqual(状态.阶段, "已结束", 名);
    assert.equal(任务锁数(环境), 2, 名);
  }
});

test("S7 可信账本自身结构非法（编号/队列/执行ID/工作区/代次/最近记录）→ 受损阻塞", async () => {
  const 变体们 = [
    ["编号不符", (j) => { j.编号 = "别的编号"; }],
    ["队列不符", (j) => { j.队列 = "e:/别的队列"; }],
    ["执行ID不符", (j) => { j.执行ID = "别的执行"; }],
    ["工作区不符", (j) => { j.工作区 = "d:/别的工作区"; }],
    ["代次不连续", (j) => { j.条们[0].代次 = 2; }],
    ["最近摘要与明细不一致", (j) => { j.最近摘要 = "0".repeat(64); }],
    ["摘要类型非法", (j) => { j.条们[0].摘要 = 123; j.最近摘要 = 123; }],
    ["补采标记类型非法", (j) => { j.条们[0].补采 = "yes"; }],
  ];
  for (const [名, 改] of 变体们) {
    const 库 = 建仓库();
    const 开关 = { 开: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "V");
    assert.equal(读JSON(账本路径(环境, "V")).最近代次, 1, 名);
    改JSON(账本路径(环境, "V"), 改);
    开关.开 = false;
    await 扫(环境, 2, 80);
    const 状态 = 读状态(环境.队列, "V");
    assert.equal(状态.工作区可接单, false, 名);
    assert.equal(状态.需要人工核查, true, 名);
    assert.notEqual(状态.阶段, "已结束", 名);
  }
});

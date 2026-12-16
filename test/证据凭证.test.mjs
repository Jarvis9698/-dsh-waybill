import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, appendFileSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 文件存在, 扫, 睡, 任务锁数 } from "./helpers.mjs";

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
    已确认补采: 确认补采 === true,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
}

test("L1 采集证据阶段：凭证与 diff 同时丢失 → 按「已采集」受损阻塞，后续改动不混入", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "结单中" });
  await 派单完成一轮(环境, "L1");

  const 状态1 = 读状态(环境.队列, "L1");
  assert.equal(状态1.阶段, "采集证据");            // 写「结单中」失败
  assert.equal(状态1.采集进度, "已采集");          // 采集进度已经独立持久化
  const 证据前 = 读JSON(join(环境.队列, "L1-证据.json"));

  rmSync(join(环境.队列, "L1-diff.txt"));
  rmSync(join(环境.队列, "L1-证据凭证.json"));
  writeFileSync(join(库.目录, "later.txt"), "后来的改动\n", "utf8");

  开关.开 = false;
  await 扫(环境, 1, 150);
  const 状态 = 读状态(环境.队列, "L1");
  assert.equal(状态.工作区可接单, false);
  assert.match(String(状态.阻塞原因), /受损/);
  assert.deepEqual(读JSON(join(环境.队列, "L1-证据.json")), 证据前);   // 没被重采
  assert.equal(文件存在(环境.队列, "L1-diff.txt"), false);
  assert.equal(任务锁数(环境), 2);
});

test("L2 结单中阶段：凭证与 diff 丢失 + 已确认补采 → 能补采并保留原摘要与标记", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "L2");
  assert.equal(读状态(环境.队列, "L2").阶段, "结单中");
  const 原摘要 = 读状态(环境.队列, "L2").证据摘要;
  assert.ok(原摘要);

  rmSync(join(环境.队列, "L2-diff.txt"));
  rmSync(join(环境.队列, "L2-证据凭证.json"));
  writeFileSync(join(库.目录, "later.txt"), "后来的改动\n", "utf8");

  开关.开 = false;
  await 扫(环境, 1, 120);
  assert.match(String(读状态(环境.队列, "L2").阻塞原因), /受损/);

  写人工解除(环境, "L2", false);                  // 没确认补采 → 仍阻塞
  await 扫(环境, 1, 80);
  assert.equal(读状态(环境.队列, "L2").工作区可接单, false);

  写人工解除(环境, "L2", true);                   // 明确确认补采
  await 扫(环境, 1, 170);
  const 状态 = 读状态(环境.队列, "L2");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  const 证据 = 读JSON(join(环境.队列, "L2-证据.json"));
  assert.equal(证据.补采, true);
  assert.equal(证据.补采原摘要, 原摘要);
  assert.match(String(证据.补采可信度), /低/);
  assert.ok(证据.补采原因);
  assert.ok(证据.补采时间);
});

test("L3 凭证损坏 + diff 损坏 → 受损阻塞，不重采", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "L3");
  const 证据前 = 读JSON(join(环境.队列, "L3-证据.json"));

  writeFileSync(join(环境.队列, "L3-证据凭证.json"), "{ 这不是 json", "utf8");
  appendFileSync(join(环境.队列, "L3-diff.txt"), "\n乱改\n");

  开关.开 = false;
  await 扫(环境, 1, 120);
  assert.match(String(读状态(环境.队列, "L3").阻塞原因), /受损/);
  assert.deepEqual(读JSON(join(环境.队列, "L3-证据.json")), 证据前);
  assert.equal(任务锁数(环境), 2);
});

test("L4 凭证 / 证据 JSON / diff 的组合缺失：该阻塞的阻塞，证据完好可复用", async () => {
  const 场景们 = [
    { 名: "缺证据", 删: ["L4a-证据.json"], 应完成: false },
    { 名: "缺证据和diff", 删: ["L4b-证据.json", "L4b-diff.txt"], 应完成: false },
    { 名: "缺凭证和证据", 删: ["L4c-证据凭证.json", "L4c-证据.json"], 应完成: false },
    { 名: "只缺凭证", 删: ["L4d-证据凭证.json"], 应完成: true },
  ];
  for (const 场景 of 场景们) {
    const 库 = 建仓库();
    const 开关 = { 开: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
    const 编号 = 场景.删[0].replace("-证据.json", "").replace("-证据凭证.json", "").replace("-diff.txt", "");
    await 派单完成一轮(环境, 编号);
    for (const 名 of 场景.删) rmSync(join(环境.队列, 名));

    开关.开 = false;
    await 扫(环境, 1, 150);
    const 状态 = 读状态(环境.队列, 编号);
    if (场景.应完成) {
      assert.equal(状态.阶段, "已结束", 场景.名);
      assert.equal(状态.工作区可接单, true, 场景.名);
    } else {
      assert.equal(状态.工作区可接单, false, 场景.名);
      assert.match(String(状态.阻塞原因), /受损/, 场景.名);
    }
  }
});

test("M1 同编号、不同执行的不完整残留证据 → 新任务不得跳过采集", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录, gitMode: "off" });
  await 派单完成一轮(甲, "M1");
  const 旧证据 = 读JSON(join(甲.队列, "M1-证据.json"));
  assert.equal(旧证据.证据完整, false);
  assert.equal(旧证据.不完整类别, "gitModeOff");

  const 乙 = 建环境({ worktree: 库.目录, gitMode: "off" });    // 新执行（新的执行生命周期）
  写文件(乙.队列, "M1-证据.json", 旧证据);                    // 同编号的旧不完整残留
  写文件(乙.队列, "M1-状态.json", { 编号: "M1", 状态: "排队中", 阶段: "排队中" });
  await 派单完成一轮(乙, "M1");

  const 新证据 = 读JSON(join(乙.队列, "M1-证据.json"));
  assert.notEqual(新证据.执行生命周期, 旧证据.执行生命周期);
  assert.equal(新证据.执行生命周期, 乙.控制.生命周期);
});

test("M2 首次 diff 写盘失败 → 修复后人工解除必须真正重采（拿到 diff）", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "M2", "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, "M2").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  mkdirSync(join(环境.队列, "M2-diff.txt"), { recursive: true });      // 让交付记录写盘失败
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(150);
  assert.equal(读状态(环境.队列, "M2").阶段, "等待核查");

  rmSync(join(环境.队列, "M2-diff.txt"), { recursive: true, force: true });
  写人工解除(环境, "M2", false);
  await 扫(环境, 1, 180);

  const 状态 = 读状态(环境.队列, "M2");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.状态, "已完成");
  assert.ok(文件存在(环境.队列, "M2-diff.txt"));       // 真正采到了 diff
  assert.equal(读JSON(join(环境.队列, "M2-证据.json")).证据完整, true);
});

test("M3 maxPatchBytes 按 UTF-8 字节截断，不劈多字节字符", async () => {
  const 库 = 建仓库();
  writeFileSync(join(库.目录, "a.txt"), "中文补丁内容\n".repeat(80), "utf8");   // 已跟踪文件 → 会进 diff
  const 环境 = 建环境({ worktree: 库.目录, maxPatchBytes: 256 });
  await 派单完成一轮(环境, "M3");

  const 状态 = 读状态(环境.队列, "M3");
  assert.equal(状态.状态, "已完成");
  const 证据 = 读JSON(join(环境.队列, "M3-证据.json"));
  assert.equal(证据.补丁截断, true);
  assert.ok(证据.补丁字节 > 256);

  const 交付 = readFileSync(join(环境.队列, "M3-diff.txt"), "utf8");
  assert.ok(!交付.includes("\uFFFD"), "不能出现替换字符（劈坏的多字节）");
  const 段们 = 交付.split("\n");
  const 起 = 段们.findIndex((l) => l.startsWith("# ── 完整补丁"));
  const 止 = 段们.findIndex((l) => l.startsWith("... 已截断"));
  assert.ok(起 >= 0 && 止 > 起);
  const 补丁段 = 段们.slice(起 + 2, 止).join("\n");
  assert.ok(Buffer.byteLength(补丁段, "utf8") <= 256, "实际保留的补丁字节数不能超过上限");
});

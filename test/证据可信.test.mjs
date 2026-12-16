import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 文件存在, 扫, 睡, 任务锁数 } from "./helpers.mjs";

async function 领取(环境, 编号) {
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  await 睡(10);
  return 消息ID;
}
function 写人工解除(环境, 编号, 确认补采) {
  const 状态 = 读状态(环境.队列, 编号);
  const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
  mkdirSync(环境.管理目录, { recursive: true });
  写文件(环境.管理目录, 编号 + "-解除阻塞.json", {
    编号, 操作人: "运维甲", 依据: "已核实会话停止", 原锁令牌: 令牌,
    阻塞事件ID: 状态.阻塞事件ID,
    已确认补采: 确认补采 === true,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
}
function 完成一轮(环境) {
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
}

test("E1 首次结单前塞入同编号残留证据（证据完整=true、错误 startSha、无 diff）→ 不得复用", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "E1", "做点事");
  await 扫(环境);

  // 残留：声称完整，但 startSha 是假的，且根本没有对应的 diff 文件
  写文件(环境.队列, "E1-证据.json", {
    编号: "E1", 证据版本: 2, 证据完整: true, startSha: "deadbeefdeadbeef",
    工作区: 库.目录, 执行生命周期: "别的生命周期", diff字节: 10, diff摘要: "xxx",
    收敛: "已收敛",
  });

  await 领取(环境, "E1");
  完成一轮(环境);
  await 睡(120);

  assert.equal(读状态(环境.队列, "E1").状态, "已完成");
  const 证据 = 读JSON(join(环境.队列, "E1-证据.json"));
  assert.notEqual(证据.startSha, "deadbeefdeadbeef");     // 重采了
  assert.equal(证据.执行生命周期, 环境.控制.生命周期);
  assert.ok(文件存在(环境.队列, "E1-diff.txt"));
  assert.equal(证据.证据完整, true);
});

test("E2 diff 文件缺失 → 历史证据受损 → 等待核查，不静默重采", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  写请求(环境.队列, "E2", "做点事");
  await 扫(环境);
  await 领取(环境, "E2");
  完成一轮(环境);
  await 睡(120);
  assert.equal(读状态(环境.队列, "E2").阶段, "结单中");
  const 证据前 = 读JSON(join(环境.队列, "E2-证据.json"));

  rmSync(join(环境.队列, "E2-diff.txt"));      // diff 丢了

  开关.开 = false;
  await 扫(环境, 1, 120);
  const 状态 = 读状态(环境.队列, "E2");
  assert.equal(状态.阶段, "结单中");            // 阶段不倒退，但已经标了阻塞
  assert.equal(状态.工作区可接单, false);
  assert.match(String(状态.阻塞原因), /受损/);
  assert.equal(文件存在(环境.队列, "E2-diff.txt"), false);            // 没有静默重采
  assert.deepEqual(读JSON(join(环境.队列, "E2-证据.json")), 证据前);   // 证据也没被改写
  assert.equal(任务锁数(环境), 2);                                     // 仍互斥
});

test("E3 diff 被改坏（摘要不符）+ 工作区后续改动 → 不得被重采覆盖", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  写请求(环境.队列, "E3", "做点事");
  await 扫(环境);
  await 领取(环境, "E3");
  完成一轮(环境);
  await 睡(120);
  const 证据前 = 读JSON(join(环境.队列, "E3-证据.json"));

  // 采证之后工作区又有改动，同时 diff 被损
  writeFileSync(join(库.目录, "later.txt"), "后来的改动\n", "utf8");
  appendFileSync(join(环境.队列, "E3-diff.txt"), "\n被篡改的内容\n");

  开关.开 = false;
  await 扫(环境, 1, 120);
  const 状态 = 读状态(环境.队列, "E3");
  assert.equal(状态.阶段, "结单中");
  assert.equal(状态.工作区可接单, false);
  assert.match(String(状态.阻塞原因), /受损/);
  assert.deepEqual(读JSON(join(环境.队列, "E3-证据.json")), 证据前);   // 后来的改动没被采进去
  assert.equal(环境.计数.followup, 1);
});

test("E3b 人工解除（未确认补采）仍阻塞；确认补采后才补采并明确打标记", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  写请求(环境.队列, "E3b", "做点事");
  await 扫(环境);
  await 领取(环境, "E3b");
  完成一轮(环境);
  await 睡(120);
  rmSync(join(环境.队列, "E3b-diff.txt"));
  开关.开 = false;
  await 扫(环境, 1, 120);
  assert.equal(读状态(环境.队列, "E3b").阶段, "结单中");
  assert.match(String(读状态(环境.队列, "E3b").阻塞原因), /受损/);

  // 1) 不带「已确认补采」的人工解除 → 仍然受损阻塞
  写人工解除(环境, "E3b", false);
  await 扫(环境, 1, 100);
  assert.equal(读状态(环境.队列, "E3b").阶段, "结单中");
  assert.equal(读状态(环境.队列, "E3b").工作区可接单, false);
  assert.match(String(读状态(环境.队列, "E3b").阻塞原因), /受损/);

  // 2) 明确确认补采 → 补采（带标记）→ 完成
  写人工解除(环境, "E3b", true);
  await 扫(环境, 1, 150);
  const 状态 = 读状态(环境.队列, "E3b");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  assert.equal(状态.状态, "已完成");
  const 证据 = 读JSON(join(环境.队列, "E3b-证据.json"));
  assert.equal(证据.补采, true);
  assert.equal(证据.补采来源, "人工确认补采");
  assert.match(String(证据.补采可信度), /低/);
  assert.ok(证据.补采原因);
  assert.ok(证据.补采时间);
  assert.equal(证据.证据完整, true);
  assert.equal(任务锁数(环境), 0);
});

test("E4 空回复对象 / 编号对不上的回复都不算有效回复", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "E4", "做点事");
  await 扫(环境);
  writeFileSync(join(环境.队列, "E4-回复.json"), "{}", "utf8");     // 空回复对象
  await 领取(环境, "E4");
  完成一轮(环境);
  await 睡(120);

  const 回复 = 读JSON(join(环境.队列, "E4-回复.json"));
  assert.equal(回复.编号, "E4");
  assert.equal(回复.状态, "完成");
  assert.ok(String(回复.说明).length > 0);
  assert.equal(读状态(环境.队列, "E4").状态, "已完成");
});

test("E5 合法证据在恢复期被复用（工作区后来变化也不重采）", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  写请求(环境.队列, "E5", "做点事");
  await 扫(环境);
  await 领取(环境, "E5");
  完成一轮(环境);
  await 睡(120);
  assert.equal(读状态(环境.队列, "E5").阶段, "结单中");
  const 证据前 = 读JSON(join(环境.队列, "E5-证据.json"));

  // 采证之后工作区又变了（未跟踪文件）→ 不应影响已采到的证据
  writeFileSync(join(库.目录, "later.txt"), "后来的改动\n", "utf8");

  开关.开 = false;
  await 扫(环境, 1, 80);
  assert.equal(读状态(环境.队列, "E5").阶段, "已结束");
  assert.deepEqual(读JSON(join(环境.队列, "E5-证据.json")), 证据前);   // 复用，没被覆盖
});

test("E6 已有回复的消息ID对不上 → 不算有效回复，会被重写", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "E6", "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, "E6").消息ID;
  写文件(环境.队列, "E6-回复.json", { 编号: "E6", 状态: "完成", 说明: "冒名顶替", 消息ID: "别的消息ID" });
  await 领取(环境, "E6");
  完成一轮(环境);
  await 睡(120);

  const 回复 = 读JSON(join(环境.队列, "E6-回复.json"));
  assert.equal(回复.消息ID, 消息ID);
  assert.notEqual(回复.说明, "冒名顶替");
  assert.equal(读状态(环境.队列, "E6").状态, "已完成");
});

test("E6b 无消息ID 的历史会话回复仍算有效（不被覆盖）", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "E6b", "做点事");
  await 扫(环境);
  写文件(环境.队列, "E6b-回复.json", { 编号: "E6b", 状态: "完成", 说明: "会话自己写的旧格式回复" });
  await 领取(环境, "E6b");
  完成一轮(环境);
  await 睡(120);

  const 回复 = 读JSON(join(环境.队列, "E6b-回复.json"));
  assert.equal(回复.说明, "会话自己写的旧格式回复");
  assert.match(String(读状态(环境.队列, "E6b").说明), /回复已存在/);
});

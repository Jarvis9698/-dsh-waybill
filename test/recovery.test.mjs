import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 文件存在, 扫, 事件, 睡, 拨快时钟, 任务锁数, 记临时目录 } from "./helpers.mjs";

// ---- 26 原实例仍活着 → 新实例被动，不能接管 ----
test("26 原实例还活着：新实例不得接管（不得误判为重启遗留）", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录, sessionId: "s-alive" });
  写请求(甲.队列, "T26", "做点事");
  await 扫(甲);
  assert.equal(读状态(甲.队列, "T26").状态, "执行中");

  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, sessionId: "s-alive", worktree: 库.目录 });
  assert.equal(乙.控制.是消费者, false);       // 甲还活着 → 乙被动

  await 扫(乙);
  const 状态 = 读状态(甲.队列, "T26");
  assert.equal(状态.状态, "执行中");           // 没被误标成已中断
  assert.equal(状态.阶段, "已投递");
  assert.equal(乙.计数.followup, 0);
  assert.equal(任务锁数(甲), 2);              // 甲的锁还在
});

// ---- 27 原实例确实停止 → 可以进入恢复核查（但只到等待核查，不自动放行） ----
test("27 原实例确实停止：接管后进入等待核查，新任务不得执行", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录, sessionId: "s-dead" });
  写请求(甲.队列, "T27", "做点事");
  await 扫(甲);
  甲.控制.模拟死亡();

  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, sessionId: "s-dead", worktree: 库.目录 });
  assert.equal(乙.控制.是消费者, true);
  await 扫(乙);

  const 状态 = 读状态(甲.队列, "T27");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.equal(任务锁数(乙), 2);              // 旧锁还握着（要靠人工核实后放）

  写请求(甲.队列, "T27b", "新任务");
  await 扫(乙);
  assert.equal((读状态(甲.队列, "T27b") || { 状态: "排队中" }).状态, "排队中");
  assert.equal(乙.计数.followup, 0);
});

// ---- 28 孤儿锁：占锁后、恢复记录前崩溃 ----
test("28 占锁后没来得及投递就崩了 → 孤儿锁被清理，任务失败但不阻塞", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录, sessionId: "s-orphan" });
  写请求(甲.队列, "T28", "做点事");
  await 扫(甲);
  甲.控制.模拟死亡();

  // 把现场改成「刚要投递就崩了」：阶段=准备基线，且没有 -恢复.json
  写文件(甲.队列, "T28-状态.json", { 编号: "T28", 状态: "执行中", 阶段: "准备基线" });
  const { unlinkSync } = await import("node:fs");
  try { unlinkSync(join(甲.队列, "T28-恢复.json")); } catch { /* ignore */ }

  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, sessionId: "s-orphan", worktree: 库.目录 });
  await 扫(乙);

  const 状态 = 读状态(甲.队列, "T28");
  assert.equal(状态.状态, "失败");
  assert.equal(状态.阶段, "已结束");
  assert.equal(任务锁数(乙), 0);
  assert.equal(乙.计数.followup, 0);
});

// ---- 29 空 JSON / 损坏 / 有恢复痕迹都不能当新任务 ----
test("29 空 JSON 状态、损坏状态、有恢复痕迹 → 都不派单", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });

  写请求(环境.队列, "T29a", "任务 a");
  写文件(环境.队列, "T29a-状态.json", "{}");                       // 空对象 → 结构非法

  写请求(环境.队列, "T29b", "任务 b");
  写文件(环境.队列, "T29b-状态.json", "{ 这不是 json");

  写请求(环境.队列, "T29c", "任务 c");
  写文件(环境.队列, "T29c-恢复.json", { 编号: "T29c", 消息ID: "m" }); // 有恢复痕迹、没状态文件

  await 扫(环境, 2, 30);
  assert.equal(环境.计数.followup, 0);                 // 都没派单
  const 状态 = 读状态(环境.队列, "T29a");
  assert.equal(状态.阶段, "等待核查");                 // 读不懂 → 保守阻塞（不再当排队中）
  assert.notEqual(状态.状态, "排队中");
});

// ---- 30 基线写入失败 → 不投递 ----
test("30 基线写入失败 → 不投递", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "T30", "做点事");
  写文件(环境.队列, "T30-状态.json", { 编号: "T30", 状态: "排队中", 阶段: "排队中" });
  mkdirSync(join(环境.队列, "T30-基线.json"));

  await 扫(环境, 1, 400);
  const 状态 = 读状态(环境.队列, "T30");
  assert.equal(状态.状态, "失败");
  assert.match(String(状态.说明), /基线/);
  assert.equal(环境.计数.followup, 0);
  assert.equal(任务锁数(环境), 0);
});

// ---- 31 交付记录写入失败 → 禁止放行 ----
test("31 交付记录（diff.txt）写入失败 → 等待核查 + 保持阻塞，不放行下一单", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "T31", "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, "T31").消息ID;

  mkdirSync(join(环境.队列, "T31-diff.txt"));   // 让交付记录写盘失败
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(100);

  const 状态 = 读状态(环境.队列, "T31");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.equal(任务锁数(环境), 2);              // 锁还握着
  // 新流程：交付记录写失败时队列里还没有证据/凭证（原件在可信暂存里）
  assert.equal(读JSON(join(环境.队列, "T31-证据.json")), null);
  assert.equal(文件存在(环境.队列, "T31-证据凭证.json"), false);

  写请求(环境.队列, "T31b", "下一单");
  await 扫(环境);
  assert.equal(环境.计数.followup, 1);
  assert.equal((读状态(环境.队列, "T31b") || { 状态: "排队中" }).状态, "排队中");
});

// ---- 32 证据.json 写入失败 → 禁止放行 ----
test("32 证据.json 写入失败 → 等待核查 + 保持阻塞", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "T32", "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, "T32").消息ID;

  mkdirSync(join(环境.队列, "T32-证据.json"));
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(100);

  const 状态 = 读状态(环境.队列, "T32");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.equal(任务锁数(环境), 2);
});

// ---- 33 终态状态写入失败（状态文件只读）→ 不得误报成功、不得放锁 ----
test("33 终态状态.json 写入失败 → 不误报已完成、不放锁", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "T33", "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, "T33").消息ID;
  const 状态文件 = join(环境.队列, "T33-状态.json");
  chmodSync(状态文件, 0o444);                 // 让后续状态写盘失败

  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(120);

  const 状态 = 读状态(环境.队列, "T33");
  assert.notEqual(状态.状态, "已完成");      // 写不进去就不能说自己完成
  assert.notEqual(状态.工作区可接单, true);
  assert.equal(任务锁数(环境), 2);           // 没有提前放锁

  // 恢复可写后，再扫一轮 → 正常收尾
  chmodSync(状态文件, 0o644);
  await 扫(环境, 1, 120);
  assert.equal(读状态(环境.队列, "T33").状态, "已完成");
  assert.equal(任务锁数(环境), 0);
});

// ---- 34 恢复.json 写入失败 → 不投递 ----
test("34 恢复.json 写入失败 → 拒绝投递", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => e.操作 === "写恢复" });
  写请求(环境.队列, "T34", "做点事");
  写文件(环境.队列, "T34-状态.json", { 编号: "T34", 状态: "排队中", 阶段: "排队中" });

  await 扫(环境, 1, 100);
  assert.equal(环境.计数.followup, 0);
  const 状态 = 读状态(环境.队列, "T34");
  assert.equal(状态.状态, "失败");
  assert.match(String(状态.说明), /恢复信息写入失败/);
  assert.equal(任务锁数(环境), 0);
});

// ---- 35 人工解除阻塞（adminDir）----
test("35 人工解除阻塞：必须走 adminDir，且校验锁令牌/核实项；旧指令不能重用", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, convergeWaitMs: 20, whenIdle: () => new Promise(() => {}) });
  写请求(环境.队列, "T35", "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, "T35").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  写文件(环境.队列, "T35-中断.json", { 编号: "T35", 原因: "停" });
  await 扫(环境, 1, 100);
  let 状态 = 读状态(环境.队列, "T35");
  assert.equal(状态.阶段, "等待核查");
  const 令牌 = String(状态.锁令牌).split(",")[0];

  // 1) 放在普通队列目录里的「解除」文件 —— 现在不认（要 adminDir）
  写文件(环境.队列, "T35-解除阻塞.json", { 编号: "T35", 操作人: "x", 依据: "y", 原锁令牌: 令牌,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true } });
  await 扫(环境, 1, 40);
  assert.equal(读状态(环境.队列, "T35").阶段, "等待核查");

  // 2) adminDir 里但令牌不对 → 忽略
  mkdirSync(环境.管理目录, { recursive: true });
  write管理(环境, "T35", { 编号: "T35", 操作人: "运维甲", 依据: "已核实会话停止",
    原锁令牌: "错误的令牌", 已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true } });
  await 扫(环境, 1, 40);
  assert.equal(读状态(环境.队列, "T35").阶段, "等待核查");

  // 3) adminDir + 正确令牌 + 核实项齐全 → 解除
  write管理(环境, "T35", { 编号: "T35", 操作人: "运维甲", 依据: "已核实会话停止、无残留消息", 原锁令牌: 令牌,
    工作区: 库.目录, 分支: 库.分支,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true } });
  await 扫(环境, 1, 120);

  状态 = 读状态(环境.队列, "T35");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  assert.equal(状态.状态, "已中断");        // 终态只听任务自己的状态
  assert.equal(任务锁数(环境), 0);
  assert.ok(文件存在(环境.队列, "T35-人工恢复记录.json"));
  assert.equal(文件存在(环境.管理目录, "T35-解除阻塞.json"), false);   // 用过的指令被删，不能重用
});

function write管理(环境, 编号, 内容) {
  const 状态 = 读状态(环境.队列, 编号);
  写文件(环境.管理目录, 编号 + "-解除阻塞.json",
    Object.assign({ 阻塞事件ID: 状态.阻塞事件ID }, 内容));
}

// ---- 36 Git 配置冲突 → 拒绝启动 ----
test("36 gitMode=off 与 expectedBranch / failOnDirtyBaseline 冲突 → 拒绝启动", () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录, gitMode: "off", expectedBranch: "main" });
  assert.equal(甲.控制, undefined);
  const 乙 = 建环境({ worktree: 库.目录, gitMode: "off", failOnDirtyBaseline: true });
  assert.equal(乙.控制, undefined);
  const 丙 = 建环境({ worktree: 库.目录, gitMode: "off" });   // 单独用 off 允许
  assert.ok(丙.控制);
});

// ---- 37 原子写：rename 失败保留旧文件 ----
test("37 原子写 rename 失败时保留原文件，不先删目标", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { 原子写文件 } = await import("../lib/atomic.js");
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync } = fs;
  const 目录 = 记临时目录(mkdtempSync(join(os.tmpdir(), "dsh-waybill-atomic-")));
  const 文件 = join(目录, "a.json");
  writeFileSync(文件, "旧内容", "utf8");
  chmodSync(文件, 0o444);
  const r = 原子写文件(文件, "新内容");
  assert.equal(r.ok, false);
  assert.equal(readFileSync(文件, "utf8"), "旧内容");
  chmodSync(文件, 0o644);
  const r2 = 原子写文件(文件, "新内容");
  assert.equal(r2.ok, true);
  assert.equal(readFileSync(文件, "utf8"), "新内容");
});

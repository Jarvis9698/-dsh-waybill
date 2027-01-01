import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 文件存在, 扫, 睡, 任务锁数, 人工解除决定文件名, 拒绝归档文件名 } from "./helpers.mjs";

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
function 写解除(环境, 编号) {
  const 状态 = 读状态(环境.队列, 编号);
  const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
  mkdirSync(环境.管理目录, { recursive: true });
  写文件(环境.管理目录, 编号 + "-解除阻塞.json", {
    编号, 操作人: "运维甲", 依据: "已核实会话停止", 原锁令牌: 令牌,
    阻塞事件ID: 状态.阻塞事件ID,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
}
function 清空队列(队列, 编号) {
  for (const 名 of readdirSync(队列)) if (名.startsWith(编号 + "-")) rmSync(join(队列, 名), { force: true });
}
function 发布失败开关(开关) {
  return (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束";
}

async function 造出旧执行的决定(选项) {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 甲 = 建环境({ worktree: 库.目录, 故障注入: 发布失败开关(开关), gitMode: 选项.gitMode });
  await 派单完成一轮(甲, "K1");
  const 旧状态 = 读状态(甲.队列, "K1");
  assert.ok(旧状态.执行ID, "状态里要有执行ID");
  assert.equal(旧状态.阶段, "结单中");

  写解除(甲, "K1");
  await 扫(甲, 1, 100);
  const 旧决定 = 读JSON(join(甲.管理目录, 人工解除决定文件名(甲.队列, "K1")));
  assert.ok(旧决定 && 旧决定.执行ID === 旧状态.执行ID);
  assert.equal(旧决定.队列, 旧状态.队列);

  开关.开 = false;
  await 扫(甲, 4, 60);
  assert.equal(读状态(甲.队列, "K1").状态, "已完成");
  return { 库, 甲, 旧状态, 旧决定, 开关 };
}

for (const gitMode of ["required", "off"]) {
  test("K1 同编号不同执行ID：旧的人工解除决定不得沿用（gitMode=" + gitMode + "）", async () => {
    const { 库, 甲, 旧状态, 旧决定, 开关 } = await 造出旧执行的决定({ gitMode });

    // 收尾时决定已经删掉；这里把旧决定塞回去，模拟历史残留
    写文件(甲.管理目录, 人工解除决定文件名(甲.队列, "K1"), 旧决定);

    // 清掉旧任务的全部队列文件（相当于客户端清理），换一个实例用同一个编号重新派
    清空队列(甲.队列, "K1");
    甲.控制.模拟死亡();
    开关.开 = true;
    const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
      sessionId: 甲.sessionId, worktree: 库.目录, 故障注入: 发布失败开关(开关) });
    await 派单完成一轮(乙, "K1");
    const 新状态 = 读状态(甲.队列, "K1");
    assert.ok(新状态.执行ID);
    assert.notEqual(新状态.执行ID, 旧状态.执行ID);
    assert.equal(新状态.阶段, "结单中");

    // 再重启 → 不得沿用旧执行的决定
    乙.控制.模拟死亡();
    const 丙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
      sessionId: 甲.sessionId, worktree: 库.目录 });
    await 扫(丙);
    const 重启后 = 读状态(甲.队列, "K1");
    assert.equal(重启后.阶段, "结单中");         // 仍阻塞，没被旧决定结掉
    assert.equal(重启后.状态, "执行中");
    assert.equal(任务锁数(丙), 2);               // 两把锁都还在
  });
}

test("K2 同编号同执行ID但锁令牌不同：不得沿用解除决定", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 甲 = 建环境({ worktree: 库.目录, 故障注入: 发布失败开关(开关) });
  await 派单完成一轮(甲, "K2");
  const 状态 = 读状态(甲.队列, "K2");
  assert.equal(状态.阶段, "结单中");

  // 伪造一份「执行ID 对、但原锁令牌不对」的决定
  mkdirSync(甲.管理目录, { recursive: true });
  写文件(甲.管理目录, 人工解除决定文件名(甲.队列, "K2"), {
    编号: "K2", 执行ID: 状态.执行ID, 队列: 状态.队列, 工作区: 状态.队列 && "",
    原锁令牌: "不是这一轮的令牌", 操作人: "运维甲", 依据: "伪造",
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
    已确认补采: false, 决定时间: "2026-12-15T00:00:00.000Z",
  });

  甲.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录 });
  await 扫(乙);
  assert.equal(读状态(甲.队列, "K2").阶段, "结单中");
  assert.equal(任务锁数(乙), 2);
});

test("K3 旧任务清理后只剩审计副本：重启不会误解除新执行", async () => {
  const { 库, 甲, 旧状态, 开关 } = await 造出旧执行的决定({});

  // 只删状态/请求等，故意留下队列里的审计副本（模拟清理没扫干净的孤立文件）
  for (const 名 of readdirSync(甲.队列)) {
    if (名.startsWith("K1-") && 名 !== "K1-人工恢复记录.json") rmSync(join(甲.队列, 名), { force: true });
  }
  assert.ok(文件存在(甲.队列, "K1-人工恢复记录.json"));

  开关.开 = true;
  甲.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录, 故障注入: 发布失败开关(开关) });
  await 派单完成一轮(乙, "K1");
  const 新状态 = 读状态(甲.队列, "K1");
  assert.notEqual(新状态.执行ID, 旧状态.执行ID);

  乙.控制.模拟死亡();
  const 丙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录 });
  await 扫(丙);
  const 重启后 = 读状态(甲.队列, "K1");
  assert.equal(重启后.阶段, "结单中");        // 审计副本不构成决定
  assert.equal(重启后.状态, "执行中");
  assert.equal(任务锁数(丙), 2);
});

test("K4 正在执行的任务不适用人工解除（不得提前结单）", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "K4", "做点事");
  await 扫(环境);
  assert.equal(读状态(环境.队列, "K4").阶段, "已投递");

  写解除(环境, "K4");                         // 字段齐全，但任务还在执行
  await 扫(环境, 2, 40);

  const 之后 = 读状态(环境.队列, "K4");
  assert.equal(之后.阶段, "已投递");
  assert.equal(之后.状态, "执行中");
  assert.equal(任务锁数(环境), 2);
  assert.equal(环境.计数.followup, 1);
  assert.equal(文件存在(环境.管理目录, 人工解除决定文件名(环境.队列, "K4")), false);
  // 被业务拒绝的指令：记下拒绝原因、归档、移出待执行位置（不会在阶段变化后被自动重放）
  assert.equal(文件存在(环境.管理目录, "K4-解除阻塞.json"), false);
  const 归档 = 读JSON(join(环境.管理目录, 拒绝归档文件名(环境.队列, "K4")));
  assert.ok(归档 && /阶段/.test(String(归档.拒绝原因)));
  assert.equal(归档.指令 && 归档.指令.编号, "K4");
});

test("K5 gitMode=off：合法解除决定重启后仍可继续收尾", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 甲 = 建环境({ worktree: 库.目录, gitMode: "off", 故障注入: 发布失败开关(开关) });
  await 派单完成一轮(甲, "K5");
  assert.equal(读状态(甲.队列, "K5").阶段, "结单中");

  写解除(甲, "K5");
  await 扫(甲, 1, 100);                         // 解除被接受（决定落盘），发布失败
  assert.ok(文件存在(甲.管理目录, 人工解除决定文件名(甲.队列, "K5")));
  assert.equal(文件存在(甲.管理目录, "K5-解除阻塞.json"), false);

  甲.控制.模拟死亡();
  开关.开 = false;
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录, gitMode: "off" });
  await 扫(乙, 2, 80);
  assert.equal(读状态(甲.队列, "K5").阶段, "已结束");
  assert.equal(读状态(甲.队列, "K5").工作区可接单, true);
  assert.equal(任务锁数(乙), 0);
});

test("K6 提前被拒的解除指令重启后也不生效；重新核查+新指令才收尾并放行 B", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录 });
  写请求(甲.队列, "K6", "做点事");
  await 扫(甲);
  assert.equal(读状态(甲.队列, "K6").阶段, "已投递");

  // 提前提交字段齐全的解除指令 → 被拒绝并归档
  写解除(甲, "K6");
  await 扫(甲, 1, 40);
  assert.equal(读状态(甲.队列, "K6").阶段, "已投递");
  assert.equal(文件存在(甲.管理目录, "K6-解除阻塞.json"), false);
  assert.ok(文件存在(甲.管理目录, 拒绝归档文件名(甲.队列, "K6")));

  // 会话正式领取，继续产生回复
  const 消息ID = 读状态(甲.队列, "K6").消息ID;
  甲.发射("turn/start", { turn: 1 });
  甲.发射("user/message", { id: 消息ID });
  await 睡(10);
  甲.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "还在做" }] } });
  await 睡(10);
  assert.equal(读状态(甲.队列, "K6").阶段, "已领取");

  写请求(甲.队列, "K6-B", "下一个");     // B 排队

  // 插件重启
  甲.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录 });
  await 扫(乙, 2, 60);

  // A 仍等待重新核查：两把锁还在，B 不得投递
  const A = 读状态(甲.队列, "K6");
  assert.equal(A.阶段, "等待核查");
  assert.equal(A.状态, "执行中");
  assert.equal(A.需要人工核查, true);
  assert.equal(任务锁数(乙), 2);
  assert.equal(乙.计数.followup, 0);
  assert.equal((读状态(甲.队列, "K6-B") || { 状态: "排队中" }).状态, "排队中");

  // 重新核查后提交新的合法解除指令 → A 收尾 → B 才允许投递
  写解除(乙, "K6");
  await 扫(乙, 2, 80);
  assert.equal(读状态(甲.队列, "K6").阶段, "已结束");
  assert.equal(读状态(甲.队列, "K6").工作区可接单, true);
  assert.equal(乙.计数.followup, 1);                 // A 收尾放锁后 B 才被投递
  assert.equal(读状态(甲.队列, "K6-B").状态, "执行中");
});

test("K7 拒绝归档写盘失败时，早期被拒的解除指令也不会在重启后生效", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录 });
  写请求(甲.队列, "K7", "做点事");
  await 扫(甲);
  assert.equal(读状态(甲.队列, "K7").阶段, "已投递");

  // 让「归档已拒绝指令」的写盘失败
  mkdirSync(join(甲.管理目录, 拒绝归档文件名(甲.队列, "K7")), { recursive: true });
  写解除(甲, "K7");
  await 扫(甲, 1, 250);
  assert.equal(读状态(甲.队列, "K7").阶段, "已投递");     // 指令被拒（归档失败，指令留在原地）

  // 会话领取并继续产生回复；B 排队
  const 消息ID = 读状态(甲.队列, "K7").消息ID;
  甲.发射("turn/start", { turn: 1 });
  甲.发射("user/message", { id: 消息ID });
  await 睡(10);
  甲.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "还在做" }] } });
  await 睡(10);
  写请求(甲.队列, "K7-B", "下一个");

  // 重启 → 旧指令不能自动生效
  甲.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录 });
  await 扫(乙, 3, 60);

  const A = 读状态(甲.队列, "K7");
  assert.equal(A.阶段, "等待核查");
  assert.equal(A.状态, "执行中");
  assert.equal(任务锁数(乙), 2);
  assert.equal(乙.计数.followup, 0);
  assert.equal((读状态(甲.队列, "K7-B") || { 状态: "排队中" }).状态, "排队中");

  // 重新核查后提交的新合法指令（带当前阻塞事件ID）→ 才收尾并放行 B
  写解除(乙, "K7");
  await 扫(乙, 2, 80);
  assert.equal(读状态(甲.队列, "K7").阶段, "已结束");
  assert.equal(乙.计数.followup, 1);
});

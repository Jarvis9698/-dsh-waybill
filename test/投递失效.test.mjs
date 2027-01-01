import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 扫, 睡, 拨快时钟, 任务锁数 } from "./helpers.mjs";

async function 领取(环境, 编号) {
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  await 睡(10);
  return 消息ID;
}

test("D1 resolveAgent 延迟期间超时 → 返回后不得 followup", async () => {
  const 库 = 建仓库();
  let 放行;
  const 环境 = 建环境({ worktree: 库.目录, taskTimeoutMs: 5000,
    resolveAgent: () => new Promise((r) => { 放行 = r; }) });
  写请求(环境.队列, "D1", "做点事");
  await 扫(环境, 1, 20);
  assert.equal(环境.计数.followup, 0);

  await 拨快时钟(6000, async () => { await 扫(环境, 1, 80); });
  assert.equal(读状态(环境.队列, "D1").状态, "超时");

  放行({ agent: 环境.agent });
  await 睡(60);
  assert.equal(环境.计数.followup, 0);                    // 超时后旧投递流程不得再发
  assert.equal(读状态(环境.队列, "D1").状态, "超时");
});

test("D2 resolveAgent 延迟期间中断 → 返回后不得 followup", async () => {
  const 库 = 建仓库();
  let 放行;
  const 环境 = 建环境({ worktree: 库.目录,
    resolveAgent: () => new Promise((r) => { 放行 = r; }) });
  写请求(环境.队列, "D2", "做点事");
  await 扫(环境, 1, 20);

  写文件(环境.队列, "D2-中断.json", { 编号: "D2", 原因: "别干了" });
  await 扫(环境, 1, 60);
  assert.equal(读状态(环境.队列, "D2").状态, "已中断");

  放行({ agent: 环境.agent });
  await 睡(60);
  assert.equal(环境.计数.followup, 0);
});

test("D3 resolveAgent 延迟期间停机 → 返回后不得 followup", async () => {
  const 库 = 建仓库();
  let 放行;
  const 环境 = 建环境({ worktree: 库.目录,
    resolveAgent: () => new Promise((r) => { 放行 = r; }) });
  写请求(环境.队列, "D3", "做点事");
  await 扫(环境, 1, 20);

  环境.控制.停机();
  放行({ agent: 环境.agent });
  await 睡(60);
  assert.equal(环境.计数.followup, 0);
});

test("D4 followup 已产生副作用后抛异常 → 等待核查，不自动放行下一单", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, followup抛错: true });
  写请求(环境.队列, "D4", "做点事");
  await 扫(环境, 1, 60);

  assert.equal(环境.计数.followup, 1);
  const 状态 = 读状态(环境.队列, "D4");
  assert.equal(状态.阶段, "等待核查");
  assert.equal(状态.工作区可接单, false);
  assert.match(String(状态.阻塞原因), /followup/);

  写请求(环境.队列, "D4b", "下一单");
  await 扫(环境);
  assert.equal(环境.计数.followup, 1);
});

test("D5 回复路径是目录 → 不得宣称「回复已落盘」", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "D5", "做点事");
  await 扫(环境);
  const 消息ID = await 领取(环境, "D5");
  mkdirSync(join(环境.队列, "D5-回复.json"));            // 回复写不进去

  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(100);

  const 状态 = 读状态(环境.队列, "D5");
  assert.equal(状态.状态, "已完成");
  assert.match(String(状态.说明), /回复未落盘/);
});

test("D6 同一指令ID 重复写催问文件 → steer 只一次；新指令生效一次", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "D6", "做点事");
  await 扫(环境);
  await 领取(环境, "D6");

  写文件(环境.队列, "D6-催.json", { 编号: "D6", 内容: "进展？", 指令ID: "cmd-1" });
  await 扫(环境, 3, 20);
  assert.equal(环境.计数.steer, 1);

  写文件(环境.队列, "D6-催.json", { 编号: "D6", 内容: "进展？", 指令ID: "cmd-1" });   // 同 ID 又写回来
  await 扫(环境, 3, 20);
  assert.equal(环境.计数.steer, 1);

  写文件(环境.队列, "D6-催.json", { 编号: "D6", 内容: "再说一句", 指令ID: "cmd-2" });
  await 扫(环境, 3, 20);
  assert.equal(环境.计数.steer, 2);
});

test("D7 未领取摘除成功 → 收敛记录是「未开始，无需收敛」而不是「未确认」", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, inboxRemove: () => true, taskTimeoutMs: 5000 });
  写请求(环境.队列, "D7", "做点事");
  await 扫(环境);

  await 拨快时钟(6000, async () => { await 扫(环境, 1, 60); });
  const 状态 = 读状态(环境.队列, "D7");
  assert.equal(状态.状态, "超时");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.收敛状态, "未开始，无需收敛");
  assert.equal(状态.工作区可接单, true);
  assert.equal(任务锁数(环境), 0);
});

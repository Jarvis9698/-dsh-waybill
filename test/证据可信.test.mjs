import test from "node:test";
import assert from "node:assert/strict";
import { rmSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 文件存在, 扫, 睡, 任务锁数 } from "./helpers.mjs";

async function 领取(环境, 编号) {
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  await 睡(10);
  return 消息ID;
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

test("E2 diff 文件缺失 → 证据不可复用，重采后收尾", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" && e.可接单 !== true });
  写请求(环境.队列, "E2", "做点事");
  await 扫(环境);
  await 领取(环境, "E2");
  完成一轮(环境);
  await 睡(120);
  assert.equal(读状态(环境.队列, "E2").阶段, "采集证据");

  rmSync(join(环境.队列, "E2-diff.txt"));      // diff 丢了

  开关.开 = false;
  await 扫(环境, 1, 80);
  assert.equal(读状态(环境.队列, "E2").阶段, "已结束");
  assert.equal(读状态(环境.队列, "E2").状态, "已完成");
  assert.ok(文件存在(环境.队列, "E2-diff.txt"));   // 重采补回来了
});

test("E3 diff 被改坏（摘要对不上）→ 证据不可复用，重采后收尾", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" && e.可接单 !== true });
  写请求(环境.队列, "E3", "做点事");
  await 扫(环境);
  await 领取(环境, "E3");
  完成一轮(环境);
  await 睡(120);

  appendFileSync(join(环境.队列, "E3-diff.txt"), "\n被篡改的内容\n");

  开关.开 = false;
  await 扫(环境, 1, 80);
  assert.equal(读状态(环境.队列, "E3").阶段, "已结束");
  assert.equal(读状态(环境.队列, "E3").状态, "已完成");
  const 证据 = 读JSON(join(环境.队列, "E3-证据.json"));
  assert.equal(证据.证据完整, true);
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
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" && e.可接单 !== true });
  写请求(环境.队列, "E5", "做点事");
  await 扫(环境);
  await 领取(环境, "E5");
  完成一轮(环境);
  await 睡(120);
  assert.equal(读状态(环境.队列, "E5").阶段, "采集证据");
  const 证据前 = 读JSON(join(环境.队列, "E5-证据.json"));

  // 采证之后工作区又变了（未跟踪文件）→ 不应影响已采到的证据
  writeFileSync(join(库.目录, "later.txt"), "后来的改动\n", "utf8");

  开关.开 = false;
  await 扫(环境, 1, 80);
  assert.equal(读状态(环境.队列, "E5").阶段, "已结束");
  assert.deepEqual(读JSON(join(环境.队列, "E5-证据.json")), 证据前);   // 复用，没被覆盖
});

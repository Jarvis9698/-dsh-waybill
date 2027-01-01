import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { 用量对照 } from "../scripts/用量对照.mjs";

function 样本(group, goal, strongTokens, extra = {}) {
  return { group, goal, outcome: "passed", basis: "batch1", matched: true,
    steps: [{ part: "part01", stage: "执行", strongTokens, ...extra }] };
}

test("用量01 按验收目标计一次，纳入所有返修、失败及接手，区分缓存与两端用量", () => {
  const b = 样本("B", "task1", 50, { strongCacheRead: 2000, dshTokens: 400 });
  b.steps.push({ part: "part02", stage: "返修", strongTokens: 10, strongCacheRead: 500, dshTokens: 100 });
  b.steps.push({ part: "part03", stage: "接手", strongTokens: 20, strongCacheRead: 0, dshTokens: 0 });
  const 甲 = { ...样本("B", "task2", 20, { strongCacheRead: 0, dshTokens: 100 }), outcome: "failed" };
  const 乙 = { ...样本("C", "task2", 10, { dshTokens: 300 }), outcome: "failed" };
  const { 分组, 对照 } = 用量对照([b, 甲, 样本("C", "task1", 60, { dshTokens: 600 }), 乙]);
  assert.deepEqual([分组.B.样本, 分组.B.通过, 分组.B.失败, 分组.B.通过率], [2, 1, 1, 0.5]);
  assert.equal(分组.B.每通过目标.strongTokens, 100);
  assert.equal(分组.B.总计.strongCacheRead, 2500);
  assert.equal(分组.B.总计.dshTokens, 600);
  assert.equal(对照.B到C.变化率.strongTokens, -0.3);
  assert.equal(对照.B到C.变化率.dshTokens, 0.5);
  assert.equal(对照.B到C.变化率.dshMicroCny, null);
  assert.equal(对照.A到C.变化率.strongTokens, null);
});

test("用量01 未知不当成零，局部缺失不影响独立指标，零基数不报变化率", () => {
  const a = 样本("A", "x", 0, { strongCalls: 5, elapsedMs: 100, waitModelCalls: 0 });
  const b = 样本("B", "x", 20, { strongCalls: 2, elapsedMs: 50 });
  b.steps.push({ stage: "验收", part: "part02", strongTokens: 0, strongCalls: 1 });
  const { 分组, 对照 } = 用量对照([a, b]);
  assert.equal(分组.A.总计.waitModelCalls, 0);
  assert.equal(分组.B.总计.waitModelCalls, null);
  assert.equal(分组.B.总计.elapsedMs, null);
  assert.equal(对照.A到B.变化率.elapsedMs, null);
  assert.equal(对照.A到B.变化率.strongTokens, null);
  assert.equal(对照.A到B.变化率.strongCalls, -0.4);
  assert.equal(分组.C.通过率, null);
});

test("用量01 禁止只挑有利目标或比较不同结果与口径", () => {
  const a = 样本("A", "t", 30), c = 样本("C", "t", 15);
  for (const 异常 of [{ basis: null }, { basis: "other" }, { matched: false }, { goal: "s" },
    { outcome: "pending" }, { outcome: "failed" }]) {
    const { 对照, 分组 } = 用量对照([a, { ...c, ...异常 }]);
    assert.ok(对照.A到C.不可比原因.length);
    assert.equal(对照.A到C.变化率.strongTokens, null);
    if (异常.outcome) assert.equal(分组.C.每通过目标.strongTokens, null);
  }
  assert.equal(用量对照([a, c, 样本("A", "extra", 2)]).对照.A到C.变化率.strongTokens, null);
});

test("用量01 拒绝目标与阶段重复、越界数值、附加正文", () => {
  const x = 样本("A", "t", 20), s = x.steps[0];
  for (const rows of [[], [x, x], [{ ...x, steps: [s, s] }], [{ ...x, message: "private" }],
    [样本("B", "t", -1)], [样本("B", "t", 0.5)], [样本("C", "t", 1, { reply: "private" })],
    [x, 样本("A", "t2", Number.MAX_SAFE_INTEGER)]]) assert.throws(() => 用量对照(rows));
});

test("用量01 只读标准输入，正常输出与错误均不回显编号和内容", () => {
  const 运行 = input => spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/用量对照.mjs", import.meta.url))],
    { input, encoding: "utf8", windowsHide: true, timeout: 5000 });
  const x = 运行(JSON.stringify([样本("C", "private-id", 10)]));
  assert.equal(x.status, 0);
  assert.equal(JSON.parse(x.stdout).分组.C.总计.strongTokens, 10);
  assert.doesNotMatch(x.stdout, /private-id|batch1|part01/);
  const y = 运行("{private}");
  assert.equal(y.status, 2);
  assert.doesNotMatch(y.stdout + y.stderr, /private/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { 模拟关系库 } from "./关系期限模型.mjs";

function 准备(t) {
  const 根 = mkdtempSync(join(tmpdir(), "wb-relation-"));
  const 世代 = [], 通道表 = new WeakMap();
  t.after(() => {
    for (const 库 of 世代) 库.关闭();
    rmSync(根, { recursive: true, force: true });
  });
  const e = {
    现在: 1800000000000, 目标: new Map([["a", 7], ["b", 3]]), 占位: new Set(),
    复核(通道, 代次) {
      const x = 通道表.get(通道);
      return x?.代次 === 代次 ? x : null;
    },
    登记(subject = "甲", 时长 = 28800000) {
      const 令 = {};
      通道表.set(令, { subject, clientId: randomUUID(), 代次: e.库.代次, until: e.现在 + 时长 });
      return 令;
    },
    重载() {
      // 旧进程故意保留数据库连接，核实不能越过新世代继续修改。
      e.库 = 模拟关系库(根, e, !世代.length);
      世代.push(e.库);
    },
    绑定(令, sid = "a", deadline = null) {
      const 码 = e.库.签发(sid, deadline);
      const 待 = e.库.变更(码, "apply", 令);
      const 行 = e.库.变更(待, "approve", 令);
      assert.equal(e.库.恢复(行, 令), true);
      return 行;
    },
  };
  e.重载();
  return e;
}

test("身份02 重载保留关系与计次，旧登记、旧页面、旧连接均不恢复", t => {
  const e = 准备(t), a = e.登记(), 旧 = e.库, 行 = e.绑定(a);
  assert.equal(行.deadline, null);
  assert.equal(旧.准许(行, a, true), true);
  e.重载();
  assert.throws(() => 旧.准许(行, a));
  assert.throws(() => 旧.变更(行, "revoke"));
  const 新 = e.库.快照(行.id);
  assert.equal(新.calls, 1);
  assert.equal(新.state, "bound");
  assert.equal(e.库.准许(新, a), false);
  assert.equal(e.库.恢复(新, a), false);
  assert.equal(e.库.恢复(新, { subject: "甲" }), false);
  assert.equal(e.库.恢复(新, e.登记("乙")), false);
  const 新令 = e.登记();
  assert.equal(e.库.恢复(行, 新令), false);
  assert.equal(e.库.恢复(新, 新令), true);
  assert.equal(e.库.准许(新, 新令), true);
  assert.equal(e.库.快照(新.id).calls, 1);
});

test("身份02 未确认关系不可跨代，旧客户不能接管其他会话或同名新目标", t => {
  const e = 准备(t), 令 = e.登记();
  const 甲 = e.库.签发("a"), 乙 = e.库.变更(e.库.签发("b"), "apply", 令);
  e.重载();
  for (const 项 of [甲, 乙]) {
    assert.equal(e.库.快照(项.id).state, "revoked");
    assert.throws(() => e.库.变更(项, "approve", 令));
  }
  const a = e.登记(), 行 = e.绑定(a);
  e.目标.set("a", 8);
  assert.equal(e.库.恢复(行, a), false);
  assert.equal(e.库.准许(行, a), false);
  assert.throws(() => e.库.变更(行, "edit", null));
});

test("身份02 凭据过期暂停调用，撤销换绑后不恢复旧关系，不干扰同客户另一条", t => {
  const e = 准备(t), 令 = e.登记("甲", 1000);
  const 甲 = e.绑定(令), 乙 = e.绑定(令, "b");
  e.现在 += 1000;
  assert.equal(e.库.准许(甲, 令), false);
  const 新 = e.登记();
  assert.equal(e.库.恢复(甲, 新), true);
  assert.equal(e.库.恢复(乙, 新), true);
  e.库.变更(甲, "revoke");
  assert.equal(e.库.准许(乙, 新), true);
  const 对方 = e.登记("乙"), 新行 = e.绑定(对方);
  assert.equal(e.库.恢复(e.库.快照(甲.id), 新), false);
  assert.equal(e.库.恢复(新行, 新), false);
  assert.equal(e.库.准许(新行, 对方), true);
  assert.throws(() => e.库.变更(甲, "edit", null));
});

test("身份02 确认前换登记、原申请过期或在途占位均不能沿用待确认页", t => {
  const e = 准备(t), 令 = e.登记("同一来源", 500);
  const 待 = e.库.变更(e.库.签发("a"), "apply", 令);
  assert.throws(() => e.库.变更(待, "approve", e.登记("同一来源")));
  e.提交前 = () => e.占位.add("a");
  assert.throws(() => e.库.变更(待, "approve", 令));
  e.占位.clear();
  e.提交前 = () => { e.现在 += 500; };
  assert.throws(() => e.库.变更(待, "approve", 令));
  assert.deepEqual(e.库.快照(待.id), 待);
  assert.equal(e.库.准许(待, 令), false);
});

test("期限01 过期事务不能继续，两个编辑页只能有一个提交，旧版有限期保留", t => {
  const e = 准备(t), 令 = e.登记();
  const 旧截止 = e.现在 + 14400000;
  const 旧 = e.绑定(令, "a", 旧截止);
  e.重载();
  const 甲 = e.库.快照(旧.id), 乙 = e.库.快照(旧.id);
  assert.equal(甲.deadline, 旧截止);
  const 新截止 = e.现在 + 2000;
  const 已改 = e.库.变更(甲, "edit", 新截止);
  assert.throws(() => e.库.变更(乙, "edit", null));
  assert.equal(e.库.快照(旧.id).deadline, 新截止);
  e.现在 = 新截止;
  assert.equal(e.库.恢复(已改, e.登记()), false);
  e.库.变更(已改, "expire");
  e.现在 -= 2000;
  assert.equal(e.库.恢复(e.库.快照(旧.id), e.登记()), false);
});

test("期限01 改期不能延长兑换窗口和审批窗口，旧核对页作废", t => {
  const e = 准备(t), 令 = e.登记(), 初始 = e.库.签发("a");
  assert.equal(初始.windowEnd, e.现在 + 300000);
  const 短 = e.库.变更(初始, "edit", e.现在 + 200000);
  const 长 = e.库.变更(短, "edit", null);
  assert.equal(长.windowEnd, 短.windowEnd);
  assert.throws(() => e.库.变更(初始, "apply", 令));
  e.现在 += 100000;
  const 核对 = e.库.变更(长, "apply", 令);
  assert.equal(核对.windowEnd, e.现在 + 300000);
  const 限时 = e.库.变更(核对, "edit", e.现在 + 120000);
  assert.throws(() => e.库.变更(核对, "approve", 令));
  const 最新 = e.库.变更(限时, "edit", null);
  assert.equal(最新.windowEnd, 限时.windowEnd);
  e.现在 = 最新.windowEnd;
  assert.throws(() => e.库.变更(最新, "approve", 令));
  assert.throws(() => e.库.变更(最新, "edit", null));
});

test("期限01 缩短、延长、永久互换保留归属与计次，旧定时器不得提前回收", t => {
  const e = 准备(t), 令 = e.登记(), a = e.绑定(令);
  assert.ok(e.库.准许(a, 令, true));
  for (const 非法 of [0, e.现在, -1, NaN, "永久", false, Infinity, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => e.库.变更(a, "edit", 非法));
  }
  const 短 = e.库.变更(a, "edit", e.现在 + 1000);
  const 长 = e.库.变更(短, "edit", e.现在 + 366 * 86400000);
  e.现在 += 1000;
  assert.throws(() => e.库.变更(短, "expire"));
  assert.equal(e.库.变更(长, "expire"), false);
  const 永久 = e.库.变更(长, "edit", null);
  assert.equal(永久.calls, 1);
  assert.equal(永久.subject, a.subject);
  assert.equal(e.库.准许(永久, 令), true);
  assert.equal(e.库.准许(长, 令), false);
});

test("期限01 到期与提交同时发生、保存失败回滚，遗留任务继续占位", t => {
  const e = 准备(t), 令 = e.登记(), 行 = e.绑定(令, "a", e.现在 + 5000);
  e.提交前 = () => { throw new Error("模拟存储异常"); };
  assert.throws(() => e.库.变更(行, "edit", null), /存储异常/);
  assert.deepEqual(e.库.快照(行.id), 行);
  e.提交前 = () => { e.现在 += 5000; };
  assert.throws(() => e.库.变更(行, "edit", null));
  e.提交前 = undefined;
  assert.equal(e.库.准许(行, 令), false);
  e.占位.add("a");
  assert.equal(e.库.变更(行, "expire").state, "expired");
  assert.throws(() => e.库.签发("a"));
  e.重载();
  assert.throws(() => e.库.签发("a"));
  assert.equal(e.库.恢复(e.库.快照(行.id), e.登记()), false);
  assert.ok(e.占位.has("a"));
});

test("身份02 没有兼容关系版本时拒绝打开，不把旧授权转成永久", t => {
  const 根 = mkdtempSync(join(tmpdir(), "wb-prev-"));
  t.after(() => rmSync(根, { recursive: true, force: true }));
  assert.throws(() => 模拟关系库(根, {}));
  const 路径 = join(根, "relation-fixture.sqlite");
  const db = new DatabaseSync(路径);
  db.exec("CREATE TABLE old(expiry INTEGER); INSERT INTO old VALUES(99)");
  db.close();
  assert.throws(() => 模拟关系库(根, {}, false));
  assert.throws(() => 模拟关系库(根, {}, true));
  const 检查 = new DatabaseSync(路径, { readOnly: true });
  try { assert.equal(检查.prepare("SELECT expiry FROM old").get().expiry, 99); }
  finally { 检查.close(); }
});

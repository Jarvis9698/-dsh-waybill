import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { 初始化占位库 } from "../lib/panel-reservations.js";
import { 创建客户端接入端 } from "../lib/panel-admission.js";

// 隔离的真实 SQLite、认证、邀请、审批和执行链。宿主信任策略、Peer 和目标均为模拟。
async function 环境(t, 覆盖 = {}) {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-invite-")));
  const 目录 = join(根, "host"), 库 = { 目录, 库号: await 初始化占位库(目录) };
  const owner = { principal: { kind: "owner" }, interactions: "answer", signal: new AbortController().signal };
  const 路由 = new AbortController();
  const 范围 = { worktree: 根, branch: "develop", actions: ["status"], expiresAt: Date.now() + 3600000 };
  const 策略 = {
    connection: { createPeer(options) {
      const 生命周期 = new AbortController();
      return { ...options, signal: 生命周期.signal, dispose: () => 生命周期.abort() };
    } },
    当前管理入口: p => p === owner ? 路由.signal : null,
    读取邀请范围: (_, sessionId) => ({ ...范围, sessionId }),
    核验目标: (_, s) => s.约束.branch === 范围.branch,
    已安全收尾: () => true,
    ...覆盖,
  };
  const 端们 = [];
  t.after(async () => {
    for (const 端 of 端们) await 端.宿主.关闭();
    rmSync(根, { recursive: true, force: true });
  });
  async function 打开() {
    const 端 = await 创建客户端接入端(库, 策略);
    端们.push(端);
    function 客户端(来源 = 端.宿主.本机来源, 到期 = Date.now() + 1800000) {
      let key;
      const 客户 = 端.宿主.签发(来源, 到期, b => { key = Buffer.from(b); return true; });
      assert.ok(客户);
      return {
        ...客户, key, 申请: code => 端.申请(来源, key, code),
        读: ref => 端.执行(来源, key, ref, "status", s => s.sessionId),
      };
    }
    return { ...端, 客户端 };
  }
  return { ...await 打开(), 库, 文件: join(目录, "reservations.sqlite"), owner, 范围, 策略, 路由, 打开 };
}

test("D06 只有在位管理者可签发，目标与动作取自宿主，列表和数据库不回显原码", async t => {
  const { 管理, 宿主, owner, 文件, 客户端, 范围, 路由 } = await 环境(t);
  const 假 = { ...owner };
  assert.equal(管理.生成(假, "A"), null);
  assert.equal(管理.生成(owner, { sessionId: "A" }), null);
  const 首 = 管理.生成(owner, "A");
  assert.equal(管理.生成(owner, "A"), null);
  assert.equal(管理.待绑定(假), null);
  assert.equal(管理.取消(假, "A", 首.inviteId), false);
  assert.deepEqual(管理.待绑定(owner), [{ sessionId: "A", inviteId: 首.inviteId, deadline: 首.deadline, applicationId: null }]);
  assert.ok(!readFileSync(文件).includes(首.code));
  范围.actions.push("dispatch");
  const 客 = 客户端();
  const id = 客.申请(首.code);
  const 页 = 管理.查阅(owner, id);
  assert.deepEqual(页.actions, ["status"]);
  assert.equal(页.expiresAt, 客.expiresAt);
  assert.ok(!JSON.stringify(页).includes(首.code));
  assert.equal(管理.待绑定(owner)[0].applicationId, id);
  路由.abort();
  assert.equal(管理.答复(owner, 页.reviewId, "approve"), null);
  assert.equal(管理.生成(owner, "B"), null);
  await 宿主.关闭();
  assert.ok(!readFileSync(文件).includes(首.code));
});

test("D06 并发争用仅一次进入复核，用户同意前拒绝执行，撤销收尾后才可重绑", async t => {
  const { owner, 管理, 宿主, 客户端, 申请 } = await 环境(t);
  const { code } = 管理.生成(owner, "A");
  const 各方 = Array.from({ length: 12 }, () => 客户端());
  assert.equal(申请(宿主.本机来源, Buffer.alloc(32), code), null);
  assert.equal(申请({}, 各方[0].key, code), null);
  const 结果 = await Promise.all(各方.map(async 客 => { await Promise.resolve(); return 客.申请(code); }));
  assert.equal(结果.filter(Boolean).length, 1);
  const 页 = 管理.查阅(owner, 结果[0]);
  assert.equal(页.clientId, 各方[0].clientId);
  assert.deepEqual(await 各方[0].读({ bindingId: 结果[0], revision: 1 }), { ok: false });
  const { binding } = 管理.答复(owner, 页.reviewId, "approve");
  assert.equal(管理.答复(owner, 页.reviewId, "approve"), null);
  assert.deepEqual(管理.待绑定(owner), []);
  assert.deepEqual(await 各方[0].读(binding), { ok: true, value: "A" });
  assert.deepEqual(await 各方[1].读(binding), { ok: false });
  assert.equal(管理.生成(owner, "A"), null);
  assert.ok(管理.撤销(owner, binding));
  assert.equal(管理.生成(owner, "A"), null);
  assert.ok(宿主.释放(binding));
  assert.ok(管理.生成(owner, "A"));
  assert.equal(各方[1].申请(code), null);
});

test("D06 重发和取消同时撤回旧申请及复核页，旧版本不能影响新邀请，拒绝不退码", async t => {
  const { owner, 管理, 客户端 } = await 环境(t);
  const 甲 = 客户端(), 乙 = 客户端();
  const a = 管理.生成(owner, "A");
  const b = 管理.重发(owner, "A", a.inviteId);
  assert.equal(甲.申请(a.code), null);
  const 旧页 = 管理.查阅(owner, 甲.申请(b.code));
  const c = 管理.重发(owner, "A", b.inviteId);
  assert.equal(管理.答复(owner, 旧页.reviewId, "approve"), null);
  assert.equal(管理.取消(owner, "A", b.inviteId), false);
  assert.equal(管理.重发(owner, "A", a.inviteId), null);
  const 新页 = 管理.查阅(owner, 乙.申请(c.code));
  assert.equal(新页.clientId, 乙.clientId);
  assert.ok(管理.取消(owner, "A", c.inviteId));
  assert.equal(管理.答复(owner, 新页.reviewId, "approve"), null);
  const d = 管理.生成(owner, "A");
  const 页 = 管理.查阅(owner, 甲.申请(d.code));
  assert.deepEqual(管理.答复(owner, 页.reviewId, "reject"), { approved: false });
  assert.equal(乙.申请(d.code), null);
  const e = 管理.生成(owner, "A");
  assert.ok(管理.取消(owner, "A", e.inviteId));
  assert.equal(甲.申请(e.code), null);
  assert.deepEqual(管理.待绑定(owner), []);
});

test("D06 原码到期、独立确认期限及时间回拨，已过期码与申请不能复活", async t => {
  const { owner, 管理, 客户端 } = await 环境(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const 客 = 客户端();
  const a = 管理.生成(owner, "A"), b = 管理.生成(owner, "B");
  assert.equal(a.deadline, now + 300000);
  now += 299000;
  const 页 = 管理.查阅(owner, 客.申请(b.code));
  assert.equal(页.confirmBy, now + 300000);
  now += 1000;
  assert.equal(客.申请(a.code), null);
  now = 页.confirmBy;
  assert.equal(管理.答复(owner, 页.reviewId, "approve"), null);
  now = a.deadline - 1;
  assert.equal(客.申请(a.code), null);
  assert.equal(管理.答复(owner, 页.reviewId, "approve"), null);
  assert.deepEqual(管理.待绑定(owner), []);
});

test("D06 每个客户端和每个邀请分别限次，冷却期内不消费正确码，不影响其他组合", async t => {
  const { owner, 管理, 客户端 } = await 环境(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const a = 管理.生成(owner, "A"), b = 管理.生成(owner, "B");
  const 甲 = 客户端(), 乙 = 客户端();
  for (let i = 0; i < 5; i++) assert.equal(甲.申请(a.inviteId + "." + "!".repeat(32)), null);
  assert.equal(甲.申请(b.code), null);
  assert.equal(乙.申请(a.code), null);
  assert.ok(乙.申请(b.code));
  now += 59999;
  assert.equal(甲.申请(a.code), null);
  now += 1;
  assert.ok(甲.申请(a.code));
});

test("D06 分支变化、客户端注销、范围异常均不能继承旧申请", async t => {
  const { owner, 管理, 客户端, 宿主, 范围 } = await 环境(t);
  const 客 = 客户端();
  const a = 管理.生成(owner, "A");
  范围.branch = "other";
  assert.equal(客.申请(a.code), null);
  范围.branch = "develop";
  assert.equal(客.申请(a.code), null);
  const b = 管理.生成(owner, "A");
  const 页 = 管理.查阅(owner, 客.申请(b.code));
  宿主.注销(客.clientId);
  assert.equal(管理.答复(owner, 页.reviewId, "approve"), null);
  assert.deepEqual(管理.待绑定(owner), []);
  范围.actions = ["unknown"];
  assert.equal(管理.生成(owner, "B"), null);
});

test("D06 两个独占宿主不可并行，重启不恢复未兑换码、待审申请、凭据和已批准授权", async t => {
  const { owner, 管理, 客户端, 宿主, 打开, 库, 策略 } = await 环境(t);
  await assert.rejects(打开());
  await assert.rejects(创建客户端接入端(库, { ...策略, 消费兑换: () => ({}) }), /邀请来源无效/);
  const 客 = 客户端();
  const a = 管理.生成(owner, "A");
  const 页 = 管理.查阅(owner, 客.申请(管理.生成(owner, "B").code));
  const 已批 = 管理.查阅(owner, 客.申请(管理.生成(owner, "C").code));
  const { binding } = 管理.答复(owner, 已批.reviewId, "approve");
  await 宿主.关闭();
  const 新 = await 打开();
  assert.deepEqual(新.管理.待绑定(owner), []);
  assert.equal(新.客户端().申请(a.code), null);
  assert.equal(新.管理.答复(owner, 页.reviewId, "approve"), null);
  assert.deepEqual(await 客.读(binding), { ok: false });
  assert.equal(新.管理.生成(owner, "C"), null);
  assert.ok(新.管理.生成(owner, "A"));
});

test("D06 严格隔离失效不能消费码，凭据恢复须重新签发", async t => {
  const 依据 = new AbortController(), 源 = {};
  const { owner, 管理, 客户端 } = await 环境(t, { accessMode: "strict", 取隔离依据: () => 依据.signal });
  const 客 = 客户端(源);
  const a = 管理.生成(owner, "A");
  依据.abort();
  assert.equal(客.申请(a.code), null);
  assert.equal(管理.待绑定(owner)[0].applicationId, null);
});

test("D06 消费写盘故障不产生申请，重启后旧码仍作废", async t => {
  const { owner, 管理, 宿主, 客户端, 打开 } = await 环境(t);
  const 客 = 客户端();
  const a = 管理.生成(owner, "A");
  const 原 = DatabaseSync.prototype.prepare;
  const mock = t.mock.method(DatabaseSync.prototype, "prepare", function(sql) {
    if (sql.startsWith("DELETE FROM invitations WHERE")) throw new Error("EIO");
    return 原.call(this, sql);
  });
  assert.equal(客.申请(a.code), null);
  assert.ok(mock.mock.callCount() > 0);
  mock.mock.restore();
  assert.equal(管理.生成(owner, "B"), null);
  await 宿主.关闭();
  const 新 = await 打开();
  assert.equal(新.客户端().申请(a.code), null);
  assert.ok(新.管理.生成(owner, "A"));
});

test("D06 子进程签发后突然退出，库仅含校验值与范围，接管时清理旧码而不恢复授权", async t => {
  const { 库, 文件, 宿主, 打开, owner } = await 环境(t);
  await 宿主.关闭();
  const 模块 = new URL("../lib/panel-admission.js", import.meta.url).href;
  const 代码 = `
    import { 创建客户端接入端 } from ${JSON.stringify(模块)};
    import { writeSync } from "node:fs";
    const owner = { principal: { kind: "owner" }, interactions: "answer", signal: new AbortController().signal };
    const 服务 = await 创建客户端接入端(${JSON.stringify(库)}, {
      当前管理入口: () => owner.signal,
      读取邀请范围: (_, sessionId) => ({
        sessionId, worktree: "fixture", branch: "develop", actions: ["status"], expiresAt: Date.now() + 300000
      }),
    });
    writeSync(1, 服务.管理.生成(owner, "A").code);
    process.exit(0);
  `;
  const 子 = spawnSync(process.execPath, ["--input-type=module", "-e", 代码], { encoding: "utf8", timeout: 15000 });
  assert.equal(子.status, 0);
  assert.equal(子.stdout.length, 55);
  const db = new DatabaseSync(文件, { readOnly: true });
  try {
    const 行 = db.prepare("SELECT * FROM invitations").all();
    assert.equal(行.length, 1);
    assert.equal(行[0].digest.length, 64);
    assert.equal(JSON.parse(行[0].scope).sessionId, "A");
    assert.ok(!readFileSync(文件).includes(子.stdout.slice(23)));
  } finally { db.close(); }
  const 新 = await 打开();
  assert.equal(新.客户端().申请(子.stdout), null);
  assert.ok(新.管理.生成(owner, "A"));
});

test("D06 重发登记故障作废原待审决定，重启也不能续批", async t => {
  const { owner, 管理, 宿主, 客户端, 打开 } = await 环境(t);
  const a = 管理.生成(owner, "A");
  const 页 = 管理.查阅(owner, 客户端().申请(a.code));
  const 原 = DatabaseSync.prototype.prepare;
  const mock = t.mock.method(DatabaseSync.prototype, "prepare", function(sql) {
    if (sql.startsWith("INSERT INTO invitations")) throw new Error("EIO");
    return 原.call(this, sql);
  });
  assert.equal(管理.重发(owner, "A", a.inviteId), null);
  mock.mock.restore();
  assert.equal(管理.答复(owner, 页.reviewId, "approve"), null);
  await 宿主.关闭();
  const 新 = await 打开();
  assert.equal(新.管理.答复(owner, 页.reviewId, "approve"), null);
  assert.deepEqual(新.宿主.待收尾(), []);
  assert.ok(新.管理.生成(owner, "A"));
});

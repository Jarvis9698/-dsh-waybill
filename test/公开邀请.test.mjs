import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { 创建公开邀请服务, 公开邀请指令 } from "../lib/public-invitations.js";

function 场景(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const owner = {}, 甲 = {}, 乙 = {}, 登记 = new Map([[甲, randomUUID()], [乙, randomUUID()]]);
  const target = { sessionId: "fixture-dialog", createdAt: 1, revision: 2 };
  const 状态 = { now: 1000, 可用: true };
  const 打开 = () => 创建公开邀请服务({
    db, 时钟: () => 状态.now,
    核对管理: 人 => 人 === owner,
    核对目标: x => 状态.可用 && x.sessionId === target.sessionId &&
      x.createdAt === target.createdAt && x.revision === target.revision,
    验证申请方: peer => 登记.get(peer)
  });
  const s = 打开();
  const 签发 = () => s.生成(owner, target);
  const 新单 = inviteId => ({ op: "apply", inviteId, requestId: randomUUID() });
  return { s, db, owner, 甲, 乙, 登记, target, 状态, 打开, 签发, 新单 };
}

test("公开编号不含目标，冒用登记字段、旧码和非管理端均不能消费", t => {
  const { s, target, 甲, 登记, 签发, 新单, owner } = 场景(t);
  assert.equal(s.生成(甲, target), null);
  const { inviteId, instruction } = 签发();
  assert.equal(签发(), null);
  assert.equal(instruction, 公开邀请指令(inviteId));
  assert.ok(instruction.includes(inviteId) && !instruction.includes(target.sessionId));
  assert.throws(() => 公开邀请指令("x".repeat(22) + "." + "y".repeat(32)));
  const req = 新单(inviteId);
  for (const bad of [null, {}, 登记.get(甲), { clientId: 登记.get(甲) }]) {
    assert.deepEqual(s.处理(bad, req), { status: "unavailable" });
    assert.equal(s.管理(bad, inviteId), null);
  }
  for (const bad of [{ clientId: 登记.get(甲) }, { op: "approve" }, { op: "check" }, { requestId: 1 }]) {
    assert.deepEqual(s.处理(甲, { ...req, ...bad }), { status: "unavailable" });
  }
  assert.equal(s.管理(owner, inviteId).status, "open");
});

test("一份邀请最多一份申请，重开核对两端一致，其他档案无权查看", t => {
  const { s, db, 甲, 乙, 登记, 签发, 新单, owner, 打开 } = 场景(t);
  const { inviteId } = 签发();
  const req = 新单(inviteId);
  const a = s.处理(甲, req);
  assert.equal(a.status, "pending");
  assert.equal(a.clientId, 登记.get(甲));
  assert.match(a.comparison, /^\d{6}$/);
  const view = s.管理(owner, inviteId);
  assert.equal(view.comparison, a.comparison);
  assert.equal(view.requestId, req.requestId);
  const s2 = 打开();
  for (const op of ["apply", "check"]) {
    assert.deepEqual(s2.处理(甲, { ...req, op }), a);
    assert.deepEqual(s2.处理(乙, { ...req, op }), { status: "unavailable" });
  }
  assert.equal(s2.处理(乙, 新单(inviteId)).status, "unavailable");
  assert.equal(s2.处理(甲, 新单(inviteId)).status, "unavailable");
  assert.equal(db.prepare("SELECT count(*) AS n FROM public_invites WHERE state='pending'").get().n, 1);
  assert.equal(s2.管理(owner, inviteId, "approve", req.requestId), null);
  assert.equal(s2.管理(owner, inviteId, "reject", randomUUID()), null);
  assert.equal(s2.管理(owner, inviteId, "cancel"), null);
  assert.equal(签发(), null);
  assert.equal(s2.管理(owner, inviteId, "reject", req.requestId).status, "rejected");
  assert.equal(s.处理(甲, req).status, "rejected");
  const 新 = 签发();
  assert.notEqual(新.inviteId, inviteId);
  assert.equal(s.处理(甲, { ...req, inviteId: 新.inviteId }).status, "unavailable");
  assert.equal(s.管理(owner, 新.inviteId, "cancel").status, "cancelled");
  assert.equal(s.处理(乙, 新单(新.inviteId)).status, "unavailable");
});

test("邀请与审批独立计时，到点即失效，目标变化不继续", t => {
  const { s, 状态, 甲, 签发, 新单, owner } = 场景(t);
  const old = 签发();
  状态.now = old.deadline;
  assert.equal(s.处理(甲, 新单(old.inviteId)).status, "unavailable");
  const 新 = 签发(), req = 新单(新.inviteId);
  状态.now = 新.deadline - 1;
  状态.可用 = false;
  assert.equal(s.处理(甲, req).status, "unavailable");
  状态.可用 = true;
  const a = s.处理(甲, req);
  assert.equal(a.confirmBy, 状态.now + 300000);
  状态.可用 = false;
  assert.equal(s.管理(owner, 新.inviteId), null);
  assert.equal(s.处理(甲, req).status, "unavailable");
  状态.now = a.confirmBy;
  状态.可用 = true;
  assert.equal(s.处理(甲, req).status, "expired");
  assert.ok(签发());
});

test("永久、限时和单次任务独立，改期不能续窗口，旧审批快照即使改回也失效", t => {
  const { s, owner, 甲, target, 状态, 新单, 打开 } = 场景(t);
  const original = { bindingUntil: null, timeoutMinutes: null };
  for (const bad of [{}, { bindingUntil: 状态.now }, { bindingUntil: 253402300800000 },
      { timeoutMinutes: 0 }, { timeoutMinutes: 35792 }, { timeoutMinutes: 1.1 }, { actions: [] }]) {
    assert.equal(s.生成(owner, target, Object.keys(bad).length ? { ...original, ...bad } : bad), null);
  }
  const invite = s.生成(owner, target);
  assert.equal(invite.bindingUntil, null);
  assert.equal(invite.timeoutMinutes, null);
  const [open] = s.列出(owner);
  const end = 状态.now + 90000;
  const limited = { bindingUntil: end, timeoutMinutes: 35791 };
  assert.equal(s.改期(甲, open, limited), null);
  assert.equal(s.改期(owner, open, limited).deadline, end);
  assert.equal(s.改期(owner, open, original), null);
  const [short] = s.列出(owner);
  assert.equal(s.改期(owner, short, original).deadline, end);
  状态.now += 30000;
  const req = 新单(invite.inviteId);
  const receipt = s.处理(甲, req);
  assert.equal(receipt.confirmBy, 状态.now + 300000);
  const [first] = s.列出(owner);
  const later = { bindingUntil: 253402300799999, timeoutMinutes: 1 };
  assert.equal(s.改期(owner, first, later).deadline, receipt.confirmBy);
  const [after] = 打开().列出(owner);
  assert.equal(after.timeoutMinutes, 1);
  assert.equal(after.bindingUntil, later.bindingUntil);
  assert.equal(after.comparison, receipt.comparison);
  assert.equal(s.改期(owner, after, original).deadline, receipt.confirmBy);
  assert.equal(s.改期(owner, first, limited), null);
  assert.equal(s.管理(owner, first.inviteId, "reject", first.requestId, first), null);
  assert.equal(s.改期(owner, s.列出(owner)[0], limited).deadline, end);
  const [last] = s.列出(owner);
  状态.now = end;
  assert.equal(s.改期(owner, last, original), null);
  assert.deepEqual(s.处理(甲, { ...req, op: "check" }), { status: "expired" });
  assert.deepEqual(s.列出(owner), []);
  assert.ok(s.生成(owner, target));
});

test("签发时限早于邀请与确认截止，写入失败不改变旧设置", t => {
  const { s, owner, 甲, target, 状态, 新单, db } = 场景(t);
  const end = 状态.now + 60000;
  const invite = s.生成(owner, target, { bindingUntil: end, timeoutMinutes: 17 });
  assert.equal(invite.deadline, end);
  assert.equal(s.处理(甲, 新单(invite.inviteId)).confirmBy, end);
  const [before] = s.列出(owner);
  db.exec("CREATE TRIGGER fail BEFORE UPDATE ON public_invites BEGIN SELECT RAISE(ABORT,'test'); END");
  assert.throws(() => s.改期(owner, before, { bindingUntil: null, timeoutMinutes: null }));
  assert.deepEqual(s.列出(owner), [before]);
});

test("旧入口与公开邀请互斥到各自截止时刻，读取占用不写库", t => {
  const { s, db, owner, 甲, target, 状态, 签发, 新单 } = 场景(t);
  const check = busy => {
    const count = () => db.prepare("SELECT total_changes() AS n").get().n;
    const before = count();
    assert.deepEqual(s.占用(), new Set(busy ? [target.sessionId] : []));
    assert.equal(count(), before);
  };
  check(false);
  const first = 签发();
  check(true);
  状态.now = first.deadline;
  check(false);
  const second = 签发();
  状态.now = second.deadline - 1;
  const reply = s.处理(甲, 新单(second.inviteId));
  状态.now = second.deadline;
  check(true);
  状态.now = reply.confirmBy;
  check(false);
  const third = 签发();
  assert.equal(s.管理(owner, third.inviteId, "cancel").status, "cancelled");
  check(false);
});

test("待绑定列表从原库恢复，不写过期数据，旧快照不能结束已变更的申请", t => {
  const { s, db, owner, 甲, 乙, 状态, 签发, 新单, 打开 } = 场景(t);
  const { inviteId } = 签发();
  const [open] = s.列出(owner);
  assert.equal(open.status, "open");
  assert.equal(s.列出(乙), null);
  const req = 新单(inviteId);
  const receipt = s.处理(甲, req);
  const other = 打开();
  const [pending] = other.列出(owner);
  assert.equal(pending.status, "pending");
  assert.equal(pending.comparison, receipt.comparison);
  assert.equal(other.管理(owner, inviteId, "cancel", null, open), null);
  for (const key of ["revision", "createdAt", "sessionId", "deadline", "clientId", "comparison", "requestId"]) {
    assert.equal(other.管理(owner, inviteId, "reject", req.requestId, { ...pending, [key]: null }), null, key);
  }
  assert.equal(other.管理(乙, inviteId, "reject", req.requestId, pending), null);
  const changes = () => db.prepare("SELECT total_changes() AS n").get().n;
  const n = changes();
  状态.now = receipt.confirmBy;
  assert.deepEqual(other.列出(owner), []);
  assert.equal(changes(), n);
  assert.equal(other.管理(owner, inviteId, "reject", req.requestId, pending), null);
  assert.equal(other.处理(甲, { ...req, op: "check" }).status, "expired");
});

test("限频按档案跨服务重开，另一档案不受影响", t => {
  const { s, 打开, 甲, 乙, 新单, 签发 } = 场景(t);
  for (let i = 0; i < 5; i++) s.处理(甲, 新单("WB-" + "a".repeat(32)));
  const req = 新单(签发().inviteId);
  assert.equal(打开().处理(甲, req).status, "unavailable");
  assert.equal(s.处理(乙, req).status, "pending");
});

test("落盘失败不返回成功也不占用邀请", t => {
  const { s, db, owner, 甲, 签发, 新单 } = 场景(t);
  const req = 新单(签发().inviteId);
  db.exec("CREATE TRIGGER fail BEFORE UPDATE ON public_invites BEGIN SELECT RAISE(ABORT,'test'); END");
  assert.throws(() => s.处理(甲, req));
  db.exec("DROP TRIGGER fail");
  assert.equal(s.管理(owner, req.inviteId).status, "open");
  assert.equal(s.处理(甲, { ...req, op: "check" }).status, "unavailable");
});

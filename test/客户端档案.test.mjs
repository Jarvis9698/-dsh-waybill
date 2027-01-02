import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { 外部对话短号 } from "../lib/panel-targets.js";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { 创建身份入口 } from "../lib/client-identity.js";
import { 创建提问保护 } from "../lib/panel-host.js";

const 密钥 = () => generateKeyPairSync("ed25519");
const 导出 = pair => pair.publicKey.export({ format: "der", type: "spki" }).toString("hex");
const 签名 = (pair, ...values) => sign(null, Buffer.from(JSON.stringify(["waybill-id-v2", ...values])), pair.privateKey).toString("hex");

function 场景(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const owner = {}, program = 密钥(), profile = 密钥(), service = randomUUID();
  const 时间 = { now: Date.now() };
  const config = { db, service, 服务私钥: 密钥().privateKey, 时钟: () => 时间.now,
    允许配对: x => x === owner, 核对管理: x => x === owner, 核对目标: () => !时间.占用,
    目标简称: () => "同名示例🧵".repeat(8) };
  const api = 创建身份入口(config);
  const record = { service, installation: randomUUID(), program: "codex", programKey: 导出(program) };
  const { inviteId } = api.生成(owner, { sessionId: "fixture", createdAt: 1, revision: 1 });
  const threadId = randomUUID();
  const source = createHash("sha256").update(JSON.stringify(["waybill-id-v2", "source", service, "codex", threadId])).digest("hex");
  const header = [service, record.installation, source, randomUUID(),
    导出(profile), "apply", inviteId, randomUUID(), randomBytes(16).toString("hex")];
  function 开始(h = header, key = program, 入口 = api) {
    return 入口.交换({ action: "begin", header: h, signature: 签名(key, "begin", ...h) });
  }
  function 证明({ nonce, deadline }, h = header, key = profile) {
    return { action: "finish", nonce, proof: 签名(key, "prove", ...h, nonce, deadline),
      ...(h[5] === "apply" && { threadId }) };
  }
  return { api, owner, 时间, config, program, record, header, 开始, 证明, db, view: () => api.管理(owner, inviteId) };
}

test("只有管理端能配对，同一程序不覆盖原安装，不接受另一服务", t => {
  const { api, owner, config, record, 开始, db } = 场景(t);
  assert.equal(api.配对({}, record), false);
  assert.equal(api.配对(owner, { ...record, scope: randomBytes(32).toString("hex") }), false);
  assert.equal(api.配对(owner, { ...record, account: "ignored" }), false);
  assert.equal(开始(), null);
  assert.equal(api.配对(owner, record), true);
  assert.equal(api.配对(owner, record), true);
  assert.equal(api.配对(owner, { ...record, programKey: 导出(密钥()), installation: randomUUID() }), false);
  assert.equal(api.配对(owner, { ...record, program: "other", programKey: 导出(密钥()), installation: randomUUID() }), true);
  assert.equal(db.prepare("SELECT count(*) n FROM paired_programs").get().n, 2);
  assert.equal(开始(undefined, 密钥()), null);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM verified_profiles").get().n, 0);
  assert.throws(() => 创建身份入口({ ...config, service: randomUUID() }));
  assert.throws(() => 创建身份入口({ ...config, 服务私钥: 密钥().privateKey }));
  db.exec("DELETE FROM identity_service");
  assert.throws(() => 创建身份入口(config));
});

test("原生号与已核验的来源不符时不登记，拒绝后清除申请显示号", t => {
  const { api, owner, record, 开始, 证明, db, view } = 场景(t);
  api.配对(owner, record);
  for (const threadId of [undefined, randomUUID(), "bad"]) {
    assert.equal(api.交换({ ...证明(开始()), threadId }), null);
    assert.equal(view().status, "open");
    assert.equal(db.prepare("SELECT COUNT(*) n FROM verified_profiles").get().n, 0);
  }
  const proof = 证明(开始());
  const result = JSON.parse(api.交换(proof).payload);
  assert.equal(result.status, "pending");
  assert.ok(!JSON.stringify(result).includes(proof.threadId));
  const [row] = api.列出(owner);
  assert.equal(row.threadId, proof.threadId);
  assert.equal(api.申请程序(row.clientId, randomUUID()), undefined);
  assert.equal(api.申请程序(row.clientId, row.threadId), "codex");
  api.管理(owner, row.inviteId, "reject", row.requestId);
  assert.equal(db.prepare("SELECT thread_id FROM public_invites").get().thread_id, null);
});

function 待审批(t) {
  const env = 场景(t);
  const { api, record, owner, 开始, 证明, header } = env;
  api.配对(owner, record);
  assert.equal(JSON.parse(api.交换(证明(开始())).payload).status, "pending");
  const [row] = api.列出(owner), 保护 = new Set();
  function 恢复(服务) {
    服务.恢复保护(rows => {
      保护.clear();
      for (const x of rows) 保护.add(x.target);
    });
  }
  function 查(服务, h = header, key) {
    const data = [...h];
    data[5] = "check";
    return JSON.parse(服务.交换(证明(开始(data, undefined, 服务), data, key)).payload);
  }
  return { ...env, row, 保护, 恢复, 查 };
}

test("身份02 批准必须持有完整同版快照、有效档案和保护，停用后仅可解绑", t => {
  const { api, db, owner, row, 恢复, 查, 保护, config, header } = 待审批(t);
  const approve = (r = row) => api.决定(owner, r, "approve", () => true);
  assert.equal(approve(), null);
  恢复(api);
  assert.equal(api.决定({}, row, "approve", () => true), null);
  assert.equal(api.决定(owner, row, "approve", () => false), null);
  for (const field of Object.keys(row)) assert.equal(approve({ ...row, [field]: "changed" }), null, field);
  db.exec("UPDATE verified_profiles SET active=0");
  assert.equal(approve(), null);
  db.exec("UPDATE verified_profiles SET active=1");
  assert.equal(保护.size, 0);
  assert.deepEqual(approve(), { status: "approved" });
  assert.equal(approve(), null);
  const [grant] = api.列出(owner);
  assert.ok(grant.bindingId && !grant.threadId);
  assert.equal(grant.callCount, 0);
  assert.ok(保护.has(row.sessionId));
  assert.equal(api.生成(owner, row), null);
  const original = 查(api);
  assert.deepEqual(original, { status: "approved", clientId: row.clientId, bindingId: grant.bindingId });
  const 新 = 创建身份入口(config);
  assert.equal(查(新).status, "unavailable", "恢复提问保护之前不能报告绑定可用");
  assert.throws(() => 新.恢复保护(() => { throw new Error("保护中断"); }), /保护中断/);
  assert.equal(查(新).status, "unavailable");
  恢复(新);
  assert.deepEqual(查(新), original);
  const 错档 = [...header], key = 密钥();
  错档[4] = 导出(key);
  assert.equal(查(新, 错档, key).status, "unavailable");
  db.exec("UPDATE paired_programs SET active=0");
  assert.equal(新.关系有效(grant), false);
  assert.equal(新.改期(owner, grant, { bindingUntil: null, timeoutMinutes: 42 }), null);
  assert.deepEqual(新.决定(owner, grant, "revoke", () => true), { status: "revoked" });
  assert.equal(保护.size, 0);
  db.exec("UPDATE paired_programs SET active=1");
  assert.deepEqual(查(新), { status: "revoked" });
  assert.ok(新.生成(owner, row));
  assert.deepEqual(查(新), { status: "revoked" });
});

function 任务场景(t) {
  const env = 待审批(t);
  const { api, owner, 恢复, header, 证明, program } = env;
  恢复(api);
  function 请求头(op, ref, request) {
    const data = [...header.slice(0, 5), op, ref, request, randomBytes(16).toString("hex")];
    return { action: "begin", header: data, signature: 签名(program, "begin", ...data) };
  }
  function 对话(op, ref) {
    const msg = 请求头(op, ref, randomUUID());
    return JSON.parse(api.交换(证明(api.交换(msg), msg.header)).payload);
  }
  function 新增(i = 1, 批准 = true) {
    const { inviteId } = api.生成(owner, { sessionId: "fixture-" + i, createdAt: i, revision: 1 });
    assert.equal(对话("apply", inviteId).status, "pending");
    const 原 = () => api.列出(owner).find(x => x.inviteId === inviteId);
    if (批准) assert.equal(api.决定(owner, 原(), "approve", () => true).status, "approved");
    return 原();
  }
  function 任务(bindingId, action = "dispatch") {
    const body = Buffer.from("模拟请求"), digest = createHash("sha256").update(body).digest("hex");
    const msg = 请求头(action, bindingId, digest);
    const challenge = api.开始任务(msg);
    const proof = challenge && 证明(challenge, msg.header);
    return { msg, proof, check: changes => api.核对任务(proof, { bindingId, body, action, ...changes }) };
  }
  return { ...env, 任务, 新增, 请求头, 列表: (after = "") => 对话("list", after) };
}

function 派单场景(t) {
  const env = 任务场景(t);
  const { api, 证明, 请求头, 新增 } = env;
  const { bindingId } = 新增(), taskId = randomUUID();
  const 投递 = [], stop = Promise.withResolvers();
  const 发送 = (许可, text, 记领取, 报事件, 记领取失败) => {
    投递.push({ 许可, text, 记领取, 报事件, 记领取失败 });
    return stop.promise;
  };
  function 请求(text, { service = api, ref = bindingId, id = taskId, 修改, ms, signal, offset, limit = 2048 } = {}) {
    const read = offset !== undefined;
    const tail = read ? Buffer.alloc(8) : Buffer.from(text ?? "");
    if (read) {
      tail.writeUInt32BE(offset, 0);
      tail.writeUInt32BE(limit, 4);
    }
    const body = Buffer.concat([Buffer.from(id), tail, ...(ms === undefined ? [] : [Buffer.alloc(4)])]);
    if (ms !== undefined) body.writeUInt32BE(ms, body.length - 4);
    const begin = 请求头(read ? "reply" : text === undefined ? "status" : "dispatch", ref, createHash("sha256").update(body).digest("hex"));
    const call = msg => service.处理任务(msg, 发送, () => true, signal);
    assert.equal(service.交换(begin), null);
    const proof = 证明(call(begin), begin.header);
    const finish = { ...proof, body: (修改 ?? body).toString("base64url") };
    const result = call(finish);
    assert.equal(call(finish), null);
    if (result instanceof Promise) return result.then(read => JSON.parse(read().payload));
    return result && JSON.parse(result.payload);
  }
  return { ...env, bindingId, taskId, 请求, 投递, stop };
}

test("派单01 长任务仅显式读取原单，签名覆盖字节范围，撤权和重开不恢复正文", async t => {
  const { 请求, api, owner, taskId, 投递, stop, 时间, db, config, 恢复, 新增 } = 派单场景(t);
  const read = (offset = 0, opts) => 请求(undefined, { offset, limit: 5, ...opts });
  assert.equal(read().state, "unknown");
  assert.equal(请求("一").state, "accepted");
  投递[0].记领取();
  assert.deepEqual(read(), { taskId, state: "running" });
  时间.now += 31000;
  assert.equal(投递[0].许可.复核(), false);
  stop.resolve({ state: "completed", 答复: { text: "首🧵本单", truncated: false } });
  await new Promise(setImmediate);
  assert.deepEqual(请求(), { taskId, state: "completed" });
  assert.deepEqual(请求("一"), 请求());
  assert.equal(read(0, { ref: 新增(2).bindingId }).state, "unknown");
  assert.equal(read(0, { 修改: Buffer.concat([Buffer.from(taskId), Buffer.alloc(8)]) }), null);
  assert.equal(read(1).state, "invalid_offset");
  assert.equal(read(13).state, "invalid_offset");
  for (const limit of [3, 8193]) assert.equal(read(0, { limit }), null);
  assert.equal(read(65536), null);
  const first = read();
  assert.equal(Buffer.from(first.body, "base64url").toString(), "首");
  assert.ok(first.more && !first.truncated && first.nextOffset === 3);
  assert.deepEqual(read(), first);
  assert.equal(Buffer.from(read(3).body, "base64url").toString(), "🧵");
  assert.equal(投递.length, 1);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM public_tasks").all()).includes("本单"));
  const service = 创建身份入口(config);
  恢复(service);
  assert.deepEqual(read(0, { service }), { taskId, state: "reply_missing" });
  const row = api.列出(owner).find(x => x.bindingId === 投递[0].许可.bindingId);
  assert.ok(api.决定(owner, row, "revoke", () => true));
  assert.deepEqual(read(3), { taskId, state: "unavailable" });
});

test("派单01 完成无正文、失败及超限答复分别处理，读取不增加领取", async t => {
  for (const [state, text, expected] of [
    ["completed", " ", "reply_missing"], ["failed", "不公开", "failed"],
    ["completed", "文".repeat(22000), "completed"]
  ]) {
    const { 请求, 投递, stop } = 派单场景(t);
    请求("任务");
    投递[0].记领取();
    stop.resolve({ state, 答复: { text, truncated: false } });
    await new Promise(setImmediate);
    const page = 请求(undefined, { offset: 65532 });
    assert.equal(page.state, expected);
    if (expected === "completed") {
      assert.ok(page.truncated && !page.more && page.nextOffset === 65535);
      assert.equal(Buffer.from(page.body, "base64url").toString(), "文");
    } else assert.ok(!("body" in page));
    assert.equal(投递.length, 1);
  }
});

test("派单01 超过 128 份淘汰最早的答复，仍能核对原单", async t => {
  const { 请求, 投递, stop } = 派单场景(t);
  const ids = Array.from({ length: 129 }, () => randomUUID());
  stop.resolve({ state: "completed", 答复: { text: "完成", truncated: false } });
  for (const id of ids) {
    assert.equal(请求("执行", { id }).state, "accepted");
    投递.at(-1).记领取();
    await new Promise(setImmediate);
  }
  assert.equal(请求(undefined, { id: ids[0] }).state, "completed");
  assert.equal(请求(undefined, { id: ids[0], offset: 0 }).state, "reply_missing");
  for (const id of [ids[1], ids[128]]) assert.ok(请求(undefined, { id, offset: 0 }).body);
  assert.equal(投递.length, 129);
});

for (const 情形 of ["改期", "撤权", "归档", "绑定到期", "占位账目变化"]) {
  test("派单03 原单到期收尾独立于投递凭据，仍核对原关系和任务：" + 情形, async t => {
    const { 请求, 投递, stop, 时间, api, owner, bindingId, db } = 派单场景(t);
    const row = () => api.列出(owner).find(x => x.bindingId === bindingId);
    assert.ok(api.改期(owner, row(), { bindingUntil: 时间.now + 120000, timeoutMinutes: 1 }));
    assert.equal(请求("限时").state, "accepted");
    const { 许可, 记领取 } = 投递[0];
    记领取();
    时间.now += 61000;
    assert.equal(许可.复核(), false);
    assert.equal(许可.可按时收尾(), true);
    if (情形 === "撤权") assert.ok(api.决定(owner, row(), "revoke", () => true));
    if (情形 === "改期") assert.ok(api.改期(owner, row(), { bindingUntil: null, timeoutMinutes: null }));
    if (情形 === "归档") 时间.占用 = true;
    if (情形 === "绑定到期") 时间.now += 60000;
    if (情形 === "占位账目变化") db.exec("UPDATE public_tasks SET state='needs_review'");
    assert.equal(许可.可按时收尾(), 情形 === "改期");
    assert.equal(许可.timeoutMinutes, 1);
    stop.resolve("needs_review");
    await new Promise(setImmediate);
    assert.equal(许可.可按时收尾(), false);
  });
}

test("派单01 等待到期、断开和并发续等互不影响，只在结单后返回原号与状态", async t => {
  const { 请求, taskId, 投递, stop } = 派单场景(t);
  const wait = (ms, signal) => 请求(undefined, { ms, signal });
  assert.equal(wait(100).state, "unknown");
  assert.equal(请求("原文").state, "accepted");
  assert.equal(wait(0), null);
  assert.equal(wait(20001), null);
  assert.equal(请求(undefined, { ms: 5, 修改: Buffer.concat([Buffer.from(taskId), Buffer.from([0, 0, 0, 4])]) }), null);
  const controller = new AbortController();
  const first = wait(5000, controller.signal);
  const second = wait(5000);
  controller.abort();
  assert.equal((await first).state, "unavailable");
  assert.deepEqual(await wait(10), { taskId, state: "accepted" });
  投递[0].记领取();
  assert.deepEqual(await wait(10), { taskId, state: "running" });
  const more = Array.from({ length: 7 }, () => wait(5000));
  assert.equal(wait(1000).state, "unavailable");
  stop.resolve("completed");
  for (const r of await Promise.all([second, ...more])) assert.deepEqual(r, { taskId, state: "completed" });
  assert.deepEqual(wait(5000), { taskId, state: "completed" });
  assert.equal(投递.length, 1);
});

for (const 变化 of ["解绑", "改期", "到期", "写回前失权"]) {
  test("派单01 等待中" + 变化 + "不能带出旧状态", { timeout: 1500 }, async t => {
    const { api, owner, 时间, 新增, 请求, 投递, stop, bindingId, taskId } = 派单场景(t);
    const row = () => api.列出(owner).find(x => x.bindingId === bindingId);
    assert.equal(请求("原文").state, "accepted");
    const waiting = 请求(undefined, { ms: 5000 });
    新增(2);
    if (变化 === "改期") assert.ok(api.改期(owner, row(), { bindingUntil: null, timeoutMinutes: 5 }));
    else if (变化 === "到期") {
      时间.now += 30000;
      stop.resolve("completed");
    } else {
      if (变化 === "写回前失权") {
        stop.resolve("completed");
        await Promise.resolve();
      }
      assert.ok(api.决定(owner, row(), "revoke", () => true));
    }
    assert.deepEqual(await waiting, { taskId, state: "unavailable" });
    stop.resolve("completed");
    assert.equal(投递.length, 1);
  });
}

test("派单01 重复签发相同任务只投一次，领取才计数，重开仍可查原回执", async t => {
  const { 请求, taskId, 投递, stop, db, config, 恢复, api, owner, bindingId } = 派单场景(t);
  const 原 = "原文 🧵\n 第二行 ";
  const 次数 = () => db.prepare("SELECT sum(calls) n FROM public_invites").get().n;
  const 显示 = service => service.核实次数(service.列出(owner)).get(bindingId);
  assert.deepEqual(请求(), { taskId, state: "unknown" });
  assert.equal(请求(原).state, "accepted");
  assert.equal(请求(原).state, "accepted");
  assert.equal(请求("改写").state, "conflict");
  assert.equal(次数(), 0);
  assert.equal(显示(api), 0);
  assert.equal(投递[0].text, 原);
  投递[0].记领取();
  assert.equal(请求().state, "running");
  assert.equal(显示(api), 1);
  assert.throws(投递[0].记领取);
  stop.resolve("completed");
  await new Promise(setImmediate);
  const service = 创建身份入口(config);
  恢复(service);
  assert.deepEqual(请求(undefined, { service }), { taskId, state: "completed" });
  assert.equal(请求(原, { service }).state, "completed");
  assert.equal(投递.length, 1);
  assert.equal(次数(), 1);
  assert.equal(显示(service), 1);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM public_tasks").all()).includes("原文"));
});

for (const 结单也失败 of [false, true]) {
  test("派单01 领取计数写入中断后保留待核实和解绑，重开不补投，结单写入失败=" + 结单也失败, async t => {
    const { api, owner, bindingId, 请求, 投递, stop, db, config, 恢复, 新增 } = 派单场景(t);
    const 另一单 = 新增(2);
    const 读 = service => service.列出(owner).find(x => x.bindingId === bindingId);
    assert.equal(请求("原文").state, "accepted");
    const 次数 = service => service.核实次数(service.列出(owner));
    assert.equal(次数(api).get(bindingId), 0);
    db.exec("CREATE TRIGGER lost BEFORE UPDATE OF calls ON public_invites BEGIN SELECT RAISE(ABORT,'full'); END");
    assert.throws(投递[0].记领取, /full/);
    db.exec("DROP TRIGGER lost");
    assert.equal(db.prepare("SELECT state FROM public_tasks").get().state, "accepted");
    assert.equal(次数(api).has(bindingId), false, "已观察领取后不能沿用事务回滚后的零次");
    if (结单也失败) db.exec("CREATE TRIGGER lost BEFORE UPDATE ON public_tasks BEGIN SELECT RAISE(ABORT,'full'); END");
    stop.resolve("needs_review");
    await new Promise(setImmediate);
    if (结单也失败) db.exec("DROP TRIGGER lost");
    assert.equal(db.prepare("SELECT state FROM public_tasks").get().state, 结单也失败 ? "accepted" : "needs_review");
    assert.equal(请求().state, "needs_review");
    assert.equal(次数(api).has(bindingId), false);
    assert.ok(api.关系有效(读(api)));
    const 新 = 创建身份入口(config);
    恢复(新);
    const 原页 = 读(新);
    assert.equal(原页.callCount, 0, "不改动授权快照");
    assert.equal(次数(新).has(bindingId), false);
    assert.equal(次数(新).get(另一单.bindingId), 0);
    assert.equal(db.prepare("SELECT sum(calls) n FROM public_invites").get().n, 0);
    assert.equal(请求("原文", { service: 新 }).state, "needs_review");
    assert.equal(投递.length, 1);
    assert.ok(新.关系有效(原页));
    assert.equal(新.决定(owner, { ...原页, callCount: 1 }, "revoke", () => true), null);
    assert.deepEqual(新.改期(owner, 原页, { bindingUntil: null, timeoutMinutes: 5 }),
      { status: "updated", bindingUntil: null, timeoutMinutes: 5 });
    assert.equal(新.决定(owner, 原页, "revoke", () => true), null);
    assert.deepEqual(新.决定(owner, 读(新), "revoke", () => true), { status: "revoked" });
  });
}

for (const state of ["not_sent", "expired_unclaimed", "running"]) {
  test("派单01 重开仍能核对明确的领取次数：" + state, async t => {
    const { api, owner, bindingId, 请求, 投递, stop, config, 恢复 } = 派单场景(t);
    assert.equal(请求("原文").state, "accepted");
    const 已领取 = state === "running";
    if (已领取) 投递[0].记领取();
    else stop.resolve(state);
    await new Promise(setImmediate);
    const 次数 = service => service.核实次数(service.列出(owner)).get(bindingId);
    assert.equal(次数(api), 已领取 ? 1 : 0);
    const 新 = 创建身份入口(config);
    恢复(新);
    assert.equal(请求(undefined, { service: 新 }).state, 已领取 ? "needs_review" : state);
    assert.equal(次数(新), 已领取 ? 1 : 0);
    stop.resolve("completed");
    await new Promise(setImmediate);
  });
}

test("派单01 字节变化、非法正文、无授权和写盘失败均不调用执行器", t => {
  const { 请求, 投递, taskId, db } = 派单场景(t);
  assert.equal(请求("内容", { 修改: Buffer.from(taskId + "改写") }), null);
  for (const text of ["", " ", "abc\0", Buffer.from([255]), "中".repeat(5462)]) assert.equal(请求(text), null);
  assert.equal(请求("内容", { ref: randomUUID() }).state, "unavailable");
  db.exec("CREATE TRIGGER diskfail BEFORE INSERT ON public_tasks BEGIN SELECT RAISE(ABORT,'full'); END");
  assert.throws(() => 请求("原文"), /full/);
  assert.equal(投递.length, 0);
  assert.equal(请求().state, "unknown");
});

test("派单01 收尾写盘失败不假报成功或永久运行，不再投递", async t => {
  const { 请求, 投递, db, stop } = 派单场景(t);
  assert.equal(请求("原文").state, "accepted");
  投递[0].记领取();
  db.exec("CREATE TRIGGER lost BEFORE UPDATE ON public_tasks BEGIN SELECT RAISE(ABORT,'full'); END");
  stop.resolve({ state: "completed", 答复: { text: "未落盘", truncated: false } });
  await new Promise(setImmediate);
  assert.equal(请求(undefined, { offset: 0 }).state, "needs_review");
  assert.equal(请求().state, "needs_review");
  assert.equal(请求("原文").state, "needs_review");
  assert.equal(投递.length, 1);
});

function 事件查询(env, id, { service = env.api, ref = env.bindingId } = {}) {
  const body = Buffer.concat([Buffer.from(id), Buffer.from("WB4:events")]);
  const begin = env.请求头("status", ref, createHash("sha256").update(body).digest("hex"));
  const 不调用 = () => { throw new Error("事件查询不应调用执行器"); };
  const call = msg => service.处理任务(msg, 不调用, () => true);
  const challenge = call(begin);
  assert.ok(challenge);
  const proof = env.证明(challenge, begin.header);
  const result = call({ ...proof, body: body.toString("base64url") });
  return result && JSON.parse(result.payload);
}

function 多绑定派单场景(t) {
  const env = 任务场景(t);
  const { api, 新增, 证明, 请求头 } = env;
  const 绑定1 = 新增(1), 绑定2 = 新增(2);
  const 投递 = [];
  const 发送 = (许可, text, 记领取, 报事件, 记领取失败) => {
    const 项 = { 许可, text, 记领取, 报事件, 记领取失败, stop: Promise.withResolvers() };
    投递.push(项);
    return 项.stop.promise;
  };
  function 发({ service = api, ref = 绑定1.bindingId, id = randomUUID(), text, offset, limit = 2048, ms, signal } = {}) {
    const read = offset !== undefined;
    const tail = read ? Buffer.alloc(8) : Buffer.from(text ?? "");
    if (read) {
      tail.writeUInt32BE(offset, 0);
      tail.writeUInt32BE(limit, 4);
    }
    const body = Buffer.concat([Buffer.from(id), tail, ...(ms === undefined ? [] : [Buffer.alloc(4)])]);
    if (ms !== undefined) body.writeUInt32BE(ms, body.length - 4);
    const action = read ? "reply" : text === undefined ? "status" : "dispatch";
    const begin = 请求头(action, ref, createHash("sha256").update(body).digest("hex"));
    const call = msg => service.处理任务(msg, 发送, () => true, signal);
    assert.equal(service.交换(begin), null);
    const challenge = call(begin);
    const proof = 证明(challenge, begin.header);
    const finish = { ...proof, body: body.toString("base64url") };
    const result = call(finish);
    assert.equal(call(finish), null);
    if (result instanceof Promise) return result.then(read => JSON.parse(read().payload));
    return result && JSON.parse(result.payload);
  }
  return { ...env, 绑定1, 绑定2, 投递, 发 };
}

test("派单04.1 同绑定忙时首次新单直接 not_sent，幂等冲突计数与重开不补投", async t => {
  const { api, owner, db, config, 恢复, 绑定1, 绑定2, 投递, 发 } = 多绑定派单场景(t);
  const 绑定1号 = 绑定1.bindingId, 绑定2号 = 绑定2.bindingId, clientId = 绑定1.clientId;
  const 次数 = service => service.核实次数(service.列出(owner));
  const 摘要 = (id, text) => createHash("sha256").update(Buffer.concat([Buffer.from(id), Buffer.from(text)])).digest("hex");
  function 禁先接收(id) {
    db.exec(`CREATE TRIGGER "no_accept_${id}" BEFORE INSERT ON public_tasks
      WHEN NEW.task='${id}' AND NEW.state<>'not_sent' BEGIN SELECT RAISE(ABORT,'必须直接写 not_sent'); END`);
  }
  function 查任务(id, 绑定号 = 绑定1号, 服务 = api) {
    return db.prepare("SELECT state,digest FROM public_tasks WHERE client=? AND binding=? AND task=?").get(clientId, 绑定号, id);
  }
  const A = randomUUID(), B = randomUUID(), C = randomUUID(), D = randomUUID(), E = randomUUID(), R = randomUUID();
  for (const id of [B, C, D, E, R]) 禁先接收(id);
  assert.equal(次数(api).get(绑定1号), 0);

  // A 未领取时 B、C 的首次返回、幂等和原单摘要。
  assert.equal((await 发({ ref: 绑定1号, id: A, text: "A任务" })).state, "accepted");
  assert.equal(投递.length, 1);
  assert.equal(投递[0].text, "A任务");
  const B1 = await 发({ ref: 绑定1号, id: B, text: "B任务" });
  assert.deepEqual(B1, { taskId: B, state: "not_sent" });
  assert.equal((await 发({ ref: 绑定1号, id: B, text: "B任务" })).state, "not_sent");
  assert.equal((await 发({ ref: 绑定1号, id: B })).state, "not_sent");
  assert.equal((await 发({ ref: 绑定1号, id: B, text: "B改文" })).state, "conflict");
  assert.equal(投递.length, 1);
  assert.equal(查任务(B).state, "not_sent");
  assert.equal(查任务(B).digest, 摘要(B, "B任务"));
  const C1 = await 发({ ref: 绑定1号, id: C, text: "C任务" });
  assert.deepEqual(C1, { taskId: C, state: "not_sent" });
  assert.equal((await 发({ ref: 绑定1号, id: C, text: "C任务" })).state, "not_sent");
  assert.equal((await 发({ ref: 绑定1号, id: C })).state, "not_sent");
  assert.equal((await 发({ ref: 绑定1号, id: C, text: "C改文" })).state, "conflict");
  assert.equal(查任务(C).digest, 摘要(C, "C任务"));
  assert.equal((await 发({ ref: 绑定1号, id: A, text: "A改文" })).state, "conflict");
  assert.equal((await 发({ ref: 绑定1号, id: A })).state, "accepted");
  assert.equal(次数(api).get(绑定1号), 0);
  assert.equal(db.prepare("SELECT sum(calls) n FROM public_invites").get().n, 0);

  // A 已领取后，B、C 的幂等仍为 not_sent；新单 D、E 同样立即拒绝。
  投递[0].记领取();
  assert.equal((await 发({ ref: 绑定1号, id: A })).state, "running");
  assert.equal(次数(api).get(绑定1号), 1);
  for (const [id, text] of [[B, "B任务"], [C, "C任务"]]) {
    assert.equal((await 发({ ref: 绑定1号, id })).state, "not_sent");
    assert.equal((await 发({ ref: 绑定1号, id, text })).state, "not_sent");
    assert.equal((await 发({ ref: 绑定1号, id, text: text + "改" })).state, "conflict");
  }
  for (const id of [D, E]) {
    assert.deepEqual(await 发({ ref: 绑定1号, id, text: "后发任务" }), { taskId: id, state: "not_sent" });
    assert.equal((await 发({ ref: 绑定1号, id })).state, "not_sent");
    assert.equal(查任务(id).digest, 摘要(id, "后发任务"));
  }
  assert.equal(投递.length, 1);
  assert.equal(次数(api).get(绑定1号), 1);

  // 拒单写入失败不能伪造 not_sent；未落盘时原号仍是 unknown，重试成功后才为 not_sent。
  db.exec(`CREATE TRIGGER "reject_fail_${R}" BEFORE INSERT ON public_tasks
    WHEN NEW.task='${R}' BEGIN SELECT RAISE(ABORT,'reject disk full'); END`);
  assert.throws(() => 发({ ref: 绑定1号, id: R, text: "拒单失败" }), /reject disk full/);
  assert.equal(查任务(R), undefined);
  assert.equal((await 发({ ref: 绑定1号, id: R })).state, "unknown");
  assert.equal(投递.length, 1);
  assert.equal(次数(api).get(绑定1号), 1);
  db.exec(`DROP TRIGGER "reject_fail_${R}"`);
  assert.deepEqual(await 发({ ref: 绑定1号, id: R, text: "拒单失败" }), { taskId: R, state: "not_sent" });
  assert.equal(查任务(R).digest, 摘要(R, "拒单失败"));
  assert.equal(查任务(R).state, "not_sent");
  assert.equal(投递.length, 1);

  // 异绑定独立，不受同 client 的其他绑定在途阻塞。
  const G = randomUUID(), G文本 = "异绑定任务";
  assert.equal((await 发({ ref: 绑定2号, id: G, text: G文本 })).state, "accepted");
  assert.equal(投递.length, 2);
  const G投递 = 投递.find(x => x.text === G文本);
  assert.ok(G投递);
  G投递.记领取();
  assert.equal(次数(api).get(绑定2号), 1);
  assert.equal((await 发({ ref: 绑定1号, id: B })).state, "not_sent");
  assert.equal((await 发({ ref: 绑定2号, id: G })).state, "running");
  G投递.stop.resolve("completed");
  await new Promise(setImmediate);
  assert.equal((await 发({ ref: 绑定2号, id: G })).state, "completed");

  // A 结束后旧拒单不补投；新单可正常进入 accepted。
  投递[0].stop.resolve("completed");
  await new Promise(setImmediate);
  assert.equal((await 发({ ref: 绑定1号, id: A })).state, "completed");
  for (const id of [B, C, D, E, R]) {
    assert.equal((await 发({ ref: 绑定1号, id })).state, "not_sent");
    assert.equal((await 发({ ref: 绑定1号, id, text: "重试" })).state, "conflict");
  }
  const F = randomUUID();
  assert.equal(投递.length, 2);
  assert.equal((await 发({ ref: 绑定1号, id: F, text: "A后新单" })).state, "accepted");
  assert.equal(投递.length, 3);
  const F投递 = 投递.find(x => x.text === "A后新单");
  F投递.stop.resolve("not_sent");
  await new Promise(setImmediate);
  assert.equal((await 发({ ref: 绑定1号, id: F })).state, "not_sent");
  assert.equal(次数(api).get(绑定1号), 1);
  assert.equal(次数(api).get(绑定2号), 1);

  // 重开后旧拒单仍是原终态，不补投、不改计数。
  const 新 = 创建身份入口(config);
  恢复(新);
  for (const id of [B, C, D, E, R]) {
    assert.equal((await 发({ service: 新, ref: 绑定1号, id })).state, "not_sent");
    assert.equal((await 发({ service: 新, ref: 绑定1号, id, text: "重试" })).state, "conflict");
  }
  assert.equal((await 发({ service: 新, ref: 绑定1号, id: B, text: "B任务" })).state, "not_sent");
  assert.equal((await 发({ service: 新, ref: 绑定1号, id: A })).state, "completed");
  assert.equal(次数(新).get(绑定1号), 1);
  assert.equal(次数(新).get(绑定2号), 1);
  assert.equal(投递.length, 3);
  assert.equal(db.prepare("SELECT sum(calls) n FROM public_invites").get().n, 2);
});

test("派单04.1 拒单与建单零写入不得宣告成功或调用执行器", t => {
  const { 请求, 投递, taskId, db } = 派单场景(t);
  const 次数 = () => db.prepare("SELECT sum(calls) n FROM public_invites").get().n;
  const 新号 = randomUUID(), 拒号 = randomUUID();
  db.exec(`CREATE TRIGGER "ignore_create" BEFORE INSERT ON public_tasks
    WHEN NEW.task='${新号}' BEGIN SELECT RAISE(IGNORE); END`);
  assert.throws(() => 请求("新单", { id: 新号 }), /无法登记任务/);
  assert.equal(db.prepare("SELECT count(*) n FROM public_tasks WHERE task=?").get(新号).n, 0);
  assert.equal(投递.length, 0);
  assert.equal(次数(), 0);
  assert.equal(请求(undefined, { id: 新号 }).state, "unknown");
  db.exec('DROP TRIGGER "ignore_create"');
  assert.equal(请求("新单", { id: 新号 }).state, "accepted");
  assert.equal(投递.length, 1);
  assert.equal(投递[0].text, "新单");

  db.exec(`CREATE TRIGGER "ignore_reject" BEFORE INSERT ON public_tasks
    WHEN NEW.task='${拒号}' BEGIN SELECT RAISE(IGNORE); END`);
  assert.throws(() => 请求("拒单", { id: 拒号 }), /无法登记拒单/);
  assert.equal(db.prepare("SELECT count(*) n FROM public_tasks WHERE task=?").get(拒号).n, 0);
  assert.equal(投递.length, 1);
  assert.equal(请求(undefined, { id: 拒号 }).state, "unknown");
  assert.equal(次数(), 0);
  db.exec('DROP TRIGGER "ignore_reject"');
  assert.equal(请求("拒单", { id: 拒号 }).state, "not_sent");
  assert.equal(请求(undefined, { id: 拒号 }).state, "not_sent");
  assert.equal(投递.length, 1);
  assert.equal(投递[0].text, "新单");
  assert.equal(次数(), 0);
});

test("派单04.1 结单写盘失败后新单可进执行器且原单不重投", async t => {
  const { 请求, 投递, stop, taskId, db } = 派单场景(t);
  const 原 = "原单";
  assert.equal(请求(原).state, "accepted");
  投递[0].记领取();
  db.exec("CREATE TRIGGER lost BEFORE UPDATE ON public_tasks BEGIN SELECT RAISE(ABORT,'full'); END");
  stop.resolve({ state: "completed", 答复: { text: "未落盘", truncated: false } });
  await new Promise(setImmediate);
  assert.equal(db.prepare("SELECT state FROM public_tasks WHERE task=?").get(taskId).state, "running");
  assert.equal(请求(undefined).state, "needs_review");
  assert.equal(请求(原).state, "needs_review");
  assert.equal(投递.length, 1);
  db.exec("DROP TRIGGER lost");
  const 新号 = randomUUID();
  assert.equal(请求("新单", { id: 新号 }).state, "accepted");
  assert.equal(投递.length, 2);
  assert.equal(投递[1].text, "新单");
  assert.equal(请求(原).state, "needs_review");
  assert.equal(请求(undefined).state, "needs_review");
  assert.equal(投递.length, 2);
  await new Promise(setImmediate);
});

function 发原始任务({ api, 请求头, 证明 }, ref, op, id, text, 发送, 在位 = () => true) {
  const body = op === "dispatch" ? Buffer.concat([Buffer.from(id), Buffer.from(text)]) : Buffer.from(id);
  const msg = 请求头(op, ref, createHash("sha256").update(body).digest("hex"));
  const challenge = api.开始任务(msg);
  assert.ok(challenge);
  const proof = 证明(challenge, msg.header);
  const receipt = api.处理任务({ ...proof, body: body.toString("base64url") }, 发送, 在位);
  assert.ok(receipt);
  return JSON.parse(receipt.payload);
}

test("派单04.2 执行器同步抛错不得首答 accepted，二次复核失败不泄露任务", t => {
  const { api, 请求头, 证明, 绑定1, db } = 多绑定派单场景(t);
  const ref = 绑定1.bindingId;
  const 同步发送 = () => { throw new Error("执行器同步抛错"); };
  const id = randomUUID();
  const 首答 = 发原始任务({ api, 请求头, 证明 }, ref, "dispatch", id, "同步", 同步发送);
  assert.deepEqual(首答, { taskId: id, state: "needs_review" });
  assert.equal(db.prepare("SELECT state FROM public_tasks WHERE task=?").get(id).state, "needs_review");
  assert.deepEqual(发原始任务({ api, 请求头, 证明 }, ref, "status", id, undefined, 同步发送),
    { taskId: id, state: "needs_review" });

  const id2 = randomUUID();
  db.exec(`CREATE TRIGGER "revoke_gate" BEFORE INSERT ON public_tasks
    WHEN NEW.task='${id2}' BEGIN UPDATE public_invites SET state='revoked', policy_rev=policy_rev+1
    WHERE binding_id='${ref}'; END`);
  let 发送次数 = 0;
  const 发送2 = () => { 发送次数++; return "needs_review"; };
  const 失权答 = 发原始任务({ api, 请求头, 证明 }, ref, "dispatch", id2, "二次复核", 发送2);
  assert.deepEqual(失权答, { taskId: id2, state: "unavailable" });
  assert.equal(发送次数, 0, "二次复核失败不得调用执行器");
  assert.equal(db.prepare("SELECT state FROM public_tasks WHERE task=?").get(id2).state, "needs_review");
  assert.deepEqual(发原始任务({ api, 请求头, 证明 }, ref, "status", id2, undefined, 发送2),
    { taskId: id2, state: "unavailable" });
});

test("派单04.2 已观察领取但事务未提交立即 needs_review 且可按时收尾为 false", async t => {
  const { 请求, 投递, stop, db, taskId, config, 恢复 } = 派单场景(t);
  assert.equal(请求("原文").state, "accepted");
  db.exec("CREATE TRIGGER lost BEFORE UPDATE OF calls ON public_invites BEGIN SELECT RAISE(ABORT,'full'); END");
  assert.throws(() => 投递[0].记领取(), /full/);
  assert.equal(投递[0].许可.可按时收尾(), false);
  assert.deepEqual(请求(), { taskId, state: "needs_review" });
  assert.deepEqual(请求("原文"), { taskId, state: "needs_review" });
  assert.deepEqual(请求("改写"), { taskId, state: "conflict" });
  assert.deepEqual(请求(undefined, { offset: 0 }), { taskId, state: "needs_review" });
  assert.deepEqual(await 请求(undefined, { ms: 5 }), { taskId, state: "needs_review" });
  stop.resolve({ state: "completed", 答复: { text: "假答复", truncated: false } });
  await new Promise(setImmediate);
  assert.equal(投递[0].许可.可按时收尾(), false);
  assert.deepEqual(请求(), { taskId, state: "needs_review" });
  assert.deepEqual(请求(undefined, { offset: 0 }), { taskId, state: "needs_review" });
  assert.equal(db.prepare("SELECT sum(calls) n FROM public_invites").get().n, 0);
  const 新 = 创建身份入口(config);
  恢复(新);
  assert.deepEqual(请求(undefined, { service: 新 }), { taskId, state: "needs_review" });
  assert.equal(请求("原文", { service: 新 }).state, "needs_review");
  assert.equal(投递.length, 1);
});

test("派单04.2 错报终态按证据转 needs_review、不留假答复且重开不补投", async t => {
  const { config, 恢复, 绑定1, 投递, 发, db } = 多绑定派单场景(t);
  const ref = 绑定1.bindingId;
  const 调用次数 = () => db.prepare("SELECT sum(calls) n FROM public_invites").get().n;
  async function 派发(文本) {
    const id = randomUUID();
    assert.equal((await 发({ ref, id, text: 文本 })).state, "accepted");
    const 项 = 投递.find(x => x.text === 文本);
    assert.ok(项);
    return { id, 项 };
  }
  const A = await 派发("无领完成");
  A.项.stop.resolve({ state: "completed", 答复: { text: "假答复", truncated: false } });
  await new Promise(setImmediate);
  assert.deepEqual(await 发({ ref, id: A.id }), { taskId: A.id, state: "needs_review" });
  assert.deepEqual(await 发({ ref, id: A.id, offset: 0 }), { taskId: A.id, state: "needs_review" });
  for (const [状态, 文本] of [["failed", "无领失败"], ["interrupted", "无领中断"], ["timeout", "无领超时"]]) {
    const X = await 派发(文本);
    X.项.stop.resolve({ state: 状态, 答复: { text: "不可用", truncated: false } });
    await new Promise(setImmediate);
    assert.equal((await 发({ ref, id: X.id })).state, "needs_review");
    assert.equal((await 发({ ref, id: X.id, offset: 0 })).state, "needs_review");
  }
  assert.equal(调用次数(), 0);
  for (const [状态, 文本] of [["not_sent", "领后未投"], ["expired_unclaimed", "领后摘除"]]) {
    const X = await 派发(文本);
    X.项.记领取();
    X.项.stop.resolve(状态);
    await new Promise(setImmediate);
    assert.equal((await 发({ ref, id: X.id })).state, "needs_review");
    assert.equal((await 发({ ref, id: X.id, offset: 0 })).state, "needs_review");
  }
  assert.equal(调用次数(), 2);
  const 投递数 = 投递.length;
  const 新 = 创建身份入口(config);
  恢复(新);
  assert.deepEqual(await 发({ service: 新, ref, id: A.id }), { taskId: A.id, state: "needs_review" });
  assert.equal((await 发({ service: 新, ref, id: A.id, text: "无领完成" })).state, "needs_review");
  assert.equal((await 发({ service: 新, ref, id: A.id, text: "改文" })).state, "conflict");
  assert.equal((await 发({ service: 新, ref, id: A.id, offset: 0 })).state, "needs_review");
  assert.equal(投递.length, 投递数);
});

function 明细体(id) { return Buffer.concat([Buffer.from(id), Buffer.from("WB4:detail", "ascii")]); }
function 发任务体({ api, 请求头, 证明 }, ref, op, body, 发送 = () => "not_sent", 在位 = () => true) {
  const msg = 请求头(op, ref, createHash("sha256").update(body).digest("hex"));
  const challenge = api.开始任务(msg);
  assert.ok(challenge);
  const proof = 证明(challenge, msg.header);
  const receipt = api.处理任务({ ...proof, body: body.toString("base64url") }, 发送, 在位);
  return receipt && JSON.parse(receipt.payload);
}

test("派单05.1 忙拒关联指向被拒时原任务，不串号且查询无副作用", async t => {
  const { api, 请求头, 证明, 绑定1, 投递, 发, db } = 多绑定派单场景(t);
  const ref = 绑定1.bindingId;
  const 次数 = () => db.prepare("SELECT sum(calls) n FROM public_invites").get().n;
  const A = randomUUID(), B = randomUUID(), D = randomUUID();
  assert.equal((await 发({ ref, id: A, text: "A任务" })).state, "accepted");
  assert.equal((await 发({ ref, id: B, text: "B任务" })).state, "not_sent");
  assert.equal(投递.length, 1);
  assert.equal(次数(), 0);
  assert.deepEqual(发任务体({ api, 请求头, 证明 }, ref, "status", 明细体(B)),
    { taskId: B, state: "not_sent", reason: "binding_busy", blockedBy: A });
  assert.deepEqual(发({ ref, id: B }), { taskId: B, state: "not_sent" });
  assert.deepEqual(发({ ref, id: B, text: "B任务" }), { taskId: B, state: "not_sent" });
  assert.deepEqual(发({ ref, id: B, offset: 0 }), { taskId: B, state: "not_sent" });
  assert.deepEqual(await 发({ ref, id: B, ms: 5 }), { taskId: B, state: "not_sent" });
  assert.equal(投递.length, 1);
  assert.equal(次数(), 0);
  const a项 = 投递.find(x => x.text === "A任务");
  a项.记领取();
  assert.equal(次数(), 1);
  a项.stop.resolve("completed");
  await new Promise(setImmediate);
  assert.equal((await 发({ ref, id: A })).state, "completed");
  assert.equal((await 发({ ref, id: D, text: "D任务" })).state, "accepted");
  assert.equal(投递.length, 2);
  assert.deepEqual(发任务体({ api, 请求头, 证明 }, ref, "status", 明细体(B)),
    { taskId: B, state: "not_sent", reason: "binding_busy", blockedBy: A });
  assert.equal(次数(), 1);
  assert.equal(投递.length, 2);
  投递.find(x => x.text === "D任务").stop.resolve("completed");
  await new Promise(setImmediate);
});

test("派单05.1 权限失效、异绑定、非忙拒绝与依据缺失均不附忙因", async t => {
  const { api, owner, 请求头, 证明, 绑定1, 绑定2, 新增, 投递, 发, db } = 多绑定派单场景(t);
  const ref1 = 绑定1.bindingId, ref2 = 绑定2.bindingId;
  const A = randomUUID(), B = randomUUID(), X = randomUUID(), Y = randomUUID();
  assert.equal((await 发({ ref: ref1, id: A, text: "绑定一A" })).state, "accepted");
  assert.equal((await 发({ ref: ref1, id: B, text: "绑定一B" })).state, "not_sent");
  assert.equal((await 发({ ref: ref2, id: X, text: "绑定二X" })).state, "accepted");
  assert.equal((await 发({ ref: ref2, id: Y, text: "绑定二Y" })).state, "not_sent");
  assert.deepEqual(发任务体({ api, 请求头, 证明 }, ref1, "status", 明细体(B)),
    { taskId: B, state: "not_sent", reason: "binding_busy", blockedBy: A });
  assert.deepEqual(发任务体({ api, 请求头, 证明 }, ref2, "status", 明细体(Y)),
    { taskId: Y, state: "not_sent", reason: "binding_busy", blockedBy: X });
  assert.deepEqual(发任务体({ api, 请求头, 证明 }, ref2, "status", 明细体(B)),
    { taskId: B, state: "unknown" });
  assert.deepEqual(发任务体({ api, 请求头, 证明 }, ref1, "status", 明细体(Y)),
    { taskId: Y, state: "unknown" });
  // 摘要变化或原单缺失时不猜原因。
  db.prepare("UPDATE public_tasks SET digest=? WHERE task=?").run("f".repeat(64), A);
  assert.deepEqual(发任务体({ api, 请求头, 证明 }, ref1, "status", 明细体(B)),
    { taskId: B, state: "not_sent" });
  db.prepare("UPDATE public_tasks SET digest=? WHERE task=?").run(createHash("sha256")
    .update(Buffer.concat([Buffer.from(A), Buffer.from("绑定一A")])).digest("hex"), A);
  db.prepare("DELETE FROM public_tasks WHERE task=?").run(A);
  assert.deepEqual(发任务体({ api, 请求头, 证明 }, ref1, "status", 明细体(B)),
    { taskId: B, state: "not_sent" });
  // 非忙拒绝：正常未投递没有忙拒关联。
  const 绑定3 = 新增(3), C = randomUUID();
  assert.equal((await 发({ ref: 绑定3.bindingId, id: C, text: "非忙拒" })).state, "accepted");
  const C项 = 投递.find(x => x.text === "非忙拒");
  C项.stop.resolve("not_sent");
  await new Promise(setImmediate);
  assert.deepEqual(发任务体({ api, 请求头, 证明 }, 绑定3.bindingId, "status", 明细体(C)),
    { taskId: C, state: "not_sent" });
  assert.equal(投递.length, 3);
  // 权限失效：撤权后不返回忙因或任何任务信息。
  const 行 = api.列出(owner).find(x => x.bindingId === ref1);
  assert.equal(api.决定(owner, 行, "revoke", () => true).status, "revoked");
  assert.deepEqual(发任务体({ api, 请求头, 证明 }, ref1, "status", 明细体(B)),
    { taskId: B, state: "unavailable" });
  for (const id of [A, X]) {
    const 项 = 投递.find(x => x.text === (id === A ? "绑定一A" : "绑定二X"));
    项.stop.resolve("completed");
  }
  await new Promise(setImmediate);
});

test("派单05.1 忙拒关联容量淘汰与重开不猜原因", async t => {
  const { api, config, 恢复, 请求头, 证明, 绑定1, 投递, 发, db } = 多绑定派单场景(t);
  const ref = 绑定1.bindingId;
  const A = randomUUID(), 被拒们 = Array.from({ length: 129 }, () => randomUUID());
  assert.equal((await 发({ ref, id: A, text: "容量A" })).state, "accepted");
  for (const B of 被拒们) assert.equal((await 发({ ref, id: B, text: "容量B" })).state, "not_sent");
  const 明细 = id => 发任务体({ api, 请求头, 证明 }, ref, "status", 明细体(id));
  assert.deepEqual(明细(被拒们[0]), { taskId: 被拒们[0], state: "not_sent" });
  assert.deepEqual(明细(被拒们[1]), { taskId: 被拒们[1], state: "not_sent", reason: "binding_busy", blockedBy: A });
  assert.deepEqual(明细(被拒们[128]), { taskId: 被拒们[128], state: "not_sent", reason: "binding_busy", blockedBy: A });
  assert.equal(投递.length, 1);
  assert.equal(db.prepare("SELECT sum(calls) n FROM public_invites").get().n, 0);
  const 新 = 创建身份入口(config);
  恢复(新);
  assert.deepEqual(发任务体({ api: 新, 请求头, 证明 }, ref, "status", 明细体(被拒们[128])),
    { taskId: 被拒们[128], state: "not_sent" });
  assert.equal(投递.length, 1);
  投递[0].stop.resolve("completed");
  await new Promise(setImmediate);
});

test("派单05.1 仅精确 WB4:detail 的已签名 status 可查，旧请求与同文 dispatch 不变", async t => {
  const { api, 请求头, 证明, 绑定1, 投递, 发 } = 多绑定派单场景(t);
  const ref = 绑定1.bindingId;
  const A = randomUUID(), B = randomUUID();
  assert.equal((await 发({ ref, id: A, text: "精确A" })).state, "accepted");
  assert.equal((await 发({ ref, id: B, text: "精确B" })).state, "not_sent");
  const 正确 = 发任务体({ api, 请求头, 证明 }, ref, "status", 明细体(B));
  assert.deepEqual(正确, { taskId: B, state: "not_sent", reason: "binding_busy", blockedBy: A });
  for (const 坏 of [
    Buffer.concat([Buffer.from(B), Buffer.from("WB4:detaiL", "ascii")]),
    Buffer.concat([Buffer.from(B), Buffer.from("wb4:detail", "ascii")]),
    Buffer.concat([Buffer.from(B), Buffer.from("WB4:detai1", "ascii")]),
    Buffer.concat([Buffer.from(B), Buffer.from("WB4:detail ", "ascii")]),
    Buffer.concat([Buffer.from(B), Buffer.from("WB4:detail", "ascii"), Buffer.from([0])]),
  ]) assert.equal(发任务体({ api, 请求头, 证明 }, ref, "status", 坏), null);
  // 签名覆盖请求体：用正确证明但换掉请求体，不得通过校验。
  const 体 = 明细体(B);
  const msg = 请求头("status", ref, createHash("sha256").update(体).digest("hex"));
  const challenge = api.开始任务(msg), proof = 证明(challenge, msg.header);
  const 篡改 = Buffer.from(体); 篡改[36] = 0x78;
  assert.equal(api.处理任务({ ...proof, body: 篡改.toString("base64url") }, () => "not_sent", () => true), null);
  // 等待、普通查询、同号同文 dispatch 都与旧行为一致。
  assert.deepEqual(await 发({ ref, id: B, ms: 5 }), { taskId: B, state: "not_sent" });
  assert.deepEqual(发({ ref, id: B }), { taskId: B, state: "not_sent" });
  assert.deepEqual(发({ ref, id: B, text: "精确B" }), { taskId: B, state: "not_sent" });
  assert.deepEqual(发({ ref, id: B, offset: 0 }), { taskId: B, state: "not_sent" });
  // 同文字的普通 dispatch 正常进入执行器，不被当成明细查询。
  const 同文 = randomUUID(), ref2 = 绑定1.bindingId;
  assert.equal((await 发({ ref: ref2, id: 同文, text: "WB4:detail" })).state, "not_sent");
  // 空绑定上同一文字应能正常 accepted，证明 dispatch 分支未被 suffix 拦截。
  const { 绑定2: 绑定2b, 投递: 投递2, 发: 发2 } = 多绑定派单场景(t);
  const 文2 = randomUUID();
  assert.equal((await 发2({ ref: 绑定2b.bindingId, id: 文2, text: "WB4:detail" })).state, "accepted");
  assert.deepEqual(发2({ ref: 绑定2b.bindingId, id: 文2 }), { taskId: 文2, state: "accepted" });
  assert.equal(投递2.length, 1);
  assert.equal(投递2[0].text, "WB4:detail");
  投递.find(x => x.text === "精确A").stop.resolve("completed");
  投递2[0].stop.resolve("completed");
  await new Promise(setImmediate);
});

function 列表请求({ api, 请求头, 证明 }, after, requestId) {
  const msg = 请求头("list", after, requestId);
  const challenge = api.交换(msg);
  assert.ok(challenge);
  const r = api.交换(证明(challenge, msg.header));
  assert.ok(r);
  return JSON.parse(r.payload);
}

test("派单06.1 扩展列表仅附本实例已核对台账的在途任务", async t => {
  const { api, owner, 请求头, 证明, 新增, db } = 任务场景(t);
  const 绑定1 = 新增(1), 绑定2 = 新增(2);
  const 投递 = [];
  const 发送 = (许可, text, 记领取) => {
    const p = Promise.withResolvers();
    投递.push({ text, 记领取, p });
    return p.promise;
  };
  const 共享号 = randomUUID();
  assert.equal(发原始任务({ api, 请求头, 证明 }, 绑定1.bindingId, "dispatch", 共享号, "A", 发送).state, "accepted");
  const 新号 = () => "WB4:list:" + randomUUID();
  const 旧 = 列表请求({ api, 请求头, 证明 }, "", randomUUID());
  assert.equal(旧.status, "ok");
  assert.ok(旧.items.length === 2 && 旧.items.every(x => !("activeTask" in x)));
  let 页 = 列表请求({ api, 请求头, 证明 }, "", 新号());
  assert.deepEqual(页.items.find(x => x.bindingId === 绑定1.bindingId).activeTask,
    { taskId: 共享号, state: "accepted" });
  assert.equal("activeTask" in 页.items.find(x => x.bindingId === 绑定2.bindingId), false);
  const A项 = 投递.find(x => x.text === "A");
  A项.记领取();
  const 次数 = db.prepare("SELECT sum(calls) n FROM public_invites").get().n;
  assert.equal(次数, 1);
  页 = 列表请求({ api, 请求头, 证明 }, "", 新号());
  assert.deepEqual(页.items.find(x => x.bindingId === 绑定1.bindingId).activeTask,
    { taskId: 共享号, state: "running" });
  assert.equal("activeTask" in 页.items.find(x => x.bindingId === 绑定2.bindingId), false);
  assert.equal(db.prepare("SELECT sum(calls) n FROM public_invites").get().n, 次数);
  assert.equal(投递.length, 1);
  const u = randomUUID();
  const 五版 = u.slice(0, 14) + "5" + u.slice(15);
  for (const 坏 of [
    "WB4:list:" + u.toUpperCase(), "wb4:list:" + u, "WB4:list:" + 五版,
    "WB4:list:" + u + "0", "WB4:list:" + u.slice(1), "WB4:list", "WB4:list:",
  ]) assert.equal(api.交换(请求头("list", "", 坏)), null, 坏);
  assert.equal(api.交换(请求头("apply", "WB-" + "a".repeat(32), 新号())), null);
  assert.equal(列表请求({ api, 请求头, 证明 }, "", randomUUID()).status, "ok");
  A项.p.resolve("completed");
  await new Promise(setImmediate);
  页 = 列表请求({ api, 请求头, 证明 }, "", 新号());
  assert.equal("activeTask" in 页.items.find(x => x.bindingId === 绑定1.bindingId), false);
});

test("派单06.1 分页保留顺序和续页，每页仅为本页行附 activeTask", async t => {
  const { api, 请求头, 证明, 新增, db, 时间 } = 任务场景(t);
  const 绑定们 = [];
  for (let i = 1; i <= 5; i++) { 时间.now += 61_000; 绑定们.push(新增(i)); }
  const 投递 = [], 期望 = new Map();
  const 发送 = (许可, text, 记领取) => {
    const p = Promise.withResolvers();
    投递.push({ text, 记领取, p });
    return p.promise;
  };
  for (const row of 绑定们) {
    const id = randomUUID();
    期望.set(row.bindingId, id);
    assert.equal(发原始任务({ api, 请求头, 证明 }, row.bindingId, "dispatch", id, "A", 发送).state, "accepted");
  }
  const 新号 = () => "WB4:list:" + randomUUID();
  const 页一 = 列表请求({ api, 请求头, 证明 }, "", 新号());
  assert.equal(页一.status, "ok");
  assert.equal(页一.items.length, 4);
  assert.ok(页一.next && 页一.next === 页一.items.at(-1).bindingId);
  for (const item of 页一.items) {
    assert.deepEqual(item.activeTask, { taskId: 期望.get(item.bindingId), state: "accepted" });
    assert.ok(item.bindingId <= 页一.next);
  }
  const 页二 = 列表请求({ api, 请求头, 证明 }, 页一.next, 新号());
  assert.equal(页二.status, "ok");
  assert.equal(页二.items.length, 1);
  assert.equal(页二.next, null);
  assert.deepEqual(页二.items[0].activeTask, { taskId: 期望.get(页二.items[0].bindingId), state: "accepted" });
  assert.ok(页二.items[0].bindingId > 页一.next);
  for (const 页 of [
    列表请求({ api, 请求头, 证明 }, "", randomUUID()),
    列表请求({ api, 请求头, 证明 }, 页一.next, randomUUID()),
  ]) {
    assert.equal(页.status, "ok");
    assert.ok(页.items.every(x => !("activeTask" in x)));
  }
  assert.equal(投递.length, 5);
  assert.equal(db.prepare("SELECT sum(calls) n FROM public_invites").get().n, 0);
  for (const x of 投递) x.p.resolve("not_sent");
  await new Promise(setImmediate);
});

test("派单06.1 领取回滚不附在途，改期保留而被撤权移除", async t => {
  const { api, owner, 请求, 投递, stop, db, 请求头, 证明, bindingId, taskId, 时间 } = 派单场景(t);
  const 新号 = () => "WB4:list:" + randomUUID();
  assert.equal(请求("A").state, "accepted");
  assert.deepEqual(列表请求({ api, 请求头, 证明 }, "", 新号()).items.find(x => x.bindingId === bindingId).activeTask,
    { taskId, state: "accepted" });
  db.exec("CREATE TRIGGER lost BEFORE UPDATE OF calls ON public_invites BEGIN SELECT RAISE(ABORT,'full'); END");
  assert.throws(() => 投递[0].记领取(), /full/);
  assert.equal("activeTask" in 列表请求({ api, 请求头, 证明 }, "", 新号()).items.find(x => x.bindingId === bindingId), false);
  stop.resolve("needs_review");
  await new Promise(setImmediate);
  列表请求({ api, 请求头, 证明 }, "", 新号());

  const { api: api2, owner: owner2, 请求: 请求2, 投递: 投递2, stop: stop2, 请求头: 请求头2, 证明: 证明2, bindingId: 绑定2, taskId: 任务2, 时间: 时间2 } = 派单场景(t);
  assert.equal(请求2("A").state, "accepted");
  const 行 = () => api2.列出(owner2).find(x => x.bindingId === 绑定2);
  assert.equal(api2.改期(owner2, 行(), { bindingUntil: 时间2.now + 120000, timeoutMinutes: 1 }).status, "updated");
  assert.deepEqual(列表请求({ api: api2, 请求头: 请求头2, 证明: 证明2 }, "", 新号()).items.find(x => x.bindingId === 绑定2).activeTask,
    { taskId: 任务2, state: "accepted" });
  assert.equal(api2.决定(owner2, 行(), "revoke", () => true).status, "revoked");
  const 撤后 = 列表请求({ api: api2, 请求头: 请求头2, 证明: 证明2 }, "", 新号());
  assert.equal(撤后.status, "ok");
  assert.equal(撤后.items.some(x => x.bindingId === 绑定2), false);
  stop2.resolve("needs_review");
  await new Promise(setImmediate);
});

test("派单06.1 完成换单只列新单，重开后不恢复旧在途", async t => {
  const { api, config, 恢复, 请求头, 证明, 绑定1, 投递, 发 } = 多绑定派单场景(t);
  const ref = 绑定1.bindingId;
  const 新号 = () => "WB4:list:" + randomUUID();
  const A = randomUUID();
  assert.equal((await 发({ ref, id: A, text: "A任务" })).state, "accepted");
  assert.deepEqual(列表请求({ api, 请求头, 证明 }, "", 新号()).items.find(x => x.bindingId === ref).activeTask,
    { taskId: A, state: "accepted" });
  const A项 = 投递.find(x => x.text === "A任务");
  A项.记领取();
  A项.stop.resolve("completed");
  await new Promise(setImmediate);
  assert.equal("activeTask" in 列表请求({ api, 请求头, 证明 }, "", 新号()).items.find(x => x.bindingId === ref), false);
  const D = randomUUID();
  assert.equal((await 发({ ref, id: D, text: "D任务" })).state, "accepted");
  const 换后 = 列表请求({ api, 请求头, 证明 }, "", 新号()).items.find(x => x.bindingId === ref);
  assert.deepEqual(换后.activeTask, { taskId: D, state: "accepted" });
  const 新 = 创建身份入口(config);
  恢复(新);
  const 重开页 = 列表请求({ api: 新, 请求头, 证明 }, "", 新号());
  assert.equal(重开页.status, "ok");
  assert.equal("activeTask" in 重开页.items.find(x => x.bindingId === ref), false);
  投递.find(x => x.text === "D任务").stop.resolve("needs_review");
  await new Promise(setImmediate);
});

test("派单01 在途重载后只能核查，不重复调度，旧收尾不能改写待核查", async t => {
  const { 请求, 投递, config, 恢复, stop } = 派单场景(t);
  assert.equal(请求("原文").state, "accepted");
  const service = 创建身份入口(config);
  恢复(service);
  stop.resolve("completed");
  await new Promise(setImmediate);
  assert.equal(请求(undefined, { service }).state, "needs_review");
  assert.equal(请求("原文", { service }).state, "needs_review");
  assert.equal(投递.length, 1);
});

test("身份02 本人列表按绑定号续页，同名可区分，未批准、占用、撤销和其他来源不返回", t => {
  const { api, owner, 时间, db, 新增, 列表 } = 任务场景(t);
  const empty = { status: "ok", items: [], next: null };
  assert.deepEqual(列表(), empty);
  新增(10, false);
  assert.deepEqual(列表(), empty);
  const ids = Array.from({ length: 6 }, (_, i) => {
    时间.now += 20000; // 保留每分钟五次的申请上限。
    return 新增(i + 1).bindingId;
  }).sort();
  const a = 列表(), b = 列表(a.next);
  assert.equal(a.next, ids[3]);
  assert.equal(b.next, null);
  assert.deepEqual([...a.items, ...b.items], ids.map(bindingId => ({
    bindingId, title: Array.from("同名示例🧵".repeat(8)).slice(0, 24).join(""),
    bindingUntil: null, timeoutMinutes: null, actions: ["dispatch", "status", "reply"]
  })));
  assert.equal(列表(randomUUID()).status, "unavailable");
  assert.ok(api.列出(owner).filter(x => x.status === "approved").every(x => x.callCount === 0));
  时间.占用 = true;
  assert.deepEqual(列表(), empty);
  时间.占用 = false;
  const foreign = randomUUID();
  db.prepare("UPDATE public_invites SET client=? WHERE binding_id=?").run(foreign, a.next);
  assert.equal(列表(a.next).status, "unavailable");
  assert.ok(!列表().items.some(x => x.bindingId === a.next));
  db.exec("UPDATE verified_profiles SET active=0");
  assert.equal(列表().status, "unavailable");
});

test("身份02 同程序下另一已批准对话持有原绑定号也不能取得任务许可", t => {
  const { api, owner, 任务, 新增, 证明, program, header, 列表 } = 任务场景(t);
  const a = 新增();
  const threadId = randomUUID(), profile = 密钥();
  const source = createHash("sha256").update(JSON.stringify(["waybill-id-v2", "source", header[0], "codex", threadId])).digest("hex");
  const base = [header[0], header[1], source, randomUUID(), 导出(profile)];
  function begin(op, ref, id) {
    const header = [...base, op, ref, id, randomBytes(16).toString("hex")];
    return { action: "begin", header, signature: 签名(program, "begin", ...header) };
  }
  const inv = api.生成(owner, { sessionId: "other", createdAt: 5, revision: 1 });
  const apply = begin("apply", inv.inviteId, randomUUID());
  assert.equal(JSON.parse(api.交换({ ...证明(api.交换(apply), apply.header, profile), threadId }).payload).status, "pending");
  const other = () => api.列出(owner).find(x => x.inviteId === inv.inviteId);
  assert.ok(api.决定(owner, other(), "approve", () => true));
  const b = other();
  assert.deepEqual(列表().items.map(x => x.bindingId), [a.bindingId]);
  assert.equal(列表(b.bindingId).status, "unavailable");
  for (const row of [a, b]) {
    const body = Buffer.from("test");
    const msg = begin("reply", row.bindingId, createHash("sha256").update(body).digest("hex"));
    const proof = 证明(api.开始任务(msg), msg.header, profile);
    const grant = api.核对任务(proof, { bindingId: row.bindingId, action: "reply", body });
    assert.equal(!!grant?.复核(), row === b);
    assert.equal(!!任务(row.bindingId).check()?.复核(), row === a);
  }
});

test("身份02 任务核对限定服务、原始请求、动作和绑定，身份路由不可消费或返回任务许可", t => {
  const { api, config, 新增, 任务, db, header, 恢复 } = 任务场景(t);
  assert.equal(任务(randomUUID()).check(), null);
  assert.equal(任务(header[6]).proof, null);
  const { bindingId } = 新增();
  assert.equal(任务(bindingId, "approve").proof, null);
  for (const changes of [{ body: Buffer.from("不同内容") }, { action: "status" }, { bindingId: randomUUID() }]) {
    const { check } = 任务(bindingId);
    assert.equal(check(changes), null);
    assert.equal(check(), null);
  }
  const { msg, proof, check } = 任务(bindingId);
  assert.equal(api.交换(msg), null);
  const 新 = 创建身份入口(config);
  恢复(新);
  assert.equal(新.核对任务(proof, {}), null);
  assert.equal(api.交换(proof), null);
  assert.equal(check(), null);
  for (const action of ["dispatch", "status", "reply"]) {
    const x = 任务(bindingId, action);
    const grant = x.check();
    assert.equal(x.check(), null);
    assert.equal(grant.action, action);
    assert.equal(grant.bindingId, bindingId);
    assert.equal(grant.clientId, header[3]);
    assert.ok(Object.isFrozen(grant) && Object.isFrozen(grant.target) && grant.复核());
    assert.equal(grant.target.sessionId, "fixture-1");
  }
  const active = 任务(bindingId).check();
  db.exec("UPDATE verified_profiles SET active=0");
  assert.equal(active.复核(), false);
  assert.equal(任务(bindingId).check(), null);
});

test("身份02 任务访问按修订和占位复核，短期访问到期可重新核准，撤权或绑定到期不能续", t => {
  const { api, owner, 新增, 任务, 时间 } = 任务场景(t);
  const row = 新增(), id = row.bindingId;
  const original = 任务(id).check();
  assert.equal(original.deadline, 时间.now + 30000);
  时间.now += 30000;
  assert.equal(original.复核(), false);
  const reopened = 任务(id).check();
  assert.ok(reopened.复核());
  时间.占用 = true;
  assert.equal(reopened.复核(), false);
  assert.equal(任务(id).check(), null);
  时间.占用 = false;
  assert.equal(reopened.复核(), false);
  const previous = 任务(id).check();
  const 正在申请 = 任务(id);
  const bindingUntil = 时间.now + 5900;
  assert.ok(api.改期(owner, row, { bindingUntil, timeoutMinutes: 17 }));
  assert.equal(正在申请.check(), null, "旧请求不能套用新的授权修订");
  assert.equal(previous.复核(), false);
  const latest = 任务(id).check();
  assert.equal(latest.timeoutMinutes, 17);
  assert.equal(latest.deadline, bindingUntil);
  assert.ok(latest.复核());
  时间.now = bindingUntil;
  assert.equal(latest.复核(), false);
  assert.equal(任务(id).check(), null);
  const next = 新增();
  const reissued = 任务(next.bindingId).check();
  assert.equal(任务(id).check(), null);
  assert.ok(reissued.复核());
  assert.ok(api.决定(owner, next, "revoke", () => true));
  assert.equal(reissued.复核(), false);
  assert.equal(任务(next.bindingId).check(), null);
});

test("期限01 已批准关系改期不换号，旧页、到期、时钟回拨均不能恢复旧权限", t => {
  const { api, config, owner, row, 时间, 恢复, 查, 保护 } = 待审批(t);
  恢复(api);
  const end = 时间.now + 86400000;
  assert.ok(api.决定(owner, row, "approve", () => true));
  时间.now = row.deadline + 1;
  const [grant] = api.列出(owner);
  const 设置 = { bindingUntil: end, timeoutMinutes: 1 };
  assert.equal(api.改期(owner, grant, 设置).status, "updated");
  const [after] = api.列出(owner);
  assert.equal(after.bindingId, grant.bindingId);
  assert.equal(after.callCount, 0);
  assert.equal(api.决定(owner, grant, "revoke", () => true), null);
  assert.equal(api.改期(owner, grant, 设置), null);
  时间.now = end;
  assert.equal(api.关系有效(after), false);
  assert.equal(api.改期(owner, after, { bindingUntil: null, timeoutMinutes: null }), null);
  assert.equal(保护.size, 0);
  时间.now -= 3600000;
  const 新 = 创建身份入口(config);
  恢复(新);
  assert.deepEqual(查(新), { status: "expired" });
  assert.deepEqual(新.列出(owner), []);
  assert.ok(新.生成(owner, row));
});

test("身份02 批准或撤销写盘失败时，回执、占用和提问保护同时保留原状态", t => {
  const { api, db, owner, row, 恢复, 查, 保护 } = 待审批(t);
  恢复(api);
  const 故障 = () => db.exec("CREATE TRIGGER fault BEFORE UPDATE OF binding_id,state ON public_invites BEGIN SELECT RAISE(ABORT,'fault'); END");
  const 决定 = (r, d) => api.决定(owner, r, d, () => true);
  故障();
  assert.throws(() => 决定(row, "approve"), /fault/);
  assert.equal(查(api).status, "pending");
  assert.equal(保护.size, 0);
  db.exec("DROP TRIGGER fault");
  assert.ok(决定(row, "approve"));
  const [grant] = api.列出(owner);
  故障();
  assert.throws(() => 决定(grant, "revoke"), /fault/);
  assert.equal(查(api).status, "approved");
  assert.ok(保护.has(row.sessionId));
  assert.ok(api.占用().has(row.sessionId));
});

test("身份02 解绑与释放旧任务分别撤销各自的提问保护，热接管时不漏保", t => {
  const { api, owner, row } = 待审批(t);
  let guard;
  const tools = {
    guard(fn) { guard = fn; return () => { guard = undefined; }; },
    checkGuards(exec) { return guard?.(exec); }
  };
  const ctx = { fiber: { state: 1 }, get: () => tools, on: () => () => {}, effect: fn => fn() };
  const 库 = { 目录: "fixture", 库号: randomUUID() };
  const ask = () => tools.checkGuards({ name: "ask_user_question",
    agent: { session: { header: { id: row.sessionId, createdAt: row.createdAt } } } });
  const first = 创建提问保护(ctx, 库);
  first.恢复([]);
  api.恢复保护(first.同步绑定);
  assert.equal(ask(), undefined);
  assert.ok(api.决定(owner, row, "approve", () => true));
  assert.ok(ask());
  first.关闭();
  const second = 创建提问保护(ctx, 库);
  second.恢复([]);
  assert.ok(ask());
  api.恢复保护(second.同步绑定);
  second.占用(row.sessionId);
  second.释放(row.sessionId);
  assert.ok(ask());
  second.占用(row.sessionId);
  assert.ok(api.决定(owner, api.列出(owner)[0], "revoke", () => true));
  assert.ok(ask());
  second.释放(row.sessionId);
  assert.equal(ask(), undefined);
  second.关闭();
  assert.equal(guard, undefined);
});

test("身份02 审批提交瞬间过期拒绝，不能重用同一页面", t => {
  const { api, owner, row, 时间, 恢复, 查, 保护 } = 待审批(t);
  恢复(api);
  assert.equal(api.决定(owner, row, "approve", () => { 时间.now = row.deadline; return true; }), null);
  assert.deepEqual(查(api), { status: "expired" });
  assert.equal(保护.size, 0);
});

test("对话短号按不同来源延长，同一对话不因重复申请加长", () => {
  const a = "12340123-0000-7000-8000-123456789abc";
  const b = a.replace("12345678", "ffff5678");
  const c = a.replace("1234", "0000");
  assert.equal(外部对话短号([a, a]).get(a), "56789abc");
  const ids = 外部对话短号([a, b, c]);
  assert.equal(new Set(ids.values()).size, 3);
  assert.equal(ids.get(b), "ffff56789abc");
  assert.ok(ids.get(a).includes("…"));
  const 同两端 = 外部对话短号([a, c, a.replace("0123-", "ffff-"), c.replace("0123-", "ffff-")]);
  assert.equal(同两端.size, 4);
  assert.ok([...同两端.values()].every(s => s.endsWith("（重号）")));
});

test("旧公开邀请库缺少期限字段时保留原库，不自动扩大为永久", t => {
  const { config, db } = 场景(t);
  db.exec("ALTER TABLE public_invites RENAME COLUMN binding_until TO old_until");
  assert.throws(() => 创建身份入口(config), /公开邀请库版本不符/);
  assert.ok(db.prepare("PRAGMA table_info(public_invites)").all().some(x => x.name === "old_until"));
});

test("旧开发库不自动合并程序登记", t => {
  const { api, owner, record, config, db } = 场景(t);
  assert.ok(api.配对(owner, record));
  db.exec("ALTER TABLE paired_programs ADD COLUMN scope TEXT");
  assert.throws(() => 创建身份入口(config), /程序配对库版本不符/);
  assert.equal(db.prepare("SELECT id FROM paired_programs").get().id, record.installation);
});

test("服务核对一次性且有时限，确认前复核原程序和对话", t => {
  const { api, owner, record, 开始, 证明, 时间, view, db } = 场景(t);
  api.配对(owner, record);
  const late = 开始();
  时间.now = late.deadline;
  assert.equal(api.交换(证明(late)), null);
  const step = 开始();
  assert.equal(api.交换(证明(step, undefined, 密钥())), null);
  assert.equal(api.交换(证明(step)), null);
  const stop = 开始();
  db.exec("UPDATE paired_programs SET active=0");
  assert.equal(JSON.parse(api.交换(证明(stop)).payload).status, "unavailable");
  assert.equal(view().status, "open");
  assert.equal(api.配对(owner, record), false);
  assert.equal(开始(), null);
});

test("服务重开保留原档案，只允许原钥核对，不复用旧挑战", t => {
  const { api, config, owner, record, header, 开始, 证明, db } = 场景(t);
  api.配对(owner, record);
  const req = 证明(开始());
  const pending = JSON.parse(api.交换(req).payload);
  assert.equal(pending.status, "pending");
  assert.equal(api.交换(req), null);
  const 未完 = 证明(开始());
  const 新 = 创建身份入口(config);
  assert.equal(新.交换(未完), null);
  const 再查 = [...header];
  再查[5] = "check";
  const 查询 = () => JSON.parse(新.交换(证明(开始(再查, undefined, 新), 再查)).payload);
  assert.deepEqual(查询(), pending);
  const other = 密钥(), 改 = [...header];
  改[4] = 导出(other);
  assert.equal(JSON.parse(新.交换(证明(开始(改, undefined, 新), 改, other)).payload).status, "unavailable");
  assert.deepEqual(查询(), pending);
  db.exec("UPDATE verified_profiles SET active=0");
  assert.equal(查询().status, "unavailable");
  assert.equal(db.prepare("SELECT count(*) n FROM verified_profiles").get().n, 1);
});

test("派单08.1 事件记录只返回事件码时间并在真实成功点记录", async t => {
  const env = 派单场景(t);
  const { 请求, 投递, stop, taskId, 时间, api, owner, bindingId, db } = env;
  const 基准 = 时间.now;
  assert.equal(请求("事件正文不要外泄").state, "accepted");
  assert.equal(typeof 投递[0].报事件, "function");
  时间.now = 基准 + 10;
  投递[0].报事件("attempted");
  投递[0].报事件("attempted");
  投递[0].报事件("claimed");
  投递[0].报事件("completed");
  时间.now = 基准 + 20;
  投递[0].记领取();
  时间.now = 基准 + 30;
  投递[0].报事件("delivered");
  投递[0].报事件("delivered");
  投递[0].报事件("settle_failed");
  时间.now = 基准 + 40;
  stop.resolve({ state: "completed", 答复: { text: "答复正文不要外泄", truncated: false } });
  await new Promise(setImmediate);
  assert.deepEqual(请求(undefined), { taskId, state: "completed" });
  const 事 = 事件查询(env, taskId);
  assert.deepEqual(事, { taskId, state: "completed", events: [
    ["registered", 基准], ["attempted", 基准 + 10], ["claimed", 基准 + 20],
    ["delivered", 基准 + 30], ["completed", 基准 + 40],
  ] });
  const 文 = JSON.stringify(事);
  assert.ok(!文.includes("事件正文不要外泄") && !文.includes("答复正文不要外泄"));
  assert.ok(!文.includes("client") && !文.includes("digest") && !文.includes("binding"));
  assert.deepEqual(事件查询(env, taskId), 事);
  assert.equal(投递.length, 1);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x => x.name);
  assert.ok(!tables.some(x => /event/i.test(x)));
  const 库文 = JSON.stringify(db.prepare("SELECT * FROM public_tasks").all());
  assert.ok(!库文.includes("事件正文不要外泄") && !库文.includes("答复正文不要外泄"));
  assert.ok(!库文.includes("attempted") && !库文.includes("delivered"));
});

test("派单08.1 事件关联隔离与摘要不符不提供", async t => {
  const env = 派单场景(t);
  const { 请求, 投递, stop, taskId, api, owner, db, 新增 } = env;
  assert.equal(请求("隔离正文").state, "accepted");
  投递[0].报事件("attempted");
  投递[0].记领取();
  投递[0].报事件("delivered");
  stop.resolve("completed");
  await new Promise(setImmediate);
  assert.equal(事件查询(env, taskId).events.length, 5);
  const 另绑 = 新增(2);
  assert.deepEqual(事件查询(env, taskId, { ref: 另绑.bindingId }), { taskId, state: "unknown" });
  const 错号 = randomUUID();
  assert.deepEqual(事件查询(env, 错号), { taskId: 错号, state: "unknown" });
  db.prepare("UPDATE public_tasks SET digest=? WHERE task=?").run("0".repeat(64), taskId);
  const 错摘要 = 事件查询(env, taskId);
  assert.equal(错摘要.state, "completed");
  assert.equal("events" in 错摘要, false);
});

test("派单08.1 按事件码只记首次且伪造领取收尾不记", async t => {
  const env = 派单场景(t);
  const { 请求, 投递, stop, taskId, 时间 } = env;
  const 基准 = 时间.now;
  assert.equal(请求("模拟").state, "accepted");
  投递[0].报事件("attempted");
  投递[0].报事件("attempted");
  投递[0].报事件("claimed");
  投递[0].报事件("completed");
  for (let i = 1; i <= 8; i++) {
    时间.now = 基准 + i;
    投递[0].报事件("attempted");
  }
  const 事 = 事件查询(env, taskId);
  assert.deepEqual(事.events.map(([c]) => c), ["registered", "attempted"]);
  assert.deepEqual(事.events[0], ["registered", 基准]);
  assert.deepEqual(事.events[1], ["attempted", 基准]);
  stop.resolve("not_sent");
  await new Promise(setImmediate);
  const 后 = 事件查询(env, taskId);
  assert.ok(后.events.some(([c]) => c === "not_sent"));
  assert.ok(!后.events.some(([c]) => c === "claimed"));
});

test("派单08.1 成功领取后重复拒绝不记 claim_failed", async t => {
  const env = 派单场景(t);
  const { 请求, 投递, stop, taskId, 时间 } = env;
  assert.equal(请求("重复领取").state, "accepted");
  投递[0].报事件("attempted");
  投递[0].记领取();
  时间.now += 10;
  assert.throws(投递[0].记领取);
  const 事 = 事件查询(env, taskId);
  assert.deepEqual(事.events.map(([c]) => c), ["registered", "attempted", "claimed"]);
  stop.resolve("completed");
  await new Promise(setImmediate);
});

test("派单08.1 收尾后迟到投递回调不追加", async t => {
  const env = 派单场景(t);
  const { 请求, 投递, stop, taskId, 时间 } = env;
  const 基准 = 时间.now;
  assert.equal(请求("迟到").state, "accepted");
  stop.resolve("not_sent");
  await new Promise(setImmediate);
  时间.now = 基准 + 100;
  投递[0].报事件("attempted");
  投递[0].报事件("delivered");
  const 事 = 事件查询(env, taskId);
  assert.deepEqual(事.events.map(([c]) => c), ["registered", "not_sent"]);
});

test("派单08.1 事件时间非法或时钟异常不中断业务", async t => {
  const env = 派单场景(t);
  const { 请求, 投递, stop, taskId, 时间 } = env;
  const 基准 = 时间.now;
  assert.equal(请求("时钟").state, "accepted");
  for (const 坏 of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    时间.now = 坏;
    投递[0].报事件("attempted");
  }
  时间.now = 基准;
  assert.equal(事件查询(env, taskId).events.length, 1);
  const 描述 = Object.getOwnPropertyDescriptor(时间, "now");
  Object.defineProperty(时间, "now", { configurable: true, get() { throw new Error("clock"); } });
  投递[0].记领取();
  投递[0].报事件("delivered");
  Object.defineProperty(时间, "now", 描述);
  时间.now = 基准 + 20;
  投递[0].报事件("delivered");
  stop.resolve("completed");
  await new Promise(setImmediate);
  const 事 = 事件查询(env, taskId);
  assert.deepEqual(事.events.map(([c]) => c), ["registered", "delivered", "completed"]);
});

test("派单08.1 失权不提供事件且收尾写失败只记 settle_failed", async t => {
  const env = 派单场景(t);
  const { 请求, 投递, stop, taskId, 时间, api, owner, db, bindingId } = env;
  const 基准 = 时间.now;
  assert.equal(请求("写失败").state, "accepted");
  投递[0].报事件("attempted");
  投递[0].记领取();
  db.exec("CREATE TRIGGER lost BEFORE UPDATE ON public_tasks BEGIN SELECT RAISE(ABORT,'full'); END");
  时间.now = 基准 + 10;
  stop.resolve({ state: "completed", 答复: { text: "未落盘答复", truncated: false } });
  await new Promise(setImmediate);
  const 事 = 事件查询(env, taskId);
  assert.equal(事.state, "needs_review");
  assert.ok(事.events.some(([c]) => c === "settle_failed"));
  assert.ok(!事.events.some(([c]) => c === "completed"));
  assert.ok(!JSON.stringify(事).includes("未落盘答复"));
  db.exec("DROP TRIGGER lost");
  const row = api.列出(owner).find(x => x.bindingId === bindingId);
  assert.equal(api.决定(owner, row, "revoke", () => true).status, "revoked");
  const 失权 = 事件查询(env, taskId);
  assert.deepEqual(失权, { taskId, state: "unavailable" });
});

test("派单08.1 事件二十四小时过期不靠迟到事件重建，重开不恢复", async t => {
  const env = 派单场景(t);
  const { 请求, 投递, stop, taskId, 时间, config, 恢复 } = env;
  assert.equal(请求("过期前").state, "accepted");
  投递[0].报事件("attempted");
  assert.equal(事件查询(env, taskId).events.length, 2);
  const 旧 = 投递[0];
  时间.now += 24 * 60 * 60 * 1000;
  旧.报事件("delivered");
  const 过期 = 事件查询(env, taskId);
  assert.equal(过期.state, "accepted");
  assert.equal("events" in 过期, false);
  stop.resolve("not_sent");
  await new Promise(setImmediate);
  assert.equal("events" in 事件查询(env, taskId), false);

  const env2 = 派单场景(t);
  const { 请求: 请求2, 投递: 投递2, stop: stop2, taskId: 号2, config: 配置2, 恢复: 恢复2, 时间: 时间2 } = env2;
  assert.equal(请求2("重开前").state, "accepted");
  投递2[0].报事件("attempted");
  assert.equal(事件查询(env2, 号2).events.length, 2);
  const 新 = 创建身份入口(配置2);
  恢复2(新);
  const 重开 = 事件查询(env2, 号2, { service: 新 });
  assert.equal(重开.state, "needs_review");
  assert.equal("events" in 重开, false);
  stop2.resolve("not_sent");
  await new Promise(setImmediate);
});

test("派单08.1 事件最多一百二十八单挤出后不重建", async t => {
  const env = 派单场景(t);
  const { 请求, 投递, stop, taskId, 时间 } = env;
  assert.equal(请求("首单").state, "accepted");
  let 最后;
  for (let i = 0; i < 128; i++) {
    最后 = randomUUID();
    assert.equal(请求("忙", { id: 最后 }).state, "not_sent");
  }
  const 首 = 事件查询(env, taskId);
  assert.equal(首.state, "accepted");
  assert.equal("events" in 首, false);
  const 末 = 事件查询(env, 最后);
  assert.equal(末.state, "not_sent");
  assert.ok(末.events.some(([c]) => c === "binding_busy"));
  stop.resolve("not_sent");
  await new Promise(setImmediate);
});

test("派单08.1 事件不增加保护路径逐单查询且失权不能读", async t => {
  const env = 派单场景(t);
  const { 请求, 投递, stop, api, db, taskId } = env;
  assert.equal(请求("保护路径").state, "accepted");
  投递[0].报事件("attempted");
  for (let i = 0; i < 3; i++) assert.equal(请求("忙", { id: randomUUID() }).state, "not_sent");
  stop.resolve("not_sent");
  await new Promise(setImmediate);
  let 收到保护 = null;
  assert.doesNotThrow(() => api.恢复保护(rows => {
    收到保护 = rows;
    db.exec("DROP TABLE public_invites");
  }));
  assert.ok(收到保护);

  const env2 = 派单场景(t);
  const { 请求: 请求2, 投递: 投递2, stop: stop2, api: api2, owner: owner2,
    taskId: 号2, bindingId: 绑定2 } = env2;
  assert.equal(请求2("失权事件").state, "accepted");
  投递2[0].报事件("attempted");
  const row = api2.列出(owner2).find(x => x.bindingId === 绑定2);
  assert.equal(api2.决定(owner2, row, "revoke", () => true).status, "revoked");
  const 失权 = 事件查询(env2, 号2);
  assert.deepEqual(失权, { taskId: 号2, state: "unavailable" });
  assert.equal("events" in 失权, false);
  stop2.resolve("not_sent");
  await new Promise(setImmediate);
});

test("派单08.1 领取失败回调只追加 claim_failed 且不改状态计数", async t => {
  const env = 派单场景(t);
  const { 请求, 投递, stop, taskId, db } = env;
  assert.equal(请求("写领取失败").state, "accepted");
  assert.equal(typeof 投递[0].记领取失败, "function");
  投递[0].记领取失败();
  const 事 = 事件查询(env, taskId);
  assert.deepEqual(事.events.map(([c]) => c), ["registered", "claim_failed"]);
  assert.equal(db.prepare("SELECT state FROM public_tasks WHERE task=?").get(taskId).state, "accepted");
  assert.equal(db.prepare("SELECT sum(calls) n FROM public_invites").get().n, 0);
  assert.equal(投递.length, 1);
  投递[0].记领取失败();
  assert.deepEqual(事件查询(env, taskId).events.map(([c]) => c), ["registered", "claim_failed"]);
  stop.resolve("not_sent");
  await new Promise(setImmediate);
  const 后 = 事件查询(env, taskId);
  assert.ok(后.events.some(([c]) => c === "not_sent"));
  投递[0].记领取失败();
  assert.deepEqual(事件查询(env, taskId), 后);
});

test("派单08.1 已领取或非本单的领取失败回调不记 claim_failed", async t => {
  const env = 派单场景(t);
  const { 请求, 投递, stop, taskId } = env;
  assert.equal(请求("已领取").state, "accepted");
  投递[0].记领取();
  投递[0].记领取失败();
  assert.deepEqual(事件查询(env, taskId).events.map(([c]) => c), ["registered", "claimed"]);
  stop.resolve("completed");
  await new Promise(setImmediate);
  const 完成 = 事件查询(env, taskId);
  投递[0].记领取失败();
  assert.deepEqual(事件查询(env, taskId), 完成);
});

test("测试04.1 连续故障复现保留原号与收尾证据", async t => {
  const env = 多绑定派单场景(t);
  const { api, owner, db, config, 恢复, 绑定1, 绑定2, 投递, 发, 时间 } = env;
  const ref = 绑定1.bindingId;
  const 次数 = () => db.prepare("SELECT sum(calls) n FROM public_invites").get().n;
  const A = randomUUID(), B = randomUUID(), C = randomUUID(), D = randomUUID();
  const A文 = "合成A任务", B文 = "合成B任务", C文 = "合成C任务", D文 = "合成D任务";
  assert.equal(次数(), 0);
  assert.equal(投递.length, 0);

  // A 已登记但调用方丢弃首答，同号同文重查仍只投一次。
  const 首答 = await 发({ ref, id: A, text: A文 });
  assert.deepEqual(首答, { taskId: A, state: "accepted" });
  assert.equal((await 发({ ref, id: A, text: A文 })).state, "accepted");
  assert.equal(投递.length, 1);
  assert.equal(投递[0].text, A文);
  assert.equal(次数(), 0);
  const A项 = 投递[0];

  // 已领取后断开一次等待：任务保持原号，不重投。
  A项.记领取();
  assert.equal(次数(), 1);
  const 断 = new AbortController();
  const 断开等待 = 发({ ref, id: A, ms: 5000, signal: 断.signal });
  断.abort();
  assert.deepEqual(await 断开等待, { taskId: A, state: "unavailable" });
  assert.equal((await 发({ ref, id: A })).state, "running");
  assert.equal(投递.length, 1);

  // B、C 同绑定忙拒，B 的忙因固定指向 A；C 保留原摘要。
  assert.deepEqual(await 发({ ref, id: B, text: B文 }), { taskId: B, state: "not_sent" });
  assert.deepEqual(await 发({ ref, id: C, text: C文 }), { taskId: C, state: "not_sent" });
  assert.equal(投递.length, 1);
  assert.equal(次数(), 1);
  assert.equal(db.prepare("SELECT state FROM public_tasks WHERE task=?").get(B).state, "not_sent");
  assert.equal(db.prepare("SELECT state FROM public_tasks WHERE task=?").get(C).state, "not_sent");

  // 从本人列表找回 A，并用原号续等终态，再按需读 A 的合成答复。
  const 列表 = 列表请求(env, "", "WB4:list:" + randomUUID());
  assert.equal(列表.status, "ok");
  const 一项 = 列表.items.find(x => x.bindingId === ref);
  assert.deepEqual(一项.activeTask, { taskId: A, state: "running" });
  assert.equal("activeTask" in 列表.items.find(x => x.bindingId === 绑定2.bindingId), false);
  const A续等 = 发({ ref, id: A, ms: 5000 });
  const A事件前 = 事件查询(env, A, { ref });
  assert.deepEqual(A事件前.events.map(([码]) => 码), ["registered", "claimed"]);
  A项.stop.resolve({ state: "completed", 答复: { text: "合成A答复", truncated: false } });
  assert.deepEqual(await A续等, { taskId: A, state: "completed" });
  await new Promise(setImmediate);
  const A答复 = await 发({ ref, id: A, offset: 0, limit: 2048 });
  assert.equal(A答复.state, "completed");
  assert.equal(Buffer.from(A答复.body, "base64url").toString("utf8"), "合成A答复");
  assert.equal(投递.length, 1);
  assert.equal(次数(), 1);
  assert.deepEqual(列表请求(env, "", "WB4:list:" + randomUUID()).items
    .find(x => x.bindingId === ref).activeTask === undefined, true);

  // D 开始后，B 仍指向 A；C 改文冲突且不重投。
  assert.deepEqual(await 发({ ref, id: D, text: D文 }), { taskId: D, state: "accepted" });
  assert.equal(投递.length, 2);
  const D项 = 投递.find(x => x.text === D文);
  assert.ok(D项);
  D项.记领取();
  assert.equal(次数(), 2);
  assert.deepEqual(发任务体(env, ref, "status", 明细体(B)),
    { taskId: B, state: "not_sent", reason: "binding_busy", blockedBy: A });
  assert.deepEqual(await 发({ ref, id: C, text: "合成C改文" }), { taskId: C, state: "conflict" });
  assert.equal(db.prepare("SELECT state FROM public_tasks WHERE task=?").get(C).state, "not_sent");
  assert.equal(db.prepare("SELECT digest FROM public_tasks WHERE task=?").get(C).digest,
    createHash("sha256").update(Buffer.concat([Buffer.from(C), Buffer.from(C文)])).digest("hex"));
  assert.equal(投递.length, 2);
  assert.equal(次数(), 2);
  assert.deepEqual(列表请求(env, "", "WB4:list:" + randomUUID()).items
    .find(x => x.bindingId === ref).activeTask, { taskId: D, state: "running" });
  const D事件前 = 事件查询(env, D, { ref });
  assert.deepEqual(D事件前.events.map(([码]) => 码), ["registered", "claimed"]);

  // D 未结束时用同库重开：原号待核查，旧收尾不能覆盖，旧正文和事件不恢复。
  const 新 = 创建身份入口(config);
  恢复(新);
  assert.deepEqual(await 发({ service: 新, ref, id: D }), { taskId: D, state: "needs_review" });
  assert.deepEqual(await 发({ service: 新, ref, id: A }), { taskId: A, state: "completed" });
  assert.deepEqual(await 发({ service: 新, ref, id: A, offset: 0 }), { taskId: A, state: "reply_missing" });
  assert.deepEqual(事件查询(env, A, { service: 新, ref }), { taskId: A, state: "completed" });
  assert.deepEqual(事件查询(env, D, { service: 新, ref }), { taskId: D, state: "needs_review" });
  D项.stop.resolve({ state: "completed", 答复: { text: "旧D正文", truncated: false } });
  await new Promise(setImmediate);
  assert.equal(db.prepare("SELECT state FROM public_tasks WHERE task=?").get(D).state, "needs_review");
  assert.deepEqual(await 发({ service: 新, ref, id: D }), { taskId: D, state: "needs_review" });
  assert.deepEqual(await 发({ service: 新, ref, id: D, offset: 0 }), { taskId: D, state: "needs_review" });
  assert.deepEqual(事件查询(env, D, { service: 新, ref }), { taskId: D, state: "needs_review" });
  assert.equal(投递.length, 2);
  assert.equal(次数(), 2);

  // 撤权后旧单不可读，不返回旧正文或事件。
  const 行 = 新.列出(owner).find(x => x.bindingId === ref);
  assert.equal(新.决定(owner, 行, "revoke", () => true).status, "revoked");
  for (const id of [A, D]) {
    assert.deepEqual(await 发({ service: 新, ref, id }), { taskId: id, state: "unavailable" });
    assert.deepEqual(await 发({ service: 新, ref, id, offset: 0 }), { taskId: id, state: "unavailable" });
    assert.deepEqual(事件查询(env, id, { service: 新, ref }), { taskId: id, state: "unavailable" });
  }
  assert.deepEqual(await 发({ service: 新, ref, id: B }), { taskId: B, state: "unavailable" });
  assert.equal(投递.length, 2);
  assert.equal(次数(), 2);
  assert.ok(!JSON.stringify(await 发({ service: 新, ref, id: A, offset: 0 })).includes("合成A答复"));
});

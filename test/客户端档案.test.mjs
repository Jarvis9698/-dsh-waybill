import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { 外部对话短号 } from "../lib/panel-targets.js";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { 创建身份入口 } from "../lib/client-identity.js";

const 密钥 = () => generateKeyPairSync("ed25519");
const 导出 = pair => pair.publicKey.export({ format: "der", type: "spki" }).toString("hex");
const 签名 = (pair, ...values) => sign(null, Buffer.from(JSON.stringify(["waybill-id-v2", ...values])), pair.privateKey).toString("hex");

function 场景(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const owner = {}, program = 密钥(), profile = 密钥(), service = randomUUID();
  const 时间 = { now: Date.now() };
  const config = { db, service, 服务私钥: 密钥().privateKey, 时钟: () => 时间.now,
    允许配对: x => x === owner, 核对管理: x => x === owner, 核对目标: () => true };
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
  return { api, owner, 时间, config, record, header, 开始, 证明, db, view: () => api.管理(owner, inviteId) };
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

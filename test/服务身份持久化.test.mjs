import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { 首次创建服务身份, 打开服务身份 } from "../lib/service-identity.js";

const 平台 = { skip: process.platform !== "win32", timeout: 45000 };

function 场景(t) {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "waybill-service-")));
  const file = join(parent, "identity-v1", "service.sqlite");
  t.after(() => rmSync(parent, { recursive: true, maxRetries: 3, retryDelay: 100 }));
  const owner = {};
  const cfg = { parent, storeId: randomUUID(), 允许配对: x => x === owner, 核对管理: x => x === owner, 核对目标: () => true };
  return { cfg, owner, file };
}

test("只有显式首次创建才能建库，重开拒绝并发、错库、错误公钥和复制目录", 平台, async t => {
  const { cfg, owner, file } = 场景(t);
  await assert.rejects(打开服务身份(cfg, null));
  assert.equal(existsSync(file), false);
  const a = await 首次创建服务身份(cfg);
  const pin = a.描述;
  let invite;
  try {
    invite = a.生成(owner, { sessionId: "fixture", createdAt: 1, revision: 1 });
    await assert.rejects(首次创建服务身份(cfg));
    await assert.rejects(打开服务身份(cfg, pin));
  } finally {
    a.关闭();
  }
  const before = readFileSync(file);
  await assert.rejects(打开服务身份(cfg, { ...pin, serverKey: "0".repeat(88) }));
  await assert.rejects(打开服务身份({ ...cfg, storeId: randomUUID() }, pin));
  const other = 场景(t);
  mkdirSync(join(other.cfg.parent, "identity-v1"));
  copyFileSync(file, other.file);
  await assert.rejects(打开服务身份({ ...cfg, parent: other.cfg.parent }, pin));
  assert.ok(before.equals(readFileSync(file)));
  const b = await 打开服务身份(cfg, pin);
  try {
    assert.deepEqual(b.描述, pin);
    assert.equal(b.管理(owner, invite.inviteId).status, "open");
  } finally {
    b.关闭();
  }
});

for (const [name, sql] of [
  ["密钥丢失", "DELETE FROM service_material"],
  ["保护材料损坏", "UPDATE service_material SET sealed=zeroblob(128)"],
  ["审批表丢失", "DROP TABLE public_invites"],
  ["任务账本丢失", "DROP TABLE public_tasks"],
  ["归属记录丢失", "DELETE FROM identity_service"]
]) {
  test(name + "时原样停止，不初始化或补表", 平台, async t => {
    const { cfg, file } = 场景(t);
    const a = await 首次创建服务身份(cfg);
    a.关闭();
    const db = new DatabaseSync(file);
    try { db.exec(sql); } finally { db.close(); }
    const before = readFileSync(file);
    await assert.rejects(打开服务身份(cfg, a.描述), /服务身份无法核对/);
    await assert.rejects(首次创建服务身份(cfg));
    assert.ok(before.equals(readFileSync(file)));
  });
}

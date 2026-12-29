import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, randomBytes, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as 等待 } from "node:timers/promises";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { 首次准备身份服务, 挂载身份服务 } from "../lib/identity-host.js";

const 平台 = { skip: process.platform !== "win32", timeout: 30000 };
const 读取 = file => JSON.parse(readFileSync(file, "utf8"));
const 路径 = "/waybill/identity";
const hello = { action: "hello", nonce: "a".repeat(64) };
const target = { sessionId: "fixture", createdAt: 1, revision: 1 };

test("没有 SQLite 时仍可加载管理组件，拒绝准备且不留下半成品", 平台, t => {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-no-sqlite-")));
  t.after(() => rmSync(parent, { recursive: true, maxRetries: 3 }));
  const url = new URL("../lib/identity-host.js", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { registerHooks } from "node:module";
    import assert from "node:assert/strict";
    let count = 0;
    registerHooks({ resolve(id, ctx, next) {
      if (id === "node:sqlite") { count++; throw new Error("不支持"); }
      return next(id, ctx);
    } });
    const api = await import(process.argv[1]);
    assert.equal(count, 0);
    const check = () => true;
    await assert.rejects(api.首次准备身份服务({
      parent: process.cwd(), storeId: process.argv[2], 允许配对: check,
      核对安装: check, 核对管理: check, 核对目标: check
    }, {}));
    assert.equal(count, 1);
  `, url, randomUUID()], { cwd: parent, windowsHide: true, timeout: 5000 });
  assert.equal(existsSync(join(parent, "identity-v1")), false);
  assert.equal(existsSync(join(parent, "identity-pin.json")), false);
});
function 请求(port, msg = hello, headers = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(msg);
    const req = request({
      host: "127.0.0.1", port, path: 路径, method: "POST", signal: AbortSignal.timeout(3000),
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), ...headers }
    }, res => {
      let data = "";
      res.setEncoding("utf8").on("data", chunk => data += chunk);
      res.on("end", () => resolve({ status: res.statusCode, data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function 场景(t) {
  const 依赖 = name => import(pathToFileURL(join(process.env.DSH_RUNTIME_NODE_MODULES, "@deepseek-ai", name, "lib/index.js")).href);
  const { Context } = await 依赖("cordis");
  const { WebServer } = await 依赖("dsh-host-webserver");
  const ctx = new Context();
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-identity-host-")));
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(parent, { recursive: true, maxRetries: 3 });
  });
  ctx.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  for (let i = 0; i < 300 && !ctx.get("webServer")?.port; i++) await 等待(10);
  const web = ctx.get("webServer");
  assert.ok(web.port);
  const installer = {}, owner = {};
  const cfg = {
    parent, storeId: randomUUID(), 核对安装: who => who === installer,
    核对管理: who => who === owner, 允许配对: who => who === installer,
    仍有效: () => true, 核对目标: x => x.sessionId === target.sessionId
  };
  async function 装入() {
    const p = Promise.withResolvers();
    const scope = ctx.plugin({
      name: "identity-test", inject: ["webServer"],
      async apply(sub) {
        try { p.resolve(await 挂载身份服务(sub, cfg)); } catch (e) { p.reject(e); }
      }
    });
    return { scope, api: await p.promise };
  }
  return { ctx, web, cfg, installer, owner, 装入, pin: join(parent, "identity-pin.json") };
}

test("隔离 DSH 网服热重载，旧安装通道失效，程序不换档，申请端不能配对", 平台, async t => {
  const { ctx, web, cfg, installer, owner, 装入, pin } = await 场景(t);
  await assert.rejects(首次准备身份服务(cfg, owner));
  await assert.rejects(挂载身份服务(ctx, cfg));
  assert.equal(existsSync(join(cfg.parent, "identity-v1")), false);
  await 首次准备身份服务(cfg, installer);
  await assert.rejects(首次准备身份服务(cfg, installer));
  const a = await 装入();
  assert.throws(() => a.api.开始安装(owner));
  assert.equal(a.api.生成(installer, target), null);
  const { 描述, 提交 } = a.api.开始安装(installer);
  const service = 描述.service.service;
  const pub = () => generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("hex");
  const record = { program: "codex", installation: randomUUID(), service, programKey: pub() };
  assert.equal(a.api.已配对(), false);
  assert.equal(a.api.生成(owner, target), null);
  assert.deepEqual(读取(描述.runtime), { service, port: web.port });
  assert.equal(读取(pin).service, service);
  const reply = await 请求(web.port);
  assert.equal(reply.status, 200);
  assert.equal(JSON.parse(reply.data).service, service);
  assert.equal((await 请求(web.port, hello, { Origin: web.getOrigin() })).status, 403);
  assert.equal((await 请求(web.port, hello, { Cookie: "mock" })).status, 403);
  assert.equal((await 请求(web.port, { action: "pair", record: { ...record, programKey: pub() } })).status, 400);
  assert.equal((await 请求(web.port, { data: "x".repeat(4100) })).status, 400);
  assert.equal(提交(record), true);
  assert.equal(a.api.已配对(), true);
  assert.equal(a.api.生成(installer, target), null);
  assert.equal(提交(record), false);
  const abandoned = a.api.开始安装(installer);
  const invite = a.api.生成(owner, target);
  await a.scope.dispose();
  assert.equal(abandoned.提交(record), false);
  assert.equal(a.api.管理(owner, invite.inviteId), null);
  assert.notEqual((await 请求(web.port)).status, 200);
  const b = await 装入();
  assert.deepEqual(b.api.开始安装(installer).描述, 描述);
  assert.equal(b.api.开始安装(installer).提交({ ...record, programKey: pub() }), false);
  assert.equal(b.api.管理(owner, invite.inviteId).status, "open");
  assert.equal((await 请求(web.port)).status, 200);
  await b.scope.dispose();
});

test("身份02 热重载后已核准和核准中的任务请求都失效，原对话重新核对后可用", 平台, async t => {
  const { cfg, installer, owner, 装入, web } = await 场景(t);
  cfg.同步绑定 = () => {};
  await 首次准备身份服务(cfg, installer);
  const a = await 装入(), { 描述, 提交 } = a.api.开始安装(installer);
  const service = 描述.service.service, iid = randomUUID(), client = randomUUID(), threadId = randomUUID();
  const program = generateKeyPairSync("ed25519"), profile = generateKeyPairSync("ed25519");
  const pub = pair => pair.publicKey.export({ type: "spki", format: "der" }).toString("hex");
  const 编码 = (...args) => Buffer.from(JSON.stringify(["waybill-id-v2", ...args]));
  const 签名 = (pair, ...args) => sign(null, 编码(...args), pair.privateKey).toString("hex");
  const source = createHash("sha256").update(编码("source", service, "codex", threadId)).digest("hex");
  assert.equal(提交({ service, installation: iid, program: "codex", programKey: pub(program) }), true);
  function 开始(op, ref, id) {
    const header = [service, iid, source, client, pub(profile), op, ref, id, randomBytes(16).toString("hex")];
    return { action: "begin", header, signature: 签名(program, "begin", ...header) };
  }
  function 完成(msg, { nonce, deadline }) {
    return { action: "finish", nonce, proof: 签名(profile, "prove", ...msg.header, nonce, deadline) };
  }
  const invitation = a.api.生成(owner, target);
  const apply = 开始("apply", invitation.inviteId, randomUUID());
  const challenge = JSON.parse((await 请求(web.port, apply)).data);
  assert.equal((await 请求(web.port, { ...完成(apply, challenge), threadId })).status, 200);
  assert.equal(a.api.决定(owner, a.api.列出(owner)[0], "approve", () => true).status, "approved");
  const [{ bindingId }] = a.api.列出(owner);
  const body = Buffer.from("仅测试授权，无任务执行器"), action = "dispatch";
  const task = { action, bindingId, body };
  const begin = () => 开始(action, bindingId, createHash("sha256").update(body).digest("hex"));
  const proof = (api, msg = begin()) => 完成(msg, api.开始任务(msg));
  assert.equal((await 请求(web.port, begin())).status, 400);
  const first = a.api.核对任务(proof(a.api), task);
  assert.ok(first.复核());
  const pending = proof(a.api);
  await a.scope.dispose();
  assert.equal(first.复核(), false);
  const b = await 装入();
  assert.equal(b.api.核对任务(pending, task), null);
  const current = b.api.核对任务(proof(b.api), task);
  assert.ok(current.复核());
  assert.equal(b.api.列出(owner)[0].callCount, 0);
  assert.ok(b.api.决定(owner, b.api.列出(owner)[0], "revoke", () => true));
  assert.equal(current.复核(), false);
  assert.equal(b.api.核对任务(proof(b.api), task), null);
  await b.scope.dispose();
});

test("挂载冲突不发布地址，撤回安装许可和服务记录异常时停止操作", 平台, async t => {
  const { ctx, web, cfg, installer, pin } = await 场景(t);
  await 首次准备身份服务(cfg, installer);
  const runtime = join(cfg.parent, "identity-v1", "runtime.json");
  const off = web.register({ kind: "exact", path: 路径, auth: "anonymous", handler() {} });
  await assert.rejects(挂载身份服务(ctx, cfg));
  assert.equal(existsSync(runtime), false);
  off();
  let live = true;
  let checked = 0;
  const api = await 挂载身份服务(ctx, { ...cfg, 核对安装: x => live && x === installer,
    允许配对: () => { checked++; return true; } });
  const install = api.开始安装(installer);
  live = false;
  const programKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("hex");
  assert.equal(install.提交({ program: "codex", service: install.描述.service.service,
    installation: randomUUID(), programKey }), false);
  assert.equal(checked, 0);
  assert.throws(() => api.开始安装(installer));
  const old = 读取(runtime);
  writeFileSync(pin, JSON.stringify({ ...读取(pin), storeId: randomUUID() }));
  assert.equal((await 请求(web.port)).status, 503);
  api.关闭();
  await assert.rejects(挂载身份服务(ctx, cfg));
  assert.deepEqual(读取(runtime), old);
});

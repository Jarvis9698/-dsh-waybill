// RC.6-A 仅用临时占位库与模拟宿主。真实执行器和客户端协议另行联调。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { 创建对话接入端 } from "../lib/panel-targets.js";
import { 初始化占位库 } from "../lib/panel-reservations.js";

const 动作 = ["dispatch", "status", "reply"];
const 拒绝 = { state: "unavailable" };
const 编码 = s => Buffer.from(s).toString("base64url");
const 解码 = r => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(r.body, "base64url"));

async function 环境(t, 额外 = {}) {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-session-auth-")));
  let 端;
  t.after(async () => {
    await 端?.宿主.关闭();
    rmSync(根, { recursive: true, force: true });
  });
  const 目录 = join(根, "db"), 协调目录 = join(根, "coord");
  mkdirSync(协调目录);
  const 库 = { 目录, 库号: await 初始化占位库(目录) };
  const 会话 = [1, 2].map(i => {
    const id = "session-aaaaaaaa-" + i;
    return { id, header: { id, createdAt: i }, title: "同名对话" };
  });
  const 事件 = new EventEmitter(), 归档 = [], 旧条目 = [], 轨迹 = [];
  const 路由 = new AbortController();
  const owner = { principal: { kind: "owner" }, interactions: "answer", signal: new AbortController().signal };
  let 拦截;
  const 服务 = {
    sessions: { get: id => 会话.find(s => s.id === id), flush() {} },
    sessionController: { resolveAgent() {} },
    sessionQuery: { listSessions: async () => 会话.map(s => ({ header: s.header, live: true })) },
    sessionProjections: { getProjections: s => ({ values: { title: s.title } }) },
    workspaceRegistry: { archivedSessionIds: 归档 },
    configEditor: { entries: () => 旧条目 },
    tools: { guard(fn) { 拦截 = fn; return () => { 拦截 = null; }; }, checkGuards(x) { return 拦截?.(x); } },
  };
  const ctx = {
    fiber: { state: 2 }, get: k => 服务[k],
    on(k, fn) { 事件.on(k, fn); return () => 事件.off(k, fn); },
    effect: f => f(),
  };
  const 答复 = new Map(), 证明 = new Map();
  端 = await 创建对话接入端(ctx, 库, {
    协调目录, 当前管理入口: o => o === owner ? 路由.signal : null,
    connection: { createPeer(options) {
      const c = new AbortController();
      return { ...options, signal: c.signal, dispose: () => c.abort() };
    } },
    对话执行: {
      自动收尾: true,
      async 运行(范围, 约束, 正文, 仍有效, 持有, 关闭, 投递, 进度, 领取) {
        assert.equal(约束.kind, "session");
        assert.equal(约束.createdAt, 服务.sessions.get(范围.sessionId).header.createdAt);
        assert.ok(!("tree" in 范围 || "worktree" in 约束 || "branch" in 约束));
        assert.ok(仍有效() && 持有() && 投递());
        轨迹.push({ 正文, id: 范围.sessionId });
        进度.已领取 = true;
        领取(true);
        const text = await 答复.get(正文);
        if (text) 进度.答复 = Object.freeze({ text, truncated: false });
        进度.终态 = "已完成";
        证明.set(范围.executionId, "a".repeat(64));
        return 证明.get(范围.executionId);
      },
      复核: x => 证明.get(x.executionId), 复核领取: x => 证明.has(x.executionId),
    },
    ...额外,
  });
  function 客户端() {
    let credential;
    const 连接 = 端.建立临时客户端(b => { credential = b.toString("base64url"); return true; });
    const 请求 = async x => 连接.请求({ ...x, credential });
    return { 请求, 核对: 连接.核对答复, 发: async x => 连接.核对答复(x, await 请求(x)) };
  }
  const m = 端.管理, 客户 = 客户端();
  async function 发码(i = 0) {
    const 列表 = await m.列出对话(owner);
    const 预览 = await m.预览对话(owner, 列表.items[i].choiceId);
    assert.deepEqual(预览.actions, 动作);
    assert.ok(!("worktree" in 预览 || "branch" in 预览 || "cwd" in 预览));
    return m.签发绑定码(owner, 预览.selectionId);
  }
  async function 批准(code, 人 = 客户) {
    const r = await 人.发({ op: "apply", code });
    assert.equal(r.state, "pending");
    const 待 = (await m.列出待绑定(owner)).items.find(x => x.hasApplication);
    const 审 = m.核对申请(owner, 待.reviewChoiceId);
    assert.deepEqual(审.actions, 动作);
    assert.ok(!("worktree" in 审 || "branch" in 审 || "cwd" in 审));
    assert.deepEqual(await m.决定申请(owner, 审.reviewId, "approve"), { ok: true, approved: true });
    assert.equal((await 人.发({ op: "status", requestId: r.requestId })).state, "approved");
    return r.requestId;
  }
  async function 任务(requestId, 正文) {
    const taskId = randomUUID(), 引用 = { requestId, taskId };
    const 派单 = { ...引用, op: "dispatch", body: 编码(正文) };
    assert.deepEqual(await 客户.发(派单), { taskId, state: "accepted" });
    assert.deepEqual(await 客户.发({ ...引用, op: "wait", waitSeconds: 2 }), { taskId, state: "completed" });
    return { ...引用, op: "reply", offset: 0, limit: 8192 };
  }
  return { m, owner, 会话, 事件, 归档, 旧条目, 服务, 客户, 客户端, 发码, 批准, 任务, 轨迹, 答复 };
}

test("RC6 对话授权仅凭随机选择编号，旧配置、归档、实例替换及跨登录不得接替目标", async t => {
  const { m, owner, 会话, 归档, 旧条目, 客户, 发码, 事件 } = await 环境(t);
  assert.equal(m.列出项目, undefined);
  const { items } = await m.列出对话(owner);
  assert.equal(items.length, 2);
  assert.notEqual(items[0].sessionShort, items[1].sessionShort);
  for (const 行 of items) assert.deepEqual(Object.keys(行).sort(), ["blocked", "choiceId", "sessionShort", "title"]);
  assert.equal((await m.预览对话({ ...owner }, items[0].choiceId)).ok, false);
  assert.equal((await m.预览对话(owner, 会话[0].id)).ok, false);
  会话[0] = { ...会话[0] };
  assert.equal((await m.预览对话(owner, items[0].choiceId)).ok, false);
  归档.push(会话[1].id);
  旧条目.push({ options: { name: "dsh-waybill", config: { sessionId: 会话[0].id } } });
  const 当前 = await m.列出对话(owner);
  assert.equal(当前.items.length, 1);
  assert.equal(当前.items[0].blocked, "legacy");
  assert.equal(当前.items[0].choiceId, undefined);
  旧条目.pop();
  const { code } = await 发码();
  事件.emit("session/disposed", 会话[0]);
  assert.deepEqual(await 客户.发({ op: "apply", code }), 拒绝);
});

test("RC6 无目录对话可直接授权，重发旧码失效，改名和换目录不影响授权，换绑隔离迟到读取", async t => {
  const { m, owner, 会话, 客户, 客户端, 发码, 批准, 任务, 事件, 服务, 答复 } = await 环境(t);
  const 短号 = (await m.列出对话(owner)).items[0].sessionShort;
  const 旧 = await 发码();
  const 旧页 = (await m.列出待绑定(owner)).items[0];
  assert.equal(旧页.sessionShort, 短号);
  const 新 = await m.重发绑定码(owner, 旧页.actionId);
  assert.deepEqual(await 客户.发({ op: "apply", code: 旧.code }), 拒绝);
  const requestId = await 批准(新.code);
  assert.deepEqual(await 客户.发({ op: "apply", code: 新.code }), 拒绝);
  const 受限 = i => 服务.tools.checkGuards({ name: "ask_user_question", agent: { session: 会话[i] } });
  assert.ok(受限(0));
  assert.equal(受限(1), undefined);
  会话[0].title = "新对话名";
  会话[0].header.cwd = "其他位置";
  事件.emit("session/event", 会话[0], { type: "workspace-root/change" });
  答复.set("任务", "原答复");
  const x = await 任务(requestId, "任务");
  assert.equal(解码(await 客户.发(x)), "原答复");
  const 迟到 = await 客户.请求(x);
  const [行] = m.绑定总表(owner).bound;
  assert.equal(行.sessionShort, 短号);
  assert.equal(行.title, "新对话名");
  assert.equal(行.callCount, 1);
  const r = await m.换绑(owner, 行.actionId, 行.rowId);
  assert.ok(r.invitation?.code);
  assert.equal(受限(0), undefined);
  const 乙 = 客户端(), 新号 = await 批准(r.invitation.code, 乙);
  assert.deepEqual(客户.核对(x, 迟到), 拒绝);
  assert.deepEqual(await 客户.发(x), 拒绝);
  assert.deepEqual(await 乙.发({ ...x, requestId: 新号 }), 拒绝);
  事件.emit("workspace/session-archived", { sessionId: 会话[0].id });
  assert.equal((await 乙.发({ op: "status", requestId: 新号 })).state, "inactive");
});

test("RC6 归档先于缓存更新时立即撤销选中的申请，另一条已绑定对话仍可用", async t => {
  const { m, owner, 会话, 客户, 客户端, 发码, 批准, 事件 } = await 环境(t);
  const requestId = await 批准((await 发码(1)).code);
  const { code } = await 发码(), 乙 = 客户端();
  const 申请 = await 乙.发({ op: "apply", code });
  assert.equal(申请.state, "pending");
  assert.deepEqual(await 客户.发({ op: "apply", code }), 拒绝);
  const 待 = (await m.列出待绑定(owner)).items[0];
  const 审 = m.核对申请(owner, 待.reviewChoiceId);
  assert.ok(审.ok);
  事件.emit("domain/changed", { domain: "workspace", table: "", operation: "put",
    value: { archivedSessionIds: [会话[0].id] } });
  assert.equal((await m.决定申请(owner, 审.reviewId, "approve")).ok, false);
  assert.equal((await 乙.发({ op: "status", requestId: 申请.requestId })).state, "inactive");
  const r = await m.列出对话(owner);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].blocked, "bound");
  assert.equal((await 客户.发({ op: "status", requestId })).state, "approved");
  assert.deepEqual(m.绑定总表(owner).pending, []);
});

test("RC6 按原任务读中文答复，UTF-8 边界与 64 KiB 上限，读取不重派", async t => {
  const { 客户, 任务, 发码, 批准, 答复, 轨迹 } = await 环境(t);
  const requestId = await 批准((await 发码()).code);
  const 文本 = "中😀".repeat(10000);
  答复.set("一", 文本);
  答复.set("二", "只返回第二单");
  const x = await 任务(requestId, "一");
  assert.equal(解码(await 客户.发(await 任务(requestId, "二"))), "只返回第二单");
  assert.deepEqual(await 客户.发(await 任务(requestId, "无正文")), 拒绝);
  assert.deepEqual(await 客户.发({ ...x, requestId: await 批准((await 发码(1)).code) }), 拒绝);
  for (const 覆盖 of [{ offset: -1 }, { offset: 1 }, { offset: 65536 }, { limit: 3 }, { limit: 8193 }, { extra: 0 }]) {
    assert.deepEqual(await 客户.发({ ...x, ...覆盖 }), 拒绝);
  }
  let offset = 0, 全文 = "";
  for (;;) {
    const r = await 客户.发({ ...x, offset, limit: offset ? 8192 : 4 });
    assert.equal(r.offset, offset);
    assert.equal(r.state, "completed");
    assert.equal(r.truncated, true);
    const 段 = 解码(r);
    if (!offset) assert.equal(段, "中");
    全文 += 段;
    assert.equal(r.nextOffset, offset + Buffer.byteLength(段));
    offset = r.nextOffset;
    if (!r.more) break;
  }
  assert.ok(offset <= 65536 && offset > 65532 && 文本.startsWith(全文));
  assert.deepEqual(轨迹.map(x => x.正文), ["一", "二", "无正文"]);
});

test("面板02.1 侧栏摘要等待公开身份恢复后再返回，不把恢复中误当空摘要", async t => {
  const 恢复 = Promise.withResolvers();
  let 已恢复 = false, 列出次数 = 0;
  const 公开 = {
    恢复完成: 恢复.promise,
    列出() {
      列出次数 += 1;
      if (!已恢复) return null;
      return [{ status: "approved", sessionId: "session-side-restore", bindingId: "binding-side-restore",
        policyRevision: 4, bindingUntil: null }];
    },
    关系有效() { return true; },
  };
  const { m, owner } = await 环境(t, { 公开接入: () => 公开 });
  const 截止 = Date.now() + 60000;
  const 待 = m.接入标记(owner, 截止);
  assert.equal(typeof 待?.then, "function", "身份恢复未完成时应等待，而不是提前返回空摘要");
  assert.equal(列出次数, 0, "恢复完成前不得读取公开绑定");
  已恢复 = true;
  恢复.resolve();
  const 项 = await 待;
  assert.equal(项.length, 1);
  assert.equal(项[0].sessionId, "session-side-restore");
  assert.equal(项[0].bindingId, "binding-side-restore");
  assert.equal(项[0].revision, 4);
  assert.equal(项[0].expiresAt, 截止);
});

test("面板02.1 侧栏摘要等待恢复拒绝时返回不可用，不继续读取公开绑定", async t => {
  const 恢复 = Promise.withResolvers();
  let 列出次数 = 0;
  const 公开 = {
    恢复完成: 恢复.promise,
    列出() { 列出次数 += 1; return [{ status: "approved", sessionId: "session-should-not-read", bindingId: "b", policyRevision: 1, bindingUntil: null }]; },
    关系有效() { return true; },
  };
  const { m, owner } = await 环境(t, { 公开接入: () => 公开 });
  const 待 = m.接入标记(owner, Date.now() + 60000);
  assert.equal(typeof 待?.then, "function");
  恢复.reject(new Error("身份恢复失败"));
  assert.equal(await 待, null);
  assert.equal(列出次数, 0, "恢复拒绝后不得继续读取公开绑定");
});

test("面板03.1 公开模式候选列表提供仅本页有效的 displayKey，含禁用行且重读使旧选择失效", async t => {
  const 公开 = {
    恢复完成: Promise.resolve(), 已配对: () => true, 关系有效: () => true,
    列出: () => [{ status: "approved", sessionId: "session-aaaaaaaa-1", bindingId: "b1", policyRevision: 1 }],
  };
  const { m, owner } = await 环境(t, { 公开接入: () => 公开 });
  const 哈希 = (targetView, id) => createHash("sha256")
    .update(JSON.stringify([targetView, id]), "utf8").digest("hex");
  const 第一次 = await m.列出对话(owner);
  assert.equal(第一次.ok, true);
  assert.match(第一次.targetView, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(第一次.items.length, 2);
  const 禁用 = 第一次.items.find(行 => 行.blocked === "bound");
  const 可选 = 第一次.items.find(行 => 行.blocked === null);
  assert.ok(禁用 && 可选);
  assert.equal(Object.prototype.hasOwnProperty.call(禁用, "choiceId"), false);
  assert.match(可选.choiceId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  for (const 行 of 第一次.items) {
    assert.equal(Object.prototype.hasOwnProperty.call(行, "sessionId"), false, "不得返回完整对话 ID");
    assert.match(行.displayKey, /^[0-9a-f]{64}$/);
  }
  assert.equal(禁用.displayKey, 哈希(第一次.targetView, "session-aaaaaaaa-1"));
  assert.equal(可选.displayKey, 哈希(第一次.targetView, "session-aaaaaaaa-2"));
  const 旧选择 = 可选.choiceId;
  const 旧键 = 可选.displayKey;

  const 第二次 = await m.列出对话(owner);
  assert.equal(第二次.ok, true);
  assert.notEqual(第二次.targetView, 第一次.targetView);
  assert.equal(第二次.items.some(行 => 行.displayKey === 旧键), false, "重读后旧 displayKey 不得复用");
  assert.equal(第二次.items.find(行 => 行.blocked === "bound").displayKey,
    哈希(第二次.targetView, "session-aaaaaaaa-1"));
  const 旧预览 = await m.预览对话(owner, 旧选择, "public");
  assert.equal(旧预览.ok, false, "重读后旧选择编号不得继续预览");
});
test("派单04.2 公开任务按投递与领取证据收尾，矛盾转 needs_review", async t => {
  function 执行器(模式) {
    const 证明 = new Map();
    return {
      自动收尾: true,
      async 运行(范围, 约束, 正文, 仍有效, 持有, 关闭, 投递, 进度, 领取) {
        if (模式 === "未投递抛错") throw new Error("未投递失败");
        投递();
        if (模式 === "越过投递抛错") throw new Error("投递后异常");
        if (模式 === "无领完成") {
          进度.终态 = "已完成";
        } else if (模式 === "领后未开始") {
          进度.已领取 = true;
          领取(true);
          进度.终态 = "未开始";
        } else if (模式 === "领后完成") {
          进度.已领取 = true;
          领取(true);
          进度.终态 = "已完成";
        }
        const proof = "a".repeat(64);
        证明.set(范围.executionId, proof);
        return proof;
      },
      复核: x => 证明.get(x.executionId),
      复核领取: x => 证明.has(x.executionId),
    };
  }
  async function 一单(模式) {
    const 端 = await 环境(t, { 对话执行: 执行器(模式) });
    const requestId = await 端.批准((await 端.发码()).code);
    const taskId = randomUUID();
    assert.deepEqual(await 端.客户.发({ requestId, taskId, op: "dispatch", body: 编码("任务") }),
      { taskId, state: "accepted" });
    for (let i = 0; i < 100; i++) {
      const r = await 端.客户.发({ requestId, taskId, op: "task" });
      if (!["accepted", "running"].includes(r.state)) return r;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("未等到终态：" + 模式);
  }
  assert.equal((await 一单("未投递抛错")).state, "not_sent");
  assert.equal((await 一单("越过投递抛错")).state, "needs_review");
  assert.equal((await 一单("无领完成")).state, "needs_review");
  assert.equal((await 一单("领后未开始")).state, "needs_review");
  assert.equal((await 一单("领后完成")).state, "completed");
});

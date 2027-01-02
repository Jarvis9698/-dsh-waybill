import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { 创建对话执行器 } from "../lib/panel-dialog.js";

const 文字 = text => ({ type: "text", text });
function 模拟(t, 任务时限 = 5000) {
  const 目录 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-session-exec-")));
  const 存活 = setTimeout(() => {}, 任务时限 + 7000);
  t.after(() => { clearTimeout(存活); rmSync(目录, { recursive: true, force: true }); });
  const 库 = { 目录, 库号: randomUUID() };
  const id = "session-" + randomUUID(), live = { id, header: { id, createdAt: 100 } };
  const 范围 = { kind: "session", sessionId: id, bindingId: randomUUID(), revision: 1,
    executionId: randomUUID(), life: randomUUID() };
  const 路径 = join(目录, 范围.executionId);
  const 约束 = { kind: "session", createdAt: 100 };
  const 进度 = {}, 关闭 = new AbortController(), 领取 = [], 操作 = [];
  let 监听;
  const 发 = (type, data, surfaceOp = type.endsWith("/message") || type === "tool/result" ? "append" : null) =>
    监听?.(live, { type, data, ...(surfaceOp && { surfaceOp }) });
  const 开始 = m => {
    代理.status = "running";
    发("turn/start", { turn: 1 });
    发("step/start", { turn: 1, step: 1 });
    发("user/message", m);
  };
  const 答 = (content, step = 1, opts = {}) => 发("assistant/message",
    { turn: 1, step, message: { role: "assistant", source: { kind: "model" }, content }, ...opts });
  const 结束 = (kind = "completed", reason) => {
    发("turn/end", { turn: 1, reason: { kind, reason } });
    代理.status = "idle";
  };
  const inbox = { nextTurn: [], nextStep: [], remove(mid) {
    const i = inbox.nextTurn.findIndex(m => m.id === mid);
    if (i === -1) return false;
    inbox.nextTurn.splice(i, 1);
    return true;
  } };
  const 代理 = {
    status: "idle", session: live, inbox,
    followup(m) { 开始(m); 答([文字("完成")]); 结束(); },
    async whenIdle() { 操作.push("空闲"); },
  };
  const 服务 = {
    sessionController: { async resolveAgent(s) { assert.equal(s, id); return { agent: 代理 }; } },
    sessions: { get: s => s === id ? live : undefined, async flush(s) { assert.equal(s, live); 操作.push("刷新"); return true; } },
    agents: { get: s => s === id ? 代理 : undefined },
  };
  const ctx = {
    get(k) { assert.ok(Object.hasOwn(服务, k)); return 服务[k]; },
    on(k, fn) { assert.equal(k, "session/event"); 监听 = fn; return () => { 监听 = null; }; },
  };
  const 创建 = () => 创建对话执行器(ctx, 库, 任务时限, (_, 正文) =>
    ({ id: randomUUID(), role: "user", source: { kind: "it-master" }, content: [文字(正文)] }));
  const 内核 = 创建();
  const 条件 = { 有效: true, 持锁: true, 标记: true };
  async function 运行() {
    try {
      return await 内核.运行(范围, 约束, "私有任务指令", () => 条件.有效, () => 条件.持锁, 关闭.signal,
        () => { 操作.push("标记"); return 条件.标记; }, 进度, ok => 领取.push(ok));
    } finally { assert.ok(!监听); }
  }
  return { 范围, 约束, 路径, 进度, 关闭, 领取, 操作, 发, 开始, 答, 结束, inbox, 代理, 服务, 创建, 条件, 内核, 运行 };
}

test("RC6-A 无工作目录，同步领取后只固定最后一步答复，重开只能复核停止和领取", async t => {
  const e = 模拟(t);
  e.代理.followup = m => {
    assert.deepEqual(e.操作, ["标记"]);
    e.开始(m);
    e.发("user/message", { role: "user", id: "context", source: { kind: "runtime-context", form: "snapshot" } });
    e.答([文字("步骤说明"), { type: "tool-call" }]);
    e.发("tool/result", { turn: 1, step: 1 });
    e.发("step/start", { turn: 1, step: 2 });
    e.发("user/message", { role: "user", id: "note", source: { kind: "agent-instructions", form: "instructions" } });
    e.发("assistant/attempt", { turn: 1, step: 2 });
    e.答([{ type: "reasoning", text: "隐藏" }, 文字("公开"), 文字("答复\n")], 2);
    e.结束();
  };
  const proof = await e.运行();
  assert.match(proof, /^[a-f0-9]{64}$/);
  assert.deepEqual(e.领取, [true]);
  assert.deepEqual(e.操作, ["标记", "刷新", "空闲", "刷新"]);
  assert.deepEqual(e.进度, { 已领取: true, 终态: "已完成", 答复: { text: "公开答复\n", truncated: false } });
  for (const p of readdirSync(e.路径)) {
    assert.doesNotMatch(readFileSync(join(e.路径, p), "utf8"), /私有任务指令|步骤说明|公开|隐藏|worktree|branch/);
  }
  assert.equal(e.创建().复核(e.范围), proof);
  assert.equal(e.创建().复核领取(e.范围), true);
  assert.equal(e.内核.复核({ ...e.范围, revision: 2 }), null);
  assert.equal(e.内核.复核({ ...e.范围, life: randomUUID() }), null);
  writeFileSync(join(e.路径, "claim.json"), "{}");
  assert.equal(e.内核.复核(e.范围), null);
  assert.equal(e.内核.复核领取(e.范围), false);
});

test("RC6-A 保留 64KiB UTF8 完整字符，标明截断且不丢换行", async t => {
  const e = 模拟(t);
  const 前段 = "\n" + "答".repeat(21844);
  e.代理.followup = m => { e.开始(m); e.答([文字(前段), 文字("😃后缀")]); e.结束(); };
  await e.运行();
  assert.deepEqual(e.进度.答复, { text: 前段, truncated: true });
  const b = 模拟(t);
  b.代理.followup = m => { b.开始(m); b.答([文字(前段 + "答")]); b.结束(); };
  await b.运行();
  assert.deepEqual(b.进度.答复, { text: 前段 + "答", truncated: false });
});

test("RC6-A 宿主提醒与压缩替换既不抢占领取也不替换公开答复", async t => {
  const e = 模拟(t);
  const 上下文 = (kind, form) => ({ id: randomUUID(), role: "user", source: { kind, form } });
  const 替换 = { op: "replace", startSeq: 1, endSeq: 4 };
  e.inbox.nextStep.push(上下文("working-directory"));
  e.代理.followup = m => {
    e.代理.status = "running";
    e.发("turn/start", { turn: 1 });
    e.发("user/message", 上下文("compact-checkpoint"), 替换);
    e.发("step/start", { turn: 1, step: 1 });
    e.发("user/message", e.inbox.nextStep.shift());
    e.发("user/message", 上下文("time-context", "snapshot"));
    e.发("user/message", m);
    for (const kind of ["runtime-context", "tmux-context", "latest-reminder", "todo-reminder"]) {
      e.发("user/message", 上下文(kind, "snapshot"));
    }
    e.发("user/message", 上下文("skill-catalog", "catalog"));
    e.发("user/message", 上下文("repeat-tool-reminder", "notice"));
    e.答([文字("应返回此文本")]);
    e.发("assistant/message", { turn: 1, step: 1, message: {
      role: "assistant", source: { kind: "model" }, content: [文字("模型摘要")],
    } }, 替换);
    e.发("user/message", m, 替换);
    e.结束();
  };
  await e.运行();
  assert.deepEqual(e.领取, [true]);
  assert.deepEqual(e.进度.答复, { text: "应返回此文本", truncated: false });
});

// 只重放宿主事件种类和顺序，无真实会话、指令或目录。
const 量身消息 = kind => ({ role: "user", id: randomUUID(), source: { kind }, content: [文字("模拟上下文")] });

test("派单02.1 压缩后量身模式补入目录与上下文，同一轮次只领取一次并等待最终答复", async t => {
  const e = 模拟(t);
  const 目录 = 量身消息("liangshen-tool-catalog");
  const 环境 = 量身消息("liangshen-working-context");
  e.代理.followup = m => {
    e.开始(m);
    e.答([文字("阶段说明")]);
    e.发("compaction/start", { turn: 1, compactionId: "c1" });
    e.发("user/message", { ...量身消息("compact-checkpoint"), source: {
      kind: "compact-checkpoint", compactionId: "c1",
    } }, { op: "replace", startSeq: 1, endSeq: 9 });
    e.发("compaction/end", { turn: 1, compactionId: "c1" });
    e.发("step/start", { turn: 1, step: 2 });
    for (const [kind, form] of [["agent-instructions", "instructions"], ["runtime-context", "snapshot"],
      ["skill-catalog", "catalog"]]) {
      e.发("user/message", { ...量身消息(kind), source: { kind, form } });
    }
    e.发("user/message", 目录);
    e.发("user/message", 环境);
    assert.equal(e.内核.复核(e.范围), null);
    e.答([文字("模型最后一步")], 2);
    e.结束();
  };
  const proof = await e.运行();
  assert.equal(e.创建().复核(e.范围), proof);
  assert.deepEqual(e.领取, [true]);
  assert.deepEqual(e.进度, { 已领取: true, 终态: "已完成", 答复: { text: "模型最后一步", truncated: false } });
});

test("派单02.1 只允许已确认的量身上下文形状，不把其他输入当成提醒", async t => {
  for (const kind of ["liangshen-tool-catalog", "liangshen-working-context"]) {
    for (const 修改 of [
      (x, m) => { x.id = m.id; }, x => { x.id = ""; }, x => { x.role = "assistant"; },
      x => { x.source.kind += "-other"; }, x => { x.source.form = "instructions"; },
      x => { x.content.push({ type: "tool-call" }); }, x => { x.content = []; },
      x => { x.content[0].text = ""; }, x => { x.extra = true; }, x => { x.content[0].other = true; },
      x => { x.source.kind = "compact-checkpoint"; },
    ]) {
      const e = 模拟(t);
      e.代理.followup = m => {
        e.开始(m);
        const 输入 = 量身消息(kind);
        修改(输入, m);
        e.发("user/message", 输入);
        e.答([文字("不可返回")]);
        e.结束();
      };
      await assert.rejects(e.运行());
      assert.equal(e.内核.复核(e.范围), null);
      assert.deepEqual(e.领取, [true]);
      assert.equal(e.进度.答复, undefined);
    }
  }
});

async function 遗留(t) {
  const e = 模拟(t);
  const live = e.代理.session, jobs = [], events = [];
  e.服务.jobs = { list(id) { assert.equal(id, live.id); return jobs; } };
  e.代理.followup = m => {
    e.开始(m);
    e.发("user/message", { id: "冲突", role: "user", source: { kind: "未知" } });
    e.结束();
    const add = (type, data, surfaceOp) => events.push({ type, data, seq: events.length, surfaceOp });
    const step = { turn: 1, step: 2 };
    const job = { owner: live.id, jobId: "作业", startedAt: 1 };
    const 子 = { rootCallId: "工具", subCallId: "子工具" };
    add("turn/start", { turn: 1 });
    add("agent/inbox/spliced", { inserted: [] });
    add("user/message", { ...m, content: [文字("【Waybill 外部派单 " + e.范围.executionId + "】私有任务")] }, "append");
    add("step/start", step);
    add("assistant/message", { ...step, message: { role: "assistant", content: [{ type: "tool-call", id: "工具" }] } }, "append");
    add("tool/call", { ...step, callId: "工具" });
    add("tool/ptc-dispatch-start", 子);
    add("job/registered", job);
    add("job/settled", { ...job, finishedAt: 2, status: "completed", producerReported: true });
    add("tool/ptc-dispatch", 子);
    add("tool/result", { ...step, message: { toolCallId: "工具" } }, "append");
    add("user/message", { role: "user", id: "checkpoint", source: { kind: "compact-checkpoint" } }, { op: "replace" });
    add("user/message", { role: "user", id: randomUUID(), source: { kind: "liangshen-tool-catalog" }, content: [文字("秘密目录")] }, "append");
    for (let i = 0; i < 66; i++) add("request/header", {});
    add("turn/end", { turn: 1, reason: { kind: "completed" } });
  };
  await assert.rejects(e.运行());
  e.操作.length = 0;
  Object.assign(live, { inheritedEventCount: 0, seq: events.length, isOwnSeq: n => n >= live.inheritedEventCount,
    async readEvents(a, b) {
      assert.ok(b - a <= 64 && b > a && a >= 0);
      return events.slice(a, b);
    },
  });
  const 核 = (p, 有效 = () => true) => e.创建().核对遗留(e.范围, 有效, p);
  return { ...e, live, jobs, events, 核 };
}

test("派单02 旧单多页只读核查，重验原件并等持久化，不伪造结单或答复", async t => {
  const e = await 遗留(t);
  const 文件 = () => readdirSync(e.路径).sort().map(f => [f, readFileSync(join(e.路径, f), "utf8")]);
  const 原 = 文件();
  assert.deepEqual(原.map(x => x[0]), ["claim.json", "intent.json"]);
  let 在位 = true;
  const p = await e.核(undefined, () => 在位);
  assert.deepEqual(e.操作, ["空闲"]);
  assert.equal(p.turn, 1);
  assert.equal(p.收妥(), true);
  在位 = false;
  assert.equal(p.收妥(), false);
  const q = await e.核(p);
  assert.deepEqual(e.操作, ["空闲", "空闲", "刷新"]);
  assert.equal(q.收妥(), true);
  assert.deepEqual(文件(), 原);
  assert.equal(e.内核.复核(e.范围), null);
  assert.doesNotMatch(JSON.stringify(q), /秘密目录|私有任务/);
});

for (const [名, 改] of Object.entries({
  人工插话: e => { e.events[30] = { ...e.events[2], seq: 30, data: { ...e.events[2].data, id: "另一条" } }; },
  再投: e => { e.events[1].data.inserted.push(e.events[2].data); },
  原件不符: e => { e.events[2].data.id = randomUUID(); },
  错单: e => { e.events[2].data.content = [文字("【Waybill 外部派单 " + randomUUID() + "】")]; },
  轮次不符: e => { e.events[0].data.turn++; },
  非正常结束: e => { e.events.at(-1).data.reason.kind = "aborted"; },
  序号不连续: e => { e.events[8].seq++; },
  继承历史: e => { e.live.inheritedEventCount = 1; },
  新轮: e => { e.events.push({ seq: e.live.seq++, type: "turn/start", data: { turn: 2 } }); },
  未知事件: e => { e.events[25].type = "unknown"; },
  工具缺结果: e => { e.events[10].type = "request/header"; },
  工具错步: e => { e.events[10].data.step++; },
  调用编号冲突: e => { e.events[4].data.message.content[0].id = "另一工具"; },
  子工具缺结果: e => { e.events[9].type = "request/header"; },
  作业未决: e => { e.events[8].data.status = "stopping"; },
  作业非本人: e => { e.events[8].data.owner = "other"; },
  作业异常终止: e => { e.events[8].data.producerReported = false; },
  作业仍运行: e => { e.jobs.push({ owner: e.live.id, status: "running" }); },
  缺作业服务: e => { delete e.服务.jobs; },
  已有停止文件: e => { writeFileSync(join(e.路径, "stop.json"), "{}"); },
  收件箱非空: e => { e.inbox.nextTurn.push({}); },
  正在公布事件: e => { e.live.currentBatchPublication = {}; },
  代理运行: e => { e.代理.status = "running"; },
  同名不同会话: e => { e.live.header.createdAt++; },
  读期间换服务: e => { e.live.readEvents = async (a, b) => { e.服务.jobs = { ...e.服务.jobs }; return e.events.slice(a, b); }; },
})) test("派单02 旧单拒绝" + 名, async t => {
  const e = await 遗留(t);
  改(e);
  await assert.rejects(e.核());
  assert.ok(!e.操作.includes("刷新"));
});

async function 压缩旧轮(t) {
  const e = await 遗留(t);
  const 消息 = { role: "tool", id: randomUUID(), toolCallId: "历史工具", source: { kind: "tool", callId: "历史工具" } };
  const 原 = { type: "tool/result", surfaceOp: "append", data: { turn: 0, step: 3, message: 消息 } };
  const 裁 = { type: "compaction/prune", data: { shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0] } };
  const 替 = { type: "tool/result", sourceEventSeqs: [0], surfaceOp: { op: "replace", startSeq: 0, endSeq: 0 }, data: structuredClone(原.data) };
  const 补 = n => Array.from({ length: n }, () => ({ type: "request/header", data: {} }));
  // 原件在更早的页，裁剪和替换恰好被倒序分页隔开。
  e.events.unshift(原, ...补(64));
  e.events.splice(-63, 0, 裁, 替);
  function 重排() {
    e.events.forEach((x, i) => { x.seq = i; });
    e.live.seq = e.events.length;
  }
  重排();
  assert.equal(替.seq, e.live.seq - 64);
  return { ...e, 原, 裁, 替, 补, 重排 };
}

test("派单02.2 跨轮裁剪分页核对原件，确认重新读取且不把旧工具当作本轮结果", async t => {
  const e = await 压缩旧轮(t);
  const p = await e.核();
  assert.equal(p.turn, 1);
  assert.equal(p.起点, 65);
  assert.deepEqual(e.操作, ["空闲"]);
  e.原.data.step++;
  await assert.rejects(e.核(p), { reason: "review_prune" });
  assert.ok(!e.操作.includes("刷新"));
  e.原.data.step--;
  assert.equal((await e.核(await e.核())).收妥(), true);
  assert.deepEqual(readdirSync(e.路径).sort(), ["claim.json", "intent.json"]);
});

for (const [名, 改] of Object.entries({
  非替换: e => { e.替.surfaceOp = "append"; },
  非裁剪: e => { e.裁.type = "request/header"; },
  裁剪范围错位: e => { e.裁.data.shadowedRange.end++; },
  裁剪多条: e => { e.裁.data.shadowedSeqs.push(1); },
  替换多条: e => { e.替.surfaceOp.endSeq++; },
  替换缺来源: e => { delete e.替.sourceEventSeqs; },
  替换多来源: e => { e.替.sourceEventSeqs.push(1); },
  来源指向别处: e => { e.替.sourceEventSeqs[0]++; },
  非相邻裁剪: e => { e.events.splice(e.替.seq, 0, ...e.补(1)); },
  非工具原件: e => { e.原.type = "user/message"; },
  替换叠加: e => { e.原.surfaceOp = { op: "replace" }; },
  不同消息: e => { e.替.data.message.id = randomUUID(); },
  调用不符: e => { e.原.data.message.toolCallId = e.原.data.message.source.callId = "其他工具"; },
  来源不符: e => { e.替.data.message.source.kind = "model"; },
  未来轮次: e => { e.替.data.turn = 2; },
  继承原件: e => { e.live.inheritedEventCount = 1; },
  超出回读窗口: e => { e.events.splice(1, 0, ...e.补(4096)); },
  原件属于本轮: e => {
    e.替.surfaceOp.startSeq = e.替.surfaceOp.endSeq = e.替.sourceEventSeqs[0] = e.裁.data.shadowedSeqs[0] =
      e.裁.data.shadowedRange.start = e.裁.data.shadowedRange.end = 76;
  },
  重复引用: e => { e.events.splice(e.替.seq + 1, 0, structuredClone(e.裁), structuredClone(e.替)); },
  本轮工具缺结果: e => { e.events[75].type = "request/header"; },
})) test("派单02.2 跨轮裁剪拒绝" + 名, async t => {
  const e = await 压缩旧轮(t);
  改(e);
  e.重排();
  await assert.rejects(e.核());
  assert.ok(!e.操作.includes("刷新"));
});

test("派单02 确认前换实例、确认时失权、落盘不明或新事件均不给放行", async t => {
  const e = await 遗留(t);
  const p = await e.核();
  const 旧 = e.服务.jobs;
  e.服务.jobs = { ...旧 };
  await assert.rejects(e.核(p));
  e.服务.jobs = 旧;
  e.服务.sessions.flush = async () => false;
  await assert.rejects(e.核(p));
  let 仍有效 = true;
  e.服务.sessions.flush = async () => { 仍有效 = false; return true; };
  await assert.rejects(e.核(p, () => 仍有效));
  e.服务.sessions.flush = async () => { e.live.seq++; return true; };
  await assert.rejects(e.核(p));
  assert.equal(p.仍相同(), false);
});

test("RC6-A 仅接受已定位步骤且来源为模型的 append 助手输出", async t => {
  const 模型 = { kind: "model" };
  for (const [step, 标记, source] of [[1, null, 模型], [1, { op: "replace", startSeq: 1, endSeq: 3 }, 模型],
    [undefined, "append", 模型], [1, "append", undefined], [1, "append", { kind: "tool" }]]) {
    const e = 模拟(t);
    e.代理.followup = m => {
      e.开始(m);
      e.发("assistant/message", { turn: 1, step, message: { role: "assistant", source, content: [文字("不公开")] } }, 标记);
      e.结束();
    };
    await e.运行();
    assert.deepEqual(e.进度, { 已领取: true, 终态: "已完成" });
  }
});

test("RC6-A 不把用户主动调用技能、未知注入或缺少 append 标记的输入当成宿主提醒", async t => {
  for (const [kind, form] of [["skill-invocation", "instructions"], ["unknown", "snapshot"], ["time-context", "unknown"], ["无标记"]]) {
    const e = 模拟(t);
    e.代理.followup = m => {
      e.开始(m);
      e.发("user/message", { id: randomUUID(), role: "user", source: { kind, form } },
        kind === "无标记" ? null : "append");
      e.答([文字("不转交")]);
      e.结束();
    };
    await assert.rejects(e.运行());
    assert.equal(e.内核.复核(e.范围), null);
    assert.equal(e.进度.答复, undefined);
  }
});

for (const [原因, 终态] of [["completed", "已完成"], ["aborted", "已中断"], ["max-tokens", "失败"], ["error", "失败"]]) {
  test("RC6-A 可靠终态不依赖答复，不回退到前一步或返回半截正文 " + 原因, async t => {
    const e = 模拟(t);
    e.代理.followup = m => {
      e.开始(m);
      e.答([文字("中间说明")]);
      e.发("step/start", { turn: 1, step: 2 });
      e.答([文字("末步说明"), { type: "tool-call" }], 2);
      if (原因 !== "completed") e.答([文字("半截正文")], 2, { interrupted: 原因 === "aborted" });
      e.结束(原因);
    };
    assert.equal(await e.运行(), e.内核.复核(e.范围));
    assert.deepEqual(e.进度, { 已领取: true, 终态 });
  });
}

for (const 故障 of ["标记失败", "混入", "同号改写", "轮次冲突", "投递异常", "刷新失败", "换代理", "收尾失锁", "宿主关闭", "领取失败"]) {
  test("RC6-A 未能独立核实不能放行或返回答复 " + 故障, async t => {
    const e = 模拟(t);
    let 次数 = 0;
    if (故障 === "标记失败") e.条件.标记 = false;
    if (故障 === "刷新失败") e.服务.sessions.flush = async () => false;
    e.代理.followup = m => {
      次数++;
      if (故障 === "领取失败") writeFileSync(join(e.路径, "claim.json"), "{}");
      e.开始(故障 === "同号改写" ? { ...m, content: [文字("人工改写")] } : m);
      if (故障 === "混入") e.发("user/message", { id: "人工插话", role: "user", source: { kind: "user" } });
      if (故障 === "轮次冲突") e.发("turn/start", { turn: 2 });
      e.答([文字("不返回")]);
      e.结束();
      if (故障 === "投递异常") throw new Error("投递结果不明");
      if (故障 === "换代理") e.服务.agents.get = () => ({ ...e.代理 });
      if (故障 === "收尾失锁") e.条件.持锁 = false;
      if (故障 === "宿主关闭") e.关闭.abort();
    };
    await assert.rejects(e.运行());
    assert.equal(次数, 故障 === "标记失败" ? 0 : 1);
    assert.equal(e.进度.答复, undefined);
    assert.equal(e.内核.复核(e.范围), null);
    if (故障 === "领取失败") assert.deepEqual(e.领取, [false]);
  });
}

test("RC6-A 撤权后只核实原任务收尾，不向已撤权方交出迟到正文", async t => {
  const e = 模拟(t);
  e.代理.followup = m => {
    e.开始(m);
    e.条件.有效 = false;
    e.答([文字("迟到正文")]);
    e.结束();
  };
  assert.equal(await e.运行(), e.内核.复核(e.范围));
  assert.deepEqual(e.进度, { 已领取: true, 终态: "已完成" });
});

for (const 情形 of ["未领取", "领取同时到期", "已领取后卸载", "收尾失联", "人工中断", "失权后结束"]) {
  test("派单03 不限时仍核实投递与收尾：" + 情形, async t => {
    const e = 模拟(t, null);
    const 取消 = e.代理.cancel = t.mock.fn();
    let 现在 = 0, 原件;
    t.mock.method(performance, "now", () => 现在);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 走 = async () => new Promise(r => setImmediate(r));
    e.代理.followup = m => {
      原件 = m;
      if (情形 === "未领取" || 情形 === "领取同时到期") e.inbox.nextTurn.push(m);
      else e.开始(m);
    };
    const 执行 = e.运行();
    await 走();
    if (情形 === "未领取") {
      现在 = 30000;
      t.mock.timers.tick(现在);
      await 执行;
      assert.equal(e.进度.终态, "未开始");
      assert.equal(e.inbox.nextTurn.length, 0);
    } else if (情形 === "领取同时到期") {
      现在 = 30000;
      e.inbox.nextTurn.length = 0;
      e.开始(原件);
      t.mock.timers.tick(现在);
      await assert.rejects(执行);
      assert.equal(e.进度.已领取, true);
    } else {
      现在 = 7200000;
      t.mock.timers.tick(现在);
      await 走();
      assert.equal(e.进度.终态, undefined);
      if (情形 === "已领取后卸载") {
        e.关闭.abort();
        await assert.rejects(执行);
      } else if (情形 === "收尾失联") {
        e.代理.whenIdle = () => new Promise(() => {});
        e.结束();
        await 走();
        现在 += 30000;
        t.mock.timers.tick(30000);
        await assert.rejects(执行);
      } else if (情形 === "人工中断") {
        e.结束("aborted", { kind: "user" });
        await 执行;
        assert.equal(e.进度.终态, "已中断");
      } else {
        e.条件.有效 = false;
        e.答([文字("不可回传")]);
        e.结束();
        await 执行;
        assert.equal(e.进度.答复, undefined);
      }
    }
    assert.equal(取消.mock.callCount(), 0);
  });
}

test("RC6-A 已领取到期只取消本轮，等待中断、空闲和持久化", async t => {
  const e = 模拟(t, 400);
  e.代理.followup = m => { e.开始(m); e.答([文字("中间说明")]); };
  e.代理.cancel = (原因, 选项) => {
    assert.equal(原因.kind, "hook");
    assert.deepEqual(选项, { keepInbox: true });
    e.操作.push("停止");
    e.结束("aborted", 原因);
  };
  assert.equal(await e.运行(), e.内核.复核(e.范围));
  assert.deepEqual(e.操作, ["标记", "刷新", "停止", "空闲", "刷新"]);
  assert.deepEqual(e.进度, { 已领取: true, 终态: "超时" });
});

test("RC6-A 到期未领取只摘原件，保留后来的人工消息", async t => {
  const e = 模拟(t, 400);
  e.代理.followup = m => { e.inbox.nextTurn.push(m, { id: "人工后续" }); };
  assert.equal(await e.运行(), e.内核.复核(e.范围));
  assert.equal(e.内核.复核领取(e.范围), false);
  assert.deepEqual(e.inbox.nextTurn, [{ id: "人工后续" }]);
  assert.deepEqual(e.进度, { 终态: "未开始" });
});

test("RC6-A 到期不能摘除已改写的同 ID 消息", async t => {
  const e = 模拟(t, 400);
  e.代理.followup = m => { e.inbox.nextTurn.push({ ...m, content: [文字("已改写")] }); };
  await assert.rejects(e.运行());
  assert.equal(e.inbox.nextTurn.length, 1);
  assert.equal(e.内核.复核(e.范围), null);
});

test("RC6-A 其他来源的中断不冒充超时操作的确认", async t => {
  const e = 模拟(t, 400);
  e.代理.followup = m => e.开始(m);
  e.代理.cancel = () => {
    e.操作.push("取消");
    e.结束("aborted", { kind: "user" });
  };
  await assert.rejects(e.运行());
  assert.equal(e.内核.复核(e.范围), null);
  assert.deepEqual(e.操作, ["标记", "刷新", "取消"]);
});

for (const 已领取 of [false, true]) {
  test("派单03 公开绑定已失效时不得按时取消或摘除，已领取=" + 已领取, async t => {
    const e = 模拟(t, 400);
    e.进度.可按时收尾 = () => false;
    e.代理.followup = m => { if (已领取) e.开始(m); else e.inbox.nextTurn.push(m); };
    e.代理.cancel = () => { e.操作.push("取消"); };
    await assert.rejects(e.运行());
    assert.equal(e.内核.复核(e.范围), null);
    assert.equal(e.inbox.nextTurn.length, 已领取 ? 0 : 1);
    assert.deepEqual(e.操作, ["标记", "刷新"]);
  });
}

test("RC6-A 到期遇到已撤权的任务不取消对话，保留待核查", async t => {
  const e = 模拟(t, 400);
  e.代理.followup = m => { e.开始(m); e.条件.有效 = false; };
  e.代理.cancel = () => { e.操作.push("取消"); };
  await assert.rejects(e.运行());
  assert.equal(e.内核.复核(e.范围), null);
  assert.deepEqual(e.操作, ["标记", "刷新"]);
});

test("RC6-A 空闲对话已有人工待办或代理仍在忙时，投递标记前停止", async t => {
  for (const 忙 of [true, false]) {
    const e = 模拟(t);
    if (忙) e.代理.status = "running";
    else e.inbox.nextStep.push({ id: "人工待办" });
    await assert.rejects(e.运行());
    assert.deepEqual(e.操作, []);
    assert.deepEqual(e.领取, []);
    assert.equal(e.内核.复核(e.范围), null);
  }
});

test("派单08.1 对话执行只在标记后报告尝试并在刷新成功后报告已投递", async t => {
  const e = 模拟(t);
  e.进度.记尝试 = () => e.操作.push("尝试");
  e.进度.记已投递 = () => e.操作.push("已投递");
  const proof = await e.运行();
  assert.match(proof, /^[a-f0-9]{64}$/);
  assert.deepEqual(e.操作, ["标记", "尝试", "刷新", "已投递", "空闲", "刷新"]);
});

test("派单08.1 投递前失败不报告尝试且刷新失败不报告已投递", async t => {
  const e = 模拟(t);
  e.条件.标记 = false;
  let 尝试 = 0, 已投递 = 0;
  e.进度.记尝试 = () => 尝试++;
  e.进度.记已投递 = () => 已投递++;
  await assert.rejects(e.运行());
  assert.equal(尝试, 0);
  assert.equal(已投递, 0);
  const f = 模拟(t);
  let 尝试2 = 0, 已投递2 = 0;
  f.进度.记尝试 = () => 尝试2++;
  f.进度.记已投递 = () => 已投递2++;
  f.服务.sessions.flush = async () => false;
  await assert.rejects(f.运行());
  assert.equal(尝试2, 1);
  assert.equal(已投递2, 0);
});

test("派单08.1 事件报告回调异常完全隔离", async t => {
  const e = 模拟(t);
  e.进度.记尝试 = () => { throw new Error("诊断失败"); };
  e.进度.记已投递 = () => { throw new Error("诊断失败"); };
  assert.match(await e.运行(), /^[a-f0-9]{64}$/);
});

test("派单08.1 claim.json 冲突时隔离调用记领取失败并仍记录领取(false)", async t => {
  const e = 模拟(t);
  let 失败 = 0;
  const 调用 = [];
  e.进度.记领取 = () => 调用.push("领取");
  e.进度.记领取失败 = () => {
    失败++;
    调用.push("失败回调");
    throw new Error("回调失败");
  };
  e.代理.followup = m => {
    writeFileSync(join(e.路径, "claim.json"), "{}");
    e.开始(m);
  };
  await assert.rejects(e.运行());
  assert.equal(失败, 1);
  assert.deepEqual(调用, ["失败回调"]);
  assert.deepEqual(e.领取, [false]);
});

test("派单08.1 非本单 user/message 不触发记领取失败", async t => {
  const e = 模拟(t);
  let 失败 = 0;
  e.进度.记领取失败 = () => 失败++;
  e.代理.followup = () => {
    writeFileSync(join(e.路径, "claim.json"), "{}");
    e.发("turn/start", { turn: 1 });
    e.发("step/start", { turn: 1, step: 1 });
    e.发("user/message", { role: "user", id: "context", source: { kind: "runtime-context", form: "snapshot" } });
    throw new Error("停止后续");
  };
  await assert.rejects(e.运行());
  assert.equal(失败, 0);
  assert.deepEqual(e.领取, []);
});

test("派单09.1 人工核查接受明确用户中断并保持只读", async t => {
  const e = await 遗留(t);
  e.events.at(-1).data.reason = { kind: "aborted", reason: { kind: "user" } };
  const 文件 = () => readdirSync(e.路径).sort().map(f => [f, readFileSync(join(e.路径, f), "utf8")]);
  const 原 = 文件();
  const p = await e.核();
  assert.equal(p.userAborted, true);
  assert.equal(p.turn, 1);
  assert.equal(p.收妥(), true);
  const q = await e.核(p);
  assert.equal(q.userAborted, true);
  assert.equal(q.收妥(), true);
  assert.deepEqual(文件(), 原);
  assert.equal(e.内核.复核(e.范围), null);
  const 正常 = await 遗留(t);
  const 正常页 = await 正常.核();
  assert.equal("userAborted" in 正常页, false);
});

test("派单09.1 人工核查拒绝来源未知或非用户的中断", async t => {
  for (const reason of [
    { kind: "aborted" },
    { kind: "aborted", reason: {} },
    { kind: "aborted", reason: { kind: "hook" } },
    { kind: "aborted", reason: { kind: "unknown" } },
    { kind: "aborted", reason: "user" },
    { kind: "aborted", reason: null },
    { kind: "error" },
    { kind: "max-tokens" },
  ]) {
    const e = await 遗留(t);
    e.events.at(-1).data.reason = reason;
    await assert.rejects(e.核(), { reason: "review_turn" });
  }
});

test("派单09.1 预览与确认间结束类型双向变化必拒绝", async t => {
  const e1 = await 遗留(t);
  const p1 = await e1.核();
  assert.equal("userAborted" in p1, false);
  e1.events.at(-1).data.reason = { kind: "aborted", reason: { kind: "user" } };
  await assert.rejects(e1.核(p1), { reason: "review_changed" });

  const e2 = await 遗留(t);
  e2.events.at(-1).data.reason = { kind: "aborted", reason: { kind: "user" } };
  const p2 = await e2.核();
  assert.equal(p2.userAborted, true);
  e2.events.at(-1).data.reason = { kind: "completed" };
  await assert.rejects(e2.核(p2), { reason: "review_changed" });
});

test("派单09.1 用户中断仍核对作业工具闭合与后续消息", async t => {
  for (const 名 of ["作业进行", "工具缺结果", "子工具缺结果", "后续消息"]) {
    const e = await 遗留(t);
    e.events.at(-1).data.reason = { kind: "aborted", reason: { kind: "user" } };
    if (名 === "作业进行") e.jobs.push({ owner: e.live.id, status: "running" });
    else if (名 === "工具缺结果") e.events[10].type = "request/header";
    else if (名 === "子工具缺结果") e.events[9].type = "request/header";
    else e.events.push({ seq: e.live.seq++, type: "user/message",
      data: { role: "user", id: "后续", source: { kind: "user" } }, surfaceOp: "append" });
    await assert.rejects(e.核());
  }
});

test("派单09.1 用户中断确认刷盘失败拒绝", async t => {
  const e = await 遗留(t);
  e.events.at(-1).data.reason = { kind: "aborted", reason: { kind: "user" } };
  const p = await e.核();
  assert.equal(p.userAborted, true);
  e.服务.sessions.flush = async () => false;
  await assert.rejects(e.核(p), { reason: "review_flush" });
});

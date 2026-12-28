// 仅供解包联调。测试程序将真实 wait 的短结果交给本地接收替身。
// 无常驻监听、外部回调或桌面唤醒。接收进程只接触临时收件库，不持有客户端身份。
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const 文件 = "rc6-inbox.sqlite";
const 终态 = new Set(["completed", "failed", "interrupted", "timeout", "expired_unclaimed"]);
function 字段(x, 名) {
  return x && typeof x === "object" && !Array.isArray(x) && Object.keys(x).sort().join(",") === 名;
}
function 短结果(x, taskId) {
  return 字段(x, "state,taskId") && x.taskId === taskId && 终态.has(x.state);
}

function 收件(e) {
  if (!字段(e, "id,source,state,taskId") || !终态.has(e.state)) return null;
  const db = new DatabaseSync(文件);
  try {
    // 来源、编号、任务和目标均已预登记。消息自身不能提供目标，也不能覆盖先到的定案。
    db.prepare(`INSERT INTO inbox(source, id, task, state, target)
      SELECT source, id, task, ?, target FROM subscriptions WHERE source=? AND id=? AND task=?
      ON CONFLICT(source, id) DO NOTHING`).run(e.state, e.source, e.id, e.taskId);
    const 行 = db.prepare("SELECT state, task FROM inbox WHERE source=? AND id=?").get(e.source, e.id);
    if (!行 || 行.task !== e.taskId || 行.state !== e.state) return null;
    return { source: e.source, id: e.id };
  } finally { db.close(); }
}

if (process.send && process.argv[2] === "--rc6-test-receiver") {
  process.once("message", e => {
    if (process.argv[3] === "before") return process.disconnect();
    const ack = 收件(e);
    if (process.argv[3] === "after") process.disconnect();
    else process.send({ ack }, () => process.disconnect());
  });
}

export function 模拟接收端(t, 根) {
  const source = "urn:waybill:test:" + randomUUID(), 路径 = join(根, 文件);
  const 客户们 = new WeakMap();
  const db = new DatabaseSync(路径);
  try {
    db.exec(`CREATE TABLE subscriptions(source TEXT, id TEXT, task TEXT, target TEXT,
               PRIMARY KEY(source,id), UNIQUE(target,task));
             CREATE TABLE inbox(source TEXT, id TEXT, task TEXT, state TEXT, target TEXT,
               PRIMARY KEY(source,id), UNIQUE(target,task));`);
  } finally { db.close(); }

  // 每次都是新接收进程。即使前一进程在持久化后丢了回执，也能凭原事件号补投。
  async function 发送(e, 模式 = "ack") {
    assert.ok(["before", "after", "ack"].includes(模式));
    const p = fork(new URL(import.meta.url), ["--rc6-test-receiver", 模式], {
      cwd: 根, execArgv: [], windowsHide: true, signal: t.signal, timeout: 10000,
      env: { SystemRoot: process.env.SystemRoot }, stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const 收到 = [];
    p.on("message", msg => 收到.push(msg.ack));
    const 关闭 = once(p, "close");
    p.send(e);
    assert.deepEqual(await 关闭, [0, null]);
    assert.equal(收到.length, 模式 === "ack" ? 1 : 0);
    return 收到[0];
  }
  function 列表() {
    const db = new DatabaseSync(路径, { readOnly: true });
    try {
      return db.prepare("SELECT target, task AS taskId, state FROM inbox ORDER BY rowid").all().map(r => ({ ...r }));
    } finally { db.close(); }
  }
  function 登记(任务, 调用) {
    // 一份原申请在本测试进程中对应一个不透明目标。登记重试不产生新事件号。
    const { taskId, requestId } = 任务;
    if (!客户们.has(调用)) 客户们.set(调用, new Map());
    const 目标们 = 客户们.get(调用);
    if (!目标们.has(requestId)) 目标们.set(requestId, randomUUID());
    const target = 目标们.get(requestId);
    const db = new DatabaseSync(路径);
    let id;
    try {
      db.prepare("INSERT INTO subscriptions VALUES(?,?,?,?) ON CONFLICT(target,task) DO NOTHING")
        .run(source, randomUUID(), taskId, target);
      id = db.prepare("SELECT id FROM subscriptions WHERE source=? AND task=? AND target=?").get(source, taskId, target).id;
    } finally { db.close(); }
    async function 投递(op, 结果, 模式) {
      if (!["wait", "task"].includes(op) || !短结果(结果, taskId)) return false;
      // 只由原客户端按原申请复核。连接失效、任务变更或失权时不补发旧回执。
      const 最新 = await 调用({ requestId, taskId, op: "task" });
      if (!短结果(最新, taskId) || 最新.state !== 结果.state) return false;
      const ack = await 发送({ source, id, taskId, state: 最新.state }, 模式);
      if (!ack) return false;
      assert.deepEqual(ack, { source, id });
      return true;
    }
    return { 投递, target, id };
  }
  async function 核实拒收({ id }, taskId) {
    const 原件 = { source, id, taskId, state: "completed" };
    const 原 = 列表();
    for (const 异常 of [{ id: randomUUID() }, { source: "unknown" }, { taskId: randomUUID() },
      { text: "不应传递" }, { state: "failed" }, { state: "wait_elapsed" }]) {
      assert.equal(await 发送({ ...原件, ...异常 }), null);
    }
    assert.deepEqual(列表(), 原);
  }
  return { 登记, 列表, 核实拒收 };
}

// 仅用短回执、原有隔离接收进程和模拟宿主。这里不连接桌面或启动模型。
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { 模拟接收端 } from "./RC6终态接收.mjs";

// 模拟受信适配器重新启动。只处理已落库的原订阅，消息不得指定外部对话或正文。
async function 处理一条(库, 宿主) {
  const db = new DatabaseSync(库);
  try {
    const 项 = db.prepare(`SELECT i.target, i.task, i.state, i.id, a.phase
      FROM inbox i JOIN subscriptions s USING (source,id,task,target)
      LEFT JOIN attempts a ON a.event=i.id
      WHERE i.target=? AND (a.phase IS NULL OR a.phase='checking')
      ORDER BY i.rowid LIMIT 1`).get(宿主.target);
    if (!项) return "无通知";
    const 停止 = () => {
      const r = db.prepare("INSERT OR IGNORE INTO attempts VALUES(?, '已停止')").run(项.id);
      return r.changes ? "已停止" : "已有人处理";
    };
    if (项.phase === "checking") {
      // 曾尝试过的事件只能核实原轮次，不因重启或启动回执丢失而重复请求。
      const 轮 = 宿主.观察(项.id);
      if (!轮 || 轮.target !== 项.target || 轮.event !== 项.id) return "待核查";
      db.prepare("UPDATE attempts SET phase='已观察到启动' WHERE event=? AND phase='checking'").run(项.id);
      return "已观察到启动";
    }
    if (!宿主.在线 || 宿主.忙) return "等待";
    if (!宿主.环境一致 || !await 宿主.仍有效(项.task, 项.state)) return 停止();
    if (!宿主.环境一致 || 项.target !== 宿主.target) return 停止();
    if (!宿主.在线 || 宿主.忙) return "等待";
    // 核准和启动之间不能覆盖另一个进程抢先写入的尝试或撤销结论。
    const 认领 = db.prepare("INSERT OR IGNORE INTO attempts VALUES(?, 'checking')").run(项.id);
    if (!认领.changes) return "已有人处理";
    try {
      宿主.请求({ event: 项.id, taskId: 项.task, state: 项.state });
    } catch {
      return "待核查";
    }
    // 即使请求已返回成功，也必须等可查的原轮次证据。
    return "已请求";
  } finally {
    db.close();
  }
}

function 场景(t) {
  const 根 = mkdtempSync(join(tmpdir(), "wb-notice-"));
  t.after(() => rmSync(根, { recursive: true, force: true }));
  const 接收 = 模拟接收端(t, 根);
  const 库 = join(根, "rc6-inbox.sqlite");
  const db = new DatabaseSync(库);
  try { db.exec("CREATE TABLE attempts(event TEXT PRIMARY KEY, phase TEXT NOT NULL) STRICT"); }
  finally { db.close(); }
  const requestId = randomUUID(), 轮次 = new Map(), 请求 = [], 状态 = new Map();
  async function 调用(x) {
    assert.deepEqual(x, { taskId: x.taskId, requestId, op: "task" });
    return 状态.get(x.taskId) || { state: "unavailable" };
  }
  const 宿主 = {
    在线: true, 忙: false, 环境一致: true,
    async 仍有效(taskId, state) { return (await 调用({ requestId, taskId, op: "task" })).state === state; },
    观察: id => 轮次.get(id),
    请求: 消息 => 请求.push(消息),
  };
  function 新单() {
    const taskId = randomUUID();
    const 完成 = { taskId, state: "completed" };
    状态.set(taskId, 完成);
    const 订阅 = 接收.登记({ taskId, requestId }, 调用);
    宿主.target ??= 订阅.target;
    assert.equal(宿主.target, 订阅.target);
    return { taskId, 订阅, 完成, 送: 模式 => 订阅.投递("wait", 完成, 模式) };
  }
  return { 新单, 宿主, 状态, 轮次, 请求, 接收, 处理: () => 处理一条(库, 宿主), 库 };
}

test("通知01 断线重投仅接收一次，桌面离线与原对话忙时不启动，不向错误目标交接", async t => {
  const { 新单, 宿主, 请求, 接收, 处理, 库 } = 场景(t);
  const 单 = 新单();
  assert.equal(await 单.送("before"), false);
  assert.equal(await 处理(), "无通知");
  assert.equal(await 单.送("after"), false);
  assert.equal(await 单.送(), true);
  assert.equal(接收.列表().length, 1);
  assert.equal(await 处理一条(库, { ...宿主, target: randomUUID() }), "无通知");
  宿主.在线 = false;
  assert.equal(await 处理(), "等待");
  宿主.在线 = true;
  宿主.忙 = true;
  assert.equal(await 处理(), "等待");
  assert.deepEqual(请求, []);
  宿主.忙 = false;
  assert.equal(await 处理(), "已请求");
  assert.deepEqual(请求, [{ event: 单.订阅.id, ...单.完成 }]);
  assert.equal(await 处理(), "待核查");
  assert.equal(请求.length, 1);
});

test("通知01 启动响应丢失后仅观察同一轮次，后续任务不能抢先启动", async t => {
  const { 新单, 宿主, 请求, 处理, 轮次 } = 场景(t);
  const a = 新单(), b = 新单();
  await a.送();
  await b.送();
  const 请求启动 = 宿主.请求;
  宿主.请求 = x => { 请求启动(x); throw new Error("回执丢失"); };
  assert.equal(await 处理(), "待核查");
  宿主.请求 = 请求启动;
  轮次.set(a.订阅.id, { target: randomUUID(), event: a.订阅.id });
  assert.equal(await 处理(), "待核查");
  轮次.set(a.订阅.id, { target: 宿主.target, event: b.订阅.id });
  assert.equal(await 处理(), "待核查");
  assert.equal(请求.length, 1);
  轮次.set(a.订阅.id, { target: 宿主.target, event: a.订阅.id });
  assert.equal(await 处理(), "已观察到启动");
  assert.equal(await 处理(), "已请求");
  assert.deepEqual(请求.map(x => x.taskId), [a.taskId, b.taskId]);
});

test("通知01 已送达后撤权、状态冲突、环境变化，旧事件不自动恢复", async t => {
  for (const 类型 of ["撤权", "冲突", "环境"]) {
    const { 新单, 宿主, 请求, 处理, 状态 } = 场景(t);
    const 单 = 新单();
    assert.equal(await 单.送(), true);
    if (类型 === "撤权") 状态.delete(单.taskId);
    if (类型 === "冲突") 状态.set(单.taskId, { taskId: 单.taskId, state: "failed" });
    if (类型 === "环境") 宿主.环境一致 = false;
    assert.equal(await 处理(), "已停止");
    宿主.环境一致 = true;
    状态.set(单.taskId, 单.完成);
    assert.equal(await 单.送(), true);
    assert.equal(await 处理(), "无通知");
    assert.deepEqual(请求, []);
  }
});

test("通知01 迟到的否决不能覆盖已发出的启动请求", async t => {
  const { 新单, 宿主, 请求, 处理, 库 } = 场景(t);
  await 新单().送();
  await 新单().送();
  const 门 = Promise.withResolvers();
  const 迟到 = 处理一条(库, { ...宿主, 仍有效: () => 门.promise });
  assert.equal(await 处理(), "已请求");
  门.resolve(false);
  assert.equal(await 迟到, "已有人处理");
  assert.equal(await 处理(), "待核查");
  assert.equal(请求.length, 1);
});

test("通知01 竞争重启只请求一次，复核期间转忙则延后", async t => {
  const { 新单, 宿主, 请求, 处理 } = 场景(t);
  await 新单().送();
  const 恢复 = 宿主.仍有效;
  宿主.仍有效 = async () => { 宿主.忙 = true; return true; };
  assert.equal(await 处理(), "等待");
  宿主.仍有效 = 恢复;
  宿主.忙 = false;
  const 状态 = await Promise.all([处理(), 处理()]);
  assert.deepEqual(状态.sort(), ["已请求", "已有人处理"].sort());
  assert.equal(请求.length, 1);
});

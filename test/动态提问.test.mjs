import test from "node:test";
import assert from "node:assert/strict";
import { 建环境, 建仓库, 写请求, 读状态, 扫, 睡, 造工具服务 } from "./helpers.mjs";

function 调用(服务, 会话标识, 工具名, 额外) {
  return 服务.检查调用(Object.assign(
    { name: 工具名, agent: { session: { header: { id: 会话标识 } } } }, 额外 ?? {}));
}

test("Q1 绑定会话的 ask_user_question 被拒；其它会话/其它工具放行", async () => {
  const 环境 = 建环境({ worktree: 建仓库().目录, sessionId: "s-绑定" });
  const 服 = 环境.工具服务;
  const 拒 = 调用(服, "s-绑定", "ask_user_question");
  assert.ok(拒);
  assert.match(String(拒), /待确认事项|禁止/);
  assert.equal(调用(服, "别的会话", "ask_user_question"), undefined);   // 未绑定会话放行
  assert.equal(调用(服, "s-绑定", "bash"), undefined);                  // 其它工具放行
  assert.equal(调用(服, "s-绑定", "approval"), undefined);              // 权限审批不受影响
});

test("Q2 legacy 与 timed 两种提问形态都被拦（同一个工具名）", async () => {
  const 环境 = 建环境({ worktree: 建仓库().目录, sessionId: "s-q2" });
  const 服 = 环境.工具服务;
  // legacy：单个 question
  assert.ok(服.检查调用({ name: "ask_user_question", agent: { session: { header: { id: "s-q2" } } },
    input: { question: "选哪个？" } }));
  // timed：questions 数组 + 超时
  assert.ok(服.检查调用({ name: "ask_user_question", agent: { session: { header: { id: "s-q2" } } },
    input: { questions: [{ id: "q1", options: [{ label: "A" }, { label: "B" }] }] }, timeoutMs: 60000 }));
});

test("Q3 disableDynamicQuestions=false → 不注册拦截，恢复原行为", async () => {
  const 环境 = 建环境({ worktree: 建仓库().目录, sessionId: "s-q3", disableDynamicQuestions: false });
  assert.equal(环境.工具服务.守卫们.length, 0);
  assert.equal(调用(环境.工具服务, "s-q3", "ask_user_question"), undefined);
});

test("Q4 停机 / 卸载后自身限制解除", async () => {
  const 环境 = 建环境({ worktree: 建仓库().目录, sessionId: "s-q4" });
  assert.ok(调用(环境.工具服务, "s-q4", "ask_user_question"));
  环境.控制.停机();
  assert.equal(调用(环境.工具服务, "s-q4", "ask_user_question"), undefined);

  const 环境2 = 建环境({ worktree: 建仓库().目录, sessionId: "s-q4b" });
  assert.ok(调用(环境2.工具服务, "s-q4b", "ask_user_question"));
  环境2.卸载();
  assert.equal(调用(环境2.工具服务, "s-q4b", "ask_user_question"), undefined);
  assert.equal(环境2.工具服务.守卫们.length, 0);
});

test("Q5 多实例各绑各的会话；卸载一个不影响另一个", async () => {
  const 共享 = 造工具服务();
  const 甲 = 建环境({ worktree: 建仓库().目录, sessionId: "s-甲", 工具服务: 共享 });
  const 乙 = 建环境({ worktree: 建仓库().目录, sessionId: "s-乙", 工具服务: 共享 });
  assert.ok(调用(共享, "s-甲", "ask_user_question"));
  assert.ok(调用(共享, "s-乙", "ask_user_question"));
  assert.equal(调用(共享, "第三个会话", "ask_user_question"), undefined);

  甲.卸载();
  assert.equal(调用(共享, "s-甲", "ask_user_question"), undefined);
  assert.ok(调用(共享, "s-乙", "ask_user_question"));

  乙.卸载();
  assert.equal(共享.守卫们.length, 0);
});

test("Q6 工具拦截能力不可用时：明确告警并拒绝自动派单", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-q6", 无工具服务: true });
  const 错误 = 环境.日志.filter((x) => x[0] === "error").map((x) => x[1]).join(" | ");
  assert.match(错误, /guard|disableDynamicQuestions/);

  写请求(环境.队列, "Q6", "做点事");
  await 扫(环境, 2, 30);
  assert.equal(环境.计数.followup, 0);            // 不派单
  assert.equal(读状态(环境.队列, "Q6"), null);     // 状态都没写
});

test("Q7 拦截不影响正常回复与结单；派工提示写明禁止提问与待确认事项", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-q7" });
  写请求(环境.队列, "Q7", "做点事");
  await 扫(环境);
  const 状态 = 读状态(环境.队列, "Q7");
  assert.equal(状态.状态, "执行中");

  const 提示 = 环境.记录.followup消息[0].content[0].text;
  assert.match(提示, /禁止使用动态提问工具/);
  assert.match(提示, /ask_user_question/);
  assert.match(提示, /待确认事项/);
  assert.match(提示, /无人值守/);

  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 状态.消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1,
    message: { content: [{ type: "text", text: "已完成。待确认事项：缺少预算口径。" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(120);
  assert.equal(读状态(环境.队列, "Q7").状态, "已完成");
  assert.equal(读状态(环境.队列, "Q7").阶段, "已结束");
});

test("Q8 disableDynamicQuestions=false → 派工提示不再要求禁止动态提问，权限边界仍在", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-q8", disableDynamicQuestions: false });
  写请求(环境.队列, "Q8", "做点事");
  await 扫(环境);
  const 提示 = 环境.记录.followup消息[0].content[0].text;
  assert.ok(!提示.includes("禁止使用动态提问工具"));
  assert.ok(!提示.includes("待确认事项"));
  assert.match(提示, /没有权限要求你/);
  assert.match(提示, /不是用户本人输入/);
});

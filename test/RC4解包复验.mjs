// 仅在独立解包目录通过首次准备宿主.mjs 调用。不读取本机安装、会话或登录数据。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { 加载会话, 客户端, 模拟答复 } from "./解包服务.mjs";

const 摘要 = b => createHash("sha256").update(b).digest("hex");
const 路径 = name => fileURLToPath(new URL("../" + name, import.meta.url));
const 新版 = JSON.parse(readFileSync(路径("package.json"))).version;
const tgz = readFileSync(process.argv[3]);
const 原版 = new Map([
  ["93e811a3f591bc3e885d3f62dcca6b1743dae44a748886740b6a85f47780879b", "0.7.0-rc.3"],
  ["453188c9f9962ea76d5b24d9899dcfbd5f374f6379542431a061097de58a987f", "0.7.0-rc.4"],
  ["5fc8bb3f0f641aa4920fca5593355c96f72d49a6afe56660456f4586ca9e87b0", "0.7.0-rc.5"],
]).get(摘要(tgz));
assert.ok(原版, "只接受已核实的 RC.3、RC.4 或 RC.5 试用包");
const 含首次准备 = 原版 !== "0.7.0-rc.3";
const 旧版可准备 = 原版 === "0.7.0-rc.5";
const 答复 = "已核对，未修改。";

export function 装入旧包(包) {
  execFileSync("tar", ["-xzf", "-", "-C", 包, "--strip-components=1"], { input: tgz, windowsHide: true });
  assert.equal(JSON.parse(readFileSync(join(包, "package.json"))).version, 原版);
}

export async function 准备会话(ctx, 根, 加载, 服务) {
  const 树 = join(根, "只读样例");
  mkdirSync(树);
  const git = (...args) => execFileSync("git", ["-C", 树, ...args], { windowsHide: true, encoding: "utf8" });
  git("init", "-q", "-b", "develop");
  git("-c", "user.name=fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-q", "--allow-empty", "-m", "baseline");
  const 初始 = git("rev-parse", "HEAD");
  const id = "session-" + randomUUID();
  let 投递 = 0;
  const agent = {
    status: "idle", inbox: { nextTurn: [], nextStep: [] },
    followup(消息) {
      const turn = ++投递;
      if (process.argv[2] !== "D-已准备" || turn !== 1) return 模拟答复(agent, 消息, turn, 答复);
      // 此单在 RC.5 内执行。保留原版单条用户输入的对照，旧执行器不接受额外的时间上下文消息。
      agent.session.append("turn/start", { turn });
      agent.session.append("user/message", 消息, { surfaceOp: "append" });
      agent.session.append("assistant/message", { turn, message: { content: [{ type: "text", text: 答复 }] } }, { surfaceOp: "append" });
      agent.session.append("turn/end", { turn, reason: { kind: "completed" } });
    },
    async whenIdle() {},
  };
  await 加载会话(ctx, 树, agent, id, 加载, (_, name) => 服务(name));
  if (含首次准备) await ctx.get("workspaceRegistry").create(根);
  const 对照 = { session: { header: { id: "session-" + randomUUID() } } };
  return { 树, id, 检查(n, 保护 = false) {
    assert.equal(投递, n);
    const 查 = (agent, name = "ask_user_question") => ctx.get("tools").checkGuards({ name, agent });
    assert.equal(查(对照), undefined);
    assert.equal(查(agent, "approval"), undefined);
    if (保护) assert.match(查(agent)?.reason, /待确认事项/);
    else assert.equal(查(agent), undefined);
    assert.equal(git("rev-parse", "HEAD"), 初始);
    assert.equal(git("status", "--porcelain"), "");
  } };
}

export async function 演练({ 场景, 样本, 根, home, 包, patchPath, ce, 管理器, 条目, 声明, 原, 复核, 请求, origin, 设置 }) {
  const 已准备 = 场景 === "D-已准备";
  assert.ok(["D-仅打开", "D-中断", "D-全程"].includes(场景) || (已准备 && 旧版可准备));
  const { 树, id, 检查 } = 样本;
  const data = join(home, "waybill"), fixed = join(data, "profiles", "web");
  const 快照 = () => readdirSync(data, { recursive: true, withFileTypes: true })
    .map(d => [join(d.parentPath, d.name), d.isFile() ? 摘要(readFileSync(join(d.parentPath, d.name))) : null]).sort();
  const 备份 = readFileSync(patchPath), 旧现场 = 快照();
  const 版本 = async () => (await (await 请求("overview")).json()).pluginVersion;
  async function 切包(升级, config = 声明.config) {
    const 前 = 条目().fiber;
    await 管理器.runExclusive(async () => {
      // 在独立测试根内保留旧目录，重建同一物理路径。避免删除、覆盖或修改已加载文件。
      renameSync(包, join(根, 升级 ? "before" : "after"));
      mkdirSync(包);
      if (升级) {
        for (const f of ["lib", "cordis.patch.yml", "package.json", "LICENSE", "README.md"])
          cpSync(路径(f), join(包, f), { recursive: true });
      } else 装入旧包(包);
      const r = await 管理器.reconcileProfile([声明.id]);
      assert.deepEqual(r.warnings, []);
      assert.deepEqual(r.pending, []);
      assert.equal(r.restartReason, undefined);
    });
    assert.notEqual(条目().fiber, 前);
    assert.equal(existsSync(join(包, "lib", "panel-setup.js")), 升级 || 含首次准备);
    const 普通 = config.mode === "personal-panel";
    await 复核(config, 普通 ? [...原, { ...声明, config }] : 原);
    assert.equal(await 版本(), 升级 ? 新版 : 原版);
    const { capabilities } = await (await 请求("overview")).json();
    assert.equal(capabilities.dynamicBinding, 普通);
    if (普通) {
      assert.equal(capabilities.projectScope, !升级);
      assert.equal(!!capabilities.sessionScope, 升级);
    }
  }
  const 调 = async (path, body = {}) => {
    const r = await 请求(path, "POST", body);
    assert.equal(r.status, 200, path);
    const x = await r.json();
    assert.equal(x.ok, true, path);
    return x;
  };
  const 空 = async n => {
    const { invitationMode, ...总表 } = await 调("grants/overview");
    if (invitationMode !== undefined) assert.equal(invitationMode, "unpaired");
    assert.deepEqual(总表, { ok: true, bound: [], pending: [] });
    assert.deepEqual((await 调("grants/indicators")).items, []);
    const { capabilities } = await (await 请求("overview")).json();
    assert.equal(capabilities.dynamicBinding, true);
    assert.equal(capabilities.pendingCleanup, undefined);
    检查(n);
  };
  assert.equal(await 版本(), 原版);
  if (旧版可准备) assert.equal((await 设置("status")).state, "available");
  else if (含首次准备) assert.deepEqual(await 设置("status"), { status: 503, ok: false, reason: "setup_unavailable" });
  if (!已准备) await 切包(true);
  const 甲 = join(根, "甲"), 乙 = join(根, "乙");
  mkdirSync(甲); mkdirSync(乙);
  const t = { signal: AbortSignal.timeout(60000) };
  const a = 客户端(t, origin, 甲).单次, b = 客户端(t, origin, 乙).单次;
  assert.equal((await a("handshake")).compatible, true);
  assert.equal((await 设置("status")).state, "available");
  assert.deepEqual(快照(), 旧现场);
  assert.deepEqual(readFileSync(patchPath), 备份);
  检查(0);
  let 回退配置 = 声明.config;
  if (场景 !== "D-仅打开") {
    const { reviewId } = await 设置("preview");
    const 确认 = () => 设置("confirm", { reviewId, confirmed: true });
    if (场景 === "D-中断") {
      const commit = ce.commit;
      try {
        ce.commit = () => { throw new Error("模拟建库后配置提交中断"); };
        assert.equal((await 确认()).reason, "setup_review");
      } finally { ce.commit = commit; }
      assert.deepEqual(readFileSync(patchPath), 备份);
      assert.equal((await 设置("preview")).reason, "setup_review");
      await 复核(声明.config, 原);
      检查(0);
    } else {
      assert.equal((await 确认()).status, 202);
      assert.equal((await 设置("status", { reviewId })).state, "ready");
      const config = ce.load().profile.patches.at(-1).config;
      assert.equal(config.mode, "personal-panel");
      await 复核(config, [...原, { ...声明, config }]);
      await 空(0);
      const { capabilities } = await (await 请求("overview")).json();
      assert.equal(!!capabilities.sessionScope, !已准备);
      assert.equal(capabilities.projectScope, 已准备);
      await 派单({ 调, 树, id, 检查, 空, a, b, 旧项目: 已准备 });
      assert.deepEqual(readdirSync(甲), []);
      assert.deepEqual(readdirSync(乙), []);
      await 空(1);
      if (已准备) {
        // 原库已存在时直接重载同一入口，不重建配置，不允许旧项目码变成读答复授权。
        const p = (await 调("projects/list")).items.find(x => x.cwd === 树);
        const [项] = (await 调("targets/list", { choiceId: p.targetsId })).items;
        const { selectionId } = await 调("targets/preview", { choiceId: 项.choiceId });
        const { code } = await 调("invitations/issue", { selectionId });
        const 配置 = readFileSync(patchPath);
        await 切包(true, config);
        assert.deepEqual(readFileSync(patchPath), 配置);
        assert.equal((await 设置("status")).state, "ready");
        assert.equal((await 请求("projects/list", "POST")).status, 400);
        const { clientId } = await a("binding-open");
        assert.equal((await a("binding-call", clientId, { op: "apply", code })).state, "unavailable");
        assert.equal((await a("binding-call", clientId, { op: "logout" })).state, "closed");
        await 空(1);
        await 派单({ 调, 树, id, a, b, 旧项目: false, 检查: (n, 限制) => 检查(n + 1, 限制), 空: n => 空(n + 1) });
        await 空(2);
        assert.deepEqual(readFileSync(patchPath), 配置);
        回退配置 = config;
      } else {
        await ce.edit(条目(), () => 声明.config);
        await 复核(声明.config, 原);
        assert.equal((await 设置("status")).reason, "setup_review");
        检查(1);
      }
    }
    for (const f of ["setup.json", "identity.json", "state/reservations.sqlite"])
      assert.ok(existsSync(join(fixed, f)), f);
  }
  function 回退快照() {
    if (!已准备) return 快照();
    // 普通模式重开独占库会写事务页和日志。两端均已确认空闲，仅检查临时库的只读副本。
    const path = join(fixed, "state", "reservations.sqlite");
    const files = 快照().filter(([p]) => p !== path && p !== path + "-journal");
    const copy = join(根, randomUUID() + ".sqlite");
    cpSync(path, copy, { force: false, errorOnExist: true });
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      const reservations = db.prepare("SELECT * FROM reservations").all();
      assert.equal(reservations.length, 1);
      assert.deepEqual(JSON.parse(reservations[0].entries), []);
      assert.deepEqual(db.prepare("SELECT * FROM invitations").all(), []);
      const claims = db.prepare("SELECT * FROM claims ORDER BY binding, revision, execution").all();
      assert.equal(claims.length, 2);
      return { files, reservations, claims, patch: 摘要(readFileSync(patchPath)) };
    } finally { db.close(); }
  }
  const 回退前 = 回退快照();
  await 切包(false, 回退配置);
  assert.equal((await a("handshake")).compatible, true);
  if (已准备) {
    assert.equal((await 设置("status")).state, "ready");
    await 空(2);
  } else if (旧版可准备 && 场景 === "D-仅打开") {
    assert.equal((await 设置("status")).state, "available");
  } else if (含首次准备) {
    assert.equal((await 设置("preview")).reason, 场景 === "D-仅打开" ? "setup_unavailable" : "setup_review");
  } else assert.equal((await 请求("setup/preview", "POST")).status, 405);
  assert.deepEqual(回退快照(), 回退前);
  assert.equal(readFileSync(join(data, "coord", "locks", "unrelated"), "utf8"), "keep");
  检查(已准备 ? 2 : 场景 === "D-全程" ? 1 : 0);
  console.log(场景, 原版, 新版, 原版, "通过");
}

async function 旧项目选择(调, 树, 空) {
  const 项目 = async () => (await 调("projects/list")).items.find(x => x.cwd === 树);
  const p = await 项目();
  assert.equal(p.rule, null);
  const 预览 = await 调("projects/preview", { choiceId: p.choiceId, mode: "delivery", hours: 1 });
  const 批准 = await 调("projects/decide", { reviewId: 预览.reviewId, decision: "approve", continueToTargets: true });
  const 续选 = await 调("projects/resume", { resumeId: 批准.resumeId });
  assert.deepEqual(续选.rule, 预览.rule);
  await 空(0);
  // 退出向导后重读项目，不重新确认或延长原授权期限。
  const 重新进入 = await 项目();
  assert.deepEqual(重新进入.rule, 预览.rule);
  const { items } = await 调("targets/list", { choiceId: 重新进入.targetsId });
  assert.equal(items.length, 1);
  const { selectionId, disableDynamicQuestions, branch, worktree } = await 调("targets/preview", { choiceId: items[0].choiceId });
  assert.equal(disableDynamicQuestions, true);
  assert.equal(branch, "develop");
  assert.equal(worktree, 树);
  return selectionId;
}

async function 直接选择(调) {
  const { items } = await 调("sessions/list");
  assert.equal(items.length, 1);
  const 页 = await 调("sessions/preview", { choiceId: items[0].choiceId });
  assert.equal(页.disableDynamicQuestions, true);
  assert.deepEqual(页.actions, ["dispatch", "status", "reply"]);
  for (const k of ["sessionId", "cwd", "branch", "worktree"]) assert.ok(!(k in 页));
  return 页.selectionId;
}

async function 派单({ 调, 树, id, 检查, 空, a, b, 旧项目 }) {
  const selectionId = 旧项目 ? await 旧项目选择(调, 树, 空) : await 直接选择(调);
  const 码 = await 调("invitations/issue", { selectionId });
  const 行 = async () => (await 调("grants/overview")).bound;
  const 侧栏 = async 已绑定 => {
    const { nonce, items } = await 调("grants/indicators");
    assert.deepEqual(items.map(x => x.key), 已绑定 ? [摘要(JSON.stringify([nonce, id]))] : []);
  };
  await 侧栏(false);
  检查(0);
  async function 接入(客户端, code, n) {
    const { clientId, state } = await 客户端("binding-open");
    assert.equal(state, "ready");
    const 调用 = x => 客户端("binding-call", clientId, x);
    const 申请 = await 调用({ op: "apply", code });
    assert.equal(申请.state, "pending");
    const 单 = { requestId: 申请.requestId, taskId: randomUUID() };
    const 任务 = { ...单, op: "dispatch", text: 旧项目 ? "仅核对当前分支，不修改文件，不提交。" : "仅核对本段文字，不修改文件。" };
    assert.equal((await 调用(任务)).state, "unavailable");
    assert.deepEqual(await 行(), []);
    await 侧栏(false);
    检查(n);
    const [待] = (await 调("invitations/list")).items;
    const 审 = await 调("invitations/review", { reviewChoiceId: 待.reviewChoiceId });
    assert.equal(审.clientId, clientId);
    assert.equal((await 调("invitations/decide", { reviewId: 审.reviewId, decision: "approve" })).approved, true);
    assert.equal((await 行())[0].callCount, 0);
    await 侧栏(true);
    检查(n, true);
    return { 调用, 单, 任务 };
  }

  const A = await 接入(a, 码.code, 0);
  assert.equal((await A.调用(A.任务)).state, "accepted");
  assert.deepEqual(await A.调用({ ...A.单, op: "wait", waitSeconds: 30 }), { state: "completed", taskId: A.单.taskId });
  const 取证 = 旧项目 ? await 核对交付(A) : await 核对答复(A);
  assert.equal((await 行())[0].callCount, 1);
  检查(1, true);

  const [{ actionId, rowId }] = await 行();
  const 换 = await 调("grants/rebind", { actionId, rowId });
  assert.equal(换.pendingCleanup, false);
  assert.equal((await A.调用(取证)).state, "unavailable");
  const B = await 接入(b, 换.invitation.code, 1);
  assert.equal((await A.调用(A.任务)).state, "unavailable");
  assert.equal((await B.调用({ ...取证, requestId: B.单.requestId })).state, "unavailable");
  await 调("grants/revoke", { actionId: (await 行())[0].actionId });
  assert.equal((await B.调用(B.任务)).state, "unavailable");
  await 空(1);
  for (const { 调用 } of [A, B]) assert.equal((await 调用({ op: "logout" })).state, "closed");
}

async function 核对答复(A) {
  const 读取 = { ...A.单, op: "reply" };
  assert.deepEqual(await A.调用(读取), { taskId: A.单.taskId, state: "completed", text: 答复,
    offset: 0, nextOffset: Buffer.byteLength(答复), more: false, truncated: false });
  assert.equal((await A.调用({ ...A.单, op: "result" })).state, "unavailable");
  return 读取;
}

async function 核对交付(A) {
  const 结果 = await A.调用({ ...A.单, op: "result" });
  assert.equal(结果.cleanup, "released");
  const d = 结果.delivery;
  assert.equal(d.complete, true);
  assert.equal(d.truncated, false);
  assert.deepEqual(d.gaps, []);
  assert.deepEqual([d.dirtyBaseline, d.commits, d.untracked, d.files, d.patchBytes], [false, 0, 0, 0, 0]);
  const 取证 = { ...A.单, op: "evidence", ref: d.ref, part: "full", offset: 0 };
  const 页 = await A.调用(取证);
  assert.equal(页.state, "page");
  assert.equal(页.next, null);
  const 原件 = Buffer.from(页.data, "base64");
  assert.equal(原件.length, d.bytes);
  assert.equal(摘要(原件), d.sha256);
  return 取证;
}

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as 等待 } from "node:timers/promises";
import { tmpdir } from "node:os";
import { 创建目标接入端, 创建目标许可源 } from "../lib/panel-targets.js";
import { 登记运行快照 } from "../lib/panel-host.js";
import { 初始化占位库 } from "../lib/panel-reservations.js";

function 加载(名) {
  const 依赖 = [process.env.DSH_RUNTIME_NODE_MODULES, process.env.DSH_NODE_MODULES,
    join(dirname(process.execPath), "..", "dsh", "node_modules")].find(p => p && existsSync(join(p, "@deepseek-ai", "cordis")));
  return import(pathToFileURL(join(依赖, "@deepseek-ai", 名, "lib", "index.js")).href);
}

async function 环境(t, 准备) {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-target-")));
  const worktree = join(根, "工作 树"), cwd = join(worktree, "src");
  mkdirSync(cwd, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { windowsHide: true, stdio: "pipe" });
  git("init", "-b", "develop");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "fixture");
  const 目录 = join(根, "db");
  const 库 = { 目录, 库号: await 初始化占位库(目录) };
  const 路由 = new AbortController(), owner = { principal: { kind: "owner" }, interactions: "answer", signal: new AbortController().signal };
  const rows = [], 权限 = new Map(), entries = [], 活跃 = new Map(), 标题读取 = [];
  function 添加(id, h = {}, p = {}) {
    const header = { id, createdAt: 100, cwd, ...h };
    rows.push({ header, persisted: true, live: false, formatStatus: "current" });
    const 控制 = new AbortController();
    权限.set(id, { sessionId: id, localVerified: true, cwd: header.cwd, worktree, createdAt: 100, branch: "develop",
      signal: 控制.signal, expiresAt: Date.now() + 600000, actions: ["status"], ...p });
    return 控制;
  }
  const 控制 = 添加("session-aaaaaaaa-1");
  添加("session-bbbbbbbb-2", { origin: "rewind", parentSession: "archived" });
  const 服务 = {
    sessionQuery: { async listSessions() { return rows; } },
    sessions: { get: id => 活跃.get(id) },
    workspaceRegistry: { archivedSessionIds: [] },
    workingDirectory: { host: s => s.remote, get: s => s.cwd ?? s.header.cwd },
    configEditor: { entries: () => entries },
    sessionProjections: {
      getProjectionsFromCache(header, keys) {
        assert.deepEqual(keys, ["title"]);
        标题读取.push(header.id);
        return { values: { title: "同名对话", forbidden: "不得读取" } };
      },
      getProjections(live) { return { values: { title: live.title } }; },
    },
  };
  const 宿主环境 = await 准备?.(t, { 服务, rows, cwd, worktree });
  const ctx = 宿主环境?.ctx ?? { get: n => 服务[n] };
  const 策略 = {
    connection: { createPeer(opts) {
      const c = new AbortController();
      return { ...opts, signal: c.signal, dispose: () => c.abort() };
    } },
    当前管理入口: o => o === owner ? 路由.signal : null,
    取目标许可: 宿主环境?.源.取目标许可 ?? (id => 权限.get(id)),
    核验目标: () => true, 已安全收尾: () => true,
  };
  const 端们 = [];
  t.after(async () => {
    for (const 端 of 端们) await 端.宿主.关闭();
    rmSync(根, { recursive: true, force: true });
  });
  async function 打开() {
    const 端 = await 创建目标接入端(ctx, 库, 策略);
    端们.push(端);
    let key;
    const 来源 = 端.宿主.本机来源;
    assert.ok(端.宿主.签发(来源, Date.now() + 120000, b => { key = Buffer.from(b); return true; }));
    const m = 端.管理;
    async function 生成(id = rows[0].header.id) {
      const s = await m.预览(owner, id);
      assert.equal(s.ok, true, s.reason);
      const r = await m.生成(owner, s.selectionId);
      assert.equal(r.ok, true, r.reason);
      return r;
    }
    const 申请 = code => 端.申请(来源, key, code);
    const 复核 = async id => m.查阅(owner, 申请((await 生成(id)).code));
    const 授权 = async id => (await m.答复(owner, (await 复核(id)).reviewId, "approve")).binding;
    const 读取 = (ref, fn = s => s.sessionId) => 端.执行(来源, key, ref, "status", fn);
    return { m, 宿主: 端.宿主, 生成, 申请, 复核, 授权, 读取 };
  }
  return { ...宿主环境, ...await 打开(), 打开, ctx, 服务, 控制, 路由, owner, 添加, rows, 权限, 活跃, 标题读取, entries,
    根, worktree, cwd, git, a: rows[0].header.id, b: rows[1].header.id };
}

test("D07 仅管理者可查获准普通对话，过滤隐藏与歧义项，不读日志或激活会话", async t => {
  const { m, owner, 添加, rows, 权限, 标题读取, 服务, 活跃, a, b } = await 环境(t);
  添加("sub", { origin: "subagent" });
  添加("side", { origin: "side" });
  添加("invalid", { origin: "unknown" });
  添加("child", { delegationDepth: 1 });
  添加("denied");
  权限.delete("denied");
  添加("duplicate"); 添加("duplicate");
  添加("wrong", { createdAt: 101 });
  添加("old"); rows.at(-1).formatStatus = "unsupported";
  let 次数 = 0;
  服务.sessionQuery.listSessions = async () => { 次数++; return rows; };
  assert.equal((await m.列出({ ...owner })).ok, false);
  assert.equal(次数, 0);
  const { items } = await m.列出(owner);
  assert.equal(次数, 1);
  assert.deepEqual(items.map(x => x.sessionId), [a, b]);
  assert.deepEqual(标题读取, [a, b]);
  assert.equal(items[0].title, items[1].title);
  assert.notEqual(items[0].sessionShort, items[1].sessionShort);
  assert.deepEqual(Object.keys(items[0]), ["sessionId", "sessionShort", "title", "worktreeShort", "branch", "blocked"]);
  assert.equal((await m.预览(owner, "denied")).ok, false);
  活跃.set(a, { header: rows[0].header, title: "新标题" });
  服务.sessionProjections.getProjectionsFromCache = () => undefined;
  const 新 = (await m.列出(owner)).items;
  assert.equal(新[0].title, "新标题");
  assert.equal(新[1].title, "bbbbbbbb");
});

test("D07 真实子目录与根一致，预览限定原连接、版本和动作，核准后同名会话各自独立", async t => {
  const { m, owner, a, b, worktree, 申请, 读取, 授权 } = await 环境(t);
  const 页 = await m.预览(owner, a);
  assert.equal(页.worktree, worktree);
  assert.equal(页.branch, "develop");
  assert.deepEqual(页.actions, ["status"]);
  assert.equal((await m.生成(owner, a)).ok, false);
  assert.equal((await m.生成({ ...owner }, 页.selectionId)).ok, false);
  const 码 = await m.生成(owner, 页.selectionId);
  assert.equal(码.ok, true);
  assert.equal((await m.生成(owner, 页.selectionId)).ok, false);
  assert.equal((await m.列出(owner)).items[0].blocked, "pending");
  const 申请号 = 申请(码.code);
  const 决定 = m.查阅(owner, 申请号);
  assert.equal(决定.sessionId, a);
  const { binding } = await m.答复(owner, 决定.reviewId, "approve");
  assert.deepEqual(await 读取(binding), { ok: true, value: a });
  const 另 = await 授权(b);
  assert.deepEqual(await 读取(另), { ok: true, value: b });
  assert.equal((await m.预览(owner, a)).reason, "bound");
});

test("D07 非 Git、目录别名、嵌套工作树与 detached HEAD 不允许发码", async t => {
  const { m, owner, 添加, 根, worktree, cwd, git, a } = await 环境(t);
  const 外 = join(根, "plain");
  mkdirSync(外);
  添加("plain", { cwd: 外 }, { worktree: 外 });
  assert.equal((await m.预览(owner, "plain")).reason, "git-unavailable");
  const link = join(worktree, "alias");
  symlinkSync(cwd, link, process.platform === "win32" ? "junction" : "dir");
  添加("alias", { cwd: link });
  assert.equal((await m.预览(owner, "alias")).reason, "path-alias");
  添加("nested", { cwd }, { worktree: 根 });
  assert.equal((await m.预览(owner, "nested")).reason, "worktree");
  git("switch", "--detach");
  assert.equal((await m.预览(owner, a)).reason, "branch");
});

test("D07 发码、批准与操作后复核分支，切回不恢复已失效的决定或授权", async t => {
  const { m, owner, git, a, 复核, 授权, 读取 } = await 环境(t);
  const 预览 = await m.预览(owner, a);
  git("switch", "-c", "other");
  assert.equal((await m.生成(owner, 预览.selectionId)).reason, "branch");
  git("switch", "develop");
  const 页 = await 复核();
  git("switch", "other");
  assert.equal(await m.答复(owner, 页.reviewId, "approve"), null);
  git("switch", "develop");
  assert.equal(await m.答复(owner, 页.reviewId, "approve"), null);
  const ref = await 授权();
  assert.deepEqual(await 读取(ref, () => { git("switch", "other"); return "旧结果"; }), { ok: false });
  git("switch", "develop");
  assert.deepEqual(await 读取(ref), { ok: false });
});

test("D07 静态配置和运行中旧消费者都阻止重绑，未收尾占位重启仍保留", async t => {
  const { m, owner, a, b, entries, ctx, 授权, 宿主, 打开, 读取 } = await 环境(t);
  entries.push({ options: { name: "dsh-waybill", config: { sessionId: a, queueDir: "fixture" } } });
  const 注销 = 登记运行快照(ctx, "fixture", () => { throw new Error("不得为选择目标读取协调锁"); }, { 会话: b });
  assert.deepEqual((await m.列出(owner)).items.map(x => x.blocked), ["legacy", "legacy"]);
  assert.equal((await m.预览(owner, b)).reason, "legacy");
  注销();
  const ref = await 授权(b);
  entries[0].options.config.sessionId = b;
  assert.deepEqual(await 读取(ref), { ok: false });
  entries.length = 0;
  await 宿主.关闭();
  const 新 = await 打开();
  assert.equal((await 新.m.预览(owner, b)).reason, "unfinished");
  assert.equal((await 新.m.列出(owner)).items[1].blocked, "unfinished");
});

test("D07 权限变化或相同 ID 的对话被替换后拒绝旧申请和在途操作", async t => {
  const { m, owner, a, b, rows, 复核, 授权, 读取, 控制 } = await 环境(t);
  const 页 = await 复核(b);
  rows[1].header.createdAt++;
  assert.equal(await m.答复(owner, 页.reviewId, "approve"), null);
  const ref = await 授权(a);
  const 进入 = Promise.withResolvers(), 出口 = Promise.withResolvers();
  const 在途 = 读取(ref, () => { 进入.resolve(); return 出口.promise; });
  await 进入.promise;
  控制.abort();
  try {
    assert.deepEqual(await 在途, { ok: false });
    assert.deepEqual((await m.列出(owner)).items, []);
  } finally { 出口.resolve(); }
});

test("D07 服务忽略取消、路由失效与迟到结果不泄露标题，不再生成授权", async t => {
  const { m, owner, 路由, 服务, 标题读取, rows } = await 环境(t);
  const 闸 = Promise.withResolvers();
  服务.sessionQuery.listSessions = () => 闸.promise;
  const 列 = m.列出(owner);
  路由.abort();
  assert.equal((await 列).ok, false);
  闸.resolve(rows);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(标题读取, []);
});

test("D07 旧预览迟到不能覆盖新选择，权限撤销清理原码，重发不得静默变更动作", async t => {
  const { m, owner, a, b, rows, 服务, 权限, 控制, 申请 } = await 环境(t);
  const 闸 = Promise.withResolvers();
  服务.sessionQuery.listSessions = () => 闸.promise;
  const 迟到 = m.预览(owner, b);
  assert.equal((await m.生成(owner, undefined)).ok, false);
  服务.sessionQuery.listSessions = async () => rows;
  const 页 = await m.预览(owner, a);
  闸.resolve(rows);
  assert.equal((await 迟到).ok, false);
  const 码 = await m.生成(owner, 页.selectionId);
  assert.equal(码.ok, true);
  const 新码 = await m.重发(owner, a, 码.inviteId);
  assert.equal(新码.ok, true);
  assert.equal(申请(码.code), null);
  权限.get(a).actions.push("dispatch");
  assert.equal((await m.重发(owner, a, 新码.inviteId)).ok, false);
  控制.abort();
  assert.deepEqual(m.待绑定(owner), []);
  assert.equal(申请(新码.code), null);
});

test("D07 归档、远端执行、实际目录变化或冷会话仅有缓存时拒绝，运行中切换目录使结果失效", async t => {
  const { m, owner, a, b, rows, 活跃, 服务, 权限, 授权, 读取, worktree } = await 环境(t);
  const live = { header: rows[0].header };
  活跃.set(a, live);
  delete 权限.get(b).localVerified;
  服务.workspaceRegistry.archivedSessionIds.push(a);
  assert.deepEqual((await m.列出(owner)).items, []);
  服务.workspaceRegistry.archivedSessionIds.length = 0;
  live.remote = { id: "other", cwd: live.header.cwd };
  assert.equal((await m.预览(owner, a)).ok, false);
  delete live.remote;
  const ref = await 授权(a);
  live.cwd = worktree;
  assert.deepEqual(await 读取(ref), { ok: false });
  delete live.cwd;
  assert.deepEqual(await 读取(ref), { ok: false });
  assert.equal((await m.预览(owner, a)).reason, "unfinished");
});

test("D07 运行记录缺少静态会话身份时停止选择，旧配置在预览后出现不能发码", async t => {
  const { ctx, m, owner, a, entries } = await 环境(t);
  const 注销 = 登记运行快照(ctx, "legacy", () => ({ 会话: a }));
  assert.equal((await m.列出(owner)).ok, false);
  注销();
  const 页 = await m.预览(owner, a);
  entries.push({ options: { name: "dsh-waybill", config: { sessionId: a, queueDir: "fixture" } } });
  assert.equal((await m.生成(owner, 页.selectionId)).ok, false);
  assert.deepEqual(m.待绑定(owner), []);
});

test("D07 真实 Cordis 查询代理可轮换，活跃和未加载会话均可选，服务换代拒绝旧结果", async t => {
  const { m, owner, 服务, rows, 活跃, a, b, 授权, 读取 } = await 环境(t);
  const { Context } = await 加载("cordis");
  const { SessionQueryEngine } = await 加载("dsh-session-query");
  const 根 = new Context();
  t.after(() => 根.fiber.dispose());
  const live = { id: a, header: rows[0].header, title: "活跃" };
  活跃.set(a, live);
  let 读取日志 = 0;
  根.provide("sessions", { list: () => [live], get: id => 活跃.get(id) });
  根.provide("sessionProjections", { register: async () => ({}) });
  根.provide("sessionPersistence", {
    list: async () => [rows[1]],
    inspect() { 读取日志++; throw new Error("不应读取会话日志"); },
  });
  根.plugin(SessionQueryEngine, {});
  for (let i = 0; i < 200 && !根.get("sessionQuery"); i++) await 等待(15);
  assert.ok(根.get("sessionQuery"));
  Object.defineProperty(服务, "sessionQuery", { configurable: true, get: () => 根.get("sessionQuery") });
  const 结果 = await m.列出(owner);
  assert.deepEqual(结果.items.map(x => x.sessionId).sort(), [a, b]);
  for (const id of [a, b]) assert.deepEqual(await 读取(await 授权(id)), { ok: true, value: id });
  assert.equal(读取日志, 0);
  const 旧查询 = m.列出(owner);
  Object.defineProperty(服务, "sessionQuery", { value: { listSessions: async () => rows } });
  assert.equal((await 旧查询).ok, false);
});

// 临时 Cordis 加载真实会话、目录、归档与查询服务。底层数据只在内存中。
async function 隔离宿主(t, { 服务, rows, cwd, worktree }) {
  const { Context } = await 加载("cordis");
  const { ArraySessionData, SessionDataService } = await 加载("dsh-session-data");
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const 交接 = ctx.provide("configEditor", 服务.configEditor);
  ctx.provide("fs", {});
  ctx.provide("sessionPersistence", { list: async () => [] });
  let state = { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] };
  ctx.provide("storageDomain", { open: async () => ({
    table: () => new Map(), global: { get: () => state, set: async s => { state = s; } }, close() {},
  }) });
  ctx.plugin(SessionDataService);
  for (const 名 of ["session-store", "session-projection", "session-query", "working-directory", "workspace"]) {
    ctx.plugin((await 加载("dsh-" + 名)).default, 名 === "working-directory" ? { defaultDirectory: worktree } : {});
  }
  for (const 名 of ["sessions", "sessionQuery", "workingDirectory", "workspaceRegistry"]) {
    for (let i = 0; i < 150 && !ctx.get(名); i++) await 等待(10);
    assert.ok(ctx.get(名), 名);
  }
  function 上线(header) {
    const store = ctx.get("sessions");
    const data = new ArraySessionData({ header, inheritedEventCount: 0, events: [] }, ctx.get("sessionData"));
    const live = store.prepare(data, { mode: "create" });
    const 离开 = store.enter(live);
    store.announce(live);
    return { live, 离开 };
  }
  const 源 = 创建目标许可源(ctx);
  const 规则 = (sessionId, 变更) => ({ sessionId, createdAt: 100, cwd, worktree, branch: "develop",
    actions: ["status"], expiresAt: Date.now() + 600000, ...变更 });
  return { ctx, 交接, 源, 规则, 上线, ...上线(rows[0].header), 归档: ctx.get("workspaceRegistry") };
}

test("D08 只核准显式范围内的本机活跃对话，冻结动作，替换或缩权失败不恢复旧许可", async t => {
  const { m, owner, 源, 规则, a, b, worktree, rows, 上线 } = await 环境(t, 隔离宿主);
  assert.deepEqual((await m.列出(owner)).items, []);
  assert.equal(源.核准(规则(b, { localVerified: true })), null);
  上线(rows[1].header);
  for (const 错误 of [{ actions: ["admin"] }, { cwd: worktree }, { createdAt: 99 }, { expiresAt: 1 }]) {
    assert.equal(源.核准(规则(a, 错误)), null);
  }
  const 策略 = 规则(a);
  const p = 源.核准(策略);
  assert.ok(p);
  策略.actions.push("dispatch");
  assert.deepEqual((await m.列出(owner)).items.map(x => x.sessionId), [a]);
  const 页 = await m.预览(owner, a);
  assert.deepEqual(页.actions, ["status"]);
  assert.equal(源.取目标许可(a), p);
  const q = 源.核准(规则(a));
  assert.ok(p.signal.aborted);
  assert.equal((await m.生成(owner, 页.selectionId)).ok, false);
  assert.equal(源.核准(规则(a, { actions: [] })), null);
  assert.ok(q.signal.aborted);
  assert.equal(源.取目标许可(a), undefined);
});

test("D08 真实目录事件和退出清除绑定码与待审，同 ID 重入和目录切回不复活", async t => {
  const { ctx, owner, m, 生成, 申请, 复核, 源, 规则, live, 离开, 上线, a, b, rows, cwd, worktree } = await 环境(t, 隔离宿主);
  上线(rows[1].header);
  const 甲 = 源.核准(规则(a)), 乙 = 源.核准(规则(b));
  const 码 = await 生成(a);
  live.append("workspace-root/change", { cwd: worktree });
  assert.ok(甲.signal.aborted);
  assert.deepEqual(m.待绑定(owner), []);
  assert.equal(源.核准(规则(a)), null);
  live.append("workspace-root/change", { cwd, host: { id: "remote", cwd } });
  assert.ok(ctx.get("workingDirectory").host(live));
  assert.equal(源.核准(规则(a)), null);
  live.append("workspace-root/change", { cwd });
  assert.equal(源.取目标许可(a), undefined);
  assert.equal(申请(码.code), null);
  const 新 = 源.核准(规则(a));
  const 页 = await 复核(a);
  离开();
  assert.ok(新.signal.aborted);
  上线(rows[0].header);
  assert.equal(源.取目标许可(a), undefined);
  assert.ok(源.核准(规则(a)));
  assert.equal(await m.答复(owner, 页.reviewId, "approve"), null);
  assert.equal(源.取目标许可(b), 乙);
});

test("D08 归档无需等待其他停止服务即可中止在途访问，取消归档保留收尾占位", async t => {
  const { a, ctx, 源, 规则, 授权, 读取, 归档, 宿主 } = await 环境(t, 隔离宿主);
  const p = 源.核准(规则(a));
  const ref = await 授权(a);
  const 进入 = Promise.withResolvers(), 出口 = Promise.withResolvers();
  const 停止 = Promise.withResolvers(), 放行 = Promise.withResolvers();
  ctx.on("workspace/session-stop", () => { 停止.resolve(); return 放行.promise; });
  const 在途 = 读取(ref, (_, signal) => { 进入.resolve(signal); return 出口.promise; });
  const signal = await 进入.promise;
  const 归档中 = 归档.archiveSession(a, { stopActivity: true });
  try {
    await 停止.promise;
    assert.ok(p.signal.aborted && signal.aborted);
    assert.equal(源.核准(规则(a)), null);
    assert.deepEqual(await 在途, { ok: false });
    assert.deepEqual(宿主.待收尾().map(x => x.sessionId), [a]);
  } finally { 放行.resolve(); 出口.resolve("迟到"); }
  await 归档中;
  await 归档.unarchiveSession(a);
  assert.equal(源.取目标许可(a), undefined);
  assert.deepEqual(await 读取(ref), { ok: false });
  const q = 源.核准(规则(a));
  await 归档.archiveSession(a);
  assert.ok(q.signal.aborted);
});

test("D08 服务交接作废全部许可及未用绑定码，不跟随替接服务恢复", async t => {
  const { ctx, 交接, 服务, 源, 规则, a, b, 生成, 申请, 上线, rows } = await 环境(t, 隔离宿主);
  上线(rows[1].header);
  const p = 源.核准(规则(a)), q = 源.核准(规则(b));
  const 码 = await 生成(a);
  await 交接();
  assert.ok(p.signal.aborted && q.signal.aborted);
  ctx.provide("configEditor", 服务.configEditor);
  assert.equal(源.核准(规则(a)), null);
  assert.equal(申请(码.code), null);
});

test("D08 许可到期主动撤销，时钟回拨、旧定时器和普通会话事件不改变新许可", async t => {
  const { 源, 规则, a, live } = await 环境(t, 隔离宿主);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  try {
    const p = 源.核准(规则(a, { expiresAt: now + 100 }));
    t.mock.timers.tick(100);
    assert.ok(p.signal.aborted);
    t.mock.timers.setTime(now);
    assert.equal(源.取目标许可(a), undefined);
    const q = 源.核准(规则(a, { expiresAt: now + 100 }));
    源.撤销(a);
    assert.ok(q.signal.aborted);
    const r = 源.核准(规则(a));
    t.mock.timers.tick(200);
    live.append("session/title", { title: "改名" });
    assert.equal(源.取目标许可(a), r);
    源.撤销(a);
  } finally { t.mock.timers.reset(); }
});

test("D08 查询发现目录服务失败时撤销，恢复服务也无法找回原许可，宿主退出清理新许可", async t => {
  const { 源, 规则, ctx, a } = await 环境(t, 隔离宿主);
  const p = 源.核准(规则(a));
  const provider = ctx.get("workingDirectory");
  const 故障 = t.mock.method(Object.getPrototypeOf(provider), "get", () => { throw new Error("unavailable"); });
  try {
    assert.equal(源.取目标许可(a), undefined);
    assert.ok(p.signal.aborted);
  } finally { 故障.mock.restore(); }
  assert.equal(源.取目标许可(a), undefined);
  const q = 源.核准(规则(a));
  await ctx.fiber.dispose();
  assert.ok(q.signal.aborted);
  assert.equal(源.核准(规则(a)), null);
});

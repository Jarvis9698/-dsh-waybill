import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import fs, { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as 等待 } from "node:timers/promises";
import { tmpdir } from "node:os";
import { 创建目标接入端, 创建目标许可源, 创建项目接入端 } from "../lib/panel-targets.js";
import { 登记运行快照, 规范化路径 } from "../lib/panel-host.js";
import { 初始化占位库, 初始化个人面板, 核对个人面板 } from "../lib/panel-reservations.js";
import { 取协调器 } from "../lib/coordinator.js";

function 模块地址(名) {
  const 依赖 = [process.env.DSH_RUNTIME_NODE_MODULES, process.env.DSH_NODE_MODULES,
    join(dirname(process.execPath), "..", "dsh", "node_modules")].find(p => p && existsSync(join(p, "@deepseek-ai", "cordis")));
  return pathToFileURL(join(依赖, "@deepseek-ai", 名, "lib", "index.js")).href;
}

const 加载 = 名 => import(模块地址(名));

async function 环境(t, 准备, 创建 = 创建目标接入端) {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-target-")));
  // 工作树的直接上级用于测试 Git 根误选，须与状态库、协调目录所在的测试根分开。
  const worktree = join(根, "projects", "工作 树"), cwd = join(worktree, "src");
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
  const 宿主环境 = await 准备?.(t, { 服务, rows, cwd, worktree, 按项目: 创建 !== 创建目标接入端 });
  const 第二管理者 = { ...owner, signal: new AbortController().signal };
  const ctx = 宿主环境?.ctx ?? { get: n => 服务[n] };
  const 协调目录 = join(根, "coord"), 结单 = new Map();
  mkdirSync(协调目录);
  const 策略 = {
    协调目录, 读取结单依据: x => 结单.get(x.executionId),
    connection: { createPeer(opts) {
      const c = new AbortController();
      return { ...opts, signal: c.signal, dispose: () => c.abort() };
    } },
    当前管理入口: o => o === owner || o === 第二管理者 ? 路由.signal : null,
    取目标许可: 宿主环境?.源?.取目标许可 ?? (id => 权限.get(id)),
    核验目标: () => true, 已安全收尾: () => true, 核实遗留收尾: () => true,
  };
  const 端们 = [];
  t.after(async () => {
    for (const 端 of 端们) await 端.宿主.关闭();
    rmSync(根, { recursive: true, force: true });
  });
  async function 打开(宿主上下文 = ctx, 数据库 = 库, 变更 = {}) {
    const 端 = await 创建(宿主上下文, 数据库, { ...策略, ...变更 });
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
    const 派工 = (ref, fn) => 端.执行(来源, key, ref, "dispatch", fn);
    function 新客户端() {
      let 凭据;
      const { clientId } = 端.宿主.签发(来源, Date.now() + 120000, b => { 凭据 = Buffer.from(b); return true; });
      return { clientId, 申请: code => 端.申请(来源, 凭据, code),
        读取: ref => 端.执行(来源, 凭据, ref, "status", s => s.sessionId),
        派工: ref => 端.执行(来源, 凭据, ref, "dispatch", "仅修改 sample.txt") };
    }
    return { m, 宿主: 端.宿主, 生成, 申请, 复核, 授权, 读取, 派工, 新客户端, 建立临时客户端: 端.建立临时客户端 };
  }
  return { ...宿主环境, ...await 打开(), 打开, ctx, 服务, 控制, 路由, owner, 第二管理者, 添加, rows, 权限, 活跃, 标题读取, entries,
    根, worktree, cwd, git, 协调目录, 结单, a: rows[0].header.id, b: rows[1].header.id };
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
async function 隔离宿主(t, { 服务, rows, cwd, worktree, 按项目 }) {
  const { Context } = await 加载("cordis");
  const { ArraySessionData, SessionDataService } = await 加载("dsh-session-data");
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const 交接 = ctx.provide("configEditor", 服务.configEditor);
  const { ToolsService } = await 加载("dsh-tools");
  ctx.provide("systemPrompt", { tools() {}, section() {}, getSectionOrder: () => 0 });
  const 装工具 = async () => {
    const fiber = ctx.plugin(ToolsService);
    for (let i = 0; i < 150 && !ctx.get("tools"); i++) {
      await 等待(10);
    }
    assert.ok(ctx.get("tools"));
    return fiber;
  };
  const 工具实例 = 按项目 ? await 装工具() : null;
  ctx.provide("fs", {});
  ctx.provide("sessionPersistence", { list: async () => [] });
  const { DomainFacility } = await 加载("dsh-storage-domain");
  const unit = {
    loadAll: async () => ({ global: null, tables: {} }),
    async setGlobal() {}, async putRecord() {}, async deleteRecord() {}, async close() {},
  };
  ctx.provide("storage", { backend: { get: () => ({ kv: { open: async () => unit } }) } });
  ctx.provide("storageDomain", new DomainFacility(ctx, { backend: "memory" }));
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
  const 源 = 按项目 ? null : 创建目标许可源(ctx);
  const 规则 = (sessionId, 变更) => ({ sessionId, createdAt: 100, cwd, worktree, branch: "develop",
    actions: ["status"], expiresAt: Date.now() + 600000, ...变更 });
  return { ctx, 交接, 源, 规则, 上线, 工具实例, 装工具, ...上线(rows[0].header), 归档: ctx.get("workspaceRegistry") };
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

async function 项目环境(t, 创建 = 创建项目接入端) {
  const e = await 环境(t, 隔离宿主, 创建);
  const { 归档, cwd, worktree, a, 宿主, m, owner } = e;
  const 项目 = await 归档.create(cwd);
  await 项目.attachSession(a);
  const 规则 = { cwd, worktree, branch: "develop", actions: ["status"], expiresAt: Date.now() + 600000 };
  const 配置 = (p = 规则) => 宿主.更新项目规则(项目.id, p);
  async function 选择() {
    const { items } = await m.列出(owner);
    assert.equal(items.length, 1);
    assert.ok(items[0].choiceId);
    const 页 = await m.预览(owner, items[0].choiceId);
    assert.ok(页.ok, 页.reason);
    return 页;
  }
  async function 发码() {
    const 码 = await m.生成(owner, (await 选择()).selectionId);
    assert.ok(码.ok, 码.reason);
    return 码;
  }
  return { ...e, 项目, 规则, 配置, 选择, 发码 };
}

test("RC5 项目子目录独立但 Git 根包含数据时，面板和宿主都不能授权", async t => {
  const { m, owner, 规则, 归档, 宿主, 根, 协调目录 } = await 规则环境(t);
  const cwd = join(根, "demo");
  mkdirSync(cwd);
  const git = (...args) => execFileSync("git", ["-C", 根, ...args], { windowsHide: true, stdio: "pipe" });
  git("init", "-b", "develop");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "fixture");
  const 项目 = await 归档.create(cwd);
  const p = m.列出项目(owner).items.find(x => x.cwd === cwd);
  assert.ok(p.choiceId);
  assert.deepEqual(await m.预览项目规则(owner, p.choiceId, "delivery", 1), { ok: false, reason: "waybill-data" });
  assert.equal(宿主.更新项目规则(项目.id, { ...规则, cwd, worktree: 根 }), false);
  for (const path of [根, join(根, "db"), 协调目录]) {
    const 项 = await 归档.create(path);
    assert.equal(宿主.更新项目规则(项.id, { ...规则, cwd: path, worktree: path }), false);
    const 行 = m.列出项目(owner).items.find(x => x.cwd === path);
    assert.equal(行.blocked, "waybill-data");
    assert.equal(行.choiceId, undefined);
    assert.equal(行.targetsId, undefined);
  }
});

test("RC5 独立的旧项目入口继续保护整个普通数据目录和历史队列", async t => {
  const e = await 规则环境(t);
  await e.宿主.关闭();
  const home = join(e.根, "host"), data = join(home, "waybill"), 相邻 = join(home, "waybill-other");
  const 重叠 = [home, data, join(data, "coord", "locks"), join(data, "profiles", "web"), join(data, "queues")];
  for (const path of [...重叠, 相邻]) {
    mkdirSync(path, { recursive: true });
    await e.归档.create(path);
  }
  const { m } = await e.打开(e.ctx, undefined, { 普通数据目录: data });
  const { items } = m.列出项目(e.owner);
  for (const path of 重叠) {
    const 行 = items.find(x => x.cwd === path);
    assert.equal(行.blocked, "waybill-data");
    assert.equal(行.rule, null);
    assert.ok(!("choiceId" in 行) && !("targetsId" in 行));
  }
  assert.ok(items.find(x => x.cwd === 相邻).choiceId);
});

test("D09 只有宿主指定项目中的活跃成员可选，浏览器不能提交目标或扩大权限", async t => {
  const { m, owner, 上线, rows, a, b, 规则, 配置, 宿主, worktree, 申请, 读取 } = await 项目环境(t);
  上线(rows[1].header);
  assert.deepEqual((await m.列出(owner)).items, []);
  assert.equal(宿主.更新项目规则("missing", 规则), false);
  assert.equal(配置({ ...规则, cwd: worktree }), false);
  assert.equal(配置(), true);
  规则.actions.push("dispatch");
  规则.branch = "other";
  assert.equal(m.更新项目规则, undefined);
  assert.equal((await m.列出({ ...owner })).reason, "forbidden");
  const { items } = await m.列出(owner);
  assert.equal(items.length, 1);
  assert.equal(items[0].sessionId, undefined);
  for (const x of [a, b, { sessionId: b }, "fake"]) assert.equal((await m.预览(owner, x)).ok, false);
  const 页 = await m.预览(owner, items[0].choiceId, 规则);
  assert.equal(页.sessionId, a);
  assert.equal(页.branch, "develop");
  assert.deepEqual(页.actions, ["status"]);
  const 码 = await m.生成(owner, 页.selectionId, 规则);
  const 审 = m.查阅(owner, 申请(码.code));
  assert.deepEqual(审.actions, ["status"]);
  assert.equal(审.branch, "develop");
  const ref = (await m.答复(owner, 审.reviewId, "approve")).binding;
  assert.deepEqual(await 读取(ref), { ok: true, value: a });
  const [行] = (await m.列出(owner)).items;
  assert.equal(行.blocked, "bound");
  assert.equal(行.choiceId, undefined);
  assert.deepEqual(await 读取(ref), { ok: true, value: a });
  assert.equal(配置(null), true);
  assert.deepEqual(await 读取(ref), { ok: false });
});

test("D09 项目移出立即作废绑定码，重新加入不恢复，删除项目清理待审", async t => {
  const { m, owner, 项目, 配置, a, 发码, 申请, 归档 } = await 项目环境(t);
  assert.ok(配置());
  const 码 = await 发码();
  await 项目.detachSession(a);
  assert.deepEqual(m.待绑定(owner), []);
  await 项目.attachSession(a);
  assert.equal(申请(码.code), null);
  const 审 = m.查阅(owner, 申请((await 发码()).code));
  assert.ok(审);
  await 归档.delete(项目.id);
  assert.deepEqual(m.待绑定(owner), []);
  assert.equal(await m.答复(owner, 审.reviewId, "approve"), null);
  assert.deepEqual((await m.列出(owner)).items, []);
});

test("D09 选择编号绑定当前管理连接和页面，过期、重复选择或刷新都不能发码", async t => {
  const { 配置, m, owner, 第二管理者, 选择 } = await 项目环境(t);
  assert.ok(配置());
  const 取编号 = async () => (await m.列出(owner)).items[0].choiceId;
  const 旧 = await 取编号(), 新 = await 取编号();
  assert.equal((await m.预览(owner, 旧)).ok, false);
  assert.equal((await m.预览(第二管理者, 新)).ok, false);
  const 页 = await m.预览(owner, 新);
  assert.ok(页.ok);
  assert.equal((await m.预览(owner, 新)).ok, false);
  assert.equal((await m.生成(第二管理者, 页.selectionId)).ok, false);
  const 待发 = m.生成(owner, 页.selectionId);
  const 刷新 = await 取编号();
  assert.equal((await 待发).ok, false);
  assert.equal((await m.生成(owner, 页.selectionId)).ok, false);
  const now = Date.now();
  const 时钟 = t.mock.method(Date, "now", () => now + 301000);
  assert.equal((await m.预览(owner, 刷新)).ok, false);
  时钟.mock.restore();
  assert.equal((await m.预览(owner, 刷新)).ok, false);
  const 再选 = await 选择();
  const 过期 = t.mock.method(Date, "now", () => now + 301000);
  assert.equal((await m.生成(owner, 再选.selectionId)).ok, false);
  过期.mock.restore();
  assert.equal((await m.生成(owner, 再选.selectionId)).ok, false);
  assert.deepEqual(m.待绑定(owner), []);
});

test("D09 规则替换阻止迟到查询、旧选择和发码，复核期间失去权限不产生绑定", async t => {
  const { 配置, 规则, m, owner, 发码, 选择, 申请, 宿主 } = await 项目环境(t);
  assert.ok(配置());
  const 迟到 = m.列出(owner);
  assert.ok(配置());
  assert.equal((await 迟到).ok, false);
  const [行] = (await m.列出(owner)).items;
  assert.ok(配置());
  assert.equal((await m.预览(owner, 行.choiceId)).ok, false);
  const 发码中 = m.生成(owner, (await 选择()).selectionId);
  assert.ok(配置());
  assert.equal((await 发码中).ok, false);
  const 审 = m.查阅(owner, 申请((await 发码()).code));
  const 批准中 = m.答复(owner, 审.reviewId, "approve");
  assert.equal(配置({ ...规则, actions: ["fake"] }), false);
  assert.equal(await 批准中, null);
  assert.equal(宿主.占用目标().size, 0);
  assert.deepEqual((await m.列出(owner)).items, []);
});

test("D09 新旧项目互不影响，工作树和分支由宿主限定，冷会话与旧入口不能获选", async t => {
  const { a, b, rows, 上线, m, owner, 规则, 配置, 项目, entries, 宿主, 归档, worktree } = await 项目环境(t);
  const 乙 = 上线(rows[1].header);
  await 项目.attachSession(b);
  乙.离开();
  assert.ok(配置({ ...规则, branch: "other" }));
  let { items } = await m.列出(owner);
  assert.equal(items.length, 1);
  assert.equal((await m.预览(owner, items[0].choiceId)).reason, "branch");
  // 再往上一级会覆盖库和锁，写规则时就应拒绝，并撤销旧范围。
  assert.equal(配置({ ...规则, worktree: dirname(dirname(worktree)) }), false);
  assert.deepEqual((await m.列出(owner)).items, []);
  for (const [根, 原因] of [[规则.cwd, "git-unavailable"], [dirname(worktree), "worktree"]]) {
    assert.ok(配置({ ...规则, worktree: 根 }));
    const 编号 = (await m.列出(owner)).items[0].choiceId;
    assert.equal((await m.预览(owner, 编号)).reason, 原因);
    assert.equal((await m.生成(owner, 编号)).ok, false);
  }
  assert.ok(配置());
  entries.push({ options: { name: "dsh-waybill", config: { sessionId: a } } });
  const 另项 = await 归档.create(worktree);
  上线({ id: "session-other", cwd: worktree, createdAt: 101 });
  await 另项.attachSession("session-other");
  assert.ok(宿主.更新项目规则(另项.id, { ...规则, cwd: worktree }));
  items = (await m.列出(owner)).items;
  assert.equal(items.length, 2);
  assert.equal(items.find(x => x.blocked === "legacy").choiceId, undefined);
  const 另选 = items.find(x => !x.blocked);
  await 归档.delete(项目.id);
  assert.equal((await m.预览(owner, 另选.choiceId)).sessionId, "session-other");
});

test("D09 项目移出时中止正在等待的操作，重新加入仍须收尾，普通改名不影响授权", async t => {
  const { m, owner, a, 配置, 项目, 发码, 申请, 读取, 宿主 } = await 项目环境(t);
  assert.ok(配置());
  const 审 = m.查阅(owner, 申请((await 发码()).code));
  const ref = (await m.答复(owner, 审.reviewId, "approve")).binding;
  await 项目.setTitle("项目改名");
  const 进入 = Promise.withResolvers(), 出口 = Promise.withResolvers();
  const 在途 = 读取(ref, (_, signal) => { 进入.resolve(signal); return 出口.promise; });
  try {
    const signal = await 进入.promise;
    await 项目.detachSession(a);
    assert.ok(signal.aborted);
    assert.deepEqual(await 在途, { ok: false });
    await 项目.attachSession(a);
    const [行] = (await m.列出(owner)).items;
    assert.equal(行.blocked, "unfinished");
    assert.equal(行.choiceId, undefined);
    assert.deepEqual(宿主.待收尾().map(x => x.sessionId), [a]);
  } finally { 出口.resolve("迟到"); }
});

test("D09 项目规则未列出也会到期，回拨不能恢复，旧计时器不撤新规则", async t => {
  const { m, owner, 配置, 规则 } = await 项目环境(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  try {
    assert.ok(配置({ ...规则, expiresAt: now + 500 }));
    t.mock.timers.tick(500);
    t.mock.timers.setTime(now);
    assert.deepEqual((await m.列出(owner)).items, []);
    assert.ok(配置({ ...规则, expiresAt: now + 500 }));
    assert.ok(配置());
    t.mock.timers.tick(600);
    assert.equal((await m.列出(owner)).items.length, 1);
  } finally { 配置(null); t.mock.timers.reset(); }
});

test("D09 取标题时规则被撤销，迟到的列表不再返回标题和选择编号", async t => {
  const { m, owner, 配置, ctx } = await 项目环境(t);
  assert.ok(配置());
  const 投影 = ctx.get("sessionProjections");
  const 方法 = t.mock.method(Object.getPrototypeOf(投影), "getProjections", () => {
    配置(null);
    return { values: { title: "不应返回" } };
  });
  try {
    assert.deepEqual(await m.列出(owner), { ok: false, reason: "unavailable" });
    assert.equal(方法.mock.callCount(), 1);
  } finally { 方法.mock.restore(); }
});

async function 提问环境(t, 创建, 预设 = true) {
  const e = await 项目环境(t, 创建);
  const { ctx, m, owner, a, 配置, 申请, 发码 } = e;
  if (预设) assert.ok(配置());
  const 检查 = (id = a, name = "ask_user_question", 其他 = {}) =>
    ctx.get("tools").checkGuards({ name, agent: { session: { header: { id } } }, ...其他 });
  const 复核 = async () => m.查阅(owner, 申请((await 发码()).code));
  const 批准 = async () => (await m.答复(owner, (await 复核()).reviewId, "approve")).binding;
  return { ...e, 检查, 复核, 批准 };
}

test("D10 仅批准后禁止绑定会话 legacy 和 timed 提问，手动对话同样受限，收尾后恢复", async t => {
  const { m, owner, a, b, 宿主, 发码, 检查, 申请, 批准, 读取 } = await 提问环境(t);
  assert.equal(检查(), undefined);
  const 码 = await 发码();
  assert.equal(检查(), undefined);
  const 审 = m.查阅(owner, 申请(码.code));
  assert.equal(检查(), undefined);
  assert.deepEqual(await m.答复(owner, 审.reviewId, "reject"), { approved: false });
  assert.equal(检查(), undefined);
  const ref = await 批准();
  assert.match(检查().reason, /待确认事项/);
  assert.match(检查(a, "ask_user_question", { input: { questions: [{}] }, timeoutMs: 30000 }).reason, /待确认事项/);
  assert.equal(检查(b), undefined);
  assert.equal(检查(a, "bash"), undefined);
  assert.equal(检查(a, "approval"), undefined);
  assert.deepEqual(await 读取(ref), { ok: true, value: a });
  assert.equal(m.撤销(owner, ref), true);
  assert.match(检查().reason, /待确认事项/);
  assert.equal(宿主.释放(ref), true);
  assert.equal(检查(), undefined);
});

test("D10 真实工具执行链中独立审批仍可拒绝，批准也不能跳过提问限制", async t => {
  const { ctx, a, b, 批准 } = await 提问环境(t);
  const tools = ctx.get("tools"), 审批 = [], 执行 = [];
  const 工具 = ["ask_user_question", "ordinary"].map(name => ({
    name, description: "fixture", parameters: { type: "object", properties: {} },
    output: { schema: { type: "string" }, render: () => [{ type: "text", text: "ok" }] },
    async execute(_, exec) { 执行.push([name, exec.agent.session.header.id]); return "ok"; },
  }));
  tools.setRoot({ include() { return () => {}; }, get: n => 工具.find(x => x.name === n), getAll: () => 工具 });
  let 允许 = true;
  ctx.on("tools/pre-execute", () => ({ kind: "ask" }));
  ctx.provide("approval", { async request({ toolName }) {
    审批.push(toolName);
    return 允许 ? "allowed-once" : "rejected";
  } });
  async function 调用(id, name, args = {}) {
    const { results } = await tools.execute({
      agent: { session: { header: { id } } }, signal: new AbortController().signal,
      calls: [{ type: "tool_call", name, id: "test", arguments: JSON.stringify(args) }],
    });
    return results[0].result;
  }
  await 批准();
  const 问 = "ask_user_question";
  assert.match((await 调用(a, 问)).error.message, /待确认事项/);
  assert.match((await 调用(a, 问, { questions: [{}], timeoutMs: 1000 })).error.message, /待确认事项/);
  assert.equal((await 调用(b, 问)).value, "ok");
  允许 = false;
  assert.match((await 调用(a, "ordinary")).error.message, /rejected/);
  允许 = true;
  assert.equal((await 调用(a, "ordinary")).value, "ok");
  assert.deepEqual(审批, [问, 问, 问, "ordinary", "ordinary"]);
  assert.deepEqual(执行, [[问, b], ["ordinary", a]]);
});

test("D10 热重开保留未收尾保护，竞争打开失败不撤旧拦截，遗留核实后才解除", async t => {
  const { 检查, 批准, 打开, 宿主, 读取 } = await 提问环境(t);
  const ref = await 批准();
  await assert.rejects(打开);
  assert.match(检查().reason, /待确认事项/);
  await 宿主.关闭();
  assert.match(检查().reason, /待确认事项/);
  assert.deepEqual(await 读取(ref), { ok: false });
  const 新 = await 打开();
  assert.match(检查().reason, /待确认事项/);
  assert.deepEqual(await 新.读取(ref), { ok: false });
  assert.equal(新.宿主.释放({ ...ref, revision: ref.revision + 1 }), false);
  assert.match(检查().reason, /待确认事项/);
  assert.equal(新.宿主.释放(ref), true);
  assert.equal(检查(), undefined);
});

test("D10 工具服务卸载中止在途调用，替接后恢复遗留保护，旧授权不能复活", async t => {
  const { 工具实例, 装工具, 检查, 批准, 宿主, 读取 } = await 提问环境(t);
  const ref = await 批准();
  const 进入 = Promise.withResolvers(), 出口 = Promise.withResolvers();
  const 在途 = 读取(ref, (_, signal) => { 进入.resolve(signal); return 出口.promise; });
  const signal = await 进入.promise;
  try {
    await 工具实例.dispose();
    assert.ok(signal.aborted);
    assert.deepEqual(await 在途, { ok: false });
    await 装工具();
    assert.match(检查().reason, /待确认事项/);
    assert.equal(宿主.释放(ref), false);
    assert.deepEqual(await 读取(ref), { ok: false });
  } finally { 出口.resolve("迟到"); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(宿主.释放(ref), true);
  assert.equal(检查(), undefined);
});

test("D10 服务缺失、拒绝注册或空注册都禁止发码，旧决定不能跨服务重新使用", async t => {
  const { ctx, 工具实例, 装工具, 复核, m, owner, 选择, 检查 } = await 提问环境(t);
  const 审 = await 复核();
  await 工具实例.dispose();
  const 试发 = async () => m.生成(owner, (await 选择()).selectionId);
  assert.equal((await 试发()).reason, "guard-unavailable");
  for (const guard of [() => { throw new Error("failed"); }, () => () => {}]) {
    const 卸载 = ctx.provide("tools", { guard, checkGuards: () => undefined });
    assert.equal((await 试发()).reason, "guard-unavailable");
    await 卸载();
  }
  await 装工具();
  assert.equal(await m.答复(owner, 审.reviewId, "approve"), null);
  assert.ok((await 试发()).ok);
  assert.equal(检查(), undefined);
});

test("D10 工具核验抛错先撤权并告警，保留仍生效的拦截，不干扰其他监听", async t => {
  const { ctx, 检查, 批准, 读取, 宿主, b } = await 提问环境(t);
  const tools = ctx.get("tools");
  const 注销 = tools.guard(exec => exec.name === "ask_user_question" && exec.agent?.session?.header?.id === b ? "其他实例" : undefined);
  const ref = await 批准();
  const 日志 = t.mock.method(console, "error", () => {});
  const 故障 = t.mock.method(Object.getPrototypeOf(tools), "checkGuards", () => { throw new Error("private"); });
  try {
    assert.deepEqual(await 读取(ref), { ok: false });
    assert.equal(日志.mock.callCount(), 1);
    assert.match(日志.mock.calls[0].arguments[0], /动态提问保护/);
    assert.doesNotMatch(日志.mock.calls[0].arguments[0], /private/);
  } finally { 故障.mock.restore(); 日志.mock.restore(); }
  assert.match(检查().reason, /待确认事项/);
  assert.deepEqual(await 读取(ref), { ok: false });
  assert.equal(宿主.释放(ref), true);
  await 宿主.关闭();
  assert.equal(检查(), undefined);
  assert.equal(检查(b).reason, "其他实例");
  注销();
});

test("D10 重建宿主按占位库恢复保护，不恢复凭据或绑定，不需先选择会话", async t => {
  const { a, rows, 服务, cwd, worktree, ctx, 批准, 打开, 宿主 } = await 提问环境(t);
  const ref = await 批准();
  await 宿主.关闭();
  await ctx.fiber.dispose();
  const 新 = await 隔离宿主(t, { 服务, rows, cwd, worktree, 按项目: true });
  const 检查 = () => 新.ctx.get("tools").checkGuards({ name: "ask_user_question", agent: { session: 新.live } });
  assert.equal(检查(), undefined);
  const 接管 = await 打开(新.ctx);
  assert.match(检查().reason, /待确认事项/);
  assert.deepEqual(接管.宿主.待收尾().map(x => x.sessionId), [a]);
  assert.deepEqual(await 接管.读取(ref), { ok: false });
  assert.equal(接管.宿主.释放(ref), true);
  assert.equal(检查(), undefined);
});

async function 派工环境(t, 创建) {
  const e = await 提问环境(t, 创建);
  const 规则 = { ...e.规则, actions: ["dispatch", "status"] };
  assert.ok(e.配置(规则));
  const 协调 = 取协调器(e.协调目录);
  const 会话键 = "session:" + e.a, 工作树键 = "worktree:" + 规范化路径(e.worktree);
  const 凭据 = (请求, 变更) => e.结单.set(请求.executionId, {
    ...请求, 已确认停止: true, 证据已核验: true, 终态已发布: true, ...变更,
  });
  return { ...e, 规则, 协调, 会话键, 工作树键, 凭据 };
}

test("D11 同会话两库只能有一个消费者，静态任务锁未知时不抢占", async t => {
  const { 根, 打开, 项目, 规则, ctx, owner, a, 协调, 会话键, 复核, m, 宿主 } = await 派工环境(t);
  const 目录 = join(根, "second");
  const 乙 = await 打开(ctx, { 目录, 库号: await 初始化占位库(目录) });
  assert.ok(乙.宿主.更新项目规则(项目.id, 规则));
  const 旧锁 = 协调.尝试取锁(会话键, { 会话: a, 编号: "old" });
  assert.ok(旧锁.ok);
  assert.equal(await 复核(), null);
  assert.equal(协调.读锁(会话键).值.令牌, 旧锁.令牌);
  assert.ok(协调.释放锁(会话键, 旧锁.令牌));
  const 甲页 = await 复核();
  const [行] = (await 乙.m.列出(owner)).items;
  const 预览 = await 乙.m.预览(owner, 行.choiceId);
  const 码 = await 乙.m.生成(owner, 预览.selectionId);
  const 乙页 = 乙.m.查阅(owner, 乙.申请(码.code));
  assert.ok(甲页 && 乙页);
  const 批准 = await m.答复(owner, 甲页.reviewId, "approve");
  assert.ok(批准.approved);
  assert.equal(await 乙.m.答复(owner, 乙页.reviewId, "approve"), null);
  assert.equal(乙.宿主.占用目标().size, 0);
  assert.equal(协调.尝试取锁(会话键, { 编号: "legacy" }).ok, false);
  assert.equal(宿主.释放(批准.binding), false);
});

test("D11 并发派工只投递一次，停止、证据、终态和执行身份缺一不可", async t => {
  const { 派工, 批准, 读取, 宿主, 凭据, 会话键, 工作树键, 协调, a } = await 派工环境(t);
  const ref = await 批准();
  assert.equal(协调.读锁(工作树键).状态, "不存在");
  let 次数 = 0;
  const 投递 = async (_, signal, 有效, id) => {
    assert.ok(有效() && !signal.aborted);
    assert.equal(协调.读锁(工作树键).值.编号, id);
    assert.equal(宿主.待核查执行()[0].executionId, id);
    次数++;
    return id;
  };
  const 结果 = await Promise.all([派工(ref, 投递), 派工(ref, 投递)]);
  assert.equal(次数, 1);
  assert.equal(结果.filter(x => x.ok).length, 1);
  const [项] = 宿主.待核查执行();
  assert.deepEqual(项, { ...ref, sessionId: a, executionId: 结果.find(x => x.ok).value });
  assert.equal(宿主.核实结单(项), false);
  for (const 错 of [{ 已确认停止: false }, { 证据已核验: false }, { 终态已发布: false },
    { sessionId: "other" }, { bindingId: "other" }, { revision: ref.revision + 1 }, { executionId: "other" }]) {
    凭据(项, 错);
    assert.equal(宿主.核实结单(项), false);
  }
  assert.equal(协调.读锁(工作树键).状态, "好");
  assert.deepEqual(await 读取(ref), { ok: true, value: a });
  凭据(项);
  assert.ok(宿主.核实结单(项));
  assert.equal(协调.读锁(会话键).状态, "好");
  assert.equal(协调.读锁(工作树键).状态, "不存在");
  assert.ok((await 派工(ref, 投递)).ok);
  assert.equal(宿主.核实结单(项), false);
  assert.equal(次数, 2);
});

test("D11 工作树竞争不执行处理器，清锁失败不解除保护，复核后可重试", async t => {
  const { 派工, 批准, 宿主, m, owner, 检查, 凭据, 工作树键, 协调 } = await 派工环境(t);
  const ref = await 批准();
  const 锁 = 协调.尝试取锁(工作树键, { 编号: "other" });
  let 次数 = 0;
  const 投递 = () => ++次数;
  assert.equal((await 派工(ref, 投递)).ok, false);
  assert.equal(次数, 0);
  assert.deepEqual(宿主.待核查执行(), []);
  assert.ok(协调.释放锁(工作树键, 锁.令牌));
  assert.ok((await 派工(ref, 投递)).ok);
  assert.equal(次数, 1);
  const [项] = 宿主.待核查执行();
  凭据(项);
  assert.ok(m.撤销(owner, ref));
  const 故障 = t.mock.method(协调, "释放锁", () => false);
  try {
    assert.equal(宿主.核实结单(项), false);
    assert.equal(宿主.释放(ref), false);
    assert.match(检查().reason, /待确认事项/);
  } finally { 故障.mock.restore(); }
  assert.ok(宿主.核实结单(项));
  assert.ok(宿主.释放(ref));
  assert.equal(检查(), undefined);
});

test("D11 撤权后投递仍在途，即使已有同号凭据也不得放行", async t => {
  const { 派工, 批准, 宿主, m, owner, 检查, 凭据 } = await 派工环境(t);
  const ref = await 批准();
  const 进入 = Promise.withResolvers(), 退出 = Promise.withResolvers();
  const 在途 = 派工(ref, () => { 进入.resolve(); return 退出.promise; });
  await 进入.promise;
  const [项] = 宿主.待核查执行();
  凭据(项);
  try {
    assert.ok(m.撤销(owner, ref));
    assert.deepEqual(await 在途, { ok: false });
    assert.equal(宿主.核实结单(项), false);
    assert.equal(宿主.释放(ref), false);
    assert.match(检查().reason, /待确认事项/);
  } finally { 退出.resolve(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(宿主.核实结单(项));
  assert.ok(宿主.释放(ref));
});

test("D11 投递抛错后重开只恢复待核查记录，旧授权和宽松回调均不能放行", async t => {
  const { 派工, 批准, 宿主, 打开, 检查, 凭据, 协调, 工作树键, 会话键 } = await 派工环境(t);
  const ref = await 批准();
  assert.deepEqual(await 派工(ref, () => { throw new Error("回执丢失"); }), { ok: false });
  const [项] = 宿主.待核查执行();
  assert.ok(项.executionId);
  await 宿主.关闭();
  const 新 = await 打开();
  assert.deepEqual(新.宿主.待核查执行(), [项]);
  assert.equal(新.宿主.释放(ref), false);
  assert.equal(新.宿主.核实结单(项), false);
  assert.deepEqual(await 新.读取(ref), { ok: false });
  assert.match(检查().reason, /待确认事项/);
  凭据(项);
  assert.ok(新.宿主.核实结单(项));
  assert.ok(新.宿主.释放(ref));
  assert.equal(检查(), undefined);
  for (const key of [会话键, 工作树键]) assert.equal(协调.读锁(key).状态, "不存在");
});

test("D11 消费者令牌被替换后长等待自行中止，不删除新持有者的锁", async t => {
  const { 批准, 读取, 会话键, 协调, 宿主, 检查 } = await 派工环境(t);
  const ref = await 批准();
  const 进入 = Promise.withResolvers(), 退出 = Promise.withResolvers();
  const 在途 = 读取(ref, (_, signal) => { 进入.resolve(signal); return 退出.promise; });
  const signal = await 进入.promise;
  const 旧 = 协调.读锁(会话键).值;
  try {
    assert.ok(协调.释放锁(会话键, 旧.令牌));
    const 新 = 协调.尝试取锁(会话键, { 编号: 旧.编号 });
    assert.ok(新.ok);
    let 限时;
    const 超时 = new Promise(resolve => { 限时 = setTimeout(resolve, 8000, null); });
    try { assert.deepEqual(await Promise.race([在途, 超时]), { ok: false }); }
    finally { clearTimeout(限时); }
    assert.ok(signal.aborted);
    assert.match(检查().reason, /待确认事项/);
    assert.equal(协调.读锁(会话键).值.令牌, 新.令牌);
  } finally { 退出.resolve(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(宿主.释放(ref), false);
});

test("D11 工作树锁在收尾前丢失或被替换，不能仅凭收尾依据清锁放行", async t => {
  const { 批准, 派工, 宿主, m, owner, 协调, 工作树键, 凭据 } = await 派工环境(t);
  const ref = await 批准();
  assert.ok((await 派工(ref, () => "sent")).ok);
  const [项] = 宿主.待核查执行();
  凭据(项);
  assert.ok(m.撤销(owner, ref));
  assert.ok(协调.释放锁(工作树键, 协调.读锁(工作树键).值.令牌));
  assert.equal(宿主.核实结单(项), false);
  const 锁 = 协调.尝试取锁(工作树键, { 编号: 项.executionId });
  assert.equal(宿主.核实结单(项), false);
  assert.equal(宿主.释放(ref), false);
  assert.equal(协调.读锁(工作树键).值.令牌, 锁.令牌);
});

function 注入占位故障(t) {
  const 原准备 = DatabaseSync.prototype.prepare;
  let 剩余 = 0, 丢回执 = false;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    const 语句 = 原准备.call(this, sql);
    if (!sql.startsWith("UPDATE reservations SET")) return 语句;
    return { run(...参数) {
      if (!剩余 || --剩余) return 语句.run(...参数);
      if (丢回执) 语句.run(...参数);
      throw new Error("模拟占位写入故障");
    } };
  });
  return (第几次, 提交后 = false) => { 剩余 = 第几次; 丢回执 = 提交后; };
}

test("D11 投递前持久登记失败不触发处理器，确认没写入才撤回新锁，丢回执则保留待核查", async t => {
  const 故障 = 注入占位故障(t);
  for (const 提交后 of [false, true]) {
    const { 批准, 派工, 宿主, 打开, 工作树键, 协调 } = await 派工环境(t);
    const ref = await 批准();
    let 次数 = 0;
    故障(1, 提交后);
    assert.deepEqual(await 派工(ref, () => 次数++), { ok: false });
    assert.equal(次数, 0);
    assert.equal(宿主.待核查执行(), null);
    const 新 = await 打开();
    assert.equal(新.宿主.待核查执行().length, 提交后 ? 1 : 0);
    assert.equal(协调.读锁(工作树键).状态, 提交后 ? "好" : "不存在");
    assert.equal(新.宿主.释放(ref), !提交后);
  }
});

test("D11 清锁后更新占位失败，重开按持久清锁记录复核，不伪造完成", async t => {
  const 故障 = 注入占位故障(t);
  const { 批准, 派工, 宿主, 打开, 凭据, 结单, 协调, 会话键, 工作树键, 检查 } = await 派工环境(t);
  const ref = await 批准();
  assert.ok((await 派工(ref, () => "sent")).ok);
  const [项] = 宿主.待核查执行();
  凭据(项);
  故障(2);
  assert.equal(宿主.核实结单(项), false);
  assert.equal(协调.读锁(工作树键).状态, "不存在");
  const 二 = await 打开();
  assert.deepEqual(二.宿主.待核查执行(), [项]);
  结单.clear();
  assert.equal(二.宿主.核实结单(项), false);
  assert.equal(二.宿主.释放(ref), false);
  凭据(项);
  assert.ok(二.宿主.核实结单(项));
  故障(2);
  assert.equal(二.宿主.释放(ref), false);
  assert.equal(协调.读锁(会话键).状态, "不存在");
  assert.match(检查().reason, /待确认事项/);
  const 三 = await 打开();
  assert.ok(三.宿主.释放(ref));
  assert.equal(检查(), undefined);
});

test("D11 遗留占位不能通过替换协调目录或跳过宿主收尾判断解除", async t => {
  const { 批准, 宿主, 根, 打开, ctx, 检查, 协调, 会话键 } = await 派工环境(t);
  const ref = await 批准();
  await 宿主.关闭();
  const 协调目录 = join(根, "other-coord");
  mkdirSync(协调目录);
  const 二 = await 打开(ctx, undefined, { 协调目录 });
  assert.equal(二.宿主.释放(ref), false);
  assert.match(检查().reason, /待确认事项/);
  assert.equal(协调.读锁(会话键).状态, "好");
  await 二.宿主.关闭();
  let 通过 = false;
  const 三 = await 打开(ctx, undefined, { 核实遗留收尾: () => 通过 });
  assert.equal(三.宿主.释放(ref), false);
  通过 = true;
  assert.ok(三.宿主.释放(ref));
  assert.equal(检查(), undefined);
});

async function 执行环境(t, 托管 = false, 预设 = true, 额外 = {}) {
  const hook = registerHooks({
    resolve: (名, ctx, next) => 名 === "@deepseek-ai/dsh-llm"
      ? { shortCircuit: true, url: 模块地址("dsh-llm") } : next(名, ctx),
  });
  let 内核;
  try { 内核 = await import("./legacy-index.mjs"); }
  finally { hook.deregister(); }
  const 控制器 = { resolveAgent: async id => id === a ? { agent } : { error: "wrong target" } };
  let 卸载控制器;
  function 创建(ctx, 库, 选项) {
    if (!卸载控制器) 卸载控制器 = ctx.provide("sessionController", 控制器);
    return (托管 ? 内核.启动执行宿主 : 内核.创建执行接入端)(ctx, 库, { ...选项, ...额外 });
  }
  const e = 预设 ? await 派工环境(t, 创建) : await 提问环境(t, 创建, false);
  const { ctx, a, live, 宿主, 根, git, worktree } = e;
  const 发 = (type, data, session = live) =>
    session.append(type, data, type.endsWith("/message") ? { surfaceOp: "append" } : undefined);
  const 文件 = join(worktree, "sample.txt");
  writeFileSync(文件, "before\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "baseline");
  const 已投 = Promise.withResolvers();
  const 完成 = (消息, turn = 3) => {
    发("turn/start", { turn });
    发("user/message", { id: 消息.id });
    writeFileSync(文件, "中文交付\n");
    发("assistant/message", { turn, message: { content: [{ type: "text", text: "完成" }] } });
    发("turn/end", { turn, reason: { kind: "completed" } });
  };
  const agent = {
    session: live, whenIdle: async () => {},
    followup(消息) { 已投.resolve(消息); 完成(消息); },
  };
  ctx.on("session/flush", session => assert.equal(session, live));
  const ref = 预设 ? await e.批准() : undefined;
  const 记录 = (当前宿主 = 宿主) => {
    const [项] = 当前宿主.待核查执行();
    const id = 项.executionId, 路径 = join(根, "db", id);
    const 文件 = 后缀 => join(路径, id + "-" + 后缀);
    const 读 = 后缀 => JSON.parse(readFileSync(文件(后缀), "utf8"));
    return { 项, id, 路径, 文件, 读 };
  };
  return { ...e, agent, 已投, 完成, 发, ref, 记录, 控制器, 卸载控制器,
    执行: () => e.派工(ref, "仅修改 sample.txt") };
}

test("D12 单次执行经真实 Git 采集和终态复核，复用面板锁，不启动静态队列", async t => {
  const { ref, 执行, 派工, 已投, 记录, 宿主, 协调, 工作树键, 会话键 } = await 执行环境(t);
  assert.deepEqual(await 派工(ref, () => assert.fail()), { ok: false });
  assert.deepEqual(宿主.待核查执行(), []);
  const 结果 = await 执行();
  const { 项, id, 路径, 文件, 读 } = 记录();
  assert.deepEqual(结果, { ok: true, value: { executionId: id } }, readdirSync(路径).join(","));
  assert.match((await 已投.promise).content[0].text, /禁止使用动态提问/);
  assert.deepEqual(协调.列锁().map(x => x.键).sort(), [工作树键, 会话键].sort());
  assert.equal(读("状态.json").状态, "已完成");
  assert.equal(读("证据.json").执行ID, id);
  assert.equal(读("证据凭证.json").采集代次, 1);
  assert.match(readFileSync(文件("diff.txt"), "utf8"), /中文交付/);
  assert.ok(!existsSync(文件("请求.json")));
  assert.ok(宿主.核实结单(项));
  assert.equal(协调.读锁(工作树键).状态, "不存在");
  assert.equal(协调.读锁(会话键).状态, "好");
});

test("D12 重启后逐项重读证据，身份、代次、交付、停止和发布记录均不可缺", async t => {
  const { 执行, 宿主, 记录, 打开, ref, 凭据, 协调, 工作树键, 检查 } = await 执行环境(t);
  assert.ok((await 执行()).ok);
  const { 项, 文件, 路径 } = 记录();
  凭据(项);
  await 宿主.关闭();
  const 新 = await 打开();
  const 核 = () => 新.宿主.核实结单(项);
  assert.deepEqual(新.宿主.待核查执行(), [项]);
  assert.equal(新.宿主.释放(ref), false);
  const 管理 = join(路径, "admin");
  const 账 = join(管理, "采集账本");
  for (const [p, 修改] of [
    [文件("恢复.json"), { sessionId: "other" }], [文件("恢复.json"), { revision: 2 }],
    [文件("恢复.json"), { bindingId: "other" }], [文件("基线.json"), { 执行ID: "old" }],
    [文件("状态.json"), { 阶段: "结单中" }], [文件("状态.json"), { 采集代次: 0 }],
    [文件("状态.json"), { 需要人工核查: true }], [文件("证据.json"), { 证据完整: false }],
    [文件("证据凭证.json"), { 采集代次: 2 }], [文件("证据凭证.json"), { 执行ID: "old" }],
    [join(管理, "stop.json"), { 轮次: 4 }], [join(账, readdirSync(账)[0]), { 最近代次: 2 }],
    [文件("diff.txt"), "new diff"], [文件("证据凭证.json")], [文件("证据.json")],
    [join(管理, "stop.json")], [文件("状态.json")], [join(账, readdirSync(账)[0])],
  ]) {
    const 原始 = readFileSync(p);
    try {
      if (!修改) rmSync(p);
      else writeFileSync(p, typeof 修改 === "string" ? 修改 : JSON.stringify({ ...JSON.parse(原始), ...修改 }));
      assert.equal(核(), false, p);
      assert.equal(协调.读锁(工作树键).状态, "好");
      assert.equal(existsSync(p), !!修改);
    } finally { writeFileSync(p, 原始); }
  }
  assert.ok(核());
  assert.equal(协调.读锁(工作树键).状态, "不存在");
  assert.match(检查().reason, /待确认事项/);
  assert.ok(新.宿主.释放(ref));
  assert.equal(检查(), undefined);
});

test("D12 收敛前撤权，中止等待但保留核实路径，原执行完成后才能释放", async t => {
  const { 执行, 宿主, agent, 记录, ref, m, owner, 协调, 工作树键 } = await 执行环境(t);
  const 进入 = Promise.withResolvers(), 继续 = Promise.withResolvers();
  agent.whenIdle = () => { 进入.resolve(); return 继续.promise; };
  const 结果 = 执行();
  await 进入.promise;
  const { 项, 读 } = 记录();
  try {
    assert.ok(m.撤销(owner, ref));
    assert.deepEqual(await 结果, { ok: false });
    assert.equal(宿主.核实结单(项), false);
    assert.equal(宿主.释放(ref), false);
    assert.equal(协调.读锁(工作树键).状态, "好");
    assert.notEqual(读("状态.json").阶段, "已结束");
  } finally { 继续.resolve(); }
  for (let i = 0; i < 100 && 宿主.待核查执行().length; i++) {
    await 等待(20);
    宿主.核实结单(项);
  }
  assert.deepEqual(宿主.待核查执行(), []);
  assert.ok(宿主.释放(ref));
});

test("D12 终态提前出现，不能冒充本执行完成发布", async t => {
  const { 执行, 宿主, agent, 记录, 凭据 } = await 执行环境(t);
  agent.whenIdle = async () => {
    const { 文件, 读 } = 记录();
    writeFileSync(文件("状态.json"), JSON.stringify({ ...读("状态.json"),
      阶段: "已结束", 状态: "已完成", 收敛状态: "已收敛", 工作区可接单: true }));
  };
  assert.deepEqual(await 执行(), { ok: false });
  const { 项 } = 记录();
  凭据(项);
  assert.equal(宿主.核实结单(项), false);
});

for (const 故障 of ["投递抛错", "flush 失败", "flush 无确认", "轮次冲突", "消息不符", "收敛异常", "收敛无承诺"]) {
  test("D12 同步事件后" + 故障 + "保留占位，重启不重投也不采信宽松回调", async t => {
    const { ctx, 记录, 执行, agent, 完成, 发, 宿主, 打开, 凭据, ref, 协调, 工作树键 } = await 执行环境(t);
    let 次数 = 0;
    agent.followup = 消息 => {
      次数++;
      完成(故障 === "消息不符" ? { id: "other" } : 消息);
      if (故障 === "投递抛错") throw new Error("unknown");
      if (故障 === "轮次冲突") 发("turn/start", { turn: 4 });
    };
    if (故障 === "收敛异常") agent.whenIdle = async () => { throw new Error("unknown"); };
    if (故障 === "收敛无承诺") agent.whenIdle = () => undefined;
    if (故障 === "flush 无确认") t.mock.method(Object.getPrototypeOf(ctx.get("sessions")), "flush", async () => false);
    if (故障 === "flush 失败") t.mock.method(Object.getPrototypeOf(ctx.get("sessions")), "flush",
      async () => { throw new Error("unknown"); });
    assert.deepEqual(await 执行(), { ok: false });
    const { 项, 文件 } = 记录();
    assert.equal(existsSync(文件("证据.json")), false);
    凭据(项);
    assert.equal(宿主.核实结单(项), false);
    await 宿主.关闭();
    const 新 = await 打开();
    assert.deepEqual(新.宿主.待核查执行(), [项]);
    assert.equal(新.宿主.核实结单(项), false);
    assert.equal(新.宿主.释放(ref), false);
    assert.equal(协调.读锁(工作树键).状态, "好");
    assert.equal(次数, 1);
  });
}

test("D12 终态发布后保存摘要失败，重启按实际提交结果复核，不重投", async t => {
  const 故障 = 注入占位故障(t);
  for (const 提交后 of [false, true]) {
    const { 根, 执行, 宿主, 打开, 凭据, ref, 协调, 工作树键, agent } = await 执行环境(t);
    const 投递 = t.mock.method(agent, "followup");
    故障(2, 提交后);
    assert.deepEqual(await 执行(), { ok: false });
    assert.equal(宿主.待核查执行(), null);
    const 新 = await 打开();
    const [项] = 新.宿主.待核查执行();
    const 终态 = join(根, "db", 项.executionId, 项.executionId + "-状态.json");
    assert.equal(JSON.parse(readFileSync(终态, "utf8")).状态, "已完成");
    凭据(项);
    assert.equal(新.宿主.核实结单(项), 提交后);
    assert.equal(新.宿主.释放(ref), 提交后);
    assert.equal(协调.读锁(工作树键).状态, 提交后 ? "不存在" : "好");
    assert.equal(投递.mock.callCount(), 1);
  }
});

test("D13 正常交付自动复核，连续派工沿用会话占位，撤权后释放", async t => {
  const { 执行, 协调, 工作树键, 会话键, 宿主, 检查, m, owner, ref } = await 执行环境(t, true);
  const 一 = await 执行();
  assert.ok(一.ok);
  assert.deepEqual(宿主.待核查执行(), []);
  assert.equal(协调.读锁(工作树键).状态, "不存在");
  assert.equal(协调.读锁(会话键).状态, "好");
  assert.match(检查().reason, /待确认事项/);
  const 二 = await 执行();
  assert.ok(二.ok);
  assert.notEqual(二.value.executionId, 一.value.executionId);
  assert.ok(m.撤销(owner, ref));
  await 等待(0);
  assert.deepEqual(宿主.待收尾(), []);
  assert.equal(协调.读锁(会话键).状态, "不存在");
  assert.equal(检查(), undefined);
});

test("D13 解析会话失败确认未投递，自动清工作树锁，不重试且授权仍可用", async t => {
  const { ctx, 执行, 宿主, 协调, 工作树键, 会话键, 读取, ref, agent } = await 执行环境(t, true);
  const 投递 = t.mock.method(agent, "followup");
  const 解析 = t.mock.method(ctx.get("sessionController"), "resolveAgent", async () => { throw new Error("unavailable"); });
  try { assert.deepEqual(await 执行(), { ok: false }); }
  finally { 解析.mock.restore(); }
  assert.equal(投递.mock.callCount(), 0);
  assert.deepEqual(宿主.待核查执行(), []);
  assert.equal(协调.读锁(工作树键).状态, "不存在");
  assert.equal(协调.读锁(会话键).状态, "好");
  assert.ok((await 读取(ref)).ok);
});

test("D13 解析中关闭，重开可释放未投递占位，迟到解析不得送达", async t => {
  const { ctx, 执行, 宿主, 协调, 工作树键, 会话键, 打开, ref, agent, 检查 } = await 执行环境(t, true);
  const 进入 = Promise.withResolvers(), 恢复 = Promise.withResolvers();
  const 投递 = t.mock.method(agent, "followup");
  t.mock.method(ctx.get("sessionController"), "resolveAgent", () => { 进入.resolve(); return 恢复.promise; });
  const 请求 = 执行();
  await 进入.promise;
  const 关闭 = 宿主.关闭();
  assert.equal(关闭, 宿主.关闭());
  await 关闭;
  assert.deepEqual(await 请求, { ok: false });
  assert.match(检查().reason, /待确认事项/);
  const 新 = await 打开();
  恢复.resolve({ agent });
  await 等待(5);
  assert.equal(投递.mock.callCount(), 0);
  assert.equal(检查(), undefined);
  assert.deepEqual(新.宿主.待收尾(), []);
  assert.equal(协调.读锁(工作树键).状态, "不存在");
  assert.equal(协调.读锁(会话键).状态, "不存在");
  assert.equal((await 新.读取(ref)).ok, false);
});

test("D13 投递中关闭再重开，迟到的会话事件和回执不能触发采集或释放", async t => {
  const { 执行, 宿主, agent, 完成, 记录, 检查, 打开, 协调, 工作树键, ref, 凭据 } = await 执行环境(t, true);
  const 投递 = Promise.withResolvers(), 返回 = Promise.withResolvers();
  let 次数 = 0;
  agent.followup = 消息 => { 次数++; 投递.resolve(消息); return 返回.promise; };
  const 请求 = 执行();
  const 消息 = await 投递.promise;
  const { 项, 文件 } = 记录();
  await 宿主.关闭();
  assert.deepEqual(await 请求, { ok: false });
  const 状态 = readFileSync(文件("状态.json"));
  const 新 = await 打开();
  完成(消息);
  返回.resolve();
  await 等待(10);
  凭据(项);
  assert.equal(次数, 1);
  assert.deepEqual(新.宿主.待核查执行(), [项]);
  assert.deepEqual(readFileSync(文件("状态.json")), 状态);
  assert.equal(existsSync(文件("证据.json")), false);
  assert.equal(新.宿主.核实结单(项), false);
  assert.equal(新.宿主.释放(ref), false);
  assert.match(检查().reason, /待确认事项/);
  assert.equal(协调.读锁(工作树键).值.编号, 项.executionId);
});

test("D13 投递标记写盘失败，提交回执不明时重启保留保护，未提交时可放行", async t => {
  const 故障 = 注入占位故障(t);
  for (const 提交后 of [false, true]) {
    const { agent, 执行, 宿主, 协调, 会话键, 工作树键, 打开, 检查 } = await 执行环境(t, true);
    const 投递 = t.mock.method(agent, "followup");
    故障(2, 提交后);
    assert.deepEqual(await 执行(), { ok: false });
    await 宿主.已关闭;
    const 新 = await 打开();
    assert.equal(投递.mock.callCount(), 0);
    assert.equal(新.宿主.待核查执行().length, 提交后 ? 1 : 0);
    assert.equal(!!检查(), 提交后);
    for (const 键 of [会话键, 工作树键]) assert.equal(协调.读锁(键).状态, 提交后 ? "好" : "不存在");
  }
});

test("D13 终态摘要提交后回执丢失，重开先保护再复核，损坏和锁被换均不放行", async t => {
  const 故障 = 注入占位故障(t);
  for (const 情形 of ["正常", "证据缺失", "换锁", "丢锁"]) {
    const { 根, agent, 执行, 宿主, 协调, 会话键, 工作树键, 打开, 检查 } = await 执行环境(t, true);
    const 投递 = t.mock.method(agent, "followup");
    故障(3, true);
    assert.deepEqual(await 执行(), { ok: false });
    await 宿主.已关闭;
    const 锁 = 协调.读锁(工作树键).值;
    const id = 锁.编号;
    if (情形 === "证据缺失") rmSync(join(根, "db", id, id + "-证据凭证.json"));
    let 异主;
    if (情形 === "换锁" || 情形 === "丢锁") {
      assert.ok(协调.释放锁(工作树键, 锁.令牌));
      if (情形 === "换锁") 异主 = 协调.尝试取锁(工作树键, { 编号: id });
    }
    let 保护中;
    const 新 = await 打开(undefined, undefined, { 核实遗留收尾() { 保护中 = !!检查(); return true; } });
    const 放行 = 情形 === "正常";
    assert.equal(投递.mock.callCount(), 1);
    assert.equal(新.宿主.待核查执行().length, 放行 ? 0 : 1);
    assert.equal(!!检查(), !放行);
    assert.equal(协调.读锁(会话键).状态, 放行 ? "不存在" : "好");
    if (放行) assert.equal(保护中, true);
    if (异主) assert.equal(协调.读锁(工作树键).值.令牌, 异主.令牌);
  }
});

test("D13 控制器换代时关闭旧端，缺服务不能开新端，替换后不能复用旧授权", async t => {
  const { ctx, 卸载控制器, 控制器, 宿主, 打开, 检查, 读取, ref } = await 执行环境(t, true);
  await 卸载控制器();
  await 宿主.已关闭;
  assert.deepEqual(await 读取(ref), { ok: false });
  assert.match(检查().reason, /待确认事项/);
  await assert.rejects(打开(), /未就绪/);
  assert.match(检查().reason, /待确认事项/);
  ctx.provide("sessionController", { ...控制器 });
  const 新 = await 打开();
  assert.deepEqual(新.宿主.待收尾(), []);
  assert.equal(检查(), undefined);
  assert.equal((await 新.读取(ref)).ok, false);
});

test("D13 根宿主卸载时交还独占库，新宿主恢复未知执行的提问保护", async t => {
  const { ctx, 宿主, 打开, 执行, agent, 记录, 服务, rows, cwd, worktree } = await 执行环境(t, true);
  agent.followup = () => { throw new Error("unknown"); };
  assert.deepEqual(await 执行(), { ok: false });
  const { 项 } = 记录();
  await ctx.fiber.dispose();
  await 宿主.已关闭;
  const 新 = await 隔离宿主(t, { 服务, rows, cwd, worktree, 按项目: true });
  新.ctx.provide("sessionController", { async resolveAgent() { throw new Error("no dispatch"); } });
  const 端 = await 打开(新.ctx);
  assert.deepEqual(端.宿主.待核查执行(), [项]);
  const 守卫 = 新.ctx.get("tools").checkGuards({ name: "ask_user_question", agent: { session: 新.live } });
  assert.match(守卫.reason, /待确认事项/);
});

test("D13 操作未退出前不交还库，重开不得抢占，处理器退出后才能恢复", async t => {
  const { 读取, ref, 宿主, 打开, 检查 } = await 执行环境(t, true);
  const 进入 = Promise.withResolvers(), 退出 = Promise.withResolvers();
  const 请求 = 读取(ref, () => { 进入.resolve(); return 退出.promise; });
  await 进入.promise;
  let 结束 = false;
  const 关闭 = 宿主.关闭().then(() => { 结束 = true; });
  try {
    assert.deepEqual(await 请求, { ok: false });
    await assert.rejects(打开(), /独占/);
    assert.equal(结束, false);
    assert.match(检查().reason, /待确认事项/);
  } finally { 退出.resolve(); }
  await 关闭;
  const 新 = await 打开();
  assert.deepEqual(新.宿主.待收尾(), []);
  assert.equal(检查(), undefined);
});

test("D13 工具服务换代中止旧入口，缺少拦截拒绝启动，新服务继续保护未知任务", async t => {
  const { 执行, 宿主, 工具实例, 装工具, agent, 记录, 检查, 打开, 读取, ref } = await 执行环境(t, true);
  const 已投 = Promise.withResolvers();
  agent.followup = () => 已投.resolve();
  const 请求 = 执行();
  await 已投.promise;
  const { 项 } = 记录();
  const 日志 = t.mock.method(console, "error", () => {});
  try {
    await 工具实例.dispose();
    await 宿主.已关闭;
    assert.deepEqual(await 请求, { ok: false });
    await assert.rejects(打开(), /未就绪/);
    await 装工具();
    assert.match(检查().reason, /待确认事项/);
    const 新 = await 打开();
    assert.deepEqual(新.宿主.待核查执行(), [项]);
    assert.equal((await 读取(ref)).ok, false);
    assert.equal((await 新.读取(ref)).ok, false);
    assert.equal(新.宿主.释放(ref), false);
  } finally { 日志.mock.restore(); }
});

test("D13 撤权后等待原任务收敛，核实交付后自动释放两把锁", async t => {
  const { 执行, agent, 宿主, ref, m, owner, 检查, 协调, 工作树键, 会话键 } = await 执行环境(t, true);
  const 进入 = Promise.withResolvers(), 继续 = Promise.withResolvers();
  agent.whenIdle = () => { 进入.resolve(); return 继续.promise; };
  const 请求 = 执行();
  await 进入.promise;
  try {
    assert.ok(m.撤销(owner, ref));
    assert.deepEqual(await 请求, { ok: false });
    assert.match(检查().reason, /待确认事项/);
    for (const 键 of [工作树键, 会话键]) assert.equal(协调.读锁(键).状态, "好");
  } finally { 继续.resolve(); }
  for (let i = 0; i < 100 && 宿主.待收尾().length; i++) await 等待(20);
  assert.deepEqual(宿主.待收尾(), []);
  assert.deepEqual(宿主.待核查执行(), []);
  for (const 键 of [工作树键, 会话键]) assert.equal(协调.读锁(键).状态, "不存在");
  assert.equal(检查(), undefined);
});

async function 规则环境(t) {
  const e = await 执行环境(t, true, false);
  const { m, owner, cwd } = e;
  const 取行 = (o = owner) => m.列出项目(o).items.find(x => x.cwd === cwd);
  const 预览规则 = (mode = "status", hours = mode === "remove" ? undefined : 1, o = owner) =>
    m.预览项目规则(o, 取行(o).choiceId, mode, hours);
  async function 确认规则(mode, hours) {
    const 页 = await 预览规则(mode, hours);
    assert.ok(页.ok, 页.reason);
    assert.deepEqual(await m.答复项目规则(owner, 页.reviewId, "approve"), { ok: true, applied: true });
    return 页;
  }
  return { ...e, 取行, 预览规则, 确认规则 };
}

test("D14 首次无授权，明确确认项目后仍须单独发码审批，按所选范围派工", async t => {
  const { m, owner, 取行, 预览规则, worktree, cwd, 项目, 宿主, 发码, 申请, 派工, agent } = await 规则环境(t);
  const 投递 = t.mock.method(agent, "followup");
  assert.equal(取行().rule, null);
  assert.deepEqual((await m.列出(owner)).items, []);
  assert.equal((await m.预览项目规则(owner, 项目.id, "dispatch", 1)).ok, false);
  const now = Date.now();
  const 页 = await 预览规则("dispatch", 8);
  assert.ok(页.ok, 页.reason);
  assert.equal(页.previous, null);
  assert.equal(页.rule.cwd, cwd);
  assert.equal(页.rule.worktree, worktree);
  assert.equal(页.rule.branch, "develop");
  assert.deepEqual(页.rule.actions, ["dispatch", "status"]);
  assert.ok(页.rule.expiresAt >= now + 8 * 3600000 && 页.rule.expiresAt <= Date.now() + 8 * 3600000);
  assert.deepEqual((await m.列出(owner)).items, []);
  assert.deepEqual(await m.答复项目规则(owner, 页.reviewId, "approve"), { ok: true, applied: true });
  assert.equal((await m.答复项目规则(owner, 页.reviewId, "approve")).ok, false);
  assert.equal(宿主.占用目标().size, 0);
  const 码 = await 发码();
  const 复核 = m.查阅(owner, 申请(码.code));
  assert.deepEqual(复核.actions, 页.rule.actions);
  assert.equal(复核.worktree, worktree);
  assert.equal(投递.mock.callCount(), 0);
  const ref = (await m.答复(owner, 复核.reviewId, "approve")).binding;
  assert.ok((await 派工(ref, "仅修改 sample.txt")).ok);
  assert.equal(投递.mock.callCount(), 1);
});

test("D14 拒绝自报范围、复制的身份及非交互连接，原有宿主策略不能被面板覆盖", async t => {
  const { m, owner, 取行, 预览规则, 配置, 规则, worktree, 项目 } = await 规则环境(t);
  for (const o of [{ ...owner }, { ...owner, interactions: "none" }, { ...owner, principal: { kind: "waybill-client" } }, null]) {
    assert.deepEqual(m.列出项目(o), { ok: false, reason: "forbidden" });
  }
  const 行 = 取行();
  assert.ok(!JSON.stringify(行).includes(项目.id));
  for (const id of [worktree, 项目.id, { cwd: 规则.cwd }, "fake"]) {
    assert.equal((await m.预览项目规则(owner, id, "dispatch", 1)).ok, false);
  }
  for (const [mode, hours] of [[规则, 1], ["admin", 8], [["dispatch"], 1], ["dispatch", -1],
    ["status", "1"], ["dispatch", Date.now()], ["dispatch", Infinity]]) {
    assert.equal((await 预览规则(mode, hours)).ok, false);
  }
  const 页 = await 预览规则();
  assert.throws(() => 页.rule.actions.push("dispatch"));
  assert.throws(() => { 页.rule.worktree = "fake"; });
  assert.ok(配置());
  assert.equal((await m.答复项目规则(owner, 页.reviewId, "approve")).ok, false);
  const 锁定 = 取行();
  assert.equal(锁定.blocked, "host-policy");
  assert.equal(锁定.choiceId, undefined);
  assert.equal((await 预览规则("dispatch")).ok, false);
  assert.equal((await 预览规则("remove")).ok, false);
});

test("D14 缩权撤销原绑定，状态权限禁止派工，切换分支后仍可移除规则", async t => {
  const { m, owner, 确认规则, 读取, 批准, 取行, 派工, git, agent, 检查 } = await 规则环境(t);
  const 投递 = t.mock.method(agent, "followup");
  await 确认规则("dispatch");
  const 原 = await 批准();
  assert.ok((await 读取(原)).ok);
  const 缩减 = await 确认规则("status");
  assert.deepEqual(缩减.previous.actions, ["dispatch", "status"]);
  assert.deepEqual(缩减.rule.actions, ["status"]);
  assert.equal((await 读取(原)).ok, false);
  assert.equal(检查(), undefined);
  const 新 = await 批准();
  assert.equal((await 派工(新, "无权投递")).ok, false);
  assert.equal(投递.mock.callCount(), 0);
  assert.ok((await 读取(新)).ok);
  git("switch", "-c", "other");
  const 移除 = await 确认规则("remove");
  assert.equal(移除.rule, null);
  assert.equal(取行().rule, null);
  assert.equal((await 读取(新)).ok, false);
  assert.deepEqual((await m.列出(owner)).items, []);
});

test("D14 规则选择和确认绑定原管理连接、路由及五分钟页面，刷新或拒绝后不能重用", async t => {
  const { m, 取行, owner, 第二管理者, 预览规则, 路由 } = await 规则环境(t);
  const id = 取行().choiceId;
  assert.equal((await m.预览项目规则(第二管理者, id, "status", 1)).ok, false);
  const 页 = await m.预览项目规则(owner, id, "status", 1);
  assert.ok(页.ok);
  const 批 = (p, o = owner) => m.答复项目规则(o, p.reviewId, "approve");
  assert.equal((await 批(页, 第二管理者)).ok, false);
  assert.deepEqual(await m.答复项目规则(owner, 页.reviewId, "reject"), { ok: true, applied: false });
  assert.equal((await 批(页)).ok, false);
  const 旧 = await 预览规则();
  取行();
  assert.equal((await 批(旧)).ok, false);
  const 迟到 = await 预览规则();
  const 在途 = 批(迟到);
  取行();
  assert.equal((await 在途).ok, false);
  const 超时 = await 预览规则();
  const 时钟 = t.mock.method(Date, "now", () => 超时.confirmBy);
  assert.equal((await 批(超时)).ok, false);
  时钟.mock.restore();
  assert.equal((await 批(超时)).ok, false);
  assert.equal(取行().rule, null);
  const 路由页 = await 预览规则();
  路由.abort();
  assert.equal((await 批(路由页)).ok, false);
  assert.deepEqual(m.列出项目(owner), { ok: false, reason: "forbidden" });
});

test("D14 两位管理者并发确认只能一份生效，后续更新作废原绑定码与待审请求", async t => {
  const { m, 取行, owner, 第二管理者, 预览规则, 确认规则, 发码, 申请 } = await 规则环境(t);
  const 甲 = await 预览规则("dispatch"), 乙 = await 预览规则("status", 1, 第二管理者);
  const 结果 = await Promise.all([m.答复项目规则(owner, 甲.reviewId, "approve"),
    m.答复项目规则(第二管理者, 乙.reviewId, "approve")]);
  assert.equal(结果.filter(x => x.applied).length, 1);
  assert.deepEqual(取行().rule, 结果[0].applied ? 甲.rule : 乙.rule);
  const 原码 = await 发码();
  await 确认规则("dispatch");
  assert.equal(申请(原码.code), null);
  const 待审 = m.查阅(owner, 申请((await 发码()).code));
  await 确认规则("status");
  assert.equal(await m.答复(owner, 待审.reviewId, "approve"), null);
  assert.deepEqual(m.待绑定(owner), []);
});

test("D14 确认前切换分支、分离 HEAD、非 Git 项目均不得从现场自动授权", async t => {
  const { m, owner, 预览规则, git, 取行, 根, 归档 } = await 规则环境(t);
  const 页 = await 预览规则("dispatch");
  git("switch", "-c", "other");
  assert.equal((await m.答复项目规则(owner, 页.reviewId, "approve")).reason, "branch");
  git("switch", "develop");
  assert.equal((await m.答复项目规则(owner, 页.reviewId, "approve")).ok, false);
  git("switch", "--detach");
  assert.equal((await 预览规则("status")).reason, "branch");
  const 非库 = join(根, "no-git");
  mkdirSync(非库);
  await 归档.create(非库);
  const 行 = m.列出项目(owner).items.find(x => x.cwd === 非库);
  assert.equal((await m.预览项目规则(owner, 行.choiceId, "status", 8)).reason, "git-unavailable");
  assert.equal(取行().rule, null);
});

test("D14 删除后原目录重建项目不能继承规则或确认页，同名目录不影响其他授权", async t => {
  const { m, owner, 归档, 项目, cwd, 根, 预览规则, 确认规则, 取行, a, 读取, 批准 } = await 规则环境(t);
  await 项目.setTitle("同名");
  assert.equal(await 归档.create(cwd), 项目);
  const 另址 = join(根, "another", "src");
  mkdirSync(另址, { recursive: true });
  await 归档.create(另址, "同名");
  await 确认规则("dispatch");
  const 原 = await 批准();
  assert.equal(m.列出项目(owner).items.find(x => x.cwd === 另址).rule, null);
  const 页 = await 预览规则();
  await 归档.delete(项目.id);
  const 替代 = await 归档.create(cwd, "同名");
  await 替代.attachSession(a);
  assert.notEqual(替代.id, 项目.id);
  assert.equal((await m.答复项目规则(owner, 页.reviewId, "approve")).ok, false);
  assert.equal(取行().rule, null);
  assert.equal((await 读取(原)).ok, false);
  assert.deepEqual((await m.列出(owner)).items, []);
  const 新页 = await 预览规则();
  await 归档.delete(替代.id);
  await 归档.create(cwd, "同名");
  assert.equal((await m.答复项目规则(owner, 新页.reviewId, "approve")).ok, false);
});

test("D14 真实 Peer 仅受信 owner 可管理，释放、关闭和重载后不恢复规则", async t => {
  const { ctx, 宿主, 打开, 预览规则, 确认规则, 批准, 读取, owner, m } = await 规则环境(t);
  const { Peer } = await 加载("dsh-client-connection");
  const 甲 = new Peer(ctx, { principal: { kind: "owner" } });
  const 乙 = new Peer(ctx, { principal: { kind: "owner" }, interactions: "none" });
  const 外部 = new Peer(ctx, { principal: { kind: "waybill-client" }, interactions: "answer" });
  await 确认规则("status");
  const 原 = await 批准(), 页 = await 预览规则();
  await 宿主.关闭();
  assert.equal((await 读取(原)).ok, false);
  assert.equal(m.列出项目(owner).ok, false);
  const 路由 = new AbortController();
  const 新 = await 打开(ctx, undefined, { 当前管理入口: o => [甲, 乙, 外部].includes(o) ? 路由.signal : null });
  for (const o of [owner, 乙, 外部, { ...甲 }]) assert.equal(新.m.列出项目(o).reason, "forbidden");
  const [行] = 新.m.列出项目(甲).items;
  assert.equal(行.rule, null);
  assert.equal((await 新.m.答复项目规则(甲, 页.reviewId, "approve")).ok, false);
  const 待审 = await 新.m.预览项目规则(甲, 行.choiceId, "dispatch", 1);
  assert.ok(待审.ok);
  await 甲.dispose();
  assert.equal((await 新.m.答复项目规则(甲, 待审.reviewId, "approve")).ok, false);
  assert.equal((await 新.读取(原)).ok, false);
});

test("D14 模拟同目录不同项目时成员独立，选择一项不授权另一项", async t => {
  const { m, owner, 项目, cwd, 归档, rows, 上线, b, a } = await 规则环境(t);
  上线(rows[1].header);
  // 当前 DSH 会合并相同规范路径。额外模拟允许两条记录共用路径的宿主。
  const 乙 = { id: "second-project", title: "同目录乙", path: cwd, sessionIds: [b],
    getSessionHeaders: () => [rows[1].header] };
  const 原型 = Object.getPrototypeOf(归档);
  const 旧查询 = 原型.get;
  const 查询 = t.mock.method(原型, "get", function (id) {
    return id === 乙.id ? 乙 : 旧查询.call(this, id);
  });
  const 列举 = t.mock.method(原型, "list", () => [项目, 乙]);
  try {
    const [甲行, 乙行] = m.列出项目(owner).items;
    assert.notEqual(甲行.choiceId, 乙行.choiceId);
    const 页 = await m.预览项目规则(owner, 乙行.choiceId, "dispatch", 1);
    assert.ok((await m.答复项目规则(owner, 页.reviewId, "approve")).applied);
    const 两行 = m.列出项目(owner).items;
    assert.equal(两行[0].rule, null);
    assert.deepEqual(两行[1].rule.actions, ["dispatch", "status"]);
    const { items } = await m.列出(owner);
    assert.equal(items.length, 1);
    const 选定 = await m.预览(owner, items[0].choiceId);
    assert.equal(选定.sessionId, b);
    assert.notEqual(选定.sessionId, a);
  } finally { 列举.mock.restore(); 查询.mock.restore(); }
});

test("D14 列项目不读会话或探测未选仓库，改名使待确认页失效，期限按原预览计算", async t => {
  const { ctx, 取行, owner, 项目, m, 预览规则, 确认规则, 批准, 读取 } = await 规则环境(t);
  const 读会话 = t.mock.method(Object.getPrototypeOf(ctx.get("sessionQuery")), "listSessions",
    () => { throw new Error("forbidden"); });
  try {
    assert.ok(取行().choiceId);
    const 页 = await 预览规则();
    await 项目.setTitle("已改名");
    assert.equal((await m.答复项目规则(owner, 页.reviewId, "approve")).ok, false);
    assert.equal(取行().rule, null);
    const 新 = await 确认规则("status", 1);
    assert.equal(新.title, "已改名");
    assert.equal(取行().rule.expiresAt, 新.rule.expiresAt);
    assert.equal(读会话.mock.callCount(), 0);
  } finally { 读会话.mock.restore(); }
  const ref = await 批准();
  const 截止 = 取行().rule.expiresAt;
  const 时间 = t.mock.method(Date, "now", () => 截止);
  try { assert.equal(取行().rule, null); }
  finally { 时间.mock.restore(); }
  assert.equal(取行().rule, null);
  assert.equal((await 读取(ref)).ok, false);
  assert.deepEqual((await m.列出(owner)).items, []);
});

// 系统随机分配的端口可能被 fetch 禁用。仅在注册测试登录和管理路由之前换端口，不重试业务请求。
async function 启动测试网服(ctx, WebServer, 探测 = fetch) {
  for (let i = 0; ; i++) {
    const web = ctx.plugin(WebServer, { host: "127.0.0.1", port: 0 });
    for (let j = 0; j < 300 && !ctx.get("webServer"); j++) await 等待(10);
    const origin = ctx.get("webServer").getOrigin();
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    try {
      await 探测(origin + "/waybill-test-port", { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(5000) });
      return web;
    } catch (e) {
      await web.dispose();
      if (e.cause?.message !== "bad port" || i >= 2) throw e;
    }
  }
}

test("D17 隔离网服仅在 fetch 拒绝临时端口时重新分配，其他错误原样上报", async t => {
  const { Context } = await 加载("cordis");
  const { WebServer } = await 加载("dsh-host-webserver");
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  let 次数 = 0;
  const web = await 启动测试网服(ctx, WebServer, async (url, options) => {
    if (++次数 === 1) throw new TypeError("fetch failed", { cause: new Error("bad port") });
    assert.equal(options.method, "HEAD");
    return fetch(url, options);
  });
  assert.ok(次数 >= 2);
  await web.dispose();
  let 失败 = 0;
  await assert.rejects(启动测试网服(ctx, WebServer, async () => {
    失败++;
    throw new Error("unexpected");
  }), /unexpected/);
  assert.equal(失败, 1);
});

// 真正的 ConfigEditor 锁、解析、原子写和失败恢复，Loader 的重组结果由临时条目模拟。
async function 旧配置环境(t, 真加载 = false) {
  const e = await 对话站环境(t);
  const { Context } = await 加载("cordis");
  const { ConfigEditor } = await 加载("dsh-config-editor");
  const { 配置修订, 服务身份 } = await import("../lib/panel-host.js");
  const dir = join(e.根, "profile"), home = join(e.根, "home"), patchPath = join(dir, "cordis.patch.yml");
  const config = { sessionId: e.a, queueDir: join(e.根, "old"), adminDir: join(e.根, "admin"),
    worktree: e.worktree, expectedBranch: "develop", coordDir: e.协调目录 };
  for (const p of [dir, home, config.queueDir, config.adminDir, config.coordDir]) mkdirSync(p, { recursive: true });
  writeFileSync(join(dir, "package.json"), "{}");
  const id = "waybill-old";
  const row = { id, name: "dsh-waybill", disabled: true, config };
  const other = { id: "other", name: "unrelated", disabled: true, config: { keep: "keep" } };
  const patch = [{ insert: [row, other] }];
  const 原文 = JSON.stringify(patch);
  writeFileSync(patchPath, 原文);
  const entry = { id: "include:" + id, options: row, disabled: true,
    parent: { tree: { ctx: { fiber: { entry: { id: "include" } } } } } };
  e.entries.push(entry);
  const root = new Context();
  t.after(() => root.fiber.dispose());
  if (真加载) {
    const { Loader } = await 加载("cordis-plugin-loader");
    const { mountRootInclude } = await 加载("dsh-app-boot");
    const base = join(dir, "cordis.yml");
    writeFileSync(base, "[]\n");
    await root.plugin(Loader, { baseUrl: pathToFileURL(dir + "/").href });
    await mountRootInclude(root, base, structuredClone(patch));
  } else root.provide("loader", { entries: () => e.entries });
  root.provide("profileContext", { dir, home, patchPath, installAnchor: dir, overlayPaths: [] });
  root.plugin(ConfigEditor);
  for (let i = 0; i < 100 && !root.get("configEditor"); i++) await 等待(10);
  const ce = 服务身份(root.get("configEditor"));
  const 控制 = {};
  if (!真加载) ce.reconcile = async patches => {
    const 存在 = patches.some(x => x.insert?.some(y => y.id === id));
    e.entries.splice(0, e.entries.length, ...(存在 ? [entry] : []));
    if (!存在 && 控制.拒绝) throw new Error("模拟重组失败");
  };
  const 编辑 = e.服务.configEditor;
  for (const k of ["entries", "load", "configuration", "exclusive", "synchronize", "commit"]) 编辑[k] = ce[k].bind(ce);
  编辑.documentPath = patchPath;
  const 发 = (op, x, opt) => e.请求(op, x, opt, e.origin + "/api/waybill/v1/legacy/");
  const 参数 = { target: id, revision: 配置修订(config) };
  assert.notEqual((await 发("preview", 参数)).status, 200, "普通挂载不开放维护");
  e.撤();
  const 撤 = e.入口.挂载({ 管理: e.m, 宿主: e.宿主, 旧配置维护目录: e.协调目录 });
  t.after(撤);
  const 预览 = async () => {
    const r = await 发("preview", 参数);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.data, { ...参数, ok: true, reviewId: r.data.reviewId });
    return { reviewId: r.data.reviewId, confirmed: true };
  };
  return { ...e, 撤, 发, 预览, 参数, entry, row, other, 编辑, ce, 控制, patchPath, 原文, config, home,
    协调: 取协调器(config.coordDir), 会话键: "session:" + e.a, 工作树键: "worktree:" + 规范化路径(e.worktree) };
}

test("UI3 插件默认入口拒绝写入，个人入口仅对本机登录提供旧配置维护，移除唯一插入项", async t => {
  const e = await 旧配置环境(t, true);
  e.撤();
  await e.宿主.关闭();
  const 插件 = await import("./legacy-index.mjs");
  const { 取管理站摘要 } = await import("../lib/panel-host.js");
  const 上线 = async config => {
    const 端 = e.ctx.plugin(插件, config);
    for (let i = 0; i < 300 && !取管理站摘要(e.ctx).有路由; i++) await 等待(10);
    assert.equal(取管理站摘要(e.ctx).成员数, 1);
    return 端;
  };
  const 查询 = async () => (await (await fetch(e.origin + "/api/waybill/v1/overview",
    { headers: { "Sec-Fetch-Site": "same-origin" } })).json()).capabilities;
  const 只读 = await 上线({ mode: "panel" });
  assert.equal((await 查询()).legacyRemoval, undefined);
  assert.notEqual((await e.发("preview", e.参数)).status, 200);
  assert.equal(readFileSync(e.patchPath, "utf8"), e.原文);
  await 只读.dispose();
  e.ctx.provide("agents", new Map());
  writeFileSync(e.patchPath, JSON.stringify([{ insert: [e.row] }, { insert: [e.other] }]));
  const 个人 = await 上线(await 初始化个人面板(join(e.根, "personal"), e.协调目录));
  try {
    assert.equal((await 查询()).legacyRemoval, true);
    const x = await e.预览();
    const r = await e.发("remove", x);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(e.ce.load().profile.patches, [{ insert: [e.other] }]);
    assert.equal((await 查询()).legacyRemoval, true);
  } finally { await 个人.dispose(); }
});

test("UI3 真实 Loader、Include 和 ConfigEditor 热重组后目标解除旧占位，仍须重新授权", async t => {
  const e = await 旧配置环境(t, true);
  await e.授权项目();
  const 选择项 = async () => (await e.列对话((await e.列表()).targetsId)).find(x => x.sessionShort === "aaaaaaaa");
  assert.equal((await 选择项()).blocked, "legacy");
  const x = await e.预览();
  const r = await e.发("remove", x);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(e.ce.load().profile.patches, [{ insert: [e.other] }]);
  assert.deepEqual(e.ce.entries().map(x => x.options.id), ["other"]);
  assert.ok((await 选择项()).choiceId);
  assert.equal(e.宿主.占用目标().size, 0);
});

test("UI3 当前登录只能移除复核过的停用配置，保留其他条目并重新检查目标", async t => {
  const e = await 旧配置环境(t);
  const x = await e.预览();
  assert.equal(readFileSync(e.patchPath, "utf8"), e.原文);
  assert.equal((await e.发("remove", { ...x, id: e.row.id })).status, 400);
  assert.equal((await e.发("remove", { ...x, confirmed: false })).status, 400);
  e.切换(e.登入());
  assert.equal((await e.发("remove", x)).status, 409);
  e.切换(e.owner);
  const 成功 = await e.发("remove", x);
  assert.equal(成功.status, 200, 成功.text);
  assert.deepEqual(成功.data, { ok: true, removed: true, reviewId: x.reviewId });
  assert.deepEqual(e.ce.load().profile.patches, [{ insert: [e.other] }]);
  assert.equal(e.entries.length, 0);
  assert.equal((await e.发("remove", x)).status, 409);
  for (const p of [e.config.adminDir, e.config.queueDir]) assert.deepEqual(readdirSync(p), []);
});

test("UI3 拒绝覆盖层、活动条目、待核查文件与关联锁，保留无关锁且不读取运行快照", async t => {
  const e = await 旧配置环境(t);
  const 拒绝 = async (reason) => {
    const r = await e.发("preview", e.参数);
    assert.deepEqual(r.data, { ok: false, reason });
  };
  const home = join(e.home, "cordis.patch.yml");
  writeFileSync(home, JSON.stringify([{ id: e.row.id, disabled: true }]));
  await 拒绝("legacy_source");
  fs.unlinkSync(home);
  writeFileSync(e.patchPath, JSON.stringify([{ insert: [e.row] }, { id: e.row.id, disabled: true }]));
  await 拒绝("legacy_source");
  writeFileSync(e.patchPath, e.原文);
  e.entry.disabled = false;
  await 拒绝("legacy_changed");
  e.entry.disabled = true;
  e.entry.fiber = { state: 2 };
  await 拒绝("legacy_changed");
  delete e.entry.fiber;
  for (const p of [e.config.queueDir, e.config.adminDir]) {
    const 文件 = join(p, "未完成-请求.json");
    writeFileSync(文件, "保留内容");
    await 拒绝("legacy_files");
    assert.equal(readFileSync(文件, "utf8"), "保留内容");
    fs.unlinkSync(文件);
  }
  const q = 规范化路径(e.config.queueDir);
  let 次数 = 0;
  const 注销 = 登记运行快照(e.ctx, q, () => { 次数++; }, { 会话: e.a });
  await 拒绝("legacy_busy");
  assert.equal(次数, 0);
  注销();
  mkdirSync(e.协调.锁目录, { recursive: true });
  for (const 键 of ["consumer:" + q, "recover:" + q, e.会话键, e.工作树键]) {
    const 锁 = e.协调.原子锁文件(键);
    writeFileSync(锁, "不可解析的锁");
    await 拒绝("legacy_busy");
    assert.equal(readFileSync(锁, "utf8"), "不可解析的锁");
    fs.unlinkSync(锁);
  }
  const 其他锁 = e.协调.原子锁文件("consumer:unrelated");
  writeFileSync(其他锁, "无关");
  const x = await e.预览();
  assert.equal((await e.发("remove", x)).status, 200);
  assert.equal(readFileSync(其他锁, "utf8"), "无关");
});

test("UI3 拿锁前后和提交瞬间复核，重放、跨站、同 ID 替换、并发配置变更与新增请求不能误删", async t => {
  const e = await 旧配置环境(t);
  const x = await e.预览();
  assert.equal((await e.发("remove", x, { headers: { ...e.headers, Origin: "https://example.invalid" } })).status, 403);
  const y = await e.预览();
  assert.equal((await e.发("remove", x)).status, 409);
  e.entries[0] = { ...e.entry };
  assert.equal((await e.发("remove", y)).status, 409);
  e.entries[0] = e.entry;
  const 原 = e.编辑.exclusive;
  e.编辑.exclusive = run => 原(async () => {
    writeFileSync(e.patchPath, e.原文 + "\n");
    await run();
  });
  const z = await e.预览();
  assert.equal((await e.发("remove", z)).status, 409);
  assert.equal(readFileSync(e.patchPath, "utf8"), e.原文 + "\n");
  e.编辑.exclusive = 原;
  const 提交 = e.编辑.commit;
  const 请求 = join(e.config.queueDir, "新任务-请求.json");
  e.编辑.commit = (before, expected, rewrite) => 提交(before, expected, (...参数) => {
    writeFileSync(请求, "{}");
    return rewrite(...参数);
  });
  const r = await e.发("remove", await e.预览());
  assert.equal(r.data.reason, "legacy_files");
  assert.equal(readFileSync(请求, "utf8"), "{}");
  assert.equal(readFileSync(e.patchPath, "utf8"), e.原文 + "\n");
});

test("UI3 重组失败恢复原文件，不误报移除成功，旧凭据不可再次提交", async t => {
  const e = await 旧配置环境(t);
  const x = await e.预览();
  e.控制.拒绝 = true;
  const r = await e.发("remove", x);
  assert.deepEqual(r.data, { ok: false, reason: "legacy_uncertain" });
  assert.equal(readFileSync(e.patchPath, "utf8"), e.原文);
  assert.deepEqual(e.entries, [e.entry]);
  e.控制.拒绝 = false;
  assert.equal((await e.发("remove", x)).status, 409);
  assert.equal(readFileSync(e.patchPath, "utf8"), e.原文);
});

test("UI3 复核超过 60 秒、宿主写锁内失去登录或编辑能力不完整均拒绝写入", async t => {
  const e = await 旧配置环境(t);
  const 提交 = e.编辑.commit;
  e.编辑.commit = undefined;
  assert.equal((await e.发("preview", e.参数)).status, 409);
  e.编辑.commit = 提交;
  const x = await e.预览();
  const 原时 = performance.now.bind(performance);
  const 时钟 = t.mock.method(performance, "now", () => 原时() + 61000);
  try { assert.equal((await e.发("remove", x)).status, 409); }
  finally { 时钟.mock.restore(); }
  const y = await e.预览();
  const 锁 = e.编辑.exclusive;
  e.编辑.exclusive = run => 锁(async () => {
    e.设备.peers.get(e.owner).ended.abort();
    await run();
  });
  assert.equal((await e.发("remove", y)).status, 403);
  assert.equal(readFileSync(e.patchPath, "utf8"), e.原文);
});

test("UI3 写后仍有运行登记时不宣布目标已释放，也不自动重新写回配置", async t => {
  const e = await 旧配置环境(t);
  const x = await e.预览();
  const 提交 = e.编辑.commit;
  e.编辑.commit = async (...args) => {
    await 提交(...args);
    t.after(登记运行快照(e.ctx, "another", () => assert.fail("不读取快照"), { 会话: e.a }));
  };
  const r = await e.发("remove", x);
  assert.deepEqual(r.data, { ok: false, reason: "legacy_uncertain" });
  assert.deepEqual(e.ce.load().profile.patches, [{ insert: [e.other] }]);
  assert.equal((await e.发("remove", x)).status, 409);
});

async function 本机测试登录(ctx) {
  const { 创建项目管理入口 } = await import("../lib/panel.js");
  const { WebServer } = await 加载("dsh-host-webserver");
  const web = await 启动测试网服(ctx, WebServer);
  ctx.plugin(await 加载("dsh-client-connection"), { trustedHosts: [] });
  const hub = ctx.plugin((await 加载("dsh-device-hub")).default, {});
  for (const 名 of ["deviceHub", "connection.authentication"]) {
    for (let i = 0; i < 300 && !ctx.get(名); i++) await 等待(10);
    assert.ok(ctx.get(名), 名);
  }
  const 设备 = ctx.get("deviceHub");
  const 连接 = (kind = "owner", interactions = "answer") =>
    ctx.get("connection").createPeer({ principal: { kind }, interactions });
  const 登入 = (peer = 连接()) => {
    设备.bindLogin(peer, { id: crypto.randomUUID(), kind: "browser", secure: false, loginAt: Date.now() });
    return peer;
  };
  const owner = 登入();
  let 当前 = owner;
  // 用临时认证提供者代替真实 Cookie 签发。WebServer、Peer、DeviceHub 与管理路由均走宿主实现。
  ctx.get("connection.authentication").register({ authenticate: () => 当前 });
  const 入口 = 创建项目管理入口(ctx);
  return { web, hub, 设备, 入口, owner, 连接, 登入, 切换: x => 当前 = x };
}

async function 管理站环境(t) {
  const e = await 规则环境(t);
  const { ctx, 打开 } = e;
  await e.宿主.关闭();
  const 登录 = await 本机测试登录(ctx);
  const { 入口 } = 登录;
  const 端 = await 打开(ctx, undefined, { 当前管理入口: 入口.当前管理入口, connection: ctx.get("connection") });
  const 挂载 = (管理 = 端.m) => 入口.挂载({ 管理, 宿主: 端.宿主, 建立临时客户端: 端.建立临时客户端 });
  const 撤 = 挂载();
  const origin = ctx.get("webServer").getOrigin();
  const 路径 = origin + "/api/waybill/v1/projects/";
  const headers = { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin", "X-Waybill-Panel": "1" };
  async function 请求(path, body = {}, options = {}, 前缀 = 路径) {
    const r = await fetch(前缀 + path, { method: "POST", headers, body: JSON.stringify(body), ...options, signal: AbortSignal.timeout(8000) });
    const text = await r.text();
    return { status: r.status, headers: r.headers, text, data: text.startsWith("{") ? JSON.parse(text) : null };
  }
  const 列表 = async () => {
    const r = await 请求("list");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get("cache-control"), "no-store");
    return r.data.items.find(x => x.cwd === e.cwd);
  };
  const 预览 = async (mode = "dispatch") => {
    const { choiceId } = await 列表();
    const r = await 请求("preview", { choiceId, mode, ...mode !== "remove" && { hours: 1 } });
    assert.equal(r.status, 200, r.text);
    return r.data;
  };
  const 决定 = (reviewId, decision = "approve") => 请求("decide", { reviewId, decision });
  return { ...e, ...端, 记录: () => e.记录(端.宿主), ...登录, 挂载, 撤,
    origin, headers, 路径, 请求, 列表, 预览, 决定 };
}

test("F1 离线初始化只接受新目录，重开核对原路径与物理目录，不推断库号或混用消费者配置", async t => {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-personal-")));
  t.after(() => rmSync(根, { recursive: true, force: true }));
  const 库 = join(根, "state"), 协调 = join(根, "coord");
  await assert.rejects(初始化个人面板(库, 协调));
  assert.equal(existsSync(库), false);
  mkdirSync(协调);
  await assert.rejects(初始化个人面板(join(协调, "nested"), 协调));
  assert.deepEqual(readdirSync(协调), []);
  const config = await 初始化个人面板(库, 协调);
  assert.deepEqual(核对个人面板(config), { 目录: 库, 库号: config.storeId, 协调目录: 协调 });
  await assert.rejects(初始化个人面板(库, 协调));
  for (const patch of [{ mode: "panel" }, { storeId: randomUUID() }, { storeId: undefined }, { locationId: "" },
    { coordDir: 根 }, { queueDir: 库 }, { sessionId: "other" }, { disableDynamicQuestions: false }]) {
    assert.throws(() => 核对个人面板({ ...config, ...patch }));
  }
  fs.renameSync(协调, join(根, "old"));
  mkdirSync(协调);
  assert.throws(() => 核对个人面板(config));
  assert.deepEqual(readdirSync(协调), []);
});

test("F1 入口遇到冲突、原库缺失、异库、独占失败不建库不挂载，恢复后仅一套管理路由", async t => {
  const e = await 管理站环境(t);
  const { ctx, 根, 协调目录 } = e;
  e.撤();
  await e.宿主.关闭();
  const 插件 = await import("./legacy-index.mjs");
  const { 取宿主登记表, 取管理站摘要 } = await import("../lib/panel-host.js");
  const state = join(根, "personal"), 路径 = join(state, "reservations.sqlite");
  const config = await 初始化个人面板(state, 协调目录);
  const 表 = 取宿主登记表(ctx);
  async function 加载配置(配置) {
    const 端 = ctx.plugin(插件, 配置);
    for (let i = 0; i < 300 && 端.state !== 2; i++) await 等待(10);
    assert.equal(端.state, 2);
    return 端;
  }
  async function 拒绝(配置) {
    const 端 = await 加载配置(配置);
    await 等待(30);
    assert.equal(取管理站摘要(ctx).成员数, 0);
    assert.equal(表.个人入口, undefined);
    assert.equal(表.快照们.size, 0);
    await 端.dispose();
  }
  await 拒绝({ ...config, mode: "panel" });
  const queueDir = join(根, "not-a-queue");
  await 拒绝({ ...config, queueDir, sessionId: e.a });
  assert.equal(existsSync(queueDir), false);
  await 拒绝(config); // 缺少代理登记服务时不启用普通模式，也不回到项目授权。
  const 错误服务 = ctx.provide("agents", {});
  await 拒绝(config);
  错误服务();
  ctx.provide("agents", new Map());
  const 原 = join(根, "preserved.sqlite");
  fs.renameSync(路径, 原);
  await 拒绝(config);
  assert.equal(existsSync(路径), false);
  const 异库 = join(根, "other");
  await 初始化占位库(异库);
  fs.copyFileSync(join(异库, "reservations.sqlite"), 路径);
  await 拒绝(config);
  fs.unlinkSync(路径);
  fs.renameSync(原, 路径);
  const 锁 = new DatabaseSync(路径);
  try {
    锁.exec("BEGIN EXCLUSIVE");
    await 拒绝(config);
  } finally { 锁.close(); }
  const 端 = await 加载配置(config);
  for (let i = 0; i < 300 && !取管理站摘要(ctx).有路由; i++) await 等待(10);
  assert.equal(取管理站摘要(ctx).成员数, 1);
  assert.equal((await e.请求("list")).status, 400);
  const r = await e.请求("list", {}, {}, e.origin + "/api/waybill/v1/sessions/");
  assert.equal(r.status, 200, r.text);
  assert.ok(r.data.items.some(x => x.choiceId));
  await e.web.dispose();
  assert.equal(取管理站摘要(ctx).成员数, 0);
  assert.ok(表.个人入口, "失去网服仍持有执行宿主");
  const 争用 = new DatabaseSync(路径);
  try { assert.throws(() => 争用.exec("BEGIN EXCLUSIVE"), /locked/); } finally { 争用.close(); }
  const 假服 = ctx.provide("webServer", { host: "0.0.0.0", port: 80, protocol: "http:",
    getOrigin: () => "http://127.0.0.1:80", register: () => assert.fail("非回环不能注册") });
  await 等待(30);
  assert.equal(取管理站摘要(ctx).成员数, 0);
  假服();
  await 启动测试网服(ctx, (await 加载("dsh-host-webserver")).WebServer);
  for (let i = 0; i < 300 && !取管理站摘要(ctx).有路由; i++) await 等待(10);
  assert.equal(取管理站摘要(ctx).成员数, 1);
  await 端.dispose();
  for (let i = 0; i < 300 && 表.个人入口; i++) await 等待(10);
  assert.equal(表.个人入口, undefined);
  assert.equal(取管理站摘要(ctx).成员数, 0);
});

test("D2 选择和确认共用期限，刷新绑定总表不换项目页，并发确认只应用一次", async t => {
  const { 请求, origin, cwd, 决定, 宿主, 列表 } = await 管理站环境(t);
  const 起 = Date.now();
  const { items, selectBy } = (await 请求("list")).data;
  assert.ok(selectBy >= 起 + 300000 && selectBy <= Date.now() + 300000);
  const { choiceId } = items.find(x => x.cwd === cwd);
  const 页 = (await 请求("preview", { choiceId, mode: "status", hours: 1 })).data;
  assert.equal(页.confirmBy, selectBy);
  assert.equal(页.previous, null);
  assert.deepEqual((await 请求("overview", {}, {}, origin + "/api/waybill/v1/grants/")).data, { ok: true, bound: [], pending: [] });
  const 结果 = await Promise.all([决定(页.reviewId), 决定(页.reviewId)]);
  assert.deepEqual(结果.map(x => x.status).sort(), [200, 409]);
  assert.deepEqual((await 列表()).rule, 页.rule);
  assert.equal(宿主.占用目标().size, 0);
});

test("D15 本机浏览器管理项目，明确确认后可缩减、拒绝和移除，仍无对话绑定", async t => {
  const { 列表, 预览, 决定, worktree, 宿主, git } = await 管理站环境(t);
  assert.equal((await 列表()).rule, null);
  const 页 = await 预览();
  assert.equal(页.rule.worktree, worktree);
  assert.equal(页.rule.branch, "develop");
  assert.deepEqual((await 决定(页.reviewId)).data, { ok: true, applied: true });
  assert.equal((await 决定(页.reviewId)).status, 409);
  assert.deepEqual((await 列表()).rule.actions, ["dispatch", "status"]);
  assert.equal(宿主.占用目标().size, 0);
  const 缩减 = await 预览("status");
  assert.deepEqual(缩减.previous.actions, ["dispatch", "status"]);
  assert.equal((await 决定(缩减.reviewId)).data.applied, true);
  assert.deepEqual((await 列表()).rule.actions, ["status"]);
  git("switch", "-c", "different");
  assert.equal((await 决定((await 预览("remove")).reviewId, "reject")).data.applied, false);
  assert.ok((await 列表()).rule);
  assert.equal((await 决定((await 预览("remove")).reviewId)).data.applied, true);
  assert.equal((await 列表()).rule, null);
});

test("D15 WebServer 强制认证，拒绝 API owner、非交互登录、设备提供者和外部身份", async t => {
  const { 请求, 切换, owner, 连接, 登入, 设备, cwd, 列表, 预览, 决定 } = await 管理站环境(t);
  切换(undefined);
  assert.equal((await 请求("list")).status, 401);
  const 普通设备 = 连接();
  设备.bind(普通设备, { id: crypto.randomUUID(), kind: "browser", secure: false });
  切换(owner);
  const 页 = await 预览();
  for (const 非浏览器 of [连接(), 普通设备, 登入(连接("owner", "none")), 登入(连接("waybill-client"))]) {
    切换(非浏览器);
    for (const r of [await 请求("list"), await 决定(页.reviewId)]) {
      assert.equal(r.status, 403);
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.ok(!r.text.includes(cwd) && !r.text.includes(页.reviewId));
    }
  }
  await owner.dispose();
  切换(登入());
  assert.equal((await 决定(页.reviewId)).status, 409);
  assert.equal((await 列表()).rule, null);
});

test("D15 只接受本机同源 JSON 请求，跨站、缺头、表单和非精确地址不能改变待审页", async t => {
  const { 请求, headers, 预览, 决定 } = await 管理站环境(t);
  const 页 = await 预览();
  for (const [名, 值] of [["Origin", null], ["Origin", "null"], ["Origin", "http://127.0.0.1:1"],
    ["Sec-Fetch-Site", null], ["Sec-Fetch-Site", "cross-site"], ["Sec-Fetch-Site", "same-site"],
    ["X-Waybill-Panel", null], ["X-Waybill-Panel", "2"]]) {
    const 新头 = { ...headers, [名]: 值 };
    if (值 === null) delete 新头[名];
    const r = await 请求("list", {}, { headers: 新头 });
    assert.equal(r.status, 403, 名 + "=" + 值);
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
  for (const 变化 of [{ "Content-Type": "text/plain" }, { "Content-Type": "application/x-www-form-urlencoded" },
    { "Content-Encoding": "gzip" }]) {
    assert.equal((await 请求("list", {}, { headers: { ...headers, ...变化 } })).status, 400);
  }
  for (const path of ["list?extra=1", "list/", "%6cist", "decide%23"]) {
    assert.equal((await 请求(path)).status, 400);
  }
  const r = await 请求("list", {}, { method: "GET", body: undefined });
  assert.equal(r.status, 405);
  assert.equal(r.headers.get("allow"), "POST");
  assert.equal((await 决定(页.reviewId)).data.applied, true);
});

test("D15 严格限定请求字段、编号和大小，拒绝重复键、额外目录与自报动作", async t => {
  const { 请求, 列表, 决定, worktree } = await 管理站环境(t);
  const { choiceId } = await 列表();
  const x = { choiceId, mode: "status", hours: 1 };
  for (const 变化 of [{ cwd: worktree }, { actions: ["dispatch"] }, { expiresAt: 1 }, { hours: 10 },
    { hours: "1" }, { mode: "remove" }, { mode: "admin" }, { choiceId: [choiceId] }, { choiceId: "bad" }]) {
    assert.equal((await 请求("preview", { ...x, ...变化 })).status, 400);
  }
  const r = await 请求("preview", x);
  assert.equal(r.status, 200);
  const { reviewId } = r.data;
  for (const body of ["", "null", "[]", "{", '{"__proto__":{}}', " ".repeat(1024) + "{}",
    '{"reviewId":"' + reviewId + '","decision":"reject","decision":"approve"}',
    '{"reviewId":"' + reviewId + '","deci\\u0073ion":"approve"}',
    JSON.stringify({ reviewId, decision: "approve", owner: true })]) {
    const 拒绝 = await 请求("decide", {}, { body });
    assert.equal(拒绝.status, 400, 拒绝.text);
    assert.ok(!拒绝.text.includes(reviewId));
  }
  assert.equal((await 决定(reviewId, "reject")).data.applied, false);
  assert.equal((await 列表()).rule, null);
});

test("D15 同一登录的新标签页替换旧预览，另一个登录不能代批，并发确认仅生效一次", async t => {
  const { 预览, 决定, 切换, owner, 登入, 列表 } = await 管理站环境(t);
  const 旧 = await 预览(), 新 = await 预览("status");
  assert.equal((await 决定(旧.reviewId)).status, 409);
  const 乙 = 登入();
  切换(乙);
  assert.equal((await 决定(新.reviewId)).status, 409);
  const 他 = await 预览();
  切换(owner);
  const 两次 = await Promise.all([决定(新.reviewId), 决定(新.reviewId)]);
  assert.deepEqual(两次.map(x => x.status).sort(), [200, 409]);
  切换(乙);
  assert.equal((await 决定(他.reviewId)).status, 409);
  assert.deepEqual((await 列表()).rule.actions, ["status"]);
});

test("D15 管理站交接后旧页失效，已登记规则保留，旧版只读总览和握手独立", async t => {
  const { 挂载, 撤, origin, 预览, 决定, 列表, 宿主 } = await 管理站环境(t);
  const 总览 = origin + "/api/waybill/v1/overview";
  const 握手 = origin + "/api/waybill/handshake";
  assert.equal((await (await fetch(总览)).json()).readOnly, true);
  assert.equal((await fetch(总览, { method: "POST" })).status, 405);
  assert.deepEqual(await (await fetch(握手)).json(), { service: "dsh-waybill", protocol: 1 });
  assert.equal((await 决定((await 预览()).reviewId)).data.applied, true);
  const 旧 = await 预览("remove");
  const 退出 = 挂载();
  撤();
  assert.equal((await 决定(旧.reviewId)).status, 409);
  assert.ok((await 列表()).rule);
  assert.equal((await 决定((await 预览("remove")).reviewId)).data.applied, true);
  await 宿主.关闭();
  assert.notEqual((await fetch(总览)).status, 200);
  退出();
});

for (const 场景 of ["登录释放", "管理站交接", "设备服务卸载"]) {
  test("D15 确认在途时" + 场景 + "，迟到的答复不能授权", async t => {
    const { 挂载, 撤, owner, 切换, 登入, m, hub, 预览, 决定, 列表, 入口, ctx } = await 管理站环境(t);
    const 开始 = Promise.withResolvers(), 放行 = Promise.withResolvers();
    const 退出 = 挂载({
      ...m, async 答复项目规则(...args) {
        开始.resolve();
        await 放行.promise;
        return m.答复项目规则(...args);
      },
    });
    撤();
    const 页 = await 预览();
    const 旧入口 = 入口.当前管理入口(owner);
    const 结果 = 决定(页.reviewId);
    try {
      await Promise.race([开始.promise, 结果.then(() => assert.fail("未到达确认入口"))]);
      if (场景 === "登录释放") {
        await owner.dispose();
        切换(登入());
      } else if (场景 === "管理站交接") {
        挂载();
        退出();
      } else {
        await hub.dispose();
      }
      assert.equal(旧入口.aborted, true);
      assert.equal(入口.当前管理入口(owner), undefined);
    } finally { 放行.resolve(); }
    const r = await 结果;
    assert.equal(r.status, 403, r.text);
    assert.equal(r.headers.get("cache-control"), "no-store");
    if (场景 === "设备服务卸载") {
      assert.equal(ctx.get("deviceHub"), undefined);
      ctx.plugin((await 加载("dsh-device-hub")).default, {});
      for (let i = 0; i < 150 && !ctx.get("deviceHub"); i++) await 等待(10);
      ctx.get("deviceHub").bindLogin(owner, { id: crypto.randomUUID(), kind: "browser", secure: false });
      挂载();
    }
    assert.equal((await 列表()).rule, null);
    assert.equal((await 决定(页.reviewId)).status, 409);
  });
}

test("D15 服务端复核分支变化，拒绝的确认不随分支恢复而复活", async t => {
  const { 预览, 决定, 列表, git } = await 管理站环境(t);
  const 页 = await 预览();
  git("switch", "-c", "moved");
  const r = await 决定(页.reviewId);
  assert.equal(r.status, 409);
  assert.equal(r.data.reason, "branch");
  git("switch", "develop");
  assert.equal((await 决定(页.reviewId)).status, 409);
  assert.equal((await 列表()).rule, null);
});

test("D15 读取未完成的确认正文时交接入口，中止旧请求且新入口不能复用旧页", async t => {
  const { request } = await import("node:http");
  const { 预览, 决定, 路径, headers, 入口, owner, 挂载, 撤, 列表, 设备 } = await 管理站环境(t);
  const { reviewId } = await 预览();
  const 原 = 入口.当前管理入口(owner);
  const 已核验 = Promise.withResolvers();
  const 原型 = Object.getPrototypeOf(设备), 查 = 原型.lookup;
  const 监听 = t.mock.method(原型, "lookup", function (peer) {
    if (peer === owner) 已核验.resolve();
    return 查.call(this, peer);
  });
  const 数据 = JSON.stringify({ reviewId, decision: "approve" });
  const 结束 = Promise.withResolvers();
  const req = request(路径 + "decide", {
    method: "POST", headers: { ...headers, "Content-Length": Buffer.byteLength(数据) },
    signal: AbortSignal.timeout(8000),
  }, res => { res.resume(); 结束.resolve(res.statusCode); });
  req.on("error", e => 结束.resolve(e.code));
  try {
    req.write(数据.slice(0, -1));
    await Promise.race([已核验.promise, 结束.promise.then(() => assert.fail("提前结束"))]);
    监听.mock.restore();
    挂载();
    撤();
    assert.ok(原.aborted);
    assert.equal(await 结束.promise, "ECONNRESET");
    assert.equal((await 决定(reviewId)).status, 409);
    assert.equal((await 列表()).rule, null);
  } finally { req.destroy(); }
});

async function 对话站环境(t) {
  const e = await 管理站环境(t);
  const 目标 = (path, body, options) => e.请求(path, body, options, e.origin + "/api/waybill/v1/targets/");
  const 授权项目 = async (mode = "dispatch") => {
    assert.equal((await e.决定((await e.预览(mode)).reviewId)).data.applied, true);
    return e.列表();
  };
  const 列对话 = async choiceId => {
    const r = await 目标("list", { choiceId });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get("cache-control"), "no-store");
    return r.data.items;
  };
  const 选对话 = choiceId => 目标("preview", { choiceId });
  return { ...e, 目标, 授权项目, 列对话, 选对话 };
}

async function 续选环境(t) {
  const e = await 对话站环境(t);
  const 页 = await e.预览("status");
  assert.equal(页.canResume, true);
  const 确认 = { reviewId: 页.reviewId, decision: "approve", continueToTargets: true };
  assert.equal((await e.请求("decide", { ...确认, decision: "reject" })).status, 400);
  const { data } = await e.请求("decide", 确认);
  assert.ok(data.applied && data.resumeId && data.resumeId !== 页.reviewId);
  assert.equal((await e.请求("decide", 确认)).status, 409);
  const 续选 = () => e.请求("resume", { resumeId: data.resumeId });
  return { ...e, 页, 续选, resumeId: data.resumeId };
}

test("RC4-C 连续选择限原登录一次，沿用原期限，重新生成对话选择页", async t => {
  const e = await 续选环境(t);
  e.切换(e.登入());
  assert.equal((await e.续选()).status, 409);
  e.切换(e.owner);
  assert.equal((await e.请求("resume", { resumeId: e.resumeId, cwd: e.cwd })).status, 400);
  const r = await Promise.all([e.续选(), e.续选()]);
  assert.deepEqual(r.map(x => x.status).sort(), [200, 409]);
  const x = r.find(x => x.status === 200).data;
  assert.equal(x.selectBy, e.页.confirmBy);
  assert.deepEqual(x.rule, e.页.rule);
  assert.equal(x.cwd, e.cwd);
  assert.notEqual(x.targetsId, e.resumeId);
  assert.equal((await e.目标("list", { choiceId: e.resumeId })).status, 409);
  const 页 = await e.目标("list", { choiceId: x.targetsId });
  assert.equal(页.data.confirmBy, x.selectBy);
  assert.ok(页.data.items.length);
  assert.equal(e.宿主.占用目标().size, 0);
});

for (const 情况 of ["重选", "超时", "切换分支", "重复项目", "入口替换"]) {
  test("RC4-C 续选拒绝" + 情况 + "，不能复用或续期", async t => {
    const e = await 续选环境(t);
    let 还原 = () => {};
    if (情况 === "重选") await e.列表();
    if (情况 === "超时") {
      const now = performance.now.bind(performance);
      const m = t.mock.method(performance, "now", () => now() + 31000);
      还原 = () => m.mock.restore();
    }
    if (情况 === "切换分支") {
      e.git("switch", "-c", "other");
      还原 = () => e.git("switch", "develop");
    }
    if (情况 === "重复项目") {
      const reg = e.ctx.get("workspaceRegistry");
      const items = [...reg.list()];
      const m = t.mock.method(reg, "list", () => [...items, items.find(p => p.path === e.cwd)]);
      还原 = () => m.mock.restore();
    }
    if (情况 === "入口替换") { e.撤(); e.挂载(); }
    try { assert.equal((await e.续选()).status, 409); } finally { 还原(); }
    assert.equal((await e.续选()).status, 409);
    assert.deepEqual((await e.列表()).rule, e.页.rule);
    assert.equal(e.宿主.占用目标().size, 0);
  });
}

test("D16 获准项目列出和预览，完整标识与许可留在宿主，不发码或绑定", async t => {
  const { a, 项目, 目标, 列表, 预览, 授权项目, 列对话, 选对话, m, owner, 宿主, worktree, cwd } = await 对话站环境(t);
  const 无权 = await 列表();
  assert.equal(无权.targetsId, undefined);
  assert.equal((await 目标("list", { choiceId: 无权.choiceId })).status, 409);
  const 行 = await 授权项目();
  assert.notEqual(行.targetsId, 行.choiceId);
  assert.equal((await 目标("list", { choiceId: 行.choiceId })).status, 409);
  const items = await 列对话(行.targetsId);
  assert.equal(items.length, 1);
  const [项] = items;
  assert.deepEqual(Object.keys(项).sort(), ["blocked", "branch", "choiceId", "sessionShort", "title", "worktreeShort"]);
  assert.equal(项.sessionShort, "aaaaaaaa");
  assert.equal(项.blocked, null);
  assert.equal((await 选对话(行.targetsId)).status, 409);
  assert.equal((await m.预览(owner, 项.choiceId)).ok, false);
  const r = await 选对话(项.choiceId);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const { confirmBy, selectionId, targetView } = r.data;
  assert.ok(selectionId && confirmBy > Date.now() && confirmBy <= Date.now() + 300000);
  assert.ok(targetView && targetView !== selectionId);
  assert.deepEqual(r.data, { ok: true, targetView, title: 项.title, sessionShort: 项.sessionShort, selectionId, worktree, cwd,
    branch: "develop", actions: ["dispatch", "status"], expiresAt: 行.rule.expiresAt, disableDynamicQuestions: true, confirmBy });
  for (const id of [a, 项目.id]) assert.ok(!(JSON.stringify(items) + r.text).includes(id));
  assert.equal((await 选对话(项.choiceId)).status, 409);
  assert.deepEqual(m.待绑定(owner), []);
  assert.equal(宿主.占用目标().size, 0);
  await 预览("status");
  assert.equal((await m.生成(owner, selectionId)).ok, false);
});

test("D3 对话页标识只供当前登录核对，轮询不重列，刷新、重新选择和交接使旧页失效", async t => {
  const { 授权项目, 目标, 选对话, 请求, origin, owner, 切换, 登入, 列表, ctx, 撤, 挂载, m } = await 对话站环境(t);
  const 总表 = async () => (await 请求("overview", {}, {}, origin + "/api/waybill/v1/grants/")).data;
  const 列出 = async choiceId => (await 目标("list", { choiceId })).data;
  const { targetsId } = await 授权项目();
  const 页 = await 列出(targetsId);
  assert.ok(页.targetView && 页.targetView !== targetsId && 页.targetView !== 页.items[0].choiceId);
  assert.equal((await 选对话(页.targetView)).status, 409);
  const 读 = t.mock.method(Object.getPrototypeOf(ctx.get("sessionQuery")), "listSessions");
  try {
    assert.equal((await 总表()).targetView, 页.targetView);
    切换(登入());
    assert.equal((await 总表()).targetView, undefined);
    切换(owner);
    assert.equal(读.mock.callCount(), 0);
  } finally { 读.mock.restore(); }
  const 新页 = await 列出(targetsId);
  assert.notEqual(新页.targetView, 页.targetView);
  assert.equal(新页.confirmBy, 页.confirmBy);
  const 预览 = (await 选对话(新页.items[0].choiceId)).data;
  assert.ok(预览.targetView && 预览.targetView !== 新页.targetView);
  assert.equal(预览.confirmBy, 页.confirmBy);
  const 表 = await 总表();
  assert.equal(表.targetView, 预览.targetView);
  assert.ok(!JSON.stringify(表).includes(预览.selectionId));
  assert.equal((await m.签发绑定码(owner, 表.targetView)).ok, false);
  const 重选 = await 列表();
  assert.equal((await 总表()).targetView, undefined);
  assert.ok((await 列出(重选.targetsId)).targetView);
  挂载();
  撤();
  assert.equal((await 总表()).targetView, undefined);
  assert.deepEqual(m.待绑定(owner), []);
});

test("D16 宿主规则只读仍可选对话，拒绝自报范围、会话 ID 以及跨入口编号", async t => {
  const { 宿主, 项目, 规则, a, 列表, 列对话, 目标, 选对话, 请求, owner, m } = await 对话站环境(t);
  assert.ok(宿主.更新项目规则(项目.id, 规则));
  const 行 = await 列表();
  assert.equal(行.blocked, "host-policy");
  assert.equal(行.choiceId, undefined);
  assert.equal((await 请求("preview", { choiceId: 行.targetsId, mode: "remove" })).status, 409);
  const [{ choiceId }] = await 列对话(行.targetsId);
  for (const x of [{ sessionId: a }, { choiceId: a }, { choiceId, sessionId: a }, { choiceId, mode: "dispatch" },
    { choiceId, cwd: 规则.cwd }, { choiceId, actions: ["dispatch"] }, { choiceId, hours: 8 }]) {
    for (const p of ["list", "preview"]) assert.equal((await 目标(p, x)).status, 400);
  }
  assert.equal((await 目标("generate", { choiceId })).status, 400);
  const r = await 选对话(choiceId);
  assert.deepEqual(r.data.actions, ["status"]);
  const 内部 = (await m.列出(owner)).items[0];
  assert.equal((await 选对话(内部.choiceId)).status, 409);
});

test("D16 同名同前缀、短 ID 与缺标题，列表只读取获准目标的标题投影", async t => {
  const { ctx, a, b, 上线, rows, cwd, 项目, 授权项目, 列对话, 选对话 } = await 对话站环境(t);
  上线(rows[1].header);
  for (const id of ["session-aaaaaaaa-2", "xyz"]) {
    上线({ id, createdAt: 102, cwd });
    await 项目.attachSession(id);
  }
  const { targetsId } = await 授权项目();
  const 调用 = [];
  const 投影 = t.mock.method(Object.getPrototypeOf(ctx.get("sessionProjections")), "getProjections", (s, keys) => {
    调用.push([s.id, keys]);
    return { values: { title: s.id === "xyz" ? "" : "同名", content: "不应泄露" } };
  });
  const items = await 列对话(targetsId);
  投影.mock.restore();
  assert.equal(items.length, 3);
  assert.equal(new Set(items.map(x => x.sessionShort)).size, 3);
  assert.equal(items.filter(x => x.title === "同名").length, 2);
  assert.equal(items.filter(x => x.title === x.sessionShort).length, 1);
  assert.equal(调用.length, 3);
  for (const [id, keys] of 调用) { assert.notEqual(id, b); assert.deepEqual(keys, ["title"]); }
  const 选 = items.find(x => x.title === "同名");
  const r = await 选对话(选.choiceId);
  assert.equal(r.data.sessionShort, 选.sessionShort);
  for (const s of [a, b, "xyz", "session-aaaaaaaa-2", "不应泄露"]) assert.ok(!(JSON.stringify(items) + r.text).includes(s));
});

test("D16 同目录项目按登记区分，未授权、归属冲突和非所选项目均不提供选择", async t => {
  const { m, owner, 宿主, 规则, 项目, a, b, cwd, 上线, rows, 归档, 列对话, 选对话, 请求 } = await 对话站环境(t);
  上线(rows[1].header);
  const 乙 = { id: "another-workspace", title: "乙", path: cwd, sessionIds: [b],
    getSessionHeaders: () => [rows[1].header] };
  const 原型 = Object.getPrototypeOf(归档), 旧查询 = 原型.get;
  const 查询 = t.mock.method(原型, "get", function (id) {
    return id === 乙.id ? 乙 : 旧查询.call(this, id);
  });
  const 列举 = t.mock.method(原型, "list", () => [项目, 乙]);
  try {
    assert.ok(宿主.更新项目规则(项目.id, 规则));
    const [甲行, 乙行] = (await 请求("list")).data.items;
    assert.equal(乙行.targetsId, undefined);
    assert.deepEqual((await 列对话(甲行.targetsId)).map(x => x.sessionShort), ["aaaaaaaa"]);
    assert.ok(宿主.更新项目规则(乙.id, { ...规则, actions: ["dispatch", "status"] }));
    const [甲页, 乙页] = (await 请求("list")).data.items;
    const [乙项] = await 列对话(乙页.targetsId);
    assert.equal(乙项.sessionShort, "bbbbbbbb");
    assert.deepEqual((await 选对话(乙项.choiceId)).data.actions, ["dispatch", "status"]);
    const [甲项] = await 列对话(甲页.targetsId);
    assert.equal(甲项.sessionShort, "aaaaaaaa");
    乙.sessionIds.push(a);
    assert.equal((await 选对话(甲项.choiceId)).status, 409);
    assert.deepEqual(await 列对话(甲页.targetsId), []);
    assert.deepEqual((await 列对话(乙页.targetsId)).map(x => x.sessionShort), ["bbbbbbbb"]);
    assert.deepEqual(m.待绑定(owner), []);
  } finally { 列举.mock.restore(); 查询.mock.restore(); }
});

test("D16 归档或移出立即废弃旧选择，恢复成员不恢复预览，分支变化不能选", async t => {
  const { a, 项目, 归档, git, 授权项目, 列对话, 选对话, m, owner } = await 对话站环境(t);
  const { targetsId } = await 授权项目();
  const [旧] = await 列对话(targetsId);
  await 归档.archiveSession(a);
  assert.equal((await 选对话(旧.choiceId)).status, 409);
  assert.deepEqual(await 列对话(targetsId), []);
  await 归档.unarchiveSession(a);
  const [新] = await 列对话(targetsId);
  const r = await 选对话(新.choiceId);
  assert.equal(r.status, 200);
  await 项目.detachSession(a);
  await 项目.attachSession(a);
  assert.equal((await m.生成(owner, r.data.selectionId)).ok, false);
  const [再选] = await 列对话(targetsId);
  git("switch", "-c", "other");
  const 失效 = await 选对话(再选.choiceId);
  assert.equal(失效.status, 409);
  assert.equal(失效.data.reason, "branch");
  git("switch", "develop");
  assert.equal((await 选对话(再选.choiceId)).status, 409);
  assert.deepEqual(m.待绑定(owner), []);
});

test("D16 拦截旧队列、待绑定、已绑定和撤权后收尾占位，均无选择编号", async t => {
  const { 授权项目, a, entries, 列对话, 选对话, m, owner, 申请, 派工, agent, 宿主 } = await 对话站环境(t);
  const { targetsId } = await 授权项目();
  const 行 = async () => (await 列对话(targetsId))[0];
  const 阻止 = async why => {
    const x = await 行();
    assert.equal(x.blocked, why);
    assert.equal(x.choiceId, undefined);
  };
  const 旧 = await 行();
  entries.push({ options: { name: "dsh-waybill", config: { sessionId: a } } });
  assert.equal((await 选对话(旧.choiceId)).status, 409);
  await 阻止("legacy");
  entries.pop();
  const 页 = await 选对话((await 行()).choiceId);
  const 码 = await m.生成(owner, 页.data.selectionId);
  assert.ok(码.ok);
  await 阻止("pending");
  const 审 = m.查阅(owner, 申请(码.code));
  const ref = (await m.答复(owner, 审.reviewId, "approve")).binding;
  await 阻止("bound");
  const 开始 = Promise.withResolvers(), 结束 = Promise.withResolvers();
  agent.whenIdle = () => { 开始.resolve(); return 结束.promise; };
  const 任务 = 派工(ref, "仅修改 sample.txt");
  try {
    await Promise.race([开始.promise, 任务.then(() => assert.fail("未进入收尾"))]);
    assert.ok(m.撤销(owner, ref));
    assert.equal((await 任务).ok, false);
    await 阻止("unfinished");
  } finally { 结束.resolve(); }
  for (let i = 0; i < 150 && 宿主.待收尾().length; i++) await 等待(20);
  assert.ok((await 行()).choiceId);
});

test("D16 登录、同源与路由交接检查复用于对话接口，跨登录不能取用编号", async t => {
  const { 授权项目, 列对话, 选对话, headers, 目标, owner, 切换, 登入, 连接, 撤, 挂载, 列表 } = await 对话站环境(t);
  const { targetsId } = await 授权项目();
  const [{ choiceId }] = await 列对话(targetsId);
  for (const [p, id] of [["list", targetsId], ["preview", choiceId]]) {
    const body = { choiceId: id };
    切换(owner);
    assert.equal((await 目标(p, body, { headers: { ...headers, Origin: "null" } })).status, 403);
    assert.equal((await 目标(p, body, { method: "GET", body: undefined })).status, 405);
    assert.equal((await 目标(p + "?extra", body)).status, 400);
    切换(undefined);
    assert.equal((await 目标(p, body)).status, 401);
    切换(连接());
    assert.equal((await 目标(p, body)).status, 403);
    切换(登入());
    assert.equal((await 目标(p, body)).status, 409);
  }
  切换(owner);
  挂载();
  撤();
  assert.equal((await 选对话(choiceId)).status, 409);
  assert.equal((await 目标("list", { choiceId: targetsId })).status, 409);
  assert.ok((await 列对话((await 列表()).targetsId))[0].choiceId);
});

function 延迟一次查询(t, ctx) {
  const 开始 = Promise.withResolvers(), 结束 = Promise.withResolvers();
  const 原型 = Object.getPrototypeOf(ctx.get("sessionQuery")), 查询 = 原型.listSessions;
  const 模拟 = t.mock.method(原型, "listSessions", async function (...args) {
    模拟.mock.restore();
    const 行 = await 查询.apply(this, args);
    开始.resolve();
    await 结束.promise;
    return 行;
  });
  return { 开始: 开始.promise, 放行: 结束.resolve };
}

test("D16 同一登录并发刷新只保留最新对话页，慢查询丢弃，预览和选择均不可回放", async t => {
  const { ctx, 授权项目, 目标, 列对话, 选对话, m, owner, 列表 } = await 对话站环境(t);
  const { targetsId } = await 授权项目();
  const { 开始, 放行 } = 延迟一次查询(t, ctx);
  const 旧 = 目标("list", { choiceId: targetsId });
  let 行;
  try {
    await Promise.race([开始, 旧.then(() => assert.fail("未进入查询"))]);
    [行] = await 列对话(targetsId);
  } finally { 放行(); }
  const 慢 = await 旧;
  assert.equal(慢.status, 409);
  assert.equal(慢.data.items, undefined);
  const 结果 = await Promise.all([选对话(行.choiceId), 选对话(行.choiceId)]);
  assert.deepEqual(结果.map(x => x.status).sort(), [200, 409]);
  const { selectionId } = 结果.find(x => x.status === 200).data;
  await 列对话(targetsId);
  assert.equal((await m.生成(owner, selectionId)).ok, false);
  const [现] = await 列对话(targetsId);
  await 列表();
  assert.equal((await 选对话(现.choiceId)).status, 409);
  assert.equal((await 目标("list", { choiceId: targetsId })).status, 409);
});

test("D16 选定后同一项目在另一登录缩权，旧预览不能沿用，重新授权也不复活", async t => {
  const { owner, 切换, 登入, 授权项目, 列对话, 选对话, m, 列表, 目标 } = await 对话站环境(t);
  const { targetsId } = await 授权项目();
  const r = await 选对话((await 列对话(targetsId))[0].choiceId);
  assert.equal(r.status, 200);
  const 乙 = 登入();
  切换(乙);
  await 授权项目("status");
  切换(owner);
  assert.equal((await m.生成(owner, r.data.selectionId)).ok, false);
  assert.equal((await 目标("list", { choiceId: targetsId })).status, 409);
  const [项] = await 列对话((await 列表()).targetsId);
  assert.deepEqual((await 选对话(项.choiceId)).data.actions, ["status"]);
  切换(乙);
  await 授权项目();
  切换(owner);
  assert.equal((await m.生成(owner, r.data.selectionId)).ok, false);
  assert.deepEqual(m.待绑定(owner), []);
});

test("D16 查询中途交接路由或撤权，迟到预览不能带回路径和选择编号", async t => {
  const { ctx, 授权项目, 列对话, 选对话, 宿主, 挂载, 撤, 项目, cwd } = await 对话站环境(t);
  for (const 交接 of [false, true]) {
    const [行] = await 列对话((await 授权项目()).targetsId);
    const { 开始, 放行 } = 延迟一次查询(t, ctx);
    const 请求 = 选对话(行.choiceId);
    try {
      await Promise.race([开始, 请求.then(() => assert.fail("未进入查询"))]);
      if (交接) { 挂载(); 撤(); }
      else assert.ok(宿主.更新项目规则(项目.id, null));
    } finally { 放行(); }
    const r = await 请求;
    assert.equal(r.status, 交接 ? 403 : 409);
    assert.equal(r.data.selectionId, undefined);
    assert.ok(!JSON.stringify(r.data).includes(JSON.stringify(cwd)));
  }
});

test("D16 项目选择至预览共用五分钟，刷新对话不延长，时间回拨后不能复活旧选择", async t => {
  const { 授权项目, 列对话, 选对话, m, owner, 目标 } = await 对话站环境(t);
  const 起始 = Date.now(), { targetsId } = await 授权项目(), 取时 = Date.now();
  const 时间 = t.mock.method(Date, "now", () => 取时 + 240000);
  try {
    const [行] = await 列对话(targetsId);
    const 页 = await 选对话(行.choiceId);
    assert.equal(页.status, 200);
    assert.ok(页.data.confirmBy >= 起始 + 300000 && 页.data.confirmBy <= 取时 + 300000);
    时间.mock.mockImplementation(() => 页.data.confirmBy);
    assert.equal((await m.生成(owner, 页.data.selectionId)).ok, false);
    assert.equal((await 目标("list", { choiceId: targetsId })).status, 409);
  } finally { 时间.mock.restore(); }
  assert.equal((await 目标("list", { choiceId: targetsId })).status, 409);
});

async function 邀请站环境(t) {
  const e = await 对话站环境(t);
  await e.授权项目();
  const 邀请 = (path, body, options) => e.请求(path, body, options, e.origin + "/api/waybill/v1/invitations/");
  async function 选定() {
    const [行] = await e.列对话((await e.列表()).targetsId);
    const r = await e.选对话(行.choiceId);
    assert.equal(r.status, 200);
    return r.data.selectionId;
  }
  const 签发 = selectionId => 邀请("issue", { selectionId });
  const 待绑定 = async () => {
    const r = await 邀请("list", {});
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    return r.data.items;
  };
  const 重发 = actionId => 邀请("reissue", { actionId });
  const 取消 = actionId => 邀请("cancel", { actionId });
  return { ...e, 邀请, 选定, 签发, 待绑定, 重发, 取消 };
}

function 检查签发(r) {
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.deepEqual(Object.keys(r.data).sort(), ["code", "deadline", "inviteView", "ok"]);
  assert.ok(r.data.ok && /^[\w-]{22}\.[\w-]{32}$/.test(r.data.code));
  assert.ok(r.data.deadline > Date.now() && r.data.deadline <= Date.now() + 300000);
  return r.data.code;
}

test("D4 列表仅关联同一登录的当前码，重发、兑换和交接收回旧展示编号", async t => {
  const e = await 邀请站环境(t);
  const 总表 = async () => (await e.请求("overview", {}, {}, e.origin + "/api/waybill/v1/grants/")).data;
  const r = await e.签发(await e.选定());
  const code = 检查签发(r);
  const view = r.data.inviteView;
  assert.ok(view && view !== code.split(".")[0]);
  assert.equal((await 总表()).targetView, undefined);
  assert.equal((await 总表()).pending[0].inviteView, view);
  assert.equal((await e.取消(view)).status, 409);
  assert.equal((await e.重发(view)).status, 409);
  e.切换(e.登入());
  assert.notEqual((await 总表()).pending[0].inviteView, view);
  e.切换(e.owner);
  const [行] = await e.待绑定();
  assert.equal(行.inviteView, view);
  assert.notEqual(行.actionId, view);
  const 新 = await e.重发(行.actionId);
  const 新码 = 检查签发(新);
  assert.notEqual(新.data.inviteView, view);
  assert.equal((await 总表()).pending[0].inviteView, 新.data.inviteView);
  e.挂载();
  e.撤();
  assert.notEqual((await 总表()).pending[0].inviteView, 新.data.inviteView);
  assert.ok(e.申请(新码));
  for (const x of [(await 总表()).pending[0], (await e.待绑定())[0]]) {
    assert.ok(x.hasApplication && !x.inviteView && !x.actionId);
  }
});

test("D17 仅能从面板预览签发一次，摘要不含原码、完整 ID 或内部邀请编号", async t => {
  const { 选定, 签发, 待绑定, m, owner, 宿主, a, 申请, 重发, 取消 } = await 邀请站环境(t);
  assert.deepEqual(await 待绑定(), []);
  const 内部 = await m.预览(owner, (await m.列出(owner)).items[0].choiceId);
  assert.equal((await 签发(内部.selectionId)).status, 409);
  const selectionId = await 选定();
  const r = await 签发(selectionId);
  const code = 检查签发(r);
  const 重试 = await 签发(selectionId);
  assert.equal(重试.status, 409);
  assert.ok(!重试.text.includes(code));
  const [行] = await 待绑定();
  assert.deepEqual(Object.keys(行).sort(), ["actionId", "branch", "deadline", "hasApplication", "inviteView", "sessionShort", "title", "worktreeShort"]);
  assert.equal(行.deadline, r.data.deadline);
  assert.equal(行.hasApplication, false);
  assert.equal(行.sessionShort, "aaaaaaaa");
  for (const s of [code, code.split(".")[0], a]) assert.ok(!JSON.stringify(行).includes(s));
  assert.equal(宿主.占用目标().size, 0);
  const id = 申请(code);
  assert.ok(id);
  assert.equal(申请(code), null);
  for (const 操作 of [取消, 重发]) assert.equal((await 操作(行.actionId)).status, 409);
  const [待审] = await 待绑定();
  assert.ok(待审.hasApplication);
  assert.equal(待审.actionId, undefined);
  assert.ok(!JSON.stringify(待审).includes(id));
  assert.equal(宿主.占用目标().size, 0);
  const 审 = m.查阅(owner, id);
  assert.ok(审?.reviewId);
  await m.答复(owner, 审.reviewId, "reject");
  assert.deepEqual(await 待绑定(), []);
});

test("D17 重发替换旧版本，旧码和刷新前操作均失效，取消不发码", async t => {
  const { 选定, 签发, 待绑定, 重发, 取消, 申请 } = await 邀请站环境(t);
  const 首 = 检查签发(await 签发(await 选定()));
  const [旧] = await 待绑定(), [新] = await 待绑定();
  assert.notEqual(旧.actionId, 新.actionId);
  assert.equal((await 取消(旧.actionId)).status, 409);
  const 次 = 检查签发(await 重发(新.actionId));
  assert.ok(首 !== 次);
  assert.equal(申请(首), null);
  assert.equal((await 取消(新.actionId)).status, 409);
  assert.equal((await 重发(新.actionId)).status, 409);
  const [现] = await 待绑定();
  assert.deepEqual((await 取消(现.actionId)).data, { ok: true });
  assert.equal(申请(次), null);
  assert.deepEqual(await 待绑定(), []);
});

test("D17 同源与登录检查覆盖四个接口，只接受对应编号，其他登录和旧管理入口不能操作", async t => {
  const { owner, 切换, 登入, 连接, 邀请, 选定, 签发, 待绑定, a, m, headers, 重发, 取消, 挂载, 撤 } = await 邀请站环境(t);
  const selectionId = await 选定(), 乙 = 登入();
  切换(乙);
  assert.equal((await 签发(selectionId)).status, 409);
  切换(owner);
  检查签发(await 签发(selectionId));
  const [{ actionId }] = await 待绑定();
  const [{ inviteId }] = m.待绑定(owner);
  const api = 连接();
  for (const [p, x] of [["issue", { selectionId }], ["list", {}], ["reissue", { actionId }], ["cancel", { actionId }]]) {
    切换(undefined);
    assert.equal((await 邀请(p, x)).status, 401);
    切换(api);
    assert.equal((await 邀请(p, x)).status, 403);
    切换(owner);
    assert.equal((await 邀请(p, x, { headers: { ...headers, Origin: "null" } })).status, 403);
    assert.equal((await 邀请(p, x, { method: "GET", body: undefined })).status, 405);
    assert.equal((await 邀请(p + "?extra", x)).status, 400);
    for (const 额外 of [{ sessionId: a }, { inviteId }, { applicationId: "x" }, { actions: ["dispatch"] }]) {
      assert.equal((await 邀请(p, { ...x, ...额外 })).status, 400);
    }
  }
  切换(乙);
  assert.equal((await 重发(actionId)).status, 409);
  assert.equal((await 取消(actionId)).status, 409);
  切换(owner);
  挂载();
  撤();
  assert.equal((await 取消(actionId)).status, 409);
  assert.equal((await 重发(actionId)).status, 409);
  assert.equal((await 取消((await 待绑定())[0].actionId)).status, 200);
});

test("D17 签发已成功但浏览器中止响应，重试不能取回原码，凭最新列表可重新签发", async t => {
  const { origin, headers, 选定, 签发, 待绑定, 重发, 申请, m, 挂载, 撤 } = await 邀请站环境(t);
  const 已签 = Promise.withResolvers(), 放行 = Promise.withResolvers();
  挂载({
    ...m, async 签发绑定码(...args) {
      const 结果 = await m.签发绑定码(...args);
      已签.resolve(结果);
      await 放行.promise;
      return 结果;
    },
  });
  撤();
  const selectionId = await 选定(), 控制 = new AbortController();
  const 响应 = fetch(origin + "/api/waybill/v1/invitations/issue", {
    method: "POST", headers, body: JSON.stringify({ selectionId }), signal: 控制.signal,
  });
  let 旧;
  try {
    旧 = await Promise.race([已签.promise, 响应.then(() => assert.fail("未经过签发入口"))]);
    assert.ok(旧.ok);
    控制.abort();
    await assert.rejects(响应, { name: "AbortError" });
  } finally { 放行.resolve(); }
  const 重试 = await 签发(selectionId);
  assert.equal(重试.status, 409);
  assert.ok(!重试.text.includes(旧.code));
  const [行] = await 待绑定();
  assert.ok(!JSON.stringify(行).includes(旧.code));
  const code = 检查签发(await 重发(行.actionId));
  assert.equal(申请(旧.code), null);
  assert.ok(申请(code));
});

test("D17 同一预览并发签发只有一次成功，两次登录持有的旧邀请也不能取消新版本", async t => {
  const { owner, 切换, 登入, 选定, 签发, 待绑定, 重发, 取消, 申请 } = await 邀请站环境(t);
  const selectionId = await 选定();
  const 结果 = await Promise.all([签发(selectionId), 签发(selectionId)]);
  assert.deepEqual(结果.map(x => x.status).sort(), [200, 409]);
  const 首 = 检查签发(结果.find(x => x.status === 200));
  const [甲页] = await 待绑定();
  const 乙 = 登入();
  切换(乙);
  const [乙页] = await 待绑定();
  const 新 = 检查签发(await 重发(乙页.actionId));
  切换(owner);
  assert.equal((await 取消(甲页.actionId)).status, 409);
  assert.equal(申请(首), null);
  const [行] = await 待绑定();
  const 同时 = await Promise.all([重发(行.actionId), 取消(行.actionId)]);
  assert.deepEqual(同时.map(x => x.status).sort(), [200, 409]);
  assert.equal(申请(新), null);
  if (同时[0].status === 200) assert.ok(申请(检查签发(同时[0])));
  else assert.deepEqual(await 待绑定(), []);
});

for (const 场景 of ["客户端兑换", "刷新列表", "另一登录取消", "管理入口交接", "项目缩权"]) {
  test("D17 重发等待期间" + 场景 + "，迟到请求不能覆盖新状态", async t => {
    const { ctx, 选定, 签发, 待绑定, 重发, 申请, 取消, 切换, 登入, owner, 撤, 挂载, 宿主, 项目, 规则, m } = await 邀请站环境(t);
    const code = 检查签发(await 签发(await 选定()));
    const [旧] = await 待绑定();
    const { 开始, 放行 } = 延迟一次查询(t, ctx);
    const 操作 = 重发(旧.actionId);
    let id;
    try {
      await Promise.race([开始, 操作.then(() => assert.fail("未进入重发查询"))]);
      if (场景 === "客户端兑换") {
        id = 申请(code);
        assert.ok(id);
      } else if (场景 === "刷新列表") {
        await 待绑定();
      } else if (场景 === "另一登录取消") {
        切换(登入());
        assert.equal((await 取消((await 待绑定())[0].actionId)).status, 200);
        切换(owner);
      } else if (场景 === "管理入口交接") {
        挂载();
        撤();
      } else {
        assert.ok(宿主.更新项目规则(项目.id, 规则));
      }
    } finally { 放行(); }
    const r = await 操作;
    assert.equal(r.status, 场景 === "管理入口交接" ? 403 : 409);
    assert.equal(Object.hasOwn(r.data, "code"), false);
    assert.ok(!r.text.includes(code));
    if (id) {
      assert.ok((await 待绑定())[0].hasApplication);
      assert.ok(m.查阅(owner, id)?.reviewId);
    } else if (场景 === "项目缩权" || 场景 === "另一登录取消") {
      assert.deepEqual(await 待绑定(), []);
      assert.equal(申请(code), null);
    } else {
      assert.ok(申请(code));
    }
  });
}

test("D17 发码前切分支、缩权或移出不签发，重发复核分支但切分支仍能取消", async t => {
  const { 选定, 签发, 待绑定, 重发, 取消, git, 宿主, 规则, 项目, a, 申请 } = await 邀请站环境(t);
  const 旧 = await 选定();
  git("switch", "-c", "changed");
  assert.equal((await 签发(旧)).data.reason, "branch");
  git("switch", "develop");
  assert.equal((await 签发(旧)).status, 409);
  const 次 = await 选定();
  assert.ok(宿主.更新项目规则(项目.id, 规则));
  assert.equal((await 签发(次)).status, 409);
  const 三 = await 选定();
  await 项目.detachSession(a);
  await 项目.attachSession(a);
  assert.equal((await 签发(三)).status, 409);
  assert.deepEqual(await 待绑定(), []);
  const code = 检查签发(await 签发(await 选定()));
  git("switch", "changed");
  const r = await 重发((await 待绑定())[0].actionId);
  assert.equal(r.data.reason, "branch");
  assert.equal((await 取消((await 待绑定())[0].actionId)).status, 200);
  assert.equal(申请(code), null);
});

test("D17 已到期的邀请在列表中清理，时间恢复后无法重发、取消或兑换", async t => {
  const { 选定, 签发, 待绑定, 重发, 取消, 申请 } = await 邀请站环境(t);
  const code = 检查签发(await 签发(await 选定()));
  const [行] = await 待绑定();
  const 时间 = t.mock.method(Date, "now", () => 行.deadline);
  try { assert.deepEqual(await 待绑定(), []); }
  finally { 时间.mock.restore(); }
  assert.equal((await 重发(行.actionId)).status, 409);
  assert.equal((await 取消(行.actionId)).status, 409);
  assert.equal(申请(code), null);
  assert.deepEqual(await 待绑定(), []);
});

test("D17 取最新待绑定标题时恰好兑换，旧摘要失效，刷新后只提示待确认", async t => {
  const { ctx, 邀请, 选定, 签发, 申请, 待绑定 } = await 邀请站环境(t);
  const code = 检查签发(await 签发(await 选定()));
  const 原型 = Object.getPrototypeOf(ctx.get("sessionProjections"));
  const 方法 = t.mock.method(原型, "getProjections", () => {
    assert.ok(申请(code));
    return { values: { title: "旧标题" } };
  });
  try {
    const r = await 邀请("list");
    assert.equal(r.status, 409);
    assert.equal(r.data.items, undefined);
    assert.ok(!r.text.includes("旧标题"));
  } finally { 方法.mock.restore(); }
  const [新] = await 待绑定();
  assert.ok(新.hasApplication);
  assert.equal(新.actionId, undefined);
});

test("D17 从本机预览、签发和重发到内部申请，批准前不绑定，批准后只向原对话投递一次", async t => {
  const { m, owner, agent, 选定, 签发, 申请, 待绑定, 重发, 读取, 派工, a, 宿主 } = await 邀请站环境(t);
  const 投递 = t.mock.method(agent, "followup");
  const 首 = 检查签发(await 签发(await 选定()));
  const 次 = 检查签发(await 重发((await 待绑定())[0].actionId));
  assert.equal(申请(首), null);
  const 审 = m.查阅(owner, 申请(次));
  assert.equal(宿主.占用目标().size, 0);
  assert.equal(投递.mock.callCount(), 0);
  const ref = (await m.答复(owner, 审.reviewId, "approve")).binding;
  assert.deepEqual(await 待绑定(), []);
  assert.deepEqual(await 读取(ref), { ok: true, value: a });
  assert.ok((await 派工(ref, "仅修改 sample.txt")).ok);
  assert.equal(投递.mock.callCount(), 1);
  assert.ok(m.撤销(owner, ref));
  assert.equal((await 读取(ref)).ok, false);
  assert.equal(申请(次), null);
});

test("D17 取消和重发只影响指定邀请，同名对话列表保留短标识和独立动作", async t => {
  const { ctx, 项目, 上线, rows, 列表, 列对话, 选对话, 签发, 待绑定, 重发, 取消, 申请 } = await 邀请站环境(t);
  上线(rows[1].header);
  await 项目.attachSession(rows[1].header.id);
  const 方法 = t.mock.method(Object.getPrototypeOf(ctx.get("sessionProjections")), "getProjections",
    () => ({ values: { title: "同名" } }));
  try {
    const 发给 = async short => {
      const 行 = (await 列对话((await 列表()).targetsId)).find(x => x.sessionShort === short);
      return 检查签发(await 签发((await 选对话(行.choiceId)).data.selectionId));
    };
    const a = await 发给("aaaaaaaa"), b = await 发给("bbbbbbbb");
    const items = await 待绑定();
    assert.deepEqual(items.map(x => x.title), ["同名", "同名"]);
    const 甲 = items.find(x => x.sessionShort === "aaaaaaaa");
    const 乙 = items.find(x => x.sessionShort === "bbbbbbbb");
    assert.equal((await 取消(甲.actionId)).status, 200);
    const 新 = 检查签发(await 重发(乙.actionId));
    assert.equal(申请(a), null);
    assert.equal(申请(b), null);
    assert.ok(申请(新));
    assert.deepEqual((await 待绑定()).map(x => x.sessionShort), ["bbbbbbbb"]);
  } finally { 方法.mock.restore(); }
});

async function 复核站环境(t) {
  const e = await 邀请站环境(t);
  const 授权 = (path, body, options) => e.请求(path, body, options, e.origin + "/api/waybill/v1/grants/");
  const 核对 = reviewChoiceId => e.邀请("review", { reviewChoiceId });
  const 答复 = (reviewId, decision = "approve") => e.邀请("decide", { reviewId, decision });
  const 解绑 = actionId => 授权("revoke", { actionId });
  const 已绑定 = async () => {
    const r = await 授权("list");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get("cache-control"), "no-store");
    return r.data.items;
  };
  async function 提交(short = "aaaaaaaa") {
    const 行 = (await e.列对话((await e.列表()).targetsId)).find(x => x.sessionShort === short);
    const code = 检查签发(await e.签发((await e.选对话(行.choiceId)).data.selectionId));
    const id = e.申请(code);
    assert.ok(id);
    const 项 = (await e.待绑定()).find(x => x.sessionShort === short);
    assert.ok(项.hasApplication && 项.reviewChoiceId && !项.actionId);
    return { code, id, 项 };
  }
  async function 打开申请(short) {
    const { 项 } = await 提交(short);
    const r = await 核对(项.reviewChoiceId);
    assert.equal(r.status, 200, r.text);
    return r.data;
  }
  async function 确认申请(short) {
    const 页 = await 打开申请(short);
    assert.deepEqual((await 答复(页.reviewId)).data, { ok: true, approved: true });
    const [项] = e.m.有效绑定(e.owner).filter(x => x.sessionId === (short === "bbbbbbbb" ? e.b : e.a));
    return { bindingId: 项.bindingId, revision: 项.revision };
  }
  return { ...e, 授权, 核对, 答复, 解绑, 已绑定, 提交, 打开申请, 确认申请 };
}

test("D18 核对身份、对话、分支与范围，刷新列表不改变决定，批准后才能投递，解绑立即失权", async t => {
  const { 提交, 核对, 申请, 答复, 解绑, 待绑定, 已绑定, 宿主, 派工, 读取, m, owner, a, 检查, worktree } = await 复核站环境(t);
  const { id, code, 项 } = await 提交();
  assert.deepEqual(await 已绑定(), []);
  const r = await 核对(项.reviewChoiceId);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers.get("cache-control"), "no-store");
  const 页 = r.data;
  assert.equal(页.clientName, "外部客户端");
  assert.equal(页.identityScope, "client");
  assert.equal(页.accessMode, "personal");
  assert.equal(页.sessionShort, "aaaaaaaa");
  assert.equal(页.branch, "develop");
  assert.equal(页.worktree, worktree);
  assert.deepEqual(页.actions, ["dispatch", "status"]);
  assert.equal(页.confirmBy, 项.deadline);
  assert.ok(页.confirmBy <= 页.expiresAt && 页.disableDynamicQuestions);
  assert.equal((await 核对(项.reviewChoiceId)).status, 409);
  assert.ok((await 待绑定())[0].reviewChoiceId);
  assert.equal(宿主.占用目标().size, 0);
  assert.equal(检查(), undefined);
  assert.deepEqual((await 答复(页.reviewId)).data, { ok: true, approved: true });
  assert.equal((await 答复(页.reviewId)).status, 409);
  assert.deepEqual(await 待绑定(), []);
  const [行] = await 已绑定();
  const [{ bindingId, revision, 约束 }] = m.有效绑定(owner);
  assert.equal(页.clientId, 约束.clientId);
  assert.equal(行.clientId, 页.clientId);
  assert.equal(行.title, 页.title);
  assert.deepEqual(行.actions, 页.actions);
  assert.ok(行.actionId && !行.reviewId);
  for (const secret of [code, code.split(".")[0], a, id, bindingId, "targetSignal", "revision"]) {
    assert.ok(!JSON.stringify([项, 页, 行]).includes(secret));
  }
  const ref = { bindingId, revision };
  assert.match(检查().reason, /待确认事项/);
  assert.ok((await 派工(ref, "仅修改 sample.txt")).ok);
  assert.deepEqual((await 解绑(行.actionId)).data, { ok: true, pendingCleanup: false });
  assert.equal((await 解绑(行.actionId)).status, 409);
  assert.deepEqual(await 已绑定(), []);
  assert.deepEqual(await 读取(ref), { ok: false });
  assert.equal(检查(), undefined);
  assert.equal(申请(code), null);
});

test("D18 列表旧编号、内部决定、另一登录和重开的旧复核页不可代答，拒绝后原码不退", async t => {
  const { 提交, 切换, 登入, owner, m, 核对, 答复, 申请, 已绑定, 待绑定, 检查 } = await 复核站环境(t);
  const { 项, code, id } = await 提交();
  const 内部 = m.查阅(owner, id);
  assert.equal((await 答复(内部.reviewId)).status, 409);
  const [新] = await 待绑定();
  assert.equal((await 核对(项.reviewChoiceId)).status, 409);
  const 第二 = 登入();
  切换(第二);
  assert.equal((await 核对(新.reviewChoiceId)).status, 409);
  切换(owner);
  const 旧 = (await 核对(新.reviewChoiceId)).data;
  切换(第二);
  assert.equal((await 答复(旧.reviewId)).status, 409);
  const 页 = (await 核对((await 待绑定())[0].reviewChoiceId)).data;
  切换(owner);
  assert.equal((await 答复(旧.reviewId)).status, 409);
  切换(第二);
  assert.deepEqual((await 答复(页.reviewId, "reject")).data, { ok: true, approved: false });
  assert.equal((await 答复(页.reviewId)).status, 409);
  assert.equal(申请(code), null);
  assert.deepEqual(await 待绑定(), []);
  assert.deepEqual(await 已绑定(), []);
  assert.equal(检查(), undefined);
});

test("D18 在途解绑保留占位和提问保护，任务安全收尾后才可换绑", async t => {
  const { 确认申请, 解绑, 已绑定, 派工, agent, 读取, 列表, 列对话, 宿主, 检查 } = await 复核站环境(t);
  const ref = await 确认申请();
  const [行] = await 已绑定();
  const 开始 = Promise.withResolvers(), 结束 = Promise.withResolvers();
  agent.whenIdle = () => { 开始.resolve(); return 结束.promise; };
  const 任务 = 派工(ref, "仅修改 sample.txt");
  try {
    await Promise.race([开始.promise, 任务.then(() => assert.fail("未进入收尾"))]);
    assert.deepEqual((await 解绑(行.actionId)).data, { ok: true, pendingCleanup: true });
    assert.equal((await 任务).ok, false);
    assert.equal((await 读取(ref)).ok, false);
    assert.deepEqual(await 已绑定(), []);
    assert.equal((await 列对话((await 列表()).targetsId))[0].blocked, "unfinished");
    assert.match(检查().reason, /待确认事项/);
  } finally { 结束.resolve(); }
  for (let i = 0; i < 150 && 宿主.待收尾().length; i++) await 等待(20);
  assert.deepEqual(宿主.待收尾(), []);
  assert.equal(检查(), undefined);
  assert.ok((await 列对话((await 列表()).targetsId))[0].choiceId);
});

test("D1 总表仅向本机管理登录声明，刷新不动申请，仅最新操作可撤销对应版本", async t => {
  const { origin, 切换, owner, 连接, 提交, 核对, 答复, 授权, 解绑, a } = await 复核站环境(t);
  const 能力 = async (headers = { "Sec-Fetch-Site": "same-origin" }) =>
    (await (await fetch(origin + "/api/waybill/v1/overview", { headers })).json()).capabilities;
  assert.equal((await 能力({})).dynamicBinding, false);
  assert.equal((await 能力({})).projectScope, false);
  assert.equal((await 能力({})).targetSelection, false);
  assert.equal((await 能力({})).applicationReview, false);
  切换(连接());
  assert.equal((await 能力()).removeBinding, false);
  assert.equal((await 能力()).projectScope, false);
  assert.equal((await 能力()).applicationReview, false);
  切换(owner);
  const caps = await 能力();
  assert.ok(caps.dynamicBinding && caps.removeBinding && caps.projectScope && caps.targetSelection && caps.invitationCodes && caps.applicationReview && caps.applicationApproval && !caps.addBinding);
  const { id, code, 项 } = await 提交();
  const 总表 = async () => {
    const r = await 授权("overview");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get("cache-control"), "no-store");
    for (const secret of [a, id, code, "reviewChoiceId", "bindingId", "revision"]) assert.ok(!r.text.includes(secret));
    return r.data;
  };
  const 待 = await 总表();
  assert.equal(待.pending.length, 1);
  assert.ok(待.pending[0].hasApplication && !待.pending[0].actionId);
  assert.deepEqual(待.bound, []);
  const 审 = (await 核对(项.reviewChoiceId)).data;
  await 总表();
  assert.ok((await 答复(审.reviewId)).data.approved);
  const { pending, bound: [旧] } = await 总表();
  assert.deepEqual(pending, []);
  const [新] = (await 总表()).bound;
  assert.ok(新.rowId && 新.rowId === 旧.rowId && 新.actionId !== 旧.actionId);
  assert.equal(新.callCount, 0);
  assert.equal((await 解绑(旧.actionId)).status, 409);
  assert.equal((await 解绑(新.rowId)).status, 409);
  const 并发 = await Promise.all(Array.from({ length: 7 }, () => 解绑(新.actionId)));
  assert.deepEqual(并发.map(x => x.status).sort(), [200, 409, 409, 409, 409, 409, 409]);
  assert.deepEqual(并发.find(x => x.status === 200).data, { ok: true, pendingCleanup: false });
  assert.deepEqual((await 总表()).bound, []);
});

test("D1 读取标题时绑定码被兑换，拒绝交付混合总表，下一次刷新可见申请", async t => {
  const { 签发, 选定, 申请, 授权, ctx } = await 复核站环境(t);
  const code = 检查签发(await 签发(await 选定()));
  const 投影 = t.mock.method(Object.getPrototypeOf(ctx.get("sessionProjections")), "getProjections", () => {
    申请(code);
    return { values: { title: "不应返回" } };
  });
  try {
    const r = await 授权("overview");
    assert.equal(r.status, 409);
    assert.equal(r.data.pending, undefined);
    assert.ok(!r.text.includes("不应返回"));
  } finally { 投影.mock.restore(); }
  assert.equal((await 授权("overview")).data.pending[0].hasApplication, true);
});

test("D18 仅同源本机管理登录可访问，拒绝改写范围、附带内部定位或混用项目决定", async t => {
  const { 打开申请, 邀请, 授权, headers, 切换, owner, 连接, 决定, 答复, 待绑定, a } = await 复核站环境(t);
  const { reviewId } = await 打开申请();
  const reviewChoiceId = (await 待绑定())[0].reviewChoiceId;
  const body = { reviewId, decision: "approve" };
  for (const [请求, path, data] of [[邀请, "review", { reviewChoiceId }], [邀请, "decide", body],
    [授权, "list", {}], [授权, "overview", {}], [授权, "revoke", { actionId: reviewChoiceId }]]) {
    assert.equal((await 请求(path, data, { headers: { ...headers, Origin: "https://example.invalid" } })).status, 403);
    assert.equal((await 请求(path, { ...data, sessionId: a })).status, 400);
    assert.equal((await 请求(path, data, { method: "GET", body: undefined })).status, 405);
    切换(连接());
    assert.equal((await 请求(path, data)).status, 403);
    切换(owner);
  }
  for (const bad of [{ ...body, actions: ["dispatch"] }, { ...body, decision: "yes" }, { ...body, branch: "other" }]) {
    assert.equal((await 邀请("decide", bad)).status, 400);
  }
  assert.equal((await 授权("revoke", { actionId: reviewId })).status, 409);
  assert.equal((await 决定(reviewId)).status, 409);
  assert.equal((await 答复(reviewId, "reject")).status, 200);
});

for (const 场景 of ["重复提交", "重开复核", "入口交接", "移出项目", "切换分支"]) {
  test("D18 等待批准时" + 场景 + "，只允许当前有效决定生效一次", async t => {
    const { ctx, 打开申请, 答复, 核对, 待绑定, 已绑定, 挂载, 撤, 项目, a, git, 宿主 } = await 复核站环境(t);
    const { reviewId } = await 打开申请();
    const { 开始, 放行 } = 延迟一次查询(t, ctx);
    const 操作 = 答复(reviewId);
    let 新;
    try {
      await Promise.race([开始, 操作.then(() => assert.fail("未进入批准查询"))]);
      if (场景 === "重复提交") {
        assert.equal((await 答复(reviewId)).status, 409);
        assert.equal((await 答复(reviewId, "reject")).status, 409);
      } else if (场景 === "重开复核") {
        新 = (await 核对((await 待绑定())[0].reviewChoiceId)).data;
        assert.notEqual(新.reviewId, reviewId);
      } else if (场景 === "入口交接") {
        挂载();
        撤();
      } else if (场景 === "移出项目") {
        await 项目.detachSession(a);
      } else {
        git("switch", "-c", "changed");
      }
    } finally { 放行(); }
    const r = await 操作;
    if (场景 === "重复提交") {
      assert.deepEqual(r.data, { ok: true, approved: true });
      assert.equal((await 已绑定()).length, 1);
    } else {
      assert.equal(r.status, 场景 === "入口交接" ? 403 : 409);
      assert.equal(宿主.占用目标().size, 0);
      assert.deepEqual(await 已绑定(), []);
      if (场景 === "入口交接") 新 = (await 核对((await 待绑定())[0].reviewChoiceId)).data;
      if (新) assert.deepEqual((await 答复(新.reviewId, "reject")).data, { ok: true, approved: false });
    }
    assert.equal((await 答复(reviewId)).status, 409);
    assert.deepEqual(await 待绑定(), []);
  });
}

test("D18 确认期限已过且时间回拨，不能重放旧决定或恢复申请", async t => {
  const { 打开申请, 答复, 待绑定, 已绑定 } = await 复核站环境(t);
  const { reviewId, confirmBy } = await 打开申请();
  const 时间 = t.mock.method(Date, "now", () => confirmBy);
  try { assert.equal((await 答复(reviewId)).status, 409); }
  finally { 时间.mock.restore(); }
  assert.equal((await 答复(reviewId)).status, 409);
  assert.deepEqual(await 待绑定(), []);
  assert.deepEqual(await 已绑定(), []);
});

test("D18 已绑定列表拒绝投影时撤权的旧数据，注销客户端后不再列出", async t => {
  const { 确认申请, ctx, 已绑定, 授权, 宿主, 读取 } = await 复核站环境(t);
  const ref = await 确认申请();
  const [行] = await 已绑定();
  const 方法 = t.mock.method(Object.getPrototypeOf(ctx.get("sessionProjections")), "getProjections", () => {
    宿主.注销(行.clientId);
    return { values: { title: "旧标题" } };
  });
  try {
    const r = await 授权("list");
    assert.equal(r.status, 409);
    assert.equal(r.data.items, undefined);
    assert.ok(!r.text.includes(行.clientId) && !r.text.includes("旧标题"));
  } finally { 方法.mock.restore(); }
  assert.deepEqual(await 已绑定(), []);
  assert.equal((await 读取(ref)).ok, false);
});

test("D18 同名对话独立解绑，切分支仍能撤权，旧页或其他登录均不能误撤重绑版本", async t => {
  const { 确认申请, 已绑定, 解绑, 上线, 项目, rows, ctx, 读取, 切换, owner, 登入, git, b } = await 复核站环境(t);
  上线(rows[1].header);
  await 项目.attachSession(b);
  t.mock.method(Object.getPrototypeOf(ctx.get("sessionProjections")), "getProjections", () => ({ values: { title: "同名" } }));
  const a1 = await 确认申请();
  const b1 = await 确认申请("bbbbbbbb");
  const 取甲 = async () => (await 已绑定()).find(x => x.sessionShort === "aaaaaaaa");
  const 旧 = await 取甲();
  const 甲 = await 取甲();
  assert.equal((await 解绑(旧.actionId)).status, 409);
  切换(登入());
  assert.equal((await 解绑(甲.actionId)).status, 409);
  git("switch", "-c", "changed");
  assert.deepEqual((await 解绑((await 取甲()).actionId)).data, { ok: true, pendingCleanup: false });
  git("switch", "develop");
  assert.equal((await 读取(a1)).ok, false);
  assert.equal((await 读取(b1)).value, b);
  const a2 = await 确认申请();
  切换(owner);
  assert.equal((await 解绑(甲.actionId)).status, 409);
  assert.equal((await 读取(a2)).ok, true);
  assert.deepEqual((await 已绑定()).map(x => [x.title, x.sessionShort]).sort(), [["同名", "aaaaaaaa"], ["同名", "bbbbbbbb"]]);
});

test("D18 由 A 换绑到 B，拒绝一次不恢复 A，B 只能访问新授权且受仅查状态限制", async t => {
  const { 新客户端, 确认申请, 已绑定, 解绑, 读取, 授权项目, 申请, 选定, 签发, 待绑定, 核对, 答复, m, owner, agent, a } = await 复核站环境(t);
  const b = 新客户端();
  const 投递 = t.mock.method(agent, "followup");
  const 旧 = await 确认申请();
  const [甲] = await 已绑定();
  assert.notEqual(甲.clientId, b.clientId);
  assert.equal((await b.读取(旧)).ok, false);
  assert.ok((await 解绑(甲.actionId)).data.ok);
  await 授权项目("status");
  for (const decision of ["reject", "approve"]) {
    const code = 检查签发(await 签发(await 选定()));
    assert.ok(b.申请(code));
    assert.equal(申请(code), null);
    const 页 = (await 核对((await 待绑定())[0].reviewChoiceId)).data;
    assert.equal(页.clientId, b.clientId);
    assert.deepEqual(页.actions, ["status"]);
    assert.equal((await 答复(页.reviewId, decision)).data.approved, decision === "approve");
    assert.equal((await 读取(旧)).ok, false);
    if (decision === "reject") assert.deepEqual(await 已绑定(), []);
  }
  const [{ bindingId, revision }] = m.有效绑定(owner);
  const 新 = { bindingId, revision };
  assert.notEqual(bindingId, 旧.bindingId);
  assert.equal((await 已绑定())[0].clientId, b.clientId);
  assert.equal((await 读取(新)).ok, false);
  assert.equal((await b.读取(旧)).ok, false);
  assert.equal((await b.读取(新)).value, a);
  assert.equal((await b.派工(新)).ok, false);
  assert.equal(投递.mock.callCount(), 0);
});

test("D18 交接后仍须重新查询解绑编号，默认只读入口拒绝四项写接口", async t => {
  const { ctx, 确认申请, 读取, 已绑定, 解绑, 邀请, 授权, 挂载, 撤 } = await 复核站环境(t);
  const { 应用管理入口 } = await import("../lib/panel.js");
  const { 取管理站摘要 } = await import("../lib/panel-host.js");
  const ref = await 确认申请();
  const [旧] = await 已绑定();
  const 退出 = 挂载();
  撤();
  assert.equal((await 解绑(旧.actionId)).status, 409);
  assert.ok((await 读取(ref)).ok);
  assert.ok((await 解绑((await 已绑定())[0].actionId)).data.ok);
  应用管理入口(ctx, { mode: "panel" });
  for (let i = 0; i < 150 && 取管理站摘要(ctx).成员数 !== 2; i++) await 等待(10);
  assert.equal(取管理站摘要(ctx).成员数, 2);
  退出();
  for (const path of ["review", "decide"]) assert.equal((await 邀请(path)).status, 405);
  for (const path of ["list", "revoke"]) assert.equal((await 授权(path)).status, 405);
});

// D19 通过宿主真实 Upgrade 入口，使用临时服务和独立本机连接。
async function 客户连接(t, origin, 变更 = x => x, 协议 = "waybill-client-v1") {
  const { host, port } = new URL(origin);
  const s = createConnection({ host: "127.0.0.1", port: Number(port) });
  const 行 = createInterface({ input: s, crlfDelay: Infinity });
  const 读 = 行[Symbol.asyncIterator]();
  t.after(() => { 行.close(); s.destroy(); });
  s.on("error", e => { if (e.code !== "ECONNRESET") throw e; });
  s.on("close", () => 行.close());
  s.setTimeout(10000, () => s.destroy());
  s.write(变更("GET /api/waybill/client HTTP/1.1\r\nHost: " + host +
    "\r\nConnection: Upgrade\r\nUpgrade: " + 协议 + "\r\n\r\n"));
  const 取 = async () => (await 读.next()).value;
  const 首 = await 取();
  if (首 !== "HTTP/1.1 101 Switching Protocols") return null;
  for (const h of ["Connection: Upgrade", "Upgrade: " + 协议, "Cache-Control: no-store", ""]) {
    assert.equal(await 取(), h);
  }
  const 欢迎 = JSON.parse(await 取());
  if (协议 !== "waybill-client-v1") return { s, 取, 欢迎 };
  const { clientId, credential, expiresAt } = 欢迎;
  assert.match(credential, /^[\w-]{43}$/);
  const 发 = async (x, key = credential) => {
    s.write(JSON.stringify({ ...x, credential: key }) + "\n");
    const raw = await 取();
    if (!raw) return null;
    assert.ok(!raw.includes(credential));
    return JSON.parse(raw);
  };
  assert.deepEqual(await 发({ op: "ready" }), { state: "ready" });
  return { s, 取, 发, credential, clientId, expiresAt, 申请: code => 发({ op: "apply", code }),
    查: requestId => 发({ op: "status", requestId }), 退出: () => 发({ op: "logout" }) };
}

test("D19 两个客户端通过真实宿主申请，确认前不授权，批准与解绑只影响本人，公开握手不变", async t => {
  const { origin, 签发, 选定, 待绑定, 核对, 答复, 已绑定, 解绑, 检查 } = await 复核站环境(t);
  const a = await 客户连接(t, origin), b = await 客户连接(t, origin);
  assert.notEqual(a.clientId, b.clientId);
  const code = 检查签发(await 签发(await 选定()));
  const 申请 = await a.申请(code);
  assert.equal(申请.state, "pending");
  assert.deepEqual(Object.keys(申请).sort(), ["confirmBy", "requestId", "state"]);
  assert.deepEqual(await b.申请(code), { state: "unavailable" });
  assert.deepEqual(await b.查(申请.requestId), { state: "unavailable" });
  assert.deepEqual(await 已绑定(), []);
  assert.equal(检查(), undefined);
  const 页 = (await 核对((await 待绑定())[0].reviewChoiceId)).data;
  assert.equal(页.clientId, a.clientId);
  assert.equal((await a.查(申请.requestId)).state, "pending");
  assert.ok((await 答复(页.reviewId)).data.approved);
  assert.deepEqual(await a.查(申请.requestId), { state: "approved", actions: 页.actions, expiresAt: 页.expiresAt });
  assert.deepEqual(await b.查(申请.requestId), { state: "unavailable" });
  assert.deepEqual(await (await fetch(origin + "/api/waybill/handshake")).json(), { service: "dsh-waybill", protocol: 1 });
  assert.ok((await 解绑((await 已绑定())[0].actionId)).data.ok);
  assert.deepEqual(await a.查(申请.requestId), { state: "inactive" });
  assert.deepEqual(await a.退出(), { state: "closed" });
  assert.deepEqual(await b.退出(), { state: "closed" });
});

test("D19 仅接受本机精确 Upgrade，拒绝浏览器、转发、管理凭据、重复头、查询串和预发正文", async t => {
  const { origin, 待绑定, 已绑定 } = await 复核站环境(t);
  const 基准 = await 客户连接(t, origin);
  assert.ok(基准);
  for (const header of ["Origin: " + origin, "Cookie: demo=1", "Authorization: Bearer example",
    "Sec-Fetch-Site: same-origin", "X-Forwarded-For: 127.0.0.1", "Connection: Upgrade", "Content-Length: 1"]) {
    assert.equal(await 客户连接(t, origin, x => x.replace("\r\n\r\n", "\r\n" + header + "\r\n\r\n")), null);
  }
  for (const 改 of [x => x.replace("/client ", "/client?x=1 "), x => x.replace("waybill-client-v1", "websocket"),
    x => x.replace("127.0.0.1", "localhost"), x => x + "{}\n"]) assert.equal(await 客户连接(t, origin, 改), null);
  assert.deepEqual(await 待绑定(), []);
  assert.deepEqual(await 已绑定(), []);
  assert.deepEqual(await 基准.退出(), { state: "closed" });
});

test("D19 凭据与连接同时匹配，混用、重复字段、超长或自报会话均停用该连接", async t => {
  const { origin, 签发, 选定, 待绑定 } = await 复核站环境(t);
  const a = await 客户连接(t, origin);
  const b = await 客户连接(t, origin);
  const code = 检查签发(await 签发(await 选定()));
  assert.equal(await b.发({ op: "apply", code }, a.credential), null);
  const c = await 客户连接(t, origin);
  assert.equal(await c.发({ op: "apply", code, sessionId: "wrong" }), null);
  const d = await 客户连接(t, origin);
  d.s.write('{"op":"logout","op":"apply","code":"' + code + '","credential":"' + d.credential + '"}\n');
  assert.equal(await d.取(), undefined);
  const e = await 客户连接(t, origin);
  e.s.write("x".repeat(513));
  assert.equal(await e.取(), undefined);
  assert.equal((await 待绑定())[0].hasApplication, false);
  assert.equal((await a.申请(code)).state, "pending");
  assert.equal((await a.退出()).state, "closed");
  assert.deepEqual(await 待绑定(), []);
});

test("D19 同一连接可申请多个对话，拒绝不退码，新申请和旧回执彼此独立", async t => {
  const { origin, 上线, 项目, rows, 列表, 列对话, 选对话, 签发, 待绑定, 核对, 答复, 已绑定 } = await 复核站环境(t);
  上线(rows[1].header);
  await 项目.attachSession(rows[1].header.id);
  const client = await 客户连接(t, origin);
  const 发给 = async short => {
    const x = (await 列对话((await 列表()).targetsId)).find(x => x.sessionShort === short);
    const code = 检查签发(await 签发((await 选对话(x.choiceId)).data.selectionId));
    return { code, requestId: (await client.申请(code)).requestId };
  };
  const a = await 发给("aaaaaaaa"), b = await 发给("bbbbbbbb");
  const 核实 = async (short, 选择) => {
    const x = (await 待绑定()).find(x => x.sessionShort === short);
    assert.equal((await 答复((await 核对(x.reviewChoiceId)).data.reviewId, 选择)).status, 200);
  };
  await 核实("aaaaaaaa", "reject");
  await 核实("bbbbbbbb", "approve");
  assert.equal((await client.查(a.requestId)).state, "rejected");
  assert.equal((await client.申请(a.code)).state, "unavailable");
  const 新 = await 发给("aaaaaaaa");
  assert.equal((await client.查(新.requestId)).state, "pending");
  assert.equal((await client.查(b.requestId)).state, "approved");
  assert.equal((await client.查(a.requestId)).state, "rejected");
  assert.equal((await client.退出()).state, "closed");
  assert.deepEqual(await 已绑定(), []);
  assert.deepEqual(await 待绑定(), []);
});

for (const 事件 of ["直接断开", "管理交接", "注销", "过期", "重启"]) {
  test("D19 临时客户端" + 事件 + "后旧授权和旧凭据不能复用", async t => {
    const { ctx, origin, 宿主, 挂载, 撤, 入口, 打开, 签发, 选定, 待绑定, 核对, 答复, 已绑定 } = await 复核站环境(t);
    const a = await 客户连接(t, origin);
    const code = 检查签发(await 签发(await 选定()));
    const { requestId } = await a.申请(code);
    const 页 = (await 核对((await 待绑定())[0].reviewChoiceId)).data;
    assert.equal((await 答复(页.reviewId)).data.approved, true);
    assert.equal((await a.查(requestId)).state, "approved");
    if (事件 === "直接断开") a.s.destroy();
    if (事件 === "管理交接") { 挂载(); 撤(); }
    if (事件 === "注销") 宿主.注销(a.clientId);
    if (事件 === "过期") {
      const 时间 = t.mock.method(Date, "now", () => a.expiresAt);
      try { assert.equal(await a.查(requestId), null); }
      finally { 时间.mock.restore(); }
    }
    if (事件 === "重启") {
      await 宿主.关闭();
      const 新 = await 打开(ctx, undefined, { 当前管理入口: 入口.当前管理入口, connection: ctx.get("connection") });
      入口.挂载({ 管理: 新.m, 宿主: 新.宿主, 建立临时客户端: 新.建立临时客户端 });
    }
    assert.equal(await a.取(), undefined);
    const b = await 客户连接(t, origin);
    assert.ok(b && b.clientId !== a.clientId);
    assert.equal((await b.查(requestId)).state, "unavailable");
    assert.equal((await b.申请(code)).state, "unavailable");
    assert.equal(await b.发({ op: "status", requestId }, a.credential), null);
    assert.deepEqual(await 已绑定(), []);
  });
}

test("D19 签发限额跨同一执行宿主的管理交接有效，超限不妨碍已有登录", async t => {
  const { origin, 挂载, 撤, 已绑定 } = await 复核站环境(t);
  for (let i = 0; i < 12; i++) {
    const c = await 客户连接(t, origin);
    assert.equal((await c.退出()).state, "closed");
  }
  挂载();
  撤();
  assert.equal(await 客户连接(t, origin), null);
  assert.deepEqual(await 已绑定(), []);
});

test("D19 未认证请求限流与签发限额分开，只影响新连接", async t => {
  const { origin, 签发, 选定 } = await 复核站环境(t);
  const a = await 客户连接(t, origin);
  for (let i = 0; i < 59; i++) {
    assert.equal(await 客户连接(t, origin, x => x.replace("waybill-client-v1", "unknown")), null);
  }
  assert.equal(await 客户连接(t, origin), null);
  const code = 检查签发(await 签发(await 选定()));
  assert.equal((await a.申请(code)).state, "pending");
  assert.equal((await a.退出()).state, "closed");
});

test("D19 申请过期且回拨不恢复，旧回执不能跟随重新授权，缩权即时生效", async t => {
  const { origin, 签发, 选定, 待绑定, 核对, 答复, 授权项目 } = await 复核站环境(t);
  const a = await 客户连接(t, origin);
  const 初次 = await a.申请(检查签发(await 签发(await 选定())));
  const 时间 = t.mock.method(Date, "now", () => 初次.confirmBy);
  try { assert.equal((await a.查(初次.requestId)).state, "inactive"); }
  finally { 时间.mock.restore(); }
  assert.deepEqual(await 待绑定(), []);
  const 新 = await a.申请(检查签发(await 签发(await 选定())));
  const 页 = (await 核对((await 待绑定())[0].reviewChoiceId)).data;
  assert.ok((await 答复(页.reviewId)).data.approved);
  assert.equal((await a.查(初次.requestId)).state, "inactive");
  assert.equal((await a.查(新.requestId)).state, "approved");
  await 授权项目("status");
  assert.equal((await a.查(新.requestId)).state, "inactive");
  assert.equal((await a.退出()).state, "closed");
});

test("D19 通道冲突禁止发码和重发，保留旧码取消，重新挂载成功才恢复", async t => {
  const e = await 复核站环境(t);
  const 能力 = async () => (await (await fetch(e.origin + "/api/waybill/v1/overview",
    { headers: { "Sec-Fetch-Site": "same-origin" } })).json()).capabilities;
  检查签发(await e.签发(await e.选定()));
  e.撤();
  const 退出 = e.ctx.get("webServer").registerUpgrade({ path: "/api/waybill/client", auth: "anonymous",
    handler(req, socket) { socket.destroy(); } });
  const 关闭 = e.挂载();
  const caps = await 能力();
  assert.ok(caps.handshake && caps.dynamicBinding && caps.removeBinding && caps.invitationCancelOnly);
  assert.equal(caps.invitationCodes, false);
  assert.ok(!caps.rebind);
  const [原] = await e.待绑定();
  assert.equal((await e.重发(原.actionId)).status, 503);
  assert.equal((await e.取消(原.actionId)).status, 200);
  const r = await e.签发(await e.选定());
  assert.equal(r.status, 503);
  assert.equal(r.data.error.code, "client_unavailable");
  assert.deepEqual(await e.待绑定(), []);
  退出();
  assert.equal((await 能力()).invitationCodes, false);
  关闭();
  e.挂载();
  assert.ok((await 能力()).invitationCodes);
  检查签发(await e.签发(await e.选定()));
});

test("D19 客户端通道缺失时拒绝换绑且不撤旧授权，仍可单独解绑", async t => {
  const e = await 复核站环境(t);
  await e.确认申请();
  const [原] = await e.已绑定();
  e.撤();
  e.入口.挂载({ 管理: e.m, 宿主: e.宿主 });
  const op = await 换绑操作(e);
  assert.equal((await e.授权("rebind", op)).status, 503);
  const [现] = await e.已绑定();
  assert.equal(现.clientId, 原.clientId);
  assert.match(e.检查().reason, /待确认事项/);
  assert.equal((await e.解绑(现.actionId)).status, 200);
  assert.deepEqual(await e.已绑定(), []);
  assert.deepEqual(await e.待绑定(), []);
});

test("D19 路由冲突保留原处理器，默认只读面板不会挂载客户端入口", async t => {
  const { origin, ctx, 撤, 挂载, 已绑定 } = await 复核站环境(t);
  const { 应用管理入口 } = await import("../lib/panel.js");
  const { 取管理站摘要 } = await import("../lib/panel-host.js");
  撤();
  let 次数 = 0;
  const 退出 = ctx.get("webServer").registerUpgrade({ path: "/api/waybill/client", auth: "anonymous",
    handler(req, socket) { 次数++; socket.destroy(); } });
  const 关闭 = 挂载();
  assert.deepEqual(await 已绑定(), []);
  assert.equal(await 客户连接(t, origin), null);
  assert.equal(次数, 1);
  关闭();
  assert.equal(await 客户连接(t, origin), null);
  assert.equal(次数, 2);
  退出();
  应用管理入口(ctx, { mode: "panel" });
  for (let i = 0; i < 150 && !取管理站摘要(ctx).有路由; i++) await 等待(10);
  assert.ok(取管理站摘要(ctx).有路由);
  assert.equal(await 客户连接(t, origin), null);
  assert.equal(取管理站摘要(ctx).有握手路由, false, "0.8 默认入口不挂载旧握手");
  assert.equal((await fetch(origin + "/api/waybill/handshake")).status, 404, "该隔离宿主没有旧握手路由");
});

async function 任务站(t, 模式) {
  const e = await 复核站环境(t);
  if (模式) await e.授权项目(模式);
  const client = await 客户连接(t, e.origin);
  const { requestId } = await client.申请(检查签发(await e.签发(await e.选定())));
  const taskId = crypto.randomUUID();
  const 查 = { op: "task", requestId, taskId };
  const 正文 = "仅修改 sample.txt\n中文🚀" + "a".repeat(16000);
  const 派 = { ...查, op: "dispatch", body: Buffer.from(正文).toString("base64url") };
  assert.deepEqual(await client.发(派), { state: "unavailable" });
  const 页 = (await e.核对((await e.待绑定())[0].reviewChoiceId)).data;
  assert.ok((await e.答复(页.reviewId)).data.approved);
  async function 终态() {
    for (let i = 0; i < 35; i++) {
      const r = await client.发(查);
      if (!["accepted", "running"].includes(r.state)) return r;
      await 等待(60);
    }
    assert.fail("未收到终态");
  }
  return { ...e, client, 查, 派, taskId, 正文, 终态 };
}

test("D20 同连接同编号仅投一次，领取、忙时拒绝、完成、跨客户端和换分支", async t => {
  const { agent, client, origin, 查, 派, taskId, 正文, 终态, git, 宿主 } = await 任务站(t);
  const 别人 = await 客户连接(t, origin);
  const 投递 = t.mock.method(agent, "followup");
  const 开始 = Promise.withResolvers(), 结束 = Promise.withResolvers();
  agent.whenIdle = () => { 开始.resolve(); return 结束.promise; };
  const 另单 = { ...派, taskId: crypto.randomUUID() };
  try {
    assert.deepEqual(await client.发(查), { state: "unavailable" });
    assert.deepEqual(await client.发(派), { taskId, state: "accepted" });
    await 开始.promise;
    assert.ok(投递.mock.calls[0].arguments[0].content[0].text.endsWith(正文));
    assert.deepEqual(await client.发(查), { taskId, state: "running" });
    assert.deepEqual(await client.发(派), { taskId, state: "running" });
    assert.deepEqual(await client.发({ ...派, body: "YQ" }), { state: "conflict" });
    assert.deepEqual(await client.发(另单), { taskId: 另单.taskId, state: "not_sent" });
    for (const x of [查, 派]) assert.deepEqual(await 别人.发(x), { state: "unavailable" });
  } finally { 结束.resolve(); }
  assert.deepEqual(await 终态(), { taskId, state: "completed" });
  assert.deepEqual(宿主.待核查执行(), []);
  assert.deepEqual(await client.发(派), { taskId, state: "completed" });
  assert.deepEqual(await client.发(另单), { taskId: 另单.taskId, state: "not_sent" });
  git("switch", "-c", "other");
  for (const x of [查, 派, { ...派, taskId: crypto.randomUUID() }]) assert.deepEqual(await client.发(x), { state: "unavailable" });
  assert.equal(投递.mock.callCount(), 1);
});

test("D20 只查状态的授权无法投递或枚举其他任务", async t => {
  const { client, 查, 派, 控制器 } = await 任务站(t, "status");
  const 解析 = t.mock.method(控制器, "resolveAgent");
  assert.deepEqual((await client.查(派.requestId)).actions, ["status"]);
  for (const x of [查, 派]) assert.deepEqual(await client.发(x), { state: "unavailable" });
  assert.equal(解析.mock.callCount(), 0);
});

for (const 方式 of ["断线", "解绑"]) test("D20 在途" + 方式 + "立即撤权，保留占位至安全收尾", async t => {
  const { client, 查, 派, 已绑定, 解绑, agent, 检查, 宿主 } = await 任务站(t);
  const 开始 = Promise.withResolvers(), 结束 = Promise.withResolvers();
  agent.whenIdle = () => { 开始.resolve(); return 结束.promise; };
  const 投递 = t.mock.method(agent, "followup");
  try {
    assert.equal((await client.发(派)).state, "accepted");
    await 开始.promise;
    if (方式 === "解绑") {
      assert.deepEqual((await 解绑((await 已绑定())[0].actionId)).data, { ok: true, pendingCleanup: true });
      for (const x of [查, 派]) assert.deepEqual(await client.发(x), { state: "unavailable" });
    } else {
      client.s.destroy();
      for (let i = 0; i < 100 && !宿主.待收尾().length; i++) await 等待(20);
    }
    assert.deepEqual(await 已绑定(), []);
    assert.equal(宿主.待核查执行().length, 1);
    assert.match(检查().reason, /待确认事项/);
  } finally { 结束.resolve(); }
  for (let i = 0; i < 150 && 宿主.待收尾().length; i++) await 等待(20);
  assert.deepEqual(宿主.待收尾(), []);
  assert.equal(检查(), undefined);
  assert.equal(投递.mock.callCount(), 1);
});

for (const state of ["not_sent", "needs_review", "failed", "interrupted"]) test("D20 终态不混淆 " + state, async t => {
  const { client, 派, taskId, agent, 控制器, 发, 宿主, 终态 } = await 任务站(t);
  if (state === "not_sent") 控制器.resolveAgent = async () => ({ error: "不可用" });
  const 投递 = t.mock.method(agent, "followup", 消息 => {
    if (state === "needs_review") throw new Error("投递结果未知");
    发("turn/start", { turn: 3 });
    发("user/message", { id: 消息.id });
    发("turn/end", { turn: 3, reason: { kind: state === "failed" ? "failed" : "aborted" } });
  });
  assert.equal((await client.发(派)).state, "accepted");
  assert.deepEqual(await 终态(), { taskId, state });
  assert.deepEqual(await client.发(派), { taskId, state });
  assert.equal(宿主.待核查执行().length, state === "needs_review" ? 1 : 0);
  assert.equal(投递.mock.callCount(), state === "not_sent" ? 0 : 1);
});

test("D20 受理后尚未投递时撤权，原请求停止且换绑不沿用旧回执", async t => {
  const { client, 查, 派, 已绑定, 解绑, 签发, 选定, 核对, 待绑定, 答复, agent, 控制器, 宿主 } = await 任务站(t);
  const 开始 = Promise.withResolvers(), 继续 = Promise.withResolvers();
  控制器.resolveAgent = async () => { 开始.resolve(); await 继续.promise; return { agent }; };
  const 投递 = t.mock.method(agent, "followup");
  try {
    assert.equal((await client.发(派)).state, "accepted");
    await 开始.promise;
    assert.equal((await client.发(查)).state, "accepted");
    assert.ok((await 解绑((await 已绑定())[0].actionId)).data.pendingCleanup);
  } finally { 继续.resolve(); }
  for (let i = 0; i < 150 && 宿主.待收尾().length; i++) await 等待(20);
  assert.deepEqual(宿主.待收尾(), []);
  const { requestId } = await client.申请(检查签发(await 签发(await 选定())));
  const 页 = (await 核对((await 待绑定())[0].reviewChoiceId)).data;
  assert.ok((await 答复(页.reviewId)).data.approved);
  for (const x of [查, 派, { ...查, requestId }, { ...派, requestId }]) {
    assert.deepEqual(await client.发(x), { state: "unavailable" });
  }
  assert.equal(投递.mock.callCount(), 0);
});

for (const [场景, 改] of [
  ["越界字段", { branch: "main" }], ["非规范编码", { body: "YQ==" }],
  ["非法 UTF8", { body: "_w" }], ["超长正文", { body: Buffer.alloc(16385, 97).toString("base64url") }],
]) test("D20 宿主独立拒绝" + 场景, async t => {
  const { client, 派, 控制器 } = await 任务站(t);
  const 解析 = t.mock.method(控制器, "resolveAgent");
  assert.equal(await client.发({ ...派, ...改 }), null);
  assert.equal(解析.mock.callCount(), 0);
});

test("D20 任务进度生成后写回前解绑，丢弃旧答复", async t => {
  const { 建立临时客户端, 签发, 选定, 核对, 待绑定, 已绑定, 答复, 解绑 } = await 复核站环境(t);
  let credential;
  const c = 建立临时客户端(b => { credential = b.toString("base64url"); return true; });
  t.after(() => c.关闭());
  const code = 检查签发(await 签发(await 选定()));
  const { requestId } = await c.请求({ op: "apply", code, credential });
  const 页 = (await 核对((await 待绑定())[0].reviewChoiceId)).data;
  assert.ok((await 答复(页.reviewId)).data.approved);
  const 派 = { op: "dispatch", requestId, credential, taskId: crypto.randomUUID(), body: "YQ" };
  const 查 = { op: "status", requestId, credential };
  const 任务回执 = await c.请求(派), 申请回执 = await c.请求(查);
  assert.equal(c.核对答复(派, 任务回执).state, "accepted");
  assert.equal(c.核对答复(查, 申请回执).state, "approved");
  assert.ok((await 解绑((await 已绑定())[0].actionId)).data.ok);
  assert.deepEqual(c.核对答复(派, 任务回执), { state: "unavailable" });
  assert.deepEqual(c.核对答复(查, 申请回执), { state: "inactive" });
});

// D21 每条命令一次独立 Upgrade。只使用本测试临时宿主签发的身份。
async function 登记客户(t, origin) {
  const c = await 客户连接(t, origin, undefined, "waybill-open-v1");
  if (!c) return null;
  assert.deepEqual(Object.keys(c.欢迎).sort(), ["clientId", "credential", "expiresAt", "instanceId"]);
  c.s.write(JSON.stringify({ op: "ready", credential: c.欢迎.credential }) + "\n");
  assert.deepEqual(JSON.parse(await c.取()), { state: "ready" });
  assert.equal(await c.取(), undefined);
  return c.欢迎;
}

async function 分次调用(t, origin, 身份, 命令, 丢弃 = false) {
  const c = await 客户连接(t, origin, undefined, "waybill-call-v1");
  if (!c) return null;
  assert.deepEqual(Object.keys(c.欢迎), ["instanceId"]);
  const { credential, clientId } = 身份;
  c.s.write(JSON.stringify({ ...命令, clientId, credential }) + "\n");
  if (丢弃) { c.s.end(); return; }
  const raw = await c.取();
  if (!raw) return null;
  assert.ok(!raw.includes(credential));
  assert.equal(await c.取(), undefined);
  return JSON.parse(raw);
}

async function 分次环境(t, 模式) {
  const e = await 复核站环境(t);
  if (模式) await e.授权项目(模式);
  const a = await 登记客户(t, e.origin);
  const 发 = (x, 身份 = a, 丢弃) => 分次调用(t, e.origin, 身份, x, 丢弃);
  const code = 检查签发(await e.签发(await e.选定()));
  const { requestId } = await 发({ op: "apply", code });
  const 查 = { op: "status", requestId };
  assert.equal((await 发(查)).state, "pending");
  const 页 = (await e.核对((await e.待绑定())[0].reviewChoiceId)).data;
  assert.equal(页.clientId, a.clientId);
  assert.ok((await e.答复(页.reviewId)).data.approved);
  const taskId = crypto.randomUUID();
  const 派 = { op: "dispatch", requestId, taskId, body: Buffer.from("仅修改 sample.txt").toString("base64url") };
  return { ...e, 身份: a, 发令: 发, 查, 派, 查单: { op: "task", taskId, requestId } };
}

test("D21 登记后离线保留授权，拒绝错配凭据、其他客户端和临时协议，不影响本人", async t => {
  const { origin, 身份, 发令, 查, 派, 已绑定, 解绑, agent, 授权 } = await 分次环境(t);
  const 次数 = t.mock.method(agent, "followup");
  const b = await 登记客户(t, origin), 临时 = await 客户连接(t, origin);
  assert.equal((await 已绑定())[0].clientId, 身份.clientId);
  const [离线] = (await 授权("overview")).data.bound;
  assert.equal(离线.clientId, 身份.clientId);
  assert.equal(离线.callCount, 0);
  assert.equal(离线.online, undefined);
  for (const 错配 of [临时, { ...身份, credential: b.credential }, { ...b, credential: 身份.credential }]) {
    assert.equal(await 发令(派, 错配), null);
  }
  assert.deepEqual(await 发令(查, b), { state: "unavailable" });
  assert.deepEqual(await 发令(派, b), { state: "unavailable" });
  assert.equal(await 临时.发(查, 身份.credential), null);
  const r = await 发令(查);
  assert.equal(r.state, "approved");
  assert.ok(r.expiresAt <= 身份.expiresAt);
  assert.ok((await 解绑((await 已绑定())[0].actionId)).data.ok);
  assert.deepEqual(await 发令(查), { state: "inactive" });
  assert.deepEqual(await 发令(派), { state: "unavailable" });
  assert.equal(次数.mock.callCount(), 0);
});

test("D21 跨连接派单丢回执、并发重发、查询和终态去重，注销后不再可用", async t => {
  const { 身份, 发令, 查, 派, 查单, agent, 已绑定, 宿主 } = await 分次环境(t);
  const 次数 = t.mock.method(agent, "followup");
  const 开始 = Promise.withResolvers(), 结束 = Promise.withResolvers();
  agent.whenIdle = () => { 开始.resolve(); return 结束.promise; };
  try {
    await 发令(派, 身份, true);
    await 开始.promise;
    const r = await Promise.all([发令(派), 发令(派), 发令(查单)]);
    for (const x of r) assert.deepEqual(x, { state: "running", taskId: 派.taskId });
    assert.deepEqual(await 发令({ ...派, body: "YQ" }), { state: "conflict" });
    assert.equal((await 已绑定()).length, 1);
  } finally { 结束.resolve(); }
  for (let i = 0; i < 150 && 宿主.待核查执行().length; i++) await 等待(20);
  assert.deepEqual(await 发令(派), { state: "completed", taskId: 派.taskId });
  assert.equal((await 已绑定())[0].callCount, 1);
  assert.deepEqual(await 发令({ op: "logout" }), { state: "closed" });
  assert.equal(await 发令(查), null);
  assert.equal(await 发令(派), null);
  assert.deepEqual(await 已绑定(), []);
  assert.equal(次数.mock.callCount(), 1);
});

for (const 事件 of ["过期", "交接", "重启"]) test("D21 离线时" + 事件 + "，原凭据、申请和授权失效", async t => {
  const { ctx, origin, 宿主, 入口, 挂载, 撤, 打开, 身份, 发令, 查, 派, 已绑定 } = await 分次环境(t);
  if (事件 === "过期") {
    const 时间 = t.mock.method(Date, "now", () => 身份.expiresAt);
    try { assert.equal(await 发令(查), null); }
    finally { 时间.mock.restore(); }
  } else if (事件 === "交接") {
    挂载();
    撤();
  } else {
    await 宿主.关闭();
    const 新 = await 打开(ctx, undefined, { 当前管理入口: 入口.当前管理入口, connection: ctx.get("connection") });
    入口.挂载({ 管理: 新.m, 宿主: 新.宿主, 建立临时客户端: 新.建立临时客户端 });
  }
  const b = await 登记客户(t, origin);
  if (事件 !== "过期") assert.notEqual(b.instanceId, 身份.instanceId);
  assert.equal(await 发令(查), null);
  assert.equal(await 发令(派), null);
  assert.deepEqual(await 发令(查, b), { state: "unavailable" });
  assert.deepEqual(await 已绑定(), []);
});

test("D21 登记需确认，限制离线身份数量，注销归还名额", async t => {
  const { origin } = await 复核站环境(t);
  const 未确认 = await 客户连接(t, origin, undefined, "waybill-open-v1");
  未确认.s.end();
  assert.equal(await 未确认.取(), undefined);
  const 注销 = 身份 => 分次调用(t, origin, 身份, { op: "logout" });
  assert.equal(await 注销(未确认.欢迎), null);
  const 首位 = await 登记客户(t, origin);
  for (let i = 1; i < 8; i++) assert.ok(await 登记客户(t, origin));
  assert.equal(await 登记客户(t, origin), null);
  assert.equal((await 注销(首位)).state, "closed");
  assert.ok(await 登记客户(t, origin));
});

// D22 仅在关闭宿主后直接核对测试库。统计不得依赖试用日志、任务回复或代理调用次数。
function 读领取库(根) {
  const db = new DatabaseSync(join(根, "db", "reservations.sqlite"), { readOnly: true });
  try {
    const 快照 = JSON.parse(db.prepare("SELECT entries FROM reservations").get().entries);
    return { 行: db.prepare("SELECT * FROM claims").all(), 待补: 快照.claims ?? [] };
  } finally { db.close(); }
}

function 模拟计数故障(t) {
  let 模式, 次数 = 0;
  const 原 = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    const stmt = 原.call(this, sql);
    if (sql.startsWith("INSERT INTO claims")) return { run(...args) {
      次数++;
      if (模式 === "丢回执") stmt.run(...args);
      if (模式 === "连续失败" || 模式 === "丢回执") throw new Error("模拟计数故障");
      return stmt.run(...args);
    } };
    if (sql.startsWith("SELECT execution, checksum FROM claims")) return { all(...args) {
      if (模式 === "读失败") throw new Error("模拟统计不可读");
      const rows = stmt.all(...args);
      if (模式 === "缺行") return [];
      if (模式 === "损坏" && rows.length) rows[0].checksum = "bad";
      return rows;
    } };
    return stmt;
  });
  return { 切换: x => 模式 = x, 写次数: () => 次数 };
}

test("D22 新绑定为零，领取前拒绝不计，领取后失败和下一单各计一次，换绑清零", async t => {
  const 故障 = 模拟计数故障(t);
  const { 确认申请, 已绑定, 解绑, 派工, 读取, agent, 控制器, 完成, 发, 宿主, 根 } = await 复核站环境(t);
  const ref = await 确认申请();
  const 次数 = async () => (await 已绑定())[0].callCount;
  assert.equal(await 次数(), 0);
  const 拒绝 = t.mock.method(控制器, "resolveAgent", async () => ({ error: "不可投递" }));
  assert.equal((await 派工(ref, "不应投递")).ok, false);
  拒绝.mock.restore();
  assert.equal(await 次数(), 0);
  const 收到 = Promise.withResolvers(), 放行 = Promise.withResolvers();
  agent.followup = async 消息 => {
    收到.resolve();
    await 放行.promise;
    发("turn/start", { turn: 3 });
    发("user/message", { id: 消息.id });
    发("turn/end", { turn: 3, reason: { kind: "failed" } });
  };
  const 第一单 = 派工(ref, "领取后失败");
  try {
    await 收到.promise;
    assert.equal(await 次数(), 0);
  } finally { 放行.resolve(); }
  assert.ok((await 第一单).ok);
  assert.equal(await 次数(), 1);
  assert.ok((await 读取(ref)).ok);
  assert.equal(await 次数(), 1);
  agent.followup = 消息 => 完成(消息, 4);
  assert.ok((await 派工(ref, "第二单")).ok);
  assert.equal(await 次数(), 2);
  for (const 情形 of ["读失败", "缺行", "损坏"]) {
    故障.切换(情形);
    const [行] = await 已绑定();
    assert.equal(行.callCount, null);
    assert.equal(行.callCountReason, "unverified");
  }
  故障.切换();
  const [旧] = await 已绑定();
  assert.equal(旧.callCount, 2);
  assert.ok((await 解绑(旧.actionId)).data.ok);
  await 确认申请();
  assert.equal(await 次数(), 0);
  await 宿主.关闭();
  const { 行 } = 读领取库(根);
  assert.equal(new Set(行.map(x => x.execution)).size, 2);
  assert.equal(行.length, 2);
  for (const x of 行) {
    assert.deepEqual(Object.keys(x).sort(), ["binding", "checksum", "execution", "revision"]);
    assert.equal(x.binding, ref.bindingId);
    assert.equal(x.revision, ref.revision);
  }
});

for (const 情形 of ["连续失败", "丢回执"]) test("D22 计数" + 情形 + "不影响执行或解绑，重启去重补记", async t => {
  const 故障 = 模拟计数故障(t);
  const { 确认申请, 已绑定, 解绑, 派工, agent, 宿主, 根, 打开 } = await 复核站环境(t);
  const ref = await 确认申请();
  const 投递 = t.mock.method(agent, "followup");
  故障.切换(情形);
  const r = await 派工(ref, "测试计数故障");
  assert.ok(r.ok);
  const [行] = await 已绑定();
  assert.equal(行.callCount, 情形 === "丢回执" ? 1 : null);
  assert.ok(故障.写次数() >= 2);
  assert.deepEqual(宿主.待核查执行(), []);
  assert.deepEqual((await 解绑(行.actionId)).data, { ok: true, pendingCleanup: false });
  await 宿主.关闭();
  const 快照 = 读领取库(根);
  assert.deepEqual(快照.待补, [[ref.bindingId, ref.revision, r.value.executionId]]);
  assert.equal(快照.行.length, 情形 === "丢回执" ? 1 : 0);
  故障.切换();
  for (let i = 0; i < 2; i++) {
    const 新 = await 打开();
    assert.deepEqual(新.宿主.待收尾(), []);
    await 新.宿主.关闭();
    const { 行 } = 读领取库(根);
    assert.equal(行.length, 1);
    assert.equal(行[0].execution, r.value.executionId);
  }
  assert.equal(投递.mock.callCount(), 1);
});

test("D22 在途撤权不丢失原授权的迟到领取记录，换绑后隔离", async t => {
  const { 确认申请, 已绑定, 解绑, 派工, agent, 完成, 宿主, 根 } = await 复核站环境(t);
  const ref = await 确认申请();
  const 开始 = Promise.withResolvers(), 继续 = Promise.withResolvers();
  agent.followup = async 消息 => { 开始.resolve(); await 继续.promise; 完成(消息); };
  const 请求 = 派工(ref, "收尾期间领取");
  try {
    await 开始.promise;
    const [行] = await 已绑定();
    assert.equal(行.callCount, 0);
    assert.ok((await 解绑(行.actionId)).data.pendingCleanup);
    assert.deepEqual(await 请求, { ok: false });
    assert.deepEqual(await 已绑定(), []);
  } finally { 继续.resolve(); }
  for (let i = 0; i < 150 && 宿主.待收尾().length; i++) await 等待(20);
  assert.deepEqual(宿主.待收尾(), []);
  await 确认申请();
  assert.equal((await 已绑定())[0].callCount, 0);
  await 宿主.关闭();
  const { 行 } = 读领取库(根);
  assert.equal(行.length, 1);
  assert.equal(行[0].binding, ref.bindingId);
});

test("D22 领取状态落盘失败显示未知，后续投递回执不能成为领取依据", async t => {
  const { renameSync, rmdirSync } = await import("node:fs");
  const { 确认申请, 已绑定, 派工, agent, 发, 记录, 根, 宿主, 打开 } = await 复核站环境(t);
  const ref = await 确认申请();
  let 模拟 = false;
  agent.followup = 消息 => {
    发("turn/start", { turn: 3 });
    const 状态 = 记录().文件("状态.json");
    renameSync(状态, 状态 + ".old");
    mkdirSync(状态);
    try { 发("user/message", { id: 消息.id }); 模拟 = true; }
    finally {
      rmdirSync(状态);
      renameSync(状态 + ".old", 状态);
    }
    发("turn/end", { turn: 3, reason: { kind: "failed" } });
  };
  assert.equal((await 派工(ref, "模拟状态写入失败")).ok, false);
  assert.ok(模拟);
  const [行] = await 已绑定();
  assert.equal(行.callCount, null);
  assert.equal(行.callCountReason, "unverified");
  assert.equal(记录().读("状态.json").领取时间, null);
  await 宿主.关闭();
  const 新 = await 打开();
  assert.equal(新.宿主.待核查执行().length, 1);
  await 新.宿主.关闭();
  assert.deepEqual(读领取库(根), { 行: [], 待补: [] });
});

for (const 错配 of [false, true]) test("D22 在领取写盘和计数之间停机，重启核对原执行" + (错配 ? "拒绝错配" : "补记一次"), async t => {
  const 故障 = 模拟计数故障(t);
  const { 确认申请, 已绑定, 派工, agent, 发, 记录, 根, 宿主, 打开 } = await 复核站环境(t);
  const ref = await 确认申请();
  const 开始 = Promise.withResolvers(), 继续 = Promise.withResolvers();
  const 投递 = t.mock.method(agent, "followup", 消息 => {
    发("turn/start", { turn: 3 });
    发("user/message", { id: 消息.id });
    开始.resolve();
    return 继续.promise;
  });
  故障.切换("连续失败");
  const 请求 = 派工(ref, "模拟中断");
  await 开始.promise;
  const { 文件, 读, id } = 记录();
  try {
    assert.ok(读("状态.json").领取时间);
    assert.equal((await 已绑定())[0].callCount, null);
    await 宿主.关闭();
    assert.deepEqual(await 请求, { ok: false });
  } finally { 继续.resolve(); }
  assert.deepEqual(读领取库(根), { 行: [], 待补: [] });
  if (错配) writeFileSync(文件("恢复.json"), JSON.stringify({ ...读("恢复.json"), revision: ref.revision + 1 }));
  故障.切换();
  for (let i = 0; i < 2; i++) {
    const 新 = await 打开();
    assert.equal(新.宿主.待核查执行().length, 1);
    await 新.宿主.关闭();
    assert.deepEqual(读领取库(根).行.map(x => x.execution), 错配 ? [] : [id]);
  }
  assert.equal(投递.mock.callCount(), 1);
});

test("D5.1 待核对申请获得稳定 applicationView，跨登录与入口交接不沿用且不能用于审批", async t => {
  const e = await 复核站环境(t);
  const { 项, code } = await e.提交();
  const 视图 = 项.applicationView;
  assert.match(视图, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(视图, 项.reviewChoiceId);
  const 内部 = e.m.待绑定(e.owner).find(x => x.sessionId === e.a);
  assert.ok(内部?.inviteId && 内部?.applicationId);
  assert.notEqual(视图, 内部.inviteId);
  assert.notEqual(视图, 内部.applicationId);

  const 总表 = async () => {
    const r = await e.授权("overview");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get("cache-control"), "no-store");
    return r.data;
  };
  const 待绑定 = async () => {
    const 行们 = await e.待绑定();
    assert.equal(行们.length, 1);
    return 行们[0];
  };

  // 两个列表交替刷新，反复读取保持同一展示编号
  for (let i = 0; i < 4; i++) {
    let 总行, 列行;
    if (i % 2 === 0) {
      总行 = (await 总表()).pending[0];
      列行 = await 待绑定();
    } else {
      列行 = await 待绑定();
      总行 = (await 总表()).pending[0];
    }
    assert.equal(总行.applicationView, 视图);
    assert.equal(列行.applicationView, 视图);
    assert.equal(总行.hasApplication, true);
    assert.equal(列行.hasApplication, true);
    assert.equal(总行.inviteView, undefined);
    assert.equal(总行.actionId, undefined);
    assert.equal(总行.reviewChoiceId, undefined);
    assert.equal(列行.inviteView, undefined);
    assert.equal(列行.actionId, undefined);
    assert.ok(列行.reviewChoiceId && 列行.reviewChoiceId !== 视图);
  }

  // 公开列表不泄露内部申请号、邀请号、完整会话 ID 或原码
  const 总文本 = JSON.stringify(await 总表());
  const 列文本 = JSON.stringify(await e.待绑定());
  for (const 秘密 of [e.a, 内部.inviteId, 内部.applicationId, code, code.split(".")[0]]) {
    assert.ok(!总文本.includes(秘密), "总览不得泄露：" + 秘密);
    assert.ok(!列文本.includes(秘密), "待绑定列表不得泄露：" + 秘密);
  }

  // 展示编号不能代替任何操作或审批编号
  for (const [path, body, prefix] of [
    ["review", { reviewChoiceId: 视图 }, "invitations"],
    ["decide", { reviewId: 视图, decision: "approve" }, "invitations"],
    ["cancel", { actionId: 视图 }, "invitations"],
    ["reissue", { actionId: 视图 }, "invitations"],
    ["issue", { selectionId: 视图 }, "invitations"],
    ["revoke", { actionId: 视图 }, "grants"],
  ]) {
    const r = await e.请求(path, body, {}, e.origin + "/api/waybill/v1/" + prefix + "/");
    assert.equal(r.status, 409, path + " 不得接受 applicationView");
  }
  assert.ok((await 待绑定()).hasApplication, "拒绝展示编号操作后申请仍保持待核对");

  // 跨登录使用不同编号；切回原登录保持原编号
  const 第二 = e.登入();
  e.切换(第二);
  const 二总 = await 总表(), 二列 = await 待绑定();
  const 视图2 = 二总.pending[0].applicationView;
  assert.match(视图2, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(视图2, 视图);
  assert.equal(二列.applicationView, 视图2);
  e.切换(e.owner);
  assert.equal((await 总表()).pending[0].applicationView, 视图);
  assert.equal((await 待绑定()).applicationView, 视图);

  // 管理入口交接后换新编号，两表一致
  e.挂载();
  e.撤();
  const 交总 = await 总表(), 交列 = await 待绑定();
  const 视图3 = 交总.pending[0].applicationView;
  assert.match(视图3, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(视图3, 视图);
  assert.notEqual(视图3, 视图2);
  assert.equal(交列.applicationView, 视图3);
  assert.equal((await e.请求("review", { reviewChoiceId: 视图3 }, {}, e.origin + "/api/waybill/v1/invitations/")).status, 409);
});

test("D5.1 同目标同期限重新申请换号，失效清理且刷新列表不破坏已打开决定", async t => {
  const e = await 复核站环境(t);
  const 固定时 = Date.now() + 1000;
  const 时间 = t.mock.method(Date, "now", () => 固定时);
  try {
    const 总表 = async () => {
      const r = await e.授权("overview");
      assert.equal(r.status, 200, r.text);
      return r.data;
    };
    const 首 = await e.提交();
    const 首视图 = 首.项.applicationView;
    const 首期限 = 首.项.deadline;
    const 列首 = await e.待绑定();
    assert.equal(列首[0].applicationView, 首视图);
    const 页1 = (await e.核对(列首[0].reviewChoiceId)).data;
    assert.ok(页1.reviewId);

    // 已打开决定期间交替刷新两个列表：展示编号不变，旧打开编号仍在
    for (let i = 0; i < 3; i++) {
      assert.equal((await 总表()).pending[0].applicationView, 首视图);
      const 列 = await e.待绑定();
      assert.equal(列[0].applicationView, 首视图);
      assert.notEqual(列[0].reviewChoiceId, 列首[0].reviewChoiceId);
    }
    assert.equal((await e.核对(列首[0].reviewChoiceId)).status, 409, "刷新列表后旧打开编号失效");
    assert.deepEqual((await e.答复(页1.reviewId, "reject")).data, { ok: true, approved: false }, "刷新列表不得破坏已打开的有效决定");

    // 拒绝后清理：两个列表均不再保留已失效申请
    assert.deepEqual(await e.待绑定(), []);
    assert.deepEqual((await 总表()).pending, []);

    // 同一目标、同一期限重新申请：内部版本更换，展示编号必须更换
    const 次 = await e.提交();
    assert.equal(次.项.deadline, 首期限, "测试前提：重新申请的期限相同");
    assert.notEqual(次.项.applicationView, 首视图);
    assert.equal((await 总表()).pending[0].applicationView, 次.项.applicationView);
    const 列次 = await e.待绑定();
    assert.equal(列次[0].applicationView, 次.项.applicationView);

    // 重新打开同一申请使旧 reviewId 失效；普通列表刷新不破坏最新决定
    const 页2 = (await e.核对(列次[0].reviewChoiceId)).data;
    const 页3 = (await e.核对((await e.待绑定())[0].reviewChoiceId)).data;
    assert.equal((await e.答复(页2.reviewId)).status, 409, "重新打开同一申请后旧决定失效");
    await 总表();
    await e.待绑定();
    assert.deepEqual((await e.答复(页3.reviewId)).data, { ok: true, approved: true });
    assert.equal((await e.答复(页3.reviewId)).status, 409);
    assert.deepEqual((await 总表()).pending, []);
    assert.deepEqual(await e.待绑定(), []);
  } finally {
    时间.mock.restore();
  }
});

const 摘要哈希 = (nonce, sessionId) =>
  createHash("sha256").update(JSON.stringify([nonce, sessionId]), "utf8").digest("hex");

test("D6.1 隔离摘要仅报告当前有效动态授权，最小化且不轮换既有操作编号", async t => {
  const e = await 复核站环境(t);
  const { 上线, 项目, rows, ctx } = e;
  上线(rows[1].header);
  await 项目.attachSession(e.b);
  t.mock.method(Object.getPrototypeOf(ctx.get("sessionProjections")), "getProjections", () => ({ values: { title: "同名" } }));
  const 指标 = (body = {}, options = {}) =>
    e.请求("indicators", body, options, e.origin + "/api/waybill/v1/grants/");

  const 初 = await 指标();
  assert.equal(初.status, 200, 初.text);
  assert.equal(初.headers.get("cache-control"), "no-store");
  assert.deepEqual(Object.keys(初.data).sort(), ["items", "nonce", "ok"]);
  assert.equal(初.data.ok, true);
  assert.match(初.data.nonce, /^[0-9a-f]{32}$/);
  assert.deepEqual(初.data.items, []);

  // 待核对申请不算已接入；读取摘要不影响已取得的复核编号
  const 首 = await e.提交("aaaaaaaa");
  assert.deepEqual((await 指标()).data.items, []);
  const 首页 = await e.核对(首.项.reviewChoiceId);
  assert.equal(首页.status, 200, 首页.text);
  assert.deepEqual((await 指标()).data.items, []);
  assert.deepEqual((await e.答复(首页.data.reviewId, "reject")).data, { ok: true, approved: false });
  assert.deepEqual((await 指标()).data.items, []);

  // 未兑换邀请、待核对申请均不算；发码/兑换不因读取摘要受影响
  const 行b = (await e.列对话((await e.列表()).targetsId)).find(x => x.sessionShort === "bbbbbbbb");
  assert.ok(行b);
  const 选b = await e.选对话(行b.choiceId);
  assert.equal(选b.status, 200, 选b.text);
  const 码b = 检查签发(await e.签发(选b.data.selectionId));
  assert.deepEqual((await 指标()).data.items, []);
  assert.ok(e.申请(码b));
  assert.deepEqual((await 指标()).data.items, []);

  // 批准 a；b 待核对期间只返回 a
  const 再次a = await e.提交("aaaaaaaa");
  const 页a = await e.核对(再次a.项.reviewChoiceId);
  assert.equal(页a.status, 200, 页a.text);
  assert.deepEqual((await 指标()).data.items, []);
  assert.deepEqual((await e.答复(页a.data.reviewId)).data, { ok: true, approved: true });
  const 仅a = await 指标();
  assert.equal(仅a.status, 200, 仅a.text);
  assert.equal(仅a.data.items.length, 1);
  assert.equal(仅a.data.items[0].key, 摘要哈希(仅a.data.nonce, e.a));
  assert.equal(仅a.data.items[0].expiresAt, e.m.有效绑定(e.owner).find(x => x.sessionId === e.a).expiresAt);

  // 待绑定列表的复核编号在读取摘要后仍能核对和批准
  const 待b = (await e.待绑定()).find(x => x.sessionShort === "bbbbbbbb");
  assert.ok(待b && 待b.hasApplication && 待b.reviewChoiceId);
  const 中途 = await 指标();
  assert.equal(中途.status, 200, 中途.text);
  assert.deepEqual(中途.data.items.map(x => x.key), [摘要哈希(中途.data.nonce, e.a)]);
  const 页b = await e.核对(待b.reviewChoiceId);
  assert.equal(页b.status, 200, 页b.text);
  await 指标();
  assert.deepEqual((await e.答复(页b.data.reviewId)).data, { ok: true, approved: true });

  // 两个同名对话各自匹配完整会话 ID；响应字段最小化
  const 二 = await 指标();
  assert.equal(二.status, 200, 二.text);
  assert.deepEqual(Object.keys(二.data).sort(), ["items", "nonce", "ok"]);
  assert.equal(二.data.items.length, 2);
  assert.match(二.data.nonce, /^[0-9a-f]{32}$/);
  const 预期键 = [摘要哈希(二.data.nonce, e.a), 摘要哈希(二.data.nonce, e.b)].sort();
  assert.deepEqual(二.data.items.map(x => x.key).sort(), 预期键);
  assert.notEqual(预期键[0], 预期键[1]);
  const 期限表 = new Map(e.m.有效绑定(e.owner).map(x => [x.sessionId, x.expiresAt]));
  for (const 项 of 二.data.items) {
    assert.deepEqual(Object.keys(项).sort(), ["expiresAt", "key"]);
    assert.match(项.key, /^[0-9a-f]{64}$/);
    const 对应 = 项.key === 摘要哈希(二.data.nonce, e.a) ? e.a : e.b;
    assert.equal(项.expiresAt, 期限表.get(对应));
  }
  const 禁止泄露 = [e.a, e.b, "同名对话", e.worktree, e.cwd, "外部客户端",
    ...e.m.有效绑定(e.owner).flatMap(x => [x.bindingId, x.约束.clientId])];
  for (const 秘密 of 禁止泄露) assert.ok(!二.text.includes(秘密), "摘要不得泄露：" + 秘密);
  for (const 字段 of ["sessionId", "bindingId", "revision", "actionId", "clientName", "worktree"]) {
    assert.ok(!二.text.includes(字段), "摘要不得包含字段：" + 字段);
  }

  // 每次响应独立 nonce，匹配值随之变化
  const 三 = await 指标();
  assert.equal(三.status, 200, 三.text);
  assert.notEqual(三.data.nonce, 二.data.nonce);
  assert.deepEqual(三.data.items.map(x => x.key).sort(), [摘要哈希(三.data.nonce, e.a), 摘要哈希(三.data.nonce, e.b)].sort());
  assert.deepEqual(三.data.items.map(x => x.expiresAt).sort(), 二.data.items.map(x => x.expiresAt).sort());

  // 登录变化不沿用旧响应 nonce，仍只给当前有效授权
  const 第二 = e.登入();
  e.切换(第二);
  const 换登 = await 指标();
  assert.equal(换登.status, 200, 换登.text);
  assert.notEqual(换登.data.nonce, 三.data.nonce);
  assert.deepEqual(换登.data.items.map(x => x.key).sort(), [摘要哈希(换登.data.nonce, e.a), 摘要哈希(换登.data.nonce, e.b)].sort());
  e.切换(e.owner);

  // 读取摘要前取得的解绑操作仍可撤销原授权
  const 已 = await e.已绑定();
  const 甲 = 已.find(x => x.sessionShort === "aaaaaaaa"), 乙 = 已.find(x => x.sessionShort === "bbbbbbbb");
  assert.ok(甲 && 乙 && 甲.actionId && 乙.actionId);
  await 指标();
  assert.equal((await e.解绑(甲.actionId)).status, 200, "读取摘要不得轮换解绑操作编号");
  const 单乙 = await 指标();
  assert.equal(单乙.status, 200, 单乙.text);
  assert.deepEqual(单乙.data.items.map(x => x.key), [摘要哈希(单乙.data.nonce, e.b)]);
  assert.equal((await e.解绑(甲.actionId)).status, 409);

  // 过期授权自动退出摘要
  const 范围乙 = e.m.有效绑定(e.owner).find(x => x.sessionId === e.b);
  assert.ok(范围乙);
  const 时间 = t.mock.method(Date, "now", () => 范围乙.expiresAt);
  try {
    const 过期 = await 指标();
    assert.equal(过期.status, 200, 过期.text);
    assert.deepEqual(过期.data.items, []);
  } finally { 时间.mock.restore(); }
  assert.deepEqual((await 指标()).data.items, []);
});

test("D6.1 摘要严格校验请求并复核登录、入口与授权集合，不可用时不冒充空列表", async t => {
  {
    const e = await 复核站环境(t);
    const 指标 = (body = {}, options = {}) =>
      e.请求("indicators", body, options, e.origin + "/api/waybill/v1/grants/");
    assert.equal((await 指标({ sessionId: e.a })).status, 400);
    assert.equal((await 指标({ extra: true })).status, 400);
    assert.equal((await 指标([], {})).status, 400);
    const 取 = await 指标({}, { method: "GET", body: undefined });
    assert.equal(取.status, 405);
    assert.equal(取.headers.get("allow"), "POST");
    assert.equal((await 指标({}, { headers: { ...e.headers, Origin: "null" } })).status, 403);
    e.切换(undefined);
    assert.equal((await 指标()).status, 401);
    e.切换(e.连接());
    assert.equal((await 指标()).status, 403);
    e.切换(e.owner);
    assert.equal((await 指标()).status, 200);
  }
  for (const [名, 替] of [["缺少有效绑定查询", undefined], ["有效绑定不可用", () => null],
    ["有效绑定异常", () => { throw new Error("boom"); }]]) {
    const e = await 复核站环境(t);
    e.挂载({ ...e.m, 有效绑定: 替 });
    e.撤();
    const r = await e.请求("indicators", {}, {}, e.origin + "/api/waybill/v1/grants/");
    assert.equal(r.status, 409, 名 + " " + r.text);
    assert.deepEqual(r.data, { ok: false, reason: "unavailable" });
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.data.items, undefined);
  }
  {
    const e = await 复核站环境(t);
    let 次 = 0;
    const 假 = { sessionId: e.a, expiresAt: Date.now() + 600000 };
    e.挂载({ ...e.m, 有效绑定: () => (++次 === 1 ? [假] : []) });
    e.撤();
    const r = await e.请求("indicators", {}, {}, e.origin + "/api/waybill/v1/grants/");
    assert.equal(r.status, 409, r.text);
    assert.deepEqual(r.data, { ok: false, reason: "unavailable" });
    assert.equal(次, 2);
  }
  for (const 场景 of ["登录释放", "管理站交接"]) {
    const e = await 复核站环境(t);
    const 开始 = Promise.withResolvers(), 放行 = Promise.withResolvers();
    const 假行 = [{ sessionId: e.a, expiresAt: Date.now() + 600000 }];
    const 退 = e.挂载({ ...e.m, async 有效绑定() { 开始.resolve(); await 放行.promise; return 假行; } });
    e.撤();
    const 等 = e.请求("indicators", {}, {}, e.origin + "/api/waybill/v1/grants/");
    await Promise.race([开始.promise, 等.then(() => assert.fail("未进入授权查询"))]);
    if (场景 === "登录释放") {
      await e.owner.dispose();
      e.切换(e.登入());
    } else {
      e.挂载();
      退();
    }
    放行.resolve();
    const r = await 等;
    assert.equal(r.status, 403, 场景 + " " + r.text);
    assert.equal(r.data.items, undefined);
    assert.equal(r.data.nonce, undefined);
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
});

test("D6.1 摘要仅在显式装配管理入口开放，默认只读入口不增加读取权限", async t => {
  const e = await 复核站环境(t);
  const { 应用管理入口 } = await import("../lib/panel.js");
  const { 取管理站摘要 } = await import("../lib/panel-host.js");
  e.撤();
  应用管理入口(e.ctx, { mode: "panel" });
  for (let i = 0; i < 150 && !取管理站摘要(e.ctx).有路由; i++) await 等待(10);
  assert.ok(取管理站摘要(e.ctx).有路由);
  const r = await fetch(e.origin + "/api/waybill/v1/grants/indicators", {
    method: "POST", headers: { ...e.headers, "Content-Length": "2" }, body: "{}", signal: AbortSignal.timeout(8000),
  });
  const 文本 = await r.text();
  assert.equal(r.status, 405, 文本);
  assert.ok(!文本.includes("items") && !文本.includes("nonce"));
  const g = await fetch(e.origin + "/api/waybill/v1/grants/indicators", { headers: e.headers, signal: AbortSignal.timeout(8000) });
  assert.notEqual(g.status, 200);
});

const 时限事件循环 = () => new Promise(resolve => setImmediate(resolve));

async function 时限环境(t, 额外 = {}, 选项 = {}) {
  const e = await 执行环境(t, true, false, 额外);
  e.agent.status = "running";
  const 代理登记 = { 当前: e.agent, 抛错: false };
  if (选项.代理服务 !== false) {
    e.ctx.provide("agents", {
      get(id) {
        if (代理登记.抛错) throw new Error("agents 查询失败");
        return id === e.a ? 代理登记.当前 : undefined;
      },
    });
  }
  const 规则 = { ...e.规则, actions: ["dispatch", "status"], expiresAt: Date.now() + 24 * 3600 * 1000 };
  assert.equal(e.配置(规则), true);
  const ref = await e.批准();
  return { ...e, 规则, ref, 代理登记 };
}

async function 低层时限环境(t, 额外 = {}, 选项 = {}) {
  const e = await 执行环境(t, false, false, 额外);
  e.agent.status = "running";
  const 代理登记 = { 当前: e.agent, 抛错: false };
  if (选项.代理服务 !== false) {
    e.ctx.provide("agents", {
      get(id) {
        if (代理登记.抛错) throw new Error("agents 查询失败");
        return id === e.a ? 代理登记.当前 : undefined;
      },
    });
  }
  const 规则 = { ...e.规则, actions: ["dispatch", "status"], expiresAt: Date.now() + 24 * 3600 * 1000 };
  assert.equal(e.配置(规则), true);
  const ref = await e.批准();
  return { ...e, 规则, ref, 代理登记 };
}

async function 开始挂起执行(e) {
  let 已收消息, 投递次数 = 0;
  const 已取 = Promise.withResolvers();
  e.agent.followup = 消息 => {
    投递次数 += 1;
    已收消息 = 消息;
    e.发("turn/start", { turn: 3 });
    e.发("user/message", { id: 消息.id });
    已取.resolve();
  };
  let 已结束 = false;
  const 结果 = e.派工(e.ref, "仅修改 sample.txt");
  const 观察 = 结果.then(r => { 已结束 = true; return r; });
  await 已取.promise;
  await 时限事件循环();
  return { 已收消息, 结果: 观察, 已结束: () => 已结束, 投递次数: () => 投递次数 };
}

async function 完成挂起执行(e, 已收消息) {
  writeFileSync(join(e.worktree, "sample.txt"), "中文交付\n");
  e.发("assistant/message", { turn: 3, message: { content: [{ type: "text", text: "完成" }] } });
  e.发("turn/end", { turn: 3, reason: { kind: "completed" } });
}

async function 取结果(结果P, 标签 = "到期处理未结束本地等待") {
  let 已结束 = false, 结果;
  const 观察 = 结果P.then(r => { 已结束 = true; 结果 = r; return r; });
  for (let i = 0; i < 60000 && !已结束; i++) await 时限事件循环();
  assert.equal(已结束, true, 标签);
  return 观察;
}

async function 断言超时成功(e, 记, 结果, 名 = "") {
  assert.deepEqual(结果, { ok: true, value: { executionId: 记.id } }, 名 + "应完成超时终态并经宿主核验");
  for (let i = 0; i < 500 && e.宿主.待核查执行().length; i++) await 时限事件循环();
  assert.deepEqual(e.宿主.待核查执行(), [], 名 + "应自动核验释放占位");
  const 状态 = 记.读("状态.json");
  assert.equal(状态.状态, "超时", 名 + "终态");
  assert.equal(状态.阶段, "已结束", 名 + "阶段");
  assert.equal(状态.拟定终态, "超时", 名 + "拟定终态");
  assert.equal(状态.收敛状态, "已收敛", 名 + "收敛");
  assert.equal(状态.工作区可接单, true, 名 + "可接单");
  assert.equal(状态.需要人工核查, false, 名 + "不应待核查");
  assert.equal(状态.阻塞原因, "", 名 + "阻塞原因");
  assert.equal(状态.采集进度, "已采集", 名 + "采集进度");
  assert.equal(状态.采集代次, 1, 名 + "采集代次");
  assert.ok(状态.结束时间, 名 + "结束时间");
  const 管理 = join(记.路径, "admin");
  assert.equal(existsSync(join(管理, "stop-basis.json")), true, 名 + "停止依据");
  assert.equal(existsSync(join(管理, "stop.json")), true, 名 + "停止记录");
  const 停止 = JSON.parse(readFileSync(join(管理, "stop.json"), "utf8"));
  const 依据 = JSON.parse(readFileSync(join(管理, "stop-basis.json"), "utf8"));
  assert.equal(停止.编号, 记.id);
  assert.equal(停止.执行ID, 记.id);
  assert.equal(停止.终态, "超时");
  assert.equal(停止.收敛, "已收敛");
  assert.equal(停止.停止依据, "原轮次已中断");
  assert.equal(停止.停止依据摘要, createHash("sha256").update(JSON.stringify(依据)).digest("hex"));
  assert.ok(Number.isSafeInteger(停止.轮次) && 停止.轮次 === 依据.轮次);
  const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
  assert.equal(协调.读锁(工作树键).状态, "不存在", 名 + "宿主核验后应释放工作树锁");
  assert.equal(协调.读锁("session:" + e.a).状态, "好", 名 + "会话锁保留至释放绑定");
  assert.match(e.检查().reason, /待确认事项/, 名 + "提问保护仍保留");
}
function 创建模拟收件箱(初始 = {}) {
  const 记录 = { 摘除: [], 清空: 0 };
  const 盒 = {
    nextTurn: [...(初始.nextTurn ?? [])],
    nextStep: [...(初始.nextStep ?? [])],
    clear() {
      记录.清空 += 1;
      盒.nextTurn = [];
      盒.nextStep = [];
    },
    remove(id) {
      记录.摘除.push(id);
      for (const 名 of ["nextTurn", "nextStep"]) {
        const 索引 = 盒[名].findIndex(消息 => String(消息?.id ?? "") === String(id));
        if (索引 >= 0) {
          盒[名].splice(索引, 1);
          return true;
        }
      }
      return false;
    },
  };
  return { 盒, 记录 };
}

async function 开始未领取投递(e, 盒, 选项 = {}) {
  const 已取 = Promise.withResolvers();
  let 原消息;
  e.agent.followup = 消息 => {
    原消息 = 消息;
    盒[选项.目标 ?? "nextTurn"].push(消息);
    if (选项.加上轮次) e.发("turn/start", { turn: 3 });
    已取.resolve();
    if (选项.跟随待定) return new Promise(() => {});
  };
  let 已结束 = false;
  const 结果P = e.派工(e.ref, "仅修改 sample.txt").then(r => { 已结束 = true; return r; });
  await 已取.promise;
  if (选项.等待投递 !== false) await 等执行状态(e, "已投递");
  return { 原消息, 结果P, 已结束: () => 已结束 };
}

async function 等执行状态(e, 预期 = "已领取") {
  for (let i = 0; i < 100; i++) {
    const 项 = e.宿主.待核查执行()[0];
    if (项) {
      try {
        const 状态 = JSON.parse(readFileSync(join(e.根, "db", 项.executionId, 项.executionId + "-状态.json"), "utf8"));
        if (状态.阶段 === 预期) return 状态;
      } catch { /* 等待状态落盘 */ }
    }
    await 时限事件循环();
  }
  assert.fail("等待执行状态超时：" + 预期);
}

test("D7.1 动态任务默认20分钟边界：1199秒正常完成，1200/1201秒超时保留占位与提问保护", async t => {
  for (const 秒 of [1199, 1200, 1201]) {
    const e = await 时限环境(t);
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const 执行中 = await 开始挂起执行(e);
      assert.equal(执行中.已结束(), false);
      if (秒 === 1199) {
        假时 = 1199 * 1000;
        t.mock.timers.tick(1199 * 1000);
        await 时限事件循环();
        assert.equal(执行中.已结束(), false, "1199秒不应提前超时");
        await 完成挂起执行(e, 执行中.已收消息);
        const 结果 = await 执行中.结果;
        assert.equal(结果.ok, true, "1199秒应正常完成");
        const id = 结果.value.executionId;
        assert.ok(id);
        for (let i = 0; i < 20 && e.宿主.待核查执行().length; i++) await 时限事件循环();
        assert.deepEqual(e.宿主.待核查执行(), []);
      } else {
        // 进度查询不得延长或重置原执行计时。
        假时 = 1199 * 1000;
        t.mock.timers.tick(1199 * 1000);
        await 时限事件循环();
        assert.equal(执行中.已结束(), false, "1199秒前仍在执行");
        assert.equal((await e.读取(e.ref)).ok, true, "进度查询应可用");
        假时 += (秒 - 1199) * 1000;
        t.mock.timers.tick((秒 - 1199) * 1000);
        await 时限事件循环();
        const 结果 = await 执行中.结果;
        assert.deepEqual(结果, { ok: false }, 秒 + "秒应已超时");
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1, "已投递超时后保留待核查占位");
        const 项 = 待[0];
        assert.equal(e.宿主.核实结单(项), false);
        assert.equal(e.宿主.释放(e.ref), false);
        assert.match(e.检查().reason, /待确认事项/, "提问保护保留");
        const 记录 = e.记录(e.宿主);
        const 状态前 = readFileSync(记录.文件("状态.json"));
        // 迟到结果不能补写回复、结单或释放占位。
        e.发("assistant/message", { turn: 3, message: { content: [{ type: "text", text: "迟到" }] } });
        e.发("turn/end", { turn: 3, reason: { kind: "completed" } });
        await 时限事件循环();
        assert.deepEqual(readFileSync(记录.文件("状态.json")), 状态前);
        assert.equal(e.宿主.核实结单(项), false);
        assert.equal(e.宿主.待核查执行().length, 1);
        assert.equal(e.宿主.释放(e.ref), false);
        assert.match(e.检查().reason, /待确认事项/);
        assert.equal(existsSync(记录.文件("证据.json")), false);
        assert.equal(执行中.投递次数(), 1);
      }
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 受信宿主显式长时限：运行4340秒后正常完成", async t => {
  const e = await 时限环境(t, { taskTimeoutMs: 4500 * 1000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const 执行中 = await 开始挂起执行(e);
    假时 = 4340 * 1000;
    t.mock.timers.tick(4340 * 1000);
    await 时限事件循环();
    assert.equal(执行中.已结束(), false, "显式长时限内4340秒仍在执行");
    assert.equal(e.宿主.待核查执行().length, 1);
    await 完成挂起执行(e, 执行中.已收消息);
    const 结果 = await 执行中.结果;
    assert.equal(结果.ok, true, "长时限任务应正常完成");
    assert.ok(结果.value.executionId);
    for (let i = 0; i < 20 && e.宿主.待核查执行().length; i++) await 时限事件循环();
    assert.deepEqual(e.宿主.待核查执行(), []);
  } finally {
    t.mock.timers.reset();
    性能.mock.restore();
  }
});

test("D7.1 动态任务执行时限参数校验：非法值和非安全上界拒绝装配", async t => {
  for (const 坏 of [0, -1, 4999, 1200.5, NaN, Infinity, "1200000", null, true, 2147483648, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(执行环境(t, true, false, { taskTimeoutMs: 坏 }), /动态任务执行时限|时限/, String(坏));
  }
  await assert.rejects(执行环境(t, false, false, { taskTimeoutMs: 0 }), /动态任务执行时限|时限/);
  // 只有受信宿主的 taskTimeoutMs 生效；通用 timeoutMs 等无关字段不改变默认20分钟时限。
  const e = await 时限环境(t, {
    timeoutMs: 5000, timeout: 5000, taskTimeout: 5000,
    任务超时毫秒: 5000, 任务执行时限: 5000, 执行时限: 5000, 单任务超时: 5000,
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const 执行中 = await 开始挂起执行(e);
    t.mock.timers.tick(6000);
    await 时限事件循环();
    assert.equal(执行中.已结束(), false, "无关字段不得把时限改为5000ms");
    await 完成挂起执行(e, 执行中.已收消息);
    assert.equal((await 执行中.结果).ok, true, "默认20分钟时限下仍可正常完成");
  } finally {
    t.mock.timers.reset();
  }
});

test("D7.1 返修：解析代理同步阻塞跨过5000ms截止，恢复后不得调用followup", async t => {
  const e = await 时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const 投递 = t.mock.method(e.agent, "followup");
  t.mock.method(e.控制器, "resolveAgent", async () => { 假时 = 5220; return { agent: e.agent }; });
  try {
    const 结果 = await e.派工(e.ref, "仅修改 sample.txt");
    assert.deepEqual(结果, { ok: false });
    assert.equal(投递.mock.callCount(), 0, "截止已到不得调用 followup");
    for (let i = 0; i < 20 && e.宿主.待核查执行().length; i++) await 时限事件循环();
    assert.deepEqual(e.宿主.待核查执行(), [], "明确未投递按原机制安全收尾并清除占位");
  } finally {
    t.mock.timers.reset();
    性能.mock.restore();
  }
});

test("D7.1 返修：任务领取后同步阻塞跨过5000ms截止，恢复即到完成事件不得成功结单", async t => {
  const e = await 时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let 消息, 投递次数 = 0;
    const 已取 = Promise.withResolvers();
    e.agent.followup = m => {
      投递次数 += 1;
      消息 = m;
      e.发("turn/start", { turn: 3 });
      e.发("user/message", { id: m.id });
      已取.resolve();
    };
    let 已结束 = false;
    const 结果P = e.派工(e.ref, "仅修改 sample.txt").then(r => { 已结束 = true; return r; });
    await 已取.promise;
    for (let i = 0; i < 50; i++) {
      const 检查点 = e.宿主.待核查执行()[0];
      if (检查点) {
        try {
          const 状态 = JSON.parse(readFileSync(join(e.根, "db", 检查点.executionId, 检查点.executionId + "-状态.json"), "utf8"));
          if (状态.阶段 === "已投递") break;
        } catch { /* 等待状态落盘 */ }
      }
      await 时限事件循环();
    }
    assert.equal(已结束, false, "领取后截止前仍在等待");
    // 宿主同步阻塞5200ms：性能时钟已过截止，但定时器回调尚未运行。
    假时 = 5200;
    e.发("assistant/message", { turn: 3, message: { content: [{ type: "text", text: "完成" }] } });
    e.发("turn/end", { turn: 3, reason: { kind: "completed" } });
    await 时限事件循环();
    const 结果 = await 结果P;
    assert.deepEqual(结果, { ok: false }, "截止后收到完成事件不得按正常成功结单");
    assert.equal(投递次数, 1);
    const 待 = e.宿主.待核查执行();
    assert.equal(待.length, 1, "已投递无法确认停止时保留占位");
    const 项 = 待[0];
    assert.equal(e.宿主.核实结单(项), false);
    assert.equal(e.宿主.释放(e.ref), false);
    assert.match(e.检查().reason, /待确认事项/, "提问保护保留");
    const 记录 = e.记录(e.宿主);
    const 状态 = JSON.parse(readFileSync(记录.文件("状态.json"), "utf8"));
    assert.notEqual(状态.状态, "已完成");
    assert.equal(existsSync(记录.文件("证据.json")), false);
  } finally {
    t.mock.timers.reset();
    性能.mock.restore();
  }
});

test("D7.1 到期请求停止：已领取任务到期只请求停止一次并完成超时终态核验", async t => {
  const e = await 时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const 取消记录 = [];
  e.agent.inbox = 创建模拟收件箱().盒;
  e.agent.cancel = (...参数) => {
    取消记录.push(参数);
    e.agent.status = "idle";
    e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
    return Promise.resolve();
  };
  try {
    const 执行中 = await 开始挂起执行(e);
    await 等执行状态(e);
    const 记录 = e.记录(e.宿主);
    assert.equal(执行中.已结束(), false);
    // 正常领取后到达 5000ms 截止时刻。
    假时 = 5000;
    t.mock.timers.tick(5000);
    await 时限事件循环();
    const 结果 = await 执行中.结果;
    await 断言超时成功(e, 记录, 结果, "到期请求停止");
    assert.equal(取消记录.length, 1, "到期只请求停止一次");
    assert.equal(取消记录[0][0].kind, "hook");
    assert.match(取消记录[0][0].reason, /任务超时/);
    assert.deepEqual(取消记录[0][1], { keepInbox: true });
    assert.match(e.检查().reason, /待确认事项/, "会话绑定提问保护仍保留");
    // 迟到事件与继续推进不能第二次请求停止，也不能误报成功。
    e.发("assistant/message", { turn: 3, message: { content: [{ type: "text", text: "迟到" }] } });
    e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
    假时 = 9000;
    t.mock.timers.tick(5000);
    await 时限事件循环();
    assert.equal(取消记录.length, 1);
    assert.equal(执行中.投递次数(), 1);
    assert.deepEqual(e.宿主.待核查执行(), []);
    assert.equal(existsSync(记录.文件("证据.json")), true, "确认中断后应保存首次采集");
    const 状态 = JSON.parse(readFileSync(记录.文件("状态.json"), "utf8"));
    assert.equal(状态.状态, "超时");
    assert.equal(状态.阶段, "已结束");
    assert.equal(状态.拟定终态, "超时");
    assert.ok(existsSync(join(记录.路径, "admin", "stop.json")));
  } finally {
    t.mock.timers.reset();
    性能.mock.restore();
  }
});

test("D7.1 到期请求停止：定时器尚未回调时等待返回按截止请求停止", async t => {
  const e = await 时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const 取消记录 = [];
  e.agent.inbox = 创建模拟收件箱().盒;
  e.agent.cancel = (...参数) => {
    取消记录.push(参数);
    e.agent.status = "idle";
    e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
    return Promise.resolve();
  };
  try {
    let 投递次数 = 0;
    const 已取 = Promise.withResolvers(), 放行 = Promise.withResolvers();
    e.agent.followup = m => {
      投递次数 += 1;
      e.发("turn/start", { turn: 3 });
      e.发("user/message", { id: m.id });
      已取.resolve();
      return 放行.promise;
    };
    let 已结束 = false;
    const 结果P = e.派工(e.ref, "仅修改 sample.txt").then(r => { 已结束 = true; return r; });
    await 已取.promise;
    await 等执行状态(e);
    assert.equal(已结束, false);
    // 定时器回调没有运行，但单调时钟已过截止；放行等待后必须复核截止。
    假时 = 5200;
    放行.resolve();
    await 时限事件循环();
    const 结果 = await 结果P;
    assert.deepEqual(结果, { ok: false });
    assert.equal(投递次数, 1);
    assert.equal(取消记录.length, 1);
    assert.deepEqual(取消记录[0][1], { keepInbox: true });
    const 待 = e.宿主.待核查执行();
    assert.equal(待.length, 1);
    assert.equal(e.宿主.核实结单(待[0]), false);
    assert.equal(e.宿主.释放(e.ref), false);
    assert.match(e.检查().reason, /待确认事项/);
  } finally {
    t.mock.timers.reset();
    性能.mock.restore();
  }
});

test("D7.1 到期请求停止：已完成、轮次变化、会话替换时不误取消", async t => {
  for (const 场景 of ["已完成", "轮次变化", "会话替换"]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); return Promise.resolve(); };
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      if (场景 === "已完成") {
        假时 = 1000;
        t.mock.timers.tick(1000);
        await 完成挂起执行(e, 执行中.已收消息);
        const 结果 = await 执行中.结果;
        assert.equal(结果.ok, true, "截止前完成应正常成功");
      } else if (场景 === "轮次变化") {
        假时 = 5200;
        e.发("turn/start", { turn: 4 });
        await 时限事件循环();
        assert.deepEqual(await 执行中.结果, { ok: false });
      } else {
        e.离开();
        e.上线(e.rows[0].header);
        假时 = 5200;
        t.mock.timers.tick(5000);
        await 时限事件循环();
        assert.deepEqual(await 执行中.结果, { ok: false });
      }
      assert.equal(取消记录.length, 0, 场景 + "不得请求停止");
      if (场景 !== "已完成") {
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1, 场景 + "仍保留占位");
        assert.equal(e.宿主.核实结单(待[0]), false);
        assert.equal(e.宿主.释放(e.ref), false);
        assert.match(e.检查().reason, /待确认事项/);
      }
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 到期请求停止：cancel 缺失、抛错或异步失败时安全保留占位", async t => {
  for (const 模式 of ["缺失", "抛错", "异步失败"]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let 调用次数 = 0;
    if (模式 === "抛错") e.agent.cancel = () => { 调用次数 += 1; throw new Error("cancel boom"); };
    if (模式 === "异步失败") e.agent.cancel = () => { 调用次数 += 1; return Promise.reject(new Error("async boom")); };
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      假时 = 5000;
      t.mock.timers.tick(5000);
      await 时限事件循环();
      assert.deepEqual(await 执行中.结果, { ok: false });
      if (模式 !== "缺失") assert.equal(调用次数, 1);
      await 时限事件循环();
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1, 模式 + "保留占位");
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
      assert.equal(执行中.投递次数(), 1);
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 到期请求停止：到期与结束事件竞争不重复取消、不误伤后续任务", async t => {
  for (const 顺序 of ["结束先到", "到期先到"]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); return Promise.resolve(); };
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      假时 = 5000;
      if (顺序 === "结束先到") {
        // 截止已到但定时器回调未运行，原轮次完成事件同步先到：不得按成功结单，也不得取消。
        e.发("assistant/message", { turn: 3, message: { content: [{ type: "text", text: "完成" }] } });
        e.发("turn/end", { turn: 3, reason: { kind: "completed" } });
      } else {
        t.mock.timers.tick(5000);
        e.发("turn/end", { turn: 3, reason: { kind: "completed" } });
      }
      await 时限事件循环();
      assert.deepEqual(await 执行中.结果, { ok: false });
      assert.equal(取消记录.length, 顺序 === "结束先到" ? 0 : 1, 顺序 + "取消次数不正确");
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
      // 后续新轮次事件不能触发第二次取消或改变原占位。
      e.发("turn/start", { turn: 4 });
      e.发("turn/end", { turn: 4, reason: { kind: "completed" } });
      await 时限事件循环();
      assert.equal(取消记录.length, 顺序 === "结束先到" ? 0 : 1);
      assert.equal(e.宿主.待核查执行().length, 1);
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 到期请求停止返修：当前代理替换、移除、空闲、服务缺失或无法核实时不得取消", async t => {
  for (const 模式 of ["替换", "移除", "空闲", "服务缺失", "无法核实"]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 }, 模式 === "服务缺失" ? { 代理服务: false } : {});
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [], 新取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); };
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      if (模式 === "替换") {
        e.代理登记.当前 = {
          session: e.agent.session, status: "running", whenIdle: async () => {}, followup: () => {},
          cancel: (...参数) => { 新取消记录.push(参数); },
        };
      } else if (模式 === "移除") {
        e.代理登记.当前 = undefined;
      } else if (模式 === "空闲") {
        e.agent.status = "idle";
      } else if (模式 === "无法核实") {
        e.代理登记.抛错 = true;
      }
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 结果 = await 取结果(执行中.结果, 模式 + "到期未结束本地等待");
      assert.deepEqual(结果, { ok: false });
      assert.equal(取消记录.length, 0, 模式 + "不得取消原代理");
      assert.equal(新取消记录.length, 0, 模式 + "不得取消新代理");
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1, 模式 + "保留占位");
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 到期请求停止返修：状态消息身份或助手轮次冲突时禁止取消并保留待核查", async t => {
  {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); };
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记录 = e.记录(e.宿主);
      const 状态文件 = 记录.文件("状态.json");
      const 状态 = JSON.parse(readFileSync(状态文件, "utf8"));
      writeFileSync(状态文件, JSON.stringify({ ...状态, 消息ID: "other-message" }), "utf8");
      假时 = 5000;
      t.mock.timers.tick(5000);
      assert.deepEqual(await 取结果(执行中.结果), { ok: false });
      assert.equal(取消记录.length, 0, "状态消息身份不一致不得取消");
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
      assert.notEqual(JSON.parse(readFileSync(状态文件, "utf8")).状态, "已完成");
      assert.equal(existsSync(记录.文件("证据.json")), false);
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
  for (const 时机 of ["截止前", "截止后定时器未回调"]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); };
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      if (时机 === "截止前") {
        假时 = 1000;
      } else {
        假时 = 5200;
      }
      e.发("assistant/message", { turn: 4, message: { content: [{ type: "text", text: "其他轮次" }] } });
      assert.deepEqual(await 取结果(执行中.结果), { ok: false });
      assert.equal(取消记录.length, 0, 时机 + "助手轮次冲突不得取消");
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
      const 记录 = e.记录(e.宿主);
      assert.notEqual(JSON.parse(readFileSync(记录.文件("状态.json"), "utf8")).状态, "已完成");
      assert.equal(existsSync(记录.文件("证据.json")), false);
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 到期请求停止返修：到期核验异常不逃出定时器或微任务且结束等待", async t => {
  {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); };
    const 会话服务 = e.ctx.get("sessions");
    const 原get = 会话服务.get;
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      let 剩余抛错 = 1;
      会话服务.get = function (id) {
        if (剩余抛错 > 0) { 剩余抛错 -= 1; throw new Error("sessions 查询失败"); }
        return 原get.call(this, id);
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      assert.deepEqual(await 取结果(执行中.结果, "到期核验异常后仍未结束本地等待"), { ok: false });
      assert.equal(取消记录.length, 0);
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      会话服务.get = 原get;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
  {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); };
    e.代理登记.抛错 = true;
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      // 定时器不推进，由到期事件微任务触发核验；agents.get 抛错不得逃出微任务。
      假时 = 5200;
      e.发("assistant/message", { turn: 3, message: { content: [{ type: "text", text: "部分" }] } });
      assert.deepEqual(await 取结果(执行中.结果, "到期微任务异常后仍未结束本地等待"), { ok: false });
      assert.equal(取消记录.length, 0);
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 到期请求停止返修：持久领取事实与完整执行范围核验", async t => {
  const 场景们 = [
    ["正常对照", null, 1],
    ["领取时间清空", { 文件: "状态", 改: s => ({ ...s, 领取时间: null }) }, 0],
    ["领取时间空串", { 文件: "状态", 改: s => ({ ...s, 领取时间: "" }) }, 0],
    ["领取时间无效", { 文件: "状态", 改: s => ({ ...s, 领取时间: "not-a-time" }) }, 0],
    ["阶段采集证据", { 文件: "状态", 改: s => ({ ...s, 阶段: "采集证据" }) }, 0],
    ["阶段未知", { 文件: "状态", 改: s => ({ ...s, 阶段: "未知阶段" }) }, 0],
    ["阶段已投递", { 文件: "状态", 改: s => ({ ...s, 阶段: "已投递" }) }, 0],
    ["阶段等待停止", { 文件: "状态", 改: s => ({ ...s, 阶段: "等待停止" }) }, 0],
    ["状态等待核查", { 文件: "状态", 改: s => ({ ...s, 阶段: "等待核查" }) }, 0],
    ["状态已结束", { 文件: "状态", 改: s => ({ ...s, 状态: "已完成", 阶段: "已结束" }) }, 0],
    ["恢复执行身份", { 文件: "恢复", 改: r => ({ ...r, executionId: r.executionId + "-other" }) }, 0],
    ["恢复会话", { 文件: "恢复", 改: r => ({ ...r, sessionId: "other-session" }) }, 0],
    ["恢复绑定", { 文件: "恢复", 改: r => ({ ...r, bindingId: r.bindingId + "-other" }) }, 0],
    ["恢复版本", { 文件: "恢复", 改: r => ({ ...r, revision: r.revision + 1 }) }, 0],
    ["恢复生命周期", { 文件: "恢复", 改: r => ({ ...r, life: "other-life" }) }, 0],
    ["恢复工作树", { 文件: "恢复", 改: r => ({ ...r, tree: r.tree + "-other" }) }, 0],
    ["恢复工作区", { 文件: "恢复", 改: (r, e) => ({ ...r, 工作区: e.cwd }) }, 0],
    ["恢复消息编号", { 文件: "恢复", 改: r => ({ ...r, 消息ID: "other-message" }) }, 0],
    ["状态队列", { 文件: "状态", 改: s => ({ ...s, 队列: "other-queue" }) }, 0],
    ["状态执行ID", { 文件: "状态", 改: s => ({ ...s, 执行ID: "other-execution" }) }, 0],
  ];
  for (const [名, 改法, 期望取消] of 场景们) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    if (期望取消 === 1) e.agent.inbox = 创建模拟收件箱().盒;
    e.agent.cancel = (...参数) => {
      取消记录.push(参数);
      if (期望取消 === 1) {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
      }
      return Promise.resolve();
    };
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      if (改法) {
        const 记录 = 记;
        const 文件 = 记录.文件(改法.文件 + ".json");
        const 原 = JSON.parse(readFileSync(文件, "utf8"));
        writeFileSync(文件, JSON.stringify(改法.改(原, e)), "utf8");
      }
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 结果 = await 取结果(执行中.结果, 名 + "到期未结束本地等待");
      assert.equal(取消记录.length, 期望取消, 名 + "取消次数不符");
      if (期望取消) assert.deepEqual(取消记录[0][1], { keepInbox: true });
      if (期望取消 === 1) {
        await 断言超时成功(e, 记, 结果, 名);
      } else {
        assert.deepEqual(结果, { ok: false }, 名);
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1, 名 + "应保留占位");
        assert.equal(e.宿主.核实结单(待[0]), false, 名 + "不得结单");
        assert.equal(e.宿主.释放(e.ref), false, 名 + "不得提前释放");
        assert.match(e.检查().reason, /待确认事项/, 名 + "应保留提问保护");
      }
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 到期请求停止返修：领取落盘失败时即使投递回执成功也不得取消", async t => {
  const { renameSync, rmdirSync } = await import("node:fs");
  const e = await 时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const 取消记录 = [];
  e.agent.cancel = (...参数) => { 取消记录.push(参数); return Promise.resolve(); };
  try {
    const 已取 = Promise.withResolvers();
    e.agent.followup = 消息 => {
      e.发("turn/start", { turn: 3 });
      const 记录 = e.记录(e.宿主);
      const 状态文件 = 记录.文件("状态.json");
      renameSync(状态文件, 状态文件 + ".old");
      mkdirSync(状态文件);
      try {
        e.发("user/message", { id: 消息.id });
      } finally {
        rmdirSync(状态文件);
        renameSync(状态文件 + ".old", 状态文件);
      }
      已取.resolve();
    };
    let 已结束 = false;
    const 结果P = e.派工(e.ref, "仅修改 sample.txt").then(r => { 已结束 = true; return r; });
    await 已取.promise;
    await 等执行状态(e, "已投递");
    assert.equal(已结束, false);
    假时 = 5000;
    t.mock.timers.tick(5000);
    assert.deepEqual(await 取结果(结果P, "领取落盘失败到期未结束本地等待"), { ok: false });
    assert.equal(取消记录.length, 0, "领取落盘失败不得取消");
    const 待 = e.宿主.待核查执行();
    assert.equal(待.length, 1);
    assert.equal(e.宿主.核实结单(待[0]), false);
    assert.equal(e.宿主.释放(e.ref), false);
    assert.match(e.检查().reason, /待确认事项/);
    const 记录 = e.记录(e.宿主);
    const 状态 = JSON.parse(readFileSync(记录.文件("状态.json"), "utf8"));
    assert.equal(状态.状态, "执行中");
    assert.equal(状态.阶段, "已投递");
    assert.equal(状态.领取时间, null);
  } finally {
    t.mock.timers.reset();
    性能.mock.restore();
  }
});


function 断言未执行(e, 记) {
  const 状态 = 记.读("状态.json");
  assert.equal(状态.状态, "超时");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  for (const k of ["领取时间", "采集时间", "采集代次", "采集进度", "证据摘要", "证据字节"]) assert.equal(状态[k], null, k);
  for (const f of ["证据.json", "证据凭证.json", "diff.txt"]) assert.equal(existsSync(记.文件(f)), false);
  assert.equal(e.宿主.待核查执行().length, 0);
  const 协调 = 取协调器(e.协调目录);
  assert.equal(协调.读锁("worktree:" + 规范化路径(e.worktree)).状态, "不存在");
  assert.equal(协调.读锁("session:" + e.a).状态, "好");
  assert.match(e.检查().reason, /待确认事项/);
}

test("D7.1 未领取到期：摘除原消息一次并保留其他消息，确认未执行后释放占位", async t => {
  const e = await 时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const 取消记录 = [];
  e.agent.cancel = (...参数) => { 取消记录.push(参数); };
  const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }], nextStep: [{ id: "keep-step" }] });
  e.agent.inbox = 盒;
  try {
    const 投递 = await 开始未领取投递(e, 盒);
    assert.equal(投递.已结束(), false);
    假时 = 5000;
    t.mock.timers.tick(5000);
    const 记 = e.记录(e.宿主);
    assert.deepEqual(await 取结果(投递.结果P), { ok: true, value: { executionId: 记.id } });
    assert.deepEqual(记录.摘除, [投递.原消息.id], "仅摘除原消息一次");
    assert.equal(记录.清空, 0, "不得清空收件箱");
    assert.equal(取消记录.length, 0, "不得取消代理");
    assert.ok(!盒.nextTurn.some(x => x.id === 投递.原消息.id));
    assert.ok(盒.nextTurn.some(x => x.id === "keep-next"));
    assert.ok(盒.nextStep.some(x => x.id === "keep-step"));
    断言未执行(e, 记);
    assert.match(e.检查().reason, /待确认事项/);
    const 状态 = JSON.parse(readFileSync(记.文件("状态.json"), "utf8"));
    assert.notEqual(状态.状态, "已完成");
    assert.equal(existsSync(记.文件("证据.json")), false);
    // 重复到期与迟到事件不得再次摘除。
    假时 = 9000;
    t.mock.timers.tick(4000);
    await 时限事件循环();
    e.发("assistant/message", { turn: 3, message: { content: [{ type: "text", text: "迟到" }] } });
    e.发("turn/end", { turn: 3, reason: { kind: "completed" } });
    await 时限事件循环();
    assert.deepEqual(记录.摘除, [投递.原消息.id]);
    assert.equal(取消记录.length, 0);
    assert.equal(e.宿主.待核查执行().length, 0);
  } finally {
    t.mock.timers.reset();
    性能.mock.restore();
  }
});

test("D7.1 未领取到期：领取竞争或持久领取事实时不得摘除", async t => {
  for (const 场景 of ["定时器先到后收到领取事件", "领取事件先到且定时器未回调", "状态已持久领取", "收件箱已不含原消息"]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); };
    const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }], nextStep: [{ id: "keep-step" }] });
    e.agent.inbox = 盒;
    try {
      const 投递 = await 开始未领取投递(e, 盒, { 加上轮次: true });
      if (场景 === "状态已持久领取") {
        const 状态路径 = e.记录(e.宿主).文件("状态.json");
        const 状态 = JSON.parse(readFileSync(状态路径, "utf8"));
        writeFileSync(状态路径, JSON.stringify({ ...状态, 阶段: "已领取", 领取时间: new Date().toISOString() }), "utf8");
        假时 = 5000;
        t.mock.timers.tick(5000);
      } else if (场景 === "收件箱已不含原消息") {
        盒.nextTurn = 盒.nextTurn.filter(x => x.id !== 投递.原消息.id);
        假时 = 5000;
        t.mock.timers.tick(5000);
      } else if (场景 === "定时器先到后收到领取事件") {
        假时 = 5000;
        t.mock.timers.tick(5000);
        e.发("user/message", { id: 投递.原消息.id });
      } else {
        假时 = 5200;
        e.发("user/message", { id: 投递.原消息.id });
      }
      assert.deepEqual(await 取结果(投递.结果P), { ok: false }, 场景);
      assert.equal(记录.摘除.length, 0, 场景 + "不得摘除");
      assert.equal(记录.清空, 0);
      assert.equal(取消记录.length, 0, 场景 + "不得取消");
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 未领取到期：摘除失败、异常或缺失时安全保留占位", async t => {
  const 模式们 = [
    ["返回false", (盒, 记录) => { 盒.remove = id => { 记录.摘除.push(id); return false; }; }, 1],
    ["返回非true", (盒, 记录) => { 盒.remove = id => { 记录.摘除.push(id); return 1; }; }, 1],
    ["同步抛错", (盒, 记录) => { 盒.remove = id => { 记录.摘除.push(id); throw new Error("remove boom"); }; }, 1],
    ["异步拒绝", (盒, 记录) => {
      盒.remove = id => { 记录.摘除.push(id); return Promise.reject(new Error("remove async boom")); };
    }, 1],
    ["缺少remove", (盒) => { delete 盒.remove; }, 0],
  ];
  for (const [模式, 注入, 预期调用] of 模式们) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); };
    const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }] });
    e.agent.inbox = 盒;
    try {
      const 投递 = await 开始未领取投递(e, 盒);
      注入(盒, 记录);
      假时 = 5000;
      t.mock.timers.tick(5000);
      assert.deepEqual(await 取结果(投递.结果P, 模式 + "到期未结束本地等待"), { ok: false });
      await 时限事件循环();
      assert.equal(记录.摘除.length, 预期调用, 模式 + "调用次数");
      assert.equal(记录.清空, 0);
      assert.equal(取消记录.length, 0);
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
      // 重复到期不再尝试。
      假时 = 9000;
      t.mock.timers.tick(4000);
      await 时限事件循环();
      assert.equal(记录.摘除.length, 预期调用);
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 未领取到期：代理替换、投递不明或持久回执冲突时不得摘除", async t => {
  // 代理替换
  {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [], 新摘除 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); };
    const { 盒, 记录 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    try {
      const 投递 = await 开始未领取投递(e, 盒);
      e.代理登记.当前 = {
        session: e.agent.session, status: "running", whenIdle: async () => {}, followup: () => {},
        cancel: (...参数) => { 取消记录.push(参数); },
        inbox: { nextTurn: [], nextStep: [], remove: id => { 新摘除.push(id); return true; }, clear() {} },
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      assert.deepEqual(await 取结果(投递.结果P), { ok: false });
      assert.equal(记录.摘除.length, 0, "不得摘除原代理收件箱");
      assert.equal(新摘除.length, 0, "不得摘除新代理收件箱");
      assert.equal(取消记录.length, 0);
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
  // 投递不明与持久回执冲突
  for (const 情况 of ["跟随待定", "投递中", "投递时间缺失", "恢复执行身份", "状态队列", "状态消息编号"]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); };
    const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }] });
    e.agent.inbox = 盒;
    try {
      let 投递;
      if (情况 === "跟随待定") {
        const 已取 = Promise.withResolvers();
        let 原消息;
        e.agent.followup = 消息 => {
          原消息 = 消息;
          盒.nextTurn.push(消息);
          已取.resolve();
          return new Promise(() => {});
        };
        const 结果P = e.派工(e.ref, "仅修改 sample.txt");
        await 已取.promise;
        投递 = { 原消息, 结果P };
      } else {
        投递 = await 开始未领取投递(e, 盒);
        const 记 = e.记录(e.宿主);
        if (情况 === "投递中") {
          const 路径 = 记.文件("状态.json");
          const 状态 = JSON.parse(readFileSync(路径, "utf8"));
          writeFileSync(路径, JSON.stringify({ ...状态, 阶段: "投递中" }), "utf8");
        } else if (情况 === "投递时间缺失") {
          const 路径 = 记.文件("状态.json");
          const 状态 = JSON.parse(readFileSync(路径, "utf8"));
          writeFileSync(路径, JSON.stringify({ ...状态, 投递时间: null }), "utf8");
        } else if (情况 === "恢复执行身份") {
          const 路径 = 记.文件("恢复.json");
          const 恢复 = JSON.parse(readFileSync(路径, "utf8"));
          writeFileSync(路径, JSON.stringify({ ...恢复, executionId: 恢复.executionId + "-other" }), "utf8");
        } else if (情况 === "状态队列") {
          const 路径 = 记.文件("状态.json");
          const 状态 = JSON.parse(readFileSync(路径, "utf8"));
          writeFileSync(路径, JSON.stringify({ ...状态, 队列: "other-queue" }), "utf8");
        } else {
          const 路径 = 记.文件("状态.json");
          const 状态 = JSON.parse(readFileSync(路径, "utf8"));
          writeFileSync(路径, JSON.stringify({ ...状态, 消息ID: "other-message" }), "utf8");
        }
      }
      假时 = 5000;
      t.mock.timers.tick(5000);
      assert.deepEqual(await 取结果(投递.结果P, 情况 + "到期未结束本地等待"), { ok: false });
      assert.equal(记录.摘除.length, 0, 情况 + "不得摘除");
      assert.equal(记录.清空, 0);
      assert.equal(取消记录.length, 0);
      assert.ok(盒.nextTurn.some(x => x.id === "keep-next"));
      if (投递.原消息) assert.ok(盒.nextTurn.some(x => x.id === 投递.原消息.id), 情况 + "原消息不应被摘除");
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 未领取到期返修：维护期间状态空闲仍可摘除，维护结束后延迟唤醒不取到原消息", async t => {
  const e = await 时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const 取消记录 = [];
  e.agent.cancel = (...参数) => { 取消记录.push(参数); };
  const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }], nextStep: [{ id: "keep-step" }] });
  e.agent.inbox = 盒;
  try {
    const 投递 = await 开始未领取投递(e, 盒);
    e.agent.status = "idle";
    假时 = 5000;
    t.mock.timers.tick(5000);
    const 记 = e.记录(e.宿主);
    assert.deepEqual(await 取结果(投递.结果P), { ok: true, value: { executionId: 记.id } });
    assert.deepEqual(记录.摘除, [投递.原消息.id], "维护期间 idle 也应核实身份后摘除");
    assert.equal(记录.清空, 0);
    assert.equal(取消记录.length, 0);
    // 维护结束后延迟唤醒：原消息已不在队列，其他消息仍在。
    e.agent.status = "running";
    const 待取 = [...盒.nextTurn, ...盒.nextStep].filter(x => String(x?.id ?? "") === 投递.原消息.id);
    assert.deepEqual(待取, []);
    assert.ok(盒.nextTurn.some(x => x.id === "keep-next"));
    assert.ok(盒.nextStep.some(x => x.id === "keep-step"));
    断言未执行(e, 记);
    assert.match(e.检查().reason, /待确认事项/);
  } finally {
    t.mock.timers.reset();
    性能.mock.restore();
  }
});

test("D7.1 未领取到期返修：同 ID 编辑正文或来源不得摘除，未编辑等值副本和移动队列正常摘除", async t => {
  const 场景们 = [
    ["正文编辑", "正文", false, false],
    ["来源编辑", "来源", false, false],
    ["编辑后转移队列", "正文", true, false],
    ["未编辑等值副本移动队列", "原样", true, true],
    ["未编辑等值副本留在原队列", "原样", false, true],
  ];
  for (const [名, 改动, 转移, 应摘除] of 场景们) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); };
    const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }], nextStep: [{ id: "keep-step" }] });
    e.agent.inbox = 盒;
    try {
      const 投递 = await 开始未领取投递(e, 盒);
      const 替身 = structuredClone(投递.原消息);
      if (改动 === "正文") 替身.content = [{ type: "text", text: "用户编辑后的正文" }];
      if (改动 === "来源") 替身.source = { kind: "user" };
      盒.nextTurn = 盒.nextTurn.filter(x => String(x?.id ?? "") !== 投递.原消息.id);
      (转移 ? 盒.nextStep : 盒.nextTurn).push(替身);
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 记 = e.记录(e.宿主);
      assert.deepEqual(await 取结果(投递.结果P, 名 + "到期未结束本地等待"), 应摘除 ? { ok: true, value: { executionId: 记.id } } : { ok: false });
      assert.equal(记录.摘除.length, 应摘除 ? 1 : 0, 名 + "摘除次数");
      if (应摘除) assert.deepEqual(记录.摘除, [投递.原消息.id]);
      assert.equal(记录.清空, 0);
      assert.equal(取消记录.length, 0);
      const 实际队列 = [...盒.nextTurn, ...盒.nextStep];
      if (应摘除) assert.ok(!实际队列.some(x => String(x?.id ?? "") === 投递.原消息.id));
      else assert.ok(实际队列.some(x => String(x?.id ?? "") === 投递.原消息.id), 名 + "应保留编辑后的消息");
      assert.ok(盒.nextTurn.some(x => x.id === "keep-next"));
      assert.ok(盒.nextStep.some(x => x.id === "keep-step"));
      if (应摘除) 断言未执行(e, 记);
      else {
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1);
        assert.equal(e.宿主.核实结单(待[0]), false);
        assert.equal(e.宿主.释放(e.ref), false);
      }
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


function 拦截刷新(e) {
  const 会话服务 = e.ctx.get("sessions");
  const 原flush = 会话服务.flush;
  let 放行 = null;
  const 调用 = [];
  会话服务.flush = function (session) {
    调用.push(session);
    return new Promise(resolve => { 放行 = (值 = true) => resolve(值); });
  };
  return {
    调用,
    已开始: () => 调用.length > 0,
    放行: (值 = true) => 放行?.(值),
    还原: () => { 会话服务.flush = 原flush; },
  };
}

test("D7.1 摘除后停止依据：flush 成功后原子保存，复核后释放工作树并保留提问保护", async t => {
  const e = await 时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const 取消记录 = [];
  e.agent.cancel = (...参数) => { 取消记录.push(参数); };
  const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }], nextStep: [{ id: "keep-step" }] });
  e.agent.inbox = 盒;
  const 会话服务 = e.ctx.get("sessions");
  const 原flush = 会话服务.flush;
  const 刷新调用 = [];
  try {
    const 投递 = await 开始未领取投递(e, 盒);
    会话服务.flush = function (session) {
      刷新调用.push(session);
      return 原flush.call(this, session);
    };
    假时 = 5000;
    t.mock.timers.tick(5000);
    const 记 = e.记录(e.宿主);
    assert.deepEqual(await 取结果(投递.结果P), { ok: true, value: { executionId: 记.id } });
    assert.deepEqual(记录.摘除, [投递.原消息.id]);
    assert.equal(记录.清空, 0);
    assert.equal(取消记录.length, 0);
    assert.equal(刷新调用.length, 1, "摘除成功后调用一次 flush");
    assert.equal(刷新调用[0], e.live);
    assert.ok(盒.nextTurn.some(x => x.id === "keep-next"));
    assert.ok(盒.nextStep.some(x => x.id === "keep-step"));
    断言未执行(e, 记);
    assert.match(e.检查().reason, /待确认事项/);
    const 管理 = join(记.路径, "admin");
    const 依据路径 = join(管理, "stop-basis.json");
    assert.ok(existsSync(依据路径), "应保存内部停止依据");
    const 依据 = JSON.parse(readFileSync(依据路径, "utf8"));
    assert.equal(依据.编号, 记.id);
    assert.equal(依据.执行ID, 记.id);
    assert.equal(依据.执行生命周期, 记.读("恢复.json").life);
    assert.equal(typeof 依据.执行生命周期, "string");
    assert.equal(依据.消息ID, 投递.原消息.id);
    assert.equal(依据.停止依据, "消息已摘除");
    assert.equal(依据.消息已摘除, true);
    assert.equal(依据.未开始执行, true);
    assert.equal(依据.已领取, false);
    assert.equal(依据.轮次, null);
    assert.equal(依据.领取时间, null);
    const 停止 = JSON.parse(readFileSync(join(管理, "stop.json"), "utf8"));
    assert.equal(停止.停止依据, "消息已摘除");
    assert.equal(停止.轮次, null);
    const 状态 = 记.读("状态.json");
    assert.equal(状态.状态, "超时");
    assert.equal(状态.阶段, "已结束");
    assert.equal(状态.领取时间, null);
    assert.equal(existsSync(记.文件("证据.json")), false);
  } finally {
    会话服务.flush = 原flush;
    t.mock.timers.reset();
    性能.mock.restore();
  }
});

test("D7.1 摘除后停止依据：flush 失败、抛错或悬挂均不确认且迟到回调不补写", async t => {
  for (const 模式 of ["返回false", "异步抛错", "同步抛错", "悬挂超时"]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); };
    const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }] });
    e.agent.inbox = 盒;
    let 刷新;
    try {
      const 投递 = await 开始未领取投递(e, 盒);
      const 会话服务 = e.ctx.get("sessions");
      const 原flush = 会话服务.flush;
      if (模式 === "返回false") 会话服务.flush = async () => false;
      else if (模式 === "异步抛错") 会话服务.flush = async () => { throw new Error("flush async boom"); };
      else if (模式 === "同步抛错") 会话服务.flush = () => { throw new Error("flush sync boom"); };
      else 刷新 = 拦截刷新(e);
      try {
        假时 = 5000;
        t.mock.timers.tick(5000);
        if (模式 === "悬挂超时") {
          for (let i = 0; i < 30 && !刷新.已开始(); i++) await 时限事件循环();
          assert.equal(刷新.已开始(), true, "摘除成功后应发起 flush");
          assert.equal(投递.已结束(), false, "flush 悬挂期间本地等待尚未被无限阻塞判定");
          假时 = 10000;
          t.mock.timers.tick(5000);
          assert.deepEqual(await 取结果(投递.结果P, "flush 悬挂应在有界等待后结束"), { ok: false });
          assert.equal(刷新.调用.length, 1);
          刷新.放行();
          await 时限事件循环();
        } else {
          assert.deepEqual(await 取结果(投递.结果P, 模式 + "后未结束本地等待"), { ok: false });
        }
        assert.deepEqual(记录.摘除, [投递.原消息.id], "摘除本身已发生");
        assert.equal(记录.清空, 0);
        assert.equal(取消记录.length, 0);
        const 记 = e.记录(e.宿主);
        assert.equal(existsSync(join(记.路径, "admin", "stop-basis.json")), false, 模式 + "不得确认停止");
        assert.equal(existsSync(join(记.路径, "admin", "stop.json")), false);
        assert.ok(记.读("状态.json").领取时间 === null);
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1);
        assert.equal(e.宿主.核实结单(待[0]), false);
        assert.equal(e.宿主.释放(e.ref), false);
        assert.match(e.检查().reason, /待确认事项/);
        assert.equal(existsSync(记.文件("证据.json")), false);
      } finally {
        if (刷新) 刷新.还原(); else 会话服务.flush = 原flush;
      }
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 摘除后停止依据：flush 期间身份变化、消息重现或领取竞争时不确认", async t => {
  for (const 场景 of ["代理替换", "会话替换", "原消息重现", "领取事件竞争", "状态领取竞争"]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 取消记录 = [];
    e.agent.cancel = (...参数) => { 取消记录.push(参数); };
    const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }], nextStep: [{ id: "keep-step" }] });
    e.agent.inbox = 盒;
    let 刷新;
    try {
      const 投递 = await 开始未领取投递(e, 盒, { 加上轮次: true });
      刷新 = 拦截刷新(e);
      假时 = 5000;
      t.mock.timers.tick(5000);
      for (let i = 0; i < 30 && !刷新.已开始(); i++) await 时限事件循环();
      assert.equal(刷新.已开始(), true);
      if (场景 === "代理替换") {
        e.代理登记.当前 = {
          session: e.agent.session, status: "running", whenIdle: async () => {}, followup: () => {},
          inbox: e.agent.inbox,
        };
      } else if (场景 === "会话替换") {
        e.离开();
        e.上线(e.rows[0].header);
      } else if (场景 === "原消息重现") {
        盒.nextStep.push(structuredClone(投递.原消息));
      } else if (场景 === "领取事件竞争") {
        e.发("user/message", { id: 投递.原消息.id });
      } else {
        const 状态路径 = e.记录(e.宿主).文件("状态.json");
        const 状态 = JSON.parse(readFileSync(状态路径, "utf8"));
        writeFileSync(状态路径, JSON.stringify({ ...状态, 阶段: "已领取", 领取时间: new Date().toISOString() }), "utf8");
      }
      刷新.放行();
      assert.deepEqual(await 取结果(投递.结果P, 场景 + "后未结束本地等待"), { ok: false });
      assert.deepEqual(记录.摘除, [投递.原消息.id]);
      assert.equal(记录.清空, 0);
      assert.equal(取消记录.length, 0);
      const 记 = e.记录(e.宿主);
      assert.equal(existsSync(join(记.路径, "admin", "stop-basis.json")), false, 场景 + "不得确认停止");
      assert.equal(existsSync(join(记.路径, "admin", "stop.json")), false);
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      if (刷新) 刷新.还原();
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 摘除后停止依据返修：flush 回执按单调截止时刻判定", async t => {
  for (const [名, 偏移, 应确认] of [
    ["4999毫秒返回", 4999, true],
    ["恰好5000毫秒", 5000, false],
    ["5001毫秒返回", 5001, false],
  ]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }] });
    e.agent.inbox = 盒;
    let 刷新;
    try {
      const 投递 = await 开始未领取投递(e, 盒);
      刷新 = 拦截刷新(e);
      假时 = 5000;
      t.mock.timers.tick(5000);
      for (let i = 0; i < 30 && !刷新.已开始(); i++) await 时限事件循环();
      assert.equal(刷新.已开始(), true);
      假时 = 5000 + 偏移;
      刷新.放行(true);
      const 记 = e.记录(e.宿主);
      assert.deepEqual(await 取结果(投递.结果P, 名 + "未结束本地等待"), 应确认 ? { ok: true, value: { executionId: 记.id } } : { ok: false });
      assert.deepEqual(记录.摘除, [投递.原消息.id]);
      const 依据路径 = join(记.路径, "admin", "stop-basis.json");
      assert.equal(existsSync(依据路径), 应确认, 名 + "确认结果");
      if (应确认) {
        const 依据 = JSON.parse(readFileSync(依据路径, "utf8"));
        assert.equal(依据.停止依据, "消息已摘除");
        assert.equal(依据.未开始执行, true);
      }
      if (应确认) 断言未执行(e, 记);
      else {
        assert.equal(e.宿主.待核查执行().length, 1);
        assert.equal(e.宿主.释放(e.ref), false);
      }
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      if (刷新) 刷新.还原();
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
  for (const [名, 同步阻塞, 预期] of [
    ["flush 调用本身跨过5000毫秒", 5000, false],
    ["flush 同步阻塞5200毫秒", 5200, false],
    ["flush 立即返回", 0, true],
  ]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒, 记录 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    try {
      const 投递 = await 开始未领取投递(e, 盒);
      会话服务.flush = function () {
        假时 += 同步阻塞;
        return Promise.resolve(true);
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 记 = e.记录(e.宿主);
      assert.deepEqual(await 取结果(投递.结果P, 名 + "未结束本地等待"), 预期 ? { ok: true, value: { executionId: 记.id } } : { ok: false });
      assert.deepEqual(记录.摘除, [投递.原消息.id]);
      assert.equal(existsSync(join(记.路径, "admin", "stop-basis.json")), 预期, 名);
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
  // 回执返回后、落盘前的复核跨过截止时刻。
  {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    let 刷新;
    const 代理服务 = e.ctx.get("agents");
    const 原get = 代理服务.get;
    let 推进核验时钟 = false;
    代理服务.get = function (id) {
      if (推进核验时钟) { 推进核验时钟 = false; 假时 = 10000; }
      return 原get.call(this, id);
    };
    try {
      const 投递 = await 开始未领取投递(e, 盒);
      刷新 = 拦截刷新(e);
      假时 = 5000;
      t.mock.timers.tick(5000);
      for (let i = 0; i < 30 && !刷新.已开始(); i++) await 时限事件循环();
      推进核验时钟 = true;
      刷新.放行(true);
      assert.deepEqual(await 取结果(投递.结果P), { ok: false });
      const 记 = e.记录(e.宿主);
      assert.equal(existsSync(join(记.路径, "admin", "stop-basis.json")), false);
      assert.equal(e.宿主.待核查执行().length, 1);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      代理服务.get = 原get;
      if (刷新) 刷新.还原();
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 摘除后停止依据返修：摘除后原消息短暂重现不得确认，无关消息变化不干扰", async t => {
  for (const [名, 目标, 是否清除] of [
    ["nextStep 重现后领取", "nextStep", true],
    ["nextTurn 重现后再移除", "nextTurn", true],
    ["nextTurn 重现后保留", "nextTurn", false],
  ]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }], nextStep: [{ id: "keep-step" }] });
    e.agent.inbox = 盒;
    let 刷新;
    try {
      const 投递 = await 开始未领取投递(e, 盒);
      刷新 = 拦截刷新(e);
      假时 = 5000;
      t.mock.timers.tick(5000);
      for (let i = 0; i < 30 && !刷新.已开始(); i++) await 时限事件循环();
      const 重现 = structuredClone(投递.原消息);
      盒[目标].push(重现);
      e.发("agent/inbox/spliced", { target: 目标 === "nextTurn" ? "next-turn" : "next-step", start: 盒[目标].length - 1, inserted: [重现] });
      if (是否清除) {
        盒[目标] = 盒[目标].filter(x => String(x?.id ?? "") !== 投递.原消息.id);
        e.发("agent/inbox/spliced", { target: 目标 === "nextTurn" ? "next-turn" : "next-step", start: 0, removedCount: 1, inserted: [] });
      } else {
        // 原消息确实留在队列中，仍不得确认停止。
        assert.ok(盒[目标].some(x => String(x?.id ?? "") === 投递.原消息.id));
      }
      刷新.放行(true);
      assert.deepEqual(await 取结果(投递.结果P, 名 + "未结束本地等待"), { ok: false });
      assert.deepEqual(记录.摘除, [投递.原消息.id]);
      const 记 = e.记录(e.宿主);
      assert.equal(existsSync(join(记.路径, "admin", "stop-basis.json")), false, 名 + "不得确认停止");
      if (!是否清除) assert.ok(盒[目标].some(x => String(x?.id ?? "") === 投递.原消息.id), 名 + "原消息仍保留");
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      if (刷新) 刷新.还原();
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
  // 无关消息插入和移除不阻止确认。
  {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }] });
    e.agent.inbox = 盒;
    let 刷新;
    try {
      const 投递 = await 开始未领取投递(e, 盒);
      刷新 = 拦截刷新(e);
      假时 = 5000;
      t.mock.timers.tick(5000);
      for (let i = 0; i < 30 && !刷新.已开始(); i++) await 时限事件循环();
      const 无关 = { id: "other-message", role: "user", content: [{ type: "text", text: "无关" }], source: { kind: "user" } };
      盒.nextTurn.push(无关);
      e.发("agent/inbox/spliced", { target: "next-turn", start: 盒.nextTurn.length - 1, inserted: [无关] });
      盒.nextTurn = 盒.nextTurn.filter(x => String(x?.id ?? "") !== "other-message");
      e.发("agent/inbox/spliced", { target: "next-turn", start: 0, removedCount: 1, inserted: [] });
      刷新.放行(true);
      const 记 = e.记录(e.宿主);
      assert.deepEqual(await 取结果(投递.结果P), { ok: true, value: { executionId: 记.id } });
      assert.equal(existsSync(join(记.路径, "admin", "stop-basis.json")), true, "无关消息不应阻止确认");
      断言未执行(e, 记);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      if (刷新) 刷新.还原();
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 摘除返修：原消息仍在待领取时无关助手消息不阻止摘除", async t => {
  for (const 场景 of ["截止前1毫秒", "截止时定时器未回调", "计时器与摘除微任务之间"]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }] });
    e.agent.inbox = 盒;
    try {
      const 投递 = await 开始未领取投递(e, 盒);
      if (场景 === "截止前1毫秒") {
        假时 = 4999;
        e.发("assistant/message", { turn: 4, message: { content: [{ type: "text", text: "无关助手" }] } });
        await 时限事件循环();
        假时 = 5000;
        t.mock.timers.tick(5000);
      } else if (场景 === "截止时定时器未回调") {
        假时 = 5000;
        e.发("assistant/message", { turn: 4, message: { content: [{ type: "text", text: "无关助手" }] } });
      } else {
        假时 = 5000;
        t.mock.timers.tick(5000);
        e.发("assistant/message", { turn: 4, message: { content: [{ type: "text", text: "无关助手" }] } });
      }
      const 记 = e.记录(e.宿主);
      assert.deepEqual(await 取结果(投递.结果P, 场景 + "未结束本地等待"), { ok: true, value: { executionId: 记.id } });
      assert.deepEqual(记录.摘除, [投递.原消息.id], 场景 + "应正常摘除");
      assert.equal(existsSync(join(记.路径, "admin", "stop-basis.json")), true, 场景 + "应保存停止依据");
      assert.ok(盒.nextTurn.some(x => x.id === "keep-next"));
      断言未执行(e, 记);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 已领取停止依据：同步回调经取消、中断结束、空闲和刷新确认后保存", async t => {
  const e = await 时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { 盒 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }] });
  e.agent.inbox = 盒;
  const 会话服务 = e.ctx.get("sessions");
  const 原flush = 会话服务.flush;
  const 取消记录 = [];
  let 空闲次数 = 0, 刷新次数 = 0;
  try {
    const 执行中 = await 开始挂起执行(e);
    await 等执行状态(e);
    const 记 = e.记录(e.宿主);
    会话服务.flush = async () => { 刷新次数 += 1; return true; };
    e.agent.whenIdle = async () => { 空闲次数 += 1; return undefined; };
    e.agent.cancel = (...参数) => {
      取消记录.push(参数);
      e.agent.status = "idle";
      e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
      return Promise.resolve();
    };
    假时 = 5000;
    t.mock.timers.tick(5000);
    const 结果 = await 取结果(执行中.结果);
    await 断言超时成功(e, 记, 结果, "同步停止依据");
    assert.equal(取消记录.length, 1);
    assert.deepEqual(取消记录[0][1], { keepInbox: true });
    assert.equal(空闲次数, 1);
    assert.equal(刷新次数, 1);
    const 管理 = join(记.路径, "admin");
    const 依据路径 = join(管理, "stop-basis.json");
    assert.ok(existsSync(依据路径), "同步中断与空闲刷新后应保存停止依据");
    const 依据 = JSON.parse(readFileSync(依据路径, "utf8"));
    const 状态 = 记.读("状态.json");
    assert.equal(依据.停止依据, "原轮次已中断");
    assert.equal(依据.停止确认, "已确认");
    assert.equal(依据.结束原因, "aborted");
    assert.equal(依据.已取消, true);
    assert.equal(依据.已确认停止, true);
    assert.equal(依据.已领取, true);
    assert.equal(依据.未开始执行, false);
    assert.equal(依据.轮次, 3);
    assert.equal(依据.领取时间, 状态.领取时间);
    assert.equal(依据.投递时间, 状态.投递时间);
    assert.equal(依据.空闲确认, "已完成");
    assert.equal(依据.刷新确认, true);
    assert.ok(existsSync(join(管理, "stop.json")));
    assert.equal(状态.状态, "超时");
    assert.equal(状态.阶段, "已结束");
    assert.equal(状态.拟定终态, "超时");
    assert.equal(状态.采集进度, "已采集");
    assert.equal(状态.采集代次, 1);
    assert.equal(existsSync(记.文件("证据.json")), true);
    assert.equal(existsSync(记.文件("证据凭证.json")), true);
    assert.deepEqual(e.宿主.待核查执行(), []);
    assert.equal(e.宿主.释放(e.ref), false);
    assert.match(e.检查().reason, /待确认事项/);
    assert.ok(盒.nextTurn.some(x => x.id === "keep-next"));
  } finally {
    会话服务.flush = 原flush;
    t.mock.timers.reset();
    性能.mock.restore();
  }
});

test("D7.1 已领取停止依据：异步中断结束和延迟空闲、刷新在共用时限内确认", async t => {
  const e = await 时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { 盒 } = 创建模拟收件箱();
  e.agent.inbox = 盒;
  const 会话服务 = e.ctx.get("sessions");
  const 原flush = 会话服务.flush;
  const 取消记录 = [];
  const 空闲 = Promise.withResolvers(), 刷新 = Promise.withResolvers();
  let 空闲次数 = 0, 刷新次数 = 0;
  try {
    const 执行中 = await 开始挂起执行(e);
    await 等执行状态(e);
    const 记 = e.记录(e.宿主);
    会话服务.flush = () => { 刷新次数 += 1; return 刷新.promise; };
    e.agent.whenIdle = () => { 空闲次数 += 1; e.agent.status = "idle"; return 空闲.promise; };
    e.agent.cancel = (...参数) => { 取消记录.push(参数); return Promise.resolve(); };
    假时 = 5000;
    t.mock.timers.tick(5000);
    for (let i = 0; i < 30 && !取消记录.length; i++) await 时限事件循环();
    assert.equal(取消记录.length, 1);
    假时 = 6000;
    e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
    for (let i = 0; i < 30 && !空闲次数; i++) await 时限事件循环();
    assert.equal(空闲次数, 1);
    假时 = 7000;
    空闲.resolve();
    for (let i = 0; i < 30 && !刷新次数; i++) await 时限事件循环();
    assert.equal(刷新次数, 1);
    假时 = 8000;
    刷新.resolve(true);
    const 结果 = await 取结果(执行中.结果);
    await 断言超时成功(e, 记, 结果, "异步停止依据");
    assert.ok(existsSync(join(记.路径, "admin", "stop-basis.json")), "异步证据齐备后应保存依据");
    assert.deepEqual(e.宿主.待核查执行(), []);
    assert.equal(e.宿主.释放(e.ref), false);
    assert.match(e.检查().reason, /待确认事项/);
  } finally {
    会话服务.flush = 原flush;
    t.mock.timers.reset();
    性能.mock.restore();
  }
});


test("D7.1 已领取停止依据：取消、中断结束、空闲和刷新共用5秒单调截止", async t => {
  const 场景们 = [
    ["取消调用跨过截止", "取消", 5000, false],
    ["中断结束4999", "结束", 4999, true],
    ["中断结束5000", "结束", 5000, false],
    ["中断结束5001", "结束", 5001, false],
    ["whenIdle跨过截止", "空闲", 5000, false],
    ["flush跨过截止", "刷新", 5000, false],
    ["各步累计4999", "累计", 4999, true],
    ["各步累计5000", "累计", 5000, false],
  ];
  for (const [名, 模式, 偏移, 应确认] of 场景们) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    const 取消记录 = [];
    let 空闲次数 = 0, 刷新次数 = 0;
    const 空闲 = Promise.withResolvers(), 刷新 = Promise.withResolvers();
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      会话服务.flush = () => { 刷新次数 += 1; return 刷新.promise; };
      e.agent.whenIdle = () => { 空闲次数 += 1; e.agent.status = "idle"; return 空闲.promise; };
      e.agent.cancel = (...参数) => {
        取消记录.push(参数);
        if (模式 === "取消") {
          假时 += 5000;
          e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        } else if (模式 !== "结束") {
          e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        }
        return Promise.resolve();
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      for (let i = 0; i < 30 && !取消记录.length; i++) await 时限事件循环();
      assert.equal(取消记录.length, 1, 名 + "应只取消一次");
      if (模式 === "取消") {
        // 取消调用同步跨过截止，后续不应再执行。
      } else if (模式 === "结束") {
        假时 = 5000 + 偏移;
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        for (let i = 0; i < 30 && !空闲次数; i++) await 时限事件循环();
        if (空闲次数) 空闲.resolve();
        for (let i = 0; i < 30 && !刷新次数; i++) await 时限事件循环();
        if (刷新次数) 刷新.resolve(true);
      } else if (模式 === "空闲") {
        for (let i = 0; i < 30 && !空闲次数; i++) await 时限事件循环();
        assert.equal(空闲次数, 1);
        假时 = 5000 + 偏移;
        空闲.resolve();
      } else if (模式 === "刷新") {
        for (let i = 0; i < 30 && !空闲次数; i++) await 时限事件循环();
        assert.equal(空闲次数, 1);
        假时 = 6000;
        空闲.resolve();
        for (let i = 0; i < 30 && !刷新次数; i++) await 时限事件循环();
        assert.equal(刷新次数, 1);
        假时 = 5000 + 偏移;
        刷新.resolve(true);
      } else {
        for (let i = 0; i < 30 && !空闲次数; i++) await 时限事件循环();
        assert.equal(空闲次数, 1);
        假时 = 8000;
        空闲.resolve();
        for (let i = 0; i < 30 && !刷新次数; i++) await 时限事件循环();
        assert.equal(刷新次数, 1);
        假时 = 5000 + 偏移;
        刷新.resolve(true);
      }
      const 结果 = await 取结果(执行中.结果, 名 + "未结束本地等待");
      assert.equal(existsSync(join(记.路径, "admin", "stop-basis.json")), 应确认, 名 + "确认结果");
      if (应确认) {
        await 断言超时成功(e, 记, 结果, 名);
      } else {
        assert.deepEqual(结果, { ok: false }, 名);
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1);
        assert.equal(e.宿主.核实结单(待[0]), false);
        assert.equal(e.宿主.释放(e.ref), false);
        assert.match(e.检查().reason, /待确认事项/);
      }
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 已领取停止依据：证据缺失、轮次冲突、身份或记录变化及迟到结果均不确认", async t => {
  const 模式们 = [
    "取消缺失", "取消抛错", "取消异步失败", "缺少中断结束", "结束原因错误", "结束轮次错误",
    "空闲拒绝", "空闲无承诺", "空闲悬挂", "刷新失败", "刷新抛错", "刷新悬挂迟到",
    "代理替换", "会话替换", "状态记录变化", "原消息重现", "新轮次冲突",
  ];
  for (const 模式 of 模式们) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒, 记录 } = 创建模拟收件箱({ nextTurn: [{ id: "keep-next" }] });
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    const 取消记录 = [];
    let 空闲次数 = 0, 刷新次数 = 0;
    let 空闲释放 = null, 刷新释放 = null;
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      if (模式 === "刷新失败") 会话服务.flush = async () => false;
      else if (模式 === "刷新抛错") 会话服务.flush = async () => { throw new Error("flush boom"); };
      else if (模式 === "刷新悬挂迟到") {
        会话服务.flush = () => {
          刷新次数 += 1;
          return new Promise(resolve => { 刷新释放 = resolve; });
        };
      } else 会话服务.flush = async () => true;
      if (模式 === "空闲拒绝") e.agent.whenIdle = async () => { throw new Error("idle boom"); };
      else if (模式 === "空闲无承诺") e.agent.whenIdle = () => undefined;
      else if (模式 === "空闲悬挂") {
        e.agent.whenIdle = () => {
          空闲次数 += 1;
          return new Promise(resolve => { 空闲释放 = resolve; });
        };
      } else if (模式 === "代理替换") {
        e.agent.whenIdle = async () => {
          e.agent.status = "idle";
          e.代理登记.当前 = {
            session: e.agent.session, status: "idle", whenIdle: async () => {}, followup: () => {},
            inbox: 盒,
          };
          return undefined;
        };
      } else if (模式 === "会话替换") {
        e.agent.whenIdle = async () => {
          e.agent.status = "idle";
          e.离开();
          e.上线(e.rows[0].header);
          return undefined;
        };
      } else if (模式 === "状态记录变化") {
        e.agent.whenIdle = async () => {
          e.agent.status = "idle";
          const 路径 = e.记录(e.宿主).文件("状态.json");
          const 状态 = JSON.parse(readFileSync(路径, "utf8"));
          writeFileSync(路径, JSON.stringify({ ...状态, 阶段: "已投递" }), "utf8");
          return undefined;
        };
      } else if (模式 === "原消息重现") {
        e.agent.whenIdle = async () => {
          e.agent.status = "idle";
          const 重现 = structuredClone(执行中.已收消息);
          盒.nextStep.push(重现);
          e.发("agent/inbox/spliced", { target: "next-step", start: 0, inserted: [重现] });
          return undefined;
        };
      } else if (模式 === "新轮次冲突") {
        e.agent.whenIdle = async () => {
          e.agent.status = "idle";
          e.发("turn/start", { turn: 4 });
          return undefined;
        };
      } else {
        e.agent.whenIdle = async () => { e.agent.status = "idle"; };
      }
      if (模式 === "取消缺失") {
        delete e.agent.cancel;
      } else if (模式 === "取消抛错") {
        e.agent.cancel = (...参数) => { 取消记录.push(参数); throw new Error("cancel boom"); };
      } else if (模式 === "取消异步失败") {
        e.agent.cancel = (...参数) => { 取消记录.push(参数); return Promise.reject(new Error("cancel async boom")); };
      } else {
        e.agent.cancel = (...参数) => {
          取消记录.push(参数);
          if (模式 === "缺少中断结束") return Promise.resolve();
          if (模式 === "结束原因错误") {
            e.发("turn/end", { turn: 3, reason: { kind: "completed" } });
            return Promise.resolve();
          }
          if (模式 === "结束轮次错误") {
            e.发("turn/end", { turn: 4, reason: { kind: "aborted" } });
            return Promise.resolve();
          }
          e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
          return Promise.resolve();
        };
      }
      假时 = 5000;
      t.mock.timers.tick(5000);
      if (模式 === "缺少中断结束") {
        for (let i = 0; i < 30 && !取消记录.length; i++) await 时限事件循环();
        for (let i = 0; i < 5; i++) await 时限事件循环();
        假时 = 10000;
        t.mock.timers.tick(5000);
        assert.deepEqual(await 取结果(执行中.结果, "缺少中断结束未结束本地等待"), { ok: false });
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        await 时限事件循环();
      } else if (模式 === "空闲悬挂") {
        for (let i = 0; i < 30 && !空闲次数; i++) await 时限事件循环();
        assert.equal(空闲次数, 1);
        假时 = 10000;
        t.mock.timers.tick(5000);
        assert.deepEqual(await 取结果(执行中.结果, "空闲悬挂未结束本地等待"), { ok: false });
        空闲释放?.();
        await 时限事件循环();
      } else if (模式 === "刷新悬挂迟到") {
        for (let i = 0; i < 30 && !刷新次数; i++) await 时限事件循环();
        assert.equal(刷新次数, 1);
        假时 = 10000;
        t.mock.timers.tick(5000);
        assert.deepEqual(await 取结果(执行中.结果, "刷新悬挂未结束本地等待"), { ok: false });
        刷新释放?.(true);
        await 时限事件循环();
      } else {
        assert.deepEqual(await 取结果(执行中.结果, 模式 + "未结束本地等待"), { ok: false });
      }
      if (模式 !== "取消缺失") assert.equal(取消记录.length, 1, 模式 + "取消次数");
      const 记 = e.记录(e.宿主);
      assert.equal(existsSync(join(记.路径, "admin", "stop-basis.json")), false, 模式 + "不得确认停止");
      assert.equal(existsSync(join(记.路径, "admin", "stop.json")), false);
      assert.notEqual(记.读("状态.json").状态, "已完成");
      assert.equal(existsSync(记.文件("证据.json")), false);
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1, 模式 + "应保留占位");
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 已领取停止依据返修：收件箱缺失或队列无法核实时不写入依据", async t => {
  const 场景们 = [
    ["正常", true], ["收件箱缺失", false], ["收件箱null", false],
    ["nextTurn缺失", false], ["nextStep缺失", false],
    ["nextTurn非数组", false], ["nextStep非数组", false],
    ["nextTurn读取异常", false], ["nextStep读取异常", false],
  ];
  for (const [场景, 应确认] of 场景们) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    const 取消记录 = [];
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      会话服务.flush = async () => true;
      e.agent.whenIdle = async () => { e.agent.status = "idle"; };
      e.agent.cancel = (...参数) => {
        取消记录.push(参数);
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      if (场景 === "正常") e.agent.inbox = 创建模拟收件箱().盒;
      else if (场景 === "收件箱缺失") delete e.agent.inbox;
      else if (场景 === "收件箱null") e.agent.inbox = null;
      else if (场景 === "nextTurn缺失") e.agent.inbox = { nextStep: [] };
      else if (场景 === "nextStep缺失") e.agent.inbox = { nextTurn: [] };
      else if (场景 === "nextTurn非数组") e.agent.inbox = { nextTurn: null, nextStep: [] };
      else if (场景 === "nextStep非数组") e.agent.inbox = { nextTurn: [], nextStep: "bad" };
      else if (场景 === "nextTurn读取异常") {
        const 盒 = { nextStep: [] };
        Object.defineProperty(盒, "nextTurn", { configurable: true, get() { throw new Error("nextTurn boom"); } });
        e.agent.inbox = 盒;
      } else {
        const 盒 = { nextTurn: [] };
        Object.defineProperty(盒, "nextStep", { configurable: true, get() { throw new Error("nextStep boom"); } });
        e.agent.inbox = 盒;
      }
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 结果 = await 取结果(执行中.结果, 场景 + "未结束本地等待");
      assert.equal(取消记录.length, 1);
      assert.equal(existsSync(join(记.路径, "admin", "stop-basis.json")), 应确认, 场景 + "确认结果");
      if (应确认) {
        await 断言超时成功(e, 记, 结果, 场景);
      } else {
        assert.deepEqual(结果, { ok: false }, 场景);
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1);
        assert.equal(e.宿主.核实结单(待[0]), false);
        assert.equal(e.宿主.释放(e.ref), false);
        assert.match(e.检查().reason, /待确认事项/);
      }
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 已领取停止依据返修：whenIdle 后和 flush 后均须核实同一登记代理 idle", async t => {
  const 场景们 = [
    ["正常", true],
    ["whenIdle后仍运行", false],
    ["whenIdle后状态缺失", false],
    ["whenIdle后读取异常", false],
    ["flush后重新运行", false],
    ["flush后状态缺失", false],
    ["flush后读取异常", false],
  ];
  for (const [场景, 应确认] of 场景们) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 盒 = 创建模拟收件箱().盒;
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    let 刷新次数 = 0;
    let 原状态描述 = null;
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      原状态描述 = Object.getOwnPropertyDescriptor(e.agent, "status");
      e.agent.cancel = (...参数) => {
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      if (场景 === "正常") e.agent.whenIdle = async () => { e.agent.status = "idle"; };
      else if (场景 === "whenIdle后仍运行") e.agent.whenIdle = async () => {};
      else if (场景 === "whenIdle后状态缺失") e.agent.whenIdle = async () => { delete e.agent.status; };
      else if (场景 === "whenIdle后读取异常") {
        e.agent.whenIdle = async () => {
          Object.defineProperty(e.agent, "status", {
            configurable: true, get() { throw new Error("status boom"); },
          });
        };
      } else if (场景 === "flush后重新运行") {
        e.agent.whenIdle = async () => { e.agent.status = "idle"; };
      } else if (场景 === "flush后状态缺失") {
        e.agent.whenIdle = async () => { e.agent.status = "idle"; };
      } else {
        e.agent.whenIdle = async () => { e.agent.status = "idle"; };
      }
      if (场景 === "flush后重新运行") {
        会话服务.flush = async () => { 刷新次数 += 1; e.agent.status = "running"; return true; };
      } else if (场景 === "flush后状态缺失") {
        会话服务.flush = async () => { 刷新次数 += 1; delete e.agent.status; return true; };
      } else if (场景 === "flush后读取异常") {
        会话服务.flush = async () => {
          刷新次数 += 1;
          Object.defineProperty(e.agent, "status", {
            configurable: true, get() { throw new Error("status flush boom"); },
          });
          return true;
        };
      } else {
        会话服务.flush = async () => { 刷新次数 += 1; return true; };
      }
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 结果 = await 取结果(执行中.结果, 场景 + "未结束本地等待");
      assert.equal(existsSync(join(记.路径, "admin", "stop-basis.json")), 应确认, 场景 + "确认结果");
      if (场景 === "whenIdle后仍运行" || 场景 === "whenIdle后状态缺失" || 场景 === "whenIdle后读取异常") {
        assert.equal(刷新次数, 0, 场景 + "不应进入刷新");
      }
      if (应确认) {
        await 断言超时成功(e, 记, 结果, 场景);
      } else {
        assert.deepEqual(结果, { ok: false }, 场景);
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1);
        assert.equal(e.宿主.核实结单(待[0]), false);
        assert.equal(e.宿主.释放(e.ref), false);
        assert.match(e.检查().reason, /待确认事项/);
      }
    } finally {
      if (原状态描述) Object.defineProperty(e.agent, "status", 原状态描述);
      else delete e.agent.status;
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 已领取停止依据返修：取消与 whenIdle 在超时或冲突后拒绝承诺不泄漏", async t => {
  for (const 场景 of ["取消超时拒绝", "取消冲突拒绝", "空闲超时拒绝", "空闲冲突拒绝"]) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 盒 = 创建模拟收件箱().盒;
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    const 取消记录 = [];
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      会话服务.flush = async () => true;
      if (场景 === "取消超时拒绝") {
        e.agent.whenIdle = async () => { e.agent.status = "idle"; };
        e.agent.cancel = (...参数) => {
          取消记录.push(参数);
          假时 += 5000;
          return Promise.reject(new Error("cancel reject after deadline"));
        };
      } else if (场景 === "取消冲突拒绝") {
        e.agent.whenIdle = async () => { e.agent.status = "idle"; };
        e.agent.cancel = (...参数) => {
          取消记录.push(参数);
          e.发("turn/start", { turn: 4 });
          return Promise.reject(new Error("cancel reject after conflict"));
        };
      } else if (场景 === "空闲超时拒绝") {
        e.agent.cancel = (...参数) => {
          取消记录.push(参数);
          e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
          return Promise.resolve();
        };
        e.agent.whenIdle = () => {
          假时 += 5000;
          return Promise.reject(new Error("whenIdle reject after deadline"));
        };
      } else {
        e.agent.cancel = (...参数) => {
          取消记录.push(参数);
          e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
          return Promise.resolve();
        };
        e.agent.whenIdle = () => {
          e.发("turn/start", { turn: 4 });
          return Promise.reject(new Error("whenIdle reject after conflict"));
        };
      }
      假时 = 5000;
      t.mock.timers.tick(5000);
      assert.deepEqual(await 取结果(执行中.结果, 场景 + "未结束本地等待"), { ok: false });
      for (let i = 0; i < 10; i++) await 时限事件循环();
      assert.equal(取消记录.length, 1);
      const 记 = e.记录(e.宿主);
      assert.equal(existsSync(join(记.路径, "admin", "stop-basis.json")), false, 场景 + "不得确认停止");
      assert.equal(existsSync(join(记.路径, "admin", "stop.json")), false);
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 超时首次采证：确认中断后保存第1代原始交付并发布超时终态、核验释放", async t => {
  const e = await 时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { 盒 } = 创建模拟收件箱();
  e.agent.inbox = 盒;
  const 会话服务 = e.ctx.get("sessions");
  const 原flush = 会话服务.flush;
  const 取消记录 = [];
  const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
  let 空闲次数 = 0, 刷新次数 = 0;
  try {
    const 执行中 = await 开始挂起执行(e);
    await 等执行状态(e);
    const 记 = e.记录(e.宿主);
    writeFileSync(join(e.worktree, "sample.txt"), "超时改动\n");
    writeFileSync(join(e.worktree, "新增.txt"), "新增内容\n");
    会话服务.flush = async () => { 刷新次数 += 1; return true; };
    e.agent.whenIdle = async () => { 空闲次数 += 1; e.agent.status = "idle"; return undefined; };
    e.agent.cancel = (...参数) => {
      取消记录.push(参数);
      e.agent.status = "idle";
      e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
      return Promise.resolve();
    };
    假时 = 5000;
    t.mock.timers.tick(5000);
    const 结果 = await 取结果(执行中.结果);
    await 断言超时成功(e, 记, 结果, "确认中断");
    const 管理 = join(记.路径, "admin");
    const 状态 = 记.读("状态.json");
    const 证据 = 记.读("证据.json");
    const 凭证 = 记.读("证据凭证.json");
    const 基线 = 记.读("基线.json");
    const 恢复 = 记.读("恢复.json");
    const 交付 = readFileSync(记.文件("diff.txt"), "utf8");
    const 账目录 = join(管理, "采集账本");
    const 账文件们 = readdirSync(账目录);
    assert.equal(账文件们.length, 1);
    const 账 = JSON.parse(readFileSync(join(账目录, 账文件们[0]), "utf8"));
    assert.equal(状态.状态, "超时");
    assert.equal(状态.阶段, "已结束");
    assert.equal(状态.拟定终态, "超时");
    assert.equal(状态.收敛状态, "已收敛");
    assert.equal(状态.工作区可接单, true);
    assert.equal(状态.需要人工核查, false);
    assert.equal(状态.采集进度, "已采集");
    assert.equal(状态.采集代次, 1);
    assert.equal(状态.证据摘要, 证据.diff摘要);
    assert.equal(状态.证据字节, 证据.diff字节);
    assert.equal(状态.采集时间, 证据.时间);
    assert.ok(状态.结束时间);
    assert.equal(证据.编号, 记.id);
    assert.equal(证据.执行ID, 记.id);
    assert.equal(证据.执行生命周期, 恢复.life);
    assert.equal(规范化路径(证据.工作区), 规范化路径(e.worktree));
    assert.equal(证据.分支, 基线.分支);
    assert.equal(证据.startSha, 基线.startSha);
    assert.equal(证据.采集代次, 1);
    assert.notEqual(证据.补采, true);
    assert.equal(证据.证据完整, true);
    assert.equal(凭证.采集代次, 1);
    assert.equal(凭证.执行ID, 记.id);
    assert.notEqual(凭证.补采, true);
    assert.equal(账.最近代次, 1);
    assert.equal(账.条们.length, 1);
    assert.equal(账.条们[0].代次, 1);
    assert.equal(账.条们[0].摘要, 证据.diff摘要);
    assert.equal(账.条们[0].字节, 证据.diff字节);
    assert.equal(账.条们[0].完整, true);
    assert.equal(账.条们[0].补采, false);
    assert.match(交付, /超时改动/);
    assert.match(交付, /未跟踪文件/);
    assert.equal(证据.未跟踪数, 1);
    assert.equal(证据.交付记录, 记.文件("diff.txt"));
    assert.equal(证据.收敛, "已收敛");
    assert.ok(existsSync(join(管理, "stop-basis.json")));
    assert.ok(existsSync(join(管理, "stop.json")));
    for (const 名 of ["采集意图", "采集暂存"]) {
      const 目录 = join(管理, 名);
      if (existsSync(目录)) assert.deepEqual(readdirSync(目录), [], 名 + "应清空");
    }
    const 取消前 = { 证据: readFileSync(记.文件("证据.json"), "utf8"), 账: readFileSync(join(账目录, 账文件们[0]), "utf8") };
    e.发("assistant/message", { turn: 3, message: { content: [{ type: "text", text: "迟到" }] } });
    e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
    假时 = 12000;
    t.mock.timers.tick(5000);
    await 时限事件循环();
    assert.equal(取消记录.length, 1);
    assert.equal(空闲次数, 1);
    assert.equal(刷新次数, 1);
    assert.equal(readFileSync(记.文件("证据.json"), "utf8"), 取消前.证据);
    assert.equal(readFileSync(join(账目录, 账文件们[0]), "utf8"), 取消前.账);
    assert.deepEqual(e.宿主.待核查执行(), []);
    assert.equal(协调.读锁(工作树键).状态, "不存在");
    assert.equal(协调.读锁("session:" + e.a).状态, "好");
    assert.equal(记.读("状态.json").状态, "超时");
    assert.equal(记.读("状态.json").阶段, "已结束");
    assert.equal(readFileSync(记.文件("证据.json"), "utf8"), 取消前.证据);
    assert.equal(readFileSync(join(账目录, 账文件们[0]), "utf8"), 取消前.账);
    await e.宿主.关闭();
    const 新 = await e.打开();
    assert.deepEqual(新.宿主.待核查执行(), []);
    assert.equal(协调.读锁(工作树键).状态, "不存在");
    assert.equal(readFileSync(记.文件("证据.json"), "utf8"), 取消前.证据);
    assert.equal(readFileSync(join(账目录, 账文件们[0]), "utf8"), 取消前.账);
    assert.ok(existsSync(join(管理, "stop.json")));
  } finally {
    会话服务.flush = 原flush;
    t.mock.timers.reset();
    性能.mock.restore();
  }
});

test("D7.1 超时首次采证：无改动也发布第1代原始交付与超时终态并核验释放", async t => {
  const e = await 时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { 盒 } = 创建模拟收件箱();
  e.agent.inbox = 盒;
  const 会话服务 = e.ctx.get("sessions");
  const 原flush = 会话服务.flush;
  const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
  try {
    const 执行中 = await 开始挂起执行(e);
    await 等执行状态(e);
    const 记 = e.记录(e.宿主);
    会话服务.flush = async () => true;
    e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
    e.agent.cancel = () => {
      e.agent.status = "idle";
      e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
      return Promise.resolve();
    };
    假时 = 5000;
    t.mock.timers.tick(5000);
    const 结果 = await 取结果(执行中.结果);
    await 断言超时成功(e, 记, 结果, "无改动");
    const 管理 = join(记.路径, "admin");
    const 状态 = 记.读("状态.json");
    const 证据 = 记.读("证据.json");
    const 凭证 = 记.读("证据凭证.json");
    const 基线 = 记.读("基线.json");
    const 交付 = readFileSync(记.文件("diff.txt"), "utf8");
    assert.equal(状态.状态, "超时");
    assert.equal(状态.阶段, "已结束");
    assert.equal(状态.拟定终态, "超时");
    assert.equal(状态.采集进度, "已采集");
    assert.equal(状态.采集代次, 1);
    assert.equal(基线.起始脏, false);
    assert.equal(证据.起始脏, false);
    assert.equal(证据.提交数, 0);
    assert.equal(证据.未跟踪数, 0);
    assert.equal(证据.证据完整, true);
    assert.equal(证据.采集代次, 1);
    assert.equal(凭证.采集代次, 1);
    assert.equal(Buffer.byteLength(交付, "utf8"), 证据.diff字节);
    assert.equal(createHash("sha256").update(交付, "utf8").digest("hex"), 证据.diff摘要);
    assert.equal(existsSync(join(管理, "stop-basis.json")), true);
    assert.equal(existsSync(join(管理, "stop.json")), true);
    assert.deepEqual(e.宿主.待核查执行(), []);
    assert.equal(协调.读锁(工作树键).状态, "不存在");
    assert.equal(协调.读锁("session:" + e.a).状态, "好");
    assert.match(e.检查().reason, /待确认事项/);
  } finally {
    会话服务.flush = 原flush;
    t.mock.timers.reset();
    性能.mock.restore();
  }
});

test("D7.1 超时首次采证：停止依据写入或重读异常时不采证并保留待核查", async t => {
  for (const 场景 of ["写入失败", "重读失败"]) {
    const e = await 时限环境(t, {
      taskTimeoutMs: 5000,
      ...(场景 === "重读失败" && {
        故障注入: x => x.操作 === "读管理" && String(x.路径).endsWith("stop-basis.json"),
      }),
    });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      const 管理 = join(记.路径, "admin");
      if (场景 === "写入失败") mkdirSync(join(管理, "stop-basis.json"));
      writeFileSync(join(e.worktree, "sample.txt"), "不应采证\n");
      会话服务.flush = async () => true;
      e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
      e.agent.cancel = () => {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      assert.deepEqual(await 取结果(执行中.结果), { ok: false });
      const 状态 = 记.读("状态.json");
      assert.equal(状态.状态, "执行中");
      assert.equal(状态.阶段, "等待核查");
      assert.equal(状态.需要人工核查, true);
      assert.equal(状态.拟定终态, "超时");
      assert.equal(existsSync(记.文件("证据.json")), false);
      assert.equal(existsSync(记.文件("证据凭证.json")), false);
      assert.equal(existsSync(记.文件("diff.txt")), false);
      const 账目录 = join(管理, "采集账本");
      if (existsSync(账目录)) assert.deepEqual(readdirSync(账目录), []);
      for (const 名 of ["采集意图", "采集暂存"]) {
        const 目录 = join(管理, 名);
        if (existsSync(目录)) assert.deepEqual(readdirSync(目录), []);
      }
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.equal(协调.读锁(工作树键).状态, "好");
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 超时首次采证：采集写盘失败保留待核查，重复触发与重启均不续采", async t => {
  for (const 场景 of ["写凭证失败", "写账本失败", "写交付失败", "写状态失败"]) {
    let 记环境 = null, 交付故障已注入 = false;
    const 注入 = x => {
      if (场景 === "写交付失败" && !交付故障已注入 && 记环境 &&
          x.操作 === "写状态" && x.阶段 === "采集证据" && x.采集进度 === null) {
        交付故障已注入 = true;
        mkdirSync(记环境.文件("diff.txt"));
      }
      if (场景 === "写凭证失败" && x.操作 === "写凭证") return true;
      if (场景 === "写账本失败" && x.操作 === "写账本") return true;
      if (场景 === "写状态失败" && x.操作 === "写状态" && x.阶段 === "采集证据" && x.采集进度 === null) return true;
      return false;
    };
    const e = await 时限环境(t, { taskTimeoutMs: 5000, 故障注入: 注入 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      记环境 = 记;
      const 管理 = join(记.路径, "admin");
      writeFileSync(join(e.worktree, "sample.txt"), "采证失败前改动\n");
      会话服务.flush = async () => true;
      e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
      e.agent.cancel = () => {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      assert.deepEqual(await 取结果(执行中.结果), { ok: false });
      const 状态 = 记.读("状态.json");
      assert.equal(状态.状态, "执行中");
      assert.equal(状态.阶段, "等待核查");
      assert.equal(状态.需要人工核查, true);
      assert.equal(状态.拟定终态, "超时");
      assert.notEqual(状态.采集进度, "已采集");
      assert.equal(existsSync(join(管理, "stop-basis.json")), true);
      assert.equal(existsSync(join(管理, "stop.json")), false);
      const 账目录 = join(管理, "采集账本");
      const 账前 = existsSync(账目录) ? readdirSync(账目录) : [];
      assert.equal(账前.length, 0, 场景 + "不应提交账本");
      if (场景 === "写凭证失败" || 场景 === "写账本失败") {
        assert.equal(existsSync(记.文件("证据.json")), true);
        assert.equal(existsSync(记.文件("diff.txt")), true);
        assert.equal(existsSync(记.文件("证据凭证.json")), 场景 === "写账本失败");
        const 意图目录 = join(管理, "采集意图"), 暂存目录 = join(管理, "采集暂存");
        assert.equal(existsSync(意图目录) ? readdirSync(意图目录).length : 0, 1, 场景 + "应保留意图");
        assert.ok((existsSync(暂存目录) ? readdirSync(暂存目录).length : 0) >= 1, 场景 + "应保留暂存");
      } else if (场景 === "写交付失败") {
        assert.equal(existsSync(记.文件("diff.txt")), true);
        assert.equal(existsSync(记.文件("证据凭证.json")), false);
        assert.equal(existsSync(记.文件("证据.json")), false);
        const 意图目录 = join(管理, "采集意图"), 暂存目录 = join(管理, "采集暂存");
        assert.equal(existsSync(意图目录) ? readdirSync(意图目录).length : 0, 1);
        assert.ok((existsSync(暂存目录) ? readdirSync(暂存目录).length : 0) >= 1);
      } else {
        assert.equal(existsSync(记.文件("证据.json")), false);
        assert.equal(existsSync(记.文件("diff.txt")), false);
        assert.equal(existsSync(记.文件("证据凭证.json")), false);
      }
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.equal(协调.读锁(工作树键).状态, "好");
      assert.match(e.检查().reason, /待确认事项/);
      e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
      假时 = 12000;
      t.mock.timers.tick(5000);
      await 时限事件循环();
      assert.equal(existsSync(join(管理, "stop.json")), false);
      assert.equal(existsSync(账目录) ? readdirSync(账目录).length : 0, 0);
      if (场景 === "写凭证失败") {
        const 证据前 = readFileSync(记.文件("证据.json"), "utf8");
        const 意图前 = readdirSync(join(管理, "采集意图"));
        await e.宿主.关闭();
        const 新 = await e.打开();
        const 待2 = 新.宿主.待核查执行();
        assert.equal(待2.length, 1);
        assert.equal(新.宿主.核实结单(待2[0]), false);
        assert.equal(新.宿主.释放(e.ref), false);
        assert.equal(协调.读锁(工作树键).状态, "好");
        assert.equal(readFileSync(记.文件("证据.json"), "utf8"), 证据前);
        assert.deepEqual(readdirSync(join(管理, "采集意图")), 意图前);
        assert.equal(existsSync(记.文件("证据凭证.json")), false);
        assert.equal(existsSync(账目录) ? readdirSync(账目录).length : 0, 0);
        assert.equal(记.读("状态.json").阶段, "等待核查");
        assert.match(e.检查().reason, /待确认事项/);
      }
      if (场景 === "写状态失败") {
        await e.宿主.关闭();
        const 新 = await e.打开();
        const 待2 = 新.宿主.待核查执行();
        assert.equal(待2.length, 1);
        assert.equal(新.宿主.核实结单(待2[0]), false);
        assert.equal(新.宿主.释放(e.ref), false);
        assert.equal(协调.读锁(工作树键).状态, "好");
        assert.equal(existsSync(join(管理, "stop-basis.json")), true);
        assert.equal(existsSync(记.文件("证据.json")), false);
        assert.equal(existsSync(记.文件("diff.txt")), false);
        assert.equal(existsSync(记.文件("证据凭证.json")), false);
        assert.equal(existsSync(账目录) ? readdirSync(账目录).length : 0, 0);
        assert.equal(记.读("状态.json").阶段, "等待核查");
        assert.match(e.检查().reason, /待确认事项/);
      }
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 超时首次采证返修：采集中范围、停止依据和时间变化不得入账，失锁停止写入", async t => {
  const 场景们 = [
    { 名: "正常首采对照", 触发: null, 应入账: true },
    { 名: "意图后切换分支", 触发: "读管理", 动作: "切分支", 失锁: false },
    { 名: "意图后替换会话锁", 触发: "读管理", 动作: "换会话锁", 失锁: true },
    { 名: "意图后替换工作树锁", 触发: "读管理", 动作: "换工作树锁", 失锁: true },
    { 名: "意图后改变停止依据", 触发: "读管理", 动作: "改依据", 失锁: false },
    { 名: "意图后改变领取时间", 触发: "读管理", 动作: "改领取时间", 失锁: false },
    { 名: "意图后改变投递时间", 触发: "读管理", 动作: "改投递时间", 失锁: false },
    { 名: "意图后改变基线", 触发: "读管理", 动作: "改基线", 失锁: false },
    { 名: "意图后原消息重现", 触发: "读管理", 动作: "消息重现", 失锁: false },
    { 名: "意图后轮次冲突", 触发: "读管理", 动作: "轮次冲突", 失锁: false },
    { 名: "Git返回后切换分支", 触发: "写凭证", 动作: "切分支", 失锁: false, 阶段: "发布前" },
    { 名: "入账前换工作树锁", 触发: "写账本", 动作: "换工作树锁", 失锁: true, 阶段: "入账前" },
  ];
  for (const 场景 of 场景们) {
    let 触发动作 = null, 触发条件 = null, 触发已做 = false, 动作异常 = null;
    const 注入 = x => {
      if (触发已做 || !触发条件 || !触发动作 || !触发条件(x)) return false;
      触发已做 = true;
      try { 触发动作(x); } catch (e) { 动作异常 = e; }
      return false;
    };
    const e = await 时限环境(t, { taskTimeoutMs: 5000, 故障注入: 注入 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      const 管理 = join(记.路径, "admin");
      const 意图目录 = join(管理, "采集意图");
      const 协调 = 取协调器(e.协调目录);
      const 会话键 = "session:" + e.a;
      const 工作树键 = "worktree:" + 规范化路径(e.worktree);
      const 有意图 = () => {
        try {
          return existsSync(意图目录) && readdirSync(意图目录).some(n => !n.startsWith(".") && n.endsWith(".json"));
        } catch { return false; }
      };
      const 替换锁 = 键 => {
        const 读 = 协调.读锁(键);
        if (读.状态 !== "好") throw new Error("锁不存在：" + 键);
        const 旧 = 读.值;
        if (!协调.释放锁(键, 旧.令牌)) throw new Error("释放锁失败");
        const 新 = 协调.尝试取锁(键, { 编号: 旧.编号 });
        if (!新.ok) throw new Error("替换锁失败");
      };
      const 切分支 = () => {
        e.git("checkout", "-b", "other");
        writeFileSync(join(e.worktree, "branch-change.txt"), "新分支改动\n");
      };
      const 改状态时间 = 字段 => {
        const 路径 = 记.文件("状态.json");
        const 原 = JSON.parse(readFileSync(路径, "utf8"));
        const 新时间 = new Date(Date.parse(原[字段]) + 1000).toISOString();
        writeFileSync(路径, JSON.stringify({ ...原, [字段]: 新时间 }), "utf8");
      };
      writeFileSync(join(e.worktree, "sample.txt"), "原始交付改动\n");
      if (场景.触发) {
        if (场景.触发 === "读管理") {
          触发条件 = x => x.操作 === "读管理" && 有意图();
        } else {
          触发条件 = x => x.操作 === 场景.触发;
        }
        if (场景.动作 === "切分支") 触发动作 = 切分支;
        else if (场景.动作 === "换会话锁") 触发动作 = () => 替换锁(会话键);
        else if (场景.动作 === "换工作树锁") 触发动作 = () => 替换锁(工作树键);
        else if (场景.动作 === "改依据") {
          触发动作 = () => {
            const 路径 = join(管理, "stop-basis.json");
            const 原 = JSON.parse(readFileSync(路径, "utf8"));
            writeFileSync(路径, JSON.stringify({ ...原, 消息ID: "other-message-id" }), "utf8");
          };
        } else if (场景.动作 === "改领取时间") 触发动作 = () => 改状态时间("领取时间");
        else if (场景.动作 === "改投递时间") 触发动作 = () => 改状态时间("投递时间");
        else if (场景.动作 === "改基线") {
          触发动作 = () => {
            const 路径 = 记.文件("基线.json");
            const 原 = JSON.parse(readFileSync(路径, "utf8"));
            writeFileSync(路径, JSON.stringify({ ...原, 分支: "other" }), "utf8");
          };
        } else if (场景.动作 === "消息重现") {
          触发动作 = () => {
            const 重现 = structuredClone(执行中.已收消息);
            盒.nextTurn.push(重现);
            e.发("agent/inbox/spliced", { target: "next-turn", start: 盒.nextTurn.length - 1, inserted: [重现] });
          };
        } else if (场景.动作 === "轮次冲突") {
          触发动作 = () => e.发("turn/start", { turn: 4 });
        }
      }
      会话服务.flush = async () => true;
      e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
      e.agent.cancel = () => {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 结果 = await 取结果(执行中.结果, 场景.名 + "未结束本地等待");
      assert.equal(动作异常, null, 场景.名 + "注入动作异常");
      if (场景.触发) assert.equal(触发已做, true, 场景.名 + "未触发变化");
      const 状态 = 记.读("状态.json");
      const 账目录 = join(管理, "采集账本");
      const 账文件们 = existsSync(账目录) ? readdirSync(账目录) : [];
      const 凭证路径 = 记.文件("证据凭证.json");
      const 证据路径 = 记.文件("证据.json");
      const 交付路径 = 记.文件("diff.txt");
      const 意图文件们 = existsSync(意图目录) ? readdirSync(意图目录) : [];
      const 暂存目录 = join(管理, "采集暂存");
      if (场景.应入账) {
        await 断言超时成功(e, 记, 结果, 场景.名);
        assert.equal(账文件们.length, 1);
        assert.equal(existsSync(证据路径), true);
        assert.equal(existsSync(凭证路径), true);
        assert.equal(状态.状态, "超时");
        assert.equal(状态.阶段, "已结束");
        assert.equal(状态.采集进度, "已采集");
        assert.equal(状态.采集代次, 1);
        assert.equal(状态.拟定终态, "超时");
        assert.equal(意图文件们.length, 0);
        assert.equal(existsSync(join(管理, "stop.json")), true);
      } else {
        assert.deepEqual(结果, { ok: false }, 场景.名 + "必须拒绝");
        assert.equal(账文件们.length, 0, 场景.名 + "不得提交账本");
        assert.ok(!existsSync(join(管理, "stop.json")), 场景.名 + "不得发布终态");
        if (场景.失锁) {
          if (场景.阶段 === "入账前") {
            assert.equal(existsSync(证据路径), true);
            assert.equal(existsSync(交付路径), true);
            assert.equal(existsSync(凭证路径), true);
            assert.equal(状态.阶段, "采集证据");
            assert.notEqual(状态.采集进度, "已采集");
            assert.ok((existsSync(暂存目录) ? readdirSync(暂存目录).length : 0) >= 1);
          } else {
            assert.equal(existsSync(证据路径), false);
            assert.equal(existsSync(交付路径), false);
            assert.equal(existsSync(凭证路径), false);
            assert.equal(状态.阶段, "采集证据");
            assert.notEqual(状态.需要人工核查, true, 场景.名 + "失锁后不应再写等待核查");
          }
          assert.ok(意图文件们.length >= 1, 场景.名 + "应保留采集意图");
          assert.equal(协调.读锁(会话键).状态 === "好" || 协调.读锁(工作树键).状态 === "好", true);
        } else {
          assert.equal(状态.阶段, "等待核查", 场景.名 + "应保留待核查");
          assert.equal(状态.需要人工核查, true);
          assert.equal(状态.拟定终态, "超时");
          assert.notEqual(状态.采集进度, "已采集", 场景.名 + "不得标记已采集");
          assert.ok(意图文件们.length >= 1, 场景.名 + "不得清除采集意图");
          if (场景.阶段 === "发布前") {
            assert.equal(existsSync(交付路径), true);
            assert.equal(existsSync(证据路径), true);
            assert.equal(existsSync(凭证路径), false);
            assert.ok((existsSync(暂存目录) ? readdirSync(暂存目录).length : 0) >= 1);
          } else {
            assert.equal(existsSync(交付路径), false);
            assert.equal(existsSync(证据路径), false);
            assert.equal(existsSync(凭证路径), false);
            assert.equal(existsSync(暂存目录) ? readdirSync(暂存目录).length : 0, 0);
          }
        }
        assert.equal(状态.状态, "执行中");
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1, 场景.名 + "应保留占位");
        assert.equal(e.宿主.核实结单(待[0]), false);
        assert.equal(e.宿主.释放(e.ref), false);
        assert.match(e.检查().reason, /待确认事项/);
      }
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 超时首次采证第二次返修：原子替换重试期间资格变化不得提交，正常重试成功", async t => {
  const 原link = fs.linkSync;
  const 控制 = {
    启用: false, 目标: null, 场景: "", 次数: 0, 首次失败: false, 动作异常: null,
    协调: null, 会话键: null, 工作树键: null, 工作树: null,
    停止依据: null, 状态: null, 基线: null,
  };
  const 换锁 = 键 => {
    const 读 = 控制.协调.读锁(键);
    if (读.状态 !== "好") throw new Error("锁不存在：" + 键);
    const 旧 = 读.值;
    if (!控制.协调.释放锁(键, 旧.令牌)) throw new Error("释放锁失败");
    if (!控制.协调.尝试取锁(键, { 编号: 旧.编号 }).ok) throw new Error("取锁失败");
  };
  const 改状态时间 = 字段 => {
    const 原 = JSON.parse(readFileSync(控制.状态, "utf8"));
    const 新时间 = new Date(Date.parse(原[字段]) + 1000).toISOString();
    writeFileSync(控制.状态, JSON.stringify({ ...原, [字段]: 新时间 }, null, 2));
  };
  fs.linkSync = (从, 到) => {
    if (!控制.启用) return 原link(从, 到);
    if (!控制.目标 || 规范化路径(到) !== 控制.目标) return 原link(从, 到);
    控制.次数 += 1;
    if (控制.次数 === 1) {
      fs.mkdirSync(到);
      try {
        return 原link(从, 到);
      } catch (err) {
        控制.首次失败 = true;
        try {
          fs.rmdirSync(到);
          if (控制.场景 === "重试期间换会话锁") 换锁(控制.会话键);
          else if (控制.场景 === "重试期间换工作树锁") 换锁(控制.工作树键);
          else if (控制.场景 === "重试期间切分支") {
            execFileSync("git", ["-C", 控制.工作树, "checkout", "-b", "other"], { windowsHide: true, stdio: "pipe" });
            writeFileSync(join(控制.工作树, "branch-change.txt"), "新分支改动\n");
          } else if (控制.场景 === "重试期间改停止依据") {
            const 原 = JSON.parse(readFileSync(控制.停止依据, "utf8"));
            writeFileSync(控制.停止依据, JSON.stringify({ ...原, 消息ID: "other-message-id" }, null, 2));
          } else if (控制.场景 === "重试期间改领取时间") 改状态时间("领取时间");
          else if (控制.场景 === "重试期间改基线") {
            const 原 = JSON.parse(readFileSync(控制.基线, "utf8"));
            writeFileSync(控制.基线, JSON.stringify({ ...原, 分支: "other" }, null, 2));
          }
        } catch (e2) { 控制.动作异常 = e2; }
        throw err;
      }
    }
    return 原link(从, 到);
  };
  syncBuiltinESMExports();
  const 场景们 = [
    "正常重试对照", "重试期间换会话锁", "重试期间换工作树锁", "重试期间切分支",
    "重试期间改停止依据", "重试期间改领取时间", "重试期间改基线",
  ];
  try {
    for (const 场景 of 场景们) {
      Object.assign(控制, {
        启用: false, 目标: null, 场景, 次数: 0, 首次失败: false, 动作异常: null,
        协调: null, 会话键: null, 工作树键: null, 工作树: null,
        停止依据: null, 状态: null, 基线: null,
      });
      const e = await 时限环境(t, { taskTimeoutMs: 5000 });
      let 假时 = 0;
      const 性能 = t.mock.method(performance, "now", () => 假时);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const { 盒 } = 创建模拟收件箱();
      e.agent.inbox = 盒;
      const 会话服务 = e.ctx.get("sessions");
      const 原flush = 会话服务.flush;
      try {
        const 执行中 = await 开始挂起执行(e);
        await 等执行状态(e);
        const 记 = e.记录(e.宿主);
        const 管理 = join(记.路径, "admin");
        const 协调 = 取协调器(e.协调目录);
        const 会话键 = "session:" + e.a;
        const 工作树键 = "worktree:" + 规范化路径(e.worktree);
        const 目标路径 = 记.文件("证据凭证.json");
        writeFileSync(join(e.worktree, "sample.txt"), "重试核验改动\n");
        Object.assign(控制, {
          目标: 规范化路径(目标路径), 协调, 会话键, 工作树键, 工作树: e.worktree,
          停止依据: join(管理, "stop-basis.json"), 状态: 记.文件("状态.json"),
          基线: 记.文件("基线.json"),
        });
        控制.启用 = true;
        会话服务.flush = async () => true;
        e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
        e.agent.cancel = () => {
          e.agent.status = "idle";
          e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
          return Promise.resolve();
        };
        假时 = 5000;
        t.mock.timers.tick(5000);
        const 结果 = await 取结果(执行中.结果, 场景 + "未结束本地等待");
        assert.equal(控制.首次失败, true, 场景 + "必须确认首次 linkSync 实际失败");
        assert.equal(控制.动作异常, null, 场景 + "动作异常");
        const 状态 = 记.读("状态.json");
        const 账目录 = join(管理, "采集账本");
        const 账文件们 = existsSync(账目录) ? readdirSync(账目录) : [];
        const 临时们 = readdirSync(记.路径).filter(n => n.startsWith(".") && n.endsWith(".tmp"));
        assert.deepEqual(临时们, [], 场景 + "不得残留临时文件");
        if (场景 === "正常重试对照") {
          await 断言超时成功(e, 记, 结果, 场景);
          assert.equal(控制.次数, 2, "首次失败后应完成第二次实际替换");
          assert.equal(existsSync(目标路径), true);
          assert.equal(账文件们.length, 1);
          assert.equal(状态.状态, "超时");
          assert.equal(状态.阶段, "已结束");
          assert.equal(状态.采集进度, "已采集");
          assert.equal(状态.采集代次, 1);
          assert.equal(existsSync(join(管理, "stop.json")), true);
        } else {
          assert.deepEqual(结果, { ok: false }, 场景 + "必须拒绝");
          assert.equal(existsSync(join(管理, "stop.json")), false);
          assert.equal(existsSync(目标路径), false, 场景 + "不得写入凭证");
          assert.equal(账文件们.length, 0, 场景 + "不得提交账本");
          assert.equal(existsSync(记.文件("证据.json")), true, 场景 + "应保留已有现场");
          assert.equal(existsSync(记.文件("diff.txt")), true);
          assert.ok(readdirSync(join(管理, "采集意图")).length >= 1);
          assert.ok(readdirSync(join(管理, "采集暂存")).length >= 1);
          if (场景 === "重试期间换会话锁" || 场景 === "重试期间换工作树锁") {
            assert.equal(状态.阶段, "采集证据");
            assert.notEqual(状态.需要人工核查, true);
          } else {
            assert.equal(状态.阶段, "等待核查");
            assert.equal(状态.需要人工核查, true);
            assert.equal(状态.拟定终态, "超时");
            assert.notEqual(状态.采集进度, "已采集");
          }
          const 待 = e.宿主.待核查执行();
          assert.equal(待.length, 1);
          assert.equal(e.宿主.核实结单(待[0]), false);
          assert.equal(e.宿主.释放(e.ref), false);
          assert.match(e.检查().reason, /待确认事项/);
        }
      } finally {
        控制.启用 = false;
        会话服务.flush = 原flush;
        t.mock.timers.reset();
        性能.mock.restore();
      }
    }
  } finally {
    控制.启用 = false;
    fs.linkSync = 原link;
    syncBuiltinESMExports();
  }
});

test("D7.1 超时首次采证第二次返修：异常转入等待核查时失锁或失去身份不得覆盖状态", async t => {
  const 场景们 = [
    { 名: "停止依据读取失败后换会话锁", 失败: "读依据", 换锁: "session" },
    { 名: "写凭证失败后换工作树锁", 失败: "写凭证", 换锁: "worktree" },
    { 名: "写账本失败后换会话锁", 失败: "写账本", 换锁: "session" },
    { 名: "写进度失败后换工作树锁", 失败: "写进度", 换锁: "worktree" },
    { 名: "写凭证失败后换执行身份", 失败: "写凭证", 换锁: "identity" },
    { 名: "写凭证失败不换锁对照", 失败: "写凭证", 换锁: null },
    { 名: "写进度失败不换锁对照", 失败: "写进度", 换锁: null },
  ];
  for (const 场景 of 场景们) {
    let 环境 = null, 协调 = null, 会话键 = null, 工作树键 = null, 已换 = false, 钩子异常 = null;
    const 换锁 = 键 => {
      const 读 = 协调.读锁(键);
      if (读.状态 !== "好") throw new Error("锁不存在：" + 键);
      const 旧 = 读.值;
      if (!协调.释放锁(键, 旧.令牌)) throw new Error("释放锁失败");
      if (!协调.尝试取锁(键, { 编号: 旧.编号 }).ok) throw new Error("取锁失败");
    };
    const 注入 = x => {
      if (场景.失败 === "读依据" && x.操作 === "读管理" && String(x.路径).endsWith("stop-basis.json")) return true;
      if (场景.失败 === "写凭证" && x.操作 === "写凭证") return true;
      if (场景.失败 === "写账本" && x.操作 === "写账本") return true;
      if (场景.失败 === "写进度" && x.操作 === "写状态" && x.阶段 === "采集证据" && x.采集进度 === "已采集") return true;
      if (场景.换锁 && !已换 && x.操作 === "写状态" && x.阶段 === "等待核查") {
        已换 = true;
        try {
          if (场景.换锁 === "session") 换锁(会话键);
          else if (场景.换锁 === "worktree") 换锁(工作树键);
          else if (场景.换锁 === "identity") {
            const 恢复路径 = join(环境.记录(环境.宿主).路径, 环境.记录(环境.宿主).id + "-恢复.json");
            const 原 = JSON.parse(readFileSync(恢复路径, "utf8"));
            writeFileSync(恢复路径, JSON.stringify({ ...原, sessionId: "other-session" }), "utf8");
          }
        } catch (err) { 钩子异常 = err; }
      }
      return false;
    };
    const e = await 时限环境(t, { taskTimeoutMs: 5000, 故障注入: 注入 });
    环境 = e;
    协调 = 取协调器(e.协调目录);
    会话键 = "session:" + e.a;
    工作树键 = "worktree:" + 规范化路径(e.worktree);
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      const 管理 = join(记.路径, "admin");
      writeFileSync(join(e.worktree, "sample.txt"), "失败现场改动\n");
      会话服务.flush = async () => true;
      e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
      e.agent.cancel = () => {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      assert.deepEqual(await 取结果(执行中.结果, 场景.名 + "未结束本地等待"), { ok: false });
      assert.equal(钩子异常, null, 场景.名 + "钩子异常");
      if (场景.换锁) assert.equal(已换, true, 场景.名 + "未触发换锁");
      const 状态 = 记.读("状态.json");
      const 账目录 = join(管理, "采集账本");
      const 账文件们 = existsSync(账目录) ? readdirSync(账目录) : [];
      if (场景.换锁) {
        assert.notEqual(状态.阶段, "等待核查", 场景.名 + "不得写入等待核查");
        assert.notEqual(状态.需要人工核查, true, 场景.名 + "不得写入核查标记");
        if (场景.失败 === "读依据") {
          assert.equal(状态.阶段, "已领取");
          assert.equal(existsSync(记.文件("证据.json")), false);
          assert.equal(账文件们.length, 0);
        } else if (场景.失败 === "写凭证" || 场景.失败 === "写账本") {
          assert.equal(状态.阶段, "采集证据");
          assert.equal(existsSync(记.文件("证据.json")), true);
          assert.equal(账文件们.length, 0);
        } else {
          assert.equal(状态.阶段, "采集证据");
          assert.equal(账文件们.length, 1, "进度失败前账本已提交");
          assert.notEqual(状态.采集进度, "已采集");
        }
      } else {
        assert.equal(状态.阶段, "等待核查", 场景.名 + "应正常转待核查");
        assert.equal(状态.需要人工核查, true);
        assert.equal(状态.拟定终态, "超时");
      }
      assert.equal(existsSync(join(管理, "stop.json")), false);
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 超时首次采证第三次返修：会话子目录形成独立 Git 仓库时停止提交并保留现场", async t => {
  const 建独立仓 = 目录 => {
    execFileSync("git", ["-C", 目录, "init", "-b", "develop"], { windowsHide: true, stdio: "pipe" });
  };
  for (const 场景 of ["正常对照", "写账本前归属变化", "写进度前归属变化"]) {
    let 触发动作 = null, 触发条件 = null, 触发已做 = false, 动作异常 = null;
    const 注入 = x => {
      if (触发已做 || !触发条件 || !触发动作 || !触发条件(x)) return false;
      触发已做 = true;
      try { 触发动作(x); } catch (e) { 动作异常 = e; }
      return false;
    };
    const e = await 时限环境(t, { taskTimeoutMs: 5000, 故障注入: 注入 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    try {
      assert.equal(规范化路径(e.cwd), 规范化路径(join(e.worktree, "src")));
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      const 管理 = join(记.路径, "admin");
      const 账目录 = join(管理, "采集账本");
      const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
      writeFileSync(join(e.worktree, "sample.txt"), "归属核验改动\n");
      let 账本前内容 = null;
      if (场景 === "写账本前归属变化") {
        触发条件 = x => x.操作 === "写账本";
        触发动作 = () => 建独立仓(join(e.worktree, "src"));
      } else if (场景 === "写进度前归属变化") {
        触发条件 = x => x.操作 === "写状态" && x.阶段 === "采集证据" && x.采集进度 === "已采集";
        触发动作 = () => {
          if (existsSync(账目录)) {
            const 文件 = readdirSync(账目录).find(n => !n.startsWith(".") && n.endsWith(".json"));
            if (文件) 账本前内容 = readFileSync(join(账目录, 文件), "utf8");
          }
          建独立仓(join(e.worktree, "src"));
        };
      }
      会话服务.flush = async () => true;
      e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
      e.agent.cancel = () => {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 结果 = await 取结果(执行中.结果, 场景 + "未结束本地等待");
      assert.equal(动作异常, null, 场景 + "动作异常");
      if (场景 === "正常对照") {
        await 断言超时成功(e, 记, 结果, 场景);
        assert.equal(existsSync(join(账目录, readdirSync(账目录).find(n => n.endsWith(".json")))), true);
        assert.equal(记.读("状态.json").状态, "超时");
        assert.equal(记.读("状态.json").阶段, "已结束");
        assert.equal(记.读("状态.json").采集进度, "已采集");
        assert.equal(记.读("状态.json").采集代次, 1);
        assert.equal(记.读("证据.json").采集代次, 1);
        assert.equal(existsSync(记.文件("证据凭证.json")), true);
        assert.equal(existsSync(join(管理, "stop.json")), true);
      } else {
        assert.deepEqual(结果, { ok: false }, 场景 + "必须拒绝");
        const 状态 = 记.读("状态.json");
        assert.equal(状态.状态, "执行中");
        assert.equal(状态.阶段, "等待核查");
        assert.equal(状态.需要人工核查, true);
        assert.equal(状态.拟定终态, "超时");
        assert.notEqual(状态.采集进度, "已采集", 场景 + "不得误标已采集");
        assert.equal(existsSync(记.文件("证据.json")), true, 场景 + "应保留既有证据现场");
        assert.equal(existsSync(记.文件("diff.txt")), true);
        assert.equal(existsSync(记.文件("证据凭证.json")), true);
        assert.ok(readdirSync(join(管理, "采集意图")).length >= 1, 场景 + "应保留采集意图");
        assert.ok(readdirSync(join(管理, "采集暂存")).length >= 1, 场景 + "应保留可信暂存");
        const 临时们 = existsSync(账目录) ? readdirSync(账目录).filter(n => n.endsWith(".tmp")) : [];
        assert.deepEqual(临时们, [], 场景 + "不得残留账本临时文件");
        if (场景 === "写进度前归属变化") {
          const 文件 = readdirSync(账目录).find(n => !n.startsWith(".") && n.endsWith(".json"));
          assert.ok(文件, "进度写入失败前账本已提交");
          assert.equal(readFileSync(join(账目录, 文件), "utf8"), 账本前内容, "已提交账本不得删改");
          assert.equal(JSON.parse(账本前内容).最近代次, 1);
        } else {
          assert.deepEqual(existsSync(账目录) ? readdirSync(账目录) : [], [], 场景 + "不得提交账本");
        }
        assert.equal(existsSync(join(管理, "stop.json")), false, 场景 + "不得发布终态");
        assert.equal(协调.读锁(工作树键).状态, "好");
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1);
        assert.equal(e.宿主.核实结单(待[0]), false);
        assert.equal(e.宿主.释放(e.ref), false);
        assert.match(e.检查().reason, /待确认事项/);
      }
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 超时首次采证第四次返修：账本首次替换实际失败后条件变化不得入账，正常重试成功", async t => {
  const 建独立仓 = 目录 => {
    execFileSync("git", ["-C", 目录, "init", "-b", "develop"], { windowsHide: true, stdio: "pipe" });
  };
  const 原link = fs.linkSync;
  const 控制 = {
    打桩: false, 账目规范: null, 工作树: null, 场景: "",
    次数: 0, 首次失败: false, 动作异常: null,
  };
  fs.linkSync = (从, 到) => {
    if (!控制.打桩) return 原link(从, 到);
    const 到规范 = 规范化路径(到);
    if (!控制.账目规范 || !到规范.startsWith(控制.账目规范 + "/")) return 原link(从, 到);
    控制.次数 += 1;
    if (控制.次数 === 1) {
      fs.mkdirSync(到);
      try {
        return 原link(从, 到);
      } catch (err) {
        控制.首次失败 = true;
        try {
          fs.rmdirSync(到);
          if (控制.场景 === "重试期间归属变化") 建独立仓(join(控制.工作树, "src"));
        } catch (e2) { 控制.动作异常 = e2; }
        throw err;
      }
    }
    return 原link(从, 到);
  };
  syncBuiltinESMExports();
  try {
    for (const 场景 of ["正常重试对照", "重试期间归属变化"]) {
      Object.assign(控制, {
        打桩: false, 账目规范: null, 工作树: null, 场景,
        次数: 0, 首次失败: false, 动作异常: null,
      });
      const e = await 时限环境(t, { taskTimeoutMs: 5000 });
      let 假时 = 0;
      const 性能 = t.mock.method(performance, "now", () => 假时);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const { 盒 } = 创建模拟收件箱();
      e.agent.inbox = 盒;
      const 会话服务 = e.ctx.get("sessions");
      const 原flush = 会话服务.flush;
      try {
        const 执行中 = await 开始挂起执行(e);
        await 等执行状态(e);
        const 记 = e.记录(e.宿主);
        const 管理 = join(记.路径, "admin");
        const 账目录 = join(管理, "采集账本");
        const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
        writeFileSync(join(e.worktree, "sample.txt"), "重试核验改动\n");
        控制.工作树 = e.worktree;
        控制.账目规范 = 规范化路径(账目录);
        控制.打桩 = true;
        会话服务.flush = async () => true;
        e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
        e.agent.cancel = () => {
          e.agent.status = "idle";
          e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
          return Promise.resolve();
        };
        假时 = 5000;
        t.mock.timers.tick(5000);
        const 结果 = await 取结果(执行中.结果, 场景 + "未结束本地等待");
        assert.equal(控制.动作异常, null, 场景 + "动作异常");
        assert.equal(控制.首次失败, true, 场景 + "必须确认首次 linkSync 实际失败");
        const 状态 = 记.读("状态.json");
        const 账文件们 = existsSync(账目录) ? readdirSync(账目录).filter(n => !n.startsWith(".") && n.endsWith(".json")) : [];
        const 临时们 = existsSync(账目录) ? readdirSync(账目录).filter(n => n.endsWith(".tmp")) : [];
        assert.deepEqual(临时们, [], 场景 + "不得残留临时文件");
        if (场景 === "正常重试对照") {
          await 断言超时成功(e, 记, 结果, 场景);
          assert.equal(控制.次数, 2, "首次失败后应实际完成第二次替换");
          assert.equal(账文件们.length, 1);
          assert.equal(状态.状态, "超时");
          assert.equal(状态.阶段, "已结束");
          assert.equal(状态.采集进度, "已采集");
          assert.equal(状态.采集代次, 1);
          assert.equal(existsSync(join(管理, "stop.json")), true);
        } else {
          assert.deepEqual(结果, { ok: false }, 场景 + "必须拒绝");
          assert.equal(控制.次数, 1, "归属变化应在第二次实际替换前被拒绝");
          assert.equal(账文件们.length, 0, "不得提交账本");
          assert.equal(状态.阶段, "等待核查");
          assert.equal(状态.需要人工核查, true);
          assert.equal(状态.拟定终态, "超时");
          assert.notEqual(状态.采集进度, "已采集");
          assert.equal(existsSync(记.文件("证据.json")), true);
          assert.equal(existsSync(记.文件("diff.txt")), true);
          assert.equal(existsSync(记.文件("证据凭证.json")), true);
          assert.ok(readdirSync(join(管理, "采集意图")).length >= 1);
          assert.ok(readdirSync(join(管理, "采集暂存")).length >= 1);
          assert.equal(协调.读锁(工作树键).状态, "好");
          assert.equal(existsSync(join(管理, "stop.json")), false);
          const 待 = e.宿主.待核查执行();
          assert.equal(待.length, 1);
          assert.equal(e.宿主.核实结单(待[0]), false);
          assert.equal(e.宿主.释放(e.ref), false);
          assert.match(e.检查().reason, /待确认事项/);
        }
      } finally {
        控制.打桩 = false;
        会话服务.flush = 原flush;
        t.mock.timers.reset();
        性能.mock.restore();
      }
    }
  } finally {
    控制.打桩 = false;
    fs.linkSync = 原link;
    syncBuiltinESMExports();
  }
});

test("D7.1 超时首次采证第四次返修：真实 Git 根在提交、进度或清理前不可核实即停写", async t => {
  const 场景们 = [
    "写账本前同名文件替换会话目录",
    "写账本前会话目录变为裸仓库",
    "写账本前objects目录移走",
    "写账本前core.worktree改根",
    "写进度前同名文件替换会话目录",
    "写进度前core.worktree改根",
    "清理前core.worktree改根",
  ];
  for (const 场景 of 场景们) {
    let 环境 = null, 记环境 = null, 管理 = null, 触发已做 = false, 动作异常 = null, 还原 = () => {};
    const 注入 = x => {
      if (触发已做 || !记环境) return false;
      let 命中 = false;
      if (场景.startsWith("写账本前")) 命中 = x.操作 === "写账本";
      else if (场景.startsWith("写进度前")) 命中 = x.操作 === "写状态" && x.阶段 === "采集证据" && x.采集进度 === "已采集";
      else if (场景 === "清理前core.worktree改根") {
        if (x.操作 !== "读管理" || !String(x.路径).endsWith("stop-basis.json")) return false;
        try {
          const 状态 = JSON.parse(readFileSync(记环境.文件("状态.json"), "utf8"));
          命中 = 状态.采集进度 === "已采集";
        } catch { 命中 = false; }
      }
      if (!命中) return false;
      触发已做 = true;
      try {
        const src = join(环境.worktree, "src");
        if (场景.includes("同名文件")) {
          rmSync(src, { recursive: true, force: true });
          writeFileSync(src, "不是目录\n");
          还原 = () => { try { rmSync(src, { force: true }); mkdirSync(src, { recursive: true }); } catch { /* ignore */ } };
        } else if (场景.includes("裸仓库")) {
          rmSync(src, { recursive: true, force: true });
          mkdirSync(src, { recursive: true });
          execFileSync("git", ["-C", src, "init", "--bare"], { windowsHide: true, stdio: "pipe" });
          还原 = () => { try { rmSync(src, { recursive: true, force: true }); mkdirSync(src, { recursive: true }); } catch { /* ignore */ } };
        } else if (场景.includes("objects目录移走")) {
          const 对象 = join(环境.worktree, ".git", "objects");
          const 备份 = join(环境.worktree, ".git", "objects.bak");
          fs.renameSync(对象, 备份);
          还原 = () => { try { fs.renameSync(备份, 对象); } catch { /* ignore */ } };
        } else {
          const 其他 = join(环境.根, "其他工作树-" + 场景);
          mkdirSync(其他, { recursive: true });
          execFileSync("git", ["-C", 环境.worktree, "config", "core.worktree", 其他], { windowsHide: true, stdio: "pipe" });
          还原 = () => { try { execFileSync("git", ["-C", 环境.worktree, "config", "--unset", "core.worktree"], { windowsHide: true, stdio: "pipe" }); } catch { /* ignore */ } };
        }
      } catch (e) { 动作异常 = e; }
      return false;
    };
    const e = await 时限环境(t, { taskTimeoutMs: 5000, 故障注入: 注入 });
    环境 = e;
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      记环境 = 记;
      管理 = join(记.路径, "admin");
      const 账目录 = join(管理, "采集账本");
      const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
      writeFileSync(join(e.worktree, "sample.txt"), "真实 Git 根核验改动\n");
      let 账本前 = null;
      if (场景 === "清理前core.worktree改根") {
        // 进度写入后触发，记录账本内容用于核对不被改写。
        const 原动作 = 注入;
        // 这里通过外层状态文件读取判断，账本内容在断言前直接比较。
        void 原动作;
      }
      会话服务.flush = async () => true;
      e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
      e.agent.cancel = () => {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      assert.deepEqual(await 取结果(执行中.结果, 场景 + "未结束本地等待"), { ok: false });
      assert.equal(动作异常, null, 场景 + "动作异常");
      assert.equal(触发已做, true, 场景 + "未触发");
      const 状态 = 记.读("状态.json");
      const 账文件们 = existsSync(账目录) ? readdirSync(账目录).filter(n => !n.startsWith(".") && n.endsWith(".json")) : [];
      if (场景 === "清理前core.worktree改根") {
        assert.equal(账文件们.length, 1);
        assert.equal(JSON.parse(readFileSync(join(账目录, 账文件们[0]), "utf8")).最近代次, 1);
        assert.equal(状态.阶段, "等待核查");
        assert.equal(状态.需要人工核查, true);
        assert.equal(状态.采集进度, "已采集", "已写入的进度应保留");
        assert.ok(readdirSync(join(管理, "采集意图")).length >= 1, "清理前失败应保留意图");
        assert.ok(readdirSync(join(管理, "采集暂存")).length >= 1, "清理前失败应保留暂存");
      } else if (场景.startsWith("写进度前")) {
        assert.equal(账文件们.length, 1, "进度失败前账本已提交");
        assert.equal(状态.阶段, "等待核查");
        assert.equal(状态.需要人工核查, true);
        assert.notEqual(状态.采集进度, "已采集", "归属不可核实不得标已采集");
        assert.ok(readdirSync(join(管理, "采集意图")).length >= 1);
        assert.ok(readdirSync(join(管理, "采集暂存")).length >= 1);
      } else {
        assert.equal(账文件们.length, 0, 场景 + "不得提交账本");
        assert.equal(状态.阶段, "等待核查");
        assert.equal(状态.需要人工核查, true);
        assert.equal(状态.拟定终态, "超时");
        assert.notEqual(状态.采集进度, "已采集");
        assert.ok(readdirSync(join(管理, "采集意图")).length >= 1);
        assert.ok(readdirSync(join(管理, "采集暂存")).length >= 1);
      }
      assert.equal(existsSync(记.文件("证据.json")), true);
      assert.equal(existsSync(记.文件("diff.txt")), true);
      assert.equal(existsSync(记.文件("证据凭证.json")), true);
      assert.equal(existsSync(join(管理, "stop.json")), false);
      assert.equal(协调.读锁(工作树键).状态, "好");
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
      void 账本前;
    } finally {
      还原();
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 超时首次采证历史保护：已有记录或无法确认时保留原件并停止首采", async t => {
  const 短 = (文本, 位数 = 10) => createHash("sha256").update(String(文本)).digest("hex").slice(0, 位数);
  const 场景们 = [
    "正常对照", "旧交付", "不完整证据", "孤立暂存正文",
    "已有凭证", "已有采集意图", "已有暂存清单", "已有账本", "其他执行记录",
  ];
  for (const 场景 of 场景们) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      const 管理 = join(记.路径, "admin");
      const 账目录 = join(管理, "采集账本");
      const 意图目录 = join(管理, "采集意图");
      const 暂存目录 = join(管理, "采集暂存");
      const 队列键 = 短(规范化路径(记.路径), 10);
      const 执行键 = 短(记.id, 10);
      const 交付路径 = 记.文件("diff.txt");
      const 证据路径 = 记.文件("证据.json");
      const 凭证路径 = 记.文件("证据凭证.json");
      const 意图路径 = join(意图目录, 记.id + "." + 队列键 + "." + 执行键 + ".json");
      const 暂存清单路径 = join(暂存目录, 记.id + "." + 队列键 + "." + 执行键 + ".json");
      const 暂存正文路径 = join(暂存目录, 记.id + "." + 队列键 + "." + 执行键 + ".diff.txt");
      const 账本路径 = join(账目录, 记.id + "." + 队列键 + "." + 执行键 + ".json");
      writeFileSync(join(e.worktree, "sample.txt"), "历史保护改动\n");
      const 恢复 = 记.读("恢复.json"), 基线 = 记.读("基线.json");
      const 原件 = [];
      const 其他原件 = [];
      if (场景 === "旧交付") {
        原件.push([交付路径, Buffer.from("旧交付正文\n")]);
      } else if (场景 === "不完整证据") {
        const 旧证据 = {
          编号: 记.id, 证据版本: 2, 执行ID: 记.id, 执行生命周期: 恢复.life,
          工作区: e.worktree, startSha: 基线.startSha, 分支: 基线.分支,
          证据完整: false, 时间: new Date().toISOString(),
        };
        原件.push([证据路径, Buffer.from(JSON.stringify(旧证据, null, 2))]);
      } else if (场景 === "孤立暂存正文") {
        原件.push([暂存正文路径, Buffer.from("孤立暂存交付正文\n")]);
      } else if (场景 === "已有凭证") {
        原件.push([凭证路径, Buffer.from("已有凭证内容\n")]);
      } else if (场景 === "已有采集意图") {
        原件.push([意图路径, Buffer.from("已有采集意图内容\n")]);
      } else if (场景 === "已有暂存清单") {
        原件.push([暂存清单路径, Buffer.from("已有暂存清单内容\n")]);
      } else if (场景 === "已有账本") {
        原件.push([账本路径, Buffer.from("已有采集账本内容\n")]);
      } else if (场景 === "其他执行记录") {
        const 其他键 = 短("other-execution", 10);
        for (const [路径, 内容] of [
          [join(记.路径, "other-diff.txt"), Buffer.from("其他执行交付\n")],
          [join(记.路径, "other-证据.json"), Buffer.from("其他执行证据\n")],
          [join(意图目录, 记.id + "." + 队列键 + "." + 其他键 + ".json"), Buffer.from("其他执行意图\n")],
          [join(暂存目录, 记.id + "." + 队列键 + "." + 其他键 + ".json"), Buffer.from("其他执行暂存清单\n")],
          [join(暂存目录, 记.id + "." + 队列键 + "." + 其他键 + ".diff.txt"), Buffer.from("其他执行暂存正文\n")],
          [join(账目录, 记.id + "." + 队列键 + "." + 其他键 + ".json"), Buffer.from("其他执行账本\n")],
        ]) {
          其他原件.push([路径, 内容]);
        }
      }
      for (const [路径, 内容] of [...原件, ...其他原件]) {
        mkdirSync(dirname(路径), { recursive: true });
        writeFileSync(路径, 内容);
      }
      会话服务.flush = async () => true;
      e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
      e.agent.cancel = () => {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 结果 = await 取结果(执行中.结果, 场景 + "未结束本地等待");
      const 状态 = 记.读("状态.json");
      const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
      if (场景 === "正常对照" || 场景 === "其他执行记录") {
        await 断言超时成功(e, 记, 结果, 场景);
        assert.equal(状态.状态, "超时");
        assert.equal(状态.阶段, "已结束");
        assert.equal(状态.采集进度, "已采集");
        assert.equal(状态.采集代次, 1);
        assert.equal(existsSync(交付路径), true);
        assert.equal(existsSync(证据路径), true);
        assert.equal(existsSync(凭证路径), true);
        assert.equal(existsSync(账本路径), true);
        assert.equal(JSON.parse(readFileSync(账本路径, "utf8")).最近代次, 1);
        for (const [路径, 内容] of 其他原件) {
          assert.equal(existsSync(路径), true, "其他执行文件不得删除：" + 路径);
          assert.deepEqual(readFileSync(路径), 内容, "其他执行文件不得改写：" + 路径);
        }
        assert.equal(existsSync(join(管理, "stop.json")), true);
      } else {
        assert.deepEqual(结果, { ok: false }, 场景 + "必须拒绝");
        for (const [路径, 内容] of 原件) {
          assert.equal(existsSync(路径), true, 场景 + "原件不得删除：" + 路径);
          assert.deepEqual(readFileSync(路径), 内容, 场景 + "原件必须逐字节保留");
        }
        if (场景 !== "旧交付") assert.equal(existsSync(交付路径), false);
        if (场景 !== "不完整证据") assert.equal(existsSync(证据路径), false);
        if (场景 !== "已有凭证") assert.equal(existsSync(凭证路径), false);
        if (场景 !== "已有采集意图") assert.equal(existsSync(意图路径), false);
        if (场景 !== "已有暂存清单") assert.equal(existsSync(暂存清单路径), false);
        if (场景 !== "孤立暂存正文") assert.equal(existsSync(暂存正文路径), false);
        if (场景 !== "已有账本") assert.equal(existsSync(账本路径), false);
        assert.equal(状态.状态, "执行中");
        assert.equal(状态.阶段, "等待核查");
        assert.equal(状态.需要人工核查, true);
        assert.equal(状态.拟定终态, "超时");
        assert.notEqual(状态.采集进度, "已采集");
        assert.equal(协调.读锁(工作树键).状态, "好");
        assert.equal(existsSync(join(管理, "stop.json")), false);
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1);
        assert.equal(e.宿主.核实结单(待[0]), false);
        assert.equal(e.宿主.释放(e.ref), false);
        assert.match(e.检查().reason, /待确认事项/);
      }
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 超时首次采证历史保护返修：明确属于他方的旧版账本不阻断独立首代", async t => {
  const 短 = (文本, 位数 = 10) => createHash("sha256").update(String(文本)).digest("hex").slice(0, 位数);
  const 场景们 = [
    { 名: "仅执行ID不同", 应用: (o, c) => ({ ...o, 执行ID: c.他执行 }), 应允许: true },
    { 名: "仅队列不同", 应用: (o, c) => ({ ...o, 队列: c.他队列 }), 应允许: true },
    { 名: "两者均不同", 应用: (o, c) => ({ ...o, 队列: c.他队列, 执行ID: c.他执行 }), 应允许: true },
    { 名: "正常无旧账本", 无旧: true, 应允许: true },
    { 名: "属于本次", 应允许: false },
    { 名: "执行ID缺失", 应用: o => { const x = { ...o }; delete x.执行ID; return x; }, 应允许: false },
    { 名: "执行ID非文本", 应用: o => ({ ...o, 执行ID: 123 }), 应允许: false },
    { 名: "执行ID空字符串", 应用: o => ({ ...o, 执行ID: "" }), 应允许: false },
    { 名: "执行ID含NUL", 应用: (o, c) => ({ ...o, 执行ID: c.他执行 + "\0" }), 应允许: false },
    { 名: "执行ID尾随空格", 应用: (o, c) => ({ ...o, 执行ID: c.他执行 + " " }), 应允许: false },
    { 名: "执行ID大写", 应用: (o, c) => ({ ...o, 执行ID: c.他执行.toUpperCase() }), 应允许: false },
    { 名: "同UUID大写", 应用: (o, c) => ({ ...o, 队列: c.当前队列, 执行ID: c.当前执行.toUpperCase() }), 应允许: false },
    { 名: "队列为空", 应用: o => ({ ...o, 队列: "" }), 应允许: false },
    { 名: "队列含NUL", 应用: o => ({ ...o, 队列: o.队列 + "\0" }), 应允许: false },
    { 名: "队列NUL设备名", 应用: (o, c) => ({ ...o, 队列: c.当前队列 + "/NUL", 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列CON设备名", 应用: (o, c) => ({ ...o, 队列: c.当前队列 + "/CON", 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列CON扩展名", 应用: (o, c) => ({ ...o, 队列: c.当前队列 + "/CON.txt", 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列尾点空格分量", 应用: (o, c) => ({ ...o, 队列: c.当前队列 + "/sub. /q", 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列相对路径", 应用: o => ({ ...o, 队列: "other-queue" }), 应允许: false },
    { 名: "队列原生斜杠", 应用: (o, c) => ({ ...o, 队列: c.当前队列.replaceAll("/", "\\"), 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列大写等价", 应用: (o, c) => ({ ...o, 队列: c.当前队列.toUpperCase(), 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列尾斜杠", 应用: (o, c) => ({ ...o, 队列: c.当前队列 + "/", 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列尾点", 应用: (o, c) => ({ ...o, 队列: c.当前队列 + "/.", 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列尾空格", 应用: (o, c) => ({ ...o, 队列: c.当前队列 + " ", 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列星号分量", 应用: (o, c) => ({ ...o, 队列: c.当前队列 + "/*", 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列问号分量", 应用: (o, c) => ({ ...o, 队列: c.当前队列 + "/?", 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列竖线分量", 应用: (o, c) => ({ ...o, 队列: c.当前队列 + "/|", 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列引号分量", 应用: (o, c) => ({ ...o, 队列: c.当前队列 + '/"', 执行ID: c.当前执行 }), 应允许: false },
    { 名: "队列非法冒号分量", 应用: (o, c) => ({ ...o, 队列: c.当前队列 + "/a:b", 执行ID: c.当前执行 }), 应允许: false },
    { 名: "编号不同", 应用: o => ({ ...o, 编号: "other-number" }), 应允许: false },
    { 名: "非法JSON", 原始: "{ 不是合法 json", 应允许: false },
  ];
  for (const 场景 of 场景们) {
    const e = await 时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      const 管理 = join(记.路径, "admin");
      const 状态前 = 记.读("状态.json");
      const 当前队列 = 状态前.队列;
      const 当前执行 = 记.id;
      const 他执行 = randomUUID();
      const 他队列目录 = join(e.根, "其他队列");
      mkdirSync(他队列目录, { recursive: true });
      const 他队列 = 规范化路径(他队列目录);
      const 队列键 = 短(规范化路径(记.路径), 10);
      const 执行键 = 短(记.id, 10);
      const 旧账本路径 = join(管理, 记.id + "-采集账本.json");
      const 新账本路径 = join(管理, "采集账本", 记.id + "." + 队列键 + "." + 执行键 + ".json");
      const 交付路径 = 记.文件("diff.txt");
      const 证据路径 = 记.文件("证据.json");
      const 凭证路径 = 记.文件("证据凭证.json");
      let 旧原文 = null;
      if (!场景.无旧) {
        let 对象 = {
          版本: 2, 编号: 记.id, 队列: 当前队列, 执行ID: 当前执行,
          工作区: 规范化路径(e.worktree),
          条们: [{
            代次: 1, 摘要: "旧账本摘要", 字节: 3,
            时间: "2026-01-01T00:00:00.000Z", 补采: false, 完整: true,
            类别: null, 截断: false, 失败项: [], 审计版本: 1, 审计摘要: "旧审计摘要",
          }],
          最近代次: 1, 最近摘要: "旧账本摘要", 最近字节: 3,
          最近时间: "2026-01-01T00:00:00.000Z",
          更新时间: "2026-01-01T00:00:00.000Z",
        };
        if (场景.应用) 对象 = 场景.应用(对象, { 当前队列, 当前执行, 他队列, 他执行 });
        旧原文 = Buffer.from(场景.原始 !== undefined ? 场景.原始 : JSON.stringify(对象, null, 2));
        mkdirSync(管理, { recursive: true });
        writeFileSync(旧账本路径, 旧原文);
      }
      writeFileSync(join(e.worktree, "sample.txt"), "旧账本隔离改动\n");
      会话服务.flush = async () => true;
      e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
      e.agent.cancel = () => {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 结果 = await 取结果(执行中.结果, 场景.名 + "未结束本地等待");
      const 状态 = 记.读("状态.json");
      const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
      if (旧原文) {
        assert.equal(existsSync(旧账本路径), true, 场景.名 + "旧账本不得删除");
        assert.deepEqual(readFileSync(旧账本路径), 旧原文, 场景.名 + "旧账本必须逐字节保留");
      } else {
        assert.equal(existsSync(旧账本路径), false);
      }
      if (场景.应允许) {
        await 断言超时成功(e, 记, 结果, 场景.名);
        assert.equal(状态.状态, "超时");
        assert.equal(状态.阶段, "已结束");
        assert.equal(状态.采集进度, "已采集");
        assert.equal(状态.采集代次, 1);
        assert.equal(existsSync(交付路径), true);
        assert.equal(existsSync(证据路径), true);
        assert.equal(existsSync(凭证路径), true);
        assert.equal(existsSync(新账本路径), true, 场景.名 + "应建立独立新版第1代账本");
        const 新账本 = JSON.parse(readFileSync(新账本路径, "utf8"));
        assert.equal(新账本.执行ID, 当前执行);
        assert.equal(新账本.队列, 当前队列);
        assert.equal(新账本.最近代次, 1);
        assert.equal(新账本.条们.length, 1);
        assert.equal(新账本.条们[0].代次, 1);
        assert.equal(新账本.条们[0].补采, false);
        assert.equal(existsSync(join(管理, "stop.json")), true);
      } else {
        assert.deepEqual(结果, { ok: false }, 场景.名 + "必须拒绝");
        assert.equal(状态.状态, "执行中");
        assert.equal(状态.阶段, "等待核查", 场景.名 + "应转待核查");
        assert.equal(状态.需要人工核查, true);
        assert.equal(状态.拟定终态, "超时");
        assert.notEqual(状态.采集进度, "已采集");
        assert.equal(existsSync(新账本路径), false, 场景.名 + "不得建立新账本");
        assert.equal(existsSync(交付路径), false);
        assert.equal(existsSync(证据路径), false);
        assert.equal(existsSync(凭证路径), false);
        assert.equal(协调.读锁(工作树键).状态, "好");
        assert.equal(existsSync(join(管理, "stop.json")), false);
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1);
        assert.equal(e.宿主.核实结单(待[0]), false);
        assert.equal(e.宿主.释放(e.ref), false);
        assert.match(e.检查().reason, /待确认事项/);
      }
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 超时首次采证历史保护返修：核验、推算代次与写账本期间旧账本身份变化即拒绝", async t => {
  for (const 阶段 of ["证据核验", "推算代次", "写账本"]) {
    for (const 变异 of ["队列等价写", "执行ID含NUL"]) {
      let 旧路径 = null, 环境 = null, 记环境 = null, 当前队列 = null, 当前执行 = null, 他执行 = null;
      let 读次数 = 0, 变异原文 = null, 钩子异常 = null;
      const 目标次数 = 阶段 === "证据核验" ? 1 : 阶段 === "推算代次" ? 2 : 3;
      const 注入 = x => {
        if (!旧路径 || x.操作 !== "读管理" || String(x.路径) !== 旧路径) return false;
        读次数 += 1;
        if (读次数 === 目标次数) {
          try {
            const 原 = JSON.parse(readFileSync(旧路径, "utf8"));
            const 新 = 变异 === "队列等价写"
              ? { ...原, 队列: 当前队列.toUpperCase() }
              : { ...原, 执行ID: 他执行 + "\0" };
            变异原文 = Buffer.from(JSON.stringify(新, null, 2));
            writeFileSync(旧路径, 变异原文);
          } catch (e) { 钩子异常 = e; }
        }
        return false;
      };
      const e = await 时限环境(t, { taskTimeoutMs: 5000, 故障注入: 注入 });
      环境 = e;
      let 假时 = 0;
      const 性能 = t.mock.method(performance, "now", () => 假时);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const { 盒 } = 创建模拟收件箱();
      e.agent.inbox = 盒;
      const 会话服务 = e.ctx.get("sessions");
      const 原flush = 会话服务.flush;
      try {
        const 执行中 = await 开始挂起执行(e);
        await 等执行状态(e);
        const 记 = e.记录(e.宿主);
        记环境 = 记;
        const 管理 = join(记.路径, "admin");
        const 状态前 = 记.读("状态.json");
        当前队列 = 状态前.队列;
        当前执行 = 记.id;
        他执行 = randomUUID();
        const 他队列目录 = join(e.根, "另一队列");
        mkdirSync(他队列目录, { recursive: true });
        const 他队列 = 规范化路径(他队列目录);
        const 旧账本 = {
          版本: 2, 编号: 记.id,
          队列: 变异 === "队列等价写" ? 他队列 : 当前队列,
          执行ID: 变异 === "队列等价写" ? 当前执行 : 他执行,
          工作区: 规范化路径(e.worktree),
          条们: [{
            代次: 1, 摘要: "旧账本摘要", 字节: 3,
            时间: "2026-01-01T00:00:00.000Z", 补采: false, 完整: true,
            类别: null, 截断: false, 失败项: [], 审计版本: 1, 审计摘要: "旧审计摘要",
          }],
          最近代次: 1, 最近摘要: "旧账本摘要", 最近字节: 3,
          最近时间: "2026-01-01T00:00:00.000Z",
          更新时间: "2026-01-01T00:00:00.000Z",
        };
        旧路径 = join(管理, 记.id + "-采集账本.json");
        writeFileSync(旧路径, Buffer.from(JSON.stringify(旧账本, null, 2)));
        const 队列键 = createHash("sha256").update(规范化路径(记.路径)).digest("hex").slice(0, 10);
        const 执行键 = createHash("sha256").update(记.id).digest("hex").slice(0, 10);
        const 新账本路径 = join(管理, "采集账本", 记.id + "." + 队列键 + "." + 执行键 + ".json");
        writeFileSync(join(e.worktree, "sample.txt"), "旧账本变化改动\n");
        会话服务.flush = async () => true;
        e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
        e.agent.cancel = () => {
          e.agent.status = "idle";
          e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
          return Promise.resolve();
        };
        假时 = 5000;
        t.mock.timers.tick(5000);
        assert.deepEqual(await 取结果(执行中.结果, 阶段 + 变异 + "未结束本地等待"), { ok: false });
        assert.equal(钩子异常, null);
        assert.ok(读次数 >= 目标次数, 阶段 + 变异 + "未触发到目标读取");
        assert.ok(变异原文, 阶段 + 变异 + "未执行身份变化");
        assert.deepEqual(readFileSync(旧路径), 变异原文, 阶段 + 变异 + "旧账本必须逐字节保留");
        const 状态 = 记.读("状态.json");
        assert.equal(状态.状态, "执行中");
        assert.equal(状态.阶段, "等待核查");
        assert.equal(状态.需要人工核查, true);
        assert.equal(状态.拟定终态, "超时");
        assert.notEqual(状态.采集进度, "已采集");
        assert.equal(existsSync(新账本路径), false, 阶段 + 变异 + "不得新增账本");
        assert.equal(existsSync(join(管理, "stop.json")), false);
        if (阶段 === "写账本") {
          assert.equal(existsSync(记.文件("证据.json")), true);
          assert.equal(existsSync(记.文件("diff.txt")), true);
          assert.equal(existsSync(记.文件("证据凭证.json")), true);
          assert.ok(readdirSync(join(管理, "采集意图")).length >= 1);
          assert.ok(readdirSync(join(管理, "采集暂存")).length >= 1);
        } else {
          assert.equal(existsSync(记.文件("证据.json")), false);
          assert.equal(existsSync(记.文件("diff.txt")), false);
          assert.equal(existsSync(记.文件("证据凭证.json")), false);
        }
        const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
        assert.equal(协调.读锁(工作树键).状态, "好");
        const 待 = e.宿主.待核查执行();
        assert.equal(待.length, 1);
        assert.equal(e.宿主.核实结单(待[0]), false);
        assert.equal(e.宿主.释放(e.ref), false);
        assert.match(e.检查().reason, /待确认事项/);
      } finally {
        会话服务.flush = 原flush;
        t.mock.timers.reset();
        性能.mock.restore();
      }
    }
  }
});


test("D7.1 超时首次采证提交前后原件变化：不得入账、不得清理并保留现场", async t => {
  const 短 = (文本, 位数 = 10) => createHash("sha256").update(String(文本)).digest("hex").slice(0, 位数);
  const 场景们 = [
    "写账本前改交付", "写账本前改证据分支", "写账本前改凭证代次", "写账本前改暂存清单代次",
    "写进度前改交付", "清理前改交付",
  ];
  for (const 场景 of 场景们) {
    let 记环境 = null, 状态路径 = null, 钩子已触发 = false, 钩子异常 = null, 变异原文 = null;
    const 修改交付 = () => {
      const 路径 = 记环境.文件("diff.txt");
      const 新 = readFileSync(路径, "utf8") + "\n外部改动证据\n";
      变异原文 = Buffer.from(新, "utf8");
      writeFileSync(路径, 变异原文);
    };
    const 修改JSON = (路径, 改) => {
      const 值 = JSON.parse(readFileSync(路径, "utf8"));
      const 新 = 改(值);
      变异原文 = Buffer.from(JSON.stringify(新, null, 2));
      writeFileSync(路径, 变异原文);
    };
    const 执行变异 = () => {
      钩子已触发 = true;
      try {
        const 队列键 = 短(规范化路径(记环境.路径), 10);
        const 执行键 = 短(记环境.id, 10);
        const 管理 = join(记环境.路径, "admin");
        if (场景 === "写账本前改交付" || 场景 === "写进度前改交付" || 场景 === "清理前改交付") {
          修改交付();
        } else if (场景 === "写账本前改证据分支") {
          修改JSON(记环境.文件("证据.json"), x => ({ ...x, 分支: "外部改动分支" }));
        } else if (场景 === "写账本前改凭证代次") {
          修改JSON(记环境.文件("证据凭证.json"), x => ({ ...x, 采集代次: 2 }));
        } else if (场景 === "写账本前改暂存清单代次") {
          修改JSON(join(管理, "采集暂存", 记环境.id + "." + 队列键 + "." + 执行键 + ".json"), x => ({ ...x, 代次: 2 }));
        }
      } catch (e) { 钩子异常 = e; }
    };
    const 注入 = x => {
      try {
        if (!记环境 || 钩子已触发) return false;
        if (场景.startsWith("写账本前") && x.操作 === "写账本") {
          执行变异();
        } else if (场景 === "写进度前改交付" &&
          x.操作 === "写状态" && x.阶段 === "采集证据" && x.采集进度 === "已采集") {
          执行变异();
        } else if (场景 === "清理前改交付" && x.操作 === "读管理" && !钩子已触发) {
          const 状态 = JSON.parse(readFileSync(状态路径, "utf8"));
          if (状态.阶段 === "采集证据" && 状态.采集进度 === "已采集") 执行变异();
        }
      } catch (e) { 钩子异常 = e; }
      return false;
    };
    const e = await 时限环境(t, { taskTimeoutMs: 5000, 故障注入: 注入 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      记环境 = 记;
      状态路径 = 记.文件("状态.json");
      const 管理 = join(记.路径, "admin");
      const 队列键 = 短(规范化路径(记.路径), 10);
      const 执行键 = 短(记.id, 10);
      const 交付路径 = 记.文件("diff.txt");
      const 证据路径 = 记.文件("证据.json");
      const 凭证路径 = 记.文件("证据凭证.json");
      const 意图路径 = join(管理, "采集意图", 记.id + "." + 队列键 + "." + 执行键 + ".json");
      const 暂存清单路径 = join(管理, "采集暂存", 记.id + "." + 队列键 + "." + 执行键 + ".json");
      const 暂存正文路径 = join(管理, "采集暂存", 记.id + "." + 队列键 + "." + 执行键 + ".diff.txt");
      const 账本路径 = join(管理, "采集账本", 记.id + "." + 队列键 + "." + 执行键 + ".json");
      writeFileSync(join(e.worktree, "sample.txt"), "提交前后原件改动\n");
      会话服务.flush = async () => true;
      e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
      e.agent.cancel = () => {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      assert.deepEqual(await 取结果(执行中.结果, 场景 + "未结束本地等待"), { ok: false });
      assert.equal(钩子异常, null, 场景 + "钩子异常");
      assert.equal(钩子已触发, true, 场景 + "未触发原件变化");
      assert.ok(变异原文, 场景 + "未记录变异原件");
      assert.deepEqual(readFileSync(场景 === "写账本前改证据分支" ? 证据路径 :
        场景 === "写账本前改凭证代次" ? 凭证路径 :
        场景 === "写账本前改暂存清单代次" ? 暂存清单路径 : 交付路径), 变异原文,
        场景 + "变异原件必须逐字节保留");
      const 状态 = 记.读("状态.json");
      assert.equal(状态.阶段, "等待核查", 场景 + "应转待核查");
      assert.equal(状态.需要人工核查, true);
      assert.equal(状态.拟定终态, "超时");
      if (场景 === "清理前改交付") {
        assert.equal(状态.采集进度, "已采集", "清理前遇错应保留已写进度");
        assert.equal(状态.采集代次, 1);
        assert.equal(existsSync(账本路径), true, "清理前已入账账本应保留");
        assert.equal(existsSync(意图路径), true, "失败时不得清理意图");
        assert.equal(existsSync(暂存清单路径), true, "失败时不得清理暂存清单");
        assert.equal(existsSync(暂存正文路径), true, "失败时不得清理暂存正文");
      } else if (场景 === "写进度前改交付") {
        assert.notEqual(状态.采集进度, "已采集");
        assert.equal(existsSync(账本路径), true, "写进度前已入账账本应保留");
        assert.equal(existsSync(意图路径), true);
        assert.equal(existsSync(暂存清单路径), true);
        assert.equal(existsSync(暂存正文路径), true);
      } else {
        assert.notEqual(状态.采集进度, "已采集");
        assert.equal(existsSync(账本路径), false, 场景 + "不得入账");
        assert.equal(existsSync(交付路径), true);
        assert.equal(existsSync(证据路径), true);
        assert.equal(existsSync(凭证路径), true);
        assert.equal(existsSync(意图路径), true);
        assert.equal(existsSync(暂存清单路径), true);
        assert.equal(existsSync(暂存正文路径), true);
      }
      assert.equal(existsSync(join(管理, "stop.json")), false);
      const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
      assert.equal(协调.读锁(工作树键).状态, "好");
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1);
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 超时首次采证账本首次替换实际失败后改交付不得入账，正常重试成功", async t => {
  const 原link = fs.linkSync;
  const 控制 = { 启用: false, 目标: null, 场景: "", 次数: 0, 首次失败: false, 动作异常: null, 交付路径: null, 变异原文: null };
  fs.linkSync = (从, 到) => {
    if (!控制.启用) return 原link(从, 到);
    if (!控制.目标 || 规范化路径(到) !== 控制.目标) return 原link(从, 到);
    控制.次数 += 1;
    if (控制.次数 === 1) {
      fs.mkdirSync(到);
      try {
        return 原link(从, 到);
      } catch (err) {
        控制.首次失败 = true;
        try {
          fs.rmdirSync(到);
          if (控制.场景 === "重试期间改交付") {
            const 新 = readFileSync(控制.交付路径, "utf8") + "\n替换重试期间改动\n";
            控制.变异原文 = Buffer.from(新, "utf8");
            writeFileSync(控制.交付路径, 控制.变异原文);
          }
        } catch (e2) { 控制.动作异常 = e2; }
        throw err;
      }
    }
    return 原link(从, 到);
  };
  syncBuiltinESMExports();
  try {
    for (const 场景 of ["正常重试对照", "重试期间改交付"]) {
      Object.assign(控制, { 启用: false, 目标: null, 场景, 次数: 0, 首次失败: false, 动作异常: null, 交付路径: null, 变异原文: null });
      const e = await 时限环境(t, { taskTimeoutMs: 5000 });
      let 假时 = 0;
      const 性能 = t.mock.method(performance, "now", () => 假时);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const { 盒 } = 创建模拟收件箱();
      e.agent.inbox = 盒;
      const 会话服务 = e.ctx.get("sessions");
      const 原flush = 会话服务.flush;
      try {
        const 执行中 = await 开始挂起执行(e);
        await 等执行状态(e);
        const 记 = e.记录(e.宿主);
        const 管理 = join(记.路径, "admin");
        const 队列键 = createHash("sha256").update(规范化路径(记.路径)).digest("hex").slice(0, 10);
        const 执行键 = createHash("sha256").update(记.id).digest("hex").slice(0, 10);
        const 账本路径 = join(管理, "采集账本", 记.id + "." + 队列键 + "." + 执行键 + ".json");
        const 交付路径 = 记.文件("diff.txt");
        writeFileSync(join(e.worktree, "sample.txt"), "替换失败后原件改动\n");
        Object.assign(控制, { 目标: 规范化路径(账本路径), 交付路径 });
        控制.启用 = true;
        会话服务.flush = async () => true;
        e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
        e.agent.cancel = () => {
          e.agent.status = "idle";
          e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
          return Promise.resolve();
        };
        假时 = 5000;
        t.mock.timers.tick(5000);
        const 结果 = await 取结果(执行中.结果, 场景 + "未结束本地等待");
        assert.equal(控制.首次失败, true, 场景 + "必须确认首次 linkSync 实际失败");
        assert.equal(控制.动作异常, null);
        const 状态 = 记.读("状态.json");
        if (场景 === "正常重试对照") {
          await 断言超时成功(e, 记, 结果, 场景);
          assert.equal(控制.次数, 2);
          assert.equal(existsSync(账本路径), true);
          assert.equal(状态.状态, "超时");
          assert.equal(状态.阶段, "已结束");
          assert.equal(状态.采集进度, "已采集");
          assert.equal(状态.采集代次, 1);
          assert.equal(existsSync(join(管理, "stop.json")), true);
        } else {
          assert.deepEqual(结果, { ok: false }, 场景 + "必须拒绝");
          assert.equal(控制.次数, 1, "改动后第二次替换不得执行");
          assert.equal(existsSync(账本路径), false);
          assert.equal(状态.阶段, "等待核查");
          assert.equal(状态.需要人工核查, true);
          assert.equal(状态.拟定终态, "超时");
          assert.notEqual(状态.采集进度, "已采集");
          assert.ok(控制.变异原文);
          assert.deepEqual(readFileSync(交付路径), 控制.变异原文);
          assert.equal(existsSync(记.文件("证据.json")), true);
          assert.equal(existsSync(记.文件("证据凭证.json")), true);
          assert.ok(readdirSync(join(管理, "采集意图")).length >= 1);
          assert.ok(readdirSync(join(管理, "采集暂存")).length >= 1);
          assert.equal(existsSync(join(管理, "stop.json")), false);
          const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
          assert.equal(协调.读锁(工作树键).状态, "好");
          const 待 = e.宿主.待核查执行();
          assert.equal(待.length, 1);
          assert.equal(e.宿主.核实结单(待[0]), false);
          assert.equal(e.宿主.释放(e.ref), false);
          assert.match(e.检查().reason, /待确认事项/);
        }
      } finally {
        控制.启用 = false;
        会话服务.flush = 原flush;
        t.mock.timers.reset();
        性能.mock.restore();
      }
    }
  } finally {
    控制.启用 = false;
    fs.linkSync = 原link;
    syncBuiltinESMExports();
  }
});


test("D7.1 超时终态：低层宿主逐项复核后才释放，缺证据或摘要冲突保留占位", async t => {
  const e = await 低层时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { 盒 } = 创建模拟收件箱();
  e.agent.inbox = 盒;
  const 会话服务 = e.ctx.get("sessions");
  const 原flush = 会话服务.flush;
  const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
  try {
    const 执行中 = await 开始挂起执行(e);
    await 等执行状态(e);
    const 记 = e.记录(e.宿主);
    const 管理 = join(记.路径, "admin");
    writeFileSync(join(e.worktree, "sample.txt"), "超时终态改动\n");
    会话服务.flush = async () => true;
    e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
    e.agent.cancel = () => {
      e.agent.status = "idle";
      e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
      return Promise.resolve();
    };
    假时 = 5000;
    t.mock.timers.tick(5000);
    const 结果 = await 取结果(执行中.结果);
    assert.deepEqual(结果, { ok: true, value: { executionId: 记.id } }, "低层宿主操作应先取得结单证明");
    const 待 = e.宿主.待核查执行();
    assert.equal(待.length, 1, "低层宿主需显式核实后才释放占位");
    const 项 = 待[0];
    const 状态0 = 记.读("状态.json");
    assert.equal(状态0.状态, "超时");
    assert.equal(状态0.阶段, "已结束");
    assert.equal(状态0.工作区可接单, true);
    assert.equal(状态0.需要人工核查, false);
    assert.ok(状态0.结束时间);
    assert.equal(existsSync(join(管理, "stop-basis.json")), true);
    assert.equal(existsSync(join(管理, "stop.json")), true);
    assert.equal(协调.读锁(工作树键).状态, "好", "宿主未核实前不得释放工作树锁");
    assert.equal(协调.读锁("session:" + e.a).状态, "好");
    const 队列键 = createHash("sha256").update(规范化路径(记.路径)).digest("hex").slice(0, 10);
    const 执行键 = createHash("sha256").update(记.id).digest("hex").slice(0, 10);
    const 路径们 = {
      交付: 记.文件("diff.txt"),
      证据: 记.文件("证据.json"),
      凭证: 记.文件("证据凭证.json"),
      账本: join(管理, "采集账本", 记.id + "." + 队列键 + "." + 执行键 + ".json"),
      状态: 记.文件("状态.json"),
      停止依据: join(管理, "stop-basis.json"),
      停止: join(管理, "stop.json"),
    };
    const 改JSON = (路径, 改) => {
      const 原 = JSON.parse(readFileSync(路径, "utf8"));
      writeFileSync(路径, JSON.stringify(改(原), null, 2));
    };
    const 变化们 = [
      ["停止依据", () => 改JSON(路径们.停止依据, x => ({ ...x, 已确认停止: false }))],
      ["停止摘要", () => 改JSON(路径们.停止, x => ({ ...x, 停止依据摘要: "0".repeat(64) }))],
      ["停止轮次", () => 改JSON(路径们.停止, x => ({ ...x, 轮次: x.轮次 + 1 }))],
      ["状态阶段", () => 改JSON(路径们.状态, x => ({ ...x, 阶段: "结单中" }))],
      ["状态代次", () => 改JSON(路径们.状态, x => ({ ...x, 采集代次: 2 }))],
      ["证据完整性", () => 改JSON(路径们.证据, x => ({ ...x, 证据完整: false }))],
      ["凭证代次", () => 改JSON(路径们.凭证, x => ({ ...x, 采集代次: 2 }))],
      ["账本代次", () => 改JSON(路径们.账本, x => ({ ...x, 最近代次: 2 }))],
      ["交付正文", () => writeFileSync(路径们.交付, readFileSync(路径们.交付, "utf8") + "\n外部篡改\n")],
    ];
    for (const [名, 变更] of 变化们) {
      let 路径 = null;
      if (名.includes("停止")) 路径 = 名 === "停止依据" ? 路径们.停止依据 : 路径们.停止;
      else if (名.includes("状态")) 路径 = 路径们.状态;
      else if (名.includes("证据")) 路径 = 路径们.证据;
      else if (名.includes("凭证")) 路径 = 路径们.凭证;
      else if (名.includes("账本")) 路径 = 路径们.账本;
      else 路径 = 路径们.交付;
      const 原 = readFileSync(路径);
      try {
        变更();
        assert.equal(e.宿主.核实结单(项), false, 名 + "变化后不得释放");
        assert.equal(协调.读锁(工作树键).状态, "好", 名 + "变化后工作树锁仍保留");
        assert.equal(e.宿主.待核查执行().length, 1, 名 + "变化后保留占位");
      } finally {
        writeFileSync(路径, 原);
      }
    }
    assert.equal(e.宿主.核实结单(项), true, "恢复原件后应核验通过");
    assert.equal(协调.读锁(工作树键).状态, "不存在");
    assert.equal(协调.读锁("session:" + e.a).状态, "好");
    assert.deepEqual(e.宿主.待核查执行(), []);
    assert.equal(e.宿主.核实结单(项), false, "重复核实不得再次成功");
    assert.match(e.检查().reason, /待确认事项/);
  } finally {
    会话服务.flush = 原flush;
    t.mock.timers.reset();
    性能.mock.restore();
  }
});

test("D7.1 超时终态断点：停止记录冲突、终态发布失败与原件变化均保留占位", async t => {
  for (const 场景 of ["停止记录冲突", "终态发布失败", "终态前证据变化"]) {
    let 记环境 = null, 变异原文 = null, 状态路径 = null;
    const 注入 = x => {
      if (场景 === "终态发布失败" && x.操作 === "写状态" && x.阶段 === "已结束") return true;
      if (场景 === "终态前证据变化" && x.操作 === "读管理" && 记环境 && !变异原文) {
        try {
          const 状态 = JSON.parse(readFileSync(状态路径, "utf8"));
          if (状态.阶段 === "采集证据" && 状态.采集进度 === "已采集") {
            const 路径 = 记环境.文件("证据.json");
            const 原 = JSON.parse(readFileSync(路径, "utf8"));
            变异原文 = Buffer.from(JSON.stringify({ ...原, 证据完整: false }, null, 2));
            writeFileSync(路径, 变异原文);
          }
        } catch { /* ignore */ }
      }
      return false;
    };
    const e = await 时限环境(t, { taskTimeoutMs: 5000, 故障注入: 注入 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
    try {
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      记环境 = 记;
      状态路径 = 记.文件("状态.json");
      const 管理 = join(记.路径, "admin");
      if (场景 === "停止记录冲突") {
        mkdirSync(管理, { recursive: true });
        writeFileSync(join(管理, "stop.json"), Buffer.from("旧停止记录\n"));
      }
      writeFileSync(join(e.worktree, "sample.txt"), "断点场景改动\n");
      会话服务.flush = async () => true;
      e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
      e.agent.cancel = () => {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 结果 = await 取结果(执行中.结果, 场景);
      assert.deepEqual(结果, { ok: false }, 场景 + "不得宣告结单");
      const 状态 = 记.读("状态.json");
      if (场景 === "终态发布失败") assert.equal(状态.阶段, "结单中");
      else assert.equal(状态.阶段, "等待核查", 场景 + "应转等待核查");
      assert.equal(状态.需要人工核查, true);
      assert.notEqual(状态.状态, "超时", 场景 + "不得发布超时终态");
      assert.equal(协调.读锁(工作树键).状态, "好", 场景 + "应保留工作树锁");
      assert.equal(协调.读锁("session:" + e.a).状态, "好");
      if (场景 === "停止记录冲突") {
        assert.deepEqual(readFileSync(join(管理, "stop.json")), Buffer.from("旧停止记录\n"), "冲突停止记录必须原样保留");
      }
      if (场景 === "终态前证据变化") {
        assert.ok(变异原文, "应触发证据变化");
        assert.deepEqual(readFileSync(记.文件("证据.json")), 变异原文, "变化原件必须保留");
        assert.equal(existsSync(join(管理, "stop.json")), false);
      }
      const 待 = e.宿主.待核查执行();
      assert.equal(待.length, 1, 场景 + "应保留占位");
      assert.equal(e.宿主.核实结单(待[0]), false);
      assert.equal(e.宿主.释放(e.ref), false);
      assert.match(e.检查().reason, /待确认事项/);
      await e.宿主.关闭();
      const 新 = await e.打开();
      const 待2 = 新.宿主.待核查执行();
      assert.equal(待2.length, 1, 场景 + "重启后保留占位");
      assert.equal(新.宿主.核实结单(待2[0]), false);
      assert.equal(协调.读锁(工作树键).状态, "好");
      assert.equal(记.读("状态.json").需要人工核查, true);
      assert.notEqual(记.读("状态.json").状态, "超时");
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});

test("D7.1 超时终态：证明提交失败与丢回执重启均按实际提交结果复核", async t => {
  const 故障 = 注入占位故障(t);
  for (const 提交后 of [false, true]) {
    const e = await 低层时限环境(t, { taskTimeoutMs: 5000 });
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 会话服务 = e.ctx.get("sessions");
    const 原flush = 会话服务.flush;
    const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
    try {
      故障(2, 提交后);
      const 执行中 = await 开始挂起执行(e);
      await 等执行状态(e);
      const 记 = e.记录(e.宿主);
      const 管理 = join(记.路径, "admin");
      writeFileSync(join(e.worktree, "sample.txt"), "证明断点改动\n");
      会话服务.flush = async () => true;
      e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
      e.agent.cancel = () => {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
        return Promise.resolve();
      };
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 结果 = await 取结果(执行中.结果, "证明断点" + 提交后);
      assert.equal(结果.ok, false, "证明写入异常时不得直接宣告成功");
      assert.equal(记.读("状态.json").状态, "超时", "终态已写但摘要未确认时保留现场");
      assert.equal(记.读("状态.json").阶段, "已结束");
      assert.equal(existsSync(join(管理, "stop.json")), true);
      assert.equal(existsSync(记.文件("证据.json")), true);
      assert.equal(existsSync(记.文件("diff.txt")), true);
      assert.equal(执行中.投递次数(), 1);
      await e.宿主.关闭();
      const 新 = await e.打开();
      const 待 = 新.宿主.待核查执行();
      assert.equal(待.length, 1, "重启后保留待核查占位");
      const 项 = 待[0];
      assert.equal(新.宿主.核实结单(项), 提交后, "仅在摘要已提交时可按实际记录复核放行");
      assert.equal(协调.读锁(工作树键).状态, 提交后 ? "不存在" : "好");
      assert.equal(新.宿主.释放(e.ref), 提交后);
      assert.equal(新.宿主.待核查执行().length, 提交后 ? 0 : 1);
      assert.equal(执行中.投递次数(), 1, "重启不得重投");
    } finally {
      会话服务.flush = 原flush;
      t.mock.timers.reset();
      性能.mock.restore();
    }
  }
});


test("D7.1 超时终态：释放前工作树锁换主保留占位与提问保护", async t => {
  const e = await 低层时限环境(t, { taskTimeoutMs: 5000 });
  let 假时 = 0;
  const 性能 = t.mock.method(performance, "now", () => 假时);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { 盒 } = 创建模拟收件箱();
  e.agent.inbox = 盒;
  const 会话服务 = e.ctx.get("sessions");
  const 原flush = 会话服务.flush;
  const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
  try {
    const 执行中 = await 开始挂起执行(e);
    await 等执行状态(e);
    const 记 = e.记录(e.宿主);
    writeFileSync(join(e.worktree, "sample.txt"), "换锁场景改动\n");
    会话服务.flush = async () => true;
    e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
    e.agent.cancel = () => {
      e.agent.status = "idle";
      e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
      return Promise.resolve();
    };
    假时 = 5000;
    t.mock.timers.tick(5000);
    const 结果 = await 取结果(执行中.结果);
    assert.deepEqual(结果, { ok: true, value: { executionId: 记.id } });
    const [项] = e.宿主.待核查执行();
    assert.ok(项);
    const 旧锁 = 协调.读锁(工作树键);
    assert.equal(旧锁.状态, "好");
    assert.equal(协调.释放锁(工作树键, 旧锁.值.令牌), true);
    const 新锁 = 协调.尝试取锁(工作树键, { 编号: "other-owner" });
    assert.equal(新锁.ok, true);
    assert.equal(e.宿主.核实结单(项), false, "锁换主后不得释放");
    assert.equal(协调.读锁(工作树键).值.令牌, 新锁.令牌, "异主锁不得被清理");
    assert.equal(e.宿主.待核查执行().length, 1);
    assert.match(e.检查().reason, /待确认事项/);
    assert.equal(协调.读锁("session:" + e.a).状态, "好");
  } finally {
    会话服务.flush = 原flush;
    t.mock.timers.reset();
    性能.mock.restore();
  }
});


test("D7.1 超时首次采证首次写入竞争：每次实际替换前不覆盖既有文件，正常重试成功", async t => {
  const 原link = fs.linkSync;
  const 控制 = {
    启用: false, 目标: null, 场景: "", 正常: false, 次数: 0, 首次失败: false,
    动作异常: null, 冲突内容: null, 冲突路径: null, 旧账本路径: null, 旧账本内容: null,
  };
  fs.linkSync = (从, 到) => {
    if (!控制.启用) return 原link(从, 到);
    if (!控制.目标 || 规范化路径(到) !== 控制.目标) return 原link(从, 到);
    控制.次数 += 1;
    if (控制.次数 === 1) {
      fs.mkdirSync(到);
      try {
        return 原link(从, 到);
      } catch (err) {
        控制.首次失败 = true;
        try {
          fs.rmdirSync(到);
          if (控制.场景 === "账本旧归属") {
            mkdirSync(dirname(控制.旧账本路径), { recursive: true });
            writeFileSync(控制.旧账本路径, 控制.旧账本内容);
          } else if (!控制.正常) {
            writeFileSync(到, 控制.冲突内容);
          }
        } catch (e2) { 控制.动作异常 = e2; }
        throw err;
      }
    }
    return 原link(从, 到);
  };
  syncBuiltinESMExports();
  const 场景们 = ["意图", "暂存正文", "暂存清单", "交付正文", "证据", "凭证", "账本", "账本旧归属"];
  try {
    for (const 场景 of 场景们) {
      for (const 正常 of 场景 === "账本旧归属" ? [false] : [false, true]) {
        Object.assign(控制, {
          启用: false, 目标: null, 场景, 正常, 次数: 0, 首次失败: false,
          动作异常: null, 冲突内容: null, 冲突路径: null, 旧账本路径: null, 旧账本内容: null,
        });
        const e = await 时限环境(t, { taskTimeoutMs: 5000 });
        let 假时 = 0;
        const 性能 = t.mock.method(performance, "now", () => 假时);
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const { 盒 } = 创建模拟收件箱();
        e.agent.inbox = 盒;
        const 会话服务 = e.ctx.get("sessions");
        const 原flush = 会话服务.flush;
        const 协调 = 取协调器(e.协调目录), 工作树键 = "worktree:" + 规范化路径(e.worktree);
        try {
          const 执行中 = await 开始挂起执行(e);
          await 等执行状态(e);
          const 记 = e.记录(e.宿主);
          const 管理 = join(记.路径, "admin");
          const 队列键 = createHash("sha256").update(规范化路径(记.路径)).digest("hex").slice(0, 10);
          const 执行键 = createHash("sha256").update(记.id).digest("hex").slice(0, 10);
          const 当前队列 = 记.读("状态.json").队列;
          const 意图路径 = join(管理, "采集意图", 记.id + "." + 队列键 + "." + 执行键 + ".json");
          const 暂存正文路径 = join(管理, "采集暂存", 记.id + "." + 队列键 + "." + 执行键 + ".diff.txt");
          const 暂存清单路径 = join(管理, "采集暂存", 记.id + "." + 队列键 + "." + 执行键 + ".json");
          const 交付路径 = 记.文件("diff.txt");
          const 证据路径 = 记.文件("证据.json");
          const 凭证路径 = 记.文件("证据凭证.json");
          const 账本路径 = join(管理, "采集账本", 记.id + "." + 队列键 + "." + 执行键 + ".json");
          const 旧账本路径 = join(管理, 记.id + "-采集账本.json");
          const 目标路径 = 场景 === "意图" ? 意图路径 :
            场景 === "暂存正文" ? 暂存正文路径 :
            场景 === "暂存清单" ? 暂存清单路径 :
            场景 === "交付正文" ? 交付路径 :
            场景 === "证据" ? 证据路径 :
            场景 === "凭证" ? 凭证路径 : 账本路径;
          控制.冲突内容 = Buffer.from("竞争文件-" + 场景 + "\n");
          控制.旧账本内容 = Buffer.from(JSON.stringify({
            版本: 2, 编号: 记.id, 队列: 当前队列, 执行ID: 记.id,
            工作区: 规范化路径(e.worktree),
            条们: [{ 代次: 1, 摘要: "旧摘要", 字节: 3, 时间: "2026-01-01T00:00:00.000Z",
              补采: false, 完整: true, 类别: null, 截断: false, 失败项: [], 审计版本: 1, 审计摘要: "旧" }],
            最近代次: 1, 最近摘要: "旧摘要", 最近字节: 3, 最近时间: "2026-01-01T00:00:00.000Z",
            更新时间: "2026-01-01T00:00:00.000Z",
          }, null, 2));
          Object.assign(控制, {
            目标: 规范化路径(目标路径), 冲突路径: 目标路径,
            旧账本路径, 旧账本内容: 控制.旧账本内容,
          });
          writeFileSync(join(e.worktree, "sample.txt"), "首次写入竞争改动\n");
          会话服务.flush = async () => true;
          e.agent.whenIdle = async () => { e.agent.status = "idle"; return undefined; };
          e.agent.cancel = () => {
            e.agent.status = "idle";
            e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
            return Promise.resolve();
          };
          控制.启用 = true;
          假时 = 5000;
          t.mock.timers.tick(5000);
          const 结果 = await 取结果(执行中.结果, 场景 + (正常 ? "正常" : "冲突") + "未结束本地等待");
          assert.equal(控制.首次失败, true, 场景 + "必须确认首次 linkSync 实际失败");
          assert.equal(控制.动作异常, null, 场景 + "动作异常");
          if (正常) {
            assert.equal(控制.次数, 2, 场景 + "应完成无冲突第二次替换");
            await 断言超时成功(e, 记, 结果, 场景 + "正常重试");
            assert.equal(existsSync(账本路径), true);
            assert.equal(JSON.parse(readFileSync(账本路径, "utf8")).最近代次, 1);
            assert.equal(existsSync(旧账本路径), false);
          } else {
            assert.deepEqual(结果, { ok: false }, 场景 + "竞争写盘失败不得宣告成功");
            assert.equal(控制.次数, 1, 场景 + "竞争出现后不得再次实际替换");
            if (场景 === "账本旧归属") {
              assert.equal(existsSync(旧账本路径), true, "归属本次的旧版账本不得删除");
              assert.deepEqual(readFileSync(旧账本路径), 控制.旧账本内容, 场景 + "旧版本次账本必须逐字节保留");
              assert.equal(existsSync(账本路径), false, "不得另建新版账本");
            } else {
              assert.equal(existsSync(控制.冲突路径), true, 场景 + "竞争原件不得删除");
              assert.deepEqual(readFileSync(控制.冲突路径), 控制.冲突内容, 场景 + "竞争文件必须逐字节保留");
              assert.equal(existsSync(账本路径), 场景 === "账本" ? true : false);
              if (场景 === "账本") assert.deepEqual(readFileSync(账本路径), 控制.冲突内容);
            }
            const 状态 = 记.读("状态.json");
            assert.equal(状态.阶段, "等待核查", 场景 + "应转等待核查");
            assert.equal(状态.需要人工核查, true);
            assert.equal(状态.拟定终态, "超时");
            assert.notEqual(状态.采集进度, "已采集");
            assert.equal(existsSync(join(管理, "stop.json")), false);
            assert.equal(协调.读锁(工作树键).状态, "好", 场景 + "不得放锁");
            assert.equal(协调.读锁("session:" + e.a).状态, "好", 场景 + "不得放会话锁");
            const 意图们 = existsSync(join(管理, "采集意图")) ? readdirSync(join(管理, "采集意图")).filter(n => n.endsWith(".json")) : [];
            assert.ok(意图们.length >= 1, 场景 + "不得清理采集意图");
            const 暂存目录 = join(管理, "采集暂存");
            const 暂存们 = existsSync(暂存目录) ? readdirSync(暂存目录) : [];
            if (场景 !== "意图") assert.ok(暂存们.length >= 1, 场景 + "不得清理已有暂存");
            const 残余临时 = [];
            for (const 目录 of [记.路径, join(管理, "采集意图"), 暂存目录, join(管理, "采集账本")]) {
              if (existsSync(目录)) for (const 名 of readdirSync(目录)) if (名.startsWith(".") && 名.endsWith(".tmp")) 残余临时.push(join(目录, 名));
            }
            assert.deepEqual(残余临时, [], 场景 + "不得残留临时文件");
            const 待 = e.宿主.待核查执行();
            assert.equal(待.length, 1, 场景 + "应保留占位");
            assert.equal(e.宿主.核实结单(待[0]), false);
            assert.equal(e.宿主.释放(e.ref), false);
            assert.match(e.检查().reason, /待确认事项/);
          }
        } finally {
          控制.启用 = false;
          会话服务.flush = 原flush;
          t.mock.timers.reset();
          性能.mock.restore();
        }
      }
    }
  } finally {
    控制.启用 = false;
    fs.linkSync = 原link;
    syncBuiltinESMExports();
  }
});

test("D7.1 超时首次采证：目标在核验后被抢占也不覆盖，静态更新仍可替换", async t => {
  const { 原子写文件 } = await import("../lib/atomic.js");
  const dir = mkdtempSync(join(tmpdir(), "wb-first-write-"));
  const target = join(dir, "proof");
  const original = fs.linkSync;
  try {
    let hit = 0;
    fs.linkSync = (from, to) => {
      if (to === target) {
        hit++;
        writeFileSync(target, "其他记录", { flag: "wx" });
      }
      return original(from, to);
    };
    syncBuiltinESMExports();
    const r = 原子写文件(target, "本次记录", () => true, { 不覆盖: true });
    assert.equal(hit, 1);
    assert.equal(r.ok, false);
    assert.equal(readFileSync(target, "utf8"), "其他记录");
    assert.deepEqual(readdirSync(dir), ["proof"]);
    assert.ok(原子写文件(target, "正常更新").ok);
    assert.equal(readFileSync(target, "utf8"), "正常更新");
  } finally {
    fs.linkSync = original;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const 领取 of [false, true]) test("D7.1 管道到期：查询与原号重试区分" + (领取 ? "执行超时" : "到期未领取"), async t => {
  const e = await 任务站(t, "delivery");
  const { agent, client, 派, taskId, 终态, ctx, 发, 宿主 } = e;
  ctx.provide("agents", { get: id => id === e.a ? agent : undefined });
  const { 盒 } = 创建模拟收件箱();
  agent.inbox = 盒;
  agent.status = "running";
  agent.cancel = async () => {
    agent.status = "idle";
    发("turn/end", { turn: 3, reason: { kind: "aborted" } });
  };
  const 投递 = t.mock.method(agent, "followup", 消息 => {
    if (!领取) return 盒.nextTurn.push(消息);
    发("turn/start", { turn: 3 });
    发("user/message", { id: 消息.id });
  });
  assert.equal((await client.发(派)).state, "accepted");
  for (let i = 0; i < 200 && !投递.mock.callCount(); i++) await 等待(20);
  assert.equal(投递.mock.callCount(), 1);
  await 等执行状态(e, 领取 ? "已领取" : "已投递");
  const 性能 = t.mock.method(performance, "now", () => 1e12);
  try {
    发("assistant/message", { turn: 3, message: { content: [{ type: "text", text: "到期" }] } });
    await 时限事件循环();
  } finally { 性能.mock.restore(); }
  const 预期 = { state: 领取 ? "timeout" : "expired_unclaimed", taskId };
  assert.deepEqual(await 终态(), 预期);
  assert.deepEqual(await client.发(派), 预期);
  assert.equal(投递.mock.callCount(), 1);
  assert.deepEqual(宿主.待核查执行(), []);
  assert.equal((await e.已绑定())[0].callCount, 领取 ? 1 : 0);
  const r = await client.发({ ...e.查, op: "result" });
  assert.equal(r.state, 预期.state);
  assert.equal(r.cleanup, 领取 ? "released" : "unclaimed");
  if (领取) assert.equal(r.delivery.generation, 1);
  else assert.equal(r.delivery, null);
});

for (const 情况 of ["提交前失败", "提交后丢回执", "停止依据变化", "注入交付", "伪造领取时间"]) {
  test("D7.1 未执行证明重启：" + 情况, async t => {
    const 故障 = 注入占位故障(t);
    const 计数 = 模拟计数故障(t);
    const e = await 低层时限环境(t, { taskTimeoutMs: 5000 });
    const { 盒, 记录 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    let 假时 = 0;
    const 性能 = t.mock.method(performance, "now", () => 假时);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      if (情况.startsWith("提交")) 故障(2, 情况 === "提交后丢回执");
      const 投递 = await 开始未领取投递(e, 盒);
      const 记 = e.记录();
      writeFileSync(join(e.worktree, "sample.txt"), "无关工作");
      假时 = 5000;
      t.mock.timers.tick(5000);
      const 结果 = await 取结果(投递.结果P);
      assert.equal(结果.ok, !情况.startsWith("提交"));
      assert.equal(记.读("状态.json").领取时间, null);
      assert.equal(existsSync(记.文件("diff.txt")), false);
      assert.equal(记录.摘除.length, 1);
      await e.宿主.关闭();
      if (情况 === "停止依据变化") writeFileSync(join(记.路径, "admin", "stop-basis.json"), "{}");
      if (情况 === "注入交付") writeFileSync(记.文件("diff.txt"), "无关工作");
      if (情况 === "伪造领取时间") writeFileSync(记.文件("状态.json"),
        JSON.stringify({ ...记.读("状态.json"), 领取时间: new Date().toISOString() }));
      const 新 = await e.打开();
      const [项] = 新.宿主.待核查执行();
      assert.ok(项);
      const 放行 = 情况 === "提交后丢回执";
      assert.equal(新.宿主.核实结单(项), 放行);
      assert.equal(新.宿主.核实结单(项), false);
      assert.equal(新.宿主.待核查执行().length, 放行 ? 0 : 1);
      assert.equal(计数.写次数(), 0);
      assert.equal(记录.摘除.length, 1);
    } finally { t.mock.timers.reset(); 性能.mock.restore(); }
  });
}

for (const 场景 of ["登记代理消失", "工作树换主", "分支变化", "交付变化", "停止记录冲突", "终态重试依据变化", "未领取原消息重现"]) {
  test("D7.1 终态写入保护：" + 场景, async t => {
    let 修订, 命中 = 0;
    const 注入 = x => {
      if (修订 && !命中 && x.操作 === "写状态" && x.阶段 === "已结束" &&
          !["停止记录冲突", "终态重试依据变化"].includes(场景)) {
        命中++;
        修订();
      }
      return false;
    };
    const e = await 时限环境(t, { taskTimeoutMs: 5000, 故障注入: 注入 });
    let 时间 = 0;
    const 性能 = t.mock.method(performance, "now", () => 时间);
    const { 盒 } = 创建模拟收件箱();
    e.agent.inbox = 盒;
    const 协调 = 取协调器(e.协调目录), 键 = "worktree:" + 规范化路径(e.worktree);
    let 新锁;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const 原改名 = fs.renameSync, 原链接 = fs.linkSync;
    try {
      const 未领 = 场景 === "未领取原消息重现";
      const 执行 = 未领 ? await 开始未领取投递(e, 盒) : await 开始挂起执行(e);
      if (!未领) await 等执行状态(e);
      const 记 = e.记录(), 管理 = join(记.路径, "admin");
      const stop = join(管理, "stop.json");
      修订 = () => {
        if (未领) 盒.nextStep.push(执行.原消息);
        if (场景 === "登记代理消失") e.代理登记.当前 = null;
        if (场景 === "分支变化") e.git("switch", "-c", "new-branch");
        if (场景 === "交付变化") fs.appendFileSync(记.文件("diff.txt"), "变化");
        if (场景 === "工作树换主") {
          协调.释放锁(键, 协调.读锁(键).值.令牌);
          新锁 = 协调.尝试取锁(键, { 编号: "new-owner" });
        }
      };
      if (场景 === "停止记录冲突") fs.linkSync = (从, 到) => {
        if (到 === stop && !命中) { 命中++; writeFileSync(到, "保留原件", { flag: "wx" }); }
        return 原链接(从, 到);
      };
      if (场景 === "终态重试依据变化") fs.renameSync = (从, 到) => {
        if (到 === 记.文件("状态.json") && !命中 && JSON.parse(readFileSync(从)).阶段 === "已结束") {
          命中++;
          writeFileSync(join(管理, "stop-basis.json"), "{}");
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        return 原改名(从, 到);
      };
      syncBuiltinESMExports();
      e.agent.cancel = async () => {
        e.agent.status = "idle";
        e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
      };
      时间 = 5000;
      t.mock.timers.tick(5000);
      assert.deepEqual(await 取结果(未领 ? 执行.结果P : 执行.结果), { ok: false });
      assert.equal(命中, 1);
      const 状态 = 记.读("状态.json");
      assert.notEqual(状态.阶段, "已结束");
      assert.equal(状态.工作区可接单, false);
      const [项] = e.宿主.待核查执行();
      assert.ok(项);
      assert.equal(e.宿主.核实结单(项), false);
      assert.equal(协调.读锁(键).状态, "好");
      if (场景 === "工作树换主") assert.equal(协调.读锁(键).值.令牌, 新锁.令牌);
      if (场景 === "停止记录冲突") assert.equal(readFileSync(stop, "utf8"), "保留原件");
      if (场景 === "分支变化") assert.equal(e.git("branch", "--show-current").toString().trim(), "new-branch");
    } finally {
      fs.renameSync = 原改名;
      fs.linkSync = 原链接;
      t.mock.timers.reset();
      性能.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

// 低层用例装配当前对话执行器，旧回环用例仅加载历史插件夹具。目录内没有 Git 仓库或项目规则。
async function 直接任务站(t, 启用回环 = false, taskTimeoutMs) {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-session-")));
  const 目录 = join(根, "db"), 协调目录 = join(根, "coord");
  mkdirSync(协调目录);
  const 同目录 = join(根, "材料");
  mkdirSync(同目录);
  const rows = ["aaaaaaaa", "bbbbbbbb", "cccccccc"].map((短, i) => ({
    header: { id: "session-" + 短 + "-1", createdAt: 100 + i, ...(i && { cwd: 同目录 }) },
  }));
  const { ctx, live, 上线 } = await 隔离宿主(t, {
    服务: { configEditor: { entries: () => [] } }, rows, worktree: 根, 按项目: true,
  });
  const agents = new Map();
  let 次数 = 0;
  for (const session of [live, ...rows.slice(1).map(r => 上线(r.header).live)]) {
    const agent = {
      session, status: "idle", inbox: { nextTurn: [], nextStep: [] },
      whenIdle: async () => {}, 已投: Promise.withResolvers(),
      followup(消息) {
        this.已投.resolve(消息);
        this.已投 = Promise.withResolvers();
        this.status = "running";
        const turn = ++次数;
        const 发 = (type, data) => session.append(type, data,
          type.endsWith("/message") ? { surfaceOp: "append" } : undefined);
        const 回 = (step, content) => 发("assistant/message", {
          turn, step, message: { role: "assistant", source: { kind: "model" }, content },
        });
        发("turn/start", { turn });
        发("step/start", { turn, step: 1 });
        发("user/message", { role: "user", source: { kind: "runtime-context", form: "snapshot" }, id: randomUUID() });
        发("user/message", 消息);
        发("user/message", { role: "user", source: { kind: "time-context", form: "snapshot" }, id: randomUUID() });
        if (!this.仅文本) 回(1, [{ type: "text", text: "中间步骤" }, { type: "tool-call", id: "first" }]);
        发("step/end", { turn, step: 1 });
        this.完成 = (text, 补入量身上下文 = false) => {
          发("step/start", { turn, step: 2 });
          if (补入量身上下文) {
            for (const kind of ["liangshen-tool-catalog", "liangshen-working-context"]) {
              发("user/message", { id: randomUUID(), role: "user", source: { kind },
                content: [{ type: "text", text: "不应返回的上下文" }] });
            }
          }
          回(2, [{ type: "reasoning", text: "隐藏思考" }, { type: "text", text }]);
          发("step/end", { turn, step: 2 });
          发("turn/end", { turn, reason: { kind: "completed" } });
          this.status = "idle";
        };
      },
    };
    agents.set(session.id, agent);
  }
  ctx.provide("agents", agents);
  ctx.provide("jobs", { list(id) { assert.ok(agents.has(id)); return []; } });
  ctx.on("session/flush", session => assert.equal(agents.get(session.id)?.session, session));
  ctx.provide("sessionController", { resolveAgent: async id => ({ agent: agents.get(id) }) });
  const 路由 = new AbortController();
  const owner = { principal: { kind: "owner" }, interactions: "answer", signal: 路由.signal };
  const hook = registerHooks({ resolve: (名, ctx, next) => 名 === "@deepseek-ai/dsh-llm"
    ? { shortCircuit: true, url: 模块地址("dsh-llm") } : next(名, ctx) });
  let 内核;
  try { 内核 = await import("../lib/index.js"); }
  finally { hook.deregister(); }
  if (启用回环) {
    const 登录 = await 本机测试登录(ctx);
    const { 取管理站摘要, 取宿主登记表 } = await import("../lib/panel-host.js");
    const 插件 = ctx.plugin(await import("./legacy-index.mjs"), await 初始化个人面板(目录, 协调目录));
    t.after(async () => {
      await 插件.dispose();
      for (let i = 0; i < 300 && 取宿主登记表(ctx).个人入口; i++) await 等待(10);
      assert.equal(取宿主登记表(ctx).个人入口, undefined);
      rmSync(根, { recursive: true, force: true });
    });
    for (let i = 0; i < 300 && !取管理站摘要(ctx).有路由; i++) await 等待(10);
    assert.equal(取管理站摘要(ctx).成员数, 1);
    return { ...登录, agents, origin: ctx.get("webServer").getOrigin(), 次数: () => 次数 };
  }
  const 库 = { 目录, 库号: await 初始化占位库(目录) };
  const 启动 = () => 内核.启动对话执行宿主(ctx, 库, {
    协调目录, taskTimeoutMs, 当前管理入口: o => o === owner ? 路由.signal : null,
    connection: { createPeer(opts) {
      const c = new AbortController();
      return { ...opts, signal: c.signal, dispose: () => c.abort() };
    } },
  });
  let 端 = await 启动();
  async function 重载() {
    await 端.宿主.关闭();
    端 = await 启动();
    return 端.管理;
  }
  t.after(async () => {
    await 端.宿主.关闭();
    rmSync(根, { recursive: true, force: true });
  });
  const m = 端.管理;
  const 受限 = i => ctx.get("tools").checkGuards({
    name: "ask_user_question", agent: agents.get(rows[i].header.id),
  });
  function 客户() {
    let credential;
    const c = 端.建立临时客户端(b => { credential = b.toString("base64url"); return true; });
    async function 先取(x) {
      const 请求 = { ...x, credential };
      const 回执 = await c.请求(请求);
      return () => c.核对答复(请求, 回执);
    }
    return { 先取, 发: async x => (await 先取(x))() };
  }
  async function 绑定(i, 发码后登记 = false) {
    const 初始 = 发码后登记 ? null : 客户();
    const id = rows[i].header.id, sessionShort = id.split("-")[1];
    const 列 = await m.列出对话(owner);
    assert.ok(列.ok, 列.reason);
    const 项 = 列.items.find(x => x.sessionShort === sessionShort);
    assert.ok(项?.choiceId, JSON.stringify(列));
    const 选 = await m.预览对话(owner, 项.choiceId);
    const actions = ["dispatch", "status", "reply"];
    assert.deepEqual(选.actions, actions);
    const 码 = await m.签发绑定码(owner, 选.selectionId);
    assert.ok(码.ok, 码.reason);
    if (发码后登记) await 等待(20);
    const { 先取, 发 } = 初始 || 客户();
    const { requestId, state } = await 发({ op: "apply", code: 码.code });
    assert.equal(state, "pending");
    const 待 = m.列出待绑定(owner).items.find(x => x.sessionShort === sessionShort);
    const 页 = m.核对申请(owner, 待.reviewChoiceId);
    assert.deepEqual(页.actions, actions);
    for (const obj of [项, 选, 待, 页]) {
      for (const k of ["worktree", "worktreeShort", "cwd", "branch", "sessionId"]) assert.ok(!(k in obj), k);
    }
    assert.deepEqual(await m.决定申请(owner, 页.reviewId, "approve"), { ok: true, approved: true });
    assert.deepEqual((await 发({ op: "status", requestId })).actions, actions);
    const agent = agents.get(id);
    async function 派(text) {
      const taskId = randomUUID();
      const 等 = { taskId, requestId, op: "wait", waitSeconds: 5 };
      const 取 = { taskId, requestId, op: "reply", offset: 0, limit: 8192 };
      const 任务 = { taskId, requestId, op: "dispatch", body: Buffer.from(text).toString("base64url") };
      const 已投 = agent.已投.promise;
      assert.deepEqual(await 发(任务), { taskId, state: "accepted" });
      const 消息 = await Promise.race([已投, 发(等)]);
      assert.ok(消息.content?.[0].text.endsWith(text), JSON.stringify(消息));
      return { taskId, 等, 取, 任务 };
    }
    return { 先取, 发, 派, agent, requestId };
  }
  return { m, owner, 绑定, 客户, 受限, 目录, 重载, 次数: () => 次数 };
}

test("派单02.2 会话存储跨轮裁剪后重载，按原件预览，明确确认后才释放", async t => {
  const e = await 直接任务站(t), { owner } = e;
  const { 发, 派, agent } = await e.绑定(0);
  const live = agent.session;
  const message = { role: "tool", source: { kind: "tool", callId: "prior" }, id: randomUUID(),
    toolCallId: "prior", content: [{ type: "text", text: "前轮内容" }] };
  live.append("turn/start", { turn: 0 });
  const seq = live.seq;
  live.append("tool/result", { turn: 0, step: 2, message }, { surfaceOp: "append" });
  live.append("turn/end", { turn: 0, reason: { kind: "completed" } });
  agent.仅文本 = true;
  const 单 = await 派("旧单");
  for (let i = 0; i < 70; i++) live.append("request/header", { header: {} });
  live.append("compaction/prune", { shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq], shadowedTokenCount: 1 });
  live.append("tool/result", { turn: 0, step: 2, message: { ...message, content: [{ type: "text", text: "已裁剪" }] } },
    { sourceEventSeqs: [seq], surfaceOp: { op: "replace", startSeq: seq, endSeq: seq } });
  agent.whenIdle = async () => { throw new Error("模拟旧版收尾中断"); };
  agent.完成("回复", true);
  assert.equal((await 发(单.等)).state, "needs_review");
  agent.whenIdle = async () => {};
  const m = await e.重载();
  const [行] = m.列出核查(owner, () => true).items;
  const p = await m.预览核查(owner, 行.choiceId, () => true);
  assert.equal(p.turn, 1);
  assert.doesNotMatch(JSON.stringify(p), /前轮内容|已裁剪|旧单|回复/);
  assert.ok(e.受限(0));
  assert.equal((await m.确认核查(owner, p.reviewId, () => true)).released, true);
  assert.equal(e.受限(0), undefined);
  assert.equal(e.次数(), 1);
  assert.deepEqual((await e.重载()).列出核查(owner, () => true).items, []);
});

test("派单02 重载后仍保留原占位，核查绑定原登录和原轮次，失效确认不清理", async t => {
  const e = await 直接任务站(t), { owner, 受限 } = e;
  const { 发, 派, agent } = await e.绑定(0);
  agent.仅文本 = true;
  const 单 = await 派("任务原文");
  agent.whenIdle = async () => { throw new Error("原执行器收尾中断"); };
  agent.完成("答复原文");
  assert.equal((await 发(单.等)).state, "needs_review");
  agent.whenIdle = async () => {};
  const m = await e.重载();
  const 预览 = async m => {
    const 列 = m.列出核查(owner, () => true);
    assert.equal(列.items.length, 1);
    const p = await m.预览核查(owner, 列.items[0].choiceId, () => true);
    assert.equal(p.ok, true);
    return p.reviewId;
  };
  const 旧 = await 预览(m);
  assert.ok(受限(0));
  assert.equal((await m.确认核查({ ...owner }, 旧, () => true)).ok, false);
  const 新 = await e.重载();
  assert.equal((await 新.确认核查(owner, 旧, () => true)).ok, false);
  const 失效 = await 预览(新);
  assert.equal((await 新.确认核查(owner, 失效, () => false)).ok, false);
  assert.equal((await 新.确认核查(owner, 失效, () => true)).ok, false);
  assert.ok(受限(0));
  const 核实 = await 预览(新);
  const 两次 = await Promise.all([1, 2].map(() => 新.确认核查(owner, 核实, () => true)));
  assert.equal(两次.filter(x => x.released).length, 1);
  assert.equal(受限(0), undefined);
  assert.equal(受限(1), undefined);
  assert.equal(e.次数(), 1);
  assert.equal(readdirSync(e.目录, { recursive: true }).filter(x => x.endsWith("stop.json")).length, 0);
  assert.deepEqual((await e.重载()).列出核查(owner, () => true).items, []);
});

// 用单调时钟驱动任务和等待的独立截止，授权时刻单独调整。测试不做真实长等待。
for (const 场景 of ["续等", "执行截止", "中断来源不符", "授权截止", "客户端先截止"]) {
  test("派单02.3 对话直连十五分钟等待、显式二十分钟执行与授权独立：" + 场景, { timeout: 15000 }, async t => {
    const e = await 直接任务站(t, false, 1200000);
    const { 发, 派, agent } = await e.绑定(0, 场景 === "授权截止");
    const expiresAt = e.m.绑定总表(e.owner).bound[0].expiresAt;
    assert.ok(Number.isSafeInteger(expiresAt));
    const 起点 = Math.ceil(performance.now());
    let 现在 = 起点, 取消次数 = 0;
    const 时钟 = t.mock.method(performance, "now", () => 现在);
    const 原定时 = globalThis.setTimeout, 定时们 = new Map();
    const 计时 = t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
      const 定时 = 原定时(fn, ms, ...args);
      if ([900000, 1200000].includes(ms)) 定时们.set(ms, { fn, 定时 });
      return 定时;
    });
    const 前进 = async ms => {
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(定时们.has(ms), "缺少独立定时 " + ms);
      现在 = 起点 + ms;
      定时们.get(ms).fn();
    };
    agent.cancel = (原因, 选项) => {
      取消次数++;
      assert.deepEqual(选项, { keepInbox: true });
      assert.match(原因.reason, /^任务超时：/);
      agent.session.append("turn/end", { turn: 1, reason: { kind: "aborted",
        reason: 场景 === "中断来源不符" ? { kind: "user" } : 原因 } });
      agent.status = "idle";
    };
    try {
      const 单 = await 派("独立截止验证");
      const 等待项 = 发({ ...单.等, waitSeconds: 900 });
      await 前进(900000);
      assert.deepEqual(await 等待项, { taskId: 单.taskId, state: "wait_elapsed", progress: "running", canResume: true });
      assert.equal(取消次数, 0);
      assert.equal((await 发(单.任务)).state, "running");
      const 续等 = 发({ ...单.等, waitSeconds: 600 });
      await new Promise(resolve => setImmediate(resolve));
      if (场景 === "续等") {
        现在 = 起点 + 1199000;
        agent.完成("按需读取");
        assert.deepEqual(await 续等, { taskId: 单.taskId, state: "completed" });
        assert.equal(Buffer.from((await 发(单.取)).body, "base64url").toString(), "按需读取");
        assert.equal(取消次数, 0);
      } else if (场景.endsWith("截止") && 场景 !== "执行截止") {
        const 失效 = 场景 === "授权截止" ? { state: "unavailable" } : null;
        const 墙钟 = t.mock.method(Date, "now", () => expiresAt);
        try {
          assert.deepEqual(await 发(单.任务), 失效);
          assert.deepEqual(await 续等, 失效);
          await 前进(1200000);
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(取消次数, 0);
          assert.ok(e.受限(0));
          agent.完成("迟到答复不回传");
        } finally { 墙钟.mock.restore(); }
        assert.deepEqual(await 发(单.取), 失效);
      } else {
        await 前进(1200000);
        const state = 场景 === "执行截止" ? "timeout" : "needs_review";
        assert.deepEqual(await 续等, { taskId: 单.taskId, state });
        assert.equal(取消次数, 1);
        assert.deepEqual(await 发(单.取), { state: "unavailable" });
        assert.equal((await 发(单.任务)).state, state);
      }
      assert.equal(e.次数(), 1);
    } finally {
      时钟.mock.restore();
      计时.mock.restore();
      for (const { 定时 } of 定时们.values()) clearTimeout(定时);
    }
  });
}

test("RC6 旧项目的交付权限不授予对话直选和读取答复", async t => {
  const { client, origin, headers, 派, 查 } = await 任务站(t, "delivery");
  const 旧 = (await (await fetch(origin + "/api/waybill/v1/overview", { headers })).json()).capabilities;
  assert.equal(旧.projectScope, true);
  assert.ok(!旧.sessionScope);
  const r = await fetch(origin + "/api/waybill/v1/sessions/list", { method: "POST", headers, body: "{}" });
  assert.equal(r.status, 400);
  await r.text();
  assert.equal((await client.发(派)).state, "accepted");
  assert.equal((await client.发({ ...查, op: "wait", waitSeconds: 30 })).state, "completed");
  assert.deepEqual(await client.发({ ...查, op: "reply", offset: 0, limit: 4 }), { state: "unavailable" });
  assert.equal((await client.发(查)).state, "completed");
});

async function 对话回环管理(t) {
  const { origin, agents, 次数 } = await 直接任务站(t, true);
  const api = origin + "/api/waybill/v1/";
  const headers = { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin", "X-Waybill-Panel": "1" };
  async function 管理(path, body = {}, status = 200, h = headers) {
    const r = await fetch(api + path, { method: "POST", headers: h, body: JSON.stringify(body) });
    assert.equal(r.status, status, path);
    assert.equal(r.headers.get("cache-control"), "no-store");
    return status === 200 ? r.json() : r.text();
  }
  return { origin, agents, 次数, api, headers, 管理 };
}

test("派单03 总览按版本改时限，覆盖待绑定、重发、待确认、绑定、换绑", async t => {
  const { 管理, origin, headers } = await 对话回环管理(t);
  const { choiceId } = (await 管理("sessions/list")).items.find(x => x.sessionShort === "aaaaaaaa");
  const { selectionId, timeoutMinutes } = await 管理("sessions/preview", { choiceId });
  assert.equal(timeoutMinutes, null);
  for (const v of [0, -1, "10", 1.5, 35792, false])
    await 管理("invitations/issue", { selectionId, timeoutMinutes: v }, 400);
  await 管理("invitations/issue", { selectionId, timeoutMinutes: 60 });
  const 查看 = async () => {
    const { bound, pending } = await 管理("grants/overview");
    return [...bound, ...pending][0];
  };
  const 修改 = (行, 分钟, 状态 = 200) => 管理("grants/timeout", { timeoutId: 行.timeoutId, timeoutMinutes: 分钟 }, 状态);
  const 初 = await 查看();
  assert.equal(初.timeoutMinutes, 60);
  assert.equal((await 查看()).timeoutId, 初.timeoutId);
  await 管理("grants/timeout", { timeoutId: 初.timeoutId, timeoutMinutes: 1 }, 403,
    { ...headers, Origin: "https://example.invalid" });
  await 修改(初, 0, 400);
  await 修改(初, 35792, 400);
  await 修改({ timeoutId: 初.inviteView }, 2, 409);
  assert.equal((await 查看()).timeoutMinutes, 60);
  assert.deepEqual(await 修改(初, 90), { ok: true, timeoutMinutes: 90 });
  await 修改(初, null, 409);
  const 旧 = await 查看();
  const { actionId } = (await 管理("invitations/list")).items[0];
  const { code } = await 管理("invitations/reissue", { actionId });
  await 修改(旧, null, 409);
  const 新 = await 查看();
  assert.equal(新.timeoutMinutes, 90);
  const client = await 客户连接(t, origin);
  await client.申请(code);
  await 修改(新, null, 409);
  const 待 = await 查看();
  assert.equal(待.hasApplication, true);
  const 旧选择 = (await 管理("invitations/list")).items[0].reviewChoiceId;
  const 旧审批 = await 管理("invitations/review", { reviewChoiceId: 旧选择 });
  assert.equal(旧审批.timeoutMinutes, 90);
  await 修改(待, 35791);
  await 管理("invitations/decide", { reviewId: 旧审批.reviewId, decision: "approve" }, 409);
  const 申请 = await 查看();
  const { reviewChoiceId } = (await 管理("invitations/list")).items[0];
  const { reviewId } = await 管理("invitations/review", { reviewChoiceId });
  await 管理("invitations/decide", { reviewId, decision: "approve" });
  await 修改(申请, null, 409);
  const 原 = await 查看();
  assert.equal(原.timeoutMinutes, 35791);
  await 修改(原, null);
  const 无 = await 查看();
  assert.equal(无.timeoutMinutes, null);
  await 修改(无, 2);
  const 当前 = await 查看();
  const 回 = await 管理("grants/rebind", { actionId: 当前.actionId, rowId: 当前.rowId });
  assert.ok(回.invitation);
  assert.equal((await 查看()).timeoutMinutes, null);
  await 修改(当前, 4, 409);
});

test("派单03 默认不限时跨三次等待、压缩与改期，原编号只执行一次，下一单按新值", async t => {
  const e = await 直接任务站(t);
  const { 发, 派, agent } = await e.绑定(0);
  await e.绑定(1);
  const 取 = () => e.m.绑定总表(e.owner).bound;
  const 改 = 分钟 => {
    const 行 = 取().find(x => x.sessionShort === "aaaaaaaa");
    assert.ok(e.m.修改时限(e.owner, 行.timeoutId, 分钟, () => true).ok);
    assert.equal(取().find(x => x.sessionShort === "bbbbbbbb").timeoutMinutes, null);
  };
  const 起点 = Math.ceil(performance.now());
  let 时间 = 起点;
  const 时钟 = t.mock.method(performance, "now", () => 时间);
  const 定时们 = [], 原 = globalThis.setTimeout;
  const 计时 = t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    const timer = 原(fn, ms, ...args);
    if (ms >= 60000) 定时们.push({ fn, ms, timer });
    return timer;
  });
  const 取消 = agent.cancel = t.mock.fn(原因 => {
    agent.session.append("turn/end", { turn: 2, reason: { kind: "aborted", reason: 原因 } });
    agent.status = "idle";
  });
  const 过 = async ms => {
    await new Promise(r => setImmediate(r));
    const 定时 = 定时们.findLast(x => x.ms === ms);
    assert.ok(定时);
    时间 += ms;
    定时.fn();
  };
  try {
    const 单 = await 派("不限时");
    改(1);
    for (let i = 0; i < 3; i++) {
      const p = 发({ ...单.等, waitSeconds: 900 });
      await 过(900000);
      assert.equal((await p).state, "wait_elapsed");
      assert.equal((await 发(单.任务)).state, "running");
    }
    assert.ok(!定时们.some(x => x.ms === 1200000));
    时间 += 60000;
    agent.完成("超过四十五分钟", true);
    assert.equal((await 发(单.等)).state, "completed");
    assert.equal(Buffer.from((await 发(单.取)).body, "base64url").toString(), "超过四十五分钟");
    assert.equal(取消.mock.callCount(), 0);
    const 第二 = await 派("仅一分钟");
    改(null);
    await 过(60000);
    assert.equal((await 发(第二.等)).state, "timeout");
    assert.equal(取消.mock.callCount(), 1);
    assert.equal(e.次数(), 2);
  } finally {
    计时.mock.restore();
    时钟.mock.restore();
    for (const { timer } of 定时们) clearTimeout(timer);
  }
});

test("派单02 管理通道显式核查旧单，空闲复核失败保留占位，确认只释放原会话", { timeout: 30000 }, async t => {
  const { origin, agents, 次数, headers, 管理 } = await 对话回环管理(t);
  await 管理("cleanup/list", { sessionId: "session-aaaaaaaa-1" }, 400);
  await 管理("cleanup/list", {}, 403, { ...headers, Origin: "https://example.invalid" });
  await 管理("cleanup/confirm", { reviewId: randomUUID() }, 400);
  const { choiceId } = (await 管理("sessions/list")).items.find(x => x.sessionShort === "aaaaaaaa");
  const { selectionId } = await 管理("sessions/preview", { choiceId });
  const { code } = await 管理("invitations/issue", { selectionId });
  const client = await 客户连接(t, origin);
  const { requestId } = await client.申请(code);
  const { reviewChoiceId } = (await 管理("invitations/list")).items[0];
  const { reviewId } = await 管理("invitations/review", { reviewChoiceId });
  await 管理("invitations/decide", { reviewId, decision: "approve" });
  const taskId = randomUUID(), agent = agents.get("session-aaaaaaaa-1");
  const 已投 = agent.已投.promise;
  agent.仅文本 = true;
  agent.whenIdle = async () => { throw new Error("模拟停止记录缺失"); };
  assert.equal((await client.发({ requestId, taskId, op: "dispatch", body: "YQ" })).state, "accepted");
  await 已投;
  agent.完成("原任务内容不得回传", true);
  const 等 = { requestId, taskId, op: "wait", waitSeconds: 5 };
  assert.equal((await client.发(等)).state, "needs_review");
  assert.deepEqual(await 管理("cleanup/list"), { ok: true, items: [] });
  const { actionId } = (await 管理("grants/overview")).bound[0];
  await 管理("grants/revoke", { actionId });
  const 选 = async () => {
    const { items } = await 管理("cleanup/list");
    assert.equal(items.length, 1);
    assert.deepEqual(Object.keys(items[0]).sort(), ["choiceId", "sessionShort", "title"]);
    assert.equal(items[0].sessionShort, "aaaaaaaa");
    return { choiceId: items[0].choiceId };
  };
  assert.deepEqual(JSON.parse(await 管理("cleanup/preview", await 选(), 409)), { ok: false, reason: "review_service" });
  agent.whenIdle = async () => {};
  const 预览 = async () => {
    const item = await 选();
    const p = await 管理("cleanup/preview", item);
    assert.deepEqual(Object.keys(p).sort(), ["ok", "reviewId", "sessionShort", "title", "turn"]);
    assert.equal(p.turn, 1);
    assert.doesNotMatch(JSON.stringify(p), /session-aaaaaaaa|原任务内容|隐藏思考/);
    return { reviewId: p.reviewId, confirmed: true };
  };
  const 失效 = await 预览();
  agent.inbox.nextStep.push({ role: "user" });
  assert.deepEqual(JSON.parse(await 管理("cleanup/confirm", 失效, 409)), { ok: false, reason: "review_busy" });
  agent.inbox.nextStep.length = 0;
  assert.deepEqual(JSON.parse(await 管理("cleanup/confirm", 失效, 409)), { ok: false, reason: "review_stale" });
  const 凭据 = await 预览();
  assert.deepEqual(await 管理("cleanup/confirm", 凭据), { ok: true, released: true });
  await 管理("cleanup/confirm", 凭据, 409);
  assert.deepEqual(await 管理("cleanup/list"), { ok: true, items: [] });
  assert.ok((await 管理("sessions/list")).items.some(x => x.sessionShort === "aaaaaaaa" && x.choiceId));
  assert.equal((await client.发(等)).state, "unavailable");
  assert.equal(次数(), 1);
});

test("历史 RC6 普通模式夹具与回环客户端仅向原申请人提供本轮答复", { timeout: 30000 }, async t => {
  const { origin, agents, 次数, api, headers, 管理 } = await 对话回环管理(t);
  const { capabilities: 能力 } = await (await fetch(api + "overview", { headers })).json();
  assert.equal(能力.sessionScope, true);
  assert.equal(能力.projectScope, false);
  assert.ok(能力.targetSelection && 能力.invitationCodes && 能力.applicationReview);
  await 管理("projects/list", {}, 400);
  await 管理("targets/list", { choiceId: randomUUID() }, 400);
  await 管理("sessions/list", {}, 403, { ...headers, Origin: "https://example.invalid" });
  await 管理("sessions/preview", { sessionId: "session-aaaaaaaa-1" }, 400);
  const { items } = await 管理("sessions/list");
  assert.equal(items.length, 3);
  const { choiceId } = items.find(x => x.sessionShort === "aaaaaaaa");
  const { selectionId } = await 管理("sessions/preview", { choiceId });
  const { code } = await 管理("invitations/issue", { selectionId });
  const client = await 客户连接(t, origin);
  const { requestId } = await client.申请(code);
  const { reviewChoiceId } = (await 管理("invitations/list")).items[0];
  const { reviewId, clientId } = await 管理("invitations/review", { reviewChoiceId });
  assert.equal(clientId, client.clientId);
  assert.ok((await 管理("invitations/decide", { reviewId, decision: "approve" })).approved);
  assert.deepEqual((await client.查(requestId)).actions, ["dispatch", "status", "reply"]);
  const taskId = randomUUID();
  const agent = agents.get("session-aaaaaaaa-1");
  const 已投 = agent.已投.promise;
  assert.equal((await client.发({ requestId, taskId, op: "dispatch", body: "YQ" })).state, "accepted");
  await 已投;
  const 回执 = client.发({ requestId, taskId, op: "wait", waitSeconds: 10 });
  const text = "材料🚀".repeat(800);
  agent.完成(text);
  assert.deepEqual(await 回执, { taskId, state: "completed" });
  const 取 = { requestId, taskId, op: "reply", offset: 0, limit: 8192 };
  assert.deepEqual(await (await 客户连接(t, origin)).发(取), { state: "unavailable" });
  const 结果 = await client.发(取);
  assert.equal(Buffer.from(结果.body, "base64url").toString(), text);
  assert.equal(结果.nextOffset, 8000);
  const { actionId } = (await 管理("grants/overview")).bound[0];
  assert.ok((await 管理("grants/revoke", { actionId })).ok);
  assert.deepEqual(await client.发(取), { state: "unavailable" });
  assert.equal(次数(), 1);
});

test("RC6-C 对话直连发送等待后关闭写端，原申请续等只执行一次", { timeout: 30000 }, async t => {
  const { origin, agents, 次数, 管理 } = await 对话回环管理(t);
  const 身份 = await 登记客户(t, origin);
  const 发 = (消息, 断开) => 分次调用(t, origin, 身份, 消息, 断开);
  const { items } = await 管理("sessions/list");
  const { choiceId } = items.find(x => x.sessionShort === "aaaaaaaa");
  const { selectionId } = await 管理("sessions/preview", { choiceId });
  const { code } = await 管理("invitations/issue", { selectionId });
  const { requestId } = await 发({ op: "apply", code });
  const [{ reviewChoiceId }] = (await 管理("invitations/list")).items;
  const { reviewId, clientId } = await 管理("invitations/review", { reviewChoiceId });
  assert.equal(clientId, 身份.clientId);
  assert.equal((await 管理("invitations/decide", { reviewId, decision: "approve" })).approved, true);
  const taskId = randomUUID(), 任务 = { taskId, requestId };
  const agent = agents.get("session-aaaaaaaa-1"), 已投 = agent.已投.promise;
  const body = Buffer.from("只执行一次").toString("base64url");
  assert.deepEqual(await 发({ ...任务, op: "dispatch", body }), { state: "accepted", taskId });
  await 已投;
  const 续等 = { ...任务, op: "wait", waitSeconds: 10 };
  try {
    assert.equal(await 发(续等, true), undefined, "关闭写端前必须已建立本次连接");
    assert.deepEqual(await 发({ ...任务, op: "task" }), { taskId, state: "running" });
    assert.deepEqual(await 发({ ...续等, waitSeconds: 0 }),
      { taskId, state: "wait_elapsed", progress: "running", canResume: true });
  } finally { agent.完成("无需读取"); }
  assert.deepEqual(await 发(续等), { taskId, state: "completed" });
  const [行] = (await 管理("grants/overview")).bound;
  assert.equal(行.callCount, 1);
  assert.equal(次数(), 1);
  assert.ok((await 管理("grants/revoke", { actionId: 行.actionId })).ok);
  assert.deepEqual(await 发(续等), { state: "unavailable" });
  assert.deepEqual(await 发({ op: "logout" }), { state: "closed" });
});

test("身份01 受信程序区分同名对话，重开沿用原登记，分叉及其他程序无权", { timeout: 30000 }, async t => {
  const { origin, agents, 次数, 管理 } = await 对话回环管理(t);
  // 仅模拟调用方宿主，不把自报名称或进程环境当成凭据。回环、登记、授权和任务走实际实现。
  const 来源 = new WeakMap(), 程序表 = new WeakMap();
  let 登记次数 = 0;
  function 打开(程序, 对话, 标题 = "同名") {
    const 通道 = Object.freeze({ 标题, 目录: "同目录" });
    来源.set(通道, { 程序, 对话 });
    return 通道;
  }
  async function 接入(通道) {
    const { 程序, 对话 } = 来源.get(通道) || {};
    if (!程序 || !对话) return null;
    if (!程序表.has(程序)) 程序表.set(程序, new Map());
    const 表 = 程序表.get(程序);
    if (!表.has(对话)) {
      登记次数++;
      表.set(对话, 登记客户(t, origin));
    }
    const 身份 = await 表.get(对话);
    if (!身份) return null;
    return { 编号: 身份.clientId, 发: 命令 => 分次调用(t, origin, 身份, 命令) };
  }
  const A = {}, B = {}, 通道甲 = 打开(A, "1");
  assert.equal(await 接入({ ...通道甲, 程序: A, 对话: "1" }), null);
  assert.equal(await 接入(打开(A, null)), null);
  assert.equal(登记次数, 0);
  const [甲, 乙, 甲重开] = await Promise.all([接入(通道甲), 接入(打开(A, "2")), 接入(打开(A, "1", "改名"))]);
  assert.equal(登记次数, 2);
  assert.equal(甲.编号, 甲重开.编号);
  assert.notEqual(甲.编号, 乙.编号);
  async function 批准(外部, sessionShort) {
    const { choiceId } = (await 管理("sessions/list")).items.find(x => x.sessionShort === sessionShort);
    const { selectionId } = await 管理("sessions/preview", { choiceId });
    const { code } = await 管理("invitations/issue", { selectionId });
    const { requestId, state } = await 外部.发({ op: "apply", code });
    assert.equal(state, "pending");
    const { reviewChoiceId } = (await 管理("invitations/list")).items.find(x => x.sessionShort === sessionShort);
    const { clientId, reviewId } = await 管理("invitations/review", { reviewChoiceId });
    assert.equal(clientId, 外部.编号);
    assert.ok((await 管理("invitations/decide", { reviewId, decision: "approve" })).approved);
    return { requestId, taskId: randomUUID() };
  }
  const 一 = await 批准(甲, "bbbbbbbb"), 二 = await 批准(乙, "cccccccc");
  const 无 = { state: "unavailable" };
  const 状态 = { op: "status", requestId: 一.requestId };
  const 任务 = { op: "dispatch", body: "YQ", ...一 };
  const 读取 = { op: "reply", ...一, limit: 2048, offset: 0 };
  assert.deepEqual(await 乙.发(状态), 无);
  assert.deepEqual(await 乙.发(任务), 无);
  const a = agents.get("session-bbbbbbbb-1"), b = agents.get("session-cccccccc-1");
  const 均已投 = Promise.all([a.已投.promise, b.已投.promise]);
  assert.equal((await 甲.发(任务)).state, "accepted");
  assert.equal((await 乙.发({ ...任务, ...二 })).state, "accepted");
  await 均已投;
  a.完成("甲的答复");
  b.完成("乙的答复");
  for (const [调用方, 单] of [[甲重开, 一], [乙, 二]]) {
    assert.equal((await 调用方.发({ ...单, op: "wait", waitSeconds: 5 })).state, "completed");
  }
  const 甲新进程 = await 接入(打开(A, "1", "压缩后"));
  assert.equal(甲新进程.编号, 甲.编号);
  assert.equal(Buffer.from((await 甲新进程.发(读取)).body, "base64url").toString(), "甲的答复");
  for (const x of [乙, await 接入(打开(A, "分叉")), await 接入(打开(B, "1"))]) {
    assert.notEqual(x.编号, 甲.编号);
    assert.deepEqual(await x.发(读取), 无);
    assert.deepEqual(await x.发({ op: "task", ...一 }), 无);
  }
  const { actionId } = (await 管理("grants/overview")).bound.find(x => x.sessionShort === "bbbbbbbb");
  assert.ok((await 管理("grants/revoke", { actionId })).ok);
  assert.deepEqual(await 甲重开.发(读取), 无);
  assert.equal(Buffer.from((await 乙.发({ ...读取, ...二 })).body, "base64url").toString(), "乙的答复");
  assert.equal(登记次数, 4);
  assert.equal(次数(), 2);
});

test("RC6 无目录对话两次派单，短回执与按原任务读取独立，撤权阻断在途答复", { timeout: 20000 }, async t => {
  const e = await 直接任务站(t);
  const { m, owner, 受限 } = e;
  const { 发, 派, agent, 先取 } = await e.绑定(0);
  assert.ok(受限(0));
  assert.equal(受限(1), undefined);
  const 首 = await 派("整理第一批材料");
  const 无 = { state: "unavailable" };
  assert.deepEqual(await 发(首.取), 无);
  assert.deepEqual(await 发({ ...首.等, waitSeconds: 0 }),
    { taskId: 首.taskId, state: "wait_elapsed", progress: "running", canResume: true });
  const 短 = { taskId: 首.taskId, state: "completed" };
  const 通知 = 发(首.等);
  agent.完成("结果甲🚀\n余下内容", true);
  assert.deepEqual(await 通知, 短);
  assert.deepEqual(await 发(首.任务), 短);
  const 次 = await 派("整理第二批材料");
  agent.完成("结果乙");
  assert.deepEqual(await 发(次.等), { taskId: 次.taskId, state: "completed" });
  assert.deepEqual(await e.客户().发(首.取), 无);
  const 另一 = await e.绑定(1);
  assert.deepEqual(await 另一.发({ ...首.取, requestId: 另一.requestId }), 无);
  assert.deepEqual(await 发({ op: "result", requestId: 首.取.requestId, taskId: 首.taskId }), 无);
  const 页 = await 发({ ...首.取, limit: 11 });
  assert.deepEqual(页, { ...短, body: Buffer.from("结果甲").toString("base64url"),
    offset: 0, nextOffset: 9, more: true, truncated: false });
  assert.deepEqual(await 发({ ...首.取, offset: 10 }), 无);
  const 尾 = await 发({ ...首.取, offset: 页.nextOffset });
  assert.equal(Buffer.from(尾.body, "base64url").toString(), "🚀\n余下内容");
  assert.equal(尾.more, false);
  assert.equal(Buffer.from((await 发(次.取)).body, "base64url").toString(), "结果乙");
  assert.equal(e.次数(), 2);
  const 行 = m.绑定总表(owner).bound.find(x => x.sessionShort === "aaaaaaaa");
  assert.equal(行.callCount, 2);
  const 迟到 = await 先取(首.取);
  assert.ok((await m.解除绑定(owner, 行.actionId)).ok);
  assert.deepEqual(迟到(), 无);
  assert.deepEqual(await 发(首.取), 无);
  for (const f of readdirSync(e.目录, { recursive: true, withFileTypes: true })) {
    if (f.isFile()) assert.doesNotMatch(readFileSync(join(f.parentPath, f.name), "utf8"), /结果甲|中间步骤|隐藏思考|整理第一批|不应返回的上下文/);
  }
});

test("RC6 同目录的不同会话能并行，同一会话忙时不补投，长答复明确截断", { timeout: 20000 }, async t => {
  const e = await 直接任务站(t);
  const a = await e.绑定(1), b = await e.绑定(2);
  const [甲, 乙] = await Promise.all([a.派("甲"), b.派("乙")]);
  const 忙 = { ...甲.任务, taskId: randomUUID() };
  const 未派 = { taskId: 忙.taskId, state: "not_sent" };
  assert.deepEqual(await a.发(忙), 未派);
  const 对话 = await e.m.列出对话(e.owner);
  assert.ok(对话.items.filter(x => x.sessionShort !== "aaaaaaaa").every(x => !x.choiceId));
  b.agent.完成("乙".repeat(22000));
  assert.deepEqual(await b.发(乙.等), { taskId: 乙.taskId, state: "completed" });
  const 尾 = await b.发({ ...乙.取, offset: 65532 });
  assert.deepEqual([尾.more, 尾.truncated, 尾.nextOffset], [false, true, 65535]);
  a.agent.完成("");
  assert.deepEqual(await a.发(甲.等), { taskId: 甲.taskId, state: "completed" });
  assert.deepEqual(await a.发(甲.取), { state: "unavailable" });
  assert.deepEqual(await a.发(忙), 未派);
  assert.equal(e.次数(), 2);
});

test("D7.2 临时管道等待截止、续取与完成唤醒不重派", async t => {
  const { client, 派, 查, taskId, agent, 已绑定, origin } = await 任务站(t);
  const 命令 = { ...查, op: "wait", waitSeconds: 900 };
  const 他方 = await 客户连接(t, origin);
  const 开始 = Promise.withResolvers(), 收尾 = Promise.withResolvers();
  const 投递 = t.mock.method(agent, "followup");
  agent.whenIdle = () => { 开始.resolve(); return 收尾.promise; };
  const 终 = { state: "completed", taskId };
  try {
    assert.deepEqual(await client.发(命令), { state: "unavailable" });
    assert.equal((await client.发(派)).state, "accepted");
    await 开始.promise;
    assert.deepEqual(await 他方.发(命令), { state: "unavailable" });
    const 截止 = { state: "wait_elapsed", taskId, progress: "running", canResume: true };
    assert.deepEqual(await client.发({ ...命令, waitSeconds: 0 }), 截止);
    const 起点 = performance.now();
    assert.deepEqual(await client.发({ ...命令, waitSeconds: 1 }), 截止);
    assert.ok(performance.now() - 起点 >= 990);
    let 已回 = false;
    const 等候 = client.发(命令).then(x => { 已回 = true; return x; });
    await 等待(250);
    assert.equal(已回, false);
    收尾.resolve();
    assert.deepEqual(await 等候, 终);
    assert.deepEqual(await client.发({ ...命令, waitSeconds: 0 }), 终);
    assert.equal(投递.mock.callCount(), 1);
    assert.equal((await 已绑定())[0].callCount, 1);
  } finally { 收尾.resolve(); }
});

for (const 撤权 of [false, true]) test("D7.2 登记调用中断等待后" + (撤权 ? "撤权唤醒且隐去任务号" : "并行续取原任务"), async t => {
  const { 发令, 派, 查单, 身份, agent, 解绑, 已绑定 } = await 分次环境(t);
  const 命令 = { ...查单, op: "wait", waitSeconds: 28800 };
  const 投递 = t.mock.method(agent, "followup");
  const 开始 = Promise.withResolvers(), 收尾 = Promise.withResolvers();
  agent.whenIdle = () => { 开始.resolve(); return 收尾.promise; };
  try {
    assert.equal((await 发令(派)).state, "accepted");
    await 开始.promise;
    await 发令(命令, 身份, true);
    for (const waitSeconds of [-1, 1.5, 28801, true, "900"]) {
      assert.equal(await 发令({ ...命令, waitSeconds }), null);
    }
    assert.equal(await 发令({ ...命令, extra: 1 }), null);
    assert.deepEqual(await 发令({ ...命令, taskId: crypto.randomUUID() }), { state: "unavailable" });
    const 等候 = Promise.all([发令(命令), 发令(命令)]);
    await 等待(250);
    assert.equal((await 发令(查单)).state, "running");
    if (撤权) {
      assert.ok((await 解绑((await 已绑定())[0].actionId)).data.ok);
      for (const r of await 等候) assert.deepEqual(r, { state: "unavailable" });
      assert.deepEqual(await 发令(命令), { state: "unavailable" });
    } else {
      收尾.resolve();
      for (const r of await 等候) assert.deepEqual(r, { state: "completed", taskId: 派.taskId });
      assert.equal((await 已绑定())[0].callCount, 1);
    }
    assert.equal(投递.mock.callCount(), 1);
  } finally { 收尾.resolve(); }
});

test("D7.2 单调时钟 899/900/901 秒，等待截止不结束任务，续等只交付一次", async t => {
  const { client, 派, 查, taskId, agent } = await 任务站(t);
  const 投递 = t.mock.method(agent, "followup");
  const 开始 = Promise.withResolvers(), 收尾 = Promise.withResolvers();
  agent.whenIdle = () => { 开始.resolve(); return 收尾.promise; };
  const 命令 = { ...查, op: "wait", waitSeconds: 900 };
  assert.equal((await client.发(派)).state, "accepted");
  await 开始.promise;
  // 只在整毫秒边界驱动模拟时钟。带小数的起点加减 900000 后向上取整可能多 1ms，
  // 导致下面按精确毫秒拦截的模拟定时器漏接，实际任务并未提前结束。
  const 起点 = Math.ceil(performance.now());
  let 现在 = 起点, 回调, 定时数 = 0;
  const 定时们 = [];
  const 时钟 = t.mock.method(performance, "now", () => 现在);
  const 原定时 = globalThis.setTimeout;
  const 计时 = t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms !== 900000 && !(定时数 === 1 && ms === 1000)) return 原定时(fn, ms, ...args);
    定时数++;
    回调 = fn;
    const 定时 = 原定时(fn, 900000, ...args);
    定时们.push(定时);
    return 定时;
  });
  try {
    const 等候 = client.发(命令);
    for (let i = 0; i < 200 && !回调; i++) await 等待(10);
    assert.ok(回调);
    现在 = 起点 + 899000;
    回调();
    assert.equal(定时数, 2, "提前触发必须重新按剩余时间等待");
    现在 = 起点 + 900000;
    回调();
    assert.deepEqual(await 等候, { taskId, state: "wait_elapsed", progress: "running", canResume: true });
    现在 = 起点 + 901000;
    assert.deepEqual(await client.发(查), { taskId, state: "running" });
  } finally {
    时钟.mock.restore();
    计时.mock.restore();
    for (const 定时 of 定时们) clearTimeout(定时);
    收尾.resolve();
  }
  assert.deepEqual(await client.发(命令), { taskId, state: "completed" });
  assert.equal(投递.mock.callCount(), 1);
});

test("D7.2 默认时限在1200秒确认停止，4340秒迟到结果不能覆盖或重投", async t => {
  const e = await 时限环境(t);
  let 时间 = 0;
  const 时钟 = t.mock.method(performance, "now", () => 时间);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  e.agent.inbox = 创建模拟收件箱().盒;
  const 取消 = e.agent.cancel = t.mock.fn(async () => {
    e.agent.status = "idle";
    e.发("turn/end", { turn: 3, reason: { kind: "aborted" } });
  });
  try {
    const 执行 = await 开始挂起执行(e);
    const 记 = e.记录();
    时间 = 1200000;
    t.mock.timers.tick(时间);
    await 断言超时成功(e, 记, await 取结果(执行.结果));
    const 文件 = 记.文件("状态.json"), 原件 = readFileSync(文件);
    时间 = 4340000;
    t.mock.timers.tick(3140000);
    e.发("turn/end", { turn: 3, reason: { kind: "completed" } });
    await 时限事件循环();
    assert.deepEqual(readFileSync(文件), 原件);
    assert.equal(执行.投递次数(), 1);
    assert.equal(取消.mock.callCount(), 1);
  } finally { t.mock.timers.reset(); 时钟.mock.restore(); }
});

test("D8 旧档位不会因升级而取得摘要或源码", async t => {
  const { client, 派, 查, 终态 } = await 任务站(t);
  await client.发(派);
  assert.equal((await 终态()).state, "completed");
  assert.deepEqual(await client.发({ ...查, op: "result" }), { state: "unavailable" });
  assert.deepEqual(await client.发({ ...查, op: "evidence", ref: randomUUID(), part: "patch", offset: 0, limit: 4 }), { state: "unavailable" });
});

test("D8 首采摘要、中文跨页和按文件取证均来自原件，撤权中止续取", async t => {
  const { client, 查, taskId, 派, agent, 发, worktree, origin, 已绑定, 解绑, git } = await 任务站(t, "delivery");
  const 他人 = await 客户连接(t, origin);
  const 摘要 = { ...查, op: "result" };
  const 文字 = "中文🚀".repeat(2800);
  const 自述 = { first: "failed", retest: "passed", decision: true, failure: "首败附近\n第 4 行" };
  const 结束 = Promise.withResolvers();
  agent.whenIdle = () => 结束.promise;
  agent.followup = 消息 => {
    发("turn/start", { turn: 3 });
    发("user/message", { id: 消息.id });
    writeFileSync(join(worktree, "sample.txt"), 文字 + "\n");
    writeFileSync(join(worktree, "z.txt"), "新文件\n");
    git("add", "z.txt");
    writeFileSync(join(worktree, "other.txt"), "未跟踪正文不应泄露");
    发("assistant/message", { turn: 3, message: { content: [{ type: "text", text: 文字 + "\nWAYBILL_REPORT " + JSON.stringify(自述) }] } });
    发("turn/end", { turn: 3, reason: { kind: "completed" } });
  };
  assert.equal((await client.发(派)).state, "accepted");
  try {
    assert.equal((await client.发(摘要)).delivery, null);
  } finally { 结束.resolve(); }
  assert.deepEqual(await client.发({ ...查, op: "wait", waitSeconds: 10 }), { state: "completed", taskId });
  const r = await client.发(摘要);
  assert.equal(r.cleanup, "released", JSON.stringify(r));
  assert.ok(Buffer.byteLength(JSON.stringify(r) + "\n") <= 2048);
  assert.doesNotMatch(JSON.stringify(r), /首败|中文|sample|worktree|other\.txt/);
  const d = r.delivery;
  assert.deepEqual([d.complete, d.truncated, d.files, d.added, d.deleted, d.untracked, d.generation], [true, false, 2, 2, 1, 1, 1]);
  assert.deepEqual(d.tests, { source: "self_report", first: "failed", retest: "passed", failureAvailable: true });
  assert.equal(d.decision, true);
  const 页 = { ...查, op: "evidence", ref: d.ref, part: "full", offset: 0, limit: 11264 };
  writeFileSync(join(worktree, "sample.txt"), "事后换掉工作树");
  assert.deepEqual(await client.发(摘要), r);
  for (const x of [页, 摘要]) assert.deepEqual(await 他人.发(x), { state: "unavailable" });
  for (const 变 of [{ ref: randomUUID() }, { taskId: randomUUID() }, { offset: d.bytes }, { part: "file", file: 2 }]) {
    assert.deepEqual(await client.发({ ...页, ...变 }), { state: "unavailable" });
  }
  async function 重组(参数) {
    let offset = 0, chunks = [], p;
    do {
      const cmd = { ...页, ...参数, offset };
      p = await client.发(cmd);
      assert.equal(p.state, "page", `取证 ${cmd.part} 第 ${chunks.length + 1} 页，偏移 ${offset}，返回 ${p.state}`);
      assert.ok(Buffer.byteLength(JSON.stringify(p) + "\n") <= 16384);
      assert.deepEqual(await client.发(cmd), p);
      const chunk = Buffer.from(p.data, "base64");
      assert.equal(chunk.length, p.bytes);
      assert.equal(createHash("sha256").update(chunk).digest("hex"), p.chunkSha256);
      chunks.push(chunk);
      offset = p.next;
    } while (offset !== null);
    const b = Buffer.concat(chunks);
    assert.equal(b.length, p.total);
    assert.equal(createHash("sha256").update(b).digest("hex"), p.sha256);
    return b;
  }
  const full = await 重组({});
  assert.equal(full.length, d.bytes);
  assert.equal(createHash("sha256").update(full).digest("hex"), d.sha256);
  assert.ok(full.toString().includes(文字));
  assert.doesNotMatch(full.toString(), /事后|未跟踪正文|# 工作区|# 交付记录/);
  assert.match(full.toString(), /other.txt/);
  const patch = await 重组({ part: "patch" });
  assert.equal(patch.length, d.patchBytes);
  assert.match((await 重组({ part: "index" })).toString(), /1\tdiff --git a\/z.txt/);
  const 文件 = await 重组({ part: "file", file: 1 });
  assert.match(文件.toString(), /新文件/);
  assert.doesNotMatch(文件.toString(), /sample/);
  assert.equal((await 重组({ part: "failure", limit: 4 })).toString(), 自述.failure);
  const [行] = await 已绑定();
  assert.equal(行.callCount, 1);
  await 解绑(行.actionId);
  for (const x of [页, 摘要]) assert.deepEqual(await client.发(x), { state: "unavailable" });
});

test("D8 登记分次调用不接受路径、越界或换代受损原件", async t => {
  const { 发令, 查单, 派, 根 } = await 分次环境(t, "delivery");
  const 摘要 = { ...查单, op: "result" };
  assert.equal((await 发令(派)).state, "accepted");
  assert.equal((await 发令({ ...查单, op: "wait", waitSeconds: 15 })).state, "completed");
  const r = await 发令(摘要);
  assert.equal(r.cleanup, "released", JSON.stringify(r));
  assert.equal(r.delivery.tests.source, "unknown");
  assert.equal(r.delivery.decision, null);
  const 页 = { ...查单, op: "evidence", ref: r.delivery.ref, part: "patch", offset: 0, limit: 8 };
  assert.deepEqual(await 发令({ ...页, part: "failure" }), { state: "not_collected" });
  for (const x of [{ path: "sample.txt" }, { part: "../" }, { offset: -1 }, { limit: 11265 }, { limit: 0 }, { part: "file", file: "1" }]) {
    assert.equal(await 发令({ ...页, ...x }), null);
  }
  const 首 = await 发令(页);
  assert.equal(首.bytes, 8);
  const id = readdirSync(join(根, "db")).find(s => /^[a-f0-9-]{36}$/.test(s));
  const 目录 = join(根, "db", id);
  for (const 名 of ["证据.json", "diff.txt"]) {
    const f = join(目录, id + "-" + 名);
    const 原件 = readFileSync(f);
    writeFileSync(f, 名 === "diff.txt" ? Buffer.alloc(原件.length, 65) : JSON.stringify({ ...JSON.parse(原件), 采集代次: 2 }));
    for (const x of [页, 摘要]) assert.deepEqual(await 发令(x), { state: "unavailable" });
    writeFileSync(f, 原件);
    assert.deepEqual(await 发令(页), 首);
  }
});

test("D8 超限中文字节截断不能当作完整交付，未知测试不报通过", async t => {
  const { agent, 派, 查, client, worktree, 宿主 } = await 任务站(t, "delivery");
  agent.whenIdle = async () => {
    writeFileSync(join(worktree, "sample.txt"), "超大".repeat(350000) + "\n");
  };
  await client.发(派);
  const 等 = await client.发({ ...查, op: "wait", waitSeconds: 20 });
  assert.equal(等.state, "needs_review");
  const r = await client.发({ ...查, op: "result" });
  assert.equal(r.delivery, null);
  assert.equal(r.cleanup, "needs_review");
  assert.ok(r.observation.patchBytes > 2000000);
  assert.deepEqual([r.observation.truncated, r.observation.gaps], [true, ["truncated"]]);
  assert.equal(宿主.待核查执行().length, 1);
  assert.deepEqual(await client.发({ ...查, op: "evidence", ref: randomUUID(), part: "patch", offset: 0, limit: 200 }),
    { state: "unavailable" });
});

test("D8 同授权的第二单不能复用首单引用，原单仍可读", async t => {
  const { 发令, 派, 查单, 已绑定 } = await 分次环境(t, "delivery");
  const refs = [];
  for (const taskId of [派.taskId, randomUUID()]) {
    await 发令({ ...派, taskId });
    assert.equal((await 发令({ ...查单, taskId, op: "wait", waitSeconds: 15 })).state, "completed");
    const r = await 发令({ ...查单, taskId, op: "result" });
    refs.push({ ...查单, taskId, op: "evidence", ref: r.delivery.ref, part: "patch", offset: 0, limit: 16 });
  }
  assert.notEqual(refs[0].ref, refs[1].ref);
  for (const x of refs) {
    assert.equal((await 发令(x)).state, "page");
    assert.deepEqual(await 发令({ ...x, ref: x === refs[0] ? refs[1].ref : refs[0].ref }), { state: "unavailable" });
  }
  assert.equal((await 已绑定())[0].callCount, 2);
});

test("D8 读到原件时授权刚好过期，写回前必须再次拒绝", async t => {
  const { client, 派, 查, 终态 } = await 任务站(t, "delivery");
  await client.发(派);
  assert.equal((await 终态()).state, "completed");
  const { delivery } = await client.发({ ...查, op: "result" });
  const { expiresAt } = await client.查(查.requestId);
  const 原读 = fs.readFileSync, 原时 = Date.now;
  let 已读 = false;
  const 时钟 = t.mock.method(Date, "now", () => 已读 ? expiresAt + 1 : 原时());
  const 钩 = t.mock.method(fs, "readFileSync", (...args) => {
    const r = 原读(...args);
    if (String(args[0]).endsWith("-diff.txt") && Buffer.isBuffer(r)) 已读 = true;
    return r;
  });
  syncBuiltinESMExports();
  try {
    const r = await client.发({ ...查, op: "evidence", ref: delivery.ref, part: "patch", offset: 0, limit: 40 });
    assert.ok(已读);
    assert.deepEqual(r, { state: "unavailable" });
  } finally {
    时钟.mock.restore();
    钩.mock.restore();
    syncBuiltinESMExports();
  }
});

async function 换绑操作(e) {
  const [行] = (await e.授权("overview")).data.bound;
  const { actionId, rowId } = 行;
  return { actionId, rowId };
}

test("E1 换绑按当前授权撤权，B 二次确认前无权，旧回执和旧交付失效", async t => {
  const e = await 任务站(t, "delivery");
  const { client: A, 查, 派, 终态, 授权, origin, 已绑定, 待绑定, 核对, 答复, 检查 } = e;
  const B = await 客户连接(t, origin);
  assert.equal((await A.发(派)).state, "accepted");
  assert.equal((await 终态()).state, "completed");
  const result = { ...查, op: "result" };
  const { delivery } = await A.发(result);
  const 页 = { ...查, op: "evidence", ref: delivery.ref, part: "full", offset: 0, limit: 1 };
  assert.equal((await A.发(页)).state, "page");
  const 原 = (await 已绑定())[0];
  assert.equal(原.callCount, 1);
  const 旧 = await 换绑操作(e), 操作 = await 换绑操作(e);
  assert.equal((await 授权("rebind", 旧)).status, 409);
  for (const body of [{ actionId: 操作.actionId }, { ...操作, sessionId: e.b }, { ...操作, mode: "dispatch" }])
    assert.equal((await 授权("rebind", body)).status, 400);
  assert.equal((await 授权("rebind", { ...操作, rowId: randomUUID() })).status, 409);
  assert.equal((await 授权("rebind", 操作, { headers: { ...e.headers, Origin: "https://example.invalid" } })).status, 403);
  assert.equal((await A.发(页)).state, "page");
  const r = await 授权("rebind", 操作);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.data.rowId, 操作.rowId);
  assert.equal(r.data.pendingCleanup, false);
  const code = 检查签发({ ...r, data: r.data.invitation });
  assert.equal((await 授权("rebind", 操作)).status, 409);
  assert.equal((await e.解绑(操作.actionId)).status, 409);
  assert.equal(检查(), undefined);
  assert.equal((await 授权("indicators")).data.items.length, 0);
  assert.deepEqual(await 已绑定(), []);
  for (const x of [派, 查, result, 页]) assert.deepEqual(await A.发(x), { state: "unavailable" });
  const { requestId } = await B.申请(code);
  assert.ok(requestId);
  assert.equal((await B.申请(code)).state, "unavailable");
  const 新 = { ...派, requestId };
  assert.equal((await B.发(新)).state, "unavailable");
  assert.equal((await 授权("indicators")).data.items.length, 0);
  const 审 = (await 核对((await 待绑定())[0].reviewChoiceId)).data;
  assert.equal(审.clientId, B.clientId);
  assert.equal(审.expiresAt, 原.expiresAt);
  assert.deepEqual(审.actions, 原.actions);
  assert.ok((await 答复(审.reviewId)).data.approved);
  assert.equal((await 授权("indicators")).data.items.length, 1);
  assert.match(检查().reason, /待确认事项/);
  const [乙] = await 已绑定();
  assert.equal(乙.clientId, B.clientId);
  assert.equal(乙.sessionShort, 原.sessionShort);
  assert.equal(乙.callCount, 0);
  for (const x of [查, result, 页]) {
    assert.deepEqual(await A.发(x), { state: "unavailable" });
    assert.deepEqual(await B.发({ ...x, requestId }), { state: "unavailable" });
  }
  assert.equal((await B.发(新)).state, "accepted");
  assert.equal((await B.发({ ...查, requestId, op: "wait", waitSeconds: 15 })).state, "completed");
  assert.equal((await 已绑定())[0].callCount, 1);
  assert.equal((await B.发({ ...页, requestId })).state, "unavailable");
  assert.notEqual((await B.发({ ...result, requestId })).delivery.ref, delivery.ref);
});

for (const 时点 of ["投递前", "已领取"]) test("E1 换绑时旧任务" + 时点 + "立即失权，保留占位到收尾，不迟发码", async t => {
  const e = await 任务站(t);
  const 开始 = Promise.withResolvers(), 放行 = Promise.withResolvers();
  const 投递 = t.mock.method(e.agent, "followup");
  if (时点 === "投递前") e.控制器.resolveAgent = async () => { 开始.resolve(); await 放行.promise; return { agent: e.agent }; };
  else e.agent.whenIdle = () => { 开始.resolve(); return 放行.promise; };
  try {
    assert.equal((await e.client.发(e.派)).state, "accepted");
    await 开始.promise;
    const op = await 换绑操作(e);
    const r = await e.授权("rebind", op);
    assert.deepEqual(r.data, { ok: true, rowId: op.rowId, pendingCleanup: true, invitation: null });
    assert.deepEqual(await e.client.发(e.查), { state: "unavailable" });
    assert.equal((await e.授权("indicators")).data.items.length, 0);
    assert.equal(e.宿主.待收尾().length, 1);
    assert.match(e.检查().reason, /待确认事项/);
    const 行 = (await e.列对话((await e.列表()).targetsId))[0];
    assert.equal(行.blocked, "unfinished");
    assert.equal(行.choiceId, undefined);
  } finally { 放行.resolve(); }
  for (let i = 0; i < 150 && e.宿主.待收尾().length; i++) await 等待(20);
  assert.deepEqual(e.宿主.待收尾(), []);
  assert.equal(e.检查(), undefined);
  assert.deepEqual(await e.待绑定(), []);
  assert.equal(投递.mock.callCount(), 时点 === "投递前" ? 0 : 1);
  检查签发(await e.签发(await e.选定()));
});

for (const 事件 of ["取消", "拒绝", "过期", "分支变化"]) test("E1 换绑不成功不会恢复 A：" + 事件, async t => {
  const e = await 任务站(t);
  const op = await 换绑操作(e);
  if (事件 === "分支变化") e.git("switch", "-c", "other");
  const r = await e.授权("rebind", op);
  assert.equal(r.status, 200);
  const 码 = r.data.invitation;
  if (事件 === "分支变化") assert.equal(码, null);
  else {
    const b = await 客户连接(t, e.origin);
    if (事件 === "取消") assert.equal((await e.取消((await e.待绑定())[0].actionId)).status, 200);
    if (事件 === "拒绝") {
      assert.equal((await b.申请(码.code)).state, "pending");
      const 审 = await e.核对((await e.待绑定())[0].reviewChoiceId);
      assert.equal((await e.答复(审.data.reviewId, "reject")).status, 200);
    }
    if (事件 === "过期") t.mock.method(Date, "now", () => 码.deadline + 1);
    assert.equal((await b.申请(码.code)).state, "unavailable");
  }
  assert.deepEqual(await e.待绑定(), []);
  assert.deepEqual(await e.已绑定(), []);
  assert.equal((await e.client.发(e.派)).state, "unavailable");
  assert.equal((await e.授权("indicators")).data.items.length, 0);
});

test("E2 旧队列到动态再回退，配置和运行登记分别阻止接管，复用原历史不重复投递", async t => {
  const e = await 复核站环境(t);
  // 动态宿主和旧版的模拟会话共用测试工作树、会话号和协调目录。只在夹具内显式移除和还原配置。
  const { 建环境, 写请求, 读状态, 扫 } = await import("./helpers.mjs");
  const 配置 = { sessionId: e.a, worktree: e.worktree, expectedBranch: "develop", 协调目录: e.协调目录,
    队列: join(e.根, "legacy-queue"), 管理目录: join(e.根, "legacy-admin") };
  const 旧入口 = { options: { name: "dsh-waybill", config: { sessionId: e.a, queueDir: 配置.队列 } } };
  const 启动旧 = (参数 = 配置) => {
    const 旧 = 建环境(参数);
    assert.equal(旧.控制.是消费者, true);
    t.after(() => 旧.控制.停机());
    return 旧;
  };
  const 旧完成 = async (旧, id) => {
    const 消息 = 读状态(旧.队列, id).消息ID;
    assert.ok(消息);
    旧.发射("turn/start", { turn: 1 });
    旧.发射("user/message", { id: 消息 });
    旧.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完成" }] } });
    旧.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
    for (let i = 0; i < 150 && 旧.控制.取当前(); i++) await 等待(20);
    assert.equal(读状态(旧.队列, id).状态, "已完成");
    assert.equal(旧.控制.取当前(), null);
  };
  const 选择项 = async () => (await e.列对话((await e.列表()).targetsId)).find(x => x.sessionShort === "aaaaaaaa");
  const 旧 = 启动旧();
  e.entries.push(旧入口);
  写请求(旧.队列, "OLD1", "旧入口任务");
  await 扫(旧);
  assert.equal(旧.计数.followup, 1);
  assert.equal((await 选择项()).blocked, "legacy");
  const 注销 = 登记运行快照(e.ctx, 旧.队列, () => { throw new Error("迁移选择不得读取旧队列内容"); }, { 会话: e.a });
  e.entries.pop();
  assert.equal((await 选择项()).blocked, "legacy");
  e.entries.push(旧入口);
  await 旧完成(旧, "OLD1");
  旧.控制.停机();
  注销();
  assert.equal((await 选择项()).blocked, "legacy");
  const 备份 = join(e.根, "legacy-backup");
  const 来源 = [旧.队列, 旧.管理目录];
  const 清单 = [];
  for (const [i, 原目录] of 来源.entries()) {
    const 副本 = join(备份, String(i));
    fs.cpSync(原目录, 副本, { recursive: true });
    for (const f of readdirSync(副本, { recursive: true })) {
      if (fs.statSync(join(副本, f)).isFile()) 清单.push([join(原目录, f), join(副本, f)]);
    }
  }
  const 核对备份 = () => {
    assert.ok(清单.some(([f]) => f.endsWith("OLD1-diff.txt")));
    assert.ok(清单.some(([f]) => f.startsWith(旧.管理目录)));
    for (const [原, 副本] of 清单) assert.deepEqual(readFileSync(原), readFileSync(副本));
  };
  核对备份();
  // 模拟维护者手工核对旧写入方。只核实测试进程能访问这些目录，不推断其他账号的 ACL。
  for (const 目录 of 来源) fs.accessSync(目录, fs.constants.R_OK | fs.constants.W_OK);
  assert.equal(读状态(旧.队列, "OLD1").工作区可接单, true);
  assert.equal((await 选择项()).blocked, "legacy");
  assert.equal(e.entries.pop(), 旧入口);
  assert.ok((await 选择项()).choiceId);
  assert.deepEqual(await e.已绑定(), []);
  const client = await 客户连接(t, e.origin);
  const { requestId } = await client.申请(检查签发(await e.签发(await e.选定())));
  const 审 = (await e.核对((await e.待绑定())[0].reviewChoiceId)).data;
  assert.ok((await e.答复(审.reviewId)).data.approved);
  assert.equal((await e.已绑定())[0].callCount, 0);
  // 独立实例即使没有共享配置登记，也不能利用同一协调目录抢走动态目标。
  const 误启 = 启动旧({ ...配置, 队列: join(e.根, "parallel"), 管理目录: join(e.根, "parallel-admin") });
  写请求(误启.队列, "BLOCK", "不得投递");
  await 扫(误启);
  assert.equal(误启.计数.followup, 0);
  误启.控制.停机();
  const x = { requestId, taskId: randomUUID() };
  assert.equal((await client.发({ ...x, op: "dispatch", body: "YQ" })).state, "accepted");
  assert.equal((await client.发({ ...x, op: "wait", waitSeconds: 10 })).state, "completed");
  assert.equal((await e.解绑((await e.已绑定())[0].actionId)).data.pendingCleanup, false);
  assert.deepEqual(e.宿主.待收尾(), []);
  assert.deepEqual(e.宿主.待核查执行(), []);
  assert.equal(e.检查(), undefined);
  核对备份();
  e.entries.push(旧入口);
  const 回退 = 启动旧();
  await 扫(回退);
  assert.equal(回退.计数.followup, 0);
  assert.equal((await 选择项()).blocked, "legacy");
  assert.equal((await client.发({ ...x, op: "task" })).state, "unavailable");
  写请求(回退.队列, "OLD2", "回退验证");
  await 扫(回退);
  assert.equal(回退.计数.followup, 1);
  await 旧完成(回退, "OLD2");
  核对备份();
  回退.控制.停机();
});

test("E1 发码前重新确认旧授权已撤销且范围不变，禁止旧页恢复或覆盖另一项新邀请", async t => {
  const e = await 任务站(t);
  const op = await 换绑操作(e);
  const 原型 = Object.getPrototypeOf(e.ctx.get("sessionQuery")), 查询 = 原型.listSessions;
  const 阻塞 = Promise.withResolvers(), 放行 = Promise.withResolvers();
  let 首次 = true;
  t.mock.method(原型, "listSessions", async function (...args) {
    if (首次) { 首次 = false; 阻塞.resolve(); await 放行.promise; }
    return 查询.apply(this, args);
  });
  const 旧 = e.授权("rebind", op);
  let 新;
  try {
    await 阻塞.promise;
    assert.deepEqual(await e.client.发(e.派), { state: "unavailable" });
    assert.equal((await e.授权("rebind", op)).status, 409);
    assert.equal((await e.授权("indicators")).data.items.length, 0);
    新 = 检查签发(await e.签发(await e.选定()));
  } finally { 放行.resolve(); }
  const r = await 旧;
  assert.equal(r.status, 200);
  assert.equal(r.data.invitation, null);
  assert.equal((await e.待绑定()).length, 1);
  const B = await 客户连接(t, e.origin);
  assert.equal((await B.申请(新)).state, "pending");
});

test("E1 投递结果不明时换绑只撤权，重启后不放行、不发码、不重投", async t => {
  const e = await 任务站(t);
  const 投递 = t.mock.method(e.agent, "followup", () => { throw new Error("投递结果未知"); });
  assert.equal((await e.client.发(e.派)).state, "accepted");
  assert.equal((await e.终态()).state, "needs_review");
  const { 项 } = e.记录();
  const op = await 换绑操作(e);
  assert.deepEqual((await e.授权("rebind", op)).data,
    { ok: true, rowId: op.rowId, pendingCleanup: true, invitation: null });
  assert.equal((await e.client.发(e.查)).state, "unavailable");
  await e.宿主.关闭();
  const 新 = await e.打开(e.ctx, undefined, { 当前管理入口: e.入口.当前管理入口, connection: e.ctx.get("connection") });
  e.入口.挂载({ 管理: 新.m, 宿主: 新.宿主, 建立临时客户端: 新.建立临时客户端 });
  assert.deepEqual(新.宿主.待核查执行(), [项]);
  assert.deepEqual(await e.已绑定(), []);
  assert.deepEqual(await e.待绑定(), []);
  assert.equal((await e.授权("rebind", op)).status, 409);
  const 项目 = await e.授权项目();
  const 行 = (await e.列对话(项目.targetsId))[0];
  assert.equal(行.blocked, "unfinished");
  assert.equal(行.choiceId, undefined);
  assert.match(e.检查().reason, /待确认事项/);
  assert.equal(投递.mock.callCount(), 1);
});

test("E1 同一客户端两条同名绑定只更换指定行，错误登录与交叉编号不能代撤", async t => {
  const e = await 复核站环境(t);
  e.上线(e.rows[1].header);
  await e.项目.attachSession(e.b);
  t.mock.method(Object.getPrototypeOf(e.ctx.get("sessionProjections")), "getProjections", () => ({ values: { title: "同名" } }));
  const client = await 客户连接(t, e.origin);
  const ids = [];
  for (const 短号 of ["aaaaaaaa", "bbbbbbbb"]) {
    const x = (await e.列对话((await e.列表()).targetsId)).find(x => x.sessionShort === 短号);
    const code = 检查签发(await e.签发((await e.选对话(x.choiceId)).data.selectionId));
    const { requestId } = await client.申请(code);
    ids.push(requestId);
    const 审 = await e.核对((await e.待绑定())[0].reviewChoiceId);
    assert.ok((await e.答复(审.data.reviewId)).data.approved);
  }
  const 行 = (await e.授权("overview")).data.bound;
  const [a, b] = ["aaaaaaaa", "bbbbbbbb"].map(id => 行.find(x => x.sessionShort === id));
  assert.equal(a.title, b.title);
  const op = { actionId: a.actionId, rowId: a.rowId };
  e.切换(e.登入());
  assert.equal((await e.授权("rebind", op)).status, 409);
  e.切换(e.owner);
  assert.equal((await e.授权("rebind", { ...op, rowId: b.rowId })).status, 409);
  for (const id of ids) assert.equal((await client.查(id)).state, "approved");
  const r = await e.授权("rebind", op);
  assert.ok(r.data.invitation);
  assert.equal((await client.查(ids[0])).state, "inactive");
  assert.equal((await client.查(ids[1])).state, "approved");
  assert.deepEqual((await e.已绑定()).map(x => x.sessionShort), ["bbbbbbbb"]);
  assert.deepEqual((await e.待绑定()).map(x => x.sessionShort), ["aaaaaaaa"]);
});

test("E1 投递后未领取时换绑不自动中断队列，不凭撤权发新码", async t => {
  const e = await 任务站(t);
  const 已投 = Promise.withResolvers();
  const 原 = t.mock.method(e.agent, "followup", x => 已投.resolve(x));
  assert.equal((await e.client.发(e.派)).state, "accepted");
  const 消息 = await 已投.promise;
  await 等执行状态(e, "已投递");
  const r = await e.授权("rebind", await 换绑操作(e));
  assert.ok(r.data.pendingCleanup);
  assert.equal(r.data.invitation, null);
  assert.match(e.检查().reason, /待确认事项/);
  assert.deepEqual(await e.待绑定(), []);
  assert.equal((await e.client.发(e.查)).state, "unavailable");
  e.完成(消息);
  for (let i = 0; i < 150 && e.宿主.待收尾().length; i++) await 等待(20);
  assert.deepEqual(e.宿主.待收尾(), []);
  assert.deepEqual(await e.待绑定(), []);
  assert.equal(原.mock.callCount(), 1);
});

test("派单09.2 管理通道用户中断旧单重载撤权后确认释放且旧授权不复活", { timeout: 30000 }, async t => {
  const e = await 直接任务站(t);
  const { owner, 受限 } = e;
  const { 发, 派, agent } = await e.绑定(0);
  agent.仅文本 = true;
  const 单 = await 派("用户中断旧单");
  agent.whenIdle = async () => { throw new Error("模拟停止记录缺失"); };
  agent.session.append("turn/end", { turn: 1, reason: { kind: "aborted", reason: { kind: "user" } } });
  agent.status = "idle";
  assert.equal((await 发(单.等)).state, "needs_review");
  agent.whenIdle = async () => {};
  assert.deepEqual(e.m.列出核查(owner, () => true).items, []);
  const 行 = (await e.m.绑定总表(owner)).bound.find(x => x.sessionShort === "aaaaaaaa");
  assert.ok(行?.actionId);
  assert.ok((await e.m.解除绑定(owner, 行.actionId)).ok);
  const 旧列 = e.m.列出核查(owner, () => true);
  assert.equal(旧列.items.length, 1);
  const 旧预览 = await e.m.预览核查(owner, 旧列.items[0].choiceId, () => true);
  assert.equal(旧预览.ok, true);
  assert.equal(旧预览.turn, 1);
  assert.equal(旧预览.userAborted, true);

  const m = await e.重载();
  assert.equal((await m.确认核查(owner, 旧预览.reviewId, () => true)).ok, false);
  const 列 = m.列出核查(owner, () => true);
  assert.equal(列.items.length, 1);
  assert.deepEqual(Object.keys(列.items[0]).sort(), ["choiceId", "sessionShort", "title"]);
  const p = await m.预览核查(owner, 列.items[0].choiceId, () => true);
  assert.equal(p.ok, true);
  assert.equal(p.turn, 1);
  assert.equal(p.userAborted, true);
  assert.deepEqual(Object.keys(p).sort(), ["ok", "reviewId", "sessionShort", "title", "turn", "userAborted"]);
  assert.doesNotMatch(JSON.stringify(p), /用户中断旧单|session-aaaaaaaa|中间步骤|隐藏思考/);
  assert.ok(e.受限(0));
  const 确认 = await m.确认核查(owner, p.reviewId, () => true);
  assert.equal(确认.released, true);
  assert.equal(e.受限(0), undefined);
  assert.deepEqual(m.列出核查(owner, () => true).items, []);
  assert.equal(e.受限(0), undefined);
  assert.equal((await m.绑定总表(owner)).bound.some(x => x.sessionShort === "aaaaaaaa"), false);
  const 对话 = await m.列出对话(owner);
  const 可选 = 对话.items.find(x => x.sessionShort === "aaaaaaaa");
  assert.ok(可选?.choiceId);
  assert.ok((await m.预览对话(owner, 可选.choiceId))?.selectionId);
  assert.equal(e.次数(), 1);
  assert.equal(readdirSync(e.目录, { recursive: true }).filter(x => x.endsWith("stop.json")).length, 0);
});

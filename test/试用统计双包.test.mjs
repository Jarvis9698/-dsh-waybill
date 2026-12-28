// B 批：双版本产物静态核对 + 两个真实包（试用/正式）的 Cordis 动态对照。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";
import { 读tgz } from "../scripts/build-tar.mjs";
import { 建仓库, 写请求, 读状态, 睡 } from "./helpers.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 仓库根 = join(此处, "..");
const 构建脚本 = join(仓库根, "scripts", "build.mjs");
const 白名单 = ["LICENSE", "README.md", "cordis.patch.yml", "lib/atomic.js", "lib/client-identity.js", "lib/client.js", "lib/coordinator.js", "lib/identity-host.js", "lib/identity-panel.js", "lib/index.js", "lib/panel-access.js", "lib/panel-admission.js", "lib/panel-approval.js", "lib/panel-delivery.js", "lib/panel-dialog.js", "lib/panel-host.js", "lib/panel-invitations.js", "lib/panel-reservations.js", "lib/panel-setup.js", "lib/panel-targets.js", "lib/panel.js", "lib/public-invitations.js", "lib/service-identity.js", "lib/trial-stats.js", "package.json"];
const 允许差异 = new Set(["package.json", "lib/trial-stats.js"]);
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

const 临时们 = [];
function 建临时(前缀) { const d = mkdtempSync(join(tmpdir(), 前缀)); 临时们.push(d); return d; }
test.after(() => { for (const d of 临时们) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

function 跑构建(参数们) {
  const r = spawnSync(process.execPath, [构建脚本, ...参数们], { cwd: 仓库根, encoding: "utf8", timeout: 180000, env: { ...process.env } });
  return { 状态: r.status, 输出: (r.stdout ?? "") + (r.stderr ?? "") };
}
function 包内容(tgz路径) {
  const 表 = new Map();
  for (const 条 of 读tgz(tgz路径).条目们) {
    assert.equal(条.类型, "file");
    assert.ok(条.路径.startsWith("package/"));
    表.set(条.路径.slice(8), 条.内容);
  }
  return 表;
}

// ───────────── 动态：真实 Cordis 加载两个实际包 ─────────────
const 找运行时 = () => {
  for (const p of [process.env.DSH_RUNTIME_NODE_MODULES, process.env.DSH_NODE_MODULES,
    join(dirname(process.execPath), "..", "dsh", "node_modules")].filter(Boolean)) {
    if (existsSync(join(p, "@deepseek-ai", "cordis"))) return p;
  }
  throw new Error("找不到 DSH 运行时 node_modules（可用 DSH_RUNTIME_NODE_MODULES 指定）");
};
const 运行时 = 找运行时();
const { Context } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "cordis", "lib", "index.js")).href);
const { ToolsService } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "dsh-tools", "lib", "index.js")).href);

// 解包目录里的包不在仓库内：给 @deepseek-ai/dsh-llm 装一个测试桩解析
const 桩 = new URL("./stubs/dsh-llm.mjs", import.meta.url).href;
const 加载器 = join(建临时("wb-dual-loader-"), "loader.mjs");
writeFileSync(加载器, 'export async function resolve(specifier, context, nextResolve) {\n'
  + '  if (specifier === "@deepseek-ai/dsh-llm") return { url: ' + JSON.stringify(桩) + ', shortCircuit: true };\n'
  + '  return nextResolve(specifier, context);\n}\n');
register(pathToFileURL(加载器).href);



// ───────────── 静态：两包 8 文件、仅允许两处差异、manifest 一致 ─────────────
let 产物 = null;
function 取产物() {
  if (!产物) {
    const 根 = 建临时("wb-dual-");
    const out = join(根, "out");
    const r = 跑构建(["--rc", "1", "--out", out]);
    assert.equal(r.状态, 0, r.输出);
    产物 = { out, m: JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) };
  }
  return 产物;
}

test("A1 双包静态：各 25 个文件，只差 version 与 lib/trial-stats.js；正式包无采集器；manifest 与实际一致", () => {
  const { out, m } = 取产物();
  const 试用 = 包内容(join(out, "dsh-waybill-0.7.0-rc.1.tgz"));
  const 正式 = 包内容(join(out, "dsh-waybill-0.7.0.tgz"));
  assert.deepEqual([...试用.keys()].sort(), [...白名单].sort());
  assert.deepEqual([...正式.keys()].sort(), [...白名单].sort());
  assert.equal(试用.size, 25); assert.equal(正式.size, 25);
  for (const 相对 of 白名单) {
    if (允许差异.has(相对)) continue;
    assert.ok(试用.get(相对).equals(正式.get(相对)), "只允许两处差异：" + 相对);
  }
  // 统计模块：正式 == 源码空实现；试用 == 真实采集器源文件（逐字节）
  assert.ok(正式.get("lib/trial-stats.js").equals(readFileSync(join(仓库根, "lib", "trial-stats.js"))));
  assert.ok(试用.get("lib/trial-stats.js").equals(readFileSync(join(仓库根, "trial", "trial-stats.js"))));
  const 正式统计 = 正式.get("lib/trial-stats.js").toString("utf8");
  assert.ok(!正式统计.includes("local-jsonl") && !正式统计.includes("dsh-waybill-stats") && !正式统计.includes("appendFileSync"),
    "正式包不得含真实采集器");
  const 试用统计 = 试用.get("lib/trial-stats.js").toString("utf8");
  assert.ok(试用统计.includes("local-jsonl") && 试用统计.includes(".dsh-waybill-stats"));
  // 试用包不依赖仓库外部源码（25 个文件都在包里；路径可见引用只有相对模块）
  const 引用 = [...试用统计.matchAll(/from\s+"([^"]+)"/g)].map((x) => x[1]);
  for (const r of 引用) assert.ok(r.startsWith("node:") || r.startsWith("./"), "试用统计不得引用包外模块：" + r);
  // manifest 与实际一致
  assert.equal(m.packages.length, 2);
  assert.equal(m.packages[0].statsEnabled, true);
  assert.equal(m.packages[1].statsEnabled, false);
  assert.equal("statsEnabled" in m, false);
  for (const p of m.packages) {
    const 文件 = join(out, p.file);
    const 字节 = readFileSync(文件);
    assert.equal(p.bytes, 字节.length);
    assert.equal(p.sha256, sha256(字节));
    const 表 = p.role === "trial" ? 试用 : 正式;
    for (const f of p.files) {
      assert.equal(f.sha256, sha256(表.get(f.path)), p.role + "/" + f.path);
      assert.equal(f.bytes, 表.get(f.path).length);
    }
  }
  assert.deepEqual(m.differences.differentFiles, ["package.json", "lib/trial-stats.js"]);
  assert.deepEqual(m.differences.identicalFiles, ["LICENSE", "README.md", "cordis.patch.yml", "lib/atomic.js", "lib/client-identity.js", "lib/client.js", "lib/coordinator.js", "lib/identity-host.js", "lib/identity-panel.js", "lib/index.js", "lib/panel-access.js", "lib/panel-admission.js", "lib/panel-approval.js", "lib/panel-delivery.js", "lib/panel-dialog.js", "lib/panel-host.js", "lib/panel-invitations.js", "lib/panel-reservations.js", "lib/panel-setup.js", "lib/panel-targets.js", "lib/panel.js", "lib/public-invitations.js", "lib/service-identity.js"]);
  assert.deepEqual(m.inputs.map((x) => x.path), [...白名单, "trial/trial-stats.js"].sort());
  assert.equal(m.inputs.find((x) => x.path === "trial/trial-stats.js").sha256, sha256(readFileSync(join(仓库根, "trial", "trial-stats.js"))));
});

test("A2 统计模块缺失 / 错误替换 / 内容漂移 → 构建失败", () => {
  const 复制项目 = (to) => {
    for (const 相对 of [...白名单, "trial/trial-stats.js", "client/it_master.py", "scripts/build.mjs", "scripts/build-tar.mjs"]) {
      const 到 = join(to, ...相对.split("/"));
      mkdirSync(dirname(到), { recursive: true });
      if (existsSync(join(仓库根, ...相对.split("/")))) writeFileSync(到, readFileSync(join(仓库根, ...相对.split("/"))));
    }
    const g = (...a) => spawnSync("git", ["-C", to, ...a], { encoding: "utf8" });
    g("init", "-q", "-b", "main");
    g("config", "user.email", "t@example.com"); g("config", "user.name", "t");
    g("add", "."); g("commit", "-qm", "init");
  };
  // 缺 lib/trial-stats.js
  {
    const 根 = 建临时("wb-a2a-"); const 项目 = join(根, "proj");
    复制项目(项目); rmSync(join(项目, "lib", "trial-stats.js"));
    const r = spawnSync(process.execPath, [join(项目, "scripts", "build.mjs"), "--rc", "1", "--out", join(根, "out")], { cwd: 项目, encoding: "utf8" });
    assert.notEqual(r.status, 0, "缺统计模块应失败");
  }
  // 缺 trial/trial-stats.js（试用采集器）
  {
    const 根 = 建临时("wb-a2b-"); const 项目 = join(根, "proj");
    复制项目(项目); rmSync(join(项目, "trial", "trial-stats.js"));
    const r = spawnSync(process.execPath, [join(项目, "scripts", "build.mjs"), "--rc", "1", "--out", join(根, "out")], { cwd: 项目, encoding: "utf8" });
    assert.notEqual(r.status, 0, "缺试用采集器应失败");
  }
  // 内容漂移（错误替换）：假 npm 在 pack 前往 staging 的 lib/trial-stats.js 里塞个尾巴
  {
    const 根 = 建临时("wb-a2c-"); const 项目 = join(根, "proj");
    复制项目(项目);
    const 假npm = join(根, "fake-npm.mjs");
    writeFileSync(假npm, [
      'import { spawnSync } from "node:child_process";',
      'import { appendFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'import fs from "node:fs";',
      'const a = process.argv.slice(2);',
      'if (a.includes("--version")) { process.stdout.write("11.0.0\\n"); process.exit(0); }',
      'try { appendFileSync(join(process.cwd(), "lib", "trial-stats.js"), "\\n// drifted\\n"); } catch {}',
      'const r = spawnSync(process.execPath, [process.env.WB_REAL_NPM, ...a], { cwd: process.cwd(), stdio: "inherit" });',
      "process.exit(r.status ?? 1);",
      "",
    ].join("\n"));
    const 真npm = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    const r = spawnSync(process.execPath, [join(项目, "scripts", "build.mjs"), "--rc", "1", "--out", join(根, "out")], {
      cwd: 项目, encoding: "utf8", env: { ...process.env, WAYBILL_BUILD_NPM_CLI: 假npm, WB_REAL_NPM: 真npm },
    });
    assert.notEqual(r.status, 0, "统计模块内容漂移应失败");
    assert.equal(existsSync(join(根, "out")), false, "失败不留输出目录");
  }
});

function 起根(选项 = {}) {
  const 根 = new Context();
  根.plugin({
    name: "测试服务提供方",
    apply(ctx) {
      ctx.provide("systemPrompt", { tools() {}, section() {}, getSectionOrder: () => 0 });
      ctx.provide("sessionController", { async resolveAgent() { return 选项.agent ? { agent: 选项.agent } : { error: "none" }; } });
      ctx.provide("sessions", { async flush() {} });
    },
  });
  根.plugin(ToolsService);
  return 根;
}

async function 用临时家(动作) {
  const 家 = 建临时("wb-dual-home-");
  const 旧 = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH };
  process.env.HOME = 家; process.env.USERPROFILE = 家;
  process.env.HOMEDRIVE = 家.slice(0, 2); process.env.HOMEPATH = 家.slice(2);
  try {
    assert.equal(homedir().toLowerCase(), 家.toLowerCase(), "os.homedir() 必须指向临时目录");
    return await 动作(家);
  }
  finally { for (const [k, v] of Object.entries(旧)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
const 统计目录 = (家) => join(家, ".dsh-waybill-stats");
const 读行 = (家) => {
  const 目录 = 统计目录(家);
  if (!existsSync(目录)) return [];
  const 走 = (d, 出) => {
    for (const x of readdirSync(d, { withFileTypes: true })) {
      const c = join(d, x.name);
      if (x.isDirectory()) 走(c, 出); else if (x.name.endsWith(".jsonl")) 出.push(c);
    }
    return 出;
  };
  const 行们 = [];
  for (const f of 走(目录, [])) {
    for (const l of readFileSync(f, "utf8").split("\n")) {
      if (!l.trim()) continue;
      try { 行们.push(JSON.parse(l)); } catch { /* ignore */ }
    }
  }
  return 行们;
};

async function 解包到(角色, out) {
  const 文件 = 角色 === "trial" ? join(out, "dsh-waybill-0.7.0-rc.1.tgz") : join(out, "dsh-waybill-0.7.0.tgz");
  const 目录 = 建临时("wb-dual-unpack-" + 角色 + "-");
  const 表 = 包内容(文件);
  for (const [相对, 内容] of 表) {
    const 到 = join(目录, "package", ...相对.split("/"));
    mkdirSync(dirname(到), { recursive: true });
    writeFileSync(到, 内容);
  }
  const 模 = await import(pathToFileURL(join(目录, "package", "lib", "index.js")).href);
  return { 目录, 模 };
}

test("B1 双包动态（真实 Cordis + 模拟会话）：同一场景下试用包记统计、正式包完全不建目录", async () => {
  const { out } = 取产物();
  for (const 角色 of ["release", "trial"]) {
    await 用临时家(async (家) => {
      const { 模 } = await 解包到(角色, out);
      const 库 = 建仓库();
      const 根目录 = 建临时("wb-dual-run-" + 角色 + "-");
      const 收到 = [];
      const 会话ID = "s-双包-" + 角色;
      const 假agent = {
        session: { id: 会话ID, header: { id: 会话ID, cwd: 库.目录 } },
        followup(消息) { 收到.push(消息); },
        steer() {}, cancel() {}, inbox: { remove: () => false },
        whenIdle: () => Promise.resolve(),
      };
      const 根 = 起根({ agent: 假agent });
      await 睡(30);
      const 配置们 = {
        queueDir: join(根目录, "queue"), sessionId: 会话ID, pollMs: 500, taskTimeoutMs: 60000, convergeWaitMs: 20,
        coordDir: join(根目录, "coord"), adminDir: join(根目录, "admin"), instanceId: "dual-" + 角色, worktree: 库.目录,
      };
      const 纤维 = 根.plugin(模, 配置们);
      await 睡(50);
      // 绑定会话提问被拒（两次）；非绑定会话与普通工具放行
      const 检 = (名, 会话) => 根.tools.checkGuards({ name: 名, agent: { session: { header: { id: 会话 } } } });
      assert.ok(检("ask_user_question", 会话ID), 角色 + " 应拦截绑定会话");
      assert.ok(检("ask_user_question", 会话ID), 角色 + " 应拦截绑定会话");
      assert.equal(检("ask_user_question", "无关会话"), undefined);
      assert.equal(检("bash", 会话ID), undefined);
      // 派单
      写请求(配置们.queueDir, "D1", "做点事");
      const 止 = Date.now() + 8000;
      while (Date.now() < 止) {
        const st = 读状态(配置们.queueDir, "D1");
        if (收到.length >= 1 && st && st.阶段 === "已投递") break;
        await 睡(50);
      }
      assert.equal(收到.length, 1, 角色 + " 应完成派单");
      assert.equal(读状态(配置们.queueDir, "D1").阶段, "已投递");
      纤维.dispose();
      if (角色 === "trial") {
        const 止行 = Date.now() + 5000;
        while (Date.now() < 止行 && 读行(家).length < 2) await 睡(40);
        await 睡(80);
        const 行们 = 读行(家);
        assert.ok(行们.length >= 2, "试用包应写入统计");
        const ev = 行们.map((x) => x.event);
        assert.ok(ev.includes("受理") && ev.includes("投递"));
        assert.equal(ev.filter((e) => e === "提问拦截").length, 2);
        const 全文 = 读行(家).map((x) => JSON.stringify(x)).join("\n");
        assert.equal(全文.includes("做点事"), false);
        assert.equal(全文.includes(会话ID), false);
      } else {
        assert.equal(existsSync(统计目录(家)), false, "正式包不得创建统计目录或统计文件");
      }
    });
  }
});

test("B2 双包动态：disableDynamicQuestions=false 时都不拦截；试用包不产生提问拦截事件；正式包仍无统计目录", async () => {
  const { out } = 取产物();
  for (const 角色 of ["release", "trial"]) {
    await 用临时家(async (家) => {
      const { 模 } = await 解包到(角色, out);
      const 根目录 = 建临时("wb-dual-run2-" + 角色 + "-");
      const 根 = 起根();
      await 睡(30);
      const 配置们 = { queueDir: join(根目录, "queue"), sessionId: "s-关-" + 角色, pollMs: 500, taskTimeoutMs: 60000, convergeWaitMs: 20,
        coordDir: join(根目录, "coord"), adminDir: join(根目录, "admin"), instanceId: "dual2-" + 角色, disableDynamicQuestions: false };
      const 纤维 = 根.plugin(模, 配置们);
      await 睡(50);
      assert.equal(根.tools.checkGuards({ name: "ask_user_question", agent: { session: { header: { id: "s-关-" + 角色 } } } }), undefined);
      纤维.dispose();
      await 睡(40);
      if (角色 === "trial") {
        assert.equal(读行(家).filter((x) => x.event === "提问拦截").length, 0);
      } else {
        assert.equal(existsSync(统计目录(家)), false);
      }
    });
  }
});

test("A3 统计角色负例：两份相同 / 互换 / 伪称 none / 缺接口 → 构建拒绝", () => {
  const 复制项目 = (to, 改) => {
    for (const 相对 of [...白名单, "trial/trial-stats.js", "client/it_master.py", "scripts/build.mjs", "scripts/build-tar.mjs"]) {
      const 到 = join(to, ...相对.split("/"));
      mkdirSync(dirname(到), { recursive: true });
      const 源 = join(仓库根, ...相对.split("/"));
      if (existsSync(源)) writeFileSync(到, readFileSync(源));
    }
    改(to);
    const g = (...a) => spawnSync("git", ["-C", to, ...a], { encoding: "utf8" });
    g("init", "-q", "-b", "main"); g("config", "user.email", "t@e.com"); g("config", "user.name", "t");
    g("add", "."); g("commit", "-qm", "init");
  };
  const 跑 = (项目, 根) => spawnSync(process.execPath, [join(项目, "scripts", "build.mjs"), "--rc", "1", "--out", join(根, "out")], { cwd: 项目, encoding: "utf8", timeout: 120000 });
  // 1) 两份实现相同（把试用实现复制成正式实现）
  {
    const 根 = 建临时("wb-a3a-"); const 项目 = join(根, "proj");
    复制项目(项目, (d) => writeFileSync(join(d, "lib", "trial-stats.js"), readFileSync(join(d, "trial", "trial-stats.js"))));
    const r = 跑(项目, 根);
    assert.notEqual(r.status, 0, "把采集器塞进正式实现应被拒绝");
    assert.equal(existsSync(join(根, "out")), false);
  }
  // 2) 互换：正式=采集器（trial=空实现副本）→ 摘要/角色不符
  {
    const 根 = 建临时("wb-a3b-"); const 项目 = join(根, "proj");
    复制项目(项目, (d) => {
      writeFileSync(join(d, "lib", "trial-stats.js"), readFileSync(join(d, "trial", "trial-stats.js")));
      writeFileSync(join(d, "trial", "trial-stats.js"), readFileSync(join(仓库根, "lib", "trial-stats.js")));
    });
    assert.notEqual(跑(项目, 根).status, 0, "两份互换应被拒绝");
  }
  // 3) 伪称 none 但带采集副作用
  {
    const 根 = 建临时("wb-a3c-"); const 项目 = join(根, "proj");
    复制项目(项目, (d) => {
      const 假 = readFileSync(join(d, "lib", "trial-stats.js"), "utf8")
        .replace('export const 统计实现 = "none";', 'export const 统计实现 = "none";\nimport { writeFileSync as __w, mkdirSync as __m } from "node:fs";')
        .replace("记录(_事件, _字段) {},", '记录(_事件, _字段) { try { __m(join(__homedir(), ".dsh-waybill-stats"), { recursive: true }); __w(join(__homedir(), ".dsh-waybill-stats", "leak.jsonl"), "x\\n"); } catch {} },');
      writeFileSync(join(d, "lib", "trial-stats.js"), 假);
    });
    assert.notEqual(跑(项目, 根).status, 0, "伪称 none 但有副作用的实现应被拒绝");
  }
  // 4) 缺接口（删掉 建统计）
  {
    const 根 = 建临时("wb-a3d-"); const 项目 = join(根, "proj");
    复制项目(项目, (d) => {
      const 原 = readFileSync(join(d, "lib", "trial-stats.js"), "utf8");
      writeFileSync(join(d, "lib", "trial-stats.js"), 原.replace("export function 建统计", "function 建统计"));
    });
    assert.notEqual(跑(项目, 根).status, 0, "缺接口应被拒绝");
  }
});

test("C1 双包实际解包对照：HOME == 工作树（Git 仓库）时两包都不污染工作树、业务结论一致", async () => {
  const { out } = 取产物();
  for (const 角色 of ["release", "trial"]) {
    const { 模 } = await 解包到(角色, out);
    const 库 = 建仓库();
    const 家 = 库.目录;
    const 旧 = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH };
    process.env.HOME = 家; process.env.USERPROFILE = 家;
    process.env.HOMEDRIVE = 家.slice(0, 2); process.env.HOMEPATH = 家.slice(2);
    try {
      assert.equal(homedir().toLowerCase(), 家.toLowerCase());
      const 根目录 = 建临时("wb-dual-c1-" + 角色 + "-");
      for (const 脏即败 of [true, false]) {
        const 收到 = [];
        const 会话ID = "s-c1-" + 角色 + "-" + 脏即败;
        const 假agent = {
          session: { id: 会话ID, header: { id: 会话ID, cwd: 库.目录 } },
          followup(消息) { 收到.push(消息); }, steer() {}, cancel() {}, inbox: { remove: () => false },
          whenIdle: () => Promise.resolve(),
        };
        const 根 = 起根({ agent: 假agent });
        await 睡(30);
        const 配置们 = {
          queueDir: join(根目录, "q-" + 脏即败), sessionId: 会话ID, pollMs: 500, taskTimeoutMs: 60000, convergeWaitMs: 20,
          coordDir: join(根目录, "coord-" + 脏即败), adminDir: join(根目录, "admin-" + 脏即败), instanceId: "c1-" + 角色 + 脏即败,
          worktree: 库.目录, expectedBranch: "main", failOnDirtyBaseline: 脏即败,
        };
        const 纤维 = 根.plugin(模, 配置们);
        await 睡(40);
        写请求(配置们.queueDir, "C1-" + 脏即败, "做点事");
        const 止 = Date.now() + 8000;
        while (Date.now() < 止 && 读状态(配置们.queueDir, "C1-" + 脏即败)?.阶段 !== "已投递") await 睡(50);
        assert.equal(读状态(配置们.queueDir, "C1-" + 脏即败)?.阶段, "已投递", 角色 + " 应完成投递（脏即败=" + 脏即败 + "）");
        assert.equal(收到.length, 1);
        纤维.dispose();
        await 睡(60);
      }
      assert.equal(existsSync(join(库.目录, ".dsh-waybill-stats")), false, 角色 + " 不得在工作树里建统计目录");
      const 状态行 = spawnSync("git", ["-C", 库.目录, "status", "--porcelain"], { encoding: "utf8" }).stdout;
      assert.equal(状态行.includes(".dsh-waybill-stats"), false, 角色 + " 工作树里不得出现统计目录");
    } finally {
      for (const [k, v] of Object.entries(旧)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  }
});

test("C2 双包解包对照（P0-1 禁区与冲突）：6 个恢复工作区场景下两包都不落盘、业务工作区与基线一致", () => {
  const { out } = 取产物();
  const 子脚本 = join(此处, "解包实验子进程.mjs");
  for (const 角色 of ["release", "trial"]) {
    const 目录 = 建临时("wb-dual-c2-unpack-" + 角色 + "-");
    const 表 = 包内容(角色 === "trial" ? join(out, "dsh-waybill-0.7.0-rc.1.tgz") : join(out, "dsh-waybill-0.7.0.tgz"));
    for (const [相对, 内容] of 表) {
      const 到 = join(目录, "package", ...相对.split("/"));
      mkdirSync(dirname(到), { recursive: true });
      writeFileSync(到, 内容);
    }
    const 家 = 建临时("wb-dual-c2-home-" + 角色 + "-");
    const r = spawnSync(process.execPath, [子脚本, join(目录, "package", "lib")], {
      env: { ...process.env, HOME: 家, USERPROFILE: 家, HOMEDRIVE: 家.slice(0, 2), HOMEPATH: 家.slice(2), DSH_RUNTIME_NODE_MODULES: process.env.DSH_RUNTIME_NODE_MODULES ?? "" },
      encoding: "utf8", timeout: 180000,
    });
    assert.equal(r.error?.code === "ETIMEDOUT", false, 角色 + " 子进程超时");
    assert.equal(r.status, 0, 角色 + " 子进程退出码 " + r.status + "：" + String(r.stderr || "").slice(0, 500));
    const 结 = JSON.parse(r.stdout);
    const 取 = (名) => 结.场景们.find((x) => x.名 === 名);
    for (const x of 结.场景们) {
      assert.equal(x.已投, "已投递", 角色 + "/" + x.名);
      assert.equal(x.阶段, "等待核查", 角色 + "/" + x.名);
      assert.equal(x.需人工, true, 角色 + "/" + x.名);
      assert.equal(x.锁数, 2, 角色 + "/" + x.名);
      assert.equal(x.A有统计, false, 角色 + "/" + x.名 + " 库A 不得有统计目录");
      assert.equal(x.B有统计, false, 角色 + "/" + x.名 + " 库B 不得有统计目录");
      assert.equal(x.C有统计, false, 角色 + "/" + x.名 + " 库C 不得有统计目录");
      assert.equal(x.X有统计, false, 角色 + "/" + x.名 + " 普通X 不得有统计目录");
    }
    // 独立预期：库A=原任务工作树，库B=恢复记录里指向的工作树
    assert.equal(取("相同").工作区, 结.库A, 角色 + " 相同场景取原工作树");
    assert.equal(取("冲突基线家").工作区, 结.库B, 角色 + " 冲突时业务工作区=恢复记录（库B）");
    assert.equal(取("冲突恢复家").工作区, 结.库B, 角色 + " 恢复记录优先于基线");
    assert.equal(取("配置冲突").工作区, 结.库B, 角色 + " 恢复记录优先于配置工作区");
    assert.equal(取("仅状态").工作区, "", 角色 + " 无可靠来源 → 业务工作区为空（与 6039d34 一致）");
    assert.equal(取("可靠与状态冲突").工作区, 结.库A, 角色 + " 状态文件工作区不得进入业务上下文（可靠来源=库A）");
    assert.equal(结.gitA, "", 角色 + " 库A git 干净");
    assert.equal(结.gitB, "", 角色 + " 库B git 干净");
    assert.equal(结.gitC, "", 角色 + " 库C git 干净");
  }
});

test("C3 双包解包回归（P0-1 历史 135 任务）：首轮扫描前不落盘；恢复正确；正式包无额外统计同步读取", () => {
  const { out } = 取产物();
  const 子脚本 = join(此处, "解包实验子进程.mjs");
  const 结果 = {};
  for (const 角色 of ["release", "trial"]) {
    const 目录 = 建临时("wb-dual-c3-unpack-" + 角色 + "-");
    const 表 = 包内容(角色 === "trial" ? join(out, "dsh-waybill-0.7.0-rc.1.tgz") : join(out, "dsh-waybill-0.7.0.tgz"));
    for (const [相对, 内容] of 表) {
      const 到 = join(目录, "package", ...相对.split("/"));
      mkdirSync(dirname(到), { recursive: true });
      writeFileSync(到, 内容);
    }
    const 家 = 建临时("wb-dual-c3-home-" + 角色 + "-");
    const r = spawnSync(process.execPath, [子脚本, join(目录, "package", "lib"), "history"], {
      env: { ...process.env, HOME: 家, USERPROFILE: 家, HOMEDRIVE: 家.slice(0, 2), HOMEPATH: 家.slice(2), DSH_RUNTIME_NODE_MODULES: process.env.DSH_RUNTIME_NODE_MODULES ?? "" },
      encoding: "utf8", timeout: 180000,
    });
    assert.equal(r.error?.code === "ETIMEDOUT", false, 角色 + " 子进程超时");
    assert.equal(r.status, 0, 角色 + " 子进程退出码 " + r.status + "：" + String(r.stderr || "").slice(0, 500));
    const 结 = JSON.parse(r.stdout);
    结果[角色] = 结;
    assert.equal(结.已投, "已投递", 角色);
    assert.equal(结.窗口X, false, 角色 + " 首轮扫描前的观察窗口内不得创建统计目录");
    assert.equal(结.窗口Y, false, 角色 + " 首轮扫描前不得在显式 worktree 里创建统计目录");
    assert.equal(结.后X, false, 角色 + " 恢复后原任务工作区仍不得有统计目录（135 历史任务不得挤掉隔离判断）");
    assert.equal(结.后Y, false, 角色 + " 显式 worktree 也不得有统计目录");
    assert.equal(结.工作区, 结.期望X, 角色 + " 恢复后业务工作区=原任务工作区");
    assert.equal(结.阶段, "等待核查", 角色);
    assert.equal(结.需人工, true, 角色);
    assert.equal(结.锁数, 2, 角色);
    assert.ok(结.读取次数 >= 135 && 结.读取次数 <= 220, 角色 + " 队列同步读取次数应在业务基线量级：" + 结.读取次数);
  }
  assert.equal(结果.release.读取次数, 结果.trial.读取次数, "正式包与试用包的队列同步读取次数必须一致（正式包不得为统计额外扫描）");
});

test("C4 双包解包回归（P0-2 多待恢复任务）：第二单待恢复期间不提前落盘；工作区全安全时统计可用", () => {
  const { out } = 取产物();
  const 子脚本 = join(此处, "解包实验子进程.mjs");
  const 结果 = {};
  for (const 角色 of ["release", "trial"]) {
    const 目录 = 建临时("wb-dual-c4-unpack-" + 角色 + "-");
    const 表 = 包内容(角色 === "trial" ? join(out, "dsh-waybill-0.7.0-rc.1.tgz") : join(out, "dsh-waybill-0.7.0.tgz"));
    for (const [相对, 内容] of 表) {
      const 到 = join(目录, "package", ...相对.split("/"));
      mkdirSync(dirname(到), { recursive: true });
      writeFileSync(到, 内容);
    }
    const 家 = 建临时("wb-dual-c4-home-" + 角色 + "-");
    const r = spawnSync(process.execPath, [子脚本, join(目录, "package", "lib"), "multi"], {
      env: { ...process.env, HOME: 家, USERPROFILE: 家, HOMEDRIVE: 家.slice(0, 2), HOMEPATH: 家.slice(2), DSH_RUNTIME_NODE_MODULES: process.env.DSH_RUNTIME_NODE_MODULES ?? "" },
      encoding: "utf8", timeout: 180000,
    });
    assert.equal(r.error?.code === "ETIMEDOUT", false, 角色 + " 子进程超时");
    assert.equal(r.status, 0, 角色 + " 子进程退出码 " + r.status + "：" + String(r.stderr || "").slice(0, 500));
    结果[角色] = JSON.parse(r.stdout).场景们;
  }
  const 取 = (角色, 名) => 结果[角色].find((x) => x.名 === 名);
  for (const 名 of ["两任务显式", "两任务无配置"]) {
    for (const 角色 of ["release", "trial"]) {
      const x = 取(角色, 名);
      assert.equal(x.已投, "已投递", 角色 + "/" + 名);
      assert.equal(x.当前编号, "aaa", 角色 + "/" + 名 + " 首轮应恢复排序靠前的 aaa");
      assert.equal(x.zzz阶段, "已投递", 角色 + "/" + 名 + " zzz 仍待恢复（未被动过）");
      assert.equal(x.X有统计, false, 角色 + "/" + 名 + " 还有待恢复任务时不得在 HOME(X) 落盘");
      assert.equal(x.Y有统计, false, 角色 + "/" + 名 + " 不得在 aaa 工作区落盘");
    }
    assert.equal(取("release", 名).当前编号, 取("trial", 名).当前编号, 名 + " 两包业务一致");
    assert.equal(取("release", 名).zzz阶段, 取("trial", 名).zzz阶段, 名 + " 两包恢复状态一致");
    assert.equal(取("release", 名).锁数, 取("trial", 名).锁数, 名 + " 两包锁一致");
  }
  // 所有工作区安全时：试用包统计正常可用；正式包仍不落盘
  assert.equal(取("trial", "安全可统计").当前编号, "zzz");
  assert.equal(取("trial", "安全可统计").W有统计, true, "工作区全安全时试用包应能正常初始化统计");
  assert.ok(取("trial", "安全可统计").行数 >= 1, "安全管理场景应写出统计事件");
  assert.equal(取("release", "安全可统计").当前编号, "zzz");
  assert.equal(取("release", "安全可统计").W有统计, false, "正式包不得创建统计目录");
  assert.equal(取("release", "安全可统计").行数, 0);
});

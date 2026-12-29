import { 接入源码, 接入包, 配套路径, 配套参数 } from "./构建配套.mjs";
// B 批：双版本产物静态核对 + 两个真实包（试用/正式）的 Cordis 动态对照。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";
import { 读tgz } from "../scripts/build-tar.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 仓库根 = join(此处, "..");
const 构建脚本 = join(仓库根, "scripts", "build.mjs");
const 白名单 = ["LICENSE", "README.md", "cordis.patch.yml", "lib/atomic.js", "lib/client-identity.js", "lib/client.js", "lib/coordinator.js", "lib/identity-host.js", "lib/identity-panel.js", "lib/index.js", "lib/panel-access.js", "lib/panel-admission.js", "lib/panel-approval.js", "lib/panel-delivery.js", "lib/panel-dialog.js", "lib/panel-host.js", "lib/panel-invitations.js", "lib/panel-reservations.js", "lib/panel-setup.js", "lib/panel-targets.js", "lib/panel.js", "lib/public-invitations.js", "lib/service-identity.js", "lib/trial-stats.js", 接入包, "package.json"];
const 允许差异 = new Set(["package.json", "lib/trial-stats.js"]);
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

const 临时们 = [];
function 建临时(前缀) { const d = mkdtempSync(join(tmpdir(), 前缀)); 临时们.push(d); return d; }
test.after(() => { for (const d of 临时们) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

function 跑构建(参数们) {
  const r = spawnSync(process.execPath, [构建脚本, ...配套参数(参数们)], { cwd: 仓库根, encoding: "utf8", timeout: 180000, env: { ...process.env } });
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



// ───────────── 静态：两包 26 文件、仅允许两处差异、manifest 一致 ─────────────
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

test("A1 双包静态：各 26 个文件，只差 version 与 lib/trial-stats.js；正式包无采集器；manifest 与实际一致", () => {
  const { out, m } = 取产物();
  const 试用 = 包内容(join(out, "dsh-waybill-0.8.0-rc.1.tgz"));
  const 正式 = 包内容(join(out, "dsh-waybill-0.8.0.tgz"));
  assert.deepEqual([...试用.keys()].sort(), [...白名单].sort());
  assert.deepEqual([...正式.keys()].sort(), [...白名单].sort());
  assert.equal(试用.size, 26); assert.equal(正式.size, 26);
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
  // 试用包不依赖仓库外部源码（26 个文件都在包里；路径可见引用只有相对模块）
  const 引用 = [...试用统计.matchAll(/from\s+"([^"]+)"/g)].map((x) => x[1]);
  for (const r of 引用) assert.ok(r.startsWith("node:") || r.startsWith("./"), "试用统计不得引用包外模块：" + r);
  // manifest 与实际一致
  assert.equal(m.packages.length, 2);
  assert.equal(m.packages[0].statsEnabled, false);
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
  assert.deepEqual(m.differences.identicalFiles, ["LICENSE", "README.md", "cordis.patch.yml", "lib/atomic.js", "lib/client-identity.js", "lib/client.js", "lib/coordinator.js", "lib/identity-host.js", "lib/identity-panel.js", "lib/index.js", "lib/panel-access.js", "lib/panel-admission.js", "lib/panel-approval.js", "lib/panel-delivery.js", "lib/panel-dialog.js", "lib/panel-host.js", "lib/panel-invitations.js", "lib/panel-reservations.js", "lib/panel-setup.js", "lib/panel-targets.js", "lib/panel.js", "lib/public-invitations.js", "lib/service-identity.js", 接入包]);
  assert.deepEqual(m.inputs.map((x) => x.path), [...白名单, ...接入源码, "trial/trial-stats.js"].sort());
  assert.equal(m.inputs.find((x) => x.path === "trial/trial-stats.js").sha256, sha256(readFileSync(join(仓库根, "trial", "trial-stats.js"))));
});

test("A2 统计模块缺失 / 错误替换 / 内容漂移 → 构建失败", () => {
  const 复制项目 = (to) => {
    for (const 相对 of [...白名单, "trial/trial-stats.js", ...接入源码, "scripts/build.mjs", "scripts/build-tar.mjs"]) {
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
    const r = spawnSync(process.execPath, [join(项目, "scripts", "build.mjs"), "--codex", 配套路径(), "--rc", "1", "--out", join(根, "out")], { cwd: 项目, encoding: "utf8" });
    assert.notEqual(r.status, 0, "缺统计模块应失败");
  }
  // 缺 trial/trial-stats.js（试用采集器）
  {
    const 根 = 建临时("wb-a2b-"); const 项目 = join(根, "proj");
    复制项目(项目); rmSync(join(项目, "trial", "trial-stats.js"));
    const r = spawnSync(process.execPath, [join(项目, "scripts", "build.mjs"), "--codex", 配套路径(), "--rc", "1", "--out", join(根, "out")], { cwd: 项目, encoding: "utf8" });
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
    const r = spawnSync(process.execPath, [join(项目, "scripts", "build.mjs"), "--codex", 配套路径(), "--rc", "1", "--out", join(根, "out")], {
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

async function 解包到(角色, out) {
  const 文件 = 角色 === "trial" ? join(out, "dsh-waybill-0.8.0-rc.1.tgz") : join(out, "dsh-waybill-0.8.0.tgz");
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

for (const 角色 of ["trial", "release"]) {
  test("重构01 解包后真实 Cordis 不接管旧文件队列或无 profile 的旧普通模式 · " + 角色, async () => {
    const { out, m } = 取产物();
    const { 目录, 模 } = await 解包到(角色, out);
    assert.deepEqual(readFileSync(join(目录, "package", 接入包)), readFileSync(配套路径()));
    assert.deepEqual(m.client, m.inputs.find(x => x.path === 接入包));
    for (const 名 of ["创建执行接入端", "启动执行宿主", "算审计摘要"]) assert.equal(名 in 模, false);
    const 根 = 起根();
    const q = join(目录, "queue"), coord = join(目录, "coord");
    const 警告 = [];
    const 旧配置 = { mode: "personal-panel", stateDir: q, coordDir: coord, storeId: "old", locationId: "old" };
    模.apply({ get: () => undefined, logger: { warn: msg => 警告.push(msg) } }, 旧配置);
    assert.match(警告[0], /profile/);
    const 纤维 = 根.plugin(模, { queueDir: q, sessionId: "s-old", coordDir: coord, adminDir: join(目录, "admin") });
    try {
      await 纤维;
      assert.deepEqual(readdirSync(目录), ["package"]);
    } finally {
      await 纤维.dispose();
      await 根.fiber?.dispose?.();
    }
  });
}

test("A3 统计角色负例：两份相同 / 互换 / 伪称 none / 缺接口 → 构建拒绝", () => {
  const 复制项目 = (to, 改) => {
    for (const 相对 of [...白名单, "trial/trial-stats.js", ...接入源码, "scripts/build.mjs", "scripts/build-tar.mjs"]) {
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
  const 跑 = (项目, 根) => spawnSync(process.execPath, [join(项目, "scripts", "build.mjs"), "--codex", 配套路径(), "--rc", "1", "--out", join(根, "out")], { cwd: 项目, encoding: "utf8", timeout: 120000 });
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

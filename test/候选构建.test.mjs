// C 批候选构建自动化测试：全部 Git 提交、标签与异常模拟都只在测试自建的临时仓库里进行。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync, execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 仓库根 = join(此处, "..");
const 真npm = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const 文件们 = ["package.json", "LICENSE", "README.md", "cordis.patch.yml", "lib/atomic.js", "lib/client-identity.js", "lib/client.js", "lib/coordinator.js", "lib/identity-host.js", "lib/identity-panel.js", "lib/index.js", "lib/panel-access.js", "lib/panel-admission.js", "lib/panel-approval.js", "lib/panel-delivery.js", "lib/panel-dialog.js", "lib/panel-host.js", "lib/panel-invitations.js", "lib/panel-reservations.js", "lib/panel-setup.js", "lib/panel-targets.js", "lib/panel.js", "lib/public-invitations.js", "lib/service-identity.js", "lib/trial-stats.js", "trial/trial-stats.js", "client/it_master.py", "scripts/build.mjs", "scripts/build-tar.mjs"];
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** 宿主可能继承的 Git 配置注入/重定向变量：测试子进程统一清除，避免影响临时仓库定位或触发候选构建保护。 */
const 需隔离Git变量 = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_REPLACE_REF_BASE", "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
]);
/** 集中建立测试子进程环境：清除继承的 Git 配置注入（GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n 等）与重定向变量。 */
function 隔离Git环境(基) {
  const 环境 = {};
  for (const [k, v] of Object.entries(基)) {
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) continue;
    if (需隔离Git变量.has(k)) continue;
    环境[k] = v;
  }
  return 环境;
}
const 测试环境 = () => 隔离Git环境(process.env);

const 临时们 = [];
function 建临时(前缀) {
  const d = mkdtempSync(join(tmpdir(), 前缀));
  临时们.push(d);
  return d;
}
test.after(() => { for (const d of 临时们) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } } });

function 复制项目(目标) {
  for (const 相对 of 文件们) {
    const 到 = join(目标, ...相对.split("/"));
    mkdirSync(dirname(到), { recursive: true });
    copyFileSync(join(仓库根, ...相对.split("/")), 到);
  }
}
function 建git(目录) {
  const g = (...a) => execFileSync("git", ["-C", 目录, ...a], { encoding: "utf8", env: 测试环境() });
  execFileSync("git", ["init", "-q", "-b", "main", 目录], { env: 测试环境() });
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  g("add", ".");
  g("commit", "-qm", "init");
  return g;
}
function 跑构建(参数们, 选项 = {}) {
  const 项目 = 选项.项目 ?? 仓库根;
  const 前 = 选项.预载 ? 预载参(选项.预载) : [];
  const r = spawnSync(process.execPath, [...前, 选项.脚本 ?? join(项目, "scripts", "build.mjs"), ...参数们], {
    cwd: 选项.cwd ?? 项目, encoding: "utf8", timeout: 180000,
    env: { ...测试环境(), ...(选项.env ?? {}) },
  });
  return { 状态: r.status, 输出: (r.stdout ?? "") + (r.stderr ?? "") };
}
const 读清单 = (out) => JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
const 预载参 = (路径) => ["--import", "file:///" + 路径.replace(/\\/g, "/")];

/** 准备一个独立临时仓库：复制 29 个受审输入 → git init/commit → 预览 → 注释标签。 */
function 备仓库(选项 = {}) {
  const rc = 选项.rc ?? 1;
  const 根 = 建临时("wb-cand-" + (选项.名 ?? "t") + "-");
  const 项目 = join(根, "proj");
  mkdirSync(项目);
  复制项目(项目);
  for (const [相对, 内容] of Object.entries(选项.加文件 ?? {})) {
    const 到 = join(项目, ...相对.split("/"));
    mkdirSync(dirname(到), { recursive: true });
    writeFileSync(到, 内容);
  }
  const g = 建git(项目);
  const head = g("rev-parse", "HEAD").trim();
  const 预览目录 = join(根, "prev");
  const r = 跑构建(["--mode", "preview", "--rc", String(rc), "--out", 预览目录], { 项目 });
  assert.equal(r.状态, 0, "预览构建应成功：" + r.输出);
  const 预览摘要 = sha256(readFileSync(join(预览目录, "manifest.json")));
  if (选项.标签 !== false) g("tag", "-a", "v0.7.0-rc." + rc, "-m", "候选标签 rc" + rc);
  return { 根, 项目, g, head, 预览目录, 预览摘要, rc };
}
const 模板缓存 = new Map();
function 模板仓(rc = 1) {
  const 键 = String(rc);
  if (!模板缓存.has(键)) 模板缓存.set(键, 备仓库({ rc, 名: "tpl" + rc }));
  return 模板缓存.get(键);
}
function 复制仓(模板 = 模板仓(1), 名 = "copy") {
  const 根 = 建临时("wb-cand-" + 名 + "-");
  const 项目 = join(根, "proj");
  cpSync(模板.项目, 项目, { recursive: true });
  const g = (...a) => execFileSync("git", ["-C", 项目, ...a], { encoding: "utf8", env: 测试环境() });
  return { 根, 项目, g, head: 模板.head, 预览摘要: 模板.预览摘要, rc: 模板.rc, 模板 };
}
let 序号 = 0;
function 候选参(仓, 覆盖 = {}) {
  const out = 覆盖.out ?? join(仓.根, "cand-" + (++序号));
  const args = [];
  if (覆盖.无模式 !== true) args.push("--mode", 覆盖.模式 ?? "candidate");
  args.push("--commit", 覆盖.commit ?? 仓.head, "--preview-sha256", 覆盖.摘要 ?? 仓.预览摘要, "--rc", String(覆盖.rc ?? 仓.rc), "--out", out);
  return { args, out };
}
const 真npm版本 = String(spawnSync(process.execPath, [真npm, "--version"], { encoding: "utf8", env: 测试环境() }).stdout || "").trim() + "\n";
function 造坏npm(目录, 名, 前置线 = [], 后置线 = []) {
  const 路径 = join(目录, 名);
  writeFileSync(路径, [
    'import { spawnSync } from "node:child_process";',
    'const a = process.argv.slice(2);',
    'if (a.includes("--version")) { process.stdout.write(process.env.WB_NPM_VER || ' + JSON.stringify(真npm版本) + '); process.exit(0); }',
    ...前置线,
    'const r = spawnSync(process.execPath, [process.env.WB_REAL_NPM, ...a], { cwd: process.cwd(), stdio: "inherit" });',
    ...后置线,
    'process.exit(r.status ?? 1);',
    "",
  ].join("\n"));
  return 路径;
}
/** 故障注入命中断言：marker 不存在时给出脱敏后的实际构建错误（路径、绝对盘符路径一律替换），便于定位。 */
function 断言注入命中(标记, r, 仓) {
  const 可见 = (s) => String(s)
    .split(仓.根).join("<tmp>").split(仓.项目).join("<proj>")
    .replace(/[A-Za-z]:[\\/][^\s"'<>]*/g, "<path>")
    .slice(0, 300);
  assert.equal(existsSync(标记), true, "故障注入未命中（marker 不存在）。退出码 " + r.状态 + "，实际输出：" + 可见(r.输出));
  const 内容 = readFileSync(标记, "utf8");
  assert.equal(内容.startsWith("hit"), true, "故障注入标记内容异常：" + 内容 + "；构建输出：" + 可见(r.输出));
  return 内容;
}
function 建预载(目录, 名, 行们) {
  const 路径 = join(目录, 名);
  writeFileSync(路径, [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { join, dirname } from "node:path";',
    'const 原读 = fs.readFileSync;',
    'const 原写 = fs.writeFileSync;',
    'const 原链 = fs.linkSync;',
    'const 原删 = fs.unlinkSync;',
    ...行们,
    'syncBuiltinESMExports();',
    "",
  ].join("\n"));
  return 路径;
}

// ── A. 兼容性 ────────────────────────────────────────────────

test("A1 无 --mode 与显式 --mode preview 输出完全一致；脏工作区仍可预览；preview 永远 eligibleForTrial=false 且拒绝候选参数", () => {
  const 仓 = 复制仓(模板仓(1), "a1");
  const o1 = join(仓.根, "p1");
  const o2 = join(仓.根, "p2");
  const r1 = 跑构建(["--rc", "1", "--out", o1], { 项目: 仓.项目 });
  assert.equal(r1.状态, 0, r1.输出);
  const r2 = 跑构建(["--mode", "preview", "--rc", "1", "--out", o2], { 项目: 仓.项目 });
  assert.equal(r2.状态, 0, r2.输出);
  assert.deepEqual(readdirSync(o1).sort(), readdirSync(o2).sort());
  for (const f of readdirSync(o1)) {
    assert.equal(sha256(readFileSync(join(o1, f))), sha256(readFileSync(join(o2, f))), "默认与显式 preview 产物应逐字节一致：" + f);
  }
  const m = 读清单(o1);
  assert.equal(m.manifestFormat, 2);
  assert.equal(m.mode, "preview");
  assert.equal(m.eligibleForTrial, false);
  assert.equal("candidate" in m, false, "预览清单不得混入候选字段");

  writeFileSync(join(仓.项目, "README.md"), readFileSync(join(仓.项目, "README.md"), "utf8") + "\n脏改动\n");
  writeFileSync(join(仓.项目, "untracked.tmp"), "x\n");
  const o3 = join(仓.根, "p3");
  const r3 = 跑构建(["--rc", "2", "--out", o3], { 项目: 仓.项目 });
  assert.equal(r3.状态, 0, r3.输出);
  const m3 = 读清单(o3);
  assert.equal(m3.git.dirty, true);
  assert.equal(m3.mode, "preview");
  assert.equal(m3.eligibleForTrial, false);

  const 坏们 = [
    ["--rc", "1", "--commit", 仓.head, "--out", join(仓.根, "bad1")],
    ["--rc", "1", "--preview-sha256", 仓.预览摘要, "--out", join(仓.根, "bad2")],
    ["--mode", "preview", "--rc", "1", "--commit", 仓.head, "--preview-sha256", 仓.预览摘要, "--out", join(仓.根, "bad3")],
  ];
  for (const 坏 of 坏们) {
    const r = 跑构建(坏, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0, "preview 应拒绝候选专用参数：" + JSON.stringify(坏));
    assert.match(r.输出, /不接受候选专用参数/);
    assert.equal(existsSync(坏[坏.length - 1]), false);
  }
});

// ── B. 正常候选 ──────────────────────────────────────────────

test("接入01 临时仓库配套客户端从预览到候选仍核对受审源码和相同二进制", () => {
  const 根 = 建临时("wb-cand-client-"), 项目 = join(根, "repo"), pyz = join(根, "fixture.pyz");
  复制项目(项目);
  for (const k of ["build", "desktop", "entry", "identity", "install", "mcp", "runtime", "worker"]) {
    const rel = "client/waybill_" + k + ".py";
    copyFileSync(join(仓库根, rel), join(项目, rel));
  }
  const data = Buffer.from("fixture");
  writeFileSync(pyz, data);
  const file = join(项目, "lib/identity-panel.js");
  writeFileSync(file, readFileSync(file, "utf8").replace(/const 配套摘要 = "[a-f0-9]{64}";/, 'const 配套摘要 = "' + sha256(data) + '";'));
  writeFileSync(join(项目, ".gitattributes"), "* -text\n");
  const g = 建git(项目), head = g("rev-parse", "HEAD").trim();
  const out = join(根, "preview");
  const preview = 跑构建(["--rc", "1", "--out", out, "--codex", pyz], { 项目 });
  assert.equal(preview.状态, 0, preview.输出);
  const 仓 = { 根, head, rc: 1, 预览摘要: sha256(readFileSync(join(out, "manifest.json"))) };
  g("tag", "-a", "v0.7.0-rc.1", "-m", "fixture");
  const next = 候选参(仓);
  const result = 跑构建([...next.args, "--codex", pyz], { 项目 });
  assert.equal(result.状态, 0, result.输出);
  assert.deepEqual(读清单(next.out).inputs, 读清单(out).inputs);
  g("update-index", "--assume-unchanged", "client/waybill_runtime.py");
  writeFileSync(join(项目, "client/waybill_runtime.py"), "# changed");
  const bad = 跑构建([...候选参(仓).args, "--codex", pyz], { 项目 });
  assert.notEqual(bad.状态, 0);
  assert.match(bad.输出, /实际输入与指定提交的原始 blob 不一致/);
});

test("B1 临时仓库：preview → 注释标签 → candidate 成功；格式 3 全字段、标签对象、与预览两包逐字节一致；重复构建一致；分离 HEAD 亦可", () => {
  const 仓 = 复制仓(模板仓(1), "b1");
  const 引用前 = 仓.g("for-each-ref");
  const { args, out } = 候选参(仓);
  const r = 跑构建(args, { 项目: 仓.项目 });
  assert.equal(r.状态, 0, r.输出);
  assert.equal(仓.g("for-each-ref"), 引用前, "候选构建不得创建/移动/删除任何引用");
  assert.equal(仓.g("rev-parse", "HEAD").trim(), 仓.head, "候选构建不得改变 HEAD");
  assert.equal(仓.g("status", "--porcelain").trim(), "", "候选构建不得改动工作区");
  assert.deepEqual(readdirSync(out).sort(), ["dsh-waybill-0.7.0-rc.1.tgz", "dsh-waybill-0.7.0.tgz", "manifest.json"]);
  const m = 读清单(out);
  const 预览m = 读清单(仓.模板.预览目录);
  assert.equal(m.manifestFormat, 3);
  assert.equal(m.mode, "candidate");
  assert.equal(m.eligibleForTrial, true);
  assert.equal(m.baseVersion, "0.7.0");
  assert.equal(m.rc, 1);
  assert.deepEqual(m.git, { head: 仓.head, dirty: false });
  assert.match(m.node, /^v\d+\./);
  assert.match(m.npm, /^\d+\.\d+\.\d+/);
  assert.equal(m.client.path, "client/it_master.py");
  assert.equal(m.client.sha256, sha256(readFileSync(join(仓.项目, "client", "it_master.py"))));
  for (const k of ["git", "node", "npm", "baseVersion", "rc", "client", "inputs", "packages", "differences"]) {
    assert.deepEqual(m[k], 预览m[k], "候选与同一输入的预览清单字段应一致：" + k);
  }
  const 标签对象 = 仓.g("rev-parse", "refs/tags/v0.7.0-rc.1").trim();
  assert.deepEqual(m.candidate, {
    tag: "v0.7.0-rc.1",
    tagObject: 标签对象,
    previewSha256: 仓.预览摘要,
    trialFile: "dsh-waybill-0.7.0-rc.1.tgz",
  });
  assert.equal(m.candidate.trialFile, m.packages.find((q) => q.role === "trial").file, "trialFile 只能指向 trial 包");
  assert.equal(m.packages[0].role, "trial");
  assert.equal(m.packages[0].statsRole, "collector");
  assert.equal(m.packages[1].statsRole, "noop");
  for (const q of m.packages) {
    assert.ok(readFileSync(join(out, q.file)).equals(readFileSync(join(仓.模板.预览目录, q.file))), "候选与预览的包应逐字节一致：" + q.file);
    assert.equal(q.sha256, sha256(readFileSync(join(out, q.file))));
  }
  const 原文 = readFileSync(join(out, "manifest.json"), "utf8");
  assert.equal(原文, JSON.stringify(m, null, 2) + "\n");
  assert.ok(!原文.includes(仓.项目) && !原文.includes(仓.根), "清单不得含绝对路径");
  assert.ok(!原文.includes("t@example.com"), "清单不得含用户名/邮箱");
  assert.ok(!/[A-Za-z]:\\\\/.test(原文), "清单不得含盘符路径");

  const 二 = 候选参(仓, { out: join(仓.根, "c2") });
  const r2 = 跑构建(二.args, { 项目: 仓.项目 });
  assert.equal(r2.状态, 0, r2.输出);
  assert.equal(readFileSync(join(二.out, "manifest.json"), "utf8"), 原文, "重复候选构建清单应逐字节一致");
  for (const q of m.packages) {
    assert.ok(readFileSync(join(二.out, q.file)).equals(readFileSync(join(out, q.file))), "重复候选构建包应逐字节一致：" + q.file);
  }

  const 仓2 = 复制仓(模板仓(1), "b1d");
  仓2.g("checkout", "--detach", "HEAD");
  const 三 = 候选参(仓2);
  const r3 = 跑构建(三.args, { 项目: 仓2.项目 });
  assert.equal(r3.状态, 0, r3.输出);
  const m3 = 读清单(三.out);
  assert.equal(m3.git.head, 仓.head);
  assert.equal(m3.candidate.tagObject, 标签对象);

  const 仓3 = 复制仓(模板仓(1), "b1u");
  const 四 = 候选参(仓3, { commit: 仓.head.toUpperCase(), 摘要: 仓.预览摘要.toUpperCase() });
  const r4 = 跑构建(四.args, { 项目: 仓3.项目 });
  assert.equal(r4.状态, 0, r4.输出);
  const m4 = 读清单(四.out);
  assert.equal(m4.git.head, 仓.head);
  assert.equal(m4.candidate.previewSha256, 仓.预览摘要);
});

// ── C. 参数与 Git 负例 ───────────────────────────────────────

test("C1 参数负例：未知模式 / 缺值 / 重复 / 缺必填 / 错长度 / 非法十六进制 → 非零退出且不创建输出目录", () => {
  const 仓 = 模板仓(1);
  const 项目 = 仓.项目;
  const 坏们 = [
    ["未知模式", ["--mode", "weird", "--rc", "1", "--out", "__OUT__"], /未知构建模式/],
    ["模式大小写", ["--mode", "CANDIDATE", "--rc", "1", "--out", "__OUT__"], /未知构建模式/],
    ["mode 缺值", ["--mode", "--rc", "1", "--out", "__OUT__"], /参数缺少取值/],
    ["candidate 缺 commit", ["--mode", "candidate", "--preview-sha256", 仓.预览摘要, "--rc", "1", "--out", "__OUT__"], /缺少必填参数 --commit/],
    ["candidate 缺摘要", ["--mode", "candidate", "--commit", 仓.head, "--rc", "1", "--out", "__OUT__"], /缺少必填参数 --preview-sha256/],
    ["commit 短", ["--mode", "candidate", "--commit", 仓.head.slice(0, 12), "--preview-sha256", 仓.预览摘要, "--rc", "1", "--out", "__OUT__"], /40 位/],
    ["commit 39 位", ["--mode", "candidate", "--commit", 仓.head.slice(0, 39), "--preview-sha256", 仓.预览摘要, "--rc", "1", "--out", "__OUT__"], /40 位/],
    ["commit 41 位", ["--mode", "candidate", "--commit", 仓.head + "a", "--preview-sha256", 仓.预览摘要, "--rc", "1", "--out", "__OUT__"], /40 位/],
    ["commit 非十六进制", ["--mode", "candidate", "--commit", "z".repeat(40), "--preview-sha256", 仓.预览摘要, "--rc", "1", "--out", "__OUT__"], /40 位/],
    ["摘要短", ["--mode", "candidate", "--commit", 仓.head, "--preview-sha256", 仓.预览摘要.slice(0, 63), "--rc", "1", "--out", "__OUT__"], /64 位/],
    ["摘要长", ["--mode", "candidate", "--commit", 仓.head, "--preview-sha256", 仓.预览摘要 + "0", "--rc", "1", "--out", "__OUT__"], /64 位/],
    ["摘要非十六进制", ["--mode", "candidate", "--commit", 仓.head, "--preview-sha256", "g".repeat(64), "--rc", "1", "--out", "__OUT__"], /64 位/],
    ["重复 mode", ["--mode", "candidate", "--mode", "candidate", "--commit", 仓.head, "--preview-sha256", 仓.预览摘要, "--rc", "1", "--out", "__OUT__"], /参数重复/],
    ["重复 commit", ["--mode", "candidate", "--commit", 仓.head, "--commit", 仓.head, "--preview-sha256", 仓.预览摘要, "--rc", "1", "--out", "__OUT__"], /参数重复/],
    ["重复摘要", ["--mode", "candidate", "--commit", 仓.head, "--preview-sha256", 仓.预览摘要, "--preview-sha256", 仓.预览摘要, "--rc", "1", "--out", "__OUT__"], /参数重复/],
    ["缺 rc", ["--mode", "candidate", "--commit", 仓.head, "--preview-sha256", 仓.预览摘要, "--out", "__OUT__"], /缺少必填参数 --rc/],
    ["缺 out", ["--mode", "candidate", "--commit", 仓.head, "--preview-sha256", 仓.预览摘要, "--rc", "1"], /缺少必填参数 --out/],
    ["未知参数", ["--mode", "candidate", "--commit", 仓.head, "--preview-sha256", 仓.预览摘要, "--rc", "1", "--out", "__OUT__", "--extra", "x"], /未知参数/],
    ["rc 前导零", ["--mode", "candidate", "--commit", 仓.head, "--preview-sha256", 仓.预览摘要, "--rc", "01", "--out", "__OUT__"], /RC 序号/],
  ];
  for (const [名, 参数们, 期望] of 坏们) {
    const out = join(建临时("wb-cand-arg-"), "out");
    const 实参 = 参数们.map((x) => (x === "__OUT__" ? out : x));
    const r = 跑构建(实参, { 项目 });
    assert.notEqual(r.状态, 0, 名 + " 应被拒绝");
    assert.match(r.输出, 期望, 名 + "：" + r.输出.slice(0, 200));
    assert.equal(existsSync(out), false, 名 + " 不得创建输出目录");
  }
});

test("C2 Git 来源负例：HEAD 不符 / 脏（未暂存、已暂存、未跟踪）/ 环境重定向 / 标签缺失、轻量、错指、嵌套、同名分支、内部名称 / 隐藏修改", () => {
  {
    const 仓 = 复制仓(模板仓(1), "c2-head");
    仓.g("commit", "--allow-empty", "-qm", "second");
    const 新头 = 仓.g("rev-parse", "HEAD").trim();
    const { args, out } = 候选参(仓, { commit: 仓.head });
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /HEAD 与 --commit 不一致/);
    assert.equal(existsSync(out), false);
    assert.notEqual(新头, 仓.head);
  }
  for (const [名, 弄脏] of [
    ["未暂存修改", (仓) => writeFileSync(join(仓.项目, "README.md"), readFileSync(join(仓.项目, "README.md"), "utf8") + "\nx\n")],
    ["已暂存修改", (仓) => { writeFileSync(join(仓.项目, "LICENSE"), readFileSync(join(仓.项目, "LICENSE"), "utf8") + "\nx\n"); 仓.g("add", "LICENSE"); }],
    ["未跟踪文件", (仓) => writeFileSync(join(仓.项目, "untracked.tmp"), "x\n")],
  ]) {
    const 仓 = 复制仓(模板仓(1), "c2-dirty");
    弄脏(仓);
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0, 名);
    assert.match(r.输出, /全部干净/, 名 + "：" + r.输出.slice(0, 200));
    assert.equal(existsSync(out), false);
  }
  for (const 名 of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
    const 仓 = 复制仓(模板仓(1), "c2-env");
    const { args, out } = 候选参(仓);
    const 值 = 名 === "GIT_DIR" ? join(仓.项目, ".git") : (名 === "GIT_WORK_TREE" ? 仓.项目 : join(仓.项目, ".git", "index"));
    const r = 跑构建(args, { 项目: 仓.项目, env: { [名]: 值 } });
    assert.notEqual(r.状态, 0, 名 + " 重定向应被拒绝");
    assert.match(r.输出, /受重定向的 Git 环境变量/, 名 + "：" + r.输出.slice(0, 200));
    assert.equal(existsSync(out), false);
  }
  {
    const 仓 = 复制仓(模板仓(1), "c2-notag");
    仓.g("tag", "-d", "v0.7.0-rc.1");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /候选标签缺失/);
    assert.equal(existsSync(out), false);
  }
  {
    const 仓 = 复制仓(模板仓(1), "c2-branch");
    仓.g("tag", "-d", "v0.7.0-rc.1");
    仓.g("branch", "v0.7.0-rc.1");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /候选标签缺失/);
    assert.match(r.输出, /同名分支/, "应提示同名分支不能替代标签");
    assert.equal(existsSync(out), false);
  }
  {
    const 仓 = 复制仓(模板仓(1), "c2-light");
    仓.g("tag", "-d", "v0.7.0-rc.1");
    仓.g("tag", "v0.7.0-rc.1", "HEAD");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /轻量标签/);
    assert.equal(existsSync(out), false);
  }
  {
    const 仓 = 复制仓(模板仓(1), "c2-wrong");
    仓.g("commit", "--allow-empty", "-qm", "second");
    const 头2 = 仓.g("rev-parse", "HEAD").trim();
    const { args, out } = 候选参(仓, { commit: 头2 });
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /标签指向的提交与 --commit 不一致/);
    assert.equal(existsSync(out), false);
  }
  {
    const 仓 = 复制仓(模板仓(1), "c2-nest");
    仓.g("tag", "-d", "v0.7.0-rc.1");
    仓.g("tag", "-a", "inner", "-m", "inner");
    仓.g("tag", "-a", "v0.7.0-rc.1", "inner", "-m", "nested");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /嵌套标签/);
    assert.equal(existsSync(out), false);
  }
  {
    const 仓 = 复制仓(模板仓(1), "c2-name");
    仓.g("tag", "-d", "v0.7.0-rc.1");
    仓.g("tag", "-a", "v0.7.0-rc.9", "-m", "x");
    const oid = 仓.g("rev-parse", "refs/tags/v0.7.0-rc.9").trim();
    仓.g("tag", "-d", "v0.7.0-rc.9");
    仓.g("update-ref", "refs/tags/v0.7.0-rc.1", oid);
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /标签内部名称与预期不一致/);
    assert.equal(existsSync(out), false);
  }
  for (const 相对 of ["README.md", "client/it_master.py"]) {
    const 仓 = 复制仓(模板仓(1), "c2-hidden");
    writeFileSync(join(仓.项目, ...相对.split("/")), readFileSync(join(仓.项目, ...相对.split("/")), "utf8") + "\n/* hidden local change */\n");
    仓.g("update-index", "--assume-unchanged", 相对);
    assert.equal(仓.g("status", "--porcelain").trim(), "", "assume-unchanged 后 git status 应看似干净");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0, 相对 + " 的隐藏修改必须被拒绝");
    assert.match(r.输出, /原始 blob 不一致/, 相对 + "：" + r.输出.slice(0, 200));
    assert.equal(existsSync(out), false);
  }
});

// ── D. 摘要绑定 ──────────────────────────────────────────────

test("D1 错误预览摘要 / 不同 RC / 不同提交 / 客户端改变 / 工具版本或打包结果改变 → 一律拒绝且无有效产物", () => {
  {
    const 仓 = 复制仓(模板仓(1), "d1-sha");
    const 改 = 仓.预览摘要.slice(0, 63) + (仓.预览摘要.endsWith("0") ? "1" : "0");
    const { args, out } = 候选参(仓, { 摘要: 改 });
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /预览摘要不匹配/);
    assert.ok(!existsSync(out) || readdirSync(out).length === 0, "失败后不得留下产物");
  }
  {
    const 仓 = 复制仓(模板仓(1), "d1-rc");
    const { args, out } = 候选参(仓, { rc: 2 });
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /候选标签缺失.*v0\.7\.0-rc\.2/);
    assert.equal(existsSync(out), false);
  }
  {
    const 仓 = 复制仓(模板仓(1), "d1-rc2");
    仓.g("tag", "-a", "v0.7.0-rc.2", "-m", "rc2");
    const { args, out } = 候选参(仓, { rc: 2 });
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /预览摘要不匹配/);
    assert.ok(!existsSync(out) || readdirSync(out).length === 0);
  }
  {
    const 仓 = 复制仓(模板仓(1), "d1-commit");
    writeFileSync(join(仓.项目, "notes.md"), "unrelated\n");
    仓.g("add", "notes.md");
    仓.g("commit", "-qm", "second");
    const 新头 = 仓.g("rev-parse", "HEAD").trim();
    仓.g("tag", "-d", "v0.7.0-rc.1");
    仓.g("tag", "-a", "v0.7.0-rc.1", "-m", "moved");
    const { args, out } = 候选参(仓, { commit: 新头, 摘要: 仓.预览摘要 });
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /预览摘要不匹配/);
    assert.ok(!existsSync(out) || readdirSync(out).length === 0);
  }
  {
    const 仓 = 复制仓(模板仓(1), "d1-client");
    writeFileSync(join(仓.项目, "client", "it_master.py"), readFileSync(join(仓.项目, "client", "it_master.py"), "utf8") + "\n# client changed\n");
    仓.g("add", "client/it_master.py");
    仓.g("commit", "-qm", "client change");
    const 新头 = 仓.g("rev-parse", "HEAD").trim();
    仓.g("tag", "-d", "v0.7.0-rc.1");
    仓.g("tag", "-a", "v0.7.0-rc.1", "-m", "moved");
    const { args, out } = 候选参(仓, { commit: 新头, 摘要: 仓.预览摘要 });
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /预览摘要不匹配/);
    assert.ok(!existsSync(out) || readdirSync(out).length === 0);
  }
  {
    const 仓 = 复制仓(模板仓(1), "d1-npmver");
    const 假 = 造坏npm(仓.根, "altver-npm.mjs", [], []);
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, env: { WAYBILL_BUILD_NPM_CLI: 假, WB_REAL_NPM: 真npm, WB_NPM_VER: "11.9.9-alt\n" } });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /预览摘要不匹配/);
    assert.ok(!existsSync(out) || readdirSync(out).length === 0);
  }
  {
    const 仓 = 复制仓(模板仓(1), "d1-regzip");
    const 假 = 造坏npm(仓.根, "regzip-npm.mjs", [], [
      'import { readFileSync, readdirSync, writeFileSync } from "node:fs";',
      'import { gunzipSync, gzipSync } from "node:zlib";',
      'import { join } from "node:path";',
      'if (r.status === 0) {',
      '  const dest = a[a.indexOf("--pack-destination") + 1];',
      '  for (const 名 of readdirSync(dest)) {',
      '    const b = gunzipSync(readFileSync(join(dest, 名)));',
      '    writeFileSync(join(dest, 名), gzipSync(b, { level: 1 }));',
      '  }',
      '}',
    ]);
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, env: { WAYBILL_BUILD_NPM_CLI: 假, WB_REAL_NPM: 真npm } });
    assert.notEqual(r.状态, 0, "不同 tgz 字节必须导致摘要不匹配");
    assert.match(r.输出, /预览摘要不匹配/);
    assert.ok(!existsSync(out) || readdirSync(out).length === 0);
  }
});

// ── E. 构建期间变化 ──────────────────────────────────────────

test("E1 构建期间 HEAD / 标签 / 输入发生变化 → 提交清单前来源复核失败、回滚本产物，不生成清单", () => {
  {
    const 仓 = 复制仓(模板仓(1), "e1-head");
    const 标记 = join(仓.根, "marker.txt");
    const 假 = 造坏npm(仓.根, "commit-npm.mjs", [], [
      'import { execFileSync } from "node:child_process";',
      'import { existsSync, writeFileSync } from "node:fs";',
      'if (r.status === 0 && !existsSync(process.env.WB_MARK)) {',
      '  execFileSync("git", ["-C", process.env.WB_PROJECT, "commit", "--allow-empty", "-qm", "sneaky"], { encoding: "utf8" });',
      '  writeFileSync(process.env.WB_MARK, "hit");',
      '}',
    ]);
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, env: { WAYBILL_BUILD_NPM_CLI: 假, WB_REAL_NPM: 真npm, WB_PROJECT: 仓.项目, WB_MARK: 标记 } });
    assert.notEqual(r.状态, 0);
    断言注入命中(标记, r, 仓);
    assert.match(r.输出, /HEAD 与 --commit 不一致|构建期间/);
    assert.equal(existsSync(join(out, "manifest.json")), false);
  }
  {
    const 仓 = 复制仓(模板仓(1), "e1-tagdel");
    const 标记 = join(仓.根, "marker.txt");
    const 假 = 造坏npm(仓.根, "deltag-npm.mjs", [], [
      'import { execFileSync } from "node:child_process";',
      'import { existsSync, writeFileSync } from "node:fs";',
      'if (r.status === 0 && !existsSync(process.env.WB_MARK)) {',
      '  execFileSync("git", ["-C", process.env.WB_PROJECT, "tag", "-d", "v0.7.0-rc.1"], { encoding: "utf8" });',
      '  writeFileSync(process.env.WB_MARK, "hit");',
      '}',
    ]);
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, env: { WAYBILL_BUILD_NPM_CLI: 假, WB_REAL_NPM: 真npm, WB_PROJECT: 仓.项目, WB_MARK: 标记 } });
    assert.notEqual(r.状态, 0);
    断言注入命中(标记, r, 仓);
    assert.match(r.输出, /候选标签缺失/);
    assert.equal(existsSync(join(out, "manifest.json")), false);
  }
  {
    const 仓 = 复制仓(模板仓(1), "e1-tagswap");
    const 标记 = join(仓.根, "marker.txt");
    const 假 = 造坏npm(仓.根, "swaptag-npm.mjs", [], [
      'import { execFileSync } from "node:child_process";',
      'import { existsSync, writeFileSync } from "node:fs";',
      'if (r.status === 0 && !existsSync(process.env.WB_MARK)) {',
      '  execFileSync("git", ["-C", process.env.WB_PROJECT, "tag", "-d", "v0.7.0-rc.1"], { encoding: "utf8" });',
      '  execFileSync("git", ["-C", process.env.WB_PROJECT, "tag", "-a", "v0.7.0-rc.1", "-m", "replaced"], { encoding: "utf8" });',
      '  writeFileSync(process.env.WB_MARK, "hit");',
      '}',
    ]);
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, env: { WAYBILL_BUILD_NPM_CLI: 假, WB_REAL_NPM: 真npm, WB_PROJECT: 仓.项目, WB_MARK: 标记 } });
    assert.notEqual(r.状态, 0);
    断言注入命中(标记, r, 仓);
    assert.match(r.输出, /标签对象发生变化|构建期间/);
    assert.equal(existsSync(join(out, "manifest.json")), false);
  }
  {
    const 仓 = 复制仓(模板仓(1), "e1-input");
    const 标记 = join(仓.根, "marker.txt");
    const 假 = 造坏npm(仓.根, "mutate-npm.mjs", [], [
      'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'if (r.status === 0 && !existsSync(process.env.WB_MARK)) {',
      '  appendFileSync(join(process.env.WB_PROJECT, "README.md"), "\\nchanged during candidate\\n");',
      '  writeFileSync(process.env.WB_MARK, "hit");',
      '}',
    ]);
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, env: { WAYBILL_BUILD_NPM_CLI: 假, WB_REAL_NPM: 真npm, WB_PROJECT: 仓.项目, WB_MARK: 标记 } });
    assert.notEqual(r.状态, 0);
    断言注入命中(标记, r, 仓);
    assert.match(r.输出, /构建期间|原始 blob 不一致/);
    assert.equal(existsSync(join(out, "manifest.json")), false);
  }
});

test("E2 输出包 / 清单被其他程序替换 → 失败并保护现场；构建失败不误删外来文件、不覆盖已有输出", () => {
  {
    const 仓 = 复制仓(模板仓(1), "e2-tgz");
    const 预载 = 建预载(仓.根, "hook-tgz.mjs", [
      'fs.writeFileSync = function (p, ...a) {',
      '  const r = 原写.call(this, p, ...a);',
      '  if (String(p).endsWith("dsh-waybill-0.7.0-rc.1.tgz") && !globalThis.__h) {',
      '    globalThis.__h = true;',
      '    原写(join(dirname(String(p)), "foreign.txt"), "FOREIGN KEEP\\n", { flag: "wx" });',
      '    原写(String(p), "FOREIGN OVERWRITE\\n");',
      '  }',
      '  return r;',
      '};',
    ]);
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, 预载 });
    assert.notEqual(r.状态, 0);
    assert.equal(existsSync(join(out, "manifest.json")), false, "不得生成成功清单");
    assert.equal(readFileSync(join(out, "dsh-waybill-0.7.0-rc.1.tgz"), "utf8"), "FOREIGN OVERWRITE\n", "外部替换内容必须保留");
    assert.equal(readFileSync(join(out, "foreign.txt"), "utf8"), "FOREIGN KEEP\n", "外来文件不得被删");
  }
  {
    const 仓 = 复制仓(模板仓(1), "e2-manifest");
    const 预载 = 建预载(仓.根, "hook-manifest.mjs", [
      'fs.linkSync = function (from, to, ...a) {',
      '  const r = 原链.call(this, from, to, ...a);',
      '  if (String(to).endsWith("manifest.json")) {',
      '    try { 原删(to); } catch {}',
      '    原写(to, "FOREIGN-MANIFEST\\n");',
      '  }',
      '  return r;',
      '};',
    ]);
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, 预载 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /身份异常|归属无法确认/);
    assert.equal(readFileSync(join(out, "manifest.json"), "utf8"), "FOREIGN-MANIFEST\n", "外部清单原样保留");
    assert.equal(existsSync(join(out, "dsh-waybill-0.7.0-rc.1.tgz")), true);
    assert.equal(existsSync(join(out, "dsh-waybill-0.7.0.tgz")), true);
  }
  {
    const 仓 = 复制仓(模板仓(1), "e2-existing");
    const out = join(仓.根, "existing");
    mkdirSync(out);
    writeFileSync(join(out, "keep.txt"), "old\n");
    const r = 跑构建(候选参(仓, { out }).args, { 项目: 仓.项目 });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /已存在|拒绝覆盖/);
    assert.deepEqual(readdirSync(out).sort(), ["keep.txt"]);
    assert.equal(readFileSync(join(out, "keep.txt"), "utf8"), "old\n");
  }
});

test("E3 输出提交前后来源变化（临时清单写好之后 / manifest 提交之后）→ 阶段 B/C 复核失败并安全回滚，不留下有效清单", () => {
  // 阶段 B：临时清单写好后（正式提交前）标签被删除 → 提交前来源复核失败 → 回滚包与临时清单
  {
    const 仓 = 复制仓(模板仓(1), "e3-b");
    const 预载 = 建预载(仓.根, "hook-stageb.mjs", [
      'import { execFileSync } from "node:child_process";',
      'fs.writeFileSync = function (p, ...a) {',
      '  const r = 原写.call(this, p, ...a);',
      '  if (String(p).includes(".manifest-") && String(p).endsWith(".tmp") && !globalThis.__h) {',
      '    globalThis.__h = true;',
      '    execFileSync("git", ["-C", process.env.WB_PROJECT, "tag", "-d", "v0.7.0-rc.1"], { encoding: "utf8" });',
      '    原写(process.env.WB_MARK, "hit");',
      '  }',
      '  return r;',
      '};',
    ]);
    const 标记 = join(仓.根, "marker.txt");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, 预载, env: { WB_PROJECT: 仓.项目, WB_MARK: 标记 } });
    assert.notEqual(r.状态, 0);
    断言注入命中(标记, r, 仓);
    assert.match(r.输出, /候选标签缺失/);
    assert.equal(existsSync(join(out, "manifest.json")), false, "不得留下清单");
    assert.ok(!existsSync(out) || readdirSync(out).length === 0, "本次构建的包与临时清单应已回滚");
  }
  // 阶段 C：manifest.json 提交后标签被替换 → 最终来源复核失败 → 撤销自己的清单并回滚
  {
    const 仓 = 复制仓(模板仓(1), "e3-c");
    const 预载 = 建预载(仓.根, "hook-stagec.mjs", [
      'import { execFileSync } from "node:child_process";',
      'fs.linkSync = function (from, to, ...a) {',
      '  const r = 原链.call(this, from, to, ...a);',
      '  if (String(to).endsWith("manifest.json") && !globalThis.__h) {',
      '    globalThis.__h = true;',
      '    execFileSync("git", ["-C", process.env.WB_PROJECT, "tag", "-d", "v0.7.0-rc.1"], { encoding: "utf8" });',
      '    execFileSync("git", ["-C", process.env.WB_PROJECT, "tag", "-a", "v0.7.0-rc.1", "-m", "replaced-late"], { encoding: "utf8" });',
      '    原写(process.env.WB_MARK, "hit");',
      '  }',
      '  return r;',
      '};',
    ]);
    const 标记 = join(仓.根, "marker.txt");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, 预载, env: { WB_PROJECT: 仓.项目, WB_MARK: 标记 } });
    assert.notEqual(r.状态, 0);
    断言注入命中(标记, r, 仓);
    assert.match(r.输出, /标签对象发生变化|构建期间/);
    assert.equal(existsSync(join(out, "manifest.json")), false, "提交后复核失败必须撤销自己的清单");
    assert.ok(!existsSync(out) || readdirSync(out).length === 0, "自己的包也应回滚干净");
  }
});

// ── 二轮整改回归 ─────────────────────────────────────────────

test("C3 精确标签引用校验：仅在 refs/tags/refs/tags/<名> 伪造引用时（rev-parse 可展开）必须拒绝；packed refs 正常标签仍可构建", () => {
  {
    const 仓 = 复制仓(模板仓(1), "c3-forge");
    const 合法OID = 仓.g("rev-parse", "refs/tags/v0.7.0-rc.1").trim();
    仓.g("update-ref", "refs/tags/refs/tags/v0.7.0-rc.1", 合法OID);
    仓.g("update-ref", "-d", "refs/tags/v0.7.0-rc.1");
    const 存 = spawnSync("git", ["-C", 仓.项目, "--no-optional-locks", "show-ref", "--verify", "--quiet", "refs/tags/v0.7.0-rc.1"], { env: 测试环境(), encoding: "utf8" });
    assert.notEqual(存.status, 0, "伪造后正确完整引用应不存在（show-ref --verify 精确校验）");
    const 展 = spawnSync("git", ["-C", 仓.项目, "--no-optional-locks", "rev-parse", "--verify", "--quiet", "refs/tags/v0.7.0-rc.1"], { env: 测试环境(), encoding: "utf8" });
    assert.equal(展.status, 0, "复现前提：rev-parse 会经自动引用展开找到伪造引用");
    for (const 打包 of [false, true]) {
      if (打包) 仓.g("pack-refs", "--all");
      const { args, out } = 候选参(仓);
      const r = 跑构建(args, { 项目: 仓.项目 });
      assert.notEqual(r.状态, 0, "伪造嵌套引用不得让候选成功（packed=" + 打包 + "）");
      assert.match(r.输出, /候选标签缺失/);
      assert.equal(existsSync(out), false, "不得创建输出目录或有效候选清单");
      assert.ok(!r.输出.includes("双版本离线构建完成"));
    }
  }
  {
    const 仓 = 复制仓(模板仓(1), "c3-packed");
    仓.g("pack-refs", "--all");
    assert.equal(仓.g("show-ref", "--verify", "--hash", "refs/tags/v0.7.0-rc.1").trim().length >= 40 ? "ok" : "bad", "ok");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.equal(r.状态, 0, "packed refs 下的合法注释标签不应被误拒：" + r.输出);
    const m = 读清单(out);
    assert.equal(m.manifestFormat, 3);
    assert.equal(m.mode, "candidate");
    assert.equal(m.eligibleForTrial, true);
    assert.equal(m.candidate.tagObject, 仓.g("rev-parse", "refs/tags/v0.7.0-rc.1").trim());
  }
});

test("E4 候选阶段 C（最终 Git 来源复核）期间交付物被替换或原地改写 → 非零退出、不报告成功、外来对象保留、回滚正确", () => {
  const 造阶段C预载 = (仓, 场, 标记) => 建预载(仓.根, "hook-stagec-" + 场 + ".mjs", [
    'import cp from "node:child_process";',
    'let __已提交 = false; let __顶层次 = 0;',
    'const 原链2 = fs.linkSync;',
    'fs.linkSync = function (from, to, ...a) {',
    '  const r = 原链2.call(this, from, to, ...a);',
    '  if (String(to).endsWith("manifest.json")) __已提交 = true;',
    '  return r;',
    '};',
    'const 原spawn = cp.spawnSync;',
    'cp.spawnSync = function (cmd, args, opts) {',
    '  if (__已提交 && cmd === "git" && Array.isArray(args) && args.includes("--show-toplevel")) {',
    '    __顶层次 += 1;',
    '    if (!globalThis.__注入) {',
    '      globalThis.__注入 = true;',
    '      原写(process.env.WB_MARK, "hit:" + __顶层次);',
    '      const out = process.env.WB_OUT;',
    '      const 场 = process.env.WB_SCEN;',
    '      if (场 === "A") { fs.renameSync(join(out, "dsh-waybill-0.7.0-rc.1.tgz"), join(out, "moved-away.tgz")); 原写(join(out, "dsh-waybill-0.7.0-rc.1.tgz"), "OTHER", { flag: "wx" }); }',
    '      if (场 === "B") { fs.renameSync(join(out, "dsh-waybill-0.7.0.tgz"), join(out, "moved-away.tgz")); 原写(join(out, "dsh-waybill-0.7.0.tgz"), "OTHER", { flag: "wx" }); }',
    '      if (场 === "C") { fs.renameSync(join(out, "manifest.json"), join(out, "moved-away-manifest")); 原写(join(out, "manifest.json"), "OTHER", { flag: "wx" }); }',
    '      if (场 === "D") { 原写(join(out, "dsh-waybill-0.7.0-rc.1.tgz"), "OTHER-INPLACE\\n"); }',
    '    }',
    '  }',
    '  return 原spawn.call(this, cmd, args, opts);',
    '};',
  ]);
  // A：试用 tgz 被改名搬走 + 同名 wx 写 OTHER
  {
    const 仓 = 复制仓(模板仓(1), "e4-a");
    const 标记 = join(仓.根, "marker.txt");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, 预载: 造阶段C预载(仓, "A", 标记), env: { WB_SCEN: "A", WB_OUT: out, WB_MARK: 标记 } });
    assert.equal(断言注入命中(标记, r, 仓), "hit:1", "注入应发生在提交后第 1 次 Git 工作树根查询（即候选阶段 C 的最终来源复核）");
    assert.notEqual(r.状态, 0);
    assert.ok(!r.输出.includes("双版本离线构建完成"), "失败时不得打印成功结论");
    assert.match(r.输出, /最终输出文件已被替换|内容被改动/);
    assert.equal(existsSync(join(out, "manifest.json")), false, "自己的清单必须被安全撤销");
    assert.equal(readFileSync(join(out, "dsh-waybill-0.7.0-rc.1.tgz"), "utf8"), "OTHER", "外来对象必须原样保留");
    assert.ok(readFileSync(join(out, "moved-away.tgz")).length > 10000, "被搬走的原包保留");
  }
  // B：正式 tgz 被替换
  {
    const 仓 = 复制仓(模板仓(1), "e4-b");
    const 标记 = join(仓.根, "marker.txt");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, 预载: 造阶段C预载(仓, "B", 标记), env: { WB_SCEN: "B", WB_OUT: out, WB_MARK: 标记 } });
    assert.equal(断言注入命中(标记, r, 仓), "hit:1");
    assert.notEqual(r.状态, 0);
    assert.ok(!r.输出.includes("双版本离线构建完成"));
    assert.match(r.输出, /最终输出文件已被替换|内容被改动/);
    assert.equal(existsSync(join(out, "manifest.json")), false);
    assert.equal(readFileSync(join(out, "dsh-waybill-0.7.0.tgz"), "utf8"), "OTHER");
    assert.ok(readFileSync(join(out, "moved-away.tgz")).length > 10000);
  }
  // C：manifest.json 被替换 → 归属无法确认 → 保留外来清单与全部现场
  {
    const 仓 = 复制仓(模板仓(1), "e4-c");
    const 标记 = join(仓.根, "marker.txt");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, 预载: 造阶段C预载(仓, "C", 标记), env: { WB_SCEN: "C", WB_OUT: out, WB_MARK: 标记 } });
    assert.equal(断言注入命中(标记, r, 仓), "hit:1");
    assert.notEqual(r.状态, 0);
    assert.ok(!r.输出.includes("双版本离线构建完成"));
    assert.match(r.输出, /身份异常|已被替换|无法安全撤销|保留/);
    assert.equal(readFileSync(join(out, "manifest.json"), "utf8"), "OTHER", "外来清单原样保留");
    assert.equal(existsSync(join(out, "dsh-waybill-0.7.0-rc.1.tgz")), true, "不能盲删两个包");
    assert.equal(existsSync(join(out, "dsh-waybill-0.7.0.tgz")), true);
    assert.equal(existsSync(join(out, "moved-away-manifest")), true);
  }
  // D：试用 tgz 被原地改写（保留文件身份）
  {
    const 仓 = 复制仓(模板仓(1), "e4-d");
    const 标记 = join(仓.根, "marker.txt");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目, 预载: 造阶段C预载(仓, "D", 标记), env: { WB_SCEN: "D", WB_OUT: out, WB_MARK: 标记 } });
    assert.equal(断言注入命中(标记, r, 仓), "hit:1");
    assert.notEqual(r.状态, 0);
    assert.ok(!r.输出.includes("双版本离线构建完成"));
    assert.match(r.输出, /内容被改动/);
    assert.equal(existsSync(join(out, "manifest.json")), false, "清单可安全撤销时必须撤销");
    assert.equal(readFileSync(join(out, "dsh-waybill-0.7.0-rc.1.tgz"), "utf8"), "OTHER-INPLACE\n", "原地改写内容不得被当作成果也不得被删");
  }
  // E：无干扰对照
  {
    const 仓 = 复制仓(模板仓(1), "e4-e");
    const { args, out } = 候选参(仓);
    const r = 跑构建(args, { 项目: 仓.项目 });
    assert.equal(r.状态, 0, r.输出);
    assert.ok(r.输出.includes("双版本离线构建完成"));
    const m = 读清单(out);
    assert.equal(m.manifestFormat, 3);
    assert.equal(m.mode, "candidate");
    assert.equal(typeof m.candidate.tagObject, "string");
    assert.ok(readFileSync(join(out, "dsh-waybill-0.7.0-rc.1.tgz")).equals(readFileSync(join(仓.模板.预览目录, "dsh-waybill-0.7.0-rc.1.tgz"))));
  }
});

test("G1 宿主继承 GIT_CONFIG_COUNT 时：隔离后的候选专项照常运行；生产构建直接收到不允许的 Git 配置环境变量仍拒绝", () => {
  const 宿主变量 = {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "true",
    GIT_CONFIG_KEY_1: "core.quotepath", GIT_CONFIG_VALUE_1: "false",
  };
  for (const [k, v] of Object.entries(宿主变量)) process.env[k] = v;
  try {
    const 仓 = 复制仓(模板仓(1), "g1");
    // 1) 生产保护：不做清洗、直接把不允许的 Git 配置环境变量叠加给 candidate → 必须拒绝
    const 坏 = 候选参(仓, { out: join(仓.根, "raw-bad") });
    const r0 = 跑构建(坏.args, { 项目: 仓.项目, env: 宿主变量 });
    assert.notEqual(r0.状态, 0, "生产 candidate 必须拒绝 GIT_CONFIG_COUNT 注入");
    assert.match(r0.输出, /受重定向的 Git 环境变量/);
    assert.equal(existsSync(坏.out), false);
    // 2) 我们集中清洗的测试环境（宿主继承了这些变量）下，正常候选专项照常运行
    const 好 = 候选参(仓, { out: join(仓.根, "ok-1") });
    const r1 = 跑构建(好.args, { 项目: 仓.项目 });
    assert.equal(r1.状态, 0, "隔离后的测试子进程应不受宿主 GIT_CONFIG_* 影响：" + r1.输出);
    const m = 读清单(好.out);
    assert.equal(m.mode, "candidate");
    assert.equal(m.candidate.tagObject, 仓.g("rev-parse", "refs/tags/v0.7.0-rc.1").trim());
    // 3) 测试自己的 git 操作（仓.g / 标签检查）在宿主变量存在时也照常工作
    assert.equal(仓.g("show-ref", "--verify", "--hash", "refs/tags/v0.7.0-rc.1").trim(), m.candidate.tagObject);
  } finally {
    for (const k of Object.keys(宿主变量)) delete process.env[k];
  }
});

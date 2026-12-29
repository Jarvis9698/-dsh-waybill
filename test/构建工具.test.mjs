import { 接入源码, 接入包, 配套路径, 配套参数 } from "./构建配套.mjs";
// 构建工具（发布准备 A 批）自动化测试：只读仓库输入，产物只写独立临时目录。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { register } from "node:module";
import { 读tgz } from "../scripts/build-tar.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 仓库根 = join(此处, "..");
const 构建脚本 = join(仓库根, "scripts", "build.mjs");
const 白名单 = ["LICENSE", "README.md", "cordis.patch.yml", "lib/atomic.js", "lib/client-identity.js", "lib/client.js", "lib/coordinator.js", "lib/identity-host.js", "lib/identity-panel.js", "lib/index.js", "lib/panel-access.js", "lib/panel-admission.js", "lib/panel-approval.js", "lib/panel-delivery.js", "lib/panel-dialog.js", "lib/panel-host.js", "lib/panel-invitations.js", "lib/panel-reservations.js", "lib/panel-setup.js", "lib/panel-targets.js", "lib/panel.js", "lib/public-invitations.js", "lib/service-identity.js", "lib/trial-stats.js", 接入包, "package.json"];
const 试用采集器相对 = "trial/trial-stats.js";
const 允许差异 = new Set(["package.json", "lib/trial-stats.js"]);
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

const 临时们 = [];
function 建临时(前缀) {
  const d = mkdtempSync(join(tmpdir(), 前缀));
  临时们.push(d);
  return d;
}
test.after(() => { for (const d of 临时们) { try { rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } } });

function 跑构建(参数们, 选项 = {}) {
  const 前 = 选项.预载 ? ["--import", pathToFileURL(选项.预载).href] : [];
  const r = spawnSync(process.execPath, [...前, 选项.脚本 ?? 构建脚本, ...配套参数(参数们)], {
    cwd: 选项.cwd ?? 仓库根, encoding: "utf8", timeout: 180000,
    env: { ...process.env, ...(选项.env ?? {}) },
  });
  return { 状态: r.status, 输出: (r.stdout ?? "") + (r.stderr ?? ""), 标准出: r.stdout ?? "", 标准错: r.stderr ?? "" };
}
const 读清单 = (out) => JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));

/**
 * 测试专用预载模块（node --import）：只在独立临时测试环境给 fs 打桩做确定性故障注入，
 * 不改构建入口、不在生产路径上留后门。行们里可以直接用 原读/原写/原链/原删 调用真实实现。
 */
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
function 包内容(tgz路径) {
  const 包 = 读tgz(tgz路径);
  const 表 = new Map();
  for (const 条 of 包.条目们) {
    assert.equal(条.类型, "file", "包里只能有普通文件条目：" + 条.路径);
    assert.ok(条.路径.startsWith("package/"), "包内路径要在 package/ 下：" + 条.路径);
    表.set(条.路径.slice("package/".length), 条.内容);
  }
  return 表;
}
const 文件们 = ["package.json", "LICENSE", "README.md", "cordis.patch.yml", "lib/atomic.js", "lib/client-identity.js", "lib/client.js", "lib/coordinator.js", "lib/identity-host.js", "lib/identity-panel.js", "lib/index.js", "lib/panel-access.js", "lib/panel-admission.js", "lib/panel-approval.js", "lib/panel-delivery.js", "lib/panel-dialog.js", "lib/panel-host.js", "lib/panel-invitations.js", "lib/panel-reservations.js", "lib/panel-setup.js", "lib/panel-targets.js", "lib/panel.js", "lib/public-invitations.js", "lib/service-identity.js", "lib/trial-stats.js", "trial/trial-stats.js", ...接入源码, "scripts/build.mjs", "scripts/build-tar.mjs"];
function 复制项目(目标, 选项 = {}) {
  for (const 相对 of 文件们) {
    if (选项.跳过?.includes(相对)) continue;
    const 到 = join(目标, ...相对.split("/"));
    mkdirSync(dirname(到), { recursive: true });
    copyFileSync(join(仓库根, ...相对.split("/")), 到);
  }
}
function 建git(目录) {
  const g = (...a) => execFileSync("git", ["-C", 目录, ...a], { encoding: "utf8" });
  execFileSync("git", ["init", "-q", "-b", "main", 目录]);
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  g("add", ".");
  g("commit", "-qm", "init");
  return g;
}

test("重构01 缺少配套客户端时禁止生成残缺预览包", () => {
  const out = join(建临时("wb-incomplete-"), "out");
  const r = spawnSync(process.execPath, [构建脚本, "--rc", "1", "--out", out], { encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--codex/);
  assert.equal(existsSync(out), false);
});

test("接入01 配套两包包含相同的核准客户端，不采信旁边的摘要", () => {
  const root = 建临时("wb-codex-"), src = join(root, "src"), out = join(root, "out");
  复制项目(src);
  const data = Buffer.from("isolated build fixture"), path = join(root, "client.pyz");
  const pin = createHash("sha256").update(data).digest("hex");
  const host = join(src, "lib/identity-panel.js");
  writeFileSync(host, readFileSync(host, "utf8").replace(/const 配套摘要 = "[a-f0-9]{64}";/, 'const 配套摘要 = "' + pin + '";'));
  建git(src);
  const build = () => 跑构建(["--rc", "1", "--out", out, "--codex", path], { 脚本: join(src, "scripts/build.mjs"), cwd: src });
  writeFileSync(path, "unapproved");
  writeFileSync(join(root, "manifest.json"), JSON.stringify({ sha256: createHash("sha256").update("unapproved").digest("hex") }));
  const bad = build();
  assert.notEqual(bad.状态, 0);
  assert.match(bad.输出, /核准摘要不符/);
  assert.equal(existsSync(out), false);
  writeFileSync(path, data);
  const result = build();
  assert.equal(result.状态, 0, result.输出);
  const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  const name = "lib/waybill-codex.pyz";
  assert.equal(manifest.inputs.find(x => x.path === name).sha256, pin);
  const files = readdirSync(out).filter(f => f.endsWith(".tgz"));
  assert.equal(files.length, 2);
  for (const f of files) assert.deepEqual(包内容(join(out, f)).get(name), data);
});

test("01 正常双版本构建：3 个产物、白名单、清单字段、实际包内容与摘要", () => {
  const 根 = 建临时("wb-01-");
  const out = join(根, "out");
  const r = 跑构建(["--rc", "1", "--out", out]);
  assert.equal(r.状态, 0, r.输出);

  assert.deepEqual(readdirSync(out).sort(), ["dsh-waybill-0.8.0-rc.1.tgz", "dsh-waybill-0.8.0.tgz", "manifest.json"]);
  const m = 读清单(out);
  assert.equal(m.manifestFormat, 2);
  assert.equal(m.mode, "preview");
  assert.equal(m.eligibleForTrial, false);
  assert.equal("statsEnabled" in m, false, "顶层不再放可能误导的 statsEnabled；统计开关按包记录");
  assert.equal(m.baseVersion, "0.8.0");
  assert.equal(m.rc, 1);
  assert.match(m.git.head, /^[0-9a-f]{40}$/);
  assert.equal(typeof m.git.dirty, "boolean");
  assert.match(m.node, /^v\d+\./);
  assert.match(m.npm, /^\d+\.\d+\.\d+/);
  assert.equal(m.client.path, 接入包);
  assert.equal(m.client.sha256, sha256(readFileSync(配套路径())));

  assert.deepEqual(m.inputs.map((x) => x.path), [...白名单, 试用采集器相对, ...接入源码].sort());
  for (const 项 of m.inputs) {
    const 内容 = readFileSync(项.path === 接入包 ? 配套路径() : join(仓库根, ...项.path.split("/")));
    assert.equal(项.sha256, sha256(内容), "输入摘要：" + 项.path);
    assert.equal(项.bytes, 内容.length);
  }

  assert.equal(m.packages.length, 2);
  for (const p of m.packages) {
    const 包字节 = readFileSync(join(out, p.file));
    assert.equal(p.bytes, 包字节.length);
    assert.equal(p.sha256, sha256(包字节));
    const 表 = 包内容(join(out, p.file));
    assert.deepEqual([...表.keys()].sort(), [...白名单].sort());
    for (const f of p.files) {
      assert.equal(f.sha256, sha256(表.get(f.path)), p.role + " 文件摘要 " + f.path);
      assert.equal(f.bytes, 表.get(f.path).length);
    }
    const pj = JSON.parse(表.get("package.json").toString("utf8"));
    assert.equal(pj.name, "dsh-waybill");
    assert.equal(pj.version, p.version);
    assert.equal(pj.main, "./lib/index.js");
    assert.equal(pj.exports["."].default, "./lib/index.js");
    assert.equal(pj.dsh.bundle.patch, "./cordis.patch.yml");
    assert.equal(pj.engines.dsh, ">=0.3.0-rc.2 <0.4.0");
    assert.deepEqual(pj.dsh, JSON.parse(readFileSync(join(仓库根, "package.json"), "utf8")).dsh);
  }
  assert.deepEqual(m.packages.map((p) => p.role), ["trial", "release"]);
  assert.equal(m.packages[0].version, "0.8.0-rc.1");
  assert.equal(m.packages[0].file, "dsh-waybill-0.8.0-rc.1.tgz");
  assert.equal(m.packages[1].version, "0.8.0");
  assert.equal(m.packages[1].file, "dsh-waybill-0.8.0.tgz");

  // 清单不得含绝对路径 / 临时目录 / 原始 git 状态
  const 文本 = JSON.stringify(m);
  assert.ok(!文本.includes(仓库根) && !文本.includes(仓库根.replace(/\\/g, "/")), "清单含仓库绝对路径");
  assert.ok(!文本.includes("dsh-waybill-build-"), "清单含临时目录名");
  assert.ok(!文本.includes("?? "), "清单含原始 git 状态");
  assert.ok(!/[A-Za-z]:\\\\/.test(文本), "清单含盘符路径");
  assert.equal(m.differences.filesCompared, 26);
  assert.deepEqual(m.differences.differentFiles, ["package.json", "lib/trial-stats.js"]);
  assert.deepEqual(m.differences.statsModule, {
    path: "lib/trial-stats.js",
    release: m.packages[1].files.find((f) => f.path === "lib/trial-stats.js").sha256,
    trial: m.packages[0].files.find((f) => f.path === "lib/trial-stats.js").sha256,
    verifiedImplementation: { release: "none", trial: "local-jsonl" },
  });
  assert.equal(m.packages[0].statsRole, "collector");
  assert.equal(m.packages[1].statsRole, "noop");
  assert.equal(m.packages[0].statsEnabled, false);
  assert.equal(m.packages[1].statsEnabled, false);
  // 正式包统计模块 == 源码空实现；试用包统计模块 == 真实采集器源文件
  assert.equal(m.packages[1].files.find((f) => f.path === "lib/trial-stats.js").sha256,
    sha256(readFileSync(join(仓库根, "lib", "trial-stats.js"))));
  assert.equal(m.packages[0].files.find((f) => f.path === "lib/trial-stats.js").sha256,
    sha256(readFileSync(join(仓库根, "trial", "trial-stats.js"))));
  assert.deepEqual(m.differences.packageJsonFields, [{ field: "version", release: "0.8.0", trial: "0.8.0-rc.1" }]);
});

test("02 两包只差 package.json 的 version 与 lib/trial-stats.js；其余文件逐字节相同", () => {
  const 根 = 建临时("wb-02-");
  const out = join(根, "out");
  assert.equal(跑构建(["--rc", "2", "--out", out]).状态, 0);
  const m = 读清单(out);
  const 试用 = 包内容(join(out, "dsh-waybill-0.8.0-rc.2.tgz"));
  const 正式 = 包内容(join(out, "dsh-waybill-0.8.0.tgz"));
  for (const 相对 of 白名单) {
    if (允许差异.has(相对)) continue;
    assert.ok(试用.get(相对).equals(正式.get(相对)), "两包同一文件应逐字节相同：" + 相对);
  }
  // 统计模块是允许的另一处差异：正式 == 源码空实现；试用 == 真实采集器源文件
  assert.ok(!试用.get("lib/trial-stats.js").equals(正式.get("lib/trial-stats.js")), "试用包应换成真实采集器");
  assert.ok(正式.get("lib/trial-stats.js").equals(readFileSync(join(仓库根, "lib", "trial-stats.js"))));
  assert.ok(试用.get("lib/trial-stats.js").equals(readFileSync(join(仓库根, "trial", "trial-stats.js"))));
  assert.ok(!正式.get("lib/trial-stats.js").toString("utf8").includes("local-jsonl"), "正式包不得含真实采集器");
  assert.ok(试用.get("lib/trial-stats.js").toString("utf8").includes("local-jsonl"));
  assert.ok(!试用.has("trial/trial-stats.js"), "真实采集器原路径不得打进包");
  const 试用清单 = JSON.parse(试用.get("package.json").toString("utf8"));
  const 正式清单 = JSON.parse(正式.get("package.json").toString("utf8"));
  assert.equal(试用清单.version, "0.8.0-rc.2");
  assert.equal(正式清单.version, "0.8.0");
  试用清单.version = "0.8.0";
  assert.deepEqual(试用清单, 正式清单);
  // 字节层面：试用 package.json 与正式只差 version 那一段
  const 试文字 = 试用.get("package.json").toString("utf8");
  const 正文字 = 正式.get("package.json").toString("utf8");
  assert.equal(试文字.replace('"version": "0.8.0-rc.2"', '"version": "0.8.0"'), 正文字);
  assert.equal(m.rc, 2);
});

test("03 中文和空格路径（含嵌套新目录）构建成功；副本里的配置/日志/队列/备份/测试/占位串不泄露", () => {
  const 根 = 建临时("wb 项目 中文 空格 ");
  const 项目 = join(根, "项目 副本");
  mkdirSync(项目, { recursive: true });
  复制项目(项目);
  const 诱饵 = ["config/real-config.yaml", "logs/run.log", "queue/task-1.json", "backup/old.tgz", "test/fake.test.mjs",
    "secrets/vault.txt", "lib/stray-extra.js", "lib/.hidden-extra.js", "scripts/other-tool.mjs"];
  for (const 相对 of 诱饵) {
    const 到 = join(项目, ...相对.split("/"));
    mkdirSync(dirname(到), { recursive: true });
    writeFileSync(到, "SENSITIVE_PLACEHOLDER_9f3a " + 相对 + "\n", "utf8");
  }
  const g = 建git(项目);
  const 头前 = g("rev-parse", "HEAD").trim();
  const 索引前 = g("ls-files", "-s");
  const 状态前 = g("status", "--porcelain");
  const 输入前 = Object.fromEntries(白名单.map((p) => [p, sha256(readFileSync(p === 接入包 ? 配套路径() : join(项目, ...p.split("/"))))]));

  const out = join(根, "输出 结果", "包 目录");            // 父目录不存在 → 工具负责创建
  const r = 跑构建(["--rc", "3", "--out", out], { cwd: 项目, 脚本: join(项目, "scripts", "build.mjs") });
  assert.equal(r.状态, 0, r.输出);

  const m = 读清单(out);
  assert.equal(m.git.head, 头前);
  assert.equal(m.git.dirty, false);
  assert.equal(m.rc, 3);
  for (const p of m.packages) {
    const 表 = 包内容(join(out, p.file));
    assert.deepEqual([...表.keys()].sort(), [...白名单].sort());
    for (const [相对, 内容] of 表) assert.ok(!内容.toString("utf8").includes("SENSITIVE_PLACEHOLDER_9f3a"), "泄露了诱饵占位串：" + 相对);
  }
  assert.ok(!JSON.stringify(m).includes("SENSITIVE_PLACEHOLDER_9f3a"));
  // 包内模板保持示例状态（模板说明 + 示例占位，不含实例配置）
  const 模板 = 包内容(join(out, m.packages[0].file)).get("cordis.patch.yml").toString("utf8");
  assert.ok(模板.includes("模板") && 模板.includes("示例"));
  assert.equal(模板, readFileSync(join(仓库根, "cordis.patch.yml"), "utf8"));
  for (const p of m.packages) {
    const 表 = 包内容(join(out, p.file));
    for (const 坏 of ["lib/stray-extra.js", "lib/.hidden-extra.js", "config/real-config.yaml"]) assert.equal(表.has(坏), false);
  }
  // 源文件、索引、引用不变
  assert.equal(g("rev-parse", "HEAD").trim(), 头前);
  assert.equal(g("ls-files", "-s"), 索引前);
  assert.equal(g("status", "--porcelain"), 状态前);
  for (const p of 白名单) assert.equal(sha256(readFileSync(p === 接入包 ? 配套路径() : join(项目, ...p.split("/")))), 输入前[p]);
  assert.equal(existsSync(join(项目, "输出 结果")), false);
});

test("04 脏工作区：已修改 / 已暂存 / 未跟踪都记 dirty=true，HEAD 仍记录", () => {
  const 场景 = [
    ["修改已跟踪文件", (项目, g) => writeFileSync(join(项目, "README.md"), readFileSync(join(项目, "README.md"), "utf8") + "\n改动\n")],
    ["只有未跟踪文件", (项目) => writeFileSync(join(项目, "untracked.tmp"), "x\n")],
    ["已暂存的改动", (项目, g) => { writeFileSync(join(项目, "LICENSE"), readFileSync(join(项目, "LICENSE"), "utf8") + "\n"); g("add", "LICENSE"); }],
  ];
  for (const [名, 弄脏] of 场景) {
    const 根 = 建临时("wb-04-");
    const 项目 = join(根, "proj");
    mkdirSync(项目, { recursive: true });
    复制项目(项目);
    const g = 建git(项目);
    弄脏(项目, g);
    const out = join(根, "out");
    const r = 跑构建(["--rc", "1", "--out", out], { cwd: 项目, 脚本: join(项目, "scripts", "build.mjs") });
    assert.equal(r.状态, 0, 名 + "：" + r.输出);
    const m = 读清单(out);
    assert.equal(m.git.dirty, true, 名);
    assert.equal(m.git.head, g("rev-parse", "HEAD").trim(), 名);
  }
});

test("05 非法 RC 编号 / 非法参数 / 相对路径 → 非零退出且不创建输出目录", () => {
  const 坏参数们 = [
    ["--rc", "0"], ["--rc", "01"], ["--rc", "-1"], ["--rc", "abc"], ["--rc", "1.0"], ["--rc", " 1"], ["--rc", "1e2"],
  ];
  for (const 段 of 坏参数们) {
    const 根 = 建临时("wb-05-");
    const out = join(根, "out");
    const r = 跑构建([...段, "--out", out]);
    assert.notEqual(r.状态, 0, "应拒绝：" + JSON.stringify(段));
    assert.equal(existsSync(out), false, "失败不应留下输出目录：" + JSON.stringify(段));
  }
  {
    const 根 = 建临时("wb-05b-");
    const out = join(根, "out");
    for (const 参数们 of [["--rc", "1"], ["--out", out], ["--rc", "1", "--out", out, "--x"], ["--rc", "1", "--rc", "2", "--out", out], ["--out", out, "--rc"]]) {
      const r = 跑构建(参数们);
      assert.notEqual(r.状态, 0, "应拒绝：" + JSON.stringify(参数们));
      assert.equal(existsSync(out), false);
    }
    const r = 跑构建(["--rc", "1", "--out", "relative-out-dir"]);
    assert.notEqual(r.状态, 0);
    assert.equal(existsSync(join(仓库根, "relative-out-dir")), false);
  }
});

test("06 非法基础版本（副本改 package.json）→ 拒绝", () => {
  for (const 版本 of ["0.7", "0.8.0-rc.1", "v0.8.0", "01.7.0", "0.8.0.1", ""]) {
    const 根 = 建临时("wb-06-");
    const 项目 = join(根, "proj");
    mkdirSync(项目, { recursive: true });
    复制项目(项目);
    const 清单 = JSON.parse(readFileSync(join(项目, "package.json"), "utf8"));
    清单.version = 版本;
    writeFileSync(join(项目, "package.json"), JSON.stringify(清单, null, 2) + "\n");
    建git(项目);
    const out = join(根, "out");
    const r = 跑构建(["--rc", "1", "--out", out], { cwd: 项目, 脚本: join(项目, "scripts", "build.mjs") });
    assert.notEqual(r.状态, 0, "应拒绝版本 " + JSON.stringify(版本));
    assert.equal(existsSync(out), false);
  }
});

test("07 缺少必要文件 / 输入是符号链接 → 拒绝", () => {
  for (const 缺 of ["lib/atomic.js", "LICENSE", "client/waybill_mcp.py", "package.json"]) {
    const 根 = 建临时("wb-07-");
    const 项目 = join(根, "proj");
    mkdirSync(项目, { recursive: true });
    复制项目(项目, { 跳过: [缺] });
    建git(项目);
    const out = join(根, "out");
    const r = 跑构建(["--rc", "1", "--out", out], { cwd: 项目, 脚本: join(项目, "scripts", "build.mjs") });
    assert.notEqual(r.状态, 0, "缺 " + 缺 + " 应失败");
    assert.equal(existsSync(out), false);
  }
  {
    const 根 = 建临时("wb-07b-");
    const 项目 = join(根, "proj");
    mkdirSync(项目, { recursive: true });
    复制项目(项目);
    const 目标 = join(根, "real-dir");
    mkdirSync(目标);
    writeFileSync(join(目标, "atomic.js"), "x\n");
    rmSync(join(项目, "lib", "atomic.js"));
    symlinkSync(目标, join(项目, "lib", "atomic.js"), "junction");   // 目录联接顶替输入文件
    建git(项目);
    const out = join(根, "out");
    const r = 跑构建(["--rc", "1", "--out", out], { cwd: 项目, 脚本: join(项目, "scripts", "build.mjs") });
    assert.notEqual(r.状态, 0, "链接输入应被拒绝");
    assert.equal(existsSync(out), false);
  }
});

test("08 输出目录已存在（目录或文件）→ 拒绝且旧内容不变", () => {
  const 根 = 建临时("wb-08-");
  {
    const out = join(根, "existing-dir");
    mkdirSync(out);
    writeFileSync(join(out, "keep.txt"), "old\n");
    const r = 跑构建(["--rc", "1", "--out", out]);
    assert.notEqual(r.状态, 0);
    assert.deepEqual(readdirSync(out), ["keep.txt"]);
    assert.equal(readFileSync(join(out, "keep.txt"), "utf8"), "old\n");
    assert.equal(existsSync(join(out, "manifest.json")), false);
  }
  {
    const out = join(根, "existing-file");
    writeFileSync(out, "old-file\n");
    const r = 跑构建(["--rc", "1", "--out", out]);
    assert.notEqual(r.状态, 0);
    assert.equal(readFileSync(out, "utf8"), "old-file\n");
  }
});

test("09 输出目录位于仓库内部 / 经符号链接或目录联接指向仓库 → 拒绝且不在仓库里留东西", () => {
  {
    const 内部 = join(仓库根, "build-out-should-not-exist-7c1");
    const r = 跑构建(["--rc", "1", "--out", 内部]);
    assert.notEqual(r.状态, 0);
    assert.equal(existsSync(内部), false);
  }
  {
    const 根 = 建临时("wb-09-");
    const 联接 = join(根, "联接");
    symlinkSync(仓库根, 联接, "junction");
    const r = 跑构建(["--rc", "1", "--out", join(联接, "sub-out")]);
    assert.notEqual(r.状态, 0);
    assert.equal(existsSync(join(仓库根, "sub-out")), false);
    const r2 = 跑构建(["--rc", "1", "--out", 联接]);
    assert.notEqual(r2.状态, 0);
  }
  {
    const 根 = 建临时("wb-09b-");
    const 实 = join(根, "real-dir");
    mkdirSync(实);
    const 链 = join(根, "junction-dir");
    symlinkSync(实, 链, "junction");
    const r = 跑构建(["--rc", "1", "--out", join(链, "sub")]);
    assert.notEqual(r.状态, 0);
    assert.equal(existsSync(join(实, "sub")), false);
  }
});

test("10 npm 执行失败 / 包内容异常（额外文件、内容被改）→ 拒绝且不留成功清单", () => {
  const 根 = 建临时("wb-10-");
  const 真npm = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  // 假 npm：--version 照常答（构建会先问版本），pack 阶段才按场景使坏
  const 造假npm = (名, 使坏行们) => {
    const 路径 = join(根, 名);
    writeFileSync(路径, [
      'import { spawnSync } from "node:child_process";',
      'const a = process.argv.slice(2);',
      'if (a.includes("--version")) { process.stdout.write("11.0.0-fake\\n"); process.exit(0); }',
      ...使坏行们,
      'const r = spawnSync(process.execPath, [process.env.WB_REAL_NPM, ...a], { cwd: process.cwd(), stdio: "inherit" });',
      'process.exit(r.status ?? 1);',
      "",
    ].join("\n"));
    return 路径;
  };
  {
    const 坏npm = 造假npm("bad-npm.mjs", ["process.exit(1);"]);
    const out = join(根, "out-1");
    const r = 跑构建(["--rc", "1", "--out", out], { env: { WAYBILL_BUILD_NPM_CLI: 坏npm, WB_REAL_NPM: 真npm } });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /npm pack 失败/);
    assert.equal(existsSync(out), false);
  }
  {
    // 额外文件：假 npm 先在 staging 的 lib/ 里塞一个不在白名单的文件，再交给真 npm
    const 加料npm = 造假npm("extra-npm.mjs", [
      'import { writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'writeFileSync(join(process.cwd(), "lib", "extra.js"), "exports.x = 1;\\n");',
    ]);
    const out = join(根, "out-2");
    const r = 跑构建(["--rc", "1", "--out", out], { env: { WAYBILL_BUILD_NPM_CLI: 加料npm, WB_REAL_NPM: 真npm } });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /白名单外/);
    assert.equal(existsSync(out), false);
  }
  {
    // 内容被改：假 npm 改 staging 里的 lib/atomic.js，再交给真 npm
    const 改内容npm = 造假npm("mutate-npm.mjs", [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const p = join(process.cwd(), "lib", "atomic.js");',
      'writeFileSync(p, readFileSync(p, "utf8") + "\\n// tampered\\n");',
    ]);
    const out = join(根, "out-3");
    const r = 跑构建(["--rc", "1", "--out", out], { env: { WAYBILL_BUILD_NPM_CLI: 改内容npm, WB_REAL_NPM: 真npm } });
    assert.notEqual(r.状态, 0);
    assert.match(r.输出, /不一致|预期/);
    assert.equal(existsSync(out), false);
  }
});

test("11 重复构建到不同目录结果一致（包摘要与清单完全相同）", () => {
  const 根 = 建临时("wb-11-");
  const a = join(根, "a"), b = join(根, "b");
  assert.equal(跑构建(["--rc", "5", "--out", a]).状态, 0);
  assert.equal(跑构建(["--rc", "5", "--out", b]).状态, 0);
  const ma = 读清单(a), mb = 读清单(b);
  assert.deepEqual(ma, mb);
  for (const f of ["dsh-waybill-0.8.0-rc.5.tgz", "dsh-waybill-0.8.0.tgz"]) {
    assert.equal(sha256(readFileSync(join(a, f))), sha256(readFileSync(join(b, f))), f);
  }
});

test("12 构建前后源文件 / .git/index 原始字节 / 暂存条目 / 引用 / 工作区不变（真实仓库只读）", () => {
  const g = (...a) => execFileSync("git", ["-C", 仓库根, "--no-optional-locks", ...a], { encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  const 索引文件 = join(仓库根, ".git", "index");
  const 前 = {
    head: g("rev-parse", "HEAD"),
    引用: g("for-each-ref"),
    索引: g("ls-files", "-s"),
    状态: g("status", "--porcelain"),
    索引字节: sha256(readFileSync(索引文件)),
    输入: Object.fromEntries(白名单.map((p) => [p, sha256(readFileSync(p === 接入包 ? 配套路径() : join(仓库根, ...p.split("/"))))])),
  };
  const out = join(建临时("wb-12-"), "out");
  assert.equal(跑构建(["--rc", "1", "--out", out]).状态, 0);
  assert.equal(g("rev-parse", "HEAD"), 前.head);
  assert.equal(g("for-each-ref"), 前.引用);
  assert.equal(g("ls-files", "-s"), 前.索引);
  assert.equal(g("status", "--porcelain"), 前.状态);
  assert.equal(sha256(readFileSync(索引文件)), 前.索引字节, ".git/index 原始字节不应被构建刷新");
  for (const p of 白名单) assert.equal(sha256(readFileSync(p === 接入包 ? 配套路径() : join(仓库根, ...p.split("/")))), 前.输入[p], p);
});

test("13 实际包加载验证：从构建产物解包加载的是包内模块", async () => {
  const 根 = 建临时("wb-13-");
  const out = join(根, "out");
  assert.equal(跑构建(["--rc", "1", "--out", out]).状态, 0);
  const 表 = 包内容(join(out, "dsh-waybill-0.8.0.tgz"));
  const 解包 = join(根, "unpacked");
  for (const [相对, 内容] of 表) {
    const 到 = join(解包, "package", ...相对.split("/"));
    mkdirSync(dirname(到), { recursive: true });
    writeFileSync(到, 内容);
  }
  const 桩 = join(根, "stub-dsh-llm.mjs");
  writeFileSync(桩, 'export const createUserMessage = () => ({ type: "user", content: [] });\nexport default { createUserMessage };\n');
  const 加载器 = join(根, "loader.mjs");
  writeFileSync(加载器, 'export async function resolve(specifier, context, nextResolve) {\n'
    + '  if (specifier === "@deepseek-ai/dsh-llm") return { url: ' + JSON.stringify(pathToFileURL(桩).href) + ', shortCircuit: true };\n'
    + '  return nextResolve(specifier, context);\n}\n');
  register(pathToFileURL(加载器).href);
  const 模块 = await import(pathToFileURL(join(解包, "package", "lib", "index.js")).href);
  assert.equal(模块.name, "dsh-it-master");
  assert.deepEqual(模块.inject, ["sessionController", "sessions", "tools"]);
  assert.equal(typeof 模块.apply, "function");
  assert.equal(typeof 模块.启动对话执行宿主, "function");
  for (const key of ["算审计摘要", "审计版本", "创建执行接入端", "启动执行宿主"]) assert.equal(key in 模块, false);
});

// ── 第二验收轮新增：输出独占（P0-01）、输入祖先目录联接（P1-01）、tar 结构（P1-02）、来源完整性（P1-03） ──

const 真npm = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");

/** 假 npm：--version 正常应答；可在 pack 前（前置）或 pack 后（后置）做手脚，然后交给真 npm。 */
function 造坏npm(目录, 名, 前置线 = [], 后置线 = []) {
  const 路径 = join(目录, 名);
  writeFileSync(路径, [
    'import { spawnSync } from "node:child_process";',
    'const a = process.argv.slice(2);',
    'if (a.includes("--version")) { process.stdout.write("11.0.0-fake\\n"); process.exit(0); }',
    ...前置线,
    'const r = spawnSync(process.execPath, [process.env.WB_REAL_NPM, ...a], { cwd: process.cwd(), stdio: "inherit" });',
    ...后置线,
    'process.exit(r.status ?? 1);',
    "",
  ].join("\n"));
  return 路径;
}

function 起构建(参数们, 选项 = {}) {
  return new Promise((resolve) => {
    const 子 = spawn(process.execPath, [选项.脚本 ?? 构建脚本, ...配套参数(参数们)], {
      cwd: 选项.cwd ?? 仓库根, env: { ...process.env, ...(选项.env ?? {}) },
    });
    let 出 = "";
    子.stdout.on("data", (d) => { 出 += String(d); });
    子.stderr.on("data", (d) => { 出 += String(d); });
    子.on("close", (码) => resolve({ 状态: 码, 输出: 出 }));
  });
}

test("14 P0-01 构建启动后、输出前输出目录被其他程序抢占 → 拒绝，不覆盖外部文件", () => {
  const 根 = 建临时("wb-14-");
  const out = join(根, "out");
  const 坏 = 造坏npm(根, "preempt-npm.mjs", [
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'mkdirSync(process.env.WB_OUT, { recursive: true });',
    'writeFileSync(join(process.env.WB_OUT, "foreign.txt"), "OTHER PROGRAM FILE\\n");',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { env: { WAYBILL_BUILD_NPM_CLI: 坏, WB_REAL_NPM: 真npm, WB_OUT: out } });
  assert.notEqual(r.状态, 0);
  assert.match(r.输出, /抢占|已存在|拒绝/);
  assert.deepEqual(readdirSync(out), ["foreign.txt"]);
  assert.equal(readFileSync(join(out, "foreign.txt"), "utf8"), "OTHER PROGRAM FILE\n");
});

test("15 P0-01 其他程序预先写入同名 manifest 与两个包文件 → 拒绝，不覆盖任何已有文件", () => {
  const 根 = 建临时("wb-15-");
  const out = join(根, "out");
  const 坏 = 造坏npm(根, "decoys-npm.mjs", [
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'mkdirSync(process.env.WB_OUT, { recursive: true });',
    'writeFileSync(join(process.env.WB_OUT, "manifest.json"), "DECOY MANIFEST\\n");',
    'writeFileSync(join(process.env.WB_OUT, "dsh-waybill-0.8.0.tgz"), "DECOY TGZ\\n");',
    'writeFileSync(join(process.env.WB_OUT, "dsh-waybill-0.8.0-rc.1.tgz"), "DECOY RC\\n");',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { env: { WAYBILL_BUILD_NPM_CLI: 坏, WB_REAL_NPM: 真npm, WB_OUT: out } });
  assert.notEqual(r.状态, 0);
  assert.match(r.输出, /抢占|已存在|拒绝/);
  assert.equal(readFileSync(join(out, "manifest.json"), "utf8"), "DECOY MANIFEST\n");
  assert.equal(readFileSync(join(out, "dsh-waybill-0.8.0.tgz"), "utf8"), "DECOY TGZ\n");
  assert.equal(readFileSync(join(out, "dsh-waybill-0.8.0-rc.1.tgz"), "utf8"), "DECOY RC\n");
  assert.deepEqual(readdirSync(out).sort(), ["dsh-waybill-0.8.0-rc.1.tgz", "dsh-waybill-0.8.0.tgz", "manifest.json"]);
});

test("16 P0-01 输出阶段被外部文件抢占（同名 manifest 与 foreign.txt）→ 清单提交失败、外部文件完整、不留我们的半成品", () => {
  const 根 = 建临时("wb-16-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook16.mjs", [
    'fs.writeFileSync = function (p, ...a) {',
    '  const r = 原写.call(this, p, ...a);',
    '  if (String(p).endsWith("dsh-waybill-0.8.0-rc.1.tgz") && !globalThis.__h) {',
    '    globalThis.__h = true;',
    '    const d = dirname(String(p));',
    '    原写(join(d, "foreign.txt"), "FOREIGN KEEP\\n", { flag: "wx" });',
    '    原写(join(d, "manifest.json"), "FOREIGN MANIFEST\\n", { flag: "wx" });',
    '  }',
    '  return r;',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  assert.equal(readFileSync(join(out, "foreign.txt"), "utf8"), "FOREIGN KEEP\n");
  assert.equal(readFileSync(join(out, "manifest.json"), "utf8"), "FOREIGN MANIFEST\n");
  assert.deepEqual(readdirSync(out).sort(), ["foreign.txt", "manifest.json"], "不应残留我们写的包或临时文件");
});

test("17 P0-01 输出路径在构建过程中被换成指向仓库内部的目录联接 → 拒绝且仓库内不落文件", () => {
  const 根 = 建临时("wb-17-");
  const 项目 = join(根, "proj");
  mkdirSync(项目);
  复制项目(项目);
  建git(项目);
  const 内部目标 = join(项目, "inner-target");
  mkdirSync(内部目标);
  const out = join(根, "out");
  const 坏 = 造坏npm(根, "junction-npm.mjs", [
    'import { symlinkSync } from "node:fs";',
    'try { symlinkSync(process.env.WB_TARGET, process.env.WB_OUT, "junction"); } catch {}',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { cwd: 项目, 脚本: join(项目, "scripts", "build.mjs"),
    env: { WAYBILL_BUILD_NPM_CLI: 坏, WB_REAL_NPM: 真npm, WB_OUT: out, WB_TARGET: 内部目标 } });
  assert.notEqual(r.状态, 0);
  assert.deepEqual(readdirSync(内部目标), [], "仓库内部的目标目录不得被写入");
});

test("18 P0-01 两个构建同时争用同一个输出目录 → 只有一个成功，成功产物不被破坏", async () => {
  const 根 = 建临时("wb-18-");
  const out = join(根, "out");
  const 结果 = await Promise.all([起构建(["--rc", "1", "--out", out]), 起构建(["--rc", "1", "--out", out])]);
  const 成 = 结果.filter((x) => x.状态 === 0);
  assert.equal(成.length, 1, "应恰好一个成功：" + JSON.stringify(结果.map((x) => x.状态)));
  const m = 读清单(out);
  assert.equal(m.packages.length, 2);
  for (const p of m.packages) assert.equal(sha256(readFileSync(join(out, p.file))), p.sha256);
  assert.deepEqual(readdirSync(out).sort(), ["dsh-waybill-0.8.0-rc.1.tgz", "dsh-waybill-0.8.0.tgz", "manifest.json"]);
});

test("19 P1-01 输入祖先目录是目录联接（lib / client 指向外部目录）→ 拒绝，不生成成功清单", () => {
  for (const 目录 of ["lib", "client"]) {
    const 根 = 建临时("wb-19-");
    const 项目 = join(根, "proj");
    mkdirSync(项目);
    复制项目(项目);
    const 外部 = join(根, "外部源码");
    mkdirSync(外部);
    const 原 = join(项目, 目录);
    for (const f of readdirSync(原)) copyFileSync(join(原, f), join(外部, f));
    rmSync(原, { recursive: true, force: true });
    symlinkSync(外部, 原, "junction");            // 用外部目录顶替 lib / client
    const out = join(根, "out");
    const r = 跑构建(["--rc", "1", "--out", out], { cwd: 项目, 脚本: join(项目, "scripts", "build.mjs") });
    assert.notEqual(r.状态, 0, 目录 + " 目录联接应被拒绝");
    assert.match(r.输出, /目录联接|符号链接/, 目录);
    assert.equal(existsSync(out), false, 目录 + "：不生成成功清单");
  }
});

test("20 P1-02 tar 结构损坏（校验和 / 截断 / 非法大小 / 异常结束）→ 一律拒绝且无成功清单", () => {
  const 场景 = [
    ["头部校验和损坏", "b[148] = b[148] === 48 ? 49 : 48;", /校验和/],
    ["内容被截断（长度非 512 倍数）", "b = b.subarray(0, 512 + 300);", /512|截断/],
    ["缺少结束标记", "b = b.subarray(0, b.length - 1024);", /结束标记/],
    ["结束标记后有多余数据", "b = Buffer.concat([b, Buffer.alloc(512, 0x41)]);", /结束标记之后/],
    ["非法大小字段", [
      "for (let i = 124; i < 136; i++) b[i] = i < 135 ? 0x7a : 0;",
      "let s = 0; for (let i = 0; i < 512; i++) s += (i >= 148 && i < 156) ? 32 : b[i];",
      "const t = s.toString(8).padStart(6, \"0\") + \"\\0 \";",
      "for (let i = 0; i < 8; i++) b[148 + i] = t.charCodeAt(i);",
    ].join("\n"), /八进制|大小/],
  ];
  for (const [名, 变换, 期望] of 场景) {
    const 根 = 建临时("wb-20-");
    const out = join(根, "out");
    const 坏 = 造坏npm(根, "tar-bad-npm.mjs", [], [
      'import { readFileSync, readdirSync, writeFileSync } from "node:fs";',
      'import { gunzipSync, gzipSync } from "node:zlib";',
      'import { join } from "node:path";',
      'if (r.status === 0) {',
      '  const dest = a[a.indexOf("--pack-destination") + 1];',
      '  const 名 = readdirSync(dest)[0];',
      '  let b = Buffer.from(gunzipSync(readFileSync(join(dest, 名))));',
      '  ' + 变换.split("\n").join("\n  "),
      '  writeFileSync(join(dest, 名), gzipSync(b));',
      '}',
    ]);
    const r = 跑构建(["--rc", "1", "--out", out], { env: { WAYBILL_BUILD_NPM_CLI: 坏, WB_REAL_NPM: 真npm } });
    assert.notEqual(r.状态, 0, 名 + " 应被拒绝");
    assert.match(r.输出, 期望, 名 + " 的错误信息：" + r.输出.slice(0, 200));
    assert.equal(existsSync(out), false, 名 + "：不生成成功清单");
  }
});

test("21 P1-03 构建期间客户端 / 包内输入被修改 → 构建失败、不生成成功清单", () => {
  for (const [名, 相对] of [["客户端", "client/waybill_mcp.py"], ["输入文件", "README.md"]]) {
    const 根 = 建临时("wb-21-");
    const 项目 = join(根, "proj");
    mkdirSync(项目);
    复制项目(项目);
    建git(项目);
    const out = join(根, "out");
    const 改 = [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const 目标 = join(process.env.WB_PROJECT, ' + JSON.stringify(相对) + ');',
      'writeFileSync(目标, readFileSync(目标, "utf8") + "\\n# changed during build\\n");',
    ];
    const 坏 = 造坏npm(根, "mutate-src-npm.mjs", 改);
    const r = 跑构建(["--rc", "1", "--out", out], { cwd: 项目, 脚本: join(项目, "scripts", "build.mjs"),
      env: { WAYBILL_BUILD_NPM_CLI: 坏, WB_REAL_NPM: 真npm, WB_PROJECT: 项目 } });
    assert.notEqual(r.状态, 0, 名);
    assert.match(r.输出, /构建期间/, 名 + "：" + r.输出.slice(0, 200));
    assert.equal(existsSync(out), false, 名 + "：不生成成功清单");
  }
});

test("22 P1-03 已跟踪文件只改 mtime（内容不变）→ .git/index 原始字节不变，暂存/引用/HEAD/源码不变", () => {
  const 根 = 建临时("wb-22-");
  const 项目 = join(根, "proj");
  mkdirSync(项目);
  复制项目(项目);
  建git(项目);
  const g = (...a) => execFileSync("git", ["-C", 项目, "--no-optional-locks", ...a], { encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  const 文件 = join(项目, "README.md");
  const 未来 = new Date(Date.now() + 3600 * 1000);
  utimesSync(文件, 未来, 未来);                       // 只改时间戳：git 会想刷新索引
  const 索引 = join(项目, ".git", "index");
  const 前 = { 索引: sha256(readFileSync(索引)), head: g("rev-parse", "HEAD"), 条目: g("ls-files", "-s"), 引用: g("for-each-ref"), 源码: sha256(readFileSync(文件)) };
  const out = join(根, "out");
  const r = 跑构建(["--rc", "1", "--out", out], { cwd: 项目, 脚本: join(项目, "scripts", "build.mjs") });
  assert.equal(r.状态, 0, r.输出);
  assert.equal(sha256(readFileSync(索引)), 前.索引, ".git/index 原始字节不应被刷新");
  assert.equal(g("rev-parse", "HEAD"), 前.head);
  assert.equal(g("ls-files", "-s"), 前.条目);
  assert.equal(g("for-each-ref"), 前.引用);
  assert.equal(sha256(readFileSync(文件)), 前.源码);
  assert.equal(读清单(out).git.dirty, false);
});

// ── 第三验收轮新增：清单原子提交（P0-01）、输出目录/文件归属、已核验 Buffer 绑定（P1-01）、双零块结束（P2-01） ──

test("23 P0-01 清单提交前已有外部 manifest.json → linkSync EEXIST、不覆盖外部清单", () => {
  const 根 = 建临时("wb-23-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook23.mjs", [
    'fs.linkSync = function (from, to, ...a) {',
    '  if (String(to).endsWith("manifest.json")) {',
    '    try { 原写(to, "FOREIGN-MANIFEST\\n", { flag: "wx" }); } catch {}',
    '  }',
    '  return 原链.call(this, from, to, ...a);',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  assert.match(r.输出, /manifest\.json 已存在/);
  assert.equal(readFileSync(join(out, "manifest.json"), "utf8"), "FOREIGN-MANIFEST\n");
  assert.deepEqual(readdirSync(out), ["manifest.json"]);
});

test("24 P0-01 首个 tgz 被其他程序移走并替换为同名文件 → 读回校验失败，外部文件不被误删", () => {
  const 根 = 建临时("wb-24-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook24.mjs", [
    'fs.writeFileSync = function (p, ...a) {',
    '  const r = 原写.call(this, p, ...a);',
    '  if (String(p).endsWith("dsh-waybill-0.8.0-rc.1.tgz") && !globalThis.__h) {',
    '    globalThis.__h = true;',
    '    const d = dirname(String(p));',
    '    fs.renameSync(String(p), join(d, "moved-away.tgz"));',
    '    原写(String(p), "FOREIGN TGZ CONTENT\\n");',
    '  }',
    '  return r;',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  assert.equal(readFileSync(join(out, "dsh-waybill-0.8.0-rc.1.tgz"), "utf8"), "FOREIGN TGZ CONTENT\n", "外部同名文件必须原样保留");
  assert.equal(existsSync(join(out, "moved-away.tgz")), true, "被移走的文件不得被清理");
  assert.ok(readFileSync(join(out, "moved-away.tgz")).length > 10000, "被移走的应是原来的包文件");
});

test("25 P0-01 输出目录被另一个同名普通目录替换 → 归属校验失败，新目录里的外部文件原样保留", () => {
  const 根 = 建临时("wb-25-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook25.mjs", [
    'fs.writeFileSync = function (p, ...a) {',
    '  const r = 原写.call(this, p, ...a);',
    '  if (String(p).endsWith("dsh-waybill-0.8.0-rc.1.tgz") && !globalThis.__h) {',
    '    globalThis.__h = true;',
    '    const d = dirname(String(p));',
    '    fs.renameSync(d, d + "-moved");',
    '    fs.mkdirSync(d);',
    '    原写(join(d, "foreign.txt"), "FOREIGN DIR\\n");',
    '    原写(join(d, "dsh-waybill-0.8.0.tgz"), "FOREIGN TGZ\\n");',
    '  }',
    '  return r;',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  assert.match(r.输出, /身份异常|归属|被替换/);
  assert.deepEqual(readdirSync(out).sort(), ["dsh-waybill-0.8.0.tgz", "foreign.txt"]);
  assert.equal(readFileSync(join(out, "foreign.txt"), "utf8"), "FOREIGN DIR\n");
  assert.equal(readFileSync(join(out, "dsh-waybill-0.8.0.tgz"), "utf8"), "FOREIGN TGZ\n");
});

test("26 P0-01 输出目录创建后被替换成目录联接 → 归属校验失败，联接目标里不得有 manifest.json", () => {
  const 根 = 建临时("wb-26-");
  const out = join(根, "out");
  const 目标 = join(根, "target-dir");
  mkdirSync(目标);
  const 预载 = 建预载(根, "hook26.mjs", [
    'fs.writeFileSync = function (p, ...a) {',
    '  const r = 原写.call(this, p, ...a);',
    '  if (String(p).endsWith("dsh-waybill-0.8.0-rc.1.tgz") && !globalThis.__h) {',
    '    globalThis.__h = true;',
    '    const d = dirname(String(p));',
    '    fs.renameSync(d, d + "-moved");',
    '    fs.symlinkSync(process.env.WB_TARGET, d, "junction");',
    '  }',
    '  return r;',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载, env: { WB_TARGET: 目标 } });
  assert.notEqual(r.状态, 0);
  assert.match(r.输出, /身份异常|链接|联接|归属/);
  assert.equal(lstatSync(out).isSymbolicLink(), true, "竞争动作应已把输出路径换成目录联接");
  assert.equal(existsSync(join(目标, "manifest.json")), false, "联接目标目录里不得出现成功清单");
});

test("27 P1-01 核验完成、输出之前临时试用包被替换 → 仍输出原先固定的已核验原包（内存 Buffer）", () => {
  const 根0 = 建临时("wb-27-base-");
  const out0 = join(根0, "out");
  assert.equal(跑构建(["--rc", "1", "--out", out0]).状态, 0);
  const 基线 = 读清单(out0).packages[0].sha256;

  const 根 = 建临时("wb-27-");
  const out = join(根, "out");
  const 标记 = join(根, "replaced.marker");
  const 预载 = 建预载(根, "hook27.mjs", [
    'fs.writeFileSync = function (p, ...a) {',
    '  const r = 原写.call(this, p, ...a);',
    '  if (String(p).includes("unpacked-trial") && String(p).endsWith("index.js") && !globalThis.__h) {',
    '    globalThis.__h = true;',
    '    const 临时根 = dirname(dirname(dirname(dirname(String(p)))));',
    '    const tgz = join(临时根, "pack-trial", "dsh-waybill-0.8.0-rc.1.tgz");',
    '    原写(tgz, "REPLACED AFTER VERIFY");',
    '    原写(process.env.WB_MARKER, "replaced");',
    '  }',
    '  return r;',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载, env: { WB_MARKER: 标记 } });
  assert.equal(r.状态, 0, r.输出);
  assert.equal(readFileSync(标记, "utf8"), "replaced", "预载钩子应已替换临时包");
  const m = 读清单(out);
  assert.equal(m.packages[0].sha256, 基线, "输出必须是原先已核验的原包");
  assert.equal(sha256(readFileSync(join(out, "dsh-waybill-0.8.0-rc.1.tgz"))), 基线);
  assert.equal(m.packages[0].bytes, readFileSync(join(out, "dsh-waybill-0.8.0-rc.1.tgz")).length);
});

test("28 P1-01 临时包被替换/截断/删除 → 核验失败、不生成成功清单", () => {
  const 场景 = [
    ["替换为 23 字节文本", 'writeFileSync(join(dest, 名), "SHORT-TEXT-23-BYTES-XX\\n");'],
    ["截断", 'writeFileSync(join(dest, 名), readFileSync(join(dest, 名)).subarray(0, 100));'],
    ["删除", 'unlinkSync(join(dest, 名));'],
  ];
  for (const [名, 变换] of 场景) {
    const 根 = 建临时("wb-28-");
    const out = join(根, "out");
    const 坏 = 造坏npm(根, "tamper-tgz-npm.mjs", [], [
      'import { readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'if (r.status === 0) {',
      '  const dest = a[a.indexOf("--pack-destination") + 1];',
      '  const 名 = readdirSync(dest)[0];',
      '  ' + 变换,
      '}',
    ]);
    const r = 跑构建(["--rc", "1", "--out", out], { env: { WAYBILL_BUILD_NPM_CLI: 坏, WB_REAL_NPM: 真npm } });
    assert.notEqual(r.状态, 0, 名 + " 应被拒绝");
    assert.equal(existsSync(out), false, 名 + "：不生成成功清单");
  }
});

test("29 P1-01 输出包在最终读回检查前被就地改写 → 构建失败、外部改写内容不被当作成果", () => {
  const 根 = 建临时("wb-29-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook29.mjs", [
    'fs.writeFileSync = function (p, ...a) {',
    '  const r = 原写.call(this, p, ...a);',
    '  if (String(p).endsWith("dsh-waybill-0.8.0-rc.1.tgz") && !globalThis.__h) {',
    '    globalThis.__h = true;',
    '    原写(String(p), "FOREIGN OVERWRITE\\n");',
    '  }',
    '  return r;',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  assert.equal(existsSync(join(out, "manifest.json")), false, "不得生成成功清单");
  assert.equal(readFileSync(join(out, "dsh-waybill-0.8.0-rc.1.tgz"), "utf8"), "FOREIGN OVERWRITE\n");
});

test("30 P2-01 tar 结束标记只剩一个零块（删掉最后一个零块）→ 拒绝", () => {
  const 根 = 建临时("wb-30-");
  const out = join(根, "out");
  const 坏 = 造坏npm(根, "one-zero-npm.mjs", [], [
    'import { readFileSync, readdirSync, writeFileSync } from "node:fs";',
    'import { gunzipSync, gzipSync } from "node:zlib";',
    'import { join } from "node:path";',
    'if (r.status === 0) {',
    '  const dest = a[a.indexOf("--pack-destination") + 1];',
    '  const 名 = readdirSync(dest)[0];',
    '  let b = gunzipSync(readFileSync(join(dest, 名)));',
    '  b = b.subarray(0, b.length - 512);',
    '  writeFileSync(join(dest, 名), gzipSync(Buffer.from(b)));',
    '}',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { env: { WAYBILL_BUILD_NPM_CLI: 坏, WB_REAL_NPM: 真npm } });
  assert.notEqual(r.状态, 0);
  assert.match(r.输出, /结束标记/);
  assert.equal(existsSync(out), false);
});


// ── 第四验收轮新增：提交时点与一致性回滚（P1-01）、提交前/提交时的输出包复核（P1-02） ──

test("31 P1-01 清单提交后第一次读回 EBUSY → 有限重试后成功，清单与两包一致", () => {
  const 根 = 建临时("wb-31-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook31.mjs", [
    'let 次 = 0;',
    'fs.readFileSync = function (p, ...a) {',
    '  if (String(p).endsWith("manifest.json")) {',
    '    次 += 1;',
    '    if (次 === 1) { const e = new Error("EBUSY: resource busy or locked"); e.code = "EBUSY"; throw e; }',
    '  }',
    '  return 原读.call(this, p, ...a);',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.equal(r.状态, 0, r.输出);
  const m = 读清单(out);
  assert.equal(m.packages.length, 2);
  for (const pkg of m.packages) assert.equal(sha256(readFileSync(join(out, pkg.file))), pkg.sha256);
  assert.deepEqual(readdirSync(out).sort(), ["dsh-waybill-0.8.0-rc.1.tgz", "dsh-waybill-0.8.0.tgz", "manifest.json"]);
});

test("32 P1-01 清单提交后持续读取失败 → 失败但不制造空壳：清单与两个包全部保留", () => {
  const 根 = 建临时("wb-32-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook32.mjs", [
    'fs.readFileSync = function (p, ...a) {',
    '  if (String(p).endsWith("manifest.json")) { const e = new Error("EBUSY: always"); e.code = "EBUSY"; throw e; }',
    '  return 原读.call(this, p, ...a);',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  const m = 读清单(out);
  assert.equal(m.packages.length, 2);
  for (const pkg of m.packages) assert.equal(sha256(readFileSync(join(out, pkg.file))), pkg.sha256, "包必须与清单一致");
  assert.ok(existsSync(join(out, "manifest.json")), "清单必须保留（不得删包留空壳，也不得只剩壳）");
  assert.match(r.输出, /保留/);
});

test("33 P1-01 清单提交后被其他程序原地改写内容 → 失败；无法撤销清单 → 保留清单与两个包", () => {
  const 根 = 建临时("wb-33-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook33.mjs", [
    'fs.linkSync = function (from, to, ...a) {',
    '  const r = 原链.call(this, from, to, ...a);',
    '  if (String(to).endsWith("manifest.json")) 原写(to, "FOREIGN-MANIFEST\\n");',
    '  return r;',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  assert.equal(readFileSync(join(out, "manifest.json"), "utf8"), "FOREIGN-MANIFEST\n");
  assert.equal(existsSync(join(out, "dsh-waybill-0.8.0-rc.1.tgz")), true, "不能盲删两个包");
  assert.equal(existsSync(join(out, "dsh-waybill-0.8.0.tgz")), true, "不能盲删两个包");
  assert.match(r.输出, /保留|无法安全撤销/);
});

test("34 P1-01 清单提交后被换成另一个文件（归属无法确认）→ 失败；保留全部产物与现场", () => {
  const 根 = 建临时("wb-34-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook34.mjs", [
    'fs.linkSync = function (from, to, ...a) {',
    '  const r = 原链.call(this, from, to, ...a);',
    '  if (String(to).endsWith("manifest.json")) {',
    '    try { 原删(to); } catch {}',
    '    原写(to, "FOREIGN-MANIFEST\\n");',
    '  }',
    '  return r;',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  assert.match(r.输出, /身份异常|归属无法确认/);
  assert.equal(readFileSync(join(out, "manifest.json"), "utf8"), "FOREIGN-MANIFEST\n");
  assert.equal(existsSync(join(out, "dsh-waybill-0.8.0-rc.1.tgz")), true);
  assert.equal(existsSync(join(out, "dsh-waybill-0.8.0.tgz")), true);
});

test("35 P1-01 文件系统不支持安全提交（link 失败）→ 安全放弃，不留清单、清掉自己写的包", () => {
  const 根 = 建临时("wb-35-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook35.mjs", [
    'fs.linkSync = function () { const e = new Error("EPERM: operation not permitted"); e.code = "EPERM"; throw e; };',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  assert.match(r.输出, /link|安全放弃/);
  assert.equal(existsSync(join(out, "manifest.json")), false);
  if (existsSync(out)) assert.deepEqual(readdirSync(out), [], "不应残留自己写的包或临时文件");
});

test("37 P1-02 临时清单写完后、正式提交前试用包被改写 → 提交前复核失败，不生成清单", () => {
  const 根 = 建临时("wb-37-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook37.mjs", [
    'fs.writeFileSync = function (p, ...a) {',
    '  const r = 原写.call(this, p, ...a);',
    '  if (String(p).includes(".manifest-") && String(p).endsWith(".tmp") && !globalThis.__h) {',
    '    globalThis.__h = true;',
    '    原写(join(dirname(String(p)), "dsh-waybill-0.8.0-rc.1.tgz"), "TAMPERED BEFORE COMMIT\\n");',
    '  }',
    '  return r;',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  assert.match(r.输出, /内容被改动|不一致/);
  assert.equal(existsSync(join(out, "manifest.json")), false);
  assert.equal(readFileSync(join(out, "dsh-waybill-0.8.0-rc.1.tgz"), "utf8"), "TAMPERED BEFORE COMMIT\n", "外部改写的内容不得被删");
  assert.deepEqual(readdirSync(out), ["dsh-waybill-0.8.0-rc.1.tgz"], "自己的正式包与临时清单应被清掉");
});

test("38 P1-02 提交前正式包被改写 → 复核失败、无清单", () => {
  const 根 = 建临时("wb-38-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook38.mjs", [
    'fs.writeFileSync = function (p, ...a) {',
    '  const r = 原写.call(this, p, ...a);',
    '  if (String(p).includes(".manifest-") && String(p).endsWith(".tmp") && !globalThis.__h) {',
    '    globalThis.__h = true;',
    '    原写(join(dirname(String(p)), "dsh-waybill-0.8.0.tgz"), "TAMPERED RELEASE\\n");',
    '  }',
    '  return r;',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  assert.equal(existsSync(join(out, "manifest.json")), false);
  assert.equal(readFileSync(join(out, "dsh-waybill-0.8.0.tgz"), "utf8"), "TAMPERED RELEASE\n");
  assert.deepEqual(readdirSync(out), ["dsh-waybill-0.8.0.tgz"]);
});

test("39 P1-02 提交前试用包被删除 → 复核失败、无清单", () => {
  const 根 = 建临时("wb-39-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook39.mjs", [
    'fs.writeFileSync = function (p, ...a) {',
    '  const r = 原写.call(this, p, ...a);',
    '  if (String(p).includes(".manifest-") && String(p).endsWith(".tmp") && !globalThis.__h) {',
    '    globalThis.__h = true;',
    '    原删(join(dirname(String(p)), "dsh-waybill-0.8.0-rc.1.tgz"));',
    '  }',
    '  return r;',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  assert.equal(existsSync(join(out, "manifest.json")), false);
  assert.ok(!existsSync(out) || readdirSync(out).length === 0, "自己的正式包与临时清单应被清掉，被删的试用包不复原");
});

test("40 P1-02 提交（linkSync）时试用包被改写 → 提交后一致性检查失败并撤销清单，外部改写文件保留", () => {
  const 根 = 建临时("wb-40-");
  const out = join(根, "out");
  const 预载 = 建预载(根, "hook40.mjs", [
    'fs.linkSync = function (from, to, ...a) {',
    '  const r = 原链.call(this, from, to, ...a);',
    '  if (String(to).endsWith("manifest.json")) 原写(join(dirname(String(to)), "dsh-waybill-0.8.0-rc.1.tgz"), "TAMPERED AFTER LINK\\n");',
    '  return r;',
    '};',
  ]);
  const r = 跑构建(["--rc", "1", "--out", out], { 预载 });
  assert.notEqual(r.状态, 0);
  assert.equal(existsSync(join(out, "manifest.json")), false, "提交后一致性失败必须撤销自己的清单");
  assert.equal(readFileSync(join(out, "dsh-waybill-0.8.0-rc.1.tgz"), "utf8"), "TAMPERED AFTER LINK\n", "外部改写内容保留");
  assert.deepEqual(readdirSync(out), ["dsh-waybill-0.8.0-rc.1.tgz"]);
});

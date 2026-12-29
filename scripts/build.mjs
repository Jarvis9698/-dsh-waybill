#!/usr/bin/env node
/**
 * dsh-waybill 离线双版本构建（发布准备 A/B/C 批）。
 *
 * 用法：
 *   preview（默认）：node scripts/build.mjs [--mode preview] --rc <RC序号> --out <仓库外的新绝对目录>
 *   candidate：     node scripts/build.mjs --mode candidate --commit <40位提交号> --preview-sha256 <64位预览清单摘要> --rc <RC序号> --out <仓库外的新绝对目录>
 *
 * 依据 docs/双构建与试用统计.md 第 2、4 节：
 *   - 从同一份输入快照（白名单 25 个文件 + 试用采集器）在独立临时目录生成两个 staging 目录；
 *   - 只把试用包临时 package.json 的 version 换成 <基础版本>-rc.<RC序号>，并换上真实试用采集器；
 *   - 在 staging 内 npm pack --offline --ignore-scripts（不联网、不装、不发布、不跑生命周期脚本）；
 *   - 解析实际 tgz：路径、类型、重复项、内容 SHA-256、两包差异、版本/入口一致性、实际加载能力；
 *   - 两包共用同一套打包、校验、加载与统计角色验证流程；清单统一由 生成清单()/序列化清单() 产出；
 *   - preview：输出 manifestFormat=2 / mode=preview / eligibleForTrial=false（允许脏工作区）；
 *   - candidate：要求 干净提交 + 注释标签 refs/tags/v<基础版本>-rc.<RC序号> + 受审输入与提交原始 blob 逐字节一致，
 *     并先在内存中复现与 preview 完全一致的格式 2 清单，其 SHA-256 必须匹配 --preview-sha256；
 *     最终清单为 manifestFormat=3 / mode=candidate / eligibleForTrial=true，并带 candidate 对象。
 *   - 全部核验通过后才把两个包和 manifest.json 写进输出目录（manifest.json 最后原子提交）。
 *
 * 约束：只读仓库输入与 Git 引用（--no-optional-locks / --no-replace-objects，禁止重定向环境变量）；
 * 不在仓库里写任何文件、不创建分支/标签/提交；失败非零退出、不留下有效清单；只清理本次创建的临时内容。
 * 测试可用环境变量 WAYBILL_BUILD_NPM_CLI 指定 npm-cli.js 的路径（默认用与当前 node 一起安装的 npm）。
 */
import { deepStrictEqual } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse as 解析路径, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { 读tgz } from "./build-tar.mjs";

const 脚本目录 = dirname(fileURLToPath(import.meta.url));
const 仓库根 = dirname(脚本目录);
/** 包内文件白名单（按路径排序；预期清单变更须评审）。 */
const 白名单 = ["LICENSE", "README.md", "cordis.patch.yml", "lib/atomic.js", "lib/client-identity.js", "lib/client.js", "lib/coordinator.js", "lib/identity-host.js", "lib/identity-panel.js", "lib/index.js", "lib/panel-access.js", "lib/panel-admission.js", "lib/panel-approval.js", "lib/panel-delivery.js", "lib/panel-dialog.js", "lib/panel-host.js", "lib/panel-invitations.js", "lib/panel-reservations.js", "lib/panel-setup.js", "lib/panel-targets.js", "lib/panel.js", "lib/public-invitations.js", "lib/service-identity.js", "lib/trial-stats.js", "package.json"];
/** 试用统计采集器源文件：只进试用包（替换 lib/trial-stats.js），原路径不打包。 */
const 试用采集器相对 = "trial/trial-stats.js";
/** 两包允许的差异文件（除 package.json 的 version 字段外，只允许统计模块不同）。 */
const 允许差异 = new Set(["package.json", "lib/trial-stats.js"]);
const 客户端相对 = "client/it_master.py";
/** 受审的正式版统计空实现（lib/trial-stats.js）的稳定摘要：正式实现必须逐字节等于它，否则拒绝构建。 */
const 受审空实现摘要 = "56ab0dd68e549014c1b802043b287bd6500a9a5315d08c2d5d33ccd0525af355";

class 构建错误 extends Error {}
const 失败 = (消息) => { throw new 构建错误(消息); };
const sha256 = (内容) => createHash("sha256").update(内容).digest("hex");
const 规范 = (p) => {
  let q = String(p).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") q = q.toLowerCase();
  return q;
};

// ── 参数 ─────────────────────────────────────────────────────
const 合法参数名 = new Set(["--rc", "--out", "--mode", "--commit", "--preview-sha256", "--codex"]);
const 接入包 = "lib/waybill-codex.pyz";
let 接入源;
function 解析参数(参数们) {
  const 值 = new Map();
  for (let i = 0; i < 参数们.length; i++) {
    const 项 = 参数们[i];
    if (!合法参数名.has(项)) 失败("未知参数或多余输入：" + 项);
    if (值.has(项)) 失败("参数重复：" + 项);
    if (i + 1 >= 参数们.length || String(参数们[i + 1]).startsWith("--")) 失败("参数缺少取值：" + 项);
    值.set(项, 参数们[++i]);
  }
  const 模式 = 值.has("--mode") ? 值.get("--mode") : "preview";
  if (模式 !== "preview" && 模式 !== "candidate") 失败("未知构建模式：" + JSON.stringify(模式) + "（只允许 preview、candidate）");
  if (!值.has("--rc")) 失败("缺少必填参数 --rc <RC 序号>");
  if (!值.has("--out")) 失败("缺少必填参数 --out <新的绝对输出目录>");
  const 结果 = { 模式, rc文本: 值.get("--rc"), out文本: 值.get("--out"), commit文本: null, 预览摘要文本: null };
  if (模式 === "preview") {
    if (值.has("--commit")) 失败("preview 模式不接受候选专用参数 --commit");
    if (值.has("--preview-sha256")) 失败("preview 模式不接受候选专用参数 --preview-sha256");
  } else {
    if (!值.has("--commit")) 失败("candidate 模式缺少必填参数 --commit <40 位完整提交号>");
    if (!值.has("--preview-sha256")) 失败("candidate 模式缺少必填参数 --preview-sha256 <64 位预览清单 SHA-256>");
    结果.commit文本 = 值.get("--commit");
    结果.预览摘要文本 = 值.get("--preview-sha256");
  }
  结果.codex = 值.get("--codex");
  return 结果;
}

/** 严格校验十六进制标识（固定长度、只含 0-9a-fA-F），统一转为小写。 */
function 校验十六进制标识(文本, 位长, 名) {
  if (typeof 文本 !== "string" || !new RegExp("^[0-9a-fA-F]{" + 位长 + "}$").test(文本)) {
    失败(名 + " 必须是 " + 位长 + " 位十六进制标识：" + JSON.stringify(文本));
  }
  return 文本.toLowerCase();
}

function 校验RC(文本) {
  if (!/^[1-9][0-9]*$/.test(文本)) 失败("RC 序号必须是无前导零的正整数：" + JSON.stringify(文本));
  const 值 = Number(文本);
  if (!Number.isSafeInteger(值)) 失败("RC 序号超出安全整数范围：" + 文本);
  return 值;
}

function 校验基础版本(文本) {
  if (typeof 文本 !== "string" || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(文本)) {
    失败("基础版本必须是稳定的三段数字版本：" + JSON.stringify(文本));
  }
  return 文本;
}

// ── 输入快照（只读） ──────────────────────────────────────────
/** 严格读仓库内一个常规输入：逐段查祖先目录（拒绝符号链接 / 目录联接），并核对真实路径归属。 */
function 读常规文件(相对, 标签) {
  const 段们 = String(相对).split("/");
  if (段们.some((x) => !x || x === "." || x === "..")) 失败(标签 + "路径非法：" + 相对);
  let 当前 = 仓库根;
  for (let i = 0; i < 段们.length; i++) {
    当前 = join(当前, 段们[i]);
    let st;
    try { st = lstatSync(当前); } catch { 失败("缺少必要文件：" + 相对); }
    if (st.isSymbolicLink()) 失败(标签 + "不能经过符号链接或目录联接：" + 相对);
    if (i < 段们.length - 1) {
      if (!st.isDirectory()) 失败(标签 + "的上级不是目录：" + 相对);
    } else if (!st.isFile()) {
      失败(标签 + "不是常规文件：" + 相对);
    }
  }
  let 真;
  try { 真 = realpathSync.native(当前); } catch { 失败(标签 + "无法解析真实路径：" + 相对); }
  let 仓真;
  try { 仓真 = realpathSync.native(仓库根); } catch { 失败("无法解析仓库根的真实路径"); }
  const 期望真 = join(仓真, ...段们);
  if (规范(真) !== 规范(期望真)) 失败(标签 + "的真实路径不在仓库内的预期位置：" + 相对);
  let 内容;
  try { 内容 = readFileSync(当前); } catch (e) { 失败("读取失败：" + 相对 + "：" + (e?.message ?? e)); }
  return { 内容, 字节数: 内容.length, sha256: sha256(内容) };
}

// 离线组件是外部二进制输入。只接受插件代码中逐字节固定的版本，不信任旁边的清单。
function 核对组件(表) {
  const 文本 = 表.get("lib/identity-panel.js").内容.toString("utf8");
  const 固定 = [...文本.matchAll(/^const 配套摘要 = "([a-f0-9]{64})";\r?$/gm)];
  if (固定.length !== 1 || 表.get(接入包)?.sha256 !== 固定[0][1]) 失败("Codex 接入包与插件核准摘要不符");
}

function 读快照() {
  const 表 = new Map();
  for (const 相对 of 白名单) {
    if (相对 !== 接入包) { 表.set(相对, 读常规文件(相对, "输入文件")); continue; }
    const st = lstatSync(接入源);
    if (!st.isFile() || st.nlink !== 1 || st.size > 32 * 1024 * 1024 ||
        规范(realpathSync.native(接入源)) !== 规范(接入源)) 失败("Codex 接入包路径或文件异常");
    const 内容 = readFileSync(接入源);
    表.set(相对, { 内容, 字节数: 内容.length, sha256: sha256(内容) });
  }
  if (接入源) 核对组件(表);
  表.set(试用采集器相对, 读常规文件(试用采集器相对, "试用统计采集器"));
  return 表;
}

// ── Git 信息（只读） ─────────────────────────────────────────
const git只读环境 = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" });
const git只读参数 = (参数) => ["--no-replace-objects", "--no-optional-locks", ...参数];
function 跑git(参数) {
  // 只读：--no-optional-locks + GIT_OPTIONAL_LOCKS=0，避免 git status 刷新 .git/index；
  // --no-replace-objects + GIT_NO_REPLACE_OBJECTS=1，禁用替换对象（防止被替换对象伪造 HEAD/标签/blob）
  const r = spawnSync("git", git只读参数(参数), { cwd: 仓库根, encoding: "utf8", env: git只读环境() });
  if (r.error) 失败("无法执行 git：" + (r.error.message || String(r.error)));
  if (r.status !== 0) 失败("git " + 参数.join(" ") + " 失败：" + String(r.stderr || r.stdout || "").trim().slice(0, 200));
  return String(r.stdout ?? "");
}
function 跑git原始(参数) {
  const r = spawnSync("git", git只读参数(参数), { cwd: 仓库根, env: git只读环境(), maxBuffer: 128 * 1024 * 1024 });
  if (r.error) 失败("无法执行 git：" + (r.error.message || String(r.error)));
  if (r.status !== 0) 失败("git " + 参数.join(" ") + " 失败：" + String(r.stderr ?? "").toString().trim().slice(0, 200));
  if (Buffer.isBuffer(r.stdout)) return r.stdout;
  return Buffer.from(String(r.stdout ?? ""), "utf8");
}
function 跑git试(参数) {
  const r = spawnSync("git", git只读参数(参数), { cwd: 仓库根, encoding: "utf8", env: git只读环境(), maxBuffer: 32 * 1024 * 1024 });
  return { 状态: r.error ? -1 : (r.status ?? -1), 输出: String(r.stdout ?? ""), 错误: String(r.stderr ?? "") };
}

function 读git信息() {
  const head = 跑git(["rev-parse", "HEAD"]).trim();
  if (!/^[0-9a-f]{40}$/.test(head)) 失败("读不到 Git 完整 HEAD");
  const 状态 = 跑git(["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=normal"]);
  return { head, dirty: 状态.trim().length > 0 };
}

// ── 候选模式：Git 来源与受审输入原始 blob 校验（全部只读） ──────
/** 候选模式受审输入（按路径排序）：25 个白名单文件 + 试用采集器 + 客户端 + 本项目构建脚本。 */
const 受审输入们 = [...白名单, 试用采集器相对, 客户端相对, "scripts/build.mjs", "scripts/build-tar.mjs"].sort();
/** 会重定向仓库 / 工作树 / 索引 / 对象库定位或注入 Git 配置的环境变量：候选模式一律拒绝。 */
const 禁用Git重定向变量 = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_REPLACE_REF_BASE", "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
];
function 校验Git环境() {
  for (const 名 of 禁用Git重定向变量) {
    if (process.env[名] !== undefined && process.env[名] !== "") 失败("拒绝受重定向的 Git 环境变量：" + 名 + "（候选构建要求实际仓库、工作树与索引定位不被重定向）");
  }
}

/** 校验候选注释标签：必须存在、为 annotated tag、内部名称一致、直接指向 commit 且等于指定提交；返回标签对象 ID。 */
function 验证候选标签(标签名, commit) {
  const 引用 = "refs/tags/" + 标签名;
  // 精确完整引用查询：git show-ref --verify 只认 refs/... 的完整引用名，不做 rev-parse 的引用名自动展开
  // （rev-parse refs/tags/x 还会继续尝试 refs/tags/refs/tags/x 等其他位置，不能作为标签存在性证明）。
  const 存在 = 跑git试(["show-ref", "--verify", "--hash", 引用]);
  const oid = 存在.输出.trim();
  if (存在.状态 !== 0 || !/^[0-9a-f]{40}$/.test(oid)) {
    const 同名分支 = 跑git试(["show-ref", "--verify", "--hash", "refs/heads/" + 标签名]);
    const 提示 = 同名分支.状态 === 0 && /^[0-9a-f]{40}$/.test(同名分支.输出.trim()) ? "（仅有同名分支 refs/heads/" + 标签名 + "，同名分支不能替代候选标签）" : "";
    失败("候选标签缺失：" + 引用 + 提示);
  }
  const 类 = 跑git(["cat-file", "-t", oid]).trim();
  if (类 === "commit") 失败("候选标签是轻量标签，必须使用注释标签（annotated tag）：" + 引用);
  if (类 !== "tag") 失败("候选标签引用指向的对象类型异常（" + 类 + "）：" + 引用);
  const 正文 = 跑git(["cat-file", "tag", oid]);
  const 头 = 正文.split(/\r?\n\r?\n/)[0].split(/\r?\n/);
  const 取头 = (名) => { const 行 = 头.find((l) => l.startsWith(名 + " ")); return 行 ? 行.slice(名.length + 1).trim() : null; };
  const 对象 = 取头("object");
  const 类型 = 取头("type");
  const 内部名 = 取头("tag");
  if (内部名 !== 标签名) 失败("候选标签内部名称与预期不一致：" + JSON.stringify(内部名) + " ≠ " + JSON.stringify(标签名));
  if (类型 === "tag") 失败("拒绝嵌套标签（标签指向另一个标签对象）：" + 引用);
  if (类型 !== "commit") 失败("候选标签目标类型必须是 commit：" + JSON.stringify(类型));
  if (对象 !== commit) 失败("候选标签指向的提交与 --commit 不一致：" + String(对象));
  return { 标签名, 引用, tagObject: oid };
}

/** 列出指定提交里受审输入的树条目（一次 git 调用），核对每个条目都是普通文件 blob。 */
function 读提交树条目(commit) {
  const 树 = 跑git原始(["ls-tree", "-z", commit, "--", ...受审输入们]);
  const 表 = new Map();
  for (const 记 of 树.toString("utf8").split("\0")) {
    if (!记) continue;
    const 制表 = 记.indexOf("\t");
    if (制表 < 0) 失败("Git 树条目格式异常");
    const [模式, 类型, oid] = 记.slice(0, 制表).split(" ");
    const 路径 = 记.slice(制表 + 1);
    表.set(路径, { 模式, 类型, oid });
  }
  const 结果 = new Map();
  for (const 相对 of 受审输入们) {
    const 条 = 表.get(相对);
    if (!条) 失败("Git 树中找不到受审输入：" + 相对);
    if (条.类型 !== "blob") 失败("Git 树条目不是 blob 对象（" + String(条.类型) + "）：" + 相对);
    if (条.模式 !== "100644" && 条.模式 !== "100755") 失败("Git 树条目不是普通文件（模式 " + String(条.模式) + "）：" + 相对);
    if (!/^[0-9a-f]{40}$/.test(条.oid || "")) 失败("Git 树条目 OID 异常：" + 相对);
    结果.set(相对, 条.oid);
  }
  return 结果;
}

/** 用一次 git cat-file --batch 读取全部受审输入的原始 blob 字节（不走换行转换，不做文本解码）。 */
function 跑git批blob(oids) {
  const 唯一 = [...new Set(oids)];
  const 输入 = Buffer.from(唯一.map((x) => x + "\n").join(""), "ascii");
  const r = spawnSync("git", git只读参数(["cat-file", "--batch"]), { cwd: 仓库根, env: git只读环境(), input: 输入, maxBuffer: 256 * 1024 * 1024 });
  if (r.error) 失败("无法执行 git：" + (r.error.message || String(r.error)));
  if (r.status !== 0) 失败("git cat-file --batch 失败：" + String(r.stderr ?? "").toString().trim().slice(0, 200));
  const 出 = r.stdout;
  if (!Buffer.isBuffer(出)) 失败("git cat-file --batch 没有输出");
  const 表 = new Map();
  let 偏 = 0;
  for (const oid of 唯一) {
    const 换 = 出.indexOf(0x0a, 偏);
    if (换 < 0) 失败("git cat-file --batch 输出不完整");
    const 头 = 出.toString("latin1", 偏, 换).split(" ");
    if (头[0] !== oid) 失败("git cat-file --batch 回应顺序异常");
    if (头[1] !== "blob") 失败("Git 对象不是 blob：" + String(头[1]));
    const 大小 = Number(头[2]);
    const 起 = 换 + 1;
    if (!Number.isInteger(大小) || 大小 < 0 || 起 + 大小 > 出.length) 失败("git cat-file --batch 输出长度异常");
    表.set(oid, Buffer.from(出.subarray(起, 起 + 大小)));
    偏 = 起 + 大小 + 1;
  }
  return 表;
}

/**
 * 候选来源校验（在构建开始、提交清单前、提交后最终确认时各调用一次）：
 *  - 拒绝 Git 环境重定向；
 *  - 仓库根 == Git 工作树根；HEAD == --commit；暂存区/工作树/未跟踪全部干净；
 *  - 候选标签存在且为注释标签、内部名称一致、直接指向该提交；标签对象 ID 构建期间不得变化；
 *  - 29 个受审输入：磁盘（常规文件安全检查）== 指定提交的原始 blob 逐字节 == 用于打包的固定快照；构建期间不得变化。
 */
function 候选来源校验({ commit, 标签名, 对照, 快照, 标签对象 }) {
  校验Git环境();
  const 顶 = 跑git(["rev-parse", "--show-toplevel"]).trim();
  let 顶真, 仓真;
  try { 顶真 = realpathSync.native(顶); 仓真 = realpathSync.native(仓库根); } catch { 失败("无法解析 Git 工作树根的真实路径"); }
  if (规范(顶真) !== 规范(仓真)) 失败("脚本所在仓库根与实际 Git 工作树根不一致：" + 顶);
  const head = 跑git(["rev-parse", "HEAD"]).trim();
  if (!/^[0-9a-f]{40}$/.test(head)) 失败("读不到 Git 完整 HEAD");
  if (head !== commit) 失败("Git HEAD 与 --commit 不一致：HEAD " + head + " ≠ " + commit);
  const 脏 = 跑git(["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=normal"]);
  if (脏.trim().length > 0) 失败("候选构建要求暂存区、工作树和未跟踪文件全部干净（首个条目：" + 脏.trim().split(/\r?\n/)[0].slice(0, 80) + "）");
  const 标签 = 验证候选标签(标签名, commit);
  if (标签对象 && 标签.tagObject !== 标签对象) 失败("构建期间候选标签对象发生变化（引用被移动或替换）：" + 标签.引用);
  const 树OID = 读提交树条目(commit);
  const blob表 = 跑git批blob([...树OID.values()]);
  const 摘要 = new Map();
  for (const 相对 of 受审输入们) {
    const 盘 = 读常规文件(相对, "受审输入");
    const blob = blob表.get(树OID.get(相对));
    if (!blob || 盘.内容.length !== blob.length || !盘.内容.equals(blob)) 失败("实际输入与指定提交的原始 blob 不一致（含隐藏修改或换行差异）：" + 相对);
    if (快照 && 快照.has(相对) && 快照.get(相对).sha256 !== 盘.sha256) 失败("用于打包的固定快照与当前输入不一致：" + 相对);
    if (对照 && 对照.get(相对) !== 盘.sha256) 失败("构建期间受审输入发生变化：" + 相对);
    摘要.set(相对, 盘.sha256);
  }
  if (快照) for (const 相对 of 快照.keys()) {
    if (接入源 && 相对 === 接入包) {
      if (快照.get("lib/identity-panel.js").sha256 !== 摘要.get("lib/identity-panel.js")) 失败("Codex 核准来源不一致");
      核对组件(快照);
    } else if (!摘要.has(相对)) 失败("固定快照含有未经来源核对的输入：" + 相对);
  }
  return { commit, 标签名, tagObject: 标签.tagObject, 摘要 };
}

// ── 输出目录安全检查 ─────────────────────────────────────────
function 校验输出路径(out文本) {
  if (typeof out文本 !== "string" || out文本.trim() === "") 失败("--out 不能为空");
  if (out文本.includes("\0")) 失败("--out 含非法字符");
  if (!isAbsolute(out文本)) 失败("--out 必须是绝对路径：" + out文本);
  const out = resolve(out文本);
  const { root } = 解析路径(out);
  const 段们 = out.slice(root.length).split(/[\\/]+/).filter(Boolean);
  if (段们.length === 0) 失败("--out 不能是磁盘根目录：" + out文本);

  // 逐段检查已经存在的祖先：不允许符号链接 / 目录联接
  let 当前 = root;
  let 最深存在 = root;
  for (const 段 of 段们) {
    当前 = join(当前, 段);
    let st = null;
    try { st = lstatSync(当前); } catch { st = null; }
    if (!st) break;
    if (st.isSymbolicLink()) 失败("输出路径不能经过符号链接或目录联接：" + 当前);
    最深存在 = 当前;
  }
  let 已存在 = true;
  try { lstatSync(out); } catch { 已存在 = false; }
  if (已存在) 失败("输出目录或文件已存在，拒绝覆盖：" + out文本);

  // 真实路径不得落在仓库内部（防止经联接/链接绕回）
  const 仓库真 = 规范(realpathSync.native(仓库根));
  const 祖先真 = 规范(realpathSync.native(最深存在));
  const 尾 = out.slice(最深存在.length).split(/[\\/]+/).filter(Boolean);
  const 目标真 = 规范(join(祖先真, ...尾));
  if (目标真 === 仓库真 || 目标真.startsWith(仓库真 + "/")) 失败("输出目录不能位于仓库内部：" + out文本);
  return out;
}

// ── npm ─────────────────────────────────────────────────────
function 找npmCli() {
  const 候选 = [
    process.env.WAYBILL_BUILD_NPM_CLI,
    process.env.npm_execpath,
    join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
  ].filter((x) => typeof x === "string" && x.trim());
  for (const 路径 of 候选) {
    try { if (lstatSync(路径).isFile()) return 路径; } catch { /* 试下一个 */ }
  }
  失败("找不到 npm（可用环境变量 WAYBILL_BUILD_NPM_CLI 指定 npm-cli.js 路径）");
}

function 干净环境(缓存目录) {
  const 环境 = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase().startsWith("npm_config_")) continue;      // 不受本机 npm 配置影响
    环境[k] = v;
  }
  环境.npm_config_cache = 缓存目录;
  环境.npm_config_offline = "true";
  环境.npm_config_update_notifier = "false";
  环境.npm_config_fund = "false";
  环境.npm_config_audit = "false";
  return 环境;
}

function 读npm版本(npmCli, 缓存目录, 工作目录) {
  const r = spawnSync(process.execPath, [npmCli, "--version"], { cwd: 工作目录, env: 干净环境(缓存目录), encoding: "utf8" });
  if (r.status !== 0) 失败("读取 npm 版本失败：" + String(r.stderr || r.stdout || "").trim().slice(0, 200));
  const 版本 = String(r.stdout ?? "").trim();
  if (!/^[0-9]+\.[0-9]+\.[0-9]+/.test(版本)) 失败("npm 版本格式异常：" + JSON.stringify(版本));
  return 版本;
}

function 打包(npmCli, 暂存目录, 包输出目录, 缓存目录, 期望文件名, 角色) {
  const r = spawnSync(process.execPath,
    [npmCli, "pack", "--offline", "--ignore-scripts", "--json", "--loglevel=error", "--pack-destination", 包输出目录],
    { cwd: 暂存目录, env: 干净环境(缓存目录), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) 失败(角色 + " 打包执行失败：" + (r.error.message || String(r.error)));
  if (r.status !== 0) 失败(角色 + " npm pack 失败（退出码 " + r.status + "）：" + String(r.stderr || r.stdout || "").trim().slice(0, 300));
  let 信息;
  try { 信息 = JSON.parse(String(r.stdout ?? "")); } catch { 失败(角色 + " npm pack 输出无法解析"); }
  const 项 = Array.isArray(信息) ? 信息[0] : 信息;
  if (!项 || 项.filename !== 期望文件名) 失败(角色 + " npm pack 生成的文件名不符：" + JSON.stringify(项?.filename));
  const 文件们 = readdirSync(包输出目录);
  if (文件们.length !== 1 || 文件们[0] !== 期望文件名) 失败(角色 + " 打包输出目录内容异常：" + JSON.stringify(文件们));
  return join(包输出目录, 期望文件名);
}

// ── 临时 staging ─────────────────────────────────────────────
function 改版本文本(文本, 原版本, 新版本) {
  const 旧字 = JSON.stringify(原版本);
  const 新字 = JSON.stringify(新版本);
  const 正则 = /("version"\s*:\s*)("(?:[^"\\]|\\.)*")/;
  const m = 文本.match(正则);
  if (!m) 失败("package.json 里找不到 version 字段");
  if (m[2] !== 旧字) 失败("package.json 的 version 与根清单基础版本不一致");
  const 新文本 = 文本.replace(正则, (_, 头) => 头 + 新字);
  const 期望 = JSON.parse(文本);
  期望.version = 新版本;
  try { deepStrictEqual(JSON.parse(新文本), 期望); } catch { 失败("替换试用包版本时改到了别的字段"); }
  return Buffer.from(新文本, "utf8");
}

function 写暂存(目录, 快照, 基础版本, 新版本) {
  for (const 相对 of 白名单) {
    const 目标 = join(目录, ...相对.split("/"));
    mkdirSync(dirname(目标), { recursive: true });
    let 内容 = 快照.get(相对).内容;
    if (相对 === "lib/trial-stats.js" && 新版本) 内容 = 快照.get(试用采集器相对).内容;   // 试用包换真实采集器（正式包保持源码空实现）
    if (相对 === "package.json" && 新版本) 内容 = 改版本文本(内容.toString("utf8"), 基础版本, 新版本);
    writeFileSync(目标, 内容);
  }
}

// ── 实际包核验 ───────────────────────────────────────────────
function 核验包(角色, 包字节, 期望文件表, 期望版本, 基础清单) {
  if (!Buffer.isBuffer(包字节) || 包字节.length === 0) 失败(角色 + " 包内容为空或不可读");
  let 包;
  try { 包 = 读tgz(包字节); } catch (e) { 失败(角色 + " 包无法解析：" + (e?.message ?? e)); }
  const 见过 = new Set();
  const 内容们 = new Map();
  for (const 条 of 包.条目们) {
    if (条.类型 !== "file") 失败(角色 + " 包含非普通文件条目（" + 条.类型 + "）：" + 条.路径);
    if (!条.路径.startsWith("package/")) 失败(角色 + " 包内路径不在 package/ 下：" + 条.路径);
    const 相对 = 条.路径.slice("package/".length);
    if (相对.includes("\\") || 相对.startsWith("/") || 相对.split("/").some((s) => s === ".." || s === "." || s === "")) {
      失败(角色 + " 包内路径非法：" + 条.路径);
    }
    if (见过.has(相对)) 失败(角色 + " 包内出现重复条目：" + 相对);
    见过.add(相对);
    if (!白名单.includes(相对)) 失败(角色 + " 包内出现白名单外的文件：" + 相对);
    内容们.set(相对, 条.内容);
  }
  for (const 相对 of 白名单) if (!见过.has(相对)) 失败(角色 + " 包缺少文件：" + 相对);

  const 文件们 = [];
  for (const 相对 of 白名单) {
    const 内容 = 内容们.get(相对);
    const 实际 = sha256(内容);
    if (实际 !== 期望文件表.get(相对)) 失败(角色 + " 包内 " + 相对 + " 的内容与预期不一致（SHA-256 不同）");
    文件们.push({ path: 相对, bytes: 内容.length, sha256: 实际 });
  }
  let 清单;
  try { 清单 = JSON.parse(内容们.get("package.json").toString("utf8")); } catch { 失败(角色 + " 的 package.json 不是合法 JSON"); }
  if (清单.name !== 基础清单.name) 失败(角色 + " 包内插件名称被改动：" + JSON.stringify(清单.name));
  if (清单.version !== 期望版本) 失败(角色 + " 包内版本不符：" + JSON.stringify(清单.version) + " ≠ " + 期望版本);
  if (清单.main !== "./lib/index.js") 失败(角色 + " 包内入口不符：" + JSON.stringify(清单.main));
  if (!清单.exports || typeof 清单.exports !== "object" || 清单.exports["."]?.default !== "./lib/index.js") {
    失败(角色 + " 包内 exports 入口不符");
  }
  if (清单.dsh?.bundle?.patch !== "./cordis.patch.yml") 失败(角色 + " 包内 dsh.bundle.patch 不符");
  return { 文件们, 内容们, 清单 };
}

function 写解包(目录, 内容们) {
  for (const 相对 of 白名单) {
    const 目标 = join(目录, "package", ...相对.split("/"));
    mkdirSync(dirname(目标), { recursive: true });
    writeFileSync(目标, 内容们.get(相对));
  }
}

// ── 实际加载验证（用隔离 loader 把 @deepseek-ai/dsh-llm 指到桩，不碰 node_modules） ──
async function 加载验证(临时目录, 角色, 解包目录) {
  const 桩 = join(临时目录, "stub-dsh-llm.mjs");
  writeFileSync(桩, 'export const createUserMessage = (x) => ({ type: "user", content: [] });\nexport default { createUserMessage };\n');
  const 加载器 = join(临时目录, "loader.mjs");
  writeFileSync(加载器, 'export async function resolve(specifier, context, nextResolve) {\n'
    + '  if (specifier === "@deepseek-ai/dsh-llm") return { url: ' + JSON.stringify(pathToFileURL(桩).href) + ', shortCircuit: true };\n'
    + '  return nextResolve(specifier, context);\n}\n');
  if (!全局已注册) { register(pathToFileURL(加载器).href); 全局已注册 = true; }
  const 入口 = join(解包目录, "package", "lib", "index.js");
  let 模块;
  try { 模块 = await import(pathToFileURL(入口).href); } catch (e) { 失败(角色 + " 包无法加载：" + (e?.message ?? e)); }
  if (模块?.name !== "dsh-it-master") 失败(角色 + " 包加载结果异常（name）：" + JSON.stringify(模块?.name));
  if (!Array.isArray(模块.inject) || 模块.inject.join(",") !== "sessionController,sessions,tools") {
    失败(角色 + " 包加载结果异常（inject）");
  }
  if (typeof 模块.apply !== "function") 失败(角色 + " 包加载结果异常（apply 不是函数）");
  return { entry: "lib/index.js", exportName: 模块.name, inject: 模块.inject };
}
let 全局已注册 = false;

// ── 输出目录的独占归属与独占写入 ─────────────────────────────
/** 文件系统身份（dev + ino，NTFS 文件索引）：用来确认「还是不是当初那个对象」，路径可被替换但身份不会。 */
function 身份(路径) {
  let st;
  try { st = lstatSync(路径, { bigint: true }); } catch { return null; }
  if (st.isSymbolicLink()) return { 链接: true, dev: String(st.dev), ino: String(st.ino) };
  return { 链接: false, dev: String(st.dev), ino: String(st.ino), 是目录: st.isDirectory(), 是文件: st.isFile(), 字节: Number(st.size) };
}
const 同身份 = (a, b) => !!a && !!b && !a.链接 && !b.链接 && a.dev === b.dev && a.ino === b.ino;

/** 清理本次构建新建的父目录：只有身份没变且为空时才删（不递归、不动别人的文件）。 */
function 清理新建父们(新建父们) {
  for (const 项 of [...新建父们].reverse()) {
    const 现 = 身份(项.路径);
    if (!同身份(现, 项)) continue;
    try { rmdirSync(项.路径); } catch { /* 非空或已不在：保留 */ }
  }
}

/** 复核输出目录：普通目录（非链接）、真实路径 == 父真实路径 + 名字、不在仓库内，且身份仍是本次创建的那个。 */
function 复核输出目录(目的, 归属 = null) {
  let st;
  try { st = lstatSync(目的, { bigint: true }); } catch { 失败("输出目录不存在或已消失：" + 目的); }
  if (st.isSymbolicLink() || !st.isDirectory()) 失败("输出目录被替换成非目录或链接：" + 目的);
  if (归属 && !同身份({ 链接: false, dev: String(st.dev), ino: String(st.ino) }, 归属)) {
    失败("输出目录归属已变化（被移动、替换或换成联接）：" + 目的);
  }
  let 真, 父真;
  try { 真 = realpathSync.native(目的); 父真 = realpathSync.native(dirname(目的)); } catch { 失败("输出目录无法解析真实路径：" + 目的); }
  const 期望 = join(父真, basename(目的));
  if (规范(真) !== 规范(期望)) 失败("输出目录的真实位置异常（可能被目录联接替换）：" + 目的);
  let 仓真;
  try { 仓真 = realpathSync.native(仓库根); } catch { 失败("无法解析仓库根的真实路径"); }
  if (规范(真) === 规范(仓真) || 规范(真).startsWith(规范(仓真) + "/")) 失败("输出目录不能位于仓库内部：" + 目的);
  return { 真, dev: String(st.dev), ino: String(st.ino) };
}

/** 建输出目录：缺失的父目录可多级新建（记录身份）；最终目录必须由本次构建非递归独占创建。 */
function 创建输出目录(out) {
  const { root } = 解析路径(out);
  const 段们 = out.slice(root.length).split(/[\\/]+/).filter(Boolean);
  if (段们.length === 0) 失败("--out 不能是磁盘根目录");
  let 当前 = root;
  const 新建父们 = [];
  for (let i = 0; i < 段们.length - 1; i++) {
    当前 = join(当前, 段们[i]);
    let st = null;
    try { st = lstatSync(当前, { bigint: true }); } catch { st = null; }
    if (st) {
      if (st.isSymbolicLink()) 失败("输出路径不能经过符号链接或目录联接：" + 当前);
      if (!st.isDirectory()) 失败("输出路径的上级不是目录：" + 当前);
    } else {
      try { mkdirSync(当前); } catch (e) { 清理新建父们(新建父们); 失败("创建输出目录的上级失败：" + (e?.message ?? e)); }
      新建父们.push({ 路径: 当前, ...身份(当前) });
    }
  }
  const 目的 = join(当前, 段们[段们.length - 1]);
  try {
    mkdirSync(目的);                 // 非递归：已存在 / 被抢占 / 变成联接都会失败
  } catch (e) {
    if (e?.code === "EEXIST") 失败("输出目录已存在或被其他程序抢占，拒绝使用：" + out);
    清理新建父们(新建父们);
    失败("创建输出目录失败：" + (e?.message ?? e));
  }
  const 归属 = 身份(目的);
  try {
    if (!归属 || 归属.链接) 失败("输出目录刚创建就不可用：" + 目的);
    复核输出目录(目的, 归属);
  } catch (e) {
    // 刚建出来就归属不对：只尝试删掉自己刚建的（非递归、身份一致才删）
    if (同身份(身份(目的), 归属)) { try { rmdirSync(目的); } catch { /* 不强行删 */ } }
    清理新建父们(新建父们);
    throw e;
  }
  return { 目的, 新建父们, 归属 };
}

/** 独占写文件（flag wx）：目标已存在就失败，绝不覆盖；返回写入后的文件身份。 */
function 独占写文件(路径, 内容) {
  try { writeFileSync(路径, 内容, { flag: "wx" }); }
  catch (e) {
    if (e?.code === "EEXIST") 失败("输出文件已存在（被占用），拒绝覆盖：" + basename(路径));
    失败("写入输出文件失败：" + (e?.message ?? e));
  }
  const 身 = 身份(路径);
  if (!身 || 身.链接 || !身.是文件) 失败("写入后文件身份异常：" + basename(路径));
  return 身;
}

/** 记录已创建文件（身份 + 摘要），清理时只按身份+内容双匹配才删。 */
function 记已写(列表, 路径, 身, 内容) {
  const 摘要 = sha256(内容);
  列表.push({ 路径, dev: 身.dev, ino: 身.ino, 摘要, 字节: Buffer.byteLength(内容) });
}

/** 安全清理：只决定删「身份一致且内容一致」的本次构建文件；其余保留现场。返回是否全部清干净。 */
/** 单个已写文件的安全删除：身份一致且内容摘要一致才删；否则保留现场并返回 false。 */
function 试着删除已写(项) {
  if (!项) return false;
  const 现 = 身份(项.路径);
  if (!同身份(现, 项) || !现.是文件) return false;                      // 已被移走/替换 → 不删
  let 内容;
  try { 内容 = readFileSync(项.路径); } catch { return false; }
  if (内容.length !== 项.字节 || sha256(内容) !== 项.摘要) return false;   // 内容被改 → 不删
  try { unlinkSync(项.路径); return true; } catch { return false; }
}

/** 同步小睡（重试间隔用，不引入异步）。 */
function 同步睡(毫秒) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 毫秒); } catch { /* 忽略 */ }
}

/** 有限重试读取：一次性 EBUSY/EAGAIN 之类的瞬时故障可重试几次；持续故障照常失败。 */
function 读文件重试(路径, 次数 = 4, 间隔毫秒 = 25) {
  let 最后;
  for (let i = 0; i < 次数; i++) {
    try { return readFileSync(路径); }
    catch (e) {
      最后 = e;
      const 码 = e?.code;
      if (码 !== "EBUSY" && 码 !== "EAGAIN" && 码 !== "EACCES" && 码 !== "EPERM") break;
      if (i < 次数 - 1) 同步睡(间隔毫秒);
    }
  }
  throw 最后;
}

// ── 统计模块角色独立验证（P0-3）────────────────────────────────
const 延迟 = (毫秒) => new Promise((r) => setTimeout(r, 毫秒));

async function 取模块(路径) {
  try { return await import(pathToFileURL(路径).href + "?t=" + Date.now() + Math.random()); }
  catch (e) { 失败("统计模块无法导入：" + basename(路径) + "：" + (e?.message ?? e)); }
}

/** 在隔离的临时用户目录里验证一个统计模块的行为：空实现不得有任何落盘；采集器必须能写出白名单事件。 */
async function 验证统计行为(模, 选项, 家, 标签, 要求采集) {
  if (!模 || typeof 模.建统计 !== "function") 失败(标签 + "：缺 建统计 接口");
  if (typeof 模.统计实现 !== "string" || typeof 模.统计格式版本 !== "number") 失败(标签 + "：缺 统计实现/统计格式版本 标识");
  const 旧 = {};
  for (const k of ["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"]) { 旧[k] = process.env[k]; }
  旧.__保存 = 1;
  try {
    process.env.HOME = 家; process.env.USERPROFILE = 家;
    process.env.HOMEDRIVE = 家.slice(0, 2); process.env.HOMEPATH = 家.slice(2);
    if (homedir().toLowerCase() !== 家.toLowerCase()) 失败(标签 + "：临时用户目录没有生效（os.homedir() 未指向隔离目录）");
    const 警告 = [];
    const 句柄 = 模.建统计({
      队列: "构建验证队列-" + 标签, 会话: "构建验证会话-" + 标签, 禁区: [],
      记: (级, 文) => 警告.push(String(文)),
    });
    if (!句柄 || typeof 句柄.记录 !== "function" || typeof 句柄.关闭 !== "function" || typeof 句柄.是否启用 !== "function") {
      失败(标签 + "：统计句柄接口不完整");
    }
    if (typeof 句柄.确认环境 === "function") 句柄.确认环境();
    句柄.记录("受理", { 执行: "e-构建验证-1", 去重: "构建验证|1" });
    句柄.记录("投递", { 执行: "e-构建验证-1", 去重: "构建验证|2", 结果: "ok" });
    句柄.记录("提问拦截", { 执行: "e-构建验证-1" });
    const 统计根 = join(家, ".dsh-waybill-stats");
    const 扫文件 = () => {
      const 出 = [];
      if (!existsSync(统计根)) return 出;
      const 走 = (d) => {
        for (const 名 of readdirSync(d, { withFileTypes: true })) {
          const 子 = join(d, 名.name);
          if (名.isDirectory()) 走(子); else if (名.name.endsWith(".jsonl")) 出.push(子);
        }
      };
      走(统计根);
      return 出;
    };
    let 文件们 = [];
    for (let 试 = 0; 试 < 60; 试++) {
      await 延迟(25);
      文件们 = 扫文件();
      if (文件们.length > 0) break;
      if (!要求采集 && 试 >= 4) break;
    }
    const 最后启用 = 句柄.是否启用();
    const 已结束 = typeof 句柄.关闭 === "function" ? 句柄.关闭() : null;
    if (已结束 && typeof 已结束.then === "function") await 已结束;
    if (要求采集) {
      if (最后启用 !== true) 失败(标签 + "：采集器没有启用" + JSON.stringify(警告) + " home=" + 家);
      if (文件们.length === 0) 失败(标签 + "：采集器没有写出统计文件");
      const 全 = 文件们.map((f) => readFileSync(f, "utf8")).join("");
      if (!全.includes("\"event\":\"受理\"")) 失败(标签 + "：统计文件里缺 受理 事件");
    } else {
      if (最后启用 !== false) 失败(标签 + "：空实现竟然处于启用状态");
      if (文件们.length !== 0) 失败(标签 + "：空实现写出了统计文件");
      if (警告.length !== 0) 失败(标签 + "：空实现不应产生统计警告");
    }
  } finally {
    for (const k of ["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"]) {
      const v = 旧[k];
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

async function 校验统计角色(快照, 临时) {
  const 正式摘要 = 快照.get("lib/trial-stats.js").sha256;
  const 试用摘要 = 快照.get(试用采集器相对).sha256;
  if (正式摘要 !== 受审空实现摘要) 失败("正式统计实现不是受审空实现（摘要不符）：lib/trial-stats.js");
  if (正式摘要 === 试用摘要) 失败("两份统计实现不得相同");
  const 正式模 = await 取模块(join(仓库根, "lib", "trial-stats.js"));
  const 试用模 = await 取模块(join(仓库根, ...试用采集器相对.split("/")));
  if (正式模.统计实现 !== "none") 失败("正式统计实现必须声明为 none（受审空实现）");
  if (试用模.统计实现 !== "local-jsonl") 失败("试用统计实现必须声明为 local-jsonl");
  await 验证统计行为(正式模, null, join(临时, "role-home-release-src"), "正式实现(源码)", false);
  await 验证统计行为(试用模, null, join(临时, "role-home-trial-src"), "试用实现(源码)", true);
  mkdirSync(join(临时, "role-home-trial-src"), { recursive: true });
  mkdirSync(join(临时, "role-home-release-src"), { recursive: true });
  return { 正式: 正式模.统计实现, 试用: 试用模.统计实现 };
}

// ── 清单生成（preview 与 candidate 共用同一生成与序列化逻辑） ──
/** 生成清单对象：两种模式字段与顺序一致；仅 candidate 模式追加 candidate 对象并把格式/模式/资格置为 3/candidate/true。 */
function 生成清单({ 模式, 候选, git, npm版本, 基础版本, 试用版本, rc, 客户端, 快照, 产物, 源码角色 }) {
  const 是候选 = 模式 === "candidate";
  return {
    manifestFormat: 是候选 ? 3 : 2,
    mode: 模式,
    eligibleForTrial: 是候选,
    git: { head: git.head, dirty: git.dirty },
    node: process.version,
    npm: npm版本,
    baseVersion: 基础版本,
    rc,
    client: { path: 客户端相对, bytes: 客户端.字节数, sha256: 客户端.sha256 },
    inputs: [...白名单, 试用采集器相对].sort().map((相对) => ({ path: 相对, bytes: 快照.get(相对).字节数, sha256: 快照.get(相对).sha256 })),
    packages: 产物,
    differences: {
      filesCompared: 白名单.length,
      identicalFiles: 白名单.filter((p) => !允许差异.has(p)),
      differentFiles: ["package.json", "lib/trial-stats.js"],
      packageJsonFields: [{ field: "version", release: 基础版本, trial: 试用版本 }],
      statsModule: {
        path: "lib/trial-stats.js",
        release: 快照.get("lib/trial-stats.js").sha256,
        trial: 快照.get(试用采集器相对).sha256,
        verifiedImplementation: { release: 源码角色.正式, trial: 源码角色.试用 },
      },
    },
    ...(是候选 ? { candidate: 候选 } : {}),
  };
}
const 序列化清单 = (清单) => Buffer.from(JSON.stringify(清单, null, 2) + "\n", "utf8");

// ── 主流程 ───────────────────────────────────────────────────
async function main() {
  const { 模式, rc文本, out文本, commit文本, 预览摘要文本, codex } = 解析参数(process.argv.slice(2));
  if (codex !== undefined) {
    if (!isAbsolute(codex)) 失败("--codex 需要已构建客户端的绝对路径");
    接入源 = resolve(codex);
    白名单.push(接入包);
    白名单.sort();
    受审输入们.push(...["build", "desktop", "entry", "identity", "install", "mcp", "runtime", "worker"]
      .map(k => "client/waybill_" + k + ".py"));
    受审输入们.sort();
  }
  const 是候选 = 模式 === "candidate";
  const rc = 校验RC(rc文本);
  const out = 校验输出路径(out文本);
  let 指定提交 = null;
  let 期望预览摘要 = null;
  if (是候选) {
    校验Git环境();
    指定提交 = 校验十六进制标识(commit文本, 40, "--commit");
    期望预览摘要 = 校验十六进制标识(预览摘要文本, 64, "--preview-sha256");
  }

  const 快照 = 读快照();
  let 基础清单;
  try { 基础清单 = JSON.parse(快照.get("package.json").内容.toString("utf8")); } catch { 失败("根 package.json 不是合法 JSON"); }
  const 基础版本 = 校验基础版本(基础清单.version);
  if (typeof 基础清单.name !== "string" || !基础清单.name) 失败("根 package.json 缺少插件名称");
  const 客户端 = 读常规文件(客户端相对, "客户端");
  const git = 读git信息();

  const 试用版本 = 基础版本 + "-rc." + rc;
  const 试用文件名 = 基础清单.name + "-" + 试用版本 + ".tgz";
  const 正式文件名 = 基础清单.name + "-" + 基础版本 + ".tgz";
  const 标签名 = "v" + 基础版本 + "-rc." + rc;

  // 0a) 候选模式：构建开始时的来源校验（仓库根、HEAD、干净状态、注释标签、受审输入 vs 提交原始 blob）
  let 候选初 = null;
  if (是候选) 候选初 = 候选来源校验({ commit: 指定提交, 标签名, 对照: null, 快照, 标签对象: null });

  const npmCli = 找npmCli();
  const 临时 = mkdtempSync(join(tmpdir(), "dsh-waybill-build-"));
  mkdirSync(join(临时, "role-home-release-src"), { recursive: true });
  mkdirSync(join(临时, "role-home-trial-src"), { recursive: true });
  let 输出已创建 = false;
  let 输出已写 = false;
  let 新建父们 = [];
  let 目录归属 = null;
  let 清单已提交 = false;
  let 清单归属已确认 = false;
  let 正式清单路径 = null;
  const 已写文件们 = [];
  try {
    const 缓存目录 = join(临时, "npm-cache");
    mkdirSync(缓存目录, { recursive: true });
    const npm版本 = 读npm版本(npmCli, 缓存目录, 临时);

    // 0) 统计模块角色独立验证（源码层）：正式=受审空实现；试用=真实采集器；两份不得相同
    const 源码角色 = await 校验统计角色(快照, 临时);

    // 1) 两个 staging（同一份快照；试用包只改 version）
    const 暂存 = { trial: join(临时, "staging-trial"), release: join(临时, "staging-release") };
    写暂存(暂存.trial, 快照, 基础版本, 试用版本);
    写暂存(暂存.release, 快照, 基础版本, null);
    const 试用包目录 = join(临时, "pack-trial");
    const 正式包目录 = join(临时, "pack-release");
    mkdirSync(试用包目录, { recursive: true });
    mkdirSync(正式包目录, { recursive: true });

    // 2) npm pack（离线、忽略生命周期脚本）
    const 试用包路径 = 打包(npmCli, 暂存.trial, 试用包目录, 缓存目录, 试用文件名, "试用包");
    const 正式包路径 = 打包(npmCli, 暂存.release, 正式包目录, 缓存目录, 正式文件名, "正式包");

    // 3) 固定原始压缩包字节（此后不再从临时文件重读）：解压/解析/清单/加载/输出都只用这一份内存原件
    const 试用包字节 = readFileSync(试用包路径);
    const 正式包字节 = readFileSync(正式包路径);
    const 试用包摘要 = sha256(试用包字节);
    const 正式包摘要 = sha256(正式包字节);
    const 基础文件表 = new Map(白名单.map((p) => [p, 快照.get(p).sha256]));
    const 试用文件表 = new Map(基础文件表);
    试用文件表.set("package.json",
      sha256(改版本文本(快照.get("package.json").内容.toString("utf8"), 基础版本, 试用版本)));
    试用文件表.set("lib/trial-stats.js", 快照.get(试用采集器相对).sha256);   // 试用包的统计模块 == 真实采集器源文件
    const 试用验 = 核验包("试用包", 试用包字节, 试用文件表, 试用版本, 基础清单);
    const 正式验 = 核验包("正式包", 正式包字节, 基础文件表, 基础版本, 基础清单);

    // 4) 两包差异：除 package.json 完全相同；version 还原后深度一致
    for (const 相对 of 白名单) {
      if (允许差异.has(相对)) continue;
      if (!试用验.内容们.get(相对).equals(正式验.内容们.get(相对))) 失败("两包除版本与统计模块外内容不一致：" + 相对);
    }
    // 统计模块：正式包 == 源码空实现（逐字节）；试用包 == 真实采集器源文件（逐字节）
    if (!正式验.内容们.get("lib/trial-stats.js").equals(快照.get("lib/trial-stats.js").内容)) 失败("正式包的统计模块与源码空实现不一致");
    if (!试用验.内容们.get("lib/trial-stats.js").equals(快照.get(试用采集器相对).内容)) 失败("试用包的统计模块与真实采集器源文件不一致");
    const 还原 = JSON.parse(试用验.内容们.get("package.json").toString("utf8"));
    还原.version = 基础版本;
    try { deepStrictEqual(还原, 正式验.清单); } catch { 失败("把试用包 version 还原后与正式包清单不一致"); }
    try { deepStrictEqual(正式验.清单, 基础清单); } catch { 失败("正式包清单与源 package.json 深度不一致"); }

    // 5) 实际加载验证（从解包目录导入，解析来自包内）
    const 解包 = { trial: join(临时, "unpacked-trial"), release: join(临时, "unpacked-release") };
    写解包(解包.trial, 试用验.内容们);
    写解包(解包.release, 正式验.内容们);
    const 试用加载 = await 加载验证(临时, "试用包", 解包.trial);
    const 正式加载 = await 加载验证(临时, "正式包", 解包.release);

    // 5b) 解包后实际统计模块的角色与行为（正式包：隔离用户目录下零副作用；试用包：能写出统计）
    for (const d of ["pkg-release", "pkg-trial"]) mkdirSync(join(临时, "role-home-" + d), { recursive: true });
    const 解包正式模 = await 取模块(join(解包.release, "package", "lib", "trial-stats.js"));
    const 解包试用模 = await 取模块(join(解包.trial, "package", "lib", "trial-stats.js"));
    if (解包正式模.统计实现 !== "none") 失败("正式包里统计模块不是 none（受审空实现）");
    if (解包试用模.统计实现 !== "local-jsonl") 失败("试用包里统计模块不是 local-jsonl（真实采集器）");
    await 验证统计行为(解包正式模, null, join(临时, "role-home-pkg-release"), "正式包(解包)", false);
    await 验证统计行为(解包试用模, null, join(临时, "role-home-pkg-trial"), "试用包(解包)", true);
    const 角色结论 = { release: { statsEnabled: false, statsRole: "noop" }, trial: { statsEnabled: true, statsRole: "collector" } };

    // 6) 构建前后复核：输入、客户端、Git 状态（任何变化都丢弃本次结论）
    const 后快照 = 读快照();
    for (const 相对 of [...白名单, 试用采集器相对]) if (后快照.get(相对).sha256 !== 快照.get(相对).sha256) 失败("构建期间输入文件发生变化：" + 相对);
    const 后客户端 = 读常规文件(客户端相对, "客户端");
    if (后客户端.sha256 !== 客户端.sha256 || 后客户端.字节数 !== 客户端.字节数) 失败("构建期间客户端发生变化：" + 客户端相对);
    const 后git = 读git信息();
    if (后git.head !== git.head) 失败("构建期间 Git HEAD 发生变化");
    if (后git.dirty !== git.dirty) 失败("构建期间工作区变更状态发生变化");

    // 7) 全部核验通过 → 独占创建输出目录（记录目录身份）→ 每次写入前复核身份 → 独占写包 → 最后安全提交清单
    const 输出 = 创建输出目录(out);
    输出已创建 = true;
    新建父们 = 输出.新建父们;
    const 归属 = 输出.归属;
    目录归属 = 归属;

    复核输出目录(out, 归属);
    const 试写身 = 独占写文件(join(out, 试用文件名), 试用包字节);
    记已写(已写文件们, join(out, 试用文件名), 试写身, 试用包字节);
    复核输出目录(out, 归属);
    const 正写身 = 独占写文件(join(out, 正式文件名), 正式包字节);
    记已写(已写文件们, join(out, 正式文件名), 正写身, 正式包字节);
    复核输出目录(out, 归属);

    // 读回实际交付的文件：必须与固定的已核验字节/摘要完全一致（否则拒绝）
    const 读回校验 = (文件, 期望字节, 期望摘要) => {
      const 现 = 身份(join(out, 文件));
      if (!现 || 现.链接 || !现.是文件) 失败("输出文件 " + 文件 + " 已被替换或不存在");
      const 内容 = readFileSync(join(out, 文件));
      if (内容.length !== 期望字节.length || sha256(内容) !== 期望摘要) 失败("写出的 " + 文件 + " 与已核验的原始包内容不一致");
      return 内容.length;
    };
    const 试用字节数 = 读回校验(试用文件名, 试用包字节, 试用包摘要);
    const 正式字节数 = 读回校验(正式文件名, 正式包字节, 正式包摘要);
    const 包信息 = (角色, 文件, 版本, 字节数, 摘要, 验, 加载) => ({
      role: 角色, file: 文件, version: 版本, bytes: 字节数, sha256: 摘要,
      statsEnabled: 角色结论[角色].statsEnabled,
      statsRole: 角色结论[角色].statsRole,
      files: 验.文件们, loadCheck: 加载,
    });
    const 产物 = [
      包信息("trial", 试用文件名, 试用版本, 试用字节数, 试用包摘要, 试用验, 试用加载),
      包信息("release", 正式文件名, 基础版本, 正式字节数, 正式包摘要, 正式验, 正式加载),
    ];
    // 清单统一由 生成清单()/序列化清单() 产出：预览格式 2 清单在两种模式下都先（在内存里）生成同一份。
    // candidate 先用这份格式 2 预览清单的原始字节 SHA-256 与 --preview-sha256 比对（不读取任何旧预览目录）；
    // 比对通过后，最终清单才换成格式 3（mode=candidate / eligibleForTrial=true / candidate 对象）。
    const 清单共用 = { git, npm版本, 基础版本, 试用版本, rc, 客户端, 快照, 产物, 源码角色 };
    const 预览清单 = 生成清单({ ...清单共用, 模式: "preview", 候选: null });
    const 预览字节 = 序列化清单(预览清单);
    const 预览摘要 = sha256(预览字节);
    let 新清单文本;
    if (是候选) {
      if (预览摘要 !== 期望预览摘要) {
        失败("预览摘要不匹配：本次构建对应的格式 2 预览清单 SHA-256 为 " + 预览摘要 + "，与 --preview-sha256 " + 期望预览摘要 + " 不一致");
      }
      const 候选清单 = 生成清单({
        ...清单共用, 模式: "candidate",
        候选: { tag: 标签名, tagObject: 候选初.tagObject, previewSha256: 期望预览摘要, trialFile: 试用文件名 },
      });
      新清单文本 = 序列化清单(候选清单).toString("utf8");
    } else {
      新清单文本 = 预览字节.toString("utf8");
    }
    // 最终输出文件的统一核验单元：身份 + 普通文件 + 字节 + SHA256 + 与已核验内存原件一致
    const 查输出文件 = (文件, 期望字节, 期望摘要, 记录身) => {
      const 现 = 身份(join(out, 文件));
      if (!现 || 现.链接 || !现.是文件) 失败("最终输出文件身份异常（缺失、被替换或非普通文件）：" + 文件);
      if (!同身份(现, 记录身)) 失败("最终输出文件已被替换（身份变化）：" + 文件);
      const 内容 = 读文件重试(join(out, 文件));
      if (内容.length !== 期望字节.length || sha256(内容) !== 期望摘要) 失败("最终输出包内容被改动：" + 文件);
      return 内容.length;
    };
    // 最终输出包的一次性核验：目录归属 + 两个包
    const 核验最终包 = () => {
      复核输出目录(out, 归属);
      查输出文件(试用文件名, 试用包字节, 试用包摘要, 试写身);
      查输出文件(正式文件名, 正式包字节, 正式包摘要, 正写身);
    };
    // 完整交付一致性核验：目录归属 + manifest.json（普通文件、身份 == 本次提交身份、内容/字节/SHA-256） + 两个包
    // 用于提交后一致性确认、以及候选阶段 C 耗时来源复核之后的最后一次核验（此后不再做任何耗时外部操作）
    const 核验交付物 = () => {
      复核输出目录(out, 归属);
      const 清现 = 身份(正式清单路径);
      if (!清现 || 清现.链接 || !清现.是文件) 失败("最终 manifest.json 身份异常（缺失、被替换或非普通文件）");
      if (!同身份(清现, 临写身)) 失败("最终 manifest.json 已被替换（身份变化）");
      const 清单读回 = 读文件重试(正式清单路径);
      if (清单读回.length !== 清单字节.length || sha256(清单读回) !== 清单摘要) 失败("manifest.json 提交后内容被改动");
      查输出文件(试用文件名, 试用包字节, 试用包摘要, 试写身);
      查输出文件(正式文件名, 正式包字节, 正式包摘要, 正写身);
    };

    // 清单：独占临时文件写全 → 复核归属 → 提交前再次核验两个最终包 →（候选：提交前来源复核）→ linkSync 原子提交 → 提交后一致性核验（候选：最终来源复核）
    // 提交时点 = linkSync(临时清单, manifest.json) 成功那一刻；提交后的任何失败都走「先撤销清单、再撤销包」的统一回滚。
    const 清单文本 = 新清单文本;
    const 清单字节 = Buffer.from(清单文本, "utf8");
    const 清单摘要 = sha256(清单字节);
    正式清单路径 = join(out, "manifest.json");
    const 临时清单 = join(out, ".manifest-" + randomUUID().slice(0, 12) + ".tmp");
    const 临写身 = 独占写文件(临时清单, 清单文本);
    记已写(已写文件们, 临时清单, 临写身, 清单文本);
    核验最终包();                                   // 临时清单准备好之后、正式提交之前的再次核验
    // 候选阶段 B：正式提交 manifest.json 之前，复核 HEAD、标签对象、干净状态与受审输入（含打包固定快照）
    if (是候选) 候选来源校验({ commit: 指定提交, 标签名, 对照: 候选初.摘要, 快照, 标签对象: 候选初.tagObject });
    try {
      linkSync(临时清单, 正式清单路径);
    } catch (e) {
      if (e?.code === "EEXIST") 失败("manifest.json 已存在（被其他程序创建），拒绝覆盖");
      失败("提交 manifest.json 失败（link 不可用或不支持，安全放弃）：" + (e?.code || e?.message || e));
    }
    清单已提交 = true;                               // ← 从这一刻起 manifest.json 可能已经存在
    const 清单身 = 身份(正式清单路径);
    if (!同身份(清单身, 临写身)) 失败("manifest.json 提交后身份异常（可能被其他程序替换）");
    清单归属已确认 = true;
    已写文件们.push({ 路径: 正式清单路径, dev: 临写身.dev, ino: 临写身.ino, 摘要: 清单摘要, 字节: 清单字节.length });

    // 提交后的最终一致性：目录归属 + manifest.json 身份/内容 + 两个实际包
    核验交付物();
    // 候选阶段 C：清单提交后最终一致性确认时，再复核一次来源（HEAD、标签对象、干净状态与受审输入；含 Git 等外部进程调用）
    if (是候选) 候选来源校验({ commit: 指定提交, 标签名, 对照: 候选初.摘要, 快照, 标签对象: 候选初.tagObject });
    // 阶段 C 是耗时复核，期间交付物仍可能被外部改写：在报告成功之前，再做一次完整交付一致性核验。
    // 这次核验之后不再安排任何 Git / npm 等外部进程操作，只做本地的临时清单名清理与输出。
    核验交付物();

    // 验证全部通过 → 删掉临时清单名（身份一致才删；删不掉也不影响已交付内容）
    const 临项 = 已写文件们.find((x) => x.路径 === 临时清单);
    if (临项 && 试着删除已写(临项)) 已写文件们.splice(已写文件们.indexOf(临项), 1);
    输出已写 = true;

    if (是候选) {
      console.log("双版本离线构建完成（candidate 候选包：manifestFormat=3、mode=candidate、eligibleForTrial=true（仅表示试用包满足构建准入，不代表已授权安装或发布）；statsEnabled 按包记录：试用包 true，正式包 false）");
      console.log("  候选标签 " + 标签名 + "  标签对象 " + 候选初.tagObject + "  预览摘要 " + 期望预览摘要);
    } else {
      console.log("双版本离线构建完成（preview 预览样包：manifestFormat=2、mode=preview、eligibleForTrial=false；statsEnabled 按包记录：试用包 true，正式包 false）");
    }
    for (const p of 产物) console.log("  " + p.role + "  " + p.file + "  " + p.bytes + " 字节  sha256 " + p.sha256 + "  statsEnabled=" + p.statsEnabled);
    console.log("  清单 manifest.json");
  } catch (e) {
    // 统一失败处理：提交前失败 → 撤自己写的文件；提交后失败 → 先安全撤销自己的 manifest，撤不掉就保留全部产物（绝不制造空壳清单）
    if (输出已创建 && !输出已写) {
      try {
        let 可继续清理 = true;
        if (清单已提交) {
          if (!清单归属已确认) {
            可继续清理 = false;
            process.stderr.write("提示：manifest.json 提交后归属无法确认，保留全部产物与现场\n");
          } else {
            const 项 = 已写文件们.find((x) => x.路径 === 正式清单路径);
            if (!试着删除已写(项)) {
              可继续清理 = false;
              process.stderr.write("提示：manifest.json 无法安全撤销（身份或内容不符），保留全部产物与现场\n");
            } else {
              已写文件们.splice(已写文件们.indexOf(项), 1);
            }
          }
        }
        if (可继续清理) {
          for (const 项 of [...已写文件们].reverse()) 试着删除已写(项);
          const 现 = 身份(out);
          if (同身份(现, 目录归属)) { try { rmdirSync(out); } catch { /* 非空（可能有别人的文件）→ 保留 */ } }
          清理新建父们(新建父们);
        }
      } catch (清理错) {
        process.stderr.write("警告：失败清理出错，保留现场：" + (清理错?.message ?? 清理错) + "\n");
      }
    }
    throw e;
  } finally {
    try { rmSync(临时, { recursive: true, force: true }); } catch { /* 忽略临时清理失败 */ }
  }
}




main().then(() => { process.exit(0); }).catch((e) => {
  const 消息 = e instanceof 构建错误 ? e.message : (e?.stack ?? String(e));
  process.stderr.write("构建失败：" + 消息 + "\n");
  process.exit(1);
});

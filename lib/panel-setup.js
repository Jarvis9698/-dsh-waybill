// RC.4 首次准备。仅处理管理入口，外部请求不能指定目录、库号、配置或运行角色。
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual as 相同 } from "node:util";
import { 取宿主登记表, 服务身份 } from "./panel-host.js";
import { 初始化个人面板, 核对个人面板, 核实旧库空闲 } from "./panel-reservations.js";

const id = "waybill-panel", name = "dsh-waybill";
const 默认 = { mode: "panel" };
const 本包 = fileURLToPath(new URL("..", import.meta.url));
const 摘要 = x => createHash("sha256").update(JSON.stringify(x)).digest("hex");
function 要求(条件, reason = "setup_unavailable") {
  if (!条件) throw Object.assign(new Error("首次准备条件不满足"), { reason });
}

// 不把拒绝访问、坏链接或无法确认的目录当作首次安装。
function 查看(path) {
  try { return lstatSync(path, { bigint: true }); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
}
function 身份(path, 文件 = false) {
  const s = 查看(path);
  要求(s && (文件 ? s.isFile() && s.nlink === 1n : s.isDirectory()) &&
    s.ino !== 0n && realpathSync.native(path) === path && resolve(path) === path);
  return [path, String(s.dev), String(s.ino)];
}
function 读(path) {
  身份(path, true);
  return readFileSync(path, "utf8");
}
function 子路径(root, path) {
  const r = relative(root, path);
  return !isAbsolute(r) && r !== ".." && !r.startsWith(".." + sep);
}
function 定位(p, 旧版 = false) {
  要求(p && typeof p.name === "string" && p.name.length > 0 && !/[\\/:\0]/.test(p.name) &&
    ![".", ".."].includes(p.name) && isAbsolute(p.home) && dirname(p.home) !== p.home &&
    p.dir === join(p.home, "profiles", p.name) && p.patchPath === join(p.dir, "cordis.patch.yml"));
  const data = join(p.home, "waybill"), profiles = join(data, 旧版 ? "profiles" : "profiles-v8"), parent = join(profiles, p.name);
  return { data, profiles, parent, state: join(parent, "state"), coord: join(data, "coord"),
    marker: join(parent, "setup.json"), proof: join(parent, "identity.json") };
}
function 位置摘要(d, config, request) {
  核对个人面板(config);
  要求(config.stateDir === d.state && config.coordDir === d.coord);
  return 摘要([request, config.mode, config.stateDir, config.coordDir, config.storeId, config.locationId,
    身份(d.parent), 身份(d.marker, true), 身份(join(d.state, "reservations.sqlite"), true)]);
}
function 读取依据(d, config) {
  const record = 读(d.marker), { request } = JSON.parse(record);
  要求(typeof request === "string" && /^[a-f0-9]{64}$/.test(request));
  要求(record === JSON.stringify({ request }));
  要求(读(d.proof) === JSON.stringify({ digest: 位置摘要(d, config, request) }));
  return request;
}

// 旧 profile 只提供升级提示。即使新目录残缺也不能退回旧库。
export function 是本代配置(ctx, config) {
  const p = ctx.get("profileContext");
  return !!p && config.stateDir === 定位(p).state;
}

export function 核验准备依据(ctx, config) {
  const p = ctx.get("profileContext");
  if (!p?.home) return;
  return 读取依据(定位(p), config);
}

function 旧现场(p, config) {
  const d = 定位(p, true);
  try {
    if (查看(d.profiles)) 身份(d.profiles);
    if (!查看(d.parent)) {
      要求(config.mode === "panel");
      return null;
    }
    // 只接受旧版自动准备的标准位置，不跟随配置中给出的自定义路径。
    const file = join(d.state, "reservations.sqlite");
    const ids = [身份(d.parent), 身份(d.state), 身份(file, true), 身份(d.marker, true), 身份(d.proof, true)];
    for (const suffix of ["-shm", "-wal"]) 要求(!查看(file + suffix));
    if (查看(file + "-journal")) 身份(file + "-journal", true);
    要求(!查看(join(d.parent, "identity-pin.json")));
    return { d, revision: 摘要([ids, String(查看(file).mtimeNs), 读(d.marker), 读(d.proof)]) };
  } catch { 要求(false, "setup_review"); }
}

async function 核实旧现场(旧, config, 工作) {
  if (!旧) return 工作(null);
  let 已核实 = false;
  try {
    return await 核实旧库空闲(旧.d.state, 旧.d.coord, async 原配置 => {
      要求(config.mode === "panel" || 相同(原配置, config));
      读取依据(旧.d, 原配置);
      已核实 = true;
      return 工作(原配置);
    });
  } catch (e) {
    if (已核实 || e?.reason === "setup_pending") throw e;
    要求(false, "setup_review");
  }
}

async function 宿主模块(p) {
  // 与当前启动器共用解析锚点，不从工作树或浏览器寻找依赖。
  const load = createRequire(p.installAnchor);
  const 模块 = 名 => import(pathToFileURL(load.resolve("@deepseek-ai/" + 名)).href);
  const [boot, { RETIRED_BUNDLES }] = await Promise.all([模块("dsh-app-boot"), 模块("dsh-official-bundles")]);
  要求(boot.getDshRuntimeVersion() === "0.3.0-rc.2" && RETIRED_BUNDLES instanceof Set);
  return { boot, RETIRED_BUNDLES };
}

// loadProfileDirectory 会执行旧版 bundle 迁移。预检只读清单和声明，锁内也先排除迁移。
function 读取来源(p, ce, api, config) {
  const { boot, RETIRED_BUNDLES } = api;
  要求(boot.resolveProfileDir(p.name, p.home) === p.dir &&
    ce.documentPath === p.patchPath && ce.homePatchPath === join(p.home, "cordis.patch.yml") &&
    Array.isArray(p.overlayPaths) && !p.overlayPaths.length);
  const 清单 = 读(join(p.dir, "package.json")), manifest = JSON.parse(清单);
  const 名单 = manifest.dsh?.profile?.bundles;
  const 旧 = "@deepseek-ai/dsh-cua-bundle";
  // 新装插件可由 HMR 加入，启动时的清单不一定已包含自己。其余 bundle 必须与宿主一致。
  要求(Array.isArray(名单) && 名单.includes(name) &&
    (相同(名单, p.startedBundles) || 相同(名单.filter(n => n !== name), p.startedBundles)) &&
    new Set(名单).size === 名单.length && !Object.hasOwn(manifest.dependencies ?? {}, 旧) &&
    名单.every(n => typeof n === "string" && !RETIRED_BUNDLES.has(n) && n !== 旧));
  const 插件 = [];
  const 豁免 = boot.readProfileVersionExemptions(p.dir);
  function 检查(rows) {
    for (const r of rows) {
      要求(r.id !== id);
      for (const x of r.insert ?? []) 要求(x.id !== id && !(x.name === name && x.config?.mode));
    }
  }
  for (const n of 名单) {
    const dir = boot.resolveBundleDir("dsh", n, p.installAnchor, p.dir);
    const pkg = boot.readProfileManifest("dsh", dir);
    // 与 loadProfileDirectory 的筛选一致，防止同步时顺带卸下其他插件。
    boot.assertBundlePlatform(pkg.dsh.bundle.platforms, process.platform);
    const issue = boot.evaluatePluginCompatibility(pkg, 豁免);
    要求(!issue || issue.exempted);
    const patches = boot.bundlePatchPaths(dir, pkg.dsh.bundle).flatMap(path => boot.loadOverlayPatches("dsh", path));
    if (n === name) {
      要求(realpathSync.native(dir) === resolve(本包) && 相同(patches, [{ insert: [{ id, name, config: 默认 }] }]));
    } else 检查(patches);
    插件.push({ patches, revision: 摘要([dir, pkg]) });
  }
  const 文件 = path => 查看(path) ? 读(path) : null;
  const profileText = 文件(p.patchPath), homeText = 文件(ce.homePatchPath);
  const patches = boot.loadOptionalPatches("dsh", p.patchPath) ?? [];
  const 覆盖 = { id, name, config };
  const 动态 = config.mode === "personal-panel";
  // 编辑器会把单键 __jsExpr 重写为 YAML 标签。不能让首次准备改变其他配置的语义。
  if (!动态 || config.stateDir !== 定位(p).state) 要求(!JSON.stringify(patches).includes('"__jsExpr":'));
  const 同名 = patches.filter(r => r.id === id);
  要求(相同(同名, 动态 ? [覆盖] : []));
  检查(patches.filter(r => r.id !== id));
  检查(boot.loadOptionalPatches("dsh", ce.homePatchPath) ?? []);
  const 全部 = boot.readProfilePatches("dsh", p, { layers: 插件, patches });
  const 行 = boot.composeEntries([全部]).filter(r => r.id === id);
  要求(行.length === 1 && 行[0].name === name && !行[0].disabled && 相同(行[0].config, config));
  return { patches, 全部, revision: 摘要([清单, 插件.map(x => x.revision), profileText, homeText, 全部,
    文件(join(p.dir, boot.PROFILE_COMPATIBILITY_FILENAME))]) };
}

const 需要 = ["configEditor", "webServer", "deviceHub", "connection", "sessionController", "tools",
  "sessions", "sessionQuery", "agents", "workspaceRegistry", "sessionProjections", "hmr"];
function 核实(ctx, p, api, config, d) {
  const 表 = 取宿主登记表(ctx);
  要求(表?.管理站.成员们.size === 1 && !表.管理站.已记冲突 &&
    !!表.个人入口 === (config.mode === "personal-panel" && config.stateDir === d.state));
  const 服务 = 需要.map(k => 服务身份(ctx.get(k)));
  const ce = 服务[0];
  要求(服务.every(Boolean) && typeof ctx.get("agents")?.get === "function" &&
    ["entries", "exclusive", "synchronize", "commit"].every(k => typeof ce[k] === "function"), "setup_host");
  const dirs = [身份(p.home), 身份(p.dir)];
  for (const path of [d.data, d.profiles, d.coord]) dirs.push(查看(path) ? 身份(path) : null);
  let 来源;
  try { 来源 = 读取来源(p, ce, api, config); }
  catch { 要求(false, "setup_profile"); }
  const rows = ce.entries().filter(x => x.options.name === name);
  const 入口 = rows.filter(x => x.options.id === id);
  要求(入口.length === 1 && 入口[0].fiber?.state === 2 && 相同(入口[0].options.config, config) &&
    入口[0] === ctx.fiber.entry && ctx.fiber.uid != null && 入口[0].fiber.uid === ctx.fiber.uid);
  // 拒绝在本次首次准备中顺便应用磁盘上未生效的其他变更。
  const include = 入口[0].parent.tree.ctx.fiber.entry;
  const base = new URL(".", include.options.config.path).href;
  要求(相同(include.options.config.patches, api.boot.prepareProfilePatches(ctx, 来源.全部, base, "dsh")), "setup_profile");
  要求(rows.length === 1 && !表.快照们.size, "setup_coordination");
  return { ce, 服务, entry: 入口[0], dirs, ...来源 };
}

function 首次条件(d, 创建前) {
  要求((!创建前 || !查看(d.parent)) && !查看(join(d.data, "personal-panel")) &&
    !查看(join(d.data, "personal-panel-rc2")), "setup_review");
  // 另一个 profile 或旧队列使用过的共享锁目录丢失时，不能重建空锁域。
  要求(查看(d.coord) || (!查看(d.profiles) && !查看(join(d.data, "profiles")) &&
    !查看(join(d.data, "queues"))), "setup_coordination");
  要求(!子路径(realpathSync.native(tmpdir()), d.data) &&
    !d.data.split(sep).some(part => part.toLowerCase() === "node_modules"), "setup_directory");
  // 登记为工作区不等于 Git 仓库。实际仓库仍不可建库，项目授权另按项目目录和工作树隔离。
  for (const path of [d.parent, d.coord]) {
    for (let dir = path; ; dir = dirname(dir)) {
      要求(!查看(join(dir, ".git")), "setup_git");
      if (dirname(dir) === dir) break;
    }
  }
}

function 创建目录(path) {
  mkdirSync(path, { mode: 0o700 });
  return 身份(path);
}

async function 提交(原, d, reviewId, 复核, 旧配置) {
  const { ce } = 原;
  await ce.exclusive(async () => {
    复核();
    const before = await ce.synchronize(原.entry);
    复核();
    要求(相同(before, 原.全部));
    const dirs = [...原.dirs];
    for (const [i, path] of [d.data, d.profiles].entries()) {
      if (!dirs[i + 2]) dirs[i + 2] = 创建目录(path);
    }
    const parent = 创建目录(d.parent);
    const request = 摘要(reviewId);
    const 记录 = JSON.stringify({ request });
    const 选项 = { flag: "wx", mode: 0o600, flush: true };
    writeFileSync(d.marker, 记录, 选项);
    const 标记 = 身份(d.marker, true);
    const 归档 = join(d.parent, "pre-0.8.json");
    if (旧配置) writeFileSync(归档, JSON.stringify(旧配置), 选项);
    if (!dirs[4]) dirs[4] = 创建目录(d.coord);
    function 仍在位() {
      复核(dirs);
      要求(相同(parent, 身份(d.parent)) && 相同(标记, 身份(d.marker, true)) && 读(d.marker) === 记录);
      if (旧配置) 要求(读(归档) === JSON.stringify(旧配置));
    }
    仍在位();
    const config = await 初始化个人面板(d.state, d.coord, 仍在位);
    仍在位();
    writeFileSync(d.proof, JSON.stringify({ digest: 位置摘要(d, config, request) }), 选项);
    await ce.commit(before, new Map([[id, config]]), doc => {
      仍在位();
      要求(读取依据(d, config) === request && 相同(doc.toJS(), 原.patches));
      const index = 原.patches.findIndex(row => row.id === id);
      if (index < 0) doc.add(doc.createNode({ id, name, config }));
      else {
        要求(旧配置 && 相同(原.patches[index], { id, name, config: 旧配置 }));
        doc.setIn([index, "config"], doc.createNode(config));
        要求(相同(doc.toJS(), 原.patches.map((row, i) => i === index ? { id, name, config } : row)));
      }
    });
  });
}

// 预览随路由销毁。只有同一浏览器登录可用原编号核对这一次切换，重启后只查当前状态。
export function 创建首次准备(ctx, config = 默认, 仅重置 = false) {
  const 预览 = new WeakMap();
  const 动态 = config.mode === "personal-panel" && !仅重置;
  return async function 操作(op, x, 登录, 路由, 在线) {
    try {
      const 原 = 预览.get(登录);
      const 确认 = op === "confirm";
      if (确认) {
        要求(!动态 && 原 && 原.reviewId === x.reviewId && 原.路由 === 路由, "setup_stale");
        预览.delete(登录);
        要求(!!原.旧 === (x.resetLegacy === true), "setup_stale");
      }
      const p = 服务身份(ctx.get("profileContext"));
      const d = 定位(p);
      const 表 = 取宿主登记表(ctx);
      const api = await 宿主模块(p).catch(() => 要求(false, "setup_host"));
      function 检查() {
        要求(在线(), "forbidden");
        要求(服务身份(ctx.get("profileContext")) === p && 相同(d, 定位(p)));
        return 核实(ctx, p, api, config, d);
      }
      if (确认) {
        function 复核(dirs) {
          要求(performance.now() < 原.deadline, "setup_stale");
          const 当前 = 检查();
          首次条件(d, !dirs);
          要求(相同(原.旧, 旧现场(p, config)), "setup_stale");
          要求(p === 原.profile && 当前.entry === 原.entry && 当前.revision === 原.revision &&
            当前.服务.every((s, i) => s === 原.服务[i]) && 相同(当前.dirs, dirs ?? 原.dirs), "setup_stale");
        }
        复核();
        表.准备关联 ??= new WeakMap();
        表.准备关联.set(登录, x.reviewId);
        await 核实旧现场(原.旧, config, 旧配置 => 提交(原, d, x.reviewId, 复核, 旧配置));
        return { ok: true, state: "verify" };
      }
      const 当前 = 检查();
      if (动态) {
        要求(op === "status", "setup_stale");
        核对个人面板(config);
        const request = 核验准备依据(ctx, config);
        if (x.reviewId) 要求(表.准备关联?.get(登录) === x.reviewId && request === 摘要(x.reviewId), "setup_stale");
        return { ok: true, state: 路由.客户端已挂载 ? "ready" : "limited" };
      }
      首次条件(d, true);
      要求(!x.reviewId, "setup_stale");
      const 旧 = 旧现场(p, config);
      return await 核实旧现场(旧, config, () => {
        if (op === "status") return { ok: true, state: 旧 ? "reset" : "available" };
        const reviewId = randomUUID();
        预览.set(登录, { ...当前, 旧, profile: p, 路由, reviewId, deadline: performance.now() + 60000 });
        return { ok: true, state: 旧 ? "confirm-reset" : "confirm", reviewId, confirmBy: Date.now() + 60000 };
      });
    } catch (e) {
      const reason = ["forbidden", "setup_coordination", "setup_review", "setup_stale", "setup_pending"].includes(e?.reason)
        ? e.reason : op === "confirm" ? "setup_review" :
          ["setup_host", "setup_profile", "setup_directory", "setup_git"].includes(e?.reason)
            ? e.reason : "setup_unavailable";
      return { ok: false, reason };
    }
  };
}

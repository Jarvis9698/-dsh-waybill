// 验收01。仅由受保护的浏览器测试在临时 profile 中使用，输入为独立构建的两份预览试用包。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { 读tgz } from "../scripts/build-tar.mjs";

const 摘要 = b => createHash("sha256").update(b).digest("hex");
// 两个序号仅用于区分隔离样包，未晋级候选。
const 来源 = [
  ["WAYBILL_TEST_08_OLD", "bd55611be21edf68ea443ab873800898deac2e8a2ea2ede048b97b52b7b81ddc",
    "051fe9adaa7e31d961de4bc3f3fd2d2db5146154dedb05c223be01e3edb44d89"],
  ["WAYBILL_TEST_08_NEW", "fe3edbefba28f07e66a1ab6cceadf308a08d77fbe57dc439f479502b61ca36cb",
    "b76f505ce54b76f2380921d17bb09e6ecad016e912cefc6f700d957bbec14ace"],
];
export function 装入(包, index) {
  const [key, digest, pyz] = 来源[index];
  assert.ok(isAbsolute(process.env[key]));
  const bytes = readFileSync(process.env[key]);
  assert.equal(摘要(bytes), digest, "未核准的同代预览包");
  assert.deepEqual(readdirSync(包), []);
  const { 条目们 } = 读tgz(bytes);
  assert.equal(条目们.length, 26);
  for (const { 路径, 类型, 内容 } of 条目们) {
    assert.equal(类型, "file");
    assert.match(路径, /^package\/(?:[A-Za-z0-9_-]+(?:\.[a-z]+)*|lib\/[a-z-]+\.(?:js|pyz))$/);
    const file = join(包, 路径.slice(8));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 内容, { flag: "wx" });
    assert.deepEqual(readFileSync(file), 内容);
  }
  assert.equal(JSON.parse(readFileSync(join(包, "package.json"))).version, "0.8.0-rc." + (index + 1));
  assert.equal(摘要(readFileSync(join(包, "lib/waybill-codex.pyz"))), pyz);
}

export async function 演练({ 安装, 场景, 样本, 包, 根, home, patchPath, 管理器, 条目, 复核, 请求, 设置, 结束 }) {
  const 核查 = 场景 === "B-同代核查";
  const 在途 = 核查 || 场景 === "B-同代在途", 已撤权 = 场景 === "B-同代撤权";
  const 数量 = 在途 ? 3 : 2;
  const { python, package: 来源文件 } = 安装;
  const local = dirname(来源文件), codex = join(local, "home");
  assert.match(local, /[\\/]waybill-ordinary-[a-z0-9_]+$/i);
  assert.equal(来源文件, join(local, "waybill-codex.pyz"));
  assert.ok(!readdirSync(local).includes("waybill-codex.pyz"), "不得由测试脚本代放客户端");
  process.env.LOCALAPPDATA = local;
  process.env.CODEX_HOME = process.env.USERPROFILE = codex;
  const config = 条目().options.config;
  assert.equal(config.mode, "personal-panel");
  const 记录 = join(home, "waybill", "profiles-v8", "web");
  const 快照 = () => [patchPath, ...["setup.json", "identity.json", "identity-pin.json"].map(x => join(记录, x))]
    .map(p => 摘要(readFileSync(p)));
  let count = 0;
  async function 替代确认() {
    const { 本机安装环境 } = await import(pathToFileURL(join(包, "lib/identity-panel.js")).href);
    本机安装环境.取得 = () => ({ python, 用户环境: { LOCALAPPDATA: local, USERPROFILE: codex, CODEX_HOME: codex },
      本人确认: x => {
        assert.deepEqual(x, { config: join(codex, "config.toml"), root: join(local, "Waybill-Codex"),
          store: config.storeId, existing: count >= 2, ...(count === 3 && { update: true }) });
        return ++count >= 2;
      } });
  }
  await 替代确认();
  const 切换 = once(process, "message");
  process.send({ staged: true });
  const [msg] = await Promise.race([切换, 结束]);
  assert.deepEqual(msg, { upgrade: true });
  assert.equal(count, 3);
  const 检查 = () => {
    assert.equal(样本.messages.length, 数量);
    assert.equal(样本.agent.status, 在途 ? "running" : "idle");
  };
  检查();
  const 基线 = 快照(), 前 = 条目().fiber;
  const 读表 = async () => (await (await 请求("grants/overview", "POST")).json()).bound;
  const [row] = await 读表();
  if (已撤权) assert.equal(row, undefined);
  else assert.equal(row.callCount, 数量);
  const 备用 = join(根, "next");
  mkdirSync(备用);
  装入(备用, 1);
  await 管理器.runExclusive(async () => {
    renameSync(包, join(根, "before"));
    renameSync(备用, 包);
    const r = await 管理器.reconcileProfile(["waybill-panel"]);
    assert.deepEqual([r.warnings, r.pending, r.restartReason], [[], [], undefined]);
  });
  assert.notEqual(条目().fiber, 前);
  const patches = [{ id: "waybill-panel", name: "dsh-waybill", config }];
  // 恢复出的占位会暂停该目标访问。仍能核对原绑定及计数，不能推断对话已空闲。
  await 复核(config, patches, 在途 ? { ...row, targetAvailable: false, title: "原对话暂不可核实" } : row);
  assert.equal((await 设置("status")).state, "ready");
  assert.deepEqual(快照(), 基线);
  assert.equal(!!(await (await 请求("overview")).json()).capabilities.pendingCleanup, 在途);
  检查();
  await 替代确认();
  const 收尾 = 核查 && once(process, "message");
  process.send({ loaded: true });
  if (核查) {
    const [msg] = await Promise.race([收尾, 结束]);
    assert.deepEqual(msg, { finish: true });
    检查();
    样本.agent.finish();
    assert.equal(样本.agent.status, "idle");
    assert.equal((await 读表())[0].targetAvailable, false, "原任务结束仍要核查");
    process.send({ finished: true });
  }
  await 结束;
  assert.equal(count, 4);
  assert.deepEqual(await 读表(), []);
  assert.deepEqual(快照(), 基线);
  assert.equal(样本.messages.length, 已撤权 ? 2 : 3);
  assert.equal(样本.agent.status, 在途 && !核查 ? "running" : "idle");
  if (在途 && !核查) 样本.agent.finish();
}

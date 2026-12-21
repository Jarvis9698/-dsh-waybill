// B 批九轮：清理临时硬链接前的身份查询失败不得被当作清理成功。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsmod from "node:fs";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 子脚本 = join(此处, "清理故障子进程.mjs");
const 崩溃子进程 = join(此处, "崩溃子进程.mjs");
const 临时们 = [];
test.after(() => { for (const d of 临时们) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });
const 今日 = () => new Date().toISOString().slice(0, 10);
const 统计根 = (家) => join(家, ".dsh-waybill-stats");
const 实例目录 = (家) => join(统计根(家), readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n)));
const 最新代 = (家) => {
  const 目录 = 实例目录(家);
  const 代 = readdirSync(目录).filter((n) => /^owner\.\d{8}\.json$/.test(n)).sort().pop();
  return { 目录, 路径: join(目录, 代), 文: JSON.parse(readFileSync(join(目录, 代), "utf8")) };
};
const 行们 = (家) => {
  const 出 = [];
  const 走 = (d) => { for (const x of readdirSync(d, { withFileTypes: true })) { const c = join(d, x.name); if (x.isDirectory()) 走(c); else if (x.name.endsWith(".jsonl")) 出.push(...readFileSync(c, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))); } };
  if (existsSync(统计根(家))) 走(统计根(家));
  return 出;
};
async function 用临时家(动作) {
  const 家 = mkdtempSync(join(tmpdir(), "wb-cleanfault-"));
  临时们.push(家);
  const 旧 = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH };
  process.env.HOME = 家; process.env.USERPROFILE = 家;
  process.env.HOMEDRIVE = 家.slice(0, 2); process.env.HOMEPATH = 家.slice(2);
  try {
    assert.equal(homedir().toLowerCase(), 家.toLowerCase());
    return await 动作(家);
  } finally { for (const [k, v] of Object.entries(旧)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
const 环境 = (家) => ({ ...process.env, HOME: 家, USERPROFILE: 家, HOMEDRIVE: 家.slice(0, 2), HOMEPATH: 家.slice(2) });
function 跑(家, 模式, 故障 = "", 队列 = "Q-清理", 会话 = "S-清理") {
  const r = spawnSync(process.execPath, [子脚本, 模式, 故障, 队列, 会话], { env: 环境(家), encoding: "utf8", timeout: 30000 });
  assert.equal(r.error?.code === "ETIMEDOUT", false, 模式 + " 子进程超时");
  assert.equal(r.status, 0, r.stderr.slice(0, 300));
  return JSON.parse(r.stdout);
}
function 跑崩溃子(家, 模式) {
  const r = spawnSync(process.execPath, [崩溃子进程, 模式], { env: 环境(家), encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0, r.stderr.slice(0, 300));
}

/** 断言「故障期间保留可靠新建意图、未消费去重键、临时硬链接仍在」。 */
function 断言故障态(家) {
  const 代 = 最新代(家);
  const d = 今日();
  assert.ok(代.文.files[d], "日文件已登记");
  assert.equal(代.文.files[d].bytes, 0);
  assert.ok(代.文.新建, "清理确认前新建意图必须保留");
  const 目标 = join(代.目录, "stats-" + d + ".jsonl");
  const 临 = join(代.目录, 代.文.新建.临时名);
  assert.ok(existsSync(临), "临时硬链接仍在");
  assert.equal(fsmod.statSync(临).nlink, 2);
  assert.equal(fsmod.statSync(目标).nlink, 2);
  assert.equal(fsmod.statSync(目标).size, 0);
  assert.equal(代.文.pending ?? null, null);
  assert.equal((代.文.seen ?? []).length, 0, "去重键未被消费");
  assert.equal(行们(家).length, 0, "事件未被提前记录");
  return { 目标, 临, 身份ino: String(fsmod.statSync(目标, { bigint: true }).ino) };
}

/** 断言「故障解除后恢复成功：意图清空、临时清掉、nlink=1、字节一致、重放只记一次」。 */
function 断言恢复态(家, 元, 期望行数 = 1) {
  const 代 = 最新代(家);
  const d = 今日();
  assert.equal(代.文.新建 ?? null, null, "新建意图已清空");
  assert.equal(fsmod.existsSync(元.临), false, "临时硬链接已清理");
  assert.equal(fsmod.statSync(元.目标).nlink, 1, "日文件 nlink=1");
  assert.equal(String(fsmod.statSync(元.目标, { bigint: true }).ino), 元.身份ino, "日文件身份保持");
  assert.equal(代.文.files[d].bytes, statSync(元.目标).size, "清单字节与文件一致");
  const 行 = 行们(家);
  assert.equal(行.length, 期望行数, "重放同一终态事件只记录一次：" + 行.length);
  assert.equal(行.filter((x) => x.event === "终态").length, 期望行数);
  assert.ok((代.文.seen ?? []).length >= 期望行数, "去重记录存在");
}

for (const 故障 of ["lstat:EIO", "lstat:EACCES", "lstat:EPERM"]) {
  test("F1 清理前最终身份查询一次性 " + 故障 + "：保留意图与去重键；两个全新进程重启先恢复、再重放仍只一条", async () => {
    await 用临时家(async (家) => {
      const 一 = 跑(家, "first", 故障);
      assert.equal(一.命中, true, "故障必须真正命中 day 临时文件的最终身份查询");
      assert.equal(一.启用, false, "查询异常不得当作清理成功");
      assert.ok(一.警告.some((x) => x.includes("已停用")), JSON.stringify(一.警告));
      const 元 = 断言故障态(家);
      // 故障解除后：全新进程 1 → 恢复 + 写入
      const 二 = 跑(家, "restart");
      assert.equal(二.启用, true, JSON.stringify(二.警告));
      assert.equal(二.命中, false);
      断言恢复态(家, 元, 1);
      // 全新进程 2 → 重放同一终态去重事件
      const 三 = 跑(家, "restart");
      assert.equal(三.启用, true, JSON.stringify(三.警告));
      断言恢复态(家, 元, 1);
    });
  });
}

test("F2 清理时 unlink 一次性 EPERM：同样保留意图；重启恢复", async () => {
  await 用临时家(async (家) => {
    const 一 = 跑(家, "first", "unlink:EPERM");
    assert.equal(一.命中, true, "故障必须真正命中 day 临时文件的 unlink");
    assert.equal(一.启用, false);
    const 元 = 断言故障态(家);
    const 二 = 跑(家, "restart");
    assert.equal(二.启用, true, JSON.stringify(二.警告));
    断言恢复态(家, 元, 1);
    const 三 = 跑(家, "restart");
    assert.equal(三.启用, true);
    断言恢复态(家, 元, 1);
  });
});

test("F3 无故障对照：正常新建一次成功，意图清空、nlink=1、字节一致、重放去重", async () => {
  await 用临时家(async (家) => {
    const 一 = 跑(家, "first");
    assert.equal(一.命中, false);
    assert.equal(一.启用, true, JSON.stringify(一.警告));
    const 代 = 最新代(家);
    assert.equal(代.文.新建 ?? null, null);
    const d = 今日();
    const 目标 = join(代.目录, "stats-" + d + ".jsonl");
    assert.equal(fsmod.statSync(目标).nlink, 1);
    assert.equal(代.文.files[d].bytes, statSync(目标).size);
    assert.equal(行们(家).length, 1);
    const 元 = { 目标, 临: join(代.目录, "day.none.tmp"), 身份ino: String(fsmod.statSync(目标, { bigint: true }).ino) };
    const 二 = 跑(家, "restart");
    assert.equal(二.启用, true);
    断言恢复态(家, 元, 1);
  });
});

test("F4 恢复新建路径（崩溃后就位未登记 → 对账新建）共用清理：清理阶段 unlink 一次性 EPERM 保留意图，重启恢复", async () => {
  await 用临时家(async (家) => {
    跑崩溃子(家, "after:3");                              // 意图已提交、尚未就位
    // 第二个真实进程走对账新建：登记后进入共用 新建收尾，命中清理阶段 unlink 故障
    const 一 = 跑(家, "first", "unlink:EPERM", "Q-崩溃", "S-崩溃");
    assert.equal(一.命中, true, "恢复路径的清理阶段 unlink 故障必须命中");
    assert.equal(一.启用, false);
    const 元 = 断言故障态(家);
    const 二 = 跑(家, "restart", "", "Q-崩溃", "S-崩溃");
    assert.equal(二.启用, true, JSON.stringify(二.警告));
    断言恢复态(家, 元, 1);
    const 三 = 跑(家, "restart", "", "Q-崩溃", "S-崩溃");
    assert.equal(三.启用, true);
    断言恢复态(家, 元, 1);
  });
});

test("F6 恢复新建路径的对账初查一次性 EIO：停用保留意图（未登记），重启重跑对账新建完成恢复", async () => {
  await 用临时家(async (家) => {
    跑崩溃子(家, "after:3");
    const 一 = 跑(家, "first", "lstat:EIO", "Q-崩溃", "S-崩溃");
    assert.equal(一.命中, true, "对账新建的初始身份查询必须命中故障");
    assert.equal(一.启用, false);
    const 代 = 最新代(家);
    const d = 今日();
    assert.ok(代.文.新建, "意图保留");
    assert.equal(代.文.files[d], undefined, "查询失败不得登记");
    const 临 = join(代.目录, 代.文.新建.临时名);
    assert.ok(existsSync(临));
    assert.equal(fsmod.statSync(临).nlink, 1);
    assert.equal(existsSync(join(代.目录, "stats-" + d + ".jsonl")), false, "未登记也未就位");
    assert.equal(行们(家).length, 0);
    const 二 = 跑(家, "restart", "", "Q-崩溃", "S-崩溃");
    assert.equal(二.启用, true, JSON.stringify(二.警告));
    const 目标 = join(代.目录, "stats-" + d + ".jsonl");
    assert.equal(fsmod.statSync(目标).nlink, 1);
    assert.equal(最新代(家).文.新建 ?? null, null);
    assert.equal(最新代(家).文.files[d].bytes, statSync(目标).size);
    assert.equal(行们(家).length, 1);
    const 元 = { 目标, 临, 身份ino: String(fsmod.statSync(目标, { bigint: true }).ino) };
    const 三 = 跑(家, "restart", "", "Q-崩溃", "S-崩溃");
    assert.equal(三.启用, true);
    断言恢复态(家, 元, 1);
  });
});

test("F5 故障与恢复全程不碰陌生文件（实例目录里的无关文件原样保留）", async () => {
  await 用临时家(async (家) => {
    const 一 = 跑(家, "first", "lstat:EACCES");
    assert.equal(一.命中, true);
    const 目录 = 实例目录(家);
    writeFileSync(join(目录, "stranger.txt"), "KEEP-ME\n");
    const 二 = 跑(家, "restart");
    assert.equal(二.启用, true, JSON.stringify(二.警告));
    assert.equal(readFileSync(join(目录, "stranger.txt"), "utf8"), "KEEP-ME\n");
    const 三 = 跑(家, "restart");
    assert.equal(三.启用, true);
    assert.equal(readFileSync(join(目录, "stranger.txt"), "utf8"), "KEEP-ME\n");
  });
});

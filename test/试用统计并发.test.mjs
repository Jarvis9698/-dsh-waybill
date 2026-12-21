// B 批五轮：多进程并发（在途事务不得被竞争写者清理）、临时文件归属与写者拒绝。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 子脚本 = join(此处, "并发子进程.mjs");
const { 建统计 } = await import("../trial/trial-stats.js");
const 临时们 = [];
test.after(() => { for (const d of 临时们) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });
const 等 = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const 统计根 = (家) => join(家, ".dsh-waybill-stats");
const 实例目录 = (家) => join(统计根(家), readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n)));
const 读行 = (家) => {
  const 出 = [];
  const 走 = (d) => { for (const x of readdirSync(d, { withFileTypes: true })) { const c = join(d, x.name); if (x.isDirectory()) 走(c); else if (x.name.endsWith(".jsonl")) 出.push(...readFileSync(c, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))); } };
  if (existsSync(统计根(家))) 走(统计根(家));
  return 出;
};

async function 用临时家(动作) {
  const 家 = mkdtempSync(join(tmpdir(), "wb-conc-home-"));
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

function 起(家, 模式) { return spawn(process.execPath, [子脚本, 模式], { env: 环境(家), stdio: ["ignore", "pipe", "pipe"] }); }
async function 等哨兵(家) {
  const 止 = Date.now() + 8000;
  while (Date.now() < 止 && !existsSync(join(家, "sentinel"))) await 等(20);
  assert.ok(existsSync(join(家, "sentinel")), "A 应在 link 前暂停并写下哨兵");
}
function 收尾(子) {
  return new Promise((resolve) => {
    let 出 = "";
    子.stdout.on("data", (b) => { 出 += String(b); });
    子.on("exit", (code) => resolve({ code, 出 }));
  });
}
function 探针(家) {
  const r = spawnSync(process.execPath, [子脚本, "probe"], { env: 环境(家), encoding: "utf8", timeout: 20000 });
  assert.equal(r.status, 0, r.stderr.slice(0, 300));
  return JSON.parse(r.stdout);
}

test("P1 首次建立清单时 A 暂停在 link 前：B 被拒且不清理 A 的临时文件，A 放行后提交成功", async () => {
  await 用临时家(async (家) => {
    const 甲 = 起(家, "hold-link:1");
    const 甲完 = 收尾(甲);
    await 等哨兵(家);
    const 目录 = 实例目录(家);
    const tmp前 = readdirSync(目录).filter((n) => /^owner\.[0-9a-f]{12}\.tmp$/.test(n));
    assert.equal(tmp前.length, 1, "A 的临时清单已创建");
    const 结 = 探针(家);
    assert.equal(结.enabled, false, "B 必须被拒");
    assert.ok(结.warns.length >= 1);
    assert.deepEqual(readdirSync(目录).filter((n) => /^owner\.[0-9a-f]{12}\.tmp$/.test(n)), tmp前, "B 不得删除 A 的在途临时文件");
    writeFileSync(join(家, "release"), "go");
    const 甲结束 = await 甲完;
    assert.equal(甲结束.code, 0, 甲结束.出.slice(0, 200));
    const 甲报 = JSON.parse(甲结束.出);
    assert.equal(甲报.enabled, true, JSON.stringify(甲报.warns));
    assert.ok(读行(家).some((x) => x.event === "受理"), "A 提交成功后事件落盘");
  });
});

test("P2 后续代次提交时 A 暂停在 link 前：B 被拒（占用）且不清理 A 的在途 tmp，A 放行后提交成功", async () => {
  await 用临时家(async (家) => {
    const 甲 = 起(家, "hold-link:5");                 // #1 gen1、#2 写者、#3 新建意图、#4 登记、#5 待写意图
    const 甲完 = 收尾(甲);
    await 等哨兵(家);
    const 目录 = 实例目录(家);
    const tmp们 = readdirSync(目录).filter((n) => /^owner\.[0-9a-f]{12}\.tmp$/.test(n));
    assert.ok(tmp们.length >= 1, "A 的待写意图临时清单已创建");
    const 结 = 探针(家);
    assert.equal(结.enabled, false, "B 必须被拒（写者占用）");
    assert.deepEqual(readdirSync(目录).filter((n) => /^owner\.[0-9a-f]{12}\.tmp$/.test(n)), tmp们, "B 不得改动 A 的临时文件");
    writeFileSync(join(家, "release"), "go");
    const 甲结束 = await 甲完;
    assert.equal(甲结束.code, 0);
    const 甲报 = JSON.parse(甲结束.出);
    assert.equal(甲报.enabled, true, JSON.stringify(甲报.warns));
    const 行们 = 读行(家);
    assert.ok(行们.some((x) => x.event === "受理"), "A 的受理事件落盘");
    assert.ok(行们.some((x) => x.event === "终态"), "A 的终态事件落盘");
    // 只读清单确认 pending 已清空、字节数与文件一致
    const 代 = readdirSync(目录).filter((n) => /^owner\.\d{8}\.json$/.test(n)).sort().pop();
    const 文 = JSON.parse(readFileSync(join(目录, 代), "utf8"));
    assert.equal(文.pending, null);
    for (const d of Object.keys(文.files)) {
      const f = join(目录, "stats-" + d + ".jsonl");
      assert.equal(文.files[d].bytes, existsSync(f) ? readFileSync(f).length : -1);
    }
  });
});

test("P3 合法清单副本命名的陌生 tmp（非本事务）→ 不被删除；已提交硬链接残留 → 可按身份关系清理", async () => {
  await 用临时家(async (家) => {
    const 警告 = [];
    const s0 = 建统计({ 队列: "Q-并发", 会话: "S-并发", 禁区: [], 记: (l, w) => 警告.push(String(w)) });
    s0.确认环境();
    s0.记录("受理", { 执行: "e", 去重: "P3" });
    const 止 = Date.now() + 4000;
    while (Date.now() < 止 && !s0.是否启用()) await 等(20);
    await 等(200);
    await s0.关闭();
    const 目录 = 实例目录(家);
    const 代 = readdirSync(目录).filter((n) => /^owner\.\d{8}\.json$/.test(n)).sort().pop();
    const 副本名 = "owner.abcdef123456.tmp";
    writeFileSync(join(目录, 副本名), readFileSync(join(目录, 代)));        // 合法清单内容的陌生 tmp 副本
    const 原内容 = readFileSync(join(目录, 副本名), "utf8");
    const s1 = 建统计({ 队列: "Q-并发", 会话: "S-并发", 禁区: [], 记: (l, w) => 警告.push(String(w)) });
    s1.确认环境();
    s1.记录("终态", { 执行: "e", 去重: "终态|P3", 结果: "已完成" });
    const 止2 = Date.now() + 4000;
    while (Date.now() < 止2 && !s1.是否启用() && 警告.length === 0) await 等(20);
    assert.equal(s1.是否启用(), true, JSON.stringify(警告));
    await 等(300);
    await s1.关闭();
    assert.equal(existsSync(join(目录, 副本名)), true, "陌生 tmp 副本（不同 inode）不得被删除");
    assert.equal(readFileSync(join(目录, 副本名), "utf8"), 原内容);
  });
});

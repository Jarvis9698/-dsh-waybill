// B 批四轮：核心恢复工作区来源与基线 6039d34 一致（试用/正式对照）；被动实例与写者资格。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 子脚本 = join(此处, "待定子进程.mjs");
const 资格子 = join(此处, "资格子进程.mjs");
const 临时们 = [];
test.after(() => { for (const d of 临时们) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

function 跑待定(模式, 变体 = "trial", 超时 = 60000) {
  const 家 = mkdtempSync(join(tmpdir(), "wb-rwsrc-home-"));
  临时们.push(家);
  const r = spawnSync(process.execPath, [子脚本, 模式, 变体], {
    env: { ...process.env, HOME: 家, USERPROFILE: 家, HOMEDRIVE: 家.slice(0, 2), HOMEPATH: 家.slice(2) },
    encoding: "utf8", timeout: 超时,
  });
  assert.equal(r.error?.code === "ETIMEDOUT", false, 模式 + "/" + 变体 + " 子进程超时");
  assert.equal(r.status, 0, 模式 + "/" + 变体 + " 退出码：" + r.status + " " + (r.stderr ?? "").slice(0, 300));
  return JSON.parse(r.stdout);
}

test("R1 恢复工作区来源与基线一致：只认 恢复记录 / 基线，不采用普通状态文件（试用与正式空实现对照）", () => {
  const 试 = 跑待定("recovery-worktree", "trial");
  const 正 = 跑待定("recovery-worktree", "noop");
  const 取 = (结, 名) => 结.场景们.find((x) => x.名 === 名);
  for (const [变体, 结] of [["trial", 试], ["noop", 正]]) {
    const 无可靠 = 取(结, "无可靠记录_状态带工作区");
    assert.equal(无可靠.已投, "已投递", 变体);
    assert.equal(无可靠.工作区, "", 变体 + "：状态文件里的工作区不得进入业务上下文");
    assert.equal(无可靠.阶段, "等待核查");
    assert.equal(无可靠.需人工, true);
    const 冲突 = 取(结, "状态与恢复记录冲突");
    assert.ok(冲突.工作区 && 冲突.工作区.includes("dsh-waybill-repo"), 变体 + "：应采用恢复记录里的工作区：" + 冲突.工作区);
    const 正常 = 取(结, "正常恢复文件");
    assert.equal(正常.工作区, 冲突.工作区, 变体 + "：正常恢复文件与冲突场景都取恢复记录的工作区");
    const 仅基 = 取(结, "仅基线存在");
    assert.equal(仅基.工作区, 正常.工作区, 变体 + "：仅基线存在时取基线里的工作区");
    const 都没有 = 取(结, "无恢复无基线");
    assert.equal(都没有.工作区, "", 变体);
    for (const x of 结.场景们) { assert.equal(x.阶段, "等待核查", 变体 + "/" + x.名); assert.equal(x.需人工, true); }
  }
  assert.equal(试.场景们.length, 正.场景们.length);
  for (let i = 0; i < 试.场景们.length; i++) {
    assert.equal(试.场景们[i].工作区 === "" ? "" : "有", 正.场景们[i].工作区 === "" ? "" : "有", "两个实现业务结论一致：" + 试.场景们[i].名);
    assert.equal(试.场景们[i].阶段, 正.场景们[i].阶段);
  }
});

// ── 写者资格（P1-4）────────────────────────────────────────

test("Q1 被动实例（有 worktree 配置但非消费者）不得抢写者资格；活跃消费者动态取得工作区后正常统计", async () => {
  const 家 = mkdtempSync(join(tmpdir(), "wb-qual-home-"));
  临时们.push(家);
  const 旧 = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH };
  process.env.HOME = 家; process.env.USERPROFILE = 家;
  process.env.HOMEDRIVE = 家.slice(0, 2); process.env.HOMEPATH = 家.slice(2);
  try {
    assert.equal(homedir().toLowerCase(), 家.toLowerCase());
    const { register } = await import("node:module");
    register(new URL("./试用统计加载器.mjs", import.meta.url));
    const 助手 = await import("./helpers.mjs");
    const 库 = 助手.建仓库();
    const 共享 = { 队列: join(家, "q"), 协调目录: join(家, "coord"), sessionId: "s-资格", 管理目录: join(家, "admin") };
    // 活跃消费者：没有 worktree 配置，工作区来自会话 cwd
    const 甲 = 助手.建环境({ ...共享, cwd: 库.目录, instanceId: "i-甲" });
    // 被动实例：显式配了 worktree（若它提前初始化，就会抢占统计写者资格）
    const 乙 = 助手.建环境({ ...共享, worktree: 库.目录, instanceId: "i-乙" });
    assert.equal(甲.控制.是消费者, true);
    assert.equal(乙.控制.是消费者, false);
    await 助手.睡(120);
    assert.equal(existsSync(join(家, ".dsh-waybill-stats")), false, "被动实例不得提前初始化统计");
    助手.写请求(甲.队列, "Q1", "做点事");
    await 助手.扫(甲);
    assert.equal(助手.读状态(甲.队列, "Q1").状态, "执行中");
    assert.equal(助手.读状态(甲.队列, "Q1").阶段, "已投递", "业务投递不受统计影响");
    const 消息ID = 助手.读状态(甲.队列, "Q1").消息ID;
    甲.发射("turn/start", { turn: 1 });
    甲.发射("user/message", { id: 消息ID });
    甲.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
    甲.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
    const 止 = Date.now() + 3000;
    while (Date.now() < 止 && 助手.读状态(甲.队列, "Q1").阶段 !== "已结束") await 助手.睡(20);
    assert.equal(助手.读状态(甲.队列, "Q1").状态, "已完成");
    assert.equal(甲.日志.some((x) => String(x[1]).includes("统计已停用")), false, "活跃消费者不得被统计占用干扰：" + JSON.stringify(甲.日志.filter((x) => String(x[1]).includes("统计"))));
    甲.控制.停机(); 乙.控制.停机();
    await 甲.控制.等待统计关闭(3000);
    await 助手.睡(80);
    // 统计有写出
    const 根 = join(家, ".dsh-waybill-stats");
    let 行 = 0;
    const 走 = (d) => { if (!existsSync(d)) return; for (const x of readdirSync(d, { withFileTypes: true })) { const c = join(d, x.name); if (x.isDirectory()) 走(c); else if (x.name.endsWith(".jsonl")) 行 += readFileSync(c, "utf8").split("\n").filter(Boolean).length; } };
    走(根);
    assert.ok(行 >= 1, "活跃消费者应正常写出统计：" + 行);
  } finally {
    for (const [k, v] of Object.entries(旧)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("Q2 同实例不同 ESM 加载上下文：两个模块实例的句柄，后到者被拒（写者 pid 活着）", async () => {
  const 家 = mkdtempSync(join(tmpdir(), "wb-qual2-home-"));
  临时们.push(家);
  const 旧 = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH };
  process.env.HOME = 家; process.env.USERPROFILE = 家;
  process.env.HOMEDRIVE = 家.slice(0, 2); process.env.HOMEPATH = 家.slice(2);
  try {
    assert.equal(homedir().toLowerCase(), 家.toLowerCase());
    const M1 = await import(new URL("../trial/trial-stats.js?a=1", import.meta.url).href);
    const M2 = await import(new URL("../trial/trial-stats.js?a=2", import.meta.url).href);
    assert.notEqual(M1, M2);
    const w1 = []; const h1 = M1.建统计({ 队列: "Q", 会话: "S", 禁区: [], 记: (l, x) => w1.push(String(x)) });
    h1.确认环境();
    const 止 = Date.now() + 3000;
    while (Date.now() < 止 && !h1.是否启用()) await new Promise((r) => setTimeout(r, 20));
    assert.equal(h1.是否启用(), true);
    const w2 = []; const h2 = M2.建统计({ 队列: "Q", 会话: "S", 禁区: [], 记: (l, x) => w2.push(String(x)) });
    h2.确认环境();
    const 止2 = Date.now() + 3000;
    while (Date.now() < 止2 && !w2.length) await new Promise((r) => setTimeout(r, 20));
    assert.equal(h2.是否启用(), false, "同实例第二个句柄（不同模块上下文）必须被拒");
    assert.equal(w2.some((x) => x.includes("停用")), true);
    assert.equal(h1.是否启用(), true, "原句柄不受影响");
    await h1.关闭();
  } finally {
    for (const [k, v] of Object.entries(旧)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("Q3 两个独立进程同时初始化：后到进程被拒，先到者不受影响；先到者退出后（pid 死）新进程可接管", async () => {
  const 家 = mkdtempSync(join(tmpdir(), "wb-qual3-home-"));
  临时们.push(家);
  const 环境 = { ...process.env, HOME: 家, USERPROFILE: 家, HOMEDRIVE: 家.slice(0, 2), HOMEPATH: 家.slice(2) };
  const 甲 = spawn(process.execPath, [资格子, "hold"], { env: 环境, stdio: ["ignore", "pipe", "pipe"] });
  try {
    // 等甲 READY
    await new Promise((resolve, reject) => {
      const 限 = setTimeout(() => reject(new Error("甲未就绪")), 8000);
      let 缓冲 = "";
      甲.stdout.on("data", (b) => { 缓冲 += String(b); if (缓冲.includes("READY:")) { clearTimeout(限); resolve(); } });
    });
    const 乙 = spawnSync(process.execPath, [资格子, "probe"], { env: 环境, encoding: "utf8", timeout: 15000 });
    assert.equal(乙.status, 0, 乙.stderr.slice(0, 200));
    const 结 = JSON.parse(乙.stdout);
    assert.equal(结.enabled, false, "第二个进程不得取得写者资格");
    assert.ok(结.warns.some((x) => x.includes("停用")), JSON.stringify(结.warns));
  } finally {
    await new Promise((resolve) => { 甲.on("exit", resolve); setTimeout(() => { try { 甲.kill(); } catch { /* ignore */ } resolve(); }, 4000); });
  }
  // 甲退出后（pid 已死），新进程接管
  const 丙 = spawnSync(process.execPath, [资格子, "probe"], { env: 环境, encoding: "utf8", timeout: 15000 });
  assert.equal(丙.status, 0, 丙.stderr.slice(0, 200));
  const 结丙 = JSON.parse(丙.stdout);
  assert.equal(结丙.enabled, true, "死 pid 写者可接管：" + JSON.stringify(结丙.warns));
});

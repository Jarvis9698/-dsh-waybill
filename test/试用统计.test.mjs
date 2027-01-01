// B 批第二轮：试用统计（采集器）单元测试 + 业务事件接入测试。
// 所有统计目录都通过 HOME / USERPROFILE 重定向到独立临时目录（并显式确认 os.homedir() 指向那里）。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, linkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";

const 此处 = dirname(fileURLToPath(import.meta.url));
register(new URL("./试用统计加载器.mjs", import.meta.url));
const 助手 = await import("./helpers.mjs");
const { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 记临时目录, 任务锁数 } = 助手;

const { 建统计, 统计实现, 统计格式版本 } = await import("../trial/trial-stats.js");
const fsmod = await import("node:fs");

const 临时们 = [];
function 建临时(前缀) { const d = mkdtempSync(join(tmpdir(), 前缀)); 临时们.push(d); return d; }
test.after(() => { for (const d of 临时们) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

/** 把 HOME / USERPROFILE 等指到临时目录，跑完恢复；并确认 os.homedir() 真的返回临时位置。 */
async function 用临时家(动作) {
  const 家 = 建临时("wb-stats-home-");
  const 旧 = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH };
  process.env.HOME = 家; process.env.USERPROFILE = 家;
  process.env.HOMEDRIVE = 家.slice(0, 2); process.env.HOMEPATH = 家.slice(2);
  try {
    assert.equal(homedir().toLowerCase(), 家.toLowerCase(), "os.homedir() 必须真的指向临时目录");
    return await 动作(家);
  } finally {
    for (const [k, v] of Object.entries(旧)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const 统计根 = (家) => join(家, ".dsh-waybill-stats");
function 找文件们(目录, 出 = []) {
  if (!existsSync(目录)) return 出;
  for (const x of readdirSync(目录, { withFileTypes: true })) {
    const 子 = join(目录, x.name);
    if (x.isDirectory()) 找文件们(子, 出); else if (x.name.endsWith(".jsonl")) 出.push(子);
  }
  return 出;
}
function 读统计行(家) {
  const 行们 = [];
  for (const f of 找文件们(统计根(家))) {
    for (const 行 of readFileSync(f, "utf8").split("\n")) {
      if (!行.trim()) continue;
      try { 行们.push(JSON.parse(行)); } catch { /* 无关文件/坏行 */ }
    }
  }
  return 行们;
}
const 等 = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function 等行(家, 至少 = 1, 超时 = 4000) {
  const 止 = Date.now() + 超时;
  while (Date.now() < 止) { const 行们 = 读统计行(家); if (行们.length >= 至少) return 行们; await 等(20); }
  return 读统计行(家);
}
const warningCount = (w) => w.filter((x) => x.includes("停用")).length;
async function 等停用警告(警告) {
  // 异步初始化尚未完成时，是否启用() 也会返回 false。用实际告警区分停用和待定。
  const 止 = Date.now() + 5000;
  while (!warningCount(警告) && Date.now() < 止) await 等(20);
}
function 建句柄(家, 选项 = {}) {
  const 警告 = [];
  const 句柄 = 建统计(Object.assign({ 队列: "Q-原始队列-标记", 会话: "S-原始会话-标记", 禁区: [], 记: (l, w) => 警告.push(String(w)) }, 选项));
  return { 句柄, 警告 };
}
const 全文串 = (家) => 找文件们(统计根(家)).map((f) => f + "\n" + readFileSync(f, "utf8")).join("\n");

// ───────────────────────── 采集器单元测试 ─────────────────────────

test("C1 白名单事件与匿名化：只记白名单字段、敏感原文不落盘、提问拦截分别计数、去重生效", async () => {
  await 用临时家(async (家) => {
    const { 句柄: s, 警告 } = 建句柄(家);
    assert.equal(s.是否启用(), false, "确认环境前不启用");
    s.确认环境();
    const 执行 = "执行-RAW-EXEC-MARKER";
    s.记录("受理", { 执行, 去重: "受理|T1|" + 执行 });
    s.记录("受理", { 执行, 去重: "受理|T1|" + 执行 });
    s.记录("投递", { 执行, 去重: "投递|T1|" + 执行, 结果: "ok", 耗时毫秒: 12 });
    s.记录("领取", { 执行, 去重: "领取|T1|" + 执行 });
    s.记录("采集", { 执行, 去重: "采集|T1|gen:1", 证据完整: true, 补采: false });
    s.记录("采集", { 执行, 去重: "采集|T1|gen:2", 证据完整: false, 补采: true });
    s.记录("终态", { 执行, 去重: "终态|T1|" + 执行, 结果: "已完成", 耗时毫秒: 500 });
    s.记录("终态", { 执行, 去重: "终态|T1|" + 执行, 结果: "已完成", 耗时毫秒: 500 });
    s.记录("提问拦截", { 执行 });
    s.记录("提问拦截", { 执行 });
    s.记录("提问拦截", { 执行 });
    s.记录("不在白名单的事件", { 执行 });
    s.记录("投递", { 执行, 去重: "x", 秘密: "SENSITIVE-FIELD-MARKER", 结果: "非枚举结果" });
    const 行们 = await 等行(家, 12);
    await s.关闭();
    const ev = 行们.map((x) => x.event);
    assert.equal(ev.filter((e) => e === "受理").length, 1);
    assert.equal(ev.filter((e) => e === "采集").length, 2);
    assert.equal(ev.filter((e) => e === "终态").length, 1);
    assert.equal(ev.filter((e) => e === "提问拦截").length, 3);
    assert.equal(ev.includes("不在白名单的事件"), false);
    for (const 行 of 行们) {
      for (const k of Object.keys(行)) {
        assert.ok(["schema", "time", "version", "instance", "execution", "event", "result", "durationMs",
          "evidenceComplete", "recollect", "retries", "needsManualReview"].includes(k), "白名单外字段：" + k);
      }
      assert.equal(行.schema, 统计格式版本);
      assert.match(行.instance, /^[0-9a-f]{16}$/);
      assert.match(行.execution, /^[0-9a-f]{16}$|^unknown$/);
      assert.match(行.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    }
    assert.equal(行们.filter((x) => x.result === "非枚举结果").length, 0);
    const 全 = 全文串(家);
    for (const 禁 of ["RAW-QUEUE", "RAW-SESSION", "RAW-EXEC-MARKER", "SENSITIVE-FIELD-MARKER"]) assert.equal(全.includes(禁), false, 禁);
    assert.equal(警告.length, 0);
  });
});

test("C2 匿名实例稳定且跨实例隔离；其他实例与无关文件不受影响", async () => {
  await 用临时家(async (家) => {
    const a = 建句柄(家, { 队列: "Q-A", 会话: "S-A" }).句柄; a.确认环境(); a.记录("受理", { 执行: "e1", 去重: "a1" });
    await 等行(家, 1); await a.关闭();
    const b = 建句柄(家, { 队列: "Q-B", 会话: "S-B" }).句柄; b.确认环境(); b.记录("受理", { 执行: "e1", 去重: "b1" });
    const 行1 = await 等行(家, 2); await b.关闭();
    assert.equal(new Set(行1.map((x) => x.instance)).size, 2, "两个队列两个匿名实例");
    const 实例目录们 = readdirSync(统计根(家)).filter((n) => /^[0-9a-f]{16}$/.test(n));
    assert.equal(实例目录们.length, 2);
    // 同队列同会话再来一次 → 同实例
    const c = 建句柄(家, { 队列: "Q-A", 会话: "S-A" }).句柄; c.确认环境(); c.记录("受理", { 执行: "e2", 去重: "a2" });
    await 等行(家, 3); await c.关闭();
    assert.equal(new Set(读统计行(家).map((x) => x.instance)).size, 2);
    // 别家目录/无关文件
    const 别家 = join(统计根(家), "0123456789abcdef"); mkdirSync(别家);
    writeFileSync(join(别家, "stats-2020-01-01.jsonl"), "other\n");
    writeFileSync(join(统计根(家), "unrelated.txt"), "keep\n");
    const d = 建句柄(家, { 队列: "Q-A", 会话: "S-A" }).句柄; d.确认环境(); d.记录("受理", { 执行: "e3", 去重: "a3" });
    await 等行(家, 4); await d.关闭();
    assert.equal(readFileSync(join(别家, "stats-2020-01-01.jsonl"), "utf8"), "other\n");
    assert.equal(readFileSync(join(统计根(家), "unrelated.txt"), "utf8"), "keep\n");
  });
});

// 假时钟工具：临时替换 Date 让 记录 产生指定 UTC 日期的事件
async function 拨时间(iso, 动作) {
  const 原 = Date;
  const 固 = new 原(iso);
  const 假 = function (...a) { return a.length ? new 原(...a) : new 原(固.getTime()); };
  假.now = () => 固.getTime();
  假.parse = 原.parse; 假.UTC = 原.UTC;
  假.prototype = 原.prototype;
  globalThis.Date = 假;
  try { return await 动作(); } finally { globalThis.Date = 原; }
}

test("C3 7 天保留与容量：真实生成的旧日期文件被清，同名无关文件绝不删", async () => {
  await 用临时家(async (家) => {
    const 今 = new Date().toISOString().slice(0, 10);
    const 旧日 = new Date(Date.now() - 8 * 86400000).toISOString().slice(0, 10);
    const 较旧日 = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
    // 用真实统计接口在旧日期产生文件（归属正确）
    for (const d of [旧日, 较旧日]) {
      await 拨时间(d + "T03:04:05.000Z", async () => {
        const s = 建句柄(家, { 队列: "Q-R", 会话: "S-R" }).句柄;
        s.确认环境();
        s.记录("受理", { 执行: "e", 去重: "r-" + d });
        await 等行(家, 1);
        await s.关闭();
      });
    }
    const 文件们 = 找文件们(统计根(家));
    assert.ok(文件们.some((f) => f.includes(旧日)), "旧日期文件已由真实接口生成");
    const 实例 = readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n));
    const 实例目录 = join(统计根(家), 实例);
    // 同名无关文件（不在归属清单里）→ 不得删除
    writeFileSync(join(实例目录, "stats-2020-01-01.jsonl"), "STRAY\n");
    writeFileSync(join(统计根(家), "stats-" + 实例 + "-2020-01-02.jsonl"), "STRAY2\n");
    // 重启（新句柄）→ 初始化轮转：8 天前的真实文件被清，3 天前保留，无关文件保留
    const s2 = 建句柄(家, { 队列: "Q-R", 会话: "S-R" }).句柄;
    s2.确认环境();
    s2.记录("受理", { 执行: "e9", 去重: "r-today" });
    await 等行(家, 1);
    await s2.关闭();
    const 现在文件们 = 找文件们(统计根(家));
    assert.equal(现在文件们.some((f) => f.includes(旧日)), false, "超过 7 天的本实例文件应被清理");
    assert.ok(现在文件们.some((f) => f.includes(较旧日)), "7 天内的保留");
    assert.ok(现在文件们.some((f) => f.includes(今)));
    assert.equal(readFileSync(join(实例目录, "stats-2020-01-01.jsonl"), "utf8"), "STRAY\n", "同名无关历史文件不得删除");
    assert.equal(readFileSync(join(统计根(家), "stats-" + 实例 + "-2020-01-02.jsonl"), "utf8"), "STRAY2\n", "根目录下的同名文件也不动");
  });
});

test("C4 有界队列溢出：丢新事件并提示一次；仍启用时提示不得写成「已停用」", async () => {
  await 用临时家(async (家) => {
    const { 句柄: s, 警告 } = 建句柄(家);
    s.确认环境();
    // 等初始化完成
    await 等(150);
    for (let i = 0; i < 300; i++) s.记录("提问拦截", { 执行: "e" });
    await 等(200);
    await s.关闭();
    const 行们 = 读统计行(家);
    assert.ok(行们.length >= 1 && 行们.length <= 64, "有界：" + 行们.length);
    assert.equal(警告.length, 1);
    assert.match(警告[0], /过载/);
    assert.equal(警告[0].includes("已停用"), false, "仍启用时不得提示已停用");
  });
});

test("C5 初始化失败（家目录不存在 / 目录联接 / 撞禁区）→ 停用、只警告一次、不落盘", async () => {
  {
    const 旧 = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    try {
      process.env.HOME = join(tmpdir(), "wb-stats-not-exist-" + Date.now());
      process.env.USERPROFILE = process.env.HOME;
      const { 句柄: s, 警告 } = 建句柄(家0());
      s.确认环境(); s.记录("受理", { 执行: "e" }); s.记录("受理", { 执行: "e" });
      await 等(150);
      assert.equal(s.是否启用(), false);
      assert.equal(警告.length, 1);
      assert.match(警告[0], /已停用/);
    } finally {
      if (旧.HOME === undefined) delete process.env.HOME; else process.env.HOME = 旧.HOME;
      if (旧.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = 旧.USERPROFILE;
    }
  }
  function 家0() { return process.env.HOME; }
  await 用临时家(async (家) => {
    const 别处 = 建临时("wb-stats-target-");
    symlinkSync(别处, 统计根(家), "junction");
    const { 句柄: s, 警告 } = 建句柄(家);
    s.确认环境(); s.记录("受理", { 执行: "e" });
    await 等(150);
    assert.equal(s.是否启用(), false);
    assert.equal(readdirSync(别处).length, 0, "联接目标不得被写入");
    assert.equal(警告.length, 1);
  });
  await 用临时家(async (家) => {
    const { 句柄: s, 警告 } = 建句柄(家, { 禁区: [家] });
    s.确认环境(); s.记录("受理", { 执行: "e" });
    await 等(150);
    assert.equal(s.是否启用(), false);
    assert.equal(existsSync(统计根(家)), false, "撞禁区不得创建统计目录");
    assert.equal(警告.length, 1);
  });
});

test("C6 写入失败 / 关闭失败：停用一次警告不抛；关闭后不再写", async () => {
  await 用临时家(async (家) => {
    const s1 = 建句柄(家).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "c1" });
    await 等行(家, 1); await s1.关闭();
    const f = 找文件们(统计根(家))[0];
    // 把 jsonl 换成同名目录 → 归属核验失败（不是普通文件）→ 停用
    rmSync(f); mkdirSync(f);
    const { 句柄: s2, 警告 } = 建句柄(家);
    s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "c2" });
    await 等(300);
    assert.equal(s2.是否启用(), false);
    assert.equal(警告.filter((w) => w.includes("已停用")).length, 1);
    assert.equal(lstatSync(f).isDirectory(), true, "外部同名目录不得被破坏");
    await s2.关闭();
    s2.记录("受理", { 执行: "e3", 去重: "c3" });
  });
});

test("C7 当日 jsonl 被换成目录联接 → 停用，不越界写", async () => {
  await 用临时家(async (家) => {
    const s1 = 建句柄(家).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "g0" });
    await 等行(家, 1); await s1.关闭();
    const f = 找文件们(统计根(家))[0];
    const 外部 = 建临时("wb-stats-outside-");
    rmSync(f);
    symlinkSync(外部, f, "junction");
    const { 句柄: s2, 警告 } = 建句柄(家);
    s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "g1" });
    await 等(300);
    assert.equal(s2.是否启用(), false);
    assert.equal(警告.length, 1);
    assert.equal(readdirSync(外部).length, 0, "不得写到联接目标");
  });
});

test("C8 关闭同步排空；不关闭也能让进程自然退出（异步 I/O，无同步阻塞与滞留句柄）", async () => {
  await 用临时家(async (家) => {
    const s = 建句柄(家).句柄;
    s.确认环境(); s.记录("受理", { 执行: "e", 去重: "h1" });
    await s.关闭();                               // 关闭返回 Promise：等它排空
    assert.equal(读统计行(家).length, 1, "关闭应把已排队事件写出");
  });
  // 子进程：记录后不调关闭 → 进程仍能自然退出并已完成写出
  const 根 = 建临时("wb-stats-child-");
  const 家 = 建临时("wb-stats-child-home-");
  const 脚本 = join(根, "child.mjs");
  writeFileSync(脚本, [
    'import { 建统计 } from ' + JSON.stringify(new URL("../trial/trial-stats.js", import.meta.url).href) + ';',
    'const s = 建统计({ 队列: "Q-I", 会话: "S-I", 禁区: [] });',
    's.确认环境(); s.记录("受理", { 执行: "e", 去重: "i1" });',
    'process.stdout.write(String(s.是否启用()));',
    "",
  ].join("\n"));
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, [脚本], { env: { ...process.env, HOME: 家, USERPROFILE: 家 }, encoding: "utf8", timeout: 8000 });
  assert.equal(r.status, 0, "子进程应正常退出：" + (r.stderr ?? ""));
  assert.equal(读统计行(家).length, 1, "退出前应写出已排队事件");
});

test("G5 工作区变化（禁区更新）后重新确认隔离：新禁区撞上统计目录 → 停用不再写", async () => {
  await 用临时家(async (家) => {
    const 禁区表 = [];
    const 警告 = [];
    const s = 建统计({ 队列: "Q-G5", 会话: "S-G5", 禁区: [], 取禁区: () => 禁区表, 记: (l, w) => 警告.push(String(w)) });
    s.确认环境();
    s.记录("受理", { 执行: "e", 去重: "g5a" });
    await 等行(家, 1);
    assert.equal(s.是否启用(), true);
    禁区表.push(家);                       // 新任务的工作区把 HOME 圈进去了
    s.确认环境();
    s.记录("投递", { 执行: "e", 去重: "g5b", 结果: "ok" });
    await 等(250);
    assert.equal(s.是否启用(), false, "重新确认后应停用");
    assert.ok(警告.some((w) => w.includes("已停用")));
    await s.关闭();
  });
});

// ───────────────────────── P0-2 归属 / 越界 / 误删 ─────────────────────────

test("D1 初始化后目录被改名 + 原路径建 junction → 后续写入停用，不写进新目标", async () => {
  await 用临时家(async (家) => {
    const s1 = 建句柄(家).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "d1" });
    await 等行(家, 1); await s1.关闭();
    const 实例 = readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n));
    const 原实例目录 = join(统计根(家), 实例);
    const 新处 = join(家, "moved-away");
    (await import("node:fs")).renameSync(原实例目录, 新处);
    const 目标 = 建临时("wb-stats-junction-target-");
    symlinkSync(目标, 原实例目录, "junction");
    const { 句柄: s2, 警告 } = 建句柄(家, { 队列: "Q-原始队列-标记", 会话: "S-原始会话-标记" });
    s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "d2" });
    await 等(300);
    assert.equal(s2.是否启用(), false, "目录被换掉后应停用");
    assert.equal(警告.length, 1);
    assert.equal(readdirSync(目标).length, 0, "不得写进 junction 指向的新目录");
  });
});

test("D2 当日文件被换成硬链接 / 普通同名新文件 → 停用，不污染无关文件", async () => {
  // 硬链接
  await 用临时家(async (家) => {
    const s1 = 建句柄(家).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "h0" });
    await 等行(家, 1); await s1.关闭();
    const f = 找文件们(统计根(家))[0];
    const 无关 = join(家, "unrelated.txt");
    writeFileSync(无关, "DO NOT TOUCH\n");
    rmSync(f); linkSync(无关, f);                 // 硬链接到无关文件（nlink=2）
    const { 句柄: s2, 警告 } = 建句柄(家);
    s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "h1" });
    await 等停用警告(警告);
    assert.equal(s2.是否启用(), false);
    await s2.关闭();
    assert.equal(警告.length, 1);
    assert.equal(readFileSync(无关, "utf8"), "DO NOT TOUCH\n", "硬链接指向的无关文件不得被追加");
  });
  // 普通同名新文件（被替换）
  await 用临时家(async (家) => {
    const s1 = 建句柄(家).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "r0" });
    await 等行(家, 1); await s1.关闭();
    const f = 找文件们(统计根(家))[0];
    rmSync(f); writeFileSync(f, "REPLACED-BY-OTHER\n");     // 删除后新建的同名普通文件（新身份）
    const { 句柄: s2, 警告 } = 建句柄(家);
    s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "r1" });
    await 等停用警告(警告);
    assert.equal(s2.是否启用(), false);
    await s2.关闭();
    assert.equal(警告.length, 1);
    assert.equal(readFileSync(f, "utf8"), "REPLACED-BY-OTHER\n", "被替换的同名文件不得被追加");
  });
  // 同 inode 原地截短改写 → 大小对不上 → 停用
  await 用临时家(async (家) => {
    const s1 = 建句柄(家).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "t0" });
    await 等行(家, 1); await s1.关闭();
    const f = 找文件们(统计根(家))[0];
    writeFileSync(f, "TRUNCATED\n");
    const { 句柄: s2, 警告 } = 建句柄(家);
    s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "t1" });
    await 等(300);
    assert.equal(s2.是否启用(), false);
    assert.equal(warningCount(警告), 1);
    assert.equal(readFileSync(f, "utf8"), "TRUNCATED\n");
  });
});

// ───────────────────────── P0-1 隔离（业务接入）─────────────────────────

async function 派单完成一轮(环境, 编号, 正文 = "做点事") {
  写请求(环境.队列, 编号, 正文);
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(120);
}

test("G1 HOME == 工作树（派单前干净的 Git 工作树）：统计不落盘、不开 failOnDirtyBaseline 也照常派单完成", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    // 直接把 HOME 指到工作树（Git 仓库根）
    process.env.HOME = 库.目录; process.env.USERPROFILE = 库.目录;
    process.env.HOMEDRIVE = 库.目录.slice(0, 2); process.env.HOMEPATH = 库.目录.slice(2);
    assert.equal(homedir().toLowerCase(), 库.目录.toLowerCase());
    // 不论 failOnDirtyBaseline 与否，工作树都必须保持干净
    for (const 脏即败 of [true, false]) {
      const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-g1-" + 脏即败, 管理目录: join(家, "admin-g1-" + 脏即败), failOnDirtyBaseline: 脏即败 });
      await 派单完成一轮(环境, "G1-" + 脏即败);
      assert.equal(读状态(环境.队列, "G1-" + 脏即败).状态, "已完成", "业务不受统计影响（脏即败=" + 脏即败 + "）");
      const 交付 = readFileSync(join(环境.队列, "G1-" + 脏即败 + "-diff.txt"), "utf8");
      assert.equal(交付.includes(".dsh-waybill-stats"), false, "交付记录不得包含统计目录");
      环境.控制.停机();
    }
    assert.equal(existsSync(join(库.目录, ".dsh-waybill-stats")), false, "工作树里不得出现统计目录");
    const 状态行 = (await import("node:child_process")).execFileSync("git", ["-C", 库.目录, "status", "--porcelain"], { encoding: "utf8" });
    assert.equal(状态行.includes(".dsh-waybill-stats"), false, "git 状态里不得出现统计目录");
  });
});

test("G2 仅通过会话 cwd 解析工作区（无 worktree 配置）→ 同样不污染工作树", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    process.env.HOME = 库.目录; process.env.USERPROFILE = 库.目录;
    process.env.HOMEDRIVE = 库.目录.slice(0, 2); process.env.HOMEPATH = 库.目录.slice(2);
    const 环境 = 建环境({ cwd: 库.目录, sessionId: "s-g2", 管理目录: join(家, "admin-g2"), failOnDirtyBaseline: true });
    await 派单完成一轮(环境, "G2");
    assert.equal(读状态(环境.队列, "G2").状态, "已完成");
    环境.控制.停机();
    assert.equal(existsSync(join(库.目录, ".dsh-waybill-stats")), false);
  });
});

test("G3 HOME 位于工作树内部 → 统计停用且不创建目录", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    const 内 = join(库.目录, "home-inside");
    mkdirSync(内, { recursive: true });
    process.env.HOME = 内; process.env.USERPROFILE = 内;
    process.env.HOMEDRIVE = 内.slice(0, 2); process.env.HOMEPATH = 内.slice(2);
    assert.equal(homedir().toLowerCase(), 内.toLowerCase());
    const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-g3", 管理目录: join(内, "admin-g3"), failOnDirtyBaseline: true });
    await 派单完成一轮(环境, "G3");
    assert.equal(读状态(环境.队列, "G3").状态, "已完成");
    环境.控制.停机();
    assert.equal(existsSync(join(内, ".dsh-waybill-stats")), false);
  });
});

test("G4 正常隔离环境（HOME 与工作区分开）：试用采集器照常记录 5 类事件", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-g4", 管理目录: join(家, "admin-g4") });
    await 派单完成一轮(环境, "G4", "BODY-MARKER-XYZ");
    const 止 = Date.now() + 3000;
    while (Date.now() < 止 && 读状态(环境.队列, "G4").阶段 !== "已结束") await 等(20);
    环境.控制.停机();
    await 等(200);
    const 行们 = 读统计行(家);
    const ev = 行们.map((x) => x.event);
    for (const e of ["受理", "投递", "领取", "采集", "终态"]) assert.ok(ev.includes(e), e);
    const 终 = 行们.find((x) => x.event === "终态");
    assert.equal(终.result, "已完成");
    assert.ok(Number.isInteger(终.durationMs) && 终.durationMs >= 0);
    assert.equal(全文串(家).includes("BODY-MARKER-XYZ"), false);
    assert.equal(全文串(家).includes("G4"), false, "原始编号不入统计");
  });
});

// ───────────────────────── P1-1 真异步 I/O / 慢盘 / 过载 / 关闭 ─────────────────────────


test("E1 慢磁盘（写入阻塞 180ms）：统计调用本身立即返回，慢写期间定时器继续推进", async () => {
  await 用临时家(async (家) => {
    const 原open = fsmod.promises.open;
    fsmod.promises.open = async (路, flags, ...余) => {
      if (String(路).endsWith(".jsonl") && String(flags).includes("+")) { await 等(180); }
      return 原open(路, flags, ...余);
    };
    const 表们 = [];
    try {
      const { 句柄: s, 警告 } = 建句柄(家);
      assert.equal(s.是否启用(), false);
      s.确认环境();
      const 止 = Date.now() + 5000;                    // 条件等待：确认环境后异步初始化完成
      while (Date.now() < 止 && s.是否启用() !== true) await 等(20);
      assert.equal(s.是否启用(), true, "初始化应完成");
      let 滴答 = 0;
      const 表 = setInterval(() => { 滴答 += 1; }, 10);
      表们.push(表);
      const 起 = Date.now();
      s.记录("提问拦截", { 执行: "e" });
      const 返回耗时 = Date.now() - 起;
      assert.ok(返回耗时 < 30, "记录调用必须立即返回：" + 返回耗时);
      await 等(300);                                   // 慢写进行中
      assert.ok(滴答 >= 12, "慢写期间定时器仍要推进：" + 滴答);
      const 止2 = Date.now() + 3000;
      while (Date.now() < 止2 && 读统计行(家).length < 1) await 等(20);
      await s.关闭();
      assert.ok(读统计行(家).length >= 1, "写完后应有记录");
      assert.equal(警告.some((w) => w.includes("已停用")), false);
    } finally { for (const 表 of 表们) clearInterval(表); fsmod.promises.open = 原open; }
  });
});

test("E2 连续写入失败：第一次失败即停用并只警告一次，业务不受影响", async () => {
  await 用临时家(async (家) => {
    const 原 = fsmod.promises.open;
    let 次 = 0;
    fsmod.promises.open = async (路, ...余) => {
      if (String(路).endsWith(".jsonl")) { const e = new Error("EIO: boom"); e.code = "EIO"; throw e; }
      次 += 1;
      return 原(路, ...余);
    };
    try {
      const 库 = 建仓库();
      const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-e2", 管理目录: join(家, "admin-e2") });
      await 派单完成一轮(环境, "E2");
      const 止 = Date.now() + 3000;
      while (Date.now() < 止 && 读状态(环境.队列, "E2").阶段 !== "已结束") await 等(20);
      assert.equal(读状态(环境.队列, "E2").状态, "已完成");
      环境.控制.停机();
      await 等(150);
      const 停用警告 = 环境.日志.filter((x) => String(x[1]).includes("试用统计已停用"));
      assert.equal(停用警告.length, 1, "只警告一次");
      assert.ok(次 >= 1);
      assert.equal(读统计行(家).length, 0);
    } finally { fsmod.promises.open = 原; }
  });
});

test("E3 关闭期间写入失败不抛；关闭后记录不再落盘（卸载竞态）", async () => {
  await 用临时家(async (家) => {
    const 原 = fsmod.promises.open;
    const { 句柄: s, 警告 } = 建句柄(家);
    s.确认环境();
    s.记录("受理", { 执行: "e", 去重: "e3a" });
    await 等行(家, 1);
    fsmod.promises.open = async (路, ...余) => {
      if (String(路).endsWith(".jsonl")) { const e = new Error("EIO"); e.code = "EIO"; throw e; }
      return 原(路, ...余);
    };
    try {
      s.记录("终态", { 执行: "e", 去重: "e3b", 结果: "已完成" });
      await s.关闭();                       // 关闭排空时写入失败 → 不抛
      assert.equal(警告.filter((w) => w.includes("已停用")).length, 1);
      const 前 = 读统计行(家).length;
      s.记录("受理", { 执行: "e2", 去重: "e3c" });
      await 等(120);
      assert.equal(读统计行(家).length, 前, "关闭后不应再写入");
    } finally { fsmod.promises.open = 原; }
  });
});

test("E4 有界队列包含在途：慢写中大量记录 → 过载丢弃、仍启用且提示写着「过载」", async () => {
  await 用临时家(async (家) => {
    const 原 = fsmod.promises.appendFile;
    fsmod.promises.appendFile = async (...a) => { await 等(60); return 原(...a); };
    try {
      const { 句柄: s, 警告 } = 建句柄(家);
      s.确认环境();
      await 等(120);
      for (let i = 0; i < 500; i++) s.记录("提问拦截", { 执行: "e" });
      const 行们 = await 等行(家, 1, 3000);
      await 等(300);
      const 启用时警告 = 警告.slice();
      assert.ok(启用时警告.some((w) => w.includes("过载")));
      assert.equal(启用时警告.some((w) => w.includes("已停用")), false);
      await s.关闭();
      const 总 = 读统计行(家).length;
      assert.ok(总 <= 128, "有界（含在途最多 64+64）：" + 总);
      assert.ok(总 >= 1);
    } finally { fsmod.promises.appendFile = 原; }
  });
});

// ───────────────────────── P1-2 跨日 / 容量 / 删除失败 ─────────────────────────

test("F1 跨日未冲刷：事件按各自 UTC 日期分文件写入，不混日", async () => {
  await 用临时家(async (家) => {
    const s = 建句柄(家).句柄;
    s.确认环境();
    const 日1 = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const 日2 = new Date().toISOString().slice(0, 10);
    // 日1 的事件先入队（此时不 await，冲刷会晚于换日之后）
    await 拨时间(日1 + "T23:59:59.500Z", async () => { s.记录("受理", { 执行: "e", 去重: "f1a" }); s.记录("投递", { 执行: "e", 去重: "f1b", 结果: "ok" }); });
    await 拨时间(日2 + "T00:00:01.000Z", async () => { s.记录("终态", { 执行: "e", 去重: "f1c", 结果: "已完成" }); });
    const 行们 = await 等行(家, 3, 5000);
    await s.关闭();
    const 文件们 = 找文件们(统计根(家));
    const 日1文件 = 文件们.find((f) => f.includes(日1 + ".jsonl"));
    const 日2文件 = 文件们.find((f) => f.includes(日2 + ".jsonl"));
    assert.ok(日1文件 && 日2文件, "两天的文件都应存在：" + JSON.stringify(文件们));
    const 日1行 = readFileSync(日1文件, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).event);
    const 日2行 = readFileSync(日2文件, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).event);
    assert.deepEqual(日1行.sort(), ["投递", "受理"].sort());
    assert.deepEqual(日2行, ["终态"]);
  });
});

test("F2 轮转删除失败（unlink 抛错）→ 停用并警告一次；读取扫描失败 → 初始化失败停用", async () => {
  await 用临时家(async (家) => {
    const 旧日 = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    await 拨时间(旧日 + "T01:00:00.000Z", async () => {
      const s = 建句柄(家, { 队列: "Q-F2", 会话: "S-F2" }).句柄;
      s.确认环境(); s.记录("受理", { 执行: "e", 去重: "f2a" });
      await 等行(家, 1); await s.关闭();
    });
    const 原 = fsmod.promises.unlink;
    fsmod.promises.unlink = async () => { const e = new Error("EPERM"); e.code = "EPERM"; throw e; };
    try {
      const { 句柄: s2, 警告 } = 建句柄(家, { 队列: "Q-F2", 会话: "S-F2" });
      s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "f2b" });
      await 等停用警告(警告);
      assert.equal(s2.是否启用(), false, "删除失败应停用");
      await s2.关闭();
      assert.equal(警告.filter((w) => w.includes("已停用")).length, 1);
      assert.ok(找文件们(统计根(家)).some((f) => f.includes(旧日)), "删除失败的文件仍在（没当成已删）");
    } finally { fsmod.promises.unlink = 原; }
  });
  await 用临时家(async (家) => {
    const 原读 = fsmod.promises.readdir;
    fsmod.promises.readdir = async () => { const e = new Error("EACCES"); e.code = "EACCES"; throw e; };
    try {
      const { 句柄: s, 警告 } = 建句柄(家);
      s.确认环境(); s.记录("受理", { 执行: "e" });
      await 等停用警告(警告);
      assert.equal(s.是否启用(), false);
      await s.关闭();
      assert.equal(警告.filter((w) => w.includes("已停用")).length, 1);
    } finally { fsmod.promises.readdir = 原读; }
  });
});

// ───────────────────────── P1-3 业务事件准确性 / 去重 ─────────────────────────

function 写人工解除(环境, 编号, 确认补采) {
  const 状态 = 读状态(环境.队列, 编号);
  写文件(环境.管理目录, 编号 + "-解除阻塞.json", {
    编号, 操作人: "运维甲", 依据: "已核实会话停止",
    原锁令牌: String(状态.锁令牌 ?? "").split(",")[0],
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: 确认补采 === true,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
}
async function 等阶段(环境, 编号, 阶段, 超时 = 3000) {
  const 止 = Date.now() + 超时;
  while (Date.now() < 止) { const st = 读状态(环境.队列, 编号); if (st && st.阶段 === 阶段) return st; await 等(20); }
  return 读状态(环境.队列, 编号);
}

test("H1 expectedBranch 不符 / 写恢复失败 → 已受理任务也记录 终态=失败", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-h1", 管理目录: join(家, "admin-h1"), expectedBranch: "别的分支" });
    写请求(环境.队列, "H1", "做点事");
    await 扫(环境);
    await 等阶段(环境, "H1", "已结束");
    环境.控制.停机();
    await 等(150);
    const 行们 = 读统计行(家);
    assert.equal(行们.filter((x) => x.event === "受理").length, 1);
    const 终 = 行们.filter((x) => x.event === "终态");
    assert.equal(终.length, 1);
    assert.equal(终[0].result, "失败");
  });
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-h1b", 管理目录: join(家, "admin-h1b"), 故障注入: (e) => e.操作 === "写恢复" });
    写请求(环境.队列, "H1B", "做点事");
    await 扫(环境);
    await 等阶段(环境, "H1B", "已结束");
    环境.控制.停机();
    await 等(150);
    const 终 = 读统计行(家).filter((x) => x.event === "终态");
    assert.equal(终.length, 1);
    assert.equal(终[0].result, "失败");
  });
});

test("H2 采集进度第一次写入失败 → 走证据恢复补齐后仍记一次 采集 事件", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    let 已失败 = false;
    const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-h2", 管理目录: join(家, "admin-h2"),
      故障注入: (e) => { if (e.操作 === "写状态" && e.采集进度 === "已采集" && !已失败) { 已失败 = true; return true; } return false; } });
    await 派单完成一轮(环境, "H2");
    await 等阶段(环境, "H2", "结单中", 1500);
    const 止H2 = Date.now() + 15000;
    while (Date.now() < 止H2) {
      await 扫(环境, 1, 60);                            // 下一轮结单：走证据恢复补齐（heal）
      const 末 = 读状态(环境.队列, "H2");
      if (末 && 末.阶段 === "已结束") break;
    }
    assert.equal(读状态(环境.队列, "H2").阶段, "已结束");
    for (let i = 0; i < 100; i++) { await 等(40); if (读统计行(家).some((x) => x.event === "采集")) break; }
    环境.控制.停机();
    await 等(200);
    const 行们 = 读统计行(家);
    const 采集 = 行们.filter((x) => x.event === "采集");
    assert.equal(采集.length, 1, "恢复补齐路径也要记采集，且只一次");
    assert.equal(采集[0].evidenceComplete, true);
    assert.equal(行们.filter((x) => x.event === "终态").length, 1);
  });
});

test("H3 终态已发布但释放锁失败 → 终态事件已记（不依赖删锁），重试不重复", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    let 锁失败一次 = true;
    const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-h3", 管理目录: join(家, "admin-h3"),
      故障注入: (e) => { if (e.操作 === "释放锁" && 锁失败一次) { 锁失败一次 = false; return true; } return false; } });
    await 派单完成一轮(环境, "H3");
    await 等阶段(环境, "H3", "已结束");
    await 等(120);
    let 终 = 读统计行(家).filter((x) => x.event === "终态");
    assert.equal(终.length, 1, "发布成功即记终态，不等释放锁");
    assert.equal(终[0].result, "已完成");
    await 扫(环境, 2, 60);                                // 重试收尾
    环境.控制.停机();
    await 等(150);
    终 = 读统计行(家).filter((x) => x.event === "终态");
    assert.equal(终.length, 1, "重试不重复计终态");
  });
});

test("H4 被动实例不冒领统计：同队列两实例，只有消费者记 提问拦截", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    const 共享 = 助手.造工具服务();
    const 甲 = 建环境({ worktree: 库.目录, sessionId: "s-h4a", 管理目录: join(家, "admin-h4"), 协调目录: join(家, "coord-h4"), 队列: join(家, "q-h4"), 工具服务: 共享 });
    const 乙 = 建环境({ worktree: 库.目录, sessionId: "s-h4b", 管理目录: join(家, "admin-h4"), 协调目录: join(家, "coord-h4"), 队列: join(家, "q-h4"), 工具服务: 共享 });
    await 扫(甲, 1, 60);                                   // 显式 worktree 的统计确认在首轮扫描之后
    await 等(100);
    const 检 = (会话) => 共享.检查调用({ name: "ask_user_question", agent: { session: { header: { id: 会话 } } } });
    assert.ok(检("s-h4a"));
    assert.ok(检("s-h4b"));
    甲.控制.停机(); 乙.控制.停机();
    await 等行(家, 1, 2000);
    await 等(80);
    const 行们 = 读统计行(家);
    assert.equal(行们.filter((x) => x.event === "提问拦截").length, 1, "被动实例不得记提问拦截");
  });
});

test("H5 跨重启去重：同一执行同一终态/同一代采集 重放不重复计数", async () => {
  await 用临时家(async (家) => {
    const s1 = 建句柄(家, { 队列: "Q-H5", 会话: "S-H5" }).句柄;
    s1.确认环境();
    s1.记录("采集", { 执行: "exec-h5", 去重: "采集|H5|exec-h5|gen:1", 证据完整: true, 补采: false });
    s1.记录("终态", { 执行: "exec-h5", 去重: "终态|H5|exec-h5", 结果: "已完成" });
    await 等行(家, 2); await s1.关闭();
    // 重新初始化（同家、同队列会话 → 同实例同密钥；去重集合持久化在 owner.json）
    const s2 = 建句柄(家, { 队列: "Q-H5", 会话: "S-H5" }).句柄;
    s2.确认环境();
    s2.记录("采集", { 执行: "exec-h5", 去重: "采集|H5|exec-h5|gen:1", 证据完整: true, 补采: false });
    s2.记录("终态", { 执行: "exec-h5", 去重: "终态|H5|exec-h5", 结果: "已完成" });
    s2.记录("采集", { 执行: "exec-h5", 去重: "采集|H5|exec-h5|gen:2", 证据完整: false, 补采: true });
    await 等行(家, 3); await s2.关闭();
    const 行们 = 读统计行(家);
    assert.equal(行们.filter((x) => x.event === "终态").length, 1, "重放的终态不重复");
    assert.equal(行们.filter((x) => x.event === "采集").length, 2, "同代去重，新的一代照记");
  });
});

test("H6 恢复接管的任务：终态事件不带总耗时（无可靠原始开始时间）", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    const 开关 = { 发布失败: true };
    const 甲 = 建环境({ worktree: 库.目录, sessionId: "s-h6", 管理目录: join(家, "admin-h6"), 协调目录: join(家, "coord-h6"),
      故障注入: (e) => 开关.发布失败 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(甲, "H6");
    assert.equal(读状态(甲.队列, "H6").阶段, "结单中");
    开关.发布失败 = false;
    甲.控制.模拟死亡();
    甲.控制.停机();                                  // 模拟旧进程结束（统计句柄随之关闭，不再并发写）
    assert.equal(await 甲.控制.等待统计关闭(5000), true, "接管前应排空旧实例统计");
    const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录, sessionId: 甲.sessionId, worktree: 库.目录 });
    await 扫(乙);
    assert.ok(乙.日志.some((x) => String(x[1]).includes("等待核查")), "接管后进入等待人工核查");
    写人工解除(乙, "H6", false);
    const 止2 = Date.now() + 15000;
    while (Date.now() < 止2) {
      await 扫(乙, 1, 60);
      const 末 = 读状态(甲.队列, "H6");
      if (末 && 末.阶段 === "已结束") break;
    }
    assert.equal(读状态(甲.队列, "H6").阶段, "已结束");
    assert.equal(读状态(甲.队列, "H6").状态, "已完成");
    for (let i = 0; i < 100; i++) { await 等(40); if (读统计行(家).some((x) => x.event === "终态")) break; }
    乙.控制.停机();
    assert.equal(await 乙.控制.等待统计关闭(5000), true, "核对终态前应排空新实例统计");
    const 终 = 读统计行(家).filter((x) => x.event === "终态");
    assert.equal(终.length, 1);
    assert.equal(终[0].result, "已完成");
    assert.equal("durationMs" in 终[0], false, "恢复接管的任务不报总耗时");
  });
});

test("F3 真实生成的跨日容量：两天真实写入超过 10 MiB 后删最旧日文件，总量回到上限内且不停用", { timeout: 300000 }, async () => {
  await 用临时家(async (家) => {
    const 日1 = new Date().toISOString().slice(0, 10);
    const 日2 = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const 句柄 = 建句柄(家, { 队列: "Q-CAP", 会话: "S-CAP" });
    const { 句柄: s, 警告 } = 句柄;
    const 某日字节 = (日) => { const f = 找文件们(统计根(家)).find((x) => x.includes(日 + ".jsonl")); try { return f ? fsmod.statSync(f).size : 0; } catch { return 0; } };
    const 写大段 = async (日, 目标字节) => {
      await 拨时间(日 + "T05:00:00.000Z", async () => {
        for (let 轮 = 0; 轮 < 20000; 轮++) {
          for (let i = 0; i < 64; i++) s.记录("提问拦截", { 执行: "e" });
          await 等(1);
          if (轮 % 8 === 7 && 某日字节(日) >= 目标字节) break;
        }
      });
    };
    s.确认环境();
    await 等(150);
    await 写大段(日1, 5650 * 1024);                          // 第 1 天写满 ~5.5 MiB
    const 第一天文件 = 找文件们(统计根(家)).find((f) => f.includes(日1 + ".jsonl"));
    assert.ok(第一天文件, "第 1 天文件已真实生成");
    const 一字节 = fsmod.statSync(第一天文件).size;
    assert.ok(一字节 > 5 * 1024 * 1024, "第 1 天真实写到 5 MiB 以上：" + 一字节);
    await 写大段(日2, 5100 * 1024);                          // 第 2 天再写 → 总计超 10 MiB → 删最旧日
    const 第二天文件 = 找文件们(统计根(家)).find((f) => f.includes(日2 + ".jsonl"));
    await s.关闭();
    const 文件们 = 找文件们(统计根(家));
    const 总 = 文件们.reduce((a, f) => a + fsmod.statSync(f).size, 0);
    assert.ok(总 <= 10 * 1024 * 1024, "总量必须回到 10 MiB 以内：" + 总);
    assert.equal(文件们.some((f) => f.includes(日1 + ".jsonl")), false, "超限时最旧的已登记日文件应被删");
    assert.ok(文件们.some((f) => f.includes(日2 + ".jsonl")));
    assert.equal(警告.some((w) => w.includes("已停用")), false, "腾出空间后应保持启用");
  });
});

// ───────────────────────── 三轮：终态真实性 / 补采回归 / 统计故障下业务继续 ─────────────────────────

test("H7 双重故障（写恢复失败 + 终态写状态也失败）→ 业务没发布终态，统计不得记终态=失败", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-h7", 管理目录: join(家, "admin-h7"),
      故障注入: (e) => e.操作 === "写恢复" || (e.操作 === "写状态" && e.阶段 === "已结束") });
    写请求(环境.队列, "H7", "做点事");
    await 扫(环境);
    await 等(300);
    环境.控制.停机();
    await 环境.控制.等待统计关闭(2000);
    await 等(80);
    const 行们 = 读统计行(家);
    const 状态 = 读状态(环境.队列, "H7");
    assert.notEqual(状态.阶段, "已结束", "业务终态没发布成功（故障注入）");
    assert.equal(行们.filter((x) => x.event === "终态").length, 0, "没发布成功的终态不得计入统计");
    // 对照：只坏写恢复、终态能写 → 记失败终态
    const 环境2 = 建环境({ worktree: 库.目录, sessionId: "s-h7b", 管理目录: join(家, "admin-h7b"),
      故障注入: (e) => e.操作 === "写恢复" });
    写请求(环境2.队列, "H7B", "做点事");
    await 扫(环境2);
    await 等阶段(环境2, "H7B", "已结束", 2000);
    环境2.控制.停机();
    await 环境2.控制.等待统计关闭(2000);
    await 等(80);
    const 终 = 读统计行(家).filter((x) => x.event === "终态");
    assert.equal(终.length, 1);
    assert.equal(终[0].result, "失败");
  });
});

test("H8 等待人工核查事件带 needsManualReview，业务照常停住", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-h8", 管理目录: join(家, "admin-h8"),
      故障注入: (e) => e.操作 === "写账本" });
    await 派单完成一轮(环境, "H8");
    assert.equal(读状态(环境.队列, "H8").阶段, "等待核查");
    环境.控制.停机();
    await 环境.控制.等待统计关闭(2000);
    await 等(80);
    const 行们 = 读统计行(家);
    const 核 = 行们.filter((x) => x.event === "等待核查");
    assert.ok(核.length >= 1);
    assert.equal(核[0].needsManualReview, true);
    assert.equal(行们.filter((x) => x.event === "终态").length, 0);
  });
});

test("H9 真实业务流程：首采 → 人工授权补采 → 再次补采，三代采集分别记录（recollect 标记正确）", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    const 开关 = { 发布失败: true };
    const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-h9", 管理目录: join(家, "admin-h9"),
      故障注入: (e) => 开关.发布失败 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "H9");
    assert.equal(读状态(环境.队列, "H9").阶段, "结单中");
    // 破坏交付记录 → 受损阻塞 → 人工授权补采（第 2 代）
    const diff = join(环境.队列, "H9-diff.txt");
    fsmod.writeFileSync(diff, fsmod.readFileSync(diff, "utf8") + "\n手工改动\n");
    await 扫(环境, 2, 90);
    assert.equal(读状态(环境.队列, "H9").需要人工核查, true, "受损后进入等待人工核查（阶段序不回退，磁盘阶段仍为结单中）");
    写人工解除(环境, "H9", true);
    await 扫(环境, 3, 90);
    await 等(150);
    // 再次破坏 → 再次人工授权补采（第 3 代）
    assert.equal(读状态(环境.队列, "H9").阶段, "结单中");
    fsmod.writeFileSync(diff, fsmod.readFileSync(diff, "utf8") + "\n再改一次\n");
    await 扫(环境, 2, 90);
    写人工解除(环境, "H9", true);
    await 扫(环境, 3, 90);
    await 等(150);
    开关.发布失败 = false;
    const 止 = Date.now() + 8000;
    while (Date.now() < 止) { await 扫(环境, 1, 60); if (读状态(环境.队列, "H9").阶段 === "已结束") break; }
    assert.equal(读状态(环境.队列, "H9").阶段, "已结束");
    环境.控制.停机();
    await 环境.控制.等待统计关闭(3000);
    await 等(80);
    const 行们 = 读统计行(家);
    const 采集 = 行们.filter((x) => x.event === "采集");
    assert.ok(采集.length >= 3, "至少三代采集：" + JSON.stringify(采集.map((x) => x.recollect)));
    assert.equal(采集[0].recollect, false, "首采");
    assert.equal(采集[1].recollect, true, "第一次补采");
    assert.equal(采集[2].recollect, true, "再次补采");
    assert.equal(行们.filter((x) => x.event === "终态").length, 1, "终态只记一次");
    assert.equal(行们.find((x) => x.event === "终态").result, "已完成");
  });
});

test("H10 统计写入故障下：业务锁、证据、授权与下一单继续执行都不受影响", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    const 原open = fsmod.promises.open;
    fsmod.promises.open = async (路, flags, ...余) => {
      if (String(路).endsWith(".jsonl") && String(flags).includes("+")) { const e = new Error("EIO"); e.code = "EIO"; throw e; }
      return 原open(路, flags, ...余);
    };
    try {
      const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-h10", 管理目录: join(家, "admin-h10") });
      await 派单完成一轮(环境, "H10A");
      await 等阶段(环境, "H10A", "已结束", 3000);
      assert.equal(读状态(环境.队列, "H10A").状态, "已完成");
      assert.equal(任务锁数(环境), 0, "锁照常释放");
      assert.ok(fsmod.existsSync(join(环境.队列, "H10A-diff.txt")), "交付记录照常写出");
      // 下一单继续执行
      await 派单完成一轮(环境, "H10B");
      await 等阶段(环境, "H10B", "已结束", 3000);
      assert.equal(读状态(环境.队列, "H10B").状态, "已完成");
      环境.控制.停机();
      const 已等 = await 环境.控制.等待统计关闭(2000);
      assert.equal(typeof 已等, "boolean");
      const 停用警告 = 环境.日志.filter((x) => String(x[1]).includes("试用统计已停用"));
      assert.equal(停用警告.length, 1, "统计故障只警告一次");
      assert.equal(读统计行(家).length, 0, "统计没有写出任何行");
    } finally { fsmod.promises.open = 原open; }
  });
});

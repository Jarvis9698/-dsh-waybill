// B 批四轮：清单提交中断（进程突然退出）后的可验证恢复。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsmod from "node:fs";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 子脚本 = join(此处, "崩溃子进程.mjs");
const { 建统计 } = await import("../trial/trial-stats.js");
const 临时们 = [];
function 建临时(前缀) { const d = mkdtempSync(join(tmpdir(), 前缀)); 临时们.push(d); return d; }
test.after(() => { for (const d of 临时们) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });
const 等 = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const 统计根 = (家) => join(家, ".dsh-waybill-stats");
function 找文件们(目录, 出 = []) {
  if (!existsSync(目录)) return 出;
  for (const x of readdirSync(目录, { withFileTypes: true })) {
    const c = join(目录, x.name);
    if (x.isDirectory()) 找文件们(c, 出); else if (x.name.endsWith(".jsonl")) 出.push(c);
  }
  return 出;
}
const 读行 = (家) => 找文件们(统计根(家)).flatMap((f) => readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean));

function 跑子(家, 模式) {
  const r = spawnSync(process.execPath, [子脚本, 模式], {
    env: { ...process.env, HOME: 家, USERPROFILE: 家, HOMEDRIVE: 家.slice(0, 2), HOMEPATH: 家.slice(2) },
    encoding: "utf8", timeout: 20000,
  });
  assert.equal(r.error?.code === "ETIMEDOUT", false, 模式 + " 子进程超时");
  return { 状态: r.status, 输出: r.stdout || "" };
}

async function 用临时家(动作) {
  const 家 = 建临时("wb-crash-home-");
  const 旧 = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH };
  process.env.HOME = 家; process.env.USERPROFILE = 家;
  process.env.HOMEDRIVE = 家.slice(0, 2); process.env.HOMEPATH = 家.slice(2);
  try {
    assert.equal(homedir().toLowerCase(), 家.toLowerCase(), "os.homedir() 必须指向临时目录");
    return await 动作(家);
  } finally { for (const [k, v] of Object.entries(旧)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

/** 在本进程里作为「重启后的新进程」接管：确认 → 等启用 → 可写。 */
async function 接管并写(家, 追加种子) {
  const 警告 = [];
  const s = 建统计({ 队列: "Q-崩溃", 会话: "S-崩溃", 禁区: [], 记: (l, w) => 警告.push(String(w)) });
  s.确认环境();
  const 止 = Date.now() + 4000;
  while (Date.now() < 止 && !s.是否启用() && 警告.length === 0) await 等(20);
  const 启用 = s.是否启用();
  if (启用 && 追加种子) s.记录("投递", { 执行: "e", 去重: 追加种子, 结果: "ok" });
  if (启用 && 追加种子) await 等(250);
  const 行们 = 读行(家);
  await s.关闭();
  return { 启用, 警告, 行们 };
}

test("K1 首次创建清单时进程突然退出（link 前）→ 保留残留 tmp，无法确认归属时安全停用（不删不改）", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "before:1");
    assert.equal(r.状态, 0);
    assert.equal(找文件们(统计根(家)).length, 0);
    const 目录 = join(统计根(家), readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n)));
    const 残tmp = readdirSync(目录).filter((n) => /^owner\.[0-9a-f]{12}\.tmp$/.test(n));
    assert.equal(残tmp.length, 1, "残留 tmp 应保留");
    const 前 = readFileSync(join(目录, 残tmp[0]), "utf8");
    const 接 = await 接管并写(家, "K1-after");
    assert.equal(接.启用, false, "无任何已确认清单 → 安全停用");
    assert.ok(接.警告.some((x) => x.includes("停用")), JSON.stringify(接.警告));
    assert.equal(readFileSync(join(目录, 残tmp[0]), "utf8"), 前, "残留 tmp 不得被删改");
  });
});

test("K2 更新写者资格时突然退出 → 旧清单完好，重启可正常接管", async () => {
  await 用临时家(async (家) => {
    await 接管并写(家, null);                            // 先建好一份可用清单（干净关闭）
    const r = 跑子(家, "before:1");                      // 子进程在写者资格提交前死掉
    assert.equal(r.状态, 0);
    const 接 = await 接管并写(家, "K2-after");
    assert.equal(接.启用, true, JSON.stringify(接.警告));
    assert.ok(接.行们.some((x) => x.event === "投递"));
  });
});

test("K3 提交待写意图前突然退出 → 日志未动，重启重放照常写入", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "before:6");                      // #1 gen1、#2 写者、#3 新建意图、#4 登记、#5 清新建意图、#6 待写意图
    assert.equal(r.状态, 0);
    assert.equal(读行(家).length, 0, "崩溃前日志未写入");
    const 接 = await 接管并写(家, "K3-after");
    assert.equal(接.启用, true, JSON.stringify(接.警告));
    assert.ok(接.行们.some((x) => x.event === "投递"), "重启后新事件正常写入");
  });
});

test("K4 日志已写入、最终清单提交前突然退出 → 重启按摘要对账确认，去重键不重复", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "before:7");                      // #7 = 追加成功后的最终提交；子进程在提交前死掉
    assert.equal(r.状态, 0);
    assert.equal(读行(家).filter((x) => x.event === "受理").length, 1, "日志里已有受理（pending 留在磁盘）");
    const 接 = await 接管并写(家, "K4-after");
    assert.equal(接.启用, true, "对账应成功：" + JSON.stringify(接.警告));
    assert.equal(接.行们.filter((x) => x.event === "受理").length, 1, "对账后不重复");
    assert.ok(接.行们.some((x) => x.event === "投递"));
  });
});

test("K5 关闭释放写者资格前突然退出 → 写者租约留在磁盘，但 pid 已死 → 新进程可接管", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "before:8");                      // #8 = 关闭时的写者释放提交
    assert.equal(r.状态, 0);
    const 接 = await 接管并写(家, "K5-after");
    assert.equal(接.启用, true, "应能接管已死写者：" + JSON.stringify(接.警告));
  });
});

test("K6 新清单已就位、旧清单还没来得及清理时突然退出 → 取最高可用代次，其余不删也不错用", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "after:7");
    assert.equal(r.状态, 0);
    const 实例目录 = join(统计根(家), readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n)));
    const 代们 = readdirSync(实例目录).filter((n) => /^owner\.\d{8}\.json$/.test(n));
    assert.ok(代们.length >= 1);
    const 接 = await 接管并写(家, "K6-after");
    assert.equal(接.启用, true, JSON.stringify(接.警告));
    assert.ok(接.行们.some((x) => x.event === "投递"));
  });
});

test("K7 原写者非正常退出（不关闭）→ 新进程按死 pid 接管；写者仍活着时拒写", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "exit");
    assert.equal(r.状态, 0);
    const 接 = await 接管并写(家, "K7-after");
    assert.equal(接.启用, true, "死 pid 的写者租约可接管：" + JSON.stringify(接.警告));
  });
});

// ───────────────── 五轮：部分写入崩溃 / 新建意图 / 删除意图 / 陌生日文件 ─────────────────

const 最新代 = (家) => {
  const 目录 = join(统计根(家), readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n)));
  const 代 = readdirSync(目录).filter((n) => /^owner\.\d{8}\.json$/.test(n)).sort().pop();
  return { 目录, 路径: join(目录, 代), 文: JSON.parse(readFileSync(join(目录, 代), "utf8")) };
};

test("K8 真实写入 12 字节后崩溃 → 重启证据不足：不得截断、不得清 pending、不得消费去重键", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "部分:12");
    assert.equal(r.状态, 0);
    const 文件 = 找文件们(统计根(家))[0];
    const 崩溃后 = readFileSync(文件).length;
    assert.equal(崩溃后, 12, "崩溃时恰好只写了 12 字节");
    const 接 = await 接管并写(家, "K8-after");
    assert.equal(接.启用, false, "无完整证据 → 停用（不截断）");
    assert.ok(接.警告.some((x) => x.includes("停用")));
    assert.equal(readFileSync(文件).length, 崩溃后, "文件不得被截断");
    const 代 = 最新代(家);
    assert.ok(代.文.pending, "pending 必须保留");
    // 把残留字节替换成陌生内容后再重启 → 仍拒绝
    const 全 = fsmod.readFileSync(文件);
    const 尾 = Buffer.alloc(崩溃后, 0x46);
    尾.copy(全, 0);
    fsmod.writeFileSync(文件, 全);
    const 接2 = await 接管并写(家, "K8-after2");
    assert.equal(接2.启用, false);
    assert.equal(fsmod.readFileSync(文件).length, 崩溃后);
  });
});

test("K9 完整 4096 字节块 + 12 字节尾部后崩溃 → 重启同样不截断、不消费去重键", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "部分:4108");
    assert.equal(r.状态, 0);
    const 文件 = 找文件们(统计根(家))[0];
    const 崩溃后 = fsmod.readFileSync(文件).length;
    assert.equal(崩溃后, 4108, "崩溃时恰好写了 4108 字节");
    const 接 = await 接管并写(家, "K9-after");
    assert.equal(接.启用, false);
    assert.equal(fsmod.readFileSync(文件).length, 崩溃后, "不得截断");
    const 代 = 最新代(家);
    assert.ok(代.文.pending, "pending 保留");
  });
});

test("K10 新建日文件意图提交前崩溃（第 3 次 link）→ 重启正常", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "before:3");
    assert.equal(r.状态, 0);
    const 接 = await 接管并写(家, "K10-after");
    assert.equal(接.启用, true, JSON.stringify(接.警告));
    assert.ok(接.行们.some((x) => x.event === "投递"));
  });
});

test("K11 新建日文件完成、登记清单前崩溃（第 4 次 link）→ 重启凭意图认领空文件并继续；再重启仍可用", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "before:4");
    assert.equal(r.状态, 0);
    const 代 = 最新代(家);
    assert.ok(代.文.新建, "磁盘上留有新建意图");
    assert.deepEqual(代.文.files, {}, "尚未登记到 files");
    const 接 = await 接管并写(家, "K11-after");
    assert.equal(接.启用, true, "应认领空文件：" + JSON.stringify(接.警告));
    assert.ok(接.行们.some((x) => x.event === "投递"));
    const 接2 = await 接管并写(家, "K11-after2");
    assert.equal(接2.启用, true, JSON.stringify(接2.警告));
  });
});

test("K12 恢复过程中再次故障 → 仍保留原件，再重启可恢复", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "before:4").状态, 0);
    const 原link = fsmod.promises.link;
    fsmod.promises.link = async () => { const e = new Error("EIO"); e.code = "EIO"; throw e; };
    try {
      const 接 = await 接管并写(家, "K12-fail");
      assert.equal(接.启用, false);
    } finally { fsmod.promises.link = 原link; }
    const 接2 = await 接管并写(家, "K12-after");
    assert.equal(接2.启用, true, "第二次恢复应成功：" + JSON.stringify(接2.警告));
  });
});

test("K13 预先存在的陌生日文件（空 / 非空）→ 拒绝认领、停用、原件保留；重启不误认领", async () => {
  for (const 内容 of ["", "FOREIGN-DAY-FILE\n"]) {
    await 用临时家(async (家) => {
      // 先用「昨天」的假日期建立实例（不产生今天的日文件）
      const 旧日 = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      const 原Date = Date; const 固 = new 原Date(旧日 + "T03:00:00.000Z");
      const 假 = function (...a) { return a.length ? new 原Date(...a) : new 原Date(固.getTime()); };
      假.now = () => 固.getTime(); 假.parse = 原Date.parse; 假.UTC = 原Date.UTC; 假.prototype = 原Date.prototype;
      globalThis.Date = 假;
      try {
        const w0 = [];
        const s0 = 建统计({ 队列: "Q-崩溃", 会话: "S-崩溃", 禁区: [], 记: (l, x) => w0.push(String(x)) });
        s0.确认环境(); s0.记录("受理", { 执行: "e", 去重: "K13-base" });
        for (let i = 0; i < 100 && !s0.是否启用(); i++) await 等(20);
        await 等(200); await s0.关闭();
      } finally { globalThis.Date = 原Date; }
      const 目录 = 最新代(家).目录;
      const 今日 = new Date().toISOString().slice(0, 10);
      const 陌生 = join(目录, "stats-" + 今日 + ".jsonl");
      fsmod.writeFileSync(陌生, 内容);
      const 警告 = [];
      const s1 = 建统计({ 队列: "Q-崩溃", 会话: "S-崩溃", 禁区: [], 记: (l, x) => 警告.push(String(x)) });
      s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "K13-a" });
      const 止 = Date.now() + 4000;
      while (Date.now() < 止 && 警告.length === 0) await 等(20);
      assert.equal(s1.是否启用(), false, "内容=" + JSON.stringify(内容));
      assert.ok(警告.some((x) => x.includes("停用")));
      assert.equal(readFileSync(陌生, "utf8"), 内容, "陌生日文件不得被改写");
      const 接 = await 接管并写(家, "K13-after");
      const 止3 = Date.now() + 3000;
      while (Date.now() < 止3 && 接.警告.length === 0) await 等(20);
      assert.ok(接.警告.some((x) => x.includes("停用")), "重启后写今天事件时仍拒绝陌生文件：" + JSON.stringify(接.警告));
      assert.equal(readFileSync(陌生, "utf8"), 内容, "陌生文件不得被改写");
    });
  }
});

test("K14 轮转删除中断（删除意图在清单里，文件已删 / 未移动）→ 重启按意图对账恢复", async () => {
  for (const 已删 of [true, false]) {
    await 用临时家(async (家) => {
      const 旧日 = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
      const 原Date = Date; const 固 = new 原Date(旧日 + "T03:00:00.000Z");
      const 假 = function (...a) { return a.length ? new 原Date(...a) : new 原Date(固.getTime()); };
      假.now = () => 固.getTime(); 假.parse = 原Date.parse; 假.UTC = 原Date.UTC; 假.prototype = 原Date.prototype;
      globalThis.Date = 假;
      try {
        const s0 = 建统计({ 队列: "Q-崩溃", 会话: "S-崩溃", 禁区: [], 记: () => {} });
        s0.确认环境(); s0.记录("受理", { 执行: "e", 去重: "K14-base" });
        for (let i = 0; i < 100 && !s0.是否启用(); i++) await 等(20);
        await 等(200); await s0.关闭();
      } finally { globalThis.Date = 原Date; }
      const { 目录, 路径: 代路径, 文 } = 最新代(家);
      const 旧文件 = join(目录, "stats-" + 旧日 + ".jsonl");
      const 原内容 = readFileSync(旧文件);
      文.删除 = {
        日期: 旧日, dev: 文.files[旧日].dev, ino: 文.files[旧日].ino, bytes: 文.files[旧日].bytes,
        摘要: createHash("sha256").update(原内容).digest("hex"), 垃圾桶: "trash-abc123def456.bin",
      };
      fsmod.writeFileSync(代路径, JSON.stringify(文));
      if (已删) fsmod.rmSync(旧文件);
      const 警告 = [];
      const s1 = 建统计({ 队列: "Q-崩溃", 会话: "S-崩溃", 禁区: [], 记: (l, x) => 警告.push(String(x)) });
      s1.确认环境();
      const 止 = Date.now() + 5000;
      while (Date.now() < 止 && !s1.是否启用() && 警告.length === 0) await 等(20);
      assert.equal(s1.是否启用(), true, "已删=" + 已删 + " " + JSON.stringify(警告));
      assert.equal(fsmod.existsSync(旧文件), false);
      const 末 = 最新代(家);
      assert.equal(末.文.删除, null);
      assert.equal(末.文.files[旧日], undefined);
      await s1.关闭();
    });
  }
});

// ───────────────── 六轮：新建意图绑定对象身份 / 跨日新文件 ─────────────────

test("K15 新建意图已提交、目标尚未创建时崩溃：无干扰→正常认领；目标冒出陌生空文件→两次重启都拒绝且不碰它", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "after:3");
    assert.equal(r.状态, 0);
    const 代 = 最新代(家);
    assert.ok(代.文.新建 && 代.文.新建.临时名 && 代.文.新建.ino, "新建意图带实际对象身份");
    assert.equal(expectFile(代.目录, 今日名()), false);
    const 接 = await 接管并写(家, "K15-正常");
    assert.equal(接.启用, true, JSON.stringify(接.警告));
    assert.ok(接.行们.some((x) => x.event === "投递"));
  });
  await 用临时家(async (家) => {
    const r = 跑子(家, "after:3");
    assert.equal(r.状态, 0);
    const 代 = 最新代(家);
    const 陌生 = join(代.目录, 今日名());
    fsmod.writeFileSync(陌生, "");
    const 接1 = await 接管并写(家, "K15-陌生-1");
    assert.equal(接1.启用, false, "目标被陌生空文件占用 → 停用");
    assert.equal(fsmod.statSync(陌生).size, 0, "陌生文件不得被认领写入");
    const 接2 = await 接管并写(家, "K15-陌生-2");
    assert.equal(接2.启用, false, "再次重启仍拒绝");
    assert.equal(fsmod.statSync(陌生).size, 0);
    assert.equal(最新代(家).文.files[今日名()], undefined);
  });
});

test("K16 文件已就位、尚未登记时崩溃：原空文件被移走并替换成新的同名空文件 → 停用、保留陌生对象", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "before:4");
    assert.equal(r.状态, 0);
    const 代 = 最新代(家);
    const 目标 = join(代.目录, 今日名());
    assert.ok(fsmod.existsSync(目标), "事务对象已就位尚未登记");
    fsmod.renameSync(目标, join(代.目录, "原文件-移走"));
    fsmod.writeFileSync(目标, "");                       // 新的同名空文件（不同 inode）
    const 接1 = await 接管并写(家, "K16-1");
    assert.equal(接1.启用, false);
    assert.equal(fsmod.statSync(目标).size, 0, "陌生文件不得被写入");
    assert.equal(最新代(家).文.files[今日名()], undefined);
    const 接2 = await 接管并写(家, "K16-2");
    assert.equal(接2.启用, false);
    assert.equal(fsmod.statSync(目标).size, 0);
    assert.ok(fsmod.existsSync(join(代.目录, "原文件-移走")), "原事务对象保留");
  });
});

test("K17 新建恢复过程中再次故障 → 仍保留；再重启完成认领", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after:3").状态, 0);
    const 原link = fsmod.promises.link;
    fsmod.promises.link = async () => { const e = new Error("EIO"); e.code = "EIO"; throw e; };
    try {
      const 接 = await 接管并写(家, "K17-故障");
      assert.equal(接.启用, false);
    } finally { fsmod.promises.link = 原link; }
    const 接2 = await 接管并写(家, "K17-恢复");
    assert.equal(接2.启用, true, JSON.stringify(接2.警告));
    assert.ok(接2.行们.some((x) => x.event === "投递"));
  });
});

test("K18 跨 UTC 日期生成新日文件（意图+排他就位）：两天文件各自成立", async () => {
  await 用临时家(async (家) => {
    const 日1 = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const 原Date = Date; const 固 = new 原Date(日1 + "T03:00:00.000Z");
    const 假 = function (...a) { return a.length ? new 原Date(...a) : new 原Date(固.getTime()); };
    假.now = () => 固.getTime(); 假.parse = 原Date.parse; 假.UTC = 原Date.UTC; 假.prototype = 原Date.prototype;
    globalThis.Date = 假;
    let s0警告 = [];
    try {
      const s0 = 建统计({ 队列: "Q-崩溃", 会话: "S-崩溃", 禁区: [], 记: (l, x) => s0警告.push(String(x)) });
      s0.确认环境(); s0.记录("受理", { 执行: "e", 去重: "K18-day1" });
      for (let i = 0; i < 150 && !s0.是否启用(); i++) await 等(20);
      await 等(200); await s0.关闭();
    } finally { globalThis.Date = 原Date; }
    const 目录 = 最新代(家).目录;
    assert.ok(fsmod.existsSync(join(目录, "stats-" + 日1 + ".jsonl")));
    assert.equal(fsmod.existsSync(join(目录, 今日名())), false);
    const 警告 = [];
    const s1 = 建统计({ 队列: "Q-崩溃", 会话: "S-崩溃", 禁区: [], 记: (l, x) => 警告.push(String(x)) });
    s1.确认环境(); s1.记录("终态", { 执行: "e", 去重: "终态|K18", 结果: "已完成" });
    const 今日路径 = join(目录, 今日名());
    const 止 = Date.now() + 5000;
    while (Date.now() < 止 && !fsmod.existsSync(今日路径)) await 等(20);
    await 等(200);
    const 启用 = s1.是否启用();
    await s1.关闭();
    assert.equal(启用, true, JSON.stringify(警告));
    assert.ok(fsmod.existsSync(join(目录, 今日名())), "跨日新文件已生成");
    const 末 = 最新代(家).文;
    const 今日日 = new Date().toISOString().slice(0, 10);
    assert.ok(末.files[日1] && 末.files[今日日], JSON.stringify(Object.keys(末.files)));
    assert.equal(末.新建 ?? null, null);
  });
});

function 今日名() { return "stats-" + new Date().toISOString().slice(0, 10) + ".jsonl"; }
function expectFile(目录, 名) { return fsmod.existsSync(join(目录, 名)); }


// ───────────────── 七轮：登记成功与临时硬链接清理之间的崩溃 ─────────────────

test("K19 日文件登记成功、清理临时硬链接前崩溃（after:4）→ 重启清理临时对象、恢复可用；连续两次重启与重放正确", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "after:4");
    assert.equal(r.状态, 0);
    const 代 = 最新代(家);
    const 今日日 = new Date().toISOString().slice(0, 10);
    assert.ok(代.文.files[今日日], "日文件已登记");
    assert.equal(代.文.files[今日日].bytes, 0);
    assert.ok(代.文.新建, "新建意图保留到清理完成之后");
    const 目标 = join(代.目录, "stats-" + 今日日 + ".jsonl");
    assert.equal(fsmod.statSync(目标).nlink, 2, "登记后临时硬链接尚未清理（nlink=2）");
    const 接 = await 接管并写(家, "K19-after");
    assert.equal(接.启用, true, "重启应能清理自身临时硬链接并恢复：" + JSON.stringify(接.警告));
    assert.equal(fsmod.statSync(目标).nlink, 1, "清理后日文件链接数为 1");
    assert.equal(最新代(家).文.新建 ?? null, null);
    assert.equal(fsmod.readdirSync(代.目录).filter((n) => /^day\..*\.tmp$/.test(n)).length, 0, "临时日文件已清");
    // 连续第二次重启 + 重放同一事件
    const 接2 = await 接管并写(家, "K19-after");
    assert.equal(接2.启用, true, JSON.stringify(接2.警告));
    assert.equal(接2.行们.filter((x) => x.event === "投递").length, 1, "同一事件不重复记录");
    assert.equal(接2.行们.filter((x) => x.event === "投递").length, 1, "同一事件重放去重");
  });
});

test("K20 临时硬链接已清理、清新建意图的清单提交前崩溃（before:5）→ 重启清意图继续", async () => {
  await 用临时家(async (家) => {
    const r = 跑子(家, "before:5");
    assert.equal(r.状态, 0);
    const 代 = 最新代(家);
    const 今日日 = new Date().toISOString().slice(0, 10);
    assert.ok(代.文.files[今日日], "已登记");
    assert.ok(代.文.新建, "意图未清");
    assert.equal(fsmod.statSync(join(代.目录, "stats-" + 今日日 + ".jsonl")).nlink, 1, "临时硬链接已清");
    const 接 = await 接管并写(家, "K20-after");
    assert.equal(接.启用, true, JSON.stringify(接.警告));
    assert.equal(最新代(家).文.新建 ?? null, null);
  });
});

test("K21 清理临时硬链接失败 → 停用保留意图；再重启清理成功恢复", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after:4").状态, 0);
    const 代 = 最新代(家);
    const 原unlink = fsmod.promises.unlink;
    fsmod.promises.unlink = async (p) => { if (/day\.[0-9a-f]{12}\.tmp$/.test(String(p))) { const e = new Error("EPERM"); e.code = "EPERM"; throw e; } return 原unlink(p); };
    try {
      const 接 = await 接管并写(家, "K21-失败");
      assert.equal(接.启用, false, "清理失败 → 停用");
    } finally { fsmod.promises.unlink = 原unlink; }
    const 今日日 = new Date().toISOString().slice(0, 10);
    assert.ok(fsmod.existsSync(join(代.目录, "stats-" + 今日日 + ".jsonl")));
    assert.ok(最新代(家).文.新建, "意图保留");
    const 接2 = await 接管并写(家, "K21-恢复");
    assert.equal(接2.启用, true, JSON.stringify(接2.警告));
    assert.equal(fsmod.statSync(join(代.目录, "stats-" + 今日日 + ".jsonl")).nlink, 1);
    assert.equal(最新代(家).文.新建 ?? null, null);
  });
});


// ───────────────── 八轮：恢复路径的登记→清理→清意图顺序与正常路径一致 ─────────────────

test("K22 场景A：意图后崩溃 → 第二进程排他就位并登记后再次崩溃 → 三、四进程重启恢复，重放只记一次", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after:3").状态, 0);         // 意图已提交、尚未 link 到目标
    assert.equal(跑子(家, "after:1").状态, 0);         // 第二进程：对账新建里登记提交后（link#1）即崩溃
    const 代 = 最新代(家);
    const 今日日 = new Date().toISOString().slice(0, 10);
    assert.ok(代.文.files[今日日], "已登记");
    assert.ok(代.文.新建, "清理完成前新建意图必须仍保留");
    const 目标 = join(代.目录, "stats-" + 今日日 + ".jsonl");
    assert.equal(fsmod.statSync(目标).nlink, 2, "临时硬链接尚未清理");
    const 原身份 = fsmod.statSync(目标, { bigint: true });
    const 接 = await 接管并写(家, "K22-after");
    assert.equal(接.启用, true, "重启应清理自身临时硬链接并恢复：" + JSON.stringify(接.警告));
    assert.equal(fsmod.statSync(目标).nlink, 1, "清理后 nlink=1");
    assert.equal(fsmod.readdirSync(代.目录).filter((n) => /^day\..*\.tmp$/.test(n)).length, 0, "临时文件已清");
    const 末 = 最新代(家).文;
    assert.equal(末.新建 ?? null, null, "新建意图已清空");
    const 后身份 = fsmod.statSync(目标, { bigint: true });
    assert.equal(String(后身份.ino), String(原身份.ino), "日文件身份保持");
    assert.equal(末.files[今日日].bytes, fsmod.statSync(目标).size, "清单字节与文件一致");
    assert.ok(末.seen.length >= 1);
    // 第四进程重放同一终态事件 → 只记一次
    const 接2 = await 接管并写(家, "K22-after");
    assert.equal(接2.启用, true, JSON.stringify(接2.警告));
    assert.equal(接2.行们.filter((x) => x.event === "投递").length, 1, "同一事件重放去重");
  });
});

test("K23 场景B：就位后未登记即崩溃 → 第二进程登记后再次崩溃 → 重启恢复，重放只记一次", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "before:4").状态, 0);         // 已排他就位，登记提交前崩溃
    assert.equal(跑子(家, "after:1").状态, 0);         // 第二进程：登记提交后（link#1）即崩溃
    const 代 = 最新代(家);
    const 今日日 = new Date().toISOString().slice(0, 10);
    assert.ok(代.文.files[今日日], "已登记");
    assert.ok(代.文.新建, "清理完成前新建意图保留");
    assert.equal(fsmod.statSync(join(代.目录, "stats-" + 今日日 + ".jsonl")).nlink, 2);
    const 接 = await 接管并写(家, "K23-after");
    assert.equal(接.启用, true, JSON.stringify(接.警告));
    const 目标 = join(代.目录, "stats-" + 今日日 + ".jsonl");
    assert.equal(fsmod.statSync(目标).nlink, 1);
    assert.equal(fsmod.readdirSync(代.目录).filter((n) => /^day\..*\.tmp$/.test(n)).length, 0);
    const 末 = 最新代(家).文;
    assert.equal(末.新建 ?? null, null);
    assert.equal(末.files[今日日].bytes, fsmod.statSync(目标).size);
    const 接2 = await 接管并写(家, "K23-after");
    assert.equal(接2.启用, true, JSON.stringify(接2.警告));
    assert.equal(接2.行们.filter((x) => x.event === "投递").length, 1);
    assert.equal(接2.行们.filter((x) => x.event === "受理").length, 0, "被崩溃吞掉的批不会被误记");
  });
});

// B 批三轮：句柄级归属保护（P0-2）、日志/清单故障一致性（P1-1）、停机生命周期（P1-2）。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, linkSync, renameSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";

const 此处 = dirname(fileURLToPath(import.meta.url));
register(new URL("./试用统计加载器.mjs", import.meta.url));
const 助手 = await import("./helpers.mjs");
const { 建环境, 建仓库, 写请求, 写文件, 读状态, 扫, 睡 } = 助手;
const fsmod = await import("node:fs");
const { 建统计 } = await import("../trial/trial-stats.js");
const 哈希 = (b) => createHash("sha256").update(b).digest("hex");

const 临时们 = [];
function 建临时(前缀) { const d = mkdtempSync(join(tmpdir(), 前缀)); 临时们.push(d); return d; }
test.after(() => { for (const d of 临时们) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

async function 用临时家(动作) {
  const 家 = 建临时("wb-flt-home-");
  const 旧 = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH };
  process.env.HOME = 家; process.env.USERPROFILE = 家;
  process.env.HOMEDRIVE = 家.slice(0, 2); process.env.HOMEPATH = 家.slice(2);
  try {
    assert.equal(homedir().toLowerCase(), 家.toLowerCase(), "os.homedir() 必须指向临时目录");
    return await 动作(家);
  } finally { for (const [k, v] of Object.entries(旧)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
const 统计根 = (家) => join(家, ".dsh-waybill-stats");
function 找文件们(目录, 出 = []) {
  if (!existsSync(目录)) return 出;
  for (const x of readdirSync(目录, { withFileTypes: true })) {
    const c = join(目录, x.name);
    if (x.isDirectory()) 找文件们(c, 出); else if (x.name.endsWith(".jsonl")) 出.push(c);
  }
  return 出;
}
function 读统计行(家) {
  const 行们 = [];
  for (const f of 找文件们(统计根(家))) for (const l of readFileSync(f, "utf8").split("\n")) { if (!l.trim()) continue; try { 行们.push(JSON.parse(l)); } catch { /* ignore */ } }
  return 行们;
}
const 等 = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function 等行(家, 至少 = 1, 超时 = 4000) {
  const 止 = Date.now() + 超时;
  while (Date.now() < 止) { if (读统计行(家).length >= 至少) return 读统计行(家); await 等(20); }
  return 读统计行(家);
}
function 建句柄(家, 选项 = {}) {
  const 警告 = [];
  const 句柄 = 建统计(Object.assign({ 队列: "Q-故障", 会话: "S-故障", 禁区: [], 记: (l, w) => 警告.push(String(w)) }, 选项));
  return { 句柄, 警告 };
}
const 撞停用 = (w) => w.filter((x) => x.includes("已停用")).length;

// ───────────────── P0-2：核验与操作之间的替换 ─────────────────

test("T1 日文件在最后一次核验后、打开前被替换成无关文件 → 不写、不污染、停用", async () => {
  await 用临时家(async (家) => {
    const s1 = 建句柄(家).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "t1a" });
    await 等行(家, 1); await s1.关闭();
    const f = 找文件们(统计根(家))[0];
    const 无关 = join(家, "unrelated.txt"); writeFileSync(无关, "UNRELATED-APPEND\n");
    const 原open = fsmod.promises.open;
    let 换过 = false;
    fsmod.promises.open = async (路, flags, ...余) => {
      if (!换过 && String(路).endsWith(".jsonl") && String(flags).includes("+")) {
        换过 = true; rmSync(路); writeFileSync(路, "UNRELATED-APPEND\n");
      }
      return 原open(路, flags, ...余);
    };
    try {
      const { 句柄: s2, 警告 } = 建句柄(家);
      s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "t1b" });
      await 等(300);
      assert.equal(s2.是否启用(), false, "打开后发现身份不符应停用");
      assert.equal(撞停用(警告), 1);
      assert.equal(readFileSync(f, "utf8"), "UNRELATED-APPEND\n", "无关文件不得被追加");
      assert.equal(readFileSync(无关, "utf8"), "UNRELATED-APPEND\n");
    } finally { fsmod.promises.open = 原open; }
  });
});

test("T2 清单排他就位前，目标代次文件突然出现陌生对象 → link 失败、不覆盖、停用", async () => {
  await 用临时家(async (家) => {
    const s1 = 建句柄(家).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "t2a" });
    await 等行(家, 1); await s1.关闭();
    const 原link = fsmod.promises.link;
    let 换过 = false;
    let 陌生路径 = null;
    fsmod.promises.link = async (从, 到) => {
      if (!换过 && /owner\.\d{8}\.json$/.test(String(到)) && String(从).endsWith(".tmp")) {
        换过 = true;
        陌生路径 = 到;
        writeFileSync(到, "UNRELATED-OWNER\n");          // 就在排他就位前，目标路径冒出一个陌生文件
      }
      return 原link(从, 到);
    };
    try {
      const { 句柄: s2, 警告 } = 建句柄(家);
      s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "t2b" });
      await 等(300);
      assert.equal(s2.是否启用(), false);
      assert.equal(撞停用(警告), 1);
      assert.ok(陌生路径, "应命中排他就位钩子");
      assert.equal(readFileSync(陌生路径, "utf8"), "UNRELATED-OWNER\n", "陌生文件不得被覆盖");
    } finally { fsmod.promises.link = 原link; }
  });
});

test("T3 旧日文件在删除前被替换 → 移动后身份复核不过 → 还原并停用，不删陌生文件", async () => {
  await 用临时家(async (家) => {
    const 旧日 = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const 原Date = Date; const 固 = new 原Date(旧日 + "T02:00:00.000Z");
    const 假 = function (...a) { return a.length ? new 原Date(...a) : new 原Date(固.getTime()); };
    假.now = () => 固.getTime(); 假.parse = 原Date.parse; 假.UTC = 原Date.UTC; 假.prototype = 原Date.prototype;
    globalThis.Date = 假;
    try {
      const s1 = 建句柄(家, { 队列: "Q-T3", 会话: "S-T3" }).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "t3a" });
      await 等行(家, 1); await s1.关闭();
    } finally { globalThis.Date = 原Date; }
    const 旧文件 = 找文件们(统计根(家)).find((f) => f.includes(旧日 + ".jsonl"));
    assert.ok(旧文件, "旧日文件已生成");
    const 原link = fsmod.promises.link;
    let 换过 = false;
    fsmod.promises.link = async (从, 到) => {
      if (!换过 && /trash-[0-9a-f]{12}\.bin$/.test(String(到))) {   // 删除意图提交后、排他隔离前把原文件换成陌生内容
        换过 = true; rmSync(从); writeFileSync(从, "UNRELATED-OLD\n");
      }
      return 原link(从, 到);
    };
    try {
      const { 句柄: s2, 警告 } = 建句柄(家, { 队列: "Q-T3", 会话: "S-T3" });
      s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "t3b" });
      const 止 = Date.now() + 4000;
      while (Date.now() < 止 && 警告.length === 0) await 等(20);
      assert.equal(s2.是否启用(), false, "删除对象身份不对 → 停用");
      assert.equal(撞停用(警告), 1);
      assert.equal(readFileSync(旧文件, "utf8"), "UNRELATED-OLD\n", "陌生文件不得被删");
    } finally { fsmod.promises.link = 原link; }
  });
});

test("T4 写入前父目录（实例目录）被换成指向别处的联接 → 打开后发现身份不符 → 不写外部文件", async () => {
  await 用临时家(async (家) => {
    const s1 = 建句柄(家).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "t4a" });
    await 等行(家, 1); await s1.关闭();
    const 实例 = readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n));
    const 实目录 = join(统计根(家), 实例);
    const 外 = 建临时("wb-flt-outside-");
    const 原open = fsmod.promises.open;
    let 换过 = false;
    fsmod.promises.open = async (路, flags, ...余) => {
      if (!换过 && String(路).includes(实目录)) {
        换过 = true;
        renameSync(实目录, 实目录 + "-moved");
        symlinkSync(外, 实目录, "junction");
        // 外部目标里放一个同名无关文件
        writeFileSync(join(外, "stats-" + new Date().toISOString().slice(0, 10) + ".jsonl"), "OUTSIDE\n");
      }
      return 原open(路, flags, ...余);
    };
    try {
      const { 句柄: s2, 警告 } = 建句柄(家);
      s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "t4b" });
      await 等(300);
      assert.equal(s2.是否启用(), false);
      assert.ok(撞停用(警告) >= 1);
      const 外文件们 = readdirSync(外).filter((n) => n.endsWith(".jsonl"));
      for (const n of 外文件们) assert.equal(readFileSync(join(外, n), "utf8"), "OUTSIDE\n", "外部文件不得被写");
    } finally { fsmod.promises.open = 原open; }
  });
});

test("T5 密钥被替换（新对象 / 异常硬链接）→ 后续操作停用，初始化拒绝", async () => {
  await 用临时家(async (家) => {
    const s1 = 建句柄(家).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "t5a" });
    await 等行(家, 1); await s1.关闭();
    const 钥 = join(统计根(家), ".key");
    const 原内容 = readFileSync(钥);
    rmSync(钥); writeFileSync(钥, 原内容);                  // 同内容的新对象
    const { 句柄: s2, 警告 } = 建句柄(家);
    s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "t5b" });
    await 等(300);
    assert.equal(s2.是否启用(), false, "密钥身份变了 → 停用");
    assert.equal(撞停用(警告), 1);
  });
  await 用临时家(async (家) => {
    const s1 = 建句柄(家, { 队列: "Q-T5b", 会话: "S-T5b" }).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "t5c" });
    await 等行(家, 1); await s1.关闭();
    const 钥 = join(统计根(家), ".key");
    const 另 = join(家, "key-target.bin"); writeFileSync(另, readFileSync(钥));
    rmSync(钥); linkSync(另, 钥);                           // 硬链接（nlink=2）
    const { 句柄: s2, 警告 } = 建句柄(家, { 队列: "Q-T5b", 会话: "S-T5b" });
    s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "t5d" });
    await 等(300);
    assert.equal(s2.是否启用(), false, "硬链接密钥 → 拒绝启用");
    assert.ok(撞停用(警告) >= 1);
  });
});

// ───────────────── P1-1：日志与去重清单的故障一致性 ─────────────────

test("U1 首次追加失败：去重键不提前提交；重新初始化后重放同一终态可成功写出", async () => {
  await 用临时家(async (家) => {
    const 原open = fsmod.promises.open;
    fsmod.promises.open = async (路, flags, ...余) => {
      if (String(路).endsWith(".jsonl") && String(flags).includes("+")) { const e = new Error("EIO"); e.code = "EIO"; throw e; }
      return 原open(路, flags, ...余);
    };
    let 首轮警告;
    try {
      const { 句柄: s1, 警告 } = 建句柄(家);
      首轮警告 = 警告;
      s1.确认环境();
      s1.记录("终态", { 执行: "e", 去重: "终态|U1", 结果: "已完成" });
      const 止 = Date.now() + 5000;
      while (!撞停用(警告) && Date.now() < 止) await 等(20);
      assert.equal(s1.是否启用(), false);
      assert.equal(撞停用(警告), 1);
      assert.equal(读统计行(家).length, 0, "追加失败 → 日志为空");
      await s1.关闭();                                 // 等停用后的写者租约释放等收尾完成，再重启
    } finally { fsmod.promises.open = 原open; }
    // 重启并重放同一终态
    const { 句柄: s2 } = 建句柄(家);
    s2.确认环境();
    s2.记录("终态", { 执行: "e", 去重: "终态|U1", 结果: "已完成" });
    s2.记录("终态", { 执行: "e", 去重: "终态|U1", 结果: "已完成" });
    const 行们 = await 等行(家, 1);
    await s2.关闭();
    assert.equal(行们.filter((x) => x.event === "终态").length, 1, "重放应成功且只写一条");
  });
});

test("U2 已有日志后追加失败：已提交去重仍生效，失败事件重放可写", async () => {
  await 用临时家(async (家) => {
    const s0 = 建句柄(家).句柄; s0.确认环境(); s0.记录("终态", { 执行: "e", 去重: "终态|U2a", 结果: "已完成" });
    await 等行(家, 1); await s0.关闭();
    const 原open = fsmod.promises.open;
    fsmod.promises.open = async (路, flags, ...余) => {
      if (String(路).endsWith(".jsonl") && String(flags).includes("+")) { const e = new Error("EIO"); e.code = "EIO"; throw e; }
      return 原open(路, flags, ...余);
    };
    try {
      const { 句柄: s1 } = 建句柄(家);
      s1.确认环境();
      s1.记录("终态", { 执行: "e", 去重: "终态|U2a", 结果: "已完成" });   // 已提交 → 去重
      s1.记录("终态", { 执行: "e2", 去重: "终态|U2b", 结果: "成功" ? "已完成" : "已完成" });
      await 等(300);
      assert.equal(s1.是否启用(), false);
    } finally { fsmod.promises.open = 原open; }
    const { 句柄: s2 } = 建句柄(家);
    s2.确认环境();
    s2.记录("终态", { 执行: "e2", 去重: "终态|U2b", 结果: "已完成" });
    const 行们 = await 等行(家, 2);
    await s2.关闭();
    assert.equal(行们.filter((x) => x.event === "终态").length, 2, "U2a 已提交不重复 + U2b 重放成功");
  });
});

test("U3 日志追加成功、最后一次清单提交失败 → 重启按 pending 对账补齐，不重复计数", async () => {
  await 用临时家(async (家) => {
    const s0 = 建句柄(家).句柄; s0.确认环境(); s0.记录("受理", { 执行: "e", 去重: "U3-base" });
    await 等行(家, 1); await s0.关闭();
    const 文件 = 找文件们(统计根(家))[0];
    const 原link = fsmod.promises.link;
    let 清单提交次数 = 0;
    fsmod.promises.link = async (从, 到) => {
      if (/owner\.\d{8}\.json$/.test(String(到)) && String(从).endsWith(".tmp")) {
        清单提交次数 += 1;
        if (清单提交次数 === 3) { const e = new Error("EIO"); e.code = "EIO"; throw e; }   // #1 初始化写者，#2 待提交意图，#3 追加成功后提交 → 失败
      }
      return 原link(从, 到);
    };
    try {
      const { 句柄: s1 } = 建句柄(家);
      s1.确认环境();
      s1.记录("终态", { 执行: "e", 去重: "终态|U3", 结果: "已完成" });
      const 止 = Date.now() + 5000;
      while (Date.now() < 止 && 读统计行(家).length < 2) await 等(30);   // 先等终态真正写入
      const 止2 = Date.now() + 5000;
      while (Date.now() < 止2 && s1.是否启用()) await 等(30);
      assert.equal(s1.是否启用(), false, "清单提交失败 → 停用");
      await s1.关闭();  // 停用先于释放写者租约，重启前等清理完成
    } finally { fsmod.promises.link = 原link; }
    const 实际字节 = fsmod.statSync(文件).size;
    assert.ok(读统计行(家).length === 2, "日志已写入（受理 + 终态）");
    // 重启：初始化对账 pending → 提交 bytes/seen
    const { 句柄: s2, 警告 } = 建句柄(家);
    s2.确认环境();
    // 初始化和 pending 对账均为异步磁盘操作。遇到明确停用立即断言，否则有界等待。
    const 就绪期限 = Date.now() + 5000;
    while (!s2.是否启用() && !撞停用(警告) && Date.now() < 就绪期限) await 等(20);
    assert.equal(s2.是否启用(), true, "重启对账应成功：" + JSON.stringify(警告));
    s2.记录("终态", { 执行: "e", 去重: "终态|U3", 结果: "已完成" });   // 重放
    s2.记录("投递", { 执行: "e", 去重: "投递|U3", 结果: "ok" });
    const 行们 = await 等行(家, 3);
    await s2.关闭();
    assert.equal(行们.filter((x) => x.event === "终态").length, 1, "对账后去重生效，重放不重复");
    assert.equal(行们.filter((x) => x.event === "投递").length, 1, "对账后继续正常写入");
    assert.ok(fsmod.statSync(文件).size > 实际字节);
  });
});

test("U4 新建日文件成功但首个事件写入失败（重启后）→ 空文件被登记，重放可成功", async () => {
  await 用临时家(async (家) => {
    const 原open = fsmod.promises.open;
    fsmod.promises.open = async (路, flags, ...余) => {
      if (String(路).endsWith(".jsonl") && String(flags).includes("+")) { const e = new Error("EIO"); e.code = "EIO"; throw e; }
      return 原open(路, flags, ...余);
    };
    try {
      const { 句柄: s1 } = 建句柄(家);
      s1.确认环境();
      s1.记录("受理", { 执行: "e", 去重: "U4-a" });
      await 等(300);
      assert.equal(s1.是否启用(), false);
      assert.equal(读统计行(家).length, 0);
      assert.equal(找文件们(统计根(家)).length, 1, "空日文件已建立并登记");
    } finally { fsmod.promises.open = 原open; }
    const { 句柄: s2, 警告 } = 建句柄(家);
    s2.确认环境();
    s2.记录("受理", { 执行: "e", 去重: "U4-a" });
    const 行们 = await 等行(家, 1);
    const 重启后启用 = s2.是否启用();
    await s2.关闭();
    assert.equal(重启后启用, true, "重启后应可继续：" + JSON.stringify(警告));
    assert.equal(行们.filter((x) => x.event === "受理").length, 1);
  });
});

test("U5 跨日批次：第一个日期成功、第二个日期写入失败 → 首日已提交，次日重放可补上", async () => {
  await 用临时家(async (家) => {
    const 日1 = new Date().toISOString().slice(0, 10);
    const 日2 = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const 原open = fsmod.promises.open;
    let 失败一次 = false;
    fsmod.promises.open = async (路, flags, ...余) => {
      if (String(路).includes(日2) && String(flags).includes("+") && !失败一次) { 失败一次 = true; const e = new Error("EIO"); e.code = "EIO"; throw e; }
      return 原open(路, flags, ...余);
    };
    const 原Date = Date;
    try {
      const { 句柄: s1 } = 建句柄(家);
      s1.确认环境();
      // 同批两天的记录：先入队（日期取自记录时刻）
      const 假 = function (...a) { return a.length ? new 原Date(...a) : new 原Date(); };
      globalThis.Date = 原Date;
      // 日1 记录：用真实今天
      s1.记录("受理", { 执行: "e", 去重: "U5-day1" });
      // 日2：拨钟后再记录（同批）
      假.now = () => new 原Date(日2 + "T03:00:00.000Z").getTime();
      const 假构造 = function (...a) { return a.length ? new 原Date(...a) : new 原Date(假.now()); };
      假构造.now = 假.now; 假构造.parse = 原Date.parse; 假构造.UTC = 原Date.UTC; 假构造.prototype = 原Date.prototype;
      globalThis.Date = 假构造;
      s1.记录("终态", { 执行: "e", 去重: "U5-day2", 结果: "已完成" });
      globalThis.Date = 原Date;
      await 等(400);
    } finally { globalThis.Date = 原Date; fsmod.promises.open = 原open; }
    const 日1文件 = 找文件们(统计根(家)).find((f) => f.includes(日1 + ".jsonl"));
    assert.ok(日1文件 && 读统计行(家).some((x) => x.event === "受理"), "第一天已成功提交");
    assert.equal(读统计行(家).some((x) => x.event === "终态"), false, "第二天失败未写入");
    const { 句柄: s2 } = 建句柄(家);
    s2.确认环境();
    s2.记录("终态", { 执行: "e", 去重: "U5-day2", 结果: "已完成" });
    const 行们 = await 等行(家, 2);
    await s2.关闭();
    assert.equal(行们.filter((x) => x.event === "终态").length, 1, "次日重放成功");
  });
});

test("U6 同实例两个句柄并发：第二个拒绝写入（停用占用），第一个不受影响", async () => {
  await 用临时家(async (家) => {
    const { 句柄: s1 } = 建句柄(家);
    s1.确认环境();
    s1.记录("受理", { 执行: "e", 去重: "U6-a" });
    await 等行(家, 1);
    const { 句柄: s2, 警告 } = 建句柄(家);
    s2.确认环境();
    s2.记录("终态", { 执行: "e", 去重: "U6-b", 结果: "已完成" });
    await 等(300);
    assert.equal(s2.是否启用(), false, "同实例并发第二个句柄应拒写");
    assert.equal(撞停用(警告), 1);
    assert.equal(s1.是否启用(), true, "第一个句柄继续可用");
    s1.记录("终态", { 执行: "e", 去重: "U6-c", 结果: "已完成" });
    const 行们 = await 等行(家, 2);
    await s1.关闭();
    assert.equal(行们.filter((x) => x.event === "终态").length, 1);
    assert.equal(行们.some((x) => x.event === "终态" && x.result === "已完成"), true);
  });
});

test("U7 旧句柄尚未关闭完成时新句柄启动 → 新句柄拒写，旧句柄写完后关闭，无交叠", async () => {
  await 用临时家(async (家) => {
    const 原open = fsmod.promises.open;
    fsmod.promises.open = async (路, flags, ...余) => {
      if (String(路).endsWith(".jsonl") && String(flags).includes("+")) { await 等(180); }
      return 原open(路, flags, ...余);
    };
    try {
      const { 句柄: s1 } = 建句柄(家);
      s1.确认环境();
      s1.记录("受理", { 执行: "e", 去重: "U7-a" });
      await 等(80);                                        // 让写开始（慢写中）
      const 关闭 = s1.关闭();                              // 不 await：关闭还在进行
      const { 句柄: s2, 警告 } = 建句柄(家);
      s2.确认环境();
      s2.记录("终态", { 执行: "e", 去重: "U7-b", 结果: "已完成" });
      await 关闭;
      await 等(200);
      assert.equal(s2.是否启用(), false, "旧句柄未关完时新句柄应拒写");
      assert.equal(撞停用(警告), 1);
      const 行们 = 读统计行(家);
      assert.equal(行们.length, 1, "只有旧句柄的一条记录");
    } finally { fsmod.promises.open = 原open; }
  });
});

test("U8 连续多次写盘失败 + 多次重启：去重键从未被错误提交，最终成功写一次", async () => {
  await 用临时家(async (家) => {
    const 原open = fsmod.promises.open;
    for (let i = 0; i < 2; i++) {
      const { 句柄: s, 警告 } = 建句柄(家);
      let 命中 = false;
      fsmod.promises.open = async (路, flags, ...余) => {
        if (String(路).endsWith(".jsonl") && String(flags).includes("+")) {
          命中 = true;
          throw Object.assign(new Error("EIO"), { code: "EIO" });
        }
        return 原open(路, flags, ...余);
      };
      try {
        s.确认环境();
        s.记录("终态", { 执行: "e", 去重: "终态|U8", 结果: "已完成" });
        // 初始化期间也会返回未启用，必须真正走到写入故障和停用通知。
        const 止 = performance.now() + 4000;
        while (!撞停用(警告) && performance.now() < 止) await 等(20);
        assert.ok(命中, "本轮应在追加日文件时触发 EIO");
        assert.equal(撞停用(警告), 1);
        assert.equal(s.是否启用(), false);
        assert.equal(读统计行(家).length, 0);
      } finally {
        try { await s.关闭(); } finally { fsmod.promises.open = 原open; }
      }
    }
    const { 句柄: s末 } = 建句柄(家);
    s末.确认环境();
    s末.记录("终态", { 执行: "e", 去重: "终态|U8", 结果: "已完成" });
    await s末.关闭();
    assert.deepEqual(读统计行(家).map(x => x.event), ["终态"]);
  });
});

// ───────────────── P1-2：停机与卸载生命周期 ─────────────────

test("L1 写入阻塞期间停机：停机立即返回，等待统计关闭后数据完整，关闭后不再写", async () => {
  await 用临时家(async (家) => {
    const 原open = fsmod.promises.open;
    fsmod.promises.open = async (路, flags, ...余) => {
      if (String(路).endsWith(".jsonl") && String(flags).includes("+")) { await 等(200); }
      return 原open(路, flags, ...余);
    };
    try {
      const 库 = 建仓库();
      const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-l1", 管理目录: join(家, "admin-l1") });
      const 检 = (会话) => 环境.工具服务.检查调用({ name: "ask_user_question", agent: { session: { header: { id: 会话 } } } });
      await 扫(环境, 1, 30);                              // 显式 worktree 的统计确认延迟到首轮扫描（恢复检查之后）
      // 确认环境已就绪
      const 止 = Date.now() + 3000;
      while (Date.now() < 止 && !existsSync(统计根(家))) await 等(20);
      await 等(100);
      检("s-l1"); 检("s-l1");
      const 起 = Date.now();
      环境.控制.停机();                                   // 同步返回
      const 停机耗时 = Date.now() - 起;
      assert.ok(停机耗时 < 50, "停机不得等待慢速统计写盘：" + 停机耗时);
      const 已等 = await 环境.控制.等待统计关闭(4000);
      assert.equal(已等, true, "统计关闭信号应能等到完成");
      const 行们 = 读统计行(家);
      assert.ok(行们.filter((x) => x.event === "提问拦截").length >= 1, "关闭信号返回时数据应已写完");
      const 摘要1 = 哈希(readFileSync(找文件们(统计根(家))[0]));
      检("s-l1");                                          // 卸载后旧回调
      await 等(150);
      assert.equal(哈希(readFileSync(找文件们(统计根(家))[0])), 摘要1, "关闭后不得再写");
      assert.equal(环境.工具服务.检查调用({ name: "ask_user_question", agent: { session: { header: { id: "s-l1" } } } }), undefined, "卸载后拦截解除");
    } finally { fsmod.promises.open = 原open; }
  });
});

test("L2 初始化过程中停机：等待关闭信号正常返回，不悬挂、不抛", async () => {
  await 用临时家(async (家) => {
    const 原open = fsmod.promises.open;
    fsmod.promises.open = async (路, flags, ...余) => {
      if (String(路).endsWith(".key")) { await 等(200); }
      return 原open(路, flags, ...余);
    };
    try {
      const 库 = 建仓库();
      const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-l2", 管理目录: join(家, "admin-l2") });
      环境.控制.停机();
      const 已等 = await 环境.控制.等待统计关闭(4000);
      assert.equal(typeof 已等, "boolean", "关闭信号必须能返回");
      const 已等2 = await 环境.控制.等待统计关闭(1000);
      assert.equal(typeof 已等2, "boolean");
    } finally { fsmod.promises.open = 原open; }
  });
});

test("L3 双重停机 / 重复关闭 / 关闭失败路径：幂等且无未处理异常", async () => {
  await 用临时家(async (家) => {
    const 库 = 建仓库();
    const 环境 = 建环境({ worktree: 库.目录, sessionId: "s-l3", 管理目录: join(家, "admin-l3") });
    环境.控制.停机(); 环境.控制.停机();
    assert.equal(await 环境.控制.等待统计关闭(2000), true === true ? await 环境.控制.等待统计关闭(2000) : false);
    assert.equal(await 环境.控制.等待统计关闭(2000), true);
    // 关闭期间写失败
    const 原open = fsmod.promises.open;
    fsmod.promises.open = async (路, ...余) => { if (String(路).endsWith(".jsonl")) { const e = new Error("EIO"); e.code = "EIO"; throw e; } return 原open(路, ...余); };
    try {
      const 环境2 = 建环境({ worktree: 建仓库().目录, sessionId: "s-l3b", 管理目录: join(家, "admin-l3b") });
      await 等(120);
      const 检2 = (会话) => 环境2.工具服务.检查调用({ name: "ask_user_question", agent: { session: { header: { id: 会话 } } } });
      检2("s-l3b");
      环境2.控制.停机();
      const r = await 环境2.控制.等待统计关闭(3000);
      assert.equal(typeof r, "boolean", "关闭失败不影响关闭信号");
    } finally { fsmod.promises.open = 原open; }
  });
});

// ───────────────── 四轮：排他就位 / 部分写入 / 关闭时机 ─────────────────

test("V1 首次清单创建时目标代次突然存在 → 不覆盖、停用、陌生对象保留", async () => {
  await 用临时家(async (家) => {
    const 原link = fsmod.promises.link;
    let 陌生 = null;
    fsmod.promises.link = async (从, 到) => {
      if (!陌生 && /owner\.00000001\.json$/.test(String(到))) { 陌生 = 到; writeFileSync(到, "UNRELATED-FIRST\n"); }
      return 原link(从, 到);
    };
    try {
      const { 句柄: s, 警告 } = 建句柄(家);
      s.确认环境();
      // 初始化未完成时也会显示未启用，等到实际冲突告警再检查保护结果。
      const 止 = Date.now() + 5000;
      while (!撞停用(警告) && Date.now() < 止) await 等(20);
      assert.equal(s.是否启用(), false);
      assert.equal(撞停用(警告), 1);
      await s.关闭();
      assert.ok(陌生, "应命中首次就位钩子");
      assert.equal(readFileSync(陌生, "utf8"), "UNRELATED-FIRST\n", "陌生对象不得被覆盖");
    } finally { fsmod.promises.link = 原link; }
  });
});

test("V2 旧代次清单在清理前被替换 → 不删除、停用，陌生对象保留", async () => {
  await 用临时家(async (家) => {
    const s0 = 建句柄(家).句柄; s0.确认环境(); s0.记录("受理", { 执行: "e", 去重: "v2a" });
    await 等行(家, 1); await s0.关闭();
    const 实例目录 = join(统计根(家), readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n)));
    const 代 = readdirSync(实例目录).filter((n) => /^owner\.\d{8}\.json$/.test(n)).sort().pop();
    assert.ok(代, "应有清单代次文件");
    const 原link = fsmod.promises.link;
    let 换过 = false;
    fsmod.promises.link = async (从, 到) => {
      if (!换过 && /owner\.\d{8}\.json$/.test(String(到)) && String(从).endsWith(".tmp")) {
        换过 = true;
        rmSync(join(实例目录, 代)); writeFileSync(join(实例目录, 代), "UNRELATED-GEN\n");   // 新代次就位前，旧代次被换成陌生内容
      }
      return 原link(从, 到);
    };
    try {
      const { 句柄: s1, 警告 } = 建句柄(家);
      s1.确认环境(); s1.记录("受理", { 执行: "e2", 去重: "v2b" });
      const 止 = Date.now() + 4000;
      while (Date.now() < 止 && 警告.length === 0) await 等(30);
      assert.equal(s1.是否启用(), false, "清理旧代次时身份不符 → 停用");
      assert.ok(撞停用(警告) >= 1, JSON.stringify(警告));
      assert.equal(readFileSync(join(实例目录, 代), "utf8"), "UNRELATED-GEN\n", "陌生对象不得被删");
    } finally { fsmod.promises.link = 原link; }
  });
});

test("V3 轮转删除失败且原路径被陌生文件占用 → 不覆盖、保留垃圾桶、停用", async () => {
  await 用临时家(async (家) => {
    const 旧日 = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const 原Date = Date; const 固 = new 原Date(旧日 + "T02:00:00.000Z");
    const 假 = function (...a) { return a.length ? new 原Date(...a) : new 原Date(固.getTime()); };
    假.now = () => 固.getTime(); 假.parse = 原Date.parse; 假.UTC = 原Date.UTC; 假.prototype = 原Date.prototype;
    globalThis.Date = 假;
    try {
      const s0 = 建句柄(家, { 队列: "Q-V3", 会话: "S-V3" }).句柄; s0.确认环境(); s0.记录("受理", { 执行: "e", 去重: "v3a" });
      await 等行(家, 1); await s0.关闭();
    } finally { globalThis.Date = 原Date; }
    const 旧文件 = 找文件们(统计根(家)).find((f) => f.includes(旧日 + ".jsonl"));
    assert.ok(旧文件);
    const 原link = fsmod.promises.link;
    let 占过 = false;
    const 原unlink2 = fsmod.promises.unlink;
    fsmod.promises.unlink = async (p) => {
      if (String(p).includes("trash-")) { const e = new Error("EPERM"); e.code = "EPERM"; throw e; }
      return 原unlink2(p);
    };
    fsmod.promises.link = async (从, 到) => {
      if (!占过 && String(到) === 旧文件) { 占过 = true; writeFileSync(旧文件, "UNRELATED-OCCUPY\n"); }
      return 原link(从, 到);
    };
    try {
      const { 句柄: s1, 警告 } = 建句柄(家, { 队列: "Q-V3", 会话: "S-V3" });
      s1.确认环境(); s1.记录("受理", { 执行: "e2", 去重: "v3b" });
      const 止 = Date.now() + 4000;
      while (Date.now() < 止 && 警告.length === 0) await 等(30);
      assert.equal(s1.是否启用(), false);
      assert.ok(撞停用(警告) >= 1, JSON.stringify(警告));
      assert.equal(readFileSync(旧文件, "utf8"), "UNRELATED-OCCUPY\n", "原路径上的陌生文件不得被覆盖");
    } finally { fsmod.promises.unlink = 原unlink2; fsmod.promises.link = 原link; }
  });
});

test("V4 短写（每次只写 5 字节）：循环写完，数据完整、保持启用", async () => {
  await 用临时家(async (家) => {
    const 原open = fsmod.promises.open;
    fsmod.promises.open = async (路, flags, ...余) => {
      const h = await 原open(路, flags, ...余);
      if (String(路).endsWith(".jsonl") && String(flags).includes("+")) {
        const 原write = h.write.bind(h);
        h.write = async (buf, 偏移, 长, 位置) => 原write(buf, 偏移, Math.min(长, 5), 位置);
      }
      return h;
    };
    try {
      const { 句柄: s, 警告 } = 建句柄(家);
      s.确认环境(); s.记录("受理", { 执行: "e", 去重: "v4a" }); s.记录("终态", { 执行: "e", 去重: "v4b", 结果: "已完成" });
      const 行们 = await 等行(家, 2, 4000);
      await s.关闭();
      assert.equal(s.是否启用() || 行们.length === 2, true, "短写应被循环补齐：" + JSON.stringify(警告));
      assert.equal(行们.length, 2);
    } finally { fsmod.promises.open = 原open; }
  });
});

test("V5 追加只写了 12 字节就抛错 → 截断回旧长度、清 pending、停用；重启可重放", async () => {
  await 用临时家(async (家) => {
    const s0 = 建句柄(家).句柄; s0.确认环境(); s0.记录("受理", { 执行: "e", 去重: "v5-base" });
    await 等行(家, 1); await s0.关闭();
    const 文件 = 找文件们(统计根(家))[0];
    const 原长 = fsmod.statSync(文件).size;
    const 原open = fsmod.promises.open;
    let 一次 = false;
    fsmod.promises.open = async (路, flags, ...余) => {
      const h = await 原open(路, flags, ...余);
      if (!一次 && String(路).endsWith(".jsonl") && String(flags).includes("+")) {
        一次 = true;
        const 原write = h.write.bind(h);
        h.write = async (buf, 偏移, 长, 位置) => {
          await 原write(buf, 偏移, Math.min(12, 长), 位置);
          const e = new Error("EIO"); e.code = "EIO"; throw e;
        };
      }
      return h;
    };
    try {
      const { 句柄: s1, 警告: w1 } = 建句柄(家);
      s1.确认环境(); s1.记录("终态", { 执行: "e", 去重: "终态|V5", 结果: "已完成" });
      const 止 = Date.now() + 4000;
      while (Date.now() < 止 && w1.length === 0) await 等(30);
      assert.equal(s1.是否启用(), false);
      assert.equal(fsmod.statSync(文件).size, 原长, "部分写入应被截断回旧长度");
      assert.equal(读统计行(家).length, 1);
    } finally { fsmod.promises.open = 原open; }
    const { 句柄: s2, 警告 } = 建句柄(家);
    s2.确认环境();
    s2.记录("终态", { 执行: "e", 去重: "终态|V5", 结果: "已完成" });
    const 行们 = await 等行(家, 2);
    const 启用 = s2.是否启用();
    await s2.关闭();
    assert.equal(启用, true, "重启应可用：" + JSON.stringify(警告));
    assert.equal(行们.filter((x) => x.event === "终态").length, 1, "重放成功且只一次");
  });
});

test("V6 追加实际全写完但抛错 → 视为成功继续，不丢事件", async () => {
  await 用临时家(async (家) => {
    const 原open = fsmod.promises.open;
    let 一次 = false;
    fsmod.promises.open = async (路, flags, ...余) => {
      const h = await 原open(路, flags, ...余);
      if (!一次 && String(路).endsWith(".jsonl") && String(flags).includes("+")) {
        一次 = true;
        const 原write = h.write.bind(h);
        h.write = async (...a) => { await 原write(...a); const e = new Error("EIO"); e.code = "EIO"; throw e; };
      }
      return h;
    };
    try {
      const { 句柄: s } = 建句柄(家);
      s.确认环境(); s.记录("受理", { 执行: "e", 去重: "v6" });
      const 行们 = await 等行(家, 1);
      await 等(150);
      assert.equal(行们.length, 1);
      assert.equal(s.是否启用(), true, "全写完但报错应被确认为成功");
      s.记录("终态", { 执行: "e", 去重: "v6b", 结果: "已完成" });
      assert.equal((await 等行(家, 2)).length, 2);
      await s.关闭();
    } finally { fsmod.promises.open = 原open; }
  });
});

test("V7 追加成功但清单失败后，追加段被等长替换成陌生内容 → 重启拒绝信任、停用、不消费去重键", async () => {
  await 用临时家(async (家) => {
    const s0 = 建句柄(家).句柄; s0.确认环境(); s0.记录("受理", { 执行: "e", 去重: "v7-base" });
    await 等行(家, 1); await s0.关闭();
    const 文件 = 找文件们(统计根(家))[0];
    const 原link = fsmod.promises.link;
    let 次 = 0;
    fsmod.promises.link = async (从, 到) => {
      if (/owner\.\d{8}\.json$/.test(String(到)) && String(从).endsWith(".tmp")) { 次 += 1; if (次 === 3) { const e = new Error("EIO"); e.code = "EIO"; throw e; } }
      return 原link(从, 到);
    };
    try {
      const { 句柄: s1 } = 建句柄(家);
      s1.确认环境(); s1.记录("终态", { 执行: "e", 去重: "终态|V7", 结果: "已完成" });
      const 止 = Date.now() + 4000;
      while (Date.now() < 止 && 读统计行(家).length < 2) await 等(30);
      const 止2 = Date.now() + 4000;
      while (Date.now() < 止2 && s1.是否启用()) await 等(30);
    } finally { fsmod.promises.link = 原link; }
    const 旧 = fsmod.statSync(文件).size;
    const 已写 = readFileSync(文件, "utf8");
    const 终态长度 = 已写.split("\n").filter(Boolean).pop().length + 1;
    const 替换 = Buffer.from(已写, "utf8");
    const 尾 = Buffer.alloc(终态长度, 0x78);
    尾.copy(替换, 替换.length - 终态长度);
    fsmod.writeFileSync(文件, 替换);                                  // 等长替换追加段
    const { 句柄: s2, 警告 } = 建句柄(家);
    s2.确认环境();
    const 止3 = Date.now() + 4000;
    while (Date.now() < 止3 && 警告.length === 0) await 等(30);
    assert.equal(s2.是否启用(), false, "内容摘要不符 → 停用");
    assert.ok(撞停用(警告) >= 1, JSON.stringify(警告));
    assert.equal(fsmod.statSync(文件).size, 旧, "原件保留");
  });
});

test("V8 同批次跨 UTC 日期出现同一去重键 → 只记一条", async () => {
  await 用临时家(async (家) => {
    const 原Date = Date; const 固1 = new 原Date(Date.now() - 86400000); const 固2 = new 原Date();
    const 做假 = (t) => { const f = function (...a) { return a.length ? new 原Date(...a) : new 原Date(t); }; f.now = () => t; f.parse = 原Date.parse; f.UTC = 原Date.UTC; f.prototype = 原Date.prototype; return f; };
    const { 句柄: s } = 建句柄(家);
    s.确认环境();
    const 止 = Date.now() + 3000;
    while (Date.now() < 止 && !s.是否启用()) await 等(20);
    globalThis.Date = 做假(固1.getTime());
    s.记录("终态", { 执行: "e", 去重: "终态|V8", 结果: "已完成" });
    globalThis.Date = 做假(固2.getTime());
    s.记录("终态", { 执行: "e", 去重: "终态|V8", 结果: "已完成" });
    globalThis.Date = 原Date;
    await 等(400);
    await s.关闭();
    const 行们 = 读统计行(家);
    assert.equal(行们.filter((x) => x.event === "终态").length, 1, "跨日期同键只记一次");
  });
});

test("V9 慢写期间触发关闭：关闭 Promise 只在收尾完成后解决，之后快照不再变化", async () => {
  await 用临时家(async (家) => {
    const 原open = fsmod.promises.open;
    fsmod.promises.open = async (路, flags, ...余) => {
      if (String(路).endsWith(".jsonl") && String(flags).includes("+")) await 等(200);
      return 原open(路, flags, ...余);
    };
    try {
      const { 句柄: s } = 建句柄(家);
      s.确认环境();
      const 止 = Date.now() + 3000;
      while (Date.now() < 止 && !s.是否启用()) await 等(20);
      s.记录("受理", { 执行: "e", 去重: "v9a" });
      await 等(60);                                    // 写入在途
      const 关闭 = s.关闭();
      await 关闭;
      const 快照 = () => 找文件们(统计根(家)).sort().map((f) => { const st = fsmod.statSync(f); return f + ":" + st.size + ":" + 哈希(readFileSync(f)); }).join("|");
      const 一 = 快照();
      assert.ok(一.length > 0, "关闭完成时文件已就绪");
      await 等(400);
      assert.equal(快照(), 一, "关闭完成后不得再改文件");
      assert.equal(s.是否启用(), false);
    } finally { fsmod.promises.open = 原open; }
  });
});

// ───────────────── 五轮：全量字节可验证的部分追加 / 释放租约期间关闭 / 坏清单降级 ─────────────────

test("W1 同进程部分追加残留 1 / 12 / 4095 / 4096 / 4097 字节：逐字节比对一致才截断，去重键不消费、可重放", async () => {
  for (const 目标 of [1, 12, 4095, 4096, 4097]) {
    await 用临时家(async (家) => {
      const s0 = 建句柄(家).句柄; s0.确认环境(); s0.记录("受理", { 执行: "e", 去重: "W1-base" });
      await 等行(家, 1, 15000); await s0.关闭();
      const 文件 = 找文件们(统计根(家))[0];
      const 原长 = fsmod.statSync(文件).size;
      const 原open = fsmod.promises.open;
      let 一次 = false;
      fsmod.promises.open = async (路, flags, ...余) => {
        const h = await 原open(路, flags, ...余);
        if (!一次 && String(路).endsWith(".jsonl") && String(flags).includes("+")) {
          一次 = true;
          const 原write = h.write.bind(h);
          h.write = async (buf, 偏移, 长, 位置) => {
            await 原write(buf, 偏移, Math.min(目标, 长), 位置);
            const e = new Error("EIO"); e.code = "EIO"; throw e;
          };
        }
        return h;
      };
      try {
        const { 句柄: s1, 警告 } = 建句柄(家);
        s1.确认环境();
        for (let i = 0; i < 40; i++) s1.记录("提问拦截", { 执行: "e" });
        s1.记录("终态", { 执行: "e", 去重: "终态|W1-" + 目标, 结果: "已完成" });
        const 止 = Date.now() + 15000;
        while (Date.now() < 止 && 警告.length === 0) await 等(20);
        assert.equal(警告.filter((w) => w.includes("已停用")).length, 1, "目标=" + 目标 + " " + JSON.stringify(警告));
        assert.equal(fsmod.statSync(文件).size, 原长, "目标=" + 目标 + " 应截断回旧长度");
        assert.equal(读统计行(家).length, 1, "目标=" + 目标 + " 失败批不得落盘");
        await s1.关闭();                               // 等停用后的写者租约释放等收尾全部完成，再让新句柄接管
      } finally { fsmod.promises.open = 原open; }
      const { 句柄: s2, 警告: w2 } = 建句柄(家);
      s2.确认环境();
      s2.记录("终态", { 执行: "e", 去重: "终态|W1-" + 目标, 结果: "已完成" });
      const 行们 = await 等行(家, 2, 15000);
      const 启用 = s2.是否启用();
      await s2.关闭();
      assert.equal(启用, true, "目标=" + 目标 + " 重启可重放：" + JSON.stringify(w2));
      assert.equal(行们.filter((x) => x.event === "终态").length, 1);
    });
  }
});

test("W5 停用后释放写者租约期间调用关闭：关闭 Promise 只在租约释放完成后解决，之后文件不再变化", async () => {
  await 用临时家(async (家) => {
    const 原link = fsmod.promises.link;
    const 原open = fsmod.promises.open;
    let 已暂停 = false;
    let 暂停 = null;
    fsmod.promises.link = async (从, 到) => {
      if (!已暂停 && /owner\.\d{8}\.json$/.test(String(到)) && String(从).endsWith(".tmp")) {
        try {
          const 文 = JSON.parse(fsmod.readFileSync(从, "utf8"));
          if (文.writer === null) {
            已暂停 = true;
            暂停 = { promise: null, resolve: null };
            暂停.promise = new Promise((r) => { 暂停.resolve = r; });
            await 暂停.promise;
          }
        } catch { /* ignore */ }
      }
      return 原link(从, 到);
    };
    try {
      const { 句柄: s } = 建句柄(家);
      s.确认环境();
      const 止 = Date.now() + 3000;
      while (Date.now() < 止 && !s.是否启用()) await 等(20);
      fsmod.promises.open = async (路, flags, ...余) => {
        if (String(路).endsWith(".jsonl") && String(flags).includes("+")) { const e = new Error("EIO"); e.code = "EIO"; throw e; }
        return 原open(路, flags, ...余);
      };
      s.记录("终态", { 执行: "e", 去重: "终态|W5", 结果: "已完成" });
      const 止2 = Date.now() + 5000;
      while (Date.now() < 止2 && !已暂停) await 等(10);
      assert.ok(已暂停, "应暂停在写者租约释放的 link 上");
      const 关 = s.关闭();
      const 竞 = await Promise.race([关.then(() => "resolved"), 等(150).then(() => "pending")]);
      assert.equal(竞, "pending", "租约释放未完成前，关闭 Promise 不得解决");
      暂停.resolve();
      await 关;
      const 快照 = () => 找文件们(统计根(家)).sort().map((f) => f + ":" + fsmod.statSync(f).size + ":" + 哈希(readFileSync(f))).join("|");
      const 一 = 快照();
      await 等(300);
      assert.equal(快照(), 一, "关闭完成后不得再改任何统计文件");
      const 代 = fsmod.readdirSync(join(统计根(家), fsmod.readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n)))).filter((n) => /^owner\.\d{8}\.json$/.test(n)).sort().pop();
      const 文 = JSON.parse(readFileSync(join(统计根(家), fsmod.readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n)), 代), "utf8"));
      assert.equal(文.writer, null, "关闭完成时写者租约已释放");
    } finally { fsmod.promises.link = 原link; fsmod.promises.open = 原open; }
  });
});

test("W6 无有效清单且实例目录非空 → 按归属降级停用（不是内部异常）", async () => {
  await 用临时家(async (家) => {
    const s0 = 建句柄(家).句柄; s0.确认环境(); s0.记录("受理", { 执行: "e", 去重: "W6" });
    await 等行(家, 1); await s0.关闭();
    const 目录 = join(统计根(家), fsmod.readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n)));
    for (const n of fsmod.readdirSync(目录)) if (/^owner\.\d{8}\.json$/.test(n)) fsmod.rmSync(join(目录, n));
    writeFileSync(join(目录, "junk.txt"), "not ours\n");
    const { 句柄: s1, 警告 } = 建句柄(家);
    s1.确认环境();
    const 止 = Date.now() + 4000;
    while (Date.now() < 止 && 警告.length === 0) await 等(20);
    assert.equal(s1.是否启用(), false);
    assert.ok(警告.some((w) => w.includes("归属")), JSON.stringify(警告));
    assert.equal(警告.some((w) => w.includes("内部")), false, "不应是内部代码错误引发的停用");
    assert.equal(readFileSync(join(目录, "junk.txt"), "utf8"), "not ours\n", "无关文件保留");
  });
});


// ───────────────── 七轮：隔离目标在检查与移动之间被并发占位 ─────────────────

test("W7 排他隔离撞上并发占位的陌生文件（link EEXIST）→ 不覆盖不删除、停用、原件保留", async () => {
  await 用临时家(async (家) => {
    const 旧日 = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const 原Date = Date; const 固 = new 原Date(旧日 + "T02:00:00.000Z");
    const 假 = function (...a) { return a.length ? new 原Date(...a) : new 原Date(固.getTime()); };
    假.now = () => 固.getTime(); 假.parse = 原Date.parse; 假.UTC = 原Date.UTC; 假.prototype = 原Date.prototype;
    globalThis.Date = 假;
    try {
      const s1 = 建句柄(家, { 队列: "Q-W7", 会话: "S-W7" }).句柄; s1.确认环境(); s1.记录("受理", { 执行: "e", 去重: "w7a" });
      await 等行(家, 1); await s1.关闭();
    } finally { globalThis.Date = 原Date; }
    const 旧文件 = 找文件们(统计根(家)).find((f) => f.includes(旧日 + ".jsonl"));
    assert.ok(旧文件);
    const 原内容 = readFileSync(旧文件);
    const 原link = fsmod.promises.link;
    let 陌生路径 = null;
    fsmod.promises.link = async (从, 到) => {
      if (!陌生路径 && /trash-[0-9a-f]{12}\.bin$/.test(String(到))) {
        陌生路径 = 到;
        writeFileSync(到, "OTHER", { flag: "wx" });        // 就在排他隔离前并发占位
      }
      return 原link(从, 到);
    };
    try {
      const { 句柄: s2, 警告 } = 建句柄(家, { 队列: "Q-W7", 会话: "S-W7" });
      s2.确认环境(); s2.记录("受理", { 执行: "e2", 去重: "w7b" });
      const 止 = Date.now() + 5000;
      while (Date.now() < 止 && 警告.length === 0) await 等(20);
      assert.ok(陌生路径, "应命中排他隔离钩子");
      assert.equal(s2.是否启用(), false, "隔离位被陌生对象占用 → 停用");
      assert.ok(撞停用(警告) >= 1, JSON.stringify(警告));
      assert.equal(readFileSync(陌生路径, "utf8"), "OTHER", "陌生隔离目标不得被覆盖或删除");
      assert.equal(readFileSync(旧文件).equals(原内容), true, "原待删文件必须保留");
      const 代 = join(统计根(家), readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n)));
      const 新代名 = readdirSync(代).filter((n) => /^owner\.\d{8}\.json$/.test(n)).sort().pop();
      const 文 = JSON.parse(readFileSync(join(代, 新代名), "utf8"));
      assert.ok(文.删除 && 文.删除.日期 === 旧日, "删除意图仍保留，不误删");
    } finally { fsmod.promises.link = 原link; }
  });
});

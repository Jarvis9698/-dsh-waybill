// B 批六轮：删除（轮转）事务的中断恢复与归属核验。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsmod from "node:fs";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 子脚本 = join(此处, "删除崩溃子进程.mjs");
const { 建统计 } = await import("../trial/trial-stats.js");
const 临时们 = [];
test.after(() => { for (const d of 临时们) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });
const 等 = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const 哈希 = (b) => createHash("sha256").update(b).digest("hex");
const 旧日 = () => new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
const 今日 = () => new Date().toISOString().slice(0, 10);
const 统计根 = (家) => join(家, ".dsh-waybill-stats");
const 实例目录 = (家) => join(统计根(家), readdirSync(统计根(家)).find((n) => /^[0-9a-f]{16}$/.test(n)));
const 最新代 = (家) => {
  const 目录 = 实例目录(家);
  const 代 = readdirSync(目录).filter((n) => /^owner\.\d{8}\.json$/.test(n)).sort().pop();
  return { 目录, 路径: join(目录, 代), 文: JSON.parse(readFileSync(join(目录, 代), "utf8")) };
};

async function 用临时家(动作) {
  const 家 = mkdtempSync(join(tmpdir(), "wb-delcrash-home-"));
  临时们.push(家);
  const 旧 = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH };
  process.env.HOME = 家; process.env.USERPROFILE = 家;
  process.env.HOMEDRIVE = 家.slice(0, 2); process.env.HOMEPATH = 家.slice(2);
  try {
    assert.equal(homedir().toLowerCase(), 家.toLowerCase());
    return await 动作(家);
  } finally { for (const [k, v] of Object.entries(旧)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}
function 跑子(家, 模式) {
  const r = spawnSync(process.execPath, [子脚本, 模式, 旧日()], {
    env: { ...process.env, HOME: 家, USERPROFILE: 家, HOMEDRIVE: 家.slice(0, 2), HOMEPATH: 家.slice(2) },
    encoding: "utf8", timeout: 30000,
  });
  assert.equal(r.error?.code === "ETIMEDOUT", false, 模式 + " 子进程超时");
  return { 状态: r.status, 输出: r.stdout || "" };
}
/** 重启（新句柄）：确认 → 等结果（启用或停用警告）。 */
async function 重启(家, 追加 = "重启后事件") {
  const 警告 = [];
  const s = 建统计({ 队列: "Q-删", 会话: "S-删", 禁区: [], 记: (l, x) => 警告.push(String(x)) });
  s.确认环境();
  s.记录("投递", { 执行: "e2", 去重: 追加, 结果: "ok" });
  const 止 = Date.now() + 5000;
  while (Date.now() < 止 && !s.是否启用() && 警告.length === 0) await 等(20);
  await 等(200);
  const 启用 = s.是否启用();
  await s.关闭();
  return { 启用, 警告 };
}
const 垃圾文件们 = (家) => readdirSync(实例目录(家)).filter((n) => /^trash-/.test(n));

test("D1 删除意图提交前崩溃 → 旧文件与清单原样；重启正常完成轮转", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "intent-before").状态, 0);
    const { 目录, 文 } = 最新代(家);
    assert.equal(文.删除 ?? null, null);
    assert.ok(existsSync(join(目录, "stats-" + 旧日() + ".jsonl")));
    const 重 = await 重启(家);
    assert.equal(重.启用, true, JSON.stringify(重.警告));
    assert.equal(existsSync(join(目录, "stats-" + 旧日() + ".jsonl")), false);
    assert.equal(最新代(家).文.files[旧日()], undefined);
  });
});

test("D2 删除意图提交后、移动前崩溃 → 重启核验身份/字节/摘要后完成删除", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after-intent").状态, 0);
    const { 目录, 文 } = 最新代(家);
    assert.ok(文.删除 && 文.删除.日期 === 旧日());
    assert.equal(typeof 文.删除.摘要, "string");
    assert.equal(文.删除.摘要.length, 64);
    const 旧文件 = join(目录, "stats-" + 旧日() + ".jsonl");
    assert.ok(existsSync(旧文件), "文件尚未被移走");
    const 重 = await 重启(家);
    assert.equal(重.启用, true, JSON.stringify(重.警告));
    assert.equal(existsSync(旧文件), false);
    assert.deepEqual(垃圾文件们(家), []);
    assert.equal(最新代(家).文.删除, null);
    assert.equal(最新代(家).文.files[旧日()], undefined);
  });
});

test("D3 移动完成后、实际删除前崩溃 → 重启按隔离位置身份核验后清理垃圾桶并释放容量", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after-rename").状态, 0);
    const { 目录, 文 } = 最新代(家);
    assert.ok(文.删除);
    assert.equal(existsSync(join(目录, "stats-" + 旧日() + ".jsonl")), false);
    const 垃 = 垃圾文件们(家);
    assert.equal(垃.length, 1, "垃圾桶里有已隔离的日文件");
    assert.equal(垃[0], 文.删除.垃圾桶);
    const 重 = await 重启(家);
    assert.equal(重.启用, true, JSON.stringify(重.警告));
    assert.deepEqual(垃圾文件们(家), [], "隔离对象已被实际删除");
    assert.equal(最新代(家).文.files[旧日()], undefined);
  });
});

test("D4 实际删除后、清单更新前崩溃 → 重启识别已删除并更新清单", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after-unlink").状态, 0);
    const { 目录, 文 } = 最新代(家);
    assert.ok(文.删除);
    assert.equal(existsSync(join(目录, "stats-" + 旧日() + ".jsonl")), false);
    assert.deepEqual(垃圾文件们(家), []);
    const 重 = await 重启(家);
    assert.equal(重.启用, true, JSON.stringify(重.警告));
    assert.equal(最新代(家).文.files[旧日()], undefined);
    assert.equal(最新代(家).文.删除, null);
  });
});

test("D5 待删除文件被追加内容（原身份不变）→ 重启拒绝删除、保留原件并停用；二次重启仍停用", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after-intent").状态, 0);
    const { 目录 } = 最新代(家);
    const 旧文件 = join(目录, "stats-" + 旧日() + ".jsonl");
    const 原 = readFileSync(旧文件);
    const 追加 = Buffer.from("\n9B-EXTRA-", "ascii");
    writeFileSync(旧文件, Buffer.concat([原, 追加]));
    const 改后 = statSync(旧文件).size;
    const 重 = await 重启(家);
    assert.equal(重.启用, false, "内容大小变了 → 停用");
    assert.ok(重.警告.some((x) => x.includes("停用")), JSON.stringify(重.警告));
    assert.equal(statSync(旧文件).size, 改后, "文件保留且未被删除");
    assert.equal(readFileSync(旧文件).equals(Buffer.concat([原, 追加])), true);
    const 重2 = await 重启(家, "二次重启");
    assert.equal(重2.启用, false, "二次重启仍停用（证据仍不符）");
    assert.ok(existsSync(旧文件));
  });
});

test("D6 待删除文件发生同长度内容替换 → 摘要不符 → 停用保留", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after-intent").状态, 0);
    const { 目录, 文 } = 最新代(家);
    const 旧文件 = join(目录, "stats-" + 旧日() + ".jsonl");
    const 原 = readFileSync(旧文件);
    const 换 = Buffer.from(原);
    换[0] = 换[0] === 0x7b ? 0x5b : 0x7b;                     // 同长度，改一个字节
    writeFileSync(旧文件, 换);
    assert.equal(statSync(旧文件).size, 文.files[旧日()].bytes, "长度不变");
    const 重 = await 重启(家);
    assert.equal(重.启用, false);
    assert.equal(readFileSync(旧文件).equals(换), true, "被替换的文件原样保留");
    assert.notEqual(哈希(readFileSync(旧文件)), 文.删除.摘要);
  });
});

test("D7 隔离位置（垃圾桶）被替换 → 重启拒绝、保留陌生对象", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after-rename").状态, 0);
    const { 目录, 文 } = 最新代(家);
    const 垃圾路径 = join(目录, 文.删除.垃圾桶);
    writeFileSync(垃圾路径, "FOREIGN-TRASH\n");
    const 重 = await 重启(家);
    assert.equal(重.启用, false);
    assert.equal(readFileSync(垃圾路径, "utf8"), "FOREIGN-TRASH\n", "陌生对象不得被删");
  });
});

test("D8 原路径被陌生文件重新占用（隔离对象仍在）→ 完成自身清理不碰陌生文件", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after-rename").状态, 0);
    const { 目录 } = 最新代(家);
    const 原路径 = join(目录, "stats-" + 旧日() + ".jsonl");
    writeFileSync(原路径, "STRANGER-AT-OLD-PATH\n");
    const 重 = await 重启(家);
    assert.equal(重.启用, true, JSON.stringify(重.警告));
    assert.deepEqual(垃圾文件们(家), [], "本事务的隔离对象已删除");
    assert.equal(readFileSync(原路径, "utf8"), "STRANGER-AT-OLD-PATH\n", "陌生文件不得被删改");
    assert.equal(最新代(家).文.files[旧日()], undefined);
  });
});

test("D9 删除失败（unlink 抛错）→ 停用并尽量还原；再次重启可恢复完成", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after-intent").状态, 0);
    const { 目录 } = 最新代(家);
    const 旧文件 = join(目录, "stats-" + 旧日() + ".jsonl");
    const 原unlink = fsmod.promises.unlink;
    fsmod.promises.unlink = async (p) => { if (String(p).includes("trash-")) { const e = new Error("EPERM"); e.code = "EPERM"; throw e; } return 原unlink(p); };
    try {
      const 重 = await 重启(家, "D9-第一次");
      assert.equal(重.启用, false, "删除失败 → 停用");
    } finally { fsmod.promises.unlink = 原unlink; }
    assert.ok(existsSync(旧文件), "失败时原位置已还原（双链）");
    const 重2 = await 重启(家, "D9-第二次");
    assert.equal(重2.启用, true, JSON.stringify(重2.警告));
    assert.equal(existsSync(旧文件), false);
    assert.deepEqual(垃圾文件们(家), []);
    assert.equal(最新代(家).文.files[旧日()], undefined);
  });
});

test("D10 正常轮转（无故障）对照：旧文件被核验后删除、目录占用与清单容量一致", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "clean").状态, 0);
    const { 目录, 文 } = 最新代(家);
    assert.equal(文.删除 ?? null, null);
    assert.equal(existsSync(join(目录, "stats-" + 旧日() + ".jsonl")), false, "正常轮转已删除过期文件");
    assert.deepEqual(垃圾文件们(家), []);
    const 今日文件 = join(目录, "stats-" + 今日() + ".jsonl");
    assert.ok(existsSync(今日文件));
    assert.equal(文.files[今日()].bytes, statSync(今日文件).size);
    assert.equal(文.files[旧日()], undefined);
    // 目录里只剩清单代次、密钥、今日文件（无垃圾、无残留 tmp）
    const 全 = readdirSync(目录);
    assert.equal(全.filter((n) => n.startsWith("trash-")).length, 0);
    assert.equal(全.filter((n) => /\.tmp$/.test(n)).length, 0);
  });
});


// ───────────────── 八轮：排他隔离成功后隔离位被替换 → 撤链不得误删陌生对象 ─────────────────

test("D11 排他 link 成功后隔离位被换陌生文件（unlink+wx）→ 停用、撤链不删陌生文件、原件保留", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after-intent").状态, 0);
    const { 目录 } = 最新代(家);
    const 旧文件 = join(目录, "stats-" + 旧日() + ".jsonl");
    const 原内容 = readFileSync(旧文件);
    const 原link = fsmod.promises.link;
    let 陌生路径 = null; let 陌生ino = null;
    fsmod.promises.link = async (从, 到) => {
      const r = await 原link(从, 到);
      if (!陌生路径 && /trash-[0-9a-f]{12}\.bin$/.test(String(到))) {
        陌生路径 = 到;
        fsmod.unlinkSync(到);
        writeFileSync(到, "OTHER");
        陌生ino = String(fsmod.statSync(到, { bigint: true }).ino);
      }
      return r;
    };
    try {
      const 重 = await 重启(家, "D11-第一次");
      assert.equal(重.启用, false, "隔离位身份不符 → 停用");
      assert.ok(重.警告.some((x) => x.includes("停用")), JSON.stringify(重.警告));
      assert.ok(陌生路径 && existsSync(陌生路径), "陌生文件必须仍然存在");
      assert.equal(readFileSync(陌生路径, "utf8"), "OTHER", "内容保持 OTHER");
      assert.equal(String(fsmod.statSync(陌生路径, { bigint: true }).ino), 陌生ino, "陌生文件身份保持不变");
      assert.equal(readFileSync(旧文件).equals(原内容), true, "原始日文件未被误删");
    } finally { fsmod.promises.link = 原link; }
    // 后续重启不得继续误删陌生对象
    const 重2 = await 重启(家, "D11-第二次");
    assert.equal(重2.启用, false);
    assert.ok(陌生路径 && existsSync(陌生路径));
    assert.equal(readFileSync(陌生路径, "utf8"), "OTHER");
    assert.equal(String(fsmod.statSync(陌生路径, { bigint: true }).ino), 陌生ino, "陌生文件身份仍不变");
    assert.equal(readFileSync(旧文件).equals(原内容), true);
  });
});

test("D12 排他 link 成功后隔离位被改名搬走并换陌生文件（rename+wx）→ 停用、陌生对象保留、原件保留", async () => {
  await 用临时家(async (家) => {
    assert.equal(跑子(家, "after-intent").状态, 0);
    const { 目录 } = 最新代(家);
    const 旧文件 = join(目录, "stats-" + 旧日() + ".jsonl");
    const 原内容 = readFileSync(旧文件);
    const 原link = fsmod.promises.link;
    let 陌生路径 = null; let 陌生ino = null;
    fsmod.promises.link = async (从, 到) => {
      const r = await 原link(从, 到);
      if (!陌生路径 && /trash-[0-9a-f]{12}\.bin$/.test(String(到))) {
        陌生路径 = 到;
        fsmod.renameSync(到, 到 + "-moved");
        writeFileSync(到, "OTHER");
        陌生ino = String(fsmod.statSync(到, { bigint: true }).ino);
      }
      return r;
    };
    try {
      const 重 = await 重启(家, "D12-第一次");
      assert.equal(重.启用, false);
      assert.ok(陌生路径 && existsSync(陌生路径));
      assert.equal(readFileSync(陌生路径, "utf8"), "OTHER");
      assert.equal(String(fsmod.statSync(陌生路径, { bigint: true }).ino), 陌生ino);
      assert.equal(readFileSync(旧文件).equals(原内容), true);
    } finally { fsmod.promises.link = 原link; }
    const 重2 = await 重启(家, "D12-第二次");
    assert.equal(重2.启用, false);
    assert.equal(readFileSync(陌生路径, "utf8"), "OTHER");
    assert.equal(String(fsmod.statSync(陌生路径, { bigint: true }).ino), 陌生ino);
    assert.equal(readFileSync(旧文件).equals(原内容), true);
  });
});

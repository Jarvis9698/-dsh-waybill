// 删除（轮转）中断子进程：先伪造一天前的旧统计文件，再在删除事务的指定步骤直接退出。
// 用法：node 删除崩溃子进程.mjs <模式: intent-before|after-intent|after-rename|after-unlink|clean> <旧日:YYYY-MM-DD>
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const 模式 = process.argv[2] || "clean";
const 旧日 = process.argv[3];
const 仓库根 = join(dirname(fileURLToPath(import.meta.url)), "..");
const { 建统计 } = await import(pathToFileURL(join(仓库根, "trial", "trial-stats.js")).href);
const 睡 = (ms) => new Promise((r) => setTimeout(r, ms));

// 阶段 1：在「旧日」建立该实例的统计文件
{
  const 原Date = Date;
  const 固 = new 原Date(旧日 + "T03:00:00.000Z");
  const 假 = function (...a) { return a.length ? new 原Date(...a) : new 原Date(固.getTime()); };
  假.now = () => 固.getTime(); 假.parse = 原Date.parse; 假.UTC = 原Date.UTC; 假.prototype = 原Date.prototype;
  globalThis.Date = 假;
  try {
    const s0 = 建统计({ 队列: "Q-删", 会话: "S-删", 禁区: [], 记: () => {} });
    s0.确认环境();
    s0.记录("受理", { 执行: "e", 去重: "删-base" });
    for (let i = 0; i < 150 && !s0.是否启用(); i++) await 睡(20);
    await 睡(200);
    await s0.关闭();
  } finally { globalThis.Date = 原Date; }
}

// 阶段 2：真实日期写入触发轮转；按模式在删除事务的指定步骤退出
if (模式 !== "clean") {
  const 原link = fs.promises.link;
  let 见意图 = false;
  fs.promises.link = async (从, 到) => {
    if (/owner\.\d{8}\.json$/.test(String(到)) && String(从).endsWith(".tmp")) {
      let 文 = null;
      try { 文 = JSON.parse(fs.readFileSync(从, "utf8")); } catch { /* ignore */ }
      if (文 && 文.删除 && 文.files && 文.files[旧日]) {        // 删除意图提交
        见意图 = true;
        if (模式 === "intent-before") process.exit(0);
        const r = await 原link(从, 到);
        if (模式 === "after-intent") process.exit(0);
        return r;
      }
      if (文 && 文.删除 === null && 文.files && !文.files[旧日] && 见意图) {   // 删除后的最终清单提交
        if (模式 === "after-unlink") process.exit(0);
      }
    }
    return 原link(从, 到);
  };
  if (模式 === "after-rename") {
    const 原unlink = fs.promises.unlink;
    fs.promises.unlink = async (p) => {
      if (String(p).includes("trash-")) process.exit(0);
      return 原unlink(p);
    };
  }
}

const w = [];
const s = 建统计({ 队列: "Q-删", 会话: "S-删", 禁区: [], 记: (l, x) => w.push(String(x)) });
s.确认环境();
s.记录("终态", { 执行: "e", 去重: "终态|删", 结果: "已完成" });
for (let i = 0; i < 200 && !s.是否启用() && w.length === 0; i++) await 睡(20);
await 睡(300);
const 启用 = s.是否启用();
await s.关闭();
process.stdout.write(JSON.stringify({ enabled: 启用, warns: w }));

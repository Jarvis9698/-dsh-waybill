// 崩溃子进程：在指定次数的清单 link 处直接结束进程（模拟突然退出）。
// 用法：node 崩溃子进程.mjs <before:N|after:N|exit|clean>   （HOME 指向临时目录）
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";

const 模式 = process.argv[2] || "clean";
const 家 = homedir();
const 仓库根 = join(dirname(fileURLToPath(import.meta.url)), "..");
const { 建统计 } = await import(pathToFileURL(join(仓库根, "trial", "trial-stats.js")).href);

// 部分写入后在 write 里直接退出：模式 部分:<字节数>
const 部分字节 = (() => { const m = /^部分:(\d+)$/.exec(模式); return m ? Number(m[1]) : null; })();
if (部分字节 !== null) {
  const 原open = fs.promises.open;
  fs.promises.open = async (路, flags, ...余) => {
    const h = await 原open(路, flags, ...余);
    if (String(路).endsWith(".jsonl") && String(flags).includes("+")) {
      const 原write = h.write.bind(h);
      h.write = async (buf, off, len, pos) => {
        await 原write(buf, off, Math.min(部分字节, len), pos);
        process.exit(0);
      };
    }
    return h;
  };
}
const 原link = fs.promises.link;
let n = 0;
fs.promises.link = async (从, 到) => {
  if (/owner\.\d{8}\.json$/.test(String(到)) && String(从).endsWith(".tmp")) {
    n += 1;
    if (模式 === "before:" + n) process.exit(0);
    const r = await 原link(从, 到);
    if (模式 === "after:" + n) process.exit(0);
    return r;
  }
  return 原link(从, 到);
};

const 警告 = [];
const s = 建统计({ 队列: "Q-崩溃", 会话: "S-崩溃", 禁区: [], 记: (l, w) => 警告.push(String(w)) });
s.确认环境();
s.记录("受理", { 执行: "e", 去重: "崩溃-base" });
if (部分字节 !== null) { for (let i = 0; i < 40; i++) s.记录("提问拦截", { 执行: "e" }); }   // 让批次文本足够长
for (let i = 0; i < 150; i++) { await new Promise((r) => setTimeout(r, 20)); if (s.是否启用() || 警告.length) break; }
await new Promise((r) => setTimeout(r, 150));
if (模式 === "exit") process.exit(0);                 // 不关闭：模拟进程崩溃，写者租约留在磁盘
await s.关闭();
process.stdout.write(JSON.stringify({ enabled: s.是否启用(), warns: 警告, links: n }));

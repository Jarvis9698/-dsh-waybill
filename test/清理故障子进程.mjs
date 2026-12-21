// 清理故障子进程：真实独立进程做「一次性 lstat / unlink 故障 → 退出 → 重启重放」验证。
// 用法：node 清理故障子进程.mjs <first|restart> [lstat:EIO|lstat:EACCES|lstat:EPERM|unlink:EPERM]
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const 模式 = process.argv[2] || "first";
const 故障 = process.argv[3] || "";
const 队列 = process.argv[4] || "Q-清理";
const 会话 = process.argv[5] || "S-清理";
const 仓库根 = join(dirname(fileURLToPath(import.meta.url)), "..");
const { 建统计 } = await import(pathToFileURL(join(仓库根, "trial", "trial-stats.js")).href);
const 睡 = (ms) => new Promise((r) => setTimeout(r, ms));
const 命中 = { v: false };
const 日临时 = /day\.[0-9a-f]{12}\.tmp$/;

if (故障.startsWith("lstat:")) {
  const 码 = 故障.slice(6);
  const 原lstat = fs.promises.lstat;
  fs.promises.lstat = async (p, ...余) => {
    if (!命中.v && 日临时.test(String(p))) {
      命中.v = true;
      const e = new Error("injected " + 码); e.code = 码; throw e;
    }
    return 原lstat(p, ...余);
  };
} else if (故障.startsWith("unlink:")) {
  const 码 = 故障.slice(7);
  const 原unlink = fs.promises.unlink;
  fs.promises.unlink = async (p) => {
    if (!命中.v && 日临时.test(String(p))) { 命中.v = true; const e = new Error("injected " + 码); e.code = 码; throw e; }
    return 原unlink(p);
  };
}

const 警告 = [];
const s = 建统计({ 队列, 会话, 禁区: [], 记: (l, x) => 警告.push(String(x)) });
s.确认环境();
s.记录("终态", { 执行: "e", 去重: "终态|清理故障", 结果: "已完成" });
const 止 = Date.now() + 15000;
while (Date.now() < 止 && !s.是否启用() && 警告.length === 0) await 睡(20);
await 睡(250);
const 启用 = s.是否启用();
await s.关闭();
process.stdout.write(JSON.stringify({ 模式, 故障, 启用, 警告: 警告.map(String), 命中: 命中.v, 队列, 会话 }));

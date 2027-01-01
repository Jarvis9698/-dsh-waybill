// 并发子进程：hold-link:N = 在第 N 次清单 link 前暂停（用 <家>/release 放行）；probe = 尝试初始化并报告。
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";

const 模式 = process.argv[2] || "probe";
const 家 = homedir();
const 仓库根 = join(dirname(fileURLToPath(import.meta.url)), "..");
const { 建统计 } = await import(pathToFileURL(join(仓库根, "trial", "trial-stats.js")).href);

const hold = (() => { const m = /^hold-link:(\d+)$/.exec(模式); return m ? Number(m[1]) : null; })();
if (hold !== null) {
  const 原link = fs.promises.link;
  let n = 0;
  fs.promises.link = async (从, 到) => {
    if (/owner\.\d{8}\.json$/.test(String(到)) && String(从).endsWith(".tmp")) {
      n += 1;
      if (n === hold) {
        fs.writeFileSync(join(家, "sentinel"), String(process.pid));
        const 止 = Date.now() + 15000;
        while (Date.now() < 止 && !fs.existsSync(join(家, "release"))) await new Promise((r) => setTimeout(r, 10));
      }
    }
    return 原link(从, 到);
  };
}

const 警告 = [];
const s = 建统计({ 队列: "Q-并发", 会话: "S-并发", 禁区: [], 记: (l, w) => 警告.push(String(w)) });
s.确认环境();
s.记录("受理", { 执行: "e", 去重: "并发-受理" });
s.记录("终态", { 执行: "e", 去重: "终态|并发", 结果: "已完成" });
const 止 = Date.now() + 6000;
while (Date.now() < 止 && !s.是否启用() && 警告.length === 0) await new Promise((r) => setTimeout(r, 20));
if (模式 !== "probe") await new Promise((r) => setTimeout(r, 600));
const 启用 = s.是否启用();
await s.关闭();
process.stdout.write(JSON.stringify({ enabled: 启用, warns: 警告 }));

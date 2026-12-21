// 写者资格子进程：hold = 持有写者资格 3 秒；probe = 尝试初始化并报告结果。
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const 模式 = process.argv[2] || "probe";
const 仓库根 = join(dirname(fileURLToPath(import.meta.url)), "..");
const { 建统计 } = await import(pathToFileURL(join(仓库根, "trial", "trial-stats.js")).href);
const 警告 = [];
const s = 建统计({ 队列: "Q-资格", 会话: "S-资格", 禁区: [], 记: (l, w) => 警告.push(String(w)) });
s.确认环境();
const 止 = Date.now() + 3000;
while (Date.now() < 止 && !s.是否启用() && 警告.length === 0) await new Promise((r) => setTimeout(r, 20));
if (模式 === "hold") {
  s.记录("受理", { 执行: "e", 去重: "hold-base" });
  process.stdout.write("READY:" + JSON.stringify({ enabled: s.是否启用() }) + "\n");
  await new Promise((r) => setTimeout(r, 3000));
  await s.关闭();
  process.stdout.write("DONE\n");
} else {
  const 启用 = s.是否启用();
  if (启用) s.记录("投递", { 执行: "e", 去重: "probe-after", 结果: "ok" });
  await new Promise((r) => setTimeout(r, 200));
  await s.关闭();
  process.stdout.write(JSON.stringify({ enabled: 启用, warns: 警告, ok: true }));
}

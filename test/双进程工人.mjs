// 独立的 Node 进程：装插件（假 ctx）、可选派单、扫一轮、保持存活等父进程 kill。
// 用法: node test/双进程工人.mjs '<json 参数>'
import { 建环境, 写请求, 睡 } from "./helpers.mjs";

const 参数 = JSON.parse(process.argv[2] ?? "{}");

// 工人被 kill 时不会跑 exit 钩子 → 让它的临时目录落在父进程登记的根下面，由父进程统一清理
if (参数.临时根) {
  process.env.TEMP = 参数.临时根;
  process.env.TMP = 参数.临时根;
  process.env.TMPDIR = 参数.临时根;
}

const 环境 = 建环境({
  队列: 参数.队列,
  协调目录: 参数.协调目录,
  管理目录: 参数.管理目录,
  sessionId: 参数.sessionId,
  worktree: 参数.worktree,
  taskTimeoutMs: 参数.taskTimeoutMs ?? 600000,
  convergeWaitMs: 参数.convergeWaitMs ?? 20,
  instanceId: 参数.instanceId,
});

if (参数.编号) 写请求(环境.队列, 参数.编号, 参数.内容 ?? "做点事");

await 环境.控制.扫一轮();
await 睡(50);

process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, 是消费者: 环境.控制.是消费者, followup: 环境.计数.followup }) + "\n");

// 保持存活，等父进程 kill
setTimeout(() => process.exit(0), 参数.保持毫秒 ?? 60000);

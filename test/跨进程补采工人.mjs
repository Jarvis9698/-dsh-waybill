// 真正跨 Node 进程的补采现场工人：每个角色都是独立进程，只通过磁盘文件交接，不共享内存。
// 用法: node test/跨进程补采工人.mjs '<json 参数>'   模式：造现场 / 接管验证 / 新授权接管
import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数, 人工解除决定文件名 } from "./helpers.mjs";

const 参数 = JSON.parse(process.argv[2] ?? "{}");
const 编号 = 参数.编号;
const 输出 = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const 公共 = { 队列: 参数.队列, 协调目录: 参数.协调目录, 管理目录: 参数.管理目录,
  sessionId: 参数.sessionId, worktree: 参数.worktree };

function 发一轮(环境, 编号) {
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 读状态(环境.队列, 编号).消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
}
function 写人工解除(环境, 编号, 操作人) {
  const 状态 = 读状态(环境.队列, 编号);
  const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
  mkdirSync(环境.管理目录, { recursive: true });
  写文件(环境.管理目录, 编号 + "-解除阻塞.json", {
    编号, 操作人: 操作人 ?? "运维甲", 依据: "已核实会话停止", 原锁令牌: 令牌,
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: true,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
}

if (参数.模式 === "造现场") {
  const 开关 = { 进度: false };
  const 环境 = 建环境(Object.assign({}, 公共, {
    故障注入: (e) => {
      if (e.操作 !== "写状态") return false;
      if (e.阶段 === "已结束") return true;              // 终态发布失败
      if (e.采集进度 === "已采集") return 开关.进度;      // 补采时进度写盘失败
      return false;
    },
  }));
  写请求(环境.队列, 编号, "做点事");
  await 扫(环境);
  发一轮(环境, 编号);
  await 睡(120);
  写请求(环境.队列, 编号 + "-B", "下一个");

  appendFileSync(join(环境.队列, 编号 + "-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);

  开关.进度 = true;
  写人工解除(环境, 编号);
  await 扫(环境, 1, 150);

  const 状态 = 读状态(环境.队列, 编号);
  const 证据 = 读JSON(join(环境.队列, 编号 + "-证据.json"));
  const 决 = 读JSON(join(环境.管理目录, 人工解除决定文件名(环境.队列, 编号)));
  输出({ 角色: "造现场", pid: process.pid, 状态代次: 状态.采集代次, 证据代次: 证据.采集代次,
    证据摘要: 证据.diff摘要, 补采已占用: 决.补采已占用, followup: 环境.计数.followup });
  process.exit(0);
}

if (参数.模式 === "接管验证") {
  // 先用文件在工作树追加 LATER、再损坏交付证据（不共享任何内存对象）
  writeFileSync(join(公共.worktree, "a.txt"), readFileSync(join(公共.worktree, "a.txt"), "utf8") + "LATER\n", "utf8");
  writeFileSync(join(公共.队列, 编号 + "-diff.txt"), "改坏", "utf8");

  const 环境 = 建环境(公共);
  await 扫(环境, 4, 80);
  const 状态 = 读状态(环境.队列, 编号);
  const 证据 = 读JSON(join(环境.队列, 编号 + "-证据.json"));
  输出({ 角色: "接管验证", pid: process.pid, 阶段: 状态.阶段, 需要人工核查: 状态.需要人工核查,
    工作区可接单: 状态.工作区可接单, 采集代次: 状态.采集代次, 锁数: 任务锁数(环境),
    证据摘要: 证据.diff摘要, 证据代次: 证据.采集代次,
    B状态: (读状态(环境.队列, 编号 + "-B") || { 状态: "排队中" }).状态, followup: 环境.计数.followup,
    决定占用: (读JSON(join(环境.管理目录, 人工解除决定文件名(环境.队列, 编号))) || {}).补采已占用 });
  process.exit(0);
}

if (参数.模式 === "新授权接管") {
  const 环境 = 建环境(公共);
  await 扫(环境, 1, 40);                       // 恢复一单 → 等待核查（会发新的阻塞事件ID）
  输出({ ready: true, pid: process.pid });
  // 等父进程把新的人工确认写进来，再继续扫到结束（最多 ~8 秒）
  const 期限 = Date.now() + 8000;
  while (Date.now() < 期限) {
    await 扫(环境, 1, 60);
    if (读状态(环境.队列, 编号)?.阶段 === "已结束") break;
  }
  const 状态 = 读状态(环境.队列, 编号);
  const 证据 = 读JSON(join(环境.队列, 编号 + "-证据.json"));
  const 凭证 = 读JSON(join(环境.队列, 编号 + "-证据凭证.json"));
  输出({ 角色: "新授权接管", pid: process.pid, 阶段: 状态.阶段, 状态代次: 状态.采集代次,
    证据代次: 证据.采集代次, 凭证代次: 凭证.采集代次, 补采原代次: 证据.补采原代次,
    补采原摘要: 证据.补采原摘要, 补采原字节: 证据.补采原字节, 证据摘要: 证据.diff摘要,
    followup: 环境.计数.followup, B状态: (读状态(环境.队列, 编号 + "-B") || { 状态: "排队中" }).状态 });
  process.exit(0);
}

输出({ 错误: "未知模式 " + String(参数.模式) });
process.exit(2);

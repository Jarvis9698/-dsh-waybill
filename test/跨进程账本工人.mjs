// 跨进程补采/账本现场工人（第二轮）：只通过磁盘文件交接，不共享内存。
// 模式：首采进度失败 / gen2进度失败 / 两代进度失败 / 扫描
import { appendFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 写请求, 写文件, 读状态, 读JSON, 扫, 睡, 任务锁数 } from "./helpers.mjs";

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
function 写人工解除(环境, 编号) {
  const 状态 = 读状态(环境.队列, 编号);
  const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
  mkdirSync(环境.管理目录, { recursive: true });
  写文件(环境.管理目录, 编号 + "-解除阻塞.json", {
    编号, 操作人: "运维甲", 依据: "已核实会话停止", 原锁令牌: 令牌,
    阻塞事件ID: 状态.阻塞事件ID, 已确认补采: true,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
}

if (参数.模式 === "首采进度失败") {
  const 环境 = 建环境(Object.assign({}, 公共, {
    故障注入: (e) => e.操作 === "写状态" && e.采集进度 === "已采集",
  }));
  写请求(环境.队列, 编号, "做点事");
  await 扫(环境);
  发一轮(环境, 编号);
  await 睡(120);
  const 状态 = 读状态(环境.队列, 编号);
  输出({ 角色: "首采进度失败", pid: process.pid, 状态代次: 状态.采集代次 ?? null,
    采集进度: 状态.采集进度 ?? null, 证据代次: 读JSON(join(环境.队列, 编号 + "-证据.json"))?.采集代次 ?? null });
  process.exit(0);
} else if (参数.模式 === "首采证据写失败") {
  const 环境 = 建环境(公共);
  写请求(环境.队列, 编号, "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  writeFileSync(join(环境.队列, 编号 + "-证据.json"), "{}", "utf8");   // 占位：让证据写入时 rename 覆盖只读文件失败
  chmodSync(join(环境.队列, 编号 + "-证据.json"), 0o444);
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(150);
  const 状态 = 读状态(环境.队列, 编号);
  输出({ 角色: "首采证据写失败", pid: process.pid, 阶段: 状态.阶段,
    证据代次: 读JSON(join(环境.队列, 编号 + "-证据.json"))?.采集代次 ?? null });
  process.exit(0);
} else if (参数.模式 === "首采账本失败") {
  const 环境 = 建环境(Object.assign({}, 公共, { 故障注入: (e) => e.操作 === "写账本" }));
  写请求(环境.队列, 编号, "做点事");
  await 扫(环境);
  发一轮(环境, 编号);
  await 睡(120);
  const 状态 = 读状态(环境.队列, 编号);
  输出({ 角色: "首采账本失败", pid: process.pid, 阶段: 状态.阶段, 状态代次: 状态.采集代次 ?? null,
    证据代次: 读JSON(join(环境.队列, 编号 + "-证据.json"))?.采集代次 ?? null });
  process.exit(0);
} else if (参数.模式 === "gen2进度失败" || 参数.模式 === "两代进度失败") {
  const 开关 = { 进度: false };
  const 环境 = 建环境(Object.assign({}, 公共, {
    故障注入: (e) => {
      if (e.操作 !== "写状态") return false;
      if (e.阶段 === "已结束") return true;                 // 终态发布失败
      if (e.采集进度 === "已采集") return 开关.进度;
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
  await 扫(环境, 1, 150);                                   // 第 2 代落盘，进度没写进去

  if (参数.模式 === "两代进度失败") {
    writeFileSync(join(环境.队列, 编号 + "-diff.txt"), "改坏", "utf8");      // 第 2 代证据受损
    await 扫(环境, 1, 80);
    写人工解除(环境, 编号);                                   // 新的人工授权（新核查事件）
    await 扫(环境, 1, 150);                                  // 第 3 代落盘，进度还是没写进去
  }

  const 状态 = 读状态(环境.队列, 编号);
  const 证据 = 读JSON(join(环境.队列, 编号 + "-证据.json"));
  输出({ 角色: 参数.模式, pid: process.pid, 状态代次: 状态.采集代次 ?? null,
    采集进度: 状态.采集进度 ?? null, 证据代次: 证据?.采集代次 ?? null,
    证据摘要: 证据?.diff摘要 ?? null, followup: 环境.计数.followup });
  process.exit(0);
} else if (参数.模式 === "首采终态失败") {
  const 环境 = 建环境(Object.assign({}, 公共, {
    故障注入: (e) => e.操作 === "写状态" && e.阶段 === "已结束",
  }));
  写请求(环境.队列, 编号, "做点事");
  await 扫(环境);
  发一轮(环境, 编号);
  await 睡(150);
  const 状态 = 读状态(环境.队列, 编号);
  输出({ 角色: "首采终态失败", pid: process.pid, 阶段: 状态.阶段, 状态代次: 状态.采集代次 ?? null });
  process.exit(0);
} else if (参数.模式 === "等待授权扫描") {
  const 环境 = 建环境(公共);
  await 扫(环境, 1, 40);                       // 恢复一单 → 等待核查（会发新的阻塞事件ID）
  输出({ ready: true, pid: process.pid });
  const 期限 = Date.now() + (参数.期限毫秒 ?? 8000);
  while (Date.now() < 期限) {
    await 扫(环境, 1, 60);
    if (读状态(环境.队列, 编号)?.阶段 === "已结束") break;
  }
  const 状态 = 读状态(环境.队列, 编号);
  const 证据 = 读JSON(join(环境.队列, 编号 + "-证据.json"));
  输出({ 角色: "等待授权扫描", pid: process.pid, 阶段: 状态.阶段, 采集代次: 状态.采集代次 ?? null,
    证据代次: 证据?.采集代次 ?? null, 证据摘要: 证据?.diff摘要 ?? null,
    锁数: 任务锁数(环境), followup: 环境.计数.followup,
    B状态: (读状态(环境.队列, 编号 + "-B") || { 状态: "排队中" }).状态 });
  process.exit(0);
} else if (参数.模式 === "扫描") {
  const 环境 = 建环境(公共);
  await 扫(环境, 参数.轮数 ?? 3, 80);
  const 状态 = 读状态(环境.队列, 编号);
  const 证据 = 读JSON(join(环境.队列, 编号 + "-证据.json"));
  输出({ 角色: "扫描", pid: process.pid, 阶段: 状态.阶段, 需要人工核查: 状态.需要人工核查,
    工作区可接单: 状态.工作区可接单, 采集代次: 状态.采集代次 ?? null, 证据代次: 证据?.采集代次 ?? null,
    证据摘要: 证据?.diff摘要 ?? null, 锁数: 任务锁数(环境), followup: 环境.计数.followup,
    B状态: (读状态(环境.队列, 编号 + "-B") || { 状态: "排队中" }).状态 });
  process.exit(0);
} else {
  输出({ 错误: "未知模式 " + String(参数.模式) });
  process.exit(2);
}

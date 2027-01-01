// 用真实插件（假 ctx / 临时仓库 / 临时队列）生成各种结单阶段的状态文件，供跨语言客户端兼容测试用。
// 用法: node test/状态样本.mjs <目标目录>
// 输出: {"样本": {"名称": {"队列": "...", "编号": "..."}}}
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 扫, 睡, 记临时目录 } from "./helpers.mjs";

const 目标 = process.argv[2];
if (!目标) { console.error("需要目标目录"); process.exit(2); }
mkdirSync(目标, { recursive: true });

const 样本 = {};
const 库 = 建仓库();

async function 跑(名称, 选项) {
  const 根 = join(目标, 名称);
  const 队列 = join(根, "queue");
  mkdirSync(队列, { recursive: true });
  const 环境 = 建环境({ 队列, 协调目录: join(根, "coord"), 管理目录: join(根, "admin"),
    sessionId: "s-" + 名称, worktree: 库.目录, 故障注入: 选项.故障 });
  const 编号 = 名称;
  写请求(队列, 编号, "做点事");
  await 扫(环境);
  const 消息ID = 读状态(队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(120);
  if (选项.后续) await 选项.后续(环境, 队列, 编号);
  样本[名称] = { 队列, 编号, 阶段: 读状态(队列, 编号).阶段, 状态: 读状态(队列, 编号).状态 };
}

// 普通执行中：只派单，不发 turn 事件
{
  const 根 = join(目标, "执行中");
  const 队列 = join(根, "queue");
  mkdirSync(队列, { recursive: true });
  const 环境 = 建环境({ 队列, 协调目录: join(根, "coord"), 管理目录: join(根, "admin"),
    sessionId: "s-执行中", worktree: 库.目录 });
  写请求(队列, "执行中", "做点事");
  await 扫(环境);
  样本["执行中"] = { 队列, 编号: "执行中", 阶段: 读状态(队列, "执行中").阶段, 状态: 读状态(队列, "执行中").状态 };
}

await 跑("正常完成", {});
await 跑("采证阶段", { 故障: (e) => e.操作 === "写状态" && e.阶段 === "结单中" });
await 跑("转保护失败", { 故障: (e) => e.操作 === "转保护" });
await 跑("最终发布失败", { 故障: (e) => e.操作 === "写状态" && e.阶段 === "已结束" });
await 跑("重启等待核查", {
  故障: (e) => e.操作 === "写状态" && e.阶段 === "已结束",
  后续: async (甲, 队列) => {
    甲.控制.模拟死亡();
    const 乙 = 建环境({ 队列, 协调目录: join(目标, "重启等待核查", "coord"),
      管理目录: join(目标, "重启等待核查", "admin"), sessionId: "s-重启等待核查", worktree: 库.目录 });
    await 扫(乙);
    await 睡(80);
  },
});
await 跑("人工恢复完成", {
  故障: (e) => e.操作 === "写状态" && e.阶段 === "已结束",
  后续: async (甲, 队列, 编号) => {
    甲.控制.模拟死亡();
    const 根 = join(目标, "人工恢复完成");
    const 乙 = 建环境({ 队列, 协调目录: join(根, "coord"), 管理目录: join(根, "admin"),
      sessionId: "s-人工恢复完成", worktree: 库.目录 });
    await 扫(乙);
    const 状态 = 读状态(队列, 编号);
    const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
    mkdirSync(join(根, "admin"), { recursive: true });
    写文件(join(根, "admin"), 编号 + "-解除阻塞.json", {
      编号, 操作人: "运维甲", 依据: "已核实", 原锁令牌: 令牌,
      阻塞事件ID: 状态.阻塞事件ID,
      已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
    });
    await 扫(乙, 1, 150);
  },
});

process.stdout.write(JSON.stringify({ 样本 }) + "\n");

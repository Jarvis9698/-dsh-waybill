// 待定状态 / 事件循环可用性的子进程探针（由 test/试用统计待定.test.mjs 以硬超时启动）。
// 用法：node 待定子进程.mjs <模式> [trial|noop]
import { register } from "node:module";
import { existsSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 仓库根 = join(此处, "..");
const 模式 = process.argv[2] || "";
const 变体 = process.argv[3] || "trial";

const 家 = homedir();
const 统计根 = join(家, ".dsh-waybill-stats");
function 统计行们() {
  const 出 = [];
  if (!existsSync(统计根)) return 出;
  const 走 = (d) => { for (const x of readdirSync(d, { withFileTypes: true })) { const c = join(d, x.name); if (x.isDirectory()) 走(c); else if (x.name.endsWith(".jsonl")) 出.push(c); } };
  走(统计根);
  return 出.flatMap((f) => readFileSync(f, "utf8").split("\n").filter(Boolean));
}
const 停 = (ms) => new Promise((r) => setTimeout(r, ms));
async function 计时(毫秒) {
  let 滴答 = 0; const t = setInterval(() => { 滴答 += 1; }, 10);
  await 停(毫秒); clearInterval(t); return 滴答;
}
function 装加载器() {
  if (变体 === "noop") {
    const 目标 = pathToFileURL(join(仓库根, "lib", "trial-stats.js")).href;
    const 文件 = join(mkdtempSync(join(tmpdir(), "wb-wait-loader-")), "loader.mjs");
    writeFileSync(文件, 'export async function resolve(s, c, n) { if (s === "../lib/trial-stats.js" && String(c?.parentURL ?? "").endsWith("/test/legacy-index.mjs")) return { url: ' + JSON.stringify(目标) + ', shortCircuit: true }; return n(s, c); }\n');
    register(pathToFileURL(文件).href);
  } else {
    const 目标 = pathToFileURL(join(仓库根, "trial", "trial-stats.js")).href;
    const 文件 = join(mkdtempSync(join(tmpdir(), "wb-wait-loader-")), "loader.mjs");
    writeFileSync(文件, 'export async function resolve(s, c, n) { if (s === "../lib/trial-stats.js" && String(c?.parentURL ?? "").endsWith("/test/legacy-index.mjs")) return { url: ' + JSON.stringify(目标) + ', shortCircuit: true }; return n(s, c); }\n');
    register(pathToFileURL(文件).href);
  }
}
async function 取助手() { 装加载器(); return await import(pathToFileURL(join(此处, "helpers.mjs")).href); }
async function 取统计模块() {
  const p = 变体 === "noop" ? join(仓库根, "lib", "trial-stats.js") : join(仓库根, "trial", "trial-stats.js");
  return await import(pathToFileURL(p).href);
}

const 结果 = { 模式, 变体, 家 };

if (模式 === "collector-spin") {
  const { 建统计 } = await 取统计模块();
  const 警告 = [];
  const s = 建统计({ 队列: "Q", 会话: "S", 禁区: [], 记: (l, w) => 警告.push(String(w)) });
  s.记录("提问拦截", { 执行: "e" });          // 未确认 → 只入队，不得自旋
  结果.滴答 = await 计时(300);
  结果.启用 = s.是否启用();
  结果.目录存在 = existsSync(统计根);
  结果.警告 = 警告;
  await s.关闭();
  结果.关闭后 = true;
} else if (模式 === "collector-confirm-later") {
  const { 建统计 } = await 取统计模块();
  const 警告 = [];
  const s = 建统计({ 队列: "Q", 会话: "S", 禁区: [], 记: (l, w) => 警告.push(String(w)) });
  s.记录("受理", { 执行: "e", 去重: "a" });
  结果.确认前目录存在 = existsSync(统计根);
  结果.确认前滴答 = await 计时(150);
  s.确认环境();
  const 止 = Date.now() + 3000;
  while (Date.now() < 止 && 统计行们().length === 0) await 停(20);
  结果.行数 = 统计行们().length;
  结果.启用 = s.是否启用();
  await s.关闭();
} else if (模式 === "collector-close-pending") {
  const { 建统计 } = await 取统计模块();
  const s = 建统计({ 队列: "Q", 会话: "S", 禁区: [], 记: () => {} });
  s.记录("提问拦截", { 执行: "e" });
  const 起 = Date.now();
  await s.关闭();
  结果.关闭耗时毫秒 = Date.now() - 起;
  await s.关闭();                       // 幂等：重复关闭同样结束
  结果.重复关闭 = true;
  结果.目录存在 = existsSync(统计根);
} else if (模式 === "plugin-ask-bound") {
  const { 建环境, 睡 } = await 取助手();
  const 环境 = 建环境({ sessionId: "s-无工作区", 管理目录: join(家, "admin"), 协调目录: join(家, "coord"), 队列: join(家, "q") });
  const 检 = (会话) => 环境.工具服务.检查调用({ name: "ask_user_question", agent: { session: { header: { id: 会话 } } } });
  结果.拦截1 = String(检("s-无工作区")).slice(0, 12);
  结果.拦截2 = String(检("s-无工作区")).slice(0, 12);
  结果.滴答 = await 计时(300);
  结果.目录存在 = existsSync(统计根);
  环境.控制.停机();
  await 环境.控制.等待统计关闭(2000);
  await 睡(20);
} else if (模式 === "plugin-ask-other") {
  const { 建环境 } = await 取助手();
  const 环境 = 建环境({ sessionId: "s-无工作区2", 管理目录: join(家, "admin2"), 协调目录: join(家, "coord2"), 队列: join(家, "q2") });
  const 检 = (会话) => 环境.工具服务.检查调用({ name: "ask_user_question", agent: { session: { header: { id: 会话 } } } });
  结果.别的会话 = 检("不相干会话") === undefined;
  结果.滴答 = await 计时(200);
  结果.目录存在 = existsSync(统计根);
  环境.控制.停机();
} else if (模式 === "plugin-restart") {
  const { 建环境, 建仓库, 写请求, 读状态, 扫, 睡, 写文件 } = await 取助手();
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录, sessionId: "s-重启", 管理目录: join(家, "admin3"), 协调目录: join(家, "coord3"), 队列: join(家, "q3") });
  写请求(甲.队列, "R1", "做点事"); await 扫(甲);
  甲.控制.模拟死亡(); 甲.控制.停机();
  await 甲.控制.等待统计关闭(2000);
  try { unlinkSync(join(甲.队列, "R1-恢复.json")); } catch { /* ignore */ }
  try { unlinkSync(join(甲.队列, "R1-基线.json")); } catch { /* ignore */ }
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录, sessionId: "s-重启" });
  await 扫(乙);
  结果.阶段 = (读状态(甲.队列, "R1") || {}).阶段 || null;
  结果.滴答 = await 计时(300);
  乙.控制.停机();
} else if (模式 === "recovery-worktree") {
  const { 建环境, 建仓库, 写请求, 读状态, 扫, 睡, 读JSON } = await 取助手();
  const 库 = 建仓库();
  const 场景 = async (名, 改) => {
    const 根 = mkdtempSync(join(tmpdir(), "wb-rw-" + 名 + "-"));
    const 甲 = 建环境({ worktree: 库.目录, sessionId: "s-" + 名, 队列: join(根, "q"), 协调目录: join(根, "coord"), 管理目录: join(根, "admin") });
    写请求(甲.队列, "T-" + 名, "做点事");
    await 扫(甲);
    const 已投 = (读状态(甲.队列, "T-" + 名) || {}).阶段;
    甲.控制.模拟死亡();
    甲.控制.停机();
    await 甲.控制.等待统计关闭(2000);
    const 编号 = "T-" + 名;
    // 按场景改写恢复/基线/状态文件
    改({ 队列: 甲.队列, 编号, 管理目录: 甲.管理目录 });
    const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录, sessionId: "s-" + 名 });
    await 扫(乙);
    const 当 = 乙.控制.取当前();
    const 状 = 读状态(甲.队列, 编号) || {};
    const 结果 = { 名, 已投, 工作区: 当 ? 当.工作区 : null, 阶段: 状.阶段 ?? null, 需人工: 状.需要人工核查 ?? null, 锁数: (乙.控制.协调 ? 0 : 0) };
    乙.控制.停机();
    await 乙.控制.等待统计关闭(2000);
    return 结果;
  };
  const 删 = (p) => { try { unlinkSync(p); } catch { /* ignore */ } };
  const 改状态 = (队列, 编号, 补) => { const f = join(队列, 编号 + "-状态.json"); const j = JSON.parse(readFileSync(f, "utf8")); Object.assign(j, 补); writeFileSync(f, JSON.stringify(j)); };
  结果.场景们 = [];
  结果.场景们.push(await 场景("无可靠记录_状态带工作区", ({ 队列, 编号 }) => { 删(join(队列, 编号 + "-恢复.json")); 删(join(队列, 编号 + "-基线.json")); 改状态(队列, 编号, { 工作区: "E:\\状态-不该采用" }); }));
  结果.场景们.push(await 场景("状态与恢复记录冲突", ({ 队列, 编号 }) => { 改状态(队列, 编号, { 工作区: "E:\\状态-冲突" }); }));
  结果.场景们.push(await 场景("正常恢复文件", () => {}));
  结果.场景们.push(await 场景("仅基线存在", ({ 队列, 编号 }) => { 删(join(队列, 编号 + "-恢复.json")); }));
  结果.场景们.push(await 场景("无恢复无基线", ({ 队列, 编号 }) => { 删(join(队列, 编号 + "-恢复.json")); 删(join(队列, 编号 + "-基线.json")); }));
} else if (模式 === "cordis-multi") {
  装加载器();
  const { existsSync: ex } = await import("node:fs");
  const 运行时 = process.env.DSH_RUNTIME_NODE_MODULES;
  const { Context } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "cordis", "lib", "index.js")).href);
  const { ToolsService } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "dsh-tools", "lib", "index.js")).href);
  // dsh-llm 桩
  const 桩 = pathToFileURL(join(此处, "stubs", "dsh-llm.mjs")).href;
  const 文件2 = join(mkdtempSync(join(tmpdir(), "wb-wait-llm-")), "loader.mjs");
  writeFileSync(文件2, 'export async function resolve(s, c, n) { if (s === "@deepseek-ai/dsh-llm") return { url: ' + JSON.stringify(桩) + ', shortCircuit: true }; return n(s, c); }\n');
  register(pathToFileURL(文件2).href);
  const 插件 = await import(pathToFileURL(join(仓库根, "test", "legacy-index.mjs")).href);
  const 根 = new Context();
  根.plugin({ name: "服务", apply(ctx) {
    ctx.provide("systemPrompt", { tools() {}, section() {}, getSectionOrder: () => 0 });
    ctx.provide("sessionController", { async resolveAgent() { return { error: "none" }; } });
    ctx.provide("sessions", { async flush() {} });
  } });
  根.plugin(ToolsService);
  await 停(30);
  const 根目录 = mkdtempSync(join(tmpdir(), "wb-wait-cordis-"));
  const 纤维们 = [];
  for (const 名 of ["s-多1", "s-多2"]) {
    纤维们.push(根.plugin(插件, { queueDir: join(根目录, "q-" + 名), sessionId: 名, pollMs: 500, taskTimeoutMs: 60000, convergeWaitMs: 20, coordDir: join(根目录, "coord"), adminDir: join(根目录, "admin"), instanceId: "cd-" + 名 }));
  }
  await 停(60);
  const 检 = (会话) => 根.tools.checkGuards({ name: "ask_user_question", agent: { session: { header: { id: 会话 } } } });
  结果.拦1 = !!检("s-多1"); 结果.拦2 = !!检("s-多2");
  结果.其他会话 = 检("别的会话") === undefined;
  结果.滴答 = await 计时(300);
  结果.目录存在 = ex(统计根);
  for (const f of 纤维们) f.dispose();
  await 停(150);
  结果.卸载后拦截 = 检("s-多1") === undefined;
  结果.卸载后滴答 = await 计时(100);
} else if (模式 === "cordis-dispose") {
  // 实际 Cordis dispose：慢写期间卸载，等可等待信号拿关闭结果
  装加载器();
  const 运行时 = process.env.DSH_RUNTIME_NODE_MODULES;
  const { Context } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "cordis", "lib", "index.js")).href);
  const { ToolsService } = await import(pathToFileURL(join(运行时, "@deepseek-ai", "dsh-tools", "lib", "index.js")).href);
  const 桩 = pathToFileURL(join(此处, "stubs", "dsh-llm.mjs")).href;
  const 文件2 = join(mkdtempSync(join(tmpdir(), "wb-wait-llm-")), "loader.mjs");
  writeFileSync(文件2, 'export async function resolve(s, c, n) { if (s === "@deepseek-ai/dsh-llm") return { url: ' + JSON.stringify(桩) + ', shortCircuit: true }; return n(s, c); }\n');
  register(pathToFileURL(文件2).href);
  const 插件 = await import(pathToFileURL(join(仓库根, "test", "legacy-index.mjs")).href);
  const 根 = new Context();
  根.plugin({ name: "服务", apply(ctx) {
    ctx.provide("systemPrompt", { tools() {}, section() {}, getSectionOrder: () => 0 });
    ctx.provide("sessionController", { async resolveAgent() { return { error: "none" }; } });
    ctx.provide("sessions", { async flush() {} });
  } });
  根.plugin(ToolsService);
  await 停(30);
  const 根目录 = mkdtempSync(join(tmpdir(), "wb-wait-cordis2-"));
  const 纤维 = 根.plugin(插件, { queueDir: join(根目录, "q"), sessionId: "s-处置", pollMs: 500, taskTimeoutMs: 60000, convergeWaitMs: 20, coordDir: join(根目录, "coord"), adminDir: join(根目录, "admin"), instanceId: "cd-dispose", worktree: join(根目录, "wt") });
  await 停(60);
  const 检 = (会话) => 根.tools.checkGuards({ name: "ask_user_question", agent: { session: { header: { id: 会话 } } } });
  检("s-处置");
  结果.拦截 = !!检("s-处置");
  纤维.dispose();
  await 停(300);
  结果.卸载后拦截 = 检("s-处置") === undefined;
  结果.滴答 = await 计时(100);
}

process.stdout.write(JSON.stringify(结果));

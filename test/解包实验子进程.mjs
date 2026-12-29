// 用「0.7 实际解包后的插件 lib」跑 P0-1 回归：6 个恢复工作区场景 + 135 历史任务场景。
// 用法：node 解包实验子进程.mjs <解包 lib 目录> [history]
import { register, syncBuiltinESMExports } from "node:module";
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 解包lib = process.argv[2];
const 模式 = process.argv[3] || "scenarios";
const 睡 = (ms) => new Promise((r) => setTimeout(r, ms));
const 规范 = (p) => String(p ?? "").replace(/\\/g, "/");

const 加载器 = join(mkdtempSync(join(tmpdir(), "wb-unpack-loader-")), "loader.mjs");
writeFileSync(加载器, [
  'export async function resolve(specifier, context, nextResolve) {',
  '  if (specifier === "@deepseek-ai/dsh-llm") return { url: ' + JSON.stringify(pathToFileURL(join(此处, "stubs", "dsh-llm.mjs")).href) + ', shortCircuit: true };',
  '  const parent = String(context?.parentURL ?? "");',
  '  if (parent.endsWith("/test/helpers.mjs") || parent.endsWith("test/helpers.mjs")) {',
  '    if (specifier === "./legacy-index.mjs") return { url: ' + JSON.stringify(pathToFileURL(join(解包lib, "index.js")).href) + ', shortCircuit: true };',
  '    if (specifier === "../lib/coordinator.js") return { url: ' + JSON.stringify(pathToFileURL(join(解包lib, "coordinator.js")).href) + ', shortCircuit: true };',
  '  }',
  '  return nextResolve(specifier, context);',
  '}',
].join("\n"));
register(pathToFileURL(加载器).href);

const 助手 = await import(pathToFileURL(join(此处, "helpers.mjs")).href);
const 库A = 助手.建仓库(); const 库B = 助手.建仓库(); const 库C = 助手.建仓库();
const 普通X = mkdtempSync(join(tmpdir(), "wb-unpack-plainX-"));
const 普通Y = mkdtempSync(join(tmpdir(), "wb-unpack-plainY-"));

function 设家(p) {
  process.env.HOME = p; process.env.USERPROFILE = p;
  process.env.HOMEDRIVE = p.slice(0, 2); process.env.HOMEPATH = p.slice(2);
  if (homedir().toLowerCase() !== p.toLowerCase()) throw new Error("homedir 未生效：" + p);
}

if (模式 === "history") {
  // ── 135 个历史任务场景：观察窗口 + 同步读取计数 ──
  const 工作区X = mkdtempSync(join(tmpdir(), "wb-unpack-oldworktree-"));
  const 工作区Y = mkdtempSync(join(tmpdir(), "wb-unpack-newworktree-"));
  设家(工作区X);
  const 根 = mkdtempSync(join(tmpdir(), "wb-unpack-hist-"));
  const 公共 = { 队列: join(根, "q"), 协调目录: join(根, "coord"), 管理目录: join(根, "admin"), sessionId: "s-hist" };
  const 甲 = 助手.建环境({ ...公共, cwd: 工作区X, gitMode: "off", instanceId: "甲-hist" });
  助手.写请求(甲.队列, "zzz", "做点事");
  await 助手.扫(甲);
  const 已投 = (助手.读状态(甲.队列, "zzz") || {}).阶段 || null;
  甲.控制.模拟死亡();
  甲.控制.停机();
  await 甲.控制.等待统计关闭(2500);
  // 135 个排序靠前的合法历史任务（状态 + 恢复 + 基线，共 405 份）
  for (let i = 0; i < 135; i++) {
    const 编号 = "h" + String(i).padStart(3, "0");
    助手.写文件(甲.队列, 编号 + "-状态.json", { 编号, 状态: "已完成", 阶段: "已结束", 工作区可接单: true, 工作区: 工作区X, 队列: 甲.队列, 队列位置: null, 前面还有: null, 更新时间: new Date().toISOString() });
    助手.写文件(甲.队列, 编号 + "-恢复.json", { 编号, 工作区: 工作区X, 队列: 甲.队列 });
    助手.写文件(甲.队列, 编号 + "-基线.json", { 编号, 工作区: 工作区X, 队列: 甲.队列 });
  }
  // 乙：显式 worktree=工作区Y（另一个正常临时目录）
  const 乙 = 助手.建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录, sessionId: "s-hist", worktree: 工作区Y, gitMode: "off", instanceId: "乙-hist" });
  // 观察窗口：首轮业务扫描之前等待（统计若提前初始化会在此暴露）
  await 睡(450);
  const 窗口X = existsSync(join(工作区X, ".dsh-waybill-stats"));
  const 窗口Y = existsSync(join(工作区Y, ".dsh-waybill-stats"));
  // 统计乙本轮扫描对队列文件的同步读取次数
  const 计数 = { 读: 0 };
  const 原读 = fs.readFileSync;
  fs.readFileSync = function (p, ...余) { if (String(p).startsWith(甲.队列)) 计数.读 += 1; return 原读.call(fs, p, ...余); };
  syncBuiltinESMExports();
  try {
    await 助手.扫(乙);
  } finally {
    fs.readFileSync = 原读;
    syncBuiltinESMExports();
  }
  const 当 = 乙.控制.取当前();
  const 状 = 助手.读状态(甲.队列, "zzz") || {};
  const 果 = {
    已投,
    窗口X, 窗口Y,
    后X: existsSync(join(工作区X, ".dsh-waybill-stats")),
    后Y: existsSync(join(工作区Y, ".dsh-waybill-stats")),
    工作区: 当 ? 规范(当.工作区) : null,
    期望X: 规范(工作区X),
    阶段: 状.阶段 ?? null,
    需人工: 状.需要人工核查 ?? null,
    锁数: 助手.任务锁数(乙),
    读取次数: 计数.读,
  };
  乙.控制.停机();
  await 乙.控制.等待统计关闭(2000);
  process.stdout.write(JSON.stringify(果));
} else if (模式 === "multi") {
  // ── P0-2：同一队列多个待恢复任务时的统计确认时机 ──
  const X = mkdtempSync(join(tmpdir(), "wb-unpack-mX-"));
  const Y = mkdtempSync(join(tmpdir(), "wb-unpack-mY-"));
  const W = mkdtempSync(join(tmpdir(), "wb-unpack-mW-"));
  const U = mkdtempSync(join(tmpdir(), "wb-unpack-mU-"));
  const T = mkdtempSync(join(tmpdir(), "wb-unpack-mT-"));
  const 造待恢复 = (队列, 编号, 工作区) => {
    助手.写文件(队列, 编号 + "-状态.json", { 编号, 状态: "执行中", 阶段: "等待核查", 工作区可接单: false, 工作区, 更新时间: new Date().toISOString() });
    助手.写文件(队列, 编号 + "-恢复.json", { 编号, 工作区, 队列 });
    助手.写文件(队列, 编号 + "-基线.json", { 编号, 工作区, 队列 });
  };
  const 两任务 = async (名, 显式) => {
    设家(X);
    const 根 = mkdtempSync(join(tmpdir(), "wb-unpack-multi-" + 名 + "-"));
    const 公共 = { 队列: join(根, "q"), 协调目录: join(根, "coord"), 管理目录: join(根, "admin"), sessionId: "s-" + 名 };
    const 甲 = 助手.建环境({ ...公共, cwd: X, gitMode: "off", instanceId: "甲-" + 名 });
    助手.写请求(甲.队列, "zzz", "做点事");
    await 助手.扫(甲);
    const 已投 = (助手.读状态(甲.队列, "zzz") || {}).阶段 || null;
    甲.控制.模拟死亡(); 甲.控制.停机();
    await 甲.控制.等待统计关闭(2500);
    造待恢复(甲.队列, "aaa", Y);
    const 乙 = 助手.建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录, sessionId: "s-" + 名, gitMode: "off", ...(显式 ? { worktree: Y } : {}), instanceId: "乙-" + 名 });
    await 助手.扫(乙);
    const 当 = 乙.控制.取当前();
    const zzz状 = 助手.读状态(甲.队列, "zzz") || {};
    await 睡(500);                                  // 等待异步统计处理（若有）完成
    const 果 = {
      名, 已投,
      当前编号: 当 ? 当.编号 : null,
      zzz阶段: zzz状.阶段 ?? null,
      X有统计: existsSync(join(X, ".dsh-waybill-stats")),
      Y有统计: existsSync(join(Y, ".dsh-waybill-stats")),
      锁数: 助手.任务锁数(乙),
    };
    乙.控制.停机();
    await 乙.控制.等待统计关闭(2000);
    return 果;
  };
  const 结果们 = [];
  结果们.push(await 两任务("两任务显式", true));
  结果们.push(await 两任务("两任务无配置", false));
  // 安全场景：所有工作区都与 HOME 隔离 → 统计仍能正常工作
  {
    设家(W);
    const 根 = mkdtempSync(join(tmpdir(), "wb-unpack-safe-"));
    const 公共 = { 队列: join(根, "q"), 协调目录: join(根, "coord"), 管理目录: join(根, "admin"), sessionId: "s-safe" };
    const 甲 = 助手.建环境({ ...公共, cwd: U, gitMode: "off", instanceId: "甲-safe" });
    助手.写请求(甲.队列, "zzz", "做点事");
    await 助手.扫(甲);
    甲.控制.模拟死亡(); 甲.控制.停机();
    await 甲.控制.等待统计关闭(2500);
    const 乙 = 助手.建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录, sessionId: "s-safe", gitMode: "off", worktree: T, instanceId: "乙-safe" });
    await 助手.扫(乙);
    const 检 = (会话) => 乙.工具服务.检查调用({ name: "ask_user_question", agent: { session: { header: { id: 会话 } } } });
    检("s-safe");
    const 止 = Date.now() + 3000;
    while (Date.now() < 止 && !existsSync(join(W, ".dsh-waybill-stats"))) await 睡(20);
    await 睡(200);
    let 行数 = 0;
    const 根统计 = join(W, ".dsh-waybill-stats");
    if (existsSync(根统计)) {
      const 走 = (d) => { for (const x of readdirSync(d, { withFileTypes: true })) { const c = join(d, x.name); if (x.isDirectory()) 走(c); else if (x.name.endsWith(".jsonl")) 行数 += readFileSync(c, "utf8").split("\n").filter(Boolean).length; } };
      走(根统计);
    }
    const 当 = 乙.控制.取当前();
    结果们.push({ 名: "安全可统计", 当前编号: 当 ? 当.编号 : null, W有统计: existsSync(根统计), 行数 });
    乙.控制.停机();
    await 乙.控制.等待统计关闭(2000);
  }
  process.stdout.write(JSON.stringify({ 场景们: 结果们 }));
} else {
  async function 场景(名, 选项) {
    设家(选项.家甲);
    const 根 = mkdtempSync(join(tmpdir(), "wb-unpack-run-" + 名 + "-"));
    const 公共 = { 队列: join(根, "q"), 协调目录: join(根, "coord"), 管理目录: join(根, "admin"), sessionId: "s-" + 名 };
    const 甲 = 助手.建环境({
      ...公共, instanceId: "甲-" + 名,
      ...(选项.工作区C ? { worktree: 库C.目录, cwd: 库C.目录 } : { cwd: 库A.目录 }),
    });
    助手.写请求(甲.队列, "T1", "做点事");
    await 助手.扫(甲);
    const 已投 = (助手.读状态(甲.队列, "T1") || {}).阶段 || null;
    甲.控制.模拟死亡();
    甲.控制.停机();
    await 甲.控制.等待统计关闭(2500);
    const 恢复路 = join(甲.队列, "T1-恢复.json");
    const 基线路 = join(甲.队列, "T1-基线.json");
    const 状态路 = join(甲.队列, "T1-状态.json");
    const 改 = (路, 补) => { const j = JSON.parse(readFileSync(路, "utf8")); Object.assign(j, 补); writeFileSync(路, JSON.stringify(j)); };
    if (选项.删恢复) { try { unlinkSync(恢复路); } catch { /* ignore */ } }
    if (选项.删基线) { try { unlinkSync(基线路); } catch { /* ignore */ } }
    if (选项.恢复工作区) { try { 改(恢复路, { 工作区: 选项.恢复工作区 }); } catch { /* ignore */ } }
    if (选项.状态工作区) { try { 改(状态路, { 工作区: 选项.状态工作区 }); } catch { /* ignore */ } }
    设家(选项.家乙);
    const 乙 = 助手.建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录, sessionId: "s-" + 名, instanceId: "乙-" + 名 });
    await 助手.扫(乙);
    const 当 = 乙.控制.取当前();
    const 状 = 助手.读状态(甲.队列, "T1") || {};
    const 果 = {
      名, 已投,
      工作区: 当 ? 规范(当.工作区) : null,
      阶段: 状.阶段 ?? null,
      需人工: 状.需要人工核查 ?? null,
      锁数: 助手.任务锁数(乙),
      A有统计: existsSync(join(库A.目录, ".dsh-waybill-stats")),
      B有统计: existsSync(join(库B.目录, ".dsh-waybill-stats")),
      C有统计: existsSync(join(库C.目录, ".dsh-waybill-stats")),
      X有统计: existsSync(join(普通X, ".dsh-waybill-stats")),
      Y有统计: existsSync(join(普通Y, ".dsh-waybill-stats")),
    };
    乙.控制.停机();
    await 乙.控制.等待统计关闭(2000);
    return 果;
  }
  const 结果们 = [];
  结果们.push(await 场景("相同", { 家甲: 库A.目录, 家乙: 库A.目录 }));
  结果们.push(await 场景("冲突基线家", { 家甲: 库A.目录, 家乙: 库A.目录, 恢复工作区: 库B.目录 }));
  结果们.push(await 场景("冲突恢复家", { 家甲: 库B.目录, 家乙: 库B.目录, 恢复工作区: 库B.目录 }));
  结果们.push(await 场景("配置冲突", { 家甲: 库B.目录, 家乙: 库B.目录, 工作区C: true, 恢复工作区: 库B.目录 }));
  结果们.push(await 场景("仅状态", { 家甲: 库A.目录, 家乙: 普通X, 删恢复: true, 删基线: true, 状态工作区: 普通X }));
  结果们.push(await 场景("可靠与状态冲突", { 家甲: 库A.目录, 家乙: 普通X, 状态工作区: 普通X }));
  const git净 = (p) => execFileSync("git", ["-C", p, "status", "--porcelain"], { encoding: "utf8" }).trim();
  process.stdout.write(JSON.stringify({
    场景们: 结果们,
    库A: 规范(库A.目录), 库B: 规范(库B.目录), 库C: 规范(库C.目录),
    gitA: git净(库A.目录), gitB: git净(库B.目录), gitC: git净(库C.目录),
  }));
}

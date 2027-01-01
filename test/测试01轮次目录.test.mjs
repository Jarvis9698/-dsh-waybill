// 测试01.3 独立点名验证：自建独立临时根 + 无害短命替身，不启动浏览器/不导入原面板测试。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { 创建作业防护启动器 } from "./浏览器作业防护.mjs";
import { 创建测试轮次 } from "./测试轮次目录.mjs";
import { 创建浏览器生命周期 } from "./浏览器生命周期.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const Python = process.env.DSH_TEST_PYTHON || "python";
const 无害替身 = join(此处, "作业无害替身.py");
const 干扰替身 = join(此处, "作业目录干扰替身.py");
const 父进程替身 = join(此处, "作业轮次父进程替身.mjs");
const 睡 = ms => new Promise(r => setTimeout(r, ms));

const 持有 = new Map();
function 新建根() {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-round-test-")));
  持有.set(根, lstatSync(根, { bigint: true }));
  return 根;
}
function 清理根(根) {
  const 原 = 持有.get(根);
  const 现 = lstatSync(根, { bigint: true });
  assert.ok(原 && 现.isDirectory() && 现.ino && 原.ino === 现.ino && 原.dev === 现.dev &&
    realpathSync.native(根) === 根 && dirname(根) === realpathSync.native(tmpdir()));
  持有.delete(根);
  rmSync(根, { recursive: true, maxRetries: 5, retryDelay: 100 });
}
function 存在(p) {
  try { lstatSync(p); return true; } catch (e) { if (e.code === "ENOENT") return false; throw e; }
}
function 解析行(行) { try { return JSON.parse(行); } catch { return null; } }
function 监看进程(子进程) {
  const 行们 = [], 等待者 = [], 缓冲 = { out: "", err: "" };
  const 喂 = (键, 块) => {
    缓冲[键] += String(块);
    for (;;) {
      const i = 缓冲[键].indexOf("\n");
      if (i < 0) break;
      const 行 = 缓冲[键].slice(0, i).replace(/\r$/, "");
      缓冲[键] = 缓冲[键].slice(i + 1);
      行们.push(行);
      for (const w of 等待者.slice()) if (w.符合(行)) {
        等待者.splice(等待者.indexOf(w), 1); clearTimeout(w.定时); w.解决(行);
      }
    }
  };
  子进程.stdout?.on("data", d => 喂("out", d));
  子进程.stderr?.on("data", d => 喂("err", d));
  return {
    行们,
    等(符合, 超时 = 4000, 说明 = "输出") {
      const 已有 = 行们.find(符合);
      if (已有 !== undefined) return Promise.resolve(已有);
      return new Promise((解决, 拒绝) => {
        const w = { 符合, 解决 };
        w.定时 = setTimeout(() => {
          const i = 等待者.indexOf(w); if (i >= 0) 等待者.splice(i, 1);
          拒绝(new Error("等待超时：" + 说明 + "；" + 行们.slice(-6).join(" | ")));
        }, 超时);
        等待者.push(w);
      });
    },
  };
}
function 等关闭(子进程) { return new Promise(r => 子进程.once("close", (码, 信号) => r({ 码, 信号 }))); }
function 存活(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } }
async function 等死(pids, 超时 = 3500) {
  const 唯一 = [...new Set(pids.filter(Number.isInteger))];
  const 截止 = Date.now() + 超时;
  while (Date.now() < 截止) {
    if (唯一.every(pid => !存活(pid))) return;
    await 睡(30);
  }
  throw new Error("替身进程未退出：" + 唯一.filter(存活).join(","));
}
async function 等不存在(路径, 超时 = 4000) {
  const 截止 = Date.now() + 超时;
  while (Date.now() < 截止) {
    if (!存在(路径)) return;
    await 睡(25);
  }
  throw new Error("路径仍存在：" + 路径);
}
function 启动干扰(模式, ...参数) {
  const 子 = spawn(Python, ["-I", "-B", 干扰替身, 模式, ...参数], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const 监看 = 监看进程(子);
  const 关闭 = 等关闭(子);
  return { 子, 监看, 关闭 };
}

test("01.3 正常轮次：profile/默认截图由监督器创建，夹具延后创建，Job 归零后统一回收", async () => {
  const 根 = 新建根();
  try {
    const 轮次 = 创建测试轮次({ 根目录: 根, 夹具子目录: ["queue-jia", "wt-jia"] });
    const 启动器 = 创建作业防护启动器({ 轮次 });
    const 子 = 启动器.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "0.25", "--run", "round-normal"]);
    const 句柄 = 启动器.进程树.接管(子);
    const 监看 = 监看进程(子);
    const 关闭 = 等关闭(子);
    const 目标 = 解析行(await 监看.等(行 => 解析行(行)?.event === "target", 3000, "目标启动"));
    assert.ok(存在(轮次.active目录) && 存在(轮次.round目录));
    assert.ok(存在(轮次.配置目录) && 存在(轮次.默认截图目录));
    assert.equal(存在(轮次.夹具目录), false, "夹具 mkdir 必须延后到启动成功后");
    await 启动器.准备夹具(子);
    assert.ok(存在(轮次.夹具目录));
    assert.ok(存在(join(轮次.夹具目录, "queue-jia")) && 存在(join(轮次.夹具目录, "wt-jia")));
    writeFileSync(join(轮次.默认截图目录, "shot-default.txt"), "screenshot", "utf8");
    await 关闭;
    const 凭证 = await 启动器.进程树.释放(句柄);
    assert.equal(凭证.roundId, 轮次.roundId);
    assert.equal(凭证.roundRemoved, true);
    assert.equal(凭证.activeRemoved, true);
    for (const 路径 of [轮次.配置目录, 轮次.默认截图目录, 轮次.夹具目录, 轮次.round目录, 轮次.active目录]) {
      assert.equal(存在(路径), false, "轮次路径应被监督器回收：" + 路径);
    }
    assert.doesNotThrow(() => 轮次.确认已回收());
    await 等死([目标.pid, 目标.ppid, 子.pid]);
    assert.ok(存在(根), "独立测试根由测试夹具自行清理");
  } finally {
    清理根(根);
  }
});

test("01.3 显式截图：新目录不覆盖并保留；重复目录拒绝启动且不触碰", async () => {
  const 根 = 新建根();
  try {
    const 显式 = join(根, "explicit-shots-" + randomBytes(4).toString("hex"));
    const 轮次 = 创建测试轮次({ 根目录: 根, 夹具子目录: ["queue-jia"], 显式截图目录: 显式 });
    assert.equal(存在(显式), false, "Node 不得预先创建显式截图目录");
    const 启动器 = 创建作业防护启动器({ 轮次 });
    const 子 = 启动器.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "0.2", "--run", "explicit"]);
    const 句柄 = 启动器.进程树.接管(子);
    const 监看 = 监看进程(子);
    const 关闭 = 等关闭(子);
    await 监看.等(行 => 解析行(行)?.event === "target", 3000, "目标启动");
    await 启动器.准备夹具(子);
    assert.ok(存在(显式));
    writeFileSync(join(显式, "kept.png"), "keep", "utf8");
    await 关闭;
    const 凭证 = await 启动器.进程树.释放(句柄);
    assert.equal(凭证.explicitScreenshotKept, true);
    assert.ok(存在(显式) && existsSync(join(显式, "kept.png")), "显式截图目录应保留");
    assert.equal(存在(轮次.round目录), false);
    assert.equal(存在(轮次.active目录), false);

    const 轮次2 = 创建测试轮次({ 根目录: 根, 显式截图目录: 显式 });
    const 启动器2 = 创建作业防护启动器({ 轮次: 轮次2 });
    const 子2 = 启动器2.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "0.1", "--run", "dup-explicit"]);
    const 句柄2 = 启动器2.进程树.接管(子2);
    const 监看2 = 监看进程(子2);
    await 等关闭(子2);
    await assert.rejects(() => 启动器2.进程树.释放(句柄2), /显式截图目录已存在|作业防护不可用/);
    assert.equal(监看2.行们.some(行 => 行.includes("dup-explicit")), false, "重复显式目录不得启动目标");
    assert.ok(existsSync(join(显式, "kept.png")), "已有显式截图不得被覆盖");
  } finally {
    清理根(根);
  }
});

test("01.3 active 独占：已有 active 拒绝启动且不触碰", async () => {
  const 根 = 新建根();
  try {
    const 轮次1 = 创建测试轮次({ 根目录: 根 });
    const 启动器1 = 创建作业防护启动器({ 轮次: 轮次1 });
    const 子1 = 启动器1.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "5", "--run", "active-hold"]);
    const 句柄1 = 启动器1.进程树.接管(子1);
    const 监看1 = 监看进程(子1);
    const 关闭1 = 等关闭(子1);
    await 监看1.等(行 => 解析行(行)?.event === "target", 3000, "首轮目标启动");
    assert.ok(存在(轮次1.active目录));
    const 标记1 = join(轮次1.round目录, ".waybill-round-owner.json");
    assert.ok(存在(标记1));
    const 标记前 = readFileSync(标记1, "utf8");

    const 轮次2 = 创建测试轮次({ 根目录: 根 });
    const 启动器2 = 创建作业防护启动器({ 轮次: 轮次2 });
    const 子2 = 启动器2.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "0.1", "--marker", "MUST_NOT_START_ACTIVE"]);
    const 句柄2 = 启动器2.进程树.接管(子2);
    const 监看2 = 监看进程(子2);
    await 等关闭(子2);
    await assert.rejects(() => 启动器2.进程树.释放(句柄2), /轮次保护失败.*active|active 目录已存在|作业防护不可用/);
    assert.equal(监看2.行们.some(行 => 行.includes("MUST_NOT_START_ACTIVE")), false);
    assert.ok(存在(轮次1.active目录) && 存在(轮次1.round目录));
    assert.equal(readFileSync(标记1, "utf8"), 标记前, "已有 active/轮次内容不得被触碰");

    启动器1.请求收尾(子1);
    await 关闭1;
    const 凭证1 = await 启动器1.进程树.释放(句柄1);
    assert.equal(凭证1.roundRemoved, true);
    assert.equal(存在(轮次1.active目录), false);
  } finally {
    清理根(根);
  }
});

test("01.3 短暂占用有限重试后成功回收", async () => {
  const 根 = 新建根();
  let 占用 = null;
  try {
    const 轮次 = 创建测试轮次({ 根目录: 根 });
    const 启动器 = 创建作业防护启动器({ 轮次 });
    const 子 = 启动器.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "0.45", "--run", "transient"]);
    const 句柄 = 启动器.进程树.接管(子);
    const 监看 = 监看进程(子);
    const 关闭 = 等关闭(子);
    await 监看.等(行 => 解析行(行)?.event === "target", 3000, "目标启动");
    const 占用文件 = join(轮次.配置目录, "held.bin");
    占用 = 启动干扰("occupy", 占用文件, "600");
    await 占用.监看.等(行 => 行.startsWith("OCCUPY_READY"), 3000, "占位准备");
    await 关闭;
    const 凭证 = await 启动器.进程树.释放(句柄);
    assert.equal(凭证.roundRemoved, true);
    assert.equal(存在(轮次.round目录), false);
    assert.equal(存在(轮次.active目录), false);
    assert.equal(存在(占用文件), false);
    await 占用.关闭;
  } finally {
    if (占用 && 占用.子.exitCode === null) {
      try { 占用.子.kill(); } catch {}
      await Promise.race([占用.关闭, 睡(1000)]);
    }
    清理根(根);
  }
});

test("01.3 持续占用：有限重试失败、明确报错、保留现场且不切候选", async () => {
  const 根 = 新建根();
  let 占用 = null;
  try {
    const 轮次 = 创建测试轮次({ 根目录: 根 });
    const 启动器 = 创建作业防护启动器({ 轮次, 释放超时Ms: 3000 });
    const 子 = 启动器.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "0.45", "--run", "persistent"]);
    const 句柄 = 启动器.进程树.接管(子);
    const 监看 = 监看进程(子);
    const 关闭 = 等关闭(子);
    await 监看.等(行 => 解析行(行)?.event === "target", 3000, "目标启动");
    const 占用文件 = join(轮次.配置目录, "locked.bin");
    占用 = 启动干扰("occupy", 占用文件, "5000");
    await 占用.监看.等(行 => 行.startsWith("OCCUPY_READY"), 3000, "占位准备");
    await 关闭;
    await assert.rejects(() => 启动器.进程树.释放(句柄), /轮次清理失败|无有效收尾凭证/);
    assert.ok(存在(轮次.active目录) && 存在(轮次.round目录), "清理失败必须保留现场");
    assert.ok(存在(占用文件), "无法删除的占用文件应保留");
    try { 占用.子.kill(); } catch {}
    await Promise.race([占用.关闭, 睡(1000)]);
    占用 = null;
  } finally {
    if (占用 && 占用.子.exitCode === null) {
      try { 占用.子.kill(); } catch {}
      await Promise.race([占用.关闭, 睡(1000)]);
    }
    清理根(根);
  }
});

test("01.3 持续占用导致清理失败时生命周期报错且不切下一候选", async () => {
  const 根 = 新建根();
  let 占用 = null;
  try {
    const 轮次 = 创建测试轮次({ 根目录: 根 });
    const 启动器 = 创建作业防护启动器({ 轮次, 释放超时Ms: 3000 });
    let 启动次数 = 0;
    const 删除 = [];
    const 生命周期 = 创建浏览器生命周期({
      spawn: (路径, 参数) => { 启动次数 += 1; return 启动器.spawn(路径, 参数); },
      进程树: 启动器.进程树,
      请求收尾: 启动器.请求收尾,
      兜底终止: 启动器.兜底终止,
      建目录: () => 轮次.配置目录,
      删目录: 目录 => 删除.push(目录),
      参数: () => ["-I", "-B", 无害替身, "--sleep", "5", "--run", "life-cycle-occupy"],
      WebSocket: class {},
      启动超时Ms: 900,
      退出超时Ms: 3500,
      强制退出超时Ms: 500,
    });
    const 启动中 = 生命周期.启动([Python, Python]);
    const 截止 = Date.now() + 3000;
    while (!存在(轮次.配置目录) && Date.now() < 截止) await 睡(20);
    assert.ok(存在(轮次.配置目录), "监督器应先创建受管轮次");
    const 占用文件 = join(轮次.配置目录, "life-locked.bin");
    占用 = 启动干扰("occupy", 占用文件, "5000");
    await 占用.监看.等(行 => 行.startsWith("OCCUPY_READY"), 3000, "占位准备");
    await assert.rejects(() => 启动中, 错误 => {
      assert.match(错误.message, /清理失败/);
      assert.match(错误.message, /轮次清理失败|进程树保护未确认释放|释放进程树保护失败/);
      return true;
    });
    assert.equal(启动次数, 1, "清理失败不得切换下一候选");
    assert.deepEqual(删除, [], "清理失败不得调用目录删除");
    assert.ok(存在(轮次.active目录) && 存在(轮次.round目录) && 存在(占用文件));
    try { 占用.子.kill(); } catch {}
    await Promise.race([占用.关闭, 睡(1000)]);
    占用 = null;
  } finally {
    if (占用 && 占用.子.exitCode === null) {
      try { 占用.子.kill(); } catch {}
      await Promise.race([占用.关闭, 睡(1000)]);
    }
    清理根(根);
  }
});

test("01.3 目录替换与链接/重解析点拒绝删除且不穿越", async () => {
  // 目录物理身份被替换
  const 根1 = 新建根();
  try {
    const 轮次 = 创建测试轮次({ 根目录: 根1 });
    const 启动器 = 创建作业防护启动器({ 轮次 });
    const 子 = 启动器.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "5", "--run", "replace"]);
    const 句柄 = 启动器.进程树.接管(子);
    const 监看 = 监看进程(子);
    const 关闭 = 等关闭(子);
    await 监看.等(行 => 解析行(行)?.event === "target", 3000, "目标启动");
    renameSync(轮次.配置目录, join(根1, "original-profile"));
    mkdirSync(轮次.配置目录);
    启动器.请求收尾(子);
    await 关闭;
    await assert.rejects(() => 启动器.进程树.释放(句柄), /轮次清理失败|物理身份|无有效收尾凭证/);
    assert.ok(存在(轮次.round目录) && 存在(轮次.active目录), "身份变化时保留现场");
  } finally {
    清理根(根1);
  }

  // 夹具内出现 junction：拒绝删除且不穿越到目标目录
  const 根2 = 新建根();
  try {
    const 轮次 = 创建测试轮次({ 根目录: 根2, 夹具子目录: ["queue-jia"] });
    const 启动器 = 创建作业防护启动器({ 轮次 });
    const 子 = 启动器.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "5", "--run", "link"]);
    const 句柄 = 启动器.进程树.接管(子);
    const 监看 = 监看进程(子);
    const 关闭 = 等关闭(子);
    await 监看.等(行 => 解析行(行)?.event === "target", 3000, "目标启动");
    await 启动器.准备夹具(子);
    const 外部目标 = join(根2, "outside-target");
    const 链接 = join(轮次.夹具目录, "evil-link");
    mkdirSync(外部目标);
    symlinkSync(外部目标, 链接, "junction");
    const 哨兵 = join(外部目标, "sentinel.txt");
    writeFileSync(哨兵, "must-stay", "utf8");
    启动器.请求收尾(子);
    await 关闭;
    await assert.rejects(() => 启动器.进程树.释放(句柄), /轮次清理失败|链接|重解析|无有效收尾凭证/);
    assert.ok(existsSync(哨兵), "不得穿越链接删除外部目标内容");
    assert.ok(存在(轮次.round目录) && 存在(轮次.active目录));
  } finally {
    清理根(根2);
  }
});

test("01.3 Node 父进程强制退出后监督器清理轮次，子孙不残留", async () => {
  const 根 = 新建根();
  let 父 = null;
  try {
    const 运行 = "round-parent-" + randomBytes(4).toString("hex");
    父 = spawn(process.execPath, [父进程替身, 根, 运行], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const 监看 = 监看进程(父);
    const 关闭 = 等关闭(父);
    const 监督器pid = Number((await 监看.等(行 => 行.startsWith("SUPERVISOR "), 3000, "监督器")).split(" ")[1]);
    const 轮次路径 = (await 监看.等(行 => 行.startsWith("ROUND "), 3000, "轮次路径")).slice("ROUND ".length);
    await 监看.等(行 => 行.includes("FIXTURES_READY"), 3000, "夹具就绪");
    const 目标 = 解析行(await 监看.等(行 => 解析行(行)?.event === "target", 4000, "目标启动"));
    const 孙 = 解析行(await 监看.等(行 => 解析行(行)?.event === "grandchild", 4000, "孙进程启动"));
    assert.equal(目标.run, 运行);
    assert.ok(存在(轮次路径) && existsSync(join(轮次路径, "fixture", "queue-jia")));
    assert.ok(存活(父.pid) && 存活(监督器pid) && 存活(目标.pid) && 存活(孙.pid));
    父.kill();
    await 关闭;
    await 等死([父.pid, 监督器pid, 目标.ppid, 目标.pid, 孙.pid], 3500);
    await 等不存在(轮次路径);
    await 等不存在(join(根, "active"));
  } finally {
    if (父 && 父.exitCode === null && 父.signalCode === null) {
      try { 父.kill(); } catch {}
      await Promise.race([等关闭(父), 睡(1000)]);
    }
    清理根(根);
  }
});

test("01.3 监督器崩溃：保留 active/轮次现场并阻止后续启动", async () => {
  const 根 = 新建根();
  try {
    const 轮次 = 创建测试轮次({ 根目录: 根 });
    const 启动器 = 创建作业防护启动器({ 轮次 });
    const 子 = 启动器.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "5", "--run", "sup-crash"]);
    const 句柄 = 启动器.进程树.接管(子);
    const 监看 = 监看进程(子);
    const 关闭 = 等关闭(子);
    await 监看.等(行 => 解析行(行)?.event === "target", 3000, "目标启动");
    子.kill();
    await 关闭;
    await assert.rejects(() => 启动器.进程树.释放(句柄), /无有效收尾凭证|作业监督器已退出/);
    assert.ok(存在(轮次.active目录) && 存在(轮次.round目录) && 存在(轮次.配置目录));

    const 轮次2 = 创建测试轮次({ 根目录: 根 });
    const 启动器2 = 创建作业防护启动器({ 轮次: 轮次2 });
    const 子2 = 启动器2.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "0.1", "--marker", "MUST_NOT_START_CRASH"]);
    const 句柄2 = 启动器2.进程树.接管(子2);
    const 监看2 = 监看进程(子2);
    await 等关闭(子2);
    await assert.rejects(() => 启动器2.进程树.释放(句柄2), /active 目录已存在|轮次保护失败/);
    assert.equal(监看2.行们.some(行 => 行.includes("MUST_NOT_START_CRASH")), false);
    assert.ok(存在(轮次.round目录) && 存在(轮次.active目录));
  } finally {
    清理根(根);
  }
});

test("01.3 夹具请求发送失败及超时能走受控收尾", async () => {
  for (const 模式 of ["write", "timeout"]) {
    const 根 = 新建根();
    const 轮次 = 创建测试轮次({ 根目录: 根 });
    const 启动器 = 创建作业防护启动器({ 轮次, 夹具超时Ms: 80 });
    const 子 = 启动器.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "2"]);
    const 句柄 = 启动器.进程树.接管(子);
    const 关闭 = 等关闭(子);
    const 原写入 = 子.stdin.write;
    try {
      子.stdin.write = () => { if (模式 === "write") throw Error("模拟写入异常"); return true; };
      await assert.rejects(启动器.准备夹具(子), 模式 === "write" ? /模拟写入异常/ : /凭证超时/);
    } finally {
      子.stdin.write = 原写入;
      启动器.请求收尾(子);
      await 关闭;
      await 启动器.进程树.释放(句柄);
      轮次.确认已回收();
      清理根(根);
    }
  }
});

test("01.3 无法确认作业归零时保留本轮并阻止下次启动", async () => {
  const 根 = 新建根();
  try {
    const 轮次 = 创建测试轮次({ 根目录: 根 });
    const 启动器 = 创建作业防护启动器({ 轮次, 额外环境: { WBJOB_TEST_FAIL: "unknown-active" } });
    const 子 = 启动器.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "0.2"]);
    const 句柄 = 启动器.进程树.接管(子);
    await 等关闭(子);
    await assert.rejects(启动器.进程树.释放(句柄), /未确认作业归零/);
    assert.ok(存在(轮次.配置目录) && 存在(轮次.active目录));
  } finally {
    清理根(根);
  }
});

test("01.4 独立副本共享同一轮次锁，竞争失败不启动目标、不打断持有者", async () => {
  const 根 = 新建根();
  const 副本 = join(根, "copy");
  const 轮次 = 创建测试轮次({ 根目录: 根 });
  const 首 = 创建作业防护启动器({ 轮次 });
  const 子 = 首.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "5", "--run", "holder"]);
  const 持有者 = 首.进程树.接管(子);
  const 关闭 = 等关闭(子);
  try {
    await 监看进程(子).等(s => 解析行(s)?.run === "holder");
    mkdirSync(副本);
    for (const 文件 of ["浏览器作业防护.mjs", "浏览器Job监督.py", "浏览器Job助手.py", "测试轮次目录.mjs"]) {
      copyFileSync(join(此处, 文件), join(副本, 文件));
    }
    const 另 = await import(pathToFileURL(join(副本, "浏览器作业防护.mjs")));
    const 目录 = await import(pathToFileURL(join(副本, "测试轮次目录.mjs")));
    const 后 = 另.创建作业防护启动器({ 轮次: 目录.创建测试轮次({ 根目录: 根 }) });
    const 候 = 后.spawn(Python, ["-I", "-B", 无害替身, "--marker", "blocked"]);
    const 竞争者 = 后.进程树.接管(候);
    const 监听 = 监看进程(候);
    await 等关闭(候);
    await assert.rejects(后.进程树.释放(竞争者), /active 目录已存在/);
    assert.ok(!监听.行们.some(s => 解析行(s)?.event === "marker"));
    assert.equal(子.exitCode, null);
    assert.ok(存在(轮次.配置目录));
  } finally {
    首.请求收尾(子);
    await 关闭;
    await 首.进程树.释放(持有者);
    清理根(根);
  }
});

test("01.4 预检拒绝内存、空间不足或信息不可用，不依赖测试进程的临时目录", () => {
  assert.throws(() => 创建浏览器生命周期(), /受保护/);
  const r = spawnSync(Python, ["-I", "-B", "-X", "utf8", "-", join(此处, "浏览器Job监督.py")], {
    input: `import runpy,sys,os,types
m = runpy.run_path(sys.argv[1])
check=m["核对资源"]
class 模拟:
    def GlobalMemoryStatusEx(self, p):
        p._obj[2]=memory
        return ok
check.__globals__["KERNEL32"]=模拟()
check.__globals__["shutil"]=types.SimpleNamespace(disk_usage=lambda p: types.SimpleNamespace(free=disk))
G=1024**3
for memory,disk,ok,reason in [(G,5*G,1,"内存不足"),(4*G,G,1,"空间不足"),(5*G,6*G,0,"无法核实"),(2*G,3*G,1,None)]:
    try:
        check(os.getcwd(),None)
        assert reason is None
    except m["轮次永久错误"] as error:
        assert reason and reason in str(error)
try:
    m["核对本机轮次"]({"root":os.getcwd(),"roundId":"1234","explicit":None},[])
    raise AssertionError()
except m["轮次永久错误"]:
    pass
`, encoding: "utf8", windowsHide: true, timeout: 5000 });
  assert.equal(r.status, 0, r.stderr);
});

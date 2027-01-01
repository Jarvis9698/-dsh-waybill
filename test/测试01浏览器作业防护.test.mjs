// 测试01.2 独立点名验证：只使用自建短命无害替身，不启动浏览器、不扫描或按 PID 终止其它进程。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { 创建作业防护启动器 } from "./浏览器作业防护.mjs";
import { 创建浏览器生命周期 } from "./浏览器生命周期.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const Python = process.env.DSH_TEST_PYTHON || "python";
const 无害替身 = join(此处, "作业无害替身.py");
const 父进程替身 = join(此处, "作业防护父进程替身.mjs");
const 睡 = ms => new Promise(r => setTimeout(r, ms));

function 解析行(行) {
  try { return JSON.parse(行); } catch (e) { return null; }
}

function 监看进程(子进程) {
  const 行们 = [];
  const 等待者 = [];
  const 缓冲 = { stdout: "", stderr: "" };
  const 喂 = (键, 块) => {
    缓冲[键] += String(块);
    for (;;) {
      const 换行 = 缓冲[键].indexOf("\n");
      if (换行 < 0) break;
      const 行 = 缓冲[键].slice(0, 换行).replace(/\r$/, "");
      缓冲[键] = 缓冲[键].slice(换行 + 1);
      行们.push(行);
      for (const 等待 of 等待者.slice()) {
        if (等待.符合(行)) {
          等待者.splice(等待者.indexOf(等待), 1);
          clearTimeout(等待.定时);
          等待.解决(行);
        }
      }
    }
  };
  子进程.stdout?.on("data", 块 => 喂("stdout", 块));
  子进程.stderr?.on("data", 块 => 喂("stderr", 块));
  return {
    行们,
    等(符合, 超时 = 4000, 说明 = "输出") {
      const 已有 = 行们.find(行 => 符合(行));
      if (已有 !== undefined) return Promise.resolve(已有);
      return new Promise((解决, 拒绝) => {
        const 等待 = { 符合, 解决 };
        等待.定时 = setTimeout(() => {
          const i = 等待者.indexOf(等待);
          if (i >= 0) 等待者.splice(i, 1);
          拒绝(new Error("等待超时：" + 说明 + "；已收到：" + 行们.slice(-8).join(" | ")));
        }, 超时);
        等待者.push(等待);
      });
    },
  };
}

function 存活(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (错误) { return 错误.code === "EPERM"; }
}

async function 等死(pids, 超时 = 3500) {
  const 唯一 = [...new Set(pids.filter(Number.isInteger))];
  const 截止 = Date.now() + 超时;
  while (Date.now() < 截止) {
    if (唯一.every(pid => !存活(pid))) return;
    await 睡(30);
  }
  const 仍在 = 唯一.filter(存活);
  throw new Error("替身进程未在限定时间内退出：" + 仍在.join(","));
}

function 等关闭(子进程) {
  return new Promise(解决 => 子进程.once("close", (码, 信号) => 解决({ 码, 信号 })));
}

function 断言无解释器崩溃(监看) {
  assert.equal(监看.行们.some(行 => /Fatal Python error|Traceback \(most recent call last\)/.test(行)),
    false, "监督器/助手不得出现解释器崩溃：" + 监看.行们.slice(-6).join(" | "));
}

class 假WebSocket {
  constructor() {
    this.sent = [];
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    queueMicrotask(() => { if (!this.closed) this.onopen?.({}); });
  }
  send(文本) {
    const 消息 = JSON.parse(文本);
    this.sent.push(消息);
    if (消息.method === "Browser.close") {
      this.onmessage?.({ data: JSON.stringify({ id: 消息.id, result: {} }) });
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.({});
  }
}

test("01.2 专有 Job 正常退出：助手先获许可，活动进程归零后提供收尾凭证", async () => {
  const 启动器 = 创建作业防护启动器({ 释放超时Ms: 3000 });
  const 子 = 启动器.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "0.35", "--run", "normal-" + randomBytes(4).toString("hex")]);
  const 句柄 = 启动器.进程树.接管(子);
  const 监看 = 监看进程(子);
  const 关闭 = 等关闭(子);
  const 目标行 = await 监看.等(行 => 解析行(行)?.event === "target", 3000, "目标启动");
  const 目标 = 解析行(目标行);
  assert.ok(存活(目标.pid), "目标应正在运行");
  assert.ok(存活(目标.ppid), "受控助手应正在运行");
  assert.ok(存活(子.pid), "监督器应正在运行");
  const 关闭结果 = await 关闭;
  assert.equal(关闭结果.码, 0, "正常关闭应以 0 退出");
  assert.equal(关闭结果.信号, null);
  const 凭证 = await 启动器.进程树.释放(句柄);
  assert.equal(凭证.event, "closed");
  assert.equal(凭证.protocol, 1);
  assert.equal(凭证.active, 0);
  assert.equal(凭证.supervisorExit, 0);
  assert.equal(凭证.forced, undefined, "正常退出不应触发作业强制终止");
  断言无解释器崩溃(监看);
  await 等死([目标.pid, 目标.ppid, 子.pid]);
});

test("01.2 生命周期接入：正常关闭发 Browser.close 并以作业凭证允许删目录", async () => {
  const 启动器 = 创建作业防护启动器({ 释放超时Ms: 3000 });
  const 删除 = [];
  let ws实例 = null;
  const 生命周期 = 创建浏览器生命周期({
    spawn: 启动器.spawn,
    进程树: 启动器.进程树,
    请求收尾: 启动器.请求收尾,
    兜底终止: 启动器.兜底终止,
    建目录: () => "/mock/job-normal",
    删目录: 目录 => 删除.push(目录),
    参数: () => ["-I", "-B", 无害替身, "--fake-cdp", "--sleep", "0.45", "--run", "life-" + randomBytes(4).toString("hex")],
    WebSocket: class extends 假WebSocket {
      constructor(url) { super(); this.url = url; ws实例 = this; }
    },
    启动超时Ms: 3000,
    连接超时Ms: 1000,
    请求超时Ms: 1000,
    关闭请求超时Ms: 1000,
    退出超时Ms: 3000,
    强制退出超时Ms: 1000,
  });
  await 生命周期.启动([Python], async () => {});
  assert.ok(ws实例, "应已连接测试 WebSocket");
  await 生命周期.关闭();
  assert.ok(ws实例.sent.some(消息 => 消息.method === "Browser.close"));
  assert.deepEqual(删除, ["/mock/job-normal"]);
});

test("01.2 启动失败可回退；保护不可用或监督器无凭证时拒绝裸启动、保留目录且不切候选", async () => {
  // 目标可执行文件不存在：受控助手失败，但作业归零凭证仍有效
  const 启动器 = 创建作业防护启动器({ 释放超时Ms: 2000 });
  const 不存在 = join(tmpdir(), "waybill-no-such-target-" + randomBytes(6).toString("hex") + ".exe");
  const 子 = 启动器.spawn(不存在, []);
  const 句柄 = 启动器.进程树.接管(子);
  const 关闭结果 = await 等关闭(子);
  assert.equal(关闭结果.码, 1);
  assert.equal(关闭结果.信号, null);
  const 凭证 = await 启动器.进程树.释放(句柄);
  assert.equal(凭证.event, "closed");
  assert.equal(凭证.active, 0);
  assert.equal(凭证.supervisorExit, 1);
  assert.equal(凭证.code, 3);

  for (const 注入 of ["create", "crash"]) {
    const 防护 = 创建作业防护启动器({ 额外环境: { WBJOB_TEST_FAIL: 注入 }, 释放超时Ms: 1500 });
    const 运行 = "should-not-start-" + randomBytes(4).toString("hex");
    const 进程 = 防护.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "0.1", "--marker", 运行]);
    const 管理 = 防护.进程树.接管(进程);
    const 监听 = 监看进程(进程);
    const 关闭 = await 等关闭(进程);
    assert.equal(关闭.信号, null);
    assert.equal(关闭.码, 注入 === "create" ? 3 : 6);
    await assert.rejects(
      () => 防护.进程树.释放(管理),
      注入 === "create" ? /作业防护不可用/ : /无有效收尾凭证/,
    );
    assert.equal(监听.行们.some(行 => 行.includes(运行)), false, "保护失败时不得启动目标");
    断言无解释器崩溃(监听);
  }

  // 生命周期中保护失败：保留目录、不得切换下一候选
  const 故障启动器 = 创建作业防护启动器({ 额外环境: { WBJOB_TEST_FAIL: "create" }, 释放超时Ms: 1500 });
  let 启动次数 = 0;
  const 删除 = [];
  const 生命周期 = 创建浏览器生命周期({
    spawn: (路径, 参数) => { 启动次数 += 1; return 故障启动器.spawn(路径, 参数); },
    进程树: 故障启动器.进程树,
    请求收尾: 故障启动器.请求收尾,
    兜底终止: 故障启动器.兜底终止,
    建目录: () => "/mock/job-protection-failed",
    删目录: 目录 => 删除.push(目录),
    参数: () => ["-I", "-B", 无害替身, "--fake-cdp", "--sleep", "0.1"],
    WebSocket: 假WebSocket,
    启动超时Ms: 1000,
    退出超时Ms: 500,
    强制退出超时Ms: 500,
  });
  await assert.rejects(() => 生命周期.启动([Python, Python]), 错误 => {
    assert.match(错误.message, /清理失败/);
    assert.match(错误.message, /作业防护不可用/);
    assert.match(错误.message, /保留临时目录/);
    return true;
  });
  assert.equal(启动次数, 1, "保护失效不得切换下一候选");
  assert.deepEqual(删除, []);
});

test("01.2 监督器意外退出无凭证：保留现场并由 KILL_ON_JOB_CLOSE 回收本作业子孙", async () => {
  const 启动器 = 创建作业防护启动器({ 释放超时Ms: 1200 });
  const 运行 = "supervisor-crash-" + randomBytes(4).toString("hex");
  const 子 = 启动器.spawn(Python, ["-I", "-B", 无害替身, "--with-grandchild", "--sleep", "5", "--run", 运行]);
  const 句柄 = 启动器.进程树.接管(子);
  const 监看 = 监看进程(子);
  const 关闭 = 等关闭(子);
  const 目标 = 解析行(await 监看.等(行 => 解析行(行)?.event === "target", 3000, "目标启动"));
  const 孙 = 解析行(await 监看.等(行 => 解析行(行)?.event === "grandchild", 3000, "孙进程启动"));
  assert.equal(目标.run, 运行);
  assert.equal(孙.run, 运行);
  assert.ok(存活(目标.pid) && 存活(孙.pid) && 存活(目标.ppid));
  // 只终止我们直接创建并持有的监督器句柄；Job 最后一个句柄关闭后本作业自动终止。
  子.kill();
  await 关闭;
  await assert.rejects(() => 启动器.进程树.释放(句柄), /无有效收尾凭证|作业监督器已退出/);
  await 等死([目标.pid, 孙.pid, 目标.ppid, 子.pid]);
});

test("01.2 Node 父进程被强制退出后，监督器只收本作业且子孙不残留", async () => {
  const 运行 = "parent-kill-" + randomBytes(4).toString("hex");
  const 父 = spawn(process.execPath, [父进程替身, "--hold", 运行], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const 关闭 = 等关闭(父);
  let 监督器pid = null, 目标 = null, 孙 = null;
  try {
    const 监看 = 监看进程(父);
    const 监督行 = await 监看.等(行 => 行.startsWith("SUPERVISOR "), 3000, "监督器编号");
    监督器pid = Number(监督行.slice("SUPERVISOR ".length).trim());
    目标 = 解析行(await 监看.等(行 => 解析行(行)?.event === "target", 4000, "目标启动"));
    孙 = 解析行(await 监看.等(行 => 解析行(行)?.event === "grandchild", 4000, "孙进程启动"));
    assert.equal(目标.run, 运行);
    assert.equal(孙.run, 运行);
    assert.equal(孙.ppid, 目标.pid);
    assert.ok(存活(父.pid) && 存活(监督器pid) && 存活(目标.ppid) && 存活(目标.pid) && 存活(孙.pid));
    // 仅强制退出自己创建的父 Node 进程，不按 PID 终止子孙。
    父.kill();
    await 关闭;
    await 等死([父.pid, 监督器pid, 目标.ppid, 目标.pid, 孙.pid], 3500);
  } finally {
    if (父.exitCode === null && 父.signalCode === null) {
      try { 父.kill(); } catch (e) {}
      await Promise.race([关闭, 睡(1500)]);
    }
  }
});

test("01.2 嵌套 Job：外层作业中的 Node 父进程可建立内层 Job 并正常收尾", async () => {
  const 运行 = "nested-" + randomBytes(4).toString("hex");
  const 启动器 = 创建作业防护启动器({ 释放超时Ms: 4000 });
  const 子 = 启动器.spawn(process.execPath, [父进程替身, "--nested", 运行]);
  const 句柄 = 启动器.进程树.接管(子);
  const 看 = 监看进程(子);
  const 关闭 = 等关闭(子);
  try {
    const 嵌套行 = await 看.等(行 => 行.includes("NESTED_OK") || 行.includes("NESTED_FAIL"), 5000, "嵌套作业结果");
    assert.match(嵌套行, new RegExp("^NESTED_OK " + 运行 + "$"));
    await 关闭;
    const 凭证 = await 启动器.进程树.释放(句柄);
    assert.equal(凭证.event, "closed");
    assert.equal(凭证.active, 0);
    await 等死([子.pid]);
  } finally {
    if (子.exitCode === null && 子.signalCode === null) {
      启动器.兜底终止(子);
      await Promise.race([关闭, 睡(1500)]);
    }
  }
});


test("01.2 目标缺失但作业归零凭证有效时回退下一候选", async () => {
  const 启动器 = 创建作业防护启动器({ 释放超时Ms: 3000 });
  const 不存在 = join(tmpdir(), "waybill-missing-" + randomBytes(5).toString("hex") + ".exe");
  let 目录号 = 0;
  const 删除 = [];
  let ws数 = 0;
  const 生命周期 = 创建浏览器生命周期({
    spawn: 启动器.spawn,
    进程树: 启动器.进程树,
    请求收尾: 启动器.请求收尾,
    兜底终止: 启动器.兜底终止,
    建目录: () => "/mock/cand-" + (++目录号),
    删目录: 目录 => 删除.push(目录),
    参数: () => ["-I", "-B", 无害替身, "--fake-cdp", "--sleep", "0.3", "--run", "cand-fallback"],
    WebSocket: class extends 假WebSocket {
      constructor() { super(); ws数 += 1; }
    },
    启动超时Ms: 3000,
    连接超时Ms: 1000,
    请求超时Ms: 1000,
    关闭请求超时Ms: 1000,
    退出超时Ms: 2500,
    强制退出超时Ms: 500,
  });
  await 生命周期.启动([不存在, Python], async () => {});
  assert.deepEqual(删除, ["/mock/cand-1"], "目标缺失的候选凭作业归零凭证清理目录");
  assert.equal(ws数, 1);
  await 生命周期.关闭();
  assert.deepEqual(删除, ["/mock/cand-1", "/mock/cand-2"]);
});

test("01.2 先收到成功凭证但监督器随后崩溃，不得判为成功清理", async () => {
  const 启动器 = 创建作业防护启动器({ 额外环境: { WBJOB_TEST_FAIL: "crash-after-proof" }, 释放超时Ms: 2000 });
  const 子 = 启动器.spawn(Python, ["-I", "-B", 无害替身, "--sleep", "0.2", "--run", "crash-proof-" + randomBytes(4).toString("hex")]);
  const 句柄 = 启动器.进程树.接管(子);
  const 监看 = 监看进程(子);
  const 关闭 = 等关闭(子);
  const 目标 = 解析行(await 监看.等(行 => 解析行(行)?.event === "target", 3000, "目标启动"));
  const 结果 = await 关闭;
  assert.notEqual(结果.码, 0, "监督器崩溃退出码不得视为成功");
  await assert.rejects(
    () => 启动器.进程树.释放(句柄),
    /退出状态与收尾凭证不符|被信号终止/,
  );
  await 等死([目标.pid, 目标.ppid, 子.pid]);
});

test("01.2 启动超时与断连主动请求监督器收尾并取得归零凭证", async () => {
  // 启动超时：请求监督器收尾成功，清理首个目录并回退下一候选
  const 启动器 = 创建作业防护启动器({ 释放超时Ms: 3000 });
  let 目录号 = 0;
  let 参数次 = 0;
  const 删除 = [];
  let ws数 = 0;
  const 生命周期 = 创建浏览器生命周期({
    spawn: 启动器.spawn,
    进程树: 启动器.进程树,
    请求收尾: 启动器.请求收尾,
    兜底终止: 启动器.兜底终止,
    建目录: () => "/mock/timeout-" + (++目录号),
    删目录: 目录 => 删除.push(目录),
    参数: () => {
      参数次 += 1;
      return 参数次 === 1
        ? ["-I", "-B", 无害替身, "--sleep", "5", "--run", "startup-timeout"]
        : ["-I", "-B", 无害替身, "--fake-cdp", "--sleep", "0.3", "--run", "timeout-next"];
    },
    WebSocket: class extends 假WebSocket { constructor() { super(); ws数 += 1; } },
    启动超时Ms: 900,
    连接超时Ms: 1000,
    请求超时Ms: 1000,
    关闭请求超时Ms: 1000,
    退出超时Ms: 2000,
    强制退出超时Ms: 600,
  });
  await 生命周期.启动([Python, Python], async () => {});
  assert.deepEqual(删除, ["/mock/timeout-1"]);
  assert.equal(ws数, 1);
  await 生命周期.关闭();
  assert.deepEqual(删除, ["/mock/timeout-1", "/mock/timeout-2"]);

  // 调试连接断开：请求监督器收尾并删除目录
  const 启动器2 = 创建作业防护启动器({ 释放超时Ms: 3000 });
  const 删除2 = [];
  let ws断开 = null;
  const 生命周期2 = 创建浏览器生命周期({
    spawn: 启动器2.spawn,
    进程树: 启动器2.进程树,
    请求收尾: 启动器2.请求收尾,
    兜底终止: 启动器2.兜底终止,
    建目录: () => "/mock/disconnect",
    删目录: 目录 => 删除2.push(目录),
    参数: () => ["-I", "-B", 无害替身, "--fake-cdp", "--sleep", "5", "--run", "disconnect"],
    WebSocket: class extends 假WebSocket {
      constructor() { super(); ws断开 = this; }
    },
    启动超时Ms: 3000,
    连接超时Ms: 1000,
    请求超时Ms: 1000,
    关闭请求超时Ms: 1000,
    退出超时Ms: 2000,
    强制退出超时Ms: 600,
  });
  await 生命周期2.启动([Python], async () => {});
  ws断开.onclose?.({});
  await assert.rejects(生命周期2.关闭(), /会话异常结束，已核实作业归零/);
  assert.deepEqual(删除2, ["/mock/disconnect"]);
});

test("01.2 监督器对收尾请求无响应时兜底终止并保留现场、不切候选", async () => {
  const 故障启动器 = 创建作业防护启动器({
    额外环境: { WBJOB_TEST_FAIL: "ignore-shutdown" },
    释放超时Ms: 800,
  });
  let 启动次数 = 0;
  const 删除 = [];
  const 生命周期 = 创建浏览器生命周期({
    spawn: (路径, 参数) => { 启动次数 += 1; return 故障启动器.spawn(路径, 参数); },
    进程树: 故障启动器.进程树,
    请求收尾: 故障启动器.请求收尾,
    兜底终止: 故障启动器.兜底终止,
    建目录: () => "/mock/unresponsive",
    删目录: 目录 => 删除.push(目录),
    参数: () => ["-I", "-B", 无害替身, "--sleep", "5", "--run", "ignore-shutdown"],
    WebSocket: 假WebSocket,
    启动超时Ms: 150,
    退出超时Ms: 150,
    强制退出超时Ms: 500,
  });
  await assert.rejects(() => 生命周期.启动([Python, Python]), 错误 => {
    assert.match(错误.message, /清理失败/);
    assert.match(错误.message, /保留临时目录/);
    return true;
  });
  assert.equal(启动次数, 1, "监督器无响应并兜底终止后不得切换下一候选");
  assert.deepEqual(删除, [], "无收尾凭证时必须保留现场");
});

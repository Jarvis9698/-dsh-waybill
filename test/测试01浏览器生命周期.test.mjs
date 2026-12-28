// 测试01.1 全模拟验收：不启动浏览器、不访问文件系统、不连接网络。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { 创建浏览器生命周期 } from "./浏览器生命周期.mjs";

class 假子进程 extends EventEmitter {
  constructor(选项 = {}) {
    super();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
    this.killCount = 0;
    this.exitCode = null;
    this.pid = Object.prototype.hasOwnProperty.call(选项, "pid") ? 选项.pid : 4242;
    this.选项 = 选项;
  }
  kill() {
    this.killed = true;
    this.killCount += 1;
    this.选项.收到结束?.(this);
    if (this.选项.结束于终止 !== false) {
      queueMicrotask(() => { if (!this.已退出) this.退出(0, "SIGTERM"); });
    }
    return this.选项.kill返回 !== false;
  }
  退出(code = 0, signal = null) {
    if (this.已退出) return;
    this.已退出 = true;
    this.exitCode = code;
    this.emit("exit", code, signal);
  }
  输出(文本) { this.stderr.emit("data", 文本); }
}

function 造WebSocket类(行为者) {
  let 创建序号 = 0;
  return class 假WebSocket {
    constructor(url) {
      this.url = url;
      this.序号 = ++创建序号;
      this.readyState = 0;
      this.sent = [];
      this.closed = false;
      this.onopen = null;
      this.onerror = null;
      this.onclose = null;
      this.onmessage = null;
      this.行为 = typeof 行为者 === "function" ? 行为者(this.序号, url) : 行为者;
      queueMicrotask(() => {
        if (this.closed) return;
        if (this.行为 === "不打开") return;
        if (this.行为 === "连接错误") { this.onerror?.({}); return; }
        if (this.行为 === "连接前断开") { this.readyState = 3; this.onclose?.({}); return; }
        this.readyState = 1;
        this.onopen?.({});
      });
    }
    send(文本) {
      const 消息 = JSON.parse(文本);
      this.sent.push(消息);
      if (typeof this.行为 === "object" && typeof this.行为.onSend === "function") this.行为.onSend(this, 消息);
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      this.onclose?.({});
    }
    回应(消息, result = {}) {
      this.onmessage?.({ data: JSON.stringify({ id: 消息.id, result }) });
    }
    推送(消息) {
      this.onmessage?.({ data: JSON.stringify(消息) });
    }
  };
}

function 造环境(选项 = {}) {
  const 事件 = [];
  const 目录创建 = [];
  const 删除记录 = [];
  const 保护记录 = [];
  const 子进程们 = 选项.子进程们 || [];
  const 生成子进程 = 选项.生成子进程 || (() => new 假子进程());
  let spawn次数 = 0;
  const spawn = (路径, 参数) => {
    spawn次数 += 1;
    事件.push("spawn:" + 路径);
    if (选项.spawn抛错?.(spawn次数, 路径)) throw new Error("模拟 spawn 抛错");
    const 子 = 生成子进程(路径, spawn次数);
    子们映射.set(路径, 子);
    if (选项.输出 !== false) {
      const 地址 = "ws://mock/" + 路径.replace(/\//g, "_");
      queueMicrotask(() => 子.输出("DevTools listening on " + 地址 + "\n"));
    }
    return 子;
  };
  const 子们映射 = new Map();
  const 生命周期 = 创建浏览器生命周期({
    spawn,
    建目录: () => {
      const 目录 = "/mock/profile-" + (目录创建.length + 1);
      目录创建.push(目录);
      事件.push("dir:" + 目录);
      return 目录;
    },
    删目录: (目录) => {
      删除记录.push(目录);
      事件.push("rm:" + 目录);
      if (选项.删目录抛错) throw new Error("模拟删除失败");
    },
    WebSocket: 造WebSocket类(选项.WebSocket行为 || {}),
    参数: (目录) => ["--user-data-dir=" + 目录, "about:blank"],
    进程树: {
      接管(子进程) {
        保护记录.push(["接管", 子进程]);
        事件.push("guard:take");
        if (选项.接管抛错) throw new Error("模拟接管失败");
        return { 子进程 };
      },
      释放(句柄, 子进程) {
        保护记录.push(["释放", 子进程]);
        事件.push("guard:release");
        if (选项.释放抛错) throw new Error("模拟释放失败");
      },
    },
    强制结束: (子进程) => {
      事件.push("kill");
       return 子进程.kill();
    },
    启动超时Ms: 选项.启动超时Ms ?? 60,
    连接超时Ms: 选项.连接超时Ms ?? 60,
    请求超时Ms: 选项.请求超时Ms ?? 60,
    关闭请求超时Ms: 选项.关闭请求超时Ms ?? 60,
    退出超时Ms: 选项.退出超时Ms ?? 60,
    强制退出超时Ms: 选项.强制退出超时Ms ?? 60,
    收到事件: 选项.收到事件,
  });
  return { 生命周期, 事件, 目录创建, 删除记录, 保护记录, 子们映射, 获取spawn次数: () => spawn次数 };
}

test("01.1 正常退出优先 Browser.close，等待退出后删目录，释放保护且清理幂等", async () => {
  let 子 = null;
  let ws实例 = null;
  const 环境 = 造环境({
    生成子进程: () => (子 = new 假子进程()),
    WebSocket行为: () => ({
      onSend(ws, 消息) {
        ws实例 = ws;
        if (消息.method === "Browser.getVersion") ws.回应(消息, { product: "mock" });
        if (消息.method === "Browser.close") {
          环境事件.push("browser-close");
          ws.回应(消息, {});
          queueMicrotask(() => 子.退出(0));
        }
      },
    }),
  });
  const 环境事件 = 环境.事件;
  const 信息 = await 环境.生命周期.启动(["/mock/edge"]);
  assert.equal(信息.用户目录, "/mock/profile-1");
  assert.equal(环境.保护记录[0][0], "接管");
  assert.ok(环境.事件.indexOf("spawn:/mock/edge") < 环境.事件.indexOf("guard:take"));
  const 发送结果 = await 环境.生命周期.发("Browser.getVersion", {}, undefined);
  assert.equal(发送结果.product, "mock");
  await 环境.生命周期.关闭();
  await 环境.生命周期.关闭();
  assert.equal(环境事件.filter(x => x === "browser-close").length, 1);
  assert.equal(子.killCount, 0, "正常关闭不应直接终止子进程");
  assert.equal(ws实例.closed, true);
  assert.deepEqual(环境.删除记录, ["/mock/profile-1"]);
  assert.equal(环境.保护记录.filter(x => x[0] === "释放").length, 1);
  assert.equal(环境.获取spawn次数(), 1);
});

test("01.1 启动超时清理成功后才切换下一候选，资源创建即受管", async () => {
  const 子1 = new 假子进程(), 子2 = new 假子进程();
  const 事件 = [];
  const 生命周期 = 创建浏览器生命周期({
    spawn: (路径) => {
      事件.push("spawn:" + 路径);
      if (路径 === "/bad") return 子1;
      queueMicrotask(() => 子2.输出("DevTools listening on ws://mock/good\n"));
      return 子2;
    },
    建目录: () => "/mock/profile-" + (事件.filter(x => x.startsWith("dir:")).length + 1),
    删目录: (目录) => { 事件.push("rm:" + 目录); },
    WebSocket: 造WebSocket类({
      onSend(ws, 消息) {
        if (消息.method === "Browser.close") {
          ws.回应(消息, {});
          queueMicrotask(() => 子2.退出(0));
        }
      },
    }),
    参数: (目录) => [目录],
    启动超时Ms: 25,
    连接超时Ms: 50,
    请求超时Ms: 50,
    关闭请求超时Ms: 50,
    退出超时Ms: 50,
  });
  const 信息 = await 生命周期.启动(["/bad", "/good"]);
  assert.equal(信息.路径, "/good");
  assert.equal(子1.killed, true);
  assert.ok(事件.includes("rm:/mock/profile-1"));
  const 切换时点 = 事件.indexOf("spawn:/good");
  assert.ok(切换时点 > 事件.indexOf("rm:/mock/profile-1"), "上一候选清理完成后才启动下一候选");
  await 生命周期.关闭();
  assert.equal(子2.killCount, 0);
});

test("01.1 WebSocket 连接超时、失败、连接前断开都会清理并允许下一候选", async () => {
  for (const 情况 of ["不打开", "连接错误", "连接前断开"]) {
    const 子们 = [new 假子进程(), new 假子进程()];
    let 序号 = 0;
    const 删除 = [];
    const 事件 = [];
    const 生命周期 = 创建浏览器生命周期({
      spawn: (路径) => {
        const 子 = 子们[序号++];
        事件.push("spawn:" + 路径);
        queueMicrotask(() => 子.输出("DevTools listening on ws://mock/" + 路径.slice(1) + "\n"));
        return 子;
      },
      建目录: () => "/mock/profile-" + 序号,
      删目录: (目录) => { 删除.push(目录); },
      WebSocket: 造WebSocket类((创建号) => {
        if (创建号 === 1) return 情况;
        return {
          onSend(ws, 消息) {
            if (消息.method === "Browser.close") {
              ws.回应(消息, {});
              queueMicrotask(() => 子们[1].退出(0));
            }
          },
        };
      }),
      参数: (目录) => [目录],
      连接超时Ms: 20,
      请求超时Ms: 50,
      关闭请求超时Ms: 50,
      退出超时Ms: 50,
    });
    const 信息 = await 生命周期.启动(["/first", "/second"]);
    assert.equal(信息.路径, "/second", 情况);
    assert.equal(子们[0].killed, true, 情况 + " 应终止已启动的首候选");
    assert.equal(删除.length, 1, 情况 + " 应删除首候选目录");
    assert.equal(事件.filter(x => x === "spawn:/second").length, 1);
    await 生命周期.关闭();
    assert.equal(子们[1].killCount, 0);
  }
});

test("01.1 启动失败或进程树接管失败时立即清理资源，清理失败停止切换候选", async () => {
  // spawn 抛错：目录已创建，必须删除，并可切下一候选
  const 删除1 = [];
  let 首次 = true;
  let 成功子 = null;
  const 生命周期1 = 创建浏览器生命周期({
    spawn: (路径) => {
      if (首次) { 首次 = false; throw new Error("spawn 直接抛错"); }
      成功子 = new 假子进程();
      queueMicrotask(() => 成功子.输出("DevTools listening on ws://mock/ok\n"));
      return 成功子;
    },
    建目录: () => "/mock/profile-spawn",
    删目录: (目录) => 删除1.push(目录),
    WebSocket: 造WebSocket类({
      onSend(ws, 消息) {
        if (消息.method === "Browser.close") {
          ws.回应(消息, {});
          queueMicrotask(() => 成功子.退出(0));
        }
      },
    }),
    参数: (目录) => [目录],
  });
  await 生命周期1.启动(["/bad", "/ok"]);
  assert.deepEqual(删除1, ["/mock/profile-spawn"]);
  await 生命周期1.关闭();

  // 接管抛错：子进程已创建，必须终止并删除目录
  const 子 = new 假子进程();
  const 删除2 = [];
  const 生命周期2 = 创建浏览器生命周期({
    spawn: () => 子,
    建目录: () => "/mock/profile-guard",
    删目录: (目录) => 删除2.push(目录),
    WebSocket: 造WebSocket类({}),
    参数: (目录) => [目录],
    进程树: { 接管() { throw new Error("接管失败"); }, 释放() {} },
    退出超时Ms: 30,
  });
  await assert.rejects(() => 生命周期2.启动(["/only"]), /所有浏览器启动失败|接管失败/);
  assert.equal(子.killed, true);
  assert.deepEqual(删除2, ["/mock/profile-guard"]);

  // 清理失败：不启动第二候选，错误明确
  const 子不退出 = new 假子进程({ 结束于终止: false, kill返回: false });
  const 删除3 = [];
  let 第二次 = false;
  const 生命周期3 = 创建浏览器生命周期({
    spawn: (路径) => {
      if (路径 === "/second") 第二次 = true;
      return 子不退出;
    },
    建目录: () => "/mock/profile-stuck",
    删目录: (目录) => 删除3.push(目录),
    WebSocket: 造WebSocket类({}),
    参数: (目录) => [目录],
    启动超时Ms: 15,
    退出超时Ms: 15,
    强制退出超时Ms: 15,
  });
  await assert.rejects(() => 生命周期3.启动(["/first", "/second"]), (错误) => {
    assert.match(错误.message, /清理失败/);
    assert.match(错误.message, /保留临时目录/);
    assert.equal(错误.清理失败, true);
    return true;
  });
  assert.equal(第二次, false, "清理失败不得切换下一候选");
  assert.equal(子不退出.killCount, 1);
  assert.deepEqual(删除3, [], "无法确认退出时不得删除目录");
});

test("01.1 CDP 请求超时与 WebSocket 断开使在途请求明确失败", async () => {
  let 子 = new 假子进程();
  let ws实例 = null;
  const 生命周期 = 创建浏览器生命周期({
    spawn: () => { queueMicrotask(() => 子.输出("DevTools listening on ws://mock/cdp\n")); return 子; },
    建目录: () => "/mock/profile-cdp",
    删目录: () => {},
    WebSocket: 造WebSocket类({
      onSend(ws, 消息) {
        ws实例 = ws;
        if (消息.method === "Browser.close") {
          ws.回应(消息, {});
          queueMicrotask(() => 子.退出(0));
        }
      },
    }),
    参数: (目录) => [目录],
    请求超时Ms: 20,
  });
  await 生命周期.启动(["/cdp"]);
  await assert.rejects(() => 生命周期.发("Runtime.evaluate", { expression: "1" }, "s"), /超时/);
  const 在途 = 生命周期.发("Page.enable", {}, "s");
  await new Promise(r => setTimeout(r, 5));
  ws实例.onclose?.({});
  await assert.rejects(() => 在途, /断开/);
  await assert.rejects(() => 生命周期.发("Page.enable", {}, "s"), /断开/);
  await 生命周期.关闭();
  assert.equal(子.killCount, 1, "断开后关闭改走直接终止已启动子进程");
});

test("01.1 初始化失败自动收尾，Browser.close 后未退出明确报错，释放失败也报错", async () => {
  // 初始化失败：Browser.close、等待退出、删除目录
  let 子1 = new 假子进程();
  let ws1 = null;
  const 事件1 = [];
  const 生命周期1 = 创建浏览器生命周期({
    spawn: () => { queueMicrotask(() => 子1.输出("DevTools listening on ws://mock/init\n")); return 子1; },
    建目录: () => "/mock/profile-init",
    删目录: () => 事件1.push("rm"),
    WebSocket: 造WebSocket类({
      onSend(ws, 消息) {
        ws1 = ws;
        if (消息.method === "Browser.close") {
          事件1.push("Browser.close");
          ws.回应(消息, {});
          queueMicrotask(() => 子1.退出(0));
        }
      },
    }),
    参数: (目录) => [目录],
  });
  await assert.rejects(
    () => 生命周期1.启动(["/init"], async () => { throw new Error("初始化步骤失败"); }),
    /初始化步骤失败/,
  );
  assert.deepEqual(事件1, ["Browser.close", "rm"]);
  assert.equal(ws1.closed, true);

  // Browser.close 成功但子进程不退出：有限等待后报错并尝试直接终止
  let 子2 = new 假子进程();
  const 事件2 = [];
  const 生命周期2 = 创建浏览器生命周期({
    spawn: () => { queueMicrotask(() => 子2.输出("DevTools listening on ws://mock/noexit\n")); return 子2; },
    建目录: () => "/mock/profile-noexit",
    删目录: () => 事件2.push("rm"),
    WebSocket: 造WebSocket类({
      onSend(ws, 消息) {
        if (消息.method === "Browser.close") {
          事件2.push("Browser.close");
          ws.回应(消息, {});
          // 第一次直接终止也不退出，直到强制终止后的第二个微任务才退出
        }
      },
    }),
    强制结束: (子) => {
      事件2.push("kill");
       if (子.killCount === 0) {
         queueMicrotask(() => 子.退出(0));
       }
       return 子.kill();
    },
    参数: (目录) => [目录],
    关闭请求超时Ms: 30,
    退出超时Ms: 15,
    强制退出超时Ms: 30,
  });
  await 生命周期2.启动(["/noexit"]);
  const 第一次 = 生命周期2.关闭();
  const 第二次 = 生命周期2.关闭();
  await assert.rejects(() => 第一次, /等待浏览器退出超时/);
  await assert.rejects(() => 第二次, /等待浏览器退出超时/);
  assert.equal(事件2.filter(x => x === "Browser.close").length, 1, "重复关闭不得重复请求");
  assert.equal(事件2.filter(x => x === "kill").length, 1);
  assert.deepEqual(事件2.filter(x => x === "rm"), ["rm"]);

  // 进程树释放失败：保留目录并报告错误
  let 子3 = new 假子进程();
  const 删除3 = [];
  const 生命周期3 = 创建浏览器生命周期({
    spawn: () => { queueMicrotask(() => 子3.输出("DevTools listening on ws://mock/release\n")); return 子3; },
    建目录: () => "/mock/profile-release",
    删目录: (目录) => 删除3.push(目录),
    WebSocket: 造WebSocket类({
      onSend(ws, 消息) {
        if (消息.method === "Browser.close") {
          ws.回应(消息, {});
          queueMicrotask(() => 子3.退出(0));
        }
      },
    }),
    参数: (目录) => [目录],
    进程树: { 接管() { return {}; }, 释放() { throw new Error("释放句柄失败"); } },
  });
  await 生命周期3.启动(["/release"]);
  await assert.rejects(() => 生命周期3.关闭(), 错误 => {
    assert.match(错误.message, /释放进程树保护失败/);
    assert.match(错误.message, /保留临时目录/);
    return true;
  });
  assert.deepEqual(删除3, [], "保护未确认释放时不得删除目录");
});


test("01.1 Browser.close 请求超时与删除目录失败均明确报错且不重复清理", async () => {
  // Browser.close 无响应且进程不自行退出
  const 子 = new 假子进程();
  const 事件 = [];
  const 生命周期 = 创建浏览器生命周期({
    spawn: () => { queueMicrotask(() => 子.输出("DevTools listening on ws://mock/close-hang\n")); return 子; },
    建目录: () => "/mock/profile-close-hang",
    删目录: () => 事件.push("rm"),
    WebSocket: 造WebSocket类({}),
    参数: (目录) => [目录],
    关闭请求超时Ms: 15,
    退出超时Ms: 15,
    强制退出超时Ms: 40,
    进程树: { 接管() { return {}; }, 释放() { 事件.push("release"); } },
  });
  await 生命周期.启动(["/close-hang"]);
  await assert.rejects(() => 生命周期.关闭(), 错误 => {
    assert.match(错误.message, /Browser.close 失败/);
    assert.match(错误.message, /等待浏览器退出超时/);
    return true;
  });
  assert.equal(子.killed, true);
  assert.equal(子.killCount, 1);
  assert.deepEqual(事件, ["release", "rm"]);

  // 正常关闭但删除目录失败：报错且第二次关闭不重复尝试
  let 子2 = new 假子进程();
  let 删除次数 = 0;
  let ws2 = null;
  const 生命周期2 = 创建浏览器生命周期({
    spawn: () => { queueMicrotask(() => 子2.输出("DevTools listening on ws://mock/rm-fail\n")); return 子2; },
    建目录: () => "/mock/profile-rm-fail",
    删目录: () => { 删除次数 += 1; throw new Error("目录正被占用"); },
    WebSocket: 造WebSocket类({
      onSend(ws, 消息) {
        ws2 = ws;
        if (消息.method === "Browser.close") {
          ws.回应(消息, {});
          queueMicrotask(() => 子2.退出(0));
        }
      },
    }),
    参数: (目录) => [目录],
  });
  await 生命周期2.启动(["/rm-fail"]);
  await assert.rejects(() => 生命周期2.关闭(), /删除浏览器临时目录失败.*目录正被占用/);
  await assert.rejects(() => 生命周期2.关闭(), /删除浏览器临时目录失败.*目录正被占用/);
  assert.equal(删除次数, 1);
  assert.equal(ws2.closed, true);
});


test("01.1 候选提前退出时清理目录后再尝试下一候选", async () => {
  const 子1 = new 假子进程();
  const 子2 = new 假子进程();
  const 事件 = [];
  const 生命周期 = 创建浏览器生命周期({
    spawn: (路径) => {
      事件.push("spawn:" + 路径);
      if (路径 === "/early") {
        queueMicrotask(() => 子1.退出(23));
        return 子1;
      }
      queueMicrotask(() => 子2.输出("DevTools listening on ws://mock/late\n"));
      return 子2;
    },
    建目录: () => "/mock/profile-" + (事件.filter(x => x.startsWith("spawn:")).length),
    删目录: (目录) => 事件.push("rm:" + 目录),
    WebSocket: 造WebSocket类({
      onSend(ws, 消息) {
        if (消息.method === "Browser.close") {
          ws.回应(消息, {});
          queueMicrotask(() => 子2.退出(0));
        }
      },
    }),
    参数: (目录) => [目录],
    退出超时Ms: 40,
  });
  const 信息 = await 生命周期.启动(["/early", "/late"]);
  assert.equal(信息.路径, "/late");
  assert.equal(子1.killed, false, "已退出的候选不需要再终止");
  assert.ok(事件.includes("rm:/mock/profile-0"));
  assert.ok(事件.indexOf("spawn:/late") > 事件.indexOf("rm:/mock/profile-0"));
  await 生命周期.关闭();
});


test("01.1 spawn 异步 ENOENT 无进程时正常清理回退，与存活进程错误区分", async () => {
  // ENOENT：无 pid，仅 error/close，不 kill、不等待 exit，清理后切下一候选
  const 子1 = new 假子进程({ pid: undefined });
  const 子2 = new 假子进程();
  const 事件 = [];
  const 删除 = [];
  let 首次 = true;
  const 生命周期 = 创建浏览器生命周期({
    spawn: (路径) => {
      事件.push("spawn:" + 路径);
      if (首次) {
        首次 = false;
        queueMicrotask(() => {
          const 错误 = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT", syscall: "spawn /missing" });
          子1.emit("error", 错误);
          子1.emit("close", -4058, null);
        });
        return 子1;
      }
      queueMicrotask(() => 子2.输出("DevTools listening on ws://mock/after-enoent\n"));
      return 子2;
    },
    建目录: () => "/mock/profile-" + (删除.length + 事件.filter(x => x.startsWith("spawn:")).length),
    删目录: (目录) => { 删除.push(目录); 事件.push("rm:" + 目录); },
    WebSocket: 造WebSocket类({
      onSend(ws, 消息) {
        if (消息.method === "Browser.close") {
          ws.回应(消息, {});
          queueMicrotask(() => 子2.退出(0));
        }
      },
    }),
    参数: (目录) => [目录],
    退出超时Ms: 40,
  });
  const 信息 = await 生命周期.启动(["/missing", "/after"]);
  assert.equal(信息.路径, "/after");
  assert.equal(子1.killCount, 0, "未启动的进程不能误杀");
  assert.equal(删除.length, 1);
  assert.ok(事件.indexOf("spawn:/after") > 事件.indexOf("rm:" + 删除[0]));
  await 生命周期.关闭();

  // 已存活进程的错误：仍必须终止并等待退出
  const 子3 = new 假子进程({ pid: 6789 });
  const 删除3 = [];
  const 生命周期2 = 创建浏览器生命周期({
    spawn: () => {
      queueMicrotask(() => 子3.emit("error", Object.assign(new Error("later error"), { code: "EIO" })));
      return 子3;
    },
    建目录: () => "/mock/profile-live-error",
    删目录: (目录) => 删除3.push(目录),
    WebSocket: 造WebSocket类({}),
    参数: (目录) => [目录],
    退出超时Ms: 40,
  });
  await assert.rejects(() => 生命周期2.启动(["/live"]), /所有浏览器启动失败/);
  assert.equal(子3.killCount, 1, "存活进程错误必须终止并等待退出");
  assert.deepEqual(删除3, ["/mock/profile-live-error"]);
});

test("01.1 Browser.close 返回前断开但正常退出不误报，卡死仍保留现场并报错", async () => {
  // 请求发出后 WS 立即断开，子进程正常退出：清理成功、删除目录
  const 子 = new 假子进程();
  const 删除 = [];
  const 生命周期 = 创建浏览器生命周期({
    spawn: () => { queueMicrotask(() => 子.输出("DevTools listening on ws://mock/close-disconnect\n")); return 子; },
    建目录: () => "/mock/profile-close-disconnect",
    删目录: (目录) => 删除.push(目录),
    WebSocket: 造WebSocket类({
      onSend(ws, 消息) {
        if (消息.method === "Browser.close") {
          ws.onclose?.({});
          queueMicrotask(() => 子.退出(0));
        }
      },
    }),
    参数: (目录) => [目录],
    关闭请求超时Ms: 25,
    退出超时Ms: 25,
  });
  await 生命周期.启动(["/close-disconnect"]);
  await 生命周期.关闭();
  assert.equal(子.killCount, 0);
  assert.deepEqual(删除, ["/mock/profile-close-disconnect"]);

  // 断开后子进程不退出：仍明确报错并保留目录
  const 子2 = new 假子进程({ 结束于终止: false, kill返回: false });
  const 删除2 = [];
  const 生命周期2 = 创建浏览器生命周期({
    spawn: () => { queueMicrotask(() => 子2.输出("DevTools listening on ws://mock/close-hang2\n")); return 子2; },
    建目录: () => "/mock/profile-close-hang2",
    删目录: (目录) => 删除2.push(目录),
    WebSocket: 造WebSocket类({
      onSend(ws, 消息) {
        if (消息.method === "Browser.close") ws.onclose?.({});
      },
    }),
    参数: (目录) => [目录],
    关闭请求超时Ms: 25,
    退出超时Ms: 15,
    强制退出超时Ms: 15,
  });
  await 生命周期2.启动(["/close-hang2"]);
  await assert.rejects(() => 生命周期2.关闭(), 错误 => {
    assert.match(错误.message, /等待浏览器退出超时/);
    assert.match(错误.message, /保留临时目录/);
    return true;
  });
  assert.equal(子2.killCount, 1);
  assert.deepEqual(删除2, [], "无法确认退出时不得删除目录");
});

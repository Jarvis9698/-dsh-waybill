// 浏览器测试生命周期：创建即受管、限时启动/连接/CDP、优先 Browser.close 收尾。
// 仅服务测试。使用注入的进程树保护，本模块不按 PID 或系统进程名终止其它进程。


const 默认浏览器参数 = (目录) => [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--disable-background-networking", "--disable-sync", "--disable-component-update",
  "--disable-background-mode", "--disable-features=msEdgeStartupBoost,msEdgeBackgroundMode",
  "--disable-extensions", "--hide-scrollbars", "--remote-debugging-port=0",
  "--user-data-dir=" + 目录, "about:blank",
];

function 错误消息(错误) {
  return 错误 && typeof 错误.message === "string" ? 错误.message : String(错误);
}

function 一次监听(目标, 事件, 处理) {
  if (typeof 目标.once === "function") 目标.once(事件, 处理);
  else 目标.on(事件, 处理);
}

function 移除监听(目标, 事件, 处理) {
  try { 目标.removeListener?.(事件, 处理); } catch (e) {}
}

export function 创建浏览器生命周期(选项 = {}) {
  const { spawn: spawn进程, 建目录, 删目录 } = 选项;
  if (![spawn进程, 建目录, 删目录].every(fn => typeof fn === "function")) {
    throw new Error("必须提供受保护的启动及轮次目录管理接口");
  }
  const WebSocket构造 = 选项.WebSocket ?? globalThis.WebSocket;
  const 构造参数 = 选项.参数 ?? 默认浏览器参数;
  const 进程树 = 选项.进程树 ?? { 接管() { return undefined; }, 释放() {} };
  const 强制结束 = 选项.强制结束 ?? ((子进程) => 子进程.kill());
  const 请求收尾 = 选项.请求收尾 ?? 强制结束;
  const 兜底终止 = 选项.兜底终止 ?? 强制结束;
  const 收到事件 = typeof 选项.收到事件 === "function" ? 选项.收到事件 : null;
  const 设时 = 选项.setTimeout ?? setTimeout;
  const 清时 = 选项.clearTimeout ?? clearTimeout;
  const 启动超时Ms = 选项.启动超时Ms ?? 15000;
  const 连接超时Ms = 选项.连接超时Ms ?? 5000;
  const 请求超时Ms = 选项.请求超时Ms ?? 15000;
  const 关闭请求超时Ms = 选项.关闭请求超时Ms ?? 5000;
  const 退出超时Ms = 选项.退出超时Ms ?? 8000;
  const 强制退出超时Ms = 选项.强制退出超时Ms ?? 4000;

  let 当前 = null;
  let 已启动 = false;
  let 关闭结果 = null;

  function 断开资源(资源, 原因) {
    if (资源.断开错误) return;
    资源.连接已打开 = false;
    const 错误 = new Error(原因);
    错误.连接断开 = true;
    资源.断开错误 = 错误;
    const 待们 = [...资源.待.values()];
    资源.待.clear();
    for (const 项 of 待们) 项.结束(错误);
  }

  function 安装消息处理器(资源, ws) {
    ws.onmessage = (事件) => {
      let 消息;
      try { 消息 = JSON.parse(String(事件.data)); } catch (e) { return; }
      if (!消息 || typeof 消息 !== "object") return;
      if (消息.id !== undefined && 消息.id !== null) {
        const 键 = String(消息.id);
        const 项 = 资源.待.get(键);
        if (!项) return;
        资源.待.delete(键);
        if (消息.error) 项.结束(new Error("CDP " + JSON.stringify(消息.error)));
        else 项.结束(null, 消息.result);
        return;
      }
      if (收到事件) {
        try { 收到事件(消息); } catch (e) {}
      }
    };
    ws.onerror = e => 断开资源(资源, "CDP WebSocket 发生错误 " + String(e?.error?.message ?? "").slice(0, 140));
    ws.onclose = () => 断开资源(资源, "CDP WebSocket 已断开");
  }

  function 发送到(资源, 方法, 参数, 会话, 超时) {
    if (!资源 || !资源.ws || !资源.连接已打开) {
      return Promise.reject(资源?.断开错误 ?? new Error("CDP WebSocket 不可用"));
    }
    return new Promise((resolve, reject) => {
      const 编号 = ++资源.编号;
      const 键 = String(编号);
      const 项 = {
        已结束: false,
        定时: null,
        结束(错误, 结果) {
          if (项.已结束) return;
          项.已结束 = true;
          if (项.定时 !== null) { try { 清时(项.定时); } catch (e) {} 项.定时 = null; }
          if (错误) reject(错误);
          else resolve(结果);
        },
      };
      项.定时 = 设时(() => {
        if (!资源.待.delete(键)) return;
        项.结束(new Error("CDP 请求超时：" + 方法));
      }, 超时);
      资源.待.set(键, 项);
      try {
        资源.ws.send(JSON.stringify(Object.assign({ id: 编号, method: 方法, params: 参数 || {} },
          会话 ? { sessionId: 会话 } : {})));
      } catch (错误) {
        if (资源.待.delete(键)) 项.结束(new Error("CDP 发送失败：" + 错误消息(错误)));
      }
    });
  }

  function 发送(方法, 参数, 会话, 请求选项 = {}) {
    if (!当前) return Promise.reject(new Error("浏览器尚未启动"));
    if (当前.收尾中) return Promise.reject(new Error("浏览器正在关闭"));
    if (!当前.连接已打开) return Promise.reject(当前.断开错误 ?? new Error("CDP WebSocket 不可用"));
    const 超时 = 请求选项.超时Ms ?? 请求超时Ms;
    return 发送到(当前, 方法, 参数, 会话, 超时);
  }

  function 是否未启动错误(资源, 错误) {
    if (!错误 || 资源.连接已打开 || 资源.已退出) return false;
    const pid = 资源.子 && 资源.子.pid;
    if (pid !== undefined && pid !== null && pid !== 0) return false;
    return 错误.code === "ENOENT" ||
      (typeof 错误.syscall === "string" && 错误.syscall.startsWith("spawn"));
  }

  function 等待调试地址(资源) {
    return new Promise((resolve, reject) => {
      let 已完成 = false;
      let 定时 = null;
      const 清理 = () => {
        if (定时 !== null) { try { 清时(定时); } catch (e) {} 定时 = null; }
        移除监听(资源.子.stderr, "data", 处理输出);
        移除监听(资源.子.stdout, "data", 处理输出);
        移除监听(资源.子, "error", 启动错误);
        移除监听(资源.子, "exit", 提前退出);
      };
      const 完成 = (错误, 地址) => {
        if (已完成) return;
        已完成 = true;
        清理();
        if (错误) reject(错误);
        else resolve(地址);
      };
      const 处理输出 = (数据) => {
        if (已完成) return;
        资源.输出 = (资源.输出 + String(数据)).slice(-4000);
        const 匹配 = /DevTools listening on (ws:\/\/[^\s]+)/.exec(资源.输出);
        if (匹配) 完成(null, 匹配[1]);
      };
      const 启动错误 = (错误) => 完成(new Error("spawn 失败：" + 错误消息(错误)));
      const 提前退出 = (码, 信号) => 完成(new Error(
        "浏览器提前退出 code=" + 码 + " signal=" + 信号 + "；输出：" + 资源.输出.slice(-300)));
      资源.子.stderr?.on?.("data", 处理输出);
      资源.子.stdout?.on?.("data", 处理输出);
      一次监听(资源.子, "error", 启动错误);
      一次监听(资源.子, "exit", 提前退出);
      定时 = 设时(() => 完成(new Error("启动超时（未出现 DevTools 监听）：" + 资源.输出.slice(-300))), 启动超时Ms);
    });
  }

  async function 连接WebSocket(资源, 地址) {
    if (typeof WebSocket构造 !== "function") throw new Error("当前运行时缺少 WebSocket");
    let ws;
    try { ws = new WebSocket构造(地址); } catch (错误) { throw new Error("创建 WebSocket 失败：" + 错误消息(错误)); }
    资源.ws = ws;
    await new Promise((resolve, reject) => {
      let 已完成 = false;
      let 定时 = null;
      const 收尾连接监听 = () => {
        if (定时 !== null) { try { 清时(定时); } catch (e) {} 定时 = null; }
      };
      const 失败 = (错误) => {
        if (已完成) return;
        已完成 = true;
        收尾连接监听();
        try { ws.onopen = null; ws.onerror = null; ws.onclose = null; } catch (e) {}
        reject(错误);
      };
      ws.onopen = () => {
        if (已完成) return;
        已完成 = true;
        收尾连接监听();
        资源.连接已打开 = true;
        安装消息处理器(资源, ws);
        resolve();
      };
      ws.onerror = () => 失败(new Error("WebSocket 连接失败"));
      ws.onclose = () => 失败(new Error("WebSocket 在连接前断开"));
      定时 = 设时(() => 失败(new Error("WebSocket 连接超时")), 连接超时Ms);
    });
  }

  function 等退出(资源, 超时) {
    if (资源.已退出) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let 已完成 = false;
      let 定时 = null;
      const 清理 = () => {
        if (定时 !== null) { try { 清时(定时); } catch (e) {} 定时 = null; }
        移除监听(资源.子, "exit", 退出);
      };
      const 退出 = () => {
        if (已完成) return;
        已完成 = true;
        清理();
        resolve();
      };
      定时 = 设时(() => {
        if (已完成) return;
        已完成 = true;
        清理();
        reject(new Error("等待浏览器退出超时"));
      }, 超时);
      一次监听(资源.子, "exit", 退出);
      if (资源.已退出) 退出();
    });
  }

  function 收尾资源(资源) {
    if (资源.收尾Promise) return 资源.收尾Promise;
    资源.收尾中 = true;
    资源.收尾Promise = (async () => {
      const 错误们 = [];
      let 已请求Browser关闭 = false;
      let Browser关闭错误 = null;
      if (资源.连接已打开 && 资源.ws && !资源.已退出) {
        已请求Browser关闭 = true;
        try { await 发送到(资源, "Browser.close", {}, undefined, 关闭请求超时Ms); }
        catch (错误) { Browser关闭错误 = 错误; }
      }
      let 退出已确认 = !资源.子 || 资源.未启动 || 资源.已退出;
      let 正常退出 = 退出已确认 && (资源.未启动 || !资源.子 ||
        (资源.退出码 === 0 && 资源.退出信号 === null));
      const 更新退出状态 = () => {
        退出已确认 = true;
        正常退出 = 资源.退出码 === 0 && 资源.退出信号 === null;
      };
      if (资源.子 && !资源.已退出 && !资源.未启动) {
        if (!已请求Browser关闭) {
          try { await 请求收尾(资源.子); }
          catch (错误) { 错误们.push(new Error("请求收尾失败：" + 错误消息(错误))); }
          try {
            await 等退出(资源, 退出超时Ms);
            更新退出状态();
          } catch (错误) {
            退出已确认 = false;
            错误们.push(new Error("等待浏览器退出超时"));
            if (兜底终止 !== 请求收尾) {
              try { await 兜底终止(资源.子); }
              catch (终止错误) { 错误们.push(new Error("兜底终止浏览器子进程失败：" + 错误消息(终止错误))); }
              if (!资源.已退出) {
                try { await 等退出(资源, 强制退出超时Ms); 更新退出状态(); }
                catch (退出错误) {
                  退出已确认 = false;
                  错误们.push(new Error("浏览器子进程未在限定时间内退出"));
                }
              } else {
                更新退出状态();
              }
            }
          }
        } else {
          try {
            await 等退出(资源, 退出超时Ms);
            更新退出状态();
          } catch (错误) {
            退出已确认 = false;
            错误们.push(new Error("等待浏览器退出超时"));
            try { await 请求收尾(资源.子); }
            catch (请求错误) { 错误们.push(new Error("请求收尾失败：" + 错误消息(请求错误))); }
            if (!资源.已退出) {
              try { await 等退出(资源, 强制退出超时Ms); 更新退出状态(); }
              catch (退出错误) {
                退出已确认 = false;
                if (兜底终止 !== 请求收尾) {
                  try { await 兜底终止(资源.子); }
                  catch (终止错误) { 错误们.push(new Error("兜底终止浏览器子进程失败：" + 错误消息(终止错误))); }
                  if (!资源.已退出) {
                    try { await 等退出(资源, 强制退出超时Ms); 更新退出状态(); }
                    catch (强制错误) {
                      退出已确认 = false;
                      错误们.push(new Error("浏览器子进程未在限定时间内退出"));
                    }
                  } else {
                    更新退出状态();
                  }
                } else {
                  错误们.push(new Error("浏览器子进程未在限定时间内退出"));
                }
              }
            } else {
              更新退出状态();
            }
          }
        }
      }
      if (Browser关闭错误) {
        const 可忽略 = 已请求Browser关闭 && Browser关闭错误.连接断开 === true &&
          退出已确认 && 正常退出;
        if (!可忽略) 错误们.push(new Error("Browser.close 失败：" + 错误消息(Browser关闭错误)));
      }
      if (资源.ws) {
        断开资源(资源, "浏览器已关闭");
        try { if (typeof 资源.ws.close === "function") 资源.ws.close(); }
        catch (错误) { 错误们.push(new Error("关闭 WebSocket 失败：" + 错误消息(错误))); }
      }
      let 保护已释放 = !资源.保护已接管;
      if (资源.保护已接管) {
        try {
          const 收尾 = await 进程树.释放(资源.保护句柄, 资源.子);
          保护已释放 = true;
          if (收尾?.event === "closed" && 资源.连接成功 &&
              (收尾.code !== 0 || 收尾.shutdown || !已请求Browser关闭)) {
            错误们.push(new Error("浏览器会话异常结束，已核实作业归零，退出码 " + 收尾.code));
          }
        } catch (错误) {
          保护已释放 = false;
          错误们.push(new Error("释放进程树保护失败：" + 错误消息(错误)));
        }
        资源.保护已接管 = false;
      }
      if (!退出已确认) {
        错误们.push(new Error("未能确认浏览器子进程退出，保留临时目录" +
          (资源.目录 ? "：" + 资源.目录 : "")));
      }
      if (!保护已释放) {
        错误们.push(new Error("进程树保护未确认释放，保留临时目录" +
          (资源.目录 ? "：" + 资源.目录 : "")));
      }
      if (资源.目录 && !资源.目录已删除 && 退出已确认 && 保护已释放) {
        try { await 删目录(资源.目录); 资源.目录已删除 = true; }
        catch (错误) { 错误们.push(new Error("删除浏览器临时目录失败：" + 错误消息(错误))); }
      }
      if (错误们.length) {
        const 错误 = new Error("浏览器资源清理失败：" + 错误们.map(错误消息).join("；"));
        错误.errors = 错误们;
        throw 错误;
      }
    })();
    return 资源.收尾Promise;
  }

  async function 尝试候选(路径) {
    const 资源 = {
      路径, 子: null, 目录: null, ws: null, wsUrl: null, 连接已打开: false,
      已退出: false, 退出码: null, 退出信号: null, 待: new Map(), 编号: 0,
      输出: "", 保护已接管: false, 保护句柄: undefined, 目录已删除: false,
      收尾中: false, 收尾Promise: null, 断开错误: null, 未启动: false, 子错误: null,
    };
    当前 = 资源;
    try {
      资源.目录 = 建目录();
      const 子 = spawn进程(路径, 构造参数(资源.目录));
      if (!子 || typeof 子.on !== "function") throw new Error("spawn 未返回可管理的子进程");
      资源.子 = 子;
      资源.子.on("exit", (码, 信号) => {
        if (资源.已退出) return;
        资源.已退出 = true;
        资源.退出码 = 码 === undefined ? null : 码;
        资源.退出信号 = 信号 === undefined ? null : 信号;
        断开资源(资源, "浏览器已退出");
      });
      资源.子.on("error", (错误) => {
        资源.子错误 = 错误;
        if (是否未启动错误(资源, 错误)) 资源.未启动 = true;
        断开资源(资源, "浏览器进程错误：" + 错误消息(错误));
      });
      if (进程树 && typeof 进程树.接管 === "function") {
        资源.保护句柄 = 进程树.接管(资源.子);
        资源.保护已接管 = true;
      }
      const wsUrl = await 等待调试地址(资源);
      资源.wsUrl = wsUrl;
      await 连接WebSocket(资源, wsUrl);
      资源.连接成功 = true;
      return { ok: true, 资源 };
    } catch (启动错误) {
      let 清理错误 = null;
      try { await 收尾资源(资源); } catch (错误) { 清理错误 = 错误; }
      if (当前 === 资源) 当前 = null;
      if (清理错误) {
        const 错误 = new Error("浏览器候选启动失败且清理失败：" + 路径 +
          "；启动错误：" + 错误消息(启动错误) + "；清理错误：" + 错误消息(清理错误));
        错误.清理失败 = true;
        错误.cause = 启动错误;
        错误.cleanupError = 清理错误;
        throw 错误;
      }
      return { ok: false, 启动错误 };
    }
  }

  function 关闭() {
    if (!关闭结果) 关闭结果 = 当前 ? 收尾资源(当前) : Promise.resolve();
    return 关闭结果;
  }

  async function 启动(候选们, 初始化 = null) {
    if (已启动) throw new Error("浏览器生命周期已经开始过");
    if (!Array.isArray(候选们) || 候选们.length === 0) {
      throw new Error("找不到可用的 Chromium/Edge 浏览器（可用 DSH_TEST_BROWSER 指定）");
    }
    已启动 = true;
    const 失败 = [];
    for (const 路径 of 候选们) {
      const 结果 = await 尝试候选(路径);
      if (!结果.ok) {
        失败.push(路径 + " → " + 错误消息(结果.启动错误).slice(0, 240));
        continue;
      }
      当前 = 结果.资源;
      const 信息 = { 路径, 子: 结果.资源.子, 用户目录: 结果.资源.目录, wsUrl: 结果.资源.wsUrl };
      if (typeof 初始化 === "function") {
        try { await 初始化(信息); }
        catch (初始化错误) {
          let 清理错误 = null;
          try { await 关闭(); } catch (错误) { 清理错误 = 错误; }
          if (清理错误) {
            const 错误 = new AggregateError([初始化错误, 清理错误], "浏览器初始化失败且清理失败");
            错误.清理失败 = true;
            throw 错误;
          }
          throw 初始化错误;
        }
      }
      return 信息;
    }
    throw new Error("所有浏览器启动失败：" + 失败.join(" | "));
  }

  return { 启动, 发: 发送, 关闭 };
}

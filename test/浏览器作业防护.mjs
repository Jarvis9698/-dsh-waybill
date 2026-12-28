// Windows 浏览器启动的 Job Object 防护启动器。
// 通过 Python -I -B 监督进程独占 Job 句柄；受控助手先加入 Job 才收到启动许可。
// 收尾凭证必须与监督器 close 事件、信号和预期退出码一致；无凭证或崩溃均拒绝成功。
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const 模块目录 = dirname(fileURLToPath(import.meta.url));
const 默认监督脚本 = join(模块目录, "浏览器Job监督.py");

export function 创建作业防护启动器(选项 = {}) {
  const Python = 选项.python ?? process.env.DSH_TEST_PYTHON ?? "python";
  const 监督脚本 = 选项.监督脚本 ?? 默认监督脚本;
  const 释放超时Ms = 选项.释放超时Ms ?? 5000;
  const 夹具超时Ms = 选项.夹具超时Ms ?? 5000;
  const 轮次 = 选项.轮次 ?? null;
  const 额外环境 = 选项.额外环境 ?? null;
  const 记录们 = new WeakMap();

  function 受保护spawn(路径, 参数) {
    if (process.platform !== "win32") {
      throw new Error("作业对象保护仅支持 Windows，拒绝裸启动");
    }
    if (typeof 路径 !== "string" || 路径.length === 0) {
      throw new Error("缺少受保护目标路径，拒绝裸启动");
    }
    const token = randomBytes(16).toString("hex");
    const 环境 = 额外环境 ? { ...process.env, ...额外环境 } : process.env;
    const child = spawn(Python, ["-I", "-B", 监督脚本], {
      stdio: ["pipe", "pipe", "pipe"],
      // 脱离 Node/libuv 的随父结束作业。父端断开时，监督器须能完成自己的 Job 与目录收尾。
      detached: true, windowsHide: true,
      env: 环境,
    });

    const state = {
      child, token, buffer: "", proofSettled: false, closedProof: null,
      pendingClosed: null, proofError: null, 已接管: false, resolve: null, reject: null,
      round: 轮次, fixtureSettled: false, fixtureError: null, fixturePromise: null,
      fixtureResolve: null, fixtureReject: null,
    };
    state.proofPromise = new Promise((resolve, reject) => {
      state.resolve = resolve;
      state.reject = reject;
    });
    state.proofPromise.catch(() => {});

    state.夹具失败 = (错误) => {
      if (state.fixtureSettled) return;
      state.fixtureSettled = true;
      state.fixtureError = 错误;
      if (state.fixtureReject) {
        const 拒绝 = state.fixtureReject;
        state.fixtureResolve = null;
        state.fixtureReject = null;
        拒绝(错误);
      }
    };
    const 结束失败 = (错误) => {
      state.夹具失败(错误);
      if (state.proofSettled) return;
      state.proofSettled = true;
      state.proofError = 错误;
      state.reject(错误);
    };
    const 结束成功 = (凭证) => {
      if (state.proofSettled) return;
      if (!state.fixtureSettled) state.夹具失败(new Error("监督器已结束但未收到夹具目录凭证"));
      state.proofSettled = true;
      state.closedProof = 凭证;
      state.resolve(凭证);
    };
    const 处理输出 = (块) => {
      state.buffer += String(块);
      if (state.buffer.length > 65536) state.buffer = state.buffer.slice(-32768);
      const 前缀 = "WBJOB:" + token + ":";
      for (;;) {
        const 换行 = state.buffer.indexOf("\n");
        if (换行 < 0) break;
        const 行 = state.buffer.slice(0, 换行).replace(/\r$/, "");
        state.buffer = state.buffer.slice(换行 + 1);
        if (!行.startsWith(前缀)) continue;
        let 消息;
        try { 消息 = JSON.parse(行.slice(前缀.length)); } catch (e) { continue; }
        if (!消息 || typeof 消息 !== "object") continue;
        if (消息.event === "closed") {
          if (消息.protocol !== 1 || 消息.active !== 0 ||
              !Number.isInteger(消息.supervisorExit) || 消息.supervisorExit < 0) {
            结束失败(new Error("作业监督器返回无效收尾凭证"));
          } else if (state.round && (消息.roundId !== state.round.roundId ||
              消息.roundRemoved !== true || 消息.activeRemoved !== true)) {
            结束失败(new Error("作业收尾凭证未确认轮次目录已回收"));
          } else if (state.pendingClosed) {
            结束失败(new Error("作业监督器返回重复收尾凭证"));
          } else {
            // 先暂存，必须等监督器 close 事件核对信号与实际退出码。
            state.pendingClosed = 消息;
          }
        } else if (消息.event === "fixtures-ready") {
          if (state.round && 消息.roundId !== state.round.roundId) {
            state.夹具失败(new Error("夹具目录凭证的轮次编号不符"));
          } else if (!state.fixtureSettled) {
            state.fixtureSettled = true;
            if (state.fixtureResolve) {
              const 解决 = state.fixtureResolve;
              state.fixtureResolve = null;
              state.fixtureReject = null;
              解决();
            }
          }
        } else if (消息.event === "protection-error") {
          结束失败(new Error("作业防护不可用：" + String(消息.reason || "未知原因")));
        } else if (消息.event === "error") {
          结束失败(new Error("作业监督器错误：" + String(消息.reason || "未知原因")));
        } else if (消息.event === "aborted") {
          结束失败(new Error("父进程管道断开，作业已中止"));
        }
      }
    };
    child.stderr.on("data", 处理输出);
    child.once("error", (错误) => 结束失败(new Error("作业监督器启动失败：" + String(错误.message || 错误))));
    child.once("close", (码, 信号) => {
      if (state.proofSettled) return;
      if (!state.pendingClosed) {
        结束失败(new Error("作业监督器已退出但无有效收尾凭证 code=" + 码 + " signal=" + 信号));
        return;
      }
      if (信号 !== null && 信号 !== undefined) {
        结束失败(new Error("作业监督器被信号终止：" + 信号));
        return;
      }
      if (码 !== state.pendingClosed.supervisorExit) {
        结束失败(new Error("作业监督器退出状态与收尾凭证不符：code=" + 码 +
          " expected=" + state.pendingClosed.supervisorExit));
        return;
      }
      结束成功(state.pendingClosed);
    });
    child.stdin.on("error", () => {});
    try {
      // 保持 stdin 打开：父进程异常退出时，监督器会读到管道断开并只收本作业。
      const 启动配置 = { token, path: 路径, args: Array.isArray(参数) ? 参数 : [] };
      if (轮次) 启动配置.round = typeof 轮次.监督配置 === "function" ? 轮次.监督配置() : {
        rootDir: 轮次.根目录, roundId: 轮次.roundId,
        fixtureDirs: 轮次.夹具子目录 || [], explicitScreenshotDir: 轮次.显式截图目录 || null,
      };
      child.stdin.write(JSON.stringify(启动配置) + "\n");
    } catch (错误) {
      child.stdin.destroy();
      结束失败(new Error("发送作业启动配置失败：" + String(错误.message || 错误)));
    }
    记录们.set(child, state);
    return child;
  }

  function 请求收尾(子进程) {
    const state = 记录们.get(子进程);
    if (!state || !子进程.stdin || 子进程.stdin.destroyed || !子进程.stdin.writable) return false;
    try {
      子进程.stdin.write(JSON.stringify({ action: "shutdown" }) + "\n");
      return true;
    } catch (e) {
      return false;
    }
  }

  function 兜底终止(子进程) {
    try {
      if (子进程 && typeof 子进程.kill === "function") 子进程.kill();
    } catch (e) {}
  }

  function 准备夹具(子进程) {
    const state = 记录们.get(子进程);
    if (!state) return Promise.reject(new Error("无效的受保护进程，无法创建夹具目录"));
    if (!state.round) return Promise.resolve();
    if (state.fixtureSettled) {
      return state.fixtureError ? Promise.reject(state.fixtureError) : Promise.resolve();
    }
    if (state.fixturePromise) return state.fixturePromise;
    if (!子进程.stdin || 子进程.stdin.destroyed || !子进程.stdin.writable) {
      const 错误 = new Error("监督器管道不可用，无法创建夹具目录");
      state.夹具失败(错误);
      return Promise.reject(错误);
    }
    let 定时 = null;
    state.fixturePromise = new Promise((resolve, reject) => {
      state.fixtureResolve = () => { if (定时) clearTimeout(定时); resolve(); };
      state.fixtureReject = (错误) => { if (定时) clearTimeout(定时); reject(错误); };
      定时 = setTimeout(() => {
         const 错误 = new Error("等待夹具目录凭证超时");
         if (!state.fixtureSettled) {
           state.夹具失败(错误);
         }
      }, 夹具超时Ms);
    });
    state.fixturePromise.catch(() => {});
    try {
      子进程.stdin.write(JSON.stringify({ action: "fixtures" }) + "\n");
    } catch (错误) {
      state.夹具失败(new Error("发送夹具目录创建请求失败：" + String(错误.message || 错误)));
    }
    return state.fixturePromise;
  }

  const 进程树 = {
    接管(子进程) {
      const state = 记录们.get(子进程);
      if (!state) throw new Error("子进程未经作业对象保护，拒绝接管");
      if (state.已接管) throw new Error("作业对象保护重复接管");
      state.已接管 = true;
      return { state };
    },
    释放(句柄) {
      const state = 句柄 && 句柄.state;
      if (!state || !state.已接管) {
        return Promise.reject(new Error("缺少已确认的作业保护句柄，拒绝清理目录"));
      }
      if (state.proofSettled) {
        return state.proofError ? Promise.reject(state.proofError) : Promise.resolve(state.closedProof);
      }
      let 定时 = null;
      const 超时 = new Promise((resolve, reject) => {
        定时 = setTimeout(() => reject(new Error("等待作业收尾凭证超时")), 释放超时Ms);
      });
      return Promise.race([state.proofPromise, 超时]).finally(() => {
        if (定时 !== null) clearTimeout(定时);
      });
    },
  };

  return { spawn: 受保护spawn, 进程树, 请求收尾, 兜底终止, 准备夹具 };
}

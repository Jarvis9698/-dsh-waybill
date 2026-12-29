// 普通模式持有接入端。安装仅经受信宿主的进程内调用，浏览器不能指定配对材料或目录。
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { 取宿主登记表 } from "./panel-host.js";
import { 首次准备身份服务, 挂载身份服务 } from "./identity-host.js";

function 要求(ok) {
  if (!ok) throw new Error("当前普通模式无法确认程序安装");
}

export async function 安装Codex接入(ctx, 请求) {
  const 安装 = 取宿主登记表(ctx)?.安装Codex;
  要求(typeof 安装 === "function");
  await 安装(请求);
}

// 仅接收受信宿主选定的解释器、独立核准的包摘要和本机确认。不得挂到浏览器或 MCP。
export async function 安装本机Codex(ctx, { 库号, python, 安装包, 摘要, 用户环境 = process.env, 本人确认 }) {
  const 原安装 = 取宿主登记表(ctx)?.安装Codex;
  要求(process.platform === "win32" && typeof 原安装 === "function");
  for (const path of [python, 安装包]) {
    要求(isAbsolute(path) && realpathSync.native(path) === path && lstatSync(path).isFile());
  }
  const file = lstatSync(安装包);
  要求(file.nlink === 1 && file.size <= 32 * 1024 * 1024 && /^[0-9a-f]{64}$/.test(摘要) &&
    createHash("sha256").update(readFileSync(安装包)).digest("hex") === 摘要);
  const env = {};
  for (const key of ["SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "TEMP", "TMP"]) env[key] = process.env[key];
  for (const key of ["LOCALAPPDATA", "USERPROFILE", "CODEX_HOME"]) env[key] = 用户环境[key];
  要求(isAbsolute(env.LOCALAPPDATA) && isAbsolute(env.CODEX_HOME ?? env.USERPROFILE));
  const 子 = spawn(python, ["-I", "-B", "-S", 安装包], {
    cwd: env.LOCALAPPDATA, env, windowsHide: true, timeout: 180000, stdio: ["pipe", "pipe", "ignore"]
  });
  const 结束 = new Promise(resolve => {
    子.once("error", () => resolve(false));
    子.once("close", code => resolve(code === 0));
  });
  子.stdin.on("error", () => 子.kill());
  const lines = createInterface({ input: 子.stdout });
  const input = lines[Symbol.asyncIterator]();
  const 发送 = data => 子.stdin.write(JSON.stringify(data) + "\n");
  async function 读() {
    const r = await input.next();
    要求(!r.done && r.value.length < 8192);
    return JSON.parse(r.value);
  }
  let 同意 = false;
  try {
    const { preview } = await 读();
    要求(preview && typeof preview.config === "string" && typeof preview.root === "string");
    if (本人确认 === undefined) 发送({ native: true, store: 库号 });
    else 发送({ approved: (await 本人确认(Object.freeze({ ...preview, store: 库号 }))) === true });
    const 许可 = await 读();
    if (许可.cancelled === true) {
      要求(await 结束);
      return { cancelled: true };
    }
    要求(许可.approved === true && 取宿主登记表(ctx)?.安装Codex === 原安装);
    同意 = true;
    let result;
    await 安装Codex接入(ctx, { 库号, 核对许可: () => 同意 && !子.killed && (子.exitCode === null || result?.installed === true),
      async 交付(描述, 提交) {
        发送(描述);
        const { record } = await 读();
        要求(提交(record));
        发送(true);
        result = await 读();
        要求(result.installed === true && typeof result.changed === "boolean" && await 结束);
      } });
    return { installed: true, changed: result.changed };
  } finally {
    同意 = false;
    lines.close();
    子.stdin.end();
    if (子.exitCode === null && !子.killed) 子.kill();
    await 结束;
  }
}

export function 托管普通身份(ctx, { parent, storeId, 仍有效, 核对管理, 核对目标, 目标简称, 同步绑定, 发送对话, 已关闭, 警告 }) {
  const 表 = 取宿主登记表(ctx);
  要求(表 && !表.安装Codex);
  let 结束 = false, api, 正在打开, 安装中, 许可;
  const 有效 = () => !结束 && 表.安装Codex === 安装 && 仍有效() === true;
  const 受信 = owner => !!owner && owner === 安装中 && 有效() && 许可() === true;
  const opts = { parent, storeId, 仍有效: 有效, 核对安装: 受信, 允许配对: 受信, 核对管理, 核对目标, 目标简称, 同步绑定, 发送对话, 警告 };
  function 有记录() {
    return !!(lstatSync(join(parent, "identity-pin.json"), { throwIfNoEntry: false }) ||
      lstatSync(join(parent, "identity-v1"), { throwIfNoEntry: false }));
  }
  async function 打开() {
    要求(有效());
    if (api) return api;
    if (!正在打开) 正在打开 = 挂载身份服务(ctx, opts).then(x => {
      if (!有效()) { x.关闭(); throw new Error("安装入口已关闭"); }
      return api = x;
    }).finally(() => { 正在打开 = null; });
    return 正在打开;
  }
  async function 安装({ 库号, 核对许可, 交付 }) {
    要求(有效() && !安装中 && 库号 === storeId && typeof 核对许可 === "function" && typeof 交付 === "function");
    const owner = 安装中 = {};
    许可 = 核对许可;
    try {
      要求(受信(owner));
      if (!有记录()) await 首次准备身份服务(opts, owner);
      const 当前 = await 打开();
      const 通道 = 当前.开始安装(owner);
      let 登记 = false;
      await 交付(通道.描述, record => {
        if (!受信(owner) || 登记) return false;
        return 登记 = 通道.提交(record);
      });
      要求(受信(owner) && 登记 && 当前.已配对());
    } finally {
      安装中 = 许可 = undefined;
    }
  }
  function 关闭() {
    if (结束) return;
    结束 = true;
    if (表.安装Codex === 安装) delete 表.安装Codex;
    api?.关闭();
  }
  ctx.effect(() => 关闭);
  表.安装Codex = 安装;
  已关闭.then(关闭, 关闭);
  // 初次进入普通模式不建身份库。只有原服务才能在重载时恢复，半成品保留给安装者核查。
  const 恢复 = async () => { if (有记录()) await 打开(); };
  const 恢复完成 = 恢复().catch(() => { if (!结束) 警告("程序接入未恢复，请核对原服务身份。"); });
  return Object.freeze({
    关闭, 恢复完成,
    已配对: () => !!api?.已配对(),
    列出(owner) {
      if (api) return api.列出(owner);
      return 有记录() ? null : [];
    },
    申请程序: (client, thread) => api?.申请程序(client, thread),
    改期: (owner, row, options) => api?.改期(owner, row, options),
    决定: (owner, row, decision, check) => api?.决定(owner, row, decision, check),
    关系有效: row => api?.关系有效(row),
    结束邀请: (owner, row, decision) => api?.结束邀请(owner, row, decision),
    占用() {
      if (api) return api.占用();
      要求(!有记录());
      return new Set();
    },
    生成: (owner, target, options) => api?.生成(owner, target, options),
    管理: (owner, id) => api?.管理(owner, id)
  });
}

// 普通模式持有接入端。安装仅经受信宿主的进程内调用，浏览器不能指定配对材料或目录。
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { 取宿主登记表 } from "./panel-host.js";
import { 首次准备身份服务, 挂载身份服务 } from "./identity-host.js";

function 要求(ok) {
  if (!ok) throw new Error("当前普通模式无法确认程序安装");
}

// 构建和运行时使用同一份固定摘要。包管理器可将只读文件硬链接到存储区。
const 配套摘要 = "8a5878c02e07c3d22864978f1b27bdc236331bcbd5afabd9a1e2e482f1198b41";
const 配套包 = fileURLToPath(new URL("./waybill-codex.pyz", import.meta.url));

// 仅供本进程中的宿主适配，不接受网页、工作区或 MCP 提供路径和许可。
export const 本机安装环境 = {
  取得() {
    const USERPROFILE = homedir();
    const LOCALAPPDATA = process.env.LOCALAPPDATA || join(USERPROFILE, "AppData", "Local");
    const python = [join(LOCALAPPDATA, "Python", "pythoncore-3.14-64", "python.exe"),
      join(LOCALAPPDATA, "Programs", "Python", "Python314", "python.exe")]
      .find(p => lstatSync(p, { throwIfNoEntry: false })?.isFile() && realpathSync.native(p) === p);
    return { python, 用户环境: { USERPROFILE, LOCALAPPDATA, CODEX_HOME: process.env.CODEX_HOME } };
  }
};

export async function 安装Codex接入(ctx, 请求) {
  const 安装 = 取宿主登记表(ctx)?.安装Codex;
  要求(typeof 安装 === "function");
  await 安装(请求);
}

// 仅接收受信宿主选定的解释器、独立核准的包摘要和本机确认。不得挂到浏览器或 MCP。
export async function 安装本机Codex(ctx, { 库号, python, 安装包, 摘要, 用户环境 = process.env, 本人确认, 修复 = false, 仍允许 = () => true }) {
  const 原安装 = 取宿主登记表(ctx)?.安装Codex;
  要求(process.platform === "win32" && typeof 原安装 === "function");
  for (const path of [python, 安装包]) {
    要求(isAbsolute(path) && realpathSync.native(path) === path && lstatSync(path).isFile());
  }
  const file = lstatSync(安装包);
  要求((file.nlink === 1 || (安装包 === 配套包 && 摘要 === 配套摘要)) &&
    file.size <= 32 * 1024 * 1024 && /^[0-9a-f]{64}$/.test(摘要) &&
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
    要求(仍允许() === true);
    要求(!修复 || preview.existing === true);
    要求(preview.update === undefined || (preview.update === true && 修复));
    if (本人确认 === undefined) 发送({ native: true, store: 库号, repair: 修复 });
    else 发送({ repair: 修复, approved: (await 本人确认(Object.freeze({ ...preview, store: 库号 }))) === true });
    const 许可 = await 读();
    if (许可.cancelled === true) {
      要求(await 结束);
      return { cancelled: true };
    }
    要求(许可.approved === true && 取宿主登记表(ctx)?.安装Codex === 原安装);
    同意 = true;
    let result;
    await 安装Codex接入(ctx, { 库号, 核对许可: () => 同意 && 仍允许() === true && !子.killed && (子.exitCode === null || result?.installed === true),
      async 交付(描述, 提交, 是原程序) {
        发送(描述);
        const { record } = await 读();
        // 先允许已核准的安装器写本机入口。确认它成功退出后才让服务接受申请。
        // 若配置并发变化，保留原程序登记材料供重试，面板不能提前显示已配对。
        要求(record?.program === "codex" && record.service === 描述.service.service &&
          仍允许() === true && 取宿主登记表(ctx)?.安装Codex === 原安装);
        要求(是原程序(record));
        发送(true);
        result = await 读();
        要求(result.installed === true && typeof result.changed === "boolean" && await 结束);
        要求((result.updated === true) === (preview.update === true));
        要求(提交(record));
      } });
    return { installed: true, changed: result.changed, ...(result.updated === true && { updated: true }) };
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
  let 结束 = false, api, 正在打开, 安装中, 许可, 正在确认 = false;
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
      const 已登记 = 当前.已配对();
      const 可继续 = record => 受信(owner) && (已登记 ? 通道.是原程序(record) : !当前.已配对());
      let 登记 = false;
      await 交付(通道.描述, record => {
        if (登记 || !可继续(record)) return false;
        return 登记 = 已登记 || 通道.提交(record);
      }, 可继续);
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
  async function 请求安装(owner, 在线, 修复) {
    const 仍允许 = () => 有效() && 核对管理(owner) === true && 在线() === true;
    if (正在确认 || 安装中 || !仍允许() || 修复 !== !!api?.已配对()) return { ok: false, reason: "unavailable" };
    正在确认 = true;
    try {
      if (process.platform !== "win32") return { ok: false, reason: "platform" };
      if (!lstatSync(配套包, { throwIfNoEntry: false })?.isFile()) return { ok: false, reason: "package" };
      const env = 本机安装环境.取得();
      if (!env.python) return { ok: false, reason: "python" };
      // 与安装器使用同一用户目录。仅在启动前确认目录缺失，缺少 config.toml 仍可正常安装。
      const { CODEX_HOME, USERPROFILE } = env.用户环境;
      const 目录 = CODEX_HOME ?? join(USERPROFILE, ".codex");
      if (/^[a-z]:[\\/]/i.test(目录) && !目录.split(/[\\/]/).includes("..") &&
          !lstatSync(目录, { throwIfNoEntry: false })) return { ok: false, reason: "codex_home_missing" };
      const r = await 安装本机Codex(ctx, { ...env, 库号: storeId, 安装包: 配套包, 摘要: 配套摘要, 修复, 仍允许 });
      if (r.cancelled) return { ok: true, status: "cancelled" };
      要求(仍允许() && r.installed && api?.已配对());
      if (r.updated) return { ok: true, status: r.changed ? "updated_repaired" : "updated" };
      return { ok: true, status: 修复 ? (r.changed ? "repaired" : "verified") : "configured" };
    } catch {
      return { ok: false, reason: "install_unknown" };
    } finally { 正在确认 = false; }
  }
  return Object.freeze({
    关闭, 恢复完成, 请求安装,
    已配对: () => !!api?.已配对(),
    核实次数: rows => api?.核实次数(rows) ?? new Map(),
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

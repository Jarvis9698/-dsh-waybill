// 0.8 普通模式的宿主组件。只有受信安装流程可以首次准备或登记程序。
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { 原子写文件 } from "./atomic.js";
import { 服务身份, 取本机监听端口 } from "./panel-host.js";
import { 首次创建服务身份, 打开服务身份 } from "./service-identity.js";

const 路径 = "/waybill/identity";
const 任务路径 = "/waybill/task";
const 要求 = ok => { if (!ok) throw new Error("身份服务未就绪，请核对原配对和宿主状态"); };
const 固定文件 = parent => join(parent, "identity-pin.json");

function 读固定记录(parent, storeId) {
  const file = 固定文件(parent);
  const s = lstatSync(file);
  要求(s.isFile() && s.nlink === 1 && s.size <= 1024 && realpathSync.native(file) === file);
  const raw = readFileSync(file, "utf8");
  const { service, serverKey } = JSON.parse(raw);
  要求(raw === JSON.stringify({ storeId, service, serverKey }));
  return { service, serverKey };
}

// 申请端无权调用。准备后关库，后续每次启动都走同一条重开路径。
export async function 首次准备身份服务(选项, owner) {
  const { parent, storeId, 核对安装 } = 选项;
  const file = 固定文件(parent);
  要求(核对安装(owner) === true && !lstatSync(file, { throwIfNoEntry: false }));
  const api = await 首次创建服务身份(选项);
  try {
    要求(原子写文件(file, JSON.stringify({ storeId, ...api.描述 }),
      () => 核对安装(owner) === true, { 不覆盖: true }).ok);
  } finally {
    api.关闭();
  }
}

function 回应(res, code, value = null) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
  res.end(JSON.stringify(value));
}

const 允许头 = new Set(["host", "content-length", "content-type", "accept-encoding", "connection"]);
async function 处理(req, res, port, 在位, api, 发送对话) {
  try {
    if (!在位()) return 回应(res, 503);
    const h = req.headers, s = req.socket;
    if (req.url !== (发送对话 ? 任务路径 : 路径) || req.method !== "POST" || h.host !== "127.0.0.1:" + port ||
        s.localAddress !== "127.0.0.1" || s.remoteAddress !== "127.0.0.1" || s.localPort !== port ||
        h["content-type"] !== "application/json" || Object.keys(h).some(k => !允许头.has(k)) ||
        req.rawHeaders.length !== 2 * Object.keys(h).length) return 回应(res, 403);
    const size = Number(h["content-length"]);
    if (!Number.isInteger(size) || size <= 0 || size > (发送对话 ? 24576 : 4096)) return 回应(res, 400);
    const data = Buffer.alloc(size);
    let n = 0;
    req.setTimeout(5000, () => req.destroy());
    for await (const bytes of req) {
      if (n + bytes.length > size) return 回应(res, 400);
      n += bytes.copy(data, n);
    }
    if (n !== size || !req.complete || res.destroyed || !在位()) return 回应(res, 503);
    const msg = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
    const 连接 = new AbortController();
    let result = 发送对话 ? api.处理任务(msg, 发送对话, 在位, 连接.signal) : api.交换(msg);
    if (result instanceof Promise) {
      const 断开 = () => 连接.abort();
      res.once("close", 断开);
      res.setTimeout(25000, () => res.destroy());
      try {
        const 取结果 = await result;
        if (res.destroyed || !在位()) return 回应(res, 503);
        result = 取结果();
      } finally { res.off("close", 断开); }
    }
    if (!在位()) return 回应(res, 503);
    return 回应(res, result ? 200 : 400, result);
  } catch {
    回应(res, 400);
  }
}

// 由普通模式在 webServer 注入作用域内调用。公开路由只接收服务核对和申请证明。
export async function 挂载身份服务(ctx, 选项) {
  const { parent, storeId, 核对安装, 仍有效 } = 选项;
  const web = ctx.get("webServer"), port = 取本机监听端口(web);
  const pin = 读固定记录(parent, storeId);
  const dir = join(parent, "identity-v1"), runtime = join(dir, "runtime.json");
  let 关闭中 = false, 就绪 = false, 撤销, 撤销任务, api, 定时;
  function 更新保护(rows) {
    选项.同步绑定(rows);
    clearTimeout(定时);
    const end = rows.reduce((t, x) => Math.min(t, x.binding_until ?? Infinity), Infinity);
    if (!Number.isFinite(end)) return;
    定时 = setTimeout(() => {
      if (!在位()) return;
      try { api.恢复保护(更新保护); }
      catch { 选项.警告?.("绑定到期记录未能保存，请核对原服务。"); }
    }, Math.min(2147483647, Math.max(1, end - Date.now())));
    定时.unref();
  }
  function 有效() {
    try {
      if (关闭中 || 仍有效() !== true || 服务身份(ctx.get("webServer")) !== 服务身份(web) ||
          取本机监听端口(web) !== port || realpathSync.native(dir) !== dir) return false;
      const now = 读固定记录(parent, storeId);
      return now.service === pin.service && now.serverKey === pin.serverKey;
    } catch {
      return false;
    }
  }
  const 在位 = () => 就绪 && 有效();
  function 关闭() {
    关闭中 = true;
    clearTimeout(定时);
    就绪 = false;
    const off = 撤销;
    撤销 = undefined;
    const offTask = 撤销任务;
    撤销任务 = undefined;
    api?.结束等待();
    try { offTask?.(); } finally { try { off?.(); } finally { api?.关闭(); } }
  }
  要求(port && 有效());
  ctx.effect(() => 关闭);
  try {
    api = await 打开服务身份(选项, pin);
    要求(有效());
    if (选项.同步绑定) api.恢复保护(更新保护);
    撤销 = web.register({
      kind: "exact", path: 路径, auth: "anonymous",
      handler: (req, res) => 处理(req, res, port, 在位, api)
    });
    要求(typeof 撤销 === "function");
    if (选项.发送对话) {
      撤销任务 = web.register({
        kind: "exact", path: 任务路径, auth: "anonymous",
        handler: (req, res) => 处理(req, res, port, 在位, api, 选项.发送对话)
      });
      要求(typeof 撤销任务 === "function");
    }
    // 客户端只在业务调用时读取。旧地址即使仍有监听者，也必须通过原公钥验证。
    const text = JSON.stringify({ service: pin.service, port });
    要求(原子写文件(runtime, text, () => {
      if (!有效()) return false;
      const s = lstatSync(runtime, { throwIfNoEntry: false });
      return !s || (s.isFile() && s.nlink === 1 && realpathSync.native(runtime) === runtime);
    }).ok);
    就绪 = true;
    return Object.freeze({
      // 仅受信安装者持有一次性提交函数。公开描述既不能配对，也不能申请。
      开始安装(owner) {
        要求(在位() && 核对安装(owner) === true);
        let 已交付 = false;
        return Object.freeze({
          描述: Object.freeze({ service: api.描述, runtime }),
          是原程序: record => 在位() && 核对安装(owner) === true && api.是原程序(record),
          提交(record) {
            if (已交付) return false;
            已交付 = true;
            return 在位() && 核对安装(owner) === true && record?.program === "codex" && api.配对(owner, record);
          }
        });
      },
      已配对() { return 在位() && api.已配对(); },
      // 仅供宿主任务处理器调用，不挂到公开身份路由，不向客户端序列化内部许可。
      开始任务(msg) { return 在位() ? api.开始任务(msg) : null; },
      核对任务(msg, task) {
        const 许可 = 在位() && api.核对任务(msg, task);
        if (!许可 || !在位()) return null;
        let 有效 = true;
        return Object.freeze({ ...许可, 复核: () => 有效 = 有效 && 在位() && 许可.复核() && 在位() });
      },
      占用() { 要求(在位()); return api.占用(); },
      列出(owner) { return 在位() ? api.列出(owner) : null; },
      核实次数(rows) { return 在位() ? api.核实次数(rows) : new Map(); },
      申请程序(client, thread) { return 在位() ? api.申请程序(client, thread) : undefined; },
      改期(owner, row, options) { return 在位() ? api.改期(owner, row, options) : null; },
      决定(owner, row, decision, check) {
        return 在位() ? api.决定(owner, row, decision, () => 在位() && check()) : null;
      },
      关系有效(row) { return 在位() && api.关系有效(row); },
      结束邀请(owner, row, decision) {
        if (!在位() || !["cancel", "reject"].includes(decision)) return null;
        return api.管理(owner, row.inviteId, decision, row.requestId, row);
      },
      生成(owner, target, options) { return 在位() && api.已配对() ? api.生成(owner, target, options) : null; },
      管理(owner, invite) { return 在位() ? api.管理(owner, invite) : null; },
      关闭
    });
  } catch (e) {
    关闭();
    throw e;
  }
}

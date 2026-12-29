// 普通模式持有接入端。安装仅经受信宿主的进程内调用，浏览器不能指定配对材料或目录。
import { lstatSync } from "node:fs";
import { join } from "node:path";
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

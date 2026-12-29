// 隔离 Cordis 与 DSH WebServer。仅以父进程模拟已获准的安装者与管理者。
import { createInterface } from "node:readline";
import { readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as 等待 } from "node:timers/promises";
import { 首次准备身份服务, 挂载身份服务 } from "../lib/identity-host.js";

if (basename(process.argv[1]) !== "identity.mjs") throw new Error("限临时夹具");
const cfg = JSON.parse(readFileSync("fixture-host.json", "utf8"));
const owner = {}, installer = {};
let 保护 = new Set();
const 选项 = {
  同步绑定: rows => { 保护 = new Set(rows.map(x => x.target)); },
  parent: realpathSync.native("."), storeId: cfg.storeId,
  目标简称: () => "隔离测试",
  核对安装: x => x === installer, 允许配对: x => x === installer, 核对管理: x => x === owner, 仍有效: () => true,
  核对目标: x => ["fixture", "fixture-b", "fixture-fork"].includes(x.sessionId) && x.createdAt === 1 && x.revision === 1
};
const 加载 = name => import(pathToFileURL(join(process.env.DSH_RUNTIME_NODE_MODULES, "@deepseek-ai", name, "lib/index.js")).href);
const { Context } = await 加载("cordis");
const { WebServer } = await 加载("dsh-host-webserver");
const ctx = new Context();
try {
  if (process.argv[2] === "create") await 首次准备身份服务(选项, installer);
  ctx.plugin(WebServer, { host: "127.0.0.1", port: 0 });
  for (let i = 0; i < 300 && !ctx.get("webServer")?.port; i++) await 等待(10);
  const api = await 挂载身份服务(ctx, 选项);
  const install = process.argv[2] === "create" ? api.开始安装(installer) : null;
  console.log(JSON.stringify(install?.描述 ?? { ready: true }));
  for await (const line of createInterface({ input: process.stdin })) {
    const msg = JSON.parse(line);
    let out;
    if (msg.op === "pair") out = install.提交(msg.record);
    else if (msg.op === "issue") out = api.生成(owner, { sessionId: msg.target ?? "fixture", createdAt: 1, revision: 1 });
    else if (msg.op === "view") out = api.管理(owner, msg.inviteId);
    else if (msg.op === "approve" || msg.op === "revoke") {
      const row = api.列出(owner).find(x => x.inviteId === msg.inviteId);
      out = api.决定(owner, row, msg.op, () => true);
    } else if (msg.op === "protected") out = 保护.has("fixture");
    else throw new Error("未知夹具操作");
    console.log(JSON.stringify(out));
  }
} finally {
  await ctx.fiber.dispose();
}

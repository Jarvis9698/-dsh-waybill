// 两条解包路径共用真实会话、工作区服务和独立 Python 客户端。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export async function 加载会话(ctx, 树, agent, id, 加载, 等服务) {
  const { SessionDataService, ArraySessionData } = await 加载("dsh-session-data");
  const { DomainFacility } = await 加载("dsh-storage-domain");
  const unit = { loadAll: async () => ({ global: null, tables: {} }),
    async setGlobal() {}, async putRecord() {}, async deleteRecord() {}, async close() {} };
  ctx.provide("storage", { backend: { get: () => ({ kv: { open: async () => unit } }) } });
  ctx.provide("storageDomain", new DomainFacility(ctx, { backend: "memory" }));
  ctx.provide("fs", {});
  ctx.provide("sessionPersistence", { list: async () => [] });
  ctx.provide("systemPrompt", { tools() {}, section() {}, getSectionOrder: () => 0 });
  ctx.provide("sessionController", { resolveAgent: async key => key === id ? { agent } : { error: "wrong target" } });
  ctx.plugin((await 加载("dsh-tools")).ToolsService);
  ctx.plugin(SessionDataService);
  for (const 名 of ["session-store", "session-projection", "session-query", "working-directory", "workspace"]) {
    ctx.plugin((await 加载("dsh-" + 名)).default, 名 === "working-directory" ? { defaultDirectory: 树 } : {});
  }
  for (const 名 of ["tools", "sessions", "sessionQuery", "workingDirectory", "workspaceRegistry"]) await 等服务(ctx, 名);
  const store = ctx.get("sessions");
  const data = new ArraySessionData({ header: { id, cwd: 树, createdAt: 100 }, inheritedEventCount: 0, events: [] }, ctx.get("sessionData"));
  agent.session = store.prepare(data, { mode: "create" });
  store.enter(agent.session);
  store.announce(agent.session);
  const 停写 = ctx.on("session/flush", s => assert.equal(s, agent.session));
  const 项目 = await ctx.get("workspaceRegistry").create(树);
  await 项目.attachSession(id);
  return 停写;
}

// 按客户端每行 JSON 加一个 LF 计字节。只传入本次创建的端口与目录，绑定码只走标准输入。
export function 客户端(t, origin, 目录) {
  const 包内 = 路径 => new URL("../" + 路径, import.meta.url);
  const 脚本 = fileURLToPath(包内("client/it_master.py"));
  // 与本轮独立核对过的配套单文件对应。脚本更新时需复审来源和摘要。
  assert.equal(createHash("sha256").update(readFileSync(脚本)).digest("hex"),
    "d9c55e1d75acad1ef3be684aac878a2d26c1d51001fc97217752a9744a35f1f2");
  const env = { ...process.env, DSH_WAYBILL_CLIENT: 脚本, DSH_WAYBILL_PORT: new URL(origin).port, DSH_WAYBILL_PROFILE: 目录 };
  function 运行(op, args = []) {
    const p = spawn("python", ["-I", "-B", env.DSH_WAYBILL_CLIENT, op, "--json", ...args], {
      env, cwd: 包内("client/"), windowsHide: true, stdio: ["pipe", "pipe", "ignore"], signal: t.signal,
    });
    p.stdin.on("error", () => p.kill());
    return p;
  }
  async function 单次(op, id, 消息, 预期 = 0) {
    const p = 运行(op, id ? [id] : []);
    const 输出 = [];
    p.stdout.on("data", b => 输出.push(b));
    const 退出 = new Promise((resolve, reject) => { p.once("close", resolve); p.once("error", reject); });
    p.stdin.end(消息 ? JSON.stringify(消息) + "\n" : "");
    assert.equal(await 退出, 预期, op);
    return JSON.parse(Buffer.concat(输出).toString("utf8"));
  }
  async function 临时() {
    const p = 运行("binding-session");
    t.after(() => p.kill());
    p.once("error", err => p.stdout.destroy(err));
    const 行 = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
    async function 收发(消息) {
      if (消息) p.stdin.write(JSON.stringify(消息) + "\n");
      const r = await 行.next();
      assert.ok(!r.done);
      return { 内容: JSON.parse(r.value), 字节: Buffer.byteLength(r.value) + 1 };
    }
    const 初始 = (await 收发()).内容;
    assert.equal(初始.state, "ready");
    return { 收发, clientId: 初始.clientId };
  }
  return { 单次, 临时 };
}

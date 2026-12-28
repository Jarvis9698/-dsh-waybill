// 临时宿主。只有父进程的标准输入能调用管理方法，回环接口仅接受两阶段持有证明。
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { 首次创建服务身份, 打开服务身份 } from "../lib/service-identity.js";

if (basename(process.argv[1]) !== "identity.mjs") throw new Error("限临时夹具");
const cfg = JSON.parse(readFileSync("fixture-host.json", "utf8"));
const owner = {};
const 选项 = {
  parent: realpathSync.native("."), storeId: cfg.storeId,
  允许配对: x => x === owner, 核对管理: x => x === owner,
  核对目标: x => ["fixture", "fixture-b", "fixture-fork"].includes(x.sessionId) && x.createdAt === 1 && x.revision === 1
};
const api = await (process.argv[2] === "create" ? 首次创建服务身份(选项) : 打开服务身份(选项, cfg.pin));
const server = createServer(async (req, res) => {
  try {
    if (req.method !== "POST" || req.url !== "/waybill/identity" || req.headers.origin ||
        req.headers["content-type"] !== "application/json") throw new Error();
    const chunks = [];
    let n = 0;
    for await (const chunk of req) {
      if ((n += chunk.length) > 4096) throw new Error();
      chunks.push(chunk);
    }
    const result = api.交换(JSON.parse(Buffer.concat(chunks)));
    res.end(JSON.stringify(result));
  } catch {
    res.writeHead(400).end("null");
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
console.log(JSON.stringify({ port: server.address().port, service: api.描述 }));
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const msg = JSON.parse(line);
    let out;
    if (msg.op === "pair") out = api.配对(owner, msg.record);
    else if (msg.op === "issue") out = api.生成(owner, { sessionId: msg.target ?? "fixture", createdAt: 1, revision: 1 });
    else if (msg.op === "view") out = api.管理(owner, msg.inviteId);
    else throw new Error("未知夹具操作");
    console.log(JSON.stringify(out));
  }
} finally {
  server.close();
  server.closeAllConnections();
  api.关闭();
}

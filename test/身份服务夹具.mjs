// 临时宿主。只有父进程的标准输入能调用管理方法，回环接口仅接受两阶段持有证明。
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { 创建身份入口 } from "../lib/client-identity.js";

const db = new DatabaseSync(":memory:");
const owner = {};
const api = 创建身份入口({
  db, service: randomUUID(), 服务私钥: generateKeyPairSync("ed25519").privateKey,
  允许配对: x => x === owner, 核对管理: x => x === owner,
  核对目标: x => x.sessionId === "fixture" && x.createdAt === 1 && x.revision === 1
});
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
    else if (msg.op === "issue") out = api.生成(owner, { sessionId: "fixture", createdAt: 1, revision: 1 });
    else if (msg.op === "view") out = api.管理(owner, msg.inviteId);
    else if (msg.op === "count") out = db.prepare("SELECT count(*) AS n FROM verified_profiles").get().n;
    else throw new Error("未知夹具操作");
    console.log(JSON.stringify(out));
  }
} finally {
  server.close();
  server.closeAllConnections();
  db.close();
}

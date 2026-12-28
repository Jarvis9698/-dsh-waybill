// 仅在验证Codex邀请.py 创建的空目录中运行。以受控测试对象代替生产配对和宿主管理。
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { 创建公开邀请服务 } from "../lib/public-invitations.js";

const 入 = JSON.parse(readFileSync(0, "utf8"));
const owner = {}, peer = {};
const db = new DatabaseSync("fixture.sqlite");
try {
  db.exec("PRAGMA busy_timeout=3000");
  const s = 创建公开邀请服务({
    db, 核对管理: who => who === owner,
    核对目标: x => x.sessionId === "fixture" && x.createdAt === 1 && x.revision === 1,
    验证申请方: who => who === peer ? 入.fixtureClient : null
  });
  let out;
  if (入.action === "issue") out = s.生成(owner, { sessionId: "fixture", createdAt: 1, revision: 1 });
  else if (入.action === "view") out = s.管理(owner, 入.inviteId);
  else if (入.action === "submit") out = s.处理(peer, 入.request);
  else throw new Error("未知夹具操作");
  console.log(JSON.stringify(out));
} finally {
  db.close();
}

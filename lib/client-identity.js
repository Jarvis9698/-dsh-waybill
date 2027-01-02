/** 每个受信服务独立一库。安装配对走管理通道，运行期只开放 begin / finish。 */
import { createHash, createPublicKey, randomBytes, sign, verify } from "node:crypto";
import { 创建公开邀请服务 } from "./public-invitations.js";
import { 封存答复, 答复分页 } from "./panel-dialog.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const 任务号 = /^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const 列表扩展号 = /^WB4:list:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const 明细后缀 = Buffer.from("WB4:detail", "ascii");
const 事件后缀 = Buffer.from("WB4:events", "ascii");
const 事件码 = new Set(["registered", "binding_busy", "attempted", "delivered", "claimed", "claim_failed",
  "completed", "failed", "interrupted", "timeout", "expired_unclaimed", "not_sent", "needs_review", "settle_failed"]);
const 事件上限 = 128, 每单事件上限 = 8, 事件时效 = 24 * 60 * 60 * 1000;
const 对话号 = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const 编码 = (用途, ...字段) => Buffer.from(JSON.stringify(["waybill-id-v2", 用途, ...字段]));
const 格式 = (x, re) => typeof x === "string" && re.test(x);
const 导出 = key => key.export({ format: "der", type: "spki" }).toString("hex");
function 公钥(hex) {
  if (!格式(hex, /^[0-9a-f]{88}$/)) throw new Error("无效公钥");
  const key = createPublicKey({ key: Buffer.from(hex, "hex"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519" || 导出(key) !== hex) throw new Error("无效公钥");
  return key;
}
function 验证(key, sig, data) {
  return 格式(sig, /^[0-9a-f]{128}$/) && verify(null, data, key, Buffer.from(sig, "hex"));
}

export function 创建身份入口({ db, service, 服务私钥, 允许配对, 核对管理, 核对目标, 目标简称, 时钟 = Date.now }) {
  if (!格式(service, uuid) || 服务私钥?.type !== "private" || 服务私钥.asymmetricKeyType !== "ed25519" ||
      typeof 允许配对 !== "function") throw new Error("缺少受信安装入口");
  const serverKey = 导出(createPublicKey(服务私钥));
  const 签名 = data => sign(null, data, 服务私钥).toString("hex");
  const 来源一致 = (threadId, source) => 格式(threadId, 对话号) &&
    createHash("sha256").update(编码("source", service, "codex", threadId)).digest("hex") === source;
  db.exec(`
    CREATE TABLE IF NOT EXISTS identity_service (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), service TEXT NOT NULL, public TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS paired_programs (
      id TEXT PRIMARY KEY, program TEXT NOT NULL UNIQUE, public TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1
    ) STRICT;
    CREATE TABLE IF NOT EXISTS verified_profiles (
      client TEXT PRIMARY KEY, installation TEXT NOT NULL, source TEXT NOT NULL, public TEXT NOT NULL UNIQUE,
      active INTEGER NOT NULL DEFAULT 1, UNIQUE(installation,source)
    ) STRICT;
  `);
  if (db.prepare("PRAGMA table_info(paired_programs)").all().map(x => x.name).join(",") !== "id,program,public,active") {
    throw new Error("程序配对库版本不符");
  }
  db.prepare(`INSERT INTO identity_service SELECT 1,?,?
    WHERE NOT EXISTS(SELECT 1 FROM paired_programs) AND NOT EXISTS(SELECT 1 FROM verified_profiles)
    ON CONFLICT DO NOTHING`).run(service, serverKey);
  const 根 = db.prepare("SELECT * FROM identity_service WHERE singleton=1").get();
  if (!根 || 根.service !== service || 根.public !== serverKey) throw new Error("服务身份变化");
  const 程序 = db.prepare("SELECT * FROM paired_programs WHERE id=? AND active=1");
  const 档案 = db.prepare("SELECT * FROM verified_profiles WHERE installation=? AND source=?");
  const 挑战 = new Map();

  function 配对(owner, 登记) {
    if (!登记 || Object.keys(登记).sort().join(",") !== "installation,program,programKey,service") return false;
    const { installation, program, programKey } = 登记;
    if (登记.service !== service || !格式(installation, uuid) ||
        !格式(program, /^[a-z][a-z0-9-]{0,31}$/)) return false;
    if (允许配对(owner, Object.freeze({ service, installation, program, programKey })) !== true) return false;
    公钥(programKey);
    db.prepare("INSERT INTO paired_programs(id,program,public) VALUES(?,?,?) ON CONFLICT DO NOTHING")
      .run(installation, program, programKey);
    const orig = 程序.get(installation);
    return !!orig && orig.program === program && orig.public === programKey;
  }

  function 开始({ header, signature }, 任务 = false) {
    if (!Array.isArray(header) || header.length !== 9) return null;
    const [sid, iid, source, client, key, op, ref, request, salt] = header;
    if (sid !== service || !格式(iid, uuid) || !格式(source, digest) || !格式(client, uuid) ||
        !格式(key, /^[0-9a-f]{88}$/) || !格式(salt, /^[0-9a-f]{32}$/)) return null;
    if (任务) {
      // 任务通道将完整请求的摘要纳入两次签名。管理与申请入口均不接受任务。
      if (!["dispatch", "status", "reply"].includes(op) || !格式(ref, uuid) || !格式(request, digest)) return null;
    } else if ((!格式(request, uuid) && !(op === "list" && 格式(request, 列表扩展号))) ||
        (op === "list" ? ref !== "" && !格式(ref, uuid) :
          !["apply", "check"].includes(op) || !格式(ref, /^WB-[0-9a-f]{32}$/))) return null;
    const now = 时钟();
    for (const [id, x] of 挑战) if (x.deadline <= now) 挑战.delete(id);
    if (挑战.size >= 256) return null;
    const program = 程序.get(iid);
    if (!program || !验证(公钥(program.public), signature, 编码("begin", ...header))) return null;
    const nonce = randomBytes(32).toString("hex"), deadline = now + 30_000;
    const revision = 任务 ? 邀请.任务修订(client, ref) : undefined;
    挑战.set(nonce, { header: Object.freeze([...header]), deadline, programKey: program.public, key: 公钥(key), 任务, revision });
    return { nonce, deadline, signature: 签名(编码("challenge", ...header, nonce, deadline)) };
  }

  // 验证和首次登记都在邀请服务的写事务内完成，撤销与换钥必须重新走管理流程。
  function 验证申请方(peer, req) {
    const [, iid, source, client, key, op, ref, request] = peer.header;
    if (peer.deadline <= 时钟() || 程序.get(iid)?.public !== peer.programKey ||
        op !== req.op || ref !== (req.ref ?? req.inviteId) || request !== req.requestId) return null;
    if (op === "apply") {
      db.prepare("INSERT INTO verified_profiles(client,installation,source,public) VALUES(?,?,?,?) ON CONFLICT DO NOTHING")
        .run(client, iid, source, key);
    }
    const row = 档案.get(iid, source);
    return row?.active === 1 && row.client === client && row.public === key ? client : null;
  }
  const 来源档案 = db.prepare(`SELECT p.program,p.id,p.public AS programKey,v.source,v.public AS profileKey FROM verified_profiles v
    JOIN paired_programs p ON p.id=v.installation WHERE v.client=? AND v.active=1 AND p.active=1`);
  function 档案印记(client, threadId) {
    const row = 来源档案.get(client);
    if (row?.program !== "codex" || (threadId !== null && !来源一致(threadId, row.source))) return;
    return createHash("sha256").update(编码("approval", service, row.id, row.programKey, row.source, client, row.profileKey)).digest("hex");
  }
  const 邀请 = 创建公开邀请服务({ db, 核对管理, 核对目标, 目标简称, 时钟, 验证申请方, 档案印记, 在途任务: 当前在途任务 });
  // 仅在服务独占重开时恢复。没有原执行实例就不能从 accepted/running 推断投递失败或成功。
  db.exec(`CREATE TABLE IF NOT EXISTS public_tasks (
    client TEXT NOT NULL, binding TEXT NOT NULL, task TEXT NOT NULL, digest TEXT NOT NULL,
    state TEXT NOT NULL, PRIMARY KEY(client,binding,task)
  ) STRICT;
  UPDATE public_tasks SET state='needs_review' WHERE state IN ('accepted','running')`);
  const 查单 = db.prepare("SELECT digest,state FROM public_tasks WHERE client=? AND binding=? AND task=?");
  const 建单 = db.prepare("INSERT INTO public_tasks VALUES(?,?,?,?,'accepted')");
  const 建拒单 = db.prepare("INSERT INTO public_tasks VALUES(?,?,?,?,'not_sent')");
  const 领取 = db.prepare("UPDATE public_tasks SET state='running' WHERE client=? AND binding=? AND task=? AND state='accepted'");
  const 计数 = db.prepare("UPDATE public_invites SET calls=calls+1 WHERE client=? AND binding_id=?");
  const 结单 = db.prepare(`UPDATE public_tasks SET state=? WHERE client=? AND binding=? AND task=?
    AND state IN ('accepted','running')`);
  const 终态 = new Set(["completed", "failed", "interrupted", "timeout", "expired_unclaimed", "not_sent", "needs_review"]);
  const 在途 = new Map(), 在途摘要 = new Map();
  // 只查本实例仍在执行的在途记录，不把结单落盘失败后残留的数据库状态当作永久在途。
  function 当前在途任务(client, bindingId) {
    const 前缀 = client + "/" + bindingId + "/";
    let 候选 = null;
    try {
      for (const [id, 阶段] of 在途) {
        if (!id.startsWith(前缀)) continue;
        if (阶段 !== "accepted" && 阶段 !== "running") return null;
        if (候选) return null;
        const taskId = id.slice(前缀.length);
        if (!格式(taskId, 任务号)) return null;
        const 摘要 = 在途摘要.get(id);
        if (typeof 摘要 !== "string") return null;
        const 记录 = 查单.get(client, bindingId, taskId);
        if (!记录 || 记录.state !== 阶段 || 记录.digest !== 摘要) return null;
        候选 = Object.freeze({ taskId, state: 阶段 });
      }
    } catch { return null; }
    return 候选;
  }
  function 本绑定在途任务(client, bindingId) {
    const 前缀 = client + "/" + bindingId + "/";
    for (const id of 在途.keys()) if (id.startsWith(前缀)) return id.slice(前缀.length);
    return null;
  }
  // 仅在本服务实例内存保留最近 128 张单的事件，每单最多 8 个去重 [事件码, UTC 毫秒] 对。
  const 事件表 = new Map();
  function 事件键(client, bindingId, taskId, 摘要) { return [client, bindingId, taskId, 摘要].join("/"); }
  function 清理过期事件(现在) {
    for (const [键, 项] of 事件表) if (现在 >= 项.开始 + 事件时效) 事件表.delete(键);
  }
  function 记事件(client, bindingId, taskId, 摘要, 码) {
    if (!事件码.has(码) || !格式(client, uuid) || !格式(bindingId, uuid) || !格式(taskId, 任务号) ||
        !格式(摘要, digest)) return;
    const 现在 = 时钟();
    if (!Number.isSafeInteger(现在) || 现在 < 0) return;
    清理过期事件(现在);
    const 键 = 事件键(client, bindingId, taskId, 摘要);
    let 项 = 事件表.get(键);
    if (!项) {
      // 过期、被挤出或服务重开后的迟到事件不得重建记录。
      if (码 !== "registered" && 码 !== "binding_busy") return;
      项 = { client, bindingId, taskId, 摘要, 开始: 现在, 事件: [] };
      事件表.set(键, 项);
      if (事件表.size > 事件上限) 事件表.delete(事件表.keys().next().value);
    } else {
      if (项.client !== client || 项.bindingId !== bindingId || 项.taskId !== taskId || 项.摘要 !== 摘要) return;
      if (现在 >= 项.开始 + 事件时效) { 事件表.delete(键); return; }
    }
    if (项.事件.some(([旧码]) => 旧码 === 码)) return;
    if (项.事件.length >= 每单事件上限) return;
    项.事件.push([码, 现在]);
  }
  function 记事件安全(client, bindingId, taskId, 摘要, 码) {
    try { 记事件(client, bindingId, taskId, 摘要, 码); } catch { /* 诊断失败完全隔离。 */ }
  }
  function 查事件(client, bindingId, taskId, 摘要) {
    try {
      if (!格式(client, uuid) || !格式(bindingId, uuid) || !格式(taskId, 任务号) || !格式(摘要, digest)) return null;
      const 现在 = 时钟();
      if (!Number.isSafeInteger(现在) || 现在 < 0) return null;
      清理过期事件(现在);
      const 项 = 事件表.get(事件键(client, bindingId, taskId, 摘要));
      if (!项 || 项.client !== client || 项.bindingId !== bindingId || 项.taskId !== taskId ||
          项.摘要 !== 摘要 || 现在 >= 项.开始 + 事件时效 || 项.事件.length === 0) return null;
      return 项.事件.map(([码, 时]) => [码, 时]);
    } catch { return null; }
  }
  // 仅在本实例内存保留最近 128 条忙拒关联：只存两单内部编号、绑定归属与核对摘要。
  const 拒绝关联 = new Map(), 拒绝上限 = 128;
  function 关联键(client, bindingId, taskId) { return [client, bindingId, taskId].join("/"); }
  function 记拒绝关联(client, bindingId, aTask, bTask, aDigest, bDigest) {
    const key = 关联键(client, bindingId, bTask);
    拒绝关联.delete(key);
    while (拒绝关联.size >= 拒绝上限) 拒绝关联.delete(拒绝关联.keys().next().value);
    拒绝关联.set(key, Object.freeze({ client, bindingId, aTask, bTask, aDigest, bDigest }));
  }
  function 忙因记录(client, bindingId, bTask) {
    const 记录 = 拒绝关联.get(关联键(client, bindingId, bTask));
    if (!记录 || 记录.client !== client || 记录.bindingId !== bindingId || 记录.bTask !== bTask ||
        记录.aTask === bTask || !格式(记录.aTask, 任务号) ||
        !格式(记录.aDigest, digest) || !格式(记录.bDigest, digest)) return null;
    const b = 查单.get(client, bindingId, bTask);
    if (!b || b.state !== "not_sent" || b.digest !== 记录.bDigest) return null;
    const a = 查单.get(client, bindingId, 记录.aTask);
    if (!a || a.digest !== 记录.aDigest) return null;
    return 记录;
  }
  // 按原档案和绑定一次汇总。已结束但无法核实是否领取的任务也可能计一次。
  // 只有本实例仍在等首次领取的 accepted 可以确认尚未领取。
  const 读领取 = db.prepare(`SELECT t.client,t.binding,
      CASE WHEN t.state='accepted' THEN t.task END AS pending, count(*) AS n
    FROM public_invites i JOIN public_tasks t ON t.client=i.client AND t.binding=i.binding_id
    WHERE i.state='approved' AND t.state NOT IN ('not_sent','expired_unclaimed')
    GROUP BY t.client,t.binding,pending`);
  // 仅在面板展示时对账，授权、改期和解绑始终使用原快照。未知次数不阻止解绑。
  function 核实次数(rows) {
    const 上限 = new Map(), 数量 = new Map();
    if (!rows.some(x => x.status === "approved")) return 数量;
    try {
      for (const { client, binding, pending, n } of 读领取.iterate()) {
        if (pending !== null && 在途.get([client, binding, pending].join("/")) === "accepted") continue;
        上限.set(binding, (上限.get(binding) ?? 0) + n);
      }
    } catch { return 数量; }
    for (const x of rows) {
      if (x.status === "approved" && x.callCount === (上限.get(x.bindingId) ?? 0)) 数量.set(x.bindingId, x.callCount);
    }
    return 数量;
  }
  // 只在本服务内存中保留最近 128 份公开答复，总正文最多 8 MiB。状态表不存正文。
  const 答复表 = new Map();
  function 保留(id, 许可, value, 在位) {
    if (!value || !在位() || !邀请.本单关系有效(许可) || !在位()) return;
    const data = 封存答复(value);
    if (!data) return;
    const { clientId, bindingId, requestDigest } = 许可;
    答复表.set(id, { clientId, bindingId, requestDigest, data });
    if (答复表.size > 128) 答复表.delete(答复表.keys().next().value);
  }
  // 一个状态请求最多阻塞 20 秒，留出重新证明身份的余量。等待者不持有 SQLite 事务。
  const 等待者 = new Set();
  function 监听终态(id, ms, 复核, signal) {
    if (signal?.aborted || 等待者.size >= 128 ||
        [...等待者].filter(x => x.id === id).length >= 8) return null;
    return new Promise(resolve => {
      const 项 = { id, 复核, 结束 };
      const timer = setTimeout(结束, ms);
      function 结束() {
        if (!等待者.delete(项)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", 结束);
        resolve();
      }
      等待者.add(项);
      signal?.addEventListener("abort", 结束, { once: true });
    });
  }
  function 恢复保护(同步) {
    if (typeof 同步 !== "function") throw new Error("缺少绑定保护");
    邀请.恢复保护(rows => {
      try { 同步(rows); }
      finally {
        // 只唤醒已经失权的调用。其他绑定的管理操作不会打断正常等待。
        for (const x of 等待者) if (!x.复核()) x.结束();
        for (const [id, x] of 答复表) if (邀请.任务修订(x.clientId, x.bindingId) === null) 答复表.delete(id);
      }
    });
  }
  const 未获准 = Symbol();
  function 处理任务(msg, 发送对话, 在位, signal) {
    if (typeof 发送对话 !== "function" || !在位()) return null;
    if (msg?.action === "begin") return 开始(msg, true);
    if (msg?.action !== "finish" || typeof msg.body !== "string") return null;
    const header = 挑战.get(msg.nonce)?.header;
    if (!header) return null;
    const [, , , client, , action, bindingId] = header;
    const body = Buffer.from(msg.body, "base64url");
    if (body.toString("base64url") !== msg.body || body.length < 36 || body.length > 36 + 16384) return null;
    const 原许可 = 完成(msg, { action, bindingId, body }, 未获准);
    if (!原许可) return null;
    // 状态只允许原号、4 字节等待毫秒数，或精确追加 ASCII WB4:detail 的专用忙因请求。
    const taskId = body.toString("latin1", 0, 36), 正文 = body.toString("utf8", 36);
    const 明细请求 = action === "status" && body.length === 36 + 明细后缀.length &&
      body.subarray(36).equals(明细后缀);
    const 事件请求 = action === "status" && body.length === 36 + 事件后缀.length &&
      body.subarray(36).equals(事件后缀);
    const ms = action === "status" && body.length === 40 ? body.readUInt32BE(36) : 0;
    if (!格式(taskId, 任务号)) return null;
    if (action === "status") {
      if (body.length !== 36 && !明细请求 && !事件请求 && !(ms > 0 && ms <= 20000)) return null;
    } else if (action === "reply") {
      if (body.length !== 44 || body.readUInt32BE(36) >= 65536 ||
          body.readUInt32BE(40) < 4 || body.readUInt32BE(40) > 8192) return null;
    } else if (action !== "dispatch" || !正文.trim() || 正文.includes("\0") ||
        !Buffer.from(正文).equals(body.subarray(36))) return null;
    function 回执(state, page) {
      const payload = JSON.stringify({ taskId, state, ...page });
      return { payload, signature: 签名(编码("receipt", ...header, msg.nonce, payload)) };
    }
    if (原许可 === 未获准) return 回执("unavailable");
    const 复核 = () => 在位() && 原许可.复核() && 在位();
    if (!复核()) return 回执("unavailable");
    const key = [client, bindingId, taskId], digest = 原许可.requestDigest;
    const row = 查单.get(...key);
    const id = key.join("/");
    function 状态(r) {
      if (终态.has(r.state)) return r.state;
      if (!在途.has(id)) return "needs_review";
      const 阶段 = 在途.get(id);
      if (阶段 === "accepted") return r.state === "accepted" ? "accepted" : "needs_review";
      if (阶段 === "running") return r.state === "running" ? "running" : "needs_review";
      return "needs_review";
    }
    if (action === "reply") {
      if (!row) return 回执("unknown");
      if (row.state !== "completed") return 回执(状态(row));
      const item = 答复表.get(id);
      if (!item || item.requestDigest !== row.digest) return 回执("reply_missing");
      const page = 答复分页({ taskId, offset: body.readUInt32BE(36), limit: body.readUInt32BE(40) }, item.data);
      if (!复核() || signal?.aborted || 答复表.get(id) !== item) return 回执("unavailable");
      return page.state === "completed" ? 回执("completed", { ...page, policyRevision: 原许可.policyRevision })
        : 回执("invalid_offset");
    }
    if (row) {
      if (action === "dispatch" && row.digest !== digest) return 回执("conflict");
      if (事件请求) {
        if (!复核()) return 回执("unavailable");
        const 基础 = 状态(row);
        if (!/^[0-9a-f]{64}$/.test(row.digest)) return 回执(基础);
        const 事件 = 查事件(client, bindingId, taskId, row.digest);
        if (!事件 || !事件.length) return 回执(基础);
        if (!复核()) return 回执("unavailable");
        return 回执(基础, { events: 事件 });
      }
      if (明细请求) {
        if (!复核()) return 回执("unavailable");
        if (row.state === "not_sent") {
          const 记录 = 忙因记录(client, bindingId, taskId);
          if (记录) {
            if (!复核()) return 回执("unavailable");
            return 回执("not_sent", { reason: "binding_busy", blockedBy: 记录.aTask });
          }
        }
        return 回执(状态(row));
      }
      if (!ms || 终态.has(状态(row))) return 回执(状态(row));
      const 等待 = 监听终态(id, Math.max(1, Math.min(ms, 原许可.deadline - 时钟())), 复核, signal);
      if (!等待) return 回执("unavailable");
      // HTTP 层在写回前同步执行最后复核。断开仅注销本次等待，不取消任务。
      return 等待.then(() => () => {
        if (signal?.aborted || !复核()) return 回执("unavailable");
        const 最新 = 查单.get(...key);
        return 回执(最新?.digest === row.digest ? 状态(最新) : "unknown");
      });
    }
    if (action === "status") return 回执("unknown");
    if (action === "dispatch") {
      const 在途任务 = 本绑定在途任务(client, bindingId);
      if (在途任务) {
        // 同一绑定已有真实在途时直接把新单固定为未投递终态，不经过 accepted、执行器、占位或计次。
        if (建拒单.run(...key, digest).changes !== 1) throw new Error("无法登记拒单");
        记事件安全(client, bindingId, taskId, digest, "binding_busy");
        try {
          const a = 查单.get(client, bindingId, 在途任务);
          if (在途任务 !== taskId && a && /^[0-9a-f]{64}$/.test(a.digest) &&
              /^[0-9a-f]{64}$/.test(digest)) {
            记拒绝关联(client, bindingId, 在途任务, taskId, a.digest, digest);
          }
        } catch { /* 缺少原单依据时不保存猜测，只保留基础 not_sent。 */ }
        return 回执("not_sent");
      }
    }
    if (!复核()) return 回执("unavailable");
    // 提交原任务号后才允许调用执行器。断线、超时和重载均不消费第二次。
    if (建单.run(...key, digest).changes !== 1) throw new Error("无法登记任务");
    在途.set(id, "accepted");
    在途摘要.set(id, digest);
    记事件安全(client, bindingId, taskId, digest, "registered");
    let 已领取 = false, 观察领取 = false;
    // 已投递后按受理时的执行时限收尾。短期投递证明失效后不能再用于任何新操作。
    function 可按时收尾() {
      if (!在位() || !在途.has(id) || !邀请.本单关系有效(原许可)) return false;
      const 阶段 = 在途.get(id);
      if (已领取 ? 阶段 !== "running" : 阶段 !== "accepted") return false;
      const 当前 = 查单.get(...key);
      return 当前?.digest === digest && 当前.state === (已领取 ? "running" : "accepted") && 在位();
    }
    function 记领取() {
      // 即使随后事务回滚，本次也已观察到领取，不能继续把 accepted 计作未领取。
      观察领取 = true;
      if (!已领取 && 在途.has(id)) 在途.set(id, "claimed");
      try {
        db.exec("BEGIN IMMEDIATE");
        try {
          if (领取.run(...key).changes !== 1 || 计数.run(client, bindingId).changes !== 1) throw new Error("无法确认领取");
          db.exec("COMMIT");
          已领取 = true;
          if (在途.has(id)) 在途.set(id, "running");
          记事件安全(client, bindingId, taskId, digest, "claimed");
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      } catch (e) {
        if (!已领取) 记事件安全(client, bindingId, taskId, digest, "claim_failed");
        throw e;
      }
    }
    function 收尾证据(结果) {
      const 状态 = 结果 && typeof 结果 === "object" ? 结果.state : 结果;
      if (状态 === "needs_review") return "needs_review";
      if (观察领取 && !已领取) return "needs_review";
      if (已领取) return ["completed", "failed", "interrupted", "timeout"].includes(状态) ? 状态 : "needs_review";
      return ["not_sent", "expired_unclaimed"].includes(状态) ? 状态 : "needs_review";
    }
    let 同步结果 = null, 同步完成 = false;
    function 报告投递(码) {
      if (码 !== "attempted" && 码 !== "delivered") return;
      if (!在途.has(id)) return;
      记事件安全(client, bindingId, taskId, digest, 码);
    }
    function 记领取失败事件() {
      if (!在途.has(id) || 已领取) return;
      记事件安全(client, bindingId, taskId, digest, "claim_failed");
    }
    async function 执行() {
      let result, 失权 = false;
      try {
        if (!复核()) { 失权 = true; result = "not_sent"; }
        else result = await 发送对话(Object.freeze({ ...原许可, 复核, 可按时收尾 }), 正文, 记领取, 报告投递, 记领取失败事件);
      } finally {
        let 最终 = 失权 ? "needs_review" : 收尾证据(result);
        在途.delete(id);
        在途摘要.delete(id);
        let 已写入 = false;
        try {
          try {
            const n = 结单.run(最终, ...key).changes;
            已写入 = n === 1;
            if (已写入 && 已领取 && 最终 === "completed") {
              const 答复 = result && typeof result === "object" ? result.答复 : undefined;
              保留(id, 原许可, 答复, 在位);
            }
          } finally { for (const x of 等待者) if (x.id === id) x.结束(); }
        } finally {
          记事件安全(client, bindingId, taskId, digest, 已写入 ? 最终 : "settle_failed");
          同步结果 = 失权 ? "unavailable" : 最终;
          同步完成 = true;
        }
      }
    }
    const 任务 = 执行();
    void 任务.catch(() => { /* 关闭或写入失败保留原号，重开后按待核查处理。 */ });
    if (同步完成) return 回执(同步结果);
    return 回执("accepted");
  }
  function 完成({ nonce, proof, threadId }, 任务, 拒绝 = null) {
    const peer = 挑战.get(nonce);
    if (!peer) return null;
    挑战.delete(nonce);
    const { header, deadline, key } = peer;
    if (peer.任务 !== !!任务 || deadline <= 时钟() || !验证(key, proof, 编码("prove", ...header, nonce, deadline))) return null;
    const [, , , , , op, ref, requestId] = header;
    // 来源摘要已经过程序及档案两次签名。原生号只用于展示，不参与查找或切换档案。
    if (op === "apply") {
      if (!来源一致(threadId, header[2])) return null;
      peer.threadId = threadId;
    } else if (threadId !== undefined) return null;
    if (任务) {
      if (任务.action !== op || 任务.bindingId !== ref || !Buffer.isBuffer(任务.body) ||
          createHash("sha256").update(任务.body).digest("hex") !== requestId) return null;
      return 邀请.任务访问(peer, op, ref, requestId) ?? 拒绝;
    }
    const payload = JSON.stringify(op === "list" ? 邀请.本人绑定(peer, ref, requestId) :
      邀请.处理(peer, { op, inviteId: ref, requestId }));
    return { payload, signature: 签名(编码("receipt", ...header, nonce, payload)) };
  }
  function 交换(msg) {
    // 服务身份预检不接收对话、邀请或程序登记，不分配挑战或占用申请。
    if (msg?.action === "hello" && Object.keys(msg).length === 2 && 格式(msg.nonce, digest)) {
      return { protocol: 2, service, signature: 签名(编码("hello", service, 2, msg.nonce)) };
    }
    if (msg?.action === "begin") return 开始(msg);
    if (msg?.action === "finish") return 完成(msg);
    return null;
  }
  return Object.freeze({
    描述: Object.freeze({ service, serverKey }), 配对, 交换, 处理任务,
    开始任务: msg => msg?.action === "begin" ? 开始(msg, true) : null,
    核对任务: (msg, task) => msg?.action === "finish" && task ? 完成(msg, task) : null,
    生成: 邀请.生成, 管理: 邀请.管理, 占用: 邀请.占用,
    列出: 邀请.列出, 核实次数, 改期: 邀请.改期,
    决定: 邀请.决定, 关系有效: 邀请.关系有效, 恢复保护,
    结束等待() {
      答复表.clear();
      for (const x of 等待者) x.结束();
    },
    申请程序(client, threadId) {
      return threadId && 档案印记(client, threadId) ? "codex" : undefined;
    },
    是原程序(record) {
      if (record?.service !== service || record.program !== "codex" || !格式(record.installation, uuid)) return false;
      const orig = 程序.get(record.installation);
      return orig?.program === "codex" && orig.public === record.programKey;
    },
    已配对: () => !!db.prepare("SELECT 1 FROM paired_programs WHERE program='codex' AND active=1").get()
  });
}

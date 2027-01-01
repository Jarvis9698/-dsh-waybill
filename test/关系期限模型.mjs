// 身份02、期限01 的隔离验证模型。禁止导入真实状态目录或挂接线上授权。
// 宿主来源、审批、会话目录、时钟和在途占位由测试注入。只在测试专用空库建表。
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { existsSync } from "node:fs";

const 要求 = ok => { if (!ok) throw new Error("状态不可用"); };
const 五分钟 = 300000;
const 有效期限 = (值, now) => 值 === null || (Number.isSafeInteger(值) && 值 > now && 值 <= 8640000000000000);
const 截止 = r => Math.min(r.deadline ?? Infinity, r.windowEnd ?? Infinity);
const 开启中 = r => ["issued", "pending", "bound"].includes(r.state);

export function 模拟关系库(根, 外部, 首次 = false) {
  const 路径 = join(根, "relation-fixture.sqlite");
  要求(existsSync(路径) !== 首次);
  const db = new DatabaseSync(路径);
  const 本次 = randomUUID(), 有效登记 = new Map();
  function 事务(运行) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const 结果 = 运行();
      db.exec("COMMIT");
      return 结果;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  try {
    事务(() => {
      if (首次) db.exec(`
        CREATE TABLE generation(id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL) STRICT;
        CREATE TABLE relation(
          id TEXT PRIMARY KEY, sid TEXT NOT NULL, created INTEGER NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('issued','pending','bound','expired','revoked')),
          rev INTEGER NOT NULL, subject TEXT, applicant TEXT, deadline INTEGER, windowEnd INTEGER,
          calls INTEGER NOT NULL DEFAULT 0) STRICT;
        CREATE UNIQUE INDEX one_live ON relation(sid) WHERE state IN ('issued','pending','bound');
        PRAGMA user_version=2;
      `);
      要求(db.prepare("PRAGMA user_version").get().user_version === 2);
      db.prepare("INSERT OR REPLACE INTO generation VALUES(1,?)").run(本次);
      // 只保留已确认关系。旧邀请、待确认页和运行时登记均不跨代。
      db.exec("UPDATE relation SET state='revoked',rev=rev+1 WHERE state IN ('issued','pending')");
    });
  } catch (e) { db.close(); throw e; }

  function 读(id) {
    要求(db.prepare("SELECT epoch FROM generation").get().epoch === 本次);
    return db.prepare("SELECT * FROM relation WHERE id=?").get(id);
  }
  function 有效(r) {
    return r && 开启中(r) && 截止(r) > 外部.现在 && 外部.目标.get(r.sid) === r.created;
  }
  function 快照(id) {
    const r = 读(id);
    要求(r);
    return { ...r, epoch: 本次 };
  }
  function 变更(原, 动作, 参数) {
    return 事务(() => {
      const r = 读(原.id), now = 外部.现在;
      要求(原.epoch === 本次 && r?.rev === 原.rev && 开启中(r));
      const 原截止 = 截止(r);
      if (动作 === "expire") {
        if (截止(r) > now) return false;
        r.state = "expired";
      } else if (动作 === "revoke") {
        r.state = "revoked";
      } else {
        要求(有效(r));
        if (动作 === "edit") {
          要求(有效期限(参数, now));
          r.deadline = 参数;
          // 缩短只能收紧短码或核对窗口，之后再延长也不能恢复已缩短的窗口。
          if (r.windowEnd !== null) r.windowEnd = 截止(r);
        } else if (动作 === "apply") {
          要求(r.state === "issued");
          const 来源 = 外部.复核(参数, 本次);
          要求(来源?.subject && 来源.clientId && 来源.until > now);
          r.subject = 来源.subject;
          r.applicant = 来源.clientId;
          r.state = "pending";
          r.windowEnd = Math.min(now + 五分钟, r.deadline ?? Infinity, 来源.until);
        } else {
          要求(动作 === "approve" && r.state === "pending");
          const 来源 = 外部.复核(参数, 本次);
          要求(来源?.subject === r.subject && 来源.clientId === r.applicant &&
            来源.until > now && !外部.占位.has(r.sid));
          r.state = "bound";
          r.windowEnd = null;
        }
      }
      const 申请编号 = r.applicant;
      if (r.state !== "pending") r.applicant = null;
      要求(db.prepare(`UPDATE relation SET state=?,rev=rev+1,subject=?,applicant=?,deadline=?,windowEnd=?
        WHERE id=? AND rev=?`).run(r.state, r.subject, r.applicant, r.deadline, r.windowEnd, r.id, r.rev).changes === 1);
      外部.提交前?.();
      if (动作 !== "revoke" && 动作 !== "expire") 要求(有效(r) && 原截止 > 外部.现在);
      if (动作 === "apply" || 动作 === "approve") {
        const 最新 = 外部.复核(参数, 本次);
        要求(最新?.subject === r.subject && 最新.clientId === 申请编号 && 最新.until > 外部.现在 && !外部.占位.has(r.sid));
      }
      return 快照(r.id);
    });
  }
  function 签发(sid, deadline = null) {
    return 事务(() => {
      const now = 外部.现在, id = randomUUID();
      读(id);
      要求(有效期限(deadline, now) && 外部.目标.has(sid) && !外部.占位.has(sid));
      db.prepare(`INSERT INTO relation(id,sid,created,state,rev,deadline,windowEnd)
        VALUES(?,?,?,'issued',1,?,?)`).run(id, sid, 外部.目标.get(sid), deadline, Math.min(now + 五分钟, deadline ?? Infinity));
      return 快照(id);
    });
  }
  function 复核(r, 通道) {
    const 新 = 外部.复核(通道, 本次);
    return 有效(r) && r.state === "bound" && 新?.subject === r.subject &&
      新.until > 外部.现在 && !外部.占位.has(r.sid);
  }
  function 恢复(原, 通道) {
    const r = 读(原.id);
    if (原.epoch !== 本次 || 原.rev !== r?.rev || !复核(r, 通道)) return false;
    有效登记.set(r.id, 通道);
    return true;
  }
  function 准许(原, 通道, 领取 = false) {
    return 事务(() => {
      const r = 读(原.id);
      if (原.epoch !== 本次 || 原.rev !== r?.rev || 有效登记.get(r.id) !== 通道 || !复核(r, 通道)) return false;
      if (领取) 要求(db.prepare("UPDATE relation SET calls=calls+1 WHERE id=? AND rev=?").run(r.id, r.rev).changes === 1);
      return true;
    });
  }
  return { 代次: 本次, 签发, 快照, 变更, 恢复, 准许, 关闭: () => db.close() };
}

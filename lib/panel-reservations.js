/**
 * 受信宿主专用。路径与库号须由宿主独立保管，不能取自请求或自动推断。
 * SQLite 独占用于防止两个宿主同时接管，不提供操作系统级访问隔离。
 * 只恢复未收尾的目标。一次性邀请在接管时作废，永不从磁盘恢复访问权。
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { 创建调用授权域 } from "./panel-access.js";

const 文件名 = "reservations.sqlite";
const 编号格式 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const 结构 = "CREATE TABLE reservations (id TEXT PRIMARY KEY, entries TEXT NOT NULL, checksum TEXT NOT NULL) STRICT";
const 邀请结构 = "CREATE TABLE invitations (id TEXT PRIMARY KEY, digest TEXT NOT NULL, scope TEXT NOT NULL, deadline INTEGER NOT NULL) STRICT";

function 要求(满足) {
  if (!满足) throw new Error("占位库不可用");
}

function 目录有效(目录) {
  return isAbsolute(目录) && resolve(目录) === 目录 && realpathSync.native(目录) === 目录;
}

function 文件身份(目录) {
  要求(目录有效(目录));
  const stat = lstatSync(join(目录, 文件名), { bigint: true });
  要求(stat.isFile() && stat.nlink === 1n && stat.ino !== 0n);
  return stat.dev + "/" + stat.ino;
}

// 检测意外损坏。摘要不承担认证或防回滚职责。
function 摘要(库号, 文本) {
  return createHash("sha256").update(库号).update(文本).digest("hex");
}

function 独占(库) {
  库.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA synchronous=FULL;");
  要求(库.prepare("PRAGMA locking_mode=EXCLUSIVE").get().locking_mode === "exclusive");
  要求(库.prepare("PRAGMA journal_mode").get().journal_mode === "delete");
  库.exec("BEGIN EXCLUSIVE");
}

// 仅限首次显式创建。即使初始化半途失败，也不重用已存在的目录。
export async function 初始化占位库(目录) {
  let 库;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    要求(isAbsolute(目录) && resolve(目录) === 目录 && 目录有效(dirname(目录)));
    mkdirSync(目录, { mode: 0o700 });
    const 路径 = join(目录, 文件名);
    closeSync(openSync(路径, "wx", 0o600));
    const 身份 = 文件身份(目录);
    库 = new DatabaseSync(路径);
    独占(库);
    库.exec(结构);
    const 库号 = randomUUID();
    库.prepare("INSERT INTO reservations VALUES (?, ?, ?)").run(库号, "[]", 摘要(库号, "[]"));
    库.exec("COMMIT");
    要求(文件身份(目录) === 身份);
    return 库号;
  } catch { throw new Error("无法初始化占位库"); }
  finally { 库?.close(); }
}

function 读取占位(库, 库号) {
  要求(库.prepare("PRAGMA integrity_check").get().integrity_check === "ok");
  const 对象 = 库.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
  要求(对象.some(o => o.sql === 结构) && 对象.every(o => o.sql === 结构 || o.sql === 邀请结构));
  const 行 = 库.prepare("SELECT * FROM reservations").all();
  要求(行.length === 1 && 行[0].id === 库号 && 行[0].checksum === 摘要(库号, 行[0].entries));
  const 列表 = JSON.parse(行[0].entries);
  const 目标 = new Map(), 编号 = new Set();
  要求(Array.isArray(列表));
  for (const { sessionId, bindingId, revision } of 列表) {
    要求(typeof sessionId === "string" && sessionId && sessionId.trim() === sessionId && !sessionId.includes("\0"));
    要求(typeof bindingId === "string" && 编号格式.test(bindingId) && Number.isSafeInteger(revision) && revision > 0);
    要求(!目标.has(sessionId) && !编号.has(bindingId));
    目标.set(sessionId, Object.freeze({ sessionId, bindingId, revision }));
    编号.add(bindingId);
  }
  要求(JSON.stringify([...目标.values()]) === 行[0].entries);
  return 目标;
}

/** 打开失败须保持拒绝。禁止改用新目录、空库或内存域重试。 */
export async function 创建持久调用授权域({ 目录, 库号, 提问保护 }, 策略) {
  let 库;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    要求(typeof 库号 === "string" && 编号格式.test(库号));
    const 身份 = 文件身份(目录);
    库 = new DatabaseSync(join(目录, 文件名));
    独占(库);
    const 目标 = 读取占位(库, 库号);
    // 同一个独占事务内兼容旧库，崩溃前签发但未消费的邀请也不跨宿主恢复。
    if (库.prepare("SELECT 1 FROM sqlite_schema WHERE name='invitations'").get()) 库.exec("DELETE FROM invitations");
    else 库.exec(邀请结构);
    库.exec("COMMIT");
    const 查询 = 库.prepare("SELECT checksum FROM reservations WHERE id=?");
    const 更新 = 库.prepare("UPDATE reservations SET entries=?, checksum=? WHERE id=? AND checksum=?");
    let 校验 = 摘要(库号, JSON.stringify([...目标.values()]));

    function 核验库() {
      要求(文件身份(目录) === 身份 && 查询.get(库号)?.checksum === 校验);
    }
    function 核对({ sessionId, bindingId, revision }) {
      核验库();
      const 旧 = 目标.get(sessionId);
      要求(旧 && 旧.bindingId === bindingId && 旧.revision === revision);
    }
    function 提交() {
      const 文本 = JSON.stringify([...目标.values()]);
      const 下次 = 摘要(库号, 文本);
      要求(更新.run(文本, 下次, 库号, 校验).changes === 1);
      校验 = 下次;
      核验库();
      要求(库.prepare("SELECT entries FROM reservations WHERE id=?").get(库号)?.entries === 文本);
    }
    核验库();
    提问保护?.恢复(目标.keys());
    const 域 = 创建调用授权域(策略, {
      遗留: 目标.values(),
      核验库,
      核对,
      登记({ sessionId, bindingId, revision }) {
        核验库();
        要求(!目标.has(sessionId));
        // 仅在批准进入同步登记后限制提问。写入结果不确定时保留，待独占接管核实。
        提问保护?.占用(sessionId);
        目标.set(sessionId, { sessionId, bindingId, revision });
        提交();
      },
      释放(范围) {
        核对(范围);
        目标.delete(范围.sessionId);
        提交();
        提问保护?.释放(范围.sessionId);
      },
      关闭() { 提问保护?.关闭(); 库.close(); },
    });
    // 内存只认本次启动签发的记录。删除须同时命中版本、校验值、范围和期限。
    // 单条 SQLite 写入完成后才可向上游交付；结果不确定时关闭整个授权域。
    function 写邀请(sql, 记录) {
      try {
        核验库();
        要求(库.prepare(sql).run(记录.id, 记录.digest, 记录.scope, 记录.deadline).changes === 1);
        核验库();
        return true;
      } catch { 域.管理.关闭(); return false; }
    }
    const 邀请存储 = Object.freeze({
      登记: 记录 => 写邀请("INSERT INTO invitations VALUES (?, ?, ?, ?)", 记录),
      消费: 记录 => 写邀请("DELETE FROM invitations WHERE id=? AND digest=? AND scope=? AND deadline=?", 记录),
    });
    return Object.freeze({ ...域, 邀请存储 });
  } catch {
    提问保护?.关闭();
    库?.close();
    throw new Error("无法独占或核验占位库");
  }
}

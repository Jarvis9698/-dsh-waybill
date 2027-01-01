/** 仅由宿主在已核准的本机 profile 目录调用。首次创建和重开严格分开。 */
import { execFile } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { 创建身份入口 } from "./client-identity.js";

const 编号 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const 公钥 = key => createPublicKey(key).export({ type: "spki", format: "der" }).toString("hex");
const 要求 = ok => { if (!ok) throw new Error("服务身份不可用"); };

// 只在建库或打开时执行。二进制数据通过匿名管道传递，命令行仅含固定程序。
function 用户保护(input, 解开) {
  const sys = join(process.env.SystemRoot, "System32");
  要求(process.platform === "win32" && isAbsolute(sys) && input.length > 0 && input.length <= 4096);
  const cmd = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $b = [IO.MemoryStream]::new()
    [Console]::OpenStandardInput().CopyTo($b)
    $x = $b.ToArray()
    try {
      $r = [Security.Cryptography.ProtectedData]::${解开 ? "Unprotect" : "Protect"}( $x, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser )
      [Console]::OpenStandardOutput().Write($r,0,$r.Length)
    } finally {
      [Array]::Clear($x,0,$x.Length)
      if ($r) { [Array]::Clear($r,0,$r.Length) }
      $b.Dispose()
    }
  `;
  return new Promise((resolve, reject) => {
    let failed = false;
    const child = execFile(join(sys, "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", cmd], {
        cwd: sys, windowsHide: true, encoding: "buffer", timeout: 10000, maxBuffer: 8192
      }, (err, out) => {
        if (err || failed || !out?.length || out.length > 4096) {
          out?.fill(0);
          reject(new Error("系统密钥保护不可用"));
        } else resolve(out);
      });
    child.stdin.once("error", () => { failed = true; });
    child.stdin.end(input);
  });
}

function 位置(目录, p) {
  要求(realpathSync.native(目录) === 目录 && realpathSync.native(p) === p);
  const s = lstatSync(p, { bigint: true });
  要求(s.isFile() && s.nlink === 1n && s.ino !== 0n);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const other = lstatSync(p + suffix, { throwIfNoEntry: false });
    if (other) 要求(suffix === "-journal" && other.isFile() && other.nlink === 1);
  }
  return [目录, String(s.dev), String(s.ino)];
}

function 绑定摘要(db, storeId, loc, 描述) {
  const schema = db.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name").all();
  return createHash("sha256").update(JSON.stringify(["waybill-service-v1", storeId, loc,
    描述.service, 描述.serverKey, schema])).digest();
}

async function 保存(db, key, hash) {
  const raw = key.export({ type: "pkcs8", format: "der" });
  const data = Buffer.concat([hash, raw]);
  try {
    const blob = await 用户保护(data, false);
    db.prepare("INSERT INTO service_material VALUES(1,?)").run(blob);
  } finally {
    data.fill(0);
    raw.fill(0);
  }
}

async function 恢复(db, hash, 描述) {
  const row = db.prepare("SELECT sealed FROM service_material WHERE singleton=1").get();
  要求(row?.sealed instanceof Uint8Array);
  const data = await 用户保护(row.sealed, true);
  try {
    要求(data.subarray(0, 32).equals(hash));
    const key = createPrivateKey({ key: data.subarray(32), type: "pkcs8", format: "der" });
    要求(key.asymmetricKeyType === "ed25519" && 公钥(key) === 描述.serverKey);
    return key;
  } finally {
    data.fill(0);
  }
}

async function 连接({ parent, storeId, 允许配对, 核对管理, 核对目标, 目标简称 }, 新建, pin) {
  let db;
  try {
    要求(process.platform === "win32" && typeof storeId === "string" && 编号.test(storeId));
    要求(/^[A-Za-z]:\\/.test(parent) && resolve(parent) === parent && realpathSync.native(parent) === parent);
    要求([允许配对, 核对管理, 核对目标].every(f => typeof f === "function"));
    // 旧文件消费者和未准备的面板无需 SQLite。先确认运行时支持，再创建任何目录。
    const { DatabaseSync } = await import("node:sqlite");
    const dir = join(parent, "identity-v1"), p = join(dir, "service.sqlite");
    if (新建) {
      mkdirSync(dir);
      closeSync(openSync(p, "wx", 0o600));
    } else {
      要求(pin && 编号.test(pin.service) && /^[0-9a-f]{88}$/.test(pin.serverKey));
    }
    const loc = 位置(dir, p);
    db = new DatabaseSync(p, { enableDoubleQuotedStringLiterals: false });
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA synchronous=FULL;");
    要求(db.prepare("PRAGMA locking_mode=EXCLUSIVE").get().locking_mode === "exclusive");
    要求(db.prepare("PRAGMA journal_mode").get().journal_mode === "delete");
    db.exec("BEGIN EXCLUSIVE");
    要求(db.prepare("PRAGMA quick_check").get().quick_check === "ok");
    let key, service;
    if (新建) {
      service = randomUUID();
      key = generateKeyPairSync("ed25519").privateKey;
      db.exec("CREATE TABLE service_material(singleton INTEGER PRIMARY KEY CHECK(singleton=1), sealed BLOB NOT NULL) STRICT");
    } else {
      const row = db.prepare("SELECT service,public FROM identity_service WHERE singleton=1").get();
      要求(row?.service === pin.service && row.public === pin.serverKey);
      service = pin.service;
      key = await 恢复(db, 绑定摘要(db, storeId, loc, pin), pin);
      // 数据库结构属于服务身份的一部分。缺少任务账本的旧开发库不能在重开时静默升级。
      要求(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='public_tasks'").get());
    }
    const api = 创建身份入口({ db, service, 服务私钥: key, 允许配对, 核对管理, 核对目标, 目标简称 });
    if (新建) {
      const hash = 绑定摘要(db, storeId, loc, api.描述);
      await 保存(db, key, hash);
      // 首次交付描述前，确认当前用户能读回刚写入的密钥。
      await 恢复(db, hash, api.描述);
    }
    要求(JSON.stringify(位置(dir, p)) === JSON.stringify(loc));
    db.exec("COMMIT");
    return Object.freeze({ ...api, 关闭() { db?.close(); db = null; } });
  } catch {
    try { db?.close(); } catch {}
    throw new Error("服务身份无法核对，请保留原库和配对记录");
  }
}

export const 首次创建服务身份 = options => 连接(options, true);
export const 打开服务身份 = (options, 已核准描述) => 连接(options, false, 已核准描述);

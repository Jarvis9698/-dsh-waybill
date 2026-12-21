// dsh-waybill 试用统计采集器（本地脱敏 JSONL）—— 只打进试用包（构建时替换 lib/trial-stats.js）。
//
// 设计要点（docs/双构建与试用统计.md 第 3 节 + B 批二/三/四轮整改）：
//   - 只记白名单标量与固定枚举；原始 ID / 路径只用于 HMAC 匿名化与隔离判断，绝不入日志。
//   - 延迟确认：拿到任务工作区之前不落盘（有界内存暂存），确认隔离安全后才建目录/密钥；
//     未确认时事件循环静止，绝不微任务自旋。
//   - 目录 ~/.dsh-waybill-stats/<匿名实例>/：.key、owner.<seq>.json（不可变代次清单）、stats-<UTC日期>.jsonl。
//   - 清单提交只用「临时文件 + 硬链接排他就位」（link 在目标已存在时失败，绝不覆盖陌生对象），
//     成功后核验身份并清理旧的已核验代次；从不 rename 到已有路径。
//   - 日志通过已打开句柄（fstat 核验后）追加；pending 意图携带脱敏摘要（sha256），
//     重启对账按「文件身份 + 偏移 + 摘要」确认完整追加/部分追加，绝不只凭长度。
//   - 去重键只在日志写入经校验后提交；去重集合有界（2048，超出淘汰最旧键）。
//   - 写者租约（id+pid）：同一实例同一时刻只允许一个写者；租约在实例收尾完成后才释放。
//   - 全部磁盘 I/O 走异步 fs.promises，单实例串行；队列有界（≤64，含在途）。
//   - 每实例 7 个 UTC 自然日、总量 10 MiB；容量含历史文件与即将写入的数据；按事件时间分日。

import { existsSync, promises as 异步fs } from "node:fs";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const 统计格式版本 = 1;
export const 统计实现 = "local-jsonl";

const 事件表 = new Set(["受理", "投递", "领取", "等待核查", "采集", "终态", "提问拦截"]);
const 结果码表 = new Set(["ok", "已完成", "已中断", "已超时", "失败", "超时", "已取消", "中断", "未知"]);
const 队列上限 = 64;
const 单实例上限 = 10 * 1024 * 1024;
const 保留天数 = 7;
const 去重表上限 = 2048;
const 密钥长度 = 32;
const 日期式 = /^\d{4}-\d{2}-\d{2}$/;
const 清单模式 = 4;
const 代次式 = /^owner\.(\d{8})\.json$/;
const 临时式 = /^owner\.[0-9a-f]{12}\.tmp$/;
const 临时日文件式 = /^day\.[0-9a-f]{12}\.tmp$/;
const 垃圾桶式 = /^trash-[0-9a-f]{12}\.bin$/;

const 规范路径 = (p) => {
  let q = String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32") q = q.toLowerCase();
  return q;
};
const 睡 = (毫秒) => new Promise((r) => setTimeout(r, 毫秒));
const 是链接或异常 = (st) => !st || st.isSymbolicLink();
const 身份对象 = (st) => ({ dev: String(st.dev), ino: String(st.ino) });
const 同身份 = (a, b) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;
const 进程活着 = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
};
const 摘要 = (文本) => createHash("sha256").update(文本, "utf8").digest("hex");
const 代次名 = (seq) => "owner." + String(seq).padStart(8, "0") + ".json";
const 块大小 = 4096;
const 分块摘要 = (buf) => {
  const 出 = [];
  for (let i = 0; i < buf.length; i += 块大小) 出.push(createHash("sha256").update(buf.subarray(i, Math.min(i + 块大小, buf.length))).digest("hex"));
  return 出;
};

export function 建统计(选项 = {}) {
  const 记 = typeof 选项.记 === "function" ? 选项.记 : () => {};
  const 基础禁区 = Array.isArray(选项.禁区) ? 选项.禁区.slice() : [];
  const 取禁区 = typeof 选项.取禁区 === "function" ? 选项.取禁区 : () => [];

  let 状态 = "待定";          // 待定 | 启用中 | 停用 | 已关闭
  let 已确认 = false;
  let 已要求关闭 = false;
  let 停用已警 = false;
  let 过载已警 = false;
  let 密钥 = null;
  let 实例 = null;
  let 家路径 = null;
  let 根目录 = null;
  let 根身份 = null;
  let 根真 = null;
  let 实例目录 = null;
  let 实例身份 = null;
  let 清单 = null;            // 当前生效的清单文档
  let 属主身份 = null;        // 当前代次清单文件的身份
  let seen集 = new Set();
  let 写者身份 = null;
  let 队列 = [];
  let 在途数 = 0;
  let 处理中 = false;
  let 触发中 = false;
  let 待复核 = false;
  let 关闭等待 = null;
  let 关闭完成 = null;
  let 版本 = "unknown";

  const 停用 = (类别) => {
    if (状态 === "停用" || 状态 === "已关闭") { 队列 = []; return; }
    状态 = "停用";
    队列 = [];
    if (!停用已警) {
      停用已警 = true;
      try { 记("warn", "试用统计已停用（" + 类别 + "）"); } catch { /* ignore */ }
    }
  };
  const 过载提示 = () => {
    if (过载已警) return;
    过载已警 = true;
    try { 记("warn", "试用统计队列过载，部分事件被丢弃"); } catch { /* ignore */ }
  };

  // ── 路径与禁区 ──────────────────────────────────────────────
  async function 真路径(p) {
    try { return await 异步fs.realpath(p); } catch { return null; }
  }
  async function 禁区们() {
    const 原 = [...基础禁区, ...(取禁区() || [])].filter((x) => typeof x === "string" && x.trim());
    const 出 = [];
    for (const x of 原) {
      const 真 = await 真路径(x);
      出.push(规范路径(真 ?? x));
    }
    return 出;
  }
  const 撞 = (a, z) => a === z || a.startsWith(z + "/") || z.startsWith(a + "/");
  /** 路径是否位于某个 Git 工作树内（向上找 .git）。 */
  const 在Git工作树内 = (p) => {
    try {
      let d = String(p);
      for (let i = 0; i < 60; i++) {
        if (existsSync(join(d, ".git"))) return true;
        const 上 = dirname(d);
        if (!上 || 上 === d) break;
        d = 上;
      }
    } catch { /* ignore */ }
    return false;
  };
  async function 隔离检查(候选路径们) {
    const zs = await 禁区们();
    const 候选 = [];
    for (const p of 候选路径们) {
      候选.push(规范路径(p));
      const 真 = await 真路径(p);
      if (真) 候选.push(规范路径(真));
    }
    for (const c of 候选) for (const z of zs) if (撞(c, z)) return false;
    return true;
  }

  // ── 基础工具 ────────────────────────────────────────────────
  async function 取大stat(p) { try { return await 异步fs.lstat(p, { bigint: true }); } catch { return null; } }
  /** 保留 errno：只有 ENOENT 才能当「不存在」，其它错误一律按异常处理。 */
  async function 取stat详细(p) { try { return { st: await 异步fs.lstat(p, { bigint: true }), 错: null }; } catch (e) { return { st: null, 错: e?.code ?? "ERR" }; } }
  /** 打开句柄 → fstat 核验身份/类型/链接数/大小 → 读全量算 sha256；任何异常返回 null。 */
  async function 计算文件摘要(p, 期望身份, 期望字节, 允许多链接 = false) {
    let 句柄 = null;
    try {
      句柄 = await 异步fs.open(p, "r");
      const st = await 句柄.stat({ bigint: true });
      if (是链接或异常(st) || !st.isFile() || (!允许多链接 && st.nlink !== 1n) || !同身份(身份对象(st), 期望身份) || Number(st.size) !== 期望字节) return null;
      const 全 = Buffer.alloc(期望字节);
      let 已 = 0;
      while (已 < 期望字节) {
        const r = await 句柄.read(全, 已, 期望字节 - 已, 已);
        if (!r || !r.bytesRead) return null;
        已 += r.bytesRead;
      }
      return createHash("sha256").update(全).digest("hex");
    } catch { return null; }
    finally { try { if (句柄) await 句柄.close(); } catch { /* ignore */ } }
  }
  async function 读文(p) { try { return await 异步fs.readFile(p, "utf8"); } catch { return null; } }

  async function 核对根目录() {
    const st = await 取大stat(根目录);
    if (是链接或异常(st) || !st.isDirectory() || !同身份(身份对象(st), 根身份)) return false;
    const 真 = await 真路径(根目录);
    return !!真 && 规范路径(真) === 根真;
  }
  async function 核对实例目录() {
    const st = await 取大stat(实例目录);
    if (是链接或异常(st) || !st.isDirectory() || !同身份(身份对象(st), 实例身份)) return false;
    const 真 = await 真路径(实例目录);
    return !!真 && 规范路径(真) === 规范路径(join(根真, 实例));
  }
  async function 核对密钥文件() {
    const st = await 取大stat(join(根目录, ".key"));
    if (是链接或异常(st) || !st.isFile() || st.nlink !== 1n || Number(st.size) !== 密钥长度) return false;
    return 同身份(身份对象(st), 清单.key);
  }
  const 日文件路径 = (日期) => join(实例目录, "stats-" + 日期 + ".jsonl");
  async function 核对日文件(日期) {
    const 条 = 清单.files[日期];
    if (!条) return null;
    const st = await 取大stat(日文件路径(日期));
    if (是链接或异常(st) || !st.isFile() || st.nlink !== 1n) return null;
    if (!同身份(身份对象(st), 条)) return null;
    if (!Number.isInteger(条.bytes) || Number(st.size) !== 条.bytes) return null;
    return { 路径: 日文件路径(日期), 字节: Number(st.size), 身份: 身份对象(st) };
  }

  /** 删除本实例自己创建且身份已知的文件（先核验再删；不符则保留并停用）。 */
  async function 清自己文件(路径, 身份, 允许多链接 = false) {
    const 查 = await 取stat详细(路径);
    if (查.st === null) {
      if (查.错 === "ENOENT") return true;               // 只有可靠确认「确实不存在」才算已清理
      停用("归属"); return false;                        // EIO/EACCES/EPERM 等查询失败 → 清理失败，保留恢复依据
    }
    const st = 查.st;
    if (是链接或异常(st) || !st.isFile() || (!允许多链接 && st.nlink !== 1n) || !同身份(身份对象(st), 身份)) { 停用("归属"); return false; }
    try { await 异步fs.unlink(路径); } catch { 停用("写入"); return false; }
    return true;
  }

  // ── 清单文档 ────────────────────────────────────────────────
  function 序列化清单(文档) {
    return JSON.stringify({
      schema: 清单模式, seq: 文档.seq, instance: 实例, key: 文档.key,
      files: 文档.files, seen: 文档.seen, pending: 文档.pending ?? null,
      writer: 文档.writer ?? null, 新建: 文档.新建 ?? null, 删除: 文档.删除 ?? null, 前代: 文档.前代 ?? null,
    });
  }
  function 取快照() { return { seen: new Set(seen集), pending: 清单.pending ?? null, files: JSON.parse(JSON.stringify(清单.files)), 新建: 清单.新建 ?? null, 删除: 清单.删除 ?? null }; }
  function 还快照(k) { seen集 = k.seen; 清单.pending = k.pending; 清单.files = k.files; 清单.新建 = k.新建; 清单.删除 = k.删除; }
  function 合法文档(文) {
    if (!文 || 文.schema !== 清单模式 || 文.instance !== 实例) return false;
    if (!Number.isInteger(文.seq) || 文.seq < 1) return false;
    if (!文.key || !文.key.dev || !文.key.ino) return false;
    if (!文.files || typeof 文.files !== "object") return false;
    for (const 日期 of Object.keys(文.files)) {
      const 条 = 文.files[日期];
      if (!日期式.test(日期) || !条 || typeof 条.dev !== "string" || typeof 条.ino !== "string" || !Number.isInteger(条.bytes)) return false;
    }
    if (!Array.isArray(文.seen) || 文.seen.some((x) => typeof x !== "string")) return false;
    if (文.pending !== null && 文.pending !== undefined) {
      const pd = 文.pending;
      if (typeof pd !== "object" || !日期式.test(pd.日期 ?? "") || typeof pd.dev !== "string" || typeof pd.ino !== "string"
        || !Number.isInteger(pd.旧) || !Number.isInteger(pd.新) || !Array.isArray(pd.键) || pd.键.some((x) => typeof x !== "string")
        || typeof pd.摘要 !== "string" || pd.摘要.length !== 64) return false;
    }
    if (文.新建 !== null && 文.新建 !== undefined) {
      const nj = 文.新建;
      if (typeof nj !== "object" || !日期式.test(nj.日期 ?? "") || typeof nj.临时名 !== "string" || !临时日文件式.test(nj.临时名)
        || typeof nj.dev !== "string" || typeof nj.ino !== "string") return false;
    }
    if (文.删除 !== null && 文.删除 !== undefined) {
      const sj = 文.删除;
      if (typeof sj !== "object" || !日期式.test(sj.日期 ?? "") || typeof sj.dev !== "string" || typeof sj.ino !== "string"
        || !Number.isInteger(sj.bytes) || sj.bytes < 0 || typeof sj.摘要 !== "string" || sj.摘要.length !== 64
        || typeof sj.垃圾桶 !== "string" || !垃圾桶式.test(sj.垃圾桶)) return false;
    }
    if (文.writer !== null && 文.writer !== undefined) {
      if (typeof 文.writer !== "object" || typeof 文.writer.id !== "string" || !Number.isInteger(文.writer.pid)) return false;
    }
    return true;
  }
  /** 只清理与「当前已确认清单文件」同一 inode 的临时硬链接残留（写者资格取得后才调用）。 */
  async function 清残留临时(只认同身份) {
    let 名们;
    try { 名们 = await 异步fs.readdir(实例目录); } catch { return; }
    for (const 名 of 名们) {
      if (!临时式.test(名)) continue;
      const 路径 = join(实例目录, 名);
      const st = await 取大stat(路径);
      if (是链接或异常(st) || !st.isFile()) continue;
      if (!同身份(身份对象(st), 只认同身份)) continue;
      await 清自己文件(路径, 身份对象(st), true);
    }
  }

  /** 清单与磁盘现状是否自洽（files 身份/字节；pending 区间；新建/删除意图的可靠身份）。 */
  async function 清单与磁盘一致(文) {
    for (const 日期 of Object.keys(文.files)) {
      const 条 = 文.files[日期];
      if (文.删除 && 文.删除.日期 === 日期) {
        // 删除意图期间：原位置可能已空、仍是待删对象，或被陌生对象占用 —— 具体归属由对账删除细判
        const 查 = await 取stat详细(日文件路径(日期));
        if (查.st === null) { if (查.错 === "ENOENT") continue; return false; }
        if (是链接或异常(查.st) || !查.st.isFile()) return false;
        continue;
      }
      const st = await 取大stat(日文件路径(日期));
      const 待清临时 = 文.新建 && 文.新建.日期 === 日期 && 文.新建.dev === 条.dev && 文.新建.ino === 条.ino;
      if (是链接或异常(st) || !st.isFile() || (!待清临时 && st.nlink !== 1n)) return false;
      if (!同身份(身份对象(st), 条)) return false;
      const 实 = Number(st.size);
      const pd = 文.pending;
      const 是待提交日 = pd && pd.日期 === 日期 && pd.dev === 条.dev && pd.ino === 条.ino && Number.isInteger(pd.旧) && Number.isInteger(pd.新);
      if (实 === 条.bytes) continue;
      if (是待提交日 && 实 >= pd.旧 && 实 <= pd.新) continue;
      return false;
    }
    if (文.新建) {
      const nj = 文.新建;
      const 期望 = { dev: nj.dev, ino: nj.ino };
      const 临查 = await 取stat详细(join(实例目录, nj.临时名));
      if (临查.错 && 临查.错 !== "ENOENT") return false;
      if (临查.st && (是链接或异常(临查.st) || !临查.st.isFile() || !同身份(身份对象(临查.st), 期望))) return false;
      if (文.files[nj.日期]) {
        if (!同身份(文.files[nj.日期], 期望)) return false;      // 已登记的对象必须就是本次新建事务创建的那个对象
      } else {
        const 目查 = await 取stat详细(日文件路径(nj.日期));
        if (目查.错 && 目查.错 !== "ENOENT") return false;
        if (目查.st && (是链接或异常(目查.st) || !目查.st.isFile() || !同身份(身份对象(目查.st), 期望))) return false;
      }
    }
    return true;
  }

  /** 提交清单：写 tmp → link 排他就位 owner.<seq>.json → 核验 → 清 tmp → 清旧代次。绝不覆盖已有对象。 */
  async function 提交清单() {
    if (!实例目录 || !实例 || !清单) return false;
    if (!(await 核对根目录()) || !(await 核对实例目录())) { 停用("归属"); return false; }
    const 旧seq = Number.isInteger(清单.seq) ? 清单.seq : 0;
    const 新seq = 旧seq + 1;
    const 前代 = 属主身份 ? { seq: 旧seq, dev: 属主身份.dev, ino: 属主身份.ino } : (清单.前代 ?? null);
    const 文档 = { seq: 新seq, key: 清单.key, files: 清单.files, seen: [...seen集].slice(-去重表上限), pending: 清单.pending ?? null, writer: 清单.writer ?? null, 新建: 清单.新建 ?? null, 删除: 清单.删除 ?? null, 前代 };
    const 文本 = 序列化清单(文档);
    const 临 = join(实例目录, "owner." + randomBytes(6).toString("hex") + ".tmp");
    const 目标 = join(实例目录, 代次名(新seq));
    let 句柄 = null; let 临身份 = null;
    try {
      句柄 = await 异步fs.open(临, "wx", 0o600);
      await 句柄.writeFile(文本, "utf8");
      try { await 句柄.sync(); } catch { /* ignore */ }
      const st = await 句柄.stat({ bigint: true });
      if (是链接或异常(st) || !st.isFile() || st.nlink !== 1n) { 停用("归属"); return false; }
      临身份 = 身份对象(st);
      await 句柄.close(); 句柄 = null;
      // 排他就位：目标已存在（陌生对象/并发写者）→ link 失败，不覆盖
      try { await 异步fs.link(临, 目标); }
      catch (e) {
        停用(e?.code === "EEXIST" ? "归属" : "写入");
        await 清自己文件(临, 临身份, true);
        return false;
      }
      const 新st = await 取大stat(目标);
      if (是链接或异常(新st) || !新st.isFile() || !同身份(身份对象(新st), 临身份)) { 停用("归属"); return false; }
      const 回读 = await 读文(目标);
      if (回读 !== 文本) { 停用("写入"); return false; }
      if (!(await 清自己文件(临, 临身份, true))) return false;
      const 旧身份 = 属主身份;
      const 旧路径 = 旧身份 ? join(实例目录, 代次名(旧seq)) : null;
      属主身份 = 身份对象(新st);
      清单.seq = 新seq;
      清单.前代 = 前代;
      if (旧身份 && !(await 清自己文件(旧路径, 旧身份))) return false;
      return true;
    } catch {
      try { if (句柄) await 句柄.close(); } catch { /* ignore */ }
      if (临身份) await 清自己文件(临, 临身份, true);
      停用("写入");
      return false;
    }
  }

  /** 从磁盘读回可用清单（只读，不删除也不改名任何文件）：取「格式合法 + 与磁盘自洽」的最高代次。
   *  没有任何代次时，只接受「内容合法的初始清单临时件（seq=1、空 files/seen/pending、前代空）」并排他认领为 gen1。 */
  async function 读清单() {
    let 名们;
    try { 名们 = await 异步fs.readdir(实例目录); } catch { return { 状态: "坏" }; }
    const 代们 = [];
    for (const 名 of 名们) {
      const m = 代次式.exec(名);
      if (m) 代们.push({ seq: Number(m[1]), 路径: join(实例目录, 名) });
    }
    代们.sort((a, b) => b.seq - a.seq);
    for (const 项 of 代们) {
      const st = await 取大stat(项.路径);
      if (是链接或异常(st) || !st.isFile()) continue;          // 允许 nlink>1：崩溃可能留下与 tmp 的硬链接
      let 文;
      try { 文 = JSON.parse(await 异步fs.readFile(项.路径, "utf8")); } catch { continue; }
      if (!合法文档(文) || 文.seq !== 项.seq) continue;
      if (!(await 清单与磁盘一致(文))) continue;
      return { 状态: "好", 文, 身份: 身份对象(st) };
    }
    if (名们.length === 0) return { 状态: "空" };
    // 没有任何可用代次且目录非空 → 无法确认归属，降级（保留全部原件，不做任何删除/认领）
    return { 状态: "坏" };
  }

  // ── 初始化（全异步）────────────────────────────────────────
  async function 初始化() {
    const 家 = homedir();
    家路径 = 家;
    if (!家) return 停用("初始化");
    const 家真 = await 真路径(家);
    if (!家真) return 停用("初始化");
    const 根路径 = join(家, ".dsh-waybill-stats");
    // 保守规则：统计根（家目录）位于任何 Git 工作树内 → 一律不落盘（避免给未知/冲突工作区添未跟踪文件）
    if (在Git工作树内(家)) { 停用("隔离"); return; }
    if (!(await 隔离检查([根路径, join(家真, ".dsh-waybill-stats")]))) { 停用("隔离"); return; }

    let st = await 取大stat(根路径);
    if (!st) {
      try { await 异步fs.mkdir(根路径, { mode: 0o700 }); } catch (e) { if (e?.code !== "EEXIST") return 停用("初始化"); }
      st = await 取大stat(根路径);
    }
    if (是链接或异常(st) || !st.isDirectory()) return 停用("初始化");
    const 根真值 = await 真路径(根路径);
    if (!根真值 || 规范路径(根真值) !== 规范路径(join(家真, ".dsh-waybill-stats"))) return 停用("初始化");
    根目录 = 根路径;
    根真 = 规范路径(根真值);
    根身份 = 身份对象(st);

    try {
      const pj = JSON.parse(await 异步fs.readFile(new URL("../package.json", import.meta.url), "utf8"));
      版本 = typeof pj?.version === "string" && pj.version ? pj.version : "unknown";
    } catch { 版本 = "unknown"; }

    const 钥路径 = join(根目录, ".key");
    let 钥读 = null;
    for (let 试 = 0; 试 < 40 && !钥读; 试++) {
      const 钥st = await 取大stat(钥路径);
      if (钥st) {
        if (是链接或异常(钥st) || !钥st.isFile() || 钥st.nlink !== 1n) return 停用("初始化");
        if (Number(钥st.size) === 密钥长度) {
          try { const b = await 异步fs.readFile(钥路径); if (b.length === 密钥长度) 钥读 = { 钥: b, 身份: 身份对象(钥st) }; } catch { /* retry */ }
          if (!钥读) await 睡(15);
        } else await 睡(15);
        continue;
      }
      let 句柄 = null;
      try { 句柄 = await 异步fs.open(钥路径, "wx", 0o600); }
      catch (e) { if (e?.code !== "EEXIST") return 停用("初始化"); }
      if (句柄) {
        try { await 句柄.writeFile(randomBytes(密钥长度)); } catch { /* ignore */ }
        try { await 句柄.close(); } catch { /* ignore */ }
      }
      await 睡(5);
    }
    if (!钥读) return 停用("初始化");
    密钥 = 钥读.钥;
    const 密钥身份 = 钥读.身份;
    const 原名 = String(选项.队列 ?? "") + "\u0000" + String(选项.会话 ?? "");
    实例 = createHmac("sha256", 密钥).update("instance\u0000" + 原名).digest("hex").slice(0, 16);

    实例目录 = join(根目录, 实例);
    let 实st = await 取大stat(实例目录);
    if (!实st) {
      try { await 异步fs.mkdir(实例目录, { mode: 0o700 }); } catch (e) { if (e?.code !== "EEXIST") return 停用("初始化"); }
      实st = await 取大stat(实例目录);
    }
    if (是链接或异常(实st) || !实st.isDirectory()) return 停用("初始化");
    const 实真 = await 真路径(实例目录);
    if (!实真 || 规范路径(实真) !== 规范路径(join(根真, 实例))) return 停用("初始化");
    实例身份 = 身份对象(实st);

    const 读 = await 读清单();
    if (读.状态 === "坏") return 停用("归属");
    if (读.状态 === "空") {
      清单 = { seq: 0, key: 密钥身份, files: {}, seen: [], pending: null, writer: null, 前代: null };
      属主身份 = null;
      if (!(await 提交清单())) return;                   // 建出 owner.00000001.json
    } else {
      清单 = 读.文;
      属主身份 = 读.身份;
    }
    if (!(await 核对根目录()) || !(await 核对实例目录()) || !(await 核对密钥文件())) return 停用("归属");
    if (!同身份(清单.key, 密钥身份)) return 停用("归属");
    seen集 = new Set(清单.seen.filter((x) => typeof x === "string"));

    // 写者租约：任何活着的 pid 都算占用；在确认写者资格之前不做任何删除/改名/清理
    const 我 = randomBytes(8).toString("hex");
    const 旧写者 = 清单.writer;
    if (旧写者 && 旧写者.id && 旧写者.id !== 我 && 进程活着(旧写者.pid)) return 停用("占用");
    写者身份 = 我;

    // 已取得写者资格：只清理「与当前已确认清单同一对象」的临时硬链接残留（身份核验后才删）
    await 清残留临时(属主身份);

    // 对账：删除意图 → 新建意图 → 待提交追加
    if (清单.删除) { if (!(await 对账删除())) return; }
    if (清单.新建) { if (!(await 对账新建())) return; }
    if (清单.pending) { if (!(await 对账待提交())) return; }
    清单.writer = { id: 我, pid: process.pid };
    if (!(await 提交清单())) return;
    if (状态 === "停用") return;                              // 收尾途中停用 → 不得再启用
    状态 = "启用中";
  }

  /** 对账删除：按「身份 + 字节 + 内容摘要」同时核验原位置与隔离位置；隔离用 link 排他就位（绝不覆盖）。 */
  async function 对账删除() {
    const it = 清单.删除;
    const 快照 = 取快照();
    const 期望身份 = { dev: it.dev, ino: it.ino };
    const 原路径 = 日文件路径(it.日期);
    const 垃圾路径 = join(实例目录, it.垃圾桶);
    const 原查 = await 取stat详细(原路径);
    const 垃查 = await 取stat详细(垃圾路径);
    if ((原查.错 && 原查.错 !== "ENOENT") || (垃查.错 && 垃查.错 !== "ENOENT")) { 停用("归属"); return false; }
    const 属 = (st) => {
      if (!st) return "无";
      if (是链接或异常(st) || !st.isFile()) return "陌生";
      return 同身份(身份对象(st), 期望身份) ? "我" : "陌生";
    };
    const 原属 = 属(原查.st); const 垃属 = 属(垃查.st);
    if (垃属 === "陌生") { 停用("归属"); return false; }                     // 隔离位被替换 → 保留陌生对象
    const 内容好 = async (st, 路径) => {
      if (Number(st.size) !== it.bytes) return false;
      const 摘 = await 计算文件摘要(路径, 期望身份, it.bytes, true);
      return 摘 === it.摘要;
    };
    if (原属 === "我" && !(await 内容好(原查.st, 原路径))) { 停用("归属"); return false; }
    if (垃属 === "我" && !(await 内容好(垃查.st, 垃圾路径))) { 停用("归属"); return false; }
    const 移除登记 = async () => {
      delete 清单.files[it.日期];
      清单.删除 = null;
      if (!(await 提交清单())) { 还快照(快照); return false; }
      return true;
    };
    const 删隔离位 = async () => {
      try { await 异步fs.unlink(垃圾路径); }
      catch { 停用("轮转"); return false; }
      return true;
    };
    if (原属 === "我" && 垃属 === "我") {
      // 排他硬链接已建立（双链状态）：先删原路径名，再删隔离位
      if (!同身份(原查.st, 垃查.st) || 原查.st.nlink !== 2n) { 停用("归属"); return false; }
      try { await 异步fs.unlink(原路径); }
      catch { 停用("轮转"); return false; }
      const 垃后 = await 取大stat(垃圾路径);
      if (!垃后 || !同身份(身份对象(垃后), 期望身份) || 垃后.nlink !== 1n) { 停用("归属"); return false; }
      if (!(await 删隔离位())) return false;
      return await 移除登记();
    }
    if (垃属 === "我") {
      if (垃查.st.nlink !== 1n) { 停用("归属"); return false; }
      // 原路径可能是空的，也可能被陌生对象占用 → 都不影响完成本事务的清理（陌生对象不碰）
      if (!(await 删隔离位())) return false;
      return await 移除登记();
    }
    if (原属 === "我") {
      if (原查.st.nlink !== 1n) { 停用("归属"); return false; }
      if (!(await 排他隔离并删(原路径, 垃圾路径, 期望身份, it))) return false;
      return await 移除登记();
    }
    if (原属 === "无") return await 移除登记();                 // 已实际删除
    if (原属 === "陌生" && 垃属 === "无") { 停用("归属"); return false; }   // 归属不明（我们的对象既不在原路径也不在隔离位）
    return await 移除登记();
  }

  /** 用 link 排他就位（目标已存在则 EEXIST → 停用，绝不覆盖）→ 核验双链身份/字节/摘要 → 删原名 → 删隔离位。 */
  async function 排他隔离并删(原路径, 垃圾路径, 期望身份, it) {
    try { await 异步fs.link(原路径, 垃圾路径); }
    catch (e) { 停用(e?.code === "EEXIST" ? "归属" : "轮转"); return false; }
    const 原st = await 取大stat(原路径);
    const 垃st = await 取大stat(垃圾路径);
    const 撤链 = async () => {
      // 只当「隔离位对象」与「原路径对象」都仍是本事务事先确认的期望身份（同一 inode 双链）时，
      // 才撤销本次 link 建立的隔离位链接；任何身份不符（含隔离位已被替换成陌生对象）一律保留现场。
      try {
        const 现 = await 取大stat(垃圾路径);
        const 原现 = await 取大stat(原路径);
        if (现 && 原现 && 同身份(身份对象(现), 期望身份) && 同身份(身份对象(原现), 期望身份)
          && 同身份(身份对象(现), 身份对象(原现)) && 现.nlink === 2n) {
          await 异步fs.unlink(垃圾路径);
        }
      } catch { /* ignore */ }
    };
    if (!原st || !垃st || !同身份(身份对象(垃st), 期望身份) || !同身份(身份对象(原st), 期望身份)
      || 垃st.nlink !== 2n || 原st.nlink !== 2n || Number(垃st.size) !== it.bytes || Number(原st.size) !== it.bytes) {
      await 撤链();
      停用("归属");
      return false;
    }
    const 摘 = await 计算文件摘要(垃圾路径, 期望身份, it.bytes, true);
    if (摘 !== it.摘要) {
      await 撤链();
      停用("归属");
      return false;
    }
    try { await 异步fs.unlink(原路径); }
    catch { 停用("轮转"); return false; }
    const 垃后 = await 取大stat(垃圾路径);
    if (!垃后 || !同身份(身份对象(垃后), 期望身份) || 垃后.nlink !== 1n) { 停用("归属"); return false; }
    try { await 异步fs.unlink(垃圾路径); }
    catch {
      // 删不掉隔离位：用 link 把原名还原（排他，不覆盖），停用；下次重启按双链状态恢复
      try { await 异步fs.link(垃圾路径, 原路径); } catch { /* ignore */ }
      停用("轮转");
      return false;
    }
    return true;
  }

  /** 新建日文件的收尾（登记路由共用）：核对并清理本次事务的临时硬链接 → 清新建意图 → 提交。
   *  清理失败时保留意图并停用（绝不先清意图后清理）。 */
  async function 新建收尾(nj, 期望身份) {
    const 临时路径 = join(实例目录, nj.临时名);
    // 1) 清理本次事务的临时硬链接（清自己文件 内部用 取stat详细：ENOENT 才算已清；查询/删除失败 → 失败并保留意图）
    if (!(await 清自己文件(临时路径, 期望身份, true))) return false;
    // 2) 清理后可靠核验正式日文件仍满足登记要求（身份/类型/nlink==1/字节数）才允许清意图
    const 目标路径 = 日文件路径(nj.日期);
    const 目查 = await 取stat详细(目标路径);
    if (目查.st === null) { if (目查.错 === "ENOENT") { 停用("归属"); return false; } 停用("归属"); return false; }
    const 目st = 目查.st;
    const 条 = 清单.files[nj.日期];
    if (!条 || !同身份(条, 期望身份) || 是链接或异常(目st) || !目st.isFile() || 目st.nlink !== 1n
      || !同身份(身份对象(目st), 期望身份) || Number(目st.size) !== 条.bytes) {
      停用("归属"); return false;
    }
    // 3) 确认清理完成且日文件正常 → 才清新建意图并提交
    清单.新建 = null;
    if (!(await 提交清单())) { 停用("写入"); return false; }
    return true;
  }

  async function 对账新建() {
    const nj = 清单.新建;
    const 快照 = 取快照();
    const 期望身份 = { dev: nj.dev, ino: nj.ino };
    const 临时路径 = join(实例目录, nj.临时名);
    const 目标路径 = 日文件路径(nj.日期);
    const 临查 = await 取stat详细(临时路径);
    if (清单.files[nj.日期]) {
      // 已登记但临时硬链接尚未清理（或已清未清意图）：只处理本次事务的对象，其余一律保留降级
      if (!同身份(清单.files[nj.日期], 期望身份)) { 停用("归属"); return false; }
      if (临查.错 && 临查.错 !== "ENOENT") { 停用("归属"); return false; }
      return await 新建收尾(nj, 期望身份);
    }
    const 目查 = await 取stat详细(目标路径);
    if ((临查.错 && 临查.错 !== "ENOENT") || (目查.错 && 目查.错 !== "ENOENT")) { 停用("归属"); return false; }
    const 临st = 临查.st; const 目st = 目查.st;
    if (临st && (是链接或异常(临st) || !临st.isFile() || !同身份(身份对象(临st), 期望身份))) { 停用("归属"); return false; }
    if (目st && (是链接或异常(目st) || !目st.isFile() || !同身份(身份对象(目st), 期望身份))) { 停用("归属"); return false; }
    // 链接数约束：只有一个对象时 nlink 必须为 1；两个都在（硬链接已就位）时 nlink 为 2
    const 两都在 = !!(临st && 目st);
    const 应nlink = 两都在 ? 2n : 1n;
    if (临st && 临st.nlink !== 应nlink) { 停用("归属"); return false; }
    if (目st && 目st.nlink !== 应nlink) { 停用("归属"); return false; }
    if (!目st) {
      if (!临st) {                                        // 什么都没创建出来 → 清意图
        清单.新建 = null;
        if (!(await 提交清单())) { 还快照(快照); return false; }
        return true;
      }
      // 临时对象还在 → 重新排他就位（目标为空才可能成功；被陌生对象占用 → EEXIST）
      try { await 异步fs.link(临时路径, 目标路径); }
      catch (e) { 停用(e?.code === "EEXIST" ? "归属" : "写入"); return false; }
      const 新目 = await 取大stat(目标路径);
      if (是链接或异常(新目) || !新目.isFile() || !同身份(身份对象(新目), 期望身份)) { 停用("归属"); return false; }
    }
    const 目终 = await 取大stat(目标路径);
    if (是链接或异常(目终) || !目终.isFile() || !同身份(身份对象(目终), 期望身份)) { 停用("归属"); return false; }
    // 与正常新建保持同一事务顺序：先登记（保留意图）→ 提交 → 清理临时硬链接 → 清意图 → 提交
    清单.files[nj.日期] = Object.assign(身份对象(目终), { bytes: 0 });
    if (!(await 提交清单())) { 停用("写入"); return false; }
    return await 新建收尾(nj, 期望身份);
  }

  async function 对账待提交() {
    const pd = 清单.pending;
    const 条 = 清单.files[pd.日期];
    if (!条 || pd.dev !== 条.dev || pd.ino !== 条.ino) { 停用("归属"); return false; }
    const 路径 = 日文件路径(pd.日期);
    const st = await 取大stat(路径);
    if (是链接或异常(st) || !st.isFile() || st.nlink !== 1n || !同身份(身份对象(st), 条)) { 停用("归属"); return false; }
    const 实 = Number(st.size);
    if (实 === pd.旧) {
      const 快照 = 取快照();
      清单.pending = null;
      if (!(await 提交清单())) { 还快照(快照); return false; }
      return true;
    }
    // 读取 [旧, min(实, 新)) 片段，与摘要前缀比对
    const 期待长度 = Math.min(实, pd.新) - pd.旧;
    if (期待长度 < 0) { 停用("归属"); return false; }
    let 片段 = null;
    let 句柄 = null;
    try {
      句柄 = await 异步fs.open(路径, "r+");
      const hst = await 句柄.stat({ bigint: true });
      if (是链接或异常(hst) || !hst.isFile() || hst.nlink !== 1n || !同身份(身份对象(hst), 条) || Number(hst.size) !== 实) { 停用("归属"); return false; }
      if (期待长度 > 0) {
        const buf = Buffer.alloc(期待长度);
        const r = await 句柄.read(buf, 0, 期待长度, pd.旧);
        if (!r || r.bytesRead !== 期待长度) { 停用("归属"); return false; }
        片段 = buf;
      }
      if (实 === pd.新) {
        if (!片段 || 摘要(片段.toString("utf8")) !== pd.摘要) { 停用("归属"); return false; }   // 内容被换 → 不信任
        const 快照 = 取快照();
        for (const k of pd.键) if (typeof k === "string") seen集.add(k);
        while (seen集.size > 去重表上限) { const 最旧 = seen集.values().next().value; seen集.delete(最旧); }
        条.bytes = pd.新;
        清单.pending = null;
        if (!(await 提交清单())) { 还快照(快照); return false; }
        return true;
      }
      if (实 > pd.旧 && 实 < pd.新) { 停用("归属"); return false; }     // 重启后没有原文可比 → 无法确认尾部 → 保留 pending 与文件，禁止截断
      停用("归属");
      return false;
    } catch {
      停用("归属"); return false;
    } finally {
      try { if (句柄) await 句柄.close(); } catch { /* ignore */ }
    }
  }

  // ── 写批 ────────────────────────────────────────────────────
  function 造条(事件, 字段, 时间) {
    const 原执行 = 字段?.执行;
    const 执行 = (typeof 原执行 === "string" && 原执行.length > 0)
      ? createHmac("sha256", 密钥).update("exec\u0000" + 原执行).digest("hex").slice(0, 16)
      : "unknown";
    const 条 = { schema: 统计格式版本, time: 时间, version: 版本, instance: 实例, execution: 执行, event: 事件 };
    if (typeof 字段?.结果 === "string" && 结果码表.has(字段.结果)) 条.result = 字段.结果;
    if (Number.isFinite(字段?.耗时毫秒) && 字段.耗时毫秒 >= 0) 条.durationMs = Math.floor(字段.耗时毫秒);
    if (typeof 字段?.证据完整 === "boolean") 条.evidenceComplete = 字段.证据完整;
    if (typeof 字段?.补采 === "boolean") 条.recollect = 字段.补采;
    if (Number.isInteger(字段?.重试) && 字段.重试 >= 0) 条.retries = 字段.重试;
    if (typeof 字段?.需人工核查 === "boolean") 条.needsManualReview = 字段.需人工核查;
    let 去重键 = null;
    if (typeof 字段?.去重 === "string" && 字段.去重.length > 0) {
      去重键 = createHmac("sha256", 密钥).update("dedupe\u0000" + 事件 + "\u0000" + 字段.去重).digest("hex").slice(0, 24);
    }
    return { 日期: 时间.slice(0, 10), 行: JSON.stringify(条) + "\n", 去重键 };
  }

  async function 核计容量() {
    let 总 = 0;
    for (const 日期 of Object.keys(清单.files).sort()) {
      const 核 = await 核对日文件(日期);
      if (!核) return null;
      总 += 核.字节;
    }
    return 总;
  }

  /** 正常删除入口：核验身份/字节/摘要 → 提交删除意图 → 走与恢复完全一致的核验删除流程。 */
  async function 删除日文件(日期) {
    const 条 = 清单.files[日期];
    if (!条) return { ok: true, 字节: 0 };
    const 摘 = await 计算文件摘要(日文件路径(日期), 条, 条.bytes);
    if (摘 === null) { 停用("归属"); return { ok: false, 字节: 0 }; }
    const 快照 = 取快照();
    const 垃圾桶 = "trash-" + randomBytes(6).toString("hex") + ".bin";
    清单.删除 = { 日期, dev: 条.dev, ino: 条.ino, bytes: 条.bytes, 摘要: 摘, 垃圾桶 };
    if (!(await 提交清单())) { 还快照(快照); 停用("写入"); return { ok: false, 字节: 0 }; }
    if (!(await 对账删除())) return { ok: false, 字节: 0 };
    return { ok: true, 字节: 条.bytes };
  }

  async function 轮转(今) {
    const 最早 = new Date(Date.now() - (保留天数 - 1) * 86400000).toISOString().slice(0, 10);
    for (const 日期 of Object.keys(清单.files).sort()) {
      if (日期 >= 最早) continue;
      if (!(await 删除日文件(日期)).ok) { 停用("轮转"); return false; }
    }
    return true;
  }

  async function 腾容量(今, 需字节) {
    let 总 = await 核计容量();
    if (总 === null) { 停用("归属"); return false; }
    if (总 + 需字节 <= 单实例上限) return true;
    for (const 日期 of Object.keys(清单.files).sort()) {
      if (日期 === 今) continue;
      const 删 = await 删除日文件(日期);
      if (!删.ok) return false;
      总 -= 删.字节;
      if (总 + 需字节 <= 单实例上限) return true;
    }
    return 总 + 需字节 <= 单实例上限;
  }

  /** 通过句柄写入已有日文件：fstat 核验 → 写 → 再核验；返回 "好" | "失败"（失败后由调用方按实际文件状态处置）。 */
  async function 追加日文件(日期, 文本) {
    const 条 = 清单.files[日期];
    let 句柄 = null;
    try {
      句柄 = await 异步fs.open(日文件路径(日期), "r+");
      const st = await 句柄.stat({ bigint: true });
      if (是链接或异常(st) || !st.isFile() || st.nlink !== 1n || !同身份(身份对象(st), 条)) return { 结果: "归属" };
      if (Number(st.size) !== 条.bytes) return { 结果: "归属" };
      const buf = Buffer.from(文本, "utf8");
      let 已 = 0;
      try {
        while (已 < buf.length) {
          const r = await 句柄.write(buf, 已, buf.length - 已, 条.bytes + 已);
          if (!r || !r.bytesWritten) return { 结果: "失败" };
          已 += r.bytesWritten;
        }
      } catch { return { 结果: "失败" }; }
      const 后 = await 句柄.stat({ bigint: true });
      if (是链接或异常(后) || !后.isFile() || !同身份(身份对象(后), 条) || Number(后.size) !== 条.bytes + buf.length) return { 结果: "失败" };
      return { 结果: "好" };
    } catch {
      return { 结果: "失败" };
    } finally {
      try { if (句柄) await 句柄.close(); } catch { /* ignore */ }
    }
  }

  /** 追加出错后的处置：按实际文件内容判断「完整写入 / 未写入 / 部分写入」；证据不明就不清 pending。 */
  async function 处置追加失败(日期, 文本, 旧, 新, 键们, 文本摘要) {
    const 条 = 清单.files[日期];
    const st = await 取大stat(日文件路径(日期));
    if (是链接或异常(st) || !st.isFile() || st.nlink !== 1n || !同身份(身份对象(st), 条)) { 停用("归属"); return false; }
    const 实 = Number(st.size);
    if (实 === 新) {
      // 可能确实全写进去了（返回错误）→ 核对摘要，一致就当作成功
      let 片段 = null; let 句柄 = null;
      try {
        句柄 = await 异步fs.open(日文件路径(日期), "r");
        片段 = Buffer.alloc(新 - 旧);
        const r = await 句柄.read(片段, 0, 新 - 旧, 旧);
        if (!r || r.bytesRead !== 新 - 旧) 片段 = null;
      } catch { 片段 = null; }
      finally { try { if (句柄) await 句柄.close(); } catch { /* ignore */ } }
      if (片段 && 摘要(片段.toString("utf8")) === 文本摘要) {
        const 快照 = 取快照();
        for (const k of 键们) seen集.add(k);
        while (seen集.size > 去重表上限) { const 最旧 = seen集.values().next().value; seen集.delete(最旧); }
        条.bytes = 新;
        清单.pending = null;
        if (!(await 提交清单())) { 还快照(快照); return false; }
        return true;
      }
      停用("归属");                                  // 全长度但内容不符 → 不清 pending
      return false;
    }
    if (实 === 旧) {
      const 快照 = 取快照();
      清单.pending = null;
      if (!(await 提交清单())) 还快照(快照);
      停用("写入");
      return false;
    }
    // 部分写入：同进程仍持有原文 → 对 [旧, 实) 逐字节比对，完全一致才截断回旧长度
    {
      const 片长 = 实 - 旧;
      const 期待 = Buffer.from(文本, "utf8").subarray(0, 片长);
      let 符 = false; let 句柄 = null;
      try {
        句柄 = await 异步fs.open(日文件路径(日期), "r+");
        const hst = await 句柄.stat({ bigint: true });
        if (!是链接或异常(hst) && hst.isFile() && hst.nlink === 1n && 同身份(身份对象(hst), 条) && Number(hst.size) === 实) {
          const buf = Buffer.alloc(片长);
          const r = await 句柄.read(buf, 0, 片长, 旧);
          if (r && r.bytesRead === 片长 && buf.equals(期待)) {
            await 句柄.truncate(旧);
            const hst2 = await 句柄.stat({ bigint: true });
            符 = Number(hst2.size) === 旧 && 同身份(身份对象(hst2), 条);
          }
        }
      } catch { 符 = false; }
      finally { try { if (句柄) await 句柄.close(); } catch { /* ignore */ } }
      if (!符) { 停用("归属"); return; }             // 证据不足：保留 pending 与文件
      const 快照 = 取快照();
      清单.pending = null;
      if (!(await 提交清单())) 还快照(快照);
      停用("写入");
      return;
    }
  }

  async function 新建日文件(日期) {
    const 快照 = 取快照();
    const 临时名 = "day." + randomBytes(6).toString("hex") + ".tmp";
    const 临时路径 = join(实例目录, 临时名);
    const 目标路径 = 日文件路径(日期);
    let 句柄 = null;
    try {
      if (!(await 核对实例目录())) { 停用("归属"); return false; }
      句柄 = await 异步fs.open(临时路径, "wx", 0o600);       // 受控实例目录内、随机名专属临时日文件
      const st = await 句柄.stat({ bigint: true });
      if (是链接或异常(st) || !st.isFile() || st.nlink !== 1n) { 停用("归属"); return false; }
      const 临身份 = 身份对象(st);
      await 句柄.close(); 句柄 = null;
      // 意图绑定「实际文件身份」（临时对象 dev/ino），并保留到临时硬链接清理完成之后
      清单.新建 = { 日期, 临时名, dev: 临身份.dev, ino: 临身份.ino };
      if (!(await 提交清单())) { 还快照(快照); 停用("写入"); return false; }
      // 排他就位：目标已存在（陌生对象）→ EEXIST 失败，不覆盖
      try { await 异步fs.link(临时路径, 目标路径); }
      catch (e) { 停用(e?.code === "EEXIST" ? "归属" : "写入"); return false; }
      const 目st = await 取大stat(目标路径);
      if (是链接或异常(目st) || !目st.isFile() || !同身份(身份对象(目st), 临身份)) { 停用("归属"); return false; }
      清单.files[日期] = Object.assign(身份对象(目st), { bytes: 0 });
      if (!(await 提交清单())) { 停用("写入"); return false; }   // 登记成功（新建意图仍保留 → 崩溃后可恢复清理）
      // 与恢复路径共用：清理与目标同 inode 的临时硬链接 → 清新建意图 → 提交
      return await 新建收尾(清单.新建, 临身份);
    } catch (e) {
      停用("写入");
      return false;
    } finally {
      try { if (句柄) await 句柄.close(); } catch { /* ignore */ }
    }
  }

  async function 写批(批) {
    if (!(await 核对根目录()) || !(await 核对实例目录()) || !(await 核对密钥文件())) { 停用("归属"); return; }
    // 批次级去重（跨日期同一去重键只认一次）
    const 批已见 = new Set();
    const 分日 = new Map();
    for (const 项 of 批) {
      const 条 = 造条(项.事件, 项.字段, 项.时间);
      const 键 = 条.去重键;
      if (键) {
        if (seen集.has(键) || 批已见.has(键)) continue;
        批已见.add(键);
      }
      if (!分日.has(条.日期)) 分日.set(条.日期, { 行们: [], 键们: new Set() });
      const 组 = 分日.get(条.日期);
      if (键) 组.键们.add(键);
      组.行们.push(条.行);
    }
    for (const [日期, 组] of [...分日].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (组.行们.length === 0) continue;
      const 文本 = 组.行们.join("");
      const 长度 = Buffer.byteLength(文本, "utf8");
      const 文本摘要 = 摘要(文本);
      if (!(await 轮转(日期))) return;
      let 核 = await 核对日文件(日期);
      if (!核) {
        const 已有 = await 取大stat(日文件路径(日期));
        if (已有) { 停用("归属"); return; }
        if (!(await 新建日文件(日期))) return;
        核 = await 核对日文件(日期);
        if (!核) { 停用("归属"); return; }
      }
      if (!(await 腾容量(日期, 长度))) { 停用("容量"); return; }
      const 条 = 清单.files[日期];
      const 旧 = 条.bytes;
      const 新 = 旧 + 长度;
      const 键们 = [...组.键们].filter((k) => !seen集.has(k));
      // 1) 待提交意图（带脱敏摘要）先落盘；去重键尚未提交
      清单.pending = { 日期, dev: 条.dev, ino: 条.ino, 旧, 新, 键: 键们, 摘要: 文本摘要 };
      if (!(await 提交清单())) { 停用("写入"); return; }
      // 2) 句柄追加
      const r = await 追加日文件(日期, 文本);
      if (r.结果 === "好") {
        const 快照 = 取快照();
        for (const k of 键们) seen集.add(k);
        while (seen集.size > 去重表上限) { const 最旧 = seen集.values().next().value; seen集.delete(最旧); }
        条.bytes = 新;
        清单.pending = null;
        if (!(await 提交清单())) { 还快照(快照); 停用("写入"); return; }
        continue;
      }
      if (r.结果 === "归属") { 停用("归属"); return; }
      // 3) 追加报错：按实际文件内容判定
      await 处置追加失败(日期, 文本, 旧, 新, 键们, 文本摘要);
      return;
    }
  }

  // ── 主循环 / 关闭 ───────────────────────────────────────────
  async function 释放写者租约() {
    try {
      if (清单 && 写者身份 && 清单.writer && 清单.writer.id === 写者身份) {
        清单.writer = null;
        await 提交清单();
      }
    } catch { /* ignore */ }
    写者身份 = null;
  }
  function 收尾关闭() {
    if (状态 !== "已关闭") 状态 = "已关闭";
    队列 = [];
    在途数 = 0;
    try { 关闭完成?.(); } catch { /* ignore */ }
  }

  async function 主循环() {
    if (处理中) return;
    处理中 = true;
    try {
      while (状态 === "待定" || 状态 === "启用中") {
        if (状态 === "待定") {
          if (!已确认) break;
          await 初始化();
          if (状态 !== "启用中") break;
          continue;
        }
        if (待复核) {
          待复核 = false;
          if (!(await 隔离检查([根目录, 根真, join(家路径, ".dsh-waybill-stats")]))) { 停用("隔离"); break; }
        }
        if (队列.length === 0) break;
        const 批 = 队列.splice(0, 队列上限);
        在途数 = 批.length;
        await 写批(批);
        在途数 = 0;
        if (状态 !== "启用中") break;
        if (已要求关闭 && 队列.length === 0) break;
      }
    } catch {
      停用("内部");
    } finally {
      // 所有收尾（释放写者租约、清单提交、清理）都在「处理中」为真时完成；
      // 处理中 置回 false 之后才可能解决关闭 Promise，避免关闭提前完成。
      try {
        if (写者身份 && (已要求关闭 || 状态 === "停用" || 状态 === "已关闭")) await 释放写者租约();
      } catch { /* ignore */ }
      const 还需跑 = 已要求关闭 && 状态 === "启用中" && 队列.length > 0 && 状态 !== "停用";
      处理中 = false;
      if (还需跑) { 触发(); return; }
      if (已要求关闭) {
        if (状态 !== "停用") 状态 = "已关闭";
        收尾关闭();
      } else if (状态 === "启用中" && 队列.length > 0) {
        触发();
      }
    }
  }

  function 触发() {
    if (处理中 || 触发中) return;
    if (状态 === "已关闭") return;
    if (状态 === "待定" && !已确认 && !已要求关闭) return;
    if (状态 === "启用中" && 队列.length === 0 && !待复核 && !已要求关闭) return;
    if (状态 === "停用") return;
    触发中 = true;
    Promise.resolve().then(() => { 触发中 = false; return 主循环(); }).catch(() => { /* 主循环内部已兜底 */ });
  }

  // ── 对外接口 ────────────────────────────────────────────────
  function 记录(事件, 字段 = {}) {
    try {
      if (状态 === "停用" || 状态 === "已关闭" || 已要求关闭) return;
      if (!事件表.has(事件)) return;
      if (队列.length + 在途数 >= 队列上限) { 过载提示(); return; }
      队列.push({ 事件, 字段, 时间: new Date().toISOString() });
      触发();
    } catch { /* 记录失败不影响业务 */ }
  }

  function 确认环境() {
    try {
      if (状态 === "停用" || 状态 === "已关闭" || 已要求关闭) return;
      已确认 = true;
      if (状态 === "启用中") 待复核 = true;
      触发();
    } catch { /* ignore */ }
  }

  function 关闭() {
    if (关闭等待) return 关闭等待;
    已要求关闭 = true;
    关闭等待 = new Promise((resolve) => { 关闭完成 = resolve; });
    if (处理中) {
      // 在途操作自然收尾后会解决（finally 里统一处理）
    } else if (状态 === "停用" || 状态 === "已关闭" || (状态 === "待定" && !已确认)) {
      状态 = "已关闭";
      队列 = [];
      try { 关闭完成?.(); } catch { /* ignore */ }
    } else {
      触发();
    }
    return 关闭等待.catch(() => { /* 永不 reject */ });
  }

  return { 记录, 确认环境, 关闭, 是否启用() { return 状态 === "启用中"; } };
}

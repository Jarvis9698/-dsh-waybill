/**
 * 受信宿主专用。路径与库号须由宿主独立保管，不能取自请求或自动推断。
 * SQLite 独占用于防止两个宿主同时接管，不提供操作系统级访问隔离。
 * 只恢复未收尾的目标。一次性邀请在接管时作废，永不从磁盘恢复访问权。
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { hostname } from "node:os";
import { 创建调用授权域 } from "./panel-access.js";
import { 取协调器 } from "./coordinator.js";
import { 规范化路径 } from "./panel-host.js";

const 文件名 = "reservations.sqlite";
const 编号格式 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const 结构 = "CREATE TABLE reservations (id TEXT PRIMARY KEY, entries TEXT NOT NULL, checksum TEXT NOT NULL) STRICT";
const 邀请结构 = "CREATE TABLE invitations (id TEXT PRIMARY KEY, digest TEXT NOT NULL, scope TEXT NOT NULL, deadline INTEGER NOT NULL) STRICT";
const 领取结构 = "CREATE TABLE claims (binding TEXT, revision INTEGER, execution TEXT, checksum TEXT NOT NULL, PRIMARY KEY(binding, revision, execution)) STRICT";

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
export async function 初始化占位库(目录, 建库前复核) {
  let 库;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    建库前复核?.();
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

// 仅供受信宿主首次设置。两处目录都固定物理身份，防止重配或误换目录后使用另一套锁。
function 核对目录分离(stateDir, coordDir) {
  const a = 规范化路径(stateDir), b = 规范化路径(coordDir);
  要求(a && b && a !== b && !a.startsWith(b + "/") && !b.startsWith(a + "/"));
}

function 个人面板位置(stateDir, coordDir) {
  核对目录分离(stateDir, coordDir);
  const 路径 = [stateDir, coordDir].map(p => {
    要求(typeof p === "string" && 目录有效(p) && dirname(p) !== p);
    const stat = lstatSync(p, { bigint: true });
    要求(stat.isDirectory() && stat.ino !== 0n);
    return [p, String(stat.dev), String(stat.ino)];
  });
  return JSON.stringify(路径);
}

export async function 初始化个人面板(stateDir, coordDir, 建库前复核) {
  try {
    要求(目录有效(coordDir) && lstatSync(coordDir).isDirectory() && dirname(coordDir) !== coordDir);
    核对目录分离(stateDir, coordDir);
    const storeId = await 初始化占位库(stateDir, 建库前复核);
    const locationId = 摘要(storeId, 个人面板位置(stateDir, coordDir));
    return { mode: "personal-panel", stateDir, coordDir, storeId, locationId };
  } catch { throw new Error("无法初始化个人面板"); }
}

export function 核对个人面板(config) {
  try {
    const 键 = ["mode", "stateDir", "coordDir", "storeId", "locationId"];
    要求(Object.keys(config).length === 键.length && 键.every(k => Object.hasOwn(config, k) && typeof config[k] === "string"));
    const { mode, stateDir, coordDir, storeId, locationId } = config;
    要求(mode === "personal-panel" && 编号格式.test(storeId));
    要求(locationId === 摘要(storeId, 个人面板位置(stateDir, coordDir)));
    文件身份(stateDir);
    return { 目录: stateDir, 库号: storeId, 协调目录: coordDir };
  } catch { throw new Error("个人面板配置或目录无效"); }
}

// 仅在旧版确认重置期间使用。只读事务持续至配置提交结束，绝不接管、补记或释放旧任务。
export async function 核实旧库空闲(stateDir, coordDir, 工作) {
  const { DatabaseSync } = await import("node:sqlite");
  const 原件 = 文件身份(stateDir);
  const 库 = new DatabaseSync(join(stateDir, 文件名), { readOnly: true });
  try {
    库.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN");
    要求(库.prepare("PRAGMA journal_mode").get().journal_mode === "delete");
    const storeId = 库.prepare("SELECT id FROM reservations").get()?.id;
    要求(typeof storeId === "string" && 编号格式.test(storeId));
    // RC.8 普通模式的占位带有消费者记录。只校验原记录，不装配消费者或接管旧锁。
    const { 目标, 待补 } = 读取占位(库, storeId, undefined, { 旧库只读: true });
    if (目标.size || 待补.size) throw Object.assign(new Error("旧任务未收尾"), { reason: "setup_pending" });
    const config = { mode: "personal-panel", stateDir, coordDir, storeId,
      locationId: 摘要(storeId, 个人面板位置(stateDir, coordDir)) };
    要求(文件身份(stateDir) === 原件);
    return await 工作(config);
  } finally { 库.close(); }
}

// 这些凭据只在独占库内用于重新核对锁。不得交给客户端或收尾依据提供者。
function 还原消费者(c) {
  要求(c && typeof c.coord === "string" && /^[a-f0-9]{64}$/.test(c.coord));
  const 对话 = c.kind === "session";
  if (对话) 要求(c.tree === undefined);
  else 要求(c.kind === undefined && typeof c.tree === "string" && c.tree.startsWith("worktree:") && c.tree.length > 9);
  要求(typeof c.life === "string" && 编号格式.test(c.life) && typeof c.token === "string" && 编号格式.test(c.token));
  要求(typeof c.releasing === "boolean" && !(c.releasing && c.pending));
  let pending = null;
  if (c.pending !== null) {
    const { id, token, releasing, proof, beforeSend } = c.pending;
    要求(typeof id === "string" && 编号格式.test(id));
    if (对话) 要求(token === undefined && releasing === undefined && proof !== undefined);
    else 要求(typeof token === "string" && 编号格式.test(token) && typeof releasing === "boolean");
    // 有此字段的执行只能由执行内核复核，禁止重开后退回旧测试回调。
    if (proof !== undefined) 要求(proof === null || (typeof proof === "string" && /^[a-f0-9]{64}$/.test(proof)));
    if (beforeSend !== undefined) 要求(beforeSend === true && proof === null);
    pending = Object.freeze({
      id, ...(!对话 && { token, releasing }), ...(proof !== undefined && { proof }), ...(beforeSend && { beforeSend }),
    });
  }
  // 保留旧占位的字段和顺序，读取时会逐字节核对序列化结果。
  if (对话) return Object.freeze({ kind: "session", coord: c.coord, life: c.life, token: c.token, pending, releasing: c.releasing });
  return Object.freeze({ coord: c.coord, tree: c.tree, life: c.life, token: c.token, pending, releasing: c.releasing });
}

// 业务计数只存去重键，不另写可漂移的累计值。计数故障不能改变派工、收尾或授权。
function 创建领取簿(库, 库号, 核验库, 待补) {
  const 本期 = new WeakMap();
  const 插入 = 库.prepare("INSERT INTO claims VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const 单查 = 库.prepare("SELECT checksum FROM claims WHERE binding=? AND revision=? AND execution=?");
  const 列出 = 库.prepare("SELECT execution, checksum FROM claims WHERE binding=? AND revision=?");

  function 记入(键) {
    const 文本 = JSON.stringify(键), 校验 = 摘要(库号, 文本);
    try {
      核验库();
      插入.run(...键, 校验);
      要求(单查.get(...键)?.checksum === 校验);
      待补.delete(文本);
    } catch { 待补.set(文本, 键); }
  }
  return {
    领取(范围, id, 已写) {
      if (!本期.has(范围)) 本期.set(范围, new Set());
      // 领取事件出现过但状态落盘未获确认时，不能把缺少记录当成零次。
      本期.get(范围).add(id);
      if (已写) 记入([范围.bindingId, 范围.revision, id]);
    },
    恢复({ bindingId, revision, executionId }) { 记入([bindingId, revision, executionId]); },
    补记() { for (const 键 of 待补.values()) 记入(键); },
    次数(范围, 未决) {
      try {
        核验库();
        const { bindingId, revision } = 范围;
        const 预期 = 本期.get(范围) ?? new Set();
        const 行 = 列出.all(bindingId, revision);
        if (行.length !== 预期.size || (未决 && !预期.has(未决))) return null;
        for (const { execution, checksum } of 行) {
          if (!预期.has(execution) || checksum !== 摘要(库号, JSON.stringify([bindingId, revision, execution]))) return null;
        }
        return 行.length;
      } catch { return null; }
    },
  };
}

// 正常仍用旧版数组。计数表连续写入失败时，随下一次原有占位提交保留最小补记键。
// 释放目标不会删除补记键，已提交但丢失回执的重复插入由主键去重。
function 占位文本(目标, 待补) {
  const entries = [...目标.values()];
  return JSON.stringify(待补.size ? { entries, claims: [...待补.values()] } : entries);
}

function 读取占位(库, 库号, 消费者, { 旧库只读 = false } = {}) {
  要求(库.prepare("PRAGMA integrity_check").get().integrity_check === "ok");
  const 对象 = 库.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
  要求(对象.some(o => o.sql === 结构) && 对象.every(o => o.sql === 结构 || o.sql === 邀请结构 || o.sql === 领取结构));
  const 行 = 库.prepare("SELECT * FROM reservations").all();
  要求(行.length === 1 && 行[0].id === 库号 && 行[0].checksum === 摘要(库号, 行[0].entries));
  const 原文 = JSON.parse(行[0].entries);
  const 列表 = Array.isArray(原文) ? 原文 : 原文.entries;
  const 待补 = new Map();
  for (const 键 of 原文.claims ?? []) {
    要求(Array.isArray(键) && 键.length === 3 && typeof 键[0] === "string" && 编号格式.test(键[0]) &&
      Number.isSafeInteger(键[1]) && 键[1] > 0 && typeof 键[2] === "string" && 编号格式.test(键[2]));
    待补.set(JSON.stringify(键), 键);
  }
  const 目标 = new Map(), 编号 = new Set();
  要求(Array.isArray(列表));
  for (const { sessionId, bindingId, revision, consumer } of 列表) {
    要求(typeof sessionId === "string" && sessionId && sessionId.trim() === sessionId && !sessionId.includes("\0"));
    要求(typeof bindingId === "string" && 编号格式.test(bindingId) && Number.isSafeInteger(revision) && revision > 0);
    要求(!目标.has(sessionId) && !编号.has(bindingId));
    const 项 = { sessionId, bindingId, revision };
    if (consumer !== undefined) {
      要求(消费者 || 旧库只读);
      项.consumer = 还原消费者(consumer);
    }
    目标.set(sessionId, Object.freeze(项));
    编号.add(bindingId);
  }
  要求(占位文本(目标, 待补) === 行[0].entries);
  return { 目标, 待补, 校验值: 行[0].checksum };
}

// 动态入口按会话独占消费者。只有旧项目授权派工时再占工作树。
// 协调目录只能由宿主指定，必须与静态执行端共用。只按已知键访问，不扫描或接管他人的锁。
export function 创建动态消费者(库号, { 协调目录, 读取结单依据, 单次执行, 对话执行 }) {
  要求(typeof 协调目录 === "string" && isAbsolute(协调目录) && 目录有效(协调目录));
  const 协调 = 取协调器(协调目录);
  const life = randomUUID(), 队列 = "dynamic:" + 库号;
  const 处理中 = new Set();
  const 对话执行器 = 对话执行?.自动收尾 === true &&
    ["运行", "复核", "复核领取"].every(k => typeof 对话执行[k] === "function") ? 对话执行 : undefined;
  const 自动 = 单次执行?.自动收尾 === true || !!对话执行器;
  // 重载后没有原授权，只按库内记录选择执行器。缺失对应执行器时不得改走另一种复核。
  const 执行器 = c => c.kind === "session" ? 对话执行器 : 单次执行;
  const 结束 = Promise.withResolvers();
  let 管理, 就绪, 单次占位;
  let 目标, 回写, 定时, 领取簿, 协调范围一致 = false;

  function 目录标记() {
    要求(目录有效(协调目录));
    const s = lstatSync(协调目录, { bigint: true });
    要求(s.ino !== 0n);
    return 摘要(库号, JSON.stringify([协调目录, String(s.dev), String(s.ino)]));
  }
  const coord = 目录标记();
  mkdirSync(协调.锁目录, { recursive: true });
  要求(目录有效(协调.锁目录));
  const 会话键 = id => "session:" + id;
  const 工作树键 = 路径 => "worktree:" + 规范化路径(路径);
  const 同绑定 = (项, 范围) => 项?.bindingId === 范围.bindingId && 项?.revision === 范围.revision;

  function 锁匹配(项, 工作树, 收尾 = false) {
    const c = 项.consumer;
    const 键 = 工作树 ? c.tree : 会话键(项.sessionId);
    const 读 = 协调.读锁(键), v = 读.值;
    // 清锁意图先落库。仅在此后崩溃的重试中，缺失才可视作已经清理，绝不覆盖异主锁。
    if (收尾 && (工作树 ? c.pending : c).releasing && 读.状态 === "不存在") return true;
    return 读.状态 === "好" && v?.键 === 键 && v.队列 === 队列 && v.会话 === 项.sessionId &&
      v.实例 === 项.bindingId && v.生命周期 === c.life &&
      v.编号 === (工作树 ? c.pending.id : 项.bindingId) && v.令牌 === (工作树 ? c.pending.token : c.token);
  }

  function 持有(项, 收尾 = false) {
    try {
      const c = 项?.consumer;
      return !!c && c.coord === coord && 目录标记() === coord && 目录有效(协调.锁目录) &&
        锁匹配(项, false, 收尾) && (c.kind === "session" || !c.pending || 锁匹配(项, true, 收尾));
    } catch { return false; }
  }

  function 有资格(范围) {
    if (!目标 || !协调范围一致) return false;
    const 项 = 目标.get(范围.sessionId);
    if (!项) return 目录标记() === coord && 目录有效(协调.锁目录) &&
      协调.读锁(会话键(范围.sessionId)).状态 === "不存在";
    return 同绑定(项, 范围) && 项.consumer?.life === life && 持有(项) &&
      协调.所有者存活({ 生命周期: life, 进程: process.pid, 主机: hostname() });
  }

  function 取锁(项, 键, 编号) {
    return 协调.尝试取锁(键, {
      队列, 编号, 实例: 项.bindingId, 生命周期: life, 会话: 项.sessionId,
    });
  }

  function 登记(范围) {
    if (!有资格(范围)) return;
    const { 约束 } = 范围;
    let 资源;
    if (约束?.kind === "session") {
      if (!对话执行器) return;
      资源 = { kind: "session" };
    } else {
      if (约束?.kind !== undefined || typeof 约束?.worktree !== "string") return;
      const tree = 工作树键(约束.worktree);
      if (tree.length <= 9) return;
      资源 = { tree };
    }
    const 锁 = 取锁(范围, 会话键(范围.sessionId), 范围.bindingId);
    if (锁.ok) return 还原消费者({ ...资源, coord, life, token: 锁.令牌, pending: null, releasing: false });
  }

  function 清锁(项, 工作树) {
    const c = 项.consumer;
    if (工作树 && c.kind === "session") return false;
    const 键 = 工作树 ? c.tree : 会话键(项.sessionId);
    const 记录 = 工作树 ? c.pending : c;
    if (!持有(项, true)) return false;
    if (记录.releasing && 协调.读锁(键).状态 === "不存在") return true;
    return 协调.释放锁(键, 记录.token, 工作树 ? 记录.id : 项.bindingId);
  }

  async function 派工(范围, 仍有效, 操作, 关闭信号, 进度) {
    const 项 = 目标?.get(范围.sessionId);
    const c = 项?.consumer;
    if (!c || c.kind !== 范围.约束?.kind || !仍有效() || !有资格(范围) || c.pending ||
        (c.kind !== "session" && c.tree !== 工作树键(范围.约束.worktree))) throw new Error("消费者不可派工");
    const 执行 = 执行器(c);
    const 可投递 = 执行 ? typeof 操作 === "string" && 操作.trim() :
      c.kind !== "session" && typeof 读取结单依据 === "function";
    if (!可投递) throw new Error("消费者不可派工");
    const id = randomUUID();
    const 自动投递 = 执行?.自动收尾 === true;
    let pending;
    if (c.kind === "session") pending = { id, proof: null };
    else {
      const 锁 = 取锁(项, c.tree, id);
      if (!锁.ok) throw new Error("工作树不可用");
      pending = { id, token: 锁.令牌, releasing: false, ...(执行 && { proof: null }) };
    }
    // 投递前先留下待核查记录。即使操作抛错、超时或只返回已入队，也不能推断执行已停止。
    处理中.add(id);
    try {
      const 登记项 = 自动投递 ? { ...pending, beforeSend: true } : pending;
      if (!回写(项, { ...项.consumer, pending: 登记项 }) || !仍有效()) throw new Error("无法确认投递资格");
      if (!执行) return await 操作(id);
      let 当前 = 目标.get(范围.sessionId);
      const 仍持锁 = () => 目标?.get(范围.sessionId) === 当前 && 有资格(范围);
      // 只有新入口显式登记的 beforeSend 才是未投递依据。旧记录缺失该字段一律按可能投递处理。
      function 标记投递() {
        if (!当前.consumer.pending.beforeSend || !仍持锁() || !仍有效() ||
            !回写(当前, { ...当前.consumer, pending })) return false;
        if (进度) 进度.可能已投递 = true;
        当前 = 目标.get(范围.sessionId);
        return true;
      }
      const 原范围 = 执行范围(当前);
      const proof = await 执行.运行(原范围, 范围.约束, 操作, 仍有效, 仍持锁, 关闭信号,
        自动投递 ? 标记投递 : undefined, 进度, 已写 => 领取簿.领取(范围, id, 已写));
      if (!proof || !仍持锁() || 当前.consumer.pending.beforeSend ||
          !回写(当前, { ...当前.consumer, pending: { ...pending, proof } })) {
        throw new Error("执行结果待核查");
      }
      if (c.kind !== "session" && 进度?.ref) 进度.交付 = Object.freeze({ 原范围, proof });
      return Object.freeze({ executionId: id });
    }
    finally { 处理中.delete(id); }
  }

  function 身份(项) {
    const { sessionId, bindingId, revision, consumer } = 项;
    return Object.freeze({ sessionId, bindingId, revision, executionId: consumer.pending.id });
  }

  function 执行范围(项) {
    if (项.consumer.kind === "session") return Object.freeze({ kind: "session", ...身份(项), life: 项.consumer.life });
    return Object.freeze({ ...身份(项), tree: 项.consumer.tree, life: 项.consumer.life });
  }

  function 结单成立(项) {
    const 执行 = 执行器(项.consumer);
    if (项.consumer.pending.beforeSend) return 执行?.自动收尾 === true;
    const { proof } = 项.consumer.pending;
    if (proof !== undefined || 执行) {
      return !!proof && 执行?.复核(执行范围(项)) === proof;
    }
    const 请求 = 身份(项);
    const 据 = 读取结单依据(请求);
    return 据 && Object.keys(请求).every(k => 据[k] === 请求[k]) && 据.已确认停止 === true &&
      据.证据已核验 === true && 据.终态已发布 === true;
  }

  function 核实结单(定位) {
    try {
      const 项 = 目标?.get(定位.sessionId);
      const c = 项?.consumer;
      if (!c?.pending || !同绑定(项, 定位) || c.pending.id !== 定位.executionId ||
          处理中.has(c.pending.id) || !持有(项, true)) return false;
      const 请求 = 身份(项);
      处理中.add(请求.executionId);
      try {
        if (!结单成立(项) || 目标?.get(项.sessionId) !== 项 || !持有(项, true)) return false;
        // 对话执行没有额外的锁，只清本次执行。会话锁留到撤权且在途操作归零后再释放。
        if (c.kind === "session") return 回写(项, { ...c, pending: null });
        if (!c.pending.releasing && !回写(项, { ...c, pending: { ...c.pending, releasing: true } })) return false;
        const 最新 = 目标.get(项.sessionId);
        if (!清锁(最新, true)) return false;
        return 回写(最新, { ...c, pending: null });
      } finally { 处理中.delete(请求.executionId); }
    } catch { return false; }
  }

  // 只有原授权域认定撤权、在途归零且仍持有原锁的直接对话，才允许管理者核查。
  function 候选(项) {
    const c = 项?.consumer;
    return c?.kind === "session" && !c.releasing && c.pending?.proof === null &&
      !c.pending.beforeSend && 目标?.get(项.sessionId) === 项 && 持有(项);
  }
  function 待人工核查() {
    if (!就绪?.() || !协调范围一致 || !对话执行器?.核对遗留) return null;
    const 空闲 = 管理.待收尾(true);
    if (!空闲) return null;
    return 空闲.flatMap(x => {
      const 项 = 目标?.get(x.sessionId);
      return 候选(项) && 同绑定(项, x) && !处理中.has(项.consumer.pending.id) ? [身份(项)] : [];
    });
  }
  async function 人工核查(定位, 在位, 预览) {
    const 项 = 目标?.get(定位.sessionId);
    if (!候选(项) || !同绑定(项, 定位) || 项.consumer.pending.id !== 定位.executionId ||
        处理中.has(定位.executionId)) return;
    const { bindingId, revision, executionId } = 定位;
    const 仍有效 = () => 在位() === true && 就绪?.() && 协调范围一致 &&
      管理.待收尾(true)?.some(x => x.sessionId === 项.sessionId && 同绑定(项, x)) && 候选(项);
    处理中.add(executionId);
    try {
      if (!仍有效()) return;
      const 本次 = await 对话执行器.核对遗留(执行范围(项), 仍有效, 预览);
      if (!仍有效() || !本次.收妥()) return;
      if (!预览) return Object.freeze({ turn: 本次.turn, 起点: 本次.起点, 仍相同: 本次.仍相同,
        ...(本次.userAborted === true ? { userAborted: true } : {}) });
      // 已重新核对同一原件和宿主末轮。同步写入原占位，再交由原授权域核验并释放。
      if (!预览.仍相同() || !仍有效() || !回写(项, { ...项.consumer, pending: null })) return;
      return 管理.释放({ bindingId, revision }) === true;
    } finally { 处理中.delete(executionId); }
  }

  function 可释放(范围) {
    const 项 = 目标?.get(范围.sessionId);
    return !!项 && 同绑定(项, 范围) && 持有(项, true) && !项.consumer.pending;
  }

  // 启动时同步处理遗留，之后仅由撤权和操作退出触发。迟到回调不得释放同一会话的新绑定。
  function 收尾(范围) {
    if (!就绪?.() || !管理.待收尾()) return;
    const 项 = 目标?.get(范围.sessionId);
    if (!项 || !同绑定(项, 范围) || !项.consumer || 执行器(项.consumer)?.自动收尾 !== true) return;
    if (项.consumer?.pending && !核实结单(身份(项))) return;
    if (就绪?.()) 管理.释放({ bindingId: 项.bindingId, revision: 项.revision });
  }

  return Object.freeze({
    连接(表, 保存, 域管理, 记录, 占位) {
      单次占位 = 占位;
      目标 = 表;
      领取簿 = 记录;
      回写 = 保存;
      管理 = 域管理;
      // 旧库缺少协调依据或换了协调目录时，不能确定其他目标会不会共用旧工作树。
      协调范围一致 = [...表.values()].every(x => x.consumer?.coord === coord);
      协调.登记生命周期(life);
      // 仅复核本实例登记的资源，使正在长等的调用不必靠下一次请求才能得知失效。
      定时 = setInterval(() => {
        for (const 项 of 表.values()) {
          if (项.consumer?.life !== life) continue;
          try { if (有资格(项)) continue; } catch { /* 资格未知按失效处理 */ }
          管理.撤销({ bindingId: 项.bindingId, revision: 项.revision });
        }
      }, 1000).unref();
    },
    单次对话(target, 复核, 工作) {
      if (!对话执行器 || !就绪?.()) return "not_sent";
      return 单次占位(target, 复核, 工作, 收尾);
    },
    启动收尾(核验) {
      要求(自动 && 目标 && !就绪 && 核验());
      就绪 = 核验;
      for (const 项 of [...目标.values()]) {
        const p = 项.consumer?.pending;
        if (p && !p.beforeSend && p.proof !== undefined) {
          try {
            const 范围 = 执行范围(项);
            if (执行器(项.consumer)?.复核领取(范围) === true) 领取簿.恢复(范围);
          } catch { /* 缺少本执行的领取依据时不补记，原收尾仍须独立核验。 */ }
        }
        收尾(项);
      }
      要求(就绪?.() && 管理.待收尾());
    },
    安排收尾: 自动 ? 范围 => queueMicrotask(() => 收尾(范围)) : undefined,
    已关闭: 结束.promise,
    登记, 有资格, 派工, 核实结单, 可释放, 待人工核查, 人工核查,
    调用次数(范围) {
      const 项 = 目标?.get(范围.sessionId);
      if (!同绑定(项, 范围) || 项.consumer?.life !== life) return null;
      const p = 项.consumer.pending;
      return 领取簿.次数(范围, p && !p.beforeSend && !处理中.has(p.id) ? p.id : null);
    },
    待核查执行: () => 目标 ? [...目标.values()].filter(x => x.consumer?.pending).map(身份) : null,
    释放(范围) {
      if (!可释放(范围)) return false;
      const 项 = 目标.get(范围.sessionId);
      if (!项.consumer.releasing && !回写(项, { ...项.consumer, releasing: true })) return false;
      return 清锁(目标.get(范围.sessionId), false);
    },
    撤回新锁: 清锁,
    关闭() {
      clearInterval(定时);
      协调.注销生命周期(life);
      目标 = 回写 = 管理 = 就绪 = 领取簿 = undefined;
      结束.resolve();
    },
  });
}

/** 打开失败须保持拒绝。禁止改用新目录、空库或内存域重试。 */
export async function 创建持久调用授权域({ 目录, 库号, 提问保护, 消费者 }, 策略) {
  let 库;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    要求(typeof 库号 === "string" && 编号格式.test(库号));
    const 身份 = 文件身份(目录);
    库 = new DatabaseSync(join(目录, 文件名));
    独占(库);
    const { 目标, 待补, 校验值 } = 读取占位(库, 库号, 消费者);
    // 同一个独占事务内兼容旧库，崩溃前签发但未消费的邀请也不跨宿主恢复。
    if (库.prepare("SELECT 1 FROM sqlite_schema WHERE name='invitations'").get()) 库.exec("DELETE FROM invitations");
    else 库.exec(邀请结构);
    if (!库.prepare("SELECT 1 FROM sqlite_schema WHERE name='claims'").get()) 库.exec(领取结构);
    库.exec("COMMIT");
    const 查询 = 库.prepare("SELECT checksum FROM reservations WHERE id=?");
    const 更新 = 库.prepare("UPDATE reservations SET entries=?, checksum=? WHERE id=? AND checksum=?");
    let 校验 = 校验值;
    const 领取簿 = 创建领取簿(库, 库号, 核验库, 待补);

    function 核验库() {
      要求(文件身份(目录) === 身份 && 查询.get(库号)?.checksum === 校验);
    }
    function 核对({ sessionId, bindingId, revision }) {
      核验库();
      const 旧 = 目标.get(sessionId);
      要求(旧 && 旧.bindingId === bindingId && 旧.revision === revision);
    }
    function 提交(未写入) {
      领取簿.补记();
      const 文本 = 占位文本(目标, 待补);
      const 下次 = 摘要(库号, 文本);
      try { 要求(更新.run(文本, 下次, 库号, 校验).changes === 1); }
      catch (e) {
        // 只有独占库仍是原版本，且尚未调用投递处理器时，才能撤回刚刚取得的锁。
        if (未写入) {
          核验库();
          未写入();
        }
        throw e;
      }
      校验 = 下次;
      核验库();
      要求(库.prepare("SELECT entries FROM reservations WHERE id=?").get(库号)?.entries === 文本);
    }
    核验库();
    领取簿.补记();
    提问保护?.恢复(目标.keys());
    const 域 = 创建调用授权域(策略, {
      遗留: Array.from(目标.values(), ({ sessionId, bindingId, revision }) => Object.freeze({ sessionId, bindingId, revision })),
      核验库,
      核对,
      登记(范围) {
        const { sessionId, bindingId, revision } = 范围;
        核验库();
        要求(!目标.has(sessionId));
        const 项 = { sessionId, bindingId, revision };
        if (消费者) {
          项.consumer = 消费者.登记(范围);
          if (!项.consumer) return false;
        }
        // 仅在批准进入同步登记后限制提问。写入结果不确定时保留，待独占接管核实。
        提问保护?.占用(sessionId);
        目标.set(sessionId, Object.freeze(项));
        提交(消费者 && (() => 消费者.撤回新锁(项, false)));
      },
      释放(范围) {
        核对(范围);
        if (消费者 && !消费者.释放(范围)) return false;
        目标.delete(范围.sessionId);
        提交();
        提问保护?.释放(范围.sessionId);
      },
      安排收尾: 消费者?.安排收尾,
      关闭() {
        try { 提问保护?.关闭(); }
        finally { try { 库.close(); } finally { 消费者?.关闭(); } }
      },
    });
    消费者?.连接(目标, (项, 新状态) => {
      try {
        核对(项);
        要求(目标.get(项.sessionId) === 项);
        const 新项 = Object.freeze({ ...项, consumer: 还原消费者(新状态) });
        目标.set(项.sessionId, 新项);
        const 取得工作树锁 = 新状态.kind !== "session" && !项.consumer.pending && 新状态.pending;
        提交(取得工作树锁 ? () => 消费者.撤回新锁(新项, true) : null);
        return true;
      } catch { 域.管理.关闭(); return false; }
    }, 域.管理, 领取簿, 域.单次占位);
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

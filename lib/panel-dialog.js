// 受信宿主的按对话执行器。仅收尾依据持久化，任务和答复正文不进入执行目录。
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { 原子写文件 } from "./atomic.js";
import { 服务身份 } from "./panel-host.js";

const 编号格式 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const 最多字节 = 64 * 1024;
const 收尾时限 = 5000;
const 最长空闲等待 = 30000;
const 到期 = Symbol("到期");
const 相关事件 = new Set(["turn/start", "turn/end", "step/start", "user/message", "assistant/message",
  "assistant/attempt", "tool/call", "tool/result", "agent/inbox/spliced"]);
const 非负整数 = x => Number.isSafeInteger(x) && x >= 0;
const 终态表 = new Map([
  ["completed", "已完成"], ["aborted", "已中断"], ["error", "失败"],
  ["max-tokens", "失败"], ["blocked", "失败"], ["timeout", "超时"], ["removed", "未开始"],
]);
function 要求(ok) {
  if (!ok) throw new Error("对话执行依据不完整");
}

// 只有占位库内的原任务摘要可以放行。领取记录独立写入，允许投递调用尚未返回就同步领取。
function 执行记录({ 目录, 库号 }, 范围) {
  const { kind, sessionId, bindingId, revision, executionId, life } = 范围;
  要求(kind === "session" && typeof sessionId === "string" && sessionId &&
    非负整数(revision) && [bindingId, executionId, life].every(x => typeof x === "string" && 编号格式.test(x)));
  const 原范围 = { kind, sessionId, bindingId, revision, executionId, life };
  要求(isDeepStrictEqual(原范围, 范围));
  const 路径 = join(目录, executionId);
  const 摘要 = 值 => createHash("sha256").update(库号).update(JSON.stringify(值)).digest("hex");
  const 目录有效 = p => isAbsolute(p) && realpathSync.native(p) === p && lstatSync(p).isDirectory();
  function 读取(文件) {
    要求(目录有效(目录) && 目录有效(路径));
    const p = join(路径, 文件);
    const 信息 = lstatSync(p);
    要求(信息.isFile() && 信息.nlink === 1 && 信息.size <= 16384);
    const 文本 = readFileSync(p, "utf8");
    const { data, checksum } = JSON.parse(文本);
    要求(checksum === 摘要([原范围, 文件, data]) && 文本 === JSON.stringify({ data, checksum }));
    return data;
  }
  function 保存(文件, data, 核对) {
    const 文本 = JSON.stringify({ data, checksum: 摘要([原范围, 文件, data]) });
    要求(目录有效(目录) && 目录有效(路径) &&
      原子写文件(join(路径, 文件), 文本, () => 目录有效(目录) && 目录有效(路径) && 核对(), { 不覆盖: true }).ok);
    要求(isDeepStrictEqual(读取(文件), data));
  }
  function 投递() {
    const x = 读取("intent.json");
    要求(isDeepStrictEqual(x.scope, 原范围) && 非负整数(x.createdAt) && typeof x.messageId === "string" && x.messageId);
    return x;
  }
  function 领取() {
    const x = 读取("claim.json");
    要求(非负整数(x.turn) && x.messageId === 投递().messageId);
    return x;
  }
  function 复核() {
    const 原 = 投递(), 止 = 读取("stop.json");
    要求(止.messageId === 原.messageId && 终态表.has(止.reason));
    if (止.reason === "removed") {
      要求(止.turn === null && !lstatSync(join(路径, "claim.json"), { throwIfNoEntry: false }));
    } else 要求(领取().turn === 止.turn);
    return 摘要([原, 止]);
  }
  return {
    开始(messageId, createdAt, 核对) {
      要求(目录有效(目录) && 核对());
      mkdirSync(路径, { mode: 0o700 });
      保存("intent.json", { scope: 原范围, messageId, createdAt }, 核对);
    },
    领取(messageId, turn, 核对) {
      保存("claim.json", { messageId, turn }, () => 投递().messageId === messageId && 核对());
    },
    已领取: (id, turn) => { const x = 领取(); return x.messageId === id && x.turn === turn; },
    同一意图: id => 投递().messageId === id,
    结单(messageId, turn, reason, 核对) {
      保存("stop.json", { messageId, turn, reason }, 核对);
      return 复核();
    },
    复核,
    复核领取: 领取,
  };
}

// DSH 将部分宿主输入也记录为 user/message。只认已知上下文，其他输入不可冒充本次领取。
// skill-catalog 是目录快照。用户明确输入 /技能名 的 skill-invocation 属于另一条指令。
function 宿主上下文({ source, role }) {
  if (role !== "user") return false;
  switch (source?.kind) {
    case "runtime-context": case "time-context": case "tmux-context":
    case "latest-reminder": case "todo-reminder": return source.form === "snapshot";
    case "skill-catalog": return source.form === "catalog";
    case "agent-instructions": return source.form === "instructions" || source.form === "notice";
    case "action-cards": case "model-selection": case "plan-mode": case "repeat-tool-reminder":
    case "cua-activity": case "cua-held-inputs": case "cua-inputs-released": return source.form === "notice";
    case "working-directory": case "ptc-mode": case "user-approval": return true;
    default: return false;
  }
}

// 量身模式在压缩后的步骤中恢复工具目录和工作上下文。只接受宿主实测的单文本快照，
// 不放宽投递前收件箱、原任务身份或其它 user/message 的判断。
function 量身步骤上下文(消息) {
  const { id, role, source, content } = 消息;
  if (source?.kind !== "liangshen-tool-catalog" && source?.kind !== "liangshen-working-context") return false;
  return role === "user" && typeof id === "string" && 编号格式.test(id) &&
    Object.keys(消息).length === 4 && Object.keys(source).length === 1 &&
    Array.isArray(content) && content.length === 1 && content[0]?.type === "text" &&
    Object.keys(content[0]).length === 2 && typeof content[0].text === "string" && !!content[0].text.trim();
}

// 不能回退到较早步骤的工作说明。按完整 Unicode 字符保留本步骤的文本块，排除推理和工具。
function 最终文本({ interrupted, message }) {
  if (interrupted || !Array.isArray(message?.content) || message.role !== "assistant" ||
      message.source?.kind !== "model" ||
      message.content.some(x => x?.type === "tool-call")) return;
  const 字节 = Buffer.alloc(最多字节);
  let 长度 = 0, truncated = false;
  for (const 块 of message.content) {
    if (块?.type !== "text") continue;
    if (typeof 块.text !== "string" || !块.text.isWellFormed()) return;
    const 增量 = 字节.write(块.text, 长度, 最多字节 - 长度, "utf8");
    长度 += 增量;
    if (增量 < Buffer.byteLength(块.text)) { truncated = true; break; }
  }
  const text = 字节.toString("utf8", 0, 长度);
  if (text.trim()) return Object.freeze({ text, truncated });
}

function 收件箱(代理) {
  const 盒 = 代理.inbox;
  const a = 盒?.nextTurn, b = 盒?.nextStep;
  要求(Array.isArray(a) && Array.isArray(b));
  return [...a, ...b];
}

export function 创建对话执行器(ctx, 库, 任务时限, 创建消息) {
  async function 运行(范围, 约束, 正文, 仍有效, 仍持锁, 关闭, 标记投递, 进度, 记录领取) {
    const { sessionId, executionId } = 范围;
    const 记录 = 执行记录(库, 范围);
    要求(约束.kind === "session" && 非负整数(约束.createdAt) && 仍有效() && 仍持锁() && !关闭.aborted);
    const 控制器 = ctx.get("sessionController"), 会话 = ctx.get("sessions"), 代理表 = ctx.get("agents");
    const live = 会话.get(sessionId);
    const 截止 = performance.now() + 任务时限, 超时原因 = "任务超时：" + executionId;
    const 结束 = Promise.withResolvers(), 中止 = Promise.withResolvers();
    let 代理, 消息, 注销, 冲突 = false, 已退出 = false;
    let 已调用 = false, 已投递 = false, 已领取 = false, 轮次 = null, 步骤 = null;
    let 停止中 = false, 摘除中 = false, 结束原因, 答复;
    function 在位() {
      return !已退出 && !冲突 && !关闭.aborted && 仍持锁() === true &&
        服务身份(ctx.get("sessionController")) === 服务身份(控制器) &&
        服务身份(ctx.get("sessions")) === 服务身份(会话) &&
        服务身份(ctx.get("agents")) === 服务身份(代理表) &&
        会话.get(sessionId) === live && live?.id === sessionId && live.header?.id === sessionId &&
        live.header.createdAt === 约束.createdAt &&
        (!代理 || (代理.session === live && 代理表.get(sessionId) === 代理));
    }
    function 可投() {
      return 在位() && 仍有效() === true && performance.now() < 截止 &&
        代理.status === "idle" && 代理.inbox.nextTurn.length === 0 && 收件箱(代理).every(宿主上下文);
    }
    function 停止() {
      冲突 = true;
      答复 = undefined;
      中止.resolve();
    }
    async function 等(p, 期限 = 截止) {
      let 计时;
      try {
        const r = await Promise.race([
          Promise.resolve(p).then(value => ({ value })),
          中止.promise,
          new Promise(resolve => {
            计时 = setTimeout(() => resolve(到期), Math.max(0, Math.ceil(期限 - performance.now())));
            计时.unref?.();
          }),
        ]);
        要求(r && 在位());
        if (r === 到期 || performance.now() >= 期限) throw 到期;
        return r.value;
      } finally { clearTimeout(计时); }
    }
    function 事件(session, { type, data, surfaceOp }) {
      if (已退出 || 冲突 || !相关事件.has(type) || (session !== live && session?.id !== sessionId)) return;
      try {
        要求(session === live && 在位());
        // 压缩与上下文替换只影响模型可见内容，不代表再次领取或面向用户的新答复。
        if (surfaceOp?.op === "replace" &&
            (type === "user/message" || type === "assistant/message" || type === "tool/result")) return;
        if (type === "agent/inbox/spliced") {
          if ((已领取 || 摘除中) && data.inserted?.some(x => x.id === 消息.id)) 停止();
          return;
        }
        if (type === "turn/start") {
          要求(已调用 && 轮次 === null && 非负整数(data.turn) && !摘除中);
          轮次 = data.turn;
        } else if (type === "user/message") {
          要求(surfaceOp === "append" && 轮次 !== null && !结束原因 && !摘除中);
          if (data.id !== 消息.id && (宿主上下文(data) ||
              (步骤 !== null && 量身步骤上下文(data)))) return;
          要求(!已领取 && data.id === 消息.id && data.role === "user" &&
            isDeepStrictEqual(data.source, 消息.source) && isDeepStrictEqual(data.content, 消息.content));
          已领取 = true;
          let 已写 = false;
          try {
            记录.领取(消息.id, 轮次, 在位);
            已写 = true;
            if (进度) 进度.已领取 = true;
          } finally { 记录领取(已写); }
        } else if (type === "step/start") {
          要求(轮次 !== null && data.turn === 轮次 && 非负整数(data.step) && !结束原因);
          步骤 = data.step;
          答复 = undefined;
        } else if (type === "assistant/message") {
          要求(已领取 && data.turn === 轮次 && !结束原因);
          答复 = surfaceOp === "append" && 步骤 !== null && data.step === 步骤 ? 最终文本(data) : undefined;
        } else if (type === "assistant/attempt" || type === "tool/call" || type === "tool/result") {
          答复 = undefined;
        } else if (type === "turn/end") {
          要求(已领取 && data.turn === 轮次 && !结束原因);
          const 因 = data.reason?.kind;
          要求(终态表.has(因) && 因 !== "timeout" && 因 !== "removed");
          if (停止中) {
            const 来源 = data.reason.reason;
            要求(因 === "aborted" && 来源?.kind === "hook" && 来源.reason === 超时原因);
          }
          结束原因 = 因;
          结束.resolve();
        }
      } catch { 停止(); }
    }
    function 已离队() {
      return 在位() && !收件箱(代理).some(x => x.id === 消息.id);
    }
    async function 收尾(原因, 期限) {
      // turn/end 不代表已持久化，且收到中断回执时代理仍可能在工作。
      const 摘除 = 原因 === "removed";
      function 可信() {
        return 已投递 && 已离队() && performance.now() < 期限 &&
          (摘除 ? !已领取 && 轮次 === null && 记录.同一意图(消息.id) :
            已领取 && 结束原因 && 代理.status === "idle" && 记录.已领取(消息.id, 轮次));
      }
      if (!摘除) {
        要求(在位() && 结束原因);
        const 等待 = 代理.whenIdle();
        要求(typeof 等待?.then === "function" && await 等(等待, 期限) === undefined);
      }
      要求(可信() && await 等(会话.flush(live), 期限) === true && 可信());
      const proof = 记录.结单(消息.id, 轮次, 原因, 可信);
      要求(可信());
      if (进度) {
        进度.终态 = 终态表.get(原因);
        if (原因 === "completed" && 答复 && 仍有效()) 进度.答复 = 答复;
      }
      return proof;
    }
    async function 到期收尾() {
      要求(已投递 && 在位() && 仍有效() && !结束原因);
      const 期限 = performance.now() + 收尾时限;
      if (已领取) {
        要求(记录.已领取(消息.id, 轮次) && 代理.status === "running" && 已离队() && !结束原因);
        停止中 = true;
        const 请求 = 代理.cancel({ kind: "hook", reason: 超时原因 }, { keepInbox: true });
        要求(await 等(请求, 期限) === undefined);
        await 等(结束.promise, 期限);
        要求(结束原因 === "aborted");
        return 收尾("timeout", 期限);
      }
      // 只能摘除本次仍完整在队的原件。不得清队、摘取改写件或干预其它任务。
      const 原件 = 收件箱(代理).filter(x => x.id === 消息.id);
      要求(原件.length === 1 && isDeepStrictEqual(原件[0], 消息) && 记录.同一意图(消息.id) &&
        在位() && !已领取 && 轮次 === null);
      摘除中 = true;
      const r = 代理.inbox.remove(消息.id);
      if (typeof r?.then === "function") Promise.resolve(r).catch(() => {});
      要求(r === true && 已离队());
      return 收尾("removed", 期限);
    }
    关闭.addEventListener("abort", 停止, { once: true });
    try {
      要求(在位() && typeof 会话.flush === "function");
      const 解析 = await 等(控制器.resolveAgent(sessionId));
      代理 = 解析?.agent;
      要求(!解析?.error && 代理 && typeof 代理.followup === "function" && typeof 代理.whenIdle === "function" && 可投());
      消息 = 创建消息(executionId, 正文);
      要求(typeof 消息.id === "string" && 消息.id);
      记录.开始(消息.id, 约束.createdAt, 可投);
      注销 = ctx.on("session/event", 事件);
      要求(typeof 注销 === "function" && 可投() && 标记投递() === true && 可投());
      // 与占位库中的投递标记之间不得让出。之后任何不确定结果都保留待核查。
      已调用 = true;
      await 等(代理.followup(消息));
      要求(await 等(会话.flush(live)) === true);
      已投递 = true;
      await 等(结束.promise);
      return await 收尾(结束原因, Math.min(截止, performance.now() + 最长空闲等待));
    } catch (e) {
      if (e === 到期) return await 到期收尾();
      throw e;
    } finally {
      已退出 = true;
      关闭.removeEventListener("abort", 停止);
      注销?.();
    }
  }
  return Object.freeze({
    自动收尾: true, 运行,
    复核(范围) { try { return 执行记录(库, 范围).复核(); } catch { return null; } },
    复核领取(范围) { try { return !!执行记录(库, 范围).复核领取(); } catch { return false; } },
  });
}

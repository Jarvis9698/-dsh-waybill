// 动态交付仅在原客户端的任务表内寻址。外部字段永远不参与文件名或路径拼接。
import { createHash } from "node:crypto";

const 摘要 = data => createHash("sha256").update(data).digest("hex");
const 拒绝 = Object.freeze({ state: "unavailable" });
const 不可用 = Object.freeze({ state: "not_collected" });
const 结单 = new Set(["completed", "failed", "interrupted", "timeout"]);

// 仅识别原轮次最后一行的可选自述。失败片段不进默认回执，也不解析自然语言推断测试通过。
export function 取测试自述(text) {
  const 末段 = text.trimEnd();
  const 行 = 末段.slice(末段.lastIndexOf("\n") + 1);
  const 前缀 = "WAYBILL_REPORT ";
  if (!行.startsWith(前缀) || Buffer.byteLength(行) > 16384) return;
  try {
    const x = JSON.parse(行.slice(前缀.length));
    const 值 = ["passed", "failed", "unknown"];
    if (!x || !值.includes(x.first) || !值.includes(x.retest) || typeof x.decision !== "boolean" ||
        Object.keys(x).some(k => !["first", "retest", "decision", "failure"].includes(k)) ||
        (x.failure !== undefined && (typeof x.failure !== "string" || x.first !== "failed"))) return;
    return Object.freeze({ first: x.first, retest: x.retest, decision: x.decision, failure: x.failure });
  } catch { return; }
}

export function 取证参数有效(x) {
  return Object.keys(x).length === (x.part === "file" ? 9 : 8) &&
    ["full", "index", "file", "patch", "failure"].includes(x.part) &&
    (x.part !== "file" || (Number.isSafeInteger(x.file) && x.file >= 0)) &&
    typeof x.ref === "string" && Number.isSafeInteger(x.offset) && x.offset >= 0 &&
    Number.isInteger(x.limit) && x.limit >= 1 && x.limit <= 11264;
}

// 以采集时记录的字节边界提取，避免用提交正文或补丁内容中的同名标题定位。
function 材料(证, 原件, 边界, part) {
  if (!边界 || 边界.digest !== 证.diff摘要 || 原件.length !== 证.diff字节 || 摘要(原件) !== 边界.digest) return;
  const { start, patch, end } = 边界;
  if (!(0 <= start && start <= patch && patch <= end && end <= 原件.length)) return;
  const full = 原件.subarray(start);
  const data = 证.补丁字节 === null ? null : 原件.subarray(patch, end);
  if (["full", "patch", "failure"].includes(part)) return { full, patch: data };
  const 文件 = [], 索引 = [];
  let added = 0, deleted = 0, 块内 = false;
  // 逐行移动字节偏移，避免拆分中文字符。只统计 hunk 内的文本改动。
  for (let i = 0; data && i < data.length;) {
    const n = data.indexOf(10, i), next = n < 0 ? data.length : n + 1;
    const 行 = data.toString("utf8", i, next);
    if (行.startsWith("diff --git ")) {
      if (part === "index") 索引.push(文件.length + "\t" + 行);
      文件.push(i);
      块内 = false;
    } else if (行.startsWith("@@ ")) 块内 = true;
    else if (块内 && 行.startsWith("+")) added++;
    else if (块内 && 行.startsWith("-")) deleted++;
    i = next;
  }
  const 已识别 = data && (!data.length || 文件[0] === 0);
  return { full, patch: data, 文件, 索引, 已识别, added, deleted };
}

function 生成(x, 项, 读) {
  const state = 项.结果 ?? (项.已领取 ? "running" : "accepted");
  const base = { taskId: x.taskId, state };
  if (!结单.has(state)) {
    if (x.op !== "result") return 拒绝;
    if (state === "expired_unclaimed" && !读()?.未领取) return 拒绝;
    const cleanup = state === "not_sent" ? "not_sent" : state === "expired_unclaimed" ? "unclaimed" :
      state === "needs_review" ? "needs_review" : "pending";
    return { ...base, cleanup, delivery: null, ...(state === "needs_review" && 项.缺口 && { observation: 项.缺口 }) };
  }
  const 快照 = 读();
  if (!快照?.证 || 快照.证.采集代次 !== 1 || 快照.证.证据完整 !== true || 快照.证.补丁截断) return 拒绝;
  const { 证, 原件 } = 快照;
  const m = 材料(证, 原件, 项.边界, x.part);
  if (!m) return 拒绝;
  const 报 = 项.自述;
  if (x.op === "result") {
    const 统计 = m.已识别 && !证.补丁截断;
    return { ...base, cleanup: "released", delivery: {
      ref: 项.ref, generation: 证.采集代次, sha256: 摘要(m.full), bytes: m.full.length,
      complete: 证.证据完整, truncated: 证.补丁截断, gaps: 证.采集失败项.map(k => k === "补丁截断" ? "truncated" : k),
      dirtyBaseline: 证.起始脏, patchBytes: 证.补丁字节,
      commits: 证.采集失败项.includes("log") ? null : 证.提交数,
      untracked: 证.采集失败项.includes("status") ? null : 证.未跟踪数,
      files: 统计 ? m.文件.length : null, added: 统计 ? m.added : null, deleted: 统计 ? m.deleted : null,
      tests: { source: 报 ? "self_report" : "unknown", first: 报?.first ?? "unknown",
        retest: 报?.retest ?? "unknown", failureAvailable: !!报?.failure },
      decision: 报?.decision ?? null,
    } };
  }
  const { part, offset, limit, ref, file } = x;
  if (ref !== 项.ref) return 拒绝;
  let data;
  if (part === "failure") data = 报?.failure && Buffer.from(报.failure);
  else if (part === "file" || part === "index") {
    if (!m.已识别) return 不可用;
    if (part === "file" && file >= m.文件.length) return 拒绝;
    data = part === "index" ? Buffer.from(m.索引.join("")) : m.patch.subarray(m.文件[file], m.文件[file + 1]);
  } else data = m[part];
  if (!data) return 不可用;
  if (offset && offset >= data.length) return 拒绝;
  const chunk = data.subarray(offset, offset + limit), end = offset + chunk.length;
  return { state: "page", taskId: x.taskId, ref, part, ...(part === "file" && { file }),
    offset, bytes: chunk.length, total: data.length, sha256: 摘要(data), next: end < data.length ? end : null,
    truncated: false, chunkSha256: 摘要(chunk), data: chunk.toString("base64") };
}

// 在最后一次权限核对时同步重读并核验。同一任务不缓存大补丁、页内容或授权结论。
export function 交付答复(x, 项, 读) {
  try {
    const r = 生成(x, 项, 读);
    return Buffer.byteLength(JSON.stringify(r) + "\n") <= (x.op === "result" ? 2048 : 16384) ? r : 拒绝;
  } catch { return 拒绝; }
}

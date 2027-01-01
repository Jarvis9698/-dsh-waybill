// 用量01。只消费调用方提供的脱敏汇总，不读取对话、项目、客户端或本机统计目录。
import { pathToFileURL } from "node:url";

const 指标 = [
  "strongTokens", "strongInput", "strongCacheRead", "strongCacheWrite", "strongOutput",
  "strongCalls", "waitModelCalls", "programPolls", "toolReturns", "replyBytes",
  "dshTokens", "dshInput", "dshCacheRead", "dshCacheWrite", "dshOutput", "dshCalls", "dshMicroCny",
  "elapsedMs",
];
const 组号 = ["A", "B", "C"];
const 阶段 = ["设计", "执行", "转发", "等待", "返修", "验收", "接手"];
const 有效编号 = x => typeof x === "string" && /^[a-z0-9_-]{1,48}$/.test(x);
const 字段合规 = (x, keys) => x && typeof x === "object" && !Array.isArray(x) &&
  Object.keys(x).every(k => keys.includes(k));
function 要求(x) { if (!x) throw new Error("用量样本不符合格式或存在重复目标"); }

function 求和(值) {
  if (!值.length || 值.includes(null)) return null;
  const 总量 = 值.reduce((s, n) => s + n, 0);
  要求(Number.isSafeInteger(总量));
  return 总量;
}

function 目标记录(x) {
  要求(字段合规(x, ["group", "goal", "basis", "outcome", "matched", "steps"]) &&
    组号.includes(x.group) && 有效编号(x.goal) && (x.basis === null || 有效编号(x.basis)) &&
    ["passed", "failed", "pending"].includes(x.outcome) && typeof x.matched === "boolean" &&
    Array.isArray(x.steps) && x.steps.length > 0);
  const 行 = new Set();
  for (const s of x.steps) {
    要求(字段合规(s, ["part", "stage", ...指标]) && 有效编号(s.part) &&
      !行.has(s.part) && 阶段.includes(s.stage));
    行.add(s.part);
    for (const k of 指标) {
      const v = s[k];
      要求(v == null || (Number.isSafeInteger(v) && v >= 0));
    }
  }
  // 不将缓存再加进输入。仅接收已按同一口径去重的总量。缺一段即未知。
  const 总计 = Object.fromEntries(指标.map(k => [k, 求和(x.steps.map(s => s[k] ?? null))]));
  return { 结果: x.outcome, 条件: x.basis, 已核对: x.matched, 总计 };
}

function 汇总(组) {
  const 目标 = [...组.values()];
  const 通过 = 目标.filter(t => t.结果 === "passed").length;
  const 失败 = 目标.filter(t => t.结果 === "failed").length;
  const 总计 = {}, 每通过目标 = {};
  for (const k of 指标) {
    总计[k] = 求和(目标.map(t => t.总计[k]));
    每通过目标[k] = 通过 && 总计[k] !== null ? 总计[k] / 通过 : null;
  }
  return {
    样本: 组.size, 通过, 失败, 未完成: 组.size - 通过 - 失败,
    通过率: 组.size ? 通过 / 组.size : null, 总计, 每通过目标,
  };
}

function 比较(左, 右, a, b) {
  const 原因 = new Set();
  if (!左.size || !右.size) 原因.add("缺少对照组");
  if (左.size !== 右.size) 原因.add("目标不匹配");
  for (const [编号, x] of 左) {
    const y = 右.get(编号);
    if (!y) { 原因.add("目标不匹配"); continue; }
    if (!x.已核对 || !y.已核对 || !x.条件 || x.条件 !== y.条件) 原因.add("条件或计量口径未核实");
    if (x.结果 !== y.结果 || x.结果 === "pending") 原因.add("验收结果不同或未收尾");
  }
  if (!a.通过 || !b.通过) 原因.add("无通过目标");
  const 变化率 = {};
  for (const k of ["strongTokens", "strongCalls", "dshTokens", "dshMicroCny", "elapsedMs"]) {
    const 基线 = a.每通过目标[k], 现值 = b.每通过目标[k];
    变化率[k] = !原因.size && 基线 > 0 && 现值 !== null ? (现值 - 基线) / 基线 : null;
  }
  return { 不可比原因: [...原因], 变化率 };
}

export function 用量对照(样本) {
  要求(Array.isArray(样本) && 样本.length > 0 && 样本.length <= 10000);
  const 表 = Object.fromEntries(组号.map(k => [k, new Map()]));
  for (const x of 样本) {
    const 记录 = 目标记录(x);
    const 组 = 表[x.group];
    要求(!组.has(x.goal));
    组.set(x.goal, 记录);
  }
  const 结果 = Object.fromEntries(组号.map(k => [k, 汇总(表[k])]));
  const 比 = (a, b) => 比较(表[a], 表[b], 结果[a], 结果[b]);
  return { 分组: 结果, 对照: { A到B: 比("A", "B"), A到C: 比("A", "C"), B到C: 比("B", "C") } };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    要求(process.argv.length === 2 && !process.stdin.isTTY);
    const 数据 = [];
    let 大小 = 0;
    for await (const b of process.stdin) {
      大小 += b.length;
      要求(大小 <= 4 * 1024 * 1024);
      数据.push(b);
    }
    const 输入 = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(数据));
    console.log(JSON.stringify(用量对照(JSON.parse(输入))));
  } catch {
    console.error("请检查脱敏样本格式、计量值、目标和阶段编号是否重复。");
    process.exitCode = 2;
  }
}

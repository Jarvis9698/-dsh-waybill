// 只读 tgz（gzip + POSIX ustar）解析 + 严格结构校验：核验本轮自己生成的包，不依赖系统 tar 和第三方库。
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";

const 是空块 = (b, 起) => {
  for (let i = 0; i < 512; i++) if (b[起 + i] !== 0) return false;
  return true;
};
const 取串 = (b, 起, 长) => {
  let 止 = 起;
  const 终 = 起 + 长;
  while (止 < 终 && b[止] !== 0) 止++;
  return b.toString("utf8", 起, 止);
};
const 块对齐 = (n) => Math.ceil(n / 512) * 512;

/** 解析八进制数字段：只允许八进制数字 + 结尾的空格/NUL；拒绝 base-256 等其它编码。 */
function 读八进制(字段, 名) {
  const 文本 = 字段.toString("latin1");
  if (文本.length > 0 && (文本.charCodeAt(0) & 0x80) !== 0) throw new Error(名 + " 使用了不支持的 base-256 编码");
  const 净 = 文本.replace(/[\0 ]+$/g, "");
  if (!/^[0-7]+$/.test(净)) throw new Error(名 + " 不是合法的八进制数字：" + JSON.stringify(文本));
  const 值 = parseInt(净, 8);
  if (!Number.isFinite(值) || 值 < 0) throw new Error(名 + " 数值非法");
  return 值;
}

/** 校验 tar 头部的 512 字节校验和（第 148..156 字节按 8 个空格参与求和）。 */
function 校验头校验和(b, 起, 序) {
  const 存 = 读八进制(b.subarray(起 + 148, 起 + 156), "第 " + 序 + " 个 tar 头部的校验和");
  let 算 = 0;
  for (let i = 0; i < 512; i++) {
    const 偏 = 起 + i;
    算 += (i >= 148 && i < 156) ? 0x20 : b[偏];
  }
  if (存 !== 算) throw new Error("第 " + 序 + " 个 tar 头部校验和不符（存 " + 存 + "，算 " + 算 + "）");
}

/**
 * 读一个 .tgz，严格校验 tar 结构后返回条目数组（按包里出现顺序）。
 * 条目：{ 路径, 类型: "file", 字节数, 内容: Buffer }。
 * 任何校验失败（头部校验和、大小字段、边界、截断、结束标记、非文件条目、扩展头）都抛错。
 */
export function 读tgz(输入) {
  let 原;
  try { 原 = gunzipSync(Buffer.isBuffer(输入) ? 输入 : readFileSync(输入)); } catch (e) { throw new Error("无法解压 tgz：" + (e?.message ?? String(e))); }
  if (原.length === 0 || 原.length % 512 !== 0) throw new Error("tar 数据长度不是 512 的整数倍（被截断或损坏）");
  let 偏移 = 0;
  let 序 = 0;
  let 见了结束 = false;
  const 条目们 = [];
  while (偏移 < 原.length) {
    if (偏移 + 512 > 原.length) throw new Error("tar 尾部有残缺块");
    if (是空块(原, 偏移)) {
      // 结束标记：必须是连续两个 512 字节零块；其后只允许全零填充
      if (偏移 + 1024 > 原.length) throw new Error("结束标记不完整：需要连续两个 512 字节零块");
      if (!是空块(原, 偏移 + 512)) throw new Error("结束标记不完整：第二个 512 字节零块缺失或被破坏");
      for (let i = 偏移; i < 原.length; i++) if (原[i] !== 0) throw new Error("结束标记之后还有非零数据");
      见了结束 = true;
      break;
    }
    序++;
    校验头校验和(原, 偏移, 序);
    const 名 = 取串(原, 偏移, 100);
    const 前缀 = 取串(原, 偏移 + 345, 155);
    const 魔数 = 原.toString("latin1", 偏移 + 257, 偏移 + 262);
    if (魔数 !== "ustar") throw new Error("第 " + 序 + " 个 tar 头部缺少 ustar 标记");
    const 大小 = 读八进制(原.subarray(偏移 + 124, 偏移 + 136), "第 " + 序 + " 个 tar 头部的大小");
    if (大小 > 原.length) throw new Error("第 " + 序 + " 个 tar 头部的大小超出文件长度");
    const 类型码 = 原[偏移 + 156];
    let 类型;
    if (类型码 === 0 || 类型码 === 48) 类型 = "file";
    else if (类型码 === 53) 类型 = "dir";
    else if (类型码 === 50) 类型 = "symlink";
    else if (类型码 === 49) 类型 = "link";
    else if (类型码 === 120 || 类型码 === 103) 类型 = "pax";        // 'x' / 'g'
    else if (类型码 === 76) 类型 = "longname";                     // 'L'
    else 类型 = "type" + 类型码;
    if (类型 !== "file") throw new Error("第 " + 序 + " 个 tar 条目类型不受支持（" + 类型 + "）：" + 名);
    const 内容起 = 偏移 + 512;
    if (内容起 + 大小 > 原.length) throw new Error("第 " + 序 + " 个 tar 条目内容越界（被截断）");
    const 块长 = 块对齐(大小);
    if (内容起 + 块长 > 原.length) throw new Error("第 " + 序 + " 个 tar 条目填充块被截断");
    const 全名 = 前缀 ? 前缀 + "/" + 名 : 名;
    if (!全名) throw new Error("第 " + 序 + " 个 tar 条目缺少路径");
    条目们.push({ 路径: 全名, 类型, 字节数: 大小, 内容: Buffer.from(原.subarray(内容起, 内容起 + 大小)) });
    偏移 = 内容起 + 块长;
  }
  if (!见了结束) throw new Error("tar 缺少结束标记（两个 512 字节的零块）");
  if (条目们.length === 0) throw new Error("tar 里没有任何文件条目");
  return { 条目们 };
}

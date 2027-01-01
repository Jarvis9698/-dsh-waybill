/** 原子落盘与读文件分类（v0.7.0 rev2）。 */

import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

function 短等(毫秒) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 毫秒); } catch { /* ignore */ }
}

/**
 * 同目录临时文件。更新用 rename，首次发布用 link 原子拒绝覆盖（不支持硬链接时保留现场并报错）。
 * 绝不先删目标文件：rename 失败时旧的有效文件必须原样保留。
 * Windows 文件被占用时有限重试（5 次，间隔递增），最终失败返回 ok:false。
 */
export function 原子写文件(路径, 文本, 提交前核验 = null, 选项 = null) {
  const 临时 = join(dirname(路径), "." + basename(路径) + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp");
  try { writeFileSync(临时, 文本, { encoding: "utf8", flag: "wx" }); }
  catch (e) { return { ok: false, 错误: String(e?.message ?? e) }; }
  let 最后错误 = "";
  for (let 次 = 0; 次 < 5; 次++) {
    if (typeof 提交前核验 === "function") {
      let 可写 = false;
      try { 可写 = 提交前核验({ 路径, 尝试: 次 + 1 }) === true; } catch { 可写 = false; }
      if (!可写) {
        try { unlinkSync(临时); } catch { /* ignore */ }
        return { ok: false, 错误: "原子替换前核验失败", 核验失败: true };
      }
    }
    if (选项?.不覆盖 === true) {
      try {
        const 信 = lstatSync(路径);
        if (!信.isDirectory()) {
          try { unlinkSync(临时); } catch { /* ignore */ }
          return { ok: false, 错误: "首次写入目标已存在，禁止覆盖", 目标冲突: true };
        }
      } catch (e) {
        if (e?.code !== "ENOENT") {
          try { unlinkSync(临时); } catch { /* ignore */ }
          return { ok: false, 错误: "首次写入目标无法确认不存在：" + String(e?.message ?? e), 核验失败: true };
        }
      }
    }
    try {
      if (选项?.不覆盖 === true) {
        // 预检只用于提前报告冲突。若预检后被抢占，link 仍不能覆盖对方。
        linkSync(临时, 路径);
        try { unlinkSync(临时); }
        catch (e) { return { ok: false, 错误: "已发布，临时链接清理失败：" + String(e?.message ?? e) }; }
      } else renameSync(临时, 路径);
      return { ok: true };
    }
    catch (e) {
      最后错误 = String(e?.message ?? e);
      if (次 < 4) 短等(20 * (次 + 1));
    }
  }
  try { unlinkSync(临时); } catch { /* ignore */ }
  return { ok: false, 错误: 最后错误 };
}

export function 原子写JSON(路径, 值, 提交前核验 = null, 选项 = null) {
  return 原子写文件(路径, JSON.stringify(值, null, 2), 提交前核验, 选项);
}

/** 读 JSON 并区分：不存在 / 损坏 / 读失败 / 好。 */
export function 读JSON文件(路径) {
  let 文本;
  try { 文本 = readFileSync(路径, "utf8"); }
  catch (e) {
    if (e?.code === "ENOENT") return { 状态: "不存在" };
    return { 状态: "读失败", 错误: String(e?.message ?? e) };
  }
  try { return { 状态: "好", 值: JSON.parse(文本) }; }
  catch (e) { return { 状态: "损坏", 错误: String(e?.message ?? e) }; }
}

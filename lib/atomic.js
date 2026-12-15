/** 原子落盘与读文件分类（v0.7.0 新增）。 */

import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * 同目录临时文件 + rename。Windows 上 rename 覆盖已存在文件可能失败，
 * 失败时先删目标再 rename（重试若干次）。
 */
export function 原子写文件(路径, 文本) {
  const 临时 = join(dirname(路径), "." + basename(路径) + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp");
  try { writeFileSync(临时, 文本, "utf8"); }
  catch (e) { return { ok: false, 错误: String(e?.message ?? e) }; }
  let 最后错误 = "";
  for (let 次 = 0; 次 < 4; 次++) {
    try { renameSync(临时, 路径); return { ok: true }; }
    catch (e) {
      最后错误 = String(e?.message ?? e);
      try { unlinkSync(路径); } catch { /* 可能本来就不存在 */ }
    }
  }
  try { unlinkSync(临时); } catch { /* ignore */ }
  return { ok: false, 错误: 最后错误 };
}

export function 原子写JSON(路径, 值) {
  return 原子写文件(路径, JSON.stringify(值, null, 2));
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

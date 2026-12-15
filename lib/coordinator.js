/**
 * Host 级共享协调器（v0.7.0 新增）。
 *
 * 每个资源（一个会话 ID、一个 Git 工作树根）对应一个独占锁文件，放在协调目录里
 * （默认 os.tmpdir()/dsh-waybill-coordinator）。用 openSync(..., "wx") 原子独占，
 * 不依赖「先检查存在再创建」。
 *
 * 锁文件带归属：编号 / 实例 / 会话 / 工作区 / 获取时间 / 进程。
 * 释放时必须校验编号，晚到的旧任务事件不能释放新任务持有的锁。
 * 进程退出、时间到期都不单独作为释放依据 —— 由插件侧核查后显式释放。
 */

import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const 实例们 = new Map();

export function 取协调器(目录) {
  let 一个 = 实例们.get(目录);
  if (!一个) { 一个 = 建协调器(目录); 实例们.set(目录, 一个); }
  return 一个;
}

function 哈希(键) {
  return createHash("sha1").update(String(键)).digest("hex").slice(0, 24);
}

function 建协调器(目录) {
  const 锁目录 = join(目录, "locks");
  const 锁文件 = (键) => join(锁目录, 哈希(键) + ".lock");

  function 读锁(键) {
    try {
      const 文本 = readFileSync(锁文件(键), "utf8");
      return { 状态: "好", 值: JSON.parse(文本) };
    } catch (e) {
      if (e?.code === "ENOENT") return { 状态: "不存在" };
      return { 状态: "读失败", 错误: String(e?.message ?? e) };
    }
  }

  /** 原子独占。返回 { ok:true } 或 { ok:false, 持有者 }。 */
  function 尝试取锁(键, 归属) {
    try { mkdirSync(锁目录, { recursive: true }); }
    catch (e) { return { ok: false, 错误: String(e?.message ?? e) }; }
    const 文件 = 锁文件(键);
    let fd;
    try { fd = openSync(文件, "wx"); }
    catch (e) {
      if (e?.code === "EEXIST") {
        const 读 = 读锁(键);
        return { ok: false, 持有者: 读.状态 === "好" ? 读.值 : null };
      }
      return { ok: false, 错误: String(e?.message ?? e) };
    }
    const 记录 = { 键, ...(归属 ?? {}), 获取时间: new Date().toISOString(), 进程: process.pid };
    try { writeSync(fd, JSON.stringify(记录, null, 2), null, "utf8"); }
    catch (e) {
      try { closeSync(fd); } catch { /* ignore */ }
      try { unlinkSync(文件); } catch { /* ignore */ }
      return { ok: false, 错误: String(e?.message ?? e) };
    }
    try { closeSync(fd); } catch { /* ignore */ }
    return { ok: true, 记录 };
  }

  /** 只有编号对得上才删。删不了/对不上都返回 false。 */
  function 释放锁(键, 编号) {
    const 读 = 读锁(键);
    if (读.状态 !== "好") return false;
    if (读.值?.编号 !== 编号) return false;
    try { unlinkSync(锁文件(键)); return true; }
    catch { return false; }
  }

  /** 列出所有锁（含读取失败的条目用 null 占位）。 */
  function 列锁() {
    let 名们;
    try { 名们 = readdirSync(锁目录).filter((n) => n.endsWith(".lock")); }
    catch { return []; }
    const 结果 = [];
    for (const 名 of 名们) {
      try { 结果.push(JSON.parse(readFileSync(join(锁目录, 名), "utf8"))); }
      catch { 结果.push(null); }
    }
    return 结果;
  }

  return { 目录, 锁目录, 原子锁文件: 锁文件, 尝试取锁, 读锁, 释放锁, 列锁 };
}

/** 测试用：清空进程内的协调器缓存。 */
export function 清空协调器缓存() { 实例们.clear(); }

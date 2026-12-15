/**
 * Host 级共享协调器（v0.7.0 rev2）。
 *
 * 每个资源（会话、Git 工作树、队列消费者）对应一个独占锁文件，放在协调目录
 * （默认 os.tmpdir()/dsh-waybill-coordinator）。openSync(..., "wx") 原子独占。
 *
 * 每次取锁都带一枚随机「令牌」——所有权靠令牌，不靠任务编号；
 * 释放/夺锁都必须匹配令牌，编号相同的别的所有者放不了我的锁。
 * 锁记录还带 生命周期ID / 主机 / 进程，用来判断所有者是否还活着。
 */

import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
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
  /** 本进程里还活着的生命周期（同进程多实例 / 插件重载时用来判活）。 */
  const 活跃生命周期 = new Set();

  const 锁文件 = (键) => join(锁目录, 哈希(键) + ".lock");

  function 读锁(键) {
    try {
      return { 状态: "好", 值: JSON.parse(readFileSync(锁文件(键), "utf8")) };
    } catch (e) {
      if (e?.code === "ENOENT") return { 状态: "不存在" };
      return { 状态: "读失败", 错误: String(e?.message ?? e) };
    }
  }

  /**
   * 原子独占。返回 { ok:true, 令牌 } 或 { ok:false, 持有者 }。
   */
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
    const 令牌 = randomUUID();
    const 记录 = Object.assign({ 键, 令牌, 主机: hostname(), 进程: process.pid, 获取时间: new Date().toISOString() }, 归属 ?? {});
    try { writeSync(fd, JSON.stringify(记录, null, 2), null, "utf8"); }
    catch (e) {
      try { closeSync(fd); } catch { /* ignore */ }
      try { unlinkSync(文件); } catch { /* ignore */ }
      return { ok: false, 错误: String(e?.message ?? e) };
    }
    try { closeSync(fd); } catch { /* ignore */ }
    return { ok: true, 令牌, 记录 };
  }

  /** 只有令牌对得上（且编号一致，如果给了）才删。 */
  function 释放锁(键, 令牌, 编号) {
    if (!令牌) return false;
    const 读 = 读锁(键);
    if (读.状态 !== "好") return false;
    if (读.值?.令牌 !== 令牌) return false;
    if (编号 !== undefined && 读.值?.编号 !== 编号) return false;
    try { unlinkSync(锁文件(键)); return true; }
    catch { return false; }
  }

  /**
   * 把锁转成「结单保护」态：文件还在（继续挡住别人），但任务已逻辑放行。
   * 幂等；锁已不存在视为已保护成功。
   */
  function 标记结单保护(键, 令牌) {
    if (!令牌) return false;
    const 读 = 读锁(键);
    if (读.状态 === "不存在") return true;
    if (读.状态 !== "好") return false;
    if (读.值?.令牌 !== 令牌) return false;
    if (读.值?.结单中 === true) return true;
    const 新 = Object.assign({}, 读.值, { 结单中: true, 结单时间: new Date().toISOString() });
    const 临时 = 锁文件(键) + "." + process.pid + ".tmp";
    try {
      writeFileSync(临时, JSON.stringify(新, null, 2), "utf8");
      renameSync(临时, 锁文件(键));
      return true;
    } catch {
      try { unlinkSync(临时); } catch { /* ignore */ }
      return false;
    }
  }

  /** 拿期望令牌把别人的（已死）锁删掉 —— 只在确认所有者死了以后用。 */
  function 夺锁(键, 期望令牌) {
    if (!期望令牌) return false;
    const 读 = 读锁(键);
    if (读.状态 !== "好") return false;
    if (读.值?.令牌 !== 期望令牌) return false;
    try { unlinkSync(锁文件(键)); return true; }
    catch { return false; }
  }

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

  function 登记生命周期(生命周期) { 活跃生命周期.add(生命周期); }
  function 注销生命周期(生命周期) { 活跃生命周期.delete(生命周期); }

  /**
   * 锁的所有者是否还活着。
   * - 同进程：看生命周期是否还在活跃集合（插件重载 / dispose 后就不在了）。
   * - 同主机不同进程：process.kill(pid, 0) 判活（EPERM 也算活）。
   * - 其它主机：无法确认 → 当作活着（保守）。
   */
  function 所有者存活(记) {
    if (!记) return false;
    if (记.生命周期 && 活跃生命周期.has(记.生命周期)) return true;
    if (记.主机 && 记.主机 === hostname()) {
      if (记.进程 === process.pid) return false;
      try { process.kill(记.进程, 0); return true; }
      catch (e) { return e?.code === "EPERM"; }
    }
    return true;
  }

  return { 目录, 锁目录, 原子锁文件: 锁文件, 尝试取锁, 释放锁, 夺锁, 读锁, 列锁, 标记结单保护, 登记生命周期, 注销生命周期, 所有者存活 };
}

/** 测试用：清空进程内的协调器缓存。 */
export function 清空协调器缓存() { 实例们.clear(); }

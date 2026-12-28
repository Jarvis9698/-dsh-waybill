// 测试轮次目录：Node 只预计算路径；创建、归属校验和删除由 Python Job 监督器独占完成。
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function 默认轮次根目录() {
  if (process.env.DSH_WAYBILL_TEST_ROOT) return resolve(process.env.DSH_WAYBILL_TEST_ROOT);
  const 本地 = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  return resolve(join(本地, "dsh-waybill-test"));
}

export function 创建测试轮次(选项 = {}) {
  const 根目录 = resolve(选项.根目录 ?? 默认轮次根目录());
  const roundId = 选项.roundId ?? randomBytes(8).toString("hex");
  const active目录 = join(根目录, "active");
  const round目录 = join(active目录, "round-" + roundId);
  const 配置目录 = join(round目录, "profile");
  const 默认截图目录 = join(round目录, "screenshots");
  const 夹具目录 = join(round目录, "fixture");
  const 显式截图目录 = 选项.显式截图目录 ? resolve(选项.显式截图目录) : null;
  const 截图目录 = 显式截图目录 ?? 默认截图目录;
  const 夹具子目录 = Array.isArray(选项.夹具子目录) ? [...new Set(选项.夹具子目录)] : [];

  function 确认已回收() {
    const 待检查 = [配置目录, 默认截图目录, 夹具目录, round目录];
    for (const 路径 of 待检查) {
      try {
        lstatSync(路径);
        throw new Error("轮次目录尚未回收：" + 路径);
      } catch (错误) {
        if (错误 && 错误.code !== "ENOENT") throw 错误;
      }
    }
    if (显式截图目录 && lstatSync(显式截图目录, { throwIfNoEntry: false })) {
      const 状态 = lstatSync(显式截图目录);
      if (!状态.isDirectory()) throw new Error("显式截图目录不是目录：" + 显式截图目录);
    }
  }

  return {
    根目录, active目录, roundId, round目录, 配置目录, 默认截图目录, 截图目录,
    夹具目录, 夹具子目录, 显式截图目录, 确认已回收,
    监督配置() {
      return {
        rootDir: 根目录, roundId, fixtureDirs: 夹具子目录,
        explicitScreenshotDir: 显式截图目录,
      };
    },
  };
}

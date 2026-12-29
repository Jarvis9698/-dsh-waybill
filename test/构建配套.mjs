// 从本仓库源码在独立临时目录生成真实离线组件，构建器本身不执行输入包。
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
const 根们 = [];
test.after(() => { for (const 根 of 根们) rmSync(根, { recursive: true, force: true, maxRetries: 3 }); });

export const 接入源码 = ["build", "desktop", "entry", "identity", "install", "mcp", "runtime", "worker"]
  .map(k => "client/waybill_" + k + ".py");
export const 接入包 = "lib/waybill-codex.pyz";
let 配套;
export function 配套路径() {
  if (配套) return 配套;
  const 根 = mkdtempSync(join(tmpdir(), "wb-paired-"));
  const 目标 = join(根, "client");
  根们.push(根);
  execFileSync("python", ["-I", "-B", fileURLToPath(new URL("../client/waybill_build.py", import.meta.url)), 目标], { timeout: 60000 });
  return 配套 = join(目标, "waybill-codex.pyz");
}
export function 配套参数(args) {
  return args.includes("--codex") ? args : [...args, "--codex", 配套路径()];
}

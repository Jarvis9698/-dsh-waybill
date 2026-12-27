// HMR 依赖 Node 内部加载器，单独进程运行，避免影响其他测试。
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const 演练 = fileURLToPath(new URL("./首次准备宿主.mjs", import.meta.url));
for (const 场景 of ["全新", "清理后升级", "已有配置", "重组拒绝", "启动未就绪", "来源冲突",
  "显式只读", "残留记录", "等待写锁", "配置读取副作用", "切换后拒绝"]) {
  test("RC4-A 首次准备 · " + 场景, { timeout: 60000 }, async () => {
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    await promisify(execFile)(process.execPath, ["--expose-internals", 演练, 场景],
      { windowsHide: true, timeout: 50000, env });
  });
}

// HMR 依赖 Node 内部加载器，单独进程运行，避免影响其他测试。
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const 演练 = fileURLToPath(new URL("./首次准备宿主.mjs", import.meta.url));
const 机制 = ["全新", "清理后升级", "已有配置", "重组拒绝", "启动未就绪", "来源冲突",
  "显式只读", "残留记录", "等待写锁", "配置读取副作用", "切换后拒绝"];
const 接口 = ["全新", "多插件", "失权", "并发", "拒绝", "残留", "跨进程", "断线", "重启", "损坏",
  "重组失败", "失效", "目录替换", "清单迁移", "过期", "未生效覆盖", "已有只读", "协调冲突",
  "记录失败", "独立依据失败", "建库失败", "通道冲突", "热安装", "同项目路径", "实际重放",
  "临时目录", "协调缺失", "协调创建失败", "库文件失败", "缺库重启", "兼容变化", "配置写入失败", "双登录",
  "手工旧库", "上层覆盖", "实际仓库", "缺代理", "代理更换",
  "跨代覆盖", "跨代重装", "跨代占位", "跨代变化", "跨代在用", "跨代待补记", "跨代损坏", "跨代中断"];
test("面板05 热更新版本核对 · 普通模式", { timeout: 90000 }, async () => {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  await promisify(execFile)(process.execPath, ["--expose-internals", 演练, "面板05-普通"],
    { windowsHide: true, timeout: 80000, env });
});
test("面板05 热更新版本核对 · 只读入口", { timeout: 90000 }, async () => {
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  await promisify(execFile)(process.execPath, ["--expose-internals", 演练, "面板05-只读"],
    { windowsHide: true, timeout: 80000, env });
});
for (const 场景 of [...机制, ...接口.map(s => "B-" + s)]) {
  test("RC4-" + (场景.startsWith("B-") ? "B" : "A") + " 首次准备 · " + 场景, { timeout: 60000 }, async () => {
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    await promisify(execFile)(process.execPath, ["--expose-internals", 演练, 场景],
      { windowsHide: true, timeout: 50000, env });
  });
}

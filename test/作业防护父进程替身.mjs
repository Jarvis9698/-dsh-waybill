import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { 创建作业防护启动器 } from "./浏览器作业防护.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 无害替身 = join(此处, "作业无害替身.py");
const 模式 = process.argv[2] || "--hold";
const 运行号 = process.argv[3] || "run";
const Python = process.env.DSH_TEST_PYTHON || "python";
const 启动器 = 创建作业防护启动器();
const 目标参数 = ["-I", "-B", 无害替身, "--sleep", 模式 === "--nested" ? "0.25" : "5", "--run", 运行号];
if (模式 === "--hold") 目标参数.push("--with-grandchild");
setTimeout(() => {
  process.stdout.write("HARD_TIMEOUT\n");
  process.exit(3);
}, 10000);
const 子进程 = 启动器.spawn(Python, 目标参数);
const 句柄 = 启动器.进程树.接管(子进程);
process.stdout.write("SUPERVISOR " + 子进程.pid + "\n");
子进程.stdout.on("data", 块 => process.stdout.write(块));
子进程.stderr.on("data", 块 => process.stderr.write(块));

if (模式 === "--nested") {
  子进程.once("close", async 码 => {
    try {
      await 启动器.进程树.释放(句柄);
      process.stdout.write("NESTED_OK " + 运行号 + "\n");
      process.exit(0);
    } catch (错误) {
      process.stdout.write("NESTED_FAIL " + String(错误 && 错误.message || 错误) + "\n");
      process.exit(1);
    }
  });
} else {
  // 不设置无限 setInterval：存活的子进程和管道本身维持父进程运行；
  // 全局短硬截止避免测试异常时成为长期残留。
  子进程.once("close", (码, 信号) => {
    process.stdout.write("SUPERVISOR_CLOSED " + 码 + " " + 信号 + "\n");
  });
}

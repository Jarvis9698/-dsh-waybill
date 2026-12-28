import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { 创建作业防护启动器 } from "./浏览器作业防护.mjs";
import { 创建测试轮次 } from "./测试轮次目录.mjs";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 无害替身 = join(此处, "作业无害替身.py");
const 根目录 = process.argv[2];
const 运行号 = process.argv[3] || "round-parent";
const Python = process.env.DSH_TEST_PYTHON || "python";
const 轮次 = 创建测试轮次({ 根目录, 夹具子目录: ["queue-jia", "wt-jia"] });
const 启动器 = 创建作业防护启动器({ 轮次 });
setTimeout(() => {
  process.stdout.write("HARD_TIMEOUT\n");
  process.exit(3);
}, 10000);
const 子进程 = 启动器.spawn(Python, [
  "-I", "-B", 无害替身, "--with-grandchild", "--sleep", "5", "--run", 运行号,
]);
启动器.进程树.接管(子进程);
process.stdout.write("SUPERVISOR " + 子进程.pid + "\n");
process.stdout.write("ROUND " + 轮次.round目录 + "\n");
子进程.stdout.on("data", 块 => process.stdout.write(块));
子进程.stderr.on("data", 块 => process.stderr.write(块));
启动器.准备夹具(子进程).then(
  () => process.stdout.write("FIXTURES_READY\n"),
  (错误) => process.stdout.write("FIXTURES_FAIL " + String(错误 && 错误.message || 错误) + "\n"),
);
子进程.once("close", (码, 信号) => {
  process.stdout.write("SUPERVISOR_CLOSED " + 码 + " " + 信号 + "\n");
});

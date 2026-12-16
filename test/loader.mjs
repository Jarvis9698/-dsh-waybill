// 把仓库内的 @deepseek-ai/dsh-llm 重定向到 test/stubs/dsh-llm.mjs —— 不往 node_modules 里写任何东西。
// 只对「父模块在仓库里」的导入生效：DSH 运行时自己的模块（真实 dsh-tools 等）仍用真实 dsh-llm。
const 桩 = new URL("./stubs/dsh-llm.mjs", import.meta.url).href;
const 仓库前缀 = new URL("../", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@deepseek-ai/dsh-llm") {
    const 父 = String(context?.parentURL ?? "");
    if (父.startsWith(仓库前缀)) return { url: 桩, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

// 把 @deepseek-ai/dsh-llm 重定向到 test/stubs/dsh-llm.mjs —— 不往 node_modules 里写任何东西。
import { pathToFileURL } from 'node:url';

const 桩 = new URL('./stubs/dsh-llm.mjs', import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-llm') {
    return { url: 桩, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

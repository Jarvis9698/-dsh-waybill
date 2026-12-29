// 测试加载器：让测试目录下的 legacy-index.mjs 在测试进程里用试用统计采集器（trial/trial-stats.js）代替空实现。
// 只影响本测试进程的模块解析，不改源码、不写 node_modules。
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "../lib/trial-stats.js" && String(context?.parentURL ?? "").endsWith("/test/legacy-index.mjs")) {
    return { url: new URL("../trial/trial-stats.js", context.parentURL).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

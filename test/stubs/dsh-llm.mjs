// 测试用的 @deepseek-ai/dsh-llm 桩。只通过 test/loader.mjs 的 resolve hook 生效。
let 序 = 0;
export function createUserMessage(o) { 序 += 1; return { id: 'msg-' + 序, ...o }; }

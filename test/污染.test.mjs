import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { 仓库根 } from "./helpers.mjs";

// 动态 import：静态 import 会在 helpers 里 register() 之前就解析
const { createUserMessage } = await import("@deepseek-ai/dsh-llm");

test("测试桩完全隔离：不写仓库 node_modules，通过 loader hook 解析到 test/stubs", () => {
  assert.equal(existsSync(join(仓库根, "node_modules")), false);
  assert.equal(typeof createUserMessage, "function");
  const 探针 = createUserMessage({ content: [{ type: "text", text: "x" }], source: { kind: "x" } });
  assert.ok(String(探针.id).startsWith("msg-"));
});

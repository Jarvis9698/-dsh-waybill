import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { 仓库根 } from "./helpers.mjs";

// 动态 import：静态 import 会在 helpers 里 register() 之前就解析
const { createUserMessage } = await import("@deepseek-ai/dsh-llm");

function 快照() {
  const 底 = join(仓库根, "node_modules", "@deepseek-ai", "dsh-llm");
  if (!existsSync(底)) return null;
  const 项们 = {};
  const 走 = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) 走(p);
      else 项们[p] = readFileSync(p, "utf8");
    }
  };
  走(底);
  return 项们;
}

test("测试桩走隔离 loader：不写、不覆盖仓库 node_modules 的现有依赖", () => {
  const 前 = 快照();                       // 有真实依赖就拍快照，没有就是 null

  const 探针 = createUserMessage({ content: [{ type: "text", text: "x" }], source: { kind: "x" } });
  assert.ok(String(探针.id).startsWith("msg-"));

  const 后 = 快照();
  assert.deepEqual(后, 前);                // 有没有真实依赖都不改：不存在仍不存在，存在一字不改
  if (前 === null) assert.equal(existsSync(join(仓库根, "node_modules")), false);

  const 解析 = import.meta.resolve("@deepseek-ai/dsh-llm");
  assert.match(解析, /stubs[\\/]dsh-llm\.mjs$/);
});

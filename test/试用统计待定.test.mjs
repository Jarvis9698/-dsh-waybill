// B 批三轮：待定状态的静止性 / 事件循环可用性（全部在独立子进程跑，父进程给硬超时）。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const 此处 = dirname(fileURLToPath(import.meta.url));
const 子脚本 = join(此处, "待定子进程.mjs");
const 临时们 = [];
test.after(() => { for (const d of 临时们) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

function 跑(模式, 变体 = "trial", 超时 = 20000) {
  const 家 = mkdtempSync(join(tmpdir(), "wb-wait-home-"));
  临时们.push(家);
  const 起 = Date.now();
  const r = spawnSync(process.execPath, [子脚本, 模式, 变体], {
    env: { ...process.env, HOME: 家, USERPROFILE: 家, HOMEDRIVE: 家.slice(0, 2), HOMEPATH: 家.slice(2) },
    encoding: "utf8", timeout: 超时, windowsHide: true,
  });
  assert.equal(r.error?.code === "ETIMEDOUT", false, 模式 + "/" + 变体 + " 子进程超时（事件循环可能卡死）");
  assert.equal(r.status, 0, 模式 + "/" + 变体 + " 退出码：" + r.status + " " + (r.stderr ?? "").slice(0, 300));
  let 结果;
  try { 结果 = JSON.parse(r.stdout); } catch { throw new Error(模式 + " 输出不可解析：" + String(r.stdout).slice(0, 300) + " / " + String(r.stderr).slice(0, 300)); }
  return { 结果, 毫秒: Date.now() - 起 };
}

test("W1 待定且未确认 + 有事件入队：事件循环静止但不自旋，定时器照常推进（试用/正式同场景）", () => {
  for (const 变体 of ["trial", "noop"]) {
    const { 结果 } = 跑("collector-spin", 变体);
    assert.ok(结果.滴答 >= 3, 变体 + " 定时器必须继续推进：" + 结果.滴答);
    assert.equal(结果.启用, false, "未确认时不得启用");
    assert.equal(结果.目录存在, false, "未确认时不得创建统计目录/密钥/日志");
    assert.equal(结果.关闭后, true);
  }
});

test("W2 事件先入队、稍后确认环境：确认前不落盘，确认后写出", () => {
  const { 结果 } = 跑("collector-confirm-later");
  assert.equal(结果.确认前目录存在, false);
  assert.ok(结果.确认前滴答 >= 3, "确认前定时器照常：" + 结果.确认前滴答);
  assert.ok(结果.行数 >= 1, "确认后应写出统计");
  assert.equal(结果.启用, true);
});

test("W3 待定未确认时直接关闭：立即结束、可重复调用、不建目录", () => {
  const { 结果 } = 跑("collector-close-pending");
  assert.ok(结果.关闭耗时毫秒 < 1500, "关闭不能被微任务卡住：" + 结果.关闭耗时毫秒);
  assert.equal(结果.重复关闭, true);
  assert.equal(结果.目录存在, false);
});

test("W4 插件无 worktree：首单前绑定会话提问 → 拦截生效、事件循环可用、不建统计目录", () => {
  for (const 变体 of ["trial", "noop"]) {
    const { 结果 } = 跑("plugin-ask-bound", 变体);
    assert.ok(结果.拦截1 && 结果.拦截2, "禁问拦截必须仍然生效");
    assert.ok(结果.滴答 >= 3, "定时器必须继续推进：" + 结果.滴答);
    assert.equal(结果.目录存在, false, "无工作区时不确认环境、不落盘");
  }
});

test("W5 插件无 worktree：非绑定会话提问不产生事件，静默通过", () => {
  const { 结果 } = 跑("plugin-ask-other");
  assert.equal(结果.别的会话, true, "非绑定会话必须放行");
  assert.ok(结果.滴答 >= 3);
  assert.equal(结果.目录存在, false);
});

test("W6 插件无 worktree：重启接管未完成任务（无可靠工作区）不卡死恢复/核查", () => {
  const { 结果 } = 跑("plugin-restart");
  assert.ok(typeof 结果.阶段 === "string" && 结果.阶段.length > 0, "恢复流程应推进到某阶段：" + 结果.阶段);
  assert.ok(结果.滴答 >= 3, "定时器必须继续推进：" + 结果.滴答);
});

test("W7 真实 Cordis 多实例：无 worktree 提问拦截 + 卸载，事件循环保持可用（试用/正式对照）", () => {
  for (const 变体 of ["trial", "noop"]) {
    const { 结果 } = 跑("cordis-multi", 变体, 30000);
    assert.equal(结果.拦1, true);
    assert.equal(结果.拦2, true);
    assert.equal(结果.其他会话, true);
    assert.ok(结果.滴答 >= 3, 变体 + " 定时器必须继续推进：" + 结果.滴答);
    assert.equal(结果.目录存在, false, "未确认工作区不落盘");
    assert.equal(结果.卸载后拦截, true, "卸载后拦截解除");
  }
});

test("W8 真实 Cordis dispose：卸载返回后拦截解除、事件循环可用，统计可等待关闭", () => {
  for (const 变体 of ["trial", "noop"]) {
    const { 结果 } = 跑("cordis-dispose", 变体, 30000);
    assert.equal(结果.拦截, true);
    assert.equal(结果.卸载后拦截, true);
    assert.ok(结果.滴答 >= 2);
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, renameSync, linkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { 初始化占位库, 创建持久调用授权域 } from "../lib/panel-reservations.js";

// 只有受信宿主能持有库定位和管理入口。测试替身不负责验证真实外部身份。
async function 环境(t) {
  const 根 = realpathSync.native(mkdtempSync(join(tmpdir(), "wb-res-")));
  const 目录 = join(根, "受信 存储");
  const 域们 = [];
  t.after(() => {
    for (const 域 of 域们) 域.管理.关闭();
    rmSync(根, { recursive: true, force: true });
  });
  const 库 = { 目录, 库号: await 初始化占位库(目录) };
  const 连接 = new AbortController();
  const peer = { principal: { kind: "waybill-client" }, signal: 连接.signal };
  const 身份 = { name: "private-client-name" };
  const 确认 = new Map();
  function 批准(sessionId = "甲") {
    const 引用 = {};
    确认.set(引用, { sessionId, 身份, peer, actions: ["status"], expiresAt: Date.now() + 60000 });
    return 引用;
  }
  async function 打开(覆盖 = {}) {
    const 域 = await 创建持久调用授权域(库, {
      识别: () => 身份,
      核验范围: () => true,
      已安全收尾: () => true,
      消费确认(引用) { const 记录 = 确认.get(引用); 确认.delete(引用); return 记录; },
      ...覆盖,
    });
    域们.push(域);
    return 域;
  }
  return { 库, 文件: join(目录, "reservations.sqlite"), 连接, peer, 批准, 打开 };
}

test("D03 重启仅恢复占位，普通收尾检查无权释放遗留项，旧定位不能接管新目标", async t => {
  const { 库, 文件, 打开, 批准, peer } = await 环境(t);
  const 原 = await 打开();
  const 甲 = 原.管理.生效(批准());
  const 乙 = 原.管理.生效(批准("乙"));
  assert.ok(甲 && 乙);
  assert.deepEqual(原.管理.待收尾(), []);
  assert.equal(原.管理.撤销(甲), true);
  原.管理.关闭();
  assert.equal(原.管理.待收尾(), null);
  assert.ok(!readFileSync(文件).includes("private-client-name"));
  await assert.rejects(初始化占位库(库.目录));
  const 再开 = await 打开();
  const 遗留 = [{ sessionId: "甲", ...甲 }, { sessionId: "乙", ...乙 }];
  assert.deepEqual(再开.管理.待收尾(), 遗留);
  for (const 旧 of [甲, 乙]) {
    assert.deepEqual(await 再开.执行(peer, 旧, "status", () => 42), { ok: false });
    assert.equal(再开.管理.释放(旧), false);
  }
  for (const 目标 of ["甲", "乙"]) assert.equal(再开.管理.生效(批准(目标)), null);
  再开.管理.关闭();
  const 三开 = await 打开({ 核实遗留收尾: s => s.sessionId === "甲" });
  assert.equal(三开.管理.释放({ ...甲, revision: 999 }), false);
  assert.equal(三开.管理.释放(乙), false);
  assert.equal(三开.管理.释放(甲), true);
  const 新 = 三开.管理.生效(批准());
  assert.ok(新 && 新.bindingId !== 甲.bindingId);
  assert.equal(三开.管理.释放(甲), false);
  assert.deepEqual(await 三开.执行(peer, 新, "status", () => 42), { ok: true, value: 42 });
  三开.管理.关闭();
  assert.deepEqual((await 打开()).管理.待收尾(), [遗留[1], { sessionId: "甲", ...新 }]);
});

test("D03 旧操作未退出时不能接管，已释放与断开连接的占位分开恢复", async t => {
  const { 连接, peer, 打开, 批准 } = await 环境(t);
  const 原 = await 打开();
  await assert.rejects(打开());
  const 甲 = 原.管理.生效(批准());
  const 乙 = 原.管理.生效(批准("乙"));
  const 闸 = Promise.withResolvers();
  const 在途 = 原.执行(peer, 乙, "status", () => 闸.promise);
  连接.abort();
  assert.equal(原.管理.释放(甲), true);
  assert.equal(原.管理.释放(乙), false);
  原.管理.关闭();
  assert.deepEqual(await 在途, { ok: false });
  try { await assert.rejects(打开()); }
  finally { 闸.resolve("不得交付"); }
  await new Promise(resolve => setImmediate(resolve));
  const 新 = await 打开();
  assert.deepEqual(新.管理.待收尾(), [{ sessionId: "乙", ...乙 }]);
});

test("D03 独立进程不能同时接管，未关闭授权域直接退出仍保留占位", async t => {
  const { 库, 打开, 批准 } = await 环境(t);
  const 脚本 = `
    import { 创建持久调用授权域 } from ${JSON.stringify(new URL("../lib/panel-reservations.js", import.meta.url).href)};
    const peer = { principal: { kind: "waybill-client" }, signal: new AbortController().signal };
    const 身份 = {};
    const 域 = await 创建持久调用授权域(JSON.parse(process.argv[1]), {
      识别: () => 身份, 核验范围: () => true,
      消费确认: () => ({ peer, 身份, sessionId: "甲", actions: ["status"], expiresAt: Date.now() + 60000 }),
    }).catch(() => null);
    if (!域) process.exit(21);
    const 旧 = 域.管理.生效({});
    if (!旧) process.exit(22);
    if (process.argv[2] === "revoke") 域.管理.撤销(旧);
    process.exit(23);
  `;
  function 子进程(模式) {
    const 结果 = spawnSync(process.execPath, ["--input-type=module", "-e", 脚本, JSON.stringify(库), 模式],
      { timeout: 10000, encoding: "utf8" });
    assert.ifError(结果.error);
    return 结果.status;
  }
  for (const 模式 of ["active", "revoke"]) {
    const 主 = await 打开();
    assert.equal(子进程(模式), 21);
    主.管理.关闭();
    assert.equal(子进程(模式), 23);
    assert.equal(子进程(模式), 22);
    const 恢复 = await 打开({ 核实遗留收尾: () => true });
    assert.equal(恢复.管理.生效(批准()), null);
    const [{ bindingId, revision }] = 恢复.管理.待收尾();
    assert.equal(恢复.管理.释放({ bindingId, revision }), true);
    恢复.管理.关闭();
  }
});

test("D03 目录或文件丢失、硬链接、库号错误、损坏和不完整库均不得回退到空库", async t => {
  const { 库, 文件, 打开 } = await 环境(t);
  await assert.rejects(创建持久调用授权域({ ...库, 库号: "00000000-0000-4000-8000-000000000000" }, {}));
  renameSync(文件, 文件 + ".bak");
  await assert.rejects(打开());
  linkSync(文件 + ".bak", 文件);
  await assert.rejects(打开());
  rmSync(文件 + ".bak");
  const 域 = await 打开();
  域.管理.关闭();
  const sql = new DatabaseSync(文件);
  try { sql.exec("UPDATE reservations SET entries='[{}]'"); } finally { sql.close(); }
  await assert.rejects(打开());
  for (const 内容 of ["", "broken"]) {
    writeFileSync(文件, 内容);
    await assert.rejects(打开());
    assert.equal(readFileSync(文件, "utf8"), 内容);
  }
  renameSync(库.目录, 库.目录 + ".bak");
  await assert.rejects(打开());
});

test("D03 登记后保护失效保留占位，收尾查询异常不能释放", async t => {
  const { 打开, 批准 } = await 环境(t);
  let 检查 = 0;
  const 域 = await 打开({ 核验范围: () => ++检查 === 1 });
  assert.equal(域.管理.生效(批准()), null);
  const [{ bindingId, revision }] = 域.管理.待收尾();
  域.管理.关闭();
  const 新 = await 打开({ 核实遗留收尾: () => { throw new Error("拒绝读取"); } });
  assert.equal(新.管理.释放({ bindingId, revision }), false);
  assert.equal(新.管理.生效(批准()), null);
  assert.ok(新.管理.生效(批准("其他")));
});

test("D03 登记或释放在写入前失败、提交后丢回执，旧域均停用，重启仅相信实际落盘状态", async t => {
  const 原准备 = DatabaseSync.prototype.prepare;
  let 故障 = null;
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    const 语句 = 原准备.call(this, sql);
    if (!sql.startsWith("UPDATE reservations SET")) return 语句;
    return {
      run(...参数) {
        if (!故障) return 语句.run(...参数);
        if (故障 === "提交后") 语句.run(...参数);
        故障 = null;
        throw new Error("模拟存储错误");
      },
    };
  });
  for (const 环节 of ["登记", "释放"]) {
    for (const 时点 of ["写入前", "提交后"]) {
      const { 打开, 批准, peer } = await 环境(t);
      const 原 = await 打开();
      const 其他 = 原.管理.生效(批准("其他"));
      assert.ok(其他);
      const 闸 = Promise.withResolvers();
      const 在途 = 原.执行(peer, 其他, "status", () => 闸.promise);
      if (环节 === "登记") {
        故障 = 时点;
        assert.equal(原.管理.生效(批准()), null);
      } else {
        const 甲 = 原.管理.生效(批准());
        assert.equal(原.管理.撤销(甲), true);
        故障 = 时点;
        assert.equal(原.管理.释放(甲), false);
      }
      assert.equal(故障, null);
      assert.equal(原.管理.待收尾(), null);
      assert.equal(原.管理.生效(批准("未受理")), null);
      闸.resolve("迟到");
      assert.deepEqual(await 在途, { ok: false });
      await new Promise(resolve => setImmediate(resolve));
      const 新 = await 打开();
      const 甲应占位 = 环节 === "登记" ? 时点 === "提交后" : 时点 === "写入前";
      assert.deepEqual(新.管理.待收尾().map(s => s.sessionId), 甲应占位 ? ["其他", "甲"] : ["其他"]);
      assert.equal(新.管理.生效(批准()) === null, 甲应占位);
      assert.equal(新.管理.生效(批准("其他")), null);
      新.管理.关闭();
    }
  }
});

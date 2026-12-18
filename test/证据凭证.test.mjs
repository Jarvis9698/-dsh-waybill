import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, appendFileSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { 建环境, 建仓库, 写请求, 写文件, 读状态, 读JSON, 文件存在, 扫, 睡, 任务锁数, 人工解除决定文件名 } from "./helpers.mjs";

async function 派单完成一轮(环境, 编号) {
  写请求(环境.队列, 编号, "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, 编号).消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(120);
}
function 写人工解除(环境, 编号, 确认补采) {
  const 状态 = 读状态(环境.队列, 编号);
  const 令牌 = String(状态.锁令牌 ?? "").split(",")[0];
  mkdirSync(环境.管理目录, { recursive: true });
  写文件(环境.管理目录, 编号 + "-解除阻塞.json", {
    编号, 操作人: "运维甲", 依据: "已核实会话停止", 原锁令牌: 令牌,
    阻塞事件ID: 状态.阻塞事件ID,
    已确认补采: 确认补采 === true,
    已核实: { 会话已停止: true, 无待执行消息: true, 无可能继续写入的工具: true },
  });
}

test("L1 采集证据阶段：凭证与 diff 同时丢失 → 按「已采集」受损阻塞，后续改动不混入", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "结单中" });
  await 派单完成一轮(环境, "L1");

  const 状态1 = 读状态(环境.队列, "L1");
  assert.equal(状态1.阶段, "采集证据");            // 写「结单中」失败
  assert.equal(状态1.采集进度, "已采集");          // 采集进度已经独立持久化
  const 证据前 = 读JSON(join(环境.队列, "L1-证据.json"));

  rmSync(join(环境.队列, "L1-diff.txt"));
  rmSync(join(环境.队列, "L1-证据凭证.json"));
  writeFileSync(join(库.目录, "later.txt"), "后来的改动\n", "utf8");

  开关.开 = false;
  await 扫(环境, 1, 150);
  const 状态 = 读状态(环境.队列, "L1");
  assert.equal(状态.工作区可接单, false);
  assert.match(String(状态.阻塞原因), /受损/);
  assert.deepEqual(读JSON(join(环境.队列, "L1-证据.json")), 证据前);   // 没被重采
  assert.equal(文件存在(环境.队列, "L1-diff.txt"), false);
  assert.equal(任务锁数(环境), 2);
});

test("L2 结单中阶段：凭证与 diff 丢失 + 已确认补采 → 能补采并保留原摘要与标记", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "L2");
  assert.equal(读状态(环境.队列, "L2").阶段, "结单中");
  const 原摘要 = 读状态(环境.队列, "L2").证据摘要;
  assert.ok(原摘要);

  rmSync(join(环境.队列, "L2-diff.txt"));
  rmSync(join(环境.队列, "L2-证据凭证.json"));
  writeFileSync(join(库.目录, "later.txt"), "后来的改动\n", "utf8");

  开关.开 = false;
  await 扫(环境, 1, 120);
  assert.match(String(读状态(环境.队列, "L2").阻塞原因), /受损/);

  写人工解除(环境, "L2", false);                  // 没确认补采 → 仍阻塞
  await 扫(环境, 1, 80);
  assert.equal(读状态(环境.队列, "L2").工作区可接单, false);

  写人工解除(环境, "L2", true);                   // 明确确认补采
  await 扫(环境, 1, 170);
  const 状态 = 读状态(环境.队列, "L2");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  const 证据 = 读JSON(join(环境.队列, "L2-证据.json"));
  assert.equal(证据.补采, true);
  assert.equal(证据.补采原摘要, 原摘要);
  assert.match(String(证据.补采可信度), /低/);
  assert.ok(证据.补采原因);
  assert.ok(证据.补采时间);
});

test("L3 凭证损坏 + diff 损坏 → 受损阻塞，不重采", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "L3");
  const 证据前 = 读JSON(join(环境.队列, "L3-证据.json"));

  writeFileSync(join(环境.队列, "L3-证据凭证.json"), "{ 这不是 json", "utf8");
  appendFileSync(join(环境.队列, "L3-diff.txt"), "\n乱改\n");

  开关.开 = false;
  await 扫(环境, 1, 120);
  assert.match(String(读状态(环境.队列, "L3").阻塞原因), /受损/);
  assert.deepEqual(读JSON(join(环境.队列, "L3-证据.json")), 证据前);
  assert.equal(任务锁数(环境), 2);
});

test("L4 凭证 / 证据 JSON / diff 的组合缺失：该阻塞的阻塞，证据完好可复用", async () => {
  const 场景们 = [
    { 名: "缺证据", 删: ["L4a-证据.json"], 应完成: false },
    { 名: "缺证据和diff", 删: ["L4b-证据.json", "L4b-diff.txt"], 应完成: false },
    { 名: "缺凭证和证据", 删: ["L4c-证据凭证.json", "L4c-证据.json"], 应完成: false },
    // 新版证据（带采集代次）必须同时有凭证 —— 凭证丢了按「受损」处理，不能当没事发生
    { 名: "只缺凭证", 删: ["L4d-证据凭证.json"], 应完成: false },
  ];
  for (const 场景 of 场景们) {
    const 库 = 建仓库();
    const 开关 = { 开: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
    const 编号 = 场景.删[0].replace("-证据.json", "").replace("-证据凭证.json", "").replace("-diff.txt", "");
    await 派单完成一轮(环境, 编号);
    for (const 名 of 场景.删) rmSync(join(环境.队列, 名));

    开关.开 = false;
    await 扫(环境, 1, 150);
    const 状态 = 读状态(环境.队列, 编号);
    if (场景.应完成) {
      assert.equal(状态.阶段, "已结束", 场景.名);
      assert.equal(状态.工作区可接单, true, 场景.名);
    } else {
      assert.equal(状态.工作区可接单, false, 场景.名);
      assert.match(String(状态.阻塞原因), /受损/, 场景.名);
    }
  }
});

test("M1 同编号、不同执行的不完整残留证据 → 新任务不得跳过采集", async () => {
  const 库 = 建仓库();
  const 甲 = 建环境({ worktree: 库.目录, gitMode: "off" });
  await 派单完成一轮(甲, "M1");
  const 旧证据 = 读JSON(join(甲.队列, "M1-证据.json"));
  assert.equal(旧证据.证据完整, false);
  assert.equal(旧证据.不完整类别, "gitModeOff");

  const 乙 = 建环境({ worktree: 库.目录, gitMode: "off" });    // 新执行（新的执行生命周期）
  写文件(乙.队列, "M1-证据.json", 旧证据);                    // 同编号的旧不完整残留
  写文件(乙.队列, "M1-状态.json", { 编号: "M1", 状态: "排队中", 阶段: "排队中" });
  await 派单完成一轮(乙, "M1");

  const 新证据 = 读JSON(join(乙.队列, "M1-证据.json"));
  assert.notEqual(新证据.执行生命周期, 旧证据.执行生命周期);
  assert.equal(新证据.执行生命周期, 乙.控制.生命周期);
});

test("M2 首次 diff 写盘失败 → 修复后人工解除必须真正重采（拿到 diff）", async () => {
  const 库 = 建仓库();
  const 环境 = 建环境({ worktree: 库.目录 });
  写请求(环境.队列, "M2", "做点事");
  await 扫(环境);
  const 消息ID = 读状态(环境.队列, "M2").消息ID;
  环境.发射("turn/start", { turn: 1 });
  环境.发射("user/message", { id: 消息ID });
  mkdirSync(join(环境.队列, "M2-diff.txt"), { recursive: true });      // 让交付记录写盘失败
  环境.发射("assistant/message", { turn: 1, step: 1, message: { content: [{ type: "text", text: "完" }] } });
  环境.发射("turn/end", { turn: 1, reason: { kind: "completed" } });
  await 睡(150);
  assert.equal(读状态(环境.队列, "M2").阶段, "等待核查");

  rmSync(join(环境.队列, "M2-diff.txt"), { recursive: true, force: true });
  写人工解除(环境, "M2", false);
  await 扫(环境, 1, 180);

  const 状态 = 读状态(环境.队列, "M2");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.状态, "已完成");
  assert.ok(文件存在(环境.队列, "M2-diff.txt"));       // 真正采到了 diff
  assert.equal(读JSON(join(环境.队列, "M2-证据.json")).证据完整, true);
});

test("M3 maxPatchBytes 按 UTF-8 字节截断，不劈多字节字符", async () => {
  const 库 = 建仓库();
  writeFileSync(join(库.目录, "a.txt"), "中文补丁内容\n".repeat(80), "utf8");   // 已跟踪文件 → 会进 diff
  const 环境 = 建环境({ worktree: 库.目录, maxPatchBytes: 256 });
  await 派单完成一轮(环境, "M3");

  const 状态 = 读状态(环境.队列, "M3");
  assert.equal(状态.状态, "已完成");
  const 证据 = 读JSON(join(环境.队列, "M3-证据.json"));
  assert.equal(证据.补丁截断, true);
  assert.ok(证据.补丁字节 > 256);

  const 交付 = readFileSync(join(环境.队列, "M3-diff.txt"), "utf8");
  assert.ok(!交付.includes("\uFFFD"), "不能出现替换字符（劈坏的多字节）");
  const 段们 = 交付.split("\n");
  const 起 = 段们.findIndex((l) => l.startsWith("# ── 完整补丁"));
  const 止 = 段们.findIndex((l) => l.startsWith("... 已截断"));
  assert.ok(起 >= 0 && 止 > 起);
  const 补丁段 = 段们.slice(起 + 2, 止).join("\n");
  assert.ok(Buffer.byteLength(补丁段, "utf8") <= 256, "实际保留的补丁字节数不能超过上限");
});

test("N1 补采成功后发布失败，交付文件被回退到补采前 → 状态摘要不一致 → 受损", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "N1");
  assert.equal(读状态(环境.队列, "N1").阶段, "结单中");
  const 旧摘要 = 读状态(环境.队列, "N1").证据摘要;

  // 记下第一次采集的证据三件套
  const 旧证据 = readFileSync(join(环境.队列, "N1-证据.json"), "utf8");
  const 旧凭证 = readFileSync(join(环境.队列, "N1-证据凭证.json"), "utf8");
  const 旧diff = readFileSync(join(环境.队列, "N1-diff.txt"), "utf8");

  appendFileSync(join(环境.队列, "N1-diff.txt"), "\n乱改\n");   // 破坏 → 受损
  await 扫(环境, 1, 80);
  assert.match(String(读状态(环境.队列, "N1").阻塞原因), /受损/);

  写人工解除(环境, "N1", true);                                 // 确认补采
  await 扫(环境, 1, 150);                                       // 补采成功，发布仍失败
  const 补采后 = 读状态(环境.队列, "N1");
  assert.equal(补采后.阶段, "结单中");
  assert.notEqual(补采后.证据摘要, 旧摘要);        // 状态摘要已经是补采后的

  // 把三件套回退到补采前（状态文件还留着补采后的摘要）
  writeFileSync(join(环境.队列, "N1-证据.json"), 旧证据, "utf8");
  writeFileSync(join(环境.队列, "N1-证据凭证.json"), 旧凭证, "utf8");
  writeFileSync(join(环境.队列, "N1-diff.txt"), 旧diff, "utf8");

  开关.开 = false;
  await 扫(环境, 1, 150);
  const 状态 = 读状态(环境.队列, "N1");
  assert.equal(状态.工作区可接单, false);
  assert.match(String(状态.阻塞原因), /受损/);
  assert.notEqual(状态.阶段, "已结束");
});

test("N2 状态文件里的证据摘要被改坏 → 与证据不一致 → 受损阻塞", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "N2");
  const 状态文件 = join(环境.队列, "N2-状态.json");
  const s = JSON.parse(readFileSync(状态文件, "utf8"));
  s.证据摘要 = "0".repeat(64);
  写文件(环境.队列, "N2-状态.json", s);

  开关.开 = false;
  await 扫(环境, 1, 120);
  const 状态 = 读状态(环境.队列, "N2");
  assert.equal(状态.工作区可接单, false);
  assert.match(String(状态.阻塞原因), /受损/);
});

test("N3 合法补采成功但发布失败 → 恢复写盘后可继续完成，补采标记保留", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "N3");
  appendFileSync(join(环境.队列, "N3-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  assert.match(String(读状态(环境.队列, "N3").阻塞原因), /受损/);

  写人工解除(环境, "N3", true);
  await 扫(环境, 1, 150);                    // 补采成功；发布仍然失败
  assert.equal(读状态(环境.队列, "N3").阶段, "结单中");
  assert.equal(读状态(环境.队列, "N3").工作区可接单, false);

  开关.开 = false;
  await 扫(环境, 1, 150);
  const 状态 = 读状态(环境.队列, "N3");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  const 证据 = 读JSON(join(环境.队列, "N3-证据.json"));
  assert.equal(证据.补采, true);
  assert.equal(证据.证据完整, true);
  assert.equal(状态.证据摘要, 证据.diff摘要);      // 状态里的摘要也跟着对上了
});

test("N4 证据已更新但状态进度还没写（状态过期）→ 刷新状态后继续收尾", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "N4");
  const 旧摘要 = 读状态(环境.队列, "N4").证据摘要;
  const 旧采集时间 = 读状态(环境.队列, "N4").采集时间;
  const 旧代次 = 读状态(环境.队列, "N4").采集代次;
  const 旧字节 = 读状态(环境.队列, "N4").证据字节;

  appendFileSync(join(环境.队列, "N4-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  写人工解除(环境, "N4", true);
  await 扫(环境, 1, 150);                    // 补采成功，发布失败
  const 新摘要 = 读状态(环境.队列, "N4").证据摘要;
  assert.notEqual(新摘要, 旧摘要);

  // 模拟「证据更新了但状态进度没写进去」：把状态里的摘要/采集时间倒回旧的
  const 状态文件 = join(环境.队列, "N4-状态.json");
  const s = JSON.parse(readFileSync(状态文件, "utf8"));
  s.证据摘要 = 旧摘要;
  s.证据字节 = 旧字节;
  s.采集时间 = 旧采集时间;
  s.采集代次 = 旧代次;            // 状态进度整份没跟上（代次也还是旧的）
  写文件(环境.队列, "N4-状态.json", s);

  开关.开 = false;
  await 扫(环境, 2, 80);
  const 状态 = 读状态(环境.队列, "N4");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.工作区可接单, true);
  assert.equal(状态.证据摘要, 新摘要);          // 状态被刷新成新证据的摘要
  assert.equal(状态.采集代次, 2);                // 代次也跟着证据补齐（不是 1）
});

test("N5 补采授权一次性：补采成功并再次受损后，重启不得自动再补采", async () => {
  const 库 = 建仓库();
  const 开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录,
    故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
  await 派单完成一轮(环境, "N5");
  assert.equal(读状态(环境.队列, "N5").阶段, "结单中");

  appendFileSync(join(环境.队列, "N5-diff.txt"), "\n乱改\n");   // 第一次受损
  await 扫(环境, 1, 80);
  assert.match(String(读状态(环境.队列, "N5").阻塞原因), /受损/);

  写人工解除(环境, "N5", true);                                  // 确认补采
  await 扫(环境, 1, 150);                                        // 补采成功 → 发布失败
  assert.equal(读状态(环境.队列, "N5").阶段, "结单中");
  assert.equal(读状态(环境.队列, "N5").采集代次, 2);              // 代次 +1 → 授权已用掉

  appendFileSync(join(环境.队列, "N5-diff.txt"), "\n又乱改\n"); // 再次受损 → 等待核查
  await 扫(环境, 1, 100);
  assert.equal(读状态(环境.队列, "N5").需要人工核查, true);

  // 重启 → 管理目录里的旧决定还带 已确认补采=true，但代次对不上 → 不得自动再补采
  开关.开 = false;
  环境.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 环境.队列, 协调目录: 环境.协调目录, 管理目录: 环境.管理目录,
    sessionId: 环境.sessionId, worktree: 库.目录 });
  await 扫(乙, 3, 80);

  const 中间 = 读状态(环境.队列, "N5");
  assert.equal(中间.工作区可接单, false);
  assert.match(String(中间.阻塞原因), /受损/);
  assert.equal(任务锁数(乙), 2);

  // 新的人工确认（带当前阻塞事件ID 与 补采代次=2）→ 才能再次补采并完成
  写人工解除(乙, "N5", true);
  await 扫(乙, 1, 170);
  assert.equal(读状态(环境.队列, "N5").阶段, "已结束");
  assert.equal(读状态(环境.队列, "N5").工作区可接单, true);
});

function 补采进度故障(发布开关, 进度开关) {
  return (e) => {
    if (e.操作 !== "写状态") return false;
    if (e.阶段 === "已结束") return 发布开关.开;
    if (e.采集进度 === "已采集") return 进度开关.开;    // 只打「采集进度」那次写（阶段可能因单调还是等待核查）
    return false;
  };
}

test("N6 补采进度写盘失败后自动恢复补齐代次；再次受损必须等新的人工确认（同实例）", async () => {
  const 库 = 建仓库();
  const 发布开关 = { 开: true };
  const 进度开关 = { 开: false };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: 补采进度故障(发布开关, 进度开关) });
  await 派单完成一轮(环境, "N6");
  assert.equal(读状态(环境.队列, "N6").采集代次, 1);

  appendFileSync(join(环境.队列, "N6-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  assert.match(String(读状态(环境.队列, "N6").阻塞原因), /受损/);

  进度开关.开 = true;
  写人工解除(环境, "N6", true);
  await 扫(环境, 1, 150);
  assert.equal(读状态(环境.队列, "N6").采集代次, 1);
  assert.equal(读JSON(join(环境.队列, "N6-证据.json")).采集代次, 2);

  进度开关.开 = false;
  await 扫(环境, 1, 150);
  assert.equal(读状态(环境.队列, "N6").采集代次, 2);
  assert.equal(读状态(环境.队列, "N6").阶段, "结单中");

  appendFileSync(join(环境.队列, "N6-diff.txt"), "\n又乱改\n");
  await 扫(环境, 1, 100);
  assert.equal(读状态(环境.队列, "N6").需要人工核查, true);

  await 扫(环境, 3, 60);
  const 状态 = 读状态(环境.队列, "N6");
  assert.equal(状态.工作区可接单, false);
  assert.equal(状态.采集代次, 2);
  assert.match(String(状态.阻塞原因), /受损/);

  发布开关.开 = false;
  写人工解除(环境, "N6", true);
  await 扫(环境, 1, 170);
  assert.equal(读状态(环境.队列, "N6").阶段, "已结束");
  assert.equal(读状态(环境.队列, "N6").采集代次, 3);
});

test("N6b 同样的窗口在插件重启后也认代次：自动恢复补齐，不乱补采", async () => {
  const 库 = 建仓库();
  const 发布开关 = { 开: true };
  const 进度开关 = { 开: false };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: 补采进度故障(发布开关, 进度开关) });
  await 派单完成一轮(环境, "N6b");

  appendFileSync(join(环境.队列, "N6b-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  进度开关.开 = true;
  写人工解除(环境, "N6b", true);
  await 扫(环境, 1, 150);
  assert.equal(读状态(环境.队列, "N6b").采集代次, 1);

  进度开关.开 = false;
  发布开关.开 = false;
  环境.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 环境.队列, 协调目录: 环境.协调目录, 管理目录: 环境.管理目录,
    sessionId: 环境.sessionId, worktree: 库.目录 });
  await 扫(乙, 2, 80);
  assert.equal(读状态(环境.队列, "N6b").采集代次, 2);
  assert.equal(读状态(环境.队列, "N6b").阶段, "已结束");
  assert.equal(读JSON(join(环境.队列, "N6b-证据.json")).采集代次, 2);
});

test("O1 进度还没恢复就再受损：旧补采授权不能再次采集（同实例）", async () => {
  const 库 = 建仓库();
  const 发布开关 = { 开: true };
  const 进度开关 = { 开: false };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: 补采进度故障(发布开关, 进度开关) });
  await 派单完成一轮(环境, "O1");
  assert.equal(读状态(环境.队列, "O1").采集代次, 1);
  写请求(环境.队列, "O1-B", "下一个");

  appendFileSync(join(环境.队列, "O1-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  assert.match(String(读状态(环境.队列, "O1").阻塞原因), /受损/);

  进度开关.开 = true;
  写人工解除(环境, "O1", true);                 // 确认补采；进度写盘连续被拒
  await 扫(环境, 3, 60);
  assert.equal(读状态(环境.队列, "O1").采集代次, 1);            // 状态还停在第 1 代
  const 证据2 = 读JSON(join(环境.队列, "O1-证据.json"));
  assert.equal(证据2.采集代次, 2);                              // 证据已经第 2 代
  const 二代摘要 = 证据2.diff摘要;
  const 二代字节 = 证据2.diff字节;

  // 状态还没刷新之前：工作区追加 LATER，再破坏交付 diff
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  appendFileSync(join(环境.队列, "O1-diff.txt"), "\n再破坏\n");
  进度开关.开 = false;
  await 扫(环境, 4, 80);

  const 状态 = 读状态(环境.队列, "O1");
  assert.equal(状态.工作区可接单, false);          // 仍阻塞
  assert.equal(状态.需要人工核查, true);
  assert.equal(任务锁数(环境), 2);                // 两把锁还在
  assert.equal(读JSON(join(环境.队列, "O1-证据.json")).diff摘要, 二代摘要);   // 没被重采
  assert.equal((读状态(环境.队列, "O1-B") || { 状态: "排队中" }).状态, "排队中");

  // 新的人工确认 → 才再采一次，并且只推进一次
  发布开关.开 = false;                            // 放开终态发布
  写人工解除(环境, "O1", true);
  await 扫(环境, 2, 80);
  const 状态3 = 读状态(环境.队列, "O1");
  const 证据3 = 读JSON(join(环境.队列, "O1-证据.json"));
  const 凭证3 = 读JSON(join(环境.队列, "O1-证据凭证.json"));
  assert.equal(状态3.阶段, "已结束");
  assert.equal(状态3.采集代次, 3);
  assert.equal(证据3.采集代次, 3);
  assert.equal(凭证3.采集代次, 3);
  assert.equal(证据3.补采原代次, 2);
  assert.equal(证据3.补采原摘要, 二代摘要);
  assert.equal(证据3.补采原字节, 二代字节);
  assert.notEqual(证据3.diff摘要, 二代摘要);
  assert.equal(环境.计数.followup, 2);            // A 一次 + B 一次（只在安全结单后）
  await 扫(环境, 2, 60);                          // 新授权也只消费一次
  assert.equal(读状态(环境.队列, "O1").采集代次, 3);
});

test("O2 同样的窗口跨进程接管：旧授权不能再次补采（三件套删光）", async () => {
  const 库 = 建仓库();
  const 发布开关 = { 开: true };
  const 进度开关 = { 开: false };
  const 甲 = 建环境({ worktree: 库.目录, 故障注入: 补采进度故障(发布开关, 进度开关) });
  await 派单完成一轮(甲, "O2");
  写请求(甲.队列, "O2-B", "下一个");
  appendFileSync(join(甲.队列, "O2-diff.txt"), "\n乱改\n");
  await 扫(甲, 1, 80);

  进度开关.开 = true;
  写人工解除(甲, "O2", true);
  await 扫(甲, 3, 60);
  assert.equal(读状态(甲.队列, "O2").采集代次, 1);
  assert.equal(读JSON(join(甲.队列, "O2-证据.json")).采集代次, 2);
  const 二代摘要 = 读JSON(join(甲.队列, "O2-证据.json")).diff摘要;

  rmSync(join(甲.队列, "O2-diff.txt"));
  rmSync(join(甲.队列, "O2-证据.json"));
  rmSync(join(甲.队列, "O2-证据凭证.json"));
  writeFileSync(join(库.目录, "a.txt"), readFileSync(join(库.目录, "a.txt"), "utf8") + "LATER\n", "utf8");
  进度开关.开 = false;

  甲.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 甲.队列, 协调目录: 甲.协调目录, 管理目录: 甲.管理目录,
    sessionId: 甲.sessionId, worktree: 库.目录 });
  await 扫(乙, 4, 80);

  const 状态 = 读状态(甲.队列, "O2");
  assert.equal(状态.工作区可接单, false);
  assert.equal(状态.需要人工核查, true);
  assert.equal(任务锁数(乙), 2);
  assert.equal((读状态(甲.队列, "O2-B") || { 状态: "排队中" }).状态, "排队中");
  assert.equal(乙.计数.followup, 0);

  // 新的人工确认 → 第 3 代（三件套早就删光，上一代摘要要从可信账本里找回来）
  写人工解除(乙, "O2", true);
  await 扫(乙, 2, 90);
  const 证据3 = 读JSON(join(甲.队列, "O2-证据.json"));
  assert.equal(读状态(甲.队列, "O2").阶段, "已结束");
  assert.equal(证据3.采集代次, 3);
  assert.equal(证据3.补采原代次, 2);
  assert.equal(证据3.补采原摘要, 二代摘要);
  assert.equal(乙.计数.followup, 1);
});

test("O3 进度未恢复时删掉证据 JSON：旧授权同样不能再采（原实例）", async () => {
  const 库 = 建仓库();
  const 发布开关 = { 开: true };
  const 进度开关 = { 开: false };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: 补采进度故障(发布开关, 进度开关) });
  await 派单完成一轮(环境, "O3");
  appendFileSync(join(环境.队列, "O3-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  进度开关.开 = true;
  写人工解除(环境, "O3", true);
  await 扫(环境, 3, 60);
  assert.equal(读状态(环境.队列, "O3").采集代次, 1);

  rmSync(join(环境.队列, "O3-证据.json"));
  进度开关.开 = false;
  await 扫(环境, 3, 80);
  assert.equal(读状态(环境.队列, "O3").工作区可接单, false);
  assert.equal(读状态(环境.队列, "O3").需要人工核查, true);
  assert.equal(任务锁数(环境), 2);
});

test("O4 首次采集进度没写进去 → 恢复时按已核验证据补齐第 1 代与全部进度字段", async () => {
  const 库 = 建仓库();
  const 发布开关 = { 开: false };
  const 进度开关 = { 开: true };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: 补采进度故障(发布开关, 进度开关) });
  await 派单完成一轮(环境, "O4");
  const 中间 = 读状态(环境.队列, "O4");
  assert.equal(中间.采集进度, null);
  assert.equal(中间.采集代次, null);
  assert.equal(读JSON(join(环境.队列, "O4-证据.json")).采集代次, 1);

  进度开关.开 = false;
  await 扫(环境, 2, 80);
  const 状态 = 读状态(环境.队列, "O4");
  assert.equal(状态.阶段, "已结束");
  assert.equal(状态.状态, "已完成");
  assert.equal(状态.采集进度, "已采集");
  assert.equal(状态.采集代次, 1);
  const 证据 = 读JSON(join(环境.队列, "O4-证据.json"));
  assert.equal(状态.证据摘要, 证据.diff摘要);
  assert.equal(状态.证据字节, 证据.diff字节);
  assert.ok(状态.采集时间);
});

test("P1 单边改动（凭证代次/证据代次/删凭证/坏凭证/删状态摘要字节）都不能被接受", async () => {
  const 变体们 = [
    ["凭证代次99", (环境) => {
      const p = join(环境.队列, "V-证据凭证.json");
      const j = JSON.parse(readFileSync(p, "utf8")); j.采集代次 = 99;
      writeFileSync(p, JSON.stringify(j), "utf8");
    }],
    ["证据代次2", (环境) => {
      const p = join(环境.队列, "V-证据.json");
      const j = JSON.parse(readFileSync(p, "utf8")); j.采集代次 = 2;
      writeFileSync(p, JSON.stringify(j), "utf8");
    }],
    ["删凭证", (环境) => { rmSync(join(环境.队列, "V-证据凭证.json")); }],
    ["坏凭证", (环境) => { writeFileSync(join(环境.队列, "V-证据凭证.json"), "{ 不是 json", "utf8"); }],
    ["删状态摘要字节", (环境) => {
      const p = join(环境.队列, "V-状态.json");
      const j = JSON.parse(readFileSync(p, "utf8"));
      delete j.证据摘要; delete j.证据字节;
      writeFileSync(p, JSON.stringify(j), "utf8");
    }],
  ];
  for (const [名, 改] of 变体们) {
    const 库 = 建仓库();
    const 开关 = { 开: true };
    const 环境 = 建环境({ worktree: 库.目录,
      故障注入: (e) => 开关.开 && e.操作 === "写状态" && e.阶段 === "已结束" });
    await 派单完成一轮(环境, "V");
    assert.equal(读状态(环境.队列, "V").采集代次, 1, 名);
    改(环境);
    开关.开 = false;
    await 扫(环境, 2, 80);
    const 状态 = 读状态(环境.队列, "V");
    assert.equal(状态.工作区可接单, false, 名);
    assert.equal(状态.需要人工核查, true, 名);
    assert.notEqual(状态.阶段, "已结束", 名);
  }
});

test("O5 补采授权占用写下去之后崩溃（还没采到新证据）→ 重启后也不自动补采，要新确认", async () => {
  const 库 = 建仓库();
  const 发布开关 = { 开: true };
  const 卡写一 = { 开: false };
  const 环境 = 建环境({ worktree: 库.目录, 故障注入: (e) => {
    if (e.操作 !== "写状态") return false;
    if (e.阶段 === "已结束") return 发布开关.开;
    if (卡写一.开 && e.阶段 === "结单中" && e.采集进度 === null) return true;   // 卡住补采前的写1
    return false;
  } });
  await 派单完成一轮(环境, "O5");
  assert.equal(读状态(环境.队列, "O5").采集代次, 1);

  appendFileSync(join(环境.队列, "O5-diff.txt"), "\n乱改\n");
  await 扫(环境, 1, 80);
  assert.match(String(读状态(环境.队列, "O5").阻塞原因), /受损/);

  卡写一.开 = true;                    // 占用记录会先写下去，然后卡在「采之前的写1」
  写人工解除(环境, "O5", true);
  await 扫(环境, 1, 120);
  const 决定 = 读JSON(join(环境.管理目录, 人工解除决定文件名(环境.队列, "O5")));
  assert.equal(决定.补采已占用, true);            // 授权已经占用了
  assert.equal(读状态(环境.队列, "O5").采集代次, 1);
  assert.equal(读JSON(join(环境.队列, "O5-证据.json")).采集代次, 1);   // 还没采到新证据

  卡写一.开 = false;
  await 扫(环境, 2, 80);                          // 恢复写盘：也不能靠旧授权补采
  assert.equal(读状态(环境.队列, "O5").工作区可接单, false);
  assert.equal(读状态(环境.队列, "O5").需要人工核查, true);
  assert.equal(任务锁数(环境), 2);

  // 重启后同样不认旧授权
  发布开关.开 = false;
  环境.控制.模拟死亡();
  const 乙 = 建环境({ 队列: 环境.队列, 协调目录: 环境.协调目录, 管理目录: 环境.管理目录,
    sessionId: 环境.sessionId, worktree: 库.目录 });
  await 扫(乙, 2, 80);
  assert.equal(读状态(环境.队列, "O5").工作区可接单, false);

  // 新确认（新决定，占用清零）→ 才能补采并完成
  写人工解除(乙, "O5", true);
  await 扫(乙, 2, 90);
  assert.equal(读状态(环境.队列, "O5").阶段, "已结束");
  assert.equal(读JSON(join(环境.队列, "O5-证据.json")).采集代次, 2);
});

"""公开邀请 MCP 的隔离状态测试。不连接宿主或执行模型。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import io
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
import uuid
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "client"))
import waybill_mcp as mcp


甲, 乙, 档案, 另档 = [str(uuid.uuid4()) for _ in range(4)]
邀请 = "WB-" + "f" * 32


def 请求(tid=甲):
    return dict(name="waybill_apply", arguments=dict(inviteId=邀请), _meta=dict(threadId=tid, sessionId=tid))


def 收到(result):
    return json.loads(result["content"][0]["text"])


class 公开申请(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "requests.sqlite"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.store = mcp.原申请(self.db)

    def test_派单断线换进程仅核对并拒绝错单(self):
        key = dict(bindingId=乙, taskKey="test_1")
        log = []

        def 网络(msg):
            log.append(msg)
            if len(log) == 1:
                raise OSError("模拟丢失首个回执")
            return dict(state="completed", taskId=log[0]["body"][:36].decode() if len(log) == 2 else 乙)

        def 送(args, tool="waybill_send"):
            with closing(sqlite3.connect(self.path)) as db:
                return 收到(mcp.调用(dict(请求(), name=tool, arguments=args), mcp.原申请(db),
                                lambda source, *, 允许新建: None if 允许新建 else (档案, 网络)))

        原 = dict(key, instruction="测试甲\n测试乙")
        self.assertEqual(送(key, "waybill_status")["status"], "unknown")
        self.assertEqual(送(原)["status"], "unknown")
        self.assertEqual(送(原), dict(status="completed", taskKey="test_1"))
        self.assertEqual(送(key, "waybill_status")["status"], "unknown")
        self.assertEqual(送(dict(原, bindingId=甲))["status"], "conflict")
        self.assertEqual(送(dict(原, instruction="另一条"))["status"], "conflict")
        self.assertEqual([x["op"] for x in log], ["dispatch", "status", "status"])
        self.assertEqual(log[1]["body"], log[0]["body"][:36])
        self.assertEqual(log[0]["body"][36:], 原["instruction"].encode())
        self.assertNotIn("测试".encode(), self.path.read_bytes())

    def test_同一短号并发和落盘失败(self):
        gate = threading.Barrier(3)
        def 请求一次(_):
            db = sqlite3.connect(self.path)
            try:
                store = mcp.原申请(db)
                gate.wait(5)
                return store.原任务(("codex", 甲), 档案, 乙, "t-01", b"test")
            finally:
                db.close()
        with ThreadPoolExecutor(3) as worker:
            rows = list(worker.map(请求一次, range(3)))
        self.assertEqual(sorted(x[0] for x in rows), ["dispatch", "status", "status"])
        self.assertEqual(len(set(x[1] for x in rows)), 1)
        self.db.execute("PRAGMA query_only=ON")
        args = dict(bindingId=乙, taskKey="new", instruction="hello")
        log = []
        result = mcp.调用(dict(请求(), name="waybill_send", arguments=args), self.store,
                        lambda *a, **kw: (档案, log.append))
        self.assertEqual(收到(result)["status"], "not_submitted")
        self.assertFalse(log)

    def test_任务参数错误不取档不联网(self):
        base = dict(bindingId=乙, taskKey="t1", instruction="a")
        for invalid in (dict(instruction=" "), dict(instruction="a\0"), dict(instruction="中"*5462),
                        dict(instruction=1), dict(clientId=甲), dict(taskKey=""), dict(sessionId=甲),
                        dict(taskKey="a"*33), dict(taskKey="A"), dict(bindingId="WB-"+"1"*32), dict(taskId=甲)):
            result = mcp.调用(dict(请求(), name="waybill_send", arguments=dict(base, **invalid)), self.store, None)
            self.assertIn(收到(result)["reason"], ("invalid_parameters", "invalid_instruction"))
        self.assertFalse(self.db.execute("SELECT * FROM tasks").fetchall())

    def test_任务索引错位拒绝且缺行时仍是原号(self):
        args = (("codex", 甲), 档案, 乙, "demo", b"text")
        original = self.store.原任务(*args)
        self.db.execute("UPDATE tasks SET task=?", (另档,))
        self.db.commit()
        with self.assertRaises(ValueError):
            self.store.原任务(*args)
        self.db.execute("DELETE FROM tasks")
        self.db.commit()
        self.assertEqual(self.store.原任务(*args), original)

    def test_模型不可指定来源或传旧码(self):
        with patch.dict("os.environ", CODEX_THREAD_ID=甲):
            for args in (dict(inviteId=邀请, threadId=甲), dict(inviteId=邀请, profile=甲),
                         dict(inviteId="a"*22+"."+"b"*32), dict(inviteId=邀请+"\n"), {}):
                self.assertEqual(收到(mcp.申请(dict(请求(), arguments=args), self.store, None))["reason"],
                                 "invalid_invitation")
            for meta in ({}, None, dict(threadId=甲, sessionId=乙), dict(threadId=甲, agentId=乙),
                         dict(threadId="session-"+甲), dict(threadId="")):
                self.assertEqual(收到(mcp.申请(dict(请求(), _meta=meta), self.store, None))["reason"],
                                 "source_unavailable")
            self.assertEqual(收到(mcp.申请(请求(), self.store, None))["reason"], "not_paired")
            self.assertEqual(self.db.execute("SELECT COUNT(*) FROM requests").fetchone()[0], 0)

    def test_轮次标识冲突及分叉沿用父号时不选档(self):
        key = "x-codex-turn-metadata"
        for turn in (None, "", {}, dict(thread_id=乙), dict(thread_id=甲, session_id=乙),
                     dict(thread_id=甲, agent_id="other"), dict(thread_id=甲, forked_from_thread_id=甲),
                     dict(thread_id=甲, forked_from_thread_id="")):
            params = 请求()
            params["_meta"][key] = turn
            已取 = []
            result = 收到(mcp.申请(params, self.store, 已取.append))
            self.assertEqual(result, dict(status="not_submitted", reason="source_unavailable"))
            self.assertEqual(已取, [])
        self.assertEqual(self.db.execute("SELECT count(*) FROM requests").fetchone()[0], 0)

    def test_相同前缀的完整编号独立且不随窗口轮次或标题变化(self):
        a, b = ("018fffff-1234-7abc-89ab-00000000000" + i for i in "12")
        for tid in (a, b, a):
            meta = dict(threadId=tid, sessionId=tid, windowId=str(uuid.uuid4()), title="同名")
            turn = dict(thread_id=tid, session_id=tid, turn_id=str(uuid.uuid4()))
            if tid == b:
                turn["forked_from_thread_id"] = a
            meta["x-codex-turn-metadata"] = turn
            self.assertEqual(mcp._来源(meta), ("codex", tid))
        self.assertIsNone(mcp._来源(dict(threadId=a, thread_id=b)))
        self.assertIsNone(mcp._来源(dict(sessionId=a)))

    def test_断线后跨进程只查原号并过滤内部字段(self):
        已发 = []
        def 发送(x):
            已发.append(x)
            if len(已发) == 1:
                raise TimeoutError("private-exception")
            return dict(status="pending", clientId=档案, comparison="001234", confirmBy=123, private="ignored")

        def 通道(source):
            self.assertEqual(source, ("codex", 甲))
            return 档案, 发送

        self.assertEqual(收到(mcp.申请(请求(), self.store, 通道)), dict(status="unknown", next="check_original"))
        self.db.close()
        db = sqlite3.connect(self.path)
        self.addCleanup(db.close)
        store = mcp.原申请(db)
        self.assertEqual(收到(mcp.申请(请求(), store, 通道)),
                         dict(status="pending", clientId=档案, comparison="001234", confirmBy=123))
        self.assertEqual([x["op"] for x in 已发], ["apply", "check"])
        self.assertEqual(已发[0]["requestId"], 已发[1]["requestId"])
        self.assertEqual(收到(mcp.申请(请求(), store, lambda _: (另档, 发送)))["reason"], "profile_unavailable")
        self.assertEqual(len(已发), 2)

    def test_申请号并发首次只产生一次提交(self):
        起点 = threading.Barrier(4)
        def 并发(_):
            db = sqlite3.connect(self.path)
            try:
                store = mcp.原申请(db)
                起点.wait(5)
                return store.取得(("codex", 甲), 邀请, 档案)
            finally:
                db.close()
        with ThreadPoolExecutor(4) as pool:
            批 = list(pool.map(并发, range(4)))
        self.assertEqual(sum(r["op"] == "apply" for r in 批), 1)
        self.assertEqual(len({r["requestId"] for r in 批}), 1)
        b = self.store.取得(("codex", 乙), 邀请, 另档)
        self.assertNotEqual(批[0]["requestId"], b["requestId"])

    def test_写盘失败不提交未确认结果不重投(self):
        已发 = []
        def 发送(x):
            已发.append(x["op"])
            return dict(status="pending", clientId=另档, comparison="001234", confirmBy=123)
        def 调用():
            return 收到(mcp.申请(请求(), self.store, lambda _: (档案, 发送)))["status"]
        self.db.execute("PRAGMA query_only=ON")
        self.assertEqual(调用(), "not_submitted")
        self.assertEqual(已发, [])
        self.db.execute("PRAGMA query_only=OFF")
        self.assertEqual([调用(), 调用()], ["unknown", "unknown"])
        self.assertEqual(已发, ["apply", "check"])

    def test_列表只认本次来源且不得指定档案(self):
        已查 = []
        def 通道(source, *, 允许新建):
            self.assertFalse(允许新建)
            已查.append(source)
            return None
        def 查(args, meta=None):
            return 收到(mcp.调用(dict(请求(), name="waybill_list", arguments=args,
                                    _meta=meta or {"threadId": 甲}), self.store, 通道))
        for args in (None, {"after": None}, {"bindingId": 甲}, {"client": 档案}, {"inviteId": 邀请},
                     {"after": 甲, "threadId": 乙}, {"after": ""}, {"after": 甲[:8]}):
            self.assertEqual(查(args)["reason"], "invalid_parameters")
        self.assertEqual(查({}, {"threadId": 甲, "sessionId": 乙})["reason"], "source_unavailable")
        self.assertFalse(已查)
        self.assertEqual(查({}), dict(status="ok", items=[], next=None))
        self.assertEqual(已查, [("codex", 甲)])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM requests").fetchone()[0], 0)

    def test_列表仅返回本页摘要并拒绝错序和额外字段(self):
        refs = sorted(str(uuid.uuid4()) for _ in range(5))
        rows = [dict(bindingId=ref, title="示例🧵"*8, actions=["dispatch", "status", "reply"],
                     bindingUntil=None, timeoutMinutes=35791) for ref in refs]
        result = dict(status="ok", items=rows[:4], next=refs[3])
        ok = mcp._列表结果(result, "")
        self.assertLess(len(json.dumps(ok)), 4000)
        self.assertEqual(收到(ok), result)
        self.assertEqual(收到(mcp._列表结果(dict(result, items=rows[4:], next=None), refs[3]))["items"], rows[4:])
        for change in (dict(next=refs[4]), dict(items=rows), dict(items=rows[:4][::-1]), dict(extra=True)):
            with self.assertRaises(ValueError):
                mcp._列表结果(dict(result, **change), "")
        for change in (dict(sessionId=甲), dict(title=""), dict(title="\x00"), dict(timeoutMinutes=True),
                       dict(bindingUntil=False), dict(actions=["approve"]), dict(bindingId=refs[1])):
            with self.assertRaises(ValueError):
                mcp._列表结果(dict(result, items=[dict(rows[0], **change), *rows[1:4]]), "")

    def test_标准输入只提供申请和本人列表拒绝未初始化和重复键(self):
        def rpc(method, n, params=None):
            r = dict(jsonrpc="2.0", method=method, params=params or {})
            if n is not None:
                r["id"] = n
            return json.dumps(r).encode() + b"\n"
        调用 = rpc("tools/call", 7, 请求())
        输入 = b"".join([调用, rpc("initialize", 1, dict(protocolVersion="2025-06-18")),
                        rpc("notifications/initialized", None), rpc("tools/list", 2),
                        rpc("tools/call", 3, dict(name="approve")),
                        调用.replace(b'"threadId":', b'"threadId":"duplicate","threadId":'), 调用])
        输出 = io.BytesIO()
        mcp.运行(输入=io.BytesIO(输入), 输出=输出)
        self.assertNotIn(甲.encode(), 输出.getvalue())
        self.assertNotIn(邀请.encode(), 输出.getvalue())
        responses = [json.loads(line) for line in 输出.getvalue().splitlines()]
        self.assertEqual(len(responses), 6)
        for i in (0, 3, 4):
            self.assertIn("error", responses[i])
        tools = responses[2]["result"]["tools"]
        self.assertEqual([x["name"] for x in tools], ["waybill_apply", "waybill_list", "waybill_send", "waybill_status"])
        self.assertTrue(tools[1]["annotations"]["readOnlyHint"])
        self.assertEqual(收到(responses[-1]["result"])["reason"], "not_paired")

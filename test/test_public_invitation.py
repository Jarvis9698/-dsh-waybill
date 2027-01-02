"""公开邀请 MCP 的隔离状态测试。不连接宿主或执行模型。"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import base64
import hashlib
import io
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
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


class 无目标握手(unittest.TestCase):
    def test_只用公开服务描述不读取档案(self):
        import waybill_worker as worker
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            service = dict(service=档案, serverKey="fixture")
            (root / "endpoint.json").write_text(json.dumps(dict(port=12345, service=service)))
            params = dict(name="waybill_check", arguments={})
            with patch.object(sqlite3, "connect", side_effect=AssertionError("握手不打开数据库")) as db, \
                    patch("waybill_identity._取公钥"), patch("waybill_identity.核对服务证明") as check:
                for meta, expected in (({}, False), ({"threadId": 甲}, True),
                                       ({"threadId": 甲, "thread_id": 乙}, False)):
                    self.assertEqual(收到(worker.执行(root, dict(params, _meta=meta), 构建号="123456789abc")),
                                     dict(status="ok", protocol=2, build="123456789abc", sourceAvailable=expected))
                self.assertEqual(check.call_count, 3)
                for extra in (dict(arguments={"threadId": 乙}), dict(inviteId=邀请), dict(arguments=None)):
                    result = 收到(worker.执行(root, dict(params, **extra)))
                    self.assertEqual(result, dict(status="not_submitted", reason="invalid_parameters"))
                self.assertEqual(check.call_count, 3)
                check.side_effect = ValueError("服务不匹配")
                self.assertEqual(收到(worker.执行(root, params)), dict(status="not_submitted", reason="service_unavailable"))
                db.assert_not_called()
                self.assertEqual([p.name for p in root.iterdir()], ["endpoint.json"])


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
        self.assertEqual(log[1]["body"], log[0]["body"][:36] + (20000).to_bytes(4, "big"))
        self.assertEqual(log[2]["body"], log[0]["body"][:36])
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

    def _调任务(self, tool, args, 发送, tid=甲):
        def 通道(source, *, 允许新建):
            self.assertFalse(允许新建)
            return 档案, 发送
        return 收到(mcp.调用(dict(请求(tid), name=tool, arguments=args), self.store, 通道))

    def _登记原任务(self, 来源, binding, short, text=b"orig"):
        op, task = self.store.原任务(来源, 档案, binding, short, text)
        self.assertEqual(op, "dispatch")
        return task

    def test_05_2_正常忙拒补查返回原因与可用原短号且旧接口不改(self):
        atask = self._登记原任务(("codex", 甲), 乙, "a_key")
        btask = str(uuid.uuid5(uuid.UUID(档案), 乙 + "/b_key"))
        calls = []
        def 发送(msg):
            calls.append(msg)
            body = msg.get("body", b"")
            if msg["op"] == "dispatch":
                return dict(taskId=btask, state="not_sent")
            if msg["op"] == "reply":
                return dict(taskId=btask, state="not_sent")
            if body == btask.encode() + b"WB4:detail":
                self.assertEqual(msg, dict(op="status", bindingId=乙, body=body,
                                           requestId=hashlib.sha256(body).hexdigest()))
                return dict(taskId=btask, state="not_sent", reason="binding_busy", blockedBy=atask)
            return dict(taskId=btask, state="not_sent")
        r = self._调任务("waybill_send", dict(bindingId=乙, taskKey="b_key", instruction="B", waitSeconds=0), 发送)
        self.assertEqual(r, dict(status="not_sent", taskKey="b_key", reason="binding_busy", blockedByTaskKey="a_key"))
        self.assertEqual([m["op"] for m in calls], ["dispatch", "status"])
        self.assertNotIn(atask, json.dumps(r, ensure_ascii=False))
        self.assertNotIn(btask, json.dumps(r, ensure_ascii=False))
        self.assertEqual(self.db.execute("SELECT count(*) FROM tasks").fetchone()[0], 2)
        for tool, args, ops in [
            ("waybill_status", dict(bindingId=乙, taskKey="b_key"), ["status", "status"]),
            ("waybill_wait", dict(bindingId=乙, taskKey="b_key"), ["status", "status"]),
        ]:
            calls.clear()
            r = self._调任务(tool, args, 发送)
            self.assertEqual(r, dict(status="not_sent", taskKey="b_key", reason="binding_busy", blockedByTaskKey="a_key"), tool)
            self.assertEqual([m["op"] for m in calls], ops, tool)
            self.assertEqual(len([m for m in calls if m.get("body", b"")[36:] == b"WB4:detail"]), 1, tool)
        calls.clear()
        r = self._调任务("waybill_reply", dict(bindingId=乙, taskKey="b_key"), 发送)
        self.assertEqual(r, dict(status="not_sent", taskKey="b_key"))
        self.assertEqual([m["op"] for m in calls], ["reply"])

    def test_05_2_本地映射跨对话错绑定无记录或损坏不猜短号(self):
        btask = str(uuid.uuid5(uuid.UUID(档案), 乙 + "/b_key"))
        busy = dict(taskId=btask, state="not_sent", reason="binding_busy")
        def 查(来源, 发送, blockedBy):
            self.db.execute("DELETE FROM tasks")
            self.db.commit()
            self._登记原任务(来源, 乙, "b_key", b"B")
            calls = []
            def 网络(msg):
                calls.append(msg)
                if msg.get("body", b"") == btask.encode() + b"WB4:detail":
                    return dict(busy, blockedBy=blockedBy)
                return dict(taskId=btask, state="not_sent")
            r = self._调任务("waybill_status", dict(bindingId=乙, taskKey="b_key"), 网络, tid=来源[1])
            self.assertEqual(r, dict(status="not_sent", taskKey="b_key", reason="binding_busy"))
            self.assertEqual([m["op"] for m in calls], ["status", "status"])
            self.assertNotIn(blockedBy, json.dumps(r, ensure_ascii=False))
        # 跨对话：A 映射在另一条对话，当前对话不能借用。
        atask = str(uuid.uuid5(uuid.UUID(档案), 乙 + "/a_key"))
        self.db.execute("DELETE FROM tasks"); self.db.commit()
        self._登记原任务(("codex", 甲), 乙, "a_key")
        self._登记原任务(("codex", 乙), 乙, "b_key", b"B")
        calls = []
        def 跨(msg):
            calls.append(msg)
            if msg.get("body", b"") == btask.encode() + b"WB4:detail":
                return dict(busy, blockedBy=atask)
            return dict(taskId=btask, state="not_sent")
        self.assertEqual(self._调任务("waybill_status", dict(bindingId=乙, taskKey="b_key"), 跨, tid=乙),
                         dict(status="not_sent", taskKey="b_key", reason="binding_busy"))
        # 错绑定：A 映射属于另一绑定。
        self.db.execute("DELETE FROM tasks"); self.db.commit()
        wrong = str(uuid.uuid5(uuid.UUID(档案), 甲 + "/a_key"))
        self._登记原任务(("codex", 甲), 甲, "a_key")
        self._登记原任务(("codex", 甲), 乙, "b_key", b"B")
        calls.clear()
        def 错绑(msg):
            calls.append(msg)
            if msg.get("body", b"") == btask.encode() + b"WB4:detail":
                return dict(busy, blockedBy=wrong)
            return dict(taskId=btask, state="not_sent")
        self.assertEqual(self._调任务("waybill_status", dict(bindingId=乙, taskKey="b_key"), 错绑),
                         dict(status="not_sent", taskKey="b_key", reason="binding_busy"))
        # 无记录：服务给出合法 A 号，本地没有映射。
        self.db.execute("DELETE FROM tasks"); self.db.commit()
        self._登记原任务(("codex", 甲), 乙, "b_key", b"B")
        missing = str(uuid.uuid5(uuid.UUID(档案), 乙 + "/missing"))
        calls.clear()
        def 无记(msg):
            calls.append(msg)
            if msg.get("body", b"") == btask.encode() + b"WB4:detail":
                return dict(busy, blockedBy=missing)
            return dict(taskId=btask, state="not_sent")
        self.assertEqual(self._调任务("waybill_status", dict(bindingId=乙, taskKey="b_key"), 无记),
                         dict(status="not_sent", taskKey="b_key", reason="binding_busy"))
        # 本地映射的重算任务号不符：不输出短号。
        self.db.execute("DELETE FROM tasks"); self.db.commit()
        self._登记原任务(("codex", 甲), 乙, "a_key")
        self._登记原任务(("codex", 甲), 乙, "b_key", b"B")
        corrupted = str(uuid.uuid4())
        self.db.execute("UPDATE tasks SET task=? WHERE short='a_key'", (corrupted,))
        self.db.commit()
        calls.clear()
        def 坏映射(msg):
            calls.append(msg)
            if msg.get("body", b"") == btask.encode() + b"WB4:detail":
                return dict(busy, blockedBy=corrupted)
            return dict(taskId=btask, state="not_sent")
        self.assertEqual(self._调任务("waybill_status", dict(bindingId=乙, taskKey="b_key"), 坏映射),
                         dict(status="not_sent", taskKey="b_key", reason="binding_busy"))

    def test_05_2_旧端坏回执断线保留基础回执且只补查一次(self):
        atask = self._登记原任务(("codex", 甲), 乙, "a_key")
        btask_str = self._登记原任务(("codex", 甲), 乙, "b_key", b"B")
        btask = str(uuid.uuid5(uuid.UUID(档案), 乙 + "/b_key"))
        self.assertEqual(btask_str, btask)
        variants = [
            ("旧端", lambda b, m: dict(taskId=btask, state="not_sent")),
            ("缺字段", lambda b, m: dict(taskId=btask, state="not_sent", reason="binding_busy")),
            ("多字段", lambda b, m: dict(taskId=btask, state="not_sent", reason="binding_busy", blockedBy=atask, extra=1)),
            ("错任务", lambda b, m: dict(taskId=甲, state="not_sent", reason="binding_busy", blockedBy=atask)),
            ("错状态", lambda b, m: dict(taskId=btask, state="completed", reason="binding_busy", blockedBy=atask)),
            ("错原因", lambda b, m: dict(taskId=btask, state="not_sent", reason="other", blockedBy=atask)),
            ("同号", lambda b, m: dict(taskId=btask, state="not_sent", reason="binding_busy", blockedBy=btask)),
            ("非法号", lambda b, m: dict(taskId=btask, state="not_sent", reason="binding_busy", blockedBy="not-task")),
            ("坏类型", lambda b, m: dict(taskId=btask, state="not_sent", reason="binding_busy", blockedBy=1)),
            ("断线", lambda b, m: (_ for _ in ()).throw(ConnectionError())),
        ]
        for 名称, 细节 in variants:
            calls = []
            def 网络(msg):
                calls.append(msg)
                if msg.get("body", b"") == btask.encode() + b"WB4:detail":
                    return 细节(msg["body"], msg)
                return dict(taskId=btask, state="not_sent")
            r = self._调任务("waybill_status", dict(bindingId=乙, taskKey="b_key"), 网络)
            self.assertEqual(r, dict(status="not_sent", taskKey="b_key"), 名称)
            self.assertEqual([m["op"] for m in calls], ["status", "status"], 名称)
            self.assertEqual(len(calls), 2, 名称)
            self.assertNotIn("blockedBy", json.dumps(r), 名称)
        # 明细失败不补发，主回执仍是基础 not_sent。
        self.db.execute("DELETE FROM tasks WHERE short='b_key'")
        self.db.commit()
        calls = []
        def 发送失败(msg):
            calls.append(msg)
            if msg["op"] == "dispatch":
                return dict(taskId=btask, state="not_sent")
            raise ConnectionError()
        r = self._调任务("waybill_send", dict(bindingId=乙, taskKey="b_key", instruction="B", waitSeconds=0), 发送失败)
        self.assertEqual(r, dict(status="not_sent", taskKey="b_key"))
        self.assertEqual([m["op"] for m in calls], ["dispatch", "status"])

    def test_05_2_预算不足不补查(self):
        self._登记原任务(("codex", 甲), 乙, "a_key")
        btask = self._登记原任务(("codex", 甲), 乙, "b_key", b"B")
        for tool, args, advance in [
            ("waybill_status", dict(bindingId=乙, taskKey="b_key"), 15.0),
            ("waybill_wait", dict(bindingId=乙, taskKey="b_key", waitSeconds=1), 2.0),
        ]:
            calls = []
            clock = [0.0]
            def 网络(msg):
                calls.append(msg)
                clock[0] = advance
                return dict(taskId=btask, state="not_sent")
            with patch.object(mcp.time, "monotonic", side_effect=lambda: clock[0]):
                r = self._调任务(tool, args, 网络)
            self.assertEqual(r, dict(status="not_sent", taskKey="b_key"), tool)
            self.assertEqual([m["op"] for m in calls], ["status"], tool)
            self.assertNotIn("reason", r)

    def test_05_2_零等待十四点九秒取通道或主请求耗时耗尽预算不补查(self):
        self._登记原任务(("codex", 甲), 乙, "a_key")
        for 方式, 标签 in (("取通道", "channel"), ("主请求", "main")):
            calls = []
            clock = [0.0]
            def 网络(msg):
                calls.append(msg)
                if 方式 == "主请求":
                    clock[0] = 14.9
                return dict(taskId=msg["body"][:36].decode(), state="not_sent")
            def 取通道(source, *, 允许新建):
                self.assertFalse(允许新建)
                if 方式 == "取通道":
                    clock[0] = 14.9
                return 档案, 网络
            with patch.object(mcp.time, "monotonic", side_effect=lambda: clock[0]):
                r = 收到(mcp.调用(dict(请求(), name="waybill_send",
                                      arguments=dict(bindingId=乙, taskKey="b_" + 标签,
                                                     instruction="B", waitSeconds=0)),
                                  self.store, 取通道))
            self.assertEqual(r, dict(status="not_sent", taskKey="b_" + 标签), 方式)
            self.assertEqual([m["op"] for m in calls], ["dispatch"], 方式)
            self.assertNotIn("reason", r, 方式)

    def test_05_2_服务预检耗时计入预算不补查(self):
        import waybill_worker as worker
        atask = str(uuid.uuid5(uuid.UUID(档案), 乙 + "/a_key"))
        clock = [0.0]
        calls = []
        def 网络(msg):
            calls.append(msg)
            task_id = msg["body"][:36].decode()
            if msg.get("body", b"")[36:] == b"B":
                return dict(taskId=task_id, state="not_sent")
            if msg.get("body", b"")[36:] == b"WB4:detail":
                return dict(taskId=task_id, state="not_sent", reason="binding_busy", blockedBy=atask)
            return dict(taskId=task_id, state="not_sent")
        class 假档:
            def 核对服务(self):
                clock[0] = 7.0
            def 取通道(self, 来源, *, 允许新建):
                self.asserted = (来源, 允许新建)
                return 档案, 网络
        fake = 假档()
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "endpoint.json").write_text(json.dumps(dict(
                service=dict(service=档案, serverKey="fixture"), port=12345)), encoding="utf-8")
            with closing(sqlite3.connect(root / "requests.sqlite")) as db:
                db.execute("CREATE TABLE requests (program TEXT NOT NULL, thread TEXT NOT NULL, invite TEXT NOT NULL, client TEXT NOT NULL, request TEXT NOT NULL UNIQUE, PRIMARY KEY(program,thread,invite)) STRICT")
                db.execute("CREATE TABLE tasks (program TEXT NOT NULL, thread TEXT NOT NULL, short TEXT NOT NULL, client TEXT NOT NULL, binding TEXT NOT NULL, task TEXT NOT NULL UNIQUE, digest TEXT NOT NULL, PRIMARY KEY(program,thread,short)) STRICT")
                db.execute("CREATE TABLE profiles (program TEXT NOT NULL, thread TEXT NOT NULL, client TEXT NOT NULL, public TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY(program,thread)) STRICT")
                db.commit()
            params = dict(请求(), name="waybill_send",
                          arguments=dict(bindingId=乙, taskKey="b_key", instruction="B", waitSeconds=0))
            with patch.object(worker, "配对入口", return_value=fake), \
                    patch.object(worker.time, "monotonic", side_effect=lambda: clock[0]):
                r = 收到(worker.执行(root, params))
            self.assertEqual(r, dict(status="not_sent", taskKey="b_key"))
            self.assertEqual([m["op"] for m in calls], ["dispatch"])
            self.assertEqual(clock[0], 7.0)

    def _调列表原始(self, 发送, after="", clock=None, 取时=None):
        clock = [0.0] if clock is None else clock
        def 通道(source, *, 允许新建):
            self.assertFalse(允许新建)
            if 取时 is not None:
                取时()
            return 档案, 发送
        args = dict(after=after) if after else {}
        with patch.object(mcp.time, "monotonic", side_effect=lambda: clock[0]):
            return mcp.调用(dict(请求(), name="waybill_list", arguments=args), self.store, 通道)

    def _调列表时(self, 发送, after="", clock=None, 取时=None):
        return 收到(self._调列表原始(发送, after, clock, 取时))

    def _列表行(self, binding, title="同名", active=None):
        row = dict(bindingId=binding, title=title, actions=["dispatch", "status", "reply"],
                   bindingUntil=None, timeoutMinutes=None)
        if active is not None:
            row["activeTask"] = active
        return row

    def test_06_2_同名分页映射短号且不泄露内部号并满足外层上限(self):
        bindings = sorted(str(uuid.uuid4()) for _ in range(5))
        shorts = ["t" * 31 + str(i) for i in range(5)]
        tasks = [self._登记原任务(("codex", 甲), b, s, b"T") for b, s in zip(bindings, shorts)]
        states = ["accepted", "running", "accepted", "running", "accepted"]
        title = "同" * 24
        def 发送(req):
            self.assertTrue(req["requestId"].startswith("WB4:list:"))
            self.assertTrue(mcp._绑定号(req["requestId"][len("WB4:list:"):]))
            if req["after"] == "":
                return dict(status="ok", items=[self._列表行(bindings[i], title,
                    dict(taskId=tasks[i], state=states[i])) for i in range(4)], next=bindings[3])
            self.assertEqual(req["after"], bindings[3])
            return dict(status="ok", items=[self._列表行(bindings[4], title,
                dict(taskId=tasks[4], state=states[4]))], next=None)
        calls = []
        def 记发送(req):
            calls.append(req)
            return 发送(req)
        原始 = self._调列表原始(记发送)
        p1 = 收到(原始)
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(p1["items"]), 4)
        self.assertEqual(p1["next"], bindings[3])
        for i, row in enumerate(p1["items"]):
            self.assertEqual(row["title"], title)
            self.assertEqual(row["activeTask"], dict(state=states[i], taskKey=shorts[i]))
            self.assertNotIn("taskId", json.dumps(row, ensure_ascii=False))
        blob = json.dumps(dict(build="a" * 64, protocol=2, result=原始), separators=(",", ":")).encode("ascii") + b"\r\n"
        self.assertLessEqual(len(blob), 4096)
        p2 = self._调列表时(记发送, p1["next"])
        self.assertEqual(len(calls), 2)
        self.assertEqual(p2["next"], None)
        self.assertEqual(p2["items"][0]["activeTask"], dict(state=states[4], taskKey=shorts[4]))
        for internal in tasks:
            self.assertNotIn(internal, json.dumps([p1, p2], ensure_ascii=False))
        self.assertEqual(self.db.execute("SELECT count(*) FROM tasks").fetchone()[0], 5)

    def test_06_2_映射缺失错位只留状态且可选缺失不附字段(self):
        bindings = sorted(str(uuid.uuid4()) for _ in range(4))
        other = bindings[3]
        task_ok = self._登记原任务(("codex", 甲), bindings[0], "ok_key", b"O")
        task_wrong = self._登记原任务(("codex", 甲), other, "wrong_key", b"W")
        task_missing = str(uuid.uuid5(uuid.UUID(档案), bindings[2] + "/missing"))
        rows = [
            self._列表行(bindings[0], "同名", dict(taskId=task_ok, state="accepted")),
            self._列表行(bindings[1], "同名", dict(taskId=task_wrong, state="running")),
            self._列表行(bindings[2], "同名", dict(taskId=task_missing, state="accepted")),
            self._列表行(bindings[3], "同名"),
        ]
        def 发送(req):
            return dict(status="ok", items=rows, next=None)
        r = self._调列表时(发送)
        self.assertEqual(r["status"], "ok")
        self.assertEqual(r["items"][0]["activeTask"], dict(state="accepted", taskKey="ok_key"))
        self.assertEqual(r["items"][1]["activeTask"], dict(state="running"))
        self.assertEqual(r["items"][2]["activeTask"], dict(state="accepted"))
        self.assertNotIn("activeTask", r["items"][3])
        text = json.dumps(r, ensure_ascii=False)
        for internal in (task_ok, task_wrong, task_missing):
            self.assertNotIn(internal, text)
        self.assertNotIn(other + "/wrong_key", text)

    def test_06_2_扩展畸形拒绝与旧请求严格校验(self):
        binding = str(uuid.uuid4())
        base = self._列表行(binding)
        ills = [
            dict(taskId=str(uuid.uuid4()), state="completed"),
            dict(taskId="bad", state="accepted"),
            dict(taskId=str(uuid.uuid4()), state="accepted", extra=1),
            dict(taskId=str(uuid.uuid4())),
            dict(taskId=str(uuid.uuid4()), state="unknown"),
            None,
        ]
        for active in ills:
            def 发送(req, active=active):
                return dict(status="ok", items=[dict(base, **({"activeTask": active} if active is not None else {}))], next=None)
            r = self._调列表时(发送)
            if active is None:
                self.assertEqual(r["status"], "ok")
                self.assertNotIn("activeTask", r["items"][0])
            else:
                self.assertEqual(r["status"], "unavailable", active)
        # 旧列表路径（预算不足直接普通 UUID）对 activeTask 仍严格校验。
        def 旧发送(req):
            self.assertFalse(req["requestId"].startswith("WB4:list:"))
            return dict(status="ok", items=[dict(base, activeTask=dict(taskId=str(uuid.uuid4()), state="accepted"))], next=None)
        clock = [0.0]
        def 耗() -> None:
            clock[0] = 7.0
        self.assertEqual(self._调列表时(旧发送, clock=clock, 取时=耗)["status"], "unavailable")
        def 旧正常(req):
            self.assertFalse(req["requestId"].startswith("WB4:list:"))
            return dict(status="ok", items=[base], next=None)
        clock2 = [0.0]
        def 耗二() -> None:
            clock2[0] = 7.0
        ok = self._调列表时(旧正常, clock=clock2, 取时=耗二)
        self.assertEqual(ok["status"], "ok")
        self.assertEqual(ok["items"], [base])
        # 真实本机交换保留 HTTP 状态与 begin/finish 阶段。
        class 响应:
            status = 400
        class 连接:
            def __init__(self, *a, **k): pass
            def request(self, *a, **k): pass
            def getresponse(self): return 响应()
            def close(self): pass
        with patch("http.client.HTTPConnection", 连接):
            换 = mcp._本机交换(12345, None)
            with self.assertRaises(mcp._身份交换错误) as cm:
                换(dict(action="begin"))
            self.assertEqual((cm.exception.status, cm.exception.action, cm.exception.任务), (400, "begin", False))
            with self.assertRaises(mcp._身份交换错误) as cm:
                换(dict(action="finish"), 任务=True)
            self.assertEqual((cm.exception.status, cm.exception.action, cm.exception.任务), (400, "finish", True))

    def test_06_2_begin四百一次普通回退且其他失败不重试(self):
        cursor, row_binding = sorted([str(uuid.uuid4()), str(uuid.uuid4())])
        base = self._列表行(row_binding)
        calls = []
        def 兼容发送(req):
            calls.append(req)
            if len(calls) == 1:
                raise mcp._身份交换错误(400, "begin", False)
            return dict(status="ok", items=[base], next=None)
        r = self._调列表时(兼容发送, cursor)
        self.assertEqual(r, dict(status="ok", items=[base], next=None))
        self.assertEqual(len(calls), 2)
        self.assertTrue(calls[0]["requestId"].startswith("WB4:list:"))
        self.assertTrue(mcp._绑定号(calls[1]["requestId"]))
        self.assertEqual((calls[0]["after"], calls[1]["after"]), (cursor, cursor))
        伪装 = RuntimeError("伪装")
        伪装.status_code, 伪装.phase = 400, "begin"
        for 错 in [
            TimeoutError(), ValueError("失权"), RuntimeError("other"), 伪装,
            mcp._身份交换错误(400, "finish", False),
            mcp._身份交换错误(400, "begin", True),
            mcp._身份交换错误(403, "begin", False),
        ]:
            got = []
            def 坏(req, 错=错):
                got.append(req)
                raise 错
            out = self._调列表时(坏)
            self.assertEqual(out, dict(status="unavailable"))
            self.assertEqual(len(got), 1, type(错).__name__)
        # begin 400 后预算不足也不再重试。
        clock = [0.0]
        got = []
        def 四百耗(req):
            got.append(req)
            clock[0] = 7.0
            raise mcp._身份交换错误(400, "begin", False)
        self.assertEqual(self._调列表时(四百耗, clock=clock), dict(status="unavailable"))
        self.assertEqual(len(got), 1)
        # 初始预算不足时直接走普通 UUID 基础列表，不尝试扩展。
        clock = [0.0]
        reqs = []
        def 基础(req):
            reqs.append(req)
            return dict(status="ok", items=[base], next=None)
        def 耗时():
            clock[0] = 7.0
        out = self._调列表时(基础, clock=clock, 取时=耗时)
        self.assertEqual(out, dict(status="ok", items=[base], next=None))
        self.assertEqual(len(reqs), 1)
        self.assertTrue(mcp._绑定号(reqs[0]["requestId"]))

    def test_07_1_入口和档案失败附本地阶段且不登记(self):
        import waybill_worker as worker
        params = dict(请求(), name="waybill_send",
                      arguments=dict(bindingId=乙, taskKey="p_key", instruction="B", waitSeconds=0))
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            r = 收到(worker.执行(root, params))
            self.assertEqual(r, dict(status="not_submitted", reason="profile_unavailable",
                                     stage="endpoint", fault="local"))
            self.assertEqual(list(root.iterdir()), [])
            (root / "endpoint.json").write_text("{", encoding="utf-8")
            r = 收到(worker.执行(root, params))
            self.assertEqual(r, dict(status="not_submitted", reason="profile_unavailable",
                                     stage="endpoint", fault="local"))
            self.assertEqual([p.name for p in root.iterdir()], ["endpoint.json"])
            (root / "endpoint.json").write_text(json.dumps(dict(
                service=dict(service=档案, serverKey="fixture"), port=12345)), encoding="utf-8")
            r = 收到(worker.执行(root, params))
            self.assertEqual(r, dict(status="not_submitted", reason="profile_unavailable",
                                     stage="profile", fault="local"))
            self.assertEqual([p.name for p in root.iterdir()], ["endpoint.json"])
            列表参数 = dict(name="waybill_list", arguments={}, _meta=dict(threadId=甲, sessionId=甲))
            self.assertEqual(收到(worker.执行(root, 列表参数)), dict(status="not_submitted", reason="profile_unavailable"))
        def 坏通道(source, *, 允许新建):
            raise ConnectionError("SECRET-ADDRESS")
        r = 收到(mcp.调用(dict(请求(), name="waybill_status",
                              arguments=dict(bindingId=乙, taskKey="p_key")), self.store, 坏通道))
        self.assertEqual(r, dict(status="not_submitted", reason="profile_unavailable",
                                 stage="profile", fault="local"))
        self.assertNotIn("SECRET-ADDRESS", json.dumps(r, ensure_ascii=False))
        self.assertEqual(self.db.execute("SELECT count(*) FROM tasks").fetchone()[0], 0)

    def test_07_1_预检故障固定分类且无任务登记和重试(self):
        import waybill_worker as worker
        from http.client import RemoteDisconnected, BadStatusLine, IncompleteRead
        def 跑(异常, params):
            with tempfile.TemporaryDirectory() as d:
                root = Path(d)
                (root / "endpoint.json").write_text(json.dumps(dict(
                    service=dict(service=档案, serverKey="fixture"), port=12345)), encoding="utf-8")
                with closing(sqlite3.connect(root / "requests.sqlite")) as db:
                    db.execute("CREATE TABLE requests (program TEXT NOT NULL, thread TEXT NOT NULL, invite TEXT NOT NULL, client TEXT NOT NULL, request TEXT NOT NULL UNIQUE, PRIMARY KEY(program,thread,invite)) STRICT")
                    db.execute("CREATE TABLE tasks (program TEXT NOT NULL, thread TEXT NOT NULL, short TEXT NOT NULL, client TEXT NOT NULL, binding TEXT NOT NULL, task TEXT NOT NULL UNIQUE, digest TEXT NOT NULL, PRIMARY KEY(program,thread,short)) STRICT")
                    db.execute("CREATE TABLE profiles (program TEXT NOT NULL, thread TEXT NOT NULL, client TEXT NOT NULL, public TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY(program,thread)) STRICT")
                    db.commit()
                次数 = {"核对": 0, "取通道": 0}
                class 假档:
                    def 核对服务(self):
                        次数["核对"] += 1
                        raise 异常
                    def 取通道(self, 来源, *, 允许新建):
                        次数["取通道"] += 1
                        raise AssertionError("预检失败不应取通道")
                with patch.object(worker, "配对入口", return_value=假档()):
                    result = 收到(worker.执行(root, params))
                with closing(sqlite3.connect(root / "requests.sqlite")) as db:
                    counts = (db.execute("SELECT count(*) FROM requests").fetchone()[0],
                              db.execute("SELECT count(*) FROM tasks").fetchone()[0])
                return result, 次数, counts
        params = dict(请求(), name="waybill_send",
                      arguments=dict(bindingId=乙, taskKey="p_key", instruction="B", waitSeconds=0))
        for 异常, 故障 in [
            (ConnectionError("SECRET-CONN"), "connection"),
            (TimeoutError("SECRET-TIME"), "timeout"),
            (mcp._身份交换错误(503, "hello", False), "http"),
            (mcp._响应无效("SECRET-INV"), "invalid_response"),
            (mcp._服务不匹配("SECRET-MIS"), "service_mismatch"),
            (ValueError("身份环境变化 SECRET-PROFILE"), "unavailable"),
            (OSError("SECRET-OS"), "unavailable"),
            (RuntimeError("SECRET-OTHER"), "unavailable"),
            (RemoteDisconnected("SECRET-RD"), "connection"),
            (BadStatusLine("SECRET-BS"), "invalid_response"),
            (IncompleteRead(b"", 5), "invalid_response"),
        ]:
            result, 次数, counts = 跑(异常, params)
            self.assertEqual(result, dict(status="not_submitted", reason="service_unavailable",
                                          stage="preflight", fault=故障), 故障)
            self.assertEqual(次数, {"核对": 1, "取通道": 0}, 故障)
            self.assertEqual(counts, (0, 0), 故障)
            self.assertNotIn("SECRET", json.dumps(result, ensure_ascii=False), 故障)
        list_params = dict(name="waybill_list", arguments={}, _meta=dict(threadId=甲, sessionId=甲))
        result, 次数, counts = 跑(ConnectionError("SECRET"), list_params)
        self.assertEqual(result, dict(status="not_submitted", reason="service_unavailable"))
        self.assertEqual(次数, {"核对": 1, "取通道": 0})
        self.assertEqual(counts, (0, 0))

    def test_07_1_预检证据区分响应无效与服务不符(self):
        import waybill_identity as 身份
        from cryptography.exceptions import InvalidSignature
        class 响应:
            def __init__(self, status, data): self.status, self.data = status, data
            def read(self, n): return self.data
        def 换一次(status, data, 抛出=None):
            class 连接:
                def __init__(self, *a, **k): pass
                def request(self, *a, **k):
                    if 抛出 is not None:
                        raise 抛出
                def getresponse(self): return 响应(status, data)
                def close(self): pass
            with patch("http.client.HTTPConnection", 连接):
                return mcp._本机交换(12345, None)
        with self.assertRaises(mcp._身份交换错误) as cm:
            换一次(503, b"") (dict(action="hello"))
        self.assertEqual((cm.exception.status, cm.exception.action, cm.exception.任务), (503, "hello", False))
        for data in (b"{", b"[]", b"x" * 4097, b"\xff"):
            with self.assertRaises(mcp._响应无效) as cm:
                换一次(200, data) (dict(action="hello"))
            self.assertIsInstance(cm.exception, ValueError)
        with self.assertRaises(TimeoutError):
            换一次(200, b"{}", 抛出=TimeoutError()) (dict(action="hello"))
        with self.assertRaises(ConnectionError):
            换一次(200, b"{}", 抛出=ConnectionError()) (dict(action="hello"))
        class 验证:
            def __init__(self, 错=None): self.错 = 错; self.calls = 0
            def verify(self, raw, data):
                self.calls += 1
                if self.错: raise self.错
        def 证明(reply):
            return lambda msg: reply
        valid = dict(protocol=2, service=档案, signature="00" * 64)
        身份.核对服务证明(档案, 验证(), 证明(valid))
        for reply in (None, [], dict(protocol="2", service=档案, signature="00" * 64),
                      dict(protocol=2, service=档案),
                      dict(protocol=2, service=档案, signature="zz"),
                      dict(protocol=2, service=档案, signature="00" * 63)):
            with self.assertRaises(mcp._响应无效):
                身份.核对服务证明(档案, 验证(), 证明(reply))
        for reply in (dict(valid, service=另档), dict(valid, protocol=3)):
            with self.assertRaises(mcp._服务不匹配):
                身份.核对服务证明(档案, 验证(), 证明(reply))
        with self.assertRaises(mcp._服务不匹配):
            身份.核对服务证明(档案, 验证(InvalidSignature()), 证明(valid))

    def test_07_1_旧端口入口失败且远端断开优先连接(self):
        import waybill_worker as worker
        from http.client import RemoteDisconnected, BadStatusLine, IncompleteRead
        params = dict(请求(), name="waybill_send",
                      arguments=dict(bindingId=乙, taskKey="p_key", instruction="B", waitSeconds=0))
        for port in (0, True, False, -1, 65536, "12345", 1.5):
            with tempfile.TemporaryDirectory() as d:
                root = Path(d)
                (root / "endpoint.json").write_text(json.dumps(dict(
                    service=dict(service=档案, serverKey="fixture"), port=port)), encoding="utf-8")
                result = 收到(worker.执行(root, params))
                self.assertEqual(result, dict(status="not_submitted", reason="profile_unavailable",
                                              stage="endpoint", fault="local"), port)
                self.assertEqual([p.name for p in root.iterdir()], ["endpoint.json"], port)
        def 换一次(响应错=None, 读错=None):
            class 响应:
                status = 200
                def read(self, n):
                    if 读错 is not None:
                        raise 读错
                    return b"{}"
            class 连接:
                def __init__(self, *a, **k): pass
                def request(self, *a, **k): pass
                def getresponse(self):
                    if 响应错 is not None:
                        raise 响应错
                    return 响应()
                def close(self): pass
            with patch("http.client.HTTPConnection", 连接):
                return mcp._本机交换(12345, None)
        with self.assertRaises(ConnectionError) as cm:
            换一次(响应错=RemoteDisconnected("SECRET-REMOTE"))(dict(action="hello"))
        self.assertNotIsInstance(cm.exception, mcp._响应无效)
        self.assertEqual(worker._预检故障(cm.exception), "connection")
        with self.assertRaises(ConnectionError) as cm:
            换一次(读错=RemoteDisconnected("SECRET-REMOTE"))(dict(action="hello"))
        self.assertNotIsInstance(cm.exception, mcp._响应无效)
        with self.assertRaises(mcp._响应无效):
            换一次(响应错=BadStatusLine("SECRET-BAD"))(dict(action="hello"))
        with self.assertRaises(mcp._响应无效):
            换一次(读错=IncompleteRead(b"", 5))(dict(action="hello"))

    def test_08_2_异常状态按需补查事件并严格校验脱敏(self):
        task = self._登记原任务(("codex", 甲), 乙, "evt_key")
        good = [
            ("failed", [["registered", 1000], ["attempted", 1001], ["claimed", 1002],
                        ["delivered", 1003], ["failed", 1004]]),
            ("needs_review", [["registered", 0], ["attempted", 1], ["claim_failed", 2],
                              ["settle_failed", 3]]),
            ("needs_review", [["registered", 5], ["needs_review", 6]]),
            ("expired_unclaimed", [["registered", 7], ["expired_unclaimed", 8]]),
            ("interrupted", [["registered", 9], ["interrupted", 10]]),
            ("timeout", [["registered", 11], ["timeout", 12]]),
            ("failed", [["registered", 20]]),
            ("failed", [["registered", 21], ["delivered", 22], ["claimed", 23], ["failed", 24]]),
            ("failed", [["registered", 25], ["claimed", 26], ["delivered", 27], ["failed", 28]]),
            ("needs_review", [["registered", 30], ["claim_failed", 31], ["settle_failed", 32]]),
        ]
        for state, events in good:
            calls = []
            def 网络(msg):
                calls.append(msg)
                if msg.get("body") == task.encode() + b"WB4:events":
                    return dict(taskId=task, state=state, events=events)
                return dict(taskId=task, state=state)
            r = self._调任务("waybill_status", dict(bindingId=乙, taskKey="evt_key"), 网络)
            self.assertEqual(r, dict(status=state, taskKey="evt_key", events=events), state)
            self.assertEqual(len(calls), 2, state)
            self.assertEqual([m["op"] for m in calls], ["status", "status"], state)
            self.assertEqual(calls[0]["body"], task.encode())
            body = task.encode() + b"WB4:events"
            self.assertEqual(calls[1], dict(op="status", bindingId=乙, body=body,
                                             requestId=hashlib.sha256(body).hexdigest()))
            self.assertNotIn(task, json.dumps(r, ensure_ascii=False))

        def 返值(**x):
            return lambda: dict(taskId=task, state="failed", **x)
        bad = [
            ("缺事件", "failed", 返值()),
            ("多字段", "failed", lambda: dict(taskId=task, state="failed", events=[["registered", 1]], extra=1)),
            ("错任务", "failed", lambda: dict(taskId=甲, state="failed", events=[["registered", 1]])),
            ("错状态", "needs_review", lambda: dict(taskId=task, state="failed", events=[["registered", 1]])),
            ("空事件", "failed", 返值(events=[])),
            ("超八组", "failed", 返值(events=[["registered", 1], ["attempted", 2], ["delivered", 3],
                                             ["claimed", 4], ["claim_failed", 5], ["binding_busy", 6],
                                             ["settle_failed", 7], ["failed", 8], ["completed", 9]])),
            ("重复码", "failed", 返值(events=[["registered", 1], ["registered", 2]])),
            ("未知码", "failed", 返值(events=[["SECRET", 1]])),
            ("布尔时间", "failed", 返值(events=[["registered", True]])),
            ("负时间", "failed", 返值(events=[["registered", -1]])),
            ("浮点时间", "failed", 返值(events=[["registered", 1.0]])),
            ("超安全整数", "failed", 返值(events=[["registered", 9007199254740992]])),
            ("字符串时间", "failed", 返值(events=[["registered", "1"]])),
            ("错组类型", "failed", 返值(events=[{"code": "registered", "ms": 1}])),
            ("三元组", "failed", 返值(events=[["registered", 1, 2]])),
            ("矛盾终态", "needs_review", 返值(events=[["completed", 1]])),
            ("多终态", "needs_review", 返值(events=[["failed", 1], ["timeout", 2]])),
            ("异常含忙拒", "failed", 返值(events=[["registered", 1], ["binding_busy", 2]])),
            ("领取双记", "needs_review", 返值(events=[["registered", 1], ["claimed", 2], ["claim_failed", 3], ["needs_review", 4]])),
            ("逾期含领取", "expired_unclaimed", 返值(events=[["registered", 1], ["claimed", 2], ["expired_unclaimed", 3]])),
            ("逾期含领取失败", "expired_unclaimed", 返值(events=[["registered", 1], ["claim_failed", 2], ["expired_unclaimed", 3]])),
            ("失败含领取失败", "failed", 返值(events=[["registered", 1], ["claim_failed", 2], ["failed", 3]])),
            ("超时含领取失败", "timeout", 返值(events=[["registered", 1], ["claim_failed", 2], ["timeout", 3]])),
            ("失败含收尾失败", "failed", 返值(events=[["registered", 1], ["settle_failed", 2]])),
            ("收尾失败伴终态", "needs_review", 返值(events=[["registered", 1], ["settle_failed", 2], ["needs_review", 3]])),
            ("收尾失败未在末", "needs_review", 返值(events=[["registered", 1], ["settle_failed", 2], ["attempted", 3]])),
            ("终态未在末", "failed", 返值(events=[["failed", 1], ["registered", 2]])),
            ("旧端无事件", "failed", lambda: dict(taskId=task, state="failed")),
            ("附加断线", "failed", lambda: (_ for _ in ()).throw(ConnectionError("SECRET"))),
            ("附加通道错", "failed", lambda: (_ for _ in ()).throw(mcp._任务通道错误("status", "http"))),
        ]
        for name, state, 细节 in bad:
            calls = []
            def 网络(msg):
                calls.append(msg)
                if msg.get("body") == task.encode() + b"WB4:events":
                    return 细节()
                return dict(taskId=task, state=state)
            r = self._调任务("waybill_status", dict(bindingId=乙, taskKey="evt_key"), 网络)
            self.assertEqual(r, dict(status=state, taskKey="evt_key"), name)
            self.assertEqual([m["op"] for m in calls], ["status", "status"], name)
            self.assertEqual(len(calls), 2, name)
            self.assertNotIn("events", r, name)
            self.assertNotIn("SECRET", json.dumps(r, ensure_ascii=False), name)
            self.assertNotIn(task, json.dumps(r, ensure_ascii=False), name)

    def test_08_2_预算不足和非异常状态其他工具不补查(self):
        task = self._登记原任务(("codex", 甲), 乙, "evt_key")
        for state in ("needs_review", "failed", "interrupted", "timeout", "expired_unclaimed"):
            calls, clock = [], [0.0]
            def 网络(msg):
                calls.append(msg)
                clock[0] = 7.0
                return dict(taskId=task, state=state)
            with patch.object(mcp.time, "monotonic", side_effect=lambda: clock[0]):
                r = self._调任务("waybill_status", dict(bindingId=乙, taskKey="evt_key"), 网络)
            self.assertEqual(r, dict(status=state, taskKey="evt_key"), state)
            self.assertEqual([m["op"] for m in calls], ["status"], state)
        for state in ("accepted", "running", "completed", "unknown", "conflict", "unavailable"):
            calls = []
            def 网络(msg):
                calls.append(msg)
                return dict(taskId=task, state=state)
            r = self._调任务("waybill_status", dict(bindingId=乙, taskKey="evt_key"), 网络)
            self.assertEqual(r, dict(status=state, taskKey="evt_key"), state)
            self.assertEqual(len(calls), 1, state)
            self.assertNotIn(b"WB4:events", calls[0]["body"], state)
        for tool, args, 短号, 期望, body_check in [
            ("waybill_send", dict(bindingId=乙, taskKey="send_evt", instruction="B", waitSeconds=0),
             "send_evt", "failed", lambda m: m["op"] == "dispatch"),
            ("waybill_wait", dict(bindingId=乙, taskKey="evt_key", waitSeconds=1),
             "evt_key", "needs_review", lambda m: m["op"] == "status"),
            ("waybill_reply", dict(bindingId=乙, taskKey="evt_key"),
             "evt_key", "failed", lambda m: m["op"] == "reply"),
        ]:
            calls = []
            def 网络(msg):
                calls.append(msg)
                if msg["op"] == "reply":
                    return dict(taskId=msg["body"][:36].decode(), state="failed")
                if msg["op"] == "dispatch":
                    return dict(taskId=msg["body"][:36].decode(), state="failed")
                return dict(taskId=msg["body"][:36].decode(), state="needs_review")
            r = self._调任务(tool, args, 网络)
            self.assertEqual(r, dict(status=期望, taskKey=短号), tool)
            self.assertEqual(len(calls), 1, tool)
            self.assertTrue(body_check(calls[0]), tool)
            self.assertNotIn(b"WB4:events", calls[0]["body"], tool)
        # not_sent 仍只走 05 明细，不叠加 events。
        calls = []
        def 明细网络(msg):
            calls.append(msg)
            return dict(taskId=task, state="not_sent")
        self.assertEqual(self._调任务("waybill_status", dict(bindingId=乙, taskKey="evt_key"), 明细网络),
                         dict(status="not_sent", taskKey="evt_key"))
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[1]["body"], task.encode() + b"WB4:detail")
        self.assertNotIn(b"WB4:events", calls[1]["body"])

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

    def test_程序等待分段核对默认发送和原号续等(self):
        pos = dict(bindingId=乙, taskKey="slow")
        calls = []
        clock = [0.0]

        def 发送(msg):
            calls.append(msg)
            body = msg["body"]
            if msg["op"] == "status":
                self.assertEqual(len(body), 40)
                self.assertEqual(body[:36], calls[0]["body"][:36])
                clock[0] += int.from_bytes(body[36:], "big") / 1000
            state = "completed" if clock[0] >= 920 else "running"
            return dict(state=state, taskId=body[:36].decode())

        def 工具(name, args):
            with patch.object(mcp.time, "monotonic", side_effect=lambda: clock[0]):
                return 收到(mcp.调用(dict(请求(), name=name, arguments=args), self.store, lambda *a, **kw: (档案, 发送)))

        self.assertEqual(工具("waybill_wait", pos)["status"], "unknown")
        self.assertFalse(calls)
        r = 工具("waybill_send", dict(pos, instruction="原文"))
        self.assertEqual(r, dict(status="wait_elapsed", progress="running", canResume=True, taskKey="slow"))
        self.assertEqual(clock[0], 900)
        self.assertEqual(工具("waybill_wait", dict(pos, waitSeconds=28800)), dict(status="completed", taskKey="slow"))
        self.assertEqual([m["op"] for m in calls], ["dispatch"] + ["status"] * 46)

    def test_按需读取只接受本人原号与字节范围(self):
        pos = dict(bindingId=乙, taskKey="reply1")
        for extra in (dict(offset=-1), dict(offset=True), dict(limit=3), dict(limit=65537),
                      dict(offset=65536), dict(limit=4.5), dict(waitSeconds=1), dict(instruction="另投")):
            args = dict(pos, **extra)
            r = mcp.调用(dict(请求(), name="waybill_reply", arguments=args), self.store, None)
            self.assertEqual(收到(r)["reason"], "invalid_parameters")
        requests = []
        def 读取(**opts):
            return 收到(mcp.调用(dict(请求(), name="waybill_reply", arguments=dict(pos, **opts)), self.store,
                                lambda *a, **kw: (档案, requests.append)))
        self.assertEqual(读取()["status"], "unknown")
        self.assertFalse(requests)
        _, task = self.store.原任务(("codex", 甲), 档案, 乙, "reply1", b"test")
        self.assertEqual(读取(bindingId=甲)["status"], "conflict")
        self.assertFalse(requests)
        self.assertEqual(读取()["status"], "unknown")
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0]["op"], "reply")
        self.assertEqual(requests[0]["body"], task.encode() + bytes(4) + (2048).to_bytes(4, "big"))

    def test_分页失权错单和断线整次丢弃不返回半份(self):
        args = dict(bindingId=乙, taskKey="task", limit=65536)
        _, task = self.store.原任务(("codex", 甲), 档案, 乙, "task", b"test")
        for fault in ("撤权", "断线", "丢失", "换单", "修订", "错页", "截断", "尾部", "无效编码", "正常"):
            calls = []
            def 网络(msg):
                calls.append(msg)
                start = (len(calls) - 1) * 8192
                data = dict(taskId=task, state="completed", policyRevision=2, offset=start,
                            nextOffset=start + 8192, more=len(calls) < 8, truncated=False,
                            body=base64.urlsafe_b64encode(b"x"*8192).rstrip(b"=").decode())
                if start == 8192:
                    if fault == "撤权": return dict(taskId=task, state="unavailable")
                    if fault == "丢失": return dict(taskId=task, state="reply_missing")
                    if fault == "断线": raise OSError()
                    if fault == "换单": data["taskId"] = 甲
                    if fault == "修订": data["policyRevision"] += 1
                    if fault == "错页": data["nextOffset"] -= 1
                    if fault == "截断": data["truncated"] = True
                    if fault == "尾部": data["other"] = "不应带出"
                    if fault == "无效编码": data["body"] = "_w"
                return data
            r = 收到(mcp.调用(dict(请求(), name="waybill_reply", arguments=args), self.store,
                              lambda *a, **kw: (档案, 网络)))
            self.assertEqual(len(calls), 8 if fault == "正常" else 2, fault)
            for i, q in enumerate(calls):
                body = task.encode() + (i*8192).to_bytes(4, "big") + (8192).to_bytes(4, "big")
                self.assertEqual(q, dict(op="reply", bindingId=乙, body=body, requestId=hashlib.sha256(body).hexdigest()))
            if fault == "正常":
                self.assertEqual(r, dict(status="completed", taskKey="task", offset=0, nextOffset=65536,
                                         more=False, truncated=False, text="x"*65536))
            else:
                self.assertEqual(r["status"], {"撤权": "unavailable", "丢失": "reply_missing"}.get(fault, "unknown"), fault)
                self.assertNotIn("text", r)
        self.assertNotIn(b"x"*100, self.path.read_bytes())

    def test_等待参数不接受模型改来源改指令或越界(self):
        pos = dict(bindingId=乙, taskKey="demo")
        reads = []
        for op, args in [("waybill_wait", dict(pos, waitSeconds=x)) for x in (None, True, -1, 0, 1.5, 28801, "1")] + [
                ("waybill_status", dict(pos, waitSeconds=1)), ("waybill_wait", dict(pos, instruction="a")),
                ("waybill_wait", dict(pos, client=另档)), ("waybill_send", dict(pos, waitSeconds=False, instruction="a"))]:
            r = 收到(mcp.调用(dict(请求(), name=op, arguments=args), self.store, lambda *a, **kw: reads.append(a)))
            self.assertEqual(r["reason"], "invalid_parameters")
        self.assertFalse(reads)

    def test_状态通道异常或不阻塞时不循环不补派(self):
        for index, error in enumerate(("short", "lost", "wrong", "body")):
            calls = []
            def 网络(msg):
                calls.append(msg["op"])
                r = dict(taskId=msg["body"][:36].decode(), state="accepted")
                if len(calls) == 1:
                    return r
                if error == "lost":
                    raise ConnectionError()
                if error == "wrong":
                    r["taskId"] = 甲
                if error == "body":
                    r["reply"] = "不能随终态返回"
                return r
            args = dict(bindingId=乙, taskKey="demo-" + str(index), instruction="test")
            r = 收到(mcp.调用(dict(请求(), name="waybill_send", arguments=args), self.store,
                          lambda *a, **kw: (档案, 网络)))
            self.assertEqual(r, dict(status="unknown", next="check_original", taskKey=args["taskKey"]))
            self.assertEqual(calls, ["dispatch", "status"])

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

    def test_入口长等待有上限且短调用可以先返回(self):
        继续 = threading.Event()
        已接 = []

        def 阻塞(params, control):
            已接.append(params["arguments"]["taskKey"])
            继续.wait(3)
            return mcp._答复("completed")

        def 短查(params):
            继续.set()
            return mcp._答复("ok")

        def 请求行(i, name):
            return dict(id=i, method="tools/call", params=dict(name=name, arguments=dict(bindingId=乙, taskKey=str(i))))

        items = [dict(id=1, method="initialize", params=dict(protocolVersion="2025-06-18")),
                 dict(method="notifications/initialized"), *(请求行(i, "waybill_wait") for i in range(2, 6)),
                 请求行(6, "waybill_send"), 请求行(7, "waybill_status")]
        items[-2]["params"]["arguments"]["instruction"] = "满载时不得提交"
        输入 = io.BytesIO(b"".join(json.dumps(dict(jsonrpc="2.0", **q)).encode() + b"\n" for q in items))
        输出 = io.BytesIO()
        mcp.标准输入服务(短查, 输入, 输出, 长调用=阻塞)
        replies = [json.loads(x) for x in 输出.getvalue().splitlines()]
        self.assertEqual(sorted(已接), ["2", "3", "4", "5"])
        self.assertEqual(replies[1]["id"], 6)
        self.assertEqual(收到(replies[1]["result"]), dict(status="not_submitted", reason="wait_capacity"))
        self.assertEqual([收到(r["result"]) for r in replies if r["id"] == 7], [dict(status="ok")])

    def test_标准输入提供受限工具拒绝未初始化和重复键(self):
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
        self.assertEqual([x["name"] for x in tools],
                         ["waybill_apply", "waybill_list", "waybill_send", "waybill_status", "waybill_wait", "waybill_reply", "waybill_check"])
        self.assertTrue(tools[1]["annotations"]["readOnlyHint"])
        self.assertEqual(收到(responses[-1]["result"])["reason"], "not_paired")


@unittest.skipUnless(sys.platform == "win32", "需要 Windows 用户级 DPAPI")
class 任务通道07_2(unittest.TestCase):
    def setUp(self):
        import waybill_identity as 身份
        self.身份 = 身份
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "identity.sqlite"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.私钥 = 身份.Ed25519PrivateKey.generate()
        self.错钥 = 身份.Ed25519PrivateKey.generate()
        self.服务 = dict(service=str(uuid.uuid4()), serverKey=身份._公钥(self.私钥))
        身份.准备程序(self.db, self.服务, "codex")
        self.来源 = ("codex", str(uuid.uuid4()))
        self.故障 = {}
        self.往返 = []
        self.档案 = 身份.本机档案(self.db, self.服务, "codex", self._交换)
        self.client, _ = self.档案.取通道(self.来源)
        self.取通道 = self.档案.取通道
        self.请求库 = mcp.原申请(self.db)

    def _交换(self, msg, *, 任务=False, 等待毫秒=0, 读取=False):
        self.往返.append(msg)
        if msg.get("action") == "begin":
            header = msg["header"]
            self.当前头 = header
            nonce = uuid.uuid4().hex + uuid.uuid4().hex
            deadline = int(time.time() * 1000) + 30000
            if "begin" in self.故障:
                raise self.故障["begin"]
            key = self.故障.get("begin_key", self.私钥)
            signature = key.sign(self.身份._编码("challenge", *header, nonce, deadline)).hex()
            result = dict(nonce=nonce, deadline=deadline, signature=signature)
            if "begin_drop" in self.故障:
                result.pop(self.故障["begin_drop"], None)
            return result
        header = self.当前头
        nonce = msg["nonce"]
        if "finish" in self.故障:
            raise self.故障["finish"]
        body = base64.urlsafe_b64decode(msg["body"] + "===") if "body" in msg else b""
        task_id = body[:36].decode("ascii")
        if header[5] == "reply":
            offset = int.from_bytes(body[36:40], "big")
            size = int.from_bytes(body[40:44], "big")
            if self.故障.get("reply_fail_offset") == offset and "reply_fail" in self.故障:
                raise self.故障["reply_fail"]
            data = b"x" * size
            payload_obj = dict(taskId=task_id, state="completed", offset=offset, nextOffset=offset + len(data),
                               more=True, truncated=False,
                               body=base64.urlsafe_b64encode(data).rstrip(b"=").decode(), policyRevision=2)
        elif (header[5] == "status" and body.endswith(b"WB4:detail")
              and "detail_payload" in self.故障):
            payload_obj = self.故障["detail_payload"](task_id)
        else:
            payload_obj = dict(taskId=task_id, state=self.故障.get("state", "not_sent"))
        if "payload_text" in self.故障:
            text = self.故障["payload_text"]
            payload = text(task_id) if callable(text) else text
        else:
            payload = json.dumps(payload_obj, separators=(",", ":"), ensure_ascii=False)
        key = self.故障.get("finish_key", self.私钥)
        signature = key.sign(self.身份._编码("receipt", *header, nonce, payload)).hex()
        result = dict(payload=payload, signature=signature)
        if "finish_drop" in self.故障:
            result.pop(self.故障["finish_drop"], None)
        return result

    def _调(self, name, short, **extra):
        args = dict(bindingId=乙, taskKey=short)
        args.update(extra)
        return 收到(mcp.调用(dict(请求(self.来源[1]), name=name, arguments=args), self.请求库, self.取通道))

    def _登记(self, short):
        op, task = self.请求库.原任务(self.来源, self.client, 乙, short, b"text")
        self.assertEqual(op, "dispatch")
        return task

    def test_07_2_首次派单挑战失败未提交且原号只查不重发(self):
        self.故障["begin"] = ConnectionError("SECRET-CONNECTION")
        r = self._调("waybill_send", "a", instruction="正文", waitSeconds=0)
        self.assertEqual(r, dict(status="not_submitted", taskKey="a", stage="begin",
                                 fault="connection", next="check_original"))
        self.assertNotIn("SECRET", json.dumps(r, ensure_ascii=False))
        self.assertEqual([m.get("action") for m in self.往返], ["begin"])
        self.assertEqual(self.db.execute("SELECT count(*) FROM tasks").fetchone()[0], 1)
        self.故障.clear()
        self.故障["state"] = "completed"
        self.往返.clear()
        self.assertEqual(self._调("waybill_status", "a"), dict(status="completed", taskKey="a"))
        self.assertEqual({m["header"][5] for m in self.往返 if m.get("action") == "begin"}, {"status"})
        self.assertEqual(self.db.execute("SELECT count(*) FROM tasks").fetchone()[0], 1)

    def test_07_2_挑战故障白名单与未提交判断(self):
        for short, setup, fault in [
            ("t", dict(故障={"begin": TimeoutError("SECRET")}), "timeout"),
            ("h", dict(故障={"begin": mcp._身份交换错误(503, "begin", True)}), "http"),
            ("m", dict(故障={"begin_drop": "nonce"}), "invalid_response"),
            ("s", dict(故障={"begin_key": self.错钥}), "service_mismatch"),
        ]:
            self.故障 = setup["故障"]
            self.往返.clear()
            r = self._调("waybill_send", short, instruction="正文", waitSeconds=0)
            self.assertEqual(r, dict(status="not_submitted", taskKey=short, stage="begin",
                                     fault=fault, next="check_original"), short)
            self.assertNotIn("SECRET", json.dumps(r, ensure_ascii=False))

    def test_07_2_首次派单提交失败未知且不重投(self):
        for short, 配置, fault in [
            ("c", {"finish": ConnectionError("SECRET-C")}, "connection"),
            ("t", {"finish": TimeoutError("SECRET-T")}, "timeout"),
            ("h", {"finish": mcp._身份交换错误(503, "finish", True)}, "http"),
            ("m", {"finish_drop": "signature"}, "invalid_response"),
            ("s", {"finish_key": self.错钥}, "service_mismatch"),
        ]:
            self.故障 = dict(配置)
            self.往返.clear()
            r = self._调("waybill_send", short, instruction="正文", waitSeconds=0)
            self.assertEqual(r, dict(status="unknown", taskKey=short, stage="submit",
                                     fault=fault, next="check_original"), short)
            self.assertNotIn("SECRET", json.dumps(r, ensure_ascii=False))
            self.assertEqual([m.get("action") for m in self.往返], ["begin", "finish"], short)
            self.assertEqual(self.db.execute("SELECT count(*) FROM tasks WHERE short=?", (short,)).fetchone()[0], 1)
        self.故障 = {}
        self.往返.clear()
        self.assertEqual(self._调("waybill_status", "c"), dict(status="not_sent", taskKey="c"))
        self.assertEqual({m["header"][5] for m in self.往返 if m.get("action") == "begin"}, {"status"})

    def test_07_2_旧单状态等待读取失败均未知并保留原号(self):
        for short, tool, fault, extra in [
            ("s", "waybill_status", "timeout", {}),
            ("w", "waybill_wait", "connection", {"waitSeconds": 1}),
            ("r", "waybill_reply", "http", {}),
        ]:
            self._登记(short)
            self.故障 = {"begin": {"timeout": TimeoutError, "connection": ConnectionError,
                                   "http": lambda: mcp._身份交换错误(503, "begin", True)}[fault]()}
            self.往返.clear()
            r = self._调(tool, short, **extra)
            self.assertEqual(r, dict(status="unknown", taskKey=short, stage={"waybill_status": "status",
                                 "waybill_wait": "wait", "waybill_reply": "reply"}[tool],
                                     fault=fault, next="check_original"), tool)
            self.assertNotIn("SECRET", json.dumps(r, ensure_ascii=False))
            self.assertEqual([m.get("action") for m in self.往返], ["begin"], tool)
        self.故障 = {}
        self.assertEqual(self.db.execute("SELECT count(*) FROM tasks").fetchone()[0], 3)

    def test_07_2_读取后续页失败不返半截(self):
        self._登记("p")
        self.故障 = {"reply_fail_offset": 8192, "reply_fail": ConnectionError("SECRET")}
        r = self._调("waybill_reply", "p", limit=65536)
        self.assertEqual(r, dict(status="unknown", taskKey="p", stage="reply",
                                 fault="connection", next="check_original"))
        self.assertNotIn("text", r)
        self.assertNotIn("SECRET", json.dumps(r, ensure_ascii=False))
        self.assertEqual([m.get("action") for m in self.往返], ["begin", "finish", "begin", "finish"])

    def test_07_2_普通未分类异常保留旧行为(self):
        self.故障 = {"begin": RuntimeError("SECRET-UNCLASSIFIED")}
        r = self._调("waybill_send", "u", instruction="正文", waitSeconds=0)
        self.assertEqual(r, dict(status="unknown", taskKey="u", next="check_original"))
        self.assertNotIn("stage", r)
        self.assertNotIn("fault", r)
        self.assertNotIn("SECRET", json.dumps(r, ensure_ascii=False))
        self.assertEqual([m.get("action") for m in self.往返], ["begin"])

    def test_07_2_重复键错任务号和普通状态额外字段按阶段拒绝且不补投(self):
        cases = [
            ("d1", "waybill_send", {"instruction": "正文", "waitSeconds": 0}, "submit",
             {"payload_text": lambda tid: '{"taskId":"' + tid + '","state":"accepted","state":"completed"}'}),
            ("s1", "waybill_status", {}, "status",
             {"payload_text": lambda tid: '{"taskId":"' + tid + '","state":"running","state":"completed"}'}),
            ("w1", "waybill_wait", {"waitSeconds": 1}, "wait",
             {"payload_text": lambda tid: '{"taskId":"' + tid + '","state":"accepted","state":"running"}'}),
            ("d2", "waybill_send", {"instruction": "正文", "waitSeconds": 0}, "submit",
             {"payload_text": lambda tid: json.dumps({"taskId": 甲, "state": "accepted"})}),
            ("s2", "waybill_status", {}, "status",
             {"payload_text": lambda tid: json.dumps({"taskId": 甲, "state": "completed"})}),
            ("w2", "waybill_wait", {"waitSeconds": 1}, "wait",
             {"payload_text": lambda tid: json.dumps({"taskId": 甲, "state": "running"})}),
            ("d3", "waybill_send", {"instruction": "正文", "waitSeconds": 0}, "submit",
             {"payload_text": lambda tid: json.dumps({"taskId": tid, "state": "accepted", "other": 1})}),
            ("s3", "waybill_status", {}, "status",
             {"payload_text": lambda tid: json.dumps({"taskId": tid, "state": "not_sent", "reason": "binding_busy"})}),
            ("w3", "waybill_wait", {"waitSeconds": 1}, "wait",
             {"payload_text": lambda tid: json.dumps({"taskId": tid, "state": "running", "other": 1})}),
        ]
        for short, tool, extra, stage, 配置 in cases:
            if tool != "waybill_send":
                self._登记(short)
            self.故障 = dict(配置)
            self.往返.clear()
            r = self._调(tool, short, **extra)
            self.assertEqual(r, dict(status="unknown", taskKey=short, stage=stage,
                                     fault="invalid_response", next="check_original"), short)
            self.assertNotIn("SECRET", json.dumps(r, ensure_ascii=False))
            self.assertEqual([m.get("action") for m in self.往返], ["begin", "finish"], short)
            self.assertEqual(self.db.execute("SELECT count(*) FROM tasks WHERE short=?", (short,)).fetchone()[0], 1)

    def test_07_2_明细与答复独立校验仍保留(self):
        self._登记("det")
        blocked = str(uuid.uuid4())
        self.故障 = {"detail_payload": lambda tid: dict(taskId=tid, state="not_sent",
                    reason="binding_busy", blockedBy=blocked)}
        r = self._调("waybill_status", "det")
        self.assertEqual(r, dict(status="not_sent", taskKey="det", reason="binding_busy"))
        self.assertNotIn(blocked, json.dumps(r, ensure_ascii=False))
        self.assertEqual(self.db.execute("SELECT count(*) FROM tasks").fetchone()[0], 1)

    def test_07_2_答复重复键也拒绝且不返半截(self):
        self._登记("rep")
        self.故障 = {"payload_text": lambda tid: '{"taskId":"' + tid + '","state":"completed","state":"completed"}'}
        r = self._调("waybill_reply", "rep")
        self.assertEqual(r, dict(status="unknown", taskKey="rep", stage="reply",
                                 fault="invalid_response", next="check_original"))
        self.assertNotIn("text", r)
        self.assertEqual(self.db.execute("SELECT count(*) FROM tasks").fetchone()[0], 1)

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

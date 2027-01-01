"""客户端安装及真实 Windows 密钥存储专项。所有档案都在临时目录中。"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import io
import json
import sqlite3
import sys
import tempfile
import threading
import unittest
import uuid
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "client"))
if sys.platform == "win32":
    import waybill_identity as 身份
    from cryptography.exceptions import InvalidSignature
    from waybill_mcp import 原申请


@unittest.skipUnless(sys.platform == "win32", "需要 Windows 用户级 DPAPI")
class 安装与建档(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "identity.sqlite"
        self.服务 = dict(service=str(uuid.uuid4()), serverKey=身份._公钥(身份.Ed25519PrivateKey.generate()))
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.甲, self.乙 = [("codex", str(uuid.uuid4())) for _ in range(2)]
        self.配对 = 身份.准备程序(self.db, self.服务, "codex")

    def 打开(self, db=None, 交换=None):
        return 身份.本机档案(db or self.db, self.服务, "codex", 交换)

    def test_配对无对话且同一程序反复准备不换钥(self):
        self.assertEqual(self.配对, 身份.准备程序(self.db, self.服务, "codex"))
        self.assertEqual(self.db.execute("SELECT count(*) FROM profiles").fetchone()[0], 0)
        self.assertEqual(set(self.配对), {"program", "service", "installation", "programKey"})
        for other in (dict(self.服务, service=str(uuid.uuid4())),
                      dict(self.服务, serverKey=身份._公钥(身份.Ed25519PrivateKey.generate()))):
            with self.assertRaises(ValueError):
                身份.准备程序(self.db, other, "codex")
        with self.assertRaises(ValueError):
            身份.准备程序(self.db, self.服务, "other")

    def test_列出本人不建档也不补建丢失档案(self):
        store = self.打开()
        self.assertIsNone(store.取通道(self.甲, 允许新建=False))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM profiles").fetchone()[0], 0)
        client = store.取通道(self.甲)[0]
        self.assertEqual(store.取通道(self.甲, 允许新建=False)[0], client)
        原申请(self.db).取得(self.甲, "WB-" + "0"*32, client)
        self.db.execute("DELETE FROM profiles")
        self.db.commit()
        with self.assertRaises(ValueError):
            store.取通道(self.甲, 允许新建=False)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM profiles").fetchone()[0], 0)

    def test_同一来源并发首次调用仅一个档案(self):
        start = threading.Barrier(6)

        def 认回(_):
            db = sqlite3.connect(self.path)
            try:
                store = self.打开(db)
                start.wait(8)
                return store.取通道(self.甲)[0]
            finally:
                db.close()

        with ThreadPoolExecutor(6) as pool:
            ids = set(pool.map(认回, range(6)))
        self.assertEqual(ids, {self.打开().取通道(self.甲)[0]})
        self.assertNotIn(self.打开().取通道(self.乙)[0], ids)
        self.assertEqual(self.db.execute("SELECT count(DISTINCT public) FROM profiles").fetchone()[0], 2)

    def test_程序变化或来源不明停止(self):
        store = self.打开()
        with self.assertRaises(ValueError):
            store.取通道(("other", self.甲[1]))
        self.db.execute("UPDATE installation SET program='other'")
        self.db.commit()
        with self.assertRaises(ValueError):
            self.打开()
        with self.assertRaises(ValueError):
            store.取通道(self.甲)
        self.assertEqual(self.db.execute("SELECT count(*) FROM profiles").fetchone()[0], 0)

    def test_不同程序或不同服务不能共享档案(self):
        first = self.打开().取通道(self.甲)[0]
        for program, service in (("other", self.服务), ("codex", dict(self.服务, service=str(uuid.uuid4())))):
            db = sqlite3.connect(":memory:")
            self.addCleanup(db.close)
            身份.准备程序(db, service, program)
            second = 身份.本机档案(db, service, program, None)
            self.assertNotEqual(first, second.取通道((program, self.甲[1]))[0])

    def test_登录信息缺失变化不影响认档和原申请(self):
        import waybill_mcp as mcp
        invite = "WB-" + "1"*32
        def 执行(meta):
            msgs = [dict(method="initialize", id=1, params=dict(protocolVersion="2025-06-18")),
                    dict(method="notifications/initialized"), dict(method="tools/list", id=2)]
            if meta is not None:
                msgs.append(dict(method="tools/call", id=3, params=dict(
                    name="waybill_apply", arguments=dict(inviteId=invite), _meta=meta)))
            data = b"".join(json.dumps(dict(jsonrpc="2.0", **m)).encode() + b"\n" for m in msgs)
            out = io.BytesIO()
            mcp.运行已配对(self.db, self.服务, 1, 输入=io.BytesIO(data), 输出=out)
            return json.loads(out.getvalue().splitlines()[-1])["result"]
        with patch("http.client.HTTPConnection", side_effect=TimeoutError) as http:
            self.assertTrue(执行(None)["tools"])
            self.assertEqual(self.db.execute("SELECT count(*) FROM profiles").fetchone()[0], 0)
            results = []
            for extra in ({}, dict(userId="user-a"), dict(userId="user-b", workspaceRouting={"chatgptAccountId":"different"})):
                reply = 执行(dict(threadId=self.甲[1], **extra))
                self.assertEqual(json.loads(reply["content"][0]["text"])["status"], "unknown")
                results.append(self.db.execute("SELECT client,request FROM requests").fetchall())
            self.assertEqual(http.call_count, 3)
            self.assertEqual(len(results[0]), 1)
            self.assertEqual(results, [results[0]]*3)
        self.assertEqual(self.db.execute("SELECT count(*) FROM profiles").fetchone()[0], 1)
        self.assertNotIn("user-b", "\n".join(self.db.iterdump()))

    def test_配对更换后旧通道不能发出请求(self):
        sent = []
        _, send = self.打开(交换=sent.append).取通道(self.甲)
        self.db.execute("UPDATE installation SET installation=?", (str(uuid.uuid4()),))
        self.db.commit()
        with self.assertRaises(ValueError):
            send(dict(op="apply", inviteId="WB-" + "0"*32, requestId=str(uuid.uuid4())))
        self.assertFalse(sent)

    def test_旧开发库不合并或改写(self):
        self.db.execute("ALTER TABLE installation ADD COLUMN scope TEXT")
        self.db.commit()
        before = self.path.read_bytes()
        with self.assertRaises(ValueError):
            身份.准备程序(self.db, self.服务, "codex")
        with self.assertRaises(ValueError):
            self.打开()
        self.assertEqual(before, self.path.read_bytes())

    def test_档案损坏串档和原请求遗留均不重建(self):
        store = self.打开()
        c, 发送 = store.取通道(self.甲)
        store.取通道(self.乙)
        原申请(self.db).取得(self.甲, "WB-" + "a"*32, c)
        self.db.execute("UPDATE profiles SET sealed=(SELECT sealed FROM profiles WHERE thread=?) WHERE thread=?",
                        (self.乙[1], self.甲[1]))
        self.db.commit()
        with self.assertRaises(ValueError):
            发送({})
        with self.assertRaises(ValueError):
            store.取通道(self.甲)
        self.db.execute("DELETE FROM profiles WHERE thread=?", (self.甲[1],))
        self.db.commit()
        with self.assertRaises(ValueError):
            store.取通道(self.甲)
        self.assertEqual(self.db.execute("SELECT count(*) FROM profiles").fetchone()[0], 1)

    def test_密钥受保护且服务证明缺失不提交(self):
        messages = []
        def 交换(x):
            messages.append(x)
            return dict(nonce="1"*64, deadline=1, signature="00"*64)
        c, 发送 = self.打开(交换=交换).取通道(self.甲)
        with self.assertRaises(InvalidSignature):
            发送(dict(op="apply", inviteId="WB-" + "f"*32, requestId=str(uuid.uuid4())))
        self.assertEqual([x["action"] for x in messages], ["begin"])
        self.assertNotIn(self.甲[1], str(messages))
        self.assertIn(c, messages[0]["header"])
        for table in ("profiles", "installation"):
            sealed = self.db.execute("SELECT sealed FROM " + table).fetchone()[0]
            raw = 身份._保护绑定数据(sealed, 解开=True)
            self.assertTrue(raw[-32:] not in self.path.read_bytes())
            self.assertTrue(raw[-32:].hex() not in str(messages))

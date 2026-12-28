"""Codex 账号分区及 MCP 入口。仅使用构造的公开账号响应。"""
import io
import json
from pathlib import Path
import sqlite3
import sys
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "client"))
from codex_account import Codex账号, 账号不可用


def 账号(user="fixture-user", workspace="fixture-tenant", **extra):
    return dict(account=dict(type="chatgpt", **extra), userId=user,
                workspaceRouting=dict(chatgptAccountId=workspace))


class 识别(unittest.TestCase):
    def setUp(self):
        self.response = 账号()
        self.calls = []
        self.source = Codex账号(self.读取, "service-id")

    def 读取(self, method, params):
        self.calls.append((method, params))
        return self.response

    def test_只读当前宿主且不跟随套餐和显示名(self):
        a = self.source()
        self.assertRegex(a, "^[0-9a-f]{64}$")
        self.response = 账号(planType="other", workspaceName="another", email="unrelated")
        self.assertEqual(self.source(), a)
        self.assertEqual(self.calls, [("account/read", {"refreshToken": False})]*2)
        self.assertNotEqual(Codex账号(self.读取, "other-service")(), a)

    def test_换账号或工作空间后不自动恢复(self):
        for changed in (账号(user="new-user"), 账号(workspace="new-tenant")):
            source = Codex账号(self.读取, "service-id")
            self.response = 账号()
            a = source()
            self.response = changed
            with self.assertRaises(账号不可用):
                source()
            self.assertNotEqual(Codex账号(self.读取, "service-id")(), a)
            self.response = 账号()
            with self.assertRaises(账号不可用):
                source()

    def test_缺少稳定字段不使用邮箱环境或缓存(self):
        for bad in (None, {}, dict(account=None), dict(账号(), account=dict(type="apiKey")),
                    账号(user=None, email="person@example.com"), 账号(user=" "), 账号(workspace=None),
                    dict(账号(), workspaceRouting=None), 账号(user="fixture-user\n")):
            self.response = bad
            with self.assertRaises(账号不可用):
                Codex账号(self.读取, "service-id")()

    def test_连接中断和查询失败不泄露原始响应(self):
        def fail(*_):
            raise TimeoutError("private-host-info")
        with self.assertRaises(账号不可用) as e:
            Codex账号(fail, "service-id")()
        self.assertNotIn("private-host-info", str(e.exception))
        def close(*_):
            source.断开()
            return 账号()
        source = Codex账号(close, "service-id")
        with self.assertRaises(账号不可用):
            source()

    @unittest.skipUnless(sys.platform == "win32", "需要 Windows 用户级 DPAPI")
    def test_已取得通道后切换账号也不能发送(self):
        import waybill_identity as ids
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        service = dict(service=str(uuid.uuid4()), serverKey=ids._公钥(ids.Ed25519PrivateKey.generate()))
        source = Codex账号(self.读取, service["service"])
        ids.准备程序(db, service, "codex", source)
        sent = []
        profiles = ids.本机档案(db, service, "codex", source, sent.append)
        origin = ("codex", str(uuid.uuid4()))
        _, send = profiles.取通道(origin)
        self.response = 账号(workspace="second-tenant")
        with self.assertRaises(账号不可用):
            send(dict(op="apply", inviteId="WB-" + "0"*32, requestId=str(uuid.uuid4())))
        self.assertFalse(sent)
        self.response = 账号()
        with self.assertRaises(账号不可用):
            profiles.取通道(origin)

    @unittest.skipUnless(sys.platform == "win32", "需要 Windows 用户级 DPAPI")
    def test_工具发现不查账号且未登录不能建档(self):
        import waybill_identity as ids
        import waybill_mcp as mcp
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        service = dict(service=str(uuid.uuid4()), serverKey=ids._公钥(ids.Ed25519PrivateKey.generate()))
        ids.准备程序(db, service, "codex", Codex账号(self.读取, service["service"]))
        self.calls.clear()
        self.response = dict(account=None)
        messages = [dict(method="initialize", id=1, params=dict(protocolVersion="2025-06-18")),
                    dict(method="notifications/initialized"), dict(method="tools/list", id=2)]
        def 运行():
            out = io.BytesIO()
            data = b"".join(json.dumps(dict(jsonrpc="2.0", **m)).encode() + b"\n" for m in messages)
            mcp.运行已配对(db, service, self.读取, 1, io.BytesIO(data), out)
            return json.loads(out.getvalue().splitlines()[-1])["result"]
        self.assertTrue(运行()["tools"])
        self.assertFalse(self.calls)
        messages.append(dict(method="tools/call", id=3, params=dict(
            name="waybill_apply", arguments=dict(inviteId="WB-" + "0"*32),
            _meta=dict(threadId=str(uuid.uuid4()), **账号()))))
        self.assertEqual(json.loads(运行()["content"][0]["text"]),
                         dict(status="not_submitted", reason="account_unavailable"))
        self.assertEqual(len(self.calls), 1)
        for table in ("profiles", "requests"):
            self.assertEqual(db.execute("SELECT COUNT(*) FROM " + table).fetchone()[0], 0)

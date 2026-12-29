"""0.8 固定入口与安装契约。只写临时目录，不登录、不使用日用配置。"""
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import uuid
from unittest.mock import patch

src = Path(__file__).resolve().parents[1] / "client"
sys.path.insert(0, str(src))
import waybill_entry as entry
import waybill_install as install
from waybill_mcp import 原申请
import waybill_identity as ids
from cryptography.exceptions import InvalidSignature


class 入口(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.path = self.root / "active.json"
        data = install.组包(src)
        self.digest = hashlib.sha256(data).hexdigest()
        self.package = install._放包(self.root, data, self.digest)
        self.cfg = dict(format=1, current=self.digest, previous=None, protocol=2)
        self.path.write_text(json.dumps(self.cfg), encoding="ascii")
        (self.root / "waybill.py").write_bytes((src / "waybill_entry.py").read_bytes())

    def test_固定配置不选版本不覆盖其他服务(self):
        before = '# 原配置\n[mcp_servers.other]\ncommand="preserved"\n'
        cfg = install.Codex配置(self.root, before)
        self.assertTrue(cfg.startswith(before))
        self.assertNotIn(self.digest, cfg)
        self.assertNotIn("DSH_WAYBILL", cfg)
        self.assertIn("tool_timeout_sec = 28830", cfg)
        self.assertEqual(install.Codex配置(self.root, cfg), cfg)
        with self.assertRaises(ValueError):
            install.Codex配置(self.root, '[mcp_servers.waybill]\ncommand="somewhere"')

    def test_歧义清单过旧协议和损坏包都不启动(self):
        with patch.object(entry, "单次") as invoke:
            for value in (dict(self.cfg, format=True), dict(self.cfg, protocol=1),
                          dict(self.cfg, previous=self.digest), dict(self.cfg, current="../x"),
                          dict(self.cfg, port=2), dict(self.cfg, path="test")):
                self.path.write_text(json.dumps(value), encoding="ascii")
                self.assertTrue(entry.调用当前版(self.root, {})["isError"])
            self.path.write_text('{"format":1,' + json.dumps(self.cfg)[1:], encoding="ascii")
            self.assertTrue(entry.调用当前版(self.root, {})["isError"])
            self.path.write_text(json.dumps(self.cfg), encoding="ascii")
            self.package.write_bytes(b"wrong")
            self.assertTrue(entry.调用当前版(self.root, {})["isError"])
            invoke.assert_not_called()

    def test_切换失败保留原指针(self):
        old = self.path.read_bytes()
        with self.assertRaises(ValueError):
            install.切换版本(self.root, b"bad", self.digest)
        with patch.object(install, "单次", return_value={"ready": False}):
            with self.assertRaises(ValueError):
                install.切换版本(self.root, b"next", hashlib.sha256(b"next").hexdigest())
        self.assertEqual(old, self.path.read_bytes())
        self.assertEqual(entry.选择(self.root)[1], self.package)

    def test_子进程回执版本不一致不重投(self):
        r = subprocess.CompletedProcess([], 0, stdout=b'{"build":"other","protocol":2,"result":{}}')
        with patch.object(subprocess, "run", return_value=r) as run:
            out = entry.调用当前版(self.root, {})
            self.assertEqual(json.loads(out["content"][0]["text"]), dict(status="unknown", next="check_original"))
            self.assertEqual(run.call_count, 1)

    @unittest.skipUnless(sys.platform == "win32", "DPAPI")
    def test_重载地址每次核对且不能切回旧端口(self):
        import waybill_worker
        runtime = self.root / "identity-v1" / "runtime.json"
        runtime.parent.mkdir()
        sid = str(uuid.uuid4())
        service = dict(service=sid, serverKey=ids._公钥(ids.Ed25519PrivateKey.generate()))
        cfg = dict(service=service, runtime=str(runtime))
        endpoint = self.root / "endpoint.json"
        endpoint.write_text(json.dumps(cfg), encoding="ascii")
        old = endpoint.read_bytes()
        with patch("http.client.HTTPConnection") as http:
            with self.assertRaises(ValueError):
                install.更新端口(self.root, dict(service=service, port=1))
            for port in (3012, 3013):
                runtime.write_text(json.dumps(dict(service=sid, port=port)), encoding="ascii")
                self.assertEqual(waybill_worker.读取端口(cfg), port)
            for data in (dict(service=sid, port=0), dict(service=sid, port=True),
                         dict(service=sid, port=65536), dict(service=sid, port=1, host="localhost"),
                         dict(service=str(uuid.uuid4()), port=3013)):
                runtime.write_text(json.dumps(data), encoding="ascii")
                with self.assertRaises(ValueError):
                    waybill_worker.读取端口(cfg)
            runtime.write_text('{"port":1,"port":2,"service":"' + sid + '"}', encoding="ascii")
            with self.assertRaises(ValueError):
                waybill_worker.读取端口(cfg)
            runtime.unlink()
            with self.assertRaises(FileNotFoundError):
                waybill_worker.读取端口(cfg)
            self.assertEqual(endpoint.read_bytes(), old)
            http.assert_not_called()

    @unittest.skipUnless(sys.platform == "win32", "DPAPI")
    def test_换服务和错误证明不申请也不更换端口(self):
        cfg = dict(service=dict(service=str(uuid.uuid4()), serverKey=ids._公钥(ids.Ed25519PrivateKey.generate())), port=1)
        endpoint = self.root / "endpoint.json"
        endpoint.write_text(json.dumps(cfg), encoding="ascii")
        old = endpoint.read_bytes()
        db = sqlite3.connect(self.root / "requests.sqlite")
        self.addCleanup(db.close)
        ids.准备程序(db, cfg["service"], "codex")
        原申请(db)
        import waybill_worker
        for msg in (None, dict(protocol=1), dict(protocol=2, service=cfg["service"]["service"], signature="00"*64)):
            with patch("http.client.HTTPConnection") as http:
                reply = http.return_value.getresponse.return_value
                reply.status, reply.read.return_value = 200, json.dumps(msg).encode()
                result = waybill_worker.执行(self.root, dict(name="waybill_apply", arguments=dict(inviteId="WB-" + "1"*32),
                                                      _meta=dict(threadId=str(uuid.uuid4()))))
                self.assertEqual(json.loads(result["content"][0]["text"])["reason"], "service_unavailable")
                with self.assertRaises((ValueError, InvalidSignature)):
                    install.更新端口(self.root, dict(cfg, port=2))
                for call in http.return_value.request.call_args_list:
                    self.assertEqual(set(json.loads(call.args[2])), {"action", "nonce"})
        self.assertEqual(endpoint.read_bytes(), old)
        for table in ("requests", "profiles"):
            self.assertEqual(db.execute("SELECT count(*) FROM " + table).fetchone()[0], 0)

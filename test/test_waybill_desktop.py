"""一次安装只写隔离目录。核对离线构建、配置原件和恢复条件。"""
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

src = Path(__file__).resolve().parents[1] / "client"
sys.path.insert(0, str(src))
import waybill_desktop as app
import waybill_build as build


@unittest.skipUnless(sys.platform == "win32" and sys.implementation.cache_tag == "cpython-314", "Windows 安装包")
class 接入(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data, cls.manifest = build.构建()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.parent = Path(tmp.name).resolve()
        self.home = self.parent / "临时用户"
        self.home.mkdir()
        self.path = self.home / "config.toml"
        self.root = self.parent / "Waybill-Codex"
        self.before = '# 设置\r\n[mcp_servers.other]\r\ncommand="other"\r\n'.encode()
        self.after = app.拟配置(self.root / "waybill.py", self.before.decode(), 独立=True).encode()

    def test_版本文件逐项核对及重复构建(self):
        self.assertEqual(build.构建(), (self.data, self.manifest))
        pin = 'const 配套摘要 = "' + self.manifest["sha256"] + '";'
        self.assertIn(pin, (src.parent / "lib/identity-panel.js").read_text(encoding="utf-8").splitlines())
        self.assertEqual(app._摘要(self.data), self.manifest["sha256"])
        self.assertEqual(len(self.data), self.manifest["bytes"])
        with ZipFile(io.BytesIO(self.data)) as z:
            for name, key in [("waybill_entry.py", "entry"), ("worker.pyz", "worker"), ("runtime.json", "runtime")]:
                self.assertEqual(app._摘要(z.read(name)), self.manifest[key])
            files = json.loads(z.read("runtime.json"))
            self.assertEqual({"runtime/" + n for n in files}, {n for n in z.namelist() if n.startswith("runtime/")})
            self.assertTrue(all(app._摘要(z.read("runtime/" + n)) == d for n, d in files.items()))
            self.assertTrue(all(any(n.startswith(p + "-") and "/licenses/" in n for n in files)
                                for p in self.manifest["dependencies"]))
            with ZipFile(io.BytesIO(z.read("worker.pyz"))) as worker:
                self.assertEqual(worker.read("runtime.json"), z.read("runtime.json"))
                self.assertEqual(set(worker.namelist()), {"runtime.json", "waybill_runtime.py", "__main__.py",
                                 "waybill_entry.py", "waybill_mcp.py", "waybill_identity.py"})
                self.assertNotIn("it_master.py", z.namelist())

    def _运行(self, content):
        package = self.parent / "installer.pyz"
        package.write_bytes(self.data)
        env = {k: os.environ[k] for k in ("SYSTEMROOT", "WINDIR")}
        env.update(LOCALAPPDATA=str(self.parent), CODEX_HOME=str(self.home), USERPROFILE=str(self.home))
        return subprocess.run([sys.executable, "-I", "-B", "-S", str(package)], cwd=self.home, env=env,
                              input=content, capture_output=True, timeout=10)

    def test_配置冲突或语法错误在预览前停止(self):
        for bad in (b"[mcp_servers.waybill]\ncommand='somewhere'", b"[bad", b"\xff",
                    self.after.replace(b"enabled = true", b"enabled = 1")):
            self.path.write_bytes(bad)
            result = self._运行(b"")
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, b"")
            self.assertFalse(self.root.exists())
            self.assertEqual(self.path.read_bytes(), bad)

    def test_空配置拒绝或失联无副作用(self):
        result = self._运行(b'{"approved":false}\n')
        self.assertEqual(result.returncode, 0)
        self.assertTrue(json.loads(result.stdout.splitlines()[-1])["cancelled"])
        self.assertNotEqual(self._运行(b'{"approved":true}\n').returncode, 0)
        self.assertFalse(self.path.exists() or self.root.exists())

    def test_独立解释器拒绝缺件篡改及多余模块(self):
        package = self.parent / "installer.pyz"
        package.write_bytes(self.data)
        check = """
from pathlib import Path
import sys, zipfile
sys.path.insert(0, sys.argv[1])
from waybill_runtime import 启用
root = Path(sys.argv[2])
with zipfile.ZipFile(sys.argv[1]) as z:
    启用(root, z, 展开=True)
    target = Path(sys.path[1]) / "cryptography" / "__init__.py"
    original = target.read_bytes()
    extra = target.parent / "unlisted.py"
    for fault in ("missing", "changed", "extra"):
        if fault == "missing":
            target.unlink()
        elif fault == "changed":
            target.write_bytes(original + b"# edited")
        else:
            extra.write_bytes(b"")
        try:
            启用(root, z)
        except (ValueError, OSError):
            pass
        else:
            raise AssertionError(fault)
        target.write_bytes(original)
        extra.unlink(missing_ok=True)
"""
        subprocess.run([sys.executable, "-X", "utf8", "-I", "-B", "-S", "-c", check,
                        str(package), str(self.parent)], cwd=self.home, check=True, timeout=20)

    def test_并发或硬链接停止(self):
        self.path.write_bytes(self.before + b"# changed")
        with self.assertRaises(ValueError):
            app._提交(self.path, self.before, self.after)
        self.assertEqual(self.path.read_bytes(), self.before + b"# changed")
        (self.home / "linked").hardlink_to(self.path)
        with self.assertRaises(ValueError):
            app._现有(self.path)

    def test_修复无原程序或残缺记录不能重新安装(self):
        self.path.write_bytes(self.before)
        data = b'{"repair":true,"approved":true}\n'
        self.assertNotEqual(self._运行(data).returncode, 0)
        self.assertFalse(self.root.exists())
        self.root.mkdir()
        (self.root / "waybill.py").write_bytes(b"partial")
        self.assertNotEqual(self._运行(data).returncode, 0)
        self.assertEqual(self.path.read_bytes(), self.before)
        self.assertEqual([p.name for p in self.root.iterdir()], ["waybill.py"])
        self.assertEqual((self.root / "waybill.py").read_bytes(), b"partial")

    def _模拟已装(self, original):
        self.root.mkdir()
        if original is not None:
            (self.root / "config.before").write_bytes(original)
        after = app.拟配置(self.root / "waybill.py", (original or b"").decode(), 独立=True).encode()
        app._替换(self.root / "install.json", dict(config=str(self.path), before=app._摘要(original),
                                                 after=app._摘要(after)))
        self.path.write_bytes(after)
        return after

    def test_逐字节回退保留原备份(self):
        self.assertEqual(self._模拟已装(self.before), self.after)
        self.assertTrue(self.after.startswith(self.before))
        app.恢复配置(self.root, self.path)
        self.assertEqual(self.path.read_bytes(), self.before)
        self.assertEqual((self.root / "config.before").read_bytes(), self.before)

    def test_原无配置仅移除本次生成的文件(self):
        self._模拟已装(None)
        app.恢复配置(self.root, self.path)
        self.assertFalse(self.path.exists())
        self.assertTrue(self.root.exists())

    def test_安装后配置或备份改变不覆盖(self):
        after = self._模拟已装(self.before)
        for path in (self.path, self.root / "config.before"):
            data = path.read_bytes()
            path.write_bytes(data + b"# edited")
            with self.assertRaises(ValueError):
                app.恢复配置(self.root, self.path)
            self.assertEqual(path.read_bytes(), data + b"# edited")
            path.write_bytes(data)
        self.assertEqual(self.path.read_bytes(), after)

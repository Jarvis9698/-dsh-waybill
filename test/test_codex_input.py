"""0.8 客户端离线入口。标准库测试不启动 Codex，不连接宿主。"""
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "client"))
import it_master as cli
import codex_entry


甲 = "01234567-1234-7123-8123-000000000001"
乙 = "01234567-1234-7123-8123-000000000002"
轮 = "01234567-1234-7123-8123-000000000003"
样本行 = '{"op":"apply","code":"' + ("0" * 22 + "." + "0" * 32) + '"}'
标准 = "\n".join((cli._申请开头, 样本行, cli._申请结尾))


def 事件(**改动):
    return json.dumps({**dict(hook_event_name="UserPromptSubmit", session_id=甲,
                              turn_id=轮, prompt=标准), **改动}, ensure_ascii=False).encode()


class 对话来源(unittest.TestCase):
    def 运行(self, *args, 输入=b"", 环境号=None, 入口=None):
        env = {k: v for k, v in os.environ.items()
               if not k.upper().startswith(("DSH_WAYBILL_", "CODEX_"))}
        if 环境号 is not None:
            env["CODEX_THREAD_ID"] = 环境号
        if 入口 is not None:
            env["DSH_WAYBILL_CLIENT"] = 入口
        with tempfile.TemporaryDirectory() as root:
            r = subprocess.run([sys.executable, "-I", "-B", cli.__file__, *args],
                               cwd=root, env=env, input=输入, capture_output=True, timeout=8)
            self.assertEqual(list(Path(root).iterdir()), [])
        self.assertEqual(r.stderr, b"")
        for 私有 in (甲, 乙, 轮, cli._Codex样本, "unrelated", "secret-path"):
            self.assertNotIn(私有.encode(), r.stdout)
        return r.returncode, json.loads(r.stdout) if r.stdout else None

    def test_当前调用每次读来源而非缓存(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(cli._Codex来源())
            for x in (甲, 乙, 甲):
                os.environ["CODEX_THREAD_ID"] = x
                self.assertEqual(cli._Codex来源(), ("codex", x))
            for x in ("", " " + 甲, 甲 + "\n", "session-" + 甲, "开发插件", "1234", 甲.replace("-7123-", "-1123-")):
                os.environ["CODEX_THREAD_ID"] = x
                self.assertIsNone(cli._Codex来源())

    def test_检查报告实际副本不把来源当凭据(self):
        rc, data = self.运行("codex-check", "--json", 环境号=甲, 入口="secret-path")
        self.assertEqual(rc, 0)
        self.assertEqual(data["clientSha256"], hashlib.sha256(Path(cli.__file__).read_bytes()).hexdigest())
        self.assertEqual(data["clientEntry"], "mismatch")
        self.assertFalse(any(data[k] for k in ("sourceVerified", "hostChecked", "submitted", "canApply")))
        self.assertEqual(self.运行("codex-check", "--json", 环境号=乙, 入口=cli.__file__)[1]["clientEntry"], "matched")
        self.assertEqual(self.运行("codex-check", "--json")[0], 2)
        self.assertEqual(self.运行("codex-check", "--json", 甲)[0], 2)

    def test_完整指令只取本轮(self):
        with patch.dict(os.environ, {}, clear=True):
            来源, 编号, 命令 = cli._Codex读申请(事件(prompt=标准.replace("\n", "\r\n") + "\r\n"))
            self.assertEqual((来源, 编号), (("codex", 甲), 轮))
            self.assertEqual(命令, json.loads(样本行))
            self.assertIsNone(cli._Codex读申请(事件(prompt=样本行)))
            self.assertIsNone(cli._Codex读申请(事件(prompt="转发\n" + 标准)))

    def test_固定入口只传必要字段(self):
        def 提取(输入):
            with patch.object(sys, "stdin") as 管道, patch.object(codex_entry.os, "fstat") as 属性:
                管道.buffer = io.BytesIO(输入)
                属性.return_value.st_mode = codex_entry.stat.S_IFIFO
                return codex_entry._本轮样本()
        self.assertEqual(json.loads(提取(事件(cwd="secret-path", transcript_path="unrelated"))),
                         json.loads(事件()))
        self.assertIsNone(提取(事件(prompt="unrelated", other=cli._Codex样本)))
        self.assertIsNone(提取(事件(hook_event_name="Stop")))
        self.assertIsNone(提取(事件(prompt=标准 + "\n继续")))

    def test_进程与消息短号一致且分叉不同(self):
        _, current = self.运行("codex-check", "--json", 环境号=甲)
        _, a = self.运行("codex-prompt-check", 输入=事件(cwd="secret-path"))
        _, b = self.运行("codex-prompt-check", 输入=事件(session_id=乙, cwd="secret-path"))
        self.assertEqual(a["decision"], "block")
        self.assertIn("未提交申请", a["reason"])
        self.assertIn(current["sourceHint"], a["reason"])
        self.assertNotEqual(a, b)
        self.assertEqual(self.运行("codex-prompt-check", 环境号=甲, 输入=事件())[1], a)

    def test_拒绝冲突缺失和子代理(self):
        for changes in (dict(session_id=None), dict(session_id=乙), dict(turn_id=None),
                        dict(agent_id=乙), dict(agent_type="worker"), dict(session_id="bad")):
            _, reply = self.运行("codex-prompt-check", 环境号=甲, 输入=事件(**changes))
            self.assertIn("source_unavailable", reply["reason"])

    def test_其他输入静默不回显(self):
        for raw in (事件(prompt="unrelated"), 事件(prompt=标准.replace("0" * 22, "a" * 22)),
                    事件(prompt=标准 + "\n继续"), 事件(hook_event_name="Stop"),
                    事件().replace(b'"prompt":', b'"prompt":"unrelated","prompt":'),
                    事件(prompt=标准.replace("apply", "dispatch")),
                    b"x" * 16385, b"\xff", b"[" * 2000 + b"]" * 2000):
            self.assertEqual(self.运行("codex-prompt-check", 输入=raw), (0, None))


class 固定入口(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.entry = self.root / "codex_entry.py"
        shutil.copyfile(Path(cli.__file__).with_name(self.entry.name), self.entry)
        self.清单 = self.root / "active.json"
        self.内容 = Path(cli.__file__).read_bytes()
        self.目录 = self.root / "other"
        self.目录.mkdir()
        self.切换(self.内容)

    def 切换(self, 内容):
        self.摘要 = hashlib.sha256(内容).hexdigest()
        self.脚本 = self.root / ("client-" + self.摘要 + ".py")
        self.脚本.write_bytes(内容)
        self.清单.write_text(json.dumps(dict(format=1, codexProbeVersion=1, sha256=self.摘要)), encoding="ascii")

    def 调用(self, *args, 输入=b"", 文件=None):
        env = dict(os.environ, CODEX_THREAD_ID=甲, DSH_WAYBILL_CLIENT="old.py",
                   DSH_WAYBILL_PROFILE="secret-path", DSH_WAYBILL_PORT="1234")
        r = subprocess.run([sys.executable, "-I", "-B", str(self.entry), *args],
                           cwd=self.目录, env=env, capture_output=True, timeout=8,
                           **({"stdin": 文件} if 文件 else {"input": 输入}))
        self.assertFalse(r.stderr)
        for 内容 in (甲, cli._Codex样本, "secret-path", "old.py", "unrelated"):
            self.assertNotIn(内容.encode(), r.stdout)
        return r.returncode, json.loads(r.stdout) if r.stdout else None

    def test_只选清单且旧进程不继承配置(self):
        for 内容 in (self.内容, self.内容 + b"\n# other fixture\n"):
            self.切换(内容)
            rc, 结果 = self.调用("codex-check", "--json")
            self.assertEqual(rc, 0)
            self.assertEqual(结果["clientSha256"], self.摘要)
            self.assertFalse(结果["profileConfigured"] or 结果["portConfigured"] or 结果["canApply"])
            _, 回执 = self.调用("codex-prompt-check", 输入=事件())
            self.assertTrue(回执["reason"].endswith("build=" + self.摘要[:12]))
        self.assertEqual(self.调用("apply", "--json", 输入=事件()), (2, None))
        self.assertEqual(self.调用("codex-prompt-check", 输入=事件(prompt="unrelated")), (0, None))
        with tempfile.TemporaryFile() as f:
            f.write(事件())
            f.seek(0)
            self.assertEqual(self.调用("codex-prompt-check", 文件=f), (0, None))
            self.assertEqual(f.tell(), 0)

    def test_缺失错版摘要不符不回退或选工作区副本(self):
        原 = self.清单.read_text(encoding="ascii")
        shutil.copyfile(self.清单, self.目录 / "active.json")
        shutil.copyfile(self.脚本, self.目录 / self.脚本.name)
        for 配置 in (None, 原.replace("1,", "2,", 1), 原.replace('"format":', '"format":1,"format":'),
                    原.replace(self.摘要, "../old.py"), 原.replace("1,", "true,", 1),
                    原.replace("}", ', "path":"old.py"}'), 原):
            if 配置 is None:
                self.清单.unlink()
            else:
                self.清单.write_text(配置, encoding="ascii")
            if 配置 == 原:
                self.脚本.write_bytes(self.内容 + b"\n")
            rc, 结果 = self.调用("codex-check", "--json")
            self.assertEqual((rc, 结果["code"]), (2, "entry_unavailable"))
            self.assertFalse(结果["submitted"])


if __name__ == "__main__":
    unittest.main()

import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

仓库根 = Path(__file__).resolve().parent.parent


def 载入历史客户端(版本="2d2e9d5"):
    """从 git 历史取出 v0.6.0 的 client/it_master.py，用来验证旧客户端的实际表现。"""
    源 = subprocess.run(
        ["git", "-C", str(仓库根), "show", 版本 + ":client/it_master.py"],
        capture_output=True, text=True, encoding="utf-8", check=True).stdout
    临时 = tempfile.TemporaryDirectory()
    文件 = Path(临时.name) / "旧客户端.py"
    文件.write_text(源, encoding="utf-8")
    spec = importlib.util.spec_from_file_location("旧客户端_" + 版本, 文件)
    模块 = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(模块)
    return 模块, 临时


class 旧客户端兼容测试(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.旧, cls._tmp = 载入历史客户端()

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def setUp(self):
        self._t = tempfile.TemporaryDirectory()
        self.队列 = Path(self._t.name)

    def tearDown(self):
        self._t.cleanup()

    def 写状态(self, 编号, 数据):
        (self.队列 / (编号 + "-状态.json")).write_text(
            json.dumps(数据, ensure_ascii=False), encoding="utf-8")

    def 取(self, 编号):
        return self.旧.取结果(self.队列, 编号, 超时秒=0.08, 轮询秒=0.01)

    def test_采集证据阶段旧客户端不会当成完成(self):
        self.写状态("A", {"编号": "A", "状态": "执行中", "阶段": "采集证据",
                         "工作区可接单": False, "拟定终态": "已完成"})
        self.assertEqual(self.取("A")["状态"], "等待超时")

    def test_等待核查阶段旧客户端不会当成完成(self):
        self.写状态("A", {"编号": "A", "状态": "执行中", "阶段": "等待核查",
                         "工作区可接单": False, "拟定终态": "已完成"})
        self.assertEqual(self.取("A")["状态"], "等待超时")
        # 超时阻塞（拟定终态=超时）也不能让旧客户端以为「任务已经结束」
        self.写状态("B", {"编号": "B", "状态": "执行中", "阶段": "等待核查",
                         "工作区可接单": False, "拟定终态": "超时"})
        self.assertEqual(self.取("B")["状态"], "等待超时")

    def test_真正结单后旧客户端看到终态(self):
        self.写状态("C", {"编号": "C", "状态": "已完成", "阶段": "已结束", "工作区可接单": True})
        self.assertEqual(self.取("C")["状态"], "已完成")
        self.写状态("D", {"编号": "D", "状态": "超时", "阶段": "已结束", "工作区可接单": True})
        self.assertEqual(self.取("D")["状态"], "超时")

    def test_异常恢复后才有终态(self):
        # 人工解除前（执行中 + 等待核查）：旧客户端不会当完成
        self.写状态("E", {"编号": "E", "状态": "执行中", "阶段": "等待核查",
                         "工作区可接单": False, "拟定终态": "已中断"})
        self.assertEqual(self.取("E")["状态"], "等待超时")
        # 人工解除后落终态
        self.写状态("E", {"编号": "E", "状态": "已中断", "阶段": "已结束", "工作区可接单": True})
        self.assertEqual(self.取("E")["状态"], "已中断")

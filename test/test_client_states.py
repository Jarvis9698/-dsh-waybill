import importlib.util
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

仓库根 = Path(__file__).resolve().parent.parent


def 载入(路径, 名字):
    spec = importlib.util.spec_from_file_location(名字, 路径)
    模块 = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(模块)
    return 模块


class 状态样本兼容测试(unittest.TestCase):
    """用插件自己生成的状态文件（不是手工 JSON），同时喂给 v0.6.0 旧客户端和当前客户端。"""

    @classmethod
    def setUpClass(cls):
        节点 = shutil.which("node")
        if not 节点:
            raise unittest.SkipTest("没有 node，跳过跨语言状态样本测试")
        cls._tmp = tempfile.TemporaryDirectory()
        目标 = Path(cls._tmp.name) / "样本"
        结果 = subprocess.run([节点, str(仓库根 / "test" / "状态样本.mjs"), str(目标)],
                             capture_output=True, text=True, encoding="utf-8", check=True)
        cls.样本 = json.loads(结果.stdout.strip().splitlines()[-1])["样本"]

        旧源 = subprocess.run(["git", "-C", str(仓库根), "show", "2d2e9d5:client/it_master.py"],
                             capture_output=True, text=True, encoding="utf-8", check=True).stdout
        旧文件 = Path(cls._tmp.name) / "旧客户端.py"
        旧文件.write_text(旧源, encoding="utf-8")
        cls.旧 = 载入(旧文件, "旧客户端r4")
        cls.新 = 载入(仓库根 / "client" / "it_master.py", "新客户端r4")

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def 取(self, 模块, 名):
        s = self.样本[名]
        return 模块.取结果(Path(s["队列"]), s["编号"], 超时秒=0.08, 轮询秒=0.01)

    def test_未真正结单的中间状态旧客户端不会误判完成(self):
        for 名 in ["采证阶段", "转保护失败", "最终发布失败", "重启等待核查"]:
            with self.subTest(名=名):
                self.assertEqual(self.取(self.旧, 名)["状态"], "等待超时", 名)
                self.assertEqual(self.取(self.新, 名)["状态"], "等待超时", 名)

    def test_真正结单后新旧客户端都看到已完成(self):
        for 名 in ["正常完成", "人工恢复完成"]:
            with self.subTest(名=名):
                self.assertEqual(self.取(self.旧, 名)["状态"], "已完成")
                self.assertEqual(self.取(self.新, 名)["状态"], "已完成")

    def test_等待超时提示与插件状态一致(self):
        # 普通执行中 → 告知继续等待
        r = self.取(self.新, "执行中")
        self.assertIn("仍被持有", r["锁"])
        # 正常采证中 → 告知正在采集交付证据
        r = self.取(self.新, "采证阶段")
        self.assertIn("采证中", r["锁"])
        self.assertNotIn("人工", r["锁"])
        # 结单自动重试 → 告知正在重试发布
        r = self.取(self.新, "最终发布失败")
        self.assertIn("结单中", r["锁"])
        self.assertNotIn("人工核查", r["锁"])
        # 真正需要人工核查 → 给出阻塞原因与核查要求
        r = self.取(self.新, "重启等待核查")
        self.assertIn("被阻塞", r["锁"])
        self.assertIn("人工", r["说明"])

    def test_真实状态文件没有提前发布的终态(self):
        for 名 in ["采证阶段", "转保护失败", "最终发布失败", "重启等待核查"]:
            s = json.loads((Path(self.样本[名]["队列"]) /
                            (self.样本[名]["编号"] + "-状态.json")).read_text(encoding="utf-8"))
            with self.subTest(名=名):
                self.assertNotIn(s["状态"], ("已完成", "失败", "超时", "已中断", "已取消", "中断"))
                self.assertEqual(s.get("工作区可接单"), False)

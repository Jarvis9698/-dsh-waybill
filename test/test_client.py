# -*- coding: utf-8 -*-
"""client/it_master.py 的兼容性回归测试（标准库 unittest）。"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "client"))
import it_master  # noqa: E402


class 客户端协议测试(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.队列 = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def 写状态(self, 编号: str, 数据: dict) -> None:
        (self.队列 / (编号 + "-状态.json")).write_text(
            json.dumps(数据, ensure_ascii=False), encoding="utf-8")

    # ── 15：客户端等待超时 → 返回 3，且不改任务状态 ─────────────────
    def test_15_等待超时返回3且不改任务(self):
        self.写状态("T1", {"编号": "T1", "状态": "执行中", "阶段": "已领取"})
        r = it_master.取结果(self.队列, "T1", 超时秒=0)
        self.assertEqual(r["状态"], "等待超时")
        self.assertEqual(r["任务状态"], "执行中")
        s = json.loads((self.队列 / "T1-状态.json").read_text(encoding="utf-8"))
        self.assertEqual(s["状态"], "执行中")   # 客户端不动状态、不放锁

        sys.argv = ["it_master.py", "取", "--队列", str(self.队列),
                    "--编号", "T1", "--超时", "0"]
        self.assertEqual(it_master.main(), 3)

    def test_等带时能看到被阻塞的原因(self):
        self.写状态("T2", {"编号": "T2", "状态": "超时", "阶段": "等待核查",
                           "收敛状态": "未确认", "工作区可接单": False,
                           "阻塞原因": "未确认原任务停止", "说明": "..."})
        r = it_master.取结果(self.队列, "T2", 超时秒=0)
        self.assertEqual(r["状态"], "等待超时")
        self.assertEqual(r["阶段"], "等待核查")
        self.assertFalse(r["工作区可接单"])
        self.assertEqual(r["阻塞原因"], "未确认原任务停止")
        self.assertIn("等待核查", r["锁"])

    # ── 透传新字段 ───────────────────────────────────────────────
    def test_终态结果透传新字段(self):
        self.写状态("T3", {"编号": "T3", "状态": "超时", "阶段": "已结束",
                           "收敛状态": "已收敛", "工作区可接单": True,
                           "阻塞原因": "", "消息ID": "msg-1",
                           "投递时间": "t0", "领取时间": "t1", "结束时间": "t2"})
        r = it_master.取结果(self.队列, "T3", 超时秒=1, 轮询秒=0.01)
        self.assertEqual(r["状态"], "超时")
        self.assertEqual(r["阶段"], "已结束")
        self.assertTrue(r["工作区可接单"])
        self.assertEqual(r["消息ID"], "msg-1")
        self.assertEqual(r["结束时间"], "t2")

    # ── 损坏状态文件不能误报「正常排队」 ──────────────────────────
    def test_损坏状态文件不误报排队中(self):
        (self.队列 / "E-状态.json").write_text("{ 这不是 JSON", encoding="utf-8")
        s = it_master.查状态(self.队列, "E")
        self.assertEqual(s["状态"], "状态未知")
        self.assertTrue(s.get("状态文件损坏"))

    def test_没有状态文件时才算排队中(self):
        s = it_master.查状态(self.队列, "F")
        self.assertEqual(s["状态"], "排队中")

    # ── 清理：不删活动任务；关联文件全部识别 ────────────────────
    def test_清理不删活动任务(self):
        self.写状态("A", {"编号": "A", "状态": "执行中", "阶段": "已领取"})
        for n in ("A-请求.json", "A-状态.json", "A-基线.json", "A-恢复.json"):
            (self.队列 / n).write_text("x", encoding="utf-8")
        self.写状态("B", {"编号": "B", "状态": "排队中"})
        (self.队列 / "B-请求.json").write_text("x", encoding="utf-8")
        self.写状态("C", {"编号": "C", "状态": "超时", "阶段": "等待核查",
                          "工作区可接单": False, "阻塞原因": "未确认原任务停止"})
        (self.队列 / "C-请求.json").write_text("x", encoding="utf-8")
        self.写状态("D", {"编号": "D", "状态": "已完成", "阶段": "已结束",
                          "工作区可接单": True})
        for n in ("D-请求.json", "D-回复.json", "D-证据.json",
                  "D-基线.json", "D-diff.txt", "D-恢复.json"):
            (self.队列 / n).write_text("x", encoding="utf-8")

        it_master.清理(self.队列, 0)

        # 活动 / 排队 / 等待核查 → 一个都不许删
        self.assertTrue((self.队列 / "A-请求.json").exists())
        self.assertTrue((self.队列 / "A-恢复.json").exists())
        self.assertTrue((self.队列 / "B-请求.json").exists())
        self.assertTrue((self.队列 / "C-请求.json").exists())
        self.assertTrue((self.队列 / "C-状态.json").exists())
        # 已结束的整组（含 diff / 证据 / 基线）被清掉
        for n in ("D-请求.json", "D-状态.json", "D-回复.json", "D-证据.json",
                  "D-基线.json", "D-diff.txt", "D-恢复.json"):
            self.assertFalse((self.队列 / n).exists(), n)

    # ── 正文提示：不再要求模型写 -diff.txt（插件是权威） ──────────
    def test_提示不再让模型写diff文件(self):
        正文 = it_master._组装正文(self.队列, "G", "任务", 直接执行=True, 要diff=True)
        self.assertIn("插件自己采集", 正文)
        self.assertNotIn("把 git diff --stat 的输出写到", 正文)
        self.assertNotIn("我会写 -diff.txt", 正文)

    def test_不要diff参数仍可用(self):
        sys.argv = ["it_master.py", "派", "--队列", str(self.队列),
                    "--内容", "看一下", "--不等", "--不要diff"]
        self.assertEqual(it_master.main(), 0)
        编号 = next(self.队列.glob("*-请求.json")).name.replace("-请求.json", "")
        正文 = json.loads((self.队列 / (编号 + "-请求.json")).read_text(encoding="utf-8"))["内容"]
        self.assertNotIn("Git 交付记录", 正文)
        self.assertIn("看一下", 正文)


if __name__ == "__main__":
    unittest.main()

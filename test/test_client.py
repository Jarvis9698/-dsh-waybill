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


class 采证中与人工恢复测试(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.队列 = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def 写状态(self, 编号, 数据):
        (self.队列 / (编号 + "-状态.json")).write_text(
            json.dumps(数据, ensure_ascii=False), encoding="utf-8")

    def test_采证中不得当成已可签收(self):
        # 状态=已完成 但 阶段=采集证据（还没放锁）→ 取结果不能当成签收
        self.写状态("X1", {"编号": "X1", "状态": "已完成", "阶段": "采集证据",
                          "工作区可接单": False, "收敛状态": "turn/end completed"})
        r = it_master.取结果(self.队列, "X1", 超时秒=0)
        self.assertEqual(r["状态"], "等待超时")
        self.assertEqual(r["任务状态"], "已完成")
        self.assertEqual(r["阶段"], "采集证据")
        self.assertIn("采证中", r["锁"])

    def test_已结束才算签收_旧协议没有阶段也认(self):
        self.写状态("X2", {"编号": "X2", "状态": "已完成", "阶段": "已结束",
                          "工作区可接单": True})
        r = it_master.取结果(self.队列, "X2", 超时秒=1, 轮询秒=0.01)
        self.assertEqual(r["状态"], "已完成")
        self.写状态("X3", {"编号": "X3", "状态": "已完成"})   # v0.6 旧状态文件
        r3 = it_master.取结果(self.队列, "X3", 超时秒=1, 轮询秒=0.01)
        self.assertEqual(r3["状态"], "已完成")

    def test_催问带指令ID_请求ID对不上不算(self):
        self.写状态("C1", {"编号": "C1", "状态": "执行中", "阶段": "已领取"})
        # 先放一条旧结果的 请求ID，看会不会被错认
        (self.队列 / "C1-催结果.json").write_text(
            json.dumps({"请求ID": "不是这次的", "状态": "已插话"}, ensure_ascii=False),
            encoding="utf-8")
        r = it_master.催(self.队列, "C1", "说下进展", 等结果秒=0)
        self.assertEqual(r["状态"], "已投递")     # 没有等到本次的结果
        文件 = self.队列 / "C1-催.json"
        self.assertTrue(文件.exists())
        指令ID = json.loads(文件.read_text(encoding="utf-8"))["指令ID"]
        # 用匹配的 请求ID 再跑一次（模拟插件已经处理）
        (self.队列 / "C1-催结果.json").write_text(
            json.dumps({"请求ID": 指令ID, "状态": "已插话"}, ensure_ascii=False),
            encoding="utf-8")
        r2 = it_master.催(self.队列, "C1", "再说一句", 等结果秒=1)
        # 这次又生成了新的 指令ID，旧结果仍对不上 → 依旧 已投递；但新 催 文件里有新 指令ID
        新指令 = json.loads(文件.read_text(encoding="utf-8"))["指令ID"]
        self.assertNotEqual(新指令, 指令ID)
        self.assertEqual(r2["状态"], "已投递")

    def test_解除阻塞写在管理目录(self):
        from pathlib import Path as P
        管理 = self.队列 / "admin"
        f = it_master.解除阻塞(管理, "B1", 操作人="运维甲", 依据="已核实会话停止",
                             锁令牌="tok-1", 工作区="D:/proj", 分支="main",
                             阻塞事件ID="evt-1")
        self.assertTrue(f.exists())
        self.assertEqual(f.parent, 管理)
        数据 = json.loads(f.read_text(encoding="utf-8"))
        self.assertEqual(数据["编号"], "B1")
        self.assertEqual(数据["原锁令牌"], "tok-1")
        self.assertEqual(数据["阻塞事件ID"], "evt-1")
        self.assertTrue(数据["已核实"]["会话已停止"])
        self.assertTrue(数据["已核实"]["无待执行消息"])
        self.assertTrue(数据["已核实"]["无可能继续写入的工具"])
        # 普通队列目录里不应该生成
        self.assertFalse((self.队列 / "B1-解除阻塞.json").exists())


class 状态校验测试(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.队列 = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def 写(self, 编号, 内容):
        (self.队列 / (编号 + "-状态.json")).write_text(
            内容 if isinstance(内容, str) else json.dumps(内容, ensure_ascii=False),
            encoding="utf-8")

    def test_编号对不上_状态未知(self):
        self.写("A", {"编号": "B", "状态": "已完成", "阶段": "已结束"})
        s = it_master.查状态(self.队列, "A")
        self.assertEqual(s["状态"], "状态未知")
        self.assertTrue(s.get("状态文件损坏"))

    def test_枚举非法_状态未知(self):
        self.写("A", {"编号": "A", "状态": "随便写", "阶段": "已结束"})
        self.assertEqual(it_master.查状态(self.队列, "A")["状态"], "状态未知")

    def test_状态阶段组合非法_状态未知(self):
        self.写("A", {"编号": "A", "状态": "已完成", "阶段": "已领取"})
        self.assertEqual(it_master.查状态(self.队列, "A")["状态"], "状态未知")
        self.写("A2", {"编号": "A2", "状态": "执行中", "阶段": "已结束"})
        self.assertEqual(it_master.查状态(self.队列, "A2")["状态"], "状态未知")

    def test_明确不可接单不能按成功签收(self):
        self.写("A", {"编号": "A", "状态": "已完成", "阶段": "已结束",
                     "工作区可接单": False, "阻塞原因": "释放锁失败"})
        r = it_master.取结果(self.队列, "A", 超时秒=0)
        self.assertEqual(r["状态"], "等待超时")
        self.assertEqual(r["任务状态"], "已完成")

    def test_损坏JSON_状态未知_中断不动作(self):
        self.写("A", "{ 这不是 json")
        self.assertEqual(it_master.查状态(self.队列, "A")["状态"], "状态未知")
        r = it_master.中断(self.队列, "A", 超时秒=0)
        self.assertEqual(r["状态"], "状态未知")
        self.assertFalse((self.队列 / "A-中断.json").exists())

    def test_拟定终态未结单不算签收(self):
        self.写("N1", {"编号": "N1", "状态": "执行中", "阶段": "采集证据",
                      "拟定终态": "已完成", "工作区可接单": False})
        self.assertEqual(it_master.查状态(self.队列, "N1")["状态"], "执行中")
        self.assertEqual(it_master.取结果(self.队列, "N1", 超时秒=0)["状态"], "等待超时")
        self.写("N2", {"编号": "N2", "状态": "执行中", "阶段": "等待核查",
                      "拟定终态": "超时", "工作区可接单": False})
        self.assertEqual(it_master.查状态(self.队列, "N2")["状态"], "执行中")

    def test_旧协议没有阶段字段仍然可用(self):
        self.写("A", {"编号": "A", "状态": "执行中"})
        self.assertEqual(it_master.查状态(self.队列, "A")["状态"], "执行中")
        self.写("B", {"编号": "B", "状态": "已完成"})
        r = it_master.取结果(self.队列, "B", 超时秒=1, 轮询秒=0.01)
        self.assertEqual(r["状态"], "已完成")


class 第五轮客户端行为测试(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.队列 = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def 写(self, 编号, 数据):
        (self.队列 / (编号 + "-状态.json")).write_text(
            json.dumps(数据, ensure_ascii=False), encoding="utf-8")

    def test_清理连证据凭证与人工恢复记录一起清掉(self):
        for i in range(21):
            编号 = "C%02d" % i
            self.写(编号, {"编号": 编号, "状态": "已完成", "阶段": "已结束", "工作区可接单": True})
            (self.队列 / (编号 + "-请求.json")).write_text("{}", encoding="utf-8")
        (self.队列 / "C00-证据凭证.json").write_text("{}", encoding="utf-8")
        (self.队列 / "C00-人工恢复记录.json").write_text("{}", encoding="utf-8")
        (self.队列 / "C00-diff.txt").write_text("x", encoding="utf-8")

        n = it_master.清理(self.队列, 20)
        self.assertGreater(n, 0)
        self.assertFalse((self.队列 / "C00-证据凭证.json").exists())
        self.assertFalse((self.队列 / "C00-人工恢复记录.json").exists())
        self.assertFalse((self.队列 / "C00-diff.txt").exists())

    def test_等待超时提示区分结单重试与阻塞原因(self):
        self.写("S1", {"编号": "S1", "状态": "执行中", "阶段": "结单中",
                      "工作区可接单": False, "阻塞原因": ""})
        self.assertIn("结单中", it_master.取结果(self.队列, "S1", 超时秒=0)["锁"])

        self.写("S2", {"编号": "S2", "状态": "执行中", "阶段": "结单中", "工作区可接单": False,
                      "需要人工核查": True, "阻塞原因": "历史交付证据受损（需人工确认是否补采）"})
        r2 = it_master.取结果(self.队列, "S2", 超时秒=0)
        self.assertIn("历史交付证据受损", r2["锁"])
        self.assertIn("人工", r2["说明"])

    def test_普通执行中不带阻塞原因(self):
        self.写("S3", {"编号": "S3", "状态": "执行中", "阶段": "已领取"})
        self.assertIn("仍被持有", it_master.取结果(self.队列, "S3", 超时秒=0)["锁"])


if __name__ == "__main__":
    unittest.main()

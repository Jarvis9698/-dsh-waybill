# -*- coding: utf-8 -*-
"""client/it_master.py 的兼容性回归测试（标准库 unittest）。"""
import base64
import hashlib
import contextlib
import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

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



仓库根 = Path(__file__).resolve().parent.parent


class 公开帮助测试(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.脚本 = 仓库根 / "client" / "it_master.py"
        cls.客户端版本 = json.loads((仓库根 / "package.json").read_text(encoding="utf-8"))["version"]
        cls.可选建议 = "获得派单授权后，建议每次只派一个可独立验收的目标，相关改动和测试可同单交付。"

    def 运行(self, args, *, 脚本=None, cwd=None, env=None):
        return subprocess.run(
            [sys.executable, str(脚本 or self.脚本), *args],
            cwd=str(cwd or 仓库根), capture_output=True, text=True,
            encoding="utf-8", env=env,
        )

    def 取单行JSON(self, 标准输出):
        行们 = 标准输出.splitlines()
        self.assertEqual(len(行们), 1, "JSON 模式应只输出一行：" + repr(标准输出))
        return json.loads(行们[0])

    def test_help_首页人读JSON与旧参数兼容(self):
        人读 = self.运行(["help"])
        self.assertEqual(人读.returncode, 0)
        self.assertEqual(人读.stderr, "")
        for 词 in ["客户端版本：" + self.客户端版本, "用法：", "实际可用命令", "help handshake",
                   "help tips", "主题：handshake / tips", "下一步", self.可选建议,
                   "handshake --json", "check --json", "apply --json CLIENT_ID", "work --json CLIENT_ID", "不读取目标别名、队列、授权、会话或凭据"]:
            self.assertIn(词, 人读.stdout)
        self.assertNotIn("Traceback", 人读.stdout + 人读.stderr)

        json结果 = self.运行(["help", "--json"])
        self.assertEqual(json结果.returncode, 0)
        self.assertEqual(json结果.stderr, "")
        数据 = self.取单行JSON(json结果.stdout)
        self.assertTrue(数据["ok"])
        self.assertEqual(数据["topic"], "home")
        self.assertEqual(数据["clientVersion"], self.客户端版本)
        self.assertTrue(数据["offline"])
        self.assertFalse(数据["hostChecked"])
        self.assertTrue(数据["handshakeAvailable"])
        self.assertIn("help", 数据["commands"])
        self.assertIn("help handshake", 数据["commands"])
        self.assertIn("help tips", 数据["commands"])
        self.assertIn("handshake", 数据["commands"])
        for op in ("check", "apply", "work"):
            self.assertIn(op, 数据["commands"])
            self.assertTrue(数据[op + "Available"])
        self.assertIn("op=resume", 数据["workInput"])
        self.assertEqual(数据["topics"], ["handshake", "tips"])
        self.assertEqual(数据["optionalTip"], self.可选建议)
        self.assertIn("下一步", json结果.stdout)
        self.assertEqual(数据["handshakeUsage"], "handshake --json")

        # 旧 --help 必须保持原解析器输出，不被新 help 分流
        旧帮助 = self.运行(["--help"])
        self.assertEqual(旧帮助.returncode, 0)
        self.assertIn("--目标", 旧帮助.stdout)
        self.assertIn("解除阻塞", 旧帮助.stdout)

    def test_help_主题人读JSON共用公开文案且不夸大能力(self):
        握手JSON = self.运行(["help", "handshake", "--json"])
        self.assertEqual(握手JSON.returncode, 0)
        握手数据 = self.取单行JSON(握手JSON.stdout)
        self.assertTrue(握手数据["ok"])
        self.assertEqual(握手数据["topic"], "handshake")
        self.assertEqual(握手数据["clientVersion"], self.客户端版本)
        self.assertTrue(握手数据["offline"])
        self.assertFalse(握手数据["hostChecked"])
        self.assertTrue(握手数据["handshakeAvailable"])
        for 字段 in ["purpose", "detectionScope", "authorizationBoundary",
                     "failureHandling", "outcomes", "availability", "next"]:
            self.assertTrue(握手数据.get(字段), "握手主题缺少字段：" + 字段)
        self.assertEqual(握手数据["optionalTip"], self.可选建议)
        self.assertIn("不授予", 握手数据["authorizationBoundary"])
        self.assertIn("不读取目标别名、队列、绑定、会话或凭据", 握手数据["authorizationBoundary"])
        for 词 in ["未配置", "不可达", "拒绝", "超时", "版本不兼容", "响应无效", "停止"]:
            self.assertIn(词, 握手数据["failureHandling"])
        self.assertIn("handshake --json", 握手数据["availability"])
        self.assertNotIn('"hostReachable":true', json.dumps(握手数据, ensure_ascii=False))

        握手人读 = self.运行(["help", "handshake"])
        self.assertEqual(握手人读.returncode, 0)
        self.assertEqual(握手人读.stderr, "")
        for 词 in ["用途：", "检测范围：", "授权边界：", "失败处理：", "输出含义：",
                   "当前可用性：", self.可选建议, 握手数据["purpose"],
                   握手数据["detectionScope"], 握手数据["authorizationBoundary"],
                   握手数据["failureHandling"], 握手数据["outcomes"]]:
            self.assertIn(词, 握手人读.stdout, "握手人读应复用 JSON 公开文案：" + 词)

        技巧JSON = self.运行(["help", "--json", "tips"])
        self.assertEqual(技巧JSON.returncode, 0)
        技巧数据 = self.取单行JSON(技巧JSON.stdout)
        self.assertTrue(技巧数据["ok"])
        self.assertEqual(技巧数据["topic"], "tips")
        self.assertTrue(技巧数据["optional"])
        self.assertFalse(技巧数据["hardLimit"])
        self.assertEqual(技巧数据["optionalTip"], self.可选建议)
        self.assertIn("不增加强制限制", 技巧数据["summary"])
        for 词 in ["每次只交给 DSH 一个能独立验收的目标", "相关改动和测试可以同单交付",
                   "无需按文件数或字数硬拆", "若允许 reply", "也可跳过", "对话直连无需 Git"]:
            self.assertIn(词, 技巧数据["guidance"])
        self.assertIn("解绑后清除旧信息", 技巧数据["example"])
        self.assertIn("列表布局可以另派", 技巧数据["example"])

        技巧人读 = self.运行(["help", "tips"])
        self.assertEqual(技巧人读.returncode, 0)
        for 词 in ["派单技巧（可选）", "说明：", "建议：", "示例：", self.可选建议,
                   技巧数据["summary"], 技巧数据["guidance"], 技巧数据["example"]]:
            self.assertIn(词, 技巧人读.stdout)

    def test_help_非法参数退出码2_JSON单行且不回显输入(self):
        标记 = "秘密标记_不应回显_9f3a"
        for 参数 in (
            ["help", "--json", 标记],
            ["help", "handshake", "tips", "--json", 标记],
            ["help", "--json", "--json"],
            ["help", "--json", "--" + 标记],
        ):
            结果 = self.运行(参数)
            self.assertEqual(结果.returncode, 2, 参数)
            self.assertEqual(结果.stderr, "", "JSON 失败不应写杂散错误输出：" + repr(结果.stderr))
            数据 = self.取单行JSON(结果.stdout)
            self.assertFalse(数据["ok"])
            self.assertTrue(数据.get("error"))
            self.assertTrue(数据.get("message"))
            self.assertNotIn(标记, 结果.stdout + 结果.stderr)
            self.assertNotIn("Traceback", 结果.stdout + 结果.stderr)

        人读失败 = self.运行(["help", 标记])
        self.assertEqual(人读失败.returncode, 2)
        self.assertEqual(人读失败.stdout, "")
        self.assertNotEqual(人读失败.stderr.strip(), "")
        self.assertNotIn(标记, 人读失败.stdout + 人读失败.stderr)
        self.assertNotIn("Traceback", 人读失败.stdout + 人读失败.stderr)

        多余参数 = self.运行(["help", "handshake", "extra"])
        self.assertEqual(多余参数.returncode, 2)
        self.assertEqual(多余参数.stdout, "")
        self.assertNotIn("extra", 多余参数.stdout + 多余参数.stderr)

    def test_help_单文件隔离无别名路径副作用(self):
        基线命令们 = [
            ["help"], ["help", "--json"],
            ["help", "handshake"], ["help", "handshake", "--json"],
            ["help", "tips"], ["help", "tips", "--json"],
        ]
        with tempfile.TemporaryDirectory() as 临时目录:
            根 = Path(临时目录)
            孤立目录 = 根 / "isolated"
            工作目录 = 根 / "cwd"
            家目录 = 根 / "home"
            for d in (孤立目录, 工作目录, 家目录):
                d.mkdir()
            临时别名 = "秘密别名_不应出现_B8"
            源 = self.脚本.read_text(encoding="utf-8")
            旧片段 = "队列表 = {\n"
            新片段 = '队列表 = {\n    "' + 临时别名 + '": Path(r"C:\\SECRET\\queue-secret"),\n'
            注入源 = 源.replace(旧片段, 新片段, 1)
            self.assertNotEqual(注入源, 源)
            孤立脚本 = 孤立目录 / "it_master.py"
            孤立脚本.write_text(注入源, encoding="utf-8")
            环境 = os.environ.copy()
            环境["HOME"] = str(家目录)
            环境["USERPROFILE"] = str(家目录)
            环境["PYTHONIOENCODING"] = "utf-8"
            环境["PYTHONUTF8"] = "1"
            for 参数 in 基线命令们:
                基线 = self.运行(参数)
                孤立 = self.运行(参数, 脚本=孤立脚本, cwd=工作目录, env=环境)
                self.assertEqual(孤立.returncode, 0, 参数)
                self.assertEqual(孤立.stderr, "", 参数)
                self.assertEqual(孤立.stdout, 基线.stdout, "空目录、多别名与仓库运行公开输出应相同：" + str(参数))
                合并 = 孤立.stdout + 孤立.stderr
                self.assertNotIn(临时别名, 合并)
                self.assertNotIn("SECRET", 合并)
                self.assertNotIn("queue-secret", 合并)
                self.assertNotIn(str(工作目录), 合并)
                self.assertNotIn(str(家目录), 合并)
            self.assertEqual(list(工作目录.iterdir()), [], "help 不得在工作目录创建文件或目录")
            self.assertEqual(list(家目录.iterdir()), [], "help 不得在家目录创建文件或目录")
            self.assertEqual(sorted(p.name for p in 孤立目录.iterdir()), ["it_master.py"], "help 不得创建其他文件")
            # 旧 --help 保持原样：仍由旧 argparse 输出本地别名
            旧帮助 = self.运行(["--help"], 脚本=孤立脚本, cwd=工作目录, env=环境)
            self.assertEqual(旧帮助.returncode, 0)
            self.assertIn("解除阻塞", 旧帮助.stdout)
            self.assertIn(临时别名, 旧帮助.stdout, "旧 --help 仍应保留本地登记别名")


def _C41读请求(conn, 超时=1.0):
    conn.settimeout(超时)
    数据 = b""
    while b"\r\n\r\n" not in 数据 and len(数据) < 8192:
        块 = conn.recv(4096)
        if not 块:
            break
        数据 += 块
    return 数据


def _C41发送(conn, 数据):
    try:
        conn.sendall(数据)
    except OSError:
        pass


def _C41响应(正文=b"", 类型="application/json; charset=utf-8", 状态="HTTP/1.1 200 OK", 额外头=None):
    头们 = []
    if 类型 is not None:
        头们.append(("Content-Type", 类型))
    if 正文 is not None:
        头们.append(("Content-Length", str(len(正文))))
    if 额外头:
        头们.extend(额外头)
    行们 = [状态] + [k + ": " + v for k, v in 头们]
    return ("\r\n".join(行们) + "\r\n\r\n").encode("utf-8") + (正文 or b"")


class C41回环服务:
    def __init__(self, 处理):
        self.监听 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.监听.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.监听.bind(("127.0.0.1", 0))
        self.监听.listen(5)
        self.端口 = self.监听.getsockname()[1]
        self.连接数 = 0
        self.请求们 = []
        self.异常 = []
        self._停 = threading.Event()
        self._处理 = 处理
        self._线程 = threading.Thread(target=self._运行, daemon=True)
        self._线程.start()

    def _运行(self):
        self.监听.settimeout(0.1)
        while not self._停.is_set():
            try:
                conn, _ = self.监听.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            self.连接数 += 1
            try:
                self._处理(conn, self)
            except Exception as e:
                self.异常.append(e)
            finally:
                try:
                    conn.close()
                except OSError:
                    pass

    def 停(self):
        self._停.set()
        try:
            self.监听.close()
        except OSError:
            pass
        self._线程.join(timeout=1.0)


class C41握手探测测试(unittest.TestCase):
    def 起服务(self, 处理):
        服务 = C41回环服务(处理)
        self.addCleanup(服务.停)
        return 服务

    def 单次回复服务(self, 响应数据, 延迟=0.0):
        def 处理(conn, 服务):
            服务.请求们.append(_C41读请求(conn))
            if 延迟:
                time.sleep(延迟)
            _C41发送(conn, 响应数据)
        return self.起服务(处理)

    def 探一次回复(self, 响应数据, 超时=1.0):
        return it_master.探测本机握手(self.单次回复服务(响应数据).端口, 超时秒=超时)

    def test_C41_端口校验与缺失不发请求(self):
        self.assertEqual(it_master.探测本机握手(), {"code": "not_configured", "protocol": None})
        self.assertEqual(it_master.探测本机握手(None), {"code": "not_configured", "protocol": None})
        with mock.patch.object(it_master.socket, "socket", side_effect=AssertionError("不应创建套接字")):
            for 端口 in (True, False, 0, -1, 65536, 3080.0, "3080", [], object()):
                结果 = it_master.探测本机握手(端口)
                self.assertEqual(结果, {"code": "invalid_config", "protocol": None}, repr(端口))
                self.assertEqual(set(结果.keys()), {"code", "protocol"})
            for 超时 in (0, -1, True, "3", float("inf"), float("nan")):
                结果 = it_master.探测本机握手(3080, 超时秒=超时)
                self.assertEqual(结果, {"code": "invalid_config", "protocol": None}, repr(超时))

    def test_C41_成功请求格式与单次连接(self):
        正文 = b'{"service":"dsh-waybill","protocol":1}'
        服务 = self.单次回复服务(_C41响应(正文))
        with contextlib.redirect_stdout(io.StringIO()) as 标准输出, contextlib.redirect_stderr(io.StringIO()) as 错误输出:
            结果 = it_master.探测本机握手(服务.端口, 超时秒=1.0)
        self.assertEqual(结果, {"code": "ok", "protocol": 1})
        self.assertEqual(set(结果.keys()), {"code", "protocol"})
        self.assertEqual(服务.连接数, 1)
        self.assertEqual(len(服务.请求们), 1)
        请求 = 服务.请求们[0]
        self.assertTrue(请求.startswith(b"GET /api/waybill/handshake HTTP/1.1\r\n"))
        self.assertIn(b"Host: 127.0.0.1:" + str(服务.端口).encode() + b"\r\n", 请求)
        self.assertIn(b"\r\n\r\n", 请求)
        self.assertEqual(请求.split(b"\r\n\r\n", 1)[1], b"", "必须无正文")
        小写 = 请求.lower()
        for 禁词 in (b"authorization", b"cookie", b"proxy", b"forwarded", b"x-access", b"x-session"):
            self.assertNotIn(禁词, 小写)
        self.assertEqual(服务.异常, [])
        self.assertEqual(标准输出.getvalue(), "")
        self.assertEqual(错误输出.getvalue(), "")

    def test_C41_401与403返回拒绝(self):
        for 状态 in ("401 Unauthorized", "403 Forbidden"):
            服务 = self.单次回复服务(_C41响应(b"denied", 类型="text/plain", 状态="HTTP/1.1 " + 状态))
            结果 = it_master.探测本机握手(服务.端口, 超时秒=1.0)
            self.assertEqual(结果, {"code": "denied", "protocol": None})
            self.assertEqual(服务.连接数, 1)
            self.assertEqual(len(服务.请求们), 1)

    def test_C41_跳转不跟随且其他状态为异常响应(self):
        目标 = self.起服务(lambda conn, 服务: 服务.请求们.append(_C41读请求(conn)))
        跳转正文 = _C41响应(b"", 类型=None, 状态="HTTP/1.1 302 Found",
                         额外头=[("Location", "http://127.0.0.1:" + str(目标.端口) + "/api/waybill/handshake")])
        跳转源 = self.单次回复服务(跳转正文)
        结果 = it_master.探测本机握手(跳转源.端口, 超时秒=1.0)
        self.assertEqual(结果, {"code": "invalid_response", "protocol": None})
        self.assertEqual(跳转源.连接数, 1)
        self.assertEqual(目标.连接数, 0, "禁止跟随重定向")
        for 状态行 in ("HTTP/1.1 204 No Content", "HTTP/1.1 500 Internal Server Error", "HTTP/1.1 404 Not Found"):
            self.assertEqual(self.探一次回复(_C41响应(b"", 类型=None, 状态=状态行)),
                             {"code": "invalid_response", "protocol": None})

    def test_C41_不可达与总超时预算(self):
        空 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        空.bind(("127.0.0.1", 0))
        空端口 = 空.getsockname()[1]
        空.close()
        self.assertEqual(it_master.探测本机握手(空端口, 超时秒=4.0),
                         {"code": "unreachable", "protocol": None})

        def 不回(conn, 服务):
            服务.请求们.append(_C41读请求(conn))
            服务._停.wait(1.5)
        静默 = self.起服务(不回)
        起 = time.monotonic()
        结果 = it_master.探测本机握手(静默.端口, 超时秒=0.25)
        耗时 = time.monotonic() - 起
        self.assertEqual(结果, {"code": "timeout", "protocol": None})
        self.assertLess(耗时, 0.75)
        self.assertEqual(静默.连接数, 1)

        def 慢速分段(conn, 服务):
            服务.请求们.append(_C41读请求(conn))
            _C41发送(conn, b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n")
            for _ in range(30):
                if 服务._停.is_set():
                    break
                服务._停.wait(0.05)
                _C41发送(conn, b" ")
        慢 = self.起服务(慢速分段)
        起 = time.monotonic()
        结果 = it_master.探测本机握手(慢.端口, 超时秒=0.3)
        耗时 = time.monotonic() - 起
        self.assertEqual(结果, {"code": "timeout", "protocol": None})
        self.assertLess(耗时, 0.85, "慢速分段响应不得重置总超时")
        self.assertEqual(慢.连接数, 1)
        self.assertEqual(len(慢.请求们), 1)

    def test_C41_慢响应在预算内仍可成功(self):
        正文 = b'{"service":"dsh-waybill","protocol":1}'
        响应 = _C41响应(正文)
        def 分段(conn, 服务):
            服务.请求们.append(_C41读请求(conn))
            for i in range(0, len(响应), 8):
                if 服务._停.is_set():
                    break
                服务._停.wait(0.02)
                _C41发送(conn, 响应[i:i + 8])
        服务 = self.起服务(分段)
        结果 = it_master.探测本机握手(服务.端口, 超时秒=1.5)
        self.assertEqual(结果, {"code": "ok", "protocol": 1})

    def test_C41_异常响应与协议校验(self):
        合法 = b'{"service":"dsh-waybill","protocol":1}'
        def 响(正文, 类型="application/json; charset=utf-8", 状态="HTTP/1.1 200 OK", 额外头=None):
            return _C41响应(正文, 类型=类型, 状态=状态, 额外头=额外头)
        异常们 = [
            ("非JSON类型", 响(合法, 类型="text/plain")),
            ("非UTF8字符集", 响(合法, 类型="application/json; charset=iso-8859-1")),
            ("缺少类型", _C41响应(合法, 类型=None)),
            ("错误服务名", 响(b'{"service":"other","protocol":1}')),
            ("缺少字段", 响(b'{"service":"dsh-waybill"}')),
            ("额外字段", 响(b'{"service":"dsh-waybill","protocol":1,"extra":true}')),
            ("重复键", 响(b'{"service":"dsh-waybill","service":"dsh-waybill","protocol":1}')),
            ("非法JSON", 响(b"{")),
            ("空正文", 响(b"")),
            ("非法UTF8", 响(b"\xff\xfe")),
            ("协议布尔", 响(b'{"service":"dsh-waybill","protocol":true}')),
            ("协议浮点", 响(b'{"service":"dsh-waybill","protocol":1.0}')),
            ("协议字符串", 响(b'{"service":"dsh-waybill","protocol":"1"}')),
            ("协议零", 响(b'{"service":"dsh-waybill","protocol":0}')),
            ("协议负数", 响(b'{"service":"dsh-waybill","protocol":-1}')),
            ("畸形状态行", b"NOTHTTP 200 OK\r\n\r\n"),
            ("空连接", b""),
            ("响应头超限", b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Pad: " + b"a" * 9000 + b"\r\n\r\n{}"),
            ("截断正文", b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{\""),
            ("超限声明", b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1025\r\n\r\n{}"),
        ]
        for 名称, 响应 in 异常们:
            结果 = self.探一次回复(响应)
            self.assertEqual(结果, {"code": "invalid_response", "protocol": None}, 名称)
        # 重复 Content-Length、超限正文、无长度超限、分块超限
        for 名称, 响应 in [
            ("重复头", b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{}"),
            ("超限正文", _C41响应(合法 + b" " * 1024)),
            ("无长度超限", b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" + 合法 + b" " * 1024),
            ("分块超限", b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n401\r\n" + b" " * 1025 + b"\r\n0\r\n\r\n"),
        ]:
            self.assertEqual(self.探一次回复(响应), {"code": "invalid_response", "protocol": None}, 名称)

    def test_C41_协议不兼容与边界成功(self):
        响应 = _C41响应(b'{"service":"dsh-waybill","protocol":2}')
        self.assertEqual(self.探一次回复(响应), {"code": "incompatible", "protocol": 2})
        响应99 = _C41响应(b'{"service":"dsh-waybill","protocol":99}')
        self.assertEqual(self.探一次回复(响应99), {"code": "incompatible", "protocol": 99})
        基础 = b'{"service":"dsh-waybill","protocol":1}'
        填充 = b" " * (1024 - len(基础)) + 基础
        self.assertEqual(len(填充), 1024)
        self.assertEqual(self.探一次回复(_C41响应(填充)), {"code": "ok", "protocol": 1})
        填充超 = b" " * (1025 - len(基础)) + 基础
        self.assertEqual(len(填充超), 1025)
        self.assertEqual(self.探一次回复(_C41响应(填充超)), {"code": "invalid_response", "protocol": None})
        # 合法分块响应
        分块 = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n"
                + hex(len(基础))[2:].encode() + b"\r\n" + 基础 + b"\r\n0\r\n\r\n")
        self.assertEqual(self.探一次回复(分块), {"code": "ok", "protocol": 1})

    def test_C41_不完整拒绝与不支持的编码不能采信(self):
        正文 = b'{"service":"dsh-waybill","protocol":1}'
        分块 = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n"
                + b"%x\r\n" % len(正文) + 正文 + b"\r\n0\r\n")
        for 名称, 数据 in [
            ("截断状态", b"HTTP/1.1 403 Forbidden\r\n"),
            ("截断拒绝正文", b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 3\r\n\r\nx"),
            ("编码不符", _C41响应(正文, 额外头=[("Content-Encoding", "gzip")])),
            ("字符集未闭合", _C41响应(正文, 类型='application/json; charset="UTF-8')),
            ("分块尾行无效", 分块 + b"NOT-A-FIELD\r\n\r\n"),
            ("缺分块结束符", 分块),
        ]:
            with self.subTest(名称):
                self.assertEqual(self.探一次回复(数据), {"code": "invalid_response", "protocol": None})

    def test_C41_不读取代理环境且单次失败不重试(self):
        服务 = self.单次回复服务(_C41响应(b"", 类型=None, 状态="HTTP/1.1 500 Internal Server Error"))
        代理 = self.单次回复服务(_C41响应(b'{"service":"dsh-waybill","protocol":1}'))
        地址 = f"http://127.0.0.1:{代理.端口}"
        # 仅修改子进程副本。Windows 上清空再恢复 os.environ 会丢失空值变量。
        环境 = {k: v for k, v in os.environ.items()
              if k.lower() not in ("http_proxy", "https_proxy", "all_proxy", "no_proxy")}
        环境.update(http_proxy=地址, https_proxy=地址, all_proxy=地址, no_proxy="")
        结果 = subprocess.run(
            [sys.executable, "-I", "-B", "-c",
             "import json,sys; sys.path.insert(0,sys.argv[1]); import it_master; "
             "print(json.dumps(it_master.探测本机握手(int(sys.argv[2]),1.0)))",
             str(仓库根 / "client"), str(服务.端口)],
            capture_output=True, text=True, env=环境, timeout=8, check=True,
        )
        self.assertEqual(结果.stderr, "")
        self.assertEqual(json.loads(结果.stdout), {"code": "invalid_response", "protocol": None})
        self.assertEqual(代理.连接数, 0)
        self.assertEqual(服务.连接数, 1, "失败不得重试")
        self.assertEqual(len(服务.请求们), 1)
        self.assertEqual(服务.异常, [])

class C42公开握手测试(unittest.TestCase):
    def setUp(self):
        临时 = tempfile.TemporaryDirectory()
        self.addCleanup(临时.cleanup)
        self.目录 = Path(临时.name)
        self.脚本 = self.目录 / "配套 客户端.py"
        源 = (仓库根 / "client" / "it_master.py").read_text(encoding="utf-8")
        self.脚本.write_text(源.replace("队列表 = {", '队列表 = {"SECRET_ALIAS": Path("SECRET_QUEUE"),', 1),
                             encoding="utf-8")

    def 运行(self, 端口=None, 参数=("handshake", "--json")):
        环境 = {k: v for k, v in os.environ.items() if k.upper() != "DSH_WAYBILL_PORT"}
        if 端口 is not None:
            环境["DSH_WAYBILL_PORT"] = str(端口)
        进程 = subprocess.run([sys.executable, "-I", "-B", str(self.脚本), *参数],
                            cwd=self.目录, env=环境, capture_output=True, text=True,
                            encoding="utf-8", timeout=8)
        self.assertEqual(进程.stderr, "")
        self.assertEqual(len(进程.stdout.splitlines()), 1)
        self.assertNotIn("SECRET", 进程.stdout)
        self.assertNotIn(str(self.目录), 进程.stdout)
        self.assertEqual(list(self.目录.iterdir()), [self.脚本])
        return 进程.returncode, json.loads(进程.stdout)

    def test_C42_参数配置错误和离线帮助不探测(self):
        服务 = C41回环服务(lambda conn, s: s.请求们.append(_C41读请求(conn)))
        self.addCleanup(服务.停)
        for 参数 in [("help", "--json"), ("help", "handshake", "--json")]:
            退出, 数据 = self.运行(服务.端口, 参数)
            self.assertEqual(退出, 0)
            self.assertFalse(数据["hostChecked"])
            self.assertTrue(数据["handshakeAvailable"])
        for 参数 in [(), ("--json", "--json"), ("--json", "--目标", "SECRET"),
                    ("--port", str(服务.端口)), ("--help",), ("--队列", "SECRET")]:
            退出, 数据 = self.运行(服务.端口, ("handshake", *参数))
            self.assertEqual((退出, 数据["code"]), (2, "invalid_argument"))
        for 端口 in (None, "", "0", "65536", "080", "+80", " 80", "８０", "SECRET", "80\n",
                    f"http://127.0.0.1:{服务.端口}"):
            退出, 数据 = self.运行(端口)
            self.assertEqual((退出, 数据["code"]), (2, "invalid_config" if 端口 else "not_configured"))
            self.assertIsNone(数据["hostReachable"])
            self.assertIsNone(数据["compatible"])
        self.assertEqual(服务.连接数, 0)

    def test_C42_真实进程只发一条请求且区分结果(self):
        for 响应, 代码, 版本, 可达, 兼容 in [
            (_C41响应(b'{"service":"dsh-waybill","protocol":1}'), "ok", 1, True, True),
            (_C41响应(b'{"service":"dsh-waybill","protocol":2}'), "incompatible", 2, True, False),
            (_C41响应(b"SECRET", 状态="HTTP/1.1 401 Unauthorized"), "denied", None, None, None),
            (_C41响应(b"SECRET"), "invalid_response", None, None, None),
        ]:
            def 响应器(conn, s, 数据=响应):
                s.请求们.append(_C41读请求(conn))
                _C41发送(conn, 数据)
            服务 = C41回环服务(响应器)
            self.addCleanup(服务.停)
            退出, 数据 = self.运行(服务.端口)
            self.assertEqual(服务.连接数, 1)
            self.assertEqual(服务.请求们, [
                f"GET /api/waybill/handshake HTTP/1.1\r\nHost: 127.0.0.1:{服务.端口}\r\nConnection: close\r\n\r\n".encode()
            ])
            self.assertEqual(退出, 0 if 代码 == "ok" else 1)
            self.assertEqual(数据["code"], 代码)
            self.assertEqual(数据["ok"], 代码 == "ok")
            self.assertTrue(数据["clientReady"])
            self.assertIs(数据["hostReachable"], 可达)
            self.assertIs(数据["compatible"], 兼容)
            self.assertEqual(数据["protocol"], 版本)
            self.assertNotIn(str(服务.端口), json.dumps(数据))

    def test_C42_连接失败与超时不能推断兼容性(self):
        for 代码, 可达 in (("timeout", None), ("unreachable", False)):
            输出 = io.StringIO()
            with mock.patch.object(it_master.os, "environ", {"DSH_WAYBILL_PORT": "12345"}), \
                    mock.patch.object(it_master, "探测本机握手", return_value={"code": 代码, "protocol": None}) as 探测, \
                    contextlib.redirect_stdout(输出):
                self.assertEqual(it_master._公开握手入口(["--json"]), 1)
            探测.assert_called_once_with(12345)
            数据 = json.loads(输出.getvalue())
            self.assertEqual(数据["code"], 代码)
            self.assertIs(数据["hostReachable"], 可达)
            self.assertIsNone(数据["compatible"])


class D19绑定管道测试(unittest.TestCase):
    客户 = "11111111-1111-4111-8111-111111111111"
    申请 = "22222222-2222-4222-8222-222222222222"
    码 = "a" * 22 + "." + "b" * 32
    密钥 = "c" * 43
    升级头 = b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: waybill-client-v1\r\nCache-Control: no-store\r\n\r\n"

    def 运行(self, 服务, 输入, *参数):
        结果 = subprocess.run([sys.executable, "-I", "-B", it_master.__file__, "binding-session", "--json", *参数],
                            env={**os.environ, "DSH_WAYBILL_PORT": str(服务.端口)}, timeout=12,
                            input=输入, capture_output=True)
        self.assertEqual(结果.stderr, b"")
        for s in (self.码, self.密钥, "credential", "private"):
            self.assertNotIn(s.encode(), 结果.stdout)
        return 结果.returncode, [json.loads(x) for x in 结果.stdout.splitlines()]

    def 服务(self, 应答):
        def 处理(conn, 服务):
            conn.settimeout(4)
            服务.请求们.append(_C41读请求(conn))
            if isinstance(应答, bytes):
                conn.sendall(应答)
                return
            with conn.makefile("rb") as f:
                def 写(x):
                    conn.sendall(json.dumps(x).encode() + b"\n")
                conn.sendall(self.升级头)
                写(dict(credential=self.密钥, clientId=self.客户, expiresAt=2000000000000))
                for x in [{"state": "ready"}, *应答]:
                    line = f.readline()
                    if not line:
                        return
                    服务.请求们.append(json.loads(line))
                    if x is None:
                        return
                    写(x)
        s = C41回环服务(处理)
        self.addCleanup(s.停)
        return s

    def test_D19_受控管道逐条提交和查询_密钥仅用于本连接(self):
        消息 = [{"op": "apply", "code": self.码}, {"op": "status", "requestId": self.申请}, {"op": "logout"}]
        答复 = [dict(state="pending", requestId=self.申请, confirmBy=2000000000000),
              dict(state="approved", actions=["status"], expiresAt=2000000000000), dict(state="closed")]
        s = self.服务(答复)
        rc, 输出 = self.运行(s, b"".join(json.dumps(x).encode() + b"\n" for x in 消息))
        self.assertEqual(rc, 0)
        self.assertEqual(输出, [dict(state="ready", clientId=self.客户, expiresAt=2000000000000), *答复])
        self.assertEqual(s.连接数, 1)
        self.assertEqual(s.异常, [])
        self.assertEqual(s.请求们[0], (f"GET /api/waybill/client HTTP/1.1\r\nHost: 127.0.0.1:{s.端口}\r\n"
                                    "Connection: Upgrade\r\nUpgrade: waybill-client-v1\r\n\r\n").encode())
        self.assertEqual(s.请求们[1:], [dict(x, credential=self.密钥) for x in [{"op": "ready"}, *消息]])

    def test_D20_派单管道保留正文和编号_区分任务与传输失败(self):
        import base64
        查 = dict(op="task", requestId=self.申请, taskId=self.客户)
        正文 = "private\n🚀" + "中" * 5457 + "a"
        self.assertEqual(len(正文.encode()), 16384)
        派 = dict(查, op="dispatch", text=正文)
        答复 = [dict(state=state, taskId=self.客户) for state in
              ("accepted", "running", "completed", "failed", "interrupted", "timeout", "expired_unclaimed", "needs_review", "not_sent")]
        s = self.服务(答复)
        rc, 输出 = self.运行(s, json.dumps(派, ensure_ascii=False).encode() + b"\n" +
                         (json.dumps(查).encode() + b"\n") * (len(答复) - 1))
        self.assertEqual(rc, 0)
        self.assertEqual(输出[1:], 答复)
        self.assertEqual(s.请求们[2], dict(查, op="dispatch", credential=self.密钥,
                                       body=base64.urlsafe_b64encode(正文.encode()).decode().rstrip("=")))
        self.assertEqual(s.请求们[3:], [dict(查, credential=self.密钥)] * (len(答复) - 1))

    def test_D71_原号派单及查询到期均能继续使用连接(self):
        查 = dict(op="task", requestId=self.申请, taskId=self.客户)
        派 = dict(查, op="dispatch", text="private")
        for 状态 in ("timeout", "expired_unclaimed"):
            答复 = [dict(state=状态, taskId=self.客户)] * 2 + [dict(state="closed")]
            服务 = self.服务(答复)
            码, 输出 = self.运行(服务, b"".join(json.dumps(x).encode() + b"\n" for x in [派, 查, dict(op="logout")]))
            self.assertEqual((码, 输出[1:]), (0, 答复))
            self.assertEqual(服务.连接数, 1)

    def test_RC6_等待不取答复_显式读取才输出中文(self):
        查 = dict(op="status", requestId=self.申请)
        读 = dict(查, op="reply", taskId=self.客户)
        短 = dict(state="completed", taskId=self.客户)
        批准 = dict(state="approved", actions=["dispatch", "status", "reply"], expiresAt=2000000000000)
        def 页(text, offset, more):
            data = text.encode()
            return dict(短, offset=offset, nextOffset=offset + len(data), more=more, truncated=True,
                        body=base64.urlsafe_b64encode(data).decode().rstrip("="))
        首段 = "中" * 682
        页们 = [页(首段, 0, True), 页("🚀\n完成", 2046, False)]
        服务 = self.服务([批准, 短, *页们, dict(state="unavailable")])
        命令们 = [查, dict(读, op="wait", waitSeconds=90), 读, dict(读, offset=2046, limit=8192), 读]
        rc, 输出 = self.运行(服务, b"".join(json.dumps(x).encode() + b"\n" for x in 命令们))
        self.assertEqual(rc, 0)
        self.assertEqual(输出[1:3], [批准, 短])
        for i, text in enumerate([首段, "🚀\n完成"]):
            del 页们[i]["body"]
            self.assertEqual(输出[3 + i], dict(页们[i], text=text))
        self.assertEqual(输出[-1], dict(state="unavailable"))
        命令们[2] = 命令们[4] = dict(读, offset=0, limit=2048)
        self.assertEqual(服务.请求们[2:], [dict(x, credential=self.密钥) for x in 命令们])

    def test_RC6_显式答复管道使用紧凑的UTF8单行(self):
        with mock.patch.object(it_master.sys, "stdout", buffer=io.BytesIO()) as 输出:
            it_master._绑定输出(text="中文🚀\n下一行")
            self.assertEqual(输出.buffer.getvalue(), '{"text":"中文🚀\\n下一行"}\n'.encode("utf-8"))

    def test_RC6_拒绝答复错配及多余字段(self):
        读 = dict(op="reply", requestId=self.申请, taskId=self.客户, offset=0, limit=4)
        for 扰动 in (dict(offset=True), dict(offset=65536), dict(offset=-1), dict(offset=0.1),
                   dict(limit=3), dict(limit=8193), dict(limit=True), dict(scopeKind="session"), dict(taskId=None)):
            with self.assertRaises(ValueError):
                it_master._绑定命令(json.dumps(dict(读, **扰动)).encode() + b"\n")
        页 = dict(state="completed", taskId=self.客户, body="YQ", offset=0, nextOffset=1, more=False, truncated=False)
        for 扰动 in (dict(taskId=self.申请), dict(offset=False), dict(offset=1), dict(nextOffset=0),
                   dict(nextOffset=True), dict(body="YQ="), dict(body="YR"), dict(body="_w"), dict(body=""),
                   dict(body="YWJjZGU", nextOffset=5), dict(more=1), dict(truncated=None), dict(log="private"),
                   dict(state="failed")):
            with self.assertRaises(ValueError):
                it_master._绑定结果(读, dict(页, **扰动))
        for op in ["dispatch", "task", "wait", "result", "evidence"]:
            with self.assertRaises(ValueError):
                it_master._绑定结果(dict(读, op=op, part="full", ref=self.申请), 页)
        with self.assertRaises(ValueError):
            it_master._绑定结果(dict(op="status"), dict(state="approved", expiresAt=2000000000000,
                                                     actions=["dispatch", "status", "reply", "result"]))

    def test_D8_长页完整性与旧帧限制(self):
        data = ("中文🚀" * 1024).encode()
        命令 = dict(op="evidence", requestId=self.申请, taskId=self.客户, ref=self.申请, part="full")
        页 = dict(state="page", taskId=self.客户, ref=self.申请, part="full", offset=0, total=len(data),
                 bytes=len(data), sha256=hashlib.sha256(data).hexdigest(), chunkSha256=hashlib.sha256(data).hexdigest(), data=base64.b64encode(data).decode(),
                 truncated=False, next=None)
        服务 = self.服务([页])
        rc, 输出 = self.运行(服务, json.dumps(命令).encode() + b"\n")
        self.assertEqual((rc, 输出[-1]), (0, 页))
        实发 = 服务.请求们[-1]
        self.assertEqual((实发["offset"], 实发["limit"]), (0, 11264))
        for 变更 in [dict(chunkSha256="0"*64), dict(offset=True), dict(bytes=0), dict(next=1), dict(sha256="0"*64), dict(part="patch"),
                   dict(ref=self.客户), dict(data="abc"), dict(private="x"), dict(taskId=self.申请), dict(total=True)]:
            with self.assertRaises(ValueError):
                it_master._绑定结果(实发, dict(页, **变更))
        for 变更 in [dict(limit=11265), dict(offset=False), dict(file=0), dict(part="file", file=-1),
                   dict(part="../"), dict(path="x"), dict(ref="x"), dict(limit=1.5)]:
            with self.assertRaises(ValueError):
                it_master._绑定命令(json.dumps(dict(命令, **变更)).encode() + b"\n")
        for op in ("task", "result"):
            旧 = dict(op=op, requestId=self.申请, taskId=self.客户)
            rc, 输出 = self.运行(self.服务([页]), json.dumps(旧).encode() + b"\n")
            self.assertEqual((rc, 输出[-1]), (1, {"state": "failed"}))

    def test_D8_摘要拒绝夹带正文和无依据通过(self):
        cmd = dict(op="result", requestId=self.申请, taskId=self.客户)
        d = dict(ref=self.申请, generation=1, sha256="0"*64, bytes=180, complete=True, truncated=False, gaps=[],
                 dirtyBaseline=False, patchBytes=20, commits=0, untracked=0, files=1, added=1, deleted=1,
                 tests=dict(source="unknown", first="unknown", retest="unknown", failureAvailable=False), decision=None)
        答 = dict(taskId=self.客户, state="completed", cleanup="released", delivery=d)
        self.assertEqual(it_master._绑定结果(cmd, 答), 答)
        for 变更 in [dict(generation=True), dict(generation=2), dict(log="private"), dict(bytes=-1),
                   dict(tests=dict(d["tests"], first="passed")), dict(complete=False), dict(truncated=True)]:
            with self.assertRaises(ValueError):
                it_master._绑定结果(cmd, dict(答, delivery=dict(d, **变更)))
        for state, cleanup in [("needs_review", "needs_review"), ("running", "pending"),
                               ("expired_unclaimed", "unclaimed"), ("not_sent", "not_sent")]:
            无 = dict(答, state=state, cleanup=cleanup, delivery=None)
            self.assertEqual(it_master._绑定结果(cmd, 无), 无)
            with self.assertRaises(ValueError):
                it_master._绑定结果(cmd, dict(无, delivery=d))

        截断 = dict(答, state="needs_review", cleanup="needs_review", delivery=None,
                  observation=dict(patchBytes=2100000, gaps=["truncated"], truncated=True))
        self.assertEqual(it_master._绑定结果(cmd, 截断), 截断)
        with self.assertRaises(ValueError):
            it_master._绑定结果(cmd, dict(截断, delivery=d))

    def test_D72_等待截止后用同号续取(self):
        等 = dict(op="wait", requestId=self.申请, taskId=self.客户)
        答 = [dict(state="wait_elapsed", taskId=self.客户, progress="running", canResume=True),
             dict(state="timeout", taskId=self.客户), dict(state="closed")]
        服务 = self.服务(答)
        输入 = [等, dict(等, waitSeconds=28800), dict(op="logout")]
        rc, 输出 = self.运行(服务, b"".join(json.dumps(x).encode() + b"\n" for x in 输入))
        self.assertEqual((rc, 输出[1:]), (0, 答))
        self.assertEqual([x["op"] for x in 服务.请求们[1:]], ["ready", "wait", "wait", "logout"])
        self.assertEqual([x["waitSeconds"] for x in 服务.请求们[2:4]], [900, 28800])

    def test_D72_等待白名单拒绝非法请求和错配回执(self):
        等 = dict(op="wait", requestId=self.申请, taskId=self.客户)
        for n in [0, 899, 900, 901, 1199, 1200, 1201, 4340, 28800]:
            x = dict(等, waitSeconds=n)
            self.assertEqual(it_master._绑定命令(json.dumps(x).encode() + b"\n"), x)
        for n in [True, 0.5, -1, "1", None, 28801]:
            with self.assertRaises(ValueError):
                it_master._绑定命令(json.dumps(dict(等, waitSeconds=n)).encode() + b"\n")
        进度 = dict(state="wait_elapsed", taskId=self.客户, progress="accepted", canResume=True)
        for x in [dict(进度, taskId=self.申请), dict(进度, progress="completed"), dict(进度, log="private"),
                  dict(进度, canResume=1), dict(state="running", taskId=self.客户)]:
            with self.assertRaises(ValueError):
                it_master._绑定结果(等, x)

    def test_D20_非法任务不发送(self):
        派 = dict(op="dispatch", requestId=self.申请, taskId=self.客户, text="private")
        for x in (dict(派, text="\0"), dict(派, text=" "), dict(派, text="中" * 5462),
                  dict(派, branch="main"), dict(派, taskId=123), dict(派, op="task")):
            s = self.服务([{"state": "unavailable"}])
            rc, 输出 = self.运行(s, json.dumps(x).encode() + b"\n")
            self.assertEqual((rc, 输出[-1], len(s.请求们)), (1, {"state": "failed"}, 2))

    def test_D20_回执丢失错号或多余字段停止且不补投(self):
        派 = dict(op="dispatch", requestId=self.申请, taskId=self.客户, text="private")
        for x in (dict(state="completed", taskId=self.申请), dict(state="completed", taskId=self.客户, log="private"),
                  dict(state="accepted"), None):
            s = self.服务([x])
            rc, 输出 = self.运行(s, (json.dumps(派).encode() + b"\n") * 2)
            self.assertEqual((rc, 输出[-1], s.连接数, len(s.请求们)), (1, {"state": "failed"}, 1, 3))

    def test_D19_命令行不接收绑定码_不发起连接(self):
        s = self.服务([])
        # 用无敏感含义的占位参数检查分流，不将绑定码放入子进程参数。
        self.assertEqual(self.运行(s, b"", "--code", "private"), (2, [{"state": "invalid_config"}]))
        self.assertEqual(s.连接数, 0)

    def test_D19_不跟随重定向或接受错误协议(self):
        for 原文 in (b"HTTP/1.1 302 Found\r\nLocation: /private\r\n\r\n",
                     self.升级头.replace(b"waybill-client-v1", b"websocket"),
                     self.升级头 + b'{"clientId":"private"}\n'):
            s = self.服务(原文)
            self.assertEqual(self.运行(s, b""), (1, [{"state": "failed"}]))
            self.assertEqual(s.连接数, 1)

    def test_D19_拒绝重复键_过长输入_命令注入_不自动重试(self):
        for 输入 in (b'{"op":"apply","op":"logout"}\n', b"x" * 513, b'{"op":"logout","sessionId":"private"}\n',
                     b'{"op":"dispatch"}\n', b'{"op":"apply","code":"private"}\n'):
            s = self.服务([{"state": "closed"}])
            rc, 输出 = self.运行(s, 输入)
            self.assertEqual(rc, 1)
            self.assertEqual(输出[-1], {"state": "failed"})
            self.assertEqual(len(s.请求们), 2)
            self.assertEqual(s.连接数, 1)

    def test_D19_返回未知字段或未核准权限时不透传(self):
        for 内容 in [dict(state="approved", actions=["interrupt"], expiresAt=1),
                   dict(state="rejected", reason="private"), dict(state="pending", confirmBy=True)]:
            s = self.服务([内容])
            rc, 输出 = self.运行(s, json.dumps(dict(op="status", requestId=self.申请)).encode() + b"\n")
            self.assertEqual(rc, 1)
            self.assertEqual(输出[-1], {"state": "failed"})


@unittest.skipUnless(sys.platform == "win32", "Windows 当前用户 DPAPI")
class D21分次客户端测试(unittest.TestCase):
    客户 = "11111111-1111-4111-8111-111111111111"
    其他 = "22222222-2222-4222-8222-222222222222"
    密钥 = "a" * 43

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.目录 = Path(temp.name).resolve()
        self.文件 = self.目录 / (self.客户 + ".dpapi")
        self.代次 = self.其他
        self.服务 = C41回环服务(self.处理)
        self.addCleanup(self.服务.停)

    def 处理(self, conn, 服务):
        conn.settimeout(4)
        头 = _C41读请求(conn)
        登记 = b"Upgrade: waybill-open-v1\r\n" in 头
        协议 = b"waybill-open-v1" if 登记 else b"waybill-call-v1"
        欢迎 = dict(instanceId=self.代次)
        if 登记:
            欢迎.update(clientId=self.客户, credential=self.密钥, expiresAt=4102444800000)
        conn.sendall(b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + 协议 +
                     b"\r\nCache-Control: no-store\r\n\r\n" + json.dumps(欢迎).encode() + b"\n")
        with conn.makefile("rb") as f:
            raw = f.readline()
            if not raw:
                return
            x = json.loads(raw)
            服务.请求们.append(x)
            if not 登记 and hasattr(self, "返回"):
                回执 = self.返回(x) if callable(self.返回) else self.返回
                if 回执 is not None:
                    conn.sendall(json.dumps(回执).encode() + b"\n")
                return
            if x["op"] == "status":
                return  # 模拟回执丢失
            conn.sendall(b'{"state":"ready"}\n' if 登记 else b'{"state":"closed"}\n')

    def 运行(self, 命令=None, 编号=None, 目录=None, 端口=None):
        args = ["binding-open", "--json"] if 命令 is None else ["binding-call", "--json", 编号 or self.客户]
        env = dict(os.environ, DSH_WAYBILL_PORT=str(端口 or self.服务.端口),
                   DSH_WAYBILL_PROFILE=str(目录 if 目录 is not None else self.目录))
        r = subprocess.run([sys.executable, "-I", "-B", it_master.__file__, *args], env=env,
                           input=json.dumps(命令).encode() + b"\n" if 命令 else b"", capture_output=True, timeout=12)
        self.assertEqual(r.stderr, b"")
        self.assertNotIn(self.密钥.encode(), r.stdout)
        self.assertNotIn(b"credential", r.stdout)
        self.assertNotIn(str(self.目录).encode(), r.stdout)
        return r.returncode, json.loads(r.stdout)["state"]

    def 新入口(self, 参数, 输入=b"", 退出=0, **替换):
        env = dict(os.environ, DSH_WAYBILL_PORT=str(self.服务.端口), DSH_WAYBILL_PROFILE=str(self.目录),
                   DSH_WAYBILL_CLIENT=str(Path(it_master.__file__).resolve()))
        env.update(替换)
        r = subprocess.run([sys.executable, "-I", "-B", it_master.__file__, *参数], env=env,
                           input=输入, capture_output=True, timeout=12)
        self.assertEqual(r.returncode, 退出)
        self.assertEqual(r.stderr, b"")
        for 词 in (self.密钥, self.样本码, "credential", "SECRET", str(self.目录)):
            self.assertNotIn(词.encode(), r.stdout)
        return json.loads(r.stdout)

    样本码 = "b" * 22 + "." + "Z" * 32

    def 申请(self, 输入, 退出=0, **替换):
        return self.新入口(["apply", "--json", self.客户], 输入, 退出, **替换)

    def test_接入02_整段标准指令和单行提交必须核实本人(self):
        self.assertTrue(it_master._公开帮助对象(None)["applyAvailable"])
        self.assertEqual(self.运行(), (0, "ready"))
        原件 = self.文件.read_bytes()
        脚本 = Path(it_master.__file__).parents[1] / "lib" / "client.js"
        if 脚本.exists():
            面板 = 脚本.read_text(encoding="utf8")
            self.assertIn(it_master._申请开头 + "\\n", 面板)
            self.assertIn("\\n" + it_master._申请结尾, 面板)
        self.返回 = dict(state="pending", requestId=self.其他, confirmBy=4102444800000)
        中 = json.dumps(dict(op="apply", code=self.样本码))
        整 = "\r\n".join([it_master._申请开头, 中, it_master._申请结尾, ""])
        d = self.申请(整.encode())
        self.assertEqual((d["state"], d["clientId"], d["requestId"]), ("pending", self.客户, self.其他))
        self.assertEqual(self.服务.请求们[-1], dict(op="apply", code=self.样本码, credential=self.密钥, clientId=self.客户))
        self.返回 = dict(state="unavailable")
        self.assertEqual(self.申请(中.encode(), 1)["state"], "unavailable")
        self.assertEqual(self.服务.连接数, 3)
        self.assertEqual(self.文件.read_bytes(), 原件)

    def test_接入02_不从夹杂内容提取_错入口或非管道未提交(self):
        一行 = json.dumps(dict(op="apply", code=self.样本码)).encode()
        self.assertEqual(self.申请(一行, 2)["state"], "not_submitted")
        self.assertEqual(self.运行(), (0, "ready"))
        for x in (b"", b"SECRET\n" + 一行, 一行 + b"\n" + 一行, b'{"op":"logout"}', b"\xff",
                  一行.replace(b".", b"\\."), b" " * 2048 + 一行, 一行 + b"\nSECRET",
                  b'{"op":"logout","op":"apply","code":"' + self.样本码.encode() + b'"}'):
            self.assertEqual(self.申请(x, 2)["state"], "not_submitted")
        self.assertEqual(self.申请(一行, 2, DSH_WAYBILL_CLIENT="SECRET")["state"], "not_submitted")
        with mock.patch.object(it_master, "_管道输入", return_value=False), \
                mock.patch.object(it_master, "_核对当前脚本", return_value="matched"), \
                mock.patch.object(it_master, "_读绑定身份", side_effect=AssertionError), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(it_master._申请入口(["--json", self.客户]), 2)
        self.assertEqual(self.服务.连接数, 1)

    def test_接入02_区分发送前后断线_无自动重试(self):
        self.assertEqual(self.运行(), (0, "ready"))
        一行 = json.dumps(dict(op="apply", code=self.样本码)).encode()
        self.代次 = self.客户
        self.assertEqual(self.申请(一行, 2)["state"], "not_submitted")
        self.assertEqual(len(self.服务.请求们), 1)
        self.代次 = self.其他
        for 回执 in (None, {"state": "pending", "code": self.样本码}, {"state": "closed"}):
            self.返回 = 回执
            d = self.申请(一行, 1)
            self.assertEqual((d["state"], d["clientId"]), ("unknown", self.客户))
            self.assertNotIn("requestId", d)
        self.assertEqual([x["op"] for x in self.服务.请求们], ["ready", "apply", "apply", "apply"])
        self.assertEqual(self.服务.异常, [])

    def 工作(self, 消息, 退出=0):
        return self.新入口(["work", "--json", self.客户], json.dumps(消息).encode(), 退出)

    def 工作站(self, **行为):
        self.assertTrue(it_master._公开帮助对象(None)["workAvailable"])
        self.assertEqual(self.运行(), (0, "ready"))

        def 回(x):
            if x["op"] in 行为:
                return 行为[x["op"]](x)
            if x["op"] == "status":
                return dict(state="approved", actions=["dispatch", "status", "reply"], expiresAt=4102444800000)
            return dict(state="accepted" if x["op"] == "dispatch" else "completed", taskId=x["taskId"])
        self.返回 = 回
        return dict(op="send", requestId=self.其他, text="SECRET", ref="t01")

    def test_派单01_先留号_默认等待_续等不代读(self):
        def 等(x):
            if x["waitSeconds"] == 900:
                return dict(state="wait_elapsed", taskId=x["taskId"], progress="running", canResume=True)
            return dict(state="completed", taskId=x["taskId"])
        发 = self.工作站(wait=等)
        d = self.工作(发)
        self.assertEqual(d["state"], "wait_elapsed")
        self.assertNotIn("text", d)
        self.assertEqual(self.工作(dict(发, text="另一条"), 1)["state"], "already_recorded")
        self.assertEqual(self.工作(dict(op="resume", ref="t01", waitSeconds=7)),
                         dict(state="completed", taskId=d["taskId"]))
        self.assertEqual([x["op"] for x in self.服务.请求们], ["ready", "status", "dispatch", "wait", "wait"])
        self.assertEqual({x["taskId"] for x in self.服务.请求们[2:]}, {d["taskId"]})
        文件, = self.目录.glob("work-*.wb")
        明文 = json.loads(it_master._保护绑定数据(文件.read_bytes(), True))
        self.assertEqual(set(明文), {"version", "clientId", "instanceId", "ref", "taskId", "requestId"})
        self.assertEqual(明文["taskId"], d["taskId"])

    def test_派单01_等待进程被终止后原短号续等不重复投递(self):
        到达 = threading.Event()
        释放 = threading.Event()

        def 首次等待(x):
            到达.set()
            释放.wait(timeout=8)
            return None

        发 = self.工作站(wait=首次等待)
        env = dict(os.environ, DSH_WAYBILL_PORT=str(self.服务.端口), DSH_WAYBILL_PROFILE=str(self.目录),
                   DSH_WAYBILL_CLIENT=str(Path(it_master.__file__).resolve()))
        with subprocess.Popen([sys.executable, "-I", "-B", it_master.__file__, "work", "--json", self.客户],
                              env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              creationflags=subprocess.CREATE_NO_WINDOW) as p:
            try:
                p.stdin.write(json.dumps(发).encode())
                p.stdin.close()
                self.assertTrue(到达.wait(timeout=6))
                self.assertIsNone(p.poll())
                原号 = self.服务.请求们[-1]["taskId"]
            finally:
                try:
                    if p.poll() is None:
                        p.kill()  # 只终止本用例启动且仍持有句柄的独立 Python 进程
                    p.wait(timeout=5)
                finally:
                    释放.set()
            self.assertEqual(p.stdout.read(), b"")
            self.assertEqual(p.stderr.read(), b"")
        self.返回 = dict(state="completed", taskId=原号)
        self.assertEqual(self.工作(dict(op="resume", ref="t01")), self.返回)
        self.assertEqual([x["op"] for x in self.服务.请求们], ["ready", "status", "dispatch", "wait", "wait"])
        self.assertEqual({x["taskId"] for x in self.服务.请求们[2:]}, {原号})
        self.assertEqual(self.服务.异常, [])

    def test_派单01_并发同号只投一次(self):
        from concurrent.futures import ThreadPoolExecutor
        发 = self.工作站()
        env = dict(os.environ, DSH_WAYBILL_PORT=str(self.服务.端口), DSH_WAYBILL_PROFILE=str(self.目录),
                   DSH_WAYBILL_CLIENT=str(Path(it_master.__file__).resolve()))
        def 启动(_):
            r = subprocess.run([sys.executable, "-I", "-B", it_master.__file__, "work", "--json", self.客户],
                               env=env, input=json.dumps(发).encode(), capture_output=True, timeout=12)
            self.assertFalse(r.stderr)
            return r.returncode, json.loads(r.stdout)["state"]
        with ThreadPoolExecutor(max_workers=3) as pool:
            结果 = list(pool.map(启动, range(3)))
        self.assertEqual(sorted(结果), [(0, "completed"), (1, "already_recorded"), (1, "already_recorded")])
        self.assertEqual([x["op"] for x in self.服务.请求们], ["ready", "status", "dispatch", "wait"])

    def test_派单01_写盘失败或复核前中断不发单(self):
        发 = self.工作站()
        身份 = dict(clientId=self.客户, instanceId=self.其他, expiresAt=4102444800000)
        with mock.patch.object(it_master, "_准备分次", return_value=("1", 身份, self.目录)), \
                mock.patch.object(it_master, "_绑定传输", side_effect=AssertionError), \
                mock.patch.object(sys, "stdin", buffer=io.BytesIO(json.dumps(发).encode())), \
                mock.patch.object(os, "fsync", side_effect=OSError), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(it_master._工作入口(["--json", self.客户]), 2)
            self.assertEqual(json.loads(out.getvalue())["state"], "not_submitted")
        self.assertEqual(self.工作(发, 1)["state"], "already_recorded")
        self.assertEqual(self.服务.连接数, 1)

    def test_派单01_发送后断线与错回执均不补投(self):
        发 = self.工作站(dispatch=lambda x: None)
        self.assertEqual(self.工作(发, 1)["state"], "unknown")
        原号 = self.服务.请求们[-1]["taskId"]
        self.assertEqual(self.工作(dict(op="resume", ref="t01"))["taskId"], 原号)
        self.返回 = dict(state="completed", taskId=self.其他)
        self.assertEqual(self.工作(dict(op="resume", ref="t01"), 1)["state"], "unknown")
        self.assertEqual(self.工作(发, 1)["state"], "already_recorded")
        self.assertEqual(sum(x["op"] == "dispatch" for x in self.服务.请求们), 1)

    def test_派单01_登记错位或记录异常不联网(self):
        发 = self.工作站()
        self.工作(发)
        文件, = self.目录.glob("work-*.wb")
        已有 = self.服务.连接数
        续 = dict(op="resume", ref="t01")
        self.assertEqual(self.工作(dict(续, ref="t02"), 1)["state"], "unknown")
        os.link(文件, self.目录 / "副本")
        self.assertEqual(self.工作(续, 1)["state"], "unknown")
        (self.目录 / "副本").unlink()
        原 = json.loads(it_master._保护绑定数据(文件.read_bytes(), True))
        for k in ("ref", "clientId", "instanceId", "taskId", "version"):
            文件.write_bytes(it_master._保护绑定数据(json.dumps({**原, k: "other"}).encode()))
            self.assertEqual(self.工作(续, 1)["state"], "unknown")
        文件.write_bytes(b"")
        self.assertEqual(self.工作(续, 1)["state"], "unknown")
        self.assertEqual(self.工作(发, 1)["state"], "already_recorded")
        self.assertEqual(self.服务.连接数, 已有)

    def test_派单01_拒绝无效参数及旧项目权限(self):
        发 = self.工作站()
        for 变 in [dict(ref="../"), dict(ref="X"), dict(ref="x:y"), dict(ref="a"*33), dict(text=""),
                  dict(taskId=self.客户), dict(requestId="bad"), dict(waitSeconds=True), dict(waitSeconds=28801),
                  dict(op="read"), dict(op="resume"), dict(op="logout")]:
            self.assertEqual(self.工作(dict(发, **变), 2)["state"], "not_submitted")
        self.assertEqual(self.服务.连接数, 1)
        self.assertEqual(list(self.目录.glob("work-*.wb")), [])
        for i, d in enumerate([dict(state="approved", actions=["dispatch","status"], expiresAt=4102444800000),
                               dict(state="approved", actions=["dispatch","status","reply"], expiresAt=1),
                               dict(state="inactive")]):
            self.返回 = d
            self.assertEqual(self.工作(dict(发, ref=str(i)), 2)["state"], "not_submitted")
        self.assertEqual([x["op"] for x in self.服务.请求们], ["ready", "status", "status", "status"])

    def test_派单01_分页失权不展示半页_截断保留(self):
        发 = self.工作站()
        d = self.工作(发)
        def 页(x):
            if not x["offset"]:
                return dict(state="completed", taskId=x["taskId"], body="YQ", offset=0, nextOffset=1,
                            more=True, truncated=True)
            return dict(state="unavailable")
        self.返回 = 页
        读 = dict(op="read", ref="t01", limit=8193)
        self.assertEqual(self.工作(读), dict(state="unavailable"))
        self.返回 = lambda x: 页(x) if not x["offset"] else dict(state="completed", taskId=x["taskId"], body="Yg",
                                                              offset=1, nextOffset=2, more=False, truncated=False)
        self.assertEqual(self.工作(读, 1)["state"], "unknown")
        self.assertEqual(self.工作(dict(读, limit=4)), dict(state="completed", taskId=d["taskId"], text="a",
                                                        offset=0, nextOffset=1, more=True, truncated=True))

    def test_D21_跨进程登记与注销_凭据无明文且不可覆盖(self):
        self.assertEqual(self.运行(), (0, "ready"))
        data = self.文件.read_bytes()
        self.assertNotIn(self.密钥.encode(), data)
        self.assertEqual(self.运行(), (1, "failed"))
        self.assertEqual(self.文件.read_bytes(), data)
        self.assertEqual(self.运行({"op": "logout"}), (0, "closed"))
        self.assertFalse(self.文件.exists())
        self.assertEqual(self.运行({"op": "logout"}), (1, "failed"))
        self.assertEqual(self.服务.请求们, [dict(op="ready", credential=self.密钥),
                                        dict(op="logout", credential=self.密钥, clientId=self.客户)])
        self.assertEqual(self.服务.异常, [])

    def test_D21_缺目录错号错端口硬链接或损坏拒绝联网(self):
        self.assertEqual(self.运行(目录="."), (1, "failed"))
        self.assertEqual(self.运行(), (0, "ready"))
        注销 = {"op": "logout"}
        self.assertEqual(self.运行(注销, 端口=self.服务.端口 % 65535 + 1), (1, "failed"))
        另一 = self.目录 / (self.其他 + ".dpapi")
        另一.write_bytes(self.文件.read_bytes())
        self.assertEqual(self.运行(注销, self.其他), (1, "failed"))
        os.link(self.文件, self.目录 / "link")
        self.assertEqual(self.运行(注销), (1, "failed"))
        (self.目录 / "link").unlink()
        self.文件.write_bytes(b"broken")
        self.assertEqual(self.运行(注销), (1, "failed"))
        self.assertEqual(self.服务.连接数, 1)

    def test_D21_端口复用不发送凭据_丢回执不重连(self):
        self.assertEqual(self.运行(), (0, "ready"))
        self.代次 = self.客户
        self.assertEqual(self.运行({"op": "logout"}), (1, "failed"))
        self.assertEqual(len(self.服务.请求们), 1)
        self.代次 = self.其他
        self.assertEqual(self.运行(dict(op="status", requestId=self.其他)), (1, "failed"))
        self.assertEqual(self.服务.连接数, 3)
        self.assertTrue(self.文件.exists())
        self.assertEqual(self.服务.异常, [])


class 接入01离线检查(unittest.TestCase):
    编号 = "11111111-1111-4111-8111-111111111111"

    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.根 = Path(t.name).resolve()
        self.脚本 = self.根 / "配套 脚本.py"
        self.脚本.write_bytes(Path(it_master.__file__).read_bytes())
        self.环境 = {k: v for k, v in os.environ.items() if not k.upper().startswith("DSH_")}
        self.环境.update(DSH_WAYBILL_CLIENT=str(self.脚本), DSH_WAYBILL_PORT="46837",
                       DSH_WAYBILL_PROFILE=str(self.根))
        self.文件 = self.根 / (self.编号 + ".dpapi")

    def 执行(self, *参数, 输入=None):
        前 = list(self.根.iterdir())
        r = subprocess.run([sys.executable, "-I", "-B", str(self.脚本), "check", *参数],
                           env=self.环境, cwd=self.根, stdin=输入,
                           input=None if 输入 else b"UNREAD_PRIVATE_DATA\n", capture_output=True, timeout=6)
        self.assertEqual(r.stderr, b"")
        self.assertEqual(len(r.stdout.splitlines()), 1)
        d = json.loads(r.stdout)
        self.assertEqual(list(self.根.iterdir()), 前)
        for 隐私 in ["UNREAD", "SECRET", self.编号, self.根.name, self.脚本.name, "46837", ".dpapi"]:
            self.assertNotIn(隐私, str(d))
        if d["ok"]:
            self.assertEqual(r.returncode, 0)
            self.assertTrue(d["offline"] and d["clientReady"])
            self.assertFalse(d["hostChecked"])
            for k in ("identityReady", "hostReachable", "compatible", "controlledInput"):
                self.assertIsNone(d[k])
            self.assertIsNot(d["canApply"], True)
        else:
            self.assertEqual(r.returncode, 2)
        return d

    def test_帮助声明及错误参数不回显(self):
        self.assertTrue(it_master._公开帮助对象(None)["checkAvailable"])
        for a in [[], ["--json", "SECRET"], ["--client-id", self.编号, "--json"],
                  ["--json", "--client-id", "SECRET"], ["--json", "--json"]]:
            self.assertEqual(self.执行(*a)["code"], "invalid_argument")

    def test_脚本端口缺失或不匹配不碰身份目录(self):
        for 值 in ["", "SECRET", "relative/path", str(self.根 / "other.py")]:
            self.环境["DSH_WAYBILL_CLIENT"] = 值
            d = self.执行("--json")
            self.assertEqual(d["code"], "client_entry")
            self.assertIsNone(d["profile"])
        self.环境["DSH_WAYBILL_CLIENT"] = str(self.脚本)
        for 值 in ["", "0001", "0", "65536", "８０", "SECRET"]:
            self.环境["DSH_WAYBILL_PORT"] = 值
            d = self.执行("--json")
            self.assertEqual(d["code"], "port_entry")
            self.assertIsNone(d["identityFile"])

    @unittest.skipUnless(sys.platform == "win32", "Windows 分次调用")
    def test_只看指定文件外观_不认定身份有效或管道可信(self):
        a = ["--json", "--client-id", self.编号]
        self.assertEqual(self.执行(*a)["code"], "identity_missing")
        self.文件.write_bytes(b"SECRET")
        self.assertEqual(self.执行("--json")["code"], "identity_unknown")
        d = self.执行(*a)
        self.assertEqual((d["code"], d["identityFile"]), ("local_only", "present_unverified"))
        self.assertIs(d["stdinPipe"], True)
        self.assertIsNone(d["canApply"])
        with self.脚本.open("rb") as f:
            self.assertEqual(self.执行(*a, 输入=f)["code"], "input_channel")
            self.assertEqual(f.tell(), 0)
        self.assertEqual(self.文件.read_bytes(), b"SECRET")
        self.文件.write_bytes(b"")
        self.assertEqual(self.执行(*a)["identityFile"], "invalid")
        for 路径 in ["", str(self.根 / "SECRET"), "relative"]:
            self.环境["DSH_WAYBILL_PROFILE"] = 路径
            self.assertEqual(self.执行(*a)["code"], "profile")

    def test_不连接_不登记_不枚举_不读正文(self):
        self.环境["DSH_WAYBILL_CLIENT"] = str(Path(it_master.__file__))
        self.文件.write_bytes(b"SECRET")
        with contextlib.ExitStack() as 栈:
            # 只替换 Python 看到的映射。清空再恢复 Windows 进程环境会改变后续 Git 子进程的输入。
            栈.enter_context(mock.patch.object(os, "environ", self.环境.copy()))
            for obj, k in [(socket, "socket"), (Path, "open"), (Path, "iterdir"),
                           (it_master, "_保护绑定数据"), (it_master, "_绑定会话入口"),
                           (it_master, "探测本机握手")]:
                栈.enter_context(mock.patch.object(obj, k, side_effect=AssertionError(k)))
            out = 栈.enter_context(contextlib.redirect_stdout(io.StringIO()))
            self.assertEqual(it_master._接入检查(["--json", "--client-id", self.编号]), 0)
            d = json.loads(out.getvalue())
            self.assertEqual(d["profile"], "configured" if sys.platform == "win32" else "unsupported")


if __name__ == "__main__":
    unittest.main()

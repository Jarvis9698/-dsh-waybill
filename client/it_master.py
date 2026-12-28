# -*- coding: utf-8 -*-
r"""it_master.py —— dsh-it-master 的通用客户端。

让外部程序（Codex / 任意脚本）给常驻 DSH 会话派活、查状态、取结果、中断、催问。

与早期的 dsh-it-master 客户端协议完全一致，区别只有三点：

  1. 队列按名字寻址（--目标 proj-b / --目标 proj-a），不再写死路径
  2. 派单时统一加【直接执行】前缀 —— 否则目标会话会先给方案然后停下等确认
     （有些项目的 AGENTS.local.md 里写着「未明确说直接执行时先给方案」，不加前缀它会先出方案然后停下）
  3. 叮嘱里要求把 git diff 落盘，强模型才能真审代码，而不是只审一段文字

旧队列命令向 stdout 写一行 JSON，退出码 0=成功 / 1=任务失败或超时 / 2=参数或环境错误。
隔离试验的 binding-session 用管道逐行交互，凭据只保留到进程退出或连接失效。

用法：
    python it_master.py 派   --目标 proj-a --内容 "把 X 改成 Y" [--超时 1800]
    python it_master.py 状态 --目标 proj-a --编号 20261202T130000-abcd
    python it_master.py 取   --目标 proj-a --编号 20261202T130000-abcd [--超时 1800]
    python it_master.py 中断 --目标 proj-a --编号 20261202T130000-abcd [--原因 "..."]
    python it_master.py 催   --目标 proj-a --编号 20261202T130000-abcd --内容 "..."
    python it_master.py 概况 --目标 proj-a
    python it_master.py 清理 --目标 proj-a [--保留 20]

两段式（多工作流并行推荐）：
    python it_master.py 派 --目标 proj-a --内容 "..." --不等     # 立刻返回编号
    python it_master.py 取 --目标 proj-a --编号 <编号> --超时 900
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import os
import random
import re
import socket
import stat
import string
import sys
import time
import uuid
from datetime import datetime
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass
try:
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

__version__ = "0.7.0"

# ── 队列注册表：加新项目只改这里 ─────────────────────────────────
队列表 = {
    # "proj-a": Path(r"D:\queues\proj-a"),
    # "proj-b": Path(r"D:\queues\proj-b"),
}

状态_排队中 = "排队中"
状态_执行中 = "执行中"
状态_已完成 = "已完成"
状态_失败 = "失败"
状态_超时 = "超时"
状态_中断 = "中断"
状态_已取消 = "已取消"
状态_已中断 = "已中断"

# 「等待超时」不是任务状态，是【本次等待】用完了。任务可能仍在执行、仍持有写锁。
# 它刻意不在 终态 里 —— 和插件 taskTimeoutMs 产生的真终态「超时」是两回事。
状态_等待超时 = "等待超时"

终态 = {状态_已完成, 状态_失败, 状态_超时, 状态_中断, 状态_已取消, 状态_已中断}


def _队列(名字: str, 原始: str | None) -> Path:
    if 原始:
        return Path(原始)
    if 名字 in 队列表:
        return 队列表[名字]
    raise SystemExit("未知目标：" + 名字 + "，可选：" + " / ".join(队列表))


def _路径(队列: Path, 编号: str, 类型: str) -> Path:
    return 队列 / (编号 + "-" + 类型 + ".json")


def _交付路径(队列: Path, 编号: str) -> Path:
    """Git 交付记录（纯文本补丁，不是 JSON，所以单独一个构造器）。"""
    return 队列 / (编号 + "-diff.txt")


def _读(p: Path) -> dict | None:
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def _新编号() -> str:
    """时间戳 + 随机后缀。字符串排序就是入队顺序。"""
    时间 = datetime.now().strftime("%Y%m%dT%H%M%S")
    随机 = "".join(random.choices(string.ascii_lowercase + string.digits, k=4))
    return 时间 + "-" + 随机


def _组装正文(队列: Path, 编号: str, 内容: str, *, 直接执行: bool, 要diff: bool) -> str:
    段 = []
    if 直接执行:
        段.append("【直接执行】以下任务请直接动手执行，不要先给方案、不要等确认。")
        段.append("")
    段.append(内容)
    段.append("")
    段.append("---")
    段.append("**【结果怎么写】** 干完把结论写到这个文件：")
    段.append(str(队列 / (编号 + "-回复.json")))
    段.append('格式：{"状态": "完成"/"做不了", "说明": "...", "改动": [...]}')
    if 要diff:
        段.append("")
        段.append("**【提示】** Git 交付记录（-diff.txt / -证据.json / -基线.json）由插件自己采集，")
        段.append("你不要写这些同名文件。")
    段.append("写不了就直说，别硬编。")
    return "\n".join(段)


def 派(队列: Path, 内容: str, *, 直接执行: bool = True, 要diff: bool = True) -> str:
    """投一条任务，立刻返回编号，不等待执行。"""
    队列.mkdir(parents=True, exist_ok=True)
    编号 = _新编号()
    正文 = _组装正文(队列, 编号, 内容, 直接执行=直接执行, 要diff=要diff)
    (队列 / (编号 + "-请求.json")).write_text(
        json.dumps({"内容": 正文, "序号": 编号}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return 编号


_合法状态 = {状态_排队中, 状态_执行中, 状态_已完成, 状态_失败, 状态_超时,
          状态_已中断, 状态_已取消, 状态_中断}
_阶段们 = ("排队中", "准备基线", "投递中", "已投递", "已领取",
          "等待停止", "采集证据", "等待核查", "结单中", "已结束")


def _组合合法(状态: str, 阶段) -> bool:
    """状态/阶段组合白名单。旧协议没有阶段字段（None）→ 只看状态枚举。"""
    if 阶段 is None:
        return True
    if 阶段 not in _阶段们:
        return False
    if 阶段 == "排队中":
        return 状态 == 状态_排队中
    if 阶段 in ("准备基线", "投递中", "已投递", "已领取"):
        return 状态 == 状态_执行中
    if 阶段 == "等待停止":
        return 状态 in (状态_执行中, 状态_超时, 状态_已中断)
    if 阶段 in ("采集证据", "等待核查", "结单中"):
        return 状态 not in (状态_排队中, 状态_已取消)
    if 阶段 == "已结束":
        return 状态 in 终态
    return False


def 查状态(队列: Path, 编号: str) -> dict:
    """状态文件不存在 → 排队中；存在但读不了 / 结构不对 → 状态未知（不能误报成排队中）。"""
    p = _路径(队列, 编号, "状态")
    if p.exists():
        d = _读(p)
        if not isinstance(d, dict):
            return {"编号": 编号, "状态": "状态未知",
                    "说明": "状态文件损坏，无法解析", "状态文件损坏": True}
        if str(d.get("编号", "")) != 编号:
            return {"编号": 编号, "状态": "状态未知",
                    "说明": "状态文件里的编号对不上", "状态文件损坏": True}
        状态 = d.get("状态")
        if 状态 not in _合法状态:
            return {"编号": 编号, "状态": "状态未知",
                    "说明": "状态枚举非法：" + repr(状态), "状态文件损坏": True}
        if not _组合合法(状态, d.get("阶段")):
            return {"编号": 编号, "状态": "状态未知",
                    "说明": "状态与阶段组合非法", "状态文件损坏": True}
        return d
    return {"编号": 编号, "状态": 状态_排队中, "说明": "状态文件还没生成"}


# v0.7.0 新增的可选字段：透传给调用方（旧状态文件没有这些字段）
_新字段 = ("阶段", "收敛状态", "工作区可接单", "阻塞原因", "消息ID",
          "投递时间", "领取时间", "结束时间")


def _透传(s: dict) -> dict:
    return {k: s.get(k) for k in _新字段 if k in s}


def _已定案(s: dict) -> bool:
    """只有 状态∈终态 且 阶段 已结束（旧协议没有阶段）且 没有明确说不可接单，才算可以签收。"""
    if s.get("状态文件损坏"):
        return False
    if s.get("状态") not in 终态:
        return False
    阶段 = s.get("阶段")
    if 阶段 is not None and 阶段 != "已结束":
        return False
    if s.get("工作区可接单") is False:
        return False
    return True


def 取结果(队列: Path, 编号: str, *, 超时秒: int = 900, 轮询秒: float = 2.0) -> dict:
    """等到任务进入终态并返回结果。

    两种「超时」不是一回事，别混：

      · 这里的 超时秒 是【本次等待】的上限。到点返回 状态="等待超时"，
        并附带 任务状态 —— 任务很可能仍在执行、仍持有写锁。
        继续用 查状态 跟进，或用 中断 掐掉。
      · 插件 taskTimeoutMs 到点产生的「超时」是【真终态】，锁已释放。

    把前者冒充成后者，会让调用方以为任务已经死了。
    """
    截止 = time.time() + 超时秒
    while time.time() < 截止:
        s = 查状态(队列, 编号)
        名 = s.get("状态")
        if not _已定案(s):
            time.sleep(轮询秒)
            continue            # 还没定案（采证中 / 等待核查…）→ 不能签收
        if 名 == 状态_已完成:
            return {"编号": 编号, "状态": 名,
                    "回复": _读(_路径(队列, 编号, "回复")),
                    "说明": "任务完成",
                    "交付记录": str(_交付路径(队列, 编号)),
                    "证据": _读(_路径(队列, 编号, "证据")),
                    **_透传(s)}
        return {"编号": 编号, "状态": 名, "回复": None,
                "说明": str(s.get("说明") or ""),
                "交付记录": str(_交付路径(队列, 编号)),
                "证据": _读(_路径(队列, 编号, "证据")),
                **_透传(s)}
    s = 查状态(队列, 编号)
    当前 = s.get("状态")
    阶段 = s.get("阶段")
    阻塞 = str(s.get("阻塞原因") or "").strip()
    需人工 = s.get("需要人工核查")
    if 需人工 is None:
        # 旧协议没有「需要人工核查」字段 → 按阶段推断
        需人工 = (阶段 == "等待核查")
    if 需人工:
        # 插件明确说要人工核查 → 说明阻塞原因与要处理的事
        锁 = "被阻塞（" + str(阶段) + "）：" + (阻塞 or "等待人工核查")
        尾巴 = ("需要人工核实（会话是否停止 / 交付证据是否可信），并按人工解除流程处理：" +
                (阻塞 or "等待人工核查"))
    elif 阶段 == "结单中":
        锁 = "结单中（等待对外发布）"
        尾巴 = "交付已采完，正在重试发布终态，还不能签收，稍后再查（不需要人工干预）。"
    elif 阶段 == "采集证据":
        锁 = "采证中（不可接单）"
        尾巴 = "正在采集交付证据，还不能签收，稍后再查（不需要人工干预）。"
    elif 阶段 == "等待核查":
        锁 = "被阻塞（等待核查）"
        尾巴 = ("任务未确认停止：" + (阻塞 or "未知") +
                "。下一单不会开始，先核实会话再决定。")
    elif 当前 == 状态_执行中:
        锁 = "仍被持有"
        尾巴 = "任务仍在执行，写锁未释放。继续等用 查状态，不想要了就 中断。"
    elif 当前 == 状态_排队中:
        锁 = "未获取"
        尾巴 = "任务还在排队，尚未开始。"
    else:
        锁 = "状态已变"
        尾巴 = "状态可能刚跳变，建议再查一次。"
    return {
        "编号": 编号,
        "状态": 状态_等待超时,
        "任务状态": 当前,
        "队列位置": s.get("队列位置"),
        "锁": 锁,
        "回复": None,
        "说明": "本次只等了 " + str(超时秒) + " 秒（不代表任务失败）。" + 尾巴,
        **_透传(s),
    }


def 中断(队列: Path, 编号: str, *, 原因: str = "", 超时秒: int = 60) -> dict:
    """中断一个任务：排队中的直接作废，执行中的调 agent.cancel 掐掉。"""
    当前 = 查状态(队列, 编号).get("状态")
    if 当前 not in (状态_排队中, 状态_执行中):
        return {"编号": 编号, "状态": 当前, "说明": "不是排队中/执行中，无需中断"}
    _路径(队列, 编号, "中断").write_text(
        json.dumps({"编号": 编号, "原因": 原因 or "调用方主动中断",
                    "时间": datetime.now().isoformat()}, ensure_ascii=False, indent=2),
        encoding="utf-8")
    截止 = time.time() + 超时秒
    while time.time() < 截止:
        s = 查状态(队列, 编号).get("状态")
        if s in 终态:
            return {"编号": 编号, "状态": s, "说明": "已中断",
                    "结果": _读(_路径(队列, 编号, "中断结果"))}
        time.sleep(1.0)
    return {"编号": 编号, "状态": 查状态(队列, 编号).get("状态"),
            "说明": "等了 " + str(超时秒) + " 秒仍未进入终态"}


def 催(队列: Path, 编号: str, 内容: str, *, 等结果秒: int = 10) -> dict:
    """给正在执行的任务插一句话，不中断。和 中断() 互补。

    v0.7.0：每条催问带一个 指令ID；只有请求ID 对得上的催结果才算数
    （旧插件不写 请求ID → 仍接受，保持兼容）。
    """
    当前 = 查状态(队列, 编号).get("状态")
    if 当前 != 状态_执行中:
        return {"编号": 编号, "状态": "跳过",
                "说明": "当前是「" + str(当前) + "」，只有执行中才能催"}
    指令ID = (编号 + "-催-" + str(int(time.time() * 1000)) + "-" +
            "".join(random.choices(string.ascii_lowercase + string.digits, k=4)))
    _路径(队列, 编号, "催").write_text(
        json.dumps({"编号": 编号, "内容": 内容, "指令ID": 指令ID,
                    "时间": datetime.now().isoformat()}, ensure_ascii=False, indent=2),
        encoding="utf-8")
    截止 = time.time() + 等结果秒
    while time.time() < 截止:
        r = _读(_路径(队列, 编号, "催结果"))
        if r and r.get("请求ID") in (None, 指令ID):
            return {"编号": 编号, "状态": r.get("状态"),
                    "说明": r.get("说明", ""), "结果": r}
        time.sleep(0.5)
    return {"编号": 编号, "状态": "已投递", "说明": "等不到催结果文件，插件可能还没扫到"}


def 解除阻塞(管理目录: Path, 编号: str, *, 操作人: str, 依据: str, 锁令牌: str,
             工作区: str = "", 分支: str = "", 阻塞事件ID: str = "") -> Path:
    """写「可信人工恢复」指令。

    指令放在 adminDir（默认 ~/.dsh-waybill-admin），不在普通队列目录 ——
    队列目录是任何能派单的人都能写的。插件会校验：编号、原锁令牌、已核实三项、依据。
    """
    管理目录.mkdir(parents=True, exist_ok=True)
    文件 = 管理目录 / (编号 + "-解除阻塞.json")
    数据 = {
        "编号": 编号,
        "操作人": 操作人,
        "依据": 依据,
        "时间": datetime.now().isoformat(),
        "原锁令牌": 锁令牌,
        "阻塞事件ID": 阻塞事件ID,
        "已核实": {"会话已停止": True, "无待执行消息": True,
                 "无可能继续写入的工具": True},
    }
    if 工作区:
        数据["工作区"] = 工作区
    if 分支:
        数据["分支"] = 分支
    文件.write_text(json.dumps(数据, ensure_ascii=False, indent=2), encoding="utf-8")
    return 文件


def 概况(队列: Path) -> dict:
    明细 = []
    for p in sorted(队列.glob("*-请求.json")):
        编号 = p.stem.replace("-请求", "")
        s = 查状态(队列, 编号)
        明细.append({"编号": 编号, "状态": s.get("状态"),
                     "队列位置": s.get("队列位置"), "说明": s.get("说明")})
    计数: dict[str, int] = {}
    for d in 明细:
        计数[d["状态"]] = 计数.get(d["状态"], 0) + 1
    return {"总数": len(明细), "排队": 计数.get(状态_排队中, 0),
            "执行中": 计数.get(状态_执行中, 0), "已完成": 计数.get(状态_已完成, 0),
            "明细": 明细}


def _关联文件(队列: Path, 编号: str) -> list[Path]:
    """一个任务的全部关联文件（含 基线 / 证据 / diff / 恢复 / 解除阻塞）。"""
    名 = [编号 + "-" + t + ".json" for t in
          ("请求", "状态", "回复", "投递结果", "取消", "中断", "中断结果",
           "催", "催结果", "基线", "证据", "证据凭证", "恢复", "人工恢复记录", "解除阻塞")]
    return [队列 / n for n in 名] + [_交付路径(队列, 编号)]


def 清理(队列: Path, 保留个数: int = 20) -> int:
    """只清「已结束」的整组文件。

    运行中、排队中、等待核查、工作区仍被阻塞、或还有未处理解除阻塞文件的任务
    一律不动。旧状态文件没有 阶段 字段时，按 状态 是否为终态判断。
    """
    编号们 = sorted({p.stem.replace("-请求", "") for p in 队列.glob("*-请求.json")})
    可清: list[str] = []
    for 编号 in 编号们:
        s = 查状态(队列, 编号)
        if s.get("状态") not in 终态:
            continue
        if s.get("阶段") != "已结束":
            continue
        if s.get("工作区可接单") is False:
            continue
        if (队列 / (编号 + "-解除阻塞.json")).exists():
            continue
        可清.append(编号)
    if len(可清) <= 保留个数:
        return 0
    计数 = 0
    for 编号 in 可清[: len(可清) - 保留个数]:
        for p in _关联文件(队列, 编号):
            if p.exists():
                try:
                    p.unlink()
                    计数 += 1
                except Exception:
                    pass
    return 计数


_可选拆单建议 = "获得派单授权后，建议每次只派一个可独立验收的目标，相关改动和测试可同单交付。"
_旧版本机命令 = ["派", "状态", "取", "中断", "催", "概况", "清理", "解除阻塞"]
_握手端口变量 = "DSH_WAYBILL_PORT"


def _公开帮助对象(topic):
    if topic == "handshake":
        return {
            "ok": True,
            "topic": "handshake",
            "clientVersion": __version__,
            "version": __version__,
            "offline": True,
            "title": "握手说明（离线）",
            "purpose": "握手用于检查当前环境能否使用 Waybill，以及客户端、插件入口和协议是否可用；查看本主题只做离线说明，不执行实际握手。",
            "detectionScope": f"handshake --json 只直连用户在 {_握手端口变量} 中明确指定的本机端口一次，总超时 3 秒。只检查服务标识和协议，不扫描、不跟随跳转。",
            "authorizationBoundary": "握手不需要也不授予对话授权，不读取目标别名、队列、绑定、会话或凭据，不创建目录，不派单，不增加调用次数，也不申请绑定。",
            "failureHandling": "未配置可信入口、不可达、拒绝、超时、版本不兼容或响应无效时，应说明原因并停止；不要查找其他安装或端口，不要读取项目或对话，不要申请绑定、使用已有授权、派单、安装软件或修改配置。",
            "outcomes": "客户端可用、插件可达、协议兼容与具体对话授权分别判断；握手成功只说明检查当时的连通与兼容情况，不表示已有绑定、授权或派单权限。",
            "availability": "客户端支持 handshake --json。本页未检查配置或宿主。",
            "optionalTip": _可选拆单建议,
            "next": "下一步请先确认本机入口可信。仅在用户要求检查时运行 handshake --json。",
            "hostChecked": False,
            "handshakeAvailable": True,
        }
    if topic == "tips":
        return {
            "ok": True,
            "topic": "tips",
            "clientVersion": __version__,
            "version": __version__,
            "offline": True,
            "title": "派单技巧（可选）",
            "optional": True,
            "hardLimit": False,
            "summary": "这些建议不增加强制限制。由双方按任务约定交付方式。",
            "guidance": "你保留完整计划和验收责任。授权后，每次只交给 DSH 一个能独立验收的目标，写清边界、验证方法和停止条件。相关改动和测试可以同单交付，无需按文件数或字数硬拆。用 wait 等待，遇到 wait_elapsed 沿用原申请号和任务号续等。断线或失权先核查，禁止自动重派。若允许 reply，完成后按需读取本单答复，也可跳过。对话直连无需 Git，需要审查时可约定用项目已有工具核对改动。",
            "example": "本单只要求「解绑后清除旧信息，迟到的响应也不能让旧信息重新出现。补充并运行回归测试，报告结果后停止。」列表布局可以另派。",
            "optionalTip": _可选拆单建议,
            "next": "下一步：查看 help handshake 了解握手与授权边界，或运行 help 返回首页。",
        }
    return {
        "ok": True,
        "topic": "home",
        "clientVersion": __version__,
        "version": __version__,
        "offline": True,
        "usage": "python client/it_master.py help [handshake|tips] [--json]",
        "commands": ["help", "help handshake", "help tips", "handshake", "check", "apply", "work",
                     "codex-check", "codex-prompt-check", *_旧版本机命令],
        "codexProbeVersion": 1,
        "handshakeUsage": "handshake --json",
        "checkAvailable": True,
        "workAvailable": True,
        "workUsage": "work --json CLIENT_ID",
        "workInput": "Windows 受控管道写一条 JSON 后关闭。op=send 传新 ref、requestId、text。op=resume 用原 ref 续等，不重派。op=read 用原 ref 按需读取。",
        "applyAvailable": True,
        "applyUsage": "apply --json CLIENT_ID",
        "checkUsage": "check --json [--client-id ID]",
        "publicHelpCommands": ["help", "help handshake", "help tips"],
        "legacyCommands": list(_旧版本机命令),
        "legacyCommandNote": "现有本机文件队列命令仍需本地配置与明确目标；公开帮助不读取或展示目标别名、队列、授权、会话或凭据。",
        "topics": ["handshake", "tips"],
        "next": "下一步可运行 help handshake 了解握手边界，或运行 help tips 查看可选拆单技巧。",
        "optionalTip": _可选拆单建议,
        "optionalNote": "可选建议，不增加强制限制，也不增加字数或任务数量限制。",
        "hostChecked": False,
        "handshakeAvailable": True,
    }


def _渲染公开帮助(topic):
    if topic == "handshake":
        d = _公开帮助对象("handshake")
        return "\n".join([
            "握手说明（离线）",
            "客户端版本：" + d["clientVersion"],
            "用途：" + d["purpose"],
            "检测范围：" + d["detectionScope"],
            "授权边界：" + d["authorizationBoundary"],
            "失败处理：" + d["failureHandling"],
            "输出含义：" + d["outcomes"],
            "当前可用性：" + d["availability"],
            "可选建议：" + d["optionalTip"],
            d["next"],
            "说明：本主题完全离线，不读取目标别名、队列、授权、会话或凭据，不创建目录，不联网。",
        ])
    if topic == "tips":
        d = _公开帮助对象("tips")
        return "\n".join([
            "派单技巧（可选）",
            "客户端版本：" + d["clientVersion"],
            "说明：" + d["summary"],
            "建议：" + d["guidance"],
            "示例：" + d["example"],
            "可选建议：" + d["optionalTip"],
            d["next"],
            "说明：这只是可选技巧，不增加强制限制。",
        ])
    d = _公开帮助对象(None)
    return "\n".join([
        "Waybill 客户端离线公开帮助",
        "客户端版本：" + d["clientVersion"],
        "用法：" + d["usage"],
        "实际可用命令：",
        "  help                显示本帮助首页",
        "  help handshake      查看握手用途、授权边界与失败处理",
        "  help tips           查看可选拆单技巧与示例",
        "  handshake --json    检查已配置的本机入口与协议，不申请授权",
        "  check --json        离线检查分次调用条件，按需提供 --client-id 公开编号",
        "  codex-check --json  离线核对当前进程的对话来源和实际客户端，不登记、不授权",
        "  codex-prompt-check  仅供隔离的 Codex 消息输入自检，不提交申请",
        "  apply --json CLIENT_ID  仅申请绑定，用户需在 DSH 核对编号并确认",
        "  work --json CLIENT_ID   已批准的对话按短号发送并等待、续等或读取答复",
        "  apply 和 work 仅供 Windows 已登记客户端使用。通过受控管道输入一次并关闭输入。",
        "  现有本机文件队列命令（需本地配置）：" + " / ".join(_旧版本机命令),
        "主题：" + " / ".join(d["topics"]),
        d["next"],
        "可选建议：" + d["optionalTip"],
        "说明：本帮助完全离线，不读取目标别名、队列、授权、会话或凭据，不创建目录，不联网。",
    ])


def _公开帮助失败(json_mode, 原因代码):
    if 原因代码 == "unknown_topic":
        消息 = "未知的帮助主题。可用主题：handshake、tips。"
    else:
        消息 = "无效的帮助参数。用法：help [handshake|tips] [--json]。"
    if json_mode:
        print(json.dumps({
            "ok": False,
            "error": 原因代码,
            "message": 消息,
            "错误": 消息,
        }, ensure_ascii=False, separators=(",", ":")))
    else:
        print(消息, file=sys.stderr)
    return 2


def _公开帮助入口(args):
    json_mode = "--json" in args
    tokens = []
    seen_json = False
    duplicate_json = False
    for arg in args:
        if arg == "--json":
            if seen_json:
                duplicate_json = True
            seen_json = True
        else:
            tokens.append(arg)
    if duplicate_json or len(tokens) > 1:
        return _公开帮助失败(json_mode, "invalid_argument")
    if not tokens:
        topic = None
    elif tokens[0] in ("handshake", "tips"):
        topic = tokens[0]
    elif tokens[0].startswith("-"):
        return _公开帮助失败(json_mode, "invalid_argument")
    else:
        return _公开帮助失败(json_mode, "unknown_topic")
    if json_mode:
        print(json.dumps(_公开帮助对象(topic), ensure_ascii=False, separators=(",", ":")))
    else:
        print(_渲染公开帮助(topic))
    return 0


_握手最大正文字节 = 1024
_握手最大响应头字节 = 8192
_握手路径 = "/api/waybill/handshake"


class _握手超时(Exception):
    pass


class _握手响应无效(Exception):
    pass


class _握手重复键(ValueError):
    pass


def _握手读无重复对象(pairs):
    结果 = {}
    for 键, 值 in pairs:
        if 键 in 结果:
            raise _握手重复键()
        结果[键] = 值
    return 结果


class _握手读取器:
    def __init__(self, 套接字, 截止):
        self.套接字 = 套接字
        self.截止 = 截止
        self.缓冲 = bytearray()
        self.结束 = False

    def _读(self, 最多):
        if self.结束 or 最多 <= 0:
            return False
        剩余 = self.截止 - time.monotonic()
        if 剩余 <= 0:
            raise _握手超时()
        try:
            self.套接字.settimeout(剩余)
            块 = self.套接字.recv(min(最多, 1024))
        except (socket.timeout, TimeoutError):
            raise _握手超时()
        except OSError:
            raise _握手响应无效()
        if not 块:
            self.结束 = True
            return False
        self.缓冲.extend(块)
        return True

    def 读行(self, 最大长度):
        while True:
            位置 = self.缓冲.find(b"\n")
            if 位置 >= 0:
                if 位置 + 1 > 最大长度:
                    raise _握手响应无效()
                行 = bytes(self.缓冲[:位置 + 1])
                del self.缓冲[:位置 + 1]
                if not 行.endswith(b"\r\n"):
                    raise _握手响应无效()
                return 行[:-2]
            if len(self.缓冲) > 最大长度:
                raise _握手响应无效()
            可读 = 最大长度 + 1 - len(self.缓冲)
            if 可读 <= 0 or not self._读(可读):
                raise _握手响应无效()

    def 读精确(self, 数量):
        if 数量 < 0 or 数量 > _握手最大正文字节:
            raise _握手响应无效()
        while len(self.缓冲) < 数量:
            if not self._读(数量 - len(self.缓冲)):
                raise _握手响应无效()
        数据 = bytes(self.缓冲[:数量])
        del self.缓冲[:数量]
        return 数据

    def 读到结束有限(self):
        结果 = bytearray()
        while True:
            if self.缓冲:
                取数 = min(len(self.缓冲), (_握手最大正文字节 + 1) - len(结果))
                if 取数 <= 0:
                    raise _握手响应无效()
                结果.extend(self.缓冲[:取数])
                del self.缓冲[:取数]
                if len(结果) > _握手最大正文字节:
                    raise _握手响应无效()
            if self.结束:
                break
            可读 = (_握手最大正文字节 + 1) - len(结果)
            if 可读 <= 0:
                raise _握手响应无效()
            self._读(可读)
        return bytes(结果)


def _握手读分块正文(读取器):
    结果 = bytearray()
    while True:
        行 = 读取器.读行(128)
        # 固定握手应答只支持普通分块，不解释扩展或尾部字段。
        if not re.fullmatch(rb"[0-9a-fA-F]+", 行):
            raise _握手响应无效()
        大小 = int(行, 16)
        if 大小 == 0:
            if 读取器.读精确(2) != b"\r\n":
                raise _握手响应无效()
            break
        if 大小 > _握手最大正文字节 - len(结果):
            raise _握手响应无效()
        结果.extend(读取器.读精确(大小))
        if 读取器.读精确(2) != b"\r\n":
            raise _握手响应无效()
    return bytes(结果)


def _握手解析应答(读取器):
    def 结果(代码, 协议=None):
        return {"code": 代码, "protocol": 协议}

    状态行 = 读取器.读行(256)
    头字节 = len(状态行) + 2
    匹配 = re.fullmatch(rb"HTTP/1\.[01] ([0-9]{3}) [\t\x20-\x7e\x80-\xff]*", 状态行)
    if not 匹配:
        raise _握手响应无效()
    状态码 = int(匹配[1])
    if 状态码 not in (200, 401, 403):
        return 结果("invalid_response")

    头 = {}
    合法头名字符 = set("!#$%&'*+-.^_`|~0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
    while True:
        行 = 读取器.读行(min(1024, _握手最大响应头字节 - 头字节))
        头字节 += len(行) + 2
        if 头字节 > _握手最大响应头字节:
            raise _握手响应无效()
        if 行 == b"":
            break
        if b":" not in 行:
            raise _握手响应无效()
        名字节, 值字节 = 行.split(b":", 1)
        if not 名字节 or re.search(rb"[\x00-\x08\x0a-\x1f\x7f]", 值字节):
            raise _握手响应无效()
        try:
            头名 = 名字节.decode("ascii")
            头值 = 值字节.decode("latin-1").strip(" \t")
        except UnicodeDecodeError:
            raise _握手响应无效()
        if any(字符 not in 合法头名字符 for 字符 in 头名):
            raise _握手响应无效()
        小写名 = 头名.lower()
        if 小写名 in 头:
            raise _握手响应无效()
        头[小写名] = 头值

    if 头.get("content-encoding", "identity").lower() != "identity" or "trailer" in 头:
        raise _握手响应无效()
    if 状态码 == 200 and not re.fullmatch(
        r'application/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:"utf-?8"|utf-?8))?',
        头.get("content-type", ""), re.IGNORECASE | re.ASCII,
    ):
        raise _握手响应无效()
    传输编码 = 头.get("transfer-encoding")
    内容长度 = 头.get("content-length")
    if 传输编码 is not None and 内容长度 is not None:
        raise _握手响应无效()
    if 内容长度 is not None:
        if not 内容长度 or any(字符 not in "0123456789" for 字符 in 内容长度):
            raise _握手响应无效()
        长度 = int(内容长度)
        if 长度 > _握手最大正文字节:
            raise _握手响应无效()
        正文 = 读取器.读精确(长度)
    elif 传输编码 is not None:
        if 传输编码.lower() != "chunked":
            raise _握手响应无效()
        正文 = _握手读分块正文(读取器)
    else:
        正文 = 读取器.读到结束有限()
    if 状态码 in (401, 403):
        return 结果("denied")
    try:
        文本 = 正文.decode("utf-8")
    except UnicodeDecodeError:
        raise _握手响应无效()
    try:
        数据 = json.loads(文本, object_pairs_hook=_握手读无重复对象)
    except Exception:
        raise _握手响应无效()
    if not isinstance(数据, dict) or set(数据.keys()) != {"service", "protocol"}:
        raise _握手响应无效()
    服务 = 数据.get("service")
    协议 = 数据.get("protocol")
    if type(服务) is not str or 服务 != "dsh-waybill":
        raise _握手响应无效()
    if type(协议) is not int or 协议 <= 0:
        raise _握手响应无效()
    if 协议 != 1:
        return 结果("incompatible", 协议)
    return 结果("ok", 1)


def 探测本机握手(端口=None, 超时秒=3.0):
    """单次直连 127.0.0.1 的本机握手探测；仅返回 code 与 protocol。"""
    def 结果(代码, 协议=None):
        return {"code": 代码, "protocol": 协议}

    if 端口 is None:
        return 结果("not_configured")
    if isinstance(端口, bool) or not isinstance(端口, int) or 端口 < 1 or 端口 > 65535:
        return 结果("invalid_config")
    if isinstance(超时秒, bool) or not isinstance(超时秒, (int, float)):
        return 结果("invalid_config")
    try:
        超时数 = float(超时秒)
    except (TypeError, ValueError, OverflowError):
        return 结果("invalid_config")
    if not math.isfinite(超时数) or 超时数 <= 0:
        return 结果("invalid_config")

    截止 = time.monotonic() + 超时数
    套接字 = None
    try:
        套接字 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        剩余 = 截止 - time.monotonic()
        if 剩余 <= 0:
            raise _握手超时()
        套接字.settimeout(剩余)
        try:
            套接字.connect(("127.0.0.1", 端口))
        except (socket.timeout, TimeoutError):
            raise _握手超时()
        except OSError:
            return 结果("unreachable")
        剩余 = 截止 - time.monotonic()
        if 剩余 <= 0:
            raise _握手超时()
        套接字.settimeout(剩余)
        请求 = ("GET " + _握手路径 + " HTTP/1.1\r\nHost: 127.0.0.1:" + str(端口)
                + "\r\nConnection: close\r\n\r\n").encode("ascii")
        try:
            套接字.sendall(请求)
        except (socket.timeout, TimeoutError):
            raise _握手超时()
        except OSError:
            return 结果("unreachable")
        return _握手解析应答(_握手读取器(套接字, 截止))
    except _握手超时:
        return 结果("timeout")
    except _握手响应无效:
        return 结果("invalid_response")
    except (socket.timeout, TimeoutError):
        return 结果("timeout")
    except OSError:
        return 结果("unreachable")
    except Exception:
        return 结果("invalid_response")
    finally:
        if 套接字 is not None:
            try:
                套接字.close()
            except Exception:
                pass


_握手提示 = {
    "ok": "本机入口可达，协议兼容。本次检查没有申请对话授权。",
    "invalid_argument": "仅支持 handshake --json，请停止检查。",
    "not_configured": "未配置可信的本机入口，请停止并向用户确认。",
    "invalid_config": "本机入口配置无效，请停止并向用户确认。",
    "unreachable": "本机入口不可达，请停止并确认目标宿主是否已启动。",
    "timeout": "握手超时，请停止并向用户报告。",
    "denied": "请求被拒绝，请停止并确认本机握手是否已启用。",
    "incompatible": "协议版本不兼容，请停止并核对配套版本。",
    "invalid_response": "响应无效，无法确认插件，请停止并核对本机入口。",
}


def _公开握手入口(args):
    # 参数错误时连端口都不读取，禁止回落到含本地别名的旧解析器。
    if args != ["--json"]:
        结果 = {"code": "invalid_argument", "protocol": None}
    else:
        原值 = os.environ.get(_握手端口变量)
        if not 原值:
            结果 = {"code": "not_configured", "protocol": None}
        elif not re.fullmatch(r"[1-9][0-9]{0,4}", 原值):
            结果 = {"code": "invalid_config", "protocol": None}
        else:
            结果 = 探测本机握手(int(原值))
    代码 = 结果["code"]
    # 只有验证了服务标识，才将应答归因于 Waybill。
    可达 = {"ok": True, "incompatible": True, "unreachable": False}.get(代码)
    print(json.dumps({
        "ok": 代码 == "ok", "code": 代码, "clientReady": True,
        "hostReachable": 可达, "compatible": 代码 == "ok" if 可达 else None,
        "protocol": 结果["protocol"], "publicTopics": ["help", "handshake"],
        "next": _握手提示[代码],
    }, ensure_ascii=False, separators=(",", ":")))
    if 代码 in ("invalid_argument", "not_configured", "invalid_config"):
        return 2
    return 0 if 代码 == "ok" else 1


_绑定编号 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")


def _绑定输出(**字段):
    if "text" in 字段:
        # 答复以 UTF-8 原文交给调用方。绕开 Windows 管道默认代码页，保留 JSON 换行转义。
        data = json.dumps(字段, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        sys.stdout.buffer.write(data + b"\n")
        sys.stdout.buffer.flush()
        return
    print(json.dumps(字段, separators=(",", ":")), flush=True)


def _绑定命令(raw):
    if len(raw) > 131072 or not raw.endswith(b"\n"):
        raise ValueError()
    x = json.loads(raw.decode("utf-8"), object_pairs_hook=_握手读无重复对象)
    if not isinstance(x, dict) or (x.get("op") != "dispatch" and len(raw) > 512):
        raise ValueError()
    if x.get("op") in ("dispatch", "task", "wait", "result", "evidence", "reply"):
        if not all(isinstance(x.get(k), str) and _绑定编号.fullmatch(x[k]) for k in ("requestId", "taskId")):
            raise ValueError()
        if x["op"] == "reply":
            x.setdefault("offset", 0)
            x.setdefault("limit", 2048)
            if (set(x) != {"op", "requestId", "taskId", "offset", "limit"}
                    or not _交付整数(x["offset"]) or x["offset"] >= 65536
                    or type(x["limit"]) is not int or not 4 <= x["limit"] <= 8192):
                raise ValueError()
            return x
        if x["op"] == "evidence":
            x.setdefault("offset", 0)
            x.setdefault("limit", 11264)
            字段 = {"op", "requestId", "taskId", "ref", "part", "offset", "limit"}
            if x.get("part") == "file":
                字段.add("file")
                if not _交付整数(x.get("file")):
                    raise ValueError()
            if (set(x) != 字段 or x["part"] not in ("full", "index", "file", "patch", "failure")
                    or not isinstance(x["ref"], str) or not _绑定编号.fullmatch(x["ref"])
                    or not _交付整数(x["offset"]) or type(x["limit"]) is not int or not 1 <= x["limit"] <= 11264):
                raise ValueError()
            return x
        if x["op"] == "dispatch":
            正文 = x.pop("text", None)
            if not isinstance(正文, str) or not 正文.strip() or "\0" in 正文 or len(正文.encode()) > 16384:
                raise ValueError()
        if x["op"] == "wait":
            秒 = x.pop("waitSeconds", 900)
            if type(秒) is not int or not 0 <= 秒 <= 28800:
                raise ValueError()
        if set(x) != {"op", "requestId", "taskId"}:
            raise ValueError()
        if x["op"] == "dispatch":
            x["body"] = base64.urlsafe_b64encode(正文.encode()).rstrip(b"=").decode("ascii")
        if x["op"] == "wait":
            x["waitSeconds"] = 秒
        return x
    if x == {"op": "logout"}:
        return x
    if set(x) == {"op", "code"} and x["op"] == "apply" and isinstance(x["code"], str) and re.fullmatch(
            r"[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{32}", x["code"]):
        return x
    if set(x) == {"op", "requestId"} and x["op"] == "status" and isinstance(x["requestId"], str) and _绑定编号.fullmatch(x["requestId"]):
        return x
    raise ValueError()


_交付帧 = {"result": 2048, "evidence": 16384, "reply": 16384}  # 包括 LF


def _交付整数(n):
    return type(n) is int and 0 <= n < 2**53


def _交付摘要有效(x):
    keys = {"taskId", "state", "cleanup", "delivery"}
    if set(x) == keys | {"observation"}:
        obs = x["observation"]
        if (x["state"] != "needs_review" or not isinstance(obs, dict) or set(obs) != {"patchBytes", "truncated", "gaps"}
                or not isinstance(obs["gaps"], list) or not obs["gaps"] or type(obs["truncated"]) is not bool
                or not all(g in ("diff", "rev-parse", "status", "log", "truncated") for g in obs["gaps"])
                or len(obs["gaps"]) != len(set(obs["gaps"])) or obs["truncated"] != ("truncated" in obs["gaps"])
                or (obs["patchBytes"] is not None and not _交付整数(obs["patchBytes"]))):
            return False
    elif set(x) != keys:
        return False
    d, state = x["delivery"], x["state"]
    if state not in ("completed", "failed", "interrupted", "timeout"):
        return (d is None and isinstance(state, str) and isinstance(x["cleanup"], str) and
                x["cleanup"] == {"accepted": "pending", "running": "pending", "needs_review": "needs_review",
                                 "not_sent": "not_sent", "expired_unclaimed": "unclaimed"}.get(state))
    if x["cleanup"] != "released" or not isinstance(d, dict) or set(d) != {
            "ref", "generation", "sha256", "bytes", "complete", "truncated", "gaps", "dirtyBaseline",
            "patchBytes", "commits", "untracked", "files", "added", "deleted", "tests", "decision"}:
        return False
    t = d["tests"]
    return (isinstance(d["ref"], str) and _绑定编号.fullmatch(d["ref"]) and
            isinstance(d["sha256"], str) and re.fullmatch("[0-9a-f]{64}", d["sha256"]) and
            _交付整数(d["generation"]) and d["generation"] == 1 and _交付整数(d["bytes"]) and
            all(type(d[k]) is bool for k in ("complete", "truncated", "dirtyBaseline")) and
            all(d[k] is None or _交付整数(d[k]) for k in ("patchBytes", "commits", "untracked", "files", "added", "deleted")) and
            d["complete"] and not d["truncated"] and d["gaps"] == [] and
            isinstance(t, dict) and set(t) == {"source", "first", "retest", "failureAvailable"} and
            type(t["failureAvailable"]) is bool and (not t["failureAvailable"] or t["first"] == "failed") and
            ((t["source"] == "unknown" and t["first"] == t["retest"] == "unknown" and d["decision"] is None) or
             (t["source"] == "self_report" and type(d["decision"]) is bool and
              all(t[k] in ("passed", "failed", "unknown") for k in ("first", "retest")))))


def _交付页有效(cmd, x):
    if x == {"state": "not_collected"}:
        return True
    keys = {"state", "taskId", "ref", "part", "offset", "bytes", "total", "sha256", "next", "truncated", "chunkSha256", "data"}
    if cmd["part"] == "file":
        keys.add("file")
        if not _交付整数(x.get("file")) or x["file"] != cmd["file"]:
            return False
    if (set(x) != keys or x["state"] != "page" or any(cmd[k] != x[k] for k in ("taskId", "ref", "part", "offset"))
            or not all(_交付整数(x[k]) for k in ("offset", "bytes", "total")) or x["truncated"] is not False
            or not isinstance(x["sha256"], str) or not re.fullmatch("[0-9a-f]{64}", x["sha256"])
            or not isinstance(x["data"], str)):
        return False
    data = base64.b64decode(x["data"], validate=True)
    offset, total = x["offset"], x["total"]
    end = offset + len(data)
    return (hashlib.sha256(data).hexdigest() == x["chunkSha256"] and
            base64.b64encode(data).decode("ascii") == x["data"] and (offset == 0 or offset < total)
            and len(data) == x["bytes"] == min(cmd["limit"], total - offset)
            and (x["next"] is None if end == total else _交付整数(x["next"]) and x["next"] == end)
            and (offset > 0 or end < total or hashlib.sha256(data).hexdigest() == x["sha256"]))


def _答复页(cmd, x):
    # 线上只传无填充的 base64url。逐页核对任务、字节位置和 UTF-8 边界，不代读下一页。
    if (set(x) != {"state", "taskId", "body", "offset", "nextOffset", "more", "truncated"}
            or x["state"] != "completed" or x["taskId"] != cmd["taskId"]
            or not _交付整数(x["offset"]) or x["offset"] != cmd["offset"]
            or not _交付整数(x["nextOffset"]) or x["nextOffset"] > 65536
            or type(x["more"]) is not bool or type(x["truncated"]) is not bool
            or not isinstance(x["body"], str) or not re.fullmatch(r"[\w-]+", x["body"], re.ASCII)):
        raise ValueError()
    data = base64.urlsafe_b64decode(x["body"] + "=" * (-len(x["body"]) % 4))
    if (base64.urlsafe_b64encode(data).decode("ascii").rstrip("=") != x["body"]
            or len(data) > cmd["limit"] or x["nextOffset"] != x["offset"] + len(data)
            or (x["more"] and x["nextOffset"] >= 65536)):
        raise ValueError()
    return dict(state="completed", taskId=x["taskId"], text=data.decode("utf-8"), offset=x["offset"],
                nextOffset=x["nextOffset"], more=x["more"], truncated=x["truncated"])


def _绑定结果(命令, x):
    # 仅显式 reply 输出该次答复。短回执不接受正文、原码、凭据或内部定位。
    if not isinstance(x, dict):
        raise ValueError()
    状态 = x.get("state")
    op = 命令["op"]
    if x == {"state": "unavailable"} and op in ("apply", "status", "dispatch", "task", "wait", "result", "evidence", "reply"):
        return x
    if op in _交付帧:
        if len(json.dumps(x, separators=(",", ":")).encode()) + 1 > _交付帧[op]:
            raise ValueError()
        if op == "reply":
            return _答复页(命令, x)
        if op == "result" and x.get("taskId") == 命令["taskId"] and _交付摘要有效(x):
            return x
        if op == "evidence" and _交付页有效(命令, x):
            return x
        raise ValueError()
    if x == {"state": "limit"} and op in ("apply", "dispatch"):
        return x
    if op == "dispatch" and x == {"state": "conflict"}:
        return x
    if op in ("dispatch", "task", "wait") and x.get("taskId") == 命令["taskId"]:
        if (op == "wait" and 状态 == "wait_elapsed" and set(x) == {"state", "taskId", "progress", "canResume"}
                and x["progress"] in ("accepted", "running") and x["canResume"] is True):
            return x
        if set(x) == {"state", "taskId"}:
            if op != "wait" and 状态 in ("accepted", "running"):
                return x
            if 状态 in ("completed", "failed", "interrupted", "timeout", "expired_unclaimed", "not_sent", "needs_review"):
                return x
    if op == "logout" and x == {"state": "closed"}:
        return x
    if op == "apply" and 状态 == "pending" and isinstance(x.get("requestId"), str) and _绑定编号.fullmatch(x["requestId"]):
        if set(x) == {"state", "requestId", "confirmBy"} and type(x["confirmBy"]) is int and 0 < x["confirmBy"] < 2**53:
            return x
    if op == "status":
        if 状态 in ("inactive", "rejected") and set(x) == {"state"}:
            return x
        if 状态 == "pending" and set(x) == {"state", "confirmBy"} and type(x["confirmBy"]) is int and 0 < x["confirmBy"] < 2**53:
            return x
        if 状态 == "approved" and set(x) == {"state", "actions", "expiresAt"} and x["actions"] in (
                ["status"], ["dispatch", "status"], ["dispatch", "status", "result", "evidence"], ["dispatch", "status", "reply"]):
            if type(x["expiresAt"]) is int and 0 < x["expiresAt"] < 2**53:
                return x
    raise ValueError()


def _保护绑定数据(data, 解开=False):
    # 仅用当前 Windows 用户的 DPAPI，不弹出对话框，不回退到明文。
    import ctypes as c

    class Blob(c.Structure):
        _fields_ = [("size", c.c_uint32), ("ptr", c.c_void_p)]

    api = c.WinDLL("crypt32.dll", winmode=0x800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
    处理 = api.CryptUnprotectData if 解开 else api.CryptProtectData
    处理.argtypes = [c.POINTER(Blob), c.c_void_p, c.POINTER(Blob), c.c_void_p, c.c_void_p, c.c_uint32, c.POINTER(Blob)]
    释放 = c.WinDLL("kernel32.dll", winmode=0x800).LocalFree
    释放.argtypes, 释放.restype = [c.c_void_p], c.c_void_p
    输入 = c.create_string_buffer(data)
    原 = Blob(len(data), c.addressof(输入))
    结果 = Blob()
    try:
        if not 处理(c.byref(原), None, None, None, None, 1, c.byref(结果)):
            raise ValueError()
        return c.string_at(结果.ptr, 结果.size)
    finally:
        c.memset(原.ptr, 0, 原.size)
        if 结果.ptr:
            c.memset(结果.ptr, 0, 结果.size)
            释放(结果.ptr)


def _绑定目录():
    # 只访问启动器明确提供的专用目录，不按 cwd、项目名或最近使用的身份猜测。
    原 = os.environ.get("DSH_WAYBILL_PROFILE", "")
    路径 = Path(原)
    if (sys.platform != "win32" or not re.fullmatch(r"[a-zA-Z]:", 路径.drive) or not 路径.is_absolute()
            or 路径 == 路径.parent or ":" in 原[2:] or ".." in 路径.parts or not 路径.is_dir()
            or 路径.resolve(strict=True) != 路径 or 路径.lstat().st_file_attributes & 0x400):
        raise ValueError()
    return 路径


def _核对当前脚本():
    # 只同当前正在运行的脚本进行路径比较，不探测环境变量指定的其他文件。
    入口 = os.environ.get("DSH_WAYBILL_CLIENT", "")
    if not 入口:
        return "not_configured"
    路径 = Path(入口)
    if not 路径.is_absolute() or ".." in 路径.parts or 路径 != Path(__file__):
        return "mismatch"
    return "matched"


def _管道输入():
    # 非交互也可能是普通文件。只看描述符类型，不消费任何输入，无法判定上游是否可信。
    try:
        return not sys.stdin.isatty() and stat.S_ISFIFO(os.fstat(sys.stdin.fileno()).st_mode)
    except (AttributeError, OSError, ValueError):
        return None


def _登记外观(编号):
    """指定目录、指定公开编号。只看文件元数据，不枚举、不解密、不联网。"""
    if sys.platform != "win32":
        return "unsupported", None
    if not os.environ.get("DSH_WAYBILL_PROFILE"):
        return "not_configured", None
    try:
        目录 = _绑定目录()
    except (ValueError, OSError, RuntimeError):
        return "invalid", None
    if not 编号:
        return "configured", None
    try:
        s = (目录 / (编号 + ".dpapi")).lstat()
        if (s.st_nlink != 1 or s.st_file_attributes & 0x400 or not stat.S_ISREG(s.st_mode)
                or not 0 < s.st_size <= 4096):
            return "configured", "invalid"
        return "configured", "present_unverified"
    except FileNotFoundError:
        return "configured", "absent"
    except (ValueError, OSError):
        return "configured", "unknown"


def _接入检查(args):
    # 与 help、handshake 分开。这里检查当前进程的 Windows 分次调用条件，不接收绑定码。
    if args != ["--json"] and not (len(args) == 3 and args[:2] == ["--json", "--client-id"]
                                     and _绑定编号.fullmatch(args[2])):
        _绑定输出(ok=False, code="invalid_argument", next="只支持 check --json，可追加 --client-id 和本次登记的公开编号。")
        return 2
    入口 = _核对当前脚本()
    端口 = os.environ.get(_握手端口变量, "")
    端口状态 = ("not_configured" if not 端口 else
              "configured" if re.fullmatch(r"[1-9][0-9]{0,4}", 端口) and int(端口) <= 65535 else "invalid")
    管道 = _管道输入()
    目录 = 身份 = None
    if 入口 != "matched":
        原因, 建议 = "client_entry", "先在调用程序中核对已批准的配套脚本入口，再重新检查。"
    elif 端口状态 != "configured":
        原因, 建议 = "port_entry", "请在调用程序中配置已核实的本机服务端口，再重新检查。"
    else:
        目录, 身份 = _登记外观(args[2] if len(args) == 3 else None)
        if 目录 == "unsupported":
            原因, 建议 = "unsupported", "当前平台不支持 Windows 分次登记。请核对调用方式。"
        elif 目录 != "configured":
            原因, 建议 = "profile", "请由维护者准备本次调用专用的身份目录，并确认当前进程已使用该目录。"
        elif 身份 is None:
            原因, 建议 = "identity_unknown", "未指定本次登记的公开编号。请向启动器核对，未登记时先请用户确认登记。"
        elif 身份 == "absent":
            原因, 建议 = "identity_missing", "指定的登记文件不存在。请核对原编号和目录，不要重复申请。"
        elif 身份 != "present_unverified":
            原因, 建议 = "identity_unverified", "无法核对登记文件。请保留现场，让维护者检查原登记。"
        elif 管道 is not True:
            原因, 建议 = "input_channel", "未检测到输入管道。请使用受信启动器，不要把绑定码填入命令行。"
        else:
            原因, 建议 = "local_only", "本地条件初查通过。登记有效性与管道来源未验证，仍需核对握手和申请权限。"
    _绑定输出(ok=True, offline=True, clientVersion=__version__, code=原因,
            clientReady=True, clientEntry=入口, port=端口状态, profile=目录, identityFile=身份,
            hostChecked=False, hostReachable=None, compatible=None, identityReady=None,
            stdinPipe=管道, controlledInput=None,
            canApply=None if 原因 in ("local_only", "identity_unknown", "identity_unverified") else False,
            next=建议)
    return 0


def _检查绑定身份(x, 登记):
    if not isinstance(x, dict) or set(x) != ({"credential", "clientId", "expiresAt"} | ({"instanceId"} if 登记 else set())):
        raise ValueError()
    if not (_绑定编号.fullmatch(x["clientId"]) and re.fullmatch(r"[A-Za-z0-9_-]{43}", x["credential"])
            and type(x["expiresAt"]) is int and 0 < x["expiresAt"] < 2**53
            and (not 登记 or _绑定编号.fullmatch(x["instanceId"]))):
        raise ValueError()


def _读绑定身份(文件, 编号, 端口):
    s = 文件.lstat()
    if s.st_nlink != 1 or s.st_file_attributes & 0x400 or not 文件.is_file() or not 0 < s.st_size <= 4096:
        raise ValueError()
    with 文件.open("rb") as f:
        data = f.read(4097)
    if len(data) != s.st_size:
        raise ValueError()
    x = json.loads(_保护绑定数据(data, True).decode("ascii"), object_pairs_hook=_握手读无重复对象)
    if not isinstance(x, dict) or x.pop("port", None) != 端口:
        raise ValueError()
    _检查绑定身份(x, True)
    if x["clientId"] != 编号 or x["expiresAt"] <= time.time() * 1000:
        raise ValueError()
    return x


def _绑定传输(端口, 模式, 目录=None, 身份=None, 命令=None, 文件=None, 发送前=None):
    """单次命令只返回通过协议核对的对象，让调用方按操作阶段生成回执。"""
    登记, 单次 = 模式 == "binding-open", 模式 == "binding-call"
    协议 = "waybill-open-v1" if 登记 else "waybill-call-v1" if 单次 else "waybill-client-v1"
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        读取器 = _握手读取器(s, time.monotonic() + 5)
        s.settimeout(5)
        s.connect(("127.0.0.1", int(端口)))
        s.sendall((f"GET /api/waybill/client HTTP/1.1\r\nHost: 127.0.0.1:{端口}\r\n"
                   f"Connection: Upgrade\r\nUpgrade: {协议}\r\n\r\n").encode("ascii"))
        if 读取器.读行(128) != b"HTTP/1.1 101 Switching Protocols":
            raise ValueError()
        for header in (b"Connection: Upgrade", b"Upgrade: " + 协议.encode(), b"Cache-Control: no-store", b""):
            if 读取器.读行(128) != header:
                raise ValueError()

        def 接收(上限=513):
            # 升级后的协议逐行分隔，与 HTTP 头的 CRLF 分开。
            while b"\n" not in 读取器.缓冲:
                if not 读取器._读(上限 - len(读取器.缓冲)):
                    raise ValueError()
            raw, _, 剩余 = 读取器.缓冲.partition(b"\n")
            if len(raw) + 1 > 上限 or 剩余:
                raise ValueError()
            读取器.缓冲.clear()
            return json.loads(raw.decode("ascii"), object_pairs_hook=_握手读无重复对象)

        if 单次:
            if 接收() != {"instanceId": 身份["instanceId"]}:
                raise ValueError()
        else:
            身份 = 接收()
            _检查绑定身份(身份, 登记)

        def 请求(命令):
            # 只给有界等待增加接收预算，发送、握手和旧命令仍用原时限。
            等待秒 = 命令["waitSeconds"] if 命令.get("op") == "wait" else 0
            读取器.截止 = time.monotonic() + 5 + 等待秒
            s.settimeout(5)
            数据 = json.dumps({**命令, "credential": 身份["credential"]}, separators=(",", ":"))
            包 = 数据.encode("ascii") + b"\n"
            if 发送前 is not None:
                发送前()
            s.sendall(包)
            return 接收(_交付帧.get(命令["op"], 513))

        if 单次:
            结果 = _绑定结果(命令, 请求({**命令, "clientId": 身份["clientId"]}))
            if 命令["op"] == "logout":
                文件.unlink(missing_ok=True)
            return 结果
        if 登记:
            if 身份["expiresAt"] <= time.time() * 1000:
                raise ValueError()
            data = _保护绑定数据(json.dumps({**身份, "port": 端口}).encode("ascii"))
            文件 = 目录 / (身份["clientId"] + ".dpapi")
            with 文件.open("xb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
        if 请求({"op": "ready"}) != {"state": "ready"}:
            raise ValueError()
        _绑定输出(state="ready", clientId=身份["clientId"], expiresAt=身份["expiresAt"])
        if 登记:
            return 0
        while True:
            raw = sys.stdin.buffer.readline(131073)
            if not raw:
                return 0
            命令 = _绑定命令(raw)
            结果 = _绑定结果(命令, 请求(命令))
            _绑定输出(**结果)
            if 命令["op"] == "logout":
                return 0


def _绑定会话入口(args, 模式="binding-session"):
    """临时长连接与分次命令使用不同协议，均不自动重连或补投。"""
    端口 = os.environ.get(_握手端口变量, "")
    登记, 单次 = 模式 == "binding-open", 模式 == "binding-call"
    if (args[:1] != ["--json"] or len(args) != (2 if 单次 else 1) or (单次 and not _绑定编号.fullmatch(args[1]))
            or sys.stdin.isatty() or not re.fullmatch(r"[1-9][0-9]{0,4}", 端口) or int(端口) > 65535):
        _绑定输出(state="invalid_config")
        return 2
    try:
        if 登记 or 单次:
            目录 = _绑定目录()
        if 单次:
            文件 = 目录 / (args[1] + ".dpapi")
            身份 = _读绑定身份(文件, args[1], 端口)
            命令 = _绑定命令(sys.stdin.buffer.readline(131073))
            结果 = _绑定传输(端口, 模式, 身份=身份, 命令=命令, 文件=文件)
            _绑定输出(**结果)
            return 0
        return _绑定传输(端口, 模式, 目录=目录 if 登记 else None)
    except (OSError, ValueError, TypeError, RuntimeError, ImportError, _握手超时, _握手响应无效):
        _绑定输出(state="failed")
        return 1


_申请开头 = "请只申请 Waybill 对话绑定。仅用已核准、已配置的本机客户端，经受控标准输入提交下面一行 JSON。没有安全输入通道就停止，不搜索或修改配置。"
_申请结尾 = "不要把原码写入命令行、环境变量、文件或日志，不要回显或转发。只报告申请状态和客户端编号，等待我在面板确认。不要派单。"


def _申请输入(raw):
    """只接收整段标准指令或单条申请，禁止从一段聊天记录中搜索绑定码。"""
    if len(raw) > 2048:
        raise ValueError()
    行 = raw.decode("utf-8").replace("\r\n", "\n").removesuffix("\n").split("\n")
    if len(行) == 3 and 行[0] == _申请开头 and 行[2] == _申请结尾:
        行 = 行[1:2]
    if len(行) != 1 or "\r" in 行[0]:
        raise ValueError()
    命令 = _绑定命令(行[0].encode("utf-8") + b"\n")
    if 命令["op"] != "apply":
        raise ValueError()
    return 命令


# 0.8 接入01 / 身份01。来源只用于区分对话，不能用来授权或查找其他客户端身份。
_Codex编号 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")


def _Codex来源(事件=None):
    """每次从当前调用取得完整来源。钩子可能没有命令进程的环境变量。"""
    环境号 = os.environ.get("CODEX_THREAD_ID")
    if 事件 is None:
        编号 = 环境号
    else:
        if (not isinstance(事件, dict) or 事件.get("hook_event_name") != "UserPromptSubmit"
                or 事件.get("agent_id") is not None or 事件.get("agent_type") is not None
                or not isinstance(事件.get("turn_id"), str) or not _Codex编号.fullmatch(事件["turn_id"])):
            return None
        编号 = 事件.get("session_id")
        if 环境号 is not None and 环境号 != 编号:
            return None
    if not isinstance(编号, str) or not _Codex编号.fullmatch(编号):
        return None
    return ("codex", 编号)


def _来源短号(来源):
    # 仅用于脱敏比对。不得将截断摘要用作唯一键、档案号或持有证明。
    return hashlib.sha256(("\0".join(来源)).encode("ascii")).hexdigest()[:12]


def _Codex检查(args):
    if args != ["--json"]:
        _绑定输出(ok=False, code="invalid_arguments")
        return 2
    来源 = _Codex来源()
    入口 = _核对当前脚本()
    端口 = os.environ.get(_握手端口变量, "")
    try:
        摘要 = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    except OSError:
        摘要 = None
    _绑定输出(ok=来源 is not None and 摘要 is not None, offline=True, program="codex", codexProbeVersion=1,
            sourceHint=_来源短号(来源) if 来源 else None, sourceVerified=False,
            clientVersion=__version__, clientSha256=摘要, clientEntry=入口,
            portConfigured=bool(re.fullmatch(r"[1-9][0-9]{0,4}", 端口) and int(端口) <= 65535),
            profileConfigured=bool(os.environ.get("DSH_WAYBILL_PROFILE")),
            hostChecked=False, canApply=False, submitted=False)
    return 0 if 来源 and 摘要 else 2


_Codex样本 = "0" * 22 + "." + "0" * 32


def _Codex读申请(raw):
    """只提取本次提交的完整三行指令。返回未验证的来源和本轮编号，不授予任何权限。"""
    if len(raw) > 16384:
        return None
    事件 = json.loads(raw.decode("utf-8"), object_pairs_hook=_握手读无重复对象)
    if not isinstance(事件, dict) or 事件.get("hook_event_name") != "UserPromptSubmit":
        return None
    文本 = 事件.get("prompt")
    if not isinstance(文本, str) or not 文本.startswith(_申请开头) or _Codex样本 not in 文本:
        return None
    行 = 文本.replace("\r\n", "\n").removesuffix("\n").split("\n")
    if len(行) != 3 or 行[0] != _申请开头 or 行[2] != _申请结尾:
        return None
    申请 = _申请输入(文本.encode("utf-8"))
    来源 = _Codex来源(事件)
    return 来源, 事件.get("turn_id") if 来源 else None, 申请


def _Codex消息检查(args):
    """只识别公开固定样本。与真实登记、申请和派单完全隔离。"""
    if args or _管道输入() is not True:
        return 0
    try:
        收到 = _Codex读申请(sys.stdin.buffer.read(16385))
        if 收到 is None:
            return 0
        来源, _, 申请 = 收到
        if 申请["code"] != _Codex样本:
            return 0
        摘要 = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    except (ValueError, OSError, RecursionError, AttributeError):
        return 0
    # 仅阻止离线样本进入模型。没有确认来源的样本也不继续。
    结果 = "source=" + _来源短号(来源) if 来源 else "source_unavailable"
    _绑定输出(decision="block", reason="Waybill 离线自检 " + 结果 + "，未提交申请 build=" + 摘要)
    return 0


def _准备分次(args):
    端口 = os.environ.get(_握手端口变量, "")
    if (len(args) != 2 or args[0] != "--json" or not _绑定编号.fullmatch(args[1])
            or _核对当前脚本() != "matched" or _管道输入() is not True
            or not re.fullmatch(r"[1-9][0-9]{0,4}", 端口) or int(端口) > 65535):
        raise ValueError()
    目录 = _绑定目录()
    身份 = _读绑定身份(目录 / (args[1] + ".dpapi"), args[1], 端口)
    return 端口, 身份, 目录


_分次异常 = (OSError, ValueError, TypeError, RuntimeError, ImportError, _握手超时, _握手响应无效)


def _申请入口(args):
    已尝试 = False

    def 发送前():
        nonlocal 已尝试
        已尝试 = True

    try:
        端口, 身份, _ = _准备分次(args)
        命令 = _申请输入(sys.stdin.buffer.read(2049))
        结果 = _绑定传输(端口, "binding-call", 身份=身份, 命令=命令, 发送前=发送前)
    except _分次异常:
        if 已尝试:
            _绑定输出(state="unknown", clientId=身份["clientId"], next="先在面板核对申请，勿重发。")
            return 1
        _绑定输出(state="not_submitted", next="请核对本机接入、登记和输入。未提交申请。")
        return 2
    if 结果["state"] == "pending":
        _绑定输出(**结果, clientId=身份["clientId"], next="请用户在面板核对编号并确认。")
        return 0
    _绑定输出(**结果, clientId=身份["clientId"], next="未得到待确认回执。先核对面板，不要重复提交。")
    return 1


def _工作输入(raw):
    if len(raw) > 131072:
        raise ValueError()
    x = json.loads(raw.decode("utf-8"), object_pairs_hook=_握手读无重复对象)
    if (not isinstance(x, dict) or not isinstance(x.get("ref"), str)
            or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", x["ref"])):
        raise ValueError()
    op = x.get("op")
    if op == "read":
        x.setdefault("offset", 0)
        x.setdefault("limit", 2048)
        if (set(x) != {"op", "ref", "offset", "limit"} or not _交付整数(x["offset"])
                or x["offset"] >= 65536 or type(x["limit"]) is not int or not 4 <= x["limit"] <= 65536):
            raise ValueError()
    elif op in ("send", "resume"):
        x.setdefault("waitSeconds", 900)
        字段 = {"op", "ref", "waitSeconds"}
        if op == "send":
            字段.update(("requestId", "text"))
        if set(x) != 字段 or type(x["waitSeconds"]) is not int or not 0 <= x["waitSeconds"] <= 28800:
            raise ValueError()
    else:
        raise ValueError()
    return x


def _工作记录(目录, 身份, x):
    # 同一登记下短号只能使用一次。正文、凭据、答复不进记录。独占创建并确认落盘后才允许发单。
    范围 = dict(version=1, clientId=身份["clientId"], instanceId=身份["instanceId"], ref=x["ref"])
    名 = hashlib.sha256((身份["clientId"] + "/" + x["ref"]).encode("ascii")).hexdigest()
    文件 = 目录 / ("work-" + 名 + ".wb")
    if x["op"] == "send":
        单 = dict(requestId=x["requestId"], taskId=str(uuid.uuid4()))
        原文 = json.dumps(dict(op="dispatch", **单, text=x["text"]), ensure_ascii=False).encode("utf-8")
        命令 = _绑定命令(原文 + b"\n")
        密文 = _保护绑定数据(json.dumps({**范围, **单}).encode("ascii"))
        with 文件.open("xb") as f:
            f.write(密文)
            f.flush()
            os.fsync(f.fileno())
    else:
        命令 = None
    现 = 文件.lstat()
    if (现.st_nlink != 1 or 现.st_file_attributes & 0x400 or not stat.S_ISREG(现.st_mode)
            or not 0 < 现.st_size <= 4096):
        raise ValueError()
    with 文件.open("rb") as f:
        data = f.read(4097)
    if len(data) != 现.st_size or (命令 and data != 密文):
        raise ValueError()
    d = json.loads(_保护绑定数据(data, True).decode("ascii"), object_pairs_hook=_握手读无重复对象)
    if (not isinstance(d, dict) or set(d) != set(范围) | {"requestId", "taskId"}
            or any(d[k] != v for k, v in 范围.items())
            or not all(isinstance(d[k], str) and _绑定编号.fullmatch(d[k]) for k in ("requestId", "taskId"))):
        raise ValueError()
    return dict(requestId=d["requestId"], taskId=d["taskId"]), 命令


def _读取工作答复(调, 单, x):
    # 有界、按字节收取。中途失权或错页时不对外输出已经缓存的部分。
    块 = []
    起, 余 = x["offset"], x["limit"]
    for _ in range(9):
        页 = 调(dict(op="reply", **单, offset=起, limit=min(余, 8192)))
        if 页["state"] != "completed":
            return 页
        if 块 and 截断 != 页["truncated"]:
            raise ValueError()
        截断 = 页["truncated"]
        块.append(页["text"])
        余 -= 页["nextOffset"] - 起
        起 = 页["nextOffset"]
        if not 页["more"] or 余 < 4:
            break
    return {**页, "offset": x["offset"], "text": "".join(块)}


def _工作入口(args):
    已尝试 = False
    阶段 = "input"

    def 发送前():
        nonlocal 已尝试
        已尝试 = True

    try:
        端口, 身份, 目录 = _准备分次(args)
        x = _工作输入(sys.stdin.buffer.read(131073))
        阶段 = "reserve" if x["op"] == "send" else "lookup"
        单, 命令 = _工作记录(目录, 身份, x)

        def 调(指令):
            if 身份["expiresAt"] <= time.time() * 1000:
                raise ValueError()
            return _绑定传输(端口, "binding-call", 身份=身份, 命令=指令,
                         发送前=发送前 if 指令["op"] == "dispatch" else None)

        if x["op"] == "read":
            结果 = _读取工作答复(调, 单, x)
        else:
            if 命令:
                阶段 = "authorize"
                授权 = 调(dict(op="status", requestId=单["requestId"]))
                if (授权["state"] != "approved" or 授权["actions"] != ["dispatch", "status", "reply"]
                        or 授权["expiresAt"] <= time.time() * 1000):
                    _绑定输出(state="not_submitted", next="未确认原对话授权，未派单。请核对申请和期限。")
                    return 2
                阶段 = "dispatch"
                结果 = 调(命令)
            if not 命令 or 结果["state"] in ("accepted", "running"):
                阶段 = "wait"
                结果 = 调(dict(op="wait", **单, waitSeconds=x["waitSeconds"]))
    except _分次异常 as e:
        if 阶段 == "reserve" and isinstance(e, FileExistsError):
            _绑定输出(state="already_recorded", next="短号已留用。只用原短号续等，不另派。")
            return 1
        if 阶段 in ("lookup", "wait") or 已尝试:
            _绑定输出(state="unknown", next="核对原登记和原短号。不能确认时请人工核查，不要重派。")
            return 1
        _绑定输出(state="not_submitted", next="本次未提交。请核对输入、登记及本地记录。")
        return 2
    _绑定输出(**结果)
    return 0


def main() -> int:
    argv = sys.argv[1:]
    if argv and argv[0] == "codex-check":
        return _Codex检查(argv[1:])
    if argv and argv[0] == "codex-prompt-check":
        return _Codex消息检查(argv[1:])
    if argv and argv[0] == "help":
        return _公开帮助入口(argv[1:])
    if argv and argv[0] == "work":
        return _工作入口(argv[1:])
    if argv and argv[0] == "apply":
        return _申请入口(argv[1:])
    if argv and argv[0] == "check":
        return _接入检查(argv[1:])
    if argv and argv[0] == "handshake":
        return _公开握手入口(argv[1:])
    if argv and argv[0] in ("binding-session", "binding-open", "binding-call"):
        return _绑定会话入口(argv[1:], argv[0])
    ap = argparse.ArgumentParser(description="dsh-it-master 通用客户端")
    ap.add_argument("命令", choices=_旧版本机命令)
    ap.add_argument("--目标", default="proj-b", help="队列名：" + " / ".join(队列表))
    ap.add_argument("--队列", default=None, help="直接给队列目录，优先于 --目标")
    ap.add_argument("--编号", default=None)
    ap.add_argument("--内容", default=None)
    ap.add_argument("--原因", default="")
    ap.add_argument("--超时", type=int, default=900)
    ap.add_argument("--观察秒", type=int, default=60, help="中断后等终态秒数")
    ap.add_argument("--保留", type=int, default=20)
    ap.add_argument("--不等", action="store_true", help="派单后立刻返回，不阻塞")
    ap.add_argument("--不要直接执行前缀", action="store_true")
    ap.add_argument("--不要diff", action="store_true")
    # 可信人工恢复
    ap.add_argument("--操作人", default=None)
    ap.add_argument("--依据", default=None)
    ap.add_argument("--锁令牌", default=None)
    ap.add_argument("--工作区", default=None)
    ap.add_argument("--分支", default=None)
    ap.add_argument("--管理目录", default=None,
                    help="人工恢复指令目录（默认 ~/.dsh-waybill-admin）")
    ap.add_argument("--阻塞事件ID", default=None,
                    help="状态文件里的 阻塞事件ID（不给就自动从状态文件读）")
    a = ap.parse_args()

    队列 = _队列(a.目标, a.队列)

    if a.命令 == "解除阻塞":
        if not (a.编号 and a.操作人 and a.依据 and a.锁令牌):
            print(json.dumps({"错误": "需要 --编号 --操作人 --依据 --锁令牌"},
                             ensure_ascii=False)); return 2
        阻塞事件ID = a.阻塞事件ID or str(查状态(队列, a.编号).get("阻塞事件ID") or "")
        if not 阻塞事件ID:
            print(json.dumps({"错误": "缺少 阻塞事件ID：请确认任务已进入阻塞 / 等待核查（状态文件里有 阻塞事件ID）"},
                             ensure_ascii=False)); return 2
        管理目录 = Path(a.管理目录) if a.管理目录 else (Path.home() / ".dsh-waybill-admin")
        p = 解除阻塞(管理目录, a.编号, 操作人=a.操作人, 依据=a.依据,
                    锁令牌=a.锁令牌, 工作区=a.工作区 or "", 分支=a.分支 or "",
                    阻塞事件ID=阻塞事件ID)
        print(json.dumps({"解除指令": str(p),
                          "说明": "插件下一次扫描会核实编号/锁令牌/已核实项/阻塞事件ID后解除"}, ensure_ascii=False))
        return 0

    if a.命令 == "概况":
        print(json.dumps(概况(队列), ensure_ascii=False)); return 0
    if a.命令 == "清理":
        print(json.dumps({"删除文件数": 清理(队列, a.保留)}, ensure_ascii=False)); return 0

    if a.命令 == "派":
        if not a.内容:
            print(json.dumps({"错误": "缺 --内容"}, ensure_ascii=False)); return 2
        编号 = 派(队列, a.内容, 直接执行=not a.不要直接执行前缀,
                   要diff=not a.不要diff)
        if a.不等:
            print(json.dumps({"编号": 编号, "状态": 状态_排队中,
                              "提示": "用 取 --编号 " + 编号 + " 跟进"}, ensure_ascii=False))
            return 0
        r = 取结果(队列, 编号, 超时秒=a.超时)
        print(json.dumps(r, ensure_ascii=False))
        if r["状态"] == 状态_已完成:
            return 0
        return 3 if r["状态"] == 状态_等待超时 else 1

    if a.命令 == "状态":
        if not a.编号:
            print(json.dumps({"错误": "缺 --编号"}, ensure_ascii=False)); return 2
        print(json.dumps(查状态(队列, a.编号), ensure_ascii=False)); return 0

    if a.命令 == "取":
        if not a.编号:
            print(json.dumps({"错误": "缺 --编号"}, ensure_ascii=False)); return 2
        r = 取结果(队列, a.编号, 超时秒=a.超时)
        print(json.dumps(r, ensure_ascii=False))
        if r["状态"] == 状态_已完成:
            return 0
        return 3 if r["状态"] == 状态_等待超时 else 1

    if a.命令 == "中断":
        if not a.编号:
            print(json.dumps({"错误": "缺 --编号"}, ensure_ascii=False)); return 2
        r = 中断(队列, a.编号, 原因=a.原因, 超时秒=a.观察秒)
        print(json.dumps(r, ensure_ascii=False))
        return 0 if r["状态"] == 状态_已中断 else 1

    if a.命令 == "催":
        if not a.编号 or not a.内容:
            print(json.dumps({"错误": "缺 --编号 或 --内容"}, ensure_ascii=False)); return 2
        r = 催(队列, a.编号, a.内容)
        print(json.dumps(r, ensure_ascii=False))
        return 0 if r.get("状态") == "已插话" else 1

    return 2


if __name__ == "__main__":
    sys.exit(main())

# -*- coding: utf-8 -*-
r"""it_master.py —— dsh-it-master 的通用客户端。

让外部程序（Codex / 任意脚本）给常驻 DSH 会话派活、查状态、取结果、中断、催问。

与早期的 dsh-it-master 客户端协议完全一致，区别只有三点：

  1. 队列按名字寻址（--目标 proj-b / --目标 proj-a），不再写死路径
  2. 派单时统一加【直接执行】前缀 —— 否则目标会话会先给方案然后停下等确认
     （有些项目的 AGENTS.local.md 里写着「未明确说直接执行时先给方案」，不加前缀它会先出方案然后停下）
  3. 叮嘱里要求把 git diff 落盘，强模型才能真审代码，而不是只审一段文字

所有命令都往 stdout 打一行 JSON，退出码 0=成功 / 1=任务失败或超时 / 2=参数或环境错误。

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
import json
import random
import string
import sys
import time
from datetime import datetime
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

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


def main() -> int:
    ap = argparse.ArgumentParser(description="dsh-it-master 通用客户端")
    ap.add_argument("命令", choices=["派", "状态", "取", "中断", "催", "概况", "清理", "解除阻塞"])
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

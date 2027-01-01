"""0.8 Codex 固定入口的离线验证。只支持来源检查和固定样本，不能申请或派单。"""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


def _唯一(项):
    结果 = dict(项)
    if len(结果) != len(项):
        raise ValueError()
    return 结果


def _读取(路径, 上限):
    属性 = 路径.lstat()
    if (not stat.S_ISREG(属性.st_mode) or 属性.st_size > 上限
            or getattr(属性, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError()
    with 路径.open("rb") as f:
        数据 = f.read(上限 + 1)
    if len(数据) != 属性.st_size:
        raise ValueError()
    return 数据


def _选择():
    # 安装根及清单由安装流程负责保护。摘要防止版本混用，不能证明安装来源可信。
    根 = Path(__file__).parent
    if not 根.is_absolute() or 根.resolve(strict=True) != 根:
        raise ValueError()
    清单 = json.loads(_读取(根 / "active.json", 1024).decode("utf-8"), object_pairs_hook=_唯一)
    if (not isinstance(清单, dict) or set(清单) != {"format", "codexProbeVersion", "sha256"}
            or any(type(清单[k]) is not int or 清单[k] != 1 for k in ("format", "codexProbeVersion"))
            or not isinstance(清单["sha256"], str) or not re.fullmatch("[0-9a-f]{64}", 清单["sha256"])):
        raise ValueError()
    摘要 = 清单["sha256"]
    # 清单不接受可执行路径、参数或服务地址。每个版本独立、只读，切换只替换清单。
    脚本 = 根 / ("client-" + 摘要 + ".py")
    if hashlib.sha256(_读取(脚本, 1024 * 1024)).hexdigest() != 摘要:
        raise ValueError()
    return 脚本, 摘要


def _检查(样本):
    消息 = 样本 is not None
    脚本, 摘要 = _选择()
    # 不采用旧进程继承的客户端、端口或身份目录。实际申请协议未接入。
    env = {k: v for k, v in os.environ.items() if k.upper() in
           {"SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "TEMP", "TMP", "CODEX_THREAD_ID"}}
    env["DSH_WAYBILL_CLIENT"] = str(脚本)
    参数 = ["codex-prompt-check"] if 消息 else ["codex-check", "--json"]
    子 = subprocess.run([sys.executable, "-I", "-B", str(脚本), *参数],
                       input=样本 if 消息 else b"", env=env,
                       cwd=脚本.parent, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3)
    if 消息 and not 子.stdout and 子.returncode == 0:
        return None
    结果 = json.loads(子.stdout, object_pairs_hook=_唯一)
    if not isinstance(结果, dict):
        raise ValueError()
    if 消息:
        if (子.returncode or 结果.get("decision") != "block"
                or not re.fullmatch(r"Waybill 离线自检 (?:source=[0-9a-f]{12}|source_unavailable)，未提交申请 build=" + 摘要,
                                    结果.get("reason", ""))):
            raise ValueError()
        return dict(decision="block", reason=结果["reason"][:-64] + 摘要[:12])
    if (子.returncode not in (0, 2) or 结果.get("clientSha256") != 摘要 or 结果.get("clientEntry") != "matched"
            or 结果.get("offline") is not True or 结果.get("canApply") is not False
            or 结果.get("submitted") is not False or 结果.get("codexProbeVersion") != 1):
        raise ValueError()
    return 结果


def _本轮样本():
    if not stat.S_ISFIFO(os.fstat(sys.stdin.fileno()).st_mode):
        return None
    raw = sys.stdin.buffer.read(16385)
    标记 = "0" * 22 + "." + "0" * 32
    if len(raw) > 16384 or 标记.encode("ascii") not in raw:
        return None
    事件 = json.loads(raw.decode("utf-8"), object_pairs_hook=_唯一)
    if not isinstance(事件, dict) or 事件.get("hook_event_name") != "UserPromptSubmit":
        return None
    文本 = 事件.get("prompt")
    if not isinstance(文本, str):
        return None
    行 = 文本.replace("\r\n", "\n").removesuffix("\n").split("\n")
    if len(行) != 3 or 行[1] != '{"op":"apply","code":"' + 标记 + '"}':
        return None
    # 不向客户端传递工作目录、历史位置和其他宿主元数据。
    字段 = ("hook_event_name", "session_id", "turn_id", "agent_id", "agent_type", "prompt")
    return json.dumps({k: 事件[k] for k in 字段 if k in 事件}, ensure_ascii=False).encode("utf-8")


def main():
    消息 = sys.argv[1:] == ["codex-prompt-check"]
    if not 消息 and sys.argv[1:] != ["codex-check", "--json"]:
        return 2
    try:
        样本 = _本轮样本() if 消息 else None
        if 消息 and 样本 is None:
            return 0
        结果 = _检查(样本)
    except (ValueError, TypeError, OSError, RuntimeError, subprocess.SubprocessError):
        if 消息:
            return 0  # 不能因离线实验入口损坏中断其他用户消息
        结果 = dict(ok=False, offline=True, code="entry_unavailable", canApply=False, submitted=False)
    if 结果 is not None:
        print(json.dumps(结果, separators=(",", ":")), flush=True)
    return 0 if 消息 or 结果.get("ok") else 2


if __name__ == "__main__":
    sys.exit(main())

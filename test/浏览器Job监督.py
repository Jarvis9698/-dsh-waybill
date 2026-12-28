"""测试专用：Windows Job Object 监督器，校验并清理本轮受管目录，无第三方依赖。

只操作本进程创建的 Job Object、受控助手和受管轮次目录；不按 PID 或进程名称扫描/终止
其它进程，也不接受任意外部删除路径。stdin 首行是启动配置；之后用非阻塞管道轮询。
"""
import ctypes
import hashlib
import json
import msvcrt
import os
import re
import stat
import shutil
import subprocess
import sys
import time
from ctypes import wintypes

if sys.platform != "win32":
    sys.stderr.write("浏览器Job监督器仅支持 Windows\n")
    sys.exit(90)

KERNEL32 = ctypes.WinDLL("kernel32", use_last_error=True)
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JobObjectBasicAccountingInformation = 1
JobObjectExtendedLimitInformation = 9
FILE_ATTRIBUTE_REPARSE_POINT = 0x0400
轮次重试次数 = 8
轮次重试间隔 = 0.12

class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]

class IO_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("ReadOperationCount", ctypes.c_uint64),
        ("WriteOperationCount", ctypes.c_uint64),
        ("OtherOperationCount", ctypes.c_uint64),
        ("ReadTransferCount", ctypes.c_uint64),
        ("WriteTransferCount", ctypes.c_uint64),
        ("OtherTransferCount", ctypes.c_uint64),
    ]

class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]

class JOBOBJECT_BASIC_ACCOUNTING_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("TotalUserTime", ctypes.c_int64),
        ("TotalKernelTime", ctypes.c_int64),
        ("ThisPeriodTotalUserTime", ctypes.c_int64),
        ("ThisPeriodTotalKernelTime", ctypes.c_int64),
        ("TotalPageFaultCount", wintypes.DWORD),
        ("TotalProcesses", wintypes.DWORD),
        ("ActiveProcesses", wintypes.DWORD),
        ("TotalTerminatedProcesses", wintypes.DWORD),
    ]

KERNEL32.CreateJobObjectW.argtypes = [wintypes.LPVOID, wintypes.LPCWSTR]
KERNEL32.CreateJobObjectW.restype = wintypes.HANDLE
KERNEL32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
KERNEL32.SetInformationJobObject.restype = wintypes.BOOL
KERNEL32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
KERNEL32.AssignProcessToJobObject.restype = wintypes.BOOL
KERNEL32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
KERNEL32.TerminateJobObject.restype = wintypes.BOOL
KERNEL32.QueryInformationJobObject.argtypes = [
    wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
KERNEL32.QueryInformationJobObject.restype = wintypes.BOOL
KERNEL32.PeekNamedPipe.argtypes = [
    wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD, wintypes.LPVOID,
    ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID]
KERNEL32.PeekNamedPipe.restype = wintypes.BOOL
KERNEL32.CloseHandle.argtypes = [wintypes.HANDLE]
KERNEL32.CloseHandle.restype = wintypes.BOOL
KERNEL32.ExitProcess.argtypes = [wintypes.UINT]
KERNEL32.ExitProcess.restype = None


class 轮次永久错误(Exception):
    pass


def 错误文本():
    return f"Windows 错误 {ctypes.get_last_error()}"


def 发凭证(token, 内容):
    try:
        行 = "WBJOB:" + token + ":" + json.dumps(内容, ensure_ascii=False, separators=(",", ":")) + "\n"
        sys.stderr.buffer.write(行.encode("utf-8"))
        sys.stderr.buffer.flush()
    except Exception:
        pass


def 读首行():
    数据 = bytearray()
    while len(数据) < 65536:
        try:
            字节 = os.read(0, 1)
        except OSError:
            return None
        if not 字节:
            return None
        if 字节 == b"\n":
            return bytes(数据)
        数据.extend(字节)
    return None


def 读取父消息(缓冲):
    """返回 (管道已断开, 动作列表)，只用非阻塞 PeekNamedPipe 与 os.read。"""
    try:
        句柄 = msvcrt.get_osfhandle(0)
        if 句柄 is None or 句柄 < 0:
            return True, []
        可用 = wintypes.DWORD(0)
        if not KERNEL32.PeekNamedPipe(句柄, None, 0, None, ctypes.byref(可用), None):
            return True, []
        if 可用.value == 0:
            return False, []
        内容 = os.read(0, min(int(可用.value), 4096))
        if not 内容:
            return True, []
        缓冲.extend(内容)
    except Exception:
        return True, []
    动作 = []
    while True:
        换行 = 缓冲.find(b"\n")
        if 换行 < 0:
            break
        原始 = bytes(缓冲[:换行])
        del 缓冲[:换行 + 1]
        try:
            消息 = json.loads(原始.decode("utf-8"))
        except Exception:
            continue
        if isinstance(消息, dict) and 消息.get("action") in ("shutdown", "fixtures"):
            动作.append(消息["action"])
    return False, 动作


def 作业统计(job):
    if not job:
        return None
    info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION()
    ok = KERNEL32.QueryInformationJobObject(
        job, JobObjectBasicAccountingInformation, ctypes.byref(info), ctypes.sizeof(info), None)
    if not ok:
        return None
    return info


def 活动进程数(job):
    info = 作业统计(job)
    return None if info is None else int(info.ActiveProcesses)


def 等待归零(job, 超时秒):
    终止时间 = time.monotonic() + 超时秒
    while time.monotonic() < 终止时间:
        数量 = 活动进程数(job)
        if 数量 == 0:
            return True
        time.sleep(0.02)
    return 活动进程数(job) == 0


def 终止作业(job):
    if job:
        try:
            KERNEL32.TerminateJobObject(job, 1)
        except Exception:
            pass


def 关闭作业(job):
    if job:
        try:
            KERNEL32.CloseHandle(job)
        except Exception:
            pass


def 清理未启动助手(helper):
    if helper is None:
        return
    try:
        if helper.stdin:
            helper.stdin.close()
    except Exception:
        pass
    try:
        helper.wait(timeout=0.5)
        return
    except Exception:
        pass
    try:
        helper.kill()
        helper.wait(timeout=1.0)
    except Exception:
        pass


def 是链接或重解析(状态):
    return stat.S_ISLNK(状态.st_mode) or bool(
        getattr(状态, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT)


def 目录身份(路径, 期望=None):
    绝对 = os.path.abspath(路径)
    if not os.path.isabs(路径) or os.path.normcase(绝对) != os.path.normcase(路径):
        raise 轮次永久错误("受管路径不是规范绝对路径")
    try:
        状态 = os.lstat(路径)
    except OSError as 错误:
        raise 轮次永久错误("受管目录不可访问：" + str(错误))
    if 是链接或重解析(状态) or not stat.S_ISDIR(状态.st_mode):
        raise 轮次永久错误("受管路径是链接、重解析点或非目录：" + 路径)
    if 状态.st_ino == 0:
        raise 轮次永久错误("无法确认受管目录物理身份")
    身份 = (os.path.normcase(绝对), int(状态.st_dev), int(状态.st_ino))
    if 期望 is not None and (身份[0] != 期望[0] or 身份[1] != 期望[1] or 身份[2] != 期望[2]):
        raise 轮次永久错误("受管目录物理身份或路径已变化：" + 路径)
    return 身份


def 普通文件身份(路径, 期望=None):
    try:
        状态 = os.lstat(路径)
    except OSError as 错误:
        raise 轮次永久错误("受管文件不可访问：" + str(错误))
    if 是链接或重解析(状态) or not stat.S_ISREG(状态.st_mode):
        raise 轮次永久错误("受管标记不是普通文件：" + 路径)
    身份 = (os.path.normcase(os.path.abspath(路径)), int(状态.st_dev), int(状态.st_ino))
    if 期望 is not None and (身份[0] != 期望[0] or 身份[1] != 期望[1] or 身份[2] != 期望[2]):
        raise 轮次永久错误("受管标记物理身份或路径已变化")
    return 身份


def 安全子目录名(名):
    return (isinstance(名, str) and 名 not in ("", ".", "..") and
            "/" not in 名 and "\\" not in 名 and ":" not in 名 and "\x00" not in 名)


def 核对资源(根, 显式):
    # MEMORYSTATUSEX 的第一个 DWORD 是结构体大小，第二个是负载，随后为七个 DWORDLONG。
    数据 = (ctypes.c_uint64 * 8)()
    数据[0] = ctypes.sizeof(数据)
    if not KERNEL32.GlobalMemoryStatusEx(ctypes.byref(数据)):
        raise 轮次永久错误("无法核实可用内存")
    if 数据[2] < 2 * 1024**3:
        raise 轮次永久错误("可用物理内存不足 2 GiB，暂停浏览器测试")
    for p in (根, 显式, os.getenv("TEMP"), os.getenv("TMP")):
        if p and shutil.disk_usage(os.path.dirname(p)).free < 3 * 1024**3:
            raise 轮次永久错误("测试卷可用空间不足 3 GiB，暂停浏览器测试")


def 核对本机轮次(配置, 参数):
    本地 = ctypes.create_unicode_buffer(260)
    if ctypes.WinDLL("shell32").SHGetFolderPathW(None, 0x1c, None, 0, 本地) != 0 or not 本地.value:
        raise 轮次永久错误("无法确认当前用户的本地目录")
    根 = 配置["root"]
    if os.path.normcase(根) != os.path.normcase(os.path.join(本地.value, "dsh-waybill-test")):
        raise 轮次永久错误("真实浏览器必须使用当前用户统一的测试根目录")
    profile = os.path.join(根, "active", "round-" + 配置["roundId"], "profile")
    if [x for x in 参数 if x.lower().startswith("--user-data-dir")] != ["--user-data-dir=" + profile]:
        raise 轮次永久错误("浏览器数据目录必须与本轮一致")
    核对资源(根, 配置["explicit"])


def 解析轮次配置(原始):
    if not isinstance(原始, dict):
        raise 轮次永久错误("轮次配置无效")
    根 = 原始.get("rootDir")
    编号 = 原始.get("roundId")
    夹具们 = 原始.get("fixtureDirs", [])
    显式 = 原始.get("explicitScreenshotDir")
    if not isinstance(根, str) or not os.path.isabs(根) or os.path.dirname(os.path.abspath(根)) == os.path.abspath(根):
        raise 轮次永久错误("轮次根目录无效")
    if not isinstance(编号, str) or not re.fullmatch(r"[0-9a-f]{16,64}", 编号):
        raise 轮次永久错误("轮次编号无效")
    if not isinstance(夹具们, list) or any(not 安全子目录名(x) for x in 夹具们) or len(set(夹具们)) != len(夹具们):
        raise 轮次永久错误("夹具子目录列表无效")
    if 显式 is not None and (not isinstance(显式, str) or not os.path.isabs(显式)):
        raise 轮次永久错误("显式截图目录无效")
    根 = os.path.abspath(根)
    显式绝对 = os.path.abspath(显式) if 显式 is not None else None
    if 显式绝对 is not None:
        if not os.path.isdir(os.path.dirname(显式绝对)):
            raise 轮次永久错误("显式截图目录父目录不存在")
        父状态 = os.lstat(os.path.dirname(显式绝对))
        if 是链接或重解析(父状态) or not stat.S_ISDIR(父状态.st_mode):
            raise 轮次永久错误("显式截图目录父目录是链接、重解析点或非目录")
        if os.path.lexists(显式绝对):
            raise 轮次永久错误("显式截图目录已存在，拒绝覆盖")
    return {"root": 根, "roundId": 编号, "fixtureDirs": list(夹具们), "explicit": 显式绝对}


def 检查祖先(路径):
    当前 = os.path.abspath(路径)
    while os.path.dirname(当前) != 当前:
        目录身份(当前)
        当前 = os.path.dirname(当前)


def 校验无链接树(路径):
    for 条目 in os.scandir(路径):
        状态 = 条目.stat(follow_symlinks=False)
        if 是链接或重解析(状态):
            raise 轮次永久错误("轮次目录包含链接或重解析点：" + 条目.path)
        if stat.S_ISDIR(状态.st_mode):
            校验无链接树(条目.path)


def 校验轮次结构(状态):
    检查祖先(状态["root"])
    目录身份(状态["root"], 状态["root_id"])
    目录身份(状态["active"], 状态["active_id"])
    目录身份(状态["round"], 状态["round_id"])
    目录身份(状态["profile"], 状态["profile_id"])
    目录身份(状态["screenshots"], 状态["screenshots_id"])
    if 状态["fixture_id"] is not None:
        目录身份(状态["fixture"], 状态["fixture_id"])
        for 子路径, 子身份 in 状态["fixture_children"]:
            目录身份(子路径, 子身份)
    普通文件身份(状态["marker"], 状态["marker_id"])
    try:
        标记文本 = open(状态["marker"], "r", encoding="utf-8").read()
    except Exception as 错误:
        raise 轮次永久错误("无法读取轮次归属标记：" + str(错误))
    if 标记文本 != 状态["marker_text"]:
        raise 轮次永久错误("轮次归属标记内容不符")
    允许 = {os.path.basename(状态["profile"]), os.path.basename(状态["screenshots"]),
            os.path.basename(状态["marker"])}
    if 状态["fixture_id"] is not None:
        允许.add(os.path.basename(状态["fixture"]))
    for 条目 in os.scandir(状态["round"]):
        if 条目.name not in 允许:
            raise 轮次永久错误("轮次目录出现非本轮创建的条目：" + 条目.name)
    校验无链接树(状态["round"])
    active条目 = os.listdir(状态["active"])
    if active条目 != [os.path.basename(状态["round"])]:
        raise 轮次永久错误("active 目录包含非本轮内容")
    return True


def 删除树安全(路径, 保留名=None):
    for 条目 in list(os.scandir(路径)):
        if 保留名 is not None and 条目.name == 保留名:
            continue
        状态 = 条目.stat(follow_symlinks=False)
        if 是链接或重解析(状态):
            raise 轮次永久错误("清理时发现链接或重解析点：" + 条目.path)
        if stat.S_ISDIR(状态.st_mode):
            删除树安全(条目.path)
            os.rmdir(条目.path)
        else:
            os.unlink(条目.path)


def 准备轮次(token, 配置):
    root = 配置["root"]
    父目录 = os.path.dirname(root)
    检查祖先(父目录)
    if not os.path.isdir(父目录):
        raise 轮次永久错误("轮次根目录的父目录不存在")
    父状态 = os.lstat(父目录)
    if 是链接或重解析(父状态) or not stat.S_ISDIR(父状态.st_mode):
        raise 轮次永久错误("轮次根目录的父目录无效")
    if os.path.lexists(root):
        目录身份(root)
    else:
        os.mkdir(root)
        目录身份(root)
    active = os.path.join(root, "active")
    round_dir = os.path.join(active, "round-" + 配置["roundId"])
    profile = os.path.join(round_dir, "profile")
    screenshots = os.path.join(round_dir, "screenshots")
    fixture = os.path.join(round_dir, "fixture")
    marker_name = ".waybill-round-owner.json"
    marker = os.path.join(round_dir, marker_name)
    状态 = {
        "root": root, "root_id": 目录身份(root), "active": active, "round": round_dir, "roundId": 配置["roundId"],
        "profile": profile, "screenshots": screenshots, "fixture": fixture,
        "marker": marker, "marker_name": marker_name, "marker_id": None,
        "active_id": None, "round_id": None, "profile_id": None, "screenshots_id": None,
        "fixture_id": None, "fixture_children": [], "fixtureDirs": 配置["fixtureDirs"],
        "explicit": 配置["explicit"], "explicit_created": False, "cleaned": False,
        "cleanup_attempted": False, "marker_text": "",
    }
    try:
        try:
            os.mkdir(active)
        except FileExistsError:
            raise 轮次永久错误("active 目录已存在，拒绝启动且不触碰")
        状态["active_id"] = 目录身份(active)
        os.mkdir(round_dir)
        状态["round_id"] = 目录身份(round_dir)
        os.mkdir(profile)
        状态["profile_id"] = 目录身份(profile)
        os.mkdir(screenshots)
        状态["screenshots_id"] = 目录身份(screenshots)
        标记 = {"roundId": 配置["roundId"],
               "tokenHash": hashlib.sha256(token.encode("utf-8")).hexdigest()}
        标记文本 = json.dumps(标记, ensure_ascii=False, separators=(",", ":"))
        文件描述 = os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            os.write(文件描述, 标记文本.encode("utf-8"))
        finally:
            os.close(文件描述)
        状态["marker_id"] = 普通文件身份(marker)
        状态["marker_text"] = 标记文本
        return 状态
    except Exception:
        if 状态["marker_id"] is not None:
            try:
                清理轮次(状态)
            except Exception:
                pass
        raise


def 创建夹具(状态):
    if 状态 is None:
        raise 轮次永久错误("未配置轮次目录")
    if 状态["fixture_id"] is not None:
        return
    if os.path.lexists(状态["fixture"]):
        raise 轮次永久错误("夹具目录已存在，拒绝覆盖")
    if 状态["explicit"] is not None:
        检查祖先(os.path.dirname(状态["explicit"]))
        os.mkdir(状态["explicit"])
        目录身份(状态["explicit"])
        状态["explicit_created"] = True
    os.mkdir(状态["fixture"])
    状态["fixture_id"] = 目录身份(状态["fixture"])
    for 名 in 状态["fixtureDirs"]:
        子路径 = os.path.join(状态["fixture"], 名)
        os.mkdir(子路径)
        状态["fixture_children"].append([子路径, 目录身份(子路径)])


def 清理轮次(状态):
    if 状态 is None:
        return True, None
    if 状态["cleaned"]:
        return True, None
    if 状态["cleanup_attempted"]:
        return False, "轮次清理已经失败，保留现场"
    状态["cleanup_attempted"] = True
    try:
        校验轮次结构(状态)
    except 轮次永久错误 as 错误:
        return False, str(错误)
    已删标记 = False
    已删轮次 = False
    最后错误 = None
    for _ in range(轮次重试次数):
        try:
            检查祖先(状态["root"])
            目录身份(状态["root"], 状态["root_id"])
            目录身份(状态["active"], 状态["active_id"])
            if not 已删标记:
                目录身份(状态["round"], 状态["round_id"])
                for key in ("profile", "screenshots", "fixture"):
                    if os.path.lexists(状态[key]):
                        if not 状态[key + "_id"]:
                            raise 轮次永久错误("出现非本轮目录")
                        目录身份(状态[key], 状态[key + "_id"])
                普通文件身份(状态["marker"], 状态["marker_id"])
                标记文本 = open(状态["marker"], "r", encoding="utf-8").read()
                if 标记文本 != 状态["marker_text"]:
                    raise 轮次永久错误("轮次归属标记内容变化")
                删除树安全(状态["round"], 保留名=状态["marker_name"])
                剩余 = [条目.name for 条目 in os.scandir(状态["round"])]
                if 剩余 != [状态["marker_name"]]:
                    raise 轮次永久错误("轮次目录存在无法删除的额外条目")
                os.unlink(状态["marker"])
                已删标记 = True
            if not 已删轮次:
                目录身份(状态["round"], 状态["round_id"])
                os.rmdir(状态["round"])
                已删轮次 = True
            目录身份(状态["active"], 状态["active_id"])
            if os.listdir(状态["active"]):
                raise 轮次永久错误("active 目录包含非本轮内容")
            os.rmdir(状态["active"])
            状态["cleaned"] = True
            return True, None
        except 轮次永久错误 as 错误:
            return False, str(错误)
        except OSError as 错误:
            最后错误 = 错误
            time.sleep(轮次重试间隔)
    return False, "轮次目录清理失败：" + str(最后错误)


def 发成功凭证(token, 助手码, 故障注入, 轮次状态, 额外=None):
    内容 = {
        "event": "closed", "protocol": 1, "active": 0,
        "code": int(助手码), "supervisorExit": 0 if 助手码 == 0 else 1,
    }
    if 轮次状态 is not None:
        内容.update({"roundId": 轮次状态["roundId"], "roundRemoved": True, "activeRemoved": True,
                    "explicitScreenshotKept": bool(轮次状态["explicit_created"])})
    if 额外:
        内容.update(额外)
    发凭证(token, 内容)
    if 故障注入 == "crash-after-proof":
        KERNEL32.ExitProcess(0xC0000005)
    return 0 if 助手码 == 0 else 1


def 主流程():
    首行 = 读首行()
    if not 首行:
        return 2
    try:
        配置 = json.loads(首行.decode("utf-8"))
        token = 配置["token"]
        路径 = 配置["path"]
        参数 = 配置.get("args") or []
        if not isinstance(token, str) or not re.fullmatch(r"[0-9a-f]{16,128}", token):
            return 2
        if not isinstance(路径, str) or not 路径:
            return 2
        if not isinstance(参数, list) or any(not isinstance(x, str) for x in 参数):
            return 2
        原始轮次配置 = 配置.get("round")
    except Exception:
        return 2

    轮次配置 = None
    if 原始轮次配置 is not None:
        try:
            轮次配置 = 解析轮次配置(原始轮次配置)
            if 原始轮次配置.get("host") is True:
                核对本机轮次(轮次配置, 参数)
            elif any(x.lower().startswith("--user-data-dir") for x in 参数):
                raise 轮次永久错误("真实浏览器不能使用替身目录")
        except Exception as 错误:
            发凭证(token, {"event": "protection-error", "reason": "轮次保护失败：" + str(错误)})
            return 3

    elif any(x.lower().startswith("--user-data-dir") for x in 参数):
        发凭证(token, {"event": "protection-error", "reason": "缺少轮次保护"})
        return 3
    故障注入 = os.environ.get("WBJOB_TEST_FAIL", "")
    if 故障注入 == "crash":
        return 6
    if 故障注入 == "create":
        发凭证(token, {"event": "protection-error", "reason": "测试注入：CreateJobObject 失败"})
        return 3

    job = KERNEL32.CreateJobObjectW(None, None)
    if not job:
        发凭证(token, {"event": "protection-error", "reason": "创建 Job Object 失败：" + 错误文本()})
        return 3

    helper = None
    已启动 = False
    轮次状态 = None
    标准输入缓冲 = bytearray()
    峰值 = 0

    def 收尾(动作, 原因="", 强制=False):
        # 所有已接管的出口共用同一道门。查询失败不能视作空作业。
        if 强制:
            终止作业(job)
        if not 等待归零(job, 2.0) or 活动进程数(job) != 0 or 故障注入 == "unknown-active":
            发凭证(token, {"event": "error", "reason": "未确认作业归零，保留现场。" + 原因})
            return 5
        已清, 清错 = 清理轮次(轮次状态)
        if not 已清:
            发凭证(token, {"event": "error", "reason": "轮次清理失败：" + str(清错)})
            return 5
        if 动作 in ("aborted", "error", "protection-error"):
            发凭证(token, {"event": 动作, "active": 0, "reason": 原因})
            return {"aborted": 4, "error": 5, "protection-error": 3}[动作]
        助手码 = helper.wait(timeout=1)
        统计 = 作业统计(job)
        if 统计 is None or 统计.ActiveProcesses:
            发凭证(token, {"event": "error", "reason": "无法复核作业统计"})
            return 5
        附加 = {"total": int(统计.TotalProcesses), "peak": 峰值}
        if 强制:
            附加[动作] = True
        return 发成功凭证(token, 助手码, 故障注入, 轮次状态, 附加)

    try:
        限制 = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008
        限制.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
        限制.BasicLimitInformation.ActiveProcessLimit = 32
        if not KERNEL32.SetInformationJobObject(
                job, JobObjectExtendedLimitInformation, ctypes.byref(限制), ctypes.sizeof(限制)):
            raise OSError("设置 KILL_ON_JOB_CLOSE 失败：" + 错误文本())
        if 故障注入 == "helper":
            raise OSError("受控助手不可用")
        助手路径 = os.path.join(os.path.dirname(os.path.abspath(__file__)), "浏览器Job助手.py")
        helper = subprocess.Popen([sys.executable, "-I", "-B", 助手路径],
                                  stdin=subprocess.PIPE, close_fds=True,
                                  creationflags=subprocess.CREATE_NO_WINDOW)
        if 故障注入 == "assign":
            raise OSError("测试注入：AssignProcessToJobObject 失败")
        # Popen 持有创建返回的原始进程句柄，避免重新按编号寻找进程。
        if not KERNEL32.AssignProcessToJobObject(job, int(helper._handle)):
            raise OSError("将受控助手加入作业失败：" + 错误文本())
        断开, 预读动作 = 读取父消息(标准输入缓冲)
        if 断开:
            return 收尾("aborted", 强制=True)
        if 轮次配置 is not None:
            轮次状态 = 准备轮次(token, 轮次配置)
        启动项 = {"path": 路径, "args": 参数}
        if 轮次状态 and 原始轮次配置.get("host") is True:
            # Chromium 在 user-data-dir 外也会使用临时文件。只重定向本轮目标进程及其子孙。
            临时 = os.path.join(轮次状态["profile"], "temp")
            os.mkdir(临时)
            启动项["temp"] = 临时
        启动信息 = json.dumps(启动项, ensure_ascii=False) + "\n"
        helper.stdin.write(启动信息.encode("utf-8"))
        helper.stdin.close()
        已启动 = True
        等待宽限至 = None
        最迟结束 = time.monotonic() + 12 * 60
        while True:
            if time.monotonic() >= 最迟结束:
                return 收尾("error", "单轮超过 12 分钟，已停止本作业", 强制=True)
            断开, 新动作 = 读取父消息(标准输入缓冲)
            动作 = 预读动作 + 新动作
            预读动作 = []
            if 断开:
                return 收尾("aborted", 强制=True)
            if "shutdown" in 动作 and 故障注入 != "ignore-shutdown":
                return 收尾("shutdown", 强制=True)
            if "fixtures" in 动作:
                创建夹具(轮次状态)
                发凭证(token, {"event": "fixtures-ready", "roundId": 轮次配置["roundId"]})
            数量 = 活动进程数(job)
            if 数量 is None:
                return 收尾("error", "无法读取作业活动进程数", 强制=True)
            峰值 = max(峰值, 数量)
            if helper.poll() is not None:
                if 数量 == 0:
                    return 收尾("closed")
                if 等待宽限至 is None:
                    等待宽限至 = time.monotonic() + 2.0
                elif time.monotonic() >= 等待宽限至:
                    return 收尾("forced", 强制=True)
            time.sleep(0.02)
    except Exception as 错误:
        return 收尾("error" if 已启动 else "protection-error", str(错误), 强制=True)
    finally:
        if not 已启动 and helper is not None:
            清理未启动助手(helper)
        关闭作业(job)


if __name__ == "__main__":
    sys.exit(主流程())

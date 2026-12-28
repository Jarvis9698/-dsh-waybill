"""测试专用：Windows 专有 Job Object 监督器，无第三方依赖。

由 Node 生命周期以 python -I -B 启动。只操作本进程创建的 Job Object 与其受控助手，
不按 PID 或进程名称扫描/终止其它进程。stdin 首行是启动配置；之后用非阻塞管道轮询
检测父进程消息和断连，避免后台线程在解释器终结时阻塞。
"""
import ctypes
import json
import msvcrt
import os
import re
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
PROCESS_TERMINATE = 0x0001
PROCESS_SET_QUOTA = 0x0100
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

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
KERNEL32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
KERNEL32.OpenProcess.restype = wintypes.HANDLE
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
    """返回 (管道已断开, 动作列表)，只用非阻塞 PeekNamedPipe 与 os.read，不使用后台线程。"""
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
        if isinstance(消息, dict) and 消息.get("action") == "shutdown":
            动作.append("shutdown")
    return False, 动作


def 活动进程数(job):
    if not job:
        return None
    info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION()
    ok = KERNEL32.QueryInformationJobObject(
        job, JobObjectBasicAccountingInformation, ctypes.byref(info), ctypes.sizeof(info), None)
    if not ok:
        return None
    return int(info.ActiveProcesses)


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


def 发出成功凭证(token, 助手码, 故障注入, 额外=None):
    内容 = {
        "event": "closed", "protocol": 1, "active": 0,
        "code": int(助手码), "supervisorExit": 0 if 助手码 == 0 else 1,
    }
    if 额外:
        内容.update(额外)
    发凭证(token, 内容)
    if 故障注入 == "crash-after-proof":
        # 测试注入：先发出成功凭证，再以异常码崩溃，调用方必须核对 close 状态。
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
    except Exception:
        return 2

    故障注入 = os.environ.get("WBJOB_TEST_FAIL", "")
    if 故障注入 == "crash":
        # 测试注入：监督器在无可核查凭证时异常退出，由调用方拒绝清理目录。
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
    标准输入缓冲 = bytearray()
    try:
        限制 = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        限制.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not KERNEL32.SetInformationJobObject(
                job, JobObjectExtendedLimitInformation, ctypes.byref(限制), ctypes.sizeof(限制)):
            发凭证(token, {"event": "protection-error", "reason": "设置 KILL_ON_JOB_CLOSE 失败：" + 错误文本()})
            return 3

        助手路径 = os.path.join(os.path.dirname(os.path.abspath(__file__)), "浏览器Job助手.py")
        if 故障注入 != "helper":
            try:
                helper = subprocess.Popen(
                    [sys.executable, "-I", "-B", 助手路径],
                    stdin=subprocess.PIPE, stdout=None, stderr=None, close_fds=True)
            except Exception as 错误:
                发凭证(token, {"event": "protection-error", "reason": "启动受控助手失败：" + str(错误)})
                return 3

        if 故障注入 == "assign":
            发凭证(token, {"event": "protection-error", "reason": "测试注入：AssignProcessToJobObject 失败"})
            return 3
        if helper is not None:
            hproc = KERNEL32.OpenProcess(
                PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, False, helper.pid)
            if not hproc:
                发凭证(token, {"event": "protection-error", "reason": "打开受控助手失败：" + 错误文本()})
                return 3
            已加入 = bool(KERNEL32.AssignProcessToJobObject(job, hproc))
            KERNEL32.CloseHandle(hproc)
            if not 已加入:
                发凭证(token, {"event": "protection-error", "reason": "将受控助手加入作业失败：" + 错误文本()})
                return 3

        断开, 动作 = 读取父消息(标准输入缓冲)
        if 断开:
            return 4

        if helper is None:
            发凭证(token, {"event": "protection-error", "reason": "受控助手不可用"})
            return 3
        try:
            启动信息 = json.dumps({"path": 路径, "args": 参数}, ensure_ascii=False) + "\n"
            helper.stdin.write(启动信息.encode("utf-8"))
            helper.stdin.flush()
            helper.stdin.close()
            已启动 = True
        except Exception as 错误:
            发凭证(token, {"event": "protection-error", "reason": "发送启动许可失败：" + str(错误)})
            终止作业(job)
            等待归零(job, 2.0)
            return 3

        等待宽限至 = None
        已请求收尾 = False
        while True:
            断开, 动作 = 读取父消息(标准输入缓冲)
            if 断开:
                # 父进程消失或管道断开：只终止本作业，等待活动进程归零。
                终止作业(job)
                等待归零(job, 2.0)
                发凭证(token, {"event": "aborted", "active": 活动进程数(job)})
                return 4
            if "shutdown" in 动作 and 故障注入 != "ignore-shutdown":
                已请求收尾 = True
            if 已请求收尾:
                # Node 在断连/启动超时时请求收尾：终止本作业并等待归零，再给收尾凭证。
                终止作业(job)
                已归零 = 等待归零(job, 2.0)
                数量 = 活动进程数(job)
                助手码 = helper.poll()
                if 助手码 is None:
                    助手码 = 0
                if 已归零 and 数量 == 0:
                    return 发出成功凭证(token, 助手码, 故障注入, {"shutdown": True})
                发凭证(token, {"event": "error", "reason": "作业活动进程未归零"})
                return 5

            助手码 = helper.poll()
            数量 = 活动进程数(job)
            if 数量 is None:
                发凭证(token, {"event": "error", "reason": "无法读取作业活动进程数"})
                终止作业(job)
                等待归零(job, 2.0)
                return 5

            if 助手码 is not None and 数量 == 0:
                return 发出成功凭证(token, 助手码, 故障注入)

            if 助手码 is not None and 数量 > 0:
                if 等待宽限至 is None:
                    等待宽限至 = time.monotonic() + 2.0
                elif time.monotonic() >= 等待宽限至:
                    终止作业(job)
                    已归零 = 等待归零(job, 2.0)
                    数量2 = 活动进程数(job)
                    if 已归零 and 数量2 == 0:
                        return 发出成功凭证(token, 助手码, 故障注入, {"forced": True})
                    发凭证(token, {"event": "error", "reason": "作业活动进程未归零"})
                    return 5
            else:
                等待宽限至 = None
            time.sleep(0.02)
    except Exception as 错误:
        try:
            发凭证(token, {"event": "error", "reason": "监督器异常：" + str(错误)})
        except Exception:
            pass
        终止作业(job)
        等待归零(job, 2.0)
        return 1
    finally:
        if not 已启动 and helper is not None:
            清理未启动助手(helper)
        关闭作业(job)


if __name__ == "__main__":
    sys.exit(主流程())

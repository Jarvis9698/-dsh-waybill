"""测试01.2 无害短命替身：只输出自身与子进程编号并睡眠，不访问浏览器或用户数据。"""
import json
import os
import subprocess
import sys
import time


def 输出(对象):
    print(json.dumps(对象, ensure_ascii=False, separators=(",", ":")), flush=True)


def 主流程():
    参数 = sys.argv[1:]
    角色 = "target"
    睡眠 = 0.2
    带孙进程 = False
    运行号 = ""
    模拟调试地址 = False
    标记 = ""
    i = 0
    while i < len(参数):
        a = 参数[i]
        if a == "--grandchild":
            角色 = "grandchild"; i += 1
        elif a == "--with-grandchild":
            带孙进程 = True; i += 1
        elif a == "--fake-cdp":
            模拟调试地址 = True; i += 1
        elif a == "--sleep" and i + 1 < len(参数):
            睡眠 = max(0.0, float(参数[i + 1])); i += 2
        elif a == "--run" and i + 1 < len(参数):
            运行号 = 参数[i + 1]; i += 2
        elif a == "--marker" and i + 1 < len(参数):
            标记 = 参数[i + 1]; i += 2
        else:
            i += 1
    if 标记:
        输出({"event": "marker", "marker": 标记, "pid": os.getpid(), "run": 运行号})
    if 角色 == "grandchild":
        输出({"event": "grandchild", "run": 运行号, "pid": os.getpid(), "ppid": os.getppid()})
        time.sleep(睡眠)
        return 0
    输出({"event": "target", "run": 运行号, "pid": os.getpid(), "ppid": os.getppid()})
    if 模拟调试地址:
        sys.stdout.write("DevTools listening on ws://mock/waybill-job-test\n")
        sys.stdout.flush()
    if 带孙进程:
        subprocess.Popen(
            [sys.executable, "-I", "-B", os.path.abspath(__file__),
             "--grandchild", "--sleep", str(睡眠), "--run", 运行号],
            stdin=subprocess.DEVNULL, stdout=None, stderr=None, close_fds=True)
    time.sleep(睡眠)
    return 0


if __name__ == "__main__":
    sys.exit(主流程())

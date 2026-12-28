"""测试专用受控启动助手：先等待监督器的启动许可，再启动目标程序。"""
import json
import os
import subprocess
import sys


def 主流程():
    首行 = sys.stdin.buffer.readline()
    if not 首行:
        return 2
    try:
        配置 = json.loads(首行.decode("utf-8"))
        if not isinstance(配置, dict):
            return 2
        路径 = 配置.get("path")
        参数 = 配置.get("args")
        if not isinstance(路径, str) or not 路径 or not isinstance(参数, list):
            return 2
        if any(not isinstance(x, str) for x in 参数):
            return 2
    except Exception:
        return 2
    try:
        if "temp" in 配置:
            os.environ.update(TEMP=配置["temp"], TMP=配置["temp"], TMPDIR=配置["temp"])
        子 = subprocess.Popen(
            [路径, *参数], stdin=subprocess.DEVNULL, stdout=None, stderr=None, close_fds=True,
            creationflags=subprocess.CREATE_NO_WINDOW)
    except Exception as 错误:
        sys.stderr.write("WBJOB-HELPER 启动目标失败：" + str(错误) + "\n")
        sys.stderr.flush()
        return 3
    码 = 子.wait()
    return 0 if 码 == 0 else 1


if __name__ == "__main__":
    sys.exit(主流程())

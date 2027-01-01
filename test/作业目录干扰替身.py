"""测试01.3 无害目录/占用替身：仅操作调用方给出的独立临时根内路径。"""
import ctypes
import os
import sys
import time
from ctypes import wintypes

if sys.platform == "win32":
    KERNEL32 = ctypes.WinDLL("kernel32", use_last_error=True)
    GENERIC_READ = 0x80000000
    GENERIC_WRITE = 0x40000000
    FILE_SHARE_READ = 0x00000001
    FILE_SHARE_WRITE = 0x00000002
    OPEN_ALWAYS = 4
    FILE_ATTRIBUTE_NORMAL = 0x80
    INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
    KERNEL32.CreateFileW.argtypes = [
        wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
        wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    KERNEL32.CreateFileW.restype = wintypes.HANDLE
    KERNEL32.CloseHandle.argtypes = [wintypes.HANDLE]
    KERNEL32.CloseHandle.restype = wintypes.BOOL


def 占用(路径, 毫秒):
    句柄 = KERNEL32.CreateFileW(
        路径, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
        None, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, None)
    if not 句柄 or 句柄 == INVALID_HANDLE_VALUE:
        sys.stderr.write("无法占用文件：" + str(ctypes.get_last_error()) + "\n")
        return 2
    try:
        print("OCCUPY_READY " + str(os.getpid()), flush=True)
        time.sleep(max(0.0, 毫秒 / 1000.0))
    finally:
        KERNEL32.CloseHandle(句柄)
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 4 or sys.argv[1] != "occupy":
        sys.exit(2)
    sys.exit(占用(sys.argv[2], min(int(sys.argv[3]), 10000)))

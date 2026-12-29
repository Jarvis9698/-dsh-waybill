"""宿主管理进程专用。只从本机标准输入取得安装许可和服务描述，绝不受理邀请或任务。"""
from contextlib import closing
import ctypes
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
from zipfile import ZipFile

from waybill_entry import 根目录, 读取, 文件检查, 选择, _唯一
from waybill_install import _放包, _预检, _替换, 拟配置
from waybill_runtime import 检查解释器, 启用


def _摘要(data):
    return None if data is None else hashlib.sha256(data).hexdigest()


def _目录(path):
    if len(path.drive) != 2 or not path.drive[0].isalpha() or ".." in path.parts:
        raise ValueError("需要本机目录")
    根目录(path)
    if any(p.is_symlink() or p.is_junction() for p in (path, *path.parents)):
        raise ValueError("不通过链接安装")
    return path


def _现有(path, limit=4 << 20):
    try:
        path.lstat()
    except FileNotFoundError:
        return None
    return 读取(path, limit)


def _核对(path, before):
    _目录(path.parent)
    if _现有(path) != before:
        raise ValueError("配置已改变")


def _写入(path, data):
    with path.open("xb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())


def _提交(path, before, after):
    _核对(path, before)
    if before == after:
        return
    if after is None:
        path.unlink()
        return
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
            tmp = Path(f.name)
            f.write(after)
            f.flush()
            os.fsync(f.fileno())
        _核对(path, before)
        if before is None:
            tmp.rename(path)  # Windows 下目标并发出现即失败
        else:
            tmp.replace(path)
        _核对(path, after)
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def _确认(预览):
    user32 = ctypes.WinDLL("user32")
    message = user32.MessageBoxW
    message.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint]
    message.restype = ctypes.c_int
    text = ("允许为本机 Codex 安装 Waybill 并与当前 DSH 配对吗？\n"
            "会备份原配置并登记工具。不会读取对话、授权绑定或发送任务。\n\n"
            "DSH 库号：" + 预览["store"] + "\n安装目录：" + 预览["root"] + "\n配置：" + 预览["config"])
    return message(None, text, "Waybill · 一次性接入 Codex", 0x104 | 0x20 | 0x10000) == 6


def _记录(root):
    return json.loads(读取(root / "install.json", 4096), object_pairs_hook=_唯一)


def 恢复配置(root, path):
    """仅供受信维护流程另行调用，不删除安装目录、档案、授权或历史。"""
    _目录(root)
    _目录(path.parent)
    if path.name != "config.toml":
        raise ValueError("仅支持恢复原配置")
    receipt = _记录(root)
    original = _现有(root / "config.before")
    current = _现有(path)
    expected = 拟配置(root / "waybill.py", (original or b"").decode("utf-8"), 独立=True).encode("utf-8")
    if (receipt["config"] != str(path) or _摘要(original) != receipt["before"]
            or _摘要(current) != receipt["after"] or current != expected):
        raise ValueError("配置或备份已变化，无法原样回退")
    _提交(path, current, original)


def _安装(root, path, before, after, cfg, archive, 配对, 首次):
    info = json.loads(archive.read("manifest.json"), object_pairs_hook=_唯一)
    entry, data = archive.read("waybill_entry.py"), archive.read("worker.pyz")
    digest = info["worker"]
    if (_摘要(entry) != info["entry"] or _摘要(data) != digest
            or _摘要(archive.read("runtime.json")) != info["runtime"]
            or (info["program"], info["protocol"], info["format"]) != ("codex", 2, 1)):
        raise ValueError("客户端清单不一致")
    if 首次:
        if before is not None:
            _写入(root / "config.before", before)
        _写入(root / "waybill.py", entry)
        _替换(root / "endpoint.json", cfg)
        package = _放包(root, data, digest)
    else:
        receipt = _记录(root)
        if (receipt["config"] != str(path) or receipt["worker"] != digest
                or receipt["after"] != _摘要(after) or receipt["before"] != _摘要(_现有(root / "config.before"))
                or _摘要(before) not in (receipt["before"], receipt["after"])
                or 读取(root / "waybill.py", 2**20) != entry
                or json.loads(读取(root / "endpoint.json", 2048), object_pairs_hook=_唯一) != cfg):
            raise ValueError("原安装、服务或配置不匹配")
        package = root / ("waybill-" + digest + ".pyz")
        if 读取(package, 2**20) != data:
            raise ValueError("安装版本变化")
        if _现有(root / "active.json", 1024) is not None and 选择(root)[1] != package:
            raise ValueError("当前版本不匹配")
    启用(root, archive, 展开=首次)
    sys.path.insert(1, str(package))
    from waybill_identity import 准备程序
    from waybill_mcp import 原申请
    dbpath = root / "requests.sqlite"
    if not 首次:
        文件检查(dbpath)
    with closing(sqlite3.connect(dbpath.as_uri() + ("?mode=rwc" if 首次 else "?mode=ro"), uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        if not 首次 and db.execute("SELECT count(*) FROM installation").fetchone() != (1,):
            raise ValueError("缺少原身份")
        record = 准备程序(db, cfg["service"], "codex")
        if 首次:
            原申请(db)
    if 首次:
        _替换(root / "install.json", dict(config=str(path), worker=digest, before=_摘要(before), after=_摘要(after)))
    _预检(package, digest)
    _核对(path, before)
    if 配对(record) is not True:
        raise ValueError("程序配对未确认")
    if _现有(root / "active.json", 1024) is None:
        _替换(root / "active.json", dict(format=1, protocol=2, current=digest, previous=None))
    if 选择(root)[1] != package:
        raise ValueError("当前入口不匹配")
    _提交(path, before, after)


def _交换(obj):
    print(json.dumps(obj, separators=(",", ":")), flush=True)
    line = sys.stdin.buffer.readline(8193)
    if len(line) > 8192 or not line.endswith(b"\n"):
        raise ValueError()
    return json.loads(line, object_pairs_hook=_唯一)


def main():
    检查解释器()
    root = _目录(Path(os.environ["LOCALAPPDATA"])) / "Waybill-Codex"
    home = Path(os.environ["CODEX_HOME"]) if "CODEX_HOME" in os.environ else Path.home() / ".codex"
    path = _目录(home) / "config.toml"
    before = _现有(path)
    after = 拟配置(root / "waybill.py", (before or b"").decode("utf-8"), 独立=True).encode("utf-8")
    if len(after) > 4 << 20:
        raise ValueError("配置过大")
    首次 = not os.path.lexists(root)
    if not 首次:
        _目录(root)
        _记录(root)
    elif before == after:
        raise ValueError("原安装丢失")
    preview = dict(root=str(root), config=str(path), existing=not 首次)
    mode = _交换(dict(preview=preview))
    if mode.get("native") is True:
        许可 = _确认(dict(preview, store=mode["store"]))
    else:
        许可 = mode.get("approved") is True
    if not 许可:
        print('{"cancelled":true}', flush=True)
        return
    _核对(path, before)
    cfg = _交换(dict(approved=True))
    _核对(path, before)
    if 首次:
        root.mkdir(mode=0o700)
    _目录(root)
    fd = os.open(root / "install.lock", os.O_CREAT | os.O_EXCL | os.O_TEMPORARY | os.O_RDWR)
    try:
        with ZipFile(sys.argv[0]) as archive:
            _安装(root, path, before, after, cfg, archive, lambda rec: _交换(dict(record=rec)), 首次)
    finally:
        os.close(fd)
    print(json.dumps(dict(installed=True, changed=before != after)), flush=True)


if __name__ == "__main__":
    main()

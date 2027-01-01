"""宿主管理进程专用。只从本机标准输入取得安装许可和服务描述，绝不受理邀请或任务。"""
from contextlib import closing
import ctypes
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from zipfile import ZipFile

from waybill_entry import 根目录, 读取, 文件检查, 选择, 包路径, 单次, _唯一
from waybill_install import _放包, _预检, _替换, 拟配置
from waybill_runtime import 检查解释器, 启用


# 同代只接受逐项复验过的来源：de714c0 与试用03 的 RC.3 协议 2 工作包，并非外层安装器。
# 固定入口和依赖仍须逐字节等于本包，不能通过修改用户配置选择来源。
_可更新来源 = frozenset({
    "334d597c42710a0ce5c5620a6cdea613a66d8dbf7c542163eaff5874c5774a98",
    "95095d61005c27666262c16e8c0ba81dd1c2b8fcecb81c36a4c3ce74573ced6d",
})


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
    action = ("核对本机 Codex 接入并补回缺失的 Waybill 工具配置吗？\n不会更换程序身份，也不会恢复其他设置。"
              if 预览.get("repair") else "允许为本机 Codex 安装 Waybill 并与当前 DSH 配对吗？")
    if 预览.get("update"):
        action = ("允许更新本机 Waybill 的 Codex 接入组件吗？\n"
                  "保留程序身份、绑定和任务。若工具配置缺失，将补回 Waybill 工具。")
    text = (action + "\n写入前会备份原配置。不会读取对话、授权绑定或发送任务。\n\n"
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


def _核对握手(result, digest):
    if (result["isError"] is not False or len(result["content"]) != 1
            or json.loads(result["content"][0]["text"], object_pairs_hook=_唯一)
            != {"status": "ok", "protocol": 2, "build": digest[:12], "sourceAvailable": False}):
        raise ValueError("工作包握手失败")


def _核对入口(root, entry, after, digest):
    # 仅在刚核验过的固定入口上运行空参数握手。不可从用户配置取得执行命令。
    path = root / "waybill.py"
    if 读取(path, 2**20) != entry or 拟配置(path, after.decode("utf-8"), 独立=True).encode() != after:
        raise ValueError("接入配置不匹配")
    messages = [dict(id=1, method="initialize", params=dict(protocolVersion="2025-06-18")),
                dict(method="notifications/initialized"), dict(id=2, method="tools/list"),
                dict(id=3, method="tools/call", params=dict(name="waybill_check", arguments={}))]
    raw = b"".join(json.dumps(dict(jsonrpc="2.0", **m)).encode("ascii") + b"\n" for m in messages)
    out = subprocess.run([sys.executable, "-I", "-B", "-S", str(path), "stdio"], input=raw,
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, cwd=root,
                         creationflags=subprocess.CREATE_NO_WINDOW, timeout=22).stdout
    replies = [json.loads(line, object_pairs_hook=_唯一) for line in out.splitlines()]
    if ([r["id"] for r in replies] != [1, 2, 3] or replies[0]["result"]["serverInfo"]["name"] != "waybill"
            or {t["name"] for t in replies[1]["result"]["tools"]} != {
                "waybill_apply", "waybill_list", "waybill_send", "waybill_wait", "waybill_reply", "waybill_status",
                "waybill_check"}):
        raise ValueError("本机入口握手失败")
    _核对握手(replies[2]["result"], digest)


def _编码(obj):
    return json.dumps(obj, separators=(",", ":"), sort_keys=True).encode("ascii")


def _备妥(path, data):
    # 先在同目录写完再原子发布。中断后仅接受逐字节相同的版本文件。
    if _现有(path, 2**20) is None:
        _提交(path, None, data)
    if 读取(path, 2**20) != data:
        raise ValueError("已有同名文件与目标版本不符")


def _版本记录(root, info, source):
    path = root / ("install-" + info["worker"] + ".json")
    return path, _编码(dict(format=1, protocol=2, previous=source, worker=info["worker"],
                            entry=info["entry"], runtime=info["runtime"],
                            install=_摘要(读取(root / "install.json", 4096))))


def _当前版本(root, receipt, info, active, 修复):
    """原始安装记录固定不动。唯一生效点是 active.json，未选中的版本记录不生效。"""
    target = info["worker"]
    if active is None:
        if 修复 or receipt["worker"] != target:
            raise ValueError("缺少原版本指针")
        return None  # 首次登记尚未完成，仍须重新预检并由原服务接受。
    cfg, _ = 选择(root)
    current = cfg["current"]
    if current == receipt["worker"]:
        if cfg["previous"] is not None:
            raise ValueError("初始版本记录冲突")
    else:
        if cfg["previous"] not in _可更新来源 or receipt["worker"] not in _可更新来源:
            raise ValueError("无法核对当前安装记录")
        path, expected = _版本记录(root, dict(info, worker=current), cfg["previous"])
        if 读取(path, 4096) != expected:
            raise ValueError("当前安装记录不符")
    if current != target and (not 修复 or current not in _可更新来源):
        raise ValueError("原版本不在本次升级范围")
    _核对(root / "active.json", active)
    return current


def _安装(root, path, before, after, cfg, archive, 配对, 首次, 修复=False, *, 原指针=None):
    info = json.loads(archive.read("manifest.json"), object_pairs_hook=_唯一)
    entry, data = archive.read("waybill_entry.py"), archive.read("worker.pyz")
    digest = info["worker"]
    if (_摘要(entry) != info["entry"] or _摘要(data) != digest
            or _摘要(archive.read("runtime.json")) != info["runtime"]
            or (info["program"], info["protocol"], info["format"]) != ("codex", 2, 1)):
        raise ValueError("客户端清单不一致")
    当前 = None
    _核对(root / "active.json", 原指针)
    if 首次:
        if before is not None:
            _写入(root / "config.before", before)
        _写入(root / "waybill.py", entry)
        _替换(root / "endpoint.json", cfg)
        package = _放包(root, data, digest)
    else:
        原记录 = 读取(root / "install.json", 4096)
        receipt = json.loads(原记录, object_pairs_hook=_唯一)
        original = _现有(root / "config.before")
        expected = 拟配置(root / "waybill.py", (original or b"").decode(), 独立=True).encode()
        if (receipt["config"] != str(path)
                or receipt["after"] != _摘要(expected) or receipt["before"] != _摘要(original)
                or (not 修复 and (after != expected or before not in (original, expected)))
                or 读取(root / "waybill.py", 2**20) != entry
                or json.loads(读取(root / "endpoint.json", 2048), object_pairs_hook=_唯一) != cfg):
            raise ValueError("原安装、服务或配置不匹配")
        当前 = _当前版本(root, receipt, info, 原指针, 修复)
        package = root / ("waybill-" + digest + ".pyz")
        if 当前 and 当前 != digest:
            _备妥(package, data)
        if 读取(package, 2**20) != data:
            raise ValueError("安装版本变化")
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
    更新 = 当前 is not None and 当前 != digest
    if 更新:
        # 正常调用路径还在用旧版。单独核对新工作包的无目标握手和实际构建号。
        _核对握手(单次(package, digest, dict(name="waybill_check", arguments={})), digest)
        _核对(root / "install.json", 原记录)
        记录路径, 版本内容 = _版本记录(root, info, 当前)
        _备妥(记录路径, 版本内容)
    if 当前 != digest:
        # 更新不覆盖正在用的旧包。新版本预检、原程序核对均通过后再一次性换指针。
        _核对(path, before)
        if 读取(root / "waybill.py", 2**20) != entry:
            raise ValueError("固定入口发生变化")
        if 更新:
            _核对(root / "install.json", 原记录)
            _核对(root / "config.before", original)
            _核对(记录路径, 版本内容)
            if (json.loads(读取(root / "endpoint.json", 2048), object_pairs_hook=_唯一) != cfg
                    or _当前版本(root, receipt, info, 原指针, 修复) != 当前):
                raise ValueError("更新来源发生变化")
        包路径(root, digest)
        _提交(root / "active.json", 原指针, _编码(dict(format=1, protocol=2, current=digest, previous=当前)))
    if 选择(root)[1] != package:
        raise ValueError("当前入口不匹配")
    _核对入口(root, entry, after, digest)
    if 修复 and before != after and before is not None and before != original:
        # 仅追加核准的工具段，保留用户后来修改的其他配置，不拿旧备份覆盖当前文件。
        backup = root / ("config.before-" + _摘要(before))
        if _现有(backup) is None:
            _写入(backup, before)
        _核对(backup, before)
    _提交(path, before, after)
    return 更新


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
    active = None if 首次 else _现有(root / "active.json", 1024)
    if active is not None:
        with ZipFile(sys.argv[0]) as archive:
            info = json.loads(archive.read("manifest.json"), object_pairs_hook=_唯一)
        if 选择(root)[0]["current"] != info["worker"]:
            preview["update"] = True
    mode = _交换(dict(preview=preview))
    修复 = mode.get("repair") is True
    if 修复 and 首次:
        raise ValueError("原程序缺失，不重新登记")
    if mode.get("native") is True:
        许可 = _确认(dict(preview, store=mode["store"], repair=修复))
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
            更新 = _安装(root, path, before, after, cfg, archive, lambda rec: _交换(dict(record=rec)), 首次, 修复, 原指针=active)
    finally:
        os.close(fd)
    print(json.dumps(dict(installed=True, changed=before != after, updated=更新)), flush=True)


if __name__ == "__main__":
    main()

"""0.8 受信安装组件。仅处理调用方明确提供的单个服务和已核准的本机私有目录。"""
from contextlib import closing
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import tomllib
from zipfile import ZipFile, ZipInfo

from waybill_entry import 根目录, 读取, 包路径, 清单, 选择, 单次, 文件检查, _唯一


def 组包(src, 依赖清单=None):
    """仅供受信构建阶段使用。各版本使用相同的固定入口契约。"""
    buf = io.BytesIO()
    with ZipFile(buf, "w") as out:
        if 依赖清单 is not None:
            out.writestr(ZipInfo("waybill_runtime.py"), 读取(src / "waybill_runtime.py", 2**20))
            out.writestr(ZipInfo("runtime.json"), 依赖清单)
        for name in ("waybill_worker.py", "waybill_entry.py", "waybill_mcp.py", "waybill_identity.py", "it_master.py"):
            data = 读取(src / name, 2**20)
            if name == "waybill_worker.py" and 依赖清单 is not None:
                data = b"from waybill_runtime import activate\nactivate()\n" + data
            compile(data, name, "exec")
            out.writestr(ZipInfo("__main__.py" if name == "waybill_worker.py" else name), data)
    return buf.getvalue()


def _替换(path, value):
    data = json.dumps(value, separators=(",", ":")).encode("ascii")
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        except BaseException:
            f.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def _放包(root, data, expected):
    if len(data) > 2**20 or hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("客户端与核准摘要不符")
    path = root / ("waybill-" + expected + ".pyz")
    try:
        with path.open("xb") as f:
            f.write(data)
    except FileExistsError:
        pass
    return 包路径(root, expected)


def _预检(path, digest):
    if 单次(path, digest, None) != {"ready": True}:
        raise ValueError("当前版本无法核对原服务")


def 首次准备(root, cfg, 配对, data, expected):
    """调用者提供管理通道和已批准的包摘要。已有目录一律不重建。"""
    from waybill_identity import 准备程序
    from waybill_mcp import 原申请
    根目录(root.parent)
    if hashlib.sha256(data).hexdigest() != expected or len(data) > 2**20:
        raise ValueError("客户端与核准摘要不符")
    root.mkdir(mode=0o700)
    根目录(root)
    package = _放包(root, data, expected)
    with (root / "waybill.py").open("xb") as f:
        f.write(读取(Path(__file__).with_name("waybill_entry.py"), 2**20))
    with closing(sqlite3.connect(root / "requests.sqlite")) as db:
        record = 准备程序(db, cfg["service"], "codex")
        原申请(db)
    _替换(root / "endpoint.json", cfg)
    _预检(package, expected)
    if 配对(record) is not True:
        raise ValueError("程序配对未获确认")
    _替换(root / "active.json", dict(format=1, protocol=2, current=expected, previous=None))


def 切换版本(root, data, expected):
    cfg = 清单(root)
    # 显式回退只依赖已核准的目标包，当前包损坏时也能回去。
    if expected != cfg["previous"]:
        包路径(root, cfg["current"])
    if 读取(root / "waybill.py", 2**20) != 读取(Path(__file__).with_name("waybill_entry.py"), 2**20):
        raise ValueError("固定入口变化，需要单独升级")
    package = _放包(root, data, expected)
    _预检(package, expected)
    if expected != cfg["current"]:
        _替换(root / "active.json", dict(cfg, current=expected, previous=cfg["current"]))


def 更新端口(root, cfg):
    from waybill_mcp import 配对入口
    选择(root)
    old = json.loads(读取(root / "endpoint.json", 2048), object_pairs_hook=_唯一)
    if (set(old) != {"port", "service"} or set(cfg) != {"port", "service"} or cfg["service"] != old["service"]
            or type(cfg["port"]) is not int or not 1 <= cfg["port"] <= 65535):
        raise ValueError("只允许原服务更新端口")
    path = root / "requests.sqlite"
    文件检查(path)
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        配对入口(db, cfg["service"], cfg["port"]).核对服务()
    _替换(root / "endpoint.json", cfg)


def Codex配置(root, original):
    """生成拟写入的配置。应用到真实宿主前由安装方备份并核对配置未并发变化。"""
    选择(root)
    entry = root / "waybill.py"
    if 读取(entry, 2**20) != 读取(Path(__file__).with_name("waybill_entry.py"), 2**20):
        raise ValueError("固定入口不匹配")
    return 拟配置(entry, original)


def 拟配置(entry, original, *, 独立=False):
    args = ["-I", "-B"] + (["-S"] if 独立 else []) + [str(entry), "stdio"]
    spec = dict(command=sys.executable, args=args, enabled=True, required=False,
                tool_timeout_sec=28830)
    servers = tomllib.loads(original).get("mcp_servers", {})
    if not isinstance(servers, dict):
        raise ValueError("MCP 配置无效")
    if "waybill" in servers:
        if json.dumps(servers["waybill"], sort_keys=True) != json.dumps(spec, sort_keys=True):
            raise ValueError("已有其他 Waybill 入口")
        return original
    lines = [f"{key} = {json.dumps(value, ensure_ascii=False)}" for key, value in spec.items()]
    result = original + "\n[mcp_servers.waybill]\n" + "\n".join(lines) + "\n"
    if tomllib.loads(result)["mcp_servers"]["waybill"] != spec:
        raise ValueError("无法核对 Waybill 入口")
    return result

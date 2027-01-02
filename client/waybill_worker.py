"""安装时打包为 __main__.py。每个进程只处理一份已选版的调用。"""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import threading
import time

import cryptography
from waybill_entry import _唯一, _答复, 根目录, 读取, 文件检查
from waybill_mcp import 原申请, 配对入口, 调用, 握手, _身份交换错误, _响应无效, _服务不匹配


def 读取端口(cfg):
    if (not isinstance(cfg, dict) or not isinstance(cfg.get("service"), dict)
            or set(cfg["service"]) != {"service", "serverKey"}):
        raise ValueError()
    if set(cfg) == {"service", "port"}:
        port = cfg["port"]
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError()
        return port
    if set(cfg) != {"service", "runtime"} or not isinstance(cfg["runtime"], str):
        raise ValueError()
    path = Path(cfg["runtime"])
    if (os.name != "nt" or len(path.drive) != 2 or not path.drive[0].isalpha()
            or not path.is_absolute() or path.name != "runtime.json" or path.parent.name != "identity-v1"):
        raise ValueError()
    根目录(path.parent)
    current = json.loads(读取(path, 1024).decode("utf-8"), object_pairs_hook=_唯一)
    if (not isinstance(current, dict) or set(current) != {"service", "port"}
            or current["service"] != cfg["service"]["service"] or type(current["port"]) is not int
            or not 1 <= current["port"] <= 65535):
        raise ValueError()
    return current["port"]


_任务工具 = {"waybill_send", "waybill_status", "waybill_wait", "waybill_reply"}


def _未提交(params, reason, stage=None, fault=None):
    fields = {"reason": reason}
    if stage is not None and isinstance(params, dict) and params.get("name") in _任务工具:
        fields.update(stage=stage, fault=fault)
    return _答复("not_submitted", **fields)


def _预检故障(exc):
    from http.client import HTTPException
    if isinstance(exc, TimeoutError):
        return "timeout"
    if isinstance(exc, ConnectionError):
        return "connection"
    if isinstance(exc, _身份交换错误):
        return "http"
    if isinstance(exc, _响应无效) or isinstance(exc, HTTPException):
        return "invalid_response"
    if isinstance(exc, _服务不匹配):
        return "service_mismatch"
    return "unavailable"


def 执行(root, params, 断开=None, *, 构建号=None):
    # 服务预检前开始计预算，包含预检耗时；该起点只由内部传递，不接受模型参数。
    起点 = time.monotonic()
    # 只重开原库，避免文件丢失后生成新身份或遗忘旧请求。
    path = root / "requests.sqlite"
    db = None
    try:
        cfg = json.loads(读取(root / "endpoint.json", 2048).decode("utf-8"), object_pairs_hook=_唯一)
        port = 读取端口(cfg)
    except Exception:
        return _未提交(params, "profile_unavailable", "endpoint", "local")
    if isinstance(params, dict) and params.get("name") == "waybill_check":
        return 握手(params, cfg["service"], port, 断开, 构建号)
    try:
        if 文件检查(path).st_size == 0:
            raise ValueError()
        db = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=2)
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("SELECT program,thread,invite,client,request FROM requests LIMIT 0")
        db.execute("SELECT program,thread,short,client,binding,task,digest FROM tasks LIMIT 0")
        db.execute("SELECT program,thread,client,public,sealed FROM profiles LIMIT 0")
        store = 配对入口(db, cfg["service"], port, 断开=断开)
        requests = 原申请(db)
    except Exception:
        if db is not None:
            db.close()
        return _未提交(params, "profile_unavailable", "profile", "local")
    try:
        try:
            store.核对服务()
        except Exception as exc:
            return _未提交(params, "service_unavailable", "preflight", _预检故障(exc))
        if params is None:
            return {"ready": True}
        return 调用(params, requests, store.取通道, 起点)
    finally:
        db.close()


def main():
    path = Path(sys.argv[0])
    root = 根目录(path.parent)
    digest = hashlib.sha256(读取(path, 2**20)).hexdigest()
    msg = json.loads(sys.stdin.buffer.readline(512 * 1024), object_pairs_hook=_唯一)
    if (not sys.flags.isolated or len(sys.argv) != 1 or path.name != "waybill-" + digest + ".pyz"
            or msg.get("build") != digest or msg.get("protocol") != 2 or cryptography.__version__ != "49.0.0"):
        sys.exit(2)
    closed = threading.Event()
    if msg.get("watch") is True:
        def 看管道():
            try:
                os.read(0, 1)
            finally:
                closed.set()
        threading.Thread(target=看管道, daemon=True).start()
    result = 执行(root, msg["params"], closed, 构建号=digest[:12])
    print(json.dumps(dict(build=digest, protocol=2, result=result), separators=(",", ":")))


if __name__ == "__main__":
    main()

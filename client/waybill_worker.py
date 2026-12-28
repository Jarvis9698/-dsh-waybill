"""安装时打包为 __main__.py。每个进程只处理一份已选版的调用。"""
import hashlib
import json
from pathlib import Path
import sqlite3
import sys

import cryptography
from waybill_entry import _唯一, _答复, 根目录, 读取, 文件检查
from waybill_mcp import 原申请, 配对入口, 申请


def 执行(root, params):
    # 只重开原库，避免文件丢失后生成新身份或遗忘旧请求。
    path = root / "requests.sqlite"
    db = None
    try:
        cfg = json.loads(读取(root / "endpoint.json", 2048).decode("utf-8"), object_pairs_hook=_唯一)
        if set(cfg) != {"service", "port"} or set(cfg["service"]) != {"service", "serverKey"}:
            raise ValueError()
        if 文件检查(path).st_size == 0:
            raise ValueError()
        db = sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=2)
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("SELECT program,thread,invite,client,request FROM requests LIMIT 0")
        db.execute("SELECT program,thread,client,public,sealed FROM profiles LIMIT 0")
        store = 配对入口(db, cfg["service"], cfg["port"])
        requests = 原申请(db)
    except Exception:
        if db is not None:
            db.close()
        return _答复("not_submitted", reason="profile_unavailable")
    try:
        try:
            store.核对服务()
        except Exception:
            return _答复("not_submitted", reason="service_unavailable")
        if params is None:
            return {"ready": True}
        return 申请(params, requests, store.取通道)
    finally:
        db.close()


def main():
    path = Path(sys.argv[0])
    root = 根目录(path.parent)
    digest = hashlib.sha256(读取(path, 2**20)).hexdigest()
    msg = json.loads(sys.stdin.buffer.read(512 * 1024), object_pairs_hook=_唯一)
    if (not sys.flags.isolated or len(sys.argv) != 1 or path.name != "waybill-" + digest + ".pyz"
            or msg.get("build") != digest or msg.get("protocol") != 2 or cryptography.__version__ != "49.0.0"):
        sys.exit(2)
    result = 执行(root, msg["params"])
    print(json.dumps(dict(build=digest, protocol=2, result=result), separators=(",", ":")))


if __name__ == "__main__":
    main()

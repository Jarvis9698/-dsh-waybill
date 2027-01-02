"""Windows 本机档案。安装组件选择已配对的服务和程序库，对话只按程序和完整原生编号认回。"""
import base64
import hashlib
import json
import re
import secrets
import time
import uuid
from contextlib import contextmanager

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat, load_der_public_key

from waybill_entry import _唯一
from waybill_mcp import _身份交换错误, _响应无效, _服务不匹配, _任务通道错误, _状态集


def _保护绑定数据(data, 解开=False):
    # 仅用当前 Windows 用户的 DPAPI，不弹出对话框，不回退到明文。
    import ctypes as c

    class Blob(c.Structure):
        _fields_ = [("size", c.c_uint32), ("ptr", c.c_void_p)]

    api = c.WinDLL("crypt32.dll", winmode=0x800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
    处理 = api.CryptUnprotectData if 解开 else api.CryptProtectData
    处理.argtypes = [c.POINTER(Blob), c.c_void_p, c.POINTER(Blob), c.c_void_p, c.c_void_p, c.c_uint32, c.POINTER(Blob)]
    释放 = c.WinDLL("kernel32.dll", winmode=0x800).LocalFree
    释放.argtypes, 释放.restype = [c.c_void_p], c.c_void_p
    输入 = c.create_string_buffer(data)
    原 = Blob(len(data), c.addressof(输入))
    结果 = Blob()
    try:
        if not 处理(c.byref(原), None, None, None, None, 1, c.byref(结果)):
            raise ValueError()
        return c.string_at(结果.ptr, 结果.size)
    finally:
        c.memset(原.ptr, 0, 原.size)
        if 结果.ptr:
            c.memset(结果.ptr, 0, 结果.size)
            释放(结果.ptr)


def _编码(用途, *字段):
    # 列表回执含目标简称，按服务端 JSON.stringify 的 UTF-8 字节核验。保留原本机档案编码。
    return json.dumps(["waybill-id-v2", 用途, *字段], ensure_ascii=用途 != "receipt", separators=(",", ":")).encode("utf-8")


def _公钥(key):
    return key.public_key().public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo).hex()


def _取公钥(hexkey):
    key = load_der_public_key(bytes.fromhex(hexkey))
    if not isinstance(key, Ed25519PublicKey) or key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo).hex() != hexkey:
        raise ValueError("服务公钥无效")
    return key


def _新密钥(上下文):
    key = Ed25519PrivateKey.generate()
    return _公钥(key), _保护绑定数据(hashlib.sha256(上下文).digest() + key.private_bytes_raw())


def _打开(上下文, public, sealed):
    原 = _保护绑定数据(sealed, 解开=True)
    if len(原) != 64 or 原[:32] != hashlib.sha256(上下文).digest():
        raise ValueError("密钥归属变化")
    key = Ed25519PrivateKey.from_private_bytes(原[32:])
    if _公钥(key) != public:
        raise ValueError("密钥不符")
    return key


@contextmanager
def _事务(db):
    db.execute("BEGIN IMMEDIATE")
    try:
        yield
        db.execute("COMMIT")
    except BaseException:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise


def _安装记录(db):
    # 拒绝旧开发库，不能把按已废弃字段拆开的多份登记自动合并。
    columns = tuple(r[1] for r in db.execute("PRAGMA table_info(installation)"))
    if columns != ("singleton", "service", "server_key", "program", "installation", "public", "sealed"):
        raise ValueError("程序配对库版本不符")
    return db.execute("SELECT service,server_key,program,installation,public,sealed FROM installation WHERE singleton=1").fetchone()


def 准备程序(db, 服务, 程序):
    """仅安装时调用。服务描述来自受信管理通道。回传的登记材料不含私钥。"""
    sid, server = 服务["service"], 服务["serverKey"]
    if not re.fullmatch("[a-z][a-z0-9-]{0,31}", 程序) or str(uuid.UUID(sid)) != sid:
        raise ValueError()
    _取公钥(server)
    with _事务(db):
        db.execute("""CREATE TABLE IF NOT EXISTS installation (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), service TEXT NOT NULL, server_key TEXT NOT NULL,
            program TEXT NOT NULL, installation TEXT NOT NULL,
            public TEXT NOT NULL, sealed BLOB NOT NULL) STRICT""")
        db.execute("""CREATE TABLE IF NOT EXISTS profiles (
            program TEXT NOT NULL, thread TEXT NOT NULL, client TEXT NOT NULL UNIQUE,
            public TEXT NOT NULL UNIQUE, sealed BLOB NOT NULL, PRIMARY KEY (program,thread)) STRICT""")
        row = _安装记录(db)
        if not row:
            if db.execute("SELECT 1 FROM profiles LIMIT 1").fetchone():
                raise ValueError("缺少原程序配对")
            iid = str(uuid.uuid4())
            pub, sealed = _新密钥(_编码("program", sid, server, 程序, iid))
            db.execute("INSERT INTO installation VALUES(1,?,?,?,?,?,?)", (sid, server, 程序, iid, pub, sealed))
        else:
            if tuple(row[:3]) != (sid, server, 程序):
                raise ValueError("已有其他配对")
            iid, pub, sealed = row[3:]
            _打开(_编码("program", sid, server, 程序, iid), pub, sealed)
    return dict(service=sid, installation=iid, program=程序, programKey=pub)


def 核对服务证明(sid, 验证服务, 交换):
    nonce = secrets.token_hex(32)
    reply = 交换(dict(action="hello", nonce=nonce))
    if not isinstance(reply, dict):
        raise _响应无效()
    protocol, service, signature = reply.get("protocol"), reply.get("service"), reply.get("signature")
    if (type(protocol) is not int or not isinstance(service, str) or not isinstance(signature, str)):
        raise _响应无效()
    try:
        raw = bytes.fromhex(signature)
    except ValueError:
        raise _响应无效() from None
    if len(raw) != 64:
        raise _响应无效()
    if protocol != 2 or service != sid:
        raise _服务不匹配()
    try:
        验证服务.verify(raw, _编码("hello", sid, 2, nonce))
    except InvalidSignature:
        raise _服务不匹配() from None


def _任务故障(exc):
    from http.client import HTTPException
    if isinstance(exc, TimeoutError):
        return "timeout"
    if isinstance(exc, ConnectionError):
        return "connection"
    if isinstance(exc, _身份交换错误):
        return "http"
    if isinstance(exc, (_响应无效, HTTPException)):
        return "invalid_response"
    if isinstance(exc, (_服务不匹配, InvalidSignature)):
        return "service_mismatch"
    if isinstance(exc, OSError):
        return "unavailable"
    return None


class 本机档案:
    def __init__(self, db, 服务, 程序, 交换):
        self.db, self.交换 = db, 交换
        self.sid, self.server, self.program = 服务["service"], 服务["serverKey"], 程序
        self.验证服务 = _取公钥(self.server)
        self.安装 = self._读取安装()

    def _读取安装(self):
        row = _安装记录(self.db)
        if not row or tuple(row[:3]) != (self.sid, self.server, self.program):
            raise ValueError("未配对")
        return tuple(row[3:])

    def _复核(self):
        if self.安装 != self._读取安装():
            raise ValueError("身份环境变化")

    def 核对服务(self):
        self._复核()
        核对服务证明(self.sid, self.验证服务, self.交换)

    def 取通道(self, 来源, *, 允许新建=True):
        program, thread = 来源
        if (program != self.program or not isinstance(thread, str) or not 1 <= len(thread) <= 256
                or thread.strip() != thread or not thread.isprintable()):
            raise ValueError("对话来源不明")
        iid, pub, sealed = self.安装
        with _事务(self.db):
            self._复核()
            安装钥 = _打开(_编码("program", self.sid, self.server, program, iid), pub, sealed)
            source = hashlib.sha256(_编码("source", self.sid, program, thread)).hexdigest()
            row = self.db.execute("SELECT client,public,sealed FROM profiles WHERE program=? AND thread=?", 来源).fetchone()
            if not row:
                if (self.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='requests'").fetchone()
                        and self.db.execute("SELECT 1 FROM requests WHERE program=? AND thread=? LIMIT 1", 来源).fetchone()):
                    raise ValueError("已有申请但档案丢失")
                if not 允许新建:
                    return None
                client = str(uuid.uuid4())
                key, blob = _新密钥(_编码("profile", iid, source, client))
                self.db.execute("INSERT INTO profiles VALUES(?,?,?,?,?)", (*来源, client, key, blob))
            else:
                client, key, blob = row
            档案钥 = _打开(_编码("profile", iid, source, client), key, blob)

        def 复核档案():
            self._复核()
            if tuple(self.db.execute("SELECT client,public,sealed FROM profiles WHERE program=? AND thread=?",
                                     来源).fetchone() or ()) != (client, key, blob):
                raise ValueError("档案已变化")

        def 发送(req):
            复核档案()
            task = req["op"] in ("dispatch", "status", "reply")
            ref = req["bindingId"] if task else req["after"] if req["op"] == "list" else req["inviteId"]
            交换 = (lambda msg: self.交换(msg, 任务=True)) if task else self.交换
            header = [self.sid, iid, source, client, key, req["op"], ref, req["requestId"], secrets.token_hex(16)]
            签名 = 安装钥.sign(_编码("begin", *header)).hex()
            if task:
                起始阶段 = ("begin" if req["op"] == "dispatch" else "reply" if req["op"] == "reply"
                            else "wait" if len(req["body"]) == 40 else "status")
                提交阶段 = "submit" if req["op"] == "dispatch" else 起始阶段
            else:
                起始阶段 = 提交阶段 = None
            try:
                r = 交换(dict(action="begin", header=header, signature=签名))
                if task:
                    if not isinstance(r, dict):
                        raise _响应无效()
                    try:
                        nonce, deadline, signature = r["nonce"], r["deadline"], r["signature"]
                    except (KeyError, TypeError):
                        raise _响应无效() from None
                    if not isinstance(nonce, str) or not isinstance(signature, str):
                        raise _响应无效()
                    try:
                        sig_bytes = bytes.fromhex(signature)
                    except ValueError:
                        raise _响应无效() from None
                    if len(sig_bytes) != 64:
                        raise _响应无效()
                    self.验证服务.verify(sig_bytes, _编码("challenge", *header, nonce, deadline))
                    now = time.time_ns() // 1_000_000
                    if type(deadline) != int or not now < deadline <= now + 30000 or not re.fullmatch("[0-9a-f]{64}", nonce):
                        raise _响应无效()
                else:
                    nonce, deadline = r["nonce"], r["deadline"]
                    self.验证服务.verify(bytes.fromhex(r["signature"]), _编码("challenge", *header, nonce, deadline))
                    now = time.time_ns() // 1_000_000
                    if type(deadline) != int or not now < deadline <= now + 30000 or not re.fullmatch("[0-9a-f]{64}", nonce):
                        raise ValueError("核对已失效")
            except Exception as exc:
                if task:
                    fault = _任务故障(exc)
                    if fault is not None:
                        raise _任务通道错误(起始阶段, fault) from None
                raise
            复核档案()
            proof = 档案钥.sign(_编码("prove", *header, nonce, deadline)).hex()
            # 只在核对原服务后，随申请提供可供本人核对的原生号。查询原回执无需重送。
            finish = dict(action="finish", nonce=nonce, proof=proof)
            if req["op"] == "apply" and program == "codex":
                finish["threadId"] = thread
            if task:
                finish["body"] = base64.urlsafe_b64encode(req["body"]).rstrip(b"=").decode("ascii")
            try:
                if req["op"] == "reply":
                    out = self.交换(finish, 任务=True, 读取=True)
                elif req["op"] == "status" and len(req["body"]) == 40:
                    ms = int.from_bytes(req["body"][36:], "big")
                    if not 1 <= ms <= 20000:
                        raise ValueError()
                    out = self.交换(finish, 任务=True, 等待毫秒=ms)
                else:
                    out = 交换(finish)
                if task:
                    if not isinstance(out, dict):
                        raise _响应无效()
                    try:
                        payload, signature = out["payload"], out["signature"]
                    except (KeyError, TypeError):
                        raise _响应无效() from None
                    if not isinstance(signature, str):
                        raise _响应无效()
                    try:
                        sig_bytes = bytes.fromhex(signature)
                    except ValueError:
                        raise _响应无效() from None
                    if len(sig_bytes) != 64:
                        raise _响应无效()
                    self.验证服务.verify(sig_bytes, _编码("receipt", *header, nonce, payload))
                    复核档案()
                    try:
                        value = json.loads(payload, object_pairs_hook=_唯一)
                    except (TypeError, ValueError, UnicodeDecodeError):
                        raise _响应无效() from None
                    if not isinstance(value, dict):
                        raise _响应无效()
                    try:
                        期望任务号 = req["body"][:36].decode("ascii")
                    except (AttributeError, UnicodeDecodeError):
                        raise _响应无效() from None
                    if value.get("taskId") != 期望任务号:
                        raise _响应无效()
                    if req["op"] == "dispatch" or (req["op"] == "status" and len(req["body"]) in (36, 40)):
                        if (set(value) != {"taskId", "state"} or not isinstance(value["state"], str)
                                or value["state"] not in _状态集):
                            raise _响应无效()
                    return value
                payload = out["payload"]
                self.验证服务.verify(bytes.fromhex(out["signature"]), _编码("receipt", *header, nonce, payload))
                复核档案()
                return json.loads(payload)
            except Exception as exc:
                if task:
                    fault = _任务故障(exc)
                    if fault is not None:
                        raise _任务通道错误(提交阶段, fault) from None
                raise

        return client, 发送

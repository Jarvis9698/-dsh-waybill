"""Windows 本机档案。每个服务、程序与账号分区独立一库，路径只由安装组件选择。"""
import hashlib
import json
import re
import secrets
import time
import uuid
from contextlib import contextmanager

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat, load_der_public_key

from it_master import _保护绑定数据


def _编码(用途, *字段):
    return json.dumps(["waybill-id-v1", 用途, *字段], ensure_ascii=True, separators=(",", ":")).encode("ascii")


def _公钥(key):
    return key.public_key().public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo).hex()


def _取公钥(hexkey):
    key = load_der_public_key(bytes.fromhex(hexkey))
    if not isinstance(key, Ed25519PublicKey) or key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo).hex() != hexkey:
        raise ValueError("服务公钥无效")
    return key


def _分区(当前账号):
    # 只接受宿主提供的稳定不透明分区标识，不从消息、项目目录或线程号猜账号。
    scope = 当前账号()
    if not isinstance(scope, str) or not re.fullmatch("[0-9a-f]{64}", scope):
        raise ValueError("账号分区不可用")
    return scope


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


def 准备程序(db, 服务, 程序, 当前账号):
    """仅安装时调用。服务描述来自受信管理通道。回传的登记材料不含私钥。"""
    scope = _分区(当前账号)
    sid, server = 服务["service"], 服务["serverKey"]
    if not re.fullmatch("[a-z][a-z0-9-]{0,31}", 程序) or str(uuid.UUID(sid)) != sid:
        raise ValueError()
    _取公钥(server)
    with _事务(db):
        db.execute("""CREATE TABLE IF NOT EXISTS installation (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), service TEXT NOT NULL, server_key TEXT NOT NULL,
            program TEXT NOT NULL, scope TEXT NOT NULL, installation TEXT NOT NULL,
            public TEXT NOT NULL, sealed BLOB NOT NULL) STRICT""")
        db.execute("""CREATE TABLE IF NOT EXISTS profiles (
            program TEXT NOT NULL, thread TEXT NOT NULL, client TEXT NOT NULL UNIQUE,
            public TEXT NOT NULL UNIQUE, sealed BLOB NOT NULL, PRIMARY KEY (program,thread)) STRICT""")
        row = db.execute("SELECT * FROM installation WHERE singleton=1").fetchone()
        if not row:
            if db.execute("SELECT 1 FROM profiles LIMIT 1").fetchone():
                raise ValueError("缺少原程序配对")
            iid = str(uuid.uuid4())
            pub, sealed = _新密钥(_编码("program", sid, server, 程序, scope, iid))
            db.execute("INSERT INTO installation VALUES(1,?,?,?,?,?,?,?)", (sid, server, 程序, scope, iid, pub, sealed))
        else:
            if tuple(row[1:5]) != (sid, server, 程序, scope):
                raise ValueError("已有其他配对")
            iid, pub, sealed = row[5:]
            _打开(_编码("program", sid, server, 程序, scope, iid), pub, sealed)
    return dict(service=sid, installation=iid, program=程序, scope=scope, programKey=pub)


class 本机档案:
    def __init__(self, db, 服务, 程序, 当前账号, 交换):
        self.db, self.账号, self.交换 = db, 当前账号, 交换
        self.sid, self.server, self.program = 服务["service"], 服务["serverKey"], 程序
        self.验证服务 = _取公钥(self.server)
        self.scope = _分区(当前账号)
        self.安装 = self._读取安装()

    def _读取安装(self):
        row = self.db.execute("SELECT * FROM installation WHERE singleton=1").fetchone()
        if not row or tuple(row[1:5]) != (self.sid, self.server, self.program, self.scope):
            raise ValueError("未配对")
        return tuple(row[5:])

    def _复核(self):
        if _分区(self.账号) != self.scope or self.安装 != self._读取安装():
            raise ValueError("身份环境变化")

    def 取通道(self, 来源):
        program, thread = 来源
        if (program != self.program or not isinstance(thread, str) or not 1 <= len(thread) <= 256
                or thread.strip() != thread or not thread.isprintable()):
            raise ValueError("对话来源不明")
        iid, pub, sealed = self.安装
        with _事务(self.db):
            self._复核()
            安装钥 = _打开(_编码("program", self.sid, self.server, program, self.scope, iid), pub, sealed)
            source = hashlib.sha256(_编码("source", self.sid, program, self.scope, thread)).hexdigest()
            row = self.db.execute("SELECT client,public,sealed FROM profiles WHERE program=? AND thread=?", 来源).fetchone()
            if not row:
                if (self.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='requests'").fetchone()
                        and self.db.execute("SELECT 1 FROM requests WHERE program=? AND thread=? LIMIT 1", 来源).fetchone()):
                    raise ValueError("已有申请但档案丢失")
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
            header = [self.sid, iid, source, client, key, req["op"], req["inviteId"], req["requestId"], secrets.token_hex(16)]
            签名 = 安装钥.sign(_编码("begin", *header)).hex()
            r = self.交换(dict(action="begin", header=header, signature=签名))
            nonce, deadline = r["nonce"], r["deadline"]
            self.验证服务.verify(bytes.fromhex(r["signature"]), _编码("challenge", *header, nonce, deadline))
            now = time.time_ns() // 1_000_000
            if type(deadline) != int or not now < deadline <= now + 30000 or not re.fullmatch("[0-9a-f]{64}", nonce):
                raise ValueError("核对已失效")
            复核档案()
            proof = 档案钥.sign(_编码("prove", *header, nonce, deadline)).hex()
            out = self.交换(dict(action="finish", nonce=nonce, proof=proof))
            payload = out["payload"]
            self.验证服务.verify(bytes.fromhex(out["signature"]), _编码("receipt", *header, nonce, payload))
            复核档案()
            return json.loads(payload)

        return client, 发送

"""Waybill 0.8 的 Codex stdio 入口。安装层负责提供已配对的服务和独立请求库。"""
import json
import re
import sqlite3
import sys
import uuid


_对话 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_邀请 = re.compile(r"WB-[0-9a-f]{32}")
_工具 = {
    "name": "waybill_apply",
    "description": "仅在用户明确转发 Waybill 公开邀请时申请绑定。重复调用只核对原申请。需用户在 DSH 批准，不派单。",
    "inputSchema": {"type": "object", "properties": {"inviteId": {"type": "string",
                    "pattern": "^WB-[0-9a-f]{32}$"}}, "required": ["inviteId"], "additionalProperties": False},
    "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False},
}


def _唯一(项):
    结果 = dict(项)
    if len(结果) != len(项):
        raise ValueError()
    return 结果


def _来源(meta):
    # 同一 MCP 进程可能服务多条对话。只取本次宿主元数据，禁止从参数或进程继承身份。
    if not isinstance(meta, dict):
        return None
    tid = meta.get("threadId")
    if not isinstance(tid, str) or not _对话.fullmatch(tid):
        return None
    # 宿主直调可以只有 threadId。实际模型轮次还带一组元数据，不能在两处冲突时任选一处。
    turn = meta.get("x-codex-turn-metadata", {})
    if not isinstance(turn, dict) or ("x-codex-turn-metadata" in meta and "thread_id" not in turn):
        return None
    for fields in (meta, turn):
        if (any(fields[k] != tid for k in ("threadId", "thread_id", "sessionId", "session_id") if k in fields)
                or any(k in fields for k in ("agentId", "agentType", "agent_id", "agent_type"))):
            return None
        # 父对话号只标识来源关系。分叉必须取得不同的独立编号。
        if "forked_from_thread_id" in fields:
            parent = fields["forked_from_thread_id"]
            if not isinstance(parent, str) or not _对话.fullmatch(parent) or parent == tid:
                return None
    return "codex", tid


class 原申请:
    """每个受保护的本机用户、账号、安装和服务分区独立一库。事务先于网络。"""

    def __init__(self, db):
        self.db = db
        db.execute("""CREATE TABLE IF NOT EXISTS requests (
            program TEXT NOT NULL, thread TEXT NOT NULL, invite TEXT NOT NULL,
            client TEXT NOT NULL, request TEXT NOT NULL UNIQUE,
            PRIMARY KEY (program, thread, invite)) STRICT""")

    def 取得(self, 来源, invite, client):
        if self.db.in_transaction:
            raise RuntimeError()
        self.db.execute("BEGIN IMMEDIATE")
        try:
            row = self.db.execute("SELECT client, request FROM requests WHERE program=? AND thread=? AND invite=?",
                                  (*来源, invite)).fetchone()
            if row:
                if row[0] != client:
                    raise ValueError()
                request = row[1]
            else:
                request = str(uuid.uuid4())
                self.db.execute("INSERT INTO requests VALUES(?,?,?,?,?)", (*来源, invite, client, request))
            self.db.execute("COMMIT")
            return dict(op="check" if row else "apply", inviteId=invite, requestId=request)
        except Exception:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise


def _答复(status, **字段):
    data = dict(status=status, **字段)
    return dict(isError=status in ("not_submitted", "unknown", "unavailable"),
                content=[dict(type="text", text=json.dumps(data, separators=(",", ":")))])


def 申请(params, 请求库, 取通道):
    args = params.get("arguments")
    if (set(params) - {"name", "arguments", "_meta"} or params.get("name") != "waybill_apply"
            or not isinstance(args, dict) or set(args) != {"inviteId"}
            or not isinstance(args["inviteId"], str) or not _邀请.fullmatch(args["inviteId"])):
        return _答复("not_submitted", reason="invalid_invitation")
    来源 = _来源(params.get("_meta"))
    if not 来源:
        return _答复("not_submitted", reason="source_unavailable")
    if 请求库 is None or 取通道 is None:
        return _答复("not_submitted", reason="not_paired")
    try:
        # 受信安装组件按来源取通道。编号只供比对，不能替代服务端的持有证明。
        channel = 取通道(来源)
        if channel is None:
            return _答复("not_submitted", reason="account_unavailable")
        client, 发送 = channel
        if (not callable(发送) or not isinstance(client, str) or not _对话.fullmatch(client)
                or uuid.UUID(client).version != 4):
            raise ValueError()
        命令 = 请求库.取得(来源, args["inviteId"], client)
    except Exception:
        return _答复("not_submitted", reason="profile_unavailable")
    try:
        r = 发送(命令)
        status = r.get("status")
        if status == "pending" and r.get("clientId") == client and type(r.get("confirmBy")) is int:
            if r["confirmBy"] > 0 and re.fullmatch("[0-9]{6}", r["comparison"]):
                return _答复("pending", clientId=client, comparison=r["comparison"], confirmBy=r["confirmBy"])
        if status in ("cancelled", "expired", "rejected"):
            return _答复(status)
        if status == "unavailable" and 命令["op"] == "apply":
            return _答复("unavailable")
    except Exception:
        pass
    # 包括先记请求号、尚未发出就崩溃的情况。不能证明原申请无效就不得重发。
    return _答复("unknown", next="check_original")


def 运行(请求库=None, 取通道=None, 输入=None, 输出=None):
    输入 = sys.stdin.buffer if 输入 is None else 输入
    输出 = sys.stdout.buffer if 输出 is None else 输出
    状态 = "new"
    while True:
        raw = 输入.readline(65537)
        if not raw or len(raw) > 65536 or not raw.endswith(b"\n"):
            return
        响应 = dict(jsonrpc="2.0", id=None)
        try:
            msg = json.loads(raw.decode("utf-8"), object_pairs_hook=_唯一)
            if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
                raise ValueError()
            方法 = msg["method"]
            if "id" not in msg:
                if 方法 == "notifications/initialized" and 状态 == "initializing":
                    状态 = "ready"
                continue
            if type(msg["id"]) not in (int, str):
                raise ValueError()
            响应["id"] = msg["id"]
            p = msg.get("params", {})
            if not isinstance(p, dict):
                raise ValueError()
            if 方法 == "initialize" and 状态 == "new" and isinstance(p.get("protocolVersion"), str):
                v = p["protocolVersion"]
                响应["result"] = dict(protocolVersion=v if v in ("2025-03-26", "2025-06-18") else "2025-06-18",
                                    capabilities={"tools": {}}, serverInfo=dict(name="waybill", version="0.8.0-dev"))
                状态 = "initializing"
            elif 方法 == "ping":
                响应["result"] = {}
            elif 状态 != "ready":
                响应["error"] = dict(code=-32600, message="Not initialized")
            elif 方法 == "tools/list":
                响应["result"] = {"tools": [_工具]}
            elif 方法 == "tools/call" and p.get("name") == _工具["name"]:
                响应["result"] = 申请(p, 请求库, 取通道)
            else:
                响应["error"] = dict(code=-32601, message="Unsupported operation")
        except (ValueError, RecursionError, TypeError, sqlite3.Error):
            响应["error"] = dict(code=-32600, message="Invalid request")
        输出.write(json.dumps(响应, separators=(",", ":")).encode("ascii") + b"\n")
        输出.flush()


def 运行已配对(db, 服务, 同宿主调用, 端口, 输入=None, 输出=None):
    """安装组件传入与发起 MCP 调用的宿主相同的 RPC 通道。工具参数不能选择服务或账号。"""
    from http.client import HTTPConnection
    from codex_account import Codex账号, 账号不可用
    from waybill_identity import 本机档案

    if type(端口) is not int or not 1 <= 端口 <= 65535:
        raise ValueError("配对服务不可用")

    def 交换(msg):
        conn = HTTPConnection("127.0.0.1", 端口, timeout=3)
        try:
            conn.request("POST", "/waybill/identity", json.dumps(msg, separators=(",", ":")),
                         {"Content-Type": "application/json"})
            r = conn.getresponse()
            if r.status != 200:
                raise ValueError("服务不可用")
            data = r.read(4097)
            if len(data) > 4096:
                raise ValueError("服务回执过长")
            return json.loads(data.decode("utf-8"), object_pairs_hook=_唯一)
        finally:
            conn.close()

    # 只有有效工具调用才读账号。连接协商、工具发现和普通消息不触发查询。
    try:
        当前账号 = Codex账号(同宿主调用, 服务["service"])
        请求库 = 原申请(db)
    except (ValueError, TypeError, KeyError, sqlite3.Error):
        return 运行(输入=输入, 输出=输出)
    档案 = None

    def 取通道(来源):
        nonlocal 档案
        try:
            if 档案 is None:
                档案 = 本机档案(db, 服务, "codex", 当前账号, 交换)
            return 档案.取通道(来源)
        except 账号不可用:
            return None

    return 运行(请求库, 取通道, 输入, 输出)


if __name__ == "__main__":
    # 安装配对交付前直启只报告未配置，绝不自行选择本机服务。
    运行()

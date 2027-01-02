"""Waybill 0.8 的 Codex stdio 入口。安装层负责提供已配对的服务和独立请求库。"""
import base64
import hashlib
import json
import re
import sqlite3
import sys
import time
import uuid

if __name__ == "__main__" and sys.flags.isolated:
    # 兼容开发脚本的未配对自检。安装版从已核对的 pyz 内导入。
    from pathlib import Path
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from waybill_entry import _唯一, _答复, 标准输入服务, 等待秒数


_对话 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_邀请 = re.compile(r"WB-[0-9a-f]{32}")
_任务号 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
_短号 = re.compile(r"[a-z0-9][a-z0-9_-]{0,31}")


class _身份交换错误(ValueError):
    def __init__(self, status, action, 任务=False):
        super().__init__("服务不可用")
        self.status, self.action, self.任务 = status, action, 任务


class _响应无效(ValueError):
    pass


class _服务不匹配(ValueError):
    pass


class _任务通道错误(ValueError):
    def __init__(self, stage, fault):
        if (stage not in {"begin", "submit", "status", "wait", "reply"}
                or fault not in {"connection", "timeout", "http", "invalid_response", "service_mismatch", "unavailable"}):
            raise ValueError()
        super().__init__("任务通道异常")
        self.stage, self.fault = stage, fault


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
    """已配对程序与服务的本机请求库。事务先于网络。"""

    def __init__(self, db):
        self.db = db
        db.execute("""CREATE TABLE IF NOT EXISTS requests (
            program TEXT NOT NULL, thread TEXT NOT NULL, invite TEXT NOT NULL,
            client TEXT NOT NULL, request TEXT NOT NULL UNIQUE,
            PRIMARY KEY (program, thread, invite)) STRICT""")
        db.execute("""CREATE TABLE IF NOT EXISTS tasks (
            program TEXT NOT NULL, thread TEXT NOT NULL, short TEXT NOT NULL,
            client TEXT NOT NULL, binding TEXT NOT NULL, task TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
            PRIMARY KEY(program,thread,short)) STRICT""")

    def 原任务(self, 来源, client, binding, short, text):
        # 先独占登记再交给网络。无论上次退出在哪一步，后续进程至多核对，不接管投递。
        if self.db.in_transaction:
            raise RuntimeError()
        self.db.execute("BEGIN IMMEDIATE")
        try:
            row = self.db.execute("SELECT client,binding,task,digest FROM tasks WHERE program=? AND thread=? AND short=?",
                                  (*来源, short)).fetchone()
            digest = hashlib.sha256(text).hexdigest() if text else None
            # 只作去重定位。即使本地索引缺行，同一档案、绑定和短号也不能在服务端生成第二单。
            task = str(uuid.uuid5(uuid.UUID(client), binding + "/" + short))
            if row:
                if row[:2] != (client, binding) or (text and row[3] != digest):
                    return "conflict", None
                if row[2] != task:
                    raise ValueError()
                return "status", row[2]
            if not text:
                return "unknown", None
            self.db.execute("INSERT INTO tasks VALUES(?,?,?,?,?,?,?)", (*来源, short, client, binding, task, digest))
            self.db.execute("COMMIT")
            return "dispatch", task
        finally:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")

    def 核对原任务短号(self, 来源, client, binding, task, 当前短号=None):
        try:
            rows = self.db.execute(
                "SELECT short,digest FROM tasks WHERE program=? AND thread=? AND client=? AND binding=? AND task=?",
                (*来源, client, binding, task)).fetchall()
        except sqlite3.Error:
            return None
        if len(rows) != 1:
            return None
        short, digest = rows[0]
        if (not isinstance(short, str) or not _短号.fullmatch(short) or short == 当前短号
                or not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest)
                or not _绑定号(client) or not _绑定号(binding)
                or not isinstance(task, str) or not _任务号.fullmatch(task)):
            return None
        try:
            if str(uuid.uuid5(uuid.UUID(client), binding + "/" + short)) != task:
                return None
        except (ValueError, TypeError):
            return None
        return short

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
        client, 发送 = 取通道(来源)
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
        if status == "approved" and r.get("clientId") == client:
            ref = r.get("bindingId")
            if isinstance(ref, str) and _对话.fullmatch(ref) and uuid.UUID(ref).version == 4:
                return _答复("approved", clientId=client, bindingId=ref)
        if status in ("cancelled", "expired", "rejected", "revoked"):
            return _答复(status)
        if status == "unavailable" and 命令["op"] == "apply":
            return _答复("unavailable")
    except Exception:
        pass
    # 包括先记请求号、尚未发出就崩溃的情况。不能证明原申请无效就不得重发。
    return _答复("unknown", next="check_original")


def _绑定号(x):
    return isinstance(x, str) and _对话.fullmatch(x) and uuid.UUID(x).version == 4


def _列表扩展预算足(起点):
    # 沿用 15 秒保护与 9 秒余量；列表没有等待秒数。
    return time.monotonic() - 起点 <= 15 - 9


def _列表可回退(exc):
    return (isinstance(exc, _身份交换错误) and exc.status == 400
            and exc.action == "begin" and exc.任务 is False)


def _列表结果(r, after, 扩展=False, 请求库=None, 来源=None, client=None):
    if (not isinstance(r, dict) or set(r) != {"status", "items", "next"} or r["status"] != "ok"
            or not isinstance(r["items"], list) or len(r["items"]) > 4):
        raise ValueError()
    last = after
    out_items = []
    for row in r["items"]:
        if not isinstance(row, dict) or not (
                set(row) == {"bindingId", "title", "actions", "bindingUntil", "timeoutMinutes"}
                or 扩展 and set(row) == {"bindingId", "title", "actions", "bindingUntil", "timeoutMinutes", "activeTask"}):
            raise ValueError()
        ref, name, end, minutes = row["bindingId"], row["title"], row["bindingUntil"], row["timeoutMinutes"]
        if (not _绑定号(ref) or ref <= last or row["actions"] != ["dispatch", "status", "reply"]
                or not isinstance(name, str) or not name.strip() or len(name) > 24
                or re.search(r"[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]", name)
                or end is not None and (type(end) is not int or not 0 < end <= 253402300799999)
                or minutes is not None and (type(minutes) is not int or not 1 <= minutes <= 35791)):
            raise ValueError()
        out = {k: row[k] for k in ("bindingId", "title", "actions", "bindingUntil", "timeoutMinutes")}
        if "activeTask" in row:
            active = row["activeTask"]
            if not isinstance(active, dict) or set(active) != {"taskId", "state"}:
                raise ValueError()
            task_id, state = active["taskId"], active["state"]
            if (not isinstance(task_id, str) or not _任务号.fullmatch(task_id)
                    or state not in ("accepted", "running")):
                raise ValueError()
            key = None
            try:
                lookup = getattr(请求库, "核对原任务短号", None)
                if callable(lookup):
                    key = lookup(来源, client, ref, task_id, None)
            except Exception:
                key = None
            if not isinstance(key, str) or not _短号.fullmatch(key):
                key = None
            out["activeTask"] = {"state": state, **({"taskKey": key} if key else {})}
        out_items.append(out)
        last = ref
    cursor = r["next"]
    if cursor is not None and (len(r["items"]) != 4 or cursor != last):
        raise ValueError()
    return _答复("ok", items=out_items, next=cursor)


_状态集 = {"accepted", "running", "completed", "failed", "interrupted", "timeout", "expired_unclaimed",
        "needs_review", "not_sent", "unknown", "conflict", "unavailable"}
_诊断状态 = {"needs_review", "failed", "interrupted", "timeout", "expired_unclaimed"}
_事件码 = {"registered", "binding_busy", "attempted", "delivered", "claimed", "claim_failed",
        "completed", "failed", "interrupted", "timeout", "expired_unclaimed", "not_sent",
        "needs_review", "settle_failed"}
_终态事件码 = {"completed", "failed", "interrupted", "timeout", "expired_unclaimed", "not_sent", "needs_review"}
_最大安全整数 = 9007199254740991


def 读答复(发送, binding, task, short, offset, limit):
    # 每页重新验证同一原任务。失权、错页或中途失败时不输出已收集的部分。
    pos, end = offset, offset + limit
    chunks = []
    for _ in range(9):
        size = min(8192, end - pos)
        body = task.encode("ascii") + pos.to_bytes(4, "big") + size.to_bytes(4, "big")
        r = 发送(dict(op="reply", bindingId=binding, body=body, requestId=hashlib.sha256(body).hexdigest()))
        if not isinstance(r, dict) or r.get("taskId") != task:
            raise ValueError()
        if r.get("state") != "completed":
            if set(r) != {"taskId", "state"} or r["state"] not in _状态集 | {"reply_missing", "invalid_offset"}:
                raise ValueError()
            if chunks and r["state"] not in ("unavailable", "reply_missing"):
                raise ValueError()
            return _答复(r["state"], taskKey=short)
        if (set(r) != {"taskId", "state", "offset", "nextOffset", "more", "truncated", "body", "policyRevision"}
                or type(r["offset"]) is not int or r["offset"] != pos or type(r["nextOffset"]) is not int
                or type(r["more"]) is not bool or type(r["truncated"]) is not bool
                or type(r["policyRevision"]) is not int or r["policyRevision"] <= 0
                or not isinstance(r["body"], str) or not re.fullmatch("[A-Za-z0-9_-]{1,10923}", r["body"])):
            raise ValueError()
        data = base64.urlsafe_b64decode(r["body"] + "===")
        if (not 0 < len(data) <= size or base64.urlsafe_b64encode(data).rstrip(b"=").decode() != r["body"]
                or pos + len(data) != r["nextOffset"] or pos + len(data) > 65536
                or r["more"] and (len(data) < size - 3 or pos + len(data) >= 65536)):
            raise ValueError()
        stamp = (r["policyRevision"], r["truncated"])
        if chunks and stamp != original:
            raise ValueError()
        original = stamp
        chunks.append(data.decode("utf-8"))
        pos += len(data)
        if not r["more"] or end - pos < 4:
            return _答复("completed", taskKey=short, text="".join(chunks), offset=offset, nextOffset=pos,
                       more=r["more"], truncated=r["truncated"])
    raise ValueError()


def _明细预算足(起点, until, 秒数):
    now = time.monotonic()
    if 秒数 and now >= until:
        return False
    # 15 秒保护预算扣除已消耗，并预留两次本机交换(各3秒)及启动、查库、输出余量共9秒。
    return now - 起点 <= 15 + 秒数 - 9


def _事件列表(r, task, 基础状态):
    if not isinstance(r, dict) or set(r) != {"taskId", "state", "events"}:
        return None
    if r["taskId"] != task or r["state"] != 基础状态:
        return None
    事件 = r["events"]
    if not isinstance(事件, list) or not 1 <= len(事件) <= 8:
        return None
    见过, 结果 = set(), []
    for 项 in 事件:
        if not isinstance(项, list) or len(项) != 2:
            return None
        码, 时 = 项
        if (not isinstance(码, str) or 码 not in _事件码 or 码 in 见过
                or type(时) is not int or not 0 <= 时 <= _最大安全整数):
            return None
        见过.add(码)
        结果.append([码, 时])
    终态位置 = [i for i, (码, _) in enumerate(结果) if 码 in _终态事件码]
    if len(终态位置) > 1 or any(结果[i][0] != 基础状态 for i in 终态位置):
        return None
    if 终态位置 and 终态位置[0] != len(结果) - 1:
        return None
    if 基础状态 in _诊断状态 and "binding_busy" in 见过:
        return None
    if "claimed" in 见过 and "claim_failed" in 见过:
        return None
    if 基础状态 == "expired_unclaimed" and ("claimed" in 见过 or "claim_failed" in 见过):
        return None
    if "claim_failed" in 见过 and 基础状态 != "needs_review":
        return None
    if "settle_failed" in 见过:
        if 基础状态 != "needs_review" or 终态位置 or 结果[-1][0] != "settle_failed":
            return None
    return 结果


def _补查事件(发送, binding, task, 基础状态):
    try:
        body = task.encode("ascii") + b"WB4:events"
        r = 发送(dict(op="status", bindingId=binding, body=body,
                     requestId=hashlib.sha256(body).hexdigest()))
        return _事件列表(r, task, 基础状态)
    except Exception:
        return None


def _补查忙因(发送, 请求库, 来源, client, binding, task, short):
    try:
        body = task.encode("ascii") + b"WB4:detail"
        r = 发送(dict(op="status", bindingId=binding, body=body,
                     requestId=hashlib.sha256(body).hexdigest()))
    except Exception:
        return None
    if (not isinstance(r, dict) or set(r) != {"taskId", "state", "reason", "blockedBy"}
            or r.get("taskId") != task or r.get("state") != "not_sent"
            or r.get("reason") != "binding_busy"):
        return None
    blocked = r.get("blockedBy")
    if not isinstance(blocked, str) or not _任务号.fullmatch(blocked) or blocked == task:
        return None
    key = None
    try:
        lookup = getattr(请求库, "核对原任务短号", None)
        if callable(lookup):
            key = lookup(来源, client, binding, blocked, short)
    except Exception:
        key = None
    if not isinstance(key, str) or not _短号.fullmatch(key) or key == short:
        return _答复("not_sent", taskKey=short, reason="binding_busy")
    return _答复("not_sent", taskKey=short, reason="binding_busy", blockedByTaskKey=key)


def 任务(params, 请求库, 取通道, 起点=None):
    if 起点 is None:
        起点 = time.monotonic()
    args = params.get("arguments")
    派单 = params["name"] == "waybill_send"
    秒数 = 等待秒数(params)
    fields = {"bindingId", "taskKey", "instruction"} if 派单 else {"bindingId", "taskKey"}
    if params["name"] == "waybill_reply" and isinstance(args, dict):
        offset, limit = args.get("offset", 0), args.get("limit", 2048)
        if type(offset) is not int or not 0 <= offset < 65536 or type(limit) is not int or not 4 <= limit <= 65536:
            return _答复("not_submitted", reason="invalid_parameters")
        fields.update(args.keys() & {"offset", "limit"})
    elif params["name"] in ("waybill_send", "waybill_wait") and isinstance(args, dict) and "waitSeconds" in args:
        fields.add("waitSeconds")
    if (秒数 is None or set(params) - {"name", "arguments", "_meta"} or not isinstance(args, dict) or set(args) != fields
            or not _绑定号(args["bindingId"]) or not isinstance(args["taskKey"], str)
            or not re.fullmatch("[a-z0-9][a-z0-9_-]{0,31}", args["taskKey"])):
        return _答复("not_submitted", reason="invalid_parameters")
    binding, short = args["bindingId"], args["taskKey"]
    try:
        raw = args.get("instruction", "")
        text = raw.encode("utf-8")
        if 派单 and (not raw.strip() or "\0" in raw or len(text) > 16384):
            raise ValueError()
    except (AttributeError, ValueError):
        return _答复("not_submitted", reason="invalid_instruction")
    来源 = _来源(params.get("_meta"))
    if not 来源 or not 取通道 or 请求库 is None:
        return _答复("not_submitted", reason="source_unavailable" if not 来源 else "not_paired")
    try:
        client, 发送 = 取通道(来源, 允许新建=False)
        if not _绑定号(client) or not callable(发送):
            raise ValueError()
        op, task = 请求库.原任务(来源, client, binding, short, text)
        if task is None:
            return _答复(op, taskKey=short)
    except Exception:
        return _答复("not_submitted", reason="profile_unavailable", stage="profile", fault="local")
    try:
        if params["name"] == "waybill_reply":
            return 读答复(发送, binding, task, short, offset, limit)
        until = time.monotonic() + 秒数
        while True:
            # 只有首次可带正文。每段由同一档案重新签名，等待不跨越单次许可的 30 秒窗口。
            start = time.monotonic()
            ms = min(20000, max(1, int((until - start) * 1000))) if 秒数 and op == "status" else 0
            body = task.encode("ascii") + (text if op == "dispatch" else ms.to_bytes(4, "big") if ms else b"")
            r = 发送(dict(op=op, bindingId=binding, body=body, requestId=hashlib.sha256(body).hexdigest()))
            if set(r) != {"taskId", "state"} or r["taskId"] != task or r["state"] not in _状态集:
                raise ValueError()
            if not 秒数 or r["state"] not in ("accepted", "running"):
                if (r["state"] == "not_sent"
                        and params["name"] in ("waybill_send", "waybill_status", "waybill_wait")
                        and _明细预算足(起点, until, 秒数)):
                    忙因 = _补查忙因(发送, 请求库, 来源, client, binding, task, short)
                    if 忙因 is not None:
                        return 忙因
                if params["name"] == "waybill_status" and r["state"] in _诊断状态:
                    try:
                        if _明细预算足(起点, until, 秒数):
                            事件 = _补查事件(发送, binding, task, r["state"])
                            if 事件 is not None:
                                return _答复(r["state"], taskKey=short, events=事件)
                    except Exception:
                        pass
                return _答复(r["state"], taskKey=short)
            now = time.monotonic()
            if now >= until or (ms and until - now < 0.002):
                return _答复("wait_elapsed", taskKey=short, progress=r["state"], canResume=True)
            if ms and (now - start) * 1000 + 5 < ms:
                # 不支持阻塞的服务不可降级为高频短查询。
                raise ValueError()
            op = "status"
    except _任务通道错误 as exc:
        if op == "dispatch" and exc.stage == "begin":
            return _答复("not_submitted", taskKey=short, stage=exc.stage, fault=exc.fault,
                       next="check_original")
        return _答复("unknown", taskKey=short, stage=exc.stage, fault=exc.fault, next="check_original")
    except Exception:
        pass
    return _答复("unknown", taskKey=short, next="check_original")


def 调用(params, 请求库, 取通道, 起点=None):
    if 起点 is None:
        起点 = time.monotonic()
    if params.get("name") in ("waybill_send", "waybill_status", "waybill_wait", "waybill_reply"):
        return 任务(params, 请求库, 取通道, 起点)
    if params.get("name") != "waybill_list":
        return 申请(params, 请求库, 取通道)
    args = params.get("arguments", {})
    if (set(params) - {"name", "arguments", "_meta"} or not isinstance(args, dict)
            or set(args) - {"after"} or ("after" in args and not _绑定号(args["after"]))):
        return _答复("not_submitted", reason="invalid_parameters")
    来源 = _来源(params.get("_meta"))
    if not 来源:
        return _答复("not_submitted", reason="source_unavailable")
    if not 取通道:
        return _答复("not_submitted", reason="not_paired")
    after = args.get("after", "")
    try:
        通道 = 取通道(来源, 允许新建=False)
        if 通道 is None:
            return _答复("unavailable") if after else _答复("ok", items=[], next=None)
        client, 发送 = 通道
        if _列表扩展预算足(起点):
            try:
                r = 发送(dict(op="list", after=after, requestId="WB4:list:" + str(uuid.uuid4())))
                return _列表结果(r, after, True, 请求库, 来源, client)
            except Exception as exc:
                if not _列表可回退(exc) or not _列表扩展预算足(起点):
                    raise
        return _列表结果(发送(dict(op="list", after=after, requestId=str(uuid.uuid4()))), after, False, 请求库, 来源, client)
    except Exception:
        return _答复("unavailable")


def 运行(请求库=None, 取通道=None, 输入=None, 输出=None):
    return 标准输入服务(lambda p: 调用(p, 请求库, 取通道), 输入, 输出)


def _本机交换(端口, 断开):
    from http.client import HTTPConnection

    if type(端口) is not int or not 1 <= 端口 <= 65535:
        raise ValueError("配对服务不可用")

    from http.client import HTTPException, RemoteDisconnected

    def 交换(msg, *, 任务=False, 等待毫秒=0, 读取=False):
        if 断开 is not None and 断开.is_set():
            raise ConnectionError()
        conn = HTTPConnection("127.0.0.1", 端口, timeout=3)
        try:
            try:
                conn.request("POST", "/waybill/task" if 任务 else "/waybill/identity", json.dumps(msg, separators=(",", ":")),
                             {"Content-Type": "application/json"})
                if 等待毫秒:
                    conn.sock.settimeout(3 + 等待毫秒 / 1000)
                r = conn.getresponse()
            except RemoteDisconnected:
                raise ConnectionError() from None
            except HTTPException:
                raise _响应无效() from None
            if r.status != 200:
                raise _身份交换错误(r.status, msg.get("action") if isinstance(msg, dict) else None, bool(任务))
            cap = 16384 if 读取 else 4096
            try:
                data = r.read(cap + 1)
            except RemoteDisconnected:
                raise ConnectionError() from None
            except HTTPException:
                raise _响应无效() from None
            if len(data) > cap:
                raise _响应无效()
            try:
                value = json.loads(data.decode("utf-8"), object_pairs_hook=_唯一)
            except (ValueError, TypeError, RecursionError):
                raise _响应无效() from None
            if not isinstance(value, dict):
                raise _响应无效()
            return value
        finally:
            conn.close()

    return 交换


def 配对入口(db, 服务, 端口, *, 断开=None):
    """服务与端口由安装组件核对。仅从本次 MCP 调用识别对话。"""
    from waybill_identity import 本机档案
    return 本机档案(db, 服务, "codex", _本机交换(端口, 断开))


def 握手(params, 服务, 端口, 断开, 构建号):
    # 不打开档案库。只验证安装时固定的服务、协议和宿主随本次调用提供的来源格式。
    from waybill_identity import 核对服务证明, _取公钥
    if set(params) - {"name", "arguments", "_meta"} or params.get("arguments", {}) != {}:
        return _答复("not_submitted", reason="invalid_parameters")
    try:
        核对服务证明(服务["service"], _取公钥(服务["serverKey"]), _本机交换(端口, 断开))
    except Exception:
        return _答复("not_submitted", reason="service_unavailable")
    return _答复("ok", protocol=2, build=构建号, sourceAvailable=bool(_来源(params.get("_meta"))))


def 运行已配对(db, 服务, 端口, *, 输入=None, 输出=None):
    try:
        档案 = 配对入口(db, 服务, 端口)
        请求库 = 原申请(db)
    except (ValueError, TypeError, KeyError, sqlite3.Error):
        return 运行(输入=输入, 输出=输出)
    return 运行(请求库, 档案.取通道, 输入, 输出)


if __name__ == "__main__":
    运行()

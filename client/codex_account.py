"""Codex 账号分区。只接受接入层提供的同一宿主 RPC，不读登录文件或另启宿主猜账号。"""
import hashlib
import json
import re
import threading


class 账号不可用(ValueError):
    pass


def _标识(s):
    return isinstance(s, str) and re.fullmatch(r"[A-Za-z0-9._:-]{1,256}", s) is not None


def _账号分区(响应, 服务号):
    if not isinstance(响应, dict) or not _标识(服务号):
        raise 账号不可用()
    account = 响应.get("account")
    routing = 响应.get("workspaceRouting")
    if (not isinstance(account, dict) or account.get("type") != "chatgpt"
            or not isinstance(routing, dict) or not _标识(响应.get("userId"))
            or not _标识(routing.get("chatgptAccountId"))):
        raise 账号不可用()
    # 名称、邮箱、套餐及路由策略可变，不参与分区。原标识不写入 Waybill 库和日志。
    fields = ["waybill-codex-account-v1", 服务号, 响应["userId"], routing["chatgptAccountId"]]
    return hashlib.sha256(json.dumps(fields, separators=(",", ":")).encode("ascii")).hexdigest()


class Codex账号:
    """一个实例只接受同一宿主连接和同一分区。换号或来源中断后需要重新接入。"""
    def __init__(self, 同宿主调用, 服务号):
        self._调用 = 同宿主调用
        self._服务号 = 服务号
        self._原分区 = None
        self._锁 = threading.Lock()
        self._已断开 = threading.Event()

    def 断开(self):
        self._已断开.set()

    def __call__(self):
        with self._锁:
            if self._已断开.is_set():
                raise 账号不可用()
            try:
                结果 = self._调用("account/read", {"refreshToken": False})
                分区 = _账号分区(结果, self._服务号)
            except Exception:
                self.断开()
                raise 账号不可用() from None
            if self._已断开.is_set() or self._原分区 not in (None, 分区):
                self.断开()
                raise 账号不可用()
            self._原分区 = 分区
            return 分区

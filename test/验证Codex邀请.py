"""Windows 隔离专项。真实 Codex、MCP、双端档案和公开邀请。固定模型响应、模拟账号和管理登录。"""
import json
from contextlib import contextmanager, ExitStack
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import uuid


def 节点(node, root, **操作):
    r = subprocess.run([node, str(root / "fixture.mjs")], cwd=root, input=json.dumps(操作).encode("ascii"),
                       capture_output=True, timeout=8, check=True)
    return json.loads(r.stdout)


def 模拟账号(method, params):
    if method != "account/read" or params != {"refreshToken": False}:
        raise ValueError()
    return dict(account=dict(type="chatgpt"), userId="fixture-user", workspaceRouting=dict(chatgptAccountId="fixture-scope"))


def 停机登记数(目录):
    uri = (目录 / "identity-v1" / "service.sqlite").as_uri() + "?mode=ro"
    db = sqlite3.connect(uri, uri=True)
    try:
        return db.execute("SELECT count(*) FROM verified_profiles WHERE active=1").fetchone()[0]
    finally:
        db.close()


def 工具():
    root = Path(__file__).resolve().parent
    if Path(__file__).name != "probe.py" or not (root / "fixture.mjs").is_file():
        sys.exit("只允许从本次临时夹具启动")
    sys.path.insert(0, str(root))
    import waybill_mcp
    cfg = json.loads((root / "fixture.json").read_bytes())
    db = sqlite3.connect(root / "requests.sqlite")
    try:
        waybill_mcp.运行已配对(db, cfg["service"], 模拟账号, cfg["port"])
    finally:
        db.close()


@contextmanager
def 启动(node, 目录, mode):
    sys.path.insert(0, str(目录))
    child = subprocess.Popen([node, str(目录 / "identity.mjs"), mode], cwd=目录, stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
    timer = threading.Timer(50, child.kill)
    timer.start()
    try:
        def 管理(**msg):
            child.stdin.write(json.dumps(msg).encode("ascii") + b"\n")
            child.stdin.flush()
            return json.loads(child.stdout.readline())
        cfg = json.loads(child.stdout.readline())
        yield 管理, cfg
    finally:
        timer.cancel()
        try:
            child.stdin.close()
            child.wait(4)
        except (BrokenPipeError, subprocess.TimeoutExpired):
            child.kill()
            child.wait(4)
        finally:
            child.stdout.close()
            timer.join()


@contextmanager
def 安装(node, 目录):
    sys.path.insert(0, str(目录))
    from waybill_identity import 准备程序
    from codex_account import Codex账号
    记录 = dict(storeId=str(uuid.uuid4()))
    宿主文件 = 目录 / "fixture-host.json"
    宿主文件.write_text(json.dumps(记录), encoding="ascii")
    with ExitStack() as 栈:
        操作, cfg = 栈.enter_context(启动(node, 目录, "create"))
        记录["pin"] = cfg["service"]
        宿主文件.write_text(json.dumps(记录), encoding="ascii")
        db = sqlite3.connect(目录 / "requests.sqlite")
        try:
            record = 准备程序(db, cfg["service"], "codex", Codex账号(模拟账号, cfg["service"]["service"]))
            if not 操作(op="pair", record=record):
                raise RuntimeError("隔离配对失败")
        finally:
            db.close()
        (目录 / "fixture.json").write_text(json.dumps(cfg), encoding="ascii")

        def 管理(**msg):
            return 操作(**msg)

        def 重开():
            nonlocal 操作
            栈.close()
            if 停机登记数(目录) != 2:
                raise RuntimeError("服务停机后应保存 A 和 B 两条档案")
            操作, new = 栈.enter_context(启动(node, 目录, "open"))
            if new["service"] != 记录["pin"]:
                raise RuntimeError("服务身份变化")
            (目录 / "fixture.json").write_text(json.dumps(new), encoding="ascii")

        yield 管理, 重开


class 固定响应(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        if self.path != "/v1/responses" or not 0 < n < 2_000_000:
            return self.send_error(400)
        body = json.loads(self.rfile.read(n))
        s = self.server
        s.count += 1
        i = s.count
        if s.invite is None:
            item = dict(type="message", role="assistant", id="summary",
                        content=[dict(type="output_text", text="Fixture summary")])
        elif s.call_id is None:
            if not any(x.get("name") == "mcp__waybill" and "waybill_apply" in str(x) for x in body["tools"]):
                return self.send_error(400)
            if s.invite["instruction"] not in str(body["input"]):
                return self.send_error(400)
            s.call_id = "fixture" + str(i)
            item = dict(type="function_call", namespace="mcp__waybill", name="waybill_apply", call_id=s.call_id,
                        arguments=json.dumps(dict(inviteId=s.invite["inviteId"])))
        elif s.output is None:
            out, = [x for x in body["input"] if x.get("type") == "function_call_output" and x.get("call_id") == s.call_id]
            s.output = out["output"]
            item = dict(type="message", role="assistant", id="msg",
                        content=[dict(type="output_text", text="Fixture complete")])
        else:
            return self.send_error(400)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def emit(ty, **rest):
            self.wfile.write(("event: " + ty + "\ndata: " + json.dumps(dict(type=ty, **rest)) + "\n\n").encode())

        rid = "r" + str(i)
        emit("response.created", response=dict(id=rid, status="in_progress", output=[]))
        emit("response.output_item.done", output_index=0, item=item)
        emit("response.completed", response=dict(id=rid, status="completed", output=[item],
                                                 usage=dict(input_tokens=1, output_tokens=1, total_tokens=2)))


def 验证(codex, node, root):
    repo = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(repo / "test"))
    from 验证Codex输入 import 服务, 隔离环境, 要求
    home, work = root / "home", root / "empty"
    home.mkdir()
    work.mkdir()
    (root / "lib").mkdir()
    (root / "test").mkdir()
    夹具 = root / "test"
    for src, dst in [("lib/public-invitations.js", root / "lib/public-invitations.js"),
                     ("lib/client-identity.js", root / "lib/client-identity.js"),
                     ("lib/service-identity.js", root / "lib/service-identity.js"),
                     ("client/codex_account.py", 夹具 / "codex_account.py"),
                     ("test/身份服务夹具.mjs", 夹具 / "identity.mjs"),
                     ("client/it_master.py", 夹具 / "it_master.py"),
                     ("client/waybill_identity.py", 夹具 / "waybill_identity.py"),
                     ("test/公开邀请夹具.mjs", 夹具 / "fixture.mjs"),
                     ("test/验证Codex邀请.py", 夹具 / "probe.py"),
                     ("client/waybill_mcp.py", 夹具 / "waybill_mcp.py")]:
        shutil.copyfile(repo / src, dst)
    (root / "package.json").write_text('{"type":"module"}', encoding="ascii")
    with 安装(node, 夹具) as (管理, 重开服务), ThreadingHTTPServer(("127.0.0.1", 0), 固定响应) as model:
        邀请 = 管理(op="issue")
        model.count = 0
        env = 隔离环境(home, model.server_port)
        args = ["-I", "-B", str(夹具 / "probe.py"), "stdio"]
        with (home / "config.toml").open("a", encoding="utf-8") as f:
            f.write("\n[mcp_servers.waybill]\ncommand=" + json.dumps(sys.executable)
                    + "\nargs=" + json.dumps(args) + "\nrequired=true\nenabled=true\n")
        params = dict(cwd=str(work), modelProvider="local-fixture", sandbox="read-only", approvalPolicy="never")
        线程 = threading.Thread(target=model.serve_forever, daemon=True)

        def 模型申请(tid, invite):
            before = model.count
            model.invite, model.output, model.call_id = invite, None, None
            call("turn/start", dict(threadId=tid, input=[dict(type="text", text=invite["instruction"])]))
            要求(model.count == before + 2 and isinstance(model.output, list), "未收到模拟模型的工具回执")
            消息 = [x["text"] for x in model.output if x.get("text", "").startswith("{")]
            要求(len(消息) == 1, "宿主未返回申请结果")
            receipt = json.loads(消息[0])
            view = 管理(op="view", inviteId=invite["inviteId"])
            要求(receipt.get("status") == "pending" and all(receipt[k] == view[k]
               for k in ("clientId", "comparison", "confirmBy", "status")), "模型与管理端的申请不一致")
            return receipt

        def 参数(tid, invite):
            return dict(threadId=tid, server="waybill", tool="waybill_apply",
                        arguments=dict(inviteId=invite["inviteId"]))

        def 核对(tid):
            r = call("mcpServer/tool/call", 参数(tid, 邀请))
            return json.loads(r["content"][0]["text"])

        def 交错核对():
            顺序 = [b, a, a, b, a, b]
            replies = call.批量核对([参数(tid, 邀请 if tid == a else 乙邀请) for tid in 顺序])
            for tid, reply in zip(顺序, replies, strict=True):
                结果 = json.loads(reply["content"][0]["text"])
                要求(结果 == (首单 if tid == a else 乙单), "同名对话核对异常")

        线程.start()
        try:
            with 服务(codex, work, env) as call:
                account = call("account/read", {"refreshToken": False})
                要求(account.get("account") is None and account.get("userId") is None, "专项必须使用无登录的隔离宿主")
                from codex_account import Codex账号, 账号不可用
                try:
                    Codex账号(call, "test-service")()
                except 账号不可用:
                    print("通过：隔离 App Server 无登录时拒绝恢复，正向联调使用模拟账号")
                else:
                    raise RuntimeError("未登录时误识别账号")
                a, b = [call("thread/start", params)["thread"]["id"] for _ in range(2)]
                print("同目录两条对话的前八位" + ("相同" if a[:8] == b[:8] else "不同") + "，仅用完整编号比对")
                首单 = 模型申请(a, 邀请)
                乙邀请 = 管理(op="issue", target="fixture-b")
                乙单 = 模型申请(b, 乙邀请)
                要求(a != b and 首单["clientId"] != 乙单["clientId"], "A、B 档案冲突")
                要求(核对(b) == dict(status="unavailable"), "对话 B 取得了其他对话的申请")
                要求(核对(a) == 首单, "对话 A 无法核对原申请")
                for tid in (a, b):
                    call("thread/name/set", dict(threadId=tid, name="same title"))
                    info = call("thread/read", dict(threadId=tid, includeTurns=False))["thread"]
                    要求(info["id"] == tid and info["name"] == "same title", "未确认同名对话")
                交错核对()
                model.invite = None
                call("thread/compact/start", dict(threadId=a))
                要求(模型申请(a, 邀请) == 首单, "压缩后的真实工具调用换档")
                交错核对()
                print("通过：同目录同名 A、B 交错核对，实际压缩完成后原回执仍只属于 A")
            原申请 = 管理(op="view", inviteId=邀请["inviteId"])
            重开服务()
            要求(原申请.get("status") == "pending" and 管理(op="view", inviteId=邀请["inviteId"]) == 原申请,
               "服务重启后原档案或申请未恢复")
            print("通过：新 Node 进程认回原服务、两条档案及待审批记录，未重新配对")
            with 服务(codex, work, env) as call:
                重开 = call("thread/resume", dict(params, threadId=a))["thread"]["id"]
                要求(重开 == a and 核对(重开) == 首单, "重启后核对原号失败")
                要求(call("thread/resume", dict(params, threadId=b))["thread"]["id"] == b, "B 重启后换号")
                交错核对()
                分叉 = call("thread/fork", dict(params, threadId=a))["thread"]["id"]
                分叉邀请 = 管理(op="issue", target="fixture-fork")
                分叉单 = 模型申请(分叉, 分叉邀请)
                要求(分叉 not in (a, b) and 核对(分叉) == dict(status="unavailable"), "分叉继承了申请")
            详情 = 管理(op="view", inviteId=邀请["inviteId"])
            db = sqlite3.connect(夹具 / "requests.sqlite")
            try:
                档案 = dict(db.execute("SELECT thread,client FROM profiles"))
                要求(档案 == {a: 首单["clientId"], b: 乙单["clientId"], 分叉: 分叉单["clientId"]}
                   and len(set(档案.values())) == 3,
                   "持有证明、档案或来源数量异常")
                for tid, invite in [(a, 邀请), (b, 乙邀请), (分叉, 分叉邀请)]:
                    req = db.execute("SELECT client, request FROM requests WHERE program=? AND thread=? AND invite=?",
                                     ("codex", tid, invite["inviteId"])).fetchall()
                    view = 管理(op="view", inviteId=invite["inviteId"])
                    要求(req == [(档案[tid], view["requestId"])], "本机请求号与管理端不一致")
            finally:
                db.close()
            要求(all(首单.get(k) == 详情.get(k) for k in ("clientId", "comparison", "confirmBy", "status")),
               "管理侧和原对话记录不一致")
            要求(model.count == 9, "核对额外触发了模型或未执行压缩")
            print("通过：程序配对一次，三条对话各自认回一份申请，18 次交错核对无串档，B 和分叉拿不到 A 的回执")
        finally:
            model.shutdown()
            线程.join(3)
    要求(停机登记数(夹具) == 3, "服务端未保留三条独立档案")
    # 另一个独立数据库。让不同的服务进程并发提交同一邀请。
    竞态 = root / "race"
    竞态.mkdir()
    shutil.copyfile(夹具 / "fixture.mjs", 竞态 / "fixture.mjs")
    invite = 节点(node, 竞态, action="issue")["inviteId"]
    开始 = threading.Barrier(2)

    def 提交(client):
        开始.wait(5)
        return 节点(node, 竞态, action="submit", fixtureClient=client,
                  request=dict(op="apply", inviteId=invite, requestId=str(uuid.uuid4())))

    with ThreadPoolExecutor(2) as pool:
        两端 = list(pool.map(提交, [str(uuid.uuid4()), str(uuid.uuid4())]))
    要求(sorted(x["status"] for x in 两端) == ["pending", "unavailable"], "两个进程取得了同一邀请")
    胜出, = [x for x in 两端 if x["status"] == "pending"]
    记录 = 节点(node, 竞态, action="view", inviteId=invite)
    要求(all(记录.get(k) == v for k, v in 胜出.items()), "并发结果不一致")
    print("通过：两个 Node 进程竞争同一邀请，只有一份申请，管理端核对一致")


if __name__ == "__main__":
    if sys.argv[1:] == ["stdio"]:
        工具()
    else:
        if sys.platform != "win32" or len(sys.argv) != 3:
            sys.exit("请提供已核准的 codex.exe 和 node.exe 绝对路径")
        for value, name in zip(sys.argv[1:], ("codex.exe", "node.exe")):
            path = Path(value)
            if not path.is_absolute() or path.name.lower() != name or not path.is_file():
                sys.exit("入口无效")
        with tempfile.TemporaryDirectory(prefix="waybill-probe-") as tmp:
            验证(sys.argv[1], sys.argv[2], Path(tmp).resolve())

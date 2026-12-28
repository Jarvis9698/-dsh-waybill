"""Windows 隔离专项。真实 Codex、MCP、双端档案和公开邀请。固定模型响应、模拟账号和管理登录。"""
import json
from contextlib import contextmanager
import secrets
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


def 工具():
    root = Path(__file__).resolve().parent
    if Path(__file__).name != "probe.py" or not (root / "fixture.mjs").is_file():
        sys.exit("只允许从本次临时夹具启动")
    sys.path.insert(0, str(root))
    import waybill_mcp
    cfg = json.loads((root / "fixture.json").read_bytes())
    db = sqlite3.connect(root / "requests.sqlite")
    try:
        waybill_mcp.运行已配对(db, cfg["service"], lambda: cfg["scope"], cfg["port"])
    finally:
        db.close()


@contextmanager
def 安装(node, 目录):
    sys.path.insert(0, str(目录))
    from waybill_identity import 准备程序
    child = subprocess.Popen([node, str(目录 / "identity.mjs")], cwd=目录, stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
    timer = threading.Timer(50, child.kill)
    timer.start()
    try:
        def 管理(**msg):
            child.stdin.write(json.dumps(msg).encode("ascii") + b"\n")
            child.stdin.flush()
            return json.loads(child.stdout.readline())
        cfg = json.loads(child.stdout.readline())
        cfg["scope"] = secrets.token_hex(32)
        db = sqlite3.connect(目录 / "requests.sqlite")
        try:
            record = 准备程序(db, cfg["service"], "codex", lambda: cfg["scope"])
            if not 管理(op="pair", record=record):
                raise RuntimeError("隔离配对失败")
        finally:
            db.close()
        (目录 / "fixture.json").write_text(json.dumps(cfg), encoding="ascii")
        yield 管理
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
        if i == 1:
            if not any(x.get("name") == "mcp__waybill" and "waybill_apply" in str(x) for x in body["tools"]):
                return self.send_error(400)
            if s.invite["instruction"] not in str(body["input"]):
                return self.send_error(400)
            item = dict(type="function_call", namespace="mcp__waybill", name="waybill_apply", call_id="fixture1",
                        arguments=json.dumps(dict(inviteId=s.invite["inviteId"])))
        elif i == 2:
            out, = [x for x in body["input"] if x.get("type") == "function_call_output" and x.get("call_id") == "fixture1"]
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
                     ("test/身份服务夹具.mjs", 夹具 / "identity.mjs"),
                     ("client/it_master.py", 夹具 / "it_master.py"),
                     ("client/waybill_identity.py", 夹具 / "waybill_identity.py"),
                     ("test/公开邀请夹具.mjs", 夹具 / "fixture.mjs"),
                     ("test/验证Codex邀请.py", 夹具 / "probe.py"),
                     ("client/waybill_mcp.py", 夹具 / "waybill_mcp.py")]:
        shutil.copyfile(repo / src, dst)
    (root / "package.json").write_text('{"type":"module"}', encoding="ascii")
    with 安装(node, 夹具) as 管理, ThreadingHTTPServer(("127.0.0.1", 0), 固定响应) as model:
        邀请 = 管理(op="issue")
        要求(管理(op="count") == 0, "程序配对不应创建对话登记")
        model.invite, model.output, model.count = 邀请, None, 0
        env = 隔离环境(home, model.server_port)
        args = ["-I", "-B", str(夹具 / "probe.py"), "stdio"]
        with (home / "config.toml").open("a", encoding="utf-8") as f:
            f.write("\n[mcp_servers.waybill]\ncommand=" + json.dumps(sys.executable)
                    + "\nargs=" + json.dumps(args) + "\nrequired=true\nenabled=true\n")
        params = dict(cwd=str(work), modelProvider="local-fixture", sandbox="read-only", approvalPolicy="never")
        线程 = threading.Thread(target=model.serve_forever, daemon=True)
        线程.start()
        try:
            with 服务(codex, work, env) as call:
                account = call("account/read", {"refreshToken": False})
                要求(account.get("account") is None and account.get("userId") is None, "专项必须使用无登录的隔离宿主")
                a, b = [call("thread/start", params)["thread"]["id"] for _ in range(2)]
                call("turn/start", dict(threadId=a, input=[dict(type="text", text=邀请["instruction"])]))
                要求(model.count == 2 and isinstance(model.output, list), "未收到模拟模型的工具回执")
                消息 = [x["text"] for x in model.output if x.get("text", "").startswith("{")]
                要求(len(消息) == 1, "宿主未返回申请结果")
                首单 = json.loads(消息[0])
                要求(首单.get("status") == "pending" and 管理(op="count") == 1, "未取得 A 的待确认回执")
                def 核对(tid):
                    r = call("mcpServer/tool/call", dict(threadId=tid, server="waybill", tool="waybill_apply",
                                                        arguments=dict(inviteId=邀请["inviteId"])))
                    return json.loads(r["content"][0]["text"])
                要求(核对(b) == dict(status="unavailable"), "对话 B 取得了其他对话的申请")
                要求(核对(a) == 首单, "对话 A 无法核对原申请")
            with 服务(codex, work, env) as call:
                重开 = call("thread/resume", dict(params, threadId=a))["thread"]["id"]
                要求(重开 == a and 核对(重开) == 首单, "重启后核对原号失败")
                分叉 = call("thread/fork", dict(params, threadId=a))["thread"]["id"]
                要求(分叉 != a and 核对(分叉) == dict(status="unavailable"), "分叉继承了申请")
            详情 = 管理(op="view", inviteId=邀请["inviteId"])
            db = sqlite3.connect(夹具 / "requests.sqlite")
            try:
                档案 = dict(db.execute("SELECT thread,client FROM profiles"))
                要求(set(档案) == {a, b, 分叉} and 档案[a] == 首单["clientId"] and 管理(op="count") == 3,
                   "持有证明、档案或来源数量异常")
            finally:
                db.close()
            要求(all(首单.get(k) == 详情.get(k) for k in ("clientId", "comparison", "confirmBy", "status")),
               "管理侧和原对话记录不一致")
            要求(model.count == 2, "核对额外触发了模型")
            print("通过：程序配对一次，三条对话自动分档，A 重启重查与管理侧一致，B 和分叉均无法取得")
        finally:
            model.shutdown()
            线程.join(3)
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

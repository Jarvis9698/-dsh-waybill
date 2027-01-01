"""Windows 隔离专项。真实 Codex、MCP、双端档案和公开邀请。固定模型响应、模拟管理登录。"""
import hashlib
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


def 停机登记数(目录):
    uri = (目录 / "identity-v1" / "service.sqlite").as_uri() + "?mode=ro"
    db = sqlite3.connect(uri, uri=True)
    try:
        return db.execute("SELECT count(*) FROM verified_profiles WHERE active=1").fetchone()[0]
    finally:
        db.close()


@contextmanager
def 启动(node, 目录, mode):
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
    from waybill_install import 首次准备, 组包
    src = Path(__file__).resolve().parents[1] / "client"
    root = 目录 / "Waybill 客户端"
    记录 = dict(storeId=str(uuid.uuid4()))
    宿主文件 = 目录 / "fixture-host.json"
    宿主文件.write_text(json.dumps(记录), encoding="ascii")
    with ExitStack() as 栈:
        操作, cfg = 栈.enter_context(启动(node, 目录, "create"))
        data = 组包(src)
        首次准备(root, cfg, lambda record: 操作(op="pair", record=record), data, hashlib.sha256(data).hexdigest())

        def 管理(**msg):
            return 操作(**msg)

        def 重开(登记数=2):
            nonlocal 操作
            old = (root / "endpoint.json").read_bytes()
            runtime = Path(cfg["runtime"])
            port = json.loads(runtime.read_bytes())["port"]
            栈.close()
            if 停机登记数(目录) != 登记数:
                raise RuntimeError("服务停机后档案数量变化")
            操作, new = 栈.enter_context(启动(node, 目录, "open"))
            if new != {"ready": True} or (root / "endpoint.json").read_bytes() != old:
                raise RuntimeError("服务身份或客户端安装记录变化")
            if json.loads(runtime.read_bytes())["port"] == port:
                raise RuntimeError("未覆盖端口变化")

        yield 管理, 重开, root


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
            if hasattr(s, "握手可见性"):
                s.握手可见性.append(any(x.get("name") == "mcp__waybill" and "waybill_check" in str(x)
                                        for x in body["tools"]))
            item = dict(type="message", role="assistant", id="summary",
                        content=[dict(type="output_text", text="Fixture summary")])
        elif s.call_id is None:
            tool = "waybill_check" if s.invite.get("probe") else "waybill_apply"
            if not any(x.get("name") == "mcp__waybill" and tool in str(x) for x in body["tools"]):
                return self.send_error(400)
            if s.invite["instruction"] not in str(body["input"]):
                return self.send_error(400)
            s.call_id = "fixture" + str(i)
            item = dict(type="function_call", namespace="mcp__waybill", name=tool, call_id=s.call_id,
                        arguments=json.dumps({} if s.invite.get("probe") else dict(inviteId=s.invite["inviteId"])))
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
    sys.path.insert(0, str(repo / "client"))
    from waybill_install import Codex配置, 切换版本, 组包
    home, work = root / "home", root / "empty"
    home.mkdir()
    work.mkdir()
    (root / "lib").mkdir()
    (root / "test").mkdir()
    夹具 = root / "test"
    for src, dst in [("lib/public-invitations.js", root / "lib/public-invitations.js"),
                     ("lib/client-identity.js", root / "lib/client-identity.js"),
                     ("lib/panel-dialog.js", root / "lib/panel-dialog.js"),
                     ("lib/service-identity.js", root / "lib/service-identity.js"),
                     ("lib/identity-host.js", root / "lib/identity-host.js"),
                     ("lib/panel-host.js", root / "lib/panel-host.js"),
                     ("lib/atomic.js", root / "lib/atomic.js"),
                     ("test/身份服务夹具.mjs", 夹具 / "identity.mjs"),
                     ("test/公开邀请夹具.mjs", 夹具 / "fixture.mjs")]:
        shutil.copyfile(repo / src, dst)
    (root / "package.json").write_text('{"type":"module"}', encoding="ascii")
    with 安装(node, 夹具) as (管理, 重开服务, install), ThreadingHTTPServer(("127.0.0.1", 0), 固定响应) as model:
        邀请 = 管理(op="issue")
        model.count = 0
        env = 隔离环境(home, model.server_port)
        config = home / "config.toml"
        registered = Codex配置(install, config.read_text(encoding="utf-8"))
        config.write_text(registered, encoding="utf-8")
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

        def 绑定(tid):
            r = call("mcpServer/tool/call", dict(threadId=tid, server="waybill", tool="waybill_list", arguments={}))
            result = json.loads(r["content"][0]["text"])
            要求(result["status"] == "ok" and result["next"] is None, "未能核对本对话的绑定")
            return [row["bindingId"] for row in result["items"]]

        def 交错核对():
            顺序 = [b, a, a, b, a, b]
            replies = call.批量核对([参数(tid, 邀请 if tid == a else 乙邀请) for tid in 顺序])
            for tid, reply in zip(顺序, replies, strict=True):
                结果 = json.loads(reply["content"][0]["text"])
                要求(结果 == (首单 if tid == a else 乙单), "同名对话核对异常")

        线程.start()
        try:
            with 服务(codex, work, env) as call:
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
                # 仍在同一 Codex 进程中。临时制造清单不可用，不能命中缓存或旧入口。
                active = install / "active.json"
                old = active.read_bytes()
                active.write_bytes(b"{}")
                要求(核对(a) == dict(status="not_submitted", reason="entry_unavailable"), "未复查清单")
                active.write_bytes(old)
                src = root / "upgrade"
                src.mkdir()
                for name in ("waybill_worker.py", "waybill_entry.py", "waybill_identity.py", "waybill_mcp.py"):
                    shutil.copyfile(repo / "client" / name, src / name)
                with (src / "waybill_worker.py").open("ab") as f:
                    f.write(b"\n# second isolated build\n")
                new = 组包(src)
                digest = hashlib.sha256(new).hexdigest()
                切换版本(install, new, digest)
                current = json.loads(active.read_bytes())
                要求(current["current"] == digest != current["previous"] == json.loads(old)["current"], "未切换版本")
                要求(Codex配置(install, registered) == registered, "版本切换改动了宿主配置")
                要求(核对(a) == 首单, "切换版本后未恢复原申请")
                # 破坏选中的版本，确认不能悄悄回退到仍存在的上一版。
                selected = install / ("waybill-" + digest + ".pyz")
                selected.write_bytes(new[:-1])
                要求(核对(a) == dict(status="not_submitted", reason="entry_unavailable"), "损坏后继续执行")
                first = 组包(repo / "client")
                切换版本(install, first, current["previous"])
                要求(核对(a) == 首单, "显式回退后未恢复原申请")
                selected.write_bytes(new)
                切换版本(install, new, digest)
                print("通过：同一 Codex 进程复查清单，损坏停止，显式回退和再升级均认回原申请")
                model.invite = None
                call("thread/compact/start", dict(threadId=a))
                要求(模型申请(a, 邀请) == 首单, "压缩后的真实工具调用换档")
                交错核对()
                print("通过：同目录同名 A、B 交错核对，实际压缩完成后原回执仍只属于 A")
                原申请 = 管理(op="view", inviteId=邀请["inviteId"])
                重开服务()
                要求(原申请.get("status") == "pending" and 管理(op="view", inviteId=邀请["inviteId"]) == 原申请,
                   "服务重启后原档案或申请未恢复")
                要求(核对(a) == 首单, "已运行的 Codex 没有认回新进程")
                print("通过：DSH WebServer 重开后原 Codex 进程自动认回服务与待审批申请")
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
            db = sqlite3.connect(install / "requests.sqlite")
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
            要求(管理(op="approve", inviteId=邀请["inviteId"]) == {"status": "approved"}, "原申请未批准")
            with 服务(codex, work, env) as call:
                call("thread/resume", dict(params, threadId=a))
                call("thread/resume", dict(params, threadId=b))
                重开列表 = 绑定(a)
                关系 = 核对(a)
                要求(重开列表 == [关系["bindingId"]] and not 绑定(b), "重开后未能独立找回绑定")
                要求(关系["status"] == "approved" and 关系["clientId"] == 首单["clientId"] and
                   关系.get("bindingId") and 管理(op="protected"), "已批准关系未恢复")
                重开服务(3)
                要求(绑定(a) == 重开列表 and not 绑定(b), "新服务没有按原对话恢复绑定")
                要求(管理(op="protected") and 核对(a) == 关系 and 核对(b) != 关系, "服务换进程后未认回原绑定")
                要求(管理(op="revoke", inviteId=邀请["inviteId"]) == {"status": "revoked"}, "无法撤销")
                重开服务(3)
                要求(not 绑定(a), "撤权后仍然列出绑定")
                要求(not 管理(op="protected") and 核对(a) == {"status": "revoked"}, "撤权后重启恢复了旧授权")
                要求(model.count == 9, "绑定状态复查不应触发模型")
            print("通过：重开 Codex 和 WebServer 后认回原绑定，撤权后再次重开未恢复授权")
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
    if sys.platform != "win32" or len(sys.argv) != 3:
        sys.exit("请提供已核准的 codex.exe 和 node.exe 绝对路径")
    for value, name in zip(sys.argv[1:], ("codex.exe", "node.exe")):
        path = Path(value)
        if not path.is_absolute() or path.name.lower() != name or not path.is_file():
            sys.exit("入口无效")
    with tempfile.TemporaryDirectory(prefix="waybill-probe-") as tmp:
        验证(sys.argv[1], sys.argv[2], Path(tmp).resolve())

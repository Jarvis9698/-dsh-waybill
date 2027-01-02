"""独立临时 profile 从默认入口切换普通模式，安装一次，用隔离 Codex 提交至 DSH 管理接口核对。"""
from contextlib import contextmanager
import hashlib
import json
import re
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from http.server import ThreadingHTTPServer

repo = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(repo / "test"), str(repo / "client")]
from 验证Codex输入 import 隔离环境, 服务, 要求
from 验证Codex邀请 import 固定响应
from waybill_build import 构建


@contextmanager
def 宿主(node, cwd):
    proc = subprocess.Popen([node, str(repo / "test/首次准备宿主.mjs"), "B-程序安装"], cwd=cwd,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
    # 含独立打包安装、取消、原版重试、两个 App Server 及 >90 秒真实等待。
    def 到期():
        print("隔离宿主整组测试超过 240 秒", file=sys.stderr, flush=True)
        proc.kill()
    timer = threading.Timer(240, 到期)
    timer.start()
    try:
        def 读取():
            for raw in proc.stdout:
                if raw.startswith(b"WB:"):
                    return json.loads(raw[3:])
            raise RuntimeError("普通模式未返回本轮结果")

        def 提交(msg):
            proc.stdin.write(json.dumps(msg).encode("ascii") + b"\n")
            proc.stdin.flush()
            return 读取()

        yield 读取, 提交
        proc.stdin.close()
        要求(proc.wait(8) == 0, "宿主未正常退出")
    finally:
        timer.cancel()
        timer.join()
        if proc.poll() is None:
            proc.kill()
            proc.wait(5)
        proc.stdout.close()
        proc.stdin.close()


@contextmanager
def 页面通道():
    def 读取():
        return json.loads(input())

    def 提交(msg):
        print(json.dumps(msg), flush=True)
        return 读取()

    yield 读取, 提交


def 核对等待退出(root, tid, other, binding, 提交):
    # 另起同一临时安装的 stdio，精确控制 MCP 取消和关闭，随后由原 Codex 续等。
    proc = subprocess.Popen([sys.executable, "-I", "-B", "-S", str(root / "waybill.py"), "stdio"], cwd=root,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    timer = threading.Timer(15, proc.kill)
    timer.start()
    try:
        def 写(method, params, i=None):
            msg = dict(jsonrpc="2.0", method=method, params=params)
            if i is not None:
                msg["id"] = i
            proc.stdin.write(json.dumps(msg).encode("ascii") + b"\n")
            proc.stdin.flush()

        写("initialize", dict(protocolVersion="2025-06-18"), 1)
        要求(json.loads(proc.stdout.readline())["id"] == 1, "临时入口未初始化")
        写("notifications/initialized", {})
        for i, mode in [(2, "cancel"), (4, "eof")]:
            写("tools/call", dict(name="waybill_wait", _meta=dict(threadId=tid),
                                arguments=dict(bindingId=binding, taskKey="demo-2")), i)
            要求(提交(dict(checking=mode)) == {"waiting": True}, "未进入等待")
            if mode == "cancel":
                写("tools/call", dict(name="waybill_list", _meta=dict(threadId=other), arguments={}), 3)
                reply = json.loads(proc.stdout.readline())
                要求(reply["id"] == 3 and json.loads(reply["result"]["content"][0]["text"]) ==
                   dict(status="ok", items=[], next=None), "等待阻塞其他对话或串档")
                写("notifications/cancelled", dict(requestId=i))
            else:
                proc.stdin.close()
                要求(proc.wait(5) == 0 and not proc.stdout.read(), "退出后残留回复")
            要求(提交(dict(closed=True)) == {"disconnected": True}, "等待未断开")
    finally:
        timer.cancel()
        timer.join()
        if proc.poll() is None:
            proc.kill()
            proc.wait(5)
        proc.stdout.close()
        proc.stdin.close()


def 验证(codex, node, tmp, 前版=None, 同代=None):
    root, home, work = tmp / "Waybill-Codex", tmp / "home", tmp / "empty"
    home.mkdir()
    work.mkdir()
    页面 = node == "--browser"
    package = tmp / "waybill-codex.pyz"
    if 同代:
        # 两次安装均从临时 profile 的实际 tgz 加载，不预置客户端或从源码构建。
        要求(页面 and not 前版, "同代仅由受保护页面驱动")
        request = dict(python=str(Path(sys.executable).resolve()), package=str(package))
    else:
        data, manifest = 构建()
        新版 = manifest["worker"]
        if 前版:
            要求(not 页面 and 前版.is_absolute() and 前版.is_file(), "只在独立升级专项使用基线包")
            (tmp / "update.pyz").write_bytes(data)
            data = 前版.read_bytes()
            要求(hashlib.sha256(data).hexdigest() == "051fe9adaa7e31d961de4bc3f3fd2d2db5146154dedb05c223be01e3edb44d89",
               "须使用 de714c0 核准的隔离组件")
        package.write_bytes(data)
        正常握手 = dict(status="ok", protocol=2, sourceAvailable=True)
        新版握手 = dict(正常握手, build=新版[:12])
        首次握手 = 正常握手 if 前版 else 新版握手
        request = dict(python=str(Path(sys.executable).resolve()), package=str(package), digest=hashlib.sha256(data).hexdigest())
    with (页面通道() if 页面 else 宿主(node, tmp)) as (读取, 提交), ThreadingHTTPServer(("127.0.0.1", 0), 固定响应) as model:
        env = 隔离环境(home, model.server_port)
        path = home / "config.toml"
        before = path.read_bytes()
        if 前版:
            request["upgrade"] = True
        def install():
            预期 = {"configured": True} if 页面 else {"installed": True, "changed": True}
            要求(提交(dict(installer=request)) == 预期, "自动安装失败")
        thread = threading.Thread(target=model.serve_forever, daemon=True)
        thread.start()
        try:
            if 页面:
                install()
            else:
                with 服务(codex, work, env) as live:
                    def 新对话():
                        return live("thread/start", dict(cwd=str(work), modelProvider="local-fixture", sandbox="read-only",
                                                        approvalPolicy="never"))["thread"]["id"]
                    old = 新对话()
                    model.count = 0
                    def 模型可见(tid):
                        # 在固定响应端观察本轮实际收到的工具。只观察，不发出工具调用。
                        model.握手可见性 = []
                        model.invite = None
                        live("turn/start", dict(threadId=tid, input=[dict(type="text", text="Inspect tool visibility only")]))
                        要求(len(model.握手可见性) == 1, "未能核对模型本轮的工具列表")
                        return model.握手可见性[0]
                    def 已发现():
                        items = live("mcpServerStatus/list", dict(threadId=old))["data"]
                        return any(s["name"] == "waybill" and "waybill_check" in s["tools"] for s in items)
                    要求(not 已发现() and not 模型可见(old), "空环境已有客户端")
                    install()
                    listed = 已发现()
                    visible = 模型可见(old)
                    def 试用(tid):
                        return live("mcpServer/tool/call", dict(threadId=tid, server="waybill", tool="waybill_check", arguments={}))
                    try:
                        reply = 试用(old)
                    except RuntimeError as exc:
                        if str(exc) != "宿主拒绝 mcpServer/tool/call":
                            raise
                        reply = None
                    if reply is not None:
                        要求(json.loads(reply["content"][0]["text"]) == 首次握手, "旧对话调用已返回，但握手失败")
                    new = 新对话()
                    要求(new != old and 模型可见(new) and json.loads(试用(new)["content"][0]["text"]) == 首次握手,
                       "安装后新建对话未能在同一进程直接使用工具")
                    after_new = 模型可见(old)
                    refreshed = reply is None or not after_new
                    if refreshed:
                        # 仅限未绑定的只读清单。业务调用不能用刷新后重试替代原号核对。
                        live("config/mcpServer/reload", {})
                        要求(已发现() and 模型可见(old), "刷新后原对话仍未向模型提供工具")
                        reply = 试用(old)
                    要求(json.loads(reply["content"][0]["text"]) == 首次握手,
                       "安装前已打开的对话无法调用新入口")
                    # 不使用邀请、不枚举绑定。要用已打开的原对话真实走一轮工具调用，不能只查工具列表。
                    model.count, model.call_id, model.output = 0, None, None
                    model.invite = dict(instruction="Waybill check only", probe=True)
                    live("turn/start", dict(threadId=old, input=[dict(type="text", text=model.invite["instruction"])]))
                    replies = [json.loads(x["text"]) for x in model.output or [] if x.get("text", "").startswith("{")]
                    要求(model.count == 2 and replies == [首次握手],
                       "刷新后的原对话未收到握手")
                    import sqlite3
                    from contextlib import closing
                    with closing(sqlite3.connect((root / "requests.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
                        for table in ("profiles", "requests", "tasks"):
                            要求(db.execute("SELECT count(*) FROM " + table).fetchone() == (0,), "握手不应创建档案或申请")
                    print("通过：旧对话状态列表", listed, "模型可见", visible, "同进程新对话可用，返回旧对话可见",
                          after_new, "刷新过隔离进程", refreshed, flush=True)
            要求((root / "config.before").read_bytes() == before and path.read_bytes().startswith(before), "未保留配置")
            if 页面:
                # 仅接收页面内存剪贴板的全文，宿主不得另外提供邀请号或替换指令。
                text = 提交({"ready": True})
                ids = re.findall(r"WB-[0-9a-f]{32}", text)
                要求(len(ids) == 1, "页面指令应仅包含一张邀请")
                model.invite = dict(instruction=text, inviteId=ids[0])
            else:
                model.invite = 读取()
            model.count, model.call_id, model.output = 0, None, None
            with 服务(codex, work, env) as call:
                tid = call("thread/start", dict(cwd=str(work), modelProvider="local-fixture", sandbox="read-only",
                                               approvalPolicy="never"))["thread"]["id"]
                def 转发一次(invite):
                    before = model.count
                    model.invite, model.call_id, model.output = invite, None, None
                    call("turn/start", dict(threadId=tid, input=[dict(type="text", text=invite["instruction"])]))
                    要求(model.count == before + 2 and isinstance(model.output, list), "需要一次工具申请和一次回复")
                    replies = [json.loads(x["text"]) for x in model.output if x.get("text", "").startswith("{")]
                    要求(len(replies) == 1 and replies[0].get("status") == "pending", "未收到待审批结果")
                    要求("threadId" not in replies[0], "模型回执不应含原生对话号")
                    return replies[0]

                def 核对(thread_id=tid):
                    data = call("mcpServer/tool/call", dict(threadId=thread_id, server="waybill", tool="waybill_apply",
                                arguments=dict(inviteId=model.invite["inviteId"])))
                    return json.loads(data["content"][0]["text"])

                def 列表(thread_id=tid):
                    data = call("mcpServer/tool/call", dict(threadId=thread_id, server="waybill",
                                tool="waybill_list", arguments={}))
                    result = json.loads(data["content"][0]["text"])
                    要求(result["status"] == "ok" and result["next"] is None, "当前对话列表不可核实 " + result["status"])
                    return result["items"]

                def 单次(tool="waybill_send", who=tid, text="只接收一次。\n第二行", key="demo-1", seconds=None, **options):
                    args = dict(bindingId=row["bindingId"], taskKey=key, **options)
                    if tool == "waybill_send":
                        args["instruction"] = text
                    if seconds is not None:
                        args["waitSeconds"] = seconds
                    result = call("mcpServer/tool/call", dict(threadId=who, server="waybill", tool=tool,
                                  arguments=args), 限秒=75)
                    return json.loads(result["content"][0]["text"])

                要求(not 列表(), "新对话已有绑定")
                first = 转发一次(model.invite)
                要求(not 列表(), "待确认申请提前生效")
                if 页面:
                    要求(提交(first) == "approved", "界面尚未批准")
                    [row] = 列表()
                    approved = 核对()
                    要求(row == dict(bindingId=approved["bindingId"], title="临时示例对话", bindingUntil=None,
                                  timeoutMinutes=None, actions=["dispatch", "status", "reply"]), "列表和面板不符")
                    要求(approved["status"] == "approved" and approved["clientId"] == first["clientId"]
                       and approved["bindingId"] and model.count == 2, "原对话未能核对批准结果")
                    # 另收测试驱动的任务授权。目标只能来自本对话列表，无额外邀请或绑定参数。
                    要求(提交({"verified": True}) == "dispatch-two", "未获演练授权")
                    for key in ("demo-1", "next"):
                        要求(单次(key=key, text=key) == dict(status="completed", taskKey=key), "未收到精简终态")
                    要求(单次("waybill_reply", key="next")["text"] == "下一轮公开答复", "次单答复错误")
                    要求(单次("waybill_reply", limit=7)["text"] == "汉🧵" and model.count == 2, "首单答复错误")
                    if 同代:
                        def check():
                            r = call("mcpServer/tool/call", dict(threadId=tid, server="waybill", tool="waybill_check", arguments={}))
                            return json.loads(r["content"][0]["text"])
                        要求(check() == dict(status="ok", protocol=2, sourceAvailable=True), "必须从原包实际调用")
                        if 同代 in ("busy", "review"):
                            要求(单次(key="ongoing", seconds=0)["status"] == "accepted", "未受理在途单")
                            要求(单次("waybill_status", key="ongoing")["status"] == "running", "未领取在途单")
                        files = [path] + [root / n for n in ("install.json", "config.before", "waybill.py",
                                                           "endpoint.json", "requests.sqlite")]
                        old = [f.read_bytes() for f in files]
                        要求(提交({"tasks": 2}) == "updated", "宿主和客户端未完成更新")
                        要求([f.read_bytes() for f in files] == old, "配置或身份原件被改写")
                        要求(check() == dict(status="ok", protocol=2, sourceAvailable=True, build="95095d61005c"),
                           "未从同一进程选中新包")
                        if 同代 == "revoked":
                            要求(not 列表() and 核对() == {"status": "revoked"}, "已解绑的对话恢复了权限")
                            要求(单次(key="after")["status"] == "unavailable", "已撤权仍可发送")
                        elif 同代 in ("busy", "review"):
                            # 公开端不越过遗留占位，状态和历史也须由管理侧核查。
                            要求(列表() == [], "占位期间目标仍列为可用")
                            # 复查原申请时不可用不能推出申请无效，客户端保留原请求号。
                            要求(核对() == {"status": "unknown", "next": "check_original"}, "原申请复核不应重新授权或重发")
                            for tool in ("waybill_wait", "waybill_send", "waybill_status", "waybill_reply"):
                                r = 单次(tool, key="ongoing", seconds=1 if tool in ("waybill_wait", "waybill_send") else None)
                                要求(r == dict(status="unavailable", taskKey="ongoing"), "未保护待核查目标 " + tool)
                            要求(单次("waybill_status")["status"] == "unavailable", "待核查期间可读历史")
                            if 同代 == "review":
                                要求(提交({"checked": True}) == "released", "未完成人工核查")
                                要求(列表() == [row] and 核对() == approved, "仅释放占位不应撤销原绑定")
                                要求(单次("waybill_status", key="ongoing")["status"] == "needs_review", "释放占位不得改写原单结果")
                        else:
                            要求(列表() == [row] and 核对() == approved, "绑定或来源未恢复")
                            要求(单次("waybill_status") == dict(status="completed", taskKey="demo-1"), "原终态丢失")
                            要求(单次("waybill_reply") == dict(status="reply_missing", taskKey="demo-1"), "错误恢复旧正文")
                            要求(单次(key="after") == dict(status="completed", taskKey="after"), "更新后不能发送")
                            要求(单次("waybill_reply", key="after")["text"] == "下一轮公开答复", "更新后答复错单")
                        要求(提交({"checked": True}) == "revoked", "未确认解绑")
                    else:
                        要求(提交({"tasks": 2}) == "revoked", "界面尚未解绑")
                    要求(单次("waybill_reply") == dict(status="unavailable", taskKey="demo-1"), "解绑后仍能读取")
                    要求(not 列表() and 核对() == {"status": "revoked"} and model.count == 2, "解除后仍有授权或多调用了模型")
                    return
                要求(提交(dict(first, threadId=tid)) == {"verified": True}, "管理端与 Codex 核对不一致")
                original = 核对()
                要求(original == {"status": "rejected"} and model.count == 2, "原对话未能直接核对拒绝结果")
                已拒邀请 = model.invite["inviteId"]
                pending = 转发一次(提交(original))
                要求(提交(pending) == {"approved": True}, "批准失败")
                [row] = 列表()
                approved = 核对()
                要求(row["bindingId"] == approved["bindingId"] and row["timeoutMinutes"] == 12
                   and row["bindingUntil"] and row["title"] == "临时示例对话", "改期与面板不符")
                要求(approved["status"] == "approved" and set(approved) == {"status", "clientId", "bindingId"},
                   "批准回执不符")
                完成 = dict(status="completed", taskKey="demo-1")
                start = time.monotonic()
                要求(单次() == 完成 and time.monotonic() - start >= 30, "默认等待未跨过 30 秒许可窗口")
                要求(model.count == 4, "等待中新增模型请求")
                print("通过：一次 Codex 工具调用跨 30 秒，自动核对后只回终态，等待未调用模型", flush=True)
                要求(单次("waybill_status") == 完成, "领取或收尾未能核实")
                # 首单不取正文，直接推进下一单，仍能按原单读回。
                要求(单次(key="next", text="第二轮") == dict(status="completed", taskKey="next"), "跳过读取影响下一单")
                要求(单次("waybill_reply", key="next")["text"] == "下一轮公开答复", "读到其他轮次或思考")
                首段 = 单次("waybill_reply", limit=5)
                要求(首段 == dict(status="completed", taskKey="demo-1", offset=0, nextOffset=3,
                               more=True, truncated=True, text="汉"), "长任务答复首段或字节边界有误")
                后段 = 单次("waybill_reply", offset=首段["nextOffset"], limit=65536)
                要求(后段 == dict(status="completed", taskKey="demo-1", offset=3, nextOffset=65534, more=False,
                               truncated=True, text="🧵" + "汉🧵" * 9361), "多页续读错单、丢字或截断未标明")
                要求(单次("waybill_reply", limit=5) == 首段 and 单次("waybill_status") == 完成
                   and model.count == 4, "复读或核对状态改变了原单")
                print("通过：跳过正文进入下一单，按原号读取长任务与次单答复，复读不调用模型", flush=True)
                要求(单次(text="另一条")["status"] == "conflict", "不得更改已提交的指令")
                要求(提交(approved) == {"restored": True} and 核对() == approved, "重载后未认回原关系")
                要求(单次() == 完成, "重载后未能找回原单")
                要求(单次("waybill_reply") == dict(status="reply_missing", taskKey="demo-1"), "重载后误取正文")
                other = call("thread/start", dict(cwd=str(work), modelProvider="local-fixture", sandbox="read-only",
                                                 approvalPolicy="never"))["thread"]["id"]
                要求(other != tid and not 列表(other) and 列表() == [row]
                   and 核对(other) == {"status": "unavailable"} and 核对() == approved,
                   "同进程的另一条对话不能认回原授权")
                要求(单次(who=other)["status"] == "unavailable", "其他对话不能借用原身份")
                要求(单次("waybill_reply", who=other)["status"] == "unavailable", "其他对话不能借用原单")
                要求(提交(approved) == {"verified": True}, "意外重复执行")
                要求(单次(key="demo-2", seconds=0)["status"] == "accepted", "第二单未受理")
                要求(单次(key="demo-2", seconds=0)["status"] == "running", "重复原单未返回领取状态")
                if 前版:
                    def 实际版本():
                        r = call("mcpServer/tool/call", dict(threadId=tid, server="waybill", tool="waybill_check", arguments={}))
                        return json.loads(r["content"][0]["text"])
                    def 现场():
                        return [(root / name).read_bytes() for name in
                                ("config.before", "waybill.py", "endpoint.json", "install.json", "requests.sqlite")] + [path.read_bytes()]
                    要求(实际版本() == 正常握手, "原进程启动版本不符")
                    保留 = 现场()
                    要求(提交({"update": True}) == {"updated": True}, "管理页面更新失败")
                    要求(现场() == 保留, "升级改写原档案、入口或配置")
                    要求(实际版本() == 新版握手, "原对话未切到新版握手")
                    要求(列表() == [dict(row, activeTask=dict(taskKey="demo-2", state="running"))],
                         "升级后列表未保留 demo-2 在途短号")
                    要求(核对() == approved, "升级后原授权核对结果不符")
                    rejected = call("mcpServer/tool/call", dict(threadId=tid, server="waybill", tool="waybill_apply",
                                    arguments=dict(inviteId=已拒邀请)))
                    要求(json.loads(rejected["content"][0]["text"]) == original, "已拒绝的申请在升级后复活")
                    要求(单次("waybill_status") == 完成, "原已完成任务丢失")
                    要求(单次(key="demo-2", seconds=0)["status"] == "running", "原编号不能继续核对")
                    要求(单次("waybill_wait", key="demo-2", seconds=1)["status"] == "wait_elapsed", "原单不能续等")
                    print("通过：原进程切换版本，授权与原件不变，原号续等未重投", flush=True)
                核对等待退出(root, tid, other, row["bindingId"], 提交)
                续等 = dict(status="wait_elapsed", taskKey="demo-2", progress="running", canResume=True)
                要求(单次("waybill_wait", key="demo-2", seconds=1) == 续等, "等待截止未保留原任务")
                要求(单次("waybill_reply", key="demo-2") == dict(status="running", taskKey="demo-2"), "在途泄露答复")
                要求(单次(key="busy")["status"] == "not_sent", "未收到忙时回执")
                要求(单次("waybill_status", key="busy")["status"] == "not_sent", "同一目标不得并发执行")
                要求(提交({"running": True}) == {"revoking": True}, "未进入解绑测试")
                start = time.monotonic()
                要求(单次("waybill_wait", key="demo-2") == dict(status="unavailable", taskKey="demo-2")
                   and 0.1 < time.monotonic() - start < 8, "在途解绑未及时结束原等待")
                要求(读取() == {"revoked": True}, "解绑失败")
                要求(单次("waybill_status", key="demo-2")["status"] == "unavailable", "失权后仍可查在途任务")
                要求(单次("waybill_status")["status"] == "unavailable", "解绑后仍可读任务")
                要求(单次("waybill_reply") == dict(status="unavailable", taskKey="demo-1"), "解绑后仍能读取")
                revoked = 核对()
                要求(not 列表() and revoked == {"status": "revoked"}, "解绑后仍有授权")
                pending = 转发一次(提交(revoked))
                要求(提交(pending) == {"timed": True}, "限时任务未就绪")
                [row] = 列表()
                要求(row["timeoutMinutes"] == 1 and row["bindingUntil"] is None, "限时设置不符")
                start = time.monotonic()
                result = 单次(key="timed", text="限时任务")
                要求(result == dict(status="timeout", taskKey="timed") and time.monotonic() - start >= 60,
                   "一分钟任务到期状态异常 " + str(result.get("status")))
                要求(单次("waybill_reply", key="timed") == result, "超时任务不应读取正文")
                print("通过：跨 30 秒许可窗口后按一分钟时限收尾，不返回正文", flush=True)
                要求(提交({"timedOut": True}) == {"expired": True}, "限时绑定未到期")
                expired = 核对()
                要求(not 列表() and expired == {"status": "expired"} and 提交(expired) == {"empty": True}, "过期授权仍可认回")
                要求(model.count == 6, "三张邀请各申请和回复一次，核对状态不应再调用模型")
        finally:
            model.shutdown()
            thread.join(3)
    print("通过：三张邀请各转发一次，拒绝、批准、改期、单次领取与计数、重载核对、跨对话隔离、提问保护、解绑和到期，复查未新增模型调用")


if __name__ == "__main__":
    要求(sys.platform == "win32" and len(sys.argv) in (3, 4), "请指定 Codex、Node 及可选的 de714c0 基线组件")
    for value, name in zip(sys.argv[1:], ("codex.exe", "node.exe")):
        if name == "node.exe" and value == "--browser":
            continue
        p = Path(value)
        要求(p.is_absolute() and p.is_file() and p.name.lower() == name, "入口无效")
    with tempfile.TemporaryDirectory(prefix="waybill-ordinary-") as tmp:
        mode = sys.argv[3] if len(sys.argv) == 4 else None
        if mode in ("idle", "busy", "review", "revoked"):
            验证(sys.argv[1], sys.argv[2], Path(tmp).resolve(), 同代=mode)
        else:
            验证(sys.argv[1], sys.argv[2], Path(tmp).resolve(), Path(mode) if mode else None)

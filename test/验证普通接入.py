"""独立临时 profile 从默认入口切换普通模式，安装一次，用隔离 Codex 提交至 DSH 管理接口核对。"""
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
from http.server import ThreadingHTTPServer

repo = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(repo / "test"), str(repo / "client")]
from 验证Codex输入 import 隔离环境, 服务, 要求
from 验证Codex邀请 import 固定响应
from waybill_install import 首次准备, 组包, Codex配置


@contextmanager
def 宿主(node, cwd):
    proc = subprocess.Popen([node, str(repo / "test/首次准备宿主.mjs"), "B-程序安装"], cwd=cwd,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
    timer = threading.Timer(65, proc.kill)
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


def 验证(codex, node, tmp):
    root, home, work = tmp / "installer", tmp / "home", tmp / "empty"
    home.mkdir()
    work.mkdir()
    data = 组包(repo / "client")
    with 宿主(node, tmp) as (读取, 提交), ThreadingHTTPServer(("127.0.0.1", 0), 固定响应) as model:
        首次准备(root, 读取(), 提交, data, hashlib.sha256(data).hexdigest())
        model.invite = 读取()
        model.count, model.call_id, model.output = 0, None, None
        env = 隔离环境(home, model.server_port)
        path = home / "config.toml"
        path.write_text(Codex配置(root, path.read_text(encoding="utf-8")), encoding="utf-8")
        thread = threading.Thread(target=model.serve_forever, daemon=True)
        thread.start()
        try:
            with 服务(codex, work, env) as call:
                tid = call("thread/start", dict(cwd=str(work), modelProvider="local-fixture", sandbox="read-only",
                                               approvalPolicy="never"))["thread"]["id"]
                call("turn/start", dict(threadId=tid, input=[dict(type="text", text=model.invite["instruction"])]))
                要求(model.count == 2 and isinstance(model.output, list), "需要一次工具申请和一次回复")
                replies = [json.loads(x["text"]) for x in model.output if x.get("text", "").startswith("{")]
                要求(len(replies) == 1 and replies[0].get("status") == "pending", "未收到待审批结果")
                要求("threadId" not in replies[0], "模型回执不应含原生对话号")
                要求(提交(dict(replies[0], threadId=tid)) == {"verified": True}, "管理端与 Codex 核对不一致")
                result = call("mcpServer/tool/call", dict(threadId=tid, server="waybill", tool="waybill_apply",
                              arguments=dict(inviteId=model.invite["inviteId"])))
                original = json.loads(result["content"][0]["text"])
                要求(original.get("status") == "rejected" and model.count == 2, "原对话未能直接核对拒绝结果")
                要求(提交({"status": original["status"]}) == {"empty": True}, "拒绝后再次产生申请或授权")
        finally:
            model.shutdown()
            thread.join(3)
    print("通过：一次转发，首屏恢复原申请，取消与拒绝只生效一次，原对话复查拒绝结果，无新增模型调用")


if __name__ == "__main__":
    要求(sys.platform == "win32" and len(sys.argv) == 3, "请指定 Codex 和 Node")
    for value, name in zip(sys.argv[1:], ("codex.exe", "node.exe")):
        p = Path(value)
        要求(p.is_absolute() and p.is_file() and p.name.lower() == name, "入口无效")
    with tempfile.TemporaryDirectory(prefix="waybill-ordinary-") as tmp:
        验证(sys.argv[1], sys.argv[2], Path(tmp).resolve())

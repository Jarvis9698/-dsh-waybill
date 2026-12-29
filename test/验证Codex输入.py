"""手动专项。用独立 CODEX_HOME 和本机 Codex App Server 验证固定无权限样本。

不修改已安装的用户配置，不连接 DSH，不执行模型推理。只接受已核准的 codex.exe 绝对路径。
"""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time


def 要求(ok, 说明):
    if not ok:
        raise RuntimeError(说明)


def 隔离环境(home, port):
    保留 = {"SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "NUMBER_OF_PROCESSORS",
          "PROCESSOR_ARCHITECTURE", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432"}
    env = {k: v for k, v in os.environ.items() if k.upper() in 保留}
    env["PATH"] = str(Path(env["SYSTEMROOT"]) / "System32")
    for k in ("HOME", "CODEX_HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"):
        env[k] = str(home)
    # 只绑定、永不 listen。样本必须由钩子直接结束，模型与代理均无可用服务。
    endpoint = f"http://127.0.0.1:{port}"
    env.update(RUST_LOG="off", HTTP_PROXY=endpoint, HTTPS_PROXY=endpoint, NO_PROXY="127.0.0.1,localhost")
    (home / "config.toml").write_text(f"""model_provider = "local-fixture"
model = "fixture"
check_for_update_on_startup = false
[model_providers.local-fixture]
name = "local fixture"
base_url = "{endpoint}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
requires_openai_auth = false
[analytics]
enabled = false
[feedback]
enabled = false
[history]
persistence = "none"
""", encoding="utf-8")
    return env


@contextmanager
def 服务(codex, work, env):
    子 = subprocess.Popen([codex, "app-server", "--listen", "stdio://"], cwd=work, env=env,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                         creationflags=subprocess.CREATE_NO_WINDOW)
    信箱 = queue.Queue()

    def 收取():
        try:
            # 不持有 BufferedReader 的锁等待子进程继承的写端，避免退出时 close 永久阻塞。
            pending = b""
            while chunk := os.read(子.stdout.fileno(), 65536):
                *lines, pending = (pending + chunk).split(b"\n")
                for line in lines:
                    信箱.put(json.loads(line))
        finally:
            信箱.put(None)

    线程 = threading.Thread(target=收取, daemon=True)
    线程.start()
    序 = 0
    事件 = []

    def 发送(method, params, 通知=False):
        nonlocal 序
        序 += 1
        请求 = dict(method=method, params=params)
        if not 通知:
            请求["id"] = 序
        子.stdin.write(json.dumps(请求).encode("ascii") + b"\n")
        子.stdin.flush()
        return 序

    def 批量核对(params):
        # 同一宿主先发出多条调用，按请求号收集，不能假设回复顺序。
        要求(1 <= len(params) <= 8, "核对数量越界")
        请求号 = [发送("mcpServer/tool/call", p) for p in params]
        结果 = {}
        截止 = time.monotonic() + 15
        while len(结果) < len(请求号):
            消息 = 信箱.get(timeout=max(0, 截止 - time.monotonic()))
            要求(消息 is not None and time.monotonic() <= 截止, "批量核对超时")
            if "id" in 消息:
                i = 消息["id"]
                要求(i in 请求号 and i not in 结果 and "result" in 消息, "批量核对响应异常")
                结果[i] = 消息["result"]
        return [结果[i] for i in 请求号]

    def 调用(method, params, 通知=False, *, 限秒=12):
        发送(method, params, 通知)
        if 通知:
            return
        压缩 = method == "thread/compact/start"
        已压缩 = False
        截止 = time.monotonic() + 限秒
        while True:
            消息 = 信箱.get(timeout=max(0, 截止 - time.monotonic()))
            要求(消息 is not None and time.monotonic() <= 截止, "宿主退出或超时")
            if 消息.get("id") == 序:
                要求("result" in 消息, "宿主拒绝 " + method)
                结果 = 消息["result"]
                if method != "turn/start" and not 压缩:
                    return 结果
            elif 消息.get("method") == "hook/completed":
                事件.append(消息["params"])
            elif 压缩 and 消息.get("method") == "item/completed":
                p = 消息["params"]
                if p["threadId"] == params["threadId"] and p["item"]["type"] == "contextCompaction":
                    已压缩 = True
            elif 消息.get("method") == "turn/completed" and (method == "turn/start" or 压缩):
                要求(消息["params"]["threadId"] == params["threadId"], "轮次归属异常")
                if 压缩:
                    要求(已压缩 and 消息["params"]["turn"]["status"] == "completed", "未确认压缩完成")
                    return
                return 事件.pop() if len(事件) == 1 else None

    调用.批量核对 = 批量核对
    try:
        调用("initialize", dict(clientInfo=dict(name="waybill_test", version="0.1"),
                               capabilities=dict(experimentalApi=True)))
        调用("initialized", {}, True)
        yield 调用
    finally:
        try:
            子.stdin.close()
        except BrokenPipeError:
            pass
        try:
            子.wait(6)
        except subprocess.TimeoutExpired:
            子.kill()
            子.wait(4)
            raise
        finally:
            线程.join(2)
            子.stdout.close()
            要求(not 线程.is_alive(), "隔离 Codex 输出管道未关闭")


def 验证(codex, root, port):
    home, work = root / "home", root / "empty"
    home.mkdir()
    work.mkdir()
    env = 隔离环境(home, port)
    script = root / "codex_entry.py"
    源 = Path(__file__).resolve().parents[1] / "client" / script.name
    shutil.copyfile(源, script)
    客户端 = 源.with_name("it_master.py").read_bytes()

    def 切换(内容):
        摘要 = hashlib.sha256(内容).hexdigest()
        目标 = root / ("client-" + 摘要 + ".py")
        目标.write_bytes(内容)
        清单 = root / "next.json"
        清单.write_text(json.dumps(dict(format=1, codexProbeVersion=1, sha256=摘要)), encoding="ascii")
        清单.replace(root / "active.json")
        return 目标, 摘要[:12]

    旧路径, 旧版 = 切换(客户端 + b"\n# fixture previous build\n")
    env["DSH_WAYBILL_CLIENT"] = str(旧路径)
    for 路径 in (str(script), sys.executable):
        要求(not re.search(r"""[&|<>^%!$\x00-\x1f\[\]()'"\x60]""", 路径), "请使用简单的隔离路径")
    cmd = subprocess.list2cmdline([sys.executable, "-I", "-B", str(script), "codex-prompt-check"])
    定义 = {"hooks": {"UserPromptSubmit": [{"hooks": [dict(type="command", command=cmd, timeout=4)]}]}}
    文件 = home / "hooks.json"
    文件.write_text(json.dumps(定义), encoding="utf-8")
    # 从面板的绑定指令模板生成样本，不能靠客户端自己拼出预期格式。
    面板 = (源.parents[1] / "lib/client.js").read_text(encoding="utf-8")
    模板 = 面板.split("function 绑定指令(code) {", 1)[1].split("\n    }", 1)[0]
    要求('JSON.stringify({ op: "apply", code })' in 模板, "面板申请格式变化")
    开头, 结尾 = [json.loads(x) for x in re.findall(r'"(?:[^"\\]|\\.)*"', 模板) if "\\n" in x]
    样本 = 开头 + json.dumps(dict(op="apply", code="0"*22+"."+"0"*32), separators=(",", ":")) + 结尾

    def 核对(调用, 状态):
        项, = 调用("hooks/list", {"cwds": [str(work)]})["data"]
        要求(not 项["errors"], "钩子配置错误")
        h, = 项["hooks"]
        要求(h["eventName"] == "userPromptSubmit" and h["trustStatus"] == 状态
           and Path(h["sourcePath"]) == 文件 and h["key"].startswith(str(文件) + ":user_prompt_submit:")
           and json.loads(文件.read_bytes()) == 定义 and script.read_bytes() == 源.read_bytes(), "隔离定义变化")
        return h

    with 服务(codex, work, env) as 调用:
        h = 核对(调用, "untrusted")
    # 只在新建的临时测试目录声明上面唯一一条已核对的自检命令。
    with (home / "config.toml").open("a", encoding="utf-8") as f:
        f.write("\n[hooks.state." + json.dumps(h["key"]) + "]\ntrusted_hash=" + json.dumps(h["currentHash"]) + "\n")

    def 投递样本(调用, tid, 版本):
        反馈 = 调用("turn/start", dict(threadId=tid, input=[dict(type="text", text=样本)]))
        要求(反馈 and 反馈["threadId"] == tid and 反馈["run"]["status"] == "blocked", "样本未由自检结束")
        输出, = 反馈["run"]["entries"]
        预期 = hashlib.sha256(("codex\0" + tid).encode()).hexdigest()[:12]
        要求(输出["text"] == f"Waybill 离线自检 source={预期}，未提交申请 build={版本}", "来源或入口版本错误")
        return 预期

    参数 = dict(cwd=str(work), modelProvider="local-fixture", sandbox="read-only", approvalPolicy="never")
    with 服务(codex, work, env) as 调用:
        要求(核对(调用, "trusted")["currentHash"] == h["currentHash"], "入口变化")
        甲, 乙 = [调用("thread/start", 参数)["thread"]["id"] for _ in range(2)]
        A = 投递样本(调用, 甲, 旧版)
        _, 新版 = 切换(客户端)
        要求(新版 != 旧版, "切换样本无差异")
        B, 回到甲 = [投递样本(调用, tid, 新版) for tid in (乙, 甲)]
        要求(A == 回到甲 and A != B, "同一进程内对话混淆")
        print("通过：同一宿主 A、B、A 交替提交面板格式样本，切换清单后命中新副本")
    with 服务(codex, work, env) as 调用:
        要求(核对(调用, "trusted")["currentHash"] == h["currentHash"], "重启后入口变化")
        重开, 分叉 = [调用(m, dict(参数, threadId=甲))["thread"]["id"] for m in ("thread/resume", "thread/fork")]
        要求(重开 == 甲 and 投递样本(调用, 重开, 新版) == A, "未认回重开对话")
        要求(分叉 not in (甲, 乙) and 投递样本(调用, 分叉, 新版) not in (A, B), "分叉未区分")
        print("通过：宿主重启后认回 A，分叉独立。未登记、未绑定、未派单")
    # 只核对本次临时环境，不打开用户的真实历史或日志。
    标记 = b"0" * 22 + b"." + b"0" * 32
    for p in root.rglob("*"):
        if p.is_file():
            要求(标记 not in p.read_bytes(), "临时宿主文件中发现样本明文")
    print("通过：退出后临时目录未检出连续样本明文")


if __name__ == "__main__":
    要求(sys.platform == "win32" and len(sys.argv) == 2, "请提供已核准的 Windows codex.exe 绝对路径")
    路径 = Path(sys.argv[1])
    要求(路径.is_absolute() and 路径.name.lower() == "codex.exe" and 路径.is_file(), "入口无效")
    with tempfile.TemporaryDirectory(prefix="waybill-codex-") as tmp, socket.socket() as 保留:
        保留.bind(("127.0.0.1", 0))
        验证(路径, Path(tmp).resolve(), 保留.getsockname()[1])

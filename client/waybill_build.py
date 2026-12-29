"""离线构建 Windows CPython 3.14 x64 接入包。只读本次核准的运行依赖，不调用 pip。"""
import base64
import hashlib
from importlib.metadata import distribution
from io import BytesIO
import json
from pathlib import Path
import sys
import sysconfig
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

src = Path(__file__).resolve().parent
if __name__ == "__main__":
    sys.path.insert(0, str(src))
from waybill_install import 组包
from waybill_entry import 读取

# 文件名 + RECORD 中各运行文件和许可的 SHA-256。其他平台和版本须重新核对。
依赖 = {
    "cryptography": ("49.0.0", "33e15926f6bf1206c484066f154b3839d4e2539b4630120912eff2ba10958b2c"),
    "cffi": ("2.1.0", "c3d21221a7a7165398eb24856894521250efda70282de49e86c036bfe6e1b79e"),
    "pycparser": ("3.0", "8a3f22e555aaee2cb543fc74e4fcb1d7f91a2fda3449f06f98abb1703067a149"),
}


def _依赖文件():
    for name, (version, pin) in 依赖.items():
        pkg = distribution(name)
        files = [f for f in pkg.files if f.suffix in (".py", ".pyd", ".dll") or "licenses" in f.parts]
        lock = "".join(sorted(f.as_posix() + "=" + f.hash.value + "\n" for f in files))
        if pkg.version != version or hashlib.sha256(lock.encode()).hexdigest() != pin:
            raise ValueError("构建依赖与清单不一致 " + name)
        for f in files:
            data = f.read_binary()
            actual = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip("=")
            if f.hash.mode != "sha256" or actual != f.hash.value:
                raise ValueError("依赖文件不匹配")
            yield f.as_posix(), data


def 构建():
    if sys.implementation.cache_tag != "cpython-314" or sysconfig.get_platform() != "win-amd64":
        raise ValueError("需要 Windows CPython 3.14 x64")
    files = dict(_依赖文件())
    runtime = json.dumps({k: hashlib.sha256(v).hexdigest() for k, v in files.items()},
                         sort_keys=True, separators=(",", ":")).encode("ascii")
    worker = 组包(src, runtime)
    entry = 读取(src / "waybill_entry.py", 2**20)
    manifest = dict(format=1, protocol=2, program="codex", platform="win-amd64", python="cpython-314",
                    dependencies={k: v[0] for k, v in 依赖.items()},
                    runtime=hashlib.sha256(runtime).hexdigest(), worker=hashlib.sha256(worker).hexdigest(),
                    entry=hashlib.sha256(entry).hexdigest())
    buf = BytesIO()
    with ZipFile(buf, "w") as out:
        def 放(name, data):
            out.writestr(ZipInfo(name), data, compress_type=ZIP_DEFLATED)
        for n in ("waybill_desktop", "waybill_entry", "waybill_install", "waybill_runtime"):
            data = 读取(src / (n + ".py"), 2**20)
            compile(data, n, "exec")
            放("__main__.py" if n == "waybill_desktop" else n + ".py", data)
        放("worker.pyz", worker)
        放("runtime.json", runtime)
        for k, v in sorted(files.items()):
            放("runtime/" + k, v)
        放("manifest.json", json.dumps(manifest, sort_keys=True).encode("ascii"))
    data = buf.getvalue()
    return data, dict(manifest, sha256=hashlib.sha256(data).hexdigest(), bytes=len(data))


if __name__ == "__main__":
    target = Path(sys.argv[1])
    if not target.is_absolute() or len(sys.argv) != 2:
        raise ValueError("请指定新的绝对输出目录")
    data, info = 构建()
    target.mkdir(mode=0o700)
    with (target / "waybill-codex.pyz").open("xb") as f:
        f.write(data)
    with (target / "manifest.json").open("x", encoding="ascii") as f:
        json.dump(info, f, sort_keys=True, indent=2)
    print(info["sha256"])

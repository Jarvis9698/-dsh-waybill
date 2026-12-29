"""离线版不加载用户或系统 site-packages。安装器和每次调用使用同一份依赖校验。"""
import hashlib
import json
import os
from pathlib import Path
import sys
import sysconfig
from zipfile import ZipFile
from waybill_entry import 根目录, 读取, _唯一


def 检查解释器():
    if (sys.implementation.cache_tag != "cpython-314" or sysconfig.get_platform() != "win-amd64"
            or not sys.flags.isolated or not sys.flags.no_site or not sys.dont_write_bytecode):
        raise ValueError("需要独立的 Windows CPython 3.14 x64")


def 启用(root, archive, *, 展开=False):
    检查解释器()
    raw = archive.read("runtime.json")
    manifest = json.loads(raw, object_pairs_hook=_唯一)
    base = 根目录(root) / ("runtime-" + hashlib.sha256(raw).hexdigest())
    if 展开:
        base.mkdir(mode=0o700)
        for name in manifest:
            path = base / name
            if not path.is_relative_to(base) or ".." in path.parts or ":" in name or "\\" in name:
                raise ValueError("依赖目录异常")
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as f:
                f.write(archive.read("runtime/" + name))
    # 不允许额外的同名模块、字节码或目录先于已核准的源文件加载。
    dirs = {p for k in manifest for p in Path(k).parents}
    def 核对(directory):
        根目录(directory)
        for item in directory.iterdir():
            rel = item.relative_to(base)
            if item.is_symlink() or item.is_junction():
                raise ValueError("依赖目录异常")
            if rel in dirs:
                核对(item)
            elif rel.as_posix() not in manifest:
                raise ValueError("存在清单外文件")
    核对(base)
    for name, digest in manifest.items():
        if hashlib.sha256(读取(base / name, 32 << 20)).hexdigest() != digest:
            raise ValueError("依赖文件异常")
    sys.path.insert(1, os.fspath(base))


def activate():
    path = Path(sys.argv[0])
    with ZipFile(path) as archive:
        启用(path.parent, archive)

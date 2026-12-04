#!/usr/bin/env python3
"""将 .tar.zst 解码为 .tar，用于没有 zstd 命令的环境。"""

import argparse
import os
from pathlib import Path
import shutil
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path, nargs="?")
    args = parser.parse_args()
    if not args.destination and args.source.suffix != ".zst":
        parser.error("源文件需要 .zst 后缀，或显式指定目标")
    destination = args.destination or args.source.with_suffix("")
    if args.source.resolve() == destination.resolve():
        parser.error("解压源和目标必须不同")
    try:
        import zstandard
    except ImportError:
        parser.exit(1, "请使用 zstd 命令，或安装 Python 的 zstandard 库。\n")
    temporary = None
    try:
        with args.source.open("rb") as source, tempfile.NamedTemporaryFile(
            mode="wb", dir=destination.parent, delete=False
        ) as target:
            temporary = Path(target.name)
            with zstandard.ZstdDecompressor().stream_reader(source) as stream:
                shutil.copyfileobj(stream, target, 1024 * 1024)
        if not temporary.stat().st_size:
            raise ValueError("解码结果为空")
        os.replace(temporary, destination)
    except (OSError, ValueError, zstandard.ZstdError) as error:
        parser.exit(1, f"解码失败: {error}\n")
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    print(f"完成: {destination}")


if __name__ == "__main__":
    main()

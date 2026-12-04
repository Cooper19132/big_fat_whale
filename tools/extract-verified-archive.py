#!/usr/bin/env python3
"""Verify a local snapshot against its sidecar and stage a restricted archive."""

import argparse
import hashlib
import hmac
from pathlib import Path, PurePosixPath
import re
import tarfile


def verify(path, sidecar):
    expected = sidecar.read_text(encoding="utf-8").split(maxsplit=1)[0]
    if not re.fullmatch(r"[0-9a-fA-F]{64}", expected):
        raise ValueError(f"无效的 SHA-256 清单: {sidecar}")
    actual = hashlib.sha256()
    with path.open("rb") as archive:
        for chunk in iter(lambda: archive.read(1024 * 1024), b""):
            actual.update(chunk)
    if not hmac.compare_digest(actual.hexdigest(), expected.lower()):
        raise ValueError(f"SHA-256 不匹配: {path}")


def extract(path, destination, permitted_roots):
    if not hasattr(tarfile, "data_filter"):
        raise ValueError("需要支持 tarfile.data_filter 的 Python 安全更新")
    if any(destination.iterdir()):
        raise ValueError(f"解包暂存目录必须为空: {destination}")

    def restrict(member, root):
        member = tarfile.data_filter(member, root)
        if member and PurePosixPath(member.name).parts[:1] not in permitted_roots:
            raise ValueError(f"快照含有意外文件: {member.name}")
        return member

    with tarfile.open(path, "r:*") as archive:
        archive.extractall(destination, filter=restrict)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--only-verify", action="store_true")
    parser.add_argument("--verified-sidecar", type=Path)
    parser.add_argument("--destination", type=Path)
    parser.add_argument("--root", action="append", default=[])
    args = parser.parse_args()
    try:
        verify(args.archive, args.verified_sidecar or Path(str(args.archive) + ".sha256"))
        if not args.only_verify:
            if not args.destination or not args.root:
                parser.error("解包需要 --destination 和至少一个 --root")
            extract(args.archive, args.destination, {(root,) for root in args.root})
    except (IndexError, OSError, ValueError, tarfile.TarError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()

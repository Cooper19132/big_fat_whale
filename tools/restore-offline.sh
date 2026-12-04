#!/usr/bin/env bash
# 离线重建。缺依赖快照时，用 --online 明确启用 npm。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENDOR="${RESTORE_VENDOR_DIR:-$ROOT/vendor}"
AGENT="${RESTORE_AGENT_DIR:-$ROOT/qq-agent}"
DEST="${RESTORE_NAPCAT_DIR:-/root/Napcat/opt}"
extract="$ROOT/tools/extract-verified-archive.py"
online=0
with_qq=0
for flag in "$@"; do
  case "$flag" in
    --online) online=1 ;;
    --with-qq) with_qq=1 ;;
    *) echo "未知参数: $flag" >&2; exit 2 ;;
  esac
done

say() { printf '  %s\n' "$*"; }
latest() {
  local item=''
  for item in "$@"; do
    if [[ -f "$item" ]]; then printf '%s\n' "$item"; fi
  done | sort | tail -1
}
deps_ready() {
  (cd "$1" && node -e 'for (const name of Object.keys(require("./package.json").dependencies)) require.resolve(name)') >/dev/null 2>&1
}
restore_runtime() (
  manifest="${RESTORE_MANIFEST:-$(latest "$VENDOR"/manifest-*.txt)}"
  [[ -r "$manifest" ]] || { echo "缺少运行时版本清单" >&2; exit 1; }
  package=$(awk '$1=="qq_package:" {print $2; exit}' "$manifest")
  [[ "$package" =~ ^qq-[a-zA-Z0-9.-]+\.tar\.zst$ ]] || { echo "清单缺少有效的 QQ 整包名称" >&2; exit 1; }
  QQ_PKG="$VENDOR/$package"
  [[ -r "$QQ_PKG" ]] || { echo "缺少清单指定的 QQ 整包快照" >&2; exit 1; }
  mkdir -p "$DEST"
  runtime_stage=$(mktemp -d "$DEST/.restore.XXXXXX")
  trap 'rm -rf -- "$runtime_stage"' EXIT
  cp -- "$QQ_PKG" "$runtime_stage/qq.tar.zst"
  cp -- "$QQ_PKG.sha256" "$runtime_stage/qq.tar.zst.sha256"
  expected=$(awk '$1=="qq_package_sha256:" {print $2; exit}' "$manifest")
  if [[ -n "$expected" ]]; then
    printf '%s\n' "$expected" > "$runtime_stage/qq.tar.zst.sha256"
  fi
  python3 "$extract" "$runtime_stage/qq.tar.zst" --only-verify
  if command -v zstd >/dev/null; then
    zstd -d -c -- "$runtime_stage/qq.tar.zst" > "$runtime_stage/qq.tar"
  else
    python3 "$ROOT/vendor/unzst.py" "$runtime_stage/qq.tar.zst" "$runtime_stage/qq.tar"
  fi
  sha256sum "$runtime_stage/qq.tar" > "$runtime_stage/qq.tar.sha256"
  mkdir "$runtime_stage/contents"
  python3 "$extract" "$runtime_stage/qq.tar" --destination "$runtime_stage/contents" --root QQ
  qq="$runtime_stage/contents/QQ/qq"
  napcat="$runtime_stage/contents/QQ/resources/app/app_launcher/napcat/napcat.mjs"
  if [[ ! -f "$napcat" ]]; then
    NAPCAT_PKG=$(latest "$VENDOR"/napcat-runtime-*.tar.gz)
    [[ -n "$NAPCAT_PKG" ]] || { echo "QQ 整包缺 NapCat，且没有独立运行时快照" >&2; exit 1; }
    mkdir "$runtime_stage/napcat"
    python3 "$extract" "$NAPCAT_PKG" --destination "$runtime_stage/napcat" --root napcat
    napcat_dir=$(dirname "$napcat")
    rm -rf -- "$napcat_dir"
    mkdir -p "$(dirname "$napcat_dir")"
    mv -- "$runtime_stage/napcat/napcat" "$napcat_dir"
  fi
  [[ -f "$qq" && -f "$napcat" ]] || { echo "QQ 或 NapCat 文件不完整" >&2; exit 1; }
  for key in qq_sha256 napcat.mjs_sha256; do
    expected=$(awk -v key="$key:" '$1==key{print $2; exit}' "$manifest")
    path="$qq"
    [[ "$key" != napcat.mjs_sha256 ]] || path="$napcat"
    actual=$(sha256sum "$path")
    [[ -n "$expected" && "${actual%% *}" == "$expected" ]] || { echo "运行时与清单不匹配: $key" >&2; exit 1; }
  done
  chmod 755 "$qq"
  saved=''
  if [[ -e "$DEST/QQ" ]]; then
    saved=$(mktemp -d "$DEST/.qq-previous.XXXXXX")
    mv -- "$DEST/QQ" "$saved/"
  fi
  if ! mv -- "$runtime_stage/contents/QQ" "$DEST/QQ"; then
    if [[ -n "$saved" ]]; then mv -- "$saved/QQ" "$DEST/QQ"; fi
    exit 1
  fi
  if [[ -n "$saved" ]]; then say "上一套 QQ 保留于 $saved/QQ"; fi
)

[[ -f "$AGENT/package-lock.json" ]] || { echo "找不到 $AGENT/package-lock.json" >&2; exit 1; }
if ! deps_ready "$AGENT"; then
  stage=$(mktemp -d "$AGENT/.restore.XXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  NM_PKG=$(latest "$VENDOR"/qq-agent-node_modules-*.tar.gz)
  if [[ -n "$NM_PKG" ]]; then
    python3 "$extract" "$NM_PKG" --destination "$stage" --root node_modules --root package-lock.json
    python3 - "$AGENT/package-lock.json" "$stage/package-lock.json" <<'PY_LOCK'
import json
from pathlib import Path
import sys
try:
    current, backup = (json.loads(Path(path).read_text()) for path in sys.argv[1:])
except (OSError, ValueError):
    sys.exit("依赖快照没有有效的锁文件")
if current != backup:
    sys.exit("依赖快照与当前锁文件不匹配")
PY_LOCK
    cp -- "$AGENT/package.json" "$stage/package.json"
    deps_ready "$stage" || { echo "依赖快照缺少运行依赖" >&2; exit 1; }
  elif [[ "$online" == 1 ]]; then
    bash "$ROOT/tools/stage-agent-release.sh" "$AGENT" "$stage"
  else
    echo "缺少离线依赖快照。需要联网时，请加 --online" >&2
    exit 1
  fi
  if [[ -e "$AGENT/node_modules" ]]; then mv -- "$AGENT/node_modules" "$stage/previous"; fi
  if ! mv -- "$stage/node_modules" "$AGENT/node_modules"; then
    if [[ -d "$stage/previous" ]]; then mv -- "$stage/previous" "$AGENT/node_modules"; fi
    exit 1
  fi
fi

if [[ ! -f "$AGENT/data/memes.json" && -f "$ROOT/memes.json" ]]; then
  mkdir -p "$AGENT/data"
  cp -- "$ROOT/memes.json" "$AGENT/data/memes.json"
fi
for f in server.js orchestrator.js tools.js; do
  node --check "$AGENT/src/$f"
done

if [[ "$with_qq" == 1 ]]; then
  [[ "$(id -u)" == 0 ]] || { echo "--with-qq 需以 root 执行" >&2; exit 1; }
  if command -v systemctl >/dev/null && systemctl is-active --quiet napcat.service; then
    echo "请先停止 napcat.service，避免覆盖运行中的文件" >&2
    exit 1
  fi
  restore_runtime
  say "QQ 和 NapCat 按清单验证并恢复"
fi
echo "恢复检查完成。"

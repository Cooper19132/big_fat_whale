#!/usr/bin/env bash
# 自持运行时与离线依赖快照。
set -euo pipefail
umask 077
QQ_ROOT="${BACKUP_QQ_ROOT:-/root/Napcat/opt/QQ}"
NAPCAT="$QQ_ROOT/resources/app/app_launcher/napcat"
AGENT="${BACKUP_AGENT_DIR:-/opt/qq-agent}"
BACKUPS="${BACKUP_DIR:-/home/admin/backups}"
DAY=$(date +%F)

mkdir -p "$BACKUPS"
exec 9>"$BACKUPS/.selfhost-backup.lock"
flock -n 9 || { echo "另一次备份仍在运行" >&2; exit 1; }
stage=$(mktemp -d "$BACKUPS/.selfhost.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT

sha() { sudo -n sha256sum "$1" | awk '{print $1}'; }
publish() {
  local name="$1"
  (cd "$stage" && sha256sum "$name" > "$name.sha256")
  mv -- "$stage/$name" "$BACKUPS/$name"
  mv -- "$stage/$name.sha256" "$BACKUPS/$name.sha256"
}

qq_sha=$(sha "$QQ_ROOT/qq")
napcat_sha=$(sha "$NAPCAT/napcat.mjs")
loader_sha=$(sha "$NAPCAT/loadNapCat.js")
sudo -n tar --exclude='napcat/cache' --exclude='napcat/logs' -czf - \
  -C "$(dirname "$NAPCAT")" napcat > "$stage/napcat-runtime-$DAY.tar.gz"
tar -tzf "$stage/napcat-runtime-$DAY.tar.gz" >/dev/null

sudo -n tar -czf - -C "$AGENT" node_modules package-lock.json > "$stage/qq-agent-node_modules-$DAY.tar.gz"
tar -tzf "$stage/qq-agent-node_modules-$DAY.tar.gz" >/dev/null

qq_package=''
for manifest in "$BACKUPS"/manifest-*.txt; do
  [[ -f "$manifest" ]] || continue
  grep -Fxq "qq_sha256: $qq_sha" "$manifest" || continue
  grep -Fxq "napcat.mjs_sha256: $napcat_sha" "$manifest" || continue
  grep -Fxq "loadNapCat_sha256: $loader_sha" "$manifest" || continue
  name=$(awk '$1=="qq_package:" {print $2; exit}' "$manifest")
  [[ "$name" =~ ^qq-[a-zA-Z0-9.-]+\.tar\.zst$ ]] || continue
  [[ -f "$BACKUPS/$name" && -f "$BACKUPS/$name.sha256" ]] || continue
  expected=$(awk 'NR==1 {print $1}' "$BACKUPS/$name.sha256")
  actual=$(sha256sum "$BACKUPS/$name")
  if [[ "$expected" == "${actual%% *}" ]]; then qq_package="$name"; break; fi
done
if [[ -z "$qq_package" ]]; then
  version=$(sudo -n cat "$QQ_ROOT/resources/app/package.json" | python3 -c \
    'import json,re,sys; version=str(json.load(sys.stdin).get("version","")); print(version if re.fullmatch(r"[0-9]+(\.[0-9]+)+(?:-[0-9]+)?",version) else "unknown")')
  qq_package="qq-$version-$DAY.tar.zst"
  sudo -n tar -cf - -C "$(dirname "$QQ_ROOT")" "$(basename "$QQ_ROOT")" \
    | zstd -q -3 -T2 -o "$stage/$qq_package"
  zstd -q -t "$stage/$qq_package"
  publish "$qq_package"
fi

{
  printf 'date: %s\nqq_sha256: %s\nnapcat.mjs_sha256: %s\nloadNapCat_sha256: %s\nqq_package: %s\n' \
    "$DAY" "$qq_sha" "$napcat_sha" "$loader_sha" "$qq_package"
  printf 'qq_package_sha256: %s\n' "$(awk 'NR==1 {print $1}' "$BACKUPS/$qq_package.sha256")"
} > "$stage/manifest-$DAY.txt"
publish "napcat-runtime-$DAY.tar.gz"
publish "qq-agent-node_modules-$DAY.tar.gz"
mv -- "$stage/manifest-$DAY.txt" "$BACKUPS/manifest-$DAY.txt"
echo "运行时、依赖和校验清单已保存到 $BACKUPS。"

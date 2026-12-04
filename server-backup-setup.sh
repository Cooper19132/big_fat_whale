#!/usr/bin/env bash
# 安装每日备份任务，立即生成并校验第一份备份。
set -euo pipefail
umask 077
SCRIPTS=/home/admin/scripts
mkdir -p "$SCRIPTS"
installer=$(mktemp "$SCRIPTS/.whale-backup.XXXXXX")
trap 'rm -f -- "$installer"' EXIT
cat > "$installer" <<'DAILY'
#!/usr/bin/env bash
set -euo pipefail
umask 077
backups=/home/admin/backups
mkdir -p "$backups"
exec 9>"$backups/.whale-backup.lock"
flock -n 9 || { echo "另一次备份仍在运行" >&2; exit 1; }
stage=$(mktemp -d "$backups/.daily.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
name="qq-agent-$(date +%F).tar.gz"

sudo -n tar czf - \
  --exclude='qq-agent/node_modules' \
  --exclude='qq-agent/data/inbox' \
  --exclude='qq-agent/data/stickers' \
  --exclude='qq-agent/data/sessions' \
  --exclude='qq-agent/data/memes.json' \
  --exclude='qq-agent/models' \
  --exclude='qq-agent/.venv-asr' \
  --exclude='qq-agent/src.bak-*' \
  --exclude='qq-agent/dsh-work' \
  --exclude='qq-agent/.rollback.*' \
  --exclude='qq-agent/.deploy.*' \
  -C /opt qq-agent > "$stage/$name"
tar -tzf "$stage/$name" >/dev/null
(cd "$stage" && sha256sum "$name" > "$name.sha256")
mv -- "$stage/$name" "$backups/$name"
mv -- "$stage/$name.sha256" "$backups/$name.sha256"
find "$backups" -maxdepth 1 -type f \
  \( -name 'qq-agent-20??-??-??.tar.gz' -o -name 'qq-agent-20??-??-??.tar.gz.sha256' \) \
  -mtime +30 -delete
printf '备份已生成 %s。\n' "$backups/$name"
DAILY
bash -n "$installer"
bash "$installer"
chmod 700 "$installer"
mv -- "$installer" "$SCRIPTS/whale-daily-backup.sh"

line="30 4 * * * $SCRIPTS/whale-daily-backup.sh >> /home/admin/backups/whale-daily-backup.log 2>&1"
existing=$(crontab -l 2>/dev/null || true)
{
  printf '%s\n' "$existing" | awk '!/qq-agent-\$\(date|whale-daily-backup\.sh/'
  printf '%s\n' "$line"
} | crontab -

#!/usr/bin/env bash
# 每 5 分钟运行。探活状态提供给控制台，告警只在接收成功后推进。
set -euo pipefail
umask 077

exec python3 - "${HEALTH_WATCH_DIR:-/home/admin/backups}" \
  "${HEALTH_NOTIFY:-/home/admin/scripts/notify.sh}" <<'PY'
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import time

directory = Path(sys.argv[1])
directory.mkdir(parents=True, exist_ok=True)
state_file = directory / 'health-watch.state'
out_file = directory / 'health.json'
notify = sys.argv[2]
now = int(time.time())
base = os.environ.get('HEALTH_ONEBOT_HTTP', 'http://127.0.0.1:3000').rstrip('/')

def call(argv):
    try:
        return subprocess.run(argv, capture_output=True, text=True, timeout=100)
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(argv, 1, '', '')

def probe(action):
    args = ['curl', '--silent', '--show-error', '--max-time', '8',
            '--write-out', '\n%{http_code}', '--header', 'Content-Type: application/json']
    if os.environ.get('HEALTH_ONEBOT_TOKEN'):
        args.extend(['--header', f'Authorization: Bearer {os.environ["HEALTH_ONEBOT_TOKEN"]}'])
    result = call([*args, '--data', '{}', '--', base + '/' + action])
    body, _, status = result.stdout.rpartition('\n')
    if result.returncode or status != '200':
        return {}
    try:
        value = json.loads(body)
        if value.get('status') != 'ok' or value.get('retcode') != 0:
            return {}
        data = value.get('data')
        return data if isinstance(data, dict) else {}
    except (AttributeError, ValueError):
        return {}

def save(path, content):
    with tempfile.NamedTemporaryFile(dir=directory, mode='w', encoding='utf-8', delete=False) as tmp:
        tmp.write(content)
    Path(tmp.name).replace(path)

def stamp(value):
    return datetime.fromtimestamp(value).astimezone().isoformat(timespec='seconds') if value else ''

def alerted(title, message):
    result = call(['bash', notify, title, message])
    with (directory / 'health-watch.log').open('a', encoding='utf-8') as log:
        print(stamp(now), title, f'sent={int(result.returncode == 0)}', file=log)
    return result.returncode == 0

def read_state():
    try:
        raw = state_file.read_text()
    except FileNotFoundError:
        return {}
    try:
        obj = json.loads(raw)
        return obj if isinstance(obj, dict) else {}
    except ValueError:
        previous = {}
        for line in raw.splitlines():
            key, _, value = line.partition('=')
            if key in {'FAIL', 'SINCE', 'LAST_OK', 'ALERT_AT'} and value.isdecimal():
                previous[key] = int(value)
            elif key == 'WAS' and value in {'ok', 'down'}:
                previous[key] = value
        return previous

with (directory / 'health-watch.lock').open('a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    state = read_state()
    status = probe('get_status')
    uid = probe('get_login_info').get('user_id')
    listeners = call(['ss', '-H', '-lnt', 'sport = :3001'])
    port = sum(':3001 ' in f'{row} ' for row in listeners.stdout.splitlines())
    account = str(uid).isdigit() and int(uid) > 0
    online = port > 0 and status.get('online') is True and account
    failures = 0 if online else state.get('FAIL', 0) + 1
    since = state.get('SINCE') or (now if failures else 0)
    last_ok = now if online else state.get('LAST_OK', 0)
    outage = state.get('WAS') == 'down' or failures >= 2
    alert_at = state.get('ALERT_AT', 0)
    restart_at = state.get('RESTART_AT', 0)

    # 先发最新状态，即使告警通道响应慢，控制台仍能看到本次探活。
    snapshot = {'checkedAt': stamp(now), 'online': online, 'failStreak': failures,
                'offlineSince': '' if online else stamp(since), 'lastOnlineAt': stamp(last_ok),
                'port3001': port, 'loginUid': str(uid) if account else None,
                'probeError': 'ss failed' if listeners.returncode else ''}
    save(out_file, json.dumps(snapshot, ensure_ascii=False) + '\n')

    if online and outage:
        recovered = alerted('小鲸鱼已恢复', f'重新上线，掉线约 {max(0, now - since) // 60} 分钟。')
        if recovered:
            outage, since, alert_at = False, 0, 0
    elif online:
        since = 0
    elif outage:
        if not alert_at or now - alert_at >= 21600:
            reason = '3001 端口未监听' if not port else 'OneBot 登录或在线检查失败'
            if alerted('小鲸鱼掉线', f'连续 {failures} 次探活失败。{reason}。最后在线 {stamp(last_ok) or "未知"}。'):
                alert_at = now
        if (os.environ.get('HEALTH_WATCH_RESTART') == '1' and not listeners.returncode
                and not port and now - restart_at >= 1800):
            restart_at = now
            result = call(['sudo', '-n', 'systemctl', 'restart', 'napcat'])
            with (directory / 'health-watch.log').open('a', encoding='utf-8') as log:
                print(stamp(now), f'napcat restart exit={result.returncode}', file=log)

    save(state_file, json.dumps({'FAIL': failures, 'SINCE': since, 'WAS': 'down' if outage else 'ok',
                                 'LAST_OK': last_ok, 'ALERT_AT': alert_at, 'RESTART_AT': restart_at}) + '\n')
PY

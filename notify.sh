#!/usr/bin/env bash
# 统一告警出口。只有通道确认接收后才记录去重；全部失败返回非零。
set -euo pipefail
umask 077

CONFIG=${NOTIFY_CONFIG:-/home/admin/notify.env}
if [[ -f "$CONFIG" ]]; then
  set -a
  source "$CONFIG"
  set +a
fi

exec python3 - "${1:-告警}" "${2:-(无正文)}" <<'PY'
import fcntl
import hashlib
import json
import os
from pathlib import Path
import smtplib
import ssl
import subprocess
import sys
import tempfile
import time
from email.message import EmailMessage
from urllib.parse import urlsplit

title, body = sys.argv[1:3]
env = os.environ
directory = Path(env.get('NOTIFY_DIR', '/home/admin/backups/notify'))
directory.mkdir(parents=True, exist_ok=True)
key = hashlib.sha256(title.encode()).hexdigest()
stamp = directory / f'{key}.last'

def log(message):
    with (directory / 'notify.log').open('a', encoding='utf-8') as out:
        print(time.strftime('%F %T'), f'[{key[:10]}]', message, file=out)

def post(url, payload, headers=()):
    command = ['curl', '--silent', '--show-error', '--max-time', '15',
               '--write-out', '\n%{http_code}', '--header', 'Content-Type: application/json']
    for header in headers:
        command.extend(['--header', header])
    command.extend(['--data-binary', '@-', '--', url])
    result = subprocess.run(command, input=json.dumps(payload), capture_output=True, text=True)
    content, _, status = result.stdout.rpartition('\n')
    if result.returncode or status not in {str(code) for code in range(200, 300)}:
        raise ValueError('HTTP delivery failed')
    return json.loads(content) if content.strip() else {}

def webhook():
    url = env['WEBHOOK_URL']
    host = urlsplit(url).hostname or ''
    message = f'[{title}] {body}'
    if host in {'open.feishu.cn', 'open.larksuite.com'}:
        result = post(url, {'msg_type': 'text', 'content': {'text': message}})
        return result.get('code', result.get('StatusCode')) == 0
    result = post(url, {'msgtype': 'text', 'text': {'content': message}})
    if host in {'qyapi.weixin.qq.com', 'oapi.dingtalk.com'}:
        return result.get('errcode') == 0
    return not result.get('errcode') and not result.get('code') and result.get('ok', True) is True

def telegram():
    result = post(f'https://api.telegram.org/bot{env["TG_BOT_TOKEN"]}/sendMessage',
                  {'chat_id': env['TG_CHAT_ID'], 'text': f'[{title}] {body}'})
    return result.get('ok') is True

def email():
    user = env['SMTP_USER']
    recipients = [name.strip() for name in env['SMTP_TO'].split(',') if name.strip()]
    if not recipients:
        return False
    message = EmailMessage()
    message['Subject'] = '[小鲸鱼] ' + ' '.join(title.splitlines())
    message['From'] = user
    message['To'] = ', '.join(recipients)
    message.set_content(body)
    with smtplib.SMTP_SSL(env['SMTP_HOST'], int(env.get('SMTP_PORT', '465')),
                          context=ssl.create_default_context(), timeout=15) as server:
        server.login(user, env['SMTP_PASS'])
        refused = server.send_message(message, to_addrs=recipients)
    return len(refused) < len(recipients)

def github():
    token_file = Path(env.get('NOTIFY_GITHUB_TOKEN_FILE', '/home/admin/.gh-token'))
    token = token_file.read_text().strip()
    if not token:
        return False
    result = post('https://api.github.com/repos/Cooper19132/big_fat_whale/issues',
                  {'title': '[告警] ' + ' '.join(title.splitlines()),
                   'body': '请在服务器上查看告警详情。'},
                  (f'Authorization: Bearer {token}', 'Accept: application/vnd.github+json'))
    return isinstance(result.get('number'), int)

def attempt(name, send):
    try:
        delivered = bool(send())
    except (OSError, ValueError, TypeError, AttributeError, smtplib.SMTPException):
        delivered = False
    log(f'{name} sent={int(delivered)}')
    return delivered

with (directory / f'{key}.lock').open('a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        previous = int(stamp.read_text().strip())
    except (OSError, ValueError):
        previous = 0
    if 0 <= time.time() - previous < 1800:
        log('skip-dup')
        raise SystemExit(0)

    delivered = False
    if env.get('WEBHOOK_URL'):
        delivered = attempt('webhook', webhook) or delivered
    if env.get('TG_BOT_TOKEN') and env.get('TG_CHAT_ID'):
        delivered = attempt('telegram', telegram) or delivered
    if all(env.get(key) for key in ('SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_TO')):
        delivered = attempt('smtp', email) or delivered
    if not delivered:
        delivered = attempt('github', github)
    if not delivered:
        print('告警未送达，详情见 notify.log', file=sys.stderr)
        raise SystemExit(1)

    with tempfile.NamedTemporaryFile(dir=directory, mode='w', delete=False) as out:
        print(int(time.time()), file=out)
    Path(out.name).replace(stamp)
PY

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

process.env.QQ_AGENT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-console-test-'));
const { CONFIG_FILE, updateConfig } = await import('../src/config.js');
const { createApp } = await import('../src/app.js');

function request(app, { method = 'GET', url = '/api/config', headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url, headers: { host: '127.0.0.1:3210', ...headers } });
    const response = { headers: {} };
    app.server.emit('request', req, {
      setHeader(name, value) { response.headers[name.toLowerCase()] = value; },
      writeHead(status, headers) {
        response.status = status;
        Object.assign(response.headers, headers);
      },
      end(chunk) { resolve({ ...response, body: chunk ? JSON.parse(String(chunk)) : undefined }); }
    });
  });
}

test('local control returns redacted config and rejects a foreign origin and host', async () => {
  updateConfig({
    server: { token: '' },
    api: { apiKey: 'model-fixture-key' },
    webSearch: { anysearchKeys: ['search-fixture-key'] },
    snowluma: { accessToken: 'onebot-fixture-key' }
  });
  const app = createApp({ log() {} });

  assert.equal((await request(app, {headers: {host: 'untrusted.example'}})).status, 403);
  assert.equal((await request(app, {
    method: 'POST',
    url: '/api/config',
    body: {},
    headers: { origin: 'https://untrusted.example', 'content-type': 'application/json' }
  })).status, 403);
  const result = await request(app);
  assert.equal(result.status, 200);
  assert.equal(result.body.api.hasKey, true);
  assert.doesNotMatch(JSON.stringify(result.body), /fixture-key/);
});

test('configured token grants browser API access through a same-site session cookie', async () => {
  updateConfig({ server: { token: 'console-fixture-token' } });
  const app = createApp({ log() {} });
  assert.equal((await request(app)).status, 401);
  const login = await request(app, {
    method: 'POST',
    url: '/api/auth',
    headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3210' },
    body: { token: 'console-fixture-token' }
  });
  assert.equal(login.status, 200);
  const cookie = login.headers['set-cookie'];
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(cookie, /console-fixture-token/);
  assert.equal((await request(app, { headers: { cookie: cookie.split(';')[0] } })).status, 200);
});

test('persistent configuration is private to the application user', () => {
  if (process.platform === 'win32') return;
  assert.equal(fs.statSync(CONFIG_FILE).mode & 0o777, 0o600);
});

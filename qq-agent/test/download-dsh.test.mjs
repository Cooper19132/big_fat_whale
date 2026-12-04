import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-download-test-'));
process.env.QQ_AGENT_DATA_DIR = fixture;
process.env.QQ_AGENT_WORK_ROOT = path.join(fixture, 'dsh-work');
const { safeFetchBinary, safeFetchToFile } = await import('../src/safe-fetch.js');
const Dsh = await import('../src/dsh-task.js');

test('binary downloads honor the exact size limit and reject overflow', async (t) => {
  t.mock.method(http, 'request', (_options, onResponse) => {
    const request = new EventEmitter();
    request.end = () => {
      const response = Readable.from([Buffer.from('abc'), Buffer.from('def')]);
      response.statusCode = 200;
      response.headers = {};
      onResponse(response);
    };
    return request;
  });
  const fixtureUrl = 'http://198.51.100.14/fixture';
  assert.equal((await safeFetchBinary(fixtureUrl, { maxBytes: 6 })).buffer.toString(), 'abcdef');
  await assert.rejects(safeFetchBinary(fixtureUrl, 5), /超过 5 字节上限/);
  const destination = path.join(fixture, 'video-fixture');
  assert.equal((await safeFetchToFile(fixtureUrl, destination, { maxBytes: 6 })).bytes, 6);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'abcdef');
});

test('DSH submission keeps the request ID on retry and tracks only its own output', async (t) => {
  const sentRequestIds = [];
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { method, payload } = JSON.parse(body);
    let value;
    if (method === 'workspace/create') value = { workspace: { workspaceId: 'workspace-fixture' } };
    else if (method === 'session/create') value = { sessionId: 'session-fixture' };
    else if (method === 'session/prompt') {
      sentRequestIds.push(payload.args.request.requestId);
      if (sentRequestIds.length === 1) throw new Error('missing response fixture');
      value = { accepted: true };
    }
    return { ok: true, json: async () => ({ result: { ok: true, value } }) };
  });
  const result = await Dsh.submitDshTask('fixture', { taskName: 'test' });
  assert.equal(sentRequestIds.length, 2);
  assert.equal(sentRequestIds[0], sentRequestIds[1]);
  assert.equal(Dsh.isManagedDshOutputDirectory(result.workDir), true);
  assert.equal(Dsh.isManagedDshOutputDirectory(process.env.QQ_AGENT_WORK_ROOT), false);

  const report = path.join(result.workDir, 'report.txt');
  fs.writeFileSync(report, 'fixture report');
  assert.equal(Dsh.resolveDshOutputFile(result.workDir, 'report.txt'), fs.realpathSync(report));
  if (process.platform !== 'win32') {
    fs.symlinkSync(report, path.join(result.workDir, 'linked.txt'));
    assert.equal(Dsh.resolveDshOutputFile(result.workDir, 'linked.txt'), null);
  }
  fs.mkdirSync(path.join(process.env.QQ_AGENT_WORK_ROOT, 'old-data'));
  Dsh.registerDshTask(result);
  const cleanupTime = Date.now() + 2 * Dsh.PRODUCT_TTL_MS;
  assert.deepEqual(Dsh.cleanupExpiredProducts(cleanupTime), []);
  Dsh.unregisterDshTask(result.sessionId);
  assert.deepEqual(Dsh.cleanupExpiredProducts(cleanupTime), [path.resolve(result.workDir)]);
  assert.equal(fs.existsSync(path.join(process.env.QQ_AGENT_WORK_ROOT, 'old-data')), true);
});

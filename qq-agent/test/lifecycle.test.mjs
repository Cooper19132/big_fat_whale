import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-lifecycle-'));
process.env.QQ_AGENT_DATA_DIR = sandbox;
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/config.js');
const { ChatStore } = await import('../src/store.js');
const { SessionRegistry } = await import('../src/sessions.js');
const { addTask, listTasks, ScheduledTaskRunner } = await import('../src/scheduled-tasks.js');
const { Orchestrator } = await import('../src/orchestrator.js');
const { MemoryStore } = await import('../src/memory.js');

const config = structuredClone(DEFAULT_CONFIG);
config.api.model = 'mock-model';
config.masterQQ = '1';
config.persona.masterQQ = '42';
config.sticker.enabled = false;
setRuntimeConfig(config);

after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

test('trimming protects claims and admits new messages when old replies reach the cap', () => {
  const chat = 'group:31';
  const store = new ChatStore(2);
  store.appendIncoming(chat, { mid: 1, text: 'claimed' });
  const batch = store.drainUnread(chat);
  store.appendSelf(chat, { text: 'old reply' });
  store.appendSelf(chat, { text: 'newer reply' });
  store.appendIncoming(chat, { mid: 2, text: 'pending' });
  assert.equal(store.findByMid(chat, 1)?.processing, true);
  assert.equal(store.findByMid(chat, 2)?.read, false);
  store.settleBatch(chat, batch);
  const restarted = new ChatStore(2);
  const pending = restarted.drainUnread(chat);
  assert.deepEqual(pending.map((message) => message.mid), [2]);
  restarted.settleBatch(chat, pending);
});

test('marking pending messages read does not create a replayable claim', () => {
  const chat = 'private:32';
  const store = new ChatStore();
  store.appendIncoming(chat, { mid: 1, text: 'already being handled' });
  const batch = store.drainUnread(chat);
  store.appendIncoming(chat, { mid: 2, text: 'discarded manually' });
  assert.equal(store.markAllRead(chat), 1);
  assert.equal(store.findByMid(chat, 1)?.processing, true);
  store.settleBatch(chat, batch);
  assert.equal(new ChatStore().unreadCount(chat), 0);
});

test('settling an uncertain side effect suppresses automatic replay', () => {
  const chat = 'private:33';
  const store = new ChatStore();
  store.appendIncoming(chat, { text: 'send a reply' });
  const batch = store.drainUnread(chat);
  store.markBatchEffect(chat, batch);
  assert.equal(store.settleBatch(chat, batch, { error: 'connection lost after send' }).retry, false);
  assert.equal(new ChatStore().unreadCount(chat), 0);
});

test('only a current-version claim with no attempted send is recovered on restart', () => {
  const retryable = new ChatStore();
  retryable.appendIncoming('private:37', { text: 'processing was interrupted' });
  retryable.drainUnread('private:37');
  retryable.appendIncoming('private:38', { text: 'sending was interrupted' });
  const sent = retryable.drainUnread('private:38');
  retryable.markBatchEffect('private:38', sent);

  const oldFile = path.join(sandbox, 'messages', 'private_39.json');
  fs.writeFileSync(oldFile, JSON.stringify({ chatKey: 'private:39', nextLocalId: 2, messages: [
    { id: 1, text: 'legacy completed message', processing: true, read: true }
  ] }));

  const restarted = new ChatStore();
  assert.deepEqual(restarted.recoveredChats(), ['private:37']);
  assert.equal(restarted.unreadCount('private:38'), 0);
  assert.equal(restarted.unreadCount('private:39'), 0);
  assert.deepEqual(new ChatStore().recoveredChats(), ['private:37']);
});

test('a one-time reminder remains pending until delivery is confirmed', async () => {
  const task = addTask({ chatKey: 'private:34', text: 'mock reminder', at: Date.now() - 1 });
  let result = { status: 'busy', sent: 0 };
  const runner = new ScheduledTaskRunner({ orchestrator: { async wake() { return result; } }, log() {} });
  const now = Date.now();
  await runner.tickNow(now);
  const pending = listTasks().find((entry) => entry.id === task.id);
  assert.equal(pending.enabled, true);
  assert.equal(pending.firedCount, 0);
  result = { status: 'done', sent: 1 };
  await runner.tickNow(now + 60 * 60 * 1000);
  const delivered = listTasks().find((entry) => entry.id === task.id);
  assert.equal(delivered.enabled, false);
  assert.equal(delivered.firedCount, 1);
});

test('finishing yesterday’s run cannot overwrite today’s usage', () => {
  const sessions = new SessionRegistry();
  for (const [date, tokens] of [['2026-11-26', 800], ['2026-11-25', 300]]) {
    const session = sessions.create({ chatKey: 'private:35', trigger: [] });
    session.startedAt = new Date(`${date}T12:00:00`).getTime();
    session.usage.totalTokens = tokens;
    sessions.finish(session.id, 'done');
  }
  assert.equal(sessions.todayUsage('2026-11-26').totalTokens, 800);
  assert.equal(sessions.todayUsage('2026-11-25').totalTokens, 300);
});

test('a completed run survives reload and mixed group context cannot use owner tools', async (t) => {
  let offeredTools;
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    offeredTools = JSON.parse(request.body).tools.map((tool) => tool.function.name);
    return Response.json({ choices: [{ message: { content: '' } }] });
  });
  const chat = 'group:36';
  const store = new ChatStore();
  store.appendIncoming(chat, { mid: 1, senderId: '1', text: 'owner greeting' });
  store.appendIncoming(chat, { mid: 2, senderId: '2', text: 'group greeting' });
  const orchestrator = new Orchestrator({
    store,
    memory: new MemoryStore(),
    sessions: new SessionRegistry(),
    onebot: { async getGroupInfo() { return { group_name: 'fixture' }; } }
  });
  const result = await orchestrator.wake(chat);
  assert.equal(result.status, 'noreply');
  assert.ok(!offeredTools.includes('dsh_task'));
  assert.equal(new ChatStore().unreadCount(chat), 0);
  await orchestrator.abortAll();
});

test('stopping a run aborts the model call and leaves unprocessed input recoverable', async (t) => {
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  t.mock.method(globalThis, 'fetch', async (_url, request) => new Promise((_, reject) => {
    requestStarted(request.signal);
    request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
  }));
  const chat = 'private:40';
  const store = new ChatStore();
  store.appendIncoming(chat, { mid: 1, senderId: '40', text: 'queued input' });
  const orchestrator = new Orchestrator({
    store,
    memory: new MemoryStore(),
    sessions: new SessionRegistry(),
    onebot: {}
  });
  const running = orchestrator.wake(chat);
  const signal = await started;
  await orchestrator.abortAll();
  assert.equal((await running).status, 'aborted');
  assert.equal(signal.aborted, true);
  const restarted = new ChatStore();
  assert.equal(restarted.unreadCount(chat), 1);
  assert.ok(restarted.recoveredChats().includes(chat));
});

test('the configured private owner takes precedence over the legacy identity', async (t) => {
  const ownerToolLists = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const { tools } = JSON.parse(request.body);
    if (tools) ownerToolLists.push(tools.map((tool) => tool.function.name));
    return Response.json({ choices: [{ message: { content: '' } }] });
  });
  const store = new ChatStore();
  const orchestrator = new Orchestrator({
    store,
    memory: new MemoryStore(),
    sessions: new SessionRegistry(),
    onebot: {}
  });
  for (const owner of ['1', '42']) {
    const chat = `private:${owner}`;
    store.appendIncoming(chat, { senderId: owner, text: 'hello' });
    assert.equal((await orchestrator.wake(chat)).status, 'noreply');
  }
  assert.equal(ownerToolLists.length, 2);
  assert.ok(ownerToolLists[0].includes('dsh_task'));
  assert.ok(!ownerToolLists[1].includes('dsh_task'));
  await orchestrator.abortAll();
});

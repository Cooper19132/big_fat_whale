import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setRuntimeConfig, DEFAULT_CONFIG } from '../src/config.js';
import { chatCompletion } from '../src/llm.js';

test('image fallback and body parsing share the caller cancellation', async (t) => {
  setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
  const controller = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (++calls === 1) return new Response('unsupported image', { status: 400 });
    assert.ok(options.signal);
    controller.abort(new Error('cancelled by caller'));
    options.signal.throwIfAborted();
  });
  const messages = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }];
  await assert.rejects(chatCompletion({ messages, signal: controller.signal }), /cancelled by caller/);
  assert.equal(calls, 2);
});

test('thinking switch sends thinking payload and falls back on 400', async (t) => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api.thinking = true;
  setRuntimeConfig(cfg);
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    if (bodies.length === 1) {
      return new Response('unknown field: thinking', { status: 400 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  });
  const res = await chatCompletion({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(res.message.content, 'ok');
  assert.deepEqual(bodies[0].thinking, { type: 'enabled' });
  assert.equal('thinking' in bodies[1], false);
});

test('thinking switch can be disabled via config or call override', async (t) => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.api.thinking = false;
  setRuntimeConfig(cfg);
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  });
  await chatCompletion({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal('thinking' in bodies[0], false);
  await chatCompletion({ messages: [{ role: 'user', content: 'hi' }], thinking: true });
  assert.deepEqual(bodies[1].thinking, { type: 'enabled' });
});

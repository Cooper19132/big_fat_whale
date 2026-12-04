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

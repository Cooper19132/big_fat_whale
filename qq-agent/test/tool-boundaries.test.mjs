import test from 'node:test';
import assert from 'node:assert/strict';
import { buildToolDefs, executeTool } from '../src/tools.js';
import { SendQueue } from '../src/sender.js';
import { OneBotClient } from '../src/onebot.js';

test('GPU drawing is an owner tool and private context is enforced before execution', async () => {
  assert.equal(buildToolDefs().find(({ name }) => name === 'gpu_draw').masterOnly, true);
  let executed = false;
  const result = await executeTool([{ name: 'owner', masterOnly: true, execute() { executed = true; } }],
    { isMaster: true, kind: 'group' }, 'owner', '{}');
  assert.equal(result.isError, true);
  assert.equal(executed, false);
});

test('a cancelled queued send never reaches OneBot or claims delivery', async () => {
  const calls = [];
  const sender = new SendQueue({ onebot: { sendText: (...args) => calls.push(args) }, store: { appendSelf() {} } });
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await assert.rejects(sender.sendTextBatch('group:100', ['fixture'], {
    signal: controller.signal, onAttempt: () => calls.push('attempt')
  }), /cancelled/);
  assert.deepEqual(calls, []);
});

test('OneBot image sends accept valid multi-digit reply IDs', async () => {
  const client = new OneBotClient({});
  client.sendSegments = (_kind, _id, segments) => segments;
  const segments = await client.sendImage('group', 100, 'https://example.invalid/image.png', { replyToMessageId: 12345 });
  assert.deepEqual(segments[0], { type: 'reply', data: { id: '12345' } });
});

test('model text sends quote only the selected message in the current chat', async () => {
  const defs = buildToolDefs();
  const sent = [];
  const chatKey = 'group:100';
  const ctx = {
    chatKey,
    kind: 'group',
    session: {
      trigger: [
        { mid: 101, senderId: '1', text: '@小鲸鱼 服务什么时候恢复？' },
        { mid: 102, senderId: '2', text: '明天吃火锅' }
      ],
      sent: []
    },
    store: { recent: key => key === chatKey ? [{ mid: -99 }] : [{ mid: 999 }] },
    sender: {
      async sendTextBatch(_key, messages, options) {
        sent.push(options.replyToMessageId);
        return { sent: [{ text: messages[0], messageId: 104 }], failed: [] };
      }
    },
    emit() {}
  };

  for (const [quote, expected] of [[undefined, null], [101, '101'], ['-99', '-99'], [999, null]]) {
    const result = await executeTool(defs, ctx, 'send_message', JSON.stringify({
      messages: '预计今晚恢复', replyToMessageId: quote
    }));
    assert.ok(!result.isError, result.content);
    assert.equal(sent.at(-1), expected);
  }
});

test('SDXL group image sends quote only when a known message is selected', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    ok: true, b64: 'aW1hZ2U='
  })));
  const defs = buildToolDefs();
  const sent = [];
  const ctx = {
    chatKey: 'group:100',
    kind: 'group',
    chatId: '100',
    session: {
      trigger: [{ mid: 101, senderId: '1' }, { mid: 102, senderId: '2' }],
      sent: []
    },
    store: { recent: () => [] },
    onebot: {
      async sendImageBuffer(_kind, _id, _buffer, options) {
        sent.push(options.replyToMessageId);
      }
    }
  };

  for (const [quote, expected] of [[undefined, null], [101, '101']]) {
    const result = await executeTool(defs, ctx, 'draw_sdxl', JSON.stringify({
      prompt: 'a whale', replyToMessageId: quote
    }));
    assert.ok(!result.isError, result.content);
    assert.equal(sent.at(-1), expected);
  }
});

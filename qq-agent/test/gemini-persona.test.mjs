import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_CONFIG, resolvePersona, setRuntimeConfig } from '../src/config.js';
import { buildSystemPrompt, buildUserPrompt } from '../src/prompt.js';
import { SendQueue } from '../src/sender.js';

function configure(revision) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.prompt = { engine: 'gemini', geminiRevision: revision };
  cfg.persona.roleText = '旧版全局角色正文';
  cfg.customPersonas = [{ name: '专用角色', text: '专用会话正文' }];
  cfg.personaBindings = { 'group:2': 'custom:专用角色' };
  setRuntimeConfig(cfg);
}

function render(chatKey, text) {
  const { persona } = resolvePersona(chatKey);
  return buildUserPrompt({
    chatKey, kind: 'group', chatId: chatKey.split(':')[1], persona,
    triggerEntries: [{ id: 1, mid: 123, senderId: '3', senderName: '群友', ts: Date.now(), text }],
    store: { recent: () => [], getChatMeta: () => ({}) },
    memory: { formatForPrompt: () => '' },
    runSeq: 1
  });
}

test('Gemini v4 opt-in loads the paired prompts and preserves per-chat personas', () => {
  configure('v4');
  const system = buildSystemPrompt();
  assert.match(system, /群聊已经唤醒后/);
  assert.match(system, /分别调用 send_message/);
  assert.match(system, /仅在主人私聊/);
  assert.match(system, /以当前会话提供的工具为准/);
  for (const text of ['这个梗好离谱', '这段代码报错了', '群友分别叫我']) {
    const prompt = render('group:1', text);
    assert.match(prompt, /哈基鱼是谁/);
    assert.match(prompt, /认真求助/);
    assert.ok(prompt.includes(text));
    assert.doesNotMatch(prompt, /旧版全局角色正文|【换个说法】|【写短点】|Minty/);
  }
  const bound = render('group:2', '测试绑定');
  assert.match(bound, /专用会话正文/);
  assert.doesNotMatch(bound, /哈基鱼是谁/);
});

test('existing Gemini configurations continue to render the legacy prompts', () => {
  configure(undefined);
  assert.match(buildSystemPrompt(), /【工作方式/);
  assert.match(render('group:1', '旧版测试'), /旧版全局角色正文/);
});

test('v4 short-reply examples can pass through the text sender', async () => {
  configure('v4');
  const sent = [];
  const sender = new SendQueue({
    onebot: { async sendText(_kind, _id, text) { sent.push(text); return { message_id: 1 }; } },
    store: { appendSelf() {} }
  });
  for (const text of ['真的假的', '好家伙', '笑死', '？', '草', '嗯', '6']) {
    await sender.sendTextBatch('group:1', [text]);
  }
  assert.deepEqual(sent, ['真的假的', '好家伙', '笑死', '？', '草', '嗯', '6']);
});

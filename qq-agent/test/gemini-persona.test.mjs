import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_CONFIG, resolvePersona, setRuntimeConfig } from '../src/config.js';
import { buildSystemPrompt, buildTriggerBlock, buildUserPrompt } from '../src/prompt.js';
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

test('group trigger labels accurately distinguish self vs other targets', () => {
  configure('v4');
  const ctx = { kind: 'group', selfId: '501962981', selfNickname: 'Cooper家的鱼女仆', persona: { botName: '哈基鱼' } };
  const ts = Date.now();
  const block = buildTriggerBlock([
    // 1. @别人 且正文中带了「大肥鱼」或「吗」：必须标指向别人，不得误标提到我/提问
    { id: 1, mid: 101, ts, senderId: '111', senderName: '甲', mentionIds: ['222'], mentionNames: { '222': '乙' }, text: '@乙 你看大肥鱼刚才说的对吗？' },
    // 2. 引用未解析出作者的旧消息：按指向别人处理，不误标提到我
    { id: 2, mid: 102, ts, senderId: '111', senderName: '甲', reply: { mid: '99' }, text: '大肥鱼真的假的？' },
    // 3. 合并转发正文里出现「哈基鱼」：剥离转发内容后不误标提到我
    { id: 3, mid: 103, ts, senderId: '111', senderName: '甲', text: '笑死\n[合并转发内容]\n某人：哈基鱼太好笑了' },
    // 4. 普通群聊带「呢/吗」：不再误标提问
    { id: 4, mid: 104, ts, senderId: '111', senderName: '甲', text: '我还在吃饭呢' },
    // 5. 群友互拍：不标拍一拍
    { id: 5, mid: 105, ts, senderId: '111', senderName: '（拍一拍事件）', text: '[拍一拍] 甲 拍了拍 乙（不是拍我）' },
    // 6. 真正 @我 + 问句
    { id: 6, mid: 106, ts, senderId: '111', senderName: '甲', mentionIds: ['501962981'], text: '@Cooper家的鱼女仆 在吗？' }
  ], ctx);

  const lines = block.split('\n');
  assert.match(lines[0], /@乙〔QQ 222〕/);
  assert.match(lines[0], /（指向别人，非对你）/);
  assert.doesNotMatch(lines[0], /提到我|提问|直接问我/);
  assert.match(lines[1], /（指向别人，非对你）/);
  assert.doesNotMatch(lines[1], /提到我/);
  assert.doesNotMatch(lines[2], /提到我/);
  assert.doesNotMatch(lines[5], /提问|直接问我/);
  assert.doesNotMatch(lines[6], /（拍一拍）/);
  assert.match(lines[7], /（@我\/直接问我）/);
});

test('SendQueue persists bot message mid and resolved reply metadata', async () => {
  configure('v4');
  const saved = [];
  const sender = new SendQueue({
    onebot: {
      selfId: '501962981',
      async sendText(_kind, _id, _text, _opts) { return { message_id: 9001 }; }
    },
    store: {
      findByMid(_chatKey, mid) {
        return String(mid) === '123'
          ? { mid: 123, senderId: '111', senderName: '甲', text: '原话内容', self: false }
          : null;
      },
      appendSelf(_chatKey, entry) { saved.push(entry); }
    }
  });
  await sender.sendTextBatch('group:1', ['第一句', '第二句'], { replyToMessageId: '123' });
  assert.equal(saved.length, 2);
  assert.equal(saved[0].mid, 9001);
  assert.deepEqual(saved[0].reply, { mid: '123', sender: '甲', senderId: '111', text: '原话内容' });
  assert.equal(saved[1].mid, 9001);
  assert.equal(saved[1].reply, null);
});

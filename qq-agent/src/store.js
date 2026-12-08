// 每个会话（group:xxx / private:xxx）一个不断增长的 JSON 消息存储。
// 这是新架构的核心数据结构：模型不携带对话历史，每次运行都从这里拼接"过去状态"。
//
// 条目格式：
// {
//   id:        本地递增序号（自 1 起，同群唯一，用于 UI 定位）
//   mid:       QQ 消息 id（可为负数；自己主动发送的本地记录可能没有）
//   ts:        时间戳毫秒
//   senderId:  QQ 号（自己发送的为 selfId）
//   senderName:群名片/昵称（自己发送的为 botName）
//   text:      解析后的纯文本（[图片] 等占位符已内联）
//   self:      是否是机器人自己发的
//   read:      已读状态（运行开始时批量置 true）
//   reply:     可选 { sender, text }：该消息引用/回复的对象摘要
//   media:     可选 [{ kind, url, file, faceId, summary }] 原始媒体定位信息
// }
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig } from './config.js';

const MESSAGES_DIR = path.join(DATA_DIR, 'messages');

// 🔴 消息存档一律按「**基础会话键**」读写（2026-09-15 修）。
//
// 背景（用户报告"发图 agent 取不到"）：chatKey 有两种形态——
//   · 事件入库：'private:123456789'          （基础键，来自 OneBot 事件）
//   · 会话上下文：'private:123456789:tutor'   （带身份模式后缀）
// 旧实现把 chatKey 直接当文件名，于是**同一个人的消息被写进两个文件**：
//   private_123456789.json（有图）  vs  private_123456789_tutor.json（没图）
// 学习模式下 ctx.chatKey 带 ':tutor'，工具去查后者 → 报"当前会话找不到消息"，
// 图片/表情/历史一概取不到。
//
// 修法：抽一个 canonicalChatKey()，剥掉第三段身份模式后缀，保证读写同一个文件。
// 这样无论调用方传哪种形态，看到的都是同一份完整聊天记录。
export function canonicalChatKey(chatKey) {
  const s = String(chatKey || '');
  const parts = s.split(':');
  // group:123 / private:456            → 原样
  // group:123:tutor / private:456:tutor → 去掉第三段
  if (parts.length >= 3 && parts[0] && parts[1]) return `${parts[0]}:${parts[1]}`;
  return s;
}

function chatFile(chatKey) {
  // chatKey 形如 group:123 / private:456（身份模式后缀已被剥掉）
  const safe = canonicalChatKey(chatKey).replace(/[^a-z0-9_]/gi, '_');
  return path.join(MESSAGES_DIR, `${safe}.json`);
}

function loadChat(chatKey) {
  try {
    let text = fs.readFileSync(chatFile(chatKey), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (parsed && Array.isArray(parsed.messages)) {
      // Old releases marked every completed run as processing. Only retry
      // claims created by a release that can settle a completed run.
      let recovered = false;
      for (const m of parsed.messages) {
        if (!m.processing) continue;
        if (m.claimVersion === 1) {
          m.read = false;
          if (m.effectAttempted) m.retryExhausted = true;
          else m.recoveredPending = true;
        }
        delete m.processing;
        delete m.claimVersion;
        delete m.effectAttempted;
        recovered = true;
      }
      if (recovered) {
        try { saveChat(parsed); } catch (error) {
          console.error('[store] 无法保存恢复后的消息状态:', error?.message || error);
        }
      }
      return parsed;
    }
  } catch { /* 新会话 */ }
  return { chatKey, nextLocalId: 1, messages: [] };
}

function saveChat(state) {
  fs.mkdirSync(MESSAGES_DIR, { recursive: true });
  const tmp = `${chatFile(state.chatKey)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1), 'utf8');
  fs.renameSync(tmp, chatFile(state.chatKey));
}

export class ChatStore {
  constructor(maxPerChat = 0) {
    this.maxPerChat = Math.max(0, Number(maxPerChat) || 0);
    this.chats = new Map(); // chatKey -> state
  }

  setMaxPerChat(cap) {
    this.maxPerChat = Math.max(0, Number(cap) || 0);
  }

  #state(chatKey) {
    // 统一归一到基础键：这样 'private:x:tutor' 与 'private:x' 命中同一份内存态与磁盘文件，
    // 学习模式下也能看到完整聊天记录（含图片）。详见文件头 canonicalChatKey 的说明。
    const key = canonicalChatKey(chatKey);
    if (!this.chats.has(key)) this.chats.set(key, loadChat(key));
    return this.chats.get(key);
  }

  listChats() {
    // 从磁盘文件名还原（group_123.json -> group:123），已加载的直接带上
    try {
      const files = fs.readdirSync(MESSAGES_DIR).filter((f) => /^(group|private)_\d+\.json$/.test(f));
      for (const f of files) {
        const m = /^(group|private)_(\d+)\.json$/.exec(f);
        if (m) this.#state(`${m[1]}:${m[2]}`);
      }
    } catch { /* 目录不存在 */ }
    return [...this.chats.keys()];
  }

  recoveredChats() {
    return this.listChats().filter((key) => this.#state(key).messages.some(
      (message) => message.recoveredPending && !message.read && !message.retryExhausted
    ));
  }

  getChatMeta(chatKey) {
    const st = this.#state(chatKey);
    const unread = st.messages.filter((m) => !m.read).length;
    const last = st.messages[st.messages.length - 1] || null;
    return { chatKey, total: st.messages.length, unread, lastTs: last?.ts ?? 0, lastText: last?.text ?? '' };
  }

  /** 追加一条收到的消息（未读）。返回写入的条目。 */
  appendIncoming(chatKey, { mid, ts, senderId, senderName, text, reply = null, mentionIds = null, mentionNames = null, media = [] }) {
    const st = this.#state(chatKey);
    const entry = {
      id: st.nextLocalId++,
      mid: mid ?? null,
      ts: ts || Date.now(),
      senderId: String(senderId ?? ''),
      senderName: String(senderName ?? ''),
      text: String(text ?? ''),
      self: false,
      read: false,
      reply: reply || null,
      mentionIds,
      ...(mentionNames && Object.keys(mentionNames).length ? { mentionNames } : {}),
      media: Array.isArray(media) ? media : []
    };
    st.messages.push(entry);
    this.#trim(st);
    saveChat(st);
    return entry;
  }

  /** 记录机器人自己发出的消息（已读），保留真实 mid 与引用关系供后续查表与上下文对齐。 */
  appendSelf(chatKey, { text, ts, mid = null, reply = null }) {
    const st = this.#state(chatKey);
    const entry = {
      id: st.nextLocalId++,
      mid: mid ?? null,
      ts: ts || Date.now(),
      senderId: 'self',
      senderName: '我',
      text: String(text ?? ''),
      self: true,
      read: true,
      reply: reply || null,
      media: []
    };
    st.messages.push(entry);
    this.#trim(st);
    saveChat(st);
    return entry;
  }

  /** 快照当前未读并全部置为已读（运行开始时调用）。 */
  drainUnread(chatKey) {
    const st = this.#state(chatKey);
    const unread = st.messages.filter((m) => !m.read && !m.self && !m.retryExhausted);
    if (!unread.length) return unread;
    // 触发批上限：积压成百上千条时只把最近 N 条当「本次唤醒」，
    // 更早的直接置为已读（仍留在历史里给【过去状态】用）——
    // 否则一次唤醒塞几千条，模型必然接不上话，还会把每轮成本顶穿（2026-11-24 事故）。
    const requested = Number(getConfig().store?.maxTriggerBatch ?? 60);
    const cap = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : 60;
    const fresh = unread.length > cap ? unread.slice(-cap) : unread;
    const stale = unread.length > cap ? unread.slice(0, unread.length - cap) : [];
    for (const m of stale) m.read = true;
    for (const m of fresh) {
      m.read = true;
      m.processing = true;
      m.claimVersion = 1;
      delete m.recoveredPending;
    }
    saveChat(st);
    return fresh;
  }

  markAllRead(chatKey, messageIds = null) {
    const state = this.#state(chatKey);
    const selected = messageIds && new Set(messageIds);
    let count = 0;
    for (const message of state.messages) {
      if (message.read || message.processing || (selected && !selected.has(message.id))) continue;
      message.read = true;
      delete message.retryExhausted;
      delete message.recoveredPending;
      count += 1;
    }
    if (count) saveChat(state);
    return count;
  }

  markBatchEffect(chatKey, batch) {
    const ids = new Set(batch.map(m => m.id));
    const st = this.#state(chatKey);
    let changed = false;
    for (const m of st.messages) {
      if (!ids.has(m.id) || !m.processing || m.effectAttempted) continue;
      m.effectAttempted = true;
      changed = true;
    }
    if (changed) saveChat(st);
  }

  settleBatch(chatKey, batch, { error = null, retryable = true, maxAttempts = 3 } = {}) {
    const ids = new Set(batch.map(m => m.id));
    const st = this.#state(chatKey);
    let retry = false;
    let attempts = 0;
    for (const m of st.messages) {
      if (!ids.has(m.id) || !m.processing) continue;
      const mayHaveActed = m.effectAttempted;
      delete m.processing;
      delete m.claimVersion;
      delete m.effectAttempted;
      if (!error) {
        m.read = true;
        delete m.lastError;
        delete m.retryExhausted;
      } else {
        m.read = false;
        m.retryCount = (Number(m.retryCount) || 0) + 1;
        m.lastError = String(error).slice(0, 300);
        m.retryExhausted = mayHaveActed || !retryable || m.retryCount >= maxAttempts;
        if (!m.retryExhausted) m.recoveredPending = true;
        retry ||= !m.retryExhausted;
        attempts = Math.max(attempts, m.retryCount);
      }
    }
    this.#trim(st);
    saveChat(st);
    return { retry, attempts };
  }

  resetFailed(chatKey) {
    const st = this.#state(chatKey);
    for (const m of st.messages) if (!m.read && m.retryExhausted) {
      delete m.retryExhausted;
      m.retryCount = 0;
    }
    saveChat(st);
  }

  unreadCount(chatKey) {
    const st = this.#state(chatKey);
    return st.messages.filter((m) => !m.read && !m.self && !m.retryExhausted).length;
  }

  recent(chatKey, { limit = 80, offset = 0, includeSelf = true } = {}) {
    const st = this.#state(chatKey);
    const all = includeSelf ? st.messages : st.messages.filter((m) => !m.self);
    // offset = 跳过最近 N 条（用于工具翻页）。只读，绝不能修改 st.messages！
    const start = Math.max(0, all.length - Math.max(0, Number(offset) || 0));
    return all.slice(0, start).slice(-Math.max(1, Number(limit) || 1));
  }

  findByMid(chatKey, mid) {
    const st = this.#state(chatKey);
    const target = String(mid);
    return st.messages.find((m) => String(m.mid) === target) || null;
  }

  /** 把已下载的视频本地路径写回消息（CDN 链接会过期，本地路径才长久）。 */
  markVideoLocal(chatKey, mid, localPath) {
    const st = this.#state(chatKey);
    const entry = st.messages.find((m) => String(m.mid) === String(mid));
    if (!entry) return false;
    let hit = false;
    for (const m of entry.media || []) {
      if (m.kind === 'video') { m.localPath = localPath; hit = true; }
    }
    if (hit) saveChat(st);
    return hit;
  }

  findByLocalId(chatKey, localId) {
    const st = this.#state(chatKey);
    return st.messages.find((m) => m.id === Number(localId)) || null;
  }

  /** 最近 senderId 出现过的活跃成员（带最后发言时间）。 */
  activeMembers(chatKey, limit = 10) {
    const st = this.#state(chatKey);
    const map = new Map();
    for (const m of st.messages) {
      if (m.self) continue;
      const prev = map.get(m.senderId);
      if (!prev || prev.lastTs < m.ts) {
        map.set(m.senderId, { userId: m.senderId, name: m.senderName, lastTs: m.ts, count: (prev?.count || 0) + 1 });
      } else {
        prev.count += 1;
      }
    }
    return [...map.values()].sort((a, b) => b.lastTs - a.lastTs).slice(0, Math.max(1, limit));
  }

  #trim(st) {
    if (!(this.maxPerChat > 0) || st.messages.length <= this.maxPerChat) return;
    let remove = st.messages.filter((message) => !message.processing).length - this.maxPerChat;
    if (remove <= 0) return;
    // Retain the newest self replies when possible, but do not let them fill
    // the archive. In-flight claims may temporarily exceed the retention cap.
    const sweep = (pred) => {
      st.messages = st.messages.filter((m) => {
        if (remove > 0 && !m.processing && pred(m)) { remove--; return false; }
        return true;
      });
    };
    sweep((m) => m.read && !m.self);
    if (remove > 0) sweep((m) => m.read);
    if (remove > 0) sweep(() => true);
  }
}

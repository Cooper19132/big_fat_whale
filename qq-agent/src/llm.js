// OpenAI 兼容 Chat Completions 客户端（非流式；QQ 本身不支持流式，没必要）。
// 支持工具调用、usage 统计、可自选模型 —— 这是与 DSH 解耦后的"大脑"接口。
import { getConfig } from './config.js';

function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/, '')}${path}`;
}

function authHeaders(apiKey) {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

/**
 * 单次对话请求。messages 为 OpenAI 格式；tools 为 OpenAI function 格式（可为空）。
 * 返回 { message, usage, raw }；usage 形如 { prompt_tokens, completion_tokens, total_tokens }。
 */
const IMG_PART_MIME = /^data:image\/(png|jpeg|gif|webp);base64,/i;

function hasImagePart(m) {
  return Array.isArray(m?.content) && m.content.some((p) => p && p.type === 'image_url');
}

function stripImages(messages) {
  return messages.map((m) => {
    if (!hasImagePart(m)) return m;
    const kept = m.content.filter((p) => !(p && p.type === 'image_url'));
    const text = kept.map((p) => (p.type === 'text' ? p.text : '')).join('\n').trim();
    return { ...m, content: text || '（这一轮原本只有图片，图片未能发送）' };
  });
}

export async function chatCompletion({ messages, tools = null, toolChoice = 'auto', temperature = null, thinking = null, signal = null }) {
  const cfg = getConfig().api;
  const body = {
    model: cfg.model,
    messages,
    stream: false
  };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = toolChoice;
  }
  const wantThinking = thinking === null ? Boolean(cfg.thinking) : Boolean(thinking);
  if (wantThinking) {
    body.thinking = { type: 'enabled' };
  }
  const temp = temperature === null ? (cfg.temperature ?? 0.8) : temperature;
  if (temp !== null && temp !== undefined && Number.isFinite(Number(temp))) body.temperature = Number(temp);

  const timeoutMs = Math.max(5000, Number(cfg.timeoutMs) || 180000);
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const endpoint = joinUrl(cfg.baseUrl, '/chat/completions');

  async function request(payload) {
    requestSignal.throwIfAborted();
    try {
      return await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders(cfg.apiKey) },
        body: JSON.stringify(payload),
        signal: requestSignal
      });
    } catch (error) {
      requestSignal.throwIfAborted();
      throw new Error(`模型请求失败：${error?.cause?.message ?? error?.message ?? error}`, { cause: error });
    }
  }

  async function readResponse(res, droppedImages = false) {
    const data = await res.json().catch((error) => {
      requestSignal.throwIfAborted();
      throw new Error('模型 API 返回了无法解析的 JSON', { cause: error });
    });
    requestSignal.throwIfAborted();
    const choice = data?.choices?.[0];
    if (!choice) throw new Error(`模型 API 响应缺少 choices：${JSON.stringify(data).slice(0, 300)}`);
    return {
      message: choice.message ?? {},
      finishReason: choice.finish_reason ?? null,
      usage: data.usage ?? null,
      model: data.model ?? cfg.model,
      raw: data,
      ...(droppedImages ? { droppedImages: true } : {})
    };
  }

  try {
    const res = await request(body);
    if (res.ok) return await readResponse(res);
    const errorText = await res.text();
    const thinkingTrouble = res.status === 400
      && body.thinking
      && /thinking|unknown field|unrecognized|extra_forbidden|additional properties/i.test(errorText);
    if (thinkingTrouble) {
      const { thinking: _dropped, ...withoutThinking } = body;
      const retry = await request(withoutThinking);
      if (retry.ok) return await readResponse(retry);
      await retry.body?.cancel();
    }
    const imgTrouble = res.status === 400
      && /unsupported image|invalid image|image format/i.test(errorText)
      && messages.some(hasImagePart);
    if (imgTrouble) {
      const retry = await request({ ...body, messages: stripImages(messages) });
      if (retry.ok) return await readResponse(retry, true);
      await retry.body?.cancel();
    }
    throw new Error(`模型 API HTTP ${res.status}：${errorText.slice(0, 500)}`);
  } catch (error) {
    if (timeout.aborted && requestSignal.reason === timeout.reason) {
      throw new Error(`模型请求超时（${timeoutMs}ms）`, { cause: error });
    }
    throw error;
  }
}

/** 获取模型列表（GET /models）。返回 [{ id }]；失败抛错。 */
export async function listModels() {
  const cfg = getConfig().api;
  const res = await fetch(joinUrl(cfg.baseUrl, '/models'), {
    headers: authHeaders(cfg.apiKey),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`获取模型列表失败：HTTP ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
  return list.map((m) => ({ id: String(m.id ?? m.model ?? m) })).filter((m) => m.id);
}

/** 累加 usage。 */
export function addUsage(target, usage) {
  if (!usage) return target;
  target.promptTokens += Number(usage.prompt_tokens) || 0;
  target.completionTokens += Number(usage.completion_tokens) || 0;
  target.totalTokens += Number(usage.total_tokens) || (Number(usage.prompt_tokens) || 0) + (Number(usage.completion_tokens) || 0);
  return target;
}

export function emptyUsage() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 };
}

/** 按配置单价折算成本（元）。 */
export function estimateCost(usage) {
  const cfg = getConfig().api;
  const cost = (usage.promptTokens / 1e6) * (Number(cfg.priceInputPerM) || 0)
    + (usage.completionTokens / 1e6) * (Number(cfg.priceOutputPerM) || 0);
  return Math.round(cost * 1e4) / 1e4;
}

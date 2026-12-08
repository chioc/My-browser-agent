// OpenAI 実装：Responses API の単発呼び出し。store: false。会話 ID・過去履歴は送らない。
// モデル識別子はコードに固定せず OPENAI_MODEL から受け取る。
import { AIError } from './errors.js';
import { ANSWER_SCHEMA_FOR } from './prompt.js';

export const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';

export function buildRequestBody(model, payload) {
  return {
    model,
    store: false,
    instructions: payload.instructions,
    input: payload.input,
    text: {
      format: {
        type: 'json_schema',
        name: 'next_step_answer',
        strict: true,
        schema: ANSWER_SCHEMA_FOR(payload.labels),
      },
    },
    max_output_tokens: 2000,
  };
}

function extractOutputText(json) {
  if (typeof json.output_text === 'string') return json.output_text;
  for (const item of Array.isArray(json.output) ? json.output : []) {
    if (item.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const c of item.content) {
      if (c.type === 'output_text' && typeof c.text === 'string') return c.text;
    }
  }
  return null;
}

export function createOpenAIProvider({ apiKey, model, timeoutMs = 30000, fetchImpl = globalThis.fetch, url = OPENAI_RESPONSES_URL }) {
  return {
    name: 'openai',
    configured: Boolean(apiKey && model),
    async generate(payload) {
      if (!apiKey || !model) throw new AIError('NOT_CONFIGURED');
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(buildRequestBody(model, payload)),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw new AIError('TIMEOUT');
        throw new AIError('OFFLINE');
      }
      if (!res.ok) {
        // 生のエラー本文はキーの一部などを含み得るので表示しない
        await res.body?.cancel?.().catch(() => {});
        throw new AIError('API_ERROR', { httpStatus: res.status });
      }
      let json;
      try {
        json = await res.json();
      } catch (err) {
        if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw new AIError('TIMEOUT');
        throw new AIError('BAD_RESPONSE');
      }
      if (json.status && json.status !== 'completed') throw new AIError('BAD_RESPONSE');
      const text = extractOutputText(json);
      if (!text) throw new AIError('BAD_RESPONSE');
      try {
        return JSON.parse(text);
      } catch {
        throw new AIError('BAD_RESPONSE');
      }
    },
  };
}

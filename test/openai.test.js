// OpenAI 実装の単体テスト（偽の fetch を使い、実 API には接続しない）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenAIProvider, OPENAI_RESPONSES_URL } from '../src/ai/openai.js';
import { buildPayload } from '../src/ai/prompt.js';

const payload = buildPayload('次は？', ['抜粋1', '抜粋2']);

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts, body: JSON.parse(opts.body) });
    return handler(url, opts);
  };
  fn.calls = calls;
  return fn;
}

const okResponse = (obj) =>
  new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(obj) }] }] }), { status: 200 });

test('Responses API に store:false・単発で送り、モデルは設定値を使う', async () => {
  const f = fakeFetch(() => okResponse({ summary: 's', next_steps: ['n'], unknowns: [], sources: ['A'] }));
  const p = createOpenAIProvider({ apiKey: 'sk-fake', model: 'my-configured-model', fetchImpl: f });
  const out = await p.generate(payload);
  assert.deepEqual(out.sources, ['A']);
  assert.equal(f.calls.length, 1);
  const { url, opts, body } = f.calls[0];
  assert.equal(url, OPENAI_RESPONSES_URL);
  assert.equal(opts.headers.Authorization, 'Bearer sk-fake');
  assert.equal(body.store, false);
  assert.equal(body.model, 'my-configured-model');
  assert.equal(body.instructions, payload.instructions);
  assert.equal(body.input, payload.input);
  assert.equal(body.previous_response_id, undefined);
  assert.equal(body.conversation, undefined);
  assert.equal(body.text.format.type, 'json_schema');
  assert.deepEqual(body.text.format.schema.properties.sources.items.enum, ['A', 'B']);
});

test('未設定・オフライン・API エラー・タイムアウト・不正応答を区別する', async () => {
  await assert.rejects(createOpenAIProvider({ apiKey: '', model: 'm' }).generate(payload), { code: 'NOT_CONFIGURED' });
  await assert.rejects(createOpenAIProvider({ apiKey: 'k', model: '' }).generate(payload), { code: 'NOT_CONFIGURED' });

  const offline = fakeFetch(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(createOpenAIProvider({ apiKey: 'k', model: 'm', fetchImpl: offline }).generate(payload), { code: 'OFFLINE' });

  const e401 = fakeFetch(() => new Response('{"error":{"message":"Incorrect API key provided: sk-fa***"}}', { status: 401 }));
  await assert.rejects(createOpenAIProvider({ apiKey: 'k', model: 'm', fetchImpl: e401 }).generate(payload), (err) => {
    assert.equal(err.code, 'API_ERROR');
    assert.equal(err.retryable, false);
    assert.ok(!err.message.includes('sk-'));
    return true;
  });
  const e429 = fakeFetch(() => new Response('{}', { status: 429 }));
  await assert.rejects(createOpenAIProvider({ apiKey: 'k', model: 'm', fetchImpl: e429 }).generate(payload), (err) => err.code === 'API_ERROR' && err.retryable);

  // AbortSignal.timeout のタイマーは unref されるため、待つ間イベントループを保持する
  const hang = (_u, opts) =>
    new Promise((_, rej) => {
      const keep = setTimeout(() => {}, 5000);
      opts.signal.addEventListener('abort', () => {
        clearTimeout(keep);
        rej(opts.signal.reason);
      });
    });
  await assert.rejects(createOpenAIProvider({ apiKey: 'k', model: 'm', timeoutMs: 50, fetchImpl: hang }).generate(payload), { code: 'TIMEOUT' });

  const bad = fakeFetch(() => new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'not json' }] }] }), { status: 200 }));
  await assert.rejects(createOpenAIProvider({ apiKey: 'k', model: 'm', fetchImpl: bad }).generate(payload), { code: 'BAD_RESPONSE' });
  const incomplete = fakeFetch(() => new Response(JSON.stringify({ status: 'incomplete', output: [] }), { status: 200 }));
  await assert.rejects(createOpenAIProvider({ apiKey: 'k', model: 'm', fetchImpl: incomplete }).generate(payload), { code: 'BAD_RESPONSE' });
});

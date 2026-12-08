// HTTP サーバー。127.0.0.1 のみ・同一オリジン・CSRF トークン必須。
// 質問・メモ本文・回答・API キーはログに出さない。
import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNotesStore, StorageError, ValidationError, ID_RE, summarize } from './notes-store.js';
import { createConfirmationStore } from './ai/confirmations.js';
import { AIError } from './ai/errors.js';
import { AI_LIMITS, buildPayload, cpLen, normalizeAnswer } from './ai/prompt.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/character.svg': ['character.svg', 'image/svg+xml'],
};
const MAX_BODY = 64 * 1024;

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

class HttpError extends Error {
  constructor(status, code, message, hint) {
    super(message);
    this.status = status;
    this.code = code;
    this.hint = hint;
  }
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type });
  res.end(data);
}

function sendError(res, err) {
  if (err instanceof HttpError) return send(res, err.status, { error: { code: err.code, message: err.message, hint: err.hint } });
  if (err instanceof ValidationError) return send(res, 400, { error: { code: err.code, message: err.message } });
  if (err instanceof StorageError) return send(res, 503, { error: { code: err.code, message: err.message, hint: err.hint } });
  console.error('内部エラー:', err && err.name); // 内容（質問・本文）は出さない
  return send(res, 500, { error: { code: 'INTERNAL', message: 'アプリ内部でエラーが発生しました。', hint: 'アプリを再起動してから、もう一度操作してください。' } });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'TOO_LARGE', '送信データが大きすぎます。'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new HttpError(400, 'BAD_JSON', 'リクエストの形式が正しくありません。'));
      }
    });
    req.on('error', reject);
  });
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new AIError('TIMEOUT')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * @param {object} opts
 * @param {string} opts.memoDir
 * @param {object} opts.aiProvider  mock または openai の実装
 * @param {number} [opts.aiTimeoutMs]
 */
export function createApp({ memoDir, aiProvider, aiTimeoutMs = 30000, confirmTtlMs }) {
  const store = createNotesStore(memoDir);
  const confirmations = createConfirmationStore({ ttlMs: confirmTtlMs });
  const csrfToken = crypto.randomBytes(32).toString('hex');
  const files = {};
  for (const [route, [name, type]] of Object.entries(STATIC_FILES)) {
    let content = readFileSync(path.join(PUBLIC_DIR, name));
    if (name === 'index.html') content = Buffer.from(content.toString('utf8').replace('__CSRF_TOKEN__', csrfToken));
    files[route] = { content, type };
  }

  const isMock = aiProvider.name === 'mock';
  const modeLabel = isMock ? 'デモ（外部送信なし）' : aiProvider.configured ? 'OpenAI 接続' : 'OpenAI 接続（未設定・送信できません）';

  let server;
  function allowedHosts() {
    const port = server.address().port;
    return [`127.0.0.1:${port}`, `localhost:${port}`];
  }

  function checkRequest(req) {
    const hosts = allowedHosts();
    const host = String(req.headers.host || '').toLowerCase();
    if (!hosts.includes(host)) throw new HttpError(403, 'BAD_HOST', '許可されていないホスト名です。');
    const site = req.headers['sec-fetch-site'];
    if (site && !['same-origin', 'none'].includes(site)) throw new HttpError(403, 'CROSS_SITE', '外部サイトからの要求は受け付けません。');
    if (req.method === 'GET' || req.method === 'HEAD') return;
    if (req.method !== 'POST') throw new HttpError(405, 'METHOD', 'このメソッドは使えません。');
    const origin = String(req.headers.origin || '').toLowerCase();
    if (!hosts.map((h) => `http://${h}`).includes(origin)) throw new HttpError(403, 'BAD_ORIGIN', '外部オリジンからの更新は受け付けません。');
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json'))
      throw new HttpError(415, 'BAD_TYPE', 'JSON で送信してください。');
    if (!safeEqual(req.headers['x-csrf-token'] || '', csrfToken))
      throw new HttpError(403, 'BAD_CSRF', '確認用トークンが一致しません。', 'ページを再読み込みしてから、もう一度操作してください。');
  }

  async function prepareAi(body) {
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    const items = Array.isArray(body.items) ? body.items : [];
    if (!question) throw new ValidationError('質問を入力してください。');
    if (cpLen(question) > AI_LIMITS.question) throw new ValidationError(`質問は ${AI_LIMITS.question} 文字までです。`);
    if (items.length < 1) throw new ValidationError('対象のメモを 1 件以上選んでください。');
    if (items.length > AI_LIMITS.maxNotes) throw new ValidationError(`対象のメモは ${AI_LIMITS.maxNotes} 件までです。`);
    const seen = new Set();
    const excerpts = [];
    const sources = [];
    for (const it of items) {
      const noteId = it && it.noteId;
      const excerpt = typeof it?.excerpt === 'string' ? it.excerpt.replace(/\r\n/g, '\n').trim() : '';
      if (typeof noteId !== 'string' || !ID_RE.test(noteId) || seen.has(noteId)) throw new ValidationError('対象のメモの指定が正しくありません。');
      seen.add(noteId);
      if (!excerpt) throw new ValidationError('抜粋が空のメモがあります。除外するか、抜粋を入力してください。');
      if (cpLen(excerpt) > AI_LIMITS.excerpt) throw new ValidationError(`抜粋は 1 件 ${AI_LIMITS.excerpt} 文字までです。`);
      const note = await store.get(noteId);
      if (!note) throw new ValidationError('対象のメモが見つかりません。');
      excerpts.push(excerpt);
      sources.push({ noteId, title: note.title });
    }
    const payload = buildPayload(question, excerpts);
    // 出典の記号とローカルのメモ ID の対応はサーバー内にだけ置く
    const mapping = Object.fromEntries(payload.labels.map((l, i) => [l, sources[i]]));
    const { id, expiresAt } = confirmations.create({ payload, mapping });
    return {
      confirmId: id,
      expiresAt: new Date(expiresAt).toISOString(),
      destination: isMock ? 'mock（このパソコン内・外部送信なし）' : 'OpenAI API（Responses API・store: false）',
      preview: { instructions: payload.instructions, input: payload.input },
      sources: payload.labels.map((l) => ({ label: l, noteId: mapping[l].noteId, title: mapping[l].title })),
    };
  }

  async function sendAi(body) {
    const entry = confirmations.take(body.confirmId);
    if (!entry) throw new HttpError(409, 'CONFIRM_INVALID', '送信確認が無効か期限切れです（送信はしていません）。', '「送信内容を確認」からやり直してください。');
    const { payload, mapping } = entry;
    try {
      const raw = await withTimeout(aiProvider.generate({ instructions: payload.instructions, input: payload.input, labels: payload.labels }), aiTimeoutMs);
      const answer = normalizeAnswer(raw, payload.labels);
      if (!answer) throw new AIError('BAD_RESPONSE');
      return {
        answer: {
          summary: answer.summary,
          nextSteps: answer.nextSteps,
          unknowns: answer.unknowns,
          sources: answer.sources.map((l) => ({ label: l, noteId: mapping[l].noteId, title: mapping[l].title })),
        },
      };
    } catch (err) {
      const e = err instanceof AIError ? err : new AIError('BAD_RESPONSE');
      const out = { error: { code: e.code, message: e.message, hint: e.hint } };
      if (e.retryable) {
        // 再送はユーザーが押したときだけ。押されたら同じ内容を一度だけ送る。
        out.error.retryConfirmId = confirmations.create({ payload, mapping }).id;
      }
      throw Object.assign(new HttpError(e.status, e.code, e.message, e.hint), { extra: out });
    }
  }

  async function route(req, res) {
    checkRequest(req);
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;

    if (req.method === 'GET' && files[p]) return send(res, 200, files[p].content, files[p].type);

    if (req.method === 'GET' && p === '/api/status') {
      let storage = { ok: true };
      try {
        await store.check();
      } catch (err) {
        storage = { ok: false, code: err.code, message: err.message, hint: err.hint };
      }
      return send(res, 200, { mode: aiProvider.name, configured: aiProvider.configured, modeLabel, storage, limits: AI_LIMITS });
    }
    if (req.method === 'GET' && p === '/api/notes/recent') {
      return send(res, 200, { notes: (await store.recent(3)).map(summarize) });
    }
    if (req.method === 'GET' && p === '/api/notes/search') {
      const q = (url.searchParams.get('q') || '').slice(0, 200);
      if (!q.trim()) throw new ValidationError('検索語を入力してください。');
      return send(res, 200, { notes: (await store.search(q, 10)).map(summarize) });
    }
    if (req.method === 'GET' && p.startsWith('/api/notes/')) {
      const id = p.slice('/api/notes/'.length);
      if (!ID_RE.test(id)) throw new HttpError(400, 'BAD_ID', 'メモの指定が正しくありません。');
      const note = await store.get(id);
      if (!note) throw new HttpError(404, 'NOT_FOUND', 'メモが見つかりません。');
      return send(res, 200, { note });
    }
    if (req.method === 'POST' && p === '/api/notes') {
      const body = await readJson(req);
      const note = await store.create(body);
      return send(res, 201, { note: summarize(note) });
    }
    if (req.method === 'POST' && p === '/api/ai/prepare') return send(res, 200, await prepareAi(await readJson(req)));
    if (req.method === 'POST' && p === '/api/ai/send') return send(res, 200, await sendAi(await readJson(req)));
    if (req.method === 'POST' && p === '/api/ai/cancel') {
      const body = await readJson(req);
      confirmations.cancel(body.confirmId);
      return send(res, 200, { cancelled: true });
    }
    throw new HttpError(404, 'NOT_FOUND', '見つかりません。');
  }

  server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      if (res.headersSent) return res.destroy();
      if (err && err.extra) return send(res, err.status, err.extra);
      sendError(res, err);
    });
  });

  return { server, store, confirmations, csrfToken, aiProvider };
}

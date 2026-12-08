// 受け入れテスト T01〜T08（API レベル）。画面レベルの確認は e2e.test.js。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeMemoDir, cleanupTempDirs, startApp, listNoteFiles, NOTE1, NOTE2, NOTE3 } from './helpers.js';
import { createMockProvider } from '../src/ai/mock.js';
import { createOpenAIProvider } from '../src/ai/openai.js';

after(cleanupTempDirs);

// 外部への通信を数える（127.0.0.1 以外への fetch はすべて記録）
const outbound = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) => {
  const u = new URL(typeof url === 'string' ? url : url.url);
  if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') outbound.push(u.href);
  return realFetch(url, opts);
};

test('T01 キーなし・mock で起動し、日本語パネルとメモ機能が使える（外部送信なし）', async () => {
  const saved = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  const memoDir = await makeMemoDir();
  const t = await startApp({ memoDir });
  try {
    const res = await fetch(t.base + '/');
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /lang="ja"/);
    assert.match(html, /前回の続き/);
    assert.match(html, /id="character"/);
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    const st = await t.get('/api/status');
    assert.equal(st.json.mode, 'mock');
    assert.equal(st.json.modeLabel, 'デモ（外部送信なし）');
    const recent = await t.get('/api/notes/recent');
    assert.equal(recent.status, 200);
    // 登録日時の新しい順に最大 3 件
    assert.deepEqual(recent.json.notes.map((n) => n.id), [NOTE3, NOTE2, NOTE1]);
    const created = await t.post('/api/notes', { title: '新しいメモ', body: '本文', tags: 'a' });
    assert.equal(created.status, 201);
    const recent2 = await t.get('/api/notes/recent');
    assert.equal(recent2.json.notes.length, 3);
    assert.equal(recent2.json.notes[0].title, '新しいメモ');
    assert.deepEqual(outbound, [], '外部への通信が発生した');
  } finally {
    await t.close();
    if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
  }
});

test('T02 日本語メモを保存し、再起動後も同じ内容が読める', async () => {
  const memoDir = await makeMemoDir({ seed: false });
  let t = await startApp({ memoDir });
  const body = '日本語の本文です。全角ＡＢＣと半角abc。\n\n次にやること: はんだ付けの練習';
  const r = await t.post('/api/notes', { title: 'はんだ付けメモ', body, tags: '工作, はんだ' });
  assert.equal(r.status, 201);
  const id = r.json.note.id;
  await t.close();

  const files = await listNoteFiles(memoDir);
  assert.deepEqual(files, [`${id}.md`]);
  const raw = await fs.readFile(path.join(memoDir, 'notes', `${id}.md`), 'utf8');
  assert.match(raw, new RegExp(`^---\\nid: ${id}\\ntitle: はんだ付けメモ\\ncreated: \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z\\ntags: 工作, はんだ\\n---\\n`));
  assert.ok(raw.includes(body));

  t = await startApp({ memoDir }); // 再起動
  try {
    const g = await t.get(`/api/notes/${id}`);
    assert.equal(g.status, 200);
    assert.equal(g.json.note.title, 'はんだ付けメモ');
    assert.equal(g.json.note.body, body);
    assert.deepEqual(g.json.note.tags, ['工作', 'はんだ']);
  } finally {
    await t.close();
  }
});

test('T03 「lilac LED」で 1 件目だけ、該当なしは空結果', async () => {
  const memoDir = await makeMemoDir();
  const t = await startApp({ memoDir });
  try {
    const a = await t.get('/api/notes/search?q=' + encodeURIComponent('lilac LED'));
    assert.equal(a.status, 200);
    assert.deepEqual(a.json.notes.map((n) => n.id), [NOTE1]);
    // 全角・大文字でも同じ結果（正規化）
    const b = await t.get('/api/notes/search?q=' + encodeURIComponent('ＬＩＬＡＣ　ｌｅｄ'));
    assert.deepEqual(b.json.notes.map((n) => n.id), [NOTE1]);
    // タグでも当たる
    const c = await t.get('/api/notes/search?q=' + encodeURIComponent('シミュレーション'));
    assert.deepEqual(c.json.notes.map((n) => n.id), [NOTE2]);
    const none = await t.get('/api/notes/search?q=' + encodeURIComponent('存在しない語ぴよぴよ'));
    assert.equal(none.status, 200); // エラーではなく空結果
    assert.deepEqual(none.json.notes, []);
    // 一時ファイルは検索対象外
    await fs.writeFile(path.join(memoDir, 'notes', '.tmp-x.partial'), '---\nid: x\ntitle: lilac LED 一時\ncreated: 2026-12-09T00:00:00Z\ntags: \n---\n');
    const d = await t.get('/api/notes/search?q=' + encodeURIComponent('lilac LED'));
    assert.deepEqual(d.json.notes.map((n) => n.id), [NOTE1]);
  } finally {
    await t.close();
  }
});

test('T04 確認・中止では呼び出しゼロ、承認後 1 回のみ、送信内容はプレビューと一致', async () => {
  const memoDir = await makeMemoDir();
  const mock = createMockProvider();
  const t = await startApp({ memoDir, aiProvider: mock });
  try {
    const n1 = (await t.get(`/api/notes/${NOTE1}`)).json.note;
    const excerpt = n1.body;

    // 1. プレビュー → 中止
    const p1 = await t.post('/api/ai/prepare', { question: '次は何を確かめる？', items: [{ noteId: NOTE1, excerpt }] });
    assert.equal(p1.status, 200);
    assert.equal(mock.calls.length, 0, '確認だけで呼び出された');
    await t.post('/api/ai/cancel', { confirmId: p1.json.confirmId });
    const afterCancel = await t.post('/api/ai/send', { confirmId: p1.json.confirmId });
    assert.equal(afterCancel.status, 409);
    assert.equal(mock.calls.length, 0, '中止後に呼び出された');

    // 2. 内容を変えて確認し直す（古い確認 ID は使わない）
    const p2 = await t.post('/api/ai/prepare', { question: 'LED 教材で次に確かめることは？', items: [{ noteId: NOTE1, excerpt: excerpt.replace('LiLaC の ', '') }] });
    assert.equal(p2.status, 200);
    assert.equal(mock.calls.length, 0);

    // 3. 承認して送信 → 1 回だけ
    const s = await t.post('/api/ai/send', { confirmId: p2.json.confirmId });
    assert.equal(s.status, 200);
    assert.equal(mock.calls.length, 1);
    assert.deepEqual(mock.calls[0], p2.json.preview, 'mock が受け取った内容がプレビューと一致しない');

    // 同じ確認 ID では二度送れない
    const again = await t.post('/api/ai/send', { confirmId: p2.json.confirmId });
    assert.equal(again.status, 409);
    assert.equal(mock.calls.length, 1);

    // 2・3 件目、ファイルパス、ID、タグは含まない
    const sent = JSON.stringify(mock.calls[0]);
    for (const forbidden of ['未選択のしるし-912', '送電', '導線', '部品メモ', NOTE1, NOTE2, NOTE3, '.md', memoDir, 'notes', '電子工作']) {
      assert.ok(!sent.includes(forbidden), `送信内容に「${forbidden}」が含まれている`);
    }
    // 回答の形
    const a = s.json.answer;
    assert.ok(a.summary);
    assert.ok(a.nextSteps.length >= 1 && a.nextSteps.length <= 2);
    assert.match(a.nextSteps[0], /光センサを覆ったときに点灯し、外すと消えるか確かめる/);
  } finally {
    await t.close();
  }
});

test('T04b 入力の上限と必須チェック', async () => {
  const memoDir = await makeMemoDir();
  const mock = createMockProvider();
  const t = await startApp({ memoDir, aiProvider: mock });
  try {
    const item = { noteId: NOTE1, excerpt: 'x' };
    assert.equal((await t.post('/api/ai/prepare', { question: 'q', items: [] })).status, 400);
    assert.equal((await t.post('/api/ai/prepare', { question: 'あ'.repeat(501), items: [item] })).status, 400);
    assert.equal((await t.post('/api/ai/prepare', { question: 'q', items: [{ noteId: NOTE1, excerpt: 'あ'.repeat(801) }] })).status, 400);
    assert.equal((await t.post('/api/ai/prepare', { question: 'あ'.repeat(500), items: [{ noteId: NOTE1, excerpt: 'あ'.repeat(800) }] })).status, 200);
    const four = [NOTE1, NOTE2, NOTE3, '0b9d7a52-3c1e-4f0a-9d61-1a2b3c4d5e04'].map((noteId) => ({ noteId, excerpt: 'x' }));
    assert.equal((await t.post('/api/ai/prepare', { question: 'q', items: four })).status, 400);
    assert.equal((await t.post('/api/ai/prepare', { question: 'q', items: [{ noteId: '../../etc/passwd', excerpt: 'x' }] })).status, 400);
    assert.equal(mock.calls.length, 0);
  } finally {
    await t.close();
  }
});

test('T05 出典リンクで元のメモを開ける。架空の出典は出さず、ファイルも増えない', async () => {
  const memoDir = await makeMemoDir();
  const mock = createMockProvider({ scenario: 'bogus_source' });
  const t = await startApp({ memoDir, aiProvider: mock });
  try {
    const before = await listNoteFiles(memoDir);
    const n1 = (await t.get(`/api/notes/${NOTE1}`)).json.note;
    const p = await t.post('/api/ai/prepare', { question: '次は？', items: [{ noteId: NOTE1, excerpt: n1.body }] });
    const s = await t.post('/api/ai/send', { confirmId: p.json.confirmId });
    assert.equal(s.status, 200);
    // mock は Z・D という存在しない出典を返すが、表示されない
    assert.deepEqual(s.json.answer.sources, [{ label: 'A', noteId: NOTE1, title: 'LiLaC・LED教材' }]);
    const opened = await t.get(`/api/notes/${s.json.answer.sources[0].noteId}`);
    assert.equal(opened.status, 200);
    assert.equal(opened.json.note.body, n1.body);
    assert.deepEqual(await listNoteFiles(memoDir), before, '回答が自動保存された');
  } finally {
    await t.close();
  }
});

test('T05b 判断材料がないときは「メモからは確認できない」', async () => {
  const memoDir = await makeMemoDir();
  const t = await startApp({ memoDir });
  try {
    const p = await t.post('/api/ai/prepare', { question: '次は？', items: [{ noteId: NOTE3, excerpt: '手持ちの部品の一覧だけ' }] });
    const s = await t.post('/api/ai/send', { confirmId: p.json.confirmId });
    assert.deepEqual(s.json.answer.nextSteps, []);
    assert.ok(s.json.answer.unknowns.includes('メモからは確認できない'));
    assert.deepEqual(s.json.answer.sources, []);
  } finally {
    await t.close();
  }
});

test('T06 保存先が使えないと理由を表示し、別フォルダーへ黙って保存しない', async () => {
  const parent = await makeMemoDir({ seed: false });
  const missing = path.join(parent, 'nas-disconnected');
  const t = await startApp({ memoDir: missing });
  try {
    const r = await t.post('/api/notes', { title: 't', body: 'b' });
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, 'STORAGE_UNAVAILABLE');
    assert.ok(r.json.error.message && r.json.error.hint);
    assert.ok(!r.text.includes(parent), '応答にパスが含まれている');
    // どこにも作られていない
    assert.deepEqual(await fs.readdir(parent), []);
    // 一覧・検索も「保存先エラー」として区別される（空結果ではない）
    assert.equal((await t.get('/api/notes/recent')).status, 503);
    assert.equal((await t.get('/api/notes/search?q=a')).status, 503);
    assert.equal((await t.get('/api/status')).json.storage.ok, false);
    // 復旧後に再試行できる
    await fs.mkdir(missing);
    assert.equal((await t.post('/api/notes', { title: 't', body: 'b' })).status, 201);
  } finally {
    await t.close();
  }

  // MEMO_DIR がファイルの場合
  const fileAsDir = path.join(parent, 'not-a-dir');
  await fs.writeFile(fileAsDir, 'x');
  const t2 = await startApp({ memoDir: fileAsDir });
  try {
    const r = await t2.post('/api/notes', { title: 't', body: 'b' });
    assert.equal(r.status, 503);
  } finally {
    await t2.close();
  }

  // 書き込み権限なし（root で実行すると権限が効かないため、その場合は省略）
  if (process.getuid && process.getuid() !== 0) {
    const ro = await makeMemoDir();
    await fs.chmod(path.join(ro, 'notes'), 0o555);
    const t3 = await startApp({ memoDir: ro });
    try {
      const r = await t3.post('/api/notes', { title: 't', body: 'b' });
      assert.equal(r.status, 503);
      assert.equal(r.json.error.code, 'STORAGE_WRITE_DENIED');
    } finally {
      await t3.close();
      await fs.chmod(path.join(ro, 'notes'), 0o755);
    }
  }
});

test('T07 タイムアウト後に手動で再試行でき、勝手に再送せず、秘密情報を表示しない', async () => {
  const memoDir = await makeMemoDir();
  const mock = createMockProvider({ scenario: 'timeout' });
  const t = await startApp({ memoDir, aiProvider: mock, aiTimeoutMs: 200 });
  try {
    const p = await t.post('/api/ai/prepare', { question: '次は？', items: [{ noteId: NOTE1, excerpt: 'LED 教材\n次回は「光センサを確かめる」' }] });
    const s = await t.post('/api/ai/send', { confirmId: p.json.confirmId });
    assert.equal(s.status, 504);
    assert.equal(s.json.error.code, 'TIMEOUT');
    assert.ok(s.json.error.retryConfirmId);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(mock.calls.length, 1, '自動で再送された');
    // 利用者が「もう一度送る」を押す
    mock.scenario = 'normal';
    const retry = await t.post('/api/ai/send', { confirmId: s.json.error.retryConfirmId });
    assert.equal(retry.status, 200);
    assert.equal(mock.calls.length, 2);
    assert.deepEqual(mock.calls[1], mock.calls[0], '再試行で内容が変わった');
    const retry2 = await t.post('/api/ai/send', { confirmId: s.json.error.retryConfirmId });
    assert.equal(retry2.status, 409);
    assert.equal(mock.calls.length, 2);
  } finally {
    await t.close();
  }

  // OpenAI 実装でも：偽の API キーが応答に出ない（外部には接続しない偽 fetch を使用）
  const fakeKey = 'sk-test-THIS-IS-A-FAKE-SECRET';
  let calls = 0;
  const hanging = (_url, opts) => {
    calls++;
    return new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)));
  };
  const openai = createOpenAIProvider({ apiKey: fakeKey, model: 'test-model', timeoutMs: 150, fetchImpl: hanging });
  const t2 = await startApp({ memoDir, aiProvider: openai, aiTimeoutMs: 5000 });
  try {
    const st = await t2.get('/api/status');
    assert.ok(!JSON.stringify(st.json).includes(fakeKey));
    assert.equal(st.json.modeLabel, 'OpenAI 接続');
    const p = await t2.post('/api/ai/prepare', { question: '次は？', items: [{ noteId: NOTE1, excerpt: 'x' }] });
    const s = await t2.post('/api/ai/send', { confirmId: p.json.confirmId });
    assert.equal(s.status, 504);
    assert.equal(s.json.error.code, 'TIMEOUT');
    assert.ok(!s.text.includes(fakeKey) && !s.text.includes('sk-'));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(calls, 1);
  } finally {
    await t2.close();
  }
});

test('T08 フォルダー外を読まず、外部オリジンからの更新を拒否し、HTML はテキストのまま', async () => {
  const memoDir = await makeMemoDir();
  const outsideDir = await makeMemoDir({ seed: false });
  const secretFile = path.join(outsideDir, 'secret.md');
  await fs.writeFile(secretFile, '---\nid: x\ntitle: OUTSIDE-SECRET\ncreated: 2026-12-10T00:00:00Z\ntags: \n---\nOUTSIDE-SECRET');
  // notes 内にフォルダー外を指すリンク（UUID 名）を置く
  const linkId = '0b9d7a52-3c1e-4f0a-9d61-1a2b3c4d5eff';
  await fs.symlink(secretFile, path.join(memoDir, 'notes', `${linkId}.md`));

  const t = await startApp({ memoDir });
  try {
    // フォルダー外参照
    assert.equal((await t.get(`/api/notes/${linkId}`)).status, 404);
    const s = await t.get('/api/notes/search?q=OUTSIDE-SECRET');
    assert.deepEqual(s.json.notes, []);
    const recent = await t.get('/api/notes/recent');
    assert.ok(!JSON.stringify(recent.json).includes('OUTSIDE-SECRET'));
    for (const p of ['/api/notes/..%2F..%2Fetc%2Fpasswd', '/api/notes/%2e%2e%2fsecret', '/api/notes/C:%5CWindows%5Cwin.ini', '/api/notes/../../etc/passwd', '/etc/passwd', '/../server.js', '/src/app.js']) {
      const r = await fetch(t.base + p);
      assert.ok([400, 404].includes(r.status), `${p} が ${r.status}`);
    }
    // パスを渡しても無視される（ファイル名はサーバーが決める）
    const c = await t.post('/api/notes', { title: 'x', body: 'y', path: '../../evil.md', id: '../evil' });
    assert.equal(c.status, 201);
    assert.ok(!(await fs.readdir(path.dirname(memoDir))).includes('evil.md'));

    // 外部オリジン・CSRF・Host
    const before = await listNoteFiles(memoDir);
    const bad = [
      { Origin: 'http://evil.example' },
      { Origin: 'null' },
      { Origin: '' },
      { 'X-CSRF-Token': 'wrong' },
      { 'X-CSRF-Token': '' },
      { 'Content-Type': 'text/plain' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ];
    for (const h of bad) {
      const r = await t.post('/api/notes', { title: 'csrf', body: 'b' }, h);
      assert.ok([403, 415].includes(r.status), `${JSON.stringify(h)} が ${r.status}`);
      assert.equal(r.headers.get('access-control-allow-origin'), null);
    }
    for (const p of ['/api/ai/prepare', '/api/ai/send']) {
      const r = await t.post(p, {}, { Origin: 'http://evil.example' });
      assert.equal(r.status, 403);
    }
    assert.deepEqual(await listNoteFiles(memoDir), before);
    // DNS リバインディング対策（Host の検証）
    const http = await import('node:http');
    const status = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: t.app.server.address().port, path: '/api/status', headers: { Host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
    });
    assert.equal(status, 403);
    // GET でメモを変更できない・他メソッド不可
    assert.equal((await fetch(t.base + '/api/notes', { method: 'PUT', headers: { Origin: t.base } })).status, 405);

    // HTML を含むメモはテキストのまま保存・返却される（画面で実行されないことは e2e で確認）
    const html = '<script>window.__xss=1</script><img src=x onerror="window.__xss=2">';
    const h = await t.post('/api/notes', { title: '<b>太字?</b>', body: html });
    const g = await t.get(`/api/notes/${h.json.note.id}`);
    assert.equal(g.json.note.body, html);
    assert.equal(g.json.note.title, '<b>太字?</b>');
  } finally {
    await t.close();
  }

  // notes フォルダー自体がリンク（ジャンクション相当）の場合は使わない
  const linkedRoot = await makeMemoDir({ seed: false });
  const realNotes = await makeMemoDir();
  await fs.symlink(path.join(realNotes, 'notes'), path.join(linkedRoot, 'notes'), 'junction');
  const t2 = await startApp({ memoDir: linkedRoot });
  try {
    const r = await t2.get('/api/notes/recent');
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, 'STORAGE_UNSAFE');
    assert.equal((await t2.post('/api/notes', { title: 'x', body: 'y' })).status, 503);
  } finally {
    await t2.close();
  }
});

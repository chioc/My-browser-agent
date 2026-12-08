// 画面の動作。メモも AI の回答も HTML として挿入しない（textContent のみ）。
'use strict';

const CSRF = document.querySelector('meta[name="csrf-token"]').content;
const $ = (id) => document.getElementById(id);
const LIMITS = { question: 500, excerpt: 800, maxNotes: 3 };
const cpLen = (s) => [...s].length;

/** 要素を作る。text は textContent に入れる。 */
function el(tag, opts = {}, children = []) {
  const e = document.createElement(tag);
  if (opts.class) e.className = opts.class;
  if (opts.text != null) e.textContent = opts.text;
  if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) e.setAttribute(k, v);
  if (opts.onclick) e.addEventListener('click', opts.onclick);
  for (const c of children) if (c) e.append(c);
  return e;
}

function fmtDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
}

// ---- API 呼び出し ----
class ApiError extends Error {
  constructor(status, error) {
    super(error.message);
    this.status = status;
    this.code = error.code;
    this.hint = error.hint;
    this.retryConfirmId = error.retryConfirmId;
  }
}

async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': CSRF } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(0, {
      code: 'APP_UNREACHABLE',
      message: 'アプリのサーバーに接続できません。',
      hint: 'アプリ（npm start の画面）が起動しているか確認してください。',
    });
  }
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* 空 */
  }
  if (!res.ok) throw new ApiError(res.status, data.error || { code: 'HTTP_' + res.status, message: `エラーが発生しました（HTTP ${res.status}）。` });
  return data;
}

function errorBox(err, extra) {
  return el('div', { class: 'error-box', attrs: { role: 'alert' } }, [
    el('div', { text: err.message }),
    err.hint ? el('div', { class: 'hint', text: err.hint }) : null,
    extra || null,
  ]);
}

// ---- キャラクターの状態 ----
const charBtn = $('character');
const charStatus = $('char-status');
function setChar(state, text) {
  charBtn.className = `character state-${state}`;
  charStatus.className = `bubble ${state}`;
  charStatus.textContent = text;
}

// ---- パネル開閉（閉じても入力は保持） ----
const panel = $('panel');
function openPanel() {
  panel.hidden = false;
  charBtn.setAttribute('aria-expanded', 'true');
  charBtn.setAttribute('aria-label', 'キャラクター：パネルを閉じる');
  const sel = panel.querySelector('[role="tab"][aria-selected="true"]');
  (sel || panel).focus();
}
function closePanel() {
  panel.hidden = true;
  charBtn.setAttribute('aria-expanded', 'false');
  charBtn.setAttribute('aria-label', 'キャラクター：パネルを開く');
  charBtn.focus();
}
charBtn.addEventListener('click', () => (panel.hidden ? openPanel() : closePanel()));
$('panel-close').addEventListener('click', closePanel);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !panel.hidden) closePanel();
});

// ---- タブ ----
const tabs = ['recent', 'write', 'search', 'ai'];
let currentTab = 'recent';
function showTab(name) {
  currentTab = name;
  $('note-view').hidden = true;
  for (const t of tabs) {
    $(`tab-${t}`).hidden = t !== name;
    $(`tab-btn-${t}`).setAttribute('aria-selected', String(t === name));
  }
}
for (const t of tabs) $(`tab-btn-${t}`).addEventListener('click', () => showTab(t));

// ---- 状態表示（モード・保存先） ----
async function loadStatus() {
  const badge = $('mode-badge');
  try {
    const s = await api('GET', '/api/status');
    badge.textContent = s.modeLabel;
    badge.className = 'badge' + (s.mode === 'openai' ? (s.configured ? ' live' : ' off') : '');
    state.mode = s.mode;
    const w = $('storage-warning');
    if (!s.storage.ok) {
      w.hidden = false;
      w.textContent = `保存先が使えません：${s.storage.message} ${s.storage.hint || ''}`;
    } else w.hidden = true;
  } catch (err) {
    badge.textContent = 'サーバー未接続';
    badge.className = 'badge off';
  }
}

const state = { mode: 'mock', targets: [], prepared: null, sending: false, viewingNote: null };

// ---- メモのカード ----
function noteCard(n, { withAiButton = true } = {}) {
  return el('div', { class: 'card' }, [
    el('div', { class: 'title', text: n.title }),
    el('div', { class: 'meta', text: `登録: ${fmtDate(n.created)}` }, []),
    n.tags && n.tags.length ? el('div', {}, n.tags.map((t) => el('span', { class: 'tag', text: t }))) : null,
    el('div', { class: 'preview-text', text: n.preview || '' }),
    el('div', { class: 'row' }, [
      el('button', { text: '開く', attrs: { type: 'button' }, onclick: () => openNote(n.id) }),
      withAiButton ? el('button', { class: 'ghost', text: 'AI の対象に追加', attrs: { type: 'button' }, onclick: () => addTargetById(n.id) }) : null,
    ]),
  ]);
}

function renderList(container, notes, emptyText) {
  container.replaceChildren();
  if (notes.length === 0) {
    container.append(el('div', { class: 'empty', attrs: { role: 'status' }, text: emptyText }));
    return;
  }
  for (const n of notes) container.append(noteCard(n));
}

// ---- 前回の続き ----
$('recent-load').addEventListener('click', async () => {
  const out = $('recent-result');
  out.replaceChildren(el('p', { class: 'note', text: '読み込み中…' }));
  try {
    const { notes } = await api('GET', '/api/notes/recent');
    renderList(out, notes, 'まだメモがありません。「メモを書く」から追加してください。');
  } catch (err) {
    out.replaceChildren(errorBox(err));
  }
});

// ---- メモを書く ----
$('write-save').addEventListener('click', async () => {
  const btn = $('write-save');
  const out = $('write-result');
  const body = { title: $('write-title').value, body: $('write-body').value, tags: $('write-tags').value };
  btn.disabled = true;
  setChar('busy', '保存中…');
  out.replaceChildren(el('p', { class: 'note', text: '保存中…' }));
  try {
    const { note } = await api('POST', '/api/notes', body);
    // 成功したときだけ入力を消す
    $('write-title').value = '';
    $('write-body').value = '';
    $('write-tags').value = '';
    out.replaceChildren(el('div', { class: 'ok-box', attrs: { role: 'status' }, text: `保存しました：「${note.title}」（登録 ${fmtDate(note.created)}）` }));
    setChar('idle', '保存しました');
  } catch (err) {
    out.replaceChildren(errorBox(err, el('div', { class: 'hint', text: '入力内容は消えていません。原因を確認してから「保存」をもう一度押してください。' })));
    setChar('error', '保存できませんでした');
  } finally {
    btn.disabled = false;
  }
});

// ---- 探す ----
async function runSearch(q, out) {
  if (!q.trim()) {
    out.replaceChildren(el('div', { class: 'empty', text: '検索語を入力してください。' }));
    return;
  }
  out.replaceChildren(el('p', { class: 'note', text: '検索中…' }));
  try {
    const { notes } = await api('GET', '/api/notes/search?q=' + encodeURIComponent(q));
    renderList(out, notes, `「${q}」に該当するメモはありません（検索は正常に終わりました）。`);
  } catch (err) {
    out.replaceChildren(errorBox(err));
  }
}
$('search-go').addEventListener('click', () => runSearch($('search-q').value, $('search-result')));
$('search-q').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runSearch($('search-q').value, $('search-result'));
});

// ---- メモを開く ----
async function openNote(id) {
  try {
    const { note } = await api('GET', '/api/notes/' + encodeURIComponent(id));
    state.viewingNote = note;
    $('note-title').textContent = note.title;
    $('note-meta').textContent = `登録: ${fmtDate(note.created)}` + (note.tags.length ? `　タグ: ${note.tags.join(', ')}` : '');
    $('note-body').textContent = note.body; // プレーンテキストとして表示
    for (const t of tabs) $(`tab-${t}`).hidden = true;
    $('note-view').hidden = false;
    $('note-back').focus();
  } catch (err) {
    const out = $(`${currentTab}-result`) || $('ai-result');
    out.replaceChildren(errorBox(err));
  }
}
$('note-back').addEventListener('click', () => showTab(currentTab));
$('note-add-ai').addEventListener('click', () => {
  if (state.viewingNote) addTarget(state.viewingNote);
  showTab('ai');
});

// ---- AI に頼む ----
const aiQuestion = $('ai-question');
aiQuestion.addEventListener('input', () => {
  $('ai-q-count').textContent = cpLen(aiQuestion.value);
  invalidatePreview();
});

async function addTargetById(id) {
  try {
    const { note } = await api('GET', '/api/notes/' + encodeURIComponent(id));
    addTarget(note);
  } catch (err) {
    $('ai-result').replaceChildren(errorBox(err));
  }
}

function addTarget(note) {
  const msg = $('ai-result');
  if (state.targets.some((t) => t.noteId === note.id)) {
    msg.replaceChildren(el('div', { class: 'warn-box', text: `「${note.title}」はすでに対象に入っています。` }));
    return;
  }
  if (state.targets.length >= LIMITS.maxNotes) {
    msg.replaceChildren(el('div', { class: 'warn-box', text: `対象は ${LIMITS.maxNotes} 件までです。どれかを除外してから追加してください。` }));
    return;
  }
  const full = `${note.title}\n${note.body}`;
  const excerpt = [...full].slice(0, LIMITS.excerpt).join('');
  state.targets.push({ noteId: note.id, title: note.title, excerpt });
  msg.replaceChildren(el('div', { class: 'ok-box', text: `「${note.title}」を AI の対象に追加しました（まだ送信していません）。` }));
  invalidatePreview();
  renderTargets();
}

function renderTargets() {
  const box = $('ai-targets');
  $('ai-target-count').textContent = state.targets.length;
  box.replaceChildren();
  if (state.targets.length === 0) {
    box.append(el('p', { class: 'note', text: 'まだ選ばれていません。上で探して「AI の対象に追加」を押してください。' }));
    return;
  }
  state.targets.forEach((t, i) => {
    const count = el('span', { class: 'count' });
    const ta = el('textarea', { attrs: { rows: '4', 'aria-label': `抜粋 ${i + 1}：${t.title}` } });
    ta.value = t.excerpt;
    const updateCount = () => {
      const n = cpLen(ta.value);
      count.textContent = `${n}/${LIMITS.excerpt} 文字`;
      count.classList.toggle('over', n > LIMITS.excerpt);
    };
    ta.addEventListener('input', () => {
      t.excerpt = ta.value;
      updateCount();
      invalidatePreview();
    });
    updateCount();
    box.append(
      el('div', { class: 'target' }, [
        el('div', { class: 'head' }, [
          el('strong', { text: t.title }),
          el('span', {}, [
            count,
            el('button', { class: 'ghost', text: '開く', attrs: { type: 'button' }, onclick: () => openNote(t.noteId) }),
            el('button', {
              class: 'danger',
              text: '除外',
              attrs: { type: 'button' },
              onclick: () => {
                state.targets.splice(i, 1);
                invalidatePreview();
                renderTargets();
              },
            }),
          ]),
        ]),
        ta,
      ]),
    );
  });
}

async function findCandidates(recent) {
  const out = $('ai-candidates');
  if (recent) {
    try {
      const { notes } = await api('GET', '/api/notes/recent');
      renderList(out, notes, 'まだメモがありません。');
    } catch (err) {
      out.replaceChildren(errorBox(err));
    }
  } else await runSearch($('ai-find-q').value, out);
}
$('ai-find-go').addEventListener('click', () => findCandidates(false));
$('ai-find-q').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') findCandidates(false);
});
$('ai-find-recent').addEventListener('click', () => findCandidates(true));

/** 入力が変わったら確認済みの内容を破棄し、確認し直しを求める */
function invalidatePreview(reason = '内容が変わったため、送信確認を取り消しました。もう一度「送信内容を確認」を押してください。') {
  if (!state.prepared || state.sending) return;
  const id = state.prepared.confirmId;
  state.prepared = null;
  api('POST', '/api/ai/cancel', { confirmId: id }).catch(() => {});
  const pv = $('ai-preview');
  pv.hidden = true;
  pv.replaceChildren();
  if (reason) $('ai-result').replaceChildren(el('div', { class: 'warn-box', text: reason }));
  setChar('idle', '待機中');
}

$('ai-prepare').addEventListener('click', async () => {
  const out = $('ai-result');
  const q = aiQuestion.value.trim();
  if (!q) return out.replaceChildren(errorBox({ message: '質問を入力してください。' }));
  if (cpLen(q) > LIMITS.question) return out.replaceChildren(errorBox({ message: `質問は ${LIMITS.question} 文字までです。` }));
  if (state.targets.length === 0) return out.replaceChildren(errorBox({ message: '対象のメモを 1 件以上選んでください。' }));
  if (state.targets.some((t) => cpLen(t.excerpt) > LIMITS.excerpt)) return out.replaceChildren(errorBox({ message: `抜粋は 1 件 ${LIMITS.excerpt} 文字までです。` }));
  if (state.prepared) invalidatePreview(null);
  const btn = $('ai-prepare');
  btn.disabled = true;
  try {
    const data = await api('POST', '/api/ai/prepare', {
      question: q,
      items: state.targets.map((t) => ({ noteId: t.noteId, excerpt: t.excerpt })),
    });
    state.prepared = data;
    out.replaceChildren();
    renderPreview(data);
    setChar('confirm', '確認待ち：送信内容を確認してください');
  } catch (err) {
    out.replaceChildren(errorBox(err));
  } finally {
    btn.disabled = false;
  }
});

function renderPreview(data) {
  const pv = $('ai-preview');
  const isMock = state.mode === 'mock';
  const sendBtn = el('button', { class: 'primary', text: isMock ? 'mock に送る（外部送信なし）' : 'OpenAI に送る', attrs: { type: 'button', id: 'ai-send' } });
  const cancelBtn = el('button', { class: 'ghost', text: '中止', attrs: { type: 'button', id: 'ai-cancel' } });
  sendBtn.addEventListener('click', () => doSend(data.confirmId, [sendBtn, cancelBtn]));
  cancelBtn.addEventListener('click', () => {
    invalidatePreview(null);
    $('ai-result').replaceChildren(el('div', { class: 'ok-box', text: '中止しました。何も送信していません。' }));
  });
  pv.replaceChildren(
    el('h3', { text: '送信内容の確認（この内容がそのまま送られます）' }),
    el('p', { class: 'meta', text: `送信先：${data.destination}` }),
    el('h4', { text: '共通の指示' }),
    el('pre', { text: data.preview.instructions, attrs: { id: 'preview-instructions' } }),
    el('h4', { text: '質問と抜粋（出典の記号つき）' }),
    el('pre', { text: data.preview.input, attrs: { id: 'preview-input' } }),
    el('p', { class: 'note', text: '出典の記号とメモの対応（この対応は送信しません）：' + data.sources.map((s) => `[${s.label}] ${s.title}`).join(' ／ ') }),
    el('p', { class: 'note', text: '内部情報が含まれていないか確認してください。直したいときは上の質問・抜粋を編集すると、確認し直しになります。' }),
    el('div', { class: 'row' }, [sendBtn, cancelBtn]),
  );
  pv.hidden = false;
  sendBtn.focus();
}

async function doSend(confirmId, buttons) {
  if (state.sending) return;
  state.sending = true;
  buttons.forEach((b) => (b.disabled = true));
  const out = $('ai-result');
  out.replaceChildren(el('p', { class: 'note', text: '送信中…（一度だけ送ります）' }));
  setChar('busy', '処理中…');
  try {
    const { answer } = await api('POST', '/api/ai/send', { confirmId });
    state.prepared = null;
    $('ai-preview').hidden = true;
    renderAnswer(answer);
    setChar('idle', '次の一手を出しました');
  } catch (err) {
    state.prepared = null;
    $('ai-preview').hidden = true;
    let retry = null;
    if (err.retryConfirmId) {
      retry = el('div', { class: 'row' }, [
        el('button', {
          class: 'primary',
          text: 'もう一度送る（同じ内容を 1 回だけ）',
          attrs: { type: 'button', id: 'ai-retry' },
          onclick: (e) => doSend(err.retryConfirmId, [e.currentTarget]),
        }),
      ]);
    }
    out.replaceChildren(errorBox(err, retry));
    setChar('error', 'うまくいきませんでした');
  } finally {
    state.sending = false;
  }
}

function renderAnswer(a) {
  const list = (items) => el('ul', {}, items.map((t) => el('li', { text: t })));
  const sources = a.sources.length
    ? el('div', { class: 'row' }, a.sources.map((s) => el('button', { class: 'ghost', text: `[${s.label}] ${s.title} を開く`, attrs: { type: 'button' }, onclick: () => openNote(s.noteId) })))
    : el('p', { class: 'note', text: '根拠として示されたメモはありません。' });
  const copyBtn = el('button', {
    class: 'ghost',
    text: 'メモ入力に転記（保存はしません）',
    attrs: { type: 'button' },
    onclick: () => {
      const text = ['前回まで: ' + a.summary, ...a.nextSteps.map((s) => '次にやること: ' + s)].join('\n');
      const body = $('write-body');
      body.value = body.value ? body.value + '\n' + text : text;
      showTab('write');
      $('write-result').replaceChildren(el('div', { class: 'warn-box', text: '転記しました。内容を確認してから「保存」を押すと保存されます。' }));
    },
  });
  $('ai-result').replaceChildren(
    el('div', { class: 'answer', attrs: { id: 'ai-answer' } }, [
      el('h4', { text: '前回まで' }),
      el('p', { text: a.summary }),
      el('h4', { text: '次にすること' }),
      a.nextSteps.length ? list(a.nextSteps) : el('p', { text: '（なし）' }),
      a.unknowns.length ? el('h4', { text: 'わからないこと' }) : null,
      a.unknowns.length ? list(a.unknowns) : null,
      el('h4', { text: '参照メモ' }),
      sources,
      el('p', { class: 'note', text: '回答は自動保存されません。役立つ内容はメモに転記して、自分で保存してください。' }),
      el('div', { class: 'row' }, [copyBtn]),
    ]),
  );
}

loadStatus();

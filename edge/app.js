// Edge 版の画面の動作（本体 public/app.js がもと）。メモも回答も HTML として挿入しない（textContent のみ）。
const $ = (id) => document.getElementById(id);
const LIMITS = { question: 500, excerpt: 800, maxNotes: 3 };
const cpLen = (s) => [...s].length;
const COPILOT_DEFAULT_URL = 'https://m365.cloud.microsoft/chat';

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

class ApiError extends Error {
  constructor(status, error) {
    super(error.message);
    this.status = status;
    this.code = error.code;
    this.hint = error.hint;
  }
}

async function api(method, url, body) {
  try {
    return await EdgeBackend.handle(method, url, body ? JSON.parse(JSON.stringify(body)) : undefined);
  } catch (e) {
    if (e && e.error) {
      if (String(e.error.code).startsWith('STORAGE_')) refreshStorage();
      throw new ApiError(e.status, e.error);
    }
    throw new ApiError(500, { code: 'INTERNAL', message: 'アプリ内部でエラーが発生しました。', hint: 'ページを再読み込みしてから、もう一度操作してください。' });
  }
}

function errorBox(err, extra) {
  return el('div', { class: 'error-box', attrs: { role: 'alert' } }, [
    el('div', { text: err.message }),
    err.hint ? el('div', { class: 'hint', text: err.hint }) : null,
    extra || null,
  ]);
}

// ---- 個人情報・機密情報らしい記述の確認（目安。すべては見つけられない） ----
const SENSITIVE_RULES = [
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/, 'メールアドレス'],
  [/(?<!\d)0\d{1,4}[-‐ー−]?\d{1,4}[-‐ー−]\d{3,4}(?!\d)|(?<!\d)0[789]0\d{8}(?!\d)/, '電話番号'],
  [/〒\s?\d{3}|(?<!\d)\d{3}-\d{4}(?!\d)/, '郵便番号'],
  [/(?<!\d)\d{4}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/, '12 桁の番号'],
  [/生年月日|住所|保護者|電話番号|成績|評定|評価規準|通知表|点数|得点|順位|出席番号|学籍番号|出欠|欠席|指導要録|調査書|内申|入試|入学試験|合否|健康診断|診断|病気|アレルギー|支援計画|面談|家庭環境|いじめ|生徒指導|懲戒|個人情報|機密|部外秘|取扱注意|パスワード/, '個人情報・機密情報に関わる語'],
  [/[\p{Script=Han}\p{Script=Katakana}](?:さん|くん|ちゃん)/u, '人名につく敬称'],
];
function findSensitive(text) {
  const hits = [];
  const t = String(text).normalize('NFKC');
  for (const [re, label] of SENSITIVE_RULES) {
    const m = re.exec(t);
    if (m && !hits.some((h) => h.label === label)) hits.push({ label, sample: m[0] });
  }
  return hits;
}
/** 見つかったら警告を出し、「確認済み」を押したときだけ onConfirm を呼ぶ。見つからなければすぐ呼ぶ。 */
function guardSensitive(text, out, action, onConfirm) {
  const hits = findSensitive(text);
  if (!hits.length) return onConfirm();
  const ok = el('button', { class: 'danger', text: `内容を確認しました。このまま${action}`, attrs: { type: 'button', id: 'sensitive-ok' } });
  ok.addEventListener('click', () => {
    out.replaceChildren();
    onConfirm();
  });
  out.replaceChildren(
    el('div', { class: 'warn-box', attrs: { role: 'alert', id: 'sensitive-warning' } }, [
      el('strong', { text: `個人情報・機密情報が含まれていないか確認してください（${action}前の確認）` }),
      el('ul', {}, hits.map((h) => el('li', { text: `${h.label}：「${h.sample}」` }))),
      el('div', { class: 'note', text: '学校の条件により、個人情報や機密情報に当たる内容は保存・送信できません。該当する場合は書き換えてください。この確認は目安で、すべてを見つけられるわけではありません。' }),
      el('div', { class: 'row' }, [ok]),
    ]),
  );
  setChar('confirm', '確認待ち：個人情報がないか確認');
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

// ---- 保存先フォルダー ----
async function refreshStorage() {
  const s = await api('GET', '/api/status').catch(() => null);
  if (!s) return;
  $('mode-badge').textContent = s.modeLabel;
  const chip = $('storage-badge');
  chip.textContent = s.storageLabel;
  chip.className = 'badge' + (s.permission === 'granted' ? '' : ' off');
  const w = $('storage-warning');
  const choose = $('storage-choose');
  const connect = $('storage-connect');
  connect.hidden = s.permission !== 'prompt';
  choose.hidden = s.permission === 'unsupported';
  choose.textContent = s.permission === 'none' ? '保存先フォルダーを選ぶ' : '保存先フォルダーを変える';
  if (s.storage.ok) {
    w.hidden = true;
  } else {
    w.hidden = false;
    w.textContent =
      s.permission === 'prompt'
        ? `前回のフォルダー「${s.folderName ?? ''}」に接続するには「保存先に接続」を押して許可してください（Edge を開き直すたびに 1 回必要です）。`
        : s.storage.message;
  }
}
$('storage-choose').addEventListener('click', async () => {
  try {
    await EdgeBackend.chooseFolder();
  } catch (e) {
    if (e && e.error && e.error.code !== 'CANCELLED') alertTop(e.error);
  }
  refreshStorage();
});
$('storage-connect').addEventListener('click', async () => {
  try {
    await EdgeBackend.reconnect();
  } catch (e) {
    if (e && e.error) alertTop(e.error);
  }
  refreshStorage();
});
function alertTop(error) {
  const w = $('storage-warning');
  w.hidden = false;
  w.textContent = `${error.message} ${error.hint || ''}`;
}

const state = { targets: [], prepared: null, viewingNote: null };

// ---- メモのカード ----
function noteCard(n, { withAiButton = true } = {}) {
  return el('div', { class: 'card' }, [
    el('div', { class: 'title', text: n.title }),
    el('div', { class: 'meta', text: `登録: ${fmtDate(n.created)}` }),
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
function writeDirty() {
  return Boolean($('write-title').value || $('write-body').value || $('write-tags').value);
}
async function saveNote() {
  const btn = $('write-save');
  const out = $('write-result');
  const body = { title: $('write-title').value, body: $('write-body').value, tags: $('write-tags').value };
  btn.disabled = true;
  setChar('busy', '保存中…');
  out.replaceChildren(el('p', { class: 'note', text: '保存中…' }));
  try {
    const { note } = await api('POST', '/api/notes', body);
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
}
$('write-save').addEventListener('click', () => {
  const text = [$('write-title').value, $('write-body').value, $('write-tags').value].join('\n');
  guardSensitive(text, $('write-result'), '保存する', saveNote);
});
window.addEventListener('beforeunload', (e) => {
  if (writeDirty() || state.prepared) {
    e.preventDefault();
    e.returnValue = '';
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
    $('note-body').textContent = note.body;
    for (const t of tabs) $(`tab-${t}`).hidden = true;
    $('note-view').hidden = false;
    $('note-back').focus();
  } catch (err) {
    ($(`${currentTab}-result`) || $('ai-result')).replaceChildren(errorBox(err));
  }
}
$('note-back').addEventListener('click', () => showTab(currentTab));
$('note-add-ai').addEventListener('click', () => {
  if (state.viewingNote) addTarget(state.viewingNote);
  showTab('ai');
});

// ---- AI に頼む（Copilot へ手動で受け渡し） ----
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
  state.targets.push({ noteId: note.id, title: note.title, excerpt: [...`${note.title}\n${note.body}`].slice(0, LIMITS.excerpt).join('') });
  msg.replaceChildren(el('div', { class: 'ok-box', text: `「${note.title}」を AI の対象に追加しました（まだどこにも送っていません）。` }));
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

function invalidatePreview(reason = '内容が変わったため、送信内容の確認を取り消しました。もう一度「送信内容を確認」を押してください。') {
  if (!state.prepared) return;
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
    const data = await api('POST', '/api/ai/prepare', { question: q, items: state.targets.map((t) => ({ noteId: t.noteId, excerpt: t.excerpt })) });
    state.prepared = data;
    out.replaceChildren();
    renderPreview(data);
    setChar('confirm', '確認待ち：送る内容を確認してください');
  } catch (err) {
    out.replaceChildren(errorBox(err));
  } finally {
    btn.disabled = false;
  }
});

function copilotUrl() {
  const v = (localStorage.getItem('copilotUrl') || '').trim();
  return /^https:\/\/[^\s]+$/.test(v) ? v : COPILOT_DEFAULT_URL;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 予備：画面の文字を選択してコピー
    const ta = el('textarea', { attrs: { 'aria-hidden': 'true' } });
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

function renderPreview(data) {
  const pv = $('ai-preview');
  const step = el('p', { class: 'note', attrs: { id: 'copy-status' }, text: '' });
  const copyBtn = el('button', { class: 'primary', text: '① この内容をコピー', attrs: { type: 'button', id: 'ai-copy' } });
  const openBtn = el('button', { text: '② Copilot を開く', attrs: { type: 'button', id: 'ai-open' } });
  const cancelBtn = el('button', { class: 'ghost', text: '中止', attrs: { type: 'button', id: 'ai-cancel' } });
  copyBtn.addEventListener('click', () =>
    guardSensitive(data.prompt, step, 'コピーする', async () => {
      const ok = await copyText(data.prompt);
      step.className = ok ? 'ok-box' : 'error-box';
      step.textContent = ok
        ? 'コピーしました。Copilot（学校アカウントでサインインしたもの）に貼り付けて、自分で送信してください。このアプリからは何も送信していません。'
        : 'コピーできませんでした。上の枠の文字を選択して Ctrl+C でコピーしてください。';
      setChar('confirm', '確認待ち：Copilot に貼り付けて送信');
    }),
  );
  openBtn.addEventListener('click', () => window.open(copilotUrl(), '_blank', 'noopener'));
  cancelBtn.addEventListener('click', () => {
    invalidatePreview(null);
    $('ai-result').replaceChildren(el('div', { class: 'ok-box', text: '中止しました。何もコピー・送信していません。' }));
  });

  const answerBox = el('textarea', { attrs: { id: 'ai-answer-input', rows: '6', maxlength: '5000', placeholder: 'Copilot の回答をここに貼り付け（Ctrl+V）' } });
  const showBtn = el('button', { class: 'primary', text: '④ 回答を整理して表示', attrs: { type: 'button', id: 'ai-show' } });
  showBtn.addEventListener('click', async () => {
    try {
      const r = await api('POST', '/api/ai/answer', { confirmId: data.confirmId, text: answerBox.value });
      if (r.answer) {
        renderAnswer(r.answer);
        setChar('idle', '次の一手を整理しました');
      } else {
        renderRaw(r.raw);
        setChar('idle', '回答をそのまま表示しました');
      }
    } catch (err) {
      $('ai-result').replaceChildren(errorBox(err));
    }
  });

  pv.replaceChildren(
    el('h3', { text: '送る内容の確認（この内容をそのまま Copilot に貼り付けます）' }),
    el('p', { class: 'meta', text: '送り先：Copilot（あなたが自分で貼り付けて送信します。このアプリは外部に通信しません）' }),
    el('pre', { text: data.prompt, attrs: { id: 'preview-prompt' } }),
    el('p', { class: 'note', text: '出典の記号とメモの対応（この対応は送りません）：' + data.sources.map((s) => `[${s.label}] ${s.title}`).join(' ／ ') }),
    el('p', { class: 'note', text: '個人情報・機密情報が含まれていないか確認してください。直したいときは上の質問・抜粋を編集すると、確認し直しになります。' }),
    el('div', { class: 'row' }, [copyBtn, openBtn, cancelBtn]),
    step,
    el('h4', { text: '③ Copilot の回答を貼り付ける' }),
    answerBox,
    el('div', { class: 'row' }, [showBtn]),
    el('details', {}, [
      el('summary', { text: 'Copilot のアドレスを変える' }),
      settingsRow(),
    ]),
  );
  pv.hidden = false;
  copyBtn.focus();
}

function settingsRow() {
  const input = el('input', { attrs: { type: 'text', id: 'copilot-url', 'aria-label': 'Copilot のアドレス' } });
  input.value = copilotUrl();
  const save = el('button', { class: 'ghost', text: '保存', attrs: { type: 'button' } });
  const msg = el('span', { class: 'note' });
  save.addEventListener('click', () => {
    const v = input.value.trim();
    if (!/^https:\/\/[^\s]+$/.test(v)) {
      msg.textContent = 'https:// で始まるアドレスを入力してください。';
      return;
    }
    localStorage.setItem('copilotUrl', v);
    msg.textContent = '保存しました（このパソコンの Edge にだけ記憶します）。';
  });
  return el('div', {}, [el('p', { class: 'note', text: `学校で使う Copilot のアドレスを指定できます（既定：${COPILOT_DEFAULT_URL}）。` }), input, el('div', { class: 'row' }, [save, msg])]);
}

function transcribeButton(text) {
  return el('button', {
    class: 'ghost',
    text: 'メモ入力に転記（保存はしません）',
    attrs: { type: 'button' },
    onclick: () => {
      const body = $('write-body');
      body.value = body.value ? body.value + '\n' + text : text;
      showTab('write');
      $('write-result').replaceChildren(el('div', { class: 'warn-box', text: '転記しました。内容を確認してから「保存」を押すと保存されます。' }));
    },
  });
}

function renderAnswer(a) {
  const list = (items) => el('ul', {}, items.map((t) => el('li', { text: t })));
  const sources = a.sources.length
    ? el('div', { class: 'row' }, a.sources.map((s) => el('button', { class: 'ghost', text: `[${s.label}] ${s.title} を開く`, attrs: { type: 'button' }, onclick: () => openNote(s.noteId) })))
    : el('p', { class: 'note', text: '根拠として示されたメモはありません。' });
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
      el('p', { class: 'note', text: '回答は Copilot の出力です。自動保存はしません。役立つ内容はメモに転記して、自分で保存してください。' }),
      el('div', { class: 'row' }, [transcribeButton(['前回まで: ' + a.summary, ...a.nextSteps.map((s) => '次にやること: ' + s)].join('\n'))]),
    ]),
  );
}

function renderRaw(text) {
  $('ai-result').replaceChildren(
    el('div', { class: 'answer', attrs: { id: 'ai-answer' } }, [
      el('p', { class: 'warn-box', text: '回答の形式を読み取れなかったため、そのまま表示します（出典のリンクはありません）。' }),
      el('pre', { class: 'note-body', text: text }),
      el('div', { class: 'row' }, [transcribeButton(text)]),
    ]),
  );
}

// ---- 起動 ----
(async () => {
  await EdgeBackend.init();
  await refreshStorage();
})();

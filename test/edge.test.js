// Edge 版（edge-agent.html）の画面テスト。Playwright が無い環境では省略。
// 本物のフォルダー選択画面は自動操作できないため、ブラウザー内の保存領域（OPFS）を「選んだフォルダー」として渡す。
// OPFS は file:// では使えないので、127.0.0.1 の一時的な配信でページを開く（外部通信は遮断して記録）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
let chromium = null;
try {
  ({ chromium } = require('playwright'));
} catch {
  /* 未導入 */
}
const skip = chromium ? false : 'Playwright が無いため Edge 版の画面テストを省略';
const HTML_PATH = path.join(root, 'edge-agent.html');
const DUMMY = Object.fromEntries(readdirSync(path.join(root, 'dummy-notes')).map((f) => [f, readFileSync(path.join(root, 'dummy-notes', f), 'utf8')]));

let browser;
let server;
let base;
before(async () => {
  if (!chromium) return;
  // 組み立て直してからテストする
  await import(path.join(root, 'scripts', 'build-edge.js'));
  server = http.createServer((req, res) => {
    if (req.url === '/edge-agent.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(readFileSync(HTML_PATH));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});
after(async () => {
  if (browser) await browser.close();
  if (server) server.close();
});

async function newPage() {
  const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  const external = [];
  await context.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith(base)) return route.continue();
    external.push(u);
    return route.abort(); // テスト中は外へ出さない
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`${base}/edge-agent.html`);
  return { context, page, external, errors };
}

/** OPFS に「保存先フォルダー」を作って接続する（seed=true ならダミーメモ 3 件を入れる） */
async function connectFolder(page, seed = true) {
  await page.evaluate(
    async ({ dummy, seed }) => {
      const opfs = await navigator.storage.getDirectory();
      await opfs.removeEntry('agent-memo', { recursive: true }).catch(() => {});
      const memo = await opfs.getDirectoryHandle('agent-memo', { create: true });
      if (seed) {
        const notes = await memo.getDirectoryHandle('notes', { create: true });
        for (const [name, text] of Object.entries(dummy)) {
          const w = await (await notes.getFileHandle(name, { create: true })).createWritable();
          await w.write(text);
          await w.close();
        }
      }
      await EdgeBackend.connectDirectory(memo);
    },
    { dummy: DUMMY, seed },
  );
  await page.evaluate(() => refreshStorage());
  await page.waitForFunction(() => document.getElementById('storage-badge').textContent === '保存先：agent-memo');
}

async function listFiles(page) {
  return page.evaluate(async () => {
    const memo = await (await navigator.storage.getDirectory()).getDirectoryHandle('agent-memo');
    const notes = await memo.getDirectoryHandle('notes');
    const out = [];
    for await (const e of notes.values()) out.push(e.name);
    return out.sort();
  });
}

test('Edge 版：file:// で直接開け、保存先未設定なら理由を出して入力を残す（外部通信なし）', { skip }, async () => {
  const page = await browser.newPage();
  const requests = [];
  page.on('request', (r) => requests.push(r.url()));
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto('file://' + HTML_PATH);
    await page.waitForFunction(() => document.getElementById('storage-badge').textContent === '保存先：未設定');
    assert.equal(await page.evaluate(() => typeof window.showDirectoryPicker), 'function', 'file:// でフォルダー選択機能が使えない');
    assert.equal(await page.isVisible('#storage-choose'), true);
    await page.click('#character');
    await page.click('#tab-btn-write');
    await page.fill('#write-title', 'テスト');
    await page.fill('#write-body', '本文');
    await page.click('#write-save');
    await page.waitForSelector('#write-result .error-box');
    assert.match(await page.textContent('#write-result'), /保存先フォルダーがまだ選ばれていません/);
    assert.equal(await page.inputValue('#write-title'), 'テスト');
    assert.deepEqual(requests.filter((u) => !u.startsWith('file:') && !u.startsWith('data:')), []);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('Edge 版：フォルダーに保存・再読み込み後も残る・本体と同じ形式', { skip }, async () => {
  const { context, page, external, errors } = await newPage();
  try {
    await connectFolder(page);
    await page.click('#character');
    await page.click('#recent-load');
    await page.waitForSelector('#recent-result .card');
    assert.deepEqual(await page.$$eval('#recent-result .title', (e) => e.map((x) => x.textContent)), ['電子工作の部品メモ', '送電シミュレーター', 'LiLaC・LED教材']);

    await page.click('#tab-btn-write');
    await page.fill('#write-title', 'はんだ付け練習');
    await page.fill('#write-body', '基板に LED をはんだ付けした。\n\n次にやること: 導通をテスターで確かめる');
    await page.fill('#write-tags', '工作, はんだ');
    await page.click('#write-save');
    await page.waitForSelector('#write-result .ok-box');
    const files = await listFiles(page);
    assert.equal(files.length, 4);
    const added = files.find((f) => !DUMMY[f]);
    assert.match(added, /^[0-9a-f-]{36}\.md$/);
    const raw = await page.evaluate(async (name) => {
      const memo = await (await navigator.storage.getDirectory()).getDirectoryHandle('agent-memo');
      return (await (await (await memo.getDirectoryHandle('notes')).getFileHandle(name)).getFile()).text();
    }, added);
    assert.match(raw, /^---\nid: [0-9a-f-]{36}\ntitle: はんだ付け練習\ncreated: \d{4}-\d\d-\d\dT[\d:.]+Z\ntags: 工作, はんだ\n---\n\n基板に LED/);

    // 再読み込み：選んだフォルダーを記憶していて、保存したメモが残っている
    await page.reload();
    await page.waitForFunction(() => document.getElementById('storage-badge').textContent === '保存先：agent-memo');
    await page.click('#character');
    await page.click('#recent-load');
    await page.waitForSelector('#recent-result .card');
    assert.equal(await page.textContent('#recent-result .card .title'), 'はんだ付け練習');

    // 検索
    await page.click('#tab-btn-search');
    await page.fill('#search-q', 'ＬＩＬＡＣ　ｌｅｄ');
    await page.click('#search-go');
    await page.waitForSelector('#search-result .card');
    assert.deepEqual(await page.$$eval('#search-result .title', (e) => e.map((x) => x.textContent)), ['LiLaC・LED教材']);
    await page.fill('#search-q', 'ぴよぴよ');
    await page.click('#search-go');
    await page.waitForSelector('#search-result .empty');
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('Edge 版：個人情報らしい記述は確認するまで保存しない', { skip }, async () => {
  const { context, page } = await newPage();
  try {
    await connectFolder(page);
    await page.click('#character');
    await page.click('#tab-btn-write');
    await page.fill('#write-title', '連絡メモ');
    await page.fill('#write-body', '田中さんの保護者に 090-1234-5678 で連絡、成績の件');
    await page.click('#write-save');
    await page.waitForSelector('#sensitive-warning');
    const warn = await page.textContent('#sensitive-warning');
    for (const w of ['電話番号', '個人情報・機密情報に関わる語', '人名につく敬称']) assert.ok(warn.includes(w), w);
    assert.equal((await listFiles(page)).length, 3, '確認前に保存された');
    assert.equal(await page.inputValue('#write-body'), '田中さんの保護者に 090-1234-5678 で連絡、成績の件');
    // 書き換えて保存（警告は出ない）
    await page.fill('#write-body', 'LED 教材の部品を発注する。たくさん必要。');
    await page.click('#write-save');
    await page.waitForSelector('#write-result .ok-box');
    assert.equal((await listFiles(page)).length, 4);
    // 確認ボタンを押せば保存できる（判断は利用者）
    await page.fill('#write-title', '確認テスト');
    await page.fill('#write-body', 'メール test@example.com');
    await page.click('#write-save');
    await page.click('#sensitive-ok');
    await page.waitForSelector('#write-result .ok-box');
    assert.equal((await listFiles(page)).length, 5);
  } finally {
    await context.close();
  }
});

test('Edge 版：送信前プレビュー→コピー→Copilot の回答を貼り付けて整理・出典表示', { skip }, async () => {
  const { context, page, external, errors } = await newPage();
  try {
    await connectFolder(page);
    const filesBefore = await listFiles(page);
    await page.click('#character');
    await page.click('#tab-btn-ai');
    await page.fill('#ai-question', 'LiLaC の LED 教材で、次は何を確かめるんだっけ？');
    await page.click('#ai-find-recent');
    await page.locator('#ai-candidates .card', { hasText: 'LiLaC・LED教材' }).getByRole('button', { name: 'AI の対象に追加' }).click();
    await page.waitForSelector('#ai-targets textarea');

    // 確認 → 中止
    await page.click('#ai-prepare');
    await page.waitForSelector('#ai-preview:not([hidden])');
    assert.match(await page.textContent('#char-status'), /確認待ち/);
    await page.click('#ai-cancel');
    assert.match(await page.textContent('#ai-result'), /何もコピー・送信していません/);

    // 確認 → 内容を変えると取り消し → 確認し直し
    await page.click('#ai-prepare');
    await page.waitForSelector('#ai-preview:not([hidden])');
    await page.fill('#ai-question', 'LED 教材で次に確かめることは？');
    assert.equal(await page.isVisible('#ai-preview'), false);
    await page.click('#ai-prepare');
    await page.waitForSelector('#ai-preview:not([hidden])');

    const prompt = await page.textContent('#preview-prompt');
    for (const f of ['未選択のしるし-912', '送電', '0b9d7a52', '.md', 'notes', '教材, LED']) assert.ok(!prompt.includes(f), `送る内容に「${f}」`);
    assert.match(prompt, /前回まで：/);
    assert.match(prompt, /\[A\]\n<<<\nLiLaC・LED教材/);

    // ① コピー：クリップボードの中身がプレビューと一致
    await page.click('#ai-copy');
    await page.waitForSelector('#copy-status.ok-box');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), prompt);

    // ② Copilot を開く：新しいタブで既定のアドレスを開く（テストでは通信を遮断）
    const [popup] = await Promise.all([context.waitForEvent('page'), page.click('#ai-open')]);
    await popup.waitForLoadState().catch(() => {});
    assert.ok(external.every((u) => u.startsWith('https://m365.cloud.microsoft/chat')), JSON.stringify(external));
    await popup.close();

    // ③④ Copilot の回答を貼り付け（架空の出典 Z と Copilot 独自の脚注 [1] を含む）
    const answer = [
      '**前回まで：** LED の点灯は確認済みで、光センサを追加する段階です。[1]',
      '',
      '**次にすること：**',
      '1. 光センサを覆ったときに点灯し、外すと消えるか確かめる',
      '2. 抵抗値を変えて明るさを比べる',
      '3. 三つ目は表示されない',
      '',
      '**わからないこと：**',
      '- なし',
      '',
      '**出典：** A, Z',
    ].join('\n');
    await page.fill('#ai-answer-input', answer);
    await page.click('#ai-show');
    await page.waitForSelector('#ai-answer');
    const shown = await page.textContent('#ai-answer');
    assert.match(shown, /光センサを覆ったときに点灯し、外すと消えるか確かめる/);
    assert.ok(!shown.includes('三つ目'), '次にすることが 2 件を超えた');
    const srcButtons = await page.$$eval('#ai-answer button', (e) => e.map((x) => x.textContent).filter((t) => t.startsWith('[')));
    assert.deepEqual(srcButtons, ['[A] LiLaC・LED教材 を開く']);
    await page.getByRole('button', { name: '[A] LiLaC・LED教材 を開く' }).click();
    await page.waitForSelector('#note-view:not([hidden])');
    assert.equal(await page.textContent('#note-title'), 'LiLaC・LED教材');
    await page.click('#note-back');

    // 形式どおりでない回答はそのまま（テキストとして）表示
    await page.fill('#ai-answer-input', '<img src=x onerror="window.__xss=1">形式外の回答です');
    await page.click('#ai-show');
    await page.waitForSelector('#ai-answer .warn-box');
    assert.match(await page.textContent('#ai-answer'), /形式外の回答です/);
    assert.equal(await page.evaluate(() => window.__xss), undefined);

    assert.deepEqual(await listFiles(page), filesBefore, '回答が自動保存された');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('Edge 版：コピー前にも個人情報の確認が入る', { skip }, async () => {
  const { context, page } = await newPage();
  try {
    await connectFolder(page);
    await page.click('#character');
    await page.click('#tab-btn-ai');
    await page.fill('#ai-question', '佐藤さんの評定はどうする？');
    await page.click('#ai-find-recent');
    await page.locator('#ai-candidates .card', { hasText: 'LiLaC・LED教材' }).getByRole('button', { name: 'AI の対象に追加' }).click();
    await page.waitForSelector('#ai-targets textarea');
    await page.click('#ai-prepare');
    await page.waitForSelector('#ai-copy');
    await page.evaluate(() => navigator.clipboard.writeText('（空）'));
    await page.click('#ai-copy');
    await page.waitForSelector('#sensitive-warning');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '（空）', '確認前にコピーされた');
  } finally {
    await context.close();
  }
});

test('Edge 版：保存先が切断されると理由を出し、入力を残す。HTML は実行しない', { skip }, async () => {
  const { context, page, errors } = await newPage();
  try {
    await connectFolder(page);
    await page.click('#character');
    await page.click('#tab-btn-write');
    await page.fill('#write-title', '<img src=x onerror="window.__xss=1">HTMLテスト');
    await page.fill('#write-body', '<script>window.__xss=2</script><b>太字</b>');
    await page.click('#write-save');
    await page.waitForSelector('#write-result .ok-box');
    await page.click('#tab-btn-search');
    await page.fill('#search-q', 'HTMLテスト');
    await page.click('#search-go');
    await page.waitForSelector('#search-result .card');
    await page.click('#search-result .card button:text("開く")');
    await page.waitForSelector('#note-view:not([hidden])');
    assert.equal(await page.textContent('#note-body'), '<script>window.__xss=2</script><b>太字</b>');
    assert.equal(await page.evaluate(() => window.__xss), undefined);

    // 共有先の切断を再現：選んだフォルダー自体を消す
    await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('agent-memo', { recursive: true }));
    await page.click('#tab-btn-write');
    await page.fill('#write-title', '消えてほしくない');
    await page.fill('#write-body', '本文');
    await page.click('#write-save');
    await page.waitForSelector('#write-result .error-box');
    assert.match(await page.textContent('#write-result'), /保存先フォルダーに接続できません|保存先でエラー/);
    assert.equal(await page.inputValue('#write-title'), '消えてほしくない');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

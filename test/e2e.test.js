// 画面レベルの受け入れテスト（Playwright がある環境のみ。無ければ skip）。
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { makeMemoDir, cleanupTempDirs, startApp, listNoteFiles } from './helpers.js';
import { createMockProvider } from '../src/ai/mock.js';

const require = createRequire(import.meta.url);
let chromium = null;
try {
  ({ chromium } = require('playwright'));
} catch {
  /* Playwright 未導入 */
}
const skip = chromium ? false : 'Playwright が無いため画面テストを省略（API テストは別ファイルで実行）';

let browser;
before(async () => {
  if (chromium) browser = await chromium.launch();
});
after(async () => {
  if (browser) await browser.close();
  await cleanupTempDirs();
});

async function openPage(base) {
  const page = await browser.newPage();
  const external = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.hostname !== '127.0.0.1') external.push(r.url());
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base + '/');
  return { page, external, errors };
}

test('UI T01: キャラをクリックで日本語パネル、キーボード開閉、閉じても入力を保持', { skip }, async () => {
  const t = await startApp({ memoDir: await makeMemoDir() });
  const { page, external, errors } = await openPage(t.base);
  try {
    await page.waitForFunction(() => document.getElementById('mode-badge').textContent.includes('デモ'));
    assert.equal(await page.textContent('#mode-badge'), 'デモ（外部送信なし）');
    assert.equal(await page.isVisible('#panel'), false);
    await page.click('#character');
    assert.equal(await page.isVisible('#panel'), true);
    await page.click('#recent-load');
    await page.waitForSelector('#recent-result .card');
    const titles = await page.$$eval('#recent-result .card .title', (els) => els.map((e) => e.textContent));
    assert.deepEqual(titles, ['電子工作の部品メモ', '送電シミュレーター', 'LiLaC・LED教材']);

    await page.click('#tab-btn-write');
    await page.fill('#write-title', '書きかけ');
    await page.keyboard.press('Escape');
    assert.equal(await page.isVisible('#panel'), false);
    await page.focus('#character');
    await page.keyboard.press('Enter');
    assert.equal(await page.isVisible('#panel'), true);
    assert.equal(await page.inputValue('#write-title'), '書きかけ');
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    await t.close();
  }
});

test('UI T04/T05: 確認・中止・変更で確認し直し・送信 1 回・出典から元のメモを開く', { skip }, async () => {
  const memoDir = await makeMemoDir();
  const mock = createMockProvider();
  const t = await startApp({ memoDir, aiProvider: mock });
  const { page, external } = await openPage(t.base);
  try {
    const filesBefore = await listNoteFiles(memoDir);
    await page.click('#character');
    await page.click('#tab-btn-ai');
    await page.fill('#ai-question', 'LiLaC の LED 教材で、次は何を確かめるんだっけ？');
    await page.click('#ai-find-recent');
    await page.locator('#ai-candidates .card', { hasText: 'LiLaC・LED教材' }).getByRole('button', { name: 'AI の対象に追加' }).click();
    await page.waitForSelector('#ai-targets textarea');

    await page.click('#ai-prepare');
    await page.waitForSelector('#ai-preview:not([hidden])');
    assert.equal(mock.calls.length, 0);
    assert.match(await page.textContent('#char-status'), /確認待ち/);
    await page.click('#ai-cancel');
    assert.match(await page.textContent('#ai-result'), /何も送信していません/);
    assert.equal(mock.calls.length, 0);

    await page.click('#ai-prepare');
    await page.waitForSelector('#ai-preview:not([hidden])');
    // 確認後に抜粋を変更 → 確認が取り消される
    await page.locator('#ai-targets textarea').fill('LiLaC・LED教材\n次回は「光センサを覆ったときに点灯し、外すと消えるか確かめる」');
    assert.equal(await page.isVisible('#ai-preview'), false);
    assert.match(await page.textContent('#ai-result'), /確認し直し|もう一度「送信内容を確認」/);
    assert.equal(mock.calls.length, 0);

    await page.click('#ai-prepare');
    await page.waitForSelector('#ai-preview:not([hidden])');
    const shownInstructions = await page.textContent('#preview-instructions');
    const shownInput = await page.textContent('#preview-input');
    await page.click('#ai-send');
    await page.waitForSelector('#ai-answer');
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].input, shownInput);
    assert.equal(mock.calls[0].instructions, shownInstructions);
    assert.ok(!mock.calls[0].input.includes('未選択のしるし-912'));
    assert.match(await page.textContent('#ai-answer'), /光センサを覆ったときに点灯し、外すと消えるか確かめる/);

    await page.getByRole('button', { name: /\[A\] LiLaC・LED教材 を開く/ }).click();
    await page.waitForSelector('#note-view:not([hidden])');
    assert.equal(await page.textContent('#note-title'), 'LiLaC・LED教材');
    await page.click('#note-back');
    assert.deepEqual(await listNoteFiles(memoDir), filesBefore);
    assert.deepEqual(external, []);
  } finally {
    await page.close();
    await t.close();
  }
});

test('UI T06: 保存先が使えないと理由を表示し、入力を残す', { skip }, async () => {
  const parent = await makeMemoDir({ seed: false });
  const t = await startApp({ memoDir: path.join(parent, 'missing') });
  const { page } = await openPage(t.base);
  try {
    await page.waitForSelector('#storage-warning:not([hidden])');
    await page.click('#character');
    await page.click('#tab-btn-write');
    await page.fill('#write-title', '消えてほしくないタイトル');
    await page.fill('#write-body', '消えてほしくない本文');
    await page.click('#write-save');
    await page.waitForSelector('#write-result .error-box');
    const msg = await page.textContent('#write-result');
    assert.match(msg, /保存先フォルダーに接続できません/);
    assert.match(msg, /入力内容は消えていません/);
    assert.equal(await page.inputValue('#write-title'), '消えてほしくないタイトル');
    assert.equal(await page.inputValue('#write-body'), '消えてほしくない本文');
  } finally {
    await page.close();
    await t.close();
  }
});

test('UI T07: タイムアウト後は手動の「もう一度送る」だけで再送', { skip }, async () => {
  const mock = createMockProvider({ scenario: 'timeout' });
  const t = await startApp({ memoDir: await makeMemoDir(), aiProvider: mock, aiTimeoutMs: 300 });
  const { page } = await openPage(t.base);
  try {
    await page.click('#character');
    await page.click('#tab-btn-ai');
    await page.fill('#ai-question', '次は？');
    await page.click('#ai-find-recent');
    await page.locator('#ai-candidates .card', { hasText: 'LiLaC・LED教材' }).getByRole('button', { name: 'AI の対象に追加' }).click();
    await page.click('#ai-prepare');
    await page.waitForSelector('#ai-send');
    await page.click('#ai-send');
    await page.waitForSelector('#ai-retry');
    assert.match(await page.textContent('#ai-result'), /タイムアウト/);
    await page.waitForTimeout(800);
    assert.equal(mock.calls.length, 1);
    mock.scenario = 'normal';
    await page.click('#ai-retry');
    await page.waitForSelector('#ai-answer');
    assert.equal(mock.calls.length, 2);
  } finally {
    await page.close();
    await t.close();
  }
});

test('UI T08: HTML を含むメモのタグが実行されない', { skip }, async () => {
  const t = await startApp({ memoDir: await makeMemoDir() });
  const html = '<script>window.__xss=1</script><img src=x onerror="window.__xss=2"><b>太字</b>';
  await t.post('/api/notes', { title: '<img src=x onerror="window.__xss=3">HTMLテスト', body: html, tags: '<i>tag</i>' });
  const { page, errors } = await openPage(t.base);
  try {
    await page.click('#character');
    await page.click('#tab-btn-search');
    await page.fill('#search-q', 'HTMLテスト');
    await page.click('#search-go');
    await page.waitForSelector('#search-result .card');
    await page.click('#search-result .card button:text("開く")');
    await page.waitForSelector('#note-view:not([hidden])');
    assert.equal(await page.textContent('#note-body'), html);
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    assert.equal(await page.$$eval('#panel img, #panel script, #panel b', (els) => els.length), 0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    await t.close();
  }
});

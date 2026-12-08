// ダミーデータだけでホームと送信確認画面のスクリーンショットを撮る（Playwright が必要）。
// 使い方: npm run screenshots  → docs/screenshots/ に保存
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { createMockProvider } from '../src/ai/mock.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, '..', 'docs', 'screenshots');
const { chromium } = createRequire(import.meta.url)('playwright');

const memoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-memo-shot-'));
await fs.mkdir(path.join(memoDir, 'notes'));
const dummy = path.join(here, '..', 'dummy-notes');
for (const f of await fs.readdir(dummy)) await fs.copyFile(path.join(dummy, f), path.join(memoDir, 'notes', f));

const app = createApp({ memoDir, aiProvider: createMockProvider() });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 2 });
try {
  await fs.mkdir(outDir, { recursive: true });
  await page.goto(base + '/');
  await page.waitForFunction(() => document.getElementById('mode-badge').textContent.includes('デモ'));
  await page.click('#character');
  await page.click('#recent-load');
  await page.waitForSelector('#recent-result .card');
  await page.screenshot({ path: path.join(outDir, 'home.png') });

  await page.click('#tab-btn-ai');
  await page.fill('#ai-question', 'LiLaC の LED 教材で、次は何を確かめるんだっけ？');
  await page.click('#ai-find-recent');
  await page.locator('#ai-candidates .card', { hasText: 'LiLaC・LED教材' }).getByRole('button', { name: 'AI の対象に追加' }).click();
  await page.click('#ai-prepare');
  await page.waitForSelector('#ai-preview:not([hidden])');
  await page.$eval('#ai-preview', (e) => e.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: path.join(outDir, 'confirm.png') });

  await page.click('#ai-send');
  await page.waitForSelector('#ai-answer');
  await page.locator('#ai-answer').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(outDir, 'answer.png') });
  console.log(`保存しました: ${outDir}`);
} finally {
  await browser.close();
  app.server.close();
  await fs.rm(memoDir, { recursive: true, force: true });
}

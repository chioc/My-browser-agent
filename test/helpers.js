// テスト用：専用一時フォルダーと mock でアプリを起動する。
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { createMockProvider } from '../src/ai/mock.js';

export const DUMMY_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dummy-notes');
export const NOTE1 = '0b9d7a52-3c1e-4f0a-9d61-1a2b3c4d5e01';
export const NOTE2 = '0b9d7a52-3c1e-4f0a-9d61-1a2b3c4d5e02';
export const NOTE3 = '0b9d7a52-3c1e-4f0a-9d61-1a2b3c4d5e03';

const tempDirs = [];

/** 専用の一時フォルダー（MEMO_DIR）を作り、必要ならダミーメモ 3 件を入れる */
export async function makeMemoDir({ seed = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-memo-test-'));
  tempDirs.push(dir);
  if (seed) {
    await fs.mkdir(path.join(dir, 'notes'));
    for (const f of await fs.readdir(DUMMY_DIR)) await fs.copyFile(path.join(DUMMY_DIR, f), path.join(dir, 'notes', f));
  }
  return dir;
}

export async function cleanupTempDirs() {
  while (tempDirs.length) await fs.rm(tempDirs.pop(), { recursive: true, force: true });
}

export async function startApp({ memoDir, aiProvider = createMockProvider(), aiTimeoutMs = 2000 } = {}) {
  const app = createApp({ memoDir, aiProvider, aiTimeoutMs });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const defaultHeaders = { Origin: base, 'X-CSRF-Token': app.csrfToken, 'Content-Type': 'application/json' };
  return {
    app,
    base,
    mock: aiProvider,
    async get(p, headers = {}) {
      const res = await fetch(base + p, { headers });
      return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
    },
    async post(p, body, headers = {}) {
      const res = await fetch(base + p, { method: 'POST', headers: { ...defaultHeaders, ...headers }, body: JSON.stringify(body) });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* */
      }
      return { status: res.status, headers: res.headers, json, text };
    },
    close: () => new Promise((r) => app.server.close(r)),
  };
}

export async function listNoteFiles(memoDir) {
  try {
    return (await fs.readdir(path.join(memoDir, 'notes'))).sort();
  } catch {
    return [];
  }
}

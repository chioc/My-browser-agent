// ダミーメモ 3 件を MEMO_DIR/notes にコピーする（同じ ID が既にあれば上書きしない）。
// 使い方: npm run seed
import { promises as fs, constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const memoDir = process.env.MEMO_DIR;
if (!memoDir) {
  console.error('MEMO_DIR が設定されていません（.env を確認してください）。');
  process.exit(1);
}
const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dummy-notes');
const root = path.resolve(memoDir);
try {
  if (!(await fs.stat(root)).isDirectory()) throw new Error();
} catch {
  console.error(`MEMO_DIR のフォルダーがありません: ${root}\n先にフォルダーを作成してください（別の場所へは保存しません）。`);
  process.exit(1);
}
const notesDir = path.join(root, 'notes');
await fs.mkdir(notesDir, { recursive: true });
for (const name of await fs.readdir(src)) {
  if (!name.endsWith('.md')) continue;
  try {
    await fs.copyFile(path.join(src, name), path.join(notesDir, name), constants.COPYFILE_EXCL);
    console.log(`追加: ${name}`);
  } catch (err) {
    if (err.code === 'EEXIST') console.log(`既にあります: ${name}`);
    else throw err;
  }
}

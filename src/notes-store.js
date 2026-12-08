// メモの保存・検索。MEMO_DIR/notes 配下に 1 メモ 1 ファイル（UTF-8 Markdown）。
// フロントからパスは受け取らない。ファイル名はサーバーが UUID で発行する。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NOTE_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.md$/;
const MAX_FILE_BYTES = 1024 * 1024;

export const NOTE_LIMITS = { title: 200, body: 20000, tags: 10, tag: 30 };

const STORAGE_MESSAGES = {
  STORAGE_UNAVAILABLE: {
    message: '保存先フォルダーに接続できません（見つからない、または NAS が切断されています）。',
    hint: 'NAS の電源とネットワーク、エクスプローラーで共有フォルダーが開けるかを確認してから、もう一度操作してください。.env の MEMO_DIR も確認してください。',
  },
  STORAGE_READ_DENIED: {
    message: '保存先フォルダーを読み取れません（権限がありません）。',
    hint: 'NAS の共有フォルダーの読み取り権限を確認してから、もう一度操作してください。',
  },
  STORAGE_WRITE_DENIED: {
    message: '保存先フォルダーに書き込めません（権限がない、または読み取り専用です）。',
    hint: 'NAS の共有フォルダーの書き込み権限と空き容量を確認してから、「保存」をもう一度押してください。入力内容は残っています。',
  },
  STORAGE_NO_SPACE: {
    message: '保存先の空き容量が足りません。',
    hint: 'NAS の空き容量を確保してから、「保存」をもう一度押してください。入力内容は残っています。',
  },
  STORAGE_UNSAFE: {
    message: '保存先の notes フォルダーがリンク（シンボリックリンク／ジャンクション）になっているため使用しません。',
    hint: 'MEMO_DIR の中の notes を通常のフォルダーにしてください。',
  },
  STORAGE_ERROR: {
    message: '保存先でエラーが発生しました。',
    hint: 'NAS の接続を確認してから、もう一度操作してください。',
  },
};

export class StorageError extends Error {
  constructor(code, detail) {
    const m = STORAGE_MESSAGES[code] || STORAGE_MESSAGES.STORAGE_ERROR;
    super(detail ? `${m.message}（${detail}）` : m.message);
    this.code = code;
    this.hint = m.hint;
  }
}

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.code = 'VALIDATION';
  }
}

function mapFsError(err, mode) {
  switch (err && err.code) {
    case 'ENOENT':
    case 'ENOTDIR':
    case 'ENODEV':
    case 'EHOSTDOWN':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
    case 'ETIMEDOUT':
    case 'EIO':
    case 'UNKNOWN': // Windows でネットワークパスが切れたときに出ることがある
      return new StorageError('STORAGE_UNAVAILABLE');
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return new StorageError(mode === 'write' ? 'STORAGE_WRITE_DENIED' : 'STORAGE_READ_DENIED');
    case 'ENOSPC':
    case 'EDQUOT':
      return new StorageError('STORAGE_NO_SPACE');
    default:
      return new StorageError('STORAGE_ERROR', err && err.code ? `コード: ${err.code}` : undefined);
  }
}

/** 全角半角・英字大小を揃える（検索用） */
export function normalizeForSearch(s) {
  return String(s).normalize('NFKC').toLowerCase();
}

export function codePointLength(s) {
  return [...String(s)].length;
}

function oneLine(s) {
  return String(s).replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

function parseTags(input) {
  const raw = Array.isArray(input) ? input : String(input || '').split(/[,、，]/);
  const tags = [];
  for (const t of raw) {
    const tag = oneLine(t).replace(/,/g, '');
    if (tag && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

export function serializeNote(note) {
  return [
    '---',
    `id: ${note.id}`,
    `title: ${note.title}`,
    `created: ${note.created}`,
    `tags: ${note.tags.join(', ')}`,
    '---',
    '',
    note.body,
    '',
  ].join('\n');
}

export function parseNote(id, text) {
  const t = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(t);
  if (!m) return null;
  const meta = {};
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const created = meta.created && !Number.isNaN(Date.parse(meta.created)) ? meta.created : null;
  if (!created) return null;
  return {
    id, // ファイル名の UUID を正とする
    title: meta.title || '(無題)',
    created,
    tags: parseTags(meta.tags || ''),
    body: t.slice(m[0].length).replace(/^\n/, '').replace(/\n$/, ''),
  };
}

function byCreatedDesc(a, b) {
  return Date.parse(b.created) - Date.parse(a.created);
}

export function summarize(note) {
  const flat = note.body.replace(/\s+/g, ' ').trim();
  const cps = [...flat];
  return {
    id: note.id,
    title: note.title,
    created: note.created,
    tags: note.tags,
    preview: cps.length > 120 ? cps.slice(0, 120).join('') + '…' : flat,
  };
}

export function createNotesStore(memoDir, { now = () => new Date() } = {}) {
  if (!memoDir) throw new Error('MEMO_DIR が設定されていません');
  const root = path.resolve(memoDir);
  const notesDir = path.join(root, 'notes');

  /** 保存先が使えるか確認し、notes フォルダーの実体パスを返す。読み取り時に notes が無ければ null。 */
  async function ensureReady(mode) {
    let rootStat;
    try {
      rootStat = await fs.stat(root);
    } catch (err) {
      throw mapFsError(err, mode);
    }
    if (!rootStat.isDirectory()) throw new StorageError('STORAGE_UNAVAILABLE');

    let st;
    try {
      st = await fs.lstat(notesDir);
    } catch (err) {
      if (err.code !== 'ENOENT') throw mapFsError(err, mode);
      if (mode !== 'write') return null;
      try {
        await fs.mkdir(notesDir); // MEMO_DIR 自体は作らない（別の場所へ黙って保存しないため）
        st = await fs.lstat(notesDir);
      } catch (e) {
        throw mapFsError(e, 'write');
      }
    }
    if (st.isSymbolicLink()) throw new StorageError('STORAGE_UNSAFE');
    if (!st.isDirectory()) throw new StorageError('STORAGE_UNAVAILABLE');
    // ジャンクション等の検出：notes の実体が MEMO_DIR の実体の直下であること
    try {
      const [realRoot, realNotes] = await Promise.all([fs.realpath(root), fs.realpath(notesDir)]);
      if (path.relative(realRoot, realNotes) !== 'notes') throw new StorageError('STORAGE_UNSAFE');
      return realNotes;
    } catch (err) {
      if (err instanceof StorageError) throw err;
      throw mapFsError(err, mode);
    }
  }

  async function readNoteFile(dir, id) {
    const file = path.join(dir, `${id}.md`);
    let st;
    try {
      st = await fs.lstat(file);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw mapFsError(err, 'read');
    }
    // リンクやフォルダー、巨大ファイルは処理しない
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE_BYTES) return null;
    try {
      if (path.dirname(await fs.realpath(file)) !== dir) return null;
    } catch {
      return null;
    }
    let text;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw mapFsError(err, 'read');
    }
    return parseNote(id, text);
  }

  async function listAll() {
    const dir = await ensureReady('read');
    if (!dir) return [];
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      throw mapFsError(err, 'read');
    }
    const notes = [];
    for (const ent of entries) {
      const m = NOTE_FILE_RE.exec(ent.name); // 一時ファイル（.tmp-…）や他のファイルは無視
      if (!m || !ent.isFile()) continue; // シンボリックリンクは isFile() が false
      const note = await readNoteFile(dir, m[1]);
      if (note) notes.push(note);
    }
    return notes.sort(byCreatedDesc);
  }

  return {
    root,
    notesDir,

    async check() {
      await ensureReady('read');
      return true;
    },

    async recent(limit = 3) {
      return (await listAll()).slice(0, limit);
    },

    async search(query, limit = 10) {
      const terms = normalizeForSearch(query).split(/\s+/).filter(Boolean);
      if (terms.length === 0) return [];
      const hits = (await listAll()).filter((n) => {
        const hay = normalizeForSearch(`${n.title}\n${n.body}\n${n.tags.join(' ')}`);
        return terms.every((t) => hay.includes(t));
      });
      return hits.slice(0, limit);
    },

    async get(id) {
      if (typeof id !== 'string' || !ID_RE.test(id)) return null;
      const dir = await ensureReady('read');
      if (!dir) return null;
      return readNoteFile(dir, id);
    },

    async create(input) {
      const title = oneLine(input && input.title);
      const body = String((input && input.body) ?? '').replace(/\r\n/g, '\n');
      const tags = parseTags(input && input.tags);
      if (!title) throw new ValidationError('タイトルを入力してください。');
      if (codePointLength(title) > NOTE_LIMITS.title) throw new ValidationError(`タイトルは ${NOTE_LIMITS.title} 文字までです。`);
      if (codePointLength(body) > NOTE_LIMITS.body) throw new ValidationError(`本文は ${NOTE_LIMITS.body} 文字までです。`);
      if (tags.length > NOTE_LIMITS.tags) throw new ValidationError(`タグは ${NOTE_LIMITS.tags} 個までです。`);
      if (tags.some((t) => codePointLength(t) > NOTE_LIMITS.tag)) throw new ValidationError(`タグは 1 つ ${NOTE_LIMITS.tag} 文字までです。`);

      const dir = await ensureReady('write');
      const note = { id: crypto.randomUUID(), title, created: now().toISOString(), tags, body };
      const finalPath = path.join(dir, `${note.id}.md`);
      const tmpPath = path.join(dir, `.tmp-${note.id}.partial`);
      let fh;
      try {
        fh = await fs.open(tmpPath, 'wx');
        await fh.writeFile(serializeNote(note), 'utf8');
        await fh.sync();
        await fh.close();
        fh = null;
        await fs.rename(tmpPath, finalPath);
      } catch (err) {
        if (fh) await fh.close().catch(() => {});
        await fs.unlink(tmpPath).catch(() => {});
        throw mapFsError(err, 'write');
      }
      return note;
    },
  };
}

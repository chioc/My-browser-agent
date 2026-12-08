// 送信確認 ID：短時間有効・一回限り。確定した送信内容をサーバー側だけに保持する。
import crypto from 'node:crypto';

export function createConfirmationStore({ ttlMs = 10 * 60 * 1000, now = Date.now, max = 50 } = {}) {
  const map = new Map();

  function sweep() {
    const t = now();
    for (const [id, e] of map) if (e.expiresAt <= t) map.delete(id);
    while (map.size > max) map.delete(map.keys().next().value);
  }

  return {
    create(entry) {
      sweep();
      const id = crypto.randomUUID();
      const expiresAt = now() + ttlMs;
      map.set(id, { ...entry, expiresAt });
      return { id, expiresAt };
    },
    /** 取り出すと同時に無効化する（同じ ID で二度は送れない） */
    take(id) {
      sweep();
      if (typeof id !== 'string') return null;
      const e = map.get(id);
      if (!e) return null;
      map.delete(id);
      return e;
    },
    cancel(id) {
      return typeof id === 'string' && map.delete(id);
    },
    get size() {
      sweep();
      return map.size;
    },
  };
}

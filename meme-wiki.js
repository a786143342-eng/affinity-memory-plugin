/**
 * 梗百科：查、列、加、改、删。
 *
 * 库是节点自带的 sqlite。查走 memes.js（只读索引，快）；
 * 改、删、加走这里的可写连接，一次一条，改完刷新索引。
 *
 * 规矩：词条是数据，不是我的记忆。改词条不动好感、不动记事。
 */

import { DatabaseSync } from 'node:sqlite';
import { existsSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { entry, search, stats as memesStats, resetIndex } from './memes.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DB_PATH = join(HERE, 'data', 'memes.db');

let w = null;

function writable() {
  if (w) return w;
  if (!existsSync(DB_PATH)) return null;
  try {
    w = new DatabaseSync(DB_PATH);
    return w;
  } catch {
    return null;
  }
}

function closeWritable() {
  try { w?.close(); } catch { /* 关不掉就算了 */ }
  w = null;
  // 库改过了，让读那边的索引重建
  try { resetIndex(); } catch { /* 重建不了下次再说 */ }
}

function backup() {
  try {
    copyFileSync(DB_PATH, `${DB_PATH}.bak-${Date.now()}`);
    return true;
  } catch {
    return false;
  }
}

/** 库里一共多少条；开关要看这个。 */
export function stats() {
  return memesStats();
}

/** 单个词条全文。 */
export function get(title) {
  const row = entry(String(title || '').trim());
  if (!row) return null;
  return {
    title: row.title,
    summary: row.summary || '',
    usage: row.usage || '',
    origin: row.origin || '',
    tags: row.tags || '',
    aliases: row.aliases || '',
  };
}

/** 列一页，供设置页翻。按标题排序。 */
export function list({ query = '', limit = 50, offset = 0 } = {}) {
  const d = writable();
  if (!d) return { items: [], total: 0, available: false };
  const lim = Math.max(1, Math.min(200, Number(limit) || 50));
  const off = Math.max(0, Number(offset) || 0);
  const q = String(query || '').trim();
  try {
    if (q) {
      const like = `%${q}%`;
      const total = d.prepare('SELECT COUNT(*) c FROM memes WHERE title LIKE ? OR aliases LIKE ? OR tags LIKE ?').get(like, like, like).c;
      const rows = d.prepare('SELECT title, tags, substr(summary,1,80) s FROM memes WHERE title LIKE ? OR aliases LIKE ? OR tags LIKE ? ORDER BY title LIMIT ? OFFSET ?').all(like, like, like, lim, off);
      return { items: rows, total, available: true };
    }
    const total = d.prepare('SELECT COUNT(*) c FROM memes').get().c;
    const rows = d.prepare('SELECT title, tags, substr(summary,1,80) s FROM memes ORDER BY title LIMIT ? OFFSET ?').all(lim, off);
    return { items: rows, total, available: true };
  } catch {
    return { items: [], total: 0, available: false };
  }
}

/**
 * 加或改。给了 title 就按标题覆盖（除 slug 外的字段）。
 * 返回 {ok, action}，action 是 added 或 updated。
 */
export function upsert({ title, summary = '', usage = '', origin = '', tags = '', aliases = '' } = {}) {
  const t = String(title || '').trim();
  if (!t) return { ok: false, error: '没有标题' };
  const d = writable();
  if (!d) return { ok: false, error: '词库文件不在' };
  try {
    const exists = d.prepare('SELECT title FROM memes WHERE title = ?').get(t);
    if (exists) {
      d.prepare('UPDATE memes SET summary = ?, usage = ?, origin = ?, tags = ?, aliases = ? WHERE title = ?')
        .run(String(summary), String(usage), String(origin), String(tags), String(aliases), t);
      return { ok: true, action: 'updated', title: t };
    }
    backup();
    d.prepare('INSERT INTO memes (title, slug, tags, usage, origin, other, summary, aliases) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(t, t, String(tags), String(usage), String(origin), '', String(summary), String(aliases));
    return { ok: true, action: 'added', title: t };
  } catch (e) {
    return { ok: false, error: e?.message || '写不进去' };
  } finally {
    // 索引是在只读连接上建的，改完得让它重建
    closeWritable();
  }
}

/** 删一条。删之前自动备份整库。 */
export function remove(title) {
  const t = String(title || '').trim();
  if (!t) return { ok: false, error: '没有标题' };
  const d = writable();
  if (!d) return { ok: false, error: '词库文件不在' };
  try {
    const row = d.prepare('SELECT title FROM memes WHERE title = ?').get(t);
    if (!row) return { ok: false, error: `库里没有「${t}」` };
    const backed = backup();
    d.prepare('DELETE FROM memes WHERE title = ?').run(t);
    return { ok: true, backed, title: t };
  } catch (e) {
    return { ok: false, error: e?.message || '删不掉' };
  } finally {
    closeWritable();
  }
}

/** 模糊找几条，供"是不是想找这个"。 */
export function like(query, n = 5) {
  return search(String(query || ''), Math.max(1, Math.min(10, Number(n) || 5)));
}


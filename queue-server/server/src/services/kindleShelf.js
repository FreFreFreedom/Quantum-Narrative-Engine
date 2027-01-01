// His books on the Mac (his ask, 2026-12-31): a copy of whatever goes to the Kindle waits here
// until the Mac collects it into its "My books" folder (the extension's books-mac.js), then is
// deleted. A waiting room, not a library: this volume is small and the database shares it.
// Every road to the Kindle passes through kindle.js, so the copy is taken there.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DB_PATH } from '../db/schema.js';

const DIR = path.join(path.dirname(DB_PATH), 'shelf');
const ROOM_LEFT = 120 * 1024 * 1024; // a book never takes the database's last space
let db = null;

export function bindKindleShelf(database) {
  db = database;
  db.exec(`CREATE TABLE IF NOT EXISTS kindle_shelf (id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL DEFAULT '',
    bytes INTEGER NOT NULL, cover TEXT, added_at TEXT NOT NULL)`);
}

const unesc = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
const attr = (tag, name) => unesc((tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i')) || [])[1] || '');

// Title, author and cover picture, out of the book's own description file.
export function describeEpub(files) {
  const opf = files.find((f) => /\.opf$/i.test(f.name));
  if (!opf) return { title: '', author: '', cover: null };
  const x = opf.data.toString('utf8');
  const pick = (t) => unesc((x.match(new RegExp(`<dc:${t}[^>]*>([^<]+)<`, 'i')) || [])[1] || '').trim();
  const items = x.match(/<item\b[^>]*>/gi) || [];
  const meta = (x.match(/<meta\b[^>]*>/gi) || []).find((m) => attr(m, 'name') === 'cover');
  const it = items.find((i) => /\bcover-image\b/.test(attr(i, 'properties')))
    || (meta && items.find((i) => attr(i, 'id') === attr(meta, 'content') && /^image\//.test(attr(i, 'media-type'))))
    || items.find((i) => /^image\/(jpe?g|png)/.test(attr(i, 'media-type')) && /cover/i.test(attr(i, 'id') + attr(i, 'href')));
  let cover = null;
  if (it) {
    let href = attr(it, 'href'); try { href = decodeURIComponent(href); } catch { /* as written */ }
    const at = path.posix.join(path.posix.dirname(opf.name), href);
    const f = files.find((q) => q.name === at), type = attr(it, 'media-type');
    if (f && /^image\/(jpe?g|png|gif|webp)$/.test(type)) cover = { type, data: f.data };
  }
  return { title: pick('title'), author: pick('creator'), cover };
}

const fileOf = (id) => path.join(DIR, id + '.epub'), coverOf = (id) => path.join(DIR, id + '.cover');
const clean = (id) => (/^[0-9a-f]{16}$/.test(String(id)) ? String(id) : null);

// The same title by the same author is the same book: a second send replaces the first.
// Never throws: a copy that could not be kept must not stop the book reaching the Kindle.
export function keepOnShelf(buf, files, name = '') {
  try {
    if (!db) return null;
    const d = describeEpub(files), title = (d.title || name || 'Book').slice(0, 300), author = d.author.slice(0, 200);
    fs.mkdirSync(DIR, { recursive: true });
    const disk = fs.statfsSync(DIR);
    if (disk.bavail * disk.bsize - buf.length < ROOM_LEFT) { console.error('[shelf] disk nearly full, not kept:', title); return null; }
    const id = createHash('sha256').update((title + '\n' + author).toLowerCase()).digest('hex').slice(0, 16);
    fs.writeFileSync(fileOf(id) + '.new', buf); fs.renameSync(fileOf(id) + '.new', fileOf(id));
    if (d.cover) fs.writeFileSync(coverOf(id), d.cover.data); else fs.rmSync(coverOf(id), { force: true });
    db.prepare(`INSERT INTO kindle_shelf (id, title, author, bytes, cover, added_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, author=excluded.author, bytes=excluded.bytes, cover=excluded.cover, added_at=excluded.added_at`)
      .run(id, title, author, buf.length, d.cover ? d.cover.type : null, new Date().toISOString());
    return { id, title, author };
  } catch (e) { console.error('[shelf] not kept:', e?.message || e); return null; }
}

export function shelfList() {
  return db.prepare(`SELECT id, title, author, bytes, cover IS NOT NULL AS cover, added_at FROM kindle_shelf ORDER BY added_at DESC`).all();
}
export function shelfFile(id) { const k = clean(id); return k && fs.existsSync(fileOf(k)) ? fileOf(k) : null; }
export function shelfCover(id) {
  const k = clean(id), row = k && db.prepare(`SELECT cover FROM kindle_shelf WHERE id=?`).get(k);
  return row?.cover && fs.existsSync(coverOf(k)) ? { file: coverOf(k), type: row.cover } : null;
}
export function dropFromShelf(id) {
  const k = clean(id); if (!k) return false;
  fs.rmSync(fileOf(k), { force: true }); fs.rmSync(coverOf(k), { force: true });
  return db.prepare(`DELETE FROM kindle_shelf WHERE id=?`).run(k).changes > 0;
}

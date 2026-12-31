// The Ascension Glossary (ascensionglossary.com), all 3,409 pages, saved 2026-12-31 at his ask
// ("read everything so I can ask questions about it with Gemini or the Room"). Far too big to
// send whole (about 5 million tokens), so the pages are searched and only the passages that
// answer his message ride along. Like the thinkers' library (thinkers.js), it joins only once
// he names the glossary in this conversation, then stays for the rest of it.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const FILE = new URL('../../../data-seed/glossary/ascension_glossary.json.gz', import.meta.url);
const BUDGET = 24000; // characters of passages per answer
const CHUNK = 2800;

export const namesGlossary = (t = '') =>
  /ascension\s*glossary|\bthe\s+glossary\b|\bglossary\b.*\b(say|says|said|according)|lisa\s+renee|energetic\s+synthesis/i.test(t);

const STOP = new Set(`the and for are but not you your with this that what which who whom whose when where why how does did doing done can could would should will shall may might must have has had having been being was were is am its it's into onto from about above below over under than then them they their there here these those some such very just also only even more most much many any all each every both other another our ours out off own same too again once his her hers him she he i me my mine we us an a of to in on at by as or if so do be no yes say says said tell told according glossary ascension lisa renee energetic synthesis page pages site website please thanks thank like know think want really maybe okay ok`.split(/\s+/));

let index = null; // { db, titles: [{t, lower}] } or { fail: true }

function chunksOf(page) {
  const out = [];
  const parts = page.x.split(/\n(?=#{2,4} )/);
  for (const part of parts) {
    const m = part.match(/^#{2,4} (.*)\n?/);
    const head = m ? m[1].trim() : '';
    let body = m ? part.slice(m[0].length) : part;
    while (body.length > CHUNK) {
      let cut = body.lastIndexOf('\n', CHUNK);
      if (cut < CHUNK / 2) cut = body.lastIndexOf('. ', CHUNK) + 1;
      if (cut <= 0) cut = CHUNK;
      out.push({ head, body: body.slice(0, cut).trim() });
      body = body.slice(cut);
    }
    if (body.trim()) out.push({ head, body: body.trim() });
  }
  return out;
}

function load() {
  if (index) return index;
  try {
    const pages = JSON.parse(gunzipSync(readFileSync(FILE)).toString('utf8'));
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE VIRTUAL TABLE g USING fts5(title, head, body, pos UNINDEXED, tokenize='porter unicode61 remove_diacritics 2')`);
    const ins = db.prepare('INSERT INTO g (title, head, body, pos) VALUES (?, ?, ?, ?)');
    db.exec('BEGIN');
    for (const p of pages) chunksOf(p).forEach((c, i) => ins.run(p.t, c.head, c.body, i));
    db.exec('COMMIT');
    const titles = pages.map((p) => ({ t: p.t, lower: p.t.toLowerCase() })).filter((x) => x.lower.length >= 4);
    index = { db, titles };
  } catch (e) {
    console.warn('[glossary] not loaded:', e.message);
    index = { fail: true };
  }
  return index;
}

const words = (t) => [...new Set(String(t || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])].filter((w) => !STOP.has(w));

/** Passages from the glossary that answer this text, or '' when nothing matches. */
export function searchGlossary(text, budget = BUDGET) {
  const ix = load();
  if (ix.fail) return '';
  // "ascension glossary" itself must not bring the page called Ascension.
  const lower = String(text || '').toLowerCase().replace(/ascension\s*glossary|lisa\s+renee|energetic\s+synthesis/g, ' ');
  const picked = [];
  const seen = new Set();
  let used = 0;
  const add = (r) => {
    if (/^see also/i.test(r.head || '')) return; // a list of links, nothing said
    const key = `${r.title}#${r.pos}`;
    if (seen.has(key)) return;
    const piece = `\n--- ${r.title}${r.head ? ` · ${r.head}` : ''} ---\n${r.body}`;
    if (used + piece.length > budget) return;
    seen.add(key); used += piece.length; picked.push(piece);
  };
  // A page he names by its title comes first: its opening, then its best passages.
  const named = ix.titles.filter((x) => new RegExp(`(^|[^\\p{L}])${x.lower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'u').test(lower))
    .sort((a, b) => b.lower.length - a.lower.length).slice(0, 4);
  const first = ix.db.prepare('SELECT title, head, body, pos FROM g WHERE title = ? ORDER BY pos LIMIT 2');
  for (const n of named) for (const r of first.all(n.t)) add(r);
  const w = words(lower);
  if (w.length) {
    const q = w.map((x) => `"${x.replace(/"/g, '')}"`).join(' OR ');
    try {
      const rows = ix.db.prepare(`SELECT title, head, body, pos FROM g WHERE g MATCH ? ORDER BY bm25(g, 8.0, 3.0, 1.0) LIMIT 40`).all(q);
      for (const r of rows) add(r);
    } catch (e) { console.warn('[glossary] search failed:', e.message); }
  }
  return picked.join('\n');
}

/** For the Room: once one of his messages here names the glossary, the passages that answer his latest one. */
export function glossaryBlock(msgs, latest) {
  const mine = msgs.filter((m) => m.role === 'user' && m.kind === 'chat');
  if (!mine.some((m) => namesGlossary(m.text))) return '';
  // A short follow-up ("and what about him?") is searched with the message before it too.
  const q = words(latest).length >= 3 ? latest : mine.slice(-2).map((m) => m.text).join('\n');
  const found = searchGlossary(q);
  if (!found) return '';
  return `\n=== THE ASCENSION GLOSSARY (ascensionglossary.com, Lisa Renee): the passages that bear on his message ===\nHe is asking what the glossary says. Answer from these passages, faithful to what they say, and name the page a thing comes from. If they do not cover it, say so plainly rather than filling in.\n${found}`;
}

// The library map (his ask, 2026-12-31: "build the map", then "recycle the logic of this map
// to include Grayham, Dan Winter and Bentov"). One map over everything he reads by name in the
// Room:
//   - the Ascension Glossary, 3,409 pages, joined by its own 73,000 links between pages;
//   - the idea cards of Forscutt, Winter and Bentov (data-seed/docs/*_idea_cards.md);
//   - bridges, found for free: a glossary page whose name appears in a card joins the two, so a
//     card of Winter's on the golden mean meets the glossary's page on it.
// A question finds its pages by words, then the map widens it: pages linked to the ones found,
// and every other page that mentions what he named (the "everything about X" questions that a
// plain search misses). No model call builds or reads the map.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const GLOSSARY = new URL('../../../data-seed/glossary/ascension_glossary.json.gz', import.meta.url);
const CARDS = {
  forscutt: { who: 'Grayham Forscutt', file: new URL('../../../data-seed/docs/forscutt_idea_cards.md', import.meta.url) },
  winter: { who: 'Dan Winter', file: new URL('../../../data-seed/docs/winter_idea_cards.md', import.meta.url) },
  bentov: { who: 'Itzhak Bentov', file: new URL('../../../data-seed/docs/bentov_idea_cards.md', import.meta.url) },
};
export const THINKERS = Object.keys(CARDS);
const CHUNK = 2800;

const STOP = new Set(`the and for are but not you your with this that what which who whom whose when where why how does did doing done can could would should will shall may might must have has had having been being was were is am its it's into onto from about above below over under than then them they their there here these those some such very just also only even more most much many any all each every both other another our ours out off own same too again once his her hers him she he i me my mine we us an a of to in on at by as or if so do be no yes say says said tell told according glossary ascension lisa renee energetic synthesis page pages site website please thanks thank like know think want really maybe okay ok everything anything mean means meant explain explains mention mentions mentioned list talk talks about forscutt grayham graham winter dan bentov itzhak thinkers library`.split(/\s+/));
const words = (t) => [...new Set(String(t || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])].filter((w) => !STOP.has(w));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let M = null; // the map, built once on first use

function chunksOf(text) {
  const out = [];
  for (const part of text.split(/\n(?=#{2,4} )/)) {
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

function readCards(key) {
  const { who, file } = CARDS[key];
  const cards = [];
  let topic = '';
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const h = line.match(/^##\s+(.*)/);
    if (h) { topic = h[1].trim(); continue; }
    const c = line.match(/^- \*\*(.+?)\*\*\s*(.*)$/);
    if (!c) continue;
    const text = c[2].replace(/\s*\[[^\]]*\]\([^)]+\)/g, '').replace(/\*\*/g, '').trim();
    cards.push({ col: key, who, topic, title: c[1].replace(/\.$/, '').trim(), text });
  }
  return cards;
}

function build() {
  const pages = JSON.parse(gunzipSync(readFileSync(GLOSSARY)).toString('utf8'));
  const page = new Map(pages.map((p) => [p.t, { t: p.t, x: p.x, out: p.l || [], back: [], cards: [] }]));
  for (const p of page.values()) for (const l of p.out) page.get(l)?.back.push(p.t);

  const cards = THINKERS.flatMap((k) => { try { return readCards(k); } catch (e) { console.warn('[map] cards not read:', k, e.message); return []; } });
  cards.forEach((c, i) => { c.id = i; c.bridges = []; });

  // Bridges: a glossary page named in a card. Names that turn up in more than 3% of the cards
  // ("Light", "Time") are too common to mean a real meeting, and short single words are skipped.
  const byLower = new Map();
  for (const t of page.keys()) {
    const k = t.toLowerCase();
    const multi = /\s/.test(k);
    if (k.length >= (multi ? 6 : 5)) byLower.set(k, t);
  }
  const hits = new Map(); // title -> card ids
  for (const c of cards) {
    const toks = `${c.title} ${c.text}`.toLowerCase().match(/[\p{L}\p{N}'-]+/gu) || [];
    const found = new Set();
    for (let i = 0; i < toks.length; i++) {
      let g = '';
      for (let n = 0; n < 5 && i + n < toks.length; n++) {
        g = n ? `${g} ${toks[i + n]}` : toks[i];
        const t = byLower.get(g) || byLower.get(g.replace(/s$/, ''));
        if (t) found.add(t);
      }
    }
    for (const t of found) { if (!hits.has(t)) hits.set(t, []); hits.get(t).push(c.id); }
  }
  const cap = Math.max(4, Math.round(cards.length * 0.03));
  for (const [t, ids] of hits) {
    if (ids.length > cap) continue;
    page.get(t).cards.push(...ids);
    for (const id of ids) cards[id].bridges.push(t);
  }

  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE VIRTUAL TABLE g USING fts5(title, head, body, col UNINDEXED, ref UNINDEXED, pos UNINDEXED, tokenize='porter unicode61 remove_diacritics 2')`);
  const ins = db.prepare('INSERT INTO g (title, head, body, col, ref, pos) VALUES (?, ?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  for (const p of page.values()) chunksOf(p.x).forEach((c, i) => ins.run(p.t, c.head, c.body, 'glossary', p.t, i));
  for (const c of cards) ins.run(c.title, c.topic, c.text, c.col, String(c.id), 0);
  db.exec('COMMIT');
  const titles = [...page.keys()].map((t) => ({ t, re: new RegExp(`(^|[^\\p{L}])${esc(t.toLowerCase())}($|[^\\p{L}])`, 'u') })).filter((x) => x.t.length >= 4);
  return { page, cards, db, titles };
}

function map() {
  if (M) return M;
  try { M = build(); } catch (e) { console.warn('[map] not built:', e.message); M = { fail: true }; }
  return M;
}

// The paragraphs of a page that name a title, for "everything about X".
function mentionsIn(text, title) {
  const re = new RegExp(`(^|[^\\p{L}])${esc(title)}($|[^\\p{L}])`, 'iu');
  // Only the sentence or so around the name: whole paragraphs left room for six pages.
  return text.split(/\n+/).filter((l) => re.test(l) && !/^#/.test(l)).map((l) => {
    const at = l.search(re);
    if (l.length <= 320) return l.trim();
    const from = Math.max(0, at - 130);
    return `${from ? '…' : ''}${l.slice(from, from + 320).trim()}…`;
  });
}

const BROAD = /\b(everything|all|every|each|list|whole|overall|across|mentions?|connected|links?|related|toutes?|tous|tout)\b/i;
const card = (c) => `\n--- ${c.who} · ${c.topic}: ${c.title} ---\n${c.text}`;

/**
 * What the map holds on this text. cols: which shelves to search ('glossary' and/or thinker keys).
 * Returns { text, named, pages } — text is '' when nothing bears on it.
 */
export function searchMap(text, { cols = ['glossary'], budget = 26000, bridges = true } = {}) {
  const m = map();
  if (m.fail) return { text: '', named: [], pages: [] };
  const lower = String(text || '').toLowerCase().replace(/ascension\s*glossary|lisa\s+renee|energetic\s+synthesis/g, ' ');
  const useGlossary = cols.includes('glossary');
  const thinkerCols = cols.filter((c) => CARDS[c]);
  const parts = { pages: [], mentions: [], cards: [] };
  const seen = new Set();
  let used = 0;
  const take = (key, piece, into) => {
    if (seen.has(key) || used + piece.length > budget) return false;
    seen.add(key); used += piece.length; parts[into].push(piece); return true;
  };
  const chunk = (r) => `\n--- ${r.title}${r.head ? ` · ${r.head}` : ''} ---\n${r.body}`;

  // 1. Pages he names by their title.
  const named = useGlossary ? m.titles.filter((x) => x.re.test(lower)).sort((a, b) => b.t.length - a.t.length).slice(0, 4).map((x) => x.t) : [];
  const first = m.db.prepare(`SELECT title, head, body, ref, pos FROM g WHERE col = 'glossary' AND ref = ? ORDER BY pos LIMIT 2`);
  for (const t of named) for (const r of first.all(t)) take(`${r.ref}#${r.pos}`, chunk(r), 'pages');

  // 2. Words, across the shelves asked for, ranked; a page linked to a named one counts for more.
  const w = words(lower);
  let rows = [];
  if (w.length) {
    const q = w.map((x) => `"${x.replace(/"/g, '')}"`).join(' OR ');
    const where = cols.map(() => '?').join(',');
    const sql = `SELECT title, head, body, col, ref, pos, bm25(g, 8.0, 3.0, 1.0) AS s FROM g WHERE g MATCH ? AND col IN (${where}) ORDER BY s LIMIT ?`;
    // Words that stand together in his message ("golden mean") are searched together first:
    // alone, "golden" finds the Golden Eagle Grid.
    const toks = lower.match(/[\p{L}\p{N}]+/gu) || [];
    const pairs = [];
    for (let i = 0; i + 1 < toks.length; i++) {
      if (toks[i].length >= 3 && toks[i + 1].length >= 3 && !STOP.has(toks[i]) && !STOP.has(toks[i + 1])) pairs.push(`"${toks[i]} ${toks[i + 1]}"`);
    }
    try {
      const got = new Set();
      const add = (list) => { for (const r of list) { const k = `${r.ref}#${r.pos}`; if (!got.has(k)) { got.add(k); rows.push(r); } } };
      if (pairs.length) add(m.db.prepare(sql).all(pairs.join(' OR '), ...cols, 40));
      add(m.db.prepare(sql).all(q, ...cols, 80));
    } catch (e) { console.warn('[map] search failed:', e.message); }
  }
  const near = new Set();
  for (const t of named) { const p = m.page.get(t); p?.out.forEach((x) => near.add(x)); p?.back.forEach((x) => near.add(x)); }
  const topPages = [...new Set(rows.filter((r) => r.col === 'glossary').map((r) => r.ref))].slice(0, 3);
  for (const t of topPages) { const p = m.page.get(t); p?.out.forEach((x) => near.add(x)); p?.back.forEach((x) => near.add(x)); }
  const scored = rows.map((r, i) => ({ r, s: 1 / (i + 5) + (r.col === 'glossary' && near.has(r.ref) ? 0.08 : 0) }))
    .filter(({ r }) => !/^see also/i.test(r.head || ''))
    .sort((a, b) => b.s - a.s);

  // "Everything about X": fewer whole passages, more of the other pages that name it.
  const pageBudget = budget * (!useGlossary ? 0.85 : named.length && BROAD.test(text) ? 0.35 : 0.62);
  for (const { r } of scored) {
    if (used > pageBudget) break;
    if (r.col === 'glossary') take(`${r.ref}#${r.pos}`, chunk(r), 'pages');
    else take(`c${r.ref}`, card(m.cards[+r.ref]), 'cards');
  }

  // 3. Everywhere else the named thing is spoken of: pages that link to it, the lines that name it.
  if (useGlossary && named.length) {
    const room = BROAD.test(text) ? budget * 0.9 : budget * 0.8;
    for (const t of named) {
      // The pages that speak of it most come first, not the first letters of the alphabet.
      const ranked = m.page.get(t).back.map((from) => ({ from, lines: mentionsIn(m.page.get(from).x, t) }))
        .filter((x) => x.lines.length).sort((a, b) => b.lines.length - a.lines.length);
      for (const { from, lines: all } of ranked) {
        if (used > room) break;
        const lines = all.slice(0, 2);
        if (lines.length) take(`m${from}>${t}`, `\n· ${from}: ${lines.join(' … ')}`, 'mentions');
      }
    }
  }

  // 4. Where the thinkers touch the same pages.
  if (bridges && useGlossary) {
    const ids = [...new Set([...named, ...topPages].flatMap((t) => m.page.get(t)?.cards || []))].slice(0, 6);
    for (const id of ids) take(`c${id}`, card(m.cards[id]), 'cards');
  }

  const out = [];
  if (parts.pages.length) out.push(parts.pages.join('\n'));
  if (parts.mentions.length) out.push(`\nOther pages that speak of ${named.join(', ')}:${parts.mentions.join('')}`);
  if (parts.cards.length) out.push(`\n${useGlossary ? 'Where Forscutt, Winter or Bentov touch the same things' : 'Their idea cards on this'}:${parts.cards.join('\n')}`);
  return { text: out.join('\n'), named, pages: [...new Set([...named, ...topPages])] };
}

export function mapStats() {
  const m = map();
  if (m.fail) return null;
  let links = 0; for (const p of m.page.values()) links += p.out.length;
  const bridged = m.cards.filter((c) => c.bridges.length).length;
  return { pages: m.page.size, links, cards: m.cards.length, bridgedCards: bridged, bridges: m.cards.reduce((a, c) => a + c.bridges.length, 0) };
}

// The Google Doc his Gemini skill (antoine-qne) reads, kept current by the server itself
// (2026-12-27). He asked never to re-upload vision files to Gemini by hand again, so the
// skill carries no uploaded copies at all: it reads ONE Google Doc, and this rewrites it
// whenever what goes into it changes — the Room's paradigm facts, plus the full text of
// ontology.md and fractal_operational_core.md as they stand in this deploy. A deploy that
// changes either file, or a new Room fact, reaches Gemini within minutes; nothing else.
//
// The write goes through his Apps Script web app "QNE to Gemini" ({ key, text } → the doc).
// Its address and key live in app_kv under 'gemini_doc', set once over PUT
// /api/gemini-doc/settings — so only production (whose DB holds them) ever writes, and a
// local preview or review boot with an empty DB stays silent. No model call, no credits.
// This replaced the runner's pushGeminiDoc, which only ran while the Mac runner was on
// current code and only carried the Room facts.
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { listFacts } from './mind.js';
import { renderVisionFrom } from './mindMirror.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DOCS_DIR = resolve(__dirname, '../../../data-seed/docs');
// living_geometry_library.md (2026-12-30): the thinkers close to his vision, joined in plain words.
const VISION_FILES = ['fractal_operational_core.md', 'ontology.md', 'living_geometry_library.md'];
// How he explores (2026-12-27, his ask). Context about him, never a rule about how to answer,
// and no examples: models copy the surface of an example into unrelated answers.
const HOW_HE_EXPLORES = `Antoine loves full speculation. When he brings a symbolic, esoteric or far-future idea, he already knows it is speculative; whether it is real is not his question there. For him such an idea is a place to enter and look out from, and what delights him is seeing how far it goes from the inside. A pause to sort the real from the unreal takes him out of that place. When he does want to know whether something is true, he asks it plainly, and then he wants the straight answer.

Metaphor over literalism matters deeply to him. He holds a model as a lens rather than as literal physics, and finds it stronger that way: nothing has to be defended or proven, so all the attention goes to what the lens reveals. He picks it up, looks through it, and puts it down when it stops showing anything new.`;
const KEY = 'gemini_doc';
const EVERY_MS = 10 * 60_000;

let db = null;
export function bindGeminiDoc(database) { db = database; }

function read() {
  const row = db.prepare(`SELECT value FROM app_kv WHERE key=?`).get(KEY);
  try { return row ? JSON.parse(row.value) : {}; } catch { return {}; }
}
function write(s) {
  db.prepare(`INSERT INTO app_kv (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
    .run(KEY, JSON.stringify(s));
}

export function geminiDocSettings() {
  const s = read();
  return { url: s.url || '', hasKey: !!s.key, lastSentAt: s.lastSentAt || null, lastChars: s.lastChars || 0, lastError: s.lastError || null };
}
export function saveGeminiDocSettings({ url, key } = {}) {
  const s = read();
  if (typeof url === 'string') s.url = url.trim();
  if (typeof key === 'string' && key.trim()) s.key = key.trim();
  s.lastHash = null; // new destination: send on the next tick even if the text is unchanged
  write(s);
  return geminiDocSettings();
}

export function buildGeminiDocText() {
  const body = renderVisionFrom(listFacts({ activeOnly: true })).split('\n');
  const start = body.findIndex((l) => l.startsWith('## '));
  const parts = [
    '# QNE — the vision, for Gemini', '',
    'Rewritten automatically by the QNE server whenever the vision documents or what the Room has learned change. Do not edit by hand.', '',
    '# How Antoine explores', '', HOW_HE_EXPLORES, '',
    '# Part 1 — What the Room has learned with Antoine', '',
    ...(start >= 0 ? body.slice(start) : body),
  ];
  VISION_FILES.forEach((f, i) => {
    const p = resolve(DOCS_DIR, f);
    if (!existsSync(p)) return;
    parts.push('', '', `# Part ${i + 2} — ${f}`, '', readFileSync(p, 'utf8'));
  });
  return parts.join('\n');
}

export async function pushGeminiDoc({ force = false } = {}) {
  if (!db) return { skipped: 'unbound' };
  const s = read();
  if (!s.url || !s.key) return { skipped: 'not configured' };
  const text = buildGeminiDocText();
  const hash = createHash('sha256').update(text).digest('hex');
  if (!force && hash === s.lastHash) return { skipped: 'unchanged' };
  try {
    const r = await fetch(s.url, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ key: s.key, text }) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    write({ ...read(), lastHash: hash, lastSentAt: new Date().toISOString(), lastChars: text.length, lastError: null });
    return { ok: true, chars: text.length };
  } catch (e) {
    write({ ...read(), lastError: e.message });
    return { error: e.message };
  }
}

export function startGeminiDocSync() {
  const tick = () => pushGeminiDoc().then((r) => { if (r.ok) console.log(`gemini doc: rewritten (${r.chars} chars)`); else if (r.error) console.error('gemini doc:', r.error); }).catch(() => {});
  setTimeout(tick, 45_000).unref();
  setInterval(tick, EVERY_MS).unref();
}

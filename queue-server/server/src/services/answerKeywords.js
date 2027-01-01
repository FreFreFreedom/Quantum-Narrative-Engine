// Every Room answer, again as keyword phrases (his ask, 2026-12-12): the same
// shape as keyword mode, but written beside the full answer instead of in place
// of it, for the Keywords tab in the Room's right column. One Gemini Flash Lite
// call per answer (his pick; ~500 free a day), fired after the answer is saved so
// it never slows the answer down. New answers only — nothing reads old ones.
// Any failure is simply `kw: false` on the message; the tab offers to try again.

import { generateTextDirect } from './ai/text.js';
import * as router from './ai/router.js';

// What a keyword phrase is to him (2026-12-31). He writes them in sequence on paper and the
// layers build a picture; a title, "Quantum Geometry as Consciousness Software", was the form
// he had been looking for. No example goes in the prompt: models copy the example.
export const PHRASE_FORM = `A keyword phrase here is a complete idea, compressed the way a strong title or a note on paper is: no full sentence. It names the real thing the question is about, in its own plain terms, and shows it through a second thing that explains how it works. Someone who has not read anything else understands the idea from that line alone, and sees it. Clear before beautiful, never a riddle. It runs as long as the idea needs, from three words to about twenty-five, and the lengths differ. Read in sequence, the phrases go deeper layer by layer and build one picture. How the two things are joined changes from phrase to phrase.`;

let db = null;
export function bindAnswerKeywords(database) { db = database; }

const MODEL = 'gemini-flash-lite-latest';
const ROOM = new Set(['open', 'side']);
const running = new Set();

const metaOf = (row) => { try { return row?.meta ? JSON.parse(row.meta) || {} : {}; } catch { return {}; } };

// Twenty-five words fit in this, in French too.
export const PHRASE_MAX = 260;

// One phrase per line, whatever shape the model wrote them in.
export function keywordLines(text) {
  return String(text || '').split('\n')
    .map((l) => l.replace(/^\s*([-*•]|\d+[.)])\s+/, '').replace(/^#+\s*/, '').replace(/\*\*?|__/g, '').trim())
    .filter((l) => l && l.length <= PHRASE_MAX)
    .slice(0, 24);
}

// Is this a Room answer worth a keyword version? Not a failure, not a scrap, and
// not an answer that is already in keyword phrases (keyword mode was on).
export function wantsKeywords(convoId, text, meta) {
  if (!db || meta?.failed) return false;
  if (String(text || '').trim().length < 160) return false;
  const convo = db.prepare(`SELECT subject_type FROM convos WHERE id=?`).get(convoId);
  if (!convo || !ROOM.has(convo.subject_type)) return false;
  const ask = db.prepare(`SELECT meta FROM convo_messages WHERE convo_id=? AND role='user' ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(convoId);
  return !metaOf(ask).keywords;
}

function promptFor(answer, question) {
  return `Below is a question and the answer it got. Answer the same question again, but only as a series of keyword phrases whose whole, taken together, captures what the answer means.

${PHRASE_FORM}

- Capture, don't copy: name what the answer is really saying, in your own fresh words. Never lift its sentences or its phrasing; a phrase may use one of its words only when no other word is as exact.
- Each phrase a different idea. Never two phrases that say the same thing in other words.
- Between six and twelve phrases; fewer for a short answer. Most important first.
- The last phrase starts with ✦ and names one direction the answer opens but does not take.
- Write in the same language as the answer.
- One phrase per line and nothing else: no title, no numbering, no bullets, no bold.
${question ? `\nTHE QUESTION:\n${String(question).slice(0, 2000)}\n` : ''}
THE ANSWER:
${String(answer || '').slice(0, 14000)}`;
}

function store(convoId, messageId, kw) {
  const row = db.prepare(`SELECT meta FROM convo_messages WHERE id=? AND convo_id=?`).get(messageId, convoId);
  if (!row) return;
  const meta = metaOf(row);
  delete meta.kwWanted;
  meta.kw = kw;
  db.prepare(`UPDATE convo_messages SET meta=? WHERE id=?`).run(JSON.stringify(meta), messageId);
}

export async function writeKeywords(convoId, messageId) {
  if (!db || running.has(messageId)) return { error: 'busy' };
  const row = db.prepare(`SELECT text, created_at FROM convo_messages WHERE id=? AND convo_id=? AND role='assistant'`).get(messageId, convoId);
  if (!row) return { error: 'not_found' };
  const ask = db.prepare(`SELECT text, meta FROM convo_messages WHERE convo_id=? AND role='user' AND created_at<=? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(convoId, row.created_at);
  const question = ask ? (typeof metaOf(ask).body === 'string' ? metaOf(ask).body : ask.text) : '';
  running.add(messageId);
  try {
    let out = null;
    if (!router.isExhausted('google-ai-studio', MODEL)) {
      out = await generateTextDirect({ prompt: promptFor(row.text, question), provider: 'google-ai-studio', model: MODEL, maxTokens: 1100, label: 'room:keywords', timeoutMs: 30_000 }).catch(() => null);
    }
    const kw = keywordLines(out?.text);
    store(convoId, messageId, kw.length >= 2 ? kw : false);
    return kw.length >= 2 ? { ok: true, kw } : { error: 'no_keywords' };
  } finally {
    running.delete(messageId);
  }
}

// What the Keywords tab polls while an answer's phrases are on their way.
export function keywordsOf(convoId) {
  if (!db) return {};
  const out = {};
  for (const r of db.prepare(`SELECT id, meta FROM convo_messages WHERE convo_id=? AND role='assistant' AND meta LIKE '%"kw%'`).all(convoId)) {
    const m = metaOf(r);
    if (m.kw !== undefined) out[r.id] = m.kw;
    else if (m.kwWanted) out[r.id] = null;
  }
  return out;
}

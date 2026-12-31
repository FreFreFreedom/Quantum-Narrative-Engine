// The thinkers of the living geometry library, in the Room (his ask, 2026-12-30). When he
// names one of them, the library joins the prompt, and it stays for the rest of that
// conversation, so "according to them?" works afterwards. Same as on Gemini, where
// ~/edge-extensions/amazon-author-youtube/gemini-main.js (asksLibrary, LIB) does it. Never sent
// otherwise: with every question it made answers summarise the authors instead of exploring.
import { readFileSync } from 'node:fs';
import { searchMap, THINKERS } from './libraryMap.js';

const FILE = new URL('../../../data-seed/docs/living_geometry_library.md', import.meta.url);

// "winter" alone in small letters is the season.
export const namesThinkers = (t = '') => /\bdan\s+winter\b/i.test(t)
  || /\bWinter\b/.test(t)
  || /geometr(y|ies)\s+librar|forscutt|\bgra(y)?ham\b|bentov|\b(these|the three|three)\s+thinkers\b/i.test(t);

let text = null;
function library() {
  if (text !== null) return text;
  try {
    const md = readFileSync(FILE, 'utf8');
    text = md.slice(md.indexOf('# The anatomy of the universe')) // the intro speaks of QNE: left out
      .split('\n').map((l) => l.trim())
      .filter((l) => l && l !== '---' && !/^(Read more:|Watch:|Source:|Winter's pages are wild)/.test(l))
      .map((l) => l.replace(/\s*\[([^\]]+)\]\([^)]+\)/g, '').replace(/\*\*/g, '').trim())
      .join('\n');
  } catch (e) { console.warn('[thinkers] library not read:', e.message); text = ''; }
  return text;
}

/** The library, when one of his messages in this conversation names them; otherwise nothing. */
export function thinkersBlock(msgs, latest = '') {
  const named = msgs.some((m) => m.role === 'user' && m.kind === 'chat' && namesThinkers(m.text));
  if (!named || !library()) return '';
  // Beyond the joined notes: the idea cards that bear on his latest message, found through the
  // library map (libraryMap.js), so a detail the short notes leave out can still answer him.
  // When he names one or two of them, their own cards first.
  const who = THINKERS.filter((k) => ({ forscutt: /forscutt|\bgra(y)?ham\b/i, winter: /\bdan\s+winter\b|\bWinter\b/, bentov: /bentov/i })[k].test(latest));
  const cards = latest ? searchMap(latest, { cols: who.length ? who : THINKERS, budget: 9000, bridges: false }).text : '';
  return (cards ? `\n=== THEIR IDEA CARDS CLOSEST TO HIS MESSAGE ===\n${cards}` : '') + `\n=== LIVING GEOMETRY: the thought of Grayham Forscutt, Dan Winter and Itzhak Bentov, in short notes ===\nAntoine is asking about them here, so they are heard by name and woven together: where they touch, where they part, and what opens when their ideas meet.\n${library()}`;
}

// The Ascension Glossary (ascensionglossary.com), all 3,409 pages, saved 2026-12-31 at his ask
// ("read everything so I can ask questions about it with Gemini or the Room"). Far too big to
// send whole, so the library map (libraryMap.js) finds what bears on his message: the pages his
// words point to, the pages linked to them, every other page that names what he asked about,
// and where Forscutt, Winter or Bentov touch the same things. Like the thinkers' library, it
// joins only once he names the glossary in this conversation, then stays for the rest of it.
import { searchMap } from './libraryMap.js';

export const namesGlossary = (t = '') =>
  /ascension\s*glossary|\bthe\s+glossary\b|\bglossary\b.*\b(say|says|said|according)|lisa\s+renee|energetic\s+synthesis/i.test(t);

const wordCount = (t) => (String(t || '').match(/[\p{L}\p{N}]{3,}/gu) || []).length;

/** For the Room: once one of his messages here names the glossary, what the map holds on his latest one. */
export function glossaryBlock(msgs, latest) {
  const mine = msgs.filter((m) => m.role === 'user' && m.kind === 'chat');
  if (!mine.some((m) => namesGlossary(m.text))) return '';
  // A short follow-up ("and what about him?") is searched with the message before it too.
  const q = wordCount(latest) >= 6 ? latest : mine.slice(-2).map((m) => m.text).join('\n');
  // "Everything about X" gets a wider reading: every page that names it must have room.
  const broad = /\b(everything|all|every|list|whole|connected|related|toutes?|tous|tout)\b/i.test(latest);
  const found = searchMap(q, { cols: ['glossary'], budget: broad ? 45000 : 26000 }).text;
  if (!found) return '';
  return `\n=== THE ASCENSION GLOSSARY (ascensionglossary.com, Lisa Renee): what bears on his message ===\nHe is asking what the glossary says. Answer from these passages, faithful to what they say, and name the page a thing comes from. The short lines after the pages are every other page that speaks of what he named: use them when he asks about everything connected to it. If the passages do not cover it, say so plainly rather than filling in.\n${found}`;
}

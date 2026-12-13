// The Room reads the web before answering when a question needs facts newer than
// the models know (his ask, 2026-12-12: "I want Gemini models that have no
// cutoff"). Every free Gemini stops learning around January 2025 and Google's own
// search grounding is refused on the free key, so the app searches for them:
// Tavily (free plan, 1,000 searches a month, pay-as-you-go off — it simply stops
// when spent), results handed to whichever model answers, like a pasted link.
//
// Whether to search is one Gemini Flash Lite call that returns NONE or a query;
// with Lite resting, a plain word test stands in. A daily cap keeps the month's
// allowance from going in one evening.

import { generateTextDirect } from './ai/text.js';
import * as router from './ai/router.js';

const LITE = 'gemini-flash-lite-latest';
const DAILY_CAP = 45;
let day = '', used = 0;

const RECENT = /\b(today|tonight|yesterday|latest|newest|current(ly)?|recent(ly)?|right now|nowadays|this (week|month|year)|news|20(2[5-9]|3\d)|just (released|announced|came out)|search (the web|online|for)|look (it |this )?up|google it|still (alive|open|running|available))\b/i;

function today() { return new Date().toISOString().slice(0, 10); }

async function judge(text) {
  if (router.isExhausted('google-ai-studio', LITE)) return null;
  const prompt = `Today is ${today()}. Your knowledge stops around January 2025.
A man sent the message below to an AI he thinks with. Decide whether a good answer needs facts from the web: anything after January 2025, anything that changes (news, releases, prices, who holds a role, what exists now, a recent book, film, model or event), or a fact you would have to guess. Ideas, feelings, interpretation and timeless knowledge need no search.

Reply with exactly one line:
NONE
or
SEARCH: <a short web search, under 12 words, in the message's language>

THE MESSAGE:
${String(text).slice(0, 3000)}`;
  const out = await generateTextDirect({ prompt, provider: 'google-ai-studio', model: LITE, maxTokens: 60, label: 'room:web-judge', timeoutMs: 8000 }).catch(() => null);
  if (!out?.text) return null;
  const m = String(out.text).match(/SEARCH:\s*(.+)/i);
  if (m) return m[1].replace(/["“”]/g, '').trim().slice(0, 200) || false;
  return /\bNONE\b/i.test(out.text) ? false : null;
}

async function tavily(query) {
  const key = process.env.TAVILY_API_KEY;
  if (!key) return null;
  try {
    const r = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ query, max_results: 5, search_depth: 'basic' }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!r.ok) { console.warn('[web] tavily', r.status); return null; }
    const j = await r.json();
    return (j.results || []).filter((x) => x?.url && x?.content).slice(0, 5);
  } catch (e) { console.warn('[web] tavily failed:', e?.message || e); return null; }
}

// Returns null when nothing was searched, or { block, query, sources }.
export async function webBlockFor(text) {
  if (!process.env.TAVILY_API_KEY || !String(text || '').trim()) return null;
  if (day !== today()) { day = today(); used = 0; }
  if (used >= DAILY_CAP) return null;
  let query = await judge(text);
  if (query === null) query = RECENT.test(text) ? String(text).replace(/\s+/g, ' ').trim().slice(0, 300) : false;
  if (!query) return null;
  used++;
  const results = await tavily(query);
  if (!results?.length) return null;
  const lines = results.map((x, i) => `${i + 1}. ${String(x.title || '').slice(0, 160)} (${x.url})${x.published_date ? ` — ${String(x.published_date).slice(0, 16)}` : ''}\n${String(x.content).replace(/\s+/g, ' ').slice(0, 700)}`);
  const block = `\n\n[The app searched the web for "${query}" on ${today()}, because this may need facts newer than what you know. Use them where they help, trust them over your memory for anything recent, and name the source of a fact you take from them:\n${lines.join('\n')}]`;
  return { block, query, sources: results.map((x) => ({ title: String(x.title || x.url).slice(0, 160), url: x.url })) };
}

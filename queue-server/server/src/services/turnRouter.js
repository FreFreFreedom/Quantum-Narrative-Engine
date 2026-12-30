// The Room's turn router — one chat, many lanes.
//
// Every message in a Room thread is answered on a "lane" (which model/provider,
// and whether to look at the actual code first) chosen by a FREE, deterministic
// decision here — the same free-first shape modelPolicy.js uses for Dispatch
// Queue tasks. A tiny judge call breaks the one real tie (app-signal vs
// brainstorm-signal), and the expensive/risky path (dispatching a real coding
// task) is made IMPOSSIBLE for the judge to produce out of nothing: `implement`
// only ever comes from the deterministic soundsLikeTask() heuristic — checked
// against either the current message, or (via soundsLikeConfirmation) a short
// reply confirming a build-shaped assistant turn right before it — plus the
// owner's own click. The one judge that touches this path (judgeConfirmsBuild)
// is gated behind soundsLikeTask(lastAssistantText) already being true, so it
// can only classify a confirmation, never invent a build request on its own.
//
// resolveTurn() returns { intent, lane, repoFacts, why }:
//   intent     one of: forced | about_app | code_read | implement | brainstorm
//   lane       { feature, model, tag, helperTools? } — feature/model feed straight
//               into generateText / generateTextStream; tag is the small label the
//               frontend shows on the message.
//   repoFacts  formatted, free repo-lookup block (or '' when none / runner offline)
//   why        one line of reasoning, kept for debugging and RUN_LOG notes.

import { generateText } from './ai/text.js';
import { runRepoProbe } from './ai/text.js';
import { extractCandidates, formatRepoFacts } from './repoProbe.js';
import { PROVIDERS } from './ai/catalog.js';

// The lanes. `feature` is the ai_settings feature key, used only as a label for
// generateText's per-feature cost/cooldown bookkeeping — the real backend is
// pinned by `provider` (and `account` for the two Claude subscriptions), which
// generateText/generateTextStream now honour directly (plan "chat-model-picker")
// instead of resolving the provider from the feature's AI Settings default.
// `tag` is the display label shown on the message.
const FORCED_LANES = {
  gpt: { feature: 'studio', provider: 'google-ai-studio', model: null, account: null, tag: 'gemini' },
  claude: { feature: 'studio', provider: 'claude-code', model: null, account: null, tag: 'claude' },
  second: { feature: 'studio', provider: 'claude-side', model: null, account: null, tag: 'claude (2nd)' },
  'claude-side': { feature: 'studio', provider: 'claude-side', model: null, account: null, tag: 'claude (2nd)' },
  opencode: { feature: 'studio', provider: 'opencode', model: null, account: null, tag: 'opencode' },
  // Internal: the "Just talk about it" button re-asks on the brainstorm lane
  // without re-triggering implement. Not advertised in /help. Left unpinned
  // (no provider) so it keeps riding whatever 'studio' is configured to today.
  brainstorm: { feature: 'studio', model: null, tag: 'gpt-4.1' },
};

// The cheap, non-metered lane for repo-grounded lookups. 'summary' is an
// ordinary side-pass feature (defaults to the free claude-side/haiku, never the
// paid openai lane), so an about_app turn costs nothing even though it reads the
// code via the probe. Tagged 'git' to surface that the heavy lifting was free git.
const CHEAP_LANE = { feature: 'summary', model: null, tag: 'git' };

const BRAINSTORM_LANE = { feature: 'studio', model: null, tag: 'gpt-4.1' };

// about_app signal: a path- or camelCase-shaped token (extractCandidates does the
// real work) OR one of these phrasings.
// Only words that name the app itself. "where", "how does … work" and "what does … do"
// used to count too and sent almost a third of his thinking questions down the
// code path, with the whole project map attached (audit 2026-10-08).
const ABOUT_APP_PHRASE = /\b(the app|this app|my app|in the app|does the app|the code|the codebase|is there already|what handles|what file|which file|how is .* wired)\b/i;
// A slash in prose ("and/or", "quebec/canada") is not a path; a file is.
const REPO_PATH = /\.[a-z]{1,5}$|^(?:\.?\/)?(?:queue-server|server|src|scripts|plans|public|data-seed|project-docs|\.claude)\//i;
// The judgement words that turn an about_app question into a code-reading job
// (run the helper with Read/Grep/Glob, not just answer from facts).
const JUDGEMENT_WORD = /\b(should we|why\b|is it safe|what would break|what breaks|is this safe|is that safe)\b/i;
// A clear brainstorm character despite an incidental app signal → ask the judge.
const BRAINSTORM_PHRASE = /\b(what if|imagine|i wonder|how about|dream|story|poem|philosoph|idea|let'?s think|brainstorm|feel|think about|what would you|your take)\b/i;

// Free heuristic, ported verbatim from fmcns_navigator.html#soundsLikeTask so the
// Room's router and the composer chip agree on what "build it" means. This is the
// ONLY thing that may ever produce `implement` — the judge below is barred from it.
function soundsLikeTask(text) {
  const t = (text || '').trim().toLowerCase();
  // No length cap: a long dictated message ("...so can you just remove them from
  // there...") was being silently dropped past 220 chars even though it plainly
  // named a marker. The cost of a false positive here is just a discardable
  // proposal (Send to Claude Code/OpenCode/Just talk about it), never a dispatch —
  // far cheaper than missing a real request. Found in real use, 2026-08-24.
  if (!t) return false;
  const markers = ['fix', 'change', 'remove', 'make it ', 'get it working', "doesn't work", 'does not work', 'broken', 'bug', 'update the ', 'the button', 'the page', 'when i click', 'the header', 'the flow', 'the queue', 'the graph', 'the tab ', 'add a ', 'add an ', 'add the ', 'build a ', 'create a ', 'implement'];
  return markers.some((m) => t.indexOf(m) !== -1);
}

// A short reply that only means something read against the turn before it — "do it",
// "go ahead", "can you perform this" don't carry any task-shaped words of their own.
function soundsLikeConfirmation(text) {
  const t = (text || '').trim().toLowerCase();
  if (!t || t.length > 80) return false;
  return /^(yes|yeah|yep|sure|ok|okay|do it|go ahead|please do|let'?s do it|do that|can you (do|perform|implement|build) (this|that|it))\b/.test(t);
}

// Confirmation-judge: only ever consulted when soundsLikeTask(lastAssistantText) is
// already true (see resolveTurn step 3) — it may classify the CURRENT short reply as
// confirming or not, never independently produce `implement` on its own signal.
// Same shape as judgeAppVsBrainstorm: tiny prompt, tiny maxTokens, fail-safe default.
async function judgeConfirmsBuild(text, priorText) {
  const prompt = [
    'The previous assistant message proposed a concrete change to make. Does this next',
    'user message mean "yes, go ahead and build that"? Reply with EXACTLY one word: yes',
    'or no. If unsure, answer no.\n\n',
    `Assistant said:\n${String(priorText || '').slice(0, 800)}\n\n`,
    `User replied:\n${String(text || '').slice(0, 200)}`,
  ].join('');
  try {
    const out = await generateText({ prompt, feature: 'judge', maxTokens: 10, label: 'turnRouter:confirm' });
    if (out.error) return false;
    return /\byes\b/i.test(String(out.text || '').trim());
  } catch {
    return false;
  }
}

// Pull a few significant words out of a phrase-only about_app question so the
// probe has something to grep, when no path/identifier token is present.
function phraseKeywords(text) {
  const stop = new Set([
    'where', 'does', 'the', 'app', 'there', 'already', 'what', 'handles', 'how',
    'work', 'this', 'that', 'is', 'are', 'do', 'you', 'your', 'our', 'about',
    'with', 'from', 'into', 'for', 'and', 'or', 'a', 'an', 'to', 'of', 'in', 'on',
    'it', 'we', 'i', 'should', 'why', 'safe', 'break', 'would', 'can', 'could',
    'its', 'get', 'make', 'file', 'files', 'app', 'does',
  ]);
  return String(text || '').toLowerCase()
    .split(/[^a-z0-9_]+/i)
    .filter((w) => w.length >= 4 && !stop.has(w.toLowerCase()))
    .slice(0, 8);
}

// The one tie-breaker: a message that both looks like an app question AND a
// brainstorm. The judge may answer ONLY 'app' or 'brainstorm' — never
// 'implement' — so a confused message can never quietly become a queued task.
async function judgeAppVsBrainstorm(text) {
  const prompt = [
    'A chat message in a research tool may be (a) a question about how the app\'s own',
    'code works, or (b) an open-ended brainstorming question. Reply with EXACTLY one',
    'word: app or brainstorm. If unsure, answer brainstorm.\n\n',
    `Message:\n${String(text || '').slice(0, 1500)}`,
  ].join('');
  try {
    const out = await generateText({ prompt, feature: 'judge', maxTokens: 10, label: 'turnRouter:judge' });
    if (out.error) return 'brainstorm';
    const m = String(out.text || '').trim().toLowerCase().match(/\b(brainstorm|app)\b/);
    return m ? (m[1] === 'brainstorm' ? 'brainstorm' : 'app') : 'brainstorm';
  } catch {
    return 'brainstorm';
  }
}

function brainstormIntent(why, noticeReason = null) {
  return { intent: 'brainstorm', lane: { ...BRAINSTORM_LANE }, repoFacts: null, why, noticeReason };
}

// ─── Public entry ───────────────────────────────────────────────────────────
export async function resolveTurn({ convoId, text, lastAssistantText, override = null, vision = false } = {}) {
  const raw = String(text || '');
  const trimmed = raw.trim();

  // Is this a question about the app itself? Worked out BEFORE the two forced
  // paths below, because a forced lane still deserves the free repo grounding —
  // see readRepoFacts.
  // Read only his own words: a quoted passage or a link naming "the app" or a
  // file is not him asking about the code.
  const own = trimmed.replace(/“[^”]*”/g, ' ').replace(/https?:\/\/\S+/g, ' ');
  let candidates = extractCandidates(own);
  candidates = { ...candidates, paths: candidates.paths.filter((x) => REPO_PATH.test(x)) };
  const aboutPhrase = ABOUT_APP_PHRASE.test(own);
  if (aboutPhrase && !candidates.paths.length && !candidates.identifiers.length) {
    candidates = { paths: [], identifiers: phraseKeywords(own) };
  }
  // Vision quest: "build dimensional mobility" is imagining, never a task or a question about the app.
  const hasAppSignal = !vision && (candidates.paths.length || candidates.identifiers.length || aboutPhrase);

  // The repo probe is free — it is git on the Mac, not a model — so grounding is
  // never the thing a lane choice should cost. Pinning ChatGPT or Gemini used to
  // send repoFacts: null and leave the model answering about this codebase from
  // memory; now the chosen model gets the same facts the 'git' lane would have
  // read (his ask, 2026-09-09). Runs only on an app question, and a probe that
  // fails is simply no facts, exactly as before.
  const readRepoFacts = async () => {
    if (!hasAppSignal) return null;
    try {
      return formatRepoFacts(await runRepoProbe({ request: candidates, waitMs: 20_000, label: 'room-turn-probe' }));
    } catch { return null; }
  };

  // 1. forced — a typed /ask, straight to one lane, everything else skipped.
  const fm = trimmed.match(/^\/ask\s+(gpt|claude|second|claude-side|opencode|brainstorm)\b[:\s]*([\s\S]*)$/i);
  if (fm) {
    const key = fm[1].toLowerCase();
    const question = fm[2].trim() || trimmed;
    return {
      intent: 'forced',
      lane: { ...FORCED_LANES[key], forcedQuestion: question },
      repoFacts: await readRepoFacts(),
      why: `forced to ${key}`,
    };
  }

  // 1b. the sticky per-conversation manual model picker (plan "chat-model-picker").
  // Only applies when there is no slash-command in this message — the /ask forced
  // lane above and any structured slash command always win over the sticky pick.
  if (override?.provider) {
    return {
      intent: 'forced',
      lane: {
        feature: 'studio',
        provider: override.provider,
        model: override.model || null,
        account: override.account || null,
        // How hard the model may think — only the lanes with a dial read it.
        effort: override.effort || null,
        // Blank: nothing attached but the conversation (conversations.js, runBlankTurn).
        ...(override.blank ? { blank: true } : {}),
        tag: override.tag || (override.blank ? `${override.provider} · blank` : override.provider),
        forcedQuestion: trimmed,
      },
      repoFacts: await readRepoFacts(),
      why: `sticky override -> ${override.provider}`,
    };
  }

  if (hasAppSignal) {
    const repoFacts = await readRepoFacts();
    // No usable facts back (runner offline, or nothing matched). Detecting
    // "no_runner" precisely is impossible here, but an empty facts block with a
    // real app signal means we cannot honestly ground the answer — fall back to
    // brainstorm and say so plainly, never invent file names.
    const noFacts = repoFacts === '';

    // Tie-break: app signal present AND a clear brainstorm character.
    if (BRAINSTORM_PHRASE.test(trimmed)) {
      const v = await judgeAppVsBrainstorm(trimmed);
      if (v === 'brainstorm') return brainstormIntent('app signal but judge said brainstorm', noFacts ? 'no_runner' : null);
    }

    // code_read — about_app signal + a judgement word: dispatch a read-only helper
    // job on the runner (claude) instead of answering from facts alone.
    if (JUDGEMENT_WORD.test(trimmed)) {
      if (noFacts) return brainstormIntent('code_read but no runner', 'no_runner');
      return {
        intent: 'code_read',
        lane: { feature: 'studio', model: null, tag: 'claude', helperTools: 'Read,Grep,Glob' },
        repoFacts,
        why: 'about_app + judgement word -> code_read (helper job)',
      };
    }

    if (noFacts) return brainstormIntent('about_app but no facts (runner offline?)', 'no_runner');

    // about_app — answer on the cheap repo-grounded lane with the facts attached.
    return {
      intent: 'about_app',
      lane: { ...CHEAP_LANE },
      repoFacts,
      why: 'about_app -> cheap repo-grounded lane (git)',
    };
  }

  if (vision) return brainstormIntent('vision quest');

  // 3. implement — only this free heuristic (or the owner's own click) may produce
  //    it. The judge above can never return it, so a confused message is safe.
  if (soundsLikeTask(trimmed)) {
    return { intent: 'implement', lane: null, repoFacts: null, why: 'soundsLikeTask -> implement (no dispatch)' };
  }

  // A confirmation of a build the assistant's own last turn already described. Still
  // only ever reached via soundsLikeTask — just checked against the OTHER message this
  // time — so the "only this heuristic may produce implement" rule (see file header)
  // still holds; nothing new can invent implement out of nothing.
  if (soundsLikeConfirmation(trimmed) && soundsLikeTask(lastAssistantText || '')) {
    return { intent: 'implement', lane: null, repoFacts: null, why: 'confirmation of a prior build-shaped reply -> implement (no dispatch)' };
  }

  // Narrow judge fallback: a short reply that doesn't match soundsLikeConfirmation's
  // keyword list, but follows a build-shaped assistant turn. Gated behind
  // soundsLikeTask(lastAssistantText) already being true, so the judge can only
  // classify this reply as confirming or not — never an independent path to implement.
  if (!soundsLikeTask(trimmed) && soundsLikeTask(lastAssistantText || '') && trimmed.length <= 80) {
    const confirmed = await judgeConfirmsBuild(trimmed, lastAssistantText);
    if (confirmed) {
      return { intent: 'implement', lane: null, repoFacts: null, why: 'judge: short reply confirms the prior build-shaped turn -> implement (no dispatch)' };
    }
  }

  // 4. brainstorm — everything else, including anything we were unsure about. The
  //    cheapest safe answer; never a surprise dispatch.
  return brainstormIntent('default -> brainstorm');
}

// Map a generated answer's `via` (provider id) to the display tag. Every free
// provider in the catalogue is named here too, not just the three big ones —
// otherwise a fallback to Groq or Google returned the caller's fallback tag,
// i.e. the model that did NOT answer.
export function tagFromVia(via, fallback = 'gpt-4.1') {
  const v = String(via || '');
  if (!v) return fallback;
  if (/openai/.test(v)) return 'gpt-4.1';
  if (/claude/.test(v)) return 'claude';
  if (/opencode/.test(v)) return 'opencode';
  const p = PROVIDERS.find((x) => x.id === v);
  return p ? p.label : fallback;
}

// The display tag for a completed turn, from its intent + lane + actual via.
//
// What ANSWERED wins over what was asked for. A pinned lane that fell back to
// the free lane (paid lane off, monthly cap reached, OpenAI rate limit) used to
// keep printing the pinned model's name on an answer it did not write — the
// notice said "the free lane instead" while the tag still said ChatGPT.
export function computeLaneTag(intent, lane, via) {
  if (intent === 'about_app') return 'git';
  if (intent === 'code_read') return 'claude';
  if (intent === 'forced' || intent === 'check' || intent === 'second') {
    // The pinned lane did answer -> keep its own tag, which carries the model
    // name too ("ChatGPT · gpt-4.1"). Something else answered -> name that.
    if (lane?.tag && lane?.provider && via && tagFromVia(lane.provider, '~') === tagFromVia(via, '~')) return lane.tag;
    return tagFromVia(via, lane?.tag);
  }
  // brainstorm (and anything else)
  return tagFromVia(via, lane?.tag || 'gpt-4.1');
}

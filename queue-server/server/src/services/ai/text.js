// AI text generation seam (plan Part 7R) — the entry point new code should call for
// short-text generation. Resolves the feature's configured model + fallback order
// from ai_settings; on detected quota limit follows the policy (auto-switch to free
// backup, never paid without explicit click). Wraps ../claudeText.js as the
// 'claude-code' provider option (see runAttempt below) rather than duplicating it —
// call claudeText.js directly only when a caller deliberately wants its always-Claude,
// no-fallback-provider behavior instead of this module's free-first policy.

import { generateText as legacyGenerateText } from '../claudeText.js';
import { getProviderCapability, getProviderModule, getDefaultModel, getFreeOpenCodeModel, listFreeOpenCodeModels, isKnownProvider } from './providers.js';
import * as router from './router.js';
import { isMeteredProvider, getModelCatalog, getProviderCatalog } from './catalog.js';
import { isSpendFree } from '../providers/index.js';
import { openAiStudioEnabled, openAiStudioBlockReason, paidLaneBlockReason } from '../billingGuard.js';
import { capStateSync, recordSpend } from '../openaiSpend.js';
import fs from 'node:fs';
import path from 'node:path';
import { DB_PATH } from '../../db/schema.js';
import { randomUUID } from 'node:crypto';

let db = null;
export function bindAiTextDb(database) {
  db = database; roomToDelete(); pruneHelperJobs();
  // Checked every ten minutes, not only at boot: the disk filled between two
  // deploys and nothing could be saved for a day (2026-10-22).
  setInterval(() => { roomToDelete(); pruneHelperJobs(); }, 10 * 60 * 1000).unref();
}

// A full disk refuses even a DELETE, which needs a little room to write (2026-10-19:
// the cleanup below failed "database or disk is full"). So when almost nothing is
// left, the IMDb ratings file goes first: it fetches itself again when next needed.
function roomToDelete() {
  try {
    const dir = path.dirname(DB_PATH);
    const st = fs.statfsSync(dir);
    if (st.bavail * st.bsize > 20e6) return;
    fs.rmSync(path.join(dir, 'imdb-ratings.tsv.gz'), { force: true });
    fs.rmSync(path.join(dir, 'imdb-ratings.tsv.gz.part'), { force: true });
    // Leftovers of the old in-container runner: one small file per task, never read.
    for (const f of fs.readdirSync(dir)) if (f.startsWith('.agent-') && Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 7 * 864e5) fs.rmSync(path.join(dir, f), { force: true });
    console.log('[disk] nearly full: removed the IMDb ratings file to make room');
  } catch (e) { console.error('[disk] could not make room:', e.message); }
}

// Finished helper jobs are never read again, but each one keeps its whole prompt
// and answer. Left alone they grew to 270MB of a 500MB volume and the database
// stopped accepting writes ("database or disk is full", 2026-09-23). Deleted in
// small batches with a checkpoint between, so the cleanup itself fits in the
// little room a full disk leaves. Runs at boot and at most every 10 minutes.
// An hour, not a day (2026-10-19: the disk filled again at 185MB of jobs all under a
// day old); a caller reads its answer within minutes or has already given up.
const HELPER_KEEP_MS = 3600_000;
let _lastHelperPrune = 0;
export function pruneHelperJobs() {
  if (!db) return;
  _lastHelperPrune = Date.now();
  const cutoff = new Date(Date.now() - HELPER_KEEP_MS).toISOString();
  try {
    // A job still queued after a day has no caller left waiting for it.
    const del = db.prepare(`DELETE FROM helper_jobs WHERE id IN (SELECT id FROM helper_jobs WHERE (status IN ('done','failed') AND created_at < ?) OR created_at < ? LIMIT 100)`);
    const stale = new Date(Date.now() - 24 * 3600_000).toISOString();
    let removed = 0;
    for (;;) {
      const n = Number(del.run(cutoff, stale).changes || 0);
      removed += n;
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
      if (n < 100) break;
    }
    if (removed) console.log(`[helper] pruned ${removed} finished helper jobs`);
  } catch (e) { console.error('[helper] prune failed:', e.message); }
}

// Tool-loop ceilings, matching the ones services/chat.js has run on since day one
// (maxRounds 6, toolResultCap 8000). They are cost controls first: each round is a
// whole extra API call that re-sends every earlier round's tool results, so an
// uncapped loop is an uncapped bill.
const TOOL_MAX_ROUNDS = 6;
// An answer stopped by the output ceiling is not finished — it stops mid-word.
// Rather than hand that over, ask the model to carry on from exactly where it
// stopped. Twice at most: a third would mean the ceiling is simply wrong for
// what was asked, and that belongs in the ceiling, not in a retry loop.
const MAX_CONTINUATIONS = 2;
// A stream the provider dropped half-way (Google: 503 "high demand", or its
// per-minute quota, sent as a bare error block mid-answer). The words already on
// the page stay; after a short pause the same model is asked to carry on. Without
// this the Room saved answers that stop mid-sentence (2026-12-04).
const MAX_RESUMES = 3;
const resumePauseMs = (why, n) => {
  const asked = /retryDelay"?\s*:?\s*"?(\d+(?:\.\d+)?)s/i.exec(String(why || ''));
  if (asked) return Math.min(40, Math.ceil(Number(asked[1])) + 1) * 1000;
  return [2000, 5000, 10000][Math.min(n, 3) - 1];
};
const CONTINUE_INSTRUCTION = 'Your previous message was cut off by a length limit before you finished — it ends mid-sentence. Carry straight on from the exact word you stopped at, as if you had never paused. Do not repeat anything you already wrote, do not start again, do not summarise what came before, and do not apologise or mention the cut.';
const TOOL_RESULT_CAP = 8000;

// A thinking model (Gemini Flash) reports "length" when its hidden reasoning ate
// the budget, even though the visible answer ended cleanly. Told "you stopped
// mid-sentence", it then invents a tail for a sentence that was already whole —
// an orphan lowercase fragment after the last paragraph. So when the cut falls on
// a sentence end, it is asked whether there is more, and its reply is held back
// until it proves to be a real next sentence rather than an invented tail.
const CONTINUE_AFTER_SENTENCE = 'Your previous message stopped at a length limit. If your answer was already complete, reply with exactly END and nothing else. Otherwise, continue with the next sentence or paragraph, as if you had never paused. Do not repeat anything, do not summarise, do not mention the pause.';
const endsSentence = (t) => /[.!?\u2026]["\u201d\u2019)\]*_]*\s*$/.test(t || '');
// True when a continuation adds nothing real: END, empty, or a lowercase fragment
// pretending to finish a sentence that was already finished.
const isFakeResume = (t) => {
  const s = String(t || '').trim().replace(/^[\s"\u201c*_]+/, '');
  return !s || /^\[?END\]?\.?$/i.test(s) || /^[a-z]/.test(s);
};


// What a toolless backend gets told when the caller DID ask for tools. Same
// wording shape as anthropicLoop.js's OpenCode fallback: the prompt claims the
// model can look things up, and a lane that cannot must be told so rather than
// left to invent a lookup it never made. Appended at the END of the prompt, never
// the front — the project map has to stay the literal first block for caching.
const NO_TOOLS_NOTE = '\n\nNote: the lookup tools are unavailable on this backend for this answer — work from the context above, and say plainly when you do not know something rather than implying you checked.';

const SETTINGS_CACHE_TTL = 30_000;
let settingsCache = { at: 0, defaults: {}, policy: 'auto_free', health: {}, cooldown: {}, queue: { goBudgetUsd: 0.33, autoShip: true, costCapUsd: 0.1, sideCallBudget: 30, defaultProvider: '', defaultModel: '', defaultEffort: '' }, intel: {} };

function loadAiSettings() {
  if (!db) return { defaults: {}, policy: 'auto_free', health: {}, cooldown: {}, queue: { goBudgetUsd: 0.33, autoShip: true, costCapUsd: 0.1, sideCallBudget: 30, defaultProvider: '', defaultModel: '', defaultEffort: '' }, intel: {} };
  const now = Date.now();
  if (settingsCache.at && now - settingsCache.at < SETTINGS_CACHE_TTL) {
    return settingsCache;
  }
  const row = db.prepare(`SELECT * FROM ai_settings WHERE id='global'`).get();
  if (!row) return settingsCache;
  const studioPersona = typeof row.studio_persona === 'string' ? row.studio_persona : '';
  let queue = { goBudgetUsd: 0.33, autoShip: true, costCapUsd: 0.1, sideCallBudget: 30, defaultProvider: '', defaultModel: '', defaultEffort: '' };
  if (typeof row.queue_go_budget_usd === 'number' && Number.isFinite(row.queue_go_budget_usd)) {
    queue.goBudgetUsd = row.queue_go_budget_usd;
  }
  // Auto-ship gate (plan "auto-ship"): 0 = a finished task only merges when the
  // human clicks Merge; 1 (default) = a task that passes every check publishes
  // itself. The switch lives in the Queue panel.
  queue.autoShip = Number(row.queue_auto_ship) !== 0;
  // Per-task cost cap (free-only plan): the number of dollars a single task may
  // spend in total before it stops itself. The Queue panel edits it.
  queue.costCapUsd = (typeof row.queue_cost_cap_usd === 'number' && Number.isFinite(row.queue_cost_cap_usd) && row.queue_cost_cap_usd > 0)
    ? row.queue_cost_cap_usd : 0.1;
  // Daily helper budget (free-only plan): short text steps (drafts, summaries,
  // world-look) count against this limit per UTC day; overload lives here so
  // the queue can throttle optional passes without blocking itself.
  queue.sideCallBudget = (typeof row.side_call_budget === 'number' && Number.isFinite(row.side_call_budget))
    ? Math.max(0, Math.round(row.side_call_budget)) : 30;
  // The engine/model NEW queue tasks start on. '' = unset, which means the old
  // behaviour (provider from the task's size, model from the free floor).
  queue.defaultProvider = typeof row.queue_default_provider === 'string' ? row.queue_default_provider : '';
  queue.defaultModel = typeof row.queue_default_model === 'string' ? row.queue_default_model : '';
  queue.defaultEffort = typeof row.queue_default_effort === 'string' ? row.queue_default_effort : '';
  let intel = {};
  try { intel = JSON.parse(row.intel_json || '{}'); } catch {}
  try {
    settingsCache = {
      at: now,
      defaults: JSON.parse(row.defaults_json || '{}'),
      policy: row.quota_policy || 'auto_free',
      health: JSON.parse(row.health_json || '{}'),
      cooldown: JSON.parse(row.cooldown_json || '{}'),
      queue,
      intel,
      studioPersona,
    };
  } catch {
    settingsCache = { at: now, defaults: {}, policy: 'auto_free', health: {}, cooldown: {}, queue, intel: {}, studioPersona: '' };
  }
  return settingsCache;
}

export function refreshAiSettings() { settingsCache.at = 0; return loadAiSettings(); }

// The Idea Studio voice, or '' when unset (meaning: use the built-in default).
export function studioPersonaText() { return loadAiSettings().studioPersona || ''; }

// 'reply' is the chat on a task card. It was missing here for as long as the chat
// existed, which meant no per-feature choice could ever reach it: an unlisted
// feature falls through to the free lane below no matter what the settings say.
const FEATURES = ['quick', 'build', 'judge', 'summary', 'warmup', 'plan_draft', 'inspire', 'treesync', 'studio', 'reply', 'umbrellas', 'doc-extraction', 'analogies'];

// Read-only snapshot for the AI Settings panel: per-feature defaults, the global
// quota policy, and live cooldown state (with seconds-remaining, since the panel
// shouldn't have to re-derive that from a raw ISO timestamp).
export function getAiSettings() {
  const { defaults, policy, cooldown, queue, intel, studioPersona } = refreshAiSettings();
  const now = Date.now();
  const cooldownOut = {};
  for (const [providerId, until] of Object.entries(cooldown || {})) {
    const untilMs = new Date(until).getTime();
    cooldownOut[providerId] = { until, active: now < untilMs, seconds_remaining: Math.max(0, Math.round((untilMs - now) / 1000)) };
  }
  const defaultsOut = {};
  for (const f of FEATURES) defaultsOut[f] = defaults[f] || {};
  return { defaults: defaultsOut, policy, cooldown: cooldownOut, features: FEATURES, queue, intel, studioPersona: studioPersona || '' };
}

// Update per-feature defaults and/or the quota policy. Partial: only the keys
// present in `patch.defaults` are merged in, so the panel can save one feature's
// row without clobbering the others.
export function updateAiSettings({ defaults: defaultsPatch, policy, queue, intel, studioPersona } = {}) {
  if (!db) return { error: 'no_db' };
  const current = loadAiSettings();
  const nextDefaults = { ...current.defaults };
  if (defaultsPatch) {
    for (const [feature, val] of Object.entries(defaultsPatch)) {
      if (!FEATURES.includes(feature)) continue;
      // Second-account-first policy (2026-08-22, Antoine): an unspecified default is
      // the SECOND Claude subscription -- the smaller bank, with no other job. It walks
      // to the main account on its own when it runs dry (see runAttempt's claude-side
      // branch) and only then to the free lane, so the small bank is spent first.
      //
      // A provider this panel has never heard of is KEPT, not replaced. The settings
      // modal can only render three backends, so the Idea Studio's stored
      // openai/gpt-4.1 matched no <option>, the browser showed the first one, and one
      // Save silently overwrote a whole plan's deliverable. Anything the platform
      // recognises survives a round-trip through a screen that cannot display it.
      const askedProvider = val?.provider;
      const keptProvider = askedProvider && isKnownProvider(askedProvider) ? askedProvider : 'claude-side';
      nextDefaults[feature] = { provider: keptProvider, model: val?.model || null };
    }
  }
  const nextPolicy = policy === 'manual_only' ? 'manual_only' : (policy === 'auto_free' ? 'auto_free' : current.policy);
  let nextQueue = { ...current.queue };
  if (queue) {
    if (typeof queue.goBudgetUsd === 'number' && Number.isFinite(queue.goBudgetUsd)) {
      nextQueue.goBudgetUsd = Math.max(0, queue.goBudgetUsd);
    }
    if (typeof queue.autoShip === 'boolean') nextQueue.autoShip = queue.autoShip;
    if (typeof queue.costCapUsd === 'number' && Number.isFinite(queue.costCapUsd) && queue.costCapUsd > 0) {
      nextQueue.costCapUsd = queue.costCapUsd;
    }
    if (typeof queue.sideCallBudget === 'number' && Number.isFinite(queue.sideCallBudget)) {
      nextQueue.sideCallBudget = Math.max(0, Math.round(queue.sideCallBudget));
    }
    // The engine/model new queue tasks start on. Only the two engines that can
    // actually execute a task, and only a model that costs nothing to run — the same
    // check the runner applies before it will use a pick, repeated here so a request
    // that skips the panel cannot store a pay-per-use model as the standing default.
    // Empty string is a real value: it clears the setting.
    if (typeof queue.defaultProvider === 'string') {
      const p = queue.defaultProvider.trim();
      if (p === '' || p === 'claude-code' || p === 'opencode' || p === 'claude-side') nextQueue.defaultProvider = p;
    }
    if (typeof queue.defaultModel === 'string') {
      const m = queue.defaultModel.trim();
      if (m === '') nextQueue.defaultModel = '';
      // A Claude model is a legal standing choice as of 2026-09-09. It is not checked
      // against isSpendFree() because that asks "is this OpenCode model free to run",
      // which a Claude tier name can never satisfy — so before this branch existed,
      // saving 'sonnet' here was silently discarded and the panel disabled the picker
      // rather than admit it. Claude runs on a subscription, so the spend rule that
      // guard enforces does not apply to it; what governs cost here is the model
      // itself, which is why it is his to choose and not something a default picks.
      else if (CLAUDE_QUEUE_MODELS.includes(m)) nextQueue.defaultModel = m;
      else if (/^[\w.:@\/-]{1,120}$/.test(m) && isSpendFree(m)) nextQueue.defaultModel = m;
    }
    // Effort is Claude-only — no OpenCode model takes it. '' means "whatever the tier
    // says" (taskRunner.js#PRESETS), which is the behaviour every task had before.
    if (typeof queue.defaultEffort === 'string') {
      const e = queue.defaultEffort.trim();
      if (e === '' || CLAUDE_EFFORTS.includes(e)) nextQueue.defaultEffort = e;
    }
  }
  let nextIntel = { ...(current.intel || {}) };
  if (intel) nextIntel = { ...nextIntel, ...intel };
  // Empty string is a meaningful value here — it means "go back to the built-in
  // default voice" — so only `undefined` leaves it untouched. Capped so one paste
  // cannot push the whole prompt past a sane size.
  //
  // 12000, raised from 4000 on 2026-09-07. The cap is a guard against a runaway
  // paste, not a considered budget, and 4000 had become a real constraint: QNE 3.0
  // is ~6400 characters, so saving it was silently truncated a third of the way
  // through — losing the whole "on the page" half of the voice with nothing to say
  // so. The earlier QNE 2.0 text sat at 3995 characters, which is what fitting
  // under this limit looks like. The persona rides in the cached region of the
  // Room's prompt (conversations.js puts it last, after liveListsBlock), so the
  // extra ~600 tokens per turn is the cost, and it is worth the voice arriving
  // whole. Truncation is now visible rather than silent — see the warning below.
  // 16000, raised from 12000 on 2026-09-09, for the same reason again: Antoine asked
  // for the communication profile in the Room too, and both layers of the voice file
  // together are ~13000 characters, so 12000 cut the tail — which is once more the
  // "on the page" section. Both layers are what AGENTS.md itself keeps, so the whole
  // file body has to fit.
  const PERSONA_CAP = 16000;
  if (typeof studioPersona === 'string' && studioPersona.length > PERSONA_CAP) {
    console.warn(`[ai-settings] voice text is ${studioPersona.length} chars — cut to ${PERSONA_CAP}. The end of it will not reach the model.`);
  }
  const nextPersona = typeof studioPersona === 'string'
    ? studioPersona.slice(0, PERSONA_CAP)
    : (current.studioPersona || '');
  db.prepare(`UPDATE ai_settings SET defaults_json=?, quota_policy=?, queue_go_budget_usd=?, queue_auto_ship=?, queue_cost_cap_usd=?, side_call_budget=?, queue_default_provider=?, queue_default_model=?, queue_default_effort=?, intel_json=?, studio_persona=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id='global'`)
    .run(JSON.stringify(nextDefaults), nextPolicy, nextQueue.goBudgetUsd, nextQueue.autoShip ? 1 : 0, nextQueue.costCapUsd, nextQueue.sideCallBudget, nextQueue.defaultProvider || '', nextQueue.defaultModel || '', nextQueue.defaultEffort || '', JSON.stringify(nextIntel), nextPersona);
  return getAiSettings();
}

// The standing engine/model for NEW queue tasks, as set in AI Settings. Both empty
// means "unset" — createPrompt then falls back to the tier heuristic it always used.
export function queueDefaultEngine() {
  const q = loadAiSettings().queue || {};
  return { provider: q.defaultProvider || '', model: q.defaultModel || '', effort: q.defaultEffort || '' };
}

// The Claude models and effort levels the queue may be pinned to. The runner already
// accepts both per task — scripts/queue-runner.js builds its chain from `task.model`
// and passes `task.effort` straight to runClaudeOnce — so nothing downstream needed
// changing when these became settable; the choice simply had nowhere to be made.
export const CLAUDE_QUEUE_MODELS = ['haiku', 'sonnet', 'opus'];
export const CLAUDE_EFFORTS = ['low', 'medium', 'high'];

// Cheap live read of the auto-ship gate for the review runner (no cache-reset
// dance): true = an approved review merges itself; false = human click only.
export function autoShipEnabled() {
  return !!loadAiSettings().queue?.autoShip;
}

// One-time policy migration (2026-08-22, Antoine): every feature starts on the
// SECOND Claude subscription. Two accounts pay for this app; the second one has the
// smaller bank and no other job, while the first also pays for the coding queue and
// for terminal sessions. So the small bank is spent to the bottom first and the big
// one is the fallback -- which is the reverse of what the app did.
//
// This REPLACES migrateFreeFirstDefaults(), which flipped 'claude-code' to
// 'opencode' on every single boot. That is why choosing the main account in the
// settings panel never stuck: the choice saved, then a migration undid it overnight.
//
// Flag-guarded, so it runs once, ever. A provider that is neither of the two lanes
// being moved is LEFT ALONE -- the Idea Studio's openai/gpt-4.1 is a deliberate pick
// (it carries the 4x prompt-caching discount that took three plans to prove), and a
// migration must not be the thing that quietly undoes it.
export function migrateSecondAccountFirst() {
  if (!db) return { changed: 0, skipped: true };
  const row = db.prepare(`SELECT defaults_json, second_account_first_done FROM ai_settings WHERE id='global'`).get();
  if (!row) return { changed: 0, skipped: true };
  if (row.second_account_first_done) return { changed: 0, skipped: true };
  let defaults = {};
  try { defaults = JSON.parse(row.defaults_json || '{}'); } catch { return { changed: 0, skipped: true }; }
  let changed = 0;
  for (const f of FEATURES) {
    const d = defaults[f];
    // An absent entry needs no rewrite: generateText() already reads claude-side as
    // the default. Only the two lanes this policy moves are touched.
    if (d && (d.provider === 'opencode' || d.provider === 'claude-code')) {
      // 'haiku', not null: getFallbackChain() already substitutes haiku for a
      // model-less claude-side primary, so writing it makes the stored row say what
      // the code was going to do anyway.
      defaults[f] = { provider: 'claude-side', model: 'haiku' };
      changed++;
    }
  }
  db.prepare(`UPDATE ai_settings SET defaults_json=?, second_account_first_done=1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id='global'`)
    .run(JSON.stringify(defaults));
  refreshAiSettings();
  return { changed, skipped: false };
}

// One-time migration: point the plan_draft feature at Claude Code / Sonnet,
// matching the never-deep ceiling already shipped for execution. The free
// OpenCode lane was the default before this; Sonnet at normal effort is the
// closest honest match for "medium effort" plan drafting (generateText has no
// effort parameter on this path — effort is a taskRunner.js PRESETS concept).
// Flag-guarded, runs once, ever.
export function migratePlanDraftModel() {
  if (!db) return { changed: false, skipped: true };
  const row = db.prepare(`SELECT defaults_json, plan_draft_model_migrated FROM ai_settings WHERE id='global'`).get();
  if (!row) return { changed: false, skipped: true };
  if (row.plan_draft_model_migrated) return { changed: false, skipped: true };
  let defaults = {};
  try { defaults = JSON.parse(row.defaults_json || '{}'); } catch { return { changed: false, skipped: true }; }
  const current = defaults.plan_draft;
  // Only migrate if unset or still on the old opencode default
  if (current && current.provider === 'claude-code' && current.model === 'sonnet') {
    db.prepare(`UPDATE ai_settings SET plan_draft_model_migrated=1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id='global'`).run();
    refreshAiSettings();
    return { changed: false, skipped: true };
  }
  defaults.plan_draft = { provider: 'claude-code', model: 'sonnet' };
  db.prepare(`UPDATE ai_settings SET defaults_json=?, plan_draft_model_migrated=1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id='global'`)
    .run(JSON.stringify(defaults));
  refreshAiSettings();
  return { changed: true, skipped: false };
}

// One-time migration (plan "pdf-section-extraction", updated by
// "deep-document-extraction"): pin the doc-extraction feature at Google AI
// Studio's Gemini Flash -- free, stronger and with a larger context window
// than the Flash Lite tier this used to point at, which matters once sections
// carry the app-context map and retrieved notebook docs alongside the text.
// Explicitly free rather than free-by-default (an unconfigured feature would
// otherwise start on the claude-side subscription). If GOOGLE_AI_STUDIO_API_KEY
// is not set, this pick simply cannot be reached and generateText() falls
// through to its ordinary free catalogue tail -- it does not crash, it just
// doesn't run on Gemini until the key exists.
// Flag-guarded, runs once, ever, same shape as migratePlanDraftModel. Re-runs
// once more (the guard column is reused, not renamed) to move anyone already
// migrated onto flash-lite up to the stronger model.
export function migrateDocExtractionModel() {
  if (!db) return { changed: false, skipped: true };
  const row = db.prepare(`SELECT defaults_json, doc_extraction_model_migrated FROM ai_settings WHERE id='global'`).get();
  if (!row) return { changed: false, skipped: true };
  let defaults = {};
  try { defaults = JSON.parse(row.defaults_json || '{}'); } catch { return { changed: false, skipped: true }; }
  const current = defaults['doc-extraction'];
  if (row.doc_extraction_model_migrated && current?.model === 'gemini-flash-latest') {
    return { changed: false, skipped: true };
  }
  defaults['doc-extraction'] = { provider: 'google-ai-studio', model: 'gemini-flash-latest' };
  db.prepare(`UPDATE ai_settings SET defaults_json=?, doc_extraction_model_migrated=1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id='global'`)
    .run(JSON.stringify(defaults));
  refreshAiSettings();
  return { changed: true, skipped: false };
}

// The analogy engine's own lane (plan "room-analogy-engine"). It rode the Idea
// Studio's setting at first, which meant it could not be aimed anywhere without
// moving every Room answer with it.
//
// Seeded to Gemini Flash Lite, and that pick has a history worth keeping. One toy
// question ("a family that makes belonging depend on staying the same") said
// Cerebras qwen was the one that left the domain, so this seeded qwen. Antoine
// asked for a real trial first — six of his own Room threads, every lane — and it
// reversed the result outright: qwen produced a usable answer on ONE thread of
// six, while Flash Lite answered all six and answered them better (a drug economy
// against cellular apoptosis; a street gang against a parasite steering its host;
// legal precedent against protein folding). The lane that wins a one-line puzzle
// is not the lane that wins a real conversation.
//
// Seeded only when the key is ABSENT, which is also the guard: the moment Antoine
// chooses something else the key exists and this never touches it again. No flag
// column, no second migration to remember.
export function seedAnalogiesDefault() {
  if (!db) return { changed: false };
  const row = db.prepare(`SELECT defaults_json FROM ai_settings WHERE id='global'`).get();
  if (!row) return { changed: false };
  let defaults = {};
  try { defaults = JSON.parse(row.defaults_json || '{}'); } catch { return { changed: false }; }
  if (defaults.analogies) return { changed: false };
  defaults.analogies = { provider: 'google-ai-studio', model: 'gemini-flash-lite-latest' };
  db.prepare(`UPDATE ai_settings SET defaults_json=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id='global'`)
    .run(JSON.stringify(defaults));
  refreshAiSettings();
  return { changed: true };
}

// ─── Stall memory ────────────────────────────────────────────────────────────
// A free model that answered nothing at all inside the timeout is not
// quota-exhausted (the router's ledger, which needs a reset window, would be the
// wrong home for it) — it is simply unresponsive right now. Remember that for a
// few minutes, in-process, so the NEXT side call skips it instead of paying the
// same full timeout again. Cheap, self-healing, no DB row.
const STALL_COOLDOWN_MS = 10 * 60_000;
const stalledUntil = new Map();

function isStall(errMsg) {
  return /no response after|timed out|timeout/i.test(String(errMsg || ''));
}
function markStalled(provider, model) {
  stalledUntil.set(`${provider}:${model}`, Date.now() + STALL_COOLDOWN_MS);
}
function isStalled(provider, model) {
  const until = stalledUntil.get(`${provider}:${model}`);
  if (!until) return false;
  if (Date.now() >= until) { stalledUntil.delete(`${provider}:${model}`); return false; }
  return true;
}

// Detect quota/limit from provider-specific error text
function detectQuotaLimit(providerId, text) {
  // claude-side has no module of its own (on purpose — see providers.js), but a
  // second subscription hits a five-hour ceiling with exactly the same wording, so
  // it borrows claude-code's pattern matching. Pure text inspection, no spawning.
  const module = getProviderModule(providerId === 'claude-side' ? 'claude-code' : providerId);
  if (module?.detectLimit) {
    const det = module.detectLimit(text);
    return det?.label ? true : false;
  }
  return false;
}

// Get the fallback chain for a feature. Exported for scripts/side-selftest.js —
// the same-provider-only retry for a pinned lane (noOpencodeBackup) is pure and
// worth guarding directly rather than only through a live model call.
export async function getFallbackChain(feature, providerId, model, { noOpencodeBackup = false } = {}) {
  const cap = getProviderCapability(providerId);
  if (!cap) return [];

  const chain = [];
  // Primary: configured model for this feature
  if (model) {
    chain.push({ provider: providerId, model });
    if (noOpencodeBackup) chain.push({ provider: providerId, model }); // one retry — a pinned lane still deserves a second try before failing outright
  }
  // The second account is reached by name, not by tier chain, so an unset model
  // would drop it out of its own chain entirely. Cheap by default.
  else if (providerId === 'claude-side') chain.push({ provider: providerId, model: 'haiku' });

  // If provider has auto-fallback (claude-code), add tier chain
  if (cap.hasAutoFallback && providerId === 'claude-code') {
    const { buildClaudeFallbackChain } = await import('./providers.js');
    const tierChain = buildClaudeFallbackChain(model);
    for (const m of tierChain) {
      if (m !== model) chain.push({ provider: providerId, model: m });
    }
  }

  // A caller-named provider (the manual model picker, plan "chat-model-picker")
  // gets NO automatic opencode backup either — same reasoning as the catalogue
  // tail being skipped in generateText: Antoine picked this lane specifically,
  // and a quiet swap to a different provider on failure would defeat the point.
  //
  // It DOES still get the rest of that SAME provider's free catalogue models
  // (plan "side talks in the Room, and remember this" — a side talk pinned to
  // gemini-flash-latest must fail over to gemini-flash-lite-latest when the
  // daily allowance is spent, never to a different provider). Model, never
  // provider, is what a pin means.
  if (noOpencodeBackup) {
    if (model) {
      const cat = getProviderCatalog(providerId);
      for (const m of cat?.models || []) {
        if (m.id !== model && !m.pinnedOnly) chain.push({ provider: providerId, model: m.id });
      }
    }
    return chain;
  }

  // If quota policy allows auto-free, add the opencode lane as backup: the
  // free floor (the opencode default for side passes), never the paid
  // subscription — paid models are explicit picks only.
  const { policy } = loadAiSettings();
  if (policy === 'auto_free') {
    // Every live free OpenCode model, not just the floor. Before this, the two
    // pushes here both resolved to the SAME fast-floor model, so a side call had
    // exactly one real backend: when that model stalled, the whole call burned
    // its full timeout and gave up ("all backends failed — <one model>: no
    // response after 240s"), which is what left plan drafts hanging for minutes.
    const backups = [await getDefaultModel('opencode', feature), ...(await listFreeOpenCodeModels().catch(() => []))];
    const seen = new Set(chain.map((a) => `${a.provider}:${a.model}`));
    for (const id of backups) {
      if (!id) continue;
      const key = `opencode:${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      chain.push({ provider: 'opencode', model: id });
      if (chain.length >= 5) break; // bounded: five backends is plenty for a side call
    }
    if (!chain.length) {
      const freeId = await getFreeOpenCodeModel();
      if (freeId) chain.push({ provider: 'opencode', model: freeId });
    }
  }

  return chain;
}

/**
 * Generate short text for a feature, using the configured model + fallbacks.
 * @param {Object} opts
 * @param {string} opts.prompt - The prompt text
 * @param {string} opts.feature - Work type key: 'quick' (books/lens/pattern/detail) | 'build' (suggestions) | 'judge' (modelPolicy) | 'summary' (runUserSummary) | 'warmup'
 * @param {number} [opts.maxTokens=800] - Max tokens (API path only)
 * @param {string} [opts.label] - Log label
 * @param {string[]} [opts.images] - data: URLs to hand a vision-capable model. Forces the
 *   google-ai-studio lane (the only one in this app that can see); dropped silently (call
 *   still runs, blind) if that lane is unkeyed or resting.
 * @returns {Promise<{text:string,via:string}|{error:string,message:string}>}
 */
// Run one attempt against a resolved {provider, model} pair. Shared by
// generateText's chain loop and generateTextDirect.
async function runAttempt({ provider: p, model: m, prompt, maxTokens, label, timeoutMs = 90_000, feature = null, helperTools = null, helperWaitMs = null, allowLongOutput = false, tools = null, dispatchTool = null, maxRounds = TOOL_MAX_ROUNDS, toolResultCap = TOOL_RESULT_CAP, cacheKey = null, account = null, tailReminder = null, onUsage = null, images = null, effort = null }) {
  // Soft cap (free-only plan): short-text calls never ask for more than 800
  // output tokens — one stale big maxTokens can't turn a 2s side pass into a
  // long, quota-hungry generation. Queue run calls set their own budget on the
  // opencode lane separately and do not pass through here.
  // allowLongOutput is the deliberate opt-out, used only by the Idea Studio's
  // conversation turns: a brainstorm answer and a coder brief are both longer
  // than 800 tokens by nature, and were being silently truncated here.
  if (!allowLongOutput && maxTokens && maxTokens > 800) maxTokens = 800;
  // Only the OpenAI-compatible catalogue lanes can actually run a tool loop. The
  // CLI-driven ones (claude-code, claude-side, opencode) take a single prompt and
  // hand back a single answer, so they are told the tools are not there instead of
  // being left to pretend they used them.
  // A vision turn must reach runToolless, which owns the multimodal message
  // shape. The catalogue tool loop is text-only; letting it win here would send
  // a perfectly valid image request with the image silently missing.
  const wantsTools = !!(tools?.length && dispatchTool && !(images && images.length));
  // The note goes on, and then the caller's closing reminder goes on AFTER it.
  // Order is load-bearing and this is the one place it can go wrong: a model
  // weights the END of a long prompt most heavily (the reason conversations.js
  // deliberately puts its voice block last), and these CLI lanes are the ONLY
  // ones that get the note appended — so without this the last thing the two
  // Claude accounts read was housekeeping about missing tools, while every other
  // lane still ended on the voice. That is why the Room's register landed
  // weakest on exactly the Claude lanes.
  const toollessPrompt = wantsTools
    ? `${prompt}${NO_TOOLS_NOTE}${tailReminder ? `\n\n${tailReminder}` : ''}`
    : prompt;
  // The main account answers through the Mac too. The container's own CLI has no
  // working login, so this lane used to fail on every Room turn and then hit the
  // blocked metered API (2026-09-25, "cli_failed … metered_billing_blocked"). The
  // Mac runner holds both logins; the main one is simply the other account there.
  if (p === 'claude-code') { p = 'claude-side'; account = 'main'; }
  // The second subscription. The server cannot call it — the token is on the Mac —
  // so the request is parked for the runner, which spawns the CLI with that token
  // and nothing else changed. Same waiting machinery as the last-resort path.
  //
  // When that account's five-hour window runs out, the answer is the OTHER
  // subscription, not the free lane: the whole point of moving these features was
  // to spare the big account's quota, not to give up the moment the small one is
  // spent. So a limit hit here is remembered (so the next call doesn't wait on a
  // door that is shut) and the same question is asked again on the main account.
  // Codex draws on the ChatGPT subscription through the CLI, which exists only on
  // the Mac — exactly the situation claude-side is in, so it takes the same road:
  // park a helper job and let the runner answer it. No API key is involved and none
  // must ever be: an OpenAI key here would bill per token.
  if (p === 'codex') {
    const out = await runHelperJob({
      prompt: toollessPrompt, feature, maxTokens, label,
      model: m || 'gpt-6-astra', waitMs: helperWaitMs, engine: 'codex', effort,
      // Which ChatGPT login answers. The DEFAULT is the Pro account: the other one
      // (Plus) is nearly out of allowance, and a caller that does not name an
      // account should not quietly spend the smaller bank (his call, 2026-09-21).
      // Only an explicit 'main' goes to Plus.
      account: account === 'main' ? 'main' : 'second',
    });
    if (out?.text) return { text: out.text, provider: 'codex', model: m || 'gpt-6-astra' };
    // "no runner" is the honest answer, not a reason to quietly use something else:
    // a lane picked by hand that silently becomes another lane is how a model choice
    // stopped meaning anything here once before.
    return { error: out?.error || 'codex_unavailable', message: out?.message || 'the Mac runner is not attached, so Codex cannot answer' };
  }

  if (p === 'claude-side') {
    const ask = (acct) => runHelperJob({
      prompt: helperTools ? prompt : toollessPrompt, feature, maxTokens, label, model: m,
      tools: helperTools, waitMs: helperWaitMs, account: acct, effort,
    });
    // An explicit account pick (the manual model-picker's "Claude (main)" lane
    // routed through claude-side, or a caller that wants ONLY the main account)
    // asks that account alone — no side-then-main dance, since the caller already
    // named the account it wants.
    if (account === 'main') {
      const mainBenched0 = router.isExhausted('claude-code', m || '');
      const mainProbe0 = mainBenched0 && router.mayProbe('claude-code', m || '');
      if (mainBenched0 && !mainProbe0) {
        return { error: 'claude_main_exhausted', message: 'main account is out of its five-hour window' };
      }
      const main0 = await ask('main');
      if (main0?.text) {
        if (mainBenched0) router.clearExhaustion('claude-code', m || '');
        return { text: main0.text, via: 'claude-main' };
      }
      const mainWhy0 = main0?.message || main0?.error || 'no answer';
      if (detectQuotaLimit('claude-code', mainWhy0) && !mainBenched0) {
        router.recordExhaustion({ providerId: 'claude-code', model: m, detectedBy: 'text', errText: mainWhy0, scope: 'session' });
      }
      return { error: 'claude_main_failed', message: mainWhy0 };
    }
    let sideWhy = null;
    // A benched account whose reset time is only a GUESS gets tried again every 20
    // minutes rather than believed (router.mayProbe). The guess always errs late, and
    // for this account late means leaving unspent exactly the credit that the
    // second-account-first policy exists to spend first.
    const sideBenched = router.isExhausted('claude-side', m || '');
    const sideProbe = sideBenched && router.mayProbe('claude-side', m || '');
    if (sideBenched && !sideProbe) {
      sideWhy = 'second account is out of its five-hour window';
      // An explicit "second account only" pick does not fall through to main just
      // because the ledger guesses the window is still shut — say so and stop.
      if (account === 'side') return { error: 'claude_side_exhausted', message: sideWhy };
    } else {
      const r = await ask('side');
      if (r?.text) {
        if (sideBenched) router.clearExhaustion('claude-side', m || '');
        return { text: r.text, via: 'claude-side' };
      }
      sideWhy = r?.message || r?.error || 'no answer';
      const spent = detectQuotaLimit('claude-side', sideWhy);
      // A small plan close to its ceiling does not always SAY so — it goes quiet and
      // the wait runs out. Observed on the world-look sweep: minutes of
      // "no response after 120s" from a near-full window, none of which read as a
      // limit, so nothing was ever re-asked and the answer was simply lost. Treat a
      // silence like a spent window for the purpose of asking the main account,
      // but do NOT bench the second account for it — a hiccup is not a ceiling.
      const wentQuiet = /no response|timed out|timeout/i.test(sideWhy);
      // An explicit "second account only" pick stops here either way: Antoine
      // picked that account specifically, so a quiet swap to the shared main
      // account would defeat the point of picking the small bank at all.
      if (account === 'side') {
        if (spent && !sideBenched) router.recordExhaustion({ providerId: 'claude-side', model: m, detectedBy: 'text', errText: sideWhy, scope: 'session' });
        return { error: r?.error || 'claude_side_failed', message: sideWhy };
      }
      if (!spent && !wentQuiet) {
        // An ordinary failure, not a spent window. Let the chain decide what is
        // next rather than spending the big account on a hiccup.
        return { error: r?.error || 'claude_side_failed', message: sideWhy };
      }
      // Don't re-record on a failed probe: it would stamp a fresh now+5h over a window
      // that is already running, so every probe would push the guessed return further
      // away and the panel's "resets in Xm" would creep instead of counting down.
      if (spent && !sideBenched) router.recordExhaustion({ providerId: 'claude-side', model: m, detectedBy: 'text', errText: sideWhy, scope: 'session' });
    }
    // Don't knock on a door already known to be shut. Without this the chain paid a
    // full helper wait (up to 120s) to be told again what the ledger already said, on
    // every single call until the window reset -- which is exactly the stall this
    // ladder exists to avoid. Same probe allowance as above: a guessed window is
    // re-tested every 20 minutes rather than trusted.
    const mainBenched = router.isExhausted('claude-code', m || '');
    const mainProbe = mainBenched && router.mayProbe('claude-code', m || '');
    if (mainBenched && !mainProbe) {
      return { error: 'claude_both_accounts_failed', message: `second account: ${sideWhy} | main account: out of its five-hour window` };
    }
    const main = await ask('main');
    if (main?.text) {
      if (mainBenched) router.clearExhaustion('claude-code', m || '');
      return { text: main.text, via: 'claude-main' };
    }
    const mainWhy = main?.message || main?.error || 'no answer';
    // Remember the big account's ceiling too. One detection spares every later
    // feature the same wait; resolveResetWindow() gives both subscriptions the same
    // five-hour window. A silence is deliberately NOT recorded here, for the reason
    // given above about the second account: a hiccup is not a ceiling.
    if (detectQuotaLimit('claude-code', mainWhy) && !mainBenched) {
      router.recordExhaustion({ providerId: 'claude-code', model: m, detectedBy: 'text', errText: mainWhy, scope: 'session' });
    }
    return { error: 'claude_both_accounts_failed', message: `second account: ${sideWhy} | main account: ${mainWhy}` };
  }
  if (p === 'opencode') {
    const mod = getProviderModule('opencode');
    const r = await mod.runToolless({ prompt: toollessPrompt, model: m, cwd: process.env.AGENT_CWD || process.cwd(), env: mod.spawnEnv(), timeoutMs });
    if (r.code === 0 && r.text) return { text: r.text, via: 'opencode' };
    return { error: 'opencode_failed', message: r.text || `exit ${r.code}` };
  }
  // Any catalogue (free OpenAI-compatible) provider
  const mod = getProviderModule(p);
  if (!mod) return { error: 'unknown_provider', message: p };
  // A paid lane named outright still asks its switch and the monthly cap first.
  if (isMeteredProvider(p)) {
    const why = paidLaneBlockReason(p);
    if (why) return { error: 'paid_lane_off', message: why };
    if (capStateSync().blocked) return { error: 'paid_lane_at_cap', message: 'the monthly paid-lane budget is used up' };
  }
  if (wantsTools && mod.chatCompletion) {
    return runCatalogueToolLoop({ mod, providerId: p, model: m, prompt, maxTokens, timeoutMs, tools, dispatchTool, maxRounds, toolResultCap, label, cacheKey });
  }
  const r = await mod.runToolless({ prompt: toollessPrompt, model: m, providerId: p, maxTokens, timeoutMs, images });
  if (isMeteredProvider(p)) {
    if (r.usage) { recordSpend({ model: m, usage: r.usage, providerId: p }); if (onUsage) onUsage(r.usage, { providerId: p, model: m }); }
    else console.warn(`[${label}] ${p}/${m} returned no usage block — this call is NOT counted against the monthly cap`);
  }
  if (r.code === 0 && r.text) return { text: r.text, via: p };
  return { error: `${p}_failed`, message: r.text || `exit ${r.code}` };
}

// The non-streaming half of "the engine has tools". Drives an OpenAI-compatible
// catalogue provider through the same rounds the streaming lane does, reusing
// openaiCompat.chatCompletion's Anthropic<->OpenAI translation rather than a
// second copy of it. Messages stay Anthropic-shaped here because that is what
// chatCompletion takes.
export async function runCatalogueToolLoop({ mod, providerId, model, prompt, maxTokens, timeoutMs, tools, dispatchTool, maxRounds, toolResultCap, label, cacheKey = null }) {
  const messages = [{ role: 'user', content: prompt }];
  // Text kept from a round that was cut off by the output ceiling, waiting for
  // the continuation that follows it.
  let carried = '';
  let continuations = 0;
  let toolRounds = 0;
  for (let round = 0; round < Math.max(1, maxRounds) + MAX_CONTINUATIONS; round++) {
    const out = await mod.chatCompletion({ providerId, model, messages, tools, maxTokens, timeoutMs, cacheKey });
    if (out.error) return { error: out.error, message: out.message, limit: out.limit || null };
    // Bill EVERY round, same reasoning as the streaming loop below: pricing only
    // the last round would bill a six-round tool answer as one.
    if (isMeteredProvider(providerId)) {
      if (out.usage) recordSpend({ model, usage: out.usage, providerId });
      else console.warn(`[${label}] ${providerId}/${model} round ${round} returned no usage block — this call is NOT counted against the monthly cap`);
    }
    const toolUses = (out.content || []).filter((b) => b.type === 'tool_use');
    if (!toolUses.length) {
      const text = out.text || (out.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      // Concatenated with no separator on purpose: the cut can fall inside a
      // word, and the continuation picks up from that exact letter.
      // A continuation after a clean sentence end that adds nothing real is
      // dropped, and the answer ends where it had already ended.
      if (continuations && endsSentence(carried) && isFakeResume(text)) return { text: carried.trim(), via: providerId };
      const whole = carried + (continuations && endsSentence(carried) && !/^\s/.test(text || '') ? '\n\n' : '') + (text || '');
      if (out.truncated && text && continuations < MAX_CONTINUATIONS) {
        continuations += 1;
        carried = whole;
        console.warn(`[${label}] ${providerId}/${model} hit the ${maxTokens}-token ceiling at ${whole.length} chars — asking it to carry on (${continuations}/${MAX_CONTINUATIONS})`);
        messages.push({ role: 'assistant', content: text });
        messages.push({ role: 'user', content: endsSentence(whole) ? CONTINUE_AFTER_SENTENCE : CONTINUE_INSTRUCTION });
        continue;
      }
      if (whole.trim()) return { text: whole.trim(), via: providerId };
      return { error: `${providerId}_failed`, message: 'empty_response' };
    }
    // Counted separately from `round`, which a continuation also advances — a
    // cut answer must not eat into the tool budget.
    toolRounds += 1;
    if (toolRounds >= Math.max(1, maxRounds)) {
      console.warn(`[${label}] ${providerId} hit the ${maxRounds}-round tool ceiling`);
      return { error: `${providerId}_failed`, message: 'too_many_tool_rounds' };
    }
    messages.push({ role: 'assistant', content: out.content });
    messages.push({
      role: 'user',
      content: await Promise.all(toolUses.map(async (tu) => {
        let result;
        try { result = await dispatchTool(tu.name, tu.input); } catch (e) { result = { error: e.message }; }
        return { type: 'tool_result', tool_use_id: tu.id, content: JSON.stringify(result ?? null).slice(0, toolResultCap) };
      })),
    });
  }
  return { error: `${providerId}_failed`, message: 'too_many_tool_rounds' };
}

// Model-lane policy: unconfigured features run on the OpenCode lane FIRST (the
// user's subscription — no API keys, already proven), with the direct-HTTP
// catalogue providers (Google AI Studio etc.) as the automatic fallback. A
// catalogue hit gets skipped for its reset window by the router's quota ledger,
// so Google's free-tier 429s can't slow the lane down. An explicit per-feature
// choice in AI Settings always wins (the moment the user picked a provider or
// model, this ordering is irrelevant — their choice is first in primaryChain).
// A benched lane whose reset time was GUESSED rather than read off a header is
// benched on no evidence at all. Google's 429 carries no reset time, so a single
// burst past its per-minute ceiling used to take Gemini out of the Room for a
// whole hour it did not owe — measured 2026-09-12: the lane was benched and
// answering perfectly well on the same key the whole time. A refused probe costs
// nothing and tells the truth, so a guessed bench is tried rather than believed.
// router.mayProbe hands out at most one probe every twenty minutes per lane and
// never probes a reset that came from a real source. Same reasoning as the
// claude-code / claude-side probes further down; the catalogue lanes simply never
// got it.
function benched(providerId, model = '') {
  if (!router.isExhausted(providerId, model)) return false;
  return !router.mayProbe(providerId, model);
}

// Which Gemini is awake. The Room's prompt helper wants Google specifically (his
// pick, 2026-09-29) and there are exactly two free models: Flash, then Flash Lite
// behind it. Same shape as the vision pick above — the stronger one first, the
// 500-a-day one when the stronger is resting, null when neither can answer.
export function geminiModel(prefer = 'gemini-flash-latest') {
  if (!process.env.GOOGLE_AI_STUDIO_API_KEY) return null;
  const pair = prefer === 'gemini-flash-lite-latest'
    ? ['gemini-flash-lite-latest', 'gemini-flash-latest']
    : ['gemini-flash-latest', 'gemini-flash-lite-latest'];
  for (const m of pair) if (!benched('google-ai-studio', m)) return m;
  return null;
}

export async function generateText({ prompt, feature, maxTokens = 800, label = 'ai-text', model: explicitModel = null, provider: explicitProvider = null, account: explicitAccount = null, timeoutMs = 90_000, maxAttempts = Infinity, claudeLastResort = false, helperTools = null, helperWaitMs = null, allowLongOutput = false, tools = null, dispatchTool = null, maxRounds = TOOL_MAX_ROUNDS, toolResultCap = TOOL_RESULT_CAP, cacheKey = null, tailReminder = null, onStatus = null, onUsage = null, images = null, requireVision = false, strictModel = false, effort = null }) {
  const { defaults, policy } = loadAiSettings();
  const featureDefaults = defaults[feature] || {};

  // A picture can only be seen on one lane in this app — Google's. When a
  // caller hands us images, force that lane outright rather than let the
  // feature's configured provider (which may not be able to see at all)
  // win. If Google is unkeyed or currently resting, drop the images and let
  // the call go through blind, exactly as it would with none at all — never
  // fail, and never swap in some other provider expecting it to see.
  if (images && images.length) {
    // The answer-again menu may name one exact Google model. Keep that choice:
    // the old vision shortcut always overwrote it with Flash, so choosing Flash
    // Lite still called Flash and returned the same rate limit.
    const requestedVisionModel = explicitProvider === 'google-ai-studio' && explicitModel
      ? explicitModel
      : null;
    // The stronger model first, the 500-a-day one behind it. Reading a picture
    // against a page of conversation and answering in a fixed shape is more than
    // flash-lite could hold — live, 2026-09-13, it kept returning the quoted line
    // and then stopping, with no reading at all. Looking is rare enough that
    // twenty a day is not a constraint.
    const visionModel = requestedVisionModel || (!benched('google-ai-studio', 'gemini-flash-latest')
      ? 'gemini-flash-latest'
      : (!benched('google-ai-studio', 'gemini-flash-lite-latest') ? 'gemini-flash-lite-latest' : null));
    if (!process.env.GOOGLE_AI_STUDIO_API_KEY || !visionModel) {
      if (requireVision) return { error: 'vision_unavailable', message: 'The image-reading lane is unavailable right now. Your image was not sent blind.' };
      images = null;
    } else {
      explicitProvider = 'google-ai-studio';
      explicitModel = visionModel;
    }
  }
  // A caller-named provider (the Room's manual model picker, or the /ask forced
  // lanes) wins outright over the feature's configured default — that is the
  // whole point of an explicit pick. See plan "chat-model-picker".
  const hasExplicitProvider = !!(explicitProvider && isKnownProvider(explicitProvider));
  // Free-first platform policy: an unconfigured feature runs on the opencode
  // free lane (never the Claude subscription, which is opt-in per feature/task).
  // An explicit `model` passed by the caller (tier-driven picks, e.g. deep-tier
  // uses the strongest free model) takes priority over the feature default.
  const providerId = hasExplicitProvider ? explicitProvider : (featureDefaults.provider || 'claude-side');
  let model = explicitModel || (hasExplicitProvider ? null : featureDefaults.model || null);
  // A caller's explicit model is a free-lane model id (the chat picks a fast free
  // one before it knows where the feature is pointed). If the feature has since
  // been aimed at a Claude subscription, that id names nothing there — so it is
  // dropped in favour of the configured model rather than passed on to produce a
  // provider/model pair that cannot exist. Skipped when the provider itself is an
  // explicit pick: there the model was chosen FOR that provider, not inherited
  // from a different one.
  if (!hasExplicitProvider && explicitModel && (providerId === 'claude-side' || providerId === 'claude-code')) {
    const cap = getProviderCapability(providerId);
    if (cap && !cap.cliModels.includes(explicitModel)) model = featureDefaults.model || null;
  }
  // Same reasoning for a catalogue provider, which had no such guard: a Claude
  // model id handed to Groq or OpenAI is a guaranteed model_not_found.
  if (!hasExplicitProvider && explicitModel && getProviderCatalog(providerId) && !explicitModelUsableBy(providerId, explicitModel)) {
    model = featureDefaults.model || null;
  }

  // Primary: the configured provider + its own tier chain (e.g. claude-code's
  // sonnet -> opus -> haiku, or opencode's default free model as an add-on).
  // claude-side is the one provider that is NOT dropped from its own chain when
  // the ledger says it is spent: its branch in runAttempt knows to go straight to
  // the main subscription instead. Removing it here would leave only the free lane
  // — the outcome this whole arrangement exists to avoid.
  const primaryUsable = isKnownProvider(providerId)
    && (providerId === 'claude-side' || !benched(providerId, model || ''));
  // A manually chosen provider+model is sometimes an identity, not merely the
  // first rung of a lane. Conversation length repair uses this so Gemini cannot
  // write the opening and a different Gemini model (or Claude) finish it.
  const primaryChain = primaryUsable
    ? (strictModel && hasExplicitProvider && model
        ? [{ provider: providerId, model }]
        : await getFallbackChain(feature, providerId, model, { noOpencodeBackup: hasExplicitProvider }))
    : [];

  // Catalogue tail: every free model with a key present, sorted by codingRank
  // descending, skipping anything the ledger currently marks exhausted. This is
  // the "always be able to run a model" guarantee — router.js is the single
  // source of truth for what's live, shared by the queue and chat too.
  // An explicit provider pick gets NO cross-provider fallback tail: Antoine chose
  // that lane on purpose, and quietly answering from a different one would defeat
  // the point of picking it (same reasoning as the account-only guards in
  // runAttempt's claude-side branch, above).
  const { chain: catalogueChain } = (policy === 'auto_free' && !hasExplicitProvider)
    ? router.pickChain({ exclude: primaryChain.map((a) => ({ provider: a.provider, model: a.model })) })
    : { chain: [] };

  // OpenCode-first ordering: the configured provider (default: opencode free
  // lane) is tried before the catalogue fallback (see the policy comment above
  // generateText). maxAttempts bounds how many backends we will burn time on —
  // chat replies pass a small limit so a stalled free model can never make a
  // reply hang for minutes.
  const fullChain = [...primaryChain, ...catalogueChain];
  const failures = [];
  // Attempts and failure MESSAGES are counted separately (2026-08-21). They used to be the
  // same array, so the two `continue` branches below — a model the ledger has benched, and
  // one this process saw stall recently — each burned one of the caller's attempts. Skipping
  // a benched model costs no network, no money and no time, so it was never an attempt; and
  // the consequence was a call that returned generation_failed HAVING ASKED NOBODY, purely
  // because unrelated features had benched three models first. That is why a world-look
  // occasionally came back with nothing and no error worth reading.
  //
  // Safe against the metered lane: walking further down the chain cannot reach the paid row,
  // because pickChain() -> listModels() defaults includeMetered:false (see catalog.js, "The
  // one metered exception"). Re-check that if this loop ever changes again.
  let attempted = 0;
  // The Room's own answer (and its length continuation, and its free-lane fallback
  // when a paid lane fails, which arrives with no feature) is never held back by
  // the reserve below; everything else is background work.
  // A chapter name is one tiny call he asked for by clicking, so it counts as his too.
  // The works an answer names are part of the answer he reads: their covers and
  // clickable titles came back empty all evening once the background share ran out
  // (2026-10-09), so that reading counts as the answer too.
  const forAnswer = feature === 'studio' || /^(conversations:(chat|length-continuation|chapter-name|works)|room:(work-note|book-genre|people|person-card)|library-search)\b/.test(String(label || ''));
  // Rough token count, the same 3.6-chars-a-token rule promptCharBudget uses.
  const promptTokens = Math.ceil(String(prompt || '').length / 3.6);

  for (const attempt of fullChain) {
    if (attempted >= maxAttempts) break;
    const { provider: p, model: m } = attempt;
    if (benched(p, m) || benched(p, '')) {
      failures.push(`${p}:${m}:cooldown`);
      continue;
    }
    // A lane whose per-minute token ceiling is smaller than the prompt cannot
    // ever take it — Groq's free tier stops at 7-8k tokens a minute and a Room
    // turn is nearer 27k. Asking anyway wastes an attempt and comes back as a
    // 429, which used to be read as a spent quota and benched the whole lane for
    // the rest of the day over a prompt that was simply too big.
    const tpm = getModelCatalog(p, m)?.tpmTokens;
    if (tpm && promptTokens + maxTokens > tpm) {
      failures.push(`${p}:${m}:prompt-too-big-for-lane`);
      continue;
    }
    if (isStalled(p, m)) {
      failures.push(`${p}:${m}:stalled-recently`);
      continue;
    }
    // Room answers first. Nearly every feature in AI Settings points at the same
    // free Gemini model as the Room, and one Room message sets off six to eight
    // more calls on it (second read, works, titles he typed, analogies, the
    // world-look, memory). Google's allowance is per model per day, so by evening
    // the background work had spent it and his own questions came back
    // "rate-limited" (2026-09-26). Past 70% of the day's allowance, background
    // work walks on to the next free lane and the rest is kept for answers.
    if (!forAnswer && keptForAnswers(p, m)) {
      failures.push(`${p}:${m}:kept-for-room-answers`);
      continue;
    }

    // Where the minute actually goes. A dead lane costs a full timeout before the
    // next one is tried, and from outside that is indistinguishable from a model
    // thinking hard — so say which one is being asked, and say when one gives up.
    if (onStatus) { try { onStatus(failures.length ? `That lane did not answer — trying ${laneName(p, m)}…` : `Asking ${laneName(p, m)}…`); } catch {} }
    let result = await runAttempt({ provider: p, model: m, prompt, maxTokens, label, timeoutMs, feature, helperTools, helperWaitMs, allowLongOutput, tools, dispatchTool, maxRounds, toolResultCap, cacheKey, tailReminder, onUsage, account: p === providerId ? explicitAccount : null, images, effort });
    // "High demand" is the provider's busy signal, not a verdict on this request or
    // this lane: it usually clears in seconds. A hand-picked model has no next rung,
    // so without this one busy second failed the whole turn (2026-09-25).
    for (const wait of [3000, 8000]) {
      if (result?.text || !BUSY_RE.test(String(result?.message || result?.error || ''))) break;
      if (onStatus) { try { onStatus(`${laneName(p, m)} is busy — trying again…`); } catch {} }
      await new Promise((r) => setTimeout(r, wait));
      result = await runAttempt({ provider: p, model: m, prompt, maxTokens, label, timeoutMs, feature, helperTools, helperWaitMs, allowLongOutput, tools, dispatchTool, maxRounds, toolResultCap, cacheKey, tailReminder, onUsage, account: p === providerId ? explicitAccount : null, images, effort });
    }
    attempted += 1;
    recordLaneCall(p, m, !!result?.text, label);

    if (result?.text) {
      // A lane that answered is not spent, whatever the guess said. Clears the
      // bench immediately rather than leaving the rest of the hour unserved.
      router.clearExhaustion(p, m);
      // The daily ledger exists to restrain the shared lanes — the free models and
      // the main subscription. The second account has its own ceiling and its own
      // bill, so counting it here would let a few chat questions starve the day's
      // world-looks for no reason.
      if (result.via !== 'claude-side') recordSideCall();
      if (failures.length) console.warn(`[${label}] recovered via ${result.via} after ${failures.join(' | ')}`);
      return { ...result, provider: p, model: m };
    }

    const errMsg = result?.message || result?.error || 'unknown';
    failures.push(`${p}:${m}:${errMsg}`);

    if (isStall(errMsg)) markStalled(p, m);
    // "Request too large" arrives as a 429 like a spent allowance does, and it is
    // nothing of the kind: the lane is fine, this one prompt did not fit. Benching
    // it took Groq out for twelve hours the first time it saw a Room turn.
    if (detectQuotaLimit(p, errMsg) && !/request too large|reduce your message size|too many tokens|context length/i.test(errMsg)) {
      router.recordExhaustion({ providerId: p, model: m, detectedBy: 'text', errText: errMsg });
    }
  }

  // Last resort: hand it to Claude via the local runner (see helper_jobs in
  // schema.js). Opt-in per caller, and only reachable HERE — after every free
  // backend has already failed — so the ordinary path still costs nothing.
  if (claudeLastResort && !strictModel) {
    const viaClaude = await runHelperJob({ prompt, feature, maxTokens, label, tools: helperTools, waitMs: helperWaitMs });
    if (viaClaude?.text) {
      recordSideCall();
      console.warn(`[${label}] recovered via claude-helper after ${failures.join(' | ')}`);
      return viaClaude;
    }
    failures.push(`claude-helper:${viaClaude?.message || 'unavailable'}`);
  }

  // A chain can end without a single request being sent: one keyed free provider,
  // every one of its models benched by the ledger. `failures` then holds only
  // cooldown notes (or nothing at all), and the caller used to get an empty
  // message — which the Room printed as a bare error code.
  const message = attempted
    ? (plainFailure(failures.join(' | '), timeoutMs) || 'That answer did not come back. Nothing was lost — send it again.')
    : 'Every free lane is resting right now — they come back on their own. Wait a minute and send it again, or pick another model in the dropdown.';
  console.error(`[${label}] all backends failed — ${message}`);
  return { error: 'generation_failed', message };
}

// Only the message that reaches the caller — a provider's raw failure text can be
// a 500-character JSON blob, and in the Room it is shown to Antoine verbatim as the
// assistant's reply. Every earlier use of `failures` inside the chain loop stays
// untouched: getFallbackChain's stall guard matches on the raw text.
const BUSY_RE = /high demand|overloaded|UNAVAILABLE|\b503\b/i;
function plainFailure(text, timeoutMs) {
  let out = String(text || '');
  // undici's AbortError message, which says nothing about what happened.
  out = out.replace(/This operation was aborted\.?/gi, `timed out after ${Math.round(timeoutMs / 1000)}s`);
  // Google's free tier caps some models by input tokens PER DAY (gemini-pro-latest
  // hits this; flash does not). The reply is a nested JSON error — unreadable, and
  // it looks like a bug rather than a limit that resets.
  if (/PerDay-FreeTier|GenerateContentInputTokensPerModel/.test(out)) {
    return "Google's free daily allowance for this model is used up — it resets tomorrow. Pick one of the Flash models, or Auto, in the meantime.";
  }
  // The runner-backed lanes (Claude subscriptions, Codex) name the Mac in their own
  // failure text; without this the Room printed the raw "codex:gpt-6-astra:no runner
  // attached" as the assistant's reply.
  if (/no runner attached|not answering right now|runner is not attached/i.test(out)) {
    return 'The Mac that runs this model is not answering right now. Send it again in a moment, or pick another model in the dropdown.';
  }
  if (BUSY_RE.test(out)) {
    return "That model is overloaded right now (Google's side, not ours). Send it again in a minute, or pick another model in the dropdown.";
  }
  if (/exceeded your current quota|RESOURCE_EXHAUSTED/i.test(out)) {
    return "That model is rate-limited right now — wait a moment, or pick another one in the model dropdown.";
  }
  // A provider's raw 400 is a nested JSON blob, and in the Room it was being shown
  // verbatim as the assistant's reply — twenty lines of braces where an answer
  // should be. Pull out the one human sentence the blob contains and drop the rest;
  // the full text is already on the server log for whoever is debugging.
  const blob = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(out);
  if (blob && /^[\s\S]*[[{]/.test(out)) {
    let detail = blob[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').trim();
    if (detail.length > 220) detail = `${detail.slice(0, 220)}…`;
    return `That model refused the request: ${detail} Try another model in the dropdown — and tell Claude Code, because this one is a bug rather than a limit.`;
  }
  return out;
}

// ─── Helper-job worker side (called by routes/worker.js) ─────────────────────
// The runner claims one job at a time between its queue polls. A job left
// 'running' by a runner that died is re-offered after HELPER_CLAIM_STALE_MS —
// the caller's own 120s deadline means a lost job simply expires either way.
const HELPER_CLAIM_STALE_MS = 90_000;

// A runner started before a model-free kind existed would answer it as a Claude
// call, so such a kind is handed only to a runner that names it when it claims.
const OPT_IN_KINDS = ['amazon_stars'];
export function claimHelperJob({ kinds = [] } = {}) {
  if (!db) return null;
  if (Date.now() - _lastHelperPrune > 10 * 60_000) pruneHelperJobs();
  const staleCutoff = new Date(Date.now() - HELPER_CLAIM_STALE_MS).toISOString();
  // A job carrying its own (longer) deadline is not stale until THAT has passed —
  // otherwise a question asked at the deepest thinking setting is handed out again
  // every 90 seconds while the first run is still writing, and the Mac ends up
  // answering the same question four times over (found 2026-09-21 alongside the
  // Codex timeout). 30s of slack so the runner's own reply always wins the race.
  db.prepare(`
    UPDATE helper_jobs SET status='queued', claimed_at=NULL
     WHERE status='running'
       AND claimed_at < CASE
             WHEN timeout_ms IS NOT NULL AND timeout_ms > ?
               THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || ((timeout_ms + 30000) / 1000.0) || ' seconds')
             ELSE ?
           END
  `).run(HELPER_CLAIM_STALE_MS, staleCutoff);
  const skip = OPT_IN_KINDS.filter((k) => !(Array.isArray(kinds) && kinds.includes(k)));
  const job = db.prepare(`SELECT id, feature, label, prompt, max_tokens, model, allowed_tools, account, kind, engine, timeout_ms, effort FROM helper_jobs WHERE status='queued'${skip.length ? ` AND kind NOT IN (${skip.map(() => '?').join(',')})` : ''} ORDER BY created_at LIMIT 1`).get(...skip);
  if (!job) return null;
  db.prepare(`UPDATE helper_jobs SET status='running', claimed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).run(job.id);
  return job;
}

export function recordHelperResult(id, { text = null, error = null } = {}) {
  if (!db) return false;
  const row = db.prepare(`SELECT status FROM helper_jobs WHERE id=?`).get(id);
  if (!row) return false;
  // The caller may already have given up and marked it failed — leave that alone
  // so a late answer can't look like a success nobody is waiting for.
  if (row.status !== 'running') return false;
  if (text) {
    db.prepare(`UPDATE helper_jobs SET status='done', result_text=?, finished_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).run(text, id);
  } else {
    db.prepare(`UPDATE helper_jobs SET status='failed', error=?, finished_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).run(error || 'no text', id);
  }
  return true;
}

// How long a caller will wait for the runner to pick up and answer a helper job
// before giving up. The runner polls every 5s while idle and the call itself is
// capped at 60s on its side, so this is generous rather than tight — but it IS
// a hard cap: a helper job must never become a second way for a task to hang.
const HELPER_WAIT_MS = 120_000;
// A second-account job is not a rescue — it is the ordinary path for the features
// pointed at that subscription, and one that may be reading code before it answers.
// 120s was already what produced most of the "no response" failures when this
// channel was only ever a fallback; as the primary route it needs real room.
const HELPER_SIDE_WAIT_MS = 180_000;
const HELPER_POLL_MS = 1_500;

// How long to wait for the runner's next claim poll before declaring it absent.
// Covers a container restart (which forgets the last poll) and a brief network
// blip; the runner polls every 5s, so three of those is proof enough.
const RUNNER_ATTACH_GRACE_MS = 16_000;

// Helper kinds the Mac answers with local git/grep and no model at all. Anything
// not in here is a Claude call, which is the default.
const MODEL_FREE_KINDS = new Set(['repo_probe', 'witness', 'amazon_stars']);

// Park a request for the local runner and wait for its answer. Returns
// { text } on success, { error, message } otherwise. Never throws.
async function runHelperJob({ prompt, feature, maxTokens, label, tools = null, waitMs = null, model = null, account = 'main', kind = 'text', engine = 'claude', effort = null }) {
  if (!db) return { error: 'no_db' };
  try {
    // Only worth parking if a runner is actually attached — otherwise this is a
    // guaranteed 120s wait for nothing.
    //
    // But "attached" is decided by the runner's last claim poll, which lives in
    // THIS process's memory (taskRunner.js#_lastClaimPollAt) and is therefore
    // empty for the first seconds after every restart — and every push to develop
    // restarts the container. A question asked in that window used to come back as
    // the words "no runner attached" printed where the answer goes, while the Mac
    // was running the whole time (2026-09-21, a Codex turn in the Room). The runner
    // polls every 5s, so waiting a few of those costs nothing when it really is
    // gone and saves the answer when it is not.
    const { runnerStatus } = await import('../taskRunner.js');
    if (!runnerStatus()?.connected) {
      const until = Date.now() + RUNNER_ATTACH_GRACE_MS;
      while (Date.now() < until && !runnerStatus()?.connected) {
        await new Promise((r) => setTimeout(r, HELPER_POLL_MS));
      }
      if (!runnerStatus()?.connected) {
        return { error: 'no_runner', message: 'the Mac that runs this model is not answering right now — try again in a moment, or pick another model in the dropdown' };
      }
    }

    const id = randomUUID();
    // The model goes on the row. It used to be accepted and then dropped, so every
    // helper job silently ran on the runner's own default — invisible while haiku
    // was the only answer anyone wanted, and wrong the moment one feature (the
    // task-card chat) needs a stronger model than the rest.
    // A caller that asked for a long wait is telling the runner it may take that
    // long. Without passing it through, the runner keeps its own 120s cap and hangs
    // up on a job the caller is still waiting for — which is exactly how the
    // umbrella derivation failed every time while looking like a model problem.
    // Trimmed by a poll interval so the runner always answers INSIDE the caller's
    // window rather than into a deadline that has just expired.
    const jobTimeoutMs = (Number.isFinite(waitMs) && waitMs > HELPER_WAIT_MS)
      ? Math.max(0, waitMs - HELPER_POLL_MS * 2)
      : null;
    db.prepare(`INSERT INTO helper_jobs (id, feature, label, prompt, max_tokens, allowed_tools, model, account, kind, engine, timeout_ms, effort) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, feature || 'unknown', label || '', prompt, maxTokens || 800, tools || null,
        model || (engine === 'codex' ? 'gpt-6-astra' : 'haiku'),
        account === 'side' ? 'side' : (account === 'second' ? 'second' : 'main'), MODEL_FREE_KINDS.has(kind) ? kind : 'text',
        engine === 'codex' ? 'codex' : 'claude',
        jobTimeoutMs, effort || null);

    // A caller with a person waiting on the other end (the task-card chat) sets
    // its own, much shorter deadline: 120s is right for rescuing a background
    // step, and far too long for someone watching a chat bubble.
    const budgetMs = Number.isFinite(waitMs) && waitMs > 0
      ? waitMs
      : (account === 'side' ? HELPER_SIDE_WAIT_MS : HELPER_WAIT_MS);
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, HELPER_POLL_MS));
      const row = db.prepare(`SELECT status, result_text, error FROM helper_jobs WHERE id=?`).get(id);
      if (!row) return { error: 'helper_lost' };
      if (row.status === 'done' && row.result_text) return { text: row.result_text, via: 'claude-helper' };
      if (row.status === 'failed') return { error: 'helper_failed', message: row.error || 'unknown' };
    }
    // Timed out waiting: mark it so the runner does not answer into the void.
    db.prepare(`UPDATE helper_jobs SET status='failed', error='caller timed out', finished_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND status IN ('queued','running')`).run(id);
    return { error: 'helper_timeout', message: `no answer in ${Math.round(budgetMs / 1000)}s` };
  } catch (e) {
    return { error: 'helper_error', message: e.message };
  }
}

// Park a job that is NOT a model call: the runner answers it with local git/grep
// and no Claude involvement at all. Exposed separately from generateText because it
// shares nothing with text generation except the delivery channel — no provider, no
// model, no fallback chain, and nothing to charge against any account.
//
// Returns the parsed facts, or null. Null must always be survivable by the caller:
// with no runner attached (the ordinary state of the Railway container when the Mac
// is asleep) this returns immediately rather than waiting, so a probe can never be
// the reason a task sits in "drafting a plan".
export async function runRepoProbe({ request, waitMs = 20_000, label = 'repo-probe' }) {
  const r = await runHelperJob({
    prompt: JSON.stringify(request || {}),
    feature: 'probe',
    maxTokens: 1,
    label,
    waitMs,
    kind: 'repo_probe',
  });
  if (!r?.text) return null;
  try { return JSON.parse(r.text); } catch { return null; }
}

// The architecture tree's file/symbol/route witnesses (services/witnessCheck.js).
// Same model-free channel as the repo probe, and null for the same reasons: no
// runner attached, no answer in time, or a reply that will not parse. Every one of
// those must reach the caller as "not checked" — witnessCheck.js turns a missing
// result into "leave the node exactly as it was", never into a retirement.
//
// That also covers the deploy gap. A runner started before this existed does not
// know the 'witness' kind and falls through to its Claude branch: max_tokens is 1,
// so the call is worth nothing, and whatever comes back will not parse as results
// — so the whole batch reads as "not checked" until the runner is restarted.
export async function runWitnessProbe({ request, waitMs = 30_000, label = 'witness-check' }) {
  const r = await runHelperJob({
    prompt: JSON.stringify(request || {}),
    feature: 'witness',
    maxTokens: 1,
    label,
    waitMs,
    kind: 'witness',
  });
  if (!r?.text) return null;
  try { return JSON.parse(r.text); } catch { return null; }
}

// A book's Amazon stars read from the Mac, whose home connection Amazon answers
// when it turns the Railway container away (services/amazonStars.js). Null when
// no runner is attached, the runner predates this kind, or nothing came back.
export async function runAmazonStarsProbe({ title, creator = '', isbn = '', waitMs = 15_000 }) {
  const r = await runHelperJob({
    prompt: JSON.stringify({ title, creator, isbn }),
    feature: 'amazon-stars',
    maxTokens: 1,
    label: 'amazon-stars',
    waitMs,
    kind: 'amazon_stars',
  });
  if (!r?.text) return null;
  try { const o = JSON.parse(r.text); return o && o.stars > 0 ? o : null; } catch { return null; }
}

// Low-level: call a specific provider/model directly (for the judge/summary which
// want a specific model regardless of feature defaults)
export async function generateTextDirect({ prompt, provider, model, maxTokens = 800, label = 'ai-text-direct', timeoutMs = 90_000, allowLongOutput = false, account = null, tailReminder = null, onUsage = null, effort = null }) {
  if (!isKnownProvider(provider)) return { error: 'unknown_provider', message: provider };
  const result = await runAttempt({ provider, model, prompt, maxTokens, label, timeoutMs, allowLongOutput, account, tailReminder, onUsage, effort });
  // Counted like every other call, or a rewrite on the free Gemini spends its
  // allowance where neither ledger can see it.
  recordLaneCall(provider, model, !!result?.text, label);
  if (result?.text) {
    recordSideCall(); // one helper call in the daily budget ledger
    return { ...result, provider, model };
  }
  const errMsg = result?.message || result?.error || 'unknown';
  if (detectQuotaLimit(provider, errMsg)) {
    router.recordExhaustion({ providerId: provider, model, detectedBy: 'text', errText: errMsg });
  }
  return result;
}

// ─── Daily helper budget (free-only plan) ────────────────────────────────────
// The queue's short text steps (plan drafts, world-look, summaries, tree
// classification) count into a per-UTC-day ledger. The budget throttles only
// the OPTIONAL passes (world-look, draft speed tiers) — the queue itself never
// waits on it. Every call into an ai/text.js seam costs one ledger unit.

// Today's helper-call count (rolls over at UTC midnight by the day key).
export function sideCallsToday() {
  if (!db) return 0;
  const day = new Date().toISOString().slice(0, 10);
  const row = db.prepare(`SELECT calls FROM side_call_ledger WHERE day=?`).get(day);
  return row ? row.calls : 0;
}

// The configured daily helper budget (ai_settings.side_call_budget).
export function sideCallBudgetLimit() {
  return loadAiSettings().queue?.sideCallBudget ?? 30;
}

// Count one helper call for today. Every call counts, exactly once.
//
// There was a 100ms write throttle here, and because this is called AFTER a call
// succeeds, calls that finished close together were counted as ONE — so the daily budget
// silently under-counted precisely when the most work was happening, and stopped being
// the restraint it exists to be. The increment is a single atomic
// `INSERT ... ON CONFLICT ... calls = calls + 1`, and the write rate is bounded by model
// latency (seconds, not milliseconds), so the throttle was guarding nothing. It matters
// more now that a metered lane exists at all — do not reinstate it.
// One row per lane per UTC day: how many calls it answered, and how many it
// refused. The platform-wide side_call_ledger cannot say which lane spent the
// day's allowance or which one is refusing, and that is the question the quota
// table in AI Settings has to answer.
// The date Google's free allowance counts by: midnight in California.
export function allowanceDay(at = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

// Calls a lane answered on the current allowance day, from the per-feature ledger.
export function laneCallsThisAllowanceDay(providerId, model) {
  if (!db) return 0;
  try {
    return db.prepare(`SELECT COALESCE(SUM(calls),0) AS n FROM lane_call_labels WHERE day=? AND provider_id=? AND model=?`)
      .get(allowanceDay(), providerId, model || '').n;
  } catch { return 0; }
}

// Which feature spent what on the current allowance day (the AI Settings quota
// table, and anyone asking where the free Gemini went).
export function laneLabelUsage(day = allowanceDay()) {
  if (!db) return { day, rows: [] };
  try {
    return { day, rows: db.prepare(`SELECT provider_id, model, label, calls, refusals FROM lane_call_labels WHERE day=? ORDER BY calls DESC, refusals DESC`).all(day) };
  } catch { return { day, rows: [] }; }
}

const ANSWER_RESERVE = 0.3;

// Lanes that take a conversation as real turns on the streaming path.
const TURN_PROVIDERS = new Set(['google-ai-studio', 'openai']);
// Only lanes with a known daily allowance, and only Google's, whose day and
// counting the ledger above matches. Other free lanes refuse per minute, which a
// daily reserve cannot help.
function keptForAnswers(providerId, model) {
  if (providerId !== 'google-ai-studio') return false;
  const rpd = getModelCatalog(providerId, model)?.limits?.rpd;
  if (!rpd) return false;
  return laneCallsThisAllowanceDay(providerId, model) >= Math.floor(rpd * (1 - ANSWER_RESERVE));
}

export function recordLaneCall(providerId, model, answered, label = '') {
  if (!db || !providerId) return;
  try {
    db.prepare(`INSERT INTO lane_call_labels (day, provider_id, model, label, calls, refusals, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ON CONFLICT(day, provider_id, model, label) DO UPDATE SET
        calls = calls + excluded.calls,
        refusals = refusals + excluded.refusals,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
      .run(allowanceDay(), providerId, model || '', String(label || '').slice(0, 80), answered ? 1 : 0, answered ? 0 : 1);
  } catch {}
  const day = new Date().toISOString().slice(0, 10);
  try {
    db.prepare(`INSERT INTO lane_call_ledger (day, provider_id, model, calls, refusals, updated_at)
      VALUES (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ON CONFLICT(day, provider_id, model) DO UPDATE SET
        calls = calls + excluded.calls,
        refusals = refusals + excluded.refusals,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
      .run(day, providerId, model || '', answered ? 1 : 0, answered ? 0 : 1);
  } catch {}
}

export function recordSideCall() {
  if (!db) return;
  const day = new Date().toISOString().slice(0, 10);
  db.prepare(`INSERT INTO side_call_ledger (day, calls, updated_at) VALUES (?, 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ON CONFLICT(day) DO UPDATE SET calls = calls + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`).run(day);
}

// Drop a caller's explicit model when the target provider demonstrably cannot
// serve it, so the configured model is used instead of a doomed request.
//
// Real failure this fixes: Idea Studio passes CONVO_CHAT_MODEL as a preference
// (`claude-sonnet-4-5` on Railway). Pointed at the OpenAI lane, that preference
// overrode the configured gpt-4o and OpenAI was asked for a Claude model — a hard
// model_not_found, every time. The lane looked broken when it was only being asked
// the wrong question.
//
// Only catalogue providers are checked: their model lists are static and known, so
// "not in the list" is real evidence. opencode's models are discovered at runtime,
// so an unknown id there proves nothing and is left alone.
function explicitModelUsableBy(providerId, model) {
  if (!model) return false;
  const cat = getProviderCatalog(providerId);
  if (!cat) return true;                       // not a catalogue provider — no opinion
  return !!getModelCatalog(providerId, model);
}

// ─── Streaming text (Idea Studio conversations) ───────────────────────────────
// A deliberately narrow sibling of generateText(): the ONLY lane it streams is an
// explicitly-configured metered provider (today: openai/gpt-4.1). Everything else
// falls through to generateText() and is delivered as one chunk, so callers have
// a single code path and nothing else in the app changes behaviour.
//
// Shape: takes an onToken(text) callback, resolves to the same
// { text, via } | { error, message } that generateText returns, plus an optional
// `notice` — a plain-English sentence explaining why the answer did NOT come from
// where it was configured to come from.
//
// That notice is not decoration. The standing complaint about this lane is that
// it falls back to a cheaper model WITHOUT SAYING SO, so a fallback that stays
// quiet is the bug, not the feature. Every early return below either streams from
// A tool call, in words rather than in function names. Nothing is invented here:
// each phrase says what that tool actually reads, so the line under the dots is a
// report and not a decoration. An unknown tool degrades to a plain "looking
// something up" rather than leaking a function name into the room.
const TOOL_PHRASES = {
  search_entities: 'Searching the corpus',
  get_entity: 'Reading a card',
  list_clusters: 'Looking through the clusters',
  list_continuum_axes: 'Looking at the continuum axes',
  nearby_on_axis: 'Finding what sits nearby on that axis',
  list_knowledge_docs: 'Looking through the documents',
  read_knowledge_doc: 'Reading a document',
  list_architecture_components: 'Reading the build',
  read_tech_tree: 'Reading the tech tree',
  list_theme_clusters: 'Looking through the themes',
  theme_cluster_for_tag: 'Placing that theme',
  list_recent_work: 'Checking recent work',
  recall_memory: 'Remembering what you said before',
};
// A backend, named the way Antoine names them rather than by provider id.
// A model id read as a name (his ask, 2026-09-24): "gemini-flash-lite-latest" is
// "Gemini Flash Lite", "groq/llama-3.1-8b-instant" is "Llama 3.1 8B Instant" — no
// dashes, no slashes, no "latest". The same rule the Room's model menu uses.
const WORD_CASE = { gpt: 'GPT', oss: 'OSS', ai: 'AI', gemma: 'Gemma', llama: 'Llama', qwen: 'Qwen', glm: 'GLM', kimi: 'Kimi', deepseek: 'DeepSeek', mini: 'Mini', pro: 'Pro', flash: 'Flash', lite: 'Lite', sonnet: 'Sonnet', opus: 'Opus', haiku: 'Haiku', fable: 'Fable' };
export function prettyModel(model) {
  const tail = String(model || '').split('/').pop().replace(/[-_]latest$/i, '').replace(/[-_]preview(?:[-_]\d+)?$/i, '').replace(/[-_]\d{8}$/, '');
  // "claude-opus-5-5" → "Opus 5.5": the maker is already said, and two version digits are one version.
  const t2 = tail.replace(/^claude[-_]/i, '').replace(/(\d)[-_](\d)(?![\d.a-z])/g, '$1.$2');
  return t2.split(/[-_ ]+/).filter(Boolean).map((w) => {
    const lw = w.toLowerCase();
    if (WORD_CASE[lw]) return WORD_CASE[lw];
    if (/^\d+(?:\.\d+)?[bkm]$/i.test(w)) return w.toUpperCase();
    return /^[a-z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w;
  }).join(' ');
}
function laneName(providerId, model = null) {
  const base = { 'claude-side': 'your second Claude', 'claude-code': 'Claude', openai: 'GPT', opencode: 'the free lane', 'google-ai-studio': 'Gemini' }[providerId] || providerId;
  if (!model || /^opencode\//.test(model)) return base;
  const pretty = prettyModel(model);
  if (!pretty) return base;
  // "Gemini Flash Lite", not "Gemini (Gemini Flash Lite)".
  const baseWord = base.replace(/^your second /, '');
  if (pretty.toLowerCase().startsWith(baseWord.toLowerCase())) return base.startsWith('your') ? `your second ${pretty}` : pretty;
  if (providerId === 'claude-code' || providerId === 'claude-side') return `${base} ${pretty}`;
  return pretty;
}

function describeToolCall(name, input) {
  const phrase = TOOL_PHRASES[name] || 'Looking something up';
  // The one argument worth showing: what it is actually looking for.
  const q = input && (input.query || input.q || input.name || input.title || input.tag || input.id);
  const term = typeof q === 'string' && q.trim() ? ` — ${q.trim().slice(0, 60)}` : '';
  return `${phrase}${term}…`;
}

// OpenAI's tokens-per-minute ceiling counts the question and the answer TOGETHER,
// and rejects the call outright when the pair is over it — no partial answer, no
// waiting it out, because the request is over the limit no matter when it is sent.
// So the longer the answer asked for, the less the question may carry. 30000 is
// the tier this account is on; raise the env var when OpenAI raises the tier.
//
// Returns the number of prompt CHARACTERS that still fit, or null for a lane with
// no such ceiling (every free provider, and Claude). 3.6 chars/token is
// deliberately below the ~4 this app's English prose actually measures: guessing
// low trims a little more than strictly needed, guessing high fails the call.
const OPENAI_TPM_LIMIT = Number(process.env.OPENAI_TPM_LIMIT || 30000);
const TPM_HEADROOM_TOKENS = 3000; // tool results, and the count never being exact

export function promptCharBudget({ feature, provider = null, maxTokens = 0 }) {
  const { defaults } = loadAiSettings();
  const featureDefaults = defaults[feature] || {};
  const providerId = provider && isKnownProvider(provider) ? provider : (featureDefaults.provider || 'claude-side');
  if (providerId !== 'openai') return null;
  const room = OPENAI_TPM_LIMIT - maxTokens - TPM_HEADROOM_TOKENS;
  return Math.max(20000, Math.round(room * 3.6));
}

// the paid lane or carries a notice.
export async function generateTextStream({
  prompt, feature, maxTokens = 800, label = 'ai-text-stream', model: explicitModel = null,
  provider: explicitProvider = null, account: explicitAccount = null,
  timeoutMs = 90_000, allowLongOutput = false, onToken = null, onUsage = null,
  tools = null, dispatchTool = null, maxRounds = TOOL_MAX_ROUNDS, toolResultCap = TOOL_RESULT_CAP,
  // Progress, not content: called with a short human phrase whenever the turn
  // moves to a new phase (a lookup, a retry on another lane). The Room shows it
  // where the three dots used to sit alone, so a minute of silence says what it
  // is doing. Never required — every caller may leave it null.
  // Forwarded to generateText: with only one free provider keyed, a rate-limited
  // Google leaves the chain empty and a person watching the Room gets nothing.
  // The helper lane costs no money and returns instantly when no runner is
  // attached, so it is the right last resort for a turn someone is waiting on.
  claudeLastResort = false, helperWaitMs = null,
  cacheKey = null, tailReminder = null, onStatus = null, images = null, requireVision = false,
  strictModel = false,
  // How hard the chosen model may think, when the lane HAS a dial (the two Claude
  // subscriptions and Codex). Null means the engine's own default. Picked per
  // conversation in the Room beside the model itself (2026-09-21).
  effort = null,
  // Real turns instead of one prompt (the Room's blank lane, 2026-09-30): sent as
  // they are, on the streaming path, whether the lane is paid or free.
  messages: presetMessages = null,
  // The Room's ordinary answer as real turns (2026-10-08): context as a system
  // message, then the conversation as it was said. Used only on a lane that takes
  // real turns; everywhere else the flat prompt goes, unchanged.
  turns = null,
}) {
  // A hand-picked paid OpenAI model can see the image too. This has to happen
  // before the general vision fork below: that fork deliberately defaults every
  // other image to Gemini, which used to erase an explicit OpenAI retry choice.
  // Keep the same paid-lane switch and monthly-cap guards as an ordinary OpenAI
  // Room turn; an exact pick fails plainly instead of silently changing models.
  if (images && images.length && explicitProvider === 'openai' && explicitModel) {
    const unavailable = (message) => {
      if (strictModel) return { error: 'selected_model_unavailable', message };
      return { error: 'openai_unavailable', message };
    };
    const why = openAiStudioBlockReason();
    if (why || !openAiStudioEnabled()) {
      return unavailable(`The paid OpenAI lane is switched off (${why || 'not enabled'}).`);
    }
    const cap = capStateSync();
    if (cap.blocked) return unavailable('The paid OpenAI monthly budget is used up.');
    const result = await runAttempt({
      provider: 'openai', model: explicitModel, prompt, maxTokens, label, timeoutMs,
      feature, allowLongOutput, tools, dispatchTool, maxRounds, toolResultCap,
      cacheKey, tailReminder, onUsage, images, effort,
    });
    if (result?.text) {
      recordSideCall();
      if (onToken) onToken(result.text);
      return { ...result, provider: 'openai', model: explicitModel };
    }
    return unavailable(result?.message || 'The selected OpenAI model did not answer.');
  }
  // Vision requests are deliberately one-shot. generateText() already owns the
  // image-capable-lane rule and sends data URLs in the provider's multimodal
  // shape; the paid streaming branch below is text-only. Keeping the fork here
  // means Room and side-talk images work on the same free Gemini path as the
  // board's visual reading, without teaching every text streamer about images.
  if (images && images.length) {
    const r = await generateText({
      prompt, feature, maxTokens, label, model: explicitModel,
      provider: explicitProvider, account: explicitAccount, timeoutMs,
      allowLongOutput, tools, dispatchTool, maxRounds, toolResultCap,
      cacheKey, tailReminder, onStatus, onUsage, images, requireVision, strictModel, effort,
    });
    if (r?.text && onToken) onToken(r.text);
    return r;
  }
  const { defaults } = loadAiSettings();
  const featureDefaults = defaults[feature] || {};
  // Same override rule as generateText: a caller-named provider (the Room's
  // manual model picker) wins over the feature's configured default.
  const hasExplicitProvider = !!(explicitProvider && isKnownProvider(explicitProvider));
  const providerId = hasExplicitProvider ? explicitProvider : (featureDefaults.provider || 'claude-side');
  const model = hasExplicitProvider
    ? (explicitModel || null)
    : ((explicitModel && explicitModelUsableBy(providerId, explicitModel)) ? explicitModel : (featureDefaults.model || null));

  const realTurns = turns?.length && TURN_PROVIDERS.has(providerId) ? turns : null;

  // Not pointed at a metered lane → ordinary generateText, no notice needed:
  // nothing was promised and nothing was downgraded.
  if (!isMeteredProvider(providerId) && !presetMessages && !realTurns) {
    const r = await generateText({ prompt, feature, maxTokens, label, model: hasExplicitProvider ? model : explicitModel, provider: hasExplicitProvider ? providerId : null, account: explicitAccount, timeoutMs, allowLongOutput, tools, dispatchTool, maxRounds, toolResultCap, tailReminder, onStatus, claudeLastResort, helperWaitMs, strictModel, effort });
    if (r?.text && onToken) onToken(r.text);
    return r;
  }

  // From here on the feature IS configured to spend money, so any deviation is
  // something Antoine needs told.
  const fallback = async (notice) => {
    // A pick that must not change lanes did not change lanes, so the notice must not
    // say it did.
    if (strictModel) return { error: 'selected_model_unavailable', message: String(notice).replace(/,? (?:— )?so this (?:answer )?came from (?:a|the) free (?:model|lane) instead$/, '') };
    console.warn(`[${label}] paid lane unavailable — ${notice}`);
    if (onStatus) { try { onStatus('The paid lane is unavailable — answering on the free lane…'); } catch {} }
    const r = await generateText({ prompt, feature: null, maxTokens, label, model: null, timeoutMs, allowLongOutput, tools, dispatchTool, maxRounds, toolResultCap, tailReminder, onStatus, claudeLastResort, helperWaitMs, effort });
    if (r?.text && onToken) onToken(r.text);
    return r?.text ? { ...r, notice } : { error: r?.error || 'generation_failed', message: r?.message, notice };
  };

  const metered = isMeteredProvider(providerId);
  const why = metered ? paidLaneBlockReason(providerId) : null;
  const laneName = providerId === 'openrouter' ? 'uncensored (OpenRouter)' : 'OpenAI';
  if (metered && why) return fallback(`the paid ${laneName} lane is switched off (${why}), so this answer came from the free lane instead`);

  // The monthly ceiling. Synchronous on purpose — a conversation turn must not
  // wait on a network call to OpenAI's cost API before it can start, and
  // capStateSync() is never lower than what we already know locally.
  const cap = metered ? capStateSync() : { blocked: false };
  if (cap.blocked) {
    // A cap under a cent still has to print as a real number — "$0.00 budget is
    // used up" reads as a bug rather than a ceiling.
    const money = (n) => (n > 0 && n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
    return fallback(`the ${money(cap.capUsd)} monthly paid-lane budget is used up (${money(cap.spentUsd)} spent), so this answer came from the free lane instead`);
  }

  const mod = getProviderModule(providerId);
  if (!mod?.postChatCompletionsStream) return fallback(`${providerId} cannot stream`);

  const useTools = !!(tools?.length && dispatchTool && mod.anthropicToolsToOpenAI);
  const oaTools = useTools ? mod.anthropicToolsToOpenAI(tools) : null;

  // OpenAI-shaped messages, because this lane talks to the endpoint directly —
  // no Anthropic round trip to translate. The array GROWS across tool rounds:
  // assistant(tool_calls) then one role:'tool' message per call, which is what
  // lets round N+1 see what round N looked up.
  const messages = (presetMessages || realTurns) ? (presetMessages || realTurns).map((m) => ({ ...m })) : [{ role: 'user', content: prompt }];

  let text = '';
  let toolCallsMade = 0;
  let continuations = 0;
  let resumes = 0;
  const rounds = (useTools ? Math.max(1, maxRounds) : 1) + MAX_CONTINUATIONS + MAX_RESUMES;

  for (let round = 0; round < rounds; round++) {
    const stream = await mod.postChatCompletionsStream({
      providerId, model, maxTokens, timeoutMs, messages,
      ...(oaTools ? { tools: oaTools } : {}),
      cacheKey,
    });
    if (stream?.error) {
      if (detectQuotaLimit(providerId, stream.message || '')) {
        router.recordExhaustion({ providerId, model, detectedBy: 'text-stream', errText: stream.message || '' });
      }
      // A failure mid-loop has already streamed real words to the reader. Starting
      // the whole answer again on the free lane would repeat them. Ask the same
      // model again after a pause (it is usually a passing 503 or the minute's
      // quota); only after that keep what arrived and stop.
      if (text.trim() && resumes < MAX_RESUMES) {
        resumes += 1;
        console.warn(`[${label}] ${providerId}/${model} refused the carry-on (${resumes}/${MAX_RESUMES}) — ${String(stream.message || stream.error).slice(0, 200)}`);
        if (onStatus) { try { onStatus('The model is busy — waiting to finish the answer…'); } catch {} }
        await new Promise((r) => setTimeout(r, resumePauseMs(stream.message, resumes)));
        continue;
      }
      if (text.trim()) {
        console.warn(`[${label}] tool round ${round} failed after ${text.length} chars — ${stream.message || stream.error}`);
        break;
      }
      // Said in words, never as the provider's raw JSON (2026-09-26).
      const raw = String(stream.message || stream.error || '');
      const why = /high demand|UNAVAILABLE|overloaded|\b503\b/i.test(raw) ? 'its servers are overloaded right now'
        : /too large|tokens per min|TPM/i.test(raw) ? 'this turn was more text than it takes in a minute'
        : /rate.?limit|429/i.test(raw) ? 'it was asked too often in the last minute'
        : /quota|billing|insufficient/i.test(raw) ? 'its account is out of credit'
        : 'it did not answer';
      return fallback(`${model} could not answer — ${why} — so this came from a free model instead`);
    }

    let roundText = '';
    let usage = null;
    let cutOff = false;
    let interrupted = null;
    const calls = [];
    // After a cut on a clean sentence end, this round's words are held back until
    // they prove to be a real next sentence (see CONTINUE_AFTER_SENTENCE).
    const holding = (continuations + resumes) > 0 && endsSentence(text);
    try {
      for await (const ev of stream) {
        if (ev.type === 'content' && ev.text) {
          roundText += ev.text;
          if (onToken && !holding) onToken(ev.text);
        } else if (ev.type === 'truncated') {
          cutOff = true;
        } else if (ev.type === 'interrupted') {
          interrupted = ev.message || 'the stream closed before the answer finished';
        } else if (ev.type === 'usage') {
          usage = ev.usage;
        } else if (ev.type === 'tool_use' && ev.tool?.name) {
          calls.push(ev.tool);
        }
      }
    } catch (e) {
      // Tokens already delivered are real; only give up entirely if nothing came.
      if (!text && !roundText) return fallback(`the paid model's answer was cut off (${e.message}), so this answer came from the free lane instead`);
      interrupted = e.message || 'the stream failed';
    }

    // Bill EVERY round. Each one is its own API call with its own usage block, so
    // pricing only the last would bill a six-round answer as one — the monthly cap
    // would then be counting a fraction of what was actually spent.
    if (usage) {
      if (isMeteredProvider(providerId)) recordSpend({ model, usage, providerId });
      if (onUsage) onUsage(usage, { providerId, model });
    } else {
      console.warn(`[${label}] ${providerId}/${model} round ${round} returned no usage block — this call is NOT counted against the monthly cap`);
    }

    if (holding) {
      if (isFakeResume(roundText)) {
        console.warn(`[${label}] ${providerId}/${model} had already finished — dropped a ${roundText.length}-char invented tail`);
        break;
      }
      if (!/^\s/.test(roundText)) roundText = '\n\n' + roundText;
      if (onToken) onToken(roundText);
    }

    text += roundText;

    // Dropped by the provider, not finished: pause, then ask it to carry on from
    // the exact word it stopped at. A round that brought no words simply resends
    // the same request.
    if (interrupted && !calls.length && text.trim()) {
      if (resumes >= MAX_RESUMES) {
        console.warn(`[${label}] ${providerId}/${model} kept dropping the stream — keeping ${text.length} chars — ${interrupted.slice(0, 200)}`);
        break;
      }
      resumes += 1;
      console.warn(`[${label}] ${providerId}/${model} dropped the stream at ${text.length} chars (${resumes}/${MAX_RESUMES}) — ${interrupted.slice(0, 200)}`);
      if (onStatus) { try { onStatus('The model stopped half-way — picking the answer back up…'); } catch {} }
      await new Promise((r) => setTimeout(r, resumePauseMs(interrupted, resumes)));
      if (roundText) {
        messages.push({ role: 'assistant', content: roundText });
        messages.push({ role: 'user', content: endsSentence(text) ? CONTINUE_AFTER_SENTENCE : CONTINUE_INSTRUCTION });
      }
      continue;
    }

    // Stopped by the ceiling, not by having finished. Ask it to carry straight
    // on — the words already streamed to the reader stay on the page, and the
    // continuation simply keeps arriving after them.
    if (cutOff && !calls.length && roundText && continuations < MAX_CONTINUATIONS) {
      continuations += 1;
      console.warn(`[${label}] ${providerId}/${model} hit the ${maxTokens}-token ceiling at ${text.length} chars — asking it to carry on (${continuations}/${MAX_CONTINUATIONS})`);
      if (onStatus) { try { onStatus('That ran to the length limit — asking it to carry on…'); } catch {} }
      messages.push({ role: 'assistant', content: roundText });
      messages.push({ role: 'user', content: endsSentence(text) ? CONTINUE_AFTER_SENTENCE : CONTINUE_INSTRUCTION });
      continue;
    }

    if (!calls.length) break;

    if (round === rounds - 1) {
      console.warn(`[${label}] hit the ${rounds}-round tool ceiling with ${calls.length} call(s) still pending`);
      break;
    }

    messages.push({
      role: 'assistant',
      content: roundText || null,
      tool_calls: calls.map((c, i) => ({
        id: c.id || `call_${round}_${i}`,
        type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.input || {}) },
        ...(c.extra_content ? { extra_content: c.extra_content } : {}),
      })),
    });
    for (const [i, c] of calls.entries()) {
      let result;
      if (onStatus) { try { onStatus(describeToolCall(c.name, c.input)); } catch {} }
      try { result = await dispatchTool(c.name, c.input); } catch (e) { result = { error: e.message }; }
      toolCallsMade += 1;
      messages.push({
        role: 'tool',
        tool_call_id: c.id || `call_${round}_${i}`,
        content: JSON.stringify(result ?? null).slice(0, toolResultCap),
      });
    }
  }

  if (!text.trim()) return fallback('the paid model returned an empty answer, so this answer came from the free lane instead');

  if (metered) recordSideCall();
  else recordLaneCall(providerId, model, true, label);
  return { text: text.trim(), via: providerId, provider: providerId, model, toolCalls: toolCallsMade };
}

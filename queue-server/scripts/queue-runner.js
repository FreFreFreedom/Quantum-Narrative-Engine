#!/usr/bin/env node
// The local task runner. Start it on the Mac; it works the Dispatch Queue.
//
//   cd queue-server && npm run runner
//
// Why this exists. Tasks used to run inside the Railway container, and that
// arrangement could not be made fast or thrifty:
//   • nothing checked a model actually worked before handing it a 35-minute
//     task, so a dead model cost 20-35 minutes before anyone noticed;
//   • the "is it still alive?" clock counted ANY byte on the log — including
//     the CLI's own retry chatter — so a model stuck retrying never tripped it;
//   • when it finally gave up it marked the task blocked instead of switching
//     models, because the switch only fired on recognisable quota WORDING;
//   • a model marked exhausted was un-marked 60 seconds later, so a model out
//     of quota for the day got retried every minute, forever.
//
// Holding the subprocess directly fixes the root of all four: this runner sees
// real parsed model output (not stderr noise), so it can give a model 90
// seconds to prove itself and move on instantly if it doesn't.
//
// Model order is Antoine's: OpenCode Go first — cheapest-strong first,
// escalating — then the free models. Never Claude. Both lists are imported from
// the app (services/providers/index.js) so there is exactly one place to
// reorder them.

import { loadEnvFile } from '../server/src/lib/loadEnvFile.js';
loadEnvFile(new URL('../.env', import.meta.url));

import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, unlinkSync, copyFileSync, statSync } from 'node:fs';
import { tmpdir, homedir, hostname } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  CURATED_GO_CHAIN, CURATED_FREE_CHAIN, curatedMatch, listOpenCodeModels, isSpendFree,
} from '../server/src/services/providers/index.js';
import { streamEventToChunks, eventActivity, detectLimit, resolveBin, spawnEnv as opencodeEnv } from '../server/src/services/providers/opencode.js';
import * as codexCli from '../server/src/services/providers/codex.js';
import * as claudeCli from '../server/src/services/providers/claudeCode.js';
import { getClaudeUsage, getSideClaudeUsage, getClaudeProfileUsage } from '../server/src/services/claudeUsage.js';
import { gitPathFacts, gitGrepHits, gitRecentTouching, gitHeadSha } from '../server/src/services/gitOps.js';
import { runShipChecks, shipCheckMessage } from '../server/src/services/shipChecks.js';
import { runReviewPass as reviewPass } from '../server/src/services/codeReviewPass.js';
import { runIdeaLanding as ideaLandingPass, buildDiff as buildIdeaDiff } from '../server/src/services/ideaLanded.js';
import { answerRepoWitnesses } from '../server/src/services/witnessCheck.js';
import { fetchAmazonStars } from '../server/src/services/amazonStars.js';
import { shipJob, undoJob, shipTree, fetchTrunk, alreadyOnTrunk, commitFilesToTrunk } from './git-ship.js';
import { noteFiles, NOTES_REPO_PATH } from '../server/src/services/noteMirror.js';
import { mindFiles, renderVisionFrom, MEMORY_REPO_PATH } from '../server/src/services/mindMirror.js';
import { convoFiles, CONVOS_REPO_PATH } from '../server/src/services/convoMirror.js';

// ─── Config ───────────────────────────────────────────────────────────────────
const QUEUE_URL = (process.env.QUEUE_URL || 'https://quantum-narrative-engine-production.up.railway.app').replace(/\/$/, '');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const RUNNER_REPO = resolve(process.env.RUNNER_REPO || resolve(process.cwd(), '..'));
const RUNNER_ID = process.env.RUNNER_ID || `mac-${process.pid}`;
// The one branch this project has: it holds the work AND it is what Railway deploys
// from, so pushing it is the deploy. (There used to be a second branch, `main`, that
// Railway watched; the two never diverged, so it was purely an extra push to forget.
// Retired 2026-08-19.) Anything that bases a branch or lands a merge must use this,
// never a hardcoded name and never HEAD.
const TRUNK = process.env.RUNNER_TRUNK || 'develop';
// How long a finished task's branch is kept after its work reaches the trunk, before
// tidyWorktrees() deletes the name. Antoine chose 2 days: enough to look back at how a
// task did something, short enough that branches stop accumulating.
const BRANCH_KEEP_DAYS = Number(process.env.RUNNER_BRANCH_KEEP_DAYS || 2);

// How long a model gets to produce its FIRST real output before we give up on
// it. This is the number that replaces the old 20-35 minute wait: a model that
// is dead, rate-limited into a silent queue, or wedged shows nothing here, and
// we move to the next model in the chain immediately.
const FIRST_OUTPUT_MS = Number(process.env.FIRST_OUTPUT_MS || 90_000);
// Silence allowed AFTER the model has proven itself. Generous, because a real
// tool call (a build, a big grep) legitimately goes quiet for a while.
const SILENCE_MS = Number(process.env.SILENCE_MS || 5 * 60_000);
// Silence allowed while a TOOL CALL is in flight. A build, a full test run or a
// big grep prints nothing at all until it returns, so a quiet stretch there is
// the model working, not the model hanging — the old flat 5 minutes killed those
// runs AND quarantined a perfectly good model for the tasks after them. Silence
// while the model should be writing text still uses SILENCE_MS above.
// Keep taskRunner.js's CLAIM_STALE_MS above this (see the invariant there).
const TOOL_SILENCE_MS = Number(process.env.TOOL_SILENCE_MS || 20 * 60_000);
// Absolute ceiling for one attempt on one model. The real value is per task —
// the server sends it in the claim payload from the task's size tier (see
// attemptCapMsFor in services/taskRunner.js), so a deep task gets hours and a
// mini one gets 20 minutes. This is only the floor for a task claimed before
// that field existed; ATTEMPT_CAP_MS stays a manual override for debugging.
const ATTEMPT_CAP_FALLBACK_MS = 30 * 60_000;
function attemptCapFor(task) {
  return Number(process.env.ATTEMPT_CAP_MS) || Number(task?.attempt_cap_ms) || ATTEMPT_CAP_FALLBACK_MS;
}

// How long a task may run without writing a single file before the runner says so.
// This is NOT a kill. A plan that says "read knowledgeDocs.js's header first" spends
// a long time reading before it writes a line, and killing on that would invent a new
// way to strand good work — the exact failure shipStateForBlocked exists to avoid.
// It is the missing SENTENCE.
//
// The three limits below all measure whether the model is TALKING. None of them asks
// whether it has BUILT anything, and files are counted exactly once, in commitWork, at
// the very end. So a model that emits something every couple of minutes reads as
// perfectly healthy for the whole attempt cap while producing nothing at all. On
// 2026-08-23 a task did that for 47 minutes and the only way to find out was to open
// its worktree by hand.
const NOTHING_WRITTEN_MS = Number(process.env.NOTHING_WRITTEN_MS || 20 * 60_000);

// Asks "has it built anything yet?" — once a minute at most, and only until it has an
// answer. `probe` is a parameter purely so the self-test can drive this without a model:
// it returns git's porcelain output as a STRING, where '' means clean and null means the
// git command itself failed. Those two must never be conflated — a failed probe is not
// evidence of anything, the same rule shipStateForBlocked follows. (gitIn's { lines }
// form collapses both to [], which is why this one does not use it.)
function makeIdleWriteWatch({ branch, cwd, startedAt, probe }) {
  // No branch means either question mode — where cwd is the MAIN checkout, which is
  // nearly always dirty, so its files are not this task's output — or the temp-dir
  // fallback, which is not a git repo at all. commitWork guards the same way.
  const ask = probe || (() => gitIn(cwd, ['status', '--porcelain']));
  let lastCheck = 0, done = !branch;
  return function check(now) {
    if (done) return null;
    if (now - startedAt < NOTHING_WRITTEN_MS) return null;
    if (lastCheck && now - lastCheck < 60_000) return null;
    lastCheck = now;
    const dirt = ask();
    if (dirt === null) return null;          // git failed: no conclusion, ask again later
    if (dirt !== '') { done = true; return null; }   // it has written something — stop asking
    done = true;                             // say it once, then leave the run alone
    return `has written no files in ${Math.round((now - startedAt) / 60_000)} min — it may still be reading, or it may be going nowhere`;
  };
}

// The three time limits, in one place, so the two lanes below cannot drift apart.
// Returns null while the attempt is healthy, or the outcome that ends it.
//   'model-bad' → this model looks broken: quarantine it and rotate to the next.
//   'gave-up'   → it ran fine but ran out of time: save the work, report blocked.
function watchdogVerdict({ now, startedAt, sawRealOutput, lastRealOutputAt, toolInFlight, capMs }) {
  if (!sawRealOutput && now - startedAt > FIRST_OUTPUT_MS) {
    return { outcome: 'model-bad', why: `no output in ${Math.round(FIRST_OUTPUT_MS / 1000)}s` };
  }
  const quietAllowed = toolInFlight ? TOOL_SILENCE_MS : SILENCE_MS;
  if (sawRealOutput && now - lastRealOutputAt > quietAllowed) {
    return { outcome: 'model-bad', why: `went silent for ${Math.round(quietAllowed / 60_000)} min${toolInFlight ? ' mid-tool-call' : ''}` };
  }
  if (now - startedAt > capMs) {
    return { outcome: 'gave-up', why: `hit the ${Math.round(capMs / 60_000)} min limit` };
  }
  return null;
}

// The periodic "still alive" line. Names the real limit so a long run reads as
// healthy in the terminal instead of looking like a hang.
function progressLine({ now, startedAt, sawRealOutput, lastRealOutputAt, capMs }) {
  const mins = Math.round((now - startedAt) / 60_000);
  if (!sawRealOutput) {
    return `  … ${Math.round((now - startedAt) / 1000)}s elapsed, no output yet (giving it up to ${Math.round(FIRST_OUTPUT_MS / 1000)}s)`;
  }
  const quiet = Math.round((now - lastRealOutputAt) / 1000);
  const quietTxt = quiet >= 120 ? `${Math.round(quiet / 60)} min` : `${quiet}s`;
  return `  … quiet for ${quietTxt} (running ${mins} min of ${Math.round(capMs / 60_000)})`;
}
const POLL_IDLE_MS = 5_000;

// ─── Claude lane: credit discipline ───────────────────────────────────────────
// The Claude Code subscription is the queue's PRIORITY engine (Antoine, 2026-08-18),
// and the whole point of putting it first is that it must not be wasted. Four rules,
// all enforced here because this runner is the only place a Claude run can start:
//
//   1. Tier gate — 'mini' work never reaches Claude at all (the app already queues
//      those on the free lane; this is the belt-and-braces check).
//   2. Window gate — before starting, read the account's real 5h and weekly
//      utilisation (services/claudeUsage.js, the same numbers the app's usage bar
//      shows). Past the reserve thresholds the task drops to the free lane instead
//      of eating the last of a window that other work will need.
//   3. One shot — Claude gets exactly ONE attempt per task. All Claude models share
//      one quota bank, so retrying a second Claude model after a failure spends more
//      quota to be told the same thing. Failure means "next lane", not "next Claude".
//   4. No dollar cap — subscription runs are already paid for, so their notional
//      cost is NOT streamed against the per-task cost cap (that cap exists to protect
//      metered spend, and a $0.10 cap would kill every real Claude task in a minute).
//      They are bounded by time (the per-task attempt cap) and by the window gate instead.
//
// Reserve levels: stop starting new Claude runs once the 5h window is this full, or
// the week is. Tunable by env for a crunch week.
const CLAUDE_SESSION_RESERVE_PCT = Number(process.env.CLAUDE_SESSION_RESERVE_PCT || 85);
const CLAUDE_WEEK_RESERVE_PCT = Number(process.env.CLAUDE_WEEK_RESERVE_PCT || 90);
// Deep (opus) work is the expensive kind — hold it to a stricter weekly reserve so a
// single big task can't be what finally exhausts the week.
const CLAUDE_DEEP_WEEK_RESERVE_PCT = Number(process.env.CLAUDE_DEEP_WEEK_RESERVE_PCT || 70);
// The SECOND account (work_prompts.account='side') gets its own, deliberately higher
// reserves: it has no other job — no terminal sessions, no model judge — so it is meant
// to be spent close to the bottom before anything hands back. Its quota is also a
// different bank entirely, which is the whole reason these are separate numbers.
const CLAUDE_SIDE_RESERVE_PCT = Number(process.env.CLAUDE_SIDE_RESERVE_PCT || 93);
const CLAUDE_SIDE_WEEK_RESERVE_PCT = Number(process.env.CLAUDE_SIDE_WEEK_RESERVE_PCT || 97);
// Set CLAUDE_QUEUE=0 to switch the priority lane off entirely (everything free).
const CLAUDE_LANE_ENABLED = process.env.CLAUDE_QUEUE !== '0';

// ─── Slack ping when a task finishes ──────────────────────────────────────────
// Sent from HERE, not from the server, for one reason: this is where tasks actually
// run and finish now, so the message is sent by the process that knows the outcome
// first-hand and needs no extra variable on Railway. Set SLACK_WEBHOOK_URL in
// queue-server/.env (the webhook posts into Antoine's DM). Never blocks the queue:
// a failed post is logged and the runner moves on.
const SLACK_WEBHOOK_URL = process.env.SLACK_WEBHOOK_URL || '';

// What the Room has learned, sent to a Google Doc his Gemini skill "antoine-qne" reads
// (his ask, 2026-12-26). The Doc lives in his own Google account and is rewritten by a
// small Apps Script ("QNE to Gemini") that takes the text with a secret key. Only sent
// when the text changed, so the 5-minute mirror tick costs nothing most of the time.
const GEMINI_DOC_URL = process.env.GEMINI_DOC_URL || '';
const GEMINI_DOC_KEY = process.env.GEMINI_DOC_KEY || '';
let geminiDocSent = '';
async function pushGeminiDoc(facts) {
  if (!GEMINI_DOC_URL || !GEMINI_DOC_KEY) return;
  const body = renderVisionFrom(facts).split('\n');
  const start = body.findIndex((l) => l.startsWith('## '));
  const text = ['# What the Room has learned with Antoine', '',
    'Ideas about his paradigm, worked out in his conversations in the app. Rewritten automatically whenever the Room learns something new.', '',
    ...(start >= 0 ? body.slice(start) : body)].join('\n');
  if (text === geminiDocSent) return;
  const r = await fetch(GEMINI_DOC_URL, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ key: GEMINI_DOC_KEY, text }) });
  const j = await r.json().catch(() => ({}));
  if (j.ok) { geminiDocSent = text; console.log(dim('  gemini: the Room\'s ideas sent to the Google Doc')); }
}
const APP_URL = (process.env.APP_URL || 'https://quantum-narrative-engine-production.up.railway.app').replace(/\/$/, '');

async function slackNotify(text) {
  if (!SLACK_WEBHOOK_URL) return;
  try {
    const r = await fetch(SLACK_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!r.ok) console.log(dim(`  (Slack ping not sent — HTTP ${r.status})`));
  } catch (e) { console.log(dim(`  (Slack ping not sent — ${e.message})`)); }
}

// ─── The desktop banner ───────────────────────────────────────────────────────
// The channel Antoine actually asked for (2026-08-23), after a task blocked on
// spent quota and nothing told him. Slack already worked and is kept, but the
// banner is what reaches him with no tab open and no webhook configured.
//
// osascript ships with macOS, so this adds no dependency. Guarded on darwin so
// the runner stays runnable elsewhere, and fire-and-forget with the same
// discipline as slackNotify: a failed banner is a logged line, never something
// that can hold up the queue.
function desktopNotify({ head, body }) {
  if (process.platform !== 'darwin') return;
  // Single quotes are the delimiter in the AppleScript literal below, so they are
  // the one character that must not pass through raw. Backslashes go first or they
  // would escape the escapes.
  const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').slice(0, 220);
  const script = `display notification "${esc(body)}" with title "QNE" subtitle "${esc(head)}"`;
  try {
    const p = spawn('osascript', ['-e', script], { stdio: 'ignore', detached: false });
    p.on('error', (e) => console.log(dim(`  (desktop banner not shown — ${e.message})`)));
  } catch (e) { console.log(dim(`  (desktop banner not shown — ${e.message})`)); }
}

// One text, both channels. Every ending goes through here, so there is a single
// place that decides what an ending is called — and no path that can end a task
// without saying so.
async function notifyEnding(parts) {
  const { head, body } = endingParts(parts);
  await slackNotify(endingLine(parts));
  desktopNotify({ head, body });
}

// ─── New-task + possible-duplicate watch (no LLM, no cost) ────────────────────
// Desktop banner only — Antoine never wants Slack for these, standing rule.
async function notifyNewTask(task) {
  const title = task.title || `(untitled ${task.id.slice(0, 8)})`;
  desktopNotify({ head: 'New task queued', body: title });
}

async function notifyPossibleDuplicate(task, other) {
  const title = task.title || `(untitled ${task.id.slice(0, 8)})`;
  const otherTitle = other.title || `(untitled ${other.id.slice(0, 8)})`;
  const body = `"${title}" looks like it may duplicate "${otherTitle}" (${other.status})`;
  desktopNotify({ head: 'Possible duplicate task', body });
}

// Cheap text heuristic, no model call — normalized-title containment, or
// shared-distinctive-word overlap above a threshold.
const DUPLICATE_STOPWORDS = new Set(['the', 'a', 'an', 'and', 'or', 'to', 'of', 'for', 'in', 'on', 'with',
  'is', 'it', 'this', 'that', 'be', 'are', 'at', 'as', 'from', 'by']);
function normalizedTitle(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}
function distinctiveWords(s) {
  return normalizedTitle(s).split(' ').filter((w) => w.length > 2 && !DUPLICATE_STOPWORDS.has(w));
}
function looksLikeDuplicateTitle(a, b) {
  const na = normalizedTitle(a), nb = normalizedTitle(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length > 8 && nb.length > 8 && (na.includes(nb) || nb.includes(na))) return true;
  const wa = new Set(distinctiveWords(a));
  const wb = new Set(distinctiveWords(b));
  if (!wa.size || !wb.size) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / Math.min(wa.size, wb.size) >= 0.6;
}

// Ids ever seen, across the runner's whole lifetime — resets on restart, which
// is fine, a restart is a natural reset point (see plan). Notified-sets are
// separate from seenTaskIds so a task can be "seen" without yet being flagged,
// mirroring makeIdleWriteWatch's once-only-per-condition pattern above.
const seenTaskIds = new Set();
const notifiedNewTask = new Set();
const notifiedDuplicate = new Set();
let sawFirstSnapshot = false;

// Plain words for what happened, split into the two lines a banner shows.
//
// WHY THE CAUSE MATTERS MORE THAN THE STATUS. "Blocked" covers two situations that
// deserve opposite reactions: the task never ran (quota spent, no engine free) and
// will retry by itself, or it ran and genuinely failed. Reporting both as "blocked"
// is what made the 2026-08-23 failure unreadable at a glance. `reason` is the code
// from taskRunner/promptQueue; the words here are what Antoine reads.
const NEVER_RAN = new Set(['no_engine', 'quota']);
function endingParts({ task, status, engine, startedAt, cost, why, reason, ship }) {
  const mins = Math.max(1, Math.round((Date.now() - startedAt) / 60_000));
  const title = task.title || task.id;
  const neverRan = NEVER_RAN.has(reason);
  const icon = status === 'done' ? '✅' : neverRan ? '⏳' : '⚠️';
  const head = status === 'done' ? 'Task done'
    : neverRan ? 'Task did not run — it will retry'
    : 'Task blocked';
  // Whether the work is actually in the app is a separate fact from whether the
  // agent finished, and conflating them is how "Task done" came to be sent before
  // publishing had even been attempted.
  const shipWord = status !== 'done' ? ''
    : ship?.committed === false && ship?.reason === 'nothing_changed' ? ' · nothing was changed'
    : ship?.published === true ? ' · live in the app'
    : ship?.published === false ? ' · NOT published yet'
    : '';
  const spend = cost ? (String(engine).startsWith('Claude') ? ` · ~$${cost.toFixed(2)} of subscription quota` : ` · $${cost.toFixed(4)}`) : '';
  const tail = `${engine} · ${mins} min${spend}${shipWord}`;
  const reasonText = status === 'done' ? '' : (why || 'see the task for details');
  return { icon, head, title, tail, reasonText,
    body: `${title}${reasonText ? ` — ${reasonText}` : ''}\n${tail}` };
}

function endingLine(parts) {
  const { icon, head, title, tail, reasonText } = endingParts(parts);
  return `${icon} *${head}* — ${title}${reasonText ? ` — ${reasonText}` : ''}\n_${tail}_ · <${APP_URL}|open the queue>`;
}
const STREAM_FLUSH_MS = 2_000;
// How often to print what this runner currently sees in the queue — a quick
// "is it actually looking at the same app I am" check, without spamming a line
// on every 5s idle poll.
const SNAPSHOT_MS = Number(process.env.SNAPSHOT_MS || 30_000);
// How often to print a progress line while a model is actively working — the
// direct answer to "is it doing nothing right now."
const PROGRESS_MS = Number(process.env.PROGRESS_MS || 15_000);

if (!ADMIN_PASSWORD) {
  console.error('ADMIN_PASSWORD is not set — the runner cannot log in to the queue.');
  process.exit(1);
}

// ─── Terminal styling ─────────────────────────────────────────────────────────
// Plain ANSI codes, no dependency — and only used when stdout is a real
// terminal, so piping/logging to a file stays clean text.
const TTY = !!process.stdout.isTTY;
const paint = (code, s) => (TTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = (s) => paint('2', s);
const bold = (s) => paint('1', s);
const cyan = (s) => paint('36', s);
const green = (s) => paint('32', s);
const yellow = (s) => paint('33', s);
const red = (s) => paint('31', s);
const magenta = (s) => paint('35', s);
const rule = () => console.log(dim('─'.repeat(TTY ? Math.min(process.stdout.columns || 60, 78) : 60)));
const truncate = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

// ─── Model quarantine ─────────────────────────────────────────────────────────
// A model that just failed should not be retried a minute later. Escalating
// backoff, held in memory for this runner's lifetime: the second failure of the
// same model is much more likely to be "out of quota for today" than a blip.
const QUARANTINE_STEPS_MS = [10 * 60_000, 60 * 60_000];
const quarantine = new Map(); // modelId -> { until, strikes }

function nextUtcMidnight() {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}
function quarantineModel(modelId, why) {
  const prev = quarantine.get(modelId);
  const strikes = (prev?.strikes || 0) + 1;
  const step = QUARANTINE_STEPS_MS[strikes - 1];
  const until = step ? Date.now() + step : nextUtcMidnight();
  quarantine.set(modelId, { until, strikes });
  const mins = Math.round((until - Date.now()) / 60_000);
  console.log(`  ${red('✗')} ${modelId} — ${why}. ${dim(`Benched for ${mins} min (strike ${strikes}).`)}`);
}
function isQuarantined(modelId) {
  const q = quarantine.get(modelId);
  if (!q) return false;
  if (Date.now() >= q.until) { quarantine.delete(modelId); return false; }
  return true;
}

// The order to try models in: Go chain first (cheapest-strong, escalating),
// then the free chain. Only ids opencode actually reports as live are kept, so
// a renamed or withdrawn model is skipped rather than wasting an attempt.
// The OpenCode Go lane is a paid plan. It sits between Claude and the free models,
// and it is the only remaining lane whose usage could conceivably cost something
// beyond a flat subscription — so it gets its own off switch. OPENCODE_GO=0 skips
// every opencode-go/* model and runs Claude → free only.
const GO_LANE_ENABLED = process.env.OPENCODE_GO !== '0';

async function modelChain() {
  let live = [];
  try {
    const out = await listOpenCodeModels();
    live = out.models || [];
  } catch (e) {
    console.error('Could not list opencode models —', e.message);
  }
  const liveIds = new Set(live.map((m) => m.id));
  const pick = (entries) => entries
    .map((entry) => [...liveIds].find((id) => curatedMatch(entry, id) || id === entry))
    .filter(Boolean);
  const chain = [...(GO_LANE_ENABLED ? pick(CURATED_GO_CHAIN) : []), ...pick(CURATED_FREE_CHAIN)];
  // Never let an empty/none-matched chain stall the queue: fall back to whatever
  // free models opencode reports.
  if (!chain.length) return live.filter((m) => m.free).map((m) => m.id);
  return [...new Set(chain)];
}

// ─── Queue API ────────────────────────────────────────────────────────────────
let token = null;
async function login() {
  const r = await fetch(`${QUEUE_URL}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  if (!r.ok) throw new Error(`login failed (${r.status})`);
  token = (await r.json()).token;
}
async function api(path, body, { method = 'POST' } = {}) {
  if (!token) await login();
  const send = () => fetch(`${QUEUE_URL}/api/travaux${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let r = await send();
  if (r.status === 401) { await login(); r = await send(); }
  return r;
}
// The same login, for the routes that do not live under /api/travaux.
async function apiRoot(path, { method = 'GET', body } = {}) {
  if (!token) await login();
  const send = () => fetch(`${QUEUE_URL}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let r = await send();
  if (r.status === 401) { await login(); r = await send(); }
  return r;
}

// ─── Status snapshot ──────────────────────────────────────────────────────────
// Reads the same list the app's Queue tab shows (GET /api/travaux/prompts), so
// a printed line here can be checked directly against what's on screen in the
// app — proof the runner is seeing the real, current queue and not something
// stale or a different environment.
let lastSnapshotAt = 0;
async function printSnapshot({ force = false } = {}) {
  if (!force && Date.now() - lastSnapshotAt < SNAPSHOT_MS) return;
  lastSnapshotAt = Date.now();
  const stamp = new Date().toLocaleTimeString();
  let prompts;
  try {
    const r = await api('/prompts?space=fmcns', undefined, { method: 'GET' });
    if (!r.ok) throw new Error(`status ${r.status}`);
    prompts = (await r.json()).prompts || [];
  } catch (e) {
    console.log(dim(`[${stamp}] could not read the queue — ${e.message}`));
    return;
  }
  const running = prompts.filter((p) => p.status === 'running');
  const ready = prompts.filter((p) => p.status === 'queued');
  const label = (p) => p.title || `(untitled ${p.id.slice(0, 8)})`;

  // New-task + possible-duplicate watch. Skipped on the very first snapshot after
  // a (re)start so every already-queued task doesn't get flagged as "new".
  if (sawFirstSnapshot) {
    const active = prompts.filter((p) => p.status === 'queued' || p.status === 'running');
    for (const p of prompts) {
      if (seenTaskIds.has(p.id)) continue;
      if (!notifiedNewTask.has(p.id)) {
        notifiedNewTask.add(p.id);
        notifyNewTask(p).catch(() => {});
      }
      const dupe = active.find((other) => other.id !== p.id && looksLikeDuplicateTitle(p.title, other.title));
      if (dupe && !notifiedDuplicate.has(p.id)) {
        notifiedDuplicate.add(p.id);
        notifyPossibleDuplicate(p, dupe).catch(() => {});
      }
    }
  }
  sawFirstSnapshot = true;
  for (const p of prompts) seenTaskIds.add(p.id);
  const runningTxt = running.length
    ? `${green('●')} running: ${running.map(label).join(', ')}`
    : dim('○ idle — nothing running');
  const readyTxt = ready.length
    ? `${ready.length} ready to start: ${ready.slice(0, 5).map(label).join(', ')}${ready.length > 5 ? `, +${ready.length - 5} more` : ''}`
    : dim('0 ready to start');
  console.log(dim(`[${stamp}]`) + ` ${runningTxt}${dim(' — ')}${readyTxt}`);
}

// ─── Worktree ─────────────────────────────────────────────────────────────────
// Each task gets its own branch + worktree in the real repo on this Mac, so its
// work is isolated and reviewable afterwards. Falls back to a temp dir if the
// repo isn't usable, rather than refusing to run.
function makeWorktree(taskId, title) {
  const slug = String(title || 'task').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'task';
  const branch = `queue/${slug}-${taskId.slice(0, 8)}`;
  const path = join(RUNNER_REPO, '.claude', 'worktrees', `queue-${taskId.slice(0, 8)}`);
  try {
    if (existsSync(path)) return { path, branch };
    // Base every task on freshly-fetched origin/develop, NOT on HEAD.
    //
    // HEAD is whatever the working checkout happens to be sitting on, including
    // half-finished local commits. The ship step merges a task branch back into
    // develop, so a branch based on a dirty/ahead HEAD would carry unrelated
    // unpublished commits along with it and publish them unattended. develop is
    // this repo's real trunk (main is only the deploy pointer that develop gets
    // pushed onto), so origin/develop is the honest starting line. Fall back to
    // HEAD only if that ref genuinely isn't there.
    let base = 'HEAD';
    try {
      execFileSync('git', ['-C', RUNNER_REPO, 'fetch', 'origin', TRUNK, '--quiet'], { stdio: 'pipe' });
    } catch { /* offline — the local ref below may still be good enough */ }
    try {
      execFileSync('git', ['-C', RUNNER_REPO, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${TRUNK}`], { stdio: 'pipe' });
      base = `origin/${TRUNK}`;
    } catch { /* keep HEAD */ }
    execFileSync('git', ['-C', RUNNER_REPO, 'worktree', 'add', '-b', branch, path, base], { stdio: 'pipe' });
    console.log(dim(`  branch ${branch} from ${base}`));
    return { path, branch, base };
  } catch (e) {
    console.error(`  worktree setup failed (${String(e.message).split('\n')[0]}) — running in a temp dir instead.`);
    return { path: mkdtempSync(join(tmpdir(), 'fmcns-task-')), branch: null };
  }
}

// Why a provider refused, in words worth showing a human. opencode logs these
// and then hangs rather than exiting, so recognising them is the difference
// between "your OpenCode account is out of credit" and a mystery 90-second
// timeout repeated down the whole chain.
//   'billing'   — account-level, no model on that account will work
//   'ratelimit' — this model, for now
//   'auth'      — credentials
function classifyProviderError(text) {
  const s = String(text || '');
  if (!/level=ERROR|error\.error|APICallError/i.test(s)) return null;
  // Reset hint, when the provider gives one ("Resets in 26 days."). Worth
  // surfacing verbatim — it's the difference between "try later" and "this lane
  // is gone for the month".
  const resets = s.match(/resets? in ([^."\\]+)/i)?.[1]?.trim()
    || s.match(/resets? at ([^."\\]+)/i)?.[1]?.trim() || null;
  const suffix = resets ? ` (resets in ${resets})` : '';

  // Subscription/plan quota spent. Account-wide for that lane, not per-model —
  // every other model on the same subscription will say the same thing.
  if (/usage limit reached|monthly usage limit|weekly limit|quota exceeded|limit reached/i.test(s)) {
    return { kind: 'quota', why: `the plan's usage limit is reached${suffix}`, resets };
  }
  if (/insufficient balance|insufficient_quota|no payment method/i.test(s)) {
    return { kind: 'billing', why: 'the OpenCode account has no balance left' };
  }
  if (/rate limit|\b429\b|too many requests/i.test(s)) {
    return { kind: 'ratelimit', why: `rate limit exceeded${suffix}` };
  }
  if (/unauthor|forbidden|\b401\b|\b403\b|invalid api key|not authenticated/i.test(s)) {
    return { kind: 'auth', why: 'the provider rejected the credentials' };
  }
  return null;
}

// Which lane a model belongs to. A lane-wide failure (plan quota spent, no
// balance) kills every model in that lane at once, so there is no point paying
// a fresh attempt for each of them.
function laneOf(modelId) {
  // 'claude-main:' is the MAIN subscription used as the fallback for a task pinned
  // to the second one. Its own lane, because the two accounts are separate banks:
  // one being spent says nothing about the other, and a shared lane name would let
  // the side account's ceiling close the main one too.
  if (String(modelId).startsWith('claude-main:')) return 'claude-main';
  if (String(modelId).startsWith('claude:')) return 'claude';
  if (String(modelId).startsWith('codex:')) return 'codex';
  return String(modelId).startsWith('opencode-go/') ? 'go' : 'free';
}
const isClaudeLane = (id) => laneOf(id) === 'claude' || laneOf(id) === 'claude-main';
const isCodexLane = (id) => laneOf(id) === 'codex';
const claudeModelOf = (id) => String(id).slice(String(id).indexOf(':') + 1);

// Rule 2: is there enough room in the Claude windows to start this task? Returns
// null when the lane is clear, or a plain-English reason to skip it. Unknown usage
// (no local credentials, endpoint down) never blocks — the CLI's own limit message
// still rotates us off the lane, so a missing reading shouldn't stall the queue.
// `account` MUST be passed through from the task. It used to be missing, so a task
// pinned to the second subscription was still measured against the MAIN account's
// quota — and since the main account also pays for terminal sessions and the model
// judge, a busy week there diverted every side task to the free models. The second
// account could never be spent, which is the only reason it exists.
async function claudeGate({ tier, preset, account }) {
  if (!CLAUDE_LANE_ENABLED) return 'the Claude lane is switched off (CLAUDE_QUEUE=0)';
  if (tier === 'mini') return 'a mini task — free models handle it, no reason to spend subscription quota';

  const onSide = account === 'side';
  // Nothing to gate if the second account isn't configured here: runClaudeOnce()
  // refuses such a task outright rather than quietly spending the main account, so
  // say that plainly here instead of measuring the wrong bank.
  if (onSide && !SIDE_TOKEN) return 'this task asks for the second Claude account, which is not configured on this runner (CLAUDE_SIDE_OAUTH_TOKEN unset)';

  let usage = null;
  try { usage = onSide ? await getSideClaudeUsage() : await getClaudeUsage(); } catch { /* unknown — allow */ }
  if (!usage || !usage.subscriptionAvailable) return null;
  const sess = usage.session?.utilizationPct;
  const week = usage.week?.utilizationPct;
  const sessCap = onSide ? CLAUDE_SIDE_RESERVE_PCT : CLAUDE_SESSION_RESERVE_PCT;
  const weekCap = onSide
    ? CLAUDE_SIDE_WEEK_RESERVE_PCT
    : (preset === 'deep' ? CLAUDE_DEEP_WEEK_RESERVE_PCT : CLAUDE_WEEK_RESERVE_PCT);
  const which = onSide ? 'second-account ' : '';
  if (Number.isFinite(sess) && sess >= sessCap) {
    return `the 5h ${which}Claude window is ${Math.round(sess)}% used (reserve kicks in at ${sessCap}%)`;
  }
  if (Number.isFinite(week) && week >= weekCap) {
    return `the weekly ${which}Claude limit is ${Math.round(week)}% used (reserve for ${onSide ? 'this account' : preset === 'deep' ? 'deep' : 'normal'} work kicks in at ${weekCap}%)`;
  }
  return null;
}

// The app's usage bar is fed by whatever this runner last reported, and the only
// place that used to happen was the idle claim poll — so the bar went blank for
// the entire duration of every task, which is exactly when it matters. The
// stream flush carries it too now. getClaudeUsage() caches for 60s, so this is
// one real read per minute however often we flush.
// Both accounts are reported. The second one's reading used to be dropped here
// because nothing decided anything from it — now the rail draws it beside the
// first, so it is worth asking for again. Anthropic rate-limits that endpoint
// hard, and getSideClaudeUsage() already backs off on its own (ten minutes after
// a 429, three otherwise), so this costs at most one real read per few minutes
// however often the runner polls. An unreadable account simply reports nothing
// and the rail draws a dash — never a zero, which would read as "spent".
async function usageForReport() {
  let usage = null;
  try { usage = await getClaudeUsage(); } catch { /* unknown — nothing to report */ }
  let side = null;
  try {
    const s = await getSideClaudeUsage();
    if (s && s.subscriptionAvailable) side = { session: s.session, week: s.week, subscriptionAvailable: true };
  } catch { /* unknown — the rail shows a dash */ }
  let codex = null;
  let codexSecond = null;
  try { [codex,codexSecond]=await Promise.all([
    codexCli.readCurrentQuota(join(homedir(),'.codex')),
    codexCli.readCurrentQuota(join(homedir(),'.codex-second')),
  ]); } catch { /* quota must never break a heartbeat */ }
  const [claudeMax,claudePro]=await Promise.all(['max','pro'].map(p=>getClaudeProfileUsage(p).catch(()=>null)));
  return { ...usage, side, codex, codexSecond, claudeMax, claudePro };
}

// This Mac's OpenCode is logged into providers the container never can be
// (Google, Alibaba, …), so its model catalog is the real one — the container's
// own bare install silently hides every free model behind those logins. Riding
// this on the same poll as usage keeps the model picker honest without a
// separate schedule; listOpenCodeModels() already caches for 5 minutes, so this
// is a cheap in-memory read on every call but one.
async function opencodeModelsForReport() {
  try {
    const { models } = await listOpenCodeModels();
    return (models || []).map((m) => ({ id: m.id, name: m.name, free: m.free, contextWindow: m.contextWindow }));
  } catch { return null; }
}

// ─── Claude helper lane ───────────────────────────────────────────────────────
// The second subscription's token. Set in queue-server/.env on this Mac and
// nowhere else — never on Railway, never committed. Absent is a supported state:
// the job simply runs on the main account instead of failing.
const SIDE_TOKEN = process.env.CLAUDE_SIDE_OAUTH_TOKEN || '';

// An empty folder for text jobs, so the CLI finds no CLAUDE.md, AGENTS.md or
// project memory to read before it answers. Made once, outside every repo.
let cleanRoom = null;
function cleanRoomDir() {
  if (cleanRoom && existsSync(cleanRoom)) return cleanRoom;
  cleanRoom = join(tmpdir(), 'qne-clean-room');
  try { mkdirSync(cleanRoom, { recursive: true }); } catch {}
  return cleanRoom;
}
let sideTokenWarned = false;
function warnSideTokenMissingOnce() {
  if (sideTokenWarned) return;
  sideTokenWarned = true;
  console.warn('  helper: this job asked for the second Claude account, but CLAUDE_SIDE_OAUTH_TOKEN is not set — running it on the main account instead.');
}

// Small text steps on the server (the plan draft, the world-look) run on free
// models. When every one of those is cooled down, the server has nowhere left to
// go: the Claude subscription lives HERE, on the Mac, not in the container. So it
// parks the request as a helper job and this runner answers it between queue
// polls.
//
// Kept deliberately cheap, because the whole point is to rescue a stalled step,
// not to move work onto the subscription:
//   • haiku only, one attempt, 60s cap;
//   • the same window reserve as real tasks (claudeGate), so a nearly-spent
//     week declines the job and the caller just sees its normal free-lane failure;
//   • only ever reached after every free backend already failed.
// A 'repo_probe' job: answer it from the checkout, with NO model call. This is the
// whole point of the kind column — the server cannot do this itself (Railway has no
// repo; gitOps.mainRepo() returns null there), and a coding brief written without it
// is guessing which files exist. Everything here is read-only git.
function answerRepoProbe(job) {
  let req = {};
  try { req = JSON.parse(job.prompt || '{}'); } catch { /* a malformed probe gets empty facts */ }
  const paths = Array.isArray(req.paths) ? req.paths : [];
  const terms = Array.isArray(req.identifiers) ? req.identifiers : [];

  const files = gitPathFacts(RUNNER_REPO, paths);
  const grep = gitGrepHits(RUNNER_REPO, terms);
  // Recent history is only interesting for paths that turned out to be real.
  const existing = files.filter((f) => f.exists).map((f) => f.path);
  const recent = existing.length ? gitRecentTouching(RUNNER_REPO, existing) : [];

  return JSON.stringify({ head: gitHeadSha(RUNNER_REPO), files, grep, recent });
}

// A 'witness' job: the architecture tree asking whether the things it claims to
// have built are actually in the code. Same deal as the probe — read-only git,
// no model, no cost — and the server is equally unable to do it itself.
//
// The rule from services/witnessCheck.js applies at this end too: anything this
// cannot answer comes back as ok:null, and a job that throws is simply not
// answered, which the server reads as "not checked". Neither can retire anything.
const WITNESS_CODE_GLOBS = ['*.js', '*.mjs', '*.cjs', '*.ts', '*.tsx', '*.jsx', '*.html', '*.sql'];

function answerWitnessJob(job) {
  let req = {};
  try { req = JSON.parse(job.prompt || '{}'); } catch { /* malformed → nothing checked */ }
  const items = Array.isArray(req.items) ? req.items : [];
  const results = answerRepoWitnesses(items, {
    pathFacts: (paths) => gitPathFacts(RUNNER_REPO, paths, { max: 200 }),
    // Code only, and several hits per term: witnessCheck.js throws away hits in
    // documentation, so a plan that merely talks about a route cannot prove it.
    grepHits: (terms) => gitGrepHits(RUNNER_REPO, terms, { perTerm: 8, max: 8, paths: WITNESS_CODE_GLOBS }),
  });
  return JSON.stringify({ head: gitHeadSha(RUNNER_REPO), results });
}

async function runHelperJobs() {
  let r;
  try { r = await api('/worker/helper/claim', { kinds: ['amazon_stars'] }); } catch { return; }
  if (!r.ok) return;
  const body = await r.json().catch(() => ({ none: true }));
  if (body.none || !body.job) return;
  const job = body.job;
  helperClaimed++;

  // No model, no account, no window gate — a probe costs nothing and cannot be
  // declined for quota. Answered inline and returned before any of that applies.
  if (job.kind === 'repo_probe') {
    let out = null, err = null;
    try { out = answerRepoProbe(job); } catch (e) { err = e.message; }
    try {
      await api(`/worker/helper/${job.id}/result`, out ? { text: out } : { error: err || 'probe failed' });
    } catch { /* the caller's own deadline covers this */ }
    console.log(`  probe ${job.label || job.feature} ${out ? 'answered from the checkout (no model)' : `failed — ${err}`}`);
    return;
  }

  // Same treatment for the architecture tree's witnesses: read-only git, no model,
  // no quota gate.
  if (job.kind === 'witness') {
    let out = null, err = null;
    try { out = answerWitnessJob(job); } catch (e) { err = e.message; }
    try {
      await api(`/worker/helper/${job.id}/result`, out ? { text: out } : { error: err || 'witness check failed' });
    } catch { /* the caller's own deadline covers this — and reads it as "not checked" */ }
    console.log(`  witness ${job.label || job.feature} ${out ? 'checked against the checkout (no model)' : `failed — ${err}`}`);
    return;
  }

  // A book's Amazon stars, fetched from this Mac when Amazon turns Railway away.
  // No model at all.
  if (job.kind === 'amazon_stars') {
    let out = null, err = null;
    try {
      const got = await fetchAmazonStars(JSON.parse(job.prompt || '{}'));
      if (got && got.stars > 0) out = JSON.stringify(got); else err = got?.blocked ? 'amazon refused this Mac too' : 'no rating found';
    } catch (e) { err = e.message; }
    try { await api(`/worker/helper/${job.id}/result`, out ? { text: out } : { error: err }); } catch { /* the caller's own deadline covers this */ }
    console.log(`  amazon stars ${out || `— ${err}`}`);
    return;
  }

  // A job for the Codex CLI. No Claude window to gate on — it is a different
  // subscription entirely — and no account to swap; spawnEnv drops OPENAI_API_KEY
  // so it cannot fall through to per-token billing.
  if (job.engine === 'codex') {
    // 'second' is the Pro ChatGPT subscription, which lives in its own CODEX_HOME.
    const cxAccount = job.account === 'second' ? 'second' : null;
    const who = codexCli.signedInAs(cxAccount);
    const cxModel = codexCli.resolveModel(job.model);
    console.log(`  helper ${job.label || job.feature} → codex:${cxModel}${cxAccount ? ' (Pro account)' : ''}${who.email ? dim(` (${who.email})`) : ''}`);
    let out = null;
    try {
      out = await codexCli.runToolless({
        prompt: job.prompt,
        model: cxModel,
        // The Room's own dial (2026-09-21). Null keeps the CLI's default.
        effort: job.effort || null,
        account: cxAccount,
        timeoutMs: Number.isFinite(job.timeout_ms) && job.timeout_ms > 0 ? Math.min(job.timeout_ms, 1_200_000) : 120_000,
        // Never the repo: from there Codex reads AGENTS.md and answers the Room by
        // the coding agents' rules (2026-09-30).
        cwd: cleanRoomDir(),
      });
    } catch (e) {
      out = { code: -1, text: '', error: e.message };
    }
    // An answer that arrived counts, even when the run ended badly. Codex exiting
    // non-zero AFTER writing most of a long answer (a subscription window closing
    // mid-stream, a killed process) used to throw the whole thing away and report a
    // failure — the Room then showed nothing at all (2026-09-21). Anything
    // substantial is delivered; a short tail is still a failure, since that is an
    // error line rather than an answer.
    const cxRaw = (out && out.text ? String(out.text) : '').trim();
    const cxText = (out && (out.code === 0 || out.partial || cxRaw.length >= 200)) ? cxRaw : '';
    try {
      await api(`/worker/helper/${job.id}/result`,
        cxText ? { text: cxText } : { error: out?.text || out?.error || `exit ${out?.code}` });
    } catch { /* the caller's own deadline covers this */ }
    console.log(`  helper ${job.label || job.feature} ${cxText ? 'answered' : `failed — ${String(out?.text || out?.error || `exit ${out?.code}`).slice(0, 300)}`}`);
    return;
  }

  // Which subscription answers this one. 'side' is the second, smaller account,
  // reached ONLY by handing its token to this single spawn as an extra — never by
  // writing it into this process's environment, which would silently move every
  // queue coding task onto it as well.
  // No reserve is held back on this one: the small plan exists to be spent, so it
  // answers until it genuinely runs out. ai/text.js is what notices a real ceiling
  // and re-asks the same question on the main account.
  const side = job.account === 'side' && !!SIDE_TOKEN;
  if (job.account === 'side' && !SIDE_TOKEN) warnSideTokenMissingOnce();

  // The window reserve protects the MAIN account's week. A second-account job has
  // nothing to do with that bank, so gating it on this would decline work the main
  // account was never going to pay for.
  if (!side) {
    const gate = await claudeGate({ tier: 'standard', preset: 'fast' });
    if (gate) {
      console.log(`  helper ${job.label || job.feature}: declined — ${gate}`);
      try { await api(`/worker/helper/${job.id}/result`, { error: `Claude declined: ${gate}` }); } catch {}
      return;
    }
  }

  // A job may come with a read-only tool grant (the task-card chat, so it can
  // check the code instead of guessing). Measured: answering "does the expanded
  // card already hide those fields?" against this repo takes haiku about 25s of
  // grepping and reading — so it gets the same full 60s as any other helper job.
  // A 30s cap looked generous on paper and failed almost every real question.
  const tools = job.allowed_tools || null;
  const model = job.model || 'haiku';
  // 60s was set when every helper job was a cheap rescue answered from its prompt
  // alone. Two kinds need more: a job on the second account (the ordinary path for
  // those features now, including the same question re-asked on the main account
  // when the small one runs out), and any job with a tool grant, which is reading
  // code before it answers. Both stay under the caller's own deadline.
  // 60s was the old floor, set when a helper job was a cheap rescue answered from
  // its prompt alone. It is now the ordinary path, and the SAME heavy question comes
  // back here on the main account when the second one runs out — observed failing at
  // exactly 60s ("helper inspire-review failed — no response after 60s") while the
  // sweep sat still. 100s gives it room and still lands inside the server's own 120s
  // wait, so the runner never answers into a caller that has already given up.
  // A job may carry its own deadline, set by a caller that knows the question is
  // heavy (the architecture umbrella derivation groups 79 nodes in one answer and
  // needs minutes, not seconds). The server only ever sets it BELOW its own wait,
  // so honouring it can never mean answering into a caller that has given up.
  // Capped anyway, because a bad value here would hold the helper lane open.
  const laneDefaultMs = (job.account === 'side' || tools) ? 120_000 : 100_000;
  const timeoutMs = Number.isFinite(job.timeout_ms) && job.timeout_ms > laneDefaultMs
    ? Math.min(job.timeout_ms, 1_200_000)
    : laneDefaultMs;
  console.log(`  helper ${job.label || job.feature} → claude:${model}${job.effort ? `/${job.effort}` : ''}${side ? ' (second account)' : ''}${tools ? ` (may read: ${tools})` : ''}`);
  let out = null;
  try {
    out = await claudeCli.runToolless({
      prompt: job.prompt,
      model,
      effort: job.effort || null,
      timeoutMs,
      // A job with no tool grant is answered from its prompt alone, in a clean
      // room: no project folder, no user-wide rules or hooks (claudeCode.js, `clean`).
      cwd: tools ? RUNNER_REPO : cleanRoomDir(),
      env: claudeCli.spawnEnv(side ? { CLAUDE_CODE_OAUTH_TOKEN: SIDE_TOKEN } : {}),
      allowedTools: tools,
      clean: !tools,
    });
  } catch (e) {
    out = { code: -1, text: '', error: e.message };
  }
  // Same rule as the Codex lane above: text that arrived is an answer, whatever the
  // exit code said afterwards.
  const rawText = (out && out.text ? String(out.text) : '').trim();
  const text = (out && (out.code === 0 || rawText.length >= 200)) ? rawText : '';
  try {
    await api(`/worker/helper/${job.id}/result`,
      text ? { text } : { error: out?.text || out?.error || `exit ${out?.code}` });
  } catch { /* the caller's own deadline covers this */ }
  // Say WHY it failed. "helper chat-reply failed" with no reason is the same blind
  // spot that let the task chat look broken for days.
  console.log(`  helper ${job.label || job.feature} ${text ? 'answered' : `failed — ${String(out?.text || out?.error || `exit ${out?.code}`).slice(0, 300)}`}`);
}

// The helper lane on its own clock, because the loop below only reaches it when
// the runner is IDLE — and while runTask() holds the main loop, that is never.
// The task-card chat parks its question here with a person watching the bubble,
// so answering it "after the current task finishes" means minutes, which reads
// as broken. One haiku answer (~30k tokens) is noise beside a task run (~1M), so
// it is safe to answer while a task is running. Guarded to one at a time, and the
// idle path below still calls it too — harmless, and it keeps publishing first.
// More than one at a time, because a helper job is now an ordinary path rather
// than a rescue: the world-look sweep asks three questions per idea and waits for
// each, so one-at-a-time made the whole sweep as slow as the slowest single answer
// end to end. Two toolless haiku calls on a Mac is nothing; this is not the
// container's memory ceiling. claimHelperJob hands out a different row to each
// caller (its claim is one synchronous SQLite step), so they never collide.
const HELPER_CONCURRENCY = Math.max(1, Number(process.env.RUNNER_HELPER_CONCURRENCY || 2));
let helperInFlight = 0, helperClaimed = 0;
// A claim that found a job tries for the next one at once, so a burst (the Library
// search asks eight questions together) starts together instead of one every 2s.
async function helperTick() {
  if (stopping || helperInFlight >= HELPER_CONCURRENCY) return;
  helperInFlight++;
  const before = helperClaimed;
  let next = false;
  const more = () => { if (!next && helperClaimed > before) { next = true; helperTick(); } };
  const check = setInterval(more, 150);
  try { await runHelperJobs(); }
  catch (e) { console.error('Helper job failed —', e.message); }
  finally { clearInterval(check); helperInFlight--; more(); }
}
function startHelperLane() {
  const timer = setInterval(helperTick, 2_000);
  timer.unref(); // never the reason the process refuses to exit
}

// ─── One attempt on one model ─────────────────────────────────────────────────
// Resolves { outcome, ... } where outcome is:
//   'done'        finished cleanly
//   'model-bad'   this model failed — quarantine it and try the next one
//   'gave-up'     ran but couldn't finish (cap hit) — report blocked, don't rotate
//   'cancelled'   the server said this task is no longer running
function runOnce({ task, model, cwd, branch }) {
  return new Promise((done) => {
    const bin = resolveBin();
    // --print-logs is essential, not diagnostic noise. Without it opencode
    // writes provider failures ("Insufficient balance", "Rate limit exceeded")
    // only to its internal log and then just HANGS — no stdout, no exit. From
    // the outside a broken account looks exactly like a model thinking hard,
    // which is how a task could sit at "running" for 35 minutes doing nothing.
    // With logs on stderr we can name the real reason within a second or two.
    const args = ['run', '--print-logs', '--log-level', 'ERROR',
      '--format', 'json', '--model', model, '--title', `fmcns-${task.id}`];
    if (task.resume_session_id) args.push('--session', task.resume_session_id);
    if (task.mode === 'question') args.push('--agent', 'fmcns-question');
    args.push('--auto');

    // Pass opencode its credential env with the pay-per-token keys stripped
    // (services/billingGuard.js): this process inherits whatever is exported in
    // the shell, and opencode would spend an ANTHROPIC_API_KEY or OPENAI_API_KEY
    // without ever asking. Free opencode models need no key.
    const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: opencodeEnv() });
    child.stdin.write(task.prompt);
    child.stdin.end();

    let text = '';
    let sessionId = null;
    let errorMessage = '';
    let usage = null;
    // `part.cost` is a useful usage estimate for every OpenCode model, including
    // the flat Go subscription. It is only spend, however, for a metered model.
    // The queue already calls `isSpendFree()` the source of truth when choosing a
    // lane: treating Go's estimate as billable here contradicted that decision and
    // stopped every serious Go task at the $0.10 metered-spend cap.
    const meterCost = !isSpendFree(model);
    let cost = 0;
    let sawRealOutput = false;      // a PARSED model event — never raw stderr
    let lastRealOutputAt = Date.now();
    // True while the last thing we saw was a tool call starting rather than text:
    // a long command legitimately prints nothing until it returns, so the silence
    // it produces gets TOOL_SILENCE_MS instead of SILENCE_MS.
    let toolInFlight = false;
    const capMs = attemptCapFor(task);
    let stderrTail = '';
    // The last provider error we managed to classify, kept for the whole run. It used
    // to be recomputed from stderrTail at close, which lost it two ways: the tail only
    // keeps the last few KB, and the live scan below stopped looking once the model had
    // produced output. Losing it matters because r.fatal is what marks a whole lane
    // dead — without it the runner benches one model and then walks the other nine on
    // the same exhausted subscription to be told the same thing nine times.
    let fatalSeen = null;
    let pending = [];
    let settled = false;
    const startedAt = Date.now();
    // Last time anything was actually printed to the terminal — live chunks
    // (text/tool events) count as much as the periodic heartbeat below, so the
    // heartbeat only shows up during real silence instead of repeating what's
    // already visible.
    let lastPrintAt = startedAt;
    let atLineStart = true;

    const finish = (outcome, extra = {}) => {
      if (settled) return;
      settled = true;
      clearInterval(flusher);
      clearInterval(watchdog);
      if (!atLineStart) { process.stdout.write('\n'); atLineStart = true; }
      try { child.kill('SIGKILL'); } catch {}
      done({ outcome, text, sessionId, errorMessage, usage, cost, ...extra });
    };

    // Push transcript + proof-of-life to the server so the app's live view keeps
    // working exactly as before.
    const flusher = setInterval(async () => {
      if (!pending.length && !sawRealOutput) return;
      const chunks = pending; pending = [];
      try {
        // Send the session id as soon as it's known (not just at the very end)
        // so a runner that dies mid-attempt leaves behind something the next
        // claim can resume, instead of the task restarting from scratch.
        const r = await api(`/worker/${task.id}/stream`, { chunks, model, cost_usd: cost, session_id: sessionId, usage: await usageForReport() });
        if (r.status === 409) {
          let body = {}; try { body = await r.json(); } catch {}
          if (body.error === 'cost_cap_exceeded') {
            finish('gave-up', { why: `crossed its $${Number(body.cap).toFixed(2)} cost cap` });
          } else {
            finish('cancelled');
          }
        }
      } catch { /* transient network — keep working, retry next tick */ }
    }, STREAM_FLUSH_MS);

    const idleWrite = makeIdleWriteWatch({ branch, cwd, startedAt });
    const watchdog = setInterval(() => {
      const now = Date.now();
      // Quiet heartbeat — only fires when nothing has actually been printed
      // (no live text/tool line) for a while, so it never repeats what's
      // already visible; it exists purely to prove things aren't stuck during
      // real silence (a long tool call, a slow model start).
      if (now - lastPrintAt > PROGRESS_MS) {
        lastPrintAt = now;
        if (!atLineStart) { process.stdout.write('\n'); atLineStart = true; }
        console.log(dim(progressLine({ now, startedAt, sawRealOutput, lastRealOutputAt, capMs })));
        const idle = idleWrite(now);
        if (idle) {
          console.log(yellow(`  ⚠ ${idle}`));
          desktopNotify({ head: `Still nothing built — ${task.title || 'a task'}`, body: idle });
        }
      }
      const verdict = watchdogVerdict({ now, startedAt, sawRealOutput, lastRealOutputAt, toolInFlight, capMs });
      if (verdict) return finish(verdict.outcome, { why: verdict.why });
    }, 1_000);

    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let evt;
        try { evt = JSON.parse(line); } catch { continue; }
        // Only visible text or a real tool event counts as progress. OpenCode's
        // step_start/step_finish lifecycle events can continue while a model is
        // producing nothing, so counting every parsed JSON line kept a dead run
        // alive. A completed tool also clears toolInFlight; otherwise one tool
        // grants every later silence the 20-minute tool allowance.
        const activity = eventActivity(evt);
        if (activity.meaningful) {
          sawRealOutput = true;
          lastRealOutputAt = Date.now();
        }
        if (activity.toolInFlight !== null) toolInFlight = activity.toolInFlight;
        if (evt.type === 'text' && evt.part?.text) text += evt.part.text;
        if (evt.sessionID && !sessionId) sessionId = evt.sessionID;
        if (evt.type === 'step_finish' && evt.part) {
          const t = evt.part.tokens || {};
          if (meterCost && typeof evt.part.cost === 'number') cost += evt.part.cost;
          usage = {
            tokens_in: (t.input || 0) + (t.cache?.read || 0) + (t.cache?.write || 0) || null,
            tokens_out: (t.output || 0) + (t.reasoning || 0) || null,
          };
        }
        if (evt.type === 'error' && evt.error?.data?.message && !errorMessage) {
          errorMessage = String(evt.error.data.message);
        }
        // Live transcript — print the model's own text and tool calls as they
        // arrive, the same way a Claude Code conversation shows its work,
        // instead of only a periodic summary line.
        streamEventToChunks(evt, (chunk) => {
          pending.push(chunk);
          lastPrintAt = Date.now();
          if (chunk.kind === 'text') {
            // Text means the model is talking, so any silence after this is real.
            toolInFlight = false;
            process.stdout.write(chunk.text);
            atLineStart = chunk.text.endsWith('\n');
          } else if (chunk.kind === 'tool') {
            // eventActivity above already distinguished a running tool from a
            // completed one. Do not turn completed tools back into running here.
            if (!atLineStart) { process.stdout.write('\n'); atLineStart = true; }
            const detail = chunk.input ? dim(` — ${truncate(chunk.input, 80)}`) : '';
            console.log(`  ${magenta('⚙')} ${chunk.name || 'tool'}${detail}`);
          }
        });
      }
    });

    // stderr is NOT evidence the model is alive (that was the old bug: startup
    // banners kept a dead run looking busy). It is, however, where opencode
    // reports why a provider refused — so scan it for a fatal error and bail at
    // once rather than sitting out the 90-second clock for a failure we can
    // already name.
    child.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d.toString('utf8')).slice(-20000);
      if (settled) return;
      const fatal = classifyProviderError(stderrTail);
      if (fatal) fatalSeen = fatal;
      // Bailing out early is only right BEFORE the model has produced anything. Once it
      // has, the run may still finish usefully, so the classification is just remembered
      // and applied at close.
      if (fatal && !sawRealOutput) finish('model-bad', { why: fatal.why, fatal: fatal.kind });
    });

    child.on('error', (e) => finish('model-bad', { why: `could not start (${e.message})` }));

    child.on('close', (code) => {
      if (settled) return;
      // A recognisable quota/billing message anywhere → rotate immediately
      // rather than reporting a failure to the user.
      const fatal = fatalSeen || classifyProviderError(`${text}\n${errorMessage}\n${stderrTail}`);
      if (fatal) return finish('model-bad', { why: fatal.why, fatal: fatal.kind });
      const limit = detectLimit(`${text}\n${errorMessage}\n${stderrTail}`);
      if (limit) return finish('model-bad', { why: 'hit its usage limit', fatal: 'quota' });
      // Exited without ever producing a parsed event: the model never really
      // engaged. Treat as a bad model, not a failed task.
      if (!sawRealOutput) {
        return finish('model-bad', { why: `exited (code ${code}) without producing anything` });
      }
      // Exit 0 is not proof of success: opencode reports a provider refusal as an error
      // event and still exits clean, which used to be recorded as a finished task. The
      // Claude path a screen below has always had this guard; this is the same one.
      if (code === 0 && !errorMessage) return finish('done');
      // It did real work then failed — that's about the task, not the model.
      return finish('gave-up', { why: errorMessage || `exited with code ${code}` });
    });
  });
}

// ─── One attempt on the Claude Code CLI ───────────────────────────────────────
// Same contract as runOnce() above ({ outcome, ... }), same watchdogs — only the
// process and its event shape differ (Claude's stream-json vs opencode's json).
// Parsing is reused from the app's own provider module so there is one definition
// of "what a Claude transcript event means".
function runClaudeOnce({ task, model, effort, cwd, branch, account = null }) {
  return new Promise((done) => {
    // A coding task can request the SECOND Claude account (work_prompts.account='side').
    // If so, hand that account's OAuth token to the spawned CLI. If the second account
    // is not configured on this runner, fail LOUDLY rather than silently falling back to
    // the main account and burning its quota by mistake — cost discipline (CLAUDE.md).
    // `account` overrides the task's own pick: the chain uses it to carry a
    // second-account task on to the main account when the small bank is spent.
    const onSide = (account || task.account) === 'side';
    if (onSide && !SIDE_TOKEN) {
      done({
        outcome: 'blocked',
        text: 'This task was set to run on the second Claude account, but CLAUDE_SIDE_OAUTH_TOKEN is not set on this runner. It was NOT run, so the main account was not used by mistake. Set the token on the runner, or switch the task back to the main account.',
        blockedReason: 'second account not configured on this runner',
      });
      return;
    }

    const bin = claudeCli.resolveBin();
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (task.resume_session_id) args.push('--resume', task.resume_session_id);
    args.push('--allowedTools', task.mode === 'question' ? 'Read,Glob,Grep' : 'Bash,Read,Write,Edit,Glob,Grep');

    // spawnEnv() strips ANTHROPIC_API_KEY — with it set the CLI silently bills
    // per-token against the API instead of using the subscription, which is the
    // single most expensive mistake available here. When onSide, it additionally
    // swaps CLAUDE_CODE_OAUTH_TOKEN for the second account's token.
    if (onSide) console.log(dim(`  (running this task on the SECOND Claude account)`));
    const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: claudeCli.spawnEnv(onSide ? { CLAUDE_CODE_OAUTH_TOKEN: SIDE_TOKEN } : {}) });
    child.stdin.write(task.prompt);
    child.stdin.end();

    let text = '', resultText = '', sessionId = null, errorMessage = '';
    let usage = null, cost = 0;
    let sawRealOutput = false;
    let lastRealOutputAt = Date.now();
    // True while the last thing we saw was a tool call starting rather than text:
    // a long command legitimately prints nothing until it returns, so the silence
    // it produces gets TOOL_SILENCE_MS instead of SILENCE_MS.
    let toolInFlight = false;
    const capMs = attemptCapFor(task);
    let stderrTail = '';
    let pending = [];
    let settled = false;
    const startedAt = Date.now();
    let lastPrintAt = startedAt;
    let atLineStart = true;

    const finish = (outcome, extra = {}) => {
      if (settled) return;
      settled = true;
      clearInterval(flusher);
      clearInterval(watchdog);
      if (!atLineStart) { process.stdout.write('\n'); atLineStart = true; }
      try { child.kill('SIGKILL'); } catch {}
      done({ outcome, text: resultText || text, sessionId, errorMessage, usage, cost, ...extra });
    };

    const flusher = setInterval(async () => {
      if (!pending.length && !sawRealOutput) return;
      const chunks = pending; pending = [];
      try {
        // cost_usd is deliberately 0 for the Claude lane (rule 4 above): this run is
        // covered by the subscription, so its notional dollar figure must not trip
        // the per-task metered cost cap. The real figure still goes in the result.
        const r = await api(`/worker/${task.id}/stream`, { chunks, model: `claude:${model}`, cost_usd: 0, session_id: sessionId, usage: await usageForReport() });
        if (r.status === 409) finish('cancelled');
      } catch { /* transient network — retry next tick */ }
    }, STREAM_FLUSH_MS);

    const idleWrite = makeIdleWriteWatch({ branch, cwd, startedAt });
    const watchdog = setInterval(() => {
      const now = Date.now();
      if (now - lastPrintAt > PROGRESS_MS) {
        lastPrintAt = now;
        if (!atLineStart) { process.stdout.write('\n'); atLineStart = true; }
        console.log(dim(progressLine({ now, startedAt, sawRealOutput, lastRealOutputAt, capMs })));
        const idle = idleWrite(now);
        if (idle) {
          console.log(yellow(`  ⚠ ${idle}`));
          desktopNotify({ head: `Still nothing built — ${task.title || 'a task'}`, body: idle });
        }
      }
      const verdict = watchdogVerdict({ now, startedAt, sawRealOutput, lastRealOutputAt, toolInFlight, capMs });
      if (verdict) return finish(verdict.outcome, { why: verdict.why });
    }, 1_000);

    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let evt;
        try { evt = JSON.parse(line); } catch { continue; }
        sawRealOutput = true;
        lastRealOutputAt = Date.now();
        if (evt.session_id && !sessionId) sessionId = evt.session_id;
        if (evt.type === 'assistant' && evt.message?.content) {
          for (const b of evt.message.content) if (b.type === 'text') text += b.text;
        }
        if (evt.type === 'result') {
          if (typeof evt.result === 'string' && evt.result.trim()) resultText = evt.result;
          if (typeof evt.total_cost_usd === 'number') cost = evt.total_cost_usd;
          const u = evt.usage || {};
          usage = {
            tokens_in: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) || null,
            tokens_out: u.output_tokens || null,
          };
          if (evt.is_error && !errorMessage) errorMessage = String(evt.result || 'run reported an error');
        }
        claudeCli.streamEventToChunks(evt, (chunk) => {
          pending.push(chunk);
          lastPrintAt = Date.now();
          if (chunk.kind === 'text') {
            // Text means the model is talking, so any silence after this is real.
            toolInFlight = false;
            process.stdout.write(chunk.text);
            atLineStart = chunk.text.endsWith('\n');
          } else {
            // A tool call just started: the quiet that follows is the command
            // running, so allow TOOL_SILENCE_MS instead of SILENCE_MS.
            toolInFlight = true;
            if (!atLineStart) { process.stdout.write('\n'); atLineStart = true; }
            const detail = chunk.input ? dim(` — ${truncate(chunk.input, 80)}`) : '';
            console.log(`  ${magenta('⚙')} ${chunk.name || 'tool'}${detail}`);
          }
        });
      }
    });

    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString('utf8')).slice(-4000); });
    child.on('error', (e) => finish('model-bad', { why: `could not start (${e.message})` }));
    child.on('close', (code) => {
      if (settled) return;
      // A quota/limit message means the whole Claude lane is spent, not this model.
      if (claudeCli.detectLimit(`${text}\n${resultText}\n${errorMessage}\n${stderrTail}`)) {
        return finish('model-bad', { why: 'the Claude subscription hit its usage limit', fatal: 'quota' });
      }
      if (!sawRealOutput) {
        return finish('model-bad', { why: `exited (code ${code}) without producing anything` });
      }
      if (code === 0 && !errorMessage) return finish('done');
      return finish('gave-up', { why: errorMessage || `exited with code ${code}` });
    });
  });
}

// ─── One task, walking the model chain ────────────────────────────────────────
// Run one attempt on the Codex CLI. Same shape as runClaudeOnce — its own function
// rather than a branch inside it, because the two CLIs share no flags, no event
// format and no session ids, and the Claude path is the hot path for every other
// task in the queue.
//
// Like the Claude lane, this draws on a subscription, so its dollar cost is 0 and
// must stay 0: agent_tasks.cost_usd is what the per-task cost cap reads, and a
// notional figure here would stop free work from running.
function runCodexOnce({ task, model, effort, cwd, branch }) {
  return new Promise((done) => {
    const bin = codexCli.resolveBin();
    const args = ['exec', '--json', '--skip-git-repo-check',
      '--sandbox', task.mode === 'question' ? 'read-only' : 'workspace-write'];
    if (model) args.push('--model', model);
    if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
    if (cwd) args.push('-C', cwd);
    if (task.resume_session_id) args.splice(1, 0, 'resume', task.resume_session_id);
    args.push('-');

    const who = codexCli.signedInAs();
    if (who.email) console.log(dim(`  (Codex is signed in as ${who.email}${who.plan ? `, ${who.plan}` : ''})`));

    // spawnEnv() strips OPENAI_API_KEY — with it set the CLI can bill per token
    // instead of drawing on the ChatGPT subscription. Same trap, same guard, as
    // ANTHROPIC_API_KEY on the Claude lane.
    const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: codexCli.spawnEnv() });
    child.stdin.write(task.prompt);
    child.stdin.end();

    let text = '', sessionId = null, errorMessage = '';
    let usage = null;
    let sawRealOutput = false;
    let lastRealOutputAt = Date.now();
    let toolInFlight = false;
    const capMs = attemptCapFor(task);
    let stderrTail = '';
    let pending = [];
    let settled = false;
    const startedAt = Date.now();
    let lastPrintAt = startedAt;
    let atLineStart = true;

    const finish = (outcome, extra = {}) => {
      if (settled) return;
      settled = true;
      clearInterval(flusher);
      clearInterval(watchdog);
      if (!atLineStart) { process.stdout.write('\n'); atLineStart = true; }
      try { child.kill('SIGKILL'); } catch {}
      done({ outcome, text, sessionId, errorMessage, usage, cost: 0, ...extra });
    };

    const flusher = setInterval(async () => {
      if (!pending.length && !sawRealOutput) return;
      const chunks = pending; pending = [];
      try {
        const r = await api(`/worker/${task.id}/stream`, { chunks, model: `codex:${model}`, cost_usd: 0, session_id: sessionId, usage: await usageForReport() });
        if (r.status === 409) finish('cancelled');
      } catch { /* transient network — retry next tick */ }
    }, STREAM_FLUSH_MS);

    const idleWrite = makeIdleWriteWatch({ branch, cwd, startedAt });
    const watchdog = setInterval(() => {
      const now = Date.now();
      if (now - lastPrintAt > PROGRESS_MS) {
        lastPrintAt = now;
        if (!atLineStart) { process.stdout.write('\n'); atLineStart = true; }
        console.log(dim(progressLine({ now, startedAt, sawRealOutput, lastRealOutputAt, capMs })));
        const idle = idleWrite(now);
        if (idle) {
          console.log(yellow(`  ⚠ ${idle}`));
          desktopNotify({ head: `Still nothing built — ${task.title || 'a task'}`, body: idle });
        }
      }
      const verdict = watchdogVerdict({ now, startedAt, sawRealOutput, lastRealOutputAt, toolInFlight, capMs });
      if (verdict) return finish(verdict.outcome, { why: verdict.why });
    }, 1_000);

    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        let evt;
        try { evt = JSON.parse(trimmed); } catch { continue; }
        sawRealOutput = true;
        lastRealOutputAt = Date.now();
        if (evt.type === 'thread.started' && evt.thread_id && !sessionId) sessionId = evt.thread_id;
        if (evt.type === 'turn.completed' && evt.usage) {
          usage = {
            tokens_in: (evt.usage.input_tokens || 0) + (evt.usage.cached_input_tokens || 0) || null,
            tokens_out: (evt.usage.output_tokens || 0) + (evt.usage.reasoning_output_tokens || 0) || null,
          };
        }
        if (evt.type === 'error' || evt.type === 'turn.failed') {
          errorMessage = String(evt.message || evt.error?.message || 'the run reported an error');
        }
        if (evt.type === 'item.completed' && evt.item?.type === 'agent_message' && evt.item.text) {
          text += (text ? '\n\n' : '') + evt.item.text;
        }
        codexCli.streamEventToChunks(evt, (chunk) => {
          pending.push(chunk);
          lastPrintAt = Date.now();
          if (chunk.kind === 'text') {
            toolInFlight = false;
            process.stdout.write(chunk.text);
            atLineStart = chunk.text.endsWith('\n');
          } else if (chunk.kind === 'tool') {
            toolInFlight = true;
            if (!atLineStart) { process.stdout.write('\n'); atLineStart = true; }
            const detail = chunk.input ? dim(` — ${truncate(chunk.input, 80)}`) : '';
            console.log(`  ${magenta('⚙')} ${chunk.name || 'tool'}${detail}`);
          }
        });
      }
    });

    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString('utf8')).slice(-4000); });
    child.on('error', (e) => finish('model-bad', { why: `could not start (${e.message})` }));
    child.on('close', (code) => {
      if (settled) return;
      const limit = codexCli.detectLimit(`${text}\n${errorMessage}\n${stderrTail}`);
      if (limit.hit) {
        return finish('model-bad', { why: `the ChatGPT subscription hit its ${limit.label}`, fatal: 'quota' });
      }
      if (!sawRealOutput) {
        return finish('model-bad', { why: `exited (code ${code}) without producing anything${stderrTail ? ` — ${truncate(stderrTail.trim(), 160)}` : ''}` });
      }
      if (code === 0 && !errorMessage) return finish('done');
      return finish('gave-up', { why: errorMessage || `exited with code ${code}` });
    });
  });
}

async function runTask(task) {
  console.log('');
  rule();
  console.log(bold(cyan(`▶ ${task.title || task.id}`)));
  const chain = await modelChain();
  // An explicit per-task model pick is honoured, by moving it to the front of the
  // chain rather than replacing it. Until now this runner built its chain and never
  // looked at task.provider_model at all, so choosing a model in the app changed
  // nothing — the row value was decorative (found 2026-08-22). Front-of-chain, not
  // sole-model, is deliberate: the pick still passes the isQuarantined filter and the
  // dead-lane skip below, so a benched pick or an exhausted plan degrades to the
  // normal chain instead of failing the task outright. The pick is accepted only if
  // it costs nothing to run — free, or on the flat Go subscription (isSpendFree in
  // providers/index.js). Anything metered is refused rather than run: a pay-per-use
  // model must never execute a task, and must never be a fallback either.
  const picked = (task.provider_model || '').trim();
  // Why the pick was not used, in plain words — surfaced on the card at the end so a
  // refused choice is never silent (it used to be: the report named whatever ran and
  // nothing said the pick had been turned down).
  let pickNote = null;
  if (picked) {
    if (!isSpendFree(picked)) {
      // Bills per use. Never run, never fallen back onto — Antoine's standing rule.
      // The old test here was a /^opencode(-go)?\// regex, which let every Zen
      // pay-per-token id through (opencode/gpt-5, opencode/claude-*, deepseek-v4-pro).
      pickNote = 'it bills per use, so it was not run.';
      console.log(yellow(`  Not running ${picked} — it bills per use. Using the free models instead.`));
    } else {
      const at = chain.indexOf(picked);
      if (at !== -1) chain.splice(at, 1);
      chain.unshift(picked);
      console.log(dim(`  Model picked for this task: ${picked}`));
    }
  }
  // Priority lane: a task queued for Claude tries the Claude Code CLI FIRST, then
  // falls through to the existing opencode chain (Go, then free) if Claude can't or
  // shouldn't run it. claudeGate() is what keeps that from being wasteful — see the
  // credit-discipline block at the top of this file.
  // A task pinned to Codex runs there and only there: it is a subscription lane
  // like Claude's, and silently carrying it to a free model would mean the engine
  // picked in AI Settings meant nothing.
  if ((task.provider || 'opencode') === 'codex') {
    chain.length = 0;
    chain.push(`codex:${codexCli.resolveModel(task.model)}`);
  }
  if ((task.provider || 'opencode') === 'claude-code') {
    const preset = task.effort === 'high' ? 'deep' : task.effort === 'low' ? 'fast' : 'standard';
    // account matters: a task pinned to the second subscription must be measured
    // against THAT bank, not the main one. The helper-job path above already knew
    // this (see the note by the `side` check); coding tasks did not, so a busy main
    // account quietly sent every second-account task to the free models.
    const cModel = task.model || 'sonnet';
    const skip = await claudeGate({ tier: task.task_tier, preset, account: task.account });
    if (skip) {
      console.log(yellow(`  Skipping the Claude lane — ${skip}.`));
    } else {
      chain.unshift(`claude:${cModel}`);
    }
    // A task on the SECOND account gets the main one behind it, before the free
    // models. Two separate subscriptions with separate windows: the small bank
    // running dry is no reason to drop a coding task onto a far weaker model, and
    // it is the reason both accounts exist. Ordered after the side entry, so the
    // small bank is still spent first.
    if (task.account === 'side') {
      const skipMain = await claudeGate({ tier: task.task_tier, preset, account: 'main' });
      if (skipMain) console.log(yellow(`  The main account is not available as a backstop — ${skipMain}.`));
      else chain.splice(skip ? 0 : 1, 0, `claude-main:${cModel}`);
    }
    if (!chain.some(isClaudeLane)) console.log(dim('  Running on free models instead.'));
  }
  const usable = chain.filter((m) => !isQuarantined(m));
  if (!usable.length) {
    console.log(yellow('  No usable model right now — every model is benched.'));
    await api(`/worker/${task.id}/result`, {
      status: 'blocked',
      result: 'Could not run: every model in the chain is currently rate-limited or failing. It will be retried automatically.',
      tried_models: chain,
      blocked_reason: 'quota',
      ship: { committed: false, reason: 'never_ran', files_changed: [], insertions: 0, deletions: 0 },
    });
    // This path sent nothing at all before — the quietest of the three ways a task
    // can end without running.
    await notifyEnding({ task, status: 'blocked', engine: 'every model is benched',
      startedAt: Date.now(), cost: 0, reason: 'quota',
      why: 'every model in the chain is rate-limited or failing right now' });
    return;
  }

  const wt = task.mode === 'question' ? { path: RUNNER_REPO, branch: null } : makeWorktree(task.id, task.title);
  const taskStartedAt = Date.now();
  const tried = [];
  const reasons = [];
  const deadLanes = new Set();

  for (const model of usable) {
    // A plan-quota or balance failure is about the whole lane, not this model —
    // every other model on the same subscription refuses identically. Skip them
    // instead of spending 10 attempts to be told the same thing ten times.
    if (deadLanes.has(laneOf(model))) continue;

    tried.push(model);
    const isClaude = isClaudeLane(model);
    const isCodex = isCodexLane(model);
    const claudeAccount = laneOf(model) === 'claude-main' ? 'main' : (task.account || 'main');
    const claudeShown = `Claude (${claudeModelOf(model)}${claudeAccount === 'side' ? ', 2nd account' : ''})`;
    const shown = isClaude ? claudeShown : isCodex ? `Codex (${claudeModelOf(model)})` : model;
    console.log(`  ${dim('→')} ${bold(shown)}`);
    const r = isClaude
      ? await runClaudeOnce({ task, model: claudeModelOf(model), effort: task.effort || null, cwd: wt.path, branch: wt.branch, account: claudeAccount })
      : isCodex
        ? await runCodexOnce({ task, model: claudeModelOf(model), effort: task.effort || null, cwd: wt.path, branch: wt.branch })
        : await runOnce({ task, model, cwd: wt.path, branch: wt.branch });

    if (r.outcome === 'cancelled') { console.log(dim('  (cancelled server-side)')); return; }

    if (r.outcome === 'model-bad') {
      quarantineModel(model, r.why);
      reasons.push(`${model}: ${r.why}`);
      // One shot on Claude (credit rule 3): every Claude model draws on the same
      // quota bank, so a second Claude attempt buys nothing and spends more. Any
      // Claude failure closes the lane and hands the task to the free models.
      if (isClaude) {
        // One attempt per BANK, not per Claude: every model on one subscription
        // draws the same quota, so retrying there buys nothing — but the other
        // account is a different bank and is still worth asking.
        deadLanes.add(laneOf(model));
        const nextIsClaude = usable.slice(tried.length).some((m) => isClaudeLane(m) && !deadLanes.has(laneOf(m)));
        console.log(dim(nextIsClaude
          ? '    (that account is done for now — trying the other one)'
          : '    (dropping to the free models — each Claude account gets one attempt per task)'));
        continue;
      }
      if (r.fatal === 'quota' || r.fatal === 'billing') {
        const lane = laneOf(model);
        deadLanes.add(lane);
        console.log(dim(`    (that's the whole ${lane === 'go' ? 'OpenCode Go' : 'free'} lane — skipping its other models)`));
      }
      continue; // straight to the next model — no waiting
    }

    let status = r.outcome === 'done' ? 'done' : 'blocked';
    let report = r.outcome === 'done'
      ? (r.text || '(finished without a report)')
      : `${r.text || ''}\n\n(stopped: ${r.why})`.trim();
    // A subscription run costs no dollars, so it must not be recorded as spend:
    // agent_tasks.cost_usd is what the per-task cost cap checks at every dispatch,
    // and a $0.10 cap against Claude's notional figure would permanently block the
    // task from ever running again. The figure is still shown — in the report and
    // in the Slack ping — it just isn't counted as money spent.
    // The pick, when it was not the model that ran. Silence here is what made a
    // refused choice look like the app ignoring it: the card named the model that ran
    // and nothing said the chosen one had been turned down, or why.
    if (picked && model !== picked) {
      const why = pickNote
        || (reasons.find((x) => x.startsWith(`${picked}: `)) || '').slice(picked.length + 2)
        || 'it was unavailable';
      const whyTxt = /[.!?]$/.test(why.trim()) ? why.trim() : `${why.trim()}.`;
      report = `You picked ${picked}. It couldn't run — ${whyTxt} Ran on ${model} instead.\n\n${report}`;
    }
    if (isClaude && r.cost) {
      report += `\n\n---\nRan on Claude ${claudeModelOf(model)} — drew about $${r.cost.toFixed(2)} worth of the subscription (covered by the plan, not billed).`;
    }
    const statusTxt = status === 'done' ? green('✓ done') : red('✗ blocked');
    const costTxt = r.cost ? dim(isClaude ? ` — ${'$' + r.cost.toFixed(4)} of subscription quota (not billed)` : ` — $${r.cost.toFixed(4)}`) : '';
    console.log(`  ${statusTxt} on ${bold(shown)}${costTxt}`);
    // Save the work to git BEFORE reporting, so the result the server records
    // already says whether there is a real commit to publish.
    let ship = null;
    try {
      ship = commitWork({ wt, task, status, summary: r.text, model: shown });
    } catch (e) {
      console.error('  could not save the work to git —', e.message);
      ship = { committed: false, reason: 'commit_failed', branch: wt.branch || null };
    }
    // Read the code before it publishes itself. Rides back on the result POST the
    // runner already makes, exactly like the ship checks do — no new endpoint, no
    // second round trip, and the server has the findings before it decides whether
    // to auto-ship.
    // "Done" with nothing to show is not done. An implement task that finishes clean
    // but leaves no change means the model answered instead of building — reporting it
    // as done files an empty result and closes the task for good, so it goes back as
    // blocked and gets another run. Question mode legitimately produces no diff.
    let blockedReason = r.blockedReason || null;
    if (status === 'done' && task.mode !== 'question' && ship && !ship.committed && ship.reason === 'nothing_changed') {
      status = 'blocked';
      blockedReason = 'nothing_changed';
      report = `${report}\n\n(stopped: it finished without changing any file — nothing was built.)`.trim();
      console.log(yellow('  Nothing was changed — reporting this as blocked, not done.'));
    } else if (status !== 'done' && !blockedReason) {
      // It ran and did not finish: a timeout, a cap, or the agent giving up. Told
      // apart from "never ran" because only one of the two retries by itself.
      blockedReason = 'timeout';
    }
    if (ship?.committed) ship.review = await runReviewPass({ wt, ship, task });
    if (ship?.committed) ship.ideas = await runIdeaLandingPass({ wt, ship, task });
    await api(`/worker/${task.id}/result`, {
      status, result: report, session_id: r.sessionId, model, tried_models: tried,
      cost_usd: isClaude ? null : (r.cost || null), tokens_in: r.usage?.tokens_in ?? null, tokens_out: r.usage?.tokens_out ?? null,
      worktree_path: wt.path, branch: wt.branch, ship, blocked_reason: blockedReason,
    });
    // Publish straight away rather than waiting for the next idle tick, so a
    // finished task goes live in seconds. The server's one-at-a-time lock still
    // applies, so this cannot collide with anything.
    //
    // THE NOTICE IS SENT AFTER THIS, NOT BEFORE. It used to fire here-minus-one,
    // ahead of publishing, so it always read "Task done" even when the work never
    // reached the app — and a publish that then failed said nothing at all. Whether
    // the work is live is the half Antoine actually needs, so the notice waits the
    // few seconds it takes to know.
    let published = null;
    if (ship?.committed) {
      try { await runGitJobs(); published = true; }
      catch (e) { console.error('Publishing step failed —', e.message); published = false; }
      // Then settle up to two OLDEST tasks whose picked ideas never got an answer.
      // Fire-and-forget on purpose — it must not delay this runner's next claim —
      // and fully wrapped inside (see sweepLeftoverIdeas): no failure of its own
      // can reach the ship path. The range just checked is skipped; its ideas were
      // answered by the pass above.
      sweepLeftoverIdeas({ skipRange: `${ship.base_sha || ''}..${ship.head_sha}` }).catch(() => {});
    }
    await notifyEnding({ task, status, engine: shown, startedAt: taskStartedAt,
      cost: r.cost, why: r.why, reason: blockedReason, ship: ship ? { ...ship, published } : null });
    return;
  }

  // Nothing could run. Say why in plain words — the whole point of the rework is
  // that a stuck queue explains itself instead of looking busy.
  console.log(red('  Every model failed. Reasons:'));
  for (const r of reasons) console.log(dim(`    · ${r}`));
  const headline = deadLanes.size
    ? 'No model could run this: the OpenCode plan\'s usage limit is spent and the free models are rate-limited. Nothing will run until one of those frees up (or the plan is topped up).'
    : 'None of the models could run this task right now.';
  // `ship` used to be omitted here, which left every ship_* column null — and a null
  // is indistinguishable from "no data yet". So the card could not say that nothing
  // was built, because as far as it knew nothing had been measured. Sending the zero
  // makes it a fact, which is the only thing a warning mark is allowed to key on.
  await api(`/worker/${task.id}/result`, {
    status: 'blocked',
    result: `${headline}\n\nWhat each model said:\n${reasons.map((r) => `• ${r}`).join('\n')}\n\nThe task stays in the queue and will be retried automatically.`,
    tried_models: tried, worktree_path: wt.path, branch: wt.branch,
    blocked_reason: deadLanes.size ? 'no_engine' : 'quota',
    ship: { committed: false, reason: 'never_ran', branch: wt.branch || null, files_changed: [], insertions: 0, deletions: 0 },
  });
  await notifyEnding({ task, status: 'blocked', engine: 'no engine could run it',
    startedAt: taskStartedAt, cost: 0, why: headline,
    reason: deadLanes.size ? 'no_engine' : 'quota' });
}

// ─── Saving the work ──────────────────────────────────────────────────────────
// Until now the runner created a branch, let the agent edit files in it, and then
// walked away leaving everything UNCOMMITTED. Nothing else committed it either —
// the agent is explicitly told not to touch git (taskRunner.js), and the server's
// merge step runs on Railway where this repo does not exist. The result was eight
// finished tasks whose work existed only as loose files in a throwaway folder, one
// `git worktree prune` from being gone, and 955MB of them on disk.
//
// So the runner commits its own output. That is the whole of this section, and on
// its own — before anything auto-publishes — it is what stops finished work being
// silently thrown away.

function gitIn(cwd, args, { lines = false } = {}) {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const t = out.trim();
    return lines ? (t ? t.split('\n').map((l) => l.trim()).filter(Boolean) : []) : t;
  } catch (e) {
    return lines ? [] : null;
  }
}

// Paths a task's commit must never carry, whatever the agent did. The server also
// enforces the per-agent scope rules on the file list we report back; this is the
// cheap local belt to that braces.
const NEVER_COMMIT = ['queue-server/data', 'queue-server/node_modules', '.env'];

// Commit whatever the task changed, onto its own branch. Returns the `ship` record
// that rides along on the existing result POST, so the server learns the outcome
// in a call it already makes rather than a new round trip.
function commitWork({ wt, task, status, summary, model }) {
  const skip = (reason) => ({ committed: false, reason, branch: wt.branch || null });

  if (status !== 'done') {
    // Deliberate: the out-of-memory / continuation retry path reuses this same
    // worktree and expects the half-done files to still be sitting in the working
    // tree (promptQueue's retry_worktree_path). Committing them would turn half a
    // feature into something shippable.
    return skip('blocked');
  }
  if (task.mode === 'question') return skip('question_mode');   // read-only, ran in the repo itself
  if (!wt.branch) return skip('no_branch');                     // temp-dir fallback, not a git worktree

  gitIn(wt.path, ['add', '-A']);
  for (const p of NEVER_COMMIT) gitIn(wt.path, ['reset', '-q', '--', p]);

  const staged = gitIn(wt.path, ['diff', '--cached', '--name-only'], { lines: true });
  if (!staged.length) return skip('nothing_changed');

  // The frontend exists twice — the master at the repo root and the copy the server
  // actually serves — and AGENTS.md makes keeping them identical a hard rule. Do it
  // here so the branch is self-consistent: the diff we report is then exactly the
  // diff that ships, and there is never a follow-up commit that only copies a file.
  const APP = 'fmcns_navigator.html';
  const SERVED = 'queue-server/public/index.html';
  if (staged.includes(APP)) {
    try {
      copyFileSync(join(wt.path, APP), join(wt.path, SERVED));
      gitIn(wt.path, ['add', '--', SERVED]);
    } catch (e) {
      console.log(dim(`  (could not sync the served copy of the app page — ${e.message})`));
    }
  }

  const files = gitIn(wt.path, ['diff', '--cached', '--name-only'], { lines: true });
  const checks = runShipChecks(wt.path, files);

  // A failed check does NOT stop the commit. The work must be preserved and
  // visible either way; what a failure stops is the *publishing*, and that call
  // belongs to the server.
  const subject = String(task.title || 'Queue task').replace(/\s+/g, ' ').trim().slice(0, 72);
  const body = [
    (summary || '').split(/\n\s*\n/)[0].trim().slice(0, 600),
    '',
    `Task-Id: ${task.id}`,
    task.work_prompt_id ? `Prompt-Id: ${task.work_prompt_id}` : null,
    `Ran-On: ${model || 'unknown'}`,
    `Runner: ${RUNNER_ID}`,
  ].filter((l) => l !== null).join('\n');

  // Identity passed explicitly rather than relying on the environment: under
  // launchd there is no login shell, and a missing identity would fail the commit
  // for a reason that has nothing to do with the work.
  const committed = gitIn(wt.path, [
    '-c', 'user.name=QNE queue runner',
    '-c', 'user.email=queue-runner@fmcns.local',
    'commit', '-m', subject, '-m', body,
  ]);
  if (committed === null) return { ...skip('commit_failed'), files_changed: files };

  const head = gitIn(wt.path, ['rev-parse', 'HEAD']);
  const numstat = gitIn(wt.path, ['diff', '--numstat', `${wt.base || `origin/${TRUNK}`}...HEAD`], { lines: true });
  let insertions = 0, deletions = 0;
  for (const line of numstat) {
    const [a, d] = line.split('\t');
    insertions += parseInt(a, 10) || 0;
    deletions += parseInt(d, 10) || 0;
  }

  const okTxt = checks.ok ? green('checks pass') : red('checks FAIL');
  console.log(`  saved ${bold(files.length + ' file(s)')} to ${wt.branch} (+${insertions}/-${deletions}) — ${okTxt}`);
  if (!checks.ok) console.log(red(`    ${shipCheckMessage(checks.checks)?.split('\n')[1] || ''}`));

  return {
    committed: true, reason: null,
    branch: wt.branch, head_sha: head, base_sha: wt.base || null,
    files_changed: files, insertions, deletions,
    checks: checks.checks, checks_ok: checks.ok,
  };
}

// ─── The second opinion ───────────────────────────────────────────────────────
// A queue task writes code with nobody watching and auto-ship publishes it, and
// publishing the trunk IS the deploy. Until this, the only things between "an
// agent wrote it" and "it is live" were three mechanical checks that never read
// the code. So the runner reads it — here, on the Mac, because this is the only
// machine that has the diff AND a Claude subscription.
//
// It runs AFTER the commit, deliberately: the work is safe in git either way, and
// nothing a review says can lose it. What a finding can do is stop the
// *publishing*, and only for the two cases named in codeReviewPass.js — that call
// belongs to the server (reviewRunner.js#judgeTask), which is why this function
// reports facts and decides nothing.
//
// Terminal sessions are untouched by this. Antoine watches those himself; the
// queue is the lane where nobody does (his call, 2026-08-21).

// Sonnet, not haiku. A review that misses the bug is worse than no review, and
// this is the one model call in the whole finish path whose entire value is
// judgement. It runs on the SECOND subscription when there is one, so reviewing
// never eats the quota the queue needs for building.
const REVIEW_MODEL = process.env.REVIEW_MODEL || 'sonnet';
const REVIEW_TIMEOUT_MS = Number(process.env.REVIEW_TIMEOUT_MS || 180_000);

async function runReviewPass({ wt, ship, task }) {
  if (process.env.REVIEW_DISABLED === '1') return null;
  const side = Boolean(SIDE_TOKEN);
  let handedToMain = false;
  try {
    const out = await reviewPass({
      root: wt.path,
      baseSha: ship.base_sha,
      headSha: ship.head_sha,
      files: ship.files_changed,
      task,
      callModel: async (prompt) => {
        const ask = (onSide) => claudeCli.runToolless({
          prompt,
          model: REVIEW_MODEL,
          timeoutMs: REVIEW_TIMEOUT_MS,
          cwd: wt.path,
          env: claudeCli.spawnEnv(onSide ? { CLAUDE_CODE_OAUTH_TOKEN: SIDE_TOKEN } : {}),
        });
        let r = await ask(side);
        // A non-zero exit is a failed call, not an answer — returning its stderr
        // as if it were a review is how "could not start the CLI" would end up
        // parsed as findings.
        if (side && (!r || r.code !== 0)) {
          const why = String(r?.text || r?.error || `exit ${r?.code}`);
          // The second account is now spent to its ceiling rather than handed over
          // early, so the review is one of the calls that will meet that ceiling.
          // A spent window means ask the main account, not lose the review. A near-full
          // window sometimes goes quiet instead of saying so, so a timeout counts too
          // — same reasoning as ai/text.js's claude-side branch.
          const spent = claudeCli.detectLimit(why) || /no response|timed out|timeout/i.test(why);
          if (spent) {
            handedToMain = true;
            r = await ask(false);
          }
        }
        if (!r || r.code !== 0) throw new Error(String(r?.text || r?.error || `exit ${r?.code}`).slice(0, 200));
        return r.text || '';
      },
    });
    if (!out?.ran) {
      console.log(dim(`  review skipped — ${out?.error || 'unavailable'}`));
      return out || null;
    }
    const n = out.findings.length;
    const secTxt = out.security_ran ? ' + security' : '';
    const note = out.blocking
      ? red(`${n} finding(s), HELD BACK`)
      : (n ? `${n} note(s)` : green('nothing to flag'));
    console.log(`  reviewed${secTxt} on ${bold('claude:' + REVIEW_MODEL)}${side && !handedToMain ? dim(' (second account)') : ''}${handedToMain ? dim(' (main account — the second one was spent)') : ''} — ${note}`);
    if (out.error) console.log(dim(`    (${out.error})`));
    return out;
  } catch (e) {
    // Belt to the module's own braces. A review must never be able to strand a
    // finished task, so every failure here is the same as not having run one.
    console.log(dim(`  review skipped — ${e.message}`));
    return null;
  }
}

// ─── Did the ideas he picked actually get built? ──────────────────────────────
// Runs here for the same reason the review does: this is the only machine with both
// the diff and a Claude subscription. Two of its three layers are free — the diff
// grep and the "does the interface name it" check — and only what those cannot settle
// costs one model call for the whole task.
//
// Everything about it is optional. No ideas, no witnesses, no model, no answer: all of
// them end the same way as never having run, because a check that can accuse a task of
// not building something it did build is worse than no check at all.
// The model ladder for the ideas check — second subscription first, main account
// when that window is spent or goes quiet. Kept as its own helper so the leftover
// sweep below runs the EXACT same ladder, not a lookalike.
function ideaCallModel(cwd) {
  return async (prompt) => {
    const ask = (onSide) => claudeCli.runToolless({
      prompt, model: REVIEW_MODEL, timeoutMs: REVIEW_TIMEOUT_MS, cwd,
      env: claudeCli.spawnEnv(onSide ? { CLAUDE_CODE_OAUTH_TOKEN: SIDE_TOKEN } : {}),
    });
    const side = Boolean(SIDE_TOKEN);
    let r = await ask(side);
    if (side && (!r || r.code !== 0)) {
      const why = String(r?.text || r?.error || `exit ${r?.code}`);
      if (claudeCli.detectLimit(why) || /no response|timed out|timeout/i.test(why)) r = await ask(false);
    }
    if (!r || r.code !== 0) throw new Error(String(r?.text || r?.error || `exit ${r?.code}`).slice(0, 200));
    return r.text || '';
  };
}

async function runIdeaLandingPass({ wt, ship, task }) {
  if (process.env.IDEA_CHECK_DISABLED === '1') return null;
  try {
    // api() hands back the raw fetch Response — the body must be read before its
    // JSON means anything. (The first version read `.ideas` straight off the
    // Response, which is always undefined, so this pass silently never ran.)
    const res = await api(`/worker/${task.id}/ideas`, undefined, { method: 'GET' }).catch(() => null);
    const got = res && res.ok ? await res.json().catch(() => null) : null;
    const ideas = got?.ideas || [];
    if (!ideas.length) return null;

    const out = await ideaLandingPass({
      root: wt.path,
      baseSha: ship.base_sha,
      headSha: ship.head_sha,
      files: ship.files_changed,
      ideas,
      callModel: ideaCallModel(wt.path),
    });
    if (!out?.ran) {
      console.log(dim(`  world ideas not checked — ${out?.error || 'unavailable'}`));
      return out || null;
    }
    const half = out.items.filter(i => i.verdict === 'server_only').length;
    const missing = out.items.filter(i => i.verdict === 'not_landed').length;
    const unknown = out.items.filter(i => i.verdict === 'not_checked').length;
    const parts = [];
    if (half) parts.push(yellow(`${half} built with no way to use it`));
    if (missing) parts.push(red(`${missing} not in what was built`));
    if (unknown) parts.push(dim(`${unknown} could not be checked`));
    if (!parts.length) parts.push(green('all of them landed'));
    console.log(`  world ideas (${out.items.length}) — ${parts.join(', ')}${out.model_ran ? dim(' (one model call)') : dim(' (free)')}`);
    return out;
  } catch (e) {
    console.log(dim(`  world ideas not checked — ${e.message}`));
    return null;
  }
}

// ─── Sweeping up the ideas no ship ever answered for ──────────────────────────
// The pass above only sees the task that just finished. An idea whose one model
// check came back empty used to stay unanswered forever unless someone remembered
// scripts/ideas-audit.js --deep by hand. So after each normal ship finishes its OWN
// ideas check, this settles up to TWO oldest tasks still carrying unchecked ideas —
// same three layers, at most one model call per task, exactly as ideas-audit --deep
// does by hand.
//
// The guards, in order of importance:
//   • IDEA_CHECK_DISABLED=1 silences it along with everything else;
//   • it is never awaited by the ship path and swallows every error itself — a sweep
//     failure cannot touch a finished ship;
//   • diffs are built against the MAIN checkout (RUNNER_REPO), not a task worktree —
//     worktrees get tidied away, the main checkout keeps its history;
//   • the range whose own pass just ran is skipped: its leftovers are new answers,
//     not old ones;
//   • if the model does not answer for a range, the rest of the sweep is abandoned
//     quietly — another day will pick it up, and hammering a spent window helps nobody.
const SWEEP_MAX_TASKS = 2;
let _sweepInFlight = false;

async function sweepLeftoverIdeas({ skipRange = null } = {}) {
  if (process.env.IDEA_CHECK_DISABLED === '1') return;
  if (_sweepInFlight) return;
  _sweepInFlight = true;
  try {
    const res = await api('/ideas-landed/unsettled', undefined, { method: 'GET' }).catch(() => null);
    const data = res && res.ok ? await res.json().catch(() => null) : null;
    const ranges = data?.tasks || [];
    let attempted = 0, gaps = 0;
    for (const t of ranges) {
      if (attempted >= SWEEP_MAX_TASKS) break;
      if (skipRange && `${t.base_sha || ''}..${t.head_sha}` === skipRange) continue;
      // A commit this machine does not have is no evidence either way — skip it and
      // leave its ideas for a day when it exists, exactly as ideas-audit does.
      const diff = buildIdeaDiff(RUNNER_REPO, t.base_sha, t.head_sha);
      if (!diff.text) continue;
      const label = String(t.prompt_title || t.head_sha.slice(0, 8)).slice(0, 60);
      const out = await ideaLandingPass({
        root: RUNNER_REPO,
        baseSha: t.base_sha,
        headSha: t.head_sha,
        files: [],
        ideas: t.ideas || [],
        callModel: ideaCallModel(RUNNER_REPO),
      });
      attempted++;
      if (!out?.ran || !out.items?.length) continue;
      const items = out.items.map(i => ({ id: i.id, verdict: i.verdict, note: i.note }));
      await api('/ideas-landed/verdicts', { items }).catch(() => {});
      const half = items.filter(i => i.verdict === 'server_only').length;
      const missing = items.filter(i => i.verdict === 'not_landed').length;
      gaps += half + missing;
      console.log(dim(`  swept older world ideas — ${label}: ${items.map(i => i.verdict).join(', ')}`));
      // Items left undecided carry by:'none' — the model was asked and did not
      // answer. Stop here rather than ask it again for the next range.
      if (out.items.some(i => i.by === 'none')) {
        console.log(dim('  sweep stopped early — the model did not answer; it tries again after the next ship.'));
        break;
      }
    }
    if (attempted && !gaps) console.log(dim('  swept older world ideas — nothing new to flag.'));
  } catch {
    // Deliberately silent: the sweep is an extra, never a dependency. A failed one
    // costs nothing but a retry after the next ship.
  } finally {
    _sweepInFlight = false;
  }
}

// ─── Housekeeping ─────────────────────────────────────────────────────────────
// The task folders pile up: 955MB of them had accumulated by the time anyone
// looked. The server has a GC for this (gitOps.gcWorktrees) but it can never run —
// it needs a git repository, and the container has none, and it only recognises
// UUID-named folders anyway, not the runner's `queue-xxxxxxxx`. So it happens here,
// on the machine that owns the folders.
//
// A folder is only removed once its work is safely on the trunk, or once it is a
// week old. The branch is removed too, but only after a grace period
// (BRANCH_KEEP_DAYS) and only once its commits are reachable from the trunk — at
// which point the name is genuinely redundant and deleting it loses nothing. Keeping
// branches forever was the old rule; it is how 22 of them accumulated by 2026-08-19,
// every one holding work that was already published.
function tidyWorktrees() {
  const root = join(RUNNER_REPO, '.claude', 'worktrees');
  if (!existsSync(root)) return;
  gitIn(RUNNER_REPO, ['worktree', 'prune']);
  gitIn(RUNNER_REPO, ['fetch', 'origin', TRUNK, '--quiet']);

  // Which branches are checked out RIGHT NOW, captured before the loop below removes
  // any folder. Reading this afterwards would be wrong: removing a task's folder makes
  // its branch look unused, so the branch pass could delete a branch that was live when
  // tidying began. Harmless today — this only runs at runner startup, before any task
  // can be in flight — but the ordering is the kind of thing that bites later.
  const checkedOutAtStart = new Set(
    (gitIn(RUNNER_REPO, ['worktree', 'list', '--porcelain'], { lines: true }) || [])
      .filter((l) => l.startsWith('branch refs/heads/'))
      .map((l) => l.slice('branch refs/heads/'.length)),
  );

  let removed = 0;
  for (const line of gitIn(RUNNER_REPO, ['worktree', 'list', '--porcelain'], { lines: true }) || []) {
    if (!line.startsWith('worktree ')) continue;
    const path = line.slice('worktree '.length);
    const name = path.split('/').pop();
    if (!/^queue-[0-9a-f]{8}$/.test(name)) continue;   // never the persistent 'ship' tree, never anything else
    if (gitIn(path, ['status', '--porcelain'])) continue; // uncommitted work — leave it completely alone

    const head = gitIn(path, ['rev-parse', 'HEAD']);
    const merged = head && gitIn(path, ['merge-base', '--is-ancestor', head, `origin/${TRUNK}`]) !== null;
    let old = false;
    try { old = Date.now() - statSync(path).mtimeMs > 7 * 24 * 3600 * 1000; } catch { continue; }
    if (!merged && !old) continue;

    if (gitIn(RUNNER_REPO, ['worktree', 'remove', '--force', path]) !== null) removed++;
  }

  // ─── Backstop pass: clean up any non-queue, non-ship worktrees that have gone stale.
  //    This handles the case where the runner was restarted and a manual oc-* worktree
  //    was left from a prior session. Same guards: skip if dirty, otherwise merge--
  //    ff-only into origin/develop. Only log; never block the runner start.
  for (const line of gitIn(RUNNER_REPO, ['worktree', 'list', '--porcelain'], { lines: true }) || []) {
    if (!line.startsWith('worktree ')) continue;
    const path = line.slice('worktree '.length);
    const name = path.split('/').pop();
    if (/^queue-[0-9a-f]{8}$/.test(name)) continue;     // already handled above
    if (/^ship$/.test(name)) continue;                   // the persistent ship tree
    if (/^oc-[a-z0-9-]+$/.test(name)) continue;         // manual oc worktrees — same guards apply
    if (gitIn(path, ['status', '--porcelain'])) continue; // dirty — leave well enough alone

    const head = gitIn(path, ['rev-parse', 'HEAD']);
    const merged = head && gitIn(path, ['merge-base', '--is-ancestor', head, `origin/${TRUNK}`]) !== null;
    let old = false;
    try { old = Date.now() - statSync(path).mtimeMs > 7 * 24 * 3600 * 1000; } catch { continue; }
    if (!merged && !old) continue;

    if (gitIn(RUNNER_REPO, ['worktree', 'remove', '--force', path]) !== null) removed++;
  }

  // Delete the branch too, once its work is safely on the trunk AND it has had a
  // grace period. Until 2026-08-19 branches were kept forever "just in case", which
  // is how 22 of them accumulated — every one holding work that was already in
  // develop. A published branch is genuinely redundant: its commits are reachable
  // from the trunk, so deleting the name deletes nothing.
  //
  // The grace period is Antoine's call (2 days): long enough to go back and look at
  // how a task did something, short enough that nothing piles up.
  const branches = gitIn(RUNNER_REPO, ['for-each-ref', '--format=%(refname:short) %(committerdate:unix)', 'refs/heads/queue/'], { lines: true }) || [];
  let prunedBranches = 0;
  for (const row of branches) {
    const [name, ts] = row.split(' ');
    if (!name) continue;
    // Never touch a branch that was checked out when tidying started — that is a task
    // in flight (see checkedOutAtStart above for why it is a snapshot).
    if (checkedOutAtStart.has(name)) continue;
    const ageDays = (Date.now() / 1000 - Number(ts || 0)) / 86400;
    if (!(ageDays >= BRANCH_KEEP_DAYS)) continue;
    // Published? Only then is the name redundant.
    if (gitIn(RUNNER_REPO, ['merge-base', '--is-ancestor', name, `origin/${TRUNK}`]) === null) continue;
    if (gitIn(RUNNER_REPO, ['branch', '-D', name]) !== null) prunedBranches++;
  }

  if (removed || prunedBranches) {
    console.log(dim(`  tidied ${removed} finished task folder(s)${prunedBranches ? ` and ${prunedBranches} published branch(es)` : ''}`));
  }
}

// ─── Publishing, on this Mac ──────────────────────────────────────────────────
// The server decides that a finished task should go live but cannot do it: no git
// repository in the container. It parks a job; this claims it and runs the git here.
// Worked only when idle, so publishing never competes with a task for the repo, and
// one at a time — the server also enforces that in the database, which is what
// survives a restart.
//
// GIT_SHIP_DRY_RUN=1 runs everything except the push. Leave it on until the whole
// path has been watched working.
const GIT_SHIP_DRY_RUN = process.env.GIT_SHIP_DRY_RUN === '1';

// ─── What the Room knows, into the repo ───────────────────────────────────────
// Three memories live in the app's database, where no coding agent can see them —
// Claude Code, OpenCode and every task worktree read files, not SQLite:
//
//   - conversations saved with `/note` (knowledge_docs)
//   - raw Room transcripts with at least three user messages (convos + convo_messages)
//   - the facts harvested out of every Room conversation (mind_facts), split into
//     what he is like and the paradigm itself
//   - every Room conversation that meets the junk threshold (>=3 user messages)
//
// The server was supposed to mirror both and genuinely could not: its image has no
// git binary, so all six notes saved between 2026-08-24 and 2026-09-07 pushed
// nothing while the app told Antoine they had landed in his project folder, and the
// memory mirror sat at "Nothing recorded yet" while the app held twenty facts. This
// Mac has the checkout, so this is where it belongs.
//
// ONE commit for all three, because every push to the trunk redeploys the app —
// multiple mirrors on the same timer would mean multiple deploys for one tick's
// worth of news.
//
// Reads the whole set and rewrites the whole mirror every time rather than tracking
// what is new: it costs three requests, and it means anything saved while this
// runner was off is picked up by simply starting it.
// Once an hour, not every five minutes. Each mirror commit is a push to the trunk,
// and every push to the trunk redeploys the app — which means the Room answers HTTP
// 502 for the half-minute the container takes to come back. On a long night of
// talking that was twenty-one restarts under him (2026-10-07). Nothing here is
// urgent: the notes and the memory are already safe in the database, and the repo
// copy only has to be there for the next coding session.
const NOTE_MIRROR_MS = 60 * 60_000;
let lastNoteMirrorAt = 0;
async function mirrorToRepo() {
  if (Date.now() - lastNoteMirrorAt < NOTE_MIRROR_MS) return;
  lastNoteMirrorAt = Date.now();

  const files = [];
  const said = [];
  const pruneDirs = [];

  let notes = null;
  try {
    const r = await apiRoot('/convos/notes?full=1');
    if (r.ok) notes = (await r.json()).notes;
  } catch { /* leave notes alone this tick */ }

  // An empty list is never acted on. It is what a broken query, a half-migrated
  // DB or a wrong environment also looks like, and mirroring it would prune every
  // note out of the repo on the strength of a bad answer. Same reasoning for the
  // transcripts and facts below — an unanswered query must never be read as "he
  // deleted everything".
  const haveNotes = Array.isArray(notes) && notes.length > 0;
  if (haveNotes) {
    files.push(...noteFiles(notes.map((n) => ({
      title: n.doc_title || `Note: ${n.title}`,
      content: n.content,
      updated_at: n.updated_at,
    }))));
    pruneDirs.push(NOTES_REPO_PATH);
    said.push(`${notes.length} saved conversation(s)`);
  }

  let convos = null;
  try {
    const r = await apiRoot('/convos/transcripts');
    if (r.ok) convos = (await r.json()).convos;
  } catch { /* leave transcripts alone this tick */ }
  const haveConvos = Array.isArray(convos) && convos.length > 0;
  if (haveConvos) {
    files.push(...convoFiles(convos));
    said.push(`${convos.length} conversation(s)`);
    pruneDirs.push(CONVOS_REPO_PATH);
  }

  let facts = null;
  try {
    const r = await apiRoot('/mind');
    if (r.ok) facts = (await r.json()).facts;
  } catch { /* leave the memory alone this tick */ }
  if (Array.isArray(facts) && facts.length) {
    files.push(...mindFiles(facts));
    pushGeminiDoc(facts).catch(() => {});
    const vision = facts.filter((f) => f.kind === 'vision').length;
    said.push(`${facts.length} remembered fact(s)${vision ? `, ${vision} of them the paradigm` : ''}`);
    // Memory mirror has fixed filenames (mind.md, vision-from-the-room.md) — no pruning needed.
  }

  if (!files.length) return;

  const out = commitFilesToTrunk({
    repo: RUNNER_REPO,
    trunk: TRUNK,
    files,
    // Prune only directories whose source answered non-empty this tick. An empty
    // or failed answer must never prune — a broken query looks exactly like "he
    // deleted everything". This replaces the old single pruneDir.
    pruneDirs: pruneDirs.length ? pruneDirs : null,
    message: 'mirror: what the Room knows',
    dryRun: GIT_SHIP_DRY_RUN,
    log: (m) => console.log(dim(`    ${m}`)),
  });
  if (out.changed) console.log(`  ${bold('mirror')} ${said.join(' and ')} now in the repo`);
  else if (!out.ok) console.log(dim(`  mirror: ${out.error}`));
}

// ─── Core-paradigm additions, into the hand-curated doc ───────────────────────
// A Room "Core paradigm" save (mind.js#saveRemembered) is Antoine's direct
// instruction to publish — no second review gate. It writes a `core_publications`
// row; this appends it to data-seed/docs/fractal_operational_core.md and pushes,
// then acknowledges the row so a restarted runner never repeats the append.
//
// The append is built INSIDE commitFilesToTrunk's `buildFiles` hook, which runs
// only after the mirror worktree has fetched and reset to `origin/develop` — so
// it reads the doc's actual current trunk content, never a copy that a concurrent
// hand-edit to the same file could have already moved past. Each addition carries
// a hidden `core_pub:<id>` marker: if a previous run pushed the append but died
// before acknowledging it (network drop right after the push), this recognises
// the marker is already on the trunk and only acknowledges — it never appends the
// same addition twice.
const CORE_DOC_PATH = 'queue-server/data-seed/docs/fractal_operational_core.md';
async function publishCoreAdditions() {
  let pending = null;
  try {
    const r = await apiRoot('/mind/core-publications/pending');
    if (r.ok) pending = (await r.json()).publications;
  } catch { return; }
  if (!Array.isArray(pending) || !pending.length) return;

  const out = commitFilesToTrunk({
    repo: RUNNER_REPO,
    trunk: TRUNK,
    buildFiles: (wt) => {
      const full = join(wt, CORE_DOC_PATH);
      let current = '';
      try { current = readFileSync(full, 'utf8'); } catch { /* nothing written yet is not expected, but never fatal */ }
      let next = current;
      for (const row of pending) {
        const marker = `<!-- core_pub:${row.id} -->`;
        if (next.includes(marker)) continue;
        next = `${next.replace(/\s*$/, '')}\n\n${marker}\n${row.addition}\n`;
      }
      return next === current ? [] : [{ path: CORE_DOC_PATH, content: next }];
    },
    message: `core: ${pending.length} addition(s) from the Room`,
    dryRun: GIT_SHIP_DRY_RUN,
    log: (m) => console.log(dim(`    ${m}`)),
  });
  if (!out.ok) { console.log(dim(`  core publish: ${out.error}`)); return; }
  if (out.dry) { console.log(dim('  core publish: dry run — not acknowledging')); return; }

  // Ack every row whose marker is now confirmed on the trunk — covers both a fresh
  // append (out.changed) and a retry where the push landed last time but the ack
  // never arrived (out.changed === false, markers already present in the doc).
  const wt = shipTree(RUNNER_REPO, TRUNK, 'mirror');
  const sha = out.sha || (wt ? gitIn(wt, ['rev-parse', 'HEAD']) : null);
  for (const row of pending) {
    try { await apiRoot(`/mind/core-publications/${row.id}/ack`, { method: 'POST', body: { commitSha: sha } }); } catch { /* retried next tick */ }
  }
  if (out.changed) console.log(`  ${bold('core')} ${pending.length} addition(s) published to the paradigm doc`);
}

async function runGitJobs() {
  let r;
  try { r = await api('/worker/git/claim', {}); } catch { return; }
  if (!r.ok) return;
  const body = await r.json();
  if (body.none || !body.job) return;
  const job = body.job;

  const label = job.kind === 'undo' ? 'putting back' : 'publishing';
  console.log(`  ${bold(label)} ${job.branch || job.merge_commit?.slice(0, 8) || job.id}${GIT_SHIP_DRY_RUN ? dim(' (dry run — nothing will be pushed)') : ''}`);

  // Proof of life: without it a slow push looks like a dead runner and the job gets
  // handed to someone else half-way through.
  const beat = setInterval(() => { api(`/worker/git/${job.id}/heartbeat`, {}).catch(() => {}); }, 10_000);

  let out;
  try {
    const opts = { repo: RUNNER_REPO, trunk: TRUNK, dryRun: GIT_SHIP_DRY_RUN, log: (m) => console.log(dim(`    ${m}`)) };
    out = job.kind === 'undo' ? undoJob(job, opts) : shipJob(job, opts);
  } catch (e) {
    out = { ok: false, error: 'crashed', detail: e.message };
  } finally {
    clearInterval(beat);
  }

  try { await api(`/worker/git/${job.id}/result`, out); } catch { /* the stale sweep re-offers it */ }

  if (out.ok) {
    console.log(`  ${green(job.kind === 'undo' ? '✓ put back' : '✓ live')}${out.merge_commit ? dim(' — ' + out.merge_commit.slice(0, 8)) : ''}`);
    const subject = job.commit_subject || job.branch || 'the change';
    await slackNotify(job.kind === 'undo'
      ? `↩️ *Put back* — the app is back to how it was before that task.\n_<${APP_URL}|open the queue>_`
      : `🚀 *Live in the app* — ${subject}\n_<${APP_URL}|open the queue>_`);
    desktopNotify(job.kind === 'undo'
      ? { head: 'Put back', body: 'The app is back to how it was before that task.' }
      : { head: 'Live in the app', body: subject });
  } else if (out.error !== 'dry_run') {
    // This used to be a terminal line and nothing else, which is the "Task done,
    // then silence" case: the agent finished, the work committed, publishing failed,
    // and the only record was a colour code in a log nobody was watching.
    console.log(`  ${red('✗ not published')} — ${out.error}${out.detail ? dim(' (' + out.detail + ')') : ''}`);
    const what = job.commit_subject || job.branch || 'a finished task';
    const why = `${out.error}${out.detail ? ` (${out.detail})` : ''}`;
    await slackNotify(`⚠️ *Not published* — ${what} — ${why}\n_The work is committed but not in the app. Open the queue and publish it._ · <${APP_URL}|open the queue>`);
    desktopNotify({ head: 'Not published', body: `${what} — ${why}. The work is committed but not in the app.` });
  }
}

// ─── Catching up cards that lied ───────────────────────────────────────────────
// A card can say "not live yet" when the work is actually live: the ship-job lane
// above is the only path that ever tells the app it published, and work reaches
// the trunk other ways too — landed by hand from a terminal, or a push that
// actually went through right before the runner or the network died, so the
// result never made it back. Nothing else ever re-checks those cards, so once
// stale they stay stale forever. This only observes: it never merges, pushes, or
// writes to the tree, and it only runs when idle, so it never competes with a
// task or a real ship for the repo.
const STRANDED_SWEEP_MS = 5 * 60_000;
let lastStrandedSweepAt = 0;

async function runStrandedSweep() {
  if (Date.now() - lastStrandedSweepAt < STRANDED_SWEEP_MS) return;
  lastStrandedSweepAt = Date.now();

  let r;
  try { r = await api('/worker/git/stranded', undefined, { method: 'GET' }); } catch { return; }
  if (!r.ok) return;
  const { reviews } = await r.json();
  if (!Array.isArray(reviews) || !reviews.length) return; // the normal case — no git at all

  const wt = shipTree(RUNNER_REPO, TRUNK);
  if (!wt || !fetchTrunk(RUNNER_REPO, wt, TRUNK)) return;

  for (const { review_id, head_sha } of reviews) {
    let found;
    try { found = alreadyOnTrunk({ head_sha, review_id }, { repo: RUNNER_REPO, trunk: TRUNK }); } catch { continue; }
    if (!found.live) continue;
    console.log(`  ${green('✓ already live')} ${review_id.slice(0, 8)} — record was behind git`);
    try { await api('/worker/git/reconcile', { review_id, merge_commit: found.merge_commit }); } catch { /* try again next sweep */ }
  }
}

// ─── One runner at a time ─────────────────────────────────────────────────────
// Two runners on the same queue is not a data-corruption problem — the server's
// claim is a guarded `UPDATE … WHERE status='approved'`, so a task can only ever
// be won once. It is a DIAGNOSIS problem, and an expensive one: both runners
// push quota readings for the same subscription bank, both race for helper_jobs,
// and the older process keeps running whatever code it was started with — so a
// fix you just made looks like it did nothing. This machine was found in exactly
// that state (two runners, the older one on pre-fix code). Refuse to be the
// second one. RUNNER_ALLOW_MULTI=1 opts out deliberately.
const LOCK_FILE = process.env.RUNNER_LOCK_FILE || join(homedir(), '.fmcns-queue-runner.pid');

// EPERM means the pid exists but belongs to someone else — still alive.
function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function claimSingleInstance() {
  if (process.env.RUNNER_ALLOW_MULTI === '1') return;
  let prev = 0;
  try { prev = Number(String(readFileSync(LOCK_FILE, 'utf8')).trim()); } catch { /* no lock yet */ }
  if (prev && prev !== process.pid && processAlive(prev)) {
    console.error(red(`A queue runner is already working this queue (pid ${prev}).`));
    console.error(dim(`  Running two of them means the older one may be on stale code.`));
    console.error(dim(`  Stop that one first:   kill ${prev}`));
    console.error(dim(`  Or, deliberately:      RUNNER_ALLOW_MULTI=1 npm run runner`));
    process.exit(1);
  }
  try { writeFileSync(LOCK_FILE, String(process.pid)); } catch { /* not worth failing over */ }
}

// Only ever remove OUR lock — never a live runner's.
function releaseSingleInstance() {
  try {
    if (Number(String(readFileSync(LOCK_FILE, 'utf8')).trim()) === process.pid) unlinkSync(LOCK_FILE);
  } catch { /* already gone */ }
}

// ─── Say when the runner starts and stops ─────────────────────────────────────
// A dead runner used to be completely silent: tasks simply stopped moving, and
// the only hint was one line in a tab you might not have open. Since this
// process is the single point of failure for the whole Dispatch Queue, it
// announces its own life on the same Slack DM that reports finished tasks — so
// "the queue is not running" arrives, instead of being discovered hours later.
let stopNotified = false;

async function notifyStarted() {
  await slackNotify(`▶️ *Queue runner started* — \`${RUNNER_ID}\` on ${hostname()}\n_watching ${QUEUE_URL} · tasks will run again_`);
}

async function notifyStopped(why) {
  if (stopNotified) return;
  stopNotified = true;
  await slackNotify(`🛑 *Queue runner stopped* — ${why}\n_Nothing in the Dispatch Queue will run until it is started again._`);
  // Worth a banner: a stopped runner is the one failure where nothing else will
  // ever notify, because nothing else runs.
  desktopNotify({ head: 'Queue runner stopped', body: `${why}. Nothing will run until it is started again.` });
}

// ─── Main loop ────────────────────────────────────────────────────────────────
let stopping = false;
process.on('SIGINT', () => { console.log(yellow('\nStopping after this task…')); stopping = true; });
// launchd stops a job with SIGTERM and does not wait long, so the ping goes out
// here rather than after the loop unwinds.
process.on('SIGTERM', () => {
  console.log(yellow('\nSIGTERM — stopping after this task…'));
  stopping = true;
  notifyStopped('it was asked to stop (SIGTERM)').catch(() => {});
});
process.on('exit', releaseSingleInstance);

// ─── Running several tasks at once ───────────────────────────────────────────
// The same env var that sizes the server's writer pool (services/taskRunner.js)
// also sizes THIS runner's pool: two separate processes, one number in concept.
// Effective concurrency is the smaller of the two — the server only hands out
// as many tasks as its cap allows and this runner only starts as many as its
// pool allows — so a mismatch between the two is harmless and the tighter one
// just wins. Default 2 here, so the pool is what actually opens up when
// Antoine raises the server's cap (the server keeps its own default of 1).
const WRITER_POOL = Math.max(1, Number(process.env.MAX_CONCURRENT_WRITERS || 2));
// task-id → the in-flight promise of its whole run. A claimed task counts as a
// slot from the moment it is claimed until its run settles, which is what keeps
// the pool from ever holding more than WRITER_POOL tasks at once.
const taskPool = new Map();
// Question-mode tasks share the main checkout as their working directory (no
// worktree — see runTask), so two of them running at the same instant would
// step on each other's files. One at a time among themselves, enforced HERE
// rather than only trusted from the server's MAX_PARALLEL_QUESTIONS setting.
// Writers are unaffected: each already has its own isolated folder.
let questionRuns = 0;

// Wait until no question task is running, then take the slot.
async function waitForQuestionTurn() {
  while (questionRuns > 0) {
    const pending = [...taskPool.values()];
    // Whichever in-flight task ends first will free the slot (the running
    // question is always among them); the 250ms tick stops a hot spin when
    // nothing has settled yet.
    if (pending.length) await Promise.race(pending).catch(() => {});
    await new Promise((s) => setTimeout(s, 250));
  }
}

// Run one claimed task to completion, booking and releasing its pool slot.
// runTask handles almost all of its own endings itself; this catches the one
// crash that escapes it and reports it exactly as the serial loop used to.
function runClaimedTask(task) {
  const isQuestion = task.mode === 'question';
  const run = (async () => {
    if (isQuestion) await waitForQuestionTurn();
    if (isQuestion) questionRuns++;
    try {
      await runTask(task);
    } catch (e) {
      console.error('  Task failed unexpectedly —', e.message);
      try {
        await api(`/worker/${task.id}/result`, { status: 'blocked', result: `The runner hit an error: ${e.message}`, blocked_reason: 'crashed' });
      } catch { /* the stale-claim reaper will free it */ }
      // A crash here is the one ending with no report to read, so the notice is the
      // only thing that will ever mention it.
      await notifyEnding({ task, status: 'blocked', engine: 'the runner itself',
        startedAt: Date.now(), cost: 0, reason: 'crashed', why: e.message });
    } finally {
      if (isQuestion) questionRuns--;
    }
  })();
  const tracked = run.finally(() => {
    taskPool.delete(task.id);
    // The moment a task ends is exactly when the terminal should show the
    // queue's new state; throttled inside printSnapshot for everything else.
    printSnapshot({ force: true }).catch(() => {});
  });
  taskPool.set(task.id, tracked);
  return tracked;
}

// One claim round-trip: report usage/models, ask for a task. Returns the task
// or null. `side_account` tells the server whether the SECOND Claude
// subscription is reachable at all. Only this Mac has that token (never Railway
// — see the rule in AGENT_MEMORY.md), so the server cannot answer the question
// itself: without this it read its own empty env and reported the second account
// as unavailable, which greyed "Claude (2nd)" out of the Room's model picker
// even though the lane works perfectly through this runner.
async function claimOne() {
  let claimed = null;
  try {
    // getClaudeUsage() caches for 60s, so sending it on every poll costs one real
    // read per minute — that's what keeps the app's usage bar truthful now that
    // Claude runs here rather than in the container.
    const usage = await usageForReport();
    const opencodeModels = await opencodeModelsForReport();
    const r = await api('/worker/claim', { runner_id: RUNNER_ID, usage, side_account: !!SIDE_TOKEN, opencode_models: opencodeModels });
    if (r.ok) {
      const body = await r.json();
      claimed = body.none ? null : body.task;
    } else if (r.status === 409) {
      console.error('The server is not in local-execution mode (EXECUTION_MODE=local). Nothing to do.');
      await new Promise((s) => setTimeout(s, 30_000));
    }
  } catch (e) {
    // Timestamped because this file has no rotation: without the time, a failure
    // from hours ago reads as one happening right now. It did exactly that today.
    console.error(`[${new Date().toISOString().slice(0, 19).replace('T', ' ')}] Queue unreachable —`, e.message);
  }
  return claimed;
}

// Publishing and housekeeping on their own small clock. Under a full pool the
// loop is rarely "idle", so without this a finished task would wait for the
// whole pool to drain before its work shipped; this way it goes live within
// seconds. The idle branch still calls the same helper — redundant-but-harmless
// when genuinely idle, and keeps the old "idle does everything" shape.
const HOUSEKEEPING_MS = Number(process.env.RUNNER_HOUSEKEEPING_MS || 5_000);
let housekeepingRunning = false;
async function runHousekeeping() {
  if (housekeepingRunning) return;
  housekeepingRunning = true;
  try {
    // Publishing first: a finished task sitting unpublished matters more than
    // anything else, and a git job is seconds long.
    try { await runGitJobs(); } catch (e) { console.error('Publishing step failed —', e.message); }
    try { await runStrandedSweep(); } catch (e) { console.error('Stranded-review sweep failed —', e.message); }
    try { await mirrorToRepo(); } catch (e) { console.error('Room mirror failed —', e.message); }
    try { await publishCoreAdditions(); } catch (e) { console.error('Core publish failed —', e.message); }
  } finally {
    housekeepingRunning = false;
  }
}
function startHousekeepingLane() {
  const timer = setInterval(() => { runHousekeeping().catch(() => {}); }, HOUSEKEEPING_MS);
  timer.unref(); // the main loop keeps the process alive; this is never the reason it stays up
}

async function main() {
  claimSingleInstance();
  rule();
  console.log(bold('  Queue runner'));
  console.log(dim(`  queue : ${QUEUE_URL}`));
  console.log(dim(`  repo  : ${RUNNER_REPO}`));
  console.log(dim(`  models: Claude (queue's priority lane) → OpenCode Go → free. Give-up time on a bad model: ${Math.round(FIRST_OUTPUT_MS / 1000)}s.`));
  console.log(dim(`  money : nothing bills per token — subscriptions only (ALLOW_METERED_API=1 would permit real spending). Paid OpenCode Go lane: ${GO_LANE_ENABLED ? 'on (OPENCODE_GO=0 turns it off)' : 'off'}.`));
  console.log(dim(`  claude: ${CLAUDE_LANE_ENABLED ? `on — held back at ${CLAUDE_SESSION_RESERVE_PCT}% of the 5h window / ${CLAUDE_WEEK_RESERVE_PCT}% of the week (${CLAUDE_DEEP_WEEK_RESERVE_PCT}% for deep work)` : 'off (CLAUDE_QUEUE=0)'}`));
  console.log(dim(`  second account: ${SIDE_TOKEN ? `on — gated on its OWN quota (${CLAUDE_SIDE_RESERVE_PCT}% of the 5h window / ${CLAUDE_SIDE_WEEK_RESERVE_PCT}% of the week), then the main account takes over` : 'no token (CLAUDE_SIDE_OAUTH_TOKEN unset) — everything runs on the main account'}`));
  console.log(dim(`  capacity: up to ${WRITER_POOL} task(s) at once (MAX_CONCURRENT_WRITERS), question tasks one at a time`));
  rule();
  console.log(dim('Waiting for tasks… (Ctrl-C to stop)\n'));
  try { tidyWorktrees(); } catch (e) { console.log(dim(`  (could not tidy old task folders — ${e.message})`)); }
  startHelperLane();
  startHousekeepingLane();
  await notifyStarted();
  await printSnapshot({ force: true });

  while (!stopping) {
    let claimed = null;
    if (taskPool.size < WRITER_POOL) claimed = await claimOne();

    if (claimed) {
      // Start it and keep going — the pool, not this loop, bounds how many run.
      // A claimed question task books its slot immediately; if another question
      // is already running it waits its turn inside runClaimedTask.
      runClaimedTask(claimed);
      continue;
    }

    if (taskPool.size === 0) {
      // Genuinely idle: housekeeping, the helper lane (a server-side step is
      // stalled waiting on it), a snapshot, and a quiet wait before asking the
      // queue again.
      await runHousekeeping();
      if (helperInFlight < HELPER_CONCURRENCY) {
        helperInFlight++;
        try { await runHelperJobs(); } catch (e) { console.error('Helper job failed —', e.message); }
        finally { helperInFlight--; }
      }
      await printSnapshot();
      await new Promise((s) => setTimeout(s, POLL_IDLE_MS));
      continue;
    }

    // The pool is busy. Wait on whichever in-flight task finishes first — a
    // freed slot gets filled as soon as it opens instead of on a fixed poll.
    // Task completions wake the race immediately; the sleep only spaces out
    // claim polls of an empty queue so they don't run at hot-spin speed.
    await Promise.race([...taskPool.values()]).catch(() => {});
    await printSnapshot();
    await new Promise((s) => setTimeout(s, 2_000));
  }
  console.log('Runner stopped.');
  await notifyStopped('it was stopped by hand');
}

// Only start the runner when this file is the program being run. Importing it
// (the ship self-test does) must not spin up a second runner against the live
// queue — which the single-instance lock would refuse anyway, noisily.
const runDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (runDirectly) {
  main().catch(async (e) => {
    console.error(e);
    await notifyStopped(`it crashed — ${e.message}`);
    process.exit(1);
  });
}

// Exported for the self-test only (scripts/ship-selftest.js).
export { commitWork, makeWorktree, tidyWorktrees, TRUNK, BRANCH_KEEP_DAYS };

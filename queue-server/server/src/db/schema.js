// Database schema for the QNE work queue (ported from the Orisha "Travaux" spec, §4/§10).
// Additive + idempotent: CREATE TABLE IF NOT EXISTS, ALTER TABLE wrapped in try/catch, run on
// every boot. Safe to call repeatedly.
//
// Uses Node's built-in `node:sqlite` (stable-ish since Node 22.5, still flagged experimental)
// instead of better-sqlite3 — same synchronous API shape, but no native addon to compile, which
// makes both this sandbox and Railway's build step far more reliable. Swap to Postgres later if
// QNE ever needs multi-instance or a Railway volume turns out to be a hassle (see README).
//
// Seam vs. the original spec: DB_PATH is env-configurable (§10.1) instead of a hard-coded path.

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

// Falls back to the Railway volume mount (auto-injected whenever a volume is attached)
// before process.cwd(), so the DB lands on durable storage even if DB_PATH is never set —
// process.cwd() alone sits in the container's ephemeral filesystem and does get wiped on
// every redeploy on Railway's free tier.
//
// But "durable" is not the same as "the right file". With a volume at /data and DB_PATH
// unset, this resolves to /data/data/queue.db — durable, and a DIFFERENT, EMPTY database
// from the /data/queue.db production actually uses. That double-nesting is why the app
// once looked wiped when nothing had been lost (2026-08-18). So DB_PATH is load-bearing
// in production; see queue-server/README.md.
export const DB_PATH = process.env.DB_PATH || path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH || process.cwd(), 'data', 'queue.db');

// One-time compaction, asked for by a marker file next to the database
// (2026-12-12: 51,046 stale rows were deleted but SQLite keeps a file's size, and
// the 500 MB volume read 98% full). Runs before anything else opens the file, so
// nothing writes during the swap. The copy is built and checked on the
// container's scratch disk first; the old file is only replaced once the copy
// holds the same messages. A backup of the copy is kept on the Mac.
function compactIfAsked() {
  const marker = DB_PATH + '.compact-now';
  if (!fs.existsSync(marker) || !fs.existsSync(DB_PATH)) return;
  const tmp = path.join(os.tmpdir(), 'qne-compact-' + Date.now() + '.db');
  try {
    const old = new DatabaseSync(DB_PATH);
    old.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const count = old.prepare('SELECT count(*) n FROM convo_messages').get().n;
    old.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    old.close();
    const fresh = new DatabaseSync(tmp, { readOnly: true });
    const ok = fresh.prepare('PRAGMA quick_check').get().quick_check === 'ok'
      && fresh.prepare('SELECT count(*) n FROM convo_messages').get().n === count;
    fresh.close();
    if (!ok) { console.error('[compact] copy failed its check — the database was left as it was'); return; }
    const before = fs.statSync(DB_PATH).size;
    for (const f of [DB_PATH + '-wal', DB_PATH + '-shm']) { try { fs.unlinkSync(f); } catch {} }
    fs.unlinkSync(DB_PATH);
    fs.copyFileSync(tmp, DB_PATH);
    console.log(`[compact] database ${(before / 1e6).toFixed(0)} MB → ${(fs.statSync(DB_PATH).size / 1e6).toFixed(0)} MB`);
  } catch (e) {
    console.error('[compact] failed:', e?.message || e);
  } finally {
    try { fs.unlinkSync(marker); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
  }
}

export function openDb() {
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  compactIfAsked();
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL');
  initSchema(db);
  initOntologySchema(db);
  initChatSchema(db);
  initKnowledgeSchema(db);
  initDocExtractionSchema(db);
  initBooksSchema(db);
  initArchitectureSchema(db);
  initTagLensSchema(db);
  initTagPatternSchema(db);
  initBookDetailSchema(db);
  initDiscoverySchema(db);
  initConversationsSchema(db);
  initRecommendationsSchema(db);
  initMindSchema(db);
  initFilmEnrichmentSchema(db);
  initBoardSchema(db);
  return db;
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  db.prepare(`INSERT OR IGNORE INTO users (id, name) VALUES ('antoine', 'Antoine')`).run();

  db.exec(`
    CREATE TABLE IF NOT EXISTS work_prompts (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued'
        CHECK(status IN ('queued','running','done','blocked','paused','cancelled')),
      position REAL NOT NULL DEFAULT 0,
      same_context INTEGER NOT NULL DEFAULT 0,
      mode TEXT NOT NULL DEFAULT 'implement' CHECK(mode IN ('implement','question')),
      preset TEXT NOT NULL DEFAULT 'standard',
      agent_task_id TEXT,
      session_id TEXT,
      suggestion_id TEXT,
      created_by TEXT REFERENCES users(id),
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      started_at TEXT,
      completed_at TEXT,
      retry_of_prompt_id TEXT REFERENCES work_prompts(id),
      deleted_at TEXT
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_work_prompts_status ON work_prompts(status, position)`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_work_prompts_retry_of ON work_prompts(retry_of_prompt_id)`); } catch {}
  // component_id is the join between a task and the piece of architecture it
  // belongs to. It had no index despite being read on every ranked-next-steps
  // call, every component history view and every "never worked on" signal.
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_work_prompts_component ON work_prompts(component_id)`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN title_auto INTEGER NOT NULL DEFAULT 0`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN pending_question TEXT`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN stop_after INTEGER NOT NULL DEFAULT 0`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN space TEXT NOT NULL DEFAULT 'fmcns'`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN component_id TEXT`); } catch {}
  // Credit-saving: counts how many times this task's session has been continued
  // (reply/steer) without a fresh start. Each continuation both resumed the CLI
  // session (which already carries the full transcript) AND re-sent the whole
  // thread as prompt text, so cost grew with every reply, compounding the longer a
  // conversation went on. Past a threshold the chain auto-resets to a fresh session
  // with a short recap instead of unbounded growth (see promptQueue.js).
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN context_turns INTEGER NOT NULL DEFAULT 0`); } catch {}
  // Cost policy (modelPolicy.js): when preset='auto', the concrete tier the judge picked,
  // remembered here so replies/retries reuse the decision instead of re-judging every turn.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN resolved_preset TEXT`); } catch {}
  // Per-run cost visibility, read out of the CLI's own stream-json result line
  // (taskRunner.js extractUsage()) — nothing computed, just surfaced.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN cost_usd REAL`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN tokens_in INTEGER`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN tokens_out INTEGER`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN run_model TEXT`); } catch {}
  // Execution provider ('claude-code' | 'opencode') — which CLI actually runs this
  // prompt. Defaults to claude-code so every pre-existing row keeps behaving exactly
  // as before (a missing value IS claude-code). provider_model is the concrete
  // OpenCode model id (e.g. 'opencode/deepseek-v4-flash-free') the user picked for
  // this task; ignored for claude-code rows.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN provider TEXT NOT NULL DEFAULT 'claude-code'`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN provider_model TEXT`); } catch {}
  // OpenCode's own session id, for `opencode run --session` continuation. Separate
  // from session_id (Claude's) because the two CLIs have incompatible session
  // stores — a session is only ever resumable by the provider that created it.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN opencode_session_id TEXT`); } catch {}
  // Codex threads resume with their own id and cannot be handed to either other
  // CLI, so they need a column of their own for the same reason opencode did.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN codex_session_id TEXT`); } catch {}
  // Agent roster link (plan Part 1): which agent this prompt is assigned to.
  // NULL → the runner falls back to 'dev1'. ALTER, not in the CREATE, so
  // pre-existing rows get NULL and behave exactly as before. The REFERENCES is
  // validated by node:sqlite (FKs on by default): an unknown agent key is
  // rejected at insert time rather than silently dispatching to dev1.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN agent_key TEXT REFERENCES agents(key)`); } catch {}
  // Explicit continuation link (plan 2d): the prompt row this one chains onto
  // ("Continuer : ⟨titre⟩" dropdown). Replaces the positional same_context
  // inference, which breaks under parallelism — with several agents interleaved,
  // "the previous row in this space" is somebody else's task. NULL = fresh
  // session (the backfill value for every existing row).
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN parent_prompt_id TEXT REFERENCES work_prompts(id)`); } catch {}
  // Group umbrella: one row owns several ordinary tasks, each still run one at a time.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN is_group INTEGER NOT NULL DEFAULT 0`); } catch {}
  // Plan-first queue (plan "plan-first-queue-and-idea-composition", Part A): every
  // implement-mode task is auto-drafted into an unambiguous brief before it runs.
  // raw_prompt keeps what was actually submitted (for the "Originally submitted"
  // toggle); plan_source lets a future caller that already produced a deliberated
  // plan (e.g. a finished conversation handoff) opt out with 'skip' instead of
  // paying for a redundant second drafting pass. plan_pending is a plain flag, not
  // a new status value — status stays 'queued'/'paused' as set at creation time,
  // and advanceQueue()'s queued-selection queries skip rows still drafting, the
  // same pattern already used for resume_after. This avoids touching the
  // work_prompts.status CHECK constraint, which SQLite cannot ALTER in place.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN raw_prompt TEXT`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN plan_source TEXT DEFAULT 'auto'`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN plan_pending INTEGER NOT NULL DEFAULT 0`); } catch {}
  // Link a Dispatch Queue task back to the conversation that produced it (Idea Studio
  // handoff — see plans/universal-conversations-core-architecture.md §7).
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN convo_id TEXT`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN seen_at TEXT`); } catch {}
  // Why a task blocked, in one word: no_engine | quota | timeout | nothing_changed |
  // crashed | lost. Added 2026-08-23 after a task blocked on spent quota, told nobody,
  // and read exactly like a task that had run and failed. The two need opposite
  // reactions — one retries itself, the other needs a person — so the cause is stored
  // rather than left to be inferred from the report text.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN blocked_reason TEXT`); } catch {}
  // Purpose summary for the task detail: 3-5 plain-language bullets on what the
  // task is FOR. Generated lazily on first open (one free-model call), then
  // cached here so revisits cost nothing (see routes/queue.js summarize).
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN summary TEXT`); } catch {}
  // Separate from `summary` above: that one is the detail panel's 3-5 bullets, far
  // too long for a row. This is the single line the closed card shows — what the
  // task will do, or once it is finished, what it changed.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN summary_line TEXT`); } catch {}
  // Inspiration step: every implement-mode task gets a background pass that looks
  // at the world before its plan is written (open projects, closed products, bold
  // ideas — see codeDiscovery.js runInspiration). State machine: 'off' (question
  // mode / legacy rows) -> 'pending' (search running) -> 'ready' (report done,
  // nothing applied yet) | 'failed' (search failed, retry offered) | 'applied'
  // (picks applied and the plan re-drafted). The report itself lives in
  // discovery_reports (source='prompt', source_id=<prompt id>); these columns
  // only hold the pointer, the applied picks and the error text.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN inspire_state TEXT NOT NULL DEFAULT 'off'`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN inspire_report_id TEXT`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN inspire_picks_json TEXT NOT NULL DEFAULT '[]'`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN inspire_error TEXT`); } catch {}
  // Ticks not yet applied to the plan — kept separate from inspire_picks_json
  // (which only holds picks that were actually applied) so a selection made
  // before pressing "Apply" survives a page reload or coming back later.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN inspire_sel_json TEXT NOT NULL DEFAULT '[]'`); } catch {}
  // Quick check between world-look and plan draft: one cheap pass that filters
  // the report's picks (removed + one-line reasons), clusters substitutes into
  // groups with an automatic best-per-group recommendation, and — rarely —
  // asks the owner one question when the answer changes what gets built. JSON:
  // { removed:[], groups:[], recommended:[], question:{question,options}|null }.
  // NULL = no review (legacy reports, or the check failed — full report used).
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN inspire_review_json TEXT`); } catch {}
  // Killed-task retry continuation (plan "auto-ship" item 1): when a run dies
  // before finishing — container OOM kill (exit 137) or a deploy interrupting the
  // server — the prompt is re-queued with these holding the KILLED RUN's own
  // workspace (worktree + branch) and session (session_id / opencode_session_id,
  // already stored by finishPrompt). The retry then resumes that exact workspace
  // and conversation instead of starting a fresh tree from the trunk, so the
  // task's half-done files are still there when it continues. Cleared once
  // dispatched; NULL = no retry context pending.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN retry_worktree_path TEXT`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN retry_branch TEXT`); } catch {}
  // A retry is a new attempt, never a status rewrite of the stopped attempt. This
  // link keeps both cards visible and lets the Flow show their relationship.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN retry_of_prompt_id TEXT REFERENCES work_prompts(id)`); } catch {}
  // This sits after the additive migration so it is also created on databases
  // that predate retry_of_prompt_id (the earlier index attempt is harmless there).
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_work_prompts_retry_of ON work_prompts(retry_of_prompt_id)`); } catch {}
  // Task tier (free-only plan): 'mini' (tiny tweaks — instant mini-plan, no
  // world-look, fastest free model), 'standard' (normal plans, fast free model),
  // 'deep' (big builds — full plan on the strongest free model). Judged by a
  // zero-cost heuristic at creation; drives model + plan-speed choices only.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN task_tier TEXT NOT NULL DEFAULT 'standard'`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN manual_run INTEGER NOT NULL DEFAULT 0`); } catch {}
  // Which Claude account runs this task's coding session: 'main' (the subscription
  // the queue uses by default) or 'side' (the second Claude account, CLAUDE_SIDE_OAUTH_TOKEN).
  // Lets one Dispatch Queue task be handed to the second account instead of the main one —
  // the same per-account choice the helper-job path already has, extended to coding tasks.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN account TEXT NOT NULL DEFAULT 'main' CHECK(account IN ('main','side'))`); } catch {}
  // Opt-in gate (plan "local-preview-and-deploy"): when set, this task's ship state
  // never auto-advances past 'previewing' on its own — it waits for a human to run
  // `oc preview <task-id>`, look at the working feature in a real browser, and press
  // Deploy. See services/gitJobs.js / routes/queue.js for where the state is derived.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN preview_required INTEGER NOT NULL DEFAULT 0`); } catch {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS work_prompt_messages (
      id TEXT PRIMARY KEY,
      prompt_id TEXT NOT NULL REFERENCES work_prompts(id),
      role TEXT NOT NULL CHECK(role IN ('user','agent')),
      text TEXT NOT NULL,
      agent_task_id TEXT,
      author TEXT REFERENCES users(id),
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_work_prompt_msgs ON work_prompt_messages(prompt_id, created_at)`); } catch {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS work_suggestions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      rationale TEXT,
      prompt TEXT NOT NULL,
      area TEXT,
      kind TEXT NOT NULL DEFAULT 'chantier',
      status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','accepted','dismissed')),
      fingerprint TEXT NOT NULL,
      work_prompt_id TEXT,
      dismissed_reason TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      deleted_at TEXT
    )
  `);
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_work_suggestions_fp ON work_suggestions(fingerprint)`); } catch {}

  // Which of the app's six territories a suggestion belongs to. It was always
  // there — the engine asks Claude for it — but it used to get jammed onto the end
  // of `area` behind a " · " separator because there was no column to put it in.
  try { db.exec(`ALTER TABLE work_suggestions ADD COLUMN territory TEXT`); } catch {}
  // The one line the closed card shows — see services/cardLines.js. `rationale` is
  // the raw "why", which the opened card can show in full; this is the written
  // one-liner so the row is never the first half of a sentence continued below.
  try { db.exec(`ALTER TABLE work_suggestions ADD COLUMN summary TEXT`); } catch {}
  // Move it out of that tail into its own field, so the Flow can group on something
  // reliable instead of splitting a string. `area` is deliberately left as it is:
  // nothing displays it, rewriting it would be fiddly, and leaving it means this
  // whole change is reversible without touching a single stored value. Only ever
  // fills rows that have no territory yet, so re-running on every boot does nothing.
  for (const t of ['perception', 'knowledge', 'reasoning', 'experience', 'interface', 'self']) {
    try {
      db.prepare(`UPDATE work_suggestions SET territory = ? WHERE territory IS NULL AND area LIKE ?`)
        .run(t, '% · ' + t);
    } catch {}
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS work_ideas (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      notes TEXT,
      tag TEXT,
      position REAL NOT NULL DEFAULT 0,
      work_prompt_id TEXT,
      created_by TEXT REFERENCES users(id),
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      deleted_at TEXT
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_work_ideas_pos ON work_ideas(position)`); } catch {}

  // "Hand to the Hive": a ledger of finished (done/cancelled) tasks that the
  // "Clear done" button surrenders to the recommender. Survives the soft-delete
  // that clears those prompts from the active views, so finished work keeps
  // quietly shaping future suggestions as a set of labelled examples.
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_completed_examples (
      id TEXT PRIMARY KEY,
      prompt_id TEXT NOT NULL,
      title TEXT NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'done' CHECK(outcome IN ('done','cancelled')),
      summary TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_work_completed_examples_pid ON work_completed_examples(prompt_id)`); } catch {}

  // Agent task executions — the runner's own record, previously a JSON file
  // (data/agent-tasks.json). Moved to SQLite because an unlocked whole-file
  // read-modify-write loses writes when two tasks finalize in the same tick;
  // node:sqlite serializes writes for free (see plan 2c).
  // run_state is the PROCESS state (idle|dispatched|working|awaiting_input|stopped)
  // orthogonal to status (approved|in_progress|done|blocked|cancelled) — lets the
  // UI tell a wedged agent from a busy one (plan Part 3, trimmed to 5 states).
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_tasks (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'queue',
      mode TEXT NOT NULL DEFAULT 'implement',
      agent_key TEXT REFERENCES agents(key),
      title TEXT,
      description TEXT,
      author TEXT,
      status TEXT NOT NULL DEFAULT 'approved',
      run_state TEXT NOT NULL DEFAULT 'idle',
      model TEXT,
      effort TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      provider TEXT NOT NULL DEFAULT 'claude-code',
      provider_model TEXT,
      run_model TEXT,
      tried_models TEXT,
      agent_result TEXT,
      user_summary TEXT,
      pending_question TEXT,
      missed_user_message TEXT,
      work_prompt_id TEXT,
      resume_session_id TEXT,
      session_id TEXT,
      worktree_path TEXT,
      branch TEXT,
      base_sha TEXT,
      stop_requested INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      tokens_in INTEGER,
      tokens_out INTEGER,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      started_at TEXT,
      completed_at TEXT,
      heartbeat_at TEXT
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_tasks_queue ON agent_tasks(status, kind, priority, created_at)`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_tasks_prompt ON agent_tasks(work_prompt_id)`); } catch {}
  // Local-runner execution: which runner claimed this task and when. Used to
  // detect a claim whose runner went away (Mac slept, process killed) so the
  // task can be released back to the queue instead of sitting 'in_progress'
  // forever. Added after the table shipped, hence ALTER for existing installs.
  try { db.exec(`ALTER TABLE agent_tasks ADD COLUMN claimed_by TEXT`); } catch {}
  try { db.exec(`ALTER TABLE agent_tasks ADD COLUMN claimed_at TEXT`); } catch {}

  // What the local runner did with the task's work in git. Before it started
  // committing, a finished task's edits existed only as loose files in a throwaway
  // worktree on the Mac, and nothing recorded whether there was anything
  // publishable at all — so the review gate could only guess, and always guessed
  // wrong ("The agent working folder no longer exists", every single time).
  // head_sha is the commit to publish; ship_skip_reason says why there is none.
  try { db.exec(`ALTER TABLE agent_tasks ADD COLUMN head_sha TEXT`); } catch {}
  try { db.exec(`ALTER TABLE agent_tasks ADD COLUMN ship_skip_reason TEXT`); } catch {}
  try { db.exec(`ALTER TABLE agent_tasks ADD COLUMN ship_checks TEXT`); } catch {}
  try { db.exec(`ALTER TABLE agent_tasks ADD COLUMN ship_files TEXT`); } catch {}
  try { db.exec(`ALTER TABLE agent_tasks ADD COLUMN ship_insertions INTEGER`); } catch {}
  try { db.exec(`ALTER TABLE agent_tasks ADD COLUMN ship_deletions INTEGER`); } catch {}
  // What the reviewer made of the code, as JSON: {ran, findings[], blocking,
  // security_ran, summary}. The runner produces it on the Mac right after the
  // commit (services/codeReviewPass.js) and it rides back on the same result POST
  // as the columns above. NULL means no review ran, which must behave exactly like
  // the world before there was one — see reviewRunner.js#judgeTask.
  try { db.exec(`ALTER TABLE agent_tasks ADD COLUMN ship_review TEXT`); } catch {}

  // What became of the world ideas Antoine ticked onto this task, as JSON:
  // {ran, items:[{part_index, pick_index, verdict, note}], error}. Produced on the
  // Mac beside ship_review (services/ideaLanded.js) and riding back on the same
  // result POST. NULL means no check ran, and must read exactly like the world
  // before there was one — never as "the idea was not built".
  try { db.exec(`ALTER TABLE agent_tasks ADD COLUMN ship_ideas TEXT`); } catch {}
  // The runner's own word for why this run failed; copied onto work_prompts by
  // finishPrompt so the card and the notice read the same fact.
  try { db.exec(`ALTER TABLE agent_tasks ADD COLUMN blocked_reason TEXT`); } catch {}

  // The agent roster, as data (plan Part 1). Created here BEFORE agent_tasks
  // because node:sqlite enforces foreign keys by default — the REFERENCES above
  // needs the table to exist. Seeded with the roster rows in step 3
  // (services/agents.js + bootstrapData); an empty roster here changes nothing.
  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      key            TEXT PRIMARY KEY,
      label          TEXT NOT NULL,
      emoji          TEXT,
      role           TEXT NOT NULL DEFAULT 'dev'
                     CHECK(role IN ('research','dev','design','test','reviewer','integrator')),
      persona        TEXT NOT NULL DEFAULT '',
      brief_file     TEXT,
      provider       TEXT NOT NULL DEFAULT 'claude-code',
      provider_model TEXT,
      preset         TEXT NOT NULL DEFAULT 'standard',
      tools          TEXT NOT NULL DEFAULT 'Bash,Read,Write,Edit,Glob,Grep',
      path_allow     TEXT NOT NULL DEFAULT '["**"]',
      path_deny      TEXT NOT NULL DEFAULT '[]',
      max_parallel   INTEGER NOT NULL DEFAULT 1,
      enabled        INTEGER NOT NULL DEFAULT 1,
      paused         INTEGER NOT NULL DEFAULT 0,
      sort_order     REAL NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  // Seed the three developer agents (step 3 scope — the full roster arrives in a
  // later step). Seeded HERE rather than in bootstrapData.js because agent_tasks
  // rows (legacy import + live queue) carry a REFERENCES agents(key) FK — the rows
  // must exist before the first task is ever inserted, and openDb() runs before
  // the bootstrap pass. INSERT OR IGNORE: a UI edit to an agent is never clobbered.
  // dev3 (plan C4): a third parallel writer on the OpenCode lane — every writer
  // task runs in its own git worktree/branch, so parallel implementers never
  // collide on files.
  db.exec(`
    INSERT OR IGNORE INTO agents (key, label, emoji, role, persona, brief_file, provider, provider_model, preset, tools, path_allow, path_deny, max_parallel, enabled, paused, sort_order)
    VALUES
      ('dev1', 'Developer 1', '👨‍💻', 'dev', 'Generalist implementer — the default agent for new tasks.', '.agents/roles/dev.md', 'opencode', NULL, 'standard', 'Bash,Read,Write,Edit,Glob,Grep', '["**"]', '[]', 1, 1, 0, 1),
      ('dev2', 'Developer 2', '👩‍💻', 'dev', 'Second implementer — runs in parallel with Developer 1 on its own worktree.', '.agents/roles/dev.md', 'opencode', NULL, 'standard', 'Bash,Read,Write,Edit,Glob,Grep', '["**"]', '[]', 1, 1, 0, 2),
      ('dev3', 'Developer 3', '🧑‍💻', 'dev', 'Third implementer — another parallel writer on the OpenCode lane, own worktree.', '.agents/roles/dev.md', 'opencode', NULL, 'standard', 'Bash,Read,Write,Edit,Glob,Grep', '["**"]', '[]', 1, 1, 0, 3)
  `);
  // Backfill brief_file on rows seeded before step 6 (INSERT OR IGNORE never
  // clobbers a UI edit — this only fills NULLs for the three default devs).
  try {
    db.prepare(`UPDATE agents SET brief_file='.agents/roles/dev.md' WHERE key IN ('dev1','dev2','dev3') AND brief_file IS NULL`).run();
  } catch {}
  // Auto-assign devs (plan "auto devs"): the three writers are all on the
  // OpenCode lane now. dev1 was seeded as claude-code in earlier steps, so
  // existing databases get backfilled to opencode on boot.
  try {
    db.prepare(`UPDATE agents SET provider='opencode' WHERE key IN ('dev1','dev2','dev3') AND provider='claude-code'`).run();
  } catch {}

  // ─── Reviews — the merge gate (plan Part 4, step 5) ───────────────────────────
  // One row per finished dev/design task whose branch reached the review stage.
  // status is the HUMAN-facing lifecycle: pending → approved | changes_requested |
  // rejected | merged | reverted. checks holds the five deterministic check results
  // as JSON; verdict is the machine verdict (safe|risky|unsafe) — the model second
  // opinion is step 9 scope, so for now verdict derives from the checks alone.
  db.exec(`
    CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY,
      prompt_id TEXT NOT NULL REFERENCES work_prompts(id),
      task_id TEXT REFERENCES agent_tasks(id),
      agent_key TEXT,
      branch TEXT NOT NULL, base_sha TEXT, head_sha TEXT,
      status TEXT NOT NULL DEFAULT 'pending',   -- pending|approved|shipping|merged|reverting|reverted|changes_requested|rejected
      verdict TEXT,                             -- safe|risky|unsafe
      plain_summary TEXT,                       -- one plain-English line, shown to Antoine verbatim
      concerns TEXT,                            -- JSON array
      checks TEXT,                              -- JSON {saved,syntax,html,scope} (boot/endpoints/conflict were removed)
      files_changed TEXT, insertions INTEGER, deletions INTEGER,
      conflicts_with TEXT,                      -- JSON array of branch names
      reviewer_task_id TEXT,
      merge_commit TEXT, merged_at TEXT, reverted_at TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews(status)`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_reviews_prompt ON reviews(prompt_id)`); } catch {}

  // ─── Collaboration strategies — CANCELLED, see plans/multi-agent-development-team.md ──
  // These two columns are all that remains of the multi-agent Competition/Team flows.
  // The stage machine that would have driven them (a `task_stages` table, created here
  // until 2026-08-19) had zero reads and zero writes anywhere in the codebase, and the
  // picker in the New-prompt form silently ran one single agent while quoting a 2.5×–4×
  // cost — so the picker was removed and the table's creation with it.
  //
  // The columns stay: dropping a column in SQLite means rebuilding the table, which is
  // more risk than two unused fields cost, and createPrompt still accepts `strategy` so
  // any older caller keeps working. Nothing reads `strategy_state`.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN strategy TEXT DEFAULT 'single'`); } catch {}
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN strategy_state TEXT DEFAULT 'idle'`); } catch {}

  // Deferral with a known reset time (plan "Always-On Models"): when every model in
  // the fallback chain is exhausted, a prompt is parked here instead of just being
  // requeued and immediately retried — quotaScheduler.js clears it once resume_after
  // passes.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN resume_after TEXT`); } catch {}


  // ─── AI Settings (plan Part 7R) ───────────────────────────────────────────────
  // Single-row table (id='global') holding the platform-wide provider configuration.
  // All feature work-types reference this for defaults; per-task overrides remain in
  // the queue form. Idempotent CREATE + seed with sane free-first defaults.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_settings (
      id TEXT PRIMARY KEY DEFAULT 'global',
      -- Per-work-type default model (feature -> {provider, model, preset})
      defaults_json TEXT NOT NULL DEFAULT '{}',
      -- Provider health cache (updated by /api/travaux/providers polling)
      health_json TEXT NOT NULL DEFAULT '{}',
      -- Global policy when a provider is exhausted: 'auto_free' | 'manual_only'
      quota_policy TEXT NOT NULL DEFAULT 'auto_free',
      -- Per-provider cooldown until timestamp (ISO) when limit was hit
      cooldown_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  // Backfill: ensure the single row exists (idempotent, harmless on existing DBs).
  try { db.prepare(`INSERT OR IGNORE INTO ai_settings (id, defaults_json, health_json, quota_policy, cooldown_json) VALUES ('global', '{}', '{}', 'auto_free', '{}')`).run(); } catch {}
  // Self-aware platform (plan self-aware-platform.md):
  // - queue_go_budget_usd: daily cap on the paid OpenCode Go lane for the task
  //   queue. 0 = no guard (the default since plan C3 — the Go plan's own caps
  //   protect the account). Set > 0 to re-enable.
  // - intel_json: intelligence engine budget (e.g. { thoughts_per_hour: 2 }).
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN queue_go_budget_usd REAL NOT NULL DEFAULT 0`); } catch {}
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN intel_json TEXT NOT NULL DEFAULT '{}'`); } catch {}
  // Auto-ship gate (plan "auto-ship"): when a finished task passes every review
  // check, the server merges and publishes it by itself (1 = on, the default)
  // instead of waiting for the human's Merge click. The on/off switch lives in
  // the Queue panel. Off restores the old human-only merge.
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN queue_auto_ship INTEGER NOT NULL DEFAULT 1`); } catch {}
  // Per-task cost cap (free-only plan): a task stops itself the moment its
  // cumulative spend crosses this cap — mid-run when the CLI reports usage, and
  // at every run boundary besides. Default $0.10; editable in the Queue panel.
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN queue_cost_cap_usd REAL NOT NULL DEFAULT 0.1`); } catch {}
  // Daily helper budget (free-only plan): how many short text-model steps
  // (plan drafts, summaries, world-look, tree classification) the queue may
  // spend per day. Past it, the optional world-look auto-skips for new tasks
  // and big-task plans draft on the fast model — the queue keeps working, the
  // free daily allowance is never drained by one small task. Editable in the
  // Queue panel; resets at UTC midnight.
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN side_call_budget INTEGER NOT NULL DEFAULT 30`); } catch {}
  // The engine and model NEW queue tasks start on, set once in AI Settings instead of
  // per task. Empty = the old behaviour (provider chosen from the task's size, model
  // from the free floor). A model named here must be spend-free — free, or on the flat
  // Go subscription — and is re-checked on save; the per-task Model dropdown still
  // overrides it. Before this, nothing in the AI Settings panel reached the queue at
  // all: every setting there feeds the text helpers only (found 2026-08-23).
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN queue_default_provider TEXT NOT NULL DEFAULT ''`); } catch {}
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN queue_default_model TEXT NOT NULL DEFAULT ''`); } catch {}
  // How hard the model is asked to think on a queue task, when Antoine sets it in AI
  // Settings. Only Claude has an effort dial; '' means "use the tier's own effort"
  // (taskRunner.js#PRESETS), which is what every task did before 2026-09-09.
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN queue_default_effort TEXT NOT NULL DEFAULT ''`); } catch {}
  // One-time migration flag: "Suggestions de Claude" used to generate in
  // French (workSuggestions.js's prompts were literally written in French).
  // Once fixed, the old French-language cached rows in work_suggestions need
  // clearing so regeneration isn't blocked by their title fingerprints — see
  // bootstrapData.js. This flips to 1 after that cleanup runs once, ever.
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN suggestions_relang_done INTEGER NOT NULL DEFAULT 0`); } catch {}
  // One-time cleanup flag: architecture_nodes held a node literally named `test`,
  // left over from trying the node API out. It is junk in the middle of the tech
  // tree, so it is soft-deleted once, ever (bootstrapData.js). Flag-guarded rather
  // than a standing rule so a node Antoine deliberately names "test" later is his.
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN arch_test_node_cleaned INTEGER NOT NULL DEFAULT 0`); } catch {}
  // One-time flag for the second-account-first migration (ai/text.js
  // #migrateSecondAccountFirst). Flag-guarded rather than naturally idempotent on
  // purpose: its predecessor rewrote 'claude-code' back to 'opencode' on EVERY boot,
  // so a main-account pick made in the settings panel silently reverted overnight and
  // looked like the panel not saving. A migration that keeps running is not a
  // migration, it is a standing rule -- and this one must not be.
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN second_account_first_done INTEGER NOT NULL DEFAULT 0`); } catch {}
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN plan_draft_model_migrated INTEGER NOT NULL DEFAULT 0`); } catch {}
  // One-time flag pinning the doc-extraction feature (plan
  // "pdf-section-extraction") at Google AI Studio's Gemini Flash Lite, so the
  // per-section sweep over a huge PDF is guaranteed free rather than free-by-default.
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN doc_extraction_model_migrated INTEGER NOT NULL DEFAULT 0`); } catch {}
  // Monthly ceiling on the ONE paid lane in the app: gpt-4o for Idea Studio
  // conversations (see services/billingGuard.js and services/openaiSpend.js).
  // Unlike every other budget here, going over does not degrade an optional
  // pass — it stops the paid lane outright and says so in the conversation.
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN openai_month_cap_usd REAL NOT NULL DEFAULT 10`); } catch {}
  // The voice Idea Studio conversations think in — editable from AI Settings so it
  // can be tuned without a deploy, which matters because a thinking partner's
  // register is something you only get right by iterating on it. Empty string means
  // "use the built-in default" (see conversations.js DEFAULT_STUDIO_PERSONA); it is
  // layered ON TOP of the operational rules, never a replacement for them.
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN studio_persona TEXT NOT NULL DEFAULT ''`); } catch {}

  // Daily helper-call ledger (free-only plan): one row per UTC day counting the
  // short text-model steps the queue spent (plan drafts, summaries, world-look,
  // tree classification — every call through the ai/text.js seam). The daily
  // budget (ai_settings.side_call_budget) throttles only the optional passes;
  // the queue itself is never stopped by it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS side_call_ledger (
      day TEXT PRIMARY KEY,
      calls INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);

  // ─── Per-lane call ledger ────────────────────────────────────────────────────
  // side_call_ledger above counts calls across the whole platform, in one number.
  // This counts them per provider, per model, per UTC day, and separates the ones
  // that answered from the ones that refused — which is what "is this lane's free
  // allowance spent, or is something else wrong" actually needs. Written on every
  // attempt the text seam makes, so it costs one small upsert per model call.
  db.exec(`
    CREATE TABLE IF NOT EXISTS lane_call_ledger (
      day TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      calls INTEGER NOT NULL DEFAULT 0,
      refusals INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (day, provider_id, model)
    )
  `);

  // ─── Who spends each lane (2026-09-26) ───────────────────────────────────────
  // lane_call_ledger says HOW MANY calls a lane took; this says WHICH FEATURE made
  // them — the question behind "the Room's free Gemini ran dry by evening", which
  // the per-lane count could not answer. `day` is the date in America/Los_Angeles,
  // not UTC, because that is the day Google's free allowance resets on, and the
  // reserve in ai/text.js has to count the same day Google does.
  db.exec(`
    CREATE TABLE IF NOT EXISTS lane_call_labels (
      day TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      calls INTEGER NOT NULL DEFAULT 0,
      refusals INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (day, provider_id, model, label)
    )
  `);

  // ─── OpenAI spend ledger (Idea Studio paid lane) ─────────────────────────────
  // One row per UTC day of real money spent on gpt-4o, in dollars (side_call_ledger
  // above counts CALLS; this counts CENTS — they are not interchangeable).
  //
  // This is the LIVE figure, not the record of truth — OpenAI's Costs API only
  // buckets by whole days, so openaiSpend.js composes the two: OpenAI's reported
  // buckets for the month so far, plus these local rows for today. Do not make the
  // cap depend on this table alone.
  //
  // (It used to say the reason was Railway wiping this file every redeploy. That is
  // not true of production — the DB is on a volume. The composition is still right,
  // for the whole-day-buckets reason above. Corrected 2026-08-21.)
  db.exec(`
    CREATE TABLE IF NOT EXISTS openai_spend_ledger (
      day TEXT PRIMARY KEY,
      spend_usd REAL NOT NULL DEFAULT 0,
      calls INTEGER NOT NULL DEFAULT 0,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  // tokens_cached: how many of tokens_in were served from OpenAI's prompt cache
  // (a SUBSET of tokens_in, not an addition to it — cache hit rate is
  // tokens_cached / tokens_in). Added to make the assumed 4x cache discount on
  // the Idea Studio project-map prefix checkable instead of assumed; starts at
  // zero and fills going forward, no backfill.
  try { db.exec(`ALTER TABLE openai_spend_ledger ADD COLUMN tokens_cached INTEGER NOT NULL DEFAULT 0`); } catch {}

  // ─── Quota-exhaustion ledger (plan "Always-On Models") ───────────────────────
  // provider_quota_ledger: append-only history of every exhaustion event, so the
  // router can defer work with a KNOWN reset time instead of discovering
  // exhaustion mid-task. provider_quota_state: denormalised one-row-per
  // provider+model fast lookup, read on every routing decision.
  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_quota_ledger (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      model TEXT,
      scope TEXT NOT NULL DEFAULT 'provider',   -- 'provider'|'model'|'key'
      exhausted_at TEXT NOT NULL,
      resets_at TEXT,
      resets_known INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      detected_by TEXT,                         -- 'text'|'queue'|'chat'
      evidence TEXT,
      cleared_at TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_quota_ledger_provider_resets ON provider_quota_ledger(provider_id, resets_at)`); } catch {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_quota_state (
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      exhausted INTEGER NOT NULL DEFAULT 0,
      resets_at TEXT,
      resets_known INTEGER NOT NULL DEFAULT 0,
      last_event_id TEXT,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (provider_id, model)
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_quota_state_enabled ON provider_quota_state(exhausted, resets_at)`); } catch {}

  // ─── Intelligence thoughts (plan self-aware-platform.md, Part 4) ─────────────
  // Durable thought files: what the platform noticed about its own architecture
  // (mechanical signals are computed live and not stored; deliberative thoughts
  // are model-generated and persisted here with a state_hash so the same state
  // is never re-thought). status: new -> accepted (linked to a paused Flow task
  // via work_prompt_id) | dismissed (kept for the record, not re-proposed).
  db.exec(`
    CREATE TABLE IF NOT EXISTS intel_thoughts (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'mechanical' CHECK(kind IN ('mechanical','deliberative')),
      scope TEXT NOT NULL DEFAULT 'node' CHECK(scope IN ('node','graph','content')),
      target_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      prompt_draft TEXT,
      state_hash TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','accepted','dismissed','adopted')),
      work_prompt_id TEXT,
      dismissed_reason TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      deleted_at TEXT
    )
  `);
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_intel_thoughts_dedup ON intel_thoughts(scope, target_id, kind, state_hash) WHERE deleted_at IS NULL AND state_hash IS NOT NULL`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_intel_thoughts_feed ON intel_thoughts(status, created_at)`); } catch {}

  // ─── Intelligence round 2 (plan self-aware-platform.md, Parts 3 & 6) ─────────
  // intel_signal_acknowledgements: one-click "intentional, not a problem" — once a
  // signal type is acknowledged for a target it is filtered out forever (6.2).
  db.exec(`
    CREATE TABLE IF NOT EXISTS intel_signal_acknowledgements (
      id TEXT PRIMARY KEY,
      signal_type TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'node',
      target_id TEXT NOT NULL DEFAULT '',
      reason TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_intel_acks ON intel_signal_acknowledgements(signal_type, scope, target_id)`); } catch {}

  // intel_health_snapshots: one deterministic daily snapshot per target (node or
  // graph) so the platform's health has a history and a trend, not just a number
  // (6.1). day = YYYY-MM-DD UTC; upsert per (scope, target, day).
  db.exec(`
    CREATE TABLE IF NOT EXISTS intel_health_snapshots (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT 'node',
      target_id TEXT NOT NULL DEFAULT '',
      score INTEGER NOT NULL,
      signals_json TEXT NOT NULL DEFAULT '[]',
      day TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_intel_snapshots ON intel_health_snapshots(scope, target_id, day)`); } catch {}

  // intel_task_lessons: post-mortem notes from finished queue tasks (6.3).
  // Separate table on purpose — retrospectives are not "thoughts" the user
  // accepts or dismisses; they are durable learned context, deduped by a
  // fingerprint of the lesson so the same lesson is never re-learned.

  // Delay the ALTER until the table exists.
  try { db.exec(`CREATE TABLE IF NOT EXISTS intel_task_lessons (
      id TEXT PRIMARY KEY,
      work_prompt_id TEXT,
      title TEXT NOT NULL,
      lesson TEXT NOT NULL DEFAULT '',
      outcome TEXT NOT NULL DEFAULT '',
      fingerprint TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )`); } catch {}
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_intel_lessons_fp ON intel_task_lessons(fingerprint) WHERE fingerprint IS NOT NULL`); } catch {}

  // Link from a queue task back to the Mind thought that produced it (Accept →
  // paused Flow task, Part 4), mirroring suggestion_id.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN thought_id TEXT`); } catch {}

  // Per-task opt-in (plan free-model-file-tools.md): lets an AI Router provider
  // (Groq, Cerebras, etc. — free, chat-only by default) run in implement mode with
  // real file-editing tools. Off by default, and only honored at all when the
  // ALLOW_AI_ROUTER_TOOLS env master switch is also on — two gates, both required.
  try { db.exec(`ALTER TABLE work_prompts ADD COLUMN ai_router_tools_enabled INTEGER NOT NULL DEFAULT 0`); } catch {}
}

// ─── QNE ontology tables (shared with the task queue's DB, per user decision) ──
// One generic `entities` table for characters, films, and countries alike — this is
// the first real step toward the "character as universal ontological unit" reframe
// from BUILD_STATUS.md's open threads: everything (individual, film-container,
// nation) is a row here, differentiated by `type` and `scale`, not a separate table
// per domain. Tags and continuum scores are separate tables so an entity can carry
// any number of either without schema changes.
export function initOntologySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      -- Deliberately NO CHECK constraint on type. The original schema pinned it to
      -- ('character','film','country'), which meant any new kind of pattern-instance
      -- (Reddit-derived accounts of real situations, institutions, etc.) could not be
      -- inserted at all without a table rebuild — exactly the "bolted on the side"
      -- outcome the ontology is meant to avoid ("character as universal ontological
      -- unit" means the unit is the schema, not the three seeded types).
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      scale TEXT NOT NULL DEFAULT 'individual',
      container_id TEXT REFERENCES entities(id),
      clusters TEXT,
      grounded INTEGER NOT NULL DEFAULT 0, -- dead since 2026-09-10: was 1 on every row, so it divided nothing; provenance is the source column. Kept only because this schema never drops columns.
      -- Provenance, independent of type: where this instance came from (archive,
      -- reddit, …). Type says WHAT it is, source says WHERE IT CAME FROM — keeping
      -- them separate is what lets a Reddit-derived instance be a first-class
      -- character rather than its own parallel mode.
      source TEXT NOT NULL DEFAULT 'archive',
      meta TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  // Existing databases (the volume now persists them across deploys) still carry the
  // old CHECK constraint, which ALTER TABLE cannot drop in SQLite. Rebuild the table
  // once, only if the constraint is actually still there — idempotent by inspection,
  // not by a migration-version counter.
  try {
    const ddl = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='entities'`).get();
    if (ddl && ddl.sql && ddl.sql.includes('CHECK(type IN')) {
      console.log('[schema] Rebuilding entities table to drop the hardcoded type CHECK constraint…');
      db.exec('PRAGMA foreign_keys=OFF');
      db.exec(`
        CREATE TABLE entities_new (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          name TEXT NOT NULL,
          scale TEXT NOT NULL DEFAULT 'individual',
          container_id TEXT REFERENCES entities(id),
          clusters TEXT,
          grounded INTEGER NOT NULL DEFAULT 0,
          source TEXT NOT NULL DEFAULT 'archive',
          meta TEXT,
          created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        )
      `);
      db.exec(`
        INSERT INTO entities_new (id, type, name, scale, container_id, clusters, grounded, source, meta, created_at, updated_at)
        SELECT id, type, name, scale, container_id, clusters, grounded, 'archive', meta, created_at, updated_at FROM entities
      `);
      db.exec('DROP TABLE entities');
      db.exec('ALTER TABLE entities_new RENAME TO entities');
      db.exec('PRAGMA foreign_keys=ON');
      console.log('[schema] entities table rebuilt — type is now open-ended.');
    }
  } catch (e) { console.error('[schema] entities rebuild failed (continuing with existing table):', e.message); }
  try { db.exec(`ALTER TABLE entities ADD COLUMN source TEXT NOT NULL DEFAULT 'archive'`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(type)`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_entities_source ON entities(source)`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_entities_container ON entities(container_id)`); } catch {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_tags (
      entity_id TEXT NOT NULL REFERENCES entities(id),
      tag TEXT NOT NULL,
      PRIMARY KEY (entity_id, tag)
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_tags_tag ON entity_tags(tag)`); } catch {}

  // Salient facts: which verified TMDb facts a tag/cluster lens foregrounds. The
  // lens call returns prose + a short JSON list of salient facts; stored here so
  // the client can highlight/dim the entity's fact sheet through the active lens.
  try { db.exec(`ALTER TABLE entity_tag_lenses ADD COLUMN salient_json TEXT`); } catch {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS continuum_axes (
      key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      low TEXT,
      high TEXT
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_continuum (
      entity_id TEXT NOT NULL REFERENCES entities(id),
      axis_key TEXT NOT NULL REFERENCES continuum_axes(key),
      value REAL NOT NULL,
      PRIMARY KEY (entity_id, axis_key)
    )
  `);

  // Relations between entities — plans/civic-structures-and-loops.md, Stage 4.
  //
  // Until now the app stored no relation at all: every echo was recomputed from tags and
  // axis values on each render and then forgotten, so nothing could carry a direction, a
  // date, a source or a reason to doubt it. A loop — the thing the whole civic reading is
  // about — was not expressible.
  //
  // What each column is for, and the rule it enforces:
  //
  //   move    the paradigm's three navigation moves (fractal_operational_core.md §9).
  //           'vertical' crosses ONE rung and asserts a real, causal, visited path;
  //           'horizontal' compares peers on the same rung; 'jump' asserts structural
  //           kinship with no path at all. The service refuses a vertical relation that
  //           skips a rung — that is exactly what separates it from a jump.
  //   shape   an opaque id for the anatomy the two share. NOT a name. A name that re-enters
  //           the comparison is a tag with extra ceremony (§18), so this is a handle the
  //           matcher may use and a human may not read meaning into.
  //   at      when the relation holds. This is how a loop exists without an `event` type:
  //           a loop is a set of vertical relations returning to its starting rung with
  //           `at` increasing (§2 — an event is an entity-state over time, not a node).
  //   source_kind / source_ref / falsifier
  //           provenance recorded at birth, which is the only moment it is cheap (§11).
  //           `source_kind` keeps self-testimony apart from witness-testimony (§10) —
  //           what an institution says it does versus what was observed of it — because
  //           the gap between the two is the measurable blind spot.
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_relations (
      id TEXT PRIMARY KEY,
      from_id TEXT NOT NULL REFERENCES entities(id),
      to_id TEXT NOT NULL REFERENCES entities(id),
      move TEXT NOT NULL,
      shape TEXT,
      direction TEXT,
      at TEXT,
      note TEXT,
      -- Where this claim can be taken back to an actual line, when it can. Format
      -- "<entityId>#<fromBlock>-<toBlock>", resolved against the verified turns the
      -- anatomy runs write into data-seed/interiors/. Nullable and usually null: most
      -- relations are claims about structure, not about one moment, and a relation
      -- without a scene must stay perfectly renderable.
      moment TEXT,
      source_kind TEXT NOT NULL DEFAULT 'witness',
      source_ref TEXT,
      falsifier TEXT,
      created_by TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      deleted_at TEXT
    )
  `);
  // `moment` was added 2026-09-09, after entity_relations already existed in production —
  // and CREATE TABLE IF NOT EXISTS does not add a column to a table that is already there.
  // Additive ALTER wrapped in try/catch, the pattern this file uses throughout: it throws
  // harmlessly on every boot after the first.
  try { db.exec(`ALTER TABLE entity_relations ADD COLUMN moment TEXT`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_relations_from ON entity_relations(from_id, deleted_at)`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_relations_to ON entity_relations(to_id, deleted_at)`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_relations_shape ON entity_relations(shape, deleted_at)`); } catch {}

  // What Antoine has written, pointed at the entities it names — plans/testimony-in-the-ontology.md.
  //
  // A note and a harvested fact are FIXED RECORDS, so neither may ever become a row in
  // `entities` (fractal_operational_core.md §1: "mediums are not entities"). They are
  // testimony. Testimony attaches to an entity and may propose a relation; it never
  // becomes a node. If a future change finds itself inserting a note into `entities`, it
  // has taken a wrong turn.
  //
  // ONE ROW PER (entity, testimony), not per occurrence: `hits` plus one representative
  // `quote` is everything the screen needs, and it makes the unique index the whole
  // idempotency mechanism — a rescan is DELETE-the-proposals + INSERT OR IGNORE.
  //
  // Two shortcuts that were considered and are wrong:
  //   • NOT convo_subjects. Its left-hand side is always a conversation with an FK to
  //     `convos`; a note is a knowledge_docs row and a fact is a mind_facts row. Reusing
  //     it means inventing a conversation id that does not exist.
  //   • NOT entities.meta. bootstrapData.js rewrites `meta` on EVERY boot, which is
  //     exactly why tmdb_enrichments is its own table. Same precedent, same reason.
  //
  // `status` is the decision, and a 'rejected' row is load-bearing: its continued
  // presence is what stops the next rescan resurrecting the match. Never delete one.
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_mentions (
      id          TEXT PRIMARY KEY,
      entity_id   TEXT NOT NULL REFERENCES entities(id),
      source_type TEXT NOT NULL,                   -- 'note' | 'fact'
      source_id   TEXT NOT NULL,                   -- knowledge_docs.title | mind_facts.id
      matched     TEXT NOT NULL,                   -- the name exactly as it appeared
      quote       TEXT NOT NULL,                   -- the sentence it sat in
      tier        TEXT NOT NULL,                   -- 'multiword' | 'single'
      status      TEXT NOT NULL DEFAULT 'linked',  -- 'linked' | 'proposed' | 'rejected'
      hits        INTEGER NOT NULL DEFAULT 1,
      created_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      decided_at  TEXT
    )
  `);
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_entity_mentions_uniq ON entity_mentions(entity_id, source_type, source_id)`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_mentions_entity ON entity_mentions(entity_id, status)`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_mentions_status ON entity_mentions(status)`); } catch {}

  // Anatomy replaces vocabulary — fractal_operational_core.md §21, plans/anatomy-replaces-tags.md.
  //
  // A tag is a membership claim: present or absent, nothing more askable of it. Each of these
  // four readings is a question whose answer POINTS AT A PART of the entity — which is why they
  // compose where tags cannot, and why they are stored one row per (entity, reading) rather than
  // as a free-form label.
  //
  //   locus_of_exile        — which part is pushed outside the perimeter so the rest can look orderly
  //   load_shift             — when this entity decides, where the real work of enduring it lands
  //   sovereignty_reversal   — the point where the thing built to protect becomes the threat
  //   loop_dynamics          — how the output of the lowest scale re-enters as the input of the highest
  //
  // Same falsifiability discipline as entity_relations (this file, above): a reading without a
  // source and a falsifier is not a finding, it is an assertion, and the two tables are refused
  // by the same rule in their respective services. `points_at` is an entity id or an interior
  // part code (the opaque letters in data-seed/interiors/*.graph.json) — never a name, per §18:
  // naming must never feed the matcher, and a part code is exactly what keeps a name from
  // leaking into this table the way the two-file interior format keeps it out of the graph.
  //
  // NOT entities.meta: bootstrapData.js rewrites meta on every boot (same reason entity_mentions
  // and tmdb_enrichments are their own tables, not a meta field).
  // A rename, not a fresh table: this table shipped for one afternoon as `entity_anatomy`
  // before the collision with the pre-existing interior route (also called "anatomy", a
  // different concept — the signed graph, not these four readings) was caught. Production
  // had already written real rows under the old name; renaming in place keeps them rather
  // than starting the table over. A no-op after the first boot that has run it.
  try { db.exec(`ALTER TABLE entity_anatomy RENAME TO entity_signature`); } catch {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_signature (
      entity_id   TEXT NOT NULL REFERENCES entities(id),
      reading     TEXT NOT NULL,   -- locus_of_exile | load_shift | sovereignty_reversal | loop_dynamics
      answer      TEXT NOT NULL,
      points_at   TEXT,            -- an entity id, or an interior part code — never a name
      source_kind TEXT NOT NULL DEFAULT 'witness',
      source_ref  TEXT NOT NULL,
      falsifier   TEXT NOT NULL,
      created_by  TEXT,
      created_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (entity_id, reading)
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_signature_reading ON entity_signature(reading)`); } catch {}

  // The split screen — plans/anatomy-replaces-tags.md, Part 4; fractal_operational_core.md §21.
  //
  // Two verified scenes, side by side, with a written common reading of what they share.
  // Each `moment` is the same string entityRelations.js#resolveMoment already parses —
  // "<entityId>#<fromBlock>-<toBlock>" — so a scene here is never anything but a real,
  // byte-checked range of turns that already exists in data-seed/interiors/. There is no
  // path from this table back into that check: a moment that does not resolve is refused
  // by the service before the row is written, the same way a relation is refused before
  // its row is written.
  //
  // Same falsifiability discipline as entity_relations and entity_signature, and for the
  // identical reason: "these two scenes rhyme" is exactly the kind of claim that costs
  // nothing to assert and everything to take back once it has shaped a reading. A source
  // and a falsifier are required, not optional.
  //
  // NOT a third copy of the moment-resolution logic — moment_a and moment_b are strings,
  // resolved on read by calling resolveMoment() from entityRelations.js, so a change to how
  // a moment is parsed only ever has to change in one place.
  db.exec(`
    CREATE TABLE IF NOT EXISTS scene_pairs (
      id TEXT PRIMARY KEY,
      moment_a TEXT NOT NULL,
      moment_b TEXT NOT NULL,
      reading TEXT NOT NULL,
      source_kind TEXT NOT NULL DEFAULT 'witness',
      source_ref TEXT NOT NULL,
      falsifier TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      deleted_at TEXT
    )
  `);

  // A walk somebody kept — plans/civic-structures-and-loops.md, Stage 5.
  //
  // Navigating this corpus produces a path: an entity, the relation followed out of it,
  // the entity that led to. Until now that path lived only in the back button. A saved map
  // is the ordered list of what was walked, so a reading can be returned to and deepened
  // instead of being re-derived from the start each time.
  //
  // `path_json` holds entity ids in visit order. Ids, not names and not a rendered path:
  // the entities behind them keep changing as the corpus grows, and a map should show what
  // they say now rather than what they said the day it was saved.
  db.exec(`
    CREATE TABLE IF NOT EXISTS saved_maps (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      root_id TEXT,
      path_json TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      deleted_at TEXT
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS clusters (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      grounding_status TEXT
    )
  `);
}

// ─── Embedded assistant: chat memory + attachments ─────────────────────────────
// Persistent so each new app session can pull in past context instead of the user
// re-explaining things. Retrieval logic (what counts as "relevant") can get
// smarter later — this just makes sure everything is captured now so nothing is
// lost while that logic is still simple.
export function initChatSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      -- Rolling summary of the session, regenerated periodically. Simple/placeholder
      -- for now (see chat.js) — the schema is ready for a smarter summarizer later.
      summary TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_chat_sessions_updated ON chat_sessions(updated_at)`); } catch {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES chat_sessions(id),
      role TEXT NOT NULL CHECK(role IN ('user','assistant')),
      text TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, created_at)`); } catch {}

  // PDFs uploaded alongside a message. Stored as base64 directly in the DB (small
  // personal-scale use, and simpler than wiring up separate file storage on
  // Railway's ephemeral filesystem) — revisit if volume ever gets large.
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_attachments (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES chat_sessions(id),
      message_id TEXT REFERENCES chat_messages(id),
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'application/pdf',
      data_base64 TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_chat_attachments_session ON chat_attachments(session_id)`); } catch {}
}

// ─── Knowledge base: full reference documents for the embedded assistant ───────
// The chat's system prompt is a CONDENSED summary of the project (kept short so
// every turn doesn't pay for it). The full source documents live here instead, and
// the assistant pulls them on demand via a tool (see chat.js) — this is the
// difference between "knows the paradigm" (system prompt) and "can go read the
// primary source when it matters" (this table).
export function initKnowledgeSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_docs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL UNIQUE,
      description TEXT,
      content TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  // outline_json (plan "deep-document-extraction"): the PDF outline/bookmarks
  // the browser pulled via pdfjs getOutline() at upload time, as
  // [{title, charStart}, ...] — lets planChunks() split by real document
  // structure instead of only fixed windows. Null/absent for non-PDF uploads
  // and for docs uploaded before this column existed; docExtraction.js falls
  // back to heuristic heading detection in that case.
  try { db.exec(`ALTER TABLE knowledge_docs ADD COLUMN outline_json TEXT`); } catch {}
}

// ─── Section-by-section PDF extraction (plan "pdf-section-extraction",
// deepened by "deep-document-extraction") ──────────────────────────────────
// A huge PDF already lands whole in knowledge_docs via the Room's file upload
// (see attachFile above). This table is the resumable plan of reading units
// over that one row's content — one row per unit, walked forward by
// services/docExtraction.js#runExtractionSweep, with a human confirm/reject
// step per row before anything counts as read. Units are structure-aware
// (real document sections, subdivided if oversized) when an outline or
// detectable headings exist, falling back to fixed windows otherwise.
export function initDocExtractionSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS doc_extractions (
      id TEXT PRIMARY KEY,
      convo_id TEXT NOT NULL,
      knowledge_doc_title TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      char_start INTEGER NOT NULL,
      char_end INTEGER NOT NULL,
      extracted_text TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewer_note TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_doc_extractions_convo ON doc_extractions(convo_id, knowledge_doc_title, chunk_index)`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_doc_extractions_status ON doc_extractions(convo_id, status)`); } catch {}
  // section_title/granularity (plan "deep-document-extraction"): which real
  // section this unit came from (null for plain fixed windows) and whether it
  // is a whole 'section', a 'subsection' (an oversized section split further),
  // or a fixed 'window' (no structure detected at all).
  try { db.exec(`ALTER TABLE doc_extractions ADD COLUMN section_title TEXT`); } catch {}
  try { db.exec(`ALTER TABLE doc_extractions ADD COLUMN granularity TEXT NOT NULL DEFAULT 'window'`); } catch {}
}

// ─── Book recommendations, cached per entity ────────────────────────────────────
// Generated once per entity via the Claude API (see services/books.js) and cached
// here so re-clicking the same entity doesn't cost another API call.
export function initBooksSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_book_suggestions (
      entity_id TEXT PRIMARY KEY REFERENCES entities(id),
      suggestions TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
}

// ─── Book detail: a deeper, on-demand read of how ONE recommended book specifically
// exhibits an entity's pattern — separate from the one-line "why" shown in the list,
// generated only when the user clicks into a book. Cached per (entity, book title). ───
export function initBookDetailSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_book_details (
      entity_id TEXT NOT NULL REFERENCES entities(id),
      book_title TEXT NOT NULL,
      detail_text TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (entity_id, book_title)
    )
  `);
}

// ─── Tag lenses: an entity examined through one of its own tags ─────────────────
// Generated once per (entity, tag) pair via the Claude API and cached — clicking a
// tag on an already-viewed entity is then free.
export function initTagLensSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_tag_lenses (
      entity_id TEXT NOT NULL REFERENCES entities(id),
      tag TEXT NOT NULL,
      lens_text TEXT NOT NULL,
      salient_json TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (entity_id, tag)
    )
  `);
  // Existing DBs created before salient_json shipped: patch the table in place.
  // (The parallel ALTER in initSchema can't cover fresh DBs — the table didn't
  // exist yet when it ran.)
  try { db.exec(`ALTER TABLE entity_tag_lenses ADD COLUMN salient_json TEXT`); } catch {}
}

// ─── Tag PATTERN explanations: what a tag means as a general pattern, not tied to
// any one entity — this is what an edge's connection panel shows before you drill
// into how a specific entity expresses it (that's entity_tag_lenses instead). ───
export function initTagPatternSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tag_pattern_explanations (
      tag TEXT PRIMARY KEY,
      explanation TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  // One-time-per-boot cleanup: explanations generated under the old, longer
  // prompt (2-4 sentences / ~350 tokens) are stale now that the prompt is capped
  // to 2 sentences / 40-55 words. Purge anything still long so it lazily
  // regenerates (short, cheap) next time that tag's edge is clicked. Idempotent —
  // deletes zero rows once everything's already short.
  db.exec(`DELETE FROM tag_pattern_explanations WHERE length(explanation) > 300`);
  // A tag is a bare label. The paradigm says a part means what it is in tension
  // with — so every tag gets the tag it stands against. This row is that tension,
  // model-written unless source='hand', and a hand row is never overwritten.
  db.exec(`
    CREATE TABLE IF NOT EXISTS tag_tensions (
      tag TEXT PRIMARY KEY,
      against TEXT NOT NULL,
      why TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'model',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
}

// ─── Architecture Navigator: live component state, evolution ladders, generated
// "what's next" suggestions, and a build-history trail ──────────────────────────
// now_text/status/last_verified_at are recomputed from live data on every read
// (see services/architecture.js) — this table caches the result rather than
// recomputing on every request, and is what actually gets served. evolution_json
// is authored content (like BUILD_STATUS.md), seeded once and editable later.
// suggestions are Claude-generated on demand (cost-controlled — regeneration is a
// manual action, not automatic) and cached until the next regenerate call.
export function initArchitectureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS architecture_components (
      id TEXT PRIMARY KEY,
      now_text TEXT,
      status TEXT,
      last_verified_at TEXT,
      evolution_json TEXT,
      suggestions_json TEXT,
      suggestions_generated_at TEXT,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);

  // Manually-maintained mapping of commits to the component(s) they touched — the
  // deployed container has no .git access, so this can't be computed live. Going
  // forward only: seeded by hand alongside each relevant commit from now on.
  db.exec(`
    CREATE TABLE IF NOT EXISTS component_commits (
      id TEXT PRIMARY KEY,
      component_id TEXT NOT NULL,
      sha TEXT NOT NULL,
      message TEXT NOT NULL,
      committed_at TEXT NOT NULL
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_component_commits ON component_commits(component_id, committed_at)`); } catch {}
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_component_commits_sha ON component_commits(component_id, sha)`); } catch {}

  // Nodes the tech tree grows beyond the hardcoded ARCH_DATA trunk in the frontend.
  // Two provenances share the table because they are the same kind of object at
  // different confidence: 'canon' is authored by hand (or a promoted speculation),
  // 'speculative' is Claude-proposed and renders dashed until accepted. Accepting
  // is therefore an UPDATE of provenance, not a copy between tables.
  //
  // Unlike everything else in this DB, these rows are NOT regenerable from source
  // docs on boot — they are the only user-authored content here, which is why the
  // Railway volume mount matters for this table specifically.
  //
  // `fingerprint` is a sha1 of the parent + normalised name, unique per parent, so
  // re-running speculation on the same node can't pile up near-duplicate branches
  // (same dedup approach as work_suggestions).
  db.exec(`
    CREATE TABLE IF NOT EXISTS architecture_nodes (
      id TEXT PRIMARY KEY,
      territory TEXT NOT NULL,
      name TEXT NOT NULL,
      what TEXT,
      why TEXT,
      next TEXT,
      depends_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'Concept',
      provenance TEXT NOT NULL DEFAULT 'canon',
      parent_node_id TEXT,
      fingerprint TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      deleted_at TEXT
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_arch_nodes_parent ON architecture_nodes(parent_node_id)`); } catch {}
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_arch_nodes_fp ON architecture_nodes(parent_node_id, fingerprint)`); } catch {}

  // Self-updating tree (plan self-updating-tree): proposals created from finished
  // queue tasks (sync_source='queue') or from git history outside the app
  // (sync_source='git'). proposed=1 marks a node as pending human approval — the
  // tree already draws speculative nodes dashed, and accepting flips the
  // provenance to 'canon' in place. tree_sync_state remembers the last commit
  // the git watcher processed, so a rescan is incremental and free.
  try { db.exec(`ALTER TABLE architecture_nodes ADD COLUMN sync_source TEXT`); } catch {}
  try { db.exec(`ALTER TABLE architecture_nodes ADD COLUMN sync_prompt_id TEXT`); } catch {}
  try { db.exec(`ALTER TABLE architecture_nodes ADD COLUMN sync_sha TEXT`); } catch {}
  try { db.exec(`ALTER TABLE architecture_nodes ADD COLUMN proposed INTEGER NOT NULL DEFAULT 0`); } catch {}
  // Card line (services/cardLines.js): `what` is a full paragraph by contract, so
  // every surface that listed a node used to slice it mid-sentence. This is the
  // written one-liner those rows show instead.
  try { db.exec(`ALTER TABLE architecture_nodes ADD COLUMN summary TEXT`); } catch {}

  // ─── The witness (plan an-architecture-that-knows-what-it-is, section 1) ──────
  // Every node declares how the app could PROVE it exists: a file, a symbol, a
  // route, a table, or a SQL query that returns something. Required at creation
  // (architectureNodes.createNode) — this is the mechanism that stops the tech
  // tree from only ever growing, because a node that can never be proven can be
  // retired instead of accumulating forever.
  //
  // NOT architecture_node_evidence: that table links a node to a GitHub discovery
  // pick (repo_full_name, stars), which is a different thing entirely.
  //
  // witness_ok / witness_checked_at / witness_first_ok_at are written by the
  // checker (next fragment), never here. witness_first_ok_at is the node's real
  // "built on" date — the first moment the app could see the thing itself.
  try { db.exec(`ALTER TABLE architecture_nodes ADD COLUMN witness_kind TEXT`); } catch {}
  try { db.exec(`ALTER TABLE architecture_nodes ADD COLUMN witness_value TEXT`); } catch {}
  try { db.exec(`ALTER TABLE architecture_nodes ADD COLUMN witness_ok INTEGER`); } catch {}
  try { db.exec(`ALTER TABLE architecture_nodes ADD COLUMN witness_checked_at TEXT`); } catch {}
  try { db.exec(`ALTER TABLE architecture_nodes ADD COLUMN witness_first_ok_at TEXT`); } catch {}
  // Lifecycle: concept -> planned -> building -> live -> retired. Only 'concept'
  // is stored at creation; 'planned' and 'building' are DERIVED on read from a
  // queued/running work_prompts row tagged to the node (component_id), so they
  // can never drift out of date. 'live' and 'retired' are written by the witness
  // checker. No CHECK constraint: ALTER TABLE ... ADD COLUMN cannot add one in
  // SQLite, and the value is validated in architectureNodes.js instead.
  try { db.exec(`ALTER TABLE architecture_nodes ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'concept'`); } catch {}
  db.exec(`
    CREATE TABLE IF NOT EXISTS tree_sync_state (
      id INTEGER PRIMARY KEY CHECK(id=1),
      last_sha TEXT,
      last_run_at TEXT,
      last_error TEXT
    )
  `);

  // Umbrellas that are earned, not decreed (plan an-architecture-that-knows-what-it-is,
  // section 3). The five `territory` values were named BEFORE the nodes existed, so
  // "reasoning" ended up fifteen flat siblings — a label with no weight that cannot
  // absorb growth. These rows are re-derived from the nodes' own text instead
  // (services/umbrellas.js).
  //
  // `territory` deliberately stays on architecture_nodes as a legacy field: the
  // frontend's hardcoded trunk, every prompt in services/ai/appModel.js and the node
  // colouring all read it, and none of that changes here. `umbrella_id` is the new,
  // derived grouping living alongside it.
  //
  // No FK on umbrella_id, per this schema's no-cascade convention. A dangling id is
  // read as "not sorted yet" rather than an error, which is also what a brand-new
  // node looks like.
  db.exec(`
    CREATE TABLE IF NOT EXISTS architecture_umbrellas (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      blurb TEXT,
      derived_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  try { db.exec(`ALTER TABLE architecture_nodes ADD COLUMN umbrella_id TEXT`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_arch_nodes_umbrella ON architecture_nodes(umbrella_id)`); } catch {}

  // Phase 4: a Seed can be planted directly into the tree, making Idées the list
  // rendering of the same objects the tree renders spatially. Additive ALTER in a
  // try/catch per this file's convention — it throws harmlessly once applied.
  try { db.exec(`ALTER TABLE work_ideas ADD COLUMN arch_node_id TEXT`); } catch {}
  // The one line a closed seed row shows: a written summary of the whole idea,
  // so the row is not just the opening words of the notes repeated below it.
  try { db.exec(`ALTER TABLE work_ideas ADD COLUMN summary TEXT`); } catch {}

  // Card lines for cards that have no row of their own to hold one. Most of the
  // architecture trunk is hard-coded in the frontend, not in architecture_nodes,
  // so those cards have nowhere to store their line — this is that somewhere.
  // source_hash means a rewritten trunk description regenerates instead of
  // keeping a line that describes the old text.
  db.exec(`
    CREATE TABLE IF NOT EXISTS card_lines (
      kind TEXT NOT NULL,
      card_id TEXT NOT NULL,
      line TEXT NOT NULL,
      source_hash TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (kind, card_id)
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_work_ideas_node ON work_ideas(arch_node_id)`); } catch {}
}

// ─── Building blocks: evidence-backed discovery (GitHub search + AI-imagined
// proposals for QNE's own tech tree) ───────────────────────────────────────────
// Two independent flows share these tables: the curated "Discover" catalog (pure
// GitHub search results, re-ranked by feedback) and the free-text "Idea box"
// (a 2-pass AI call that returns both real repos and pure-imagined proposals).
// No cascade FKs anywhere in this schema (see architecture_nodes) and tree nodes
// are soft-deleted, so architecture_node_evidence rows are left as harmless
// orphans on node delete rather than cleaned up explicitly.
export function initDiscoverySchema(db) {
  // One row per (query_id, repo) — refreshed on a 24h TTL (see codeDiscovery.js).
  db.exec(`
    CREATE TABLE IF NOT EXISTS github_discovery_cache (
      query_id TEXT NOT NULL,
      repo_full_name TEXT NOT NULL,
      stars INTEGER NOT NULL DEFAULT 0,
      description TEXT,
      html_url TEXT,
      topics_json TEXT NOT NULL DEFAULT '[]',
      fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      rank_boost INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (query_id, repo_full_name)
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_gh_cache_query ON github_discovery_cache(query_id)`); } catch {}

  // "Useful"/"Not useful" clicks. rank_boost above is a derived, denormalised copy
  // updated whenever a feedback row is written, so results can sort with a single
  // column read instead of a join on every list.
  db.exec(`
    CREATE TABLE IF NOT EXISTS github_discovery_feedback (
      id TEXT PRIMARY KEY,
      repo_full_name TEXT NOT NULL,
      verdict TEXT NOT NULL CHECK(verdict IN ('useful','not_useful')),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_gh_feedback_repo ON github_discovery_feedback(repo_full_name)`); } catch {}

  // One row per Idea box run — saved even though the MVP has no History view yet,
  // so Phase 2 can list/rerun them without a data migration.
  db.exec(`
    CREATE TABLE IF NOT EXISTS discovery_reports (
      id TEXT PRIMARY KEY,
      idea_text TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'idea_box',
      source_id TEXT,
      queries_json TEXT NOT NULL DEFAULT '[]',
      picks_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      rerun_count INTEGER NOT NULL DEFAULT 0
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_discovery_reports_created ON discovery_reports(created_at)`); } catch {}
  // Multi-part reports (idea decomposed into sub-parts, each with its own picks) —
  // new reports write here; picks_json stays for pre-existing single-part rows.
  try { db.exec(`ALTER TABLE discovery_reports ADD COLUMN project_name TEXT`); } catch {}
  try { db.exec(`ALTER TABLE discovery_reports ADD COLUMN project_territory TEXT`); } catch {}
  try { db.exec(`ALTER TABLE discovery_reports ADD COLUMN parts_json TEXT`); } catch {}
  // Quick check verdict (see codeDiscovery.reviewInspiration): removed picks with
  // reasons, alternative groups with a best-per-group. Stored on the REPORT so it
  // follows the report wherever it is shown or reused (task panel, sections,
  // promote/accept handoff). JSON: { removed:[], groups:[], recommended:[] }.
  try { db.exec(`ALTER TABLE discovery_reports ADD COLUMN review_json TEXT`); } catch {}
  // Which generation of the world-look prompts wrote this report. 0 = written before
  // the prompts were taught to stay on the asking task's subject (those reports drift
  // toward whatever part of the app the model found most interesting, which is what
  // made a task about the Core Architecture section come back with Content-navigator
  // ideas). rewriteWorldLooks() in codeDiscovery.js uses this to find the reports that
  // still need rewriting, and to be resumable: a run that dies halfway leaves the
  // already-rewritten reports marked, so the next run picks up where it stopped.
  try { db.exec(`ALTER TABLE discovery_reports ADD COLUMN rewrite_gen INTEGER DEFAULT 0`); } catch {}

  // Written when a discovery pick (proven kind only) is planted into the tech tree —
  // links the new architecture_node back to the repo evidence that justified it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS architecture_node_evidence (
      id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL REFERENCES architecture_nodes(id),
      repo_full_name TEXT NOT NULL,
      stars INTEGER NOT NULL DEFAULT 0,
      why TEXT,
      report_id TEXT REFERENCES discovery_reports(id),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      accepted INTEGER NOT NULL DEFAULT 0
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_arch_node_evidence_node ON architecture_node_evidence(node_id)`); } catch {}

  // One row per discovery pick actually planted into the tree, of ANY kind (not
  // just proven-repo evidence above) — lets "On the Horizon" tell an already-
  // planted bold/imagined idea apart from one still living only inside a report
  // (see codeDiscovery.listUnplantedBoldPicks).
  db.exec(`
    CREATE TABLE IF NOT EXISTS discovery_pick_plants (
      report_id TEXT NOT NULL,
      part_index INTEGER NOT NULL,
      pick_index INTEGER NOT NULL,
      node_id TEXT NOT NULL REFERENCES architecture_nodes(id),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (report_id, part_index, pick_index)
    )
  `);

  // ─── One row per world idea Antoine actually applied to a card ───────────────
  // Until this table existed there was no durable record of an applied idea at
  // all, only two columns on the card that three separate things could destroy:
  //   - the running/steer path never wrote them (promptQueue.js applyInspiration),
  //     so an idea picked mid-flight left nothing but a chat message;
  //   - the follow-up path wrote them onto the NEW card, not the one they came from;
  //   - rewriteWorldLooks nulls inspire_picks_json when it replaces a report
  //     (codeDiscovery.js), erasing the history outright.
  //
  // pick_text is the load-bearing column: a SNAPSHOT of what the idea said, taken
  // at the moment it was applied. A pick has no id — its identity is its position
  // inside a report — so the text is the only thing a rewrite sweep cannot reach.
  //
  // verdict is deliberately four-valued. 'not_checked' is not a failure and must
  // never be shown as one: it is what every broken path produces (no model, a
  // truncated diff, the runner off, a guessed witness that missed).
  db.exec(`
    CREATE TABLE IF NOT EXISTS inspire_applications (
      id TEXT PRIMARY KEY,
      prompt_id TEXT NOT NULL,
      report_id TEXT NOT NULL,
      part_index INTEGER NOT NULL,
      pick_index INTEGER NOT NULL,
      pick_kind TEXT,
      pick_name TEXT,
      pick_text TEXT,
      how TEXT NOT NULL,
      witness_kind TEXT,
      witness_value TEXT,
      witness_source TEXT,
      needs_ui INTEGER,
      verdict TEXT,
      verdict_note TEXT,
      checked_at TEXT,
      fix_prompt_id TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_inspire_app_prompt ON inspire_applications(prompt_id)`); } catch {}
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_inspire_app_key ON inspire_applications(prompt_id, report_id, part_index, pick_index)`); } catch {}
}

// ─── Idea Studio conversations (plan "universal-conversations-core-architecture") ──
// One conversation per subject (architecture component / tech-tree node / seed /
// suggestion). Messages accumulate as turns; the model is called per-turn (not per
// message), and the conversation history is windowed + recap'd for cost control.
export function initConversationsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS convos (
      id TEXT PRIMARY KEY,
      subject_type TEXT NOT NULL,
      subject_id   TEXT NOT NULL,
      title TEXT,
      subject_hint TEXT,
      recap TEXT,
      turns INTEGER NOT NULL DEFAULT 0,
      work_prompt_id TEXT,
      handed_off_at TEXT,
      created_by TEXT REFERENCES users(id),
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      deleted_at TEXT
    )
  `);
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_convos_subject ON convos(subject_type, subject_id) WHERE deleted_at IS NULL`); } catch {}

  // Many subjects per conversation (plan "roaming-conversations-backend" §1).
  //
  // convos.subject_type/subject_id stay exactly as they are — NOT NULL, unique
  // while alive — so nothing about an existing card conversation changes. This
  // join table is purely additive: a conversation with NO rows here is read as
  // having its own subject_type/subject_id as its single primary (see
  // conversations.js#convoSubjectRows), which is what makes a data migration
  // unnecessary.
  //
  // A roaming conversation satisfies the two NOT NULLs with a synthetic subject:
  // subject_type='open', subject_id=<uuid>. It is unique by construction, so the
  // index above holds for it too.
  db.exec(`
    CREATE TABLE IF NOT EXISTS convo_subjects (
      convo_id     TEXT NOT NULL REFERENCES convos(id),
      subject_type TEXT NOT NULL,
      subject_id   TEXT NOT NULL,
      is_primary   INTEGER NOT NULL DEFAULT 0,
      added_at     TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (convo_id, subject_type, subject_id)
    )
  `);
  // The frontend-authored what/why/input/output an arch_component needs to be
  // describable at all (ARCH_DATA lives in the HTML, not the DB). The primary
  // subject keeps carrying it on convos.subject_hint; an attached one needs
  // somewhere of its own to put it.
  try { db.exec(`ALTER TABLE convo_subjects ADD COLUMN subject_hint TEXT`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_convo_subjects ON convo_subjects(convo_id)`); } catch {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS convo_messages (
      id TEXT PRIMARY KEY,
      convo_id TEXT NOT NULL REFERENCES convos(id),
      role TEXT NOT NULL CHECK(role IN ('user','assistant')),
      kind TEXT NOT NULL DEFAULT 'chat' CHECK(kind IN ('chat','plan')),
      text TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_convo_messages ON convo_messages(convo_id, created_at)`); } catch {}

  // A conversation may read another conversation without becoming it. References
  // and merge origins keep an exact snapshot so a later rewind/delete of the
  // source cannot silently rewrite the destination's past.
  db.exec(`
    CREATE TABLE IF NOT EXISTS convo_links (
      id TEXT PRIMARY KEY,
      target_convo_id TEXT NOT NULL REFERENCES convos(id),
      source_convo_id TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('reference','merge_origin')),
      through_message_id TEXT,
      through_created_at TEXT,
      source_title TEXT NOT NULL DEFAULT '',
      snapshot_text TEXT NOT NULL DEFAULT '',
      digest_text TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      refreshed_at TEXT,
      UNIQUE(target_convo_id, source_convo_id, kind)
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_convo_links_target ON convo_links(target_convo_id, created_at)`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_convo_links_source ON convo_links(source_convo_id)`); } catch {}
  // Chapters: a place in a long answer, saved so it can be returned to (his ask,
  // 2026-09-09 — "sometimes i dont finish reading an answer and i send another
  // one"). The row holds the message it lives in AND the passage that was
  // selected, because a message can be two thousand words and the point is the
  // precise spot inside it. `snippet` is the anchor, matched at read time rather
  // than an offset: an offset would be silently wrong the moment anything about
  // the text changed, while a passage that no longer matches simply lands on the
  // message and says nothing false.
  db.exec(`
    CREATE TABLE IF NOT EXISTS convo_marks (
      id TEXT PRIMARY KEY,
      convo_id TEXT NOT NULL REFERENCES convos(id),
      message_id TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      snippet TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_convo_marks ON convo_marks(convo_id, created_at)`); } catch {}

  // Passages — lines kept out of conversations, with the thinking about them
  // attached. Not a seed (work_ideas is an intention to build) and not a chapter
  // (convo_marks is a place to return to): a found line, kept verbatim.
  // convo_id/message_id are where it came from, kept nullable so a passage
  // outlives the conversation being deleted.
  db.exec(`
    CREATE TABLE IF NOT EXISTS saved_passages (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      convo_id TEXT,
      message_id TEXT,
      source_title TEXT,
      reading TEXT,
      read_at TEXT,
      created_by TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      deleted_at TEXT
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_saved_passages ON saved_passages(created_at DESC)`); } catch {}
  // Every rewrite a conversation made to the thing it was about — one row per
  // field, before and after. A single table rather than an "original" column on
  // each of the five subject tables: it keeps the whole history, needs no
  // per-table migration, and gives every subject the same "before this
  // conversation" view that a world idea already has.
  db.exec(`
    CREATE TABLE IF NOT EXISTS subject_edits (
      id TEXT PRIMARY KEY,
      subject_type TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      field TEXT NOT NULL,
      before_text TEXT,
      after_text TEXT,
      act TEXT,
      convo_id TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_subject_edits ON subject_edits(subject_type, subject_id, created_at)`); } catch {}

  // What a turn DID, when it was more than talking: {"act":"fold"|"more"|"reframe", ...}.
  // A column rather than a new `kind` value on purpose — `kind` carries a CHECK
  // constraint and SQLite cannot alter one, and these rows must stay kind='chat'
  // so the conversation keeps remembering them in its turn window.
  try { db.exec(`ALTER TABLE convo_messages ADD COLUMN meta TEXT`); } catch {}
  // 1 while the title is the machine's, cleared the moment the owner renames.
  // Without it, re-titling a drifted conversation would overwrite a name he chose.
  try { db.exec(`ALTER TABLE convos ADD COLUMN title_auto INTEGER NOT NULL DEFAULT 0`); } catch {}
  // Every name a conversation has carried, oldest first (his ask, 2026-10-28): the
  // title menu's Auto-title row shows how the name moved as the talk moved.
  db.exec(`
    CREATE TABLE IF NOT EXISTS convo_titles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      convo_id TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_convo_titles_convo ON convo_titles(convo_id, id)`); } catch {}

  // The memory watermark (plan "room-shared-memory"): how many of this
  // conversation's turns the fact-harvest job has already read, so it never
  // re-reads turns it has already processed.
  try { db.exec(`ALTER TABLE convos ADD COLUMN mind_seen_turns INTEGER DEFAULT 0`); } catch {}

  // The world-look watermark (plan "room-world-ideas"): how many of this
  // conversation's turns the background world-look pass has already seen, so a
  // Room conversation with no new turns since the last check doesn't re-trigger
  // a look. Same idea as mind_seen_turns above, for a different fire-and-forget job.
  try { db.exec(`ALTER TABLE convos ADD COLUMN world_look_seen_turns INTEGER DEFAULT 0`); } catch {}

  // The analogy engine (plan "the analogy engine in the Room"). Two additive
  // columns, same shape as the two watermarks above: how many turns the
  // unasked analogy pass has already read, and how the engine is steered for
  // this thread ({moves, reach, domains, when} as JSON, NULL = the defaults in
  // services/roomAnalogies.js). The arrivals themselves are messages in a side
  // conversation (subject_type 'analogy', subject_id = this convo), so there is
  // no new table and no change to convo_messages — whose `kind` column carries a
  // CHECK of ('chat','plan') that SQLite cannot alter in place anyway.
  try { db.exec(`ALTER TABLE convos ADD COLUMN analogy_seen_turns INTEGER DEFAULT 0`); } catch {}
  try { db.exec(`ALTER TABLE convos ADD COLUMN analogy_steer TEXT`); } catch {}

  // Plan "natural requests and lasting context for Room analogies": the engine's
  // living memory of what the conversation is about, refreshed after every
  // completed exchange (JSON: central relation, focus, background threads, a
  // nameless positions/relations frame — see roomAnalogies.js), plus its own
  // turn watermark so a conversation with nothing new since the last refresh
  // doesn't re-trigger one.
  try { db.exec(`ALTER TABLE convos ADD COLUMN analogy_context TEXT`); } catch {}
  try { db.exec(`ALTER TABLE convos ADD COLUMN analogy_context_seen_turns INTEGER DEFAULT 0`); } catch {}

  // The manual model picker (plan "chat-model-picker"): a sticky per-conversation
  // override of the automatic turn router, {provider, model, account} as JSON, or
  // NULL when the conversation is on Auto. Read by conversations.js#getChatLane.
  try { db.exec(`ALTER TABLE convos ADD COLUMN chat_override TEXT`); } catch {}
  // The second model of a pair (plan two-models-side-by-side): same JSON shape as
  // chat_override. Set means every send asks both and draws them in two columns.
  try { db.exec(`ALTER TABLE convos ADD COLUMN chat_override_b TEXT`); } catch {}

  // Starred threads (the Room's thread list): the few conversations he keeps coming
  // back to, held above the date groups instead of sinking as newer ones arrive.
  // Deliberately not a separate table — it is one bit per conversation, and a join
  // to read it would be more machinery than the fact deserves.
  try { db.exec(`ALTER TABLE convos ADD COLUMN starred INTEGER NOT NULL DEFAULT 0`); } catch {}

  // "Start fresh" (plan "start-fresh-keep-conversation-visible"): the timestamp
  // of the last manual compaction. When set, transcriptOf() sends only the recap
  // plus messages newer than this to the model, instead of the whole transcript
  // it still shows on screen. NULL means never compacted.
  try { db.exec(`ALTER TABLE convos ADD COLUMN compacted_at TEXT`); } catch {}
  // The fold before the last one, so ⟳ can be undone (2026-09-24).
  try { db.exec(`ALTER TABLE convos ADD COLUMN recap_prev TEXT`); } catch {}
  try { db.exec(`ALTER TABLE convos ADD COLUMN compacted_prev TEXT`); } catch {}
  try { db.exec(`ALTER TABLE convos ADD COLUMN unfoldable INTEGER NOT NULL DEFAULT 0`); } catch {}

  // Side talks (plan "side talks in the Room, and remember this"): a side talk is
  // a convo with subject_type='side', subject_id='<parentConvoId>:<uuid>' (the
  // uuid is needed because, unlike the one-per-thread analogy pane, a thread can
  // have many side talks and idx_convos_subject is unique). This column is the
  // fast lookup back to the parent — reading it out of subject_id would work too,
  // but this is what conversations.js#assemble reads on every turn.
  try { db.exec(`ALTER TABLE convos ADD COLUMN parent_convo_id TEXT`); } catch {}
  // Moved in as a side talk at a chosen moment (2026-12-09): it sees the parent only
  // up to and including this message. NULL = the whole parent, as every aside did.
  try { db.exec(`ALTER TABLE convos ADD COLUMN parent_upto_msg_id TEXT`); } catch {}

  // The board wall's watermark (plan "room-mood-board"): how many of this
  // conversation's turns the flowing wall has already searched for, so it only
  // re-searches on a beat rather than on every render. Same shape as
  // analogy_seen_turns above.
  try { db.exec(`ALTER TABLE convos ADD COLUMN wall_seen_turns INTEGER DEFAULT 0`); } catch {}

  // Clarifying questions / Interview mode (plan "room-clarifying-questions-and-
  // interview-mode"): 'normal' (the default — a model may ask one clarifying
  // question when it matters) or 'interview' (the owner asked to be questioned
  // before an answer). Per conversation, so it survives a refresh and a change
  // of answering model. A conversation with no value here reads as 'normal'.
  try { db.exec(`ALTER TABLE convos ADD COLUMN clarification_mode TEXT NOT NULL DEFAULT 'normal'`); } catch {}
  // Reach: 1 = the answer takes the farther leap (services/conversations.js#setConvoReach).
  try { db.exec(`ALTER TABLE convos ADD COLUMN reach INTEGER NOT NULL DEFAULT 0`); } catch {}
}

// ─── The Room's shared memory (`mind_facts`, plan "room-shared-memory") ───────
// One small, cheap, plain-text memory table. Any feature (the Room, the Idea
// Studio, another lane) can read from and write to it, so a fact stated once is
// known forever — no embeddings, no vector DB, no external memory service.
// "Forgetting" a fact means active=0, NEVER DELETE, so an accidental forget is
// recoverable by flipping the flag back.
export function initMindSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mind_facts (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,        -- 'about' | 'taste' | 'decision' | 'project' | 'person' | 'style'
      text TEXT NOT NULL,        -- one fact, one row, plain English, <= 240 chars
      detail TEXT,               -- longer body; NEVER injected into a prompt directly
      weight REAL DEFAULT 1,
      source_convo_id TEXT,
      source_note TEXT,
      hits INTEGER DEFAULT 0,
      last_used_at TEXT,
      created_at TEXT,
      updated_at TEXT,
      superseded_by TEXT,
      active INTEGER DEFAULT 1
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_mind_facts_active ON mind_facts(active, kind)`); } catch {}

  // Owner emphasis (plan "owner-emphasis-when-the-room-remembers-or-changes-the-core"):
  // his own note on why a remembered thing matters, and whether he marked it Central.
  // Idempotent ALTERs — old rows read back with owner_note=NULL, is_central=0.
  try { db.exec(`ALTER TABLE mind_facts ADD COLUMN owner_note TEXT`); } catch {}
  try { db.exec(`ALTER TABLE mind_facts ADD COLUMN is_central INTEGER NOT NULL DEFAULT 0`); } catch {}

  // A Core-paradigm save is his direct instruction to publish — no second review
  // gate. This table is the queue between "he pressed Save" and "the runner
  // appended it to fractal_operational_core.md and pushed develop" (Railway has no
  // git, so only the Mac runner can do that part). Stable `id` (a uuid) makes
  // publishing idempotent: a restarted runner acknowledges by id and never appends
  // the same addition twice.
  db.exec(`
    CREATE TABLE IF NOT EXISTS core_publications (
      id TEXT PRIMARY KEY,
      convo_id TEXT,
      source_type TEXT,          -- 'passage' | 'direct'
      source_text TEXT,          -- the passage or typed thought this came from
      owner_note TEXT,
      is_central INTEGER NOT NULL DEFAULT 0,
      addition TEXT NOT NULL,    -- the final, dated core-document text to append
      fact_id TEXT,              -- the mind_facts row (kind='vision') saved alongside it
      state TEXT NOT NULL DEFAULT 'pending',  -- 'pending' | 'published'
      commit_sha TEXT,
      created_at TEXT,
      published_at TEXT
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_core_pub_pending ON core_publications(state)`); } catch {}
  // Like: a passage of a Room answer marked because it is answered the way he loves.
  // Unlike Keep (saved_passages, a personal shelf) its only use is teaching the Mind
  // how he likes an answer — services/mind.js#runAnswerTaste reads both.
  db.exec(`
    CREATE TABLE IF NOT EXISTS answer_likes (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      convo_id TEXT,
      message_id TEXT,
      note TEXT,                 -- his own quick word on what he liked, optional
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      deleted_at TEXT
    )
  `);
  try { db.exec(`ALTER TABLE answer_likes ADD COLUMN note TEXT`); } catch {}
  // Subjects he is drawn to — marked "Interested" in a Room answer, or typed in the
  // Mind panel. The analogy engines reach toward a few of them, never only them.
  db.exec(`
    CREATE TABLE IF NOT EXISTS interest_subjects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'other',
      convo_id TEXT,
      message_id TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      deleted_at TEXT
    )
  `);
}

// ─── Film enrichment: TMDb metadata (synopsis, genres, keywords, cast) ────────
// Two tables, both keyed off TMDb, following the generate-once-and-cache pattern
// (see books.js / codeDiscovery.js's github_discovery_cache):
// - tmdb_enrichments: the RESULT, one row per film entity. Deliberately keyed by
//   entity_id and NOT written into entities.meta, because migrateOntology()
//   re-seeds/overwrites every entity's meta on every boot (ON CONFLICT DO UPDATE)
//   — data written into meta would be erased at the next deploy. This table
//   survives reseeds and is merged client-side at boot.
// - tmdb_cache: raw API responses keyed by request hash (search/detail), so a
//   batch re-run reuses earlier answers. 30-day TTL enforced in the service
//   (filmEnrichment.js). Negative results ("movie not found") are cached too —
//   otherwise every boot would re-query the same missing titles.
export function initFilmEnrichmentSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tmdb_enrichments (
      entity_id TEXT PRIMARY KEY REFERENCES entities(id),
      -- matched | not_found | ambiguous | error — see filmEnrichment.js for the
      -- matching rules (year-scoped search + director validation vs. meta.auteurs).
      status TEXT NOT NULL DEFAULT 'error',
      tmdb_id INTEGER,
      match_confidence INTEGER NOT NULL DEFAULT 0,
      title TEXT,
      title_en TEXT,
      original_language TEXT,
      year INTEGER,
      release_date TEXT,
      -- Overview pulled with language=en-US (the corpus is partly non-English
      -- films; the enrichment block always shows the English synopsis plus the
      -- original-language title).
      synopsis_en TEXT DEFAULT '',
      genres_json TEXT NOT NULL DEFAULT '[]',
      keywords_json TEXT NOT NULL DEFAULT '[]',
      countries_json TEXT NOT NULL DEFAULT '[]',
      cast_json TEXT NOT NULL DEFAULT '[]',
      director TEXT,
      poster_path TEXT,
      fetched_at TEXT,
      attempted_at TEXT
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tmdb_enrich_status ON tmdb_enrichments(status)`); } catch {}

  db.exec(`
    CREATE TABLE IF NOT EXISTS tmdb_cache (
      request_key TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);

  // Helper jobs — the lane that lets a server feature reach Claude at all.
  //
  // Claude lives on Antoine's Mac, not in this container (the container's own
  // read of the subscription is empty; the attached runner's is the real one).
  // So a server-side feature cannot call Claude in-process. It parks the request
  // here instead, and the local runner — which does have the subscriptions —
  // picks it up between queue polls, runs one toolless call, and posts the text
  // back.
  //
  // It began as a last resort for when every free model had failed. It is now
  // also the ordinary route for the features aimed at the SECOND subscription
  // (account='side'), which the server can reach no other way. One attempt
  // either way. Rows are disposable; nothing re-reads a finished job, so a
  // redeploy losing them costs nothing.
  db.exec(`
    CREATE TABLE IF NOT EXISTS helper_jobs (
      id TEXT PRIMARY KEY,
      feature TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      prompt TEXT NOT NULL,
      max_tokens INTEGER NOT NULL DEFAULT 800,
      model TEXT NOT NULL DEFAULT 'haiku',
      status TEXT NOT NULL DEFAULT 'queued',
      result_text TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      claimed_at TEXT,
      finished_at TEXT
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_helper_jobs_status ON helper_jobs(status, created_at)`); } catch {}
  // Read-only tool grant for the rare helper job that must CHECK something rather
  // than answer from its prompt alone (the task-card chat: "does this also cover
  // the remove button?" cannot be answered honestly without looking). NULL keeps
  // the original toolless behaviour, which is what every other caller wants.
  try { db.exec(`ALTER TABLE helper_jobs ADD COLUMN allowed_tools TEXT`); } catch {}
  // Which CLI on the Mac answers this job. 'claude' (the default, and everything
  // written before 2026-09-13) or 'codex'. The account column still says which
  // Claude subscription; it means nothing on the codex engine.
  try { db.exec(`ALTER TABLE helper_jobs ADD COLUMN engine TEXT NOT NULL DEFAULT 'claude'`); } catch {}
  // How hard the model may think on this one job — 'low' | 'medium' | 'high' for
  // Claude, plus the deeper rungs Codex accepts. NULL means "whatever the engine
  // does by default", which is every job written before the Room's own dial
  // existed (2026-09-21). The runner turns it into --effort / model_reasoning_effort.
  try { db.exec(`ALTER TABLE helper_jobs ADD COLUMN effort TEXT`); } catch {}
  // Which Claude subscription answers this job. 'main' is the account the runner
  // itself is logged into (and the one every queue coding task uses); 'side' is the
  // second, smaller subscription, reached only by handing its token to that one
  // spawn — never by writing it into the runner's own environment, which would
  // silently move the queue's coding work onto it too.
  try { db.exec(`ALTER TABLE helper_jobs ADD COLUMN account TEXT NOT NULL DEFAULT 'main'`); } catch {}
  // What KIND of work this job is. 'text' is a Claude call, which is what every
  // helper job was until now. 'repo_probe' is local git/grep on the Mac and calls
  // NO model at all — the drafting pass uses it to learn which files actually
  // exist before writing a brief, instead of instructing the model to guess. Same
  // claim/result/deadline plumbing, different work at the far end.
  try { db.exec(`ALTER TABLE helper_jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'`); } catch {}
  // How long the RUNNER is allowed to spend on this one job, in ms. Null means
  // "use the lane's default", which is right for the cheap rescues the helper lane
  // was built for. It is wrong for the architecture umbrella derivation: grouping
  // 79 nodes in one call takes longer than the 120s default, so every attempt died
  // at exactly 120s with the caller still waiting — the model was working, the
  // runner just stopped listening. Set by the caller via helperWaitMs.
  try { db.exec(`ALTER TABLE helper_jobs ADD COLUMN timeout_ms INTEGER`); } catch {}

  // Git work the SERVER wants doing but cannot do: it runs in a Railway container
  // with no git repository, so publishing a finished task (merge the branch onto the
  // trunk, push it) has to happen on Antoine's Mac, where the checkout and the local
  // runner live. Same claim/result shape as helper_jobs above.
  //
  // A separate table rather than a `kind` on helper_jobs because these are the
  // opposite kind of row: helper jobs are disposable and nobody re-reads them, while
  // these must survive a redeploy (they are the record of what went live), nobody
  // waits on them in-process, and they need a global one-at-a-time lock that would be
  // wrong for text jobs.
  db.exec(`
    CREATE TABLE IF NOT EXISTS git_jobs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,                       -- 'ship' | 'undo'
      review_id TEXT NOT NULL,
      branch TEXT,
      head_sha TEXT,                            -- ship: the commit expected at the branch tip
      merge_commit TEXT,                        -- undo: the commit to reverse
      commit_subject TEXT,
      status TEXT NOT NULL DEFAULT 'queued',    -- queued|running|done|failed|cancelled
      attempts INTEGER NOT NULL DEFAULT 0,
      result TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      claimed_at TEXT,
      heartbeat_at TEXT,
      finished_at TEXT
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_git_jobs_status ON git_jobs(status, created_at)`); } catch {}
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_git_jobs_review ON git_jobs(review_id, created_at)`); } catch {}

  // Small, single-row odds and ends that do not earn a table of their own — right
  // now, the plain-English write-up of "built on the server, no way to use it yet"
  // (services/reachability.js), cached against the exact set of endpoints it
  // describes so it is written once and not on every page load.
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);

  // The runner's last Claude-usage reading, persisted. It used to live only in a
  // module variable, so every redeploy blanked the app's usage bar even though
  // the runner re-reports it every 5s — and a multi-instance container could
  // answer /api/agent/usage from a process that had never seen a claim poll.
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN runner_usage_json TEXT NOT NULL DEFAULT '{}'`); } catch {}
  try { db.exec(`ALTER TABLE ai_settings ADD COLUMN runner_usage_at TEXT`); } catch {}
}

// ─── The Room's board (plan "room-mood-board") ────────────────────────────────
// A conversation's own wall of images, films, books, quotes and side talks — kept
// with one tap, never asked to explain itself. See services/board.js.
export function initBoardSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS board_cards (
      id TEXT PRIMARY KEY,
      convo_id TEXT NOT NULL,
      -- 'image' | 'still' | 'poster' | 'book' | 'quote' | 'side' | 'note' — a plain
      -- TEXT column with NO CHECK constraint on purpose: convo_messages.kind has one
      -- and SQLite cannot alter a CHECK in place, which has already cost this
      -- project a workaround (see initConversationsSchema's meta column comment).
      kind TEXT NOT NULL,
      col INTEGER NOT NULL DEFAULT 0,
      pos REAL NOT NULL DEFAULT 0,
      payload TEXT,
      source_message_id TEXT,
      -- The line of the conversation the card answers, and why — filled in once by
      -- services/boardRhyme.js#rhymeFor right after the keep. Never asked of him.
      passage TEXT,
      rhyme TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      deleted_at TEXT
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_board_cards_convo ON board_cards(convo_id, col, pos)`); } catch {}

  // Raw search-response cache for services/imageSources.js (TMDB stills/posters,
  // Art Institute of Chicago, Wikimedia Commons) — one table for all three
  // sources, same generate-once-and-cache pattern as tmdb_cache above. Image
  // FILES are never stored here, only the API responses that name them.
  db.exec(`
    CREATE TABLE IF NOT EXISTS image_search_cache (
      key TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
}

// Papers and app ideas: durable collections and resumable work, outside chat history.
export function initRecommendationsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recommendation_collections (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL,
      automatic INTEGER NOT NULL DEFAULT 1, steering TEXT NOT NULL DEFAULT '',
      due_at INTEGER NOT NULL DEFAULT 0, last_auto INTEGER NOT NULL DEFAULT 0,
      fingerprint TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS recommendation_contexts (
      convo_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, prefix_hash TEXT NOT NULL,
      offset INTEGER NOT NULL, summary TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recommendations (
      id TEXT PRIMARY KEY, collection_id TEXT NOT NULL REFERENCES recommendation_collections(id),
      request_id TEXT NOT NULL, title TEXT NOT NULL, sentence TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '',
      dedupe TEXT NOT NULL, rationale TEXT NOT NULL DEFAULT '', sources TEXT NOT NULL DEFAULT '[]',
      dismissed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      UNIQUE(collection_id,dedupe)
    );
    CREATE TABLE IF NOT EXISTS recommendation_requests (
      id TEXT PRIMARY KEY, collection_id TEXT NOT NULL REFERENCES recommendation_collections(id),
      instruction TEXT NOT NULL, manual INTEGER NOT NULL DEFAULT 0, target INTEGER,
      delivered INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'queued',
      rounds INTEGER NOT NULL DEFAULT 0, empty_rounds INTEGER NOT NULL DEFAULT 0,
      context TEXT, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS recommendation_requests_pending ON recommendation_requests(status,retry_at);
    CREATE TABLE IF NOT EXISTS recommendation_search_cache (
      key TEXT PRIMARY KEY, body TEXT NOT NULL, fetched_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recommendation_discussions (
      recommendation_id TEXT NOT NULL REFERENCES recommendations(id), parent_id TEXT NOT NULL,
      side_id TEXT NOT NULL, PRIMARY KEY(recommendation_id,parent_id)
    );
  `);
}

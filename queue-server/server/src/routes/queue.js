// Routes for the work queue — subset of §9's HTTP contract, backed by promptQueue.js.
import { Router } from 'express';
import * as queue from '../services/promptQueue.js';
import { listOpenCodeModels, listAiRouterModels, defaultOpenCodeModel } from '../services/providers/index.js';
import { resolveBin as resolveClaudeBin } from '../services/providers/claudeCode.js';
import { findAgentTask, execOutputBytes, getExecTimeoutMinutes, isLocalExecution, runnerStatus, attemptCapMsFor } from '../services/taskRunner.js';
import { latestReviewForPrompt } from '../services/reviewRunner.js';
import { shipStateFor, shipStateForBlocked } from '../services/gitJobs.js';
import { gapCountsByPrompt } from '../services/inspireLanding.js';
import { getAiSettings, updateAiSettings } from '../services/ai/text.js';
import { getProviderCatalog, listProviders } from '../services/ai/catalog.js';
import { feedCompletedToRecommender } from '../services/workSuggestions.js';
import { asyncHandler } from '../lib/asyncHandler.js';

export function queueRoutes() {
  const router = Router();

  router.get('/providers', async (req, res) => {
    // Execution-provider picker data for the New-prompt form: the OpenCode model
    // list (free first — sorted by the discovery code) plus a cheap liveness
    // signal for each provider so the UI can show what's actually runnable.
    const discovery = await listOpenCodeModels({ force: req.query.force === '1' }).catch((e) => ({ models: [], error: e.message }));
    // Curated default for NEW tasks (plan B): step 1 of the Go chain when the
    // live list has it, else the free floor. The New-prompt form preselects it.
    let defaultModel = null;
    try { defaultModel = await defaultOpenCodeModel(); } catch {}
    let aiRouterModels = [];
    let aiRouterError = null;
    try { aiRouterModels = listAiRouterModels(); } catch (e) { aiRouterError = e.message; }
    // Google AI Studio's curated model list (the manual model picker, plan
    // "chat-model-picker") — straight from the same catalogue ai/text.js resolves
    // providers/models against, so the picker can never offer an id the backend
    // would reject. Available only once the key is actually set.
    const googleCatalog = getProviderCatalog('google-ai-studio');
    // Same for OpenAI, so the Room's picker can offer gpt-4.1 by its real id.
    // 'available' is the key being set, exactly as Google's is — whether the
    // monthly budget still has room is a separate, later refusal.
    const openaiCatalog = getProviderCatalog('openai');
    const runner = runnerStatus() || {};
    res.json({
      claude: {
        available: !!(process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.CLAUDE_BIN),
        bin: resolveClaudeBin(),
        // The second Claude subscription (plan "chat-model-picker"): a helper-job
        // lane reachable only when its own token is present on the Mac runner, not
        // via CLAUDE_CODE_OAUTH_TOKEN (that is the main account's token).
        //
        // Read the RUNNER, not this process's env. That token is deliberately never
        // set on Railway (AGENT_MEMORY.md, "Model & account lanes"), so in
        // production the env check alone was always false — and the Room greyed
        // "Claude (2nd)" out even though the lane works: ai/text.js's claude-side
        // branch never calls Claude here, it parks a helper job for the Mac runner,
        // which spawns the CLI with that token. The env check stays first for the
        // case where the server IS the Mac (local dev, `oc preview`).
        secondAccountAvailable: !!process.env.CLAUDE_SIDE_OAUTH_TOKEN || !!runner.side_account,
      },
      // Codex, like the second Claude account, lives on the Mac and is reachable
      // only while the runner is attached — so the runner is what decides whether
      // this lane is offered, never an env var in the container.
      codex: {
        available: !!runner.connected,
        models: ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-reserve']
          .map((id) => ({ id })),
      },
      opencode: {
        // The runner's own report wins when it's attached: its OpenCode is logged
        // into providers (Google, Alibaba, …) this container's bare install never
        // is, so the container's own discovery undercounts the real free-model
        // list. Fall back to that discovery only while no runner is reporting in.
        available: (runner.opencode_models?.length > 0) || discovery.models.length > 0 || !discovery.error,
        models: (runner.opencode_models?.length > 0) ? runner.opencode_models : discovery.models,
        defaultModel,
        error: discovery.error || null,
      },
      aiRouter: {
        available: aiRouterModels.length > 0,
        models: aiRouterModels,
        error: aiRouterError,
        // Master switch for file-editing tools on these providers (plan
        // free-model-file-tools.md) — off by default, env-only, so the composer's
        // per-task checkbox doesn't even exist until this is deliberately turned on.
        toolsAllowed: process.env.ALLOW_AI_ROUTER_TOOLS === '1',
      },
      google: {
        available: !!process.env.GOOGLE_AI_STUDIO_API_KEY,
        models: googleCatalog ? googleCatalog.models.map((m) => ({ id: m.id, codingRank: m.codingRank })) : [],
      },
      openai: {
        available: !!process.env.OPENAI_API_KEY,
        models: openaiCatalog ? openaiCatalog.models.map((m) => ({ id: m.id, codingRank: m.codingRank })) : [],
      },
      // Every other free provider whose key is set, so the Room's model picker
      // offers a new lane the moment a key lands in the environment instead of
      // waiting for someone to add a hardcoded option for it. Google and OpenAI
      // keep their own blocks above — they were here first and the frontend reads
      // them by name.
      freeApi: listProviders({ availableOnly: true, includeMetered: false })
        .filter((p) => p.id !== 'google-ai-studio')
        .map((p) => ({ id: p.id, label: p.label, models: p.models.map((m) => ({ id: m.id, codingRank: m.codingRank })) }))
        .filter((p) => p.models.length)
        // The uncensored paid lane (2026-12-31), offered only when its switch is on.
        .concat(process.env.OPENROUTER_PAID_KEY && process.env.ALLOW_OPENROUTER_PAID === '1'
          ? listProviders({ includeMetered: true }).filter((p) => p.id === 'openrouter')
            .map((p) => ({ id: p.id, label: p.label, models: p.models.map((m) => ({ id: m.id, codingRank: m.codingRank })) }))
          : []),
    });
  });

  // AI Settings panel (plan Part 7R step 8): per-feature model defaults, quota
  // policy, and live cooldown state. Backed by the same ai_settings row the
  // ai/text.js seam reads on every generation call.
  router.get('/ai-settings', (req, res) => {
    res.json(getAiSettings());
  });

  router.put('/ai-settings', asyncHandler(async (req, res) => {
    const { defaults, policy, queue, intel, studioPersona } = req.body || {};
    // Warm the model-discovery cache first: the queue-default model is checked against
    // it (isSpendFree), and a cold cache would refuse a perfectly good free model.
    // Cached for 5 minutes, so this costs nothing on a normal save.
    if (queue && typeof queue.defaultModel === 'string' && queue.defaultModel.trim()) {
      await listOpenCodeModels().catch(() => null);
    }
    res.json(updateAiSettings({ defaults, policy, queue, intel, studioPersona }));
  }));

  router.get('/prompts', (req, res) => {
    const space = req.query.space || 'fmcns';
    // Asked once per request, not per prompt: whether a runner is attached decides
    // between "going live" and "waiting for your Mac" for every finished task.
    const runnerConnected = runnerStatus().connected;
    // Same once-per-request rule: how many picked world ideas are sitting unusable
    // on each card, in one grouped query (services/inspireLanding.js). The Flow
    // turns a nonzero count into the amber ✨ badge on the finished card.
    const ideaGaps = gapCountsByPrompt();
    const prompts = queue.listPrompts({ space }).map((p) => {
      // Surface the RUNNING task's process state (run_state + heartbeat) so the UI
      // can tell a wedged agent from a busy one — plan Part 3. Null for prompts
      // with no live agent task.
      const task = p.agent_task_id ? findAgentTask(p.agent_task_id) : null;
      const running = p.status === 'running';
      const messages = queue.listMessages(p.id);
      return {
        ...p,
        pending_question: p.pending_question ? JSON.parse(p.pending_question) : null,
        messages,
        // The three-line outcome the card shows for a finished task, so the Flow
        // reads as a list of results rather than a list of statuses. Derived from
        // the thread (which keeps the full report) — see promptQueue.resultLineFor.
        result_line: queue.resultLineFor(p, messages),
        run_state: task?.run_state ?? null,
        heartbeat_at: task?.heartbeat_at ?? null,
        // Which models this task has actually been through. Tracked in the DB
        // since the fallback chain existed, but never sent to the UI — so a
        // model switch was invisible unless you read the raw stream log.
        tried_models: task?.tried_models ?? null,
        // Work-meter data for the UI's progress bar: real output volume so far,
        // plus the run's time budget (both only meaningful while running).
        output_bytes: running ? execOutputBytes(p.agent_task_id) : null,
        // The attempt's real time limit, in minutes. In local mode this is the
        // tier-based cap the runner is actually handed in its claim payload
        // (taskRunner.attemptCapMsFor), so the number shown is the number
        // enforced — it used to be null here because the runner's old limits were
        // flat and per-attempt, and drawing a bar against a deadline nothing
        // enforced was worse than showing nothing.
        timeout_minutes: !running ? null
          : isLocalExecution() ? Math.round(attemptCapMsFor(p.task_tier) / 60_000)
          : getExecTimeoutMinutes(),
        // What happened to this task's work after it finished: is it live in the
        // app, on its way, refused, or waiting for the Mac. Before this the answer
        // existed nowhere in the UI, so a finished task looked identical whether it
        // had been published or silently thrown away.
        // A blocked task has no review to read, so it falls back to the runner's own
        // measurements (services/gitJobs.js#shipStateForBlocked) — which is how a card
        // can finally say "nothing was built" instead of showing nothing at all.
        //
        // preview_required overrides all of that, in every status, for as long as no
        // review exists yet: this flag's whole point is that the task never auto-ships,
        // so the card must say so honestly the entire time it's waiting, not only once
        // a preview happens to be running (plan "local-preview-and-deploy"). The moment
        // a review row exists (Deploy called manual-complete), the normal states above
        // take back over.
        ship: (() => {
          const normal = p.status === 'done' || p.status === 'blocked'
            ? (shipStateFor(latestReviewForPrompt(p.id), { runnerConnected })
               || (p.status === 'blocked' ? shipStateForBlocked(task) : null))
            : null;
          if (p.preview_required && p.status !== 'cancelled' && !(normal && normal.review_id)) {
            return {
              review_id: null, merge_commit: null, files: 0, insertions: 0, deletions: 0, at: null, notes: [],
              state: 'previewing',
              message: 'Waiting for a local preview before this ships — run `oc preview` and press Deploy when it looks right.',
            };
          }
          return normal;
        })(),
        // Why it blocked, and the same thing in words. Only ever set from what the
        // runner reported — an unlabelled failure stays unlabelled rather than being
        // guessed at from the report text.
        blocked_reason: p.blocked_reason || null,
        blocked_why: queue.blockedWords(p.blocked_reason),
        // Picked world ideas proven not usable, with no fix queued yet. Only a
        // proven gap counts — 'not_checked' is a missing answer, not a finding,
        // and must never put a warning mark on a card.
        idea_gaps: ideaGaps[p.id] || 0,
      };
    });
    res.json({
      prompts,
      queue_paused: queue.getQueuePauseState().paused,
      queue_paused_at: queue.getQueuePauseState().paused_at,
      queue_paused_reason: queue.getQueuePauseState().reason,
    });
  });

  router.post('/prompts', async (req, res) => {
    let row;
    try {
      row = await queue.createPrompt({ ...req.body, created_by: req.user?.sub || 'antoine' });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    // The response for the CREATE is sent before advanceQueue() runs — advanceQueue can
    // spawn a process and touch disk, so a failure in it must never try to send a second
    // response onto a request that's already been answered (that used to crash the
    // process with ERR_HTTP_HEADERS_SENT and silently strand the item at 'queued').
    res.status(201).json(row);
    try {
      queue.advanceQueue();
    } catch (e) {
      console.error('advanceQueue failed after prompt creation (prompt still queued, will retry on next advance):', e.message);
    }
  });

  router.patch('/prompts/:id', (req, res) => {
    const row = queue.updatePrompt(req.params.id, req.body || {});
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.json(row);
  });

  // Retry means create a linked continuation. The stopped attempt stays in Done
  // with its report; the new row is the only one that can move through the queue.
  router.post('/prompts/:id/retry', asyncHandler(async (req, res) => {
    try {
      const out = await queue.retryPrompt(req.params.id, {
        created_by: req.user?.sub || 'antoine',
        provider: req.body?.provider,
        provider_model: req.body?.provider_model,
        preset: req.body?.preset,
        account: req.body?.account,
      });
      if (!out) return res.status(404).json({ error: 'not_found' });
      res.status(out.existing ? 200 : 201).json(out);
      if (!out.existing) queue.advanceQueue();
    } catch (e) {
      res.status(e.code === 'not_finished' ? 400 : 500).json({ error: e.message });
    }
  }));

  // Create a group umbrella (a plan filed in parts). Thin wrapper delegating to
  // promptQueue.createGroup — same auth/shape as POST /prompts, is_group handled
  // inside the service. The umbrella is parked and never dispatched on its own.
  //
  // AWAITED, unlike when this shipped. createGroup is async (createPrompt is), so the
  // un-awaited version serialised a pending Promise: every caller got HTTP 201 and a body
  // of `{}`, and any failure inside became an unhandled rejection nobody saw. A create
  // that cannot fail visibly is worse than one that cannot succeed — see POST /prompts
  // just above, which has always awaited.
  router.post('/prompts/group', async (req, res) => {
    let row;
    try {
      row = await queue.createGroup({ ...req.body, created_by: req.user?.sub || 'antoine' });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    if (!row?.id) return res.status(500).json({ error: 'the umbrella was not created' });
    res.status(201).json(row);
  });

  // Hand to the Hive. Deleting a finished card is the moment the work is declared
  // over, so that is where the ledger of labelled examples gets fed — the "Clear done"
  // button this used to hang off was removed in 4142889 and left the whole backend
  // (work_completed_examples, buildContextDigest, suggestionStaleReason) starved.
  // Must run BEFORE deletePrompt sets deleted_at, since the feed reads work_prompts by
  // id. INSERT OR IGNORE + the unique index on prompt_id make it idempotent, and a
  // failed feed must never stop the delete.
  router.delete('/prompts/:id', (req, res) => {
    const row = queue.getPrompt(req.params.id);
    let fed = 0;
    if (row && ['done', 'cancelled'].includes(row.status)) {
      try { fed = feedCompletedToRecommender([row.id]).fed || 0; } catch {}
    }
    const ok = queue.deletePrompt(req.params.id);
    if (!ok) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true, fed });
  });

  router.post('/prompts/reorder', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    res.json({ prompts: queue.reorderPrompts(ids) });
  });

  router.post('/prompts/:id/seen', (req, res) => {
    const row = queue.markSeen(req.params.id);
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true });
  });

  // Purpose summary for a task's detail view: 3-5 plain-language bullets on what
  // the task is FOR. Normally pre-generated in the background (createPrompt /
  // finishPrompt eager hooks) so it's already cached when the task is opened —
  // this lazy path only serves the rare first-open race or a failed eager pass.
  // Cached on the row; in-flight dedup shared with the eager hooks.
  router.post('/prompts/:id/summarize', async (req, res) => {
    try {
      const out = await queue.summarizePrompt(req.params.id);
      if (!out) return res.status(404).json({ error: 'not_found' });
      res.json(out);
    } catch (e) {
      res.status(502).json({ error: 'summary_failed', message: e.message });
    }
  });

  router.post('/prompts/:id/first', (req, res) => {
    const row = queue.moveToFront(req.params.id);
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.json(row);
  });

  // Escape hatch for a task frozen in a preparation step (see sweepStuckStages).
  // The 60s sweep clears these on its own after 10 minutes; this is the button
  // for when the owner is looking right at it and does not want to wait.
  router.post('/prompts/:id/unstick', (req, res) => {
    const row = queue.unstickPrompt(req.params.id);
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.json(row);
  });

  router.post('/prompts/:id/pause', (req, res) => {
    const row = queue.pausePrompt(req.params.id);
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.json(row);
  });

  router.get('/prompts/:id/messages', (req, res) => {
    res.json({ messages: queue.listMessages(req.params.id) });
  });

  router.post('/prompts/:id/clear-context', (req, res) => {
    const row = queue.clearContext(req.params.id);
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.json(row);
  });

  // Retroactive plan-first drafting for a task created before that feature existed.
  router.post('/prompts/:id/backfill-plan', asyncHandler(async (req, res) => {
    const row = await queue.backfillPlan(req.params.id);
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.json(row);
  }));

  // Optional World Ideas for a task. Nothing runs at creation or in a background
  // sweep; refresh is the explicit "Look at the world" action on the task card.
  router.get('/prompts/:id/inspiration', (req, res) => {
    const out = queue.inspirationPayload(req.params.id);
    if (!out) return res.status(404).json({ error: 'not_found' });
    res.json(out);
  });

  router.post('/prompts/:id/inspiration/refresh', asyncHandler(async (req, res) => {
    const row = await queue.refreshInspiration(req.params.id);
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.json(row);
  }));

  router.post('/prompts/:id/inspiration/skip', asyncHandler(async (req, res) => {
    const row = await queue.skipInspiration(req.params.id);
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.json(row);
  }));

  // Plan-first drafting stage ("Drafting plan…" on the card): lets Antoine
  // drop the wait and run the task on its raw submitted text right away.
  router.post('/prompts/:id/skip-plan', asyncHandler(async (req, res) => {
    const row = await queue.skipPlanDraft(req.params.id);
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.json(row);
  }));

  // Persist the panel's current ticks without applying them, so leaving the
  // task and coming back later (even after a page reload) restores the
  // selection instead of losing it.
  router.post('/prompts/:id/inspiration/select', (req, res) => {
    const row = queue.setInspireSelection(req.params.id, req.body?.picks || []);
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.json(row);
  });

  router.post('/prompts/:id/inspiration/apply', asyncHandler(async (req, res) => {
    const row = await queue.applyInspiration(req.params.id, req.body || {});
    if (!row) return res.status(404).json({ error: 'not_found' });
    if (row.error) return res.status(400).json({ error: row.error });
    res.json(row);
  }));

  // One-off migration: shorten the descriptions of world-look reports created
  // before the "one short sentence" rule. Idempotent — cheap model calls only
  // for reports that still have long descriptions.
  router.post('/inspiration/condense-existing', asyncHandler(async (req, res) => {
    const out = await queue.condenseExistingInspiration();
    res.json(out);
  }));

  router.post('/prompts/:id/reply', asyncHandler(async (req, res) => {
    const out = await queue.replyToPrompt(req.params.id, {
      text: req.body?.text, userId: req.user?.sub, placement: req.body?.placement === 'back' ? 'back' : 'front',
    });
    if (!out) return res.status(404).json({ error: 'not_found' });
    if (out.error === 'running') return res.status(409).json({ error: 'running' });
    if (out.error) return res.status(400).json({ error: out.error });
    res.status(201).json(out.prompt);
  }));

  // Instant conversational reply (plan: cheap-by-design queue). Posts the user
  // message to the thread, asks a free model (fast floor, or the strongest free
  // model for deep-tier tasks) to answer using the full thread as context, and
  // posts the answer back to the thread — seconds, no agent launch. If the task
  // is currently running, the same text is ALSO forwarded to the live run as a
  // steer so a directive reaches the agent immediately while the answer lands
  // in-thread for reference.
  router.post('/prompts/:id/reply/chat', asyncHandler(async (req, res) => {
    const out = await queue.chatReplyToPrompt(req.params.id, {
      text: req.body?.text, userId: req.user?.sub,
    });
    if (!out) return res.status(404).json({ error: 'not_found' });
    if (out.error) return res.status(400).json({ error: out.error });
    res.status(201).json(out);
  }));

  router.post('/prompts/:id/message', (req, res) => {
    const out = queue.steerPrompt(req.params.id, { text: req.body?.text, userId: req.user?.sub });
    if (!out) return res.status(404).json({ error: 'not_found' });
    if (out.error === 'not-running') return res.status(409).json({ error: 'not-running' });
    if (out.error) return res.status(400).json({ error: out.error });
    res.status(201).json({ ...out.prompt, delivered: out.delivered });
  });

  router.post('/prompts/advance', (req, res) => {
    const out = queue.advanceQueue();
    res.json({ started: out.started ? out.started.prompt : null, startedCount: out.startedCount, reason: out.reason });
  });

  router.get('/queue/pause', (req, res) => res.json(queue.getQueuePauseState()));
  router.post('/queue/pause', (req, res) => {
    const body = req.body || {};
    res.json(body.paused === false ? queue.resumeQueue() : queue.pauseQueue({ reason: body.reason }));
  });

  return router;
}

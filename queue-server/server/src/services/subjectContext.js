// Subject registry for the Idea Studio conversation feature (plan
// "universal-conversations-core-architecture" §4).
//
// Each subject type registers itself here: how to load its data, what its
// description block says (the "what would this actually do for me?" answer that
// gets re-sent every turn), and an optional handoff hook that writes the
// owner-row back-reference after the conversation produces a queue task.
//
// subject_hint is the frontend-authored prose (what/why/input/output) sent by
// the client on the first message — the server cannot describe an architecture
// component without it, since ARCH_DATA lives in the HTML file, not the DB.

import * as ideas from './workIdeas.js';
import * as suggestions from './workSuggestions.js';
import { getComponents, getComponentHistory } from './architecture.js';
import * as archNodes from './architectureNodes.js';
import { getReport } from './codeDiscovery.js';
import { NOTE_PREFIX } from './knowledgeDocs.js';

// Lazy import: promptQueue pulls in the whole queue machinery; loading it at
// module init would make conversations import-heavy. Only needed for tasks.
let promptQueue = null;
function pq() {
  if (!promptQueue) promptQueue = import('./promptQueue.js');
  return promptQueue;
}

// Condensed world-look digest for conversations: one description line + the
// three shelves trimmed to their essentials, chosen picks marked. Short enough
// to live inside the system prompt without eating the turn budget.
function condensedInspiration(report, picks) {
  if (!report) return null;
  const chosen = new Set((picks || []).map(p => `${p.part_index}:${p.pick_index}`));
  const lines = [];
  (report.parts || []).slice(0, 3).forEach((part, pi) => {
    if (part.description) lines.push(`Idea: ${String(part.description).slice(0, 240)}`);
    (part.picks || []).forEach((pick, i) => {
      const mark = chosen.has(`${pi}:${i}`) ? ' [CHOSEN]' : '';
      if (pick.kind === 'open') lines.push(`- open project ${pick.repo || '?'}${mark}: ${String(pick.why_fits || '').slice(0, 140)}`);
      else if (pick.kind === 'hidden') lines.push(`- hidden product ${pick.name || '?'}${mark}: ${String(pick.lesson || pick.what || '').slice(0, 140)}`);
      else if (pick.kind === 'bold') lines.push(`- bold idea ${pick.name || '?'}${mark}: ${String(pick.vision || '').slice(0, 220)}`);
    });
  });
  return lines.join('\n');
}

const registry = new Map();

export function registerSubject(type, spec) {
  registry.set(type, spec);
}

export function subjectSpec(type) {
  return registry.get(type) || null;
}

// Build the full context block that gets prepended to the system prompt for a
// conversation about `type`/`subjectId`. Returns { title, contextText, tools,
// handoff, compare } | { error }. `compare` (optional) collects the enrichment
// ideas attached to the subject for the /compare command.
export async function buildSubjectContext(db, type, subjectId, hint) {
  const spec = registry.get(type);
  if (!spec) return { error: 'unknown_subject_type' };
  // The client sends the hint as JSON and the route stores/forwards the raw
  // string, so every describe() that read h.what / h.why off it was reading
  // properties of a string and getting undefined.
  if (typeof hint === 'string' && hint.trim().startsWith('{')) {
    try { hint = JSON.parse(hint); } catch { /* not JSON after all — pass it through */ }
  }
  const subject = spec.load(db, subjectId, hint);
  if (!subject) return { error: 'not_found' };

  const title = spec.title
    ? spec.title(db, subjectId, hint)
    : (subject.title || subject.name || subjectId);

  const contextText = await spec.describe(subject, hint);

  return {
    title,
    contextText,
    tools: spec.tools || [],
    handoff: spec.handoff || null,
    dispatch: spec.dispatch || null,
    compare: spec.compareItems
      ? async () => {
          const out = await spec.compareItems(db, subjectId, subject, hint);
          return out || { items: [], note: 'No enrichment ideas attached yet.' };
        }
      : null,
  };
}

// ─── Subject registrations ──────────────────────────────────────────────
// Each registers at module load. The services own their own DB rows, so `load`
// is a thin query delegate — the registry owns the shape, the services own the data.

// ─── 'open' — a conversation about nothing in particular ────────────────────
// The roaming door into the same engine (plan "roaming-conversations-backend").
// Its subject_id is a uuid nobody looks up: it exists only so convos' two NOT
// NULL columns and their unique index keep holding without a destructive
// migration. Cards get attached to it afterwards via convo_subjects.
//
// describe() deliberately returns NOTHING card-shaped. The standing project map
// is already the first block of every turn (projectMapBlock() in
// conversations.js#buildTurnPrompt) — repeating it here would double a ~10k-token
// block and break the caching prefix it exists to protect.
registerSubject('open', {
  label: 'Open conversation',
  load: (db, id) => ({ id }),
  title: (db, id, hint) => {
    const h = (typeof hint === 'string' ? hint : hint?.title) || '';
    return String(h).trim().slice(0, 80) || 'Open conversation';
  },
  describe: () => `This conversation is not about one card. It is a room to think in: the project's own subject (entities read as fractal consciousness systems — a film, a character and a country as one object at different scales) and what this app should become. Nothing has to be decided. Cards can be attached to it at any point, and any that are appear below.`,
  handoff: () => {
    // Nothing owns a roaming conversation — the link lives on the convo row.
    return;
  },
});


// ─── 'side' — a side talk beside a Room conversation ─────────────────────────
// (plan "side talks in the Room, and remember this"). Its subject_id is
// '<parentConvoId>:<uuid>' — synthetic, like 'open''s, and unique for the same
// reason. describe() stays short because the actual background — the WHOLE
// parent conversation — rides in its own block (conversations.js#parentTranscriptBlock),
// not here, so the two never say the same thing twice.
registerSubject('side', {
  label: 'Side talk',
  load: (db, id) => ({ id }),
  title: (db, id, hint) => {
    const h = (typeof hint === 'string' ? hint : hint?.title) || '';
    return String(h).trim().slice(0, 80) || 'Side talk';
  },
  describe: () => `This is a SIDE TALK — a small, separate conversation he opened beside a main one, to work out a tangent or a clarification without lengthening or polluting the main thread. The whole main conversation it stepped out of is given to you below as background, not as the subject: answer what is actually asked here, using that background only where it helps.`,
  handoff: () => {
    return;
  },
});

registerSubject('seed', {
  label: 'Seed',
  load: (db, id, hint) => {
    if (!db) return null;
    const row = db.prepare(`SELECT * FROM work_ideas WHERE id=? AND deleted_at IS NULL`).get(id);
    if (!row) return null;
    const queuedCount = db.prepare(`SELECT COUNT(*) AS n FROM work_ideas WHERE work_prompt_id IS NOT NULL AND deleted_at IS NULL`).get().n;
    return { ...row, other_seed_count: queuedCount };
  },
  title: (db, id) => {
    const row = db?.prepare(`SELECT title FROM work_ideas WHERE id=?`).get(id);
    return row?.title || id;
  },
  describe: (subject) => {
    let s = `This is a Seed — a note you saved to think about later. `;
    s += `Title: "${subject.title}". `;
    if (subject.notes) s += `Notes: ${subject.notes}. `;
    s += `It has not been turned into a task yet. `;
    if (subject.work_prompt_id) s += `It is already queued as a task. `;
    if (subject.arch_node_id) s += `It has been planted into the tech tree. `;
    return s;
  },
  handoff: (db, convoId, subjectId, promptId) => {
    db.prepare(`UPDATE work_ideas SET work_prompt_id=? WHERE id=? AND work_prompt_id IS NULL`).run(promptId, subjectId);
  },
});

registerSubject('suggestion', {
  label: 'Suggestion',
  load: (db, id) => {
    return db?.prepare(`SELECT * FROM work_suggestions WHERE id=? AND deleted_at IS NULL`).get(id);
  },
  title: (db, id) => {
    const row = db?.prepare(`SELECT title FROM work_suggestions WHERE id=?`).get(id);
    return row?.title || id;
  },
  describe: async (subject) => {
    let s = `This is a Suggestion — Claude proposed it as work to do. `
      + `Title: "${subject.title}". `
      + `Area: ${subject.area || 'general'}. Kind: ${subject.kind || 'chantier'}. `
      + `Rationale: ${subject.rationale || 'none given'}. `
      + `It has not been accepted yet.`;
    if (subject.work_prompt_id) {
      s += ` It is already queued as a task.`;
      try {
        const queue = await pq();
        const insp = queue.inspirationPayload(subject.work_prompt_id);
        if (insp?.report) {
          const digest = condensedInspiration(insp.report, insp.picks);
          if (digest) s += `\nIts queued task's world-look ideas (real projects / hidden products / bold ideas):\n${digest}`;
        }
      } catch { /* queue unavailable — context stays basic */ }
    }
    return s;
  },
  handoff: (db, convoId, subjectId, promptId) => {
    db.prepare(`UPDATE work_suggestions SET work_prompt_id=?, status='accepted', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND work_prompt_id IS NULL`).run(promptId, subjectId);
  },
  compareItems: (db, id) => {
    const others = db.prepare(`SELECT title, rationale FROM work_suggestions WHERE deleted_at IS NULL AND status='new' AND id != ? ORDER BY created_at DESC LIMIT 6`).all(id);
    return {
      note: others.length ? 'Other open suggestions waiting in the list:' : 'No other open suggestions to compare with.',
      items: others.map((r) => ({ label: r.title, text: r.rationale || '' })),
    };
  },
});

registerSubject('arch_component', {
  label: 'Architecture component',
  load: (db, id, hint) => {
    const components = getComponents(db);
    const c = components.find((x) => x.id === id);
    if (!c) return null;
    // hint carries the frontend-authored what/why/input/output (ARCH_DATA lives in HTML)
    if (hint) c._hint = hint;
    return c;
  },
  title: (db, id) => {
    // ARCH_DATA is frontend-only, so the DB's own one-liner is the best name the
    // server has. (It used to run this query and return the raw id anyway.)
    const row = db?.prepare(`SELECT now_text FROM architecture_components WHERE id=?`).get(id);
    return row?.now_text ? String(row.now_text).slice(0, 80) : id;
  },
  describe: (subject, hint) => {
    const h = hint || subject._hint || {};
    let s = `Component: ${h.name || subject.id} `;
    s += `(${h.territory || 'unknown territory'}, status: ${h.status || subject.status || 'unknown'}). `;
    if (h.what) s += `What: ${h.what}. `;
    if (h.why) s += `Why: ${h.why}. `;
    if (h.input) s += `Input: ${h.input}. `;
    if (h.output) s += `Output: ${h.output}. `;
    if (subject.now_text) s += `Current state: ${subject.now_text}. `;
    if (h.next) s += `Next step: ${h.next}. `;
    if (subject.provenance === 'speculative') s += `This is a speculative branch — not yet built. `;
    if (Array.isArray(subject.suggestions) && subject.suggestions.length) {
      s += `\nIts already-generated next steps:\n` + subject.suggestions
        .map((sg) => `- ${sg.title}: ${String(sg.prompt || '').slice(0, 180)}`)
        .join('\n');
    }
    return s;
  },
  compareItems: (db, id, subject) => {
    const items = (Array.isArray(subject?.suggestions) && subject.suggestions)
      ? subject.suggestions.map((sg) => ({ label: sg.title, text: String(sg.prompt || '').slice(0, 260) }))
      : [];
    return {
      note: items.length ? 'The next-step suggestions already generated for this component:' : 'This component has no generated next steps yet (use "Generate suggestions" on its detail first).',
      items,
    };
  },
  handoff: (db, convoId, subjectId, promptId) => {
    // Components don't have a work_prompt_id column; the handoff link lives only
    // on the conversation row. No owner-row back-reference needed.
    return;
  },
});

registerSubject('arch_node', {
  label: 'Tech-tree node',
  load: (db, id) => {
    return db?.prepare(`SELECT * FROM architecture_nodes WHERE id=? AND deleted_at IS NULL`).get(id);
  },
  title: (db, id) => {
    const row = db?.prepare(`SELECT name FROM architecture_nodes WHERE id=?`).get(id);
    return row?.name || id;
  },
  describe: (subject) => {
    let s = `Node: ${subject.name} (territory: ${subject.territory}). `;
    if (subject.what) s += `What: ${subject.what}. `;
    if (subject.why) s += `Why: ${subject.why}. `;
    if (subject.next) s += `Next: ${subject.next}. `;
    if (subject.depends_json) {
      try {
        const deps = JSON.parse(subject.depends_json);
        if (deps.length) s += `Depends on: ${deps.join(', ')}. `;
      } catch {}
    }
    if (subject.provenance === 'speculative') s += `This is a speculative proposal — not yet built. `;
    return s;
  },
  compareItems: (db, id, subject) => {
    return {
      note: 'This tech-tree node has no enrichment ideas attached yet — queue it (the world-look will run before it starts) or generate next-step suggestions first.',
      items: [],
    };
  },
  handoff: (db, convoId, subjectId, promptId) => {
    // Nodes don't carry a work_prompt_id; the link lives on the conversation row.
    return;
  },
});

// A queued Task as a conversation subject — lets Antoine discuss any task in the
// Flow (including while it runs) with full awareness of its world-look ideas.
registerSubject('task', {
  label: 'Task',
  load: (db, id) => {
    return db?.prepare(`SELECT * FROM work_prompts WHERE id=? AND deleted_at IS NULL`).get(id);
  },
  title: (db, id) => {
    const row = db?.prepare(`SELECT title FROM work_prompts WHERE id=?`).get(id);
    return row?.title || id;
  },
  describe: async (subject) => {
    let s = `This is a Task in the Dispatch Queue. `
      + `Title: "${subject.title}". `
      + `Mode: ${subject.mode || 'implement'}. Status: ${subject.status || 'unknown'}. `;
    const purpose = subject.summary || subject.prompt || '';
    if (purpose) s += `Purpose: ${String(purpose).slice(0, 300)}. `;
    if (subject.pending_question) {
      // Raw SQLite column: a JSON string, not an object. Reading .question off the
      // string rendered "waiting for the owner's answer to: undefined".
      let q = null;
      try { q = JSON.parse(subject.pending_question)?.question; } catch { q = null; }
      if (q) s += `It is waiting for the owner's answer to: "${q}". `;
    }
    if (subject.inspire_state && subject.inspire_state !== 'off') s += `Its world-look is '${subject.inspire_state}'. `;
    try {
      const queue = await pq();
      const insp = queue.inspirationPayload(subject.id);
      if (insp?.report) {
        const digest = condensedInspiration(insp.report, insp.picks);
        if (digest) s += `\nIts world-look ideas (real projects / hidden products / bold ideas; [CHOSEN] marks what the owner picked):\n${digest}`;
      }
    } catch { /* queue unavailable — context stays basic */ }
    return s;
  },
  compareItems: async (db, id) => {
    try {
      const queue = await pq();
      const insp = queue.inspirationPayload(id);
      if (insp?.report) {
        const items = [];
        (insp.report.parts || []).slice(0, 3).forEach((part, pi) => {
          (part.picks || []).forEach((pick, i) => {
            const chosen = (insp.picks || []).some(p => p.part_index === pi && p.pick_index === i);
            const label = (chosen ? '✓ ' : '') + (pick.repo || pick.name || pick.kind || 'idea');
            const text = pick.kind === 'open'
              ? `${pick.why_fits || ''} Use: ${pick.use || ''}`
              : pick.kind === 'hidden'
                ? `${pick.lesson || ''} For QNE: ${pick.use || ''}`
                : `${pick.vision || ''} For QNE: ${pick.how_fmcns || ''}`;
            items.push({ label, text: String(text).slice(0, 400) });
          });
        });
        return {
          note: items.length ? 'The world-look ideas attached to this task (✓ = already picked):' : 'This task has a world-look but no ideas in it yet.',
          items,
        };
      }
    } catch { /* fall through */ }
    return {
      note: 'No world-look ideas attached to this task yet — they appear once the task gets its look at the world (real projects, hidden products, bold ideas).',
      items: [],
    };
  },
  handoff: (db, convoId, subjectId, promptId) => {
    // A task is already a task — no handoff back-reference needed.
    return;
  },
});

// ─── A single world idea as a conversation subject ──────────────────────────
// The one thing Antoine could not do before: talk about ONE proposed idea, push
// it, and develop it into a vision. The subject id is `reportId#partIdx:pickIdx`
// — keyed on the report rather than on source+source_id, because a rewrite writes
// a NEW report row and newest-wins, so keying on the report keeps a conversation
// attached to the idea it was actually about.

// world-look's `source` values vs. the conversation registry's type names.
const WORLD_SOURCE_TO_SUBJECT = {
  prompt: 'task',
  suggestion: 'suggestion',
  idea: 'seed',
  component: 'arch_component',
};

export function parseWorldPickId(subjectId) {
  const m = /^(.+)~(\d+):(\d+)$/.exec(String(subjectId || ''));
  if (!m) return null;
  return { reportId: m[1], partIndex: Number(m[2]), pickIndex: Number(m[3]) };
}

export function worldPickId(reportId, partIndex, pickIndex) {
  return `${reportId}~${partIndex}:${pickIndex}`;
}

export function worldPickTitle(pick) {
  if (!pick) return 'World idea';
  if (pick.kind === 'open') return pick.repo || 'Open project';
  return pick.name || (pick.kind === 'hidden' ? 'Hidden product' : 'Bold idea');
}

// The pick's own text, laid out with the labels its kind uses.
function worldPickBody(pick) {
  if (pick.kind === 'open') {
    return [
      pick.repo ? `Open-source project: ${pick.repo}${pick.stars ? ` (${pick.stars} stars)` : ''}` : null,
      pick.why_fits ? `Why it fits: ${pick.why_fits}` : null,
      pick.use ? `How we'd use it: ${pick.use}` : null,
    ].filter(Boolean).join('\n');
  }
  if (pick.kind === 'hidden') {
    return [
      pick.name ? `Hidden product: ${pick.name}` : null,
      pick.what ? `What it is: ${pick.what}` : null,
      pick.lesson ? `What we can learn: ${pick.lesson}` : null,
      pick.use ? `What we could do even better: ${pick.use}` : null,
    ].filter(Boolean).join('\n');
  }
  return [
    pick.name ? `Bold idea: ${pick.name}` : null,
    pick.vision ? `The big idea: ${pick.vision}` : null,
    pick.why_possible ? `Why it's doable: ${pick.why_possible}` : null,
    pick.how_fmcns ? `How we'd get there first: ${pick.how_fmcns}` : null,
  ].filter(Boolean).join('\n');
}

// ─── 'plan' — a plan from the backlog (plans/*.md, mirrored into the knowledge
// store under the `Plan: ` prefix). See plans/plans-in-the-room.md. The plan's
// whole text is readable slice-by-slice via read_knowledge_doc — describe() must
// only ever fold a SUMMARY into the prompt, never the full file, or a 400-line
// plan would add tens of thousands of tokens to every turn of the thread.
const PLAN_TITLE_PREFIX = 'Plan: ';
const FILE_TITLE_PREFIX = 'File: ';
// How much of an attached text file the Room reads whole (~25k tokens).
export const FILE_WHOLE_CAP = 100000;

registerSubject('plan', {
  label: 'Plan',
  load: (db, id) => {
    if (!db) return null;
    const row = db.prepare(`SELECT * FROM knowledge_docs WHERE title=?`).get(PLAN_TITLE_PREFIX + id);
    if (!row) return null;
    return { id, title: PLAN_TITLE_PREFIX + id, content: row.content, description: row.description };
  },
  title: (db, id) => {
    const row = db?.prepare(`SELECT description FROM knowledge_docs WHERE title=?`).get(PLAN_TITLE_PREFIX + id);
    // The description leads with "STATUS date — …", which is the most useful
    // one-line label for a plan in the Attached panel.
    return row?.description || id;
  },
  describe: (subject) => {
    const statusMatch = /^([A-Z ]+? \d{4}-\d{2}-\d{2})/.exec(subject.description || '');
    const status = statusMatch ? statusMatch[1] : '';
    const summary = String(subject.content || '').replace(/\s+/g, ' ').trim().slice(0, 1500);
    const lines = [];
    lines.push(`This is a PLAN from the project's plan backlog (plans/*.md).`);
    if (status) lines.push(`Status: ${status}.`);
    lines.push(`Opening (first ~1500 characters of the plan, because the whole thing is long):`);
    lines.push(summary);
    lines.push(`The full plan is readable with the read_knowledge_doc tool under the title "${PLAN_TITLE_PREFIX}${subject.id}", in slices — ask for a specific section rather than pulling the whole file at once.`);
    return lines.join('\n');
  },
  handoff: () => {
    // Nothing owns a plan the way a seed owns its task row — the link lives on
    // the conversation row. No owner-row back-reference needed.
    return;
  },
});


// A note is short compared to a plan or a file (it's a saved conversation, not a
// document), so its describe() sends up to the full per-subject block cap
// (conversations.js#SUBJECT_BLOCK_CAP, 5000 chars) instead of a 1500-char opening —
// convoContext() would truncate at that cap anyway if the note ran longer.
const NOTE_DESCRIBE_CAP = 5000;

registerSubject('note', {
  label: 'Note',
  load: (db, id) => {
    if (!db) return null;
    const row = db.prepare(`SELECT * FROM knowledge_docs WHERE title=?`).get(NOTE_PREFIX + id);
    if (!row) return null;
    return { id, title: NOTE_PREFIX + id, content: row.content, description: row.description };
  },
  title: (db, id) => {
    const row = db?.prepare(`SELECT description FROM knowledge_docs WHERE title=?`).get(NOTE_PREFIX + id);
    return row?.description || id;
  },
  describe: (subject) => {
    const body = String(subject.content || '').replace(/\s+/g, ' ').trim().slice(0, NOTE_DESCRIBE_CAP);
    const lines = [];
    lines.push(`This is a NOTE — a conversation the owner saved with /note, kept in the app's knowledge base and re-read here as context.`);
    lines.push(`Title: "${subject.title}".`);
    lines.push(body);
    return lines.join('\n');
  },
  handoff: () => {
    // Nothing owns a note the way a seed owns its task row — the link lives on
    // the conversation row. No owner-row back-reference needed.
    return;
  },
});

registerSubject('file', {
  label: 'File',
  load: (db, id) => {
    if (!db) return null;
    const row = db.prepare(`SELECT * FROM knowledge_docs WHERE title=?`).get(FILE_TITLE_PREFIX + id);
    if (!row) return null;
    return { id, title: FILE_TITLE_PREFIX + id, content: row.content, description: row.description };
  },
  title: (db, id) => {
    const row = db?.prepare(`SELECT description FROM knowledge_docs WHERE title=?`).get(FILE_TITLE_PREFIX + id);
    return row?.description || id;
  },
  describe: (subject) => {
    // A text file he attached is read whole, up to FILE_WHOLE_CAP: the Room's
    // ordinary turn carries no tools, so an opening plus "use the tool" meant the
    // model saw 1500 characters and nothing more. A PDF keeps the opening only —
    // a book rides on the shelf, which quotes it by passage.
    const raw = String(subject.content || '');
    const isPdf = /\.pdf\b/i.test(String(subject.description || ''));
    if (!isPdf && raw.length <= FILE_WHOLE_CAP) {
      return [
        `This is a FILE the owner attached to this conversation, given here in full. Read it as the material being discussed.`,
        `Title: "${subject.title}".`,
        `--- FILE TEXT ---`,
        raw.trim(),
        `--- END OF FILE ---`,
      ].join('\n');
    }
    const summary = raw.replace(/\s+/g, ' ').trim().slice(0, isPdf ? 1500 : FILE_WHOLE_CAP);
    const lines = [];
    lines.push(`This is a FILE the owner attached to this conversation.`);
    lines.push(`Title: "${subject.title}".`);
    lines.push(isPdf ? `Opening (first ~1500 characters, because the whole document is long):` : `Opening (the first ${FILE_WHOLE_CAP} characters; the rest is cut because the file is long):`);
    lines.push(summary);
    lines.push(`The full document is readable with the read_knowledge_doc tool under the title "${FILE_TITLE_PREFIX}${subject.id}", in slices — ask for a specific section rather than pulling the whole file at once.`);
    return lines.join('\n');
  },
  handoff: () => {
    // Nothing owns a file the way a seed owns its task row — the link lives on
    // the conversation row. No owner-row back-reference needed.
    return;
  },
});

function worldPickOneLine(pick) {
  const src = pick.kind === 'open' ? pick.why_fits : pick.kind === 'hidden' ? (pick.what || pick.lesson) : pick.vision;
  return `${worldPickTitle(pick)} — ${String(src || '').replace(/\s+/g, ' ').slice(0, 160)}`;
}

// What the quick check thought of this one pick, if anything.
function worldPickVerdict(review, pi, i) {
  if (!review) return null;
  const at = (arr) => (arr || []).find((r) => r.part_index === pi && r.pick_index === i);
  const removed = at(review.removed);
  if (removed) return `The quick check doubted this one: ${removed.reason || 'no reason given'}. The owner can still pick it — the doubt is an opinion, not a decision.`;
  const rec = at(review.recommended);
  if (rec) return `The quick check marked this the best of its group${rec.why ? `: ${rec.why}` : '.'}`;
  const group = (review.groups || []).find((g) => (g.picks || []).some((x) => x.part_index === pi && x.pick_index === i));
  if (group) return `The quick check groups this with other ideas that do the same job${group.note ? ` (${group.note})` : ''} — only one of them is needed.`;
  return null;
}

const BRAINSTORM_PREAMBLE = `
This idea is a CONVERSATION STARTER, not a verdict. The owner's own words: the
suggestions can be pushed a lot. So: think with him, not for him. Argue for and
against it, say what it makes possible that he has not asked for, compare it with
the other options above, and be willing to say it is the wrong idea. Ask one
sharp question at a time rather than a list. Do not restate the idea back to him
— he can read it.
When the conversation has arrived somewhere, three things can be done with it and
he can ask for them by name: "fold it into this idea" (rewrite this one idea with
what we agreed), "more ideas from here" (propose new ones shaped by where we
went), "change the question" (rewrite the problem above the ideas). Mention them
only when the conversation has actually earned one.`.trim();

registerSubject('world_pick', {
  label: 'World idea',
  load: (db, id) => {
    const ref = parseWorldPickId(id);
    if (!ref) return null;
    const report = getReport(db, ref.reportId);
    if (!report) return null;
    const part = report.parts?.[ref.partIndex];
    const pick = part?.picks?.[ref.pickIndex];
    if (!pick) return null;
    // `describe` gets no db, and describing the parent means asking the parent's
    // own registered spec — so the handle travels on the subject, the way
    // arch_component already carries its hint.
    return { ...ref, report, part, pick, _db: db };
  },
  title: (db, id) => {
    const ref = parseWorldPickId(id);
    if (!ref) return id;
    const pick = getReport(db, ref.reportId)?.parts?.[ref.partIndex]?.picks?.[ref.pickIndex];
    return pick ? worldPickTitle(pick) : id;
  },
  describe: async (subject) => {
    const { report, part, pick, partIndex, pickIndex } = subject;
    const out = [];
    out.push(`This is ONE idea out of a world-look — a pass where Claude went looking at what already exists in the world (real open-source projects, products doing something similar, and bold ideas nobody has built) before any code gets written.`);
    out.push(`\n=== THE IDEA ===\n${worldPickBody(pick)}`);
    if (pick.original) {
      out.push(`This idea has already been developed in an earlier conversation. Before that it read: ${Object.values(pick.original).filter(Boolean).join(' / ').slice(0, 400)}`);
    }
    if (part) {
      out.push(`\n=== THE QUESTION IT ANSWERS ===\n${part.name || 'Part'}: ${String(part.description || '').slice(0, 600)}`);
    }
    const siblings = (part?.picks || [])
      .map((p, i) => (i === pickIndex ? null : `- ${worldPickOneLine(p)}`))
      .filter(Boolean);
    if (siblings.length) {
      out.push(`\n=== THE OTHER OPTIONS FOR THE SAME QUESTION ===\n${siblings.slice(0, 8).join('\n')}`);
    }
    const verdict = worldPickVerdict(report.review, partIndex, pickIndex);
    if (verdict) out.push(`\n=== THE QUICK CHECK'S OPINION ===\n${verdict}`);

    // The parent — the task / suggestion / seed / component this look was run for
    // — described by its own spec, so the conversation knows what is being built
    // and not just which idea is on the table.
    const parentType = WORLD_SOURCE_TO_SUBJECT[report.source];
    if (parentType && report.source_id) {
      try {
        const parent = await buildSubjectContext(subject._db, parentType, report.source_id, null);
        if (parent && !parent.error && parent.contextText) {
          out.push(`\n=== WHERE THIS IDEA CAME FROM (${parent.title || parentType}) ===\n${parent.contextText}`);
        }
      } catch { /* parent unavailable — the idea still stands on its own */ }
    } else if (report.idea_text) {
      out.push(`\n=== WHERE THIS IDEA CAME FROM ===\n${String(report.idea_text).slice(0, 400)}`);
    }
    out.push(`\n=== HOW TO TALK ABOUT IT ===\n${BRAINSTORM_PREAMBLE}`);
    return out.join('\n');
  },
  compareItems: (db, id, subject) => {
    const items = (subject?.part?.picks || [])
      .map((p, i) => (i === subject.pickIndex ? null : { label: worldPickTitle(p), text: worldPickBody(p).slice(0, 400) }))
      .filter(Boolean);
    return {
      note: items.length
        ? 'The other ideas proposed for the same question:'
        : 'This is the only idea proposed for this question — nothing to compare it against yet.',
      items,
    };
  },
  handoff: () => {
    // A world idea has no owner row of its own; the link lives on the convo row
    // (and on the task that the handoff creates).
    return;
  },
});

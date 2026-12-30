// Runs on every server boot (see index.js) and repopulates the ontology + knowledge
// tables from the seed files checked into the repo. Idempotent (upsert throughout)
// and cheap, which is why it simply runs unconditionally rather than being gated on
// "is it already there?".
//
// It does NOT run because the database gets wiped — production keeps it on a volume
// and it survives redeploys (see CLAUDE.md, "Production data IS durable"). It runs so
// that a change to a seed file reaches the app on the next deploy without anyone
// re-running a migration by hand. Nothing user-created is at risk: only `entities`
// and `knowledge_docs` are written here.
//
// `knowledge_docs` HAS A SECOND WRITER as of the roaming-conversations work:
// services/knowledgeDocs.js#createKnowledgeNote, behind the conversation `/note`
// command. That is safe in both directions and neither side may drop its half:
//   - seedKnowledge upserts ON CONFLICT(title) and never DELETEs, so a saved note
//     survives every redeploy untouched.
//   - a note can only be lost by TAKING A SEEDED TITLE, which the next boot would
//     silently overwrite. knowledgeDocs.js therefore namespaces every note with a
//     `Note: ` prefix and refuses the three seeded titles outright. If a new seed
//     file is ever added here, it must not be called `Note: something`.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createRelation, validateRelation } from './entityRelations.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SEED_DIR = resolve(__dirname, '../../../data-seed');

function upsertEntity(db, { id, type, name, scale = 'individual', container_id = null, clusters = [], source = 'archive', meta = {} }) {
  db.prepare(`
    INSERT INTO entities (id, type, name, scale, container_id, clusters, source, meta, updated_at)
    VALUES (?,?,?,?,?,?,?,?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ON CONFLICT(id) DO UPDATE SET
      type=excluded.type, name=excluded.name, scale=excluded.scale, container_id=excluded.container_id,
      clusters=excluded.clusters, source=excluded.source, meta=excluded.meta,
      updated_at=excluded.updated_at
  `).run(id, type, name, scale, container_id, JSON.stringify(clusters), source, JSON.stringify(meta));
}
function setTags(db, entityId, tags) {
  db.prepare(`DELETE FROM entity_tags WHERE entity_id=?`).run(entityId);
  for (const tag of tags || []) db.prepare(`INSERT OR IGNORE INTO entity_tags (entity_id, tag) VALUES (?,?)`).run(entityId, tag);
}
function setContinuum(db, entityId, continuum) {
  for (const [axisKey, value] of Object.entries(continuum || {})) {
    db.prepare(`
      INSERT INTO entity_continuum (entity_id, axis_key, value) VALUES (?,?,?)
      ON CONFLICT(entity_id, axis_key) DO UPDATE SET value=excluded.value
    `).run(entityId, axisKey, value);
  }
}

export function migrateOntology(db) {
  const seedPath = resolve(SEED_DIR, 'fmcns_ontology.json');
  if (!existsSync(seedPath)) return { skipped: true };
  const seed = JSON.parse(readFileSync(seedPath, 'utf8'));

  for (const [code, name] of Object.entries(seed.clusters)) {
    const status = seed.grounding?.[code]?.status || null;
    db.prepare(`
      INSERT INTO clusters (code, name, grounding_status) VALUES (?,?,?)
      ON CONFLICT(code) DO UPDATE SET name=excluded.name, grounding_status=excluded.grounding_status
    `).run(code, name, status);
  }
  for (const [key, axis] of Object.entries(seed.continuumAxes)) {
    const name = axis.label || axis.name || key;
    const low = (axis.poles && axis.poles[0]) || axis.low || '';
    const high = (axis.poles && axis.poles[1]) || axis.high || '';
    db.prepare(`
      INSERT INTO continuum_axes (key, name, low, high) VALUES (?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET name=excluded.name, low=excluded.low, high=excluded.high
    `).run(key, name, low, high);
  }
  for (const [filmId, film] of Object.entries(seed.filmsIndex)) {
    upsertEntity(db, { id: filmId, type: 'film', name: film.title, scale: 'film', clusters: film.clusters, meta: { year: film.year, auteurs: film.auteurs, synopsis: film.synopsis || '' } });
  }
  for (const ch of seed.characters) {
    upsertEntity(db, {
      id: ch.id, type: 'character', name: ch.name, scale: 'individual', container_id: ch.filmId,
      clusters: ch.clusters,
      meta: { note: ch.note, filmTitle: ch.filmTitle, filmYear: ch.filmYear, auteurs: ch.auteurs, synopsis: ch.synopsis },
    });
    setTags(db, ch.id, ch.tags);
    setContinuum(db, ch.id, ch.continuum);
  }
  for (const c of seed.countries) {
    const id = 'country_' + c.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    upsertEntity(db, { id, type: 'country', name: c.name, scale: 'national', meta: { description: c.description || '' } });
    setTags(db, id, c.tags || []);
    setContinuum(db, id, { guilt_as_engine: c.guilt_as_engine });
  }
  const base = { films: Object.keys(seed.filmsIndex).length, characters: seed.characters.length, countries: seed.countries.length };
  return {
    ...base,
    civic: migrateCuratedCluster(db, 'civic_cluster.json', 'civic_relations.json', 'civicEntities'),
    cell: migrateCuratedCluster(db, 'cell_cluster.json', 'cell_relations.json'),
    self: migrateCuratedCluster(db, 'self_entity.json', 'self_relations.json'),
  };
}

// The civic/justice cluster (plans/civic-structures-and-loops.md, Stage 2) lives in its
// own seed file rather than inside fmcns_ontology.json, for two reasons: it is written by
// hand from the works themselves instead of mined out of the archive, and it introduces
// entity kinds the archive file has no shape for.
//
// Three rules from the paradigm are enforced here rather than trusted to the data:
//
//   • A MEDIUM IS NOT AN ENTITY. Films and series go in as `film` rows with no rung, the
//     way the archive's films do. The institutions, families, cities and groups they
//     testify about are the entities, because those are what maintain a boundary against
//     their own dissolution (fractal_operational_core.md §1).
//   • A POLICY IS NOT AN ENTITY EITHER. It is a posture an institution holds, so it lands
//     in that institution's meta.postures with a date, a source and a falsifier — never as
//     a row of its own, and never as an `event` type (§2).
//   • CONTAINER MEANS THE NEXT RUNG UP, for these rows. A family sits inside a city, a
//     city inside a country. That differs from the archive's characters, whose container
//     is the film they appear in, and it is deliberate: a civic entity is testified about
//     by several works at once (Baltimore by both The Wire and The Corner), so the medium
//     link has to be a list — meta.testimony — and cannot be the single container column.
//     For the cell and self seeds, container means PART OF instead: the parts sit inside
//     their whole, on the same or a lower rung, not on the next rung up.
//
// `source: 'curated'` keeps that provenance visible in the app's own facets rather than
// letting hand-written rows pass as archive-derived ones (§11, "Provenance").
export function migrateCuratedCluster(db, clusterFile, relationsFile, entitiesKey = 'entities') {
  const seedPath = resolve(SEED_DIR, clusterFile);
  if (!existsSync(seedPath)) return { skipped: true };
  const seed = JSON.parse(readFileSync(seedPath, 'utf8'));

  const { code, name, grounding } = seed.cluster;
  db.prepare(`
    INSERT INTO clusters (code, name, grounding_status) VALUES (?,?,?)
    ON CONFLICT(code) DO UPDATE SET name=excluded.name, grounding_status=excluded.grounding_status
  `).run(code, name, grounding?.status || null);

  for (const [filmId, film] of Object.entries(seed.filmsIndex)) {
    upsertEntity(db, {
      id: filmId, type: 'film', name: film.title, scale: 'film', clusters: film.clusters,
      source: 'curated',
      meta: { year: film.year, auteurs: film.auteurs, synopsis: film.synopsis || '', kind: film.kind || 'film' },
    });
  }
  for (const ch of seed.characters) {
    upsertEntity(db, {
      id: ch.id, type: 'character', name: ch.name, scale: 'individual', container_id: ch.filmId,
      clusters: ch.clusters, source: 'curated',
      meta: { note: ch.note, filmTitle: ch.filmTitle, filmYear: ch.filmYear, auteurs: ch.auteurs, synopsis: ch.synopsis },
    });
    setTags(db, ch.id, ch.tags);
    setContinuum(db, ch.id, ch.continuum);
  }
  for (const c of seed[entitiesKey]) {
    upsertEntity(db, {
      id: c.id, type: c.type, name: c.name, scale: c.scale, container_id: c.container || null,
      clusters: c.clusters, source: 'curated',
      meta: { note: c.note, testimony: c.testimony || [], postures: c.postures || [], ...(c.territory ? { territory: c.territory } : {}) },
    });
    setTags(db, c.id, c.tags);
    setContinuum(db, c.id, c.continuum);
  }
  return {
    cluster: code,
    mediums: Object.keys(seed.filmsIndex).length,
    characters: seed.characters.length,
    entities: seed[entitiesKey].length,
    relations: seedRelations(db, relationsFile),
  };
}

// The first stored relations — plans/civic-structures-and-loops.md Stage 4. Hand-written,
// each with a source and a falsifier, and each put through the same validator a relation
// created through the API goes through: a vertical relation that skips a rung is refused
// here exactly as it would be there. A seed file that could bypass the rules would make
// the rules decorative.
//
// Idempotent by content rather than by id, since the file has no ids: a relation with the
// same two ends, move and date is updated in place instead of being inserted again. That
// is what lets this run on every boot like the rest of the seeding.
function seedRelations(db, relationsFile) {
  const p = resolve(SEED_DIR, relationsFile);
  if (!existsSync(p)) return { skipped: true };
  const { relations = [] } = JSON.parse(readFileSync(p, 'utf8'));
  // The 'jump' move left the vision 2026-12-26: retire any stored jump relation (soft
  // delete, so it can be brought back) rather than leave claims the validator now refuses.
  db.prepare(`UPDATE entity_relations SET deleted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE move='jump' AND deleted_at IS NULL`).run();
  let written = 0;
  const refused = [];
  for (const r of relations) {
    const problem = validateRelation(db, r);
    if (problem) { refused.push(`${r.from_id} → ${r.to_id}: ${problem}`); continue; }
    const existing = db.prepare(`
      SELECT id FROM entity_relations
      WHERE from_id=? AND to_id=? AND move=? AND COALESCE(at,'')=COALESCE(?,'') AND deleted_at IS NULL
    `).get(r.from_id, r.to_id, r.move, r.at || null);
    if (existing) {
      db.prepare(`UPDATE entity_relations SET shape=?, note=?, moment=?, source_kind=?, source_ref=?, falsifier=? WHERE id=?`)
        .run(r.shape || null, r.note || null, r.moment || null, r.source_kind || 'witness', r.source_ref, r.falsifier, existing.id);
    } else {
      createRelation(db, { ...r, created_by: 'seed' });
    }
    written += 1;
  }
  // Refusals are returned, never swallowed. A relation the validator rejects is a claim
  // that could not be stated honestly, and the boot log is where that belongs.
  if (refused.length) console.warn(`[${relationsFile}] refused ${refused.length}:\n  ${refused.join('\n  ')}`);
  return { written, refused };
}

const KNOWLEDGE_DESCRIPTIONS = {
  'ontology.md': 'QNE standing reference: the ontological/semantic/analogical layers, Integration Continuum, Scale Echo, and the Quantum Narrative Engine framing. The fullest statement of the paradigm.',
  'films_master_list.md': 'The master list of ~199 films across 12 thematic clusters that the film corpus and character navigator are built from.',
  'chatgpt_archive.md': 'The full source conversation archive (~750k tokens) that grounded tags, synopses, and continuum scores for the 47 archive-grounded films. Large — search or read specific sections rather than pulling the whole thing unless truly needed.',
  'fractal_vision_spec.md': 'Distilled spec from a marker-indexed extraction of the archive: vertical navigation, the cell-to-cosmos scale ladder, the per-scale vocabulary translation table, and the five-step method the pattern engine is meant to automate. Read this before touching computeEchoes or the scale-echo/continuum code.',
  'fractal_vision_passages.md': 'The 206 architecture-marker passages (of 606 total) behind fractal_vision_spec.md, kept for sourcing a specific claim. Large — search by marker or page rather than pulling the whole thing unless truly needed.',
  'living_geometry_library.md': 'A plain-words map of thinkers close to the vision of living geometry and higher dimensions as minds (Grayham Forscutt, Dan Winter, Itzhak Bentov): the anatomy of the universe seen by all three (dimensions, centre, donut, nesting, void), the same questions answered by each, where they meet and differ, then their ideas. Read as exploration and image, not as science.',
  'forscutt_idea_cards.md': 'All 261 ideas gathered from Grayham Forscutt\'s sites, in plain words, each with its source link. Large: search it by theme. The joined version is living_geometry_library.md.',
  'winter_idea_cards.md': '257 ideas gathered from Dan Winter\'s pages (30 read whole, plus the geometry passages of 186 more), in plain words, each with its source link. Large: search it by theme. The joined version is living_geometry_library.md.',
  'bentov_idea_cards.md': '132 ideas gathered from Itzhak Bentov\'s two books and one full talk, in plain words, each with its source. Large: search it by theme. The joined version is living_geometry_library.md.',
  'fractal_operational_core.md': 'The operational extension of ontology.md §1: what an entity is (self-maintenance, internal fragmentation), why entity and event are the same kind of thing, the three layers as three acts, the platform as a prosthetic analogical layer, mechanisms for integration and shadow, the navigation moves (vertical/horizontal), a grouped list of real-world projects working each layer, a reference shelf of works and why each matters to the vision (including the metaphysical lineage: the jewel-net of Indra, the implicate order, morphic resonance, the four worlds), where the field is going, the fractal reading (ontology as a generating rule; analogical strength as scales survived), a catalogue of mathematical instruments sorted by which of the three acts each serves (including sheaves for measuring where fragments fail to glue), how the instruments unlock each other, the fold (the paradigm applied to its own construction, required by the claim rather than optional), the nameless interior (a part has no identity except its relations, correspondence is shape not overlap, the engine must discover rather than score, and naming must never feed the matcher), and the division of labour: Antoine does the seeing, the agent does the formalism. Append to this file rather than re-deriving the vision in chat.',
};

export function seedKnowledge(db) {
  const docsDir = resolve(SEED_DIR, 'docs');
  if (!existsSync(docsDir)) return { skipped: true };
  let count = 0;
  for (const file of readdirSync(docsDir)) {
    if (!file.endsWith('.md')) continue;
    const content = readFileSync(resolve(docsDir, file), 'utf8');
    const title = file.replace(/\.md$/, '');
    db.prepare(`
      INSERT INTO knowledge_docs (id, title, description, content, updated_at)
      VALUES (?,?,?,?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ON CONFLICT(title) DO UPDATE SET description=excluded.description, content=excluded.content, updated_at=excluded.updated_at
    `).run(randomUUID(), title, KNOWLEDGE_DESCRIPTIONS[file] || '', content);
    count++;
  }
  return { docs: count };
}

// ─── Seed files into knowledge_docs with `File: ` prefix ───────────────────────
// Reads each .md from data-seed/files/, namespaced with `File: ` title prefix.
// Idempotent (upsert on title). A file deleted from the repo should not linger
// forever — pruning is handled by the caller or by noting the row was not re-seeded.
export function seedFiles(db) {
  const filesDir = resolve(SEED_DIR, 'files');
  if (!existsSync(filesDir)) return { skipped: true };
  let count = 0;
  for (const file of readdirSync(filesDir)) {
    if (!file.endsWith('.md')) continue;
    const content = readFileSync(resolve(filesDir, file), 'utf8');
    const title = file.replace(/\.md$/, '');
    const description = `FILE — ${content.replace(/\s+/g, ' ').trim().slice(0, 200)}`;
    db.prepare(`
      INSERT INTO knowledge_docs (id, title, description, content, updated_at)
      VALUES (?,?,?,?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ON CONFLICT(title) DO UPDATE SET description=excluded.description, content=excluded.content, updated_at=excluded.updated_at
    `).run(randomUUID(), FILE_TITLE_PREFIX + title, description, content);
    count++;
  }
  return { files: count };
}

// ─── Plans mirrored into project-docs/plans/ (see scripts/sync-docs.js) ──────
// Plans are real DB rows of knowledge_docs, namespaced with a `Plan: ` prefix so
// they can never collide with either the seeded reference docs or a `Note: `
// (knowledgeDocs.js#RESERVED_TITLES). Unlike notes these are mirrors of files,
// not user content, so rows whose source file is gone get pruned — a deleted
// plan must not linger forever in the knowledge store.
const PLAN_PREFIX = 'Plan: ';

// A plan's own header table is its authority for status:
//   | **PLANNED** | 2026-08-23 |
// Every plan in this folder carries it, and it must agree with plans/README.md.
// A plan with no parseable header yields an empty status rather than a crash.
function parsePlanStatus(content) {
  const m = /^\|\s*\*\*(PLANNED|DONE|CANCELLED|IN PROGRESS|PAUSED)\*\*\s*\|\s*([0-9-]+)/im.exec(content);
  if (!m) return '';
  return `${m[1].toUpperCase()} ${m[2]}`;
}

export function seedPlans(db) {
  const plansDir = resolve(__dirname, '../../../project-docs/plans');
  if (!existsSync(plansDir)) return { skipped: true };
  let count = 0;
  const seededTitles = [];
  for (const file of readdirSync(plansDir)) {
    if (!file.endsWith('.md')) continue;
    const content = readFileSync(resolve(plansDir, file), 'utf8');
    const id = file.replace(/\.md$/, '');
    const title = PLAN_PREFIX + id;
    const status = parsePlanStatus(content);
    const opening = content.replace(/\s+/g, ' ').trim().slice(0, 200);
    const description = status
      ? `${status} — ${opening}`
      : opening;
    db.prepare(`
      INSERT INTO knowledge_docs (id, title, description, content, updated_at)
      VALUES (?,?,?,?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ON CONFLICT(title) DO UPDATE SET description=excluded.description, content=excluded.content, updated_at=excluded.updated_at
    `).run(randomUUID(), title, description.slice(0, 400), content);
    seededTitles.push(title);
    count++;
  }
  // Prune rows that were mirrors but whose source file is gone — scoped strictly
  // to the prefix so no note or seeded reference doc is ever touched.
  const placeholders = seededTitles.map(() => '?').join(',');
  const whereNotIn = seededTitles.length
    ? ` AND title NOT IN (${placeholders})`
    : '';
  const del = db.prepare(`DELETE FROM knowledge_docs WHERE title LIKE ? ESCAPE '\\'${whereNotIn}`)
    .run(PLAN_PREFIX.replace(/\\/g, '\\\\') + '%', ...seededTitles);
  return { plans: count, pruned: del.changes };
}

// ─── The shared engine memory, mirrored into project-docs/ (scripts/sync-docs.js) ──
// AGENT_MEMORY.md is the one memory every ENGINE reads — Claude Code on either
// account, OpenCode, a queue agent in a worktree. Until this seeder existed, no AI
// INSIDE the app could read a word of it, so the Room met Antoine cold about
// decisions he had already written down with a coding session.
//
// It is seeded as a document to READ ON DEMAND rather than folded into the project
// map: the map is the cached prompt prefix of every conversation turn
// (conversations.js), and this file is ~25 KB, so injecting it would roughly double
// the prefix on every message for a fact most turns never need. projectMap.js names
// it instead, and the model fetches it with read_knowledge_doc when a question turns
// on project history. Cost per turn: nothing.
const MEMORY_TITLE = 'Memory: what every engine has learned';
const MEMORY_DESCRIPTION = 'The durable shared notes of every engine working on this project — standing decisions, findings worth not re-learning, what is deliberately unfinished, and the rules for how to work here. Read this before answering anything about how the project works, what was already decided, or what should not be started.';

export function seedAgentMemory(db) {
  const file = resolve(__dirname, '../../../project-docs/AGENT_MEMORY.md');
  if (!existsSync(file)) return { skipped: true };
  const content = readFileSync(file, 'utf8');
  db.prepare(`
    INSERT INTO knowledge_docs (id, title, description, content, updated_at)
    VALUES (?,?,?,?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    ON CONFLICT(title) DO UPDATE SET description=excluded.description, content=excluded.content, updated_at=excluded.updated_at
  `).run(randomUUID(), MEMORY_TITLE, MEMORY_DESCRIPTION, content);
  return { bytes: content.length };
}

// ─── Architecture Navigator: component → commit mapping (manual, appended over
// time — going forward only, see architecture.js header) ────────────────────────
import { seedComponentCommits } from './architecture.js';

const COMPONENT_COMMIT_SEED = [
  { component_id: 'analogical-layer', sha: 'bb603d4952620c154b34355169649ebc5e05247f', message: 'Redesign the graph view for clarity: cluster-zone layout + spotlight interaction', committed_at: '2026-08-07T21:35:08-04:00' },
  { component_id: 'thread-click', sha: 'bb603d4952620c154b34355169649ebc5e05247f', message: 'Redesign the graph view for clarity: cluster-zone layout + spotlight interaction', committed_at: '2026-08-07T21:35:08-04:00' },
  { component_id: 'maps', sha: 'bd2148ef2c06e0c7dae973ceb5817ee026c38023', message: 'Unify apps: merge the Map prototype into the Fractal Navigator as a third mode', committed_at: '2026-08-07T20:41:15-04:00' },
  { component_id: 'thread-click', sha: 'bd2148ef2c06e0c7dae973ceb5817ee026c38023', message: 'Unify apps: merge the Map prototype into the Fractal Navigator as a third mode', committed_at: '2026-08-07T20:41:15-04:00' },
  { component_id: 'semantic-layer', sha: '2ae3a359a397a6beed406fb14d87973126c16827', message: 'Finish schema unification: give countries archetypal tags', committed_at: '2026-08-07T20:10:53-04:00' },
  { component_id: 'semantic-layer', sha: 'fae6f1e0f768d4d0632ac5079e749666c817e038', message: "Pattern-lens descriptions: films get their archetypal synopsis, countries get a written guilt-as-engine framing", committed_at: '2026-08-07T17:44:55-04:00' },
  { component_id: 'analogical-layer', sha: 'fae6f1e0f768d4d0632ac5079e749666c817e038', message: "Pattern-lens descriptions: films get their archetypal synopsis, countries get a written guilt-as-engine framing", committed_at: '2026-08-07T17:44:55-04:00' },
];

export function seedArchitectureHistory(db) {
  seedComponentCommits(db, COMPONENT_COMMIT_SEED);
  return { commits: COMPONENT_COMMIT_SEED.length };
}

// One-time cleanup: "Suggestions de Claude" (workSuggestions.js) used to be
// generated in French — its prompts have since been rewritten in English, but
// the old French-language rows are still cached in work_suggestions and would
// block fresh English ones with the same fingerprint. Runs on every boot but
// only has an effect once, guarded by ai_settings.suggestions_relang_done
// (schema.js) — same idempotent-migration shape as the rest of this file.
export function cleanupFrenchSuggestions(db) {
  const row = db.prepare(`SELECT suggestions_relang_done FROM ai_settings WHERE id='global'`).get();
  if (!row || row.suggestions_relang_done) return { skipped: true };
  const result = db.prepare(`
    UPDATE work_suggestions SET deleted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE deleted_at IS NULL AND status='new'
  `).run();
  db.prepare(`UPDATE ai_settings SET suggestions_relang_done=1 WHERE id='global'`).run();
  return { cleared: result.changes };
}

// One-time cleanup: architecture_nodes held a node literally named `test`, left
// over from trying the node API out, sitting in the middle of the tech tree as
// junk. Soft-deleted (the same delete the UI does, so the same idea could be
// planted again) and the fingerprint cleared so the name is not held hostage.
//
// Guarded by ai_settings.arch_test_node_cleaned rather than run as a standing
// rule: this is a specific piece of leftover, not a policy that any node named
// "test" is junk forever.
export function cleanupTestArchNode(db) {
  const row = db.prepare(`SELECT arch_test_node_cleaned FROM ai_settings WHERE id='global'`).get();
  if (!row || row.arch_test_node_cleaned) return { skipped: true };
  const result = db.prepare(`
    UPDATE architecture_nodes
       SET deleted_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), fingerprint=NULL
     WHERE deleted_at IS NULL AND lower(trim(name))='test'
  `).run();
  db.prepare(`UPDATE ai_settings SET arch_test_node_cleaned=1 WHERE id='global'`).run();
  return { removed: result.changes };
}

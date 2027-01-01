'use strict';

// The pipeline organizer: the owner's view of this relay's pipelines, over
// the tables of migration 0088. Pins, tags, the Quick switches bar, the
// overview's sort and the owner's pause switch.
//
// None of it is in the pipeline text, none of it is mirrored, and a change
// makes no revision and leaves `version`, `updated_at`, agents may run and
// the control values alone. Rows are keyed by `pipeline_id`: a rename keeps
// them; the pipeline service drops them in the soft delete's transaction
// (dropFor), so a key made again starts clean, and drops the Quick switch
// entries of controls the file no longer declares (pruneControls) where it
// prunes their values.
//
// Every write is the person's: an agent or another relay is refused
// (PIPELINE_ORG_OWNER_ONLY). The pipeline service checks the pipeline
// (PIPELINE_NOT_FOUND, PIPELINE_DELETED) and hands the row in.
//
// Without the tables (0088 failed at boot) every write answers
// PIPELINE_ORG_UNAVAILABLE, reading answers nothing, and pipelines work as
// before.
//
// The owner's pause switch: a pipeline is paused when its file
// (`run.paused`) or the switch says so (`pausedBy`). Switching it on adds 1
// to its epoch, which the triggers put in the dedupe key of the first
// skipped row of a pause.
//
// Groups (migration 0089) and the computed families: pipeline-org-families.mjs.

import { randomBytes } from 'node:crypto';

import { declaredControls } from '../../shared/pipeline-controls.mjs';
import {
  PIPELINE_ORG_PINS_TABLE,
  PIPELINE_ORG_QUICK_TABLE,
  PIPELINE_ORG_TAGS_TABLE,
  PIPELINE_OWNER_PAUSE_TABLE,
  hasPipelineOrganizer,
} from '../migrations/0088-pipeline-organizer.mjs';
import { createPipelineOrgAgents } from './pipeline-org-agents.mjs';
import { createPipelineOrgGroups } from './pipeline-org-families.mjs';

export const PIPELINE_ORG_LIMITS = Object.freeze({
  tagLength: 24,
  tagsPerPipeline: 8,
  tagsPerRelay: 100,
  pins: 50,
  quick: 24,
});

export const PIPELINE_ORG_SORTS = Object.freeze(['name', 'last_run', 'last_change']);
export const PIPELINE_ORG_QUICK_KINDS = Object.freeze(['control', 'agents_may_run', 'pause']);
export const PIPELINE_ORG_SORT_SETTING = 'pipelines_overview_sort';

export const PIPELINE_ORG_ERRORS = Object.freeze({
  ownerOnly: 'PIPELINE_ORG_OWNER_ONLY',
  invalid: 'PIPELINE_ORG_INVALID',
  limit: 'PIPELINE_ORG_LIMIT',
  stale: 'PIPELINE_ORG_STALE',
  unavailable: 'PIPELINE_ORG_UNAVAILABLE',
  pausedInFile: 'PIPELINE_PAUSED_IN_FILE',
  agentsOff: 'PIPELINE_ORG_AGENTS_OFF',
  peer: 'PIPELINE_ORG_PEER_REFUSED',
  ownerGroup: 'PIPELINE_ORG_OWNER_GROUP',
});

export const PIPELINE_ORG_STATUS = Object.freeze({
  PIPELINE_ORG_AGENTS_OFF: 403,
  PIPELINE_ORG_PEER_REFUSED: 403,
  PIPELINE_ORG_OWNER_GROUP: 403,
  PIPELINE_ORG_OWNER_ONLY: 403,
  PIPELINE_ORG_INVALID: 400,
  PIPELINE_ORG_LIMIT: 400,
  PIPELINE_ORG_STALE: 409,
  PIPELINE_ORG_UNAVAILABLE: 503,
  PIPELINE_PAUSED_IN_FILE: 409,
});

const TAG_RE = /^[\p{L}\p{N}_.-]+$/u;

/**
 * A tag as it is stored: trimmed, lower-cased, inner whitespace folded to
 * one `-`. '' for nothing; null when it holds a character tags do not take.
 */
export function normalizeTag(value) {
  const tag = String(value ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!tag) return '';
  return TAG_RE.test(tag) ? tag : null;
}

/**
 * Why a pipeline of the overview needs attention, as codes (the list row
 * after the run facts joined it):
 * - problems: it has problems;
 * - last_run_failed: its last run failed or is held;
 * - queued: runs wait in its queue, or the queue is full;
 * - mirror: its mirror file changed;
 * - agents_off_by_edit: agents may run is off because of an agent's edit.
 */
export function attentionOf(pipeline) {
  const out = [];
  if (Number(pipeline?.problemCount) > 0) out.push('problems');
  const last = String(pipeline?.runs?.last?.state || '');
  if (last === 'failed' || last === 'held') out.push('last_run_failed');
  if (Number(pipeline?.runs?.queued) > 0 || pipeline?.runs?.full) out.push('queued');
  if (pipeline?.mirror?.warning) out.push('mirror');
  if (pipeline?.agentsMayRun !== true && pipeline?.agentsMayRunChange?.reason === 'agent_edit') out.push('agents_off_by_edit');
  return out;
}

function defaultFail(code, message, details) {
  const error = new Error(message || code);
  error.code = code;
  error.status = PIPELINE_ORG_STATUS[code] || 400;
  error.details = details;
  throw error;
}

export function createPipelineOrganizer({
  db,
  now = () => Date.now(),
  randomId = (prefix) => `${prefix}${randomBytes(9).toString('base64url')}`,
  fail = defaultFail,
} = {}) {
  if (!db) throw new Error('createPipelineOrganizer needs db');
  const iso = () => new Date(now()).toISOString();
  let ready = false;
  let sql = null;
  const groups = createPipelineOrgGroups({ db, iso, randomId, fail, errors: PIPELINE_ORG_ERRORS });

  /** Whether the 0088 tables are there (asked again until they are). */
  function available() {
    if (ready) return true;
    try {
      ready = hasPipelineOrganizer(db);
    } catch {
      ready = false;
    }
    if (ready) sql = prepare();
    return ready;
  }

  function prepare() {
    const live = (table) => `${table} JOIN pipelines p ON p.id = ${table}.pipeline_id AND p.deleted_at IS NULL`;
    return {
      pins: db.prepare(`SELECT ${PIPELINE_ORG_PINS_TABLE}.pipeline_id AS id FROM ${live(PIPELINE_ORG_PINS_TABLE)} ORDER BY position, pinned_at`),
      pinOf: db.prepare(`SELECT position FROM ${PIPELINE_ORG_PINS_TABLE} WHERE pipeline_id = ?`),
      pinCount: db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_ORG_PINS_TABLE}`),
      allPins: db.prepare(`SELECT pipeline_id AS id FROM ${PIPELINE_ORG_PINS_TABLE} ORDER BY position, pinned_at`),
      addPin: db.prepare(`INSERT INTO ${PIPELINE_ORG_PINS_TABLE} (pipeline_id, position, pinned_at) VALUES (?, ?, ?)`),
      dropPin: db.prepare(`DELETE FROM ${PIPELINE_ORG_PINS_TABLE} WHERE pipeline_id = ?`),
      movePin: db.prepare(`UPDATE ${PIPELINE_ORG_PINS_TABLE} SET position = ? WHERE pipeline_id = ?`),
      tagsOf: db.prepare(`SELECT tag FROM ${PIPELINE_ORG_TAGS_TABLE} WHERE pipeline_id = ? ORDER BY tag`),
      allTags: db.prepare(`SELECT ${PIPELINE_ORG_TAGS_TABLE}.pipeline_id AS id, tag FROM ${live(PIPELINE_ORG_TAGS_TABLE)} ORDER BY tag`),
      tagCounts: db.prepare(`SELECT tag, COUNT(*) AS n FROM ${live(PIPELINE_ORG_TAGS_TABLE)} GROUP BY tag ORDER BY tag`),
      otherTags: db.prepare(`SELECT DISTINCT tag FROM ${live(PIPELINE_ORG_TAGS_TABLE)} WHERE ${PIPELINE_ORG_TAGS_TABLE}.pipeline_id <> ?`),
      addTag: db.prepare(`INSERT INTO ${PIPELINE_ORG_TAGS_TABLE} (pipeline_id, tag, added_at, added_by_json) VALUES (?, ?, ?, ?)`),
      dropTag: db.prepare(`DELETE FROM ${PIPELINE_ORG_TAGS_TABLE} WHERE pipeline_id = ? AND tag = ?`),
      dropTags: db.prepare(`DELETE FROM ${PIPELINE_ORG_TAGS_TABLE} WHERE pipeline_id = ?`),
      quick: db.prepare(`SELECT ${PIPELINE_ORG_QUICK_TABLE}.id AS id, ${PIPELINE_ORG_QUICK_TABLE}.pipeline_id AS pipelineId, kind, control_key AS controlKey
        FROM ${live(PIPELINE_ORG_QUICK_TABLE)} ORDER BY position, added_at`),
      allQuick: db.prepare(`SELECT id, pipeline_id AS pipelineId, kind, control_key AS controlKey FROM ${PIPELINE_ORG_QUICK_TABLE} ORDER BY position, added_at`),
      quickOf: db.prepare(`SELECT id, kind, control_key AS controlKey FROM ${PIPELINE_ORG_QUICK_TABLE} WHERE pipeline_id = ?`),
      quickSame: db.prepare(`SELECT id FROM ${PIPELINE_ORG_QUICK_TABLE} WHERE pipeline_id = ? AND kind = ? AND control_key = ?`),
      quickCount: db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_ORG_QUICK_TABLE}`),
      addQuick: db.prepare(`INSERT INTO ${PIPELINE_ORG_QUICK_TABLE} (id, pipeline_id, kind, control_key, position, added_at) VALUES (?, ?, ?, ?, ?, ?)`),
      dropQuick: db.prepare(`DELETE FROM ${PIPELINE_ORG_QUICK_TABLE} WHERE id = ?`),
      dropQuickOf: db.prepare(`DELETE FROM ${PIPELINE_ORG_QUICK_TABLE} WHERE pipeline_id = ?`),
      moveQuick: db.prepare(`UPDATE ${PIPELINE_ORG_QUICK_TABLE} SET position = ? WHERE id = ?`),
      pause: db.prepare(`SELECT paused, epoch, updated_at, updated_by_json FROM ${PIPELINE_OWNER_PAUSE_TABLE} WHERE pipeline_id = ?`),
      setPause: db.prepare(`INSERT INTO ${PIPELINE_OWNER_PAUSE_TABLE} (pipeline_id, paused, epoch, updated_at, updated_by_json)
        VALUES (@id, @paused, @epoch, @at, @by)
        ON CONFLICT (pipeline_id) DO UPDATE SET paused = excluded.paused, epoch = excluded.epoch, updated_at = excluded.updated_at, updated_by_json = excluded.updated_by_json`),
      dropPause: db.prepare(`DELETE FROM ${PIPELINE_OWNER_PAUSE_TABLE} WHERE pipeline_id = ?`),
    };
  }

  function need() {
    if (!available()) fail(PIPELINE_ORG_ERRORS.unavailable, 'the pipeline organizer is not set up on this relay (migration 0088); see the server log', {});
  }

  function owner(actor) {
    if (actor?.kind !== 'person') fail(PIPELINE_ORG_ERRORS.ownerOnly, 'only the owner arranges pipelines and flips the pause switch, in the Pipelines view', {});
  }

  /** A pipeline's whole new tag list, normalized, each once; refused past the tag rules. */
  function wantedTags(tags) {
    if (!Array.isArray(tags)) fail(PIPELINE_ORG_ERRORS.invalid, 'tags must be a list', { field: 'tags' });
    const wanted = [];
    for (const raw of tags) {
      const tag = normalizeTag(raw);
      if (tag === null) fail(PIPELINE_ORG_ERRORS.invalid, `the tag "${String(raw).slice(0, 40)}" holds a character tags do not take (letters, digits, -, _ and . only)`, { field: 'tags' });
      if (!tag) continue;
      if (tag.length > PIPELINE_ORG_LIMITS.tagLength) fail(PIPELINE_ORG_ERRORS.limit, `a tag has at most ${PIPELINE_ORG_LIMITS.tagLength} characters`, { field: 'tags', limit: 'tagLength', max: PIPELINE_ORG_LIMITS.tagLength });
      if (!wanted.includes(tag)) wanted.push(tag);
    }
    if (wanted.length > PIPELINE_ORG_LIMITS.tagsPerPipeline) fail(PIPELINE_ORG_ERRORS.limit, `a pipeline has at most ${PIPELINE_ORG_LIMITS.tagsPerPipeline} tags`, { field: 'tags', limit: 'tagsPerPipeline', max: PIPELINE_ORG_LIMITS.tagsPerPipeline });
    return wanted;
  }

  /** The relay's limit of different tags, with `wanted` as the pipeline's (inside the write's transaction). */
  function relayLimit(pipelineId, wanted) {
    const others = new Set(sql.otherTags.all(pipelineId).map((entry) => entry.tag));
    for (const tag of wanted) others.add(tag);
    if (others.size > PIPELINE_ORG_LIMITS.tagsPerRelay) fail(PIPELINE_ORG_ERRORS.limit, `this relay has at most ${PIPELINE_ORG_LIMITS.tagsPerRelay} different tags`, { field: 'tags', limit: 'tagsPerRelay', max: PIPELINE_ORG_LIMITS.tagsPerRelay });
  }

  const agents = createPipelineOrgAgents({ db, iso, randomId, fail, errors: PIPELINE_ORG_ERRORS, groups, tags: { wanted: wantedTags, relayLimit } });

  function renumberPins() {
    sql.allPins.all().forEach((row, index) => sql.movePin.run(index, row.id));
  }

  function renumberQuick() {
    sql.allQuick.all().forEach((row, index) => sql.moveQuick.run(index, row.id));
  }

  // -- reading --------------------------------------------------------------

  /** Pinned position (or null), tags and group of each pipeline that has any: Map id → { pinned, tags, group? }. */
  function orgById() {
    const out = new Map();
    if (!available()) return out;
    const of = (id) => {
      if (!out.has(id)) out.set(id, { pinned: null, tags: [] });
      return out.get(id);
    };
    sql.pins.all().forEach((row, index) => { of(row.id).pinned = index; });
    for (const row of sql.allTags.all()) of(row.id).tags.push(row.tag);
    for (const [id, group] of groups.memberById()) of(id).group = group;
    for (const [id, tags] of agents.agentTags()) if (out.has(id)) out.get(id).agentTags = tags;
    return out;
  }

  /** The overview's own facts: the Quick switches, the sort, the tags in use with their counts, the groups (with 0089). Null without the tables. */
  function overview() {
    if (!available()) return null;
    const tagCounts = {};
    for (const row of sql.tagCounts.all()) tagCounts[row.tag] = row.n;
    const list = groups.list();
    return { quick: sql.quick.all(), sort: sortSetting(), tagCounts, ...(list ? { groups: list } : {}), agentsMayOrganize: agents.mayOrganize() };
  }

  /** The tags of one pipeline (a later copy to another relay carries these, nothing else). */
  function tagsOf(pipelineId) {
    if (!available()) return [];
    return sql.tagsOf.all(pipelineId).map((row) => row.tag);
  }

  function sortSetting() {
    try {
      const row = db.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(PIPELINE_ORG_SORT_SETTING);
      return PIPELINE_ORG_SORTS.includes(row?.value) ? row.value : 'name';
    } catch {
      return 'name';
    }
  }

  /** The owner's pause switch of a pipeline: { paused, epoch }. */
  function pauseOf(pipelineId) {
    if (!available()) return { paused: false, epoch: 0 };
    const row = sql.pause.get(pipelineId);
    return row ? { paused: row.paused === 1, epoch: Number(row.epoch) || 0 } : { paused: false, epoch: 0 };
  }

  // -- the pipeline service's hooks (inside its transactions) -----------------

  /** A soft delete: every organizer row of the pipeline goes, the others' positions stay dense. */
  function dropFor(pipelineId) {
    if (!available()) return;
    sql.dropPin.run(pipelineId);
    sql.dropTags.run(pipelineId);
    sql.dropQuickOf.run(pipelineId);
    sql.dropPause.run(pipelineId);
    groups.dropFor(pipelineId);
    renumberPins();
    renumberQuick();
  }

  /** A save: the Quick switch entries of controls the file no longer declares go. */
  function pruneControls(pipelineId, model) {
    if (!available()) return;
    const keys = new Set(declaredControls(model).filter((control) => control.type === 'switch').map((control) => control.key));
    let dropped = 0;
    for (const entry of sql.quickOf.all(pipelineId)) {
      if (entry.kind === 'control' && !keys.has(entry.controlKey)) {
        sql.dropQuick.run(entry.id);
        dropped += 1;
      }
    }
    if (dropped) renumberQuick();
  }

  // -- writes (the person's) ----------------------------------------------------

  /** Pins or unpins `row`, replaces its tags and/or moves it into a group (null: none). Answers { pinned, tags, group }. */
  function setPipeline(actor, row, { pinned, tags, groupId } = {}) {
    owner(actor);
    need();
    if (pinned !== undefined && typeof pinned !== 'boolean') fail(PIPELINE_ORG_ERRORS.invalid, 'pinned must be true or false', { field: 'pinned' });
    const wanted = tags === undefined ? null : wantedTags(tags);
    const at = iso();
    db.transaction(() => {
      if (wanted) {
        relayLimit(row.id, wanted);
        agents.ownerEdited({ pipelineId: row.id });
        const had = sql.tagsOf.all(row.id).map((entry) => entry.tag);
        for (const tag of had) if (!wanted.includes(tag)) sql.dropTag.run(row.id, tag);
        for (const tag of wanted) if (!had.includes(tag)) sql.addTag.run(row.id, tag, at, JSON.stringify({ kind: 'person' }));
      }
      if (pinned === true && !sql.pinOf.get(row.id)) {
        const count = sql.pinCount.get().n;
        if (count >= PIPELINE_ORG_LIMITS.pins) fail(PIPELINE_ORG_ERRORS.limit, `at most ${PIPELINE_ORG_LIMITS.pins} pipelines are pinned`, { field: 'pinned', limit: 'pins', max: PIPELINE_ORG_LIMITS.pins });
        sql.addPin.run(row.id, count, at);
      } else if (pinned === false && sql.pinOf.get(row.id)) {
        sql.dropPin.run(row.id);
        renumberPins();
      }
      if (groupId !== undefined) groups.setMember(row.id, groupId);
    }).immediate();
    const pin = sql.pinOf.get(row.id);
    return { ok: true, pipelineId: row.id, key: row.key, pinned: pin ? pin.position : null, tags: tagsOf(row.id), group: groups.groupOf(row.id) };
  }

  /** The same ids, each once, in any order. */
  function sameSet(given, stored) {
    if (!Array.isArray(given) || given.length !== stored.length) return false;
    const wanted = new Set(stored);
    const seen = new Set();
    for (const id of given) {
      if (typeof id !== 'string' || !wanted.has(id) || seen.has(id)) return false;
      seen.add(id);
    }
    return true;
  }

  /** New orders: `pins` (pipeline ids), `quick` (entry ids), `groups` (group ids), `members` ({ groupId: pipeline ids }), each the whole stored list. */
  function setOrder(actor, { pins, quick, groups: groupOrder, members } = {}) {
    owner(actor);
    need();
    if ([pins, quick, groupOrder, members].every((list) => list === undefined)) fail(PIPELINE_ORG_ERRORS.invalid, 'give pins, quick, groups or members', { field: 'pins' });
    db.transaction(() => {
      if (pins !== undefined) {
        if (!sameSet(pins, sql.allPins.all().map((row) => row.id))) fail(PIPELINE_ORG_ERRORS.stale, 'the pins changed elsewhere; reload and try again', { field: 'pins' });
        pins.forEach((id, index) => sql.movePin.run(index, id));
      }
      if (quick !== undefined) {
        if (!sameSet(quick, sql.allQuick.all().map((row) => row.id))) fail(PIPELINE_ORG_ERRORS.stale, 'the Quick switches changed elsewhere; reload and try again', { field: 'quick' });
        quick.forEach((id, index) => sql.moveQuick.run(index, id));
      }
      if (groupOrder !== undefined || members !== undefined) groups.setOrder({ groups: groupOrder, members }, sameSet);
    }).immediate();
    return { ok: true, ...overview() };
  }

  /** Adds an entry to the Quick switches bar (`row`'s, with its model); one already there is answered as it is. */
  function addQuick(actor, row, model, { kind, controlKey } = {}) {
    owner(actor);
    need();
    if (!PIPELINE_ORG_QUICK_KINDS.includes(kind)) fail(PIPELINE_ORG_ERRORS.invalid, `kind must be ${PIPELINE_ORG_QUICK_KINDS.join(', ')}`, { field: 'kind' });
    const key = kind === 'control' ? String(controlKey ?? '').trim() : '';
    if (kind === 'control' && !declaredControls(model).some((control) => control.key === key && control.type === 'switch')) {
      fail(PIPELINE_ORG_ERRORS.invalid, `the pipeline ${row.key} declares no switch ${key || '(none given)'}`, { field: 'controlKey' });
    }
    const id = db.transaction(() => {
      const same = sql.quickSame.get(row.id, kind, key);
      if (same) return same.id;
      const count = sql.quickCount.get().n;
      if (count >= PIPELINE_ORG_LIMITS.quick) fail(PIPELINE_ORG_ERRORS.limit, `the Quick switches bar holds at most ${PIPELINE_ORG_LIMITS.quick} switches`, { field: 'add', limit: 'quick', max: PIPELINE_ORG_LIMITS.quick });
      const made = randomId('pq_');
      sql.addQuick.run(made, row.id, kind, key, count, iso());
      return made;
    }).immediate();
    return { ok: true, entryId: id, ...overview() };
  }

  function removeQuick(actor, entryId) {
    owner(actor);
    need();
    const id = String(entryId ?? '').trim();
    if (!id) fail(PIPELINE_ORG_ERRORS.invalid, 'remove names a Quick switch entry', { field: 'remove' });
    const removed = db.transaction(() => {
      const done = sql.dropQuick.run(id).changes > 0;
      if (done) renumberQuick();
      return done;
    }).immediate();
    return { ok: true, removed, ...overview() };
  }

  /** A group: { create: { name, parentId? } }, { rename: { id, name } }, { delete: id } or { collapse: { id, collapsed } }. */
  function setGroup(actor, body = {}) {
    owner(actor);
    need();
    const groupId = db.transaction(() => {
      if (body.create) return groups.create(body.create, { kind: 'person' });
      if (body.rename) {
        agents.ownerEdited({ groupId: body.rename.id });
        return groups.rename(body.rename);
      }
      if (body.delete != null) return groups.remove(body.delete);
      if (body.collapse) return groups.collapse(body.collapse);
      return fail(PIPELINE_ORG_ERRORS.invalid, 'give create, rename, delete or collapse', { field: 'create' });
    }).immediate();
    return { ok: true, ...(groupId ? { groupId } : {}), ...overview() };
  }

  function setSort(actor, sort) {
    owner(actor);
    need();
    if (!PIPELINE_ORG_SORTS.includes(sort)) fail(PIPELINE_ORG_ERRORS.invalid, `sort must be ${PIPELINE_ORG_SORTS.join(', ')}`, { field: 'sort' });
    db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(PIPELINE_ORG_SORT_SETTING, sort, iso());
    return { ok: true, sort };
  }

  /**
   * The owner's pause switch (inside the caller's transaction). `filePaused`:
   * the file's run.paused; switching off while it pauses is refused
   * (PIPELINE_PAUSED_IN_FILE) unless it is off already. True when it changed.
   */
  function setPause(actor, pipelineId, on, { filePaused = false, record = { kind: 'person' } } = {}) {
    owner(actor);
    need();
    if (typeof on !== 'boolean') fail(PIPELINE_ORG_ERRORS.invalid, 'on must be true or false', { field: 'on' });
    const current = pauseOf(pipelineId);
    if (current.paused === on) return false;
    if (!on && filePaused) fail(PIPELINE_ORG_ERRORS.pausedInFile, 'paused in the pipeline file (run.paused); edit the file to resume', { field: 'on' });
    sql.setPause.run({ id: pipelineId, paused: on ? 1 : 0, epoch: current.epoch + (on ? 1 : 0), at: iso(), by: JSON.stringify(record || {}) });
    return true;
  }

  // -- agents tidying up (pipeline-org-agents.mjs) -----------------------------

  /** The owner's switch "Agents may tag and group pipelines". */
  function setAgentsMayOrganize(actor, on) {
    owner(actor);
    need();
    return { ok: true, agentsMayOrganize: agents.setMayOrganize(on) };
  }

  /** One organize_pipelines call of an agent of this relay (the tool checked the switch and the right). */
  function organizeAsAgent(actor, body) {
    need();
    if (!agents.mayOrganize()) fail(PIPELINE_ORG_ERRORS.agentsOff, 'the owner has not let agents organize pipelines (Settings → Pipelines)', {});
    return agents.apply(actor, body);
  }

  /** The owner's Undo or OK on an Inbox notice of agents' changes, up to the card's `lastChangeId` when given. */
  function answerAgentChange(actor, id, answer, lastChangeId) {
    owner(actor);
    need();
    if (answer !== 'undo' && answer !== 'ok') fail(PIPELINE_ORG_ERRORS.invalid, 'answer must be undo or ok', { field: 'answer' });
    return { ok: true, ...(answer === 'undo' ? agents.undo(id, lastChangeId) : agents.seen(id, lastChangeId)) };
  }

  return {
    available,
    agentsMayOrganize: () => agents.mayOrganize(),
    setAgentsMayOrganize,
    organizeAsAgent,
    agentNotices: () => agents.notices(),
    answerAgentChange,
    orgById,
    overview,
    tagsOf,
    pauseOf,
    dropFor,
    pruneControls,
    setPipeline,
    setOrder,
    addQuick,
    removeQuick,
    setGroup,
    setSort,
    setPause,
  };
}

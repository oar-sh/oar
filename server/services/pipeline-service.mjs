'use strict';

// Pipelines on their home relay: the rules over the tables of migration
// 0061 (repositories/pipeline-repository.mjs).
//
// A pipeline is one Markdown file (shared/pipeline-format.mjs), kept as its
// text and as the parsed model. Its key is the header's `pipeline:` and its
// `paused` flag the header's run.paused: the text is the single source.
// `state` is draft or active. A text that cannot be read is refused in
// every state. A text with property, port, schema, wiring or route problems
// (shared/pipeline-properties.mjs, shared/pipeline-ports.mjs) may be saved
// as a draft, which shows them and cannot be run (`usable: false`); as
// active it is refused.
//
// Calls (S14.3): a `pipeline` segment calls another pipeline here. Its call
// problems depend on the other pipelines, so they are checked inside the
// write transaction (pipeline-calls.mjs) and stored with the format's. An
// active save with one is refused; a draft keeps them. A save that breaks
// its callers goes through: their stored problems are rewritten in the same
// transaction and the answer's `warnings` name the active ones. A pipeline
// that active pipelines call, or that live runs pin, is not deleted
// (PIPELINE_IN_USE).
//
// Every saved change is a revision: its number, who made it, the whole text
// after it and the unified line diff from the one before. `version` is the
// pipeline's latest revision number. A write may carry the `version` it
// read; when the pipeline changed since, it is refused with
// PIPELINE_CONFLICT in the shape of the projects' conflict (who changed it,
// when, the version now). A write that changes nothing makes no revision.
// Deleting is soft and a revision too; the key is free again afterwards.
// Reverting makes a new revision whose text is the old one.
//
// Every write is one synchronous transaction. After it committed, the repo
// mirror is brought in line (pipeline-mirror.mjs; its state is not part of
// the version) and `onChange({ pipelineId, key, version, action })` is
// called.
//
// The actor of a write is { kind: 'person'|'agent'|'peer'|'cli', relayId,
// conversationId, calledAs, relayName }, as for projects. This service asks
// for no right and reads no grant: who may create or change a pipeline is
// decided by its caller before the write. The cli token and an agent without
// a session may read but write nothing.
//
// A pipeline's controls (shared/pipeline-controls.mjs) keep their values
// here, not in the text: setControls writes them, logs each flip (who, key,
// from, to; the history shows it among the revisions) and tells
// `onChange({ pipelineId, key, version, action: 'control', flips,
// controls })`. A save drops the values of keys the file no longer declares.

import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';

import { unifiedLineDiff } from '../../shared/line-diff.mjs';
import { PIPELINE_CHECKS_VERSION, parsePipelineText, pipelineModelDifference, validatePipelineText, writePipelineText } from '../../shared/pipeline-format.mjs';
import { isCallProblem } from '../../shared/pipeline-calls.mjs';
import { createPipelineRepository } from '../repositories/pipeline-repository.mjs';
import { createPipelineCalls, problemsByLine } from './pipeline-calls.mjs';
import { readMirrorFile, syncMirror } from './pipeline-mirror.mjs';
import { declaredControls, switchValue } from '../../shared/pipeline-controls.mjs';
import { PIPELINE_CONTROL_FLIPS_TABLE, PIPELINE_CONTROL_VALUES_TABLE, migratePipelineControls } from '../migrations/0072-pipeline-controls.mjs';

export const PIPELINE_ID_PREFIX = 'ppl_';
export const PIPELINE_STATES = Object.freeze(['draft', 'active']);
export const PIPELINE_ACTOR_KINDS = Object.freeze(['person', 'agent', 'peer', 'cli']);
export const PIPELINE_LIMITS = Object.freeze({
  // UTF-8 bytes of a pipeline's file.
  text: 256 * 1024,
  note: 2_000,
  revisionsPage: 20,
  revisionsPageMax: 200,
});

export const PIPELINE_ERRORS = Object.freeze({
  notFound: 'PIPELINE_NOT_FOUND',
  deleted: 'PIPELINE_DELETED',
  conflict: 'PIPELINE_CONFLICT',
  invalid: 'PIPELINE_INVALID',
  tooLong: 'PIPELINE_TOO_LONG',
  keyTaken: 'PIPELINE_KEY_TAKEN',
  keyReserved: 'PIPELINE_KEY_RESERVED',
  unusable: 'PIPELINE_UNUSABLE',
  inUse: 'PIPELINE_IN_USE',
  revisionNotFound: 'PIPELINE_REVISION_NOT_FOUND',
  readOnlyCaller: 'PIPELINE_READ_ONLY_CALLER',
  mirror: 'PIPELINE_MIRROR',
  controlUnknown: 'PIPELINE_CONTROL_UNKNOWN',
});

const STATUS = Object.freeze({
  PIPELINE_NOT_FOUND: 404,
  PIPELINE_DELETED: 410,
  PIPELINE_CONFLICT: 409,
  PIPELINE_INVALID: 400,
  PIPELINE_TOO_LONG: 400,
  PIPELINE_KEY_TAKEN: 409,
  PIPELINE_KEY_RESERVED: 400,
  PIPELINE_UNUSABLE: 422,
  PIPELINE_IN_USE: 409,
  PIPELINE_REVISION_NOT_FOUND: 404,
  PIPELINE_READ_ONLY_CALLER: 403,
  PIPELINE_MIRROR: 409,
  PIPELINE_CONTROL_UNKNOWN: 404,
});

/**
 * Keys a pipeline may not take: the literal paths under /api/pipelines/
 * that are matched before `/:pipelineId`, so such a key could not be
 * addressed by it.
 */
export const RESERVED_PIPELINE_KEYS = Object.freeze(['check', 'schema']);

function refuseReservedKey(key) {
  if (RESERVED_PIPELINE_KEYS.includes(String(key).toLowerCase())) {
    fail(PIPELINE_ERRORS.keyReserved, `the key ${key} is reserved; choose another`, { key, field: 'pipeline', reserved: [...RESERVED_PIPELINE_KEYS] });
  }
}

export class PipelineError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'PipelineError';
    this.code = code;
    this.status = STATUS[code] || 400;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, status: this.status, message: this.message, details: this.details };
  }
}

function fail(code, message, details) {
  throw new PipelineError(code, message, details);
}

const trimmed = (value) => (typeof value === 'string' ? value.trim() : (value == null ? '' : String(value).trim()));
const json = (value) => (value == null ? null : JSON.stringify(value));

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/** A pipeline's file as it is stored: LF line ends, no byte order mark. */
export function normalizePipelineText(text) {
  return String(text ?? '').replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
}

/**
 * @param {object} options
 * @param {object} options.db              better-sqlite3 database (migration 0061 applied)
 * @param {string} options.selfRelayId     this relay's id: the home of the pipelines made here
 * @param {string|object|Function} [options.mirrorRoot]  the folder a relative pipeline cwd is resolved in: the
 *                                         pipeline root (pipeline-root.mjs), or a getter read at each use
 * @param {object} [options.fs]            node:fs, for the mirror
 * @param {Function} [options.onChange]    called after a committed write
 */
export function createPipelineService({
  db,
  repository = createPipelineRepository(db),
  selfRelayId,
  mirrorRoot = null,
  fs = undefined,
  now = () => Date.now(),
  randomId = (prefix) => `${prefix}${randomBytes(9).toString('base64url')}`,
  onChange = null,
  // ({ model, text }) => { problems, warnings }: the names of paired relays the file uses (pipeline-relay-names.mjs).
  relayCheck = null,
  logger = console,
} = {}) {
  if (!db) throw new Error('createPipelineService needs db');
  const self = trimmed(selfRelayId);
  if (!self) throw new Error('createPipelineService needs selfRelayId');
  const repo = repository;
  const calls = createPipelineCalls({ db, repository: repo, now, logger });
  const controls = createPipelineControls({ db, now });
  const iso = () => new Date(now()).toISOString();

  // -- actors ---------------------------------------------------------------

  function writerOf(actor) {
    if (!actor || typeof actor !== 'object' || !PIPELINE_ACTOR_KINDS.includes(actor.kind)) {
      fail(PIPELINE_ERRORS.invalid, 'actor kind must be person, agent, peer or cli', { field: 'actor' });
    }
    if (actor.kind === 'cli') fail(PIPELINE_ERRORS.readOnlyCaller, 'the cli token may read pipelines but not change them');
    const given = trimmed(actor.relayId);
    if (actor.kind === 'person' && given && given !== self) {
      fail(PIPELINE_ERRORS.invalid, 'the person writing here is this relay\'s owner; another relay writes as a peer', { field: 'actor.relayId' });
    }
    const relayId = given || (actor.kind === 'person' ? self : '');
    if (!relayId) fail(PIPELINE_ERRORS.invalid, 'actor relayId is required', { field: 'actor.relayId' });
    const conversationId = trimmed(actor.conversationId) || null;
    if (actor.kind !== 'person' && !conversationId) {
      fail(PIPELINE_ERRORS.readOnlyCaller, 'an agent without a session may read pipelines but not change them');
    }
    return {
      kind: actor.kind === 'person' ? 'person' : 'agent',
      relayId,
      conversationId,
      calledAs: trimmed(actor.calledAs) || null,
      relayName: trimmed(actor.relayName),
    };
  }

  // -- reading --------------------------------------------------------------

  function locate(ref, { deleted = false } = {}) {
    const wanted = trimmed(ref);
    if (!wanted) fail(PIPELINE_ERRORS.invalid, 'pipeline is required', { field: 'pipeline' });
    const byId = wanted.startsWith(PIPELINE_ID_PREFIX) ? repo.pipelineById(wanted) : null;
    const row = byId || repo.pipelineByKey(wanted);
    if (row && (!row.deleted_at || deleted)) return row;
    const gone = row || repo.deletedByKey(wanted);
    if (gone) {
      if (deleted) return gone;
      fail(PIPELINE_ERRORS.deleted, 'the pipeline was deleted', { pipelineId: gone.id, key: gone.key, deletedAt: gone.deleted_at });
    }
    return fail(PIPELINE_ERRORS.notFound, 'no such pipeline', { pipeline: wanted });
  }

  function summary(row) {
    const mirror = parseJson(row.mirror_json);
    return {
      id: row.id,
      key: row.key,
      title: row.title,
      state: row.state,
      paused: !!row.paused,
      version: row.version,
      homeRelayId: row.home_relay_id,
      createdBy: parseJson(row.created_by_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
      mirror,
    };
  }

  // A saved text always reads (checked() refuses one that does not), and its
  // problems were stored with it: reading checks nothing again, unless the
  // checks changed since (problems_version). Then the text is checked again
  // in memory; reading writes nothing, the next save stores the new result.
  // The stored call problems stay: they are not the file's alone. The relay
  // names are checked again either way (withRelays).
  function findingsOf(row) {
    if (row.problems_version === PIPELINE_CHECKS_VERSION) return { errors: [], problems: withRelays(row, parseJson(row.problems_json, [])) };
    const result = validatePipelineText(row.text_md);
    return { errors: result.ok ? [] : result.errors, problems: withRelays(row, withCalls(result.problems, (parseJson(row.problems_json, []) || []).filter(isCallProblem))) };
  }

  // The paired relays the file names are checked again on each read, asking
  // no relay: a pairing made or removed since the save shows at once.
  function withRelays(row, problems) {
    if (typeof relayCheck !== 'function') return problems;
    const model = parseJson(row.model_json);
    const owns = typeof relayCheck.owns === 'function' ? relayCheck.owns : () => false;
    const kept = (problems || []).filter((problem) => !owns(problem, model));
    const fresh = relayCheck({ model, text: row.text_md, read: true })?.problems || [];
    return fresh.length ? [...kept, ...fresh].sort(problemsByLine) : kept;
  }

  /** The file's problems with the call problems, in the order of the file. */
  function withCalls(problems, callProblems) {
    return callProblems.length ? [...problems, ...callProblems].sort(problemsByLine) : problems;
  }

  function view(row) {
    const { errors, problems } = findingsOf(row);
    const model = parseJson(row.model_json);
    return {
      ...summary(row),
      controls: controls.state(row.id, model),
      text: row.text_md,
      model,
      errors,
      problems,
      // Only a pipeline without problems can be run.
      usable: errors.length === 0 && problems.length === 0,
    };
  }

  function revisionSummary(row) {
    return {
      rev: row.rev,
      action: row.action,
      actor: parseJson(row.actor_json),
      note: row.note || '',
      at: row.created_at,
    };
  }

  // -- the mirror -----------------------------------------------------------

  const mirrorRootNow = () => (typeof mirrorRoot === 'function' ? mirrorRoot() : mirrorRoot);

  function mirrorOf(row, { at = null, ...options } = {}) {
    const model = parseJson(row.model_json);
    const previous = parseJson(row.mirror_json);
    const next = row.deleted_at ? previous : syncMirror({
      model, text: row.text_md, previous, root: mirrorRootNow(), ...(fs ? { fs } : {}), at: at || iso(), rev: row.version, ...options,
    });
    if (json(next) !== json(previous)) {
      try {
        repo.setMirror(row.id, json(next));
      } catch (error) {
        logger?.warn?.(`[pipelines] could not store the mirror state of ${row.key}: ${error?.message || error}`);
      }
    }
    return next;
  }

  // -- the write frame ------------------------------------------------------

  function tell(change) {
    if (typeof onChange !== 'function') return;
    try {
      onChange(change);
    } catch (error) {
      logger?.warn?.(`[pipelines] onChange failed: ${error?.message || error}`);
    }
  }

  function checkVersion(expected, row) {
    if (expected == null) return;
    const wanted = Number(expected);
    if (!Number.isInteger(wanted)) fail(PIPELINE_ERRORS.invalid, 'version must be an integer', { field: 'version' });
    if (wanted === row.version) return;
    const last = repo.lastRevision(row.id);
    const by = last ? parseJson(last.actor_json) : null;
    const at = last ? last.created_at : null;
    const who = !by ? 'someone' : by.kind === 'person' ? 'the owner'
      : `session ${by.conversationId || '?'}${by.relayName ? ` on relay "${by.relayName}"` : ''}`;
    fail(PIPELINE_ERRORS.conflict, `the pipeline changed since version ${wanted} (now ${row.version}): changed by ${who}${at ? ` at ${at}` : ''}; re-read and retry if still valid`, {
      pipelineId: row.id,
      state: row.state,
      version: row.version,
      by,
      at,
    });
  }

  function noteOf(value) {
    const note = trimmed(value);
    if (note.length > PIPELINE_LIMITS.note) fail(PIPELINE_ERRORS.tooLong, `note is longer than ${PIPELINE_LIMITS.note} characters`, { field: 'note', max: PIPELINE_LIMITS.note });
    return note || null;
  }

  function stateOf(value, fallback) {
    if (value == null) return fallback;
    if (!PIPELINE_STATES.includes(value)) fail(PIPELINE_ERRORS.invalid, `state must be ${PIPELINE_STATES.join(' or ')}`, { field: 'state' });
    return value;
  }

  /** The text checked for saving in `state`: its normal form and its model. */
  function checked(textInput, state) {
    const text = normalizePipelineText(textInput);
    if (!text.trim()) fail(PIPELINE_ERRORS.invalid, 'text is required', { field: 'text' });
    if (Buffer.byteLength(text, 'utf8') > PIPELINE_LIMITS.text) fail(PIPELINE_ERRORS.tooLong, `the pipeline file is larger than ${PIPELINE_LIMITS.text} bytes`, { field: 'text', max: PIPELINE_LIMITS.text });
    const result = validatePipelineText(text);
    if (!result.ok) {
      const first = result.errors[0];
      fail(PIPELINE_ERRORS.unusable, `the pipeline file cannot be read: line ${first.line}: ${first.message}${result.errors.length > 1 ? ` (and ${result.errors.length - 1} more)` : ''}`, {
        errors: result.errors, problems: [],
      });
    }
    if (state === 'active') refuseProblems(result.problems);
    return { text, model: result.model, problems: result.problems };
  }

  function refuseProblems(problems) {
    if (!problems.length) return;
    const first = problems[0];
    fail(PIPELINE_ERRORS.unusable, `an active pipeline must be free of problems: ${first.line ? `line ${first.line}: ` : ''}${first.message}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ''}; save it as a draft to keep working on it`, {
      errors: [], problems,
    });
  }

  /**
   * The call check of a save, inside its transaction: refuses an active one
   * with call problems; answers the problems to store and the warnings.
   */
  function checkCalls({ id, key, previousKey = null, model, text, state, problems }) {
    const found = calls.checkSave({ id, key, previousKey, model, text, state });
    if (state === 'active') refuseProblems(found.problems);
    const relays = typeof relayCheck === 'function' ? relayCheck({ model, text }) : null;
    if (relays?.problems?.length) {
      if (state === 'active') refuseProblems(relays.problems);
      problems = [...problems, ...relays.problems].sort(problemsByLine);
    }
    return { problems: withCalls(problems, found.problems), callers: found.callers, warnings: [...found.warnings, ...(relays?.warnings || [])] };
  }

  /** A delete inside its transaction: refused while the pipeline is in use; else its callers' problems are rewritten. */
  function checkDelete(row) {
    const using = calls.inUse(row.id);
    if (using.callers.length || using.runs.length) {
      const parts = [
        using.callers.length ? `the active pipeline${using.callers.length > 1 ? 's' : ''} ${using.callers.join(', ')} call${using.callers.length > 1 ? '' : 's'} it` : '',
        using.runs.length ? `${using.runs.length} run${using.runs.length > 1 ? 's' : ''} not ended use${using.runs.length > 1 ? '' : 's'} it (${using.runs.map((run) => `${run.pipelineKey} #${run.seq}`).join(', ')})` : '',
      ].filter(Boolean);
      fail(PIPELINE_ERRORS.inUse, `the pipeline ${row.key} is in use: ${parts.join('; ')}; change or draft the callers, or let the runs end, first`, {
        pipelineId: row.id, key: row.key, callers: using.callers, runs: using.runs,
      });
    }
    const found = calls.checkSave({ id: row.id, key: row.key, deleted: true });
    return { callers: found.callers, warnings: found.warnings };
  }

  /**
   * One change of an existing pipeline: `next(row)` answers { text, state,
   * action, note, deleted }. The text is read and checked before the
   * transaction (the checks never run while the database is locked); the
   * transaction then writes only if the row is still the one checked, else
   * the change is made again on the row as it is now.
   */
  function change(actorInput, ref, version, next) {
    const record = writerOf(actorInput);
    const at = iso();
    let result = null;
    for (let attempt = 0; !result; attempt += 1) {
      const seen = locate(ref);
      checkVersion(version, seen);
      const wanted = next(seen);
      const state = wanted.state ?? seen.state;
      const ready = wanted.deleted
        ? { text: seen.text_md, model: parseJson(seen.model_json), problems: parseJson(seen.problems_json, []) }
        : checked(wanted.text ?? seen.text_md, state);
      const newKey = wanted.deleted ? seen.key : ready.model.pipeline;
      ready.diff = unifiedLineDiff(seen.text_md, ready.text, { oldLabel: `${seen.key} (revision ${seen.version})`, newLabel: `${newKey} (revision ${seen.version + 1})` });
      result = db.transaction(() => {
        const row = locate(ref);
        if (row.id !== seen.id || row.version !== seen.version) {
          // Changed in between: the caller's version decides, else try again.
          checkVersion(version, row);
          if (attempt >= 2) {
            fail(PIPELINE_ERRORS.conflict, 'the pipeline kept changing while this change was checked; re-read and retry', {
              pipelineId: row.id, state: row.state, version: row.version, by: null, at: null,
            });
          }
          return null;
        }
        return write(row, wanted, state, ready);
      }).immediate();
    }
    if (result.unchanged) return { ok: true, pipelineId: result.row.id, key: result.row.key, state: result.row.state, version: result.row.version, unchanged: true };
    const { row, warnings } = result;
    const mirror = mirrorOf(row, { at });
    tell({ pipelineId: row.id, key: row.key, version: row.version, action: result.action });
    return { ok: true, pipelineId: row.id, key: row.key, state: row.state, version: row.version, rev: row.version, mirror, ...(warnings.length ? { warnings } : {}) };

    function write(row, wanted, state, ready) {
      const { text, model, diff } = ready;
      const key = wanted.deleted ? row.key : model.pipeline;
      const found = wanted.deleted
        ? { problems: ready.problems, ...checkDelete(row) }
        : checkCalls({ id: row.id, key, previousKey: row.key, model, text, state, problems: ready.problems });
      const { problems } = found;
      if (!wanted.deleted && text === row.text_md && state === row.state) {
        // Nothing to save, but problems found under older checks are replaced.
        if (row.problems_version !== PIPELINE_CHECKS_VERSION) repo.setProblems(row.id, json(problems), PIPELINE_CHECKS_VERSION);
        return { row, unchanged: true };
      }
      if (key.toLowerCase() !== row.key.toLowerCase()) {
        refuseReservedKey(key);
        const holder = repo.pipelineByKey(key);
        if (holder && holder.id !== row.id) fail(PIPELINE_ERRORS.keyTaken, `the key ${key} belongs to another pipeline`, { key, pipelineId: holder.id });
      }
      calls.writeCallers(found.callers);
      const rev = row.version + 1;
      repo.updatePipeline({
        id: row.id,
        key,
        title: wanted.deleted ? row.title : (typeof model.title === 'string' ? model.title : ''),
        text_md: text,
        model_json: json(model),
        problems_json: json(problems),
        problems_version: wanted.deleted ? row.problems_version : PIPELINE_CHECKS_VERSION,
        state,
        paused: wanted.deleted ? row.paused : (model.run?.paused === true ? 1 : 0),
        version: rev,
        updated_at: at,
        deleted_at: wanted.deleted ? at : null,
      });
      // A control the file no longer declares loses its value: renamed, it starts at its default.
      if (!wanted.deleted) controls.prune(row.id, model);
      repo.insertRevision({
        pipeline_id: row.id,
        rev,
        action: wanted.action,
        actor_json: json(record),
        text_md: text,
        diff_text: diff,
        note: wanted.note ?? null,
        created_at: at,
      });
      return { row: repo.pipelineById(row.id), action: wanted.action, warnings: found.warnings };
    }
  }

  // -- the operations -------------------------------------------------------

  /**
   * A new pipeline from its file (`text`), or an empty draft from `key` and
   * `title`. `state` defaults to draft.
   */
  function create(actorInput, opts = {}) {
    const record = writerOf(actorInput);
    const state = stateOf(opts.state, 'draft');
    const note = noteOf(opts.note);
    let source = opts.text;
    if (source == null) {
      const key = trimmed(opts.key).toLowerCase();
      if (!key) fail(PIPELINE_ERRORS.invalid, 'text or key is required', { field: 'text' });
      source = writePipelineText({ pipeline: key, ...(trimmed(opts.title) ? { title: trimmed(opts.title) } : {}), version: 1 });
    }
    const { text, model, problems: fileProblems } = checked(source, state);
    if (opts.text != null && opts.key != null && trimmed(opts.key).toLowerCase() !== model.pipeline) {
      fail(PIPELINE_ERRORS.invalid, `key ${trimmed(opts.key)} differs from the file's pipeline: ${model.pipeline}`, { field: 'key' });
    }
    refuseReservedKey(model.pipeline);
    const diff = unifiedLineDiff('', text, { oldLabel: '/dev/null', newLabel: `${model.pipeline} (revision 1)` });
    const at = iso();
    const { row, warnings } = db.transaction(() => {
      const holder = repo.pipelineByKey(model.pipeline);
      if (holder) fail(PIPELINE_ERRORS.keyTaken, `a pipeline with the key ${model.pipeline} exists already`, { key: model.pipeline, pipelineId: holder.id });
      const found = checkCalls({ id: null, key: model.pipeline, model, text, state, problems: fileProblems });
      let id = '';
      for (let attempt = 0; attempt < 8 && !id; attempt += 1) {
        const candidate = randomId(PIPELINE_ID_PREFIX);
        if (!repo.pipelineById(candidate)) id = candidate;
      }
      if (!id) throw new Error('could not make a free pipeline id');
      repo.insertPipeline({
        id,
        key: model.pipeline,
        title: typeof model.title === 'string' ? model.title : '',
        text_md: text,
        model_json: json(model),
        problems_json: json(found.problems),
        problems_version: PIPELINE_CHECKS_VERSION,
        state,
        paused: model.run?.paused === true ? 1 : 0,
        home_relay_id: self,
        created_by_json: json(record),
        created_at: at,
        updated_at: at,
      });
      repo.insertRevision({
        pipeline_id: id,
        rev: 1,
        action: 'create',
        actor_json: json(record),
        text_md: text,
        diff_text: diff,
        note,
        created_at: at,
      });
      calls.writeCallers(found.callers);
      return { row: repo.pipelineById(id), warnings: found.warnings };
    }).immediate();
    const mirror = mirrorOf(row, { at });
    tell({ pipelineId: row.id, key: row.key, version: 1, action: 'create' });
    return { ok: true, pipelineId: row.id, key: row.key, state: row.state, version: 1, rev: 1, mirror, ...(warnings.length ? { warnings } : {}) };
  }

  /** A pipeline whole: its text, model, errors and problems with their lines, and its mirror state. */
  function read(ref, { deleted = false } = {}) {
    return view(locate(ref, { deleted }));
  }

  /** Every pipeline not deleted (`deleted: true`: those too), without the texts. */
  function list({ deleted = false } = {}) {
    return repo.listPipelines({ deleted }).map((row) => {
      const { errors, problems } = findingsOf(row);
      const model = parseJson(row.model_json);
      // The header's use line (for agents), when it has one.
      const use = typeof model?.use === 'string' ? model.use.trim() : '';
      return { ...summary(row), problemCount: errors.length + problems.length, controls: controls.state(row.id, model), ...(use ? { use } : {}) };
    });
  }

  /**
   * Changes a pipeline: a new `text`, or a changed `model` (written over the
   * current text, so untouched lines and comments stay), and/or its `state`.
   * `version` is the version the caller read.
   */
  function update(actorInput, ref, opts = {}) {
    if (opts.text != null && opts.model != null) fail(PIPELINE_ERRORS.invalid, 'give text or model, not both', { field: 'model' });
    const note = noteOf(opts.note);
    return change(actorInput, ref, opts.version, (row) => {
      let text = opts.text ?? null;
      if (opts.model != null) {
        try {
          text = writePipelineText(opts.model, { base: row.text_md });
        } catch (error) {
          fail(PIPELINE_ERRORS.invalid, `the model cannot be written: ${error?.message || error}`, { field: 'model' });
        }
        // The file must give back the model sent: never save one that lost a part of it.
        const back = parsePipelineText(text);
        const lost = back.ok ? pipelineModelDifference(opts.model, back.model) : '';
        if (lost) fail(PIPELINE_ERRORS.invalid, `the model cannot be written as a file without a change: ${lost}`, { field: 'model' });
      }
      return { text, state: stateOf(opts.state, row.state), action: 'update', note };
    });
  }

  /** Deletes a pipeline softly: a last revision, the row kept, the key free again. */
  function remove(actorInput, ref, opts = {}) {
    const note = noteOf(opts.note);
    return change(actorInput, ref, opts.version, () => ({ deleted: true, action: 'delete', note }));
  }

  /** A new revision whose text is that of revision `rev`. */
  function revert(actorInput, ref, opts = {}) {
    const rev = Number(opts.rev);
    if (!Number.isInteger(rev) || rev < 1) fail(PIPELINE_ERRORS.invalid, 'rev must be a revision number', { field: 'rev' });
    const note = noteOf(opts.note);
    return change(actorInput, ref, opts.version, (row) => {
      const old = repo.revision(row.id, rev);
      if (!old) fail(PIPELINE_ERRORS.revisionNotFound, `the pipeline has no revision ${rev}`, { pipelineId: row.id, rev });
      return { text: old.text_md, state: stateOf(opts.state, row.state), action: 'revert', note: note || `Reverted to revision ${rev}` };
    });
  }

  /**
   * A page of the history, newest first: { revisions, flips, nextBefore };
   * `before` is a revision number. `flips` are the control sets of the
   * page's time span (from its oldest revision on; the first page up to
   * now), newest first: { key, from, to, actor, at }.
   */
  function revisions(ref, { before = null, limit = PIPELINE_LIMITS.revisionsPage, deleted = true } = {}) {
    const row = locate(ref, { deleted });
    const size = Math.min(Math.max(1, Number(limit) || PIPELINE_LIMITS.revisionsPage), PIPELINE_LIMITS.revisionsPageMax);
    const from = Number.isInteger(Number(before)) && Number(before) > 0 ? Number(before) : row.version + 1;
    const rows = repo.revisionsBefore(row.id, from, size + 1);
    const page = rows.slice(0, size);
    const nextBefore = rows.length > size ? page[page.length - 1].rev : null;
    const upper = from <= row.version ? repo.revision(row.id, from)?.created_at || null : null;
    const lower = nextBefore !== null ? page[page.length - 1].created_at : null;
    return {
      pipelineId: row.id,
      version: row.version,
      revisions: page.map((entry) => ({ ...revisionSummary(entry), changed: entry.diff_length > 0 })),
      flips: controls.flips(row.id, { after: lower, before: upper }),
      nextBefore,
    };
  }

  /** The controls a pipeline declares with their values here. */
  function controlsOf(ref) {
    const row = locate(ref);
    return controls.state(row.id, parseJson(row.model_json));
  }

  /**
   * A control's value for a run: `model` is the revision the run reads
   * (its declarations and defaults), the value the one kept here. Null
   * when that revision declares no such control.
   */
  function controlValue(pipelineId, key, model) {
    return controls.valueOf(pipelineId, model, key);
  }

  /**
   * A control as the pipeline's head declares it, with its value here
   * ({ key, type, title, default, value }), or null when the head declares no
   * such control any more (removed or renamed by a later save): nobody can
   * flip it then, as setControls takes only the head's keys.
   */
  function headControl(pipelineId, key) {
    const row = locate(pipelineId, { deleted: true });
    return controls.state(row.id, parseJson(row.model_json)).find((control) => control.key === key) || null;
  }

  /**
   * Sets controls of a pipeline (`values`: { key: on | off | true | false }),
   * all or none: a key the pipeline does not declare refuses the whole set.
   * The caller has checked the right. A set to the value a control has
   * changes nothing and logs nothing. Answers { ok, pipelineId, key,
   * changed: [{ key, title, from, to, changed }], controls }.
   */
  function setControls(actorInput, ref, values) {
    const record = writerOf(actorInput);
    const wanted = [];
    for (const [rawKey, rawValue] of Object.entries(values && typeof values === 'object' && !Array.isArray(values) ? values : {})) {
      const key = trimmed(rawKey);
      const value = switchValue(rawValue);
      if (!key) fail(PIPELINE_ERRORS.invalid, 'control is required (its key under controls:)', { field: 'control' });
      if (!value) fail(PIPELINE_ERRORS.invalid, `control ${key}: a switch is set to on or off`, { field: 'value', control: key });
      wanted.push([key, value]);
    }
    if (!wanted.length) fail(PIPELINE_ERRORS.invalid, 'no control to set', { field: 'controls' });
    const { row, done } = db.transaction(() => {
      const current = locate(ref);
      const model = parseJson(current.model_json);
      const known = new Set(controls.state(current.id, model).map((entry) => entry.key));
      const unknown = wanted.map(([key]) => key).filter((key) => !known.has(key));
      if (unknown.length) {
        fail(PIPELINE_ERRORS.controlUnknown, `the pipeline declares no control ${unknown.join(', ')}; nothing was changed`, { pipelineId: current.id, control: unknown[0], known: [...known] });
      }
      return { row: current, done: wanted.map(([key, value]) => controls.set(current.id, model, key, value, record)) };
    }).immediate();
    const state = controls.state(row.id, parseJson(row.model_json));
    const changed = done.map(({ key, title, from, to, changed: flipped }) => ({ key, title, from, to, changed: flipped }));
    const flipped = done.filter((entry) => entry.changed);
    if (flipped.length) {
      tell({
        pipelineId: row.id,
        key: row.key,
        version: row.version,
        action: 'control',
        flips: flipped.map(({ key, title, from, to, at }) => ({ key, title, from, to, at, by: record.kind })),
        controls: state,
      });
    }
    return { ok: true, pipelineId: row.id, key: row.key, changed, controls: state };
  }

  /** One control: setControls with one key; answers { ok, pipelineId, key, control, controls }. */
  function setControl(actorInput, ref, key, value) {
    const answer = setControls(actorInput, ref, { [trimmed(key)]: value });
    return { ok: true, pipelineId: answer.pipelineId, key: answer.key, control: answer.changed[0], controls: answer.controls };
  }

  /** One revision with its text and its diff from the revision before. */
  function revision(ref, rev, { deleted = true } = {}) {
    const row = locate(ref, { deleted });
    const found = repo.revision(row.id, Number(rev));
    if (!found) fail(PIPELINE_ERRORS.revisionNotFound, `the pipeline has no revision ${rev}`, { pipelineId: row.id, rev });
    return { pipelineId: row.id, ...revisionSummary(found), text: found.text_md, diff: found.diff_text };
  }

  /** Looks at the mirror file without writing it: the state, with `mirror_changed` when it was edited on disk. */
  function checkMirror(ref) {
    const row = locate(ref);
    return { pipelineId: row.id, version: row.version, mirror: mirrorOf(row, { write: false }) };
  }

  /** "Import from file": the mirror file as it is on disk becomes a new revision. */
  function importMirror(actorInput, ref, opts = {}) {
    writerOf(actorInput);
    const row = locate(ref);
    const file = readMirrorFile({ model: parseJson(row.model_json), root: mirrorRootNow(), ...(fs ? { fs } : {}) });
    if (file.warning) fail(PIPELINE_ERRORS.mirror, file.warning.message, { pipelineId: row.id, warning: file.warning });
    const note = noteOf(opts.note) || 'Imported from the mirror file';
    const answer = change(actorInput, ref, opts.version, (current) => ({ text: file.text, state: stateOf(opts.state, current.state), action: 'import', note }));
    // The file equals the text now, also when that made no revision.
    return answer.unchanged ? { ...answer, mirror: mirrorOf(locate(ref)) } : answer;
  }

  /**
   * "Overwrite file": the pipeline's text replaces whatever is at the mirror
   * path. With `version` (the one the caller read), a pipeline changed since
   * is refused with PIPELINE_CONFLICT: a stale editor never writes the file.
   */
  function overwriteMirror(actorInput, ref, opts = {}) {
    writerOf(actorInput);
    const row = locate(ref);
    checkVersion(opts.version, row);
    if (typeof parseJson(row.model_json)?.mirror !== 'string') fail(PIPELINE_ERRORS.mirror, 'the pipeline has no mirror path', { pipelineId: row.id });
    const mirror = mirrorOf(row, { force: true });
    if (mirror?.warning) fail(PIPELINE_ERRORS.mirror, mirror.warning.message, { pipelineId: row.id, warning: mirror.warning });
    return { ok: true, pipelineId: row.id, version: row.version, mirror };
  }

  /** read_pipeline's call fields of a read view (S14.10): { calls: [key], calledBy: [key] }. */
  function callsOf(view) {
    return calls.callsOf(view.key, view.model);
  }

  return {
    create,
    read,
    callsOf,
    list,
    update,
    remove,
    revert,
    revisions,
    revision,
    controlsOf,
    controlValue,
    headControl,
    setControl,
    setControls,
    checkMirror,
    importMirror,
    overwriteMirror,
  };
}

// -- controls -----------------------------------------------------------------

/**
 * The values of a pipeline's controls on this relay (migration 0072), kept by
 * the service above, which checks who may set them and tells the change.
 *
 * - A control the file declares reads its stored value, else its default.
 * - A stored value whose key the file no longer declares is never read, and
 *   `prune` removes it when the file is saved: a renamed control starts at
 *   its default.
 * - Each set that changes a value is one flip entry (who, key, from, to);
 *   a set to the value it has writes nothing.
 */
export const PIPELINE_CONTROL_LIMITS = Object.freeze({ flipsPage: 200 });

export function createPipelineControls({ db, now = () => Date.now() } = {}) {
  if (!db) throw new Error('createPipelineControls needs db');
  migratePipelineControls(db);
  const iso = () => new Date(now()).toISOString();
  const sql = {
    values: db.prepare(`SELECT key, value, updated_at, updated_by_json FROM ${PIPELINE_CONTROL_VALUES_TABLE} WHERE pipeline_id = ?`),
    value: db.prepare(`SELECT value FROM ${PIPELINE_CONTROL_VALUES_TABLE} WHERE pipeline_id = ? AND key = ?`),
    upsert: db.prepare(`INSERT INTO ${PIPELINE_CONTROL_VALUES_TABLE} (pipeline_id, key, value, updated_at, updated_by_json)
      VALUES (@pipeline_id, @key, @value, @updated_at, @updated_by_json)
      ON CONFLICT (pipeline_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by_json = excluded.updated_by_json`),
    remove: db.prepare(`DELETE FROM ${PIPELINE_CONTROL_VALUES_TABLE} WHERE pipeline_id = ? AND key = ?`),
    flip: db.prepare(`INSERT INTO ${PIPELINE_CONTROL_FLIPS_TABLE} (pipeline_id, key, from_value, to_value, actor_json, created_at)
      VALUES (@pipeline_id, @key, @from_value, @to_value, @actor_json, @created_at)`),
    flips: db.prepare(`SELECT id, key, from_value, to_value, actor_json, created_at FROM ${PIPELINE_CONTROL_FLIPS_TABLE}
      WHERE pipeline_id = @pipeline_id AND (@after IS NULL OR created_at >= @after) AND (@before IS NULL OR created_at < @before)
      ORDER BY created_at DESC, id DESC LIMIT @limit`),
  };

  /** The controls `model` declares with their values here: [{ key, type, title, default, value, updatedAt?, updatedBy? }]. */
  function state(pipelineId, model) {
    const stored = new Map(sql.values.all(pipelineId).map((row) => [row.key, row]));
    return declaredControls(model).map((control) => {
      const row = stored.get(control.key);
      const value = switchValue(row?.value) || control.default;
      return { ...control, value, ...(row ? { updatedAt: row.updated_at, updatedBy: parseJson(row.updated_by_json, null) } : {}) };
    });
  }

  /** One control's value ('on', 'off'), or null when `model` declares no such control. */
  function valueOf(pipelineId, model, key) {
    const control = declaredControls(model).find((entry) => entry.key === key);
    if (!control) return null;
    return switchValue(sql.value.get(pipelineId, key)?.value) || control.default;
  }

  /**
   * Sets a declared control (inside the caller's transaction, if any):
   * { key, title, from, to, changed }. `value` is already a switch value.
   */
  function set(pipelineId, model, key, value, actor) {
    const control = declaredControls(model).find((entry) => entry.key === key);
    if (!control) return null;
    const from = valueOf(pipelineId, model, key);
    if (from === value) return { key, title: control.title, from, to: value, changed: false };
    const at = iso();
    const actorJson = JSON.stringify(actor || {});
    sql.upsert.run({ pipeline_id: pipelineId, key, value, updated_at: at, updated_by_json: actorJson });
    sql.flip.run({ pipeline_id: pipelineId, key, from_value: from, to_value: value, actor_json: actorJson, created_at: at });
    return { key, title: control.title, from, to: value, changed: true, at };
  }

  /** Removes the stored values of keys `model` no longer declares; answers their keys. */
  function prune(pipelineId, model) {
    const keep = new Set(declaredControls(model).map((control) => control.key));
    const gone = sql.values.all(pipelineId).map((row) => row.key).filter((key) => !keep.has(key));
    for (const key of gone) sql.remove.run(pipelineId, key);
    return gone;
  }

  /** Flip entries, newest first, with `after` <= created_at < `before` (ISO times, each optional). */
  function flips(pipelineId, { after = null, before = null, limit = PIPELINE_CONTROL_LIMITS.flipsPage } = {}) {
    return sql.flips.all({ pipeline_id: pipelineId, after, before, limit: Math.max(1, Math.min(Number(limit) || 1, PIPELINE_CONTROL_LIMITS.flipsPage)) })
      .map((row) => ({ key: row.key, from: row.from_value, to: row.to_value, actor: parseJson(row.actor_json, null), at: row.created_at }));
  }

  return { state, valueOf, set, prune, flips };
}

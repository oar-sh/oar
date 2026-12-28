'use strict';

// A pipeline's own scripts on its home relay: the rules over the tables of
// migration 0076 (repositories/pipeline-script-repository.mjs). The pipeline
// service makes this service and hands it a narrow `host` of its own parts
// (pipeline-service.mjs): finding the pipeline, the writer record, the
// pipeline's problems checked again, a rename's rewrite of the pipeline text
// and the change told.
//
// - A script belongs to one pipeline. Its name follows scriptNameProblem
//   (shared/pipeline-local-segments.mjs), unique per pipeline among the
//   scripts not deleted, any case. Its code is UTF-8 text with LF line ends
//   (CR LF and CR are made LF, a byte order mark dropped, nothing else
//   changed), at most PIPELINE_SCRIPT_LIMITS.code bytes; a pipeline has at
//   most PIPELINE_SCRIPT_LIMITS.scripts scripts not deleted.
// - Every saved change is a revision (append-only): its number, the action,
//   who, the name and the whole code after it, the line diff from the one
//   before, the note. `version` is the script's newest revision. Every write
//   names the version it read; a script changed since is refused with
//   PIPELINE_CONFLICT in the pipeline's conflict shape. A write that changes
//   nothing makes no revision (`unchanged: true`).
// - The pipeline's text, version and history do not change with a script,
//   but its problems do (the steps that name a script are checked against
//   the scripts there are): every write checks the pipeline again and stores
//   its problems in the same transaction. Rename is the exception: one
//   transaction renames the script and rewrites `script: <old>` in the
//   pipeline text into one pipeline revision ("script renamed"), with both
//   versions checked.
// - Delete is soft and refused while a segment names the script
//   (script_in_use, with the segments). A deleted script is restored under
//   its name while that is free. The scripts of a deleted pipeline stay with
//   it and are read, never written.
// - An agent's write turns "Agents may run and control" off, as an agent's
//   save of the pipeline does (host.agentEdited), unless the owner lets agent
//   edits keep it and the write's `keepAccess` says the agent holds an edit
//   grant for the pipeline (pipeline-service.mjs). The answer says which
//   (host.afterAgentEdit).
//
// After a committed write `host.tell({ pipelineId, key, version, action:
// 'script', script: { id, name, action, version } })`. This service asks for
// no right: who may change a script is decided by its caller, as for the
// pipeline's text.
//
// A run's view of the scripts reads `pinned` and `revisionCode`.

import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';

import { unifiedLineDiff } from '../../shared/line-diff.mjs';
import { SCRIPT_ID_PREFIX, scriptNameProblem, scriptUses } from '../../shared/pipeline-local-segments.mjs';
import { createPipelineScriptRepository } from '../repositories/pipeline-script-repository.mjs';

export const PIPELINE_SCRIPT_ID_PREFIX = SCRIPT_ID_PREFIX;
export const PIPELINE_SCRIPT_LIMITS = Object.freeze({
  // UTF-8 bytes of a script's code.
  code: 256 * 1024,
  scripts: 50,
  revisionsPage: 20,
  revisionsPageMax: 200,
});

// The refusals of this service; a pipeline's own (not found, deleted,
// conflict, invalid, too long) keep the pipeline's codes.
export const PIPELINE_SCRIPT_ERRORS = Object.freeze({
  notFound: 'script_not_found',
  deleted: 'script_deleted',
  notDeleted: 'script_not_deleted',
  name: 'script_name',
  nameTaken: 'script_name_taken',
  code: 'script_code',
  tooLarge: 'script_too_large',
  limit: 'script_limit',
  inUse: 'script_in_use',
  revisionNotFound: 'script_revision_not_found',
});

export const PIPELINE_SCRIPT_STATUS = Object.freeze({
  script_not_found: 404,
  script_deleted: 410,
  script_not_deleted: 409,
  script_name: 400,
  script_name_taken: 409,
  script_code: 400,
  script_too_large: 400,
  script_limit: 409,
  script_in_use: 409,
  script_revision_not_found: 404,
});

export const PIPELINE_SCRIPT_RENAMED_NOTE = 'script renamed';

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

/** A script's code as it is stored: LF line ends, no byte order mark; else as typed. */
export function normalizeScriptCode(code) {
  return String(code ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

/**
 * @param {object} options
 * @param {object} options.db     better-sqlite3 database (migration 0076 applied)
 * @param {object} options.host   the pipeline service's parts: { locate, writerOf, fail, invalid, conflict,
 *                                tooLong, noteOf, modelOf, recheck, agentEdited, afterAgentEdit, renameRefs, tell }
 */
export function createPipelineScriptService({
  db,
  host,
  repository = createPipelineScriptRepository(db),
  now = () => Date.now(),
  randomId = (prefix) => `${prefix}${randomBytes(9).toString('base64url')}`,
} = {}) {
  if (!db) throw new Error('createPipelineScriptService needs db');
  if (!host) throw new Error('createPipelineScriptService needs its host');
  const repo = repository;
  const iso = () => new Date(now()).toISOString();
  const fail = (code, message, details = {}) => host.fail(code, message, details);

  // -- reading ----------------------------------------------------------------

  /**
   * A script row of the pipeline by id or name; `deleted`: a deleted one may
   * answer (by name: the one deleted last); `deletedFirst`: by name, a deleted
   * one wins over a live one (restore).
   */
  function locate(pipelineRow, ref, { deleted = false, deletedFirst = false } = {}) {
    const wanted = trimmed(ref);
    if (!wanted) fail(host.invalid, 'script is required (its name or id)', { field: 'script' });
    const byId = wanted.startsWith(PIPELINE_SCRIPT_ID_PREFIX) ? repo.scriptById(wanted) : null;
    const own = byId && byId.pipeline_id === pipelineRow.id ? byId : null;
    const first = !own && deletedFirst ? repo.deletedByName(pipelineRow.id, wanted) : null;
    if (first) return first;
    const row = own || repo.scriptByName(pipelineRow.id, wanted);
    if (row && (!row.deleted_at || deleted)) return row;
    const gone = row || repo.deletedByName(pipelineRow.id, wanted);
    if (gone) {
      if (deleted) return gone;
      fail(PIPELINE_SCRIPT_ERRORS.deleted, `the script ${gone.name} was deleted`, { pipelineId: pipelineRow.id, scriptId: gone.id, name: gone.name, deletedAt: gone.deleted_at });
    }
    return fail(PIPELINE_SCRIPT_ERRORS.notFound, `the pipeline ${pipelineRow.key} has no script ${wanted}`, { pipelineId: pipelineRow.id, script: wanted });
  }

  function summary(row, uses) {
    return {
      id: row.id,
      pipelineId: row.pipeline_id,
      name: row.name,
      version: row.version,
      size: row.size,
      lines: row.lines,
      empty: row.empty,
      // The segments that name it; none: the editor shows "not used".
      usedBy: row.deleted_at ? [] : (uses.get(row.name) || []),
      createdBy: parseJson(row.created_by_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
    };
  }

  /** The pipeline's scripts without their code, by name (`deleted`: the deleted ones too). */
  function listOf(pipelineRow, { deleted = false } = {}) {
    const uses = scriptUses(host.modelOf(pipelineRow));
    return repo.listScripts(pipelineRow.id, { deleted }).map((row) => summary(row, uses));
  }

  /** The check context of a pipeline's scripts ([{ name, empty, shebang }]); `rename` reads one name as another. */
  function contextOf(pipelineId, { rename = null } = {}) {
    return repo.listScripts(pipelineId).map((row) => ({
      name: rename && row.id === rename.id ? rename.name : row.name,
      empty: row.empty,
      shebang: row.shebang,
    }));
  }

  function list(pipelineRef, { deleted = false } = {}) {
    const pipeline = host.locate(pipelineRef, { deleted: true });
    return { pipelineId: pipeline.id, key: pipeline.key, scripts: listOf(pipeline, { deleted }) };
  }

  /** One script whole: its facts and its code (a deleted one too). */
  function read(pipelineRef, scriptRef) {
    const pipeline = host.locate(pipelineRef, { deleted: true });
    const row = locate(pipeline, scriptRef, { deleted: true });
    const facts = repo.listScripts(pipeline.id, { deleted: true }).find((entry) => entry.id === row.id);
    return { ...summary(facts, scriptUses(host.modelOf(pipeline))), code: row.code };
  }

  function revisionSummary(row) {
    return { rev: row.rev, action: row.action, name: row.name, actor: parseJson(row.actor_json), note: row.note || '', at: row.created_at };
  }

  /** A page of a script's history, newest first: { scriptId, name, version, revisions, nextBefore }. */
  function revisions(pipelineRef, scriptRef, { before = null, limit = PIPELINE_SCRIPT_LIMITS.revisionsPage } = {}) {
    const pipeline = host.locate(pipelineRef, { deleted: true });
    const row = locate(pipeline, scriptRef, { deleted: true });
    const size = Math.min(Math.max(1, Number(limit) || PIPELINE_SCRIPT_LIMITS.revisionsPage), PIPELINE_SCRIPT_LIMITS.revisionsPageMax);
    const from = Number.isInteger(Number(before)) && Number(before) > 0 ? Number(before) : row.version + 1;
    const rows = repo.revisionsBefore(row.id, from, size + 1);
    const page = rows.slice(0, size);
    return {
      pipelineId: pipeline.id,
      scriptId: row.id,
      name: row.name,
      version: row.version,
      revisions: page.map((entry) => ({ ...revisionSummary(entry), changed: entry.diff_length > 0 })),
      nextBefore: rows.length > size ? page[page.length - 1].rev : null,
    };
  }

  /** One revision with its code and its diff from the revision before. */
  function revision(pipelineRef, scriptRef, rev) {
    const pipeline = host.locate(pipelineRef, { deleted: true });
    const row = locate(pipeline, scriptRef, { deleted: true });
    const found = repo.revision(row.id, Number(rev));
    if (!found) fail(PIPELINE_SCRIPT_ERRORS.revisionNotFound, `the script ${row.name} has no revision ${rev}`, { pipelineId: pipeline.id, scriptId: row.id, rev });
    return { pipelineId: pipeline.id, scriptId: row.id, ...revisionSummary(found), code: found.code, diff: found.diff_text };
  }

  // -- the write frame --------------------------------------------------------

  function nameOf(value) {
    const name = trimmed(value);
    const problem = scriptNameProblem(name);
    if (problem) fail(PIPELINE_SCRIPT_ERRORS.name, problem, { field: 'name', name });
    return name;
  }

  function codeOf(value) {
    if (value != null && typeof value !== 'string') fail(PIPELINE_SCRIPT_ERRORS.code, 'code must be text', { field: 'code' });
    const code = normalizeScriptCode(value);
    if (code.includes('\u0000')) fail(PIPELINE_SCRIPT_ERRORS.code, 'code must be text: it holds a NUL character', { field: 'code' });
    const bytes = Buffer.byteLength(code, 'utf8');
    if (bytes > PIPELINE_SCRIPT_LIMITS.code) fail(PIPELINE_SCRIPT_ERRORS.tooLarge, `the script is larger than ${PIPELINE_SCRIPT_LIMITS.code} bytes (${bytes})`, { field: 'code', max: PIPELINE_SCRIPT_LIMITS.code, size: bytes });
    return code;
  }

  function versionOf(value, field = 'version') {
    if (value === undefined || value === null || value === '') fail(host.invalid, `${field} is the script's version as read`, { field });
    const wanted = Number(value);
    if (!Number.isInteger(wanted)) fail(host.invalid, `${field} must be an integer`, { field });
    return wanted;
  }

  /** Refused with the pipeline's conflict shape when the script is not at `wanted` any more. */
  function checkVersion(wanted, row, pipeline) {
    if (wanted === row.version) return;
    const last = repo.lastRevision(row.id);
    const by = last ? parseJson(last.actor_json) : null;
    const at = last ? last.created_at : null;
    const who = !by ? 'someone' : by.kind === 'person' ? 'the owner'
      : `session ${by.conversationId || '?'}${by.relayName ? ` on relay "${by.relayName}"` : ''}`;
    fail(host.conflict, `the script ${row.name} changed since version ${wanted} (now ${row.version}): changed by ${who}${at ? ` at ${at}` : ''}; re-read and retry if still valid`, {
      pipelineId: pipeline.id,
      scriptId: row.id,
      name: row.name,
      version: row.version,
      by,
      at,
    });
  }

  function refuseTaken(pipeline, name, own = null) {
    const holder = repo.scriptByName(pipeline.id, name);
    if (holder && holder.id !== own) {
      fail(PIPELINE_SCRIPT_ERRORS.nameTaken, `the pipeline ${pipeline.key} has a script ${holder.name} already (names differ in more than case)`, { pipelineId: pipeline.id, name, scriptId: holder.id });
    }
  }

  function refuseLimit(pipeline) {
    if (repo.countScripts(pipeline.id) >= PIPELINE_SCRIPT_LIMITS.scripts) {
      fail(PIPELINE_SCRIPT_ERRORS.limit, `a pipeline has at most ${PIPELINE_SCRIPT_LIMITS.scripts} scripts`, { pipelineId: pipeline.id, max: PIPELINE_SCRIPT_LIMITS.scripts });
    }
  }

  function diffOf(oldCode, newCode, oldLabel, newLabel) {
    return unifiedLineDiff(oldCode, newCode, { oldLabel, newLabel });
  }

  function addRevision(row, { rev, action, record, name, code, diff, note, at }) {
    repo.insertRevision({ script_id: row.id, rev, action, actor_json: json(record), name, code, diff_text: diff, note: note ?? null, created_at: at });
  }

  /** The answer of a committed write, after the change was told. */
  function answer(result) {
    const { pipeline, row, action, problems, agentEdit } = result;
    host.tell({ pipelineId: pipeline.id, key: pipeline.key, version: pipeline.version, action: 'script', script: { id: row.id, name: row.name, action, version: row.version } });
    const access = host.afterAgentEdit(agentEdit);
    return {
      ok: true,
      pipelineId: pipeline.id,
      scriptId: row.id,
      name: row.name,
      version: row.version,
      rev: row.version,
      ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
      pipeline: { version: pipeline.version, problems: problems.length, usable: problems.length === 0 },
      ...(result.pipelineRev ? { pipelineRev: result.pipelineRev } : {}),
      ...access,
    };
  }

  function unchangedAnswer(pipeline, row) {
    return { ok: true, pipelineId: pipeline.id, scriptId: row.id, name: row.name, version: row.version, unchanged: true };
  }

  /**
   * One write of an existing script, in one transaction: `next(row, pipeline)`
   * answers { name, code, action, deleted, note } or null for no change. The
   * pipeline's problems are checked again in it.
   */
  function change(actorInput, pipelineRef, scriptRef, version, next, find = {}, { keepAccess = false } = {}) {
    const record = host.writerOf(actorInput);
    const wanted = versionOf(version);
    const at = iso();
    const result = db.transaction(() => {
      const pipeline = host.locate(pipelineRef);
      const row = locate(pipeline, scriptRef, find);
      checkVersion(wanted, row, pipeline);
      const step = next(row, pipeline);
      if (!step) return { unchanged: true, pipeline, row };
      const rev = row.version + 1;
      const name = step.name ?? row.name;
      const code = step.code ?? row.code;
      const label = (r) => `${row.name} (revision ${r})`;
      repo.updateScript({ id: row.id, name, code, version: rev, updated_at: at, deleted_at: step.deleted ? at : null });
      addRevision(row, { rev, action: step.action, record, name, code, diff: diffOf(row.code, code, label(row.version), `${name} (revision ${rev})`), note: step.note, at });
      const problems = host.recheck(pipeline);
      const agentEdit = host.agentEdited(pipeline, record, at, { keepAccess, script: { id: row.id, name, version: rev } });
      return { pipeline, row: repo.scriptById(row.id), action: step.action, problems, agentEdit };
    }).immediate();
    return result.unchanged ? unchangedAnswer(result.pipeline, result.row) : answer(result);
  }

  // -- the operations ---------------------------------------------------------

  /** A write's agent-edit options: `keepAccess` (the caller checked the agent's edit grant). */
  const editOf = (opts) => ({ keepAccess: opts?.keepAccess === true });

  /** A new script `name` of the pipeline with `code` (default empty). */
  function create(actorInput, pipelineRef, opts = {}) {
    const record = host.writerOf(actorInput);
    const name = nameOf(opts.name);
    const code = codeOf(opts.code);
    const note = host.noteOf(opts.note);
    const at = iso();
    const result = db.transaction(() => {
      const pipeline = host.locate(pipelineRef);
      refuseTaken(pipeline, name);
      refuseLimit(pipeline);
      let id = '';
      for (let attempt = 0; attempt < 8 && !id; attempt += 1) {
        const candidate = randomId(PIPELINE_SCRIPT_ID_PREFIX);
        if (!repo.scriptById(candidate)) id = candidate;
      }
      if (!id) throw new Error('could not make a free script id');
      repo.insertScript({ id, pipeline_id: pipeline.id, name, code, created_by_json: json(record), created_at: at, updated_at: at });
      const row = repo.scriptById(id);
      addRevision(row, { rev: 1, action: 'create', record, name, code, diff: diffOf('', code, '/dev/null', `${name} (revision 1)`), note, at });
      const problems = host.recheck(pipeline);
      const agentEdit = host.agentEdited(pipeline, record, at, { keepAccess: opts.keepAccess === true, script: { id, name, version: 1 } });
      return { pipeline, row, action: 'create', problems, agentEdit };
    }).immediate();
    return answer(result);
  }

  /** New code for a script (`version`: the one read). */
  function update(actorInput, pipelineRef, scriptRef, opts = {}) {
    const code = codeOf(opts.code);
    const note = host.noteOf(opts.note);
    return change(actorInput, pipelineRef, scriptRef, opts.version, (row) => (code === row.code ? null : { code, action: 'update', note }), {}, editOf(opts));
  }

  /** A new revision whose code is that of revision `rev` (the name stays). */
  function revert(actorInput, pipelineRef, scriptRef, opts = {}) {
    const rev = Number(opts.rev);
    if (!Number.isInteger(rev) || rev < 1) fail(host.invalid, 'rev must be a revision number', { field: 'rev' });
    const note = host.noteOf(opts.note);
    return change(actorInput, pipelineRef, scriptRef, opts.version, (row, pipeline) => {
      const old = repo.revision(row.id, rev);
      if (!old) fail(PIPELINE_SCRIPT_ERRORS.revisionNotFound, `the script ${row.name} has no revision ${rev}`, { pipelineId: pipeline.id, scriptId: row.id, rev });
      return old.code === row.code ? null : { code: old.code, action: 'revert', note: note || `Reverted to revision ${rev}` };
    }, {}, editOf(opts));
  }

  /** Deletes a script softly; refused while a segment of the pipeline names it. */
  function remove(actorInput, pipelineRef, scriptRef, opts = {}) {
    const note = host.noteOf(opts.note);
    return change(actorInput, pipelineRef, scriptRef, opts.version, (row, pipeline) => {
      const segments = scriptUses(host.modelOf(pipeline)).get(row.name) || [];
      if (segments.length) {
        fail(PIPELINE_SCRIPT_ERRORS.inUse, `the script ${row.name} is in use: segment${segments.length > 1 ? 's' : ''} ${segments.join(', ')} of ${pipeline.key} run${segments.length > 1 ? '' : 's'} it; change them first`, {
          pipelineId: pipeline.id, scriptId: row.id, name: row.name, segments,
        });
      }
      return { action: 'delete', deleted: true, note };
    }, {}, editOf(opts));
  }

  /** A deleted script back under its name, while that name is free and the pipeline has room. */
  function restore(actorInput, pipelineRef, scriptRef, opts = {}) {
    const note = host.noteOf(opts.note);
    return change(actorInput, pipelineRef, scriptRef, opts.version, (row, pipeline) => {
      if (!row.deleted_at) fail(PIPELINE_SCRIPT_ERRORS.notDeleted, `the script ${row.name} is not deleted`, { pipelineId: pipeline.id, scriptId: row.id, name: row.name });
      refuseTaken(pipeline, row.name, row.id);
      refuseLimit(pipeline);
      return { action: 'restore', note };
    }, { deleted: true, deletedFirst: true }, editOf(opts));
  }

  /**
   * Renames a script and, in the same transaction, rewrites `script: <old>`
   * in the pipeline's text (one pipeline revision, "script renamed", when a
   * segment names it). `version` is the script's, `pipelineVersion` the
   * pipeline's, both as read.
   */
  function rename(actorInput, pipelineRef, scriptRef, opts = {}) {
    host.writerOf(actorInput);
    const name = nameOf(opts.name);
    const wanted = versionOf(opts.version);
    const pipelineVersion = versionOf(opts.pipelineVersion, 'pipelineVersion');
    const note = host.noteOf(opts.note);
    const pipeline = host.locate(pipelineRef);
    const seen = locate(pipeline, scriptRef);
    checkVersion(wanted, seen, pipeline);
    if (seen.name === name) return unchangedAnswer(pipeline, seen);
    const at = iso();
    let done = null;
    const pipelineAnswer = host.renameRefs(actorInput, pipeline.id, pipelineVersion, { from: seen.name, to: name, id: seen.id }, (current, record) => {
      // Inside the pipeline's write transaction, before its text is written.
      const row = locate(current, seen.id);
      checkVersion(wanted, row, current);
      refuseTaken(current, name, row.id);
      const rev = row.version + 1;
      repo.updateScript({ id: row.id, name, code: row.code, version: rev, updated_at: at, deleted_at: null });
      addRevision(row, { rev, action: 'rename', record, name, code: row.code, diff: '', note: note || `Renamed from ${row.name}`, at });
      done = { row: repo.scriptById(row.id), agentEdit: host.agentEdited(current, record, at, { keepAccess: opts.keepAccess === true, script: { id: row.id, name, version: rev } }) };
    }, editOf(opts));
    const now = host.locate(pipeline.id);
    return answer({
      pipeline: now,
      row: done.row,
      action: 'rename',
      problems: pipelineAnswer.problems,
      agentEdit: done.agentEdit,
      pipelineRev: pipelineAnswer.unchanged ? null : pipelineAnswer.version,
    });
  }

  // -- runs -------------------------------------------------------------------

  /** What a run starting now uses of `names` (scripts not deleted): { <name>: { id, rev } }. */
  function pinned(pipelineId, names) {
    const out = {};
    for (const name of new Set(names || [])) {
      const row = repo.scriptByName(pipelineId, name);
      if (row && row.name === name) out[name] = { id: row.id, rev: row.version };
    }
    return out;
  }

  /** The code of a script's revision (a pinned one), or null. */
  function revisionCode(scriptId, rev) {
    const found = repo.revision(trimmed(scriptId), Number(rev));
    return found ? { name: found.name, code: found.code } : null;
  }

  return {
    list,
    listOf,
    contextOf,
    read,
    revisions,
    revision,
    create,
    update,
    revert,
    remove,
    restore,
    rename,
    pinned,
    revisionCode,
  };
}

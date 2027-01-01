'use strict';

// The project slice a session works on (conversations.project_ref_json,
// migration 0045): { homeRelayId, projectId, sliceId, setAt, unverified? }.
// A session that leads a milestone (an orchestrator) names the milestone
// in place of a slice: milestoneId, only without a sliceId.
// An unverified ref may carry `inherited: true`: the link a new session took
// from its creator, which its home has not answered for yet
// (project-link-gate.mjs). Only that gate takes the mark off.
// homeRelayId is the instance id of the relay the project lives on, never a
// pairing entry's id. relay_tool create_session and update_session name a
// project (and a slice) of the target relay; the target checks it with its
// own project service and stores it here. `project: null` clears it, and a
// compaction carries it to the successor in its transaction.
//
// Also the creator's lineage a new session's origin carries: the calling
// session's line as the project verifier reads it on this relay
// (project-verifier.mjs), so a session created on another relay keeps the
// line its verifier needs.

import { PROJECT_ERRORS, ProjectError, createProjectService } from './project-service.mjs';
import { createProjectVerifier } from './project-verifier.mjs';
import { PROJECT_REF_COLUMN } from '../migrations/0045-session-project-ref.mjs';
import { hasProjectFilings } from '../migrations/0047-project-filings.mjs';
import { PROJECT_USAGE_TURNS_TABLE, hasProjectUsage } from '../migrations/0050-project-usage.mjs';
import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_LOCAL_ALIAS } from '../../shared/remote-relay-contract.mjs';
import { DispatchFailure, failure } from './remote-relay-replies.mjs';
import { isPendingLink } from './pending-link.mjs';

export { isPendingLink, pendingLinkSql } from './pending-link.mjs';

export const PROJECT_REF_UNAVAILABLE = 'PROJECT_REF_UNAVAILABLE';
const ID_MAX = 200;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function idText(value) {
  const out = text(value);
  return out && out.length <= ID_MAX ? out : '';
}

/**
 * A stored ref (its JSON or the object), or null when it is not one. Only the
 * known fields; `unverified` only when true, `inherited` only with it.
 */
export function readProjectRef(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    if (!raw) return null;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const homeRelayId = idText(value.homeRelayId);
  const projectId = idText(value.projectId);
  if (!homeRelayId || !projectId) return null;
  const sliceId = idText(value.sliceId) || null;
  const milestoneId = sliceId ? '' : idText(value.milestoneId);
  return {
    homeRelayId,
    projectId,
    sliceId,
    ...(milestoneId ? { milestoneId } : {}),
    setAt: text(value.setAt) || null,
    ...(value.unverified === true ? { unverified: true, ...(value.inherited === true ? { inherited: true } : {}) } : {}),
  };
}

/**
 * The ref of an import session (one that carries `importer: true`, written
 * only by the person's import start), or null. readProjectRef drops the
 * marker, so a ref written any other way never has it.
 */
export function importerRef(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && value.importer === true ? readProjectRef(value) : null;
}

/** What a route answers for a session's ref (`projectRef`): null for none. */
export function projectRefAnswer(raw) {
  const ref = readProjectRef(raw);
  if (!ref) return null;
  const { setAt: _setAt, ...shown } = ref;
  return shown;
}

/**
 * The `project` field list_sessions and read_session show for a target's
 * session: { relay, projectId, sliceId, milestoneId?, unverified? }, the relay by name
 * (the target's own, else a paired relay's, else its instance id). Nothing
 * for a session without one, or when the target predates refs.
 */
export function projectRefField(row, { relay = null, relays = [] } = {}) {
  const ref = row && typeof row === 'object' ? readProjectRef(row.projectRef) : null;
  if (!ref) return {};
  let name = '';
  if (relay && text(relay.relayId) === ref.homeRelayId) name = text(relay.name);
  if (!name) {
    const listed = (Array.isArray(relays) ? relays : []).find((entry) => text(entry?.relayId) === ref.homeRelayId);
    name = text(listed?.name);
  }
  return {
    project: {
      relay: name || ref.homeRelayId,
      projectId: ref.projectId,
      sliceId: ref.sliceId,
      ...(ref.milestoneId ? { milestoneId: ref.milestoneId } : {}),
      ...(ref.unverified ? { unverified: true } : {}),
    },
  };
}

/**
 * update_session's `settings.project` as the agent reads it (the shape of
 * projectRefField, null for none); nothing when the target has no such setting.
 */
export function projectSettingField(settings, relay = null) {
  if (!settings || typeof settings !== 'object' || !Object.prototype.hasOwnProperty.call(settings, 'project')) return {};
  return { project: projectRefField({ projectRef: settings.project }, { relay }).project || null };
}

/**
 * The creator's lineage a new session's origin carries ({ lineage }), or
 * nothing when the calling session's line is not known here.
 */
export function creatorLineageField(refs, conversationId) {
  const lineage = refs?.creatorLineage?.(conversationId) || null;
  return lineage ? { lineage } : {};
}

/**
 * The bootstrap body's project fields for a create_session call; with a ref
 * the caller settled on a paired relay (`settled`), that ref as well (its
 * `paused` too, for the pause hold), and with the owner's Allow for a paused
 * project (`pausedAllowed`), the flag that says so (project-pause-hold.mjs).
 * A milestone goes along only when the call names it: the calling session's
 * own milestone is not passed on to the sessions it creates.
 */
export function projectBootstrapFields(args, settled = null, pausedAllowed = false) {
  if (settled?.milestoneId && !args?.milestone) {
    const { milestoneId: _milestoneId, ...rest } = settled;
    settled = rest;
  }
  return {
    ...(args?.project ? { project: args.project } : {}),
    ...(args?.slice ? { slice: args.slice } : {}),
    ...(args?.milestone ? { milestone: args.milestone } : {}),
    ...(settled ? { [SETTLED_PROJECT_REF_FIELD]: settled } : {}),
    ...(pausedAllowed === true ? { [PAUSED_PROJECT_ALLOWED_FIELD]: true } : {}),
  };
}

/**
 * The body field with a ref this relay's own relay_tool settled with a
 * paired relay's tracker (its project and slice checked there, or stored
 * unverified while that relay was offline), or one a paired relay sends for
 * a project it keeps itself (a session here linked from that side). Read
 * from this relay's own relay_tool, and from a paired relay only when the
 * ref names that relay as its home; from anyone else it is ignored.
 */
export const SETTLED_PROJECT_REF_FIELD = 'settledProjectRef';

/**
 * The body field with the owner's Allow for a new session on a paused
 * project; project-pause-hold.mjs says whom it counts from. Never stored.
 */
export const PAUSED_PROJECT_ALLOWED_FIELD = 'pausedProjectAllowed';

const PROJECT_CODES = new Set(Object.values(PROJECT_ERRORS));

/** A refusal code of a tracker (PROJECT_...). */
export function isProjectErrorCode(code) {
  return PROJECT_CODES.has(code);
}

/**
 * The project and slice a paired target (`relay`) is sent with a ref this
 * relay settled for a project it keeps: their ids, so a target that does
 * not take the ref finds no project of its own under the key, rather than
 * another one. Otherwise nothing: they go as the agent named them.
 */
export function sentProjectArgs(ref, relay, args) {
  if (!ref || relay?.local || !args?.project) return {};
  return {
    project: ref.projectId,
    ...(args.slice !== undefined ? { slice: ref.sliceId } : {}),
    ...(args.milestone !== undefined && ref.milestoneId ? { milestone: ref.milestoneId } : {}),
  };
}

/**
 * A paired target's "no such project" for an update_session that names no
 * project_relay, while this relay keeps a project under that key or id: the
 * refusal (a DispatchFailure) says to pass project_relay. Null otherwise.
 */
export function projectHereFailure(refs, relay, args, error) {
  if (relay?.local || args?.project_relay || !args?.project || !(error instanceof DispatchFailure)) return null;
  if (error.extra?.remoteCode !== PROJECT_ERRORS.notFound) return null;
  if (requestedProjectRef(refs, { project: args.project }, '').refusal) return null;
  return new DispatchFailure(error.status, error.code, `${error.message} A project "${args.project}" is kept on this relay: pass project_relay "${REMOTE_RELAY_LOCAL_ALIAS}" to link the session on relay "${relay?.name}" to it.`, error.extra);
}

/**
 * The settled ref of a request body, or null (none, not trusted, not a ref).
 * `trusted`: true for this relay's own relay_tool, or the calling paired
 * relay's id (settledRefTrust): its own projects' refs only, checked there.
 */
export function settledProjectRef(body, trusted) {
  if (!trusted || !body || typeof body !== 'object') return null;
  const ref = readProjectRef(body[SETTLED_PROJECT_REF_FIELD]);
  if (!ref || trusted === true) return ref;
  return typeof trusted === 'string' && ref.homeRelayId === trusted && !ref.unverified ? ref : null;
}

/**
 * The project fields of create_session's result: `project` as the target
 * answered it, or, from a target that predates refs, `projectWarning`
 * naming what was dropped. `missing` is the summary's words for that.
 */
export function projectCreateOutcome(args, bootstrap, { relay = null, relays = [], where = 'the target relay' } = {}) {
  if (!args?.project) return { fields: {}, warning: null, missing: '' };
  const reported = bootstrap && typeof bootstrap === 'object' && Object.prototype.hasOwnProperty.call(bootstrap, 'projectRef');
  if (reported) {
    const fields = projectRefField(bootstrap, { relay, relays });
    // A target that takes a project but predates milestones links the session to the project alone.
    if (args.milestone && fields.project && !fields.project.milestoneId) {
      const warning = `The session was linked to project "${args.project}" WITHOUT its milestone "${args.milestone}": ${where} ignored it (its OAR is older and does not take a milestone). Tell the user.`;
      return { fields: { ...fields, projectWarning: warning }, warning, missing: 'no milestone: target too old' };
    }
    // An inherited link is unverified until its home answered (project-link-gate.mjs): no warning.
    if (!fields.project?.unverified || readProjectRef(bootstrap.projectRef)?.inherited) return { fields, warning: null, missing: '' };
    const warning = `The project's relay could not be reached: project "${args.project}" was stored unchecked, pause state unknown. The next project call to that relay checks it.`;
    return { fields: { ...fields, projectWarning: warning }, warning, missing: '' };
  }
  const dropped = args.slice ? `project "${args.project}" and slice "${args.slice}"` : `project "${args.project}"`;
  const warning = `The session was created WITHOUT its ${dropped}: ${where} ignored them (its OAR is older and does not take a project). Tell the user.`;
  return { fields: { project: null, projectWarning: warning }, warning, missing: 'no project: target too old' };
}

/**
 * What update_session's `project`, `slice` and `milestone` (checked by the
 * contract) change on a session whose stored ref is `currentRaw`: {} for
 * nothing, { refusal } (projectRefRefusal), or { ref, changed } where ref
 * null clears it. A slice or a milestone alone works on the session's own
 * project; a project named again without either keeps what it has. A slice
 * takes the place of a milestone and a milestone that of a slice.
 */
export function planProjectRefUpdate(refs, wanted, currentRaw, settled = null) {
  const tail = 'Nothing was changed.';
  const named = Object.prototype.hasOwnProperty.call(wanted || {}, 'project');
  const part = wanted?.slice !== undefined || wanted?.milestone !== undefined;
  if (!named && !part) return {};
  if (!refs?.available?.()) return { refusal: projectRefRefusal(new Error('no project storage'), tail) };
  if (importerRef(currentRaw)) {
    return { refusal: projectRefRefusal(new ProjectError(PROJECT_ERRORS.importOnly, 'this session imports a draft project: its project stays that draft until the owner confirms or discards it', { field: 'project' }), tail) };
  }
  const current = readProjectRef(currentRaw);
  if (named && wanted.project === null) {
    if (!current) return {};
    return { ref: null, changed: ['project', ...(current.sliceId ? ['slice'] : []), ...(current.milestoneId ? ['milestone'] : [])] };
  }
  const project = named ? wanted.project : current?.projectId;
  if (!project) {
    return { refusal: projectRefRefusal(new ProjectError(PROJECT_ERRORS.invalid, `this session has no project: name project with the ${wanted?.milestone !== undefined ? 'milestone' : 'slice'}`, { field: 'project' }), tail) };
  }
  // A slice alone on a session whose project lives on a paired relay: that
  // relay checks the slice, so the call names the project and its relay.
  if (!named && !settled && current && current.homeRelayId !== refs.selfRelayId?.()) {
    return { refusal: projectRefRefusal(new ProjectError(PROJECT_ERRORS.invalid, `this session's project lives on another relay: name project and project_relay with the ${wanted?.milestone !== undefined ? 'milestone' : 'slice'}`, { field: 'project' }), tail) };
  }
  const asked = settled && named ? { ref: settled } : requestedProjectRef(refs, { project, slice: wanted.slice ?? null, milestone: wanted.milestone ?? null }, tail);
  if (asked.refusal) return asked;
  const ref = { ...asked.ref };
  const sameProject = !!current && current.homeRelayId === ref.homeRelayId && current.projectId === ref.projectId;
  if (!part && sameProject) {
    ref.sliceId = current.sliceId;
    if (current.milestoneId) ref.milestoneId = current.milestoneId;
  }
  const changed = [];
  if (!sameProject) changed.push('project');
  if ((current?.sliceId || null) !== (ref.sliceId || null)) changed.push('slice');
  if ((current?.milestoneId || null) !== (ref.milestoneId || null)) changed.push('milestone');
  return changed.length ? { ref, changed } : {};
}

/**
 * A ProjectError (or anything thrown by a check) as a route's refusal body:
 * { status, body }.
 */
export function projectRefRefusal(error, tail = 'No conversation was created.') {
  if (error instanceof ProjectError) {
    return {
      status: error.status,
      body: { ok: false, code: error.code, error: `${error.message}.${tail ? ` ${tail}` : ''}`, ...(error.details ? { details: error.details } : {}) },
    };
  }
  return {
    status: 503,
    body: { ok: false, code: PROJECT_REF_UNAVAILABLE, error: `A session's project is unavailable on this relay until it restarts (its storage is missing).${tail ? ` ${tail}` : ''}` },
  };
}

/**
 * The ref a bootstrap or settings request asks for (`project`, and `slice`
 * or `milestone`), as
 * { ref } (null when it names none) or { refusal } (projectRefRefusal) when
 * the project cannot take the session here. Checked before anything changes.
 */
export function requestedProjectRef(refs, body, tail) {
  const { project = null, slice = null, milestone = null } = body && typeof body === 'object' ? body : {};
  const none = (value) => value == null || value === '';
  if (none(project) && none(slice) && none(milestone)) return { ref: null };
  try {
    if (typeof project !== 'string' || !project.trim()) {
      throw new ProjectError(PROJECT_ERRORS.invalid, `a ${none(slice) ? 'milestone' : 'slice'} needs its project`, { field: 'project' });
    }
    if (slice != null && typeof slice !== 'string') throw new ProjectError(PROJECT_ERRORS.invalid, 'slice must be text', { field: 'slice' });
    if (milestone != null && typeof milestone !== 'string') throw new ProjectError(PROJECT_ERRORS.invalid, 'milestone must be text', { field: 'milestone' });
    if (!none(slice) && !none(milestone)) throw new ProjectError(PROJECT_ERRORS.invalid, 'a session is linked to a slice or to a milestone, not both', { field: 'milestone' });
    if (!refs) throw new Error('no project storage');
    return { ref: refs.resolve(project, slice || null, milestone || null) };
  } catch (error) {
    return { refusal: projectRefRefusal(error, tail) };
  }
}

/**
 * The id of the milestone `ref` names (its key or id) in a project as
 * read_project shows it (`view`): a ProjectError when it has none such.
 */
export function milestoneIn(view, ref) {
  const wanted = text(ref);
  const byId = wanted.toLowerCase().startsWith('mst_');
  const found = (Array.isArray(view?.milestones) ? view.milestones : [])
    .find((item) => (byId ? text(item?.id).toLowerCase() === wanted.toLowerCase() : item?.key === wanted));
  if (!found || !idText(found.id)) throw new ProjectError(PROJECT_ERRORS.milestoneNotFound, 'no such milestone in this project', { milestone: wanted });
  return found.id;
}

/**
 * settleSessionRef's outcome for a call that names a milestone: a ref
 * settled without one (its home was not reached, so nothing checked it) is
 * a failure, never a session linked to less than was asked.
 */
export function milestoneSettled(args, settled) {
  if (!text(args?.milestone) || !settled?.ref || settled.ref.milestoneId) return settled;
  return { failure: failure(502, REMOTE_RELAY_ERROR_CODES.offline, 'The relay that keeps the project could not be reached, and a milestone is checked there. Nothing was created or changed: try again when it answers, or link the session without milestone.') };
}

/** The `milestoneId` part of a ref for the milestone a call names in `view` ({} for none). */
export function milestonePart(view, ref) {
  return text(ref) ? { milestoneId: milestoneIn(view, ref) } : {};
}

export function createSessionProjectRefs({ db, selfRelayId, now = () => Date.now() } = {}) {
  if (!db) throw new Error('createSessionProjectRefs needs db');
  const selfId = () => text(typeof selfRelayId === 'function' ? selfRelayId() : selfRelayId);
  let hasColumn = false;
  let statements = null;
  let service = null;
  let verifier = null;

  function available() {
    if (hasColumn) return true;
    try {
      hasColumn = db.prepare('PRAGMA table_info(conversations)').all().some((column) => column.name === PROJECT_REF_COLUMN);
    } catch {
      hasColumn = false;
    }
    return hasColumn;
  }

  function stmts() {
    if (!available()) throw Object.assign(new Error('project_ref_json is missing'), { code: PROJECT_REF_UNAVAILABLE });
    statements ??= {
      get: db.prepare(`SELECT ${PROJECT_REF_COLUMN} AS ref FROM conversations WHERE id = ?`),
      set: db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`),
      // Without the standing rules' delivery record: the successor gets them once.
      carry: db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = (SELECT CASE WHEN json_valid(${PROJECT_REF_COLUMN})
        THEN json_remove(${PROJECT_REF_COLUMN}, '$.rules') ELSE ${PROJECT_REF_COLUMN} END FROM conversations WHERE id = ?) WHERE id = ?`),
    };
    return statements;
  }

  function projects() {
    const self = selfId();
    if (!self) throw new Error('this relay has no instance id yet');
    if (!service || service.selfRelayId !== self) service = createProjectService({ db, selfRelayId: self, now });
    return service;
  }

  /**
   * The ref a session would store for `project` (and `slice`, or
   * `milestone`) of this relay: { homeRelayId, projectId, sliceId,
   * milestoneId? }, and `paused` ({ key, pausedUntil })
   * on a paused project: data for the pause hold, never stored. Throws a
   * ProjectError when the project cannot take sessions (projectRefRefusal
   * words it), or anything else when projects are unavailable here.
   */
  function resolve(project, slice = null, milestone = null) {
    stmts();
    const found = projects().resolveSessionRef(project, slice);
    const milestoneId = milestone ? milestoneIn(projects().readProject(found.projectId), milestone) : '';
    return {
      homeRelayId: selfId(),
      projectId: found.projectId,
      sliceId: found.sliceId,
      ...(milestoneId ? { milestoneId } : {}),
      ...(found.paused ? { paused: found.paused } : {}),
    };
  }

  // The standing rules' delivery record a write keeps (project-rules.mjs).
  function keptRules(conversationId) {
    try {
      const value = JSON.parse(stmts().get.get(String(conversationId || ''))?.ref || 'null');
      const rules = value && typeof value === 'object' ? value.rules : null;
      return rules && typeof rules === 'object' && !Array.isArray(rules) ? rules : null;
    } catch {
      return null;
    }
  }

  /**
   * Stores `ref` (from resolve) on the conversation, or clears it (null).
   * The standing rules' delivery record stays, also on a cleared ref: set to
   * the same project again, the session does not get them twice.
   */
  function write(conversationId, ref) {
    const rules = keptRules(conversationId);
    const kept = rules ? { rules } : {};
    const value = ref ? JSON.stringify({
      homeRelayId: ref.homeRelayId,
      projectId: ref.projectId,
      sliceId: ref.sliceId || null,
      ...(!ref.sliceId && idText(ref.milestoneId) ? { milestoneId: idText(ref.milestoneId) } : {}),
      setAt: new Date(now()).toISOString(),
      ...(ref.unverified === true ? { unverified: true, ...(ref.inherited === true ? { inherited: true } : {}) } : {}),
      ...kept,
    }) : (rules ? JSON.stringify(kept) : null);
    return stmts().set.run(value, String(conversationId || '')).changes > 0;
  }

  /**
   * write(), with a ref of this relay checked again in the same transaction:
   * a project archived or moved since the check (or a slice or milestone gone) throws its
   * ProjectError and nothing is stored. A paired relay's ref is stored as it
   * was settled there.
   */
  function writeChecked(conversationId, ref) {
    return db.transaction(() => {
      if (ref && ref.homeRelayId === selfId()) {
        const found = projects().resolveSessionRef(ref.projectId, ref.sliceId || null);
        if (found.projectId !== ref.projectId) throw new ProjectError(PROJECT_ERRORS.notFound, 'the project changed while the session was set', { field: 'project' });
        if (ref.milestoneId && !ref.sliceId) milestoneIn(projects().readProject(ref.projectId), ref.milestoneId);
      }
      return write(conversationId, ref);
    })();
  }

  /** The import start's ref: the draft `projectId` of this relay, with the marker. */
  function writeImport(conversationId, projectId) {
    const value = JSON.stringify({ homeRelayId: selfId(), projectId: idText(projectId), sliceId: null, setAt: new Date(now()).toISOString(), importer: true });
    return stmts().set.run(value, String(conversationId || '')).changes > 0;
  }

  /** The draft of this relay a session imports, or '' (none, or not an import). */
  function importerOf(conversationId) {
    if (!available()) return '';
    const ref = importerRef(stmts().get.get(String(conversationId || ''))?.ref);
    return ref && ref.homeRelayId === selfId() ? ref.projectId : '';
  }

  /**
   * The owner decided on the draft: its import sessions keep the ref without
   * the marker. Returns their ids.
   */
  function clearImporter(projectId) {
    if (!available()) return [];
    const ids = [];
    for (const row of refsOf(selfId(), projectId)) {
      if (!importerOf(row.id)) continue;
      const { setAt: _setAt, ...ref } = row.ref;
      if (write(row.id, ref)) ids.push(row.id);
    }
    return ids;
  }

  function refsOf(homeRelayId, projectId) {
    if (!available()) return [];
    return db.prepare(`SELECT id, ${PROJECT_REF_COLUMN} AS ref FROM conversations
      WHERE json_extract(${PROJECT_REF_COLUMN}, '$.homeRelayId') = ? AND json_extract(${PROJECT_REF_COLUMN}, '$.projectId') = ?`)
      .all(String(homeRelayId || ''), String(projectId || ''))
      .map((row) => ({ id: row.id, ref: readProjectRef(row.ref) }))
      .filter((row) => row.ref);
  }

  /** How many sessions here name that project on that relay. */
  function count({ homeRelayId, projectId } = {}) {
    return refsOf(idText(homeRelayId), idText(projectId)).length;
  }

  /**
   * A project that moved: the sessions here whose ref names exactly that
   * project on its old relay now name its new one (slice kept). A ref stored
   * unchecked stays so unless the new relay answered (`answered`) and showed
   * its slice (`sliceIds`; a ref without a slice needs none); an inherited
   * one stays so whatever was answered. Returns how many were changed.
   */
  function repoint({ oldHome, projectId, newHome, answered = false, sliceIds = null } = {}) {
    const from = idText(oldHome);
    const to = idText(newHome);
    const id = idText(projectId);
    if (!from || !to || !id || from === to) return 0;
    return db.transaction(() => {
      let changed = 0;
      for (const row of refsOf(from, id)) {
        const { setAt: _setAt, unverified, inherited, ...ref } = row.ref;
        const checked = !inherited && answered && (!ref.sliceId || (Array.isArray(sliceIds) && sliceIds.includes(ref.sliceId)));
        if (write(row.id, { ...ref, homeRelayId: to, ...(unverified && !checked ? { unverified: true, inherited } : {}) })) changed += 1;
      }
      return changed;
    })();
  }

  /**
   * A session's ref stored unchecked while its relay was offline, once that
   * relay answered for the project and the slice: no longer unverified. A
   * ref with a slice needs that slice among `sliceIds` (the slices the
   * answer showed; none when null), as in repoint. Never an inherited one:
   * settleInherited alone checks it.
   */
  function markVerified(conversationId, { homeRelayId, projectId, sliceIds = null } = {}) {
    const ref = read(conversationId);
    if (!ref?.unverified || ref.inherited || ref.homeRelayId !== homeRelayId || ref.projectId !== projectId) return false;
    if (ref.sliceId && !(Array.isArray(sliceIds) && sliceIds.includes(ref.sliceId))) return false;
    const { setAt: _setAt, unverified: _unverified, ...kept } = ref;
    return write(conversationId, kept);
  }

  function read(conversationId) {
    if (!available()) return null;
    return readProjectRef(stmts().get.get(String(conversationId || ''))?.ref);
  }

  /**
   * What the home's answer does to the link a new session inherited
   * (session-project-inherit.mjs), only while the session still carries
   * exactly `ref` (home, project and slice): 'checked' takes the marks
   * off, also on an archived or deleted session (its held usage rows are
   * released so; nothing else of it changes); 'unchecked' writes nothing
   * (the link is stored unchecked from the start, and one that was checked
   * meanwhile stays checked); 'drop' takes the link away, only while it is
   * still pending in this same transaction (one checked or set again
   * meanwhile is live: it stays, with every filing), with the filings
   * of the session's turns under that project (project_usage_turns; a
   * filed row would go on taking its turn's later reports) and of its cards
   * (project_filings: they were held back with the link). The turns' own
   * usage rows (turn_token_usage) stay as they are. Never sets a link on a
   * session that has none. True when something was written.
   */
  function settleInherited(conversationId, ref, verdict) {
    if (!available() || !ref) return false;
    const id = String(conversationId || '');
    return db.transaction(() => {
      const row = db.prepare('SELECT archived, status FROM conversations WHERE id = ?').get(id);
      const now = read(id);
      if (!row || !now || now.homeRelayId !== ref.homeRelayId || now.projectId !== ref.projectId || (now.sliceId || null) !== (ref.sliceId || null)) return false;
      if (verdict === 'drop') {
        // Checked or set again while the home was asked: that link is live, and its filings are its own.
        if (!isPendingLink(now)) return false;
        write(id, null);
        if (hasProjectUsage(db)) {
          db.prepare(`DELETE FROM ${PROJECT_USAGE_TURNS_TABLE} WHERE home_relay_id = ? AND project_id = ? AND EXISTS (
            SELECT 1 FROM turn_token_usage t WHERE t.conversation_id = ? AND t.turn_id = ${PROJECT_USAGE_TURNS_TABLE}.turn_id
              AND t.run_id = ${PROJECT_USAGE_TURNS_TABLE}.run_id AND t.model = ${PROJECT_USAGE_TURNS_TABLE}.model)`).run(ref.homeRelayId, ref.projectId, id);
        }
        if (hasProjectFilings(db)) {
          db.prepare('DELETE FROM project_filings WHERE conversation_id = ? AND home_relay_id = ? AND project_id = ?').run(id, ref.homeRelayId, ref.projectId);
        }
        return true;
      }
      const { setAt: _setAt, unverified, inherited, ...kept } = now;
      return verdict === 'checked' && unverified && inherited ? write(id, kept) : false;
    })();
  }

  /** The sessions here, archived ones too, whose inherited link to that project its relay has not answered for. */
  function pendingInherited({ homeRelayId, projectId } = {}) {
    return refsOf(idText(homeRelayId), idText(projectId)).filter((row) => isPendingLink(row.ref)).map((row) => row.id);
  }

  /**
   * A compaction's successor works on the same project slice. Inside the
   * compaction's transaction; nothing to carry without the column.
   */
  function carryToCompacted(fromId, toId) {
    if (!available()) return false;
    return stmts().carry.run(String(fromId || ''), String(toId || '')).changes > 0;
  }

  /**
   * The calling session's lineage as this relay's verifier reads it, own
   * entry first, at most LINEAGE_MAX entries; null when it is not known.
   */
  function creatorLineage(conversationId) {
    const self = selfId();
    if (!self || !text(conversationId)) return null;
    try {
      verifier ??= createProjectVerifier({ db, selfRelayId: self });
      const context = verifier.verifierContext(conversationId);
      if (context.lineageUnknown || !context.lineage.length) return null;
      return context.lineage.map((entry) => ({ relayId: entry.relayId, conversationId: entry.conversationId }));
    } catch {
      return null;
    }
  }

  // The keys of a project of this relay (and its slice) by their ids, or null: a person reads keys, never ids.
  function keysOf(projectId, sliceId = null) {
    try {
      stmts();
      return projects().sessionRefKeys(projectId, sliceId);
    } catch {
      return null;
    }
  }

  return {
    available, selfRelayId: selfId, resolve, keysOf, milestonePart, write, writeChecked, count, repoint, markVerified, read, settleInherited, pendingInherited, carryToCompacted, creatorLineage,
    writeImport, importerOf, clearImporter,
  };
}

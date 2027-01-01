'use strict';

// The import of an existing project: a draft only the person makes, and one
// session (the importer, its ref marked by the start) that reads the
// project's files and history and writes the draft through relay_tool.
//
// The importer writes to its own draft only, without rights cards; a write
// anywhere else, or a new project, is PROJECT_IMPORT_ONLY. Its calls on the
// draft count at the read rate, and an import holds at most
// IMPORT_WRITE_CAP tracker changes (PROJECT_IMPORT_FULL after that; the
// draft stays, and propose still goes through). Once the owner confirms or
// discards the draft the marker is gone, and its calls are a plain agent's.
//
// The state rule (importedSliceState): planned, ready, in_progress and
// implemented are taken as claimed, without a claimer or an implementer;
// implemented names its source in a note, and on a project with a repo a
// commit or branch. verified is kept only with a commit, a check note and a
// commit check that answers ok in the importer's checkout; any other answer
// stores the slice as implemented, "claimed verified; not confirmed".

import { randomUUID as nodeRandomUUID } from 'node:crypto';
import { PROJECT_ERRORS, ProjectError } from './project-service.mjs';
import { REMOTE_RELAY_LOCAL_ALIAS, REMOTE_RELAY_LOCAL_ID, REMOTE_RELAY_PROJECT_ALL } from '../../shared/remote-relay-contract.mjs';
import { IMPORT_RELAY_ACTIONS } from '../../shared/import-session-guard.mjs';
import { toText } from './remote-relay-info.mjs';
import { failure, shortId } from './remote-relay-replies.mjs';
import { executeSteps, findSliceIn, planProjectWrite, projectRefusal, readAction, writeAnswer } from './project-peer.mjs';
import { createSessionProjectRefs } from './session-project-ref.mjs';
import { sliceTargetBranch } from './project-slice-target.mjs';

/** The providers an import session may run on: those whose read-only hold OAR enforces. */
export const IMPORT_PROVIDERS = Object.freeze(['github', 'openai', 'claude']);
/** Tracker changes one import may make (history rows of its writes). */
export const IMPORT_WRITE_CAP = 3000;
export const IMPORT_UNCONFIRMED_NOTE = 'claimed verified; not confirmed';
export const IMPORT_DECISIONS = Object.freeze(['confirm', 'discard']);

export function importTitle(key) {
  return `Project import: ${key}`;
}

export function decidedImportTitle(key, decision) {
  return `${importTitle(key)} · ${decision === 'confirm' ? 'confirmed' : 'discarded'}`;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function fail(code, message, details) {
  throw new ProjectError(code, message, details);
}

/**
 * The row an importer's claimed state becomes ({ next, extra }), or null
 * when nothing changes. `claim` is { state, note, checkNote, commit, branch }
 * as the service normalized it; `check` the commit check of claim.commit
 * (null when none ran); `repoValue` the project's repo (null for none).
 */
export function importedSliceState({ slice, claim, check, repoValue, record, at }) {
  const { state, note, checkNote, commit, branch } = claim;
  const stays = ['planned', 'ready', 'in_progress', 'dropped'];
  if (state === slice.state && stays.includes(state)) return null;
  const cleared = {
    claimed_json: null,
    implemented_json: null,
    implementers_json: '[]',
    verified_json: null,
    commit_check: 'none',
    commit_checked_at: null,
  };
  const imported = (fields) => JSON.stringify({ relayId: record.relayId, conversationId: null, importedBy: record, ...fields, at });
  if (state === 'dropped' && !note) fail(PROJECT_ERRORS.noteRequired, 'a dropped slice needs a note', { field: 'note' });
  if (stays.includes(state)) return { next: { ...cleared, state }, extra: note ? { note } : {} };
  if (state === 'implemented') {
    if (!note) fail(PROJECT_ERRORS.noteRequired, 'an imported implemented slice needs a note naming where the claim comes from', { field: 'note' });
    if (repoValue && !commit && !branch) fail(PROJECT_ERRORS.evidenceRequired, 'the project has a repo: pass the commit or the branch', { fields: ['commit', 'branch'] });
    return {
      next: { ...cleared, state, implemented_json: imported({ commit: commit || null, branch: branch || null, note }) },
      extra: { note },
    };
  }
  // verified
  if (!commit) fail(PROJECT_ERRORS.evidenceRequired, 'an imported verified slice needs the commit', { fields: ['commit'] });
  if (!checkNote) fail(PROJECT_ERRORS.noteRequired, 'an imported verified slice needs a check note', { field: 'checkNote' });
  if (repoValue && check?.result === 'ok') {
    return {
      next: {
        ...cleared,
        state,
        implemented_json: imported({ commit, branch: branch || null, note: note || checkNote }),
        verified_json: JSON.stringify({ by: record, commit, note: checkNote, check, at }),
        commit_check: 'ok',
        commit_checked_at: check.checkedAt,
      },
      extra: { checkNote, check: check.result },
    };
  }
  const result = repoValue ? (check?.result || 'none') : 'no_repo';
  return {
    next: {
      ...cleared,
      state: 'implemented',
      implemented_json: imported({ commit, branch: branch || null, note: IMPORT_UNCONFIRMED_NOTE, checkNote, ...(check ? { check } : {}) }),
    },
    extra: { claimed: 'verified', check: result, note: IMPORT_UNCONFIRMED_NOTE },
  };
}

/**
 * The tool side for import sessions. `importerOf(conversationId)` answers
 * the draft a session imports ('' for none); `consumeRateLimit`,
 * `auditWrite` and `answerError` are the project tool's.
 */
export function createProjectImportTool({
  parts,
  importerOf = () => '',
  consumeRateLimit = () => null,
  auditWrite = () => {},
  answerError,
  rateLimited,
  randomUUID = nodeRandomUUID,
} = {}) {
  let countStmt = null;
  function changesOf(projectId) {
    countStmt ??= parts.database().prepare('SELECT COUNT(*) AS n FROM project_history WHERE project_id = ? AND write_id IS NOT NULL');
    return Number(countStmt.get(projectId)?.n || 0);
  }

  function draftOf(conversationId) {
    try {
      return text(importerOf(conversationId));
    } catch {
      return '';
    }
  }

  // The project a call names here, or null (none, or not on this relay).
  function namedHere(args) {
    if (!text(args.project)) return null;
    try {
      return parts.service().readProject(args.project, { historyLimit: 0 });
    } catch (error) {
      if (error instanceof ProjectError) return null;
      throw error;
    }
  }

  function actorFor(call, projectId) {
    const context = parts.verifier().verifierContext(call.conversationId);
    return {
      kind: 'agent',
      relayId: parts.selfRelayId(),
      conversationId: context.conversationId || call.conversationId,
      calledAs: call.conversationId,
      relayName: call.relayName,
      rights: [],
      lineage: context.lineage,
      lineageUnknown: context.lineageUnknown,
      importer: true,
      importProjectId: projectId,
    };
  }

  async function writeDraft(call, action, args, view) {
    const projectId = view.project.id;
    const proposes = action === 'update_project' && args.propose === true;
    const { state: claimed, propose: _propose, ...rest } = args;
    const plan = planProjectWrite(action, action === 'update_slice' ? rest : { ...rest, create: false }, view, { importing: true });
    if (plan.steps.length + (claimed ? 1 : 0) > 0 && changesOf(projectId) >= IMPORT_WRITE_CAP) {
      fail(PROJECT_ERRORS.importFull, `this import made its ${IMPORT_WRITE_CAP} tracker changes; the draft stays as it is: finish with update_project propose`, { projectId, cap: IMPORT_WRITE_CAP });
    }
    if (action === 'update_slice' && text(args.repo)) fail(PROJECT_ERRORS.invalid, 'an import books no external evidence (repo); leave it out', { field: 'repo' });
    let commitCheck = null;
    if (action === 'update_slice' && claimed) {
      const slice = findSliceIn(view, args.slice);
      if (claimed === 'verified' && view.project.repo && text(args.commit)) {
        // On the slice's own target branch when it names one (a target_branch of the same call first).
        const targetBranch = args.target_branch !== undefined ? text(args.target_branch) || null : sliceTargetBranch(slice) || null;
        commitCheck = await parts.verifier().checkForVerify({ conversationId: call.conversationId, repo: view.project.repo, targetBranch, commit: args.commit, signal: call.signal });
      }
      // After a target_branch step of the same call, else first.
      plan.steps.splice(plan.steps.findIndex((step) => step.step === 'target_branch') + 1, 0, {
        step: 'state',
        apply: (service, actor, opts, extra) => {
          const answer = service.imports.sliceState(actor, projectId, slice.id, {
            state: claimed, note: args.note, commit: args.commit, branch: args.branch, checkNote: args.check_note,
          }, { ...opts, ...(extra?.commitCheck ? { commitCheck: extra.commitCheck } : {}) }, importedSliceState);
          return claimed === 'verified' && answer.state !== 'verified' && !answer.unchanged
            ? { ...answer, claimed, note: IMPORT_UNCONFIRMED_NOTE }
            : answer;
        },
      });
    }
    if (proposes) plan.steps.push({ step: 'propose', apply: (service, actor, opts) => service.imports.propose(actor, projectId, opts) });
    const service = parts.service();
    executeSteps(service, plan, actorFor(call, projectId), { writeId: text(randomUUID()), commitCheck }, call.done);
    return writeAnswer(call.relayName, action, plan, call.done);
  }

  /**
   * An import session's call, or null when it is not one (no marker) or the
   * call is a read of anything but its draft: the tool's own path runs then.
   * `here` is false when the call names another relay. Resolves to
   * { status, body }; never throws.
   */
  async function run(call, action, args, { write, here }) {
    const draft = draftOf(call.conversationId);
    if (!draft) return null;
    let reply = null;
    try {
      const view = here ? namedHere(args) : null;
      const own = !!view && view.project.id === draft && view.project.state === 'draft' && !args.create;
      if (!write) {
        if (!own || action !== 'read_project') return null;
      } else if (!own) {
        // Decided meanwhile (the marker goes in the same transaction), or a
        // project this relay does not have (deleted, say): the tool's own
        // path answers, as to any agent.
        if (!args.create && (view?.project.id === draft || (here && !view))) return null;
        fail(PROJECT_ERRORS.importOnly, 'this session imports one draft project and writes to it only: no other project, and no new one', { projectId: draft });
      }
      const retryAfterSeconds = consumeRateLimit(call.conversationId, false);
      if (retryAfterSeconds !== null && retryAfterSeconds !== undefined) {
        reply = rateLimited(call, retryAfterSeconds);
      } else if (write) {
        reply = { status: 200, body: await writeDraft(call, action, args, view) };
      } else {
        reply = { status: 200, body: { ok: true, relay: call.relayName, ...readAction(parts.service(), action, args, { importing: draft }) } };
      }
    } catch (error) {
      reply = error instanceof ProjectError ? projectRefusal(call.relayName, error, write, call.done) : answerError(call, action, error, write);
    }
    if (write) {
      const ok = reply.status === 200;
      try {
        auditWrite({ conversationId: call.conversationId, action, relay: { name: call.relayName, id: REMOTE_RELAY_LOCAL_ID }, session: null, outcome: ok ? 'ok' : text(reply.body?.code) || String(reply.status), ok });
      } catch {}
    }
    return reply;
  }

  return { run, draftOf, changesOf };
}

// ─── The owner's card ────────────────────────────────────────────────────────
// One Inbox item per draft that has an import session (or that its importer
// proposed), on the relay that holds it, never shown to a paired relay.
// Confirm (once the importer proposed) makes the draft active; Discard
// deletes it (its tombstone stays).
// Either way, in the same transaction, the import sessions lose their marker
// and their title says the outcome; they are left idle, for the person to
// archive.

export const PROJECT_IMPORT_KIND = 'project_import';
/** An answer to an import that is decided already (or gone): nothing changed. */
export const PROJECT_IMPORT_DECIDED = 'PROJECT_IMPORT_DECIDED';
/** Confirm on a draft its import session has not proposed yet: nothing changed. */
export const PROJECT_IMPORT_NOT_PROPOSED = 'PROJECT_IMPORT_NOT_PROPOSED';
/**
 * Where an import stands: proposed (waits on Confirm or Discard), asking
 * (its session waits on the owner's answer), working (its session has a turn
 * queued or running), stopped (its session ended a turn without proposing:
 * it waits on the owner to tell it to go on).
 */
export const IMPORT_STATES = Object.freeze(['proposed', 'asking', 'working', 'stopped']);
export const PROJECT_IMPORT_ITEMS_MAX = 50;

const SLICE_STATES = Object.freeze(['verified', 'implemented', 'in_progress', 'ready', 'planned', 'dropped']);

/** `parts` from createProjectParts. */
export function createProjectImportCard({ parts, logger = console } = {}) {
  const db = parts.database();
  let statements = null;
  // A draft with its import session and whether that proposed it: a propose
  // that no later write of the importer's took back (told to go on, it works
  // again; a chat or the owner's own edits leave the proposal standing).
  const DRAFT = `SELECT p.id, p.key, p.name, p.created_at,
      (SELECT c.id FROM conversations c
        WHERE json_extract(c.project_ref_json, '$.projectId') = p.id
          AND json_extract(c.project_ref_json, '$.importer') = 1
        ORDER BY c.created_at LIMIT 1) AS conversation_id,
      EXISTS (SELECT 1 FROM project_history h WHERE h.project_id = p.id AND h.action = 'project.propose'
        AND NOT EXISTS (SELECT 1 FROM project_history w WHERE w.project_id = p.id AND w.seq > h.seq
          AND w.action <> 'project.propose' AND json_extract(w.actor_json, '$.importer') = 1)) AS proposed
    FROM projects p WHERE p.state = 'draft'`;
  function stmts() {
    statements ??= {
      drafts: db.prepare(`${DRAFT} ORDER BY p.created_at DESC LIMIT ?`),
      draft: db.prepare(`${DRAFT} AND p.id = ?`),
      milestones: db.prepare('SELECT COUNT(*) AS n FROM project_milestones WHERE project_id = ?'),
      slices: db.prepare('SELECT state, COUNT(*) AS n FROM project_slices WHERE project_id = ? GROUP BY state'),
      title: db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?'),
      asking: db.prepare(`SELECT 1 AS found FROM relay_questions WHERE conversation_id = ? AND status = 'pending' LIMIT 1`),
      working: db.prepare(`SELECT 1 AS found FROM queue WHERE conversation_id = ? AND status IN ('pending', 'processing', 'parked') LIMIT 1`),
    };
    return statements;
  }
  const refs = () => createSessionProjectRefs({ db, selfRelayId: () => parts.selfRelayId() });

  function countsOf(projectId) {
    const counts = { milestones: Number(stmts().milestones.get(projectId)?.n || 0), slices: 0 };
    for (const state of SLICE_STATES) counts[state] = 0;
    for (const row of stmts().slices.all(projectId)) {
      counts.slices += Number(row.n || 0);
      if (SLICE_STATES.includes(row.state)) counts[row.state] = Number(row.n || 0);
    }
    return counts;
  }

  function stateOf(row) {
    if (row.proposed === 1) return 'proposed';
    if (!row.conversation_id) return 'stopped';
    try {
      if (stmts().asking.get(row.conversation_id)) return 'asking';
      if (stmts().working.get(row.conversation_id)) return 'working';
    } catch (error) {
      logger?.warn?.(`[projects] import state unavailable: ${error?.code || error?.name || 'error'}`);
      return 'working';
    }
    return 'stopped';
  }

  /** The Inbox items: this relay's own Inbox only. */
  function items({ forRemote = false } = {}) {
    if (forRemote) return [];
    let rows = [];
    try {
      rows = stmts().drafts.all(PROJECT_IMPORT_ITEMS_MAX).filter((row) => row.conversation_id || row.proposed);
    } catch (error) {
      logger?.warn?.(`[projects] import cards unavailable: ${error?.code || error?.name || 'error'}`);
      return [];
    }
    return rows.map((row) => ({
      id: `project-import:${row.id}`,
      kind: PROJECT_IMPORT_KIND,
      status: 'pending',
      projectId: row.id,
      key: row.key,
      name: row.name,
      conversationId: row.conversation_id || null,
      counts: countsOf(row.id),
      proposed: row.proposed === 1,
      state: stateOf(row),
      createdAt: row.created_at,
    }));
  }

  /**
   * The person's Confirm or Discard: { status, body }. The rename and the
   * marker go in the decision's transaction; `renamed(ids, title)` runs after
   * the commit.
   */
  function answer({ projectId, decision }, { renamed = () => {} } = {}) {
    const id = String(projectId ?? '').trim();
    if (!IMPORT_DECISIONS.includes(decision)) {
      return { status: 400, body: { ok: false, code: 'PROJECT_INVALID', error: 'decision is confirm or discard' } };
    }
    const service = parts.service();
    const decided = () => ({ status: 409, body: { ok: false, code: PROJECT_IMPORT_DECIDED, error: 'This import was decided already.' } });
    let out;
    try {
      out = service.transact(() => {
        const draft = stmts().draft.get(id);
        if (!draft || !(draft.conversation_id || draft.proposed)) return null;
        if (decision === 'confirm' && draft.proposed !== 1) return { notProposed: true };
        if (decision === 'confirm') service.updateProject({ kind: 'person' }, id, { state: 'active' });
        else service.deleteProject({ kind: 'person' }, id, { confirm: true });
        const title = decidedImportTitle(draft.key, decision);
        const ids = refs().clearImporter(id);
        const at = new Date(parts.now()).toISOString();
        for (const conversationId of ids) stmts().title.run(title, at, conversationId);
        service.imports.inboxChanged();
        return { ids, title, at, conversationId: draft.conversation_id || ids[0] || null };
      }, { immediate: true });
    } catch (error) {
      if (error instanceof ProjectError) {
        return { status: error.status, body: { ok: false, code: error.code, error: `${error.message}.`, ...(error.details ? { details: error.details } : {}) } };
      }
      throw error;
    }
    if (!out) return decided();
    if (out.notProposed) {
      return { status: 409, body: { ok: false, code: PROJECT_IMPORT_NOT_PROPOSED, error: 'The import session has not proposed this draft yet: tell it to go on, or discard the draft.' } };
    }
    try { renamed(out.ids, out.title, out.at); } catch {}
    return { status: 200, body: { ok: true, decision, conversationId: out.conversationId, title: out.title } };
  }

  /**
   * A draft's import as its page shows it: null when it has none, else
   * { state, conversationId } (Confirm once proposed, Discard throughout).
   */
  function status(projectId) {
    try {
      const draft = stmts().draft.get(String(projectId ?? '').trim());
      if (!draft || !(draft.conversation_id || draft.proposed)) return null;
      return { state: stateOf(draft), conversationId: draft.conversation_id || null };
    } catch {
      return null;
    }
  }

  /** Whether a draft waits on its import (its page shows Discard, and Confirm once proposed). */
  function pending(projectId) {
    return status(projectId) !== null;
  }

  return { items, answer, pending, status };
}

// What relay_tool does for an import session while its marker is set:
// list_relays, the read-only project actions and the draft writes (kept to
// its own draft above), all on this relay. Every other call is refused before
// any card, unlock or hop, and nothing is done. The workers hold the same
// action list (shared/import-session-guard.mjs); this is the relay's own hold.

/**
 * Whether `relay` names this relay: unset (a project action then goes to the
 * session's own project, which for an importer is here), "this", or this
 * relay's own name when no paired relay answers to it (the dispatcher's
 * resolveTarget rule). "all" reaches paired relays: not this one.
 */
async function namesThisRelay(registry, relay) {
  const query = toText(relay).replace(/^@/, '').toLowerCase();
  if (!query || query === REMOTE_RELAY_LOCAL_ALIAS) return true;
  if (query === REMOTE_RELAY_PROJECT_ALL) return false;
  try {
    const resolved = await registry?.resolve?.(relay);
    if (resolved?.relay || resolved?.error === 'ambiguous') return false;
    const selfName = toText(await registry?.selfName?.()).toLowerCase();
    return !!selfName && selfName === query;
  } catch {
    return false;
  }
}

/**
 * The refusal for an import session's call, or null (not an importer, or a
 * call it may make). A failed marker lookup counts as no importer: the
 * lookup is one primary-key read of the conversations table, so when it
 * throws the relay's storage is broken and the ordinary path fails or asks
 * its usual cards; refusing would lock every session out instead.
 */
export async function importRelayRefusal({ projectRefs, registry, logger }, conversationId, action, args) {
  let draft = '';
  try {
    draft = toText(projectRefs?.importerOf?.(conversationId));
  } catch (error) {
    try {
      logger?.warn?.(`[remote-relays] import marker unreadable conv=${shortId(conversationId)}: ${toText(error?.message || error).slice(0, 200)}`);
    } catch {}
  }
  if (!draft) return null;
  if (!IMPORT_RELAY_ACTIONS.includes(action)) {
    return failure(403, PROJECT_ERRORS.importOnly, `an import session uses relay_tool for its draft project only: ${action} is refused. Nothing was done.`);
  }
  if (await namesThisRelay(registry, args?.relay)) return null;
  return failure(403, PROJECT_ERRORS.importOnly, `an import session uses relay_tool on this relay only: ${action} on relay "${toText(args?.relay)}" is refused. Nothing was done.`);
}

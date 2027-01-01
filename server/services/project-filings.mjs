'use strict';

/**
 * The cards and sessions of a project slice, as this relay holds them: the
 * read the project's overview builds on.
 *
 * - sessions: this relay's sessions whose project ref (migration 0045) names
 *   the project now (and the slice, when one is asked for).
 * - cards: the asks, pending questions and plan cards this relay's sessions
 *   made while they worked on it (project_filings, migration 0047), filed
 *   under the slice of that moment; each with its card's state now.
 *   `unverified` marks a card whose session's ref was set while the
 *   project's relay did not answer.
 *   With `withActivity`, each session also says whether it is `working` (a
 *   queued or running turn, or a running background task: the sidebar's
 *   rule) and its `lastActivityAt`; one that only waits on a background
 *   task names it in `waitingOn` (the task's description, clipped). A
 *   description that is the task's command line, or a cut copy of it (a
 *   Grok terminal, a Copilot shell without a description), is never named:
 *   the kind is (`shell task`), so no command reaches this page or a paired
 *   relay's. Work a worker has not reported since a relay restart is
 *   `background work`.
 * - claimActivity(ids): whether given sessions of this relay work now, by
 *   the same rule, whatever their link (a slice's claimer need not be
 *   linked to it).
 * - verifications: the owner's Verify / Reject cards of the project, for a
 *   project whose home is this relay.
 *
 * With `groupIds` (the groups of this relay attached to the project), the
 * sessions of those groups come after the ref'd ones, marked
 * `via: 'group'` with their `groupId`: not archived, not deleted, not a
 * compacted predecessor (its successor shows), and not ref'd to another
 * project. A session that is both ref'd and in a group shows once, as the
 * ref'd one (a row without `via` is a ref'd one). `groupNames` then names
 * the groups this relay has. Group sessions belong to no slice: a read of
 * one slice has none.
 *
 * A session whose link is inherited and not yet answered for by the
 * project's relay (pending-link.mjs, pendingLinkSql) is in none of
 * the lists, and neither are its cards: not as a ref'd session, not as a
 * group's, and a group it started is not named by its title. Every caller
 * gets the lists so; the read for a paired relay
 * (project-activity.mjs) is one of them.
 *
 * A paired relay's session files its cards on that relay: they are read
 * there. Never throws on a database without the tables: the lists are empty.
 * A project that moves to another relay takes this relay's filings along:
 * `repoint` names the new home in them, so the read by the project's home and
 * id finds them on both relays.
 */

import { hasProjectFilings } from '../migrations/0047-project-filings.mjs';
import { hasProjectRefColumn } from '../migrations/0045-session-project-ref.mjs';
import { PROJECT_USAGE_TURNS_TABLE } from '../migrations/0050-project-usage.mjs';
import { UNREPORTED_BACKGROUND_TASK_ID } from './session-activity-tracker.mjs';
import { pendingLinkSql } from './pending-link.mjs';

export const PROJECT_FILINGS_LIST_MAX = 500;
// Attached groups read at most per call.
export const PROJECT_FILINGS_GROUPS_MAX = 200;
const TITLE_MAX = 200;
// Compactions followed back from a session at most.
const ROOT_CHAIN_MAX = 64;

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const clipTitle = (value) => {
  const out = text(value).replace(/\s+/g, ' ');
  return out.length > TITLE_MAX ? `${out.slice(0, TITLE_MAX - 1)}…` : out;
};

// How a description and a command are compared: spaces folded, a cut's
// ellipsis dropped.
const commandForm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().replace(/\s*(?:…|\.\.\.)$/, '');
// A shared start this long counts as the same line: the two are scrubbed
// apart (the description cut first, the command later), so a secret the cut
// went through can read differently in each.
const COMMAND_SHARED_START = 16;

/**
 * Whether a task's description is its command line: the same, either one
 * the start of the other (the description is cut shorter, and clipped
 * again for a page), or the same for their first characters.
 */
export function describesCommand(description, command) {
  const said = commandForm(description);
  const ran = commandForm(command);
  if (!said || !ran) return false;
  if (said.startsWith(ran) || ran.startsWith(said)) return true;
  let shared = 0;
  while (shared < said.length && shared < ran.length && said[shared] === ran[shared]) shared += 1;
  return shared >= COMMAND_SHARED_START;
}

// What a running background task's wait is called.
function waitName(task) {
  if (task.placeholder || task.id === UNREPORTED_BACKGROUND_TASK_ID) return 'background work';
  if (task.command && describesCommand(task.description, task.command)) return task.kind === 'shell' ? 'shell task' : 'background task';
  return clipTitle(task.description) || 'background task';
}

const refField = (field) => `CASE WHEN json_valid(project_ref_json) THEN json_extract(project_ref_json, '$.${field}') END`;

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

function hasColumn(db, table, column) {
  return tableExists(db, table) && db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
}

function groupList(groupIds) {
  const out = [];
  for (const value of Array.isArray(groupIds) ? groupIds : []) {
    const id = text(value);
    if (id && !out.includes(id)) out.push(id);
    if (out.length >= PROJECT_FILINGS_GROUPS_MAX) break;
  }
  return out;
}

/** `selfRelayId()` is this relay's instance id now. */
export function createProjectFilings({ db, selfRelayId = () => '', tracker = () => null } = {}) {
  let sql = null;
  // The description of the conversation's first running background task
  // (session-activity-tracker.mjs, the tasks read_session shows), or ''.
  // A sub-agent of the running turn is the turn's: it names no wait.
  function waitingOn(conversationId) {
    try {
      const tasks = tracker?.()?.describe?.(conversationId, { commands: true })?.tasks;
      const task = (Array.isArray(tasks) ? tasks : []).find((row) => row?.status === 'running' && row?.inTurn !== true);
      return task ? waitName(task) : '';
    } catch {
      return '';
    }
  }
  // The root of a session's compaction chain (itself when it was never compacted).
  let parentSql;
  function rootOf(id) {
    try {
      if (parentSql === undefined) parentSql = hasColumn(db, 'conversations', 'compacted_from') ? db.prepare('SELECT compacted_from FROM conversations WHERE id = ?') : null;
      if (!parentSql) return id;
      const seen = new Set([id]);
      let at = id;
      while (seen.size < ROOT_CHAIN_MAX) {
        const before = text(parentSql.get(at)?.compacted_from);
        if (!before || seen.has(before)) break;
        seen.add(before);
        at = before;
      }
      return at;
    } catch {
      return id;
    }
  }

  function prepare() {
    if (sql) return sql;
    const refs = hasProjectRefColumn(db);
    const filings = hasProjectFilings(db);
    const grouped = hasColumn(db, 'conversations', 'group_id');
    const compacted = hasColumn(db, 'conversations', 'compacted_into');
    sql = {
      refs,
      groupSessions: grouped ? db.prepare(`
        SELECT id, title, status, group_id FROM conversations
        WHERE group_id IN (SELECT value FROM json_each(?)) AND status <> 'deleted' AND archived = 0
          ${compacted ? `AND (compacted_into IS NULL OR compacted_into = '')` : ''}
          ${refs ? `AND (${refField('projectId')} IS NULL OR (${refField('homeRelayId')} = ? AND ${refField('projectId')} = ?)) AND NOT ${pendingLinkSql('project_ref_json')}` : ''}
        ORDER BY updated_at DESC, id LIMIT ${PROJECT_FILINGS_LIST_MAX}`) : null,
      groupNames: tableExists(db, 'conversation_groups') ? db.prepare(`
        SELECT g.id, COALESCE(NULLIF(TRIM(g.name), ''), (SELECT c.title FROM conversations c WHERE c.id = g.parent_conversation_id${refs ? ` AND NOT ${pendingLinkSql('c.project_ref_json')}` : ''})) AS name
        FROM conversation_groups g WHERE g.id IN (SELECT value FROM json_each(?))`) : null,
      sessions: refs ? db.prepare(`
        SELECT id, title, status, archived, ${refField('sliceId')} AS slice_id, ${refField('unverified')} AS unverified
        FROM conversations
        WHERE ${refField('homeRelayId')} = ? AND ${refField('projectId')} = ? AND status <> 'deleted'
          AND NOT ${pendingLinkSql('project_ref_json')}
          AND (? IS NULL OR ${refField('sliceId')} = ?)
        ORDER BY updated_at DESC LIMIT ${PROJECT_FILINGS_LIST_MAX}`) : null,
      cards: filings ? db.prepare(`
        SELECT f.card_kind, f.card_id, f.conversation_id, f.slice_id, f.unverified, f.filed_at,
          COALESCE(a.status, q.status, b.status) AS status,
          COALESCE(a.question, q.prompt, b.title) AS title
        FROM project_filings f
          LEFT JOIN relay_asks a ON f.card_kind = 'ask' AND a.id = f.card_id
          LEFT JOIN relay_questions q ON f.card_kind = 'question' AND q.id = f.card_id
          LEFT JOIN relay_boards b ON f.card_kind = 'board' AND b.id = f.card_id
        WHERE f.home_relay_id = ? AND f.project_id = ? AND (? IS NULL OR f.slice_id = ?)${refs ? `
          AND NOT EXISTS (SELECT 1 FROM conversations held WHERE held.id = f.conversation_id AND ${pendingLinkSql('held.project_ref_json')})` : ''}
        ORDER BY f.filed_at DESC, f.card_id LIMIT ${PROJECT_FILINGS_LIST_MAX}`) : null,
      verifications: tableExists(db, 'project_verifications') ? db.prepare(`
        SELECT id, slice_id, state, created_at, decided_at FROM project_verifications
        WHERE project_id = ? AND (? IS NULL OR slice_id = ?)
        ORDER BY created_at DESC LIMIT ${PROJECT_FILINGS_LIST_MAX}`) : null,
      activity: tableExists(db, 'queue') ? db.prepare(`
        SELECT status, updated_at, EXISTS (SELECT 1 FROM queue WHERE conversation_id = conversations.id
          AND status IN ('pending', 'processing', 'parked')) AS working
        FROM conversations WHERE id = ?`) : null,
    };
    return sql;
  }

  // A queued or running turn, else a running background task (named).
  function workingOf(id, row) {
    const waiting = Number(row?.working) === 1 ? '' : waitingOn(id);
    return { working: Number(row?.working) === 1 || !!waiting, ...(waiting ? { waitingOn: waiting } : {}) };
  }

  // A session and its later compactions, oldest first (a claim is kept
  // under the chain's root; its turns and tasks run under the latest).
  let nextSql;
  function chainOf(id) {
    const out = [id];
    try {
      if (nextSql === undefined) nextSql = hasColumn(db, 'conversations', 'compacted_into') ? db.prepare('SELECT compacted_into FROM conversations WHERE id = ?') : null;
      for (let at = id; nextSql && out.length < ROOT_CHAIN_MAX;) {
        const after = text(nextSql.get(at)?.compacted_into);
        if (!after || out.includes(after)) break;
        out.push(after);
        at = after;
      }
    } catch {}
    return out;
  }

  /**
   * Whether the sessions `ids` of this relay work now, by the rule of
   * `withActivity`, whatever project or slice they are linked to (the
   * claimers of in-progress slices), a compacted one by any link of its
   * chain: `[{ id, working, waitingOn?, chain? }]`, one row per id that is a
   * session here and not deleted; `chain` (the id and its later
   * compactions, oldest first) only for a compacted one.
   */
  function claimActivity(ids) {
    const out = [];
    if (!db) return out;
    const q = prepare();
    const seen = new Set();
    for (const value of Array.isArray(ids) ? ids : []) {
      const id = text(value);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (seen.size > PROJECT_FILINGS_LIST_MAX) break;
      const row = q.activity?.get(id);
      if (!row || text(row.status) === 'deleted') continue;
      const chain = chainOf(id);
      let turn = false;
      let waiting = '';
      for (const link of chain) {
        const linkRow = link === id ? row : q.activity?.get(link);
        if (!linkRow || text(linkRow.status) === 'deleted') continue;
        if (Number(linkRow.working) === 1) turn = true;
        else if (!waiting) waiting = waitingOn(link);
      }
      out.push({
        id,
        working: turn || !!waiting,
        ...(!turn && waiting ? { waitingOn: waiting } : {}),
        ...(chain.length > 1 ? { chain } : {}),
      });
    }
    return out;
  }

  /**
   * `{ sessions, cards, verifications }` of a project (`homeRelayId` and
   * `projectId`, ids), or of one of its slices (`sliceId`); with
   * `groupIds`, the attached groups' sessions too, and `groupNames`.
   */
  function ofProject({ homeRelayId, projectId, sliceId = null, withActivity = false, groupIds = [] } = {}) {
    const home = text(homeRelayId);
    const project = text(projectId);
    const slice = text(sliceId) || null;
    const groups = groupList(groupIds);
    const empty = { sessions: [], cards: [], verifications: [] };
    if (!db || !home || !project) return empty;
    const q = prepare();
    const sessions = q.sessions ? q.sessions.all(home, project, slice, slice).map((row) => ({
      id: row.id,
      title: clipTitle(row.title) || null,
      status: text(row.status) || null,
      archived: Number(row.archived) === 1,
      sliceId: typeof row.slice_id === 'string' && row.slice_id ? row.slice_id : null,
      unverified: row.unverified === 1,
    })) : [];
    let groupNames = null;
    if (groups.length) {
      const list = JSON.stringify(groups);
      if (!slice && q.groupSessions) {
        const seen = new Set(sessions.map((row) => row.id));
        const rows = q.refs ? q.groupSessions.all(list, home, project) : q.groupSessions.all(list);
        for (const row of rows) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          sessions.push({
            id: row.id,
            title: clipTitle(row.title) || null,
            status: text(row.status) || null,
            archived: false,
            sliceId: null,
            unverified: false,
            via: 'group',
            groupId: row.group_id,
          });
        }
      }
      groupNames = {};
      for (const row of q.groupNames ? q.groupNames.all(list) : []) groupNames[row.id] = clipTitle(row.name) || null;
    }
    if (withActivity) {
      for (const session of sessions) {
        const row = q.activity?.get(session.id);
        Object.assign(session, workingOf(session.id, row));
        session.lastActivityAt = text(row?.updated_at) || null;
        // The root of its compaction chain, where it is not the session itself.
        const rootId = rootOf(session.id);
        if (rootId && rootId !== session.id) session.rootId = rootId;
      }
    }
    const cards = q.cards ? q.cards.all(home, project, slice, slice).map((row) => ({
      kind: row.card_kind,
      id: row.card_id,
      conversationId: row.conversation_id,
      sliceId: row.slice_id || null,
      unverified: row.unverified === 1,
      filedAt: row.filed_at,
      status: text(row.status) || null,
      title: clipTitle(row.title) || null,
    })) : [];
    const self = text(typeof selfRelayId === 'function' ? selfRelayId() : selfRelayId);
    const verifications = q.verifications && home === self ? q.verifications.all(project, slice, slice).map((row) => ({
      id: row.id,
      sliceId: row.slice_id,
      state: row.state,
      createdAt: row.created_at,
      decidedAt: row.decided_at || null,
    })) : [];
    return { sessions, cards, verifications, ...(groupNames ? { groupNames } : {}) };
  }

  /**
   * A project moved from `oldHome` to `newHome` (project-move.mjs, inside its
   * transaction): this relay's cards and turns filed under it name the new
   * home, as the session refs do. Returns how many cards.
   */
  function repoint({ oldHome, projectId, newHome } = {}) {
    const from = text(oldHome);
    const project = text(projectId);
    const to = text(newHome);
    if (!db || !from || !project || !to || from === to) return 0;
    if (tableExists(db, PROJECT_USAGE_TURNS_TABLE)) {
      db.prepare(`UPDATE ${PROJECT_USAGE_TURNS_TABLE} SET home_relay_id = ? WHERE home_relay_id = ? AND project_id = ?`).run(to, from, project);
    }
    if (!hasProjectFilings(db)) return 0;
    return db.prepare('UPDATE project_filings SET home_relay_id = ? WHERE home_relay_id = ? AND project_id = ?').run(to, from, project).changes;
  }

  return { ofProject, claimActivity, repoint };
}

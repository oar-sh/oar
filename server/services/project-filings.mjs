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
 *   queued or running turn, as the sidebar counts one) and its
 *   `lastActivityAt`.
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
 * A paired relay's session files its cards on that relay: they are read
 * there. Never throws on a database without the tables: the lists are empty.
 * A project that moves to another relay takes this relay's filings along:
 * `repoint` names the new home in them, so the read by the project's home and
 * id finds them on both relays.
 */

import { hasProjectFilings } from '../migrations/0047-project-filings.mjs';
import { hasProjectRefColumn } from '../migrations/0045-session-project-ref.mjs';
import { PROJECT_USAGE_TURNS_TABLE } from '../migrations/0050-project-usage.mjs';

export const PROJECT_FILINGS_LIST_MAX = 500;
// Attached groups read at most per call.
export const PROJECT_FILINGS_GROUPS_MAX = 200;
const TITLE_MAX = 200;

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const clipTitle = (value) => {
  const out = text(value).replace(/\s+/g, ' ');
  return out.length > TITLE_MAX ? `${out.slice(0, TITLE_MAX - 1)}…` : out;
};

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
export function createProjectFilings({ db, selfRelayId = () => '' } = {}) {
  let sql = null;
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
          ${refs ? `AND (${refField('projectId')} IS NULL OR (${refField('homeRelayId')} = ? AND ${refField('projectId')} = ?))` : ''}
        ORDER BY updated_at DESC, id LIMIT ${PROJECT_FILINGS_LIST_MAX}`) : null,
      groupNames: tableExists(db, 'conversation_groups') ? db.prepare(`
        SELECT g.id, COALESCE(NULLIF(TRIM(g.name), ''), (SELECT c.title FROM conversations c WHERE c.id = g.parent_conversation_id)) AS name
        FROM conversation_groups g WHERE g.id IN (SELECT value FROM json_each(?))`) : null,
      sessions: refs ? db.prepare(`
        SELECT id, title, status, archived, ${refField('sliceId')} AS slice_id, ${refField('unverified')} AS unverified
        FROM conversations
        WHERE ${refField('homeRelayId')} = ? AND ${refField('projectId')} = ? AND status <> 'deleted'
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
        WHERE f.home_relay_id = ? AND f.project_id = ? AND (? IS NULL OR f.slice_id = ?)
        ORDER BY f.filed_at DESC, f.card_id LIMIT ${PROJECT_FILINGS_LIST_MAX}`) : null,
      verifications: tableExists(db, 'project_verifications') ? db.prepare(`
        SELECT id, slice_id, state, created_at, decided_at FROM project_verifications
        WHERE project_id = ? AND (? IS NULL OR slice_id = ?)
        ORDER BY created_at DESC LIMIT ${PROJECT_FILINGS_LIST_MAX}`) : null,
      activity: tableExists(db, 'queue') ? db.prepare(`
        SELECT updated_at, EXISTS (SELECT 1 FROM queue WHERE conversation_id = conversations.id
          AND status IN ('pending', 'processing', 'parked')) AS working
        FROM conversations WHERE id = ?`) : null,
    };
    return sql;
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
        session.working = Number(row?.working) === 1;
        session.lastActivityAt = text(row?.updated_at) || null;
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

  return { ofProject, repoint };
}

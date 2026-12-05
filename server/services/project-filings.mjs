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

/** `selfRelayId()` is this relay's instance id now. */
export function createProjectFilings({ db, selfRelayId = () => '' } = {}) {
  let sql = null;
  function prepare() {
    if (sql) return sql;
    const refs = hasProjectRefColumn(db);
    const filings = hasProjectFilings(db);
    sql = {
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
   * `projectId`, ids), or of one of its slices (`sliceId`).
   */
  function ofProject({ homeRelayId, projectId, sliceId = null, withActivity = false } = {}) {
    const home = text(homeRelayId);
    const project = text(projectId);
    const slice = text(sliceId) || null;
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
    return { sessions, cards, verifications };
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

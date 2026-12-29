'use strict';

// Usage that is not attributed, or not checked: the facts behind the
// usage_unattributed project warning (project-warnings.mjs).
//
// A session's project link is stored unchecked while the project's home
// relay cannot be reached (session-project-ref.mjs, `unverified`), and its
// turns are booked under the ids of that link (project-usage.mjs). A wrong
// project id is never asked for by the home, a wrong slice id lands under
// "without a slice": both are lost without a word. So:
//
// - the relay that holds the rows lists every unchecked link with booked
//   turns (`uncheckedUsageLinks`): it cannot know whether the ids are right;
// - it sends that list with its project_activity answer to the home
//   (`usageLinks`, cleaned by `cleanUsageLinks`), every link toward that home,
//   also under a project id the home did not ask about;
// - the home warns about the entries whose project or slice it does not know.
//
// The link is gone from the list once it is checked (the next project call
// that reaches the home) or corrected (set_session_project). Ids, counts and
// codes only: no title, no text of a session.

import { heldFilingSql } from './project-contributors.mjs';
import { PROJECT_ERRORS } from './project-service.mjs';
import { pendingLinkSql } from './pending-link.mjs';

export const USAGE_WARNING_KIND = 'usage_unattributed';
export const USAGE_LINK_UNCHECKED = 'PROJECT_LINK_UNCHECKED';
export const USAGE_LINKS_MAX = 20;
// How many links a warning's text names; the rest are counted.
export const USAGE_LINKS_NAMED = 5;
const ID_MAX = 200;
const PROJECT_ID_RE = /^prj_[A-Za-z0-9_-]{1,190}$/;
const COUNT_MAX = 1_000_000_000;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanId(value) {
  const id = text(value);
  return id && id.length <= ID_MAX && /^[A-Za-z0-9_.:-]+$/.test(id) ? id : '';
}

function count(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, COUNT_MAX) : 0;
}

function isoOf(value) {
  const ms = Date.parse(text(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

/**
 * The list a relay sends and a home keeps: [{ projectId, sliceId?, sessions,
 * turns, since? }], at most USAGE_LINKS_MAX, anything else dropped.
 */
export function cleanUsageLinks(value) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(value) ? value : []) {
    if (out.length >= USAGE_LINKS_MAX) break;
    const projectId = cleanId(row?.projectId);
    const turns = count(row?.turns);
    if (!projectId || !turns) continue;
    const sliceId = cleanId(row?.sliceId);
    const key = `${projectId} ${sliceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const since = isoOf(row?.since);
    out.push({ projectId, ...(sliceId ? { sliceId } : {}), sessions: count(row?.sessions) || 1, turns, ...(since ? { since } : {}) });
  }
  return out;
}

/**
 * This relay's unchecked links toward one home relay that have booked turns:
 * [{ projectId, sliceId?, sessions, turns, since }]. Empty without the
 * tables, or when nothing is unchecked. A link a session inherited and its
 * home has not answered for is not listed, and its turns are counted under
 * no other link (heldFilingSql).
 */
export function uncheckedUsageLinks(db, { homeRelayId } = {}) {
  const home = text(homeRelayId);
  if (!db || !home) return [];
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT json_extract(project_ref_json, '$.projectId') AS project_id,
             json_extract(project_ref_json, '$.sliceId') AS slice_id,
             COUNT(*) AS sessions,
             MIN(json_extract(project_ref_json, '$.setAt')) AS since
        FROM conversations
       WHERE project_ref_json IS NOT NULL AND json_valid(project_ref_json)
         AND json_extract(project_ref_json, '$.homeRelayId') = ?
         AND json_extract(project_ref_json, '$.unverified') = 1
         AND NOT ${pendingLinkSql('project_ref_json')}
       GROUP BY project_id, slice_id
       ORDER BY project_id, slice_id
       LIMIT ?
    `).all(home, USAGE_LINKS_MAX * 5);
  } catch {
    return [];
  }
  let turnsOf = null;
  try {
    turnsOf = db.prepare(`
      SELECT COUNT(DISTINCT p.turn_id) AS turns FROM project_usage_turns p
       WHERE p.home_relay_id = ? AND p.project_id = ? AND p.slice_id IS ?${heldFilingSql(db, 'p')}
    `);
  } catch {
    return [];
  }
  const out = [];
  for (const row of rows) {
    const projectId = text(row.project_id);
    if (!projectId) continue;
    const sliceId = text(row.slice_id) || null;
    let turns = 0;
    try {
      turns = turnsOf.get(home, projectId, sliceId)?.turns || 0;
    } catch {
      turns = 0;
    }
    if (turns > 0) out.push({ projectId, sliceId, sessions: row.sessions, turns, since: row.since });
  }
  return cleanUsageLinks(out);
}

/**
 * Of a paired relay's links, the ones this home does not know, for the
 * project `view`: a slice the project does not have, or a project the home
 * does not keep (`projectCode(projectId)`: null when it keeps it, else the
 * code of the refusal). Each with its `code` and the `relayId`.
 */
export function unknownUsageLinks(links, { view, relayId = '', projectCode = () => null } = {}) {
  const own = text(view?.project?.id);
  const slices = new Set((view?.milestones || []).flatMap((milestone) => milestone.slices || []).map((slice) => slice.id));
  const out = [];
  for (const link of cleanUsageLinks(links)) {
    let code = null;
    if (link.projectId === own) {
      if (link.sliceId && !slices.has(link.sliceId)) code = PROJECT_ERRORS.sliceNotFound;
    } else {
      code = PROJECT_ID_RE.test(link.projectId) ? projectCode(link.projectId) : PROJECT_ERRORS.notFound;
    }
    if (code) out.push({ ...link, code: text(code) || PROJECT_ERRORS.notFound, ...(text(relayId) ? { relayId: text(relayId) } : {}) });
  }
  return out;
}

/**
 * The warning of a list of links ({ projectId, sliceId?, turns, sessions,
 * code?, relayId?, since? }), or null for none. `sliceKey(link)` names a
 * slice by its key when the reader knows it. `where`: the words for whose
 * usage it is.
 */
export function usageWarning(links, { now = Date.now(), sliceKey = () => '', where = 'on this relay' } = {}) {
  const list = (Array.isArray(links) ? links : []).filter((link) => link?.projectId && link.turns > 0);
  if (!list.length) return null;
  const named = list.slice(0, USAGE_LINKS_NAMED).map((link) => {
    const slice = link.sliceId ? `, slice ${sliceKey(link) || link.sliceId}` : '';
    const from = link.relayId ? ` on relay ${link.relayId}` : '';
    return `project ${link.projectId}${slice}: ${link.turns} turn${link.turns === 1 ? '' : 's'}${from} (${link.code || USAGE_LINK_UNCHECKED})`;
  });
  const rest = list.length - named.length;
  const times = list.map((link) => Date.parse(link.since || '')).filter(Number.isFinite);
  return {
    kind: USAGE_WARNING_KIND,
    since: new Date(times.length ? Math.min(...times) : now).toISOString(),
    text: `Usage ${where} is booked under ${list.length === 1 ? 'a project link that is' : 'project links that are'} not checked or not known: ${named.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}.`,
  };
}

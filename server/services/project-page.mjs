'use strict';

// A project's page as GET /api/projects/:projectId answers it (the browser's
// project-page-view.mjs draws it): the project with its milestones and
// slices, the owner's pending Verify cards, the sessions that carry the
// project and their open cards (this relay's, and each paired relay's), and
// a page of its history.
//
// A history row says what changed, by whom (the owner, an agent here, an
// agent of a paired relay) and when: of its before and after values only
// states, keys, kinds and which fields changed pass, never a note or a text.

import { actorClass } from './project-changed-events.mjs';
import { HISTORY_PAGE } from './project-service.mjs';
import { cleanActivity } from './project-activity.mjs';

// Values a history row's before and after keep; any other field is named only.
const HISTORY_VALUES = new Set(['state', 'key', 'kind', 'milestoneId', 'commitCheck', 'decision']);
const VALUE_MAX = 200;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function historyValues(value) {
  if (!isPlainObject(value)) return null;
  const out = {};
  for (const [field, item] of Object.entries(value)) {
    if (HISTORY_VALUES.has(field) && typeof item === 'string') out[field] = item.slice(0, VALUE_MAX);
    else out[field] = true;
  }
  return out;
}

/** One history row as the page shows it. */
export function pageHistoryRow(entry, selfRelayId) {
  return {
    seq: entry.seq,
    at: entry.at,
    action: entry.action,
    who: actorClass(entry.actor, selfRelayId),
    milestoneId: entry.milestoneId || null,
    sliceId: entry.sliceId || null,
    before: historyValues(entry.before),
    after: historyValues(entry.after),
    queuedAt: entry.queuedAt || null,
  };
}

/**
 * A page of the project's history, newest last: `before` a change number to
 * read the page before it; `more` while older rows are left.
 */
export function pageHistory(service, projectId, selfRelayId, { before = null } = {}) {
  const read = service.readHistory(projectId, { beforeSeq: before, limit: HISTORY_PAGE + 1 });
  const more = read.entries.length > HISTORY_PAGE;
  const entries = (more ? read.entries.slice(1) : read.entries).map((entry) => pageHistoryRow(entry, selfRelayId));
  return { entries, before: entries.length ? entries[0].seq : null, more };
}

/**
 * `parts` from createProjectParts; `sessionOf(id)` this relay's session
 * `{ id, title }` or null; `relayNameOf(relayId)` a paired relay's name;
 * `gather(projectId, { ask })` the paired relays' parts (project-activity.mjs);
 * `moveState(projectId)` the project's open move (project-move.mjs) or null.
 */
export function createProjectPage({ parts, sessionOf = () => null, relayNameOf = () => '', gather = async () => [], moveState = () => null } = {}) {
  // The open move as the page shows it: where to, since when, and why it
  // waits once it is stuck (null while that is not known yet).
  function moveOf(projectId) {
    let state = null;
    try {
      state = moveState(projectId);
    } catch {
      state = null;
    }
    if (!isPlainObject(state) || !text(state.toRelayId)) return null;
    const stuck = isPlainObject(state.stuck) ? { since: state.stuck.since || null, case: text(state.stuck.case) || null } : null;
    return { toRelayId: text(state.toRelayId), toRelayName: text(relayNameOf(text(state.toRelayId))), since: state.since || null, stuck };
  }

  function claimedOf(claimed, self) {
    if (!isPlainObject(claimed) || !text(claimed.conversationId)) return null;
    const relayId = text(claimed.relayId);
    const local = !relayId || relayId === self;
    const session = local ? sessionOf(text(claimed.conversationId)) : null;
    return {
      relayId: relayId || self,
      conversationId: text(claimed.conversationId),
      at: claimed.at || null,
      local: local && !!session,
      title: session ? text(session.title) || null : null,
      relayName: local ? '' : text(relayNameOf(relayId)),
    };
  }

  function withSliceKeys(activity, keys) {
    const key = (row) => keys.get(text(row.sliceId)) || '';
    return {
      sessions: activity.sessions.map((row) => ({ ...row, sliceKey: key(row) })),
      cards: activity.cards.map((row) => ({ ...row, sliceKey: key(row) })),
    };
  }

  /**
   * The page of a project of this relay. `ask`: the paired relays are asked
   * (the page opened, or was refreshed by hand); otherwise their last
   * answers are shown.
   */
  async function read(projectRef, { ask = false } = {}) {
    const service = parts.service();
    const self = parts.selfRelayId();
    const view = service.readProject(projectRef, { historyLimit: 0 });
    const projectId = view.project.id;
    const readOnlyReason = view.project.state === 'draft'
      ? 'draft'
      : (view.project.archived ? 'archived' : (view.project.moving ? 'moving' : null));
    const keys = new Map();
    const milestones = view.milestones.map((milestone) => ({
      ...milestone,
      slices: milestone.slices.map((slice) => {
        keys.set(slice.id, slice.key);
        return { ...slice, claimed: claimedOf(slice.claimed, self) };
      }),
    }));
    const verifications = readOnlyReason
      ? []
      : parts.ownerCard({ sessionOf: (id) => sessionOf(id) || { id: text(id), title: null } }).items()
        .filter((item) => item.projectId === projectId);
    // This relay's sessions and cards: its own, so a card keeps its line.
    const filed = parts.filings().ofProject({ homeRelayId: self, projectId, withActivity: true });
    const local = withSliceKeys(cleanActivity(filed), keys);
    const titles = new Map(filed.cards.map((card) => [card.id, text(card.title)]));
    local.cards = local.cards.map((card) => ({ ...card, title: titles.get(card.id) || null }));
    local.sessions = local.sessions.map((session) => ({ ...session, title: text(filed.sessions.find((row) => row.id === session.id)?.title) || null }));
    const paired = (await gather(projectId, { ask })).map((relay) => ({ ...relay, ...withSliceKeys(relay, keys) }));
    return {
      relay: { id: self },
      project: view.project,
      readOnly: !!readOnlyReason,
      readOnlyReason,
      progress: view.progress,
      currentMilestoneId: view.currentMilestone?.id || null,
      milestones,
      links: view.links,
      groups: view.groups,
      verifications,
      activity: [{ id: 'self', self: true, reachable: true, ...local }, ...paired],
      history: pageHistory(service, projectId, self),
      moveStuck: view.project?.moveStuck || null,
      // The settings: this relay is the home; the open move; the Verify
      // cards a change of the repository target would withdraw.
      home: { self: true, relayId: self },
      move: view.project.moving ? moveOf(projectId) : null,
      pendingVerifications: verifications.length,
    };
  }

  return { read };
}

'use strict';

// A project's page as GET /api/projects/:projectId answers it (the browser's
// project-page-view.mjs draws it): the project with its milestones and
// slices, the owner's pending Verify cards, the sessions that carry the
// project and their open cards (this relay's, and each paired relay's), the
// tokens and cost its turns used (project-usage.mjs: the whole project in
// `usage`, each relay's share in its `activity` entry), and a page of its
// history.
//
// A history row says what changed, by whom (the owner, an agent here, an
// agent of a paired relay) and when: of its before and after values only
// states, keys, kinds and which fields changed pass, never a note or a text
// (but for a refused move's reason, the owner's reason for a reopen and a
// released claim's note: the owner's, or the relay's when a session ended).

import { actorClass } from './project-changed-events.mjs';
import { CLAIM_RELEASE_NOTES } from './project-claim-release.mjs';
import { HISTORY_PAGE } from './project-service.mjs';
import { cleanActivity, inProgressClaims } from './project-activity.mjs';
import { proposedByText } from './project-repo-card.mjs';
import { peerKey } from './project-usage.mjs';
import { releaseGroupsInOrder } from './project-release-display-order.mjs';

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

// A move that ended: its code, and the reason the other relay's person
// gave for a Refuse (another relay's text, at most 500 characters).
function moveEndValues(value) {
  const out = historyValues(value);
  if (!out) return out;
  if (typeof value.code === 'string') out.code = value.code.slice(0, VALUE_MAX);
  if (typeof value.note === 'string') out.note = value.note.slice(0, 500);
  return out;
}

// The owner's reopen of a verified slice: its reason (at most 500
// characters). An agent's note of the same row stays named only.
function reopenValues(value, who) {
  const out = historyValues(value);
  if (out && who === 'owner' && typeof value.note === 'string') out.note = value.note.slice(0, 500);
  return out;
}

// A claim released (in_progress → ready): the owner's note ("claim
// released by the owner[: reason]", at most 500 characters), or the
// relay's own when a session ended ("claim released: session archived").
// An agent's own words stay named only, as for a reopen.
const RELEASE_NOTES = new Set(Object.values(CLAIM_RELEASE_NOTES));

function releaseValues(value, who) {
  const out = historyValues(value);
  if (!out || typeof value.note !== 'string') return out;
  if (who === 'owner') out.note = value.note.slice(0, 500);
  else if (RELEASE_NOTES.has(value.note)) out.note = value.note;
  return out;
}

// The owner's dismissal of a warning (project-warning-dismiss.mjs): its mode
// and the owner's note (at most 500 characters).
function dismissValues(value, who) {
  const out = reopenValues(value, who);
  if (out && typeof value.mode === 'string') out.mode = value.mode.slice(0, VALUE_MAX);
  return out;
}

// The owner's "Mark verified…" (project-owner-verify.mjs): the owner's note
// (at most 500 characters) and the failed check it went past.
function verifiedValues(value, who) {
  const out = reopenValues(value, who);
  if (out && typeof value.checkOverridden === 'string') out.checkOverridden = value.checkOverridden.slice(0, VALUE_MAX);
  return out;
}

// A backfill proposed, confirmed or discarded (project-backfill.mjs): its
// counts, which the page's line names.
const BACKFILL_COUNTS = ['added', 'count', 'merged'];

function backfillValues(value) {
  const out = historyValues(value);
  if (!out) return out;
  for (const field of BACKFILL_COUNTS) {
    if (Number.isSafeInteger(value[field]) && value[field] >= 0) out[field] = value[field];
  }
  return out;
}

function afterValues(entry, who) {
  if (entry.action === 'project.move_end') return moveEndValues(entry.after);
  if (typeof entry.action === 'string' && entry.action.startsWith('backfill.')) return backfillValues(entry.after);
  if (entry.action === 'slice.warning_dismiss') return dismissValues(entry.after, who);
  if (entry.action === 'slice.state' && entry.before?.state === 'verified') return reopenValues(entry.after, who);
  if (entry.action === 'slice.state' && entry.after?.state === 'verified' && entry.after?.byOwner === true) return verifiedValues(entry.after, who);
  if (entry.action === 'slice.state' && entry.before?.state === 'in_progress' && entry.after?.state === 'ready') return releaseValues(entry.after, who);
  return historyValues(entry.after);
}

/** One history row as the page shows it. */
export function pageHistoryRow(entry, selfRelayId) {
  const who = actorClass(entry.actor, selfRelayId);
  return {
    seq: entry.seq,
    at: entry.at,
    action: entry.action,
    who,
    milestoneId: entry.milestoneId || null,
    sliceId: entry.sliceId || null,
    before: historyValues(entry.before),
    after: afterValues(entry, who),
    queuedAt: entry.queuedAt || null,
    // The owner writing from a paired relay's page: "you, from <relay>".
    ...(text(entry.actor?.via) ? { via: text(entry.actor.via), viaRelayName: text(entry.actor.relayName) || null } : {}),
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
 * The per-item sums of a usage summary (project-usage.mjs summary()), by
 * id: what an unfolded slice, milestone or release group shows. Null
 * without a summary.
 */
export function usageSumsOf(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const byId = (list, idField) => {
    const out = {};
    for (const entry of Array.isArray(list) ? list : []) {
      const id = entry?.[idField];
      if (typeof id !== 'string' || !id) continue;
      const { [idField]: _id, key: _key, milestoneId: _milestone, ...sums } = entry;
      out[id] = sums;
    }
    return out;
  };
  return {
    measure: usage.measure || null,
    slices: byId(usage.slices, 'sliceId'),
    milestones: byId(usage.milestones, 'milestoneId'),
    releaseGroups: byId(usage.releaseGroups, 'releaseGroupId'),
  };
}

/**
 * `parts` from createProjectParts; `sessionOf(id)` this relay's session
 * `{ id, title }` or null; `relayNameOf(relayId)` a paired relay's name;
 * `gather(projectId, { ask })` the paired relays' parts (project-activity.mjs);
 * `moveState(projectId)` the project's open move (project-move.mjs) or null.
 */
export function createProjectPage({ parts, sessionOf = () => null, relayNameOf = () => '', gather = async () => [], moveState = () => null } = {}) {
  // The open move as the page shows it: where to, since when, whether the
  // other relay's person has its card, and why it waits once it is stuck
  // (null while that is not known yet).
  function moveOf(projectId) {
    let state = null;
    try {
      state = moveState(projectId);
    } catch {
      state = null;
    }
    if (!isPlainObject(state) || !text(state.toRelayId)) return null;
    const stuck = isPlainObject(state.stuck) ? { since: state.stuck.since || null, case: text(state.stuck.case) || null } : null;
    return { toRelayId: text(state.toRelayId), toRelayName: text(relayNameOf(text(state.toRelayId))), since: state.since || null, stuck, awaiting: state.awaiting === 'owner' ? 'owner' : null };
  }

  // `working`: the claimers that work now, as `${relayId} ${conversationId}` (claimWork).
  function claimedOf(claimed, self, working = new Set()) {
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
      ...(working.has(`${relayId || self} ${text(claimed.conversationId)}`) ? { working: true } : {}),
    };
  }

  // The claimers of the in-progress slices that work now, whatever their
  // sessions are linked to: this relay's by their turns and background
  // tasks, a paired relay's as it answered last (project-activity.mjs).
  // `ids`: this relay's claimers with their later compactions, working or
  // not, so an open page follows their turns (project-page-ui.js).
  function claimWork(view, self, gathered) {
    const working = new Set();
    const ids = [];
    const here = inProgressClaims(view).filter((claim) => !claim.relayId || claim.relayId === self).map((claim) => claim.conversationId);
    let rows = [];
    try {
      rows = here.length ? parts.filings().claimActivity?.(here) || [] : [];
    } catch {
      rows = [];
    }
    for (const row of rows) {
      if (row?.working === true) working.add(`${self} ${row.id}`);
      for (const id of Array.isArray(row?.chain) ? row.chain : [row?.id]) if (typeof id === 'string' && id && !ids.includes(id)) ids.push(id);
    }
    for (const relay of gathered) {
      for (const row of Array.isArray(relay?.claimers) ? relay.claimers : []) if (row?.working === true) working.add(`${peerKey(relay)} ${row.id}`);
    }
    return { working, ids };
  }

  // A contributor as the page names it: a session here by its title, one
  // elsewhere by its relay's name.
  function contributorOf(who, self) {
    const relayId = text(who?.relayId) || self;
    const local = relayId === self;
    const session = local ? sessionOf(text(who?.conversationId)) : null;
    return {
      relayId,
      conversationId: text(who?.conversationId),
      role: text(who?.role),
      local: local && !!session,
      ...(local ? { here: true } : {}),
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
  function importOf(projectId) {
    let status = null;
    try {
      status = projectId ? parts.importCard?.().status(projectId) || null : null;
    } catch {
      status = null;
    }
    return { importPending: !!status, importState: status?.state || null, importConversationId: status?.conversationId || null };
  }

  // Who proposed it: a session here by its title, else the agent's relay.
  function repoProposalOf(proposal, self) {
    if (!proposal) return null;
    const by = proposal.proposedBy || {};
    const here = text(by.relayId) === self && text(by.conversationId);
    const session = here ? sessionOf(text(by.conversationId)) : null;
    return { ...proposal, sessionId: here ? text(by.conversationId) : null, proposedByText: proposedByText(by, session, self) };
  }

  function releaseOrderNow() {
    try {
      const order = parts.releaseOrder?.();
      return order === 'newest' || order === 'oldest' ? order : 'manual';
    } catch {
      return 'manual';
    }
  }

  /**
   * The page's read. `usage`: with the whole usage block (`usage`,
   * `unpairedUsage`), as the 📈 modal loads it; without, only `usageSums`.
   */
  async function read(projectRef, { ask = false, usage: withUsage = false } = {}) {
    const service = parts.service();
    const self = parts.selfRelayId();
    const read = service.readProject(projectRef, { historyLimit: 0 });
    const releaseOrder = releaseOrderNow();
    const warnings = parts.warnings?.() || null;
    const view = warnings ? warnings.attach(read) : { ...read, warnings: [] };
    const projectId = view.project.id;
    const readOnlyReason = view.project.state === 'draft'
      ? 'draft'
      : (view.project.archived ? 'archived' : (view.project.moving ? 'moving' : null));
    const keys = new Map();
    for (const milestone of view.milestones) for (const slice of milestone.slices) keys.set(slice.id, slice.key);
    const sliced = (from, working) => from.milestones.map((milestone) => ({
      ...milestone,
      slices: milestone.slices.map((slice) => ({
        ...slice,
        claimed: claimedOf(slice.claimed, self, slice.state === 'in_progress' ? working : undefined),
        ...(Array.isArray(slice.contributors) ? { contributors: slice.contributors.map((who) => contributorOf(who, self)) } : {}),
      })),
    }));
    const verifications = readOnlyReason
      ? []
      : parts.ownerCard({ sessionOf: (id) => sessionOf(id) || { id: text(id), title: null } }).items()
        .filter((item) => item.projectId === projectId);
    // This relay's sessions and cards: its own, so a card keeps its line.
    // With the sessions of this relay's groups attached to the project.
    const groupIds = (Array.isArray(view.groups) ? view.groups : []).filter((group) => group?.relayId === self).map((group) => group.groupId);
    const filed = parts.filings().ofProject({ homeRelayId: self, projectId, withActivity: true, ...(groupIds.length ? { groupIds } : {}) });
    const local = withSliceKeys(cleanActivity(filed), keys);
    const titles = new Map(filed.cards.map((card) => [card.id, text(card.title)]));
    local.cards = local.cards.map((card) => ({ ...card, title: titles.get(card.id) || null }));
    local.sessions = local.sessions.map((session) => ({ ...session, title: text(filed.sessions.find((row) => row.id === session.id)?.title) || null }));
    // The usage read says which relays are asleep (their lines in the 📈 modal).
    const gathered = await gather(projectId, withUsage ? { ask, lastState: true } : { ask });
    try { warnings?.notePaired(projectId, gathered); } catch {}
    const counter = parts.usage?.() || null;
    let localUsage = null;
    try {
      localUsage = counter?.localPart({ homeRelayId: self, projectId }) || null;
    } catch {
      localUsage = null;
    }
    // Each slice's contributors, with the paired relays' sessions as they answered last.
    let worked = view;
    try {
      worked = parts.contributors?.()?.attach(view, { peers: gathered.map((relay) => ({ relayId: relay.relayId, sessions: relay.usage?.sessions })) }) || view;
    } catch {
      worked = view;
    }
    // The sessions at work now, on any relay (project-live-activity.mjs).
    try {
      worked = parts.live?.()?.attach(worked) || worked;
    } catch {}
    const claims = claimWork(view, self, gathered);
    const milestones = sliced(worked, claims.working);
    const shareOf = (part) => (counter && part ? counter.partTotals(part) : null);
    // Each relay's share as totals; its rows go into the project's sums only.
    const paired = gathered.map(({ usage: part, claimers: _claimers, ...relay }) => ({ ...relay, ...withSliceKeys(relay, keys), usage: shareOf(part) }));
    // The last usage of relays that are no longer paired: it still counts.
    let unpairedUsage = [];
    try {
      const listed = new Set(gathered.map((relay) => peerKey(relay)));
      unpairedUsage = (counter?.keptPeers(projectId) || []).filter((entry) => !listed.has(entry.relayId));
    } catch {
      unpairedUsage = [];
    }
    let usage = null;
    try {
      usage = counter && localUsage
        ? counter.summary(view, [localUsage, ...gathered.map((relay) => relay.usage), ...unpairedUsage.map((entry) => entry.usage)])
        : null;
    } catch {
      usage = null;
    }
    return {
      relay: { id: self },
      project: view.project,
      readOnly: !!readOnlyReason,
      readOnlyReason,
      progress: view.progress,
      currentMilestoneId: view.currentMilestone?.id || null,
      milestones,
      // The release groups (project-release-groups.mjs); each slice in one carries its releaseGroupId.
      // In this relay's order (Settings → General → Projects): under 'newest'
      // or 'oldest' sorted by version, and the page offers no drag.
      releaseGroups: releaseGroupsInOrder(view.releaseGroups, releaseOrder),
      releaseOrder,
      // The project's warnings (project-warnings.mjs); each slice with any carries its own.
      warnings: view.warnings,
      links: view.links,
      // This relay's groups with their names; another relay's group by its id (that relay names it).
      groups: view.groups.map((group) => (group.relayId === self && filed.groupNames?.[group.groupId] ? { ...group, name: filed.groupNames[group.groupId] } : group)),
      verifications,
      // `claimers`: this relay's sessions that claimed an in-progress slice, an open page follows their turns.
      activity: [{ id: 'self', self: true, reachable: true, ...local, ...(claims.ids.length ? { claimers: claims.ids } : {}), usage: shareOf(localUsage) }, ...paired],
      // Each slice's, milestone's and release group's sums, for their unfolded lines.
      usageSums: usageSumsOf(usage),
      // The whole usage block (the page's 📈 modal) only when asked for.
      ...(withUsage ? {
        usage,
        // Each unpaired relay's share of it: its id, its last answer's time and totals.
        unpairedUsage: unpairedUsage.map((entry) => ({ relayId: entry.relayId, asOf: entry.at, unpaired: true, usage: shareOf(entry.usage) })),
      } : {}),
      history: pageHistory(service, projectId, self),
      moveStuck: view.project?.moveStuck || null,
      // The settings: this relay is the home; the open move; the Verify
      // cards a change of the repository target would withdraw.
      home: { self: true, relayId: self },
      move: view.project.moving ? moveOf(projectId) : null,
      pendingVerifications: verifications.length,
      // The repository line an agent proposed, waiting on the owner (as on its Inbox card).
      repoProposal: readOnlyReason ? null : repoProposalOf(view.project.repoProposal, self),
      // A draft an import made: Discard, and Confirm once proposed, as on its
      // Inbox card; `importState` says where the import stands.
      ...importOf(readOnlyReason === 'draft' ? projectId : null),
    };
  }

  return { read };
}

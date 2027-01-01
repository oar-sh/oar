'use strict';

// A project's page as the home relay answers it to a paired relay's owner
// page (`owner_page`, project-owner-peer.mjs): the page this relay draws for
// its own person (project-page.mjs), with every field that is relative to
// "this relay" said from the home's side, and nothing of a third relay but
// its name and counts.
//
// - `relay.id` and `home` name the home by its instance id, never 'self'.
// - `activity`: the home's own entry is `home: true` (its sessions open
//   there); the viewer's entry keeps its `seenAt` alone (the viewer adds its
//   own rows); a third relay keeps `{ relayId, name, reachable, seenAt,
//   counts }`. The home's registry ids and the relays' addresses are dropped.
// - A third relay's session, card or group is never named: links to it keep
//   their kind and the relay's name; claims, implementers and every other
//   record of a session there keep the relay; group rows keep the relay. A
//   note signed by an agent on another relay keeps that relay alone.
// - Group rows: the home's carry their names; the viewer names its own
//   (project-remote-page.mjs); a third relay's keep its name alone.
// - What only the home does (the import, the repository proposal's session)
//   is left out; `now` is the home's clock, so the viewer counts every age
//   against it.

import { REMOTE_OWNER_WRITE_OPS, normalizeRemoteRelayPermission } from '../../shared/remote-relay-contract.mjs';
import { AGENT_BYLINE_WITH_SESSION } from './project-actors.mjs';

// The kinds of link that point at a session or a card on a relay.
const SESSION_LINK_KINDS = new Set(['session', 'ask', 'question', 'board']);
// The project's own fields the page shows (projectView, project-service.mjs).
const PROJECT_FIELDS = [
  'id', 'key', 'name', 'goal', 'state', 'pausedUntil', 'pauseNote', 'rules', 'repo', 'staleDays', 'stubFloor',
  'createdAt', 'updatedAt', 'archived', 'archivedAt', 'moving', 'version', 'moveStuck',
];
// A record of a session (an actor, a claim, an implementer, a live row) names it by these.
const SESSION_FIELDS = ['conversationId', 'calledAs', 'title', 'sessionTitle', 'session', 'root'];
// How deep a record is walked for sessions of a third relay.
const DEPTH_MAX = 6;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const list = (value) => (Array.isArray(value) ? value : []);

/**
 * The ops of REMOTE_OWNER_WRITE_OPS a paired relay's owner page may do here
 * with this relay's `permission` for it; none while that level is not one
 * this relay's owner set (`levelSet` false: an inbound-only entry).
 */
export function ownerOpsAllowed(permission, { levelSet = true } = {}) {
  if (!levelSet) return [];
  const rank = { read: 1, prompt: 2, full: 3 };
  const have = rank[normalizeRemoteRelayPermission(permission)] || 0;
  return Object.keys(REMOTE_OWNER_WRITE_OPS).filter((op) => have >= (rank[REMOTE_OWNER_WRITE_OPS[op]] || Infinity));
}

/**
 * Whether this relay's owner set the paired relay's level here (as
 * relay-ask-routes.mjs pairedLevelSetByOwner): an inbound-only entry's is
 * the default, never set.
 */
export function ownerLevelSet(entry) {
  return entry?.inboundOnly !== true;
}

/** The ops a paired relay's owner page may do here, by this relay's entry for it. */
export function ownerOpsFor(entry) {
  return ownerOpsAllowed(entry?.permission, { levelSet: ownerLevelSet(entry) });
}

/**
 * What the home `homeId` answers the paired relay `viewer` names no session
 * of a third relay: `strip` copies a value (null past `depthMax`), `refusal`
 * a ProjectError; a note's signature names no other relay's session.
 */
export function sessionStripper(homeId, viewer, depthMax = DEPTH_MAX) {
  const isThird = (relayId) => {
    const id = text(relayId);
    return !!id && id !== text(homeId) && id !== text(viewer);
  };
  function strip(value, depth = 0) {
    if (Array.isArray(value)) return value.map((item) => strip(item, depth + 1));
    if (!isPlainObject(value)) return value;
    if (depth > depthMax) return null;
    const out = {};
    for (const [field, item] of Object.entries(value)) {
      out[field] = field === 'notes' && typeof item === 'string' ? item.replace(AGENT_BYLINE_WITH_SESSION, '$1 on ') : strip(item, depth + 1);
    }
    if (isThird(value.relayId)) {
      for (const field of SESSION_FIELDS) if (field in out) out[field] = null;
      if (SESSION_LINK_KINDS.has(text(value.kind)) && 'ref' in out) out.ref = null;
    }
    return out;
  }
  const refusal = ({ status, code, message, details }) => {
    const by = details?.by;
    if (isThird(by?.relayId) && by.conversationId) message = message.split(`session ${by.conversationId}`).join('a session');
    return { status, code, message, details: strip(details) };
  };
  return { isThird, strip, refusal };
}

/**
 * `page` from createProjectPage().read on the home; `home` `{ relayId, name }`
 * (this relay); `viewerRelayId` the paired relay the page is for;
 * `relayNameOf(relayId)` a paired relay's name here; `now` the home's ISO
 * clock; `ops` the ops the viewer may do (ownerOpsAllowed).
 */
export function cleanOwnerPage(page, { home, viewerRelayId, relayNameOf = () => '', now = new Date().toISOString(), ops = [] } = {}) {
  const source = isPlainObject(page) ? page : {};
  const homeId = text(home?.relayId);
  const homeName = text(home?.name);
  const viewer = text(viewerRelayId);
  // A record without a relay is the home's own (its person, or an agent there).
  const { isThird, strip: withoutThirdSessions } = sessionStripper(homeId, viewer);
  const nameOf = (relayId) => {
    const id = text(relayId);
    if (!id || id === homeId) return homeName;
    try {
      return text(relayNameOf(id));
    } catch {
      return '';
    }
  };

  // "this relay" in a warning's text is the home.
  const homeText = (value) => text(value).replace(/\bthis relay\b/g, homeName || 'the home relay');
  const warningOf = (warning) => ({
    kind: text(warning?.kind),
    ...(text(warning?.sliceId) ? { sliceId: text(warning.sliceId), sliceKey: text(warning.sliceKey) } : {}),
    since: warning?.since || null,
    text: homeText(warning?.text),
  });

  function claimedOf(claimed) {
    if (!isPlainObject(claimed)) return null;
    const relayId = text(claimed.relayId) || homeId;
    const third = isThird(relayId);
    return {
      relayId,
      conversationId: third ? null : text(claimed.conversationId) || null,
      at: claimed.at || null,
      local: false,
      title: third || relayId === viewer ? null : claimed.title || null,
      relayName: text(claimed.relayName) || nameOf(relayId),
      ...(relayId === viewer ? { viewer: true } : {}),
      // Its claimer works now (the home's page read): the slice's spinner.
      ...(claimed.working === true ? { working: true } : {}),
    };
  }

  // A contributor: a third relay's by its relay and role alone, the home's
  // and the viewer's by their session ids (the viewer names its own).
  function contributorOf(who) {
    const relayId = text(who?.relayId) || homeId;
    const third = isThird(relayId);
    return {
      relayId,
      conversationId: third ? null : text(who?.conversationId) || null,
      role: text(who?.role),
      local: false,
      title: third || relayId === viewer ? null : who?.title || null,
      relayName: text(who?.relayName) || nameOf(relayId),
      ...(relayId === viewer ? { viewer: true } : {}),
    };
  }

  const milestones = list(source.milestones).map((milestone) => {
    const { slices, ...fields } = isPlainObject(milestone) ? milestone : {};
    return {
      ...withoutThirdSessions(fields),
      slices: list(slices).map((slice) => {
        const { claimed, warnings, contributors, ...rest } = isPlainObject(slice) ? slice : {};
        return {
          ...withoutThirdSessions(rest),
          claimed: claimedOf(claimed),
          ...(Array.isArray(contributors) ? { contributors: contributors.filter(isPlainObject).map(contributorOf) } : {}),
          ...(Array.isArray(warnings) ? { warnings: warnings.map(warningOf) } : {}),
        };
      }),
    };
  });

  const links = list(source.links).map((link) => {
    const row = withoutThirdSessions(link);
    if (!SESSION_LINK_KINDS.has(text(link?.kind)) || !isThird(link?.relayId)) return row;
    const { ref: _ref, title: _title, ...rest } = row;
    return { ...rest, relayName: nameOf(link.relayId) };
  });

  const groups = list(source.groups).map((group) => {
    const relayId = text(group?.relayId) || homeId;
    if (isThird(relayId)) return { relayId, relayName: nameOf(relayId) };
    const name = relayId === homeId ? text(group?.name) : '';
    return { relayId, groupId: text(group?.groupId), addedAt: group?.addedAt || null, ...(name ? { name } : {}), ...(relayId === viewer ? { viewer: true } : {}) };
  });

  // The Verify cards: the asking session lives on the home (opened there);
  // an agent of a third relay is named by its relay alone.
  const verifications = list(source.verifications).map((item) => {
    const row = withoutThirdSessions(item);
    const session = isPlainObject(item?.session) ? item.session : {};
    const requested = isPlainObject(item?.requestedBy) ? item.requestedBy : {};
    return {
      ...row,
      session: { id: text(session.id), title: session.title || null, relayId: homeId },
      requestedBy: {
        relayName: requested.relayName || null,
        relayId: text(requested.relayId) || null,
        conversationId: isThird(requested.relayId) ? null : text(requested.conversationId) || null,
      },
    };
  });

  const counts = (entry) => ({
    sessionsRunning: list(entry?.sessions).filter((row) => row?.working === true).length,
    sessionsTotal: list(entry?.sessions).length,
    cardsOpen: list(entry?.cards).length,
  });
  const activity = list(source.activity).map((entry) => {
    if (entry?.self === true) {
      return {
        relayId: homeId,
        name: homeName,
        self: false,
        home: true,
        reachable: true,
        sessions: list(entry.sessions),
        cards: list(entry.cards),
        usage: entry.usage || null,
      };
    }
    const relayId = text(entry?.relayId) || null;
    if (relayId && relayId === viewer) return { relayId, viewer: true, seenAt: entry.seenAt || null };
    return { relayId, name: text(entry?.name), reachable: entry?.reachable !== false, seenAt: entry?.seenAt || null, counts: counts(entry) };
  });

  const repoProposal = isPlainObject(source.repoProposal)
    ? (() => {
      const { proposedBy: _by, sessionId: _session, ...rest } = source.repoProposal;
      return { ...rest, sessionId: null };
    })()
    : null;

  const sourceProject = isPlainObject(source.project) ? source.project : {};
  const project = {};
  for (const field of PROJECT_FIELDS) if (field in sourceProject) project[field] = sourceProject[field];
  project.repoProposal = repoProposal;

  const move = isPlainObject(source.move)
    ? { toRelayId: text(source.move.toRelayId) || null, toRelayName: text(source.move.toRelayName) || nameOf(source.move.toRelayId) || null }
    : null;

  return {
    relay: { id: homeId },
    project,
    readOnly: source.readOnly === true,
    readOnlyReason: source.readOnlyReason || null,
    progress: source.progress || null,
    currentMilestoneId: source.currentMilestoneId || null,
    milestones,
    releaseGroups: list(source.releaseGroups).map((group) => withoutThirdSessions(group)),
    // The home's order for them (its Settings → General → Projects).
    releaseOrder: ['newest', 'oldest'].includes(source.releaseOrder) ? source.releaseOrder : 'manual',
    warnings: list(source.warnings).map(warningOf),
    links,
    groups,
    verifications,
    activity,
    // The whole usage block only when the page asked for it (its 📈 modal).
    usage: source.usage || null,
    usageSums: isPlainObject(source.usageSums) ? source.usageSums : null,
    history: withoutThirdSessions(source.history || { entries: [], before: null, more: false }),
    moveStuck: source.moveStuck || null,
    home: { self: false, relayId: homeId, name: homeName },
    move,
    pendingVerifications: verifications.length,
    repoProposal,
    importPending: source.importPending === true,
    now,
    remoteAllowed: { ops: [...ops] },
  };
}

'use strict';

// What runs now under a project, and what waits on its owner, on the paired
// relays: the parts of a project page that live on other relays.
//
// - The peer side: `project_activity { projectId, homeRelayId }`, asked by
//   the project's home with its pairing key (project-peer.mjs gates it like
//   the tracker's own calls: a current pairing's key, then the inbound
//   switch). It answers this relay's sessions that carry the project and
//   their open cards, filed under it, for the asking relay's project only:
//   ids, kinds, states, times and a session's title cleaned and clipped;
//   never a card's question, prompt or note.
//   With them, the usage of the turns its sessions ran under the project
//   (project-usage.mjs): counts per slice, week, provider and billing.
// - The home side: each paired relay asked the Inbox's way (5 s, four at a
//   time), with the last answer kept, so a relay that sleeps shows what it
//   said last and when (its sessions and cards for 24 h at most). The
//   answers pass only the listed fields. The usage of an answer is kept in
//   the database too (project_usage_peers), so after a restart a sleeping
//   relay's last known usage still shows; a relay that is no longer paired
//   keeps its last one there, marked unpaired. Besides the page, the
//   warnings sweep asks every 10 minutes (project-warnings.mjs), past the
//   same checks. For a project that moved here the call names the old home
//   (`movedFrom`), so the asked relay repoints (project-usage-move.mjs).
// - Groups (tracker level 5, project-group-activity.mjs): a level-5 relay is
//   sent the project's groups attached there, heals its mirror from them and
//   answers their sessions (`via: 'group'`, `groupId`) and names; the home
//   detaches the ones it answers missing. A ref'd session has no `via`.
// - Claimers: the home names the sessions of the asked relay that claim an
//   in-progress slice of the project (`claimers`, their ids); the relay
//   answers whether each works now (`claimers: [{ id, working, waitingOn? }]`,
//   no title), whatever project or slice the session is linked to. A relay
//   that does not know the field answers none: its claimers light nothing.

import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_PROJECT_PEER_PATHS, remoteRelayOneWayAdvice } from '../../shared/remote-relay-contract.mjs';
import { PROJECT_ERRORS, ProjectError } from './project-service.mjs';
import { cleanHintValue } from './project-session-hint.mjs';
import { TOO_OLD } from './project-remote.mjs';
import { isMissingRemoteRoute } from './remote-relay-replies.mjs';
import { cleanUsage, peerKey } from './project-usage.mjs';
import { cleanUsageLinks, uncheckedUsageLinks } from './project-usage-links.mjs';
import { holdsCarried } from './project-usage-move.mjs';
import { ACTIVITY_GROUPS_MAX, activityGroupsFor, healActivityGroups, readActivityGroups } from './project-group-activity.mjs';

export const PROJECT_ACTIVITY_ACTION = 'project_activity';
// Sessions and cards one relay answers at most.
export const PROJECT_ACTIVITY_ROWS_MAX = 200;
export const PROJECT_ACTIVITY_TITLE_MAX = 80;
// What a session that only waits on a background task names: the task's
// description, clipped (never its output or its command).
export const PROJECT_ACTIVITY_WAITING_MAX = 80;
export const PROJECT_ACTIVITY_TIMEOUT_MS = 5_000;
export const PROJECT_ACTIVITY_CONCURRENCY = 4;
// A project's paired relays are asked at most this often.
export const PROJECT_ACTIVITY_ASK_EVERY_MS = 30_000;
// Answers kept (a project on one relay each), the oldest dropped first.
export const PROJECT_ACTIVITY_KEPT_MAX = 200;
// A kept answer older than this shows no sessions and cards, only when the
// relay answered last (`stale: true`); its usage is kept all the same.
export const PROJECT_ACTIVITY_STALE_HIDE_MS = 24 * 3600_000;

const ID_MAX = 200;
const TIME_MAX = 40;
const ERROR_MAX = 200;
const PROJECT_ID_RE = /^prj_[A-Za-z0-9_-]{1,190}$/;
const CARD_KINDS = new Set(['ask', 'question', 'board']);
// The registry states that mean "do not even try" (the Inbox's).
const UNREACHABLE_STATES = new Set(['offline', 'unauthorized']);

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clip(value, max) {
  const out = text(value);
  return out.length > max ? out.slice(0, max) : out;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function time(value) {
  const out = clip(value, TIME_MAX);
  return out && !Number.isNaN(Date.parse(out)) ? out : null;
}

function cleanSession(row) {
  const id = clip(row?.id, ID_MAX);
  if (!id) return null;
  return {
    id,
    title: cleanHintValue(row?.title, PROJECT_ACTIVITY_TITLE_MAX) || null,
    sliceId: clip(row?.sliceId, ID_MAX) || null,
    working: row?.working === true,
    lastActivityAt: time(row?.lastActivityAt),
    ...rootOf(row, id),
    ...waitingOf(row),
    ...groupOf(row),
  };
}

// The root of a compacted session's chain (the session that began it),
// where it is another: what a slice's implementers are compared with.
function rootOf(row, id) {
  const rootId = clip(row?.rootId, ID_MAX);
  return rootId && rootId !== id ? { rootId } : {};
}

// A working session's background task, where it waits on one. A wait
// that cleans to nothing still says there is one: the stale-work warning
// tells a task from a turn by it (project-warnings.mjs).
function waitingOf(row) {
  const said = row?.working === true && typeof row?.waitingOn === 'string' && row.waitingOn.trim();
  const waitingOn = said ? cleanHintValue(row.waitingOn, PROJECT_ACTIVITY_WAITING_MAX) || 'background task' : '';
  return waitingOn ? { waitingOn } : {};
}

// A group session's mark; a ref'd one has none.
function groupOf(row) {
  const groupId = clip(row?.groupId, ID_MAX);
  return row?.via === 'group' && groupId ? { via: 'group', groupId } : {};
}

// A claimer's state: its id and whether it works, nothing more.
function cleanClaimer(row) {
  const id = clip(row?.id, ID_MAX);
  return id ? { id, working: row?.working === true, ...waitingOf(row) } : null;
}

// The `claimers` of a call: ids, at most PROJECT_ACTIVITY_ROWS_MAX; anything else is none.
function claimerIds(value) {
  const out = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (out.length >= PROJECT_ACTIVITY_ROWS_MAX) break;
    const id = typeof item === 'string' && item.length <= ID_MAX ? text(item) : '';
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * The claims of a project's in-progress slices (`view` as readProject
 * gives it): `[{ relayId, conversationId }]`, relayId '' where the claim
 * names none (this relay's own).
 */
export function inProgressClaims(view) {
  const out = [];
  for (const milestone of Array.isArray(view?.milestones) ? view.milestones : []) {
    for (const slice of Array.isArray(milestone?.slices) ? milestone.slices : []) {
      const conversationId = slice?.state === 'in_progress' ? text(slice?.claimed?.conversationId) : '';
      if (conversationId) out.push({ relayId: text(slice.claimed.relayId), conversationId });
    }
  }
  return out;
}

function cleanGroupNames(value) {
  if (!isPlainObject(value)) return null;
  const out = {};
  let count = 0;
  for (const [id, name] of Object.entries(value)) {
    if (count >= ACTIVITY_GROUPS_MAX) break;
    const key = clip(id, ID_MAX);
    if (!key || key === '__proto__') continue;
    out[key] = cleanHintValue(name, PROJECT_ACTIVITY_TITLE_MAX) || null;
    count += 1;
  }
  return count ? out : null;
}

function cleanGroupIds(value) {
  const out = [];
  for (const id of Array.isArray(value) ? value : []) {
    if (out.length >= ACTIVITY_GROUPS_MAX) break;
    const clean = clip(id, ID_MAX);
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function cleanCard(row) {
  const id = clip(row?.id, ID_MAX);
  if (!id || !CARD_KINDS.has(row?.kind)) return null;
  return {
    kind: row.kind,
    id,
    conversationId: clip(row?.conversationId, ID_MAX) || null,
    sliceId: clip(row?.sliceId, ID_MAX) || null,
    status: 'pending',
    filedAt: time(row?.filedAt),
  };
}

function cleanRows(rows, clean, keep = () => true) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (out.length >= PROJECT_ACTIVITY_ROWS_MAX) break;
    if (!keep(row)) continue;
    const made = clean(row);
    if (made) out.push(made);
  }
  return out;
}

/**
 * One relay's activity under a project, only the listed fields: the
 * sessions (not archived), the open cards and the usage (left out when it
 * sent none); the claimers asked about (only when any); the group names, the missing groups or `groupsUnknown`, each
 * only when sent; `usageLinks`, its unchecked project links with booked
 * turns (project-usage-links.mjs), only when it has any. What a relay
 * answers, and all the home keeps of an answer.
 */
export function cleanActivity(value) {
  const body = isPlainObject(value) ? value : {};
  const usage = cleanUsage(body.usage);
  const groupNames = cleanGroupNames(body.groupNames);
  const missingGroups = body.groupsUnknown === true ? [] : cleanGroupIds(body.missingGroups);
  const usageLinks = cleanUsageLinks(body.usageLinks);
  const claimers = cleanRows(body.claimers, cleanClaimer);
  return {
    sessions: cleanRows(body.sessions, cleanSession, (row) => row?.archived !== true),
    cards: cleanRows(body.cards, cleanCard, (row) => row?.status === 'pending'),
    ...(claimers.length ? { claimers } : {}),
    ...(usage ? { usage } : {}),
    ...(groupNames ? { groupNames } : {}),
    ...(missingGroups.length ? { missingGroups } : {}),
    ...(body.groupsUnknown === true ? { groupsUnknown: true } : {}),
    ...(usageLinks.length ? { usageLinks } : {}),
  };
}

/**
 * The peer side: `handlers` for createProjectPeer. `parts` from
 * createProjectParts (its filings read this relay's sessions and cards).
 */
export function createProjectActivityHandlers({ parts, repoint = null, logger = console }) {
  return {
    async [PROJECT_ACTIVITY_ACTION]({ relayId, body }) {
      const args = isPlainObject(body?.args) ? body.args : {};
      const projectId = text(args.projectId);
      if (!PROJECT_ID_RE.test(projectId)) throw new ProjectError(PROJECT_ERRORS.invalid, 'project_activity names the project id', { field: 'projectId' });
      // A relay asks about its own projects only.
      if (text(args.homeRelayId) !== text(relayId)) {
        throw new ProjectError(PROJECT_ERRORS.ownerOnly, 'a relay asks only about the projects it keeps', { field: 'homeRelayId' });
      }
      // The project moved to the asking relay from `movedFrom`: what this
      // relay keeps under the old home follows first, when that relay is
      // the new home (project-usage-move.mjs); the answer says how it went.
      const moved = text(args.movedFrom) && repoint ? await repoint.answer({ relayId: text(relayId), projectId, movedFrom: text(args.movedFrom) }) : null;
      const groupCall = readActivityGroups(args);
      // The caller's own mirror rows only (relayId is the caller's key).
      const { groupIds, extra } = healActivityGroups(parts, text(relayId), projectId, groupCall, { logger });
      const filed = parts.filings().ofProject({ homeRelayId: relayId, projectId, withActivity: true, ...(groupIds.length ? { groupIds } : {}) });
      // The claimers the home named: this relay's sessions, linked here or not.
      const asked = claimerIds(args.claimers);
      let claimers = [];
      try {
        claimers = asked.length ? parts.filings().claimActivity?.(asked) || [] : [];
      } catch {
        claimers = [];
      }
      let usage = null;
      try {
        usage = parts.usage?.()?.peerAnswer({ homeRelayId: relayId, projectId }) || null;
      } catch {
        usage = null;
      }
      // Every unchecked link toward the asking relay, also under a project id
      // it did not ask about: a wrong id is one it never asks for.
      let usageLinks = [];
      try {
        usageLinks = uncheckedUsageLinks(parts.database?.(), { homeRelayId: text(relayId) });
      } catch {
        usageLinks = [];
      }
      return { projectId, ...cleanActivity({ ...filed, claimers, usage, ...extra, usageLinks }), ...(moved ? { repoint: moved } : {}) };
    },
  };
}

/**
 * The home side. `registry` lists the paired relays, `client` asks them;
 * `selfRelayId()` this relay's id; `usage()` keeps their usage answers
 * (project-usage.mjs); `groupLinks` the project's attached groups and the
 * detach of missing ones (project-group-activity.mjs createHomeGroupView;
 * without it every relay gets the call without groups); `claims(projectId)`
 * the claims of its in-progress slices (inProgressClaims), whose claimers
 * each relay is asked about.
 */
export function createProjectActivityGather({
  registry,
  client,
  selfRelayId,
  usage = () => null,
  groupLinks = null,
  movedFrom = () => null,
  claims = () => [],
  now = () => Date.now(),
  timeoutMs = PROJECT_ACTIVITY_TIMEOUT_MS,
  concurrency = PROJECT_ACTIVITY_CONCURRENCY,
  askEveryMs = PROJECT_ACTIVITY_ASK_EVERY_MS,
} = {}) {
  // `${projectId} ${relayId}` → { at, sessions, cards, usage }: the last answer.
  const kept = new Map();
  // projectId → when its paired relays were last asked.
  const asked = new Map();
  // projectId → the asking under way: a second page of the project (another
  // tab) waits for its answers rather than showing none.
  const running = new Map();
  // `${projectId} ${relayId}` → { reachable: false, error }: its last asking
  // failed (cleared when it answers). The usage read gives it with the kept
  // answer, so its lines can say the relay is asleep.
  const failed = new Map();

  function remember(map, key, value) {
    map.delete(key);
    map.set(key, value);
    while (map.size > PROJECT_ACTIVITY_KEPT_MAX) map.delete(map.keys().next().value);
  }

  function entryOf(relay) {
    return { id: text(relay?.id), relayId: text(relay?.relayId) || null, name: text(relay?.name) || text(relay?.id), url: text(relay?.url) || null, self: false };
  }

  const relayKey = peerKey;
  const store = () => {
    try { return (typeof usage === 'function' ? usage() : usage) || null; } catch { return null; }
  };

  // The usage last known of a relay: its last answer here, else the one kept
  // in the database (from before a restart). `usageMissing`: it answered
  // without usage (an older OAR).
  function usageOf(projectId, relay, last) {
    if (last && !last.usageHeld) return last.usage ? { usage: last.usage, usageAt: new Date(last.at).toISOString() } : { usage: null, usageAt: null, usageMissing: true };
    const stored = store()?.keptPeers(projectId).find((entry) => entry.relayId === relayKey(relay)) || null;
    return { usage: stored ? stored.usage : null, usageAt: stored ? stored.at : null };
  }

  function fromKept(projectId, relay, extra = {}) {
    const last = kept.get(`${projectId} ${relayKey(relay)}`);
    const shown = last && now() - last.at <= PROJECT_ACTIVITY_STALE_HIDE_MS ? last : null;
    return {
      ...entryOf(relay),
      reachable: true,
      seenAt: last ? new Date(last.at).toISOString() : null,
      ...(last && !shown ? { stale: true } : {}),
      sessions: shown ? shown.sessions : [],
      cards: shown ? shown.cards : [],
      ...(shown?.groupNames ? { groupNames: shown.groupNames } : {}),
      ...(shown?.usageLinks ? { usageLinks: shown.usageLinks } : {}),
      ...(shown?.claimers ? { claimers: shown.claimers } : {}),
      ...usageOf(projectId, relay, last),
      ...extra,
    };
  }

  function groupViewOf(projectId) {
    try {
      return groupLinks?.of?.(projectId) || null;
    } catch {
      return null;
    }
  }

  // The group part of the call; a relay below level 5 gets the call as before.
  async function ask(projectId, relay, view = null, claimed = []) {
    const groups = activityGroupsFor(view, relay);
    const claimers = claimed.filter((claim) => claim.relayId && claim.relayId === relayKey(relay)).map((claim) => claim.conversationId);
    return withGroupNote(await askOnce(projectId, relay, groups, claimers), groups);
  }

  function claimsOf(projectId) {
    try {
      const out = claims(projectId);
      return Array.isArray(out) ? out : [];
    } catch {
      return [];
    }
  }

  function withGroupNote(row, groups) {
    return groups.note && !row.note ? { ...row, note: groups.note } : row;
  }

  // A relay answered groups it does not have: detached here, those of the
  // ones named only, and not when it could not read its groups.
  function noteMissing(projectId, relay, groups, answer) {
    if (!groups.args || answer.groupsUnknown || !answer.missingGroups?.length) return;
    const named = answer.missingGroups.filter((id) => groups.named.includes(id));
    if (!named.length) return;
    try { groupLinks?.missing?.(projectId, relay, named); } catch {}
  }

  function offline(relay) {
    const state = text(relay?.lastStatus).toLowerCase();
    return UNREACHABLE_STATES.has(state) ? { reachable: false, error: clip(relay?.lastError, ERROR_MAX) || state } : null;
  }

  async function askOnce(projectId, relay, groups, claimers = []) {
    const key = `${projectId} ${relayKey(relay)}`;
    const row = await askRelay(projectId, relay, groups, claimers);
    if (row.reachable === false) remember(failed, key, { reachable: false, error: row.error });
    else failed.delete(key);
    return row;
  }

  async function askRelay(projectId, relay, groups, claimers) {
    const down = offline(relay);
    if (down) return fromKept(projectId, relay, down);
    // Added one way: that relay answers only a relay it lists.
    if (relay?.peerTokenState === 'unlisted') {
      return fromKept(projectId, relay, { note: `Added one way: to see its sessions here, ${remoteRelayOneWayAdvice(entryOf(relay).name)}.` });
    }
    let origin = null;
    try {
      origin = text(movedFrom(projectId)) || null;
    } catch {
      origin = null;
    }
    // The old home itself has nothing to repoint: its move's commit does that.
    const from = origin && origin !== relayKey(relay) ? origin : null;
    try {
      const body = await client.request(relay, 'POST', REMOTE_RELAY_PROJECT_PEER_PATHS[PROJECT_ACTIVITY_ACTION], {
        body: { args: { projectId, homeRelayId: selfRelayId(), ...(from ? { movedFrom: from } : {}), ...(claimers.length ? { claimers: claimerIds(claimers) } : {}), ...(groups.args || {}) } },
        timeoutMs,
      });
      const { missingGroups: _missing, groupsUnknown: _unknown, ...cleaned } = cleanActivity(body);
      const answer = { at: now(), ...cleaned };
      // A relay that has not followed the project's move yet: the usage the
      // move carried over stays, instead of its partial answer.
      if (holdsCarried({ movedFrom: origin, repoint: from ? body?.repoint : null, usage: answer.usage })) {
        delete answer.usage;
        answer.usageHeld = true;
      }
      noteMissing(projectId, relay, groups, { missingGroups: _missing, groupsUnknown: _unknown });
      remember(kept, `${projectId} ${relayKey(relay)}`, answer);
      if (answer.usage) store()?.keepPeer(projectId, relayKey(relay), answer.usage, answer.at);
      return fromKept(projectId, relay);
    } catch (error) {
      if (isMissingRemoteRoute(error)) return fromKept(projectId, relay, { error: TOO_OLD });
      const code = text(error?.code) || text(error?.remoteBody?.code);
      const message = code === REMOTE_RELAY_ERROR_CODES.inboundDisabled
        ? 'it takes no calls from other relays now'
        : clip(error?.message || String(error), ERROR_MAX);
      return fromKept(projectId, relay, { reachable: false, error: message });
    }
  }

  async function pool(items, run) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        out[index] = await run(items[index]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    return out;
  }

  /**
   * Each paired relay's part of a project's page. `ask`: the page opened or
   * was refreshed by hand: the relays are asked, unless they were less than
   * `askEveryMs` ago; otherwise (a live refresh) none is asked and the kept
   * answers are given. `keptOnly`: the kept answers at once, even while an
   * asking is under way (a paired relay's owner page never waits on them).
   * `lastState`: a kept answer says whether the relay is offline now or its
   * last asking failed (the usage read; a live refresh leaves it out).
   */
  async function gather(projectId, { ask: wantAsk = false, keptOnly = false, lastState = false } = {}) {
    const pending = keptOnly ? null : running.get(projectId);
    if (pending) return pending;
    let relays = [];
    let listed = false;
    try {
      relays = client && registry?.list ? ((await registry.list()) || []) : [];
      listed = !!(client && registry?.list);
    } catch {
      relays = [];
    }
    // A gather started in the same tick may have begun asking meanwhile.
    const started = keptOnly ? null : running.get(projectId);
    if (started) return started;
    const last = asked.get(projectId);
    const due = !keptOnly && wantAsk && (last == null || now() - last >= askEveryMs);
    if (!due) {
      const view = relays.length ? groupViewOf(projectId) : null;
      const stateOf = (relay) => (lastState ? offline(relay) || failed.get(`${projectId} ${relayKey(relay)}`) || {} : {});
      return relays.map((relay) => withGroupNote(fromKept(projectId, relay, stateOf(relay)), activityGroupsFor(view, relay)));
    }
    remember(asked, projectId, now());
    // A relay no longer paired keeps its last usage, marked unpaired.
    if (listed) {
      try { store()?.markPeers(projectId, relays.map(relayKey)); } catch {}
    }
    const view = groupViewOf(projectId);
    const claimed = relays.length ? claimsOf(projectId) : [];
    const run = pool(relays, (relay) => ask(projectId, relay, view, claimed)).finally(() => running.delete(projectId));
    running.set(projectId, run);
    return run;
  }

  return { gather, keptSize: () => kept.size };
}

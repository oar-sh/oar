// A project's page (in the Projects view's place): what it shows, from
// GET /api/projects/:projectId, without the page. project-page-ui.js loads
// and wires it.
//
// Five blocks, in this order: the milestones and their slices (the current
// milestone open), what waits on the owner, the sessions that carry the
// project, the tokens and cost its turns used (this relay's and each paired
// relay's share), and the changes since the last visit. Every name, title, note and
// card line is a person's or an agent's text, some from paired relays: it
// goes into the page through textContent only, never as HTML. A paired
// relay's card or session opens on that relay ("Open there"); nothing of a
// paired relay is answered here.
//
// The last visit is kept in this browser (localStorage, per relay and
// project): the highest change number seen. So are the slices unfolded by
// hand (every slice starts folded to its head and owner line) and the page
// funnel's choice of milestones (all, unfinished or finished), and each
// milestone funnel's choice of slice states, all until made. The funnels'
// searches are the page's only, never kept.

import { buildVerificationItem, formatInboxAge, inboxSessionUrl } from './inbox-view.mjs';
import { formatPausedUntil, openThereUrl, progressView, projectStateText } from './projects-view.mjs';
import { projectImportState, projectImportStateNote } from './project-import-view.mjs';
import { RELEASES_CSS, releaseNesting, singlesFoldId } from './project-page-releases.mjs';
import { markReleaseDrag } from './project-release-order.mjs';
import { CONTRIBUTORS_CSS, contributorModel, contributorsNode, isVerifying, shownContributors } from './project-page-contributors.mjs';
import { ACTIVE_MARK, DONE_MARK, LIVE_CSS, RUNNING_MARK, VERIFYING_MARK, activitySlot, agentsActiveNode, liveModel, liveNode, liveWhere } from './project-page-live.mjs';

export const PROJECT_PAGE_BLOCKS = Object.freeze(['milestones', 'waiting', 'running', 'usage', 'changes']);
export const LAST_SEEN_PREFIX = 'oar.projectPage.seen.';
// Projects whose last visit is kept; the oldest visits go first.
export const LAST_SEEN_MAX = 200;
// Pages of older changes read at most to reach the last visit.
export const SINCE_VISIT_PAGES_MAX = 5;
export const SLICE_FOLDS_PREFIX = 'oar.projectPage.unfolded.';
// Projects whose unfolded slices are kept; the least recently changed go first.
export const SLICE_FOLDS_MAX = 200;
export const MILESTONE_FOLDS_PREFIX = 'oar.projectPage.milestones.';
// Projects whose milestones opened or closed by hand are kept; the least recently changed go first.
export const MILESTONE_FOLDS_MAX = 200;
// The page funnel's choice; the name is from when it was a Hide finished toggle.
export const HIDE_FINISHED_PREFIX = 'oar.projectPage.hideFinished.';
// Projects whose funnel shows unfinished or finished milestones only; the least recently changed go first.
export const HIDE_FINISHED_MAX = 200;
// What the page funnel shows: every milestone, the open and parked ones, or the closed ones.
export const PAGE_FILTER_MODES = Object.freeze(['all', 'unfinished', 'finished']);

const SLICE_STATE_TEXT = Object.freeze({
  planned: 'Planned',
  ready: 'Ready',
  in_progress: 'In progress',
  implemented: 'Implemented',
  verified: 'Verified',
  dropped: 'Dropped',
});
// The states a milestone's funnel offers, in this order.
export const SLICE_STATES = Object.freeze(Object.keys(SLICE_STATE_TEXT));
// A milestone's funnel's choice of states, per relay and project.
export const SLICE_STATES_PREFIX = 'oar.projectPage.sliceStates.';
// Projects whose milestones show fewer than every state; the least recently changed go first.
export const SLICE_STATES_MAX = 200;
// The face of the milestone's and the slice's menu buttons.
export const MENU_MARK = '⋮';
export const NO_SLICE_MATCHES_TEXT = 'No slice matches';
const CHECK_TEXT = Object.freeze({
  ok: 'on the target branch',
  not_on_target: 'not on the target branch',
  missing: 'not found in the checkout',
  pending: 'not checked yet',
});
const WHO_TEXT = Object.freeze({ owner: 'You', home_agent: 'An agent here', paired_agent: 'An agent on a paired relay' });
// The owner writing from a paired relay's page: "You, from <relay>".
function whoText(entry) {
  const who = WHO_TEXT[entry?.who] || 'Someone';
  if (entry?.who !== 'owner' || !toText(entry.via)) return who;
  return `${who}, from ${toText(entry.viaRelayName) || 'a paired relay'}`;
}
const CARD_KIND_TEXT = Object.freeze({ ask: 'Ask', question: 'Question', board: 'Plan board', plan: 'Plan board' });
const READ_ONLY_TEXT = Object.freeze({
  draft: 'A draft: a proposal, read-only here until it is made active.',
  archived: 'Archived: read-only.',
  moving: 'Moving to another relay: read-only until it is there.',
  home_offline: 'Its home relay is offline: shown as it was, read-only.',
});
const EDITED_FIELDS = Object.freeze({
  key: 'key', title: 'title', goal: 'goal', name: 'name', notes: 'notes', specRef: 'spec', dependsOn: 'dependencies',
  ownerVerifies: 'owner verifies', state: 'state', pausedUntil: 'pause', pauseNote: 'pause', rules: 'rules',
  repo: 'repository', staleDays: 'stale days', archived: 'archive',
});

function toText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function seqOf(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function shortId(id) {
  const text = toText(id);
  return text.length > 8 ? text.slice(0, 8) : text;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// ─── The last visit ─────────────────────────────────────────────────────────

function lastSeenKey(relayId, projectId) {
  return `${LAST_SEEN_PREFIX}${toText(relayId) || 'self'}.${toText(projectId)}`;
}

function readEntry(storage, key) {
  try {
    const value = JSON.parse(storage.getItem(key) || 'null');
    return seqOf(value?.seq) ? { seq: value.seq, at: Number(value.at) || 0 } : null;
  } catch {
    return null;
  }
}

/** The highest change number seen of a project in this browser, or null. */
export function readLastSeen(storage, relayId, projectId) {
  if (!storage || !toText(projectId)) return null;
  return readEntry(storage, lastSeenKey(relayId, projectId))?.seq ?? null;
}

/**
 * Keeps `seq` as the project's last seen change when it is higher than the
 * kept one, and drops the oldest visits past LAST_SEEN_MAX projects.
 */
export function writeLastSeen(storage, relayId, projectId, seq, now = Date.now()) {
  if (!storage || !toText(projectId) || !seqOf(seq)) return;
  const key = lastSeenKey(relayId, projectId);
  const kept = readEntry(storage, key);
  try {
    storage.setItem(key, JSON.stringify({ seq: Math.max(seq, kept?.seq || 0), at: now }));
    const visits = [];
    for (let i = 0; i < storage.length; i += 1) {
      const name = storage.key(i);
      if (name && name.startsWith(LAST_SEEN_PREFIX)) visits.push({ name, at: readEntry(storage, name)?.at || 0 });
    }
    visits.sort((a, b) => a.at - b.at);
    for (const visit of visits.slice(0, Math.max(0, visits.length - LAST_SEEN_MAX))) storage.removeItem(visit.name);
  } catch {}
}

// ─── The slices unfolded by hand ────────────────────────────────────────────

function sliceFoldsKey(relayId, projectId) {
  return `${SLICE_FOLDS_PREFIX}${toText(relayId) || 'self'}.${toText(projectId)}`;
}

function readFoldsEntry(storage, key) {
  try {
    const value = JSON.parse(storage.getItem(key) || 'null');
    if (!isPlainObject(value)) return null;
    return { open: [...new Set(list(value.open).filter((id) => typeof id === 'string' && id))], at: Number(value.at) || 0 };
  } catch {
    return null;
  }
}

// Keeps `value` under `key` (null: the entry goes), and drops the least
// recently changed projects under `prefix` past `max`. Storage that throws
// keeps nothing.
function keepEntry(storage, key, value, prefix, max) {
  try {
    if (!value) {
      storage.removeItem(key);
      return;
    }
    storage.setItem(key, JSON.stringify(value));
    const entries = [];
    for (let i = 0; i < storage.length; i += 1) {
      const name = storage.key(i);
      if (name && name.startsWith(prefix)) entries.push({ name, at: readFoldsEntry(storage, name)?.at || 0 });
    }
    entries.sort((a, b) => a.at - b.at);
    for (const entry of entries.slice(0, Math.max(0, entries.length - max))) storage.removeItem(entry.name);
  } catch {}
}

function keepFolds(storage, key, open, now) {
  keepEntry(storage, key, open.length ? { open, at: now } : null, SLICE_FOLDS_PREFIX, SLICE_FOLDS_MAX);
}

/** The ids of a project's slices unfolded by hand in this browser; every other slice is folded. */
export function readUnfoldedSlices(storage, relayId, projectId) {
  if (!storage || !toText(projectId)) return new Set();
  return new Set(readFoldsEntry(storage, sliceFoldsKey(relayId, projectId))?.open || []);
}

/** Keeps a slice unfolded (`unfolded` true) or folded again by hand. */
export function writeSliceUnfolded(storage, relayId, projectId, sliceId, unfolded, now = Date.now()) {
  const id = toText(sliceId);
  if (!storage || !toText(projectId) || !id) return;
  const key = sliceFoldsKey(relayId, projectId);
  const open = (readFoldsEntry(storage, key)?.open || []).filter((kept) => kept !== id);
  if (unfolded) open.push(id);
  keepFolds(storage, key, open, now);
}

/** Keeps several slices unfolded (`unfolded` true) or folded at once, in one write. */
export function writeSlicesUnfolded(storage, relayId, projectId, sliceIds, unfolded, now = Date.now()) {
  const ids = new Set([...sliceIds].map(toText).filter(Boolean));
  if (!storage || !toText(projectId) || !ids.size) return;
  const key = sliceFoldsKey(relayId, projectId);
  const open = (readFoldsEntry(storage, key)?.open || []).filter((kept) => !ids.has(kept));
  if (unfolded) open.push(...ids);
  keepFolds(storage, key, open, now);
}

/** Drops the kept slices that are no longer in `sliceIds` (all of the project's slices). */
export function pruneUnfoldedSlices(storage, relayId, projectId, sliceIds) {
  if (!storage || !toText(projectId)) return;
  const key = sliceFoldsKey(relayId, projectId);
  const entry = readFoldsEntry(storage, key);
  if (!entry) return;
  const known = new Set([...sliceIds].map(toText).filter(Boolean));
  const open = entry.open.filter((id) => known.has(id));
  if (open.length !== entry.open.length) keepFolds(storage, key, open, entry.at);
}

// ─── The milestones opened or closed by hand ────────────────────────────────

function milestoneFoldsKey(relayId, projectId) {
  return `${MILESTONE_FOLDS_PREFIX}${toText(relayId) || 'self'}.${toText(projectId)}`;
}

const idList = (value) => list(value).filter((id) => typeof id === 'string' && id);

// { open, closed, at }: an id in both lists counts as open.
function readMilestonesEntry(storage, key) {
  try {
    const value = JSON.parse(storage.getItem(key) || 'null');
    if (!isPlainObject(value)) return null;
    const open = [...new Set(idList(value.open))];
    const closed = [...new Set(idList(value.closed))].filter((id) => !open.includes(id));
    return { open, closed, at: Number(value.at) || 0 };
  } catch {
    return null;
  }
}

function keepMilestones(storage, key, { open, closed }, now) {
  const value = open.length || closed.length ? { open, closed, at: now } : null;
  keepEntry(storage, key, value, MILESTONE_FOLDS_PREFIX, MILESTONE_FOLDS_MAX);
}

/**
 * A project's milestones opened (true) or closed (false) by hand in this
 * browser, by id; the others keep the page's default.
 */
export function readMilestoneFolds(storage, relayId, projectId) {
  if (!storage || !toText(projectId)) return new Map();
  const entry = readMilestonesEntry(storage, milestoneFoldsKey(relayId, projectId));
  return new Map([...(entry?.closed || []).map((id) => [id, false]), ...(entry?.open || []).map((id) => [id, true])]);
}

/** Keeps a milestone opened (`open` true) or closed by hand. */
export function writeMilestoneFold(storage, relayId, projectId, milestoneId, open, now = Date.now()) {
  const id = toText(milestoneId);
  if (!storage || !toText(projectId) || !id) return;
  const key = milestoneFoldsKey(relayId, projectId);
  const entry = readMilestonesEntry(storage, key);
  const others = (ids) => (ids || []).filter((kept) => kept !== id);
  const next = { open: others(entry?.open), closed: others(entry?.closed) };
  next[open ? 'open' : 'closed'].push(id);
  keepMilestones(storage, key, next, now);
}

/** Drops the kept milestones that are no longer in `milestoneIds` (all of the project's milestones). */
export function pruneMilestoneFolds(storage, relayId, projectId, milestoneIds) {
  if (!storage || !toText(projectId)) return;
  const key = milestoneFoldsKey(relayId, projectId);
  const entry = readMilestonesEntry(storage, key);
  if (!entry) return;
  const known = new Set([...milestoneIds].map(toText).filter(Boolean));
  const next = { open: entry.open.filter((id) => known.has(id)), closed: entry.closed.filter((id) => known.has(id)) };
  if (next.open.length + next.closed.length !== entry.open.length + entry.closed.length) keepMilestones(storage, key, next, entry.at);
}

// ─── The page funnel's milestones ───────────────────────────────────────────

function filterModeKey(relayId, projectId) {
  return `${HIDE_FINISHED_PREFIX}${toText(relayId) || 'self'}.${toText(projectId)}`;
}

const modeOf = (mode) => (PAGE_FILTER_MODES.includes(mode) ? mode : 'all');

// { mode, at } for unfinished or finished. An entry from the Hide finished
// toggle ({ on: true }) reads as unfinished: the same milestones it hid.
function readModeEntry(storage, key) {
  try {
    const value = JSON.parse(storage.getItem(key) || 'null');
    if (!isPlainObject(value)) return null;
    const mode = value.on === true ? 'unfinished' : modeOf(value.mode);
    return mode === 'all' ? null : { mode, at: Number(value.at) || 0 };
  } catch {
    return null;
  }
}

/** Which milestones the page funnel shows in this browser: 'all' unless chosen (PAGE_FILTER_MODES). */
export function readFilterMode(storage, relayId, projectId) {
  if (!storage || !toText(projectId)) return 'all';
  return readModeEntry(storage, filterModeKey(relayId, projectId))?.mode || 'all';
}

/** Keeps the page funnel's choice; 'all' (or anything unknown) drops the entry. */
export function writeFilterMode(storage, relayId, projectId, mode, now = Date.now()) {
  if (!storage || !toText(projectId)) return;
  const kept = modeOf(mode);
  keepEntry(storage, filterModeKey(relayId, projectId), kept === 'all' ? null : { mode: kept, at: now }, HIDE_FINISHED_PREFIX, HIDE_FINISHED_MAX);
}

// ─── A milestone's funnel: the slice states it shows ────────────────────────

function sliceStatesKey(relayId, projectId) {
  return `${SLICE_STATES_PREFIX}${toText(relayId) || 'self'}.${toText(projectId)}`;
}

// The states chosen, in SLICE_STATES order; null for every state (or no list).
function statesOf(states) {
  if (!Array.isArray(states)) return null;
  const chosen = SLICE_STATES.filter((state) => states.includes(state));
  return chosen.length === SLICE_STATES.length ? null : chosen;
}

// { milestones: Map id → states, at }: only milestones that show fewer than every state.
function readStatesEntry(storage, key) {
  try {
    const value = JSON.parse(storage.getItem(key) || 'null');
    if (!isPlainObject(value) || !isPlainObject(value.milestones)) return null;
    const milestones = new Map();
    for (const [id, states] of Object.entries(value.milestones)) {
      const chosen = statesOf(states);
      if (id && chosen) milestones.set(id, chosen);
    }
    return { milestones, at: Number(value.at) || 0 };
  } catch {
    return null;
  }
}

function keepStates(storage, key, milestones, now) {
  const value = milestones.size ? { milestones: Object.fromEntries(milestones), at: now } : null;
  keepEntry(storage, key, value, SLICE_STATES_PREFIX, SLICE_STATES_MAX);
}

/** The slice states each milestone's funnel shows in this browser, by milestone id; a milestone not in it shows every state. */
export function readSliceStateFilters(storage, relayId, projectId) {
  if (!storage || !toText(projectId)) return new Map();
  return readStatesEntry(storage, sliceStatesKey(relayId, projectId))?.milestones || new Map();
}

/** Keeps the states a milestone's funnel shows; every state (or null) drops the milestone's entry. */
export function writeSliceStateFilter(storage, relayId, projectId, milestoneId, states, now = Date.now()) {
  const id = toText(milestoneId);
  if (!storage || !toText(projectId) || !id) return;
  const key = sliceStatesKey(relayId, projectId);
  const milestones = readStatesEntry(storage, key)?.milestones || new Map();
  const chosen = statesOf(states);
  if (chosen) milestones.set(id, chosen);
  else milestones.delete(id);
  keepStates(storage, key, milestones, now);
}

/** Drops the kept milestones that are no longer in `milestoneIds` (all of the project's milestones). */
export function pruneSliceStateFilters(storage, relayId, projectId, milestoneIds) {
  if (!storage || !toText(projectId)) return;
  const key = sliceStatesKey(relayId, projectId);
  const entry = readStatesEntry(storage, key);
  if (!entry) return;
  const known = new Set([...milestoneIds].map(toText).filter(Boolean));
  const kept = new Map([...entry.milestones].filter(([id]) => known.has(id)));
  if (kept.size !== entry.milestones.size) keepStates(storage, key, kept, entry.at);
}

/** The id of the milestone that holds a slice (by its id or key) in the page's answer, or ''. */
export function milestoneOfSlice(page, slice) {
  const wanted = toText(slice);
  if (!wanted) return '';
  const milestones = list(obj(page).milestones);
  const holding = (field) => milestones.find((milestone) => list(milestone?.slices).some((item) => toText(item?.[field]) === wanted));
  return toText((holding('id') || holding('key'))?.id);
}

// ─── A page opened by the project's key ─────────────────────────────────────

/**
 * Moves what this browser keeps of a project under `fromId` (the key a link
 * opened its page by) to `toId` (its prj_ id, which the page keeps it under
 * once loaded), merged with what is kept there, and drops the `fromId`
 * entries; per relay, like every entry. A key never names another project's
 * id: the relay refuses a key that starts with prj_, and every id does.
 *
 * The merge: a milestone opened in one entry and closed in the other keeps
 * the `toId` entry's choice; the slices unfolded in either stay unfolded
 * (only unfolded ones are kept, so the two cannot disagree); the funnel's
 * choice of the `toId` entry stays, else the key's moves over, and so does
 * each milestone funnel's choice of slice states; of the last
 * visits the later one counts, the higher change number. Each merged entry
 * keeps the later of the two times and goes through the same caps as any
 * write; the page's load then drops the milestones and slices gone from the
 * project. The `fromId` entry goes first, so the merge never counts one more
 * project against a cap. Storage that throws keeps what it has.
 *
 * `newestSeq`, when given, is the newest change the page's answer has: the
 * key's last visit counts at most up to it, since a key reused by another
 * project may have kept a higher one.
 */
export function moveProjectEntries(storage, relayId, fromId, toId, newestSeq = null) {
  const from = toText(fromId);
  const to = toText(toId);
  if (!storage || !from || !to || from === to) return;
  const take = (key, read) => {
    const entry = read(storage, key);
    if (!entry) return null;
    try {
      storage.removeItem(key);
      return entry;
    } catch {
      return null;
    }
  };

  const milestones = take(milestoneFoldsKey(relayId, from), readMilestonesEntry);
  if (milestones) {
    const key = milestoneFoldsKey(relayId, to);
    const kept = readMilestonesEntry(storage, key) || { open: [], closed: [], at: 0 };
    const known = new Set([...kept.open, ...kept.closed]);
    const next = {
      open: [...kept.open, ...milestones.open.filter((id) => !known.has(id))],
      closed: [...kept.closed, ...milestones.closed.filter((id) => !known.has(id))],
    };
    keepMilestones(storage, key, next, Math.max(kept.at, milestones.at));
  }

  const slices = take(sliceFoldsKey(relayId, from), readFoldsEntry);
  if (slices) {
    const key = sliceFoldsKey(relayId, to);
    const kept = readFoldsEntry(storage, key) || { open: [], at: 0 };
    keepFolds(storage, key, [...new Set([...kept.open, ...slices.open])], Math.max(kept.at, slices.at));
  }

  const mode = take(filterModeKey(relayId, from), readModeEntry);
  if (mode && !readModeEntry(storage, filterModeKey(relayId, to))) writeFilterMode(storage, relayId, to, mode.mode, mode.at);

  const states = take(sliceStatesKey(relayId, from), readStatesEntry);
  if (states) {
    const key = sliceStatesKey(relayId, to);
    const kept = readStatesEntry(storage, key) || { milestones: new Map(), at: 0 };
    keepStates(storage, key, new Map([...states.milestones, ...kept.milestones]), Math.max(kept.at, states.at));
  }

  const seen = take(lastSeenKey(relayId, from), readEntry);
  if (seen) {
    const newest = seqOf(newestSeq);
    writeLastSeen(storage, relayId, to, newest ? Math.min(seen.seq, newest) : seen.seq, Math.max(readEntry(storage, lastSeenKey(relayId, to))?.at || 0, seen.at));
  }
}

// ─── The model ──────────────────────────────────────────────────────────────

// An ok check of a commit that later drifted (project-drift-watch.mjs) says
// when it held.
function checkText(check, { drifted = false } = {}) {
  const result = toText(check?.result);
  if (!result) return '';
  const words = toText(check?.evidence) || CHECK_TEXT[result] || result;
  return `Commit check: ${words}${drifted && result === 'ok' ? ' when verified' : ''}`;
}

function linkModel(link) {
  const kind = toText(link?.kind);
  const label = toText(link?.title) || toText(link?.ref);
  const href = ['url', 'pr'].includes(kind) ? openThereUrl(link?.ref) : '';
  return { id: Number.isSafeInteger(link?.id) && link.id > 0 ? link.id : null, kind, text: `${kind || 'link'}: ${label}`, href };
}

function ownerModel(claimed) {
  const owner = obj(claimed);
  const id = toText(owner.conversationId);
  if (!id) return null;
  if (owner.local === true) return { text: toText(owner.title) || 'Untitled session', sessionId: id };
  return { text: `${toText(owner.relayName) || 'another relay'} · ${shortId(id)}`, sessionId: '' };
}

/** The session that holds a slice's claim, as its owner line names it ('' when none does). */
export function claimHolderText(claimed) {
  return ownerModel(claimed)?.text || '';
}

function sliceModel(slice, { links, readOnly, working, workingSessions = [], roots = new Map(), can = () => !readOnly, projectBranch = '', releaseKeys = new Map(), where = undefined }) {
  const targetBranch = toText(slice?.targetBranch);
  const verified = obj(slice?.verified);
  const isVerified = slice?.state === 'verified';
  const check = isVerified ? obj(verified.check) : {};
  const checkResult = toText(check.result) || (isVerified ? toText(slice?.commitCheck) : '');
  return {
    id: toText(slice?.id),
    key: toText(slice?.key),
    title: toText(slice?.title),
    state: toText(slice?.state),
    stateText: SLICE_STATE_TEXT[slice?.state] || 'Unknown',
    // In progress, and a session that carries it works now (on any relay).
    active: slice?.state === 'in_progress' && (working.has(`id:${toText(slice?.id)}`) || working.has(`key:${toText(slice?.key)}`)),
    verifying: isVerifying(slice, workingSessions, roots),
    owner: ownerModel(slice?.claimed),
    // Hidden when it only repeats the owner session (shownContributors).
    contributors: shownContributors(slice, roots).map(contributorModel),
    live: liveModel(slice?.activity, where),
    awaitingOwner: slice?.awaitingOwner === true,
    merged: mergedModel(slice?.merged),
    // The release group it counts in (its own, else its milestone's): its key on a chip.
    releaseGroupId: toText(slice?.releaseGroupId),
    releaseKey: releaseKeys.get(toText(slice?.releaseGroupId)) || '',
    // The slice's own target branch, shown only where it differs from the project's.
    targetBranch: targetBranch && targetBranch !== projectBranch ? targetBranch : '',
    commit: isVerified ? toText(verified.commit) : '',
    note: isVerified ? toText(verified.note) : '',
    checkResult: checkResult && checkResult !== 'none' ? checkResult : '',
    checkText: checkResult && checkResult !== 'none' ? checkText({ ...check, result: checkResult }, { drifted: isVerified && !!verified.drift }) : '',
    // A pending check (on a verified slice, or one waiting on the owner).
    checkAgain: can('slice.check_again') && slice?.commitCheck === 'pending',
    // The owner's Reopen of a verified slice, at the version shown.
    reopen: can('slice.reopen') && isVerified,
    // Move to milestone…: set by pageModel, which sees the other milestones.
    move: false,
    // The owner's ⋮ menu (sliceMenuItems): Edit, Reopen, Move, Release claim, Drop, Restore.
    menu: can('slice.change') && !!toText(slice?.id),
    // Left out of the view by the page's search, or by its milestone's funnel (set by pageModel).
    hidden: false,
    filtered: false,
    version: Number.isSafeInteger(slice?.version) ? slice.version : null,
    links: links.filter((link) => toText(link?.sliceId) === toText(slice?.id)).map(linkModel),
    // The relay's warnings on this slice (project-warnings.mjs).
    warnings: list(slice?.warnings).map((warning) => toText(warning?.text)).filter(Boolean),
    // Each warning with its kind and whether the owner may dismiss it here.
    warningItems: list(slice?.warnings).filter((warning) => toText(warning?.text)).map((warning) => ({
      text: toText(warning.text),
      kind: toText(warning.kind),
      dismiss: can('slice.warning_dismiss') && DISMISSABLE_KINDS.has(toText(warning.kind)),
    })),
    // The owner's dismissals on the slice's commit now (project-warning-dismiss.mjs).
    dismissed: list(slice?.dismissedWarnings).filter((item) => DISMISSABLE_KINDS.has(toText(item?.kind))).map((item) => ({
      kind: toText(item.kind),
      text: `${item.mode === 'confirmed' ? 'Confirmed' : 'Dismissed'} by the owner (${WARNING_KIND_TEXT[toText(item.kind)]})${toText(item.note) ? `: ${toText(item.note)}` : ''}`,
      undo: can('slice.warning_dismiss'),
    })),
    // What a folded slice must not hide: a failed commit check, or that it
    // waits on the owner. A pending check is the short normal state after a
    // booking; a failed one whose warnings the owner all dismissed is seen.
    foldWarning: [
      FAILED_CHECKS.has(checkResult) && !checkSeen(slice) ? `Commit check: ${CHECK_TEXT[checkResult]}` : '',
      slice?.awaitingOwner === true ? 'Waits on you' : '',
    ].filter(Boolean).join(' · '),
  };
}

const FAILED_CHECKS = new Set(['missing', 'not_on_target']);
// The commit-check warnings the owner may dismiss, and their names.
const DISMISSABLE_KINDS = new Set(['commit_check', 'commit_pending', 'commit_drift']);
const WARNING_KIND_TEXT = Object.freeze({ commit_check: 'commit check', commit_pending: 'commit check pending', commit_drift: 'commit drift' });
// The owner dismissed the slice's commit-check warnings and none is raised.
const checkSeen = (slice) => list(slice?.dismissedWarnings).some((item) => DISMISSABLE_KINDS.has(toText(item?.kind)))
  && !list(slice?.warnings).some((warning) => DISMISSABLE_KINDS.has(toText(warning?.kind)));

// A slice's merged mark: its commit on the target branch, checked (ok) or
// not yet (pending, or marked by the owner without a check).
function mergedModel(merged) {
  const mark = obj(merged);
  const commit = toText(mark.commit);
  if (!commit) return null;
  const result = toText(obj(mark.check).result);
  const branch = toText(mark.branch);
  const pending = result === 'pending';
  return {
    text: pending ? 'merged?' : 'merged',
    title: `${pending ? 'Marked merged, check pending' : 'Merged'}: ${commit.slice(0, 12)}${branch ? ` on ${branch}` : ''}`,
    pending,
  };
}

function relayLabel(relay) {
  return relay?.self ? '' : (toText(relay?.name) || 'Paired relay');
}

// A third relay on a paired relay's page: its counts only, as one line.
function countsNote(counts) {
  if (!isPlainObject(counts)) return '';
  const n = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
  const open = n(counts.cardsOpen);
  return `${n(counts.sessionsRunning)} running, ${open} ${open === 1 ? 'card' : 'cards'} open`;
}

// `homeUrl`: a paired relay's page, whose home's entry carries no address of its own.
// `selfNow`: this relay's clock, for its own rows (`now` may be the home's).
function activityModel(relays, { now, selfNow = now, homeUrl = '' }) {
  const sessions = [];
  const cards = [];
  const notes = [];
  for (const relay of list(relays)) {
    const self = relay?.self === true;
    const clock = self ? selfNow : now;
    const url = self ? '' : openThereUrl(relay?.url || (relay?.home === true ? homeUrl : ''));
    const from = { relayId: toText(relay?.id) || (self ? 'self' : ''), relayName: relayLabel(relay), self, url };
    const seen = !self && toText(relay?.seenAt) ? formatInboxAge(relay.seenAt, now) : '';
    const seenAgo = seen === 'just now' ? 'just now' : seen ? `${seen} ago` : '';
    // A relay that did not answer now: its rows as it said them last, greyed.
    const stale = !self && relay?.reachable === false;
    if (!self) {
      const problem = toText(relay?.error) || (relay?.reachable === false ? 'not reachable' : '');
      const note = toText(relay?.note) || countsNote(relay?.counts);
      // Its last answer is too old to show (project-activity.mjs): since when alone.
      if (relay?.stale === true) notes.push(`${from.relayName}: not reachable since ${seenAgo || 'long ago'}${problem && problem !== 'not reachable' ? ` (${problem})` : ''}.`);
      else if (problem) notes.push(`${from.relayName}: ${problem}${seenAgo ? `; shown as it was ${seenAgo}` : ''}.`);
      else if (note) notes.push(`${from.relayName}: ${note}`);
    }
    const groupNames = isPlainObject(relay?.groupNames) ? relay.groupNames : {};
    for (const session of list(relay?.sessions)) {
      const id = toText(session?.id);
      if (!id) continue;
      const at = toText(session?.lastActivityAt);
      const age = at ? formatInboxAge(at, clock) : '';
      const working = session?.working === true;
      // A session with no turn that waits on a background task names it.
      const waitingOn = working ? toText(session?.waitingOn) : '';
      // A session of an attached group: the group's name, where its relay gave it.
      const groupId = session?.via === 'group' ? toText(session?.groupId) : '';
      const groupName = groupId && Object.hasOwn(groupNames, groupId) ? toText(groupNames[groupId]) : '';
      sessions.push({
        ...from,
        id,
        title: toText(session?.title) || 'Untitled session',
        sliceId: toText(session?.sliceId),
        sliceKey: toText(session?.sliceKey),
        // The root of its compaction chain, where it is not the session itself.
        rootId: toText(session?.rootId) || id,
        working,
        stateText: working ? `${stale ? 'was working' : 'working'}${waitingOn ? `: waiting on ${waitingOn}` : ''}` : 'idle',
        lastText: age ? `last activity ${age === 'just now' ? 'just now' : `${age} ago`}` : '',
        ...(stale ? { stale: true, seenText: seenAgo ? `last seen ${seenAgo}` : '' } : {}),
        ...(groupName ? { groupName } : {}),
        openUrl: self ? '' : inboxSessionUrl(url, id),
      });
    }
    for (const card of list(relay?.cards)) {
      const id = toText(card?.id);
      if (!id) continue;
      const conversationId = toText(card?.conversationId);
      cards.push({
        ...from,
        id,
        kind: toText(card?.kind),
        kindText: CARD_KIND_TEXT[card?.kind] || 'Card',
        // This relay's own cards carry their line; a paired relay's never do.
        text: self ? toText(card?.title) : '',
        sliceKey: toText(card?.sliceKey),
        conversationId,
        age: toText(card?.filedAt) ? formatInboxAge(card.filedAt, clock) : '',
        openUrl: self ? '' : inboxSessionUrl(url, conversationId),
      });
    }
  }
  sessions.sort((a, b) => Number(b.working) - Number(a.working));
  return { sessions, cards, notes };
}

// ─── Usage ──────────────────────────────────────────────────────────────────

const MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
const USAGE_COLUMNS = Object.freeze([
  { id: 'turns', title: 'Turns' },
  { id: 'input', title: 'Input', tokens: true },
  { id: 'output', title: 'Output', tokens: true },
  { id: 'cache', title: 'Cache', tokens: true },
  { id: 'cost', title: 'Cost', cost: true },
]);
export const USAGE_GROK_NOTE = 'Grok costs count as an estimate: a run on an API key can\'t be told apart from one on the subscription.';
export const USAGE_GEMINI_PLAN_NOTE = 'Gemini plan costs count as an estimate, unconfirmed: OAR prices each turn at Gemini API prices; the plan is billed flat.';

function countOf(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function amountOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** A token count, short: 980, 12.5k, 3.4M; "—" when none was reported. */
export function usageTokenText(value) {
  const n = amountOf(value);
  if (n === null) return '—';
  const short = (x) => String(x >= 100 ? Math.round(x) : Math.round(x * 10) / 10);
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${short(n / 1e3)}k`;
  if (n < 1e9) return `${short(n / 1e6)}M`;
  return `${short(n / 1e9)}B`;
}

function moneyText(value) {
  return value > 0 && value < 0.01 ? 'under $0.01' : `$${value.toFixed(2)}`;
}

/** A cost cell: "$1.20", "$3.40 estimate", both, or "—" when no turn reported one. */
export function usageCostText(sums) {
  const parts = [];
  const paid = amountOf(sums?.costUsd);
  const estimate = amountOf(sums?.estimateUsd);
  if (paid !== null) parts.push(moneyText(paid));
  if (estimate !== null) parts.push(`${moneyText(estimate)} estimate`);
  return parts.length ? parts.join(' + ') : '—';
}

function costNoteText(sums) {
  const notes = [];
  const without = countOf(sums?.noCostTurns);
  if (without) notes.push(`${plural(without, 'turn', 'turns')} without a cost`);
  if (sums?.costIncomplete === true) notes.push('part of the cost not known');
  return notes.join(' · ');
}

function usageDayText(day, { year = false } = {}) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toText(day));
  if (!match || !MONTHS[Number(match[2]) - 1]) return '';
  return `${Number(match[3])} ${MONTHS[Number(match[2]) - 1]}${year ? ` ${match[1]}` : ''}`;
}

/** When a paired relay's usage was last known: "10:42" today, else "3 Dec, 10:42" (this browser's time). */
export function usageTimeText(value, now = Date.now()) {
  const date = new Date(toText(value));
  if (!toText(value) || Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const today = new Date(now);
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  return sameDay ? time : `${date.getDate()} ${MONTHS[date.getMonth()]}, ${time}`;
}

function usageCells(sums) {
  return {
    turns: String(countOf(sums?.turns)),
    input: usageTokenText(sums?.inputTokens),
    output: usageTokenText(sums?.outputTokens),
    cache: usageTokenText(sums?.cacheTokens),
    cost: usageCostText(sums),
    costNote: costNoteText(sums),
  };
}

// One line of sums: "12 turns · 1.2M input · 300k output · 4M cache · $1.20".
function sumsText(sums, columns) {
  const cells = usageCells(sums);
  const words = [plural(countOf(sums?.turns), 'turn', 'turns')];
  for (const column of columns) {
    if (column.tokens) words.push(`${cells[column.id]} ${column.title.toLowerCase()}`);
    if (column.cost) words.push(cells.costNote ? `${cells.cost} (${cells.costNote})` : cells.cost);
  }
  return words.join(' · ');
}

// Each relay's share: this relay's, then each paired relay's, with what is
// known of it (asleep: its last known values and their time).
function usageRelayLines(relays, columns, { now, formatTime }) {
  const all = list(relays);
  if (!all.some((relay) => relay?.self !== true)) return [];
  return all.map((relay) => {
    const self = relay?.self === true;
    const name = self ? 'This relay' : relayLabel(relay);
    const share = isPlainObject(relay?.usage) ? sumsText(relay.usage, columns) : '';
    const cut = relay?.usage?.truncated === true ? ' Its oldest turns without a slice are left out.' : '';
    if (!self && relay?.usageMissing === true) return `${name}: usage needs a newer OAR there.`;
    if (!self && relay?.reachable === false) {
      const at = formatTime(relay?.usageAt, now);
      if (!share) return `${name}: asleep, no usage known yet.`;
      return `${name}: asleep, last known values${at ? ` from ${at}` : ''}: ${share}.${cut}`;
    }
    return share ? `${name}: ${share}.${cut}` : `${name}: no usage known yet.`;
  });
}

function usageModel(data, { titles, now, formatTime }) {
  const usage = isPlainObject(data.usage) && isPlainObject(data.usage.totals) ? data.usage : null;
  if (!usage) return { emptyText: 'Usage is not counted on this relay yet.', columns: [], tables: [], notes: [], relays: [], totalsText: '', sinceText: '' };
  const measure = toText(usage.measure);
  const columns = USAGE_COLUMNS.filter((column) => !(column.tokens && measure === 'cost') && !(column.cost && measure === 'tokens'));
  const row = (label, sums, extra = {}) => ({ label, ...usageCells(sums), ...extra });
  const milestones = list(usage.milestones).filter(isPlainObject)
    .map((m) => row(titles.milestones.get(toText(m.milestoneId)) || toText(m.key) || 'A milestone', m));
  const slices = list(usage.slices).filter(isPlainObject)
    .map((slice) => row(toText(slice.key) || 'A slice', slice, { sub: titles.slices.get(toText(slice.sliceId)) || '' }));
  if (isPlainObject(usage.noSlice)) slices.push(row('Without a slice', usage.noSlice, { loose: true }));
  const current = toText(usage.currentWeek);
  const weeks = list(usage.weeks).filter((week) => isPlainObject(week) && usageDayText(week.week))
    .map((week) => {
      const isCurrent = toText(week.week) === current;
      // The week counting began in, when it began after its Monday.
      const from = usageDayText(week.from);
      const sub = [isCurrent ? 'this week' : '', from ? `from ${from}` : ''].filter(Boolean).join(' · ');
      return row(`Week of ${usageDayText(week.week)}`, week, { current: isCurrent, sub });
    });
  const turns = countOf(usage.totals.turns);
  const since = usageDayText(usage.since, { year: true });
  return {
    emptyText: turns ? '' : 'No turns counted yet. Counting starts with this version of OAR; earlier turns are not counted.',
    columns,
    totalsText: turns ? `In all: ${sumsText(usage.totals, columns)}` : '',
    sinceText: since ? `Counted since ${since}; earlier turns are not counted.` : '',
    tables: [
      { id: 'milestones', title: 'By milestone', head: 'Milestone', rows: milestones },
      { id: 'slices', title: 'By slice', head: 'Slice', rows: slices },
      { id: 'weeks', title: 'By week', head: 'Week', rows: turns ? weeks : [] },
    ].filter((table) => table.rows.length),
    notes: [
      ...(usage.grokEstimate === true ? [USAGE_GROK_NOTE] : []),
      ...(usage.geminiPlanEstimate === true ? [USAGE_GEMINI_PLAN_NOTE] : []),
    ],
    relays: usageRelayLines(data.activity, columns, { now, formatTime }),
  };
}

function editedText(entry) {
  const fields = [...new Set(Object.keys(obj(entry.after)).map((field) => EDITED_FIELDS[field]).filter(Boolean))];
  return fields.length ? ` (${fields.join(', ')})` : '';
}

// A release group's key in a history line: the key it logged, else the page's.
function releaseKeyOf(keys, entry) {
  const before = obj(entry?.before);
  const after = obj(entry?.after);
  return toText(after.key) || toText(before.key) || keys.releases?.get(toText(after.releaseGroupId || before.releaseGroupId)) || 'a group';
}

function historyText(entry, keys) {
  const before = obj(entry?.before);
  const after = obj(entry?.after);
  const slice = keys.slices.get(toText(entry?.sliceId)) || toText(after.key) || toText(before.key) || 'a slice';
  const milestone = keys.milestones.get(toText(entry?.milestoneId)) || toText(after.key) || toText(before.key) || 'a milestone';
  const stateOf = (value) => SLICE_STATE_TEXT[value] || toText(value);
  switch (entry?.action) {
    case 'project.create': return 'Project created';
    case 'project.update': return `Project edited${editedText(entry)}`;
    case 'project.archive': return 'Project archived';
    case 'project.unarchive': return 'Project taken out of the archive';
    case 'project.move_start': return 'Move to another relay started';
    case 'project.move_end': {
      if (after.forced) return 'Move cancelled here while the other relay could not be asked';
      if (after.code === 'PROJECT_MOVE_WITHDRAWN') return 'Move to another relay withdrawn';
      if (typeof after.note === 'string') {
        const note = after.note.trim().slice(0, 500);
        return `Move refused by the other relay's owner${note ? `: ${note}` : ''}`;
      }
      return 'Move to another relay did not happen';
    }
    case 'project.move_in': return 'Project moved here from another relay';
    case 'project.propose': return 'Import handed to the owner to confirm';
    case 'milestone.add': return `Milestone ${milestone} added`;
    case 'milestone.update': return `Milestone ${milestone} edited${editedText(entry)}`;
    case 'milestone.close': return `Milestone ${milestone} closed`;
    case 'milestone.reopen': return `Milestone ${milestone} reopened`;
    case 'milestone.park': return `Milestone ${milestone} parked`;
    case 'milestone.unpark': return `Milestone ${milestone} unparked`;
    case 'milestone.reorder': return 'Milestones reordered';
    case 'release.add': return `Release group ${releaseKeyOf(keys, entry)} added`;
    case 'release.update': return `Release group ${releaseKeyOf(keys, entry)} edited`;
    case 'release.members': return `Release group ${releaseKeyOf(keys, entry)}: items changed (${Number(after.slices) || 0} slices now)`;
    case 'release.delete': return `Release group ${releaseKeyOf(keys, entry)} deleted`;
    case 'release.close': return `Release ${toText(after.releaseVersion) || releaseKeyOf(keys, entry)} closed${toText(after.commit) ? ` at ${toText(after.commit).slice(0, 12)}` : ''}${toText(after.tag) ? ` (tag ${toText(after.tag)})` : ''}`;
    case 'release.notes': return `Release ${releaseKeyOf(keys, entry)}: notes edited`;
    case 'release.reopen': return `Release ${releaseKeyOf(keys, entry)} reopened by the owner`;
    case 'slice.add': return `Slice ${slice} added`;
    case 'slice.update': return `Slice ${slice} edited${editedText(entry)}`;
    case 'slice.move': {
      const from = toText(before.milestoneId);
      const to = toText(after.milestoneId);
      const name = (id) => keys.milestones.get(id) || 'another milestone';
      if (from && from === to) return `Slice ${slice} moved within ${name(to)}`;
      return from ? `Slice ${slice} moved from ${name(from)} to ${name(to)}` : `Slice ${slice} moved to ${name(to)}`;
    }
    case 'slice.reorder': return `Slices reordered in ${milestone}`;
    case 'slice.state': {
      const from = stateOf(before.state);
      const to = stateOf(after.state);
      const line = from && to ? `${slice}: ${from} → ${to}` : `Slice ${slice} changed`;
      const note = typeof after.note === 'string' ? after.note.trim().slice(0, 500) : '';
      // A claim released: the owner's note, or the relay's when its session ended.
      if (before.state === 'in_progress' && after.state === 'ready') return `${line}${note ? `: ${note}` : ''}`;
      if (before.state !== 'verified') return line;
      // A reopen: the check it set aside, and the owner's reason.
      const check = toText(before.commitCheck);
      const was = check && check !== 'none' ? ` (its commit was ${CHECK_TEXT[check] || check})` : '';
      return `${line}${was}${note ? `: ${note}` : ''}`;
    }
    case 'slice.import': {
      const from = stateOf(before.state);
      const to = stateOf(after.state);
      return from && to ? `${slice}: ${from} → ${to} (from the import)` : `Slice ${slice} changed by the import`;
    }
    case 'slice.verify_request': return `${slice}: verification asked of the owner`;
    case 'slice.merged': {
      const mark = obj(after.merged);
      const result = toText(obj(mark.check).result);
      return `${slice}: marked merged${toText(mark.commit) ? ` at ${toText(mark.commit).slice(0, 12)}` : ''}${result === 'pending' ? ' (check pending)' : ''}`;
    }
    case 'slice.stub': return `Slice ${slice} filed as plan stub${Number.isInteger(after.number) ? ` no. ${after.number}` : ''}`;
    case 'slice.stub_answer': return after.dismissed ? `${slice}: plan stub dismissed by the owner` : `${slice}: plan stub answered by the owner`;
    case 'slice.warning_dismiss': return `${slice}: ${after.mode === 'confirmed' ? 'warning marked confirmed' : 'warning dismissed'} by the owner (${WARNING_KIND_TEXT[toText(after.kind)] || 'commit check'})${toText(after.note) ? `: ${toText(after.note).slice(0, 500)}` : ''}`;
    case 'slice.warning_undismiss': return `${slice}: warning dismissal undone (${WARNING_KIND_TEXT[toText(before.kind)] || 'commit check'})`;
    case 'slice.commit_check': return `${slice}: commit check ${CHECK_TEXT[after.commitCheck] || toText(after.commitCheck) || 'done'}`;
    case 'link.add': return `Link added${toText(after.kind) ? ` (${toText(after.kind)})` : ''}`;
    case 'link.remove': return `Link removed${toText(before.kind) ? ` (${toText(before.kind)})` : ''}`;
    case 'group.attach': return 'Group attached';
    case 'group.detach': return 'Group detached';
    case 'rule.propose': return 'A standing rule proposed by an agent';
    case 'rule.add': return after.edited ? 'A proposed standing rule added, edited by the owner' : 'A proposed standing rule added';
    case 'rule.dismiss': return 'A proposed standing rule dismissed';
    case 'repo.propose': return 'A repository proposed';
    case 'repo.dismiss': return 'A proposed repository dismissed';
    case 'repo.supersede': return 'A repository proposal ended without a change';
    default: return toText(entry?.action) || 'Change';
  }
}

function changesModel(history, keys, { lastSeen, now }) {
  const entries = list(history?.entries).filter((entry) => seqOf(entry?.seq));
  const seen = seqOf(lastSeen);
  const rows = entries.slice().reverse().map((entry) => {
    const age = toText(entry.at) ? formatInboxAge(entry.at, now) : '';
    return {
      seq: entry.seq,
      text: historyText(entry, keys),
      who: whoText(entry),
      age: age === 'just now' ? age : (age ? `${age} ago` : ''),
      isNew: seen != null && entry.seq > seen,
      queued: !!toText(entry.queuedAt),
    };
  });
  const fresh = rows.filter((row) => row.isNew).length;
  let headText = 'Recent changes';
  if (seen != null) headText = fresh ? `${plural(fresh, 'change', 'changes')} since your last visit` : 'Nothing new since your last visit';
  return {
    rows,
    headText,
    newCount: fresh,
    older: seqOf(history?.before) && history?.more === true ? history.before : null,
    maxSeq: rows.length ? rows[0].seq : null,
  };
}

/** Whether the page funnel's `mode` leaves out a milestone in `state`. */
export function modeHides(mode, state) {
  if (mode === 'unfinished') return state === 'closed';
  if (mode === 'finished') return state !== 'closed';
  return false;
}

/**
 * The milestones the page funnel leaves out: in `mode` unfinished every
 * closed one (an open milestone stays, all its slices verified or not: it can
 * still take slices), in finished every open and parked one, but never those
 * in `shownAnyway` (ids: a slice in it was asked for). `options` are the
 * funnel's choices with their counts. The view only: progress, usage and
 * history count every milestone as before.
 */
export function finishedFilter(milestones, { mode = 'all', shownAnyway = null } = {}) {
  const chosen = modeOf(mode);
  const anyway = new Set(shownAnyway || []);
  const all = list(milestones).filter((milestone) => toText(milestone?.id));
  const closed = all.filter((milestone) => milestone.state === 'closed').length;
  const hidden = all.filter((milestone) => modeHides(chosen, milestone.state) && !anyway.has(toText(milestone.id))).map((milestone) => toText(milestone.id));
  return {
    mode: chosen,
    hidden: new Set(hidden),
    count: hidden.length,
    options: [
      { value: 'all', label: 'All', count: all.length, checked: chosen === 'all' },
      { value: 'unfinished', label: 'Unfinished', hint: 'open and parked', count: all.length - closed, checked: chosen === 'unfinished' },
      { value: 'finished', label: 'Finished', hint: 'closed', count: closed, checked: chosen === 'finished' },
    ],
  };
}

const hasText = (query, ...fields) => fields.some((field) => toText(field).toLocaleLowerCase().includes(query));

/**
 * The page's search over the route's milestones (`query`, any case): per
 * milestone id, whether its own title or key holds it (`self`) and the ids
 * of its slices whose key, title or owner session holds it. Null without a
 * query.
 */
export function pageSearch(milestones, query) {
  const wanted = toText(query).toLocaleLowerCase();
  if (!wanted) return null;
  const found = new Map();
  for (const milestone of list(milestones)) {
    const slices = list(milestone?.slices)
      .filter((slice) => hasText(wanted, slice?.key, slice?.title, ownerModel(slice?.claimed)?.text))
      .map((slice) => toText(slice?.id));
    found.set(toText(milestone?.id), { self: hasText(wanted, milestone?.title, milestone?.key), slices: new Set(slices) });
  }
  return found;
}

/**
 * Whether the page's search leaves a slice (by its id or key) out of view:
 * neither it nor its milestone's own title or key holds the query.
 */
export function searchHidesSlice(page, query, slice) {
  const found = pageSearch(obj(page).milestones, query);
  const milestoneId = milestoneOfSlice(page, slice);
  if (!found || !milestoneId) return false;
  const milestone = list(obj(page).milestones).find((item) => toText(item?.id) === milestoneId);
  const wanted = toText(slice);
  const id = toText(list(milestone?.slices).find((item) => toText(item?.id) === wanted || toText(item?.key) === wanted)?.id);
  const hit = found.get(milestoneId);
  return !hit.self && !hit.slices.has(id);
}

// The funnel's face: lit while the page shows less than everything, with how
// many milestones it leaves out; its title says what is chosen.
function funnelModel(filter, milestones, { search, found }) {
  const label = { all: 'All', unfinished: 'Unfinished', finished: 'Finished' }[filter.mode];
  const hiddenMilestones = milestones.filter((milestone) => milestone.hidden).length;
  const hiddenSlices = found ? milestones.filter((milestone) => !milestone.hidden).reduce((n, milestone) => n + milestone.slices.filter((slice) => slice.hidden).length, 0) : 0;
  const active = filter.mode !== 'all' || !!found;
  const parts = [`Filter: ${label}`];
  if (found) parts.push(`search “${toText(search)}”`);
  if (active) parts.push(`${plural(hiddenMilestones, 'milestone', 'milestones')}${hiddenSlices ? ` and ${plural(hiddenSlices, 'slice', 'slices')}` : ''} hidden`);
  return { active, count: hiddenMilestones, title: parts.join(' · ') };
}

/**
 * A milestone's own funnel over its slices (as the route has them): the
 * states it shows (`states`, null for every one) and its search (`search`,
 * any case) over a slice's key, title and owner session; a slice is left out
 * when either leaves it out. `hidden`: the ids it leaves out, never one in
 * `shownAnyway` (ids: a slice that was asked for). `options`: the six states
 * as checkboxes, each with how many of the milestone's slices are in it.
 */
export function milestoneSliceFilter(slices, { states = null, search = '', shownAnyway = null } = {}) {
  const chosen = statesOf(states);
  const wanted = toText(search).toLocaleLowerCase();
  const anyway = new Set(shownAnyway || []);
  const all = list(slices).filter((slice) => toText(slice?.id));
  const leftOut = (slice) => (chosen && !chosen.includes(toText(slice.state)))
    || (!!wanted && !hasText(wanted, slice.key, slice.title, ownerModel(slice.claimed)?.text));
  const hidden = new Set(all.filter((slice) => !anyway.has(toText(slice.id)) && leftOut(slice)).map((slice) => toText(slice.id)));
  const active = !!chosen || !!wanted;
  const parts = [`Filter slices: ${chosen ? `${chosen.length} of ${SLICE_STATES.length} states` : 'every state'}`];
  if (wanted) parts.push(`search “${toText(search)}”`);
  if (active) parts.push(`${plural(hidden.size, 'slice', 'slices')} hidden`);
  return {
    active,
    states: chosen || [...SLICE_STATES],
    hidden,
    count: hidden.size,
    title: parts.join(' · '),
    options: SLICE_STATES.map((state) => ({
      value: state,
      label: SLICE_STATE_TEXT[state],
      count: all.filter((slice) => slice.state === state).length,
      checked: !chosen || chosen.includes(state),
    })),
  };
}

// Slice keys named in a line: the first few, then how many more.
const KEYS_SHOWN = 5;
function keysText(keys) {
  const shown = keys.slice(0, KEYS_SHOWN).join(', ');
  return keys.length > KEYS_SHOWN ? `${shown} and ${keys.length - KEYS_SHOWN} more` : shown;
}

/**
 * Why the owner cannot close a milestone now, or '' when Close may go: a
 * parked one is unparked first; every slice must be verified or dropped, and
 * none may wait on the owner's verification (the service's own rule). An
 * empty milestone the owner closes.
 */
export function closeBlockText(state, slices) {
  if (state === 'parked') return 'Parked: unpark it first.';
  if (state !== 'open') return '';
  const open = list(slices).filter((slice) => !['verified', 'dropped'].includes(slice?.state));
  if (open.length) return `${plural(open.length, 'slice is', 'slices are')} not verified or dropped: ${keysText(open.map((slice) => toText(slice?.key) || '?'))}.`;
  if (list(slices).some((slice) => slice?.awaitingOwner === true)) return 'A verification waits on you.';
  return '';
}

/**
 * The entries of a milestone's ⋮ menu, in order: `{ id, label }` for an
 * action (`disabled` when it cannot go now), `{ label, note: true }` for the
 * reason under it. Rename always; Close (with its reason when blocked) or
 * Reopen; Park or Unpark; Add slice while it is not closed.
 */
export function milestoneMenuItems(milestone) {
  const m = obj(milestone);
  const items = [{ id: 'rename', label: 'Rename…' }];
  if (m.state === 'closed') items.push({ id: 'reopen', label: 'Reopen' });
  else {
    const block = toText(m.closeBlock);
    items.push({ id: 'close', label: 'Close', disabled: !!block });
    if (block) items.push({ id: 'close-why', label: block, note: true });
  }
  if (m.state === 'open') items.push({ id: 'park', label: 'Park' });
  if (m.state === 'parked') items.push({ id: 'unpark', label: 'Unpark' });
  if (m.state !== 'closed') items.push({ id: 'add-slice', label: 'Add slice…' });
  return items;
}

// ─── Release groups ─────────────────────────────────────────────────────────

// A commit as the page shows it: its first 12 characters.
const shortCommit = (commit) => toText(commit).slice(0, 12);

/**
 * "2 of 3 merged · 1 pending · 1 dropped": a group's merged counts
 * (`{ merged, pending, dropped, total }`); the dropped ones count out.
 */
export function releaseMergedText(merged) {
  const m = obj(merged);
  const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
  const total = count(m.total) - count(m.dropped);
  if (!count(m.total)) return 'No slices yet.';
  return [
    `${count(m.merged)} of ${Math.max(total, 0)} merged`,
    count(m.pending) ? `${count(m.pending)} pending` : '',
    count(m.dropped) ? `${count(m.dropped)} dropped` : '',
  ].filter(Boolean).join(' · ');
}

/**
 * The page's release groups, in their order: key, title, goal, state,
 * progress, merged counts, the keys of the slices that hold a close
 * (`openKeys`), the release a released one records, the notes draft of an
 * open one, its members (milestone and slice ids) and whether the owner's ⋮
 * shows (`menu`). `add`: the owner may add one here (never on a paired
 * relay's page: release ops are the home's alone).
 */
export function releasesModel(groups, { can = () => false, sliceKeys = new Map(), milestoneKeys = new Map() } = {}) {
  const rows = list(groups).filter((group) => toText(group?.id)).map((group) => {
    const released = group.state === 'released';
    const release = released ? obj(group.release) : null;
    return {
      id: toText(group.id),
      key: toText(group.key),
      title: toText(group.title),
      goal: toText(group.goal),
      state: released ? 'released' : 'open',
      stateText: released ? 'released' : 'open',
      released,
      version: Number.isSafeInteger(group.version) ? group.version : null,
      progress: progressView(group.progress),
      mergedText: releaseMergedText(group.merged),
      openKeys: list(group.open).map((slice) => toText(slice?.key) || sliceKeys.get(toText(slice?.id)) || toText(slice?.id)).filter(Boolean),
      milestones: list(group.milestones).map(toText).filter(Boolean),
      milestoneKeys: list(group.milestones).map((id) => milestoneKeys.get(toText(id)) || toText(id)).filter(Boolean),
      slices: list(group.slices).map(toText).filter(Boolean),
      sliceKeys: list(group.slices).map((id) => sliceKeys.get(toText(id)) || toText(id)).filter(Boolean),
      release: release ? {
        releaseVersion: toText(release.releaseVersion),
        commit: shortCommit(release.commit),
        tag: toText(release.tag),
        notes: toText(release.notes),
      } : null,
      notesDraft: released ? '' : toText(group.notesDraft),
      menu: can('release.change'),
    };
  });
  return { groups: rows, add: can('release.add') };
}

/**
 * The entries of a release group's ⋮ menu (`{ id, label }`): Change and
 * Fill while it is open, Close as release; a released one Change (its key
 * stays), Edit notes and Reopen; Delete always (the relay refuses a released
 * one and says why).
 */
export function releaseMenuItems(group) {
  const g = obj(group);
  if (g.state === 'released') {
    return [
      { id: 'change', label: 'Change…' },
      { id: 'notes', label: 'Edit notes…' },
      { id: 'reopen', label: 'Reopen' },
      { id: 'delete', label: 'Delete…' },
    ];
  }
  return [
    { id: 'change', label: 'Change…' },
    { id: 'fill', label: 'Milestones and slices…' },
    { id: 'close', label: 'Close as release…' },
    { id: 'delete', label: 'Delete…' },
  ];
}

/**
 * A list of keys as typed ("a, b c"): each key once, in order; `bad` the
 * ones that are not keys.
 */
export function keyList(text) {
  const keys = [...new Set(toText(text).split(/[\s,]+/u).filter(Boolean))];
  const rule = new RegExp(`^${ITEM_KEY_PATTERN}$`, 'u');
  return { keys, bad: keys.filter((key) => !rule.test(key)) };
}

/**
 * The page, block by block, from the route's answer. `lastSeen`: the
 * highest change number of the last visit (null on a first visit);
 * `filterMode` and `shownAnyway`: see finishedFilter; `search`: see
 * pageSearch. A search keeps the milestones it finds (its own title, or a
 * slice), and of a milestone found by a slice only the slices it finds.
 * `sliceFilters`: each milestone funnel's `{ states, search }` by milestone
 * id (milestoneSliceFilter), which leaves out slices beside the page's search;
 * `shownSlices`: the ids of slices asked for, which no milestone funnel hides.
 * Progress and counts count every slice.
 */
// "" (no drag) or "on".
const dragState = (off) => (off ? '' : 'on');

export function pageModel(page, { lastSeen = null, now = Date.now(), selfNow = now, formatDate = formatPausedUntil, formatTime = usageTimeText, filterMode = 'all', shownAnyway = null, search = '', sliceFilters = null, shownSlices = null, allowed = null, readOnlyText = '' } = {}) {
  const data = obj(page);
  const project = obj(data.project);
  const readOnlyReason = toText(data.readOnlyReason);
  const readOnly = data.readOnly === true || !!readOnlyReason;
  // A paired relay's page: only the owner ops its home allows this relay (`allowed`, a Set).
  const can = (op) => !readOnly && (!allowed || allowed.has(op));
  const links = list(data.links);
  const keys = { slices: new Map(), milestones: new Map(), releases: new Map(list(data.releaseGroups).map((group) => [toText(group?.id), toText(group?.key)])) };
  const titles = { slices: new Map(), milestones: new Map() };
  const current = toText(data.currentMilestoneId);
  const home = obj(data.home);
  const activity = activityModel(data.activity, { now, selfNow, homeUrl: home.self === false ? toText(home.url) : '' });
  // The slices a working session carries now, by id and by key.
  const workingSessions = activity.sessions.filter((session) => session.working);
  const roots = new Map(activity.sessions.map((session) => [session.id, session.rootId]));
  const where = liveWhere(data.activity, home);
  const working = new Set(workingSessions
    .flatMap((session) => [session.sliceId && `id:${session.sliceId}`, session.sliceKey && `key:${session.sliceKey}`]).filter(Boolean));
  const filter = finishedFilter(data.milestones, { mode: filterMode, shownAnyway });
  const found = pageSearch(data.milestones, search);
  const milestones = list(data.milestones).map((milestone) => {
    keys.milestones.set(toText(milestone?.id), toText(milestone?.key));
    titles.milestones.set(toText(milestone?.id), toText(milestone?.title) || toText(milestone?.key));
    const slices = list(milestone?.slices).map((slice) => {
      keys.slices.set(toText(slice?.id), toText(slice?.key));
      titles.slices.set(toText(slice?.id), toText(slice?.title));
      return sliceModel(slice, { links, readOnly, working, workingSessions, roots, can, projectBranch: toText(obj(project.repo).branch), releaseKeys: keys.releases, where });
    });
    const kept = slices.filter((slice) => slice.state !== 'dropped');
    const state = toText(milestone?.state);
    const hit = found?.get(toText(milestone?.id));
    if (hit && !hit.self) for (const slice of slices) slice.hidden = !hit.slices.has(slice.id);
    const searchHidden = !!found && !(hit && (hit.self || hit.slices.size));
    const own = milestoneSliceFilter(milestone?.slices, { ...obj(sliceFilters?.get?.(toText(milestone?.id))), shownAnyway: shownSlices });
    for (const slice of slices) slice.filtered = own.hidden.has(slice.id);
    return {
      id: toText(milestone?.id),
      key: toText(milestone?.key),
      title: toText(milestone?.title) || toText(milestone?.key),
      // Its own title and goal as the relay keeps them, for the Rename dialog.
      ownTitle: toText(milestone?.title),
      goal: toText(milestone?.goal),
      state,
      version: Number.isSafeInteger(milestone?.version) ? milestone.version : null,
      // The owner's ⋮ menu: rename, close or reopen, park or unpark, add a slice.
      menu: can('milestone.change') && !!toText(milestone?.id),
      closeBlock: closeBlockText(state, slices),
      closed: milestone?.state === 'closed',
      parked: milestone?.state === 'parked',
      progress: progressView(milestone?.progress),
      open: !!current && toText(milestone?.id) === current,
      // A spinner while one of its slices is active or being verified; else a check once it is done.
      running: slices.some((slice) => slice.active || slice.verifying),
      live: liveModel(milestone?.activity, where), agentsActive: milestone?.agentsActive,
      done: milestone?.state === 'closed' || (kept.length > 0 && kept.every((slice) => slice.state === 'verified')),
      // Left out of the page by the funnel's choice, or by its search.
      hidden: filter.hidden.has(toText(milestone?.id)) || searchHidden,
      searchHidden,
      // Its own funnel, while it has slices: lit while it leaves some out.
      funnel: !!toText(milestone?.id) && slices.length > 0,
      sliceFilter: own,
      noMatchText: own.active && slices.length > 0 && slices.every((slice) => slice.hidden || slice.filtered) ? NO_SLICE_MATCHES_TEXT : '',
      // Drag and drop (project-page-drag.mjs): its slices reorder by their
      // heads ("on"), the milestone by its head, also while a funnel or the
      // page's search shows only part of them (a row lands next to the one it
      // was dropped at, the rows left out keep their order). Never on a
      // read-only page or a closed milestone.
      sliceDrag: dragState(!can('slices.order') || state === 'closed' || !toText(milestone?.id) || slices.length < 2),
      drag: dragState(!can('milestones.order') || state === 'closed' || !toText(milestone?.id)),
      slices,
    };
  });
  // The owner moves a slice of an open or parked milestone to another one
  // that is open or parked; a closed milestone keeps its slices.
  const movable = milestones.filter((milestone) => !milestone.closed && milestone.id);
  if (can('slice.move') && movable.length > 1) {
    for (const milestone of movable) for (const slice of milestone.slices) slice.move = !!slice.id;
  }
  const releases = releasesModel(data.releaseGroups, { can, sliceKeys: keys.slices, milestoneKeys: keys.milestones });
  const verifications = list(data.verifications).filter((item) => toText(item?.id));
  // An import's draft: where the import stands, in place of "Nothing waits on you".
  const importState = data.importPending === true ? projectImportState({ importState: data.importState }) : '';
  const importNote = importState === 'proposed' ? 'The import proposed this draft: confirm or discard it.' : (importState ? projectImportStateNote({ importState }) : '');
  return {
    id: toText(project.id),
    name: toText(project.name) || toText(project.key) || 'Project',
    key: toText(project.key),
    // The project's version as shown: Add milestone sends it.
    version: Number.isSafeInteger(project.version) ? project.version : null,
    addMilestone: can('milestone.add') && !!toText(project.id),
    stateText: projectStateText(project, { formatDate }),
    readOnly,
    readOnlyText: readOnly ? (toText(readOnlyText) || READ_ONLY_TEXT[readOnlyReason] || 'Read-only.') : '',
    // The Verify / Reject of the cards that wait on the owner.
    answerVerifications: can('verification.answer'),
    progress: progressView(data.progress),
    warningsText: (() => {
      const n = list(data.warnings).length;
      return n ? `⚠ ${n} ${n === 1 ? 'warning' : 'warnings'}` : '';
    })(),
    projectLinks: links.filter((link) => !toText(link?.sliceId)).map(linkModel),
    blocks: {
      milestones: {
        milestones,
        filter,
        funnel: funnelModel(filter, milestones, { search, found }),
        // The release groups above the milestones (read for everyone, the owner's to edit).
        releases,
        // The milestones nested by group (project-page-releases.mjs), null while there is none.
        nest: releaseNesting(milestones, releases),
        // Milestones move only while two of them may.
        dragMilestones: milestones.filter((milestone) => milestone.drag).length > 1,
        emptyText: (() => {
          if (!milestones.length) return 'No milestones yet.';
          if (!milestones.every((milestone) => milestone.hidden)) return '';
          if (found) return 'No match.';
          return filter.mode === 'finished' ? 'No milestone is finished yet.' : 'Every milestone is finished and hidden.';
        })(),
      },
      waiting: {
        verifications,
        cards: activity.cards,
        importState,
        importNote,
        importSessionId: importState ? toText(data.importConversationId) : '',
        emptyText: verifications.length || activity.cards.length || importNote ? '' : 'Nothing waits on you.',
      },
      running: {
        sessions: activity.sessions,
        notes: activity.notes,
        emptyText: activity.sessions.length ? '' : 'No session carries this project.',
      },
      usage: usageModel(data, { titles, now, formatTime }),
      changes: (() => {
        const changes = changesModel(data.history, keys, { lastSeen, now });
        return { ...changes, emptyText: changes.rows.length ? '' : 'No changes yet.' };
      })(),
    },
    // Filled once the relay gives them; shown only then.
    slots: {
      warnings: list(data.warnings)
        .filter((warning) => toText(warning?.text))
        .map((warning) => [toText(warning.sliceKey), toText(warning.text)].filter(Boolean).join(': ')),
      moveStuck: data.moveStuck ? `Its move to another relay is stuck${toText(data.moveStuck.since) ? ` since ${formatDate(data.moveStuck.since)}` : ''}.` : '',
    },
  };
}

// ─── The DOM ────────────────────────────────────────────────────────────────

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function actionButton(doc, className, label, data) {
  const node = el(doc, 'button', className, label);
  node.type = 'button';
  for (const [key, value] of Object.entries(data)) if (value !== undefined && value !== '') node.dataset[key] = String(value);
  return node;
}

function openThereLink(doc, url, label = 'Open there') {
  const link = el(doc, 'a', 'project-page-open-there', label);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

// `tag` 'span' inside a milestone's summary (phrasing content only).
function progressNode(doc, progress, { tag = 'div', className = '', name = progress.label } = {}) {
  const line = el(doc, tag, `project-progress${className ? ` ${className}` : ''}`);
  const bar = el(doc, tag, 'project-bar');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', String(progress.total));
  bar.setAttribute('aria-valuenow', String(progress.verified));
  bar.setAttribute('aria-valuetext', progress.total > 0 ? `${progress.verified} of ${progress.total} verified` : progress.label);
  bar.setAttribute('aria-label', name);
  const fill = el(doc, 'span', 'project-bar-fill');
  fill.style.width = `${progress.percent}%`;
  bar.append(fill);
  line.append(bar, el(doc, 'span', 'project-progress-label', progress.label));
  return line;
}

// A slice's links carry the owner's Remove (`removable`: the slice's id).
function linksNode(doc, links, { removable = '', projectId = '' } = {}) {
  const node = el(doc, 'ul', 'project-page-links');
  for (const link of links) {
    const item = el(doc, 'li', 'project-page-link');
    if (link.href) item.append(openThereLink(doc, link.href, link.text));
    else item.textContent = link.text;
    if (removable && link.id) {
      const remove = actionButton(doc, 'project-link-remove', '×', { pageAction: 'remove-link', projectId, sliceId: removable, linkId: link.id, linkText: link.text });
      remove.setAttribute('aria-label', `Remove link ${link.text}`);
      remove.title = 'Remove link';
      item.append(' ', remove);
    }
    node.append(item);
  }
  return node;
}

function block(doc, id, title) {
  const node = el(doc, 'section', `project-page-block project-page-${id}`);
  node.dataset.block = id;
  node.append(el(doc, 'h3', 'project-page-block-title', title));
  return node;
}

export { VERIFYING_MARK };

// An id part made of any text, one to one: every character but a letter or
// a digit is written as "_<hex>_", so a "-" only ever joins two parts.
function idPart(text) {
  return toText(text).replace(/[^A-Za-z0-9]/gu, (c) => `_${c.codePointAt(0).toString(16)}_`);
}

/** The id of a slice's folded part, unique per project and slice, the same on every render. */
export function sliceBodyId(projectId, sliceId) {
  return `project-slice-body-${idPart(projectId)}-${idPart(sliceId)}`;
}

// Whether the row has anything beyond its head and owner line to fold away.
function hasFold(slice) {
  return !!(slice.targetBranch || slice.commit || slice.checkText || slice.checkAgain || slice.warnings.length || list(slice.dismissed).length || slice.note || slice.links.length || list(slice.contributors).length);
}

const DROPPABLE = new Set(['planned', 'ready', 'in_progress', 'implemented']);

/**
 * The entries of a slice's ⋮ menu, in order (`{ id, label }`): Edit
 * always; Reopen for a verified slice; Move to milestone when another open
 * or parked milestone takes it (`move`); Release claim for one in progress
 * that a session holds (`claimed`); Drop while it is not verified or
 * dropped; Restore for a dropped one (back to planned).
 */
export function sliceMenuItems({ state = '', move = false, claimed = false, releaseGroup = false } = {}) {
  const items = [{ id: 'edit', label: 'Edit…' }];
  if (state === 'verified') items.push({ id: 'reopen', label: 'Reopen…' });
  if (move) items.push({ id: 'move', label: 'Move to milestone…' });
  // The project has release groups: put it in one, move it, or take it out.
  if (releaseGroup) items.push({ id: 'release-group', label: 'Release group…' });
  if (state === 'in_progress' && claimed) items.push({ id: 'release', label: 'Release claim…' });
  if (DROPPABLE.has(state)) items.push({ id: 'drop', label: 'Drop…' });
  if (state === 'dropped') items.push({ id: 'restore', label: 'Restore to planned' });
  return items;
}

// A slice's ⋮: beside its head (the head is the fold's button), with what
// Reopen and Move read from their opener.
function sliceMenuButton(doc, slice, projectId) {
  const button = actionButton(doc, 'project-slice-menu', MENU_MARK, { pageAction: 'slice-menu', projectId, sliceId: slice.id, sliceKey: slice.key, version: slice.version ?? '' });
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-label', `Slice ${slice.key || slice.title}: actions`);
  button.title = 'Slice actions';
  return button;
}

// A slice folds to its head and owner line (folded unless `open`): the head
// is the button that unfolds it, the owner line with its Open button stays
// outside it, and the rest goes into a body hidden while folded. A slice
// with nothing more shows its head and owner line alone, with no fold.
function sliceNode(doc, slice, { projectId, open = false }) {
  const folds = hasFold(slice) && !!slice.id;
  const row = el(doc, 'li', `project-slice is-${slice.state || 'unknown'}${slice.active ? ' is-active' : ''}${folds ? ' has-fold' : ''}${slice.menu ? ' has-menu' : ''}`);
  row.dataset.sliceId = slice.id;
  const head = el(doc, folds ? 'button' : 'div', 'project-slice-head');
  const bodyId = folds ? sliceBodyId(projectId, slice.id) : '';
  if (folds) {
    head.type = 'button';
    head.dataset.sliceFold = slice.id;
    head.setAttribute('aria-expanded', String(open));
    head.setAttribute('aria-controls', bodyId);
  }
  head.append(activitySlot(doc, slice.active ? ACTIVE_MARK : (slice.verifying ? VERIFYING_MARK : null)));
  head.append(el(doc, 'span', 'project-slice-chip', slice.stateText));
  if (slice.merged) {
    const mark = el(doc, 'span', `project-slice-merged${slice.merged.pending ? ' is-pending' : ''}`, slice.merged.text);
    mark.title = slice.merged.title;
    mark.setAttribute('aria-label', slice.merged.title);
    head.append(mark);
  }
  if (slice.warnings.length) {
    const badge = el(doc, 'span', 'project-slice-warn', `⚠ ${slice.warnings.length}`);
    badge.title = slice.warnings.join('\n');
    badge.setAttribute('aria-label', `${slice.warnings.length} ${slice.warnings.length === 1 ? 'warning' : 'warnings'}`);
    head.append(badge);
  }
  head.append(el(doc, 'span', 'project-slice-key', slice.key));
  head.append(el(doc, 'span', 'project-slice-title', slice.title));
  if (slice.releaseKey) {
    const chip = el(doc, 'span', 'project-slice-release', slice.releaseKey);
    chip.title = `Release group ${slice.releaseKey}`;
    chip.setAttribute('aria-label', `Release group ${slice.releaseKey}`);
    head.append(chip);
  }
  if (slice.awaitingOwner) head.append(el(doc, 'span', 'project-slice-waits', 'waits on you'));
  if (folds && slice.foldWarning) {
    // Shown while folded only: what the fold hides needs the owner.
    const mark = el(doc, 'span', 'project-slice-fold-warn', '!');
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', slice.foldWarning);
    mark.title = slice.foldWarning;
    head.append(mark);
  }
  row.append(head);
  if (list(slice.live).length) row.append(liveNode(doc, slice.live));
  // The ⋮ in a strip of its own down the row's right edge, outside the head:
  // a tap beside it folds nothing.
  if (slice.menu) row.append(toolsStrip(doc, 'project-slice-tools', [sliceMenuButton(doc, slice, projectId)]));
  if (slice.owner) {
    const owner = el(doc, 'div', 'project-slice-owner', 'Owner session: ');
    if (slice.owner.sessionId) owner.append(actionButton(doc, 'project-page-session', slice.owner.text, { pageAction: 'open', sessionId: slice.owner.sessionId }));
    else owner.append(doc.createTextNode(slice.owner.text));
    row.append(owner);
  }
  if (!folds) return row;
  const body = el(doc, 'div', 'project-slice-body');
  body.id = bodyId;
  body.hidden = !open;
  if (slice.targetBranch) body.append(el(doc, 'div', 'project-slice-target', `Target branch ${slice.targetBranch}`));
  if (slice.commit) body.append(el(doc, 'div', 'project-slice-commit', `Commit ${slice.commit}`));
  if (slice.checkText) {
    const check = el(doc, 'div', `project-slice-check is-${slice.checkResult}`, slice.checkText);
    if (slice.checkAgain) {
      check.append(doc.createTextNode(' '));
      check.append(actionButton(doc, 'project-page-check-again', 'Check again', { pageAction: 'check-again', projectId, sliceId: slice.id }));
    }
    body.append(check);
  } else if (slice.checkAgain) {
    body.append(actionButton(doc, 'project-page-check-again', 'Check again', { pageAction: 'check-again', projectId, sliceId: slice.id }));
  }
  const items = list(slice.warningItems).length ? slice.warningItems : slice.warnings.map((text) => ({ text }));
  if (items.length) {
    const warnings = el(doc, 'ul', 'project-slice-warnings');
    for (const item of items) {
      if (!item.dismiss) {
        warnings.append(el(doc, 'li', 'project-slice-warning', item.text));
        continue;
      }
      // The text keeps its own node; Dismiss… goes beside it.
      const line = el(doc, 'li', 'project-slice-warning-row');
      line.append(el(doc, 'span', 'project-slice-warning', item.text), doc.createTextNode(' '));
      line.append(actionButton(doc, 'project-page-warning-dismiss', 'Dismiss…', { pageAction: 'warning-dismiss', projectId, sliceId: slice.id, kind: item.kind }));
      warnings.append(line);
    }
    body.append(warnings);
  }
  if (list(slice.dismissed).length) {
    const dismissed = el(doc, 'ul', 'project-slice-dismissed');
    for (const item of slice.dismissed) {
      const line = el(doc, 'li', 'project-slice-dismissed-row');
      line.append(el(doc, 'span', 'project-slice-dismissed-item', item.text));
      if (item.undo) {
        line.append(doc.createTextNode(' '));
        line.append(actionButton(doc, 'project-page-warning-undismiss', 'Undo', { pageAction: 'warning-undismiss', projectId, sliceId: slice.id, kind: item.kind }));
      }
      dismissed.append(line);
    }
    body.append(dismissed);
  }
  if (slice.note) body.append(el(doc, 'p', 'project-slice-note', slice.note));
  if (list(slice.contributors).length) body.append(contributorsNode(doc, slice.contributors, { el, actionButton }));
  if (slice.links.length) body.append(linksNode(doc, slice.links, { removable: slice.menu ? slice.id : '', projectId }));
  row.append(body);
  return row;
}

const REOPEN_STATES = Object.freeze([
  ['in_progress', 'In progress', 'You take it back to work on.'],
  ['implemented', 'Implemented', 'The work stands; it is verified again.'],
]);

/**
 * The Reopen dialog of a verified slice (a native <dialog>; the caller
 * opens it with showModal): back to in progress or implemented, and the
 * reason, which history keeps. The verification, its commit and its check
 * leave the slice.
 */
export function reopenDialogNode(doc, { sliceKey = '', noteMax = 4000 } = {}) {
  const dialog = el(doc, 'dialog', 'project-reopen-dialog');
  dialog.setAttribute('aria-labelledby', 'project-reopen-title');
  const form = el(doc, 'form', 'project-reopen-form');
  form.noValidate = true;
  const title = el(doc, 'h3', 'project-reopen-title', `Reopen ${toText(sliceKey) || 'the slice'}`);
  title.id = 'project-reopen-title';
  form.append(title, el(doc, 'p', 'project-reopen-lead', 'Its verification, commit and commit check leave the slice; the history keeps them, with your reason.'));
  const states = el(doc, 'fieldset', 'project-reopen-states');
  states.append(el(doc, 'legend', '', 'Back to'));
  for (const [value, label, hint] of REOPEN_STATES) {
    const option = el(doc, 'label', 'project-reopen-state');
    const input = doc.createElement('input');
    input.type = 'radio';
    input.name = 'state';
    input.value = value;
    input.checked = value === 'in_progress';
    option.append(input, el(doc, 'span', 'project-reopen-state-label', label), el(doc, 'span', 'project-reopen-state-hint', hint));
    states.append(option);
  }
  form.append(states);
  const noteLabel = el(doc, 'label', 'project-reopen-note-label', 'Why');
  noteLabel.htmlFor = 'project-reopen-note';
  const note = doc.createElement('textarea');
  note.id = 'project-reopen-note';
  note.className = 'project-reopen-note';
  note.name = 'note';
  note.rows = 4;
  note.required = true;
  note.maxLength = noteMax;
  note.placeholder = 'What the verification missed';
  form.append(noteLabel, note);
  const error = el(doc, 'p', 'project-reopen-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  form.append(error);
  const actions = el(doc, 'div', 'project-reopen-actions');
  const cancel = el(doc, 'button', 'project-reopen-cancel', 'Cancel');
  cancel.type = 'button';
  const submit = el(doc, 'button', 'project-reopen-submit', 'Reopen');
  submit.type = 'submit';
  actions.append(cancel, submit);
  form.append(actions);
  dialog.append(form);
  return dialog;
}

/**
 * Where the owner can move a slice, from the page's answer: the other
 * milestones that are open or parked, in their order, each with its version
 * as shown and the keys of its slices (for "After K"). Empty when the slice
 * is not on the page or sits in a closed milestone.
 */
export function moveTargets(page, sliceId) {
  const id = toText(sliceId);
  const milestones = list(obj(page).milestones);
  const home = milestones.find((milestone) => list(milestone?.slices).some((slice) => toText(slice?.id) === id));
  if (!id || !home || home.state === 'closed') return [];
  return milestones
    .filter((milestone) => milestone !== home && toText(milestone?.id) && ['open', 'parked'].includes(milestone?.state))
    .map((milestone) => ({
      id: toText(milestone.id),
      key: toText(milestone.key),
      title: toText(milestone.title) || toText(milestone.key),
      parked: milestone.state === 'parked',
      version: Number.isSafeInteger(milestone.version) ? milestone.version : null,
      slices: list(milestone.slices).map((slice) => toText(slice?.key)).filter(Boolean),
    }));
}

/** Fills the Move dialog's position list for `target`: at the end, or after one of its slices. */
export function fillMovePositions(doc, select, target) {
  const options = [['', 'At the end']];
  for (const key of target?.slices || []) options.push([key, `After ${key}`]);
  select.replaceChildren(...options.map(([value, label]) => {
    const option = doc.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }));
  select.value = '';
}

/**
 * The Move dialog of a slice (a native <dialog>; the caller opens it with
 * showModal): the milestone it goes to, from `targets` (moveTargets), a
 * parked one marked as counting nowhere, and where in it.
 */
export function moveDialogNode(doc, { sliceKey = '', targets = [] } = {}) {
  const dialog = el(doc, 'dialog', 'project-reopen-dialog project-move-dialog');
  dialog.setAttribute('aria-labelledby', 'project-move-title');
  const form = el(doc, 'form', 'project-reopen-form project-move-form');
  form.noValidate = true;
  const title = el(doc, 'h3', 'project-reopen-title', `Move ${toText(sliceKey) || 'the slice'} to milestone`);
  title.id = 'project-move-title';
  form.append(title, el(doc, 'p', 'project-reopen-lead', 'It keeps its id, state, history, links and verification.'));
  const milestoneLabel = el(doc, 'label', 'project-reopen-note-label', 'Milestone');
  milestoneLabel.htmlFor = 'project-move-milestone';
  const milestone = doc.createElement('select');
  milestone.id = 'project-move-milestone';
  milestone.className = 'project-move-select project-move-milestone';
  milestone.name = 'milestone';
  for (const target of targets) {
    const option = doc.createElement('option');
    option.value = target.id;
    option.textContent = target.parked ? `${target.title} (parked: counts nowhere)` : target.title;
    milestone.append(option);
  }
  const positionLabel = el(doc, 'label', 'project-reopen-note-label', 'Position');
  positionLabel.htmlFor = 'project-move-after';
  const position = doc.createElement('select');
  position.id = 'project-move-after';
  position.className = 'project-move-select project-move-after';
  position.name = 'after';
  fillMovePositions(doc, position, targets[0]);
  form.append(milestoneLabel, milestone, positionLabel, position);
  const error = el(doc, 'p', 'project-reopen-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  form.append(error);
  const actions = el(doc, 'div', 'project-reopen-actions');
  const cancel = el(doc, 'button', 'project-reopen-cancel', 'Cancel');
  cancel.type = 'button';
  const submit = el(doc, 'button', 'project-reopen-submit', 'Move');
  submit.type = 'submit';
  actions.append(cancel, submit);
  form.append(actions);
  dialog.append(form);
  return dialog;
}

// The longest key, title, goal, notes, spec and note the relay takes (the
// server's PROJECT_LIMITS).
export const FORM_LIMITS = Object.freeze({ key: 40, title: 200, goal: 2_000, notes: 20_000, ref: 2_000, note: 4_000 });
// A key: letters, digits, ., - and _ (the server's rule, checked again there).
export const ITEM_KEY_PATTERN = '[A-Za-z0-9._\\-]+';

/**
 * A dialog of the page's own (a native <dialog> in the Reopen dialog's
 * frame; the caller opens it with showModal): `id` names its parts, `title`
 * and `lead` head it, `fields` are the inputs in order, `submitLabel` the
 * button that sends. A field: `{ name, label, kind: 'text' | 'textarea' |
 * 'radio', value, maxLength, required, readOnly, hint, rows, pattern,
 * placeholder, options: [[value, label, hint]] }`. Every text goes in as
 * text, never as HTML.
 */
export function formDialogNode(doc, { id, title, lead = '', fields = [], submitLabel = 'Save' }) {
  const dialog = el(doc, 'dialog', `project-reopen-dialog project-form-dialog project-${id}-dialog`);
  dialog.setAttribute('aria-labelledby', `project-${id}-title`);
  const form = el(doc, 'form', `project-reopen-form project-${id}-form`);
  form.noValidate = true;
  const head = el(doc, 'h3', 'project-reopen-title', title);
  head.id = `project-${id}-title`;
  form.append(head);
  if (lead) form.append(el(doc, 'p', 'project-reopen-lead', lead));
  for (const field of fields) {
    const fieldId = `project-${id}-${field.name}`;
    if (field.kind === 'radio') {
      const set = el(doc, 'fieldset', 'project-reopen-states');
      set.append(el(doc, 'legend', '', field.label));
      for (const [value, label, hint] of field.options || []) {
        const option = el(doc, 'label', 'project-reopen-state');
        const input = doc.createElement('input');
        input.type = 'radio';
        input.name = field.name;
        input.value = value;
        input.checked = value === field.value;
        option.append(input, el(doc, 'span', 'project-reopen-state-label', label));
        if (hint) option.append(el(doc, 'span', 'project-reopen-state-hint', hint));
        set.append(option);
      }
      form.append(set);
      continue;
    }
    const label = el(doc, 'label', 'project-reopen-note-label', field.label);
    label.htmlFor = fieldId;
    const input = doc.createElement(field.kind === 'textarea' ? 'textarea' : 'input');
    if (field.kind === 'textarea') input.rows = field.rows || 4;
    else {
      input.type = 'text';
      input.autocomplete = 'off';
      input.spellcheck = false;
    }
    input.id = fieldId;
    input.className = `project-reopen-note project-form-input project-${id}-${field.name}`;
    input.name = field.name;
    input.value = toText(field.value) || '';
    if (field.maxLength) input.maxLength = field.maxLength;
    if (field.required) input.required = true;
    if (field.pattern) input.pattern = field.pattern;
    if (field.placeholder) input.placeholder = field.placeholder;
    if (field.readOnly) {
      input.readOnly = true;
      input.setAttribute('aria-readonly', 'true');
    }
    form.append(label, input);
    if (field.hint) {
      const hint = el(doc, 'p', 'project-reopen-lead project-form-hint', field.hint);
      hint.id = `${fieldId}-hint`;
      input.setAttribute('aria-describedby', hint.id);
      form.append(hint);
    }
  }
  const error = el(doc, 'p', 'project-reopen-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  form.append(error);
  const actions = el(doc, 'div', 'project-reopen-actions');
  const cancel = el(doc, 'button', 'project-reopen-cancel', 'Cancel');
  cancel.type = 'button';
  const submit = el(doc, 'button', 'project-reopen-submit', submitLabel);
  submit.type = 'submit';
  actions.append(cancel, submit);
  form.append(actions);
  dialog.append(form);
  return dialog;
}

/**
 * Add milestone (no `milestone`) or Rename one: its title, goal and key. A
 * closed milestone keeps its key (history and release notes name it by it):
 * the key is shown read-only there.
 */
export function milestoneDialogNode(doc, { milestone = null } = {}) {
  const m = milestone ? obj(milestone) : null;
  const closed = m?.state === 'closed';
  return formDialogNode(doc, {
    id: 'milestone',
    title: m ? `Rename ${toText(m.key) || 'the milestone'}` : 'Add milestone',
    lead: m ? '' : 'It is added open, at the end or on top, as the project\'s relay places new milestones.',
    submitLabel: m ? 'Save' : 'Add',
    fields: [
      { name: 'title', label: 'Title', value: m ? toText(m.ownTitle) : '', maxLength: FORM_LIMITS.title, required: true },
      { name: 'goal', label: 'Goal', kind: 'textarea', rows: 3, value: m ? toText(m.goal) : '', maxLength: FORM_LIMITS.goal, placeholder: 'What it delivers (optional)' },
      {
        name: 'key',
        label: 'Key',
        value: m ? toText(m.key) : '',
        maxLength: FORM_LIMITS.key,
        required: true,
        pattern: ITEM_KEY_PATTERN,
        readOnly: closed,
        hint: closed ? 'A closed milestone keeps its key.' : 'Letters, digits, ., - and _.',
      },
    ],
  });
}

/**
 * Add release group (no `group`) or Change one: key, title and goal. A
 * released group keeps its key (its release names it): shown read-only.
 */
export function releaseGroupDialogNode(doc, { group = null } = {}) {
  const g = group ? obj(group) : null;
  const released = g?.state === 'released';
  return formDialogNode(doc, {
    id: 'release-group',
    title: g ? `Change ${toText(g.key) || 'the release group'}` : 'Add release group',
    lead: g ? '' : 'A release: the milestones and slices that ship together. It is added open; fill it from its ⋮ or a slice\'s.',
    submitLabel: g ? 'Save' : 'Add',
    fields: [
      {
        name: 'key',
        label: 'Key',
        value: g ? toText(g.key) : '',
        maxLength: FORM_LIMITS.key,
        required: true,
        pattern: ITEM_KEY_PATTERN,
        readOnly: released,
        placeholder: g ? '' : 'e.g. 1.4.0',
        hint: released ? 'A released group keeps its key.' : 'Letters, digits, ., - and _; the release version is prefilled with it.',
      },
      { name: 'title', label: 'Title', value: g ? toText(g.title) : '', maxLength: FORM_LIMITS.title, placeholder: 'Optional' },
      { name: 'goal', label: 'Goal', kind: 'textarea', rows: 3, value: g ? toText(g.goal) : '', maxLength: FORM_LIMITS.goal, placeholder: 'What it ships (optional)' },
    ],
  });
}

/**
 * A release group's members: the keys of the milestones it takes whole and
 * of the slices it takes one by one, as text the owner edits.
 */
export function releaseMembersDialogNode(doc, { group }) {
  const g = obj(group);
  return formDialogNode(doc, {
    id: 'release-members',
    title: `Milestones and slices of ${toText(g.key) || 'the release group'}`,
    lead: 'Keys, separated by commas or spaces. A milestone brings all its slices; a slice counts in one release group only, so one taken here leaves the group it was in.',
    fields: [
      { name: 'milestones', label: 'Milestones', kind: 'textarea', rows: 2, value: list(g.milestoneKeys).join(', '), maxLength: FORM_LIMITS.note },
      { name: 'slices', label: 'Slices', kind: 'textarea', rows: 2, value: list(g.sliceKeys).join(', '), maxLength: FORM_LIMITS.note },
    ],
  });
}

/**
 * Close as release: the release version (the key until changed), the commit
 * it ships (required), a tag, and the notes (the draft, editable). Slices
 * still open are named in the lead: the relay refuses the close for them.
 * The notes' "## <version>" first line follows the version while it is
 * still the line the dialog wrote; once the owner edits it, it stays.
 */
export function releaseCloseDialogNode(doc, { group }) {
  const g = obj(group);
  const open = list(g.openKeys);
  const dialog = formDialogNode(doc, {
    id: 'release-close',
    title: `Close ${toText(g.key) || 'the release group'} as a release`,
    lead: open.length
      ? `Not merged or dropped yet: ${keysText(open)}. The close goes once every slice is merged or dropped.`
      : 'Every slice is merged or dropped. The release records the version, the commit and the notes.',
    submitLabel: 'Close as release',
    fields: [
      { name: 'releaseVersion', label: 'Release version', value: toText(g.key), maxLength: FORM_LIMITS.key, required: true },
      { name: 'commit', label: 'Commit', value: '', maxLength: FORM_LIMITS.ref, required: true, placeholder: 'The commit it ships, its full id' },
      { name: 'tag', label: 'Tag', value: '', maxLength: FORM_LIMITS.ref, placeholder: 'Optional' },
      { name: 'notes', label: 'Release notes', kind: 'textarea', rows: 8, value: toText(g.notesDraft), maxLength: FORM_LIMITS.notes },
    ],
  });
  const version = dialog.querySelector('[name="releaseVersion"]');
  const notes = dialog.querySelector('[name="notes"]');
  let heading = `## ${toText(g.key)}`;
  version.addEventListener('input', () => {
    const end = notes.value.indexOf('\n');
    if ((end < 0 ? notes.value : notes.value.slice(0, end)) !== heading) return;
    heading = `## ${version.value.trim()}`;
    notes.value = heading + (end < 0 ? '' : notes.value.slice(end));
  });
  return dialog;
}

/** A released group's notes, to edit. */
export function releaseNotesDialogNode(doc, { group }) {
  const g = obj(group);
  return formDialogNode(doc, {
    id: 'release-notes',
    title: `Release notes of ${toText(obj(g.release).releaseVersion) || toText(g.key) || 'the release'}`,
    fields: [{ name: 'notes', label: 'Release notes', kind: 'textarea', rows: 10, value: toText(obj(g.release).notes), maxLength: FORM_LIMITS.notes }],
  });
}

/**
 * Release group… of a slice: one of the open groups, or none. `current` the
 * group it counts in now (a released one is shown too, so it stays chosen).
 */
export function sliceReleaseGroupDialogNode(doc, { slice, groups = [], current = '' }) {
  const s = obj(slice);
  const options = list(groups)
    .filter((group) => toText(group?.id) && (group.state !== 'released' || toText(group.id) === current))
    .map((group) => [toText(group.id), `${toText(group.key)}${group.state === 'released' ? ' (released)' : ''}`, toText(group.title)]);
  options.push(['', 'None', 'In no release group']);
  return formDialogNode(doc, {
    id: 'slice-release',
    title: `Release group of ${toText(s.key) || 'the slice'}`,
    lead: 'A slice counts in one release group: choosing another moves it there.',
    submitLabel: 'Save',
    fields: [{ name: 'releaseGroupId', label: 'Release group', kind: 'radio', value: current, options }],
  });
}

const SLICE_STATE_OPTIONS = Object.freeze([
  ['planned', 'Planned', 'Not to be taken yet.'],
  ['ready', 'Ready', 'An agent may take it.'],
]);

/**
 * A slice's dependencies as the Edit dialog shows them: the keys of the
 * page's slices, comma-separated, in the slice's order; an id the page does
 * not hold stays an id.
 */
export function dependencyKeysText(slice, page) {
  const keys = new Map();
  for (const milestone of list(obj(page).milestones)) {
    for (const item of list(obj(milestone).slices)) {
      const id = toText(obj(item).id);
      if (id) keys.set(id, toText(item.key) || id);
    }
  }
  return list(obj(slice).dependsOn).map(toText).filter(Boolean).map((id) => keys.get(id) || id).join(', ');
}

/** The dialog's Depends on text as a list of keys (commas or spaces between them), each once. */
export function dependencyKeysOf(value) {
  return [...new Set(String(value ?? '').split(/[\s,]+/).filter(Boolean))];
}

/**
 * Add slice (with `milestone`, no `slice`): key, title, notes, and planned or
 * ready. Edit (`slice`): title, notes, spec and dependencies (`dependsOn`, as
 * dependencyKeysText shows them), and planned or ready while it is one of the
 * two (any other state moves on its own way).
 */
export function sliceDialogNode(doc, { slice = null, milestone = null, dependsOn = '' } = {}) {
  const s = slice ? obj(slice) : null;
  const fields = [];
  if (!s) fields.push({ name: 'key', label: 'Key', maxLength: FORM_LIMITS.key, required: true, pattern: ITEM_KEY_PATTERN, hint: 'Letters, digits, ., - and _.' });
  fields.push({ name: 'title', label: 'Title', value: s ? toText(s.title) : '', maxLength: FORM_LIMITS.title, required: true });
  fields.push({ name: 'notes', label: 'Notes', kind: 'textarea', rows: 6, value: s ? (typeof s.notes === 'string' ? s.notes : '') : '', maxLength: FORM_LIMITS.notes, placeholder: 'Markdown (optional)' });
  if (s) fields.push({ name: 'specRef', label: 'Spec', value: toText(s.specRef), maxLength: FORM_LIMITS.ref, placeholder: 'A path, link or heading (optional)' });
  if (s) {
    fields.push({
      name: 'dependsOn',
      label: 'Depends on',
      value: toText(dependsOn),
      placeholder: 'Slice keys (optional)',
      hint: 'Keys of slices of this project, separated by commas; empty for none.',
    });
  }
  if (!s || ['planned', 'ready'].includes(s.state)) {
    fields.push({ name: 'state', label: 'State', kind: 'radio', value: s ? s.state : 'planned', options: SLICE_STATE_OPTIONS });
  }
  const where = toText(obj(milestone).title) || toText(obj(milestone).key);
  return formDialogNode(doc, {
    id: 'slice',
    title: s ? `Edit ${toText(s.key) || 'the slice'}` : `Add slice${where ? ` to ${where}` : ''}`,
    lead: s ? '' : 'It goes at the end of the milestone or on top, as the project\'s relay places new slices.',
    submitLabel: s ? 'Save' : 'Add',
    fields,
  });
}

/** Remove a slice's link: the link named, as text. */
export function removeLinkDialogNode(doc, { linkText = '', sliceKey = '' } = {}) {
  return formDialogNode(doc, {
    id: 'link',
    title: `Remove the link${toText(sliceKey) ? ` from ${toText(sliceKey)}` : ''}?`,
    lead: `${toText(linkText) || 'The link'}. The history keeps that it was removed.`,
    submitLabel: 'Remove',
  });
}

/** Drop a slice: the reason, which its history keeps. */
export function dropDialogNode(doc, { sliceKey = '' } = {}) {
  return formDialogNode(doc, {
    id: 'drop',
    title: `Drop ${toText(sliceKey) || 'the slice'}`,
    lead: 'It stays in the milestone, counted nowhere; Restore takes it back to planned.',
    submitLabel: 'Drop',
    fields: [{ name: 'note', label: 'Why', kind: 'textarea', rows: 3, maxLength: FORM_LIMITS.note, required: true, placeholder: 'Why it is not needed' }],
  });
}

/** Dismiss a commit-check warning, or mark it confirmed, with a note (the history keeps it). */
export function dismissWarningDialogNode(doc, { sliceKey = '', warningText = '' } = {}) {
  return formDialogNode(doc, {
    id: 'warning-dismiss',
    title: `Dismiss a warning on ${toText(sliceKey) || 'the slice'}`,
    lead: `${toText(warningText)} It stays away for this commit; a new commit or another warning raises it again. Undo brings it back.`.trim(),
    submitLabel: 'Dismiss',
    fields: [
      { name: 'mode', label: 'As', kind: 'radio', value: 'dismissed', options: [['dismissed', 'Dismiss', 'It does not apply here.'], ['confirmed', 'Mark confirmed', 'You checked the commit yourself.']] },
      { name: 'note', label: 'Why', kind: 'textarea', rows: 3, maxLength: 500, required: true, placeholder: 'e.g. the commit is in another repository' },
    ],
  });
}

// The note of a claim the owner releases, which the history shows; a reason
// follows it after a colon.
export const RELEASE_NOTE = 'claim released by the owner';
const RELEASE_REASON_MAX = FORM_LIMITS.note - `${RELEASE_NOTE}: `.length;

/** The note a release sends: RELEASE_NOTE, with the owner's reason (trimmed, within the server's note limit). */
export function releaseNote(reason = '') {
  const text = String(reason ?? '').trim().slice(0, RELEASE_REASON_MAX).trim();
  return text ? `${RELEASE_NOTE}: ${text}` : RELEASE_NOTE;
}

/**
 * Release a claim: the session that holds the slice (`holder`, as its owner
 * line names it) and an optional reason, which its history keeps. The slice
 * goes back to ready.
 */
export function releaseDialogNode(doc, { sliceKey = '', holder = '' } = {}) {
  const who = toText(holder);
  return formDialogNode(doc, {
    id: 'release',
    title: `Release the claim on ${toText(sliceKey) || 'the slice'}`,
    lead: `${who ? `Held by ${who}. ` : ''}It goes back to ready, for any session to take.`,
    submitLabel: 'Release',
    fields: [{ name: 'note', label: 'Why (optional)', kind: 'textarea', rows: 3, maxLength: RELEASE_REASON_MAX, placeholder: 'The history keeps it' }],
  });
}

// A milestone's ⋮ button: outside its summary (no button inside a button),
// pinned to the head's right edge.
function milestoneMenuButton(doc, milestone) {
  const button = actionButton(doc, 'project-milestone-menu', MENU_MARK, { pageAction: 'milestone-menu', milestoneId: milestone.id });
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-label', `Milestone ${milestone.title}: actions`);
  button.title = 'Milestone actions';
  return button;
}

export const MILESTONE_FILTER_POPOVER_ID = 'project-milestone-filter-popover';

// Two chevrons: pointing at each other to fold, away from each other to unfold.
function foldAllIcon(doc, fold) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'project-fold-all-icon');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', fold ? 'M4 2.5l4 4 4-4M4 13.5l4-4 4 4' : 'M4 6.5l4-4 4 4M4 9.5l4 4 4-4');
  svg.append(path);
  return svg;
}

/**
 * Sets a milestone's Fold all to what a click does: fold every slice it shows
 * while any of them is unfolded (`anyOpen`), unfold them all when all are folded.
 */
export function setFoldAllButton(button, anyOpen) {
  const title = button.dataset.milestoneTitle || '';
  button.setAttribute('aria-expanded', String(anyOpen));
  button.setAttribute('aria-label', `Milestone ${title}: ${anyOpen ? 'fold' : 'unfold'} all slices`);
  button.title = anyOpen ? 'Fold all' : 'Unfold all';
  button.replaceChildren(foldAllIcon(button.ownerDocument, anyOpen));
}

// A milestone's Fold all, for the slices it shows that fold (`slices`).
function foldAllButton(doc, milestone, { projectId, slices, unfolded }) {
  const button = actionButton(doc, 'project-milestone-fold-all', undefined, { pageAction: 'milestone-fold-all', milestoneId: milestone.id, milestoneTitle: milestone.title });
  button.setAttribute('aria-controls', slices.map((slice) => sliceBodyId(projectId, slice.id)).join(' '));
  setFoldAllButton(button, slices.some((slice) => unfolded.has(slice.id)));
  return button;
}

// A head's right part: its buttons in a strip of their own, outside the
// summary and the slice's head, so a tap there that misses a button does nothing.
function toolsStrip(doc, className, buttons) {
  const strip = el(doc, 'div', `project-head-tools ${className}`);
  strip.append(...buttons);
  return strip;
}

export const ADD_RELEASE_LABEL = '+ add Release';

// A release group's ⋮: what its menu reads is the page's own (by its id).
function releaseMenuButton(doc, group) {
  const button = actionButton(doc, 'project-release-menu', MENU_MARK, { pageAction: 'release-menu', releaseId: group.id });
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-label', `Release group ${group.key}: actions`);
  button.title = 'Release group actions';
  return button;
}

/**
 * The release groups above the milestones: shown while there are any, or
 * while the owner may add one ("+ add Release" in the section's head). Each group is
 * a fold (an open one unfolded, a released one folded; this browser keeps
 * the choice) holding its record, its milestones and its Single slices.
 */
function releasesNode(doc, model, options) {
  const { releases, nest } = model.blocks.milestones;
  if (!releases.groups.length && !releases.add) return null;
  const node = el(doc, 'div', 'project-releases');
  const head = node.appendChild(el(doc, 'div', 'project-releases-head'));
  head.append(el(doc, 'h4', 'project-releases-title', 'Releases'));
  if (releases.add) {
    const add = actionButton(doc, 'project-release-add', ADD_RELEASE_LABEL, { pageAction: 'add-release' });
    add.setAttribute('aria-haspopup', 'dialog');
    add.title = 'Add a release group';
    head.append(add);
  }
  const rows = nest ? node.appendChild(el(doc, 'ul', 'project-release-list')) : null;
  for (const item of nest?.groups || []) rows.append(releaseGroupNode(doc, model, item, options));
  return node;
}

function releaseGroupNode(doc, model, { group, milestones, singles, open }, options) {
  const row = el(doc, 'li', `project-release is-${group.state}${group.menu ? ' has-menu' : ''}`);
  row.dataset.releaseId = group.id;
  const fold = el(doc, 'details', 'project-release-fold');
  fold.dataset.foldId = group.id;
  fold.open = open;
  const head = el(doc, 'summary', 'project-release-head');
  markReleaseDrag(head, group, model.blocks.milestones.releases.groups);
  head.append(el(doc, 'span', 'project-release-key', group.key));
  if (group.title) head.append(el(doc, 'span', 'project-release-title', group.title));
  head.append(el(doc, 'span', 'project-release-state', group.stateText));
  if (group.progress) head.append(progressNode(doc, group.progress, { tag: 'span', className: 'project-release-progress', name: `${group.key}: progress` }));
  head.append(el(doc, 'span', 'project-release-merged', group.mergedText));
  fold.append(head);
  if (group.goal) fold.append(el(doc, 'p', 'project-release-goal', group.goal));
  if (!group.released && group.openKeys.length) fold.append(el(doc, 'div', 'project-release-open', `Open: ${keysText(group.openKeys)}`));
  if (group.release) {
    const record = el(doc, 'div', 'project-release-record');
    record.textContent = [
      `Released ${group.release.releaseVersion || group.key}`,
      group.release.commit ? `commit ${group.release.commit}` : '',
      group.release.tag ? `tag ${group.release.tag}` : '',
    ].filter(Boolean).join(' · ');
    fold.append(record);
    if (group.release.notes) fold.append(el(doc, 'pre', 'project-release-notes', group.release.notes));
  }
  const inner = el(doc, 'div', 'project-release-milestones');
  for (const milestone of milestones) {
    const shown = milestoneNode(doc, model, milestone, options);
    if (shown) inner.append(shown);
  }
  if (inner.childNodes.length) fold.append(inner);
  const shownSingles = singles.filter((slice) => !slice.hidden && !slice.filtered);
  if (shownSingles.length) {
    const box = el(doc, 'details', 'project-release-singles');
    box.dataset.foldId = singlesFoldId(group.id);
    box.open = true;
    box.append(el(doc, 'summary', 'project-release-singles-head', `Single slices (${shownSingles.length})`));
    const list = el(doc, 'ol', 'project-slices');
    for (const slice of shownSingles) list.append(sliceNode(doc, slice, { projectId: model.id, open: options.unfolded.has(slice.id) }));
    box.append(list);
    fold.append(box);
  }
  if (!milestones.length && !singles.length) fold.append(el(doc, 'p', 'project-page-empty', 'Nothing in this group yet.'));
  row.append(fold);
  if (group.menu) row.append(toolsStrip(doc, 'project-release-tools', [releaseMenuButton(doc, group)]));
  return row;
}

// A slice worked on under another group: in its milestone a greyed row with
// that group's key, with no fold, drag or menu (it is not a data-slice-id row).
function elsewhereNode(doc, slice) {
  const row = el(doc, 'li', `project-slice is-elsewhere is-${slice.state || 'unknown'}`);
  row.dataset.elsewhereSliceId = slice.id;
  const head = el(doc, 'div', 'project-slice-head');
  head.append(activitySlot(doc, null));
  head.append(el(doc, 'span', 'project-slice-chip', slice.stateText));
  head.append(el(doc, 'span', 'project-slice-key', slice.key));
  head.append(el(doc, 'span', 'project-slice-title', slice.title));
  const chip = el(doc, 'span', 'project-slice-release', `→ ${slice.elsewhere}`);
  chip.title = `In release group ${slice.elsewhere}: shown there`;
  chip.setAttribute('aria-label', `In release group ${slice.elsewhere}`);
  head.append(chip);
  row.append(head);
  return row;
}

function milestonesNode(doc, model, { unfolded, milestoneFilterOpen = '' }) {
  const node = block(doc, 'milestones', 'Milestones and progress');
  const options = { unfolded, milestoneFilterOpen };
  const releases = releasesNode(doc, model, options);
  if (releases) node.append(releases);
  const { milestones, emptyText, nest } = model.blocks.milestones;
  if (emptyText) node.append(el(doc, 'p', 'project-page-empty', emptyText));
  const rest = nest ? nest.ungrouped : milestones;
  if (nest && rest.some((milestone) => !milestone.hidden)) node.append(el(doc, 'h4', 'project-ungrouped-title', 'Milestones in no release group'));
  for (const milestone of rest) {
    const shown = milestoneNode(doc, model, milestone, options);
    if (shown) node.append(shown);
  }
  return node;
}

// One milestone's fold with its tools strip, or null while it is hidden.
function milestoneNode(doc, model, milestone, { unfolded, milestoneFilterOpen = '' }) {
  if (milestone.hidden) return null;
  const fold = el(doc, 'details', `project-milestone-fold${milestone.closed ? ' is-closed' : ''}`);
  fold.dataset.milestoneId = milestone.id;
  fold.dataset.foldId = milestone.id;
  fold.open = milestone.open;
  const summary = el(doc, 'summary', 'project-milestone-head');
  if (milestone.drag && model.blocks.milestones.dragMilestones) summary.dataset.milestoneDrag = milestone.drag;
  summary.append(activitySlot(doc, milestone.running ? RUNNING_MARK : (milestone.done ? DONE_MARK : null)));
  summary.append(el(doc, 'span', 'project-milestone-title', milestone.title));
  if (milestone.closed) summary.append(el(doc, 'span', 'project-milestone-closed', 'closed'));
  if (milestone.parked) summary.append(el(doc, 'span', 'project-milestone-closed', 'parked'));
  summary.append(...[agentsActiveNode(doc, milestone.agentsActive)].filter(Boolean));
  // Its own bar, in the summary: seen folded and unfolded.
  if (milestone.progress) {
    summary.append(progressNode(doc, milestone.progress, { tag: 'span', className: 'project-milestone-progress', name: `${milestone.title}: progress` }));
  }
  fold.append(summary);
  if (list(milestone.live).length) fold.append(liveNode(doc, milestone.live, { className: 'is-milestone' }));
  if (milestone.slices.length) {
    const slices = el(doc, 'ol', 'project-slices');
    slices.dataset.milestoneId = milestone.id;
    if (milestone.sliceDrag) slices.dataset.sliceDrag = milestone.sliceDrag;
    for (const slice of milestone.slices) {
      if (slice.hidden || slice.filtered) continue;
      slices.append(slice.elsewhere ? elsewhereNode(doc, slice) : sliceNode(doc, slice, { projectId: model.id, open: unfolded.has(slice.id) }));
    }
    fold.append(slices);
    if (milestone.noMatchText) fold.append(el(doc, 'p', 'project-page-empty project-milestone-no-match', milestone.noMatchText));
  } else {
    fold.append(el(doc, 'p', 'project-page-empty', 'No slices yet.'));
  }
  const buttons = [];
  const folding = milestone.slices.filter((slice) => !slice.elsewhere && !slice.hidden && !slice.filtered && hasFold(slice) && !!slice.id);
  if (folding.length) buttons.push(foldAllButton(doc, milestone, { projectId: model.id, slices: folding, unfolded }));
  if (milestone.funnel) {
    buttons.push(funnelButton(doc, {
      className: 'project-milestone-filter',
      label: `Milestone ${milestone.title}: filter slices`,
      popover: MILESTONE_FILTER_POPOVER_ID,
      expanded: milestoneFilterOpen === milestone.id,
      funnel: milestone.sliceFilter,
      data: { pageAction: 'milestone-filter', milestoneId: milestone.id },
    }));
  }
  if (milestone.menu) buttons.push(milestoneMenuButton(doc, milestone));
  if (!buttons.length) return fold;
  const count = ['', '', ' has-two-tools', ' has-three-tools'][buttons.length];
  const wrap = el(doc, 'div', `project-milestone has-tools${count}${milestone.menu ? ' has-menu' : ''}`);
  wrap.append(fold, toolsStrip(doc, 'project-milestone-tools', buttons));
  return wrap;
}

function readOnlyVerification(doc, item) {
  const node = el(doc, 'div', 'inbox-item project-page-card');
  node.dataset.itemId = toText(item.id);
  node.append(el(doc, 'span', 'project-page-card-kind', 'Verify'));
  node.append(doc.createTextNode(` ${[toText(item.sliceKey), toText(item.sliceTitle)].filter(Boolean).join(' · ')}`));
  return node;
}

function waitingNode(doc, model, { now }) {
  const node = block(doc, 'waiting', 'Waiting on you');
  const { verifications, cards, emptyText, importState, importNote, importSessionId } = model.blocks.waiting;
  if (emptyText) node.append(el(doc, 'p', 'project-page-empty', emptyText));
  if (importNote) {
    const row = el(doc, 'p', `project-page-import-state is-${importState}`, importNote);
    if (importSessionId) row.append(' ', actionButton(doc, 'project-page-session', 'Open the session', { pageAction: 'open', sessionId: importSessionId }));
    node.append(row);
  }
  const self = { id: 'self', self: true, name: '' };
  for (const item of verifications) {
    node.append(model.answerVerifications ? buildVerificationItem(doc, item, { relay: self, now }) : readOnlyVerification(doc, item));
  }
  if (cards.length) {
    const rows = el(doc, 'ul', 'project-page-cards');
    for (const card of cards) {
      const row = el(doc, 'li', 'project-page-card');
      row.dataset.cardId = card.id;
      row.append(el(doc, 'span', 'project-page-card-kind', card.kindText));
      if (card.sliceKey) row.append(el(doc, 'span', 'project-page-card-slice', card.sliceKey));
      if (card.text) row.append(el(doc, 'span', 'project-page-card-text', card.text));
      if (card.relayName) row.append(el(doc, 'span', 'project-page-relay', card.relayName));
      if (card.age) row.append(el(doc, 'span', 'project-page-age', card.age));
      if (card.self && card.conversationId) row.append(actionButton(doc, 'project-page-session', 'Open', { pageAction: 'open', sessionId: card.conversationId }));
      else if (card.openUrl) row.append(openThereLink(doc, card.openUrl));
      rows.append(row);
    }
    node.append(rows);
  }
  return node;
}

function runningNode(doc, model) {
  const node = block(doc, 'running', 'Running now');
  const { sessions, notes, emptyText } = model.blocks.running;
  for (const note of notes) node.append(el(doc, 'p', 'project-page-note', note));
  if (emptyText) node.append(el(doc, 'p', 'project-page-empty', emptyText));
  if (!sessions.length) return node;
  const rows = el(doc, 'ul', 'project-page-sessions');
  for (const session of sessions) {
    const row = el(doc, 'li', `project-page-session-row${session.stale ? ' is-stale' : session.working ? ' is-working' : ''}`);
    row.dataset.sessionId = session.id;
    if (session.self) row.append(actionButton(doc, 'project-page-session', session.title, { pageAction: 'open', sessionId: session.id }));
    else row.append(el(doc, 'span', 'project-page-session-title', session.title));
    if (session.relayName) row.append(el(doc, 'span', 'project-page-relay', session.relayName));
    if (session.groupName) row.append(el(doc, 'span', 'project-page-session-group', session.groupName));
    if (session.sliceKey) row.append(el(doc, 'span', 'project-page-card-slice', session.sliceKey));
    row.append(el(doc, 'span', 'project-page-session-state', session.stateText));
    if (session.lastText) row.append(el(doc, 'span', 'project-page-age', session.lastText));
    if (session.seenText) row.append(el(doc, 'span', 'project-page-age project-page-seen', session.seenText));
    if (session.openUrl) row.append(openThereLink(doc, session.openUrl));
    rows.append(row);
  }
  node.append(rows);
  return node;
}

function usageTable(doc, table, columns) {
  const node = el(doc, 'table', `project-usage-table project-usage-${table.id}`);
  node.append(el(doc, 'caption', '', table.title));
  const head = el(doc, 'tr');
  head.append(el(doc, 'th', '', table.head));
  for (const column of columns) head.append(el(doc, 'th', '', column.title));
  const thead = el(doc, 'thead');
  thead.append(head);
  const body = el(doc, 'tbody');
  for (const row of table.rows) {
    const line = el(doc, 'tr', [row.current ? 'is-current' : '', row.loose ? 'is-loose' : ''].filter(Boolean).join(' '));
    const label = el(doc, 'td', 'project-usage-label', row.label);
    if (row.sub) label.append(el(doc, 'span', 'project-usage-sub', row.sub));
    line.append(label);
    for (const column of columns) {
      const cell = el(doc, 'td', `project-usage-${column.id}`, row[column.id]);
      cell.dataset.label = column.title;
      if (column.cost && row.costNote) cell.append(el(doc, 'span', 'project-usage-sub', row.costNote));
      line.append(cell);
    }
    body.append(line);
  }
  node.append(thead, body);
  return node;
}

function usageNode(doc, model) {
  const node = block(doc, 'usage', 'Usage');
  const usage = model.blocks.usage;
  if (usage.totalsText) node.append(el(doc, 'p', 'project-usage-totals', usage.totalsText));
  if (usage.emptyText) node.append(el(doc, 'p', 'project-usage-empty', usage.emptyText));
  if (usage.sinceText) node.append(el(doc, 'p', 'project-page-note', usage.sinceText));
  for (const table of usage.tables) node.append(usageTable(doc, table, usage.columns));
  for (const note of usage.notes) node.append(el(doc, 'p', 'project-page-note project-usage-note', note));
  if (usage.relays.length) {
    const rows = el(doc, 'ul', 'project-usage-relays');
    for (const line of usage.relays) rows.append(el(doc, 'li', 'project-usage-relay', line));
    node.append(rows);
  }
  return node;
}

function changesNode(doc, model) {
  const changes = model.blocks.changes;
  const node = block(doc, 'changes', changes.headText);
  if (changes.emptyText) node.append(el(doc, 'p', 'project-page-empty', changes.emptyText));
  if (changes.rows.length) {
    const rows = el(doc, 'ol', 'project-page-history');
    for (const row of changes.rows) {
      const item = el(doc, 'li', `project-page-change${row.isNew ? ' is-new' : ''}`);
      item.dataset.seq = String(row.seq);
      item.append(el(doc, 'span', 'project-page-change-text', row.text));
      item.append(el(doc, 'span', 'project-page-change-who', row.who));
      if (row.queued) item.append(el(doc, 'span', 'project-page-change-who', 'delivered late'));
      if (row.age) item.append(el(doc, 'span', 'project-page-age', row.age));
      rows.append(item);
    }
    node.append(rows);
  }
  if (changes.older) node.append(actionButton(doc, 'project-page-older', 'Older changes', { pageAction: 'older', before: changes.older }));
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// A funnel drawn in the text's colour (there is no funnel emoji).
function funnelIcon(doc) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'project-funnel-icon');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M2 3h12l-4.5 5.5V13l-3 1.5v-6z');
  svg.append(path);
  return svg;
}

/**
 * A funnel button that opens a filter popover (`popover`: its id). `funnel`
 * as funnelModel gives it: lit while filtered, with the count it hides.
 */
export function funnelButton(doc, { className = '', label = 'Filter', popover = '', expanded = false, funnel = {}, data = {} } = {}) {
  const button = actionButton(doc, `project-funnel${className ? ` ${className}` : ''}${funnel.active ? ' is-filtered' : ''}`, undefined, data);
  button.append(funnelIcon(doc));
  if (funnel.active && funnel.count > 0) button.append(el(doc, 'span', 'project-funnel-count', String(funnel.count)));
  button.setAttribute('aria-label', funnel.active ? `${label} (filtered)` : label);
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', String(expanded));
  if (popover) button.setAttribute('aria-controls', popover);
  button.title = funnel.title || label;
  return button;
}

// An icon button of the pinned bar: the emoji its face, the words its name.
function toolbarIcon(doc, className, icon, label, data) {
  const button = actionButton(doc, `${className} project-page-icon`, icon, data);
  button.setAttribute('aria-label', label);
  button.title = label;
  return button;
}

export const ADD_MILESTONE_LABEL = 'Add milestone';

// Add milestone in the pinned bar: a + and its words, on a phone the + alone.
function addMilestoneButton(doc) {
  const button = actionButton(doc, 'project-page-add-milestone', undefined, { pageAction: 'add-milestone' });
  const plus = el(doc, 'span', 'project-page-add-icon', '+');
  plus.setAttribute('aria-hidden', 'true');
  button.append(plus, el(doc, 'span', 'project-page-add-text', ADD_MILESTONE_LABEL));
  button.setAttribute('aria-label', ADD_MILESTONE_LABEL);
  button.setAttribute('aria-haspopup', 'dialog');
  button.title = ADD_MILESTONE_LABEL;
  return button;
}

export const SETTINGS_GEAR_LABEL = 'Project settings';

// The ⚙ that opens the project's settings dialog; a dot while the project moves.
function settingsGear(doc, { moving = false } = {}) {
  const button = toolbarIcon(doc, `project-page-settings${moving ? ' is-moving' : ''}`, '⚙️', SETTINGS_GEAR_LABEL, { pageAction: 'settings' });
  button.setAttribute('aria-haspopup', 'dialog');
  if (moving) {
    button.append(el(doc, 'span', 'project-page-gear-dot'));
    button.title = `${SETTINGS_GEAR_LABEL} · the project is moving`;
    button.setAttribute('aria-label', `${SETTINGS_GEAR_LABEL} (the project is moving)`);
  }
  return button;
}

export const PAGE_FILTER_POPOVER_ID = 'project-page-filter-popover';

/**
 * A filter popover (the page's funnel, a milestone's): a search field on top,
 * then `options` as radio items (`type` 'radio') or checkboxes, each `{
 * value, label, hint, count, checked }`, then `actions` (`{ id, label }`
 * buttons, data-filter-action). It sits outside the page, so a repaint keeps
 * what is typed; updateFilterPopover sets its choices and counts in place.
 */
export function filterPopoverNode(doc, { id, label, searchLabel, placeholder = '', search = '', type = 'radio', name, legend = 'Show', options = [], actions = [] }) {
  const node = el(doc, 'div', 'project-filter-popover');
  node.id = id;
  node.setAttribute('role', 'dialog');
  node.setAttribute('aria-label', label);
  const input = doc.createElement('input');
  input.type = 'search';
  input.className = 'project-filter-search';
  input.setAttribute('aria-label', searchLabel);
  input.placeholder = placeholder;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.value = search;
  const set = el(doc, 'fieldset', 'project-filter-options');
  set.append(el(doc, 'legend', 'project-filter-legend', legend));
  for (const option of options) {
    const row = el(doc, 'label', 'project-filter-option');
    const choice = doc.createElement('input');
    choice.type = type === 'checkbox' ? 'checkbox' : 'radio';
    choice.name = name;
    choice.value = option.value;
    choice.checked = option.checked === true;
    row.append(choice, el(doc, 'span', 'project-filter-option-label', option.label));
    if (option.hint) row.append(el(doc, 'span', 'project-filter-option-hint', option.hint));
    row.append(el(doc, 'span', 'project-filter-option-count', String(option.count ?? '')));
    set.append(row);
  }
  node.append(input, set);
  if (actions.length) {
    const row = el(doc, 'div', 'project-filter-actions');
    for (const action of actions) row.append(actionButton(doc, 'project-filter-action', action.label, { filterAction: action.id }));
    node.append(row);
  }
  return node;
}

/** Sets a filter popover's choices (checked) and counts in place, from `options` as filterPopoverNode takes them. */
export function updateFilterPopover(node, options = []) {
  for (const option of options) {
    const choice = [...node.querySelectorAll('.project-filter-option > input')].find((input) => input.value === option.value);
    if (!choice) continue;
    choice.checked = option.checked === true;
    const count = choice.parentElement.querySelector('.project-filter-option-count');
    if (count) count.textContent = String(option.count ?? '');
  }
}

/**
 * The page's DOM. `page` the route's answer, or null while it loads;
 * `failed` a refusal to show instead (with `openThere`, the relay a moved
 * project went to); `settings(doc, page)` what the page shows of the
 * settings, or null: `{ gear, status }`, the ⚙ that opens them (`gear.moving`
 * gives it a dot) and a moving project's move under the head;
 * `unfolded` the ids of the slices shown unfolded (every other one folded);
 * `filterMode`, `shownAnyway` and `search` what the page funnel leaves out
 * (pageModel); `filterOpen` whether its popover is open. `sliceFilters` and
 * `shownSlices` what the milestones' funnels leave out (pageModel);
 * `milestoneFilterOpen` the id of the milestone whose funnel's popover is open.
 * A paired relay's page: `allowed` the owner ops its home allows (pageModel),
 * `homeLink` `{ name, url }` the "Do this on <home>" link in the settings'
 * place, and `offline` true while it is shown as it was, greyed, with
 * `readOnlyText` its banner.
 */
export function renderProjectPage(doc, page, { lastSeen = null, now = Date.now(), selfNow = now, failed = '', openThere = '', formatDate, formatTime, settings = null, unfolded = null, filterMode = 'all', shownAnyway = null, search = '', filterOpen = false, sliceFilters = null, shownSlices = null, milestoneFilterOpen = '', allowed = null, readOnlyText = '', homeLink = null, offline = false } = {}) {
  const root = el(doc, 'div', `project-page${offline && page && !failed ? ' is-offline' : ''}`);
  const bar = el(doc, 'div', 'project-page-toolbar');
  bar.append(actionButton(doc, 'project-page-back', '← Projects', { pageAction: 'back' }));
  root.append(bar);
  if (failed || !page) {
    root.append(el(doc, 'p', 'projects-message', failed || 'Loading the project…'));
    const url = openThereUrl(openThere);
    if (url) root.append(openThereLink(doc, url));
    return root;
  }
  const model = pageModel(page, { lastSeen, now, selfNow, formatDate, formatTime, filterMode, shownAnyway, search, sliceFilters, shownSlices, allowed, readOnlyText });
  root.dataset.projectId = model.id;
  const kit = settings?.(doc, page) || null;
  const actions = el(doc, 'div', 'project-page-toolbar-actions');
  if (model.addMilestone) actions.append(addMilestoneButton(doc));
  actions.append(funnelButton(doc, { className: 'project-page-filter project-page-icon', popover: PAGE_FILTER_POPOVER_ID, expanded: filterOpen, funnel: model.blocks.milestones.funnel, data: { pageAction: 'page-filter' } }));
  if (kit?.gear) actions.append(settingsGear(doc, kit.gear));
  const homeUrl = homeLink ? openThereUrl(homeLink.url) : '';
  if (homeUrl) {
    const link = openThereLink(doc, homeUrl, `Do this on ${toText(homeLink.name) || 'its home'}`);
    link.classList.add('project-page-home-link');
    link.title = 'Settings, closing a milestone and more are done on the project\'s home relay.';
    actions.append(link);
  }
  actions.append(toolbarIcon(doc, 'project-page-refresh', '🔄', 'Refresh', { pageAction: 'refresh' }));
  bar.append(actions);
  const head = el(doc, 'header', 'project-page-head');
  const title = el(doc, 'h2', 'project-page-name', model.name);
  head.append(title, el(doc, 'span', 'project-state', model.stateText));
  if (model.warningsText) head.append(el(doc, 'span', 'project-warn-badge', model.warningsText));
  if (model.readOnlyText) head.append(el(doc, 'p', 'project-page-read-only', model.readOnlyText));
  if (page.importPending === true && !allowed) {
    // An import's draft (its home's alone): Discard, and Confirm once proposed, as on its Inbox card.
    const answer = el(doc, 'div', 'project-page-import');
    const data = { projectId: model.id, key: page.project?.key };
    if (model.blocks.waiting.importState === 'proposed') answer.append(actionButton(doc, 'project-page-import-answer', 'Confirm', { ...data, pageAction: 'import-confirm' }));
    answer.append(actionButton(doc, 'project-page-import-answer', 'Discard', { ...data, pageAction: 'import-discard' }));
    head.append(answer);
  }
  if (model.progress) head.append(progressNode(doc, model.progress));
  for (const [slot, value] of Object.entries(model.slots)) {
    const node = el(doc, 'div', `project-page-slot project-page-${slot}`);
    node.dataset.slot = slot;
    const text = Array.isArray(value) ? value.join(' · ') : value;
    node.textContent = text;
    node.hidden = !text;
    head.append(node);
  }
  if (model.projectLinks.length) head.append(linksNode(doc, model.projectLinks));
  root.append(head);
  if (kit?.status) root.append(kit.status);
  root.append(milestonesNode(doc, model, { unfolded: new Set(unfolded || []), milestoneFilterOpen }), waitingNode(doc, model, { now }), runningNode(doc, model), usageNode(doc, model), changesNode(doc, model));
  return root;
}

// The page's look; project-page-ui.js adds it once. The Inbox's card look
// (the Verify cards) is the page's own already.
export const PROJECT_PAGE_CSS = `
  .project-row[data-project-id]:not(.is-read-only) .project-name { cursor: pointer; text-decoration: underline; text-decoration-color: var(--border); }
  .project-page { display: grid; gap: calc(12px * var(--ui-scale)); padding: calc(4px * var(--ui-scale)) 0 calc(16px * var(--ui-scale)); min-width: 0; overflow-wrap: anywhere; }
  /* Back and Refresh stay at the top of the transcript's scroller while the
     page scrolls under them. The margins reach over #messages' padding (and
     the page's own 4 px) and the padding gives it back, so the buttons sit
     where they would unpinned; top cancels #messages' padding-top (sticky
     insets start at the padding edge). Keep both at #messages' padding, here
     and in the phone block. */
  .project-page-toolbar {
    display: flex; justify-content: space-between; gap: calc(8px * var(--ui-scale));
    position: sticky; top: calc(-10px * var(--ui-scale)); z-index: 3; background: var(--bg);
    margin: calc(-14px * var(--ui-scale)) calc(-10px * var(--ui-scale)) calc(-6px * var(--ui-scale));
    padding: calc(14px * var(--ui-scale)) calc(10px * var(--ui-scale)) calc(6px * var(--ui-scale));
  }
  .project-page-toolbar.is-scrolled { box-shadow: 0 1px 0 var(--border), 0 2px 6px rgb(0 0 0 / 0.18); }
  .project-page-toolbar-actions { display: flex; gap: calc(6px * var(--ui-scale)); align-items: center; }
  .project-page-toolbar button, .project-page-check-again, .project-page-older, .project-page-session,
  .project-page-import-answer, .project-reopen-actions button {
    background: var(--bg3); color: var(--text); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale));
    padding: calc(3px * var(--ui-scale)) calc(8px * var(--ui-scale)); font-size: var(--fs-meta-sm); cursor: pointer; max-width: 100%;
    overflow-wrap: anywhere; text-align: left;
  }
  .project-page-toolbar button:hover, .project-page-check-again:hover, .project-page-older:hover, .project-page-session:hover,
  .project-page-import-answer:hover, .project-reopen-actions button:hover { border-color: var(--accent); color: var(--accent); }
  .project-page-toolbar button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  /* The bar's icon buttons: square, one size, the icon centred. */
  .project-page-toolbar .project-page-icon {
    position: relative; display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box;
    width: calc(32px * var(--ui-scale)); height: calc(32px * var(--ui-scale)); padding: 0; line-height: 1; text-align: center;
  }
  .project-page-gear-dot {
    position: absolute; top: calc(-4px * var(--ui-scale)); right: calc(-4px * var(--ui-scale));
    width: calc(10px * var(--ui-scale)); height: calc(10px * var(--ui-scale)); border-radius: 50%;
    background: var(--warn); border: 2px solid var(--bg); box-sizing: content-box;
  }
  .project-funnel-icon { width: calc(15px * var(--ui-scale)); height: calc(15px * var(--ui-scale)); fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linejoin: round; }
  /* Filtered: the accent's edge, and how many it leaves out. */
  .project-funnel.is-filtered { border-color: var(--accent); color: var(--accent); background: color-mix(in srgb, var(--accent) 14%, var(--bg3)); }
  .project-funnel-count {
    position: absolute; top: calc(-6px * var(--ui-scale)); right: calc(-6px * var(--ui-scale));
    min-width: calc(16px * var(--ui-scale)); height: calc(16px * var(--ui-scale)); padding: 0 calc(3px * var(--ui-scale)); box-sizing: border-box;
    border-radius: 999px; background: var(--accent); color: var(--bg); font-size: var(--fs-meta-xs); font-weight: 700; line-height: calc(16px * var(--ui-scale)); text-align: center;
  }
  /* A filter popover: under its funnel, outside the page (project-page-ui.js places it). */
  .project-filter-popover {
    position: fixed; z-index: 30; box-sizing: border-box; display: grid; gap: calc(8px * var(--ui-scale));
    width: min(calc(280px * var(--ui-scale)), calc(100vw - 16px)); max-height: calc(100dvh - 16px); overflow: auto;
    background: var(--bg2); color: var(--text); border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale));
    padding: calc(10px * var(--ui-scale)); box-shadow: 0 6px 20px rgb(0 0 0 / 0.3); font-size: var(--fs-meta-sm);
  }
  .project-filter-search {
    width: 100%; box-sizing: border-box; font: inherit; background: var(--bg); color: var(--text);
    border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale)); padding: calc(5px * var(--ui-scale)) calc(7px * var(--ui-scale));
  }
  .project-filter-options { display: grid; gap: calc(2px * var(--ui-scale)); margin: 0; padding: 0; border: 0; min-width: 0; }
  .project-filter-legend { padding: 0; margin-bottom: calc(2px * var(--ui-scale)); color: var(--muted); font-size: var(--fs-meta-xs); }
  .project-filter-option {
    display: flex; align-items: center; gap: calc(6px * var(--ui-scale)); cursor: pointer;
    padding: calc(3px * var(--ui-scale)) calc(4px * var(--ui-scale)); border-radius: calc(4px * var(--ui-scale));
  }
  .project-filter-option:hover { background: var(--bg3); }
  .project-filter-option-hint { color: var(--muted); font-size: var(--fs-meta-xs); }
  .project-filter-option-count { margin-left: auto; color: var(--muted); font-variant-numeric: tabular-nums; }
  .project-filter-actions { display: flex; gap: calc(6px * var(--ui-scale)); }
  .project-filter-action {
    background: var(--bg3); color: var(--text); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale));
    padding: calc(3px * var(--ui-scale)) calc(8px * var(--ui-scale)); font-size: var(--fs-meta-sm); cursor: pointer;
  }
  .project-filter-action:hover { border-color: var(--accent); color: var(--accent); }
  .project-filter-popover :focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .project-page-toolbar .project-page-add-milestone {
    display: inline-flex; align-items: center; gap: calc(4px * var(--ui-scale)); box-sizing: border-box;
    height: calc(32px * var(--ui-scale)); white-space: nowrap;
  }
  .project-page-add-icon { font-size: 1.25em; line-height: 1; }
  /* A head's right part: a strip of its own, outside the summary and the
     slice's head, its buttons at the top; a tap in it that misses a button
     does nothing. The head ends where the strip starts (a margin, not a
     padding, so the summary does not reach under it). */
  .project-head-tools {
    position: absolute; top: 0; right: 0; box-sizing: border-box; cursor: default;
    display: flex; gap: calc(4px * var(--ui-scale)); justify-content: flex-end; align-items: flex-start;
  }
  .project-milestone { position: relative; --milestone-tools: calc(40px * var(--ui-scale)); }
  .project-milestone.has-two-tools { --milestone-tools: calc(74px * var(--ui-scale)); }
  .project-milestone.has-three-tools { --milestone-tools: calc(108px * var(--ui-scale)); }
  .project-milestone.has-tools > .project-milestone-fold > .project-milestone-head { margin-right: var(--milestone-tools); }
  .project-milestone-tools {
    width: calc(var(--milestone-tools) + 9px * var(--ui-scale)); min-height: calc(34px * var(--ui-scale));
    padding: calc(5px * var(--ui-scale)) calc(6px * var(--ui-scale)) 0 0;
  }
  /* The milestone's and the slice's ⋮: one size. */
  .project-milestone-menu, .project-milestone-filter, .project-milestone-fold-all, .project-slice-menu {
    position: relative; display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box;
    min-width: calc(28px * var(--ui-scale)); height: calc(24px * var(--ui-scale)); line-height: 1; text-align: center !important;
  }
  .project-milestone-menu, .project-milestone-filter, .project-milestone-fold-all, .project-slice-menu {
    background: var(--bg3); color: var(--text); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale));
    padding: calc(3px * var(--ui-scale)) calc(8px * var(--ui-scale)); font-size: var(--fs-meta-sm); cursor: pointer;
  }
  .project-milestone-filter, .project-milestone-fold-all { padding: 0 calc(6px * var(--ui-scale)); }
  .project-fold-all-icon { width: calc(15px * var(--ui-scale)); height: calc(15px * var(--ui-scale)); fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
  .project-milestone-menu:hover, .project-milestone-filter:hover, .project-milestone-fold-all:hover, .project-slice-menu:hover { border-color: var(--accent); color: var(--accent); }
  .project-milestone-menu:focus-visible, .project-milestone-filter:focus-visible, .project-milestone-fold-all:focus-visible, .project-slice-menu:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .project-milestone-no-match { margin-top: calc(6px * var(--ui-scale)); }
  ${RELEASES_CSS}
  .project-reopen-note[readonly] { color: var(--muted); }
  /* A slice's ⋮: in a strip down the row's right edge, in the room the row leaves it. */
  .project-slice.has-menu { position: relative; padding-right: calc(38px * var(--ui-scale)); }
  .project-slice-tools { bottom: 0; width: calc(38px * var(--ui-scale)); padding: calc(3px * var(--ui-scale)) calc(4px * var(--ui-scale)) 0 0; }
  /* A link's Remove: a small × after it. */
  .project-link-remove {
    background: none; color: var(--muted); border: 1px solid transparent; border-radius: calc(4px * var(--ui-scale));
    padding: 0 calc(5px * var(--ui-scale)); font-size: var(--fs-meta-sm); line-height: 1.2; cursor: pointer;
  }
  .project-link-remove:hover { color: var(--danger); border-color: var(--danger); }
  .project-link-remove:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .project-reopen-dialog :focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  /* The Reopen dialog: modal, centred (the page resets every margin to 0), in the page's colours, within a phone's width. */
  .project-reopen-dialog {
    margin: auto; width: min(calc(440px * var(--ui-scale)), calc(100vw - 24px)); max-height: calc(100dvh - 24px); box-sizing: border-box; overflow: auto;
    background: var(--bg2); color: var(--text); border: 1px solid var(--border); border-radius: calc(10px * var(--ui-scale));
    padding: calc(14px * var(--ui-scale)); overflow-wrap: anywhere;
  }
  .project-reopen-dialog::backdrop { background: rgb(0 0 0 / 0.45); }
  .project-reopen-form { display: grid; gap: calc(8px * var(--ui-scale)); }
  .project-reopen-title { margin: 0; font-size: var(--fs-meta-md); }
  .project-reopen-lead, .project-reopen-state-hint { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); }
  .project-reopen-states { display: grid; gap: calc(6px * var(--ui-scale)); margin: 0; padding: calc(6px * var(--ui-scale)) calc(8px * var(--ui-scale)); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale)); }
  .project-reopen-states legend { padding: 0 calc(4px * var(--ui-scale)); font-size: var(--fs-meta-sm); }
  .project-reopen-state { display: grid; grid-template-columns: auto 1fr; column-gap: calc(6px * var(--ui-scale)); align-items: baseline; cursor: pointer; }
  .project-reopen-state-hint { grid-column: 2; }
  .project-reopen-note-label { font-size: var(--fs-meta-sm); }
  .project-reopen-note {
    width: 100%; box-sizing: border-box; resize: vertical; font: inherit; background: var(--bg); color: var(--text);
    border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale)); padding: calc(6px * var(--ui-scale));
  }
  /* The Move dialog shares the Reopen dialog's frame; its two lists fill the width. */
  .project-move-select {
    width: 100%; box-sizing: border-box; font: inherit; background: var(--bg); color: var(--text);
    border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale)); padding: calc(4px * var(--ui-scale));
  }
  .project-reopen-error { margin: 0; color: var(--danger); font-size: var(--fs-meta-sm); }
  .project-reopen-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: calc(8px * var(--ui-scale)); }
  .project-reopen-actions .project-reopen-submit { border-color: var(--accent); }
  .project-page-head { display: grid; gap: calc(6px * var(--ui-scale)); }
  .project-page-import { display: flex; flex-wrap: wrap; gap: calc(8px * var(--ui-scale)); }
  .project-page-name { margin: 0; font-size: var(--fs-title, 1.1em); }
  .project-page-read-only, .project-page-slot { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); }
  /* A paired relay's page while its home is offline: as it was, greyed. */
  .project-page.is-offline > :not(.project-page-toolbar) { opacity: 0.6; filter: grayscale(1); }
  .project-page-home-link { align-self: center; font-size: var(--fs-meta-sm); white-space: nowrap; }
  .project-page-block { display: grid; gap: calc(6px * var(--ui-scale)); padding-top: calc(6px * var(--ui-scale)); border-top: 1px solid var(--border); }
  .project-page-block-title { margin: 0; font-size: var(--fs-meta-md); }
  .project-page-empty, .project-page-note, .project-usage-empty { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); }
  .project-milestone-fold { border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2); padding: calc(6px * var(--ui-scale)) calc(8px * var(--ui-scale)); }
  .project-milestone-fold.is-closed { opacity: 0.8; }
  .project-milestone-head { display: flex; flex-wrap: wrap; gap: calc(8px * var(--ui-scale)); align-items: baseline; cursor: pointer; font-weight: 600; }
  .project-milestone-closed, .project-milestone-progress { color: var(--muted); font-weight: 400; font-size: var(--fs-meta-sm); }
  .project-milestone-progress .project-bar { flex: 0 0 calc(80px * var(--ui-scale)); }
  /* Activity: a spinner (a static dot with reduced motion) or a check, in a
     slot of one width whether a mark is in it or not. */
  .project-activity-slot {
    display: inline-flex; flex: 0 0 auto; align-self: center; justify-content: center; align-items: center;
    width: calc(14px * var(--ui-scale)); height: calc(14px * var(--ui-scale));
  }
  .project-activity-spinner {
    box-sizing: border-box; width: calc(11px * var(--ui-scale)); height: calc(11px * var(--ui-scale)); border-radius: 50%;
    border: calc(2px * var(--ui-scale)) solid color-mix(in srgb, var(--accent) 30%, transparent); border-top-color: var(--accent);
    animation: project-activity-spin 0.9s linear infinite;
  }
  .project-activity-done { color: var(--success); font-weight: 700; line-height: 1; }
  @keyframes project-activity-spin { to { transform: rotate(360deg); } }
  .project-slices, .project-page-cards, .project-page-sessions, .project-page-history, .project-page-links { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(6px * var(--ui-scale)); }
  .project-slices { margin-top: calc(6px * var(--ui-scale)); }
  .project-slice { display: grid; gap: calc(3px * var(--ui-scale)); padding: calc(6px * var(--ui-scale)); border-radius: calc(6px * var(--ui-scale)); background: var(--bg); }
  /* A slice folds to its head and owner line. The head is the button that
     unfolds it, its chevron in a gutter every slice keeps, folding or not,
     so the rows line up. Only the head toggles; the owner line's Open does not. */
  .project-slice { padding-left: calc(20px * var(--ui-scale)); }
  button.project-slice-head {
    position: relative; width: 100%; margin: 0; padding: 0; border: 0; background: none; color: inherit;
    font: inherit; line-height: inherit; text-align: left; cursor: pointer;
  }
  button.project-slice-head::before {
    content: '▸'; position: absolute; left: calc(-16px * var(--ui-scale)); width: calc(12px * var(--ui-scale));
    font-size: 1.15em; text-align: center; color: var(--muted); transition: transform 0.12s ease;
  }
  button.project-slice-head[aria-expanded="true"]::before { transform: rotate(90deg); }
  button.project-slice-head:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: calc(4px * var(--ui-scale)); }
  .project-slice-fold-warn {
    display: inline-flex; align-self: center; justify-content: center; align-items: center; box-sizing: border-box;
    width: calc(15px * var(--ui-scale)); height: calc(15px * var(--ui-scale)); border: 1px solid currentColor; border-radius: 50%;
    color: var(--warn); font-size: var(--fs-meta-xs); font-weight: 700; line-height: 1;
  }
  button.project-slice-head[aria-expanded="true"] .project-slice-fold-warn { display: none; }
  .project-slice-body { display: grid; gap: calc(3px * var(--ui-scale)); min-width: 0; }
  .project-slice-body[hidden] { display: none; }
  .project-slice-head, .project-page-card, .project-page-session-row, .project-page-change { display: flex; flex-wrap: wrap; gap: calc(6px * var(--ui-scale)); align-items: baseline; min-width: 0; }
  .project-slice-chip, .project-page-card-kind { padding: 0 calc(6px * var(--ui-scale)); border: 1px solid var(--border); border-radius: 999px; font-size: var(--fs-meta-xs); white-space: nowrap; }
  .project-slice.is-verified .project-slice-chip { border-color: var(--accent); color: var(--accent); }
  .project-slice.is-dropped { opacity: 0.7; }
  .project-slice-key, .project-page-card-slice { font-family: var(--font-mono, monospace); font-size: var(--fs-meta-sm); }
  .project-slice-title { min-width: 0; }
  .project-slice-waits { color: var(--accent); font-size: var(--fs-meta-xs); font-weight: 600; }
  .project-slice-merged { color: var(--muted); font-size: var(--fs-meta-xs); font-weight: 600; }
  .project-slice-merged.is-pending { font-style: italic; }
  .project-slice-owner, .project-slice-target, .project-slice-commit, .project-slice-check, .project-page-relay, .project-page-age, .project-page-change-who, .project-page-session-state {
    color: var(--muted); font-size: var(--fs-meta-sm);
  }
  .project-slice-check.is-missing, .project-slice-check.is-not_on_target { color: var(--danger); }
  .project-page-head > .project-warn-badge { justify-self: start; }
  .project-page-warnings:not([hidden]) { color: var(--warn); }
  .project-slice-warnings { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(2px * var(--ui-scale)); color: var(--warn); font-size: var(--fs-meta-sm); }
  .project-slice-dismissed { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(2px * var(--ui-scale)); color: var(--muted); font-size: var(--fs-meta-sm); }
  .project-page-warning-dismiss, .project-page-warning-undismiss { font: inherit; color: var(--text); background: none; border: 1px solid var(--border); border-radius: calc(4px * var(--ui-scale)); padding: 0 calc(6px * var(--ui-scale)); cursor: pointer; }
  ${CONTRIBUTORS_CSS}
  ${LIVE_CSS}
  .project-slice-note { margin: 0; white-space: pre-wrap; font-size: var(--fs-meta-sm); }
  .project-page-session-row.is-working .project-page-session-state { color: var(--accent); font-weight: 600; }
  .project-page-session-row.is-stale { opacity: 0.6; }
  .project-page-session-group {
    padding: 0 calc(6px * var(--ui-scale)); border: 1px solid var(--border); border-radius: 999px;
    color: var(--muted); font-size: var(--fs-meta-xs); min-width: 0; overflow-wrap: anywhere;
  }
  .project-page-change.is-new .project-page-change-text { font-weight: 600; }
  .project-page-open-there { color: var(--accent); font-size: var(--fs-meta-sm); }
  .project-usage-totals { margin: 0; font-size: var(--fs-meta-sm); }
  /* Fixed layout, the label column a set share: the columns line up from table to table. */
  .project-usage-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: var(--fs-meta-sm); font-variant-numeric: tabular-nums; }
  .project-usage-table caption { text-align: left; font-weight: 600; padding-bottom: calc(3px * var(--ui-scale)); }
  .project-usage-table th, .project-usage-table td { padding: calc(3px * var(--ui-scale)) calc(6px * var(--ui-scale)); border-bottom: 1px solid var(--border); text-align: right; vertical-align: top; }
  .project-usage-table th { color: var(--muted); font-weight: 400; }
  .project-usage-table th:first-child, .project-usage-table td:first-child { text-align: left; }
  .project-usage-table th:first-child { width: 32%; }
  .project-usage-table tr.is-loose .project-usage-label { font-style: italic; }
  .project-usage-table tr.is-current .project-usage-label { font-weight: 600; }
  .project-usage-sub { display: block; color: var(--muted); font-size: var(--fs-meta-xs); font-weight: 400; }
  .project-usage-relays { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(2px * var(--ui-scale)); color: var(--muted); font-size: var(--fs-meta-sm); }
  /* A slice's head lights up only where a pointer hovers: a tap on a phone
     leaves :hover behind. */
  @media (hover: hover) {
    button.project-slice-head:hover::before, button.project-slice-head:hover .project-slice-title { color: var(--accent); }
  }
  @media (prefers-reduced-motion: reduce) {
    .project-activity-spinner { animation: none; border: 0; background: var(--accent); width: calc(8px * var(--ui-scale)); height: calc(8px * var(--ui-scale)); }
    button.project-slice-head::before { transition: none; }
  }
  @media (max-width: 680px) {
    .project-page-toolbar {
      top: calc(-6px * var(--ui-scale));
      margin: calc(-10px * var(--ui-scale)) calc(-6px * var(--ui-scale)) calc(-6px * var(--ui-scale));
      padding: calc(10px * var(--ui-scale)) calc(6px * var(--ui-scale)) calc(6px * var(--ui-scale));
    }
    /* A finger's size from the width the phone offsets start at. */
    .project-page-toolbar button, .project-reopen-actions button { min-height: 44px; min-width: 44px; }
    .project-move-select { min-height: 44px; }
    /* 16 px text: a phone does not zoom in on the field it types into. */
    .project-filter-search { min-height: 44px; font-size: 16px; }
    .project-filter-option, .project-filter-action { min-height: 44px; }
    /* The + alone, square like the bar's icons; the words stay its name. */
    .project-page-toolbar .project-page-add-milestone { height: auto; justify-content: center; padding: 0; }
    .project-page-add-text { display: none; }
    /* The ⋮ menus and the milestone funnels stay low, like the fold marks, so
       they do not make rows taller; a wider face keeps them easy to hit. */
    .project-slice.has-menu { padding-right: 48px; }
    .project-slice-tools { width: 48px; padding: 4px 4px 0 0; }
    .project-slice-menu { min-height: 24px; min-width: 38px; }
    .project-link-remove { min-height: 44px; min-width: 44px; }
    .project-milestone { --milestone-tools: 46px; }
    .project-milestone.has-two-tools { --milestone-tools: 88px; }
    .project-milestone.has-three-tools { --milestone-tools: 130px; }
    .project-milestone-tools { padding: 3px 4px 0 0; }
    .project-milestone-menu { min-height: 24px; min-width: 38px; }
    .project-milestone-filter, .project-milestone-fold-all { min-height: 24px; min-width: 38px; }
    .project-milestone.has-tools > .project-milestone-fold > .project-milestone-head { align-items: center; min-height: calc(26px - 6px * var(--ui-scale)); }
  }
  /* Drag and drop (project-page-drag.mjs): a line where the row lands. */
  .project-slices[data-slice-drag="on"] > .project-slice > .project-slice-head,
  .project-milestone-head[data-milestone-drag="on"] { touch-action: pan-y; }
  /* While a row is dragged, nothing selects text; outside a drag the heads' text selects as ever. */
  .project-page-dragging, .project-page-dragging * { cursor: grabbing; user-select: none; -webkit-user-select: none; }
  .project-drag-source { opacity: 0.35; }
  .project-drag-lifted { box-shadow: 0 0 0 2px var(--accent); border-radius: calc(8px * var(--ui-scale)); }
  .project-drag-ghost {
    position: fixed; z-index: 12900; margin: 0; pointer-events: none; list-style: none;
    background: var(--bg2); border: 1px solid var(--accent); border-radius: calc(8px * var(--ui-scale));
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45); opacity: 0.95; will-change: transform;
  }
  .project-drop-before, .project-drop-after { position: relative; }
  .project-drop-before::before, .project-drop-after::after {
    content: ''; position: absolute; left: calc(4px * var(--ui-scale)); right: calc(4px * var(--ui-scale)); height: calc(3px * var(--ui-scale));
    border-radius: calc(2px * var(--ui-scale)); background: var(--accent); pointer-events: none;
  }
  .project-drop-before::before { top: calc(-4px * var(--ui-scale)); }
  .project-drop-after::after { bottom: calc(-4px * var(--ui-scale)); }
  @media (max-width: 640px) {
    .project-slice-title { flex-basis: 100%; }
    /* The usage tables stack: one card per line, each value with its label. */
    .project-usage-table thead { display: none; }
    .project-usage-table caption { display: block; }
    .project-usage-table, .project-usage-table tbody, .project-usage-table tr, .project-usage-table td { display: block; width: 100%; box-sizing: border-box; }
    .project-usage-table tr { border-bottom: 1px solid var(--border); padding: calc(4px * var(--ui-scale)) 0; }
    .project-usage-table td { border: 0; display: flex; flex-wrap: wrap; justify-content: space-between; gap: calc(8px * var(--ui-scale)); padding: calc(1px * var(--ui-scale)) 0; }
    .project-usage-table td::before { content: attr(data-label); color: var(--muted); text-align: left; }
    .project-usage-table td.project-usage-label { display: block; font-weight: 600; }
    .project-usage-table td.project-usage-label::before { content: none; }
    .project-usage-table td .project-usage-sub { flex-basis: 100%; text-align: right; }
    .project-usage-table td.project-usage-label .project-usage-sub { text-align: left; }
  }
`;

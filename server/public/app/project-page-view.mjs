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
// funnel's choice of milestones (all, unfinished or finished) and of release
// groups (all, open or released, project-page-filter.mjs), and each
// milestone funnel's choice of slice states, all until made. The funnels'
// searches are the page's only, never kept.

import { buildVerificationItem, formatInboxAge, inboxSessionUrl } from './inbox-view.mjs';
import { formatPausedUntil, openThereUrl, progressView, projectStateText } from './projects-view.mjs';
import { projectImportState, projectImportStateNote } from './project-import-view.mjs';
import { RELEASES_CSS, releaseMergedText, releaseNesting, releaseShippedText, singlesFoldId } from './project-page-releases.mjs';
import { markReleaseDrag, releaseOrderHint, releaseOrderSorted } from './project-release-order.mjs';
import { releaseMergedStale } from './project-merged-mark.mjs';
import { CONTRIBUTORS_CSS, chainRoots, contributorModel, contributorsNode, isVerifying, shownContributors } from './project-page-contributors.mjs';
import { ACTIVE_MARK, DONE_MARK, LIVE_CSS, RUNNING_MARK, VERIFYING_MARK, activitySlot, agentsActiveNode, liveModel, liveNode, liveWhere } from './project-page-live.mjs';
import { PAGE_FILTER_POPOVER_ID, funnelButton, releaseFilter, releaseHiddenText, releaseModeOf } from './project-page-filter.mjs';
import { PROJECT_USAGE_CSS, USAGE_BUTTON_LABEL, itemUsage, itemUsageText, usageTimeText } from './project-usage-modal.mjs';
import { t, tp } from './i18n-core.mjs';

// common.sep.label: a language sets its own label punctuation ("label: value"); English keeps RC3's.
const sepLabel = (label, value) => t('common.sep.label', '{label}: {value}', { label, value });

export { USAGE_GEMINI_PLAN_NOTE, USAGE_GROK_NOTE, usageCostText, usageTimeText, usageTokenText } from './project-usage-modal.mjs';

export { PAGE_FILTER_POPOVER_ID, filterPopoverNode, funnelButton, updateFilterPopover } from './project-page-filter.mjs';

// The usage is no block of the page: its 📈 modal (project-usage-modal.mjs).
export const PROJECT_PAGE_BLOCKS = Object.freeze(['milestones', 'waiting', 'running', 'changes']);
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

// The state id stays the value; only its words are translated.
const SLICE_STATE_TEXT = Object.freeze({
  planned: t('project.state.planned', 'Planned'),
  ready: t('project.state.ready', 'Ready'),
  in_progress: t('project.state.inProgress', 'In progress'),
  implemented: t('project.state.implemented', 'Implemented'),
  verified: t('project.state.verified', 'Verified'),
  dropped: t('project.state.dropped', 'Dropped'),
});
// The states a milestone's funnel offers, in this order.
export const SLICE_STATES = Object.freeze(Object.keys(SLICE_STATE_TEXT));
// A milestone's funnel's choice of states, per relay and project.
export const SLICE_STATES_PREFIX = 'oar.projectPage.sliceStates.';
// Projects whose milestones show fewer than every state; the least recently changed go first.
export const SLICE_STATES_MAX = 200;
// The face of the milestone's and the slice's menu buttons.
export const MENU_MARK = '⋮';
export const NO_SLICE_MATCHES_TEXT = t('project.slices.noMatch', 'No slice matches');
const CHECK_TEXT = Object.freeze({
  ok: t('project.check.ok', 'on the target branch'),
  not_on_target: t('project.check.notOnTarget', 'not on the target branch'),
  missing: t('project.check.missing', 'not found in the checkout'),
  pending: t('project.check.pending', 'not checked yet'),
});
const WHO_TEXT = Object.freeze({
  owner: t('project.who.owner', 'You'),
  home_agent: t('project.who.homeAgent', 'An agent here'),
  paired_agent: t('project.who.pairedAgent', 'An agent on a paired relay'),
});
// The owner writing from a paired relay's page: "You, from <relay>".
function whoText(entry) {
  const who = WHO_TEXT[entry?.who] || t('project.who.someone', 'Someone');
  if (entry?.who !== 'owner' || !toText(entry.via)) return who;
  return t('project.who.ownerVia', '{who}, from {relay}', { who, relay: toText(entry.viaRelayName) || t('project.who.aPairedRelay', 'a paired relay') });
}
const CARD_KIND_TEXT = Object.freeze({
  ask: t('project.card.ask', 'Ask'),
  question: t('project.card.question', 'Question'),
  board: t('project.card.planBoard', 'Plan board'),
  plan: t('project.card.planBoard', 'Plan board'),
});
const READ_ONLY_TEXT = Object.freeze({
  draft: t('project.readOnly.draft', 'A draft: a proposal, read-only here until it is made active.'),
  archived: t('project.readOnly.archived', 'Archived: read-only.'),
  moving: t('project.readOnly.moving', 'Moving to another relay: read-only until it is there.'),
  home_offline: t('project.readOnly.homeOffline', 'Its home relay is offline: shown as it was, read-only.'),
});
const EDITED_FIELDS = Object.freeze({
  key: t('project.field.key', 'key'),
  title: t('project.field.title', 'title'),
  goal: t('project.field.goal', 'goal'),
  name: t('project.field.name', 'name'),
  notes: t('project.field.notes', 'notes'),
  specRef: t('project.field.spec', 'spec'),
  dependsOn: t('project.field.dependencies', 'dependencies'),
  ownerVerifies: t('project.field.ownerVerifies', 'owner verifies'),
  state: t('project.field.state', 'state'),
  pausedUntil: t('project.field.pause', 'pause'),
  pauseNote: t('project.field.pause', 'pause'),
  rules: t('project.field.rules', 'rules'),
  repo: t('project.field.repository', 'repository'),
  staleDays: t('project.field.staleDays', 'stale days'),
  archived: t('project.field.archive', 'archive'),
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

const sliceCount = (count) => tp('project.count.slices', { one: '{count} slice', other: '{count} slices' }, { count });
const milestoneCount = (count) => tp('project.count.milestones', { one: '{count} milestone', other: '{count} milestones' }, { count });
const warningCount = (count) => tp('project.count.warnings', { one: '{count} warning', other: '{count} warnings' }, { count });

// "5 min ago", or the age as it is while it is under a minute ("just now");
// '' without a time. Compares the age, never its words.
export function agoText(at, now) {
  const time = Date.parse(toText(at));
  const age = toText(at) ? formatInboxAge(at, now) : '';
  if (!age) return '';
  return Number.isFinite(time) && now - time < 60_000 ? age : t('project.time.ago', '{age} ago', { age });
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

// { mode, releases, at } while either choice is not All: the milestones'
// (`mode`) and the release groups' (`releases`, kept only when not All). An
// entry from the Hide finished toggle ({ on: true }) reads as unfinished:
// the same milestones it hid.
function readModeEntry(storage, key) {
  try {
    const value = JSON.parse(storage.getItem(key) || 'null');
    if (!isPlainObject(value)) return null;
    const mode = value.on === true ? 'unfinished' : modeOf(value.mode);
    const releases = releaseModeOf(value.releases);
    return mode === 'all' && releases === 'all' ? null : { mode, releases, at: Number(value.at) || 0 };
  } catch {
    return null;
  }
}

// Both choices in the one entry; All and All drop it.
function keepModes(storage, relayId, projectId, { mode, releases }, now) {
  const kept = { mode: modeOf(mode), releases: releaseModeOf(releases) };
  const value = kept.mode === 'all' && kept.releases === 'all' ? null : { mode: kept.mode, ...(kept.releases === 'all' ? {} : { releases: kept.releases }), at: now };
  keepEntry(storage, filterModeKey(relayId, projectId), value, HIDE_FINISHED_PREFIX, HIDE_FINISHED_MAX);
}

/** Which milestones the page funnel shows in this browser: 'all' unless chosen (PAGE_FILTER_MODES). */
export function readFilterMode(storage, relayId, projectId) {
  if (!storage || !toText(projectId)) return 'all';
  return readModeEntry(storage, filterModeKey(relayId, projectId))?.mode || 'all';
}

/** Keeps the page funnel's choice of milestones; 'all' (or anything unknown) drops it, its Releases choice stays. */
export function writeFilterMode(storage, relayId, projectId, mode, now = Date.now()) {
  if (!storage || !toText(projectId)) return;
  keepModes(storage, relayId, projectId, { mode, releases: readReleaseFilter(storage, relayId, projectId) }, now);
}

/** Which release groups the page funnel shows in this browser: 'all' unless chosen (RELEASE_FILTER_MODES). */
export function readReleaseFilter(storage, relayId, projectId) {
  if (!storage || !toText(projectId)) return 'all';
  return readModeEntry(storage, filterModeKey(relayId, projectId))?.releases || 'all';
}

/** Keeps the page funnel's choice of release groups, beside its choice of milestones; 'all' (or anything unknown) drops it. */
export function writeReleaseFilter(storage, relayId, projectId, releases, now = Date.now()) {
  if (!storage || !toText(projectId)) return;
  keepModes(storage, relayId, projectId, { mode: readFilterMode(storage, relayId, projectId), releases }, now);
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
  if (mode && !readModeEntry(storage, filterModeKey(relayId, to))) keepModes(storage, relayId, to, mode, mode.at);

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
  return drifted && result === 'ok'
    ? t('project.check.lineWhenVerified', 'Commit check: {words} when verified', { words })
    : t('project.check.line', 'Commit check: {words}', { words });
}

function linkModel(link) {
  const kind = toText(link?.kind);
  const label = toText(link?.title) || toText(link?.ref);
  const href = ['url', 'pr'].includes(kind) ? openThereUrl(link?.ref) : '';
  // The kind is the link's protocol value (url, pr, commit…): shown as it is.
  return { id: Number.isSafeInteger(link?.id) && link.id > 0 ? link.id : null, kind, text: sepLabel(kind || t('project.link.kind', 'link'), label), href };
}

function ownerModel(claimed) {
  const owner = obj(claimed);
  const id = toText(owner.conversationId);
  if (!id) return null;
  if (owner.local === true) return { text: toText(owner.title) || t('common.label.untitledSession', 'Untitled session'), sessionId: id };
  return { text: `${toText(owner.relayName) || t('project.relay.another', 'another relay')} · ${shortId(id)}`, sessionId: '' };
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
    stateText: SLICE_STATE_TEXT[slice?.state] || t('project.state.unknown', 'Unknown'),
    // In progress, and a session that carries it works now (on any relay),
    // or the session that claimed it does, whatever it is linked to.
    active: slice?.state === 'in_progress' && (working.has(`id:${toText(slice?.id)}`) || working.has(`key:${toText(slice?.key)}`) || slice?.claimed?.working === true),
    verifying: isVerifying(slice, workingSessions, roots),
    owner: ownerModel(slice?.claimed),
    // Hidden when it only repeats the owner session (shownContributors).
    contributors: shownContributors(slice, roots).map(contributorModel),
    live: liveModel(slice?.activity, where),
    awaitingOwner: slice?.awaitingOwner === true,
    // A verified slice with external evidence is live in its own repo. A
    // stale mark (sent back, or implemented again since) shows nothing, as
    // the release card counts it not merged (project-merged-mark.mjs).
    merged: (releaseMergedStale(slice) ? null : mergedModel(slice?.merged)) || (isVerified && verified.external ? mergedModel({ ...verified, branch: obj(verified.external).branch }) : null),
    external: externalText(slice),
    // The release group it counts in (its own, else its milestone's): its key on a chip.
    releaseGroupId: toText(slice?.releaseGroupId),
    releaseKey: releaseKeys.get(toText(slice?.releaseGroupId)) || '',
    // The slice's own target branch, shown only where it differs from the project's.
    targetBranch: targetBranch && targetBranch !== projectBranch ? targetBranch : '',
    commit: isVerified ? toText(verified.commit) : '',
    // The owner's "Mark verified…" (no agent's verify): said on its own line.
    verifiedBy: isVerified && verified.byOwner === true
      ? (verified.overridden === true
        ? t('project.slice.verifiedByOwnerPast', 'Verified by the owner, past a failed commit check')
        : t('project.slice.verifiedByOwner', 'Verified by the owner')) : '',
    note: isVerified ? toText(verified.note) : '',
    checkResult: checkResult && checkResult !== 'none' ? checkResult : '',
    checkText: checkResult && checkResult !== 'none' ? checkText({ ...check, result: checkResult }, { drifted: isVerified && !!verified.drift }) : '',
    // A pending check (on a verified slice, or one waiting on the owner).
    checkAgain: can('slice.check_again') && slice?.commitCheck === 'pending',
    commitCheck: slice?.commitCheck,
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
      text: `${item.mode === 'confirmed'
        ? t('project.warning.confirmedBy', 'Confirmed by the owner ({kind})', { kind: WARNING_KIND_TEXT[toText(item.kind)] })
        : t('project.warning.dismissedBy', 'Dismissed by the owner ({kind})', { kind: WARNING_KIND_TEXT[toText(item.kind)] })}${toText(item.note) ? `: ${toText(item.note)}` : ''}`,
      undo: can('slice.warning_dismiss'),
    })),
    // What a folded slice must not hide: a failed commit check, or that it
    // waits on the owner. A pending check is the short normal state after a
    // booking; a failed one whose warnings the owner all dismissed is seen.
    foldWarning: [
      FAILED_CHECKS.has(checkResult) && !checkSeen(slice) ? t('project.check.line', 'Commit check: {words}', { words: CHECK_TEXT[checkResult] }) : '',
      slice?.awaitingOwner === true ? t('project.slice.waitsOnYouFold', 'Waits on you') : '',
    ].filter(Boolean).join(' · '),
  };
}

const FAILED_CHECKS = new Set(['missing', 'not_on_target']);
// The states the owner's "Mark verified…" takes a slice from (project-owner-verify.mjs).
const OWNER_VERIFY_STATES = new Set(['implemented', 'in_progress', 'ready']);
// The commit-check warnings the owner may dismiss, and their names.
const DISMISSABLE_KINDS = new Set(['commit_check', 'commit_pending', 'commit_drift']);
const WARNING_KIND_TEXT = Object.freeze({
  commit_check: t('project.warning.kindCheck', 'commit check'),
  commit_pending: t('project.warning.kindPending', 'commit check pending'),
  commit_drift: t('project.warning.kindDrift', 'commit drift'),
});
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
  const external = toText(obj(mark.external).repo);
  const what = pending ? t('project.merged.pendingTitle', 'Marked merged, check pending')
    : external ? t('project.merged.externalTitle', 'Live in its own repo {repo}', { repo: external }) : t('project.merged.title', 'Merged');
  const short = commit.slice(0, 12);
  return {
    text: pending ? t('project.merged.pendingMark', 'merged?') : t('project.merged.mark', 'merged'),
    title: branch ? t('project.merged.lineOnBranch', '{what}: {commit} on {branch}', { what, commit: short, branch }) : sepLabel(what, short),
    pending,
  };
}

// The slice's external evidence as one line (its commit lives in another
// repo): from its verified booking, else its merged mark, else implemented.
function externalText(slice) {
  const booking = [slice?.state === 'verified' ? slice?.verified : null, slice?.merged, slice?.state === 'implemented' ? slice?.implemented : null]
    .map(obj).find((item) => toText(obj(item.external).repo));
  if (!booking) return '';
  const external = obj(booking.external);
  const branch = toText(external.branch);
  const params = { repo: toText(external.repo), commit: toText(booking.commit).slice(0, 12), branch };
  const checked = external.checked === 'ok';
  if (branch) {
    return checked ? t('project.external.onBranchChecked', 'External: {repo} @ {commit} on {branch} (checked)', params)
      : t('project.external.onBranchUnchecked', 'External: {repo} @ {commit} on {branch} (unchecked)', params);
  }
  return checked ? t('project.external.checked', 'External: {repo} @ {commit} (checked)', params)
    : t('project.external.unchecked', 'External: {repo} @ {commit} (unchecked)', params);
}

function relayLabel(relay) {
  return relay?.self ? '' : (toText(relay?.name) || t('project.relay.paired', 'Paired relay'));
}

// A third relay on a paired relay's page: its counts only, as one line.
function countsNote(counts) {
  if (!isPlainObject(counts)) return '';
  const n = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
  const open = n(counts.cardsOpen);
  return tp('project.relay.countsNote', { one: '{running} running, {count} card open', other: '{running} running, {count} cards open' }, { running: n(counts.sessionsRunning), count: open });
}

// "working", "was working: waiting on <task>", "idle". The task is the
// session's own words.
function sessionStateText({ working, stale, waitingOn }) {
  if (!working) return t('project.session.idle', 'idle');
  if (!waitingOn) return stale ? t('project.session.wasWorking', 'was working') : t('project.session.working', 'working');
  return stale ? t('project.session.wasWaitingOn', 'was working: waiting on {task}', { task: waitingOn })
    : t('project.session.waitingOn', 'working: waiting on {task}', { task: waitingOn });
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
    const seenAgo = !self ? agoText(relay?.seenAt, now) : '';
    // A relay that did not answer now: its rows as it said them last, greyed.
    const stale = !self && relay?.reachable === false;
    if (!self) {
      // The relay's own error is its text (agents read it too): shown as it came.
      const ownError = toText(relay?.error);
      const unreachable = !ownError && relay?.reachable === false;
      const problem = ownError || (unreachable ? t('project.relay.notReachable', 'not reachable') : '');
      const note = toText(relay?.note) || countsNote(relay?.counts);
      const relayName = from.relayName;
      // Its last answer is too old to show (project-activity.mjs): since when alone.
      if (relay?.stale === true) {
        const since = seenAgo || t('project.relay.longAgo', 'long ago');
        notes.push(problem && !unreachable
          ? t('project.relay.staleWhy', '{relay}: not reachable since {since} ({problem}).', { relay: relayName, since, problem })
          : t('project.relay.stale', '{relay}: not reachable since {since}.', { relay: relayName, since }));
      } else if (problem) {
        notes.push(seenAgo
          ? t('project.relay.problemSeen', '{relay}: {problem}; shown as it was {ago}.', { relay: relayName, problem, ago: seenAgo })
          : t('project.relay.problem', '{relay}: {problem}.', { relay: relayName, problem }));
      } else if (note) notes.push(sepLabel(relayName, note));
    }
    const groupNames = isPlainObject(relay?.groupNames) ? relay.groupNames : {};
    for (const session of list(relay?.sessions)) {
      const id = toText(session?.id);
      if (!id) continue;
      const lastAgo = agoText(session?.lastActivityAt, clock);
      const working = session?.working === true;
      // A session with no turn that waits on a background task names it.
      const waitingOn = working ? toText(session?.waitingOn) : '';
      // A session of an attached group: the group's name, where its relay gave it.
      const groupId = session?.via === 'group' ? toText(session?.groupId) : '';
      const groupName = groupId && Object.hasOwn(groupNames, groupId) ? toText(groupNames[groupId]) : '';
      sessions.push({
        ...from,
        id,
        title: toText(session?.title) || t('common.label.untitledSession', 'Untitled session'),
        sliceId: toText(session?.sliceId),
        sliceKey: toText(session?.sliceKey),
        // The root of its compaction chain, where it is not the session itself.
        rootId: toText(session?.rootId) || id,
        working,
        stateText: sessionStateText({ working, stale, waitingOn }),
        lastText: lastAgo ? t('project.session.lastActivity', 'last activity {ago}', { ago: lastAgo }) : '',
        ...(stale ? { stale: true, seenText: seenAgo ? t('project.session.lastSeen', 'last seen {ago}', { ago: seenAgo }) : '' } : {}),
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
        kindText: CARD_KIND_TEXT[card?.kind] || t('project.card.card', 'Card'),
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

function editedText(entry) {
  const fields = [...new Set(Object.keys(obj(entry.after)).map((field) => EDITED_FIELDS[field]).filter(Boolean))];
  return fields.length ? ` (${fields.join(', ')})` : '';
}

// A release group's key in a history line: the key it logged, else the page's.
function releaseKeyOf(keys, entry) {
  const before = obj(entry?.before);
  const after = obj(entry?.after);
  return toText(after.key) || toText(before.key) || keys.releases?.get(toText(after.releaseGroupId || before.releaseGroupId)) || t('project.history.aGroup', 'a group');
}

// "<line>: <note>" where the entry has a note (a person's or an agent's words).
const withNote = (line, note) => (note ? sepLabel(line, note) : line);

function historyText(entry, keys) {
  const before = obj(entry?.before);
  const after = obj(entry?.after);
  const slice = keys.slices.get(toText(entry?.sliceId)) || toText(after.key) || toText(before.key) || t('project.history.aSlice', 'a slice');
  const milestone = keys.milestones.get(toText(entry?.milestoneId)) || toText(after.key) || toText(before.key) || t('project.history.aMilestone', 'a milestone');
  const stateOf = (value) => SLICE_STATE_TEXT[value] || toText(value);
  const group = () => releaseKeyOf(keys, entry);
  switch (entry?.action) {
    case 'project.create': return t('project.history.projectCreate', 'Project created');
    case 'project.update': return `${t('project.history.projectUpdate', 'Project edited')}${editedText(entry)}`;
    case 'project.archive': return t('project.history.projectArchive', 'Project archived');
    case 'project.unarchive': return t('project.history.projectUnarchive', 'Project taken out of the archive');
    case 'project.move_start': return t('project.history.moveStart', 'Move to another relay started');
    case 'project.move_end': {
      if (after.forced) return t('project.history.moveForced', 'Move cancelled here while the other relay could not be asked');
      if (after.code === 'PROJECT_MOVE_WITHDRAWN') return t('project.history.moveWithdrawn', 'Move to another relay withdrawn');
      if (typeof after.note === 'string') {
        const note = after.note.trim().slice(0, 500);
        return withNote(t('project.history.moveRefused', 'Move refused by the other relay\'s owner'), note);
      }
      return t('project.history.moveFailed', 'Move to another relay did not happen');
    }
    case 'project.move_in': return t('project.history.moveIn', 'Project moved here from another relay');
    case 'project.propose': return t('project.history.propose', 'Import handed to the owner to confirm');
    case 'milestone.add': return t('project.history.milestoneAdd', 'Milestone {milestone} added', { milestone });
    case 'milestone.update': return `${t('project.history.milestoneUpdate', 'Milestone {milestone} edited', { milestone })}${editedText(entry)}`;
    case 'milestone.close': return t('project.history.milestoneClose', 'Milestone {milestone} closed', { milestone });
    case 'milestone.reopen': return t('project.history.milestoneReopen', 'Milestone {milestone} reopened', { milestone });
    case 'milestone.park': return t('project.history.milestonePark', 'Milestone {milestone} parked', { milestone });
    case 'milestone.unpark': return t('project.history.milestoneUnpark', 'Milestone {milestone} unparked', { milestone });
    case 'milestone.reorder': return t('project.history.milestoneReorder', 'Milestones reordered');
    case 'release.add': return t('project.history.releaseAdd', 'Release group {group} added', { group: group() });
    case 'release.update': return t('project.history.releaseUpdate', 'Release group {group} edited', { group: group() });
    case 'release.members': return t('project.history.releaseMembers', 'Release group {group}: items changed ({count} slices now)', { group: group(), count: Number(after.slices) || 0 });
    case 'release.delete': return t('project.history.releaseDelete', 'Release group {group} deleted', { group: group() });
    case 'release.close': {
      const release = toText(after.releaseVersion) || group();
      const commit = toText(after.commit).slice(0, 12);
      const line = commit ? t('project.history.releaseCloseAt', 'Release {release} closed at {commit}', { release, commit }) : t('project.history.releaseClose', 'Release {release} closed', { release });
      return toText(after.tag) ? `${line} (${t('project.history.releaseTag', 'tag {tag}', { tag: toText(after.tag) })})` : line;
    }
    case 'release.notes': return t('project.history.releaseNotes', 'Release {release}: notes edited', { release: group() });
    case 'release.reopen': return t('project.history.releaseReopen', 'Release {release} reopened by the owner', { release: group() });
    // A backfill's slice: added by the proposing agent (the row's who), confirmed by the owner.
    case 'slice.add': return after.backfill ? t('project.history.sliceAddBackfill', 'Slice {slice} added by a backfill, confirmed by the owner', { slice }) : t('project.history.sliceAdd', 'Slice {slice} added', { slice });
    case 'slice.update': return `${t('project.history.sliceUpdate', 'Slice {slice} edited', { slice })}${editedText(entry)}`;
    case 'slice.move': {
      const from = toText(before.milestoneId);
      const to = toText(after.milestoneId);
      const name = (id) => keys.milestones.get(id) || t('project.history.anotherMilestone', 'another milestone');
      if (from && from === to) return t('project.history.sliceMoveWithin', 'Slice {slice} moved within {milestone}', { slice, milestone: name(to) });
      return from ? t('project.history.sliceMoveFrom', 'Slice {slice} moved from {from} to {to}', { slice, from: name(from), to: name(to) })
        : t('project.history.sliceMoveTo', 'Slice {slice} moved to {to}', { slice, to: name(to) });
    }
    case 'slice.reorder': return t('project.history.sliceReorder', 'Slices reordered in {milestone}', { milestone });
    case 'slice.state': {
      const from = stateOf(before.state);
      const to = stateOf(after.state);
      const line = from && to ? sepLabel(slice, `${from} → ${to}`) : t('project.history.sliceChanged', 'Slice {slice} changed', { slice });
      const note = typeof after.note === 'string' ? after.note.trim().slice(0, 500) : '';
      // A claim released: the owner's note, or the relay's when its session ended.
      if (before.state === 'in_progress' && after.state === 'ready') return withNote(line, note);
      // The owner's "Mark verified…": a failed commit check it went past, and its note.
      if (after.state === 'verified' && after.byOwner === true) {
        const past = toText(after.checkOverridden);
        const verifiedBy = past
          ? t('project.history.verifiedAnyway', 'verified by the owner, verified anyway (its commit was {check})', { check: CHECK_TEXT[past] || past })
          : t('project.history.verifiedByOwner', 'verified by the owner');
        return withNote(`${line}, ${verifiedBy}`, note);
      }
      // A backfill the owner confirmed: shipped history, booked in one go.
      if (after.backfill) return `${line} (${after.merged ? t('project.history.backfillMerged', 'backfill, merged') : t('project.history.backfill', 'backfill')})`;
      if (before.state !== 'verified') return line;
      // A reopen: the check it set aside, and the owner's reason.
      const check = toText(before.commitCheck);
      const was = check && check !== 'none' ? ` (${t('project.history.commitWas', 'its commit was {check}', { check: CHECK_TEXT[check] || check })})` : '';
      return withNote(`${line}${was}`, note);
    }
    case 'slice.import': {
      const from = stateOf(before.state);
      const to = stateOf(after.state);
      return from && to ? `${slice}: ${from} → ${to} (${t('project.history.fromImport', 'from the import')})` : t('project.history.sliceImportChanged', 'Slice {slice} changed by the import', { slice });
    }
    case 'slice.verify_request': return t('project.history.verifyRequest', '{slice}: verification asked of the owner', { slice });
    case 'slice.merged': {
      const mark = obj(after.merged);
      const result = toText(obj(mark.check).result);
      const commit = toText(mark.commit).slice(0, 12);
      const line = commit ? t('project.history.mergedAt', '{slice}: marked merged at {commit}', { slice, commit }) : t('project.history.merged', '{slice}: marked merged', { slice });
      return result === 'pending' ? `${line} (${t('project.history.checkPending', 'check pending')})` : line;
    }
    case 'slice.stub': return Number.isInteger(after.number)
      ? t('project.history.stubNumber', 'Slice {slice} filed as plan stub no. {number}', { slice, number: after.number })
      : t('project.history.stub', 'Slice {slice} filed as plan stub', { slice });
    case 'slice.stub_answer': return after.dismissed ? t('project.history.stubDismissed', '{slice}: plan stub dismissed by the owner', { slice }) : t('project.history.stubAnswered', '{slice}: plan stub answered by the owner', { slice });
    case 'slice.warning_dismiss': {
      const kind = WARNING_KIND_TEXT[toText(after.kind)] || WARNING_KIND_TEXT.commit_check;
      const line = after.mode === 'confirmed'
        ? t('project.history.warningConfirmed', '{slice}: warning marked confirmed by the owner ({kind})', { slice, kind })
        : t('project.history.warningDismissed', '{slice}: warning dismissed by the owner ({kind})', { slice, kind });
      return withNote(line, toText(after.note).slice(0, 500));
    }
    case 'slice.warning_undismiss': return t('project.history.warningUndismiss', '{slice}: warning dismissal undone ({kind})', { slice, kind: WARNING_KIND_TEXT[toText(before.kind)] || WARNING_KIND_TEXT.commit_check });
    case 'slice.commit_check': return t('project.history.commitCheck', '{slice}: commit check {result}', { slice, result: CHECK_TEXT[after.commitCheck] || toText(after.commitCheck) || t('project.history.commitCheckDone', 'done') });
    // The link's kind is its protocol value: shown as it is.
    case 'link.add': return `${t('project.history.linkAdd', 'Link added')}${toText(after.kind) ? ` (${toText(after.kind)})` : ''}`;
    case 'link.remove': return `${t('project.history.linkRemove', 'Link removed')}${toText(before.kind) ? ` (${toText(before.kind)})` : ''}`;
    case 'group.attach': return t('project.history.groupAttach', 'Group attached');
    case 'group.detach': return t('project.history.groupDetach', 'Group detached');
    case 'rule.propose': return t('project.history.rulePropose', 'A standing rule proposed by an agent');
    case 'rule.add': return after.edited ? t('project.history.ruleAddEdited', 'A proposed standing rule added, edited by the owner') : t('project.history.ruleAdd', 'A proposed standing rule added');
    case 'rule.dismiss': return t('project.history.ruleDismiss', 'A proposed standing rule dismissed');
    case 'repo.propose': return t('project.history.repoPropose', 'A repository proposed');
    case 'repo.dismiss': return t('project.history.repoDismiss', 'A proposed repository dismissed');
    case 'repo.supersede': return t('project.history.repoSupersede', 'A repository proposal ended without a change');
    case 'backfill.propose': return tp('project.history.backfillPropose', { one: 'A backfill of {count} slice proposed by an agent', other: 'A backfill of {count} slices proposed by an agent' }, { count: Number(after.count) || 0 });
    case 'backfill.confirm': {
      const line = tp('project.history.backfillConfirm', { one: 'A backfill of {count} slice confirmed by the owner', other: 'A backfill of {count} slices confirmed by the owner' }, { count: Number(after.count) || 0 });
      return Number(after.merged) ? `${line} (${t('project.history.backfillMergedCount', '{count} merged', { count: Number(after.merged) })})` : line;
    }
    case 'backfill.discard': return tp('project.history.backfillDiscard', { one: 'A backfill of {count} slice discarded by the owner', other: 'A backfill of {count} slices discarded by the owner' }, { count: Number(after.count) || 0 });
    // An action this page has no words for: its id as the relay logged it.
    default: return toText(entry?.action) || t('project.history.change', 'Change');
  }
}

function changesModel(history, keys, { lastSeen, now }) {
  const entries = list(history?.entries).filter((entry) => seqOf(entry?.seq));
  const seen = seqOf(lastSeen);
  const rows = entries.slice().reverse().map((entry) => {
    return {
      seq: entry.seq,
      text: historyText(entry, keys),
      who: whoText(entry),
      age: agoText(entry.at, now),
      isNew: seen != null && entry.seq > seen,
      queued: !!toText(entry.queuedAt),
    };
  });
  const fresh = rows.filter((row) => row.isNew).length;
  let headText = t('project.changes.recent', 'Recent changes');
  if (seen != null) {
    headText = fresh ? tp('project.changes.sinceVisit', { one: '{count} change since your last visit', other: '{count} changes since your last visit' }, { count: fresh })
      : t('project.changes.nothingNew', 'Nothing new since your last visit');
  }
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
const MILESTONE_MODE_TEXT = Object.freeze({
  all: t('project.filter.all', 'All'),
  unfinished: t('project.filter.unfinished', 'Unfinished'),
  finished: t('project.filter.finished', 'Finished'),
});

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
      { value: 'all', label: MILESTONE_MODE_TEXT.all, count: all.length, checked: chosen === 'all' },
      { value: 'unfinished', label: MILESTONE_MODE_TEXT.unfinished, hint: t('project.filter.unfinishedHint', 'open and parked'), count: all.length - closed, checked: chosen === 'unfinished' },
      { value: 'finished', label: MILESTONE_MODE_TEXT.finished, hint: t('project.filter.finishedHint', 'closed'), count: closed, checked: chosen === 'finished' },
    ],
  };
}

const searchText = (search) => t('project.filter.search', 'search “{query}”', { query: toText(search) });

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
// many milestones (and release groups) it leaves out; its title says what is chosen.
function funnelModel(filter, milestones, { search, found, releases }) {
  const label = MILESTONE_MODE_TEXT[filter.mode];
  const hiddenMilestones = milestones.filter((milestone) => milestone.hidden).length;
  const hiddenSlices = found ? milestones.filter((milestone) => !milestone.hidden).reduce((n, milestone) => n + milestone.slices.filter((slice) => slice.hidden).length, 0) : 0;
  const groupsText = releaseHiddenText(releases);
  const active = filter.mode !== 'all' || !!releases?.active || !!found;
  const parts = [t('project.filter.title', 'Filter: {label}', { label })];
  if (releases?.active) parts.push(t('project.filter.releases', 'Releases: {label}', { label: releases.label }));
  if (found) parts.push(searchText(search));
  if (active) {
    const hidden = hiddenMilestones || !groupsText ? [milestoneCount(hiddenMilestones)] : [];
    if (hiddenSlices) hidden.push(sliceCount(hiddenSlices));
    if (groupsText) hidden.push(groupsText);
    parts.push(t('project.filter.hidden', '{what} hidden', { what: hidden.join(` ${t('project.filter.and', 'and')} `) }));
  }
  return { active, count: hiddenMilestones + (releases?.active ? releases.count : 0), title: parts.join(' · ') };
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
  const statesText = chosen ? t('project.filter.statesOf', '{count} of {total} states', { count: chosen.length, total: SLICE_STATES.length }) : t('project.filter.everyState', 'every state');
  const parts = [t('project.filter.slicesTitle', 'Filter slices: {states}', { states: statesText })];
  if (wanted) parts.push(searchText(search));
  if (active) parts.push(t('project.filter.hidden', '{what} hidden', { what: sliceCount(hidden.size) }));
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
  return keys.length > KEYS_SHOWN ? t('project.keys.andMore', '{keys} and {count} more', { keys: shown, count: keys.length - KEYS_SHOWN }) : shown;
}

/**
 * Why the owner cannot close a milestone now, or '' when Close may go: a
 * parked one is unparked first; every slice must be verified or dropped, and
 * none may wait on the owner's verification (the service's own rule). An
 * empty milestone the owner closes.
 */
export function closeBlockText(state, slices) {
  if (state === 'parked') return t('project.milestone.closeParked', 'Parked: unpark it first.');
  if (state !== 'open') return '';
  const open = list(slices).filter((slice) => !['verified', 'dropped'].includes(slice?.state));
  if (open.length) {
    return tp('project.milestone.closeOpen', { one: '{count} slice is not verified or dropped: {keys}.', other: '{count} slices are not verified or dropped: {keys}.' }, { count: open.length, keys: keysText(open.map((slice) => toText(slice?.key) || '?')) });
  }
  if (list(slices).some((slice) => slice?.awaitingOwner === true)) return t('project.milestone.closeWaits', 'A verification waits on you.');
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
  const items = [{ id: 'rename', label: t('project.milestoneMenu.rename', 'Rename…') }];
  if (m.state === 'closed') items.push({ id: 'reopen', label: t('common.action.reopen', 'Reopen') });
  else {
    const block = toText(m.closeBlock);
    items.push({ id: 'close', label: t('project.milestoneMenu.close', 'Close'), disabled: !!block });
    if (block) items.push({ id: 'close-why', label: block, note: true });
  }
  if (m.state === 'open') items.push({ id: 'park', label: t('project.milestoneMenu.park', 'Park') });
  if (m.state === 'parked') items.push({ id: 'unpark', label: t('project.milestoneMenu.unpark', 'Unpark') });
  if (m.state !== 'closed') items.push({ id: 'add-slice', label: t('project.milestoneMenu.addSlice', 'Add slice…') });
  return items;
}

// ─── Release groups ─────────────────────────────────────────────────────────

// A commit as the page shows it: its first 12 characters.
const shortCommit = (commit) => toText(commit).slice(0, 12);

/**
 * The page's release groups, in their order: key, title, goal, state,
 * progress, merged counts, the keys of the slices that hold a close
 * (`openKeys`), the release a released one records, the notes draft of an
 * open one, its members (milestone and slice ids) and whether the owner's ⋮
 * shows (`menu`). `add`: the owner may add one here (never on a paired
 * relay's page: release ops are the home's alone).
 */
export function releasesModel(groups, { can = () => false, sliceKeys = new Map(), milestoneKeys = new Map(), order = 'manual' } = {}) {
  const rows = list(groups).filter((group) => toText(group?.id)).map((group) => {
    const released = group.state === 'released';
    const release = released ? obj(group.release) : null;
    return {
      id: toText(group.id),
      key: toText(group.key),
      title: toText(group.title),
      goal: toText(group.goal),
      state: released ? 'released' : 'open',
      stateText: released ? t('project.release.stateReleased', 'released') : t('project.release.stateOpen', 'open'),
      released,
      version: Number.isSafeInteger(group.version) ? group.version : null,
      progress: progressView(group.progress),
      mergedText: released ? releaseShippedText(release) : releaseMergedText(group.merged),
      // A released group is frozen to its record: a slice of it sent back since shows here.
      sinceText: released && list(group.open).length ? t('project.release.since', 'Since the release: {slices}', {
        slices: list(group.open).map((slice) => t('project.release.notMerged', '{key} not merged ({state})', { key: toText(slice?.key) || sliceKeys.get(toText(slice?.id)) || toText(slice?.id), state: SLICE_STATE_TEXT[slice?.state] || toText(slice?.state) })).join(', '),
      }) : '',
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
  // Sorted by version (the home's setting): no drag, a line says why to who could drag.
  const sorted = releaseOrderSorted(order);
  const hint = sorted && rows.length > 1 && rows.some((row) => row.menu) ? releaseOrderHint(order) : '';
  return { groups: rows, add: can('release.add'), sorted, hint };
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
      { id: 'change', label: t('project.releaseMenu.change', 'Change…') },
      { id: 'notes', label: t('project.releaseMenu.notes', 'Edit notes…') },
      { id: 'reopen', label: t('common.action.reopen', 'Reopen') },
      { id: 'delete', label: t('project.releaseMenu.delete', 'Delete…') },
    ];
  }
  return [
    { id: 'change', label: t('project.releaseMenu.change', 'Change…') },
    { id: 'fill', label: t('project.releaseMenu.fill', 'Milestones and slices…') },
    { id: 'close', label: t('project.releaseMenu.close', 'Close as release…') },
    { id: 'delete', label: t('project.releaseMenu.delete', 'Delete…') },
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
 * `releaseMode` and `shownReleases`: the page funnel's release groups (see
 * releaseFilter); a group left out takes its milestones and Single slices.
 * Progress and counts count every slice.
 */
// "" (no drag) or "on".
const dragState = (off) => (off ? '' : 'on');

export function pageModel(page, { lastSeen = null, now = Date.now(), selfNow = now, formatDate = formatPausedUntil, formatTime = usageTimeText, filterMode = 'all', shownAnyway = null, search = '', sliceFilters = null, shownSlices = null, releaseMode = 'all', shownReleases = null, allowed = null, readOnlyText = '' } = {}) {
  const data = obj(page);
  const project = obj(data.project);
  const readOnlyReason = toText(data.readOnlyReason);
  const readOnly = data.readOnly === true || !!readOnlyReason;
  // A paired relay's page: only the owner ops its home allows this relay (`allowed`, a Set).
  const can = (op) => !readOnly && (!allowed || allowed.has(op));
  const links = list(data.links);
  const keys = { slices: new Map(), milestones: new Map(), releases: new Map(list(data.releaseGroups).map((group) => [toText(group?.id), toText(group?.key)])) };
  // Each item's own sums, shown where it unfolds.
  const counted = itemUsage(data);
  const usageText = (map, id) => itemUsageText(map.get(toText(id)), counted.measure);
  const current = toText(data.currentMilestoneId);
  const home = obj(data.home);
  const activity = activityModel(data.activity, { now, selfNow, homeUrl: home.self === false ? toText(home.url) : '' });
  // The slices a working session carries now, by id and by key.
  const workingSessions = activity.sessions.filter((session) => session.working);
  const roots = chainRoots(activity.sessions, data.milestones);
  const where = liveWhere(data.activity, home);
  const working = new Set(workingSessions
    .flatMap((session) => [session.sliceId && `id:${session.sliceId}`, session.sliceKey && `key:${session.sliceKey}`]).filter(Boolean));
  const filter = finishedFilter(data.milestones, { mode: filterMode, shownAnyway });
  const found = pageSearch(data.milestones, search);
  const milestones = list(data.milestones).map((milestone) => {
    keys.milestones.set(toText(milestone?.id), toText(milestone?.key));
    const slices = list(milestone?.slices).map((slice) => {
      keys.slices.set(toText(slice?.id), toText(slice?.key));
      const model = sliceModel(slice, { links, readOnly, working, workingSessions, roots, can, projectBranch: toText(obj(project.repo).branch), releaseKeys: keys.releases, where });
      model.usageText = usageText(counted.slices, slice?.id);
      return model;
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
      usageText: usageText(counted.milestones, milestone?.id),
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
  const releases = releasesModel(data.releaseGroups, { can, sliceKeys: keys.slices, milestoneKeys: keys.milestones, order: data.releaseOrder });
  for (const group of releases.groups) group.usageText = usageText(counted.releaseGroups, group.id);
  const releaseShown = releaseFilter(releases.groups, { mode: releaseMode, shownAnyway: shownReleases });
  const verifications = list(data.verifications).filter((item) => toText(item?.id));
  // An import's draft: where the import stands, in place of "Nothing waits on you".
  const importState = data.importPending === true ? projectImportState({ importState: data.importState }) : '';
  const importNote = importState === 'proposed' ? t('project.import.proposedNote', 'The import proposed this draft: confirm or discard it.') : (importState ? projectImportStateNote({ importState }) : '');
  return {
    id: toText(project.id),
    name: toText(project.name) || toText(project.key) || t('project.page.projectFallback', 'Project'),
    key: toText(project.key),
    // The project's version as shown: Add milestone sends it.
    version: Number.isSafeInteger(project.version) ? project.version : null,
    addMilestone: can('milestone.add') && !!toText(project.id),
    stateText: projectStateText(project, { formatDate }),
    readOnly,
    readOnlyText: readOnly ? (toText(readOnlyText) || READ_ONLY_TEXT[readOnlyReason] || t('project.readOnly.plain', 'Read-only.')) : '',
    // The Verify / Reject of the cards that wait on the owner.
    answerVerifications: can('verification.answer'),
    progress: progressView(data.progress),
    warningsText: (() => {
      const n = list(data.warnings).length;
      return n ? `⚠ ${warningCount(n)}` : '';
    })(),
    projectLinks: links.filter((link) => !toText(link?.sliceId)).map(linkModel),
    blocks: {
      milestones: {
        milestones,
        filter,
        funnel: funnelModel(filter, milestones, { search, found, releases: releaseShown }),
        // The release groups above the milestones (read for everyone, the owner's to edit).
        releases,
        // The page funnel's choice of them: the groups it leaves out (with
        // their milestones and Single slices) and its section's choices.
        releaseFilter: releaseShown,
        // The milestones nested by group (project-page-releases.mjs), null while there is none.
        nest: releaseNesting(milestones, releases, releaseShown.hidden, counted),
        // Milestones move only while two of them may.
        dragMilestones: milestones.filter((milestone) => milestone.drag).length > 1,
        emptyText: (() => {
          if (!milestones.length) return t('project.milestones.none', 'No milestones yet.');
          if (!milestones.every((milestone) => milestone.hidden)) return '';
          if (found) return t('project.milestones.noMatch', 'No match.');
          return filter.mode === 'finished' ? t('project.milestones.noneFinished', 'No milestone is finished yet.') : t('project.milestones.allFinishedHidden', 'Every milestone is finished and hidden.');
        })(),
      },
      waiting: {
        verifications,
        cards: activity.cards,
        importState,
        importNote,
        importSessionId: importState ? toText(data.importConversationId) : '',
        emptyText: verifications.length || activity.cards.length || importNote ? '' : t('project.waiting.none', 'Nothing waits on you.'),
      },
      running: {
        sessions: activity.sessions,
        notes: activity.notes,
        emptyText: activity.sessions.length ? '' : t('project.running.none', 'No session carries this project.'),
      },
      changes: (() => {
        const changes = changesModel(data.history, keys, { lastSeen, now });
        return { ...changes, emptyText: changes.rows.length ? '' : t('project.changes.none', 'No changes yet.') };
      })(),
    },
    // Filled once the relay gives them; shown only then.
    slots: {
      warnings: list(data.warnings)
        .filter((warning) => toText(warning?.text))
        .map((warning) => [toText(warning.sliceKey), toText(warning.text)].filter(Boolean).join(': ')),
      moveStuck: data.moveStuck ? (toText(data.moveStuck.since)
        ? t('project.page.moveStuckSince', 'Its move to another relay is stuck since {date}.', { date: formatDate(data.moveStuck.since) })
        : t('project.page.moveStuck', 'Its move to another relay is stuck.')) : '',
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

function openThereLink(doc, url, label = t('common.action.openThere', 'Open there')) {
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
  bar.setAttribute('aria-valuetext', progress.total > 0 ? t('project.progress.valueText', '{verified} of {total} verified', { verified: progress.verified, total: progress.total }) : progress.label);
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
      remove.setAttribute('aria-label', t('project.link.removeNamed', 'Remove link {link}', { link: link.text }));
      remove.title = t('project.link.remove', 'Remove link');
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
  return !!(slice.targetBranch || slice.verifiedBy || slice.commit || slice.external || slice.checkText || slice.checkAgain || slice.warnings.length || list(slice.dismissed).length || slice.note || slice.links.length || list(slice.contributors).length || slice.usageText);
}

const DROPPABLE = new Set(['planned', 'ready', 'in_progress', 'implemented']);

/**
 * The entries of a slice's ⋮ menu, in order (`{ id, label }`): Edit
 * always; Reopen for a verified slice; Move to milestone when another open
 * or parked milestone takes it (`move`); Release claim for one in progress
 * that a session holds (`claimed`); Drop while it is not verified or
 * dropped; Restore for a dropped one (back to planned); Mark verified… for
 * an implemented, in-progress or ready one (`verify`: the page may write it).
 */
export function sliceMenuItems({ state = '', move = false, claimed = false, releaseGroup = false, verify = false } = {}) {
  const items = [{ id: 'edit', label: t('project.sliceMenu.edit', 'Edit…') }];
  if (state === 'verified') items.push({ id: 'reopen', label: t('project.sliceMenu.reopen', 'Reopen…') });
  // The owner's own verify (`verify`: the page may write it).
  if (verify && OWNER_VERIFY_STATES.has(state)) items.push({ id: 'verify', label: t('project.sliceMenu.verify', 'Mark verified…') });
  if (move) items.push({ id: 'move', label: t('project.sliceMenu.move', 'Move to milestone…') });
  // The project has release groups: put it in one, move it, or take it out.
  if (releaseGroup) items.push({ id: 'release-group', label: t('project.sliceMenu.releaseGroup', 'Release group…') });
  if (state === 'in_progress' && claimed) items.push({ id: 'release', label: t('project.sliceMenu.release', 'Release claim…') });
  if (DROPPABLE.has(state)) items.push({ id: 'drop', label: t('project.sliceMenu.drop', 'Drop…') });
  if (state === 'dropped') items.push({ id: 'restore', label: t('project.sliceMenu.restore', 'Restore to planned') });
  return items;
}

// A slice's ⋮: beside its head (the head is the fold's button), with what
// Reopen and Move read from their opener.
function sliceMenuButton(doc, slice, projectId) {
  const button = actionButton(doc, 'project-slice-menu', MENU_MARK, { pageAction: 'slice-menu', projectId, sliceId: slice.id, sliceKey: slice.key, version: slice.version ?? '' });
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-label', t('project.slice.actionsNamed', 'Slice {slice}: actions', { slice: slice.key || slice.title }));
  button.title = t('project.slice.actions', 'Slice actions');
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
    badge.setAttribute('aria-label', warningCount(slice.warnings.length));
    head.append(badge);
  }
  head.append(el(doc, 'span', 'project-slice-key', slice.key));
  head.append(el(doc, 'span', 'project-slice-title', slice.title));
  if (slice.releaseKey) {
    const chip = el(doc, 'span', 'project-slice-release', slice.releaseKey);
    chip.title = t('project.slice.releaseGroup', 'Release group {group}', { group: slice.releaseKey });
    chip.setAttribute('aria-label', chip.title);
    head.append(chip);
  }
  if (slice.awaitingOwner) head.append(el(doc, 'span', 'project-slice-waits', t('project.slice.waitsOnYou', 'waits on you')));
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
    const owner = el(doc, 'div', 'project-slice-owner', `${t('project.slice.ownerSession', 'Owner session:')} `);
    if (slice.owner.sessionId) owner.append(actionButton(doc, 'project-page-session', slice.owner.text, { pageAction: 'open', sessionId: slice.owner.sessionId }));
    else owner.append(doc.createTextNode(slice.owner.text));
    row.append(owner);
  }
  if (!folds) return row;
  const body = el(doc, 'div', 'project-slice-body');
  body.id = bodyId;
  body.hidden = !open;
  if (slice.targetBranch) body.append(el(doc, 'div', 'project-slice-target', t('project.slice.targetBranch', 'Target branch {branch}', { branch: slice.targetBranch })));
  if (slice.verifiedBy) body.append(el(doc, 'div', 'project-slice-verified-by', slice.verifiedBy));
  if (slice.commit) body.append(el(doc, 'div', 'project-slice-commit', t('project.slice.commit', 'Commit {commit}', { commit: slice.commit })));
  if (slice.external) body.append(el(doc, 'div', 'project-slice-commit project-slice-external', slice.external));
  if (slice.checkText) {
    const check = el(doc, 'div', `project-slice-check is-${slice.checkResult}`, slice.checkText);
    if (slice.checkAgain) {
      check.append(doc.createTextNode(' '));
      check.append(actionButton(doc, 'project-page-check-again', t('project.slice.checkAgain', 'Check again'), { pageAction: 'check-again', projectId, sliceId: slice.id }));
    }
    body.append(check);
  } else if (slice.checkAgain) {
    body.append(actionButton(doc, 'project-page-check-again', t('project.slice.checkAgain', 'Check again'), { pageAction: 'check-again', projectId, sliceId: slice.id }));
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
      line.append(actionButton(doc, 'project-page-warning-dismiss', t('project.warning.dismiss', 'Dismiss…'), { pageAction: 'warning-dismiss', projectId, sliceId: slice.id, kind: item.kind }));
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
        line.append(actionButton(doc, 'project-page-warning-undismiss', t('common.action.undo', 'Undo'), { pageAction: 'warning-undismiss', projectId, sliceId: slice.id, kind: item.kind }));
      }
      dismissed.append(line);
    }
    body.append(dismissed);
  }
  if (slice.note) body.append(el(doc, 'p', 'project-slice-note', slice.note));
  if (list(slice.contributors).length) body.append(contributorsNode(doc, slice.contributors, { el, actionButton }));
  if (slice.links.length) body.append(linksNode(doc, slice.links, { removable: slice.menu ? slice.id : '', projectId }));
  if (slice.usageText) body.append(el(doc, 'p', 'project-item-usage project-slice-usage', slice.usageText));
  row.append(body);
  return row;
}

// The dialogs' shared words.
const THE_SLICE = () => t('project.dialog.theSlice', 'the slice');
const THE_GROUP = () => t('project.dialog.theGroup', 'the release group');
const WHY = () => t('project.dialog.why', 'Why');
const CANCEL = () => t('common.action.cancel', 'Cancel');
const SAVE = () => t('common.action.save', 'Save');
const ADD = () => t('common.action.add', 'Add');
const OPTIONAL = () => t('project.dialog.optional', 'Optional');
const FIELD_TITLE = () => t('project.dialog.title', 'Title');
const FIELD_GOAL = () => t('project.dialog.goal', 'Goal');
const FIELD_KEY = () => t('project.dialog.key', 'Key');
const FIELD_COMMIT = () => t('project.dialog.commit', 'Commit');
const KEY_HINT = () => t('project.dialog.keyHint', 'Letters, digits, ., - and _.');
const RELEASE_NOTES = () => t('project.dialog.releaseNotes', 'Release notes');

// "It is in progress: no implementer handed it in."
function verifyNotHandedIn(state) {
  switch (state) {
    case 'in_progress': return t('project.verifyDialog.notHandedInProgress', 'It is in progress: no implementer handed it in.');
    case 'ready': return t('project.verifyDialog.notHandedInReady', 'It is ready: no implementer handed it in.');
    default: return t('project.verifyDialog.notHandedIn', 'It is {state}: no implementer handed it in.', { state: (SLICE_STATE_TEXT[state] || state).toLowerCase() });
  }
}

const REOPEN_STATES = Object.freeze([
  ['in_progress', SLICE_STATE_TEXT.in_progress, t('project.reopen.inProgressHint', 'You take it back to work on.')],
  ['implemented', SLICE_STATE_TEXT.implemented, t('project.reopen.implementedHint', 'The work stands; it is verified again.')],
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
  const title = el(doc, 'h3', 'project-reopen-title', t('project.reopen.title', 'Reopen {slice}', { slice: toText(sliceKey) || THE_SLICE() }));
  title.id = 'project-reopen-title';
  form.append(title, el(doc, 'p', 'project-reopen-lead', t('project.reopen.lead', 'Its verification, commit and commit check leave the slice; the history keeps them, with your reason.')));
  const states = el(doc, 'fieldset', 'project-reopen-states');
  states.append(el(doc, 'legend', '', t('project.reopen.backTo', 'Back to')));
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
  const noteLabel = el(doc, 'label', 'project-reopen-note-label', WHY());
  noteLabel.htmlFor = 'project-reopen-note';
  const note = doc.createElement('textarea');
  note.id = 'project-reopen-note';
  note.className = 'project-reopen-note';
  note.name = 'note';
  note.rows = 4;
  note.required = true;
  note.maxLength = noteMax;
  note.placeholder = t('project.reopen.notePlaceholder', 'What the verification missed');
  form.append(noteLabel, note);
  const error = el(doc, 'p', 'project-reopen-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  form.append(error);
  const actions = el(doc, 'div', 'project-reopen-actions');
  const cancel = el(doc, 'button', 'project-reopen-cancel', CANCEL());
  cancel.type = 'button';
  const submit = el(doc, 'button', 'project-reopen-submit', t('common.action.reopen', 'Reopen'));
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
  const options = [['', t('project.move.atEnd', 'At the end')]];
  for (const key of target?.slices || []) options.push([key, t('project.move.after', 'After {key}', { key })]);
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
  const title = el(doc, 'h3', 'project-reopen-title', t('project.move.title', 'Move {slice} to milestone', { slice: toText(sliceKey) || THE_SLICE() }));
  title.id = 'project-move-title';
  form.append(title, el(doc, 'p', 'project-reopen-lead', t('project.move.lead', 'It keeps its id, state, history, links and verification.')));
  const milestoneLabel = el(doc, 'label', 'project-reopen-note-label', t('project.move.milestone', 'Milestone'));
  milestoneLabel.htmlFor = 'project-move-milestone';
  const milestone = doc.createElement('select');
  milestone.id = 'project-move-milestone';
  milestone.className = 'project-move-select project-move-milestone';
  milestone.name = 'milestone';
  for (const target of targets) {
    const option = doc.createElement('option');
    option.value = target.id;
    option.textContent = target.parked ? t('project.move.parkedTarget', '{milestone} (parked: counts nowhere)', { milestone: target.title }) : target.title;
    milestone.append(option);
  }
  const positionLabel = el(doc, 'label', 'project-reopen-note-label', t('project.move.position', 'Position'));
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
  const cancel = el(doc, 'button', 'project-reopen-cancel', CANCEL());
  cancel.type = 'button';
  const submit = el(doc, 'button', 'project-reopen-submit', t('project.move.submit', 'Move'));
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
export function formDialogNode(doc, { id, title, lead = '', fields = [], submitLabel = SAVE() }) {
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
  const cancel = el(doc, 'button', 'project-reopen-cancel', CANCEL());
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
    title: m ? t('project.milestoneDialog.renameTitle', 'Rename {milestone}', { milestone: toText(m.key) || t('project.milestoneDialog.theMilestone', 'the milestone') }) : t('project.milestoneDialog.addTitle', 'Add milestone'),
    lead: m ? '' : t('project.milestoneDialog.addLead', 'It is added open, at the end or on top, as the project\'s relay places new milestones.'),
    submitLabel: m ? SAVE() : ADD(),
    fields: [
      { name: 'title', label: FIELD_TITLE(), value: m ? toText(m.ownTitle) : '', maxLength: FORM_LIMITS.title, required: true },
      { name: 'goal', label: FIELD_GOAL(), kind: 'textarea', rows: 3, value: m ? toText(m.goal) : '', maxLength: FORM_LIMITS.goal, placeholder: t('project.milestoneDialog.goalPlaceholder', 'What it delivers (optional)') },
      {
        name: 'key',
        label: FIELD_KEY(),
        value: m ? toText(m.key) : '',
        maxLength: FORM_LIMITS.key,
        required: true,
        pattern: ITEM_KEY_PATTERN,
        readOnly: closed,
        hint: closed ? t('project.milestoneDialog.keyKept', 'A closed milestone keeps its key.') : KEY_HINT(),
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
    title: g ? t('project.releaseDialog.changeTitle', 'Change {group}', { group: toText(g.key) || THE_GROUP() }) : t('project.releaseDialog.addTitle', 'Add release group'),
    lead: g ? '' : t('project.releaseDialog.addLead', 'A release: the milestones and slices that ship together. It is added open; fill it from its ⋮ or a slice\'s.'),
    submitLabel: g ? SAVE() : ADD(),
    fields: [
      {
        name: 'key',
        label: FIELD_KEY(),
        value: g ? toText(g.key) : '',
        maxLength: FORM_LIMITS.key,
        required: true,
        pattern: ITEM_KEY_PATTERN,
        readOnly: released,
        placeholder: g ? '' : t('project.releaseDialog.keyPlaceholder', 'e.g. 1.4.0'),
        hint: released ? t('project.releaseDialog.keyKept', 'A released group keeps its key.') : t('project.releaseDialog.keyHint', 'Letters, digits, ., - and _; the release version is prefilled with it.'),
      },
      { name: 'title', label: FIELD_TITLE(), value: g ? toText(g.title) : '', maxLength: FORM_LIMITS.title, placeholder: OPTIONAL() },
      { name: 'goal', label: FIELD_GOAL(), kind: 'textarea', rows: 3, value: g ? toText(g.goal) : '', maxLength: FORM_LIMITS.goal, placeholder: t('project.releaseDialog.goalPlaceholder', 'What it ships (optional)') },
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
    title: t('project.membersDialog.title', 'Milestones and slices of {group}', { group: toText(g.key) || THE_GROUP() }),
    lead: t('project.membersDialog.lead', 'Keys, separated by commas or spaces. A milestone brings all its slices; a slice counts in one release group only, so one taken here leaves the group it was in.'),
    fields: [
      { name: 'milestones', label: t('project.membersDialog.milestones', 'Milestones'), kind: 'textarea', rows: 2, value: list(g.milestoneKeys).join(', '), maxLength: FORM_LIMITS.note },
      { name: 'slices', label: t('project.membersDialog.slices', 'Slices'), kind: 'textarea', rows: 2, value: list(g.sliceKeys).join(', '), maxLength: FORM_LIMITS.note },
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
    title: t('project.closeDialog.title', 'Close {group} as a release', { group: toText(g.key) || THE_GROUP() }),
    lead: open.length
      ? t('project.closeDialog.leadOpen', 'Not merged or dropped yet: {keys}. The close goes once every slice is merged or dropped.', { keys: keysText(open) })
      : t('project.closeDialog.leadReady', 'Every slice is merged or dropped. The release records the version, the commit and the notes.'),
    submitLabel: t('project.closeDialog.submit', 'Close as release'),
    fields: [
      { name: 'releaseVersion', label: t('project.closeDialog.version', 'Release version'), value: toText(g.key), maxLength: FORM_LIMITS.key, required: true },
      { name: 'commit', label: FIELD_COMMIT(), value: '', maxLength: FORM_LIMITS.ref, required: true, placeholder: t('project.closeDialog.commitPlaceholder', 'The commit it ships, its full id') },
      { name: 'tag', label: t('project.closeDialog.tag', 'Tag'), value: '', maxLength: FORM_LIMITS.ref, placeholder: OPTIONAL() },
      { name: 'notes', label: RELEASE_NOTES(), kind: 'textarea', rows: 8, value: toText(g.notesDraft), maxLength: FORM_LIMITS.notes },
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
    title: t('project.notesDialog.title', 'Release notes of {release}', { release: toText(obj(g.release).releaseVersion) || toText(g.key) || t('project.notesDialog.theRelease', 'the release') }),
    fields: [{ name: 'notes', label: RELEASE_NOTES(), kind: 'textarea', rows: 10, value: toText(obj(g.release).notes), maxLength: FORM_LIMITS.notes }],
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
    .map((group) => [toText(group.id), group.state === 'released' ? t('project.sliceReleaseDialog.released', '{group} (released)', { group: toText(group.key) }) : toText(group.key), toText(group.title)]);
  options.push(['', t('project.sliceReleaseDialog.none', 'None'), t('project.sliceReleaseDialog.noneHint', 'In no release group')]);
  return formDialogNode(doc, {
    id: 'slice-release',
    title: t('project.sliceReleaseDialog.title', 'Release group of {slice}', { slice: toText(s.key) || THE_SLICE() }),
    lead: t('project.sliceReleaseDialog.lead', 'A slice counts in one release group: choosing another moves it there.'),
    submitLabel: SAVE(),
    fields: [{ name: 'releaseGroupId', label: t('project.sliceReleaseDialog.label', 'Release group'), kind: 'radio', value: current, options }],
  });
}

const SLICE_STATE_OPTIONS = Object.freeze([
  ['planned', SLICE_STATE_TEXT.planned, t('project.sliceDialog.plannedHint', 'Not to be taken yet.')],
  ['ready', SLICE_STATE_TEXT.ready, t('project.sliceDialog.readyHint', 'An agent may take it.')],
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
  if (!s) fields.push({ name: 'key', label: FIELD_KEY(), maxLength: FORM_LIMITS.key, required: true, pattern: ITEM_KEY_PATTERN, hint: KEY_HINT() });
  fields.push({ name: 'title', label: FIELD_TITLE(), value: s ? toText(s.title) : '', maxLength: FORM_LIMITS.title, required: true });
  fields.push({ name: 'notes', label: t('project.sliceDialog.notes', 'Notes'), kind: 'textarea', rows: 6, value: s ? (typeof s.notes === 'string' ? s.notes : '') : '', maxLength: FORM_LIMITS.notes, placeholder: t('project.sliceDialog.notesPlaceholder', 'Markdown (optional)') });
  if (s) fields.push({ name: 'specRef', label: t('project.sliceDialog.spec', 'Spec'), value: toText(s.specRef), maxLength: FORM_LIMITS.ref, placeholder: t('project.sliceDialog.specPlaceholder', 'A path, link or heading (optional)') });
  if (s) {
    fields.push({
      name: 'dependsOn',
      label: t('project.sliceDialog.dependsOn', 'Depends on'),
      value: toText(dependsOn),
      placeholder: t('project.sliceDialog.dependsOnPlaceholder', 'Slice keys (optional)'),
      hint: t('project.sliceDialog.dependsOnHint', 'Keys of slices of this project, separated by commas; empty for none.'),
    });
  }
  if (!s || ['planned', 'ready'].includes(s.state)) {
    fields.push({ name: 'state', label: t('project.sliceDialog.state', 'State'), kind: 'radio', value: s ? s.state : 'planned', options: SLICE_STATE_OPTIONS });
  }
  const where = toText(obj(milestone).title) || toText(obj(milestone).key);
  return formDialogNode(doc, {
    id: 'slice',
    title: s ? t('project.sliceDialog.editTitle', 'Edit {slice}', { slice: toText(s.key) || THE_SLICE() })
      : (where ? t('project.sliceDialog.addToTitle', 'Add slice to {milestone}', { milestone: where }) : t('project.sliceDialog.addTitle', 'Add slice')),
    lead: s ? '' : t('project.sliceDialog.addLead', 'It goes at the end of the milestone or on top, as the project\'s relay places new slices.'),
    submitLabel: s ? SAVE() : ADD(),
    fields,
  });
}

/** Remove a slice's link: the link named, as text. */
export function removeLinkDialogNode(doc, { linkText = '', sliceKey = '' } = {}) {
  return formDialogNode(doc, {
    id: 'link',
    title: toText(sliceKey) ? t('project.linkDialog.titleFrom', 'Remove the link from {slice}?', { slice: toText(sliceKey) }) : t('project.linkDialog.title', 'Remove the link?'),
    lead: t('project.linkDialog.lead', '{link}. The history keeps that it was removed.', { link: toText(linkText) || t('project.linkDialog.theLink', 'The link') }),
    submitLabel: t('common.action.remove', 'Remove'),
  });
}

/** Drop a slice: the reason, which its history keeps. */
export function dropDialogNode(doc, { sliceKey = '' } = {}) {
  return formDialogNode(doc, {
    id: 'drop',
    title: t('project.dropDialog.title', 'Drop {slice}', { slice: toText(sliceKey) || THE_SLICE() }),
    lead: t('project.dropDialog.lead', 'It stays in the milestone, counted nowhere; Restore takes it back to planned.'),
    submitLabel: t('project.dropDialog.submit', 'Drop'),
    fields: [{ name: 'note', label: WHY(), kind: 'textarea', rows: 3, maxLength: FORM_LIMITS.note, required: true, placeholder: t('project.dropDialog.notePlaceholder', 'Why it is not needed') }],
  });
}

/**
 * The owner's "Mark verified…": an optional note and the commit, the
 * implemented one unless the owner names another. On a project with a repo
 * the commit is checked first; one in progress or ready says that no
 * implementer handed it in.
 */
export function verifyDialogNode(doc, { sliceKey = '', state = '', commit = '', repo = false } = {}) {
  const handedIn = state === 'implemented';
  const lead = [
    handedIn ? '' : verifyNotHandedIn(state),
    repo ? t('project.verifyDialog.repoLead', 'The commit is checked on the slice\'s target branch first, as an agent\'s verify is.') : t('project.verifyDialog.noRepoLead', 'The project has no repository: no commit check runs.'),
  ].filter(Boolean).join(' ');
  return formDialogNode(doc, {
    id: 'verify',
    title: t('project.verifyDialog.title', 'Mark {slice} verified', { slice: toText(sliceKey) || THE_SLICE() }),
    lead,
    submitLabel: t('project.verifyDialog.submit', 'Mark verified'),
    fields: [
      { name: 'note', label: t('project.verifyDialog.note', 'Note (optional)'), kind: 'textarea', rows: 3, maxLength: FORM_LIMITS.note, placeholder: t('project.verifyDialog.notePlaceholder', 'What you checked') },
      { name: 'commit', label: repo ? FIELD_COMMIT() : t('project.verifyDialog.commitOptional', 'Commit (optional)'), value: toText(commit), maxLength: 64, placeholder: t('project.verifyDialog.commitPlaceholder', 'The full commit id') },
    ],
  });
}

/** Dismiss a commit-check warning, or mark it confirmed, with a note (the history keeps it). */
export function dismissWarningDialogNode(doc, { sliceKey = '', warningText = '' } = {}) {
  return formDialogNode(doc, {
    id: 'warning-dismiss',
    title: t('project.dismissDialog.title', 'Dismiss a warning on {slice}', { slice: toText(sliceKey) || THE_SLICE() }),
    // The warning is the relay's text: it leads as it came.
    lead: `${toText(warningText)} ${t('project.dismissDialog.lead', 'It stays away for this commit; a new commit or another warning raises it again. Undo brings it back.')}`.trim(),
    submitLabel: t('project.dismissDialog.submit', 'Dismiss'),
    fields: [
      {
        name: 'mode',
        label: t('project.dismissDialog.as', 'As'),
        kind: 'radio',
        value: 'dismissed',
        options: [
          ['dismissed', t('project.dismissDialog.dismiss', 'Dismiss'), t('project.dismissDialog.dismissHint', 'It does not apply here.')],
          ['confirmed', t('project.dismissDialog.confirm', 'Mark confirmed'), t('project.dismissDialog.confirmHint', 'You checked the commit yourself.')],
        ],
      },
      { name: 'note', label: WHY(), kind: 'textarea', rows: 3, maxLength: 500, required: true, placeholder: t('project.dismissDialog.notePlaceholder', 'e.g. the commit is in another repository') },
    ],
  });
}

// The note of a claim the owner releases, which the history shows; a reason
// follows it after a colon.
export const RELEASE_NOTE = 'claim released by the owner'; // i18n-ignore: the note the relay keeps, which agents read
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
    title: t('project.releaseClaimDialog.title', 'Release the claim on {slice}', { slice: toText(sliceKey) || THE_SLICE() }),
    lead: `${who ? `${t('project.releaseClaimDialog.heldBy', 'Held by {who}.', { who })} ` : ''}${t('project.releaseClaimDialog.lead', 'It goes back to ready, for any session to take.')}`,
    submitLabel: t('project.releaseClaimDialog.submit', 'Release'),
    fields: [{ name: 'note', label: t('project.releaseClaimDialog.note', 'Why (optional)'), kind: 'textarea', rows: 3, maxLength: RELEASE_REASON_MAX, placeholder: t('project.releaseClaimDialog.notePlaceholder', 'The history keeps it') }],
  });
}

// A milestone's ⋮ button: outside its summary (no button inside a button),
// pinned to the head's right edge.
function milestoneMenuButton(doc, milestone) {
  const button = actionButton(doc, 'project-milestone-menu', MENU_MARK, { pageAction: 'milestone-menu', milestoneId: milestone.id });
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-label', t('project.milestone.actionsNamed', 'Milestone {milestone}: actions', { milestone: milestone.title }));
  button.title = t('project.milestone.actions', 'Milestone actions');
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
  button.setAttribute('aria-label', anyOpen ? t('project.milestone.foldAllNamed', 'Milestone {milestone}: fold all slices', { milestone: title })
    : t('project.milestone.unfoldAllNamed', 'Milestone {milestone}: unfold all slices', { milestone: title }));
  button.title = anyOpen ? t('project.milestone.foldAll', 'Fold all') : t('project.milestone.unfoldAll', 'Unfold all');
  button.replaceChildren(foldAllIcon(button.ownerDocument, anyOpen));
}

// A milestone's Fold all, for the slices it shows that fold (`slices`).
function foldAllButton(doc, milestone, { projectId, slices, unfolded }) {
  const button = actionButton(doc, 'project-milestone-fold-all', undefined, { pageAction: 'milestone-fold-all', milestoneId: milestone.id, milestoneTitle: milestone.title });
  button.setAttribute('aria-controls', slices.map((slice) => sliceBodyId(projectId, slice.id)).join(' '));
  setFoldAllButton(button, slices.some((slice) => unfolded.has(slice.id)));
  return button;
}

// "<name>: progress", a bar's name.
const progressName = (name) => t('project.progress.name', '{name}: progress', { name });

// A head's right part: its buttons in a strip of their own, outside the
// summary and the slice's head, so a tap there that misses a button does nothing.
function toolsStrip(doc, className, buttons) {
  const strip = el(doc, 'div', `project-head-tools ${className}`);
  strip.append(...buttons);
  return strip;
}

export const ADD_RELEASE_LABEL = `+ ${t('project.releases.add', 'add Release')}`;

// A release group's ⋮: what its menu reads is the page's own (by its id).
function releaseMenuButton(doc, group) {
  const button = actionButton(doc, 'project-release-menu', MENU_MARK, { pageAction: 'release-menu', releaseId: group.id });
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-label', t('project.releases.actionsNamed', 'Release group {group}: actions', { group: group.key }));
  button.title = t('project.releases.actions', 'Release group actions');
  return button;
}

/**
 * The release groups above the milestones: shown while there are any, or
 * while the owner may add one ("+ add Release" in the section's head). Each group is
 * a fold (an open one unfolded, a released one folded; this browser keeps
 * the choice) holding its record, its milestones and its Single slices; nest.loose below.
 */
function releasesNode(doc, model, options) {
  const { releases, nest } = model.blocks.milestones;
  if (!releases.groups.length && !releases.add) return null;
  const node = el(doc, 'div', 'project-releases');
  const head = node.appendChild(el(doc, 'div', 'project-releases-head'));
  head.append(el(doc, 'h4', 'project-releases-title', t('project.releases.title', 'Releases')));
  if (releases.add) {
    const add = actionButton(doc, 'project-release-add', ADD_RELEASE_LABEL, { pageAction: 'add-release' });
    add.setAttribute('aria-haspopup', 'dialog');
    add.title = t('project.releases.addTitle', 'Add a release group');
    head.append(add);
  }
  if (releases.hint) node.append(el(doc, 'p', 'project-releases-order-hint', releases.hint));
  const rows = nest ? node.appendChild(el(doc, 'ul', 'project-release-list')) : null;
  // A group the page funnel leaves out goes with its milestones and Single slices.
  for (const item of nest?.groups || []) if (!item.hidden) rows.append(releaseGroupNode(doc, model, item, options));
  node.append(...singlesNode(doc, model, '', nest?.loose || [], nest?.looseSummary, options));
  const { emptyText } = model.blocks.milestones.releaseFilter;
  if (emptyText) node.append(el(doc, 'p', 'project-page-empty project-releases-empty', emptyText));
  return node;
}

// Single slices the search shows: bar, dropped count, usage.
function singlesNode(doc, model, groupId, singles, summary, options) {
  const shown = singles.filter((slice) => !slice.hidden);
  if (!shown.length) return groupId && singles.length ? [el(doc, 'p', 'project-page-empty', t('project.filter.hidden', '{what} hidden', { what: sliceCount(singles.length) }))] : [];
  const box = Object.assign(el(doc, 'details', 'project-release-singles'), { open: true });
  box.dataset.foldId = singlesFoldId(groupId);
  const title = t('project.releases.singles', 'Single slices ({count})', { count: shown.length });
  const head = box.appendChild(el(doc, 'summary', 'project-release-singles-head'));
  head.append(el(doc, 'span', 'project-release-singles-title', title), progressNode(doc, summary.progress, { tag: 'span', className: 'project-release-progress', name: progressName(title) }));
  if (summary.droppedText) head.append(el(doc, 'span', 'project-release-merged', summary.droppedText));
  if (summary.usageText) box.append(el(doc, 'p', 'project-item-usage project-release-usage', summary.usageText));
  box.appendChild(el(doc, 'ol', 'project-slices')).append(...shown.map((slice) => sliceNode(doc, slice, { projectId: model.id, open: options.unfolded.has(slice.id) })));
  return [box];
}

function releaseGroupNode(doc, model, { group, milestones, singles, summary, open }, options) {
  const row = el(doc, 'li', `project-release is-${group.state}${group.menu ? ' has-menu' : ''}`);
  row.dataset.releaseId = group.id;
  const fold = el(doc, 'details', 'project-release-fold');
  fold.dataset.foldId = group.id;
  fold.open = open;
  const head = el(doc, 'summary', 'project-release-head');
  markReleaseDrag(head, group, model.blocks.milestones.releases.groups, model.blocks.milestones.releases.sorted);
  head.append(el(doc, 'span', 'project-release-key', group.key));
  if (group.title) head.append(el(doc, 'span', 'project-release-title', group.title));
  head.append(el(doc, 'span', 'project-release-state', group.stateText));
  if (group.progress) head.append(progressNode(doc, group.progress, { tag: 'span', className: 'project-release-progress', name: progressName(group.key) }));
  head.append(el(doc, 'span', 'project-release-merged', group.mergedText));
  fold.append(head);
  if (group.goal) fold.append(el(doc, 'p', 'project-release-goal', group.goal));
  if (group.usageText) fold.append(el(doc, 'p', 'project-item-usage project-release-usage', group.usageText));
  if (group.sinceText) fold.append(el(doc, 'p', 'project-release-since', group.sinceText));
  if (!group.released && group.openKeys.length) fold.append(el(doc, 'div', 'project-release-open', t('project.releases.openKeys', 'Open: {keys}', { keys: keysText(group.openKeys) })));
  if (group.release) {
    const record = el(doc, 'div', 'project-release-record');
    record.textContent = [
      t('project.releases.released', 'Released {release}', { release: group.release.releaseVersion || group.key }),
      group.release.commit ? t('project.releases.commit', 'commit {commit}', { commit: group.release.commit }) : '',
      group.release.tag ? t('project.releases.tag', 'tag {tag}', { tag: group.release.tag }) : '',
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
  fold.append(...singlesNode(doc, model, group.id, singles, summary, options));
  if (!milestones.length && !singles.length) fold.append(el(doc, 'p', 'project-page-empty', t('project.releases.empty', 'Nothing in this group yet.')));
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
  chip.title = t('project.slice.elsewhereTitle', 'In release group {group}: shown there', { group: slice.elsewhere });
  chip.setAttribute('aria-label', t('project.slice.elsewhere', 'In release group {group}', { group: slice.elsewhere }));
  head.append(chip);
  row.append(head);
  return row;
}

function milestonesNode(doc, model, { unfolded, milestoneFilterOpen = '' }) {
  const node = block(doc, 'milestones', t('project.block.milestones', 'Milestones and progress'));
  const options = { unfolded, milestoneFilterOpen };
  const releases = releasesNode(doc, model, options);
  if (releases) node.append(releases);
  const { milestones, emptyText, nest } = model.blocks.milestones;
  if (emptyText) node.append(el(doc, 'p', 'project-page-empty', emptyText));
  const rest = nest ? nest.ungrouped : milestones;
  if (nest && rest.some((milestone) => !milestone.hidden)) node.append(el(doc, 'h4', 'project-ungrouped-title', t('project.milestones.ungrouped', 'Milestones in no release group')));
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
  if (milestone.closed) summary.append(el(doc, 'span', 'project-milestone-closed', t('project.milestone.closed', 'closed')));
  if (milestone.parked) summary.append(el(doc, 'span', 'project-milestone-closed', t('project.milestone.parked', 'parked')));
  summary.append(...[agentsActiveNode(doc, milestone.agentsActive)].filter(Boolean));
  // Its own bar, in the summary: seen folded and unfolded.
  if (milestone.progress) {
    summary.append(progressNode(doc, milestone.progress, { tag: 'span', className: 'project-milestone-progress', name: progressName(milestone.title) }));
  }
  fold.append(summary);
  if (list(milestone.live).length) fold.append(liveNode(doc, milestone.live, { className: 'is-milestone' }));
  if (milestone.usageText) fold.append(el(doc, 'p', 'project-item-usage project-milestone-usage', milestone.usageText));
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
  } else if (!milestone.away) {
    fold.append(el(doc, 'p', 'project-page-empty', t('project.release.noSlices', 'No slices yet.')));
  }
  for (const [group, count] of milestone.away || []) fold.append(el(doc, 'p', 'project-page-empty', `${t('project.slice.elsewhere', 'In release group {group}', { group })} · ${sliceCount(count)}`));
  const buttons = [];
  const folding = milestone.slices.filter((slice) => !slice.elsewhere && !slice.hidden && !slice.filtered && hasFold(slice) && !!slice.id);
  if (folding.length) buttons.push(foldAllButton(doc, milestone, { projectId: model.id, slices: folding, unfolded }));
  if (milestone.funnel) {
    buttons.push(funnelButton(doc, {
      className: 'project-milestone-filter',
      label: t('project.milestone.filterNamed', 'Milestone {milestone}: filter slices', { milestone: milestone.title }),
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
  node.append(el(doc, 'span', 'project-page-card-kind', t('project.card.verify', 'Verify')));
  node.append(doc.createTextNode(` ${[toText(item.sliceKey), toText(item.sliceTitle)].filter(Boolean).join(' · ')}`));
  return node;
}

function waitingNode(doc, model, { now }) {
  const node = block(doc, 'waiting', t('project.block.waiting', 'Waiting on you'));
  const { verifications, cards, emptyText, importState, importNote, importSessionId } = model.blocks.waiting;
  if (emptyText) node.append(el(doc, 'p', 'project-page-empty', emptyText));
  if (importNote) {
    const row = el(doc, 'p', `project-page-import-state is-${importState}`, importNote);
    if (importSessionId) row.append(' ', actionButton(doc, 'project-page-session', t('project.import.openSession', 'Open the session'), { pageAction: 'open', sessionId: importSessionId }));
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
      if (card.self && card.conversationId) row.append(actionButton(doc, 'project-page-session', t('project.card.open', 'Open'), { pageAction: 'open', sessionId: card.conversationId }));
      else if (card.openUrl) row.append(openThereLink(doc, card.openUrl));
      rows.append(row);
    }
    node.append(rows);
  }
  return node;
}

function runningNode(doc, model) {
  const node = block(doc, 'running', t('project.block.running', 'Running now'));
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
      if (row.queued) item.append(el(doc, 'span', 'project-page-change-who', t('project.changes.deliveredLate', 'delivered late')));
      if (row.age) item.append(el(doc, 'span', 'project-page-age', row.age));
      rows.append(item);
    }
    node.append(rows);
  }
  if (changes.older) node.append(actionButton(doc, 'project-page-older', t('project.changes.older', 'Older changes'), { pageAction: 'older', before: changes.older }));
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// An icon button of the pinned bar: the emoji its face, the words its name.
function toolbarIcon(doc, className, icon, label, data) {
  const button = actionButton(doc, `${className} project-page-icon`, icon, data);
  button.setAttribute('aria-label', label);
  button.title = label;
  return button;
}

export const ADD_MILESTONE_LABEL = t('project.toolbar.addMilestone', 'Add milestone');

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

export const SETTINGS_GEAR_LABEL = t('project.toolbar.settings', 'Project settings');

// The ⚙ that opens the project's settings dialog; a dot while the project moves.
function settingsGear(doc, { moving = false } = {}) {
  const button = toolbarIcon(doc, `project-page-settings${moving ? ' is-moving' : ''}`, '⚙️', SETTINGS_GEAR_LABEL, { pageAction: 'settings' });
  button.setAttribute('aria-haspopup', 'dialog');
  if (moving) {
    button.append(el(doc, 'span', 'project-page-gear-dot'));
    const moving = t('project.toolbar.moving', 'the project is moving');
    button.title = `${SETTINGS_GEAR_LABEL} · ${moving}`;
    button.setAttribute('aria-label', `${SETTINGS_GEAR_LABEL} (${moving})`);
  }
  return button;
}

/**
 * The page's DOM. `page` the route's answer, or null while it loads;
 * `failed` a refusal to show instead (with `openThere`, the relay a moved
 * project went to); `settings(doc, page)` what the page shows of the
 * settings, or null: `{ gear, status }`, the ⚙ that opens them (`gear.moving`
 * gives it a dot) and a moving project's move under the head;
 * `unfolded` the ids of the slices shown unfolded (every other one folded);
 * `filterMode`, `shownAnyway`, `search`, `releaseMode` and `shownReleases` what
 * the page funnel leaves out (pageModel); `filterOpen` whether its popover
 * is open. `sliceFilters` and
 * `shownSlices` what the milestones' funnels leave out (pageModel);
 * `milestoneFilterOpen` the id of the milestone whose funnel's popover is open.
 * A paired relay's page: `allowed` the owner ops its home allows (pageModel),
 * `homeLink` `{ name, url }` the "Do this on <home>" link in the settings'
 * place, and `offline` true while it is shown as it was, greyed, with
 * `readOnlyText` its banner.
 */
export function renderProjectPage(doc, page, { lastSeen = null, now = Date.now(), selfNow = now, failed = '', openThere = '', formatDate, formatTime, settings = null, unfolded = null, filterMode = 'all', shownAnyway = null, search = '', filterOpen = false, sliceFilters = null, shownSlices = null, releaseMode = 'all', shownReleases = null, milestoneFilterOpen = '', allowed = null, readOnlyText = '', homeLink = null, offline = false } = {}) {
  const root = el(doc, 'div', `project-page${offline && page && !failed ? ' is-offline' : ''}`);
  const bar = el(doc, 'div', 'project-page-toolbar');
  bar.append(actionButton(doc, 'project-page-back', `← ${t('project.toolbar.back', 'Projects')}`, { pageAction: 'back' }));
  root.append(bar);
  if (failed || !page) {
    root.append(el(doc, 'p', 'projects-message', failed || t('project.page.loading', 'Loading the project…')));
    const url = openThereUrl(openThere);
    if (url) root.append(openThereLink(doc, url));
    return root;
  }
  const model = pageModel(page, { lastSeen, now, selfNow, formatDate, formatTime, filterMode, shownAnyway, search, sliceFilters, shownSlices, releaseMode, shownReleases, allowed, readOnlyText });
  root.dataset.projectId = model.id;
  const kit = settings?.(doc, page) || null;
  const actions = el(doc, 'div', 'project-page-toolbar-actions');
  if (model.addMilestone) actions.append(addMilestoneButton(doc));
  actions.append(funnelButton(doc, { className: 'project-page-filter project-page-icon', popover: PAGE_FILTER_POPOVER_ID, expanded: filterOpen, funnel: model.blocks.milestones.funnel, data: { pageAction: 'page-filter' } }));
  if (kit?.gear) actions.append(settingsGear(doc, kit.gear));
  const homeUrl = homeLink ? openThereUrl(homeLink.url) : '';
  if (homeUrl) {
    const link = openThereLink(doc, homeUrl, t('project.toolbar.homeLink', 'Do this on {relay}', { relay: toText(homeLink.name) || t('project.toolbar.itsHome', 'its home') }));
    link.classList.add('project-page-home-link');
    link.title = t('project.toolbar.homeLinkTitle', 'Settings, closing a milestone and more are done on the project\'s home relay.');
    actions.append(link);
  }
  // 📈 opens the usage modal, which loads the usage then (project-usage-modal.mjs).
  const usage = toolbarIcon(doc, 'project-page-usage', '📈', USAGE_BUTTON_LABEL, { pageAction: 'usage' });
  usage.setAttribute('aria-haspopup', 'dialog');
  actions.append(usage);
  actions.append(toolbarIcon(doc, 'project-page-refresh', '🔄', t('common.action.refresh', 'Refresh'), { pageAction: 'refresh' }));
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
    if (model.blocks.waiting.importState === 'proposed') answer.append(actionButton(doc, 'project-page-import-answer', t('common.action.confirm', 'Confirm'), { ...data, pageAction: 'import-confirm' }));
    answer.append(actionButton(doc, 'project-page-import-answer', t('common.action.discard', 'Discard'), { ...data, pageAction: 'import-discard' }));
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
  root.append(milestonesNode(doc, model, { unfolded: new Set(unfolded || []), milestoneFilterOpen }), waitingNode(doc, model, { now }), runningNode(doc, model), changesNode(doc, model));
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
  :root { --chip-planned: #8b949e; --chip-ready: #39c5bb; --chip-in-progress: #e3b341; --chip-implemented: #bc8cff; --chip-verified: #3fb950; }
  :root[data-theme="light"] { --chip-planned: #656d76; --chip-ready: #0a7d72; --chip-in-progress: #9a6700; --chip-implemented: #8250df; --chip-verified: #1a7f37; }
  .project-slice.is-planned .project-slice-chip { --chip: var(--chip-planned); border-style: dashed; }
  .project-slice.is-ready .project-slice-chip { --chip: var(--chip-ready); }
  .project-slice.is-in_progress .project-slice-chip { --chip: var(--chip-in-progress); }
  .project-slice.is-implemented .project-slice-chip { --chip: var(--chip-implemented); }
  .project-slice.is-verified .project-slice-chip { --chip: var(--chip-verified); }
  .project-slice:is(.is-planned, .is-ready, .is-in_progress, .is-implemented, .is-verified) .project-slice-chip {
    border-color: var(--chip); color: var(--chip); background: color-mix(in srgb, var(--chip) 13%, transparent); font-weight: 600;
  }
  .project-slice.is-dropped .project-slice-chip { color: var(--muted); text-decoration: line-through; opacity: 0.75; }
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
  .project-slice-verified-by { color: var(--muted); font-size: var(--fs-meta-sm); }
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
  }
${PROJECT_USAGE_CSS}`;

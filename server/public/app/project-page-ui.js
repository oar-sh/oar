// A project's page, in the Projects view's place: opened from a project's
// row in the list, from a group's project line in the sidebar, or from a
// link to it (`?project=<id>`).
// project-page-view.mjs builds the DOM; this module loads, keeps and acts.
//
// Opening the page, and Refresh, ask the paired relays as well (the relay
// asks them at most every 30 s). A change of the project, or a card asked or
// answered, reloads it from this relay only, with the paired relays' last
// answers. Nothing is loaded while the page is closed.
//
// A paired relay's project (its home's tracker at level 4 and up) opens here
// too: read through `/api/projects/remote/<relayId>/<projectId>`, and every
// change goes as the owner op of its route to `…/write`. Only the ops its home
// allows this relay are offered; the settings and closing a milestone link to
// the home ("Do this on <home>"). It reads again every 30 s while visible, and
// when the browser is back online. A home gone offline leaves the page as it
// was, greyed and read-only; a change whose outcome is unknown reads the page
// again at once.

import { apiFetch, readableServerError } from './api-client.js';
import { showTransientRelayNotice } from './store.js';
import { createCoalescedRefresh } from './inbox-view.mjs';
import { captureDrafts, restoreDrafts } from './inbox-ui.js';
import { bindFilterReset, closeContextMenu, openContextMenu } from './context-menu.mjs';
import {
  claimHolderText, closeBlockText, dependencyKeysOf, dependencyKeysText, dropDialogNode, fillMovePositions, filterPopoverNode, finishedFilter, ITEM_KEY_PATTERN, milestoneDialogNode, modeHides, removeLinkDialogNode, sliceDialogNode, sliceMenuItems, milestoneMenuItems, milestoneOfSlice, moveDialogNode, moveProjectEntries, moveTargets,
  MILESTONE_FILTER_POPOVER_ID, pageModel, pageSearch, milestoneSliceFilter, PAGE_FILTER_POPOVER_ID, PROJECT_PAGE_CSS, pruneMilestoneFolds, pruneSliceStateFilters, pruneUnfoldedSlices, readFilterMode, readLastSeen, readMilestoneFolds, readSliceStateFilters, readUnfoldedSlices, renderProjectPage,
  releaseDialogNode, releaseNote, reopenDialogNode, keyList, releaseCloseDialogNode, releaseGroupDialogNode, releaseMembersDialogNode, releaseMenuItems, releaseNotesDialogNode, sliceReleaseGroupDialogNode, dismissWarningDialogNode, searchHidesSlice, setFoldAllButton, SINCE_VISIT_PAGES_MAX, SLICE_STATES, updateFilterPopover, writeFilterMode, writeLastSeen, writeMilestoneFold, writeSliceStateFilter, writeSlicesUnfolded,
  writeSliceUnfolded, readReleaseFilter, writeReleaseFilter, verifyDialogNode, agoText,
} from './project-page-view.mjs';
import { releaseFilter, releaseGroupsOfSlice } from './project-page-filter.mjs';
import { projectThereUrl } from './projects-view.mjs';
import { bindProjectPageDrag, milestoneDropOrder, sliceDropOrder } from './project-page-drag.mjs';
import { funnelMilestoneIds, milestoneListOf, singlesFoldId, withListOrder } from './project-page-releases.mjs';
import { createReleaseOrder, RELEASE_MOVE_DOWN, RELEASE_MOVE_UP, releaseOrderSorted, withReleaseMoves } from './project-release-order.mjs';
import { closeSettingsDialog, openSettingsDialog, pageSettings, refreshSettingsDialog, settingsAct, settingsDialogIn } from './project-settings-ui.js';
import { projectImportAnswerRefusal, projectImportAnswerRequest } from './project-import-view.mjs';
import { selectUsageTab, usageModalBody, usageModalModel, usageModalNode, usageTabKey } from './project-usage-modal.mjs';
import { fmtDate, t, tp } from './i18n-core.mjs';

const CHANGE_DEBOUNCE_MS = 400;
// Answers that mean the card is not what the page shows any more.
// A paired relay's page: its home did not answer, or does not take this
// relay's owner calls now. The page reads again (and greys, or shows why).
const HOME_CODES = ['PROJECT_HOME_OFFLINE', 'PROJECT_HOME_OUTDATED', 'PROJECT_HOME_NOT_PAIRED', 'PROJECT_HOME_UNPAIRED'];
const VERIFY_STALE_CODES = new Set(['PROJECT_CONFLICT', 'PROJECT_ALREADY_DECIDED', 'PROJECT_MOVING', 'PROJECT_MOVED', ...HOME_CODES]);
// Answers that mean the project is not here, or not writable, any more.
const MOVE_CODES = new Set(['PROJECT_MOVING', 'PROJECT_MOVED', ...HOME_CODES]);
// A Reopen answered with these: the slice is not what the dialog was opened on.
const REOPEN_STALE_CODES = new Set(['PROJECT_CONFLICT', 'PROJECT_NOT_VERIFIED', 'PROJECT_SLICE_NOT_FOUND', 'PROJECT_ARCHIVED', ...MOVE_CODES]);
// A Move answered with these: the slice or a milestone is not what the dialog showed.
const MOVE_STALE_CODES = new Set(['PROJECT_CONFLICT', 'PROJECT_SLICE_NOT_FOUND', 'PROJECT_MILESTONE_NOT_FOUND', 'PROJECT_MILESTONE_CLOSED', 'PROJECT_ARCHIVED', ...MOVE_CODES]);
// An id the address bar would resolve as a path step (`/api/projects/..` is
// `/api/`): never asked for, it is no project of this relay.
const PATH_STEP_IDS = new Set(['.', '..']);
const NOT_HERE_TEXT = t('project.page.notHere', 'That project is not on this relay.');
const CHECK_TEXT = Object.freeze({
  ok: t('project.checkAgain.ok', 'Checked: the commit is on the target branch.'),
  not_on_target: t('project.checkAgain.notOnTarget', 'Checked: the commit is not on the target branch.'),
  missing: t('project.checkAgain.missing', 'Checked: the commit is not in the checkout.'),
  pending: t('project.checkAgain.pending', 'Not checked yet: the checkout could not say. Try again later.'),
  none: t('project.checkAgain.none', 'There is no commit to check.'),
});
// "Check again" answered by an older relay that knows no slice target.
const CHECK_OTHER_BRANCH_TEXT = t('project.checkAgain.otherBranch', 'The relay that made the check runs an older OAR and did not check this slice\'s branch. Nothing was stored.');
// The page's refusals when the relay gave no words of its own.
const TRY_AGAIN_TEXT = () => t('project.notice.tryAgain', 'That did not go through. Try again.');
const PROJECT_CHANGED_TEXT = () => t('project.notice.projectChanged', 'The project changed meanwhile.');
const KEY_RULE_TEXT = () => t('project.notice.keyRule', 'The key is letters, digits, ., - and _.');
const NEED_TITLE_TEXT = () => t('project.notice.needTitle', 'Give it a title.');
const THE_SLICE_TEXT = () => t('project.notice.theSlice', 'The slice');

let projectId = '';
let page = null;
let failed = '';
let openThere = '';
// The highest change number of the last visit, read when the page opened.
let lastSeen = null;
let paint = () => {};
let changeTimer = null;
let nextPaired = false;
let hostBound = false;
// The page funnel's milestones, as chosen on this page (null: as this browser
// keeps it), and the milestones shown anyway because a slice in one was asked
// for. The funnel's search lives here only; while it runs, `searchFolds`
// holds the milestones as they were opened before it ({ before }) and those
// opened or closed by hand during it ({ toggled }); every other milestone it
// finds shows open.
let filterMode = null;
let shownAnyway = new Set();
// Its release groups the same way: as chosen on this page (null: as this
// browser keeps it), and the groups shown anyway because a slice in one was asked for.
let releaseMode = null;
let shownReleases = new Set();
let searchText = '';
let searchFolds = null;
// The page funnel's popover while it is open, beside the page in its host.
let filterPopover = null;
// The milestones' funnels: each one's search by milestone id (the page's
// only; its states are kept in this browser), the slices shown anyway because
// one was asked for, and the one popover open ({ node, milestoneId }).
let sliceSearches = new Map();
let shownSlices = new Set();
let milestoneFilter = null;
// Drag and drop (project-page-drag.mjs): while a row is lifted or dragged the
// page is not repainted (the rows under the pointer stay the ones measured);
// a repaint asked for meanwhile comes once it is let go.
let dragHeld = false;
let heldPaint = false;
// A paired relay's page: its home's relay id ('' for this relay's own), its
// name as the list showed it, the home's clock less the browser's, when the
// page was last read, and `{ name, lastSeenAt }` while its home is offline.
let homeRelayId = '';
let homeName = '';
let skew = 0;
let shownAt = 0;
let offline = null;
let pollTimer = null;
const REMOTE_POLL_MS = 30_000;

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function addStyle() {
  if (document.getElementById('project-page-style')) return;
  const style = document.createElement('style');
  style.id = 'project-page-style';
  style.textContent = PROJECT_PAGE_CSS;
  document.head.append(style);
}

export function isProjectPageOpen() {
  return !!projectId;
}

export function openProjectPageId() {
  return projectId;
}

/** The home relay's id of the open page when it is a paired relay's, else ''. */
export function openProjectPageRelayId() {
  return projectId ? homeRelayId : '';
}

const relayIdOf = (answer) => String(answer?.relay?.id || '');
// What this browser keeps of the project (folds, the last visit) goes by its
// id once the page has loaded: a link may have opened it by its key.
const storeIdOf = (answer) => String(answer?.project?.id || '') || projectId;

// A slice's row or a button of the page that has the focus: a repaint draws
// them anew, and the focus goes to the one drawn in its place.
function pageFocusOf(host) {
  const active = document.activeElement;
  if (!(active instanceof Element) || !host.contains(active) || !active.closest('.project-page')) return null;
  if (active.matches('li.project-slice[data-slice-id]')) return { row: active.dataset.sliceId };
  if (!active.dataset.pageAction) return null;
  return { action: active.dataset.pageAction, sliceId: active.dataset.sliceId || '', milestoneId: active.dataset.milestoneId || '' };
}

function focusOnPageAgain(host, was) {
  if (!was || host.contains(document.activeElement)) return;
  if (was.row) {
    const row = [...host.querySelectorAll('.project-page li.project-slice[data-slice-id]')].find((node) => node.dataset.sliceId === was.row);
    if (!row) return;
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
    return;
  }
  const same = [...host.querySelectorAll('.project-page [data-page-action]')].find((node) => node.dataset.pageAction === was.action
    && (node.dataset.sliceId || '') === was.sliceId && (node.dataset.milestoneId || '') === was.milestoneId);
  same?.focus({ preventScroll: true });
}

/**
 * Draws the page into `host` (the transcript); a reload keeps a note typed
 * into a Verify card. The milestones opened or closed and the slices unfolded
 * by hand are kept in this browser, and those on screen stay as they are even
 * where the browser keeps nothing. A slice's row or a button with the focus
 * keeps it.
 */
export function renderProjectPageInto(host) {
  if (dragHeld) {
    heldPaint = true;
    return;
  }
  const focused = captureDrafts(host);
  const focusedOnPage = pageFocusOf(host);
  const folds = readMilestoneFolds(storage(), relayIdOf(page), storeIdOf(page));
  for (const [id, open] of searchFolds ? searchFolds.before : shownFolds(host)) folds.set(id, open);
  const searching = !!searchText.trim();
  const unfolded = readUnfoldedSlices(storage(), relayIdOf(page), storeIdOf(page));
  const shown = host.querySelector(':scope > .project-page');
  if (shown && shown.dataset.projectId === storeIdOf(page)) {
    for (const head of shown.querySelectorAll('button.project-slice-head[data-slice-fold]')) {
      if (head.getAttribute('aria-expanded') === 'true') unfolded.add(head.dataset.sliceFold);
      else unfolded.delete(head.dataset.sliceFold);
    }
  }
  const next = renderProjectPage(document, offline && page ? { ...page, readOnlyReason: 'home_offline' } : page, {
    lastSeen, failed, openThere, settings: pageSettings, unfolded, filterMode: filterModeNow(), shownAnyway, releaseMode: releaseModeNow(), shownReleases, search: searchText, filterOpen: !!filterPopover,
    sliceFilters: sliceFiltersNow(), shownSlices, milestoneFilterOpen: milestoneFilter?.milestoneId || '', ...remoteView(),
  });
  // What lives beside the page (the funnel's popover, the settings dialog)
  // stays in place, so a repaint keeps its fields' values, focus and caret.
  const overlays = pageOverlays(host);
  if (overlays.length) {
    for (const node of [...host.childNodes]) if (!overlays.includes(node)) node.remove();
    host.insertBefore(next, overlays[0]);
  } else {
    host.replaceChildren(next);
  }
  refreshSettingsDialog(page);
  // The milestones', the release groups' and their Single slices' folds.
  for (const fold of host.querySelectorAll('details[data-fold-id]')) {
    const id = fold.dataset.foldId;
    if (searching) fold.open = searchFolds?.toggled.get(id) ?? true;
    else if (folds.has(id)) fold.open = folds.get(id);
  }
  restoreDrafts(host, focused);
  focusOnPageAgain(host, focusedOnPage);
  markScrolled(host);
  // A page that loads again or is refused has no funnel: its popover goes.
  if (filterPopover && !page) closePageFilter();
  else if (filterPopover) syncPageFilter();
  // So does a milestone's, once its funnel is gone (no slices, or not shown).
  if (milestoneFilter && !milestoneFunnel()) closeMilestoneFilter();
  else if (milestoneFilter) syncMilestoneFilter();
  if (!scrollWatched.has(host)) {
    scrollWatched.add(host);
    host.addEventListener('scroll', () => {
      markScrolled(host);
      placePageFilter();
      placeMilestoneFilter();
    }, { passive: true });
  }
}

// The milestones opened or closed on screen, by id.
function shownFolds(host) {
  return new Map([...host.querySelectorAll('.project-page details[data-fold-id]')].map((fold) => [fold.dataset.foldId, fold.open]));
}

// The nodes beside the page in `host` that a repaint keeps.
function pageOverlays(host) {
  return [filterPopover, milestoneFilter?.node, settingsDialogIn(host)].filter((node) => node && node.parentNode === host);
}

// Each milestone funnel's states (kept in this browser) and search (this page's), by milestone id.
function sliceFiltersNow() {
  const filters = new Map();
  for (const [id, states] of readSliceStateFilters(storage(), relayIdOf(page), storeIdOf(page))) filters.set(id, { states });
  for (const [id, search] of sliceSearches) if (search.trim()) filters.set(id, { ...filters.get(id), search });
  return filters;
}

// Which milestones the funnel shows: the choice made on the page, else this browser's.
function filterModeNow() {
  return filterMode ?? readFilterMode(storage(), relayIdOf(page), storeIdOf(page));
}

// Which release groups the funnel shows: the same.
function releaseModeNow() {
  return releaseMode ?? readReleaseFilter(storage(), relayIdOf(page), storeIdOf(page));
}

// Back and Refresh stay pinned; once the page has scrolled under them, an edge.
const scrollWatched = new WeakSet();
function markScrolled(host) {
  host.querySelector(':scope > .project-page > .project-page-toolbar')?.classList.toggle('is-scrolled', host.scrollTop > 0);
}

async function request(url, { method = 'GET', body = null } = {}) {
  let refusal = '';
  let code = '';
  let details = null;
  let status = 0;
  const response = await apiFetch(url, {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
    onErrorResponse: async (res) => {
      status = res.status;
      try {
        const answer = await res.json();
        refusal = String(answer?.error || '');
        code = String(answer?.code || '');
        details = answer?.details || null;
      } catch {}
      refusal ||= `HTTP ${res.status}`;
    },
  });
  return { ok: !!response, response, refusal, code, details, status };
}

// What the relay says of a project it does not hold.
const notHere = () => ({ ok: false, response: null, refusal: NOT_HERE_TEXT, code: 'PROJECT_NOT_FOUND', details: null, status: 404 });

const projectUrl = (id, rest = '') => `/api/projects/${encodeURIComponent(id)}${rest}`;
// A paired relay's project, through this relay (project-remote-page.mjs).
const remoteUrl = (id, rest = '') => `/api/projects/remote/${encodeURIComponent(homeRelayId)}/${encodeURIComponent(id)}${rest}`;

// ─── A paired relay's page ───────────────────────────────────────────────────

// Each change's route (as a path under the project) and its owner op.
const REMOTE_OPS = Object.freeze([
  ['POST', /^\/slices\/([^/]+)\/check-again$/, 'slice.check_again', 'sliceId'],
  ['POST', /^\/slices\/([^/]+)\/reopen$/, 'slice.reopen', 'sliceId'],
  ['POST', /^\/slices\/([^/]+)\/verify$/, 'slice.verify', 'sliceId'],
  ['POST', /^\/slices\/([^/]+)\/move$/, 'slice.move', 'sliceId'],
  ['POST', /^\/slices\/([^/]+)\/warnings\/(?:dismiss|undismiss)$/, 'slice.warning_dismiss', 'sliceId'],
  ['PATCH', /^\/slices\/([^/]+)$/, 'slice.change', 'sliceId'],
  ['POST', /^\/slices$/, 'slice.add'],
  ['POST', /^\/milestones\/order$/, 'milestones.order'],
  ['POST', /^\/milestones\/([^/]+)\/slices\/order$/, 'slices.order', 'milestoneId'],
  ['POST', /^\/milestones\/([^/]+)\/(close|reopen|park|unpark)$/, 'milestone.', 'milestoneId'],
  ['POST', /^\/milestones$/, 'milestone.add'],
  ['PATCH', /^\/milestones\/([^/]+)$/, 'milestone.change', 'milestoneId'],
  ['DELETE', /^\/links\/(\d+)$/, 'link.remove', 'linkId'],
  ['POST', /^\/verifications\/([^/]+)\/answer$/, 'verification.answer', 'verificationId'],
]);

/** The owner op of a change's route (`rest`, the path under the project), or null. */
export function remoteOpOf(method, rest) {
  for (const [verb, pattern, op, param] of REMOTE_OPS) {
    const match = verb === method ? pattern.exec(String(rest || '')) : null;
    if (!match) continue;
    const params = {};
    if (param) params[param] = param === 'linkId' ? Number(match[1]) : decodeURIComponent(match[1]);
    return { op: op.endsWith('.') ? `${op}${match[2]}` : op, params };
  }
  return null;
}

// The ⋮ menus' entries and the owner op each needs.
const MILESTONE_MENU_OPS = Object.freeze({ rename: 'milestone.change', reopen: 'milestone.reopen', park: 'milestone.park', unpark: 'milestone.unpark', 'add-slice': 'slice.add' });
const SLICE_MENU_OPS = Object.freeze({ edit: 'slice.change', reopen: 'slice.reopen', verify: 'slice.verify', move: 'slice.move', release: 'slice.change', drop: 'slice.change', restore: 'slice.change', 'release-group': 'release.members' });

// The ops the home allows this relay; none while it is offline. Null: this relay's own page.
function allowedOps() {
  if (!homeRelayId) return null;
  return new Set(offline || !Array.isArray(page?.remoteAllowed?.ops) ? [] : page.remoteAllowed.ops);
}

function homeLabel(details = null) {
  const home = (Array.isArray(page?.activity) ? page.activity : []).find((relay) => relay?.home === true);
  return String(details?.relayName || page?.home?.name || home?.name || homeName || '').trim() || t('project.relay.home', 'the home relay');
}

// The project's page on its home.
const homePageUrl = () => projectThereUrl(page?.home?.url, storeIdOf(page));

// "Home relay A offline, last seen 5 min ago; shown as of 14:05." When it
// was last seen is this relay's own reading, so it goes by this clock.
function offlineText() {
  const seen = offline?.lastSeenAt ? agoText(offline.lastSeenAt, Date.now()) : '';
  const time = shownAt ? fmtDate(shownAt, { hour: '2-digit', minute: '2-digit' }) : '';
  const relay = offline?.name || homeLabel();
  const line = seen ? t('project.offline.seen', 'Home relay {relay} offline, last seen {ago}', { relay, ago: seen }) : t('project.offline.line', 'Home relay {relay} offline', { relay });
  return time ? t('project.offline.shownAsOf', '{line}; shown as of {time}.', { line, time }) : t('project.offline.lineEnd', '{line}.', { line });
}

// What a paired relay's page draws beside the page's own options.
function remoteView() {
  if (!homeRelayId) return {};
  const now = Date.now() + skew;
  return {
    now,
    // This relay's own rows age by its own clock.
    selfNow: Date.now(),
    settings: null,
    allowed: allowedOps(),
    homeLink: page ? { name: homeLabel(), url: homePageUrl() } : null,
    offline: !!offline,
    readOnlyText: offline ? offlineText() : '',
  };
}

/**
 * A change of the open page (`rest`, its route's path under the project): to
 * this relay's route, or, on a paired relay's page, as its owner op through
 * this relay. An outcome the home could not say: the page is read again.
 */
async function pageCall(id, rest, { method, body = null }) {
  if (!homeRelayId) return request(projectUrl(id, rest), { method, body });
  const call = remoteOpOf(method, rest);
  if (!call || !allowedOps().has(call.op)) {
    return { ok: false, response: null, refusal: t('project.remote.doneOnHome', 'That is done on {relay}.', { relay: homeLabel() }), code: 'PROJECT_REMOTE_NOT_ALLOWED', details: null, status: 0 };
  }
  const result = await request(remoteUrl(id, '/write'), { method: 'POST', body: { op: call.op, params: call.params, body: body || {} } });
  if (!result.ok && result.code === 'PROJECT_HOME_OFFLINE' && result.details?.outcome === 'unknown') {
    result.refusal = t('project.remote.mayHaveReached', 'The change may have reached {relay}; reading the page again.', { relay: homeLabel(result.details) });
  }
  return result;
}

function startPoll() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    if (homeRelayId && projectId && document.visibilityState !== 'hidden') void reload();
  }, REMOTE_POLL_MS);
  pollTimer?.unref?.();
}

function stopPoll() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

// The newest page of changes, with the older pages already shown kept when
// they join it.
function withOlder(history, before) {
  const shown = before?.history;
  const fresh = Array.isArray(history?.entries) ? history.entries : [];
  if (!shown?.entries?.length || !fresh.length) return history;
  const oldestFresh = fresh[0].seq;
  const newestShown = shown.entries[shown.entries.length - 1].seq;
  if (history.more && oldestFresh > newestShown) return history;
  const older = shown.entries.filter((entry) => entry.seq < oldestFresh);
  if (!older.length) return history;
  return { entries: [...older, ...fresh], before: shown.before, more: shown.more };
}

async function loadOlder(id, before) {
  const remote = !!homeRelayId;
  const result = await request(remote ? remoteUrl(id, `?historyBefore=${encodeURIComponent(before)}`) : projectUrl(id, `/history?before=${encodeURIComponent(before)}`));
  // A paired relay's answers the older changes as its `history`.
  const older = remote ? result.response?.history : result.response;
  if (id !== projectId || !page || !result.ok || !Array.isArray(older?.entries)) return result;
  const known = new Set(page.history.entries.map((entry) => entry.seq));
  page = {
    ...page,
    history: {
      entries: [...older.entries.filter((entry) => !known.has(entry.seq)), ...page.history.entries],
      before: older.before,
      more: older.more === true,
    },
  };
  return result;
}

async function load() {
  const id = projectId;
  if (!id) return null;
  const paired = nextPaired;
  nextPaired = false;
  const first = !page;
  const remote = homeRelayId;
  let result = PATH_STEP_IDS.has(id) ? notHere() : await request(remote ? remoteUrl(id) : projectUrl(id, paired ? '?paired=1' : ''));
  if (id !== projectId || remote !== homeRelayId) return null;
  // Closed and opened again meanwhile: the load that follows is the page's first.
  if (!first && !page) return null;
  // A 404 without a code is no project route's (an id that left the path).
  if (!result.ok && !result.code && result.status === 404) result = notHere();
  // A paired relay's project that moved here: this relay's own page.
  if (remote && result.code === 'PROJECT_MOVED' && result.details?.here === true) {
    showLocal();
    return load();
  }
  // Its home offline while the page is shown: as it was, greyed.
  if (remote && page && result.code === 'PROJECT_HOME_OFFLINE') {
    offline = { name: String(result.details?.relayName || '').trim() || homeLabel(), lastSeenAt: String(result.details?.lastSeenAt || '') };
    closeOpenDialogs();
    paint();
    return result;
  }
  if (result.ok && result.response?.project) {
    const answer = result.response;
    page = { ...answer, history: withOlder(answer.history, page) };
    failed = '';
    openThere = '';
    offline = null;
    shownAt = Date.now();
    // Ages on a paired relay's page go by its home's clock.
    const homeNow = remote ? Date.parse(String(answer.now || '')) : NaN;
    skew = Number.isFinite(homeNow) ? homeNow - shownAt : 0;
    const relayId = relayIdOf(answer);
    const storeId = storeIdOf(answer);
    if (first) {
      // Opened by its key: what this browser kept under the key joins the id's, once.
      moveProjectEntries(storage(), relayId, id, storeId, page.history?.entries?.at?.(-1)?.seq);
      lastSeen = readLastSeen(storage(), relayId, storeId);
      // Back to the last visit, a few pages at most.
      for (let i = 0; lastSeen != null && i < SINCE_VISIT_PAGES_MAX; i += 1) {
        const history = page.history;
        if (!history?.more || !(history.before > lastSeen)) break;
        if (!(await loadOlder(id, history.before)).ok || id !== projectId || !page) break;
      }
      // The page switched or closed while older pages were loading (and was
      // perhaps opened again): this answer is no longer the shown page's, and
      // `page` is gone with it.
      if (id !== projectId || !page) return null;
    }
    const newest = page.history?.entries?.at?.(-1)?.seq;
    if (newest) writeLastSeen(storage(), relayId, storeId, newest);
    // The milestones and slices kept that are gone from the project go too.
    if (Array.isArray(answer.milestones)) {
      const groupIds = (Array.isArray(answer.releaseGroups) ? answer.releaseGroups : []).map((group) => String(group?.id || '')).filter(Boolean);
      pruneMilestoneFolds(storage(), relayId, storeId, [...answer.milestones.map((milestone) => milestone?.id), ...groupIds, ...['', ...groupIds].map(singlesFoldId)]);
      const shown = pageModel(page, { filterMode: filterModeNow(), shownAnyway, releaseMode: releaseModeNow(), shownReleases }).blocks.milestones;
      pruneSliceStateFilters(storage(), relayId, storeId, funnelMilestoneIds(shown, readMilestoneFolds(storage(), relayId, storeId)));
      pruneUnfoldedSlices(storage(), relayId, storeId, answer.milestones.flatMap((milestone) => (Array.isArray(milestone?.slices) ? milestone.slices : []).map((slice) => slice?.id)));
    }
  } else if (!page || result.code) {
    page = null;
    failed = readableServerError(result.refusal) || t('project.page.noAnswer', 'no answer from this relay');
    offline = null;
    // A moved project keeps its id: its page on the relay it went to. A
    // paired relay's that this relay cannot show: its page on its home.
    openThere = projectThereUrl(result.details?.relay?.url || (remote ? result.details?.url : ''), id);
  }
  paint();
  return result;
}

// The open page becomes this relay's own (a paired relay's project moved here).
function showLocal() {
  homeRelayId = '';
  homeName = '';
  offline = null;
  skew = 0;
  page = null;
  stopPoll();
}

// The dialogs and menus open over the page close (its home went offline).
function closeOpenDialogs() {
  closeReopen();
  closeMove();
  closeForm();
  closeUsage();
  closeContextMenu();
}

const loadCoalesced = createCoalescedRefresh(load);

function reload({ paired = false } = {}) {
  if (!projectId) return Promise.resolve(null);
  if (paired) nextPaired = true;
  return loadCoalesced();
}

/**
 * Opens a project's page; `repaint()` draws the view (projects-ui.js). The
 * paired relays are asked. `relayId`: a paired relay's project, homed on the
 * relay with that instance id (`relayName` its name as the list shows it).
 */
export function openProjectPage(id, { repaint = () => {}, relayId = '', relayName = '' } = {}) {
  const next = String(id || '').trim();
  if (!next) return Promise.resolve(null);
  const relay = String(relayId || '').trim();
  addStyle();
  paint = repaint;
  if (next !== projectId || relay !== homeRelayId) {
    projectId = next;
    homeRelayId = relay;
    homeName = String(relayName || '').trim();
    page = null;
    failed = '';
    openThere = '';
    lastSeen = null;
    offline = null;
    skew = 0;
    resetFilter();
  }
  if (homeRelayId) startPoll();
  else stopPoll();
  paint();
  return reload({ paired: true });
}

// Another project, or none: the funnels' choices are read again, the
// searches are cleared and the popovers close; so does the settings dialog.
function resetFilter() {
  closeSettingsDialog({ focus: false });
  filterMode = null;
  shownAnyway = new Set();
  releaseMode = null;
  shownReleases = new Set();
  searchText = '';
  searchFolds = null;
  sliceSearches = new Map();
  shownSlices = new Set();
  closePageFilter();
  closeMilestoneFilter();
}

export function closeProjectPage() {
  if (!projectId) return false;
  projectId = '';
  showLocal();
  failed = '';
  openThere = '';
  lastSeen = null;
  resetFilter();
  if (changeTimer) clearTimeout(changeTimer);
  changeTimer = null;
  closeReopen();
  closeMove();
  closeForm();
  closeUsage();
  closeContextMenu();
  return true;
}

function noteChange() {
  if (changeTimer) clearTimeout(changeTimer);
  changeTimer = setTimeout(() => {
    changeTimer = null;
    void reload();
  }, CHANGE_DEBOUNCE_MS);
}

/** Socket (projects_changed): reloads an open page of that project, from this relay only. */
export function noteProjectPageChanged(detail) {
  const changed = String(detail?.projectId || '').trim();
  if (!projectId || (changed && changed !== storeIdOf(page))) return;
  noteChange();
}

/** Socket (a card asked or answered): reloads an open page, from this relay only. */
export function noteProjectPageCards() {
  if (projectId) noteChange();
}

/**
 * Socket (message_status): a turn of one of this relay's sessions on the page
 * started, queued or ended, so what is active now may have changed: a
 * session linked to it, or one that claimed one of its in-progress slices
 * (`claimers`). Reloads from this relay only; a paired relay's sessions
 * follow on Refresh.
 */
export function noteProjectPageTurn(conversationId) {
  const id = String(conversationId || '').trim();
  if (!projectId || !id || !Array.isArray(page?.activity)) return false;
  const self = page.activity.find((relay) => relay?.self === true);
  const linked = Array.isArray(self?.sessions) && self.sessions.some((session) => session?.id === id);
  if (!linked && !(Array.isArray(self?.claimers) && self.claimers.includes(id))) return false;
  noteChange();
  return true;
}

async function checkAgain(data) {
  const result = await pageCall(data.projectId || projectId, `/slices/${encodeURIComponent(data.sliceId || '')}/check-again`, { method: 'POST', body: {} });
  if (!result.ok) {
    showTransientRelayNotice(readableServerError(result.refusal) || t('project.checkAgain.failed', 'The check did not run. Try again.'), 6000);
    if (MOVE_CODES.has(result.code)) await reload();
    return;
  }
  const answer = result.response || {};
  const text = answer.otherBranch ? CHECK_OTHER_BRANCH_TEXT : answer.superseded ? t('project.checkAgain.superseded', 'Checked, but the slice changed meanwhile.') : (CHECK_TEXT[answer.result] || t('project.checkAgain.checked', 'Checked.'));
  showTransientRelayNotice(text, 6000);
  await reload();
}

async function answerVerification(card, data, decision) {
  const note = String(card?.querySelector('.inbox-answer-text')?.value || '').trim();
  if (decision === 'reject' && !note) {
    showTransientRelayNotice(t('project.verification.rejectWhy', 'Say in the note why you reject it.'));
    return;
  }
  const body = { decision, note, version: data.version === undefined ? null : Number(data.version) };
  const result = await pageCall(data.projectId || (homeRelayId ? projectId : ''), `/verifications/${encodeURIComponent(data.itemId || '')}/answer`, { method: 'POST', body });
  if (!result.ok) {
    showTransientRelayNotice(readableServerError(result.refusal) || t('project.verification.failed', 'The answer did not go through. Try again.'));
    // Decided meanwhile, or the slice changed: show it as it is now.
    if (VERIFY_STALE_CODES.has(result.code)) await reload();
    return;
  }
  await reload();
}

// The Reopen dialog of a verified slice, one at a time. It lives outside the
// page, so a reload while it is open keeps it and the reason typed; once it
// closes, focus goes back to the slice's Reopen button (to its row when the
// slice is reopened and the button gone).
let reopenDialog = null;

function closeReopen() {
  if (!reopenDialog) return;
  if (reopenDialog.open && typeof reopenDialog.close === 'function') reopenDialog.close();
  else reopenDialog.dispatchEvent(new window.Event('close'));
}

// The slice's ⋮ button on the page as drawn now (a reload draws a new one).
function sliceMenuOf(sliceId) {
  return [...document.querySelectorAll('.project-page [data-page-action="slice-menu"]')].find((node) => node.dataset.sliceId === sliceId) || null;
}

function focusAfterReopen(sliceId, opener) {
  const rows = [...document.querySelectorAll('.project-page .project-slice[data-slice-id]')];
  const row = rows.find((node) => node.dataset.sliceId === sliceId);
  const button = sliceMenuOf(sliceId) || (opener.isConnected ? opener : null);
  if (button) return button.focus();
  if (!row) return;
  row.tabIndex = -1;
  row.focus();
}

/**
 * What the page says after a Reopen: the sessions told of it (the answer's
 * `told`). A paired relay's are still on their way when it answers.
 */
export function reopenToldText(told) {
  const list = Array.isArray(told) ? told : [];
  const count = (outcome) => list.filter((entry) => entry?.outcome === outcome).length;
  const here = count('told');
  const pending = count('pending');
  const gone = list.filter((entry) => entry?.outcome === 'skipped' && entry?.reason !== 'same_session').length;
  const parts = [];
  if (here) parts.push(tp('project.reopen.told', { one: '{count} session told', other: '{count} sessions told' }, { count: here }));
  if (pending) parts.push(tp('project.reopen.toldPending', { one: '{count} session on a paired relay being told', other: '{count} sessions on a paired relay being told' }, { count: pending }));
  if (gone) parts.push(tp('project.reopen.toldGone', { one: '{count} session archived or gone, not told', other: '{count} sessions archived or gone, not told' }, { count: gone }));
  return parts.length ? t('project.reopen.toldLine', 'Reopened: {parts}.', { parts: parts.join('; ') }) : t('project.reopen.toldNone', 'Reopened. No agent session worked on it, so none was told.');
}

function openReopen(opener) {
  if (reopenDialog) return;
  const data = { ...opener.dataset };
  const dialog = reopenDialogNode(document, { sliceKey: data.sliceKey });
  const form = dialog.querySelector('form');
  const note = dialog.querySelector('.project-reopen-note');
  const error = dialog.querySelector('.project-reopen-error');
  const submit = dialog.querySelector('.project-reopen-submit');
  const say = (text) => {
    error.textContent = text;
    error.hidden = !text;
  };
  reopenDialog = dialog;
  dialog.addEventListener('close', () => {
    if (reopenDialog !== dialog) return;
    reopenDialog = null;
    dialog.remove();
    focusAfterReopen(data.sliceId || '', opener);
  });
  dialog.querySelector('.project-reopen-cancel').addEventListener('click', closeReopen);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const reason = note.value.trim();
    if (!reason) {
      say(t('project.reopen.why', 'Say why you reopen it.'));
      note.focus();
      return;
    }
    say('');
    const state = form.querySelector('input[name="state"]:checked')?.value || 'in_progress';
    const version = data.version === undefined || data.version === '' ? null : Number(data.version);
    submit.disabled = true;
    try {
      const rest = `/slices/${encodeURIComponent(data.sliceId || '')}/reopen`;
      const result = await pageCall(data.projectId || projectId, rest, { method: 'POST', body: { state, note: reason, version } });
      if (!result.ok && !REOPEN_STALE_CODES.has(result.code)) {
        say(readableServerError(result.refusal) || t('project.reopen.failed', 'The reopen did not go through. Try again.'));
        return;
      }
      // Drawn as it is now before the dialog closes, so focus lands on the new page.
      await reload();
      closeReopen();
      if (!result.ok) showTransientRelayNotice(readableServerError(result.refusal) || t('project.notice.sliceChanged', 'The slice changed meanwhile.'), 6000);
      else showTransientRelayNotice(reopenToldText(result.response?.told), 6000);
    } finally {
      submit.disabled = false;
    }
  });
  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

/**
 * The Inbox's Reopen of a slice on the open page: its milestone open, the
 * slice unfolded, and its Reopen dialog. False when the page shows no
 * Reopen for it (not loaded, not verified any more, read-only).
 */
export function openSliceReopen(sliceId) {
  const id = String(sliceId || '').trim();
  // The slice's ⋮ (Reopen's opener) while the page shows it verified.
  const find = () => (rawSlice(id)?.state === 'verified' ? sliceMenuOf(id) : null);
  if (projectId && id && !find()) revealProjectPageSlice(id);
  const opener = projectId && id ? find() : null;
  if (!opener) {
    // No Reopen (no longer verified): the row is still shown, for the scroll,
    // its folds opened in place (no repaint: the row scrolled to stays).
    if (projectId && id && rawSlice(id)) showFoldsAround(id);
    return false;
  }
  const milestoneId = opener.closest('.project-milestone-fold[data-milestone-id]')?.dataset.milestoneId || '';
  if (milestoneId) showMoved(id, milestoneId);
  // A single slice of a group is in no milestone fold: its group's are opened.
  showFoldsAround(id);
  paint();
  openReopen(find() || opener);
  return true;
}

/**
 * A slice asked for (by its id or key) that the page funnel leaves out: a
 * search that hides it is cleared, and a milestone its choice leaves out is
 * shown anyway, until a choice is made again or the page closes; so is a
 * release group its Releases choice leaves out. One its
 * milestone's funnel leaves out is shown anyway too, until that funnel's
 * states are chosen again or the page closes. True when it was hidden and is
 * drawn now.
 */
export function revealProjectPageSlice(slice) {
  const wanted = String(slice || '').trim();
  const milestoneId = projectId && page ? milestoneOfSlice(page, wanted) : '';
  if (!milestoneId) return false;
  let shown = false;
  if (searchText.trim() && searchHidesSlice(page, searchText, wanted)) {
    searchText = '';
    const field = filterPopover?.querySelector('.project-filter-search');
    if (field) field.value = '';
    shown = true;
  }
  const milestone = page.milestones.find((item) => String(item?.id || '') === milestoneId);
  if (!shownAnyway.has(milestoneId) && modeHides(filterModeNow(), milestone?.state)) {
    shownAnyway.add(milestoneId);
    shown = true;
  }
  const slices = Array.isArray(milestone?.slices) ? milestone.slices : [];
  const sliceId = String((slices.find((item) => item?.id === wanted) || slices.find((item) => item?.key === wanted))?.id || '');
  if (sliceId && milestoneSliceFilter(slices, { ...sliceFiltersNow().get(milestoneId), shownAnyway: shownSlices }).hidden.has(sliceId)) {
    shownSlices.add(sliceId);
    shown = true;
  }
  // The release group it is shown in, when the funnel's Releases leave it out.
  const groupsOut = releaseFilter(releaseGroupsOfPage(), { mode: releaseModeNow(), shownAnyway: shownReleases }).hidden;
  for (const groupId of releaseGroupsOfSlice(releaseGroupsOfPage(), page.milestones, milestoneId, wanted)) {
    if (!groupsOut.has(groupId)) continue;
    shownReleases.add(groupId);
    shown = true;
  }
  if (!shown) return false;
  paint();
  searchFolds = searchText.trim() ? searchFolds : null;
  return true;
}

// ─── The page funnel ─────────────────────────────────────────────────────────
// Its popover sits beside the page in the host (pageOverlays), fixed under the
// funnel: a repaint redraws the funnel and leaves the popover as it is. Esc,
// a second click on the funnel or a press outside closes it, and the focus
// goes back to the funnel.

const pageFunnel = () => document.querySelector('.project-page [data-page-action="page-filter"]');
const SEARCH_PLACEHOLDER = () => t('project.filter.searchPlaceholder', 'Key, title or owner');

function filterOptions() {
  return finishedFilter(page?.milestones, { mode: filterModeNow() }).options;
}

// The Releases section, while the project has release groups.
const RELEASE_MODE_NAME = 'project-page-release-mode';
const releaseGroupsOfPage = () => (Array.isArray(page?.releaseGroups) ? page.releaseGroups : []);
// The groups the funnel leaves out now; a group's Move up and Move down pass them.
function hiddenReleaseIds() {
  return releaseFilter(releaseGroupsOfPage(), { mode: releaseModeNow(), shownAnyway: shownReleases }).hidden;
}
function releaseOptions() {
  return releaseFilter(releaseGroupsOfPage(), { mode: releaseModeNow() }).options;
}

// Under the funnel, its right edge at the funnel's but never past the screen's
// left edge, no taller than the screen below it (a phone's keyboard takes its
// share of the visual viewport).
function placePageFilter() {
  placeUnder(filterPopover, filterPopover ? pageFunnel() : null);
}

function placeUnder(popover, funnel) {
  if (!popover || !funnel) return;
  const rect = funnel.getBoundingClientRect();
  const width = document.documentElement.clientWidth || window.innerWidth || 0;
  const height = window.visualViewport?.height || window.innerHeight || 0;
  popover.style.top = `${Math.round(rect.bottom + 4)}px`;
  // Its right edge at the funnel's, unless that would push its left edge off
  // the screen (a wide popover under a zoomed page): then 8 px from the left.
  const own = popover.getBoundingClientRect().width || 0;
  const right = Math.round(width - rect.right);
  popover.style.right = `${Math.max(8, own ? Math.min(right, Math.floor(width - own - 8)) : right)}px`;
  if (height) popover.style.maxHeight = `${Math.max(120, Math.round(height - rect.bottom - 12))}px`;
}

// After a repaint: the choices and counts as the page has them now.
function syncPageFilter() {
  updateFilterPopover(filterPopover, filterOptions(), 'project-page-filter-mode');
  updateFilterPopover(filterPopover, releaseOptions(), RELEASE_MODE_NAME);
  placePageFilter();
}

function openPageFilter(funnel) {
  const host = funnel.closest('.project-page')?.parentElement;
  if (!page || !host || filterPopover) return;
  closeMilestoneFilter();
  const popover = filterPopoverNode(document, {
    id: PAGE_FILTER_POPOVER_ID,
    label: t('project.filter.milestonesLabel', 'Filter milestones'),
    searchLabel: t('project.filter.searchPage', 'Search milestones and slices'),
    placeholder: SEARCH_PLACEHOLDER(),
    search: searchText,
    name: 'project-page-filter-mode',
    legend: t('project.filter.milestonesLegend', 'Milestones'),
    options: filterOptions(),
    sections: releaseGroupsOfPage().length ? [{ name: RELEASE_MODE_NAME, legend: t('project.filter.releasesLegend', 'Releases'), options: releaseOptions() }] : [],
  });
  const field = popover.querySelector('.project-filter-search');
  field.addEventListener('input', () => setSearch(field.value));
  popover.addEventListener('change', (event) => {
    if (!event.target?.checked) return;
    if (event.target.name === 'project-page-filter-mode') setFilterMode(event.target.value);
    else if (event.target.name === RELEASE_MODE_NAME) setReleaseMode(event.target.value);
  });
  popover.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closePageFilter({ focus: true });
  });
  filterPopover = popover;
  host.append(popover);
  funnel.setAttribute('aria-expanded', 'true');
  placePageFilter();
  document.addEventListener('pointerdown', pressOutsideFilter, true);
  window.addEventListener('resize', placePageFilter);
  window.visualViewport?.addEventListener?.('resize', placePageFilter);
  field.focus({ preventScroll: true });
}

function closePageFilter({ focus = false } = {}) {
  if (!filterPopover) return;
  filterPopover.remove();
  filterPopover = null;
  document.removeEventListener('pointerdown', pressOutsideFilter, true);
  window.removeEventListener('resize', placePageFilter);
  window.visualViewport?.removeEventListener?.('resize', placePageFilter);
  const funnel = pageFunnel();
  funnel?.setAttribute('aria-expanded', 'false');
  if (focus) funnel?.focus({ preventScroll: true });
}

// A press outside the popover closes it; one on the funnel is the funnel's
// click, which closes it itself.
function pressOutsideFilter(event) {
  const target = event.target instanceof window.Node ? event.target : null;
  if (!filterPopover || (target && (filterPopover.contains(target) || pageFunnel()?.contains(target)))) return;
  closePageFilter({ focus: true });
}

// The funnel's choice: kept in this browser per relay and project; the
// milestones shown anyway go back to the rule.
function setFilterMode(mode) {
  if (!page) return;
  filterMode = mode;
  shownAnyway = new Set();
  writeFilterMode(storage(), relayIdOf(page), storeIdOf(page), mode);
  paint();
}

// Its choice of release groups: kept beside it; the groups shown anyway go back to the rule.
function setReleaseMode(mode) {
  if (!page) return;
  releaseMode = mode;
  shownReleases = new Set();
  writeReleaseFilter(storage(), relayIdOf(page), storeIdOf(page), mode);
  paint();
}

// The search filters as it is typed; the milestones it finds open, and the
// folds come back as they were once it is cleared.
function setSearch(value) {
  const was = !!searchText.trim();
  const now = !!String(value).trim();
  const host = filterPopover?.parentElement;
  if (!was && now && host) searchFolds = { before: shownFolds(host), toggled: new Map() };
  searchText = String(value);
  paint();
  if (!now) searchFolds = null;
}

// ─── A milestone's funnel ────────────────────────────────────────────────────
// The same kind of popover, over the milestone's slices: a search, the six
// states as checkboxes with their counts, All and None. One at a time, beside
// the page like the page funnel's; Esc, a second click on its funnel or a
// press outside closes it, and the focus goes back to the funnel. The states
// are kept in this browser per relay, project and milestone; the search lives
// on the page only.

const milestoneFunnel = () => (milestoneFilter
  ? [...document.querySelectorAll('.project-page [data-page-action="milestone-filter"]')].find((node) => node.dataset.milestoneId === milestoneFilter.milestoneId) || null
  : null);

function milestoneFilterOptions(id) {
  return milestoneSliceFilter(rawMilestone(id)?.slices, { ...sliceFiltersNow().get(id) }).options;
}

function placeMilestoneFilter() {
  placeUnder(milestoneFilter?.node, milestoneFunnel());
}

function syncMilestoneFilter() {
  updateFilterPopover(milestoneFilter.node, milestoneFilterOptions(milestoneFilter.milestoneId));
  placeMilestoneFilter();
}

function openMilestoneFilter(funnel) {
  const host = funnel.closest('.project-page')?.parentElement;
  const id = funnel.dataset.milestoneId || '';
  const milestone = rawMilestone(id);
  if (!page || !host || !milestone || milestoneFilter) return;
  closePageFilter();
  const title = String(milestone.title || milestone.key || '').trim();
  const node = filterPopoverNode(document, {
    id: MILESTONE_FILTER_POPOVER_ID,
    label: t('project.filter.slicesOf', 'Filter the slices of {milestone}', { milestone: title || t('project.milestoneDialog.theMilestone', 'the milestone') }),
    searchLabel: t('project.filter.searchSlices', 'Search slices'),
    placeholder: SEARCH_PLACEHOLDER(),
    search: sliceSearches.get(id) || '',
    type: 'checkbox',
    name: 'project-milestone-filter-state',
    legend: t('project.filter.sliceStates', 'Slice states'),
    options: milestoneFilterOptions(id),
    actions: [{ id: 'all', label: t('project.filter.all', 'All') }, { id: 'none', label: t('project.filter.none', 'None') }],
  });
  const field = node.querySelector('.project-filter-search');
  field.addEventListener('input', () => setSliceSearch(id, field.value));
  node.addEventListener('change', (event) => {
    if (event.target?.name !== 'project-milestone-filter-state') return;
    setSliceStates(id, [...node.querySelectorAll('input[name="project-milestone-filter-state"]:checked')].map((input) => input.value));
  });
  node.addEventListener('click', (event) => {
    const action = event.target instanceof Element ? event.target.closest('[data-filter-action]')?.dataset.filterAction : '';
    if (action === 'all') setSliceStates(id, [...SLICE_STATES]);
    else if (action === 'none') setSliceStates(id, []);
  });
  node.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeMilestoneFilter({ focus: true });
  });
  milestoneFilter = { node, milestoneId: id };
  host.append(node);
  funnel.setAttribute('aria-expanded', 'true');
  placeMilestoneFilter();
  document.addEventListener('pointerdown', pressOutsideMilestoneFilter, true);
  window.addEventListener('resize', placeMilestoneFilter);
  window.visualViewport?.addEventListener?.('resize', placeMilestoneFilter);
  field.focus({ preventScroll: true });
}

function closeMilestoneFilter({ focus = false } = {}) {
  if (!milestoneFilter) return;
  const funnel = milestoneFunnel();
  milestoneFilter.node.remove();
  milestoneFilter = null;
  document.removeEventListener('pointerdown', pressOutsideMilestoneFilter, true);
  window.removeEventListener('resize', placeMilestoneFilter);
  window.visualViewport?.removeEventListener?.('resize', placeMilestoneFilter);
  funnel?.setAttribute('aria-expanded', 'false');
  if (focus) funnel?.focus({ preventScroll: true });
}

function pressOutsideMilestoneFilter(event) {
  const target = event.target instanceof window.Node ? event.target : null;
  if (!milestoneFilter || (target && (milestoneFilter.node.contains(target) || milestoneFunnel()?.contains(target)))) return;
  closeMilestoneFilter({ focus: true });
}

// The states chosen: kept in this browser; the milestone's slices shown
// anyway go back to the rule.
function setSliceStates(id, states) {
  if (!page) return;
  writeSliceStateFilter(storage(), relayIdOf(page), storeIdOf(page), id, states);
  for (const slice of rawMilestone(id)?.slices || []) shownSlices.delete(String(slice?.id || ''));
  paint();
}

function setSliceSearch(id, value) {
  if (String(value).trim()) sliceSearches.set(id, String(value));
  else sliceSearches.delete(id);
  paint();
}

// A right click (or Shift+Delete) on a funnel that filters puts it back to
// showing all: the page funnel to all milestones and release groups with no
// search, a milestone's funnel to every state with no search. An open
// popover of that funnel closes first, so it is not left showing old choices.
function resetFunnel(button) {
  if (button.dataset.pageAction === 'milestone-filter') {
    const id = String(button.dataset.milestoneId || '');
    if (!id) return;
    if (milestoneFilter?.milestoneId === id) closeMilestoneFilter();
    setSliceSearch(id, '');
    setSliceStates(id, [...SLICE_STATES]);
    return;
  }
  closePageFilter();
  setSearch('');
  setReleaseMode('all');
  setFilterMode('all');
}

// The Move dialog of a slice, one at a time, outside the page like Reopen's.
// The milestones it offers are those of the page as drawn when it opened; the
// route checks the slice's and the target's versions as shown. Once moved,
// the target milestone is open and the slice unfolded, and the slice's row has
// the focus.
let moveDialog = null;

function closeMove() {
  if (!moveDialog) return;
  if (moveDialog.open && typeof moveDialog.close === 'function') moveDialog.close();
  else moveDialog.dispatchEvent(new window.Event('close'));
}

function focusAfterMove(sliceId, opener, moved) {
  const rows = [...document.querySelectorAll('.project-page .project-slice[data-slice-id]')];
  const row = rows.find((node) => node.dataset.sliceId === sliceId);
  if (!moved) {
    const button = sliceMenuOf(sliceId) || (opener.isConnected ? opener : null);
    if (button) return button.focus();
  }
  if (!row) return;
  row.tabIndex = -1;
  row.focus();
}

// Opens the target milestone and keeps the slice unfolded, in this browser
// and on screen (a reload keeps what is on screen over what is kept).
function showMoved(sliceId, milestoneId) {
  writeMilestoneFold(storage(), relayIdOf(page), storeIdOf(page), milestoneId, true);
  writeSliceUnfolded(storage(), relayIdOf(page), storeIdOf(page), sliceId, true);
  for (const fold of document.querySelectorAll('.project-page .project-milestone-fold[data-milestone-id]')) {
    if (fold.dataset.milestoneId !== milestoneId) continue;
    fold.open = true;
    // And the release group it is in, kept open too.
    openFoldsOver(fold);
  }
  unfoldHeads(sliceId);
}

// The slice unfolded on screen, its body shown: paint keeps what a head
// shows over what this browser keeps.
function unfoldHeads(sliceId) {
  for (const head of document.querySelectorAll('.project-page button.project-slice-head[data-slice-fold]')) {
    if (head.dataset.sliceFold !== sliceId) continue;
    head.setAttribute('aria-expanded', 'true');
    const body = head.closest('.project-slice')?.querySelector(':scope > .project-slice-body');
    if (body) body.hidden = false;
    syncFoldAll(head.closest('.project-milestone'));
  }
}

// Every fold the slice's row is drawn in (its milestone, its release group,
// that group's Single slices) open, in this browser and on screen; the
// slice unfolded. After a move (`movedTo`, the target milestone) only a row
// drawn there or under a group's Single slices: one still in another
// milestone is where it was, not where it went.
function showFoldsAround(sliceId, movedTo = '') {
  writeSliceUnfolded(storage(), relayIdOf(page), storeIdOf(page), sliceId, true);
  for (const row of document.querySelectorAll('.project-page li.project-slice[data-slice-id]')) {
    if (row.dataset.sliceId !== sliceId) continue;
    const home = row.closest('.project-milestone-fold[data-milestone-id]')?.dataset.milestoneId;
    if (movedTo && home && home !== movedTo) continue;
    openFoldsOver(row);
  }
  unfoldHeads(sliceId);
}

function openFoldsOver(node) {
  for (let outer = node.parentElement?.closest('details[data-fold-id]'); outer; outer = outer.parentElement?.closest('details[data-fold-id]')) {
    outer.open = true;
    writeMilestoneFold(storage(), relayIdOf(page), storeIdOf(page), outer.dataset.foldId, true);
  }
}

function openMove(opener) {
  if (moveDialog) return;
  const data = { ...opener.dataset };
  const targets = moveTargets(page, data.sliceId);
  if (!targets.length) return;
  const dialog = moveDialogNode(document, { sliceKey: data.sliceKey, targets });
  const form = dialog.querySelector('form');
  const milestone = dialog.querySelector('.project-move-milestone');
  const after = dialog.querySelector('.project-move-after');
  const error = dialog.querySelector('.project-reopen-error');
  const submit = dialog.querySelector('.project-reopen-submit');
  const say = (text) => {
    error.textContent = text;
    error.hidden = !text;
  };
  let moved = false;
  moveDialog = dialog;
  dialog.addEventListener('close', () => {
    if (moveDialog !== dialog) return;
    moveDialog = null;
    dialog.remove();
    focusAfterMove(data.sliceId || '', opener, moved);
  });
  milestone.addEventListener('change', () => fillMovePositions(document, after, targets.find((target) => target.id === milestone.value)));
  dialog.querySelector('.project-reopen-cancel').addEventListener('click', closeMove);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const target = targets.find((item) => item.id === milestone.value);
    if (!target) return;
    say('');
    const version = data.version === undefined || data.version === '' ? null : Number(data.version);
    const body = { milestone: target.id, after: after.value || null, version, milestoneVersion: target.version };
    submit.disabled = true;
    try {
      const rest = `/slices/${encodeURIComponent(data.sliceId || '')}/move`;
      const result = await pageCall(data.projectId || projectId, rest, { method: 'POST', body });
      if (!result.ok && !MOVE_STALE_CODES.has(result.code)) {
        say(readableServerError(result.refusal) || t('project.move.failed', 'The move did not go through. Try again.'));
        return;
      }
      if (result.ok) {
        moved = true;
        showMoved(data.sliceId || '', target.id);
      }
      // Drawn as it is now before the dialog closes, so focus lands on the new page.
      await reload();
      // Drawn where it went now: a single slice of a group opens that group's folds.
      if (moved) showFoldsAround(data.sliceId || '', target.id);
      closeMove();
      if (!result.ok) showTransientRelayNotice(readableServerError(result.refusal) || PROJECT_CHANGED_TEXT(), 6000);
    } finally {
      submit.disabled = false;
    }
  });
  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

// ─── The owner's milestones (and, later, slices and links) ──────────────────
// Each change goes with the version the page showed. An answer that says the
// project is not what the page showed (stale, gone, closed, moving) closes
// what is open, says so and reloads; any other refusal stays in the dialog
// (or, for a menu step, is said) and changes nothing.
const OWNER_STALE_CODES = new Set([
  'PROJECT_CONFLICT', 'PROJECT_MILESTONE_NOT_FOUND', 'PROJECT_SLICE_NOT_FOUND', 'PROJECT_LINK_NOT_FOUND',
  'PROJECT_MILESTONE_CLOSED', 'PROJECT_MILESTONE_PARKED', 'PROJECT_MILESTONE_NOT_DONE', 'PROJECT_ARCHIVED', 'PROJECT_NOT_FOUND', 'PROJECT_RELEASE_NOT_FOUND', ...MOVE_CODES,
]);

const versionOf = (value) => (value === undefined || value === null || value === '' || !Number.isSafeInteger(Number(value)) ? null : Number(value));

function rawMilestone(milestoneId) {
  return (Array.isArray(page?.milestones) ? page.milestones : []).find((item) => String(item?.id || '') === milestoneId) || null;
}

// The milestone's ⋮ button on the page as drawn now (a reload draws a new one).
function milestoneMenuOf(milestoneId) {
  return [...document.querySelectorAll('.project-page [data-page-action="milestone-menu"]')].find((node) => node.dataset.milestoneId === milestoneId) || null;
}

// Focus back on what opened it: the same control as drawn now, else the opener
// while it is still on the page.
function focusBack(find, opener) {
  const node = find() || (opener?.isConnected ? opener : null);
  node?.focus();
}

// What a refused close names: the open slices the answer lists.
function closeRefusalText(result) {
  const open = Array.isArray(result.details?.open) ? result.details.open : [];
  if (open.length) return t('project.milestone.notClosed', 'Not closed: {why}', { why: closeBlockText('open', open) });
  if (Array.isArray(result.details?.awaitingOwner) && result.details.awaitingOwner.length) return t('project.milestone.notClosedWaits', 'Not closed: a verification waits on you.');
  return readableServerError(result.refusal) || PROJECT_CHANGED_TEXT();
}

const STEP_DONE_TEXT = Object.freeze({
  close: t('project.milestone.closedNotice', 'Milestone closed.'),
  reopen: t('project.milestone.reopenedNotice', 'Milestone reopened.'),
  park: t('project.milestone.parkedNotice', 'Milestone parked: it counts nowhere until unparked.'),
  unpark: t('project.milestone.unparkedNotice', 'Milestone unparked.'),
});

async function milestoneStep(milestoneId, step, opener) {
  const milestone = rawMilestone(milestoneId);
  if (!milestone) return;
  const rest = `/milestones/${encodeURIComponent(milestoneId)}/${step}`;
  const result = await pageCall(projectId, rest, { method: 'POST', body: { version: versionOf(milestone.version) } });
  if (result.ok) {
    const pending = Array.isArray(result.response?.pendingChecks) ? result.response.pendingChecks.length : 0;
    const extra = step === 'close' && pending
      ? ` ${tp('project.milestone.checksPending', { one: 'One commit check is still pending.', other: '{count} commit checks are still pending.' }, { count: pending })}` : '';
    showTransientRelayNotice(`${STEP_DONE_TEXT[step]}${extra}`, 6000);
  } else if (result.code === 'PROJECT_MILESTONE_NOT_DONE') {
    showTransientRelayNotice(closeRefusalText(result), 8000);
  } else {
    showTransientRelayNotice(readableServerError(result.refusal) || TRY_AGAIN_TEXT(), 6000);
  }
  if (result.ok || OWNER_STALE_CODES.has(result.code)) await reload();
  focusBack(() => milestoneMenuOf(milestoneId), opener);
}

// The milestone's ⋮ menu, under its button; Escape gives the button the focus back.
function openMilestoneMenu(opener) {
  const milestoneId = opener.dataset.milestoneId || '';
  const milestone = rawMilestone(milestoneId);
  if (!milestone) return;
  const slices = Array.isArray(milestone.slices) ? milestone.slices : [];
  const entries = remoteMenu(milestoneMenuItems({ state: milestone.state, closeBlock: closeBlockText(milestone.state, slices) }), MILESTONE_MENU_OPS);
  const run = (id) => {
    if (id === 'close-there') return window.open(homePageUrl(), '_blank', 'noopener');
    if (id === 'rename') return openMilestoneDialog(opener, milestoneId);
    if (id === 'add-slice') return openSliceDialog(opener, { milestoneId });
    return milestoneStep(milestoneId, id, opener);
  };
  openMenuUnder(opener, entries, run, {
    label: t('project.milestone.menuLabel', 'Milestone {milestone}', { milestone: milestone.title || milestone.key || '' }).trim(),
    focus: () => focusBack(() => milestoneMenuOf(milestoneId), opener),
  });
}

// A paired relay's page: the entries whose op its home allows this relay;
// Close becomes "Close: do this on <home>", which opens the page there.
function remoteMenu(entries, ops) {
  const allowed = allowedOps();
  if (!allowed) return entries;
  return entries.flatMap((entry) => {
    if (entry.id === 'close') return homePageUrl() ? [{ id: 'close-there', label: t('project.milestoneMenu.closeThere', 'Close: do this on {relay}', { relay: homeLabel() }) }] : [];
    return allowed.has(ops[entry.id]) ? [entry] : [];
  });
}

// The ⋮ whose menu is open ({ opener, menu }), and the ⋮ whose menu a
// pointer-down on it has just closed: the click that follows must not open it again.
let shownMenu = null;
let pressedShut = null;

// A second click on a ⋮ closes its menu. With a pointer the press closed it
// already (context-menu.mjs closes on a press outside the menu); a key's
// click closes it here.
function menuShutBy(opener) {
  if (pressedShut === opener) {
    pressedShut = null;
    return true;
  }
  if (shownMenu?.opener === opener && shownMenu.menu.isConnected) {
    closeContextMenu();
    return true;
  }
  return false;
}

// Noted on the window, before the document's listener closes the menu.
function notePress(event) {
  const target = event.target instanceof Element ? event.target : null;
  pressedShut = target && shownMenu?.menu.isConnected && shownMenu.opener.contains(target) ? shownMenu.opener : null;
}

// A ⋮ menu under its button (context-menu.mjs): `entries` as the view's
// menu builders answer them, `run(id)` for the one chosen; Escape runs `focus`.
function openMenuUnder(opener, entries, run, { label, focus }) {
  const items = entries.map((entry) => (entry.note ? { label: entry.label, note: true, id: entry.id } : {
    id: entry.id,
    label: entry.label,
    disabled: entry.disabled === true,
    onSelect: () => { void run(entry.id); },
  }));
  const rect = opener.getBoundingClientRect();
  opener.setAttribute('aria-expanded', 'true');
  const menu = openContextMenu(rect.left, rect.bottom + 2, items, { label, onEscape: focus });
  menu.classList.add('project-page-menu');
  shownMenu = { opener, menu };
  // aria-expanded follows the menu: it goes when the menu does.
  const watch = new window.MutationObserver(() => {
    if (menu.isConnected) return;
    watch.disconnect();
    if (shownMenu?.menu === menu) shownMenu = null;
    opener.setAttribute('aria-expanded', 'false');
  });
  watch.observe(document.body, { childList: true });
}

// ─── The owner's release groups ──────────────────────────────────────────────
// The home's alone (a paired relay's page shows them, offers no change).
// Each change goes with the group's version as shown (Add: the project's).

function rawReleases() {
  return Array.isArray(page?.releaseGroups) ? page.releaseGroups : [];
}

function rawRelease(releaseId) {
  return rawReleases().find((group) => String(group?.id || '') === releaseId) || null;
}

function releaseMenuOf(releaseId) {
  return [...document.querySelectorAll('.project-page [data-page-action="release-menu"]')].find((node) => node.dataset.releaseId === releaseId) || null;
}

// The groups' order (project-release-order.mjs): a head dropped, Move up and Move down.
// Release groups are the home's alone: on a paired relay's page neither moves one.
// Sorted by version (the home's Settings → General → Projects) neither moves one either.
const releasesSorted = () => releaseOrderSorted(page?.releaseOrder);
const releaseOrder = createReleaseOrder({
  mayMove: () => !homeRelayId && !releasesSorted(),
  hiddenIds: () => hiddenReleaseIds(),
  getPage: () => page,
  setPage: (next) => { page = next; },
  openId: () => projectId,
  paint: () => paint(),
  call: (...args) => pageCall(...args),
  reload: () => reload(),
  notice: (text) => showTransientRelayNotice(text, 6000),
  refusalText: (result) => readableServerError(result.refusal),
});

const releasePath = (releaseId, rest = '') => `/releases/${encodeURIComponent(releaseId)}${rest}`;

// The keys the page knows, by kind: key → id.
function pageKeys() {
  const milestones = new Map();
  const slices = new Map();
  for (const milestone of Array.isArray(page?.milestones) ? page.milestones : []) {
    milestones.set(String(milestone?.key || ''), String(milestone?.id || ''));
    for (const slice of Array.isArray(milestone?.slices) ? milestone.slices : []) slices.set(String(slice?.key || ''), String(slice?.id || ''));
  }
  return { milestones, slices };
}

// What a refused close says: the relay's message (it lists the open slices),
// else the open slices the answer names.
function releaseCloseRefusalText(result) {
  const said = readableServerError(result.refusal);
  if (said) return said;
  const open = Array.isArray(result.details?.open) ? result.details.open.map((slice) => String(slice?.key || slice?.id || '')).filter(Boolean) : [];
  return open.length ? t('project.releases.notClosed', 'Not closed: not merged or dropped yet: {keys}.', { keys: open.join(', ') }) : TRY_AGAIN_TEXT();
}

// Add release group (no id) or Change one: what changed goes.
function openReleaseGroupDialog(opener, releaseId = '') {
  const group = releaseId ? rawRelease(releaseId) : null;
  if (releaseId && !group) return;
  openForm(releaseGroupDialogNode(document, { group }), {
    send: async (values, say) => {
      const key = values.key === undefined ? undefined : String(values.key).trim();
      const title = String(values.title || '').trim();
      const goal = String(values.goal || '').trim();
      if (key !== undefined && !KEY_RULE.test(key)) return void say(KEY_RULE_TEXT(), 'key');
      if (!group) return pageCall(projectId, '/releases', { method: 'POST', body: { key, title, goal, version: versionOf(page?.project?.version) } });
      const changes = {};
      if (key !== undefined && key !== String(group.key || '')) changes.key = key;
      if (title !== String(group.title || '')) changes.title = title;
      if (goal !== String(group.goal || '').trim()) changes.goal = goal;
      if (!Object.keys(changes).length) return null;
      return pageCall(projectId, releasePath(releaseId), { method: 'PATCH', body: { ...changes, version: versionOf(group.version) } });
    },
    focus: () => focusBack(() => (releaseId ? releaseMenuOf(releaseId) : document.querySelector('.project-page [data-page-action="add-release"]')), opener),
  });
}

// Milestones and slices…: the keys typed against the group's members now;
// what is new is added, what is gone removed, in one request.
function openReleaseMembers(opener, releaseId) {
  const group = rawRelease(releaseId);
  if (!group) return;
  const known = pageKeys();
  const keyOf = (map, id) => [...map].find(([, value]) => value === id)?.[0] || id;
  const before = {
    milestones: (Array.isArray(group.milestones) ? group.milestones : []).map((id) => keyOf(known.milestones, String(id))),
    slices: (Array.isArray(group.slices) ? group.slices : []).map((id) => keyOf(known.slices, String(id))),
  };
  openForm(releaseMembersDialogNode(document, { group: { ...group, milestoneKeys: before.milestones, sliceKeys: before.slices } }), {
    send: async (values, say) => {
      const add = {};
      const remove = {};
      for (const kind of ['milestones', 'slices']) {
        const typed = keyList(values[kind]);
        const unknown = typed.keys.filter((key) => !known[kind].has(key));
        if (unknown.length) {
          const keys = unknown.join(', ');
          return void say(kind === 'milestones' ? t('project.releases.noMilestone', 'No milestone {keys} in this project.', { keys }) : t('project.releases.noSlice', 'No slice {keys} in this project.', { keys }), kind);
        }
        const added = typed.keys.filter((key) => !before[kind].includes(key));
        const removed = before[kind].filter((key) => !typed.keys.includes(key));
        if (added.length) add[kind] = added;
        if (removed.length) remove[kind] = removed;
      }
      if (!Object.keys(add).length && !Object.keys(remove).length) return null;
      const body = { ...(Object.keys(add).length ? { add } : {}), ...(Object.keys(remove).length ? { remove } : {}), version: versionOf(group.version) };
      return pageCall(projectId, releasePath(releaseId, '/members'), { method: 'POST', body });
    },
    focus: () => focusBack(() => releaseMenuOf(releaseId), opener),
  });
}

// Close as release…: a refusal (slices still open) stays in the dialog with the relay's words.
function openReleaseClose(opener, releaseId) {
  const group = rawRelease(releaseId);
  if (!group) return;
  const openKeys = (Array.isArray(group.open) ? group.open : []).map((slice) => String(slice?.key || slice?.id || '')).filter(Boolean);
  openForm(releaseCloseDialogNode(document, { group: { ...group, openKeys } }), {
    send: async (values, say) => {
      const releaseVersion = String(values.releaseVersion || '').trim();
      const commit = String(values.commit || '').trim();
      const tag = String(values.tag || '').trim();
      const notes = String(values.notes || '');
      if (!releaseVersion) return void say(t('project.closeDialog.needVersion', 'Give the release version.'), 'releaseVersion');
      if (!commit) return void say(t('project.closeDialog.needCommit', 'Name the commit it ships.'), 'commit');
      const body = { releaseVersion, commit, ...(tag ? { tag } : {}), notes, version: versionOf(group.version) };
      const result = await pageCall(projectId, releasePath(releaseId, '/close'), { method: 'POST', body });
      if (!result.ok && result.code === 'PROJECT_RELEASE_NOT_DONE') return void say(releaseCloseRefusalText(result));
      return result;
    },
    done: () => showTransientRelayNotice(t('project.releases.releasedNotice', 'Released {group}.', { group: String(group.key || t('project.releases.theGroup', 'the group')) }), 6000),
    focus: () => focusBack(() => releaseMenuOf(releaseId), opener),
  });
}

function openReleaseNotes(opener, releaseId) {
  const group = rawRelease(releaseId);
  if (!group) return;
  openForm(releaseNotesDialogNode(document, { group }), {
    send: async (values) => {
      const notes = String(values.notes || '');
      if (notes.trim() === String(group.release?.notes || '').trim()) return null;
      return pageCall(projectId, releasePath(releaseId, '/notes'), { method: 'PATCH', body: { notes, version: versionOf(group.version) } });
    },
    focus: () => focusBack(() => releaseMenuOf(releaseId), opener),
  });
}

// Reopen and Delete: no dialog (Delete asks first); what happened is said.
async function releaseStep(releaseId, step, opener) {
  const group = rawRelease(releaseId);
  if (!group) return;
  const key = String(group.key || '');
  if (step === 'delete' && !window.confirm(t('project.releases.deleteConfirm', 'Delete the release group {group}? Its milestones and slices stay.', { group: key }))) return;
  const result = step === 'delete'
    ? await pageCall(projectId, releasePath(releaseId), { method: 'DELETE', body: { version: versionOf(group.version) } })
    : await pageCall(projectId, releasePath(releaseId, '/reopen'), { method: 'POST', body: { version: versionOf(group.version) } });
  if (result.ok) showTransientRelayNotice(step === 'delete' ? t('project.releases.deletedNotice', 'Release group {group} deleted.', { group: key }) : t('project.releases.reopenedNotice', 'Release {group} reopened.', { group: key }), 6000);
  else showTransientRelayNotice(readableServerError(result.refusal) || TRY_AGAIN_TEXT(), 8000);
  if (result.ok || OWNER_STALE_CODES.has(result.code)) await reload();
  focusBack(() => releaseMenuOf(releaseId) || document.querySelector('.project-page [data-page-action="add-release"]'), opener);
}

function openReleaseMenu(opener) {
  const releaseId = opener.dataset.releaseId || '';
  const group = rawRelease(releaseId);
  if (!group) return;
  const run = (id) => {
    if (id === 'change') return openReleaseGroupDialog(opener, releaseId);
    if (id === 'fill') return openReleaseMembers(opener, releaseId);
    if (id === 'close') return openReleaseClose(opener, releaseId);
    if (id === 'notes') return openReleaseNotes(opener, releaseId);
    if (id === RELEASE_MOVE_UP || id === RELEASE_MOVE_DOWN) return Promise.resolve(releaseOrder.step(releaseId, id)).then(() => focusBack(() => releaseMenuOf(releaseId), opener));
    return releaseStep(releaseId, id, opener);
  };
  openMenuUnder(opener, withReleaseMoves(releaseMenuItems(group), releasesSorted() ? [] : rawReleases().map((each) => String(each?.id || '')), releaseId, hiddenReleaseIds()), run, {
    label: t('project.releases.menuLabel', 'Release group {group}', { group: group.key || '' }).trim(),
    focus: () => focusBack(() => releaseMenuOf(releaseId), opener),
  });
}

// A slice's Release group…: into the chosen group (it leaves the one it was
// in), or out of the one it counts in (None).
function openSliceReleaseGroup(opener, sliceId) {
  const slice = rawSlice(sliceId);
  if (!slice) return;
  const current = String(slice.releaseGroupId || '');
  openForm(sliceReleaseGroupDialogNode(document, { slice, groups: rawReleases(), current }), {
    send: async (values) => {
      const chosen = String(values.releaseGroupId || '');
      if (chosen === current) return null;
      const target = chosen ? rawRelease(chosen) : rawRelease(current);
      if (!target) return null;
      const body = chosen ? { add: { slices: [sliceId] } } : { remove: { slices: [sliceId] } };
      return pageCall(projectId, releasePath(String(target.id), '/members'), { method: 'POST', body: { ...body, version: versionOf(target.version) } });
    },
    focus: () => focusBack(() => sliceMenuOf(sliceId), opener),
  });
}

// ─── The owner's slices ──────────────────────────────────────────────────────

function rawSlice(sliceId) {
  for (const milestone of Array.isArray(page?.milestones) ? page.milestones : []) {
    const found = (Array.isArray(milestone?.slices) ? milestone.slices : []).find((item) => String(item?.id || '') === sliceId);
    if (found) return found;
  }
  return null;
}

// A slice's ⋮ menu: Edit, Reopen, Mark verified, Move, Release claim, Drop, Restore (sliceMenuItems).
function openSliceMenu(opener) {
  const sliceId = opener.dataset.sliceId || '';
  const slice = rawSlice(sliceId);
  if (!slice) return;
  const releaseGroup = rawReleases().some((group) => group?.state === 'open' || String(group?.id || '') === String(slice.releaseGroupId || ''));
  const entries = remoteMenu(sliceMenuItems({ state: slice.state, move: moveTargets(page, sliceId).length > 0, claimed: !!claimHolderText(slice.claimed), releaseGroup, verify: true }), SLICE_MENU_OPS);
  const run = (id) => {
    // Reopen and Move open from the ⋮ (it carries what they read) as drawn now.
    const from = sliceMenuOf(sliceId) || opener;
    if (id === 'reopen') return openReopen(from);
    if (id === 'move') return openMove(from);
    if (id === 'release-group') return openSliceReleaseGroup(from, sliceId);
    if (id === 'edit') return openSliceDialog(from, { sliceId });
    if (id === 'release') return openReleaseDialog(from, sliceId);
    if (id === 'verify') return openVerifyDialog(from, sliceId);
    if (id === 'drop') return openDropDialog(from, sliceId);
    if (id === 'restore') return restoreSlice(sliceId, from);
    return null;
  };
  openMenuUnder(opener, entries, run, {
    label: t('project.slice.menuLabel', 'Slice {slice}', { slice: slice.key || slice.title || '' }).trim(),
    focus: () => focusBack(() => sliceMenuOf(sliceId), opener),
  });
}

// A change of a slice of the open page (PATCH /slices/:sliceId).
function changeSlice(sliceId, body) {
  return pageCall(projectId, `/slices/${encodeURIComponent(sliceId)}`, { method: 'PATCH', body });
}

// Dropped → planned: nothing to ask, so no dialog.
async function restoreSlice(sliceId, opener) {
  const slice = rawSlice(sliceId);
  if (!slice) return;
  const result = await changeSlice(sliceId, { state: 'planned', version: versionOf(slice.version) });
  if (result.ok) showTransientRelayNotice(t('project.slice.plannedAgain', '{slice} is planned again.', { slice: slice.key || THE_SLICE_TEXT() }), 6000);
  else showTransientRelayNotice(readableServerError(result.refusal) || TRY_AGAIN_TEXT(), 6000);
  if (result.ok || OWNER_STALE_CODES.has(result.code)) await reload();
  focusBack(() => sliceMenuOf(sliceId), opener);
}

// Edit (a slice's id) or Add slice (a milestone's id): what changed goes, with
// the slice's version (Edit) or the milestone's (Add).
function openSliceDialog(opener, { sliceId = '', milestoneId = '' } = {}) {
  const slice = sliceId ? rawSlice(sliceId) : null;
  const milestone = milestoneId ? rawMilestone(milestoneId) : null;
  if (sliceId ? !slice : !milestone) return;
  const dependsOn = slice ? dependencyKeysText(slice, page) : '';
  const dialog = sliceDialogNode(document, { slice, milestone, dependsOn });
  let added = '';
  openForm(dialog, {
    send: async (values, say) => {
      const title = String(values.title || '').trim();
      const notes = String(values.notes || '');
      if (!title) return void say(NEED_TITLE_TEXT(), 'title');
      if (!slice) {
        const key = String(values.key || '').trim();
        if (!KEY_RULE.test(key)) return void say(KEY_RULE_TEXT(), 'key');
        const body = { milestone: milestoneId, key, title, notes, state: values.state || 'planned', milestoneVersion: versionOf(milestone.version) };
        return pageCall(projectId, '/slices', { method: 'POST', body });
      }
      const changes = {};
      if (title !== String(slice.title || '')) changes.title = title;
      if (notes !== String(slice.notes || '')) changes.notes = notes;
      const specRef = String(values.specRef ?? '').trim();
      if (values.specRef !== undefined && specRef !== String(slice.specRef || '')) changes.specRef = specRef;
      // The whole list, as keys: the project's relay refuses other projects'
      // slices, the slice itself and a cycle.
      if (values.dependsOn !== undefined) {
        const keys = dependencyKeysOf(values.dependsOn);
        if (keys.join(', ') !== dependsOn) changes.dependsOn = keys;
      }
      if (values.state && values.state !== slice.state) changes.state = values.state;
      if (!Object.keys(changes).length) return null;
      return changeSlice(sliceId, { ...changes, version: versionOf(slice.version) });
    },
    done: (result) => {
      added = slice ? '' : String(result.response?.sliceId || '');
      // The milestone it went into shows open, so the new slice is seen.
      if (added) showMilestoneOpen(milestoneId);
    },
    focus: () => {
      if (slice) return focusBack(() => sliceMenuOf(sliceId), opener);
      return focusBack(() => (added ? sliceMenuOf(added) : null) || milestoneMenuOf(milestoneId), opener);
    },
  });
}

// A link's Remove (×): asks first, then deletes it. A link has no version: one
// removed meanwhile answers PROJECT_LINK_NOT_FOUND and the page reloads.
// Focus goes back to the next link's Remove, else the slice's ⋮.
function openRemoveLink(opener) {
  const data = { ...opener.dataset };
  const sliceId = data.sliceId || '';
  const linkId = Number(data.linkId);
  if (!Number.isSafeInteger(linkId) || linkId < 1) return;
  const removes = () => [...document.querySelectorAll('.project-page [data-page-action="remove-link"]')].filter((node) => node.dataset.sliceId === sliceId);
  // The link after it (else the one before), as the slice shows them now.
  const order = removes().map((node) => Number(node.dataset.linkId));
  const at = order.indexOf(linkId);
  const next = order[at + 1] ?? order[at - 1] ?? null;
  openForm(removeLinkDialogNode(document, { linkText: data.linkText, sliceKey: rawSlice(sliceId)?.key }), {
    send: () => pageCall(data.projectId || projectId, `/links/${linkId}`, { method: 'DELETE' }),
    done: () => showTransientRelayNotice(t('project.notice.linkRemoved', 'Link removed.'), 4000),
    focus: () => focusBack(() => {
      const still = removes();
      return still.find((node) => Number(node.dataset.linkId) === linkId) || still.find((node) => Number(node.dataset.linkId) === next) || sliceMenuOf(sliceId);
    }, opener),
  });
}

// A slice's warning button (Dismiss… or Undo) on the page as drawn now.
function warningButtonOf(action, sliceId, kind) {
  return [...document.querySelectorAll(`.project-page [data-page-action="${action}"]`)]
    .find((node) => node.dataset.sliceId === sliceId && node.dataset.kind === kind) || null;
}

// Dismiss…: a commit-check warning dismissed or marked confirmed, with a note.
// Focus goes to its Undo, else the slice's ⋮.
function openDismissWarning(opener) {
  const data = { ...opener.dataset };
  const sliceId = data.sliceId || '';
  const kind = data.kind || '';
  const slice = rawSlice(sliceId);
  const warning = (Array.isArray(slice?.warnings) ? slice.warnings : []).find((item) => item?.kind === kind);
  openForm(dismissWarningDialogNode(document, { sliceKey: slice?.key, warningText: warning?.text }), {
    send: async (values, say) => {
      const note = String(values.note || '').trim();
      if (!note) return void say(t('project.notice.dismissWhy', 'Say why you dismiss it.'), 'note');
      const mode = values.mode === 'confirmed' ? 'confirmed' : 'dismissed';
      // The commit the page shows: another one since answers a conflict, and the page reloads.
      const commit = String((slice?.state === 'verified' ? slice?.verified?.commit : slice?.implemented?.commit) || '');
      return pageCall(data.projectId || projectId, `/slices/${encodeURIComponent(sliceId)}/warnings/dismiss`, { method: 'POST', body: { kind, mode, note, commit } });
    },
    done: () => showTransientRelayNotice(t('project.notice.warningDismissed', 'Warning dismissed for this commit.'), 4000),
    focus: () => focusBack(() => warningButtonOf('warning-undismiss', sliceId, kind) || sliceMenuOf(sliceId), opener),
  });
}

// Undo: the dismissal goes, and the warning shows again while it holds.
async function undoDismissal(data) {
  const sliceId = data.sliceId || '';
  // The commit of the dismissal the page shows: another one since is a conflict.
  const commit = String((Array.isArray(rawSlice(sliceId)?.dismissedWarnings) ? rawSlice(sliceId).dismissedWarnings : []).find((item) => item?.kind === data.kind)?.commit || '');
  const result = await pageCall(data.projectId || projectId, `/slices/${encodeURIComponent(sliceId)}/warnings/undismiss`, { method: 'POST', body: { kind: data.kind || '', commit, undo: true } });
  if (!result.ok) showTransientRelayNotice(readableServerError(result.refusal) || t('project.notice.undoFailed', 'The undo did not go through. Try again.'), 6000);
  await reload();
  if (result.ok) showTransientRelayNotice(t('project.notice.dismissalUndone', 'Dismissal undone.'), 4000);
}

// Drop: asks why (the history keeps it), then planned/ready/… → dropped.
function openDropDialog(opener, sliceId) {
  const slice = rawSlice(sliceId);
  if (!slice) return;
  openForm(dropDialogNode(document, { sliceKey: slice.key }), {
    send: async (values, say) => {
      const note = String(values.note || '').trim();
      if (!note) return void say(t('project.notice.dropWhy', 'Say why you drop it.'), 'note');
      return changeSlice(sliceId, { state: 'dropped', note, version: versionOf(slice.version) });
    },
    focus: () => focusBack(() => sliceMenuOf(sliceId), opener),
  });
}

// Release claim: names the session that holds it and asks why (optional;
// the history keeps it), then in_progress → ready. A claim that changed
// since the page was drawn answers PROJECT_CONFLICT: said, and the page reloads.
function openReleaseDialog(opener, sliceId) {
  const slice = rawSlice(sliceId);
  if (!slice) return;
  openForm(releaseDialogNode(document, { sliceKey: slice.key, holder: claimHolderText(slice.claimed) }), {
    send: (values) => changeSlice(sliceId, { state: 'ready', note: releaseNote(values.note), version: versionOf(slice.version) }),
    done: () => showTransientRelayNotice(t('project.notice.claimReleased', '{slice} is ready again; its claim is released.', { slice: slice.key || THE_SLICE_TEXT() }), 6000),
    focus: () => focusBack(() => sliceMenuOf(sliceId), opener),
  });
}

// Mark verified…: the owner's own verify, with an optional note and the
// commit (the implemented one, editable). One no implementer handed in
// (in progress, ready) is confirmed first. A failed commit check is said
// in the dialog, whose button then reads "Verify anyway": sent again with
// force, once; a changed commit is checked afresh.
function openVerifyDialog(opener, sliceId) {
  const slice = rawSlice(sliceId);
  if (!slice) return;
  const key = slice.key || t('project.dialog.theSlice', 'the slice');
  if (slice.state !== 'implemented' && !window.confirm(t('project.verifyDialog.confirmByHand', 'No implementer handed in {slice}. Mark it verified by hand?', { slice: key }))) return;
  const dialog = verifyDialogNode(document, { sliceKey: slice.key, state: slice.state, commit: slice.implemented?.commit || '', repo: !!page.project?.repo });
  const submit = dialog.querySelector('.project-reopen-submit');
  let failed = '';
  dialog.querySelector('[name="commit"]')?.addEventListener('input', () => {
    failed = '';
    submit.textContent = t('project.verifyDialog.submit', 'Mark verified');
  });
  openForm(dialog, {
    send: async (values, say) => {
      const commit = String(values.commit || '').trim();
      const force = !!failed && failed === commit;
      const result = await pageCall(projectId, `/slices/${encodeURIComponent(sliceId)}/verify`, {
        method: 'POST',
        body: { note: String(values.note || '').trim(), ...(commit ? { commit } : {}), ...(force ? { force: true } : {}), version: versionOf(slice.version) },
      });
      if (!result.ok && result.code === 'PROJECT_COMMIT_CHECK_FAILED' && !force) {
        failed = commit;
        submit.textContent = t('project.verifyDialog.anyway', 'Verify anyway');
        const evidence = String(result.details?.check?.evidence || '').trim();
        return void say(evidence ? t('project.verifyDialog.checkFailedWhy', 'The commit check failed: {evidence}. Verify anyway, or Cancel.', { evidence })
          : t('project.verifyDialog.checkFailed', 'The commit check failed. Verify anyway, or Cancel.'));
      }
      return result;
    },
    done: () => showTransientRelayNotice(t('project.notice.verified', '{slice} is verified.', { slice: slice.key || THE_SLICE_TEXT() }), 6000),
    focus: () => focusBack(() => sliceMenuOf(sliceId), opener),
  });
}

// One form dialog at a time (Rename, Add milestone), outside the page like
// Reopen's: a reload while it is open keeps it and what is typed.
let formDialog = null;

function closeForm() {
  if (!formDialog) return;
  if (formDialog.open && typeof formDialog.close === 'function') formDialog.close();
  else formDialog.dispatchEvent(new window.Event('close'));
}

// The 📈 modal: the project's usage, read (with `usage=1`) only when it opens.
let usageDialog = null;

function closeUsage() {
  if (!usageDialog) return;
  if (usageDialog.open && typeof usageDialog.close === 'function') usageDialog.close();
  else usageDialog.dispatchEvent(new window.Event('close'));
}

async function openUsage(target) {
  if (usageDialog || !projectId) return null;
  const id = projectId;
  const projectName = page?.project?.name || page?.project?.key || '';
  const dialog = usageModalNode(document, { projectName });
  usageDialog = dialog;
  dialog.addEventListener('close', () => {
    if (usageDialog !== dialog) return;
    usageDialog = null;
    dialog.remove();
    // The page may have been drawn again meanwhile: its 📈 as it is now.
    (target?.isConnected ? target : document.querySelector('.project-page [data-page-action="usage"]'))?.focus?.();
  });
  dialog.addEventListener('click', (event) => {
    const node = event.target instanceof Element ? event.target : null;
    if (node?.closest('.project-usage-close')) return closeUsage();
    const tab = node?.closest('[data-usage-tab]');
    if (tab) selectUsageTab(dialog, tab.dataset.usageTab);
  });
  dialog.addEventListener('keydown', (event) => usageTabKey(dialog, event));
  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  const result = await request(homeRelayId ? remoteUrl(id, '?usage=1') : projectUrl(id, '?usage=1'));
  if (usageDialog !== dialog) return null;
  const body = result.ok
    ? usageModalBody(document, { model: usageModalModel(result.response) })
    : usageModalBody(document, { text: readableServerError(result.refusal) || t('project.notice.usageFailed', 'The usage did not load. Try again.') });
  dialog.querySelector('.project-usage-body')?.replaceWith(body);
  return null;
}

/**
 * Opens `dialog` (formDialogNode). `send(values, say)` posts what the form
 * holds and answers the request's result, or null when there is nothing to
 * send (the dialog just closes); `done(result)` runs on success before the
 * reload; `focus()` puts the focus back once it closes.
 */
function openForm(dialog, { send, done = () => {}, focus = () => {} }) {
  if (formDialog) return null;
  const form = dialog.querySelector('form');
  const error = dialog.querySelector('.project-reopen-error');
  const submit = dialog.querySelector('.project-reopen-submit');
  const say = (text, field = null) => {
    error.textContent = text;
    error.hidden = !text;
    if (text && field) form.elements.namedItem(field)?.focus?.();
  };
  formDialog = dialog;
  dialog.addEventListener('close', () => {
    if (formDialog !== dialog) return;
    formDialog = null;
    dialog.remove();
    focus();
  });
  dialog.querySelector('.project-reopen-cancel').addEventListener('click', closeForm);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    say('');
    const values = {};
    for (const node of form.elements) {
      if (!node.name || node.readOnly) continue;
      if (node.type === 'radio') {
        if (node.checked) values[node.name] = node.value;
      } else if ('value' in node) values[node.name] = node.value;
    }
    submit.disabled = true;
    try {
      const result = await send(values, say);
      if (result === undefined) return;
      if (result === null) return closeForm();
      if (!result.ok && !OWNER_STALE_CODES.has(result.code)) {
        say(readableServerError(result.refusal) || TRY_AGAIN_TEXT());
        return;
      }
      if (result.ok) done(result);
      // Drawn as it is now before the dialog closes, so focus lands on the new page.
      await reload();
      closeForm();
      if (!result.ok) showTransientRelayNotice(readableServerError(result.refusal) || PROJECT_CHANGED_TEXT(), 6000);
    } finally {
      submit.disabled = false;
    }
  });
  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  return dialog;
}

const KEY_RULE = new RegExp(`^${ITEM_KEY_PATTERN}$`, 'u');

// Rename (a milestone's id) or Add milestone (none): what changed goes, with
// the milestone's version (Rename) or the project's (Add).
function openMilestoneDialog(opener, milestoneId = '') {
  const milestone = milestoneId ? rawMilestone(milestoneId) : null;
  if (milestoneId && !milestone) return;
  const shown = milestone ? { ...milestone, ownTitle: milestone.title } : null;
  const dialog = milestoneDialogNode(document, { milestone: shown });
  let added = '';
  openForm(dialog, {
    send: async (values, say) => {
      const title = String(values.title || '').trim();
      const goal = String(values.goal || '').trim();
      const key = values.key === undefined ? undefined : String(values.key).trim();
      if (!title) return void say(NEED_TITLE_TEXT(), 'title');
      if (key !== undefined && !KEY_RULE.test(key)) return void say(KEY_RULE_TEXT(), 'key');
      if (!milestone) {
        const body = { key, title, goal, version: versionOf(page?.project?.version) };
        return pageCall(projectId, '/milestones', { method: 'POST', body });
      }
      const changes = {};
      if (title !== String(milestone.title || '')) changes.title = title;
      if (goal !== String(milestone.goal || '').trim()) changes.goal = goal;
      if (key !== undefined && key !== String(milestone.key || '')) changes.key = key;
      if (!Object.keys(changes).length) return null;
      return pageCall(projectId, `/milestones/${encodeURIComponent(milestoneId)}`, { method: 'PATCH', body: { ...changes, version: versionOf(milestone.version) } });
    },
    done: (result) => {
      added = String(result.response?.milestoneId || '');
      // A new milestone shows open, so its first slice goes in where it is seen.
      if (added) showMilestoneOpen(added);
    },
    focus: () => {
      const id = added || milestoneId;
      let menu = id ? milestoneMenuOf(id) : null;
      // One the funnel or the search leaves out is shown all the same.
      if (added && !menu && revealMilestone(added)) menu = milestoneMenuOf(added);
      if (added && menu) return showAdded(menu);
      return focusBack(() => menu || (milestoneId ? null : document.querySelector('.project-page [data-page-action="add-milestone"]')), opener);
    },
  });
}

// A milestone the page funnel or the search leaves out: the search is
// cleared, and the funnel shows it anyway (as revealProjectPageSlice does).
// True when it was hidden and is drawn now.
function revealMilestone(milestoneId) {
  const milestone = page?.milestones?.find?.((item) => String(item?.id || '') === milestoneId);
  if (!milestone) return false;
  let shown = false;
  const hit = searchText.trim() ? pageSearch(page.milestones, searchText)?.get(milestoneId) : null;
  if (hit && !hit.self && !hit.slices.size) {
    const field = filterPopover?.querySelector('.project-filter-search');
    if (field) field.value = '';
    setSearch('');
    shown = true;
  }
  if (!shownAnyway.has(milestoneId) && modeHides(filterModeNow(), milestone.state)) {
    shownAnyway.add(milestoneId);
    paint();
    shown = true;
  }
  return shown;
}

// A new milestone's ⋮ gets the focus; the milestone is scrolled into view
// when the pinned bar hides it or it is out of the scroller's sight.
function showAdded(menu) {
  const row = menu.closest('.project-milestone') || menu;
  const scroller = row.closest('#messages');
  const bar = document.querySelector('.project-page-toolbar');
  const box = row.getBoundingClientRect();
  const top = Math.max(bar ? bar.getBoundingClientRect().bottom : 0, scroller ? scroller.getBoundingClientRect().top : 0);
  const bottom = scroller ? scroller.getBoundingClientRect().bottom : window.innerHeight;
  if (box.top < top || box.top >= bottom) row.scrollIntoView?.({ block: 'center' });
  menu.focus({ preventScroll: true });
}

function showMilestoneOpen(milestoneId) {
  writeMilestoneFold(storage(), relayIdOf(page), storeIdOf(page), milestoneId, true);
}

// Confirm or Discard an import's draft, as its Inbox card does; Discard asks
// first and goes back to the list, the draft being gone.
async function answerImport(data, decision, back) {
  const id = projectId;
  const answer = projectImportAnswerRequest(data.projectId || id, decision);
  if (!answer) return;
  const key = String(data.key || '').trim();
  const ask = t('project.import.discardConfirm', 'Discard the draft {project}? It is deleted with its milestones and slices.', { project: key || t('project.import.project', 'project') });
  if (decision === 'discard' && !window.confirm(ask)) return;
  const result = await request(answer.url, { method: 'POST', body: answer.body });
  if (!result.ok) showTransientRelayNotice(projectImportAnswerRefusal(result), 6000);
  // The page switched or closed meanwhile: the page shown now is not the draft's.
  if (id !== projectId) return;
  if (result.ok && decision === 'discard') return back();
  await reload();
}

async function act(target, { back }) {
  // Still running from the first click.
  if (target.disabled) return null;
  const data = target.dataset;
  const action = data.pageAction || '';
  if (action === 'back') return back();
  if (action === 'refresh') return reload({ paired: true });
  if (action === 'usage') return openUsage(target);
  if (action === 'open' || data.inboxAction === 'open') return data.sessionId ? window.openConversation?.(data.sessionId) : null;
  if (action === 'milestone-menu') return menuShutBy(target) ? null : openMilestoneMenu(target);
  if (action === 'slice-menu') return menuShutBy(target) ? null : openSliceMenu(target);
  if (action === 'remove-link') return openRemoveLink(target);
  if (action === 'warning-dismiss') return openDismissWarning(target);
  if (action === 'add-milestone') return openMilestoneDialog(target);
  // Release groups are the home's alone: a paired relay's page offers none.
  if (homeRelayId && (action === 'add-release' || action === 'release-menu')) return null;
  if (action === 'add-release') return openReleaseGroupDialog(target);
  if (action === 'release-menu') return menuShutBy(target) ? null : openReleaseMenu(target);
  if (action === 'page-filter') return filterPopover ? closePageFilter({ focus: true }) : openPageFilter(target);
  if (action === 'milestone-filter') {
    const same = milestoneFilter?.milestoneId === data.milestoneId;
    if (milestoneFilter) closeMilestoneFilter({ focus: same });
    return same ? null : openMilestoneFilter(target);
  }
  // A paired relay's page: settings and an import's draft are its home's.
  if (homeRelayId && (action === 'settings' || action.startsWith('settings-') || action.startsWith('import-'))) return null;
  if (action === 'settings') return openSettingsDialog(target.closest('.project-page')?.parentElement, page);
  const card = target.closest('.inbox-item');
  const single = action === 'check-again' || action === 'warning-undismiss' || action === 'older' || action.startsWith('settings-');
  const buttons = single ? [target] : [...(card?.querySelectorAll('button') || [target])];
  for (const node of buttons) node.disabled = true;
  try {
    if (action === 'check-again') await checkAgain(data);
    else if (action === 'warning-undismiss') await undoDismissal(data);
    else if (action.startsWith('import-')) await answerImport(data, action.slice(7), back);
    else if (action.startsWith('settings-')) await settingsAct(target, { projectId, page, request, reload: () => reload(), paint: () => paint() });
    else if (action === 'older') {
      const id = projectId;
      const result = await loadOlder(id, Number(data.before));
      if (!result.ok) showTransientRelayNotice(readableServerError(result.refusal) || t('project.changes.olderFailed', 'The older changes did not load.'));
      paint();
    } else if (data.inboxAction === 'verify' || data.inboxAction === 'reject') await answerVerification(card, data, data.inboxAction);
  } finally {
    for (const node of buttons) if (node.isConnected) node.disabled = false;
  }
  return null;
}

// A slice's head unfolds or folds it, and this browser keeps the choice.
function toggleSlice(head) {
  const open = head.getAttribute('aria-expanded') !== 'true';
  head.setAttribute('aria-expanded', String(open));
  const body = head.closest('.project-slice')?.querySelector(':scope > .project-slice-body');
  if (body) body.hidden = !open;
  writeSliceUnfolded(storage(), relayIdOf(page), storeIdOf(page), head.dataset.sliceFold, open);
  syncFoldAll(head.closest('.project-milestone'));
}

// The slice heads that fold in a milestone's wrap, as shown.
function foldHeadsOf(wrap) {
  return wrap ? [...wrap.querySelectorAll(':scope > .project-milestone-fold > .project-slices > .project-slice > button.project-slice-head[data-slice-fold]')] : [];
}

// A milestone's Fold all says what its next click does.
function syncFoldAll(wrap) {
  const button = wrap?.querySelector(':scope > .project-milestone-tools > button[data-page-action="milestone-fold-all"]');
  if (button) setFoldAllButton(button, foldHeadsOf(wrap).some((head) => head.getAttribute('aria-expanded') === 'true'));
}

// A milestone's Fold all folds every slice it shows while any is unfolded,
// and unfolds them all when all are folded; this browser keeps that in one write.
function foldAllSlices(button) {
  const wrap = button.closest('.project-milestone');
  const heads = foldHeadsOf(wrap);
  if (!heads.length) return;
  const open = !heads.some((head) => head.getAttribute('aria-expanded') === 'true');
  for (const head of heads) {
    head.setAttribute('aria-expanded', String(open));
    const body = head.closest('.project-slice')?.querySelector(':scope > .project-slice-body');
    if (body) body.hidden = !open;
  }
  writeSlicesUnfolded(storage(), relayIdOf(page), storeIdOf(page), heads.map((head) => head.dataset.sliceFold), open);
  syncFoldAll(wrap);
}

// A milestone's, a release group's or its Single slices' head opens or
// closes it (the browser does), and this browser keeps the choice.
function noteFold(head) {
  const fold = head.parentElement;
  if (!fold?.matches('details[data-fold-id]')) return;
  const id = fold.dataset.foldId;
  writeMilestoneFold(storage(), relayIdOf(page), storeIdOf(page), id, !fold.open);
  // During a search: kept through its repaints, and once it is cleared.
  if (searchFolds) {
    searchFolds.toggled.set(id, !fold.open);
    searchFolds.before.set(id, !fold.open);
  }
}

// The page's repaints wait while a row is held; the one asked for meanwhile
// comes when it is let go.
function holdRepaints(on) {
  dragHeld = on;
  if (on || !heldPaint) return;
  heldPaint = false;
  paint();
}

// A drop sends the full new order with the version shown; the page shows it
// at once and reloads after the answer. A conflict says the list changed.
async function sendOrder(rest, body, staleText) {
  const id = projectId;
  const result = await pageCall(id, rest, { method: 'POST', body });
  if (id !== projectId) return result;
  if (!result.ok) {
    const text = result.code === 'PROJECT_CONFLICT' ? staleText : (readableServerError(result.refusal) || t('project.notice.orderFailed', 'The new order did not go through. Try again.'));
    showTransientRelayNotice(text, 6000);
  }
  await reload();
  return result;
}

/**
 * A row dropped (project-page-drag.mjs): a slice within its milestone, a
 * release group (project-release-order.mjs) or a milestone, right next to the row it was dropped at; the rows a filter
 * leaves out keep their order, a closed milestone left out never moves itself.
 * Returns the call's promise, or null when the drop changes nothing.
 */
function dropRow(drop) {
  if (!page || !Array.isArray(page.milestones)) return null;
  // Release groups are the home's alone (releaseOrder's mayMove).
  if (drop.kind === 'release') return releaseOrder.drop(drop);
  const idOf = (item) => String(item?.id || '');
  if (drop.kind === 'slice') {
    const milestone = rawMilestone(drop.milestoneId);
    const slices = Array.isArray(milestone?.slices) ? milestone.slices : [];
    const order = sliceDropOrder(slices.map(idOf), drop.id, drop.target, drop.edge);
    if (!order) return null;
    const byId = new Map(slices.map((slice) => [idOf(slice), slice]));
    page = { ...page, milestones: page.milestones.map((item) => (item === milestone ? { ...item, slices: order.map((sliceId) => byId.get(sliceId)) } : item)) };
    paint();
    return sendOrder(`/milestones/${encodeURIComponent(idOf(milestone))}/slices/order`,{ version: versionOf(milestone.version), order }, t('project.notice.milestoneChanged', 'The milestone changed meanwhile.'));
  }
  // A milestone moves among its own list's: its release group's, or the ones in no group.
  const shown = new Set(drop.shown || []);
  const all = page.milestones.map(idOf);
  const inList = milestoneListOf(page.milestones, page.releaseGroups, drop.id);
  const fixed = page.milestones.filter((milestone) => milestone?.state === 'closed' && !shown.has(idOf(milestone))).map(idOf);
  const listOrder = milestoneDropOrder(inList, fixed, drop.id, drop.target, drop.edge);
  if (!listOrder) return null;
  const order = withListOrder(all, inList, listOrder);
  const byId = new Map(page.milestones.map((milestone) => [idOf(milestone), milestone]));
  page = { ...page, milestones: order.map((milestoneId) => byId.get(milestoneId)) };
  paint();
  return sendOrder('/milestones/order',{ version: versionOf(page.project?.version), order }, PROJECT_CHANGED_TEXT());
}

/** The page's buttons inside `host` (the transcript); `back()` shows the list again. */
export function bindProjectPageHost(host, { back = () => {} } = {}) {
  if (hostBound || !host) return;
  hostBound = true;
  window.addEventListener('pointerdown', notePress, true);
  // A key's click comes without a press: an earlier press that never clicked counts no more.
  window.addEventListener('keydown', () => { pressedShut = null; }, true);
  // Back online: a paired relay's page reads its home again at once.
  window.addEventListener('online', () => { if (homeRelayId && projectId) void reload(); });
  host.addEventListener('click', (event) => {
    const fold = event.target instanceof Element ? event.target.closest('button.project-slice-head[data-slice-fold]') : null;
    if (fold && fold.closest('.project-page')) {
      toggleSlice(fold);
      return;
    }
    const foldAll = event.target instanceof Element ? event.target.closest('button[data-page-action="milestone-fold-all"]') : null;
    if (foldAll && foldAll.closest('.project-page')) {
      foldAllSlices(foldAll);
      return;
    }
    const head = event.target instanceof Element ? event.target.closest('summary.project-milestone-head, summary.project-release-head, summary.project-release-singles-head') : null;
    if (head && head.closest('.project-page')) {
      // Before the browser's own toggle, which follows the click.
      noteFold(head);
      return;
    }
    const target = event.target instanceof Element ? event.target.closest('[data-page-action], [data-inbox-action="verify"], [data-inbox-action="reject"], [data-inbox-action="open"]') : null;
    if (!target || !target.closest('.project-page, .project-settings-dialog')) return;
    event.preventDefault();
    void act(target, { back });
  });
  bindFilterReset(host, '.project-page [data-page-action="page-filter"], .project-page [data-page-action="milestone-filter"]', {
    isDefault: (button) => !button.classList.contains('is-filtered'),
    reset: resetFunnel,
  });
  bindProjectPageDrag(host, {
    onHold: holdRepaints,
    onDrop: (drop) => { void dropRow(drop); },
  });
}

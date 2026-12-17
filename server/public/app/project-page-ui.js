// A project's page, in the Projects view's place: opened from a project's
// row in the list, from a group's project line in the sidebar, or from a
// link to it (`?project=<id>`).
// project-page-view.mjs builds the DOM; this module loads, keeps and acts.
//
// Opening the page, and Refresh, ask the paired relays as well (the relay
// asks them at most every 30 s). A change of the project, or a card asked or
// answered, reloads it from this relay only, with the paired relays' last
// answers. Nothing is loaded while the page is closed.

import { apiFetch, readableServerError } from './api-client.js';
import { showTransientRelayNotice } from './store.js';
import { createCoalescedRefresh } from './inbox-view.mjs';
import { captureDrafts, restoreDrafts } from './inbox-ui.js';
import { closeContextMenu, openContextMenu } from './context-menu.mjs';
import {
  claimHolderText, closeBlockText, dropDialogNode, fillMovePositions, filterPopoverNode, finishedFilter, ITEM_KEY_PATTERN, milestoneDialogNode, modeHides, removeLinkDialogNode, sliceDialogNode, sliceMenuItems, milestoneMenuItems, milestoneOfSlice, moveDialogNode, moveProjectEntries, moveTargets,
  MILESTONE_FILTER_POPOVER_ID, milestoneSliceFilter, PAGE_FILTER_POPOVER_ID, PROJECT_PAGE_CSS, pruneMilestoneFolds, pruneSliceStateFilters, pruneUnfoldedSlices, readFilterMode, readLastSeen, readMilestoneFolds, readSliceStateFilters, readUnfoldedSlices, renderProjectPage,
  releaseDialogNode, releaseNote, reopenDialogNode, searchHidesSlice, setFoldAllButton, SINCE_VISIT_PAGES_MAX, SLICE_STATES, updateFilterPopover, writeFilterMode, writeLastSeen, writeMilestoneFold, writeSliceStateFilter, writeSlicesUnfolded,
  writeSliceUnfolded,
} from './project-page-view.mjs';
import { projectThereUrl } from './projects-view.mjs';
import { bindProjectPageDrag, milestoneDropOrder, sliceDropOrder } from './project-page-drag.mjs';
import { closeSettingsDialog, openSettingsDialog, pageSettings, refreshSettingsDialog, settingsAct, settingsDialogIn } from './project-settings-ui.js';
import { projectImportAnswerRefusal, projectImportAnswerRequest } from './project-import-view.mjs';

const CHANGE_DEBOUNCE_MS = 400;
// Answers that mean the card is not what the page shows any more.
const VERIFY_STALE_CODES = new Set(['PROJECT_CONFLICT', 'PROJECT_ALREADY_DECIDED', 'PROJECT_MOVING', 'PROJECT_MOVED']);
// Answers that mean the project is not here, or not writable, any more.
const MOVE_CODES = new Set(['PROJECT_MOVING', 'PROJECT_MOVED']);
// A Reopen answered with these: the slice is not what the dialog was opened on.
const REOPEN_STALE_CODES = new Set(['PROJECT_CONFLICT', 'PROJECT_NOT_VERIFIED', 'PROJECT_SLICE_NOT_FOUND', 'PROJECT_ARCHIVED', ...MOVE_CODES]);
// A Move answered with these: the slice or a milestone is not what the dialog showed.
const MOVE_STALE_CODES = new Set(['PROJECT_CONFLICT', 'PROJECT_SLICE_NOT_FOUND', 'PROJECT_MILESTONE_NOT_FOUND', 'PROJECT_MILESTONE_CLOSED', 'PROJECT_ARCHIVED', ...MOVE_CODES]);
// An id the address bar would resolve as a path step (`/api/projects/..` is
// `/api/`): never asked for, it is no project of this relay.
const PATH_STEP_IDS = new Set(['.', '..']);
const NOT_HERE_TEXT = 'That project is not on this relay.';
const CHECK_TEXT = Object.freeze({
  ok: 'Checked: the commit is on the target branch.',
  not_on_target: 'Checked: the commit is not on the target branch.',
  missing: 'Checked: the commit is not in the checkout.',
  pending: 'Not checked yet: the checkout could not say. Try again later.',
  none: 'There is no commit to check.',
});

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
const FILTERED_DRAG_TEXT = 'Clear the filter to reorder.';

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
  const next = renderProjectPage(document, page, {
    lastSeen, failed, openThere, settings: pageSettings, unfolded, filterMode: filterModeNow(), shownAnyway, search: searchText, filterOpen: !!filterPopover,
    sliceFilters: sliceFiltersNow(), shownSlices, milestoneFilterOpen: milestoneFilter?.milestoneId || '',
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
  for (const fold of host.querySelectorAll('.project-milestone-fold[data-milestone-id]')) {
    const id = fold.dataset.milestoneId;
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
  return new Map([...host.querySelectorAll('.project-page .project-milestone-fold[data-milestone-id]')].map((fold) => [fold.dataset.milestoneId, fold.open]));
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
  const result = await request(projectUrl(id, `/history?before=${encodeURIComponent(before)}`));
  if (id !== projectId || !page || !result.ok || !Array.isArray(result.response?.entries)) return result;
  const known = new Set(page.history.entries.map((entry) => entry.seq));
  page = {
    ...page,
    history: {
      entries: [...result.response.entries.filter((entry) => !known.has(entry.seq)), ...page.history.entries],
      before: result.response.before,
      more: result.response.more === true,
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
  let result = PATH_STEP_IDS.has(id) ? notHere() : await request(projectUrl(id, paired ? '?paired=1' : ''));
  if (id !== projectId) return null;
  // Closed and opened again meanwhile: the load that follows is the page's first.
  if (!first && !page) return null;
  // A 404 without a code is no project route's (an id that left the path).
  if (!result.ok && !result.code && result.status === 404) result = notHere();
  if (result.ok && result.response?.project) {
    const answer = result.response;
    page = { ...answer, history: withOlder(answer.history, page) };
    failed = '';
    openThere = '';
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
      pruneMilestoneFolds(storage(), relayId, storeId, answer.milestones.map((milestone) => milestone?.id));
      pruneSliceStateFilters(storage(), relayId, storeId, answer.milestones.map((milestone) => milestone?.id));
      pruneUnfoldedSlices(storage(), relayId, storeId, answer.milestones.flatMap((milestone) => (Array.isArray(milestone?.slices) ? milestone.slices : []).map((slice) => slice?.id)));
    }
  } else if (!page || result.code) {
    page = null;
    failed = readableServerError(result.refusal) || 'no answer from this relay';
    // A moved project keeps its id: its page on the relay it went to.
    openThere = projectThereUrl(result.details?.relay?.url, id);
  }
  paint();
  return result;
}

const loadCoalesced = createCoalescedRefresh(load);

function reload({ paired = false } = {}) {
  if (!projectId) return Promise.resolve(null);
  if (paired) nextPaired = true;
  return loadCoalesced();
}

/**
 * Opens a project's page; `repaint()` draws the view (projects-ui.js). The
 * paired relays are asked.
 */
export function openProjectPage(id, { repaint = () => {} } = {}) {
  const next = String(id || '').trim();
  if (!next) return Promise.resolve(null);
  addStyle();
  paint = repaint;
  if (next !== projectId) {
    projectId = next;
    page = null;
    failed = '';
    openThere = '';
    lastSeen = null;
    resetFilter();
  }
  paint();
  return reload({ paired: true });
}

// Another project, or none: the funnels' choices are read again, the
// searches are cleared and the popovers close; so does the settings dialog.
function resetFilter() {
  closeSettingsDialog({ focus: false });
  filterMode = null;
  shownAnyway = new Set();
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
  page = null;
  failed = '';
  openThere = '';
  lastSeen = null;
  resetFilter();
  if (changeTimer) clearTimeout(changeTimer);
  changeTimer = null;
  closeReopen();
  closeMove();
  closeForm();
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
 * started, queued or ended, so what is active now may have changed. Reloads
 * from this relay only; a paired relay's sessions follow on Refresh.
 */
export function noteProjectPageTurn(conversationId) {
  const id = String(conversationId || '').trim();
  if (!projectId || !id || !Array.isArray(page?.activity)) return false;
  const self = page.activity.find((relay) => relay?.self === true);
  if (!Array.isArray(self?.sessions) || !self.sessions.some((session) => session?.id === id)) return false;
  noteChange();
  return true;
}

async function checkAgain(data) {
  const result = await request(projectUrl(data.projectId || projectId, `/slices/${encodeURIComponent(data.sliceId || '')}/check-again`), { method: 'POST', body: {} });
  if (!result.ok) {
    showTransientRelayNotice(readableServerError(result.refusal) || 'The check did not run. Try again.', 6000);
    if (MOVE_CODES.has(result.code)) await reload();
    return;
  }
  const answer = result.response || {};
  const text = answer.superseded ? 'Checked, but the slice changed meanwhile.' : (CHECK_TEXT[answer.result] || 'Checked.');
  showTransientRelayNotice(text, 6000);
  await reload();
}

async function answerVerification(card, data, decision) {
  const note = String(card?.querySelector('.inbox-answer-text')?.value || '').trim();
  if (decision === 'reject' && !note) {
    showTransientRelayNotice('Say in the note why you reject it.');
    return;
  }
  const body = { decision, note, version: data.version === undefined ? null : Number(data.version) };
  const result = await request(projectUrl(data.projectId || '', `/verifications/${encodeURIComponent(data.itemId || '')}/answer`), { method: 'POST', body });
  if (!result.ok) {
    showTransientRelayNotice(readableServerError(result.refusal) || 'The answer did not go through. Try again.');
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
  const sessions = (n) => `${n} session${n === 1 ? '' : 's'}`;
  const here = count('told');
  const pending = count('pending');
  const gone = list.filter((entry) => entry?.outcome === 'skipped' && entry?.reason !== 'same_session').length;
  const parts = [];
  if (here) parts.push(`${sessions(here)} told`);
  if (pending) parts.push(`${sessions(pending)} on a paired relay being told`);
  if (gone) parts.push(`${sessions(gone)} archived or gone, not told`);
  return parts.length ? `Reopened: ${parts.join('; ')}.` : 'Reopened. No agent session worked on it, so none was told.';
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
      say('Say why you reopen it.');
      note.focus();
      return;
    }
    say('');
    const state = form.querySelector('input[name="state"]:checked')?.value || 'in_progress';
    const version = data.version === undefined || data.version === '' ? null : Number(data.version);
    submit.disabled = true;
    try {
      const url = projectUrl(data.projectId || projectId, `/slices/${encodeURIComponent(data.sliceId || '')}/reopen`);
      const result = await request(url, { method: 'POST', body: { state, note: reason, version } });
      if (!result.ok && !REOPEN_STALE_CODES.has(result.code)) {
        say(readableServerError(result.refusal) || 'The reopen did not go through. Try again.');
        return;
      }
      // Drawn as it is now before the dialog closes, so focus lands on the new page.
      await reload();
      closeReopen();
      if (!result.ok) showTransientRelayNotice(readableServerError(result.refusal) || 'The slice changed meanwhile.', 6000);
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
  if (!opener) return false;
  const milestoneId = opener.closest('.project-milestone-fold[data-milestone-id]')?.dataset.milestoneId || '';
  if (milestoneId) {
    showMoved(id, milestoneId);
    paint();
  }
  openReopen(find() || opener);
  return true;
}

/**
 * A slice asked for (by its id or key) that the page funnel leaves out: a
 * search that hides it is cleared, and a milestone its choice leaves out is
 * shown anyway, until a choice is made again or the page closes. One its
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

function filterOptions() {
  return finishedFilter(page?.milestones, { mode: filterModeNow() }).options;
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
  updateFilterPopover(filterPopover, filterOptions());
  placePageFilter();
}

function openPageFilter(funnel) {
  const host = funnel.closest('.project-page')?.parentElement;
  if (!page || !host || filterPopover) return;
  closeMilestoneFilter();
  const popover = filterPopoverNode(document, {
    id: PAGE_FILTER_POPOVER_ID,
    label: 'Filter milestones',
    searchLabel: 'Search milestones and slices',
    placeholder: 'Key, title or owner',
    search: searchText,
    name: 'project-page-filter-mode',
    legend: 'Milestones',
    options: filterOptions(),
  });
  const field = popover.querySelector('.project-filter-search');
  field.addEventListener('input', () => setSearch(field.value));
  popover.addEventListener('change', (event) => {
    if (event.target?.name === 'project-page-filter-mode' && event.target.checked) setFilterMode(event.target.value);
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
    label: `Filter the slices of ${title || 'the milestone'}`,
    searchLabel: 'Search slices',
    placeholder: 'Key, title or owner',
    search: sliceSearches.get(id) || '',
    type: 'checkbox',
    name: 'project-milestone-filter-state',
    legend: 'Slice states',
    options: milestoneFilterOptions(id),
    actions: [{ id: 'all', label: 'All' }, { id: 'none', label: 'None' }],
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
    if (fold.dataset.milestoneId === milestoneId) fold.open = true;
  }
  for (const head of document.querySelectorAll('.project-page button.project-slice-head[data-slice-fold]')) {
    if (head.dataset.sliceFold !== sliceId) continue;
    head.setAttribute('aria-expanded', 'true');
    syncFoldAll(head.closest('.project-milestone'));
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
      const url = projectUrl(data.projectId || projectId, `/slices/${encodeURIComponent(data.sliceId || '')}/move`);
      const result = await request(url, { method: 'POST', body });
      if (!result.ok && !MOVE_STALE_CODES.has(result.code)) {
        say(readableServerError(result.refusal) || 'The move did not go through. Try again.');
        return;
      }
      if (result.ok) {
        moved = true;
        showMoved(data.sliceId || '', target.id);
      }
      // Drawn as it is now before the dialog closes, so focus lands on the new page.
      await reload();
      closeMove();
      if (!result.ok) showTransientRelayNotice(readableServerError(result.refusal) || 'The project changed meanwhile.', 6000);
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
  'PROJECT_MILESTONE_CLOSED', 'PROJECT_MILESTONE_PARKED', 'PROJECT_MILESTONE_NOT_DONE', 'PROJECT_ARCHIVED', 'PROJECT_NOT_FOUND', ...MOVE_CODES,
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
  if (open.length) return `Not closed: ${closeBlockText('open', open)}`;
  if (Array.isArray(result.details?.awaitingOwner) && result.details.awaitingOwner.length) return 'Not closed: a verification waits on you.';
  return readableServerError(result.refusal) || 'The project changed meanwhile.';
}

const STEP_DONE_TEXT = Object.freeze({ close: 'Milestone closed.', reopen: 'Milestone reopened.', park: 'Milestone parked: it counts nowhere until unparked.', unpark: 'Milestone unparked.' });

async function milestoneStep(milestoneId, step, opener) {
  const milestone = rawMilestone(milestoneId);
  if (!milestone) return;
  const url = projectUrl(projectId, `/milestones/${encodeURIComponent(milestoneId)}/${step}`);
  const result = await request(url, { method: 'POST', body: { version: versionOf(milestone.version) } });
  if (result.ok) {
    const pending = Array.isArray(result.response?.pendingChecks) ? result.response.pendingChecks.length : 0;
    const extra = step === 'close' && pending ? ` ${pending === 1 ? 'One commit check is' : `${pending} commit checks are`} still pending.` : '';
    showTransientRelayNotice(`${STEP_DONE_TEXT[step]}${extra}`, 6000);
  } else if (result.code === 'PROJECT_MILESTONE_NOT_DONE') {
    showTransientRelayNotice(closeRefusalText(result), 8000);
  } else {
    showTransientRelayNotice(readableServerError(result.refusal) || 'That did not go through. Try again.', 6000);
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
  const entries = milestoneMenuItems({ state: milestone.state, closeBlock: closeBlockText(milestone.state, slices) });
  const run = (id) => {
    if (id === 'rename') return openMilestoneDialog(opener, milestoneId);
    if (id === 'add-slice') return openSliceDialog(opener, { milestoneId });
    return milestoneStep(milestoneId, id, opener);
  };
  openMenuUnder(opener, entries, run, {
    label: `Milestone ${milestone.title || milestone.key || ''}`.trim(),
    focus: () => focusBack(() => milestoneMenuOf(milestoneId), opener),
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

// ─── The owner's slices ──────────────────────────────────────────────────────

function rawSlice(sliceId) {
  for (const milestone of Array.isArray(page?.milestones) ? page.milestones : []) {
    const found = (Array.isArray(milestone?.slices) ? milestone.slices : []).find((item) => String(item?.id || '') === sliceId);
    if (found) return found;
  }
  return null;
}

// A slice's ⋮ menu: Edit, Reopen, Move, Release claim, Drop, Restore (sliceMenuItems).
function openSliceMenu(opener) {
  const sliceId = opener.dataset.sliceId || '';
  const slice = rawSlice(sliceId);
  if (!slice) return;
  const entries = sliceMenuItems({ state: slice.state, move: moveTargets(page, sliceId).length > 0, claimed: !!claimHolderText(slice.claimed) });
  const run = (id) => {
    // Reopen and Move open from the ⋮ (it carries what they read) as drawn now.
    const from = sliceMenuOf(sliceId) || opener;
    if (id === 'reopen') return openReopen(from);
    if (id === 'move') return openMove(from);
    if (id === 'edit') return openSliceDialog(from, { sliceId });
    if (id === 'release') return openReleaseDialog(from, sliceId);
    if (id === 'drop') return openDropDialog(from, sliceId);
    if (id === 'restore') return restoreSlice(sliceId, from);
    return null;
  };
  openMenuUnder(opener, entries, run, {
    label: `Slice ${slice.key || slice.title || ''}`.trim(),
    focus: () => focusBack(() => sliceMenuOf(sliceId), opener),
  });
}

function sliceUrl(sliceId) {
  return projectUrl(projectId, `/slices/${encodeURIComponent(sliceId)}`);
}

// Dropped → planned: nothing to ask, so no dialog.
async function restoreSlice(sliceId, opener) {
  const slice = rawSlice(sliceId);
  if (!slice) return;
  const result = await request(sliceUrl(sliceId), { method: 'PATCH', body: { state: 'planned', version: versionOf(slice.version) } });
  if (result.ok) showTransientRelayNotice(`${slice.key || 'The slice'} is planned again.`, 6000);
  else showTransientRelayNotice(readableServerError(result.refusal) || 'That did not go through. Try again.', 6000);
  if (result.ok || OWNER_STALE_CODES.has(result.code)) await reload();
  focusBack(() => sliceMenuOf(sliceId), opener);
}

// Edit (a slice's id) or Add slice (a milestone's id): what changed goes, with
// the slice's version (Edit) or the milestone's (Add).
function openSliceDialog(opener, { sliceId = '', milestoneId = '' } = {}) {
  const slice = sliceId ? rawSlice(sliceId) : null;
  const milestone = milestoneId ? rawMilestone(milestoneId) : null;
  if (sliceId ? !slice : !milestone) return;
  const dialog = sliceDialogNode(document, { slice, milestone });
  let added = '';
  openForm(dialog, {
    send: async (values, say) => {
      const title = String(values.title || '').trim();
      const notes = String(values.notes || '');
      if (!title) return void say('Give it a title.', 'title');
      if (!slice) {
        const key = String(values.key || '').trim();
        if (!KEY_RULE.test(key)) return void say('The key is letters, digits, ., - and _.', 'key');
        const body = { milestone: milestoneId, key, title, notes, state: values.state || 'planned', milestoneVersion: versionOf(milestone.version) };
        return request(projectUrl(projectId, '/slices'), { method: 'POST', body });
      }
      const changes = {};
      if (title !== String(slice.title || '')) changes.title = title;
      if (notes !== String(slice.notes || '')) changes.notes = notes;
      const specRef = String(values.specRef ?? '').trim();
      if (values.specRef !== undefined && specRef !== String(slice.specRef || '')) changes.specRef = specRef;
      if (values.state && values.state !== slice.state) changes.state = values.state;
      if (!Object.keys(changes).length) return null;
      return request(sliceUrl(sliceId), { method: 'PATCH', body: { ...changes, version: versionOf(slice.version) } });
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
    send: () => request(projectUrl(data.projectId || projectId, `/links/${linkId}`), { method: 'DELETE' }),
    done: () => showTransientRelayNotice('Link removed.', 4000),
    focus: () => focusBack(() => {
      const still = removes();
      return still.find((node) => Number(node.dataset.linkId) === linkId) || still.find((node) => Number(node.dataset.linkId) === next) || sliceMenuOf(sliceId);
    }, opener),
  });
}

// Drop: asks why (the history keeps it), then planned/ready/… → dropped.
function openDropDialog(opener, sliceId) {
  const slice = rawSlice(sliceId);
  if (!slice) return;
  openForm(dropDialogNode(document, { sliceKey: slice.key }), {
    send: async (values, say) => {
      const note = String(values.note || '').trim();
      if (!note) return void say('Say why you drop it.', 'note');
      return request(sliceUrl(sliceId), { method: 'PATCH', body: { state: 'dropped', note, version: versionOf(slice.version) } });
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
    send: (values) => request(sliceUrl(sliceId), { method: 'PATCH', body: { state: 'ready', note: releaseNote(values.note), version: versionOf(slice.version) } }),
    done: () => showTransientRelayNotice(`${slice.key || 'The slice'} is ready again; its claim is released.`, 6000),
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
        say(readableServerError(result.refusal) || 'That did not go through. Try again.');
        return;
      }
      if (result.ok) done(result);
      // Drawn as it is now before the dialog closes, so focus lands on the new page.
      await reload();
      closeForm();
      if (!result.ok) showTransientRelayNotice(readableServerError(result.refusal) || 'The project changed meanwhile.', 6000);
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
      if (!title) return void say('Give it a title.', 'title');
      if (key !== undefined && !KEY_RULE.test(key)) return void say('The key is letters, digits, ., - and _.', 'key');
      if (!milestone) {
        const body = { key, title, goal, version: versionOf(page?.project?.version) };
        return request(projectUrl(projectId, '/milestones'), { method: 'POST', body });
      }
      const changes = {};
      if (title !== String(milestone.title || '')) changes.title = title;
      if (goal !== String(milestone.goal || '').trim()) changes.goal = goal;
      if (key !== undefined && key !== String(milestone.key || '')) changes.key = key;
      if (!Object.keys(changes).length) return null;
      const url = projectUrl(projectId, `/milestones/${encodeURIComponent(milestoneId)}`);
      return request(url, { method: 'PATCH', body: { ...changes, version: versionOf(milestone.version) } });
    },
    done: (result) => {
      added = String(result.response?.milestoneId || '');
      // A new milestone shows open, so its first slice goes in where it is seen.
      if (added) showMilestoneOpen(added);
    },
    focus: () => {
      const id = added || milestoneId;
      return focusBack(() => (id ? milestoneMenuOf(id) : null) || (milestoneId ? null : document.querySelector('.project-page [data-page-action="add-milestone"]')), opener);
    },
  });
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
  const ask = `Discard the draft ${key || 'project'}? It is deleted with its milestones and slices.`;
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
  if (action === 'open' || data.inboxAction === 'open') return data.sessionId ? window.openConversation?.(data.sessionId) : null;
  if (action === 'milestone-menu') return menuShutBy(target) ? null : openMilestoneMenu(target);
  if (action === 'slice-menu') return menuShutBy(target) ? null : openSliceMenu(target);
  if (action === 'remove-link') return openRemoveLink(target);
  if (action === 'add-milestone') return openMilestoneDialog(target);
  if (action === 'page-filter') return filterPopover ? closePageFilter({ focus: true }) : openPageFilter(target);
  if (action === 'milestone-filter') {
    const same = milestoneFilter?.milestoneId === data.milestoneId;
    if (milestoneFilter) closeMilestoneFilter({ focus: same });
    return same ? null : openMilestoneFilter(target);
  }
  if (action === 'settings') return openSettingsDialog(target.closest('.project-page')?.parentElement, page);
  const card = target.closest('.inbox-item');
  const single = action === 'check-again' || action === 'older' || action.startsWith('settings-');
  const buttons = single ? [target] : [...(card?.querySelectorAll('button') || [target])];
  for (const node of buttons) node.disabled = true;
  try {
    if (action === 'check-again') await checkAgain(data);
    else if (action.startsWith('import-')) await answerImport(data, action.slice(7), back);
    else if (action.startsWith('settings-')) await settingsAct(target, { projectId, page, request, reload: () => reload(), paint: () => paint() });
    else if (action === 'older') {
      const id = projectId;
      const result = await loadOlder(id, Number(data.before));
      if (!result.ok) showTransientRelayNotice(readableServerError(result.refusal) || 'The older changes did not load.');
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

// A milestone's head opens or closes it (the browser does), and this browser keeps the choice.
function noteMilestoneFold(head) {
  const fold = head.parentElement;
  if (!fold?.matches('details.project-milestone-fold[data-milestone-id]')) return;
  writeMilestoneFold(storage(), relayIdOf(page), storeIdOf(page), fold.dataset.milestoneId, !fold.open);
  // During a search: kept through its repaints, and once it is cleared.
  if (searchFolds) {
    searchFolds.toggled.set(fold.dataset.milestoneId, !fold.open);
    searchFolds.before.set(fold.dataset.milestoneId, !fold.open);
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
async function sendOrder(url, body, staleText) {
  const id = projectId;
  const result = await request(url, { method: 'POST', body });
  if (id !== projectId) return result;
  if (!result.ok) {
    const text = result.code === 'PROJECT_CONFLICT' ? staleText : (readableServerError(result.refusal) || 'The new order did not go through. Try again.');
    showTransientRelayNotice(text, 6000);
  }
  await reload();
  return result;
}

/**
 * A row dropped (project-page-drag.mjs): a slice within its milestone, or a
 * milestone among those shown (the others keep their places). Returns the
 * call's promise, or null when the drop changes nothing.
 */
function dropRow(drop) {
  if (!page || !Array.isArray(page.milestones)) return null;
  const idOf = (item) => String(item?.id || '');
  if (drop.kind === 'slice') {
    const milestone = rawMilestone(drop.milestoneId);
    const slices = Array.isArray(milestone?.slices) ? milestone.slices : [];
    const order = sliceDropOrder(slices.map(idOf), drop.id, drop.target, drop.edge);
    if (!order) return null;
    const byId = new Map(slices.map((slice) => [idOf(slice), slice]));
    page = { ...page, milestones: page.milestones.map((item) => (item === milestone ? { ...item, slices: order.map((sliceId) => byId.get(sliceId)) } : item)) };
    paint();
    return sendOrder(projectUrl(projectId, `/milestones/${encodeURIComponent(idOf(milestone))}/slices/order`), { version: versionOf(milestone.version), order }, 'The milestone changed meanwhile.');
  }
  const order = milestoneDropOrder(page.milestones.map(idOf), drop.shown, drop.id, drop.target, drop.edge);
  if (!order) return null;
  const byId = new Map(page.milestones.map((milestone) => [idOf(milestone), milestone]));
  page = { ...page, milestones: order.map((milestoneId) => byId.get(milestoneId)) };
  paint();
  return sendOrder(projectUrl(projectId, '/milestones/order'), { version: versionOf(page.project?.version), order }, 'The project changed meanwhile.');
}

/** The page's buttons inside `host` (the transcript); `back()` shows the list again. */
export function bindProjectPageHost(host, { back = () => {} } = {}) {
  if (hostBound || !host) return;
  hostBound = true;
  window.addEventListener('pointerdown', notePress, true);
  // A key's click comes without a press: an earlier press that never clicked counts no more.
  window.addEventListener('keydown', () => { pressedShut = null; }, true);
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
    const milestone = event.target instanceof Element ? event.target.closest('summary.project-milestone-head') : null;
    if (milestone && milestone.closest('.project-page')) {
      // Before the browser's own toggle, which follows the click.
      noteMilestoneFold(milestone);
      return;
    }
    const target = event.target instanceof Element ? event.target.closest('[data-page-action], [data-inbox-action="verify"], [data-inbox-action="reject"], [data-inbox-action="open"]') : null;
    if (!target || !target.closest('.project-page, .project-settings-dialog')) return;
    event.preventDefault();
    void act(target, { back });
  });
  bindProjectPageDrag(host, {
    onHold: holdRepaints,
    onDrop: (drop) => { void dropRow(drop); },
    onRefused: () => showTransientRelayNotice(FILTERED_DRAG_TEXT, 4000),
  });
}

// The Projects view in the page, the project line under a group's head in
// the sidebar, and the group menu's "Attach to project…" and "Detach".
// projects-view.mjs builds the DOM; this module loads, keeps and changes.
//
// The view lists GET /api/projects (this relay's projects, then each paired
// relay's) in the transcript's place, like the Inbox. The sidebar reads this
// relay's projects only (`?scope=self`, no paired relay is asked): once at
// boot, and again on every `projects_changed` of the socket. A paired relay's
// projects are read-only here, with their home and whether it is online, and
// "Open there": the owner edits them on their home's page. A tap on a project's row,
// or a group's project line, opens the project's page (project-page-ui.js) in
// the list's place; while it is open, the list's reloads read this relay only.
// Back goes from the page to the list, then to where the view was opened from.
// The view opens again at the project whose page was open when it was left
// (this browser keeps it); one left by Back or "← Projects" opens at the list.
// A link to a project (`?project=<id>`, a paired relay's "Open there") opens
// its page once the app is up (openProjectFromAddress); `&relay=<relayId>`
// names a paired relay whose project page is read from there. A paired
// relay at tracker level 4 or more opens its rows' pages here the same way.
// "Import a project" in the view's toolbar opens New Chat in its import mode
// (project-import-ui.js). The list's order is this browser's own
// (projects-view.mjs readProjectOrder): Manual, set by dragging a row, its ⋮
// menu or Alt+↑/↓, or by name (A–Z, Z–A), the order button cycling them.

import { apiFetch, readableServerError } from './api-client.js';
import { t } from './i18n-core.mjs';
import {
  closeSummaryModal,
  currentConvId,
  IS_SHARED_VIEW,
  openSummaryModal,
  setCurrentConv,
  setSummaryModalLeaveHandler,
  showTransientRelayNotice,
} from './store.js';
import { createCoalescedRefresh } from './inbox-view.mjs';
import { openContextMenu } from './context-menu.mjs';
import { bindProjectPageDrag } from './project-page-drag.mjs';
import {
  attachChoices,
  forgetLastProject,
  groupProjectLines,
  isProjectGone,
  movePageScroll,
  nextOrderMode,
  PROJECT_ORDER_KEY,
  projectMoveOrder,
  projectMoveStep,
  PROJECTS_CSS,
  readProjectOrder,
  readLastProject,
  readListScroll,
  readPageScroll,
  renderGroupProjectLine,
  readProjectDeepLink,
  renderProjects,
  selfRelayOf,
  writeLastProject,
  writeListScroll,
  writePageScroll,
  writeProjectOrder,
} from './projects-view.mjs';
import {
  bindProjectPageHost,
  closeProjectPage,
  isProjectPageOpen,
  noteProjectPageCards,
  noteProjectPageChanged,
  noteProjectPageTurn,
  openProjectPage,
  openProjectPageId,
  openProjectPageRelayId,
  renderProjectPageInto,
} from './project-page-ui.js';
import { buildProjectImportButton, openProjectImport } from './project-import-ui.js';
import { formatRelativeTime } from './remote-relays-settings.js';

export { noteProjectPageCards, noteProjectPageTurn };

const REFRESH_MS = 60_000;
const CHANGE_DEBOUNCE_MS = 400;
const MENU_NAME_MAX = 60;
const ATTACH_KIND = 'project-attach';
const SORTED_TEXT = t('projects.list.sorted', 'Sorted by name. Switch the order to Manual to move projects.');
const MOVE_ITEMS = Object.freeze([
  ['top', t('projects.row.moveTop', 'Move to top')],
  ['up', t('common.action.moveUp', 'Move up')],
  ['down', t('common.action.moveDown', 'Move down')],
  ['bottom', t('projects.row.moveBottom', 'Move to bottom')],
]);
const VIEW_TITLE = t('projects.view.title', 'Projects');
const NOT_ON_RELAY = t('projects.link.notHere', 'That project is not on this relay.');
// A link's project this relay does not hold: the list instead, with a note.
const NOT_HERE = Object.freeze({
  PROJECT_NOT_FOUND: NOT_ON_RELAY,
  PROJECT_DELETED: t('projects.link.deleted', 'That project was deleted.'),
  PROJECT_INVALID: NOT_ON_RELAY,
});
const ATTACH_FAILED = t('projects.group.attachFailed', 'The group could not be attached.');
const DETACH_FAILED = t('projects.group.detachFailed', 'The group could not be detached.');

let active = false;
let previousConversationId = '';
let relays = [];
// The last full list (GET /api/projects): the paired relays' projects a group can be attached to.
let attachRelays = [];
let loaded = false;
let failed = '';
let showArchived = false;
let focusProjectId = '';
let scrollToFocus = false;
let selfRelay = null;
// groupId → { projects, line } (projects-view.mjs groupProjectLines).
let lines = new Map();
let started = false;
let changeTimer = null;
let refreshTimer = null;
let hostBound = false;
// Where the view is scrolled to, kept in this browser when the view is left,
// another page opens, or the app goes to the background. `pageScroll`: the
// shown page's { relayId, projectId, top }, once its kept position was put
// back after the paint with its answer (the "Loading…" paint would clamp
// it). `listScroll`: the list's top once it shows its projects (null: not
// followed). `listRestore`: the list's kept position waits for that paint.
let pageScroll = null;
let listScroll = null;
let listRestore = false;
// This browser's order of the list (readProjectOrder), read at view open and
// on another tab's write. `listHeld`: a row is lifted or dragged, the list
// paints once it is let go (`heldPaint`). `announce`: a move's words for the
// live region, `refocus` what takes the focus after the paint that moves a row.
let order = { mode: 'manual', sections: {} };
let listHeld = false;
let heldPaint = false;
let announce = '';
let refocus = null;
let sortedNoted = false;

export function isProjectsViewActive() {
  return active;
}

// Pressed while the view is on the screen (#messages is watched: startProjects).
function syncButton() {
  const button = document.getElementById('projects-btn');
  const pressed = active && viewShown() ? 'true' : 'false';
  if (button && button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
}

// On the screen: the list or a project's page fills the transcript's place.
function viewShown() {
  return !!document.getElementById('messages')?.querySelector(':scope > .projects-view, :scope > .project-page');
}

function addStyle() {
  if (document.getElementById('projects-style')) return;
  const style = document.createElement('style');
  style.id = 'projects-style';
  style.textContent = PROJECTS_CSS;
  document.head.append(style);
}

function renderNow() {
  // Back's entry for a project's page (session-history-ui.js) follows this class.
  document.body.classList.toggle('project-page-open', active && isProjectPageOpen());
  if (!active) return;
  const host = document.getElementById('messages');
  if (!host) return;
  const top = host.scrollTop;
  if (isProjectPageOpen()) {
    renderProjectPageInto(host);
    const title = document.getElementById('chat-title');
    if (title) title.textContent = VIEW_TITLE;
    host.scrollTop = top;
    return;
  }
  // A row lifted or dragged: the rows under it stay; one paint when it is let go.
  if (listHeld) {
    heldPaint = true;
    return;
  }
  // The focus on a row or a control of the list stays there across the paint.
  const had = document.activeElement instanceof Element && host.contains(document.activeElement) ? document.activeElement : null;
  const keep = refocus || focusOf(had);
  refocus = null;
  // A paired relay not online: "last seen 5 min ago", as Settings → Relays says it.
  const view = renderProjects(document, { relays, loading: !loaded && !failed, failed, showArchived, focusProjectId, formatSeen: formatRelativeTime, order });
  view.querySelector('.projects-toolbar')?.prepend(buildProjectImportButton(document));
  host.replaceChildren(view);
  if (keep) focusAgain(host, keep);
  if (announce) {
    const words = announce;
    announce = '';
    // Set after the region is in the page, so it is read out.
    setTimeout(() => {
      const live = host.querySelector(':scope > .projects-view .projects-live');
      if (live) live.textContent = words;
    }, 50);
  }
  const title = document.getElementById('chat-title');
  if (title) title.textContent = VIEW_TITLE;
  const focused = focusProjectId ? host.querySelector('.project-row.is-focused') : null;
  if (scrollToFocus && focused) {
    scrollToFocus = false;
    listRestore = false;
    focused.scrollIntoView?.({ block: 'center' });
  } else if (listRestore && loaded) {
    listRestore = false;
    host.scrollTop = readListScroll(storage());
  } else {
    host.scrollTop = top;
  }
  if (loaded && !listRestore) listScroll = host.scrollTop;
}

// What has the focus in the list, to put it back after a paint: a row, its ⋮, the order button.
function focusOf(node) {
  if (!node?.closest?.('.projects-view')) return null;
  if (node.matches('[data-projects-order]')) return { part: 'order' };
  const row = node.closest('li.project-row[data-project-id]');
  if (!row) return null;
  return { id: row.dataset.projectId, part: node.matches('.project-row-menu') ? 'menu' : node === row ? 'row' : '' };
}

function focusAgain(host, keep) {
  let node = null;
  if (keep.part === 'order') node = host.querySelector('.projects-view [data-projects-order]');
  else if (keep.part) {
    const row = [...host.querySelectorAll('.projects-view li.project-row[data-project-id]')].find((item) => item.dataset.projectId === keep.id);
    node = keep.part === 'menu' ? row?.querySelector('.project-row-menu') || row : row;
  }
  node?.focus?.({ preventScroll: true });
}

// ─── The list's order ───────────────────────────────────────────────────────

function holdList(on) {
  listHeld = on;
  if (on || !heldPaint) return;
  heldPaint = false;
  renderNow();
}

function noteSorted() {
  if (sortedNoted) return;
  sortedNoted = true;
  showTransientRelayNotice(SORTED_TEXT, 4000);
}

const rowsOfList = (list) => [...(list?.querySelectorAll(':scope > li.project-row[data-project-id]') || [])];

// `id` of section `relayId` (its order key) lands on `target`'s `edge`; `shown`:
// the ids on screen when the move began. Kept in this browser, painted, announced.
function moveProject({ relayId, id, target, edge, shown, name = '', part = '' }) {
  const next = projectMoveOrder(order.sections[relayId]?.ids || [], shown, id, target, edge);
  if (!next) return false;
  order = writeProjectOrder(storage(), { ...order, sections: { ...order.sections, [relayId]: { ids: next, at: Date.now() } } });
  const visible = new Set(shown);
  const place = next.filter((item) => visible.has(item)).indexOf(id) + 1;
  announce = t('projects.row.moved', 'Moved “{name}” to position {place} of {count}', { name: name || id, place, count: shown.length });
  if (part) refocus = { id, part };
  renderNow();
  return true;
}

function moveRow(row, step, part) {
  const list = row?.parentElement;
  if (!list?.matches('ul.projects-list[data-project-drag]')) return;
  if (list.dataset.projectDrag !== 'on') {
    noteSorted();
    return;
  }
  const shown = rowsOfList(list).map((item) => item.dataset.projectId);
  const to = projectMoveStep(shown, row.dataset.projectId, step);
  if (!to) return;
  moveProject({ relayId: list.dataset.relayId || '', id: row.dataset.projectId, ...to, shown, name: rowName(row), part });
}

const rowName = (row) => row.querySelector('.project-name')?.textContent || '';

// ⋮: Move to top, up, down, to the bottom; those that cannot apply are left out.
function openRowMenu(button, part) {
  const row = button.closest('li.project-row[data-project-id]');
  const list = row?.parentElement;
  if (!row || !list) return;
  const shown = rowsOfList(list).map((item) => item.dataset.projectId);
  const items = MOVE_ITEMS
    .filter(([step]) => projectMoveStep(shown, row.dataset.projectId, step))
    .map(([step, label]) => ({ id: `project-move-${step}`, label, onSelect: () => moveRow(row, step, part) }));
  if (!items.length) return;
  const rect = button.getBoundingClientRect();
  openContextMenu(rect.left, rect.bottom, items, { label: t('projects.row.moveNamed', 'Move {name}', { name: rowName(row) }), onEscape: () => button.focus?.() });
}

function setOrderMode(mode) {
  order = writeProjectOrder(storage(), { ...order, mode });
  refocus = { part: 'order' };
  renderNow();
}

// A project of this relay, or of a paired relay whose page opens here.
function openRow(row) {
  void showProjectPage(row.dataset.projectId, { relayId: row.dataset.openRelayId || '', relayName: row.dataset.openRelayName || '' });
}

// A scroll of the transcript's place: the position of the page or list shown.
function noteScroll() {
  const host = document.getElementById('messages');
  if (!active || !host) return;
  if (pageScroll) {
    if (host.querySelector(':scope > .project-page')?.dataset.projectId === pageScroll.projectId) pageScroll.top = host.scrollTop;
  } else if (listScroll !== null && loaded && !isProjectPageOpen() && host.querySelector(':scope > .projects-view')) {
    listScroll = host.scrollTop;
  }
}

function keepScroll() {
  noteScroll();
  if (pageScroll) writePageScroll(storage(), pageScroll.relayId, pageScroll.projectId, pageScroll.top);
  if (listScroll !== null) writeListScroll(storage(), listScroll);
}

// Once the page has painted with its answer: where it was left in this
// browser, unless a slice of it was asked for (scrollToProjectSlice).
function restorePageScroll(id, result, slice) {
  const answer = result?.ok ? result.response : null;
  const host = document.getElementById('messages');
  if (!active || !host || openProjectPageId() !== id || !answer?.project) return;
  const relayId = String(answer.relay?.id || '');
  const projectId = String(answer.project.id || '') || id;
  // Opened by its key: the position kept under the key goes to its id.
  movePageScroll(storage(), relayId, id, projectId);
  if (host.querySelector(':scope > .project-page')?.dataset.projectId !== projectId) return;
  if (!slice) host.scrollTop = readPageScroll(storage(), relayId, projectId);
  pageScroll = { relayId, projectId, top: host.scrollTop };
}

/** A slice asked for (the Inbox's), once its page shows it: its row in view, over the kept position. */
export function scrollToProjectSlice(sliceId) {
  const id = String(sliceId || '').trim();
  const rows = active && id ? document.querySelectorAll('#messages > .project-page .project-slice[data-slice-id]') : [];
  const row = [...rows].find((node) => node.dataset.sliceId === id);
  if (!row) return false;
  row.scrollIntoView?.({ block: 'center' });
  noteScroll();
  return true;
}

function setSelfRelay(next) {
  selfRelay = next;
  lines = groupProjectLines(next);
  decorateGroupProjectLines(document.getElementById('conv-list'));
}

async function loadProjects() {
  const full = active && !isProjectPageOpen();
  const params = new URLSearchParams();
  if (!full) params.set('scope', 'self');
  else if (showArchived) params.set('archived', '1');
  const query = params.toString();
  let refusal = '';
  const response = await apiFetch(`/api/projects${query ? `?${query}` : ''}`, {
    onErrorResponse: async (res) => {
      try {
        refusal = String((await res.json())?.error || '');
      } catch {}
      refusal ||= `HTTP ${res.status}`;
    },
  });
  if (response && Array.isArray(response.relays)) {
    if (full) {
      relays = response.relays;
      attachRelays = response.relays;
      loaded = true;
      failed = '';
    }
    const self = selfRelayOf(response.relays);
    if (self) setSelfRelay(self);
  } else if (full && !loaded) {
    failed = readableServerError(refusal) || t('projects.list.noAnswer', 'no answer from this relay');
  }
  renderNow();
  return response;
}

// One load at a time; a change while one runs brings one more after it.
const refreshCoalesced = createCoalescedRefresh(loadProjects);

/** Loads the projects: the view's list while it is open, else the sidebar's. */
export function refreshProjects() {
  if (IS_SHARED_VIEW) return Promise.resolve(null);
  return refreshCoalesced();
}

/** Socket (projects_changed): a project of this relay changed (`detail.projectId`). */
export function noteProjectsChanged(detail) {
  noteProjectPageChanged(detail);
  if (changeTimer) clearTimeout(changeTimer);
  changeTimer = setTimeout(() => {
    changeTimer = null;
    void refreshProjects();
  }, CHANGE_DEBOUNCE_MS);
}

export function leaveProjectsView() {
  if (!active) return false;
  keepScroll();
  pageScroll = null;
  listScroll = null;
  listRestore = false;
  active = false;
  closeProjectPage();
  document.body.classList.remove('projects-view-active', 'project-page-open');
  document.getElementById('input-area')?.removeAttribute('hidden');
  document.getElementById('pending-question-banner')?.removeAttribute('hidden');
  syncButton();
  window.renderConvList?.();
  return true;
}

async function showNothingOpen() {
  const { clearOpenConversation } = await import('./journal-view.js');
  clearOpenConversation({ history: false });
}

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// A project's page in the list's place; Back shows the list at its row.
// `remembered`: opened as the project open last ({ relayId, projectId });
// `slice`: a slice of it asked for, which takes the kept position's place;
// `relayId` (and its `relayName`): a paired relay's project, its page read from there.
function showProjectPage(id, { remembered = null, slice = '', relayId = '', relayName = '' } = {}) {
  keepScroll();
  pageScroll = null;
  listScroll = null;
  listRestore = false;
  focusProjectId = id;
  scrollToFocus = true;
  const host = document.getElementById('messages');
  if (host) host.scrollTop = 0;
  return openProjectPage(id, { repaint: renderNow, relayId, relayName }).then((result) => {
    keepLastProject(id, result, remembered);
    restorePageScroll(id, result, slice);
    return result;
  });
}

// A page that loaded is the one Projects opens at next time. One that is not
// here for good (gone, archived, moved, another relay's) is forgotten; one
// without an answer (network, timeout, 5xx, offline) stays kept for the next
// open. Opened from memory, the list shows instead, without a note.
function keepLastProject(id, result, remembered) {
  if (!active || openProjectPageId() !== id) return;
  const answer = result?.ok ? result.response : null;
  // A paired relay's page names its home.
  const remote = !!answer?.homeRelayId;
  const relayId = String((remote ? answer.homeRelayId : answer?.relay?.id) || '');
  const archived = answer?.project?.archived === true || answer?.readOnlyReason === 'archived';
  const fits = !!answer?.project && !archived && (!remembered || remembered.relayId === relayId);
  // Its id, not what it was opened by (a link may name its key, which can change).
  if (fits) return writeLastProject(storage(), relayId, String(answer.project.id || id), Date.now(), { remote });
  if (answer?.project || isProjectGone(result)) forgetLastProject(storage());
  if (remembered && closeProjectPage()) {
    listRestore = true;
    showList();
  }
}

// The list again; Projects opens at it next time.
function backToList() {
  keepScroll();
  if (!closeProjectPage()) return;
  pageScroll = null;
  forgetLastProject(storage());
  showList();
}

function showList() {
  renderNow();
  void refreshProjects();
}

/** Back on a project's page: the list, at its row; the view stays open. */
export function closeProjectPageView() {
  if (active) backToList();
}

/**
 * Opens the Projects view, or leaves it for the conversation it was opened
 * from (else `returnTo`, the session history stands on). `focus` (a project
 * id, from a group's line) opens that project's page, and keeps the view open;
 * the page's first load is what it resolves to then. Without it, the view
 * opens at the project whose page was open last in this browser, if any.
 * A page opens where it was left in this browser, the list too; `slice` (a
 * slice of `focus` asked for) opens the page without it, for that slice.
 * `relay` (a paired relay's id): `focus` is that relay's project, read from there.
 */
export async function toggleProjectsView({ returnTo = '', focus = '', slice = '', relay = '', relayName = '' } = {}) {
  const focusId = String(focus || '').trim();
  const focusRelay = focusId ? String(relay || '').trim() : '';
  // Open but painted over by something else: one tap shows it again, as from closed.
  let cameFrom = '';
  if (active && !viewShown()) {
    cameFrom = previousConversationId;
    leaveProjectsView();
  }
  if (active && focusId) {
    document.getElementById('sidebar')?.classList.remove('open');
    document.getElementById('sidebar-overlay')?.classList.remove('visible');
    const same = openProjectPageId() === focusId && openProjectPageRelayId() === focusRelay;
    return same ? null : showProjectPage(focusId, { slice, relayId: focusRelay, relayName });
  }
  if (active) {
    const restoreId = previousConversationId || String(returnTo || '').trim();
    previousConversationId = '';
    // Opened with the view still up: openConversation leaves it itself
    // (leaveViewsForTranscript), before its first await, and so draws the
    // transcript afresh, where the list would stay if the view were left
    // first. Left here too, before the wait: no-op then, and with no opener
    // the leave; after it, the view may have been opened again.
    const opening = restoreId ? window.openConversation?.(restoreId, { restoreScroll: true }) : null;
    leaveProjectsView();
    await opening;
    if (!restoreId) await showNothingOpen();
    return;
  }
  addStyle();
  previousConversationId = String(currentConvId || '').trim() || cameFrom;
  active = true;
  order = readProjectOrder(storage());
  sortedNoted = false;
  // No project asked for: the one open last in this browser, if any.
  const remembered = focusId ? null : readLastProject(storage());
  const pageId = focusId || remembered?.projectId || '';
  focusProjectId = pageId;
  scrollToFocus = !!pageId;
  setCurrentConv(null);
  window.renderConvList?.();
  if (previousConversationId) localStorage.setItem('copilot_last_conv', previousConversationId);
  document.body.classList.add('projects-view-active');
  document.getElementById('pending-question-banner')?.setAttribute('hidden', '');
  document.getElementById('input-area')?.setAttribute('hidden', '');
  for (const id of ['chat-title-cwd', 'chat-title-session-usage']) {
    const node = document.getElementById(id);
    if (node) {
      node.textContent = '';
      node.hidden = true;
    }
  }
  syncButton();
  const host = document.getElementById('messages');
  if (host) host.scrollTop = 0;
  listRestore = !pageId;
  const pageRelay = focusId ? { relayId: focusRelay, relayName } : { relayId: remembered?.remote ? remembered.relayId : '' };
  const opening = pageId ? showProjectPage(pageId, { remembered, slice: focusId ? slice : '', ...pageRelay }) : null;
  renderNow();
  document.getElementById('sidebar')?.classList.remove('open');
  document.getElementById('sidebar-overlay')?.classList.remove('visible');
  await refreshProjects();
  return opening;
}

/**
 * Boot, last: `?project=<id>` opens Projects at that project's page, the
 * session open by then the one it goes back to. The parameter leaves the
 * address first; a project this relay does not hold shows the list, with a note.
 */
export async function openProjectFromAddress({ location = window.location, history = window.history } = {}) {
  const { projectId, relayId = '', cleanedPath } = readProjectDeepLink(location?.href);
  if (cleanedPath !== null) history?.replaceState?.(history?.state ?? null, document.title, cleanedPath);
  if (!projectId || IS_SHARED_VIEW || !window.toggleProjectsView) return false;
  const result = await window.toggleProjectsView({ focus: projectId, relay: relayId });
  const note = NOT_HERE[result?.code];
  if (note && active && openProjectPageId() === projectId) {
    backToList();
    showTransientRelayNotice(note, 6000);
  }
  return true;
}

/** Back, Escape and the other closers: leave it if it is open. */
export function closeProjectsView({ returnTo = '' } = {}) {
  if (active) void toggleProjectsView({ returnTo });
}

// ─── The sidebar ─────────────────────────────────────────────────────────────

function openFromLine(event) {
  const link = event.target instanceof Element ? event.target.closest('.conv-project-line') : null;
  if (!link) return;
  // Before the row's own click (it opens the session or folds the group).
  event.preventDefault();
  event.stopPropagation();
  // A paired relay's project: its page read from there; none while that relay is no longer paired.
  const relay = link.dataset.homeRelayId || '';
  if (relay && link.classList.contains('is-greyed')) {
    showTransientRelayNotice(t('projects.line.unpaired', 'The relay of that project is no longer paired with this one; its page cannot be opened here.'), 6000);
    return;
  }
  void window.toggleProjectsView?.({ focus: link.dataset.projectId || '', ...(relay ? { relay, relayName: link.dataset.homeName || '' } : {}) });
}

/**
 * The project line under each group head of this relay that has a project
 * attached (the first one attached, "+n" for the others). Run after every
 * paint of the list; a head whose line is already right keeps it.
 */
export function decorateGroupProjectLines(list) {
  if (!list?.querySelectorAll) return;
  if (list.dataset.projectLinesBound !== '1') {
    list.dataset.projectLinesBound = '1';
    list.addEventListener('click', openFromLine, true);
  }
  for (const head of list.querySelectorAll('.conv-group-head[data-group-id]')) {
    const entry = lines.get(head.dataset.groupId);
    const existing = [...head.children].find((child) => child.classList.contains('conv-project-line'));
    if (!entry) {
      existing?.remove();
      continue;
    }
    const node = renderGroupProjectLine(document, head.dataset.groupId, entry.line);
    if (existing?.isEqualNode(node)) continue;
    if (existing) existing.replaceWith(node);
    else head.append(node);
  }
}

function menuName(name) {
  return name.length > MENU_NAME_MAX ? `${name.slice(0, MENU_NAME_MAX - 1)}…` : name;
}

async function changeGroup(method, url, body, failureText) {
  let refusal = '';
  const response = await apiFetch(url, {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
    onErrorResponse: async (res) => {
      try {
        refusal = String((await res.json())?.error || '');
      } catch {}
    },
  });
  if (!response) showTransientRelayNotice(readableServerError(refusal) || failureText, 6000);
  await refreshProjects();
  return response;
}

// A paired relay's project: its owner op there, through this relay (the page's route).
function remoteWrite(relayId, projectId) {
  return `/api/projects/remote/${encodeURIComponent(relayId)}/${encodeURIComponent(projectId)}/write`;
}

// `relayId`: the project is that paired relay's; the group is this relay's either way.
function attachGroup(projectId, groupId, relayId = '') {
  if (relayId) {
    const body = { op: 'group.attach', params: {}, body: { groupId, relayId: selfRelay?.relayId || '' } };
    return changeGroup('POST', remoteWrite(relayId, projectId), body, ATTACH_FAILED);
  }
  return changeGroup('POST', `/api/projects/${encodeURIComponent(projectId)}/groups`, { groupId }, ATTACH_FAILED);
}

function detachGroup(projectId, groupId, relayId = '') {
  if (relayId) {
    const body = { op: 'group.detach', params: { groupId, relayId: selfRelay?.relayId || '' }, body: {} };
    return changeGroup('POST', remoteWrite(relayId, projectId), body, DETACH_FAILED);
  }
  return changeGroup('DELETE', `/api/projects/${encodeURIComponent(projectId)}/groups/${encodeURIComponent(groupId)}`, null, DETACH_FAILED);
}

function fillAttachList(list, groupId) {
  list.replaceChildren();
  for (const choice of attachChoices(selfRelay, groupId, attachRelays)) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chat-title-action-btn projects-attach-choice';
    button.dataset.projectId = choice.id;
    if (choice.relayId) button.dataset.relayId = choice.relayId;
    button.textContent = choice.relayId
      ? t('projects.group.choiceOn', '{name} · on {relay} · {state}', { name: menuName(choice.name), relay: choice.relayName, state: choice.stateText })
      : `${menuName(choice.name)} · ${choice.stateText}`;
    button.addEventListener('click', (event) => {
      event.preventDefault();
      closeSummaryModal();
      void attachGroup(choice.id, groupId, choice.relayId || '');
    }, { once: true });
    item.append(button);
    list.append(item);
  }
}

/**
 * The picker of the projects a group can be attached to: this relay's, and
 * a paired relay's that lets this relay attach (from the last full list;
 * the paired relays are asked again while it is open, and it fills in).
 */
export function openAttachPicker(groupId) {
  openSummaryModal({
    title: t('projects.group.attachTitle', 'Attach to project'),
    subtitle: t('projects.group.attachSubtitle', 'Its progress shows under the group\'s name.'),
    kind: ATTACH_KIND,
    bodyHtml: '<ul class="projects-attach-list"></ul>',
  });
  setSummaryModalLeaveHandler(ATTACH_KIND, () => {});
  const list = document.querySelector('#summary-modal-body .projects-attach-list');
  if (!list) return;
  addStyle();
  fillAttachList(list, groupId);
  list.querySelector('button')?.focus?.();
  void apiFetch('/api/projects').then((response) => {
    if (!Array.isArray(response?.relays)) return;
    attachRelays = response.relays;
    if (list.isConnected) fillAttachList(list, groupId);
  });
}

/**
 * The group menu's project items: "Attach to project…" while a project of
 * this relay (or of a paired relay in the last full list) can take the
 * group, "Detach from …" for each attached one that can be reached (not a
 * paired relay's that is no longer paired). None while there is none: the
 * menu stays as it was.
 */
export function projectGroupMenuItems(groupId) {
  const id = String(groupId || '').trim();
  if (!id || !selfRelay || IS_SHARED_VIEW) return [];
  const attached = (lines.get(id)?.projects || []).filter((project) => !project.greyed);
  const choices = attachChoices(selfRelay, id, attachRelays);
  return [
    ...(choices.length ? [{ id: 'project-attach', label: t('projects.group.attach', 'Attach to project…'), onSelect: () => openAttachPicker(id) }] : []),
    ...attached.map((project) => ({
      id: `project-detach-${project.id}`,
      label: project.remote
        ? t('projects.group.detachRemote', 'Detach from {name} ({relay})', { name: menuName(project.name), relay: menuName(project.homeName || t('projects.group.pairedRelay', 'paired relay')) })
        : t('projects.group.detach', 'Detach from {name}', { name: menuName(project.name) }),
      onSelect: () => { void detachGroup(project.id, id, project.remote ? project.homeRelayId : ''); },
    })),
  ];
}

// ─── Boot ────────────────────────────────────────────────────────────────────

function bindHost() {
  const host = document.getElementById('messages');
  if (hostBound || !host) return;
  hostBound = true;
  bindProjectPageHost(host, { back: backToList });
  host.addEventListener('scroll', noteScroll, { passive: true });
  // A project of this relay, or of a paired relay whose page opens here: a
  // tap anywhere on its row opens its page, but not on a control of the row,
  // nor at the end of selecting text in it.
  host.addEventListener('click', (event) => {
    const onList = active && !isProjectPageOpen() && event.target instanceof Element;
    const row = onList ? event.target.closest('.project-row:not(.is-read-only)') : null;
    const id = row?.dataset.projectId || '';
    if (!id || !row.closest('.projects-view')) return;
    if (event.target.closest('a, button, input, label, select, textarea, summary')) return;
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed && row.contains(selection.anchorNode)) return;
    event.preventDefault();
    openRow(row);
  });
  host.addEventListener('click', (event) => {
    const onList = active && !isProjectPageOpen() && event.target instanceof Element;
    const toggle = onList ? event.target.closest('[data-projects-order]') : null;
    if (toggle?.closest('.projects-view')) {
      event.preventDefault();
      setOrderMode(nextOrderMode(order.mode));
      return;
    }
    const menu = onList ? event.target.closest('.project-row-menu') : null;
    if (menu?.closest('.projects-view')) {
      event.preventDefault();
      openRowMenu(menu, 'menu');
    }
  });
  // A focused row: Enter opens it as a tap does, Alt+↑/↓ moves it, Shift+F10
  // or the menu key opens its ⋮.
  host.addEventListener('keydown', (event) => {
    const row = active && !isProjectPageOpen() && event.target instanceof Element && event.target.matches('li.project-row[data-project-id]') ? event.target : null;
    if (!row?.closest('.projects-view')) return;
    if (event.key === 'Enter' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (row.classList.contains('is-read-only')) return;
      event.preventDefault();
      openRow(row);
    } else if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      moveRow(row, event.key === 'ArrowUp' ? 'up' : 'down', 'row');
    } else if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
      const menu = row.querySelector('.project-row-menu');
      if (!menu) return;
      event.preventDefault();
      openRowMenu(menu, 'row');
    }
  });
  // A row of the list drags (manual order); the page's own binding drags slices and milestones.
  bindProjectPageDrag(host, {
    kinds: ['project'],
    onHold: holdList,
    onDrop: (drop) => {
      const row = [...host.querySelectorAll('.projects-view li.project-row[data-project-id]')].find((item) => item.dataset.projectId === drop.id);
      moveProject({ ...drop, name: row ? rowName(row) : '' });
    },
    onRefused: noteSorted,
  });
  host.addEventListener('click', (event) => {
    const button = active && event.target instanceof Element ? event.target.closest('[data-project-import]') : null;
    if (!button || !button.closest('.projects-view')) return;
    event.preventDefault();
    void openProjectImport();
  });
  host.addEventListener('change', (event) => {
    const box = event.target;
    if (!active || !(box instanceof Element) || !box.matches('[data-projects-archived]')) return;
    showArchived = box.checked === true;
    void refreshProjects();
  });
}

/** Boot: the sidebar's lines, and the paired relays every minute while the view is open. */
export function startProjects() {
  if (started || IS_SHARED_VIEW) return;
  started = true;
  addStyle();
  bindHost();
  syncButton();
  // The button follows what fills the transcript's place, whoever drew it.
  const messages = document.getElementById('messages');
  if (messages && typeof MutationObserver === 'function') new MutationObserver(syncButton).observe(messages, { childList: true });
  void refreshProjects();
  // Back online (socket-handlers.js): an open project's page reads what it missed, in place.
  window.addEventListener?.('oar:relay-connected', () => { if (active) noteProjectPageCards(); });
  // A reload or the app closed: the position survives it.
  window.addEventListener?.('pagehide', () => { if (active) keepScroll(); });
  // Another tab changed the order: this one shows it on its next paint.
  window.addEventListener?.('storage', (event) => {
    if (event.key !== PROJECT_ORDER_KEY && event.key !== null) return;
    order = readProjectOrder(storage());
    if (active && !isProjectPageOpen()) renderNow();
  });
  document.addEventListener?.('visibilitychange', () => { if (active && document.visibilityState === 'hidden') keepScroll(); });
  refreshTimer = setInterval(() => { if (active && !isProjectPageOpen()) void refreshProjects(); }, REFRESH_MS);
  refreshTimer?.unref?.();
}

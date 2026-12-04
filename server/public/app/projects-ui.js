// The Projects view in the page, the project line under a group's head in
// the sidebar, and the group menu's "Attach to project…" and "Detach".
// projects-view.mjs builds the DOM; this module loads, keeps and changes.
//
// The view lists GET /api/projects (this relay's projects, then each paired
// relay's) in the transcript's place, like the Inbox. The sidebar reads this
// relay's projects only (`?scope=self`, no paired relay is asked): once at
// boot, and again on every `projects_changed` of the socket. A paired relay's
// projects are read-only here, with "Open there". A project's name, or a
// group's project line, opens the project's page (project-page-ui.js) in the
// list's place; while it is open, the list's reloads read this relay only.

import { apiFetch, readableServerError } from './api-client.js';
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
import {
  attachChoices,
  groupProjectLines,
  PROJECTS_CSS,
  renderGroupProjectLine,
  renderProjects,
  selfRelayOf,
} from './projects-view.mjs';
import {
  bindProjectPageHost,
  closeProjectPage,
  isProjectPageOpen,
  noteProjectPageCards,
  noteProjectPageChanged,
  openProjectPage,
  openProjectPageId,
  renderProjectPageInto,
} from './project-page-ui.js';

export { noteProjectPageCards };

const REFRESH_MS = 60_000;
const CHANGE_DEBOUNCE_MS = 400;
const MENU_NAME_MAX = 60;
const ATTACH_KIND = 'project-attach';

let active = false;
let previousConversationId = '';
let relays = [];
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

export function isProjectsViewActive() {
  return active;
}

function syncButton() {
  document.getElementById('projects-btn')?.setAttribute('aria-pressed', active ? 'true' : 'false');
}

function addStyle() {
  if (document.getElementById('projects-style')) return;
  const style = document.createElement('style');
  style.id = 'projects-style';
  style.textContent = PROJECTS_CSS;
  document.head.append(style);
}

function renderNow() {
  if (!active) return;
  const host = document.getElementById('messages');
  if (!host) return;
  const top = host.scrollTop;
  if (isProjectPageOpen()) {
    renderProjectPageInto(host);
    const title = document.getElementById('chat-title');
    if (title) title.textContent = 'Projects';
    host.scrollTop = top;
    return;
  }
  host.replaceChildren(renderProjects(document, { relays, loading: !loaded && !failed, failed, showArchived, focusProjectId }));
  const title = document.getElementById('chat-title');
  if (title) title.textContent = 'Projects';
  const focused = focusProjectId ? host.querySelector('.project-row.is-focused') : null;
  if (scrollToFocus && focused) {
    scrollToFocus = false;
    focused.scrollIntoView?.({ block: 'center' });
  } else {
    host.scrollTop = top;
  }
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
      loaded = true;
      failed = '';
    }
    const self = selfRelayOf(response.relays);
    if (self) setSelfRelay(self);
  } else if (full && !loaded) {
    failed = readableServerError(refusal) || 'no answer from this relay';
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
  active = false;
  closeProjectPage();
  document.body.classList.remove('projects-view-active');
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

// A project's page in the list's place; Back shows the list at its row.
function showProjectPage(id) {
  focusProjectId = id;
  scrollToFocus = true;
  const host = document.getElementById('messages');
  if (host) host.scrollTop = 0;
  return openProjectPage(id, { repaint: renderNow });
}

function backToList() {
  if (!closeProjectPage()) return;
  renderNow();
  void refreshProjects();
}

/**
 * Opens the Projects view, or leaves it for the conversation it was opened
 * from (else `returnTo`, the session history stands on). `focus` (a project
 * id, from a group's line) opens that project's page, and keeps the view open.
 */
export async function toggleProjectsView({ returnTo = '', focus = '' } = {}) {
  const focusId = String(focus || '').trim();
  if (active && focusId) {
    document.getElementById('sidebar')?.classList.remove('open');
    document.getElementById('sidebar-overlay')?.classList.remove('visible');
    if (openProjectPageId() !== focusId) await showProjectPage(focusId);
    return;
  }
  if (active) {
    leaveProjectsView();
    const restoreId = previousConversationId || String(returnTo || '').trim();
    previousConversationId = '';
    if (restoreId) await window.openConversation?.(restoreId, { restoreScroll: true });
    else await showNothingOpen();
    return;
  }
  addStyle();
  previousConversationId = String(currentConvId || '').trim();
  active = true;
  focusProjectId = focusId;
  scrollToFocus = !!focusId;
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
  if (focusId) void showProjectPage(focusId);
  renderNow();
  document.getElementById('sidebar')?.classList.remove('open');
  document.getElementById('sidebar-overlay')?.classList.remove('visible');
  await refreshProjects();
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
  void window.toggleProjectsView?.({ focus: link.dataset.projectId || '' });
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

function attachGroup(projectId, groupId) {
  return changeGroup('POST', `/api/projects/${encodeURIComponent(projectId)}/groups`, { groupId }, 'The group could not be attached.');
}

function detachGroup(projectId, groupId) {
  return changeGroup('DELETE', `/api/projects/${encodeURIComponent(projectId)}/groups/${encodeURIComponent(groupId)}`, null, 'The group could not be detached.');
}

/** The picker of the projects a group can be attached to (this relay's). */
export function openAttachPicker(groupId) {
  const choices = attachChoices(selfRelay, groupId);
  openSummaryModal({
    title: 'Attach to project',
    subtitle: 'Its progress shows under the group\'s name.',
    kind: ATTACH_KIND,
    bodyHtml: '<ul class="projects-attach-list"></ul>',
  });
  setSummaryModalLeaveHandler(ATTACH_KIND, () => {});
  const list = document.querySelector('#summary-modal-body .projects-attach-list');
  if (!list) return;
  addStyle();
  for (const choice of choices) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'chat-title-action-btn projects-attach-choice';
    button.dataset.projectId = choice.id;
    button.textContent = `${menuName(choice.name)} · ${choice.stateText}`;
    button.addEventListener('click', (event) => {
      event.preventDefault();
      closeSummaryModal();
      void attachGroup(choice.id, groupId);
    }, { once: true });
    item.append(button);
    list.append(item);
  }
  list.querySelector('button')?.focus?.();
}

/**
 * The group menu's project items: "Attach to project…" while a project of
 * this relay can take the group, "Detach from …" for each attached one. None
 * while this relay has no project: the menu stays as it was.
 */
export function projectGroupMenuItems(groupId) {
  const id = String(groupId || '').trim();
  if (!id || !selfRelay || IS_SHARED_VIEW) return [];
  const attached = lines.get(id)?.projects || [];
  const choices = attachChoices(selfRelay, id);
  return [
    ...(choices.length ? [{ id: 'project-attach', label: 'Attach to project…', onSelect: () => openAttachPicker(id) }] : []),
    ...attached.map((project) => ({
      id: `project-detach-${project.id}`,
      label: `Detach from ${menuName(project.name)}`,
      onSelect: () => { void detachGroup(project.id, id); },
    })),
  ];
}

// ─── Boot ────────────────────────────────────────────────────────────────────

function bindHost() {
  const host = document.getElementById('messages');
  if (hostBound || !host) return;
  hostBound = true;
  bindProjectPageHost(host, { back: backToList });
  // A project of this relay: its name opens its page.
  host.addEventListener('click', (event) => {
    const name = active && !isProjectPageOpen() && event.target instanceof Element ? event.target.closest('.project-row:not(.is-read-only) .project-name') : null;
    const id = name?.closest('.project-row')?.dataset.projectId || '';
    if (!id || !name.closest('.projects-view')) return;
    event.preventDefault();
    void showProjectPage(id);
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
  void refreshProjects();
  refreshTimer = setInterval(() => { if (active && !isProjectPageOpen()) void refreshProjects(); }, REFRESH_MS);
  refreshTimer?.unref?.();
}

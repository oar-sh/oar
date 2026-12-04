// A project's page, in the Projects view's place: opened from a project's
// name in the list, or from a group's project line in the sidebar.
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
import { PROJECT_PAGE_CSS, readLastSeen, renderProjectPage, SINCE_VISIT_PAGES_MAX, writeLastSeen } from './project-page-view.mjs';
import { captureSettings, renderSettingsNode, restoreSettings, settingsAct } from './project-settings-ui.js';

const CHANGE_DEBOUNCE_MS = 400;
// Answers that mean the card is not what the page shows any more.
const VERIFY_STALE_CODES = new Set(['PROJECT_CONFLICT', 'PROJECT_ALREADY_DECIDED', 'PROJECT_MOVING', 'PROJECT_MOVED']);
// Answers that mean the project is not here, or not writable, any more.
const MOVE_CODES = new Set(['PROJECT_MOVING', 'PROJECT_MOVED']);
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

/**
 * Draws the page into `host` (the transcript); a reload keeps a note typed
 * into a Verify card, and the milestones opened or folded by hand.
 */
export function renderProjectPageInto(host) {
  const focused = captureDrafts(host);
  const folds = new Map([...host.querySelectorAll('.project-page .project-milestone-fold[data-milestone-id]')].map((fold) => [fold.dataset.milestoneId, fold.open]));
  const kept = captureSettings(host);
  host.replaceChildren(renderProjectPage(document, page, { lastSeen, failed, openThere, settings: renderSettingsNode }));
  restoreSettings(host, kept);
  for (const fold of host.querySelectorAll('.project-milestone-fold[data-milestone-id]')) {
    if (folds.has(fold.dataset.milestoneId)) fold.open = folds.get(fold.dataset.milestoneId);
  }
  restoreDrafts(host, focused);
}

async function request(url, { method = 'GET', body = null } = {}) {
  let refusal = '';
  let code = '';
  let details = null;
  const response = await apiFetch(url, {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
    onErrorResponse: async (res) => {
      try {
        const answer = await res.json();
        refusal = String(answer?.error || '');
        code = String(answer?.code || '');
        details = answer?.details || null;
      } catch {}
      refusal ||= `HTTP ${res.status}`;
    },
  });
  return { ok: !!response, response, refusal, code, details };
}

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
  const result = await request(projectUrl(id, paired ? '?paired=1' : ''));
  if (id !== projectId) return null;
  if (result.ok && result.response?.project) {
    const answer = result.response;
    page = { ...answer, history: withOlder(answer.history, page) };
    failed = '';
    openThere = '';
    const relayId = String(answer.relay?.id || '');
    if (first) {
      lastSeen = readLastSeen(storage(), relayId, id);
      // Back to the last visit, a few pages at most.
      for (let i = 0; lastSeen != null && i < SINCE_VISIT_PAGES_MAX; i += 1) {
        const history = page.history;
        if (!history?.more || !(history.before > lastSeen)) break;
        if (!(await loadOlder(id, history.before)).ok || id !== projectId) break;
      }
    }
    const newest = page.history?.entries?.at?.(-1)?.seq;
    if (newest) writeLastSeen(storage(), relayId, id, newest);
  } else if (!page || result.code) {
    page = null;
    failed = readableServerError(result.refusal) || 'no answer from this relay';
    openThere = String(result.details?.relay?.url || '');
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
  }
  paint();
  return reload({ paired: true });
}

export function closeProjectPage() {
  if (!projectId) return false;
  projectId = '';
  page = null;
  failed = '';
  openThere = '';
  lastSeen = null;
  if (changeTimer) clearTimeout(changeTimer);
  changeTimer = null;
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
  if (!projectId || (changed && changed !== projectId)) return;
  noteChange();
}

/** Socket (a card asked or answered): reloads an open page, from this relay only. */
export function noteProjectPageCards() {
  if (projectId) noteChange();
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

async function act(target, { back }) {
  // Still running from the first click.
  if (target.disabled) return null;
  const data = target.dataset;
  const action = data.pageAction || '';
  if (action === 'back') return back();
  if (action === 'refresh') return reload({ paired: true });
  if (action === 'open' || data.inboxAction === 'open') return data.sessionId ? window.openConversation?.(data.sessionId) : null;
  const card = target.closest('.inbox-item');
  const single = action === 'check-again' || action === 'older' || action.startsWith('settings-');
  const buttons = single ? [target] : [...(card?.querySelectorAll('button') || [target])];
  for (const node of buttons) node.disabled = true;
  try {
    if (action === 'check-again') await checkAgain(data);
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

/** The page's buttons inside `host` (the transcript); `back()` shows the list again. */
export function bindProjectPageHost(host, { back = () => {} } = {}) {
  if (hostBound || !host) return;
  hostBound = true;
  host.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-page-action], [data-inbox-action="verify"], [data-inbox-action="reject"], [data-inbox-action="open"]') : null;
    if (!target || !target.closest('.project-page')) return;
    event.preventDefault();
    void act(target, { back });
  });
}

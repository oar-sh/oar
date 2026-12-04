// The Inbox in the page: the sidebar's "Inbox" button with its count and
// the view it opens in place of a transcript (like Status). A session's own
// questions that don't block are in its 📓 (questions-panel-ui.js), which
// answers through here. inbox-view.mjs builds the DOM; this module loads,
// keeps and answers.
//
// The list comes from GET /api/inbox (this relay and every paired relay that
// answers), again on every change of a question here (socket), of a session
// group here (its names and members), and every minute for the paired relays. Answering here is answering the card in its
// session, through the question routes. A paired relay's asks and cards are
// answered on that relay, by its person: they show read-only with "Open
// there". Only while the relay says its pairing carries answers
// (`pairedAnswers`, PAIRED_ASKS_ANSWER_OVER_PAIRING) is a paired relay's ask
// answered through this relay (POST /api/inbox/relays/:id/asks/:ask/answer).
//
// A paired relay whose page takes `?answer=` (answerLink) gets option buttons
// on its asks, plain cards and approvals: a click opens that relay's page in
// a popup with the option preselected, where its person confirms (agent auth
// §13.2, 1a). The popup has no opener, so the Inbox reloads when this window
// is back in front.
//
// How it is shown (the filters, the Groups picker, folded cards and
// sections) is one view, kept in `oar_inbox_view` (inbox-view-state.mjs) and
// shared with the 📓 panel: Unanswered and the card folds apply there too.

import { apiFetch, answerRelayQuestion, dismissRemoteRelayRefusalNotice } from './api-client.js';
import { currentConvId, IS_SHARED_VIEW, setCurrentConv, showTransientRelayNotice } from './store.js';
import { isStatusViewActive, leaveStatusView } from './status-view.mjs';
import { actOnRelayBoard } from './relay-board-view.js';
import {
  captureInboxFolds,
  createCoalescedRefresh,
  inboxBadge,
  INBOX_FILTERS,
  INBOX_FOLD_SELECTOR,
  noteInboxFold,
  pruneInboxFolds,
  renderInbox,
  restoreInboxFolds,
} from './inbox-view.mjs';
import { captureListAnchor, inboxItemSection, INBOX_ITEM_SELECTOR, restoreListAnchor } from './inbox-scroll-anchor.mjs';
import {
  inboxItemKey,
  mergeInboxViewChange,
  normalizeInboxView,
  pruneInboxView,
  readInboxView,
  setItemsFolded,
  toggleInList,
  writeInboxView,
} from './inbox-view-state.mjs';

const REFRESH_MS = 60_000;
const CHANGE_DEBOUNCE_MS = 400;

let inboxActive = false;
let previousConversationId = '';
let relays = [];
let loaded = false;
// GET /api/inbox's `pairedAnswers`: whether a paired relay's asks are answered from here.
let pairedAnswers = false;
// The view (oar_inbox_view): who, Unanswered, This relay, the picked groups,
// the folds; and, not stored, `groupsOpen` while the Groups picker is open.
let filter = normalizeInboxView(null);
let refreshTimer = null;
// A popup to answer on a paired relay was opened: reload when back in front.
let answerThereOpen = false;
let answerThereBound = false;
let changeTimer = null;
let clickBound = false;
let started = false;
// Typed answers, kept across re-renders: `${relayId}:${itemId}` → text.
const drafts = new Map();
// The open folds (a card's Details, a plan card's plan), kept across
// re-renders the same way: every socket change and the minute's poll draw
// the cards anew, closed. Forgotten when the item leaves the list.
const openFolds = new Set();
// Where the Inbox was scrolled when it was last left; the next opening
// starts there (the first one at the top). The transcript's own scroll
// height is the transcript's, never the Inbox's.
let inboxScrollTop = 0;
// The 📓 panel's side (questions-panel-ui.js), handed in so the two modules
// do not import each other: an ask the answer routes returned, "open" on an
// ask's session, and that open having run (or failed).
// `onViewChanged`: the view changed (a filter, a fold), the panel draws anew.
let askHooks = { onAskUpdated: null, onOpenAsk: null, onOpenSettled: null, onViewChanged: null };

export function setInboxAskHooks(hooks = {}) {
  askHooks = { ...askHooks, ...hooks };
}

function readFilter() {
  try {
    return readInboxView(localStorage);
  } catch {
    return normalizeInboxView(null);
  }
}

/** The view the Inbox and 📓 are shown with (a copy). */
export function getInboxView() {
  return normalizeInboxView(filter);
}

/** Whether the card of `itemId` on `relayId` is folded to one line. */
export function isInboxItemFolded(relayId, itemId) {
  return filter.foldedItems.includes(inboxItemKey(relayId, itemId));
}

// Stored as a change on what storage holds now: another tab's folds and
// filters stay, only what changed here is written over them.
function saveView(next) {
  let stored = filter;
  try { stored = readInboxView(localStorage); } catch {}
  filter = { ...mergeInboxViewChange(stored, filter, next), groupsOpen: next.groupsOpen === true };
  try { writeInboxView(localStorage, filter); } catch {}
}

/**
 * The view changed: the Inbox and 📓 are drawn anew, and the control that
 * was used keeps the focus (it is a new node now; `data-focus-key` finds it).
 */
function viewChanged(target) {
  const focusKey = target?.dataset?.focusKey || '';
  const hadFocus = !!target && document.activeElement === target;
  renderInboxNow();
  try { askHooks.onViewChanged?.(); } catch {}
  if (!focusKey || !hadFocus) return;
  const again = [...document.querySelectorAll('[data-focus-key]')].find((node) => node.dataset.focusKey === focusKey);
  again?.focus?.({ preventScroll: true });
}

// The cards a ➖ acts on: those drawn where it sits (the Inbox, or 📓).
function cardsInView(target) {
  const root = target.closest('.inbox-view, .questions-panel');
  return [...(root?.querySelectorAll('.inbox-item[data-item-id]') || [])];
}

function cardKey(card) {
  return inboxItemKey(card?.dataset.relayId, card?.dataset.itemId);
}

/** A filter chip, ➖, a chevron: the view's next state, or null for another click. */
function nextView(target) {
  const action = target.dataset.inboxView;
  if (action === 'unanswered') return { ...filter, unanswered: !filter.unanswered };
  if (action === 'this-relay') return { ...filter, thisRelay: !filter.thisRelay };
  if (action === 'fold-section') {
    const key = String(target.dataset.sectionKey || '');
    return key ? { ...filter, foldedSections: toggleInList(filter.foldedSections, key) } : null;
  }
  if (action === 'fold-item' || action === 'unfold-item') {
    const card = target.closest('.inbox-item');
    return card ? setItemsFolded(filter, [cardKey(card)], action === 'fold-item') : null;
  }
  if (action === 'fold-all') {
    const cards = cardsInView(target);
    const unfold = cards.length > 0 && cards.every((card) => card.classList.contains('is-folded'));
    return setItemsFolded(filter, cards.map(cardKey), !unfold);
  }
  return null;
}

/** A Groups checkbox ticked or unticked: the list narrows to the ticked groups. */
function pickGroup(box) {
  const key = String(box.dataset.inboxGroupKey || '');
  if (!key) return;
  saveView({ ...filter, groups: toggleInList(filter.groups, key, box.checked) });
  viewChanged(box);
}

export function isInboxViewActive() {
  return inboxActive;
}

/**
 * The sidebar button's count: everything pending, here and on paired relays;
 * while an urgent ask waits, the urgent count in red.
 */
function syncInboxBadge() {
  const { text, urgent, pending: count, urgentCount } = inboxBadge(relays);
  const badge = document.getElementById('inbox-count');
  const buttonEl = document.getElementById('inbox-btn');
  if (badge) {
    badge.textContent = text;
    badge.classList.toggle('is-urgent', urgent);
  }
  if (buttonEl) {
    buttonEl.classList.toggle('has-pending', count > 0);
    const label = urgent
      ? `Inbox, ${urgentCount} urgent of ${count} waiting`
      : (count ? `Inbox, ${count} question${count === 1 ? '' : 's'} waiting` : 'Inbox');
    buttonEl.setAttribute('aria-label', label);
    buttonEl.setAttribute('aria-pressed', inboxActive ? 'true' : 'false');
  }
}

function draftKey(node) {
  const card = node?.closest?.('.inbox-item');
  return card ? `${card.dataset.relayId || 'self'}:${card.dataset.itemId || ''}` : '';
}

export function captureDrafts(host) {
  // Only fields typed into: the same ask can be drawn twice (its session's
  // card and the 📓 panel), and the untouched copy must not wipe the draft.
  for (const field of host.querySelectorAll('.inbox-answer-text')) {
    const key = draftKey(field);
    if (key && field.dataset.draftTouched === '1') drafts.set(key, field.value);
  }
  const active = document.activeElement;
  return active?.classList?.contains('inbox-answer-text') && host.contains(active) ? draftKey(active) : '';
}

export function restoreDrafts(host, focusedKey) {
  for (const field of host.querySelectorAll('.inbox-answer-text')) {
    const key = draftKey(field);
    if (drafts.has(key)) field.value = drafts.get(key);
    if (key && key === focusedKey) field.focus({ preventScroll: true });
  }
}

/**
 * Draws the Inbox into the transcript's place. A re-render keeps the cards
 * the reader sees in place (inbox-scroll-anchor.mjs); the render that opens
 * the view (`opening`) takes the height the Inbox had when it was last left,
 * not the one the transcript showed.
 */
// A card's section for the anchor: its relay, pending or closed, and its
// session's group. A card whose session moved to another group went away
// from the reader; a group's sub-heading coming or going changes nothing.
function inboxCardSection(node) {
  return `${inboxItemSection(node)}\n${node?.dataset?.groupId || ''}`;
}

function renderInboxNow({ opening = false } = {}) {
  if (!inboxActive) return;
  const host = document.getElementById('messages');
  if (!host) return;
  const focused = captureDrafts(host);
  if (host.querySelector('.inbox-view')) captureInboxFolds(openFolds, host);
  const top = opening ? inboxScrollTop : host.scrollTop;
  // A refresh keeps the cards the reader sees where they were, not the pixels.
  const anchor = opening ? null : captureListAnchor(host, INBOX_ITEM_SELECTOR, { sectionOf: inboxCardSection });
  host.replaceChildren(renderInbox(document, { relays, filter, now: Date.now(), loading: !loaded, pairedAnswers }));
  restoreDrafts(host, focused);
  restoreInboxFolds(openFolds, host);
  host.scrollTop = top;
  restoreListAnchor(host, anchor);
  const title = document.getElementById('chat-title');
  if (title) {
    const { pending: count, urgentCount } = inboxBadge(relays);
    title.textContent = count ? `Inbox · ${urgentCount ? `${urgentCount} urgent · ` : ''}${count} waiting` : 'Inbox';
  }
}

/**
 * The sessions of this relay a card waits in, as the Inbox lists them: an
 * ask_user question, a Safety check, a plan card, a relay ask. The sidebar's
 * 🔥 filter keeps these rows (paired relays' cards are theirs).
 */
export function getInboxWaitingConversationIds() {
  const ids = new Set();
  for (const relay of relays) {
    if (relay?.self !== true) continue;
    for (const item of Array.isArray(relay.items) ? relay.items : []) {
      if (item?.status !== 'pending') continue;
      const id = String(item?.session?.id || '').trim();
      if (id) ids.add(id);
    }
  }
  return ids;
}

function waitingKey() {
  return [...getInboxWaitingConversationIds()].sort().join('|');
}

async function loadInbox() {
  const response = await apiFetch('/api/inbox');
  const waitingBefore = waitingKey();
  if (response && Array.isArray(response.relays)) {
    relays = response.relays;
    pairedAnswers = response.pairedAnswers === true;
    loaded = true;
    pruneInboxFolds(openFolds, relays);
    const pruned = pruneInboxView(filter, relays);
    if (pruned !== filter) saveView(pruned);
  }
  syncInboxBadge();
  renderInboxNow();
  // The 🔥 filter of the sidebar reads the waiting sessions.
  if (waitingKey() !== waitingBefore) window.renderConvList?.();
  return response;
}

// One load at a time; a change while one runs brings one more after it.
const refreshCoalesced = createCoalescedRefresh(loadInbox);

/** Loads the Inbox: never two at once, and one more when asked while one runs. */
export function refreshInbox() {
  if (IS_SHARED_VIEW) return Promise.resolve(null);
  return refreshCoalesced();
}

function scheduleRefresh() {
  if (changeTimer) clearTimeout(changeTimer);
  changeTimer = setTimeout(() => {
    changeTimer = null;
    void refreshInbox();
  }, CHANGE_DEBOUNCE_MS);
}

/** Socket: an ask of this relay changed (created, answered, dismissed, withdrawn). */
export function noteRelayAskUpdated() {
  scheduleRefresh();
}

/** Socket: a card a turn waits on came or went. */
export function noteInboxQuestionsChanged() {
  scheduleRefresh();
}

/** Socket (conversation_group_changed): a group's name or members changed here. */
export function noteInboxGroupsChanged() {
  scheduleRefresh();
}

export function leaveInboxView() {
  const wasActive = inboxActive;
  if (!wasActive) return false;
  const host = document.getElementById('messages');
  if (host) inboxScrollTop = Math.max(0, Number(host.scrollTop) || 0);
  inboxActive = false;
  document.body.classList.remove('inbox-view-active');
  document.getElementById('input-area')?.removeAttribute('hidden');
  document.getElementById('pending-question-banner')?.removeAttribute('hidden');
  syncInboxBadge();
  window.renderConvList?.();
  return true;
}

/**
 * Nothing to go back to (opened with nothing open, as after an unknown
 * link): the header and the transcript give way to the empty screen.
 * Loaded on demand: the transcript's module is already in the page.
 */
async function showNothingOpen() {
  const { clearOpenConversation } = await import('./journal-view.js');
  clearOpenConversation({ history: false });
}

/**
 * Opens the Inbox, or leaves it for the conversation it was opened from.
 * Opened from Status there is none stored: `returnTo` (the session the
 * history stands on) is opened instead, so the transcript never keeps the list.
 */
export async function toggleInboxView({ returnTo = '' } = {}) {
  if (inboxActive) {
    leaveInboxView();
    const restoreId = previousConversationId || String(returnTo || '').trim();
    previousConversationId = '';
    if (restoreId) await window.openConversation?.(restoreId, { restoreScroll: true });
    else await showNothingOpen();
    return;
  }
  if (isStatusViewActive()) leaveStatusView();
  previousConversationId = String(currentConvId || '').trim();
  inboxActive = true;
  setCurrentConv(null);
  window.renderConvList?.();
  if (previousConversationId) localStorage.setItem('copilot_last_conv', previousConversationId);
  document.body.classList.add('inbox-view-active');
  document.getElementById('pending-question-banner')?.setAttribute('hidden', '');
  document.getElementById('input-area')?.setAttribute('hidden', '');
  for (const id of ['chat-title-cwd', 'chat-title-session-usage']) {
    const node = document.getElementById(id);
    if (node) {
      node.textContent = '';
      node.hidden = true;
    }
  }
  syncInboxBadge();
  renderInboxNow({ opening: true });
  document.getElementById('sidebar')?.classList.remove('open');
  document.getElementById('sidebar-overlay')?.classList.remove('visible');
  await refreshInbox();
}

// ─── Answering ────────────────────────────────────────────────────────────────

async function postJson(url, body) {
  let refusal = '';
  let code = '';
  const response = await apiFetch(url, {
    method: 'POST',
    body: JSON.stringify(body || {}),
    onErrorResponse: async (res) => {
      try {
        const answer = await res.json();
        refusal = String(answer?.error || '');
        code = String(answer?.code || '');
      } catch {}
    },
  });
  return { ok: !!response, response, refusal, code };
}

// Answers that mean the card is not what the Inbox shows any more.
const VERIFY_STALE_CODES = new Set(['PROJECT_CONFLICT', 'PROJECT_ALREADY_DECIDED']);

// Verify or Reject on a verification card, with the slice version it shows.
async function answerVerification(card, data, decision) {
  const note = fieldText(card);
  if (decision === 'reject' && !note) {
    showTransientRelayNotice('Say in the note why you reject it.');
    return false;
  }
  const url = `/api/projects/${encodeURIComponent(data.projectId || '')}/verifications/${encodeURIComponent(data.itemId || '')}/answer`;
  const result = await postJson(url, { decision, note, version: data.version === undefined ? null : Number(data.version) });
  if (!result.ok) {
    showTransientRelayNotice(result.refusal || 'The answer did not go through. Try again.');
    // Decided meanwhile, or the slice changed: show it as it is now.
    if (VERIFY_STALE_CODES.has(result.code)) void refreshInbox();
    return false;
  }
  drafts.delete(`self:${data.itemId}`);
  return true;
}

function fieldText(card) {
  return String(card?.querySelector('.inbox-answer-text')?.value || '').trim();
}

async function answerAsk(card, data, { choice = '', dismiss = false } = {}) {
  const relayId = data.relayId || 'self';
  const id = data.itemId;
  const typed = fieldText(card);
  if (!dismiss && !choice && !typed) {
    showTransientRelayNotice('Pick an option or type an answer first.');
    return false;
  }
  const body = dismiss ? {} : { choice, answer: typed };
  const url = relayId === 'self'
    ? `/api/relay-question/${encodeURIComponent(id)}/${dismiss ? 'dismiss' : 'answer'}`
    : `/api/inbox/relays/${encodeURIComponent(relayId)}/asks/${encodeURIComponent(id)}/${dismiss ? 'dismiss' : 'answer'}`;
  const result = await postJson(url, body);
  if (!result.ok) {
    showTransientRelayNotice(result.refusal || 'The answer did not go through. Try again.');
    return false;
  }
  drafts.delete(`${relayId}:${id}`);
  if (relayId === 'self' && result.response?.question?.id) {
    try { askHooks.onAskUpdated?.(result.response.question); } catch {}
  }
  return true;
}

async function answerCard(card, data, { choice = '' } = {}) {
  const answer = choice || fieldText(card);
  if (!answer) {
    showTransientRelayNotice('Type an answer first.');
    return false;
  }
  let refusal = '';
  const response = await answerRelayQuestion(data.itemId, answer, data.sdkSessionId || null, {
    onErrorResponse: async (res) => {
      try {
        refusal = String((await res.json())?.error || '');
      } catch {}
    },
  });
  if (!response) {
    showTransientRelayNotice(refusal || 'The answer did not go through. Try again.');
    return false;
  }
  drafts.delete(`self:${data.itemId}`);
  return true;
}

// A plan card's button in the Inbox: the card's own action, with
// the plan-only question first; a card settled meanwhile just shows so.
async function actOnPlanItem(data) {
  const own = relays.find((relay) => relay?.self === true);
  const item = (Array.isArray(own?.items) ? own.items : []).find((entry) => entry?.kind === 'plan' && entry.id === data.boardId) || null;
  const board = item ? { ...item, conversationId: item.session?.id } : null;
  return !!(await actOnRelayBoard(data.boardId, data.actionId, { board }));
}

export const ANSWER_THERE_POPUP_FEATURES = 'popup,width=440,height=600,noopener,noreferrer';

/**
 * Opens a paired relay's page on one question in a popup: no opener, no
 * referrer; nothing is answered until the person confirms there.
 */
export function openAnswerThere(url, { open = (...args) => window.open(...args) } = {}) {
  const href = String(url || '');
  if (!/^https?:\/\//i.test(href)) return false;
  bindAnswerThereReturn();
  answerThereOpen = true;
  try {
    open(href, '_blank', ANSWER_THERE_POPUP_FEATURES);
  } catch {
    answerThereOpen = false;
    return false;
  }
  return true;
}

function answerThereReturned() {
  if (!answerThereOpen || document.visibilityState === 'hidden') return;
  answerThereOpen = false;
  void refreshInbox();
}

function bindAnswerThereReturn() {
  if (answerThereBound || typeof window === 'undefined') return;
  answerThereBound = true;
  window.addEventListener('focus', answerThereReturned);
  document.addEventListener('visibilitychange', answerThereReturned);
}

async function handleAction(target) {
  const data = { ...target.dataset };
  const card = target.closest('.inbox-item');
  if (data.inboxAction === 'answer-there') {
    openAnswerThere(data.url);
    return;
  }
  if (data.inboxFilter) {
    saveView({ ...filter, who: INBOX_FILTERS.includes(data.inboxFilter) ? data.inboxFilter : 'all' });
    viewChanged(target);
    return;
  }
  if (data.inboxView) {
    const next = nextView(target);
    if (next) {
      saveView(next);
      viewChanged(target);
    }
    return;
  }
  if (data.inboxAction === 'open') {
    const id = String(data.sessionId || '').trim();
    if (!id) return;
    // An ask's session opens with 📓 open at that ask.
    const askId = card?.dataset.kind === 'ask' && (card.dataset.relayId || 'self') === 'self' ? String(card.dataset.itemId || '') : '';
    if (askId) askHooks.onOpenAsk?.(id, askId);
    leaveInboxView();
    previousConversationId = '';
    try {
      await window.openConversation?.(id);
    } finally {
      // Failed, or landed elsewhere: the request to open 📓 there is dropped.
      if (askId) askHooks.onOpenSettled?.(id);
    }
    return;
  }
  if (data.inboxAction === 'relay-settings') {
    // The paired relay's entry in Settings → Relays.
    window.openSettingsModal?.('relays');
    return;
  }
  const buttons = card ? [...card.querySelectorAll('button')] : [target];
  for (const node of buttons) node.disabled = true;
  let done = false;
  try {
    if (data.inboxAction === 'relay-notice-dismiss') done = !!(await dismissRemoteRelayRefusalNotice(data.relayEntryId))?.ok;
    else if (data.inboxAction === 'choice') done = await answerAsk(card, data, { choice: data.choice });
    else if (data.inboxAction === 'answer') done = await answerAsk(card, data);
    else if (data.inboxAction === 'dismiss') done = await answerAsk(card, data, { dismiss: true });
    else if (data.inboxAction === 'card-choice') done = await answerCard(card, data, { choice: data.choice });
    else if (data.inboxAction === 'card-answer') done = await answerCard(card, data);
    else if (data.inboxAction === 'plan-action') done = await actOnPlanItem(data);
    else if (data.inboxAction === 'verify' || data.inboxAction === 'reject') done = await answerVerification(card, data, data.inboxAction);
  } finally {
    if (!done) for (const node of buttons) node.disabled = false;
  }
  if (done) await refreshInbox();
}

/**
 * The Inbox's buttons, typed answers and folds inside `host`: the transcript
 * (the Inbox view) or another host that draws the
 * same cards (the 📓 panel). `scope`: the selector a click must be inside.
 */
export function bindInboxActionHost(host, { scope = '.inbox-view' } = {}) {
  if (!host || host.dataset.inboxActionsBound === '1') return;
  host.dataset.inboxActionsBound = '1';
  host.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-inbox-action], [data-inbox-filter], [data-inbox-view]') : null;
    if (!target || !target.closest(scope)) return;
    event.preventDefault();
    void handleAction(target);
  });
  host.addEventListener('input', (event) => {
    const field = event.target instanceof Element && event.target.classList.contains('inbox-answer-text') ? event.target : null;
    const key = field ? draftKey(field) : '';
    if (key) {
      field.dataset.draftTouched = '1';
      drafts.set(key, field.value);
    }
  });
  // A fold opened or closed by hand. `toggle` does not bubble: caught on the
  // way down. The Groups picker's open state is kept the same way.
  host.addEventListener('toggle', (event) => {
    const node = event.target instanceof Element ? event.target : null;
    if (node?.matches('details.inbox-groups-picker') && node.isConnected) filter = { ...filter, groupsOpen: node.open };
    const details = node?.matches(INBOX_FOLD_SELECTOR) ? node : null;
    if (details && details.isConnected) noteInboxFold(openFolds, details);
  }, true);
  host.addEventListener('change', (event) => {
    const box = event.target instanceof Element && event.target.matches('input[data-inbox-group-key]') ? event.target : null;
    if (box && box.closest(scope)) pickGroup(box);
  });
  // Escape in the open Groups picker closes it, back on its toggle.
  host.addEventListener('keydown', (event) => {
    const picker = event.key === 'Escape' && event.target instanceof Element ? event.target.closest('details.inbox-groups-picker[open]') : null;
    if (!picker) return;
    event.preventDefault();
    event.stopPropagation();
    picker.open = false;
    filter = { ...filter, groupsOpen: false };
    picker.querySelector('summary')?.focus?.({ preventScroll: true });
  });
}

// A click outside the open Groups picker closes it.
function closeGroupsPickerOutside(event) {
  if (!filter.groupsOpen) return;
  const inside = event.target instanceof Element && event.target.closest('details.inbox-groups-picker');
  if (inside) return;
  filter = { ...filter, groupsOpen: false };
  for (const picker of document.querySelectorAll('details.inbox-groups-picker[open]')) picker.open = false;
}

function bindClicks() {
  if (clickBound) return;
  clickBound = true;
  bindInboxActionHost(document.getElementById('messages'));
  document.addEventListener('click', closeGroupsPickerOutside);
}

/** Boot: the count and a refresh every minute (paired relays). */
export function startInbox() {
  if (started || IS_SHARED_VIEW) return;
  started = true;
  filter = readFilter();
  bindClicks();
  syncInboxBadge();
  void refreshInbox();
  refreshTimer = setInterval(() => { void refreshInbox(); }, REFRESH_MS);
  refreshTimer?.unref?.();
}

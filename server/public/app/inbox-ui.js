// The Inbox in the page: the sidebar's "Inbox" button with its count and
// the view it opens in place of a transcript (like Status). A session's own
// questions that don't block are in its 📓 (questions-panel-ui.js), which
// answers through here. inbox-view.mjs builds the DOM; this module loads,
// keeps and answers.
//
// The list comes from GET /api/inbox (this relay and every paired relay that
// answers), again on every change of a question here (socket), of a session
// group here (its names and members), and every minute for the paired relays. Answering here is answering the card in its
// session, through the question routes. A paired relay's card that relay
// lets this one answer (an ask, a question, an approval, a plan card, a move
// offer: inbox-paired.mjs) is answered here through this relay (POST
// /api/inbox/relays/:id/asks/:card/answer), with an answer id, so that a
// resend is the same answer; while that relay does not answer, the answer
// is held here and goes when it does, and the card says so, with Withdraw
// (POST /api/inbox/held-answers/:id/withdraw). An answer that was lost is
// told once, in the browser that shows it first (POST
// /api/inbox/held-answers/:id/told). Every other card of a paired relay shows
// read-only with "Open there".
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
//
// A project import's card (project-import-view.mjs) is answered with Confirm
// or Discard (POST /api/projects/:id/import/answer). The relay then lists it
// no more; this page keeps what was answered for the day, with "Archive the
// import session".
//
// A standing rule an agent proposed is answered with Add, "Edit and add" or
// Dismiss (POST /api/projects/:id/rule-proposals/:proposal/answer). A rule
// being edited stays open, with what was typed, over a re-render.
//
// A repository line an agent proposed is answered with Confirm, Edit or
// Dismiss (POST /api/projects/:id/repo-proposals/:proposal/answer), with the
// confirmed line the card was drawn with: a line changed since is refused.
// An Edit being typed stays open over a re-render, as a rule's does.

import { apiFetch, answerRelayQuestion, archiveConversation, dismissRemoteRelayRefusalNotice } from './api-client.js';
import {
  closeSummaryModal,
  currentConvId,
  escHtml,
  IS_SHARED_VIEW,
  openSummaryModal,
  setCurrentConv,
  setSummaryModalLeaveHandler,
  showTransientRelayNotice,
} from './store.js';
import { ARCHIVE_CARDS_KEEP, ARCHIVE_CARDS_WITHDRAW, archiveCardsWarning, openCardCount } from './archive-confirm.mjs';
import { t, tp } from './i18n-core.mjs';
import { bindFilterReset } from './context-menu.mjs';

export { archiveCardsBody } from './archive-confirm.mjs';
import { isStatusViewActive, leaveStatusView } from './status-view.mjs';
import { actOnRelayBoard } from './relay-board-view.js';
import {
  captureInboxFolds,
  createCoalescedRefresh,
  inboxBadge,
  INBOX_FILTERS,
  INBOX_FOLD_SELECTOR,
  MOVE_NOTE_CHARS,
  noteInboxFold,
  pruneInboxFolds,
  renderInbox,
  restoreInboxFolds,
  REPO_BRANCH_CHARS,
  REPO_URL_CHARS,
  RULE_PROPOSAL_CHARS,
  setRepoEditing,
  setRuleEditing,
} from './inbox-view.mjs';
import {
  LOST_GONE_CODE,
  LOST_TOLD_TIMEOUT_MS,
  PAIRED_ANSWER_STALE_CODES,
  PAIRED_ANSWER_TIMEOUT_MS,
  lostAnswerText,
  pairedAnswerRequest,
  pairedHeldText,
  tellLostAnswersOnce,
} from './inbox-paired.mjs';
import { planBoardConfirmText } from './plan-board-shared.mjs';
import { captureListAnchor, inboxItemSection, INBOX_ITEM_SELECTOR, restoreListAnchor } from './inbox-scroll-anchor.mjs';
import { inboxItemArchived } from './inbox-sections.mjs';
import { backfillDoneText } from './project-backfill-view.mjs';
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
import {
  PROJECT_IMPORT_DECIDED,
  PROJECT_IMPORT_KIND,
  projectImportAnswerRefusal,
  projectImportAnswerRequest,
  projectImportOutcomeKey,
  withProjectImportOutcomes,
} from './project-import-view.mjs';

const REFRESH_MS = 60_000;
const CHANGE_DEBOUNCE_MS = 400;

let inboxActive = false;
let previousConversationId = '';
let relays = [];
let loaded = false;
// The relay answered GET /api/inbox once, a refusal or an error included: the
// badge's count is as known as it gets (store.js waits for it).
let answered = false;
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
// The answer ids of answers to paired relays' cards not through yet
// (pairedAnswerRequest): a resend of the same answer keeps its id.
const pairedAnswerIds = new Map();
// The open folds (a card's Details, a plan card's plan), kept across
// re-renders the same way: every socket change and the minute's poll draw
// the cards anew, closed. Forgotten when the item leaves the list.
const openFolds = new Set();
// The project imports answered here: projectImportOutcomeKey → { decision,
// key, projectId, conversationId, decidedAt, archived, … }.
const importOutcomes = new Map();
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

/**
 * "Show cards from archived sessions" ticked or unticked: the view keeps it,
 * and the Inbox loads again with (or without) those cards.
 */
function pickArchived(box) {
  saveView({ ...filter, archived: box.checked === true });
  viewChanged(box);
  void refreshInbox();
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
// The relays as drawn: with the imports answered here.
function shownRelays() {
  return withProjectImportOutcomes(relays, importOutcomes);
}

function syncInboxBadge() {
  const { text, urgent, pending: count, urgentCount } = inboxBadge(shownRelays());
  const badge = document.getElementById('inbox-count');
  const buttonEl = document.getElementById('inbox-btn');
  if (badge) {
    badge.textContent = text;
    badge.classList.toggle('is-urgent', urgent);
    // The count is in, or the relay answered without one (the sidebar's
    // width waits for it, store.js).
    badge.toggleAttribute('data-loaded', loaded || answered);
  }
  if (buttonEl) {
    buttonEl.classList.toggle('has-pending', count > 0);
    const label = urgent
      ? t('inbox.badge.urgentLabel', 'Inbox, {urgent} urgent of {count} waiting', { urgent: urgentCount, count })
      : (count
        ? tp('inbox.badge.waitingLabel', { one: 'Inbox, {count} question waiting', other: 'Inbox, {count} questions waiting' }, { count })
        : t('inbox.title', 'Inbox'));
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
  // A repository card's Edit: its two fields, while it is open.
  for (const field of host.querySelectorAll('.inbox-repo-edit:not([hidden]) .inbox-repo-field')) {
    const key = draftKey(field);
    if (key) drafts.set(`${key}:${field.name}`, field.value);
  }
  const active = document.activeElement;
  return active?.classList?.contains('inbox-answer-text') && host.contains(active) ? draftKey(active) : '';
}

export function restoreDrafts(host, focusedKey) {
  for (const field of host.querySelectorAll('.inbox-answer-text')) {
    const key = draftKey(field);
    if (drafts.has(key)) field.value = drafts.get(key);
    // A rule card's box holds a draft only while it is being edited; its
    // counter counts the draft.
    if (drafts.has(key) && field.closest('.inbox-rule-edit')) setRuleEditing(field.closest('.inbox-item'), true);
    if (key && key === focusedKey) field.focus({ preventScroll: true });
  }
  for (const field of host.querySelectorAll('.inbox-repo-field')) {
    const key = `${draftKey(field)}:${field.name}`;
    if (!drafts.has(key)) continue;
    field.value = drafts.get(key);
    setRepoEditing(field.closest('.inbox-item'), true);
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
  const shown = shownRelays();
  host.replaceChildren(renderInbox(document, { relays: shown, filter, now: Date.now(), loading: !loaded, pairedAnswers }));
  restoreDrafts(host, focused);
  restoreInboxFolds(openFolds, host);
  host.scrollTop = top;
  restoreListAnchor(host, anchor);
  const title = document.getElementById('chat-title');
  if (title) {
    const { pending: count, urgentCount } = inboxBadge(shown);
    title.textContent = !count ? t('inbox.title', 'Inbox')
      : (urgentCount
        ? t('inbox.header.urgentWaiting', 'Inbox · {urgent} urgent · {count} waiting', { urgent: urgentCount, count })
        : t('inbox.header.waiting', 'Inbox · {count} waiting', { count }));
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
      if (item?.status !== 'pending' || inboxItemArchived(item)) continue;
      const id = String(item?.session?.id || '').trim();
      if (id) ids.add(id);
    }
  }
  return ids;
}

function waitingKey() {
  return [...getInboxWaitingConversationIds()].sort().join('|');
}

/** GET /api/inbox, with the cards of archived sessions while the view shows them. */
export function inboxRequestPath(view) {
  return view?.archived === true ? '/api/inbox?archived=1' : '/api/inbox';
}

async function loadInbox() {
  const response = await apiFetch(inboxRequestPath(filter), { onErrorResponse: () => { answered = true; } });
  const waitingBefore = waitingKey();
  if (response && Array.isArray(response.relays)) {
    relays = response.relays;
    pairedAnswers = response.pairedAnswers === true;
    loaded = true;
    pruneInboxFolds(openFolds, relays);
    const pruned = pruneInboxView(filter, relays);
    if (pruned !== filter) saveView(pruned);
    tellLostAnswers();
  }
  syncInboxBadge();
  renderInboxNow();
  // The 🔥 filter of the sidebar reads the waiting sessions.
  if (waitingKey() !== waitingBefore) window.renderConvList?.();
  return response;
}

// Lost answers whose claim is on its way (their held ids).
const lostClaiming = new Set();
// A list came in while the page was hidden: its lost answers are told once it shows.
let lostTellWaiting = false;
let lostTellBound = false;

// Claims telling a lost answer on this relay: `{ told }`, `{ gone: true }`,
// or null when that did not go through (tellLostAnswersOnce).
async function claimLostTold(id) {
  const result = await postJson(`/api/inbox/held-answers/${encodeURIComponent(id)}/told`, {}, { timeoutMs: LOST_TOLD_TIMEOUT_MS });
  if (result.ok) return typeof result.response?.told === 'boolean' ? { told: result.response.told } : null;
  return result.code === LOST_GONE_CODE ? { gone: true } : null;
}

// An answer to a paired relay's card that relay refused for good (lost):
// told once, by the page that shows it first; the card says it for a day.
// A hidden page leaves it to the page in front, or to itself once shown.
function tellLostAnswers() {
  if (document.visibilityState === 'hidden') {
    lostTellWaiting = true;
    bindLostTellOnShow();
    return;
  }
  lostTellWaiting = false;
  let storage = null;
  try { storage = localStorage; } catch {}
  void tellLostAnswersOnce({ relays, storage, claim: claimLostTold, claiming: lostClaiming }).then((tell) => {
    if (tell.length) showTransientRelayNotice(tell.map(({ held, relay }) => lostAnswerText(held, relay)).join(' '), 10_000);
  });
}

function bindLostTellOnShow() {
  if (lostTellBound) return;
  lostTellBound = true;
  document.addEventListener('visibilitychange', () => {
    if (lostTellWaiting && document.visibilityState !== 'hidden') tellLostAnswers();
  });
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

/**
 * Socket (assistant_message): a session's turn ended. When an import card of
 * this relay is that session's, the Inbox loads again, so the card says where
 * the import stands now (stopped, proposed) without a reload. Answers whether
 * one was.
 */
export function noteImportTurnEnded(conversationId) {
  const id = String(conversationId || '').trim();
  if (!id) return false;
  const shown = relays.some((relay) => relay?.self === true && (Array.isArray(relay.items) ? relay.items : [])
    .some((item) => item?.kind === PROJECT_IMPORT_KIND && String(item?.conversationId || '').trim() === id));
  if (shown) scheduleRefresh();
  return shown;
}

const ARCHIVE_CARDS_KIND = 'archive-cards';

/**
 * Before a session is archived: when it has unanswered cards, asks whether
 * to keep or withdraw them (with the archive's own `confirmation`, if it has
 * one). Resolves 'keep' or 'withdraw', '' when it has none (or they cannot be
 * read: the relay keeps them), null when the person cancels. With no card,
 * the archive's own confirmation asks (`orAsk`, resolving true to go on).
 */
export async function askAboutOpenCards(conversationId, { title = '', confirmation = null, orAsk = null } = {}) {
  const id = String(conversationId || '').trim();
  let payload = null;
  if (id && !IS_SHARED_VIEW) {
    try {
      payload = await apiFetch(`/api/relay-asks?conversationId=${encodeURIComponent(id)}`);
    } catch {}
  }
  const warning = archiveCardsWarning({ count: openCardCount(payload, id), confirmation });
  if (!warning) return !confirmation || typeof orAsk !== 'function' || (await orAsk()) ? '' : null;
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    openSummaryModal({
      title: t('inbox.archive.title', 'Archive session'),
      subtitle: String(title || '').trim(),
      kind: ARCHIVE_CARDS_KIND,
      bodyHtml: `
        <p>${escHtml(warning.message)}</p>
        ${warning.details.map((line) => `<p>${escHtml(line)}</p>`).join('')}
        <div class="summary-modal-actions">
          <button class="chat-title-action-btn" type="button" data-archive-cards="${ARCHIVE_CARDS_KEEP}">🗄️ ${escHtml(warning.keepLabel)}</button>
          <button class="chat-title-action-btn" type="button" data-archive-cards="${ARCHIVE_CARDS_WITHDRAW}">${escHtml(warning.withdrawLabel)}</button>
          <button class="chat-title-action-btn" type="button" data-archive-cards-cancel="1">${escHtml(t('common.action.cancel', 'Cancel'))}</button>
        </div>
      `,
    });
    // Every way out of the modal but a choice keeps the session.
    setSummaryModalLeaveHandler(ARCHIVE_CARDS_KIND, () => settle(null));
    const body = document.getElementById('summary-modal-body');
    for (const choice of body?.querySelectorAll('[data-archive-cards]') || []) {
      choice.addEventListener('click', (event) => {
        event.preventDefault();
        settle(choice.dataset.archiveCards === ARCHIVE_CARDS_WITHDRAW ? ARCHIVE_CARDS_WITHDRAW : ARCHIVE_CARDS_KEEP);
        closeSummaryModal();
      }, { once: true });
    }
    const cancel = body?.querySelector('[data-archive-cards-cancel]');
    cancel?.addEventListener('click', (event) => {
      event.preventDefault();
      closeSummaryModal();
    }, { once: true });
    cancel?.focus?.();
  });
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
  wireInbox();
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

async function postJson(url, body, { timeoutMs = 0 } = {}) {
  let refusal = '';
  let code = '';
  const response = await apiFetch(url, {
    method: 'POST',
    body: JSON.stringify(body || {}),
    ...(timeoutMs > 0 && AbortSignal.timeout ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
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
    showTransientRelayNotice(t('inbox.notice.rejectNeedsNote', 'Say in the note why you reject it.'));
    return false;
  }
  const url = `/api/projects/${encodeURIComponent(data.projectId || '')}/verifications/${encodeURIComponent(data.itemId || '')}/answer`;
  const result = await postJson(url, { decision, note, version: data.version === undefined ? null : Number(data.version) });
  if (!result.ok) {
    showTransientRelayNotice(result.refusal || t('inbox.notice.answerFailed', 'The answer did not go through. Try again.'));
    // Decided meanwhile, or the slice changed: show it as it is now.
    if (VERIFY_STALE_CODES.has(result.code)) void refreshInbox();
    return false;
  }
  drafts.delete(`self:${data.itemId}`);
  return true;
}

// What "Check again" answered, as the project page says it.
export const COMMIT_CHECK_AGAIN_TEXT = Object.freeze({
  ok: t('inbox.checkAgain.ok', 'Checked: the commit is on the target branch.'),
  not_on_target: t('inbox.checkAgain.notOnTarget', 'Checked: the commit is not on the target branch.'),
  missing: t('inbox.checkAgain.missing', 'Checked: the commit is not in the checkout.'),
  pending: t('inbox.checkAgain.pending', 'Not checked yet: the checkout could not say. Try again later.'),
});
// An older relay that made the check knows no slice target: it checked another branch.
const COMMIT_CHECK_OTHER_BRANCH_TEXT = t('inbox.checkAgain.otherBranch', 'The relay that made the check runs an older OAR and did not check this slice\'s branch. Nothing was stored.');

// "Check again" on a pending commit check's card: the project page's route.
async function checkCommitAgain(data) {
  const url = `/api/projects/${encodeURIComponent(data.projectId || '')}/slices/${encodeURIComponent(data.sliceId || '')}/check-again`;
  const result = await postJson(url, {});
  if (!result.ok) {
    showTransientRelayNotice(result.refusal || t('inbox.checkAgain.failed', 'The check did not run. Try again.'), 6000);
    return true;
  }
  const answer = result.response || {};
  const said = answer.otherBranch ? COMMIT_CHECK_OTHER_BRANCH_TEXT
    : answer.superseded ? t('inbox.checkAgain.superseded', 'Checked, but the slice changed meanwhile.')
      : (COMMIT_CHECK_AGAIN_TEXT[answer.result] || t('inbox.checkAgain.checked', 'Checked.'));
  showTransientRelayNotice(said, 6000);
  return true;
}

function fieldText(card) {
  return String(card?.querySelector('.inbox-answer-text')?.value || '').trim();
}

function pairedItemOf(relayId, itemId) {
  const relay = relays.find((entry) => entry?.id === relayId && entry?.self !== true) || null;
  const item = (Array.isArray(relay?.items) ? relay.items : []).find((entry) => entry?.id === itemId) || null;
  return { relay, item };
}

/**
 * An answer (`fields`, as its kind takes them) or a dismissal to a paired
 * relay's card, through this relay: sent now, or held while that relay does
 * not answer. True when it went through or was held.
 */
async function answerPaired(data, fields, { dismiss = false } = {}) {
  const relayId = String(data.relayId || '');
  const itemId = String(data.itemId || '');
  const { relay, item } = pairedItemOf(relayId, itemId);
  const request = pairedAnswerRequest({ relayId, item: item || { id: itemId }, fields, dismiss, ids: pairedAnswerIds });
  const result = await postJson(request.url, request.body, { timeoutMs: PAIRED_ANSWER_TIMEOUT_MS });
  if (!result.ok) {
    showTransientRelayNotice(result.refusal || t('inbox.notice.answerFailed', 'The answer did not go through. Try again.'), 6000);
    // Answered or closed there meanwhile, or answered there only: show it as it is now.
    if (PAIRED_ANSWER_STALE_CODES.includes(result.code)) {
      pairedAnswerIds.delete(request.key);
      void refreshInbox();
    }
    return false;
  }
  pairedAnswerIds.delete(request.key);
  drafts.delete(`${relayId}:${itemId}`);
  if (result.response?.held === true) showTransientRelayNotice(pairedHeldText(relay), 8000);
  return true;
}

// Withdraw on an answer held for a paired relay.
async function withdrawHeldAnswer(data) {
  const result = await postJson(`/api/inbox/held-answers/${encodeURIComponent(data.heldId || '')}/withdraw`, {});
  if (!result.ok) {
    showTransientRelayNotice(result.refusal || t('inbox.notice.withdrawFailed', 'The answer could not be withdrawn. Try again.'), 6000);
    // Sent or settled meanwhile: show it as it is now.
    if (result.code === 'HELD_ANSWER_SETTLED' || result.code === 'HELD_ANSWER_SENDING') void refreshInbox();
    return false;
  }
  showTransientRelayNotice(t('inbox.notice.withdrawn', 'Withdrawn: that answer will not be sent.'));
  return true;
}

async function answerAsk(card, data, { choice = '', dismiss = false } = {}) {
  const relayId = data.relayId || 'self';
  const id = data.itemId;
  const typed = fieldText(card);
  if (!dismiss && !choice && !typed) {
    showTransientRelayNotice(t('inbox.notice.pickOrType', 'Pick an option or type an answer first.'));
    return false;
  }
  const body = dismiss ? {} : { choice, answer: typed };
  if (relayId !== 'self') return answerPaired(data, body, { dismiss });
  const result = await postJson(`/api/relay-question/${encodeURIComponent(id)}/${dismiss ? 'dismiss' : 'answer'}`, body);
  if (!result.ok) {
    showTransientRelayNotice(result.refusal || t('inbox.notice.answerFailed', 'The answer did not go through. Try again.'));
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
    showTransientRelayNotice(t('inbox.notice.typeFirst', 'Type an answer first.'));
    return false;
  }
  if (data.relayId && data.relayId !== 'self') return answerPaired(data, { answer });
  let refusal = '';
  const response = await answerRelayQuestion(data.itemId, answer, data.sdkSessionId || null, {
    onErrorResponse: async (res) => {
      try {
        refusal = String((await res.json())?.error || '');
      } catch {}
    },
  });
  if (!response) {
    showTransientRelayNotice(refusal || t('inbox.notice.answerFailed', 'The answer did not go through. Try again.'));
    return false;
  }
  drafts.delete(`self:${data.itemId}`);
  return true;
}

// Answers after which the move card is not what the Inbox shows any more.
const MOVE_STALE_CODES = new Set(['PROJECT_MOVE_DECIDED', 'PROJECT_MOVE_WITHDRAWN', 'PROJECT_MOVE_REFUSED']);

// Accept or Refuse a project a paired relay moves here; Refuse asks first.
async function answerProjectMove(card, data, decision) {
  const note = fieldText(card).slice(0, MOVE_NOTE_CHARS);
  if (decision === 'refuse' && !window.confirm(t('inbox.move.refuseConfirm', 'Refuse this project? It stays on the relay it comes from.'))) return false;
  if (data.relayId && data.relayId !== 'self') return answerPaired(data, { decision, note: decision === 'refuse' ? note : '' });
  const result = await postJson(`/api/inbox/project-moves/${encodeURIComponent(data.itemId || '')}/answer`, { decision, note: decision === 'refuse' ? note : '' });
  if (!result.ok) {
    showTransientRelayNotice(result.refusal || t('inbox.notice.answerFailed', 'The answer did not go through. Try again.'), 6000);
    if (MOVE_STALE_CODES.has(result.code)) void refreshInbox();
    return false;
  }
  drafts.delete(`self:${data.itemId}`);
  showTransientRelayNotice(decision === 'accept'
    ? t('inbox.move.accepted', 'Accepted: the project lives on this relay now.')
    : t('inbox.move.refused', 'Refused: the project stays where it was.'));
  return true;
}

// Dismiss the card of same-name projects on paired relays (it comes back only with new pairs).
async function dismissSameName() {
  const result = await postJson('/api/inbox/project-same-name/dismiss', {});
  if (!result.ok) showTransientRelayNotice(result.refusal || t('inbox.notice.cardNotDismissed', 'The card was not dismissed. Try again.'), 6000);
  return result.ok;
}

// Undo or OK on agents' tags and groups of pipelines (the notice's changes up to the card's newest).
async function answerPipelineOrg(data, answer) {
  const body = data.lastChangeId ? { answer, lastChangeId: data.lastChangeId } : { answer };
  const result = await postJson(`/api/pipeline-organizer/agent-changes/${encodeURIComponent(data.itemId || '')}`, body);
  if (!result.ok) showTransientRelayNotice(result.refusal || t('inbox.notice.nothingChanged', 'Nothing was changed. Try again.'), 6000);
  // Undo leaves a change that was changed again since as it is.
  const skipped = Number(result.response?.skipped) || 0;
  if (result.ok && skipped > 0) showTransientRelayNotice(tp('inbox.pipelineOrg.leftAsIs', { one: '{count} change was left as it is.', other: '{count} changes were left as they are.' }, { count: skipped }), 6000);
  return result.ok;
}

// Dismiss one notice of an agent's change to an MCP server.
async function dismissMcpChange(itemId) {
  const result = await postJson('/api/inbox/mcp-agent-changes/dismiss', { ids: [itemId] });
  if (!result.ok) showTransientRelayNotice(result.refusal || t('inbox.notice.noticeNotDismissed', 'The notice was not dismissed. Try again.'), 6000);
  return result.ok;
}

function findImportItem(itemId) {
  const own = relays.find((relay) => relay?.self === true);
  return (Array.isArray(own?.items) ? own.items : []).find((entry) => entry?.kind === PROJECT_IMPORT_KIND && entry.id === itemId) || null;
}

// Confirm or Discard a project import's draft; Discard asks first.
async function answerProjectImport(data, decision) {
  const request = projectImportAnswerRequest(data.projectId, decision);
  if (!request) return false;
  const key = String(data.key || '').trim();
  if (decision === 'discard' && !window.confirm(t('inbox.import.discardConfirm', 'Discard the draft {key}? It is deleted with its milestones and slices.', { key: key || t('inbox.import.project', 'project') }))) return false;
  const result = await postJson(request.url, request.body);
  if (!result.ok) {
    showTransientRelayNotice(projectImportAnswerRefusal(result), 6000);
    // Decided meanwhile: show it as it is now.
    if (result.code === PROJECT_IMPORT_DECIDED) void refreshInbox();
    return false;
  }
  const item = findImportItem(data.itemId);
  importOutcomes.set(projectImportOutcomeKey(data.itemId), {
    decision: String(result.response?.decision || decision),
    key: key || String(item?.key || ''),
    name: String(item?.name || ''),
    projectId: String(data.projectId || ''),
    conversationId: String(result.response?.conversationId || data.sessionId || item?.conversationId || ''),
    title: String(result.response?.title || ''),
    counts: item?.counts || null,
    createdAt: item?.createdAt || null,
    decidedAt: new Date().toISOString(),
    archived: false,
  });
  return true;
}

// "Archive the import session" on an answered import's card.
async function archiveImportSession(data) {
  const id = String(data.sessionId || '').trim();
  const outcome = importOutcomes.get(projectImportOutcomeKey(data.itemId));
  if (!id) return false;
  const result = await archiveConversation(id);
  if (!result || result.ok === false) {
    showTransientRelayNotice(String(result?.message || result?.error || '') || t('inbox.import.archiveFailed', 'The session could not be archived.'), 6000);
    return false;
  }
  if (outcome) outcome.archived = true;
  void window.refreshConversations?.();
  return true;
}

// A plan card's button in the Inbox: the card's own action, with
// the plan-only question first; a card settled meanwhile just shows so.
async function actOnPlanItem(data) {
  if (data.relayId && data.relayId !== 'self') {
    // A paired relay's plan card: the plan-only question here, as there.
    const { item } = pairedItemOf(data.relayId, data.itemId);
    const action = (Array.isArray(item?.actions) ? item.actions : []).find((entry) => String(entry?.id || '').trim().toLowerCase() === data.actionId);
    const question = planBoardConfirmText({ planOnly: item?.planOnly === true, actionId: data.actionId, label: action?.label });
    if (question && !window.confirm(question)) return false;
    return answerPaired(data, { actionId: data.actionId });
  }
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
  if (data.inboxAction === 'pipeline-diff') {
    // A switch-off card's Show diff: the change on the pipeline's page (it leaves the Inbox); the card stays.
    const id = String(data.pipelineId || '').trim();
    if (!id) return;
    previousConversationId = '';
    await window.togglePipelinesView?.({ focus: id, rev: Number(data.pipelineRev) || null, ...(Number(data.pipelineBaseRev) > 0 ? { baseRev: Number(data.pipelineBaseRev) } : {}), script: data.scriptId || '', scriptRev: Number(data.scriptRev) || null });
    return;
  }
  if (data.inboxAction === 'import-open') {
    // The draft's page, in the Projects view (it leaves the Inbox).
    const id = String(data.projectId || '').trim();
    if (!id) return;
    previousConversationId = '';
    await window.toggleProjectsView?.({ focus: id });
    return;
  }
  if (data.inboxAction === 'commit-reopen') {
    // The project's page, with the slice's Reopen dialog open (it leaves the Inbox).
    const id = String(data.projectId || '').trim();
    if (!id) return;
    previousConversationId = '';
    await window.toggleProjectsView?.({ focus: id, slice: String(data.sliceId || '') });
    if (!window.openProjectSliceReopen?.(String(data.sliceId || ''))) {
      showTransientRelayNotice(data.sliceKey
        ? t('inbox.commitPending.noReopen', '{slice} shows no Reopen now: it may have changed meanwhile.', { slice: data.sliceKey })
        : t('inbox.commitPending.noReopenThat', 'That slice shows no Reopen now: it may have changed meanwhile.'), 6000);
    }
    return;
  }
  if (data.inboxAction === 'commit-check-again') {
    // Its own button only: one that is off stays off.
    if (target.disabled) return;
    target.disabled = true;
    let done = false;
    try {
      done = await checkCommitAgain(data);
    } finally {
      if (target.isConnected) target.disabled = false;
    }
    if (done) await refreshInbox();
    return;
  }
  if (data.inboxAction === 'rule-edit' || data.inboxAction === 'rule-edit-cancel') {
    editRuleProposal(card, data, data.inboxAction === 'rule-edit');
    return;
  }
  if (data.inboxAction === 'repo-edit' || data.inboxAction === 'repo-edit-cancel') {
    editRepoProposal(card, data, data.inboxAction === 'repo-edit');
    return;
  }
  if (data.inboxAction === 'relay-settings') {
    // The paired relay's entry in Settings → Relays.
    window.openSettingsModal?.('relays');
    return;
  }
  if (data.inboxAction === 'mcp-change-settings') {
    window.openSettingsModal?.('mcp-servers');
    return;
  }
  const buttons = card ? [...card.querySelectorAll('button')] : [target];
  for (const node of buttons) node.disabled = true;
  let done = false;
  try {
    if (data.inboxAction === 'relay-notice-dismiss') done = !!(await dismissRemoteRelayRefusalNotice(data.relayEntryId))?.ok;
    else if (data.inboxAction === 'same-name-dismiss') done = await dismissSameName();
    else if (data.inboxAction === 'pipeline-org-undo' || data.inboxAction === 'pipeline-org-ok') done = await answerPipelineOrg(data, data.inboxAction.slice(13));
    else if (data.inboxAction === 'mcp-change-dismiss') done = await dismissMcpChange(data.itemId);
    else if (data.inboxAction === 'choice') done = await answerAsk(card, data, { choice: data.choice });
    else if (data.inboxAction === 'answer') done = await answerAsk(card, data);
    else if (data.inboxAction === 'dismiss') done = await answerAsk(card, data, { dismiss: true });
    else if (data.inboxAction === 'card-choice') done = await answerCard(card, data, { choice: data.choice });
    else if (data.inboxAction === 'card-answer') done = await answerCard(card, data);
    else if (data.inboxAction === 'plan-action') done = await actOnPlanItem(data);
    else if (data.inboxAction === 'held-withdraw') done = await withdrawHeldAnswer(data);
    else if (data.inboxAction === 'verify' || data.inboxAction === 'reject') done = await answerVerification(card, data, data.inboxAction);
    else if (data.inboxAction === 'import-confirm') done = await answerProjectImport(data, 'confirm');
    else if (data.inboxAction === 'import-discard') done = await answerProjectImport(data, 'discard');
    else if (data.inboxAction === 'import-archive') done = await archiveImportSession(data);
    else if (data.inboxAction === 'move-accept') done = await answerProjectMove(card, data, 'accept');
    else if (data.inboxAction === 'move-refuse') done = await answerProjectMove(card, data, 'refuse');
    else if (data.inboxAction === 'rule-add') done = await answerRuleProposal(card, data, 'add');
    else if (data.inboxAction === 'rule-edit-add') done = await answerRuleProposal(card, data, 'edit');
    else if (data.inboxAction === 'rule-dismiss') done = await answerRuleProposal(card, data, 'dismiss');
    else if (data.inboxAction === 'repo-confirm') done = await answerRepoProposal(card, data, 'confirm');
    else if (data.inboxAction === 'repo-edit-confirm') done = await answerRepoProposal(card, data, 'edit');
    else if (data.inboxAction === 'repo-dismiss') done = await answerRepoProposal(card, data, 'dismiss');
    else if (data.inboxAction === 'backfill-confirm') done = await answerBackfill(data, 'confirm');
    else if (data.inboxAction === 'backfill-discard') done = await answerBackfill(data, 'discard');
  } finally {
    if (!done) for (const node of buttons) node.disabled = false;
  }
  if (done) await refreshInbox();
}

// Answers after which the rule card is not what the Inbox shows any more.
const RULE_STALE_CODES = new Set(['PROJECT_ALREADY_DECIDED', 'PROJECT_NOT_FOUND', 'PROJECT_ARCHIVED', 'PROJECT_MOVING', 'PROJECT_MOVED']);
const RULE_DONE_TEXT = Object.freeze({
  add: t('inbox.rule.added', 'Added to the project\'s standing rules.'),
  edit: t('inbox.rule.addedEdited', 'Added to the project\'s standing rules, as you edited it.'),
  dismiss: t('inbox.rule.dismissed', 'Dismissed: the standing rules stay as they are.'),
});

// Add, "Edit and add" (the text in the card's box) or Dismiss on a proposed rule.
async function answerRuleProposal(card, data, decision) {
  const text = decision === 'edit' ? fieldText(card).slice(0, RULE_PROPOSAL_CHARS) : '';
  if (decision === 'edit' && !text) {
    showTransientRelayNotice(t('inbox.rule.typeFirst', 'Type the rule to add first, or Cancel.'));
    return false;
  }
  const url = `/api/projects/${encodeURIComponent(data.projectId || '')}/rule-proposals/${encodeURIComponent(data.itemId || '')}/answer`;
  const result = await postJson(url, decision === 'edit' ? { decision, text } : { decision });
  if (!result.ok) {
    showTransientRelayNotice(result.refusal || t('inbox.notice.answerFailed', 'The answer did not go through. Try again.'), 6000);
    if (RULE_STALE_CODES.has(result.code)) void refreshInbox();
    return false;
  }
  drafts.delete(`self:${data.itemId}`);
  showTransientRelayNotice(RULE_DONE_TEXT[decision]);
  return true;
}

// "Edit and add" opens the card's box (what it holds counts as typed, so a
// re-render keeps it open); Cancel closes it and forgets the draft.
function editRuleProposal(card, data, editing) {
  const field = setRuleEditing(card, editing);
  if (!field) return;
  const key = `self:${data.itemId}`;
  if (editing) {
    field.dataset.draftTouched = '1';
    drafts.set(key, field.value);
    field.focus({ preventScroll: true });
  } else {
    drafts.delete(key);
    delete field.dataset.draftTouched;
    field.value = field.defaultValue;
  }
}

// Answers after which the repository card is not what the Inbox shows any
// more: decided, gone, or the confirmed line changed since it was drawn.
const REPO_STALE_CODES = new Set([...RULE_STALE_CODES, 'PROJECT_CONFLICT']);
const REPO_DONE_TEXT = Object.freeze({
  confirm: t('inbox.repo.confirmed', 'Confirmed: commit checks use this repository now.'),
  edit: t('inbox.repo.confirmedEdited', 'Confirmed as you edited it: commit checks use it now.'),
  dismiss: t('inbox.repo.dismissed', 'Dismissed: the repository stays as it is.'),
});

// The confirmed line the card was drawn with (null for none).
function drawnRepoLine(card) {
  try {
    const line = JSON.parse(card?.dataset?.current || 'null');
    return line && typeof line === 'object' ? { url: String(line.url ?? ''), branch: String(line.branch ?? '') } : null;
  } catch {
    return null;
  }
}

function repoFieldText(card, name, max) {
  return String(card?.querySelector(`.inbox-repo-field[name="${name}"]`)?.value || '').trim().slice(0, max);
}

// Confirm, Edit's Confirm (the line in the card's fields) or Dismiss on a proposed repository.
async function answerRepoProposal(card, data, decision) {
  const body = { decision, current: drawnRepoLine(card) };
  if (decision === 'edit') {
    body.url = repoFieldText(card, 'url', REPO_URL_CHARS);
    body.branch = repoFieldText(card, 'branch', REPO_BRANCH_CHARS);
    if (!body.url || !body.branch) {
      showTransientRelayNotice(t('inbox.repo.typeFirst', 'Type the repository URL and its branch first, or Cancel.'));
      return false;
    }
  }
  const url = `/api/projects/${encodeURIComponent(data.projectId || '')}/repo-proposals/${encodeURIComponent(data.itemId || '')}/answer`;
  const result = await postJson(url, body);
  if (!result.ok) {
    showTransientRelayNotice(result.refusal || t('inbox.notice.answerFailed', 'The answer did not go through. Try again.'), 6000);
    if (REPO_STALE_CODES.has(result.code)) void refreshInbox();
    return false;
  }
  forgetRepoDraft(data);
  showTransientRelayNotice(REPO_DONE_TEXT[decision]);
  return true;
}

// Confirm or Discard on an agent's backfill, with the version the card showed.
async function answerBackfill(data, decision) {
  const body = { decision };
  const version = Number(data.version);
  if (Number.isInteger(version) && version > 0) body.version = version;
  const url = `/api/projects/${encodeURIComponent(data.projectId || '')}/backfills/${encodeURIComponent(data.itemId || '')}/answer`;
  const result = await postJson(url, body);
  if (!result.ok) {
    showTransientRelayNotice(result.refusal || t('inbox.notice.answerFailed', 'The answer did not go through. Try again.'), 6000);
    if (REPO_STALE_CODES.has(result.code)) void refreshInbox();
    return false;
  }
  showTransientRelayNotice(backfillDoneText(decision, result.response), 6000);
  return true;
}

function forgetRepoDraft(data) {
  for (const name of ['url', 'branch']) drafts.delete(`self:${data.itemId}:${name}`);
}

// Edit opens the card's fields (kept over a re-render while open); Cancel
// closes them and puts back the line as proposed.
function editRepoProposal(card, data, editing) {
  const field = setRepoEditing(card, editing);
  if (!field) return;
  if (editing) {
    field.focus({ preventScroll: true });
    return;
  }
  forgetRepoDraft(data);
  for (const input of card.querySelectorAll('.inbox-repo-field')) input.value = input.defaultValue;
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
    const archivedBox = event.target instanceof Element && event.target.matches('input[data-inbox-archived]') ? event.target : null;
    if (archivedBox && archivedBox.closest(scope)) pickArchived(archivedBox);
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
  // A right click (or Shift+Delete) on a filter chip puts that filter back.
  bindFilterReset(host, '[data-inbox-filter], [data-inbox-view="unanswered"], [data-inbox-view="this-relay"], .inbox-groups-toggle, .inbox-filter-archived', {
    isDefault: (chip) => (chip.dataset.inboxFilter ? filter.who === 'all'
      : chip.matches('.inbox-groups-toggle') ? !filter.groups.length
        : chip.matches('.inbox-filter-archived') ? !filter.archived : chip.getAttribute('aria-pressed') !== 'true'),
    reset: (chip) => {
      const box = chip.querySelector('input[data-inbox-archived]');
      if (box) return void ((box.checked = false), pickArchived(box));
      if (!chip.dataset.inboxFilter && !chip.matches('.inbox-groups-toggle')) return void chip.click();
      saveView(chip.dataset.inboxFilter ? { ...filter, who: 'all' } : { ...filter, groups: [] });
      viewChanged(chip);
    },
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

// The stored view and the cards' clicks: in place before the first card is
// drawn. The Inbox opens as soon as the page shows, before the start is through.
let wired = false;
function wireInbox() {
  if (wired || IS_SHARED_VIEW) return;
  wired = true;
  filter = readFilter();
  bindClicks();
}

/** Boot: the count and a refresh every minute (paired relays). */
export function startInbox() {
  if (started || IS_SHARED_VIEW) return;
  started = true;
  wireInbox();
  syncInboxBadge();
  void refreshInbox();
  refreshTimer = setInterval(() => { void refreshInbox(); }, REFRESH_MS);
  refreshTimer?.unref?.();
}

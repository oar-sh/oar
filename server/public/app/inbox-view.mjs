// The Inbox, as DOM: every pending question across this relay and its paired
// relays (GET /api/inbox), grouped by relay and by the sessions' groups,
// newest first; what was answered or dismissed in the last day under a
// divider. And the card a question that does not block (relay_tool `ask`)
// shows in its own session. Which items show, and where, is
// inbox-sections.mjs; the filters and folds kept are inbox-view-state.mjs.
//
// Every card folds to one line (its chevron, or ➖ for all of them), and
// every relay section and group sub-section folds to its heading and counts.
// Those controls carry `data-inbox-view`; answers carry `data-inbox-action`.
//
// Every text here is written by an agent, some on other relays: it goes into
// the page through textContent only, never as HTML. A question card's
// question, recommendation and Details show their http(s) URLs as links
// (linkify.mjs, the one place that makes them). Buttons carry what they act
// on in data attributes; inbox-ui.js handles the clicks.
//
// The browser cannot import shared/ (only server/public is served): the few
// values of shared/relay-asks.mjs this needs are kept here, and
// inbox-view.test.mjs asserts they match.

import { activeLocale, fmtNumber, SOURCE_LOCALE, t } from './i18n-core.mjs';
import { filterResetHint } from './context-menu.mjs';
import { boardOutcomeLine } from './relay-board-inline.mjs';
import { ANSWER_THERE_QID_PATTERN, answerThereUrl } from './remote-relay-links.mjs';
import {
  inboxCountsText,
  inboxFilterActive,
  inboxGroupChoices,
  inboxGroupOf,
  inboxGroupSelection,
  inboxItemArchived,
  inboxRelayKey,
  inboxSections,
} from './inbox-sections.mjs';
import { inboxItemKey, normalizeInboxView } from './inbox-view-state.mjs';
import { appendPipelineCardImages } from './pipeline-card-images.mjs';
import { appendLinkedText } from './linkify.mjs';
import {
  buildHeldLine,
  buildHeldList,
  buildOpenThereLink,
  buildRefusalLine,
  buildRelayState,
  heldAnswerOf,
  inboxSessionUrl,
  pairedAnswerable,
} from './inbox-paired.mjs';
import {
  PROJECT_IMPORT_KIND,
  PROJECT_IMPORT_TEXT,
  projectImportLine,
  projectImportOutcomeLine,
  projectImportState,
  projectImportStateNote,
} from './project-import-view.mjs';
import { INBOX_BACKFILL_KIND, buildBackfillItem } from './project-backfill-view.mjs';

export { answerThereUrl, inboxSessionUrl, pairedAnswerable };
export { INBOX_BACKFILL_KIND };
export {
  INBOX_ANSWERED_KEEP_MS,
  INBOX_FILTERS,
  inboxFilterMatches,
  inboxSections,
} from './inbox-sections.mjs';

export const RELAY_ASK_SOCKET_EVENT = 'relay_ask_updated';
export const INBOX_REMOTE_CHANGED_EVENT = 'inbox_remote_changed';
// A verification waiting on the person (server/services/project-owner-card.mjs).
export const INBOX_VERIFY_KIND = 'owner_verify';
const VERIFY_NOTE_CHARS = 4_000;
const VERIFY_FIELD_CHARS = 200;
// A project import waiting on the person (Confirm or Discard its draft).
export const INBOX_IMPORT_KIND = PROJECT_IMPORT_KIND;
// Verified slices whose commit check stays pending (server/services/project-commit-pending-card.mjs).
export const INBOX_COMMIT_PENDING_KIND = 'commit_pending';
// A project a paired relay moves here (server/services/project-move-offer.mjs).
export const INBOX_MOVE_KIND = 'project_move';
// A Refuse's reason, at most (the server clips it the same).
export const MOVE_NOTE_CHARS = 500;
const MOVE_FIELD_CHARS = 120;
// Projects with the same key or name on paired relays (server/services/project-same-name-scan.mjs).
export const INBOX_SAME_NAME_KIND = 'project_same_name';
// An agent's change to an MCP server, its tools or a secret (server/services/mcp-agent-change-card.mjs).
export const INBOX_MCP_CHANGE_KIND = 'mcp_agent_change';
const MCP_DIFF_SHOWN = 20;
const MCP_DIFF_VALUE_CHARS = 200;
// The pairs the card lists, at most (the server sends no more).
export const SAME_NAME_PAIRS_SHOWN = 20;
// A standing rule an agent proposed (server/services/project-rule-card.mjs).
export const INBOX_RULE_KIND = 'rule_proposal';
// Agents' tags and groups of pipelines (server/services/pipeline-org-agents.mjs).
export const INBOX_PIPELINE_ORG_KIND = 'pipeline_org';
// A repository line an agent proposed (server/services/project-repo-card.mjs).
export const INBOX_REPO_KIND = 'repo_proposal';
// The longest repository URL (the server's PROJECT_LIMITS.url) and branch the card shows or takes.
export const REPO_URL_CHARS = 2000;
export const REPO_BRANCH_CHARS = 200;
// The longest proposed rule, and the longest the owner's edit may be.
export const RULE_PROPOSAL_CHARS = 1000;
// Dropped from an agent's rule before it is shown: control and bidi
// characters, and every character Unicode marks as ignorable (tags,
// variation selectors, fillers); the server drops the same.
const RULE_UNSAFE_CHARS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\p{Default_Ignorable_Code_Point}]/gu;

// The head label of a paired relay's approval card by its `variant`
// (REMOTE_RELAY_APPROVAL_VARIANTS of shared/remote-relay-contract.mjs).
// Worded once, at import: the page's locale is set before the app loads.
export const INBOX_APPROVAL_VARIANT_LABELS = Object.freeze({
  create_session: t('inbox.approval.createSession', 'New session'),
  loop_guard: t('inbox.approval.loopGuard', 'Loop guard'),
  write: t('inbox.approval.write', 'Write'),
  session_settings: t('inbox.approval.sessionSettings', 'Session settings'),
  watch: t('inbox.approval.watch', 'Watch'),
  local_sessions: t('inbox.approval.localSessions', 'Start sessions'),
  agent_right: t('inbox.approval.agentRight', 'Agent right'),
  pipeline_grant: t('inbox.approval.pipelineGrant', 'Pipeline'),
});

function toText(value) {
  return String(value ?? '').trim();
}

function el(doc, tag, className = '', text = null) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

/** An element whose text shows its http(s) URLs as links (a question card's own texts). */
function linkedEl(doc, tag, className, text) {
  return appendLinkedText(doc, el(doc, tag, className), String(text ?? ''));
}

function button(doc, className, label, data = {}) {
  const node = el(doc, 'button', className, label);
  node.type = 'button';
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined && value !== null && value !== '') node.dataset[key] = String(value);
  }
  return node;
}

/** "just now", "5 min", "3 h", "2 d" since `createdAt`. */
export function formatInboxAge(createdAt, now = Date.now()) {
  const at = Date.parse(toText(createdAt));
  if (!Number.isFinite(at)) return '';
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return t('common.time.justNow', 'just now');
  if (minutes < 60) return t('inbox.age.minutes', '{count} min', { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return t('inbox.age.hours', '{count} h', { count: hours });
  return t('inbox.age.days', '{count} d', { count: Math.floor(hours / 24) });
}

/**
 * A load that never runs twice at once, and never misses a change: a call
 * while one runs is answered by that one and asks for one more after it
 * (once, however many calls came meanwhile). Resolves with the last load's
 * result.
 */
export function createCoalescedRefresh(load) {
  let running = null;
  let again = false;
  function refresh() {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      let result;
      try {
        do {
          again = false;
          result = await load();
        } while (again);
        return result;
      } finally {
        running = null;
      }
    })();
    return running;
  }
  return refresh;
}

// The folds a card has: an ask's `Details` and a plan card's `The plan`.
export const INBOX_FOLD_SELECTOR = 'details.inbox-item-detail, details.inbox-plan-body';

/**
 * A fold's key: its card's relay and id, and which fold it is. Every render
 * builds the cards anew, closed; the keys of the open ones carry them over.
 */
export function inboxFoldKey(details) {
  const card = details?.closest?.('.inbox-item');
  const itemId = toText(card?.dataset?.itemId);
  if (!itemId) return '';
  const fold = details.classList?.contains('inbox-plan-body') ? 'plan' : 'detail';
  return `${toText(card.dataset.relayId) || 'self'}\n${itemId}\n${fold}`;
}

/** Notes whether `details` is open in `openFolds` (a Set of fold keys). */
export function noteInboxFold(openFolds, details) {
  const key = inboxFoldKey(details);
  if (!key) return;
  if (details.open) openFolds.add(key);
  else openFolds.delete(key);
}

/** Notes every fold under `root`, as it is now. */
export function captureInboxFolds(openFolds, root) {
  for (const details of root?.querySelectorAll?.(INBOX_FOLD_SELECTOR) || []) noteInboxFold(openFolds, details);
}

/** Opens the folds under `root` that were open before its re-render. */
export function restoreInboxFolds(openFolds, root) {
  for (const details of root?.querySelectorAll?.(INBOX_FOLD_SELECTOR) || []) {
    if (openFolds.has(inboxFoldKey(details))) details.open = true;
  }
}

/**
 * Forgets the folds of items no longer listed (an Inbox load, GET
 * /api/inbox). A relay that did not answer keeps its folds: its items did
 * not leave, they are just not shown.
 */
export function pruneInboxFolds(openFolds, relays, { now = Date.now() } = {}) {
  const listed = new Set();
  const kept = new Set();
  // Every item the load brought, an archived session's included.
  for (const section of inboxSections(relays, { now, filter: { archived: true } })) {
    if (!section.relay.reachable) kept.add(section.relay.id || 'self');
    for (const item of [...section.pending, ...section.closed]) listed.add(`${section.relay.id || 'self'}\n${toText(item.id)}`);
  }
  for (const key of [...openFolds]) {
    const [relayId, itemId] = key.split('\n');
    if (!kept.has(relayId) && !listed.has(`${relayId}\n${itemId}`)) openFolds.delete(key);
  }
}

// Pending and waiting on the person: not an archived session's card, nor
// one whose answer from here is held for its relay.
function waitsOnPerson(item) {
  return toText(item?.status) === 'pending' && !inboxItemArchived(item) && !toText(item?.heldAnswerId);
}

/**
 * Pending items across every relay (the sidebar's badge), whatever the
 * filter; an archived session's card and one answered from here (held for
 * its relay) never count.
 */
export function inboxPendingCount(relays) {
  return (Array.isArray(relays) ? relays : [])
    .reduce((sum, relay) => sum + (Array.isArray(relay?.items) ? relay.items : []).filter(waitsOnPerson).length, 0);
}

/**
 * The sidebar badge: the urgent count, marked, while an urgent item waits;
 * else every pending item. Only asks can be urgent (`urgency: 'now'`); a
 * card a turn waits on or a plan card counts as a normal one.
 */
export function inboxBadge(relays) {
  let pending = 0;
  let urgent = 0;
  for (const relay of Array.isArray(relays) ? relays : []) {
    for (const item of Array.isArray(relay?.items) ? relay.items : []) {
      if (!waitsOnPerson(item)) continue;
      pending += 1;
      if (toText(item.kind) === 'ask' && item.urgency === 'now') urgent += 1;
    }
  }
  if (urgent > 0) return { text: String(urgent), urgent: true, pending, urgentCount: urgent };
  return { text: pending ? String(pending) : '', urgent: false, pending, urgentCount: 0 };
}

function headLine(doc, item, { relay, now, label }) {
  const head = el(doc, 'div', 'inbox-item-head');
  head.append(el(doc, 'span', 'inbox-item-kind', label));
  if (item.urgency === 'now') head.append(el(doc, 'span', 'inbox-item-urgent', t('inbox.card.urgent', 'urgent')));
  if (inboxItemArchived(item)) head.append(el(doc, 'span', 'inbox-item-relay inbox-item-archived', t('inbox.card.archivedSession', 'archived session')));
  const age = formatInboxAge(item.createdAt, now);
  if (age) head.append(el(doc, 'span', 'inbox-item-age', age));
  if (relay && !relay.self) head.append(el(doc, 'span', 'inbox-item-relay', relay.name), buildRelayState(doc, relay, 'inbox-item-relay-state'));
  return head;
}

function sessionLine(doc, item, relay, { withLink = true } = {}) {
  const line = el(doc, 'div', 'inbox-item-session');
  const title = toText(item?.session?.title) || t('common.label.untitledSession', 'Untitled session');
  // A card that belongs to no session (a pipeline run nobody started from a
  // chat; its question names the run): nothing to open.
  if (!toText(item?.session?.id)) {
    line.append(el(doc, 'span', 'inbox-session-title', t('inbox.card.notInSession', 'Not in a session')));
    return line;
  }
  if (withLink && relay?.self) {
    line.append(button(doc, 'inbox-open-session', title, { inboxAction: 'open', sessionId: item?.session?.id }));
  } else if (withLink && relay && !relay.self) {
    const url = inboxSessionUrl(relay.url, item?.session?.id);
    if (url) {
      const link = el(doc, 'a', 'inbox-open-there', title);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      line.append(link);
    } else {
      line.append(el(doc, 'span', 'inbox-session-title', title));
    }
  } else {
    line.append(el(doc, 'span', 'inbox-session-title', title));
  }
  const asker = item?.askedBy;
  if (item?.onBehalf && asker) {
    const name = toText(asker.title) || toText(asker.conversationId);
    const where = toText(asker.relay);
    const who = name && where ? t('inbox.card.askerOnRelay', '{name} on {relay}', { name, relay: where })
      : (name || (where ? t('inbox.card.onRelay', 'on {relay}', { relay: where }) : ''));
    if (who) line.append(el(doc, 'span', 'inbox-item-asker', t('inbox.card.askedBy', 'asked by {who}', { who })));
  }
  return line;
}

function outcomeLine(doc, item, mode = 'inbox') {
  if (item.status === 'dismissed') return el(doc, 'div', 'inbox-item-outcome', t('inbox.outcome.dismissed', 'Dismissed'));
  // Closed by its session's archive (the person withdrew it, or a relay
  // before the archive kept cards): shown, never answered.
  if (mode === 'inbox' && item.status === 'cancelled' && inboxItemArchived(item)) {
    return el(doc, 'div', 'inbox-item-outcome', t('inbox.outcome.withdrawnArchived', 'Withdrawn when its session was archived'));
  }
  // The 📓 panel lists every close of the last day; the Inbox only these two.
  if (mode === 'panel' && item.status === 'withdrawn') return el(doc, 'div', 'inbox-item-outcome', t('inbox.outcome.withdrawn', 'Withdrawn'));
  if (mode === 'panel' && item.status === 'cancelled') return el(doc, 'div', 'inbox-item-outcome', t('inbox.outcome.cancelled', 'Cancelled'));
  if (item.status !== 'answered') return null;
  if (mode === 'panel') {
    // The choice, or the answer's first line.
    const short = toText(item.choice) || toText(String(item.answer || '').split(/\r?\n/).find((line) => line.trim()) || '');
    return el(doc, 'div', 'inbox-item-outcome', t('inbox.outcome.answered', 'Answered: {answer}', { answer: short }));
  }
  const answer = toText(item.answer) || toText(item.choice);
  const via = toText(item.answeredVia);
  return el(doc, 'div', 'inbox-item-outcome', via
    ? t('inbox.outcome.answeredVia', 'Answered: {answer} (from {via})', { answer, via })
    : t('inbox.outcome.answered', 'Answered: {answer}', { answer }));
}

/**
 * "Proposed by <session button> on this relay": the words around the button
 * come from one text, so a language may put them in its own order.
 */
function appendProposedBy(doc, line, sessionButton) {
  const [before, after = ''] = t('inbox.card.proposedByHere', 'Proposed by {session} on this relay').split('{session}');
  line.append(before, sessionButton, after);
}

/** A project card's header line. */
function projectHeader(name) {
  return t('inbox.card.project', 'Project {name}', { name });
}

/** A relay's name, or "that relay" when it has none. */
function relayNameOr(relay) {
  return toText(relay?.name) || t('inbox.paired.thatRelay', 'that relay');
}

/**
 * A paired relay's pending item, answered on that relay by its person:
 * "Open there" opens that relay's web UI on the item's session (`?conv=`),
 * or a note when the relay gave no address.
 */
function openThereActions(doc, item, relay) {
  const url = inboxSessionUrl(relay?.url, item?.session?.id);
  const actions = el(doc, 'div', 'inbox-item-actions');
  if (url) {
    const link = el(doc, 'a', 'inbox-open-there inbox-open-there-button', t('common.action.openThere', 'Open there'));
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.title = t('inbox.remote.answerItOn', 'Answer it on {relay}', { relay: relayNameOr(relay) });
    actions.append(link);
  } else {
    actions.append(el(doc, 'span', 'inbox-item-note', t('inbox.remote.answerOnThatRelay', 'Answer it on that relay.')));
  }
  return actions;
}

/**
 * Whether a paired relay's pending item gets option buttons that open it on
 * that relay in a popup (agent auth §13.2, 1a): the relay says its page
 * takes `?answer=` (answerLink), and the item is an ask, a plain ask_user
 * card with options, or an approval. A plan card, a card with fields and a
 * multi-select card keep "Open there" alone.
 */
export function canAnswerThere(item, relay) {
  if (!relay || relay.self || relay.answerLink !== true) return false;
  if (toText(item?.status) !== 'pending') return false;
  if (!ANSWER_THERE_QID_PATTERN.test(toText(item?.id))) return false;
  const kind = toText(item?.kind);
  if (kind === 'plan' || kind === 'relay_notice' || kind === INBOX_VERIFY_KIND || kind === INBOX_COMMIT_PENDING_KIND || kind === INBOX_IMPORT_KIND || kind === INBOX_MOVE_KIND || kind === INBOX_RULE_KIND || kind === INBOX_REPO_KIND || kind === INBOX_BACKFILL_KIND || kind === INBOX_SAME_NAME_KIND || kind === INBOX_MCP_CHANGE_KIND || item?.structured || item?.multiSelect) return false;
  // A paired relay's approval comes without its choices: one button, the
  // choice is made there.
  if (kind === 'approval') return true;
  return Array.isArray(item?.options) && item.options.some((option) => toText(option));
}

/**
 * The popup buttons of `canAnswerThere`: one per option (that option
 * preselected there, nothing answered by the click), or one "Answer there"
 * for an approval, then "answers on <relay>" and "Open there". Null when no
 * address can be built.
 */
function answerThereActions(doc, item, relay) {
  const options = Array.isArray(item?.options) ? item.options.map(toText).filter(Boolean) : [];
  const relayName = relayNameOr(relay);
  const data = { inboxAction: 'answer-there', relayId: relay?.id, itemId: item?.id };
  const wrap = el(doc, 'div', 'inbox-answer-there');
  const row = el(doc, 'div', 'inbox-item-options');
  if (options.length && toText(item?.kind) !== 'approval') {
    for (const [index, option] of options.entries()) {
      const url = answerThereUrl(relay?.url, item?.id, index);
      if (!url) return null;
      const node = button(doc, 'inbox-choice inbox-answer-there-choice', option, { ...data, option: index, url });
      node.setAttribute('aria-label', t('inbox.remote.optionNewWindow', '{option} (answers on {relay}, in a new window)', { option, relay: relayName }));
      row.append(node);
    }
  } else {
    const url = answerThereUrl(relay?.url, item?.id);
    if (!url) return null;
    const node = button(doc, 'inbox-choice inbox-answer-there-choice', t('inbox.remote.answerThere', 'Answer there'), { ...data, url });
    node.setAttribute('aria-label', t('inbox.remote.answerNewWindow', 'Answer on {relay}, in a new window', { relay: relayName }));
    row.append(node);
  }
  wrap.append(row);
  const actions = openThereActions(doc, item, relay);
  actions.prepend(el(doc, 'span', 'inbox-answer-there-hint', t('inbox.remote.answersOn', 'answers on {relay}', { relay: relayName })));
  wrap.append(actions);
  return wrap;
}

/**
 * "Open there", or the popup buttons and "Open there" when the item can be
 * answered in one; "Open there" alone while an answer from here is held for it.
 */
function remoteActions(doc, item, relay) {
  if (toText(item?.heldAnswerId)) return openThereActions(doc, item, relay);
  return (canAnswerThere(item, relay) && answerThereActions(doc, item, relay)) || openThereActions(doc, item, relay);
}

/** The actions row of a paired relay's card answered here, with "Open there" as a secondary link. */
function pairedActions(doc, actions, item, relay) {
  const link = buildOpenThereLink(doc, item, relay);
  if (link) actions.append(link);
  return actions;
}

/**
 * A question that does not block, as a card: in the Inbox (`mode` "inbox",
 * with its session and relay), in its session ("session") or in the
 * session's 📓 panel ("panel": its Details open). `answerable`: the buttons
 * answer it (this relay's ask, or a paired relay's while the pairing carries
 * answers); a paired relay's ask that is not shows "Open there" instead.
 */
// The relay's switch-off card (system pipeline_access, pipeline-service.mjs):
// its Show diff button opens the change instead of answering.
const ACCESS_CARD_DIFF_OPTION = 'Show diff'; // i18n-ignore: the server's option value, compared

/** A switch-off card of this relay: the pipeline and revision its Show diff opens (data-*), else null. */
function accessCardDiff(item, relay) {
  if (item?.system !== 'pipeline_access' || (relay && !relay.self)) return null;
  const pipeline = item.pipeline;
  if (!toText(pipeline?.id)) return null;
  return {
    pipelineId: toText(pipeline.id),
    ...(Number(pipeline.rev) > 0 ? { pipelineRev: String(pipeline.rev) } : {}),
    ...(Number(pipeline.baseRev) > 0 ? { pipelineBaseRev: String(pipeline.baseRev) } : {}),
    ...(toText(pipeline.scriptId) ? { scriptId: toText(pipeline.scriptId) } : {}),
    ...(Number(pipeline.scriptRev) > 0 ? { scriptRev: String(pipeline.scriptRev) } : {}),
  };
}

export function buildAskCard(doc, item, { relay = null, mode = 'inbox', now = Date.now(), answerable = true } = {}) {
  const card = el(doc, 'article', `inbox-item inbox-ask${mode === 'session' ? ' relay-ask-card' : ''}`);
  card.dataset.itemId = toText(item.id);
  card.dataset.kind = 'ask';
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item.status) || 'pending';
  const label = mode === 'session' ? t('inbox.ask.labelSession', 'Question for you · does not block this session')
    : (mode === 'panel' ? t('inbox.ask.labelPanel', 'Question for you') : t('inbox.kind.question', 'Question'));
  card.append(headLine(doc, item, { relay, now, label }));
  if (mode === 'inbox') card.append(sessionLine(doc, item, relay));
  else if (item.onBehalf && item.askedBy) card.append(sessionLine(doc, item, relay, { withLink: false }));
  card.append(linkedEl(doc, 'p', 'inbox-item-question', item.question || item.prompt || ''));
  const options = Array.isArray(item.options) ? item.options.map(toText).filter(Boolean) : [];
  const recommendation = toText(item.recommendation);
  const recommendedOption = options.find((option) => option === recommendation) || '';
  if (recommendation && !recommendedOption) card.append(linkedEl(doc, 'p', 'inbox-item-recommendation', t('inbox.ask.recommended', 'Recommended: {recommendation}', { recommendation })));
  if (toText(item.detail)) {
    const details = el(doc, 'details', 'inbox-item-detail');
    details.append(el(doc, 'summary', '', t('common.action.details', 'Details')));
    // Plain text, line breaks kept: never parsed as markup; its URLs are links.
    details.append(linkedEl(doc, 'pre', 'inbox-item-detail-text', item.detail));
    if (mode === 'panel') details.open = true;
    card.append(details);
    // A pipeline gate's images, outside the folded detail.
    appendPipelineCardImages(doc, card, item);
  }
  const outcome = outcomeLine(doc, item, mode);
  if (outcome) card.append(outcome);
  // A paired relay's ask this relay may not answer: read-only, "Open there".
  if (item.status === 'pending' && !answerable && relay && !relay.self && mode === 'inbox') {
    card.append(remoteActions(doc, item, relay));
    return card;
  }
  if (item.status === 'pending' && answerable) {
    const data = { relayId: relay?.id || 'self', itemId: item.id };
    // Nothing wakes the archived session: the answer stays on the card, and
    // the session that asked is told when it is live.
    if (mode === 'inbox' && inboxItemArchived(item)) {
      card.append(el(doc, 'p', 'inbox-item-note', t('inbox.ask.archivedNote', 'Its session is archived: the answer stays on this card, and the session that asked is told if it is still live.')));
    }
    if (options.length) {
      const row = el(doc, 'div', 'inbox-item-options');
      // A switch-off card's Show diff opens the change on the pipeline's page; it answers nothing.
      const diffAt = accessCardDiff(item, relay);
      for (const option of options) {
        if (diffAt && option === ACCESS_CARD_DIFF_OPTION) {
          row.append(button(doc, 'inbox-choice inbox-pipeline-diff', option, { ...data, ...diffAt, inboxAction: 'pipeline-diff' }));
          continue;
        }
        const choice = button(doc, `inbox-choice${option === recommendedOption ? ' recommended' : ''}`, option, { ...data, inboxAction: 'choice', choice: option });
        if (option === recommendedOption) {
          choice.append(el(doc, 'span', 'inbox-recommended-tag', t('inbox.ask.recommendedTag', 'recommended')));
          choice.setAttribute('aria-label', t('inbox.ask.recommendedOption', '{option} (recommended)', { option }));
        }
        row.append(choice);
      }
      card.append(row);
    }
    const reply = el(doc, 'div', 'inbox-item-reply');
    const field = el(doc, 'textarea', 'inbox-answer-text');
    field.rows = 2;
    field.placeholder = options.length ? t('inbox.answer.orType', 'Or type an answer…') : t('inbox.answer.yours', 'Your answer…');
    field.setAttribute('aria-label', t('inbox.answer.label', 'Answer'));
    field.dataset.itemId = toText(item.id);
    reply.append(field);
    const actions = el(doc, 'div', 'inbox-item-actions');
    actions.append(button(doc, 'inbox-answer', t('inbox.answer.label', 'Answer'), { ...data, inboxAction: 'answer' }));
    actions.append(button(doc, 'inbox-dismiss', t('common.action.dismiss', 'Dismiss'), { ...data, inboxAction: 'dismiss' }));
    reply.append(relay && !relay.self ? pairedActions(doc, actions, item, relay) : actions);
    card.append(reply);
  }
  return card;
}

/**
 * A card a turn waits on (ask_user) or an approval card, in the Inbox. Here:
 * a plain one is answered like in its session (choices, or typed text); one
 * with fields or several picks opens its session. A paired relay's is
 * answered the same way from here when `paired` (pairedAnswerable), with
 * "Open there" beside; else "Open there".
 */
export function buildCardItem(doc, item, { relay = null, now = Date.now(), paired = false } = {}) {
  const approval = item.kind === 'approval';
  const card = el(doc, 'article', `inbox-item inbox-card${approval ? ' inbox-approval' : ''}`);
  card.dataset.itemId = toText(item.id);
  card.dataset.kind = toText(item.kind) || 'ask_user';
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item.status) || 'pending';
  // A paired relay's approval says what it is about; one from a
  // relay without summaries (0.9.19) keeps the plain text.
  const summary = approval && !relay?.self ? toText(item.summary) : '';
  const variant = toText(item.variant);
  const variantLabel = Object.hasOwn(INBOX_APPROVAL_VARIANT_LABELS, variant) ? INBOX_APPROVAL_VARIANT_LABELS[variant] : '';
  const approvalLabel = t('inbox.kind.approval', 'Approval');
  const kindLabel = summary ? (variantLabel || approvalLabel) : (approval ? approvalLabel : t('inbox.kind.question', 'Question'));
  card.append(headLine(doc, item, { relay, now, label: t('inbox.card.sessionWaits', '{kind} · the session waits', { kind: kindLabel }) }));
  card.append(sessionLine(doc, item, relay));
  if (toText(item.header)) card.append(el(doc, 'div', 'inbox-item-header', item.header));
  if (summary) card.append(el(doc, 'p', 'inbox-item-question inbox-item-summary', t('inbox.card.relaySummary', '{relay} · {summary}', { relay: relayNameOr(relay), summary })));
  // Answered from here, an approval shows its card's text under the summary.
  if ((!summary || paired) && toText(item.question)) card.append(linkedEl(doc, 'p', 'inbox-item-question', item.question));
  else if (!summary && approval) card.append(el(doc, 'p', 'inbox-item-question', t('inbox.card.allowDenyThere', 'An Allow / Deny card on that relay.')));
  const outcome = outcomeLine(doc, item);
  if (outcome) card.append(outcome);
  if (item.status !== 'pending') return card;
  const own = relay?.self === true;
  if (!own && !paired) {
    card.append(remoteActions(doc, item, relay));
    return card;
  }
  const options = Array.isArray(item.options) ? item.options.map(toText).filter(Boolean) : [];
  const data = own
    ? { relayId: 'self', itemId: item.id, sessionId: item?.session?.id, sdkSessionId: item.sdkSessionId || '' }
    : { relayId: relay.id, itemId: item.id };
  if (item.structured || item.multiSelect) {
    const actions = el(doc, 'div', 'inbox-item-actions');
    actions.append(button(doc, 'inbox-open-session-button', t('inbox.card.openToAnswer', 'Open the session to answer'), { inboxAction: 'open', sessionId: item?.session?.id }));
    card.append(actions);
    return card;
  }
  if (options.length) {
    const row = el(doc, 'div', 'inbox-item-options');
    for (const option of options) row.append(button(doc, 'inbox-choice', option, { ...data, inboxAction: 'card-choice', choice: option }));
    card.append(row);
  }
  if (item.allowFreeform !== false || !options.length) {
    const reply = el(doc, 'div', 'inbox-item-reply');
    const field = el(doc, 'textarea', 'inbox-answer-text');
    field.rows = 2;
    field.placeholder = t('inbox.answer.yours', 'Your answer…');
    field.setAttribute('aria-label', t('inbox.answer.label', 'Answer'));
    field.dataset.itemId = toText(item.id);
    reply.append(field);
    const actions = el(doc, 'div', 'inbox-item-actions');
    actions.append(button(doc, 'inbox-answer', t('inbox.answer.label', 'Answer'), { ...data, inboxAction: 'card-answer' }));
    reply.append(own ? actions : pairedActions(doc, actions, item, relay));
    card.append(reply);
  } else if (!own) {
    card.append(pairedActions(doc, el(doc, 'div', 'inbox-item-actions'), item, relay));
  }
  return card;
}

/**
 * A plan card in the Inbox: the plan folded, and the card's own
 * buttons, which act as the card in its session does (a plan-only session
 * asks first). Settled, it says what was chosen. A paired relay's shows its
 * title alone, "Open there"; when `paired` (pairedAnswerable), the plan and
 * its buttons too, with "Open there" beside.
 */
export function buildPlanItem(doc, item, { relay = null, now = Date.now(), paired = false } = {}) {
  const card = el(doc, 'article', 'inbox-item inbox-card inbox-plan');
  card.dataset.itemId = toText(item.id);
  card.dataset.kind = 'plan';
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item.status) || 'pending';
  card.append(headLine(doc, item, { relay, now, label: t('inbox.plan.label', 'Plan · ready for review') }));
  card.append(sessionLine(doc, item, relay));
  card.append(el(doc, 'div', 'inbox-item-header', toText(item.title) || t('inbox.plan.untitled', 'Plan ready for review')));
  const own = relay?.self === true;
  if ((own || paired) && toText(item.body)) {
    const details = el(doc, 'details', 'inbox-plan-body');
    details.append(el(doc, 'summary', '', t('inbox.plan.body', 'The plan')));
    details.append(el(doc, 'div', 'inbox-plan-text', item.body));
    card.append(details);
  }
  if (item.status !== 'pending') {
    const outcome = boardOutcomeLine(item);
    if (outcome) card.append(el(doc, 'div', 'inbox-item-outcome', outcome));
    return card;
  }
  if (!own && !paired) {
    card.append(openThereActions(doc, item, relay));
    return card;
  }
  const recommended = toText(item.recommendedAction).toLowerCase();
  const row = el(doc, 'div', 'inbox-item-options inbox-plan-actions');
  const data = own ? { relayId: 'self', sessionId: item?.session?.id } : { relayId: relay.id, itemId: item.id };
  for (const action of Array.isArray(item.actions) ? item.actions : []) {
    const actionId = toText(action?.id).toLowerCase();
    if (!actionId) continue;
    const node = button(doc, `inbox-choice inbox-plan-action${actionId === recommended ? ' inbox-plan-action-recommended' : ''}`, toText(action?.label) || actionId, {
      ...data, inboxAction: 'plan-action', boardId: item.id, actionId,
    });
    row.append(node);
  }
  card.append(row);
  if (!own) card.append(pairedActions(doc, el(doc, 'div', 'inbox-item-actions'), item, relay));
  return card;
}

/**
 * A verification an agent asked for on an "owner verifies" slice. Here: the
 * agent's evidence and Verify / Reject, with a note (Reject needs one); the
 * buttons carry the slice version the card shows. A paired relay's says what
 * it is about alone, and "Open there" opens that relay's page, whose Inbox
 * holds it.
 */
export function buildVerificationItem(doc, item, { relay = null, now = Date.now() } = {}) {
  const card = el(doc, 'article', 'inbox-item inbox-card inbox-verify');
  card.dataset.itemId = toText(item.id);
  card.dataset.kind = INBOX_VERIFY_KIND;
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item.status) || 'pending';
  card.append(headLine(doc, item, { relay, now, label: t('inbox.verify.label', 'Verify · waits on you') }));
  card.append(el(doc, 'div', 'inbox-item-header', projectHeader(toText(item.projectName) || toText(item.projectKey) || '?')));
  card.append(el(doc, 'p', 'inbox-item-question', [toText(item.sliceKey), toText(item.sliceTitle)].filter(Boolean).join(' · ')));
  const line = el(doc, 'div', 'inbox-item-session');
  const sessionId = toText(item?.session?.id);
  const relayName = toText(item?.requestedBy?.relayName);
  if (relay?.self && sessionId) {
    // The words around the session's button come from one text, in the language's order.
    const [before, after = ''] = t('inbox.verify.askedBySession', 'asked by {session}').split('{session}');
    if (before) line.append(el(doc, 'span', 'inbox-item-asker', before));
    line.append(button(doc, 'inbox-open-session', toText(item.session.title) || t('common.label.untitledSession', 'Untitled session'), { inboxAction: 'open', sessionId }));
    if (after) line.append(el(doc, 'span', 'inbox-item-asker', after));
  } else {
    line.append(el(doc, 'span', 'inbox-item-asker', relayName
      ? t('inbox.verify.askedByAgentOn', 'asked by an agent on {relay}', { relay: relayName })
      : t('inbox.verify.askedByAgent', 'asked by an agent')));
  }
  card.append(line);
  if (!relay?.self) {
    if (item.status === 'pending') card.append(openThereActions(doc, { ...item, session: { id: '' } }, relay));
    return card;
  }
  const evidence = item.evidence && typeof item.evidence === 'object' ? item.evidence : {};
  const details = el(doc, 'details', 'inbox-item-detail inbox-verify-evidence');
  details.append(el(doc, 'summary', '', t('inbox.verify.evidence', 'The agent\'s evidence')));
  // The agent's text: plain, line breaks kept, never parsed as markup.
  // Clipped as the server clips them (project-owner-card.mjs).
  details.append(el(doc, 'pre', 'inbox-item-detail-text', String(evidence.note || '').slice(0, VERIFY_NOTE_CHARS) || t('inbox.verify.noNote', '(no note)')));
  const short = (value) => toText(value).slice(0, VERIFY_FIELD_CHARS);
  if (short(evidence.commit)) details.append(el(doc, 'div', 'inbox-verify-commit', t('inbox.verify.commit', 'Commit {commit}', { commit: short(evidence.commit) })));
  const check = evidence.check && typeof evidence.check === 'object' ? evidence.check : null;
  if (short(check?.result)) {
    details.append(el(doc, 'div', 'inbox-verify-check', short(check.reason)
      ? t('inbox.verify.checkReason', 'Commit check: {result} ({reason})', { result: short(check.result), reason: short(check.reason) })
      : t('inbox.verify.check', 'Commit check: {result}', { result: short(check.result) })));
  }
  details.open = true;
  card.append(details);
  if (item.status !== 'pending') return card;
  const data = { relayId: 'self', itemId: item.id, projectId: item.projectId, version: Number.isInteger(item.version) ? item.version : '' };
  const reply = el(doc, 'div', 'inbox-item-reply');
  const field = el(doc, 'textarea', 'inbox-answer-text');
  field.rows = 2;
  field.placeholder = t('inbox.verify.notePlaceholder', 'A note (Reject needs one)…');
  field.setAttribute('aria-label', t('inbox.verify.note', 'Note'));
  field.dataset.itemId = toText(item.id);
  reply.append(field);
  const actions = el(doc, 'div', 'inbox-item-actions');
  actions.append(button(doc, 'inbox-answer inbox-verify-accept', t('inbox.verify.accept', 'Verify'), { ...data, inboxAction: 'verify' }));
  actions.append(button(doc, 'inbox-dismiss inbox-verify-reject', t('inbox.verify.reject', 'Reject'), { ...data, inboxAction: 'reject' }));
  reply.append(actions);
  card.append(reply);
  return card;
}

/**
 * Verified slices of a project whose commit check stays pending: each with
 * Check again (off, with why, once it cannot answer) and Reopen (the
 * project page's dialog). It goes when the warnings clear; nothing
 * dismisses it. A paired relay's lists the slices alone, with "Open there".
 */
export function buildCommitPendingItem(doc, item, { relay = null, now = Date.now() } = {}) {
  const card = el(doc, 'article', 'inbox-item inbox-card inbox-commit-pending');
  card.dataset.itemId = toText(item.id);
  card.dataset.kind = INBOX_COMMIT_PENDING_KIND;
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item.status) || 'pending';
  card.append(headLine(doc, item, { relay, now, label: t('inbox.commitPending.label', 'Commit check · waits on you') }));
  const short = (value) => toText(value).slice(0, VERIFY_FIELD_CHARS);
  card.append(el(doc, 'div', 'inbox-item-header', projectHeader(short(item.projectName) || short(item.projectKey) || '?')));
  card.append(el(doc, 'p', 'inbox-item-question', toText(item.question)));
  const own = relay?.self === true;
  const list = el(doc, 'ul', 'inbox-commit-pending-slices');
  for (const slice of Array.isArray(item.slices) ? item.slices : []) {
    const row = el(doc, 'li', 'inbox-commit-pending-slice');
    const name = [short(slice?.sliceKey), short(slice?.sliceTitle)].filter(Boolean).join(' · ') || '?';
    row.append(el(doc, 'span', 'inbox-commit-pending-name', short(slice?.reason)
      ? t('inbox.commitPending.sliceReason', '{name} (pending: {reason})', { name, reason: short(slice.reason) })
      : name));
    if (own && toText(slice?.sliceId)) {
      const data = { relayId: 'self', projectId: toText(item.projectId), sliceId: toText(slice.sliceId), sliceKey: short(slice.sliceKey) };
      const actions = el(doc, 'div', 'inbox-item-actions');
      const off = toText(slice?.checkAgain?.off);
      const check = button(doc, 'inbox-choice inbox-commit-pending-check', t('inbox.commitPending.checkAgain', 'Check again'), { ...data, inboxAction: 'commit-check-again' });
      if (off) {
        check.disabled = true;
        check.dataset.off = off;
        check.title = toText(slice.checkAgain.text);
      }
      actions.append(check);
      actions.append(button(doc, 'inbox-choice inbox-commit-pending-reopen', t('common.action.reopen', 'Reopen'), { ...data, inboxAction: 'commit-reopen' }));
      if (off) actions.append(el(doc, 'span', 'inbox-item-note', toText(slice.checkAgain.text)));
      row.append(actions);
    }
    list.append(row);
  }
  const more = Number.isInteger(item.more) && item.more > 0 ? item.more : 0;
  if (more) list.append(el(doc, 'li', 'inbox-commit-pending-more', t('inbox.card.andMore', 'and {count} more', { count: more })));
  card.append(list);
  if (!own && item.status === 'pending') card.append(openThereActions(doc, { ...item, session: { id: '' } }, relay));
  return card;
}

/**
 * A project import: the draft's counts, and Open (the project's page), Open
 * the session, Discard, and Confirm once the importer proposed the draft;
 * before that a line says whether it works, asks, or stopped.
 * Answered here, it says what became of the draft, with "Archive the import
 * session" (and Open after Confirm). A paired relay's says what it is about
 * alone, with "Open there".
 */
export function buildProjectImportItem(doc, item, { relay = null, now = Date.now() } = {}) {
  const card = el(doc, 'article', 'inbox-item inbox-card inbox-import');
  card.dataset.itemId = toText(item.id);
  card.dataset.kind = INBOX_IMPORT_KIND;
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item.status) || 'pending';
  const importState = projectImportState(item);
  card.dataset.importState = importState;
  card.append(headLine(doc, item, { relay, now, label: importState === 'working' ? t('inbox.import.labelWorking', 'Import · working') : t('inbox.import.label', 'Import · waits on you') }));
  if (toText(item.name)) card.append(el(doc, 'div', 'inbox-item-header', projectHeader(toText(item.name))));
  card.append(el(doc, 'p', 'inbox-item-question inbox-import-line', projectImportLine(item)));
  if (!relay?.self || item.forRemote === true) {
    if (item.status === 'pending') card.append(openThereActions(doc, { ...item, session: { id: toText(item.conversationId) } }, relay));
    return card;
  }
  const projectId = toText(item.projectId);
  const sessionId = toText(item.conversationId);
  const data = { relayId: 'self', itemId: item.id, projectId, sessionId };
  const outcome = item.outcome && typeof item.outcome === 'object' ? item.outcome : null;
  if (outcome) {
    card.append(el(doc, 'div', 'inbox-item-outcome', projectImportOutcomeLine(outcome.decision, outcome.key || item.key)));
    const actions = el(doc, 'div', 'inbox-item-actions');
    if (outcome.decision === 'confirm' && projectId) actions.append(button(doc, 'inbox-choice inbox-import-open', t('inbox.import.open', 'Open'), { ...data, inboxAction: 'import-open' }));
    const archiveId = toText(outcome.conversationId) || sessionId;
    if (outcome.archived === true) actions.append(el(doc, 'span', 'inbox-item-note', PROJECT_IMPORT_TEXT.archived));
    else if (archiveId) actions.append(button(doc, 'inbox-choice inbox-import-archive', PROJECT_IMPORT_TEXT.archive, { ...data, sessionId: archiveId, inboxAction: 'import-archive' }));
    if (actions.childNodes.length) card.append(actions);
    return card;
  }
  if (item.status !== 'pending') return card;
  const note = projectImportStateNote(item);
  if (note) card.append(el(doc, 'p', `inbox-item-note inbox-import-${importState}`, note));
  const actions = el(doc, 'div', 'inbox-item-actions');
  if (projectId) actions.append(button(doc, 'inbox-choice inbox-import-open', t('inbox.import.open', 'Open'), { ...data, inboxAction: 'import-open' }));
  if (sessionId) actions.append(button(doc, 'inbox-choice inbox-open-session-button', t('inbox.import.openSession', 'Open the session'), { inboxAction: 'open', sessionId }));
  if (projectId) {
    if (importState === 'proposed') actions.append(button(doc, 'inbox-answer inbox-import-confirm', t('common.action.confirm', 'Confirm'), { ...data, key: toText(item.key), inboxAction: 'import-confirm' }));
    actions.append(button(doc, 'inbox-dismiss inbox-import-discard', t('common.action.discard', 'Discard'), { ...data, key: toText(item.key), inboxAction: 'import-discard' }));
  }
  card.append(actions);
  return card;
}

/**
 * A project a paired relay moves here: what it is and where it comes from,
 * Accept, and Refuse with an optional reason that relay shows. The name, key
 * and relay name are another relay's words: text only, clipped. A paired
 * relay's offer (to that relay) is answered from here when `paired`
 * (pairedAnswerable), with "Open there" beside.
 */
export function buildProjectMoveItem(doc, item, { relay = null, now = Date.now(), paired = false } = {}) {
  const card = el(doc, 'article', 'inbox-item inbox-card inbox-move');
  card.dataset.itemId = toText(item.id);
  card.dataset.kind = INBOX_MOVE_KIND;
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item.status) || 'pending';
  card.append(headLine(doc, item, { relay, now, label: t('inbox.move.label', 'Move · waits on you') }));
  const short = (value) => toText(value).slice(0, MOVE_FIELD_CHARS);
  const from = short(item?.fromRelay?.name) || t('inbox.card.aPairedRelay', 'a paired relay');
  const name = short(item.projectName) || short(item.projectKey) || '?';
  card.append(el(doc, 'div', 'inbox-item-header', projectHeader(name)));
  card.append(el(doc, 'p', 'inbox-item-question', short(item.projectKey)
    ? t('inbox.move.questionKey', 'is moving here from {from} (key {key}). It lands here only when you accept.', { from, key: short(item.projectKey) })
    : t('inbox.move.question', 'is moving here from {from}. It lands here only when you accept.', { from })));
  const own = relay?.self === true;
  if (item.status !== 'pending') return card;
  if (!own && !paired) {
    if (relay) card.append(openThereActions(doc, { ...item, session: { id: '' } }, relay));
    return card;
  }
  const data = { relayId: own ? 'self' : relay.id, itemId: toText(item.id) };
  const reply = el(doc, 'div', 'inbox-item-reply');
  const field = el(doc, 'textarea', 'inbox-answer-text');
  field.rows = 2;
  field.maxLength = MOVE_NOTE_CHARS;
  field.placeholder = t('inbox.move.reasonPlaceholder', 'A reason for {from} (Refuse only, optional)…', { from });
  field.setAttribute('aria-label', t('inbox.move.reason', 'Reason'));
  field.dataset.itemId = toText(item.id);
  reply.append(field);
  const actions = el(doc, 'div', 'inbox-item-actions');
  actions.append(button(doc, 'inbox-answer inbox-move-accept', t('inbox.move.accept', 'Accept'), { ...data, inboxAction: 'move-accept' }));
  actions.append(button(doc, 'inbox-dismiss inbox-move-refuse', t('inbox.move.refuse', 'Refuse'), { ...data, inboxAction: 'move-refuse' }));
  reply.append(own ? actions : pairedActions(doc, actions, item, relay));
  card.append(reply);
  return card;
}

// From here on the edit box's counter is read out.
export const RULE_EDIT_NEAR = 900;
export const RULE_EDIT_LABEL = t('inbox.rule.editLabel', 'The rule as you add it');

/**
 * The edit box's counter for `length` characters: `text` shown, `band`
 * (under, near or at the limit) and `live`, what a screen reader hears when
 * the band changes ('' under it).
 */
// RC3 wrote these counts as en-US; an English UI keeps that ("1,000") in
// any browser locale, a translated UI groups them its own way.
const ruleCountNumber = (value) => (activeLocale() === SOURCE_LOCALE ? value.toLocaleString('en-US') : fmtNumber(value));

export function ruleEditCount(length) {
  const n = Math.max(0, Number(length) || 0);
  const max = ruleCountNumber(RULE_PROPOSAL_CHARS);
  const text = t('inbox.rule.count', '{count} / {max} characters', { count: ruleCountNumber(n), max });
  if (n >= RULE_PROPOSAL_CHARS) return { text, band: 'at', live: t('inbox.rule.countAt', 'The limit is {max} characters.', { max }) };
  if (n >= RULE_EDIT_NEAR) return { text, band: 'near', live: t('inbox.rule.countNear', '{left} characters left of {max}.', { left: ruleCountNumber(RULE_PROPOSAL_CHARS - n), max }) };
  return { text, band: 'under', live: '' };
}

/** A rule card's counter for what its edit box holds now; the live region changes only with the band. */
export function syncRuleEditCount(card) {
  const field = card?.querySelector?.('.inbox-rule-edit textarea');
  const shown = card?.querySelector?.('.inbox-rule-count');
  const live = card?.querySelector?.('.inbox-rule-live');
  if (!field || !shown || !live) return;
  const now = ruleEditCount(field.value.length);
  shown.textContent = now.text;
  shown.dataset.band = now.band;
  if (live.dataset.band !== now.band) {
    live.dataset.band = now.band;
    live.textContent = now.live;
  }
}

// The rule card's own look: Dismiss secondary but not greyed out, the edit
// box's label and counter (the warning colour at the limit).
export const INBOX_RULE_CSS = `
  .inbox-rule .inbox-rule-dismiss { color: var(--text); }
  .inbox-repo .inbox-repo-dismiss { color: var(--text); }
  .inbox-repo-url { overflow-wrap: anywhere; }
  .inbox-repo-edit { display: grid; gap: calc(4px * var(--ui-scale)); }
  .inbox-rule-edit-field { display: grid; gap: calc(2px * var(--ui-scale)); }
  .inbox-rule-edit-label { font-size: var(--fs-meta-sm); color: var(--text); }
  .inbox-rule-count { color: var(--muted); font-size: var(--fs-meta-sm); }
  .inbox-rule-count[data-band="at"] { color: var(--warn); font-weight: 600; }
  .inbox-rule-edit { position: relative; }
  .inbox-rule-live { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
`;

function addRuleStyle(doc) {
  if (!doc?.head || doc.getElementById('inbox-rule-style')) return;
  const style = doc.createElement('style');
  style.id = 'inbox-rule-style';
  style.textContent = INBOX_RULE_CSS;
  doc.head.append(style);
}

/** An agent's proposed rule as the card shows it: text only, unsafe characters dropped, clipped. */
export function ruleProposalText(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').replace(RULE_UNSAFE_CHARS, '').trim().slice(0, RULE_PROPOSAL_CHARS);
}

/**
 * A standing rule an agent proposed for a project of this relay: the rule as
 * proposed, who proposed it, and Add, "Edit and add" (the rule in a box to
 * change first, with Add and Cancel) and Dismiss. The rule, the names and
 * the relay name are an agent's or another relay's words: text only.
 */
export function buildRuleProposalItem(doc, item, { relay = null, now = Date.now() } = {}) {
  addRuleStyle(doc);
  const card = el(doc, 'article', 'inbox-item inbox-card inbox-rule');
  const id = toText(item.id);
  card.dataset.itemId = id;
  card.dataset.kind = INBOX_RULE_KIND;
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item.status) || 'pending';
  card.append(headLine(doc, item, { relay, now, label: t('inbox.rule.label', 'Rule · waits on you') }));
  const short = (value) => ruleProposalText(value).replace(/\s+/g, ' ').slice(0, MOVE_FIELD_CHARS);
  const name = short(item.projectName) || short(item.projectKey) || '?';
  card.append(el(doc, 'div', 'inbox-item-header', projectHeader(name)));
  card.append(el(doc, 'p', 'inbox-item-question', t('inbox.rule.question', 'Add a standing rule to {name}?', { name })));
  const rule = ruleProposalText(item.text);
  card.append(el(doc, 'blockquote', 'inbox-item-question inbox-rule-text', rule));
  const by = item.proposedBy && typeof item.proposedBy === 'object' ? item.proposedBy : {};
  const sessionId = toText(item?.session?.id);
  const title = short(item?.session?.title) || t('inbox.card.aSession', 'a session');
  const line = el(doc, 'div', 'inbox-item-session');
  if (sessionId && relay?.self) {
    appendProposedBy(doc, line, button(doc, 'inbox-open-session', title, { inboxAction: 'open', sessionId }));
  } else {
    line.append(t('inbox.rule.proposedOn', 'Proposed by a session on {relay}', { relay: short(by.relayName) || t('inbox.card.aPairedRelay', 'a paired relay') }));
  }
  card.append(line);
  if (!relay?.self || item.status !== 'pending') return card;
  const data = { relayId: 'self', itemId: id, projectId: toText(item.projectId) };
  const actions = el(doc, 'div', 'inbox-item-actions inbox-rule-actions');
  actions.append(button(doc, 'inbox-answer inbox-rule-add', t('common.action.add', 'Add'), { ...data, inboxAction: 'rule-add' }));
  actions.append(button(doc, 'inbox-choice inbox-rule-edit-open', t('inbox.rule.editAndAdd', 'Edit and add'), { ...data, inboxAction: 'rule-edit' }));
  actions.append(button(doc, 'inbox-dismiss inbox-rule-dismiss', t('common.action.dismiss', 'Dismiss'), { ...data, inboxAction: 'rule-dismiss' }));
  card.append(actions);
  // "Edit and add": folded away until asked for.
  const edit = el(doc, 'div', 'inbox-rule-edit');
  edit.hidden = true;
  const field = el(doc, 'textarea', 'inbox-answer-text');
  field.rows = 3;
  field.maxLength = RULE_PROPOSAL_CHARS;
  field.defaultValue = rule;
  field.value = rule;
  field.dataset.itemId = id;
  // The label names the box; the counter is shown, not read out, and the
  // live region is read out near the limit and at it.
  const label = el(doc, 'label', 'inbox-rule-edit-field');
  label.append(el(doc, 'span', 'inbox-rule-edit-label', RULE_EDIT_LABEL), field);
  const shown = el(doc, 'span', 'inbox-rule-count');
  shown.setAttribute('aria-hidden', 'true');
  const live = el(doc, 'span', 'inbox-rule-live');
  live.setAttribute('aria-live', 'polite');
  const editActions = el(doc, 'div', 'inbox-item-actions');
  editActions.append(button(doc, 'inbox-answer inbox-rule-edit-add', t('common.action.add', 'Add'), { ...data, inboxAction: 'rule-edit-add' }));
  editActions.append(button(doc, 'inbox-choice inbox-rule-edit-cancel', t('common.action.cancel', 'Cancel'), { ...data, inboxAction: 'rule-edit-cancel' }));
  edit.append(label, shown, live, editActions);
  card.append(edit);
  field.addEventListener('input', () => syncRuleEditCount(card));
  syncRuleEditCount(card);
  live.textContent = '';
  return card;
}

/** Opens or closes a rule card's "Edit and add" box. */
export function setRuleEditing(card, editing) {
  const edit = card?.querySelector?.('div.inbox-rule-edit');
  const actions = card?.querySelector?.('.inbox-rule-actions');
  if (!edit || !actions) return null;
  edit.hidden = !editing;
  // The action row's flex display would win over `hidden` alone.
  actions.hidden = !!editing;
  actions.style.display = editing ? 'none' : '';
  syncRuleEditCount(card);
  return edit.querySelector('textarea');
}

/** A proposed repository URL or branch as the card shows it: one line of text, unsafe characters dropped, clipped. */
export function repoLineText(value, max = REPO_URL_CHARS) {
  return String(value ?? '').replace(RULE_UNSAFE_CHARS, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// "<url> on <branch>", or the absence of a line.
function repoLineWords(line) {
  const url = repoLineText(line?.url);
  if (!url) return t('inbox.repo.noneSet', 'no repository set');
  const branch = repoLineText(line?.branch, REPO_BRANCH_CHARS);
  return branch ? t('inbox.repo.urlOnBranch', '{url} on {branch}', { url, branch }) : url;
}

/**
 * A repository line an agent proposed for a project of this relay: the URL
 * and branch as proposed, the line it would replace, who proposed it, and
 * Confirm, Edit (the line in two fields to change first, with Confirm and
 * Cancel) and Dismiss. The URL is shown as text, never as a link; the card
 * keeps the line it was drawn with (`current`), which each answer sends.
 */
export function buildRepoProposalItem(doc, item, { relay = null, now = Date.now() } = {}) {
  addRuleStyle(doc);
  const card = el(doc, 'article', 'inbox-item inbox-card inbox-repo');
  const id = toText(item.id);
  card.dataset.itemId = id;
  card.dataset.kind = INBOX_REPO_KIND;
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item.status) || 'pending';
  const current = item.current && typeof item.current === 'object' && toText(item.current.url)
    ? { url: String(item.current.url), branch: String(item.current.branch ?? '') }
    : null;
  card.dataset.current = JSON.stringify(current);
  card.append(headLine(doc, item, { relay, now, label: t('inbox.repo.label', 'Repository · waits on you') }));
  const short = (value) => repoLineText(value, MOVE_FIELD_CHARS);
  const name = short(item.projectName) || short(item.projectKey) || '?';
  card.append(el(doc, 'div', 'inbox-item-header', projectHeader(name)));
  card.append(el(doc, 'p', 'inbox-item-question', t('inbox.repo.question', 'Use this repository for {name}?', { name })));
  const url = repoLineText(item.url);
  const branch = repoLineText(item.branch, REPO_BRANCH_CHARS);
  const proposed = el(doc, 'div', 'inbox-item-question inbox-repo-line');
  // The words around the two code parts come from one text, in the language's order.
  const parts = t('inbox.repo.urlOnBranch', '{url} on {branch}').split(/(\{url\}|\{branch\})/);
  for (const part of parts) {
    if (part === '{url}') proposed.append(el(doc, 'code', 'inbox-repo-url', url));
    else if (part === '{branch}') proposed.append(el(doc, 'code', 'inbox-repo-branch', branch));
    else if (part) proposed.append(part);
  }
  card.append(proposed);
  card.append(el(doc, 'div', 'inbox-item-detail inbox-repo-current', t('inbox.repo.current', 'Now: {line}. Commit checks use only the confirmed line.', { line: repoLineWords(current) })));
  const sessionId = toText(item?.session?.id);
  const line = el(doc, 'div', 'inbox-item-session');
  if (sessionId && relay?.self) {
    appendProposedBy(doc, line, button(doc, 'inbox-open-session', short(item?.session?.title) || t('inbox.card.aSession', 'a session'), { inboxAction: 'open', sessionId }));
  } else {
    line.append(t('inbox.repo.proposedBy', 'Proposed by {who}', { who: short(item.proposedByText) || t('inbox.repo.agentElsewhere', 'an agent on another relay') }));
  }
  card.append(line);
  if (!relay?.self || item.status !== 'pending') return card;
  const data = { relayId: 'self', itemId: id, projectId: toText(item.projectId) };
  const actions = el(doc, 'div', 'inbox-item-actions inbox-repo-actions');
  actions.append(button(doc, 'inbox-answer inbox-repo-confirm', t('common.action.confirm', 'Confirm'), { ...data, inboxAction: 'repo-confirm' }));
  actions.append(button(doc, 'inbox-choice inbox-repo-edit-open', t('common.action.edit', 'Edit'), { ...data, inboxAction: 'repo-edit' }));
  actions.append(button(doc, 'inbox-dismiss inbox-rule-dismiss inbox-repo-dismiss', t('common.action.dismiss', 'Dismiss'), { ...data, inboxAction: 'repo-dismiss' }));
  card.append(actions);
  // Edit: folded away until asked for.
  const edit = el(doc, 'div', 'inbox-repo-edit');
  edit.hidden = true;
  const field = (name, label, value, max) => {
    const input = el(doc, 'input', 'inbox-repo-field');
    input.type = 'text';
    input.name = name;
    input.maxLength = max;
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.defaultValue = value;
    input.value = value;
    const wrap = el(doc, 'label', 'inbox-rule-edit-field');
    wrap.append(el(doc, 'span', 'inbox-rule-edit-label', label), input);
    return wrap;
  };
  edit.append(field('url', t('inbox.repo.urlField', 'Repository URL'), url, REPO_URL_CHARS), field('branch', t('inbox.repo.branchField', 'Branch'), branch, REPO_BRANCH_CHARS));
  const editActions = el(doc, 'div', 'inbox-item-actions');
  editActions.append(button(doc, 'inbox-answer inbox-repo-edit-confirm', t('common.action.confirm', 'Confirm'), { ...data, inboxAction: 'repo-edit-confirm' }));
  editActions.append(button(doc, 'inbox-choice inbox-repo-edit-cancel', t('common.action.cancel', 'Cancel'), { ...data, inboxAction: 'repo-edit-cancel' }));
  edit.append(editActions);
  card.append(edit);
  return card;
}

/** Opens or closes a repository card's Edit fields; answers the URL field. */
export function setRepoEditing(card, editing) {
  const edit = card?.querySelector?.('div.inbox-repo-edit');
  const actions = card?.querySelector?.('.inbox-repo-actions');
  if (!edit || !actions) return null;
  edit.hidden = !editing;
  actions.hidden = !!editing;
  actions.style.display = editing ? 'none' : '';
  return edit.querySelector('input[name="url"]');
}

/**
 * This relay's own notice of a paired relay's refused claim (origin binding):
 * what happened, a way to the relay's entry in Settings → Relays, Dismiss.
 */
function buildRelayNoticeItem(doc, item, { relay, now }) {
  const card = el(doc, 'article', 'inbox-item inbox-relay-notice');
  card.dataset.kind = 'relay_notice';
  card.dataset.itemId = toText(item.id);
  card.append(headLine(doc, item, { relay, now, label: t('inbox.kind.relayNotice', 'Relay notice') }));
  card.append(el(doc, 'p', 'inbox-item-question', toText(item.question)));
  if (toText(item.detail)) card.append(el(doc, 'p', 'inbox-item-detail', toText(item.detail)));
  const row = el(doc, 'div', 'inbox-item-actions');
  row.append(button(doc, 'inbox-choice inbox-relay-notice-open', t('inbox.relayNotice.openSettings', 'Open Settings → Relays'), { inboxAction: 'relay-settings', relayEntryId: toText(item.relayEntryId) }));
  row.append(button(doc, 'inbox-dismiss inbox-relay-notice-dismiss', t('common.action.dismiss', 'Dismiss'), { inboxAction: 'relay-notice-dismiss', relayEntryId: toText(item.relayEntryId) }));
  card.append(row);
  return card;
}

/** One side of a same-name pair as the card shows it: `key "name"`, or the key alone. */
function sameNameSide(side) {
  const key = toText(side?.key).slice(0, MOVE_FIELD_CHARS);
  const name = toText(side?.name).slice(0, MOVE_FIELD_CHARS);
  if (!name || name === key) return key || '?';
  return `${key || '?'} "${name}"`;
}

/**
 * This relay's own card of projects with the same key or name on paired
 * relays: up to SAME_NAME_PAIRS_SHOWN pairs (each side's key and name, the
 * other relay's name), the count of the rest, and Dismiss. Nothing on it
 * merges, renames or moves. Names and keys are text only.
 */
export function buildSameNameItem(doc, item, { relay = null, now = Date.now() } = {}) {
  const card = el(doc, 'article', 'inbox-item inbox-card inbox-same-name');
  card.dataset.itemId = toText(item.id);
  card.dataset.kind = INBOX_SAME_NAME_KIND;
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item.status) || 'pending';
  card.append(headLine(doc, item, { relay, now, label: t('inbox.kind.sameName', 'Same name') }));
  card.append(el(doc, 'p', 'inbox-item-question', toText(item.question)));
  const pairs = (Array.isArray(item.pairs) ? item.pairs : []).slice(0, SAME_NAME_PAIRS_SHOWN);
  if (pairs.length) {
    const list = el(doc, 'ul', 'inbox-same-name-pairs');
    for (const pair of pairs) {
      const other = toText(pair?.relayName).slice(0, MOVE_FIELD_CHARS) || t('inbox.card.aPairedRelay', 'a paired relay');
      list.append(el(doc, 'li', 'inbox-same-name-pair', t('inbox.sameName.pair', '{here} here, {there} on {relay}', { here: sameNameSide(pair?.here), there: sameNameSide(pair?.there), relay: other })));
    }
    card.append(list);
  }
  const more = Number.isSafeInteger(item.more) && item.more > 0 ? item.more : 0;
  if (more) card.append(el(doc, 'p', 'inbox-item-note inbox-same-name-more', t('inbox.card.andMore', 'and {count} more', { count: more })));
  if (toText(item.detail)) card.append(el(doc, 'p', 'inbox-item-detail', toText(item.detail)));
  if (!relay?.self || item.status !== 'pending') return card;
  const row = el(doc, 'div', 'inbox-item-actions');
  row.append(button(doc, 'inbox-dismiss inbox-same-name-dismiss', t('common.action.dismiss', 'Dismiss'), { relayId: 'self', itemId: toText(item.id), inboxAction: 'same-name-dismiss' }));
  card.append(row);
  return card;
}

/** This relay's own notice of an agent's tags and groups of pipelines: what changed, one line each, Undo and OK. Text only. */
export function buildPipelineOrgItem(doc, item, { relay = null, now = Date.now() } = {}) {
  const card = el(doc, 'article', 'inbox-item inbox-card inbox-pipeline-org');
  card.dataset.itemId = toText(item.id);
  card.dataset.kind = INBOX_PIPELINE_ORG_KIND;
  card.append(headLine(doc, item, { relay, now, label: t('inbox.kind.pipelines', 'Pipelines') }));
  card.append(el(doc, 'p', 'inbox-item-question', toText(item.question)));
  const list = el(doc, 'ul', 'inbox-same-name-pairs');
  for (const line of (Array.isArray(item.lines) ? item.lines : []).slice(0, 21)) list.append(el(doc, 'li', '', toText(line)));
  card.append(list);
  if (!relay?.self) return card;
  const row = el(doc, 'div', 'inbox-item-actions');
  const last = toText(item.lastChangeId);
  row.append(button(doc, 'inbox-choice', t('common.action.undo', 'Undo'), { itemId: toText(item.id), lastChangeId: last, inboxAction: 'pipeline-org-undo' }));
  row.append(button(doc, 'inbox-dismiss', t('inbox.pipelineOrg.ok', 'OK'), { itemId: toText(item.id), lastChangeId: last, inboxAction: 'pipeline-org-ok' }));
  card.append(row);
  return card;
}

/** A diff value as the notice shows it: text as is, the rest as JSON, clipped. */
function mcpDiffValue(value) {
  if (value === null || value === undefined) return '—';
  const shown = typeof value === 'string' ? value : JSON.stringify(value);
  return shown.length > MCP_DIFF_VALUE_CHARS ? `${shown.slice(0, MCP_DIFF_VALUE_CHARS)}…` : shown;
}

/** The lines of a notice's diff: `field: old → new`, or the tool names an accept added, changed and removed. */
export function mcpChangeDiffLines(item) {
  const diff = item?.diff && typeof item.diff === 'object' && !Array.isArray(item.diff) ? item.diff : {};
  if (toText(item?.action) === 'accept') {
    const words = {
      added: t('inbox.mcp.added', 'added: {tools}'),
      changed: t('inbox.mcp.changed', 'changed: {tools}'),
      removed: t('inbox.mcp.removed', 'removed: {tools}'),
    };
    return ['added', 'changed', 'removed']
      .filter((key) => Array.isArray(diff[key]) && diff[key].length)
      .map((key) => words[key].replace('{tools}', diff[key].map(toText).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b }))));
  }
  return Object.entries(diff).slice(0, MCP_DIFF_SHOWN).map(([field, change]) => (
    change && typeof change === 'object' && ('old' in change || 'new' in change)
      ? t('common.sep.label', '{label}: {value}', { label: field, value: `${mcpDiffValue(change.old)} → ${mcpDiffValue(change.new)}` })
      : t('common.sep.label', '{label}: {value}', { label: field, value: mcpDiffValue(change) })));
}

/**
 * This relay's own notice of a change an agent made to its MCP servers: who
 * did what to which server, the diff folded, a way to Settings → MCP servers
 * and Dismiss. All text is plain text.
 */
export function buildMcpChangeItem(doc, item, { relay = null, now = Date.now() } = {}) {
  const card = el(doc, 'article', 'inbox-item inbox-card inbox-mcp-change');
  card.dataset.itemId = toText(item.id);
  card.dataset.kind = INBOX_MCP_CHANGE_KIND;
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item.status) || 'pending';
  card.append(headLine(doc, item, { relay, now, label: t('inbox.kind.mcpChange', 'MCP change') }));
  card.append(el(doc, 'p', 'inbox-item-question', toText(item.question)));
  const lines = mcpChangeDiffLines(item);
  if (lines.length) {
    const fold = el(doc, 'details', 'inbox-mcp-change-diff');
    fold.append(el(doc, 'summary', '', t('inbox.mcp.whatChanged', 'What changed')));
    const list = el(doc, 'ul', 'inbox-mcp-change-lines');
    for (const line of lines) list.append(el(doc, 'li', 'inbox-mcp-change-line', line));
    fold.append(list);
    card.append(fold);
  }
  if (!relay?.self) return card;
  const row = el(doc, 'div', 'inbox-item-actions');
  row.append(button(doc, 'inbox-mcp-change-settings', t('inbox.mcp.openSettings', 'Open MCP servers'), { relayId: 'self', itemId: toText(item.id), inboxAction: 'mcp-change-settings' }));
  row.append(button(doc, 'inbox-dismiss inbox-mcp-change-dismiss', t('common.action.dismiss', 'Dismiss'), { relayId: 'self', itemId: toText(item.id), inboxAction: 'mcp-change-dismiss' }));
  card.append(row);
  return card;
}

function buildKind(doc, item, relay, now, paired) {
  if (item.kind === INBOX_PIPELINE_ORG_KIND) return buildPipelineOrgItem(doc, item, { relay, now });
  if (item.kind === 'relay_notice') return buildRelayNoticeItem(doc, item, { relay, now });
  if (item.kind === INBOX_MCP_CHANGE_KIND) return buildMcpChangeItem(doc, item, { relay, now });
  if (item.kind === INBOX_SAME_NAME_KIND) return buildSameNameItem(doc, item, { relay, now });
  if (item.kind === 'ask') return buildAskCard(doc, item, { relay, now, mode: 'inbox', answerable: relay?.self === true || paired });
  if (item.kind === 'plan') return buildPlanItem(doc, item, { relay, now, paired });
  if (item.kind === INBOX_VERIFY_KIND) return buildVerificationItem(doc, item, { relay, now });
  if (item.kind === INBOX_COMMIT_PENDING_KIND) return buildCommitPendingItem(doc, item, { relay, now });
  if (item.kind === INBOX_IMPORT_KIND) return buildProjectImportItem(doc, item, { relay, now });
  if (item.kind === INBOX_MOVE_KIND) return buildProjectMoveItem(doc, item, { relay, now, paired });
  if (item.kind === INBOX_RULE_KIND) return buildRuleProposalItem(doc, item, { relay, now });
  if (item.kind === INBOX_REPO_KIND) return buildRepoProposalItem(doc, item, { relay, now });
  if (item.kind === INBOX_BACKFILL_KIND) return buildBackfillItem(doc, item, { relay, head: headLine(doc, item, { relay, now, label: t('inbox.backfill.label', 'Backfill · waits on you') }) });
  return buildCardItem(doc, item, { relay, now, paired });
}

/**
 * A card of the Inbox. A paired relay's is answered here when that relay
 * said so (pairedAnswerable); the answer from here held for it, lost or
 * withdrawn shows on it, above its actions, as does why that relay does not
 * take an answer from here (buildRefusalLine).
 */
function buildItem(doc, item, relay, now, pairedAnswers = false) {
  const card = buildKind(doc, item, relay, now, pairedAnswerable(item, relay, pairedAnswers));
  const held = relay && !relay.self ? heldAnswerOf(relay, item) : null;
  const line = held ? buildHeldLine(doc, held, relay, { now }) : (pairedAnswers ? buildRefusalLine(doc, item, relay) : null);
  if (line) {
    const actions = card.querySelector(':scope > .inbox-item-reply, :scope > .inbox-item-actions, :scope > .inbox-answer-there');
    if (actions) actions.before(line);
    else card.append(line);
  }
  return card;
}

// ─── Folds ────────────────────────────────────────────────────────────────────

export const INBOX_FOLD_ALL_LABELS = Object.freeze({
  fold: t('inbox.fold.all', 'Fold all questions'),
  unfold: t('inbox.fold.unfoldAll', 'Unfold all questions'),
});

function chevron(doc) {
  const node = el(doc, 'span', 'inbox-fold-chevron', '›');
  node.setAttribute('aria-hidden', 'true');
  return node;
}

function firstLine(value) {
  return toText(String(value ?? '').split(/\r?\n/).find((line) => line.trim()) || '');
}

/** What a folded card says it is about: its question's first line, else its title. */
export function inboxItemLine(item) {
  if (toText(item?.kind) === INBOX_IMPORT_KIND) return projectImportLine(item);
  return firstLine(item?.question) || firstLine(item?.prompt) || firstLine(item?.summary)
    || firstLine(item?.title) || firstLine(item?.header);
}

function foldedKindLabel(item) {
  const kind = toText(item?.kind);
  if (kind === 'plan') return t('inbox.kind.plan', 'Plan');
  if (kind === 'relay_notice') return t('inbox.kind.relayNotice', 'Relay notice');
  if (kind === INBOX_VERIFY_KIND) return t('inbox.kind.verify', 'Verify');
  if (kind === INBOX_COMMIT_PENDING_KIND) return t('inbox.kind.commitCheck', 'Commit check');
  if (kind === INBOX_IMPORT_KIND) return t('inbox.kind.import', 'Import');
  if (kind === INBOX_MOVE_KIND) return t('inbox.kind.move', 'Move');
  if (kind === INBOX_RULE_KIND) return t('inbox.kind.rule', 'Rule');
  if (kind === INBOX_REPO_KIND) return t('inbox.kind.repository', 'Repository');
  if (kind === INBOX_BACKFILL_KIND) return t('inbox.kind.backfill', 'Backfill');
  if (kind === INBOX_SAME_NAME_KIND) return t('inbox.kind.sameName', 'Same name');
  if (kind === INBOX_PIPELINE_ORG_KIND) return t('inbox.kind.pipelines', 'Pipelines');
  if (kind === INBOX_MCP_CHANGE_KIND) return t('inbox.kind.mcpChange', 'MCP change');
  if (kind !== 'approval') return t('inbox.kind.question', 'Question');
  const variant = toText(item.variant);
  return (toText(item.summary) && Object.hasOwn(INBOX_APPROVAL_VARIANT_LABELS, variant) && INBOX_APPROVAL_VARIANT_LABELS[variant]) || t('inbox.kind.approval', 'Approval');
}

function cardFocusKey(relay, item) {
  return `item:${inboxItemKey(relay?.id, item?.id)}`;
}

/**
 * A card folded to one line: one button that unfolds it, with its kind, the
 * urgent mark, its age, its question's first line and (in the Inbox) its
 * session's title. Nothing on it answers.
 */
export function buildFoldedItem(doc, item, { relay = null, mode = 'inbox', now = Date.now() } = {}) {
  const card = el(doc, 'article', 'inbox-item is-folded');
  card.dataset.itemId = toText(item.id);
  card.dataset.kind = toText(item.kind) || 'ask_user';
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item.status) || 'pending';
  const row = button(doc, 'inbox-item-unfold', null, { inboxView: 'unfold-item', focusKey: cardFocusKey(relay, item) });
  row.setAttribute('aria-expanded', 'false');
  row.title = t('inbox.fold.unfold', 'Unfold');
  row.append(chevron(doc), el(doc, 'span', 'inbox-fold-part inbox-item-kind', foldedKindLabel(item)));
  if (item.urgency === 'now' && toText(item.kind) === 'ask') row.append(el(doc, 'span', 'inbox-fold-part inbox-item-urgent', t('inbox.card.urgent', 'urgent')));
  const age = formatInboxAge(item.createdAt, now);
  if (age) row.append(el(doc, 'span', 'inbox-fold-part inbox-item-age', age));
  const line = inboxItemLine(item);
  if (line) row.append(el(doc, 'span', 'inbox-fold-part inbox-item-line', line));
  if (mode === 'inbox' && item?.session) {
    row.append(el(doc, 'span', 'inbox-fold-part inbox-item-line-session', toText(item.session.title) || t('common.label.untitledSession', 'Untitled session')));
  }
  card.append(row);
  return card;
}

/**
 * A card of the Inbox (`mode` "inbox") or of the 📓 panel ("panel", asks
 * only): folded to one line, or whole with a chevron that folds it.
 */
export function buildInboxCard(doc, item, { relay = null, mode = 'inbox', now = Date.now(), pairedAnswers = false, folded = false } = {}) {
  if (folded) return buildFoldedItem(doc, item, { relay, mode, now });
  const card = mode === 'panel' ? buildAskCard(doc, item, { relay, mode, now }) : buildItem(doc, item, relay, now, pairedAnswers);
  const fold = button(doc, 'inbox-item-fold', null, { inboxView: 'fold-item', focusKey: cardFocusKey(relay, item) });
  fold.setAttribute('aria-expanded', 'true');
  fold.setAttribute('aria-label', t('inbox.fold.thisQuestion', 'Fold this question'));
  fold.title = t('inbox.fold.fold', 'Fold');
  fold.append(chevron(doc));
  card.querySelector(':scope > .inbox-item-head')?.prepend(fold);
  return card;
}

/**
 * ➖ while a card under `root` is unfolded (a click folds them all), ➕ once
 * every one is folded (a click unfolds them); off with no card.
 */
export function syncInboxFoldAll(node, root) {
  if (!node) return;
  const cards = [...(root?.querySelectorAll?.('.inbox-item[data-item-id]') || [])];
  const unfold = cards.length > 0 && cards.every((card) => card.classList.contains('is-folded'));
  const label = unfold ? INBOX_FOLD_ALL_LABELS.unfold : INBOX_FOLD_ALL_LABELS.fold;
  node.textContent = unfold ? '➕' : '➖';
  node.title = label;
  node.setAttribute('aria-label', label);
  node.dataset.foldAll = unfold ? 'unfold' : 'fold';
  node.disabled = cards.length === 0;
}

/** The ➖ button of the Inbox's filter bar and of the 📓 panel's head. */
export function buildFoldAllButton(doc, className = 'inbox-fold-all') {
  const node = button(doc, className, '➖', { inboxView: 'fold-all', focusKey: 'fold-all' });
  node.setAttribute('aria-label', INBOX_FOLD_ALL_LABELS.fold);
  node.title = INBOX_FOLD_ALL_LABELS.fold;
  return node;
}

/** A toggle chip of the filter bar (Unanswered, This relay). */
export function buildFilterChip(doc, label, viewAction, pressed) {
  const chip = button(doc, `inbox-filter-chip${pressed ? ' active' : ''}`, label, { inboxView: viewAction, focusKey: `chip:${viewAction}` });
  chip.setAttribute('aria-pressed', pressed ? 'true' : 'false');
  chip.title = filterResetHint(label);
  return chip;
}

/**
 * A heading of a relay section (h2) or a group sub-section (h3): its name,
 * and, when it has items, a chevron that folds it and its counts.
 */
function sectionHeading(doc, tag, { key, label, labelClass, counts = '', foldable = false, folded = false }) {
  const heading = el(doc, tag, `inbox-section-heading ${tag === 'h2' ? 'inbox-relay-heading' : 'inbox-group-heading'}`);
  const name = el(doc, 'span', labelClass, label);
  if (foldable) {
    const toggle = button(doc, 'inbox-section-fold', null, { inboxView: 'fold-section', sectionKey: key, focusKey: `section:${key}` });
    toggle.setAttribute('aria-expanded', folded ? 'false' : 'true');
    toggle.append(chevron(doc), name);
    heading.append(toggle);
  } else {
    heading.append(name);
  }
  if (counts) heading.append(el(doc, 'span', 'inbox-section-count', counts));
  return heading;
}

/**
 * The Groups picker: a fold (details) with one checkbox per group that has
 * items. None ticked: every group.
 */
function groupsPicker(doc, choices, picked, open) {
  const picker = el(doc, 'details', 'inbox-groups-picker');
  const summary = el(doc, 'summary', `inbox-filter-chip inbox-groups-toggle${picked.size ? ' active' : ''}`, picked.size
    ? t('inbox.filter.groupsPicked', 'Groups ({count}) ▾', { count: picked.size })
    : t('inbox.filter.groups', 'Groups ▾'));
  summary.dataset.focusKey = 'groups';
  summary.title = filterResetHint(summary.textContent);
  picker.append(summary);
  const list = el(doc, 'div', 'inbox-groups-popover');
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', t('inbox.filter.groupsLabel', 'Show these groups'));
  for (const choice of choices) {
    const row = el(doc, 'label', `inbox-groups-choice${choice.id ? '' : ' is-no-group'}`);
    const box = el(doc, 'input', 'inbox-groups-check');
    box.type = 'checkbox';
    box.checked = picked.has(choice.key);
    box.dataset.inboxGroupKey = choice.key;
    box.dataset.focusKey = `group:${choice.key}`;
    row.append(box, el(doc, 'span', 'inbox-groups-label', choice.label));
    list.append(row);
  }
  list.append(el(doc, 'p', 'inbox-groups-hint', t('inbox.filter.groupsHint', 'None ticked: every group.')));
  picker.append(list);
  picker.open = open === true;
  return picker;
}

function filterBar(doc, view, { relays, now, groupsOpen }) {
  const bar = el(doc, 'div', 'inbox-filter');
  const who = el(doc, 'div', 'inbox-filter-who');
  who.setAttribute('role', 'group');
  who.setAttribute('aria-label', t('inbox.filter.show', 'Show'));
  const whoChoices = [
    ['all', t('inbox.filter.all', 'All')],
    ['mine', t('inbox.filter.mine', 'Mine')],
    ['agents', t('inbox.filter.agents', 'Agents')],
  ];
  for (const [value, label] of whoChoices) {
    const option = button(doc, `inbox-filter-option${view.who === value ? ' active' : ''}`, label, { inboxFilter: value, focusKey: `who:${value}` });
    option.setAttribute('aria-pressed', view.who === value ? 'true' : 'false');
    option.title = filterResetHint(label);
    who.append(option);
  }
  bar.append(who, buildFilterChip(doc, t('inbox.filter.unanswered', 'Unanswered'), 'unanswered', view.unanswered));
  // Only with a paired relay listed is there anything to narrow.
  if (relays.some((relay) => relay?.self !== true)) bar.append(buildFilterChip(doc, t('inbox.filter.thisRelay', 'This relay'), 'this-relay', view.thisRelay));
  const choices = inboxGroupChoices(relays, { now, archived: view.archived });
  if (choices.some((choice) => choice.id)) bar.append(groupsPicker(doc, choices, inboxGroupSelection(view.groups, relays, { now, archived: view.archived }), groupsOpen));
  bar.append(buildArchivedToggle(doc, view.archived));
  return bar;
}

/**
 * "Show cards from archived sessions": a checkbox (off by default) that
 * loads the Inbox with the cards of archived sessions too.
 */
export function buildArchivedToggle(doc, checked) {
  const row = el(doc, 'label', `inbox-filter-chip inbox-groups-choice inbox-filter-archived${checked ? ' active' : ''}`);
  const box = el(doc, 'input', 'inbox-archived-check');
  box.type = 'checkbox';
  box.checked = checked === true;
  box.dataset.inboxArchived = '1';
  box.dataset.focusKey = 'archived';
  row.title = filterResetHint();
  row.append(box, el(doc, 'span', 'inbox-archived-label', t('inbox.filter.archived', 'Show cards from archived sessions')));
  return row;
}

function appendParts(doc, host, pending, closed, card) {
  for (const item of pending) host.append(card(item));
  if (!closed.length) return;
  const divider = el(doc, 'div', 'inbox-divider', t('inbox.divider.lastDay', 'Answered in the last day'));
  divider.setAttribute('role', 'separator');
  host.append(divider);
  for (const item of closed) host.append(card(item));
}

/**
 * The whole Inbox: the filter bar, then one section per relay, with a
 * sub-section per group when its items are in more than one. `filter`: "all"
 * / "mine" / "agents", or a view (inbox-view-state.mjs) with its folds, and
 * `groupsOpen` while the Groups picker is open. `pairedAnswers` (GET
 * /api/inbox): a paired relay's asks are answered from here; off (the
 * default), they show read-only with "Open there".
 */
export function renderInbox(doc, { relays = [], filter = 'all', now = Date.now(), loading = false, pairedAnswers = false } = {}) {
  const view = normalizeInboxView(typeof filter === 'string' ? { who: filter } : filter);
  const list = Array.isArray(relays) ? relays : [];
  const foldedItems = new Set(view.foldedItems);
  const foldedSections = new Set(view.foldedSections);
  const root = el(doc, 'section', 'status-view inbox-view');
  root.setAttribute('aria-label', t('inbox.title', 'Inbox'));
  const noMatch = t('inbox.empty.noMatch', 'Nothing matches this filter.');
  const bar = filterBar(doc, view, { relays: list, now, groupsOpen: filter?.groupsOpen === true });
  const foldAll = buildFoldAllButton(doc);
  bar.append(foldAll);
  root.append(bar);
  const filtered = inboxFilterActive(view, list, { now });
  let anything = false;
  // This relay's section already says nothing matches the filter.
  let selfSaidNoMatch = false;
  for (const section of inboxSections(list, { filter: view, now })) {
    const relay = section.relay;
    const relayKey = inboxRelayKey(relay);
    const group = el(doc, 'section', 'inbox-relay');
    group.dataset.relayId = relay.id;
    const title = relay.self ? t('inbox.relay.thisRelay', '{name} (this relay)', { name: relay.name }) : relay.name;
    const shown = section.pending.length + section.closed.length;
    // A paired relay's heading says whether it answers now.
    const heading = (options) => {
      const node = sectionHeading(doc, 'h2', options);
      if (!relay.self) node.append(buildRelayState(doc, relay));
      return node;
    };
    // This relay's answers to it whose card is not drawn here.
    const drawn = new Set([...section.pending, ...section.closed].map((item) => toText(item.id)));
    const held = relay.self ? null : buildHeldList(doc, relay, drawn, { now });
    if (!relay.reachable || !shown) {
      if (!relay.reachable) {
        group.append(heading({ label: title, labelClass: 'inbox-relay-name' }));
        group.append(el(doc, 'p', 'inbox-relay-unreachable', relay.error
          ? t('inbox.relay.unreachableError', 'Not reachable: {error}', { error: relay.error })
          : t('inbox.relay.unreachable', 'Not reachable')));
      } else if (!relay.self && relay.note) {
        group.append(heading({ label: title, labelClass: 'inbox-relay-name' }));
        group.append(el(doc, 'p', 'inbox-empty inbox-relay-note', relay.note));
      } else if (relay.self) {
        // Emptied by a filter, or empty.
        selfSaidNoMatch = !loading && !!section.listed;
        const said = loading ? t('inbox.empty.loading', 'Loading…') : (section.listed ? noMatch : t('inbox.empty.nothing', 'Nothing waits for you here.'));
        group.append(sectionHeading(doc, 'h2', { label: title, labelClass: 'inbox-relay-name' }));
        group.append(el(doc, 'p', 'inbox-empty', said));
      } else if (section.listedPending) {
        // A paired relay whose waiting items a filter hides says so: it
        // never vanishes while something waits there.
        group.append(heading({ label: title, labelClass: 'inbox-relay-name' }));
        group.append(el(doc, 'p', 'inbox-empty', noMatch));
      } else if (held) {
        group.append(heading({ label: title, labelClass: 'inbox-relay-name' }));
      } else {
        continue;
      }
      if (held) group.append(held);
      root.append(group);
      continue;
    }
    anything = true;
    const folded = foldedSections.has(relayKey);
    group.append(heading({
      key: relayKey, label: title, labelClass: 'inbox-relay-name', counts: inboxCountsText(section.pending, section.closed), foldable: true, folded,
    }));
    root.append(group);
    if (folded) continue;
    if (held) group.append(held);
    const card = (item) => {
      const node = buildInboxCard(doc, item, {
        relay, mode: 'inbox', now, pairedAnswers, folded: foldedItems.has(inboxItemKey(relay.id, item.id)),
      });
      // Its group, for the scroll anchor (inbox-ui.js).
      node.dataset.groupId = inboxGroupOf(item)?.id || '';
      return node;
    };
    // All in one group (or none): no sub-heading.
    if (section.groups.length <= 1) {
      appendParts(doc, group, section.pending, section.closed, card);
      continue;
    }
    for (const bucket of section.groups) {
      const sub = el(doc, 'section', `inbox-group${bucket.id ? '' : ' is-no-group'}`);
      sub.dataset.relayId = relay.id;
      sub.dataset.groupId = bucket.id;
      const subFolded = foldedSections.has(bucket.key);
      sub.append(sectionHeading(doc, 'h3', {
        key: bucket.key, label: bucket.name, labelClass: 'inbox-group-name', counts: inboxCountsText(bucket.pending, bucket.closed), foldable: true, folded: subFolded,
      }));
      if (!subFolded) appendParts(doc, sub, bucket.pending, bucket.closed, card);
      group.append(sub);
    }
  }
  if (!anything && filtered && !selfSaidNoMatch) root.append(el(doc, 'p', 'inbox-empty', noMatch));
  syncInboxFoldAll(foldAll, root);
  return root;
}

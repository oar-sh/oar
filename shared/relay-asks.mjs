// Questions that don't block: relay_tool's `ask` puts a question for the
// owner into a session (a card there and in the Inbox) and returns at once;
// the asking session keeps working and is told the answer later, as a relay
// event (question_answered).
//
// One ask is `{ id, kind: 'ask', session, question, options, recommendation,
// detail, urgency, status, answer, choice, createdBy, creator, ... }`. Its
// `status` is pending until the owner answers or dismisses it, or the agent
// that asked withdraws it.
//
// Every text of an ask is written by an agent, possibly on another relay:
// whoever shows it shows it as plain text.
//
// SDK-free and side-effect free: imported by the server, the relay_tool
// contract and the browser.

// The kind a question card carries in /api/relay-questions and the Inbox:
// `ask` (this feature), `approval` (a relay's Allow / Deny card on its own
// agent's call, context.source REMOTE_RELAY_APPROVAL_SOURCE), `ask_user`
// (every other card a turn waits on).
export const RELAY_QUESTION_KINDS = Object.freeze(['ask', 'ask_user', 'approval']);

// The approval card's `context.source`, re-exported by the contract, which
// imports this module (defined here so neither import goes in a circle).
// Stored and sent between relays, so it kept the tool's name from before
// 0.9.18.
export const REMOTE_RELAY_APPROVAL_SOURCE = 'remote_relay';
// The `context.source` of a Claude session's Safety check card: an ask Claude
// Code marks as person-only (claude-sdk-adapter.mjs). Like the approval card,
// it is the user's to answer: never listed to an agent, never answered by
// one, from this relay or another.
export const PERSON_ONLY_QUESTION_SOURCE = 'ClaudeSafetyCheck';
// The Safety check card's `context.kind` for an edit to a file Claude Code
// marks as sensitive (.git/, .claude/, shell rc files, …). The card also
// carries `context.personOnly: true`.
export const SENSITIVE_FILE_QUESTION_KIND = 'sensitive-file';
export const RELAY_QUESTION_CONTEXT_KINDS = Object.freeze([SENSITIVE_FILE_QUESTION_KIND]);
export const RELAY_ASK_KIND = 'ask';

export const RELAY_ASK_URGENCIES = Object.freeze(['normal', 'now']);
export const RELAY_ASK_STATUSES = Object.freeze(['pending', 'answered', 'dismissed', 'withdrawn', 'cancelled']);
// What the Inbox lists under its divider (for answeredKeepMs).
export const RELAY_ASK_CLOSED_STATUSES = Object.freeze(['answered', 'dismissed']);

// Socket event the relay sends on every change of an ask (`{ ask }`) and
// of the Inbox's count (`{ pending }`).
export const RELAY_ASK_SOCKET_EVENT = 'relay_ask_updated';
// Socket event (no payload) the relay sends when the pending items of its
// paired relays' Inboxes changed (remote-inbox-watch-service.mjs).
export const INBOX_REMOTE_CHANGED_EVENT = 'inbox_remote_changed';
// Socket event (no payload) the relay sends when a project of its own changed
// (each tracker write that changes something); the Projects view reloads.
export const PROJECTS_CHANGED_EVENT = 'projects_changed';

// The routes a relay serves its paired relays for asks and the person's
// answers (server/routes/relay-ask-routes.mjs).
export const RELAY_ASK_REMOTE_PATHS = Object.freeze({
  ask: '/api/relay-asks/remote/ask',
  status: '/api/relay-asks/remote/status',
  withdraw: '/api/relay-asks/remote/withdraw',
  answer: '/api/relay-asks/remote/answer',
  dismiss: '/api/relay-asks/remote/dismiss',
  inbox: '/api/relay-asks/remote/inbox',
});

export const RELAY_ASK_LIMITS = Object.freeze({
  questionMax: 500,
  optionsMax: 8,
  optionMax: 120,
  recommendationMax: 300,
  detailMax: 2000,
  // Pending asks one conversation may have asked (for itself and others), and
  // pending asks one session may have open.
  pendingPerConversation: 20,
  // How long an answered or dismissed ask stays in the Inbox, under its divider.
  answeredKeepMs: 24 * 60 * 60_000,
  // Closed asks are kept this long, then pruned.
  closedKeepMs: 7 * 24 * 60 * 60_000,
  // The asking relay looks for answers to its asks on a paired relay this often.
  remotePollMs: 5_000,
  remotePollFailingMs: 30_000,
  listMax: 200,
});

// Ask ids carry this prefix: the question routes tell them from cards by it.
export const RELAY_ASK_ID_PREFIX = 'ask_';

// An archive keeps the session's unanswered asks (POST
// /api/conversation/:id/archive answers `asksKept`; a relay before that
// answers none): relay_tool `archive` says so.
function archiveKeptCount(response) {
  return Math.max(0, Math.trunc(Number(response?.asksKept) || 0));
}

function archiveKeptText(count) {
  return `${count} unanswered card${count === 1 ? '' : 's'} kept`;
}

/** The end of relay_tool archive's summary: ", N unanswered cards kept", or ''. */
export function relayAskArchiveKeptSuffix(response) {
  const kept = archiveKeptCount(response);
  return kept ? `, ${archiveKeptText(kept)}` : '';
}

/** relay_tool archive's fields for the kept cards: `{ asksKept, note }`, or `{}`. */
export function relayAskArchiveKeptFields(response) {
  const kept = archiveKeptCount(response);
  if (!kept) return {};
  return {
    asksKept: kept,
    note: `${archiveKeptText(kept)}: they stay in the Inbox under "Show cards from archived sessions" and can still be answered there.`,
  };
}

export function isRelayAskId(value) {
  return /^ask_[a-z0-9]{6,40}$/.test(String(value ?? '').trim());
}

function toText(value) {
  return String(value ?? '').trim();
}

// Control characters of agent text go; line breaks stay in the detail only.
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]+/g;

function oneLine(value) {
  return String(value ?? '').replace(CONTROLS, ' ').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function multiLine(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').replace(CONTROLS, ' ').replace(/[ \t]+\n/g, '\n').trim();
}

function invalid(error) {
  return { ok: false, error };
}

/**
 * An ask as an agent writes it, checked: `{ ok, value: { question, options,
 * recommendation, detail, urgency } }` or `{ ok:false, error }`. Too long is
 * refused, never cut: the owner decides on the words the agent chose. The
 * recommendation may name an option (matched case-insensitively, then given
 * the option's spelling) or be free text.
 */
export function normalizeRelayAskInput(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const question = oneLine(source.question);
  if (!question) return invalid('ask needs question (the question for the owner, at most 500 characters)');
  if (question.length > RELAY_ASK_LIMITS.questionMax) {
    return invalid(`question is longer than ${RELAY_ASK_LIMITS.questionMax} characters; put the background in detail`);
  }
  let rawOptions = source.options;
  if (rawOptions === undefined || rawOptions === null || rawOptions === '') rawOptions = [];
  if (typeof rawOptions === 'string') rawOptions = rawOptions.split(/\r?\n/);
  if (!Array.isArray(rawOptions)) return invalid('options must be a list of short labels');
  const options = [];
  for (const raw of rawOptions) {
    if (typeof raw !== 'string' && typeof raw !== 'number') return invalid('options must be a list of short labels');
    const label = oneLine(raw);
    if (!label) continue;
    if (label.length > RELAY_ASK_LIMITS.optionMax) return invalid(`an option is longer than ${RELAY_ASK_LIMITS.optionMax} characters: "${label.slice(0, 40)}…"`);
    if (options.some((option) => option.toLowerCase() === label.toLowerCase())) continue;
    options.push(label);
  }
  if (options.length > RELAY_ASK_LIMITS.optionsMax) return invalid(`options takes at most ${RELAY_ASK_LIMITS.optionsMax} labels`);
  let recommendation = oneLine(source.recommendation);
  if (recommendation.length > RELAY_ASK_LIMITS.recommendationMax) {
    return invalid(`recommendation is longer than ${RELAY_ASK_LIMITS.recommendationMax} characters`);
  }
  const named = options.find((option) => option.toLowerCase() === recommendation.toLowerCase());
  if (named) recommendation = named;
  const detail = multiLine(source.detail);
  if (detail.length > RELAY_ASK_LIMITS.detailMax) return invalid(`detail is longer than ${RELAY_ASK_LIMITS.detailMax} characters`);
  const urgency = toText(source.urgency).toLowerCase() || 'normal';
  if (!RELAY_ASK_URGENCIES.includes(urgency)) return invalid(`urgency must be one of: ${RELAY_ASK_URGENCIES.join(', ')}`);
  return { ok: true, value: { question, options, recommendation, detail, urgency } };
}

/**
 * The owner's answer to an ask: `{ ok, value: { answer, choice } }` or
 * `{ ok:false, error }`. `choice` is the option picked (its own spelling),
 * `answer` the text the asker reads: the typed text, else the choice.
 */
export function normalizeRelayAskAnswer(ask, { answer = '', choice = '' } = {}) {
  const options = Array.isArray(ask?.options) ? ask.options : [];
  const wanted = oneLine(choice);
  let picked = '';
  if (wanted) {
    picked = options.find((option) => option.toLowerCase() === wanted.toLowerCase()) || '';
    if (!picked) return invalid(`"${wanted.slice(0, 80)}" is not an option of this question`);
  }
  const text = multiLine(answer).slice(0, RELAY_ASK_LIMITS.detailMax);
  if (!picked && !text) return invalid('An answer needs a choice or some text');
  // A typed text that is an option counts as that choice.
  if (!picked) picked = options.find((option) => option.toLowerCase() === oneLine(text).toLowerCase()) || '';
  return { ok: true, value: { answer: text || picked, choice: picked } };
}

/** True for a Safety check card's context (a formatted question's or a stored request envelope's). */
export function isPersonOnlyQuestion(context) {
  return !!context && typeof context === 'object' && toText(context.source) === PERSON_ONLY_QUESTION_SOURCE;
}

// The `context.source` of a Claude Cloud permission card
// (claude-cloud-session-process.mjs): the person's, like a Safety check.
export const CLOUD_PERMISSION_QUESTION_SOURCE = 'ClaudeCloudPermission';
// The `context.source` of a Copilot tool permission card in ask mode
// (copilot-question-bridge.mjs askToolApproval): Approve / Deny.
export const TOOL_PERMISSION_QUESTION_SOURCE = 'onPermissionRequest';
const PERSON_ONLY_SOURCES = new Set([
  REMOTE_RELAY_APPROVAL_SOURCE,
  PERSON_ONLY_QUESTION_SOURCE,
  CLOUD_PERMISSION_QUESTION_SOURCE,
]);

function cardContext(card) {
  if (!card || typeof card !== 'object') return null;
  if (card.context && typeof card.context === 'object') return card.context;
  // A stored row keeps the context in its request envelope.
  if (typeof card.request === 'string' && card.request) {
    try {
      const envelope = JSON.parse(card.request);
      return envelope && typeof envelope.context === 'object' ? envelope.context : null;
    } catch {
      return null;
    }
  }
  if (card.request && typeof card.request === 'object' && card.request.context && typeof card.request.context === 'object') {
    return card.request.context;
  }
  return null;
}

/**
 * A card only the person may answer or dismiss (agent auth §2.3): an ask
 * (relay_tool `ask`), a relay's Allow / Deny card on its own agent's call
 * (`remote_relay`), a Safety check (sensitive files included), a Claude
 * Cloud permission, and any card whose context says `personOnly: true`.
 * Takes a formatted question, a stored row (context in `request`) or an ask.
 */
export function isPersonOnlyCard(card) {
  if (!card || typeof card !== 'object') return false;
  if (isRelayAskId(card.id) || toText(card.kind) === RELAY_ASK_KIND) return true;
  const context = cardContext(card);
  if (!context) return false;
  if (context.personOnly === true) return true;
  return PERSON_ONLY_SOURCES.has(toText(context.source));
}

/** The kind of a formatted question card (a row of /api/relay-questions). */
export function relayQuestionKind(question) {
  const kind = toText(question?.kind);
  if (RELAY_QUESTION_KINDS.includes(kind)) return kind;
  const context = question && typeof question.context === 'object' && question.context ? question.context : {};
  return toText(context.source) === REMOTE_RELAY_APPROVAL_SOURCE ? 'approval' : 'ask_user';
}

// ─── Answering over the pairing ─────────────────────────────────────────────

// What a paired relay's person may answer from that relay's Inbox, by the
// card's kind, and the pairing permission it needs there (this relay's entry
// for that relay). A Safety check, and any other card marked person-only, is
// answered on its own relay alone: never over the pairing.
export const PAIRED_ANSWER_PERMISSION = Object.freeze({
  ask: 'prompt',
  ask_user: 'prompt',
  plan: 'prompt',
  project_move: 'prompt',
  approval: 'full',
  cloud_permission: 'full',
  safety_check: null,
  person_only: null,
});

/**
 * The kind a question card counts as for an answer over the pairing (not
 * relayQuestionKind's label, which calls a Safety check and a Cloud
 * permission card `ask_user`): `approval` (a relay's Allow / Deny on its own
 * agent's call, or a tool permission card), `cloud_permission`,
 * `safety_check`, `person_only` (any other card marked so) or `ask_user`.
 * Takes a formatted question or a stored row (context in `request`).
 */
export function pairedAnswerKindOf(card) {
  const context = cardContext(card) || {};
  const source = toText(context.source);
  if (source === PERSON_ONLY_QUESTION_SOURCE) return 'safety_check';
  if (source === CLOUD_PERMISSION_QUESTION_SOURCE) return 'cloud_permission';
  if (source === REMOTE_RELAY_APPROVAL_SOURCE || source === TOOL_PERMISSION_QUESTION_SOURCE) return 'approval';
  if (context.personOnly === true) return 'person_only';
  return 'ask_user';
}

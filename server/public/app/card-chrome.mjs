// OAR's own chrome on cards (approvals, questions, plan cards, pipeline
// holds), worded in the person's language from the card's machine keys: its
// kind, its approval variant, a plan action's id, a hold option's action.
//
// The relay keeps sending its English labels. They are the fallback here,
// and a choice's VALUE stays that English text: the relay compares answers
// by text (remote-relay-caller-context.mjs, pipeline-engine.mjs), so a
// caller shows cardChoiceLabel(choice, card) and posts `choice` unchanged.
//
// Never translated: anything an agent or pipeline wrote (titles, questions,
// options, headers of an agent's AskUserQuestion, a pipeline gate's options).
// Only a card OAR itself words (isOarWordedCard) gets its choices and header
// translated; an unknown text stays as it came.

import { t } from './i18n-core.mjs';

// The `context.source` of the cards whose choices and header OAR writes
// (shared/relay-asks.mjs: REMOTE_RELAY_APPROVAL_SOURCE, PERSON_ONLY_QUESTION_SOURCE,
// CLOUD_PERMISSION_QUESTION_SOURCE, TOOL_PERMISSION_QUESTION_SOURCE).
const OAR_CARD_SOURCES = new Set(['remote_relay', 'ClaudeSafetyCheck', 'ClaudeCloudPermission', 'onPermissionRequest']);
// The relay asks' `system` whose options OAR writes. pipeline_gate is not
// here: an owner_gate's options are the pipeline author's.
const OAR_CARD_SYSTEMS = new Set(['pipeline_hold', 'pipeline_stall', 'pipeline_maintainer', 'pipeline_access', 'loop_guard']);

function toText(value) {
  return String(value ?? '').trim();
}

function own(table, key) {
  return Object.hasOwn(table, key) ? table[key] : null;
}

/**
 * True when OAR words the card's choices and header itself: an approval, a
 * permission or safety-check card, or a relay ask of one of OAR's systems.
 * `card` is an Inbox item or a question card ({ kind, system, source,
 * context: { source } }).
 */
export function isOarWordedCard(card) {
  if (!card || typeof card !== 'object') return false;
  if (toText(card.kind) === 'approval') return true;
  if (OAR_CARD_SYSTEMS.has(toText(card.system))) return true;
  const source = toText(card.source) || toText(card.context?.source);
  return OAR_CARD_SOURCES.has(source);
}

// ─── The card's kind and an approval's variant ─────────────────────────────

const KIND_LABELS = Object.freeze({
  approval: () => t('cards.kind.approval', 'Approval'),
  ask: () => t('cards.kind.question', 'Question'),
  ask_user: () => t('cards.kind.question', 'Question'),
  question: () => t('cards.kind.question', 'Question'),
  plan: () => t('cards.kind.plan', 'Plan'),
});

/** The card's kind as a person reads it; an unknown kind is a Question. */
export function cardKindLabel(kind) {
  const label = own(KIND_LABELS, toText(kind));
  return label ? label() : t('cards.kind.question', 'Question');
}

// A paired relay's approval by its `variant` (REMOTE_RELAY_APPROVAL_VARIANTS
// of shared/remote-relay-contract.mjs), the words of the web Inbox.
const VARIANT_LABELS = Object.freeze({
  create_session: () => t('serverCommon.approval.newSession', 'New session'),
  loop_guard: () => t('serverCommon.approval.loopGuard', 'Loop guard'),
  write: () => t('cards.variant.write', 'Write'),
  session_settings: () => t('serverCommon.approval.sessionSettings', 'Session settings'),
  watch: () => t('cards.variant.watch', 'Watch'),
  local_sessions: () => t('serverCommon.approval.startSessions', 'Start sessions'),
  agent_right: () => t('serverCommon.approval.agentRight', 'Agent right'),
  pipeline_grant: () => t('cards.variant.pipelineGrant', 'Pipeline'),
});

/** The variants OAR has a label for. */
export const CARD_VARIANTS = Object.freeze(Object.keys(VARIANT_LABELS));

/** An approval's variant label, or '' for a variant OAR does not know. */
export function approvalVariantLabel(variant) {
  const label = own(VARIANT_LABELS, toText(variant));
  return label ? label() : '';
}

// ─── The header OAR puts on its own cards ───────────────────────────────────

// remote-relay-caller-context.mjs (APPROVAL_HEADER, LOCAL_SESSIONS_HEADER,
// WATCH_HEADER, AGENT_RIGHT_HEADER, PIPELINE_GRANT_HEADER, BROWSER_HEADER) and
// claude-sdk-adapter.mjs (the Safety check card).
const HEADER_LABELS = Object.freeze({
  'Remote relay': () => t('cards.header.remoteRelay', 'Remote relay'),
  'Agent sessions': () => t('cards.header.agentSessions', 'Agent sessions'),
  'Relay events': () => t('cards.header.relayEvents', 'Relay events'),
  'Agent rights': () => t('cards.header.agentRights', 'Agent rights'),
  Pipeline: () => t('cards.header.pipeline', 'Pipeline'),
  Browser: () => t('cards.header.browser', 'Browser'),
  'Safety check': () => t('cards.header.safetyCheck', 'Safety check'),
});

/** The card's header as shown: OAR's own header translated, any other as it came. */
export function cardHeaderLabel(header, card) {
  const text = toText(header);
  if (!text || !isOarWordedCard(card)) return text;
  const label = own(HEADER_LABELS, text);
  return label ? label() : text;
}

// ─── Choices ────────────────────────────────────────────────────────────────

// Every fixed choice OAR words, by its English (the value the relay compares).
const CHOICE_LABELS = Object.freeze({
  Allow: () => t('cards.choice.allow', 'Allow'),
  'Allow once': () => t('cards.choice.allowOnce', 'Allow once'),
  'Allow for this session': () => t('cards.choice.allowSession', 'Allow for this session'),
  'Always allow': () => t('cards.choice.alwaysAllow', 'Always allow'),
  Deny: () => t('cards.choice.deny', 'Deny'),
  No: () => t('cards.choice.no', 'No'),
  Approve: () => t('cards.choice.approve', 'Approve'),
  'Leave held': () => t('cards.choice.leaveHeld', 'Leave held'),
  'Stop run': () => t('cards.choice.stopRun', 'Stop run'),
  'Retry this item': () => t('cards.choice.retryItem', 'Retry this item'),
  'Drop this item and go on': () => t('cards.choice.dropItem', 'Drop this item and go on'),
  'Continue (20 more)': () => t('cards.choice.continueMore', 'Continue (20 more)'),
  'Keep waiting': () => t('cards.choice.keepWaiting', 'Keep waiting'),
  'Cancel step': () => t('cards.choice.cancelStep', 'Cancel step'),
  'Check again': () => t('cards.choice.checkAgain', 'Check again'),
  'Turn on again': () => t('cards.choice.turnOnAgain', 'Turn on again'),
  'Show diff': () => t('cards.choice.showDiff', 'Show diff'),
});

// A pipeline hold's options that name a segment (pipeline-engine.mjs holdOptions).
const SEGMENT_CHOICES = Object.freeze([
  [/^Send back to (.+)$/, (segment) => t('cards.choice.sendBack', 'Send back to {segment}', { segment })],
  [/^Retry (.+)$/, (segment) => t('cards.choice.retrySegment', 'Retry {segment}', { segment })],
]);

function oarChoiceLabel(text, { segments = false } = {}) {
  const fixed = own(CHOICE_LABELS, text);
  if (fixed) return fixed();
  if (!segments) return '';
  for (const [pattern, label] of SEGMENT_CHOICES) {
    const match = pattern.exec(text);
    if (match) return label(match[1]);
  }
  return '';
}

/**
 * The label to show for one of the card's choices. On a card OAR words, its
 * fixed choices are translated; everything else shows as written. The value
 * to post stays `choice` itself.
 */
export function cardChoiceLabel(choice, card) {
  const text = String(choice ?? '');
  if (!isOarWordedCard(card)) return text;
  return oarChoiceLabel(text.trim(), { segments: toText(card?.system) === 'pipeline_hold' }) || text;
}

// A pipeline hold entry's options carry their `action` (pipeline-engine.mjs).
const HOLD_ACTION_LABELS = Object.freeze({
  continue: () => t('cards.choice.continueMore', 'Continue (20 more)'),
  stop: () => t('cards.choice.stopRun', 'Stop run'),
  retry_item: () => t('cards.choice.retryItem', 'Retry this item'),
  drop_item: () => t('cards.choice.dropItem', 'Drop this item and go on'),
  keep_waiting: () => t('cards.choice.keepWaiting', 'Keep waiting'),
  cancel_step: () => t('cards.choice.cancelStep', 'Cancel step'),
});

/**
 * A hold option's label from its action ({ label, action, segment }), for the
 * run viewer; the label stays the value it posts. An option without a known
 * action shows its label.
 */
export function holdOptionLabel(option) {
  const english = toText(option?.label);
  const action = toText(option?.action);
  const fixed = own(HOLD_ACTION_LABELS, action);
  if (fixed) return fixed();
  if (action === 'send_back' && toText(option?.segment)) return t('cards.choice.sendBack', 'Send back to {segment}', { segment: toText(option.segment) });
  if (action === 'retry_step') return oarChoiceLabel(english, { segments: true }) || english;
  return english;
}

// ─── Recommended ────────────────────────────────────────────────────────────

/** The tag on the recommended choice's button. */
export function recommendedTag() {
  return t('cards.recommended.tag', 'recommended');
}

/** The recommended choice's accessible name, its shown label first. */
export function recommendedAriaLabel(label) {
  return t('cards.recommended.aria', '{choice} (recommended)', { choice: String(label ?? '') });
}

/** The line for a recommendation that is none of the choices (shown as written). */
export function recommendedLine(recommendation, card) {
  return t('cards.recommended.line', 'Recommended: {choice}', { choice: cardChoiceLabel(recommendation, card) });
}

// ─── Plan cards ─────────────────────────────────────────────────────────────

// shared/plan-board-actions.mjs PLAN_BOARD_LABELS, by action id.
const PLAN_ACTION_LABELS = Object.freeze({
  approve_only: () => t('cards.plan.approveOnly', 'Approve plan'),
  autopilot: () => t('cards.plan.autopilot', 'Implement in autopilot'),
  autopilot_fleet: () => t('cards.plan.autopilotFleet', 'Implement with autopilot fleet'),
  interactive: () => t('cards.plan.interactive', 'Stop here and prompt myself'),
  exit_only: () => t('cards.plan.exitOnly', 'Stop here'),
});

/** A plan action's label by its id; an id OAR does not know shows `english`. */
export function planActionLabel(id, english = '') {
  const label = own(PLAN_ACTION_LABELS, toText(id).toLowerCase());
  return label ? label() : String(english ?? '');
}

const PLAN_TITLE_DEFAULT = 'Plan ready for review'; // i18n-ignore: the relay's fixed title, compared to tell it from an agent's

/** A plan card's title: OAR's default title translated, an agent's as written. */
export function planTitleLabel(title) {
  const text = toText(title);
  if (!text || text === PLAN_TITLE_DEFAULT) return t('cards.plan.title', 'Plan ready for review');
  return text;
}

// ─── One entry point by machine keys ────────────────────────────────────────

/**
 * OAR's label for a card's (kind, variant, action): a plan action
 * ('plan', _, id), an approval's variant ('approval', variant), a hold
 * option ('hold', _, { label, action, segment }), or the kind itself.
 * `english` is what shows when OAR has no label for the keys.
 */
export function cardChrome(kind, variant = '', action = null, english = '') {
  const k = toText(kind);
  if (k === 'plan' && action) return planActionLabel(action, english);
  if (k === 'hold' && action && typeof action === 'object') return holdOptionLabel(action);
  if (k === 'approval' && toText(variant)) return approvalVariantLabel(variant) || String(english || '') || cardKindLabel(k);
  if (own(KIND_LABELS, k)) return cardKindLabel(k);
  return String(english ?? '');
}

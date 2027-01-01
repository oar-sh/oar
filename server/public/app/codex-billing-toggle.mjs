// The composer's billing toggle for a Codex chat: ChatGPT plan | API key.
// Pure and DOM-free: what the toggle shows, from the chat's provider, what
// the relay said of its billing (`billing`, GET /api/conversation and the
// `conversation_billing` socket event) and whether the chat works now.
//
// A switch is made between turns: the relay restarts the chat's Codex process
// on the other billing and answers once the chat continues there.

import { t } from './i18n-core.mjs';

export const CODEX_BILLING_PLAN = 'codex-plan';
export const CODEX_BILLING_KEY = 'openai-codex';

// The help lines say each side's cost as the Settings switches do. The texts
// are read when shown (getters), in the language of that moment.
export const CODEX_BILLING_TOGGLE_OPTIONS = Object.freeze([
  Object.freeze({
    value: CODEX_BILLING_PLAN,
    get label() { return t('providers.codexBilling.plan', 'ChatGPT plan'); },
    get help() { return t('providers.codexBilling.planHelp', 'Uses your ChatGPT plan limits (5-hour and weekly, shared with ChatGPT). No API charges.'); },
  }),
  Object.freeze({
    value: CODEX_BILLING_KEY,
    get label() { return t('providers.codexBilling.key', 'API key'); },
    get help() { return t('providers.codexBilling.keyHelp', 'Billed per call to your API key.'); },
  }),
]);

export function codexBillingBusyText() {
  return t('providers.codexBilling.busy', 'A turn or a background command runs in this chat. Switch when it has finished, or stop it first.');
}

export function codexBillingInFlightText() {
  return t('providers.codexBilling.switching', 'Switching…');
}

const notAllowedText = () => t('providers.codexBilling.notAllowed', 'The relay does not allow this switch now.');

// The relay's refusals that describe a moment, not a state: the page knows
// itself whether the chat works now, and the relay checks again at the press.
const MOMENT_CODES = new Set([
  'CODEX_BILLING_TURN_RUNNING',
  'CODEX_BILLING_BACKGROUND_RUNNING',
  'CODEX_BILLING_SWITCHING',
]);

// The relay's refusals after which a side stays closed until the next billing
// event: pressing again would get the same answer.
export const CODEX_BILLING_CLOSING_REFUSALS = Object.freeze([
  'CODEX_BILLING_PLAN_NOT_READY',
  'CODEX_BILLING_KEY_NOT_READY',
  'CODEX_BILLING_CAP_REACHED',
  'CODEX_BILLING_MODEL_UNAVAILABLE',
  'CODEX_BILLING_ARCHIVED',
]);

export function normalizeCodexBilling(value) {
  const billing = String(value || '').trim().toLowerCase();
  return billing === CODEX_BILLING_PLAN || billing === CODEX_BILLING_KEY ? billing : '';
}

function optionOf(billing) {
  return CODEX_BILLING_TOGGLE_OPTIONS.find((option) => option.value === billing) || null;
}

/** "ChatGPT plan" / "API key", or '' for another billing. */
export function codexBillingLabel(billing) {
  return optionOf(normalizeCodexBilling(billing))?.label || '';
}

/**
 * The toggle for one chat:
 * `{ visible, current, options: [{ value, label, help, pressed, available, reason }],
 *    status, statusKind }`.
 *
 * Shown in a Codex chat (either billing) whose relay said its billing and
 * said both sides ready (`billing.ready`); hidden otherwise. `busy` is a turn
 * or a background command running in the chat; `inFlight` a switch this page
 * sent and has no answer for yet. The status line is the pressed side's cost.
 */
export function codexBillingToggleModel({
  providerType = '',
  billing = null,
  busy = false,
  inFlight = false,
} = {}) {
  const hidden = { visible: false, current: '', options: [], status: '', statusKind: '' };
  const chatProvider = normalizeCodexBilling(providerType);
  if (!chatProvider || !billing || typeof billing !== 'object') return hidden;
  const ready = billing.ready && typeof billing.ready === 'object' ? billing.ready : {};
  if (ready[CODEX_BILLING_PLAN] !== true || ready[CODEX_BILLING_KEY] !== true) return hidden;
  const current = normalizeCodexBilling(billing.provider) || chatProvider;
  const switchable = billing.switchable && typeof billing.switchable === 'object' ? billing.switchable : {};
  const target = normalizeCodexBilling(switchable.to);
  const code = String(switchable.code || '').trim().toUpperCase();
  const switching = inFlight || !!billing.pending;
  // What the relay said stands, except a refusal for a moment that has passed.
  const refused = switchable.allowed !== true && !MOMENT_CODES.has(code);
  let closedReason = '';
  if (switching) closedReason = t('providers.codexBilling.onItsWay', 'A switch is on its way.');
  else if (busy) closedReason = codexBillingBusyText();
  else if (refused) closedReason = String(switchable.reason || '').trim() || notAllowedText();
  const options = CODEX_BILLING_TOGGLE_OPTIONS.map((option) => {
    const pressed = option.value === current;
    const closed = !pressed && (closedReason !== '' || option.value !== target);
    return {
      value: option.value,
      label: option.label,
      help: option.help,
      pressed,
      available: !closed,
      reason: closed ? (closedReason || notAllowedText()) : '',
    };
  });
  let status = optionOf(current)?.help || '';
  let statusKind = '';
  if (switching) {
    status = codexBillingInFlightText();
    statusKind = 'pending';
  } else if (busy) {
    status = codexBillingBusyText();
    statusKind = 'pending';
  } else if (refused && code === 'CODEX_BILLING_CAP_REACHED') {
    status = String(switchable.reason || '').trim() || status;
    statusKind = 'warning';
  }
  return { visible: true, current, options, status, statusKind };
}

/** The notice after a switch the relay accepted. */
export function codexBillingSwitchedText(to) {
  const option = optionOf(normalizeCodexBilling(to));
  return option ? t('providers.codexBilling.switched', 'This chat runs on the {billing} from the next turn. {help}', { billing: option.label, help: option.help }) : '';
}

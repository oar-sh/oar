// The composer's billing toggle of a Codex chat (codex-billing-toggle.mjs) on
// the page: ChatGPT plan | API key, drawn into the billing field of the ⚙
// panel (claude-billing-toggle-ui.js owns the row and asks here first). A
// press moves the open chat to the other side through the relay's billing
// route; the relay answers once the chat continues there, or says why not.

import { errorText, switchConversationBilling } from './api-client.js';
import {
  CODEX_BILLING_CLOSING_REFUSALS,
  CODEX_BILLING_KEY,
  codexBillingSwitchedText,
  codexBillingToggleModel,
  normalizeCodexBilling,
} from './codex-billing-toggle.mjs';
import { t } from './i18n-core.mjs';
import { noteTakenPreferences } from './conversation-preferences.mjs';
import { conversations, currentConvId, showTransientRelayNotice } from './store.js';
import { conversationBillingState, setConversationBilling } from './usage-limit-ui.js';

// The chat header's title carries `data-working` while the open chat runs a
// turn or a background command: the toggle follows it.
const TITLE_ID = 'chat-title';
const WORKING_ATTRIBUTE = 'data-working';

// The pressed side's colour: the page's style sheet names only the Claude sides.
const PRESSED_BACKGROUND = Object.freeze({
  'codex-plan': 'var(--accent)',
  [CODEX_BILLING_KEY]: 'var(--provider-openai)',
});

const CLOSING_REFUSALS = new Set(CODEX_BILLING_CLOSING_REFUSALS);

let deps = {};
let redraw = () => {};
let titleObserver = null;
const inFlightConversationIds = new Set();

function conversationProvider(conversationId) {
  const conversation = conversations[conversationId] || null;
  return String(conversation?.runtimeProviderType || conversation?.runtime_provider_type || '').trim().toLowerCase();
}

function chatWorks() {
  return document.getElementById(TITLE_ID)?.hasAttribute(WORKING_ATTRIBUTE) === true;
}

/** Whether the chat's billing is one of the two Codex sides. */
export function isCodexBillingChat(conversationId) {
  return normalizeCodexBilling(conversationProvider(conversationId)) !== '';
}

/** A switch changed the chat's provider: the model list, the lock note and the list pill follow. */
export function followCodexBilling(conversationId, billing) {
  const provider = normalizeCodexBilling(billing?.provider);
  if (!provider) return false;
  const conversation = conversations[conversationId];
  if (!conversation || conversationProvider(conversationId) === provider) return true;
  conversations[conversationId] = { ...conversation, runtimeProviderType: provider };
  try { deps.onConversationProviderChanged?.(conversationId, provider); } catch {}
  return true;
}

function optionButton(option, conversationId) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'claude-billing-option';
  button.dataset.billing = option.value;
  button.textContent = option.label;
  button.setAttribute('aria-pressed', option.pressed ? 'true' : 'false');
  if (option.pressed) button.style.background = PRESSED_BACKGROUND[option.value] || '';
  // Not `disabled`: a press on a closed side says why (a phone has no tooltip).
  if (!option.pressed && !option.available) button.setAttribute('aria-disabled', 'true');
  button.title = option.reason || option.help;
  button.addEventListener('click', (event) => {
    event.preventDefault();
    if (option.pressed) return;
    if (!option.available) {
      showTransientRelayNotice(option.reason, 7000);
      return;
    }
    void switchCodexBilling(conversationId, option.value);
  });
  return button;
}

/**
 * Draws the Codex toggle into `row` when the open chat is a Codex chat;
 * answers whether the row is this module's (drawn or hidden by it).
 */
export function renderCodexBillingToggle(row, conversationId, { shared = false } = {}) {
  if (!row || !conversationId || !isCodexBillingChat(conversationId)) return false;
  const model = shared
    ? { visible: false }
    : codexBillingToggleModel({
      providerType: conversationProvider(conversationId),
      billing: conversationBillingState(conversationId),
      busy: chatWorks(),
      inFlight: inFlightConversationIds.has(conversationId),
    });
  if (!model.visible) {
    row.hidden = true;
    row.replaceChildren();
    delete row.dataset.billing;
    return true;
  }
  const label = document.createElement('span');
  label.className = 'claude-billing-label';
  label.id = 'claude-billing-toggle-label';
  label.textContent = t('providers.codexBilling.label', 'Billing');
  const group = document.createElement('div');
  group.className = 'claude-billing-options';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-labelledby', 'claude-billing-toggle-label');
  group.append(...model.options.map((option) => optionButton(option, conversationId)));
  const status = document.createElement('span');
  status.className = 'claude-billing-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.textContent = model.status;
  if (model.statusKind) status.dataset.kind = model.statusKind;
  row.replaceChildren(label, group, status);
  row.dataset.billing = model.current;
  row.hidden = false;
  return true;
}

// A refusal carries no billing: the side it refused is closed here with the
// relay's reason until the chat's next billing word.
function closeRefusedSide(conversationId, to, result) {
  const code = String(result?.code || '').trim().toUpperCase();
  if (!CLOSING_REFUSALS.has(code)) return;
  const known = conversationBillingState(conversationId);
  if (!known || String(known.switchable?.to || '') !== to) return;
  setConversationBilling(conversationId, {
    ...known,
    switchable: { to, allowed: false, code, reason: String(result?.error || '').trim() || null },
  });
}

/** Moves a chat to `to` ('codex-plan' | 'openai-codex'); answers the relay's result. */
export async function switchCodexBilling(conversationId, to) {
  const id = String(conversationId || '').trim();
  if (!id || inFlightConversationIds.has(id)) return null;
  inFlightConversationIds.add(id);
  redraw();
  let result = null;
  try {
    result = await switchConversationBilling(id, { to, by: 'user' });
  } finally {
    inFlightConversationIds.delete(id);
  }
  if (!result?.ok) {
    showTransientRelayNotice(t('providers.codexBilling.notSwitched', 'Not switched: {error}', { error: errorText(result) || t('providers.codexBilling.relayRefused', 'the relay refused it.') }), 7000);
    closeRefusedSide(id, to, result);
    redraw();
    return result;
  }
  // A transcript answer asked before the switch must not put the older side back.
  if (result.provider) noteTakenPreferences(id, { runtimeProviderType: result.provider, ...(result.billing ? { billing: result.billing } : {}) });
  if (result.billing) setConversationBilling(id, result.billing);
  else followCodexBilling(id, { provider: result.provider });
  if (result.changed) showTransientRelayNotice(codexBillingSwitchedText(result.provider), 6000);
  redraw();
  return result;
}

/** `options.redraw` draws the billing row again; the rest as the Claude toggle's. */
export function initCodexBillingToggle(options = {}) {
  deps = options && typeof options === 'object' ? options : {};
  redraw = typeof deps.redraw === 'function' ? deps.redraw : () => {};
  titleObserver?.disconnect?.();
  titleObserver = null;
  const title = typeof document === 'undefined' ? null : document.getElementById(TITLE_ID);
  if (!title || typeof MutationObserver !== 'function') return;
  titleObserver = new MutationObserver(() => {
    if (isCodexBillingChat(String(currentConvId || '').trim())) redraw();
  });
  titleObserver.observe(title, { attributes: true, attributeFilter: [WORKING_ATTRIBUTE] });
}

export function __resetCodexBillingToggleForTests() {
  titleObserver?.disconnect?.();
  titleObserver = null;
  deps = {};
  redraw = () => {};
  inFlightConversationIds.clear();
}

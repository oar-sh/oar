// Turns a terminal turn failure in the transcript into a button that fixes it.
//
// `buildTerminalFailureTextForChat()` (messages-helpers.mjs) renders every
// terminal failure as plain chat text ending in `Error code: relay.<code>.`,
// so the code is the only stable handle a client has. The dead end this exists
// for: a Grok turn fails with relay.grok-cli-missing and the printed advice is
// "install it on the relay host" — i.e. open a shell, the exact thing the relay
// exists to avoid.
//
// Pure and DOM-free on purpose: the table is the contract, the caller owns the
// markup and the escaping.

import { t } from './i18n-core.mjs';

// The buttons' labels, read when a button is drawn (so in the page's locale).
const LABELS = Object.freeze({
  claudeSettings: () => t('relays.cta.claudeSettings', 'Claude settings'),
  claudeAPISettings: () => t('relays.cta.claudeAPISettings', 'Claude API settings'),
  switchToSubscription: () => t('relays.cta.switchToSubscription', 'Switch to subscription'),
  openaiAPISettings: () => t('relays.cta.openaiAPISettings', 'OpenAI API settings'),
  openaiAPIBilling: () => t('relays.cta.openaiAPIBilling', 'OpenAI API billing'),
  geminiAPISettings: () => t('relays.cta.geminiAPISettings', 'Gemini API settings'),
  geminiUsageAndBilling: () => t('relays.cta.geminiUsageAndBilling', 'Gemini usage and billing'),
  codexSettings: () => t('relays.cta.codexSettings', 'Codex settings'),
  geminiSettings: () => t('relays.cta.geminiSettings', 'Gemini settings'),
  installGrokCLI: () => t('relays.cta.installGrokCLI', 'Install Grok CLI'),
  grokSettings: () => t('relays.cta.grokSettings', 'Grok settings'),
  signInToGrok: () => t('relays.cta.signInToGrok', 'Sign in to Grok'),
  deepseekSettings: () => t('relays.cta.deepseekSettings', 'DeepSeek settings'),
  topUpDeepSeek: () => t('relays.cta.topUpDeepSeek', 'Top up DeepSeek'),
  copilotSettings: () => t('relays.cta.copilotSettings', 'Copilot settings'),
  openaiImageCap: () => t('relays.cta.openaiImageCap', 'OpenAI image cap'),
  addFunds: () => t('relays.cta.addFunds', 'Add funds'),
  consoleBilling: () => t('relays.cta.consoleBilling', 'Console billing'),
  consoleLimits: () => t('relays.cta.consoleLimits', 'Console limits'),
  openaiAPILimits: () => t('relays.cta.openaiAPILimits', 'OpenAI API limits'),
});

function cta(action, label) {
  return Object.freeze({ action, get label() { return label(); } });
}

// Codes are matched post-normalisation: normalizeTerminalErrorCode() lowercases
// and rewrites every non-alphanumeric run to a dash, so `grok.cli_missing`
// reaches the transcript as `relay.grok-cli-missing`.
const CLAUDE_SETTINGS_CTA = Object.freeze([
  cta('open-claude-settings', LABELS.claudeSettings),
]);
const CLAUDE_API_SETTINGS_CTA = Object.freeze([
  cta('open-claude-api-settings', LABELS.claudeAPISettings),
]);
const SWITCH_TO_SUBSCRIPTION_CTA = cta('switch-claude-billing-to-subscription', LABELS.switchToSubscription);
const CLAUDE_API_UNAVAILABLE_CTA = Object.freeze([
  cta('open-claude-api-settings', LABELS.claudeAPISettings),
  SWITCH_TO_SUBSCRIPTION_CTA,
]);

// OpenAI API (`openai-api`): its section is in Settings → Providers →
// OpenAI API, beside the key it uses.
const OPENAI_API_SETTINGS_CTA = Object.freeze([
  cta('open-openai-api-settings', LABELS.openaiAPISettings),
]);
const OPENAI_API_BILLING_CTA = Object.freeze([
  cta('open-openai-api-billing', LABELS.openaiAPIBilling),
  cta('open-openai-api-settings', LABELS.openaiAPISettings),
]);

// The Gemini API (`gemini`): its section is the API key one of the Gemini tab.
const GEMINI_API_SETTINGS_CTA = Object.freeze([
  cta('open-gemini-api-settings', LABELS.geminiAPISettings),
]);
const GEMINI_API_BILLING_CTA = Object.freeze([
  cta('open-gemini-api-billing', LABELS.geminiUsageAndBilling),
  cta('open-gemini-api-settings', LABELS.geminiAPISettings),
]);

// Gemini on the Google AI plan: agy missing or refused, signed out, or the
// provider off. The way out is the Google AI plan section of the Gemini tab.
const OPENAI_CODEX_SETTINGS_CTA = Object.freeze([
  cta('open-openai-settings', LABELS.openaiAPISettings),
]);
// Codex on the ChatGPT plan: signed out, switched off. Its own tab.
const CODEX_PLAN_SETTINGS_CTA = Object.freeze([
  cta('open-codex-plan-settings', LABELS.codexSettings),
]);
const GEMINI_PLAN_SETTINGS_CTA = Object.freeze([
  cta('open-gemini-plan-settings', LABELS.geminiSettings),
]);

const RELAY_ERROR_CTAS = Object.freeze({
  'grok-cli-missing': Object.freeze([
    cta('install-grok-cli', LABELS.installGrokCLI),
    cta('open-grok-settings', LABELS.grokSettings),
  ]),
  'grok-authentication-failed': Object.freeze([
    cta('sign-in-to-grok', LABELS.signInToGrok),
    cta('open-grok-settings', LABELS.grokSettings),
  ]),
  // Shipped with the Claude relogin plan (§4.3 there) as the deep link its
  // reworded message points at.
  'claude-authentication-failed': CLAUDE_SETTINGS_CTA,
  // A turn the Claude account refused (claude-turn-failure.mjs): the panel
  // shows the account and signs in to another one.
  'claude-billing-error': CLAUDE_SETTINGS_CTA,
  'claude-oauth-org-not-allowed': CLAUDE_SETTINGS_CTA,
  'claude-account-on-hold': CLAUDE_SETTINGS_CTA,
  'claude-verification-required': CLAUDE_SETTINGS_CTA,
  'claude-account-access': CLAUDE_SETTINGS_CTA,
  // A DeepSeek turn refused for its key or its balance (deepseek-claude-backend.mjs).
  'deepseek-api-key': Object.freeze([
    cta('open-deepseek-settings', LABELS.deepseekSettings),
  ]),
  'deepseek-balance': Object.freeze([
    cta('open-deepseek-top-up', LABELS.topUpDeepSeek),
    cta('open-deepseek-settings', LABELS.deepseekSettings),
  ]),
  // A Claude API row failed closed at the claim (server-runtime.mjs,
  // claudeApiClaimCheck): no key or the provider switched off, or this
  // month's cap reached. The way out is the tab (at its cap field for the
  // cap), or the subscription, which the cap never blocks.
  'claude-api-not-configured': CLAUDE_API_UNAVAILABLE_CTA,
  'claude-api-cap-reached': Object.freeze([
    cta('open-claude-api-cap', LABELS.claudeAPISettings),
    SWITCH_TO_SUBSCRIPTION_CTA,
  ]),
  // A Copilot row failed at the claim while Copilot is switched off
  // (messages-worker-claim-routes.mjs, copilotSwitchFence): the switch is on
  // the Copilot tab.
  'copilot-switched-off': Object.freeze([
    cta('open-copilot-settings', LABELS.copilotSettings),
  ]),
  // An image turn the daily OpenAI image cap stopped before its try: the
  // cap field and "Allow for today" are on the OpenAI tab.
  'openai-image-daily-cap-reached': Object.freeze([
    cta('open-openai-image-cap', LABELS.openaiImageCap),
  ]),
  // A turn the Claude API refused (claude-api-backend.mjs, describeClaudeApiFailure).
  'claude-api-key': CLAUDE_API_SETTINGS_CTA,
  'claude-api-key-source': CLAUDE_API_SETTINGS_CTA,
  'claude-api-credit': Object.freeze([
    cta('open-claude-api-billing', LABELS.addFunds),
    cta('open-claude-api-settings', LABELS.claudeAPISettings),
  ]),
  'claude-api-billing': Object.freeze([
    cta('open-claude-api-billing', LABELS.consoleBilling),
  ]),
  'claude-api-spend-limit': Object.freeze([
    cta('open-claude-api-limits', LABELS.consoleLimits),
  ]),
  'claude-api-rate-limit': Object.freeze([
    cta('open-claude-api-limits', LABELS.consoleLimits),
  ]),
  // A native OpenAI chat the relay could not start (no key, the provider
  // switched off) or a turn OpenAI refused (the bridge's describeFailure,
  // server/model-bridge/anthropic-errors.mjs). A refusal of the relay's own
  // bridge or an overloaded OpenAI has no setting to change: no button.
  'openai-api-not-configured': OPENAI_API_SETTINGS_CTA,
  'openai-api-disabled': OPENAI_API_SETTINGS_CTA,
  // Both OpenAI providers' launch says this without a key: the tab, not the section.
  'openai-api-key-not-configured': Object.freeze([
    cta('open-openai-settings', LABELS.openaiAPISettings),
  ]),
  'openai-api-api-key-not-configured': OPENAI_API_SETTINGS_CTA,
  'openai-api-model-unavailable': OPENAI_API_SETTINGS_CTA,
  'openai-api-key': OPENAI_API_SETTINGS_CTA,
  'openai-quota': OPENAI_API_BILLING_CTA,
  'openai-billing': OPENAI_API_BILLING_CTA,
  'openai-rate-limit': Object.freeze([
    cta('open-openai-api-limits', LABELS.openaiAPILimits),
  ]),
  // A Gemini API chat the relay could not start or a turn Google refused
  // (the bridge's describeFailure, codes gemini-*).
  'gemini-not-configured': GEMINI_API_SETTINGS_CTA,
  'gemini-disabled': GEMINI_API_SETTINGS_CTA,
  'gemini-api-key-not-configured': GEMINI_API_SETTINGS_CTA,
  'gemini-model-unavailable': GEMINI_API_SETTINGS_CTA,
  'gemini-api-key': GEMINI_API_SETTINGS_CTA,
  'gemini-quota': GEMINI_API_BILLING_CTA,
  'gemini-billing': GEMINI_API_BILLING_CTA,
  'gemini-plan-agy-missing': GEMINI_PLAN_SETTINGS_CTA,
  'gemini-plan-agy-unsupported': GEMINI_PLAN_SETTINGS_CTA,
  'gemini-plan-agy-hash': GEMINI_PLAN_SETTINGS_CTA,
  'gemini-plan-agy-writable': GEMINI_PLAN_SETTINGS_CTA,
  'gemini-plan-agy-not-executable': GEMINI_PLAN_SETTINGS_CTA,
  // agy's build needs CPU instructions this host lacks: Settings says so.
  'gemini-plan-cpu-unsupported': GEMINI_PLAN_SETTINGS_CTA,
  // A model agy runs only with telemetry on: another model is picked there.
  'gemini-plan-model-needs-telemetry': GEMINI_PLAN_SETTINGS_CTA,
  'gemini-plan-authentication-required': GEMINI_PLAN_SETTINGS_CTA,
  'gemini-plan-not-configured': GEMINI_PLAN_SETTINGS_CTA,
  // An OpenAI API (Codex engine) chat the relay could not start: no key, switched off,
  // Codex not installed or not verified (shared/openai-codex.mjs codes, as
  // New Chat folds them: `_` to `-`). The tab, where the key and Codex are.
  'openai-codex.key-missing': OPENAI_CODEX_SETTINGS_CTA,
  'openai-codex-disabled': OPENAI_CODEX_SETTINGS_CTA,
  'openai-codex.sdk-missing': OPENAI_CODEX_SETTINGS_CTA,
  'openai-codex.unsupported': OPENAI_CODEX_SETTINGS_CTA,
  'openai-codex.hash': OPENAI_CODEX_SETTINGS_CTA,
  'openai-codex.writable': OPENAI_CODEX_SETTINGS_CTA,
  'openai-codex.not-executable': OPENAI_CODEX_SETTINGS_CTA,
  'openai-codex.version': OPENAI_CODEX_SETTINGS_CTA,
  'openai-codex.foreign-config': OPENAI_CODEX_SETTINGS_CTA,
  'codex-plan.signed-out': CODEX_PLAN_SETTINGS_CTA,
  'codex-plan.refresh-failed': CODEX_PLAN_SETTINGS_CTA,
  'codex-plan-disabled': CODEX_PLAN_SETTINGS_CTA,
});

const STABLE_CODE_PATTERN = /error code:\s*relay\.([a-z0-9-]+)/i;
// The shape of a failure note, mirrored from shared/failure-note-text.mjs
// (the browser cannot import it; failure-note-text.test.mjs keeps the two in
// step): one paragraph of at most this length leading up to the code, not a
// quotation, a code span, a table cell, a list item or a heading. A reply
// that talks about a code gets no button.
const FAILURE_NOTE_LEAD_MAX = 600;
const QUOTED_LEAD = /["“”'`|>]\s*$/;
const MARKUP_LEAD = /^\s*(?:#+|[>|*-]|\d+\.)\s/;

/** The code of a text that is a failure note of the relay, else ''. */
export function relayErrorCodeFromText(text) {
  const raw = String(text || '').trim();
  const match = raw.match(STABLE_CODE_PATTERN);
  if (!match) return '';
  const lead = raw.slice(0, match.index);
  if (lead.length > FAILURE_NOTE_LEAD_MAX || /[\r\n]/.test(lead)) return '';
  if (QUOTED_LEAD.test(lead) || MARKUP_LEAD.test(lead)) return '';
  return match[1].toLowerCase();
}

/**
 * The actions a terminal failure offers, or an empty array. Never throws and
 * never guesses: an unknown code simply has no CTA, which is the current
 * behaviour for every failure that is not in the table.
 */
export function relayErrorCtaActions(text) {
  const code = relayErrorCodeFromText(text);
  return code && RELAY_ERROR_CTAS[code] ? RELAY_ERROR_CTAS[code] : [];
}

export function relayErrorCtaActionsForCode(code) {
  const normalized = String(code || '').trim().toLowerCase().replace(/^relay\./, '');
  return RELAY_ERROR_CTAS[normalized] || [];
}

/**
 * The buttons of New Chat when the relay refused to start a bridge
 * provider's chat (native OpenAI or the Gemini API; its 409 code,
 * <KIND>_NOT_CONFIGURED or <KIND>_MODEL_UNAVAILABLE): the settings. OPENAI_API_REQUIRES_NEW_CONVERSATION
 * has none: New Chat already is one.
 */
export function newChatOpenAIApiRefusalActions(code) {
  return relayErrorCtaActionsForCode(String(code || '').trim().toLowerCase().replace(/_/g, '-'));
}

export const START_ON_SUBSCRIPTION_ACTION = 'start-new-chat-on-subscription';

/**
 * The buttons of New Chat when the relay refused to start a Claude API chat
 * (its 409 code, CLAUDE_API_CAP_REACHED or CLAUDE_API_NOT_CONFIGURED; nothing
 * was bound): the transcript's buttons for that code, where "Switch to
 * subscription" becomes "Start on subscription" (the same new chat on the
 * Claude provider), offered only when New Chat offers the Claude provider.
 */
export function newChatClaudeApiRefusalActions(code, { subscriptionOffered = false } = {}) {
  const normalized = String(code || '').trim().toLowerCase().replace(/_/g, '-');
  return relayErrorCtaActionsForCode(normalized).flatMap((item) => {
    if (item.action !== 'switch-claude-billing-to-subscription') return [item];
    return subscriptionOffered ? [{ action: START_ON_SUBSCRIPTION_ACTION, label: t('relays.cta.startOnSubscription', 'Start on subscription') }] : [];
  });
}

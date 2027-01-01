// The picker's view of OpenAI over Codex (openai-codex), Settings → Providers → OpenAI API's
// GET /api/settings/openai-codex payload. Codex on the key is the picker's
// "OpenAI API" entry; new bridge (openai-api) chats only with the Features flag
// openai_bridge_chats on. A Codex chat runs the openai-api catalog's models.

import { t } from './i18n-core.mjs';

export const OPENAI_CODEX_PROVIDER = 'openai-codex';
export const OPENAI_CODEX_PICKER_LABEL = 'OpenAI API';
// Mirrors shared/openai-codex.mjs OPENAI_CODEX_CODES (the browser cannot import it).
const KEY_MISSING = 'openai-codex.key_missing';
const DISABLED = 'openai-codex-disabled';

const isPayload = (settings) => !!settings && typeof settings === 'object';

/** Whether New Chat lists Codex: key set and switched on, as the other providers. Not installed shows in its label. */
export function openAICodexListed(settings) {
  return isPayload(settings) && settings.enabled === true;
}

/** Whether a Codex chat can start: key set, switched on, Codex installed and verified. */
export function openAICodexReady(settings) {
  return isPayload(settings) && settings.ready === true;
}

/** Why Codex cannot start yet, as the picker and readiness say it; '' when ready. */
const OPENAI_CODEX_INSTALL_TEXT = t('newChat.codex.install', 'Install the Codex engine in Settings → Providers → OpenAI API');

export function openAICodexNotReadyText(settings) {
  if (!isPayload(settings) || settings.ready === true) return '';
  if (settings.code === KEY_MISSING || settings.keyConfigured !== true) return t('newChat.codex.setKey', 'Set the API key in Settings → Providers → OpenAI API');
  if (settings.code === DISABLED || settings.enabled !== true) return t('newChat.codex.switchOn', 'Switch on "OpenAI API chats in New Chat" in Settings → Providers → OpenAI API');
  return OPENAI_CODEX_INSTALL_TEXT;
}

/**
 * Settings' status line: ready, or what is missing. `reasonText(install)`
 * gives the install's reason as shown (Settings passes errorText on its
 * reasonCode); the default is the relay's own message.
 */
export function openAICodexStatusText(settings, reasonText = (install) => install?.message) {
  if (!isPayload(settings)) return { text: t('newChat.codex.loadFailed', 'Unable to load the Codex engine state.'), state: 'error' };
  // OpenAI sends reasoning summaries (a chat's thoughts) to verified organizations only.
  if (settings.ready === true) return { text: t('newChat.codex.ready', 'Ready: the Codex engine is installed and verified, and the key is set. Thoughts in OpenAI API chats need a verified OpenAI organization; without one OAR stops asking for them after the first refusal. After verifying, create a new API key; the old key keeps the refusal.'), state: 'configured' };
  const why = openAICodexNotReadyText(settings);
  const detail = String((settings.install?.message && reasonText(settings.install)) || '').trim().replace(/\.+$/, '');
  // Key and switch first; past those, the install's own reason says what to do.
  if (detail && why === OPENAI_CODEX_INSTALL_TEXT) return { text: t('newChat.codex.notReady', 'Not ready: {why}.', { why: detail }), state: 'unconfigured' };
  return {
    text: detail ? t('newChat.codex.notReadyDetail', 'Not ready: {why}. {detail}.', { why, detail }) : t('newChat.codex.notReady', 'Not ready: {why}.', { why }),
    state: 'unconfigured',
  };
}

/** New Chat's option for Codex, or null when the relay has none. */
export function openAICodexPickerOption(settings) {
  if (!openAICodexListed(settings)) return null;
  const why = openAICodexNotReadyText(settings);
  return { value: OPENAI_CODEX_PROVIDER, label: why ? t('newChat.picker.notReady', '{name} ({why})', { name: OPENAI_CODEX_PICKER_LABEL, why }) : OPENAI_CODEX_PICKER_LABEL };
}

// Codex on the ChatGPT plan (codex-plan), GET /api/settings/codex-plan.
export const CODEX_PLAN_PROVIDER = 'codex-plan';
export const CODEX_PLAN_PICKER_LABEL = 'Codex';
const PLAN_SIGNED_OUT = 'codex-plan.signed_out';
const PLAN_DISABLED = 'codex-plan-disabled';

/** Whether New Chat lists Codex: signed in and switched on. Not installed shows in its label. */
export function codexPlanListed(settings) {
  return isPayload(settings) && settings.signedIn === true && settings.enabled === true;
}

/** Whether a Codex chat can start: signed in, switched on, Codex installed and verified. */
export function codexPlanReady(settings) {
  return isPayload(settings) && settings.ready === true;
}

/** Why Codex cannot start yet; '' when ready. */
export function codexPlanNotReadyText(settings) {
  if (!isPayload(settings) || settings.ready === true) return '';
  if (settings.code === PLAN_SIGNED_OUT || settings.signedIn !== true) return t('newChat.codexPlan.signIn', 'Sign in to Codex in Settings → Providers');
  if (settings.code === PLAN_DISABLED || settings.enabled !== true) return t('newChat.codexPlan.switchOn', 'Switch Codex on in Settings → Providers');
  return t('newChat.codexPlan.install', 'Install Codex in Settings → Providers → Codex');
}

/** New Chat's option for Codex, or null while it is not listed; `ready` steers the preselection. */
export function codexPlanPickerOption(settings) {
  if (!codexPlanListed(settings)) return null;
  const why = codexPlanNotReadyText(settings);
  return { value: CODEX_PLAN_PROVIDER, label: why ? t('newChat.picker.notReady', '{name} ({why})', { name: CODEX_PLAN_PICKER_LABEL, why }) : CODEX_PLAN_PICKER_LABEL, ready: codexPlanReady(settings) };
}

// Raw plan ids that name their plan by another word.
const CODEX_PLAN_NAMES = Object.freeze({ self_serve_business_usage_based: 'Business', enterprise_cbp_usage_based: 'Enterprise', ent26: 'Enterprise' });

/**
 * The one name for a ChatGPT plan id (Settings → Codex, the Codex usage card):
 * "plus" → "Plus", "edu_plus" → "Edu Plus"; '' for none or "unknown".
 */
export function codexPlanLabel(planType) {
  const text = typeof planType === 'string' ? planType.trim() : '';
  const id = text.toLowerCase().replace(/[\s-]+/g, '_');
  if (!text || id === 'unknown') return '';
  if (Object.hasOwn(CODEX_PLAN_NAMES, id)) return CODEX_PLAN_NAMES[id];
  return text.split(/[_\s]+/).filter(Boolean).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

/** Whether New Chat lists the bridge (openai-api) too: only with the flag on. */
export function openAIBridgeChatsOn(settings) {
  return isPayload(settings) && settings.bridgeChats === true;
}

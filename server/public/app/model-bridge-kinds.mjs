// The providers OAR runs on Claude Code through its local Messages bridge,
// as the browser names them: native OpenAI ('openai-api') and the Gemini API
// ('gemini'). Mirrors shared/model-bridge-providers.mjs, which the browser
// cannot import; model-bridge-kinds.test.mjs keeps the two the same. The
// labels are the picker's ("Gemini API" beside "Gemini (Google AI plan)").

import { t } from './i18n-core.mjs';

export const MODEL_BRIDGE_KINDS = Object.freeze(['openai-api', 'gemini']);

export const MODEL_BRIDGE_KIND_LABELS = Object.freeze({
  'openai-api': t('newChat.bridge.engineLabel', '{provider} ({engine} engine)', { provider: 'OpenAI API', engine: 'Claude Code' }),
  gemini: 'Gemini API',
});

/**
 * The provider whose catalog rows and efforts a provider's composer takes:
 * a Codex chat (openai-codex) runs the openai-api catalog on the same key and
 * switch; every other provider its own (lower-cased).
 */
export function modelBridgeCatalogKind(value) {
  const provider = String(value ?? '').trim().toLowerCase();
  return provider === 'openai-codex' ? 'openai-api' : provider;
}

/** Whether a provider id is one of the bridge's. */
export function isModelBridgeKind(value) {
  return MODEL_BRIDGE_KINDS.includes(String(value ?? '').trim().toLowerCase());
}

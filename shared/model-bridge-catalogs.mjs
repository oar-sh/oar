// What the relay and the UI know of each bridge provider's models, one row
// per provider: the dated model table, the default and helper models, which
// ids /models gives are chat models, and the shape of the provider's keys.

import { GEMINI_PROVIDER_TYPE, OPENAI_API_PROVIDER_TYPE } from './model-bridge-providers.mjs';
import {
  GEMINI_API_DEFAULT_MODEL,
  GEMINI_API_HELPER_MODEL,
  GEMINI_API_MODELS,
  GEMINI_API_MODELS_READ_AT,
  isGeminiApiChatModelId,
} from './gemini-api-models.mjs';
import {
  OPENAI_API_DEFAULT_MODEL,
  OPENAI_API_HELPER_MODEL,
  OPENAI_API_MODELS,
  OPENAI_API_MODELS_READ_AT,
  isOpenAIApiChatModelId,
} from './openai-api-models.mjs';

export const MODEL_BRIDGE_CATALOGS = Object.freeze({
  [OPENAI_API_PROVIDER_TYPE]: Object.freeze({
    models: OPENAI_API_MODELS,
    readAt: OPENAI_API_MODELS_READ_AT,
    defaultModel: OPENAI_API_DEFAULT_MODEL,
    helperModel: OPENAI_API_HELPER_MODEL,
    isChatModel: isOpenAIApiChatModelId,
    // Claude Code's effort levels the provider maps (openAIApiReasoningEffort).
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
    // A project or service-account key of OpenAI's. An admin key manages the
    // organisation and runs no model; a key of another vendor is refused
    // before it is saved or sent anywhere.
    keyPattern: /^sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}$/,
    foreignKeyPatterns: Object.freeze([/^sk-ant-/i, /^sk-admin-/i, /^AIza/, /^xai-/i, /^gh[pousr]_/, /^github_pat_/, /^key_/]),
  }),
  [GEMINI_PROVIDER_TYPE]: Object.freeze({
    models: GEMINI_API_MODELS,
    readAt: GEMINI_API_MODELS_READ_AT,
    defaultModel: GEMINI_API_DEFAULT_MODEL,
    helperModel: GEMINI_API_HELPER_MODEL,
    isChatModel: isGeminiApiChatModelId,
    // The Claude Code levels a Gemini model may take (geminiApiThinkingLevel);
    // each model's row narrows them.
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh']),
    // A Gemini API key from Google AI Studio. An OAuth token or a key of
    // another vendor is refused before it is saved or sent anywhere.
    keyPattern: /^AIza[0-9A-Za-z_-]{30,60}$/,
    foreignKeyPatterns: Object.freeze([/^sk-/i, /^xai-/i, /^gh[pousr]_/, /^github_pat_/, /^key_/, /^ya29\./]),
  }),
});

/** The catalog row of a bridge provider, or null. */
export function modelBridgeCatalog(kind) {
  return MODEL_BRIDGE_CATALOGS[String(kind ?? '').trim().toLowerCase()] || null;
}

/** Whether `key` has the provider's key shape: 'ok', 'foreign' (another kind of key) or 'invalid'. */
export function modelBridgeKeyShape(kind, key) {
  const catalog = modelBridgeCatalog(kind);
  const value = String(key ?? '').trim();
  if (!catalog || !value) return 'invalid';
  if (catalog.foreignKeyPatterns.some((pattern) => pattern.test(value))) return 'foreign';
  return catalog.keyPattern.test(value) ? 'ok' : 'invalid';
}

/** The provider's model ids to offer: the ones discovery stored, else the table's. */
export function modelBridgeOfferedModels(kind, stored = []) {
  const catalog = modelBridgeCatalog(kind);
  if (!catalog) return [];
  const ids = (Array.isArray(stored) ? stored : []).filter((id) => catalog.isChatModel(id));
  return ids.length ? ids : catalog.models.map((model) => model.id);
}

/**
 * The offered ids the pickers list: those Select Models has on. None stored,
 * or none of them offered any more: every offered id.
 */
export function modelBridgePickerModels(kind, stored = [], enabled = []) {
  const offered = modelBridgeOfferedModels(kind, stored);
  const on = new Set((Array.isArray(enabled) ? enabled : []).map((id) => String(id ?? '').trim().toLowerCase()).filter(Boolean));
  const picked = offered.filter((id) => on.has(id.toLowerCase()));
  return picked.length ? picked : offered;
}

/** A model's label from the table, else its id. */
export function modelBridgeModelLabel(kind, id) {
  const row = modelBridgeCatalog(kind)?.models.find((model) => model.id === String(id ?? '').trim().toLowerCase());
  return row?.label || String(id ?? '');
}

/** The effort levels a model of the provider takes: its table row's, else the provider's. */
export function modelBridgeModelEfforts(kind, id) {
  const catalog = modelBridgeCatalog(kind);
  if (!catalog) return null;
  const row = catalog.models.find((model) => model.id === String(id ?? '').trim().toLowerCase());
  return [...(row?.efforts || catalog.efforts)];
}

/** The level a model of the provider thinks at unless told otherwise. */
export function modelBridgeDefaultEffort(kind, id) {
  const catalog = modelBridgeCatalog(kind);
  const row = catalog?.models.find((model) => model.id === String(id ?? '').trim().toLowerCase());
  return row?.defaultEffort || (catalog ? 'medium' : '');
}

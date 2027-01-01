// Which provider a new runtime session binds to (ensureRuntimeSessionBinding
// in server-runtime.mjs). Every provider OAR runs binds as itself: a type
// missing here falls to the default (OpenAI BYOK when it is on, else GitHub
// Copilot), so a new provider that is not added binds the wrong worker
// (the claude-cloud and openai-api bindings once did).
import { MODEL_BRIDGE_PROVIDER_TYPES } from './model-bridge-providers.mjs';
import { GEMINI_PLAN_PROVIDER_ID } from './gemini-plan.mjs';
import { CODEX_PLAN_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID } from './openai-codex.mjs';
import { QWEN_PROVIDER_TYPE } from './qwen-image.mjs';

// `claude` and `claude-api` stay apart: the two bill different accounts.
export const SELF_BINDING_PROVIDER_TYPES = Object.freeze(new Set([
  'github', 'openai', 'claude', 'cursor', 'grok', 'claude-cloud', 'deepseek', 'claude-api',
  // codex-plan (the ChatGPT plan) binds as itself, never as openai-codex or openai.
  ...MODEL_BRIDGE_PROVIDER_TYPES, GEMINI_PLAN_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID, CODEX_PLAN_PROVIDER_ID,
  // Qwen Image binds as itself, never as openai: its turns get an image-only worker.
  QWEN_PROVIDER_TYPE,
]));

/** The provider type a binding asked for `requested` gets. */
export function resolveBindingProviderType(requested, { openAIEnabled = false } = {}) {
  const type = String(requested || '').trim().toLowerCase();
  if (SELF_BINDING_PROVIDER_TYPES.has(type)) return type;
  return openAIEnabled ? 'openai' : 'github';
}

/** Whether a binding keeps its model: every provider but Copilot (GitHub), whose CLI picks it. */
export function bindingKeepsProviderModel(providerType) {
  return SELF_BINDING_PROVIDER_TYPES.has(providerType) && providerType !== 'github';
}

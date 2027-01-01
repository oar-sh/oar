// New Chat's provider list (journal-view.js): the providers that are on, A to
// Z by label as in Settings and Select Models, and the one preselected. No DOM.
//
// Copilot is listed like the others, by its switch (GET /api/settings/copilot
// `enabled`; a payload without it, or none at all, reads as on). The
// preselection is the provider this browser last started a chat on, while it
// is on, else Codex (the ChatGPT plan) while ready, else OpenAI API (the Codex
// engine), else the first listed.
// That is a choice shown in the picker, not a default the relay applies.

import { GEMINI_PLAN_PICKER_LABEL, GEMINI_PLAN_PROVIDER, geminiPlanListed } from './gemini-plan-picker.mjs';
import { MODEL_BRIDGE_KIND_LABELS } from './model-bridge-kinds.mjs';
import { sortTabsByLabel } from './tab-strip-fade.mjs';
import { CODEX_PLAN_PROVIDER, OPENAI_CODEX_PROVIDER, codexPlanPickerOption, openAIBridgeChatsOn, openAICodexPickerOption } from './openai-codex-picker.mjs';
import { QWEN_IMAGE_NEW_CHAT_PROVIDER, QWEN_IMAGE_PROVIDER_LABEL } from './image-provider-ui.mjs';

export const NEW_CHAT_PROVIDER_STORAGE_KEY = 'oar_new_chat_provider';

/**
 * @param {object} settings the payloads New Chat loads, keyed as in provider
 *   readiness: copilot, openai, openaiApi, claude, claudeApi, claudeCloud, cursor, grok, deepseek, geminiPlan, geminiApi, openaiCodex, codexPlan, qwen
 * @returns {{ value: string, label: string }[]} A to Z by label
 */
export function newChatProviderOptions(settings = {}) {
  const on = (key) => settings?.[key]?.enabled === true;
  const options = [];
  if (settings?.copilot?.enabled !== false) options.push({ value: 'github', label: 'Copilot' });
  if (on('openai')) {
    options.push({ value: 'openai', label: 'OpenAI (BYOK)' });
    options.push({ value: 'openai-image', label: 'OpenAI Image (BYOK)' }); // i18n-ignore: provider name
  }
  // OpenAI over Codex: the "OpenAI API" entry, once enabled (not installed says so in its label).
  const codex = openAICodexPickerOption(settings?.openaiCodex);
  if (codex) options.push(codex);
  // Codex on the ChatGPT plan: its own entry, once signed in and on.
  const codexPlan = codexPlanPickerOption(settings?.codexPlan);
  if (codexPlan) options.push(codexPlan);
  // Claude Code on OpenAI's API (the bridge): new chats only with the
  // Features flag openai_bridge_chats on.
  if (on('openaiApi') && openAIBridgeChatsOn(settings?.openaiCodex)) options.push({ value: 'openai-api', label: MODEL_BRIDGE_KIND_LABELS['openai-api'] });
  if (on('claude')) options.push({ value: 'claude', label: 'Claude SDK' });
  if (on('claudeApi')) options.push({ value: 'claude-api', label: 'Claude API' });
  if (on('claudeCloud')) options.push({ value: 'claude-cloud', label: 'Claude Cloud' }); // i18n-ignore: provider name
  if (on('cursor')) options.push({ value: 'cursor', label: 'Cursor SDK' });
  if (on('grok')) options.push({ value: 'grok', label: 'Grok' });
  if (on('deepseek')) options.push({ value: 'deepseek', label: 'DeepSeek' });
  // Gemini on the Google AI plan: on, and agy found and verified (a chat
  // while signed out fails with the Sign in note).
  if (geminiPlanListed(settings?.geminiPlan)) options.push({ value: GEMINI_PLAN_PROVIDER, label: GEMINI_PLAN_PICKER_LABEL });
  // The Gemini API: Claude Code on a Gemini API key, beside the plan entry.
  if (on('geminiApi')) options.push({ value: 'gemini', label: MODEL_BRIDGE_KIND_LABELS.gemini });
  // Qwen Image (GET /api/settings/qwen): on once its key and workspace are saved and the switch is on.
  if (on('qwen')) options.push({ value: QWEN_IMAGE_NEW_CHAT_PROVIDER, label: QWEN_IMAGE_PROVIDER_LABEL });
  return sortTabsByLabel(options);
}

/** The provider to preselect: the last used while it is listed, else Codex while ready, else OpenAI API (Codex engine) while listed, else the first; '' with none. */
export function preselectedNewChatProvider(options = [], lastUsed = '') {
  const last = String(lastUsed || '').trim();
  if (last && options.some((option) => option.value === last)) return last;
  if (options.some((option) => option.value === CODEX_PLAN_PROVIDER && option.ready === true)) return CODEX_PLAN_PROVIDER;
  if (options.some((option) => option.value === OPENAI_CODEX_PROVIDER)) return OPENAI_CODEX_PROVIDER;
  return options[0]?.value || '';
}

export function readLastNewChatProvider(storage = globalThis.localStorage) {
  try {
    return String(storage?.getItem?.(NEW_CHAT_PROVIDER_STORAGE_KEY) || '').trim();
  } catch {
    return '';
  }
}

/** Kept once a chat was really started on it. */
export function rememberNewChatProvider(provider, storage = globalThis.localStorage) {
  const value = String(provider || '').trim();
  if (!value) return;
  try { storage?.setItem?.(NEW_CHAT_PROVIDER_STORAGE_KEY, value); } catch {}
}

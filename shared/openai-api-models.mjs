// The OpenAI models the native OpenAI provider ('openai-api') knows, as
// OpenAI's model pages listed them when read (READ_AT). A model the relay
// discovers from the key's /models that is not here runs too, with Claude
// Code's default window and no image input, until a row is added.
//
// efforts: the Claude Code levels the model takes, by the reasoning efforts
// its page lists (OpenAI's names are the same words). Every GPT-6 model has
// a window of 1,050,000 tokens, so the CLI gets its id with `[1m]`.
//
// Source: https://developers.openai.com/api/docs/models/<id>

export const OPENAI_API_MODELS_READ_AT = '2026-12-25';
export const OPENAI_API_MODELS_SOURCE = 'https://developers.openai.com/api/docs/models';

const GPT6_WINDOW = 1_050_000;
const GPT6_MAX_OUTPUT = 128_000;
const ALL_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

function row(id, label, { efforts = ALL_EFFORTS, defaultEffort = 'medium' } = {}) {
  return Object.freeze({ id, label, contextWindow: GPT6_WINDOW, maxOutputTokens: GPT6_MAX_OUTPUT, images: true, efforts, defaultEffort });
}

export const OPENAI_API_MODELS = Object.freeze([
  row('gpt-6.3-astra', 'GPT-6.3 Astra'),
  // Its page lists no efforts, only that `none` is refused.
  row('gpt-6.2-astra', 'GPT-6.2 Astra'),
  row('gpt-6.2-sol', 'GPT-6.2 Sol'),
  row('gpt-6.1-sol', 'GPT-6.1 Sol'),
  row('gpt-6.1-terra', 'GPT-6.1 Terra'),
  row('gpt-6-astra', 'GPT-6 Astra'),
  row('gpt-6-sol', 'GPT-6 Sol'),
  row('gpt-6-luna', 'GPT-6 Luna'),
]);

export const OPENAI_API_DEFAULT_MODEL = 'gpt-6.2-sol';
// Titles, summaries and (by default) sub-agents: the cheapest GPT-6.
export const OPENAI_API_HELPER_MODEL = 'gpt-6-luna';

const BY_ID = new Map(OPENAI_API_MODELS.map((model) => [model.id, model]));

/** The table row of a model id (no `[1m]`), or null. */
export function openAIApiModel(id) {
  return BY_ID.get(String(id ?? '').trim().toLowerCase()) || null;
}

// What /models lists that is not a chat model for the Responses API.
const NOT_CHAT = /(embedding|tts|whisper|transcribe|audio|realtime|image|dall-e|moderation|search-preview|sora|davinci|babbage|codex-mini)/i;

/** Whether a model id is one this provider may run (table, or a GPT id /models gave). */
export function isOpenAIApiChatModelId(id) {
  const value = String(id ?? '').trim().toLowerCase();
  if (!value) return false;
  if (BY_ID.has(value)) return true;
  return /^(gpt-|o\d)/.test(value) && !NOT_CHAT.test(value);
}

/** The model's OpenAI reasoning effort for a Claude Code level, or null to send none. */
export function openAIApiReasoningEffort(model, level) {
  const known = openAIApiModel(model);
  const efforts = known?.efforts || ALL_EFFORTS;
  const asked = String(level || '').trim().toLowerCase();
  if (efforts.includes(asked)) return asked;
  return known?.defaultEffort || 'medium';
}

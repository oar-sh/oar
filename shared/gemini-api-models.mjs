// The Gemini models the Gemini API provider ('gemini') knows, as Google's
// model pages listed them when read (READ_AT). A model the relay discovers
// from the key's model list that is not here runs too, with no thinking
// level sent and no image input, until a row is added.
//
// levels: the model's own thinkingLevel values (Google's names). The Claude
// Code efforts it takes are those of them Claude Code has (low, medium,
// high, xhigh); `minimal` has no Claude Code level and is never sent. Every
// model here has a window of 1,048,576 tokens, so the CLI gets its id with
// `[1m]`.
//
// Source: https://aistudio.google.com/docs/models/<id>, /docs/thinking

export const GEMINI_API_MODELS_READ_AT = '2026-12-26';
export const GEMINI_API_MODELS_SOURCE = 'https://aistudio.google.com/docs/models';

const GEMINI_WINDOW = 1_048_576;
const GEMINI_MAX_OUTPUT = 65_536;
const CLI_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh']);

function row(id, label, levels, defaultLevel) {
  const efforts = Object.freeze(CLI_LEVELS.filter((level) => levels.includes(level)));
  const defaultEffort = efforts.includes(defaultLevel) ? defaultLevel : efforts[0];
  return Object.freeze({ id, label, contextWindow: GEMINI_WINDOW, maxOutputTokens: GEMINI_MAX_OUTPUT, images: true, levels: Object.freeze([...levels]), efforts, defaultEffort });
}

export const GEMINI_API_MODELS = Object.freeze([
  row('gemini-helium', 'Gemini Helium', ['minimal', 'low', 'medium', 'high', 'xhigh'], 'high'),
  row('gemini-4-hydrogen', 'Gemini 4 Hydrogen', ['low', 'medium', 'high', 'xhigh'], 'high'),
  row('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh'], 'high'),
  row('gemini-4-carbon', 'Gemini 4 Carbon', ['low', 'medium', 'high'], 'medium'),
  row('gemini-3.8-flash', 'Gemini 3.8 Flash', ['low', 'medium', 'high'], 'medium'),
  row('gemini-3.6-flash', 'Gemini 3.6 Flash', ['minimal', 'low', 'medium', 'high'], 'medium'),
  row('gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite', ['minimal', 'low', 'medium', 'high'], 'minimal'),
  // Shut down by Google on 2027-05-07.
  row('gemini-3.1-flash-lite', 'Gemini 3.1 Flash-Lite', ['minimal', 'low', 'medium', 'high'], 'minimal'),
  row('gemini-3.1-pro-preview', 'Gemini 3.1 Pro Preview', ['low', 'medium', 'high'], 'high'),
  row('gemini-3-flash-preview', 'Gemini 3 Flash Preview', ['minimal', 'low', 'medium', 'high'], 'high'),
]);

// Google's default general-purpose model, and its high-volume, low-cost one
// for titles, summaries and (by default) sub-agents.
export const GEMINI_API_DEFAULT_MODEL = 'gemini-helium';
export const GEMINI_API_HELPER_MODEL = 'gemini-3.5-flash-lite';

const BY_ID = new Map(GEMINI_API_MODELS.map((model) => [model.id, model]));

/** The table row of a model id (no `[1m]`, no `models/`), or null. */
export function geminiApiModel(id) {
  return BY_ID.get(String(id ?? '').trim().toLowerCase().replace(/^models\//, '')) || null;
}

// What the model list holds that is not a chat model for generateContent
// with function calls: image, speech, live, video, music, embedding and
// agent-only families.
const NOT_CHAT = /(image|nano-banana|tts|live|native-audio|transcribe|omni|embedding|robotics|computer-use|decision|deep-research|antigravity|aqa)/i;

/** Whether a model id is one this provider may run (table, or a Gemini id the model list gave). */
export function isGeminiApiChatModelId(id) {
  const value = String(id ?? '').trim().toLowerCase().replace(/^models\//, '');
  if (!value) return false;
  if (BY_ID.has(value)) return true;
  return /^gemini-/.test(value) && !NOT_CHAT.test(value);
}

/**
 * The model's thinkingLevel for a Claude Code effort: as asked when the
 * model has it, else its default; null for a model the table does not know
 * (no level is sent: an older model may refuse the field).
 */
export function geminiApiThinkingLevel(model, effort) {
  const known = geminiApiModel(model);
  if (!known) return null;
  const asked = String(effort || '').trim().toLowerCase();
  if (known.levels.includes(asked)) return asked;
  // Claude Code's `max` is the model's highest level.
  if (asked === 'max') return known.efforts.at(-1) || null;
  return known.defaultEffort || null;
}

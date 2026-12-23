// What one OpenAI Realtime speech response costs, in USD.
//
// The audio segment speaks through the Realtime API; its `response.done`
// carries the usage (input and output tokens, split into text and audio),
// which is priced here. Before the response, the cost is estimated from the
// text: about four characters a text token, about fifteen characters a
// spoken second, and about twenty audio tokens a second of output.
//
// A model the table does not know is priced at a dearer stand-in and marked
// costUnknown, so the cap never counts it low.
//
// List prices per 1M tokens as OpenAI publishes them on the model page;
// check them when OpenAI changes its price list.

const PER_MILLION = Object.freeze({
  'gpt-realtime-2.1-mini': { textIn: 0.6, textCachedIn: 0.06, audioIn: 10, audioCachedIn: 0.3, textOut: 2.4, audioOut: 20 },
});
// For a model the table lacks: well above the mini model's rates.
const STAND_IN = Object.freeze({ textIn: 4, textCachedIn: 0.4, audioIn: 32, audioCachedIn: 0.4, textOut: 16, audioOut: 64 });

const CHARS_PER_TOKEN = 4;
const CHARS_PER_SECOND = 15;
const AUDIO_TOKENS_PER_SECOND = 20;

const round6 = (value) => Math.round(value * 1e6) / 1e6;
const count = (value) => (Number.isFinite(value) && value > 0 ? value : 0);

function pricesOf(model) {
  const id = String(model || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PER_MILLION, id)) return { rates: PER_MILLION[id], known: true };
  const snapshot = Object.keys(PER_MILLION).find((name) => id.startsWith(`${name}-`));
  return snapshot ? { rates: PER_MILLION[snapshot], known: true } : { rates: STAND_IN, known: false };
}

/** Whether the price table knows the model (or a dated snapshot of it). */
export function openAIRealtimePriceKnown(model) {
  return pricesOf(model).known;
}

/** The audio length a text is guessed to take, in seconds, at `speed`. */
export function guessSpeechSeconds(characters, speed = 1) {
  const pace = Number.isFinite(speed) && speed > 0 ? speed : 1;
  return Math.max(1, characters) / CHARS_PER_SECOND / pace;
}

/**
 * The estimate before a response: `{ costUsd, costUnknown }` for
 * `characters` of input (the words and the instructions) at `speed`.
 */
export function estimateOpenAISpeechCost({ model = '', characters = 0, speed = 1 } = {}) {
  const { rates, known } = pricesOf(model);
  const chars = count(characters);
  const seconds = guessSpeechSeconds(chars, speed);
  const textIn = chars / CHARS_PER_TOKEN;
  // The response's transcript is text output too, about as long as the words.
  const textOut = chars / CHARS_PER_TOKEN;
  const audioOut = seconds * AUDIO_TOKENS_PER_SECOND;
  const usd = (textIn * rates.textIn + textOut * rates.textOut + audioOut * rates.audioOut) / 1e6;
  return { costUsd: round6(usd), costUnknown: !known };
}

/**
 * A `response.done` usage priced: `{ costUsd, costUnknown, inputTokens,
 * outputTokens }`, or null when it holds no counts.
 */
export function priceOpenAIRealtimeUsage({ model = '', usage = null } = {}) {
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.input_token_details || {};
  const output = usage.output_token_details || {};
  const inputTokens = count(usage.input_tokens);
  const outputTokens = count(usage.output_tokens);
  if (!inputTokens && !outputTokens) return null;
  const { rates, known } = pricesOf(model);
  const cached = count(input.cached_tokens);
  const cachedAudio = Math.min(cached, count(input.cached_tokens_details?.audio_tokens));
  const cachedText = cached - cachedAudio;
  // Without a split, the input is text and the output audio (the dearer side).
  const textIn = Math.max(0, (input.text_tokens !== undefined ? count(input.text_tokens) : inputTokens - count(input.audio_tokens)) - cachedText);
  const audioIn = Math.max(0, count(input.audio_tokens) - cachedAudio);
  const audioOut = output.audio_tokens !== undefined ? count(output.audio_tokens) : outputTokens - count(output.text_tokens);
  const textOut = count(output.text_tokens);
  const usd = (textIn * rates.textIn + cachedText * rates.textCachedIn + audioIn * rates.audioIn + cachedAudio * rates.audioCachedIn
    + textOut * rates.textOut + audioOut * rates.audioOut) / 1e6;
  return { costUsd: round6(usd), costUnknown: !known, inputTokens, outputTokens };
}

// What a turn of a bridge provider costs, from its published prices: the
// vendors report tokens, not money, and Claude Code's own cost estimate is at
// Claude's prices. A model no table knows gets no estimate (null), never a
// guess.
//
// A table is a list of dated rows per model, prices per 1M tokens in USD:
//   { model, from: ISO time the price holds from, source: URL, read: date,
//     input, cachedInput, cacheWrite?, output }
// The row in force at a turn's time is the latest one whose `from` is not
// after it, so a price change is a new row and earlier turns keep their
// price. Fresh input is `input`; cache reads are `cachedInput`; cache writes
// are `cacheWrite` where the vendor charges them, else `input`.
//
// A row may carry a long-context tier, `longContext: { above, input,
// cachedInput, output }`: a model call whose input (fresh, cached and
// written) is above `above` tokens is priced at those rates as a whole
// (OpenAI's step at 272K). It applies only where the call's own input size
// is known (contextTokens, the bridge's per-call booking); a turn's summed
// tokens are priced at the base rates.
//
// Each provider adds its rows with its adapter.

import { GEMINI_PROVIDER_TYPE, OPENAI_API_PROVIDER_TYPE } from './model-bridge-providers.mjs';

export const MODEL_BRIDGE_COST_SOURCE = 'oar-bridge-table';
const TOKENS_PER_PRICE_UNIT = 1_000_000;

const OPENAI_PRICES_SOURCE = 'https://developers.openai.com/api/docs/pricing';
const OPENAI_PRICES_FROM = '2026-12-25T00:00:00Z';
const OPENAI_LONG_CONTEXT_ABOVE = 272_000;

// OpenAI's standard tier, read 2026-12-25. Above 272K input tokens the whole
// call costs twice the input and cached rates and 1.5 times the output rate.
function openAIRow(model, input, cachedInput, output) {
  return Object.freeze({
    model,
    from: OPENAI_PRICES_FROM,
    source: OPENAI_PRICES_SOURCE,
    read: '2026-12-25',
    input,
    cachedInput,
    output,
    longContext: Object.freeze({ above: OPENAI_LONG_CONTEXT_ABOVE, input: input * 2, cachedInput: cachedInput * 2, output: output * 1.5 }),
  });
}

export const OPENAI_API_PRICE_ROWS = Object.freeze([
  openAIRow('gpt-6.3-astra', 8, 0.4, 40),
  openAIRow('gpt-6.2-astra', 8, 0.4, 40),
  openAIRow('gpt-6.2-sol', 2, 0.1, 10),
  openAIRow('gpt-6.1-sol', 2, 0.1, 10),
  openAIRow('gpt-6.1-terra', 1, 0.05, 5),
  openAIRow('gpt-6-astra', 10, 1, 50),
  openAIRow('gpt-6-sol', 2, 0.2, 10),
  openAIRow('gpt-6-luna', 0.1, 0.01, 0.5),
]);

// Gemini's Standard paid tier, read 2026-12-26
// (https://aistudio.google.com/docs/pricing, /docs/caching). Two dated
// changes are rows of their own:
// - 2027-01-01: Gemini 3.8 Flash and 3.6 Flash double (input 0.75 → 1.50,
//   cached 0.075 → 0.15, output 3.75 → 7.50).
// - 2027-01-12: a cache write on a Gemini 4 model costs 1.25 times the input
//   rate (before: the input rate). Gemini 3 and earlier are unchanged.
// Gemini 3.1 Pro charges more for the whole call above 200K prompt tokens.
const GEMINI_PRICES_SOURCE = 'https://aistudio.google.com/docs/pricing';
const GEMINI_PRICES_READ = '2026-12-26';
const GEMINI_PRICES_FROM = '2026-12-26T00:00:00Z';
export const GEMINI_FLASH_PRICE_CHANGE_FROM = '2027-01-01T00:00:00Z';
export const GEMINI_CACHE_WRITE_CHANGE_FROM = '2027-01-12T00:00:00Z';
export const GEMINI_CACHE_WRITE_FACTOR = 1.25;

function geminiRow(model, input, cachedInput, output, { from = GEMINI_PRICES_FROM, cacheWrite, longContext } = {}) {
  return Object.freeze({
    model,
    from,
    source: GEMINI_PRICES_SOURCE,
    read: GEMINI_PRICES_READ,
    input,
    cachedInput,
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
    output,
    ...(longContext ? { longContext: Object.freeze(longContext) } : {}),
  });
}

// A Gemini 4 model: its row now, and from 2027-01-12 with the dearer writes.
function gemini4Rows(model, input, cachedInput, output) {
  return [
    geminiRow(model, input, cachedInput, output),
    geminiRow(model, input, cachedInput, output, { from: GEMINI_CACHE_WRITE_CHANGE_FROM, cacheWrite: input * GEMINI_CACHE_WRITE_FACTOR }),
  ];
}

// Gemini 3.8 / 3.6 Flash: the introductory price, then the new one.
function flashRows(model) {
  return [
    geminiRow(model, 0.75, 0.075, 3.75),
    geminiRow(model, 1.5, 0.15, 7.5, { from: GEMINI_FLASH_PRICE_CHANGE_FROM }),
  ];
}

export const GEMINI_API_PRICE_ROWS = Object.freeze([
  ...gemini4Rows('gemini-4-carbon', 4, 0.2, 20),
  ...gemini4Rows('gemini-4-neon', 3, 0.15, 15),
  ...gemini4Rows('gemini-helium', 1.5, 0.075, 7.5),
  ...gemini4Rows('gemini-4-hydrogen', 1.5, 0.075, 7.5),
  ...flashRows('gemini-3.8-flash'),
  ...flashRows('gemini-3.6-flash'),
  geminiRow('gemini-3.5-flash-lite', 0.3, 0.03, 2.5),
  geminiRow('gemini-3.1-flash-lite', 0.25, 0.025, 1.5),
  geminiRow('gemini-3.1-pro-preview', 2, 0.2, 12, { longContext: { above: 200_000, input: 4, cachedInput: 0.4, output: 18 } }),
  geminiRow('gemini-3-flash-preview', 0.5, 0.05, 3),
]);

export const MODEL_BRIDGE_PRICE_TABLES = Object.freeze({
  [OPENAI_API_PROVIDER_TYPE]: OPENAI_API_PRICE_ROWS,
  [GEMINI_PROVIDER_TYPE]: GEMINI_API_PRICE_ROWS,
});

// What a turn's booking names as the source of its cost, per provider.
export const MODEL_BRIDGE_COST_SOURCES = Object.freeze({
  [OPENAI_API_PROVIDER_TYPE]: MODEL_BRIDGE_COST_SOURCE,
  [GEMINI_PROVIDER_TYPE]: 'oar-gemini-table',
});

/** The cost source of a bridge provider's estimates. */
export function modelBridgeCostSource(provider) {
  return MODEL_BRIDGE_COST_SOURCES[String(provider ?? '').trim().toLowerCase()] || MODEL_BRIDGE_COST_SOURCE;
}

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

/** The row of `table` in force for `model` at `at`, or null. */
export function priceRowAt(table, model, at) {
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return null;
  let found = null;
  for (const row of table || []) {
    if (row?.model !== model) continue;
    const from = Date.parse(row.from);
    if (!Number.isFinite(from) || from > time) continue;
    if (!found || from >= Date.parse(found.from)) found = row;
  }
  return found;
}

/**
 * The estimated cost in USD of tokens of `model` at `at`, or null.
 * `tables` defaults to the built-in ones.
 */
export function estimateModelBridgeCost({ provider, model, at, inputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens = 0, contextTokens = null }, { tables = MODEL_BRIDGE_PRICE_TABLES } = {}) {
  const found = priceRowAt(tables[provider], String(model || ''), at);
  if (!found) return null;
  const tier = found.longContext;
  const row = tier && contextTokens !== null && count(contextTokens) > Number(tier.above)
    ? { ...found, ...tier, cacheWrite: Number.isFinite(Number(tier.cacheWrite)) ? tier.cacheWrite : tier.input }
    : found;
  const cacheWrite = Number.isFinite(Number(row.cacheWrite)) ? Number(row.cacheWrite) : Number(row.input);
  const cost = (count(inputTokens) * Number(row.input)
    + count(cacheReadTokens) * Number(row.cachedInput)
    + count(cacheWriteTokens) * cacheWrite
    + count(outputTokens) * Number(row.output)) / TOKENS_PER_PRICE_UNIT;
  return Number.isFinite(cost) ? cost : null;
}

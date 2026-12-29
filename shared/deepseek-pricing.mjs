// DeepSeek's published prices, for the usage card's estimate of what this
// relay's DeepSeek turns cost. DeepSeek reports no cost per request, and
// Claude Code's own `total_cost_usd` is computed at Claude's prices, so the
// estimate is tokens times this table.
//
// Source: api-docs.deepseek.com/quick_start/pricing (USD) and its zh-cn page
// (CNY), read 2026-12-29. Prices are per 1M tokens: a cache hit, a cache
// miss (input DeepSeek had not cached) and output. Peak hours cost exactly
// twice the off-peak price. Peak is Monday to Friday 01:00–04:00 and
// 06:00–10:00 UTC (09:00–12:00 and 14:00–18:00 Beijing time); everything else
// is off-peak. On Chinese public holidays DeepSeek charges off-peak prices all
// day; the estimate doesn't know those dates, so turns at peak hours on a
// holiday are counted at double the real price.
//
// A model the table does not know gets no estimate (null), never a guess.
//
// Claude Code's WebSearch runs on DeepSeek's Search API. Source:
// api-docs.deepseek.com/guides/search (USD) and its zh-cn page (CNY), read
// 2026-10-24: $0.75 / ¥5 per 1,000 successful requests for each of Search
// and Fetch, charged from 2026-11-01 00:00 Beijing time (2026-10-31 16:00
// UTC), no peak or off-peak. DeepSeek stopped billing the searches the model
// triggers on 2026-11-18 (`chargedUntil`, 12:00 Beijing time; checked
// 2026-12-26, the table's `date`). Requests
// outside that window are counted but cost 0.
// Claude Code's WebFetch is not a Fetch request: it reads the page on the
// relay host and sends the text to the model (plain tokens), and DeepSeek's
// API refuses the server-side fetch tool (422, checked 2026-10-25). The Fetch
// price stays for a fetch DeepSeek might report one day.

export const DEEPSEEK_PRICING_SOURCE = Object.freeze({
  url: 'https://api-docs.deepseek.com/quick_start/pricing',
  date: '2026-12-29',
});

export const DEEPSEEK_SEARCH_PRICING = Object.freeze({
  url: 'https://api-docs.deepseek.com/guides/search',
  date: '2026-12-26',
  chargedFrom: '2026-10-31T16:00:00.000Z',
  // Free again from here on.
  chargedUntil: '2026-11-18T04:00:00.000Z',
  // Per 1,000 successful requests, the same for a search and a fetch.
  perThousand: Object.freeze({ USD: 0.75, CNY: 5 }),
});

export const DEEPSEEK_PRICE_CURRENCIES = Object.freeze(['USD', 'CNY']);

const TOKENS_PER_PRICE_UNIT = 1_000_000;

function prices(hit, miss, output) {
  return Object.freeze({ hit, miss, output });
}

const PRICE_TABLE = Object.freeze({
  'deepseek-flash': Object.freeze({
    offPeak: Object.freeze({ USD: prices(0.003, 0.15, 0.60), CNY: prices(0.02, 1, 4) }),
    peak: Object.freeze({ USD: prices(0.006, 0.30, 1.20), CNY: prices(0.04, 2, 8) }),
  }),
  'deepseek-v4-pro': Object.freeze({
    offPeak: Object.freeze({ USD: prices(0.022, 0.66, 1.98), CNY: prices(0.15, 4.5, 13.5) }),
    peak: Object.freeze({ USD: prices(0.044, 1.32, 3.96), CNY: prices(0.30, 9, 27) }),
  }),
});

// Ids DeepSeek still accepts and serves with the Flash model.
const PRICE_ALIASES = Object.freeze({
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
});

// [start, end) hours in UTC, Monday to Friday. The card shows them in the
// browser's time zone (plan-usage-view.mjs).
export const DEEPSEEK_PEAK_HOURS_UTC = Object.freeze([Object.freeze([1, 4]), Object.freeze([6, 10])]);
const PEAK_HOURS_UTC = DEEPSEEK_PEAK_HOURS_UTC;

function toDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const text = String(value ?? '').trim();
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The id the table prices a model under ("deepseek-v4-flash[1m]" → "deepseek-flash"), or '' when unknown. */
export function deepseekPricedModel(value) {
  const id = String(value ?? '').trim().toLowerCase().replace(/\[1m\]$/, '');
  if (PRICE_TABLE[id]) return id;
  return PRICE_ALIASES[id] || '';
}

/** Whether DeepSeek bills an instant at its peak price; null for an unreadable time. */
export function isDeepSeekPeakTime(at) {
  const date = toDate(at);
  if (!date) return null;
  const day = date.getUTCDay();
  if (day === 0 || day === 6) return false;
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes();
  return PEAK_HOURS_UTC.some(([start, end]) => minutes >= start * 60 && minutes < end * 60);
}

const MINUTE_MS = 60_000;
// A switch is at most a weekend plus a night away; a search that finds none
// in this span reports none.
const PEAK_SWITCH_SEARCH_MS = 8 * 24 * 60 * MINUTE_MS;
// The longest span the helpers walk, so an absurd range cannot hang a caller.
const PEAK_SPAN_LIMIT_MS = 40 * 24 * 60 * MINUTE_MS;

/**
 * The stretch from `from` to `to` (any two instants: a UTC day, a local day
 * of 23, 24 or 25 hours, a week) cut where the price changes:
 * `[{ from, to, peak }]` as Dates, in order, without a gap. Each minute is
 * asked of isDeepSeekPeakTime, the one rule the prices use, so this agrees
 * with what a turn is booked at. Empty for an unreadable or empty range.
 */
export function deepseekPeakSegments(from, to) {
  const start = toDate(from);
  const end = toDate(to);
  if (!start || !end) return [];
  const startMs = start.getTime();
  const endMs = Math.min(end.getTime(), startMs + PEAK_SPAN_LIMIT_MS);
  if (!(endMs > startMs)) return [];
  const segments = [];
  let segmentStart = startMs;
  let peak = isDeepSeekPeakTime(startMs);
  // The rule knows whole UTC minutes: every later check is on one.
  for (let at = (Math.floor(startMs / MINUTE_MS) + 1) * MINUTE_MS; at < endMs; at += MINUTE_MS) {
    const next = isDeepSeekPeakTime(at);
    if (next === peak) continue;
    segments.push({ from: new Date(segmentStart), to: new Date(at), peak });
    segmentStart = at;
    peak = next;
  }
  segments.push({ from: new Date(segmentStart), to: new Date(endMs), peak });
  return segments;
}

/**
 * Where DeepSeek's pricing stands at `now`:
 * - `peak`: the price in force (isDeepSeekPeakTime);
 * - `nextSwitchAt`: the next instant the price changes (a Date), which is on
 *   a later day after the last window of a day and on Monday from a Friday
 *   evening or a weekend; null if none is found within eight days;
 * - `untilMs`: the time from `now` to it, or null;
 * - `utcDay` and `peakWindowsUtc`: the peak windows `[{ from, to }]` of
 *   `now`'s UTC day (none on a weekend).
 * Null for an unreadable time. Chinese public holidays are not known here,
 * as they are not to the prices: their peak hours read as peak in both.
 */
export function deepseekPeakStatus(now) {
  const date = toDate(now);
  if (!date) return null;
  const nowMs = date.getTime();
  const ahead = deepseekPeakSegments(nowMs, nowMs + PEAK_SWITCH_SEARCH_MS);
  const nextSwitchAt = ahead.length > 1 ? ahead[0].to : null;
  const dayStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return {
    peak: isDeepSeekPeakTime(date),
    nextSwitchAt,
    untilMs: nextSwitchAt ? nextSwitchAt.getTime() - nowMs : null,
    utcDay: new Date(dayStart).toISOString().slice(0, 10),
    peakWindowsUtc: deepseekPeakSegments(dayStart, dayStart + 24 * 60 * MINUTE_MS)
      .filter((segment) => segment.peak)
      .map((segment) => ({ from: segment.from, to: segment.to })),
  };
}

/**
 * The price changes from `from` to `to` in a form that travels as JSON:
 * `{ from, to, peakAtStart, switches }` in ISO time. A reader without this
 * module (the browser) cuts any stretch inside it into the same segments
 * deepseekPeakSegments gives, and so needs no copy of the hours.
 */
export function deepseekPeakSchedule(from, to) {
  const segments = deepseekPeakSegments(from, to);
  if (!segments.length) return null;
  return {
    from: segments[0].from.toISOString(),
    to: segments[segments.length - 1].to.toISOString(),
    peakAtStart: segments[0].peak,
    switches: segments.slice(1).map((segment) => segment.from.toISOString()),
  };
}

/**
 * The prices per 1M tokens for a model at an instant: `{ hit, miss, output,
 * peak }`, or null for an unknown model, currency or time.
 */
export function deepseekPriceFor({ model, at, currency = 'USD' } = {}) {
  const entry = PRICE_TABLE[deepseekPricedModel(model)];
  const unit = String(currency ?? '').trim().toUpperCase();
  const peak = isDeepSeekPeakTime(at);
  if (!entry || !DEEPSEEK_PRICE_CURRENCIES.includes(unit) || peak === null) return null;
  return { ...entry[peak ? 'peak' : 'offPeak'][unit], peak };
}

function tokenCount(value) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

/**
 * What the tokens of one request (or one turn) cost at DeepSeek's price for
 * its time, in `currency` (USD or CNY). A missing count is 0. Null when the
 * model, the currency or the time is unknown.
 */
export function estimateCost({ model, at, hitTokens = 0, missTokens = 0, outputTokens = 0, currency = 'USD' } = {}) {
  const price = deepseekPriceFor({ model, at, currency });
  if (!price) return null;
  const cost = (
    tokenCount(hitTokens) * price.hit
    + tokenCount(missTokens) * price.miss
    + tokenCount(outputTokens) * price.output
  ) / TOKENS_PER_PRICE_UNIT;
  // Ten decimals: enough for a single token, and no binary-float tails.
  return Math.round(cost * 1e10) / 1e10;
}

/**
 * What the web searches and fetches of one turn cost at the time `at`, in
 * `currency`: 0 outside the time DeepSeek charged for them, null for an
 * unreadable time or an unknown currency. Flat per request, peak or not.
 */
export function estimateSearchCost({ at, searchRequests = 0, fetchRequests = 0, currency = 'USD' } = {}) {
  const date = toDate(at);
  const unit = String(currency ?? '').trim().toUpperCase();
  const price = DEEPSEEK_SEARCH_PRICING.perThousand[unit];
  if (!date || price === undefined) return null;
  const time = date.getTime();
  if (time < Date.parse(DEEPSEEK_SEARCH_PRICING.chargedFrom)) return 0;
  if (time >= Date.parse(DEEPSEEK_SEARCH_PRICING.chargedUntil)) return 0;
  const cost = (tokenCount(searchRequests) + tokenCount(fetchRequests)) * price / 1000;
  return Math.round(cost * 1e10) / 1e10;
}

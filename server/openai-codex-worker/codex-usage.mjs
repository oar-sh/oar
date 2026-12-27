/**
 * Tokens, cost and the context meter of a Codex chat.
 *
 * - Cost is booked per call at the tap (plan §3): every Responses call Codex
 *   makes, its sub-agents' included, reports its usage there, priced on its
 *   own with the OpenAI API table (shared/model-bridge-pricing.mjs, so a call
 *   above the long-context step is priced at that tier) and summed per model
 *   until the turn's booking takes it. Responses' `input_tokens` includes the
 *   cached ones: fresh input = input − cached. Calls made after a turn ended
 *   (a background sub-agent) go to the next booking.
 * - The cost source is the bridge table's ('oar-bridge-table'): the same
 *   prices as openai-api, and already a source the booking accepts.
 * - The context meter comes from thread/tokenUsage/updated (the last call's
 *   input + output against modelContextWindow).
 */
import { MODEL_BRIDGE_COST_SOURCE, estimateModelBridgeCost } from '../../shared/model-bridge-pricing.mjs';
import { MODEL_BRIDGE_SPEND_CAP_PATH, OPENAI_API_PROVIDER_TYPE } from '../../shared/model-bridge-providers.mjs';

export const CODEX_COST_SOURCE = MODEL_BRIDGE_COST_SOURCE;
export const CODEX_PRICE_TABLE = OPENAI_API_PROVIDER_TYPE;
const SNAPSHOT_SUFFIX = /-\d{4}-\d{2}-\d{2}$/;

function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * The price of one call (tapUsageFrom's fields): the answered model's, else
 * its snapshot base's. A model the table does not know is costUnknown, never
 * another model's rate. The asked model stands in only when the call named
 * no model at all.
 */
export function codexCallCost({ model = '', fallbackModel = '', usage = {}, at = new Date().toISOString(), estimate = estimateModelBridgeCost } = {}) {
  const input = count(usage.inputTokens);
  const cached = Math.min(count(usage.cachedInputTokens), input);
  const tokens = {
    inputTokens: input - cached,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    outputTokens: count(usage.outputTokens),
    contextTokens: input,
  };
  const answered = String(model || '').trim();
  const candidates = answered ? [answered, answered.replace(SNAPSHOT_SUFFIX, '')] : [String(fallbackModel || '')];
  const names = [...new Set(candidates.map((name) => name.trim().toLowerCase()).filter(Boolean))];
  for (const name of names) {
    const costUsd = estimate({ provider: CODEX_PRICE_TABLE, model: name, at, ...tokens });
    if (costUsd !== null) return { model: name, costUsd, ...tokens };
  }
  return { model: names[0] || '', costUsd: null, ...tokens };
}

/** The worker's ledger of tap calls, per model, until a booking takes them. */
export function createCodexUsageLedger({ now = () => new Date(), estimate = estimateModelBridgeCost, getFallbackModel = () => '' } = {}) {
  const byModel = new Map();
  let postingUsd = 0;
  let postingMonth = null;
  const pricedUsd = (entries) => entries.reduce((total, entry) => total + (Number.isFinite(entry?.costUsd) ? entry.costUsd : 0), 0);

  /** One call the tap metered (its onUsage info). */
  function record({ model = '', usage = {} } = {}) {
    if (!usage) return null;
    const priced = codexCallCost({ model, fallbackModel: getFallbackModel(), usage, at: now().toISOString(), estimate });
    const key = priced.model || 'unknown';
    const entry = byModel.get(key) || {
      model: key, calls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsd: 0, costUnknown: false,
    };
    entry.calls += 1;
    entry.inputTokens += priced.inputTokens;
    entry.cacheReadTokens += priced.cacheReadTokens;
    entry.outputTokens += priced.outputTokens;
    entry.reasoningTokens += count(usage.reasoningTokens);
    if (priced.costUsd === null) entry.costUnknown = true;
    else entry.costUsd += priced.costUsd;
    byModel.set(key, entry);
    return priced;
  }

  /** The /api/turn-token-usage `models` entries since the last take; the ledger is empty after. */
  function take() {
    const entries = [...byModel.values()].map((entry) => ({
      model: entry.model,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheWriteTokens: entry.cacheWriteTokens,
      reasoningTokens: entry.reasoningTokens,
      costUsd: entry.costUnknown ? null : entry.costUsd,
      costSource: entry.costUnknown ? null : CODEX_COST_SOURCE,
      ...(entry.costUnknown ? { costUnknown: true } : {}),
    }));
    byModel.clear();
    postingUsd += pricedUsd(entries);
    return entries;
  }

  /** A take's entries the relay booked (the post went through): the cap reads them from the relay now. */
  function booked(entries = []) {
    postingUsd = Math.max(0, postingUsd - pricedUsd(entries));
  }

  /**
   * The priced cost not booked yet, which the spend cap adds: what the ledger
   * holds since the last take, and what a take holds until its post went
   * through (a post that never does stays counted). `month` is the relay's
   * cap month: when it turns, the old month's unbooked cost no longer counts.
   */
  function unbookedUsd(month = null) {
    if (month) {
      if (postingMonth && postingMonth !== month) postingUsd = 0;
      postingMonth = month;
    }
    return [...byModel.values()].reduce((total, entry) => total + entry.costUsd, 0) + postingUsd;
  }

  return { record, take, booked, size: () => byModel.size, unbookedUsd };
}

// A codex-plan chat's tokens are the ChatGPT plan's: no price, no table.
export const CODEX_PLAN_COST_SOURCE = 'subscription';
const PLAN_FIELDS = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens'];

function planTotals(total = {}) {
  const input = count(total.inputTokens);
  const cached = Math.min(count(total.cachedInputTokens), input);
  return {
    inputTokens: input - cached,
    cacheReadTokens: cached,
    cacheWriteTokens: count(total.cacheWriteInputTokens),
    outputTokens: count(total.outputTokens),
    reasoningTokens: count(total.reasoningOutputTokens),
  };
}

/**
 * The ledger of a codex-plan worker (no tap, so no per-call usage): every
 * thread's running total from thread/tokenUsage/updated, its sub-agents'
 * threads too. A booking takes, per thread, its total minus the total at the
 * thread's last booking, under the turn's model; cost null, source
 * 'subscription'. A field whose total went down (a restarted thread) books
 * nothing and the new total is the base.
 */
export function createCodexPlanUsageLedger({ getFallbackModel = () => '' } = {}) {
  const latest = new Map();
  const booked = new Map();

  /** thread/tokenUsage/updated's params. */
  function observe(params = {}) {
    const threadId = String(params?.threadId || '').trim();
    const total = params?.tokenUsage?.total;
    if (!threadId || !total) return;
    latest.set(threadId, planTotals(total));
  }

  /** The `models` entries of the growth since the last take (`model`: the turn's). */
  function take({ model = '' } = {}) {
    const name = String(model || getFallbackModel() || '').trim().toLowerCase() || 'unknown';
    const sum = Object.fromEntries(PLAN_FIELDS.map((field) => [field, 0]));
    for (const [threadId, total] of latest) {
      const base = booked.get(threadId) || null;
      for (const field of PLAN_FIELDS) {
        const grew = total[field] - (base ? base[field] : 0);
        if (grew > 0) sum[field] += grew;
      }
      booked.set(threadId, total);
    }
    if (!PLAN_FIELDS.some((field) => sum[field] > 0)) return [];
    return [{ model: name, ...sum, costUsd: null, costSource: CODEX_PLAN_COST_SOURCE }];
  }

  return { observe, take, record: () => null, size: () => latest.size, unbookedUsd: () => 0 };
}

/** The context-usage payload (the shape the context view reads) of a fill `{used, size}`. */
export function buildCodexContextUsage({ fill, model = '' } = {}) {
  if (!fill || fill.used === null || fill.used === undefined) return null;
  const maxTokens = fill.size || null;
  const contextUsage = {
    model,
    totalTokens: fill.used,
    ...(maxTokens ? { maxTokens, percentage: Math.round((fill.used / maxTokens) * 10000) / 100 } : {}),
    categories: [],
  };
  const modelUsage = { [model]: { ...(maxTokens ? { contextWindow: maxTokens } : {}) } };
  return { contextUsage, modelUsage };
}

// ─── The monthly spend cap ───────────────────────────────────────────────────
//
// The relay's monthly OpenAI spend cap, checked before every model call of
// the key's workers. One cap covers `openai-api` and `openai-codex`: both
// bill the same key (shared/model-bridge-providers.mjs, alsoRuns).
//
// The check asks the relay (MODEL_BRIDGE_SPEND_CAP_PATH) for the cap and the
// month's booked cost over both paths, adds what this worker's ledger holds
// and has not booked yet, and refuses at or over the cap. What it reads comes
// from the relay and from the worker's own metering, never from the model.
// Anything it cannot read throws: the call is refused then (fails closed).
//
// The Codex tap (server/model-bridge/responses-tap.mjs) calls the gate below
// before each call goes upstream. A refusal comes back to Codex as OpenAI's
// own 429 with the code `oar_spend_cap`, which classifyCodexFailure turns
// into `openai-codex.spend-cap`; a check that throws is the tap's 503. The
// bridge worker uses the same check (bridge-server.mjs beforeMessage).

export const OAR_SPEND_CAP_CODE = 'oar_spend_cap';
export const SPEND_CAP_MESSAGE = 'The relay\'s monthly OpenAI spend cap is reached.';
// How long the relay may take to answer before the call is refused.
export const SPEND_CAP_READ_TIMEOUT_MS = 10_000;

const usd = (value) => `$${Number(value).toFixed(2)}`;

/**
 * @param {object} options
 * @param {string} options.workerKind the worker's kind ('openai-codex', 'openai-api')
 * @param {(method: string, path: string, body?: object, options?: object) => Promise<object>} options.api
 *   the worker's relay client (shared/worker-runtime/api-client.mjs)
 * @param {(month: string|null) => number} [options.unbookedUsd] the ledger's cost not booked yet (month: the relay's cap month)
 * @returns {() => Promise<{allowed: boolean, message?: string}>}
 */
export function createSpendCapCheck({ workerKind, api, unbookedUsd = () => 0, timeoutMs = SPEND_CAP_READ_TIMEOUT_MS } = {}) {
  if (typeof api !== 'function') throw new Error('createSpendCapCheck: api is required');
  const kind = String(workerKind || '').trim().toLowerCase();
  return async () => {
    const state = await api('GET', `${MODEL_BRIDGE_SPEND_CAP_PATH}?kind=${encodeURIComponent(kind)}`, undefined, { signal: AbortSignal.timeout(timeoutMs) });
    if (!state || typeof state !== 'object') throw new Error('The spend cap state is unreadable');
    if (state.capUsd === null) return { allowed: true };
    const capUsd = Number(state.capUsd);
    const spentUsd = Number(state.spentUsd);
    if (typeof state.capUsd !== 'number' || !Number.isFinite(capUsd) || capUsd <= 0 || !Number.isFinite(spentUsd) || spentUsd < 0) {
      throw new Error('The spend cap state is unreadable');
    }
    const unbooked = Number(unbookedUsd(typeof state.month === 'string' ? state.month : null));
    const totalUsd = spentUsd + (Number.isFinite(unbooked) && unbooked > 0 ? unbooked : 0);
    if (totalUsd < capUsd) return { allowed: true };
    return { allowed: false, message: `${SPEND_CAP_MESSAGE} (${usd(totalUsd)} of ${usd(capUsd)} this month)` };
  };
}

/**
 * @param {object} [options]
 * @param {null|((call: {method: string, path: string}) => (null|{allowed: boolean, message?: string}|Promise<null|{allowed: boolean, message?: string}>))} [options.check]
 *   the cap check (createSpendCapCheck); null allows every call
 * @returns {(call: {method: string, path: string}) => Promise<null|{status: number, type: string, code: string, message: string}>}
 *   the tap's beforeCall
 */
export function createCodexSpendCapGate({ check = null } = {}) {
  return async (call) => {
    // The model list costs nothing; only calls that bill are checked.
    if (typeof check !== 'function' || String(call?.method || '').toUpperCase() === 'GET') return null;
    const verdict = await check(call);
    if (!verdict || verdict.allowed !== false) return null;
    return {
      status: 429,
      type: 'insufficient_quota',
      code: OAR_SPEND_CAP_CODE,
      message: String(verdict.message || '').trim() || SPEND_CAP_MESSAGE,
    };
  };
}

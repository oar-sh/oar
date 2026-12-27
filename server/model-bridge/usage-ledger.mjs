// The bridge worker's ledger of model calls: each call the bridge answered,
// priced on its own (so a call above a long-context step is priced at that
// tier) with the provider's dated table, summed per model until the turn's
// token booking takes it (bridge-claude-backend.mjs turnTokenCost).
//
// The CLI's own per-turn totals stay the source of the token counts; the
// ledger gives the cost and the counts Anthropic's usage has no field for
// (reasoning tokens). Calls made after a turn ended (a background sub-agent)
// are taken by the next booking of that model. A take's cost stays counted
// for the spend cap until its booking went through (`booked`).

import { estimateModelBridgeCost } from '../../shared/model-bridge-pricing.mjs';
import { relayModelId } from './bridge-models.mjs';

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

export function createBridgeUsageLedger({ provider, now = () => new Date(), estimate = estimateModelBridgeCost } = {}) {
  const byModel = new Map();
  let postingUsd = 0;
  let postingMonth = null;
  const heldUsd = (taken) => (Array.isArray(taken) ? taken : [taken])
    .reduce((total, entry) => total + (Number.isFinite(entry?.heldUsd) ? entry.heldUsd : 0), 0);

  /** One answered call: `usage` in Anthropic's fields, `vendorUsage` beside it. */
  function record({ model, usage = {}, vendorUsage = {} } = {}) {
    const key = relayModelId(model).toLowerCase();
    if (!key) return;
    const inputTokens = count(usage.input_tokens);
    const cacheReadTokens = count(usage.cache_read_input_tokens);
    const cacheWriteTokens = count(usage.cache_creation_input_tokens);
    const outputTokens = count(usage.output_tokens);
    const costUsd = estimate({
      provider,
      model: key,
      at: now().toISOString(),
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      contextTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
    });
    const entry = byModel.get(key) || { calls: 0, costUsd: 0, costUnknown: false, reasoningTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
    entry.calls += 1;
    entry.inputTokens += inputTokens;
    entry.cacheReadTokens += cacheReadTokens;
    entry.outputTokens += outputTokens;
    entry.reasoningTokens += count(vendorUsage.reasoning_tokens);
    if (costUsd === null) entry.costUnknown = true;
    else entry.costUsd += costUsd;
    byModel.set(key, entry);
  }

  /**
   * What the ledger holds for `model` since the last take, and forget it; null
   * when nothing. Its priced cost (`heldUsd`) still counts until `booked`.
   */
  function take(model) {
    const key = relayModelId(model).toLowerCase();
    const entry = byModel.get(key);
    if (!entry) return null;
    byModel.delete(key);
    postingUsd += entry.costUsd;
    return { ...entry, costUsd: entry.costUnknown ? null : entry.costUsd, heldUsd: entry.costUsd };
  }

  /** Takes (one or a list) whose booking the relay has now: the cap reads them from the relay. */
  function booked(taken = []) {
    postingUsd = Math.max(0, postingUsd - heldUsd(taken));
  }

  /**
   * The priced cost not booked yet, which the spend cap adds: every model
   * since its last take, and the takes whose booking has not gone through (a
   * booking that never does stays counted). `month` is the relay's cap month:
   * when it turns, the old month's unbooked cost no longer counts.
   */
  function unbookedUsd(month = null) {
    if (month) {
      if (postingMonth && postingMonth !== month) postingUsd = 0;
      postingMonth = month;
    }
    return [...byModel.values()].reduce((total, entry) => total + entry.costUsd, 0) + postingUsd;
  }

  return {
    record,
    take,
    booked,
    peek: (model) => { const entry = byModel.get(relayModelId(model).toLowerCase()); return entry ? { ...entry } : null; },
    unbookedUsd,
  };
}

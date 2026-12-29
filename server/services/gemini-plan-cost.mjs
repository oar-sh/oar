'use strict';

/**
 * What a Gemini (Google AI plan) turn would cost at Gemini API prices: a
 * notional figure, never charged (the plan is billed flat), shown on the
 * Gemini plan tab like the Claude subscription's "at API prices".
 *
 * - The price is the Gemini API tab's own: the dated rows of
 *   shared/model-bridge-pricing.mjs (GEMINI_API_PRICE_ROWS), the row in force
 *   at the turn's time. agy's ids carry the effort (`<base>-high`); the
 *   lookup uses the base. There is no second table.
 * - A model without a row is never guessed: its tokens are booked as cost
 *   unknown (no cost), and the charts name it "without a price".
 * - The figure has its own cost source (GEMINI_PLAN_COST_SOURCE), so no reader
 *   takes it for money a provider charged.
 * - What agy's token fields hold is read from the fixtures: its total is the
 *   sum of fresh input, output, cache reads, cache writes and thoughts, so
 *   each is priced on its own, thoughts at the output rate. No signed-in turn
 *   has confirmed that yet (docs/gemini-plan-live-checklist.md), so the
 *   figure is labelled "estimate, unconfirmed".
 * - `backfillGeminiPlanEstimates` prices the turn rows booked before this
 *   (since GEMINI_PLAN_ESTIMATE_SINCE) once: a row it priced carries the cost
 *   source, so a second run finds nothing to do.
 */

import { GEMINI_PROVIDER_TYPE } from '../../shared/model-bridge-providers.mjs';
import { MODEL_BRIDGE_PRICE_TABLES, estimateModelBridgeCost } from '../../shared/model-bridge-pricing.mjs';
import { GEMINI_PLAN_PROVIDER_ID } from '../../shared/gemini-plan.mjs';
import { splitGeminiPlanModelId } from '../gemini-plan-worker/gemini-plan-models.mjs';
import { hasProjectUsage, PROJECT_USAGE_TURNS_TABLE } from '../migrations/0050-project-usage.mjs';
import { TOKEN_USAGE_DAYS_TABLE, TURN_TOKEN_USAGE_TABLE } from '../migrations/0036-token-usage.mjs';

export const GEMINI_PLAN_COST_SOURCE = 'oar-gemini-plan-estimate';
// How the figure is labelled until a signed-in turn confirms the token fields.
export const GEMINI_PLAN_ESTIMATE_LABEL = 'estimate, unconfirmed';
// The first turns the backfill prices: the day the Gemini rows hold from.
export const GEMINI_PLAN_ESTIMATE_SINCE = '2026-12-26T00:00:00.000Z';

/** The model id the price table keys: agy's id without its effort suffix. */
export function geminiPlanPriceModel(model) {
  return splitGeminiPlanModelId(String(model || '').trim().toLowerCase()).base;
}

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

/**
 * The booking of one turn's tokens of `model` at `at`:
 * `{ costUsd, costSource, costUnknown }`, costUsd null and costUnknown true
 * when no row prices the model then. `tables` defaults to the built-in ones.
 */
export function geminiPlanTurnEstimate({ model, at, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } = {}, { tables = MODEL_BRIDGE_PRICE_TABLES } = {}) {
  const costUsd = estimateModelBridgeCost({
    provider: GEMINI_PROVIDER_TYPE,
    model: geminiPlanPriceModel(model),
    at,
    inputTokens: count(inputTokens),
    cacheReadTokens: count(cacheReadTokens),
    cacheWriteTokens: count(cacheWriteTokens),
    outputTokens: count(outputTokens) + count(reasoningTokens),
  }, { tables });
  return costUsd === null
    ? { costUsd: null, costSource: GEMINI_PLAN_COST_SOURCE, costUnknown: true }
    : { costUsd, costSource: GEMINI_PLAN_COST_SOURCE, costUnknown: false };
}

/** Whether a booking of `provider` is priced here: a gemini-plan one without a cost of its own. */
export function needsGeminiPlanEstimate(provider, entry) {
  return provider === GEMINI_PLAN_PROVIDER_ID && entry?.costUsd == null && !entry?.costSource;
}

const PRICED_COLUMNS = ['input_tokens', 'output_tokens', 'cache_write_tokens', 'cache_read_tokens'];

/**
 * Prices the gemini-plan turn rows booked without a cost since `since`, in
 * one transaction: the turn row, its day row and its project filing get the
 * estimate (or, without a price row, the tokens as cost unknown). Returns the
 * rows priced; 0 on a second run. Never throws.
 */
export function backfillGeminiPlanEstimates(db, { since = GEMINI_PLAN_ESTIMATE_SINCE, tables = MODEL_BRIDGE_PRICE_TABLES, logger = console } = {}) {
  try {
    return db.transaction(() => {
      const rows = db.prepare(`
        SELECT * FROM ${TURN_TOKEN_USAGE_TABLE}
        WHERE provider = ? AND cost_usd IS NULL AND cost_source IS NULL AND at >= ?
        ORDER BY at, turn_id, run_id, model`).all(GEMINI_PLAN_PROVIDER_ID, since);
      if (!rows.length) return 0;
      const turn = db.prepare(`UPDATE ${TURN_TOKEN_USAGE_TABLE} SET cost_usd = @costUsd, cost_source = @costSource, cost_unknown = @costUnknown
        WHERE turn_id = @turnId AND run_id = @runId AND model = @model`);
      const day = db.prepare(`UPDATE ${TOKEN_USAGE_DAYS_TABLE} SET
          cost_usd = CASE WHEN @costUsd IS NULL THEN cost_usd ELSE COALESCE(cost_usd, 0) + @costUsd END,
          unknown_cost_tokens = unknown_cost_tokens + @unknownTokens
        WHERE day = @day AND provider = @provider AND billing = @billing AND model = @model AND source = 'turns'`);
      const filing = hasProjectUsage(db)
        ? db.prepare(`UPDATE ${PROJECT_USAGE_TURNS_TABLE} SET cost_usd = @costUsd, cost_source = @costSource, cost_unknown = @costUnknown
          WHERE turn_id = @turnId AND run_id = @runId AND model = @model AND cost_usd IS NULL`)
        : null;
      for (const row of rows) {
        const priced = geminiPlanTurnEstimate({
          model: row.model,
          at: row.at,
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cacheReadTokens: row.cache_read_tokens,
          cacheWriteTokens: row.cache_write_tokens,
          reasoningTokens: row.reasoning_tokens,
        }, { tables });
        const key = { turnId: row.turn_id, runId: row.run_id, model: row.model };
        const booking = { ...key, costUsd: priced.costUsd, costSource: priced.costSource, costUnknown: priced.costUnknown ? 1 : 0 };
        turn.run(booking);
        filing?.run(booking);
        day.run({
          day: row.day,
          provider: row.provider,
          billing: row.billing,
          model: row.model,
          costUsd: priced.costUsd,
          unknownTokens: priced.costUnknown ? PRICED_COLUMNS.reduce((sum, column) => sum + count(row[column]), 0) : 0,
        });
      }
      return rows.length;
    })();
  } catch (error) {
    try { logger?.warn?.(`[token-usage] the Gemini plan estimate backfill failed; it runs again at the next start: ${error?.message || error}`); } catch {}
    return 0;
  }
}

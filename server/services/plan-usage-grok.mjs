'use strict';

/**
 * Grok / xAI plan usage.
 *
 * There is no ACP plan-quota RPC (probed 2026-08-08: session/usage, x.ai/usage,
 * … all Method not found). Authoritative remaining credits live only in the
 * product `/usage` TUI. What the agent *does* return is rich per-prompt usage
 * on the session/prompt result `_meta.usage` (tokens + costUsdTicks).
 *
 * So the Grok card is reconstructed like Cursor's estimated path:
 *  - always show the latest turn's token/cost detail when a snapshot exists;
 *  - optionally accumulate turn cost into a monthly cycle when the user enters
 *    a monthly USD allowance + reset day;
 *  - badge meters as estimated and link to the console for real billing.
 */

import {
  SOURCE_CACHE,
  SOURCE_LIVE,
  SOURCE_MANUAL,
  SOURCE_WORKER,
  STATUS_NOT_CONFIGURED,
  STATUS_OK,
  STATUS_PARTIAL,
  STATUS_UNAVAILABLE,
  buildDetailSection,
  buildMeter,
  buildProviderCard,
  buildUnavailableCard,
  pickNonNegative,
  pickNumber,
  roundCurrency,
  toFiniteNumber,
  toIsoTimestamp,
  toTrimmedString,
} from './plan-usage-contract.mjs';
import { tokenTwin } from './plan-usage-tokens.mjs';
import { fmtMoneyServer, fmtThousandsServer, tServer } from '../i18n.mjs';
// Reuse Cursor's cycle calendar (same monthly reset-day semantics).
import {
  DEFAULT_CURSOR_RESET_DAY,
  normalizeCursorResetDay,
  resolveCursorBillingCycle,
} from './plan-usage-cursor.mjs';

export const GROK_PROVIDER_ID = 'grok';
export const GROK_LABEL = 'Grok';

/** Console landing for SuperGrok / API billing (card footer link). */
export const GROK_BILLING_URL = 'https://console.x.ai';

/**
 * ACP reports cost as integer ticks. Working assumption: 1 USD = 1e9 ticks
 * (a live grok-4.5 turn reported costUsdTicks=148864000 for ~14k tokens,
 * which reads as $0.149 at 1e9 ticks/USD).
 *
 * Calibration attempt 2026-08-08: exact USD verification is impossible for
 * OIDC subscription logins — the account has no dollar billing at all, only
 * a weekly SuperGrok percentage quota on grok.com (console.x.ai shows
 * nothing). Magnitude cross-check: ~$2.45 of tick-USD booked locally lined
 * up with 25% of a weekly plan quota, implying a weekly allowance in the
 * $10-40-equivalent range — plausible at 1e9, implausible (<$1/week) at
 * 1e10. So 1e9 is very likely right but unprovable to the cent; everything
 * derived from it stays labeled "estimated".
 */
export const COST_USD_TICKS_PER_USD = 1_000_000_000;

export const DEFAULT_GROK_RESET_DAY = DEFAULT_CURSOR_RESET_DAY;

export function costUsdTicksToUsd(ticks) {
  const numeric = toFiniteNumber(ticks);
  if (numeric === null || numeric < 0) return null;
  // Full precision here: rounding per turn before the cycle ledger sums the
  // values would book every sub-cent turn as $0.00 forever. Display formatting
  // (formatUsd / roundCurrency) rounds at render time.
  return numeric / COST_USD_TICKS_PER_USD;
}

export function normalizeGrokAllowanceSettings(raw = {}) {
  const monthlyUsd = (() => {
    const value = toFiniteNumber(raw?.monthlyUsd);
    // A $0 allowance cannot meter anything ("$X of $0.00 used") — treat it
    // as unset, same as negative or missing.
    if (value === null || value <= 0) return null;
    return Math.round(value * 100) / 100;
  })();
  return {
    monthlyUsd,
    resetDay: normalizeCursorResetDay(
      raw?.resetDay === null || raw?.resetDay === undefined || raw?.resetDay === ''
        ? DEFAULT_GROK_RESET_DAY
        : raw.resetDay,
    ),
  };
}

export function resolveGrokBillingCycle(options = {}) {
  return resolveCursorBillingCycle({
    resetDay: options.resetDay ?? DEFAULT_GROK_RESET_DAY,
    now: options.now,
  });
}

/**
 * Normalize a single turn's usage from ACP prompt-result `_meta` (or a
 * usage_update payload). Returns null when nothing usable is present.
 */
export function normalizeGrokTurnUsage(raw = {}) {
  if (!raw || typeof raw !== 'object') return null;

  // Accept both the nested `_meta.usage` shape and a flattened worker body.
  const usage = raw.usage && typeof raw.usage === 'object' ? raw.usage : raw;
  const meta = raw._meta && typeof raw._meta === 'object' ? raw._meta : raw;

  const inputTokens = pickNonNegative(
    usage.inputTokens,
    usage.input_tokens,
    meta.inputTokens,
    meta.input_tokens,
  );
  const outputTokens = pickNonNegative(
    usage.outputTokens,
    usage.output_tokens,
    meta.outputTokens,
    meta.output_tokens,
  );
  const totalTokens = pickNonNegative(
    usage.totalTokens,
    usage.total_tokens,
    meta.totalTokens,
    meta.total_tokens,
  );
  const cachedReadTokens = pickNonNegative(
    usage.cachedReadTokens,
    usage.cacheReadTokens,
    usage.cache_read_tokens,
    meta.cachedReadTokens,
  );
  const cacheCreationTokens = pickNonNegative(
    usage.cacheCreationTokens,
    usage.cacheWriteTokens,
    usage.cache_creation_tokens,
    meta.cacheCreationTokens,
  );
  const reasoningTokens = pickNonNegative(
    usage.reasoningTokens,
    usage.reasoning_tokens,
    meta.reasoningTokens,
  );
  const costUsd = pickNonNegative(
    usage.costUsd,
    usage.cost_usd,
    meta.costUsd,
  ) ?? costUsdTicksToUsd(
    pickNumber(usage.costUsdTicks, usage.cost_usd_ticks, meta.costUsdTicks),
  );
  const apiDurationMs = pickNonNegative(usage.apiDurationMs, usage.api_duration_ms, meta.apiDurationMs);
  const modelCalls = pickNonNegative(usage.modelCalls, usage.model_calls);
  const numTurns = pickNonNegative(usage.numTurns, usage.num_turns, meta.numTurns);
  const modelId = toTrimmedString(
    usage.modelId
    || usage.model
    || meta.modelId
    || meta.model
    || raw.modelId
    || raw.model,
  );

  const modelUsageRaw = usage.modelUsage || usage.model_usage || meta.modelUsage || null;
  const modelUsage = [];
  if (modelUsageRaw && typeof modelUsageRaw === 'object') {
    for (const [model, entry] of Object.entries(modelUsageRaw)) {
      if (!entry || typeof entry !== 'object') continue;
      // ACP `_meta` ships a { modelName: entry } map, but a worker re-posting
      // an already-normalized blob ships an array — whose Object.entries keys
      // are indices ("0"), so the entry's own model field must win there.
      const modelName = toTrimmedString(Array.isArray(modelUsageRaw) ? entry.model : model);
      if (!modelName) continue;
      modelUsage.push({
        model: modelName,
        inputTokens: pickNonNegative(entry.inputTokens, entry.input_tokens),
        outputTokens: pickNonNegative(entry.outputTokens, entry.output_tokens),
        totalTokens: pickNonNegative(entry.totalTokens, entry.total_tokens),
        cachedReadTokens: pickNonNegative(entry.cachedReadTokens, entry.cacheReadTokens),
        cacheCreationTokens: pickNonNegative(entry.cacheCreationTokens, entry.cacheWriteTokens),
        reasoningTokens: pickNonNegative(entry.reasoningTokens),
        costUsd: pickNonNegative(entry.costUsd)
          ?? costUsdTicksToUsd(pickNumber(entry.costUsdTicks, entry.cost_usd_ticks)),
        modelCalls: pickNonNegative(entry.modelCalls),
        apiDurationMs: pickNonNegative(entry.apiDurationMs),
      });
    }
  }

  // apiDurationMs is deliberately not a signal: a duration-only payload has
  // no tokens or cost and would only inflate the cycle's turn count.
  const hasSignal = [
    inputTokens, outputTokens, totalTokens, cachedReadTokens, cacheCreationTokens,
    reasoningTokens, costUsd,
  ].some((value) => value !== null) || modelUsage.length > 0;

  if (!hasSignal) return null;

  return {
    modelId,
    inputTokens,
    outputTokens,
    totalTokens,
    cachedReadTokens,
    cacheCreationTokens,
    reasoningTokens,
    costUsd,
    apiDurationMs,
    modelCalls,
    numTurns,
    modelUsage,
    capturedAt: toIsoTimestamp(raw.capturedAt) || new Date().toISOString(),
  };
}

/**
 * Extract usage from a live ACP session/prompt result object.
 */
export function extractGrokUsageFromPromptResult(promptResult = null) {
  if (!promptResult || typeof promptResult !== 'object') return null;
  const meta = promptResult._meta && typeof promptResult._meta === 'object'
    ? promptResult._meta
    : null;
  if (!meta) return null;
  return normalizeGrokTurnUsage({
    ...meta,
    usage: meta.usage,
    modelId: meta.modelId,
    inputTokens: meta.inputTokens,
    outputTokens: meta.outputTokens,
    totalTokens: meta.totalTokens,
    cachedReadTokens: meta.cachedReadTokens,
    reasoningTokens: meta.reasoningTokens,
    costUsdTicks: meta.usage?.costUsdTicks ?? meta.costUsdTicks,
  });
}

function formatUsd(value, locale = 'en') {
  const numeric = roundCurrency(value);
  return numeric === null ? null : fmtMoneyServer(locale, numeric, 'USD') ?? `$${numeric.toFixed(2)}`;
}

function formatTokens(value, locale = 'en') {
  const numeric = toFiniteNumber(value);
  if (numeric === null || numeric < 0) return null;
  if (numeric < 1000) return String(Math.round(numeric));
  return fmtThousandsServer(locale, numeric);
}

/**
 * The tokens of a turn or of a model in it, for the Cost / Tokens switch: the
 * total Grok reports, else input and output together; null when it reported
 * neither (the figure then stays in money).
 */
function tokensOf(entry) {
  const total = toFiniteNumber(entry?.totalTokens);
  if (total !== null && total >= 0) return total;
  const parts = [toFiniteNumber(entry?.inputTokens), toFiniteNumber(entry?.outputTokens)].filter((value) => value !== null && value >= 0);
  return parts.length ? parts.reduce((sum, value) => sum + value, 0) : null;
}

function formatDuration(ms, locale = 'en') {
  const value = toFiniteNumber(ms);
  if (value === null || value < 0) return null;
  const totalSeconds = Math.round(value / 1000);
  if (totalSeconds < 60) return tServer(locale, 'planUsage.grok.duration.seconds', '{count}s', { count: totalSeconds });
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds
    ? tServer(locale, 'planUsage.grok.duration.minutesSeconds', '{minutes}m {seconds}s', { minutes, seconds })
    : tServer(locale, 'planUsage.grok.duration.minutes', '{count}m', { count: minutes });
}

/**
 * A plain sentence for why the live plan-quota read had no figure, from the
 * reason code grok-billing-usage.mjs records, with the time of that read when
 * known. Null without a reason, so callers fall back to the general wording.
 */
export function describeGrokBillingFailure(failure = null, { locale = 'en' } = {}) {
  const reason = toTrimmedString(failure?.reason);
  if (!reason) return null;
  let sentence;
  if (reason === 'no-login') {
    sentence = tServer(locale, 'planUsage.grok.failure.noLogin', 'Grok is not logged in on this relay, so there is no plan quota to read.');
  } else if (reason === 'login-expired') {
    sentence = tServer(locale, 'planUsage.grok.failure.loginExpired', 'xAI refused the plan-quota request because the Grok login on this relay has expired; log in again.');
  } else if (reason === 'not-authorized') {
    const status = toFiniteNumber(failure?.httpStatus);
    sentence = tServer(locale, 'planUsage.grok.failure.notAuthorized', 'xAI refused the plan-quota request for this login (HTTP {status}): the login most likely has no subscription, or it has expired.', { status: status || '401/403' });
  } else if (reason === 'timeout') {
    sentence = tServer(locale, 'planUsage.grok.failure.timeout', "xAI's plan-quota request did not answer in time.");
  } else if (reason === 'network') {
    sentence = tServer(locale, 'planUsage.grok.failure.network', "xAI's plan-quota request could not be reached.");
  } else if (reason === 'unknown-format') {
    const keys = (Array.isArray(failure?.keys) ? failure.keys : [])
      .map((key) => toTrimmedString(key))
      .filter(Boolean)
      .slice(0, 12);
    sentence = keys.length
      ? tServer(locale, 'planUsage.grok.failure.unknownFormatFields', 'xAI answered the plan-quota request in a format OAR does not know (fields: {fields}).', { fields: keys.join(', ') })
      : tServer(locale, 'planUsage.grok.failure.unknownFormat', 'xAI answered the plan-quota request in a format OAR does not know.');
  } else if (/^http-\d{3}$/.test(reason)) {
    sentence = tServer(locale, 'planUsage.grok.failure.httpStatus', "xAI's plan-quota request failed (HTTP {status}).", { status: reason.slice(5) });
  } else {
    sentence = tServer(locale, 'planUsage.grok.failure.other', "xAI's plan-quota request failed.");
  }
  const checkedAt = toIsoTimestamp(failure?.checkedAt);
  return checkedAt
    ? tServer(locale, 'planUsage.grok.failure.checkedAt', '{sentence} (Checked {time} UTC.)', { sentence, time: checkedAt.slice(11, 16) })
    : sentence;
}

/**
 * @param {object} options
 * @param {object|null} options.usage         last-turn snapshot (normalizeGrokTurnUsage)
 * @param {object|null} options.cycleTotals   { costUsd, inputTokens, outputTokens, totalTokens, turnCount }
 * @param {object|null} options.allowances    normalizeGrokAllowanceSettings()
 * @param {object|null} options.cycle         resolveGrokBillingCycle()
 * @param {object|null} options.billing       normalizeGrokBillingCredits() — live plan quota
 * @param {object|null} options.billingFailure why the live quota read had no figure
 *                                            ({ reason, httpStatus, keys, checkedAt })
 * @param {string|null} options.capturedAt
 * @param {boolean} options.configured        Grok provider enabled
 * @param {string|null} options.message
 */
export function buildGrokPlanCard({
  usage = null,
  cycleTotals = null,
  allowances = null,
  cycle = null,
  billing = null,
  billingFailure = null,
  capturedAt = null,
  configured = true,
  message = null,
  stale = false,
  // The device's UI locale for the card's own text.
  locale = 'en',
} = {}) {
  if (!configured) {
    // Caller usually filters Grok out when disabled; this is a defensive path.
    return null;
  }

  const settings = normalizeGrokAllowanceSettings(allowances || {});
  const resolvedCycle = cycle || resolveGrokBillingCycle({ resetDay: settings.resetDay });
  const totals = cycleTotals && typeof cycleTotals === 'object'
    ? {
      costUsd: toFiniteNumber(cycleTotals.costUsd) || 0,
      inputTokens: toFiniteNumber(cycleTotals.inputTokens) || 0,
      outputTokens: toFiniteNumber(cycleTotals.outputTokens) || 0,
      totalTokens: toFiniteNumber(cycleTotals.totalTokens) || 0,
      turnCount: toFiniteNumber(cycleTotals.turnCount) || 0,
    }
    : { costUsd: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, turnCount: 0 };

  const liveQuotaPercent = toFiniteNumber(billing?.usagePercent);
  const hasLiveQuota = liveQuotaPercent !== null;
  const failureSentence = hasLiveQuota ? null : describeGrokBillingFailure(billingFailure, { locale });

  const consoleLink = { label: tServer(locale, 'planUsage.grok.consoleLink', 'xAI console / billing'), url: GROK_BILLING_URL };
  if (!hasLiveQuota && !usage && totals.turnCount <= 0 && totals.costUsd <= 0) {
    return buildUnavailableCard({
      provider: GROK_PROVIDER_ID,
      label: GROK_LABEL,
      status: STATUS_UNAVAILABLE,
      message: toTrimmedString(message)
        || (failureSentence
          ? tServer(locale, 'planUsage.grok.noTurnYet', '{reason} No Grok turn has been recorded yet either; run one to see per-prompt tokens and cost.', { reason: failureSentence })
          : tServer(locale, 'planUsage.grok.noUsageYet', 'No Grok usage captured yet. Run a Grok turn — per-prompt tokens and cost come from the agent result (there is no live plan-quota API).')),
      links: [consoleLink],
    });
  }

  const meters = [];
  if (hasLiveQuota) {
    let periodLabel;
    if (billing.periodType === 'weekly') periodLabel = tServer(locale, 'planUsage.grok.weeklyPlanUsage', 'Weekly plan usage');
    else if (billing.periodType) periodLabel = tServer(locale, 'planUsage.grok.planUsagePeriod', 'Plan usage ({period})', { period: billing.periodType });
    else periodLabel = tServer(locale, 'planUsage.grok.planUsage', 'Plan usage');
    const productBits = (billing.products || [])
      .map((entry) => `${entry.product} ${entry.usagePercent}%`)
      .join(' · ');
    meters.push(buildMeter({
      id: 'grok-plan-quota',
      label: periodLabel,
      unit: 'percent',
      utilization: liveQuotaPercent,
      resetAt: billing.periodEnd || null,
      estimated: false,
      emphasis: 'primary',
      note: productBits
        ? tServer(locale, 'planUsage.grok.liveNoteProducts', 'Live from the Grok subscription ({products}).', { products: productBits })
        : tServer(locale, 'planUsage.grok.liveNote', 'Live from the Grok subscription.'),
    }));
  }
  if (settings.monthlyUsd !== null) {
    meters.push(buildMeter({
      id: 'grok-monthly-spend',
      label: tServer(locale, 'planUsage.grok.monthlySpend', 'Estimated monthly spend'),
      unit: 'usd',
      used: totals.costUsd,
      allowance: settings.monthlyUsd,
      resetAt: resolvedCycle.endsAt,
      estimated: true,
      emphasis: hasLiveQuota ? 'secondary' : 'primary',
      note: tServer(locale, 'planUsage.grok.monthlySpendNote', 'Local estimate from relay turns. xAI does not expose remaining plan credits over ACP.'),
    }));
  }

  const details = [];
  // "in 1.2k" and the like: a token count with its short kind, or null.
  const bit = (kind, value) => {
    const tokens = formatTokens(value, locale);
    if (!tokens) return null;
    if (kind === 'in') return tServer(locale, 'planUsage.grok.bit.in', 'in {tokens}', { tokens });
    if (kind === 'out') return tServer(locale, 'planUsage.grok.bit.out', 'out {tokens}', { tokens });
    if (kind === 'cacheRead') return tServer(locale, 'planUsage.grok.bit.cacheRead', 'cache r {tokens}', { tokens });
    if (kind === 'reasoning') return tServer(locale, 'planUsage.grok.bit.reasoning', 'reason {tokens}', { tokens });
    return tServer(locale, 'planUsage.grok.bit.total', 'total {tokens}', { tokens });
  };
  if (usage) {
    const rows = [];
    const cost = formatUsd(usage.costUsd, locale);
    if (cost) rows.push({ label: tServer(locale, 'planUsage.grok.last.cost', 'Last turn cost (estimate)'), value: cost, tokens: tokenTwin(tokensOf(usage), null, locale) });
    if (usage.modelId) rows.push({ label: tServer(locale, 'planUsage.grok.last.model', 'Model'), value: usage.modelId });
    const tokenBits = [
      bit('in', usage.inputTokens),
      bit('out', usage.outputTokens),
      bit('cacheRead', usage.cachedReadTokens),
      bit('reasoning', usage.reasoningTokens),
      bit('total', usage.totalTokens),
    ].filter(Boolean);
    if (tokenBits.length) rows.push({ label: tServer(locale, 'planUsage.grok.last.tokens', 'Tokens'), value: tokenBits.join(' · ') });
    const apiDuration = formatDuration(usage.apiDurationMs, locale);
    if (apiDuration) rows.push({ label: tServer(locale, 'planUsage.grok.last.apiTime', 'API time'), value: apiDuration });
    if (usage.numTurns !== null) rows.push({ label: tServer(locale, 'planUsage.grok.last.agentTurns', 'Agent turns'), value: String(usage.numTurns) });
    const lastSection = buildDetailSection({
      id: 'grok-last-turn',
      label: tServer(locale, 'planUsage.grok.last.title', 'Latest turn'),
      rows,
      note: tServer(locale, 'planUsage.grok.last.note', 'From the last Grok agent prompt result on this relay host.'),
    });
    if (lastSection) details.push(lastSection);

    const modelRows = (usage.modelUsage || []).map((entry) => ({
      label: entry.model,
      value: formatUsd(entry.costUsd, locale) ?? '—',
      hint: [
        bit('in', entry.inputTokens),
        bit('out', entry.outputTokens),
        bit('cacheRead', entry.cachedReadTokens),
      ].filter(Boolean).join(' · ') || null,
      tokens: tokenTwin(tokensOf(entry), null, locale),
    }));
    const modelSection = buildDetailSection({
      id: 'grok-models',
      label: tServer(locale, 'planUsage.grok.byModel', 'By model (last turn)'),
      rows: modelRows,
    });
    if (modelSection) details.push(modelSection);
  }

  if (totals.turnCount > 0 || totals.costUsd > 0) {
    const cycleRows = [];
    const cycleCost = formatUsd(totals.costUsd, locale);
    // A cycle whose turns reported no tokens has a sum of 0: no twin then.
    if (cycleCost) cycleRows.push({ label: tServer(locale, 'planUsage.grok.cycle.spend', 'Cycle spend (estimate)'), value: cycleCost, tokens: totals.totalTokens > 0 ? tokenTwin(totals.totalTokens, null, locale) : null });
    if (totals.turnCount > 0) cycleRows.push({ label: tServer(locale, 'planUsage.grok.cycle.turns', 'Turns tracked'), value: String(Math.round(totals.turnCount)) });
    const cycleTokens = formatTokens(totals.totalTokens, locale);
    if (cycleTokens) cycleRows.push({ label: tServer(locale, 'planUsage.grok.cycle.tokens', 'Tokens (sum)'), value: cycleTokens });
    if (resolvedCycle.startsAt && resolvedCycle.endsAt) {
      cycleRows.push({
        label: tServer(locale, 'planUsage.grok.cycle.billingCycle', 'Billing cycle'),
        value: `${resolvedCycle.startsAt.slice(0, 10)} → ${resolvedCycle.endsAt.slice(0, 10)}`,
      });
    }
    const cycleSection = buildDetailSection({
      id: 'grok-cycle',
      label: tServer(locale, 'planUsage.grok.cycle.title', 'Current cycle (local)'),
      rows: cycleRows,
      note: settings.monthlyUsd === null
        ? tServer(locale, 'planUsage.grok.cycle.setAllowance', 'Set a monthly allowance in Settings to show a remaining-budget meter.')
        : tServer(locale, 'planUsage.grok.cycle.accumulated', 'Accumulated from Grok turns on this relay. Not an xAI statement.'),
    });
    if (cycleSection) details.push(cycleSection);
  }

  const hasMeter = meters.filter(Boolean).length > 0;
  return buildProviderCard({
    provider: GROK_PROVIDER_ID,
    label: GROK_LABEL,
    status: hasMeter ? STATUS_OK : STATUS_PARTIAL,
    message: hasMeter
      // Only the estimated budget meter is here: say why the live one is not.
      ? (failureSentence ? tServer(locale, 'planUsage.grok.budgetLocal', '{reason} The budget meter is a local estimate from relay turns.', { reason: failureSentence }) : null)
      : (failureSentence
        ? tServer(locale, 'planUsage.grok.showingLastTurnReason', '{reason} Showing last-turn cost/tokens; set a monthly allowance in Settings for an estimated budget meter.', { reason: failureSentence })
        : tServer(locale, 'planUsage.grok.showingLastTurn', 'No live plan-quota data for Grok right now. Showing last-turn cost/tokens; set a monthly allowance in Settings for an estimated budget meter.')),
    source: hasLiveQuota
      ? SOURCE_LIVE
      : (settings.monthlyUsd !== null ? SOURCE_MANUAL : (stale ? SOURCE_CACHE : SOURCE_WORKER)),
    stale: stale === true,
    capturedAt: capturedAt || usage?.capturedAt || null,
    meters: meters.filter(Boolean),
    details,
    links: [consoleLink],
  });
}

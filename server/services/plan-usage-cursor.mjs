'use strict';

/**
 * Cursor plan usage.
 *
 * The Cursor SDK reports authoritative *spend* (`agent.getUsage()` →
 * `rawCostCents` / `chargedCents` plus token counts) but exposes no documented
 * account API for the monthly included pools, their remaining balance, or the
 * billing reset date — those live only in the Spending dashboard. So the plan
 * side is reconstructed locally:
 *
 *  - the user configures a monthly allowance per pool and a reset day;
 *  - every worker report is diffed against a per-agent cumulative checkpoint;
 *  - the diff is attributed to a pool using the model that ran that turn and
 *    accumulated into the current billing cycle.
 *
 * Diffing per turn (rather than classifying the SDK's `runs[]`, which carry no
 * model) is what makes pool attribution possible at all: the relay knows which
 * model it asked for, and the cumulative delta since the previous checkpoint is
 * exactly that turn's cost.
 *
 * Everything derived this way is flagged `estimated` — the Spending dashboard
 * stays the authoritative source and is linked from the card.
 */

import {
  SOURCE_LIVE,
  SOURCE_MANUAL,
  STATUS_NOT_CONFIGURED,
  STATUS_OK,
  STATUS_PARTIAL,
  buildDetailSection,
  buildMeter,
  buildProviderCard,
  buildUnavailableCard,
  roundCurrency,
  toFiniteNumber,
  toIsoTimestamp,
  toTrimmedString,
} from './plan-usage-contract.mjs';
import { fmtMoneyServer, fmtThousandsServer, tServer } from '../i18n.mjs';

export const CURSOR_PROVIDER_ID = 'cursor';
export const CURSOR_LABEL = 'Cursor';

export const CURSOR_SPENDING_URL = 'https://cursor.com/dashboard/spending';

export const POOL_CURSOR_MODELS = 'cursor';
export const POOL_OTHER_MODELS = 'other';
export const POOL_UNCLASSIFIED = 'unclassified';
export const CURSOR_POOLS = Object.freeze([POOL_CURSOR_MODELS, POOL_OTHER_MODELS, POOL_UNCLASSIFIED]);

export const POOL_LABELS = Object.freeze({
  [POOL_CURSOR_MODELS]: 'Cursor Models',
  [POOL_OTHER_MODELS]: 'Other Models',
  [POOL_UNCLASSIFIED]: 'Unclassified',
});

/** A pool's label in `locale` (POOL_LABELS has the English, kept for other modules). */
export function cursorPoolLabel(pool, locale = 'en') {
  if (pool === POOL_CURSOR_MODELS) return tServer(locale, 'planUsage.cursor.pool.cursorModels', 'Cursor Models');
  if (pool === POOL_OTHER_MODELS) return tServer(locale, 'planUsage.cursor.pool.otherModels', 'Other Models');
  if (pool === POOL_UNCLASSIFIED) return tServer(locale, 'planUsage.cursor.pool.unclassified', 'Unclassified');
  return POOL_LABELS[pool];
}

export const DEFAULT_CURSOR_RESET_DAY = 1;

// Router/auto selections bill to whichever pool served the request, which the
// SDK does not disclose — they must not be silently charged to one pool.
const ROUTER_MODEL_PATTERNS = [/^auto$/i, /router/i, /^cost$/i, /^balance$/i, /^intelligence$/i];
// "Cursor Models" per Cursor's usage-limits docs: Composer plus Cursor's own
// Grok tier.
const FIRST_PARTY_PATTERNS = [/^composer/i, /^cursor-/i, /grok/i, /^cheetah/i, /^sonic/i];
const THIRD_PARTY_PATTERNS = [
  /claude/i, /sonnet/i, /opus/i, /haiku/i, /fable/i,
  /^gpt/i, /^o[1-9]/i, /codex/i,
  /gemini/i, /deepseek/i, /kimi/i, /qwen/i, /llama/i, /mistral/i, /^glm/i, /minimax/i,
];

export function classifyCursorModelPool(model) {
  const id = toTrimmedString(model);
  if (!id) return POOL_UNCLASSIFIED;
  if (ROUTER_MODEL_PATTERNS.some((pattern) => pattern.test(id))) return POOL_UNCLASSIFIED;
  if (FIRST_PARTY_PATTERNS.some((pattern) => pattern.test(id))) return POOL_CURSOR_MODELS;
  if (THIRD_PARTY_PATTERNS.some((pattern) => pattern.test(id))) return POOL_OTHER_MODELS;
  return POOL_UNCLASSIFIED;
}

export function centsToUsd(cents) {
  const numeric = toFiniteNumber(cents);
  return numeric === null ? null : Math.round(numeric) / 100;
}

export function normalizeCursorResetDay(value) {
  const numeric = toFiniteNumber(value);
  if (numeric === null) return DEFAULT_CURSOR_RESET_DAY;
  return Math.max(1, Math.min(31, Math.round(numeric)));
}

export function normalizeAllowanceUsd(value) {
  const numeric = toFiniteNumber(value);
  if (numeric === null || numeric < 0) return null;
  return Math.round(numeric * 100) / 100;
}

export function normalizeCursorAllowanceSettings(raw = {}) {
  return {
    cursorModelsUsd: normalizeAllowanceUsd(raw?.cursorModelsUsd),
    otherModelsUsd: normalizeAllowanceUsd(raw?.otherModelsUsd),
    resetDay: normalizeCursorResetDay(raw?.resetDay),
  };
}

function daysInMonth(year, monthIndex) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/**
 * Resolve the billing cycle that `now` falls into for a recurring monthly reset
 * day. A reset day past the end of a short month clamps to that month's last
 * day, so a "31st" cycle still works in February.
 */
export function resolveCursorBillingCycle({ resetDay = DEFAULT_CURSOR_RESET_DAY, now = new Date() } = {}) {
  const day = normalizeCursorResetDay(resetDay);
  const reference = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const year = reference.getUTCFullYear();
  const month = reference.getUTCMonth();

  const anchorFor = (targetYear, targetMonth) => {
    const normalizedYear = targetYear + Math.floor(targetMonth / 12);
    const normalizedMonth = ((targetMonth % 12) + 12) % 12;
    const clampedDay = Math.min(day, daysInMonth(normalizedYear, normalizedMonth));
    return new Date(Date.UTC(normalizedYear, normalizedMonth, clampedDay, 0, 0, 0, 0));
  };

  const thisMonthAnchor = anchorFor(year, month);
  const startsAt = reference.getTime() >= thisMonthAnchor.getTime()
    ? thisMonthAnchor
    : anchorFor(year, month - 1);
  const endsAt = anchorFor(startsAt.getUTCFullYear(), startsAt.getUTCMonth() + 1);

  return {
    key: startsAt.toISOString().slice(0, 10),
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    resetDay: day,
  };
}

const NUMERIC_REPORT_FIELDS = [
  'rawCostCents',
  'chargedCents',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'totalTokens',
  'runCount',
];

export function normalizeCursorUsageReport(raw = {}) {
  const agentId = toTrimmedString(raw?.agentId);
  if (!agentId) return null;
  const report = {
    agentId,
    model: toTrimmedString(raw?.model),
    capturedAt: toIsoTimestamp(raw?.capturedAt) || new Date().toISOString(),
    // True only when the worker created this agent fresh (its lifetime IS the
    // current conversation) — the first-sighting rule below keys on it.
    agentCreated: raw?.agentCreated === true,
  };
  let hasMetric = false;
  for (const field of NUMERIC_REPORT_FIELDS) {
    const value = toFiniteNumber(raw?.[field]);
    // Negative cumulative counters are nonsense; treat them as "not reported"
    // rather than letting them drive a negative delta.
    report[field] = value === null || value < 0 ? null : value;
    if (report[field] !== null) hasMetric = true;
  }
  return hasMetric ? report : null;
}

/**
 * Diff a cumulative per-agent report against the stored checkpoint.
 *
 * `agent.getUsage()` returns totals for the agent's whole lifetime, so only the
 * increase since the previous report belongs to the current cycle. A field that
 * moves *backwards* means the backend restated it (cost is documented as
 * eventually consistent) or that reports arrived out of order; the checkpoint
 * then holds its previous high-water mark and nothing is booked. Lowering the
 * baseline instead would re-book the difference when the value recovered.
 *
 * Known limit of the "diff per turn" approach: cost that lands after the turn
 * that incurred it is attributed to whichever turn's model/cycle observes it.
 * That is inherent to a locally reconstructed figure and is why the whole
 * Cursor card is flagged as estimated.
 */
export function applyCursorUsageDelta({ checkpoint = null, report = null } = {}) {
  // Always normalize: the worker sends raw values, and skipping this for
  // anything that merely carries an agentId would let unvalidated (or entirely
  // metric-free) payloads through.
  const normalized = normalizeCursorUsageReport(report);
  if (!normalized) return null;

  const previous = checkpoint && typeof checkpoint === 'object' ? checkpoint : {};
  // First sighting of this agent with no stored checkpoint: getUsage() is a
  // LIFETIME total, so booking it as a delta would dump the agent's entire
  // history into the current cycle (fresh install, restored DB, pruned
  // checkpoint). Seed the baseline without booking — unless the worker says
  // it created the agent this conversation, in which case the lifetime IS
  // current work and books whole.
  const firstSighting = toTrimmedString(previous?.agentId) !== normalized.agentId;
  const seedOnly = firstSighting && normalized.agentCreated !== true;
  const delta = {};
  const nextCheckpoint = { agentId: normalized.agentId, capturedAt: normalized.capturedAt };
  let restated = false;
  let hasIncrease = false;

  for (const field of NUMERIC_REPORT_FIELDS) {
    const current = normalized[field];
    const priorRaw = toFiniteNumber(previous?.[field]);
    const prior = priorRaw === null || priorRaw < 0 ? null : priorRaw;
    if (current === null) {
      // Not reported this time (cost lags behind a finished run) — keep the
      // baseline so the value is picked up whole on a later report.
      delta[field] = 0;
      nextCheckpoint[field] = prior;
      continue;
    }
    if (seedOnly) {
      delta[field] = 0;
      nextCheckpoint[field] = current;
      continue;
    }
    const increase = prior === null ? current : current - prior;
    if (increase < 0) restated = true;
    delta[field] = increase > 0 ? increase : 0;
    if (delta[field] > 0) hasIncrease = true;
    // High-water mark: never lower the baseline, or a value that dips and then
    // recovers would be counted a second time on the way back up.
    nextCheckpoint[field] = increase < 0 ? prior : current;
  }

  return {
    agentId: normalized.agentId,
    model: normalized.model,
    pool: classifyCursorModelPool(normalized.model),
    capturedAt: normalized.capturedAt,
    delta,
    checkpoint: nextCheckpoint,
    restated,
    changed: hasIncrease,
  };
}

export function emptyCursorPoolTotals() {
  const totals = {};
  for (const pool of CURSOR_POOLS) {
    totals[pool] = {
      rawCostCents: 0,
      chargedCents: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      runCount: 0,
    };
  }
  return totals;
}

function formatUsd(value, locale = 'en') {
  const numeric = roundCurrency(value);
  return numeric === null ? null : fmtMoneyServer(locale, numeric, 'USD') ?? `$${numeric.toFixed(2)}`;
}

function formatTokens(value, locale = 'en') {
  const numeric = toFiniteNumber(value);
  if (numeric === null || numeric <= 0) return null;
  if (numeric < 1000) return String(Math.round(numeric));
  return fmtThousandsServer(locale, numeric);
}

function poolTotals(totals, pool) {
  const entry = totals?.[pool];
  if (!entry || typeof entry !== 'object') return null;
  return {
    rawCostUsd: centsToUsd(entry.rawCostCents) ?? 0,
    chargedUsd: centsToUsd(entry.chargedCents) ?? 0,
    inputTokens: toFiniteNumber(entry.inputTokens) || 0,
    outputTokens: toFiniteNumber(entry.outputTokens) || 0,
    cacheReadTokens: toFiniteNumber(entry.cacheReadTokens) || 0,
    cacheWriteTokens: toFiniteNumber(entry.cacheWriteTokens) || 0,
    totalTokens: toFiniteNumber(entry.totalTokens) || 0,
    runCount: toFiniteNumber(entry.runCount) || 0,
  };
}

export function buildCursorPlanCard({
  totals = null,
  allowances = null,
  cycle = null,
  capturedAt = null,
  configured = true,
  message = null,
  // normalizeCursorDashboardUsage() — live plan quota from cursor.com's
  // dashboard API (requires the user-provided session token).
  dashboard = null,
  // { configured, source } from the dashboard-token settings. Lets the card
  // explain an empty panel instead of silently showing $0.00 estimates; null
  // when the caller cannot tell.
  dashboardAuth = null,
  // The device's UI locale for the card's own text.
  locale = 'en',
} = {}) {
  const spendingLink = { label: tServer(locale, 'planUsage.cursor.spendingLink', 'Cursor Spending dashboard'), url: CURSOR_SPENDING_URL };
  if (!configured) {
    return buildUnavailableCard({
      provider: CURSOR_PROVIDER_ID,
      label: CURSOR_LABEL,
      status: STATUS_NOT_CONFIGURED,
      message: tServer(locale, 'planUsage.cursor.notEnabled', 'Cursor is not enabled in provider settings.'),
      links: [spendingLink],
    });
  }

  const settings = normalizeCursorAllowanceSettings(allowances || {});
  const resolvedCycle = cycle || resolveCursorBillingCycle({ resetDay: settings.resetDay });
  const resolvedTotals = totals || emptyCursorPoolTotals();

  const allowanceByPool = {
    [POOL_CURSOR_MODELS]: settings.cursorModelsUsd,
    [POOL_OTHER_MODELS]: settings.otherModelsUsd,
    [POOL_UNCLASSIFIED]: null,
  };

  const meters = [];
  const hasLiveQuota = toFiniteNumber(dashboard?.totalPercentUsed) !== null
    || toFiniteNumber(dashboard?.apiPercentUsed) !== null
    || toFiniteNumber(dashboard?.autoPercentUsed) !== null;
  if (hasLiveQuota) {
    const resetAt = dashboard.billingCycleEnd || null;
    if (toFiniteNumber(dashboard.totalPercentUsed) !== null) {
      meters.push(buildMeter({
        id: 'cursor-plan-total',
        label: tServer(locale, 'planUsage.cursor.planTotal', 'Plan usage (total)'),
        unit: 'percent',
        utilization: dashboard.totalPercentUsed,
        resetAt,
        estimated: false,
        emphasis: 'primary',
        note: tServer(locale, 'planUsage.cursor.liveNote', 'Live from the Cursor dashboard.'),
      }));
    }
    if (toFiniteNumber(dashboard.autoPercentUsed) !== null) {
      meters.push(buildMeter({
        id: 'cursor-plan-auto',
        label: tServer(locale, 'planUsage.cursor.planAuto', 'Auto + Composer'),
        unit: 'percent',
        utilization: dashboard.autoPercentUsed,
        resetAt,
        estimated: false,
        emphasis: 'secondary',
      }));
    }
    if (toFiniteNumber(dashboard.apiPercentUsed) !== null) {
      meters.push(buildMeter({
        id: 'cursor-plan-api',
        label: tServer(locale, 'planUsage.cursor.planApi', 'API'),
        unit: 'percent',
        utilization: dashboard.apiPercentUsed,
        resetAt,
        estimated: false,
        emphasis: 'secondary',
      }));
    }
  }
  let unclassifiedSpend = 0;
  for (const pool of CURSOR_POOLS) {
    const entry = poolTotals(resolvedTotals, pool);
    if (!entry) continue;
    const allowance = allowanceByPool[pool];
    if (pool === POOL_UNCLASSIFIED) {
      unclassifiedSpend = entry.rawCostUsd;
      if (entry.rawCostUsd <= 0) continue;
      meters.push(buildMeter({
        id: 'cursor-unclassified',
        label: cursorPoolLabel(pool, locale),
        unit: 'usd',
        used: entry.rawCostUsd,
        estimated: true,
        emphasis: 'secondary',
        note: tServer(locale, 'planUsage.cursor.unclassifiedNote', 'Router/auto or unrecognized models — Cursor does not disclose which pool served these.'),
      }));
      continue;
    }
    // Local pool estimates step back to secondary once the dashboard supplies
    // the authoritative plan percentages.
    if (hasLiveQuota && entry.rawCostUsd <= 0 && allowance === null) continue;
    meters.push(buildMeter({
      id: `cursor-${pool}`,
      label: cursorPoolLabel(pool, locale),
      unit: 'usd',
      used: entry.rawCostUsd,
      allowance,
      resetAt: resolvedCycle.endsAt,
      estimated: true,
      emphasis: hasLiveQuota ? 'secondary' : 'primary',
      note: allowance === null && !hasLiveQuota
        ? tServer(locale, 'planUsage.cursor.setAllowance', 'Set this pool’s monthly allowance in Settings to track what is left.')
        : null,
    }));
  }

  const details = [];
  const perPoolRows = [];
  for (const pool of CURSOR_POOLS) {
    const entry = poolTotals(resolvedTotals, pool);
    if (!entry || (entry.rawCostUsd <= 0 && entry.totalTokens <= 0)) continue;
    perPoolRows.push({
      label: cursorPoolLabel(pool, locale),
      value: formatUsd(entry.rawCostUsd, locale) ?? formatUsd(0, locale),
      hint: [
        formatTokens(entry.totalTokens, locale) ? tServer(locale, 'planUsage.cursor.poolTokens', '{tokens} tokens', { tokens: formatTokens(entry.totalTokens, locale) }) : null,
        tServer(locale, 'planUsage.cursor.poolCharged', 'charged {amount}', { amount: formatUsd(entry.chargedUsd > 0 ? entry.chargedUsd : 0, locale) }),
      ].filter(Boolean).join(' · '),
    });
  }
  const poolSection = buildDetailSection({
    id: 'cursor-pools',
    label: tServer(locale, 'planUsage.cursor.byPool', 'This cycle by pool'),
    // rawCost is the undiscounted model price and is what the included pools
    // are measured against; chargedCents is what Cursor actually bills after
    // discounts, plan inclusion and BYOK, and is often $0.
    note: tServer(locale, 'planUsage.cursor.byPoolNote', 'Allowance consumption uses raw model cost; “charged” is what Cursor actually bills.'),
    rows: perPoolRows,
  });
  if (poolSection) details.push(poolSection);

  const combined = CURSOR_POOLS.reduce((acc, pool) => {
    const entry = poolTotals(resolvedTotals, pool);
    if (!entry) return acc;
    acc.rawCostUsd += entry.rawCostUsd;
    acc.chargedUsd += entry.chargedUsd;
    acc.inputTokens += entry.inputTokens;
    acc.outputTokens += entry.outputTokens;
    acc.cacheReadTokens += entry.cacheReadTokens;
    acc.cacheWriteTokens += entry.cacheWriteTokens;
    acc.totalTokens += entry.totalTokens;
    acc.runCount += entry.runCount;
    return acc;
  }, {
    rawCostUsd: 0,
    chargedUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    runCount: 0,
  });

  const totalRows = [
    { label: tServer(locale, 'planUsage.cursor.totals.rawCost', 'Raw model cost'), value: formatUsd(combined.rawCostUsd, locale) ?? formatUsd(0, locale) },
    {
      label: tServer(locale, 'planUsage.cursor.totals.charged', 'Actually charged'),
      value: formatUsd(combined.chargedUsd, locale) ?? formatUsd(0, locale),
      hint: tServer(locale, 'planUsage.cursor.totals.chargedHint', 'Zero for plan-included, BYOK and credit-grant usage'),
    },
  ];
  if (combined.runCount > 0) totalRows.push({ label: tServer(locale, 'planUsage.cursor.totals.runs', 'Runs'), value: String(Math.round(combined.runCount)) });
  for (const [label, value] of [
    [tServer(locale, 'planUsage.cursor.totals.inputTokens', 'Input tokens'), combined.inputTokens],
    [tServer(locale, 'planUsage.cursor.totals.outputTokens', 'Output tokens'), combined.outputTokens],
    [tServer(locale, 'planUsage.cursor.totals.cacheRead', 'Cache read'), combined.cacheReadTokens],
    [tServer(locale, 'planUsage.cursor.totals.cacheWrite', 'Cache write'), combined.cacheWriteTokens],
  ]) {
    const formatted = formatTokens(value, locale);
    if (formatted) totalRows.push({ label, value: formatted });
  }
  const totalsSection = buildDetailSection({
    id: 'cursor-totals',
    label: tServer(locale, 'planUsage.cursor.totals.title', 'This cycle in total'),
    rows: totalRows,
  });
  if (totalsSection) details.push(totalsSection);

  if (hasLiveQuota) {
    const planRows = [];
    const includedSpend = toFiniteNumber(dashboard.includedSpendCents);
    const limit = toFiniteNumber(dashboard.limitCents);
    if (includedSpend !== null) {
      planRows.push({
        label: tServer(locale, 'planUsage.cursor.plan.included', 'Included spend'),
        value: formatUsd(includedSpend / 100, locale) ?? formatUsd(0, locale),
        hint: limit !== null ? tServer(locale, 'planUsage.cursor.plan.includedHint', 'of {amount} included', { amount: String(formatUsd(limit / 100, locale)) }) : null,
      });
    }
    const onDemandUsed = toFiniteNumber(dashboard.onDemand?.usedCents);
    if (onDemandUsed !== null) {
      const onDemandLimit = toFiniteNumber(dashboard.onDemand?.limitCents);
      planRows.push({
        label: tServer(locale, 'planUsage.cursor.plan.onDemand', 'On-demand spend'),
        value: formatUsd(onDemandUsed / 100, locale) ?? formatUsd(0, locale),
        hint: onDemandLimit !== null ? tServer(locale, 'planUsage.cursor.plan.onDemandHint', 'cap {amount}', { amount: String(formatUsd(onDemandLimit / 100, locale)) }) : null,
      });
    }
    if (dashboard.displayMessage) {
      planRows.push({ label: tServer(locale, 'planUsage.cursor.plan.cursorSays', 'Cursor says'), value: dashboard.displayMessage });
    }
    const planSection = buildDetailSection({
      id: 'cursor-plan',
      label: tServer(locale, 'planUsage.cursor.plan.title', 'Plan (live)'),
      rows: planRows,
    });
    if (planSection) details.push(planSection);
  }

  const cycleStartsAt = (hasLiveQuota && dashboard.billingCycleStart) || resolvedCycle.startsAt;
  const cycleEndsAt = (hasLiveQuota && dashboard.billingCycleEnd) || resolvedCycle.endsAt;
  const cycleSection = buildDetailSection({
    id: 'cursor-cycle',
    label: tServer(locale, 'planUsage.cursor.cycle.title', 'Billing cycle'),
    rows: [
      { label: tServer(locale, 'planUsage.cursor.cycle.started', 'Cycle started'), value: cycleStartsAt.slice(0, 10) },
      {
        label: tServer(locale, 'planUsage.cursor.cycle.resets', 'Resets'),
        value: cycleEndsAt.slice(0, 10),
        hint: hasLiveQuota && dashboard.billingCycleEnd
          ? tServer(locale, 'planUsage.cursor.cycle.fromDashboard', 'From the Cursor dashboard')
          : tServer(locale, 'planUsage.cursor.cycle.resetDay', 'Day {day} of each month', { day: resolvedCycle.resetDay }),
      },
    ],
  });
  if (cycleSection) details.push(cycleSection);

  const notes = [];
  // Cursor's API key exposes no plan surface, so without a dashboard token the
  // card can only show locally reconstructed spend — which is $0.00 on a relay
  // that has not run a Cursor turn yet, and reads as "broken" unless we say so.
  if (!hasLiveQuota && dashboardAuth) {
    const rejected = (source) => {
      if (source === 'ide') return tServer(locale, 'planUsage.cursor.rejected.ide', "Live plan bars unavailable — Cursor did not accept the session token from this machine's Cursor IDE login. Sign in to Cursor again in the IDE, or paste a token in Settings.");
      if (source === 'env') return tServer(locale, 'planUsage.cursor.rejected.env', 'Live plan bars unavailable — Cursor did not accept the CURSOR_SESSION_TOKEN from the relay environment. It has most likely expired; set a fresh value.');
      return tServer(locale, 'planUsage.cursor.rejected.manual', 'Live plan bars unavailable — Cursor did not accept the stored dashboard token. It has most likely expired; save a fresh one in Settings.');
    };
    notes.push(dashboardAuth.configured === true
      ? rejected(dashboardAuth.source)
      : tServer(locale, 'planUsage.cursor.needsToken', 'Live plan bars need a Cursor dashboard token. This host has no Cursor IDE login to read one from — paste the WorkosCursorSessionToken cookie in Settings, or set CURSOR_SESSION_TOKEN on the relay.'));
  }
  if (!hasLiveQuota && settings.cursorModelsUsd === null && settings.otherModelsUsd === null) {
    notes.push(tServer(locale, 'planUsage.cursor.noAllowance', 'No monthly allowance configured — showing spend only.'));
  }
  if (unclassifiedSpend > 0) {
    notes.push(tServer(locale, 'planUsage.cursor.unattributed', 'Some spend could not be attributed to a pool.'));
  }
  const explicitMessage = toTrimmedString(message);

  const planName = hasLiveQuota
    ? (dashboard.membershipType
      ? `Cursor ${dashboard.membershipType}`
      : tServer(locale, 'planUsage.cursor.planName', 'Cursor plan'))
    // Everything else on this card is locally reconstructed, so the plan name
    // says so rather than implying Cursor reported a tier.
    : tServer(locale, 'planUsage.cursor.manualAllowance', 'Manual allowance');

  return buildProviderCard({
    provider: CURSOR_PROVIDER_ID,
    label: CURSOR_LABEL,
    status: meters.filter(Boolean).length ? STATUS_OK : STATUS_PARTIAL,
    planName,
    source: hasLiveQuota ? SOURCE_LIVE : SOURCE_MANUAL,
    capturedAt,
    message: [explicitMessage, ...notes].filter(Boolean).join(' ') || null,
    meters: meters.filter(Boolean),
    details,
    links: [spendingLink],
  });
}

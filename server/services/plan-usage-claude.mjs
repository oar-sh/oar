'use strict';

/**
 * Claude subscription plan usage.
 *
 * Source is the Agent SDK's structured `/usage` control response
 * (`SDKControlGetUsageResponse`), which is explicitly marked EXPERIMENTAL by
 * the SDK. Everything here is therefore written defensively: each window is
 * optional, the whole `rate_limits` block can be null (API-key, Bedrock and
 * Vertex sessions have no plan limits at all), and a shape change must degrade
 * to "fewer meters" rather than throw.
 *
 * When the experimental call is unavailable the worker still reports the
 * stable `modelUsage` / `total_cost_usd` result fields, which render as session
 * cost details with no plan meters.
 *
 * A second, live source exists while the Claude Cloud provider is switched on
 * (the switch is the consent to use the Claude CLI's login): the account's
 * usage as claude.ai's own endpoint reports it, read without a model turn
 * (`claude-account-usage-service.mjs`). It carries the same window keys, so
 * the meters are then built from it and the SDK snapshot only supplies the
 * session details.
 */

import {
  SOURCE_CACHE,
  SOURCE_LIVE,
  SOURCE_WORKER,
  STATUS_NOT_CONFIGURED,
  STATUS_OK,
  STATUS_PARTIAL,
  STATUS_UNAVAILABLE,
  buildDetailSection,
  buildMeter,
  buildProviderCard,
  buildUnavailableCard,
  clampPercent,
  roundCurrency,
  toFiniteNumber,
  toIsoTimestamp,
  toSeverity,
  toTrimmedString,
} from './plan-usage-contract.mjs';
import { tokenTwin } from './plan-usage-tokens.mjs';
import { fmtMoneyServer, fmtThousandsServer, tServer, tpServer } from '../i18n.mjs';

export const CLAUDE_PROVIDER_ID = 'claude';
export const CLAUDE_LABEL = 'Claude';

export const CLAUDE_USAGE_URL = 'https://claude.ai/settings/usage';

// Fixed windows, in display order. Model-scoped windows are appended after
// these from the server-supplied `model_scoped[]` array.
// The labels here are the English the snapshot stores; the card names a
// window through windowLabel() in the reader's language.
const WINDOW_LABELS = [
  ['five_hour', 'Current session (5 h)', 'primary'], // i18n-ignore: stored snapshot label; the card shows windowLabel()
  ['seven_day', 'Weekly limit', 'primary'], // i18n-ignore: stored snapshot label; the card shows windowLabel()
  ['seven_day_sonnet', 'Weekly Sonnet', 'secondary'], // i18n-ignore: stored snapshot label; the card shows windowLabel()
  ['seven_day_opus', 'Weekly Opus', 'secondary'], // i18n-ignore: stored snapshot label; the card shows windowLabel()
  ['seven_day_oauth_apps', 'Weekly (OAuth apps)', 'secondary'], // i18n-ignore: stored snapshot label; the card shows windowLabel()
];

const MODEL_SCOPED_PREFIX = 'model_scoped:';
const WEEKLY_PREFIX = 'Weekly ';

/**
 * A window's label as the card shows it: the fixed windows by id, a
 * model-scoped one as "Weekly <model>" (the model name stays as the provider
 * sent it), any other as stored.
 */
function windowLabel(window, locale = 'en') {
  const stored = toTrimmedString(window?.label) || '';
  switch (window?.id) {
    case 'five_hour': return tServer(locale, 'planUsage.claude.window.fiveHour', 'Current session (5 h)');
    case 'seven_day': return tServer(locale, 'planUsage.claude.window.sevenDay', 'Weekly limit');
    // The model names stay as they are: "Weekly {model}" like the model-scoped windows.
    case 'seven_day_sonnet': return tServer(locale, 'planUsage.claude.window.weeklyModel', 'Weekly {model}', { model: 'Sonnet' });
    case 'seven_day_opus': return tServer(locale, 'planUsage.claude.window.weeklyModel', 'Weekly {model}', { model: 'Opus' });
    case 'seven_day_oauth_apps': return tServer(locale, 'planUsage.claude.window.sevenDayOauthApps', 'Weekly (OAuth apps)');
    default: break;
  }
  if (String(window?.id || '').startsWith(MODEL_SCOPED_PREFIX) && stored.startsWith(WEEKLY_PREFIX) && stored.length > WEEKLY_PREFIX.length) {
    return tServer(locale, 'planUsage.claude.window.weeklyModel', 'Weekly {model}', { model: stored.slice(WEEKLY_PREFIX.length) });
  }
  return stored;
}

function normalizeWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const utilization = clampPercent(raw.utilization);
  const resetsAt = toIsoTimestamp(raw.resets_at);
  if (utilization === null && !resetsAt) return null;
  return { utilization, resetsAt };
}

function normalizeModelUsageMap(rawModelUsage) {
  if (!rawModelUsage || typeof rawModelUsage !== 'object') return [];
  return Object.entries(rawModelUsage)
    .map(([model, usage]) => {
      if (!usage || typeof usage !== 'object') return null;
      return {
        model: toTrimmedString(model),
        inputTokens: toFiniteNumber(usage.inputTokens),
        outputTokens: toFiniteNumber(usage.outputTokens),
        cacheReadTokens: toFiniteNumber(usage.cacheReadInputTokens),
        cacheWriteTokens: toFiniteNumber(usage.cacheCreationInputTokens),
        webSearchRequests: toFiniteNumber(usage.webSearchRequests),
        costUsd: toFiniteNumber(usage.costUSD),
        contextWindow: toFiniteNumber(usage.contextWindow),
      };
    })
    .filter((entry) => entry && entry.model);
}

function normalizeAttribution(list) {
  return (Array.isArray(list) ? list : [])
    .map((entry) => {
      const name = toTrimmedString(entry?.name) || toTrimmedString(entry?.key);
      const pct = clampPercent(entry?.pct);
      if (!name || pct === null) return null;
      return { name, pct, count: toFiniteNumber(entry?.count) };
    })
    .filter(Boolean)
    .sort((a, b) => b.pct - a.pct);
}

function normalizeBehaviorWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const window = {
    requestCount: toFiniteNumber(raw.request_count),
    sessionCount: toFiniteNumber(raw.session_count),
    behaviors: normalizeAttribution(raw.behaviors),
    agents: normalizeAttribution(raw.agents),
    skills: normalizeAttribution(raw.skills),
    plugins: normalizeAttribution(raw.plugins),
    mcpServers: normalizeAttribution(raw.mcp_servers),
  };
  const hasSignal = window.requestCount !== null
    || window.sessionCount !== null
    || window.behaviors.length
    || window.agents.length
    || window.skills.length
    || window.plugins.length
    || window.mcpServers.length;
  return hasSignal ? window : null;
}

/**
 * Normalize the raw experimental response into the payload the relay persists.
 * Returns null when nothing usable is present, so callers never store noise.
 */
export function normalizeClaudePlanUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const rawSession = raw.session && typeof raw.session === 'object' ? raw.session : null;
  const session = rawSession
    ? {
      totalCostUsd: toFiniteNumber(rawSession.total_cost_usd),
      totalApiDurationMs: toFiniteNumber(rawSession.total_api_duration_ms),
      totalDurationMs: toFiniteNumber(rawSession.total_duration_ms),
      totalLinesAdded: toFiniteNumber(rawSession.total_lines_added),
      totalLinesRemoved: toFiniteNumber(rawSession.total_lines_removed),
      modelUsage: normalizeModelUsageMap(rawSession.model_usage),
    }
    : null;

  const rawLimits = raw.rate_limits && typeof raw.rate_limits === 'object' ? raw.rate_limits : null;
  const windows = [];
  if (rawLimits) {
    for (const [key, label, emphasis] of WINDOW_LABELS) {
      const normalized = normalizeWindow(rawLimits[key]);
      if (normalized) windows.push({ id: key, label, emphasis, ...normalized });
    }
    for (const entry of (Array.isArray(rawLimits.model_scoped) ? rawLimits.model_scoped : [])) {
      const normalized = normalizeWindow(entry);
      const displayName = toTrimmedString(entry?.display_name);
      if (!normalized || !displayName) continue;
      windows.push({
        id: modelScopedWindowId(displayName),
        label: `Weekly ${displayName}`,
        emphasis: 'secondary',
        ...normalized,
      });
    }
  }

  const rawExtra = rawLimits?.extra_usage && typeof rawLimits.extra_usage === 'object'
    ? rawLimits.extra_usage
    : null;
  const extraUsage = rawExtra
    ? {
      isEnabled: rawExtra.is_enabled === true,
      monthlyLimit: toFiniteNumber(rawExtra.monthly_limit),
      usedCredits: toFiniteNumber(rawExtra.used_credits),
      utilization: clampPercent(rawExtra.utilization),
      currency: toTrimmedString(rawExtra.currency),
      decimalPlaces: toFiniteNumber(rawExtra.decimal_places),
    }
    : null;

  const rawBehaviors = raw.behaviors && typeof raw.behaviors === 'object' ? raw.behaviors : null;
  const behaviors = rawBehaviors
    ? {
      day: normalizeBehaviorWindow(rawBehaviors.day),
      week: normalizeBehaviorWindow(rawBehaviors.week),
    }
    : null;

  const payload = {
    subscriptionType: toTrimmedString(raw.subscription_type),
    rateLimitsAvailable: raw.rate_limits_available === true,
    windows,
    extraUsage,
    session,
    behaviors: behaviors && (behaviors.day || behaviors.week) ? behaviors : null,
    // The CLI leaves `model_scoped` out when it knows nothing about those
    // windows (an answer served from cached data or from response headers);
    // only a listed array, even an empty one, is the endpoint's own word.
    ...(rawLimits && Array.isArray(rawLimits.model_scoped) ? { modelScopedReported: true } : {}),
  };
  const hasSignal = payload.windows.length
    || payload.extraUsage
    || payload.session
    || payload.behaviors
    || payload.subscriptionType;
  return hasSignal ? payload : null;
}

function modelScopedWindowId(displayName) {
  return `${MODEL_SCOPED_PREFIX}${displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
}

// `limits[]` of the account endpoint names the two fixed windows by kind.
const LIMIT_KIND_WINDOW_IDS = Object.freeze({ session: 'five_hour', weekly_all: 'seven_day' });

/**
 * Normalize the live account usage (the body of claude.ai's usage endpoint).
 *
 * Its top level is what the SDK response carries under `rate_limits`, so the
 * windows and the extra usage come from the same normalizer. On top of that:
 * `limits[]` adds a severity per window and the model-scoped weekly windows,
 * and `seven_day_breakdown.rows` says which product the week went to.
 * Returns `{ windows, extraUsage, breakdown }`, or null when nothing usable
 * is present.
 */
export function normalizeClaudeAccountUsage(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const base = normalizeClaudePlanUsage({ rate_limits: body, rate_limits_available: true });
  const windows = (base?.windows || []).map((window) => ({ ...window, severity: null }));

  for (const entry of (Array.isArray(body.limits) ? body.limits : [])) {
    if (!entry || typeof entry !== 'object') continue;
    const kind = toTrimmedString(entry.kind);
    let target = null;
    if (kind === 'weekly_scoped') {
      const displayName = toTrimmedString(entry.scope?.model?.display_name)
        || toTrimmedString(entry.scope?.surface?.display_name);
      if (!displayName) continue;
      const label = `Weekly ${displayName}`;
      target = windows.find((window) => window.label.toLowerCase() === label.toLowerCase()) || null;
      if (!target) {
        const reading = normalizeWindow({ utilization: entry.percent, resets_at: entry.resets_at });
        if (!reading) continue;
        target = { id: modelScopedWindowId(displayName), label, emphasis: 'secondary', ...reading, severity: null };
        windows.push(target);
      }
    } else if (kind && LIMIT_KIND_WINDOW_IDS[kind]) {
      target = windows.find((window) => window.id === LIMIT_KIND_WINDOW_IDS[kind]) || null;
    }
    if (target) target.severity = toSeverity(entry.severity);
  }

  const breakdown = (Array.isArray(body.seven_day_breakdown?.rows) ? body.seven_day_breakdown.rows : [])
    .map((row) => {
      const name = toTrimmedString(row?.display_name) || toTrimmedString(row?.key);
      const percent = clampPercent(row?.percent);
      return name && percent !== null ? { name, percent } : null;
    })
    .filter(Boolean);

  const extraUsage = base?.extraUsage || null;
  if (!windows.length && !extraUsage && !breakdown.length) return null;
  return { windows, extraUsage, breakdown };
}

/**
 * The prepaid credits of the organisation as `{ amount, currency }` in major
 * units, or null. The API sends the balance as `amount` in minor units (the
 * Claude CLI reads it as cents).
 */
export function normalizeClaudePrepaidCredits(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const minor = toFiniteNumber(raw.amount);
  if (minor === null) return null;
  return { amount: minor / 100, currency: toTrimmedString(raw.currency) };
}

/** Build the fallback payload from the stable result-message fields. */
export function claudePlanUsageFromResult({ modelUsage = null, totalCostUsd = null } = {}) {
  const models = normalizeModelUsageMap(modelUsage);
  const cost = toFiniteNumber(totalCostUsd);
  if (!models.length && cost === null) return null;
  return {
    subscriptionType: null,
    rateLimitsAvailable: false,
    // The usage request failed or timed out: nothing is known about the
    // login, which is not the same as a login without plan limits.
    rateLimitsUnknown: true,
    windows: [],
    extraUsage: null,
    session: {
      totalCostUsd: cost,
      totalApiDurationMs: null,
      totalDurationMs: null,
      totalLinesAdded: null,
      totalLinesRemoved: null,
      modelUsage: models,
    },
    behaviors: null,
  };
}

function windowStillRuns(window, nowMs) {
  if (!window || typeof window !== 'object' || !toTrimmedString(window.id)) return false;
  const resetsAt = toIsoTimestamp(window.resetsAt);
  // A window past its reset would show the old figure for a fresh window.
  return !resetsAt || Date.parse(resetsAt) > nowMs;
}

/** A window may be kept from an earlier reading only while its reset is known and ahead. */
function windowCarriable(window, nowMs) {
  return windowStillRuns(window, nowMs) && !!toIsoTimestamp(window.resetsAt);
}

// How long a transcript scan's `behaviors` are kept when later reports
// bring none (the relay asks for a new scan every half hour).
export const CLAUDE_BEHAVIORS_KEEP_MS = 60 * 60_000;

function toMs(value) {
  const ms = value instanceof Date ? value.getTime() : Number(value);
  return Number.isFinite(ms) ? ms : Date.now();
}

/**
 * The snapshot a Claude report leaves behind, given the one stored before.
 *
 * Every Claude turn reports, and not every report knows the plan windows: a
 * usage request that failed or timed out brings only the session cost
 * (`rateLimitsUnknown`), and an answer the CLI served from cached data or
 * response headers leaves out the model-scoped weekly windows (Fable) and
 * sometimes the weekly one. Such a report must not wipe the bars the turn
 * before read. So the session figures always come from `next`, and a window
 * `next` does not carry is kept from `previous` while its known reset is
 * ahead, but only when `next` is a timeout fallback or a plan answer of the
 * same subscription type, and not the endpoint's full answer (it listed
 * `model_scoped`). Any other answer (no plan limits, no profile scope,
 * another subscription) replaces the bars as it is.
 * Kept windows keep the time they were read (`readAt`) and are marked
 * `carried`; `windowsCarried` counts them. A report without `behaviors`
 * keeps the stored ones for an hour after their scan (`behaviorsAt`), unless
 * the subscription type changed.
 */
export function mergeClaudePlanUsage(previous, next, { now = Date.now(), previousCapturedAt = null } = {}) {
  if (!next || typeof next !== 'object') return next || null;
  const nowMs = toMs(now);
  const readAt = new Date(nowMs).toISOString();
  const nextWindows = (Array.isArray(next.windows) ? next.windows : [])
    .map(({ carried: _carried, ...window }) => ({ ...window, readAt }));
  const merged = { ...next, windows: nextWindows };
  delete merged.windowsCarried;
  delete merged.behaviorsAt;
  if (merged.behaviors) merged.behaviorsAt = readAt;
  if (!previous || typeof previous !== 'object') return merged;

  const unknown = next.rateLimitsUnknown === true;
  const nextType = toTrimmedString(next.subscriptionType);
  const previousType = toTrimmedString(previous.subscriptionType);
  const sameType = nextType === previousType;
  const previousReadAt = toIsoTimestamp(previousCapturedAt);

  const behaviorsAt = toIsoTimestamp(previous.behaviorsAt) || previousReadAt;
  if (!merged.behaviors && previous.behaviors && (unknown || sameType)
    && behaviorsAt && nowMs - Date.parse(behaviorsAt) < CLAUDE_BEHAVIORS_KEEP_MS) {
    merged.behaviors = previous.behaviors;
    merged.behaviorsAt = behaviorsAt;
  }

  // The answer names no account: two accounts of the same type look alike.
  const sameLogin = next.rateLimitsAvailable === true && sameType;
  if (next.modelScopedReported === true || !(unknown || sameLogin)) return merged;

  const present = new Set(nextWindows.map((window) => window.id));
  const carried = (Array.isArray(previous.windows) ? previous.windows : [])
    .filter((window) => windowCarriable(window, nowMs) && !present.has(window.id))
    .map((window) => ({ ...window, readAt: toIsoTimestamp(window.readAt) || previousReadAt, carried: true }));
  if (!carried.length) return merged;

  const rank = (window) => {
    const index = WINDOW_LABELS.findIndex(([key]) => key === window.id);
    return index === -1 ? WINDOW_LABELS.length : index;
  };
  merged.windows = [...nextWindows, ...carried].sort((a, b) => rank(a) - rank(b));
  merged.windowsCarried = carried.length;
  merged.rateLimitsAvailable = next.rateLimitsAvailable === true || previous.rateLimitsAvailable === true;
  if (!merged.subscriptionType) merged.subscriptionType = previousType;
  if (!merged.extraUsage && previous.extraUsage) merged.extraUsage = previous.extraUsage;
  return merged;
}

// The transcript scan behind `behaviors` takes many seconds, so the relay
// asks for one at most every half hour, of one worker at a time. A claim
// lapses after the same half hour: a scan that failed or found nothing is
// not asked for again sooner.
export const CLAUDE_BEHAVIORS_EVERY_MS = 30 * 60_000;

/**
 * Which worker scans the transcripts, relay-wide. `due(provider, snapshot,
 * { reportedBehaviors })` is asked after each report is stored: true hands
 * the scan to that worker (and records the claim), false to all others while
 * the stored behaviors are recent or a claim is open (it lapses after
 * `everyMs`). A report with behaviors frees the claim. Only a plan login is
 * asked to scan: the CLI has no behaviors for any other.
 */
export function createClaudeBehaviorScanClaims({
  everyMs = CLAUDE_BEHAVIORS_EVERY_MS,
  now = Date.now,
} = {}) {
  const claims = new Map();
  function due(provider, snapshot, { reportedBehaviors = false } = {}) {
    const key = toTrimmedString(provider);
    if (!key || !snapshot || typeof snapshot !== 'object') return false;
    if (reportedBehaviors) claims.delete(key);
    if (snapshot.rateLimitsAvailable !== true && !toTrimmedString(snapshot.subscriptionType)) return false;
    const nowMs = toMs(now());
    const scannedAt = Date.parse(toIsoTimestamp(snapshot.behaviorsAt) || '');
    if (Number.isFinite(scannedAt) && nowMs - scannedAt < everyMs) return false;
    const claimedAt = claims.get(key);
    if (claimedAt !== undefined && nowMs - claimedAt < everyMs) return false;
    claims.set(key, nowMs);
    return true;
  }
  return { due };
}

/** "25 min", "3 h 5 min", "2 d 4 h": how long ago, in plain words. */
function formatAge(ms, locale = 'en') {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return tServer(locale, 'planUsage.claude.age.minutes', '{minutes} min', { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return minutes % 60
      ? tServer(locale, 'planUsage.claude.age.hoursMinutes', '{hours} h {minutes} min', { hours, minutes: minutes % 60 })
      : tServer(locale, 'planUsage.claude.age.hours', '{hours} h', { hours });
  }
  const days = Math.floor(hours / 24);
  return hours % 24
    ? tServer(locale, 'planUsage.claude.age.daysHours', '{days} d {hours} h', { days, hours: hours % 24 })
    : tServer(locale, 'planUsage.claude.age.days', '{days} d', { days });
}

function formatDuration(ms, locale = 'en') {
  const value = toFiniteNumber(ms);
  if (value === null || value < 0) return null;
  const totalSeconds = Math.round(value / 1000);
  if (totalSeconds < 60) return tServer(locale, 'planUsage.claude.duration.seconds', '{seconds}s', { seconds: totalSeconds });
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds
      ? tServer(locale, 'planUsage.claude.duration.minutesSeconds', '{minutes}m {seconds}s', { minutes, seconds })
      : tServer(locale, 'planUsage.claude.duration.minutes', '{minutes}m', { minutes });
  }
  const hours = Math.floor(minutes / 60);
  return tServer(locale, 'planUsage.claude.duration.hoursMinutes', '{hours}h {minutes}m', { hours, minutes: minutes % 60 });
}

function formatTokens(value, locale = 'en') {
  const numeric = toFiniteNumber(value);
  if (numeric === null) return null;
  const abs = Math.abs(numeric);
  if (abs < 1000) return String(Math.round(numeric));
  return fmtThousandsServer(locale, numeric);
}

function formatUsd(value, locale = 'en') {
  const numeric = roundCurrency(value);
  return numeric === null ? null : fmtMoneyServer(locale, numeric, 'USD') ?? `$${numeric.toFixed(2)}`;
}

/** "$12.50" for dollars (or an unnamed currency), "12.50 EUR" for any other; the locale's currency format in another language. */
export function formatClaudeMoney(amount, currency = null, locale = 'en') {
  const numeric = roundCurrency(amount);
  if (numeric === null) return null;
  const code = toTrimmedString(currency)?.toUpperCase() || 'USD';
  return fmtMoneyServer(locale, numeric, code) ?? (code === 'USD' ? `$${numeric.toFixed(2)}` : `${numeric.toFixed(2)} ${code}`);
}

/**
 * Extra-usage amounts arrive in minor units of the currency (cents for USD;
 * the SDK's response schema says so, and the account endpoint names the
 * exponent in `decimal_places`).
 */
function extraUsageAmount(value, decimalPlaces) {
  const numeric = toFiniteNumber(value);
  if (numeric === null) return null;
  const places = Number.isInteger(decimalPlaces) && decimalPlaces >= 0 && decimalPlaces <= 4 ? decimalPlaces : 2;
  return numeric / (10 ** places);
}

// The four token kinds of a model's session usage together, for the Cost /
// Tokens switch; null when it reported none (the figure stays in money).
function sessionModelTokens(entry) {
  const counts = [entry?.inputTokens, entry?.outputTokens, entry?.cacheReadTokens, entry?.cacheWriteTokens]
    .map(toFiniteNumber).filter((value) => value !== null && value >= 0);
  return counts.length ? counts.reduce((sum, value) => sum + value, 0) : null;
}

/**
 * The detail sections for one session's totals (`session` as
 * `normalizeClaudePlanUsage` / `claudePlanUsageFromResult` store it). The
 * Claude Cloud card shows its own latest snapshot through the same sections,
 * under its own ids and wording.
 */
export function buildClaudeSessionSections(session, {
  idPrefix = 'claude',
  locale = 'en',
  sessionLabel = tServer(locale, 'planUsage.claude.session.label', 'Latest session totals'),
  modelsLabel = tServer(locale, 'planUsage.claude.session.modelsLabel', 'By model (session)'),
  costLabel = tServer(locale, 'planUsage.claude.session.costLabel', 'Session cost (estimate)'),
  costHint = tServer(locale, 'planUsage.claude.session.costHint', 'Client-side estimate, not a billing statement'),
} = {}) {
  if (!session || typeof session !== 'object') return [];
  const sections = [];
  const rows = [];
  const cost = formatUsd(session.totalCostUsd, locale);
  const modelTokens = (Array.isArray(session.modelUsage) ? session.modelUsage : []).map(sessionModelTokens).filter((value) => value !== null);
  if (cost) {
    rows.push({
      label: costLabel,
      value: cost,
      hint: costHint,
      tokens: modelTokens.length ? tokenTwin(modelTokens.reduce((sum, value) => sum + value, 0), tServer(locale, 'planUsage.claude.session.tokensHint', 'All models of the session, the four token kinds together'), locale) : null,
    });
  }
  const apiDuration = formatDuration(session.totalApiDurationMs, locale);
  if (apiDuration) rows.push({ label: tServer(locale, 'planUsage.claude.session.apiTime', 'API time'), value: apiDuration });
  const wallDuration = formatDuration(session.totalDurationMs, locale);
  if (wallDuration) rows.push({ label: tServer(locale, 'planUsage.claude.session.wallTime', 'Wall-clock time'), value: wallDuration });
  if (toFiniteNumber(session.totalLinesAdded) !== null) rows.push({ label: tServer(locale, 'planUsage.claude.session.linesAdded', 'Lines added'), value: String(session.totalLinesAdded) });
  if (toFiniteNumber(session.totalLinesRemoved) !== null) rows.push({ label: tServer(locale, 'planUsage.claude.session.linesRemoved', 'Lines removed'), value: String(session.totalLinesRemoved) });
  const sessionSection = buildDetailSection({ id: `${idPrefix}-session`, label: sessionLabel, rows });
  if (sessionSection) sections.push(sessionSection);

  const modelRows = (Array.isArray(session.modelUsage) ? session.modelUsage : []).map((entry) => ({
    label: entry.model,
    value: formatUsd(entry.costUsd, locale) ?? '—',
    hint: [
      formatTokens(entry.inputTokens, locale) ? tServer(locale, 'planUsage.claude.session.tokensIn', 'in {tokens}', { tokens: formatTokens(entry.inputTokens, locale) }) : null,
      formatTokens(entry.outputTokens, locale) ? tServer(locale, 'planUsage.claude.session.tokensOut', 'out {tokens}', { tokens: formatTokens(entry.outputTokens, locale) }) : null,
      formatTokens(entry.cacheReadTokens, locale) ? tServer(locale, 'planUsage.claude.session.cacheRead', 'cache r {tokens}', { tokens: formatTokens(entry.cacheReadTokens, locale) }) : null,
      formatTokens(entry.cacheWriteTokens, locale) ? tServer(locale, 'planUsage.claude.session.cacheWrite', 'cache w {tokens}', { tokens: formatTokens(entry.cacheWriteTokens, locale) }) : null,
    ].filter(Boolean).join(' · ') || null,
    tokens: tokenTwin(sessionModelTokens(entry), null, locale),
  }));
  const modelSection = buildDetailSection({ id: `${idPrefix}-models`, label: modelsLabel, rows: modelRows });
  if (modelSection) sections.push(modelSection);
  return sections;
}

function requestsHint(count, locale) {
  return count === null ? null : tpServer(locale, 'planUsage.claude.behaviors.requests', { one: '{count} request', other: '{count} requests' }, { count });
}

function attributionRows(entries, locale, limit = 6) {
  return entries.slice(0, limit).map((entry) => ({
    label: entry.name,
    value: `${entry.pct.toFixed(1)}%`,
    hint: requestsHint(entry.count, locale),
  }));
}

function behaviorSections(behaviors, locale = 'en') {
  if (!behaviors) return [];
  const sections = [];
  for (const [key, window, windowName] of [
    ['day', behaviors.day, tServer(locale, 'planUsage.claude.behaviors.lastDay', 'Last 24 hours')],
    ['week', behaviors.week, tServer(locale, 'planUsage.claude.behaviors.lastWeek', 'Last 7 days')],
  ]) {
    if (!window) continue;
    const rows = [];
    if (window.requestCount !== null) rows.push({ label: tServer(locale, 'planUsage.claude.behaviors.apiRequests', 'API requests'), value: String(window.requestCount) });
    if (window.sessionCount !== null) rows.push({ label: tServer(locale, 'planUsage.claude.behaviors.sessions', 'Sessions'), value: String(window.sessionCount) });
    for (const entry of window.behaviors.slice(0, 6)) {
      rows.push({ label: entry.name, value: `${entry.pct.toFixed(1)}%`, hint: requestsHint(entry.count, locale) });
    }
    sections.push(buildDetailSection({
      id: `claude-behaviors-${key}`,
      label: tServer(locale, 'planUsage.claude.behaviors.label', 'What is driving usage — {window}', { window: windowName }),
      // The SDK is explicit that this comes from a local transcript scan, so it
      // must not be presented as an account-wide figure.
      note: tServer(locale, 'planUsage.claude.behaviors.note', 'Approximate, from local transcripts on this machine only. Categories overlap.'),
      rows,
    }));

    for (const [attrKey, attrLabel, list] of [
      ['agents', tServer(locale, 'planUsage.claude.behaviors.agents', 'Agents'), window.agents],
      ['skills', tServer(locale, 'planUsage.claude.behaviors.skills', 'Skills'), window.skills],
      ['plugins', tServer(locale, 'planUsage.claude.behaviors.plugins', 'Plugins'), window.plugins],
      ['mcp', tServer(locale, 'planUsage.claude.behaviors.mcpServers', 'MCP servers'), window.mcpServers],
    ]) {
      if (!list.length) continue;
      sections.push(buildDetailSection({
        id: `claude-${attrKey}-${key}`,
        label: tServer(locale, 'planUsage.claude.behaviors.kindLabel', '{kind} — {window}', { kind: attrLabel, window: windowName }),
        rows: attributionRows(list, locale),
      }));
    }
  }
  return sections;
}

/**
 * @param {object} options
 * @param {object|null} options.usage     the stored snapshot of the last SDK turn
 * @param {object|null} options.account   live account usage
 *   (`{ usage, prepaid, offer, fetchedAt, error }` from
 *   claude-account-usage-service.mjs), or null when it was not read
 */
export function buildClaudePlanCard({
  usage = null,
  capturedAt = null,
  stale = false,
  configured = true,
  message = null,
  account = null,
  now = Date.now(),
  locale = 'en',
} = {}) {
  const nowMs = toMs(now);
  const usageLink = { label: tServer(locale, 'planUsage.claude.usageSettingsLink', 'Claude usage settings'), url: CLAUDE_USAGE_URL };
  if (!configured) {
    return buildUnavailableCard({
      provider: CLAUDE_PROVIDER_ID,
      label: CLAUDE_LABEL,
      status: STATUS_NOT_CONFIGURED,
      message: tServer(locale, 'planUsage.claude.notEnabled', 'Claude is not enabled in provider settings.'),
    });
  }
  const live = normalizeClaudeAccountUsage(account?.usage);
  // Live windows replace the snapshot's; a live answer without a single
  // window (it should not happen for a plan login) leaves the snapshot in place.
  const hasLive = !!live && live.windows.length > 0;
  if (!usage && !hasLive) {
    return buildUnavailableCard({
      provider: CLAUDE_PROVIDER_ID,
      label: CLAUDE_LABEL,
      status: STATUS_UNAVAILABLE,
      message: toTrimmedString(message)
        || tServer(locale, 'planUsage.claude.noUsageYet', 'No Claude usage captured yet. Run a Claude turn — usage is read from the live session and never from a hidden extra turn.'),
      links: [usageLink],
    });
  }

  const meters = [];
  // A window past its reset is not drawn: its figure belongs to the window
  // before (a kept bar of an earlier turn goes when its window resets).
  const windows = (hasLive ? live.windows : (Array.isArray(usage.windows) ? usage.windows : []))
    .filter((window) => windowStillRuns(window, nowMs));
  for (const window of windows) {
    meters.push(buildMeter({
      id: `claude-${window.id}`,
      label: windowLabel(window, locale),
      unit: 'percent',
      utilization: window.utilization,
      resetAt: window.resetsAt,
      emphasis: window.emphasis === 'secondary' ? 'secondary' : 'primary',
      severity: window.severity,
    }));
  }

  const extra = hasLive ? live.extraUsage : usage.extraUsage;
  if (extra && (extra.isEnabled || extra.usedCredits !== null || extra.monthlyLimit !== null)) {
    meters.push(buildMeter({
      id: 'claude-extra-usage',
      label: tServer(locale, 'planUsage.claude.extraUsage.label', 'Extra usage credits'),
      unit: extra.currency && extra.currency.toUpperCase() !== 'USD' ? 'credits' : 'usd',
      money: true,
      used: extraUsageAmount(extra.usedCredits, extra.decimalPlaces),
      allowance: extraUsageAmount(extra.monthlyLimit, extra.decimalPlaces),
      utilization: extra.utilization,
      note: extra.isEnabled ? null : tServer(locale, 'planUsage.claude.extraUsage.disabled', 'Extra usage is disabled for this account'),
      emphasis: 'secondary',
    }));
  }

  const details = [];
  if (hasLive && live.breakdown.length) {
    details.push(buildDetailSection({
      id: 'claude-week-by-product',
      label: tServer(locale, 'planUsage.claude.byProduct.label', 'This week by product'),
      note: tServer(locale, 'planUsage.claude.byProduct.note', 'Share of this week’s usage per product, as claude.ai reports it. Cloud sessions count under Claude Code.'),
      rows: live.breakdown.map((row) => ({ label: row.name, value: `${Math.round(row.percent * 10) / 10}%` })),
    }));
  }
  const prepaid = normalizeClaudePrepaidCredits(account?.prepaid);
  if (prepaid && prepaid.amount !== 0) {
    details.push(buildDetailSection({
      id: 'claude-credits',
      label: tServer(locale, 'planUsage.claude.credits.label', 'Credits'),
      rows: [{
        label: tServer(locale, 'planUsage.claude.credits.prepaid', 'Prepaid credits'),
        value: formatClaudeMoney(prepaid.amount, prepaid.currency, locale),
        hint: tServer(locale, 'planUsage.claude.credits.prepaidHint', 'Balance of the organisation'),
        money: true,
      }],
    }));
  }
  details.push(...buildClaudeSessionSections(usage?.session, { locale }));
  details.push(...behaviorSections(usage?.behaviors, locale));

  const notes = [];
  if (hasLive) {
    // The claude.ai usage page also lists limit-reset vouchers; no endpoint
    // the CLI login reaches has a field for them.
    notes.push({
      id: 'claude-limit-resets',
      text: tServer(locale, 'planUsage.claude.limitResetsNote', 'Limit resets (full / 5-hour) are shown on claude.ai only.'),
      link: { label: tServer(locale, 'planUsage.claude.openUsagePage', 'Open the usage page'), url: CLAUDE_USAGE_URL },
    });
  } else {
    if (toTrimmedString(account?.error)) {
      notes.push({
        id: 'claude-live-unavailable',
        text: tServer(locale, 'planUsage.claude.liveUnavailable', 'Live account usage could not be read, so this is the reading of the last Claude turn. {error}', { error: toTrimmedString(account.error) }),
      });
    }
    const carriedReads = windows
      .filter((window) => window.carried === true)
      .map((window) => Date.parse(toIsoTimestamp(window.readAt) || ''))
      .filter(Number.isFinite);
    if (carriedReads.length) {
      const age = formatAge(nowMs - Math.min(...carriedReads), locale);
      notes.push({
        id: 'claude-windows-carried',
        text: tpServer(locale, 'planUsage.claude.windowsCarried', {
          one: 'The last Claude turn did not report every plan limit; one bar is from a turn {age} ago.',
          other: 'The last Claude turn did not report every plan limit; {count} bars are from turns up to {age} ago.',
        }, { count: carriedReads.length, age }),
      });
    }
  }

  const resolvedMeters = meters.filter(Boolean);
  const planLimitsMissing = !resolvedMeters.length;
  const subscriptionType = toTrimmedString(usage?.subscriptionType);
  let missingMessage = null;
  if (planLimitsMissing) {
    if (hasLive || usage?.rateLimitsAvailable) {
      missingMessage = tServer(locale, 'planUsage.claude.missing.notReported', 'Plan rate limits were not reported for this session.');
    } else if (usage?.rateLimitsUnknown) {
      missingMessage = tServer(locale, 'planUsage.claude.missing.unknown', 'The last Claude turn could not read the plan limits; they show again after a turn that does.');
    } else if (subscriptionType) {
      missingMessage = tServer(locale, 'planUsage.claude.missing.noProfileScope', 'The Claude login does not grant access to the plan limits (no profile scope), so only session cost is available.');
    } else {
      missingMessage = tServer(locale, 'planUsage.claude.missing.noPlanLimits', 'This session authenticates without claude.ai plan limits (API key or third-party provider), so only session cost is available.');
    }
  }
  return buildProviderCard({
    provider: CLAUDE_PROVIDER_ID,
    label: CLAUDE_LABEL,
    status: planLimitsMissing ? STATUS_PARTIAL : STATUS_OK,
    planName: subscriptionType
      ? `${subscriptionType.charAt(0).toUpperCase()}${subscriptionType.slice(1)}`
      : null,
    message: missingMessage,
    source: hasLive ? SOURCE_LIVE : (stale ? SOURCE_CACHE : SOURCE_WORKER),
    stale: hasLive ? false : stale,
    capturedAt: hasLive ? (toIsoTimestamp(account?.fetchedAt) || capturedAt) : capturedAt,
    meters: resolvedMeters,
    details: details.filter(Boolean),
    notes,
    links: [usageLink],
  });
}

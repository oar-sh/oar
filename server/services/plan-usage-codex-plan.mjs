'use strict';

/**
 * The Check Usage card of Codex on the ChatGPT plan (`codex-plan`): the
 * plan's 5-hour and weekly limits as Codex's app-server reports them.
 *
 * Two sources fill the provider_usage_snapshots row `codex-plan`:
 *  - every `account/rateLimits/updated` a chat's worker sees, forwarded to
 *    POST /api/codex-plan-rate-limits (sparse: a null field keeps the value
 *    stored before);
 *  - `account/rateLimits/read` through the relay's account host, on "Check
 *    now" (POST /api/codex-plan/usage/check) and when the card is opened with
 *    no reading or one older than 5 minutes (at most once a minute).
 *
 * Windows are mapped by their length (`windowDurationMins`), never by
 * position: 300 is the 5-hour limit, 10080 the weekly one, any other length
 * is listed by its length. `rateLimitsByLimitId.codex` wins over the plain
 * `rateLimits`. The card names no account (no email). The Tokens sections
 * and charts are added after it like every card's (plan-usage-tokens.mjs).
 *
 * In OpenAI's own words, so the owner knows them from Codex and ChatGPT: a
 * "Usage source: Your <plan> plan" line (the plan account/read names, else
 * the one in the limits), the 5-hour and weekly limits as the meters every
 * plan card draws, "Credits" only when the limits carry credits, "Shared
 * across all of ChatGPT and Codex", and a "Manage usage" link to the ChatGPT
 * usage page (the one Codex's own status text points to). While nobody is
 * signed in the card is hidden.
 */

import { createHash } from 'node:crypto';

import { CODEX_PLAN_CODES } from '../openai-codex/codex-account.mjs';
import { codexPlanLabel } from '../public/app/openai-codex-picker.mjs';
import { STATUS_OK, STATUS_UNAVAILABLE, SOURCE_LIVE, SOURCE_WORKER, buildMeter, buildProviderCard } from './plan-usage-contract.mjs';
import { tServer, tpServer } from '../i18n.mjs';

// The provider id of the plan (plan §2.1); S3 adds it to the provider registries.
export const CODEX_PLAN_PROVIDER_ID = 'codex-plan';
export const CODEX_PLAN_LABEL = 'Codex';
export const CODEX_PLAN_RATE_LIMITS_ROUTE = '/api/codex-plan-rate-limits';
export const CODEX_PLAN_LIMITS_CHECK_ROUTE = '/api/codex-plan/usage/check';
export const CODEX_PLAN_LIMITS_CHECK_ACTION = 'codex-plan-limits-check';
export const CODEX_PLAN_NOT_SIGNED_IN = 'Not signed in. Sign in in Settings → Codex.';
export const CODEX_PLAN_NOT_READ = 'Limits not read yet.';
export const CODEX_PLAN_STALE_MS = 5 * 60_000;
export const CODEX_PLAN_AUTO_CHECK_GAP_MS = 60_000;
export const CODEX_PLAN_CHECK_TIMEOUT_MS = 4_000;
export const CODEX_PLAN_USAGE_URL = 'https://chatgpt.com/settings/usage';
export const CODEX_PLAN_SHARED_NOTE = 'Shared across all of ChatGPT and Codex.';
export const CODEX_PLAN_CHECK_FAILED = 'Codex could not read the limits.';
// What a worker body may add: limits, windows per limit, characters per name.
export const CODEX_PLAN_MAX_LIMITS = 8;
export const CODEX_PLAN_MAX_WINDOWS = 6;
const TEXT_MAX = 64;

const DEFAULT_LIMIT_KEY = '_default';
const PREFERRED_LIMIT_ID = 'codex';
const WINDOW_LABELS = Object.freeze({
  300: (locale) => tServer(locale, 'planUsage.codexPlan.window.fiveHour', '5-hour limit'),
  10080: (locale) => tServer(locale, 'planUsage.codexPlan.window.weekly', 'Weekly limit'),
});

// Worker bodies are typed, never coerced: an object (even one whose toString
// is null) is no number and no text.
function finiteOrNull(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function textOrNull(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim().slice(0, TEXT_MAX);
  return text || null;
}

// A reset in epoch seconds that a Date can hold, else null.
function resetOrNull(value) {
  const n = finiteOrNull(value);
  return n !== null && n > 0 && n * 1000 <= 8.64e15 ? n : null;
}

// The fixed text of a check's outcome: the usage surfaces never carry the
// account host's own wording (paths, tokens). The stored outcome keeps the
// English; the card says it in the reader's language by its code.
function checkText(code, locale = 'en') {
  switch (code) {
    case 'signed_out': return tServer(locale, 'planUsage.codexPlan.notSignedIn', 'Not signed in. Sign in in Settings → Codex.');
    case 'unavailable': return tServer(locale, 'planUsage.codexPlan.check.unavailable', 'Codex sign-in is not set up on this relay.');
    case 'empty': return tServer(locale, 'planUsage.codexPlan.check.empty', 'Codex named no limits.');
    default: return tServer(locale, 'planUsage.codexPlan.check.failed', 'Codex could not read the limits.');
  }
}

// The sign-in a reading belongs to, as a short hash (the row keeps no address).
function accountKeyOf(status) {
  const email = typeof status?.email === 'string' ? status.email.trim().toLowerCase() : '';
  return email ? createHash('sha256').update(email).digest('hex').slice(0, 16) : null;
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * "5-hour limit", "Weekly limit", else the window's length ("90-minute limit",
 * "2-day limit"). One text for every count, so plurals with only `other`.
 */
export function codexWindowLabel(windowDurationMins, locale = 'en') {
  const mins = finiteOrNull(windowDurationMins);
  if (mins === null || mins <= 0) return tServer(locale, 'planUsage.codexPlan.window.limit', 'Limit');
  if (Object.hasOwn(WINDOW_LABELS, mins)) return WINDOW_LABELS[mins](locale);
  if (mins % 1440 === 0) return tpServer(locale, 'planUsage.codexPlan.window.days', { other: '{count}-day limit' }, { count: mins / 1440 });
  if (mins % 60 === 0) return tpServer(locale, 'planUsage.codexPlan.window.hours', { other: '{count}-hour limit' }, { count: mins / 60 });
  return tpServer(locale, 'planUsage.codexPlan.window.minutes', { other: '{count}-minute limit' }, { count: mins });
}

function normalizeWindow(raw) {
  if (!isObject(raw)) return null;
  const window = {
    usedPercent: finiteOrNull(raw.usedPercent),
    windowDurationMins: finiteOrNull(raw.windowDurationMins),
    resetsAt: resetOrNull(raw.resetsAt),
  };
  return Object.values(window).some((value) => value !== null) ? window : null;
}

// One window over the one stored before: a null field keeps the old value.
function mergeWindow(previous, update) {
  if (!previous) return { ...update };
  return Object.fromEntries(Object.keys(update).map((key) => [key, update[key] ?? previous[key] ?? null]));
}

// CreditsSnapshot: { hasCredits, unlimited, balance (a decimal string) }.
function normalizeCredits(raw) {
  if (!isObject(raw)) return null;
  const balance = textOrNull(raw.balance);
  return { hasCredits: raw.hasCredits === true, unlimited: raw.unlimited === true, balance: balance !== null && Number.isFinite(Number(balance)) ? balance : null };
}

// null when the limits name no balance: no credits row then.
function creditsValue(credits, locale = 'en') {
  if (credits?.unlimited) return tServer(locale, 'planUsage.codexPlan.credits.unlimited', 'Unlimited');
  if (credits?.balance === null || credits?.balance === undefined) return null;
  const shown = Math.round(Number(credits.balance) * 100) / 100;
  return tpServer(locale, 'planUsage.codexPlan.credits.balance', { one: '{count} credit', other: '{count} credits' }, { count: shown });
}

function windowKey(window) {
  return window?.windowDurationMins === null || window?.windowDurationMins === undefined ? null : String(window.windowDurationMins);
}

// One RateLimitSnapshot over the stored one of the same limit id. Windows are
// keyed by their length; a window that names no length merges into the one
// its slot (primary or secondary) held before. "Limit reached" is cleared by
// an explicit null; only a missing field keeps it.
function mergeLimit(previous, snapshot) {
  const base = previous || { limitId: null, planType: null, rateLimitReachedType: null, credits: null, windows: {}, slots: { primary: null, secondary: null } };
  const next = {
    limitId: textOrNull(snapshot.limitId) ?? base.limitId ?? null,
    planType: textOrNull(snapshot.planType) ?? base.planType ?? null,
    credits: normalizeCredits(snapshot.credits) ?? base.credits ?? null,
    rateLimitReachedType: 'rateLimitReachedType' in snapshot ? textOrNull(snapshot.rateLimitReachedType) : base.rateLimitReachedType ?? null,
    windows: { ...(base.windows || {}) },
    slots: { primary: base.slots?.primary ?? null, secondary: base.slots?.secondary ?? null },
  };
  for (const slot of ['primary', 'secondary']) {
    const update = normalizeWindow(snapshot[slot]);
    if (!update) continue;
    const key = windowKey(update) ?? next.slots[slot];
    if (key === null || (!next.windows[key] && Object.keys(next.windows).length >= CODEX_PLAN_MAX_WINDOWS)) continue;
    next.windows[key] =mergeWindow(next.windows[key], { ...update, windowDurationMins: update.windowDurationMins ?? Number(key) });
    next.slots[slot] = key;
  }
  return next;
}

/**
 * The snapshots of an app-server answer or notification, keyed by limit id:
 * `{ rateLimits, rateLimitsByLimitId? }` (account/rateLimits/read or
 * account/rateLimits/updated).
 */
export function codexRateLimitSnapshots(payload) {
  const out = [];
  if (isObject(payload?.rateLimits)) out.push([textOrNull(payload.rateLimits.limitId) || DEFAULT_LIMIT_KEY, payload.rateLimits]);
  if (isObject(payload?.rateLimitsByLimitId)) {
    for (const [id, snapshot] of Object.entries(payload.rateLimitsByLimitId)) {
      if (isObject(snapshot)) out.push([textOrNull(id) || DEFAULT_LIMIT_KEY, snapshot]);
    }
  }
  return out;
}

/**
 * The stored payload after one app-server answer or notification. A worker's
 * update is sparse: a field it leaves null keeps the stored value. A live
 * read (account/rateLimits/read) is whole and replaces the stored limits. An
 * update without a limit id goes to the limit the card shows. A worker update
 * clears a failed check's note. Returns null when it carries no snapshot.
 */
export function mergeCodexPlanRateLimits(previous, payload, { at = new Date().toISOString(), source = SOURCE_WORKER } = {}) {
  const snapshots = codexRateLimitSnapshots(payload);
  if (!snapshots.length) return null;
  const limits = source === SOURCE_LIVE || !isObject(previous?.limits) ? {} : { ...previous.limits };
  for (const [id, snapshot] of snapshots) {
    const key = id === DEFAULT_LIMIT_KEY && limits[PREFERRED_LIMIT_ID] ? PREFERRED_LIMIT_ID : id;
    if (!limits[key] && Object.keys(limits).length >= CODEX_PLAN_MAX_LIMITS) continue;
    limits[key] = mergeLimit(limits[key], snapshot);
  }
  return {
    version: 1,
    limits,
    readAt: at,
    readSource: source,
    lastCheck: previous?.lastCheck?.ok === false ? null : previous?.lastCheck || null,
    accountPlanType: previous?.accountPlanType || null,
    accountKey: previous?.accountKey || null,
  };
}

/** The limit the card shows: `codex` first, then the plain one, then any. */
export function codexPreferredLimit(payload) {
  const limits = isObject(payload?.limits) ? payload.limits : {};
  return limits[PREFERRED_LIMIT_ID] || limits[DEFAULT_LIMIT_KEY] || Object.values(limits)[0] || null;
}

/**
 * The limit a codex-plan turn was refused at, as the stored reading tells it:
 * the window of the card's limit that is used up (100 %) with a reset still
 * ahead, the latest reset when several are. `{ resetAt (ISO), label }`, or
 * null when the reading names none (usage-limit-pause-service pauses on it).
 */
export function codexPlanLimitReset(payload, nowMs = Date.now()) {
  let best = null;
  for (const window of Object.values(codexPreferredLimit(payload)?.windows || {})) {
    const resetsAt = resetOrNull(window?.resetsAt);
    if (resetsAt === null || resetsAt * 1000 <= nowMs) continue;
    if (!(finiteOrNull(window.usedPercent) >= 100)) continue;
    if (!best || resetsAt > best.resetsAt) best = { resetsAt, windowDurationMins: window.windowDurationMins };
  }
  return best ? { resetAt: new Date(best.resetsAt * 1000).toISOString(), label: codexWindowLabel(best.windowDurationMins) } : null;
}

// A window past its reset starts empty: 0 % used until Codex names the next reset.
function windowMeters(limit, nowMs, locale = 'en') {
  const windows = Object.values(limit?.windows || {})
    .filter((window) => window && window.usedPercent !== null)
    .sort((a, b) => (a.windowDurationMins ?? Infinity) - (b.windowDurationMins ?? Infinity));
  return windows.map((window) => {
    const resetsAt = resetOrNull(window.resetsAt);
    const lapsed = resetsAt !== null && resetsAt * 1000 <= nowMs;
    const used = lapsed ? 0 : Math.max(0, Math.min(100, window.usedPercent));
    return buildMeter({
      id: `codex-plan-window-${window.windowDurationMins ?? 'unknown'}`,
      label: codexWindowLabel(window.windowDurationMins, locale),
      unit: 'percent',
      used,
      allowance: 100,
      remaining: Math.round((100 - used) * 10) / 10,
      utilization: used,
      resetAt: lapsed || resetsAt === null ? null : new Date(resetsAt * 1000).toISOString(),
    });
  }).filter(Boolean);
}

/** True when the error of a limits read means the plan is not signed in. */
export function isCodexSignedOutError(error) {
  const text = (value) => (typeof value === 'string' ? value : '');
  const code = (text(error?.code) || text(error?.state)).toLowerCase();
  if (code === CODEX_PLAN_CODES.signedOut || code === CODEX_PLAN_CODES.refreshFailed) return true;
  if (/signed_out|refresh_failed|not_signed_in|requires_openai_auth/.test(code)) return true;
  const message = text(error) || text(error?.message);
  return /not signed in|sign in|requiresOpenaiAuth|unauthori[sz]ed|\b401\b/i.test(message);
}

/**
 * @param {object} opts
 * @param {boolean} [opts.enabled] Codex (ChatGPT plan) is switched on
 * @param {boolean} [opts.hasTurns] it has booked turns (the card stays while off)
 * @param {{payload: object|null, capturedAt: string|null}|null} [opts.snapshot] the stored row
 * @param {boolean} [opts.checking] a read runs now
 * @param {boolean} [opts.canCheck] the account host can be asked
 * @param {boolean|null} [opts.signedIn] the account host's sign-in (null: unknown)
 * @param {number} [opts.nowMs]
 * @param {string} [opts.locale] the reader's UI locale
 * @returns {object|null} the card, or null while the provider is off with
 *   nothing to show, and while nobody is signed in
 */
export function buildCodexPlanCard({ enabled = false, hasTurns = false, snapshot = null, checking = false, canCheck = true, signedIn = null, nowMs = Date.now(), locale = 'en' } = {}) {
  const payload = snapshot?.payload || null;
  const limit = codexPreferredLimit(payload);
  const lastCheck = payload?.lastCheck || null;
  if (enabled !== true && hasTurns !== true && !limit && !lastCheck) return null;
  // Hidden while signed out; a sign-in since the last check shows it again.
  const signedOut = lastCheck?.ok === false && lastCheck.code === 'signed_out' && signedIn !== true;
  if (signedIn === false || signedOut) return null;
  const meters = signedOut ? [] : windowMeters(limit, nowMs, locale);
  const readAtMs = Date.parse(String(payload?.readAt || snapshot?.capturedAt || ''));
  const stale = meters.length > 0 && Number.isFinite(readAtMs) && nowMs - readAtMs > CODEX_PLAN_STALE_MS;
  const plan = codexPlanLabel(payload?.accountPlanType) || codexPlanLabel(limit?.planType);
  const notes = [];
  if (plan && !signedOut) notes.push({ id: 'codex-plan-source', text: tServer(locale, 'planUsage.codexPlan.usageSource', 'Usage source: Your {plan} plan', { plan }) });
  const value = !signedOut && meters.length ? creditsValue(limit?.credits, locale) : null;
  if (value) {
    notes.push({
      id: 'codex-plan-credits',
      label: tServer(locale, 'planUsage.codexPlan.credits.label', 'Credits'),
      value,
      text: tServer(locale, 'planUsage.codexPlan.credits.text', 'Credits: {value}', { value }),
    });
  }
  if (!signedOut && meters.length && limit?.rateLimitReachedType && !stale) {
    notes.push({
      id: 'codex-plan-limit-reached',
      label: tServer(locale, 'planUsage.codexPlan.limitReached.label', 'Limit reached'),
      value: String(limit.rateLimitReachedType),
      text: tServer(locale, 'planUsage.codexPlan.limitReached.text', 'Limit reached ({type}); Codex chats wait for the reset.', { type: limit.rateLimitReachedType }),
    });
  }
  if (lastCheck?.ok === false && !signedOut) {
    const why = checkText(lastCheck.code, locale);
    notes.push({
      id: 'codex-plan-check-error',
      label: tServer(locale, 'planUsage.codexPlan.lastCheck.label', 'Last check'),
      value: tServer(locale, 'planUsage.codexPlan.lastCheck.failed', 'failed'),
      text: tServer(locale, 'planUsage.codexPlan.lastCheck.text', 'The last limits check failed: {reason}', { reason: why }),
    });
  }
  if (stale) notes.push({ id: 'codex-plan-stale', text: tServer(locale, 'planUsage.codexPlan.staleNote', 'These limits are from the last reading; Check now reads them again.') });
  notes.push({ id: 'codex-plan-shared', text: tServer(locale, 'planUsage.codexPlan.sharedNote', 'Shared across all of ChatGPT and Codex.') });
  let message = null;
  if (signedOut) message = tServer(locale, 'planUsage.codexPlan.notSignedIn', 'Not signed in. Sign in in Settings → Codex.');
  else if (!meters.length) message = tServer(locale, 'planUsage.codexPlan.notRead', 'Limits not read yet.');
  else if (enabled !== true) message = tServer(locale, 'planUsage.codexPlan.switchedOff', '{provider} is switched off; the limits shown are from the last reading.', { provider: CODEX_PLAN_LABEL });
  const card = buildProviderCard({
    provider: CODEX_PLAN_PROVIDER_ID,
    label: plan ? `${CODEX_PLAN_LABEL} · ${plan}` : CODEX_PLAN_LABEL,
    status: meters.length ? STATUS_OK : STATUS_UNAVAILABLE,
    planName: plan,
    message,
    source: payload?.readSource === SOURCE_LIVE ? SOURCE_LIVE : SOURCE_WORKER,
    capturedAt: payload?.readAt || snapshot?.capturedAt || null,
    stale,
    meters,
    notes,
    links: [{ label: tServer(locale, 'planUsage.codexPlan.manageUsageLink', 'Manage usage'), url: CODEX_PLAN_USAGE_URL }],
  });
  if (!card) return null;
  return {
    ...card,
    actions: canCheck && !signedOut
      ? [{
        id: CODEX_PLAN_LIMITS_CHECK_ACTION,
        label: checking ? tServer(locale, 'planUsage.codexPlan.check.checking', 'Checking…') : tServer(locale, 'planUsage.codexPlan.check.now', 'Check now'),
        title: tServer(locale, 'planUsage.codexPlan.check.title', 'Reads the plan limits once through Codex on the relay host.'),
        busy: checking === true,
      }]
      : [],
  };
}

/**
 * The relay side of the card: stores worker updates and reads the limits
 * through the account host. `readRateLimits` is the one seam to the account
 * host (plan §2.6, `readRateLimits()` → account/rateLimits/read's answer;
 * it throws, or `status()` says `signed_out`, when nobody is signed in).
 * `status()` may carry account/read's plan as `planType` or
 * `account.planType`; the card's source line names it. codex-account.mjs
 * answers a refusal as `{ ok: false, code, message }` instead of throwing;
 * `signedInOnDisk()` is its cheap check (no Codex start).
 *
 * @param {object} deps
 * @param {{saveSnapshot: Function, readSnapshot: Function}} deps.planUsageService
 * @param {{readRateLimits: () => Promise<object>, status?: () => Promise<object>, signedInOnDisk?: () => boolean}|null} [deps.account]
 */
export function createCodexPlanUsage({
  planUsageService,
  account = null,
  now = () => Date.now(),
  timeoutMs = CODEX_PLAN_CHECK_TIMEOUT_MS,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  logger = console,
} = {}) {
  let inFlight = null;
  let lastAttemptMs = 0;
  // The signed-in account's key once a check or an account change named it:
  // a row from worker updates alone carries it.
  let knownKey = null;
  const iso = () => new Date(now()).toISOString();
  const read = () => planUsageService?.readSnapshot?.(CODEX_PLAN_PROVIDER_ID) || null;
  const canCheck = () => typeof account?.readRateLimits === 'function';
  // null when the host cannot tell without starting Codex.
  const signedIn = () => {
    if (typeof account?.signedInOnDisk !== 'function') return null;
    try { return account.signedInOnDisk() === true; } catch { return null; }
  };

  function save(payload, source, error = null) {
    planUsageService?.saveSnapshot?.(CODEX_PLAN_PROVIDER_ID, payload, { source, error, capturedAt: iso() });
  }

  /** A worker's account/rateLimits/updated: merged into the stored row; none while signed out. */
  function recordUpdate(params) {
    if (signedIn() === false) return null;
    const merged = mergeCodexPlanRateLimits(read()?.payload || null, params, { at: iso(), source: SOURCE_WORKER });
    if (!merged) return null;
    merged.accountKey ||= knownKey;
    save(merged, SOURCE_WORKER);
    return merged;
  }

  // A failed check keeps the stored limits and notes the outcome as a fixed code and text.
  function saveFailure(code) {
    const previous = read()?.payload || null;
    const payload = { version: 1, limits: previous?.limits || {}, readAt: previous?.readAt || null, readSource: previous?.readSource || null, accountPlanType: previous?.accountPlanType || null, accountKey: previous?.accountKey || null, lastCheck: { ok: false, at: iso(), code, message: checkText(code) } };
    save(payload, SOURCE_LIVE, code);
    return payload.lastCheck;
  }

  /** Drops the stored reading (a sign-out, another account); the next card open reads again. */
  function forget() {
    save({ version: 1, limits: {}, readAt: null, readSource: null, lastCheck: null, accountPlanType: null, accountKey: null }, SOURCE_LIVE);
    lastAttemptMs = 0;
    knownKey = null;
    return true;
  }

  // The cause of a failed read, by its code only: never a message, body or account.
  function logFailure(cause) {
    const code = cause?.code;
    const named = (typeof code === 'string' && /^[\w.-]{1,64}$/.test(code)) || Number.isInteger(code);
    const shown = typeof cause === 'string' ? cause : named ? code : 'no code';
    try { logger?.warn?.(`[codex-plan] limits read failed: ${shown}`); } catch {}
  }

  /**
   * The account host changed: signed out, or another account than the
   * reading's, drops it. A row from worker updates before the key was known
   * names no account, so a change of account drops it too.
   */
  async function accountChanged() {
    if (signedIn() === false) return forget();
    const row = read()?.payload || null;
    const stored = row?.accountKey || null;
    if ((!stored && !codexPreferredLimit(row)) || typeof account?.status !== 'function') return false;
    let status = null;
    try { status = await account.status(); } catch { return false; }
    if (status?.state === 'signed_out') return forget();
    const key = accountKeyOf(status);
    if (key === null) return false;
    const changed = stored ? key !== stored : knownKey !== key;
    if (changed) forget();
    knownKey = key;
    return changed;
  }

  async function runCheck() {
    lastAttemptMs = now();
    if (!canCheck()) return saveFailure('unavailable');
    if (signedIn() === false) return saveFailure('signed_out');
    try {
      let accountPlanType = null;
      let accountKey = null;
      if (typeof account.status === 'function') {
        const status = await account.status();
        if (status?.state === 'signed_out') return saveFailure('signed_out');
        if (status?.state === 'error') {
          logFailure('status error');
          return saveFailure('failed');
        }
        accountPlanType = textOrNull(status?.planType ?? status?.account?.planType);
        accountKey = accountKeyOf(status);
        // The account is named even when the read below fails.
        if (accountKey) knownKey = accountKey;
      }
      const answer = await account.readRateLimits();
      if (answer?.ok === false) {
        logFailure(answer);
        return saveFailure(isCodexSignedOutError(answer) ? 'signed_out' : 'failed');
      }
      // A whole read: nothing of the stored reading (or of another account) stays.
      const merged = mergeCodexPlanRateLimits(read()?.payload || null, answer, { at: iso(), source: SOURCE_LIVE });
      if (!merged) return saveFailure('empty');
      merged.accountPlanType = accountPlanType;
      merged.accountKey = accountKey;
      merged.lastCheck = { ok: true, at: iso(), code: null, message: null };
      save(merged, SOURCE_LIVE);
      return merged.lastCheck;
    } catch (error) {
      logFailure(error);
      return saveFailure(isCodexSignedOutError(error) ? 'signed_out' : 'failed');
    }
  }

  /** "Check now": one read; a second call while one runs joins it. */
  function check() {
    if (!inFlight) inFlight = runCheck().finally(() => { inFlight = null; });
    return inFlight;
  }

  /**
   * On a card read: a read when there is no reading or it is older than
   * 5 minutes, at most once a minute, awaited for `timeoutMs` at most.
   */
  async function refreshIfDue({ enabled = false } = {}) {
    if (!canCheck() || signedIn() === false) return false;
    if (inFlight) {
      await waitAtMost(inFlight);
      return false;
    }
    if (now() - lastAttemptMs < CODEX_PLAN_AUTO_CHECK_GAP_MS) return false;
    const payload = read()?.payload || null;
    if (!enabled && !codexPreferredLimit(payload)) return false;
    if (payload?.lastCheck?.code === 'signed_out' && !enabled && signedIn() !== true) return false;
    const readAtMs = Date.parse(String(payload?.readAt || ''));
    const due = !codexPreferredLimit(payload) || !Number.isFinite(readAtMs) || now() - readAtMs > CODEX_PLAN_STALE_MS;
    if (!due) return false;
    await waitAtMost(check());
    return true;
  }

  function waitAtMost(promise) {
    let timer = null;
    return Promise.race([
      promise,
      new Promise((resolve) => { timer = setTimeoutImpl(resolve, timeoutMs); timer?.unref?.(); }),
    ]).finally(() => clearTimeoutImpl(timer));
  }

  function buildCard({ enabled = false, hasTurns = false, locale = 'en' } = {}) {
    return buildCodexPlanCard({ enabled, hasTurns, snapshot: read(), checking: inFlight !== null, canCheck: canCheck(), signedIn: signedIn(), nowMs: now(), locale });
  }

  return { recordUpdate, check, refreshIfDue, buildCard, signedIn, forget, accountChanged, checking: () => inFlight !== null };
}

/**
 * The account seam over the provider's account host (openAICodexProvider.account()),
 * looked up per call: null when the relay holds none.
 */
const SHARED_USAGE = new WeakMap();

/**
 * One Codex plan usage per plan-usage store: the card routes and the worker
 * route share its account host, its sign-in state and the known account key.
 */
export function sharedCodexPlanUsage(deps, planUsageService) {
  if (!planUsageService) return null;
  let usage = SHARED_USAGE.get(planUsageService);
  if (!usage) {
    const account = deps?.codexPlanAccount || codexPlanAccountOf(() => deps?.openAICodexProvider?.account?.());
    usage = createCodexPlanUsage({ planUsageService, account });
    SHARED_USAGE.set(planUsageService, usage);
  }
  return usage;
}

export function codexPlanAccountOf(getAccount) {
  const host = () => {
    try { return getAccount?.() || null; } catch { return null; }
  };
  if (!host()) return null;
  return {
    status: () => host()?.status() ?? { state: 'error', message: 'Codex sign-in is unavailable on this relay.' }, // i18n-ignore: account-host answer the card never shows (it shows checkText() by code)
    readRateLimits: () => host()?.readRateLimits() ?? { ok: false, code: CODEX_PLAN_CODES.hostFailed, message: 'Codex sign-in is unavailable on this relay.' }, // i18n-ignore: account-host answer the card never shows (it shows checkText() by code)
    signedInOnDisk: () => host()?.signedInOnDisk?.() === true,
  };
}

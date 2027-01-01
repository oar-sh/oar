'use strict';

/**
 * The Check Usage card of Gemini on the Google AI plan (`gemini-plan`).
 *
 * agy reports no quota over ACP, and every agy process OAR starts runs with
 * telemetry off, so the card is built from what ACP gives (the owner's
 * decision on the usage slice, "ACP meter + click-to-check quota"):
 *  - the tokens of every turn, booked in turn_token_usage (provider
 *    gemini-plan) with OAR's estimate at Gemini API prices, never charged
 *    (gemini-plan-cost.mjs): the Tokens sections and the charts by day are
 *    added after this card like every card's (plan-usage-tokens.mjs,
 *    plan-usage-token-charts.mjs, "at API prices (estimate, unconfirmed)");
 *  - the context fill of the conversation the modal was opened from, from
 *    agy's usage_update (the worker's gemini-plan-context-usage report);
 *  - a note that the quota left is not reported while no check named it,
 *    and no percent-left meter;
 *  - a "Check quota now" action: one `agy usage --json` per click
 *    (POST /api/gemini-plan/usage/check), never automatic, shown with its
 *    time until the next click. Its tooltip and a visible hint beside it
 *    say that this call sends Google telemetry (agy has no switch for it).
 */

import { GEMINI_PLAN_LABEL, GEMINI_PLAN_PROVIDER_ID } from '../../shared/gemini-plan.mjs';
import { STATUS_OK, SOURCE_WORKER, buildProviderCard } from './plan-usage-contract.mjs';
import { formatTokenCount } from './plan-usage-tokens.mjs';
import { fmtNumberServer, tServer } from '../i18n.mjs';

export const GEMINI_PLAN_QUOTA_CHECK_ACTION = 'gemini-plan-quota-check';
export const GEMINI_PLAN_QUOTA_CHECK_ROUTE = '/api/gemini-plan/usage/check';
const quotaNote = (locale = 'en') => tServer(locale, 'planUsage.geminiPlan.quotaNote', 'Quota left is not reported over ACP; Plus has a weekly limit.');
const quotaCheckTitle = (locale = 'en') => tServer(locale, 'planUsage.geminiPlan.quotaCheck.title', 'Runs agy usage --json once on the relay host. That call sends Google telemetry: agy has no switch to keep it off.');
// Shown beside the button: the tooltip alone never shows on a phone.
const quotaCheckHint = (locale = 'en') => tServer(locale, 'planUsage.geminiPlan.quotaCheck.hint', 'Runs agy usage once; that call sends Google telemetry.');
export const GEMINI_PLAN_QUOTA_NOTE = quotaNote('en');
export const GEMINI_PLAN_QUOTA_CHECK_TITLE = quotaCheckTitle('en');
export const GEMINI_PLAN_QUOTA_CHECK_HINT = quotaCheckHint('en');

function utcMinute(iso) {
  const ms = Date.parse(String(iso || ''));
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().replace('T', ' ').slice(0, 16)} UTC` : '';
}

function percent(fraction) {
  const n = Number(fraction);
  if (!Number.isFinite(n)) return '';
  const value = Math.round(n * 1000) / 10;
  return `${Number.isInteger(value) ? value : value.toFixed(1)} %`;
}

/**
 * The context fill of a conversation from its runtime session row, when it
 * is a gemini-plan one with a reading: `{ used, size }` (size may be null).
 */
export function geminiPlanContextFillOf(runtimeSession) {
  if (!runtimeSession) return null;
  if (String(runtimeSession.provider_type || '').trim().toLowerCase() !== GEMINI_PLAN_PROVIDER_ID) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(String(runtimeSession.context_usage_json || runtimeSession.context_usage || ''));
  } catch {
    return null;
  }
  const usage = parsed?.contextUsage;
  const used = Number(usage?.totalTokens);
  if (!Number.isFinite(used) || used < 0) return null;
  const size = Number(usage?.maxTokens);
  return { used, size: Number.isFinite(size) && size > 0 ? size : null };
}

function contextNote(fill, locale = 'en') {
  if (!fill) return null;
  const value = fill.size
    ? tServer(locale, 'planUsage.geminiPlan.context.value', '{used} of {size} ({percent})', { used: formatTokenCount(fill.used, locale), size: formatTokenCount(fill.size, locale), percent: percent(fill.used / fill.size) })
    : formatTokenCount(fill.used, locale);
  return {
    id: 'gemini-plan-context',
    label: tServer(locale, 'planUsage.geminiPlan.context.label', 'Context of this chat'),
    value,
    text: tServer(locale, 'planUsage.geminiPlan.context.text', 'This chat\'s context holds {value} tokens, as agy last reported it.', { value }),
  };
}

// The quota check's own failure codes; any other is a launch refusal's.
const QUOTA_CHECK_OWN_CODES = new Set(['gemini-plan.quota_check_failed', 'gemini-plan.quota_check_timeout']);

function knownNumber(value) {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
}

// What a bucket has left: its share, else (a count-based bucket, agy 1.5.28+)
// the count, else unknown.
function bucketLeft(bucket, locale = 'en') {
  if (knownNumber(bucket?.remainingFraction)) return tServer(locale, 'planUsage.geminiPlan.quota.left', '{amount} left', { amount: percent(bucket.remainingFraction) });
  if (knownNumber(bucket?.remainingAmount)) return tServer(locale, 'planUsage.geminiPlan.quota.left', '{amount} left', { amount: fmtNumberServer(locale, Number(bucket.remainingAmount)) });
  return tServer(locale, 'planUsage.geminiPlan.quota.unknown', 'unknown');
}

function quotaNotes(quota, locale = 'en') {
  if (!quota) return [];
  const when = utcMinute(quota.checkedAt);
  if (!quota.ok) {
    const why = String(quota.message || tServer(locale, 'planUsage.geminiPlan.quota.noAnswer', 'agy usage gave no answer')).trim().slice(0, 300);
    // agy refused before it started (missing, hash, CPU, not signed in…):
    // that refusal's own code, named so the troubleshooting table finds it.
    const code = String(quota.code || '').trim();
    const named = /^gemini-plan\.[a-z_]+$/.test(code) && !QUOTA_CHECK_OWN_CODES.has(code) ? ` (${code})` : '';
    return [{
      id: 'gemini-plan-quota-error',
      label: tServer(locale, 'planUsage.geminiPlan.quota.checkLabel', 'Quota check'),
      value: tServer(locale, 'planUsage.geminiPlan.quota.failed', 'failed'),
      hint: when,
      // The reason is said once, in the note below (a remote reads both texts).
      text: when
        ? tServer(locale, 'planUsage.geminiPlan.quota.failedAt', 'The quota check at {time} failed.', { time: when })
        : tServer(locale, 'planUsage.geminiPlan.quota.failedText', 'The quota check failed.'),
    }, {
      // A fact shows label, value and time only: the reason is its own note.
      id: 'gemini-plan-quota-error-reason',
      text: `${tServer(locale, 'planUsage.geminiPlan.quota.why', 'Why: {reason}', { reason: why })}${named}`,
    }];
  }
  const buckets = Array.isArray(quota.buckets) ? quota.buckets : [];
  const notes = buckets.map((bucket) => {
    const left = bucketLeft(bucket, locale);
    const resets = utcMinute(bucket.resetAt);
    const resetsText = resets ? tServer(locale, 'planUsage.geminiPlan.quota.resets', 'resets {time}', { time: resets }) : '';
    const leftText = resetsText ? tServer(locale, 'planUsage.geminiPlan.quota.leftResets', '{left}, {resets}', { left, resets: resetsText }) : left;
    return {
      id: `gemini-plan-quota-${bucket.id}`,
      label: bucket.name || bucket.id,
      value: left,
      hint: [resetsText, when ? tServer(locale, 'planUsage.geminiPlan.quota.checked', 'checked {time}', { time: when }) : ''].filter(Boolean).join(' · '),
      text: when
        ? tServer(locale, 'planUsage.geminiPlan.quota.bucketAt', '{name}: {left} (agy usage at {time}).', { name: bucket.name || bucket.id, left: leftText, time: when })
        : tServer(locale, 'planUsage.geminiPlan.quota.bucket', '{name}: {left} (agy usage).', { name: bucket.name || bucket.id, left: leftText }),
    };
  });
  if (!buckets.length) {
    notes.push({
      id: 'gemini-plan-quota-empty',
      text: when
        ? tServer(locale, 'planUsage.geminiPlan.quota.emptyAt', 'agy usage at {time} named no quota.', { time: when })
        : tServer(locale, 'planUsage.geminiPlan.quota.empty', 'agy usage named no quota.'),
    });
  }
  if (quota.note) notes.push({ id: 'gemini-plan-quota-note', text: String(quota.note) });
  return notes;
}

const QUOTA_STALE_MS = 24 * 60 * 60 * 1000;

// A quota value is known when the last check named a bucket with a fraction
// or a count left.
function quotaKnown(quota) {
  return quota?.ok === true && Array.isArray(quota.buckets)
    && quota.buckets.some((bucket) => knownNumber(bucket?.remainingFraction) || knownNumber(bucket?.remainingAmount));
}

// The check button warns (amber) only when the quota it shows failed or went
// stale: a check older than a day, or a bucket whose reset has passed.
function quotaNeedsCheck(quota, now) {
  if (!quota) return false;
  if (quota.ok !== true) return true;
  const checked = Date.parse(String(quota.checkedAt || ''));
  if (Number.isFinite(checked) && now - checked > QUOTA_STALE_MS) return true;
  return (Array.isArray(quota.buckets) ? quota.buckets : []).some((bucket) => {
    const reset = Date.parse(String(bucket?.resetAt || ''));
    return Number.isFinite(reset) && reset <= now;
  });
}

/**
 * @param {object} opts
 * @param {boolean} opts.enabled Gemini (Google AI plan) is switched on
 * @param {boolean} [opts.hasTurns] it has booked turns (the card stays while off)
 * @param {object|null} [opts.quota] the last "Check quota now" answer (agy-usage-check.mjs)
 * @param {boolean} [opts.checking] a check runs now
 * @param {{used:number,size:number|null}|null} [opts.contextFill] the open chat's context fill
 * @param {number} [opts.now] the clock, for a stale check
 * @returns {object|null} the card, or null while the provider is off and unused
 */
export function buildGeminiPlanCard({ enabled = false, hasTurns = false, quota = null, checking = false, contextFill = null, now = Date.now(), locale = 'en' } = {}) {
  if (enabled !== true && hasTurns !== true) return null;
  const known = quotaKnown(quota);
  const card = buildProviderCard({
    provider: GEMINI_PLAN_PROVIDER_ID,
    label: GEMINI_PLAN_LABEL,
    status: STATUS_OK,
    source: SOURCE_WORKER,
    message: enabled === true ? null : tServer(locale, 'planUsage.geminiPlan.switchedOff', '{label} is switched off; the turns it ran are still counted.', { label: GEMINI_PLAN_LABEL }),
    capturedAt: quota?.checkedAt || null,
    notes: [
      contextNote(contextFill, locale),
      ...quotaNotes(quota, locale),
      known ? null : { id: 'gemini-plan-quota-not-reported', text: quotaNote(locale) },
    ].filter(Boolean),
  });
  if (!card) return null;
  return {
    ...card,
    // The header subtitle counts a known quota as a reported limit.
    ...(known ? { limitsReported: true } : {}),
    // Only on a click (plan-usage-actions.mjs): never with the card's reads.
    actions: enabled === true
      ? [{
        id: GEMINI_PLAN_QUOTA_CHECK_ACTION,
        label: checking
          ? tServer(locale, 'planUsage.geminiPlan.quotaCheck.checking', 'Checking quota…')
          : tServer(locale, 'planUsage.geminiPlan.quotaCheck.label', 'Check quota now'),
        title: quotaCheckTitle(locale),
        hint: quotaCheckHint(locale),
        busy: checking === true,
        tone: quotaNeedsCheck(quota, now) ? 'warn' : 'neutral',
      }]
      : [],
  };
}

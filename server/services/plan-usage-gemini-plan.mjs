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

export const GEMINI_PLAN_QUOTA_CHECK_ACTION = 'gemini-plan-quota-check';
export const GEMINI_PLAN_QUOTA_CHECK_ROUTE = '/api/gemini-plan/usage/check';
export const GEMINI_PLAN_QUOTA_NOTE = 'Quota left is not reported over ACP; Plus has a weekly limit.';
export const GEMINI_PLAN_QUOTA_CHECK_TITLE = 'Runs agy usage --json once on the relay host. That call sends Google telemetry: agy has no switch to keep it off.';
// Shown beside the button: the tooltip alone never shows on a phone.
export const GEMINI_PLAN_QUOTA_CHECK_HINT = 'Runs agy usage once; that call sends Google telemetry.';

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

function contextNote(fill) {
  if (!fill) return null;
  const value = fill.size
    ? `${formatTokenCount(fill.used)} of ${formatTokenCount(fill.size)} (${percent(fill.used / fill.size)})`
    : formatTokenCount(fill.used);
  return {
    id: 'gemini-plan-context',
    label: 'Context of this chat',
    value,
    text: `This chat's context holds ${value} tokens, as agy last reported it.`,
  };
}

// The quota check's own failure codes; any other is a launch refusal's.
const QUOTA_CHECK_OWN_CODES = new Set(['gemini-plan.quota_check_failed', 'gemini-plan.quota_check_timeout']);

function knownNumber(value) {
  return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
}

// What a bucket has left: its share, else (a count-based bucket, agy 1.5.28+)
// the count, else unknown.
function bucketLeft(bucket) {
  if (knownNumber(bucket?.remainingFraction)) return `${percent(bucket.remainingFraction)} left`;
  if (knownNumber(bucket?.remainingAmount)) return `${Number(bucket.remainingAmount).toLocaleString('en-US')} left`;
  return 'unknown';
}

function quotaNotes(quota) {
  if (!quota) return [];
  const when = utcMinute(quota.checkedAt);
  if (!quota.ok) {
    const why = String(quota.message || 'agy usage gave no answer').trim().slice(0, 300);
    // agy refused before it started (missing, hash, CPU, not signed in…):
    // that refusal's own code, named so the troubleshooting table finds it.
    const code = String(quota.code || '').trim();
    const named = /^gemini-plan\.[a-z_]+$/.test(code) && !QUOTA_CHECK_OWN_CODES.has(code) ? ` (${code})` : '';
    return [{
      id: 'gemini-plan-quota-error',
      label: 'Quota check',
      value: 'failed',
      hint: when,
      // The reason is said once, in the note below (a remote reads both texts).
      text: `The quota check${when ? ` at ${when}` : ''} failed.`,
    }, {
      // A fact shows label, value and time only: the reason is its own note.
      id: 'gemini-plan-quota-error-reason',
      text: `Why: ${why}${named}`,
    }];
  }
  const buckets = Array.isArray(quota.buckets) ? quota.buckets : [];
  const notes = buckets.map((bucket) => {
    const left = bucketLeft(bucket);
    const resets = utcMinute(bucket.resetAt);
    return {
      id: `gemini-plan-quota-${bucket.id}`,
      label: bucket.name || bucket.id,
      value: left,
      hint: [resets ? `resets ${resets}` : '', when ? `checked ${when}` : ''].filter(Boolean).join(' · '),
      text: `${bucket.name || bucket.id}: ${left}${resets ? `, resets ${resets}` : ''} (agy usage${when ? ` at ${when}` : ''}).`,
    };
  });
  if (!buckets.length) {
    notes.push({ id: 'gemini-plan-quota-empty', text: `agy usage${when ? ` at ${when}` : ''} named no quota.` });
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
export function buildGeminiPlanCard({ enabled = false, hasTurns = false, quota = null, checking = false, contextFill = null, now = Date.now() } = {}) {
  if (enabled !== true && hasTurns !== true) return null;
  const known = quotaKnown(quota);
  const card = buildProviderCard({
    provider: GEMINI_PLAN_PROVIDER_ID,
    label: GEMINI_PLAN_LABEL,
    status: STATUS_OK,
    source: SOURCE_WORKER,
    message: enabled === true ? null : `${GEMINI_PLAN_LABEL} is switched off; the turns it ran are still counted.`,
    capturedAt: quota?.checkedAt || null,
    notes: [
      contextNote(contextFill),
      ...quotaNotes(quota),
      known ? null : { id: 'gemini-plan-quota-not-reported', text: GEMINI_PLAN_QUOTA_NOTE },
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
        label: checking ? 'Checking quota…' : 'Check quota now',
        title: GEMINI_PLAN_QUOTA_CHECK_TITLE,
        hint: GEMINI_PLAN_QUOTA_CHECK_HINT,
        busy: checking === true,
        tone: quotaNeedsCheck(quota, now) ? 'warn' : 'neutral',
      }]
      : [],
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCardNote,
  buildChart,
  formatUtcHourRanges,
  buildMeter,
  buildProviderCard,
  buildDetailSection,
  resolveMeterMath,
  clampPercent,
  toSeverity,
} from './plan-usage-contract.mjs';
import {
  buildCopilotPlanCard,
  buildCopilotWorkerUsageSection,
  normalizeCopilotWorkerUsage,
  resolvePremiumBucketLabel,
  summarizeBillingUsageItems,
} from './plan-usage-copilot.mjs';
import {
  buildClaudePlanCard as buildClaudePlanCardAt,
  buildClaudeSessionSections,
  claudePlanUsageFromResult,
  createClaudeBehaviorScanClaims,
  CLAUDE_BEHAVIORS_EVERY_MS,
  formatClaudeMoney,
  mergeClaudePlanUsage,
  normalizeClaudeAccountUsage,
  normalizeClaudePlanUsage,
  normalizeClaudePrepaidCredits,
} from './plan-usage-claude.mjs';

// The Claude fixtures are dated August 2026; the card hides a window past
// its reset, so it is drawn at the fixtures' time unless a test names one.
const CLAUDE_CARD_NOW = new Date('2026-08-08T12:00:00.000Z');
const buildClaudePlanCard = (options = {}) => buildClaudePlanCardAt({ now: CLAUDE_CARD_NOW, ...options });
import {
  applyCursorUsageDelta,
  buildCursorPlanCard,
  classifyCursorModelPool,
  emptyCursorPoolTotals,
  normalizeCursorAllowanceSettings,
  resolveCursorBillingCycle,
} from './plan-usage-cursor.mjs';
import { BILLING_ERROR_CODES, billingErrorText, fetchPersonalBillingUsage } from './github-billing-usage.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';

// ─── contract ────────────────────────────────────────────────────────────────

test('resolveMeterMath derives the missing corner of used/allowance/remaining', () => {
  assert.deepEqual(
    resolveMeterMath({ allowance: 100, remaining: 40 }),
    { used: 60, allowance: 100, remaining: 40, utilization: 60 },
  );
  assert.deepEqual(
    resolveMeterMath({ allowance: 50, used: 10 }),
    { used: 10, allowance: 50, remaining: 40, utilization: 20 },
  );
});

test('resolveMeterMath keeps a utilization-only provider usable without inventing a denominator', () => {
  const math = resolveMeterMath({ utilization: 42.5 });
  assert.equal(math.utilization, 42.5);
  assert.equal(math.allowance, null);
  assert.equal(math.used, null);
});

test('resolveMeterMath preserves overage as negative remaining while the bar clamps', () => {
  const math = resolveMeterMath({ allowance: 100, used: 130 });
  assert.equal(math.remaining, -30);
  assert.equal(math.utilization, 100);
  assert.equal(clampPercent(130), 100);
});

test('buildMeter returns null when a bucket carries no signal at all', () => {
  assert.equal(buildMeter({ id: 'x', label: 'X' }), null);
  assert.ok(buildMeter({ id: 'x', label: 'X', unlimited: true }));
  assert.ok(buildMeter({ id: 'x', label: 'X', utilization: 0 }));
});

test('buildProviderCard drops non-https links so hrefs stay safe', () => {
  const card = buildProviderCard({
    provider: 'demo',
    label: 'Demo',
    links: [
      { label: 'ok', url: 'https://example.com' },
      { label: 'bad', url: 'javascript:alert(1)' },
      { label: 'insecure', url: 'http://example.com' },
    ],
  });
  assert.deepEqual(card.links, [{ label: 'ok', url: 'https://example.com' }]);
});

test('buildDetailSection keeps a real zero and drops empty rows', () => {
  const section = buildDetailSection({
    id: 's',
    label: 'S',
    rows: [{ label: 'Zero', value: 0 }, { label: 'Empty', value: '' }, { value: 'orphan' }],
  });
  assert.deepEqual(section.rows, [{ label: 'Zero', value: '0', hint: null }]);
});

test('a meter carries the provider’s severity word and whether its date is an expiry', () => {
  const plain = buildMeter({ id: 'm', label: 'Weekly', utilization: 10 });
  assert.equal(plain.severity, null);
  assert.equal(plain.resetKind, null);
  const flagged = buildMeter({ id: 'm', label: 'Weekly', utilization: 95, severity: ' Warning ', resetKind: 'expiry' });
  assert.equal(flagged.severity, 'warning');
  assert.equal(flagged.resetKind, 'expiry');
  assert.equal(buildMeter({ id: 'm', label: 'Weekly', utilization: 1, resetKind: 'whenever' }).resetKind, null);
});

test('toSeverity keeps a simple word and drops everything else', () => {
  assert.equal(toSeverity('normal'), 'normal');
  assert.equal(toSeverity('NEAR_LIMIT'), 'near_limit');
  assert.equal(toSeverity('<b>bad</b>'), null);
  assert.equal(toSeverity(''), null);
  assert.equal(toSeverity(null), null);
  assert.equal(toSeverity({ level: 3 }), null);
});

test('card notes keep their text and only an https link', () => {
  assert.deepEqual(
    buildCardNote({ id: 'n1', text: ' Shown elsewhere. ', link: { label: 'Open', url: 'https://example.com/usage' } }),
    { id: 'n1', text: 'Shown elsewhere.', link: { label: 'Open', url: 'https://example.com/usage' }, hours: null },
  );
  assert.equal(buildCardNote({ id: 'n2', text: 'x', link: { label: 'bad', url: 'javascript:alert(1)' } }).link, null);
  assert.equal(buildCardNote({ id: 'n3', text: 'x' }).link, null);
  assert.equal(buildCardNote({ id: '', text: 'x' }), null);
  assert.equal(buildCardNote({ id: 'n4', text: '  ' }), null);

  const card = buildProviderCard({
    provider: 'claude',
    label: 'Claude',
    notes: [{ id: 'a', text: 'kept' }, null, { id: 'b' }],
  });
  assert.deepEqual(card.notes, [{ id: 'a', text: 'kept', link: null, hours: null }]);
  assert.deepEqual(buildProviderCard({ provider: 'claude', label: 'Claude' }).notes, []);
});

test('a note that names hours of the day carries them as data, with the UTC wording the browser replaces', () => {
  assert.equal(formatUtcHourRanges([[1, 4], [6, 10]]), '01:00–04:00 and 06:00–10:00 UTC');
  assert.equal(formatUtcHourRanges([[9, 17]]), '09:00–17:00 UTC');
  assert.equal(formatUtcHourRanges([[0, 1], [2, 3], [22, 24]]), '00:00–01:00, 02:00–03:00 and 22:00–00:00 UTC');
  assert.equal(formatUtcHourRanges([]), null);
  assert.equal(formatUtcHourRanges([[4, 1]]), null);
  assert.equal(formatUtcHourRanges([[1.5, 4]]), null);
  assert.equal(formatUtcHourRanges([[1, 25]]), null);
  const note = buildCardNote({ id: 'h', text: `Busy ${formatUtcHourRanges([[1, 4]])}.`, hours: { utcRanges: [[1, 4]] } });
  assert.deepEqual(note, { id: 'h', text: 'Busy 01:00–04:00 UTC.', link: null, hours: { utcRanges: [[1, 4]], utcText: '01:00–04:00 UTC' } });
  // Ranges the text does not name, or that are not ranges, are no data.
  assert.equal(buildCardNote({ id: 'h2', text: 'No hours here.', hours: { utcRanges: [[1, 4]] } }).hours, null);
  assert.equal(buildCardNote({ id: 'h3', text: 'x', hours: { utcRanges: 'later' } }).hours, null);
});

// ─── Copilot ─────────────────────────────────────────────────────────────────

const copilotSummary = {
  plan: 'copilot_pro',
  resetDate: '2026-09-01',
  chat: { unlimited: true, remaining: null, entitlement: null, percentRemaining: null },
  premiumInteractions: { unlimited: false, remaining: 400, entitlement: 1500, percentRemaining: 26.666 },
  planQuota: { unlimited: false, remaining: 90, entitlement: 100, percentRemaining: 90 },
};

test('the Copilot card renders quota meters with a UTC-anchored reset', () => {
  const card = buildCopilotPlanCard({ summary: copilotSummary, capturedAt: '2026-08-08T00:00:00.000Z' });
  const premium = card.meters.find((meter) => meter.id === 'copilot-premium');
  assert.equal(premium.label, tEn('planUsage.copilot.creditsLabel'));
  assert.equal(premium.remaining, 400);
  assert.equal(premium.allowance, 1500);
  assert.equal(premium.utilization, 73.33);
  assert.equal(premium.resetAt, '2026-09-01T00:00:00.000Z');
  assert.equal(card.planName, 'copilot_pro');

  const chat = card.meters.find((meter) => meter.id === 'copilot-chat');
  assert.equal(chat.unlimited, true);
});

test('the premium bucket is labelled from the payload, falling back to entitlement size', () => {
  assert.deepEqual(
    resolvePremiumBucketLabel({ premiumInteractions: { unit: 'premium_requests', entitlement: 300 } }),
    { label: tEn('planUsage.copilot.premiumRequestsLabel'), unit: 'requests' },
  );
  assert.deepEqual(
    resolvePremiumBucketLabel({ premiumInteractions: { entitlement: 300 } }),
    { label: tEn('planUsage.copilot.premiumRequestsLabel'), unit: 'requests' },
  );
  assert.deepEqual(
    resolvePremiumBucketLabel({ premiumInteractions: { entitlement: 7000 } }),
    { label: tEn('planUsage.copilot.creditsLabel'), unit: 'credits' },
  );
});

test('billing items fold into product and model totals', () => {
  const summary = summarizeBillingUsageItems([
    { product: 'copilot', model: 'gpt-5', netAmount: 1.5, grossAmount: 2, discountAmount: 0.5, netQuantity: 150 },
    { product: 'copilot', model: 'claude-opus', netAmount: 3, grossAmount: 3, discountAmount: 0, netQuantity: 300 },
    { product: 'actions', netAmount: 0.25, grossAmount: 0.25, discountAmount: 0, quantity: 10 },
  ]);
  assert.equal(summary.netAmount, 4.75);
  assert.equal(summary.byModel[0].name, 'claude-opus');
  assert.equal(summary.byProduct[0].name, 'copilot');
  assert.equal(summary.byProduct[0].net, 4.5);
});

test('a billing failure degrades to quota meters plus an explanatory message', () => {
  const card = buildCopilotPlanCard({
    summary: copilotSummary,
    billing: { items: [], error: 'the token lacks billing permissions' },
  });
  assert.equal(card.status, 'partial');
  assert.ok(card.meters.length >= 2);
  assert.match(card.message, /billing permissions/);
});

// The SDK engine's per-turn ingest. The card's meters come from the
// account-level quota API and cover both engines, so everything below is
// strictly additive detail.
const workerUsagePost = {
  conversationId: 'conv-1',
  messageId: 'q-1',
  model: 'gpt-5.4-mini',
  capturedAt: '2026-08-31T00:00:00.000Z',
  usage: {
    // The premium MULTIPLIER, not money — it must never be read as spend.
    cost: 1,
    totalNanoAiu: 4_500_000,
    inputTokens: 1200,
    outputTokens: 340,
    modelCalls: 3,
    subagentModelCalls: 1,
    quotaSnapshots: { cfi_overage: 2 },
  },
  contextUsage: { currentTokens: 18_000 },
};

test('normalizeCopilotWorkerUsage keeps the fields only the worker can see', () => {
  const usage = normalizeCopilotWorkerUsage(workerUsagePost);
  assert.equal(usage.totalNanoAiu, 4_500_000);
  assert.equal(usage.cfiOverage, 2);
  assert.equal(usage.contextTokens, 18_000);
  assert.equal(usage.model, 'gpt-5.4-mini');
  assert.equal(usage.conversationId, 'conv-1');
  // `cost` is the premium multiplier, so it is deliberately not carried.
  assert.equal('cost' in usage, false);
});

test('normalizeCopilotWorkerUsage rejects payloads with no numbers in them', () => {
  assert.equal(normalizeCopilotWorkerUsage(null), null);
  assert.equal(normalizeCopilotWorkerUsage({}), null);
  assert.equal(normalizeCopilotWorkerUsage({ conversationId: 'conv-1', usage: {} }), null);
});

// Every assertion below pins its own clock: the section is aged against `now`,
// so a wall-clock default would make these tests start failing a week after
// `capturedAt` — with no code change.
const CAPTURED_AT_MS = Date.parse(workerUsagePost.capturedAt);
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

test('the worker snapshot renders as an additive detail section', () => {
  const section = buildCopilotWorkerUsageSection(
    normalizeCopilotWorkerUsage(workerUsagePost),
    { now: CAPTURED_AT_MS + 3 * HOUR_MS },
  );
  const rows = Object.fromEntries(section.rows.map((row) => [row.label, row.value]));
  // A turn costs a fraction of a credit; 2-decimal rounding would report "0".
  assert.equal(rows[tEn('planUsage.copilot.creditsLabel')], '0.004500');
  assert.equal(rows[tEn('planUsage.copilot.worker.inputTokens')], '1200');
  assert.equal(rows.Overage, '2');
  assert.match(section.note, /gpt-5\.4-mini/);
});

test('the worker section dates itself, because it is one turn and not a total', () => {
  const usage = normalizeCopilotWorkerUsage(workerUsagePost);
  const relative = (offsetMs) => buildCopilotWorkerUsageSection(usage, { now: CAPTURED_AT_MS + offsetMs }).note;

  assert.match(relative(30_000), /as of just now$/);
  assert.match(relative(5 * 60_000), /as of 5 minutes ago$/);
  assert.match(relative(HOUR_MS), /as of 1 hour ago$/);
  assert.match(relative(3 * DAY_MS), /as of 3 days ago$/);
  // Model and age share one note, so neither costs the section a second row.
  assert.equal(relative(HOUR_MS), 'Model gpt-5.4-mini · as of 1 hour ago');
});

test('a worker snapshot older than a week stops being rendered at all', () => {
  // Nothing ever clears this row — switching back to the extension engine just
  // stops writing it — so without a cutoff one turn's numbers would sit under
  // live meters forever, reading as though they were live too.
  const usage = normalizeCopilotWorkerUsage(workerUsagePost);
  assert.ok(buildCopilotWorkerUsageSection(usage, { now: CAPTURED_AT_MS + 7 * DAY_MS - 1 }));
  assert.equal(buildCopilotWorkerUsageSection(usage, { now: CAPTURED_AT_MS + 7 * DAY_MS + 1 }), null);

  const card = buildCopilotPlanCard({
    summary: copilotSummary,
    workerUsage: usage,
    now: CAPTURED_AT_MS + 8 * DAY_MS,
  });
  assert.equal(card.details.some((d) => d.id === 'copilot-sdk-last-turn'), false);
});

test('an undated worker snapshot still renders, without an age', () => {
  // The numbers are real even when the timestamp is missing or unparseable;
  // expiring them would discard good data on the strength of a bad field.
  const undated = { ...normalizeCopilotWorkerUsage(workerUsagePost), capturedAt: null };
  const section = buildCopilotWorkerUsageSection(undated, { now: CAPTURED_AT_MS + 90 * DAY_MS });
  assert.equal(section.note, 'Model gpt-5.4-mini');

  const unparseable = { ...undated, capturedAt: 'last tuesday' };
  assert.equal(
    buildCopilotWorkerUsageSection(unparseable, { now: CAPTURED_AT_MS }).note,
    'Model gpt-5.4-mini · as of last tuesday',
  );
});

test('the Copilot card gains the worker section only when a snapshot exists', () => {
  const now = CAPTURED_AT_MS + HOUR_MS;
  const withoutWorker = buildCopilotPlanCard({ summary: copilotSummary, now });
  assert.equal((withoutWorker.details || []).some((d) => d.id === 'copilot-sdk-last-turn'), false);
  assert.ok(withoutWorker.meters.length >= 2);

  const withWorker = buildCopilotPlanCard({
    summary: copilotSummary,
    workerUsage: normalizeCopilotWorkerUsage(workerUsagePost),
    now,
  });
  assert.ok(withWorker.details.some((d) => d.id === 'copilot-sdk-last-turn'));
  // The meters are untouched by the addition.
  assert.deepEqual(withWorker.meters, withoutWorker.meters);
});

test('a failed quota fetch produces an error card rather than throwing', () => {
  const card = buildCopilotPlanCard({ summary: null, error: 'GitHub token unavailable' });
  assert.equal(card.status, 'error');
  assert.equal(card.meters.length, 0);
  assert.match(card.message, /token unavailable/);
});

test('a bare percent_remaining of 0 reads as unknown, not as fully consumed', () => {
  const card = buildCopilotPlanCard({
    summary: {
      ...copilotSummary,
      premiumInteractions: { remaining: null, entitlement: null, percentRemaining: 0 },
    },
  });
  const premium = card.meters.find((meter) => meter.id === 'copilot-premium');
  assert.equal(premium, undefined);
});

test('percent_remaining of 0 with a denominator still reads as fully consumed', () => {
  const card = buildCopilotPlanCard({
    summary: {
      ...copilotSummary,
      premiumInteractions: { remaining: 0, entitlement: 1500, percentRemaining: 0 },
    },
  });
  const premium = card.meters.find((meter) => meter.id === 'copilot-premium');
  assert.equal(premium.utilization, 100);
  assert.equal(premium.remaining, 0);
});

// ─── Claude ──────────────────────────────────────────────────────────────────

const claudeUsageResponse = {
  session: {
    total_cost_usd: 1.2345,
    total_api_duration_ms: 65_000,
    total_duration_ms: 130_000,
    total_lines_added: 40,
    total_lines_removed: 7,
    model_usage: {
      'claude-opus-5': {
        inputTokens: 1000,
        outputTokens: 2000,
        cacheReadInputTokens: 500,
        cacheCreationInputTokens: 100,
        webSearchRequests: 0,
        costUSD: 1.2,
        contextWindow: 200_000,
      },
    },
  },
  subscription_type: 'max',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 32, resets_at: '2026-08-08T20:00:00.000Z' },
    seven_day: { utilization: 61.5, resets_at: '2026-08-12T00:00:00.000Z' },
    seven_day_opus: { utilization: 12, resets_at: '2026-08-12T00:00:00.000Z' },
    model_scoped: [{ display_name: 'Fable', utilization: 5, resets_at: '2026-08-12T00:00:00.000Z' }],
    // Minor units of the currency (cents), as the SDK's response schema says.
    extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1250, utilization: 25, currency: 'USD' },
  },
  behaviors: {
    day: {
      request_count: 120,
      session_count: 4,
      behaviors: [{ key: 'long_context', pct: 40, count: 48 }],
      agents: [{ name: 'explore', pct: 22 }],
      skills: [],
      plugins: [],
      mcp_servers: [],
    },
  },
};

test('the Claude card exposes every reported limit window plus extra-usage credits', () => {
  const usage = normalizeClaudePlanUsage(claudeUsageResponse);
  const card = buildClaudePlanCard({ usage, capturedAt: '2026-08-08T12:00:00.000Z' });
  const ids = card.meters.map((meter) => meter.id);
  assert.deepEqual(ids, [
    'claude-five_hour',
    'claude-seven_day',
    'claude-seven_day_opus',
    'claude-model_scoped:fable',
    'claude-extra-usage',
  ]);
  const weekly = card.meters.find((meter) => meter.id === 'claude-seven_day');
  assert.equal(weekly.utilization, 61.5);
  assert.equal(weekly.resetAt, '2026-08-12T00:00:00.000Z');
  const extra = card.meters.find((meter) => meter.id === 'claude-extra-usage');
  assert.equal(extra.used, 12.5);
  assert.equal(extra.allowance, 50);
  assert.equal(card.planName, 'Max');
});

test('Claude behaviour attribution is shown but labelled as a local approximation', () => {
  const usage = normalizeClaudePlanUsage(claudeUsageResponse);
  const card = buildClaudePlanCard({ usage });
  const behaviours = card.details.find((section) => section.id === 'claude-behaviors-day');
  assert.ok(behaviours);
  assert.match(behaviours.note, /local transcripts/i);
  assert.ok(card.details.some((section) => section.id === 'claude-agents-day'));
});

test('an API-key Claude session reports session cost with no plan meters', () => {
  const usage = normalizeClaudePlanUsage({
    session: { total_cost_usd: 0.5, model_usage: {} },
    subscription_type: null,
    rate_limits_available: false,
    rate_limits: null,
  });
  const card = buildClaudePlanCard({ usage });
  assert.equal(card.meters.length, 0);
  assert.equal(card.status, 'partial');
  assert.match(card.message, /API key or third-party provider/);
});

test('the stable result fields provide a fallback when the experimental call is unavailable', () => {
  const usage = claudePlanUsageFromResult({
    modelUsage: { 'claude-sonnet-5': { inputTokens: 10, outputTokens: 20, costUSD: 0.01 } },
    totalCostUsd: 0.01,
  });
  assert.ok(usage);
  const card = buildClaudePlanCard({ usage });
  assert.ok(card.details.some((section) => section.id === 'claude-models'));
  assert.equal(claudePlanUsageFromResult({}), null);
});

test('normalizeClaudePlanUsage rejects unusable payloads and tolerates partial ones', () => {
  assert.equal(normalizeClaudePlanUsage(null), null);
  assert.equal(normalizeClaudePlanUsage({}), null);
  const partial = normalizeClaudePlanUsage({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 5 } } });
  assert.equal(partial.windows.length, 1);
  assert.equal(partial.windows[0].resetsAt, null);
});

// ─── A report that cannot read every plan window ─────────────────────────────

const MERGE_NOW = new Date('2026-08-08T13:00:00.000Z');
const EARLIER = '2026-08-08T12:00:00.000Z';

function fullClaudeSnapshot() {
  return mergeClaudePlanUsage(null, normalizeClaudePlanUsage(claudeUsageResponse), { now: new Date(EARLIER) });
}

test('a turn whose usage read failed keeps the plan bars of the turn before', () => {
  const previous = fullClaudeSnapshot();
  const fallback = claudePlanUsageFromResult({
    modelUsage: { 'claude-opus-5': { inputTokens: 7, outputTokens: 8, costUSD: 0.4 } },
    totalCostUsd: 0.4,
  });
  const merged = mergeClaudePlanUsage(previous, fallback, { now: MERGE_NOW, previousCapturedAt: EARLIER });
  assert.deepEqual(merged.windows.map((window) => window.id), ['five_hour', 'seven_day', 'seven_day_opus', 'model_scoped:fable']);
  assert.ok(merged.windows.every((window) => window.readAt === EARLIER));
  assert.equal(merged.windowsCarried, 4);
  assert.equal(merged.session.totalCostUsd, 0.4);
  assert.equal(merged.subscriptionType, 'max');
  assert.equal(merged.extraUsage.usedCredits, 1250);

  const card = buildClaudePlanCard({ usage: merged, stale: true, now: MERGE_NOW });
  assert.equal(card.status, 'ok');
  assert.equal(card.message, null);
  assert.ok(card.meters.some((meter) => meter.id === 'claude-model_scoped:fable'));
  assert.ok(card.notes.some((note) => note.id === 'claude-windows-carried'));
});

test('an answer without model_scoped keeps the Fable bar; a listed empty array drops it', () => {
  const previous = fullClaudeSnapshot();
  const { model_scoped: _dropped, ...limitsWithoutScoped } = claudeUsageResponse.rate_limits;
  const cachedAnswer = normalizeClaudePlanUsage({
    ...claudeUsageResponse,
    rate_limits: { ...limitsWithoutScoped, seven_day: { utilization: 70, resets_at: '2026-08-12T00:00:00.000Z' } },
  });
  const kept = mergeClaudePlanUsage(previous, cachedAnswer, { now: MERGE_NOW, previousCapturedAt: EARLIER });
  assert.deepEqual(kept.windows.map((window) => window.id), ['five_hour', 'seven_day', 'seven_day_opus', 'model_scoped:fable']);
  assert.equal(kept.windows.find((window) => window.id === 'seven_day').utilization, 70);
  assert.equal(kept.windows.find((window) => window.id === 'seven_day').readAt, MERGE_NOW.toISOString());
  assert.equal(kept.windows.find((window) => window.id === 'model_scoped:fable').readAt, EARLIER);
  assert.equal(kept.windowsCarried, 1);

  const fullAnswer = normalizeClaudePlanUsage({
    ...claudeUsageResponse,
    rate_limits: { ...limitsWithoutScoped, model_scoped: [] },
  });
  const replaced = mergeClaudePlanUsage(kept, fullAnswer, { now: MERGE_NOW });
  assert.ok(!replaced.windows.some((window) => window.id === 'model_scoped:fable'));
  assert.equal(replaced.windowsCarried, undefined);
});

test('a kept window that has reset is dropped instead of shown with its old figure', () => {
  const previous = fullClaudeSnapshot();
  const fallback = claudePlanUsageFromResult({ totalCostUsd: 0.1 });
  const afterFiveHourReset = new Date('2026-08-08T21:00:00.000Z');
  const merged = mergeClaudePlanUsage(previous, fallback, { now: afterFiveHourReset, previousCapturedAt: EARLIER });
  assert.deepEqual(merged.windows.map((window) => window.id), ['seven_day', 'seven_day_opus', 'model_scoped:fable']);
  const afterWeek = mergeClaudePlanUsage(previous, fallback, { now: new Date('2026-08-13T00:00:00.000Z') });
  assert.deepEqual(afterWeek.windows, []);
  assert.equal(afterWeek.windowsCarried, undefined);
});

test('a report without behaviors keeps the stored ones; a new scan replaces them', () => {
  const previous = fullClaudeSnapshot();
  const { behaviors: _scan, ...withoutScan } = claudeUsageResponse;
  const halfHourLater = new Date('2026-08-08T12:30:00.000Z');
  const kept = mergeClaudePlanUsage(previous, normalizeClaudePlanUsage(withoutScan), { now: halfHourLater });
  assert.deepEqual(kept.behaviors, previous.behaviors);
  assert.equal(kept.behaviorsAt, EARLIER);
  const rescanned = normalizeClaudePlanUsage({
    ...claudeUsageResponse,
    behaviors: { day: { request_count: 2, session_count: 1, behaviors: [], agents: [], skills: [], plugins: [], mcp_servers: [] } },
  });
  assert.equal(mergeClaudePlanUsage(previous, rescanned, { now: MERGE_NOW }).behaviors.day.requestCount, 2);
});

test('an answer that says the login has no plan limits replaces the bars', () => {
  const previous = fullClaudeSnapshot();
  const noPlan = normalizeClaudePlanUsage({
    session: { total_cost_usd: 0.2, model_usage: {} },
    subscription_type: null,
    rate_limits_available: false,
    rate_limits: null,
  });
  const merged = mergeClaudePlanUsage(previous, noPlan, { now: MERGE_NOW, previousCapturedAt: EARLIER });
  assert.deepEqual(merged.windows, []);
  assert.equal(merged.windowsCarried, undefined);
  assert.equal(merged.rateLimitsAvailable, false);
  assert.equal(merged.subscriptionType, null);
  assert.equal(merged.behaviors, null, 'another login keeps no scan of the plan login');
  const card = buildClaudePlanCard({ usage: merged, now: MERGE_NOW });
  assert.equal(card.status, 'partial');
  assert.equal(card.meters.length, 0);
  assert.match(card.message, /API key or third-party provider/);
});

test('a plan login without the profile scope replaces the bars too', () => {
  const previous = fullClaudeSnapshot();
  const noScope = normalizeClaudePlanUsage({
    session: { total_cost_usd: 0.2, model_usage: {} },
    subscription_type: 'max',
    rate_limits_available: false,
    rate_limits: null,
  });
  const merged = mergeClaudePlanUsage(previous, noScope, { now: MERGE_NOW, previousCapturedAt: EARLIER });
  assert.deepEqual(merged.windows, []);
  assert.equal(merged.rateLimitsAvailable, false);
  const card = buildClaudePlanCard({ usage: merged, now: MERGE_NOW });
  assert.match(card.message, /does not grant access to the plan limits/);
});

test('another subscription type takes its own bars only', () => {
  const previous = fullClaudeSnapshot();
  const otherAccount = normalizeClaudePlanUsage({
    session: { total_cost_usd: 0.2, model_usage: {} },
    subscription_type: 'pro',
    rate_limits_available: true,
    rate_limits: { five_hour: { utilization: 3, resets_at: '2026-08-08T17:00:00.000Z' } },
  });
  const merged = mergeClaudePlanUsage(previous, otherAccount, { now: MERGE_NOW, previousCapturedAt: EARLIER });
  assert.deepEqual(merged.windows.map((window) => [window.id, window.utilization]), [['five_hour', 3]]);
  assert.equal(merged.subscriptionType, 'pro');
  assert.equal(merged.windowsCarried, undefined);
  assert.equal(merged.extraUsage, null);
  assert.equal(merged.behaviors, null);
});

test('a window without a known reset is never kept', () => {
  const previous = mergeClaudePlanUsage(null, normalizeClaudePlanUsage({
    subscription_type: 'max',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 40, resets_at: null },
      seven_day: { utilization: 20, resets_at: '2026-08-12T00:00:00.000Z' },
    },
  }), { now: new Date(EARLIER) });
  const merged = mergeClaudePlanUsage(previous, claudePlanUsageFromResult({ totalCostUsd: 0.1 }), { now: MERGE_NOW });
  assert.deepEqual(merged.windows.map((window) => window.id), ['seven_day']);
});

test('kept behaviors go after an hour, and with a new subscription type', () => {
  const previous = fullClaudeSnapshot();
  const fallback = claudePlanUsageFromResult({ totalCostUsd: 0.1 });
  const atFiftyNine = new Date(Date.parse(EARLIER) + 59 * 60_000);
  assert.ok(mergeClaudePlanUsage(previous, fallback, { now: atFiftyNine }).behaviors, 'still kept just under an hour');
  assert.equal(mergeClaudePlanUsage(previous, fallback, { now: MERGE_NOW }).behaviors, null, 'an hour after the scan');
  const team = normalizeClaudePlanUsage({ subscription_type: 'team', rate_limits_available: true, rate_limits: null });
  assert.equal(mergeClaudePlanUsage(previous, team, { now: atFiftyNine }).behaviors, null);
});

test('the card hides a bar whose window has reset, and the note names the age of a kept bar', () => {
  const previous = fullClaudeSnapshot();
  const merged = mergeClaudePlanUsage(previous, claudePlanUsageFromResult({ totalCostUsd: 0.1 }), {
    now: MERGE_NOW,
    previousCapturedAt: EARLIER,
  });
  const beforeReset = buildClaudePlanCard({ usage: merged, stale: true, now: new Date('2026-08-08T19:59:00.000Z') });
  assert.ok(beforeReset.meters.some((meter) => meter.id === 'claude-five_hour'));
  const note = beforeReset.notes.find((entry) => entry.id === 'claude-windows-carried');
  assert.match(note.text, /4 bars are from turns up to 7 h 59 min ago/);

  // 25 s after the 5 h window reset, no report has come in yet.
  const afterReset = buildClaudePlanCard({ usage: merged, stale: true, now: new Date('2026-08-08T20:00:25.000Z') });
  assert.ok(!afterReset.meters.some((meter) => meter.id === 'claude-five_hour'));
  assert.ok(afterReset.meters.some((meter) => meter.id === 'claude-seven_day'));
  assert.match(afterReset.notes.find((entry) => entry.id === 'claude-windows-carried').text, /3 bars/);
});

test('the transcript scan is handed to one worker at a time, relay-wide', () => {
  let clock = Date.parse(EARLIER);
  const claims = createClaudeBehaviorScanClaims({ now: () => clock });
  const plan = { subscriptionType: 'max', rateLimitsAvailable: true, behaviors: null };
  assert.equal(claims.due('claude', plan), true, 'the first worker gets the scan');
  assert.equal(claims.due('claude', plan), false, 'a second worker posting at once does not');

  const scanned = { ...plan, behaviors: { day: {} }, behaviorsAt: new Date(clock).toISOString() };
  assert.equal(claims.due('claude', scanned, { reportedBehaviors: true }), false, 'a fresh scan is stored');
  clock += CLAUDE_BEHAVIORS_EVERY_MS - 1;
  assert.equal(claims.due('claude', scanned), false);
  clock += 1;
  assert.equal(claims.due('claude', scanned), true, 'half an hour after the scan');

  assert.equal(claims.due('claude', { subscriptionType: null, rateLimitsAvailable: false }), false, 'no scan for a login without a plan');
});

test('a scan that failed or found nothing is not handed out again within half an hour', () => {
  let clock = Date.parse(EARLIER);
  const claims = createClaudeBehaviorScanClaims({ now: () => clock });
  const plan = { subscriptionType: 'max', rateLimitsAvailable: true, behaviors: null };
  assert.equal(claims.due('claude', plan), true);
  // The scan timed out, or answered without behaviors: no report frees the claim.
  for (const minutes of [5, 10, 29]) {
    clock = Date.parse(EARLIER) + minutes * 60_000;
    assert.equal(claims.due('claude', plan), false, `not again after ${minutes} min`);
  }
  clock = Date.parse(EARLIER) + CLAUDE_BEHAVIORS_EVERY_MS;
  assert.equal(claims.due('claude', plan), true, 'the claim lapses after half an hour');
});

test('the Claude card names why plan limits are missing', () => {
  const unknown = buildClaudePlanCard({ usage: claudePlanUsageFromResult({ totalCostUsd: 0.1 }) });
  assert.match(unknown.message, /could not read the plan limits/);
  assert.doesNotMatch(unknown.message, /API key/);
  const noScope = buildClaudePlanCard({
    usage: normalizeClaudePlanUsage({
      session: { total_cost_usd: 0.1, model_usage: {} },
      subscription_type: 'max',
      rate_limits_available: false,
      rate_limits: null,
    }),
  });
  assert.match(noScope.message, /does not grant access to the plan limits/);
});

test('a Claude session with no captured usage explains that no hidden turn is run', () => {
  const card = buildClaudePlanCard({ usage: null });
  assert.equal(card.status, 'unavailable');
  assert.match(card.message, /never from a hidden extra turn/);
});

test('extra-usage amounts are minor units and show as dollars', () => {
  const usage = normalizeClaudePlanUsage({
    rate_limits_available: true,
    rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 8000, used_credits: 250, utilization: null, currency: 'USD' } },
  });
  const extra = buildClaudePlanCard({ usage }).meters.find((meter) => meter.id === 'claude-extra-usage');
  assert.equal(extra.unit, 'usd');
  assert.equal(extra.used, 2.5);
  assert.equal(extra.allowance, 80);
  assert.equal(extra.utilization, 3.13);
});

// ─── Claude: live account usage ──────────────────────────────────────────────

// The body of the account usage endpoint, with invented readings. Buckets the
// account does not have arrive as null.
function accountUsageBody(overrides = {}) {
  return {
    five_hour: { utilization: 7, resets_at: '2026-10-02T15:00:00Z', limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null },
    seven_day: { utilization: 44, resets_at: '2026-10-06T09:00:00Z', limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null },
    seven_day_oauth_apps: null,
    seven_day_opus: null,
    seven_day_sonnet: null,
    extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null, decimal_places: null },
    limits: [
      { kind: 'session', group: 'session', percent: 7, severity: 'normal', resets_at: '2026-10-02T15:00:00Z', scope: null, is_active: false },
      { kind: 'weekly_all', group: 'weekly', percent: 44, severity: 'warning', resets_at: '2026-10-06T09:00:00Z', scope: null, is_active: true },
      {
        kind: 'weekly_scoped', group: 'weekly', percent: 21, severity: 'normal', resets_at: '2026-10-06T09:00:00Z',
        scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: false,
      },
    ],
    spend: { used: { amount_minor: 0, currency: 'USD', exponent: 2 }, limit: null, percent: 0, enabled: false, balance: null },
    seven_day_breakdown: {
      as_of: '2026-10-02T10:00:00Z',
      window_started_at: '2026-09-29T09:00:00Z',
      rows: [
        { key: 'claude_code', display_name: 'Claude Code', percent: 82.5 },
        { key: 'chat', display_name: 'Chats', percent: 17.5 },
        { key: 'cowork', display_name: 'Cowork', percent: 0 },
        { key: 'other', percent: 0 },
      ],
    },
    ...overrides,
  };
}

function liveAccount(overrides = {}) {
  return { usage: accountUsageBody(), prepaid: null, offer: null, fetchedAt: '2026-10-02T10:00:30.000Z', error: null, ...overrides };
}

test('live account usage normalizes to windows with severity, the scoped weekly window and the breakdown', () => {
  const live = normalizeClaudeAccountUsage(accountUsageBody());
  assert.deepEqual(live.windows, [
    { id: 'five_hour', label: tEn('planUsage.claude.window.fiveHour'), emphasis: 'primary', utilization: 7, resetsAt: '2026-10-02T15:00:00.000Z', severity: 'normal' },
    { id: 'seven_day', label: tEn('planUsage.claude.window.sevenDay'), emphasis: 'primary', utilization: 44, resetsAt: '2026-10-06T09:00:00.000Z', severity: 'warning' },
    { id: 'model_scoped:fable', label: 'Weekly Fable', emphasis: 'secondary', utilization: 21, resetsAt: '2026-10-06T09:00:00.000Z', severity: 'normal' },
  ]);
  assert.deepEqual(live.breakdown, [
    { name: 'Claude Code', percent: 82.5 },
    { name: 'Chats', percent: 17.5 },
    { name: 'Cowork', percent: 0 },
    { name: 'other', percent: 0 },
  ]);
  assert.equal(live.extraUsage.isEnabled, false);
});

test('a scoped weekly limit that already has its window only adds the severity', () => {
  const live = normalizeClaudeAccountUsage(accountUsageBody({
    seven_day_sonnet: { utilization: 30, resets_at: '2026-10-06T09:00:00Z' },
    limits: [
      { kind: 'weekly_scoped', percent: 31, severity: 'critical', resets_at: '2026-10-06T09:00:00Z', scope: { model: { display_name: 'Sonnet' } } },
      { kind: 'weekly_scoped', percent: 5, severity: 'normal', resets_at: null, scope: { model: null, surface: { display_name: 'Cowork' } } },
      { kind: 'weekly_scoped', percent: 9, severity: 'normal', scope: null },
      { kind: 'something_new', percent: 50, severity: 'normal' },
      null,
    ],
  }));
  assert.deepEqual(live.windows.map((window) => [window.id, window.utilization, window.severity]), [
    ['five_hour', 7, null],
    ['seven_day', 44, null],
    ['seven_day_sonnet', 30, 'critical'],
    ['model_scoped:cowork', 5, 'normal'],
  ]);
});

test('normalizeClaudeAccountUsage rejects bodies with nothing usable', () => {
  assert.equal(normalizeClaudeAccountUsage(null), null);
  assert.equal(normalizeClaudeAccountUsage([]), null);
  assert.equal(normalizeClaudeAccountUsage({ five_hour: null, limits: [], member_dashboard_available: false }), null);
});

test('with live account usage the Claude card is live, and the snapshot only supplies the session details', () => {
  const snapshot = normalizeClaudePlanUsage(claudeUsageResponse);
  const card = buildClaudePlanCard({
    usage: snapshot,
    capturedAt: '2026-10-01T08:00:00.000Z',
    stale: true,
    account: liveAccount(),
  });
  assert.equal(card.status, 'ok');
  assert.equal(card.source, 'live');
  assert.equal(card.stale, false);
  assert.equal(card.capturedAt, '2026-10-02T10:00:30.000Z');
  assert.equal(card.planName, 'Max');
  // The snapshot's windows (opus, its own extra usage) are gone: the live body has none.
  assert.deepEqual(card.meters.map((meter) => [meter.id, meter.label, meter.utilization, meter.severity]), [
    ['claude-five_hour', tEn('planUsage.claude.window.fiveHour'), 7, 'normal'],
    ['claude-seven_day', tEn('planUsage.claude.window.sevenDay'), 44, 'warning'],
    ['claude-model_scoped:fable', 'Weekly Fable', 21, 'normal'],
  ]);
  assert.equal(card.meters[1].resetAt, '2026-10-06T09:00:00.000Z');
  assert.equal(card.meters[2].emphasis, 'secondary');
  assert.deepEqual(card.details.map((section) => section.id), [
    'claude-week-by-product',
    'claude-session',
    'claude-models',
    'claude-behaviors-day',
    'claude-agents-day',
  ]);
  const byProduct = card.details[0];
  assert.equal(byProduct.label, tEn('planUsage.claude.byProduct.label'));
  assert.deepEqual(byProduct.rows, [
    { label: 'Claude Code', value: '82.5%', hint: null },
    { label: 'Chats', value: '17.5%', hint: null },
    { label: 'Cowork', value: '0%', hint: null },
    { label: 'other', value: '0%', hint: null },
  ]);
  assert.deepEqual(card.notes, [{
    id: 'claude-limit-resets',
    text: tEn('planUsage.claude.limitResetsNote'),
    link: { label: tEn('planUsage.claude.openUsagePage'), url: 'https://claude.ai/settings/usage' },
    hours: null,
  }]);
});

test('live account usage makes a card without any SDK snapshot', () => {
  const card = buildClaudePlanCard({ usage: null, account: liveAccount() });
  assert.equal(card.status, 'ok');
  assert.equal(card.source, 'live');
  assert.equal(card.planName, null);
  assert.equal(card.meters.length, 3);
  assert.deepEqual(card.details.map((section) => section.id), ['claude-week-by-product']);
});

test('a non-zero prepaid balance gets a credits row, a zero one does not', () => {
  const withBalance = buildClaudePlanCard({ account: liveAccount({ prepaid: { amount: 1875, currency: 'USD' } }) });
  const credits = withBalance.details.find((section) => section.id === 'claude-credits');
  assert.deepEqual(credits.rows, [{ label: tEn('planUsage.claude.credits.prepaid'), value: '$18.75', hint: tEn('planUsage.claude.credits.prepaidHint'), money: true }]);

  const euro = buildClaudePlanCard({ account: liveAccount({ prepaid: { amount: 500, currency: 'eur' } }) });
  assert.equal(euro.details.find((section) => section.id === 'claude-credits').rows[0].value, '5.00 EUR');

  for (const prepaid of [{ amount: 0, currency: 'USD' }, { currency: 'USD' }, null, 'nope']) {
    const card = buildClaudePlanCard({ account: liveAccount({ prepaid }) });
    assert.equal(card.details.some((section) => section.id === 'claude-credits'), false);
  }
  assert.deepEqual(normalizeClaudePrepaidCredits({ amount: 1875, currency: 'USD' }), { amount: 18.75, currency: 'USD' });
  assert.equal(formatClaudeMoney(3), '$3.00');
  assert.equal(formatClaudeMoney(null), null);
});

test('the account endpoint names the exponent of the extra-usage amounts', () => {
  // A zero-decimal currency is not divided.
  const usage = accountUsageBody({
    extra_usage: { is_enabled: true, monthly_limit: 9000, used_credits: 450, utilization: 5, currency: 'JPY', decimal_places: 0 },
  });
  const meter = buildClaudePlanCard({ account: liveAccount({ usage }) }).meters.find((entry) => entry.id === 'claude-extra-usage');
  assert.equal(meter.unit, 'credits');
  assert.equal(meter.used, 450);
  assert.equal(meter.allowance, 9000);
});

test('a failed live read falls back to the snapshot and says why', () => {
  const snapshot = normalizeClaudePlanUsage(claudeUsageResponse);
  const card = buildClaudePlanCard({
    usage: snapshot,
    capturedAt: '2026-10-01T08:00:00.000Z',
    stale: true,
    account: { usage: null, prepaid: null, offer: null, fetchedAt: '2026-10-02T10:00:30.000Z', error: 'The Claude login has expired.' },
  });
  assert.equal(card.source, 'cache');
  assert.equal(card.stale, true);
  assert.equal(card.capturedAt, '2026-10-01T08:00:00.000Z');
  assert.equal(card.meters[0].id, 'claude-five_hour');
  assert.equal(card.meters[0].utilization, 32);
  assert.equal(card.notes.length, 1);
  assert.equal(card.notes[0].id, 'claude-live-unavailable');
  assert.match(card.notes[0].text, /The Claude login has expired\./);
  assert.equal(card.notes[0].link, null);

  // No live read at all (Claude Cloud is off): the card is what it always was.
  const plain = buildClaudePlanCard({ usage: snapshot, stale: true, account: null });
  assert.deepEqual(plain.notes, []);
  assert.equal(plain.source, 'cache');
});

test('a live body without a single window leaves the snapshot in place', () => {
  const snapshot = normalizeClaudePlanUsage(claudeUsageResponse);
  const card = buildClaudePlanCard({
    usage: snapshot,
    stale: true,
    account: liveAccount({ usage: { five_hour: null, seven_day: null, limits: [] } }),
  });
  assert.equal(card.source, 'cache');
  assert.equal(card.meters[0].utilization, 32);
  const none = buildClaudePlanCard({ usage: null, account: liveAccount({ usage: { five_hour: null } }) });
  assert.equal(none.status, 'unavailable');
});

test('a disabled Claude provider stays not configured whatever the account says', () => {
  const card = buildClaudePlanCard({ configured: false, account: liveAccount() });
  assert.equal(card.status, 'not-configured');
  assert.equal(card.meters.length, 0);
});

test('the session sections can be issued under another id and wording', () => {
  const session = claudePlanUsageFromResult({
    modelUsage: { 'claude-sonnet-5': { inputTokens: 1200, outputTokens: 300, costUSD: 0.04 } },
    totalCostUsd: 0.04,
  }).session;
  const sections = buildClaudeSessionSections(session, {
    idPrefix: 'sample', sessionLabel: 'Totals', modelsLabel: 'Models', costLabel: 'Cost', costHint: 'as reported',
  });
  assert.deepEqual(sections.map((section) => [section.id, section.label]), [['sample-session', 'Totals'], ['sample-models', 'Models']]);
  assert.deepEqual(sections[0].rows, [{
    label: 'Cost', value: '$0.04', hint: 'as reported', tokens: { value: '1.5k tokens', hint: tEn('planUsage.claude.session.tokensHint') },
  }]);
  assert.deepEqual(buildClaudeSessionSections(null), []);
});

// ─── Cursor ──────────────────────────────────────────────────────────────────

test('model pools are classified best effort, with router models left unattributed', () => {
  assert.equal(classifyCursorModelPool('composer-2.5'), 'cursor');
  assert.equal(classifyCursorModelPool('cursor-grok-4.5'), 'cursor');
  assert.equal(classifyCursorModelPool('claude-opus-5'), 'other');
  assert.equal(classifyCursorModelPool('gpt-5.6-sol'), 'other');
  assert.equal(classifyCursorModelPool('auto'), 'unclassified');
  assert.equal(classifyCursorModelPool(''), 'unclassified');
  assert.equal(classifyCursorModelPool('something-new'), 'unclassified');
});

test('every model Cursor currently offers lands in a pool, and "default" stays unattributed', () => {
  // Sampled from a live discovered model list. An unrecognized id is not a bug
  // — it surfaces under Unclassified instead of being charged to the wrong
  // pool — but a family the relay routinely runs should be classified.
  const expected = {
    cursor: ['composer-2.5', 'composer-2', 'grok-4.5'],
    other: [
      'claude-opus-5', 'claude-fable-5', 'claude-haiku-4-5', 'gpt-5.6-sol', 'gpt-5.3-codex',
      'gemini-3.1-pro', 'kimi-k3', 'glm-5.2',
    ],
    // Router aliases bill to whichever pool served the request, which the SDK
    // never discloses.
    unclassified: ['default', 'auto'],
  };
  for (const [pool, models] of Object.entries(expected)) {
    for (const model of models) {
      assert.equal(classifyCursorModelPool(model), pool, `${model} should classify as ${pool}`);
    }
  }
});

test('the billing cycle follows the configured reset day', () => {
  const cycle = resolveCursorBillingCycle({ resetDay: 15, now: new Date('2026-08-20T10:00:00.000Z') });
  assert.equal(cycle.key, '2026-08-15');
  assert.equal(cycle.endsAt, '2026-09-15T00:00:00.000Z');

  const beforeAnchor = resolveCursorBillingCycle({ resetDay: 15, now: new Date('2026-08-02T10:00:00.000Z') });
  assert.equal(beforeAnchor.key, '2026-07-15');
});

test('a reset day past the end of a short month clamps to its last day', () => {
  const cycle = resolveCursorBillingCycle({ resetDay: 31, now: new Date('2026-02-15T00:00:00.000Z') });
  assert.equal(cycle.key, '2026-01-31');
  assert.equal(cycle.endsAt, '2026-02-28T00:00:00.000Z');
});

test('a cumulative report is diffed against the checkpoint', () => {
  const first = applyCursorUsageDelta({
    checkpoint: null,
    report: { agentId: 'a1', agentCreated: true, model: 'composer-2.5', rawCostCents: 120, chargedCents: 0, totalTokens: 900 },
  });
  assert.equal(first.delta.rawCostCents, 120);
  assert.equal(first.pool, 'cursor');
  assert.equal(first.changed, true);

  const second = applyCursorUsageDelta({
    checkpoint: first.checkpoint,
    report: { agentId: 'a1', agentCreated: true, model: 'claude-opus-5', rawCostCents: 200, chargedCents: 30, totalTokens: 1500 },
  });
  assert.equal(second.delta.rawCostCents, 80);
  assert.equal(second.delta.totalTokens, 600);
  assert.equal(second.pool, 'other');
});

test('a backend restatement re-baselines without counting spend twice', () => {
  const restated = applyCursorUsageDelta({
    checkpoint: { agentId: 'a1', agentCreated: true, rawCostCents: 500, totalTokens: 1000 },
    report: { agentId: 'a1', agentCreated: true, model: 'composer-2.5', rawCostCents: 450, totalTokens: 900 },
  });
  assert.equal(restated.delta.rawCostCents, 0);
  assert.equal(restated.restated, true);
  // High-water mark: the baseline must not drop, or the recovery back to 500
  // would be booked as fresh spend.
  assert.equal(restated.checkpoint.rawCostCents, 500);
  assert.equal(restated.changed, false);
});

test('recovering after a restatement books nothing until the previous peak is passed', () => {
  let checkpoint = null;
  const observe = (rawCostCents) => {
    const applied = applyCursorUsageDelta({
      checkpoint,
      report: { agentId: 'a1', agentCreated: true, model: 'composer-2.5', rawCostCents },
    });
    checkpoint = applied.checkpoint;
    return applied.delta.rawCostCents;
  };
  // A dip and recovery must total exactly the real spend, not 550.
  assert.equal(observe(500), 500);
  assert.equal(observe(450), 0);
  assert.equal(observe(500), 0);
  assert.equal(observe(560), 60);
});

test('out-of-order reports from concurrent turns do not inflate the total', () => {
  let checkpoint = null;
  const observe = (rawCostCents) => {
    const applied = applyCursorUsageDelta({
      checkpoint,
      report: { agentId: 'a1', agentCreated: true, model: 'composer-2.5', rawCostCents },
    });
    checkpoint = applied.checkpoint;
    return applied.delta.rawCostCents;
  };
  const total = observe(100) + observe(300) + observe(200) + observe(300);
  assert.equal(total, 300);
});

test('cost that lags behind a run is picked up whole on the next report', () => {
  const noCost = applyCursorUsageDelta({
    checkpoint: null,
    report: { agentId: 'a1', agentCreated: true, model: 'composer-2.5', rawCostCents: null, totalTokens: 400 },
  });
  assert.equal(noCost.delta.rawCostCents, 0);
  assert.equal(noCost.checkpoint.rawCostCents, null);

  const withCost = applyCursorUsageDelta({
    checkpoint: noCost.checkpoint,
    report: { agentId: 'a1', agentCreated: true, model: 'composer-2.5', rawCostCents: 75, totalTokens: 400 },
  });
  assert.equal(withCost.delta.rawCostCents, 75);
});

test('applyCursorUsageDelta rejects reports with no agent or no metrics', () => {
  assert.equal(applyCursorUsageDelta({ report: { model: 'composer-2.5' } }), null);
  assert.equal(applyCursorUsageDelta({ report: { agentId: 'a1' } }), null);
});

test('the Cursor card measures raw cost against the manual allowance and links to Spending', () => {
  const totals = emptyCursorPoolTotals();
  totals.cursor.rawCostCents = 500;
  totals.cursor.chargedCents = 0;
  totals.other.rawCostCents = 1500;
  totals.other.chargedCents = 250;
  const card = buildCursorPlanCard({
    totals,
    allowances: { cursorModelsUsd: 20, otherModelsUsd: 20, resetDay: 1 },
    cycle: resolveCursorBillingCycle({ resetDay: 1, now: new Date('2026-08-08T00:00:00.000Z') }),
  });
  const cursorPool = card.meters.find((meter) => meter.id === 'cursor-cursor');
  assert.equal(cursorPool.used, 5);
  assert.equal(cursorPool.remaining, 15);
  assert.equal(cursorPool.estimated, true);
  assert.equal(cursorPool.resetAt, '2026-09-01T00:00:00.000Z');
  assert.ok(card.links.some((link) => link.url.includes('dashboard/spending')));
  const poolSection = card.details.find((section) => section.id === 'cursor-pools');
  assert.match(poolSection.note, /raw model cost/);
});

test('unattributed spend is surfaced rather than folded into a pool', () => {
  const totals = emptyCursorPoolTotals();
  totals.unclassified.rawCostCents = 300;
  const card = buildCursorPlanCard({ totals, allowances: { resetDay: 1 } });
  const meter = card.meters.find((entry) => entry.id === 'cursor-unclassified');
  assert.equal(meter.used, 3);
  assert.match(card.message, /could not be attributed/);
});

test('a Cursor card without allowances shows spend only', () => {
  const card = buildCursorPlanCard({ totals: emptyCursorPoolTotals(), allowances: {} });
  const cursorPool = card.meters.find((meter) => meter.id === 'cursor-cursor');
  assert.equal(cursorPool.allowance, null);
  assert.match(cursorPool.note, /Set this pool/);
  assert.match(card.message, /No monthly allowance configured/);
});

test('a disabled provider renders a not-configured card', () => {
  const card = buildCursorPlanCard({ configured: false });
  assert.equal(card.status, 'not-configured');
  assert.equal(card.meters.length, 0);
});

test('allowance settings normalize out negatives and clamp the reset day', () => {
  assert.deepEqual(
    normalizeCursorAllowanceSettings({ cursorModelsUsd: -5, otherModelsUsd: '12.345', resetDay: 99 }),
    { cursorModelsUsd: null, otherModelsUsd: 12.35, resetDay: 31 },
  );
  assert.deepEqual(
    normalizeCursorAllowanceSettings({}),
    { cursorModelsUsd: null, otherModelsUsd: null, resetDay: 1 },
  );
});

// ─── github billing ──────────────────────────────────────────────────────────
// `denied` is what lets the relay stop re-issuing requests it already knows
// will fail, so it must only be set when the refusal is about access.

const failWith = (status) => async () => ({
  ok: false,
  status,
  text: async () => '{"message":"nope"}',
});

test('a token without billing scope is reported as denied so it can be cached', async () => {
  const result = await fetchPersonalBillingUsage({ token: 't', login: 'octocat', fetchImpl: failWith(403) });
  assert.equal(result.denied, true);
  assert.equal(result.items.length, 0);
  assert.match(result.error, /manage_billing/);
});

test('a transient server error is not treated as a denial', async () => {
  const result = await fetchPersonalBillingUsage({ token: 't', login: 'octocat', fetchImpl: failWith(500) });
  assert.equal(result.denied, false);
});

test('an endpoint that answers with no usage is not a denial', async () => {
  // Access is fine, this period is simply empty — caching that would hide the
  // first real usage of the month.
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ usageItems: [] }) });
  const result = await fetchPersonalBillingUsage({ token: 't', login: 'octocat', fetchImpl });
  assert.equal(result.denied, false);
  assert.match(result.error, /no billed usage/);
});

test('a supplied login skips the user lookup', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return { ok: true, status: 200, json: async () => ({ usageItems: [{ product: 'copilot', netAmount: 1 }] }) };
  };
  const result = await fetchPersonalBillingUsage({ token: 't', login: 'octocat', fetchImpl });
  assert.equal(result.scope, 'octocat');
  assert.equal(urls.some((url) => url.endsWith('/user')), false);
});

test('the first candidate that reports usage wins and reports no error', async () => {
  const fetchImpl = async (url) => ({
    ok: true,
    status: 200,
    json: async () => (url.includes('ai_credit')
      ? { usageItems: [], timePeriod: null }
      : { usageItems: [{ product: 'copilot', netAmount: 2 }], timePeriod: { year: 2026, month: 8 } }),
  });
  const result = await fetchPersonalBillingUsage({ token: 't', login: 'octocat', fetchImpl });
  assert.equal(result.error, null);
  assert.equal(result.denied, false);
  assert.deepEqual(result.timePeriod, { year: 2026, month: 8 });
});

test('each failure OAR words itself carries its code, the error the same English; GitHub\'s own text has none', async () => {
  const C = BILLING_ERROR_CODES;
  const english = {
    [C.FORBIDDEN]: tEn('planUsage.copilot.billing.errorForbidden'),
    [C.NO_REPORT]: tEn('planUsage.copilot.billing.errorNoReport'),
    [C.NOT_AUTHORIZED]: tEn('planUsage.copilot.billing.errorNotAuthorized'),
    [C.NO_USERNAME]: tEn('planUsage.copilot.billing.errorNoUsername'),
    [C.NO_USAGE]: tEn('planUsage.copilot.billing.errorNoUsage'),
    [C.UNAVAILABLE]: tEn('planUsage.copilot.billing.errorUnavailable'),
  };
  assert.match(english[C.FORBIDDEN], /manage_billing/);
  for (const [code, text] of Object.entries(english)) assert.equal(billingErrorText('en', code), text, code);
  assert.equal(billingErrorText('en', 'SOMETHING_ELSE'), '');
  const read = (fetchImpl, login = 'octocat') => fetchPersonalBillingUsage({ token: 't', login, fetchImpl });
  for (const [status, code] of [[403, C.FORBIDDEN], [404, C.NO_REPORT], [401, C.NOT_AUTHORIZED]]) {
    const result = await read(failWith(status));
    assert.deepEqual([result.error, result.errorCode], [english[code], code], String(status));
  }
  const empty = await read(async () => ({ ok: true, status: 200, json: async () => ({ usageItems: [] }) }));
  assert.deepEqual([empty.error, empty.errorCode], [english[C.NO_USAGE], C.NO_USAGE]);
  const noLogin = await read(async () => ({ ok: true, status: 200, json: async () => ({}) }), '');
  assert.deepEqual([noLogin.error, noLogin.errorCode], [english[C.NO_USERNAME], C.NO_USERNAME]);
  const server = await read(failWith(500));
  assert.equal(server.errorCode, null);
  assert.match(server.error, /500/);
});

test('an agent resumed without a checkpoint seeds the baseline instead of booking its lifetime', () => {
  // getUsage() is a lifetime total: on a fresh install / restored DB the
  // first report for a long-lived agent must not dump historic spend into
  // the current cycle.
  const first = applyCursorUsageDelta({
    checkpoint: null,
    report: { agentId: 'a-resumed', model: 'composer-2.5', rawCostCents: 12_000, totalTokens: 900_000 },
  });
  assert.equal(first.delta.rawCostCents, 0, 'lifetime totals seed, never book');
  assert.equal(first.changed, false);
  assert.equal(first.checkpoint.rawCostCents, 12_000, 'the baseline is the current total');
  // The next report books only the increase since the seed.
  const second = applyCursorUsageDelta({
    checkpoint: first.checkpoint,
    report: { agentId: 'a-resumed', model: 'composer-2.5', rawCostCents: 12_150, totalTokens: 905_000 },
  });
  assert.equal(second.delta.rawCostCents, 150);
  assert.equal(second.changed, true);
});

test('buildChart passes a window of 7, 30 or 90 days and drops anything else', () => {
  const chart = (windowDays) => buildChart({
    id: 'c', label: 'C', series: [{ key: 'a', label: 'A' }], items: [{ key: 'd', label: 'D', values: { a: 1 } }], windowDays,
  });
  for (const days of [7, 30, 90]) assert.equal(chart(days).windowDays, days);
  for (const value of [0, 31, '30', null, undefined, 30.5, Number.NaN]) {
    assert.equal(Object.hasOwn(chart(value), 'windowDays'), false, String(value));
  }
});

test('buildChart: a money chart may carry its token twin (same kind and window, in tokens) or a sentence for Tokens mode; neither is there unless given', () => {
  const spec = { id: 'spend', label: 'Spend', kind: 'share', unit: 'usd', series: [{ key: 'a', label: 'A' }], items: [{ key: 'd', label: 'D', values: { a: 1.5 } }], windowDays: 7 };
  const plain = buildChart(spec);
  assert.deepEqual(Object.keys(plain), ['id', 'label', 'kind', 'unit', 'series', 'items', 'note', 'summary', 'windowDays']);
  const twinSpec = { id: 'spend-tokens', label: 'Tokens', series: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], items: [{ key: 'd', label: 'D', values: { a: 120, b: '7' } }], note: ' All kinds. ' };
  const twinned = buildChart({ ...spec, tokens: { ...twinSpec, kind: 'columns', unit: 'usd', windowDays: 90, tokens: twinSpec, tokensNote: 'x' }, tokensNote: 'not shown beside a twin' });
  const { tokens, ...money } = twinned;
  assert.deepEqual(money, plain);
  assert.deepEqual(tokens, {
    id: 'spend-tokens',
    label: 'Tokens',
    kind: 'share',
    unit: 'tokens',
    series: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }],
    items: [{ key: 'd', label: 'D', values: { a: 120, b: 7 } }],
    note: 'All kinds.',
    summary: null,
    windowDays: 7,
  });
  // A twin that is no chart (no id, no items) is left out.
  for (const bad of [{ ...twinSpec, id: '' }, { ...twinSpec, items: [] }, 'tokens', 7, null]) {
    assert.deepEqual(buildChart({ ...spec, tokens: bad }), plain);
  }
  // Without a window the twin has none either.
  assert.equal(Object.hasOwn(buildChart({ ...spec, windowDays: null, tokens: twinSpec }).tokens, 'windowDays'), false);
  assert.deepEqual(buildChart({ ...spec, tokensNote: '  These stay in money.  ' }), { ...plain, tokensNote: 'These stay in money.' });
  assert.deepEqual(buildChart({ ...spec, tokensNote: '   ' }), plain);
});

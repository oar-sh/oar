import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildClaudeCloudPlanCard,
  describeClaudeCreditOffer,
  humanizeDollarBucketKey,
  listClaudeDollarBuckets,
} from './plan-usage-claude-cloud.mjs';
import { buildClaudePlanCard, claudePlanUsageFromResult, mergeClaudePlanUsage, normalizeClaudePlanUsage } from './plan-usage-claude.mjs';
import { escapeRe, tEn } from '../public/app/i18n-test-helper.mjs';

const CLOUD_CREDIT = tEn('planUsage.claudeCloud.bucket.cloudSessions');
const bucketCredit = (name) => tEn('planUsage.claudeCloud.bucket.named', { name });
const conversations = (count) => tEn('planUsage.claudeCloud.conversations', { count });
const SPEND_LABEL = tEn('planUsage.claudeCloud.spend.label');
const ALL_CONVERSATIONS = tEn('planUsage.claudeCloud.spend.allConversations');
const THIS_CONVERSATION = tEn('planUsage.claudeCloud.spend.thisConversation');
const ACCOUNT_UNREAD = tEn('planUsage.claudeCloud.accountUnread');

const FETCHED_AT = '2026-10-02T10:00:30.000Z';

function window(utilization, resetsAt) {
  return { utilization, resets_at: resetsAt, limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null };
}

// The account usage body with invented readings. `iguana_necktie` is the one
// codename the label table knows; `maple_sprocket` stands for any other.
function usageBody(overrides = {}) {
  return {
    five_hour: window(7, '2026-10-02T15:00:00Z'),
    seven_day: window(44, '2026-10-06T09:00:00Z'),
    seven_day_opus: null,
    iguana_necktie: {
      utilization: 4, resets_at: '2026-11-20T08:00:00Z', limit_dollars: 80, used_dollars: 3.25, remaining_dollars: 76.75, locked_reason: null,
    },
    maple_sprocket: null,
    extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null },
    limits: [{ kind: 'session', percent: 7, severity: 'normal', resets_at: '2026-10-02T15:00:00Z', scope: null }],
    spend: { used: { amount_minor: 0, currency: 'USD', exponent: 2 }, limit: null, percent: 0, enabled: false },
    seven_day_breakdown: { rows: [{ key: 'claude_code', display_name: 'Claude Code', percent: 100 }] },
    member_dashboard_available: false,
    ...overrides,
  };
}

function account(overrides = {}) {
  return { usage: usageBody(), prepaid: null, offer: null, fetchedAt: FETCHED_AT, error: null, ...overrides };
}

test('no card while the provider is off', () => {
  assert.equal(buildClaudeCloudPlanCard({ configured: false, account: account() }), null);
});

test('only top-level objects with a dollar limit are dollar buckets', () => {
  const buckets = listClaudeDollarBuckets(usageBody({
    maple_sprocket: { utilization: 50, resets_at: null, limit_dollars: 20, used_dollars: 10, remaining_dollars: 10 },
    limits: [{ limit_dollars: 5 }],
    not_an_object: 12,
  }));
  assert.deepEqual(buckets, [
    { key: 'iguana_necktie', label: CLOUD_CREDIT, limitUsd: 80, usedUsd: 3.25, remainingUsd: 76.75, utilization: 4, expiresAt: '2026-11-20T08:00:00.000Z' },
    { key: 'maple_sprocket', label: bucketCredit('Maple sprocket'), limitUsd: 20, usedUsd: 10, remainingUsd: 10, utilization: 50, expiresAt: null },
  ]);
  assert.deepEqual(listClaudeDollarBuckets(null), []);
  assert.deepEqual(listClaudeDollarBuckets([]), []);
  // A missing limit is not "a limit that is not null".
  assert.deepEqual(listClaudeDollarBuckets({ spend: { limit: null }, extra_usage: { monthly_limit: 10 } }), []);
});

test('an unknown bucket key is humanised, and a prototype key is not a label', () => {
  assert.equal(humanizeDollarBucketKey('maple_sprocket'), bucketCredit('Maple sprocket'));
  assert.equal(humanizeDollarBucketKey('ROSE__lantern-2'), bucketCredit('Rose lantern 2'));
  assert.equal(humanizeDollarBucketKey(''), tEn('planUsage.claudeCloud.bucket.credit'));
  const [bucket] = listClaudeDollarBuckets({ constructor: { limit_dollars: 1, used_dollars: 0 } });
  assert.equal(bucket.label, bucketCredit('Constructor'));
});

test('the credit is a dollar meter whose date is its expiry', () => {
  const card = buildClaudeCloudPlanCard({ account: account() });
  assert.equal(card.provider, 'claude-cloud');
  assert.equal(card.label, 'Claude Cloud');
  assert.equal(card.status, 'ok');
  assert.equal(card.source, 'live');
  assert.equal(card.capturedAt, FETCHED_AT);
  assert.equal(card.message, null);
  assert.deepEqual(card.meters, [{
    id: 'claude-cloud-credit-iguana_necktie',
    label: CLOUD_CREDIT,
    unit: 'usd',
    unlimited: false,
    estimated: false,
    emphasis: 'primary',
    used: 3.25,
    allowance: 80,
    remaining: 76.75,
    utilization: 4.06,
    resetAt: '2026-11-20T08:00:00.000Z',
    resetKind: 'expiry',
    severity: null,
    note: null,
    // Dollars the vendor reports: the page marks them as money in Tokens mode.
    money: true,
  }]);
  assert.deepEqual(card.links, [
    { label: tEn('planUsage.claudeCloud.usageSettingsLink'), url: 'https://claude.ai/settings/usage' },
    { label: tEn('planUsage.claudeCloud.codeWebLink'), url: 'https://claude.ai/code' },
  ]);
});

test('every dollar bucket becomes a meter, a bucket without dollars used falls back to its percentage', () => {
  const card = buildClaudeCloudPlanCard({
    account: account({
      usage: usageBody({
        maple_sprocket: { utilization: 25, resets_at: '2026-12-01T00:00:00Z', limit_dollars: 40, used_dollars: null, remaining_dollars: null },
      }),
    }),
  });
  assert.deepEqual(card.meters.map((meter) => [meter.id, meter.label, meter.used, meter.allowance, meter.remaining, meter.utilization]), [
    ['claude-cloud-credit-iguana_necktie', CLOUD_CREDIT, 3.25, 80, 76.75, 4.06],
    ['claude-cloud-credit-maple_sprocket', bucketCredit('Maple sprocket'), 10, 40, 30, 25],
  ]);
});

test('the relay’s own cloud spend is a meter and a section, labelled as reported cost', () => {
  const card = buildClaudeCloudPlanCard({
    account: account(),
    spend: { totalUsd: 1.2345, conversationCount: 3, conversation: { costUsd: 0.18 } },
  });
  const spend = card.meters.find((meter) => meter.id === 'claude-cloud-spend');
  assert.equal(spend.label, SPEND_LABEL);
  assert.equal(spend.unit, 'usd');
  assert.equal(spend.used, 1.235);
  assert.equal(spend.allowance, null);
  assert.equal(spend.emphasis, 'secondary');
  assert.equal(spend.estimated, false);
  assert.equal(spend.note, tEn('planUsage.claudeCloud.spend.meterNote', { conversations: conversations(3) }));

  const section = card.details.find((entry) => entry.id === 'claude-cloud-spend');
  assert.equal(section.label, SPEND_LABEL);
  assert.equal(section.note, tEn('planUsage.claudeCloud.spend.sectionNote'));
  assert.deepEqual(section.rows, [
    { label: ALL_CONVERSATIONS, value: '$1.23', hint: conversations(3), money: true },
    { label: THIS_CONVERSATION, value: '$0.18', hint: null, money: true },
  ]);
  // Locale money ("1,23 $", "1,23 US$") is marked by the card itself, not read from the text.
  for (const locale of ['de', 'es', 'fr', 'ja', 'zh-CN', 'zh-TW']) {
    const rows = buildClaudeCloudPlanCard({ account: account(), spend: { totalUsd: 1.2345, conversationCount: 3, conversation: { costUsd: 0.18 } }, locale })
      .details.find((entry) => entry.id === 'claude-cloud-spend').rows;
    assert.deepEqual(rows.map((row) => row.money), [true, true], locale);
  }
});

test('the modal’s conversation row is there only for a cloud conversation', () => {
  const other = buildClaudeCloudPlanCard({ account: account(), spend: { totalUsd: 0.5, conversationCount: 1, conversation: null } });
  const section = other.details.find((entry) => entry.id === 'claude-cloud-spend');
  assert.deepEqual(section.rows, [{ label: ALL_CONVERSATIONS, value: '$0.50', hint: conversations(1), money: true }]);
  assert.equal(other.meters.find((meter) => meter.id === 'claude-cloud-spend').note, tEn('planUsage.claudeCloud.spend.meterNote', { conversations: conversations(1) }));

  const fresh = buildClaudeCloudPlanCard({ account: account(), spend: { totalUsd: 0, conversationCount: 1, conversation: { costUsd: null } } });
  assert.deepEqual(fresh.details.find((entry) => entry.id === 'claude-cloud-spend').rows[1], {
    label: THIS_CONVERSATION, value: '—', hint: tEn('planUsage.claudeCloud.spend.noCostYet'),
  });
});

test('without cloud conversations there is no spend meter and no spend section', () => {
  for (const spend of [null, { totalUsd: 0, conversationCount: 0, conversation: null }]) {
    const card = buildClaudeCloudPlanCard({ account: account(), spend });
    assert.deepEqual(card.meters.map((meter) => meter.id), ['claude-cloud-credit-iguana_necktie']);
    assert.equal(card.details.length, 0);
  }
});

test('without a credit the spend meter leads', () => {
  const card = buildClaudeCloudPlanCard({
    account: account({ usage: usageBody({ iguana_necktie: null }) }),
    spend: { totalUsd: 2, conversationCount: 2, conversation: null },
  });
  assert.deepEqual(card.meters.map((meter) => [meter.id, meter.emphasis]), [['claude-cloud-spend', 'primary']]);
  assert.equal(card.status, 'ok');
  assert.equal(card.message, null);
});

test('an open offer is a note with the amount and the link, only while there is no credit', () => {
  const open = { available: true, eligible: true, granted: false, amount_minor_units: 12000, currency: 'USD' };
  const noCredit = usageBody({ iguana_necktie: null });
  const card = buildClaudeCloudPlanCard({ account: account({ usage: noCredit, offer: open }) });
  assert.deepEqual(card.notes[0], {
    id: 'claude-cloud-credit-offer',
    text: tEn('planUsage.claudeCloud.offer.amount', { amount: '$120.00' }),
    link: { label: tEn('planUsage.claudeCloud.openUsagePage'), url: 'https://claude.ai/settings/usage' },
    hours: null,
  });
  assert.equal(card.message, tEn('planUsage.claudeCloud.nothingYet'));

  const eligibleOnly = buildClaudeCloudPlanCard({ account: account({ usage: noCredit, offer: { available: false, eligible: true } }) });
  assert.equal(eligibleOnly.notes[0].text, tEn('planUsage.claudeCloud.offer.plain'));

  const withCredit = buildClaudeCloudPlanCard({ account: account({ offer: open }) });
  assert.equal(withCredit.notes.some((note) => note.id === 'claude-cloud-credit-offer'), false);

  for (const offer of [null, { available: false, eligible: false, granted: false }, { available: true, granted: true }]) {
    const none = buildClaudeCloudPlanCard({ account: account({ usage: noCredit, offer }) });
    assert.equal(none.notes.some((note) => note.id === 'claude-cloud-credit-offer'), false);
  }
});

test('describeClaudeCreditOffer formats the amount of the currency it names', () => {
  assert.deepEqual(describeClaudeCreditOffer({ available: true, amount_minor_units: 2550, currency: 'EUR' }), { open: true, amount: '25.50 EUR' });
  assert.deepEqual(describeClaudeCreditOffer({ eligible: true, amount_minor_units: null }), { open: true, amount: null });
  assert.deepEqual(describeClaudeCreditOffer('nope'), { open: false, amount: null });
});

test('the card always says how cloud turns are billed', () => {
  const card = buildClaudeCloudPlanCard({ account: account() });
  assert.deepEqual(card.notes, [{
    id: 'claude-cloud-billing',
    text: tEn('planUsage.claudeCloud.billingNote'),
    link: null,
    hours: null,
  }]);
});

test('the latest cloud snapshot shows as session details under its own ids', () => {
  const usage = claudePlanUsageFromResult({
    modelUsage: { 'claude-sonnet-5-5': { inputTokens: 5200, outputTokens: 800, cacheReadInputTokens: 40000, costUSD: 0.21 } },
    totalCostUsd: 0.21,
  });
  const card = buildClaudeCloudPlanCard({ account: account(), usage, capturedAt: '2026-10-02T09:30:00.000Z' });
  assert.deepEqual(card.details.map((section) => [section.id, section.label]), [
    ['claude-cloud-session', tEn('planUsage.claudeCloud.session.label')],
    ['claude-cloud-models', tEn('planUsage.claudeCloud.session.modelsLabel')],
  ]);
  assert.deepEqual(card.details[0].rows, [
    {
      label: tEn('planUsage.claudeCloud.session.costLabel'),
      value: '$0.21',
      hint: tEn('planUsage.claudeCloud.session.costHint'),
      // Tokens mode: the session's four token kinds together.
      tokens: { value: '46k tokens', hint: tEn('planUsage.claude.session.tokensHint') },
    },
  ]);
  assert.equal(card.details[1].rows[0].label, 'claude-sonnet-5-5');
  assert.equal(card.details[1].rows[0].hint, [
    tEn('planUsage.claude.session.tokensIn', { tokens: '5.2k' }),
    tEn('planUsage.claude.session.tokensOut', { tokens: '800' }),
    tEn('planUsage.claude.session.cacheRead', { tokens: '40.0k' }),
  ].join(' · '));
  // The account was read, so that is the card's time.
  assert.equal(card.capturedAt, FETCHED_AT);
});

test('when the account could not be read the card shows what the relay recorded and says so', () => {
  const failed = { usage: null, prepaid: null, offer: null, fetchedAt: FETCHED_AT, error: 'The Claude login has expired.' };
  const card = buildClaudeCloudPlanCard({
    account: failed,
    spend: { totalUsd: 0.9, conversationCount: 2, conversation: null },
    capturedAt: '2026-10-02T09:30:00.000Z',
  });
  assert.equal(card.status, 'partial');
  assert.equal(card.source, 'worker');
  assert.equal(card.capturedAt, '2026-10-02T09:30:00.000Z');
  assert.equal(card.message, `${ACCOUNT_UNREAD} The Claude login has expired.`);
  assert.deepEqual(card.meters.map((meter) => meter.id), ['claude-cloud-spend']);

  const nothing = buildClaudeCloudPlanCard({ account: null });
  assert.equal(nothing.status, 'unavailable');
  assert.equal(nothing.message, ACCOUNT_UNREAD);
  assert.equal(nothing.meters.length, 0);
  assert.equal(nothing.notes.length, 1);
  assert.equal(nothing.links.length, 2);
});

test('the card follows the locale: en and no locale give the same text, a locale without a catalog falls back to English', () => {
  const usage = claudePlanUsageFromResult({
    modelUsage: { 'claude-sonnet-5-5': { inputTokens: 5200, outputTokens: 800, cacheReadInputTokens: 40000, cacheCreationInputTokens: 900, costUSD: 0.21 } },
    totalCostUsd: 0.21,
  });
  const options = {
    account: account({ usage: usageBody({ iguana_necktie: null, maple_sprocket: { limit_dollars: 20, used_dollars: 10, remaining_dollars: 10 } }), offer: { available: true, amount_minor_units: 500 } }),
    spend: { totalUsd: 0.5, conversationCount: 1, conversation: { costUsd: null } },
    usage,
  };
  const plain = buildClaudeCloudPlanCard(options);
  assert.deepEqual(buildClaudeCloudPlanCard({ ...options, locale: 'en' }), plain);
  assert.deepEqual(buildClaudeCloudPlanCard({ ...options, locale: 'pt' }), plain);
  const unread = { account: { usage: null, error: 'expired' }, spend: { totalUsd: 2, conversationCount: 2, conversation: null } };
  assert.deepEqual(buildClaudeCloudPlanCard({ ...unread, locale: 'pt' }), buildClaudeCloudPlanCard(unread));
});

// plan-usage-claude.mjs has no test file of its own: its locale test lives here,
// beside the cloud card that shares its session sections.
test('the Claude card follows the locale: en and no locale give the same text, a locale without a catalog falls back to English', () => {
  const NOW = Date.parse('2026-10-02T10:00:00.000Z');
  const reading = normalizeClaudePlanUsage({
    subscription_type: 'max',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 12, resets_at: '2026-10-02T15:00:00Z' },
      seven_day: { utilization: 44, resets_at: '2026-10-06T09:00:00Z' },
      seven_day_sonnet: { utilization: 3, resets_at: '2026-10-06T09:00:00Z' },
      seven_day_oauth_apps: { utilization: 1, resets_at: '2026-10-06T09:00:00Z' },
      model_scoped: [{ display_name: 'Fable', utilization: 20, resets_at: '2026-10-06T09:00:00Z' }],
      extra_usage: { is_enabled: false, monthly_limit: 5000, used_credits: 120, utilization: 2.4, currency: 'USD' },
    },
    session: { total_cost_usd: 0.4, total_api_duration_ms: 65_000, total_duration_ms: 3_725_000, total_lines_added: 10, total_lines_removed: 2, model_usage: { 'claude-fable-5-2': { inputTokens: 1200, outputTokens: 300, costUSD: 0.4 } } },
    behaviors: { day: { request_count: 40, session_count: 3, behaviors: [{ name: 'Edits', pct: 60, count: 24 }], agents: [{ name: 'explorer', pct: 30, count: 1 }], mcp_servers: [{ name: 'docs', pct: 10, count: null }] } },
  });
  // A later turn without the weekly windows: one bar carried from the earlier turn.
  const later = mergeClaudePlanUsage(reading, { ...reading, modelScopedReported: false, windows: reading.windows.filter((window) => window.id === 'five_hour') }, {
    now: NOW, previousCapturedAt: new Date(NOW - 3 * 60 * 60_000 - 5 * 60_000).toISOString(),
  });
  const options = { usage: later, account: { usage: null, prepaid: { amount: 1250, currency: 'USD' }, error: 'offline' }, now: NOW };
  const plain = buildClaudePlanCard(options);
  assert.deepEqual(buildClaudePlanCard({ ...options, locale: 'en' }), plain);
  assert.deepEqual(buildClaudePlanCard({ ...options, locale: 'pt' }), plain);
  assert.deepEqual(plain.meters.map((meter) => meter.label).slice(0, 4), [
    tEn('planUsage.claude.window.fiveHour'),
    tEn('planUsage.claude.window.sevenDay'),
    tEn('planUsage.claude.window.weeklyModel', { model: 'Sonnet' }),
    tEn('planUsage.claude.window.sevenDayOauthApps'),
  ]);
  assert.ok(plain.meters.some((meter) => meter.label === tEn('planUsage.claude.window.weeklyModel', { model: 'Fable' })));
  assert.ok(plain.notes.some((note) => note.text === tEn('planUsage.claude.liveUnavailable', { error: 'offline' })));
  assert.match(plain.notes.find((note) => note.id === 'claude-windows-carried').text, new RegExp(escapeRe(tEn('planUsage.claude.age.hoursMinutes', { hours: 3, minutes: 5 }))));
  const session = plain.details.find((section) => section.id === 'claude-session');
  assert.deepEqual(session.rows.slice(1, 3).map((row) => row.value), [
    tEn('planUsage.claude.duration.minutesSeconds', { minutes: 1, seconds: 5 }),
    tEn('planUsage.claude.duration.hoursMinutes', { hours: 1, minutes: 2 }),
  ]);
  // A request count has its singular: "1 request", "24 requests".
  const hintOf = (label) => plain.details.flatMap((section) => section.rows || []).find((row) => row.label === label)?.hint;
  assert.deepEqual([hintOf('explorer'), hintOf('Edits')], [
    tEn('planUsage.claude.behaviors.requests', { count: 1 }),
    tEn('planUsage.claude.behaviors.requests', { count: 24 }),
  ]);
  assert.deepEqual([hintOf('explorer'), hintOf('Edits')], ['1 request', '24 requests']);
  for (const extra of [{ configured: false }, { usage: null }]) {
    assert.deepEqual(buildClaudePlanCard({ ...extra, locale: 'pt' }), buildClaudePlanCard(extra));
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildCardNote, buildDetailSection, buildMeter, looksLikeMoney } from './plan-usage-contract.mjs';
import { buildCopilotPlanCard } from './plan-usage-copilot.mjs';
import { buildCursorPlanCard, emptyCursorPoolTotals, resolveCursorBillingCycle } from './plan-usage-cursor.mjs';
import { buildClaudePlanCard, claudePlanUsageFromResult, normalizeClaudePlanUsage } from './plan-usage-claude.mjs';
import { buildClaudeCloudPlanCard } from './plan-usage-claude-cloud.mjs';
import { buildCodexPlanCard } from './plan-usage-codex-plan.mjs';
import { buildDeepSeekPlanCard } from './plan-usage-deepseek.mjs';
import { buildGeminiPlanCard } from './plan-usage-gemini-plan.mjs';
import { buildGrokPlanCard } from './plan-usage-grok.mjs';
import { buildModelBridgePlanCards } from './plan-usage-model-bridge.mjs';
import { buildOpenAIImagePlanCard } from './plan-usage-openai-image.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';

// The Cost / Tokens switch outside the charts, per card builder. A figure the
// relay has tokens for carries them as `tokens: { value, hint? }` beside its
// money; an amount that stays money carries `money: true`. Both are added to
// the figure: its label, value, hint and text are what they were, which is
// what Cost mode (and a page that does not know the two fields) shows.

/** A card's figures: its fact notes and its table rows, as [where, label, value, hint]. */
const costSide = (card) => [
  ...card.notes.filter((note) => note.label).map((note) => [note.id, note.label, note.value, note.hint ?? null]),
  ...card.details.flatMap((section) => section.rows.map((row) => [section.id, row.label, row.value, row.hint ?? null])),
];
const figuresOf = (card) => [
  ...card.notes.filter((note) => note.label).map((note) => [`${note.id}`, note]),
  ...card.details.flatMap((section) => section.rows.map((row) => [`${section.id}/${row.label}`, row])),
];
/** Tokens mode: what each flipped figure shows, by where it is. */
const tokenSide = (card) => Object.fromEntries(figuresOf(card).filter(([, figure]) => figure.tokens).map(([where, figure]) => [where, figure.tokens]));
/** The figures marked as money. */
const moneyFigures = (card) => figuresOf(card).filter(([, figure]) => figure.money === true).map(([where]) => where);
const moneyMeters = (card) => card.meters.filter((meter) => meter.money === true).map((meter) => meter.id);
/** No figure is both flipped and marked. */
function assertNeverBoth(card) {
  for (const [where, figure] of figuresOf(card)) assert.equal(Boolean(figure.tokens) && figure.money === true, false, where);
}

test('the contract: a money meter is marked by its unit, a figure by its twin or by reading as money', () => {
  assert.equal(buildMeter({ id: 'cap', label: 'Cap', unit: 'usd', used: 1, allowance: 5 }).money, true);
  assert.equal(buildMeter({ id: 'balance', label: 'Balance', unit: 'cny', used: 1, allowance: 5 }).money, true);
  // A meter in another unit whose amounts are money says so itself.
  assert.equal(buildMeter({ id: 'extra', label: 'Extra', unit: 'credits', used: 1, allowance: 5, money: true }).money, true);
  for (const unit of ['percent', 'credits', 'requests']) {
    assert.equal('money' in buildMeter({ id: 'm', label: 'M', unit, used: 1, allowance: 5 }), false, unit);
  }

  // A fact with a twin: the twin beside the money, no mark.
  assert.deepEqual(buildCardNote({ id: 'a', label: 'Today', value: '$1.20', hint: 'estimate', text: 'Today: $1.20', tokens: { value: '1.2M tokens', hint: 'all four kinds' } }), {
    id: 'a', text: 'Today: $1.20', link: null, hours: null, label: 'Today', value: '$1.20', hint: 'estimate', tokens: { value: '1.2M tokens', hint: 'all four kinds' },
  });
  assert.deepEqual(buildCardNote({ id: 'a', label: 'Today', value: '$1.20', text: 'Today: $1.20', tokens: { value: '1.2M tokens' } }).tokens, { value: '1.2M tokens' });
  // No twin (none given, or none known): money by its text, or because the builder says so.
  for (const tokens of [undefined, null, {}, { value: '' }, { value: '  ' }, 'many']) {
    const note = buildCardNote({ id: 'b', label: 'Balance', value: '$3.00', text: 'Balance: $3.00', tokens });
    assert.equal(note.money, true);
    assert.equal('tokens' in note, false);
  }
  assert.equal(buildCardNote({ id: 'c', label: 'Credits', value: '5.00 EUR', text: 'Credits: 5.00 EUR', money: true }).money, true);
  // Not money: neither field.
  const plain = buildCardNote({ id: 'd', label: 'Last check', value: 'failed', text: 'The last check failed.' }); // i18n-ignore: fixture data
  assert.equal('money' in plain || 'tokens' in plain, false);
  const sentence = buildCardNote({ id: 'e', text: 'Prices are per million tokens: $0.28 in.' });
  assert.equal('money' in sentence || 'tokens' in sentence, false);

  // Rows the same way.
  assert.deepEqual(buildDetailSection({
    id: 's',
    label: 'S',
    rows: [
      { label: 'Model A', value: '$1.00', hint: '3 turns', tokens: { value: 'cache hit 1 · cache miss 2 · output 3' } },
      { label: 'Search', value: '¥0.12', hint: '40 searches' },
      { label: 'Credits', value: '5.00 EUR', money: true },
      { label: 'Turns', value: '3' },
    ],
  }).rows, [
    { label: 'Model A', value: '$1.00', hint: '3 turns', tokens: { value: 'cache hit 1 · cache miss 2 · output 3' } },
    { label: 'Search', value: '¥0.12', hint: '40 searches', money: true },
    { label: 'Credits', value: '5.00 EUR', hint: null, money: true },
    { label: 'Turns', value: '3', hint: null },
  ]);
});

test('what reads as money: a currency sign before or after a digit, or a code before one', () => {
  for (const value of ['$1.23', '¥0.0042', 'USD 4.10', 'CNY 3', '$0.02 (estimate incomplete)', '$ 5', '0,50\u00a0$', '12,50 €', '0,50 US$', 'JPY\u00a0300', 'CNY\u00a02.00', 'EUR 5']) assert.equal(looksLikeMoney(value), true, value);
  for (const value of ['', null, undefined, '3', 'no price known', 'in 1.2M · out 340k', '1.2M tokens', '2026-09-01', 'off', '—', '5.00 EUR', 'GPT 4', 'API 2', 'UTC 12:00', 'GLM 4.5']) { // i18n-ignore: fixture data
    assert.equal(looksLikeMoney(value), false, String(value));
  }
});

// ─── Copilot, Cursor: vendor dollars without token data ─────────────────────

test('Copilot: the billing rows are vendor dollars, marked; the quota meters are not money', () => {
  const card = buildCopilotPlanCard({
    summary: {
      plan: 'copilot_pro',
      resetDate: '2026-09-01',
      chat: { unlimited: true, remaining: null, entitlement: null, percentRemaining: null },
      premiumInteractions: { unlimited: false, remaining: 400, entitlement: 1500, percentRemaining: 26.666 },
      planQuota: { unlimited: false, remaining: 90, entitlement: 100, percentRemaining: 90 },
    },
    capturedAt: '2026-08-08T00:00:00.000Z',
    billing: {
      items: [
        { product: 'copilot', model: 'gpt-5', netAmount: 1.5, grossAmount: 2, discountAmount: 0.5, netQuantity: 150 },
        { product: 'actions', netAmount: 0.25, grossAmount: 0.25, discountAmount: 0, quantity: 10 },
      ],
      timePeriod: { year: 2026, month: 8 },
    },
  });
  assert.deepEqual(costSide(card), [
    ['copilot-billing-totals', tEn('planUsage.copilot.billing.net'), '$1.75', null],
    ['copilot-billing-totals', 'Gross', '$2.25', null],
    ['copilot-billing-totals', tEn('planUsage.copilot.billing.discount'), '$0.50', null],
    ['copilot-billing-totals', tEn('planUsage.copilot.billing.quantity'), '160', null],
    ['copilot-billing-models', 'gpt-5', '$1.50', '150 units'],
    ['copilot-billing-products', 'copilot', '$1.50', '150 units'],
    ['copilot-billing-products', 'actions', '$0.25', '10 units'],
  ]);
  assert.deepEqual(tokenSide(card), {});
  assert.deepEqual(moneyFigures(card), [
    'copilot-billing-totals/Billed (net)', 'copilot-billing-totals/Gross', 'copilot-billing-totals/Included / discounted',
    'copilot-billing-models/gpt-5', 'copilot-billing-products/copilot', 'copilot-billing-products/actions',
  ]);
  assert.deepEqual(moneyMeters(card), []);
});

test('Cursor: the pool meters and the pool spend are money, marked', () => {
  const totals = emptyCursorPoolTotals();
  totals.cursor.rawCostCents = 500;
  totals.other.rawCostCents = 1500;
  totals.other.chargedCents = 250;
  totals.unclassified.rawCostCents = 300;
  const card = buildCursorPlanCard({
    totals,
    allowances: { cursorModelsUsd: 20, otherModelsUsd: 20, resetDay: 1 },
    cycle: resolveCursorBillingCycle({ resetDay: 1, now: new Date('2026-08-08T00:00:00.000Z') }),
  });
  assert.deepEqual(costSide(card), [
    ['cursor-pools', tEn('planUsage.cursor.pool.cursorModels'), '$5.00', 'charged $0.00'],
    ['cursor-pools', tEn('planUsage.cursor.pool.otherModels'), '$15.00', 'charged $2.50'],
    ['cursor-pools', 'Unclassified', '$3.00', 'charged $0.00'],
    ['cursor-totals', tEn('planUsage.cursor.totals.rawCost'), '$23.00', null],
    ['cursor-totals', tEn('planUsage.cursor.totals.charged'), '$2.50', tEn('planUsage.cursor.totals.chargedHint')],
    ['cursor-cycle', tEn('planUsage.cursor.cycle.started'), '2026-08-01', null],
    ['cursor-cycle', 'Resets', '2026-09-01', 'Day 1 of each month'],
  ]);
  assert.deepEqual(tokenSide(card), {});
  assert.deepEqual(moneyFigures(card), [
    'cursor-pools/Cursor Models', 'cursor-pools/Other Models', 'cursor-pools/Unclassified', 'cursor-totals/Raw model cost', 'cursor-totals/Actually charged',
  ]);
  assert.deepEqual(moneyMeters(card), ['cursor-cursor', 'cursor-other', 'cursor-unclassified']);
});

// ─── Claude, Claude Cloud ───────────────────────────────────────────────────

const CLAUDE_SESSION = () => claudePlanUsageFromResult({
  modelUsage: {
    'claude-sonnet-5-5': { inputTokens: 5200, outputTokens: 800, cacheReadInputTokens: 40000, cacheCreationInputTokens: 1000, costUSD: 0.21 },
    // A model with a cost and no token counts: its row stays money.
    'claude-haiku-4-5': { costUSD: 0.01 },
  },
  totalCostUsd: 0.22,
}).session;

test('Claude: the session cost and the cost per model flip to the four token kinds together; the extra-usage meter and the credits stay money', () => {
  const usage = normalizeClaudePlanUsage({
    rate_limits_available: true,
    rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 8000, used_credits: 250, utilization: null, currency: 'USD' } },
  });
  const card = buildClaudePlanCard({ usage: { ...usage, session: CLAUDE_SESSION() } });
  assert.deepEqual(costSide(card), [
    ['claude-session', tEn('planUsage.claude.session.costLabel'), '$0.22', tEn('planUsage.claude.session.costHint')],
    ['claude-models', 'claude-sonnet-5-5', '$0.21', 'in 5.2k · out 800 · cache r 40.0k · cache w 1.0k'],
    ['claude-models', 'claude-haiku-4-5', '$0.01', null],
  ]);
  assert.deepEqual(tokenSide(card), {
    [`claude-session/${tEn('planUsage.claude.session.costLabel')}`]: { value: '47k tokens', hint: tEn('planUsage.claude.session.tokensHint') }, // platform-agnostic: a card row key, '<section>/<label>', never a path
    'claude-models/claude-sonnet-5-5': { value: '47k tokens' },
  });
  assert.deepEqual(moneyFigures(card), ['claude-models/claude-haiku-4-5']);
  assert.deepEqual(moneyMeters(card), ['claude-extra-usage']);
  assertNeverBoth(card);

  // A session that reported a cost and no tokens at all: money, marked, no "0 tokens".
  const bare = buildClaudePlanCard({ usage: { ...usage, session: claudePlanUsageFromResult({ modelUsage: {}, totalCostUsd: 0.05 }).session } });
  assert.deepEqual(tokenSide(bare), {});
  assert.deepEqual(moneyFigures(bare), ['claude-session/Session cost (estimate)']);

  // Prepaid credits in a currency the text does not show as money: marked by the builder.
  const account = {
    usage: {
      five_hour: { utilization: 7, resets_at: '2026-10-02T15:00:00Z' },
      extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null },
    },
    prepaid: { amount: 500, currency: 'eur' },
    offer: null,
    fetchedAt: '2026-10-02T10:00:30.000Z',
    error: null,
  };
  const credits = buildClaudePlanCard({ account }).details.find((section) => section.id === 'claude-credits');
  assert.deepEqual(credits.rows, [{ label: tEn('planUsage.claude.credits.prepaid'), value: '5.00 EUR', hint: tEn('planUsage.claude.credits.prepaidHint'), money: true }]);
});

test('Claude Cloud: the credit buckets and the relay\'s reported spend stay money; the latest session report flips', () => {
  const account = {
    usage: {
      five_hour: { utilization: 7, resets_at: '2026-10-02T15:00:00Z', limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null },
      iguana_necktie: { utilization: 4, resets_at: '2026-11-20T08:00:00Z', limit_dollars: 80, used_dollars: 3.25, remaining_dollars: 76.75, locked_reason: null },
      extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null },
    },
    prepaid: null,
    offer: null,
    fetchedAt: '2026-10-02T10:00:30.000Z',
    error: null,
  };
  const card = buildClaudeCloudPlanCard({
    account,
    spend: { totalUsd: 1.23, conversationCount: 3, conversation: { costUsd: 0.18 } },
    usage: { session: CLAUDE_SESSION() },
    capturedAt: '2026-10-02T09:30:00.000Z',
  });
  assert.deepEqual(costSide(card), [
    ['claude-cloud-spend', tEn('planUsage.claudeCloud.spend.allConversations'), '$1.23', '3 cloud conversations'],
    ['claude-cloud-spend', tEn('planUsage.claudeCloud.spend.thisConversation'), '$0.18', null],
    ['claude-cloud-session', tEn('planUsage.claudeCloud.session.costLabel'), '$0.22', tEn('planUsage.claudeCloud.session.costHint')],
    ['claude-cloud-models', 'claude-sonnet-5-5', '$0.21', 'in 5.2k · out 800 · cache r 40.0k · cache w 1.0k'],
    ['claude-cloud-models', 'claude-haiku-4-5', '$0.01', null],
  ]);
  assert.deepEqual(tokenSide(card), {
    [`claude-cloud-session/${tEn('planUsage.claudeCloud.session.costLabel')}`]: { value: '47k tokens', hint: tEn('planUsage.claude.session.tokensHint') }, // platform-agnostic: a card row key, '<section>/<label>', never a path
    'claude-cloud-models/claude-sonnet-5-5': { value: '47k tokens' },
  });
  // The relay keeps dollars only for its cloud conversations: no token count is made up for them.
  assert.deepEqual(moneyFigures(card), ['claude-cloud-spend/All cloud conversations', 'claude-cloud-spend/This conversation', 'claude-cloud-models/claude-haiku-4-5']);
  assert.deepEqual(moneyMeters(card), ['claude-cloud-credit-iguana_necktie', 'claude-cloud-spend']);
  assertNeverBoth(card);
});

// ─── Grok ───────────────────────────────────────────────────────────────────

test('Grok: the last turn, the cost per model and the cycle spend flip; the monthly meter stays money', () => {
  const card = buildGrokPlanCard({
    configured: true,
    usage: {
      model: 'grok-4.5', inputTokens: 13972, outputTokens: 36, totalTokens: 14008, costUsd: 0.148864,
      modelUsage: [{ model: 'grok-4.5-build', inputTokens: 13972, outputTokens: 36, totalTokens: 14008, costUsd: 0.148864 }],
    },
    cycleTotals: { costUsd: 5, inputTokens: 1000, outputTokens: 100, totalTokens: 1100, turnCount: 3 },
    allowances: { monthlyUsd: 30, resetDay: 1 },
  });
  const cost = costSide(card).filter(([, , value]) => looksLikeMoney(value));
  assert.deepEqual(cost, [
    ['grok-last-turn', tEn('planUsage.grok.last.cost'), '$0.15', null],
    ['grok-models', 'grok-4.5-build', '$0.15', 'in 14.0k · out 36'],
    ['grok-cycle', tEn('planUsage.grok.cycle.spend'), '$5.00', null],
  ]);
  assert.deepEqual(tokenSide(card), {
    'grok-last-turn/Last turn cost (estimate)': { value: '14k tokens' },
    'grok-models/grok-4.5-build': { value: '14k tokens' },
    'grok-cycle/Cycle spend (estimate)': { value: '1.1k tokens' },
  });
  assert.deepEqual(moneyFigures(card), []);
  assert.deepEqual(moneyMeters(card), ['grok-monthly-spend']);

  // Turns that reported a cost and no tokens: the figures stay money, marked.
  const bare = buildGrokPlanCard({ configured: true, usage: { model: 'grok-4.5', costUsd: 0.1 }, cycleTotals: { costUsd: 5, turnCount: 3 } });
  assert.deepEqual(tokenSide(bare), {});
  assert.deepEqual(moneyFigures(bare), ['grok-last-turn/Last turn cost (estimate)', 'grok-cycle/Cycle spend (estimate)']);
  // Input and output without a total: the two together.
  const parts = buildGrokPlanCard({ configured: true, usage: { model: 'grok-4.5', inputTokens: 900, outputTokens: 100, costUsd: 0.1 }, cycleTotals: null });
  assert.deepEqual(tokenSide(parts), { 'grok-last-turn/Last turn cost (estimate)': { value: '1k tokens' } });
});

// ─── DeepSeek ───────────────────────────────────────────────────────────────

const DEEPSEEK_TOTALS = {
  models: [
    {
      model: 'deepseek-flash', hitTokens: 2_000_000, missTokens: 150_000, outputTokens: 40_000, turnCount: 12, costUsd: 0.0525, costCny: 0.35,
      firstSeenAt: '2026-10-20T08:00:00.000Z', lastSeenAt: '2026-10-21T11:00:00.000Z', searchRequests: 40, fetchRequests: 1, toolsCostUsd: 0.015, toolsCostCny: 0.1,
    },
    { model: 'deepseek-v4-pro', hitTokens: 0, missTokens: 1000, outputTokens: 500, turnCount: 1, costUsd: 0.0006, costCny: 0.0042, firstSeenAt: '2026-10-21T09:00:00.000Z', lastSeenAt: '2026-10-21T09:00:00.000Z' },
  ],
};

test('DeepSeek: the spend flips to its tokens and the spend by model to cache hit, cache miss and output; balance, budget and search stay money', () => {
  const card = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }], fetchedAt: '2026-10-21T12:00:00.000Z', cached: false },
    totals: DEEPSEEK_TOTALS,
  });
  assert.deepEqual(costSide(card), [
    ['deepseek-balance-cny', 'Balance (CNY)', '¥110.00', 'topped up ¥100.00 · granted ¥10.00'],
    ['deepseek-spend', tEn('planUsage.deepseek.spend.label'), '¥0.45', 'since 2026-10-20'],
    ['deepseek-spend-by-model', 'DeepSeek Flash', '¥0.35', '12 turns since 2026-10-20'],
    ['deepseek-spend-by-model', 'DeepSeek V4 Pro', '¥0.0042', '1 turn since 2026-10-21'],
    ['deepseek-spend-by-model', 'Search', '¥0.10', '40 searches · 1 fetch'],
    ['deepseek-tokens-by-model', 'DeepSeek Flash', 'cache hit 2.0M · cache miss 150.0k · output 40.0k', '93% of input from the cache'],
    ['deepseek-tokens-by-model', 'DeepSeek V4 Pro', 'cache hit 0 · cache miss 1.0k · output 500', '0% of input from the cache'],
  ]);
  assert.equal(card.notes.find((note) => note.id === 'deepseek-spend').text, 'Estimated spend on this relay: ¥0.45 since 2026-10-20');
  assert.deepEqual(tokenSide(card), {
    // One figure: the three kinds DeepSeek counts, together.
    'deepseek-spend': { value: '2.2M tokens', hint: 'since 2026-10-20' },
    // Rows split by kind already.
    'deepseek-spend-by-model/DeepSeek Flash': { value: 'cache hit 2.0M · cache miss 150.0k · output 40.0k' },
    'deepseek-spend-by-model/DeepSeek V4 Pro': { value: 'cache hit 0 · cache miss 1.0k · output 500' },
  });
  // Searches are requests, not tokens.
  assert.deepEqual(moneyFigures(card), ['deepseek-balance-cny', 'deepseek-spend-by-model/Search']);
  assertNeverBoth(card);

  // With a monthly budget: its meter is money.
  const budgeted = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }], fetchedAt: '2026-10-21T12:00:00.000Z', cached: false },
    totals: DEEPSEEK_TOTALS,
    monthlyBudget: 5,
    monthlyBudgetCurrency: 'CNY',
    now: '2026-10-21T12:00:00.000Z',
  });
  assert.deepEqual(budgeted.meters.map((meter) => [meter.id, meter.unit, meter.money]), [
    ['deepseek-monthly-budget', 'cny', true],
  ]);

  // No turns: no spend figure to flip, and never a "0 tokens" beside nothing.
  const idle = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'USD', total: 3, granted: 1, toppedUp: 2 }], fetchedAt: '2026-10-21T12:00:00.000Z', cached: false },
    totals: { models: [] },
  });
  assert.deepEqual(tokenSide(idle), {});
  assert.deepEqual(moneyFigures(idle), ['deepseek-balance-usd']);
});

// ─── OpenAI API / Codex, Gemini API ─────────────────────────────────────────

const period = (costUsd, inputTokens) => ({ rows: 1, turnCount: 1, inputTokens, outputTokens: 200, cacheWriteTokens: null, cacheReadTokens: 3000, costUsd, unknownCostTokens: 0 });
const noTurns = () => ({ rows: 0, turnCount: 0, inputTokens: null, outputTokens: null, cacheWriteTokens: null, cacheReadTokens: null, costUsd: null, unknownCostTokens: 0 });
const bridgeGroup = (provider, today, month) => ({
  provider,
  billing: '',
  periods: { today: today ? period(...today) : noTurns(), month: month ? period(...month) : noTurns(), allTime: period(1, 1) },
  models: [],
  since: '2026-12-01',
  backfilled: { today: false, month: false, allTime: false },
  days: [],
});
const bridgeCards = (byProvider, settings = { enabled: true, monthlyCapUsd: 10 }) => buildModelBridgePlanCards({
  getModelBridgeSettings: () => settings,
  readPeriods: ({ provider }) => (byProvider[provider] ? { today: '2026-12-26', groups: [byProvider[provider]] } : { groups: [] }),
});

test('OpenAI API / Codex and Gemini API: today, this month and each path flip to all token kinds together; the cap stays money', () => {
  const cards = bridgeCards({
    'openai-api': bridgeGroup('openai-api', [0.25, 1000], [1.5, 40000]),
    'openai-codex': bridgeGroup('openai-codex', null, [2, 500000]),
    gemini: bridgeGroup('gemini', [0.1, 800], [0.4, 9000]),
  });
  const openai = cards.find((card) => card.provider === 'openai-api');
  assert.deepEqual(costSide(openai), [
    ['openai-api-spend-today', tEn('planUsage.modelBridge.today.label'), '$0.25', null],
    ['openai-api-spend-month', tEn('planUsage.modelBridge.month.label'), '$3.50', null],
    ['openai-api-spend-month-openai-api', 'OpenAI API · Claude Code engine (beta), this month', '$1.50', 'today $0.25'],
    ['openai-api-spend-month-openai-codex', 'OpenAI API · Codex engine, this month', '$2.00', 'today $0.00'],
  ]);
  assert.equal(openai.notes[0].text, 'Estimated spend today: $0.25');
  assert.deepEqual(tokenSide(openai), {
    // Input, output and cache reads (no cache writes reported): 1000 + 200 + 3000.
    'openai-api-spend-today': { value: '4.2k tokens' },
    'openai-api-spend-month': { value: '546.4k tokens' },
    'openai-api-spend-month-openai-api': { value: '43.2k tokens', hint: 'today 4.2k tokens' },
    // A path without turns today: none, said as that.
    'openai-api-spend-month-openai-codex': { value: '503.2k tokens', hint: 'today 0 tokens' },
  });
  assert.deepEqual(moneyFigures(openai), []);
  assert.deepEqual(moneyMeters(openai), ['openai-api-monthly-cap']);

  const gemini = cards.find((card) => card.provider === 'gemini');
  assert.deepEqual(costSide(gemini), [
    ['gemini-spend-today', tEn('planUsage.modelBridge.today.label'), '$0.10', null],
    ['gemini-spend-month', tEn('planUsage.modelBridge.month.label'), '$0.40', null],
  ]);
  assert.deepEqual(tokenSide(gemini), { 'gemini-spend-today': { value: '4k tokens' }, 'gemini-spend-month': { value: '12.2k tokens' } });
  assert.deepEqual(moneyMeters(gemini), ['gemini-monthly-cap']);

  // Turns that reported no token count: the figure stays money, marked; no turns at all is 0 tokens.
  const silent = { rows: 2, turnCount: 2, inputTokens: null, outputTokens: null, cacheWriteTokens: null, cacheReadTokens: null, costUsd: 0.5, unknownCostTokens: 0 };
  const uncounted = bridgeCards({ gemini: { ...bridgeGroup('gemini', null, null), periods: { today: noTurns(), month: silent, allTime: silent } } }, { enabled: true })
    .find((card) => card.provider === 'gemini');
  assert.deepEqual(tokenSide(uncounted), { 'gemini-spend-today': { value: '0 tokens' } });
  assert.deepEqual(moneyFigures(uncounted), ['gemini-spend-month']);
});

// ─── Cards without a spend figure of their own ──────────────────────────────

test('OpenAI images: every figure is vendor dollars, marked; the Gemini plan and Codex plan cards have no money figure', () => {
  const images = buildOpenAIImagePlanCard({
    state: {
      day: '2026-08-08', capUsd: 5, spentUsd: 4, reservedUsd: 0.1, estimatedUsd: 0.2, unknownPriceUsd: 0,
      monthUsd: 7.8, ratio: 0.82, warning: true, reached: false, allowedToday: false, allowedAt: null,
    },
    configured: true,
  });
  assert.deepEqual(costSide(images), [
    ['openai-images-today', 'Today', 'USD 4.10', 'USD 0.10 in progress · USD 0.20 estimated'],
    ['openai-images-month', tEn('planUsage.openaiImage.month.label'), 'USD 7.80', null],
    ['openai-images-override', tEn('planUsage.openaiImage.override.label'), 'off', null],
  ]);
  assert.deepEqual(tokenSide(images), {});
  assert.deepEqual(moneyFigures(images), ['openai-images-today', 'openai-images-month']);
  assert.deepEqual(moneyMeters(images), ['openai-images-daily-cap']);

  const geminiPlan = buildGeminiPlanCard({
    enabled: true,
    quota: {
      ok: true,
      checkedAt: '2031-01-01T10:00:00.000Z',
      note: 'Plus has a weekly limit.',
      buckets: [{ id: 'gemini-weekly', name: 'Gemini weekly', window: 'weekly', remainingFraction: 0.375, resetAt: '2031-01-08T00:00:00.000Z' }],
    },
  });
  const codexPlan = buildCodexPlanCard({ enabled: true, hasTurns: true });
  for (const card of [geminiPlan, codexPlan]) {
    assert.deepEqual(tokenSide(card), {}, card.provider);
    assert.deepEqual(moneyFigures(card), [], card.provider);
    assert.deepEqual(moneyMeters(card), [], card.provider);
  }
});

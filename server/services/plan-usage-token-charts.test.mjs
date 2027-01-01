import test from 'node:test';
import assert from 'node:assert/strict';

import { buildTokenCharts } from './plan-usage-token-charts.mjs';
import { escapeRe, tEn } from '../public/app/i18n-test-helper.mjs';

// Counts and costs are made up. Today is Nov 15: the 7 days start Nov 9, the
// 30 Oct 17, the 90 Aug 18.
const TODAY = '2026-11-15';

function row(day, model, { input = null, output = null, cacheWrite = null, cacheRead = null, cost = null, unknown = 0, backfill = false } = {}) {
  return {
    day,
    model,
    inputTokens: input,
    outputTokens: output,
    cacheWriteTokens: cacheWrite,
    cacheReadTokens: cacheRead,
    reasoningTokens: null,
    costUsd: cost,
    unknownCostTokens: unknown,
    turnCount: 1,
    backfill,
  };
}

const groupOf = (provider, days, { billing = '', since = days.map((entry) => entry.day).sort()[0] } = {}) => ({ provider, billing, since, days });
const byId = (charts) => Object.fromEntries(charts.map((chart) => [chart.id, chart]));
const itemTotal = (item) => Object.values(item.values).reduce((sum, value) => sum + value, 0);
const chartTotal = (chart) => chart.items.reduce((sum, item) => sum + itemTotal(item), 0);
const round = (value) => Math.round(value * 1e9) / 1e9;

// The catalog's texts the charts are named and noted with.
const ESTIMATE = { estimate: tEn('planUsage.tokenCharts.geminiEstimate') };
const NAME = {
  dailySpend: tEn('planUsage.tokenCharts.name.dailySpend'),
  moneyShares: tEn('planUsage.tokenCharts.name.moneyShares'),
  dailyTokens: tEn('planUsage.tokenCharts.name.dailyTokens'),
  tokenShares: tEn('planUsage.tokenCharts.name.tokenShares'),
  dailyApi: tEn('planUsage.tokenCharts.name.dailyApi'),
  sharesApi: tEn('planUsage.tokenCharts.name.sharesApi'),
  dailyApiEstimate: tEn('planUsage.tokenCharts.name.dailyApiEstimate', ESTIMATE),
  sharesApiEstimate: tEn('planUsage.tokenCharts.name.sharesApiEstimate', ESTIMATE),
};
const win = (name, days) => tEn('planUsage.tokenCharts.windowLabel', { name: NAME[name], days });
const winOwn = (name, days, key) => tEn('planUsage.tokenCharts.windowLabelOwnKey', { name: NAME[name], days, key });
const windowItem = (days) => tEn('planUsage.tokenCharts.windowItem', { days });
const since = (day) => tEn('planUsage.tokenCharts.countingSince', { day });
const unpricedTokens = (tokens) => tEn('planUsage.tokenCharts.unpricedTokens', { tokens });
const unpricedModels = (model, tokens) => tEn('planUsage.tokenCharts.unpricedModels', { models: tEn('planUsage.tokenCharts.unpricedModel', { model, tokens }) });
const oneUnpricedModel = tEn('planUsage.tokenCharts.unpricedModelCount', { count: 1 });
const TWIN_NOTE = tEn('planUsage.tokenCharts.twinNote');
const BACKFILL_NOTE = tEn('planUsage.tokenCharts.backfillNote');

// One day in each window's own stretch: Nov 12 (7), Oct 20 (30), Sep 1 (90).
const SPREAD = [
  row('2026-11-12', 'm', { input: 100, output: 10, cost: 1 }),
  row('2026-10-20', 'm', { input: 200, output: 20, cost: 2 }),
  row('2026-09-01', 'm', { input: 400, output: 40, cost: 4 }),
];

test('per provider: money on the tabs whose turns carry a cost, tokens on Copilot and Cursor', () => {
  const cases = [
    ['claude-api', 'usd', 'claude-api-daily-spend-30d', win('dailySpend', 30), 'claude-api-spend-shares-30d', win('moneyShares', 30)],
    ['grok', 'usd', 'grok-daily-spend-30d', win('dailySpend', 30), 'grok-spend-shares-30d', win('moneyShares', 30)],
    ['openai', 'usd', 'openai-daily-spend-30d', win('dailySpend', 30), 'openai-spend-shares-30d', win('moneyShares', 30)],
    ['claude', 'usd', 'claude-daily-spend-30d', win('dailyApi', 30), 'claude-spend-shares-30d', win('sharesApi', 30)],
    ['claude-cloud', 'usd', 'claude-cloud-daily-spend-30d', win('dailyApi', 30), 'claude-cloud-spend-shares-30d', win('sharesApi', 30)],
    ['gemini-plan', 'usd', 'gemini-plan-daily-spend-30d', win('dailyApiEstimate', 30), 'gemini-plan-spend-shares-30d', win('sharesApiEstimate', 30)],
    ['github', 'tokens', 'github-daily-tokens-30d', win('dailyTokens', 30), 'github-token-shares-30d', win('tokenShares', 30)],
    ['cursor', 'tokens', 'cursor-daily-tokens-30d', win('dailyTokens', 30), 'cursor-token-shares-30d', win('tokenShares', 30)],
  ];
  for (const [provider, unit, dailyId, dailyLabel, splitId, splitLabel] of cases) {
    const charts = byId(buildTokenCharts(groupOf(provider, SPREAD), { today: TODAY }));
    const daily = charts[dailyId];
    const split = charts[splitId];
    assert.ok(daily && split, provider);
    assert.deepEqual([daily.kind, daily.unit, daily.label, split.kind, split.unit, split.label], ['columns', unit, dailyLabel, 'share', unit, splitLabel], provider);
  }
  const claude = byId(buildTokenCharts(groupOf('claude', SPREAD), { today: TODAY }));
  assert.match(claude['claude-daily-spend-30d'].note, new RegExp(`^${escapeRe(tEn('planUsage.tokenCharts.figure.apiPrices'))}`));
  assert.match(byId(buildTokenCharts(groupOf('claude-api', SPREAD), { today: TODAY }))['claude-api-daily-spend-30d'].note, new RegExp(`^${escapeRe(tEn('planUsage.tokenCharts.figure.claudeApi'))}`));
  assert.match(byId(buildTokenCharts(groupOf('github', SPREAD), { today: TODAY }))['github-daily-tokens-30d'].note, new RegExp(`^${escapeRe(tEn('planUsage.tokenCharts.figure.noCostPerTurn', { who: 'Copilot' }))}`));
  // Tokens: all four kinds summed, cache reads included.
  const cursor = byId(buildTokenCharts(groupOf('cursor', [row('2026-11-15', 'm', { input: 1, output: 2, cacheWrite: 3, cacheRead: 4, cost: 9 })]), { today: TODAY }));
  assert.deepEqual(cursor['cursor-daily-tokens-7d'].items.at(-1).values, { 'model:m': 10 });
});

test('per window: 7, 30 and 90 columns, oldest first, empty days at 0, ids unique', () => {
  const charts = buildTokenCharts(groupOf('grok', SPREAD), { today: TODAY });
  assert.deepEqual(charts.map((chart) => [chart.id, chart.windowDays, chart.items.length]), [
    ['grok-daily-spend-7d', 7, 7],
    ['grok-spend-shares-7d', 7, 1],
    ['grok-daily-spend-30d', 30, 30],
    ['grok-spend-shares-30d', 30, 1],
    ['grok-daily-spend-90d', 90, 90],
    ['grok-spend-shares-90d', 90, 1],
  ]);
  const [week, , month, , quarter] = charts;
  assert.deepEqual([week.items[0].key, week.items[0].label, week.items.at(-1).key, week.items.at(-1).label], ['2026-11-09', 'Nov 9', '2026-11-15', 'Nov 15']);
  assert.equal(month.items[0].key, '2026-10-17');
  assert.equal(quarter.items[0].key, '2026-08-18');
  // Every day is there once, in order, and a day without turns is 0.
  assert.deepEqual(quarter.items.map((item) => item.key), [...quarter.items.map((item) => item.key)].sort());
  assert.equal(new Set(quarter.items.map((item) => item.key)).size, 90);
  assert.deepEqual(month.items.find((item) => item.key === '2026-11-01').values, { 'model:m': 0 });
  assert.deepEqual([chartTotal(week), chartTotal(month), chartTotal(quarter)], [1, 3, 7]);
  // A DST change inside the window neither drops nor doubles a day.
  assert.deepEqual(month.items.filter((item) => item.key >= '2026-10-24' && item.key <= '2026-10-26').map((item) => item.label), ['Oct 24', 'Oct 25', 'Oct 26']);
  // Unique across windows and groups (an own key's carry its billing).
  const all = [...charts, ...buildTokenCharts(groupOf('grok', SPREAD, { billing: 'byok-openai' }), { today: TODAY })];
  assert.equal(new Set(all.map((chart) => chart.id)).size, all.length);
});

test('a window with nothing in it has no charts; 90 days with nothing, none at all', () => {
  const older = [row('2026-10-20', 'm', { input: 5, cost: 0.5 })];
  assert.deepEqual(buildTokenCharts(groupOf('grok', older), { today: TODAY }).map((chart) => chart.windowDays), [30, 30, 90, 90]);
  // 90 days back and earlier: out of every window.
  assert.deepEqual(buildTokenCharts(groupOf('grok', [row('2026-08-17', 'm', { input: 5, cost: 0.5 })]), { today: TODAY }), []);
  assert.deepEqual(buildTokenCharts(groupOf('grok', []), { today: TODAY }), []);
  assert.deepEqual(buildTokenCharts({ provider: 'grok', billing: '' }, { today: TODAY }), []);
  assert.deepEqual(buildTokenCharts(groupOf('grok', older), { today: 'not a day' }), []);
  // A day after today (a clock change) is not drawn.
  assert.deepEqual(buildTokenCharts(groupOf('grok', [row('2026-11-16', 'm', { input: 5, cost: 0.5 })]), { today: TODAY }), []);
});

test('series: every model of the 90 days, largest first, the same in every window and in both charts', () => {
  const four = ['d', 'c', 'b', 'a'].map((model) => row('2026-11-15', model, { input: 1, cost: 1 }));
  assert.deepEqual(buildTokenCharts(groupOf('grok', four), { today: TODAY })[0].series.map((entry) => entry.label), ['a', 'b', 'c', 'd']);
  // Five: all of them, by their 90 days (e's cost is all before the 30
  // days, yet it keeps its place, so its colour, there too).
  const five = [
    row('2026-11-15', 'a', { cost: 1 }),
    row('2026-11-15', 'b', { cost: 5 }),
    row('2026-11-15', 'c', { cost: 2 }),
    row('2026-11-15', 'd', { cost: 6 }),
    row('2026-09-01', 'e', { cost: 9 }),
  ];
  const charts = buildTokenCharts(groupOf('grok', five), { today: TODAY });
  const dailies = charts.filter((chart) => chart.kind === 'columns');
  assert.equal(dailies.length, 3);
  for (const chart of dailies) {
    assert.deepEqual(chart.series.map((entry) => entry.key), ['model:e', 'model:d', 'model:b', 'model:c', 'model:a'], chart.id);
  }
  assert.deepEqual(dailies[0].items.at(-1).values, { 'model:e': 0, 'model:d': 6, 'model:b': 5, 'model:c': 2, 'model:a': 1 });
  // The split is one line cut into the same series, so in the same colours.
  assert.equal(charts[1].kind, 'share');
  assert.deepEqual(charts[1].series, dailies[0].series);
  assert.deepEqual(charts[1].items, [{ key: 'last-7d', label: windowItem(7), values: { 'model:e': 0, 'model:d': 6, 'model:b': 5, 'model:c': 2, 'model:a': 1 } }]);
  // A dated and an undated id with one name are one series and one bar.
  const label = (model) => (model.startsWith('claude-opus-5-5') ? 'Opus 5.5' : model);
  const merged = buildTokenCharts(groupOf('claude', [
    row('2026-11-15', 'claude-opus-5-5', { cost: 1 }),
    row('2026-11-15', 'claude-opus-5-5-20261101', { cost: 2 }),
  ]), { today: TODAY, modelLabel: label });
  assert.deepEqual(merged[0].series, [{ key: 'model:Opus 5.5', label: 'Opus 5.5' }]);
  assert.deepEqual(merged[0].items.at(-1).values, { 'model:Opus 5.5': 3 });
  assert.deepEqual(merged[1].items, [{ key: 'last-7d', label: windowItem(7), values: { 'model:Opus 5.5': 3 } }]);
});

test('the split adds up to the daily chart over the same window, money and tokens', () => {
  const rows = [
    row('2026-11-14', 'a', { input: 10, output: 5, cacheRead: 100, cost: 0.25 }),
    row('2026-11-14', 'b', { input: 3, output: 1, cacheWrite: 7, cost: 0.003 }),
    row('2026-10-30', 'a', { input: 20, output: 2, cacheRead: 50, cost: 1.5 }),
    row('2026-09-10', 'c', { input: 1, output: 1, cost: null }),
  ];
  for (const provider of ['claude-api', 'cursor']) {
    const charts = buildTokenCharts(groupOf(provider, rows), { today: TODAY });
    for (const days of [7, 30, 90]) {
      const [daily, split] = charts.filter((chart) => chart.windowDays === days);
      assert.equal(round(chartTotal(split)), round(chartTotal(daily)), `${provider} ${days}`);
    }
  }
  const cursor = byId(buildTokenCharts(groupOf('cursor', rows), { today: TODAY }));
  assert.equal(chartTotal(cursor['cursor-token-shares-7d']), 126);
});

test('cost: NULL counts 0 and the unpriced tokens are named; a cost tab without any cost charts tokens', () => {
  // Claude: a turn without a known cost basis books its tokens as unknown.
  const claude = byId(buildTokenCharts(groupOf('claude', [
    row('2026-11-15', 'opus', { input: 1000, output: 200, cost: 0.5, unknown: 12_300 }),
  ]), { today: TODAY }));
  assert.match(claude['claude-daily-spend-7d'].note, new RegExp(`${escapeRe(unpricedTokens('12.3k'))}$`));
  // Grok: a day with tokens and no cost counts 0, and its tokens are named.
  const grok = byId(buildTokenCharts(groupOf('grok', [
    row('2026-11-14', 'grok-5', { input: 900, output: 100, cost: 0.2 }),
    row('2026-11-15', 'grok-5', { input: 4000, output: 600, cost: null }),
    row('2026-11-15', 'grok-mini', { input: 50, output: 5, cost: null }),
  ]), { today: TODAY }));
  const daily = grok['grok-daily-spend-7d'];
  assert.deepEqual(daily.items.at(-1).values, { 'model:grok-5': 0 });
  assert.equal(daily.note, `${tEn('planUsage.tokenCharts.figure.grok')} ${since('Nov 14')} ${unpricedTokens('4.7k')}`);
  // The split gives the model without a cost no part and counts it.
  const split = grok['grok-spend-shares-7d'];
  assert.deepEqual(split.items.map((item) => item.values), [{ 'model:grok-5': 0.2 }]);
  assert.equal(split.note, oneUnpricedModel);
  // No cost in the 90 days at all: tokens, with a note saying why.
  const fallback = byId(buildTokenCharts(groupOf('grok', [row('2026-11-15', 'grok-5', { input: 10, output: 2 })]), { today: TODAY }));
  assert.equal(fallback['grok-daily-tokens-7d'].unit, 'tokens');
  assert.match(fallback['grok-daily-tokens-7d'].note, new RegExp(`^${escapeRe(tEn('planUsage.tokenCharts.figure.noCostReported', { who: 'Grok' }))}`));
  assert.ok(fallback['grok-token-shares-7d']);
});

test('Gemini plan: the estimate at API prices with its note; each model without a price named with its tokens', () => {
  const charts = byId(buildTokenCharts(groupOf('gemini-plan', [
    row('2026-11-14', 'gemini-4-neon-high', { input: 1000, output: 200, cost: 0.006 }),
    row('2026-11-15', 'gemini-4-neon-high', { input: 2000, output: 100, cost: 0.0075 }),
    row('2026-11-15', 'gemini-9-ultra-high', { input: 1200, output: 34, unknown: 1234 }),
  ]), { today: TODAY }));
  const daily = charts['gemini-plan-daily-spend-7d'];
  assert.deepEqual([daily.unit, daily.label], ['usd', win('dailyApiEstimate', 7)]);
  assert.equal(daily.note, [
    tEn('planUsage.tokenCharts.figure.geminiPlan', ESTIMATE),
    since('Nov 14'),
    unpricedTokens('1.2k'),
    unpricedModels('gemini-9-ultra-high', '1.2k'),
  ].join(' '));
  assert.deepEqual(daily.items.at(-1).values, { 'model:gemini-4-neon-high': 0.0075 });
  const split = charts['gemini-plan-spend-shares-7d'];
  assert.equal(split.label, win('sharesApiEstimate', 7));
  assert.equal(split.note, `${oneUnpricedModel} ${unpricedModels('gemini-9-ultra-high', '1.2k')}`);
  // The token twin is the Claude tabs' own, the unpriced model in it too.
  assert.deepEqual(daily.tokens.series.map((entry) => entry.key), ['model:gemini-4-neon-high', 'model:gemini-9-ultra-high']);
  assert.equal(daily.tokens.note, `${TWIN_NOTE} ${since('Nov 14')}`);
  // A day before the estimates began has no cost and is not named.
  const early = byId(buildTokenCharts(groupOf('gemini-plan', [
    row('2026-11-14', 'gemini-4-neon-high', { input: 500 }),
    row('2026-11-15', 'gemini-4-neon-high', { input: 1000, cost: 0.003 }),
  ]), { today: TODAY }));
  assert.equal(early['gemini-plan-spend-shares-7d'].note, null);
  assert.doesNotMatch(early['gemini-plan-daily-spend-7d'].note, new RegExp(escapeRe(tEn('planUsage.tokenCharts.unpricedModels', { models: '' }).replace(/\.$/, '').trim())));
  // Only unpriced models in the 90 days: tokens, each model named.
  const none = byId(buildTokenCharts(groupOf('gemini-plan', [row('2026-11-15', 'gemini-9-ultra-high', { input: 80, output: 20, unknown: 100 })]), { today: TODAY }));
  const tokens = none['gemini-plan-daily-tokens-7d'];
  assert.equal(tokens.unit, 'tokens');
  assert.equal(tokens.note, [
    tEn('planUsage.tokenCharts.figure.noEstimate', { who: tEn('planUsage.tokenCharts.provider.geminiPlan') }),
    since('Nov 15'),
    unpricedModels('gemini-9-ultra-high', '100'),
  ].join(' '));
  assert.equal(none['gemini-plan-token-shares-7d'].note, unpricedModels('gemini-9-ultra-high', '100'));
});

test('the tokens split: one line by model, all four kinds of tokens; copied days say their input holds cache writes', () => {
  const charts = byId(buildTokenCharts(groupOf('cursor', [
    row('2026-11-15', 'composer-2', { input: 10, output: 2, cacheRead: 30 }),
  ]), { today: TODAY }));
  const split = charts['cursor-token-shares-7d'];
  assert.deepEqual(split.series, [{ key: 'model:composer-2', label: 'composer-2' }]);
  assert.deepEqual(split.items, [{ key: 'last-7d', label: windowItem(7), values: { 'model:composer-2': 42 } }]);
  assert.equal(split.note, null);
  // Claude API copied days without any cost fall back to tokens, and the
  // split names the copied days; a window without them does not.
  const copied = byId(buildTokenCharts(groupOf('claude-api', [
    row('2026-10-20', 'sonnet', { input: 500, output: 10, backfill: true }),
    row('2026-11-15', 'sonnet', { input: 5, output: 1, cacheWrite: 4 }),
  ]), { today: TODAY }));
  assert.equal(copied['claude-api-token-shares-30d'].note, BACKFILL_NOTE);
  assert.equal(copied['claude-api-token-shares-7d'].note, null);
});

test('an own key: its own ids and label, none of the plan\'s figures', () => {
  const plan = groupOf('github', [row('2026-11-15', 'gpt-5.5', { input: 100, output: 10 })]);
  const key = groupOf('github', [row('2026-11-15', 'gpt-5.5', { input: 7, output: 1 })], { billing: 'byok-openai' });
  const charts = byId(buildTokenCharts(key, { today: TODAY }));
  assert.deepEqual(Object.keys(charts), [
    'github-daily-tokens-byok-openai-7d', 'github-token-shares-byok-openai-7d',
    'github-daily-tokens-byok-openai-30d', 'github-token-shares-byok-openai-30d',
    'github-daily-tokens-byok-openai-90d', 'github-token-shares-byok-openai-90d',
  ]);
  const daily = charts['github-daily-tokens-byok-openai-30d'];
  assert.equal(daily.label, winOwn('dailyTokens', 30, 'OpenAI'));
  assert.equal(charts['github-token-shares-byok-openai-30d'].label, winOwn('tokenShares', 30, 'OpenAI'));
  assert.match(daily.note, new RegExp(`^${escapeRe(tEn('planUsage.tokenCharts.figure.noCostPerTurn', { who: tEn('planUsage.tokenCharts.ownKeyWho', { key: 'OpenAI' }) }))}`));
  assert.equal(chartTotal(daily), 8);
  assert.equal(chartTotal(byId(buildTokenCharts(plan, { today: TODAY }))['github-daily-tokens-30d']), 110);
  // OpenAI images book under billing "image": not an own key, so no "own" label.
  const images = buildTokenCharts(groupOf('openai', [row('2026-11-15', 'gpt-image-2', { cost: 0.04 })], { billing: 'image' }), { today: TODAY });
  assert.deepEqual([images[0].id, images[0].label], ['openai-daily-spend-image-7d', win('dailySpend', 7)]);
});

test('"Counting since" only when the first day is inside that window', () => {
  const charts = byId(buildTokenCharts(groupOf('grok', [row('2026-11-12', 'm', { cost: 1 })], { since: '2026-10-29' }), { today: TODAY }));
  assert.doesNotMatch(charts['grok-daily-spend-7d'].note, new RegExp(escapeRe(since('Oct 29'))));
  assert.match(charts['grok-daily-spend-30d'].note, new RegExp(escapeRe(since('Oct 29'))));
  assert.match(charts['grok-daily-spend-90d'].note, new RegExp(escapeRe(since('Oct 29'))));
  // The first day on the window's first day: the window is full.
  const full = byId(buildTokenCharts(groupOf('grok', [row('2026-11-12', 'm', { cost: 1 })], { since: '2026-11-09' }), { today: TODAY }));
  assert.doesNotMatch(full['grok-daily-spend-7d'].note, new RegExp(escapeRe(since('Nov 9'))));
});

// Two models over two days of the 7 days, one day before them, and a model
// that ran tokens without a cost. Tokens per row: input + output + cache
// write + cache read.
const TWIN_ROWS = [
  row('2026-11-14', 'big', { input: 100, output: 20, cacheWrite: 30, cacheRead: 400, cost: 2 }),
  row('2026-11-14', 'small', { input: 10, output: 2, cacheWrite: 3, cacheRead: 40, cost: 0.5 }),
  row('2026-11-15', 'big', { input: 1000, output: 200, cacheWrite: 300, cacheRead: 4000, cost: 3 }),
  row('2026-11-15', 'free', { input: 7, output: 1, cacheRead: 2, cost: null }),
  row('2026-10-20', 'small', { input: 50, output: 5, cost: 1 }),
];

test('token twin: every kind of money tab carries one per money chart, the four kinds summed by model over the same days', () => {
  const cases = [
    // A subscription at API prices, an API key, the model-bridge tabs, Codex.
    ['claude', 'dailyApi'],
    ['claude-cloud', 'dailyApi'],
    ['gemini-plan', 'dailyApiEstimate'],
    ['claude-api', 'dailySpend'],
    ['grok', 'dailySpend'],
    ['openai-api', 'dailySpend'],
    ['gemini', 'dailySpend'],
    ['openai-codex', 'dailySpend'],
  ];
  for (const [provider, moneyName] of cases) {
    const charts = buildTokenCharts(groupOf(provider, TWIN_ROWS), { today: TODAY });
    assert.equal(charts.length, 6, provider);
    for (const chart of charts) {
      // The money chart is in money, its twin in tokens: same kind, same window.
      assert.equal(chart.unit, 'usd', chart.id);
      assert.ok(chart.tokens, chart.id);
      assert.deepEqual([chart.tokens.kind, chart.tokens.unit, chart.tokens.windowDays], [chart.kind, 'tokens', chart.windowDays], chart.id);
      // The same buckets: every day of the money chart, in its order.
      assert.deepEqual(chart.tokens.items.map((item) => [item.key, item.label]), chart.items.map((item) => [item.key, item.label]), chart.id);
      // The money series first and in their order, then the model without a cost.
      assert.deepEqual(chart.series.map((entry) => entry.key), ['model:big', 'model:small'], chart.id);
      assert.deepEqual(chart.tokens.series, [...chart.series, { key: 'model:free', label: 'free' }], chart.id);
      assert.equal('tokensNote' in chart, false, chart.id);
      assert.equal('tokens' in chart.tokens || 'tokensNote' in chart.tokens, false, chart.id);
    }
    const byChart = byId(charts);
    const daily = byChart[`${provider}-daily-spend-7d`];
    assert.equal(daily.label, win(moneyName, 7), provider);
    assert.deepEqual([daily.tokens.id, daily.tokens.label], [`${provider}-daily-tokens-7d`, win('dailyTokens', 7)], provider);
    assert.deepEqual(daily.tokens.items.slice(-2), [
      { key: '2026-11-14', label: 'Nov 14', values: { 'model:big': 550, 'model:small': 55, 'model:free': 0 } },
      { key: '2026-11-15', label: 'Nov 15', values: { 'model:big': 5500, 'model:small': 0, 'model:free': 10 } },
    ], provider);
    assert.equal(daily.tokens.note, TWIN_NOTE, provider);
    const split = byChart[`${provider}-spend-shares-7d`];
    assert.deepEqual(split.tokens, {
      id: `${provider}-token-shares-7d`,
      label: win('tokenShares', 7),
      kind: 'share',
      unit: 'tokens',
      series: [{ key: 'model:big', label: 'big' }, { key: 'model:small', label: 'small' }, { key: 'model:free', label: 'free' }],
      items: [{ key: 'last-7d', label: windowItem(7), values: { 'model:big': 6050, 'model:small': 55, 'model:free': 10 } }],
      note: null,
      summary: null,
      windowDays: 7,
    }, provider);
    // The longer window holds the earlier day too; split and daily agree.
    assert.equal(chartTotal(byChart[`${provider}-daily-spend-30d`].tokens), 6170, provider);
    assert.equal(chartTotal(byChart[`${provider}-spend-shares-30d`].tokens), 6170, provider);
    assert.equal(chartTotal(byChart[`${provider}-daily-spend-90d`].tokens), 6170, provider);
  }
});

test('token twin: the money charts themselves are what they were without it', () => {
  const charts = buildTokenCharts(groupOf('claude-api', TWIN_ROWS), { today: TODAY });
  const { tokens: dailyTwin, ...daily } = charts[0];
  assert.ok(dailyTwin);
  assert.deepEqual(daily, {
    id: 'claude-api-daily-spend-7d',
    label: win('dailySpend', 7),
    kind: 'columns',
    unit: 'usd',
    series: [{ key: 'model:big', label: 'big' }, { key: 'model:small', label: 'small' }],
    items: [
      ...['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13'].map((day) => ({ key: day, label: `Nov ${Number(day.slice(-2))}`, values: { 'model:big': 0, 'model:small': 0 } })),
      { key: '2026-11-14', label: 'Nov 14', values: { 'model:big': 2, 'model:small': 0.5 } },
      { key: '2026-11-15', label: 'Nov 15', values: { 'model:big': 3, 'model:small': 0 } },
    ],
    note: `${tEn('planUsage.tokenCharts.figure.claudeApi')} ${unpricedTokens('10')}`,
    summary: null,
    windowDays: 7,
  });
  const { tokens: splitTwin, ...split } = charts[1];
  assert.ok(splitTwin);
  assert.deepEqual(split, {
    id: 'claude-api-spend-shares-7d',
    label: win('moneyShares', 7),
    kind: 'share',
    unit: 'usd',
    series: [{ key: 'model:big', label: 'big' }, { key: 'model:small', label: 'small' }],
    items: [{ key: 'last-7d', label: windowItem(7), values: { 'model:big': 5, 'model:small': 0.5 } }],
    note: oneUnpricedModel,
    summary: null,
    windowDays: 7,
  });
  assert.equal(chartTotal(charts[4]), 6.5);
});

test('token twin: its notes say since when and name the copied days; an own key names itself', () => {
  const charts = byId(buildTokenCharts(groupOf('claude-api', [
    row('2026-10-20', 'sonnet', { input: 500, output: 10, cost: 1, backfill: true }),
    row('2026-11-15', 'sonnet', { input: 5, output: 1, cacheWrite: 4, cost: 0.1 }),
  ]), { today: TODAY }));
  assert.equal(charts['claude-api-daily-spend-7d'].tokens.note, TWIN_NOTE);
  assert.equal(charts['claude-api-daily-spend-30d'].tokens.note, `${TWIN_NOTE} ${since('Oct 20')}`);
  assert.equal(charts['claude-api-spend-shares-7d'].tokens.note, null);
  assert.equal(charts['claude-api-spend-shares-30d'].tokens.note, BACKFILL_NOTE);
  const own = byId(buildTokenCharts(groupOf('grok', [row('2026-11-15', 'm', { input: 7, output: 1, cost: 0.2 })], { billing: 'byok-openai' }), { today: TODAY }));
  assert.deepEqual(
    [own['grok-daily-spend-byok-openai-7d'].tokens.id, own['grok-daily-spend-byok-openai-7d'].tokens.label],
    ['grok-daily-tokens-byok-openai-7d', winOwn('dailyTokens', 7, 'OpenAI')],
  );
  assert.deepEqual(
    [own['grok-spend-shares-byok-openai-7d'].tokens.id, own['grok-spend-shares-byok-openai-7d'].tokens.label],
    ['grok-token-shares-byok-openai-7d', winOwn('tokenShares', 7, 'OpenAI')],
  );
});

test('token twin: none on a tab whose charts are tokens, none for a window without tokens; the image tab says its figures stay in money', () => {
  // Tokens already: Copilot, Cursor, and a cost tab whose turns carried no cost.
  for (const group of [
    groupOf('github', TWIN_ROWS),
    groupOf('cursor', TWIN_ROWS),
    groupOf('grok', [row('2026-11-15', 'grok-5', { input: 10, output: 2 })]),
  ]) {
    const charts = buildTokenCharts(group, { today: TODAY });
    assert.ok(charts.length, group.provider);
    for (const chart of charts) {
      assert.equal(chart.unit, 'tokens', chart.id);
      assert.equal('tokens' in chart || 'tokensNote' in chart, false, chart.id);
    }
  }
  // A cost without tokens in the 7 days: the money chart stands alone there.
  const partly = byId(buildTokenCharts(groupOf('grok', [
    row('2026-11-15', 'm', { cost: 1 }),
    row('2026-10-20', 'm', { input: 30, output: 3, cost: 2 }),
  ]), { today: TODAY }));
  assert.equal('tokens' in partly['grok-daily-spend-7d'], false);
  assert.equal('tokens' in partly['grok-spend-shares-7d'], false);
  assert.equal(chartTotal(partly['grok-daily-spend-30d'].tokens), 33);
  // OpenAI images: a price per image and no tokens.
  const images = buildTokenCharts(groupOf('openai', [row('2026-11-15', 'gpt-image-2', { cost: 0.04 })], { billing: 'image' }), { today: TODAY });
  assert.equal(images.length, 6);
  for (const chart of images) {
    assert.equal('tokens' in chart, false, chart.id);
    assert.equal(chart.tokensNote, tEn('planUsage.tokenCharts.imageTokensNote'), chart.id);
  }
});

test('buildTokenCharts threads the locale: en and no locale agree, pt falls back to English', () => {
  for (const group of [
    groupOf('gemini-plan', [row('2026-11-14', 'a', { input: 10, output: 1, cost: 0.5 }), row('2026-11-15', 'b', { input: 5, output: 1, unknown: 6 })]),
    groupOf('github', SPREAD, { billing: 'byok-openai', since: '2026-10-01' }),
    groupOf('openai', [row('2026-11-15', 'gpt-image-2', { cost: 0.04 })], { billing: 'image' }),
  ]) {
    const plain = buildTokenCharts(group, { today: TODAY });
    assert.ok(plain.length, group.provider);
    assert.deepEqual(buildTokenCharts(group, { today: TODAY, locale: 'en' }), plain, group.provider);
    assert.deepEqual(buildTokenCharts(group, { today: TODAY, locale: 'pt' }), plain, group.provider);
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEEPSEEK_HOLIDAY_NOTE,
  DEEPSEEK_SEARCH_NOTE,
  shownBalances,
  DEEPSEEK_TOP_UP_URL,
  DEEPSEEK_USAGE_URL,
  buildDeepSeekPlanCard,
  deepseekPeakInfo,
  formatDeepSeekWait,
  deepseekStartingBalanceNote,
  deepseekStartingBalanceCurrency,
  deepseekStartingBalanceState,
  formatDeepSeekMoney,
  normalizeDeepSeekUsageReport,
  overlayDeepSeekActuals,
} from './plan-usage-deepseek.mjs';
import { createDeepSeekBalanceService } from './deepseek-balance-service.mjs';
import { renderPlanUsageHtml, utilizationColor } from '../public/app/plan-usage-view.mjs';
import { escapeHtml } from '../public/app/context-usage-view.mjs';
import { tServer } from '../i18n.mjs';
import { escapeRe, tEn } from '../public/app/i18n-test-helper.mjs';

// The DeepSeek peak bar's texts, each from the catalog.
const WAIT_UNITS = { d: 'providers.deepseek.waitDays', h: 'providers.deepseek.waitHours', m: 'providers.deepseek.waitMinutes' };
const wait = (text) => text.split(' ').map((part) => tEn(WAIT_UNITS[part.slice(-1)], { count: Number(part.slice(0, -1)) })).join(' ');
const offPeakIn = (text) => tEn('providers.deepseek.untilOffPeak', { wait: wait(text) });
const peakNowAlt = (subtitle, list, last) => `${tEn('providers.deepseek.peakNowAlt', { subtitle })} ${tEn('providers.deepseek.peakHoursToday', { windows: tEn('providers.deepseek.listAnd', { list, last }) })}`;
const LOCAL_DAY = escapeRe(tEn('providers.deepseek.legendLocalDay'));

const TEST_KEY = 'sk-test-0000000000000000';
const FETCHED_AT = '2026-10-21T12:00:00.000Z';

const TOTALS = {
  models: [
    { model: 'deepseek-flash', hitTokens: 2_000_000, missTokens: 150_000, outputTokens: 40_000, turnCount: 12, costUsd: 0.0525, costCny: 0.35, firstSeenAt: '2026-10-20T08:00:00.000Z', lastSeenAt: '2026-10-21T11:00:00.000Z' },
    { model: 'deepseek-v4-pro', hitTokens: 0, missTokens: 1000, outputTokens: 500, turnCount: 1, costUsd: 0.0006, costCny: 0.0042, firstSeenAt: '2026-10-21T09:00:00.000Z', lastSeenAt: '2026-10-21T09:00:00.000Z' },
  ],
};

const noteText = (card, id) => card.notes.find((note) => note.id === id)?.text || null;
const rows = (card, id) => card.details.find((section) => section.id === id)?.rows || [];

// The card's English, composed as the card composes it.
const balanceLine = (currency, total, toppedUp, granted, readAt = null) => `${tEn('planUsage.deepseek.balance.text', { currency, total })}`
  + ` (${tEn('planUsage.deepseek.balance.toppedUp', { amount: toppedUp })}, ${tEn('planUsage.deepseek.balance.granted', { amount: granted })})`
  + (readAt ? `, ${tEn('planUsage.deepseek.balance.asRead', { time: readAt })}` : '');
const sinceText = (day) => tEn('planUsage.deepseek.spend.since', { day });
const unpricedText = (count) => tEn('planUsage.deepseek.spend.unpriced', { count });
const spendLine = (labelKey, value, since = null, unpriced = 0) => {
  let text = tEn('planUsage.deepseek.spend.text', { label: tEn(`planUsage.deepseek.spend.${labelKey}`), value });
  if (since) text = tEn('planUsage.deepseek.spend.withSince', { text, since: sinceText(since) });
  if (unpriced) text = tEn('planUsage.deepseek.spend.withUnpriced', { text, unpriced: unpricedText(unpriced) });
  return text;
};
const turnsSince = (count, day) => tEn('planUsage.deepseek.byModel.turnsSince', { count, day });
const exportRequests = (count) => tEn('planUsage.deepseek.byModel.requests', { count });
const searchesText = (count) => tEn('planUsage.deepseek.search.searches', { count });
const fetchesText = (count) => tEn('planUsage.deepseek.search.fetches', { count });
const tokenSplit = (hit, miss, output) => tEn('planUsage.deepseek.tokenSplit', { hit, miss, output });
const cacheShare = (percent) => tEn('planUsage.deepseek.tokensByModel.cacheShare', { percent });
const balanceLabel = (currency) => tEn('planUsage.deepseek.balance.label', { currency });
const budgetLabel = (currency) => tEn('planUsage.deepseek.budget.label', { currency });
const dailySpendLabel = (days) => tEn('planUsage.deepseek.chart.dailySpend', { days });
const searchLabel = () => tEn('planUsage.deepseek.byModel.search');
const ESTIMATE_PARAMS = { date: '2026-12-29', peakHours: tEn('planUsage.deepseek.peakHours', { hours: '01:00–04:00 and 06:00–10:00 UTC' }) };

test('a CNY balance: the balance with its parts, and the spend in yuan', () => {
  const card = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }], fetchedAt: FETCHED_AT, cached: false },
    totals: TOTALS,
  });
  assert.equal(card.provider, 'deepseek');
  assert.equal(card.label, 'DeepSeek');
  assert.equal(card.status, 'ok');
  assert.equal(card.source, 'live');
  assert.equal(card.message, null);
  assert.equal(card.capturedAt, FETCHED_AT);
  assert.deepEqual(card.meters, []);
  assert.equal(noteText(card, 'deepseek-balance-cny'), balanceLine('CNY', '¥110.00', '¥100.00', '¥10.00'));
  assert.equal(noteText(card, 'deepseek-spend'), spendLine('label', '¥0.35', '2026-10-20'));
  assert.deepEqual(rows(card, 'deepseek-spend-by-model').map((row) => [row.label, row.value, row.hint]), [
    ['DeepSeek Flash', '¥0.35', turnsSince(12, '2026-10-20')],
    ['DeepSeek V4 Pro', '¥0.0042', turnsSince(1, '2026-10-21')],
  ]);
  assert.deepEqual(rows(card, 'deepseek-tokens-by-model').map((row) => [row.value, row.hint]), [
    [tokenSplit('2.0M', '150.0k', '40.0k'), cacheShare(93)],
    [tokenSplit('0', '1.0k', '500'), cacheShare(0)],
  ]);
  const estimate = card.notes.find((note) => note.id === 'deepseek-estimate');
  // The published prices' date, peak or off-peak by the turn, the weekdays
  // said by UTC (the browser shifts only the hours), then the holiday and
  // search notes.
  assert.equal(estimate.text, tEn('planUsage.deepseek.estimate', { ...ESTIMATE_PARAMS, holidayNote: DEEPSEEK_HOLIDAY_NOTE, searchNote: DEEPSEEK_SEARCH_NOTE }));
  assert.equal(estimate.text.includes(DEEPSEEK_HOLIDAY_NOTE), true);
  assert.equal(DEEPSEEK_HOLIDAY_NOTE, tEn('planUsage.deepseek.holidayNote'));
  assert.equal(estimate.text.endsWith(DEEPSEEK_SEARCH_NOTE), true);
  assert.equal(
    DEEPSEEK_SEARCH_NOTE,
    tEn('planUsage.deepseek.searchNote', { usd: '0.75', cny: '5', from: '2026-10-31 16:00 UTC', until: '2026-11-18 04:00 UTC' }),
  );
  // The peak hours travel as data too, for the browser's own time zone.
  assert.deepEqual(estimate.hours, { utcRanges: [[1, 4], [6, 10]], utcText: '01:00–04:00 and 06:00–10:00 UTC' });
  assert.equal(estimate.link.url, 'https://api-docs.deepseek.com/quick_start/pricing');
  assert.deepEqual(card.links.map((link) => link.url), [DEEPSEEK_USAGE_URL, DEEPSEEK_TOP_UP_URL]);
});

test('a USD balance shows the spend in dollars; with both, the one with money on it leads', () => {
  const usd = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'USD', total: 4.5, granted: 0, toppedUp: 4.5 }], fetchedAt: FETCHED_AT, cached: true },
    totals: TOTALS,
  });
  assert.equal(usd.source, 'cache');
  assert.equal(noteText(usd, 'deepseek-balance-usd'), balanceLine('USD', '$4.50', '$4.50', '$0.00'));
  assert.equal(noteText(usd, 'deepseek-spend'), spendLine('label', '$0.05', '2026-10-20'));

  const both = buildDeepSeekPlanCard({
    balance: {
      ok: true,
      isAvailable: true,
      balances: [{ currency: 'CNY', total: 0, granted: 0, toppedUp: 0 }, { currency: 'USD', total: 2, granted: 0, toppedUp: 2 }],
      fetchedAt: FETCHED_AT,
    },
    totals: TOTALS,
  });
  // The empty currency gets no line next to the one with money on it.
  assert.equal(noteText(both, 'deepseek-balance-cny'), null);
  assert.equal(noteText(both, 'deepseek-balance-usd'), balanceLine('USD', '$2.00', '$2.00', '$0.00'));
  assert.match(noteText(both, 'deepseek-spend'), /\$0\.05/);
  // Both empty: both are shown, so an empty account reads as one.
  assert.deepEqual(
    shownBalances([{ currency: 'CNY', total: 0 }, { currency: 'USD', total: 0 }]).map((entry) => entry.currency),
    ['CNY', 'USD'],
  );
  assert.deepEqual(shownBalances([{ currency: 'CNY', total: 0 }, { currency: 'USD', total: 2 }]).map((entry) => entry.currency), ['USD']);
});

test('is_available false is a warning with the top-up link', () => {
  const card = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: false, balances: [{ currency: 'CNY', total: 0, granted: 0, toppedUp: 0 }], fetchedAt: FETCHED_AT },
    totals: null,
  });
  assert.equal(card.message, tEn('planUsage.deepseek.notAvailable'));
  assert.equal(card.notes.find((note) => note.id === 'deepseek-top-up').link.url, DEEPSEEK_TOP_UP_URL);
  assert.equal(noteText(card, 'deepseek-balance-cny'), balanceLine('CNY', '¥0.00', '¥0.00', '¥0.00'));
  // No spend yet: no spend lines.
  assert.equal(noteText(card, 'deepseek-spend'), null);
  assert.deepEqual(card.details, []);
});

test('a failed balance read keeps the spend, says why, and never carries the key', async () => {
  const service = createDeepSeekBalanceService({
    getSettings: () => ({ enabled: true, apiKey: TEST_KEY, baseUrl: 'https://api.deepseek.com' }),
    fetchImpl: async () => { throw new Error(`connect ECONNREFUSED (Bearer ${TEST_KEY})`); },
  });
  const balance = await service.getBalance();
  assert.equal(balance.ok, false);
  const card = buildDeepSeekPlanCard({ balance, totals: TOTALS });
  assert.equal(card.status, 'partial');
  assert.equal(card.source, 'worker');
  assert.match(card.message, new RegExp(`^${escapeRe(tEn('planUsage.deepseek.problem.balanceUnread', { error: 'DeepSeek balance check failed: connect ECONNREFUSED' }))}`));
  assert.equal(JSON.stringify(card).includes(TEST_KEY), false);
  assert.match(noteText(card, 'deepseek-spend'), /\$0\.05/, 'USD without a balance to go by');

  // Nothing at all to show: an unavailable card with the reason.
  const empty = buildDeepSeekPlanCard({ balance, totals: { models: [] } });
  assert.equal(empty.status, 'partial');
  assert.match(empty.message, new RegExp(`^${escapeRe(tEn('planUsage.deepseek.problem.balanceUnread', { error: '' }))}`));
});

test('a failed read after a good one shows the earlier balance with its time', () => {
  const card = buildDeepSeekPlanCard({
    balance: {
      ok: false,
      code: 'transient',
      error: 'DeepSeek balance check failed (503)',
      fetchedAt: '2026-10-21T12:05:00.000Z',
      previous: { ok: true, isAvailable: true, balances: [{ currency: 'USD', total: 3, granted: 1, toppedUp: 2 }], fetchedAt: FETCHED_AT },
    },
    totals: TOTALS,
  });
  assert.equal(card.status, 'partial');
  assert.equal(card.stale, true);
  assert.equal(card.source, 'cache');
  assert.equal(card.capturedAt, FETCHED_AT);
  assert.equal(noteText(card, 'deepseek-balance-usd'), balanceLine('USD', '$3.00', '$2.00', '$1.00', '2026-10-21 12:00 UTC'));
});

test('no key configured is said as that', () => {
  const card = buildDeepSeekPlanCard({
    balance: { ok: false, code: 'not_configured', error: 'DeepSeek API key is not configured', fetchedAt: FETCHED_AT },
    totals: null,
  });
  assert.equal(card.status, 'not-configured');
  assert.equal(card.message, tEn('planUsage.deepseek.problem.noKey'));
});

test('no balance read and no turns yet; DeepSeek off has no card', () => {
  const card = buildDeepSeekPlanCard({ balance: null, totals: null });
  assert.equal(card.status, 'unavailable');
  assert.equal(card.message, tEn('planUsage.deepseek.empty'));
  assert.equal(buildDeepSeekPlanCard({ configured: false }), null);
});

test('a model without a known price is listed, not priced, and named in the total', () => {
  const card = buildDeepSeekPlanCard({
    balance: null,
    totals: { models: [...TOTALS.models, { model: 'deepseek-v5', hitTokens: 0, missTokens: 10, outputTokens: 10, turnCount: 2, costUsd: null, costCny: null, firstSeenAt: FETCHED_AT, lastSeenAt: FETCHED_AT }] },
  });
  assert.deepEqual(rows(card, 'deepseek-spend-by-model').at(-1), {
    label: 'deepseek-v5', value: tEn('planUsage.deepseek.noPrice'), hint: turnsSince(2, '2026-10-21'), tokens: { value: tokenSplit('0', '10', '10') },
  });
  assert.match(noteText(card, 'deepseek-spend'), new RegExp(`${escapeRe(`(${unpricedText(1)})`)}$`));
});

test('Tokens mode: the spend hint gives its since date, or says the unpriced models are in, never "not included"', () => {
  const unpricedModel = { model: 'deepseek-v5', hitTokens: 0, missTokens: 10, outputTokens: 10, turnCount: 2, costUsd: null, costCny: null };
  const spendNote = (models) => buildDeepSeekPlanCard({ balance: null, totals: { models } }).notes.find((note) => note.id === 'deepseek-spend');
  const dated = spendNote([...TOTALS.models, { ...unpricedModel, firstSeenAt: FETCHED_AT, lastSeenAt: FETCHED_AT }]);
  assert.equal(dated.hint, `${sinceText('2026-10-20')}, ${unpricedText(1)}`);
  assert.equal(dated.tokens.hint, sinceText('2026-10-20'));
  const undated = (entry) => ({ ...entry, firstSeenAt: null, lastSeenAt: null });
  const noSince = spendNote([...TOTALS.models.map(undated), undated(unpricedModel)]);
  assert.equal(noSince.text, spendLine('label', '$0.05', null, 1));
  assert.equal(noSince.hint, unpricedText(1));
  assert.equal(noSince.tokens.hint, tEn('planUsage.deepseek.spend.unpricedIncluded', { count: 1 }));
});

test('web searches get one Search row of their own, with a fetch count only if one was booked, and their cost is in the total', () => {
  const withRequests = (model, overrides) => ({ ...TOTALS.models.find((entry) => entry.model === model), ...overrides });
  const card = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }], fetchedAt: FETCHED_AT, cached: false },
    totals: {
      models: [
        withRequests('deepseek-flash', { searchRequests: 40, fetchRequests: 1, toolsCostUsd: 0.015, toolsCostCny: 0.1 }),
        withRequests('deepseek-v4-pro', { searchRequests: 0, fetchRequests: 4, toolsCostUsd: 0.003, toolsCostCny: 0.02 }),
      ],
    },
  });
  assert.deepEqual(rows(card, 'deepseek-spend-by-model').map((row) => [row.label, row.value, row.hint]), [
    ['DeepSeek Flash', '¥0.35', turnsSince(12, '2026-10-20')],
    ['DeepSeek V4 Pro', '¥0.0042', turnsSince(1, '2026-10-21')],
    [searchLabel(), '¥0.12', `${searchesText(40)} · ${fetchesText(5)}`],
  ]);
  assert.equal(noteText(card, 'deepseek-spend'), spendLine('label', '¥0.47', '2026-10-20'));
  // Counted before DeepSeek charged for them: the row says so by its price.
  const free = buildDeepSeekPlanCard({
    balance: null,
    totals: { models: [withRequests('deepseek-flash', { searchRequests: 1, fetchRequests: 1 })] },
  });
  assert.deepEqual(rows(free, 'deepseek-spend-by-model').at(-1), { label: searchLabel(), value: '$0.00', hint: `${searchesText(1)} · ${fetchesText(1)}`, money: true });
  // Searches alone (DeepSeek has no server-side fetch): the hint names them only.
  const searchesOnly = buildDeepSeekPlanCard({ balance: null, totals: { models: [withRequests('deepseek-flash', { searchRequests: 3, fetchRequests: 0 })] } });
  assert.deepEqual(rows(searchesOnly, 'deepseek-spend-by-model').at(-1), { label: searchLabel(), value: '$0.00', hint: searchesText(3), money: true });
  // No searches or fetches at all: no row.
  const none = buildDeepSeekPlanCard({ balance: null, totals: TOTALS });
  assert.equal(rows(none, 'deepseek-spend-by-model').some((row) => row.label === searchLabel()), false);
  // Only an unpriced model, with searches: the total is the searches' cost.
  const unpriced = buildDeepSeekPlanCard({
    balance: null,
    totals: { models: [{ model: 'deepseek-v5', hitTokens: 0, missTokens: 10, outputTokens: 10, searchRequests: 1000, fetchRequests: 0, turnCount: 2, costUsd: null, costCny: null, toolsCostUsd: 0.75, toolsCostCny: 5, firstSeenAt: FETCHED_AT, lastSeenAt: FETCHED_AT }] },
  });
  assert.equal(noteText(unpriced, 'deepseek-spend'), spendLine('label', '$0.75', '2026-10-21', 1));
  // English as before: the since date after a space, the unpriced models in brackets.
  const plainLine = `${tEn('planUsage.deepseek.spend.text', { label: tEn('planUsage.deepseek.spend.label'), value: '$0.75' })}`;
  assert.equal(noteText(unpriced, 'deepseek-spend'), `${plainLine} ${sinceText('2026-10-21')} (${unpricedText(1)})`);
  assert.equal(spendLine('label', '$0.75', '2026-10-21'), `${plainLine} ${sinceText('2026-10-21')}`);
  assert.equal(spendLine('label', '$0.75', null, 2), `${plainLine} (${unpricedText(2)})`);
});

test('money formats: two decimals, four for an estimate under a cent', () => {
  assert.equal(formatDeepSeekMoney(1.5, 'USD'), '$1.50');
  assert.equal(formatDeepSeekMoney(0.0042, 'CNY', { estimate: true }), '¥0.0042');
  assert.equal(formatDeepSeekMoney(0, 'CNY', { estimate: true }), '¥0.00');
  assert.equal(formatDeepSeekMoney(null, 'USD'), null);
  // Another language: its own number format, the same sign and decimals.
  assert.equal(formatDeepSeekMoney(-1.5, 'CNY', { locale: 'de' }), '-1,50\u00a0¥');
  assert.equal(formatDeepSeekMoney(0.0042, 'USD', { estimate: true, locale: 'de' }), '0,0042\u00a0$');
  assert.equal(formatDeepSeekMoney(1.5, 'USD', { locale: 'en' }), '$1.50');
  assert.equal(formatDeepSeekMoney(1.5, 'EUR'), 'EUR 1.50');
});

test('a worker report: totals summed by model id, counts checked, the session id required, the time kept or the relay\'s', () => {
  const now = () => new Date('2026-10-21T12:00:00.000Z');
  const parsed = normalizeDeepSeekUsageReport({
    claudeNativeSessionId: 'native-1',
    at: '2026-10-21T02:00:00.000Z',
    totals: [
      { model: 'deepseek-flash[1m]', hitTokens: 100, missTokens: 20, outputTokens: 5 },
      { model: 'DeepSeek-Flash', hitTokens: 1, missTokens: -9, outputTokens: 'x' },
      { model: 'deepseek-v4-pro', hitTokens: 0, missTokens: 0, outputTokens: 0 },
    ],
  }, { now });
  assert.deepEqual(parsed, {
    ok: true,
    report: {
      nativeSessionId: 'native-1',
      runId: '',
      at: '2026-10-21T02:00:00.000Z',
      totals: [{ model: 'deepseek-flash', hitTokens: 101, missTokens: 20, outputTokens: 5 }],
      requests: [],
    },
  });
  const base = { claudeNativeSessionId: 'native-1', totals: [{ model: 'deepseek-flash', missTokens: 1 }] };
  // The worker's id of its CLI process, when it sends one.
  assert.equal(normalizeDeepSeekUsageReport({ ...base, runId: ' 7f3c2a9e-1b4d-4e6f-9a8b-0c1d2e3f4a5b ' }, { now }).report.runId, '7f3c2a9e-1b4d-4e6f-9a8b-0c1d2e3f4a5b');
  assert.equal(normalizeDeepSeekUsageReport({ ...base, runId: null }, { now }).report.runId, '');
  // The turn's web searches and fetches, summed by model id like the totals;
  // they stand on their own when the totals have nothing new.
  const requests = [
    { model: 'deepseek-flash[1m]', searchRequests: 2, fetchRequests: 1 },
    { model: 'DeepSeek-Flash', searchRequests: 1, fetchRequests: -1 },
    { model: 'deepseek-v4-pro', searchRequests: 0, fetchRequests: 0 },
  ];
  assert.deepEqual(normalizeDeepSeekUsageReport({ ...base, requests }, { now }).report.requests, [{ model: 'deepseek-flash', searchRequests: 3, fetchRequests: 1 }]);
  assert.deepEqual(normalizeDeepSeekUsageReport({ ...base, totals: [], requests }, { now }).report.totals, []);
  assert.deepEqual(normalizeDeepSeekUsageReport({ ...base, requests: null }, { now }).report.requests, []);
  assert.equal(normalizeDeepSeekUsageReport(base, { now }).report.at, '2026-10-21T12:00:00.000Z');
  // A worker clock far ahead does not book a turn in the future.
  assert.equal(normalizeDeepSeekUsageReport({ ...base, at: '2026-10-22T12:00:00.000Z' }, { now }).report.at, '2026-10-21T12:00:00.000Z');

  for (const [body, error] of [
    [{ ...base, at: 'yesterday' }, /at must be an ISO time/],
    [{ ...base, claudeNativeSessionId: '' }, /claudeNativeSessionId/],
    [{ ...base, claudeNativeSessionId: 'a b' }, /claudeNativeSessionId/],
    [{ ...base, runId: 'run <script>' }, /runId must be a short id/],
    [{ ...base, runId: { id: 1 } }, /runId must be a short id/],
    [{ claudeNativeSessionId: 'native-1' }, /totals must be a list/],
    [{ ...base, totals: [null] }, /must be an object/],
    [{ ...base, totals: [{ model: 'bad id <script>', missTokens: 1 }] }, /valid model id/],
    [{ ...base, totals: [{ model: 'deepseek-flash', missTokens: 0 }] }, /Missing usable usage metrics/],
    [{ ...base, totals: [], requests: [{ model: 'deepseek-flash', searchRequests: 0 }] }, /Missing usable usage metrics/],
    [{ ...base, requests: {} }, /requests must be a list/],
    [{ ...base, requests: [1] }, /Every requests entry must be an object/],
    [{ ...base, requests: [{ model: 'bad id <script>', searchRequests: 1 }] }, /Every requests entry needs a valid model id/],
  ]) {
    const result = normalizeDeepSeekUsageReport(body, { now });
    assert.equal(result.ok, false);
    assert.match(result.error, error);
  }
});

test('the generic renderer draws the card under a DeepSeek tab, the balance on the card itself', () => {
  const card = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: false, balances: [{ currency: 'CNY', total: 0.5, granted: 0, toppedUp: 0.5 }], fetchedAt: FETCHED_AT },
    totals: TOTALS,
  });
  const html = renderPlanUsageHtml({ providers: [card] }, { activeProvider: 'deepseek' });
  assert.match(html, /data-usage-tab="deepseek">DeepSeek<\/button>/);
  assert.match(html, new RegExp(`class="plan-usage-message">${escapeRe(escapeHtml(tEn('planUsage.deepseek.notAvailable')))}<`));
  // The balance and the spend are figures: label and value in one list
  // under the bars, the whole sentence as the row's title.
  const balanceHint = `${tEn('planUsage.deepseek.balance.toppedUp', { amount: '¥0.50' })} · ${tEn('planUsage.deepseek.balance.granted', { amount: '¥0.00' })}`;
  assert.match(html, new RegExp(`<dl class="plan-usage-facts"><div class="plan-usage-fact" data-note-id="deepseek-balance-cny" title="${escapeRe(escapeHtml(balanceLine('CNY', '¥0.50', '¥0.50', '¥0.00')))}"><dt>${escapeRe(escapeHtml(balanceLabel('CNY')))}<span class="plan-usage-fact-hint">${escapeRe(escapeHtml(balanceHint))}</span></dt><dd>¥0\\.50<span class="plan-usage-flag plan-usage-money-mark" data-figure-unit="tokens" hidden title="[^"]+">money</span></dd></div>`));
  assert.match(html, new RegExp(`data-note-id="deepseek-spend" title="${escapeRe(escapeHtml(spendLine('label', '¥0.35', '2026-10-20')))}"><dt>${escapeRe(escapeHtml(tEn('planUsage.deepseek.spend.label')))}<span class="plan-usage-fact-hint">${escapeRe(escapeHtml(sinceText('2026-10-20')))}</span></dt><dd><span data-figure-unit="cost">¥0\\.35</span><span data-figure-unit="tokens" hidden>2\\.2M tokens</span></dd>`));
  // Every figure is on show: the tables start open.
  assert.match(html, /data-section-id="deepseek-spend-by-model" open>/);
  assert.match(html, /data-section-id="deepseek-tokens-by-model" open>/);
  assert.match(html, /href="https:\/\/platform\.deepseek\.com\/usage"/);
});

test('the renderer shows the peak hours in the reader\'s time zone and keeps the UTC wording as the title', () => {
  const card = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 50, granted: 0, toppedUp: 50 }], fetchedAt: FETCHED_AT },
    totals: TOTALS,
  });
  const berlin = renderPlanUsageHtml({ providers: [card] }, { activeProvider: 'deepseek', now: new Date('2026-10-21T12:00:00.000Z'), timeZone: 'Europe/Berlin' });
  assert.match(berlin, new RegExp(escapeRe(tEn('planUsage.deepseek.peakHours', { hours: '03:00–06:00 and 08:00–12:00 in your time zone' }))));
  const utcEstimate = escapeHtml(tEn('planUsage.deepseek.estimate', { ...ESTIMATE_PARAMS, holidayNote: DEEPSEEK_HOLIDAY_NOTE, searchNote: DEEPSEEK_SEARCH_NOTE }));
  assert.ok(berlin.includes(`title="${utcEstimate}"`));
  assert.ok(!berlin.includes(`>${utcEstimate}`));
  const beijing = renderPlanUsageHtml({ providers: [card] }, { activeProvider: 'deepseek', now: new Date('2026-10-21T12:00:00.000Z'), timeZone: 'Asia/Shanghai' });
  assert.match(beijing, new RegExp(escapeRe(tEn('planUsage.deepseek.peakHours', { hours: '09:00–12:00 and 14:00–18:00 in your time zone' }))));
  // West of UTC the Monday peak starts on Sunday evening: the wording stays true.
  const newYork = renderPlanUsageHtml({ providers: [card] }, { activeProvider: 'deepseek', now: new Date('2026-10-21T12:00:00.000Z'), timeZone: 'America/New_York' });
  assert.match(newYork, new RegExp(escapeRe(tEn('planUsage.deepseek.peakHours', { hours: '21:00–00:00 and 02:00–06:00 in your time zone' }))));
});

test('the card says peak or off-peak now, the next switch, the wait and today\'s windows, and brings the schedule for the bar', () => {
  const build = (now) => buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 50, granted: 0, toppedUp: 50 }], fetchedAt: FETCHED_AT },
    totals: TOTALS,
    now,
  });
  // Wednesday 07:45 UTC: inside the second window.
  const { schedule, ...peak } = build('2026-10-21T07:45:00.000Z').peak;
  assert.deepEqual(peak, {
    at: '2026-10-21T07:45:00.000Z',
    period: 'peak',
    nextSwitchAt: '2026-10-21T10:00:00.000Z',
    untilMinutes: 135,
    until: '2h 15m',
    utcDay: '2026-10-21',
    peakWindowsUtc: [
      { from: '2026-10-21T01:00:00.000Z', to: '2026-10-21T04:00:00.000Z' },
      { from: '2026-10-21T06:00:00.000Z', to: '2026-10-21T10:00:00.000Z' },
    ],
    text: 'DeepSeek is at peak prices now; off-peak starts 2026-10-21T10:00:00.000Z (in 2h 15m). Peak windows today (2026-10-21, UTC): 01:00–04:00 and 06:00–10:00.',
  });
  // Two days back and nine ahead, as price changes: Monday 19th to Friday 30th.
  assert.equal(schedule.from, '2026-10-19T07:45:00.000Z');
  assert.equal(schedule.to, '2026-10-30T07:45:00.000Z');
  assert.equal(schedule.peakAtStart, true);
  assert.deepEqual(schedule.switches.slice(0, 5), [
    '2026-10-19T10:00:00.000Z', '2026-10-20T01:00:00.000Z', '2026-10-20T04:00:00.000Z', '2026-10-20T06:00:00.000Z', '2026-10-20T10:00:00.000Z',
  ]);
  // The weekend of the 24th and 25th has no switch.
  assert.equal(schedule.switches.some((at) => at > '2026-10-23T10:00:00.000Z' && at < '2026-10-26T01:00:00.000Z'), false);
  assert.equal(schedule.switches.at(-1), '2026-10-30T06:00:00.000Z');

  // Saturday: off-peak, no window today, Monday 01:00 UTC next.
  const saturday = build('2026-10-24T12:00:00.000Z').peak;
  assert.equal(saturday.period, 'off-peak');
  assert.equal(saturday.nextSwitchAt, '2026-10-26T01:00:00.000Z');
  assert.equal(saturday.untilMinutes, 37 * 60);
  assert.equal(saturday.until, '1d 13h');
  assert.deepEqual(saturday.peakWindowsUtc, []);
  assert.equal(saturday.text, 'DeepSeek is at off-peak prices now; peak starts 2026-10-26T01:00:00.000Z (in 1d 13h). No peak window today (2026-10-24, UTC).');
  // Friday after 10:00 UTC: the same Monday, with Friday's windows behind it.
  const friday = build('2026-10-23T10:00:30.000Z').peak;
  assert.deepEqual([friday.period, friday.nextSwitchAt, friday.untilMinutes, friday.until], ['off-peak', '2026-10-26T01:00:00.000Z', 63 * 60, '2d 15h']);
  assert.equal(friday.peakWindowsUtc.length, 2);

  // A card with neither balance nor spend says it too; a card that is off has none.
  const empty = buildDeepSeekPlanCard({ balance: null, totals: null, now: '2026-10-21T07:45:00.000Z' });
  assert.equal(empty.status, 'unavailable');
  assert.equal(empty.peak.period, 'peak');
  assert.equal(empty.peak.nextSwitchAt, '2026-10-21T10:00:00.000Z');
  assert.equal(deepseekPeakInfo('not a time'), null);
  assert.equal(formatDeepSeekWait(30_000), '1m');
  assert.equal(formatDeepSeekWait(2 * 86_400_000 + 5 * 60_000), '2d 5m');
});

// What the DeepSeek tab shows, top to bottom: the figures, the bar, the tables and the sentences.
const segmentOrder = (html) => [...html.matchAll(/data-note-id="([^"]+)"|data-(deepseek-peak-bar) |data-section-id="([^"]+)"/g)]
  .map((found) => found[1] || found[2] || found[3]);

test('the renderer draws the peak bar between the balance and the spend, from a kept balance as from a fresh one', () => {
  const build = (balance) => buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 50, granted: 0, toppedUp: 50 }], fetchedAt: FETCHED_AT, ...balance },
    totals: TOTALS,
    now: '2026-10-21T07:45:00.000Z',
  });
  const render = (card) => renderPlanUsageHtml({ providers: [card] }, { activeProvider: 'deepseek', now: new Date('2026-10-21T07:45:00.000Z'), timeZone: 'Europe/Berlin' });
  const card = build({});
  const kept = build({ cached: true });
  assert.deepEqual([card.source, kept.source], ['live', 'cache']);
  for (const drawn of [card, kept]) {
    assert.deepEqual(segmentOrder(render(drawn)), [
      'deepseek-balance-cny',
      'deepseek-peak-bar',
      'deepseek-spend',
      'deepseek-spend-by-model',
      'deepseek-tokens-by-model',
      'deepseek-estimate',
    ], drawn.source);
    // The spend figure follows the bar directly, in a list of its own.
    assert.match(render(drawn), new RegExp(`</dl><div class="plan-usage-peak" data-deepseek-peak-bar [^>]*>.*?<span>${LOCAL_DAY}</span></div></div><dl class="plan-usage-facts"><div class="plan-usage-fact" data-note-id="deepseek-spend"`, 's'), drawn.source);
  }
  // A card with a balance and no spend yet: the bar under the balance.
  const noSpend = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 50, granted: 0, toppedUp: 50 }], fetchedAt: FETCHED_AT },
    totals: null,
    now: '2026-10-21T07:45:00.000Z',
  });
  assert.deepEqual(segmentOrder(render(noSpend)), ['deepseek-balance-cny', 'deepseek-peak-bar']);
  const html = render(card);
  // 09:45 in Berlin (UTC+2): 9.75 of 24 hours.
  assert.match(html, new RegExp(`data-peak-subtitle>${escapeRe(offPeakIn('2h 15m'))}<`));
  assert.match(html, /data-peak-marker style="left:40\.625%"/);
  assert.match(html, new RegExp(`aria-label="${escapeRe(peakNowAlt(offPeakIn('2h 15m'), '03:00–06:00', '08:00–12:00'))}"`));
  // The existing note keeps its text.
  assert.match(html, new RegExp(escapeRe(tEn('planUsage.deepseek.peakHours', { hours: '03:00–06:00 and 08:00–12:00 in your time zone' }))));
});

const DAYS = {
  firstDay: '2026-09-30',
  days: [
    { day: '2026-09-30', model: 'deepseek-flash', costUsd: 14, costCny: 100, toolsCostUsd: 0, toolsCostCny: 0 },
    { day: '2026-10-20', model: 'deepseek-flash', costUsd: 0.8, costCny: 6, toolsCostUsd: 0, toolsCostCny: 0 },
    { day: '2026-10-21', model: 'deepseek-v4-pro', costUsd: 0.35, costCny: 2.5, toolsCostUsd: 0.07, toolsCostCny: 0.5 },
  ],
};
const NOW = '2026-10-21T12:00:00.000Z';

test('the balance bar: what is left since the balance last rose, in the currency with money, with the reference the relay keeps', () => {
  const card = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }, { currency: 'USD', total: 0, granted: 0, toppedUp: 0 }], fetchedAt: FETCHED_AT },
    balanceReferences: [
      { currency: 'CNY', referenceTotal: 150, lastTotal: 110, referenceAt: '2026-10-15T09:00:00.000Z' },
      { currency: 'USD', referenceTotal: 0, lastTotal: 0, referenceAt: '2026-10-15T09:00:00.000Z' },
    ],
    totals: TOTALS,
    now: NOW,
  });
  assert.deepEqual(card.meters.map((meter) => [meter.id, meter.label, meter.unit, meter.used, meter.allowance, meter.remaining, Math.round(meter.utilization), meter.emphasis]), [
    ['deepseek-balance-cny', balanceLabel('CNY'), 'cny', 40, 150, 110, 27, 'primary'],
  ]);
  assert.equal(card.meters[0].note, tEn('planUsage.deepseek.meter.fromLastRiseSince', { amount: '¥150.00', day: '2026-10-15' }));
  // The balance line with its parts stays under the bar.
  assert.equal(noteText(card, 'deepseek-balance-cny'), balanceLine('CNY', '¥110.00', '¥100.00', '¥10.00'));

  // The first read: the balance is the reference, the bar is full.
  const fresh = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'USD', total: 20, granted: 0, toppedUp: 20 }], fetchedAt: FETCHED_AT },
    balanceReferences: [{ currency: 'USD', referenceTotal: 20, lastTotal: 20, referenceAt: FETCHED_AT }],
    totals: TOTALS,
    now: NOW,
  });
  assert.deepEqual([fresh.meters[0].id, fresh.meters[0].used, fresh.meters[0].remaining, fresh.meters[0].utilization], ['deepseek-balance-usd', 0, 20, 0]);
  assert.equal(fresh.meters[0].note, tEn('planUsage.deepseek.meter.fromHighestSince', { amount: '$20.00', day: '2026-10-21' }));

  // A failed read after a good one keeps the bar with the earlier balance; no reference, no bar.
  const failed = buildDeepSeekPlanCard({
    balance: { ok: false, code: 'error', error: 'DeepSeek balance check failed (401)', fetchedAt: '2026-10-21T13:00:00.000Z', previous: { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110 }], fetchedAt: FETCHED_AT } },
    balanceReferences: [{ currency: 'CNY', referenceTotal: 150, lastTotal: 110, referenceAt: '2026-10-15T09:00:00.000Z' }],
    totals: TOTALS,
    now: NOW,
  });
  assert.deepEqual([failed.meters[0].id, failed.meters[0].used], ['deepseek-balance-cny', 40]);
  assert.deepEqual(buildDeepSeekPlanCard({ balance: failed.balance, totals: TOTALS, now: NOW }).meters, []);
});

test('a starting balance from the DeepSeek tab is what the bar measures from, until the balance rises after it was set', () => {
  const balance = { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 45.91, granted: 0, toppedUp: 45.91 }], fetchedAt: FETCHED_AT };
  const seen = { currency: 'CNY', referenceTotal: 45.91, lastTotal: 45.91, referenceAt: FETCHED_AT, roseAt: null };
  const starting = { amount: 50, setAt: '2026-10-21T13:00:00.000Z' };
  // The first top-up was ¥50; the relay first saw ¥45.91.
  const card = buildDeepSeekPlanCard({ balance, balanceReferences: [seen], startingBalance: starting, totals: TOTALS, now: NOW });
  assert.deepEqual(card.meters.map((meter) => [meter.id, meter.used, meter.allowance, meter.remaining]), [['deepseek-balance-cny', 4.09, 50, 45.91]]);
  assert.equal(card.meters[0].note, tEn('planUsage.deepseek.meter.fromStarting', { amount: '¥50.00' }));
  assert.deepEqual(deepseekStartingBalanceState(starting, seen), { applies: true, replacedAt: null });
  assert.equal(deepseekStartingBalanceNote(starting, [seen]), null);
  // A rise before it was set does not replace it.
  const earlier = { ...seen, roseAt: '2026-10-20T09:00:00.000Z' };
  assert.equal(deepseekStartingBalanceState(starting, earlier).applies, true);
  // A top-up after it was set does: the balance after it is the reference again.
  const toppedUp = { currency: 'CNY', referenceTotal: 140, lastTotal: 140, referenceAt: '2026-10-23T09:00:00.000Z', roseAt: '2026-10-23T09:00:00.000Z', roseFromAt: '2026-10-22T09:00:00.000Z' };
  const after = buildDeepSeekPlanCard({
    balance: { ...balance, balances: [{ currency: 'CNY', total: 130, granted: 0, toppedUp: 130 }] },
    balanceReferences: [toppedUp],
    startingBalance: starting,
    totals: TOTALS,
    now: NOW,
  });
  assert.deepEqual(after.meters.map((meter) => [meter.used, meter.allowance, meter.remaining]), [[10, 140, 130]]);
  assert.equal(after.meters[0].note, tEn('planUsage.deepseek.meter.fromLastRiseSince', { amount: '¥140.00', day: '2026-10-23' }));
  assert.deepEqual(deepseekStartingBalanceState(starting, toppedUp), { applies: false, replacedAt: '2026-10-23T09:00:00.000Z' });
  assert.equal(
    deepseekStartingBalanceNote(starting, [toppedUp]),
    tEn('planUsage.deepseek.startingBalance.replaced', { day: '2026-10-23' }),
  );
  // None set, or none on the tab: as before.
  assert.equal(deepseekStartingBalanceNote(null, [toppedUp]), null);
  assert.equal(buildDeepSeekPlanCard({ balance, balanceReferences: [seen], totals: TOTALS, now: NOW }).meters[0].allowance, 45.91);
  // A balance above the starting amount (no rise seen) leaves the bar full.
  const above = buildDeepSeekPlanCard({ balance: { ...balance, balances: [{ currency: 'CNY', total: 52 }] }, balanceReferences: [seen], startingBalance: starting, totals: TOTALS, now: NOW });
  assert.deepEqual([above.meters[0].used, above.meters[0].allowance, above.meters[0].remaining], [0, 50, 52]);
});

test('a rise first seen after the starting balance was set replaces it only when the balance before it was read after it too; with that read unknown, when the balance is above it', () => {
  // The owner tops up to ¥60 and enters ¥60 before the relay reads the balance
  // again: the read that sees the rise comes after the setting, the read
  // before it came before. The top-up is the starting balance, not after it.
  const starting = { amount: 60, setAt: '2026-10-25T10:00:00.000Z' };
  const fresh = { currency: 'CNY', referenceTotal: 60, lastTotal: 60, referenceAt: '2026-10-25T10:05:00.000Z', roseAt: '2026-10-25T10:05:00.000Z', roseFromAt: '2026-10-25T09:00:00.000Z' };
  assert.deepEqual(deepseekStartingBalanceState(starting, fresh), { applies: true, replacedAt: null });
  assert.equal(deepseekStartingBalanceNote(starting, [fresh]), null);
  const card = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 57 }], fetchedAt: FETCHED_AT },
    balanceReferences: [{ ...fresh, lastTotal: 57 }],
    startingBalance: starting,
    totals: TOTALS,
    now: NOW,
  });
  assert.deepEqual(card.meters.map((meter) => [meter.used, meter.allowance, meter.remaining]), [[3, 60, 57]]);
  // The balance before the rise read after the setting: a top-up after it.
  const later = { ...fresh, roseAt: '2026-10-26T10:05:00.000Z', roseFromAt: '2026-10-25T10:05:00.000Z' };
  assert.deepEqual(deepseekStartingBalanceState(starting, later), { applies: false, replacedAt: '2026-10-26T10:05:00.000Z' });
  // Not known when the balance before the rise was read (a reference from
  // before that was noted): it stays, unless the balance after the rise is
  // above the starting balance, which then no longer describes the account.
  assert.equal(deepseekStartingBalanceState(starting, { ...fresh, roseFromAt: null }).applies, true);
  assert.deepEqual(deepseekStartingBalanceState(starting, { ...fresh, roseFromAt: null, referenceTotal: 160 }), { applies: false, replacedAt: '2026-10-25T10:05:00.000Z' });
  // Known to come from a read before the setting, a balance above the
  // starting balance does not replace it: ¥5 left, topped up ¥50, ¥50
  // entered before the relay's next read sees ¥55.
  assert.deepEqual(deepseekStartingBalanceState({ amount: 50, setAt: starting.setAt }, { ...fresh, referenceTotal: 55, lastTotal: 55 }), { applies: true, replacedAt: null });
  // A rise seen before the setting never replaces it.
  assert.equal(deepseekStartingBalanceState(starting, { ...later, roseAt: '2026-10-25T09:59:00.000Z', referenceTotal: 160 }).applies, true);
});

test('the tab\'s note and the bar judge the starting balance on the same currency, the balance\'s main one', () => {
  const setAt = '2026-10-21T13:00:00.000Z';
  const starting = { amount: 50, setAt };
  // CNY is the main balance (the first with money); USD rose after the
  // starting balance was set, CNY did not.
  const balances = [{ currency: 'CNY', total: 45.91 }, { currency: 'USD', total: 20 }];
  const cny = { currency: 'CNY', referenceTotal: 45.91, lastTotal: 45.91, referenceAt: FETCHED_AT, roseAt: null, roseFromAt: null };
  const usdRose = { currency: 'USD', referenceTotal: 20, lastTotal: 20, referenceAt: '2026-10-22T09:00:00.000Z', roseAt: '2026-10-22T09:00:00.000Z', roseFromAt: '2026-10-21T14:00:00.000Z' };
  const card = buildDeepSeekPlanCard({ balance: { ok: true, isAvailable: true, balances, fetchedAt: FETCHED_AT }, balanceReferences: [cny, usdRose], startingBalance: starting, totals: TOTALS, now: NOW });
  assert.deepEqual(card.meters.filter((meter) => meter.id.startsWith('deepseek-balance-')).map((meter) => [meter.id, meter.allowance]), [
    ['deepseek-balance-cny', 50],
    ['deepseek-balance-usd', 20],
  ]);
  assert.equal(deepseekStartingBalanceCurrency(balances), 'CNY');
  assert.equal(deepseekStartingBalanceNote(starting, [cny, usdRose], { balances }), null);
  // Without a balance read, the references' last balances stand in.
  assert.equal(deepseekStartingBalanceNote(starting, [cny, usdRose]), null);
  // CNY rose after it: the bar leaves it, and the note says so.
  const cnyRose = { ...usdRose, currency: 'CNY', referenceTotal: 140, lastTotal: 140 };
  const after = buildDeepSeekPlanCard({
    balance: { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 140 }, { currency: 'USD', total: 20 }], fetchedAt: FETCHED_AT },
    balanceReferences: [cnyRose, { ...cny, currency: 'USD', referenceTotal: 20, lastTotal: 20 }],
    startingBalance: starting,
    totals: TOTALS,
    now: NOW,
  });
  assert.equal(after.meters.find((meter) => meter.id === 'deepseek-balance-cny').allowance, 140);
  assert.equal(deepseekStartingBalanceNote(starting, [cnyRose, usdRose], { balances }), tEn('planUsage.deepseek.startingBalance.replaced', { day: '2026-10-22' }));
  // USD is the main balance when CNY has nothing on it.
  const usdMain = [{ currency: 'CNY', total: 0 }, { currency: 'USD', total: 20 }];
  assert.equal(deepseekStartingBalanceCurrency(usdMain), 'USD');
  assert.equal(deepseekStartingBalanceNote(starting, [cny, usdRose], { balances: usdMain }), tEn('planUsage.deepseek.startingBalance.replaced', { day: '2026-10-22' }));
});

test('the budget bar: this calendar month\'s spend (UTC) against the budget from the DeepSeek tab, amber near it and red over it', () => {
  const balance = { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }], fetchedAt: FETCHED_AT };
  const card = buildDeepSeekPlanCard({ balance, totals: TOTALS, days: DAYS, monthlyBudget: 10, now: NOW });
  const budget = card.meters.find((meter) => meter.id === 'deepseek-monthly-budget');
  // October so far: ¥6 + ¥2.5 + ¥0.5 of searches; September is not in it.
  assert.deepEqual([budget.label, budget.unit, budget.used, budget.allowance, budget.remaining, budget.utilization, budget.resetAt, budget.estimated], [
    budgetLabel('CNY'), 'cny', 9, 10, 1, 90, '2026-11-01T00:00:00.000Z', true,
  ]);
  assert.equal(budget.note, tEn('planUsage.deepseek.budget.note', { day: 'Oct 1' }));
  // 90% is red, 75% amber, less is green: the renderer's ramp.
  assert.equal(utilizationColor(budget.utilization), '#f85149');
  assert.equal(utilizationColor(buildDeepSeekPlanCard({ balance, totals: TOTALS, days: DAYS, monthlyBudget: 12, now: NOW }).meters.at(-1).utilization), '#e3b341');
  assert.equal(utilizationColor(buildDeepSeekPlanCard({ balance, totals: TOTALS, days: DAYS, monthlyBudget: 100, now: NOW }).meters.at(-1).utilization), '#3fb950');
  // Over the budget: the remaining goes negative, the bar clamps.
  const over = buildDeepSeekPlanCard({ balance, totals: TOTALS, days: DAYS, monthlyBudget: 5, now: NOW }).meters.at(-1);
  assert.deepEqual([over.used, over.remaining, over.utilization], [9, -4, 100]);
  assert.match(renderPlanUsageHtml({ providers: [buildDeepSeekPlanCard({ balance, totals: TOTALS, days: DAYS, monthlyBudget: 5, now: NOW })] }, { activeProvider: 'deepseek', now: new Date(NOW) }), /¥9\.00 of ¥5\.00 used · ¥4\.00 over · resets in 10 d 12 h/);
  // No budget, or a budget of nothing: no bar. Without a balance the budget is in dollars like the spend.
  assert.equal(buildDeepSeekPlanCard({ balance, totals: TOTALS, days: DAYS, now: NOW }).meters.some((meter) => meter.id === 'deepseek-monthly-budget'), false);
  assert.equal(buildDeepSeekPlanCard({ balance, totals: TOTALS, days: DAYS, monthlyBudget: 0, now: NOW }).meters.some((meter) => meter.id === 'deepseek-monthly-budget'), false);
  const usd = buildDeepSeekPlanCard({ balance: null, totals: TOTALS, days: DAYS, monthlyBudget: 2, now: NOW }).meters.at(-1);
  assert.deepEqual([usd.label, usd.unit, usd.used, usd.allowance], [budgetLabel('USD'), 'usd', 1.22, 2]);
});

test('the budget bar is in the budget\'s own currency, whatever the balance is in; a budget saved without one follows the balance', () => {
  const balance = { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }], fetchedAt: FETCHED_AT };
  // A $2 budget on a CNY account: October's spend in dollars ($0.80 + $0.35 + $0.07), not ¥9 against $2.
  const usd = buildDeepSeekPlanCard({ balance, totals: TOTALS, days: DAYS, monthlyBudget: 2, monthlyBudgetCurrency: 'USD', now: NOW }).meters.at(-1);
  assert.deepEqual([usd.id, usd.label, usd.unit, usd.used, usd.allowance, usd.remaining, usd.utilization], ['deepseek-monthly-budget', budgetLabel('USD'), 'usd', 1.22, 2, 0.78, 61]);
  assert.match(renderPlanUsageHtml({ providers: [buildDeepSeekPlanCard({ balance, totals: TOTALS, days: DAYS, monthlyBudget: 2, monthlyBudgetCurrency: 'USD', now: NOW })] }, { activeProvider: 'deepseek', now: new Date(NOW) }), new RegExp(`${escapeRe(escapeHtml(budgetLabel('USD')))}[\\s\\S]*\\$1\\.22 of \\$2\\.00 used`));
  // The balance bar stays in the balance's currency beside it.
  const card = buildDeepSeekPlanCard({
    balance,
    balanceReferences: [{ currency: 'CNY', referenceTotal: 150, lastTotal: 110, referenceAt: '2026-10-15T09:00:00.000Z' }],
    totals: TOTALS,
    days: DAYS,
    monthlyBudget: 2,
    monthlyBudgetCurrency: 'usd',
    now: NOW,
  });
  assert.deepEqual(card.meters.map((meter) => [meter.id, meter.unit]), [['deepseek-balance-cny', 'cny'], ['deepseek-monthly-budget', 'usd']]);
  // A CNY budget without a balance read: still yuan.
  const cny = buildDeepSeekPlanCard({ balance: null, totals: TOTALS, days: DAYS, monthlyBudget: 10, monthlyBudgetCurrency: 'CNY', now: NOW }).meters.at(-1);
  assert.deepEqual([cny.label, cny.unit, cny.used, cny.allowance], [budgetLabel('CNY'), 'cny', 9, 10]);
  // No currency stored (a budget from before), or one the prices don't know: the balance's currency.
  for (const legacy of [null, undefined, '', 'EUR']) {
    const meter = buildDeepSeekPlanCard({ balance, totals: TOTALS, days: DAYS, monthlyBudget: 10, monthlyBudgetCurrency: legacy, now: NOW }).meters.at(-1);
    assert.deepEqual([meter.label, meter.unit, meter.used], [budgetLabel('CNY'), 'cny', 9], String(legacy));
  }
});

test('the budget month turns over at 00:00 UTC on the 1st: the month before never counts, the 1st does, whatever the clock\'s zone', () => {
  const balance = { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110 }], fetchedAt: FETCHED_AT };
  const row = (dayValue, costCny) => ({ day: dayValue, model: 'deepseek-flash', costUsd: costCny / 7, costCny, toolsCostUsd: 0, toolsCostCny: 0 });
  const days = { firstDay: '2026-10-21', days: [row('2026-10-21', 10), row('2026-10-31', 5), row('2026-11-01', 2), row('2026-11-15', 1), row('2026-11-30', 0.5)] };
  const budgetAt = (now, actuals = null) => buildDeepSeekPlanCard({ balance, totals: TOTALS, days, monthlyBudget: 20, monthlyBudgetCurrency: 'CNY', now, actuals })
    .meters.find((meter) => meter.id === 'deepseek-monthly-budget');
  for (const [now, used, resetAt, since] of [
    ['2026-10-31T23:30:00.000Z', 15, '2026-11-01T00:00:00.000Z', 'Oct 1'],
    ['2026-11-01T00:00:00.000Z', 2, '2026-12-01T00:00:00.000Z', 'Nov 1'],
    ['2026-11-01T00:30:00.000Z', 2, '2026-12-01T00:00:00.000Z', 'Nov 1'],
    ['2026-11-15T12:00:00.000Z', 3, '2026-12-01T00:00:00.000Z', 'Nov 1'],
    ['2026-11-30T23:30:00.000Z', 3.5, '2026-12-01T00:00:00.000Z', 'Nov 1'],
    ['2026-12-31T23:30:00.000Z', 0, '2027-01-01T00:00:00.000Z', 'Dec 1'],
    // A clock with an offset counts by its UTC instant: 00:30 on the 1st
    // at UTC+01:00 is still the 31st in UTC, 23:30 on the 31st at UTC−05:00
    // already the 1st.
    ['2026-11-01T00:30:00+01:00', 15, '2026-11-01T00:00:00.000Z', 'Oct 1'],
    ['2026-10-31T23:30:00-05:00', 2, '2026-12-01T00:00:00.000Z', 'Nov 1'],
  ]) {
    const meter = budgetAt(now);
    assert.deepEqual([meter.used, meter.resetAt, meter.estimated], [used, resetAt, true], now);
    assert.equal(meter.note, tEn('planUsage.deepseek.budget.note', { day: since }), now);
  }
  // Export days of the month before leave the 1st's bar estimated; one of
  // the 1st makes it partly actual from then on.
  const exportOf = (dayValue) => ({ through: `${dayValue}T23:00:00+00:00`, rows: [{ day: dayValue, model: 'deepseek-flash', hitTokens: 0, missTokens: 500, outputTokens: 50, requestCount: 3, cost: 4, currency: 'CNY' }] });
  assert.equal(budgetAt('2026-11-01T00:30:00.000Z', exportOf('2026-10-31')).estimated, true);
  const actual = budgetAt('2026-11-02T00:30:00.000Z', exportOf('2026-11-01'));
  assert.deepEqual([actual.used, actual.estimated], [4, false]);
  assert.equal(actual.note, tEn('planUsage.deepseek.budget.noteActual', { day: 'Nov 1' }));
});

test('the daily chart: the last 30 UTC days stacked by model, empty days included, with a word on where the history starts', () => {
  const balance = { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }], fetchedAt: FETCHED_AT };
  const card = buildDeepSeekPlanCard({ balance, totals: TOTALS, days: DAYS, now: NOW });
  const daily = card.charts.find((chart) => chart.id === 'deepseek-daily-spend-30d');
  assert.deepEqual([daily.label, daily.kind, daily.unit, daily.items.length], [dailySpendLabel(30), 'columns', 'cny', 30]);
  assert.deepEqual(daily.series, [{ key: 'deepseek-flash', label: 'DeepSeek Flash' }, { key: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' }]);
  assert.deepEqual([daily.items[0].key, daily.items[0].label, daily.items.at(-1).key, daily.items.at(-1).label], ['2026-09-22', 'Sep 22', '2026-10-21', 'Oct 21']);
  assert.deepEqual(daily.items.filter((item) => Object.values(item.values).some(Boolean)).map((item) => [item.key, item.values]), [
    ['2026-09-30', { 'deepseek-flash': 100, 'deepseek-v4-pro': 0 }],
    ['2026-10-20', { 'deepseek-flash': 6, 'deepseek-v4-pro': 0 }],
    ['2026-10-21', { 'deepseek-flash': 0, 'deepseek-v4-pro': 3 }],
  ]);
  assert.equal(daily.note, tEn('planUsage.deepseek.chart.dailyShortHistory', { day: 'Sep 30' }));
  // A history reaching back the whole 30 days needs no such word.
  const daily30 = (card30) => card30.charts.find((chart) => chart.id === 'deepseek-daily-spend-30d');
  const long = daily30(buildDeepSeekPlanCard({ balance, totals: TOTALS, days: { ...DAYS, firstDay: '2026-09-22' }, now: NOW }));
  assert.equal(long.note, tEn('planUsage.deepseek.chart.dailyEstimated'));
  // Nothing spent in the 30 days: no chart. Without a balance the chart is in dollars.
  assert.equal(buildDeepSeekPlanCard({ balance, totals: TOTALS, days: { days: DAYS.days.slice(0, 1), firstDay: '2026-09-30' }, now: '2026-11-15T12:00:00.000Z' }).charts.some((chart) => chart.id === 'deepseek-daily-spend-30d'), false);
  assert.deepEqual(daily30(buildDeepSeekPlanCard({ balance: null, totals: TOTALS, days: DAYS, now: NOW })).items.at(-1).values, { 'deepseek-flash': 0, 'deepseek-v4-pro': 0.42 });
  // Five models: every one is a series, the known ones first, none folded away.
  const many = daily30(buildDeepSeekPlanCard({
    balance,
    totals: TOTALS,
    now: NOW,
    days: { firstDay: '2026-10-01', days: ['deepseek-zeta', 'deepseek-alpha', 'deepseek-v4-pro', 'deepseek-flash', 'deepseek-beta'].map((model, index) => ({ day: '2026-10-21', model, costCny: index + 1, costUsd: index + 1 })) },
  }));
  assert.deepEqual(many.series.map((entry) => entry.key), ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-alpha', 'deepseek-beta', 'deepseek-zeta']);
  assert.deepEqual(many.items.at(-1).values, { 'deepseek-flash': 4, 'deepseek-v4-pro': 3, 'deepseek-alpha': 2, 'deepseek-beta': 5, 'deepseek-zeta': 1 });
});

test('the daily chart comes in 7, 30 and 90 days for the picker; "where the money goes" stays all time, always shown', () => {
  const balance = { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }], fetchedAt: FETCHED_AT };
  // NOW is Oct 21: Sep 30 is 21 days back, Aug 1 81, Jul 23 90 (out of every window).
  const days = {
    firstDay: '2026-07-01',
    days: [
      ...DAYS.days,
      { day: '2026-08-01', model: 'deepseek-v4-pro', costCny: 7, costUsd: 1 },
      { day: '2026-07-23', model: 'deepseek-zeta', costCny: 9, costUsd: 1 },
    ],
  };
  const card = buildDeepSeekPlanCard({ balance, totals: TOTALS, days, now: NOW });
  assert.deepEqual(card.charts.map((chart) => [chart.id, chart.label, chart.windowDays, chart.items.length]), [
    ['deepseek-daily-spend-7d', dailySpendLabel(7), 7, 7],
    ['deepseek-daily-spend-30d', dailySpendLabel(30), 30, 30],
    ['deepseek-daily-spend-90d', dailySpendLabel(90), 90, 90],
    ['deepseek-spend-shares', tEn('planUsage.deepseek.chart.moneyShares'), undefined, 2],
  ]);
  const [week, month, quarter] = card.charts;
  // The same series in every window, from the 90 days: a model keeps its colour.
  for (const chart of [week, month, quarter]) {
    assert.deepEqual(chart.series.map((entry) => entry.key), ['deepseek-flash', 'deepseek-v4-pro']);
  }
  assert.deepEqual([week.items[0].key, quarter.items[0].key, quarter.items.at(-1).key], ['2026-10-15', '2026-07-24', '2026-10-21']);
  const total = (chart) => chart.items.reduce((sum, item) => sum + Object.values(item.values).reduce((a, b) => a + b, 0), 0);
  assert.deepEqual([total(week), total(month), total(quarter)], [9, 109, 116]);
  assert.equal(Object.hasOwn(card.charts[3], 'windowDays'), false);
  assert.equal(card.charts[3].note, tEn('planUsage.deepseek.chart.moneySharesNote'));
  // Nothing in the last 7 days: no 7-day chart, the others stay.
  const quiet = buildDeepSeekPlanCard({ balance, totals: TOTALS, days, now: '2026-10-29T12:00:00.000Z' });
  assert.deepEqual(quiet.charts.map((chart) => chart.id), ['deepseek-daily-spend-30d', 'deepseek-daily-spend-90d', 'deepseek-spend-shares']);
  // The picker switches the daily chart and leaves the split shown.
  const html = renderPlanUsageHtml({ providers: [card] }, { activeProvider: 'deepseek', now: new Date(NOW), chartWindow: 7 });
  assert.match(html, /<input type="radio" name="plan-usage-chart-window-deepseek" value="7" checked>/);
  assert.ok(html.includes(`data-chart-id="deepseek-daily-spend-7d" role="group" aria-label="${escapeHtml(dailySpendLabel(7))}" data-window="7">`));
  assert.ok(html.includes(`data-chart-id="deepseek-daily-spend-30d" role="group" aria-label="${escapeHtml(dailySpendLabel(30))}" data-window="30" hidden>`));
  assert.ok(html.includes(`data-chart-id="deepseek-spend-shares" role="group" aria-label="${escapeHtml(tEn('planUsage.deepseek.chart.moneyShares'))}" data-unit="cost">`));
});

test('where the money goes: each model\'s cost split into cache hit, miss and output from its tokens, and what the cache saved', () => {
  const balance = { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }], fetchedAt: FETCHED_AT };
  const card = buildDeepSeekPlanCard({ balance, totals: TOTALS, now: NOW });
  const shares = card.charts.find((chart) => chart.id === 'deepseek-spend-shares');
  const round = (values) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Math.round(value * 1e6) / 1e6]));
  assert.deepEqual([shares.label, shares.kind, shares.unit], [tEn('planUsage.deepseek.chart.moneyShares'), 'bars', 'cny']);
  assert.deepEqual(shares.series.map((entry) => entry.key), ['hit', 'miss', 'output']);
  // Flash, ¥0.35 at off-peak weights 2M×0.02 : 150k×1 : 40k×4 = 40k : 150k : 160k.
  assert.deepEqual(shares.items.map((item) => [item.key, item.label, round(item.values)]), [
    ['deepseek-flash', 'DeepSeek Flash', { hit: 0.04, miss: 0.15, output: 0.16 }],
    ['deepseek-v4-pro', 'DeepSeek V4 Pro', { hit: 0, miss: 0.00168, output: 0.00252 }],
  ]);
  // 2M hits at the miss price would be ¥2.00; they cost ¥0.04.
  assert.equal(shares.summary, tEn('planUsage.deepseek.chart.cacheSaved', { amount: '¥1.96' }));
  assert.equal(shares.note, tEn('planUsage.deepseek.chart.moneySharesNote'));
  // With searches and fetches a fourth piece appears.
  const withTools = buildDeepSeekPlanCard({
    balance,
    totals: { models: [{ ...TOTALS.models[0], searchRequests: 40, fetchRequests: 5, toolsCostUsd: 0.03375, toolsCostCny: 0.225 }] },
    now: NOW,
  }).charts.find((chart) => chart.id === 'deepseek-spend-shares');
  assert.deepEqual(withTools.series.map((entry) => entry.key), ['hit', 'miss', 'output', 'tools']);
  assert.equal(withTools.series.at(-1).label, tEn('planUsage.deepseek.series.search'));
  assert.equal(round(withTools.items[0].values).tools, 0.225);
  // A model without a price is left out; nothing priced, no chart.
  const unknown = buildDeepSeekPlanCard({ balance, totals: { models: [{ model: 'deepseek-mystery', hitTokens: 1, missTokens: 1, outputTokens: 1, turnCount: 1, costUsd: null, costCny: null }] }, now: NOW });
  assert.equal(unknown.charts.some((chart) => chart.id === 'deepseek-spend-shares'), false);
  // The renderer draws it with a legend, text equivalents and a table.
  const html = renderPlanUsageHtml({ providers: [card] }, { activeProvider: 'deepseek', now: new Date(NOW) });
  assert.ok(html.includes(`data-chart-id="deepseek-spend-shares" role="group" aria-label="${escapeHtml(tEn('planUsage.deepseek.chart.moneyShares'))}"`));
  const [hitLabel, missLabel, outputLabel] = ['hit', 'miss', 'output'].map((key) => tEn(`planUsage.deepseek.series.${key}`));
  assert.ok(html.includes(`class="plan-usage-chart-row" tabindex="0" aria-label="${escapeHtml(`DeepSeek Flash: ¥0.35 (${hitLabel} ¥0.04 (11%), ${missLabel} ¥0.15 (43%), ${outputLabel} ¥0.16 (46%))`)}"`));
  assert.ok(html.includes(`class="plan-usage-chart-summary">${escapeHtml(tEn('planUsage.deepseek.chart.cacheSaved', { amount: '¥1.96' }))}<`));
});

// The imported export over the estimate (deepseek-usage-import.mjs).
const CNY_BALANCE = { ok: true, isAvailable: true, balances: [{ currency: 'CNY', total: 110, granted: 10, toppedUp: 100 }], fetchedAt: FETCHED_AT };
const OVERLAY_NOW = '2026-10-22T12:00:00.000Z';
const OVERLAY_TOTALS = {
  models: [
    { model: 'deepseek-flash', hitTokens: 3000, missTokens: 300, outputTokens: 30, searchRequests: 4, turnCount: 12, costUsd: 0.05, costCny: 0.35, toolsCostCny: 0.02, toolsCostUsd: 0.003, firstSeenAt: '2026-10-20T08:00:00.000Z', lastSeenAt: '2026-10-21T11:00:00.000Z' },
    { model: 'deepseek-v4-pro', hitTokens: 0, missTokens: 100, outputTokens: 10, turnCount: 1, costUsd: 0.0006, costCny: 0.0042, firstSeenAt: '2026-10-21T09:00:00.000Z', lastSeenAt: '2026-10-21T09:00:00.000Z' },
  ],
};
const OVERLAY_DAYS = {
  firstDay: '2026-09-01',
  days: [
    { day: '2026-10-20', model: 'deepseek-flash', hitTokens: 1000, missTokens: 100, outputTokens: 10, costCny: 0.1, costUsd: 0.014 },
    { day: '2026-10-21', model: 'deepseek-flash', hitTokens: 2000, missTokens: 200, outputTokens: 20, searchRequests: 4, costCny: 0.25, toolsCostCny: 0.02, costUsd: 0.036, toolsCostUsd: 0.003 },
    { day: '2026-10-21', model: 'deepseek-v4-pro', hitTokens: 0, missTokens: 100, outputTokens: 10, costCny: 0.0042, costUsd: 0.0006 },
  ],
};
const actualRow = (day, model, cost, requestCount, extra = {}) => ({ day, model, hitTokens: 5000, missTokens: 500, outputTokens: 50, requestCount, cost, currency: 'CNY', ...extra });

test('the export replaces the estimate per day and model on the days it covers, with its requests in the hints', () => {
  const actuals = { through: '2026-10-22T00:00:00+01:00', rows: [actualRow('2026-10-21', 'deepseek-flash', 0.5, 40)] };
  const card = buildDeepSeekPlanCard({ balance: CNY_BALANCE, totals: OVERLAY_TOTALS, days: OVERLAY_DAYS, now: OVERLAY_NOW, actuals });
  // Flash: 0.35 estimated less the 21st's 0.25, plus the export's 0.50. Its
  // search estimate of the 21st goes: the export's cost is everything. V4 Pro
  // is not in the export on the 21st, so nothing was spent on it then.
  assert.equal(noteText(card, 'deepseek-spend'), spendLine('labelActual', '¥0.60', '2026-10-20'));
  assert.deepEqual(rows(card, 'deepseek-spend-by-model').map((row) => [row.label, row.value, row.hint]), [
    ['DeepSeek Flash', '¥0.60', `${turnsSince(12, '2026-10-20')} · ${exportRequests(40)}`],
    ['DeepSeek V4 Pro', '¥0.00', turnsSince(1, '2026-10-21')],
  ]);
  assert.equal(card.details[0].label, tEn('planUsage.deepseek.byModel.labelActual'));
  assert.deepEqual(rows(card, 'deepseek-tokens-by-model')[0].value, tokenSplit('6.0k', '600', '60'));
  assert.equal(
    noteText(card, 'deepseek-actual'),
    tEn('planUsage.deepseek.actual.note', { through: '2026-10-22 00:00 UTC+01:00' }),
  );
  const daily = card.charts.find((chart) => chart.id === 'deepseek-daily-spend-30d');
  assert.deepEqual(daily.items.filter((item) => Object.values(item.values).some(Boolean)).map((item) => [item.key, item.values]), [
    ['2026-10-20', { 'deepseek-flash': 0.1, 'deepseek-v4-pro': 0 }],
    ['2026-10-21', { 'deepseek-flash': 0.5, 'deepseek-v4-pro': 0 }],
  ]);
  assert.equal(daily.note, tEn('planUsage.deepseek.chart.dailyActual'));
});

test('days after the export keep the estimate; a model only in the export gets a row of its own', () => {
  const actuals = {
    through: '2026-10-21T00:00:00+01:00',
    rows: [actualRow('2026-10-20', 'deepseek-flash', 0.3, 20), actualRow('2026-10-20', 'deepseek-v4-flash-new', 0.07, 3)],
  };
  const card = buildDeepSeekPlanCard({ balance: CNY_BALANCE, totals: OVERLAY_TOTALS, days: OVERLAY_DAYS, now: OVERLAY_NOW, actuals, monthlyBudget: 10, monthlyBudgetCurrency: 'CNY' });
  // Flash: 0.35 − 0.10 + 0.30, and the 21st's estimate with its searches stays.
  assert.deepEqual(rows(card, 'deepseek-spend-by-model').map((row) => [row.label, row.value, row.hint]), [
    ['DeepSeek Flash', '¥0.55', `${turnsSince(12, '2026-10-20')} · ${exportRequests(20)}`],
    ['DeepSeek V4 Pro', '¥0.0042', turnsSince(1, '2026-10-21')],
    ['deepseek-v4-flash-new', '¥0.07', exportRequests(3)],
    [searchLabel(), '¥0.02', searchesText(4)],
  ]);
  // The month's budget bar counts the export's days too.
  const budget = card.meters.find((meter) => meter.id === 'deepseek-monthly-budget');
  assert.equal(budget.used, Math.round((0.3 + 0.07 + 0.25 + 0.02 + 0.0042) * 100) / 100);
  assert.equal(budget.note, tEn('planUsage.deepseek.budget.noteActual', { day: 'Oct 1' }));
  // Partly DeepSeek's own figures: no "estimated" flag on the bar.
  assert.equal(budget.estimated, false);
  const html = renderPlanUsageHtml({ providers: [card] }, { activeProvider: 'deepseek', now: new Date(OVERLAY_NOW) });
  const budgetHtml = html.slice(html.indexOf('data-meter-id="deepseek-monthly-budget"'));
  assert.doesNotMatch(budgetHtml.slice(0, budgetHtml.indexOf('</div>', budgetHtml.indexOf('plan-usage-meter-head'))), /plan-usage-flag">estimated/);
  // Export days of another month leave the bar estimated.
  const lastMonth = { through: '2026-10-01T00:00:00+01:00', rows: [actualRow('2026-09-30', 'deepseek-flash', 0.3, 20)] };
  const september = buildDeepSeekPlanCard({ balance: CNY_BALANCE, totals: OVERLAY_TOTALS, days: OVERLAY_DAYS, now: OVERLAY_NOW, actuals: lastMonth, monthlyBudget: 10, monthlyBudgetCurrency: 'CNY' })
    .meters.find((meter) => meter.id === 'deepseek-monthly-budget');
  assert.equal(september.estimated, true);
  assert.equal(september.note, tEn('planUsage.deepseek.budget.note', { day: 'Oct 1' }));
});

test('a gap between two imports keeps its estimate', () => {
  // Imports of the 18th and of the 21st; the 20th lies between them.
  const actuals = {
    through: '2026-10-22T00:00:00+01:00',
    rows: [actualRow('2026-10-18', 'deepseek-flash', 0.2, 10), actualRow('2026-10-21', 'deepseek-flash', 0.5, 40)],
    coveredDays: [{ day: '2026-10-18', currency: 'CNY' }, { day: '2026-10-21', currency: 'CNY' }],
  };
  const { days, totals, actual } = overlayDeepSeekActuals({ totals: OVERLAY_TOTALS, days: OVERLAY_DAYS, actuals, currency: 'CNY' });
  assert.deepEqual(actual.days, ['2026-10-18', '2026-10-21']);
  const flash20 = days.days.find((row) => row.day === '2026-10-20' && row.model === 'deepseek-flash');
  assert.deepEqual([flash20.costCny, flash20.hitTokens], [0.1, 1000]);
  // 0.35 − 0.25 (the 21st) + 0.20 + 0.50; the 20th's 0.10 stays in.
  assert.equal(totals.models.find((entry) => entry.model === 'deepseek-flash').costCny, 0.8);
});

test('a day another key of the export covers replaces the estimate too; one in another currency does not', () => {
  const actuals = {
    through: '2026-10-22T00:00:00+01:00',
    rows: [actualRow('2026-10-21', 'deepseek-flash', 0.5, 40)],
    coveredDays: [{ day: '2026-10-20', currency: 'CNY' }, { day: '2026-10-21', currency: 'CNY' }, { day: '2026-10-19', currency: 'USD' }],
  };
  const { days, actual } = overlayDeepSeekActuals({ totals: OVERLAY_TOTALS, days: OVERLAY_DAYS, actuals, currency: 'CNY' });
  assert.deepEqual(actual.days, ['2026-10-20', '2026-10-21']);
  const flash20 = days.days.find((row) => row.day === '2026-10-20' && row.model === 'deepseek-flash');
  assert.deepEqual([flash20.costCny, flash20.hitTokens], [0, 0]);
});

test('export days before the daily history are left out and named on the card', () => {
  // The daily history starts on the 20th; the totals hold turns before it.
  const days = { ...OVERLAY_DAYS, firstDay: '2026-10-20' };
  const actuals = {
    through: '2026-10-22T00:00:00+01:00',
    rows: [actualRow('2026-10-15', 'deepseek-flash', 9, 400), actualRow('2026-10-21', 'deepseek-flash', 0.5, 40)],
  };
  const overlay = overlayDeepSeekActuals({ totals: OVERLAY_TOTALS, days, actuals, currency: 'CNY' });
  assert.deepEqual(overlay.actual.days, ['2026-10-21']);
  assert.equal(overlay.actual.leftOutBefore, '2026-10-20');
  // Not 0.35 − 0.25 + 9 + 0.5: the 15th's turns are in the estimate already.
  assert.equal(overlay.totals.models.find((entry) => entry.model === 'deepseek-flash').costCny, 0.6);
  const card = buildDeepSeekPlanCard({ balance: CNY_BALANCE, totals: OVERLAY_TOTALS, days, now: OVERLAY_NOW, actuals });
  assert.equal(noteText(card, 'deepseek-spend'), spendLine('labelActual', '¥0.60', '2026-10-20'));
  assert.equal(
    noteText(card, 'deepseek-actual'),
    `${tEn('planUsage.deepseek.actual.note', { through: '2026-10-22 00:00 UTC+01:00' })} ${tEn('planUsage.deepseek.actual.leftOutBefore', { day: 'Oct 20' })}`,
  );

  // Only days before the history: nothing is used, the card says why.
  const early = { through: '2026-10-16T00:00:00+01:00', rows: [actualRow('2026-10-15', 'deepseek-flash', 9, 400)] };
  const estimateOnly = buildDeepSeekPlanCard({ balance: CNY_BALANCE, totals: OVERLAY_TOTALS, days, now: OVERLAY_NOW, actuals: early });
  assert.equal(noteText(estimateOnly, 'deepseek-spend'), spendLine('label', '¥0.37', '2026-10-20'));
  assert.equal(noteText(estimateOnly, 'deepseek-actual'), tEn('planUsage.deepseek.actual.leftOutBefore', { day: 'Oct 20' }));

  // No daily history but turns in the totals: the export is left out whole.
  const none = overlayDeepSeekActuals({ totals: OVERLAY_TOTALS, days: { days: [], firstDay: null }, actuals, currency: 'CNY' });
  assert.equal(none.actual, null);
  assert.deepEqual(none.leftOut, { leftOutAll: true });
  // No history and no turns: nothing to count twice, the export is used.
  assert.deepEqual(overlayDeepSeekActuals({ totals: { models: [] }, days: { days: [], firstDay: null }, actuals, currency: 'CNY' }).actual.days, ['2026-10-15', '2026-10-21']);
});

test('the first day of the daily history is left out: its earlier turns are only in the totals', () => {
  // Upgraded on the 21st at 14:00 UTC: a turn at 09:00 that day is in the
  // totals only, with no backfill into the daily row. The export's 21st
  // would count it a second time.
  const days = { ...OVERLAY_DAYS, firstDay: '2026-10-21' };
  const onlyFirst = { through: '2026-10-22T00:00:00+01:00', rows: [actualRow('2026-10-21', 'deepseek-flash', 0.5, 40)] };
  const overlay = overlayDeepSeekActuals({ totals: OVERLAY_TOTALS, days, actuals: onlyFirst, currency: 'CNY' });
  assert.equal(overlay.actual, null);
  assert.deepEqual(overlay.leftOut, { leftOutBefore: '2026-10-21' });
  assert.equal(overlay.totals, OVERLAY_TOTALS);
  assert.equal(overlay.days, days);
  const card = buildDeepSeekPlanCard({ balance: CNY_BALANCE, totals: OVERLAY_TOTALS, days, now: OVERLAY_NOW, actuals: onlyFirst });
  assert.match(noteText(card, 'deepseek-spend'), new RegExp(`^${escapeRe(tEn('planUsage.deepseek.spend.text', { label: tEn('planUsage.deepseek.spend.label'), value: '' }))}`));
  assert.equal(noteText(card, 'deepseek-actual'), tEn('planUsage.deepseek.actual.leftOutBefore', { day: 'Oct 21' }));
  // The day after is used.
  const withNext = { ...onlyFirst, through: '2026-10-23T00:00:00+01:00', rows: [...onlyFirst.rows, actualRow('2026-10-22', 'deepseek-flash', 0.2, 10)] };
  const next = overlayDeepSeekActuals({ totals: OVERLAY_TOTALS, days, actuals: withNext, currency: 'CNY' });
  assert.deepEqual(next.actual.days, ['2026-10-22']);
  assert.equal(next.actual.leftOutBefore, '2026-10-21');
});

test('an export in another currency than the card\'s leaves the estimate as it is', () => {
  const usdBalance = { ok: true, isAvailable: true, balances: [{ currency: 'USD', total: 4.5, granted: 0, toppedUp: 4.5 }], fetchedAt: FETCHED_AT };
  const actuals = { through: '2026-10-22T00:00:00+01:00', rows: [actualRow('2026-10-21', 'deepseek-flash', 0.5, 40)] };
  const base = { balance: usdBalance, totals: OVERLAY_TOTALS, days: OVERLAY_DAYS, now: OVERLAY_NOW };
  assert.deepEqual(buildDeepSeekPlanCard({ ...base, actuals }), buildDeepSeekPlanCard(base));
  assert.deepEqual(buildDeepSeekPlanCard({ ...base, actuals: null }), buildDeepSeekPlanCard(base));
  assert.deepEqual(overlayDeepSeekActuals({ totals: OVERLAY_TOTALS, days: OVERLAY_DAYS, actuals, currency: 'USD' }), { totals: OVERLAY_TOTALS, days: OVERLAY_DAYS, actual: null });
});

test('the overlay keeps the other currency\'s estimate and never goes below zero', () => {
  // Totals that hold less than the covered days (0.10 against the 21st's
  // 0.25): the export's 0.05 makes no negative spend.
  const actuals = { through: '2026-10-22T00:00:00+01:00', rows: [actualRow('2026-10-21', 'deepseek-flash', 0.05, 40)] };
  const shrunk = { models: [{ ...OVERLAY_TOTALS.models[0], costCny: 0.1 }] };
  const { totals, days } = overlayDeepSeekActuals({ totals: shrunk, days: OVERLAY_DAYS, actuals, currency: 'CNY' });
  assert.equal(totals.models[0].costCny, 0);
  assert.equal(totals.models[0].costUsd, 0.05);
  assert.equal(totals.models[0].toolsCostCny, 0);
  assert.equal(totals.models[0].searchRequests, 0);
  const flash21 = days.days.find((row) => row.day === '2026-10-21' && row.model === 'deepseek-flash');
  assert.deepEqual([flash21.costCny, flash21.toolsCostCny, flash21.costUsd, flash21.requestCount], [0.05, 0, 0.036, 40]);
});

test('the renderer shows the export\'s note', () => {
  const actuals = { through: '2026-10-22T00:00:00+01:00', rows: [actualRow('2026-10-21', 'deepseek-flash', 0.5, 40)] };
  const card = buildDeepSeekPlanCard({ balance: CNY_BALANCE, totals: OVERLAY_TOTALS, days: OVERLAY_DAYS, now: OVERLAY_NOW, actuals });
  const html = renderPlanUsageHtml({ providers: [card] }, { activeProvider: 'deepseek' });
  assert.ok(html.includes(escapeHtml(tEn('planUsage.deepseek.actual.note', { through: '2026-10-22 00:00 UTC+01:00' }))));
  assert.ok(html.includes(escapeHtml(`${turnsSince(12, '2026-10-20')} · ${exportRequests(40)}`)));
});

test('token twins: the daily chart in tokens over the same UTC days by model, and the token counts behind "where the money goes"', () => {
  const card = buildDeepSeekPlanCard({ balance: CNY_BALANCE, totals: OVERLAY_TOTALS, days: OVERLAY_DAYS, now: OVERLAY_NOW });
  for (const windowDays of [7, 30, 90]) {
    const daily = card.charts.find((chart) => chart.id === `deepseek-daily-spend-${windowDays}d`);
    const twin = daily.tokens;
    assert.deepEqual(
      [twin.id, twin.label, twin.kind, twin.unit, twin.windowDays, twin.summary],
      [`deepseek-daily-tokens-${windowDays}d`, tEn('planUsage.deepseek.chart.dailyTokens', { days: windowDays }), 'columns', 'tokens', windowDays, null],
    );
    // The money chart's series (so its colours) and its UTC days.
    assert.deepEqual(twin.series, daily.series);
    assert.deepEqual(twin.items.map((item) => [item.key, item.label]), daily.items.map((item) => [item.key, item.label]));
    assert.equal(twin.items.at(-1).key, '2026-10-22');
    // Cache hits, cache misses and output together.
    assert.deepEqual(twin.items.filter((item) => Object.values(item.values).some(Boolean)).map((item) => [item.key, item.values]), [
      ['2026-10-20', { 'deepseek-flash': 1110, 'deepseek-v4-pro': 0 }],
      ['2026-10-21', { 'deepseek-flash': 2220, 'deepseek-v4-pro': 110 }],
    ]);
    assert.equal(twin.note, tEn('planUsage.deepseek.chart.dailyTokensEstimated'));
    assert.equal('tokens' in twin || 'tokensNote' in twin, false);
  }
  const shares = card.charts.find((chart) => chart.id === 'deepseek-spend-shares');
  assert.deepEqual(shares.tokens, {
    id: 'deepseek-token-shares',
    label: tEn('planUsage.deepseek.chart.tokenShares'),
    kind: 'bars',
    unit: 'tokens',
    series: ['hit', 'miss', 'output'].map((key) => ({ key, label: tEn(`planUsage.deepseek.series.${key}`) })),
    items: [
      { key: 'deepseek-flash', label: 'DeepSeek Flash', values: { hit: 3000, miss: 300, output: 30 } },
      { key: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', values: { hit: 0, miss: 100, output: 10 } },
    ],
    note: tEn('planUsage.deepseek.chart.allTime'),
    summary: null,
  });
  // Searches have a cost and no tokens: a piece of the money chart only.
  assert.deepEqual(shares.series.map((entry) => entry.key), ['hit', 'miss', 'output', 'tools']);
  // A model without a price is in the tokens, though not in the money.
  const mystery = buildDeepSeekPlanCard({
    balance: CNY_BALANCE,
    totals: { models: [...OVERLAY_TOTALS.models, { model: 'deepseek-mystery', hitTokens: 1, missTokens: 2, outputTokens: 3, turnCount: 1, costUsd: null, costCny: null }] },
    now: OVERLAY_NOW,
  }).charts.find((chart) => chart.id === 'deepseek-spend-shares');
  assert.deepEqual(mystery.items.map((item) => item.key), ['deepseek-flash', 'deepseek-v4-pro']);
  assert.deepEqual(mystery.tokens.items.at(-1), { key: 'deepseek-mystery', label: 'deepseek-mystery', values: { hit: 1, miss: 2, output: 3 } });
  // Day rows without token counts: the money chart stands alone.
  const bare = buildDeepSeekPlanCard({ balance: CNY_BALANCE, totals: TOTALS, days: DAYS, now: NOW });
  assert.equal('tokens' in bare.charts.find((chart) => chart.id === 'deepseek-daily-spend-30d'), false);
});

test('token twins: the money charts and every figure outside the charts are what they were without them', () => {
  const card = buildDeepSeekPlanCard({ balance: CNY_BALANCE, totals: OVERLAY_TOTALS, days: OVERLAY_DAYS, now: OVERLAY_NOW, monthlyBudget: 4 });
  // The same card from day rows and totals that carry the money alone: no
  // twins, and nothing else differs.
  const moneyOnly = buildDeepSeekPlanCard({
    balance: CNY_BALANCE,
    totals: OVERLAY_TOTALS,
    days: { ...OVERLAY_DAYS, days: OVERLAY_DAYS.days.map(({ hitTokens, missTokens, outputTokens, ...rest }) => rest) },
    now: OVERLAY_NOW,
    monthlyBudget: 4,
  });
  const withoutTwins = (charts) => charts.map(({ tokens, ...chart }) => chart);
  assert.ok(card.charts.every((chart) => chart.tokens));
  assert.deepEqual(withoutTwins(card.charts), withoutTwins(moneyOnly.charts));
  assert.deepEqual({ ...card, charts: null }, { ...moneyOnly, charts: null });
  const daily = card.charts.find((chart) => chart.id === 'deepseek-daily-spend-30d');
  assert.deepEqual(daily.items.slice(-3).map((item) => [item.key, item.values]), [
    ['2026-10-20', { 'deepseek-flash': 0.1, 'deepseek-v4-pro': 0 }],
    ['2026-10-21', { 'deepseek-flash': 0.27, 'deepseek-v4-pro': 0.0042 }],
    ['2026-10-22', { 'deepseek-flash': 0, 'deepseek-v4-pro': 0 }],
  ]);
});

test('token twins: on the days of the DeepSeek export the tokens are the export\'s, and the note says so', () => {
  const actuals = { through: '2026-10-22T00:00:00+01:00', rows: [actualRow('2026-10-21', 'deepseek-flash', 0.5, 40)] };
  const card = buildDeepSeekPlanCard({ balance: CNY_BALANCE, totals: OVERLAY_TOTALS, days: OVERLAY_DAYS, now: OVERLAY_NOW, actuals });
  const twin = card.charts.find((chart) => chart.id === 'deepseek-daily-spend-30d').tokens;
  assert.deepEqual(twin.items.filter((item) => Object.values(item.values).some(Boolean)).map((item) => [item.key, item.values]), [
    ['2026-10-20', { 'deepseek-flash': 1110, 'deepseek-v4-pro': 0 }],
    ['2026-10-21', { 'deepseek-flash': 5550, 'deepseek-v4-pro': 0 }],
  ]);
  assert.equal(twin.note, tEn('planUsage.deepseek.chart.dailyTokensActual'));
});

test('the card follows the locale it is built for: en and no locale are the same card, and a locale without a catalog falls back to English', () => {
  const actuals = { through: '2026-10-22T00:00:00+01:00', rows: [actualRow('2026-10-21', 'deepseek-flash', 0.5, 40)] };
  const options = {
    balance: { ...CNY_BALANCE, isAvailable: false },
    balanceReferences: [{ currency: 'CNY', referenceTotal: 150, lastTotal: 110, referenceAt: '2026-10-15T09:00:00.000Z' }],
    totals: { models: [...OVERLAY_TOTALS.models, { model: 'deepseek-v5', hitTokens: 0, missTokens: 10, outputTokens: 10, searchRequests: 2, fetchRequests: 1, turnCount: 2, costUsd: null, costCny: null, firstSeenAt: FETCHED_AT, lastSeenAt: FETCHED_AT }] },
    days: OVERLAY_DAYS,
    now: OVERLAY_NOW,
    actuals,
    monthlyBudget: 10,
  };
  const english = buildDeepSeekPlanCard({ ...options, locale: 'en' });
  assert.deepEqual(buildDeepSeekPlanCard(options), english);
  assert.equal(tServer('pt', 'planUsage.deepseek.link.topUp', tEn('planUsage.deepseek.link.topUp')), tEn('planUsage.deepseek.link.topUp'));
  assert.deepEqual(buildDeepSeekPlanCard({ ...options, locale: 'pt' }), english);
  // The unavailable card and the starting-balance note too.
  assert.deepEqual(buildDeepSeekPlanCard({ balance: null, totals: null, now: NOW, locale: 'pt' }), buildDeepSeekPlanCard({ balance: null, totals: null, now: NOW }));
  const starting = { amount: 50, setAt: '2026-10-21T13:00:00.000Z' };
  const toppedUp = { currency: 'CNY', referenceTotal: 140, lastTotal: 140, referenceAt: '2026-10-23T09:00:00.000Z', roseAt: '2026-10-23T09:00:00.000Z', roseFromAt: '2026-10-22T09:00:00.000Z' };
  assert.equal(deepseekStartingBalanceNote(starting, [toppedUp], { locale: 'pt' }), deepseekStartingBalanceNote(starting, [toppedUp]));
});

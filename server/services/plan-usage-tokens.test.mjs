import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createTokenUsageService } from './token-usage-service.mjs';
import {
  appendTokenSections,
  buildTokenSections,
  formatTokenCount,
  formatTokenSplit,
  tokenSectionNote,
  tokenTwin,
  totalTokens,
} from './plan-usage-tokens.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';

// Counts are made up.

// The split value's text for four counts (as formatTokenCount writes them).
const split = (input, output, cacheWrite, cacheRead) => [
  tEn('planUsage.tokens.short.input', { count: input }),
  tEn('planUsage.tokens.short.output', { count: output }),
  tEn('planUsage.tokens.short.cacheWrite', { count: cacheWrite }),
  tEn('planUsage.tokens.short.cacheRead', { count: cacheRead }),
].join(' · ');
const cacheShare = (percent) => tEn('planUsage.tokens.cacheShare', { percent });
const modelHint = (today, allTime) => tEn('planUsage.tokens.modelHint', { today, allTime });
const since = (day) => tEn('planUsage.tokens.countingSince', { day });
const chartLabel = (nameKey, days, path) => `${tEn('planUsage.tokenCharts.windowLabel', { name: tEn(nameKey), days })} — ${path}`;

function setup({ at = '2026-11-02T10:00:00.000Z' } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = { ms: Date.parse(at) };
  const service = createTokenUsageService({ db, now: () => clock.ms, timeZone: 'UTC', logger: { warn() {} } });
  let turn = 0;
  const book = (provider, models, { billing = '' } = {}) => {
    turn += 1;
    const { report } = normalizeTurnTokenUsageReport({ conversationId: 'conv-1', turnId: `t-${turn}`, models });
    service.recordTurn({ conversationId: 'conv-1', provider, billing, report });
  };
  const backfill = (provider, day, model, input) => db.prepare(`
    INSERT INTO token_usage_days (day, provider, billing, model, source, input_tokens, output_tokens, cache_read_tokens, turn_count, first_seen_at, last_seen_at, updated_at)
    VALUES (?, ?, '', ?, 'backfill', ?, 10, 100, 1, ?, ?, 'x')
  `).run(day, provider, model, input, `${day}T00:00:00.000Z`, `${day}T00:00:00.000Z`);
  return { db, clock, service, book, backfill };
}

const groupOf = (service, provider, billing = '') => service.readPeriods({ provider }).groups.find((group) => group.billing === billing);

test('token counts: "—" for unknown, then k, M and B; 0 stays 0', () => {
  assert.equal(formatTokenCount(null), '—');
  assert.equal(formatTokenCount(undefined), '—');
  assert.equal(formatTokenCount(0), '0');
  assert.equal(formatTokenCount(999), '999');
  assert.equal(formatTokenCount(1000), '1k');
  assert.equal(formatTokenCount(340_000), '340k');
  assert.equal(formatTokenCount(1_234_567), '1.2M');
  assert.equal(formatTokenCount(999_949), '999.9k');
  assert.equal(formatTokenCount(999_950), '1M');
  assert.equal(formatTokenCount(45_300_000), '45.3M');
  assert.equal(formatTokenCount(2_500_000_000), '2.5B');
  assert.equal(formatTokenCount(999_900_000_000), '999.9B');
});

test('the split value, worst case included, stays within the agent card\'s 120 characters', () => {
  assert.equal(formatTokenSplit({ inputTokens: 1_200_000, outputTokens: 340_000, cacheWriteTokens: null, cacheReadTokens: 45_300_000 }), split('1.2M', '340k', '—', '45.3M'));
  const worst = formatTokenSplit({ inputTokens: 999_900_000_000, outputTokens: 999_900_000_000, cacheWriteTokens: 999_900_000_000, cacheReadTokens: 999_900_000_000 });
  assert.equal(worst, split('999.9B', '999.9B', '999.9B', '999.9B'));
  assert.ok(worst.length < 120);
});

test('two sections per group: the periods, then the models this month', () => {
  const { service, book, clock } = setup({ at: '2026-10-20T10:00:00.000Z' });
  book('cursor', [{ model: 'composer-2', inputTokens: 100, outputTokens: 10, cacheWriteTokens: 0, cacheReadTokens: 300 }]);
  clock.ms = Date.parse('2026-11-02T10:00:00.000Z');
  book('cursor', [{ model: 'composer-2', inputTokens: 1_000, outputTokens: 50, cacheWriteTokens: 0, cacheReadTokens: 3_000 }, { model: 'gpt-5.5', inputTokens: 5, outputTokens: 5, cacheWriteTokens: 0, cacheReadTokens: 0 }]);
  const [periods, byModel] = buildTokenSections(groupOf(service, 'cursor'));
  assert.equal(periods.id, 'cursor-token-usage');
  assert.equal(periods.label, tEn('planUsage.tokens.section'));
  assert.deepEqual(periods.rows.map((row) => [row.label, row.value, row.hint]), [
    [tEn('planUsage.tokens.period.today'), split('1k', '55', '0', '3k'), cacheShare(75)],
    [tEn('planUsage.tokens.period.month'), split('1k', '55', '0', '3k'), cacheShare(75)],
    [tEn('planUsage.tokens.period.allTime'), split('1.1k', '65', '0', '3.3k'), cacheShare(75)],
  ]);
  assert.equal(periods.note, since('Oct 20, 2026'));
  assert.equal(byModel.id, 'cursor-token-usage-by-model');
  assert.equal(byModel.label, tEn('planUsage.tokens.byModel'));
  assert.deepEqual(byModel.rows.map((row) => [row.label, row.value, row.hint]), [
    ['composer-2', split('1k', '50', '0', '3k'), modelHint('4k', '4.5k')],
    ['gpt-5.5', split('5', '5', '0', '0'), modelHint('10', '10')],
  ]);
});

test('an empty period says so; a model idle this month has no row', () => {
  const { service, book, clock } = setup({ at: '2026-10-20T10:00:00.000Z' });
  book('grok', [{ model: 'grok-5', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }]);
  clock.ms = Date.parse('2026-11-02T10:00:00.000Z');
  const sections = buildTokenSections(groupOf(service, 'grok'));
  assert.deepEqual(sections[0].rows.map((row) => row.value).slice(0, 2), [tEn('planUsage.tokens.noTurns'), tEn('planUsage.tokens.noTurns')]);
  // Nothing this month: the by-model section has no rows and is left out.
  assert.equal(sections.length, 1);
});

test('a field nobody reported is "—", and the note names who does not report it', () => {
  const { service, book } = setup();
  book('github', [{ model: 'gpt-5.5', inputTokens: 100, outputTokens: 10, cacheReadTokens: 50 }], { billing: 'byok-openai' });
  const group = groupOf(service, 'github', 'byok-openai');
  const [periods, byModel] = buildTokenSections(group);
  assert.equal(periods.id, 'github-token-usage-byok-openai');
  assert.equal(periods.label, tEn('planUsage.tokens.sectionOwnKey', { key: 'OpenAI' }));
  assert.equal(byModel.label, tEn('planUsage.tokens.byModelOwnKey', { key: 'OpenAI' }));
  assert.equal(periods.rows[0].value, split('100', '10', '—', '50'));
  assert.equal(periods.note, `${tEn('planUsage.tokens.notReported.cacheWrite', { who: 'OpenAI' })} ${since('Nov 2, 2026')}`);
});

test('a field some turns left out is summed where reported, and the note says so', () => {
  const { service, book } = setup();
  book('grok', [{ model: 'grok-5', inputTokens: 10, outputTokens: 1, cacheReadTokens: 5, cacheWriteTokens: 2 }]);
  book('grok', [{ model: 'grok-5', inputTokens: 10, outputTokens: 1, cacheReadTokens: 5 }]);
  // One day row, so the day sum hides the gap; a second model shows it.
  book('grok', [{ model: 'grok-5-mini', inputTokens: 3, outputTokens: 1, cacheReadTokens: 0 }]);
  const note = tokenSectionNote(groupOf(service, 'grok'));
  assert.equal(note, `${tEn('planUsage.tokens.partly.cacheWrite')} ${since('Nov 2, 2026')}`);
});

test('Claude API and DeepSeek: the backfill note dates from the first counted turn; since is the first copied day', () => {
  const { service, book, backfill } = setup();
  backfill('claude-api', '2026-09-14', 'claude-sonnet-5-5', 500);
  book('claude-api', [{ model: 'claude-sonnet-5-5', inputTokens: 10, outputTokens: 1, cacheWriteTokens: 4, cacheReadTokens: 20 }]);
  const group = groupOf(service, 'claude-api');
  assert.equal(tokenSectionNote(group), `${tEn('planUsage.tokens.backfillBefore', { day: 'Nov 2, 2026' })} ${since('Sep 14, 2026')}`);
  // Copied days alone: no turn yet.
  const only = setup();
  only.backfill('deepseek', '2026-10-30', 'deepseek-flash', 40);
  const [periods] = buildTokenSections(groupOf(only.service, 'deepseek'));
  assert.equal(periods.rows[2].value, split('40', '10', '—', '100'));
  assert.equal(periods.note, `${tEn('planUsage.tokens.backfillDays')} ${since('Oct 30, 2026')}`);
});

test('the backfill note never shows on another tab', () => {
  const { service, book } = setup();
  book('claude', [{ model: 'claude-opus-5-5', inputTokens: 1, outputTokens: 1, cacheWriteTokens: 1, cacheReadTokens: 1 }]);
  // A copied-day flag on another provider (not possible from 0036) still adds no note.
  const group = { ...groupOf(service, 'claude'), backfilled: { today: true, month: true, allTime: true }, firstTurnsDay: '2026-11-02' };
  assert.doesNotMatch(tokenSectionNote(group), /cache writes/);
});

test('appendTokenSections adds the groups to their cards, the plan before the own keys, and leaves the rest alone', () => {
  const { service, book } = setup();
  book('github', [{ model: 'gpt-5.5', inputTokens: 9, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0 }], { billing: 'byok-openai' });
  book('github', [{ model: 'gpt-5.5', inputTokens: 4, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0 }]);
  const cards = [
    { provider: 'github', details: [{ id: 'existing', label: 'Existing', rows: [] }] },
    { provider: 'cursor', details: [] },
  ];
  appendTokenSections(cards, (options) => service.readPeriods(options));
  assert.deepEqual(cards[0].details.map((section) => section.id), [
    'existing', 'github-token-usage', 'github-token-usage-by-model', 'github-token-usage-byok-openai', 'github-token-usage-by-model-byok-openai',
  ]);
  assert.deepEqual(cards[1].details, []);
  // A failing read changes nothing.
  const kept = [{ provider: 'grok', details: [] }];
  appendTokenSections(kept, () => { throw new Error('locked'); });
  assert.deepEqual(kept[0].details, []);
});

test('appendTokenSections adds each group\'s charts after the card\'s own, the plan first; none to DeepSeek or without rows', () => {
  const { service, book } = setup();
  book('github', [{ model: 'gpt-5.5', inputTokens: 9, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0 }], { billing: 'byok-openai' });
  book('github', [{ model: 'gpt-5.5', inputTokens: 4, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0 }]);
  book('deepseek', [{ model: 'deepseek-flash', inputTokens: 4, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0 }]);
  book('claude', [{ model: 'claude-opus-5-5', inputTokens: 4, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, costUsd: 0.5 }]);
  const own = { id: 'own-chart', label: 'Own', kind: 'columns', series: [], items: [] };
  const cards = [
    { provider: 'github', details: [], charts: [own] },
    { provider: 'deepseek', details: [], charts: [own] },
    { provider: 'cursor', details: [], charts: [] },
    { provider: 'claude', details: [] },
  ];
  appendTokenSections(cards, (options) => service.readPeriods(options));
  assert.deepEqual(cards[0].charts.map((chart) => chart.id), [
    'own-chart',
    'github-daily-tokens-7d', 'github-token-shares-7d', 'github-daily-tokens-30d', 'github-token-shares-30d', 'github-daily-tokens-90d', 'github-token-shares-90d',
    'github-daily-tokens-byok-openai-7d', 'github-token-shares-byok-openai-7d', 'github-daily-tokens-byok-openai-30d', 'github-token-shares-byok-openai-30d', 'github-daily-tokens-byok-openai-90d', 'github-token-shares-byok-openai-90d',
  ]);
  // DeepSeek draws its own charts; it still gets its Tokens sections.
  assert.deepEqual(cards[1].charts, [own]);
  assert.ok(cards[1].details.some((section) => section.id === 'deepseek-token-usage'));
  assert.deepEqual(cards[2].charts, []);
  // Booked today: "Nov 2" is the last column, at Claude Code's figure.
  const claude = cards[3].charts.find((chart) => chart.id === 'claude-daily-spend-30d');
  assert.deepEqual([claude.unit, claude.items.at(-1).label, claude.items.at(-1).values], ['usd', 'Nov 2', { 'model:claude-opus-5-5': 0.5 }]);
  // A failing read changes nothing.
  const kept = [{ provider: 'grok', details: [], charts: [own] }];
  appendTokenSections(kept, () => { throw new Error('locked'); });
  assert.deepEqual(kept[0], { provider: 'grok', details: [], charts: [own] });
});

test('a tab may name its models: the label where it has one, the raw id where it has none', () => {
  const { service, book } = setup();
  book('claude-api', [
    { model: 'claude-sonnet-5-5', inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0 },
    { model: 'claude-new-model', inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0 },
  ]);
  const cards = [{ provider: 'claude-api', details: [] }, { provider: 'cursor', details: [] }];
  const asked = [];
  appendTokenSections(cards, (options) => service.readPeriods(options), {
    modelLabelFor: (provider) => {
      asked.push(provider);
      return provider === 'claude-api' ? (model) => (model === 'claude-sonnet-5-5' ? 'Claude Sonnet 5.5 (Console)' : null) : null;
    },
  });
  const byModel = cards[0].details.find((section) => section.id === 'claude-api-token-usage-by-model');
  // Sorted by the name shown.
  assert.deepEqual(byModel.rows.map((row) => row.label), ['Claude Sonnet 5.5 (Console)', 'claude-new-model']);
  assert.deepEqual(asked, ['claude-api']);
});

test('both sections of every group open expanded', () => {
  const { service, book } = setup();
  book('github', [{ model: 'gpt-5.5', inputTokens: 4, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0 }]);
  book('github', [{ model: 'gpt-5.5', inputTokens: 9, outputTokens: 1, cacheReadTokens: 0 }], { billing: 'byok-openai' });
  const sections = service.readPeriods({ provider: 'github' }).groups.flatMap((group) => buildTokenSections(group));
  assert.equal(sections.length, 4);
  for (const section of sections) assert.equal(section.open, true, section.id);
});

test('ids with one name are one row: tokens added up, the ids in its title, sorted by name', () => {
  const { service, book, clock } = setup({ at: '2026-10-20T10:00:00.000Z' });
  // Last month: only the dated id, and only all time sees it.
  book('claude', [{ model: 'claude-opus-5-5-20260601', inputTokens: 1_000, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 0 }]);
  clock.ms = Date.parse('2026-11-02T10:00:00.000Z');
  book('claude', [
    { model: 'claude-opus-5-5', inputTokens: 100, outputTokens: 10, cacheWriteTokens: 20, cacheReadTokens: 300 },
    { model: 'claude-opus-5-5-20260601', inputTokens: 50, outputTokens: 5, cacheWriteTokens: 5, cacheReadTokens: 100 },
    { model: 'claude-haiku-4-5', inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0 },
  ]);
  const label = (model) => (model.startsWith('claude-opus-5-5') ? 'Claude Opus 5.5' : model === 'claude-haiku-4-5' ? 'Claude Haiku 4.5' : null);
  const [, byModel] = buildTokenSections(groupOf(service, 'claude'), { modelLabel: label });
  assert.deepEqual(byModel.rows, [
    { label: 'Claude Haiku 4.5', value: split('1', '1', '0', '0'), hint: modelHint('2', '2') },
    {
      label: 'Claude Opus 5.5',
      value: split('150', '15', '25', '400'),
      hint: modelHint('590', '1.7k'),
      title: tEn('planUsage.tokens.modelIds', { ids: 'claude-opus-5-5, claude-opus-5-5-20260601' }),
    },
  ]);
});

test('a merged row keeps "—" where neither id reported a field, and the figure where one did', () => {
  const { service, book } = setup();
  book('github', [
    { model: 'gpt-5.5', inputTokens: 10, outputTokens: 1, cacheReadTokens: 5 },
    { model: 'gpt-5.5-2026-08-01', inputTokens: 20, outputTokens: 2, cacheReadTokens: 5 },
    { model: 'gpt-5.5-mini', inputTokens: 3, outputTokens: 1, cacheWriteTokens: 4, cacheReadTokens: 0 },
  ]);
  const label = (model) => (model.startsWith('gpt-5.5') ? 'GPT-5.5' : null);
  const [, byModel] = buildTokenSections(groupOf(service, 'github'), { modelLabel: label });
  assert.equal(byModel.rows.length, 1);
  assert.equal(byModel.rows[0].value, split('33', '4', '4', '10'));
  const noWrites = buildTokenSections(groupOf(service, 'github'), { modelLabel: (model) => (model === 'gpt-5.5-mini' ? 'Mini' : 'GPT-5.5') })[1];
  assert.deepEqual(noWrites.rows.map((row) => [row.label, row.value]), [
    ['GPT-5.5', split('30', '3', '—', '10')],
    ['Mini', split('3', '1', '4', '0')],
  ]);
});

test('appendTokenSections: a money chart arrives with its token twin, and a card of several paths names both after the path', () => {
  const { service, book } = setup();
  book('claude', [{ model: 'claude-opus-5-5', inputTokens: 4, outputTokens: 1, cacheWriteTokens: 2, cacheReadTokens: 3, costUsd: 0.5 }]);
  book('claude-api', [{ model: 'claude-opus-5-5', inputTokens: 40, outputTokens: 10, cacheWriteTokens: 20, cacheReadTokens: 30, costUsd: 0.25 }]);
  const cards = [{ provider: 'claude', details: [] }];
  appendTokenSections(cards, (options) => service.readPeriods(options));
  const daily = cards[0].charts.find((chart) => chart.id === 'claude-daily-spend-30d');
  assert.deepEqual([daily.unit, daily.items.at(-1).values], ['usd', { 'model:claude-opus-5-5': 0.5 }]);
  assert.deepEqual(
    [daily.tokens.id, daily.tokens.label, daily.tokens.unit, daily.tokens.windowDays, daily.tokens.items.length, daily.tokens.items.at(-1).label, daily.tokens.items.at(-1).values],
    ['claude-daily-tokens-30d', tEn('planUsage.tokenCharts.windowLabel', { name: tEn('planUsage.tokenCharts.name.dailyTokens'), days: 30 }), 'tokens', 30, 30, 'Nov 2', { 'model:claude-opus-5-5': 10 }],
  );
  const paths = [{ provider: 'claude', details: [] }];
  appendTokenSections(paths, (options) => service.readPeriods(options), {
    pathsFor: () => [{ provider: 'claude', label: 'path A' }, { provider: 'claude-api', label: 'path B' }],
  });
  const labels = (id) => {
    const chart = paths[0].charts.find((entry) => entry.id === id);
    return [chart.label, chart.tokens.label, chart.tokens.items.at(-1).values['model:claude-opus-5-5']];
  };
  assert.deepEqual(labels('claude-daily-spend-7d'), [chartLabel('planUsage.tokenCharts.name.dailyApi', 7, 'path A'), chartLabel('planUsage.tokenCharts.name.dailyTokens', 7, 'path A'), 10]);
  assert.deepEqual(labels('claude-api-spend-shares-7d'), [chartLabel('planUsage.tokenCharts.name.moneyShares', 7, 'path B'), chartLabel('planUsage.tokenCharts.name.tokenShares', 7, 'path B'), 100]);
});

test('a money figure\'s token twin: the four kinds together, and none for an unknown count', () => {
  assert.equal(totalTokens({ inputTokens: 1000, outputTokens: 200, cacheWriteTokens: 40, cacheReadTokens: 3000 }), 4240);
  // A kind nobody reported is left out; no kind at all is unknown, not zero.
  assert.equal(totalTokens({ inputTokens: 1000, outputTokens: null, cacheReadTokens: 0 }), 1000);
  assert.equal(totalTokens({ inputTokens: 0 }), 0);
  for (const none of [null, undefined, {}, { inputTokens: null, outputTokens: undefined }]) assert.equal(totalTokens(none), null);

  assert.deepEqual(tokenTwin(4240), { value: tEn('planUsage.tokens.twinCount', { count: 0, shown: '4.2k' }) });
  assert.deepEqual(tokenTwin(0), { value: tEn('planUsage.tokens.twinCount', { count: 0, shown: '0' }) });
  assert.deepEqual(tokenTwin(1_500_000, 'since 2026-11-01'), { value: tEn('planUsage.tokens.twinCount', { count: 0, shown: '1.5M' }), hint: 'since 2026-11-01' });
  assert.deepEqual(tokenTwin(12, ''), { value: tEn('planUsage.tokens.twinCount', { count: 0, shown: '12' }) });
  // Unknown: no twin, so the figure stays in money.
  for (const unknown of [null, undefined, Number.NaN, -1, 'many']) assert.equal(tokenTwin(unknown), null);
});

test('the Tokens sections and charts thread the locale: en and no locale agree, pt falls back to English', () => {
  const { service, book } = setup();
  book('github', [{ model: 'gpt-5.5', inputTokens: 100, outputTokens: 10, cacheReadTokens: 50 }], { billing: 'byok-openai' });
  book('claude', [{ model: 'claude-opus-5-5', inputTokens: 4, outputTokens: 1, cacheWriteTokens: 2, cacheReadTokens: 3, costUsd: 0.5 }]);
  const build = (options) => {
    const cards = [{ provider: 'github', details: [] }, { provider: 'claude', details: [] }];
    return appendTokenSections(cards, (read) => service.readPeriods(read), options);
  };
  const plain = build(undefined);
  assert.ok(plain[0].details.length && plain[1].charts.length);
  assert.deepEqual(build({ locale: 'en' }), plain);
  assert.deepEqual(build({ locale: 'pt' }), plain);
  assert.deepEqual(tokenTwin(4240, null, 'pt'), tokenTwin(4240));
  assert.equal(formatTokenSplit({ inputTokens: 1 }, 'pt'), formatTokenSplit({ inputTokens: 1 }));
  // A locale the app speaks writes its own dates and numbers, even where the words are still English.
  const german = JSON.stringify(build({ locale: 'de' }));
  assert.ok(german.includes('2. Nov. 2026') && !german.includes('Nov 2, 2026'));
  // Counts too: English keeps "1.5M" and "4.2k", German writes its compact form.
  assert.equal(formatTokenCount(1_500_000), '1.5M');
  assert.equal(formatTokenCount(2_000_000_000), '2B');
  assert.equal(formatTokenCount(1_500_000, 'de'), '1,5\u00a0Mio.');
  assert.equal(formatTokenCount(999, 'de'), '999');
  assert.equal(formatTokenCount(null, 'de'), '—');
  assert.ok(tokenTwin(1_500_000, null, 'de').value.startsWith('1,5\u00a0Mio.'));
  assert.ok(formatTokenSplit({ inputTokens: 1_500_000 }, 'de').includes('1,5\u00a0Mio.'));
});

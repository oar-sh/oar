import test from 'node:test';
import assert from 'node:assert/strict';

import Database from 'better-sqlite3';

import { buildModelBridgePlanCards, modelBridgeCapState, modelBridgeCardPaths } from './plan-usage-model-bridge.mjs';
import { applySchema } from '../db-schema.mjs';
import { createTokenUsageService } from './token-usage-service.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';
import { appendTokenSections } from './plan-usage-tokens.mjs';
import { tServer } from '../i18n.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';

const totals = (costUsd, tokens = 1000) => ({ rows: 1, turnCount: 1, inputTokens: tokens, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, costUsd, unknownCostTokens: 0, reported: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 1, cacheReadTokens: 1 } });

// A period without turns as readPeriods returns it: no rows, no cost.
const noTurns = () => ({ rows: 0, turnCount: 0, inputTokens: null, outputTokens: null, cacheWriteTokens: null, cacheReadTokens: null, costUsd: null, unknownCostTokens: 0, reported: { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 } });

function group(provider, { today = null, month = null } = {}) {
  return {
    provider,
    billing: '',
    periods: { today: today === null ? noTurns() : totals(today), month: month === null ? noTurns() : totals(month), allTime: totals(month ?? 1) },
    models: [],
    since: '2026-12-01',
    backfilled: { today: false, month: false, allTime: false },
    days: [],
  };
}

function periodsBy(byProvider) {
  return ({ provider }) => (byProvider[provider] ? { today: '2026-12-26', groups: [byProvider[provider]] } : { groups: [] });
}

function openAICard(options) {
  return buildModelBridgePlanCards(options).find((card) => card.provider === 'openai-api') || null;
}

const noteValues = (card) => Object.fromEntries(card.notes.filter((note) => note.label).map((note) => [note.id, note.value]));

test('OpenAI card paths: the bridge first, then the Codex worker; Gemini has one path', () => {
  assert.deepEqual(modelBridgeCardPaths('openai-api'), [
    { provider: 'openai-api', label: 'OpenAI API · Claude Code engine (beta)' },
    { provider: 'openai-codex', label: 'OpenAI API · Codex engine' },
  ]);
  assert.deepEqual(modelBridgeCardPaths('gemini').map((path) => path.provider), ['gemini']);
  assert.deepEqual(modelBridgeCardPaths('nope'), []);
});

test('OpenAI card counts the bridge and Codex together, split per path', () => {
  const card = openAICard({
    getModelBridgeSettings: () => ({ enabled: true }),
    readPeriods: periodsBy({
      'openai-api': group('openai-api', { today: 0.25, month: 1.5 }),
      'openai-codex': group('openai-codex', { today: 0.5, month: 2 }),
    }),
  });
  assert.deepEqual(noteValues(card), {
    'openai-api-spend-today': '$0.75',
    'openai-api-spend-month': '$3.50',
    'openai-api-spend-month-openai-api': '$1.50',
    'openai-api-spend-month-openai-codex': '$2.00',
  });
  const codex = card.notes.find((note) => note.id === 'openai-api-spend-month-openai-codex');
  assert.equal(codex.label, tEn('planUsage.modelBridge.path.label', { path: 'OpenAI API · Codex engine' }));
  assert.equal(codex.hint, tEn('planUsage.modelBridge.path.today', { amount: '$0.50' }));
  assert.equal(card.notes.at(-1).text, tEn('planUsage.modelBridge.estimatePaths', {
    provider: 'OpenAI API',
    paths: tEn('planUsage.modelBridge.pathList', { first: 'OpenAI API · Claude Code engine (beta)', second: 'OpenAI API · Codex engine' }),
  }));
  assert.deepEqual(card.meters, []);
  assert.equal(card.message ?? null, null);
});

test('OpenAI card with Codex turns only: shown while switched off, the bridge at $0.00', () => {
  const card = openAICard({
    getModelBridgeSettings: () => ({ enabled: false }),
    readPeriods: periodsBy({ 'openai-codex': group('openai-codex', { today: 0.004, month: 0.75 }) }),
  });
  assert.ok(card, 'a card for booked Codex turns');
  assert.deepEqual(noteValues(card), {
    'openai-api-spend-today': '$0.0040',
    'openai-api-spend-month': '$0.75',
    'openai-api-spend-month-openai-api': '$0.00',
    'openai-api-spend-month-openai-codex': '$0.75',
  });
  assert.equal(card.message, tEn('planUsage.modelBridge.switchedOff', { provider: 'OpenAI API' }));
});

test('OpenAI card: a day and a month without turns read $0.00, not unknown', () => {
  const card = openAICard({
    getModelBridgeSettings: () => ({ enabled: true }),
    readPeriods: periodsBy({
      'openai-api': group('openai-api'),
      'openai-codex': group('openai-codex'),
    }),
  });
  assert.deepEqual(noteValues(card), {
    'openai-api-spend-today': '$0.00',
    'openai-api-spend-month': '$0.00',
    'openai-api-spend-month-openai-api': '$0.00',
    'openai-api-spend-month-openai-codex': '$0.00',
  });
});

test('OpenAI card with bridge turns only counts them alone', () => {
  const card = openAICard({
    getModelBridgeSettings: () => ({ enabled: true }),
    readPeriods: periodsBy({ 'openai-api': group('openai-api', { month: 1.25 }) }),
  });
  const values = noteValues(card);
  assert.equal(values['openai-api-spend-today'], '$0.00');
  assert.equal(values['openai-api-spend-month'], '$1.25');
  assert.equal(values['openai-api-spend-month-openai-api'], '$1.25');
  assert.equal(values['openai-api-spend-month-openai-codex'], '$0.00');
});

test('OpenAI card: none while off with no turns on either path; on with none shows $0.00', () => {
  assert.equal(openAICard({ getModelBridgeSettings: () => ({ enabled: false }), readPeriods: periodsBy({}) }), null);
  const card = openAICard({ getModelBridgeSettings: () => ({ enabled: true }), readPeriods: periodsBy({}) });
  assert.equal(noteValues(card)['openai-api-spend-month'], '$0.00');
});

test('OpenAI card: shown once the key is set, before any turn; switched off only when neither switch is on', () => {
  let card = openAICard({ getModelBridgeSettings: () => ({ configured: true, enabled: false, codexEnabled: false, monthlyCapUsd: 5 }), readPeriods: periodsBy({}) });
  assert.ok(card, 'a card for a saved key');
  assert.equal(noteValues(card)['openai-api-spend-today'], '$0.00');
  assert.equal(noteValues(card)['openai-api-spend-month'], '$0.00');
  assert.equal(card.meters.length, 1, 'the cap shows before the first turn');
  assert.equal(card.message, tEn('planUsage.modelBridge.switchedOff', { provider: 'OpenAI API' }));
  // The Codex engine on, the Claude Code engine off: on, no turns yet.
  card = openAICard({ getModelBridgeSettings: () => ({ configured: true, enabled: false, codexEnabled: true }), readPeriods: periodsBy({}) });
  assert.equal(card.message ?? null, null);
  card = openAICard({
    getModelBridgeSettings: () => ({ configured: true, enabled: false, codexEnabled: true }),
    readPeriods: periodsBy({ 'openai-codex': group('openai-codex', { month: 0.5 }) }),
  });
  assert.equal(card.message ?? null, null);
  assert.equal(noteValues(card)['openai-api-spend-month'], '$0.50');
  // No key and no switch: no card (above); the Gemini card follows its own key.
  assert.equal(buildModelBridgePlanCards({ getModelBridgeSettings: () => ({}), readPeriods: periodsBy({}) }).length, 0);
});

test('OpenAI card: turns without a price read "—", priced ones still add up', () => {
  const unpriced = group('openai-codex', { month: 0 });
  unpriced.periods.month.costUsd = null;
  unpriced.periods.today.costUsd = null;
  let card = openAICard({ getModelBridgeSettings: () => ({ enabled: true }), readPeriods: periodsBy({ 'openai-codex': unpriced }) });
  assert.equal(noteValues(card)['openai-api-spend-month'], '—');
  card = openAICard({
    getModelBridgeSettings: () => ({ enabled: true }),
    readPeriods: periodsBy({ 'openai-codex': unpriced, 'openai-api': group('openai-api', { month: 2 }) }),
  });
  assert.equal(noteValues(card)['openai-api-spend-month'], '$2.00');
});

test('OpenAI card: a monthly cap shows as a meter with what is left', () => {
  const card = openAICard({
    getModelBridgeSettings: () => ({ enabled: true, monthlyCapUsd: 10 }),
    readPeriods: periodsBy({
      'openai-api': group('openai-api', { month: 1.5 }),
      'openai-codex': group('openai-codex', { month: 2 }),
    }),
  });
  assert.equal(card.meters.length, 1);
  const [meter] = card.meters;
  assert.equal(meter.id, 'openai-api-monthly-cap');
  assert.equal(meter.unit, 'usd');
  assert.equal(meter.used, 3.5);
  assert.equal(meter.allowance, 10);
  assert.equal(meter.remaining, 6.5);
  // No cap, or a cap of 0: no meter.
  for (const monthlyCapUsd of [null, 0, '']) {
    assert.deepEqual(openAICard({ getModelBridgeSettings: () => ({ enabled: true, monthlyCapUsd }), readPeriods: periodsBy({}) }).meters, []);
  }
});

test('Tokens sections: one set per path with turns, named after the path', () => {
  const cards = [{ provider: 'openai-api' }, { provider: 'gemini' }];
  const readPeriods = periodsBy({
    'openai-api': group('openai-api', { month: 1 }),
    'openai-codex': group('openai-codex', { month: 1 }),
    gemini: group('gemini', { month: 1 }),
  });
  appendTokenSections(cards, readPeriods, { pathsFor: modelBridgeCardPaths });
  const ids = cards[0].details.map((section) => section.id);
  assert.ok(ids.includes('openai-api-token-usage'));
  assert.ok(ids.includes('openai-codex-token-usage'));
  assert.equal(cards[0].details.find((section) => section.id === 'openai-codex-token-usage').label, 'Tokens — OpenAI API · Codex engine');
  assert.equal(cards[0].details.find((section) => section.id === 'openai-api-token-usage').label, 'Tokens — OpenAI API · Claude Code engine (beta)');
  // A one-path card keeps its plain labels.
  assert.equal(cards[1].details.find((section) => section.id === 'gemini-token-usage').label, tEn('planUsage.tokens.section'));
});

test('the OpenAI API card leaves the ChatGPT plan (codex-plan) out of its paths, shares and cap', () => {
  assert.equal(modelBridgeCardPaths('openai-api').some((path) => path.provider === 'codex-plan'), false);
  const card = openAICard({
    getModelBridgeSettings: () => ({ enabled: true }),
    readPeriods: periodsBy({
      'openai-codex': group('openai-codex', { today: 0.5, month: 2 }),
      'codex-plan': group('codex-plan', { today: 9, month: 90 }),
    }),
  });
  assert.equal(noteValues(card)['openai-api-spend-month'], '$2.00');
  assert.equal(JSON.stringify(card).includes('codex-plan'), false);
});

test('the cards follow the locale they are built for: en and no locale are the same cards, and a locale without a catalog falls back to English', () => {
  const options = {
    getModelBridgeSettings: (kind) => (kind === 'openai-api' ? { configured: true, enabled: false, monthlyCapUsd: 5 } : null),
    readPeriods: periodsBy({
      'openai-api': group('openai-api', { today: 0.25, month: 1.5 }),
      'openai-codex': group('openai-codex', { today: 0.5, month: 2 }),
    }),
  };
  const english = buildModelBridgePlanCards({ ...options, locale: 'en' });
  assert.ok(english.length > 0);
  assert.deepEqual(buildModelBridgePlanCards(options), english);
  assert.equal(tServer('pt', 'planUsage.modelBridge.cap.label', tEn('planUsage.modelBridge.cap.label')), tEn('planUsage.modelBridge.cap.label'));
  assert.deepEqual(buildModelBridgePlanCards({ ...options, locale: 'pt' }), english);
});

// The monthly spend cap's state (modelBridgeCapState): the relay side of the
// check the Codex tap and the bridge run before each call.

function capSetup({ at, monthlyCapUsd = undefined }) {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = { ms: Date.parse(at) };
  const service = createTokenUsageService({ db, now: () => clock.ms, timeZone: 'UTC', logger: { warn() {}, log() {} } });
  const book = (provider, turnId, costUsd) => {
    const parsed = normalizeTurnTokenUsageReport({
      conversationId: `conv-${provider}`, turnId, runId: 'run-1',
      models: [{ model: 'gpt-6.1-terra', inputTokens: 1000, outputTokens: 100, costUsd, costSource: 'oar-bridge-table' }],
    });
    assert.equal(parsed.ok, true, parsed.error);
    service.recordTurn({ conversationId: `conv-${provider}`, provider, report: parsed.report });
  };
  const state = (workerKind = 'openai-codex') => modelBridgeCapState({
    workerKind,
    getModelBridgeSettings: (kind) => (kind === 'openai-api' ? { enabled: true, monthlyCapUsd: monthlyCapUsd ?? null } : null),
    readPeriods: (options) => service.readPeriods(options),
  });
  return { clock, book, state };
}

test('cap state: no cap set allows, whatever the month cost', () => {
  const { book, state } = capSetup({ at: '2026-12-10T10:00:00.000Z' });
  book('openai-codex', 'turn-1', 500);
  assert.deepEqual(state(), { kind: 'openai-api', capUsd: null, spentUsd: null, month: null, reached: false });
});

test('cap state: under the cap, then at it, then over it; both paths of the key count', () => {
  const { book, state } = capSetup({ at: '2026-12-10T10:00:00.000Z', monthlyCapUsd: 10 });
  book('openai-codex', 'turn-1', 4);
  assert.deepEqual(state(), { kind: 'openai-api', capUsd: 10, spentUsd: 4, month: '2026-12', reached: false });
  book('openai-api', 'turn-2', 6);
  // The same answer for either worker kind on the key.
  assert.deepEqual(state('openai-codex'), { kind: 'openai-api', capUsd: 10, spentUsd: 10, month: '2026-12', reached: true });
  assert.deepEqual(state('openai-api'), state('openai-codex'));
  book('openai-codex', 'turn-3', 0.5);
  assert.equal(state().spentUsd, 10.5);
  assert.equal(state().reached, true);
  // Another provider's spend is not OpenAI's.
  book('gemini', 'turn-4', 50);
  assert.equal(state().spentUsd, 10.5);
});

test('cap state: the month edge starts the count over on the 1st', () => {
  const { clock, book, state } = capSetup({ at: '2026-11-30T23:59:00.000Z', monthlyCapUsd: 5 });
  book('openai-codex', 'turn-1', 7);
  assert.equal(state().reached, true);
  assert.equal(state().month, '2026-11');
  clock.ms = Date.parse('2026-12-01T00:00:30.000Z');
  assert.deepEqual(state(), { kind: 'openai-api', capUsd: 5, spentUsd: 0, month: '2026-12', reached: false });
  book('openai-api', 'turn-2', 5);
  assert.equal(state().reached, true);
});

test('cap state: what it cannot read throws (the worker refuses then)', () => {
  const settings = (monthlyCapUsd) => () => ({ enabled: true, monthlyCapUsd });
  const readPeriods = () => ({ today: '2026-12-10', month: '2026-12', groups: [] });
  assert.throws(() => modelBridgeCapState({ workerKind: 'claude', getModelBridgeSettings: settings(5), readPeriods }), /Not a worker kind/);
  assert.throws(() => modelBridgeCapState({ workerKind: 'openai-codex', getModelBridgeSettings: settings(Number.NaN), readPeriods }), /does not read/);
  assert.throws(() => modelBridgeCapState({ workerKind: 'openai-codex', getModelBridgeSettings: settings(5), readPeriods: () => null }), /unavailable/);
  assert.throws(() => modelBridgeCapState({ workerKind: 'openai-codex', getModelBridgeSettings: settings(5), readPeriods: () => { throw new Error('db gone'); } }), /db gone/);
  assert.deepEqual(modelBridgeCapState({ workerKind: 'openai-codex', getModelBridgeSettings: settings(5), readPeriods }), {
    kind: 'openai-api', capUsd: 5, spentUsd: 0, month: '2026-12', reached: false,
  });
});

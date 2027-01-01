import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createTokenUsageService } from './token-usage-service.mjs';
import { modelBridgeCapState } from './plan-usage-model-bridge.mjs';
import { normalizeTurnTokenUsageReport, TURN_TOKEN_COST_SOURCES } from '../../shared/turn-token-usage.mjs';
import { GEMINI_FLASH_PRICE_CHANGE_FROM, estimateModelBridgeCost } from '../../shared/model-bridge-pricing.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';
import {
  GEMINI_PLAN_COST_SOURCE,
  GEMINI_PLAN_ESTIMATE_LABEL,
  backfillGeminiPlanEstimates,
  geminiPlanPriceModel,
  geminiPlanTurnEstimate,
  needsGeminiPlanEstimate,
} from './gemini-plan-cost.mjs';

// The Gemini plan's estimate at Gemini API prices: per turn, from the dated
// rows of the one price table, never charged. Models and turns invented.

const silent = { warn() {}, log() {}, info() {} };
const M = 1_000_000;
const BEFORE_CHANGE = '2026-12-30T10:00:00.000Z';
const AFTER_CHANGE = '2027-01-05T10:00:00.000Z';
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

function setup({ at = BEFORE_CHANGE, db = null } = {}) {
  const base = db || new Database(':memory:');
  if (!db) applySchema(base);
  const clock = { ms: Date.parse(at) };
  const warnings = [];
  const service = createTokenUsageService({ db: base, now: () => clock.ms, timeZone: 'UTC', logger: { ...silent, warn: (m) => warnings.push(String(m)) } });
  const book = (provider, turnId, models, extra = {}) => {
    const parsed = normalizeTurnTokenUsageReport({ conversationId: 'conv-1', turnId, runId: 'run-1', models, ...extra });
    assert.equal(parsed.ok, true, parsed.error);
    return service.recordTurn({ conversationId: 'conv-1', provider, billing: '', report: parsed.report });
  };
  return { db: base, clock, service, book, warnings };
}

const turnRows = (db) => db.prepare('SELECT * FROM turn_token_usage ORDER BY turn_id, model').all().map((row) => ({ ...row }));
const dayRows = (db) => db.prepare('SELECT * FROM token_usage_days ORDER BY day, provider, model').all().map((row) => ({ ...row }));

test('the price lookup drops agy\'s effort suffix; the id without one prices the same', () => {
  assert.equal(geminiPlanPriceModel('gemini-3.8-flash-high'), 'gemini-3.8-flash');
  assert.equal(geminiPlanPriceModel('Gemini-4-Neon-XHIGH'), 'gemini-4-neon');
  assert.equal(geminiPlanPriceModel('gemini-4-neon'), 'gemini-4-neon');
  const tokens = { at: BEFORE_CHANGE, inputTokens: M, outputTokens: M };
  const bare = geminiPlanTurnEstimate({ model: 'gemini-4-neon', ...tokens });
  const suffixed = geminiPlanTurnEstimate({ model: 'gemini-4-neon-low', ...tokens });
  assert.deepEqual(bare, suffixed);
  close(bare.costUsd, 3 + 15);
  assert.deepEqual([bare.costSource, bare.costUnknown], [GEMINI_PLAN_COST_SOURCE, false]);
  // The same figure as the Gemini API tab's own lookup: one table.
  close(bare.costUsd, estimateModelBridgeCost({ provider: 'gemini', model: 'gemini-4-neon', ...tokens }));
});

test('each kind of token at its rate; thoughts at the output rate', () => {
  const priced = geminiPlanTurnEstimate({
    model: 'gemini-3.8-flash-medium',
    at: BEFORE_CHANGE,
    inputTokens: M,
    cacheReadTokens: M,
    cacheWriteTokens: M,
    outputTokens: M,
    reasoningTokens: M,
  });
  close(priced.costUsd, 0.75 + 0.075 + 0.75 + 3.75 + 3.75);
});

test('a dated row holds from its date: the same turn before and after the Flash price change', () => {
  const turn = { model: 'gemini-3.8-flash-high', inputTokens: M, outputTokens: M };
  const before = geminiPlanTurnEstimate({ ...turn, at: '2026-12-31T23:59:59.000Z' });
  const from = geminiPlanTurnEstimate({ ...turn, at: GEMINI_FLASH_PRICE_CHANGE_FROM });
  close(before.costUsd, 0.75 + 3.75);
  close(from.costUsd, 1.5 + 7.5);
  // Before the first row there is no price: never guessed from a later one.
  assert.deepEqual(geminiPlanTurnEstimate({ ...turn, at: '2026-12-20T10:00:00.000Z' }).costUnknown, true);
});

test('a model without a price row is cost unknown, not a guess; the figure has its own source', () => {
  const unknown = geminiPlanTurnEstimate({ model: 'gemini-9-ultra-high', at: BEFORE_CHANGE, inputTokens: 500 });
  assert.deepEqual(unknown, { costUsd: null, costSource: GEMINI_PLAN_COST_SOURCE, costUnknown: true });
  assert.ok(TURN_TOKEN_COST_SOURCES.includes(GEMINI_PLAN_COST_SOURCE));
  assert.equal(GEMINI_PLAN_ESTIMATE_LABEL, tEn('planUsage.tokenCharts.geminiEstimate'));
  assert.equal(needsGeminiPlanEstimate('gemini-plan', { costUsd: null }), true);
  assert.equal(needsGeminiPlanEstimate('gemini-plan', { costUsd: 0.2, costSource: 'provider' }), false);
  assert.equal(needsGeminiPlanEstimate('gemini', { costUsd: null }), false);
});

test('a booked Gemini plan turn carries the estimate; an unpriced model books its tokens as cost unknown', () => {
  const { db, book } = setup({ at: AFTER_CHANGE });
  book('gemini-plan', 't1', [{ model: 'gemini-3.8-flash-high', inputTokens: 1000, outputTokens: 100, reasoningTokens: 50 }]);
  book('gemini-plan', 't2', [{ model: 'gemini-9-ultra-high', inputTokens: 400, outputTokens: 20 }]);
  const [priced, unpriced] = turnRows(db);
  close(priced.cost_usd, (1000 * 1.5 + 150 * 7.5) / M);
  assert.deepEqual([priced.cost_source, priced.cost_unknown], [GEMINI_PLAN_COST_SOURCE, 0]);
  assert.deepEqual([unpriced.cost_usd, unpriced.cost_source, unpriced.cost_unknown], [null, GEMINI_PLAN_COST_SOURCE, 1]);
  const days = dayRows(db);
  close(days.find((row) => row.model === 'gemini-3.8-flash-high').cost_usd, priced.cost_usd);
  const unknownDay = days.find((row) => row.model === 'gemini-9-ultra-high');
  assert.deepEqual([unknownDay.cost_usd, unknownDay.unknown_cost_tokens], [null, 420]);
  // A re-post with more tokens raises the estimate by its rise only.
  book('gemini-plan', 't1', [{ model: 'gemini-3.8-flash-high', inputTokens: 2000, outputTokens: 100, reasoningTokens: 50 }]);
  close(turnRows(db)[0].cost_usd, (2000 * 1.5 + 150 * 7.5) / M);
  close(dayRows(db).find((row) => row.model === 'gemini-3.8-flash-high').cost_usd, (2000 * 1.5 + 150 * 7.5) / M);
});

// The state a relay was in before this: gemini-plan rows booked without a
// cost. Booked through the service, then set back to what it wrote then.
function bookedWithoutCost(s) {
  s.db.prepare(`UPDATE turn_token_usage SET cost_usd = NULL, cost_source = NULL, cost_unknown = 0 WHERE provider = 'gemini-plan'`).run();
  s.db.prepare(`UPDATE token_usage_days SET cost_usd = NULL, unknown_cost_tokens = 0 WHERE provider = 'gemini-plan'`).run();
  s.db.prepare(`UPDATE project_usage_turns SET cost_usd = NULL, cost_source = NULL, cost_unknown = 0 WHERE provider = 'gemini-plan'`).run();
}

test('the backfill prices the earlier turns once; a second run changes nothing', () => {
  const s = setup({ at: '2026-12-20T10:00:00.000Z' });
  s.book('gemini-plan', 't-old', [{ model: 'gemini-3.8-flash-high', inputTokens: M }]);
  s.clock.ms = Date.parse(BEFORE_CHANGE);
  s.book('gemini-plan', 't-a', [{ model: 'gemini-3.8-flash-high', inputTokens: M, outputTokens: M }]);
  s.clock.ms = Date.parse(AFTER_CHANGE);
  s.book('gemini-plan', 't-b', [{ model: 'gemini-3.8-flash-low', inputTokens: M, outputTokens: M }]);
  s.book('gemini-plan', 't-c', [{ model: 'gemini-9-ultra-high', inputTokens: 300, outputTokens: 30 }]);
  s.book('gemini', 't-api', [{ model: 'gemini-4-neon', inputTokens: 10 }]);
  bookedWithoutCost(s);
  const apiBefore = turnRows(s.db).find((row) => row.turn_id === 't-api');

  assert.equal(backfillGeminiPlanEstimates(s.db, { logger: silent }), 3);
  const rows = Object.fromEntries(turnRows(s.db).map((row) => [row.turn_id, row]));
  // Before the estimates began: left as it was.
  assert.deepEqual([rows['t-old'].cost_usd, rows['t-old'].cost_source], [null, null]);
  close(rows['t-a'].cost_usd, 0.75 + 3.75);
  close(rows['t-b'].cost_usd, 1.5 + 7.5);
  assert.deepEqual([rows['t-c'].cost_usd, rows['t-c'].cost_source, rows['t-c'].cost_unknown], [null, GEMINI_PLAN_COST_SOURCE, 1]);
  assert.deepEqual(rows['t-api'], apiBefore);
  const days = dayRows(s.db).filter((row) => row.provider === 'gemini-plan');
  close(days.find((row) => row.day === '2026-12-30').cost_usd, 0.75 + 3.75);
  close(days.find((row) => row.day === '2027-01-05' && row.model === 'gemini-3.8-flash-low').cost_usd, 1.5 + 7.5);
  assert.equal(days.find((row) => row.model === 'gemini-9-ultra-high').unknown_cost_tokens, 330);
  assert.equal(days.find((row) => row.day === '2026-12-20').cost_usd, null);

  const after = { turns: turnRows(s.db), days: dayRows(s.db) };
  assert.equal(backfillGeminiPlanEstimates(s.db, { logger: silent }), 0);
  assert.deepEqual({ turns: turnRows(s.db), days: dayRows(s.db) }, after);
});

test('the service backfills at its start, once', () => {
  const s = setup({ at: AFTER_CHANGE });
  s.book('gemini-plan', 't-a', [{ model: 'gemini-4-neon-high', inputTokens: M }]);
  bookedWithoutCost(s);
  const restarted = setup({ at: AFTER_CHANGE, db: s.db });
  restarted.service.readPeriods({ provider: 'gemini-plan' });
  close(turnRows(s.db)[0].cost_usd, 3);
  const again = setup({ at: AFTER_CHANGE, db: s.db });
  again.service.readPeriods({ provider: 'gemini-plan' });
  close(dayRows(s.db)[0].cost_usd, 3);
  assert.deepEqual([restarted.warnings, again.warnings], [[], []]);
});

test('no charged total moves: the Gemini API cap counts only its own key\'s turns', () => {
  const s = setup({ at: AFTER_CHANGE });
  // The bridge prices its own turns; it sends the cost with the report.
  s.book('gemini', 't-api', [{ model: 'gemini-4-neon', inputTokens: M, costUsd: 3, costSource: 'oar-gemini-table' }]);
  const settings = () => ({ monthlyCapUsd: 10 });
  const readPeriods = (options) => s.service.readPeriods(options);
  const before = modelBridgeCapState({ workerKind: 'gemini', getModelBridgeSettings: settings, readPeriods });
  s.book('gemini-plan', 't-plan', [{ model: 'gemini-4-neon-high', inputTokens: 5 * M, outputTokens: M }]);
  const after = modelBridgeCapState({ workerKind: 'gemini', getModelBridgeSettings: settings, readPeriods });
  assert.deepEqual(after, before);
  close(after.spentUsd, 3);
  close(s.service.readPeriods({ provider: 'gemini-plan' }).groups[0].periods.month.costUsd, 15 + 15);
});

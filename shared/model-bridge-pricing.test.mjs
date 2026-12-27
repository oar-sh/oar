import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GEMINI_API_PRICE_ROWS,
  GEMINI_CACHE_WRITE_CHANGE_FROM,
  GEMINI_FLASH_PRICE_CHANGE_FROM,
  estimateModelBridgeCost,
  modelBridgeCostSource,
  priceRowAt,
} from './model-bridge-pricing.mjs';
import { GEMINI_API_MODELS } from './gemini-api-models.mjs';

const M = 1_000_000;
const gemini = (fields) => estimateModelBridgeCost({ provider: 'gemini', ...fields });

test('every Gemini API model of the table has a price row from the day the table was read', () => {
  for (const model of GEMINI_API_MODELS) {
    const row = priceRowAt(GEMINI_API_PRICE_ROWS, model.id, '2026-12-26T12:00:00Z');
    assert.ok(row, model.id);
    assert.ok(row.input > 0 && row.output > 0 && row.cachedInput > 0, model.id);
  }
});

test('Gemini 3.8 and 3.6 Flash double on 2027-01-01', () => {
  assert.equal(GEMINI_FLASH_PRICE_CHANGE_FROM, '2027-01-01T00:00:00Z');
  for (const model of ['gemini-3.8-flash', 'gemini-3.6-flash']) {
    assert.equal(gemini({ model, at: '2026-12-31T23:59:59Z', inputTokens: M }), 0.75, model);
    assert.equal(gemini({ model, at: '2027-01-01T00:00:00Z', inputTokens: M }), 1.5, model);
    assert.equal(gemini({ model, at: '2026-12-30T00:00:00Z', outputTokens: M }), 3.75, model);
    assert.equal(gemini({ model, at: '2027-01-05T00:00:00Z', outputTokens: M, cacheReadTokens: M }), 7.5 + 0.15, model);
  }
  // Not the Flash-Lite models.
  assert.equal(gemini({ model: 'gemini-3.5-flash-lite', at: '2027-01-05T00:00:00Z', inputTokens: M }), 0.3);
});

test('a Gemini 4 cache write costs the input rate, then 1.25 times it from 2027-01-12', () => {
  assert.equal(GEMINI_CACHE_WRITE_CHANGE_FROM, '2027-01-12T00:00:00Z');
  assert.equal(gemini({ model: 'gemini-helium', at: '2027-01-11T23:00:00Z', cacheWriteTokens: M }), 1.5);
  assert.equal(gemini({ model: 'gemini-helium', at: '2027-01-12T00:00:00Z', cacheWriteTokens: M }), 1.875);
  assert.equal(gemini({ model: 'gemini-4-carbon', at: '2027-01-20T00:00:00Z', cacheWriteTokens: M }), 5);
  // Gemini 3 is unchanged.
  assert.equal(gemini({ model: 'gemini-3.1-pro-preview', at: '2027-01-20T00:00:00Z', cacheWriteTokens: M }), 2);
});

test('Gemini 3.1 Pro charges the long-context rates for a call above 200K prompt tokens', () => {
  const at = '2026-12-27T00:00:00Z';
  assert.equal(gemini({ model: 'gemini-3.1-pro-preview', at, inputTokens: M, contextTokens: 200_000 }), 2);
  assert.equal(gemini({ model: 'gemini-3.1-pro-preview', at, inputTokens: M, contextTokens: 200_001 }), 4);
  assert.equal(gemini({ model: 'gemini-3.1-pro-preview', at, outputTokens: M, contextTokens: 300_000 }), 18);
});

test('before the table, an unknown model or another provider\'s model: no estimate', () => {
  assert.equal(gemini({ model: 'gemini-helium', at: '2026-12-25T00:00:00Z', inputTokens: M }), null);
  assert.equal(gemini({ model: 'gemini-unknown', at: '2026-12-27T00:00:00Z', inputTokens: M }), null);
  assert.equal(estimateModelBridgeCost({ provider: 'openai-api', model: 'gemini-helium', at: '2026-12-27T00:00:00Z', inputTokens: M }), null);
});

test('the cost source names the table per provider', () => {
  assert.equal(modelBridgeCostSource('gemini'), 'oar-gemini-table');
  assert.equal(modelBridgeCostSource('openai-api'), 'oar-bridge-table');
});

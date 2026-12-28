import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { DEEPSEEK_FREE_SEARCH_DAY, deepseekFreeSearchesProblem, migrateDeepSeekFreeSearches } from './0083-deepseek-free-searches.mjs';
import { migrateDeepSeekUsageRequestsDaily } from './0025-deepseek-usage-requests-daily.mjs';
import { applySchema } from '../db-schema.mjs';

const AT = '2026-12-01T08:00:00.000Z';

function seed(db) {
  migrateDeepSeekUsageRequestsDaily(db);
  const day = db.prepare(`
    INSERT INTO deepseek_usage_days (day, model, search_requests, fetch_requests, turn_count, cost_usd, cost_cny, tools_cost_usd, tools_cost_cny, updated_at)
    VALUES (?, ?, ?, 0, 1, 0.1, 0.7, ?, ?, ?)
  `);
  day.run('2026-11-17', 'deepseek-flash', 1000, 0.75, 5, AT);
  day.run('2026-11-18', 'deepseek-flash', 2000, 1.5, 10, AT);
  day.run('2026-11-19', 'deepseek-flash', 4000, 3, 20, AT);
  day.run('2026-12-01', 'deepseek-flash', 40, 0.03, 0.2, AT);
  day.run('2026-12-01', 'deepseek-v4-pro', 1000, 0.75, 5, AT);
  const total = db.prepare(`
    INSERT INTO deepseek_usage_totals (model, search_requests, fetch_requests, turn_count, cost_usd, cost_cny, tools_cost_usd, tools_cost_cny, first_seen_at, last_seen_at, updated_at)
    VALUES (?, ?, 0, 1, 0.5, 3.5, ?, ?, ?, ?, ?)
  `);
  total.run('deepseek-flash', 7040, 5.28, 35.2, AT, AT, AT);
  total.run('deepseek-v4-pro', 1000, 0.75, 5, AT, AT, AT);
}

const days = (db) => db.prepare(`SELECT day, model, search_requests, tools_cost_usd, tools_cost_cny FROM deepseek_usage_days ORDER BY day, model`).all()
  .map((row) => [row.day, row.model, row.search_requests, row.tools_cost_usd, row.tools_cost_cny]);
const totals = (db) => db.prepare(`SELECT model, search_requests, tools_cost_usd, tools_cost_cny, cost_usd FROM deepseek_usage_totals ORDER BY model`).all()
  .map((row) => [row.model, row.search_requests, row.tools_cost_usd, row.tools_cost_cny, row.cost_usd]);

test('zeroes the search cost from 2026-11-19 on, leaves 2026-11-18 and earlier alone, and takes it off the totals', () => {
  const db = new Database(':memory:');
  seed(db);
  assert.equal(DEEPSEEK_FREE_SEARCH_DAY, '2026-11-19');
  assert.equal(deepseekFreeSearchesProblem(db), 'deepseek_usage_days holds a search cost on 3 row(s) from 2026-11-19 on');
  assert.deepEqual(migrateDeepSeekFreeSearches(db), { applied: true, daysZeroed: 3, totalsAdjusted: 2 });
  assert.deepEqual(days(db), [
    ['2026-11-17', 'deepseek-flash', 1000, 0.75, 5],
    // The mixed day keeps what it booked.
    ['2026-11-18', 'deepseek-flash', 2000, 1.5, 10],
    // The counts stay; only the cost goes.
    ['2026-11-19', 'deepseek-flash', 4000, 0, 0],
    ['2026-12-01', 'deepseek-flash', 40, 0, 0],
    ['2026-12-01', 'deepseek-v4-pro', 1000, 0, 0],
  ]);
  // Token costs are untouched.
  assert.deepEqual(totals(db), [
    ['deepseek-flash', 7040, 2.25, 15, 0.5],
    ['deepseek-v4-pro', 1000, 0, 0, 0.5],
  ]);
  assert.equal(deepseekFreeSearchesProblem(db), '');
  // A second run changes nothing.
  assert.deepEqual(migrateDeepSeekFreeSearches(db), { applied: false, daysZeroed: 0, totalsAdjusted: 0 });
  assert.deepEqual(totals(db)[0], ['deepseek-flash', 7040, 2.25, 15, 0.5]);
});

test('a total smaller than the days it lost stops at 0', () => {
  const db = new Database(':memory:');
  seed(db);
  db.prepare(`UPDATE deepseek_usage_totals SET tools_cost_usd = 1, tools_cost_cny = 1 WHERE model = 'deepseek-flash'`).run();
  migrateDeepSeekFreeSearches(db);
  assert.deepEqual(totals(db)[0], ['deepseek-flash', 7040, 0, 0, 0.5]);
});

test('a bare database gets the tables first; the boot schema runs it', () => {
  const bare = new Database(':memory:');
  assert.deepEqual(migrateDeepSeekFreeSearches(bare), { applied: false, daysZeroed: 0, totalsAdjusted: 0 });
  // A database that holds search costs on free days: only the boot schema's
  // call of 0083 clears them, so this goes red without it.
  const booted = new Database(':memory:');
  seed(booted);
  assert.notEqual(deepseekFreeSearchesProblem(booted), '');
  applySchema(booted);
  assert.equal(deepseekFreeSearchesProblem(booted), '');
  assert.deepEqual(totals(booted), [
    ['deepseek-flash', 7040, 2.25, 15, 0.5],
    ['deepseek-v4-pro', 1000, 0, 0, 0.5],
  ]);
});

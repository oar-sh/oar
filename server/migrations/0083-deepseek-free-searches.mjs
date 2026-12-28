'use strict';

/**
 * Migration: DeepSeek web searches booked after DeepSeek stopped billing them
 * cost nothing (shared/deepseek-pricing.mjs, `chargedUntil`). Builds on 0024
 * and 0025.
 *
 * DeepSeek stopped billing the searches the model triggers on 2026-11-18 at
 * 04:00 UTC, but the relay went on booking $0.75 / ¥5 per 1,000. Every
 * `deepseek_usage_days` row from 2026-11-19 on gets `tools_cost_usd` and
 * `tools_cost_cny` set to 0, and the amounts taken off are subtracted from
 * the model's `deepseek_usage_totals` row (never below 0). 2026-11-18 is left
 * as it is: the day row keeps no turn times, so its searches before and after
 * 04:00 UTC cannot be told apart. The search and fetch counts stay.
 *
 * Idempotent: a database without such costs is left as it is. Safe to run on
 * every boot.
 *
 * Usage: node server/migrations/0083-deepseek-free-searches.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';

import { DEEPSEEK_USAGE_TOTALS_TABLE } from './0024-deepseek-usage-totals.mjs';
import { DEEPSEEK_USAGE_DAYS_TABLE, migrateDeepSeekUsageRequestsDaily } from './0025-deepseek-usage-requests-daily.mjs';
import { cliDbPath } from '../services/database-file.mjs';

/** The first UTC day whose searches are all free. */
export const DEEPSEEK_FREE_SEARCH_DAY = '2026-11-19';

const tenDecimals = (value) => Math.round(Number(value) * 1e10) / 1e10;

function chargedDays(db) {
  return db.prepare(`
    SELECT day, model, tools_cost_usd, tools_cost_cny FROM ${DEEPSEEK_USAGE_DAYS_TABLE}
    WHERE day >= ? AND (tools_cost_usd != 0 OR tools_cost_cny != 0)
  `).all(DEEPSEEK_FREE_SEARCH_DAY);
}

/** '' when no search cost is booked on a free day, else what is. */
export function deepseekFreeSearchesProblem(db) {
  const count = chargedDays(db).length;
  return count ? `${DEEPSEEK_USAGE_DAYS_TABLE} holds a search cost on ${count} row(s) from ${DEEPSEEK_FREE_SEARCH_DAY} on` : '';
}

export function migrateDeepSeekFreeSearches(db) {
  // The rows live in 0024's and 0025's tables: a database without them gets
  // them first (and then has nothing to change).
  migrateDeepSeekUsageRequestsDaily(db);
  return db.transaction(() => {
    const rows = chargedDays(db);
    const byModel = new Map();
    for (const row of rows) {
      const sum = byModel.get(row.model) || { usd: 0, cny: 0 };
      sum.usd += Number(row.tools_cost_usd) || 0;
      sum.cny += Number(row.tools_cost_cny) || 0;
      byModel.set(row.model, sum);
    }
    const zeroDay = db.prepare(`UPDATE ${DEEPSEEK_USAGE_DAYS_TABLE} SET tools_cost_usd = 0, tools_cost_cny = 0 WHERE day = ? AND model = ?`);
    for (const row of rows) zeroDay.run(row.day, row.model);
    const getTotal = db.prepare(`SELECT tools_cost_usd, tools_cost_cny FROM ${DEEPSEEK_USAGE_TOTALS_TABLE} WHERE model = ?`);
    const putTotal = db.prepare(`UPDATE ${DEEPSEEK_USAGE_TOTALS_TABLE} SET tools_cost_usd = ?, tools_cost_cny = ? WHERE model = ?`);
    let totalsAdjusted = 0;
    for (const [model, sum] of byModel) {
      const total = getTotal.get(model);
      if (!total) continue;
      putTotal.run(
        Math.max(0, tenDecimals((Number(total.tools_cost_usd) || 0) - sum.usd)),
        Math.max(0, tenDecimals((Number(total.tools_cost_cny) || 0) - sum.cny)),
        model,
      );
      totalsAdjusted += 1;
    }
    return { applied: rows.length > 0, daysZeroed: rows.length, totalsAdjusted };
  })();
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateDeepSeekFreeSearches(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    // The given path, else the database in server/data; never a new one.
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0083 on ${dbPath}`);
    console.log(result.applied
      ? `  deepseek free searches: days zeroed ${result.daysZeroed}, totals adjusted ${result.totalsAdjusted}`
      : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0083 failed: ${err?.message || err}`);
    process.exit(1);
  }
}

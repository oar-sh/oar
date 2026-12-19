import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { BOOKING_PIPELINE_COLUMNS, BOOKING_TABLE } from '../migrations/0067-pipeline-files.mjs';
import { PIPELINE_RUNS_TABLE } from '../migrations/0062-pipeline-runs.mjs';
import { createTokenUsageService } from './token-usage-service.mjs';
import { createOpenAIImageSpendService } from './openai-image-spend-service.mjs';
import { createPipelineImageLimits, pipelineImageLimits, PIPELINE_IMAGE_LIMITS } from './pipeline-image-limits.mjs';
import { OPENAI_IMAGE_COST_SOURCES, OPENAI_IMAGE_SPEND_SETTING_KEYS } from '../../shared/openai-image-spend.mjs';

const silent = { warn() {}, log() {} };
const AT = '2026-12-18T10:00:00.000Z';

function setup({ settings = {}, schema = true } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  if (!schema) {
    db.exec('DROP INDEX idx_turn_token_usage_pipeline_run');
    for (const column of BOOKING_PIPELINE_COLUMNS) db.exec(`ALTER TABLE ${BOOKING_TABLE} DROP COLUMN ${column}`);
  }
  const clock = { ms: Date.parse(AT) };
  const store = { [OPENAI_IMAGE_SPEND_SETTING_KEYS.dailyCapUsd]: '100', ...settings };
  const tokens = createTokenUsageService({ db, now: () => clock.ms, timeZone: 'UTC', logger: silent });
  const spend = createOpenAIImageSpendService({
    tokenUsageService: tokens, readSetting: (key) => store[key] ?? '', db, now: () => clock.ms, timeZone: 'UTC', logger: silent,
  });
  const warnings = [];
  const limits = createPipelineImageLimits({ db, imageSpend: spend, now: () => clock.ms, logger: { warn: (line) => warnings.push(line) } });
  return { db, clock, store, tokens, spend, limits, warnings };
}

function addRun(db, id, pipelineId) {
  const { seq } = db.prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM ${PIPELINE_RUNS_TABLE} WHERE pipeline_id = ?`).get(pipelineId);
  db.prepare(`INSERT INTO ${PIPELINE_RUNS_TABLE} (id, pipeline_id, seq, rev, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)`)
    .run(id, pipelineId, seq, AT, AT);
}

let tries = 0;
function bookImages(spend, { runId, stepId = 'step-1', images = 1, usd = 0.25, pipeline = true }) {
  tries += 1;
  const reserved = spend.reserveTry({ estimateUsd: usd });
  assert.equal(reserved.ok, true);
  return spend.settleTry(reserved.reservation, {
    conversationId: 'conv-1',
    turnId: `turn-${tries}`,
    runId: `image:try-${tries}:1`,
    model: 'gpt-image-2',
    charge: { inputTokens: null, outputTokens: null, costUsd: usd, costSource: OPENAI_IMAGE_COST_SOURCES.estimate, costUnknown: false },
    pipeline: pipeline ? { runId, stepId, images } : null,
  });
}

test('pipelineImageLimits reads the two limits; anything not a valid figure is no limit', () => {
  assert.deepEqual(pipelineImageLimits({ images_per_run: 4, image_spend_per_day_usd: 1.5 }), { imagesPerRun: 4, spendPerDayUsd: 1.5 });
  assert.deepEqual(pipelineImageLimits({ images_per_run: 0, image_spend_per_day_usd: 0 }), { imagesPerRun: 0, spendPerDayUsd: 0 });
  for (const limits of [undefined, null, {}, { images_per_run: 1.5, image_spend_per_day_usd: -1 }, { images_per_run: '3', image_spend_per_day_usd: Number.NaN }]) {
    assert.deepEqual(pipelineImageLimits(limits), { imagesPerRun: null, spendPerDayUsd: null });
  }
});

test('a settled pipeline try carries its run, step and images; other tries carry none', () => {
  const { db, spend } = setup();
  addRun(db, 'run-1', 'pl-1');
  assert.equal(bookImages(spend, { runId: 'run-1', stepId: 'draw', images: 2 }), true);
  assert.equal(bookImages(spend, { runId: 'run-1', pipeline: false }), true);
  const rows = db.prepare(`SELECT pipeline_run_id, pipeline_step_id, images FROM ${BOOKING_TABLE} ORDER BY turn_id`).all().map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    { pipeline_run_id: 'run-1', pipeline_step_id: 'draw', images: 2 },
    { pipeline_run_id: null, pipeline_step_id: null, images: null },
  ]);
});

test('images per run: booked and held images count; allow lifts the limit for the run', () => {
  const { db, spend, limits } = setup();
  addRun(db, 'run-1', 'pl-1');
  addRun(db, 'run-2', 'pl-1');
  bookImages(spend, { runId: 'run-1', images: 2 });
  bookImages(spend, { runId: 'run-2', images: 3 });
  const own = { images_per_run: 3 };
  assert.equal(limits.check({ pipelineId: 'pl-1', runId: 'run-1', limits: own, images: 1 }).ok, true);
  const over = limits.check({ pipelineId: 'pl-1', runId: 'run-1', limits: own, images: 2 });
  assert.equal(over.ok, false);
  assert.deepEqual(over.crossed, [{ limit: PIPELINE_IMAGE_LIMITS.imagesPerRun, max: 3, used: 2, asking: 2 }]);
  assert.equal(over.usage.runImages, 2);
  assert.equal(limits.check({ pipelineId: 'pl-1', runId: 'run-1', limits: own, images: 2, allow: { images: 1 } }).ok, true);

  const held = limits.reserve({ pipelineId: 'pl-1', runId: 'run-1', limits: own, images: 1 });
  assert.equal(held.ok, true);
  // The hold counts: a second step of the run cannot pass on the same headroom.
  const second = limits.reserve({ pipelineId: 'pl-1', runId: 'run-1', limits: own, images: 1 });
  assert.equal(second.ok, false);
  assert.equal(second.crossed[0].used, 3);
  // reserve() takes the run's allow as check() does.
  const allowed = limits.reserve({ pipelineId: 'pl-1', runId: 'run-1', limits: own, images: 1, allow: { images: 1 } });
  assert.equal(allowed.ok, true);
  limits.release(allowed.reservation);
  limits.release(held.reservation);
  assert.equal(limits.check({ pipelineId: 'pl-1', runId: 'run-1', limits: own, images: 1 }).ok, true);
});

test('spend per pipeline and day: all the pipeline\'s runs of today, holds and the estimate', () => {
  const { db, clock, spend, limits } = setup();
  addRun(db, 'run-1', 'pl-1');
  addRun(db, 'run-2', 'pl-1');
  addRun(db, 'run-3', 'pl-other');
  bookImages(spend, { runId: 'run-1', usd: 0.4 });
  bookImages(spend, { runId: 'run-2', usd: 0.3 });
  bookImages(spend, { runId: 'run-3', usd: 5 });
  // An image booking without a run and a token booking do not count.
  bookImages(spend, { runId: 'run-1', usd: 7, pipeline: false });
  const own = { image_spend_per_day_usd: 1 };
  const usage = limits.usage({ pipelineId: 'pl-1', runId: 'run-1' });
  assert.deepEqual(usage, { day: '2026-12-18', runImages: 1, runUsd: 0.4, pipelineDayUsd: 0.7 });
  assert.equal(limits.check({ pipelineId: 'pl-1', runId: 'run-2', limits: own, estimateUsd: 0.3 }).ok, true);
  const over = limits.check({ pipelineId: 'pl-1', runId: 'run-2', limits: own, estimateUsd: 0.31 });
  assert.deepEqual(over.crossed, [{ limit: PIPELINE_IMAGE_LIMITS.spendPerDay, max: 1, used: 0.7, asking: 0.31 }]);
  assert.equal(limits.check({ pipelineId: 'pl-1', runId: 'run-2', limits: own, estimateUsd: 0.31, allow: { usd: 0.5 } }).ok, true);

  const held = limits.reserve({ pipelineId: 'pl-1', runId: 'run-1', limits: own, estimateUsd: 0.2 });
  assert.equal(held.ok, true);
  assert.equal(limits.usage({ pipelineId: 'pl-1', runId: 'run-2' }).pipelineDayUsd, 0.9);
  limits.release(held.reservation);

  // The next day starts at nothing.
  clock.ms += 24 * 60 * 60 * 1000;
  assert.equal(limits.usage({ pipelineId: 'pl-1', runId: 'run-1' }).pipelineDayUsd, 0);
  assert.equal(limits.check({ pipelineId: 'pl-1', runId: 'run-2', limits: own, estimateUsd: 1 }).ok, true);
});

test('the relay cap stays above the pipeline\'s limits, unless today is allowed past it', () => {
  const { db, store, spend, limits } = setup({ settings: { [OPENAI_IMAGE_SPEND_SETTING_KEYS.dailyCapUsd]: '1' } });
  addRun(db, 'run-1', 'pl-1');
  bookImages(spend, { runId: 'run-1', usd: 0.8 });
  // No pipeline limit: the cap alone.
  const over = limits.check({ pipelineId: 'pl-1', runId: 'run-1', estimateUsd: 0.3 });
  assert.equal(over.ok, false);
  assert.deepEqual(over.crossed, [{ limit: PIPELINE_IMAGE_LIMITS.relayCap, max: 1, used: 0.8, asking: 0.3 }]);
  // Both crossed: both named, the pipeline's first.
  const both = limits.check({ pipelineId: 'pl-1', runId: 'run-1', limits: { image_spend_per_day_usd: 0.5 }, estimateUsd: 0.3 });
  assert.deepEqual(both.crossed.map((entry) => entry.limit), [PIPELINE_IMAGE_LIMITS.spendPerDay, PIPELINE_IMAGE_LIMITS.relayCap]);
  assert.equal(limits.check({ pipelineId: 'pl-1', runId: 'run-1', estimateUsd: 0.2 }).ok, true);
  store[OPENAI_IMAGE_SPEND_SETTING_KEYS.overrideDay] = '2026-12-18';
  assert.equal(limits.check({ pipelineId: 'pl-1', runId: 'run-1', estimateUsd: 0.3 }).ok, true);
});

test('without the booking columns: a set limit refuses as unreadable, the cap alone still checks', () => {
  const { limits, warnings } = setup({ schema: false, settings: { [OPENAI_IMAGE_SPEND_SETTING_KEYS.dailyCapUsd]: '1' } });
  assert.equal(limits.usage({ pipelineId: 'pl-1', runId: 'run-1' }), null);
  assert.deepEqual(
    limits.check({ pipelineId: 'pl-1', runId: 'run-1', limits: { images_per_run: 5 } }),
    { ok: false, unreadable: true, crossed: [], usage: null },
  );
  assert.deepEqual(limits.check({ pipelineId: 'pl-1', runId: 'run-1', estimateUsd: 0.5 }), { ok: true, usage: null });
  assert.equal(limits.check({ pipelineId: 'pl-1', runId: 'run-1', estimateUsd: 1.5 }).crossed[0].limit, PIPELINE_IMAGE_LIMITS.relayCap);
  assert.equal(warnings.length, 0);
});

test('without the image spend service: no relay cap, an ISO day', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const limits = createPipelineImageLimits({ db, now: () => Date.parse(AT), logger: silent });
  assert.deepEqual(limits.check({ pipelineId: 'pl-1', runId: 'run-1', estimateUsd: 1000 }), {
    ok: true, usage: { day: '2026-12-18', runImages: 0, runUsd: 0, pipelineDayUsd: 0 },
  });
  assert.throws(() => createPipelineImageLimits({}), /requires db/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PROJECT_REF_COLUMN } from '../migrations/0045-session-project-ref.mjs';
import { createSessionProjectRefs } from './session-project-ref.mjs';
import { createTokenUsageService } from './token-usage-service.mjs';
import { createOpenAIImageSpendService, openAIImageTryCharge, openAIImageTryRunId } from './openai-image-spend-service.mjs';
import { estimateOpenAIImageCost } from '../../shared/openai-image-prices.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';
import {
  EARLIER_TURN_ROWS_MAX,
  PROJECT_USAGE_ROWS_MAX,
  USAGE_MEASURE,
  cleanUsage,
  createProjectUsage,
  createProjectUsageBooking,
  fileEarlierTurns,
  foldUsageRows,
  usageMeasureFields,
  weekOf,
} from './project-usage.mjs';
import { stepTurnLinks } from './step-turn-links.mjs';

// A project's usage: filed when a turn row is booked, read per slice,
// milestone and week. Names invented.

const SELF = 'relay-fixture-home';
const OTHER = 'relay-fixture-other';
const AT = '2026-12-02T10:00:00.000Z';
const quiet = { log() {}, warn() {} };

const ref = (extra = {}) => ({ homeRelayId: SELF, projectId: 'prj_walnut', sliceId: 'slc_parser', setAt: AT, ...extra });

// The project as readProject gives it: two milestones, three slices.
const VIEW = Object.freeze({
  project: { id: 'prj_walnut', key: 'walnut' },
  milestones: [
    { id: 'mil_roots', key: 'm1', slices: [{ id: 'slc_parser', key: 'parser' }, { id: 'slc_lexer', key: 'lexer' }] },
    { id: 'mil_beds', key: 'm2', slices: [{ id: 'slc_docs', key: 'docs' }] },
  ],
});

function setup({ at = AT, timeZone = 'UTC' } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = { ms: Date.parse(at) };
  const warnings = [];
  const logger = { log() {}, warn: (message) => warnings.push(String(message)) };
  const tokens = createTokenUsageService({ db, now: () => clock.ms, timeZone, logger });
  const usage = createProjectUsage({ db, now: () => clock.ms, timeZone, logger: quiet });
  const s = {
    db,
    clock,
    tokens,
    usage,
    warnings,
    session(id, value, { status = 'active' } = {}) {
      db.prepare(`INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(id, id, status, at, at);
      s.move(id, value);
    },
    move(id, value) {
      db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(value == null ? null : (typeof value === 'string' ? value : JSON.stringify(value)), id);
    },
    turn(conversationId, turnId, models, { provider = 'cursor', billing = '', runId = 'run-1' } = {}) {
      const parsed = normalizeTurnTokenUsageReport({ conversationId, turnId, runId, models });
      assert.equal(parsed.ok, true, parsed.error);
      return tokens.recordTurn({ conversationId, provider, billing, report: parsed.report });
    },
    days: () => db.prepare(`SELECT turn_count, input_tokens FROM token_usage_days ORDER BY day, model`).all().map((row) => [row.turn_count, row.input_tokens]),
    filed: () => db.prepare(`SELECT * FROM project_usage_turns ORDER BY turn_id, run_id, model`).all().map((row) => ({ ...row })),
    turnRows: () => db.prepare(`SELECT * FROM turn_token_usage ORDER BY turn_id, run_id, model`).all().map((row) => ({ ...row })),
    earlier: (conversationId, options = {}) => fileEarlierTurns({ db, conversationId, now: () => clock.ms, logger, ...options }),
    local: (homeRelayId = SELF) => usage.localPart({ homeRelayId, projectId: 'prj_walnut' }),
    summary: (options) => usage.summary(VIEW, [s.local()], options),
  };
  return s;
}

const composer = (inputTokens, extra = {}) => [{ model: 'composer-2', inputTokens, ...extra }];

// ─── Booking: every writer of turn_token_usage files ────────────────────────

test('recordTurn files a turn row under the session\'s project and slice, with its counts', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.turn('conv-parser', 'turn-1', composer(100, { outputTokens: 20, cacheWriteTokens: 5, cacheReadTokens: 400 }));
  const [row] = s.filed();
  assert.deepEqual(
    [row.turn_id, row.run_id, row.model, row.home_relay_id, row.project_id, row.slice_id, row.provider, row.day],
    ['turn-1', 'run-1', 'composer-2', SELF, 'prj_walnut', 'slc_parser', 'cursor', '2026-12-02'],
  );
  assert.deepEqual([row.input_tokens, row.output_tokens, row.cache_write_tokens, row.cache_read_tokens, row.cost_usd], [100, 20, 5, 400, null]);
});

test('recordCloudSessionTotals files each Claude cloud turn\'s growth', () => {
  const s = setup();
  s.session('conv-cloud', ref({ sliceId: 'slc_docs' }));
  const post = (turnId, inputTokens) => {
    const parsed = normalizeTurnTokenUsageReport({
      conversationId: 'conv-cloud', turnId, runId: '', nativeSessionId: 'cloud-1',
      sessionTotals: [{ model: 'claude-opus-5-5', inputTokens, costUsd: inputTokens / 100 }],
    });
    s.tokens.recordCloudSessionTotals({ conversationId: 'conv-cloud', report: parsed.report });
  };
  post('t1', 100);
  post('t2', 160);
  assert.deepEqual(s.filed().map((row) => [row.turn_id, row.slice_id, row.provider, row.input_tokens, Math.round(row.cost_usd * 1e6) / 1e6]), [
    ['t1', 'slc_docs', 'claude-cloud', 100, 1],
    ['t2', 'slc_docs', 'claude-cloud', 60, 0.6],
  ]);
});

test('an image try booked by the image spend service is filed too', () => {
  const s = setup();
  s.session('conv-image', ref({ sliceId: 'slc_lexer' }));
  const spend = createOpenAIImageSpendService({ tokenUsageService: s.tokens, db: s.db, now: () => s.clock.ms, timeZone: 'UTC', logger: quiet });
  const request = { model: 'gpt-image-2', size: '1024x1024', quality: 'high', count: 1, inputImages: 0 };
  const reserved = spend.reserveTry({ estimateUsd: estimateOpenAIImageCost(request).costUsd });
  assert.equal(reserved.ok, true);
  spend.settleTry(reserved.reservation, {
    conversationId: 'conv-image',
    turnId: 'q-image',
    runId: openAIImageTryRunId('claim-a', 1),
    model: request.model,
    charge: openAIImageTryCharge({ tried: { ok: true, usage: { input_tokens: 40, output_tokens: 7024 } }, request }),
  });
  const [row] = s.filed();
  assert.deepEqual([row.turn_id, row.slice_id, row.output_tokens], ['q-image', 'slc_lexer', 7024]);
  assert.ok(row.cost_usd > 0);
});

test('a slice change between two reports of one turn row keeps the first slice; the counts rise there', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.turn('conv-parser', 'turn-1', composer(100));
  s.move('conv-parser', ref({ sliceId: 'slc_lexer' }));
  s.turn('conv-parser', 'turn-1', composer(150, { outputTokens: 30 }));
  // A later run of the same turn is a row of its own: filed under the slice of its first report.
  s.turn('conv-parser', 'turn-1', composer(10), { runId: 'run-2' });
  assert.deepEqual(s.filed().map((row) => [row.run_id, row.slice_id, row.input_tokens, row.output_tokens]), [
    ['run-1', 'slc_parser', 150, 30],
    ['run-2', 'slc_lexer', 10, null],
  ]);
  // Even a session moved to another project: the filed row stays where it was.
  s.move('conv-parser', ref({ projectId: 'prj_hazel', sliceId: null }));
  s.turn('conv-parser', 'turn-1', composer(160));
  assert.deepEqual(s.filed().map((row) => [row.project_id, row.slice_id, row.input_tokens]), [['prj_walnut', 'slc_parser', 160], ['prj_walnut', 'slc_lexer', 10]]);
});

test('a turn row deleted and booked again (a deleted chat, a cache rebuild) is never counted twice', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.turn('conv-parser', 'turn-1', composer(100, { outputTokens: 20 }));
  s.db.prepare(`DELETE FROM turn_token_usage`).run();
  // The filing stays: the project spent it.
  assert.equal(s.filed().length, 1);
  assert.equal(s.summary().totals.inputTokens, 100);
  s.turn('conv-parser', 'turn-1', composer(100, { outputTokens: 20 }));
  s.turn('conv-parser', 'turn-1', composer(80, { outputTokens: 25 }));
  assert.deepEqual(s.filed().map((row) => [row.input_tokens, row.output_tokens]), [[100, 25]]);
  assert.deepEqual([s.summary().totals.turns, s.summary().totals.inputTokens], [1, 100]);
});

test('a session without a project, or with a ref that does not read, files nothing; the turn is booked as ever', () => {
  const s = setup();
  s.session('conv-plain', null);
  s.session('conv-broken', '{not json');
  s.session('conv-half', { projectId: 'prj_walnut' });
  for (const id of ['conv-plain', 'conv-broken', 'conv-half']) s.turn(id, `turn-${id}`, composer(10));
  assert.equal(s.filed().length, 0);
  assert.equal(s.turnRows().length, 3);
});

test('a turn row booked before its session carried a project is filed by its next report, with the day of its first', () => {
  const s = setup();
  s.session('conv-late', null);
  s.turn('conv-late', 'turn-1', composer(100));
  s.move('conv-late', ref());
  assert.equal(s.filed().length, 0);
  s.clock.ms += 3 * 86_400_000;
  s.turn('conv-late', 'turn-1', composer(200));
  assert.deepEqual(s.filed().map((row) => [row.turn_id, row.slice_id, row.input_tokens, row.day]), [['turn-1', 'slc_parser', 200, '2026-12-02']]);
  assert.deepEqual([s.summary().totals.turns, s.summary().totals.inputTokens], [1, 200]);
});

test('a filing that failed is made up by the turn\'s next report and counted once; more reports change nothing', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.db.exec(`CREATE TRIGGER usage_refuses BEFORE INSERT ON project_usage_turns BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  assert.ok(s.turn('conv-parser', 'turn-1', composer(100, { outputTokens: 20 })));
  assert.equal(s.filed().length, 0);
  s.db.exec(`DROP TRIGGER usage_refuses`);
  // The same counts again: the turn row does not change, its filing is made.
  assert.ok(s.turn('conv-parser', 'turn-1', composer(100, { outputTokens: 20 })));
  const once = s.filed();
  assert.deepEqual(once.map((row) => [row.turn_id, row.project_id, row.slice_id, row.input_tokens, row.output_tokens]), [['turn-1', 'prj_walnut', 'slc_parser', 100, 20]]);
  const totals = () => [s.summary().totals.turns, s.summary().totals.inputTokens, s.summary().totals.outputTokens];
  assert.deepEqual(totals(), [1, 100, 20]);
  // Repeated reports, lower ones too, in any number: the same one row, byte for byte.
  for (const input of [100, 60, 100]) s.turn('conv-parser', 'turn-1', composer(input, { outputTokens: 20 }));
  assert.deepEqual(s.filed(), once);
  assert.deepEqual(totals(), [1, 100, 20]);
  assert.deepEqual(s.days(), [[1, 100]]);
});

// ─── A link set late ────────────────────────────────────────────────────────

test('a late link files the session\'s earlier turns once, under the link, and says how many', () => {
  const s = setup();
  s.session('conv-late', null);
  s.session('conv-other', null);
  s.turn('conv-late', 'turn-1', [{ model: 'composer-2', inputTokens: 100 }, { model: 'composer-mini', inputTokens: 5 }]);
  s.turn('conv-late', 'turn-2', composer(40, { outputTokens: 4 }));
  s.turn('conv-other', 'turn-9', composer(7));
  // No link yet: nothing to file under.
  assert.deepEqual(s.earlier('conv-late'), { turns: 0, rows: 0, more: false });
  s.move('conv-late', ref({ sliceId: 'slc_lexer' }));
  s.clock.ms += 86_400_000;
  assert.deepEqual(s.earlier('conv-late'), { turns: 2, rows: 3, more: false });
  assert.deepEqual(s.filed().map((row) => [row.turn_id, row.model, row.project_id, row.slice_id, row.input_tokens, row.day, row.filed_at]), [
    ['turn-1', 'composer-2', 'prj_walnut', 'slc_lexer', 100, '2026-12-02', '2026-12-03T10:00:00.000Z'],
    ['turn-1', 'composer-mini', 'prj_walnut', 'slc_lexer', 5, '2026-12-02', '2026-12-03T10:00:00.000Z'],
    ['turn-2', 'composer-2', 'prj_walnut', 'slc_lexer', 40, '2026-12-02', '2026-12-03T10:00:00.000Z'],
  ]);
  assert.deepEqual([s.summary().totals.turns, s.summary().totals.inputTokens, s.summary().totals.outputTokens], [2, 145, 4]);
  // Again, and a later report of a turn filed that way: nothing is counted twice.
  assert.deepEqual(s.earlier('conv-late'), { turns: 0, rows: 0, more: false });
  s.turn('conv-late', 'turn-2', composer(40, { outputTokens: 4 }));
  assert.equal(s.filed().length, 3);
  assert.deepEqual([s.summary().totals.turns, s.summary().totals.inputTokens], [2, 145]);
  // The other session's turn is not this link's.
  assert.equal(s.filed().some((row) => row.turn_id === 'turn-9'), false);
});

test('a late link never moves a turn that is filed under another project or slice', () => {
  const s = setup();
  s.session('conv-moved', ref());
  s.turn('conv-moved', 'turn-1', composer(100));
  s.move('conv-moved', null);
  s.turn('conv-moved', 'turn-2', composer(30));
  s.move('conv-moved', ref({ projectId: 'prj_hazel', sliceId: 'slc_bark' }));
  assert.deepEqual(s.earlier('conv-moved'), { turns: 1, rows: 1, more: false });
  assert.deepEqual(s.filed().map((row) => [row.turn_id, row.project_id, row.slice_id, row.input_tokens]), [
    ['turn-1', 'prj_walnut', 'slc_parser', 100],
    ['turn-2', 'prj_hazel', 'slc_bark', 30],
  ]);
  assert.equal(s.summary().totals.inputTokens, 100);
});

test('a late link files the newest rows up to its bound and says that more are left; a later call files the next ones', () => {
  const s = setup();
  s.session('conv-long', null);
  for (let n = 1; n <= 5; n += 1) {
    s.turn('conv-long', `turn-${n}`, composer(n));
    s.clock.ms += 60_000;
  }
  s.move('conv-long', ref());
  assert.deepEqual(s.earlier('conv-long', { limit: 3 }), { turns: 3, rows: 3, more: true });
  assert.deepEqual(s.filed().map((row) => row.turn_id), ['turn-3', 'turn-4', 'turn-5']);
  assert.deepEqual(s.earlier('conv-long', { limit: 3 }), { turns: 2, rows: 2, more: false });
  assert.equal(s.filed().length, 5);
  // The bound is the ceiling whatever a caller asks for.
  assert.equal(EARLIER_TURN_ROWS_MAX, 2000);
  const big = setup();
  big.session('conv-big', null);
  const insert = big.db.prepare(`INSERT INTO turn_token_usage (conversation_id, turn_id, run_id, model, provider, billing, at, day, input_tokens, updated_at)
    VALUES ('conv-big', ?, 'run-1', 'composer-2', 'cursor', '', ?, '2026-12-02', 1, ?)`);
  big.db.transaction(() => {
    for (let n = 0; n < EARLIER_TURN_ROWS_MAX + 5; n += 1) insert.run(`turn-${String(n).padStart(5, '0')}`, new Date(Date.parse(AT) + n * 1000).toISOString(), AT);
  })();
  big.move('conv-big', ref());
  assert.deepEqual(big.earlier('conv-big', { limit: 1_000_000 }), { turns: EARLIER_TURN_ROWS_MAX, rows: EARLIER_TURN_ROWS_MAX, more: true });
  const oldest = big.db.prepare(`SELECT MIN(turn_id) AS id FROM project_usage_turns`).get().id;
  assert.equal(oldest, 'turn-00005', 'the five oldest rows are the ones left');
});

test('a late link that cannot be filed fails nothing: it files none and names the error', () => {
  const s = setup();
  s.session('conv-late', null);
  s.turn('conv-late', 'turn-1', composer(100));
  s.move('conv-late', ref());
  s.db.exec(`CREATE TRIGGER usage_refuses BEFORE INSERT ON project_usage_turns BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  const out = s.earlier('conv-late');
  assert.deepEqual([out.turns, out.rows, out.more], [0, 0, false]);
  assert.match(out.error, /refused/);
  assert.equal(s.db.inTransaction, false);
  assert.equal(s.warnings.filter((line) => line.includes('earlier turns were not filed')).length, 1);
  s.db.exec(`DROP TABLE project_usage_turns`);
  assert.deepEqual(s.earlier('conv-late'), { turns: 0, rows: 0, more: false });
});

test('a filing that fails never fails the booking: the turn row and its day are booked, a warning is logged once', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.db.exec(`CREATE TRIGGER usage_refuses BEFORE INSERT ON project_usage_turns BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  assert.ok(s.turn('conv-parser', 'turn-1', composer(100)));
  assert.ok(s.turn('conv-parser', 'turn-2', composer(50)));
  assert.equal(s.filed().length, 0);
  assert.deepEqual(s.turnRows().map((row) => row.input_tokens), [100, 50]);
  assert.equal(s.db.prepare(`SELECT SUM(input_tokens) AS n FROM token_usage_days`).get().n, 150);
  assert.equal(s.warnings.filter((line) => line.includes('[project-usage]')).length, 1);
});

test('a filing failure that ends the whole transaction fails the booking cleanly; the retry books the turn and its day once', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.db.exec(`CREATE TRIGGER usage_rolls_back BEFORE INSERT ON project_usage_turns BEGIN SELECT RAISE(ROLLBACK, 'the disk is full'); END`);
  assert.throws(() => s.turn('conv-parser', 'turn-1', composer(100)), /the disk is full/);
  assert.equal(s.db.inTransaction, false);
  // Nothing of the turn is booked, its day row neither.
  assert.deepEqual([s.turnRows().length, s.filed().length, s.days()], [0, 0, []]);
  s.db.exec(`DROP TRIGGER usage_rolls_back`);
  assert.ok(s.turn('conv-parser', 'turn-1', composer(100)));
  assert.deepEqual([s.turnRows().length, s.filed().length, s.days()], [1, 1, [[1, 100]]]);
});

test('a filing that fails part way is undone whole by its savepoint; the turn row and its day stay', () => {
  const s = setup();
  s.session('conv-parser', ref());
  // The filing row is written, then a later step fails; FAIL keeps what came before it.
  s.db.exec(`
    CREATE TABLE filing_steps (step TEXT);
    CREATE TRIGGER usage_fails_late AFTER INSERT ON project_usage_turns BEGIN
      INSERT INTO filing_steps VALUES ('written');
      SELECT RAISE(FAIL, 'a later step failed');
    END`);
  assert.ok(s.turn('conv-parser', 'turn-1', composer(100)));
  assert.deepEqual([s.filed().length, s.db.prepare(`SELECT COUNT(*) AS n FROM filing_steps`).get().n], [0, 0]);
  assert.deepEqual([s.turnRows().length, s.days()], [1, [[1, 100]]]);
  assert.equal(s.db.inTransaction, false);
});

test('a usage table that cannot be written at all (a broken shape) fails nothing either', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.db.exec(`DROP TABLE project_usage_turns; CREATE TABLE project_usage_turns (turn_id TEXT)`);
  assert.ok(s.turn('conv-parser', 'turn-1', composer(100)));
  assert.equal(s.turnRows().length, 1);
});

test('without migration 0050 nothing is filed and nothing fails; the booking side never throws', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.db.exec(`DROP TABLE project_usage_turns`);
  assert.ok(s.turn('conv-parser', 'turn-1', composer(100)));
  assert.equal(s.turnRows().length, 1);
  const booking = createProjectUsageBooking({ db: { prepare() { throw new Error('closed'); } }, logger: quiet });
  assert.equal(booking.book({ turnId: 't' }), false);
});

// ─── Reading ────────────────────────────────────────────────────────────────

test('sums per slice and milestone; a milestone is the sum of its slices; turns count once whatever their models', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.session('conv-lexer', ref({ sliceId: 'slc_lexer' }));
  s.session('conv-docs', ref({ sliceId: 'slc_docs' }));
  s.turn('conv-parser', 'turn-1', [{ model: 'composer-2', inputTokens: 100, cacheReadTokens: 10 }, { model: 'composer-mini', inputTokens: 5, cacheWriteTokens: 1 }]);
  s.turn('conv-lexer', 'turn-2', composer(40, { outputTokens: 4 }));
  s.turn('conv-docs', 'turn-3', composer(7));
  const out = s.summary();
  assert.equal(out.measure, USAGE_MEASURE);
  assert.deepEqual(out.slices.map((row) => [row.key, row.milestoneId, row.turns, row.inputTokens, row.outputTokens, row.cacheTokens]), [
    ['parser', 'mil_roots', 1, 105, null, 11],
    ['lexer', 'mil_roots', 1, 40, 4, null],
    ['docs', 'mil_beds', 1, 7, null, null],
  ]);
  assert.deepEqual(out.milestones.map((row) => [row.key, row.turns, row.inputTokens, row.outputTokens, row.cacheTokens]), [['m1', 2, 145, 4, 11], ['m2', 1, 7, null, null]]);
  assert.deepEqual([out.totals.turns, out.totals.inputTokens], [3, 152]);
  assert.equal(out.noSlice, null);
});

test('release groups add up the slices in them now; a turn across two slices of one group counts once there; no list without groups', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.session('conv-docs', ref({ sliceId: 'slc_docs' }));
  s.session('conv-lexer', ref({ sliceId: 'slc_lexer' }));
  s.turn('conv-parser', 'turn-1', composer(100));
  s.move('conv-parser', ref({ sliceId: 'slc_docs' }));
  s.turn('conv-parser', 'turn-1', composer(10), { runId: 'run-2' });
  s.turn('conv-lexer', 'turn-2', composer(5));
  const view = {
    ...VIEW,
    releaseGroups: [{ id: 'rel_one', key: '1.0' }, { id: 'rel_empty', key: '2.0' }],
    milestones: [
      { id: 'mil_roots', key: 'm1', slices: [{ id: 'slc_parser', key: 'parser', releaseGroupId: 'rel_one' }, { id: 'slc_lexer', key: 'lexer', releaseGroupId: null }] },
      { id: 'mil_beds', key: 'm2', slices: [{ id: 'slc_docs', key: 'docs', releaseGroupId: 'rel_one' }] },
    ],
  };
  const out = s.usage.summary(view, [s.local()]);
  assert.deepEqual(out.releaseGroups.map((row) => [row.releaseGroupId, row.key, row.turns, row.inputTokens]), [['rel_one', '1.0', 1, 110]]);
  assert.deepEqual([out.totals.turns, out.totals.inputTokens], [2, 115]);
  assert.equal('releaseGroups' in s.summary(), false);
  assert.equal('releaseGroups' in s.usage.summary(view, [s.local()], { milestone: 'mil_roots' }), false);
});

test('a released group adds up the slices its release recorded, wherever they are now; a slice added since counts in no group', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.session('conv-docs', ref({ sliceId: 'slc_docs' }));
  s.session('conv-lexer', ref({ sliceId: 'slc_lexer' }));
  s.turn('conv-parser', 'turn-1', composer(100));
  s.turn('conv-docs', 'turn-2', composer(10));
  s.turn('conv-lexer', 'turn-3', composer(5));
  // 1.0 shipped parser and dropped docs; docs went to 2.0 since, lexer joined m1 after the release.
  const release = { shipped: [{ sliceId: 'slc_parser', key: 'parser' }], dropped: [{ sliceId: 'slc_docs', key: 'docs' }] };
  const view = {
    ...VIEW,
    releaseGroups: [{ id: 'rel_one', key: '1.0', state: 'released', release }, { id: 'rel_two', key: '2.0', state: 'open', release: null }],
    milestones: [
      { id: 'mil_roots', key: 'm1', slices: [{ id: 'slc_parser', key: 'parser', releaseGroupId: 'rel_one' }, { id: 'slc_lexer', key: 'lexer', releaseGroupId: null }] },
      { id: 'mil_beds', key: 'm2', slices: [{ id: 'slc_docs', key: 'docs', releaseGroupId: 'rel_two' }] },
    ],
  };
  const out = s.usage.summary(view, [s.local()]);
  assert.deepEqual(out.releaseGroups.map((row) => [row.releaseGroupId, row.turns, row.inputTokens]), [['rel_one', 2, 110], ['rel_two', 1, 10]]);
  // Its record as the store keeps it (release_json) reads the same.
  const stored = { ...view, releaseGroups: [{ id: 'rel_one', key: '1.0', state: 'released', release_json: JSON.stringify(release) }] };
  assert.deepEqual(s.usage.summary(stored, [s.local()]).releaseGroups.map((row) => [row.releaseGroupId, row.turns, row.inputTokens]), [['rel_one', 2, 110]]);
});

test('a turn split across two slices of one milestone counts once in each slice, once in the milestone, the week and the total; tokens split', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.turn('conv-parser', 'turn-1', composer(100));
  s.move('conv-parser', ref({ sliceId: 'slc_lexer' }));
  s.turn('conv-parser', 'turn-1', composer(10), { runId: 'run-2' });
  const check = (out) => {
    assert.deepEqual(out.slices.map((row) => [row.key, row.turns, row.inputTokens]), [['parser', 1, 100], ['lexer', 1, 10]]);
    assert.deepEqual(out.milestones.map((row) => [row.key, row.turns, row.inputTokens]), [['m1', 1, 110]]);
    assert.deepEqual([out.totals.turns, out.totals.inputTokens, out.totals.noCostTurns], [1, 110, 1]);
    assert.deepEqual([out.weeks[0].turns, out.weeks[0].inputTokens, out.weeks[0].noCostTurns], [1, 110, 1]);
  };
  check(s.summary());
  // The same from a paired relay's answer, and as its share.
  const answer = cleanUsage(JSON.parse(JSON.stringify(s.usage.peerAnswer({ homeRelayId: SELF, projectId: 'prj_walnut' }))));
  check(s.usage.summary(VIEW, [answer]));
  assert.deepEqual([s.usage.partTotals(answer).turns, s.usage.partTotals(answer).noCostTurns], [1, 1]);
});

test('a turn split across Sunday 23:59 and Monday 00:00 counts once in each week, once in its slice and the total', () => {
  const s = setup({ at: '2026-11-29T23:59:00.000Z' });
  s.session('conv-parser', ref());
  s.turn('conv-parser', 'turn-1', composer(100));
  s.clock.ms = Date.parse('2026-11-30T00:00:00.000Z');
  s.turn('conv-parser', 'turn-1', composer(10), { runId: 'run-2' });
  const out = s.summary();
  assert.deepEqual(out.weeks.map((row) => [row.week, row.turns, row.inputTokens, row.noCostTurns]), [['2026-11-30', 1, 10, 1], ['2026-11-23', 1, 100, 1]]);
  assert.deepEqual(out.slices.map((row) => [row.key, row.turns, row.noCostTurns]), [['parser', 1, 1]]);
  assert.deepEqual([out.totals.turns, out.totals.noCostTurns, out.totals.inputTokens], [1, 1, 110]);
});

test('a turn split across milestones and "without a slice" counts once in each line; turns without a cost per line, never summed', () => {
  const s = setup();
  s.session('conv-a', ref());
  // turn-1: parser without a cost, docs with one, and a run without a slice.
  s.turn('conv-a', 'turn-1', composer(100));
  s.move('conv-a', ref({ sliceId: 'slc_docs' }));
  s.turn('conv-a', 'turn-1', [{ model: 'deepseek-v4', inputTokens: 20, costUsd: 0.5 }], { provider: 'deepseek', runId: 'run-2' });
  s.move('conv-a', ref({ sliceId: null }));
  s.turn('conv-a', 'turn-1', composer(3), { runId: 'run-3' });
  // turn-2: two runs without a cost, both in m1.
  s.move('conv-a', ref());
  s.turn('conv-a', 'turn-2', composer(5));
  s.move('conv-a', ref({ sliceId: 'slc_lexer' }));
  s.turn('conv-a', 'turn-2', composer(6), { runId: 'run-2' });
  const out = s.summary();
  assert.deepEqual(out.milestones.map((row) => [row.key, row.turns, row.noCostTurns, row.inputTokens]), [['m1', 2, 2, 111], ['m2', 1, 0, 20]]);
  assert.deepEqual(out.slices.map((row) => [row.key, row.turns, row.noCostTurns]), [['parser', 2, 2], ['lexer', 1, 1], ['docs', 1, 0]]);
  assert.deepEqual([out.noSlice.turns, out.noSlice.noCostTurns, out.noSlice.inputTokens], [1, 1, 3]);
  assert.deepEqual([out.totals.turns, out.totals.noCostTurns, out.totals.inputTokens, out.totals.costUsd], [2, 2, 134, 0.5]);
  assert.deepEqual([out.weeks[0].turns, out.weeks[0].noCostTurns], [2, 2]);
});

test('a slice moved to another milestone counts there, its turns and tokens with it', () => {
  const s = setup();
  s.session('conv-a', ref());
  s.turn('conv-a', 'turn-1', composer(100));
  s.move('conv-a', ref({ sliceId: 'slc_docs' }));
  s.turn('conv-a', 'turn-1', composer(7), { runId: 'run-2' });
  const [roots, beds] = VIEW.milestones;
  const moved = { ...VIEW, milestones: [{ ...roots, slices: [roots.slices[1]] }, { ...beds, slices: [...beds.slices, roots.slices[0]] }] };
  const out = s.usage.summary(moved, [s.local()]);
  assert.deepEqual(out.milestones.map((row) => [row.key, row.turns, row.inputTokens]), [['m2', 1, 107]]);
  assert.deepEqual(out.slices.map((row) => [row.key, row.milestoneId, row.turns]), [['docs', 'mil_beds', 1], ['parser', 'mil_beds', 1]]);
});

test('a session without a slice, or with a slice gone from the project, counts to the total and "without a slice" only, never to a milestone', () => {
  const s = setup();
  s.session('conv-loose', ref({ sliceId: null }));
  s.session('conv-gone', ref({ sliceId: 'slc_removed' }));
  s.session('conv-parser', ref());
  s.turn('conv-loose', 'turn-1', composer(10));
  s.turn('conv-gone', 'turn-2', composer(20));
  s.turn('conv-parser', 'turn-3', composer(30));
  const out = s.summary();
  assert.deepEqual([out.noSlice.turns, out.noSlice.inputTokens], [2, 30]);
  assert.deepEqual(out.milestones.map((row) => [row.key, row.inputTokens]), [['m1', 30]]);
  assert.deepEqual([out.totals.turns, out.totals.inputTokens], [3, 60]);
  // The gone slice's id stays on its row.
  assert.deepEqual(s.filed().map((row) => row.slice_id), [null, 'slc_removed', 'slc_parser']);
});

test('cost: pay-per-use and estimate apart, a missing cost counted as turns without one, a zero as zero, a partly unknown cost said', () => {
  const s = setup();
  for (const id of ['conv-claude', 'conv-ds', 'conv-cursor', 'conv-grok', 'conv-free']) s.session(id, ref());
  s.turn('conv-claude', 't-claude', [{ model: 'claude-opus-5-5', inputTokens: 10, costUsd: 3.4, costSource: 'claude-code' }], { provider: 'claude' });
  s.turn('conv-ds', 't-ds', [{ model: 'deepseek-v4', inputTokens: 10, costUsd: 1.2, costUnknown: true }], { provider: 'deepseek' });
  s.turn('conv-cursor', 't-cursor', composer(10));
  s.turn('conv-grok', 't-grok', [{ model: 'grok-5', inputTokens: 10, costUsd: 0.5 }], { provider: 'grok' });
  s.turn('conv-free', 't-free', [{ model: 'deepseek-v4', inputTokens: 10, costUsd: 0 }], { provider: 'deepseek' });
  const { totals, grokEstimate } = s.summary();
  assert.equal(totals.costUsd, 1.2);
  assert.ok(Math.abs(totals.estimateUsd - 3.9) < 1e-9);
  assert.equal(totals.noCostTurns, 1);
  assert.equal(totals.costIncomplete, true);
  assert.equal(totals.turns, 5);
  assert.equal(grokEstimate, true);
  // Nothing priced: no cost, not a zero.
  const bare = setup();
  bare.session('conv-cursor', ref());
  bare.turn('conv-cursor', 't-1', composer(10));
  const none = bare.summary();
  assert.deepEqual([none.totals.costUsd, none.totals.estimateUsd, none.totals.noCostTurns, none.totals.costIncomplete], [null, null, 1, false]);
  assert.equal(none.grokEstimate, undefined);
});

test('cost: a Gemini plan turn is an estimate at API prices, marked so; the charged cost does not move', () => {
  const turns = (s, withPlan) => {
    for (const id of ['conv-ds', 'conv-plan', 'conv-new']) s.session(id, ref());
    s.turn('conv-ds', 't-ds', [{ model: 'deepseek-v4', inputTokens: 10, costUsd: 1.2 }], { provider: 'deepseek' });
    if (!withPlan) return;
    s.turn('conv-plan', 't-plan', [{ model: 'gemini-4-neon-high', inputTokens: 1_000_000, outputTokens: 100_000 }], { provider: 'gemini-plan' });
    s.turn('conv-new', 't-new', [{ model: 'gemini-9-ultra-high', inputTokens: 50 }], { provider: 'gemini-plan' });
  };
  const at = '2027-01-05T10:00:00.000Z';
  const bare = setup({ at });
  turns(bare, false);
  const s = setup({ at });
  turns(s, true);
  const without = bare.summary();
  const out = s.summary();
  assert.equal(out.totals.costUsd, without.totals.costUsd);
  assert.equal(out.totals.costUsd, 1.2);
  assert.ok(Math.abs(out.totals.estimateUsd - (3 + 1.5)) < 1e-9);
  assert.equal(out.geminiPlanEstimate, true);
  assert.equal(without.geminiPlanEstimate, undefined);
  // The model without a price: no cost, said as one.
  assert.equal(out.totals.costIncomplete, true);
  const filed = s.filed().find((row) => row.turn_id === 't-plan');
  assert.equal(filed.cost_source, 'oar-gemini-plan-estimate');
  assert.equal(s.summary({ measure: 'tokens' }).geminiPlanEstimate, undefined);
});

test('each measure carries only its fields; turns always', () => {
  assert.deepEqual(usageMeasureFields('tokens+cost'), ['turns', 'inputTokens', 'outputTokens', 'cacheTokens', 'costUsd', 'estimateUsd', 'noCostTurns', 'costIncomplete']);
  assert.deepEqual(usageMeasureFields('tokens'), ['turns', 'inputTokens', 'outputTokens', 'cacheTokens']);
  assert.deepEqual(usageMeasureFields('cost'), ['turns', 'costUsd', 'estimateUsd', 'noCostTurns', 'costIncomplete']);
  assert.deepEqual(usageMeasureFields('bogus'), usageMeasureFields('tokens+cost'));
  assert.equal(USAGE_MEASURE, 'tokens+cost');
  const s = setup();
  s.session('conv-grok', ref());
  s.turn('conv-grok', 't-1', [{ model: 'grok-5', inputTokens: 10, costUsd: 0.5 }], { provider: 'grok' });
  const tokens = s.summary({ measure: 'tokens' });
  assert.equal(tokens.measure, 'tokens');
  assert.deepEqual(Object.keys(tokens.totals), usageMeasureFields('tokens'));
  assert.deepEqual(Object.keys(tokens.slices[0]), ['sliceId', 'key', 'milestoneId', ...usageMeasureFields('tokens')]);
  assert.equal(tokens.grokEstimate, undefined);
  const cost = s.summary({ measure: 'cost' });
  assert.deepEqual(Object.keys(cost.weeks[0]), ['week', 'from', ...usageMeasureFields('cost')]);
  assert.equal(cost.grokEstimate, true);
});

test('weeks: the Monday of the relay-local day; across both DST changes in Europe/Berlin nothing moves to another week', () => {
  assert.deepEqual(['2026-11-30', '2026-12-02', '2026-12-06', '2026-12-07'].map(weekOf), ['2026-11-30', '2026-11-30', '2026-11-30', '2026-12-07']);
  const s = setup({ at: '2026-10-27T12:00:00.000Z', timeZone: 'Europe/Berlin' });
  s.session('conv-parser', ref());
  const at = (iso, turnId) => {
    s.clock.ms = Date.parse(iso);
    s.turn('conv-parser', turnId, composer(1));
  };
  // Spring: Sunday 29 March 23:30 CEST is still that week; 00:30 Monday the next.
  at('2026-03-29T21:30:00.000Z', 'spring-sun');
  at('2026-03-29T22:30:00.000Z', 'spring-mon');
  // Autumn: Sunday 25 October 23:30 CET, then 00:30 Monday.
  at('2026-10-25T22:30:00.000Z', 'autumn-sun');
  at('2026-10-25T23:30:00.000Z', 'autumn-mon');
  const weeks = Object.fromEntries(s.local().weekTurns.map((row) => [row.week, row.turns]));
  assert.deepEqual(weeks, { '2026-03-23': 1, '2026-03-30': 1, '2026-10-19': 1, '2026-10-26': 1 });
  // The page's weeks: this one first, eight in all.
  s.clock.ms = Date.parse('2026-10-27T12:00:00.000Z');
  const out = s.summary();
  assert.equal(out.currentWeek, '2026-10-26');
  assert.equal(out.weeks.length, 8);
  assert.deepEqual(out.weeks.slice(0, 2).map((row) => [row.week, row.turns]), [['2026-10-26', 1], ['2026-10-19', 1]]);
  assert.equal(out.weeks[7].week, '2026-09-07');
  assert.equal(out.since, '2026-03-29');
});

test('weeks start where counting began: none before it, the week it began in marked from that day, a whole week when it began on a Monday', () => {
  const s = setup({ at: '2026-12-02T10:00:00.000Z' });
  const part = (since) => ({ since, rows: [{ sliceId: 'slc_parser', week: weekOf(since), provider: 'cursor', billing: '', inputTokens: 1 }], weekTurns: [{ week: weekOf(since), turns: 1 }] });
  const weeks = (since, options) => s.usage.summary(VIEW, [part(since)], options).weeks;
  // Began on Friday 20 November: two weeks known, the older one in part.
  assert.deepEqual(weeks('2026-11-20').map((row) => [row.week, row.from ?? null, row.turns]), [['2026-11-30', null, 0], ['2026-11-23', null, 0], ['2026-11-16', '2026-11-20', 1]]);
  // Began on Monday 23 November: that week whole, nothing before.
  assert.deepEqual(weeks('2026-11-23').map((row) => [row.week, row.from ?? null]), [['2026-11-30', null], ['2026-11-23', null]]);
  // Began on Sunday 22 November: the week of 16 November in part, by its last day.
  assert.deepEqual(weeks('2026-11-22').map((row) => [row.week, row.from ?? null]).at(-1), ['2026-11-16', '2026-11-22']);
  // Began this week: this week alone, in part; read_project's two weeks too.
  assert.deepEqual(weeks('2026-12-01').map((row) => [row.week, row.from]), [['2026-11-30', '2026-12-01']]);
  assert.equal(weeks('2026-12-01', { weeks: 2 }).length, 1);
  // Begun long ago: the eight weeks, none in part.
  assert.deepEqual([weeks('2026-01-05').length, weeks('2026-01-05').some((row) => 'from' in row)], [8, false]);
  // Nothing counted: no weeks.
  assert.deepEqual(s.usage.summary(VIEW, [{ since: null, rows: [] }]).weeks, []);
});

test('a paired relay\'s counting begun after today reads as from today, so its weeks show; that is logged once', () => {
  const s = setup();
  const warnings = [];
  const usage = createProjectUsage({ db: s.db, now: () => s.clock.ms, timeZone: 'UTC', logger: { warn: (message) => warnings.push(String(message)) } });
  const peer = cleanUsage({
    since: '2099-01-05',
    rows: [{ sliceId: 'slc_parser', week: '2026-11-30', provider: 'cursor', billing: '', inputTokens: 5 }],
    sliceTurns: [{ slices: ['slc_parser'], turns: 1 }],
    weekTurns: [{ week: '2026-11-30', turns: 1 }],
  });
  const out = usage.summary(VIEW, [peer]);
  assert.equal(out.since, '2026-12-02');
  assert.deepEqual(out.weeks.map((row) => [row.week, row.from, row.turns, row.inputTokens]), [['2026-11-30', '2026-12-02', 1, 5]]);
  assert.equal(usage.partTotals(peer).since, '2026-12-02');
  usage.summary(VIEW, [peer]);
  assert.equal(warnings.filter((line) => line.includes('[project-usage]')).length, 1);
});

test('a relay time zone change moves no filed turn; a week after this one (a clock or a zone ahead) is listed first, not lost', () => {
  // Sunday 6 December 23:30 UTC is Monday 7 December 13:30 in Kiritimati (UTC+14).
  const s = setup({ at: '2026-12-06T23:30:00.000Z', timeZone: 'Pacific/Kiritimati' });
  s.session('conv-parser', ref());
  s.turn('conv-parser', 'turn-1', composer(100));
  assert.equal(s.filed()[0].day, '2026-12-07');
  // The relay now on UTC, where it is still Sunday.
  const utc = createProjectUsage({ db: s.db, now: () => s.clock.ms, timeZone: 'UTC', logger: quiet });
  const out = utc.summary(VIEW, [utc.localPart({ homeRelayId: SELF, projectId: 'prj_walnut' })]);
  assert.equal(out.currentWeek, '2026-11-30');
  assert.deepEqual(out.weeks.map((row) => [row.week, row.from ?? null, row.turns, row.inputTokens]), [['2026-12-07', null, 1, 100], ['2026-11-30', '2026-12-06', 0, null]]);
  assert.deepEqual([out.totals.turns, out.totals.inputTokens], [1, 100]);
  assert.equal(s.filed()[0].day, '2026-12-07');
});

test('a paired relay\'s clock years ahead lists no more than next week; its weeks further ahead count in the totals only', () => {
  const s = setup();
  // 300 weeks from Monday 7 January 2030 on, and one turn next week.
  const ahead = Array.from({ length: 300 }, (_, index) => new Date(Date.UTC(2030, 0, 7 + 7 * index)).toISOString().slice(0, 10));
  const weeksOf = [...ahead, '2026-12-07'];
  const peer = cleanUsage({
    since: '2026-11-23',
    rows: weeksOf.map((week) => ({ sliceId: 'slc_parser', week, provider: 'cursor', billing: '', inputTokens: 1 })),
    sliceTurns: [{ slices: ['slc_parser'], turns: 301 }],
    weekTurns: weeksOf.map((week) => ({ week, turns: 1 })),
  });
  const out = s.usage.summary(VIEW, [peer], { weeks: 2 });
  assert.deepEqual(out.weeks.map((row) => [row.week, row.turns, row.inputTokens]), [['2026-12-07', 1, 1], ['2026-11-30', 0, null], ['2026-11-23', 0, null]]);
  assert.deepEqual([out.totals.turns, out.totals.inputTokens], [301, 301]);
  assert.deepEqual(out.slices.map((row) => [row.key, row.turns, row.inputTokens]), [['parser', 301, 301]]);
});

test('a compacted session\'s successor carries the ref; each turn counts once, a retried report of the old one too', () => {
  const s = setup();
  const refs = createSessionProjectRefs({ db: s.db, selfRelayId: SELF });
  s.session('conv-first', ref());
  s.turn('conv-first', 'turn-1', composer(100));
  s.session('conv-next', null);
  assert.equal(refs.carryToCompacted('conv-first', 'conv-next'), true);
  s.turn('conv-next', 'turn-2', composer(50));
  assert.deepEqual(s.filed().map((row) => [row.turn_id, row.slice_id]), [['turn-1', 'slc_parser'], ['turn-2', 'slc_parser']]);
  s.turn('conv-first', 'turn-1', composer(100));
  const out = s.summary();
  assert.deepEqual([out.totals.turns, out.totals.inputTokens], [2, 150]);
});

test('archived and deleted sessions keep their usage; another home\'s project is not counted here', () => {
  const s = setup();
  s.session('conv-archived', ref(), { status: 'archived' });
  s.session('conv-deleted', ref());
  s.session('conv-foreign', ref({ homeRelayId: OTHER }));
  s.turn('conv-archived', 'turn-1', composer(10));
  s.turn('conv-deleted', 'turn-2', composer(20));
  s.turn('conv-foreign', 'turn-3', composer(40));
  s.db.prepare(`DELETE FROM turn_token_usage WHERE conversation_id = 'conv-deleted'`).run();
  s.db.prepare(`DELETE FROM conversations WHERE id = 'conv-deleted'`).run();
  assert.deepEqual([s.summary().totals.turns, s.summary().totals.inputTokens], [2, 30]);
  // What this relay answers that home holds only that home's turns.
  assert.deepEqual(s.usage.peerAnswer({ homeRelayId: OTHER, projectId: 'prj_walnut' }).rows.map((row) => row.inputTokens), [40]);
});

test('the paired relays\' parts add to the sums; this relay\'s share and theirs as totals', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.turn('conv-parser', 'turn-1', composer(100));
  const peer = cleanUsage({
    since: '2026-11-03',
    rows: [
      { sliceId: 'slc_parser', week: '2026-12-02', provider: 'deepseek', billing: '', inputTokens: 50, costUsd: 0.25 },
      { sliceId: null, week: '2026-11-04', provider: 'claude', billing: '', inputTokens: 5, costUsd: 1 },
    ],
    sliceTurns: [{ slices: ['slc_parser'], turns: 2 }, { slices: [null], turns: 1 }],
    weekTurns: [{ week: '2026-11-30', turns: 2 }, { week: '2026-11-02', turns: 1 }],
  });
  // A turn ran on one relay only: the parts' distinct counts add up.
  const out = s.usage.summary(VIEW, [s.local(), peer]);
  assert.deepEqual([out.totals.turns, out.totals.inputTokens, out.totals.costUsd, out.totals.estimateUsd], [4, 155, 0.25, 1]);
  assert.deepEqual(out.slices.map((row) => [row.key, row.turns]), [['parser', 3]]);
  assert.equal(out.noSlice.turns, 1);
  assert.equal(out.since, '2026-11-03');
  assert.deepEqual(out.weeks.map((row) => row.week), ['2026-11-30', '2026-11-23', '2026-11-16', '2026-11-09', '2026-11-02']);
  assert.deepEqual(out.weeks[0], { week: '2026-11-30', turns: 3, inputTokens: 150, outputTokens: null, cacheTokens: null, costUsd: 0.25, estimateUsd: null, noCostTurns: 1, costIncomplete: false });
  const share = s.usage.partTotals(peer);
  assert.deepEqual([share.since, share.turns, share.inputTokens], ['2026-11-03', 3, 55]);
});

// ─── A paired relay's answer ────────────────────────────────────────────────

test('a paired relay\'s usage passes only its listed fields; a junk row goes, a day reads as its Monday', () => {
  assert.equal(cleanUsage(null), null);
  assert.equal(cleanUsage({ rows: 'many' }), null);
  const out = cleanUsage({
    since: '2026-11-03',
    secret: 'x',
    rows: [
      { sliceId: 'slc_parser', week: '2026-12-03', provider: 'Claude', billing: '', turns: 2, inputTokens: 10, note: 'kept out', costUsd: -1 },
      { sliceId: 'slc_parser', week: 'last week', provider: 'claude', turns: 1 },
      { sliceId: '', week: null, provider: 'claude', turns: 1 },
      { sliceId: null, week: null, provider: 'not a provider!', turns: 1 },
      { sliceId: null, week: null, provider: 'cursor', billing: 'NOT VALID!', turns: 1 },
      'row',
    ],
    sliceTurns: [
      { slices: ['slc_parser', null, 'slc_parser'], noCost: [null, 'slc_other'], turns: 2, note: 'kept out' },
      { slices: [], turns: 1 },
      { slices: [''], turns: 1 },
      { slices: ['slc_parser'], turns: 0 },
      { slices: 'slc_parser', turns: 1 },
    ],
    weekTurns: [
      { week: '2026-12-03', turns: 2, noCostTurns: 5 },
      { week: '2026-11-30', turns: 9 },
      { week: 'last week', turns: 1 },
    ],
  });
  assert.deepEqual(out, {
    since: '2026-11-03',
    rows: [{ sliceId: 'slc_parser', week: '2026-11-30', provider: 'claude', billing: '', inputTokens: 10, outputTokens: null, cacheTokens: null, costUsd: null, costIncomplete: false }],
    sliceTurns: [{ slices: ['slc_parser', null], noCost: [null], turns: 2 }],
    // One count per week; never more turns without a cost than turns.
    weekTurns: [{ week: '2026-11-30', turns: 2, noCostTurns: 2 }],
  });
  const many = cleanUsage({ rows: Array.from({ length: PROJECT_USAGE_ROWS_MAX + 5 }, () => ({ sliceId: null, week: null, provider: 'cursor', turns: 1 })) });
  assert.equal(many.rows.length, PROJECT_USAGE_ROWS_MAX);
});

test('past the row cap the oldest slice weeks fold into one row per slice; rows without a slice never fold; the totals stay whole', () => {
  const rows = [];
  for (let week = 0; week < 6; week += 1) {
    const day = new Date(Date.UTC(2026, 9, 5 + week * 7)).toISOString().slice(0, 10);
    for (const sliceId of ['slc_a', 'slc_b']) rows.push({ sliceId, week: day, provider: 'cursor', billing: '', inputTokens: 10, outputTokens: null, cacheTokens: null, costUsd: null, costIncomplete: false });
    rows.push({ sliceId: null, week: day, provider: 'cursor', billing: '', inputTokens: 1, outputTokens: null, cacheTokens: null, costUsd: null, costIncomplete: false });
  }
  const sum = (list) => list.reduce((n, row) => n + row.inputTokens, 0);
  const out = foldUsageRows(rows, 12);
  assert.ok(out.rows.length <= 12);
  assert.equal(out.truncated, undefined);
  assert.equal(sum(out.rows), sum(rows));
  assert.equal(out.rows.filter((row) => row.sliceId === null).length, 6);
  assert.ok(out.rows.some((row) => row.sliceId === 'slc_a' && row.week === null));
  assert.deepEqual(foldUsageRows(rows, 100), { rows });
  // Too many rows without a slice alone: the newest stay and the answer says so.
  const cut = foldUsageRows(rows, 4);
  assert.equal(cut.truncated, true);
  assert.equal(cut.rows.length, 4);
  assert.deepEqual(cut.rows.filter((row) => row.sliceId === null).map((row) => row.week), ['2026-11-09', '2026-11-02']);
});

test('a paired relay\'s last answer is kept across a restart, and stays, marked unpaired, when that relay is no longer paired', () => {
  const s = setup();
  const answer = { since: '2026-11-03', rows: [{ sliceId: 'slc_parser', week: '2026-11-30', provider: 'cursor', billing: '', inputTokens: 9 }], sliceTurns: [{ slices: ['slc_parser'], turns: 2 }] };
  assert.equal(s.usage.keepPeer('prj_walnut', 'relay-b', answer, Date.parse(AT)), true);
  assert.equal(s.usage.keepPeer('prj_walnut', 'relay-c', { junk: true }), false);
  const again = createProjectUsage({ db: s.db, now: () => s.clock.ms, logger: quiet });
  const kept = again.keptPeers('prj_walnut');
  assert.deepEqual(kept.map((entry) => [entry.relayId, entry.at, entry.usage.rows[0].inputTokens]), [['relay-b', AT, 9]]);
  // A later answer replaces it.
  again.keepPeer('prj_walnut', 'relay-b', { ...answer, rows: [{ ...answer.rows[0], inputTokens: 12 }] });
  assert.equal(again.keptPeers('prj_walnut')[0].usage.rows[0].inputTokens, 12);
  // The same answer once more changes nothing but its time.
  const before = again.keptPeers('prj_walnut');
  again.keepPeer('prj_walnut', 'relay-b', { ...answer, rows: [{ ...answer.rows[0], inputTokens: 12 }] }, Date.parse(AT));
  assert.deepEqual(again.keptPeers('prj_walnut').map((entry) => entry.usage), before.map((entry) => entry.usage));
  assert.equal(again.keptPeers('prj_walnut').length, 1);
  // No longer paired: the answer stays, marked; marking twice changes nothing.
  assert.equal(again.markPeers('prj_walnut', ['relay-x']), 1);
  assert.equal(again.markPeers('prj_walnut', ['relay-x']), 0);
  const [left] = again.keptPeers('prj_walnut');
  assert.deepEqual([left.relayId, left.at, left.unpaired, left.unpairedAt, left.usage.rows[0].inputTokens], ['relay-b', AT, true, new Date(s.clock.ms).toISOString(), 12]);
  // Paired again: the mark goes; so it does with that relay's next answer.
  assert.equal(again.markPeers('prj_walnut', ['relay-b']), 1);
  assert.equal(again.keptPeers('prj_walnut')[0].unpaired, undefined);
  again.markPeers('prj_walnut', []);
  again.keepPeer('prj_walnut', 'relay-b', answer, Date.parse(AT));
  assert.deepEqual(Object.keys(again.keptPeers('prj_walnut')[0]), ['relayId', 'at', 'usage']);
  // A project that moved away takes the answers with it.
  assert.equal(again.dropPeers('prj_walnut'), 1);
  assert.deepEqual(again.keptPeers('prj_walnut'), []);
});

test('read_project\'s usage: this relay\'s turns and the kept answers, at most two weeks, each other relay by its answer\'s time alone, no relay named; a milestone narrows it', () => {
  const s = setup();
  s.session('conv-parser', ref());
  s.session('conv-docs', ref({ sliceId: 'slc_docs' }));
  s.turn('conv-parser', 'turn-1', composer(100));
  s.turn('conv-docs', 'turn-2', composer(5));
  s.usage.keepPeer('prj_walnut', 'relay-b', {
    since: '2026-12-01',
    rows: [{ sliceId: 'slc_docs', week: '2026-11-30', provider: 'cursor', billing: '', inputTokens: 1 }],
    sliceTurns: [{ slices: ['slc_docs'], turns: 1 }],
    weekTurns: [{ week: '2026-11-30', turns: 1 }],
  }, Date.parse(AT));
  const out = s.usage.forRead({ view: VIEW, homeRelayId: SELF });
  // Counting began on Tuesday 1 December: last week is not known.
  assert.deepEqual(out.weeks.map((row) => [row.week, row.from, row.turns]), [['2026-11-30', '2026-12-01', 3]]);
  assert.deepEqual(out.paired, { count: 1, asOf: AT, peers: [{ asOf: AT }] });
  // No relay is named: an agent or a paired relay that reads the project does not learn the other pairings.
  assert.equal(JSON.stringify(out).includes('relay-b'), false);
  assert.deepEqual([out.totals.turns, out.totals.inputTokens], [3, 106]);
  const narrowed = s.usage.forRead({ view: VIEW, homeRelayId: SELF, milestone: 'mil_beds' });
  assert.deepEqual(narrowed.slices.map((row) => row.key), ['docs']);
  assert.deepEqual(narrowed.milestones.map((row) => row.key), ['m2']);
  assert.equal(narrowed.totals.turns, 3);
  // A relay no longer paired: its kept answer stays in the totals, marked on the read too, not only when a page asks.
  assert.deepEqual(s.usage.forRead({ view: VIEW, homeRelayId: SELF, pairedRelayIds: ['relay-b'] }).paired.count, 1);
  const unpaired = s.usage.forRead({ view: VIEW, homeRelayId: SELF, pairedRelayIds: [] });
  assert.deepEqual([unpaired.paired, unpaired.totals.turns], [{ count: 1, asOf: AT, peers: [{ asOf: AT, unpaired: true }] }, 3]);
  assert.equal(JSON.stringify(unpaired).includes('relay-b'), false);
  assert.deepEqual(s.usage.keptPeers('prj_walnut').map((entry) => [entry.relayId, entry.unpaired]), [['relay-b', true]]);
  // Without 0050 there is no usage, and the read does not fail.
  s.db.exec(`DROP TABLE project_usage_peers`);
  assert.equal(createProjectUsage({ db: s.db, logger: quiet }).forRead({ view: VIEW, homeRelayId: SELF }), null);
});

test('a pipeline step\'s turn books under the link its prompt was queued with, also when the session moved since; a filed turn stays where it was filed', () => {
  const s = setup();
  s.session('conv-step', ref());
  // The first step's prompt was queued under the parser slice; the next step moved the session to the lexer.
  stepTurnLinks(s.db).note('conv-step', 'turn-1', ref());
  s.move('conv-step', ref({ sliceId: 'slc_lexer' }));
  stepTurnLinks(s.db).note('conv-step', 'turn-2', ref({ sliceId: 'slc_lexer' }));
  s.turn('conv-step', 'turn-1', composer(100));
  s.turn('conv-step', 'turn-2', composer(5));
  assert.deepEqual(s.filed().map((row) => [row.turn_id, row.slice_id, row.input_tokens]), [['turn-1', 'slc_parser', 100], ['turn-2', 'slc_lexer', 5]]);
  // A later report of turn 1, after the session and its kept link moved again: its row only grows.
  s.move('conv-step', ref({ sliceId: 'slc_docs' }));
  stepTurnLinks(s.db).note('conv-step', 'turn-1', ref({ sliceId: 'slc_docs' }));
  s.turn('conv-step', 'turn-1', composer(120));
  assert.deepEqual(s.filed().map((row) => [row.turn_id, row.slice_id, row.input_tokens]), [['turn-1', 'slc_parser', 120], ['turn-2', 'slc_lexer', 5]]);
  // A link kept for another session's turn is not this one's; a turn with none books under the session's link.
  s.session('conv-other', ref({ sliceId: 'slc_docs' }));
  stepTurnLinks(s.db).note('conv-step', 'turn-9', ref({ sliceId: 'slc_lexer' }));
  s.turn('conv-other', 'turn-9', composer(1));
  s.turn('conv-other', 'turn-10', composer(2));
  assert.deepEqual(s.filed().filter((row) => row.turn_id.startsWith('turn-9') || row.turn_id === 'turn-10').map((row) => [row.turn_id, row.slice_id]), [['turn-10', 'slc_docs'], ['turn-9', 'slc_docs']]);
});

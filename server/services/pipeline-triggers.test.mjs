import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { createRelayScheduleService } from './relay-schedule-service.mjs';
import { createRelayEventObservers } from './relay-event-observers.mjs';
import { PIPELINE_TRIGGER_LIMITS, createPipelineTriggers, mapTriggerInputs, scheduleEntryKey, valueAtPath } from './pipeline-triggers.mjs';
import { RELAY_SCHEDULE_LIMITS } from '../../shared/relay-schedules.mjs';
import { TRIGGER_LIMITS } from '../../shared/pipeline-properties.mjs';

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const lines = (...parts) => parts.join('\n');
const pipelineText = (key, { triggers = [], run = null } = {}) => lines(
  '---',
  `pipeline: ${key}`,
  'version: 1',
  ...(run ? [`run: ${run}`] : []),
  ...(triggers.length ? ['triggers:', ...triggers.map((entry) => `  - ${entry}`)] : []),
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: x, type: text }]',
  '---',
  '',
);

function setup({ start = Date.parse('2026-12-18T08:00:00.000Z') } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = start;
  const due = [];
  const schedules = createRelayScheduleService({
    db,
    stmts: {},
    now: () => clock,
    setTimer: (fn, ms) => {
      const entry = { fn, at: clock + ms, done: false };
      due.push(entry);
      return entry;
    },
    clearTimer: (entry) => { if (entry) entry.done = true; },
    logger: QUIET,
  });
  let observer = null;
  const relayEvents = { observeEvents: (fn) => { observer = fn; } };
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', relayEvents, schedules: () => schedules, later: (fn) => fn(), logger: QUIET });
  const started = [];
  parts.engine().registerHandler('agent', { start(ctx) { started.push(ctx); } });
  const h = {
    db,
    parts,
    schedules,
    started,
    service: parts.service(),
    engine: parts.engine(),
    triggers: parts.triggers(),
    emit: (event) => observer?.(event),
    clock: () => clock,
    tick: async (ms) => {
      clock += ms;
      for (const entry of due) {
        if (!entry.done && entry.at <= clock) {
          entry.done = true;
          entry.fn();
        }
      }
      await h.engine.idle();
    },
    create: (key, options) => parts.service().create(OWNER, { text: pipelineText(key, options), state: 'active' }),
    update: (key, options, extra = {}) => {
      const view = parts.service().read(key);
      return parts.service().update(OWNER, key, { text: pipelineText(key, options), version: view.version, ...extra });
    },
    runs: (key) => h.db.prepare('SELECT r.* FROM pipeline_runs r JOIN pipelines p ON p.id = r.pipeline_id WHERE p.key = ? ORDER BY r.seq').all(key),
    live: (key) => schedules.listPipeline(parts.service().read(key, { deleted: true }).id).filter((row) => !row.endedAt),
  };
  schedules.start();
  return h;
}

test('paths and maps: dotted paths, map onto inputs, the fallback without map', () => {
  assert.equal(valueAtPath({ body: { a: { b: [1, 2] } } }, 'body.a.b.1'), 2);
  assert.equal(valueAtPath({ body: {} }, 'body.__proto__'), undefined);
  assert.deepEqual(mapTriggerInputs({ map: { id: 'body.ref', gone: 'body.none' }, root: { body: { ref: 'r1' } } }), { id: 'r1' });
  assert.deepEqual(mapTriggerInputs({ fallback: { id: 1, other: 2 }, strict: true }), { id: 1, other: 2 });
  assert.deepEqual(mapTriggerInputs({ fallback: { id: 1, other: 2 }, inputNames: ['id'] }), { id: 1 });
  assert.equal(scheduleEntryKey({ name: 'nightly' }), 'nightly');
  assert.equal(scheduleEntryKey({ every_minutes: 5 }), scheduleEntryKey({ every_minutes: 5 }));
  assert.notEqual(scheduleEntryKey({ every_minutes: 5 }), scheduleEntryKey({ every_minutes: 6 }));
});

test('manual: the owner\'s Run starts with autostart off; run_pipeline (agent) waits for a manual Start', async () => {
  const h = setup();
  h.create('demo', { run: '{ autostart: false }' });
  const owner = h.triggers.run({ pipeline: 'demo', inputs: { id: 'one' }, kind: 'manual', actor: OWNER });
  assert.equal(owner.ok, true);
  assert.equal(owner.run.state, 'running');
  await h.engine.idle();
  h.started[0].complete({ x: 'done' });
  await h.engine.idle();
  const agent = h.triggers.run({ pipeline: 'demo', inputs: { id: 'two' }, kind: 'agent', actor: { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-agent' } });
  assert.equal(agent.run.state, 'queued');
  assert.equal(h.engine.readRun(agent.run.id).run.manualStart, true);
  assert.throws(() => h.triggers.start('other', agent.run.id), /no such run/);
  const started = h.triggers.start('demo', agent.run.id);
  assert.equal(started.state, 'running');
  // A failing port check is a skipped row with its problems.
  const bad = h.triggers.run({ pipeline: 'demo', inputs: {}, kind: 'manual' });
  assert.deepEqual({ ok: bad.ok, state: bad.run.state, code: bad.code }, { ok: false, state: 'skipped', code: 'input_check' });
});

test('an agent inside a run passes its chain on (run_pipeline from a step session)', async () => {
  const h = setup();
  h.create('outer');
  h.create('inner');
  const outer = h.triggers.run({ pipeline: 'outer', inputs: { id: 'o' } });
  await h.engine.idle();
  h.started[0].setSession({ conversationId: 'conv-step', relay: 'relay-a', executor: {} });
  await h.engine.idle();
  const inner = h.triggers.run({ pipeline: 'inner', inputs: { id: 'i' }, kind: 'agent', actor: { kind: 'agent', conversationId: 'conv-step' } });
  assert.deepEqual(h.engine.readRun(inner.run.id).run.trigger.chain, [h.service.read('outer').id]);
  assert.ok(outer.ok);
});

test('schedules follow the text: at most the entries, kept when unchanged and while paused, ended on change and delete', async () => {
  const h = setup();
  h.create('timed', { triggers: ['{ schedule: { name: hourly, every_minutes: 60, inputs: { id: h } } }', '{ schedule: { every_minutes: 30, inputs: { id: t } } }'] });
  const first = h.live('timed');
  assert.equal(first.length, 2);
  assert.deepEqual(first.map((row) => row.key).sort(), ['h:' + scheduleEntryKey({ every_minutes: 30, inputs: { id: 't' } }).slice(2), 'hourly'].sort());
  // A save that keeps the entries keeps the rows (and their grid).
  h.update('timed', { triggers: ['{ schedule: { name: hourly, every_minutes: 60, inputs: { id: h } } }', '{ schedule: { every_minutes: 30, inputs: { id: t } } }'] }, { note: 'same' });
  assert.deepEqual(h.live('timed').map((row) => row.id).sort(), first.map((row) => row.id).sort());
  // A changed entry gets a new row; a removed one ends.
  h.update('timed', { triggers: ['{ schedule: { name: hourly, every_minutes: 120, inputs: { id: h } } }'] });
  const changed = h.live('timed');
  assert.equal(changed.length, 1);
  assert.equal(changed[0].everyMinutes, 120);
  assert.ok(!first.some((row) => row.id === changed[0].id));
  // Paused: the same row stays (a due slot records a skip); unpaused: still that row.
  h.update('timed', { triggers: ['{ schedule: { name: hourly, every_minutes: 120, inputs: { id: h } } }'], run: '{ paused: true }' });
  assert.deepEqual(h.live('timed').map((row) => row.id), [changed[0].id]);
  h.update('timed', { triggers: ['{ schedule: { name: hourly, every_minutes: 120, inputs: { id: h } } }'] });
  assert.deepEqual(h.live('timed').map((row) => row.id), [changed[0].id]);
  // Deleted: none, and a sync is idempotent.
  h.service.remove(OWNER, 'timed', { version: h.service.read('timed').version });
  assert.deepEqual(h.live('timed'), []);
  h.triggers.syncAll();
  assert.deepEqual(h.live('timed'), []);
  // A conversation's schedule list does not show pipeline rows.
  assert.deepEqual(h.schedules.listActive(), []);
});

test('a schedule fires a run per slot; a repeat waits while the run before is still queued', async () => {
  const h = setup();
  h.create('every', { triggers: ['{ schedule: { name: tick, every_minutes: 5, inputs: { id: s } } }'] });
  await h.tick(5 * 60_000);
  let runs = h.runs('every');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].state, 'running');
  assert.deepEqual(JSON.parse(runs[0].trigger_json).kind, 'schedule');
  // The run holds the one slot (parallel 1): the next firing queues a run.
  await h.tick(5 * 60_000);
  runs = h.runs('every');
  assert.equal(runs.length, 2);
  assert.equal(runs[1].state, 'queued');
  // While that one still waits, the next slot is skipped, not piled up.
  await h.tick(5 * 60_000);
  assert.equal(h.runs('every').length, 2);
  assert.equal(h.live('every')[0].skippedCount, 1);
});

test('a reboot with a missed slot: the slot fires once, the grid goes on; a paused pipeline\'s missed slot is one skipped row', async () => {
  const h = setup();
  h.create('nightly', { triggers: ['{ schedule: { name: n, every_minutes: 60, inputs: { id: n } } }'] });
  h.create('held', { triggers: ['{ schedule: { name: n, every_minutes: 60, inputs: { id: n } } }'] });
  h.schedules.stop();
  // Down for three hours; meanwhile `held` was paused in the database (no sync ran).
  h.db.prepare("UPDATE pipelines SET paused = 1 WHERE key = 'held'").run();
  let clock = h.clock() + 3 * 60 * 60_000 + 60_000;
  const due = [];
  const schedules = createRelayScheduleService({
    db: h.db, stmts: {}, now: () => clock,
    setTimer: (fn, ms) => { const entry = { fn, at: clock + ms }; due.push(entry); return entry; },
    clearTimer: (entry) => { if (entry) entry.done = true; },
    logger: QUIET,
  });
  const parts = createPipelineParts({ db: h.db, selfRelayId: () => 'relay-a', schedules: () => schedules, later: (fn) => fn(), logger: QUIET });
  parts.engine().registerHandler('agent', { start() {} });
  // The boot order: timers armed, then recover (which syncs), then the timers fire.
  schedules.start();
  parts.recover();
  for (const entry of due.splice(0)) if (!entry.done && entry.at <= clock) entry.fn();
  await parts.engine().idle();
  const nightly = h.runs('nightly');
  assert.equal(nightly.length, 1, 'three missed slots fire once');
  const row = schedules.listPipeline(parts.service().read('nightly').id)[0];
  assert.ok(Date.parse(row.nextFireAt) > clock);
  assert.equal((Date.parse(row.nextFireAt) - Date.parse(row.createdAt)) % (60 * 60_000), 0, 'it keeps its grid');
  const held = h.runs('held');
  assert.deepEqual(held.map((one) => [one.state, JSON.parse(one.error_json).code]), [['skipped', 'paused']]);
  assert.equal(JSON.parse(held[0].trigger_json).kind, 'schedule');
  assert.equal(schedules.listPipeline(parts.service().read('held').id).filter((one) => !one.endedAt).length, 1, 'the row stays while paused');
  // A second firing of the same slot (a crash between run and mark) starts no second run.
  const answer = parts.triggers().fireSchedule({ scheduleId: row.id, pipelineId: row.pipelineId, inputs: { id: 'n' }, dueAt: '2026-12-18T09:00:00.000Z' });
  const again = parts.triggers().fireSchedule({ scheduleId: row.id, pipelineId: row.pipelineId, inputs: { id: 'n' }, dueAt: '2026-12-18T09:00:00.000Z' });
  assert.equal(again.runId, answer.runId);
});

test('paused: a due slot is one skipped row per entry and pause, later slots are counted, an edit gives at most one more row, a once schedule ends, resume starts nothing back', async () => {
  const h = setup();
  const triggers = ['{ schedule: { name: tick, every_minutes: 5, inputs: { id: s } } }', "{ schedule: { name: one, at: '2026-12-18T08:12:00Z', inputs: { id: o } } }"];
  h.create('timed', { triggers, run: '{ paused: true }' });
  assert.equal(h.live('timed').length, 2, 'the rows are kept while paused');
  const rows = () => h.runs('timed').map((row) => [row.state, JSON.parse(row.trigger_json).name, row.error_json ? JSON.parse(row.error_json).code : null]);
  const counted = (key) => h.triggers.ignoredCounts('timed')[`${key}#paused`]?.count || 0;
  await h.tick(5 * 60_000); // 08:05: tick's first slot of the pause
  assert.deepEqual(rows(), [['skipped', 'tick', 'paused']]);
  assert.equal(counted('tick'), 0);
  await h.tick(5 * 60_000); // 08:10: counted, no row
  assert.equal(h.runs('timed').length, 1);
  assert.equal(counted('tick'), 1);
  await h.tick(5 * 60_000); // 08:15: the once slot (08:12) records its skip and ends; tick counted
  assert.deepEqual(rows(), [['skipped', 'tick', 'paused'], ['skipped', 'one', 'paused']]);
  assert.equal(counted('tick'), 2);
  assert.deepEqual(h.live('timed').map((row) => row.key), ['tick'], 'the once row ended');
  // A re-delivery of a slot already recorded adds no row either.
  const tickRow = h.live('timed')[0];
  h.triggers.fireSchedule({ scheduleId: tickRow.id, pipelineId: tickRow.pipelineId, inputs: { id: 's' }, title: 'tick', dueAt: '2026-12-18T08:15:00.000Z' });
  assert.equal(h.runs('timed').length, 2);
  assert.equal(counted('tick'), 3);
  // An edit while paused: at most one more row per entry (the once entry is done).
  h.update('timed', { triggers, run: '{ paused: true, queue_cap: 5 }' });
  await h.tick(5 * 60_000); // 08:20
  await h.tick(5 * 60_000); // 08:25
  assert.deepEqual(rows().map((row) => row[1]), ['tick', 'one', 'tick']);
  assert.ok(h.runs('timed').every((row) => row.state === 'skipped'));
  // Resume: nothing for the slots passed; the next slot runs.
  h.update('timed', { triggers });
  await h.engine.idle();
  assert.equal(h.runs('timed').length, 3, 'resume starts nothing retroactively');
  await h.tick(5 * 60_000); // 08:30
  assert.deepEqual(h.runs('timed').map((row) => row.state), ['skipped', 'skipped', 'skipped', 'running']);
  // A second pause is a new pause: one more row at its first slot.
  h.update('timed', { triggers, run: '{ paused: true }' });
  await h.tick(5 * 60_000); // 08:35
  await h.tick(5 * 60_000); // 08:40
  assert.deepEqual(h.runs('timed').map((row) => row.state), ['skipped', 'skipped', 'skipped', 'running', 'skipped']);
  // Counted: 08:10, 08:15, the re-delivery, 08:25, 08:40.
  assert.equal(counted('tick'), 5);
  assert.equal(counted('one'), 0);
});

test('webhooks: the secret, the same 401 for every failure, the rate, 422 on a port failure, 409 on a skip, 200 on a re-delivery', async () => {
  const h = setup();
  h.create('hooked', { triggers: ['{ webhook: { hook: inbox, map: { id: body.ref.id } } }'] });
  h.create('plain', { triggers: ['{ webhook: { hook: raw } }'] });
  const made = h.triggers.createHook('hooked', 'inbox');
  assert.match(made.hook.id, /^hk_/);
  assert.ok(made.secret.length >= 40);
  assert.equal(h.db.prepare('SELECT secret_sha256 FROM pipeline_hooks WHERE id = ?').get(made.hook.id).secret_sha256.length, 64);
  assert.ok(!JSON.stringify(h.triggers.listHooks('hooked')).includes(made.secret), 'a secret is never listed');
  const call = (extra = {}) => h.triggers.acceptHook({ hookId: made.hook.id, secret: made.secret, body: Buffer.from(JSON.stringify({ ref: { id: 'r1' } })), clientKey: '203.0.113.5', ...extra });

  const ok = call();
  assert.equal(ok.status, 202);
  assert.equal(ok.json.run.state, 'running');
  assert.deepEqual(h.engine.readRun(ok.json.run.id).run.inputs, { id: 'r1' });
  assert.equal(h.engine.readRun(ok.json.run.id).run.trigger.kind, 'webhook');

  // Every failure of the fence is the same bodiless 401.
  const otherHook = h.triggers.createHook('plain', 'raw');
  const unnamed = h.triggers.createHook('plain', 'spare');
  for (const failure of [
    { secret: 'wrong' },
    { secret: '' },
    { secret: undefined },
    { hookId: 'hk_nothere' },
    { hookId: 'nothk' },
    { secret: otherHook.secret },
    { hookId: unnamed.hook.id, secret: unnamed.secret },
  ]) {
    assert.deepEqual(call(failure), { status: 401 }, JSON.stringify(Object.keys(failure)));
  }
  // Rotation ends the old secret.
  const rotated = h.triggers.rotateHook('hooked', made.hook.id);
  assert.deepEqual(call(), { status: 401 });
  const fresh = (extra = {}) => call({ secret: rotated.secret, ...extra });
  const queued = fresh();
  assert.deepEqual({ status: queued.status, state: queued.json.run.state }, { status: 202, state: 'queued' });
  // Not JSON, or a port failure: 422 with the problem.
  assert.equal(fresh({ body: Buffer.from('{nope') }).status, 422);
  const ports = fresh({ body: Buffer.from(JSON.stringify({ ref: {} })) });
  assert.equal(ports.status, 422);
  assert.deepEqual(ports.json.problems.map((problem) => problem.code), ['input_missing']);
  // A re-delivery answers the run it made.
  const plainHook = h.triggers.acceptHook({ hookId: otherHook.hook.id, secret: otherHook.secret, body: Buffer.from('{"id":"p"}'), delivery: 'd-1' });
  assert.equal(plainHook.status, 202);
  const replay = h.triggers.acceptHook({ hookId: otherHook.hook.id, secret: otherHook.secret, body: Buffer.from('{"id":"p"}'), delivery: 'd-1' });
  assert.deepEqual({ status: replay.status, duplicate: replay.json.duplicate, run: replay.json.run.id }, { status: 200, duplicate: true, run: plainHook.json.run.id });
  // A skip (paused): 409 with the reason, and the skipped row exists.
  h.update('hooked', { triggers: ['{ webhook: { hook: inbox, map: { id: body.ref.id } } }'], run: '{ paused: true }' });
  const paused = fresh();
  assert.deepEqual({ status: paused.status, reason: paused.json.reason, state: paused.json.run.state }, { status: 409, reason: 'paused', state: 'skipped' });
  // A deleted hook: 401.
  h.triggers.deleteHook('plain', otherHook.hook.id);
  assert.deepEqual(h.triggers.acceptHook({ hookId: otherHook.hook.id, secret: otherHook.secret, body: Buffer.from('{}') }), { status: 401 });
});

test('webhooks: 30 calls a minute per hook (429 only with the right secret); wrong secrets past the budget stay the same 401', async () => {
  const h = setup();
  h.create('busy', { triggers: ['{ webhook: { hook: inbox } }'], run: '{ queue_cap: 100, parallel: 100 }' });
  const { hook, secret } = h.triggers.createHook('busy', 'inbox');
  const call = (extra = {}) => h.triggers.acceptHook({ hookId: hook.id, secret, body: Buffer.from('{"id":"x"}'), clientKey: '198.51.100.7', ...extra });
  for (let n = 0; n < PIPELINE_TRIGGER_LIMITS.hookCallsPerMinute; n += 1) assert.equal(call().status, 202);
  assert.deepEqual(call(), { status: 429 });
  // A wrong secret is never told about the rate.
  assert.deepEqual(call({ secret: 'wrong' }), { status: 401 });
  for (let n = 0; n < PIPELINE_TRIGGER_LIMITS.hookFailuresPerMinute + 5; n += 1) assert.deepEqual(call({ secret: `wrong-${n}` }), { status: 401 });
  assert.equal(h.triggers.hookBudgetSpent('198.51.100.7'), true);
  // Past the budget the right secret still goes through (here: to the rate's 429, not a 401).
  assert.equal(call().status, 429);
});

test('webhooks: wrong secrets are counted per hook on their own and always answer 401; they never take the right calls\' 30 a minute; the buckets are capped', async () => {
  const h = setup();
  h.create('busy', { triggers: ['{ webhook: { hook: inbox } }'], run: '{ queue_cap: 100, parallel: 100 }' });
  const { hook, secret } = h.triggers.createHook('busy', 'inbox');
  const call = (extra = {}) => h.triggers.acceptHook({ hookId: hook.id, secret, body: Buffer.from('{"id":"x"}'), clientKey: '198.51.100.9', ...extra });
  const limit = PIPELINE_TRIGGER_LIMITS.hookCallsPerMinute;
  for (let n = 0; n <= limit; n += 1) {
    assert.deepEqual(call({ secret: `wrong-${n}` }), { status: 401 }, `wrong call ${n + 1}`);
  }
  assert.equal(h.triggers.hookFailedCalls(hook.id), limit + 1, 'every failed call is counted for the hook');
  // Someone who knows the URL cannot block the hook: the right secret still starts a run.
  assert.equal(call().status, 202);
  // The right calls have their own 30: the 31st right call is the 429.
  for (let n = 1; n < limit; n += 1) assert.equal(call().status, 202, `right call ${n + 1}`);
  assert.deepEqual(call(), { status: 429 });
  // A wrong secret past that is still the same 401, and counted.
  assert.deepEqual(call({ secret: 'wrong-again' }), { status: 401 });
  assert.equal(h.triggers.hookFailedCalls(hook.id), limit + 2);
  // Another hook's count is its own.
  const other = h.triggers.createHook('busy', 'spare');
  assert.equal(h.triggers.hookFailedCalls(other.hook.id), 0);
  // Unknown ids from the path are counted too, in at most hookBuckets buckets; the least recent goes.
  const before = h.triggers.hookFailureBuckets();
  for (let n = 0; n < PIPELINE_TRIGGER_LIMITS.hookBuckets + 100; n += 1) {
    h.triggers.acceptHook({ hookId: `hk_unknown${n}`, secret: 'guess', body: null, clientKey: '198.51.100.10' });
  }
  assert.ok(h.triggers.hookFailureBuckets() > before);
  assert.equal(h.triggers.hookFailureBuckets(), PIPELINE_TRIGGER_LIMITS.hookBuckets);
  assert.equal(h.triggers.hookFailedCalls('hk_unknown0'), 0, 'the least recent went');
  assert.equal(h.triggers.hookFailedCalls(`hk_unknown${PIPELINE_TRIGGER_LIMITS.hookBuckets + 99}`), 1);
  // An overlong id is counted under its first 64 characters.
  const long = `hk_${'x'.repeat(500)}`;
  for (let n = 0; n < 3; n += 1) h.triggers.acceptHook({ hookId: long, secret: 'guess', body: null });
  assert.equal(h.triggers.hookFailedCalls(long.slice(0, 64)), 3);
});

// A triggers service on the same db with its own clock and log, for the log line.
function loggedTriggers(h) {
  let clock = h.clock();
  const logged = [];
  const triggers = createPipelineTriggers({
    db: h.db,
    engine: () => h.engine,
    pipelines: () => h.service,
    now: () => clock,
    logger: { warn: (line) => logged.push(line), log() {} },
  });
  const hookLines = () => logged.filter((line) => /failed calls in a minute on one hook/.test(line));
  return { triggers, logged, hookLines, tick: (ms) => { clock += ms; } };
}

test('webhooks: past 30 failed calls on one hook in a minute the relay writes one line, none at 30, with no hook id or secret in it', async () => {
  const h = setup();
  const { triggers, logged, hookLines, tick } = loggedTriggers(h);
  const hookId = 'hk_failedCallsLogTest01';
  const limit = PIPELINE_TRIGGER_LIMITS.hookCallsPerMinute;
  // Each from its own client, so the per-client note stays out of it.
  const fail = (n) => triggers.acceptHook({ hookId, secret: `wrong-${n}`, body: Buffer.from('{}'), clientKey: `198.51.100.${n % 200}` });
  for (let n = 0; n < limit; n += 1) assert.deepEqual(fail(n), { status: 401 });
  assert.equal(hookLines().length, 0, 'none at 30');
  for (let n = limit; n < 5 * limit; n += 1) assert.deepEqual(fail(n), { status: 401 });
  assert.equal(hookLines().length, 1, logged.join('\n'));
  assert.ok(!logged.some((line) => line.includes('hk_') || line.includes('wrong-')), 'no hook id or secret in any line');
  assert.equal(triggers.hookFailedCalls(hookId), 5 * limit);
  // The next window: again none at 30, one at 31.
  tick(60_000);
  for (let n = 0; n < limit; n += 1) fail(n);
  assert.equal(hookLines().length, 1);
  fail(limit);
  assert.equal(hookLines().length, 2);
});

test('webhooks: a right secret on a hook its pipeline no longer names is a failed call: 401, counted, and the 31st writes the same one line', async () => {
  const h = setup();
  h.create('dropped', { triggers: ['{ webhook: { hook: inbox } }'] });
  const { hook, secret } = h.triggers.createHook('dropped', 'inbox');
  // The text no longer names the hook; its row and secret stay.
  h.update('dropped', { triggers: [] });
  const { triggers, logged, hookLines } = loggedTriggers(h);
  const limit = PIPELINE_TRIGGER_LIMITS.hookCallsPerMinute;
  const call = (n) => triggers.acceptHook({ hookId: hook.id, secret, body: Buffer.from('{"id":"x"}'), clientKey: `198.51.100.${n % 200}` });
  for (let n = 0; n < limit; n += 1) assert.deepEqual(call(n), { status: 401 }, `call ${n + 1}`);
  assert.equal(triggers.hookFailedCalls(hook.id), limit);
  assert.equal(hookLines().length, 0, 'none at 30');
  assert.deepEqual(call(limit), { status: 401 });
  assert.equal(hookLines().length, 1, logged.join('\n'));
  for (let n = limit + 1; n < 3 * limit; n += 1) call(n);
  assert.equal(hookLines().length, 1, 'once per window');
  assert.ok(!logged.some((line) => line.includes(hook.id) || line.includes(secret)), 'no hook id or secret in any line');
  assert.equal(h.runs('dropped').length, 0);
});

test('webhooks: a hook id that exists cannot be told from one that does not (same answer, one hash compare each)', async () => {
  const h = setup();
  h.create('probe', { triggers: ['{ webhook: { hook: inbox } }'] });
  const { hook } = h.triggers.createHook('probe', 'inbox');
  const existing = h.triggers.acceptHook({ hookId: hook.id, secret: 'guess', body: Buffer.from('{}') });
  const missing = h.triggers.acceptHook({ hookId: 'hk_AAAAAAAAAAAAAAAA', secret: 'guess', body: Buffer.from('{}') });
  assert.deepEqual(existing, missing);
  // Timing: the median of many tries of each stays close (a coarse guard, not a benchmark).
  const time = (hookId) => {
    const samples = [];
    for (let n = 0; n < 200; n += 1) {
      const t0 = process.hrtime.bigint();
      h.triggers.acceptHook({ hookId, secret: 'guess', body: null });
      samples.push(Number(process.hrtime.bigint() - t0));
    }
    samples.sort((a, b) => a - b);
    return samples[100];
  };
  const a = time(hook.id);
  const b = time('hk_AAAAAAAAAAAAAAAA');
  assert.ok(Math.max(a, b) / Math.max(1, Math.min(a, b)) < 5, `medians ${a} ns and ${b} ns`);
});

test('events: a matching entry starts a run with its map; self-caused events drop without a row and are counted', async () => {
  const h = setup();
  h.create('watcher', { triggers: ['{ event: { name: done, type: turn_end, match: "shipped", map: { id: event.session.id } } }'] });
  h.emit({ type: 'turn_end', sessionId: 'conv-x', detail: { replyText: 'not yet' } });
  assert.equal(h.runs('watcher').length, 0);
  h.emit({ type: 'turn_end', sessionId: 'conv-x', detail: { replyText: 'it shipped' } });
  await h.engine.idle();
  const runs = h.runs('watcher');
  assert.equal(runs.length, 1);
  assert.deepEqual(JSON.parse(runs[0].inputs_json), { id: 'conv-x' });
  assert.equal(JSON.parse(runs[0].trigger_json).kind, 'event');
  // The run's own step session ends a turn: self-caused, no row, counted.
  h.started.at(-1).setSession({ conversationId: 'conv-own', relay: 'relay-a', executor: {} });
  await h.engine.idle();
  h.emit({ type: 'turn_end', sessionId: 'conv-own', detail: { replyText: 'shipped' } });
  h.emit({ type: 'turn_end', sessionId: 'conv-own', detail: { replyText: 'shipped' } });
  assert.equal(h.runs('watcher').length, 1);
  assert.deepEqual(h.triggers.ignoredCounts('watcher').done.count, 2);
  // Its own pipeline_changed is self-caused too.
  h.update('watcher', { triggers: ['{ event: { name: mine, type: pipeline_changed } }'] });
  const id = h.service.read('watcher').id;
  h.emit({ type: 'pipeline_changed', sessionId: '', detail: { pipelineId: id, pipelineKey: 'watcher', runId: runs[0].id, change: 'run_ended' } });
  assert.equal(h.triggers.ignoredCounts('watcher').mine.count, 1);
  // Counts survive a restart (they are rows).
  assert.equal(h.db.prepare('SELECT SUM(ignored_count) AS n FROM pipeline_trigger_counts').get().n, 3);
});

test('events: a loop through two pipelines gets a skipped row with the reason; a chain deeper than 3 too', async () => {
  const h = setup();
  // Mapped inputs, so pong's run is a real run (a skipped one would feed nothing).
  h.create('ping', { triggers: ['{ event: { type: pipeline_changed, pipeline: pong, map: { id: event.detail.runId } } }'] });
  h.create('pong', { triggers: ['{ event: { type: pipeline_changed, pipeline: ping, map: { id: event.detail.runId } } }'] });
  const ids = { ping: h.service.read('ping').id, pong: h.service.read('pong').id };
  const first = h.triggers.run({ pipeline: 'ping', inputs: { id: '1' } });
  // ping's run ends -> pong starts (chain [ping]).
  h.emit({ type: 'pipeline_changed', detail: { pipelineId: ids.ping, pipelineKey: 'ping', runId: first.run.id, change: 'run_ended' } });
  const pong = h.runs('pong');
  assert.equal(pong.length, 1);
  assert.deepEqual(JSON.parse(pong[0].trigger_json).chain, [ids.ping]);
  // pong's run ends -> ping is in the chain: a skipped row with the reason.
  h.emit({ type: 'pipeline_changed', detail: { pipelineId: ids.pong, pipelineKey: 'pong', runId: pong[0].id, change: 'run_ended' } });
  const ping = h.runs('ping');
  assert.equal(ping.length, 2);
  assert.equal(ping[1].state, 'skipped');
  assert.equal(JSON.parse(ping[1].error_json).code, 'trigger_loop');
});

test('events: the loop guard\'s own rows feed nothing; one manual run of two pipelines watching each other makes one skipped row', async () => {
  // Wired as server-runtime wires it: the engine's recordPipelineChanged
  // through the observers into observe, which runs after the recording.
  const db = new Database(':memory:');
  applySchema(db);
  const schedules = createRelayScheduleService({ db, stmts: {}, logger: QUIET, setTimer: () => null, clearTimer: () => {} });
  const observers = createRelayEventObservers();
  const queue = [];
  const wrapped = observers.pipeline({ recordPipelineChanged: () => 0 });
  const relayEvents = { observeEvents: observers.add, recordPipelineChanged: wrapped.recordPipelineChanged };
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', relayEvents, schedules: () => schedules, later: (fn) => queue.push(fn), logger: QUIET });
  parts.engine().registerHandler('agent', { start() {} });
  const service = parts.service();
  service.create(OWNER, { text: pipelineText('ping', { triggers: ['{ event: { type: pipeline_changed, pipeline: pong, map: { id: event.detail.runId } } }'] }), state: 'active' });
  service.create(OWNER, { text: pipelineText('pong', { triggers: ['{ event: { type: pipeline_changed, pipeline: ping, map: { id: event.detail.runId } } }'] }), state: 'active' });
  const manual = parts.triggers().run({ pipeline: 'ping', inputs: { id: '1' } });
  let rounds = 0;
  for (; rounds < 1000 && queue.length; rounds += 1) {
    queue.shift()();
    await parts.engine().idle();
  }
  assert.equal(queue.length, 0, 'the events settle');
  const rows = db.prepare(`SELECT p.key, r.id, r.state, r.trigger_json, json_extract(r.error_json, '$.code') AS code
    FROM pipeline_runs r JOIN pipelines p ON p.id = r.pipeline_id ORDER BY r.created_at, r.seq`).all();
  const skips = rows.filter((row) => row.code === 'trigger_loop' || row.code === 'trigger_chain');
  assert.equal(skips.length, 1, `one skipped row, not a burst: ${JSON.stringify(rows.map((row) => [row.key, row.state, row.code]))}`);
  assert.deepEqual([skips[0].key, skips[0].state], ['ping', 'skipped']);
  assert.equal(JSON.parse(skips[0].trigger_json).chainRoot, manual.run.id, 'the chain began with the manual run');
  // pong's runs all come from ping's manual run; none from the skipped row.
  const pong = rows.filter((row) => row.key === 'pong');
  assert.ok(pong.length >= 1);
  for (const row of pong) assert.equal(JSON.parse(row.trigger_json).chainRoot, manual.run.id);
  // The skipped row's own events were dropped and counted, like a self-caused event.
  assert.ok(parts.triggers().ignoredCounts('pong')['event#0'].count >= 1);
  // No rate drop was needed to stop it.
  assert.equal(parts.triggers().ignoredCounts('ping')['event#0#rate'], undefined);
  assert.equal(parts.triggers().ignoredCounts('pong')['event#0#rate'], undefined);
});

test('events: a watcher hears another pipeline\'s ordinary skip (paused); its pipeline_changed is not counted as self-caused', async () => {
  const h = setup();
  h.create('source', { run: '{ paused: true }' });
  h.create('watch', { triggers: ['{ event: { name: any, type: pipeline_changed, pipeline: source, map: { id: event.detail.runId } } }'] });
  const source = h.service.read('source').id;
  const skipped = h.engine.trigger({ pipeline: 'source', source: { kind: 'manual' }, inputs: { id: '1' } });
  assert.equal(skipped.state, 'skipped');
  const code = JSON.parse(h.runs('source')[0].error_json).code;
  assert.ok(!['trigger_loop', 'trigger_chain'].includes(code), `an ordinary skip: ${code}`);
  h.emit({ type: 'pipeline_changed', detail: { pipelineId: source, pipelineKey: 'source', runId: skipped.runId, change: 'run_skipped' } });
  await h.engine.idle();
  const runs = h.runs('watch');
  assert.equal(runs.length, 1);
  assert.deepEqual(JSON.parse(runs[0].inputs_json), { id: skipped.runId });
  assert.equal(h.triggers.ignoredCounts('watch').any, undefined);
});

test('events: the loop guard reads skipped rows only since the chain\'s root run', async () => {
  const h = setup();
  h.create('ping', { triggers: ['{ event: { type: pipeline_changed, pipeline: pong, map: { id: event.detail.runId } } }'] });
  h.create('pong', { triggers: ['{ event: { type: pipeline_changed, pipeline: ping, map: { id: event.detail.runId } } }'] });
  const ids = { ping: h.service.read('ping').id, pong: h.service.read('pong').id };
  const first = h.triggers.run({ pipeline: 'ping', inputs: { id: '1' } });
  h.emit({ type: 'pipeline_changed', detail: { pipelineId: ids.ping, pipelineKey: 'ping', runId: first.run.id, change: 'run_ended' } });
  const pong = h.runs('pong')[0];
  const pongEnded = { type: 'pipeline_changed', detail: { pipelineId: ids.pong, pipelineKey: 'pong', runId: pong.id, change: 'run_ended' } };
  h.emit(pongEnded);
  const skips = () => h.runs('ping').filter((row) => row.state === 'skipped');
  assert.equal(skips().length, 1);
  // The same chain again: the row is found, no second row.
  h.emit(pongEnded);
  assert.equal(skips().length, 1);
  // A row from before the chain's root is outside the bound: the guard does not read it.
  h.db.prepare('UPDATE pipeline_runs SET created_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', skips()[0].id);
  h.emit(pongEnded);
  assert.equal(skips().length, 2);
});

test('events: an event about the loop guard\'s skipped row, or a run that ended as a loop, starts nothing and is counted', async () => {
  const h = setup();
  h.create('source', { run: '{ paused: true }' });
  h.create('watch', { triggers: ['{ event: { name: any, type: pipeline_changed, pipeline: source, map: { id: event.detail.runId } } }'] });
  const source = h.service.read('source').id;
  const skipped = h.engine.trigger({ pipeline: 'source', source: { kind: 'event' }, inputs: { id: '1' }, skip: { code: 'trigger_chain', message: 'deep' } });
  assert.equal(skipped.state, 'skipped');
  h.emit({ type: 'pipeline_changed', detail: { pipelineId: source, pipelineKey: 'source', runId: skipped.runId, change: 'run_skipped' } });
  assert.equal(h.runs('watch').length, 0);
  assert.equal(h.triggers.ignoredCounts('watch').any.count, 1);
  // An ordinary run of the same pipeline still triggers.
  h.update('source', {});
  const ran = h.triggers.run({ pipeline: 'source', inputs: { id: '2' } });
  h.emit({ type: 'pipeline_changed', detail: { pipelineId: source, pipelineKey: 'source', runId: ran.run.id, change: 'run_started' } });
  assert.deepEqual(h.runs('watch').map((row) => row.state), ['running']);
});

test('events: a project change the pipeline\'s own step agent made does not trigger it again; another agent\'s does', async () => {
  const h = setup();
  h.create('mover', { triggers: ['{ event: { name: moved, type: project_changed, project: walnut, map: { id: event.detail.sliceKey } } }'] });
  const detail = { projectId: 'prj_1', projectKey: 'walnut', sliceId: 'slc_1', sliceKey: 'parser', change: 'slice_state', from: 'ready', to: 'in_progress', actor: 'home_agent' };
  h.emit({ type: 'project_changed', sessionId: '', detail });
  await h.engine.idle();
  assert.deepEqual(h.runs('mover').map((row) => row.state), ['running']);
  h.started.at(-1).setSession({ conversationId: 'conv-step', relay: 'relay-a', executor: {} });
  await h.engine.idle();
  // The step's agent moves the slice: its session comes as actorSessionId.
  h.emit({ type: 'project_changed', sessionId: '', actorSessionId: 'conv-step', detail: { ...detail, from: 'in_progress', to: 'implemented' } });
  assert.equal(h.runs('mover').length, 1, 'no second run');
  assert.equal(h.triggers.ignoredCounts('mover').moved.count, 1);
  // The session id is no input and no trigger field of any run.
  assert.equal(h.runs('mover').some((row) => row.trigger_json.includes('conv-step') || row.inputs_json.includes('conv-step')), false);
  // Another agent's move triggers as before.
  h.emit({ type: 'project_changed', sessionId: '', actorSessionId: 'conv-other', detail: { ...detail, from: 'implemented', to: 'verified' } });
  assert.equal(h.runs('mover').length, 2);
  assert.equal(h.runs('mover')[1].trigger_json.includes('conv-other'), false);
});

test('events: more than 30 a minute per entry drop and are counted; other relays\' types start nothing; a paused pipeline gets one skipped row, the rest counted', async () => {
  const h = setup();
  h.create('flood', { triggers: ['{ event: { name: any, type: task_failed } }'], run: '{ queue_cap: 1000, parallel: 1000 }' });
  h.create('quiet', { triggers: ['{ event: { type: task_failed } }'], run: '{ paused: true }' });
  for (let n = 0; n < PIPELINE_TRIGGER_LIMITS.eventsPerMinute + 3; n += 1) h.emit({ type: 'task_failed', sessionId: `conv-${n}`, detail: {} });
  assert.equal(h.runs('flood').length, PIPELINE_TRIGGER_LIMITS.eventsPerMinute);
  assert.equal(h.triggers.ignoredCounts('flood')['any#rate'].count, 3);
  // Paused: the rate stays in front (3 over it), the first of the rest is a
  // skipped row, the others are counted under the entry's `#paused` key.
  const quiet = h.runs('quiet');
  assert.deepEqual(quiet.map((one) => [one.state, JSON.parse(one.error_json).code]), [['skipped', 'paused']]);
  assert.equal(JSON.parse(quiet[0].trigger_json).kind, 'event');
  assert.equal(h.triggers.ignoredCounts('quiet')['event#0#rate'].count, 3);
  assert.equal(h.triggers.ignoredCounts('quiet')['event#0#paused'].count, PIPELINE_TRIGGER_LIMITS.eventsPerMinute - 1);
  h.emit({ type: 'heartbeat', sessionId: 'conv-1', detail: {} });
  assert.equal(h.runs('flood').length, PIPELINE_TRIGGER_LIMITS.eventsPerMinute);
});

test('events: the session filter matches that session and the one it was compacted into, no other', async () => {
  const h = setup();
  const at = new Date(h.clock()).toISOString();
  const seed = h.db.prepare("INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at, compacted_into) VALUES (?, ?, 'agent', ?, ?, ?)");
  seed.run('conv-old', 'old', at, at, 'conv-new');
  seed.run('conv-new', 'new', at, at, null);
  h.create('heard', { triggers: ['{ event: { name: mine, type: turn_end, session: conv-old, map: { id: event.detail.ref } } }'], run: '{ parallel: 10 }' });
  h.emit({ type: 'turn_end', sessionId: 'conv-other', detail: { ref: 'r0' } });
  assert.equal(h.runs('heard').length, 0, 'another session starts nothing');
  h.emit({ type: 'turn_end', sessionId: 'conv-new', detail: { ref: 'r1' } });
  h.emit({ type: 'turn_end', sessionId: 'conv-old', detail: { ref: 'r2' } });
  await h.engine.idle();
  assert.deepEqual(h.runs('heard').map((row) => JSON.parse(row.inputs_json).id), ['r1', 'r2']);
  assert.equal(h.triggers.ignoredCounts('heard').mine, undefined, 'a filtered-out event is not counted');
});

test('events: session_idle_stopped starts a run with mapped inputs; the project filter reads its projectId', async () => {
  const h = setup();
  h.create('idle', { triggers: ['{ event: { name: idle, type: session_idle_stopped, map: { id: event.detail.sessionId } } }'], run: '{ parallel: 10 }' });
  h.create('idle-in-project', { triggers: ['{ event: { type: session_idle_stopped, project: prj_demo, map: { id: event.detail.title } } }'], run: '{ parallel: 10 }' });
  const detail = (sessionId, projectId = null) => ({ sessionId, title: `T ${sessionId}`, provider: 'claude', model: 'opus', cwd: '/home/dev/work', projectId, sliceId: null, idleMinutes: 125, stoppedAt: '2026-12-18T08:00:00.000Z' });
  h.emit({ type: 'session_idle_stopped', sessionId: 'conv-a', detail: detail('conv-a') });
  h.emit({ type: 'session_idle_stopped', sessionId: 'conv-b', detail: detail('conv-b', 'prj_demo') });
  // Another type with the same detail starts nothing here.
  h.emit({ type: 'turn_end', sessionId: 'conv-c', detail: detail('conv-c', 'prj_demo') });
  await h.engine.idle();
  assert.deepEqual(h.runs('idle').map((row) => JSON.parse(row.inputs_json)), [{ id: 'conv-a' }, { id: 'conv-b' }]);
  assert.deepEqual(JSON.parse(h.runs('idle')[0].trigger_json).event, 'session_idle_stopped');
  assert.deepEqual(h.runs('idle-in-project').map((row) => JSON.parse(row.inputs_json)), [{ id: 'T conv-b' }]);
});

test('events: the slice_state filter matches a slice moved into that state, not another state or another change', async () => {
  const h = setup();
  h.create('verify', { triggers: ['{ event: { name: done, type: project_changed, slice_state: verified, map: { id: event.detail.sliceKey } } }'], run: '{ parallel: 10 }' });
  const detail = { projectId: 'prj_1', projectKey: 'walnut', sliceId: 'slc_1', sliceKey: 'parser', change: 'slice_state', from: 'in_progress', to: 'implemented' };
  h.emit({ type: 'project_changed', sessionId: '', detail });
  h.emit({ type: 'project_changed', sessionId: '', detail: { ...detail, change: 'slice_updated', to: 'verified' } });
  assert.equal(h.runs('verify').length, 0);
  h.emit({ type: 'project_changed', sessionId: '', detail: { ...detail, from: 'implemented', to: 'verified' } });
  await h.engine.idle();
  assert.deepEqual(h.runs('verify').map((row) => JSON.parse(row.inputs_json).id), ['parser']);
});

test('events: bot_message_received fires with the bot and session filters (match and no match), its text as input', async () => {
  const h = setup();
  h.create('chat', { triggers: ['{ event: { name: heard, type: bot_message_received, bot: bot_a, session: conv-night, map: { said: event.detail.text, how: event.detail.input } } }'], run: '{ parallel: 10 }' });
  h.create('byname', { triggers: ['{ event: { type: bot_message_received, bot: nightbot, match: deploy } }'], run: '{ parallel: 10 }' });
  const detail = { botId: 'bot_a', botName: 'nightbot', botKind: 'telegram', chatKind: 'private', sessionId: 'conv-night', messageId: '7', input: 'text', text: 'deploy now', preview: 'deploy now' };
  h.emit({ type: 'bot_message_received', sessionId: 'conv-night', detail: { ...detail, botId: 'bot_b', botName: 'Other' } });
  h.emit({ type: 'bot_message_received', sessionId: 'conv-cache', detail: { ...detail, sessionId: 'conv-cache' } });
  h.emit({ type: 'bot_message_received', sessionId: 'conv-night', detail: { ...detail, text: 'hello', preview: 'hello' } });
  assert.equal(h.runs('chat').length, 1, 'another bot or another session starts nothing; the right ones do');
  assert.equal(h.runs('byname').length, 1, 'by name, and match tries the text');
  h.emit({ type: 'bot_message_received', sessionId: 'conv-night', detail: { ...detail, input: 'button', text: 'Postgres' } });
  await h.engine.idle();
  assert.deepEqual(h.runs('chat').map((row) => JSON.parse(row.inputs_json)), [{ said: 'hello', how: 'text' }, { said: 'Postgres', how: 'button' }]);
  assert.equal(h.triggers.ignoredCounts('chat').heard, undefined, 'a filtered-out event is not counted');
});

test('events: a bot message into the session that holds the pipeline\'s own step does not trigger it again', async () => {
  const h = setup();
  h.create('relay-chat', { triggers: ['{ event: { name: heard, type: bot_message_received, map: { id: event.detail.text } } }'] });
  const detail = { botId: 'bot_a', botName: 'nightbot', sessionId: 'conv-x', input: 'text', text: 'one' };
  h.emit({ type: 'bot_message_received', sessionId: 'conv-x', detail });
  await h.engine.idle();
  assert.equal(h.runs('relay-chat').length, 1);
  h.started.at(-1).setSession({ conversationId: 'conv-step', relay: 'relay-a', executor: {} });
  await h.engine.idle();
  h.emit({ type: 'bot_message_received', sessionId: 'conv-step', detail: { ...detail, sessionId: 'conv-step', text: 'two' } });
  assert.equal(h.runs('relay-chat').length, 1, 'no second run');
  assert.equal(h.triggers.ignoredCounts('relay-chat').heard.count, 1);
});

test(`pipeline schedule rows do not count toward the ${RELAY_SCHEDULE_LIMITS.perConversation} per conversation`, () => {
  const h = setup();
  const per = TRIGGER_LIMITS.schedules;
  const entries = Array.from({ length: per }, (_, n) => `{ schedule: { name: s${n}, every_minutes: ${5 + n}, inputs: { id: s } } }`);
  for (const key of ['p1', 'p2', 'p3']) h.create(key, { triggers: entries });
  for (const key of ['p1', 'p2', 'p3']) assert.equal(h.live(key).length, per);
  assert.ok(3 * per > RELAY_SCHEDULE_LIMITS.perConversation);
  const at = new Date(h.clock() - 60_000).toISOString();
  h.db.prepare("INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES ('conv-own', 'own', 'agent', ?, ?)").run(at, at);
  // The conversation still sets its full share beside the pipeline rows, and no more.
  for (let n = 0; n < RELAY_SCHEDULE_LIMITS.perConversation; n += 1) {
    h.schedules.create({ conversationId: 'conv-own', createdBy: 'conv-own', text: `t${n}`, everyMinutes: 5 });
  }
  assert.throws(() => h.schedules.create({ conversationId: 'conv-own', createdBy: 'conv-own', text: 'one more', everyMinutes: 5 }), (error) => error.code === 'limit');
  assert.equal(h.schedules.listActive().length, RELAY_SCHEDULE_LIMITS.perConversation);
  for (const key of ['p1', 'p2', 'p3']) assert.equal(h.live(key).length, per, 'the pipeline rows stay');
});

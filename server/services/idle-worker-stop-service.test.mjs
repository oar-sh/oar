import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { createSessionWorkerRegistry } from './session-worker-registry-service.mjs';
import { createSessionWorkerSupervisor } from './session-worker-supervisor-service.mjs';
import { createWorkerReplacement, createWorkerReplacementFence } from './worker-replacement.mjs';
import { createIdleStopExemptions, createIdleWorkerStopService, idleStopEventDetail, recordIdleStopEvent } from './idle-worker-stop-service.mjs';

// The idle stop (Settings › Stop idle session workers after): which workers
// it stops, which it never stops, and what it tells the pipelines.

const HOUR = 60 * 60_000;
const SID = 'sid-idle-0001';
const CONV = 'conv-idle-1';

function setup({
  hours = 2,
  idleFor = 3 * HOUR,
  steering = null,
  queued = false,
  question = false,
  activity = null,
  exempt = null,
  stopResult = { ok: true },
  runExclusive = undefined,
} = {}) {
  const registry = createSessionWorkerRegistry();
  const base = Date.now();
  let at = base;
  registry.upsertWorker({ sdkSessionId: SID, workerId: 'w-1', pid: 4242, status: 'ready', startedAt: new Date(base).toISOString(), ...(steering ? { steering } : {}) });
  // The worker started at `base`; the clock moves on by idleFor.
  at = base + idleFor;
  const supervisor = createSessionWorkerSupervisor({ registry, now: () => at, isPidAlive: () => true });
  const state = { hours, stops: [], notes: [], logs: [], lastDelivery: base, lifted: [] };
  const fence = createWorkerReplacementFence();
  const service = createIdleWorkerStopService({
    getIdleStopHours: () => state.hours,
    supervisor,
    conversationIdFor: (sid) => (sid === SID ? CONV : null),
    hasQueuedWork: (sid) => (typeof queued === 'function' ? queued(sid, state) : queued),
    hasPendingQuestion: () => question,
    describeActivity: () => activity,
    lastDeliveryAt: () => state.lastDelivery,
    exemptionFor: () => exempt,
    stopWorker: async (sid) => {
      state.stops.push({ sid, fenced: fence.isHeld(sid, 4242) });
      if (stopResult.ok) registry.removeWorker(sid);
      return stopResult;
    },
    fence,
    ...(runExclusive ? { runExclusive: (sid, fn) => runExclusive(sid, fn, state) } : {}),
    afterStop: (sid) => state.lifted.push(sid),
    onStopped: (note) => state.notes.push(note),
    now: () => at,
    logger: { log: (line) => state.logs.push(line), warn: (line) => state.logs.push(line) },
  });
  return { registry, supervisor, service, state, advance: (ms) => { at += ms; }, base };
}

test('a worker idle past the set time is stopped, fenced during the stop, with one log line', async () => {
  const h = setup({ hours: 2, idleFor: 3 * HOUR });
  const stopped = await h.service.sweep();
  assert.deepEqual(stopped, [SID]);
  assert.deepEqual(h.state.stops, [{ sid: SID, fenced: true }]);
  assert.equal(h.state.logs.length, 1);
  assert.match(h.state.logs[0], /^\[idle-stop\] stopped the worker of session sid-idle-0001: idle 180 min$/);
});

test('a worker idle less than the set time is left running', async () => {
  const h = setup({ hours: 4, idleFor: 3 * HOUR });
  assert.deepEqual(await h.service.sweep(), []);
  assert.equal(h.state.stops.length, 0);
});

test('Never (0) stops nothing, however long the worker was idle', async () => {
  const h = setup({ hours: 0, idleFor: 100 * HOUR });
  assert.deepEqual(await h.service.sweep(), []);
  assert.equal(h.state.stops.length, 0);
});

test('the setting is read at every sweep: a change applies at once', async () => {
  const h = setup({ hours: 0, idleFor: 3 * HOUR });
  assert.deepEqual(await h.service.sweep(), []);
  h.state.hours = 1;
  assert.deepEqual(await h.service.sweep(), [SID]);
});

test('idle counts from the last activity: a delivery or a task output within the set time keeps the worker', async () => {
  const delivered = setup({ hours: 2, idleFor: 3 * HOUR });
  delivered.state.lastDelivery = delivered.base + 2 * HOUR; // an hour ago
  assert.deepEqual(await delivered.service.sweep(), []);
  const output = setup({ hours: 2, idleFor: 3 * HOUR, activity: { state: 'idle', lastActivityAt: new Date(Date.now() + 2.5 * HOUR).toISOString() } });
  assert.deepEqual(await output.service.sweep(), []);
  output.advance(2 * HOUR);
  assert.deepEqual(await output.service.sweep(), [SID], 'once that activity is old enough it stops');
});

const holds = [
  ['a turn (the worker says so)', { steering: { releasable: false, releaseHold: 'turn' } }, 'turn'],
  ['a queued or running row', { queued: true }, 'queued'],
  ['a background task or Monitor (the worker says so)', { steering: { releasable: false, releaseHold: 'background' } }, 'background'],
  ['a background task (the tracker says so)', { activity: { state: 'background_only', lastActivityAt: null } }, 'background'],
  ['a turn (the tracker says so)', { activity: { state: 'running_turn', lastActivityAt: null } }, 'turn'],
  ['a pending card', { question: true }, 'question'],
  ['a compaction', { steering: { releasable: false, releaseHold: 'compaction' } }, 'compaction'],
  ['Keep awake', { exempt: 'flag' }, 'flag'],
  ['a watcher subscription', { exempt: 'watcher' }, 'watcher'],
  ['a relay schedule', { exempt: 'schedule' }, 'schedule'],
];
for (const [name, options, hold] of holds) {
  test(`never stops a worker held by ${name}`, async () => {
    const h = setup({ hours: 1, idleFor: 5 * HOUR, ...options });
    assert.deepEqual(await h.service.sweep(), []);
    assert.equal(h.state.stops.length, 0);
    assert.equal(h.state.notes.length, 0, 'no pipeline event for a worker that stays');
    assert.equal(h.service.holdFor(SID, h.registry.getWorker(SID)), hold);
  });
}

test('a message that comes while the stop waits for the launch mutex keeps the worker', async () => {
  // Idle at the sweep's first look; a row is queued before the mutex is had.
  const h = setup({
    hours: 2,
    idleFor: 3 * HOUR,
    queued: (sid, state) => state.arrived === true,
    runExclusive: async (sid, fn, state) => { state.arrived = true; return fn(); },
  });
  assert.deepEqual(await h.service.sweep(), []);
  assert.equal(h.state.stops.length, 0, 'asked again under the mutex: no stop');
  assert.deepEqual(h.state.lifted, []);
  assert.equal(h.state.notes.length, 0);
});

test('a stop that went through lifts its killed marker once; a failed one does not', async () => {
  const h = setup({ hours: 2, idleFor: 3 * HOUR });
  assert.deepEqual(await h.service.sweep(), [SID]);
  assert.deepEqual(h.state.lifted, [SID]);
  const failed = setup({ hours: 2, idleFor: 3 * HOUR, stopResult: { ok: false, error: 'worker-survived-stop' } });
  assert.deepEqual(await failed.service.sweep(), []);
  assert.deepEqual(failed.state.lifted, []);
});

test('a starting or killed worker is never listed as idle', async () => {
  const h = setup({ hours: 1, idleFor: 5 * HOUR });
  h.supervisor.markKilled(SID);
  assert.deepEqual(await h.service.sweep(), []);
});

test('each automatic stop tells the pipelines once, with the session and the idle minutes', async () => {
  const h = setup({ hours: 2, idleFor: 3 * HOUR });
  await h.service.sweep();
  await h.service.sweep();
  assert.equal(h.state.notes.length, 1);
  assert.deepEqual(Object.keys(h.state.notes[0]).sort(), ['conversationId', 'idleMinutes', 'sdkSessionId', 'stoppedAt']);
  assert.equal(h.state.notes[0].conversationId, CONV);
  assert.equal(h.state.notes[0].idleMinutes, 180);
});

test('a stop that fails tells nothing and logs no stop', async () => {
  const h = setup({ hours: 2, idleFor: 3 * HOUR, stopResult: { ok: false, error: 'worker-survived-stop' } });
  assert.deepEqual(await h.service.sweep(), []);
  assert.equal(h.state.notes.length, 0);
  assert.ok(h.state.logs.every((line) => !/stopped the worker/.test(line)));
});

test('a stopped session restarts on its next message: the send path launches a new worker', async () => {
  const registry = createSessionWorkerRegistry();
  let spawned = 0;
  registry.upsertWorker({ sdkSessionId: SID, workerId: 'w-1', pid: 4242, status: 'ready' });
  let at = Date.now() + 5 * HOUR;
  const supervisor = createSessionWorkerSupervisor({
    registry,
    now: () => at,
    isPidAlive: () => false,
    spawnWorker: async () => { spawned += 1; return { workerId: 'w-2', pid: 5151 }; },
  });
  const replacement = createWorkerReplacement({
    registry,
    supervisor,
    stopSessionWorkerProcesses: async () => ({ ok: true, pids: [4242] }),
    isProcessAlive: () => false,
    readProcessIdentity: async () => null,
    logger: { warn() {}, log() {} },
  });
  const service = createIdleWorkerStopService({
    getIdleStopHours: () => 1,
    supervisor,
    conversationIdFor: () => CONV,
    lastDeliveryAt: () => null,
    stopWorker: (sid) => replacement.stopWorker(sid),
    logger: { log() {}, warn() {} },
    now: () => at,
  });
  assert.deepEqual(await service.sweep(), [SID]);
  assert.equal(registry.getWorker(SID), null, 'the worker is gone');
  // The send route (messages-intake-routes.mjs) lifts the stop's killed marker
  // and ensures a worker.
  supervisor.clearRestartSchedule(SID, { resetKilledMarker: true });
  const launched = await supervisor.ensureWorker(SID);
  assert.equal(launched.ok, true);
  assert.equal(spawned, 1);
  assert.equal(registry.getWorker(SID)?.pid, 5151);
});

test('the exemptions read the conversation flag, an active subscription and an active schedule', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY, keep_awake INTEGER);
    CREATE TABLE relay_event_subscriptions (id TEXT PRIMARY KEY, watcher_conversation_id TEXT, ended_at TEXT);
    CREATE TABLE relay_schedules (id TEXT PRIMARY KEY, conversation_id TEXT, ended_at TEXT);
    INSERT INTO conversations VALUES ('c-flag', 1), ('c-watch', NULL), ('c-sched', 0), ('c-none', NULL), ('c-ended', NULL);
    INSERT INTO relay_event_subscriptions VALUES ('s1', 'c-watch', NULL), ('s2', 'c-ended', '2026-01-01T00:00:00Z');
    INSERT INTO relay_schedules VALUES ('h1', 'c-sched', NULL), ('h2', 'c-ended', '2026-01-01T00:00:00Z');
  `);
  const exemptions = createIdleStopExemptions(db);
  assert.equal(exemptions.exemptionFor('c-flag'), 'flag');
  assert.equal(exemptions.exemptionFor('c-watch'), 'watcher');
  assert.equal(exemptions.exemptionFor('c-sched'), 'schedule');
  assert.equal(exemptions.exemptionFor('c-none'), null);
  assert.equal(exemptions.exemptionFor('c-ended'), null, 'an ended subscription or schedule exempts nothing');
  const snap = exemptions.snapshot();
  assert.deepEqual(['c-flag', 'c-watch', 'c-sched', 'c-none', 'c-ended'].map((id) => snap.reason(id, id === 'c-flag')), ['flag', 'watcher', 'schedule', null, null]);
});

test('without the tables (an older schema) nothing is exempt and nothing throws', () => {
  const exemptions = createIdleStopExemptions(new Database(':memory:'));
  assert.equal(exemptions.exemptionFor('c-1'), null);
  assert.equal(exemptions.snapshot().reason('c-1'), null);
});

test('the event detail names the session, its model, folder and project, never its text', () => {
  const detail = idleStopEventDetail({
    conversationId: CONV,
    conversation: { title: 'Bench', preferred_model: 'opus', runtime_workspace_root_path: '/home/dev/work', project_ref_json: JSON.stringify({ homeRelayId: 'r', projectId: 'prj_1', sliceId: 'slc_1' }), draft_text: 'secret draft' },
    runtime: { provider_type: 'claude', provider_model: 'sonnet' },
    idleMinutes: 125,
    stoppedAt: '2026-12-24T10:00:00.000Z',
  });
  assert.deepEqual(detail, {
    sessionId: CONV, title: 'Bench', provider: 'claude', model: 'opus', cwd: '/home/dev/work',
    projectId: 'prj_1', sliceId: 'slc_1', idleMinutes: 125, stoppedAt: '2026-12-24T10:00:00.000Z',
  });
  assert.deepEqual(idleStopEventDetail({ conversationId: CONV }), {
    sessionId: CONV, title: null, provider: null, model: null, cwd: null, projectId: null, sliceId: null, idleMinutes: null, stoppedAt: null,
  });
});
test('the relay records session_idle_stopped once per stop, with the session\'s detail and no text', () => {
  const recorded = [];
  const stmts = {
    getConvAnyStatus: { get: (id) => (id === 'conv-1' ? { title: 'Docs pass', preferred_model: 'claude-opus-5', configured_workspace_root_path: '/home/dev/docs', project_ref_json: '{"projectId":"prj_demo","sliceId":"slc_demo"}' } : null) },
    getRuntimeSessionByConversation: { get: () => ({ provider_type: 'claude' }) },
  };
  let service = null;
  const onStopped = recordIdleStopEvent({ relayEventService: () => service, stmts });
  onStopped({ conversationId: 'conv-1', idleMinutes: 125, stoppedAt: '2026-01-01T00:00:00.000Z' });
  service = { record: (...args) => recorded.push(args) };
  onStopped({ conversationId: 'conv-1', idleMinutes: 125, stoppedAt: '2026-01-01T00:00:00.000Z' });
  onStopped({ conversationId: '', idleMinutes: 1 });
  assert.deepEqual(recorded, [['session_idle_stopped', 'conv-1', {
    sessionId: 'conv-1', title: 'Docs pass', provider: 'claude', model: 'claude-opus-5', cwd: '/home/dev/docs',
    projectId: 'prj_demo', sliceId: 'slc_demo', idleMinutes: 125, stoppedAt: '2026-01-01T00:00:00.000Z',
  }]]);
});

test('one sweep stops its idle workers together, on one grace deadline', async () => {
  const registry = createSessionWorkerRegistry();
  const base = Date.now();
  const sids = ['sid-idle-a', 'sid-idle-b', 'sid-idle-c'];
  sids.forEach((sid, index) => registry.upsertWorker({ sdkSessionId: sid, workerId: `w-${index}`, pid: 5100 + index, status: 'ready', startedAt: new Date(base).toISOString() }));
  const at = base + 3 * HOUR;
  const supervisor = createSessionWorkerSupervisor({ registry, now: () => at, isPidAlive: () => true });
  let running = 0;
  let most = 0;
  const graces = [];
  const batches = [];
  const service = createIdleWorkerStopService({
    getIdleStopHours: () => 2,
    supervisor,
    conversationIdFor: (sid) => `conv-${sid}`,
    lastDeliveryAt: () => base,
    stopWorker: async (sid, options) => {
      running += 1;
      most = Math.max(most, running);
      graces.push(typeof options?.stopGraceMs);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
      registry.removeWorker(sid);
      return { ok: true };
    },
    stopTogether: async (items, stopOne) => {
      batches.push(items.map((item) => item.sdkSessionId));
      return Promise.all(items.map((item) => stopOne(item, { stopGraceMs: () => 1_000 })));
    },
    now: () => at,
    logger: { log: () => {}, warn: () => {} },
  });
  assert.deepEqual((await service.sweep()).sort(), [...sids].sort());
  assert.equal(batches.length, 1, 'one batch per sweep');
  assert.deepEqual(batches[0].sort(), [...sids].sort());
  assert.equal(most, 3, 'the stops ran at the same time');
  assert.deepEqual(graces, ['function', 'function', 'function'], 'each stop got its share of the shared deadline');
});

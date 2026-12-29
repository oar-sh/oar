// The relay_hold gate and the relay_reboot step (pipeline-relay-hold-segment.mjs):
// the settle time, the deadline, the lease, the pipeline's own check, who may
// hold the relay, and every way the hold ends. Clocks, timers and the reboot
// runner are fakes: no test here runs a system command.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { validatePipelineText } from '../../shared/pipeline-format.mjs';
import { checkStepOutputs } from './pipeline-engine.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import {
  REBOOT_GRACE_MS,
  RELAY_HOLD_REFUSED_CODE,
  RELAY_REBOOT_FAILED_CODE,
  createRelayHoldSegments,
  deadlineMs,
  relayHoldSettings,
  startBusyCheck,
  triggerIsFromPeer,
} from './pipeline-relay-hold-segment.mjs';
import { MAINTENANCE_HOLD_CODES, createRelayMaintenanceHold } from './relay-maintenance-hold.mjs';

const START = Date.parse('2030-01-01T02:00:00.000Z');
const QUIET = { warn() {}, log() {} };
const OWNER = { kind: 'person' };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const MIN = 60_000;
const lines = (...parts) => parts.join('\n');
const TURN = { kind: 'turn', conversationId: 'conv-fixture-a', title: 'Orbit camera', detail: 'turn running' };

function fakeTime() {
  let now = START;
  let seq = 0;
  const pending = new Map();
  return {
    now: () => now,
    timers: {
      setTimeout(fn, ms) { seq += 1; pending.set(seq, { fn, at: now + Math.max(0, Number(ms) || 0) }); return seq; },
      clearTimeout(id) { pending.delete(id); },
    },
    /** Moves the clock, firing what comes due in time order and letting each async tick finish. */
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await new Promise((resolve) => setImmediate(resolve));
      }
      now = end;
    },
    pending: () => pending.size,
  };
}

// The handlers with a fake clock, a hold of their own and a log kept in memory.
function setup(options = {}) {
  const time = fakeTime();
  const calls = { reboot: 0, shutdown: [] };
  const hold = createRelayMaintenanceHold({
    clock: time.now, timers: time.timers, platform: 'linux', logger: QUIET,
    runReboot: async () => { calls.reboot += 1; return { ok: true }; },
    ...(options.hold || {}),
  });
  hold.setShutdown((reason) => { calls.shutdown.push(reason); });
  const world = { blockers: [], tasks: [], hook: { busy: false }, checks: [], uptime: 86_400 };
  const log = [];
  const fsImpl = { mkdirSync() {}, appendFileSync(file, line) { log.push(String(line).replace(/^\S+ /, '').trimEnd()); world.logFile = file; } };
  const segments = createRelayHoldSegments({
    hold,
    activity: () => ({ host: { blockers: world.blockers }, tasks: world.tasks }),
    runCheck: (ask) => { world.checks.push(ask); return { done: Promise.resolve(world.hook), kill() {} }; },
    selfRelayId: () => 'relay-a',
    dataDir: '/home/dev/oar-data',
    clock: time.now,
    timers: time.timers,
    uptime: () => world.uptime,
    fsImpl,
    logger: QUIET,
    ...(options.segments || {}),
  });
  return { time, hold, calls, world, log, segments };
}

// A step's context as the engine hands it to a handler.
function ctxOf({ type = 'relay_hold', segment = {}, inputs = {}, runId = 'run_fixture_a', stepId = 'stp_fixture_gate', trigger = MANUAL, parentRunId = null, state = {}, stepState = 'running' } = {}) {
  const ctx = {
    run: { id: runId, pipelineKey: 'night-maintenance', seq: 7, trigger, parentRunId },
    step: { id: stepId, state: stepState, segment: 'hold' },
    segment: { type, ...segment },
    inputs,
    pipeline: { id: 'pl_fixture', key: 'night-maintenance' },
    done: null,
    failed: null,
    stored: { ...state },
    state: () => ctx.stored,
    setState: (patch) => { Object.assign(ctx.stored, patch); },
    complete: (outputs) => { if (ctx.done || ctx.failed) return false; ctx.done = outputs; return true; },
    fail: (error) => { ctx.failed = error; },
  };
  return ctx;
}

test('settings: wired inputs win over the properties, then the defaults; the deadline is minutes or an ISO time', () => {
  assert.deepEqual(relayHoldSettings({}, {}, START), { ok: true, waitMs: 60 * MIN, settleMs: 120_000, leaseMs: 10 * MIN, watcherMs: 6 * 3_600_000, pollMs: 15_000, command: null });
  const set = relayHoldSettings({ deadline_minutes: 30, settle_seconds: 20, lease_minutes: 5, watcher_hours: 2, poll_seconds: 3, busy_command: ['python3', 'busy.py'] }, { deadline: '2030-01-01T02:45:00Z', settle_seconds: 40, lease_minutes: '7', watcher_hours: 0 }, START);
  assert.deepEqual(set, { ok: true, waitMs: 45 * MIN, settleMs: 40_000, leaseMs: 7 * MIN, watcherMs: 0, pollMs: 3000, command: ['python3', 'busy.py'] });
  assert.equal(relayHoldSettings({ deadline_minutes: 30 }, { deadline: 90 }, START).waitMs, 90 * MIN);
  assert.equal(relayHoldSettings({ lease_minutes: 500 }, {}, START).leaseMs, 60 * MIN, 'the lease is capped');
  assert.deepEqual(deadlineMs('2029-12-31T00:00:00Z', START), { ok: true, ms: 0 }, 'a time that has passed is now');
  assert.equal(deadlineMs('tomorrow', START).ok, false);
  assert.equal(relayHoldSettings({}, { deadline: 'soon' }, START).ok, false);
});

test('who started the run: this relay\'s person, schedule or agent may; a paired relay\'s call or agent may not', () => {
  assert.equal(triggerIsFromPeer(MANUAL, 'relay-a'), false);
  assert.equal(triggerIsFromPeer({ kind: 'schedule' }, 'relay-a'), false);
  assert.equal(triggerIsFromPeer({ kind: 'agent', actor: { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-fixture-a' } }, 'relay-a'), false);
  assert.equal(triggerIsFromPeer({ kind: 'agent', actor: { kind: 'agent', relayId: 'relay-b', conversationId: 'conv-fixture-a' } }, 'relay-a'), true);
  assert.equal(triggerIsFromPeer({ kind: 'agent', actor: { kind: 'agent', relayId: 'relay-b' } }, ''), true, 'an unknown own id trusts no relay id');
  assert.equal(triggerIsFromPeer({ kind: 'pipeline', calledBy: { relay: 'relay-b' } }, 'relay-a'), true);
  assert.equal(triggerIsFromPeer({ kind: 'agent', actor: { kind: 'peer' } }, 'relay-a'), true);
  assert.equal(triggerIsFromPeer(null, 'relay-a'), false);
});

test('the gate holds the relay, waits out the settle time and answers idle with the hold_id', async () => {
  const h = setup();
  const ctx = ctxOf({ segment: { settle_seconds: 30, poll_seconds: 10, lease_minutes: 5 } });
  await h.segments.gate.start(ctx);
  assert.equal(h.hold.isHeld(), true);
  assert.equal(h.hold.state().by.pipeline, 'night-maintenance');
  assert.equal(ctx.done, null, 'idle must hold for the settle time first');
  assert.deepEqual(Object.keys(ctx.stored), ['heldSince'], 'the hold id is not written into the step');
  await h.time.advance(29_000);
  assert.equal(ctx.done, null);
  await h.time.advance(1000);
  assert.equal(ctx.done.idle, true);
  assert.equal(ctx.done.reason, 'idle for 30 s');
  assert.equal(ctx.done.waited_s, 30);
  assert.ok(h.hold.live(ctx.done.hold_id), 'the hold_id is the live hold\'s');
  assert.equal(h.hold.state().phase, 'idle');
  assert.equal(h.hold.state().until, new Date(START + 30_000 + 5 * MIN).toISOString());
  assert.deepEqual(checkStepOutputs({ type: 'relay_hold' }, ctx.done), []);
  assert.match(h.world.logFile.replace(/\\/g, '/'), /pipelines\/runs\/run_fixture_a\/stp_fixture_gate\.log$/);
  assert.deepEqual(h.log, [
    'the relay is held; waiting for idle until 2030-01-01T03:00:00.000Z',
    'nothing blocks; idle must hold for 30 s',
    'idle: idle for 30 s; the hold stays for 5 min',
  ]);
});

test('the settle time starts again whenever something works; each decision is in the log once per change', async () => {
  const h = setup();
  const watcher = { conversationId: 'conv-fixture-b', title: 'Docs pass', taskId: 'task_fixture_1', kind: 'task', type: 'monitor', description: 'CI watch', startedAt: new Date(START - MIN).toISOString() };
  h.world.blockers = [TURN];
  h.world.tasks = [watcher];
  const ctx = ctxOf({ segment: { settle_seconds: 30, poll_seconds: 10 } });
  await h.segments.gate.start(ctx);
  await h.time.advance(20_000);
  h.world.blockers = [];
  await h.time.advance(10_000); // idle since 02:00:30
  await h.time.advance(20_000);
  h.world.blockers = [TURN]; // a new turn 20 s into the settle time
  await h.time.advance(10_000);
  h.world.blockers = [];
  await h.time.advance(10_000); // idle since 02:01:10
  assert.equal(ctx.done, null);
  await h.time.advance(29_000);
  assert.equal(ctx.done, null, 'the earlier idle seconds do not count');
  await h.time.advance(1000);
  assert.equal(ctx.done.idle, true);
  assert.equal(ctx.done.waited_s, 100);
  const turn = 'blocks: turn running in "Orbit camera"';
  const monitor = 'does not block: task "CI watch" in "Docs pass": a Monitor task (a watcher)';
  assert.deepEqual(h.log.slice(1, -1), [turn, monitor, monitor, 'nothing blocks; idle must hold for 30 s', turn, monitor, monitor, 'nothing blocks; idle must hold for 30 s']);
});

test('the deadline: the hold is released and the gate answers idle false with the last blockers; no hold_id', async () => {
  const h = setup();
  h.world.blockers = [TURN];
  const ctx = ctxOf({ inputs: { deadline: 5 }, segment: { settle_seconds: 30, poll_seconds: 60 } });
  await h.segments.gate.start(ctx);
  await h.time.advance(5 * MIN - 1);
  assert.equal(ctx.done, null);
  assert.equal(h.hold.isHeld(), true);
  await h.time.advance(1);
  assert.deepEqual(ctx.done, { idle: false, reason: 'deadline: turn running in "Orbit camera"', waited_s: 300 });
  assert.equal(h.hold.isHeld(), false);
  assert.equal(h.time.pending(), 0, 'no timer is left');
  assert.deepEqual(checkStepOutputs({ type: 'relay_hold' }, ctx.done), []);
  assert.equal(h.log.at(-1), 'not idle: deadline: turn running in "Orbit camera"; the hold is released');

  // Idle at the deadline, but not for the settle time: still not idle.
  const late = setup();
  late.world.blockers = [TURN];
  const lateCtx = ctxOf({ inputs: { deadline: 1 }, segment: { settle_seconds: 120, poll_seconds: 30 } });
  await late.segments.gate.start(lateCtx);
  await late.time.advance(30_000);
  late.world.blockers = [];
  await late.time.advance(30_000);
  assert.deepEqual(lateCtx.done, { idle: false, reason: 'deadline: not idle long enough after turn running in "Orbit camera"', waited_s: 60 });
  assert.equal(late.hold.isHeld(), false);
});

test('a bad deadline fails the step before anything is held', async () => {
  const h = setup();
  const ctx = ctxOf({ inputs: { deadline: 'soon' } });
  await h.segments.gate.start(ctx);
  assert.equal(ctx.failed.code, 'input_check');
  assert.equal(h.hold.isHeld(), false);
});

test('the pipeline\'s own check is asked at every look and counts as busy while it answers busy', async () => {
  const h = setup();
  h.world.hook = { busy: true, reason: 'the build lock is taken' };
  const ctx = ctxOf({ segment: { settle_seconds: 0, poll_seconds: 10, busy_command: ['python3', 'busy.py'] } });
  await h.segments.gate.start(ctx);
  assert.equal(ctx.done, null);
  assert.deepEqual(h.world.checks[0], { runId: 'run_fixture_a', stepId: 'stp_fixture_gate-busy', command: ['python3', 'busy.py'], timeoutMs: h.world.checks[0].timeoutMs });
  await h.time.advance(10_000);
  assert.equal(h.world.checks.length, 2);
  h.world.hook = { busy: false };
  await h.time.advance(10_000);
  assert.equal(ctx.done.idle, true);
  assert.deepEqual(h.log.slice(1, 3), ["blocks: the pipeline's own check says busy: the build lock is taken", "does not block: the pipeline's own check says not busy"]);

  // A check that cannot run keeps the relay busy until the deadline.
  const broken = setup({ segments: { runCheck: () => { throw new Error('spawn failed'); } } });
  const brokenCtx = ctxOf({ inputs: { deadline: 1 }, segment: { settle_seconds: 0, poll_seconds: 30, busy_command: ['python3', 'busy.py'] } });
  await broken.segments.gate.start(brokenCtx);
  await broken.time.advance(MIN);
  assert.equal(brokenCtx.done.idle, false);
  assert.match(brokenCtx.done.reason, /^deadline: the pipeline's own check says busy: the check failed \(spawn failed\)$/);
});

test('startBusyCheck: not busy only when the script ends well and says busy false', async () => {
  const asked = [];
  const run = (answer) => startBusyCheck({ dataDir: '/home/dev/oar-data', workspaceRoot: '/home/dev/work', runId: 'run_fixture_a', stepId: 'stp_fixture_gate-busy', command: ['python3', 'busy.py'], timeoutMs: 5000, start: async (options) => { asked.push(options); return answer; } }).done;
  assert.deepEqual(await run({ ok: true, done: Promise.resolve({ ok: true, outputs: { busy: false } }), kill() {} }), { busy: false, reason: '' });
  assert.deepEqual(await run({ ok: true, done: Promise.resolve({ ok: true, outputs: { busy: true, reason: 'the build lock is taken' } }), kill() {} }), { busy: true, reason: 'the build lock is taken' });
  assert.equal((await run({ ok: true, done: Promise.resolve({ ok: true, outputs: {} }), kill() {} })).busy, true, 'no answer');
  assert.equal((await run({ ok: true, done: Promise.resolve({ ok: true, outputs: { busy: 'false' } }), kill() {} })).busy, true, 'only the value false');
  assert.equal((await run({ ok: true, done: Promise.resolve({ ok: false, code: 'timeout' }), kill() {} })).busy, true);
  assert.equal((await run({ ok: false, code: 'spawn_failed' })).busy, true);
  assert.equal(asked[0].runId, 'run_fixture_a');
  assert.equal(asked[0].stepId, 'stp_fixture_gate-busy');
  assert.deepEqual(asked[0].command, ['python3', 'busy.py']);
});

test('an activity reading that fails is not idle', async () => {
  const h = setup({ segments: { activity: () => { throw new Error('collector down'); } } });
  const ctx = ctxOf({ inputs: { deadline: 1 }, segment: { settle_seconds: 0, poll_seconds: 30 } });
  await h.segments.gate.start(ctx);
  assert.equal(ctx.done, null);
  await h.time.advance(MIN);
  assert.deepEqual(ctx.done, { idle: false, reason: "deadline: the relay's activity could not be read (collector down)", waited_s: 60 });
});

test('while another run holds the relay the gate answers idle false at once and changes nothing', async () => {
  const h = setup();
  const first = ctxOf({ segment: { settle_seconds: 30 } });
  await h.segments.gate.start(first);
  const second = ctxOf({ runId: 'run_fixture_b', stepId: 'stp_fixture_other', segment: { settle_seconds: 0 } });
  await h.segments.gate.start(second);
  assert.equal(second.done.idle, false);
  assert.match(second.done.reason, /already held for maintenance by pipeline night-maintenance/);
  assert.equal('hold_id' in second.done, false);
  assert.equal(h.hold.holderRunId(), 'run_fixture_a');
});

test('the owner\'s release ends a waiting gate as not idle', async () => {
  const h = setup();
  h.world.blockers = [TURN];
  const ctx = ctxOf({ segment: { settle_seconds: 30, poll_seconds: 10 } });
  await h.segments.gate.start(ctx);
  await h.time.advance(40_000);
  assert.equal(h.hold.release('owner'), true);
  assert.deepEqual(ctx.done, { idle: false, reason: 'released by the owner', waited_s: 40 });
  assert.equal(h.time.pending(), 0);
  assert.equal(h.log.at(-1), 'not idle: released by the owner');
});

test('the hold ends when the gate step is cancelled, when a step of the run fails and when the run ends', async () => {
  // Cancelled while it waits.
  const cancelled = setup();
  cancelled.world.blockers = [TURN];
  const ctx = ctxOf({});
  await cancelled.segments.gate.start(ctx);
  cancelled.segments.gate.cancel(ctx);
  assert.equal(cancelled.hold.isHeld(), false);
  assert.equal(cancelled.time.pending(), 0);

  // The step was ended from outside (the run cancelled, the step failed by a deadline).
  const ended = setup();
  ended.world.blockers = [TURN];
  const endedCtx = ctxOf({});
  await ended.segments.gate.start(endedCtx);
  ended.segments.hooks.onStepEnded({ id: 'stp_fixture_gate', runId: 'run_fixture_a', state: 'cancelled' });
  assert.equal(ended.hold.isHeld(), false);
  assert.equal(ended.time.pending(), 0);

  // After idle: a later step of the holder's run fails; the run of another pipeline does not matter.
  const failed = setup();
  const failedCtx = ctxOf({ segment: { settle_seconds: 0 } });
  await failed.segments.gate.start(failedCtx);
  assert.equal(failedCtx.done.idle, true);
  failed.segments.hooks.onStepEnded({ id: 'stp_fixture_x', runId: 'run_fixture_b', state: 'failed' });
  failed.segments.hooks.onRunEnded({ id: 'run_fixture_b', state: 'failed' });
  assert.equal(failed.hold.isHeld(), true);
  failed.segments.hooks.onStepEnded({ id: 'stp_fixture_y', runId: 'run_fixture_a', state: 'succeeded' });
  assert.equal(failed.hold.isHeld(), true);
  failed.segments.hooks.onStepEnded({ id: 'stp_fixture_z', runId: 'run_fixture_a', state: 'failed' });
  assert.equal(failed.hold.isHeld(), false);

  // The run ends: done, failed or cancelled, the engine says onRunEnded.
  for (const state of ['succeeded', 'failed', 'cancelled']) {
    const run = setup();
    const runCtx = ctxOf({ segment: { settle_seconds: 0 } });
    await run.segments.gate.start(runCtx);
    assert.equal(run.hold.isHeld(), true);
    run.segments.hooks.onRunEnded({ id: 'run_fixture_a', state });
    assert.equal(run.hold.isHeld(), false, state);
  }
});

test('the lease runs out without a reboot: the relay is free again and the hold_id is dead', async () => {
  const h = setup();
  const ctx = ctxOf({ segment: { settle_seconds: 0, lease_minutes: 5 } });
  await h.segments.gate.start(ctx);
  await h.time.advance(5 * MIN);
  assert.equal(h.hold.isHeld(), false);
  const reboot = ctxOf({ type: 'relay_reboot', stepId: 'stp_fixture_reboot', inputs: { hold_id: ctx.done.hold_id } });
  await h.segments.reboot.start(reboot);
  assert.equal(reboot.failed.code, MAINTENANCE_HOLD_CODES.none);
  assert.deepEqual(h.calls, { reboot: 0, shutdown: [] });
});

test('after a relay restart a gate step that was waiting answers idle false; the new runtime holds nothing', () => {
  const h = setup();
  const ctx = ctxOf({ state: { heldSince: new Date(START - 90_000).toISOString() } });
  h.segments.gate.restore(ctx);
  assert.deepEqual(ctx.done, { idle: false, reason: 'the relay restarted; the hold ended', waited_s: 90 });
  assert.equal(h.hold.isHeld(), false);
  const ended = ctxOf({ stepState: 'succeeded' });
  h.segments.gate.restore(ended);
  assert.equal(ended.done, null, 'an ended step is left alone');
});

test('a run a paired relay started cannot hold this relay or reboot its host, directly or through a calling run', async () => {
  // The run chain as the handlers read it from the database.
  const rows = new Map();
  const insert = (id, trigger, parent) => rows.set(id, { trigger_json: JSON.stringify(trigger), parent_run_id: parent });
  const db = { prepare: () => ({ get: (id) => rows.get(id), all: () => [] }) };
  const peerAgent = { kind: 'agent', actor: { kind: 'agent', relayId: 'relay-b', conversationId: 'conv-fixture-remote' } };
  insert('run_fixture_root', peerAgent, null);
  insert('run_fixture_mid', { kind: 'pipeline' }, 'run_fixture_root');
  insert('run_fixture_local', MANUAL, null);
  const h = setup({ segments: { db } });

  for (const over of [
    { trigger: peerAgent },
    { trigger: { kind: 'pipeline', calledBy: { relay: 'relay-b' } } },
    { trigger: { kind: 'pipeline' }, parentRunId: 'run_fixture_mid' },
    { trigger: { kind: 'pipeline' }, parentRunId: 'run_fixture_gone' },
  ]) {
    const ctx = ctxOf({ segment: { settle_seconds: 0 }, ...over });
    await h.segments.gate.start(ctx);
    assert.equal(ctx.failed?.code, RELAY_HOLD_REFUSED_CODE, JSON.stringify(over));
    assert.match(ctx.failed.message, /^This relay is not held: /);
    assert.equal(ctx.done, null);
    assert.equal(h.hold.isHeld(), false);
  }

  // A run this relay started, also as a child of one: it may.
  const local = ctxOf({ segment: { settle_seconds: 0 }, trigger: { kind: 'pipeline' }, parentRunId: 'run_fixture_local' });
  await h.segments.gate.start(local);
  assert.equal(local.done.idle, true);

  // The reboot step of a paired relay's run is refused even with the live hold_id.
  const reboot = ctxOf({ type: 'relay_reboot', stepId: 'stp_fixture_reboot', inputs: { hold_id: local.done.hold_id }, trigger: peerAgent });
  await h.segments.reboot.start(reboot);
  assert.equal(reboot.failed.code, RELAY_HOLD_REFUSED_CODE);
  assert.match(reboot.failed.message, /^No reboot: a paired relay started this run/);
  assert.deepEqual(h.calls, { reboot: 0, shutdown: [] });
  assert.equal(h.hold.state().phase, 'idle', 'the hold is untouched');
});

test('a run started from a paired relay\'s run (an agent step\'s session, an event) cannot hold this relay or reboot its host', async () => {
  const runs = new Map();
  const insert = (id, pipelineId, createdAt, trigger, parent = null) => runs.set(id, { pipeline_id: pipelineId, created_at: createdAt, trigger_json: JSON.stringify(trigger), parent_run_id: parent });
  const db = { prepare: () => ({
    get: (id) => runs.get(id),
    all: (pipelineId, since) => [...runs.values()].filter((row) => row.pipeline_id === pipelineId && row.created_at >= since),
  }) };
  const called = { kind: 'pipeline', calledBy: { relay: 'relay-b' } };
  const localAgent = (chain, chainRoot) => ({ kind: 'agent', actor: { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-fixture-step' }, chain, chainRoot });
  insert('run_fixture_peer', 'ppl_fixture_p', '2030-01-01T01:00:00.000Z', called);
  insert('run_fixture_own', 'ppl_fixture_q', '2030-01-01T00:30:00.000Z', MANUAL);
  insert('run_fixture_old_peer', 'ppl_fixture_q', '2030-01-01T00:10:00.000Z', called);
  insert('run_fixture_child', 'ppl_fixture_r', '2030-01-01T01:05:00.000Z', { kind: 'pipeline' }, 'run_fixture_peer');
  insert('run_fixture_next', 'ppl_fixture_s', '2030-01-01T01:10:00.000Z', localAgent(['ppl_fixture_p'], 'run_fixture_peer'));
  const h = setup({ segments: { db } });

  for (const over of [
    // A step session of the paired relay's run started this run with run_pipeline.
    { trigger: localAgent(['ppl_fixture_p'], 'run_fixture_peer') },
    // An event of that run started it.
    { trigger: { kind: 'event', event: 'pipeline_changed', chain: ['ppl_fixture_p'], chainRoot: 'run_fixture_peer' } },
    // The session holds steps of two runs: the chain began with this relay's own, the paired relay's is in it.
    { trigger: localAgent(['ppl_fixture_q', 'ppl_fixture_p'], 'run_fixture_own') },
    // The chain began with a run the paired relay's run called.
    { trigger: localAgent(['ppl_fixture_r'], 'run_fixture_child') },
    // Two hops, and as the child of such a run.
    { trigger: localAgent(['ppl_fixture_p', 'ppl_fixture_s'], 'run_fixture_peer') },
    { trigger: { kind: 'pipeline' }, parentRunId: 'run_fixture_next' },
    // What cannot be read refuses: no root, a root that is gone.
    { trigger: localAgent(['ppl_fixture_q'], '') },
    { trigger: localAgent(['ppl_fixture_q'], 'run_fixture_gone') },
  ]) {
    const ctx = ctxOf({ segment: { settle_seconds: 0 }, ...over });
    await h.segments.gate.start(ctx);
    assert.equal(ctx.failed?.code, RELAY_HOLD_REFUSED_CODE, JSON.stringify(over));
    assert.match(ctx.failed.message, /^This relay is not held: /);
    assert.equal(h.hold.isHeld(), false);
    const reboot = ctxOf({ type: 'relay_reboot', stepId: 'stp_fixture_reboot', inputs: { hold_id: 'hold_fixture' }, ...over });
    await h.segments.reboot.start(reboot);
    assert.equal(reboot.failed?.code, RELAY_HOLD_REFUSED_CODE, JSON.stringify(over));
  }
  assert.deepEqual(h.calls, { reboot: 0, shutdown: [] });

  // A chain of this relay's own runs may: the paired relay's older run of that pipeline is before the chain.
  const own = ctxOf({ segment: { settle_seconds: 0 }, trigger: localAgent(['ppl_fixture_q'], 'run_fixture_own') });
  await h.segments.gate.start(own);
  assert.equal(own.done.idle, true);
});

test('the reboot step: refused without the hold_id of its own run\'s live hold; a dry run calls nothing', async () => {
  const h = setup();
  const gate = ctxOf({ segment: { settle_seconds: 0 } });
  await h.segments.gate.start(gate);
  const holdId = gate.done.hold_id;

  const none = ctxOf({ type: 'relay_reboot', stepId: 'stp_fixture_r1', inputs: {} });
  await h.segments.reboot.start(none);
  assert.equal(none.failed.code, MAINTENANCE_HOLD_CODES.none);
  const wrong = ctxOf({ type: 'relay_reboot', stepId: 'stp_fixture_r2', inputs: { hold_id: 'mh_0000' } });
  await h.segments.reboot.start(wrong);
  assert.equal(wrong.failed.code, MAINTENANCE_HOLD_CODES.none);
  const other = ctxOf({ type: 'relay_reboot', stepId: 'stp_fixture_r3', runId: 'run_fixture_b', inputs: { hold_id: holdId } });
  await h.segments.reboot.start(other);
  assert.equal(other.failed.code, MAINTENANCE_HOLD_CODES.none, 'the hold of another run');

  const dry = ctxOf({ type: 'relay_reboot', stepId: 'stp_fixture_r4', segment: { dry_run: true }, inputs: { hold_id: holdId } });
  await h.segments.reboot.start(dry);
  assert.deepEqual(dry.done, { rebooted: false, dry_run: true, reason: 'dry run: systemctl reboot was not called' });
  assert.deepEqual(checkStepOutputs({ type: 'relay_reboot' }, dry.done), []);
  assert.deepEqual(dry.stored, {}, 'a dry run notes no reboot');
  assert.deepEqual(h.calls, { reboot: 0, shutdown: [] });
  assert.equal(h.hold.state().phase, 'idle');
});

test('the reboot step: the recorded exit and the injected runner; after the boot it ends as rebooted', async () => {
  const h = setup();
  const gate = ctxOf({ segment: { settle_seconds: 0 } });
  await h.segments.gate.start(gate);
  const reboot = ctxOf({ type: 'relay_reboot', stepId: 'stp_fixture_reboot', inputs: { hold_id: gate.done.hold_id } });
  await h.segments.reboot.start(reboot);
  assert.deepEqual(h.calls, { reboot: 1, shutdown: ['host-reboot'] });
  assert.equal(reboot.done, null, 'the step stays running: the runtime ends');
  assert.equal(reboot.failed, null);
  assert.equal(reboot.stored.rebootAsked, new Date(START).toISOString());

  // The next runtime, 90 s later, on a host that booted 30 s ago.
  const next = setup();
  await next.time.advance(90_000);
  next.world.uptime = 30;
  const restored = ctxOf({ type: 'relay_reboot', stepId: 'stp_fixture_reboot', state: reboot.stored });
  next.segments.reboot.restore(restored);
  assert.deepEqual(restored.done, { rebooted: true, dry_run: false, reason: 'the host rebooted' });

  // The relay came back but the host never went down: a failed step after the grace.
  const same = setup();
  await same.time.advance(60_000);
  const waiting = ctxOf({ type: 'relay_reboot', stepId: 'stp_fixture_reboot', state: reboot.stored });
  same.segments.reboot.restore(waiting);
  assert.equal(waiting.failed, null);
  await same.time.advance(REBOOT_GRACE_MS - 60_000);
  assert.equal(waiting.failed.code, RELAY_REBOOT_FAILED_CODE);
  assert.match(waiting.failed.message, /the host did not reboot/);

  // A restart before anything was asked.
  const early = ctxOf({ type: 'relay_reboot', stepId: 'stp_fixture_reboot' });
  setup().segments.reboot.restore(early);
  assert.equal(early.failed.code, RELAY_REBOOT_FAILED_CODE);
});

test('a reboot that fails to start fails the step and releases the hold', async () => {
  const h = setup({ hold: { runReboot: async () => ({ ok: false, message: 'not permitted' }) } });
  const gate = ctxOf({ segment: { settle_seconds: 0 } });
  await h.segments.gate.start(gate);
  const reboot = ctxOf({ type: 'relay_reboot', stepId: 'stp_fixture_reboot', inputs: { hold_id: gate.done.hold_id } });
  await h.segments.reboot.start(reboot);
  assert.equal(reboot.failed.code, MAINTENANCE_HOLD_CODES.failed);
  assert.match(reboot.failed.message, /not permitted.*The hold was released\./);
  assert.equal(h.hold.isHeld(), false);
});

// ─── the file and the engine ─────────────────────────────────────────────────

const problemsOf = (text) => {
  const checked = validatePipelineText(text);
  return [...(checked.errors || []), ...(checked.problems || [])].map((problem) => JSON.stringify(problem));
};

const NIGHT = lines('---', 'pipeline: night-maintenance', 'version: 1',
  'segments:',
  '  hold:',
  '    type: relay_hold',
  '    deadline_minutes: 30',
  '    settle_seconds: 0',
  '    lease_minutes: 5',
  '  route:',
  '    type: branch',
  '    inputs: { idle: hold.idle }',
  '    when:',
  '      - if: idle == true',
  '        then: reboot',
  '    else: skipped',
  '  reboot:',
  '    type: relay_reboot',
  '    dry_run: true',
  '    inputs: { hold_id: hold.hold_id }',
  '  skipped:',
  '    type: agent',
  '    inputs: { reason: hold.reason }',
  '---', '');

const OTHER = lines('---', 'pipeline: demo-build', 'version: 1',
  'segments:',
  '  work:',
  '    type: agent',
  '---', '');

test('the file: the gate and the reboot save clean; a reboot without the hold_id input and a bad property are problems', () => {
  assert.deepEqual(problemsOf(NIGHT), []);
  assert.ok(problemsOf(NIGHT.replace('    inputs: { hold_id: hold.hold_id }\n', ''))
    .some((problem) => problem.includes('a relay_reboot needs a hold_id input')));
  assert.ok(problemsOf(NIGHT.replace('lease_minutes: 5', 'lease_minutes: 500')).length > 0, 'the lease has an upper bound');
  assert.ok(problemsOf(NIGHT.replace('dry_run: true', 'dry_run: maybe')).length > 0);
});

function engineSetup(t, { blockers = [] } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const world = { blockers };
  const calls = { reboot: 0, shutdown: [] };
  const hold = createRelayMaintenanceHold({ platform: 'linux', logger: QUIET, runReboot: async () => { calls.reboot += 1; return { ok: true }; } });
  hold.setShutdown((reason) => { calls.shutdown.push(reason); });
  const parts = createPipelineParts({
    db, selfRelayId: () => 'relay-a', emit: () => {}, mirrorRoot: () => null, logger: QUIET,
    isHeld: (runId) => runId !== undefined && hold.blocks(runId),
    maintenanceHold: hold,
    relayActivity: () => ({ host: { blockers: world.blockers }, tasks: [] }),
  });
  hold.onChange((change) => { if (change.released) parts.engine().poke(); });
  t.after(() => { hold.stop(); parts.close(); db.close(); });
  const started = [];
  parts.engine().registerHandler('agent', { start(ctx) { started.push(ctx); }, onEvent() {}, cancel() {} });
  for (const text of [NIGHT, OTHER]) parts.service().create(OWNER, { text, state: 'active' });
  const settle = async () => { for (let turn = 0; turn < 5; turn += 1) { await parts.engine().idle(); await new Promise((resolve) => setImmediate(resolve)); } };
  const steps = (runId) => Object.fromEntries(parts.engine().readRun(runId).steps.map((step) => [step.segment, step]));
  return { db, hold, parts, world, calls, started, settle, steps, engine: parts.engine() };
}

test('a run: idle routes to the reboot (a dry run here), and the end of the run ends the hold', async (t) => {
  const h = engineSetup(t);
  const { runId } = h.engine.trigger({ pipeline: 'night-maintenance', source: MANUAL });
  await h.settle();
  const steps = h.steps(runId);
  assert.equal(steps.hold.state, 'succeeded', JSON.stringify(steps.hold.error));
  assert.equal(steps.hold.outputs.idle, true);
  assert.match(steps.hold.outputs.hold_id, /^\S{20,}$/);
  assert.equal(steps.reboot.state, 'succeeded', JSON.stringify(steps.reboot.error));
  assert.deepEqual(steps.reboot.outputs, { rebooted: false, dry_run: true, reason: 'dry run: systemctl reboot was not called' });
  assert.equal(steps.skipped.state, 'skipped');
  assert.deepEqual(h.calls, { reboot: 0, shutdown: [] }, 'no system call, no exit');
  assert.equal(h.engine.readRun(runId).run.state, 'succeeded');
  assert.equal(h.hold.isHeld(), false, 'the run ended: so did the hold');
});

test('a run: while the gate holds the relay no step of another run starts; the holder\'s own run goes on; the release starts them', async (t) => {
  const h = engineSetup(t, { blockers: [TURN] });
  const held = h.engine.trigger({ pipeline: 'night-maintenance', source: MANUAL });
  await h.settle();
  assert.equal(h.steps(held.runId).hold.state, 'running');
  assert.equal(h.hold.isHeld(), true);
  assert.equal(h.hold.holderRunId(), held.runId);

  const other = h.engine.trigger({ pipeline: 'demo-build', source: MANUAL });
  await h.settle();
  assert.deepEqual(h.started.map((ctx) => ctx.step.segment), [], 'the other run starts nothing');
  assert.ok(!['succeeded', 'failed', 'cancelled'].includes(h.engine.readRun(other.runId).run.state), 'it is kept, not refused');

  // The owner releases: the gate ends not idle, its run goes on to the skip side, the other run starts.
  assert.equal(h.hold.release('owner'), true);
  await h.settle();
  const steps = h.steps(held.runId);
  assert.equal(steps.hold.state, 'succeeded');
  assert.equal(steps.hold.outputs.idle, false);
  assert.equal(steps.hold.outputs.reason, 'released by the owner');
  assert.equal(steps.reboot.state, 'skipped');
  assert.deepEqual(h.started.map((ctx) => ctx.step.segment).sort(), ['skipped', 'work']);
  assert.equal(h.started.find((ctx) => ctx.step.segment === 'skipped').inputs.reason, 'released by the owner');
});

test('a run: cancelling the holder\'s run ends the hold at once', async (t) => {
  const h = engineSetup(t, { blockers: [TURN] });
  const { runId } = h.engine.trigger({ pipeline: 'night-maintenance', source: MANUAL });
  await h.settle();
  assert.equal(h.hold.isHeld(), true);
  h.engine.controlRun(runId, { action: 'cancel', actor: { kind: 'person' } });
  await h.settle();
  assert.equal(h.hold.isHeld(), false);
  assert.equal(h.engine.readRun(runId).run.state, 'cancelled');
});

test('a run: an agent step of a run a paired relay called starts the maintenance pipeline with run_pipeline: the gate fails, the relay is never held', async (t) => {
  const h = engineSetup(t);
  const first = h.engine.trigger({ pipeline: 'demo-build', source: { kind: 'pipeline', calledBy: { relay: 'relay-b' } } });
  await h.settle();
  // The agent step's session on this relay.
  h.db.prepare('UPDATE pipeline_steps SET conversation_id = ? WHERE run_id = ?').run('conv-fixture-step', first.runId);
  const answer = h.parts.triggers().run({ pipeline: 'night-maintenance', kind: 'agent', actor: { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-fixture-step' } });
  await h.settle();
  const run = h.engine.readRun(answer.run.id).run;
  assert.equal(run.trigger.chainRoot, first.runId, 'the run carries where it came from');
  const steps = h.steps(answer.run.id);
  assert.equal(steps.hold.state, 'failed');
  assert.equal(steps.hold.error.code, RELAY_HOLD_REFUSED_CODE);
  assert.equal(h.hold.isHeld(), false);
  assert.notEqual(steps.reboot?.state, 'succeeded', 'the reboot never runs');
  assert.deepEqual(h.calls, { reboot: 0, shutdown: [] });
});

test('a run a paired relay\'s agent started: the gate step fails and the relay is never held', async (t) => {
  const h = engineSetup(t);
  const source = { kind: 'agent', actor: { kind: 'agent', relayId: 'relay-b', conversationId: 'conv-fixture-remote' } };
  const { runId } = h.engine.trigger({ pipeline: 'night-maintenance', source });
  await h.settle();
  const steps = h.steps(runId);
  assert.equal(steps.hold.state, 'failed');
  assert.equal(steps.hold.error.code, RELAY_HOLD_REFUSED_CODE);
  assert.equal(h.hold.isHeld(), false);
  assert.notEqual(steps.reboot?.state, 'succeeded', 'the reboot never runs');
  assert.deepEqual(h.calls, { reboot: 0, shutdown: [] });
});

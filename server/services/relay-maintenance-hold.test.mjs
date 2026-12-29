// The maintenance hold (relay-maintenance-hold.mjs): one hold at a time, a
// lease that ends by itself, the reboot action behind a live hold_id, and a
// dry run that calls nothing. The clock, the timers and the reboot runner are
// fakes: no test here runs a system command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import {
  HOST_REBOOT_COMMAND,
  HOST_REBOOT_REASON,
  MAINTENANCE_HOLD_CODES,
  MAINTENANCE_HOLD_LIMITS,
  createRelayMaintenanceHold,
  noteHostRebootAsked,
  publicMaintenanceHold,
  startHostReboot,
  takeHostRebootAsked,
} from './relay-maintenance-hold.mjs';

const START = Date.parse('2030-01-01T02:00:00.000Z');
const QUIET = { log() {}, warn() {} };
const MIN = 60_000;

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
    /** Moves the clock and fires what came due, in time order. */
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    pending: () => pending.size,
  };
}

function setup(options = {}) {
  const time = fakeTime();
  const calls = { reboot: 0, shutdown: [] };
  let ids = 0;
  const hold = createRelayMaintenanceHold({
    clock: time.now,
    timers: time.timers,
    platform: 'linux',
    runReboot: async () => { calls.reboot += 1; return { ok: true }; },
    newId: () => { ids += 1; return `mh_fixture_${ids}`; },
    logger: QUIET,
    ...options,
  });
  hold.setShutdown((reason) => { calls.shutdown.push(reason); });
  const changes = [];
  hold.onChange((change) => changes.push(change));
  return { hold, time, calls, changes };
}

const begin = (hold, over = {}) => hold.begin({ runId: 'run_fixture_a', stepId: 'stp_fixture_gate', pipeline: 'night-maintenance', seq: 7, waitMs: 30 * MIN, ...over });

test('begin holds the relay for one run; a second hold is refused while it stands', () => {
  const { hold, changes } = setup();
  assert.equal(hold.isHeld(), false);
  assert.equal(hold.state(), null);
  const begun = begin(hold);
  assert.deepEqual(begun, { ok: true, holdId: 'mh_fixture_1' });
  assert.equal(hold.isHeld(), true);
  assert.equal(hold.holderRunId(), 'run_fixture_a');
  assert.equal(hold.blocks('run_fixture_a'), false, 'the holder\'s own run goes on');
  assert.equal(hold.blocks('run_fixture_b'), true);
  assert.equal(hold.blocks(''), true, 'a caller that names no run is held');
  assert.deepEqual(hold.state(), {
    since: '2030-01-01T02:00:00.000Z',
    phase: 'waiting',
    until: new Date(START + 30 * MIN + MAINTENANCE_HOLD_LIMITS.waitGraceMs).toISOString(),
    by: { pipeline: 'night-maintenance', run: 7 },
  });
  assert.equal(JSON.stringify(hold.state()).includes('mh_fixture'), false, 'the state never carries the hold id');
  assert.equal(JSON.stringify(changes).includes('mh_fixture'), false, 'nor does a change event');
  const second = begin(hold, { runId: 'run_fixture_b' });
  assert.equal(second.ok, false);
  assert.equal(second.code, MAINTENANCE_HOLD_CODES.active);
  assert.equal(hold.holderRunId(), 'run_fixture_a');
  assert.equal(begin(setup().hold, { runId: '' }).ok, false, 'a hold needs its run');
});

test('a gate that never ends its wait: the hold releases itself after the wait and its grace', () => {
  const { hold, time, changes } = setup();
  begin(hold);
  time.advance(30 * MIN + MAINTENANCE_HOLD_LIMITS.waitGraceMs - 1);
  assert.equal(hold.isHeld(), true);
  time.advance(1);
  assert.equal(hold.isHeld(), false);
  assert.deepEqual(changes.at(-1), { held: false, hold: null, released: true, reason: 'deadline' });
  assert.equal(time.pending(), 0);
});

test('the lease: idle keeps the hold for the lease, then it ends without a reboot', () => {
  const { hold, time, changes, calls } = setup();
  const { holdId } = begin(hold);
  assert.equal(hold.markIdle('mh_fixture_other', 10 * MIN), false);
  assert.equal(hold.markIdle(holdId, 10 * MIN), true);
  assert.equal(hold.state().phase, 'idle');
  assert.equal(hold.state().until, new Date(START + 10 * MIN).toISOString());
  assert.equal(hold.markIdle(holdId, 10 * MIN), false, 'idle is said once; the lease is not extended');
  time.advance(10 * MIN - 1);
  assert.ok(hold.live(holdId));
  time.advance(1);
  assert.equal(hold.isHeld(), false);
  assert.equal(hold.live(holdId), null);
  assert.equal(changes.at(-1).reason, 'lease-expired');
  assert.deepEqual(calls, { reboot: 0, shutdown: [] });
  // The lease has an upper bound whatever is asked.
  const long = setup();
  const id = begin(long.hold).holdId;
  long.hold.markIdle(id, 24 * 60 * MIN);
  assert.equal(long.hold.state().until, new Date(START + MAINTENANCE_HOLD_LIMITS.leaseMaxMs).toISOString());
});

test('release: by the owner at once, by the holder\'s run, never by another run or a wrong id', () => {
  const { hold, changes } = setup();
  const { holdId } = begin(hold);
  assert.equal(hold.release('run-ended', { runId: 'run_fixture_b' }), false);
  assert.equal(hold.release('x', { holdId: 'mh_fixture_9' }), false);
  assert.equal(hold.isHeld(), true);
  assert.equal(hold.release('owner'), true);
  assert.equal(hold.isHeld(), false);
  assert.deepEqual(changes.at(-1), { held: false, hold: null, released: true, reason: 'owner' });
  assert.equal(hold.release('owner'), false, 'nothing to release');
  assert.equal(hold.live(holdId), null);
  const next = begin(hold, { runId: 'run_fixture_b' });
  assert.equal(next.ok, true, 'a new hold may start after a release');
  assert.equal(hold.release('run-ended', { runId: 'run_fixture_b' }), true);
});

test('the reboot refuses without a live hold: no id, a wrong id, not idle yet, an expired lease, another run\'s hold', async () => {
  const { hold, time, calls } = setup();
  const none = await hold.reboot({ holdId: 'mh_fixture_1' });
  assert.equal(none.ok, false);
  assert.equal(none.code, MAINTENANCE_HOLD_CODES.none);
  const { holdId } = begin(hold);
  assert.equal((await hold.reboot({ holdId: '' })).code, MAINTENANCE_HOLD_CODES.none);
  assert.equal((await hold.reboot({ holdId: 'mh_fixture_2' })).code, MAINTENANCE_HOLD_CODES.none);
  assert.equal((await hold.reboot({ holdId })).code, MAINTENANCE_HOLD_CODES.notIdle);
  hold.markIdle(holdId, 5 * MIN);
  assert.equal((await hold.reboot({ holdId, runId: 'run_fixture_b' })).code, MAINTENANCE_HOLD_CODES.none, 'the hold of another run');
  assert.equal(hold.isHeld(), true, 'a refusal leaves the hold as it is');
  time.advance(5 * MIN);
  assert.equal((await hold.reboot({ holdId, runId: 'run_fixture_a' })).code, MAINTENANCE_HOLD_CODES.none, 'the lease ran out');
  assert.deepEqual(calls, { reboot: 0, shutdown: [] });
});

test('a dry run answers the command and calls nothing; the hold stays', async () => {
  const { hold, calls } = setup();
  const { holdId } = begin(hold);
  hold.markIdle(holdId, 5 * MIN);
  const answer = await hold.reboot({ holdId, runId: 'run_fixture_a', dryRun: true });
  assert.deepEqual(answer, { ok: true, dryRun: true, command: 'systemctl reboot' });
  assert.deepEqual(calls, { reboot: 0, shutdown: [] });
  assert.equal(hold.state().phase, 'idle');
});

test('the reboot: the runtime\'s recorded exit first, then the injected runner, once', async () => {
  const order = [];
  const { hold, calls, changes } = setup({ runReboot: async () => { order.push('reboot'); return { ok: true }; } });
  hold.setShutdown((reason) => { order.push(`shutdown ${reason}`); });
  const { holdId } = begin(hold);
  hold.markIdle(holdId, 5 * MIN);
  const answer = await hold.reboot({ holdId, runId: 'run_fixture_a' });
  assert.deepEqual(answer, { ok: true, dryRun: false, command: 'systemctl reboot' });
  assert.deepEqual(order, [`shutdown ${HOST_REBOOT_REASON}`, 'reboot']);
  assert.equal(calls.reboot, 0, 'only the runner given was called');
  assert.equal(hold.state().phase, 'rebooting');
  assert.equal(changes.at(-1).hold.phase, 'rebooting');
});

test('a reboot that cannot be asked for releases the hold and says why', async () => {
  // Not Linux.
  const windows = setup({ platform: 'win32' });
  let id = begin(windows.hold).holdId;
  windows.hold.markIdle(id, 5 * MIN);
  const unsupported = await windows.hold.reboot({ holdId: id });
  assert.equal(unsupported.code, MAINTENANCE_HOLD_CODES.unsupported);
  assert.match(unsupported.message, /The hold was released\./);
  assert.equal(windows.hold.isHeld(), false);
  assert.deepEqual(windows.calls, { reboot: 0, shutdown: [] });
  assert.equal(windows.changes.at(-1).reason, 'reboot-failed');

  // The runner fails, or throws.
  for (const runReboot of [async () => ({ ok: false, message: 'not permitted' }), async () => { throw new Error('no such file'); }]) {
    const failing = setup({ runReboot });
    id = begin(failing.hold).holdId;
    failing.hold.markIdle(id, 5 * MIN);
    const failed = await failing.hold.reboot({ holdId: id });
    assert.equal(failed.code, MAINTENANCE_HOLD_CODES.failed);
    assert.match(failed.message, /not permitted|no such file/);
    assert.equal(failing.hold.isHeld(), false);
  }

  // No way to end the runtime: nothing is called.
  const bare = setup();
  bare.hold.setShutdown(null);
  id = begin(bare.hold).holdId;
  bare.hold.markIdle(id, 5 * MIN);
  assert.equal((await bare.hold.reboot({ holdId: id })).code, MAINTENANCE_HOLD_CODES.failed);
  assert.equal(bare.calls.reboot, 0);
  assert.equal(bare.hold.isHeld(), false);
});

test('the command is fixed text; startHostReboot hands exactly it to the spawn it is given', async () => {
  assert.deepEqual(HOST_REBOOT_COMMAND, ['/bin/sh', '-c', 'systemctl reboot || sudo -n systemctl reboot']);
  assert.ok(Object.isFrozen(HOST_REBOOT_COMMAND));
  const spawned = [];
  const child = new EventEmitter();
  child.unref = () => { spawned.push('unref'); };
  const started = startHostReboot({ spawnImpl: (file, args, options) => { spawned.push([file, args, options]); queueMicrotask(() => child.emit('spawn')); return child; } });
  assert.deepEqual(await started, { ok: true });
  assert.deepEqual(spawned, [['/bin/sh', ['-c', 'systemctl reboot || sudo -n systemctl reboot'], { detached: true, stdio: 'ignore', windowsHide: true }], 'unref']);
  const broken = new EventEmitter();
  const failed = startHostReboot({ spawnImpl: () => { queueMicrotask(() => broken.emit('error', new Error('ENOENT'))); return broken; } });
  assert.deepEqual(await failed, { ok: false, message: 'ENOENT' });
  assert.deepEqual(await startHostReboot({ spawnImpl: () => { throw new Error('EPERM'); } }), { ok: false, message: 'EPERM' });
});

test('a new runtime starts without a hold; afterReboot is true only when the host came up after the request', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const time = fakeTime();
  // Nothing asked.
  assert.equal(takeHostRebootAsked(db, { clock: time.now, uptime: () => 30 }), false);
  // Asked, and the host has been up since long before: a relay restart only.
  noteHostRebootAsked(db, { clock: time.now });
  time.advance(2 * MIN);
  const restarted = createRelayMaintenanceHold({ db, clock: time.now, timers: time.timers, uptime: () => 3600, logger: QUIET });
  assert.equal(restarted.afterReboot(), false);
  assert.equal(restarted.isHeld(), false, 'the hold lives in memory: a restart ends it');
  // The host booted 30 s ago, after the request.
  const booted = createRelayMaintenanceHold({ db, clock: time.now, timers: time.timers, uptime: () => 30, logger: QUIET });
  assert.equal(booted.afterReboot(), true);
  assert.equal(booted.isHeld(), false);
  // The record was taken: the next start is an ordinary one.
  assert.equal(createRelayMaintenanceHold({ db, clock: time.now, timers: time.timers, uptime: () => 30, logger: QUIET }).afterReboot(), false);
  db.close();
});

test('publicMaintenanceHold keeps since, phase, until and by, and nothing else', () => {
  assert.equal(publicMaintenanceHold(null), null);
  assert.deepEqual(
    publicMaintenanceHold({ since: '2030-01-01T02:00:00.000Z', phase: 'idle', until: '2030-01-01T02:10:00.000Z', by: { pipeline: 'night-maintenance', run: 7 }, id: 'mh_fixture_1', runId: 'run_fixture_a' }),
    { since: '2030-01-01T02:00:00.000Z', phase: 'idle', until: '2030-01-01T02:10:00.000Z', by: { pipeline: 'night-maintenance', run: 7 } },
  );
  assert.deepEqual(publicMaintenanceHold({ phase: 'other' }), { since: null, phase: 'waiting', until: null, by: { pipeline: null, run: null } });
});

test('stop() clears the timer', () => {
  const { hold, time } = setup();
  begin(hold);
  assert.equal(time.pending(), 1);
  hold.stop();
  assert.equal(time.pending(), 0);
});

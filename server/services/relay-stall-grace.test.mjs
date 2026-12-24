import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository, settleFailedRowControlsAndCards } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createStaleTurnRecovery } from './stale-turn-recovery.mjs';
import { createStaleTurnSweep, STALE_RECOVERY_INTERVAL_MS } from './stale-turn-sweep.mjs';
import { createCliPresence } from './idle-timers.mjs';
import { createRelayStallClock, STALL_SERIES_CAP_MS } from './relay-stall-clock.mjs';

// A relay stall end to end, over fake time: the CLI presence, the stale sweep
// and its clock guard, the stall clock and the real recovery over a database,
// wired as the runtime wires them. The event loop is modelled as Node runs
// it: after a freeze every due timer runs first (the timers phase), then the
// heartbeats that waited in the sockets are read (the poll phase), then the
// setImmediate callbacks (the check phase).
//
// The live incident: a worker claimed a turn, the relay froze for 56 s, the
// presence deadline fired first and put the CLI offline, the sweep's window
// fell to 45 s and the running turn was requeued; the worker's heartbeat was
// read 14 ms later.

const MINUTE = 60_000;
const PROCESSING_TIMEOUT_MS = 10 * MINUTE;
const OFFLINE_STALE_RECOVER_MS = 45_000;

function createRelay({ busyBeatMs = 10_000 } = {}) {
  const t = { mono: 1_000_000, wall: Date.parse('2026-01-01T00:00:00Z') };
  const iso = () => new Date(t.wall).toISOString();
  const timers = new Map();
  let nextTimerId = 1;
  const immediates = [];
  const logs = [];
  const stallClock = createRelayStallClock({
    nowMono: () => t.mono,
    nowWall: () => t.wall,
    setImmediateImpl: (fn) => immediates.push(fn),
    log: (line) => logs.push(line),
  });

  const db = new Database(':memory:');
  applySchema(db);
  const repo = { ...createMessageRepository(db), ...createQuestionRepository(db) };
  const failed = [];
  const recovery = createStaleTurnRecovery({
    db,
    stmts: repo,
    emit: () => {},
    maxRequeueRetries: 5,
    failRecoveredRowTerminally: (row, reason) => {
      failed.push({ id: row.id, reason });
      db.transaction(() => {
        if (repo.setFailed.run('{}', row.id).changes === 0) return;
        settleFailedRowControlsAndCards(repo, row.id, iso());
      })();
    },
    failConsumedRowTerminally: () => {},
    noteRestartTurnOutcome: () => {},
    warn: () => {},
  });

  let cliOnline = false;
  let wentOffline = 0;
  const presence = createCliPresence({
    onExpired: () => { cliOnline = false; wentOffline += 1; },
    now: () => t.wall,
    setTimeoutImpl: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { at: t.mono + ms, fn });
      return id;
    },
    clearTimeoutImpl: (id) => timers.delete(id),
    stallClock,
  });
  const sweep = createStaleTurnSweep({
    stmts: repo,
    io: { emit: () => {} },
    processingTimeoutMs: PROCESSING_TIMEOUT_MS,
    OFFLINE_STALE_RECOVER_MS,
    getTurnCeilingMinutes: () => 0,
    addMsIso: (ms) => new Date(t.wall + ms).toISOString(),
    recoverProcessingOlderThan: recovery.recoverProcessingOlderThan,
    restartResumeService: { pending: () => [], tick: () => {} },
    runtimeLogPrefix: () => '',
    get cliOnline() { return cliOnline; },
    stallClock,
    now: () => t.wall,
  });
  // The runtime's interval: noteSweepTimer, then the tick.
  function armSweep() {
    const id = nextTimerId++;
    timers.set(id, {
      at: t.mono + STALE_RECOVERY_INTERVAL_MS,
      fn: () => { armSweep(); sweep.noteSweepTimer(); sweep.recoverStaleMessages(); },
    });
  }
  armSweep();

  const worker = { alive: true, holds: 'q-1', every: busyBeatMs, nextBeat: t.mono, waiting: 0 };
  // The heartbeat route as far as these judges go: the catch-up first, the
  // presence, the lease of the row it names.
  function heartbeat() {
    stallClock.catchUp();
    presence.touch();
    cliOnline = true;
    if (worker.holds) {
      db.prepare(`UPDATE queue SET owner_last_claimed_at = ? WHERE id = ? AND status = 'processing'`).run(iso(), worker.holds);
    }
  }

  function timersPhase() {
    const due = [...timers.entries()].filter(([, timer]) => timer.at <= t.mono).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
    for (const [id, timer] of due) {
      if (!timers.has(id)) continue;
      timers.delete(id);
      timer.fn();
    }
  }
  function pollPhase() {
    if (worker.waiting > 0) {
      worker.waiting = 0;
      heartbeat();
    }
  }
  function checkPhase() {
    while (immediates.length) immediates.shift()();
  }
  function beatsUpTo(at) {
    while (worker.alive && worker.nextBeat <= at) {
      worker.waiting += 1;
      worker.nextBeat += worker.every;
    }
  }

  const relay = {
    t,
    db,
    logs,
    failed,
    worker,
    stallClock,
    presence,
    get cliOnline() { return cliOnline; },
    // The runtime's CLI OFFLINE (markCliOffline): each one a live worker saw.
    get wentOffline() { return wentOffline; },
    claim(id = 'q-1') {
      db.prepare(`
        INSERT INTO queue (id, conversation_id, status, text, timestamp, processing_at, owner_sdk_session_id, owner_last_claimed_at, retry_count)
        VALUES (?, 'conv-1', 'processing', 'prompt', ?, ?, 'session-1', ?, 0)
      `).run(id, iso(), iso(), iso());
    },
    status(id = 'q-1') {
      return db.prepare('SELECT status FROM queue WHERE id = ?').get(id)?.status;
    },
    stop(id = 'q-1') {
      db.prepare(`INSERT INTO relay_control_requests (id, type, conversation_id, queue_message_id, status, created_at, updated_at) VALUES (?, 'abort_turn', 'conv-1', ?, 'pending', ?, ?)`)
        .run(`stop-${id}`, id, iso(), iso());
    },
    // Time passes with the loop running: each timer, and each heartbeat, in
    // its own loop turn.
    run(ms) {
      const end = t.mono + ms;
      for (;;) {
        const nextTimer = Math.min(...[...timers.values()].map((timer) => timer.at));
        const nextBeat = worker.alive ? worker.nextBeat : Infinity;
        const next = Math.min(nextTimer, nextBeat);
        if (next > end) break;
        t.wall += next - t.mono;
        t.mono = next;
        timersPhase();
        beatsUpTo(t.mono);
        pollPhase();
        checkPhase();
      }
      t.wall += end - t.mono;
      t.mono = end;
    },
    // The relay is stopped for `ms`; the worker's heartbeats wait in the
    // socket. Then one loop turn: timers, the waiting reports, immediates.
    freeze(ms, { wallMs = ms } = {}) {
      t.mono += ms;
      t.wall += wallMs;
      beatsUpTo(t.mono);
      timersPhase();
      pollPhase();
      checkPhase();
    },
  };
  // A busy worker with its socket open, heard just now.
  presence.noteWorkerSocketCount(1);
  heartbeat();
  worker.nextBeat = t.mono + worker.every;
  return relay;
}

test('the live incident: a 56 s freeze right after the claim recovers nothing, and the worker finishes its turn', () => {
  const relay = createRelay();
  relay.claim();
  relay.run(9_000);
  relay.freeze(56_000);
  assert.equal(relay.status(), 'processing');
  assert.equal(relay.wentOffline, 0, 'not put offline by the late deadline');
  relay.run(10 * MINUTE);
  assert.equal(relay.wentOffline, 0);
  assert.equal(relay.status(), 'processing');
  assert.deepEqual(relay.failed, []);
  assert.match(relay.logs[0], /^Relay stalled: a timer ran \d+s late; workers are not judged by their silence for 30s$/);
});

test('a dead worker that kept its socket is still recovered after a stall: the grace delays it, it does not save it', () => {
  const relay = createRelay();
  relay.claim();
  relay.run(9_000);
  relay.worker.alive = false;
  const lastBeatAt = relay.t.mono - 9_000;
  relay.freeze(56_000);
  assert.equal(relay.status(), 'processing');
  let recoveredAt = null;
  for (let i = 0; i < 400 && recoveredAt === null; i += 1) {
    relay.run(1_000);
    if (relay.status() !== 'processing') recoveredAt = relay.t.mono;
  }
  assert.equal(relay.status(), 'pending', 'requeued');
  // The 30 s grace, then the presence window and one sweep interval.
  assert.ok(recoveredAt - lastBeatAt <= 56_000 + 30_000 + 45_000 + STALE_RECOVERY_INTERVAL_MS + 9_000, `recovered ${(recoveredAt - lastBeatAt) / 1000}s after the last beat`);
});

test('one freeze of 6 minutes with a live worker recovers nothing', () => {
  const relay = createRelay();
  relay.claim();
  relay.run(5_000);
  relay.freeze(6 * MINUTE);
  relay.run(15 * MINUTE);
  assert.equal(relay.status(), 'processing');
  assert.equal(relay.wentOffline, 0);
  assert.deepEqual(relay.failed, []);
});

test('a resume after 6 hours asleep (the wall clock moved, the monotonic one did not) recovers nothing from a live worker', () => {
  const relay = createRelay();
  relay.claim();
  relay.run(5_000);
  relay.freeze(1_000, { wallMs: 6 * 60 * MINUTE });
  relay.run(15 * MINUTE);
  assert.equal(relay.status(), 'processing');
  assert.deepEqual(relay.failed, []);
});

test('a wall clock stepping back and forward: back opens no grace and recovers nothing, forward is a stall and recovers nothing', () => {
  const relay = createRelay();
  relay.claim();
  relay.run(5_000);
  relay.t.wall -= 60 * MINUTE;
  relay.run(30_000);
  assert.equal(relay.stallClock.inGrace(), false);
  assert.equal(relay.status(), 'processing');
  relay.t.wall += 60 * MINUTE;
  relay.run(30_000);
  relay.t.wall += 60 * MINUTE;
  relay.run(1_000);
  assert.equal(relay.stallClock.inGrace(), true);
  relay.run(15 * MINUTE);
  assert.equal(relay.status(), 'processing');
  assert.deepEqual(relay.failed, []);
});

// Endless stalls below the old guard's threshold (60 s): 56 s frozen, 1 s
// running, again and again. Every heartbeat waits in the socket.
function endlessStalls(relay, rounds) {
  for (let i = 0; i < rounds; i += 1) {
    relay.freeze(56_000);
    if (relay.status() !== 'processing') return i;
    relay.run(1_000);
    if (relay.status() !== 'processing') return i;
  }
  return null;
}

test('endless stalls with a live worker whose heartbeat always waits: past the 5 min cap the late ticks read it first, nothing is recovered', () => {
  const relay = createRelay();
  relay.claim();
  relay.run(5_000);
  assert.equal(endlessStalls(relay, 30), null);
  assert.equal(relay.status(), 'processing');
  assert.deepEqual(relay.failed, []);
  assert.equal(relay.wentOffline, 0, 'past the cap the late deadline reads the waiting heartbeat before it judges');
  assert.equal(relay.logs.filter((line) => line.startsWith('Relay stalled:')).length, 1, 'one line when the series began');
  assert.equal(relay.logs.filter((line) => line.startsWith('Relay stalls: the 300s')).length, 1, 'one when its cap was used');
});

test('endless stalls with a dead worker that kept its socket: recovered once the 5 min cap is spent', () => {
  const relay = createRelay();
  relay.claim();
  relay.run(5_000);
  relay.worker.alive = false;
  const lastBeatAt = relay.t.mono - 5_000;
  const firstStallAt = relay.t.mono;
  const round = endlessStalls(relay, 30);
  assert.notEqual(round, null, 'recovered');
  assert.equal(relay.status(), 'pending');
  // The bound: the cap from the first stall, then the presence window and
  // one sweep, each up to one stall late.
  const elapsed = relay.t.mono - firstStallAt;
  assert.ok(elapsed <= STALL_SERIES_CAP_MS + 45_000 + STALE_RECOVERY_INTERVAL_MS + 2 * 57_000, `recovered ${elapsed / 1000}s after the first stall`);
  assert.ok(relay.t.mono - lastBeatAt > STALL_SERIES_CAP_MS, 'not before the cap');
});

test('a turn the user stopped during a grace still ends as stopped, not requeued', () => {
  const relay = createRelay();
  relay.claim();
  relay.run(5_000);
  relay.worker.alive = false;
  relay.freeze(56_000);
  assert.equal(relay.stallClock.inGrace(), true);
  relay.stop();
  relay.run(5 * MINUTE);
  assert.equal(relay.status(), 'failed');
  assert.deepEqual(relay.failed.map((entry) => entry.id), ['q-1']);
  const stop = relay.db.prepare(`SELECT status FROM relay_control_requests WHERE id = 'stop-q-1'`).get();
  assert.equal(stop.status, 'failed');
});

// The CLI was already offline (the worker restarting, its socket closed), so
// the sweep's window is the short one: the worker comes back during the
// freeze and its first heartbeat waits in the socket. The sweep's own tick must not judge
// before it is read: in the grace it skips, past the cap it waits a poll phase.
function workerBackDuringFreeze(relay) {
  relay.worker.alive = false;
  relay.presence.noteWorkerSocketCount(0);
  relay.run(12_000);
  assert.equal(relay.cliOnline, false);
  assert.equal(relay.status(), 'processing');
  relay.worker.alive = true;
  relay.worker.nextBeat = relay.t.mono + 20_000;
  // 40 s: the row is past the short window, the gap between two sweep ticks
  // stays under the old clock guard's 60 s.
  relay.freeze(40_000);
}

test('a worker back during the freeze after the CLI went offline: the sweep skips in the grace and its turn stays', () => {
  const relay = createRelay();
  relay.claim();
  relay.run(5_000);
  workerBackDuringFreeze(relay);
  assert.equal(relay.status(), 'processing');
  relay.run(5 * MINUTE);
  assert.equal(relay.status(), 'processing');
});

test('the same with the cap spent: the late sweep tick reads the waiting heartbeat first, and the turn stays', () => {
  const relay = createRelay();
  relay.claim();
  relay.run(5_000);
  assert.equal(endlessStalls(relay, 7), null);
  relay.run(31_000);
  assert.equal(relay.stallClock.inGrace(), false);
  workerBackDuringFreeze(relay);
  assert.equal(relay.stallClock.inGrace(), false, 'no grace left');
  assert.equal(relay.status(), 'processing');
  relay.run(5 * MINUTE);
  assert.equal(relay.status(), 'processing');
});

// The worker recycle for a session that is never quiet: a stale worker whose
// CLI child runs is recycled at the next safe point between two turns
// (worker-recycle-service.mjs, the header), never under a turn, a background
// task or a compaction, and what the session is stays as it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionActivityTracker } from './session-activity-tracker.mjs';
import { createWorkerRecycleService } from './worker-recycle-service.mjs';
import { createWorkerReplacement, createWorkerReplacementFence } from './worker-replacement.mjs';

const RELAY = '0.9.21+0123456789ab';
const OLD = '0.9.20+fedcba987654';
const START = Date.parse('2026-12-24T12:00:00.000Z');
const LONG_AGO = new Date(START - 3_600_000).toISOString();
const IDLE = { releasable: true, cliAlive: true };

function createClock(start = START) {
  let current = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      const timer = { id, at: current + Math.max(0, Number(ms) || 0), fn, unref() { return this; } };
      timers.set(id, timer);
      return timer;
    },
    clearTimeout: (timer) => { if (timer) timers.delete(timer.id); },
    async advance(ms) {
      const target = current + ms;
      for (;;) {
        const due = Array.from(timers.values()).filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due.id);
        current = Math.max(current, due.at);
        due.fn();
        await flush();
      }
      current = target;
      await flush();
    },
  };
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function worker(sid, extra = {}) {
  return { sdkSessionId: sid, pid: 100, status: 'ready', kind: 'claude', buildId: OLD, startedAt: LONG_AGO, steering: { ...IDLE }, ...extra };
}

// A session with a turn now and then: `turn` (the relay's processing row),
// `activity` (the tracker's view), `lastActivityAt` (the last delivery or
// turn end), all set by the test as the session runs.
function setup({ workers = [], options = {}, stop = null, launch = null } = {}) {
  const clock = createClock();
  const registry = new Map(workers.map((entry) => [entry.sdkSessionId, entry]));
  const session = { turn: false, activity: null, lastActivityAt: null };
  const calls = [];
  const logs = [];
  let nextPid = 500;
  const fence = options.fence || createWorkerReplacementFence();
  const service = createWorkerRecycleService({
    relayBuildId: RELAY,
    listWorkers: () => Array.from(registry.values()),
    getWorker: (sid) => registry.get(sid) || null,
    hasRunningTurn: () => session.turn,
    hasHeartbeated: () => true,
    quietSince: () => session.lastActivityAt,
    describeActivity: () => session.activity,
    stopWorker: async (sid) => {
      calls.push(['stop', sid, clock.now()]);
      if (stop) return stop(sid, { registry });
      registry.delete(sid);
      return { ok: true };
    },
    launchWorker: async (sid) => {
      calls.push(['launch', sid, clock.now()]);
      if (launch) return launch(sid, { registry });
      nextPid += 1;
      registry.set(sid, worker(sid, { pid: nextPid, buildId: RELAY }));
      return { ok: true };
    },
    fence,
    now: clock.now,
    setTimeoutImpl: clock.setTimeout,
    clearTimeoutImpl: clock.clearTimeout,
    minStartGapMs: 0,
    logger: { log: (line) => logs.push(line), warn: () => {} },
    ...options,
  });
  return { service, clock, registry, session, calls, logs, fence };
}

// A relay with one busy session, driven by what drives it in production and
// nothing else: the service's start (the deploy's relay restart), its own
// interval and settle timers, the response route's noteTurnEnd and the
// heartbeat route's noteHeartbeat. The queue is a real one (applySchema), the
// tracker the real one over it, the fence the real one. The worker claims a
// pending row whenever it is free and not fenced: when a prompt arrives,
// right after its turn's end is recorded (the worst case: before anything
// else can run), and when it starts. Its snapshot reaches the relay only on
// its 10 s heartbeat (no pulses: the worst case). `cliTurnMs` gives every
// relay turn a turn of the CLI's own right after its end (a background task
// that settled late in the turn, its notification run as a turn): no row,
// the snapshot says 'turn', and the worker claims nothing until it ends.
// `taskMs` instead leaves a background task running for that long after
// each relay turn: the snapshot says 'background', and the worker goes on
// claiming prompts meanwhile.
function createRelaySim({ promptEveryMs, turnMs, startAtMs, heartbeatPhaseMs = 7_000, untilMs = 3_600_000, cliTurnMs = 0, taskMs = 0, maxPrompts = Infinity }) {
  const clock = createClock();
  const db = new Database(':memory:');
  applySchema(db);
  const SID = 'sid-sim';
  const CONV = 'conv-sim';
  const iso = (ms) => new Date(ms).toISOString();
  const tracker = createSessionActivityTracker({ db, now: clock.now, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout, logger: { log() {}, warn() {} } });
  const fence = createWorkerReplacementFence();
  const proc = { pid: 100, buildId: OLD, alive: true, turn: null, cliTurn: null, task: null };
  const registry = new Map();
  const claims = [];
  const cliTurns = [];
  const stops = [];
  const problems = [];
  let lastActivityAt = null;
  let nextPid = 500;
  let promptCount = 0;
  const register = () => registry.set(SID, { sdkSessionId: SID, conversationId: CONV, pid: proc.pid, status: 'ready', kind: 'claude', buildId: proc.buildId, startedAt: iso(clock.now()), steering: registry.get(SID)?.steering });
  const snapshot = () => {
    if (proc.turn || proc.cliTurn) return { releasable: false, releaseHold: 'turn', cliAlive: true };
    if (proc.task) return { releasable: false, releaseHold: 'background', backgroundTaskCount: 1, cliAlive: true };
    return { releasable: true, cliAlive: true };
  };
  register();
  registry.set(SID, { ...registry.get(SID), steering: snapshot() });
  let service = null;

  function tryClaim() {
    if (!proc.alive || proc.turn || proc.cliTurn) return;
    if (fence.isHeld(SID, proc.pid)) return;
    const row = db.prepare(`SELECT id FROM queue WHERE conversation_id = ? AND status = 'pending' ORDER BY timestamp, id LIMIT 1`).get(CONV);
    if (!row) return;
    db.prepare(`UPDATE queue SET status = 'processing', processing_at = ?, owner_sdk_session_id = ? WHERE id = ?`).run(iso(clock.now()), SID, row.id);
    claims.push({ id: row.id, pid: proc.pid, at: clock.now() });
    lastActivityAt = clock.now();
    const turn = { id: row.id, pid: proc.pid };
    proc.turn = turn;
    clock.setTimeout(() => {
      if (proc.turn !== turn) return;
      db.prepare(`UPDATE queue SET status = 'done' WHERE id = ?`).run(row.id);
      proc.turn = null;
      lastActivityAt = clock.now();
      if (taskMs > 0 && !proc.task) {
        const task = { pid: proc.pid };
        proc.task = task;
        clock.setTimeout(() => { if (proc.task === task) proc.task = null; }, taskMs);
      }
      // The response route: the turn's end.
      void service?.noteTurnEnd(SID);
      if (cliTurnMs > 0) {
        // The CLI opens its own turn at once; the worker asks for nothing.
        const own = { pid: proc.pid, from: clock.now(), done: false };
        proc.cliTurn = own;
        cliTurns.push(own);
        clock.setTimeout(() => {
          if (proc.cliTurn !== own) return;
          own.done = true;
          proc.cliTurn = null;
          lastActivityAt = clock.now();
          void service?.noteTurnEnd(SID);
          tryClaim();
        }, cliTurnMs);
        return;
      }
      // The worker asks for more.
      tryClaim();
    }, turnMs);
  }

  function prompt() {
    promptCount += 1;
    db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES (?, ?, 'go on', 'pending', ?)`)
      .run(`q-${String(promptCount).padStart(4, '0')}`, CONV, iso(clock.now()));
    tryClaim();
    if (promptCount < maxPrompts && clock.now() + promptEveryMs < START + untilMs) clock.setTimeout(prompt, promptEveryMs);
  }

  function heartbeat() {
    const entry = registry.get(SID);
    if (proc.alive && entry && entry.pid === proc.pid) {
      const next = snapshot();
      const changed = JSON.stringify(entry.steering ?? null) !== JSON.stringify(next);
      if (changed) registry.set(SID, { ...entry, steering: next });
      void service?.noteHeartbeat(SID, { pid: proc.pid, changed });
    }
    if (clock.now() + 10_000 < START + untilMs) clock.setTimeout(heartbeat, 10_000);
  }

  service = createWorkerRecycleService({
    relayBuildId: RELAY,
    listWorkers: () => Array.from(registry.values()),
    getWorker: (sid) => registry.get(sid) || null,
    hasRunningTurn: (sid) => db.prepare(`SELECT COUNT(*) AS n FROM queue WHERE owner_sdk_session_id = ? AND status = 'processing'`).get(sid).n > 0,
    hasHeartbeated: () => true,
    quietSince: () => lastActivityAt,
    describeActivity: () => tracker.describe(CONV),
    hasQueuedPrompt: () => Boolean(db.prepare(`SELECT 1 FROM queue WHERE conversation_id = ? AND status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) LIMIT 1`).get(CONV, iso(clock.now()))),
    stopWorker: async (sid) => {
      if (proc.turn) problems.push(`stopped mid-turn at ${clock.now() - START}`);
      if (proc.cliTurn) problems.push(`stopped in the CLI's own turn at ${clock.now() - START}`);
      if (proc.task) problems.push(`stopped under a background task at ${clock.now() - START}`);
      stops.push({ at: clock.now(), pid: proc.pid });
      proc.alive = false;
      registry.delete(sid);
      return { ok: true };
    },
    launchWorker: async () => {
      nextPid += 1;
      Object.assign(proc, { pid: nextPid, buildId: RELAY, alive: true, turn: null, cliTurn: null, task: null });
      register();
      registry.set(SID, { ...registry.get(SID), steering: snapshot() });
      return { ok: true };
    },
    fence,
    now: clock.now,
    setTimeoutImpl: clock.setTimeout,
    clearTimeoutImpl: clock.clearTimeout,
    minStartGapMs: 0,
    logger: { log() {}, warn() {} },
  });

  async function run() {
    clock.setTimeout(prompt, 0);
    clock.setTimeout(heartbeat, heartbeatPhaseMs);
    clock.setTimeout(() => service.start(), startAtMs);
    // The new worker asks for work once its launch is done (its hello).
    const ask = () => { tryClaim(); if (clock.now() + 1_000 < START + untilMs) clock.setTimeout(ask, 1_000); };
    clock.setTimeout(ask, 500);
    await clock.advance(untilMs);
    service.stop();
    const rows = db.prepare(`SELECT id, status FROM queue ORDER BY id`).all();
    db.close();
    return { claims, stops, problems, rows, cliTurns, fence };
  }
  return { run };
}

function assertExactlyOnce(result, label) {
  const byId = new Map();
  for (const claim of result.claims) byId.set(claim.id, (byId.get(claim.id) || 0) + 1);
  const doubled = [...byId].filter(([, n]) => n !== 1);
  assert.deepEqual(doubled, [], `${label}: every prompt claimed once`);
  const lost = result.rows.filter((row) => !byId.has(row.id) && row.status !== 'pending');
  assert.deepEqual(lost, [], `${label}: nothing lost`);
}

const PHASES = [0, 3_000, 7_000, 9_500];

test('a busy session (a 20 s turn every 30 s, never 10 min quiet) is recycled within one turn plus a heartbeat of the relay start, whatever the start offset and heartbeat phase; no manual sweep', async () => {
  const late = [];
  for (const heartbeatPhaseMs of PHASES) {
    for (let offset = 0; offset < 30; offset += 1) {
      const startAtMs = 60_000 + offset * 1_000;
      const result = await createRelaySim({ promptEveryMs: 30_000, turnMs: 20_000, startAtMs, heartbeatPhaseMs, untilMs: 10 * 60_000 }).run();
      const label = `offset ${offset} s, heartbeat phase ${heartbeatPhaseMs} ms`;
      assert.deepEqual(result.problems, [], label);
      assert.equal(result.stops.length, 1, `${label}: recycled once`);
      assert.equal(result.stops[0].pid, 100, `${label}: the old worker went`);
      const after = result.stops[0].at - (START + startAtMs);
      if (after > 20_000 + 10_000) late.push(`${label}: ${after} ms`);
      assertExactlyOnce(result, label);
      assert.ok(result.claims.some((claim) => claim.pid !== 100), `${label}: the new worker takes the next prompts`);
      assert.ok(result.claims.filter((claim) => claim.at > result.stops[0].at).every((claim) => claim.pid !== 100), `${label}: none to the old worker after its stop`);
    }
  }
  assert.deepEqual(late, [], 'each within one turn plus a heartbeat');
});

test('back to back (each prompt queued while the turn before runs): fenced at the first turn end after the relay start, recycled on the heartbeat after it, the queued prompt delivered once, by the new worker', async () => {
  for (const heartbeatPhaseMs of PHASES) {
    // A 20 s turn, a prompt every 15 s: the queue never runs dry.
    const label = `heartbeat phase ${heartbeatPhaseMs} ms`;
    const result = await createRelaySim({ promptEveryMs: 15_000, turnMs: 20_000, startAtMs: 5_000, heartbeatPhaseMs, untilMs: 5 * 60_000 }).run();
    assert.deepEqual(result.problems, [], label);
    assert.equal(result.stops.length, 1, label);
    const firstTurnEnd = START + 20_000;
    assert.ok(result.stops[0].at > firstTurnEnd - 1 && result.stops[0].at <= firstTurnEnd + 10_000, `${label}: within a heartbeat of the first turn end (${result.stops[0].at - firstTurnEnd} ms)`);
    const queued = result.claims[1];
    assert.equal(queued.id, 'q-0002', `${label}: the prompt queued at that turn end`);
    assert.notEqual(queued.pid, 100, `${label}: claimed by the new worker`);
    assert.equal(result.claims.filter((claim) => claim.pid === 100).length, 1, `${label}: the old worker ran only the first turn`);
    assertExactlyOnce(result, label);
  }
});

test('a turn the CLI runs of its own right after a relay turn (a task that settled late, its notification) is never cut: with no prompt queued, and back to back, where the fence comes down and the old worker takes the queued prompt once', async () => {
  for (const heartbeatPhaseMs of PHASES) {
    for (const [name, promptEveryMs] of [['no prompt queued', 40_000], ['back to back', 15_000]]) {
      const label = `${name}, heartbeat phase ${heartbeatPhaseMs} ms`;
      const result = await createRelaySim({ promptEveryMs, turnMs: 20_000, cliTurnMs: 8_000, startAtMs: 5_000, heartbeatPhaseMs, untilMs: 6 * 60_000 }).run();
      assert.deepEqual(result.problems, [], label);
      assert.equal(result.stops.length, 1, `${label}: recycled once, after the CLI's own turn`);
      const oldTurns = result.cliTurns.filter((own) => own.pid === 100);
      assert.ok(oldTurns.length >= 1 && oldTurns.every((own) => own.done), `${label}: the old worker's own turns all ran to their end`);
      assertExactlyOnce(result, label);
      assert.deepEqual(result.fence.list(), [], `${label}: no fence left up`);
    }
  }
});

test('back to back with a background task left running after each turn: the fence raised at the turn end comes down on the heartbeat that shows the task, and the old worker takes the queued prompt, once', async () => {
  for (const heartbeatPhaseMs of PHASES) {
    const label = `heartbeat phase ${heartbeatPhaseMs} ms`;
    // Six prompts: while they last a heartbeat may show a task after every
    // turn end (no safe point); once they ran out the worker goes.
    const result = await createRelaySim({ promptEveryMs: 15_000, turnMs: 20_000, taskMs: 30_000, startAtMs: 5_000, heartbeatPhaseMs, untilMs: 5 * 60_000, maxPrompts: 6 }).run();
    assert.deepEqual(result.problems, [], label);
    assert.equal(result.stops.length, 1, `${label}: recycled once, after the task`);
    assert.ok(result.stops[0].at >= START + 20_000 + 30_000, `${label}: not before the task ended`);
    const second = result.claims.find((claim) => claim.id === 'q-0002');
    assert.equal(second.pid, 100, `${label}: the old worker took it`);
    assert.ok(second.at > START + 20_000 && second.at <= START + 30_000 + 1_000, `${label}: on the heartbeat after the turn end (${second.at - START - 20_000} ms)`);
    assert.ok(result.claims.filter((claim) => claim.at > result.stops[0].at).every((claim) => claim.pid !== 100), `${label}: none to the old worker after its stop`);
    assertExactlyOnce(result, label);
  }
});

test('a pending row nobody claimed is no turn: with the real tracker (which counts it as running_turn) an idle stale worker is recycled', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = createClock();
  const tracker = createSessionActivityTracker({ db, now: clock.now, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout, logger: { log() {}, warn() {} } });
  db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES ('q-1', 'conv-1', 'hi', 'pending', ?)`).run(new Date(START).toISOString());
  assert.equal(tracker.describe('conv-1').state, 'running_turn', 'the tracker counts the queued row');
  const app = setup({ workers: [worker('sid-pending')], options: { describeActivity: () => tracker.describe('conv-1'), hasQueuedPrompt: () => true } });
  app.session.lastActivityAt = START - 1_000;
  await app.service.sweep();
  assert.deepEqual(app.calls.map(([step]) => step), ['stop', 'launch'], 'recycled, no settle with a prompt queued');
  assert.deepEqual(app.logs.filter((line) => line.includes('recycled')), [
    `[worker-recycle] recycled sid-pending from=${OLD} to=${RELAY} reason=queued pid 100→501`,
  ]);
  db.close();
});

test('after a turn end the snapshot is believed only from the next heartbeat on: idle or \'turn\' before it, the worker waits; with a prompt queued it is fenced until then', async () => {
  for (const before of [{ ...IDLE }, { releasable: false, releaseHold: 'turn', cliAlive: true }]) {
    const label = before.releaseHold ? 'a turn snapshot' : 'an idle snapshot';
    const queued = { value: false };
    const app = setup({ workers: [worker('sid-lag', { steering: before })], options: { hasQueuedPrompt: () => queued.value } });
    app.session.lastActivityAt = START - 60_000;
    // The relay's turn row runs; the snapshot is the one from before it.
    app.session.turn = true;
    app.service.start();
    await app.clock.advance(0);
    assert.deepEqual(app.calls, [], `${label}: under the turn`);
    app.session.turn = false;
    queued.value = true;
    await app.service.noteTurnEnd('sid-lag');
    assert.deepEqual(app.calls, [], `${label}: not at the turn end`);
    assert.deepEqual(app.service.status().waiting, [{ sdkSessionId: 'sid-lag', hold: 'turn' }], `${label}: waits for a heartbeat`);
    assert.equal(app.fence.isHeld('sid-lag', 100), true, `${label}: fenced, a prompt is queued`);
    await app.clock.advance(60_000);
    assert.deepEqual(app.calls, [], `${label}: no sweep lets it go without a heartbeat`);
    assert.equal(app.fence.isHeld('sid-lag', 100), false, `${label}: the fence comes down when no heartbeat comes`);
    // A heartbeat from another process does not count.
    await app.service.noteHeartbeat('sid-lag', { pid: 999 });
    assert.deepEqual(app.calls, [], `${label}: another pid's beat`);
    // The heartbeat after the end, unchanged: a turn snapshot holds, an
    // idle one lets it go.
    await app.service.noteHeartbeat('sid-lag', { pid: 100, changed: false });
    if (before.releaseHold) {
      assert.deepEqual(app.calls, [], `${label}: the CLI still runs a turn`);
      assert.deepEqual(app.service.status().waiting, [{ sdkSessionId: 'sid-lag', hold: 'turn' }]);
      app.registry.set('sid-lag', worker('sid-lag'));
      await app.service.noteHeartbeat('sid-lag', { pid: 100, changed: true });
    }
    assert.deepEqual(app.calls.map(([step]) => step), ['stop', 'launch'], label);
    app.service.stop();
  }
});

test('a turn end with a prompt queued: fenced at once; the next heartbeat recycles an idle worker (the new one takes the prompt) or lowers the fence for a busy one (the old one takes it)', async () => {
  for (const after of ['idle', 'background', 'turn']) {
    const app = setup({ workers: [worker('sid-q', { steering: { releasable: false, releaseHold: 'turn', cliAlive: true } })], options: { hasQueuedPrompt: () => true } });
    app.session.lastActivityAt = START - 60_000;
    app.service.start();
    await app.clock.advance(0);
    const claim = (pid) => !app.fence.isHeld('sid-q', pid);
    await app.service.noteTurnEnd('sid-q');
    assert.equal(claim(100), false, `${after}: the old worker cannot claim before the heartbeat`);
    const steering = after === 'idle' ? { ...IDLE } : { releasable: false, releaseHold: after, cliAlive: true, ...(after === 'background' ? { backgroundTaskCount: 1 } : {}) };
    app.registry.set('sid-q', worker('sid-q', { steering }));
    const beat = app.service.noteHeartbeat('sid-q', { pid: 100, changed: true });
    if (after === 'idle') {
      assert.equal(claim(100), false, 'idle: the old worker stays fenced, its recycle took the fence over');
      await beat;
      assert.deepEqual(app.calls.map(([step]) => step), ['stop', 'launch']);
      assert.equal(claim(501), true, 'the new worker claims');
    } else {
      assert.equal(claim(100), true, `${after}: the fence came down at once, the old worker claims`);
      await beat;
      assert.deepEqual(app.calls, [], `${after}: not stopped`);
    }
    assert.deepEqual(app.fence.list(), [], `${after}: no fence left up`);
    app.service.stop();
  }
});

test('never under a turn, a background task or Monitor, or a compaction; the task\'s end lets it go', async () => {
  const cases = [
    // The relay's processing row, the snapshot still idle (it lags a pulse).
    ['row', (s) => { s.turn = true; }, {}, 'turn'],
    // A background task or Monitor, seen by the tracker only.
    ['tracker-task', (s) => { s.activity = { state: 'background_only' }; }, {}, 'background'],
    ['tracker-task-count', (s) => { s.activity = { state: 'running_turn', runningTaskCount: 1 }; }, {}, 'background'],
    // A background task the snapshot names.
    ['snapshot-task', () => {}, { steering: { releasable: false, releaseHold: 'background', backgroundTaskCount: 1, cliAlive: true } }, 'background'],
    ['compaction', () => {}, { steering: { releasable: false, releaseHold: 'compaction', cliAlive: true } }, 'compaction'],
  ];
  for (const [name, arrange, extra, hold] of cases) {
    const app = setup({ workers: [worker(`sid-${name}`, extra)] });
    app.session.lastActivityAt = START - 60_000;
    arrange(app.session);
    await app.service.sweep();
    await app.clock.advance(30 * 60_000);
    await app.service.sweep();
    assert.deepEqual(app.calls, [], `${name}: nothing stopped`);
    assert.deepEqual(app.service.status().waiting, [{ sdkSessionId: `sid-${name}`, hold }], name);
    // It ends: the next sweep recycles.
    app.session.turn = false;
    app.session.activity = { state: 'idle' };
    app.registry.set(`sid-${name}`, worker(`sid-${name}`));
    await app.service.sweep();
    assert.deepEqual(app.calls.map(([step]) => step), ['stop', 'launch'], `${name}: recycled after it ended`);
  }
});

test('a task\'s output counts as activity: the settle restarts from it', async () => {
  const app = setup({ workers: [worker('sid-output')] });
  app.session.lastActivityAt = START - 60_000;
  app.session.activity = { state: 'idle', lastActivityAt: START - 2_000 };
  await app.service.sweep();
  assert.deepEqual(app.service.status().waiting, [{ sdkSessionId: 'sid-output', hold: 'settle' }]);
  await app.clock.advance(3_000);
  await app.service.sweep();
  assert.deepEqual(app.calls.map(([step]) => step), ['stop', 'launch']);
});

test('an ask card that waits without blocking does not hold; a question the running turn waits on does', async () => {
  // An async ask (or a plan stub) is a pending card and nothing else: the
  // turn that asked it has ended, and the answer comes as a new message.
  const app = setup({ workers: [worker('sid-async-ask'), worker('sid-blocked', { pid: 101, steering: { releasable: false, releaseHold: 'question', cliAlive: true } })] });
  app.session.lastActivityAt = START - 60_000;
  await app.service.sweep();
  assert.deepEqual(app.calls.map(([step, sid]) => `${step}:${sid}`), ['stop:sid-async-ask', 'launch:sid-async-ask']);
  assert.deepEqual(app.service.status().waiting, [{ sdkSessionId: 'sid-blocked', hold: 'question' }]);
  await app.clock.advance(24 * 3_600_000);
  await app.service.sweep();
  assert.equal(app.calls.length, 2, 'a blocked question holds for as long as it is open');
});

test('a prompt that arrives during the recycle is delivered once, to the new worker', async () => {
  // The delivery path as worker-socket-delivery.mjs asks it: a worker gets a
  // row only while the fence is down for its pid, and a claimed row is gone.
  const queue = [];
  const delivered = [];
  let releaseStop;
  const stopGate = new Promise((resolve) => { releaseStop = resolve; });
  const app = setup({
    workers: [worker('sid-race')],
    stop: async (sid, { registry }) => { await stopGate; registry.delete(sid); return { ok: true }; },
  });
  const claim = (pid) => {
    if (app.fence.isHeld('sid-race', pid)) return null;
    const row = queue.shift() || null;
    if (row) delivered.push([row, pid]);
    return row;
  };
  app.session.lastActivityAt = START - 60_000;
  const sweeping = app.service.sweep();
  // The prompt arrives after the holds passed and while the stop runs: the
  // old worker asks for it and gets nothing.
  queue.push('prompt-1');
  assert.equal(claim(100), null, 'the old pid gets no row');
  releaseStop();
  await sweeping;
  const newPid = app.registry.get('sid-race').pid;
  assert.notEqual(newPid, 100, 'the old process is gone, the session has a new one');
  assert.equal(claim(newPid), 'prompt-1');
  assert.equal(claim(newPid), null, 'once');
  assert.deepEqual(delivered, [['prompt-1', newPid]]);
});

test('a prompt queued when the safe point is reached does not hold: recycled first, then delivered to the new worker', async () => {
  // The relay's queue has a pending row (not claimed: no processing row);
  // the worker has not asked for it yet.
  const app = setup({ workers: [worker('sid-queued')] });
  app.session.lastActivityAt = START - 60_000;
  const sweeping = app.service.sweep();
  assert.equal(app.fence.isHeld('sid-queued', 100), true, 'fenced before the first await');
  await sweeping;
  assert.deepEqual(app.calls.map(([step]) => step), ['stop', 'launch']);
  assert.equal(app.fence.isHeld('sid-queued', app.registry.get('sid-queued').pid), false);
});

test('the hold is in status().waiting for the session reads; a fresh worker has none', async () => {
  const app = setup({ workers: [worker('sid-held', { steering: { releasable: false, releaseHold: 'background', cliAlive: true } }), worker('sid-fresh', { pid: 300, buildId: RELAY })] });
  await app.service.sweep();
  assert.deepEqual(app.service.status().waiting, [{ sdkSessionId: 'sid-held', hold: 'background' }]);
});

test('the session stays what it was: same session id relaunched; subscriptions, schedules, keep awake, mode, model, effort, project, group and title untouched', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const at = '2026-12-24T11:00:00.000Z';
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, preferred_relay_mode, preferred_model, preferred_reasoning_effort, group_id, project_ref_json, keep_awake)
    VALUES ('conv-1', 'Busy agent', ?, ?, 'autopilot', 'opus', 'medium', 'grp_1', '{"projectId":"prj_1","sliceId":"slc_1"}', 1)`).run(at, at);
  db.prepare(`INSERT INTO runtime_sessions (conversation_id, runtime_key, created_at, last_used_at) VALUES ('conv-1', 'sid-keep', ?, ?)`).run(at, at);
  db.prepare(`INSERT INTO relay_event_subscriptions (id, watcher_conversation_id, scope, events_json, created_at) VALUES ('sub-1', 'conv-1', 'all', '["turn_end"]', ?)`).run(at);
  db.prepare(`INSERT INTO relay_schedules (id, conversation_id, created_by_conversation_id, text, created_at) VALUES ('sch-1', 'conv-1', 'conv-1', 'check in', ?)`).run(at);
  const dump = () => ['conversations', 'runtime_sessions', 'relay_event_subscriptions', 'relay_schedules']
    .map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = JSON.stringify(dump());

  // The runtime's replacement (worker-replacement.mjs) under the recycle.
  const registry = new Map([['sid-keep', worker('sid-keep', { pid: 88 })]]);
  const ensured = [];
  const replacement = createWorkerReplacement({
    registry: { getWorker: (sid) => registry.get(sid) || null, removeWorker: (sid) => registry.delete(sid) },
    supervisor: {
      markKilled: () => {},
      cancelPendingStart: async () => {},
      clearRestartSchedule: () => {},
      resetHealth: () => {},
      ensureWorker: async (sid, options) => {
        ensured.push([sid, options]);
        registry.set(sid, worker(sid, { pid: 901, buildId: RELAY }));
        return { ok: true };
      },
    },
    stopSessionWorkerProcesses: async () => ({ ok: true, pids: [88] }),
    isProcessAlive: () => false,
    readProcessIdentity: async () => null,
    logger: { warn() {} },
  });
  const service = createWorkerRecycleService({
    relayBuildId: RELAY,
    listWorkers: () => Array.from(registry.values()),
    getWorker: (sid) => registry.get(sid) || null,
    hasHeartbeated: () => true,
    quietSince: () => START - 60_000,
    describeActivity: () => ({ state: 'idle' }),
    stopWorker: replacement.stopWorker,
    launchWorker: replacement.launchWorker,
    fence: replacement.fence,
    now: () => START,
    minStartGapMs: 0,
    logger: { log() {}, warn() {} },
  });
  await service.sweep();
  // The same session id: the new worker resumes the CLI session, no new one.
  assert.deepEqual(ensured, [['sid-keep', { allowProcessReuse: false }]]);
  assert.equal(registry.get('sid-keep').buildId, RELAY);
  assert.equal(JSON.stringify(dump()), before, 'every row as it was');
  const conv = db.prepare('SELECT keep_awake, preferred_relay_mode, preferred_model, preferred_reasoning_effort, group_id, title FROM conversations').get();
  assert.deepEqual({ ...conv }, { keep_awake: 1, preferred_relay_mode: 'autopilot', preferred_model: 'opus', preferred_reasoning_effort: 'medium', group_id: 'grp_1', title: 'Busy agent' });
  db.close();
});

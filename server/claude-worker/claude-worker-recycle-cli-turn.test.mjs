// The worker recycle against the real Claude session runner: a background
// task that settles late in a relay turn, then the CLI's own turn for its
// notification. The relay holds the snapshot of the worker's last heartbeat
// (a mid-turn one, task count 0, no continuation row yet) when the relay
// turn ends; that snapshot must not let the recycle stop the worker before
// the worker's next heartbeat (worker-recycle-service.mjs, noteHeartbeat).
import test from 'node:test';
import assert from 'node:assert/strict';

import { createWorkerRecycleService } from '../services/worker-recycle-service.mjs';
import { createWorkerReplacementFence } from '../services/worker-replacement.mjs';
import {
  assistantText,
  backgroundTasksMessage,
  baseMessage,
  initMessage,
  makeApiStub,
  makeRunner,
  resultMessage,
  scriptedTurn,
  settled,
  taskNotificationMessage,
  waitFor,
} from './claude-session-test-harness.mjs';

const RELAY = '0.9.21+0123456789ab';
const OLD = '0.9.20+fedcba987654';
const START = Date.parse('2026-12-24T12:00:00.000Z');
const SID = 'conv-1';
const PID = 100;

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

// The relay around one runner: its turn row (set at a delivery or a
// continuation's registration, cleared by the turn's response, which calls
// noteTurnEnd like the response route), its queue of prompts not yet
// claimed, the worker registry entry the heartbeat fills, and the fence.
function createRelay() {
  const clock = createClock();
  const fence = createWorkerReplacementFence();
  const relay = { turn: null, lastActivityAt: START, queue: [], claims: [], stops: [], events: [] };
  let entry = { sdkSessionId: SID, conversationId: SID, pid: PID, status: 'ready', kind: 'claude', buildId: OLD, startedAt: new Date(START - 3_600_000).toISOString(), steering: null };
  let service = null;
  let runner = null;
  const stub = makeApiStub({
    routeResponses: {
      '/api/response': (body) => {
        relay.events.push(`response ${body.messageId}`);
        if (relay.turn === body.messageId) relay.turn = null;
        relay.lastActivityAt = clock.now();
        void service.noteTurnEnd(SID);
        return { ok: true };
      },
      '/api/continuation-turn': () => {
        relay.turn = 'cont-1';
        relay.events.push('continuation registered');
        return { messageId: 'cont-1', attemptId: 'attempt-cont-1' };
      },
    },
  });
  service = createWorkerRecycleService({
    relayBuildId: RELAY,
    listWorkers: () => (entry ? [entry] : []),
    getWorker: (sid) => (entry && sid === SID ? entry : null),
    hasRunningTurn: () => relay.turn !== null,
    hasHeartbeated: () => true,
    quietSince: () => relay.lastActivityAt,
    describeActivity: () => ({ state: relay.turn ? 'running_turn' : 'idle', runningTaskCount: 0, lastActivityAt: relay.lastActivityAt }),
    hasQueuedPrompt: () => relay.queue.length > 0,
    stopWorker: async () => {
      const state = runner.steeringState();
      relay.stops.push({ at: clock.now(), turnActive: state.turnActive, releaseHold: state.releaseHold, events: [...relay.events] });
      entry = null;
      return { ok: true };
    },
    launchWorker: async () => ({ ok: true }),
    fence,
    now: clock.now,
    setTimeoutImpl: clock.setTimeout,
    clearTimeoutImpl: clock.clearTimeout,
    minStartGapMs: 0,
    logger: { log() {}, warn() {} },
  });
  return {
    clock,
    fence,
    relay,
    service,
    stub,
    attach(value) { runner = value; },
    // The heartbeat route: the snapshot the worker sends now, then the recycle.
    async heartbeat() {
      if (!entry) return;
      const next = runner.steeringState();
      const changed = JSON.stringify(entry.steering) !== JSON.stringify(next);
      entry = { ...entry, steering: next };
      relay.events.push(`heartbeat ${next.releaseHold || 'idle'}`);
      await service.noteHeartbeat(SID, { pid: PID, changed });
      await flush();
    },
    // The worker's /api/pending: the fence refuses the process it holds.
    claim() {
      if (!entry || fence.isHeld(SID, entry.pid) || relay.queue.length === 0) return null;
      const id = relay.queue.shift();
      relay.claims.push({ id, pid: entry.pid });
      relay.turn = id;
      return id;
    },
  };
}

for (const queued of [false, true]) {
  test(`a stale worker is never stopped in the CLI's own turn after a late-settling background task (${queued ? 'a prompt queued' : 'no prompt queued'}); the task result reaches the relay`, async () => {
    const relayApp = createRelay();
    const { clock, fence, relay, service, stub } = relayApp;
    const turn = scriptedTurn({ echoPushes: true });
    const runner = makeRunner({ stub, startImpl: () => turn });
    relayApp.attach(runner);

    // The relay turn runs a background task; the relay starts (the deploy).
    relay.turn = 'q-1';
    const first = runner.handlePendingPayload({ message: { ...baseMessage } });
    turn.emit(initMessage('native-1'));
    turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'sleep 8' }]));
    service.start();
    await flush();
    await relayApp.heartbeat();
    // The task settles late in the turn; the last heartbeat of the turn says
    // 'turn' with no task, and nothing changes it before the turn's end.
    turn.emit(backgroundTasksMessage([]));
    await waitFor(() => runner.steeringState().backgroundTaskCount === 0, { label: 'task settled' });
    await relayApp.heartbeat();
    if (queued) relay.queue.push('q-2');
    turn.emit(assistantText('Started; I will be notified.'));
    turn.emit(resultMessage('Started; I will be notified.', 'native-1'));
    assert.equal(await first, true);
    await flush();
    assert.deepEqual(relay.stops, [], 'not at the turn end');
    if (queued) assert.equal(fence.isHeld(SID, PID), true, 'fenced at the turn end: the old worker cannot claim the queued prompt');
    assert.equal(relayApp.claim(), null, 'no claim at the turn end');

    // Past the settle, with no heartbeat since the turn end.
    await clock.advance(6_000);
    // An interval sweep in the gap (one runs every 15 s, any phase).
    await service.sweep();
    await flush();
    assert.deepEqual(relay.stops, [], 'not on the stale snapshot after the settle');

    // The CLI runs the notification as its own turn.
    turn.emit(taskNotificationMessage('bash-1'));
    turn.emit(initMessage('native-1'));
    await flush();
    await clock.advance(1_000);
    // Its first heartbeat after the turn end, before the continuation has a
    // row: busy, so no recycle, and the fence comes down; the old worker
    // takes the queued prompt.
    await relayApp.heartbeat();
    assert.notEqual(relay.events.at(-1), 'heartbeat idle', 'the worker reports itself busy');
    assert.deepEqual(relay.stops, [], 'not in the CLI\'s own turn');
    assert.equal(fence.isHeld(SID, PID), false, 'no fence on a busy worker');
    let second = null;
    if (queued) {
      const id = relayApp.claim();
      assert.equal(id, 'q-2', 'the old worker took the queued prompt');
      second = id;
    }
    turn.emit(assistantText('All three runs passed.'));
    await waitFor(() => relay.events.includes('continuation registered'), { label: 'continuation registered' });
    turn.emit(resultMessage('All three runs passed.', 'native-1'));
    const continuation = await waitFor(
      () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
      { label: 'continuation response' },
    );
    assert.equal(continuation.body.text, 'All three runs passed.', 'the task result reached the relay');
    await flush();
    assert.deepEqual(relay.stops, [], 'not at the continuation end before a heartbeat');

    if (second) {
      const delivered = runner.handlePendingPayload({ message: { ...baseMessage, id: second, text: 'next' } });
      await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
      await relayApp.heartbeat();
      assert.deepEqual(relay.stops, [], 'not under the queued prompt\'s turn');
      turn.emit(assistantText('next answer'));
      turn.emit(resultMessage('next answer', 'native-1'));
      assert.equal(await delivered, true);
      await flush();
    }

    // The next heartbeat finds it idle: recycled, once, between turns.
    await clock.advance(10_000);
    await relayApp.heartbeat();
    await waitFor(() => relay.stops.length === 1, { label: 'recycled' });
    assert.equal(relay.stops[0].turnActive, false, 'stopped between turns');
    assert.ok(relay.stops[0].events.includes('response cont-1'), 'after the CLI\'s own turn ended');
    if (queued) {
      assert.deepEqual(relay.claims, [{ id: 'q-2', pid: PID }], 'the queued prompt went to the old worker, once');
      assert.ok(relay.stops[0].events.includes('response q-2'), 'after its turn');
    } else {
      assert.deepEqual(relay.claims, []);
    }
    service.stop();
    turn.endInput();
    await settled(runner);
  });
}

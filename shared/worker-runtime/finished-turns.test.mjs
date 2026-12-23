import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FINISHED_TURN_FIRST_RETRY_MS,
  FINISHED_TURN_MAX_RETRY_MS,
  FINISHED_TURN_REQUEST_TIMEOUT_MS,
  createFinishedTurnStore,
} from './finished-turns.mjs';

function httpError(status, detail = '') {
  return Object.assign(new Error(`HTTP ${status} /api/response${detail ? `: ${detail}` : ''}`), { status, detail });
}

// A relay whose answers to /api/response are scripted one by one (an Error is
// thrown, anything else answered); the timers are held, fired by hand.
function setup({ answers = [], ...options } = {}) {
  const calls = [];
  const timers = [];
  const state = { clock: 1_000_000 };
  const store = createFinishedTurnStore({
    api: async (method, routePath, body) => {
      calls.push({ method, routePath, body });
      const answer = answers.length ? answers.shift() : { ok: true };
      if (answer instanceof Error) throw answer;
      return answer;
    },
    now: () => state.clock,
    setTimeoutImpl: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeoutImpl: (timer) => { if (timer) timer.cleared = true; },
    ...options,
  });
  async function fireNext() {
    const timer = timers.find((entry) => !entry.cleared && !entry.fired);
    assert.ok(timer, 'a retry is scheduled');
    timer.fired = true;
    timer.fn();
    await new Promise((resolve) => setImmediate(resolve));
    return timer.ms;
  }
  const pending = () => timers.filter((entry) => !entry.cleared && !entry.fired);
  return { store, calls, timers, state, fireNext, pending };
}

const result = (id, attemptId = 'att-1') => ({ messageId: id, conversationId: 'conv-fixture', text: 'done', attemptId });

test('a result the relay cannot store is kept and posted again until it is taken, and never requeued', async () => {
  const { store, calls, fireNext, pending } = setup({
    answers: [httpError(500, 'SQLITE_FULL'), httpError(500), httpError(503, 'RELAY_STORAGE_HOLD'), { ok: true }],
  });
  assert.equal(await store.post(result('q-1')), 'kept');
  assert.deepEqual(store.heldIds(), ['q-1']);
  const delays = [];
  delays.push(await fireNext());
  delays.push(await fireNext());
  assert.deepEqual(store.heldIds(), ['q-1'], 'still held after the 503');
  delays.push(await fireNext());
  assert.deepEqual(delays, [FINISHED_TURN_FIRST_RETRY_MS, FINISHED_TURN_FIRST_RETRY_MS * 2, FINISHED_TURN_FIRST_RETRY_MS * 4]);
  assert.equal(calls.length, 4, 'one post more after each failure');
  assert.ok(calls.every((call) => call.routePath === '/api/response'), 'no /api/requeue');
  assert.deepEqual(store.heldIds(), []);
  assert.equal(pending().length, 0, 'nothing left to retry');
  assert.equal(store.has('q-1'), true, 'kept for a later delivery of the same row');
});

test('the backoff stops growing at its cap, and a network error counts like a 5xx', async () => {
  const fetchFailed = new TypeError('fetch failed');
  const { store, fireNext } = setup({ answers: Array.from({ length: 12 }, () => fetchFailed) });
  assert.equal(await store.post(result('q-net')), 'kept');
  let last = 0;
  for (let index = 0; index < 10; index += 1) last = await fireNext();
  assert.equal(last, FINISHED_TURN_MAX_RETRY_MS);
  assert.deepEqual(store.heldIds(), ['q-net']);
});

test('a delivery of a held row posts the result under the new attempt and starts no turn', async () => {
  const { store, calls } = setup({ answers: [httpError(502)] });
  assert.equal(await store.post(result('q-2', 'att-old')), 'kept');
  assert.equal(store.redeliver({ id: 'q-2', attemptId: 'att-new' }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.attemptId, 'att-new');
  assert.equal(calls[1].body.text, 'done');
  assert.deepEqual(store.heldIds(), []);
  assert.equal(store.redeliver({ id: 'q-other', attemptId: 'att-x' }), false, 'an unknown row runs');
});

test('a taken result still answers a later delivery of its row', async () => {
  const { store, calls } = setup();
  assert.equal(await store.post(result('q-3')), 'published');
  assert.deepEqual(store.heldIds(), []);
  assert.equal(store.redeliver({ id: 'q-3', attemptId: 'att-2' }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.attemptId, 'att-2');
});

test('409 stale_attempt stops the posts; 404 and 410 too', async () => {
  for (const [error, outcome] of [[httpError(409, 'stale_attempt'), 'stale'], [httpError(404), 'gone'], [httpError(410), 'gone']]) {
    const { store, pending } = setup({ answers: [error] });
    assert.equal(await store.post(result('q-4')), outcome);
    assert.deepEqual(store.heldIds(), [], `${error.status}: not held`);
    assert.equal(pending().length, 0, `${error.status}: no retry`);
  }
});

test('a stale_attempt for a post that a newer delivery overtook goes again under the new attempt', async () => {
  let release = null;
  const calls = [];
  const store = createFinishedTurnStore({
    api: async (method, routePath, body) => {
      calls.push(body.attemptId);
      if (calls.length === 1) {
        await new Promise((resolve) => { release = resolve; });
        throw httpError(409, 'stale_attempt');
      }
      return { ok: true };
    },
  });
  const first = store.post(result('q-5', 'att-a'));
  await new Promise((resolve) => setImmediate(resolve));
  store.redeliver({ id: 'q-5', attemptId: 'att-b' });
  release();
  assert.equal(await first, 'published');
  assert.deepEqual(calls, ['att-a', 'att-b']);
  assert.deepEqual(store.heldIds(), []);
});

test('a refusal (another 4xx) rejects and is not kept', async () => {
  const { store, pending } = setup({ answers: [httpError(400, 'Empty response')] });
  await assert.rejects(store.post(result('q-6')), /400/);
  assert.deepEqual(store.heldIds(), []);
  assert.equal(pending().length, 0);
});

test('keep: false posts once and remembers only a taken result', async () => {
  const { store } = setup({ answers: [httpError(500), { ok: true }] });
  await assert.rejects(store.post(result('q-7'), { keep: false }), /500/);
  assert.equal(store.has('q-7'), false);
  assert.equal(await store.post(result('q-8'), { keep: false }), 'published');
  assert.equal(store.has('q-8'), true);
});

test('bounded: the newest entries, for the time limit', async () => {
  const { store, state } = setup({ maxEntries: 3, ttlMs: 60_000 });
  for (let index = 0; index < 5; index += 1) await store.post(result(`q-b${index}`));
  assert.equal(store.size(), 3);
  assert.equal(store.has('q-b0'), false);
  assert.equal(store.has('q-b4'), true);
  state.clock += 60_001;
  assert.equal(store.has('q-b4'), false);
  assert.equal(store.size(), 0);
});

test('retryNow posts every held result at once', async () => {
  const { store, calls } = setup({ answers: [httpError(503), httpError(503)] });
  await store.post(result('q-r1'));
  await store.post(result('q-r2'));
  store.retryNow();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 4);
  assert.deepEqual(store.heldIds(), []);
});

test('a post still in flight for a replaced entry stops when it fails; it posts no more of the old body', async () => {
  let failFirst = null;
  const calls = [];
  const timers = [];
  const store = createFinishedTurnStore({
    api: async (method, routePath, body) => {
      calls.push(body.text);
      if (calls.length === 1) {
        await new Promise((resolve, reject) => { failFirst = () => reject(httpError(503)); });
      }
      return { ok: true };
    },
    setTimeoutImpl: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    clearTimeoutImpl: () => {},
  });
  const first = store.post({ ...result('q-sup'), text: 'old' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await store.post({ ...result('q-sup'), text: 'new' }), 'published');
  failFirst();
  await first;
  for (const timer of timers.splice(0)) timer.fn();
  store.retryNow();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['old', 'new'], 'the old body is never posted again');
  assert.deepEqual(store.heldIds(), []);
});

test('without a limit of its own a post gives up on a relay that took it and never answers, and goes again', async () => {
  const limits = [];
  const controllers = [];
  let requests = 0;
  const { store, fireNext } = setup({
    api: async (method, routePath, body, options = {}) => {
      requests += 1;
      if (requests > 1) return { ok: true };
      return new Promise((resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal.reason));
      });
    },
    timeoutSignal: (ms) => {
      limits.push(ms);
      const controller = new AbortController();
      controllers.push(controller);
      return controller.signal;
    },
  });
  const first = store.post(result('q-hang'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(limits, [FINISHED_TURN_REQUEST_TIMEOUT_MS]);
  controllers[0].abort(new DOMException('The operation timed out.', 'TimeoutError'));
  assert.equal(await first, 'kept');
  await fireNext();
  assert.equal(requests, 2);
  assert.deepEqual(store.heldIds(), []);
});

test('neither retryNow nor a redelivery posts one result twice at once', async () => {
  const release = [];
  let inFlight = 0;
  let most = 0;
  const { store } = setup({
    api: async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => release.push(resolve));
      inFlight -= 1;
      return { ok: true };
    },
  });
  const posted = store.post(result('q-once'));
  await new Promise((resolve) => setImmediate(resolve));
  store.retryNow();
  store.retryNow();
  store.redeliver({ id: 'q-once', attemptId: 'att-1' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(most, 1);
  assert.equal(release.length, 1);
  release.shift()();
  assert.equal(await posted, 'published');
});

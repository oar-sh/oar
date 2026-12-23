import test from 'node:test';
import assert from 'node:assert/strict';
import { registerContinuationRow } from './continuation-registration.mjs';

function httpError(status) {
  return Object.assign(new Error(`HTTP ${status} /api/continuation-turn`), { status });
}

// A relay whose answers are scripted one by one (an Error is thrown, anything
// else answered), on a clock that only the pauses move.
function setup(answers, options = {}) {
  const state = { clock: 1_000, requests: 0, pauses: [], calls: [] };
  const run = registerContinuationRow({
    api: async (method, routePath, body) => {
      state.calls.push({ routePath, body });
      if (routePath !== '/api/continuation-turn') return { ok: true };
      state.requests += 1;
      const answer = answers.length ? answers.shift() : { messageId: 'q-row' };
      if (answer instanceof Error) throw answer;
      return answer;
    },
    body: { conversationId: 'conv-fixture', trigger: 'background_task' },
    retryDelayMs: 10,
    now: () => state.clock,
    sleep: async (ms) => { state.pauses.push(ms); state.clock += ms; },
    ...options,
  });
  return { state, run };
}

test('a relay that is away is asked again for the outage window, the pause doubling up to its cap', async () => {
  const { state, run } = setup([httpError(503), new TypeError('fetch failed'), httpError(500), httpError(502), { messageId: 'q-1', attemptId: 'att-1' }],
    { outageWindowMs: 60_000, outageMaxDelayMs: 40 });
  const result = await run;
  assert.equal(result.outcome, 'registered');
  assert.equal(result.response.messageId, 'q-1');
  assert.equal(state.requests, 5);
  assert.deepEqual(state.pauses, [10, 20, 40, 40]);
});

test('the outage ends at its window', async () => {
  const { state, run } = setup(Array.from({ length: 100 }, () => httpError(503)), { outageWindowMs: 100, outageMaxDelayMs: 40 });
  const result = await run;
  assert.equal(result.outcome, 'outage');
  assert.ok(result.outageMs >= 100);
  assert.ok(state.requests < 10);
});

test('a relay that answers without a row gets three tries, and so does an outage with window 0', async () => {
  for (const [answers, options] of [
    [[{}, httpError(400), null], { outageWindowMs: 60_000 }],
    [[httpError(503), httpError(503), httpError(503)], {}],
  ]) {
    const { state, run } = setup(answers, options);
    const result = await run;
    assert.equal(result.outcome, 'refused');
    assert.equal(state.requests, 3);
    assert.deepEqual(state.pauses, [10, 10], 'no pause after the last try');
  }
  const { state, run } = setup([{}, {}, {}], { pauseAfterLastRefusal: true });
  assert.equal((await run).outcome, 'refused');
  assert.deepEqual(state.pauses, [10, 10, 10], 'the Claude workers pause after it too');
});

test('abandoned between tries: no further request', async () => {
  let abandoned = false;
  const failures = [];
  const { state, run } = setup([httpError(503), { messageId: 'q-late' }], {
    outageWindowMs: 60_000,
    onFailure: (error) => { failures.push(error.status); abandoned = true; },
    isAbandoned: () => abandoned,
  });
  const result = await run;
  assert.equal(result.outcome, 'abandoned');
  assert.equal(state.requests, 1);
  assert.deepEqual(failures, [503]);
});

test('the hooks see each request and each outage pause with its start', async () => {
  const seen = [];
  const { run } = setup([httpError(503), httpError(503), { messageId: 'q-2' }], {
    outageWindowMs: 60_000,
    beforeRequest: () => seen.push('request'),
    onOutagePause: (since) => seen.push(`pause since ${since}`),
  });
  await run;
  assert.deepEqual(seen, ['request', 'pause since 1000', 'request', 'pause since 1000', 'request']);
});

test('every try carries the same idempotency key', async () => {
  const { state, run } = setup([httpError(503), {}, { messageId: 'q-3' }], { outageWindowMs: 60_000 });
  await run;
  const keys = state.calls.map((call) => call.body.operationId);
  assert.equal(keys.length, 3);
  assert.ok(keys[0]);
  assert.equal(new Set(keys).size, 1);
  assert.equal(state.calls[0].body.trigger, 'background_task');
});

test('a row made while the turn was abandoned is handed back, not used', async () => {
  let abandoned = false;
  const { state, run } = setup([{ messageId: 'q-orphan', attemptId: 'att-9' }], {
    beforeRequest: () => { abandoned = true; },
    isAbandoned: () => abandoned,
  });
  const result = await run;
  assert.equal(result.outcome, 'dropped');
  assert.deepEqual(state.calls.map((call) => call.routePath), ['/api/continuation-turn', '/api/requeue']);
  assert.deepEqual(state.calls[1].body, { messageId: 'q-orphan', attemptId: 'att-9' });
});

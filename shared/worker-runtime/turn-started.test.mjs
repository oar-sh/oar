import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TURN_STARTED_ROUTE,
  createTurnStartReporter,
  isToolStartAction,
} from './turn-started.mjs';

function httpError(status, detail = '') {
  return Object.assign(new Error(`HTTP ${status} ${TURN_STARTED_ROUTE}${detail ? `: ${detail}` : ''}`), { status, detail });
}

// A relay whose answers are scripted one by one (an Error is thrown, anything
// else answered); the retry timers are held and fired by hand.
function setup({ answers = [], ...options } = {}) {
  const calls = [];
  const timers = [];
  const logs = [];
  const reporter = createTurnStartReporter({
    api: async (method, routePath, body) => {
      calls.push({ method, routePath, body });
      const answer = answers.length ? answers.shift() : { ok: true };
      if (answer instanceof Error) throw answer;
      return answer;
    },
    dbg: (...args) => logs.push(args.join(' ')),
    setTimeoutImpl: (fn, ms) => {
      const timer = { fn, ms, fired: false };
      timers.push(timer);
      return timer;
    },
    timeoutSignal: () => undefined,
    ...options,
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  async function fireNext() {
    const timer = timers.find((entry) => !entry.fired);
    assert.ok(timer, 'a retry is scheduled');
    timer.fired = true;
    timer.fn();
    await settle();
    return timer.ms;
  }
  const pending = () => timers.filter((entry) => !entry.fired);
  return { reporter, calls, timers, logs, settle, fireNext, pending };
}

const delivery = (id = 'q-1', attemptId = 'att-1') => ({ id, attemptId, conversationId: 'conv-fixture', text: 'hello' });

test('the start and the first tool call are each reported once per delivery', async () => {
  const { reporter, calls, settle } = setup();
  reporter.noteTurnStarted(delivery());
  reporter.noteTurnStarted(delivery());
  reporter.noteToolStarted(delivery());
  reporter.noteToolStarted(delivery());
  await settle();
  assert.deepEqual(calls, [
    { method: 'POST', routePath: TURN_STARTED_ROUTE, body: { messageId: 'q-1', attemptId: 'att-1', conversationId: 'conv-fixture' } },
    { method: 'POST', routePath: TURN_STARTED_ROUTE, body: { messageId: 'q-1', attemptId: 'att-1', conversationId: 'conv-fixture', toolStarted: true } },
  ]);
});

test('a new attempt of the same row is reported again', async () => {
  const { reporter, calls, settle } = setup();
  reporter.noteToolStarted(delivery('q-1', 'att-1'));
  reporter.noteToolStarted(delivery('q-1', 'att-2'));
  await settle();
  assert.deepEqual(calls.map((call) => call.body.attemptId), ['att-1', 'att-2']);
});

test('a tool report alone stands for the start too', async () => {
  const { reporter, calls, settle } = setup();
  reporter.noteToolStarted(delivery());
  reporter.noteTurnStarted(delivery());
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.toolStarted, true);
});

test('a delivery without attempt or conversation sends only its id; one without id sends nothing', async () => {
  const { reporter, calls, settle } = setup();
  reporter.noteTurnStarted({ id: 'q-2' });
  reporter.noteTurnStarted({ id: '' });
  reporter.noteToolStarted(null);
  await settle();
  assert.deepEqual(calls.map((call) => call.body), [{ messageId: 'q-2' }]);
});

test('a request that does not get through is sent again on the given delays, then given up', async () => {
  const failures = Array.from({ length: 4 }, () => Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
  const { reporter, calls, logs, settle, fireNext, pending } = setup({ answers: failures, retryDelaysMs: [10, 20, 30] });
  reporter.noteToolStarted(delivery());
  await settle();
  const delays = [await fireNext(), await fireNext(), await fireNext()];
  assert.deepEqual(delays, [10, 20, 30]);
  assert.equal(calls.length, 4);
  assert.equal(pending().length, 0);
  assert.ok(logs.some((line) => /given up/.test(line)));
});

test('a 5xx is retried until the relay takes it', async () => {
  const { reporter, calls, settle, fireNext, pending } = setup({ answers: [httpError(503), httpError(500)] });
  reporter.noteTurnStarted(delivery());
  await settle();
  await fireNext();
  await fireNext();
  assert.equal(calls.length, 3);
  assert.equal(pending().length, 0);
});

for (const [label, error] of [
  ['409 stale_attempt', httpError(409, 'stale_attempt')],
  ['404 for a row that is gone', httpError(404, 'not_found')],
  ['400', httpError(400, 'bad_request')],
]) {
  test(`a ${label} ends the report without a retry`, async () => {
    const { reporter, calls, pending, settle } = setup({ answers: [error] });
    reporter.noteToolStarted(delivery());
    await settle();
    assert.equal(calls.length, 1);
    assert.equal(pending().length, 0);
  });
}

test('a relay without the route is noted in one log line however many turns report', async () => {
  const unknown = () => httpError(404, '<pre>Cannot POST /api/turn-started</pre>');
  const { reporter, calls, logs, pending, settle } = setup({ answers: [unknown(), unknown(), unknown(), unknown()] });
  reporter.noteTurnStarted(delivery('q-1'));
  reporter.noteToolStarted(delivery('q-1'));
  reporter.noteTurnStarted(delivery('q-2'));
  reporter.noteToolStarted(delivery('q-2'));
  await settle();
  assert.equal(calls.length, 4);
  assert.equal(pending().length, 0);
  assert.equal(logs.length, 1);
});

test('a start still being retried stops once the tool report is out', async () => {
  const { reporter, calls, settle, fireNext } = setup({ answers: [httpError(503)] });
  reporter.noteTurnStarted(delivery());
  await settle();
  reporter.noteToolStarted(delivery());
  await settle();
  await fireNext();
  assert.deepEqual(calls.map((call) => Boolean(call.body.toolStarted)), [false, true]);
});

test('an api that throws at once or never settles does not reach the caller', async () => {
  const reporter = createTurnStartReporter({ api: () => { throw new Error('boom'); }, setTimeoutImpl: () => null, timeoutSignal: () => undefined });
  assert.doesNotThrow(() => reporter.noteTurnStarted(delivery()));
  const hanging = createTurnStartReporter({ api: () => new Promise(() => {}), timeoutSignal: () => undefined });
  assert.equal(hanging.noteToolStarted(delivery()), undefined);
});

test('noteAction reports the start on any action and the tool on a tool line or a sub-agent opening', async () => {
  const { reporter, calls, settle } = setup();
  reporter.noteAction(delivery('q-1'), { channel: 'init', payload: {} });
  reporter.noteAction(delivery('q-1'), { channel: 'activity', payload: { text: 'Notice' } });
  reporter.noteAction(delivery('q-2'), { channel: 'subagent', payload: { status: 'running' } });
  reporter.noteAction(delivery('q-1'), { channel: 'activity', payload: { text: 'Tool (Bash): ls', toolCall: true } });
  await settle();
  assert.deepEqual(calls.map((call) => [call.body.messageId, Boolean(call.body.toolStarted)]), [
    ['q-1', false], ['q-2', true], ['q-1', true],
  ]);
  assert.equal(isToolStartAction({ channel: 'subagent', payload: { status: 'completed' } }), false);
  assert.equal(isToolStartAction({ channel: 'stream', payload: { toolCall: true } }), false);
});

test('the store stays bounded', async () => {
  const { reporter, calls, settle } = setup({ maxEntries: 2 });
  reporter.noteTurnStarted(delivery('q-1'));
  reporter.noteTurnStarted(delivery('q-2'));
  reporter.noteTurnStarted(delivery('q-3'));
  assert.equal(reporter.size(), 2);
  await settle();
  assert.equal(calls.length, 3);
});

test('requeueFields says toolStarted only for the delivery whose tool had started', () => {
  const { reporter } = setup();
  reporter.noteTurnStarted(delivery('q-1', 'att-1'));
  assert.deepEqual(reporter.requeueFields(delivery('q-1', 'att-1')), {});
  reporter.noteToolStarted(delivery('q-1', 'att-1'));
  assert.deepEqual(reporter.requeueFields(delivery('q-1', 'att-1')), { toolStarted: true });
  assert.deepEqual(reporter.requeueFields(delivery('q-1', 'att-2')), {});
  assert.deepEqual(reporter.requeueFields(delivery('q-2', 'att-1')), {});
  assert.deepEqual(reporter.requeueFields(null), {});
});

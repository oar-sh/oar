import test from 'node:test';
import assert from 'node:assert/strict';

import { createModelSwitchResume } from './claude-model-switch-resume.mjs';
import { makeApiStub, initMessage, resultMessage, baseMessage, makeRunner, settled } from './claude-session-test-harness.mjs';

// A model switch whose first turn failed on the old transcript, followed by
// (1) a respawn for a push that raced the fresh CLI's teardown and (2) the
// note that the message runs again, which rides with the hand-back for the
// relay to write under its attempt check: the worker posts no line without an
// attempt. Models and texts are invented.
const OLD_MODEL = 'claude-alpha-3';
const NEW_MODEL = 'claude-beta-4';
const RUNS_AGAIN = /could not continue this conversation|runs again/;
const FRESH_LINE = /Started a fresh Claude session/;
const CARRY_OVER = '[Relay note: this conversation ran on';

function oldTranscript() {
  return [
    { type: 'user', message: { role: 'user', content: 'Count the files in the demo folder.' } },
    { type: 'assistant', message: { model: OLD_MODEL, role: 'assistant', content: [{ type: 'text', text: 'The demo folder holds two files.' }] } },
  ];
}

function errorResult(sessionId) {
  return { type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: sessionId, num_turns: 0, duration_api_ms: 0 };
}

/** A fake turn that records its pushes; `raced` makes every push throw, as a stream that already ended. */
function recordingTurn(messages, pushed, { raced = false } = {}) {
  return {
    pushUserMessage(content) {
      if (raced) throw new Error('user message stream already ended');
      pushed.push(content);
    },
    endInput() {},
    close() {},
    async* [Symbol.asyncIterator]() {
      if (raced) return;
      for (const message of messages) yield message;
    },
  };
}

function textOf(content) {
  if (typeof content === 'string') return content;
  return content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n');
}

function crossModelRunner({ stub, spawns, pushes, scripts }) {
  return makeRunner({
    stub,
    readTranscriptImpl: (nativeSessionId) => (nativeSessionId === 'native-old' ? oldTranscript() : []),
    startImpl: (params) => {
      spawns.push(params);
      const pushed = [];
      pushes.push(pushed);
      const script = scripts[spawns.length - 1];
      return recordingTurn(script.messages, pushed, { raced: script.raced === true });
    },
  });
}

const switchedMessage = Object.freeze({ ...baseMessage, model: NEW_MODEL, claudeNativeSessionId: 'native-old', attemptId: 'attempt-1' });
const activityLines = (stub, pattern) => stub.calls.filter((call) => call.routePath === '/api/activity' && pattern.test(call.body.text));

test('a push that races the fresh CLI\'s teardown respawns it fresh, never as a resume of the old transcript', async () => {
  const stub = makeApiStub({ routeResponses: { '/api/requeue': { ok: true, held: true } } });
  const spawns = [];
  const pushes = [];
  const runner = crossModelRunner({
    stub, spawns, pushes,
    scripts: [
      { messages: [initMessage('native-old'), errorResult('native-old')] },
      // The fresh CLI's stream ended before the push reached it.
      { raced: true, messages: [] },
      { messages: [initMessage('native-new'), resultMessage('two files, on the new model', 'native-new')] },
    ],
  });
  await runner.handlePendingPayload({ message: switchedMessage });
  await settled(runner);

  await runner.handlePendingPayload({ message: { ...switchedMessage, attemptId: 'attempt-2' } });
  assert.equal(spawns.length, 3, 'the resume, the fresh CLI, then the push-race respawn');
  assert.equal(spawns[1].resume, '', 'the fresh CLI');
  assert.equal(spawns[2].resume, '', 'the respawn starts fresh too');
  assert.equal(spawns[2].model, NEW_MODEL);
  assert.deepEqual(pushes[1], [], 'nothing reached the raced CLI');
  assert.equal(pushes[2].length, 1);
  const pushedText = textOf(pushes[2][0]);
  assert.equal(pushedText.split(CARRY_OVER).length - 1, 1, 'the carry-over leads the message once');
  assert.match(pushedText, /Assistant: The demo folder holds two files\./);
  assert.ok(pushedText.endsWith('hello'), 'the message itself comes last');
  assert.equal(activityLines(stub, FRESH_LINE).length, 1, 'one line for the fresh start');
  assert.equal(stub.calls.find((call) => call.routePath === '/api/response')?.body?.text, 'two files, on the new model');
  assert.equal(runner._getProcess()?.carryOver || '', '', 'no carry-over left for a later push');
  await settled(runner);
  const posts = stub.calls.filter((call) => call.routePath === '/api/activity');
  assert.ok(posts.length > 0);
  assert.deepEqual(posts.filter((call) => !call.body.attemptId), [], 'no line posted without an attempt');
  assert.deepEqual(activityLines(stub, RUNS_AGAIN), [], 'the note is the relay\'s to write');
  assert.match(stub.calls.find((call) => call.routePath === '/api/requeue').body.note, RUNS_AGAIN);
});

/** A switch whose spawn resumed the old transcript on the new model, spied. */
function resumedSwitch({ answer = { ok: true, held: true }, refuse = null } = {}) {
  const calls = [];
  const modelSwitch = createModelSwitchResume({
    api: async (method, routePath, body) => {
      calls.push({ routePath, body });
      if (refuse) throw refuse;
      return answer;
    },
    postActivity: async (message, text) => { calls.push({ routePath: '/api/activity', attemptId: message?.attemptId ?? null, text }); },
    cwd: '/home/dev/demo',
    enabled: true,
    readTranscript: () => oldTranscript(),
  });
  const proc = {};
  assert.equal(modelSwitch.spawnResume(proc, 'native-old', { model: NEW_MODEL }), 'native-old');
  proc.resumedSessionId = 'native-old';
  return { modelSwitch, proc, calls };
}

const failedTurn = () => ({
  kind: 'delivered',
  message: { id: 'q-1', attemptId: 'attempt-1' },
  state: { lastStreamedText: '', result: { isError: true, subtype: 'error_during_execution' } },
});

test('a CLI that started a session is no longer owed a fresh start: its respawn resumes as any other', async () => {
  const { modelSwitch, proc } = resumedSwitch();
  assert.equal(await modelSwitch.takeFreshStart(proc, failedTurn()), true);
  const fresh = {};
  assert.equal(modelSwitch.spawnResume(fresh, 'native-old', { model: NEW_MODEL, message: { id: 'q-1' } }), '');
  // Its init came: the fresh start has happened.
  fresh.nativeSessionId = 'native-new';
  modelSwitch.rearm(fresh);
  assert.equal(modelSwitch.spawnResume({}, 'native-old', { model: NEW_MODEL }), 'native-old');
  // A process that took no fresh start re-arms nothing.
  modelSwitch.rearm({});
  assert.equal(modelSwitch.spawnResume({}, 'native-old', { model: NEW_MODEL }), 'native-old');
});

test('the note that the message runs again rides with the fenced hand-back: the worker posts none of its own', async () => {
  const { modelSwitch, proc, calls } = resumedSwitch();
  assert.equal(await modelSwitch.takeFreshStart(proc, failedTurn()), true);
  assert.deepEqual(calls.map((call) => call.routePath), ['/api/requeue']);
  assert.equal(calls[0].body.attemptId, 'attempt-1', 'the requeue is fenced to the attempt');
  assert.match(calls[0].body.note, RUNS_AGAIN);
  assert.ok(calls[0].body.note.includes(OLD_MODEL) && calls[0].body.note.includes(NEW_MODEL));
});

test('a hand-back without an attempt carries no note', async () => {
  const { modelSwitch, proc, calls } = resumedSwitch();
  const turn = failedTurn();
  delete turn.message.attemptId;
  assert.equal(await modelSwitch.takeFreshStart(proc, turn), true);
  assert.deepEqual(calls.map((call) => call.routePath), ['/api/requeue']);
  assert.equal('note' in calls[0].body, false);
});

for (const [label, options] of [
  ['refuses it (stale attempt)', { refuse: Object.assign(new Error('stale_attempt'), { status: 409, detail: { error: 'stale_attempt' } }) }],
  ['fails the row (a tool already started)', { answer: { ok: true, terminal: true, code: 'relay.may-have-run' } }],
  ['drops the row', { answer: { ok: true, dropped: 'continuation' } }],
]) {
  test(`a requeue the relay ${label} leaves no "runs again" line`, async () => {
    const { modelSwitch, proc, calls } = resumedSwitch(options);
    await modelSwitch.takeFreshStart(proc, failedTurn());
    assert.deepEqual(calls.map((call) => call.routePath), ['/api/requeue']);
  });
}

test('a refused requeue shows the failure with no "runs again" line above it', async () => {
  const stub = makeApiStub({ failRoutes: new Set(['/api/requeue']) });
  const spawns = [];
  const pushes = [];
  const runner = crossModelRunner({ stub, spawns, pushes, scripts: [{ messages: [initMessage('native-old'), errorResult('native-old')] }] });
  await runner.handlePendingPayload({ message: switchedMessage });
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/requeue').length, 1);
  assert.deepEqual(activityLines(stub, RUNS_AGAIN), []);
  assert.ok(stub.calls.find((call) => call.routePath === '/api/response')?.body?.terminalError, 'the failure is published');
  await settled(runner);
});

test('a requeue the relay answers with its own failure leaves that failure alone, with no "runs again" line', async () => {
  const stub = makeApiStub({ routeResponses: { '/api/requeue': { ok: true, terminal: true, code: 'relay.may-have-run' } } });
  const spawns = [];
  const pushes = [];
  const runner = crossModelRunner({ stub, spawns, pushes, scripts: [{ messages: [initMessage('native-old'), errorResult('native-old')] }] });
  await runner.handlePendingPayload({ message: switchedMessage });
  assert.deepEqual(activityLines(stub, RUNS_AGAIN), []);
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/response').length, 0, 'the relay settled the row: the worker publishes nothing over it');
  await settled(runner);
});

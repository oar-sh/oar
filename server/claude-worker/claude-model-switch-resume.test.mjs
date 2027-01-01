import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  carryOverText,
  claudeModelBase,
  claudeTranscriptPath,
  createModelSwitchResume,
  readTranscriptTail,
  transcriptModel,
} from './claude-model-switch-resume.mjs';
import { makeApiStub, initMessage, resultMessage, baseMessage, makeRunner, settled } from './claude-session-test-harness.mjs';

// A transcript the old model wrote: signed thinking blocks, a tool call and its
// result, a sub-agent's line and the CLI's own command lines around the
// conversation. Models and texts are invented.
const OLD_MODEL = 'claude-alpha-3';
const NEW_MODEL = 'claude-beta-4';

function fixtureTranscript() {
  return [
    { type: 'user', message: { role: 'user', content: '<command-name>/model</command-name>' } },
    { type: 'user', message: { role: 'user', content: 'Count the files in the demo folder.' } },
    {
      type: 'assistant',
      message: {
        model: OLD_MODEL,
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Plan: list the folder first.', signature: 'c2lnbmVkLWJ5LWFscGhh' },
          { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls /home/dev/demo' } },
        ],
      },
    },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'a.txt\nb.txt' }] } },
    { type: 'assistant', isSidechain: true, message: { model: 'claude-gamma-1', content: [{ type: 'text', text: 'sub-agent note' }] } },
    {
      type: 'assistant',
      message: {
        model: OLD_MODEL,
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Two files.', signature: 'c2lnbmVkLWFnYWlu' },
          { type: 'redacted_thinking', data: 'b3BhcXVl' },
          { type: 'text', text: 'The demo folder holds two files.' },
        ],
      },
    },
    { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } },
  ];
}

function errorResult(sessionId) {
  return { type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: sessionId, num_turns: 0, duration_api_ms: 0 };
}

/** fakeTurn, recording what the runner pushes into it. */
function recordingTurn(messages, pushed) {
  return {
    pushUserMessage(content) { pushed.push(content); },
    endInput() {},
    async* [Symbol.asyncIterator]() {
      for (const message of messages) yield message;
    },
  };
}

function textOf(content) {
  if (typeof content === 'string') return content;
  return content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n');
}

test('the transcript model is the last main-thread assistant model, thinking blocks and all', () => {
  assert.equal(transcriptModel(fixtureTranscript()), OLD_MODEL);
  assert.equal(transcriptModel([]), '');
  assert.equal(claudeModelBase('claude-Beta-4[1m]'), 'claude-beta-4');
  assert.equal(claudeModelBase(NEW_MODEL), claudeModelBase(`${NEW_MODEL}[1m]`));
  // The API's dated id and the alias name the same model.
  assert.equal(claudeModelBase(`${NEW_MODEL}-20250101`), NEW_MODEL);
  assert.equal(claudeModelBase(`${NEW_MODEL}-latest`), NEW_MODEL);
  assert.equal(claudeModelBase(`${NEW_MODEL}-20250101[1m]`), NEW_MODEL);
});

test('a resume whose transcript names the same model with a date stamp is no model switch', async () => {
  const dated = fixtureTranscript().map((entry) => (entry.message?.model === OLD_MODEL
    ? { ...entry, message: { ...entry.message, model: `${NEW_MODEL}-20250101` } }
    : entry));
  const calls = [];
  const modelSwitch = createModelSwitchResume({
    api: async (method, routePath, body) => { calls.push({ routePath, body }); return { ok: true }; },
    cwd: '/home/dev/demo',
    readTranscript: () => dated,
  });
  const proc = {};
  assert.equal(modelSwitch.spawnResume(proc, 'native-old', { model: `${NEW_MODEL}[1m]` }), 'native-old');
  assert.equal(proc.crossModelResume, null);
  proc.resumedSessionId = 'native-old';
  // Its failed turn is its own: published, never run again in a fresh session.
  assert.equal(await modelSwitch.takeFreshStart(proc, failedTurn()), false);
  assert.deepEqual(calls, []);
  assert.equal(modelSwitch.spawnResume({}, 'native-old', { model: NEW_MODEL }), 'native-old');
  // Another model with a date stamp is still a switch.
  const other = {};
  modelSwitch.spawnResume(other, 'native-old', { model: 'claude-gamma-5' });
  assert.deepEqual(other.crossModelResume, { from: `${NEW_MODEL}-20250101`, to: 'claude-gamma-5' });
});

test('the carry-over keeps the conversation text and leaves thinking, tools, sub-agents and CLI lines behind', () => {
  const text = carryOverText(fixtureTranscript());
  assert.equal(text, 'User: Count the files in the demo folder.\n\nAssistant: The demo folder holds two files.');
  assert.doesNotMatch(text, /Plan: list|signature|ls \/home|a\.txt|sub-agent|command-name|No response requested/);
  // Newest kept first when the budget runs out.
  const long = [
    { type: 'user', message: { content: 'x'.repeat(50) } },
    { type: 'assistant', message: { model: OLD_MODEL, content: [{ type: 'text', text: 'latest answer' }] } },
  ];
  assert.equal(carryOverText(long, { maxChars: 30 }), 'Assistant: latest answer');
});

test('the transcript path is the CLI project folder of the working directory', () => {
  const noRealpath = { realpathSync: () => { throw new Error('absent'); } };
  const posixFile = claudeTranscriptPath({
    nativeSessionId: 'native-old', cwd: '/home/dev/demo', fs: noRealpath, path: path.posix, env: {}, homedir: () => '/home/dev',
  });
  assert.equal(posixFile, '/home/dev/.claude/projects/-home-dev-demo/native-old.jsonl');
  const win32File = claudeTranscriptPath({
    nativeSessionId: 'native-old', cwd: 'C:\\Users\\dev\\demo', fs: noRealpath, path: path.win32, env: { CLAUDE_CONFIG_DIR: 'C:\\Users\\dev\\cfg' }, homedir: () => 'C:\\Users\\dev',
  });
  assert.equal(win32File, 'C:\\Users\\dev\\cfg\\projects\\C--Users-dev-demo\\native-old.jsonl');
  // An id that is no file name reads nothing.
  assert.equal(claudeTranscriptPath({ nativeSessionId: '../x', cwd: '/home/dev/demo', fs: noRealpath, path: path.posix, env: {}, homedir: () => '/home/dev' }), '');
});

test('the tail reader parses whole lines and drops a cut first one', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-switch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'native-old.jsonl');
  fs.writeFileSync(file, `${fixtureTranscript().map((entry) => JSON.stringify(entry)).join('\n')}\nnot json\n`);
  assert.equal(transcriptModel(readTranscriptTail(file)), OLD_MODEL);
  const tail = readTranscriptTail(file, { maxBytes: 120 });
  assert.ok(tail.length <= 1, 'only whole lines inside the tail');
  assert.deepEqual(readTranscriptTail(path.join(dir, 'missing.jsonl')), []);
});

/** A switch whose spawn resumed the old transcript on the new model. */
function resumedSwitch({ api, answer = { ok: true, held: true } } = {}) {
  const calls = [];
  const activity = [];
  const modelSwitch = createModelSwitchResume({
    api: api || (async (method, routePath, body) => { calls.push({ routePath, body }); return answer; }),
    postActivity: async (_message, text) => { activity.push(text); },
    requeueFields: () => ({}),
    cwd: '/home/dev/demo',
    enabled: true,
    readTranscript: () => fixtureTranscript(),
  });
  const proc = {};
  assert.equal(modelSwitch.spawnResume(proc, 'native-old', { model: NEW_MODEL }), 'native-old');
  assert.deepEqual(proc.crossModelResume, { from: OLD_MODEL, to: NEW_MODEL });
  proc.resumedSessionId = 'native-old';
  // The next spawn: '' when a fresh start is pending, else the old transcript.
  const nextResume = (message = { id: 'q-1' }) => modelSwitch.spawnResume({}, 'native-old', { model: NEW_MODEL, message });
  return { modelSwitch, proc, calls, activity, nextResume };
}

function failedTurn({ result = {}, state = {}, ...ctx } = {}) {
  return {
    kind: 'delivered',
    message: { id: 'q-1', attemptId: 'attempt-1' },
    ...ctx,
    state: { lastStreamedText: '', ...state, result: { isError: true, subtype: 'error_during_execution', ...result } },
  };
}

test('the first failed turn of a cross-model resume goes back to the queue once, for a fresh CLI', async () => {
  const { modelSwitch, proc, calls, activity, nextResume } = resumedSwitch();
  assert.equal(await modelSwitch.takeFreshStart(proc, failedTurn()), true);
  assert.deepEqual(calls.map((call) => call.routePath), ['/api/requeue']);
  const { note, ...fields } = calls[0].body;
  assert.deepEqual(fields, { messageId: 'q-1', attemptId: 'attempt-1', class: 'model-switch' });
  assert.match(note, /could not continue this conversation/, 'the note rides with the hand-back');
  assert.deepEqual(activity, [], 'the worker posts no note of its own');
  assert.equal(nextResume(), '');
  // The mark is spent: a later failure of the same process is its own.
  assert.equal(await modelSwitch.takeFreshStart(proc, failedTurn()), false);
});

for (const [label, answer] of [
  ['failed it', { ok: true, terminal: true, code: 'relay.retry-timeout' }],
  ['dropped it', { ok: true, dropped: 'continuation' }],
]) {
  test(`a hand-back the relay settles itself (${label}) leaves no fresh start pending`, async () => {
    const { modelSwitch, proc, calls, nextResume } = resumedSwitch({ answer });
    // Taken: the relay has settled the row, the caller publishes nothing over it.
    assert.equal(await modelSwitch.takeFreshStart(proc, failedTurn()), true);
    assert.equal(calls.length, 1);
    assert.equal(nextResume(), 'native-old', 'the next message resumes as before');
  });
}

test('a relay without the model-switch class requeues the row as before: the fresh start waits for it', async () => {
  const { modelSwitch, proc, nextResume } = resumedSwitch({ answer: { ok: true } });
  assert.equal(await modelSwitch.takeFreshStart(proc, failedTurn()), true);
  assert.equal(nextResume(), '', 'the redelivered row starts fresh, no second resume of the old transcript');
});

// Such a relay also answers a plain `{ ok: true }` when it failed the row at
// its retry limit: the worker cannot tell the two apart from the answer, so
// its note promises no new run; the run that comes says so itself.
test('a relay without the model-switch class: the note promises no run the relay may not give', async () => {
  const { modelSwitch, proc, calls } = resumedSwitch({ answer: { ok: true } });
  assert.equal(await modelSwitch.takeFreshStart(proc, failedTurn()), true);
  const { note } = calls[0].body;
  assert.match(note, /could not continue this conversation/);
  assert.doesNotMatch(note, /Running the message again/);
});

// A later row of the session can run first while the requeued one waits out
// such a relay's backoff: it starts fresh too, its resume would fail the
// same way. The fresh start is spent by that spawn.
for (const answer of [{ ok: true }, { ok: true, held: true }]) {
  test(`a fresh start after a hand-back answered ${JSON.stringify(answer)} goes to the next spawn, whichever row it carries`, async () => {
    const { modelSwitch, proc, nextResume } = resumedSwitch({ answer });
    assert.equal(await modelSwitch.takeFreshStart(proc, failedTurn()), true);
    assert.equal(nextResume({ id: 'q-2' }), '', 'the later row starts fresh');
    assert.equal(nextResume({ id: 'q-1' }), 'native-old', 'spent by that spawn');
  });
}

const keptTurns = [
  ['text was streamed before the failure', { state: { lastStreamedText: 'Half an answer' } }, {}],
  ['the usage limit refused the turn', { result: { usageLimit: { resetsAt: '2026-12-31T00:00:00Z' } } }, {}],
  ['the account refused it (billing)', { result: { assistantError: 'billing_error' } }, {}],
  ['the account must sign in again', { result: { text: 'Not logged in. Please run /login' } }, {}],
  ['the API refused it with a rate limit', { result: { apiErrorStatus: 429 } }, {}],
  ['a steer was pushed into the turn', {}, { steered: true }],
  ['the turn was a continuation, not a delivered message', { kind: 'continuation' }, {}],
  ['the turn did not fail', { result: { isError: false, subtype: 'success' } }, {}],
];

for (const [label, ctx, options] of keptTurns) {
  test(`a cross-model resume whose turn ends this way is not run again: ${label}`, async () => {
    const { modelSwitch, proc, calls, activity, nextResume } = resumedSwitch();
    assert.equal(await modelSwitch.takeFreshStart(proc, failedTurn(ctx), options), false);
    assert.deepEqual(calls, [], 'no requeue');
    assert.deepEqual(activity, []);
    assert.equal(proc.crossModelResume, null, 'the mark is spent');
    assert.equal(nextResume(), 'native-old', 'no fresh start pending');
  });
}

test('a cross-model resume whose turn started a tool is not run again', async () => {
  const calls = [];
  const activity = [];
  const modelSwitch = createModelSwitchResume({
    api: async (method, routePath, body) => { calls.push({ routePath, body }); return { ok: true }; },
    postActivity: async (_message, text) => { activity.push(text); },
    requeueFields: (message) => (message?.id === 'q-1' ? { toolStarted: true } : {}),
    cwd: '/home/dev/demo',
    enabled: true,
    readTranscript: () => fixtureTranscript(),
  });
  const proc = {};
  modelSwitch.spawnResume(proc, 'native-old', { model: NEW_MODEL });
  proc.resumedSessionId = 'native-old';
  assert.equal(await modelSwitch.takeFreshStart(proc, failedTurn()), false);
  assert.deepEqual(calls, []);
  assert.deepEqual(activity, []);
  assert.equal(modelSwitch.spawnResume({}, 'native-old', { model: NEW_MODEL }), 'native-old');
});

test('a requeue the relay refuses (stale attempt) leaves the failure to be published and starts nothing fresh', async () => {
  const refused = Object.assign(new Error('stale_attempt'), { status: 409, detail: { error: 'stale_attempt' } });
  const { modelSwitch, proc, nextResume } = resumedSwitch({ api: async () => { throw refused; } });
  assert.equal(await modelSwitch.takeFreshStart(proc, failedTurn()), false);
  assert.equal(nextResume(), 'native-old');
});

function crossModelRunner({ stub, spawns, pushes, scripts }) {
  return makeRunner({
    stub,
    readTranscriptImpl: (nativeSessionId) => (nativeSessionId === 'native-old' ? fixtureTranscript() : []),
    startImpl: (params) => {
      spawns.push(params);
      const pushed = [];
      pushes.push(pushed);
      return recordingTurn(scripts[spawns.length - 1](params), pushed);
    },
  });
}

// The relay answers a model-switch hand-back as its route does.
const relayStub = () => makeApiStub({ routeResponses: { '/api/requeue': { ok: true, held: true } } });

const switchedMessage = Object.freeze({ ...baseMessage, model: NEW_MODEL, claudeNativeSessionId: 'native-old', attemptId: 'attempt-1' });

test('a resume on another model that fails before any output runs again in a fresh CLI with the conversation carried over', async () => {
  const stub = relayStub();
  const spawns = [];
  const pushes = [];
  const runner = crossModelRunner({
    stub, spawns, pushes,
    scripts: [
      () => [initMessage('native-old'), errorResult('native-old')],
      () => [initMessage('native-new'), resultMessage('two files, on the new model', 'native-new')],
    ],
  });

  await runner.handlePendingPayload({ message: switchedMessage });
  assert.equal(spawns[0].resume, 'native-old');
  assert.equal(spawns[0].model, NEW_MODEL);
  const requeue = stub.calls.find((call) => call.routePath === '/api/requeue');
  assert.ok(requeue, 'the message goes back to the queue');
  assert.equal(requeue.body.messageId, 'q-1');
  assert.equal(requeue.body.attemptId, 'attempt-1');
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/response').length, 0, 'the failure is not published');
  const { note } = requeue.body;
  assert.ok(note.includes(OLD_MODEL) && note.includes(NEW_MODEL), note);
  await settled(runner);

  // The relay delivers the row again under a new attempt.
  await runner.handlePendingPayload({ message: { ...switchedMessage, attemptId: 'attempt-2' } });
  assert.equal(spawns.length, 2);
  assert.equal(spawns[1].resume, '', 'the second CLI starts fresh');
  assert.equal(spawns[1].model, NEW_MODEL);
  const pushedText = textOf(pushes[1][0]);
  assert.match(pushedText, /User: Count the files in the demo folder\./);
  assert.match(pushedText, /Assistant: The demo folder holds two files\./);
  assert.doesNotMatch(pushedText, /Plan: list|c2lnbmVk/);
  assert.ok(pushedText.endsWith('hello'), 'the message itself comes last');
  const response = stub.calls.find((call) => call.routePath === '/api/response');
  assert.equal(response.body.text, 'two files, on the new model');
  // From here on the new transcript is the session's.
  const persisted = stub.calls.filter((call) => call.routePath === '/api/claude-native-session').map((call) => call.body.claudeNativeSessionId);
  assert.equal(persisted.at(-1), 'native-new');
  await settled(runner);
});

test('a fresh CLI that fails too publishes the failure: the message runs again once, not in a loop', async () => {
  const stub = relayStub();
  const spawns = [];
  const pushes = [];
  const runner = crossModelRunner({
    stub, spawns, pushes,
    scripts: [
      () => [initMessage('native-old'), errorResult('native-old')],
      () => [initMessage('native-new'), errorResult('native-new')],
    ],
  });
  await runner.handlePendingPayload({ message: switchedMessage });
  await settled(runner);
  await runner.handlePendingPayload({ message: { ...switchedMessage, attemptId: 'attempt-2' } });
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/requeue').length, 1);
  const response = stub.calls.find((call) => call.routePath === '/api/response');
  assert.ok(response?.body?.terminalError, 'the second failure is published');
  await settled(runner);
});

test('a resume on another model that works is left alone', async () => {
  const stub = relayStub();
  const spawns = [];
  const pushes = [];
  const runner = crossModelRunner({
    stub, spawns, pushes,
    scripts: [() => [initMessage('native-old'), resultMessage('fine on the new model', 'native-old')]],
  });
  await runner.handlePendingPayload({ message: switchedMessage });
  assert.equal(spawns[0].resume, 'native-old');
  assert.equal(textOf(pushes[0][0]), 'hello');
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/requeue').length, 0);
  assert.equal(stub.calls.find((call) => call.routePath === '/api/response').body.text, 'fine on the new model');
  await settled(runner);
});

test('a failed resume on the model that wrote the transcript is published as before', async () => {
  const stub = relayStub();
  const spawns = [];
  const pushes = [];
  const runner = crossModelRunner({
    stub, spawns, pushes,
    scripts: [() => [initMessage('native-old'), errorResult('native-old')]],
  });
  await runner.handlePendingPayload({ message: { ...switchedMessage, model: `${OLD_MODEL}[1m]` } });
  assert.equal(spawns[0].resume, 'native-old');
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/requeue').length, 0);
  assert.ok(stub.calls.find((call) => call.routePath === '/api/response')?.body?.terminalError);
  await settled(runner);
});

test('a cross-model resume whose turn called a tool and then failed publishes the failure', async () => {
  const stub = relayStub();
  const spawns = [];
  const pushes = [];
  const toolCall = {
    type: 'assistant',
    parent_tool_use_id: null,
    message: { model: NEW_MODEL, content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls /home/dev/demo' } }] },
  };
  const runner = crossModelRunner({
    stub, spawns, pushes,
    scripts: [() => [initMessage('native-old'), toolCall, errorResult('native-old')]],
  });
  await runner.handlePendingPayload({ message: switchedMessage });
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/requeue').length, 0, 'not run again');
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/activity' && /could not continue/.test(call.body.text)).length, 0);
  assert.ok(stub.calls.find((call) => call.routePath === '/api/response')?.body?.terminalError, 'the failure is published');
  await settled(runner);
});

test('a cross-model resume whose requeue is refused publishes the failure', async () => {
  const stub = makeApiStub({ failRoutes: new Set(['/api/requeue']) });
  const spawns = [];
  const pushes = [];
  const runner = crossModelRunner({
    stub, spawns, pushes,
    scripts: [() => [initMessage('native-old'), errorResult('native-old')]],
  });
  await runner.handlePendingPayload({ message: switchedMessage });
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/requeue').length, 1);
  assert.ok(stub.calls.find((call) => call.routePath === '/api/response')?.body?.terminalError, 'the failure is published');
  await settled(runner);
});

test('switching back to the old model after a failed switch resumes the old transcript', async () => {
  const stub = relayStub();
  const spawns = [];
  const pushes = [];
  const runner = crossModelRunner({
    stub, spawns, pushes,
    scripts: [
      () => [initMessage('native-old'), errorResult('native-old')],
      () => [initMessage('native-old'), resultMessage('back on the old model', 'native-old')],
    ],
  });
  await runner.handlePendingPayload({ message: switchedMessage });
  await settled(runner);
  await runner.handlePendingPayload({ message: { ...switchedMessage, model: OLD_MODEL, attemptId: 'attempt-2' } });
  assert.equal(spawns[1].resume, 'native-old');
  assert.equal(textOf(pushes[1][0]), 'hello');
  await settled(runner);
});

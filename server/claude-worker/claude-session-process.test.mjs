import test from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import osModule from 'node:os';
import nodePathModule from 'node:path';

import { createClaudeSessionRunner } from './claude-session-process.mjs';
import { buildClaudePlanReadyBoardPayload } from './claude-turn-publisher.mjs';
import { PLAN_BOARD_ACTIONS } from '../../shared/plan-board-actions.mjs';
import { EMPTY_TURN_COMPLETION_NOTE } from '../../shared/empty-turn-completion.mjs';
import { SLASH_COMMAND_GUARD } from '../../shared/slash-command-guard.mjs';
import { ANSWERED_ELSEWHERE_KIND, DELIVERY_ANSWERED_ELSEWHERE_TEXT } from '../../shared/steer-settle-markers.mjs';
import {
  noopRelocate,
  makeApiStub,
  scriptedTurn,
  fakeTurn,
  initMessage,
  resultMessage,
  phantomResultMessage,
  backgroundTasksMessage,
  taskNotificationMessage,
  compactBoundaryMessage,
  compactingStatusMessage,
  compactSummaryReplay,
  taskNotificationReplay,
  userReplay,
  assistantText,
  baseMessage,
  makeRunner,
} from './claude-session-test-harness.mjs';

// ---------------------------------------------------------------------------
// Waiting, and the fake clock
//
// The runner takes Date.now, setTimeout and setInterval from the globals, so a
// test about one of its time windows runs on node:test's mock clock
// (`useFakeClock`) and moves that clock itself. The waits below are for events
// that need no timer of the runner; they poll on the real clock, captured here
// so that they work inside such a test too. Their limits only end a test that
// would otherwise hang; reaching one is a failure, never a pass.

const realSetTimeout = setTimeout;
const realSetImmediate = setImmediate;

const tick = (ms = 5) => new Promise((resolve) => realSetTimeout(resolve, ms));

async function waitFor(predicate, { timeoutMs = 3000, label = 'condition' } = {}) {
  const start = performance.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (performance.now() - start > timeoutMs) throw new Error(`waitFor timed out: ${label}`);
    await tick();
  }
}

async function settled(runner) {
  await waitFor(() => !runner._getProcess(), { label: 'process teardown' });
}

/** One turn of the event loop: everything already runnable has run. */
const loopTurn = () => new Promise((resolve) => realSetImmediate(resolve));

/**
 * Every message emitted so far has been handled by the runner (it counts the
 * ones it is handling). Needs a live process that has started reading.
 */
async function streamHandled(runner) {
  const start = performance.now();
  for (let idleTurns = 0; idleTurns < 2;) {
    await loopTurn();
    idleTurns = runner._getProcess()?.dispatching ? 0 : idleTurns + 1;
    if (performance.now() - start > 3000) throw new Error('the emitted messages were never handled');
  }
}

/** Every timer the runner starts from here on, and its Date.now, are the test's. */
function useFakeClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
}

/** Move the fake clock by `ms`, letting what each step fired finish. */
async function advance(t, ms, stepMs = 10) {
  for (let left = ms; left > 0; left -= stepMs) {
    t.mock.timers.tick(Math.min(stepMs, left));
    await loopTurn();
    await loopTurn();
  }
}

/**
 * Move the fake clock until `predicate` holds, for something a timer of the
 * runner brings about. `maxMs` is fake time and only a failure limit.
 */
async function advanceUntil(t, predicate, { label = 'condition', maxMs = 60_000, stepMs = 10 } = {}) {
  for (let elapsed = 0; ; elapsed += stepMs) {
    const value = predicate();
    if (value) return value;
    if (elapsed >= maxMs) throw new Error(`advanceUntil ran out of fake time: ${label}`);
    await advance(t, stepMs, stepMs);
  }
}

async function advanceUntilSettled(t, promise, label) {
  let done = false;
  const mark = () => { done = true; };
  promise.then(mark, mark);
  await advanceUntil(t, () => done, { label });
  return promise;
}

// ---------------------------------------------------------------------------
// Ported per-turn contract tests

test('a turn that finishes on tool activity alone publishes instead of requeueing', async () => {
  // Same defect the Cursor worker hit in conv 1e497a75: a successful result
  // carrying no prose is a completed turn, and requeuing it re-runs work whose
  // emptiness is deterministic until the retry cap fails the message.
  const stub = makeApiStub();
  const runner = makeRunner({
    stub,
    startImpl: () => fakeTurn([initMessage('native-1'), resultMessage('', 'native-1')]),
  });

  await runner.handlePendingPayload({ message: { ...baseMessage } });

  assert.ok(
    !stub.calls.find((call) => call.routePath === '/api/requeue'),
    'a completed turn must never be requeued',
  );
  const response = stub.calls.find((call) => call.routePath === '/api/response');
  assert.equal(response.body.text, EMPTY_TURN_COMPLETION_NOTE);
  assert.ok(!response.body.terminalError, 'a silent turn is a success, not a failure');
});

test('a delivered attempt id is echoed on every write for the row', async () => {
  // The queue row carries the attempt it was dequeued under; the server
  // refuses writes whose attempt no longer matches, so every publish that
  // names the messageId must name the attempt too.
  const stub = makeApiStub();
  const runner = makeRunner({
    stub,
    startImpl: () => fakeTurn([initMessage('native-1'), assistantText('done'), resultMessage('done', 'native-1')]),
  });

  await runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'attempt-1' } });

  const writes = stub.calls.filter((call) => ['/api/response', '/api/stream', '/api/activity'].includes(call.routePath));
  assert.ok(writes.some((call) => call.routePath === '/api/response'));
  assert.ok(writes.some((call) => call.routePath === '/api/stream'));
  assert.equal(writes.every((call) => call.body.attemptId === 'attempt-1'), true);
});

test('a finished turn whose response the relay cannot store is kept, never requeued, and a redelivery posts it', async () => {
  // The 17.12 duplicates: the relay could not write the result, the worker
  // requeued the row, and the prompt ran a second time.
  let relayDown = true;
  const stub = makeApiStub({
    routeResponses: {
      '/api/response': () => {
        if (relayDown) throw Object.assign(new Error('HTTP 500 /api/response: SQLITE_FULL'), { status: 500, detail: 'SQLITE_FULL' });
        return { ok: true };
      },
    },
  });
  let starts = 0;
  const runner = makeRunner({
    stub,
    startImpl: () => { starts += 1; return fakeTurn([initMessage('native-1'), resultMessage('done', 'native-1')]); },
  });
  await runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'attempt-1' } });
  assert.equal(stub.calls.some((call) => call.routePath === '/api/requeue'), false, 'a turn that ran is never requeued');
  assert.deepEqual(runner.finishedTurns.heldIds(), ['q-1']);
  // The relay requeued the row on its own and delivers it again.
  relayDown = false;
  assert.equal(runner.finishedTurns.redeliver({ id: 'q-1', attemptId: 'attempt-2' }), true);
  const repost = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.attemptId === 'attempt-2'),
    { label: 'result posted under the new attempt' },
  );
  assert.equal(repost.body.text, 'done');
  assert.deepEqual(runner.finishedTurns.heldIds(), []);
  assert.equal(starts, 1, 'the prompt ran once');
  runner.finishedTurns.stop();
});

test('continuation registration goes on while the relay answers 5xx, and is still discarded after three refusals', async () => {
  let registrationCalls = 0;
  const stub = makeApiStub({
    routeResponses: {
      '/api/continuation-turn': () => {
        registrationCalls += 1;
        if (registrationCalls <= 5) throw Object.assign(new Error('HTTP 503 /api/continuation-turn: RELAY_STORAGE_HOLD'), { status: 503 });
        return { messageId: 'cont-held', attemptId: 'attempt-cont-held' };
      },
    },
  });
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, continuationRetryDelayMs: 1, continuationOutageWindowMs: 60_000, continuationOutageMaxDelayMs: 4 });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'e2e suite' }]));
  turn.emit(resultMessage('Started.', 'native-1'));
  assert.equal(await pending, true);
  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('bash-1'));
  turn.emit(userReplay('<task-notification>bash-1 completed</task-notification>'));
  turn.emit(assistantText('Done in the background.'));
  turn.emit(resultMessage('Done in the background.', 'native-1'));
  const answer = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-held'),
    { label: 'continuation answered after the outage' },
  );
  assert.equal(answer.body.attemptId, 'attempt-cont-held');
  assert.equal(registrationCalls, 6, 'five 503s were not three strikes');
});

test('a stale_attempt 409 on the response drops the reply instead of requeueing', async () => {
  // The row already moved on to another attempt (requeued and re-delivered
  // elsewhere); a requeue from this one would 409 the same way, and looping on
  // it would fight the attempt that now owns the row.
  const staleError = Object.assign(new Error('HTTP 409 /api/response: stale_attempt'), {
    status: 409,
    detail: 'stale_attempt',
  });
  const stub = makeApiStub({ routeResponses: { '/api/response': () => { throw staleError; } } });
  const runner = makeRunner({
    stub,
    startImpl: () => fakeTurn([initMessage('native-1'), resultMessage('done', 'native-1')]),
  });
  assert.equal(await runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'attempt-old' } }), true);
  assert.ok(
    !stub.calls.find((call) => call.routePath === '/api/requeue'),
    'a superseded attempt must not yank the row back',
  );
});

test('continuation registration retries reuse ONE operationId and adopt the minted attempt', async () => {
  // First registration answer is truthy but empty (retried); the relay dedupes
  // the retry on the operationId, so re-minting the key here would create a
  // second row whenever the first response was created but lost in flight.
  const stub = makeApiStub({
    routeResponses: {
      '/api/continuation-turn': (body, attempt) => (attempt === 0
        ? { ok: true }
        : { messageId: 'cont-9', attemptId: 'attempt-cont-9' }),
    },
  });
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'e2e suite' }]));
  turn.emit(resultMessage('Runs started; I will be notified.', 'native-1'));
  assert.equal(await pending, true);

  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('bash-1'));
  turn.emit(userReplay('<task-notification>bash-1 completed</task-notification>'));
  turn.emit(assistantText('All three runs passed.'));
  turn.emit(resultMessage('All three runs passed.', 'native-1'));

  const continuationResponse = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-9'),
    { label: 'continuation response' },
  );
  const registrations = stub.calls.filter((call) => call.routePath === '/api/continuation-turn');
  assert.equal(registrations.length, 2);
  assert.ok(registrations[0].body.operationId, 'the registration carries an idempotency key');
  assert.equal(registrations[0].body.operationId, registrations[1].body.operationId);
  // The turn's writes echo the attempt the row was finally minted under.
  assert.equal(continuationResponse.body.attemptId, 'attempt-cont-9');

  turn.endInput();
  await settled(runner);
});

test('first turn persists the native session id and later spawns resume it', async () => {
  const stub = makeApiStub();
  const capturedSpawns = [];
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      capturedSpawns.push(params);
      return fakeTurn([initMessage('native-1'), resultMessage('done', 'native-1')]);
    },
  });

  await runner.handlePendingPayload({ message: { ...baseMessage, claudeNativeSessionId: null } });
  assert.equal(capturedSpawns[0].resume, '');
  const persist = stub.calls.find((call) => call.routePath === '/api/claude-native-session');
  assert.ok(persist, 'native session id must be persisted');
  assert.deepEqual(persist.body, { conversationId: 'conv-1', claudeNativeSessionId: 'native-1' });
  const response = stub.calls.find((call) => call.routePath === '/api/response');
  assert.equal(response.body.text, 'done');

  // The first process wound down (its stream ended); the next turn's fresh
  // spawn resumes from the worker cache.
  await settled(runner);
  await runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', claudeNativeSessionId: null } });
  assert.equal(capturedSpawns.length, 2);
  assert.equal(capturedSpawns[1].resume, 'native-1');
});

test('a respawned worker resumes from the server-persisted id (kill survival)', async () => {
  const stub = makeApiStub();
  const capturedSpawns = [];
  // Fresh runner = freshly spawned worker process after a kill.
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      capturedSpawns.push(params);
      return fakeTurn([initMessage('native-2'), resultMessage('resumed fine', 'native-2')]);
    },
  });
  await runner.handlePendingPayload({ message: { ...baseMessage, claudeNativeSessionId: 'native-1' } });
  assert.equal(capturedSpawns[0].resume, 'native-1');
  // The (possibly new) session id from the resumed turn is persisted so the
  // chain keeps working across further restarts.
  const persist = stub.calls.find((call) => call.routePath === '/api/claude-native-session');
  assert.equal(persist.body.claudeNativeSessionId, 'native-2');
});

test('a resuming spawn relocates the transcript into the current CWD first', async () => {
  const stub = makeApiStub();
  const relocations = [];
  const order = [];
  const runner = createClaudeSessionRunner({
    api: stub.api,
    sdkSessionId: 'conv-1',
    // A worker respawned by the CWD relaunch runs in the new workspace root,
    // while the session id still points at the old root's transcript.
    cwd: '/tmp/new-root',
    // The fixture folder exists on no host.
    checkWorkingDirectoryImpl: () => null,
    relocateTranscriptImpl: (params) => {
      relocations.push(params);
      order.push('relocate');
      return { status: 'moved' };
    },
    startClaudeSessionImpl: () => {
      order.push('spawn');
      return fakeTurn([initMessage('native-1'), resultMessage('ok', 'native-1')]);
    },
  });

  await runner.handlePendingPayload({ message: { ...baseMessage, claudeNativeSessionId: 'native-1' } });

  assert.deepEqual(order, ['relocate', 'spawn']);
  assert.equal(relocations[0].nativeSessionId, 'native-1');
  assert.equal(relocations[0].cwd, '/tmp/new-root');
});

test('a first turn has no transcript to relocate', async () => {
  const stub = makeApiStub();
  const relocations = [];
  const runner = makeRunner({
    stub,
    relocateTranscriptImpl: (params) => {
      relocations.push(params);
      return { status: 'skipped' };
    },
    startImpl: () => fakeTurn([initMessage('native-1'), resultMessage('ok', 'native-1')]),
  });

  await runner.handlePendingPayload({ message: { ...baseMessage, claudeNativeSessionId: null } });

  assert.deepEqual(relocations, []);
});

test('failed persist is retried on the next init instead of being cached', async () => {
  const failRoutes = new Set(['/api/claude-native-session']);
  const stub = makeApiStub({ failRoutes });
  const runner = makeRunner({
    stub,
    startImpl: () => fakeTurn([initMessage('native-1'), resultMessage('ok', 'native-1')]),
  });
  await runner.handlePendingPayload({ message: { ...baseMessage, claudeNativeSessionId: null } });
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/claude-native-session').length, 1);

  failRoutes.clear();
  await settled(runner);
  await runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', claudeNativeSessionId: null } });
  const persists = stub.calls.filter((call) => call.routePath === '/api/claude-native-session');
  assert.equal(persists.length, 2, 'persist must be retried after a failure');
});

test('per-turn model and effort reach the SDK spawn', async () => {
  const stub = makeApiStub();
  const capturedSpawns = [];
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      capturedSpawns.push(params);
      return fakeTurn([initMessage('native-1'), resultMessage('ok', 'native-1')]);
    },
  });
  await runner.handlePendingPayload({
    message: {
      ...baseMessage,
      model: 'claude-opus-5[1m]',
      providerModel: 'claude-sonnet-5',
      reasoningEffort: 'xhigh',
    },
  });
  assert.equal(capturedSpawns[0].model, 'claude-opus-5[1m]');
  assert.equal(capturedSpawns[0].reasoningEffort, 'xhigh');
});

test('ultracode reaches the SDK spawn as the sentinel, not a bare effort', async () => {
  const stub = makeApiStub();
  const capturedSpawns = [];
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      capturedSpawns.push(params);
      return fakeTurn([initMessage('native-1'), resultMessage('ok', 'native-1')]);
    },
  });
  await runner.handlePendingPayload({
    message: { ...baseMessage, reasoningEffort: 'ultracode' },
  });
  // The adapter owns the translation to effort 'xhigh' + settings flags; the
  // runner must hand it the sentinel untouched.
  assert.equal(capturedSpawns[0].reasoningEffort, 'ultracode');
});

test('mid-session effort changes toggle the ultracode flags, idempotently', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn({ echoPushes: true });
  const flagCalls = [];
  turn.applyFlagSettings = async (settings) => { flagCalls.push(settings); };
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage, reasoningEffort: 'medium' } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);
  assert.deepEqual(flagCalls, [], 'spawn-time effort must not produce a flag-settings call');

  const second = runner.handlePendingPayload({
    message: { ...baseMessage, id: 'q-2', text: 'go ultracode', reasoningEffort: 'ultracode' },
  });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(resultMessage('ultracode answer', 'native-1'));
  assert.equal(await second, true);
  assert.deepEqual(flagCalls, [
    { ultracode: true, enableWorkflows: true, effortLevel: 'xhigh' },
  ]);

  // Same effort again: no redundant control request.
  const third = runner.handlePendingPayload({
    message: { ...baseMessage, id: 'q-3', text: 'still ultracode', reasoningEffort: 'ultracode' },
  });
  await waitFor(() => turn.pushed.length === 3, { label: 'third push' });
  turn.emit(resultMessage('still ultracode', 'native-1'));
  assert.equal(await third, true);
  assert.equal(flagCalls.length, 1, 'unchanged effort must not re-send flag settings');

  // Leaving ultracode clears the session flags alongside the new effort.
  const fourth = runner.handlePendingPayload({
    message: { ...baseMessage, id: 'q-4', text: 'back to high', reasoningEffort: 'high' },
  });
  await waitFor(() => turn.pushed.length === 4, { label: 'fourth push' });
  turn.emit(resultMessage('back to high', 'native-1'));
  assert.equal(await fourth, true);
  assert.deepEqual(flagCalls[1], { ultracode: null, enableWorkflows: null, effortLevel: 'high' });

  turn.endInput();
  await settled(runner);
});

// The auto-compact window's spawn and respawn: claude-compaction-window.test.mjs.

test('sdk failure publishes a terminal response instead of hanging the queue', async () => {
  const stub = makeApiStub();
  const runner = makeRunner({
    stub,
    startImpl: () => {
      throw new Error('spawn failed');
    },
  });
  const handled = await runner.handlePendingPayload({ message: { ...baseMessage } });
  assert.equal(handled, true);
  const response = stub.calls.find((call) => call.routePath === '/api/response');
  assert.ok(response);
  assert.match(response.body.text, /spawn failed/);
  assert.equal(response.body.terminalError.kind, 'claude-turn-failed');
});

test('subagent stream text never stands in for the answer', async () => {
  const stub = makeApiStub();
  const runner = makeRunner({
    stub,
    startImpl: () => fakeTurn([
      initMessage('native-1'),
      // Main thread narrates, then a subagent streams after it. The stream
      // ends without a result envelope, so the fallback text is published.
      {
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Main thread answer.' } },
      },
      {
        type: 'stream_event',
        parent_tool_use_id: 'toolu_sub',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Subagent chatter here.' } },
      },
    ]),
  });

  await runner.handlePendingPayload({ message: { ...baseMessage } });
  const response = stub.calls.find((call) => call.routePath === '/api/response');
  assert.ok(response, 'a response must be published');
  assert.equal(response.body.text, 'Main thread answer.');

  // The subagent text still reached the stream channel, tagged to its run.
  const subagentStream = stub.calls.find((call) => call.routePath === '/api/stream' && call.body.subagentRunId);
  assert.equal(subagentStream.body.subagentRunId, 'toolu_sub');
  assert.equal(subagentStream.body.text, 'Subagent chatter here.');
});

test('thoughts from the sdk stream reach the relay thought channel', async () => {
  const stub = makeApiStub();
  const runner = makeRunner({
    stub,
    startImpl: () => fakeTurn([
      initMessage('native-1'),
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [
            { type: 'thinking', thinking: 'Weighing the options.' },
            { type: 'text', text: 'Checking the config first.' },
            { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/etc/hosts' } },
          ],
        },
      },
      resultMessage('All set.', 'native-1'),
    ]),
  });

  await runner.handlePendingPayload({ message: { ...baseMessage } });
  const thoughts = stub.calls.filter((call) => call.routePath === '/api/thought');
  assert.equal(thoughts.length, 2, 'thinking and interim narration both publish');
  assert.equal(thoughts[0].body.text, 'Weighing the options.');
  assert.equal(thoughts[1].body.text, 'Checking the config first.');
  assert.ok(thoughts[0].body.reasoningId !== thoughts[1].body.reasoningId);
  const response = stub.calls.find((call) => call.routePath === '/api/response');
  assert.equal(response.body.text, 'All set.');
});

test('Gemini API with Hidden thoughts: the CLI still streams thinking blocks (it sends no display), the worker leaves them out per turn', async () => {
  const { createBridgeClaudeBackend } = await import('../model-bridge/bridge-claude-backend.mjs');
  const backend = createBridgeClaudeBackend({
    kind: 'gemini',
    bridge: { baseUrl: 'http://127.0.0.1:43210', token: 'fake-bridge-token-abcdef0123456789' },
    configDir: nodePathModule.join(osModule.tmpdir(), 'oar-test-gemini-claude'),
    catalog: { defaultModel: 'gemini-fake-pro', isModel: (id) => id.startsWith('gemini-fake') },
  });
  // What the CLI streams back from the bridge: a thinking block, then
  // narration before a tool call.
  const thinkingTurn = (sessionId) => fakeTurn([
    initMessage(sessionId),
    {
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        content: [
          { type: 'thinking', thinking: 'Weighing the options.' },
          { type: 'text', text: 'Checking the config first.' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/home/dev/notes.txt' } },
        ],
      },
    },
    resultMessage('All set.', sessionId),
  ]);
  let thinking = { enabled: true, display: 'omitted' };
  const run = async (id) => {
    const stub = makeApiStub();
    const runner = makeRunner({ stub, backend, getThinking: () => thinking, startImpl: () => thinkingTurn('native-1') });
    await runner.handlePendingPayload({ message: { ...baseMessage, id, model: 'gemini-fake-pro', providerType: 'gemini', providerModel: 'gemini-fake-pro' } });
    return {
      thoughts: stub.calls.filter((call) => call.routePath === '/api/thought').map((call) => call.body.text),
      answer: stub.calls.find((call) => call.routePath === '/api/response')?.body.text,
    };
  };
  const hidden = await run('msg-hidden');
  assert.equal(hidden.answer, 'All set.');
  assert.deepEqual(hidden.thoughts, ['Checking the config first.'], 'narration stays, the thinking text does not');
  thinking = { enabled: true, display: 'summarized' };
  const shown = await run('msg-shown');
  assert.deepEqual(shown.thoughts, ['Weighing the options.', 'Checking the config first.']);
});

test('Gemini API with Hidden thoughts: a sub-agent\'s thinking is neither stored in its timeline nor posted', async () => {
  const { createBridgeClaudeBackend } = await import('../model-bridge/bridge-claude-backend.mjs');
  const { createSubagentTimelineRecorder } = await import('./subagent-timeline-recorder.mjs');
  const backend = createBridgeClaudeBackend({
    kind: 'gemini',
    bridge: { baseUrl: 'http://127.0.0.1:43210', token: 'fake-bridge-token-abcdef0123456789' },
    configDir: nodePathModule.join(osModule.tmpdir(), 'oar-test-gemini-claude'),
    catalog: { defaultModel: 'gemini-fake-pro', isModel: (id) => id.startsWith('gemini-fake') },
  });
  const sub = (event) => ({ type: 'stream_event', parent_tool_use_id: 'toolu-sub', event });
  const subagentTurn = (sessionId) => fakeTurn([
    initMessage(sessionId),
    { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'toolu-sub', name: 'Agent', input: { description: 'look around', prompt: 'look' } }] } },
    sub({ type: 'message_start', message: { id: 'msg-sub-1' } }),
    sub({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    sub({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Private sub-agent reasoning.' } }),
    sub({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }),
    sub({ type: 'content_block_stop', index: 0 }),
    sub({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    sub({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Found the file.' } }),
    sub({ type: 'content_block_stop', index: 1 }),
    {
      type: 'assistant',
      parent_tool_use_id: 'toolu-sub',
      message: { id: 'msg-sub-1', model: 'gemini-fake-pro', content: [
        { type: 'thinking', thinking: 'Private sub-agent reasoning.' },
        { type: 'redacted_thinking', data: 'opaque' },
        { type: 'text', text: 'Found the file.' },
      ] },
    },
    resultMessage('Done.', sessionId),
  ]);
  let thinking = { enabled: true, display: 'omitted' };
  const run = async (id) => {
    const stub = makeApiStub();
    const recorder = createSubagentTimelineRecorder({ api: stub.api, conversationId: 'conv-1', setTimer: () => 0, clearTimer: () => {} });
    const runner = makeRunner({ stub, backend, getThinking: () => thinking, subagentTimelineRecorder: recorder, startImpl: () => subagentTurn('native-1') });
    await runner.handlePendingPayload({ message: { ...baseMessage, id, model: 'gemini-fake-pro', providerType: 'gemini', providerModel: 'gemini-fake-pro' } });
    const stored = [...(recorder.runState('toolu-sub')?.pending.values() || [])];
    await recorder.flush();
    const posted = stub.calls.filter((call) => call.routePath === '/api/subagent-timeline').flatMap((call) => call.body.entries || []);
    return {
      stored: stored.filter((entry) => entry.kind === 'thought'),
      posted: posted.filter((entry) => entry.kind === 'thought').map((entry) => entry.text),
      texts: posted.filter((entry) => entry.kind === 'text').map((entry) => entry.text),
      thoughts: stub.calls.filter((call) => call.routePath === '/api/thought').map((call) => call.body.text),
    };
  };
  const hidden = await run('msg-hidden-sub');
  assert.deepEqual(hidden.stored, [], 'nothing stored');
  assert.deepEqual(hidden.posted, [], 'nothing posted to the timeline');
  assert.deepEqual(hidden.thoughts, [], 'nothing posted as a thought');
  assert.deepEqual(hidden.texts, ['Found the file.'], 'the sub-agent\'s text stays');
  thinking = { enabled: true, display: 'summarized' };
  const shown = await run('msg-shown-sub');
  assert.ok(shown.posted.includes('Private sub-agent reasoning.'), 'shown thoughts still reach the timeline');
});

test('ExitPlanMode board falls back to the plan file when input.plan is empty', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const planFilePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plan-board-')), 'plan.md');
  fs.writeFileSync(planFilePath, '# Plan\n1. first\n2. second\n');
  t.after(() => fs.rmSync(path.dirname(planFilePath), { recursive: true, force: true }));

  const stub = makeApiStub();
  let capturedCanUseTool = null;
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      capturedCanUseTool = params.canUseTool;
      return turn;
    },
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage, relayMode: 'plan' } });
  turn.emit(initMessage('native-1'));
  await waitFor(() => capturedCanUseTool, { label: 'canUseTool wired' });
  const decision = await capturedCanUseTool('ExitPlanMode', { plan: '', planFilePath }, {});
  assert.equal(decision.behavior, 'deny', 'plan approval must come from the board, not the turn');
  turn.emit(resultMessage('Plan is ready for review.', 'native-1'));
  await pending;
  turn.endInput();
  const board = stub.calls.find((call) => call.routePath === '/api/relay-board');
  assert.ok(board, 'plan board must be posted');
  assert.match(board.body.body, /1\. first/);
  assert.equal(board.body.boardType, 'plan_ready');
  // The one shared list, "Approve plan" first.
  assert.deepEqual(JSON.parse(JSON.stringify(board.body.actions)), JSON.parse(JSON.stringify(PLAN_BOARD_ACTIONS)));
  assert.equal(board.body.actions[0].id, 'approve_only');
});

test('a hand-over whose plan cannot be read: the turn\'s reply becomes the plan card', async () => {
  const stub = makeApiStub();
  let capturedCanUseTool = null;
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      capturedCanUseTool = params.canUseTool;
      return turn;
    },
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage, relayMode: 'plan' } });
  turn.emit(initMessage('native-1'));
  await waitFor(() => capturedCanUseTool, { label: 'canUseTool wired' });
  const decision = await capturedCanUseTool('ExitPlanMode', { plan: '', planFilePath: '/home/dev/plans/not-there.md' }, {});
  assert.equal(decision.behavior, 'deny');
  assert.match(decision.message, /Restate the complete plan as your final message/);
  assert.equal(stub.calls.find((call) => call.routePath === '/api/relay-board'), undefined, 'nothing to show yet');
  turn.emit(resultMessage('The plan, restated as one paragraph without any list.', 'native-1'));
  await pending;
  turn.endInput();
  const boards = stub.calls.filter((call) => call.routePath === '/api/relay-board');
  assert.equal(boards.length, 1);
  assert.equal(boards[0].body.boardType, 'plan_ready');
  assert.equal(boards[0].body.body, 'The plan, restated as one paragraph without any list.');
  assert.equal(boards[0].body.context.source, 'plan-mode-fallback');
});

test('a plan-mode turn that ends without a hand-over posts no plan card, list lines or not', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage, relayMode: 'plan' } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('Both answers are in:\n\n- the first one is settled\n- the second one too', 'native-1'));
  await pending;
  turn.endInput();
  assert.equal(stub.calls.find((call) => call.routePath === '/api/relay-board'), undefined);
  assert.ok(stub.calls.find((call) => call.routePath === '/api/response'), 'the reply itself went out');
});

test('plan board payload requires plan text', () => {
  assert.equal(buildClaudePlanReadyBoardPayload({ message: baseMessage, planText: '' }), null);
  const payload = buildClaudePlanReadyBoardPayload({ message: baseMessage, planText: '1. a\n2. b' });
  assert.equal(payload.boardType, 'plan_ready');
  assert.equal(payload.messageId, 'q-1');
});

test('context usage is read at each result over the live transport', async () => {
  const stub = makeApiStub();
  const events = [];
  const turn = scriptedTurn();
  turn.getContextUsage = async () => {
    events.push('getContextUsage');
    return { totalTokens: 247100, maxTokens: 1000000, percentage: 24.71, categories: [] };
  };

  const runner = makeRunner({
    stub,
    sdkSessionId: 'sess-1',
    startImpl: () => turn,
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('done', 'native-1'));
  await pending;

  assert.deepEqual(events, ['getContextUsage'], 'read exactly once per turn');
  const post = stub.calls.find((call) => call.routePath === '/api/claude-context-usage');
  assert.ok(post, 'context usage must be published');
  assert.equal(post.body.conversationId, 'conv-1');
  assert.equal(post.body.sdkSessionId, 'sess-1');
  assert.equal(post.body.contextUsage.totalTokens, 247100);
  turn.endInput();
});

test('a runtime without the context control request still completes the turn', async () => {
  const stub = makeApiStub();
  const runner = makeRunner({
    stub,
    startImpl: () => fakeTurn([initMessage('native-1'), resultMessage('done', 'native-1')]),
  });

  const handled = await runner.handlePendingPayload({ message: { ...baseMessage } });
  assert.equal(handled, true);
  assert.ok(stub.calls.find((call) => call.routePath === '/api/response'), 'response still published');
  assert.ok(
    !stub.calls.find((call) => call.routePath === '/api/claude-context-usage'),
    'nothing to publish when the runtime cannot report context',
  );
});

test('plan usage publishes a session cost even when the SDK reports no model breakdown', async () => {
  // The experimental /usage control request is optional; when it is missing the
  // stable result fields are the whole payload, and `total_cost_usd` can arrive
  // without `modelUsage`. Skipping that turn would silently drop session cost.
  const stub = makeApiStub();
  const runner = makeRunner({
    stub,
    startImpl: () => fakeTurn([
      initMessage('native-1'),
      { ...resultMessage('done', 'native-1'), total_cost_usd: 0.42 },
    ]),
  });

  assert.equal(await runner.handlePendingPayload({ message: { ...baseMessage } }), true);
  const post = stub.calls.find((call) => call.routePath === '/api/claude-plan-usage');
  assert.ok(post, 'plan usage must be published for a cost-only result');
  assert.equal(post.body.totalCostUsd, 0.42);
  assert.equal(post.body.usage, null);
});

test('a turn that reports no usage at all publishes no plan usage', async () => {
  const stub = makeApiStub();
  const runner = makeRunner({
    stub,
    startImpl: () => fakeTurn([initMessage('native-1'), resultMessage('done', 'native-1')]),
  });

  assert.equal(await runner.handlePendingPayload({ message: { ...baseMessage } }), true);
  assert.ok(
    !stub.calls.find((call) => call.routePath === '/api/claude-plan-usage'),
    'nothing usable to report',
  );
});

test('failing usage publishes do not disturb the response', async () => {
  const stub = makeApiStub({ failRoutes: new Set(['/api/claude-plan-usage', '/api/claude-context-usage']) });
  const turn = fakeTurn([
    initMessage('native-1'),
    { ...resultMessage('done', 'native-1'), total_cost_usd: 1.5 },
  ]);
  turn.getContextUsage = async () => ({ totalTokens: 10, maxTokens: 100, percentage: 10, categories: [] });
  const runner = makeRunner({ stub, startImpl: () => turn });

  assert.equal(await runner.handlePendingPayload({ message: { ...baseMessage } }), true);
  const response = stub.calls.find((call) => call.routePath === '/api/response');
  assert.equal(response.body.text, 'done');
});

test('a throwing stream publishes a terminal response and releases the input', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.fail(new Error('boom'));
  const handled = await pending;
  assert.equal(handled, true);
  const response = stub.calls.find((call) => call.routePath === '/api/response');
  assert.match(response.body.text, /boom/);
  assert.equal(response.body.terminalError.kind, 'claude-turn-failed');
  assert.ok(turn.endInputCalls >= 1, 'a dead stream must release the input');
  await settled(runner);
});

// ---------------------------------------------------------------------------
// Persistent-process behavior (the 2353a9eb incident class)

test('a backgrounded bash task keeps the process alive and its continuation publishes as its own turn', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'e2e suite' }]));
  turn.emit(resultMessage('Runs started; I will be notified.', 'native-1'));
  assert.equal(await pending, true);

  const firstResponse = stub.calls.find((call) => call.routePath === '/api/response');
  assert.equal(firstResponse.body.text, 'Runs started; I will be notified.');
  assert.equal(turn.endInputCalls, 0, 'the CLI process must survive the reply while the task runs');

  // The task settles; the CLI dequeues its notification as a fresh turn.
  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('bash-1'));
  turn.emit(userReplay('<task-notification>bash-1 completed</task-notification>'));
  turn.emit(assistantText('All three runs passed.'));
  turn.emit(resultMessage('All three runs passed.', 'native-1'));

  const continuationResponse = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  assert.equal(continuationResponse.body.text, 'All three runs passed.');
  // The synthetic row's writes are fenced to the attempt it was minted under.
  assert.equal(continuationResponse.body.attemptId, 'attempt-cont-1');
  const registration = stub.calls.find((call) => call.routePath === '/api/continuation-turn');
  assert.equal(registration.body.conversationId, 'conv-1');
  assert.ok(registration.body.operationId, 'the registration carries an idempotency key');
  // The settled-task activity line lands on the continuation turn.
  const activity = stub.calls.find((call) => call.routePath === '/api/activity' && call.body.messageId === 'cont-1');
  assert.match(activity.body.text, /bash-1 completed/);
  assert.equal(activity.body.attemptId, 'attempt-cont-1');
  assert.equal(turn.endInputCalls, 0, 'still alive after the continuation');
  turn.endInput();
  await settled(runner);
});

test('a background-task continuation with no user-replay (real SDK shape) still publishes', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'sleep 8' }]));
  turn.emit(resultMessage('Started; I will be notified.', 'native-1'));
  assert.equal(await pending, true);

  // Real SDK continuation shape, captured from the live SDK via a scratch probe:
  // the task settles (background_tasks_changed []), a completion notification
  // arrives, then a BARE init opens the continuation turn followed straight by
  // assistant/result — there is NO user-message replay. Before the init-boundary
  // fix, resolveContext() dropped the assistant frame as between-turn chatter and
  // the continuation never reached the relay (the live "silent continuation" bug).
  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('bash-1'));
  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('FINISHED'));
  turn.emit(resultMessage('FINISHED', 'native-1'));

  const continuationResponse = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  assert.equal(continuationResponse.body.text, 'FINISHED');
  const registration = stub.calls.find((call) => call.routePath === '/api/continuation-turn');
  assert.ok(registration, 'the continuation registered its own relay turn');

  turn.endInput();
  await settled(runner);
});

test('a settled task keeps the process alive for its continuation even when the notification is silent', async (t) => {
  useFakeClock(t);
  const stub = makeApiStub();
  const turn = scriptedTurn();
  // A short idle window with a fast lifecycle poll so an idle-out would fire
  // within the test; the settle-grace must hold the process open regardless.
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    idleShutdownMs: 40,
    lifecyclePollMs: 10,
    notificationGraceMs: 500,
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'e2e suite' }]));
  turn.emit(resultMessage('Runs started; I will be notified.', 'native-1'));
  assert.equal(await pending, true);

  // The task settles and its completion notification is silent (skip_transcript).
  // Before the settle-grace fix this left nothing pinning the process, so it
  // idled out in the gap before the continuation's first traffic and the
  // "you will be notified" turn was lost until the next user message respawned it.
  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('bash-1', 'completed', { skipTranscript: true }));

  await waitFor(() => runner._getProcess().taskSettledAt, { label: 'the task settle is seen' });
  await streamHandled(runner);

  // Ten idle windows later, still inside the settle grace: the process must
  // still be alive.
  await advance(t, 400);
  assert.ok(runner._getProcess(), 'the process must survive the settle→continuation gap');
  assert.equal(turn.endInputCalls, 0, 'no idle-out endInput during the settle grace');

  // The continuation then arrives and publishes as its own turn.
  turn.emit(userReplay('<task-notification>bash-1 completed</task-notification>'));
  turn.emit(assistantText('All three runs passed.'));
  turn.emit(resultMessage('All three runs passed.', 'native-1'));
  const continuationResponse = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  assert.equal(continuationResponse.body.text, 'All three runs passed.');

  turn.endInput();
  await settled(runner);
});

test('a second user message reuses the live process instead of respawning', async () => {
  const stub = makeApiStub();
  const spawns = [];
  const turn = scriptedTurn({ echoPushes: true });
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      spawns.push(params);
      return turn;
    },
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'dev server' }]));
  turn.emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'second question' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(assistantText('second answer'));
  turn.emit(resultMessage('second answer', 'native-1'));
  assert.equal(await second, true);

  assert.equal(spawns.length, 1, 'one CLI process carries both turns');
  const responses = stub.calls.filter((call) => call.routePath === '/api/response');
  assert.deepEqual(responses.map((call) => [call.body.messageId, call.body.text]), [
    ['q-1', 'first answer'],
    ['q-2', 'second answer'],
  ]);
  turn.endInput();
  await settled(runner);
});

// A "/x" the relay delivers is text the user chose to send as text (the
// composer's warn-once guard; the API takes it as-is). The Claude CLI runs a
// prompt whose last text block, trimmed, starts with "/" as a slash command —
// live on 2026-09-26 "/help what is 3 + 4?" ran as the CLI's /help between
// turns, the model never saw it, and the next turn's reply landed on its row.
const pushedTextOf = (content) => (Array.isArray(content)
  ? content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
  : String(content));
const lastTextBlockReadsAsCommand = (content) => {
  const blocks = Array.isArray(content) ? content : [{ type: 'text', text: content }];
  const last = blocks.at(-1);
  return last?.type === 'text' && String(last.text).trim().startsWith('/');
};

test('a "/x" delivered between turns reaches the CLI as text behind the guard, and its echo attaches to its row', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  // First turn of a fresh process.
  const first = runner.handlePendingPayload({
    message: { ...baseMessage, text: '/help what is 3 + 4? Answer in words.' },
  });
  await waitFor(() => turn.pushed.length === 1, { label: 'first push' });
  assert.equal(pushedTextOf(turn.pushed[0]), `${SLASH_COMMAND_GUARD}/help what is 3 + 4? Answer in words.`);
  assert.equal(lastTextBlockReadsAsCommand(turn.pushed[0]), false, 'the CLI must not read it as a command');
  // The CLI echoes the prompt exactly as pushed — guard included.
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay(pushedTextOf(turn.pushed[0])));
  turn.emit(assistantText('Seven.'));
  turn.emit(resultMessage('Seven.', 'native-1'));
  assert.equal(await first, true);

  // Between turns, on the live process.
  const second = runner.handlePendingPayload({
    message: { ...baseMessage, id: 'q-2', text: '/help what is 10 - 2? Answer in words.' },
  });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  assert.equal(pushedTextOf(turn.pushed[1]), `${SLASH_COMMAND_GUARD}/help what is 10 - 2? Answer in words.`);
  assert.equal(lastTextBlockReadsAsCommand(turn.pushed[1]), false);
  turn.emit(userReplay(pushedTextOf(turn.pushed[1])));
  turn.emit(assistantText('Eight.'));
  turn.emit(resultMessage('Eight.', 'native-1'));
  assert.equal(await second, true);

  const responses = stub.calls.filter((call) => call.routePath === '/api/response');
  assert.deepEqual(responses.map((call) => [call.body.messageId, call.body.text]), [
    ['q-1', 'Seven.'],
    ['q-2', 'Eight.'],
  ]);
  assert.equal(stub.calls.some((call) => call.routePath === '/api/continuation-turn'), false,
    'no echo was mistaken for a turn the CLI opened by itself');
  // The guard is for the CLI only: nothing the worker hands back carries it.
  assert.equal(JSON.stringify(stub.calls).includes(SLASH_COMMAND_GUARD), false);
  turn.endInput();
  await settled(runner);
});

test('plain text and a mid-text "/" are pushed untouched', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage, text: 'open C:/git/x and the /tmp dir' } });
  await waitFor(() => turn.pushed.length === 1, { label: 'first push' });
  assert.deepEqual(turn.pushed[0], [{ type: 'text', text: 'open C:/git/x and the /tmp dir' }]);
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('open C:/git/x and the /tmp dir'));
  turn.emit(assistantText('done'));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await first, true);
  const response = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1');
  assert.equal(response.body.text, 'done');
  turn.endInput();
  await settled(runner);
});

test('a delivered message queued behind a continuation keeps its own reply', async () => {
  const stub = makeApiStub();
  // No echo: the real CLI replays a queued message only when it dequeues it,
  // which for this test's scenario is AFTER the continuation's own result
  // (an immediate mid-turn replay means absorption — covered separately).
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'job' }]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await first, true);

  // Continuation begins...
  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('agent-1'));
  turn.emit(userReplay('<task-notification>agent-1 completed</task-notification>'));
  turn.emit(assistantText('agent finished; wrapping up'));
  // ...and the user sends a new message mid-continuation. The CLI queues it;
  // the relay reply must not swallow the continuation's output.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'status?' } });
  await tick(20);
  turn.emit(resultMessage('agent finished; wrapping up', 'native-1'));
  const contResponse = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  assert.equal(contResponse.body.text, 'agent finished; wrapping up');

  // Now the CLI dequeues the pushed user message as its own turn.
  turn.emit(userReplay('status?'));
  turn.emit(assistantText('here is the status'));
  turn.emit(resultMessage('here is the status', 'native-1'));
  assert.equal(await second, true);
  const secondResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(secondResponse.body.text, 'here is the status');
  turn.endInput();
  await settled(runner);
});

test('a replay landing while a finished continuation still registers keeps the continuation answer', async () => {
  // The continuation's turn ENDED (its result is buffered) but its row is
  // still being registered, so it is still activeCtx. A delivered message's
  // replay landing then used to be read as an absorption: handoffAbsorbedTurn
  // discarded the continuation and its buffered answer. The answer now
  // publishes on the continuation row first and the message gets its own turn.
  let releaseRegistration = null;
  const stub = makeApiStub({
    routeResponses: {
      '/api/continuation-turn': () => new Promise((resolve) => {
        releaseRegistration = () => resolve({ messageId: 'cont-1', attemptId: 'attempt-cont-1' });
      }),
    },
  });
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'job' }]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await first, true);

  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('agent-1'));
  turn.emit(taskNotificationReplay());
  turn.emit(assistantText('the agent found the bug'));
  turn.emit(resultMessage('the agent found the bug', 'native-1'));
  await waitFor(() => releaseRegistration && runner._getProcess().activeCtx?.resultBuffered, { label: 'continuation finished, still registering' });

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'status?' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 1, { label: 'q-2 pushed' });
  turn.emit(userReplay('status?'));
  await tick(20);
  releaseRegistration();
  turn.emit(assistantText('here is the status'));
  turn.emit(resultMessage('here is the status', 'native-1'));
  assert.equal(await second, true);

  const responseFor = (id) => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === id);
  await waitFor(() => responseFor('cont-1'), { label: 'the continuation answer published' });
  assert.equal(responseFor('cont-1').body.text, 'the agent found the bug');
  assert.equal(responseFor('q-2').body.text, 'here is the status');
  assert.notEqual(responseFor('q-2').body.absorbed, true, 'q-2 is its own turn, not an absorption');
  assert.equal(stub.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'cont-1'), undefined,
    'the continuation row was not dropped');
  // The continuation published before the delivered turn did.
  const order = stub.calls.filter((call) => call.routePath === '/api/response').map((call) => call.body.messageId);
  assert.ok(order.indexOf('cont-1') < order.indexOf('q-2'));
  turn.endInput();
  await settled(runner);
});

test('a message absorbed into a running continuation completes on that turn result', async () => {
  // The 2026-08-18 deadlock (conv f93135ac row 962c36b1): the CLI dequeued a
  // pushed message INTO the running background-continuation turn (its replay
  // arrived while the continuation context was active) and emitted ONE result
  // for the whole turn. The delivered row must get that result — not sit in
  // pendingDelivered forever while the continuation swallows the answer.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'job' }]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await first, true);

  // Continuation opens and is mid-flight...
  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('agent-1'));
  turn.emit(userReplay('<task-notification>agent-1 completed</task-notification>'));
  turn.emit(assistantText('checking what the agent produced'));
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(20);
  // Pushed into a continuation: no hidden steer note — the running work is
  // the CLI's own follow-up, not a request of the user's to keep going with.
  const pushedText = JSON.stringify(turn.pushed.at(-1));
  assert.match(pushedText, /quick question/);
  assert.equal(/Sent while you were still working/.test(pushedText), false);
  // ...and the CLI dequeues the pushed message into the SAME turn (steering):
  // replay mid-turn, then the turn's single result.
  turn.emit(userReplay('quick question'));
  turn.emit(assistantText('here is the answer'));
  turn.emit(resultMessage('here is the answer', 'native-1'));

  assert.equal(await second, true);
  const secondResponse = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2'),
    { label: 'absorbed message response' },
  );
  assert.equal(secondResponse.body.text, 'here is the answer');
  // The handed-off continuation streamed no text, so it settles by requeue
  // (the server drops a processing continuation quietly) — never a response
  // that would swallow the answer.
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'cont-1'),
    { label: 'continuation requeue-drop' },
  );
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    undefined,
  );
  assert.equal(runner._getProcess().pendingDelivered.length, 0);
  turn.endInput();
  await settled(runner);
});

test('a message absorbed into a running delivered turn frees both rows', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit({
    type: 'stream_event',
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'working on it' } },
  });
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/stream' && call.body.messageId === 'q-1'),
    { label: 'the first turn is streaming before it is absorbed' },
  );
  // Second message lands while the first turn is still streaming; the CLI
  // absorbs it: replay mid-turn, one result for the combined turn.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'and also this' } });
  await tick(20);
  turn.emit(userReplay('and also this'));
  turn.emit(resultMessage('did both things', 'native-1'));

  // The first row settles at the handoff boundary with a merge note — NEVER
  // a requeue, which would re-deliver a prompt the CLI already consumed and
  // execute it twice. The second row owns the turn's result. Both
  // handlePendingPayload calls resolve — nothing is orphaned.
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'q-1'),
    undefined,
  );
  const firstResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1');
  // The absorbed row keeps what it streamed and is stamped absorbed:true, so
  // the transcript merges it with the steered message instead of showing a
  // prose "merged" note in the body.
  assert.equal(firstResponse.body.text, 'working on it');
  assert.equal(firstResponse.body.absorbed, true);
  const secondResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(secondResponse.body.text, 'did both things');
  assert.notEqual(secondResponse.body.absorbed, true);
  assert.equal(runner._getProcess().pendingDelivered.length, 0);
  turn.endInput();
  await settled(runner);
});

test('an absorbed delivered turn that streamed nothing keeps an explanatory stub', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  // No assistant text before the steered message is absorbed.
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'the turn attached' });
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'and also this' } });
  await tick(20);
  turn.emit(userReplay('and also this'));
  turn.emit(resultMessage('did both things', 'native-1'));

  assert.equal(await first, true);
  assert.equal(await second, true);
  const firstResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1');
  // A marker-blind or exported view still needs to know the stub is not the
  // real answer, so the empty case keeps a note — and is still absorbed:true.
  assert.match(firstResponse.body.text, /Answered together with the next message/);
  assert.equal(firstResponse.body.absorbed, true);
  turn.endInput();
  await settled(runner);
});

test('a steered message the CLI folds into the turn (no replay) settles as merged, not stuck', async () => {
  // The real CLI folds a mid-turn push into the running turn and answers
  // everything with ONE result on that turn — it does NOT replay the steered
  // text as its own turn-opening user message, so resolveContext's absorbed
  // handoff never fires. Without the fold reaper the steered row sits in
  // pendingDelivered (queue row stuck `processing`) until the 5-minute
  // watchdog fails it with a bogus "resend" — the 2026-09-19 regression.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    steeredFoldGraceMs: 30,
    lifecyclePollMs: 10,
    pendingDeliveredTimeoutMs: 60_000,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working on it'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'a turn is live' });

  // The user steers a second message mid-turn; it is pushed and marked steered.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'and stop after' } });
  await waitFor(
    () => runner._getProcess().pendingDelivered.length === 1 && runner._getProcess().pendingDelivered[0].steered === true,
    { label: 'the steered entry is pending and tagged' },
  );

  // The CLI folds q-2 into the turn and emits ONE result for the whole turn —
  // no replay for q-2. q-1 owns that result.
  turn.emit(resultMessage('did the work and will stop', 'native-1'));
  assert.equal(await first, true);
  const firstResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1');
  assert.equal(firstResponse.body.text, 'did the work and will stop');
  assert.notEqual(firstResponse.body.absorbed, true);

  // After the short fold grace the steered row settles as merged — done with
  // kind='folded', NOT a watchdog failure.
  assert.equal(await second, true);
  const secondResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(secondResponse.body.kind, 'folded');
  assert.notEqual(secondResponse.body.absorbed, true, 'a fold never claims the reply continues onward');
  assert.match(secondResponse.body.text, /Handled together with the previous reply/);
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'q-2'),
    undefined,
    'a folded steer is never requeued',
  );
  assert.equal(runner._getProcess().pendingDelivered.length, 0, 'nothing left stuck in pendingDelivered');
  turn.endInput();
  await settled(runner);
});

test('multiple messages steered into one turn all settle as merged, in push order', async () => {
  // Multi-steering: the per-turn steer count is unbounded (Claude Code
  // parity). Three mid-turn pushes fold into the same running turn; ONE
  // result answers everything and every steered row settles as merged —
  // oldest first — with nothing left in pendingDelivered.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    steeredFoldGraceMs: 30,
    lifecyclePollMs: 10,
    pendingDeliveredTimeoutMs: 60_000,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working on it'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'a turn is live' });

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'steer two' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 1, { label: 'first steer pending' });
  assert.equal(runner.canAcceptSteering(), true, 'the steer slot is not exhausted by one entry');
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', text: 'steer three' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 2, { label: 'second steer pending' });
  assert.equal(runner.canAcceptSteering(), true, 'still open after two');
  const fourth = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-4', text: 'steer four' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 3, { label: 'third steer pending' });

  turn.emit(resultMessage('did everything at once', 'native-1'));
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.equal(await third, true);
  assert.equal(await fourth, true);

  const firstResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1');
  assert.equal(firstResponse.body.text, 'did everything at once');
  for (const id of ['q-2', 'q-3', 'q-4']) {
    const response = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === id);
    assert.equal(response.body.kind, 'folded', `${id} settles as merged`);
    assert.match(response.body.text, /Handled together with the previous reply/);
  }
  // Push order is settle order: q-2's merge publishes before q-4's.
  const responseOrder = stub.calls
    .filter((call) => call.routePath === '/api/response' && ['q-2', 'q-3', 'q-4'].includes(call.body.messageId))
    .map((call) => call.body.messageId);
  assert.deepEqual(responseOrder, ['q-2', 'q-3', 'q-4']);
  assert.equal(runner._getProcess().pendingDelivered.length, 0, 'nothing left stuck in pendingDelivered');
  turn.endInput();
  await settled(runner);
});

/** Drive q-1 live, steer q-2 into it, and end the turn with no q-2 replay. */
async function foldOneSteer(runner, turn) {
  const first = runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'attempt-1' } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working on it'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'a turn is live' });
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'and stop after', attemptId: 'attempt-2' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 1, { label: 'the steer is pending' });
  turn.emit(resultMessage('did both', 'native-1'));
  assert.equal(await first, true);
  return { second };
}

const ownedIds = (runner) => runner.getActiveQueueMessageIds().map((entry) => entry.id);

test('a folded steer stays owned until its marker is saved, so a heartbeat cannot recover it', async () => {
  // The fold reaper used to splice the entry out BEFORE publishing: from then
  // on getActiveQueueMessageIds stopped reporting the row, a heartbeat
  // recovered it (owner-heartbeat-mismatch / -idle → pending) and it was
  // delivered again — the CLI ran the prompt twice.
  let releaseMarker = null;
  const stub = makeApiStub({
    routeResponses: {
      '/api/response': (body) => (body.messageId === 'q-2'
        ? new Promise((resolve) => { releaseMarker = () => resolve({ ok: true }); })
        : { ok: true }),
    },
  });
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, steeredFoldGraceMs: 30, lifecyclePollMs: 10 });

  const { second } = await foldOneSteer(runner, turn);
  await waitFor(() => releaseMarker, { label: 'the marker publish is in flight' });
  assert.equal(runner._getProcess().pendingDelivered.length, 0, 'spliced out of the pending queue');
  assert.deepEqual(ownedIds(runner), ['q-2'], 'still reported to the heartbeat while it settles');
  const settlingEntry = runner.getActiveQueueMessageIds()[0];
  assert.equal(settlingEntry.attemptId, 'attempt-2');
  assert.equal(settlingEntry.terminalError?.stableCode, 'relay.steer-settle-failed', 'a crash fails it, never requeues it');

  releaseMarker();
  assert.equal(await second, true);
  assert.deepEqual(ownedIds(runner), [], 'released once the relay committed the marker');
  turn.endInput();
  await settled(runner);
});

test('a folded steer whose marker cannot be saved retries, then fails terminally — never requeued', async () => {
  const stub = makeApiStub({
    routeResponses: {
      '/api/response': (body) => {
        if (body.messageId === 'q-2' && !body.terminalError) throw new Error('relay 503');
        return { ok: true };
      },
    },
  });
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    steeredFoldGraceMs: 30,
    lifecyclePollMs: 10,
    settleRetryDelaysMs: [5, 5, 5],
  });

  const { second } = await foldOneSteer(runner, turn);
  assert.equal(await second, true);
  const markerAttempts = stub.calls.filter((call) => call.routePath === '/api/response'
    && call.body.messageId === 'q-2' && !call.body.terminalError);
  assert.equal(markerAttempts.length, 4, 'one attempt plus one per retry delay');
  assert.ok(markerAttempts.every((call) => call.body.kind === 'folded' && call.body.attemptId === 'attempt-2'));
  const terminal = stub.calls.find((call) => call.routePath === '/api/response'
    && call.body.messageId === 'q-2' && call.body.terminalError);
  assert.equal(terminal.body.terminalError.stableCode, 'relay.steer-settle-failed');
  assert.match(terminal.body.text, /already sent to Claude — check the reply above/);
  assert.match(terminal.body.terminalError.guidance, /only if it went unanswered/);
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'q-2'),
    undefined,
    'a prompt Claude already saw is never requeued',
  );
  assert.deepEqual(ownedIds(runner), []);
  turn.endInput();
  await settled(runner);
});

test('a handed-off absorbed turn stays owned while its settle is retried', async () => {
  // The replay handoff detaches the outgoing context before publishing it —
  // the same window as the fold reaper's, with the same double-run result.
  let failures = 1;
  let releaseRetry = null;
  const stub = makeApiStub({
    routeResponses: {
      '/api/response': (body) => {
        if (body.messageId !== 'q-1') return { ok: true };
        if (failures > 0) { failures -= 1; throw new Error('relay 503'); }
        return new Promise((resolve) => { releaseRetry = () => resolve({ ok: true }); });
      },
    },
  });
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, settleRetryDelaysMs: [5] });

  const first = runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'attempt-1' } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'and also this' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 1, { label: 'q-2 pushed' });
  turn.emit(userReplay('and also this'));

  await waitFor(() => releaseRetry, { label: 'the retried handoff publish is in flight' });
  assert.ok(ownedIds(runner).includes('q-1'), 'the handed-off row is still reported while it settles');
  releaseRetry();
  assert.equal(await first, true);
  turn.emit(resultMessage('did both', 'native-1'));
  assert.equal(await second, true);
  assert.equal(stub.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'q-1'), undefined);
  assert.equal(ownedIds(runner).includes('q-1'), false);
  turn.endInput();
  await settled(runner);
});

test('a handoff whose settle is retrying does not freeze the new turn’s stream', async () => {
  // onSdkMessage awaits the handoff settle inside the SDK stream loop to keep
  // the two rows' publishes ordered; it must wait for the FIRST attempt only,
  // or a failing relay write froze the new turn for the whole retry ladder.
  let q1Attempts = 0;
  const stub = makeApiStub({
    routeResponses: {
      '/api/response': (body) => {
        if (body.messageId === 'q-1' && !body.terminalError) {
          q1Attempts += 1;
          if (q1Attempts < 3) throw new Error('relay 503');
        }
        return { ok: true };
      },
    },
  });
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, settleRetryDelaysMs: [300, 300] });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'and also this' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 1, { label: 'q-2 pushed' });
  turn.emit(userReplay('and also this'));
  turn.emit({
    type: 'stream_event',
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'streaming the answer' } },
  });

  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/stream' && call.body.messageId === 'q-2'),
    { label: 'q-2 streams while q-1 is still retrying', timeoutMs: 250 },
  );
  assert.equal(q1Attempts, 1, 'only the first settle attempt preceded the new turn’s output');
  assert.ok(runner.getActiveQueueMessageIds().some((entry) => entry.id === 'q-1'), 'q-1 stays owned while it retries');
  // The turn start report is no transcript write: it goes out when q-2's turn opens.
  const firstQ2Publish = stub.calls.findIndex((call) => call.body?.messageId === 'q-2' && !['/api/activity', '/api/turn-started'].includes(call.routePath));
  const firstQ1Publish = stub.calls.findIndex((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1');
  assert.ok(firstQ1Publish < firstQ2Publish, 'transcript order is kept: q-1’s settle attempt went first');

  turn.emit(resultMessage('streaming the answer', 'native-1'));
  assert.equal(await second, true);
  assert.equal(await first, true);
  assert.equal(q1Attempts, 3);
  turn.endInput();
  await settled(runner);
});

test('a terminal settle that cannot be posted is handed to the heartbeat, still owned', async () => {
  // A persistent error (e.g. a 401 after a token change) used to spin the
  // terminal loop forever.
  const stub = makeApiStub({
    routeResponses: {
      '/api/response': (body) => {
        if (body.messageId === 'q-2') throw new Error('HTTP 401');
        return { ok: true };
      },
      '/api/requeue': (body) => {
        if (body.messageId === 'q-2') throw new Error('HTTP 401');
        return { ok: true };
      },
    },
  });
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub, startImpl: () => turn, steeredFoldGraceMs: 30, lifecyclePollMs: 10, settleRetryDelaysMs: [5], maxTerminalSettleAttempts: 2,
  });

  const { second } = await foldOneSteer(runner, turn);
  assert.equal(await second, true);
  const terminalPosts = stub.calls.filter((call) => call.routePath === '/api/response'
    && call.body.messageId === 'q-2' && call.body.terminalError);
  assert.equal(terminalPosts.length, 2, 'bounded');
  const [handedOver] = runner.getSettleFailed();
  assert.equal(handedOver.id, 'q-2');
  assert.equal(handedOver.attemptId, 'attempt-2');
  assert.equal(handedOver.terminalError.stableCode, 'relay.steer-settle-failed');
  assert.ok(runner.getActiveQueueMessageIds().some((entry) => entry.id === 'q-2'), 'the lease keeps renewing');
  const callsBefore = stub.calls.length;
  await tick(60);
  assert.equal(stub.calls.filter((call) => call.body?.messageId === 'q-2').length,
    stub.calls.slice(0, callsBefore).filter((call) => call.body?.messageId === 'q-2').length, 'no more posting');

  runner.acknowledgeSettleFailed(['q-2']);
  assert.deepEqual(runner.getSettleFailed(), []);
  assert.equal(runner.getActiveQueueMessageIds().some((entry) => entry.id === 'q-2'), false);
  turn.endInput();
  await settled(runner);
});

test('Stop with steers in flight settles them as stopped, not merged, and never requeues', async () => {
  // The Stop cut the turn short, so "Handled together with the
  // previous reply" would claim an answer that never came. They settle
  // kind='stopped' (the client offers Resend) — still no requeue, since the
  // CLI saw the prompts.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  let capturedAbort = null;
  const controlPoller = {
    start: ({ queueMessageId, onAbortTurn }) => {
      if (queueMessageId === 'q-1') capturedAbort = onAbortTurn;
      return {};
    },
    stop: () => {},
  };
  const runner = makeRunner({
    stub, startImpl: () => turn, controlPoller, steeredFoldGraceMs: 30, lifecyclePollMs: 10, stopFollowUpWindowMs: 60,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working on it'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'a turn is live' });
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'steer two' } });
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', text: 'steer three' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 2, { label: 'both steers pushed' });

  await capturedAbort();
  assert.equal(turn.interrupts, 1);
  assert.equal(runner.isDeliveryHeld(), true, 'nothing new is pushed into a turn being stopped');
  turn.emit({ ...resultMessage('', 'native-1'), is_interrupt: true });
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.equal(await third, true);

  for (const id of ['q-2', 'q-3']) {
    const response = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === id);
    assert.equal(response.body.kind, 'stopped', `${id} is stamped stopped`);
    assert.notEqual(response.body.absorbed, true);
    assert.match(response.body.text, /Stopped with the turn — not answered/);
    assert.doesNotMatch(response.body.text, /Handled together/);
    assert.equal(stub.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === id), undefined);
  }
  // Marked consumed on the relay the moment the stopped turn ended, so a
  // worker death before the settle cannot get them re-run.
  const consumed = stub.calls.find((call) => call.routePath === '/api/queue-consumed');
  assert.deepEqual(consumed.body.entries.map((entry) => entry.id), ['q-2', 'q-3']);
  turn.endInput();
  await settled(runner);
});

/**
 * q-1 live with `steers` pushed into it, then the user stops it and the
 * interrupted turn ends. Returns the pending handlePendingPayload promises.
 */
async function stopTurnWithSteers(runner, turn, getAbort, steers) {
  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('running sleep 20'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  const pending = steers.map((text, index) => runner.handlePendingPayload({
    message: { ...baseMessage, id: `q-${index + 2}`, text },
  }));
  await waitFor(() => runner._getProcess().pendingDelivered.length === steers.length, { label: 'steers pushed' });
  await getAbort()();
  turn.emit({ ...resultMessage('', 'native-1'), is_interrupt: true });
  assert.equal(await first, true);
  return pending;
}

function abortCapturingPoller() {
  let abort = null;
  return {
    getAbort: () => abort,
    controlPoller: {
      start: ({ queueMessageId, onAbortTurn }) => {
        if (queueMessageId === 'q-1') abort = onAbortTurn;
        return {};
      },
      stop: () => {},
    },
  };
}

// The follow-up turn as the SDK probe (2026-09-24, CLI 2.1.281) saw it: a
// bare init with no user replay, the interrupted tool call re-run, and — once
// interrupted at its init — an error_during_execution result.
function emitFollowUpTurn(turn) {
  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('re-running sleep 20 before answering'));
  turn.emit({
    type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: 'native-1',
    num_turns: 1, duration_api_ms: 50,
  });
}

test('the CLI follow-up turn for a stopped steer is interrupted at its init, and the steer settles stopped', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub, startImpl: () => turn, controlPoller, steeredFoldGraceMs: 30, lifecyclePollMs: 10, stopFollowUpWindowMs: 500,
  });

  const [second] = await stopTurnWithSteers(runner, turn, getAbort, ['and then X']);
  assert.equal(turn.interrupts, 1);
  emitFollowUpTurn(turn);
  await waitFor(() => turn.interrupts === 2, { label: 'the follow-up turn is interrupted' });
  assert.equal(await second, true);

  const responses = stub.calls.filter((call) => call.routePath === '/api/response');
  assert.deepEqual(responses.map((call) => call.body.messageId), ['q-2'], 'only the stopped stub publishes');
  assert.equal(responses[0].body.kind, 'stopped');
  assert.equal(responses[0].body.terminalError, undefined, 'the killed turn is not a failed turn');
  assert.equal(stub.calls.find((call) => call.routePath === '/api/continuation-turn'), undefined, 'no phantom continuation');
  assert.equal(stub.calls.some((call) => call.routePath === '/api/stream' && /re-running/.test(call.body.text || '')), false);
  turn.endInput();
  await settled(runner);
});

test('several stopped steers: every follow-up turn the CLI opens for them is interrupted', async (t) => {
  useFakeClock(t);
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub, startImpl: () => turn, controlPoller, steeredFoldGraceMs: 30, lifecyclePollMs: 10, stopFollowUpWindowMs: 500,
  });

  const pending = await stopTurnWithSteers(runner, turn, getAbort, ['steer A', 'steer B']);
  emitFollowUpTurn(turn);
  await waitFor(() => turn.interrupts === 2, { label: 'first follow-up interrupted' });
  await streamHandled(runner);
  // The second follow-up opens late in the window the first one's end gave
  // it, long after the fold grace: the steers are still held for it.
  await advance(t, 400);
  emitFollowUpTurn(turn);
  await waitFor(() => turn.interrupts === 3, { label: 'second follow-up interrupted' });
  await streamHandled(runner);
  // No follow-up is left to wait for: the fold grace runs out and they settle.
  const results = await advanceUntilSettled(t, Promise.all(pending), 'the stopped steers settle');
  assert.deepEqual(results, [true, true]);

  const responses = stub.calls.filter((call) => call.routePath === '/api/response');
  assert.deepEqual(responses.map((call) => call.body.messageId), ['q-2', 'q-3']);
  assert.ok(responses.every((call) => call.body.kind === 'stopped'));
  assert.equal(stub.calls.find((call) => call.routePath === '/api/continuation-turn'), undefined);

  // The guard is spent: a later bare init (a real continuation) runs.
  turn.emit(initMessage('native-1'));
  await streamHandled(runner);
  assert.equal(turn.interrupts, 3);
  turn.endInput();
  await settled(runner);
});

test('a message sent right after Stop is held, then runs as its own turn untouched by the guard', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub, startImpl: () => turn, controlPoller, steeredFoldGraceMs: 30, lifecyclePollMs: 10, stopFollowUpWindowMs: 200,
  });

  const [second] = await stopTurnWithSteers(runner, turn, getAbort, ['steer A']);
  // Sent right after Stop: held, never pushed where the guard could kill it.
  assert.equal(await runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-9', text: 'new question' } }), false);
  assert.equal(stub.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'q-9')?.body.class, 'steering-held');
  emitFollowUpTurn(turn);
  await waitFor(() => turn.interrupts === 2, { label: 'the follow-up is interrupted' });
  assert.equal(await second, true);
  await waitFor(() => runner.isDeliveryHeld() === false, { label: 'the hold ends once the steer settled' });

  // Re-delivered: opens its own turn, which the spent guard leaves alone.
  const ninth = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-9', text: 'new question' } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('new question'));
  turn.emit(assistantText('here you go'));
  turn.emit(resultMessage('here you go', 'native-1'));
  assert.equal(await ninth, true);
  assert.equal(turn.interrupts, 2);
  assert.equal(stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-9').body.text, 'here you go');
  turn.endInput();
  await settled(runner);
});

test('against an older relay a message pushed after Stop disarms the guard so its turn runs', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    controlPoller,
    steeredFoldGraceMs: 60_000,
    lifecyclePollMs: 10,
    stopFollowUpWindowMs: 500,
    canHandBackHeldDelivery: () => false,
  });

  await stopTurnWithSteers(runner, turn, getAbort, ['steer A']);
  const ninth = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-9', text: 'new question' } });
  await waitFor(() => turn.pushed.length === 3, { label: 'pushed the legacy way' });
  assert.equal(stub.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'q-9'), undefined,
    'no hand-back an older relay would punish');
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('new question'));
  turn.emit(resultMessage('answered', 'native-1'));
  assert.equal(await ninth, true);
  assert.equal(turn.interrupts, 1, 'the new message’s turn was not killed');
  turn.endInput();
  await settled(runner);
});

test('a background task continuation after Stop is not killed by the guard', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub, startImpl: () => turn, controlPoller, steeredFoldGraceMs: 30, lifecyclePollMs: 10, stopFollowUpWindowMs: 500,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'job' }]));
  turn.emit(assistantText('working'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'steer A' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 1, { label: 'steer pushed' });
  await getAbort()();
  turn.emit({ ...resultMessage('', 'native-1'), is_interrupt: true });
  assert.equal(await first, true);

  // The task settles inside the guard window: the next bare init may be its
  // continuation, so the guard stands down rather than kill it.
  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('agent-1'));
  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('the agent finished'));
  turn.emit(resultMessage('the agent finished', 'native-1'));
  const contResponse = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the continuation published on its own row' },
  );
  assert.equal(contResponse.body.text, 'the agent finished');
  assert.equal(turn.interrupts, 1, 'the continuation was not interrupted');
  // The stopped steer does not swallow the task's report; it still settles
  // as stopped.
  assert.equal(await second, true);
  const steer = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(steer.body.kind, 'stopped');
  turn.endInput();
  await settled(runner);
});

test('a continuation already due when the user stops is neither killed nor given to the stopped steer', async () => {
  // The task settled BEFORE the Stop: its continuation may already be queued
  // in the CLI, so the next bare init is ambiguous — the guard stands down.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub, startImpl: () => turn, controlPoller, steeredFoldGraceMs: 30, lifecyclePollMs: 10, stopFollowUpWindowMs: 500,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'job' }]));
  turn.emit(assistantText('working'));
  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('agent-1'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'steer A' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 1, { label: 'steer pushed' });
  await getAbort()();
  turn.emit({ ...resultMessage('', 'native-1'), is_interrupt: true });
  assert.equal(await first, true);

  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('the agent finished'));
  turn.emit(resultMessage('the agent finished', 'native-1'));
  const contResponse = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the due continuation published on its own row' },
  );
  assert.equal(contResponse.body.text, 'the agent finished');
  assert.equal(turn.interrupts, 1);
  assert.equal(await second, true);
  assert.equal(stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2').body.kind, 'stopped');
  turn.endInput();
  await settled(runner);
});

test('a stopped row stays reported to the heartbeat until the interrupt and its publishes land', async () => {
  // The context closes on the interrupted result, but the row stays
  // `processing` until the abort ack (sent after interrupt() resolves) lands.
  // Unreported in that gap, owner recovery failed it with the wrong wording —
  // or requeued, i.e. re-ran, a row that had produced nothing yet.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  let releaseInterrupt = null;
  turn.interrupt = () => new Promise((resolve) => { turn.interrupts += 1; releaseInterrupt = resolve; });
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub, startImpl: () => turn, controlPoller, lifecyclePollMs: 10, stoppedRowLingerMs: 30, stoppedRowLingerMaxMs: 5_000,
  });
  const ids = () => runner.getActiveQueueMessageIds().map((entry) => entry.id);

  const first = runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'attempt-1' } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  const aborting = getAbort()();
  turn.emit({ ...resultMessage('', 'native-1'), is_interrupt: true });
  assert.equal(await first, true);
  assert.equal(runner._getProcess().activeCtx, null, 'the context closed on the interrupted result');
  await tick(80);
  assert.deepEqual(ids(), ['q-1'], 'still reported while the interrupt has not resolved');
  assert.equal(runner.getActiveQueueMessageIds()[0].attemptId, 'attempt-1');
  // A crash or SIGTERM now fails it the way the abort ack would — never a
  // requeue, which would re-run the prompt the user stopped.
  assert.equal(runner.getActiveQueueMessageIds()[0].terminalError?.stableCode, 'relay.turn-aborted');

  releaseInterrupt();
  await aborting;
  await waitFor(() => ids().length === 0, { label: 'released after the linger' });
  turn.endInput();
  await settled(runner);
});

test('a lingering stopped row is released by the cap even if the interrupt never resolves', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  turn.interrupt = () => new Promise(() => { turn.interrupts += 1; });
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub, startImpl: () => turn, controlPoller, lifecyclePollMs: 10, stoppedRowLingerMs: 10, stoppedRowLingerMaxMs: 80,
  });
  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  void getAbort()();
  turn.emit({ ...resultMessage('', 'native-1'), is_interrupt: true });
  assert.equal(await first, true);
  assert.deepEqual(runner.getActiveQueueMessageIds().map((entry) => entry.id), ['q-1']);
  await waitFor(() => runner.getActiveQueueMessageIds().length === 0, { label: 'capped' });
  turn.endInput();
  await settled(runner);
});

test('a late Stop on an already-closed turn still opens the guard window', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub, startImpl: () => turn, controlPoller, steeredFoldGraceMs: 60_000, lifecyclePollMs: 10, stopFollowUpWindowMs: 50,
  });
  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'steer' } }).catch(() => {});
  await waitFor(() => runner._getProcess().pendingDelivered.length === 1, { label: 'steer pushed' });
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await first, true);
  // The control poller's GET saw the Stop before the result; it lands now.
  await getAbort()();
  const guard = runner._getProcess().stopFollowUp;
  assert.ok(guard, 'the guard is armed for the steer the Stop caught');
  assert.ok(Number.isFinite(guard.until), 'and its window is open, not left at Infinity');
  turn.endInput();
  await settled(runner);
});

test('the un-mark of a stopped steer replayed as its own turn is ordered behind its consumed mark', async () => {
  let releaseMark = null;
  const consumedBodies = [];
  const stub = makeApiStub({
    routeResponses: {
      '/api/queue-consumed': (body) => {
        consumedBodies.push(body);
        if (body.consumed === false) return { ok: true };
        return new Promise((resolve) => { releaseMark = () => resolve({ ok: true }); });
      },
    },
  });
  const turn = scriptedTurn();
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub, startImpl: () => turn, controlPoller, steeredFoldGraceMs: 60_000, lifecyclePollMs: 10, stopFollowUpWindowMs: 20,
  });
  const [second] = await stopTurnWithSteers(runner, turn, getAbort, ['steer A']);
  await waitFor(() => releaseMark, { label: 'the consumed mark is in flight' });
  // The CLI replays the steer as a turn of its own.
  turn.emit(userReplay('steer A'));
  await tick(40);
  assert.deepEqual(consumedBodies.map((body) => body.consumed !== false), [true], 'the un-mark waits for the mark');
  releaseMark();
  await waitFor(() => consumedBodies.length === 2, { label: 'the un-mark follows' });
  assert.equal(consumedBodies[1].consumed, false);
  turn.emit(resultMessage('the steer’s answer', 'native-1'));
  assert.equal(await second, true);
  turn.endInput();
  await settled(runner);
});

test('the Stop guard still catches the follow-up when finalizing the stopped turn is slow', async () => {
  // The follow-up init is only processed once the stopped turn's finalize
  // returns; with the /usage control request (10 s timeout) and relay POSTs in
  // front of it, a window anchored at the Stop could lapse first — and the
  // follow-up re-ran the interrupted tool on the stopped steer's row.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    controlPoller,
    steeredFoldGraceMs: 30,
    lifecyclePollMs: 10,
    stopFollowUpWindowMs: 100,
    readPlanUsageImpl: () => new Promise((resolve) => setTimeout(() => resolve(null), 400)),
  });

  const [second] = await stopTurnWithSteers(runner, turn, getAbort, ['and then X']);
  emitFollowUpTurn(turn);
  await waitFor(() => turn.interrupts === 2, { label: 'the follow-up is interrupted despite the slow finalize', timeoutMs: 1_000 });
  assert.equal(await second, true);
  const responses = stub.calls.filter((call) => call.routePath === '/api/response');
  assert.deepEqual(responses.map((call) => call.body.messageId), ['q-2']);
  assert.equal(responses[0].body.kind, 'stopped');
  turn.endInput();
  await settled(runner);
});

test('while a follow-up is suppressed, a background subagent’s frames are still observed', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub, startImpl: () => turn, controlPoller, steeredFoldGraceMs: 30, lifecyclePollMs: 10, stopFollowUpWindowMs: 500,
  });
  const [second] = await stopTurnWithSteers(runner, turn, getAbort, ['steer A']);
  turn.emit(initMessage('native-1'));
  await waitFor(() => turn.interrupts === 2, { label: 'suppressing' });
  // A background subagent spawning a pinned-model agent mid-suppression.
  turn.emit({
    type: 'assistant',
    parent_tool_use_id: 'toolu-parent',
    message: { content: [{ type: 'tool_use', id: 'toolu-sub', name: 'Task', input: { model: 'claude-haiku-5' } }] },
  });
  await waitFor(() => runner._getProcess().subagentSpawns.get('toolu-sub') === 'claude-haiku-5', { label: 'spawn recorded' });
  turn.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', num_turns: 1, duration_api_ms: 5 });
  assert.equal(await second, true);
  turn.endInput();
  await settled(runner);
});

test('a continuation starting after the Stop guard lapsed runs normally', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub, startImpl: () => turn, controlPoller, steeredFoldGraceMs: 30, lifecyclePollMs: 10, stopFollowUpWindowMs: 50,
  });

  const [second] = await stopTurnWithSteers(runner, turn, getAbort, ['steer A']);
  assert.equal(await second, true, 'no follow-up came: settled stopped once the window lapsed');
  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('a background agent reports in'));
  turn.emit(resultMessage('a background agent reports in', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the later continuation published' },
  );
  assert.equal(turn.interrupts, 1);
  turn.endInput();
  await settled(runner);
});

test('a steer the CLI queues instead of folding attaches to its own turn; the rest merge', async () => {
  // Mixed outcome: with several steers in flight the CLI may fold some and
  // replay others as their own turns. The replay attaches by text and gets its
  // real answer; the folded ones settle as merged — no cross-attribution.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    steeredFoldGraceMs: 200,
    lifecyclePollMs: 10,
    pendingDeliveredTimeoutMs: 60_000,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working on it'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'a turn is live' });

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'steer folded' } });
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', text: 'steer replayed' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 2, { label: 'both steers pending' });

  // The first turn ends having folded q-2 only; the CLI immediately replays
  // q-3 as its own turn (inside the fold grace).
  turn.emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);
  turn.emit(userReplay('steer replayed'));
  turn.emit(assistantText('second answer'));
  turn.emit(resultMessage('second answer', 'native-1'));

  assert.equal(await third, true);
  const thirdResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-3');
  assert.equal(thirdResponse.body.text, 'second answer');
  assert.notEqual(thirdResponse.body.absorbed, true, 'a replayed steer is a real turn, never the merged stub');

  assert.equal(await second, true);
  const secondResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(secondResponse.body.kind, 'folded', 'the folded steer settles as merged');
  assert.equal(runner._getProcess().pendingDelivered.length, 0);
  turn.endInput();
  await settled(runner);
});

test('steeringState reports the composer-facing snapshot', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    steeredFoldGraceMs: 30,
    lifecyclePollMs: 10,
    pendingDeliveredTimeoutMs: 60_000,
  });

  // `releasable`: a billing swap may replace the worker (no CLI here).
  assert.deepEqual(runner.steeringState(), {
    turnActive: false, canSteer: false, holdReason: null, messageId: null, supported: true, autoCompactWindow: null,
    releasable: true, releaseHold: null, backgroundTaskCount: 0, cliAlive: false,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working on it'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'a turn is live' });
  // A running CLI reports the window it was spawned with (Auto here).
  const runningWindow = { active: null, backgroundWork: false };
  assert.deepEqual(runner.steeringState(), {
    turnActive: true, canSteer: true, holdReason: null, messageId: 'q-1', supported: true, autoCompactWindow: runningWindow,
    releasable: false, releaseHold: 'turn', backgroundTaskCount: 0, cliAlive: true,
  });

  // Steered entries in flight do not hold steering (unbounded), and the
  // snapshot keeps naming the turn they steer into.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'steer two' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 1, { label: 'steer pending' });
  assert.deepEqual(runner.steeringState(), {
    turnActive: true, canSteer: true, holdReason: null, messageId: 'q-1', supported: true, autoCompactWindow: runningWindow,
    releasable: false, releaseHold: 'turn', backgroundTaskCount: 0, cliAlive: true,
  });

  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await first, true);
  assert.equal(await second, true);
  turn.endInput();
  await settled(runner);
});

test('a folded steer settles as merged even while a background task is still running', async () => {
  // Live 2026-09-20 wedge: a turn spawned a background Bash task that hung for
  // 35 minutes; a message steered into a LATER turn was folded and answered by
  // that turn's result, but the fold reaper's idle gate counted the live task
  // as "not idle", so the steered row sat `processing` indefinitely — steer
  // slot occupied, worker.ready suppressed, the whole conversation stuck. A
  // live background task must not hold the fold clock: the CLI opens turns for
  // pushed messages regardless of tasks, so "no turn opened within the grace"
  // means folded, tasks or no tasks.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    steeredFoldGraceMs: 30,
    lifecyclePollMs: 10,
    pendingDeliveredTimeoutMs: 60_000,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  // The turn spawns a background task that outlives it.
  turn.emit({
    type: 'system', subtype: 'background_tasks_changed',
    tasks: [{ task_id: 'bg-hung', task_type: 'local_shell', description: 'hung pdf extraction' }],
  });
  turn.emit(assistantText('working on it'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'a turn is live' });

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick follow-up' } });
  await waitFor(
    () => runner._getProcess().pendingDelivered.length === 1 && runner._getProcess().pendingDelivered[0].steered === true,
    { label: 'the steered entry is pending and tagged' },
  );

  // The turn ends (one result, no replay for q-2) while the task stays live.
  turn.emit(resultMessage('did the work', 'native-1'));
  assert.equal(await first, true);
  assert.equal(runner._getProcess().liveTasks.size, 1, 'the background task is still running');

  // The fold reaper must settle q-2 as merged despite the live task.
  assert.equal(await second, true);
  const secondResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(secondResponse.body.kind, 'folded');
  assert.match(secondResponse.body.text, /Handled together with the previous reply/);
  assert.equal(runner._getProcess().pendingDelivered.length, 0, 'nothing left stuck in pendingDelivered');
  turn.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  turn.endInput();
  await settled(runner);
});

test('a steered message the CLI replays as its own turn attaches instead of folding, task or no task', async () => {
  // Companion to the fold-under-tasks test: removing the liveTasks hold must
  // not eat a steered message the CLI decided to QUEUE rather than fold. The
  // CLI opens q-2's own turn shortly after the first result — inside the fold
  // grace — and the entry has to attach to that turn, not settle as merged.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    steeredFoldGraceMs: 500,
    lifecyclePollMs: 10,
    pendingDeliveredTimeoutMs: 60_000,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit({
    type: 'system', subtype: 'background_tasks_changed',
    tasks: [{ task_id: 'bg-live', task_type: 'local_shell', description: 'still running' }],
  });
  turn.emit(assistantText('working on it'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'a turn is live' });

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick follow-up' } });
  await waitFor(
    () => runner._getProcess().pendingDelivered.length === 1,
    { label: 'the steered entry is pending' },
  );

  turn.emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);

  // Inside the fold grace the CLI opens q-2's own turn (queued, not folded).
  turn.emit(userReplay('quick follow-up'));
  turn.emit(assistantText('second answer'));
  turn.emit(resultMessage('second answer', 'native-1'));

  assert.equal(await second, true);
  const secondResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(secondResponse.body.text, 'second answer');
  assert.notEqual(secondResponse.body.absorbed, true, 'a replayed steer is a real turn, never the merged stub');
  turn.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  turn.endInput();
  await settled(runner);
});

test('a non-steered delivered entry the CLI never opens a turn for still fails over (watchdog)', async () => {
  // The fold reaper must not swallow a genuine drop: a message delivered with
  // no turn active (steered=false) whose replay never arrives is still the
  // watchdog's to fail over.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    steeredFoldGraceMs: 30,
    pendingDeliveredTimeoutMs: 60,
    lifecyclePollMs: 10,
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  // A live background task must not pin the watchdog clock either (same
  // premise as the fold reaper: the CLI opens turns for pushed messages
  // regardless of tasks) — the drop still fails over while the task runs.
  turn.emit({
    type: 'system', subtype: 'background_tasks_changed',
    tasks: [{ task_id: 'bg-live', task_type: 'local_shell', description: 'still running' }],
  });
  // No replay ever arrives and the entry was not steered (no active turn at
  // push): the watchdog fails it, the fold reaper leaves it alone.
  assert.equal(await pending, true);
  const response = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1');
  assert.ok(response.body.terminalError, 'a genuine drop still fails over');
  assert.notEqual(response.body.absorbed, true);
  turn.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  turn.endInput();
  await settled(runner);
});

test('a steered message carries its image attachment into the folded turn', async () => {
  // Attachments must survive steering: the delivery + content-build path is the
  // same as any message, but pin it so a steered image is never silently
  // dropped. A data-url image needs no filesystem.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    steeredFoldGraceMs: 30,
    lifecyclePollMs: 10,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working on it'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'a turn is live' });

  const pngData = Buffer.from('fake-png').toString('base64');
  const second = runner.handlePendingPayload({
    message: {
      ...baseMessage,
      id: 'q-2',
      text: 'what is in this image?',
      attachments: [{ name: 'shot.png', type: 'image/png', dataUrl: `data:image/png;base64,${pngData}` }],
    },
  });
  await waitFor(() => turn.pushed.length === 2, { label: 'the steered message was pushed' });

  // The pushed content for the steered message carries the image block, not
  // just its text.
  const steeredContent = turn.pushed[1];
  assert.ok(Array.isArray(steeredContent), 'the steered push is a content-block array');
  const imageBlock = steeredContent.find((block) => block.type === 'image');
  assert.ok(imageBlock, 'the steered message carried its image into the turn');
  assert.equal(imageBlock.source.media_type, 'image/png');
  assert.equal(imageBlock.source.data, pngData);

  // The turn folds it and settles the row as merged, image and all.
  turn.emit(resultMessage('it is a picture', 'native-1'));
  assert.equal(await first, true);
  assert.equal(await second, true);
  const secondResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(secondResponse.body.kind, 'folded');
  turn.endInput();
  await settled(runner);
});

test('canAcceptSteering gates on a live, uncomplicated turn', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  // No process yet.
  assert.equal(runner.canAcceptSteering(), false);

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working on it'));
  // A turn is live and unencumbered: steering is allowed.
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'steering opens on a live turn' });

  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await first, true);
  // The turn ended: back to no live context, so steering closes.
  await waitFor(() => runner.canAcceptSteering() === false, { label: 'steering closes after the result' });
  turn.endInput();
  await settled(runner);
});

test('steering is refused while a control round-trip (question) is pending', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working on it'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'steering opens' });

  // Simulate a pending canUseTool round-trip (AskUserQuestion / plan approval).
  runner._getProcess().pendingControlRequests += 1;
  assert.equal(runner.canAcceptSteering(), false);
  runner._getProcess().pendingControlRequests -= 1;
  assert.equal(runner.canAcceptSteering(), true);

  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await first, true);
  turn.endInput();
  await settled(runner);
});

/**
 * An api stub whose relay question stays pending until `answer()` is called,
 * recording every call — the cards' fate is read off those calls.
 */
function makeQuestionApi() {
  const calls = [];
  let answered = false;
  return {
    calls,
    answer() { answered = true; },
    api: async (method, routePath, body) => {
      calls.push({ method, routePath, body });
      if (routePath === '/api/relay-question') return { question: { id: 'rq-1' } };
      if (routePath === '/api/relay-question/rq-1') {
        return { question: { id: 'rq-1', status: answered ? 'answered' : 'pending', answer: 'option A' } };
      }
      if (routePath === '/api/continuation-turn') return { messageId: 'cont-1', attemptId: 'attempt-cont-1' };
      return { ok: true };
    },
  };
}

const askProceed = { questions: [{ question: 'Proceed?', options: [{ label: 'option A' }, { label: 'option B' }] }] };

test('a message sent while a question card is open is held, then steers into the resumed turn', async () => {
  // A card is never dropped or bypassed by
  // steering. The message is handed back to the queue (no retry penalty) while
  // the card is open, the card is left alone, and the moment it is answered
  // the runner re-arms readiness so the re-delivered message steers in.
  const questionApi = makeQuestionApi();
  const readiness = [];
  let capturedCanUseTool = null;
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub: questionApi,
    startImpl: (params) => { capturedCanUseTool = params.canUseTool; return turn; },
    askUserBridgeOptions: { questionPollMs: 5 },
    onDeliveryReadinessChange: (ready) => readiness.push(ready),
    steeredFoldGraceMs: 60_000,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'attempt-1' } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('let me ask'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 turn is live' });
  readiness.length = 0;

  const decision = capturedCanUseTool('AskUserQuestion', askProceed, {});
  await waitFor(
    () => questionApi.calls.some((call) => call.routePath === '/api/relay-question'),
    { label: 'the card is open' },
  );
  assert.deepEqual(readiness, [false], 'opening the card withdraws readiness');
  assert.equal(runner.steeringState().holdReason, 'question');

  const pushedBefore = turn.pushed.length;
  const held = await runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'also do X', attemptId: 'attempt-2' } });
  assert.equal(held, false);
  assert.equal(turn.pushed.length, pushedBefore, 'nothing was pushed into the hold');
  const handBack = questionApi.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'q-2');
  assert.deepEqual(handBack.body, { messageId: 'q-2', class: 'steering-held', attemptId: 'attempt-2' });
  assert.equal(
    questionApi.calls.some((call) => /\/api\/relay-question\/rq-1\/timeout/.test(call.routePath)),
    false,
    'the card was not timed out or cancelled by the send',
  );
  assert.equal(runner.getActiveQueueMessageIds().some((entry) => entry.id === 'q-2'), false, 'the held row is not claimed');

  questionApi.answer();
  const allowed = await decision;
  assert.equal(allowed.behavior, 'allow');
  assert.deepEqual(readiness, [false, true], 'the answer re-arms readiness at once');

  // The relay re-delivers q-2: it steers into the resumed turn.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'also do X', attemptId: 'attempt-2b' } });
  await waitFor(() => turn.pushed.length === pushedBefore + 1, { label: 'q-2 pushed after the answer' });
  assert.equal(runner._getProcess().pendingDelivered[0].steered, true);
  turn.emit(userReplay('also do X'));
  turn.emit(resultMessage('did option A and X', 'native-1'));
  assert.equal(await first, true);
  assert.equal(await second, true);
  const secondResponse = questionApi.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(secondResponse.body.text, 'did option A and X');
  turn.endInput();
  await settled(runner);
});

test('a question card opened between turns holds deliveries through its continuation', async () => {
  // The between-turns AskUserQuestion runs on a continuation context — not a
  // delivery — so the socket link used to report plain idle readiness and the
  // runner pushed the next message as a steer straight past the card.
  const questionApi = makeQuestionApi();
  let capturedCanUseTool = null;
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub: questionApi,
    startImpl: (params) => { capturedCanUseTool = params.canUseTool; return turn; },
    askUserBridgeOptions: { questionPollMs: 5 },
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await first, true);
  assert.equal(runner.isDeliveryHeld(), false);

  // A background agent asks a question with no turn active.
  const decision = capturedCanUseTool('AskUserQuestion', askProceed, {});
  await waitFor(
    () => questionApi.calls.some((call) => call.routePath === '/api/relay-question'),
    { label: 'the card is open on its continuation' },
  );
  assert.equal(runner.isDeliveryHeld(), true, 'the continuation card holds deliveries');
  const pushedBefore = turn.pushed.length;
  assert.equal(await runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'next' } }), false);
  assert.equal(turn.pushed.length, pushedBefore);
  assert.equal(
    questionApi.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'q-2')?.body.class,
    'steering-held',
  );

  questionApi.answer();
  await decision;
  assert.equal(runner.isDeliveryHeld(), false, 'the answer releases the hold');
  turn.emit(assistantText('thanks'));
  turn.emit(resultMessage('continuing', 'native-1'));
  await waitFor(
    () => questionApi.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the continuation settles' },
  );
  turn.endInput();
  await settled(runner);
});

test('a message sent during a compaction is held until the compaction ends', async () => {
  const stub = makeApiStub();
  const readiness = [];
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    onDeliveryReadinessChange: (ready) => readiness.push(ready),
    steeredFoldGraceMs: 60_000,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 turn is live' });
  readiness.length = 0;

  turn.emit(compactingStatusMessage());
  await waitFor(() => readiness.includes(false), { label: 'the compaction withdraws readiness' });
  assert.equal(await runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'later' } }), false);
  assert.equal(stub.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'q-2')?.body.class, 'steering-held');
  assert.equal(turn.pushed.length, 1);

  turn.emit({ type: 'system', subtype: 'status', status: null, compact_result: 'success' });
  await waitFor(() => readiness.at(-1) === true, { label: 'the compaction end re-arms readiness' });
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'later' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'q-2 steered in' });
  turn.emit(userReplay('later'));
  turn.emit(resultMessage('both done', 'native-1'));
  assert.equal(await first, true);
  assert.equal(await second, true);
  turn.endInput();
  await settled(runner);
});

test('the watchdog fails over a delivered entry the CLI never opens a turn for', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    pendingDeliveredTimeoutMs: 60,
    lifecyclePollMs: 10,
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  // No user replay ever arrives — the CLI dropped (or silently absorbed) the
  // push. The watchdog must fail the row over instead of renewing its lease
  // forever.
  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.ok(response?.body?.terminalError, 'terminal error published');
  assert.match(String(response.body.text || ''), /watchdog/);
  assert.equal(runner._getProcess().pendingDelivered.length, 0);
  turn.endInput();
  await settled(runner);
});

// ---------------------------------------------------------------------------
// Compaction (conv 563e252e, 2026-08-20: a 614k-token session resumed against a
// freshly lowered 100k window compacted for 133s at resume)

function compactionActivities(stub) {
  return stub.calls.filter(
    // The boundary entries only; the pending/cancelled ones a compaction
    // status publishes have their own suite (claude-compaction-window.test.mjs).
    (call) => call.routePath === '/api/activity' && call.body?.metadata?.kind === 'compact_boundary'
      && !call.body.metadata.state,
  );
}

test('a compaction with no turn open publishes onto the next turn, exactly once', async () => {
  // Compaction at resume arrives before anything attaches, so the per-turn
  // normalizer never sees it — the boundary was dropped on the floor and no
  // conversation had ever recorded one.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  await tick(20);
  assert.equal(compactionActivities(stub).length, 0, 'nothing to publish onto yet');

  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await pending, true);

  const boundaries = compactionActivities(stub);
  assert.equal(boundaries.length, 1);
  assert.equal(boundaries[0].body.messageId, 'q-1');
  // post_tokens is genuinely absent from real auto-compact payloads: the row
  // degrades to a pre-only label instead of losing its metadata.
  assert.deepEqual(boundaries[0].body.metadata, {
    kind: 'compact_boundary',
    preTokens: 614117,
    postTokens: null,
  });
  assert.equal(boundaries[0].body.text, 'Context compacted (was 614.1k tokens)');
  turn.endInput();
  await settled(runner);
});

test('a compaction during a turn publishes exactly once, on that turn', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(compactBoundaryMessage({ preTokens: 120000, postTokens: 40000 }));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await pending, true);

  // The buffer is what a second publish would come out of, and it only drains
  // when another context activates — so the next turn is where a duplicate
  // would show up, not this one.
  assert.deepEqual(runner._getProcess().pendingActivities, [], 'nothing left to re-publish');
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'again' } });
  turn.emit(userReplay('again'));
  turn.emit(resultMessage('done again', 'native-1'));
  assert.equal(await second, true);

  const boundaries = compactionActivities(stub);
  assert.equal(boundaries.length, 1, 'the process-level observer must not double-publish');
  assert.equal(boundaries[0].body.messageId, 'q-1');
  assert.equal(boundaries[0].body.text, 'Context compacted (120k → 40k tokens)');
  turn.endInput();
  await settled(runner);
});

test('the watchdog leaves a delivered entry alone while the CLI is compacting', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    pendingDeliveredTimeoutMs: 60,
    lifecyclePollMs: 10,
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  // Compaction is minutes of completely silent work: no active turn, no live
  // task, no control round-trip. Counting it as idleness failed the row over
  // on a turn the CLI went on to answer.
  // Announced once and then silence — the CLI's periodic re-emit is
  // remote-control-only, so the hold has to survive on this single signal.
  turn.emit(compactingStatusMessage());
  await tick(200);
  assert.equal(runner._getProcess().pendingDelivered.length, 1, 'not reaped mid-compaction');

  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit(resultMessage('answered after compacting', 'native-1'));
  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.equal(response.body.text, 'answered after compacting');
  assert.ok(!response.body.terminalError);
  turn.endInput();
  await settled(runner);
});

test('the turn the CLI re-opens after compacting belongs to the delivered message', { timeout: 15_000 }, async () => {
  // The CLI answers the delivered message AFTER the boundary, re-opening the
  // turn with its own compaction summary — text that matches no pending entry.
  // Read as a self-opened turn, the answer published on a synthetic
  // continuation row and the real one orphaned until the watchdog failed it.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit(assistantText('here is the answer'));
  turn.emit(resultMessage('here is the answer', 'native-1'));

  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.equal(response.body.text, 'here is the answer');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    undefined,
    'the delivered row owns the turn — no synthetic one may be registered',
  );
  assert.equal(runner._getProcess().pendingDelivered.length, 0);
  turn.endInput();
  await settled(runner);
});

test('after a settled task, a compaction replay and a notification each get the right turn', { timeout: 15_000 }, async () => {
  // Both halves at once, in a session that has had a background task settle —
  // the case every bookkeeping design got wrong in one direction or the other.
  // The compaction's own replay belongs to the delivered message; the task's
  // notification replay belongs to a continuation of its own. They are told
  // apart by the CLI's `<task-notification>` tag, not by what the runner
  // believes it is owed.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, notificationGraceMs: 30 });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'job' }]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await first, true);

  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('agent-1'));
  // A message is pushed, then the CLI compacts for longer than any
  // continuation grace window before dequeuing anything.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(80);
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  // The compaction re-opens the delivered turn with its own summary: q-2's.
  turn.emit(compactSummaryReplay());
  turn.emit(resultMessage('answered after compacting', 'native-1'));
  assert.equal(await second, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-2',
  );
  assert.equal(response.body.text, 'answered after compacting');
  assert.ok(!response.body.terminalError, 'the delivered row must not be failed over');

  // The task's notification is still owed a turn, and opens its own.
  turn.emit(userReplay('<task-notification>agent-1 completed</task-notification>'));
  turn.emit(resultMessage('the agent finished', 'native-1'));
  const continuation = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  assert.equal(continuation.body.text, 'the agent finished');
  turn.endInput();
  await settled(runner);
});

// Both orders in which a compaction can land inside a turn the CLI opened for
// a settled task. The untagged summary row follows ANY compaction, so "is this
// message a notification" cannot answer "is this turn the delivered message's"
// on its own — the turn-level signal has to carry it.
test('a compaction inside a task continuation does not take the queued message', { timeout: 15_000 }, async () => {
  // The notification replays FIRST, so the turn is already the task's when the
  // compaction fires. Adoption here posted the agent's report as the answer to
  // the user's queued message.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, notificationGraceMs: 30 });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'job' }]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await first, true);

  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('agent-1'));
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(20);
  // The CLI opens the task's continuation, then compacts inside it.
  turn.emit(taskNotificationReplay());
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit(resultMessage('the agent finished', 'native-1'));

  const continuation = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the task report gets its own row' },
  );
  assert.equal(continuation.body.text, 'the agent finished');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2'),
    undefined,
    'the queued message must not be closed by the task report',
  );

  // The delivered message is still owed its turn, and gets it.
  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('your answer', 'native-1'));
  assert.equal(await second, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-2',
  );
  assert.equal(response.body.text, 'your answer');
  turn.endInput();
  await settled(runner);
});

test('an adopted turn is handed back when the notification replays after the summary', { timeout: 15_000 }, async () => {
  // The reverse order: the summary row arrives first and adoption takes the
  // queued row, then the notification replays into the SAME turn — proving the
  // turn was the task's all along. Nothing has published yet, so the adoption
  // unwinds instead of stealing the answer.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, notificationGraceMs: 30 });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'job' }]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await first, true);

  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('agent-1'));
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(20);
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  await tick(20);
  assert.equal(runner._getProcess().pendingDelivered.length, 0, 'adopted, provisionally');
  turn.emit(taskNotificationReplay());
  await tick(20);
  assert.equal(runner._getProcess().pendingDelivered.length, 1, 'handed back to the queue head');
  turn.emit(resultMessage('the agent finished', 'native-1'));

  const continuation = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the task report gets its own row' },
  );
  assert.equal(continuation.body.text, 'the agent finished');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2'),
    undefined,
    'the queued message must not be closed by the task report',
  );

  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('your answer', 'native-1'));
  assert.equal(await second, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-2',
  );
  assert.equal(response.body.text, 'your answer');
  turn.endInput();
  await settled(runner);
});

test('a streaming adopted turn is not unwound by a late notification', { timeout: 15_000 }, async () => {
  // The hand-back must be strictly between the summary row and the turn's
  // first output: once the adopted turn has streamed, unwinding it would drop
  // published text on the floor.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit(assistantText('working on it'));
  await tick(20);
  turn.emit(taskNotificationReplay());
  await tick(20);
  assert.equal(runner._getProcess().pendingDelivered.length, 0, 'the adoption is committed');
  turn.emit(resultMessage('here is the answer', 'native-1'));

  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.equal(response.body.text, 'here is the answer');
  turn.endInput();
  await settled(runner);
});

// A helper for the several orders below that need a settled background task
// before the compaction: runs one delivered turn that dispatches `agent-1`,
// then settles it. Leaves the process idle with nothing queued.
/**
 * Two messages steered into a live q-1 turn that then ends without folding or
 * replaying them — the CLI queued both, so each is still owed its own turn.
 * Since a hold hands a second turn-opening delivery back to the queue, this is
 * the only way two entries wait in pendingDelivered at once. The runner needs
 * a long steeredFoldGraceMs so the entries are not settled as merged.
 */
async function queueTwoSteersBehindFinishedTurn(runner, turn, { withTask = false } = {}) {
  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  if (withTask) {
    turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'job' }]));
  }
  turn.emit(assistantText('working on it'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 turn is live' });
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', text: 'and another' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 2, { label: 'both steers pending' });
  turn.emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);
  return { second, third };
}

async function settleOneBackgroundTask(runner, turn, stub) {
  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'job' }]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await first, true);
  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('agent-1'));
  return stub;
}

test('a system frame between the summary and the notification does not commit the adoption', { timeout: 15_000 }, async () => {
  // The provisional flag may only be spent by real OUTPUT. The compaction's
  // own terminator status lands between the summary row and the notification
  // replay in the most ordinary order there is; committing on it would make
  // the hand-back unreachable exactly where it is needed.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, notificationGraceMs: 30 });
  await settleOneBackgroundTask(runner, turn, stub);

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(20);
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit({ type: 'system', subtype: 'status', status: null, compact_result: 'success' });
  turn.emit(taskNotificationReplay());
  await tick(20);
  assert.equal(runner._getProcess().pendingDelivered.length, 1, 'handed back despite the status frame');
  turn.emit(resultMessage('the agent finished', 'native-1'));

  const continuation = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the task report gets its own row' },
  );
  assert.equal(continuation.body.text, 'the agent finished');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2'),
    undefined,
  );
  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('your answer', 'native-1'));
  assert.equal(await second, true);
  turn.endInput();
  await settled(runner);
});

test('a self-opened turn with any stamped origin is not the compaction replay', { timeout: 15_000 }, async () => {
  // SDKMessageOrigin is a nine-member union and the compact summary carries
  // NO origin at all, so the test has to be positive: a cross-session `peer`
  // message read as the compaction's summary would steal the row for good
  // (the hand-back only recognizes task notifications).
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit({
    type: 'user',
    parent_tool_use_id: null,
    origin: { kind: 'peer', from: 'other-session' },
    message: { role: 'user', content: 'please review PR 42' },
  });
  turn.emit(resultMessage('reviewed PR 42 for you', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    { label: 'the peer turn registers its own row' },
  );
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1'),
    undefined,
    'a peer message must not close the queued row',
  );

  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('the real answer', 'native-1'));
  assert.equal(await pending, true);
  turn.endInput();
  await settled(runner);
});

test('a compaction inside a bare-init continuation does not take the queued message', { timeout: 15_000 }, async () => {
  // The live-verified continuation shape has NO user replay at all — just a
  // bare init. With a message queued behind it, that init is the only signal
  // that the turn is the CLI's own, and nothing later can correct a wrong
  // adoption.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, notificationGraceMs: 5_000 });
  await settleOneBackgroundTask(runner, turn, stub);

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(20);
  turn.emit(initMessage('native-1'));
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit(assistantText('the agent finished'));
  turn.emit(resultMessage('the agent finished', 'native-1'));

  const continuation = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the bare-init continuation gets its own row' },
  );
  assert.equal(continuation.body.text, 'the agent finished');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2'),
    undefined,
  );
  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('your answer', 'native-1'));
  assert.equal(await second, true);
  turn.endInput();
  await settled(runner);
});

test('a provisional adoption absorbed as steering gives the row back instead of merging it', { timeout: 15_000 }, async () => {
  // The absorbed-steering branch settles the outgoing turn with "merged into
  // the next message" and never requeues it — correct for a row the CLI has
  // consumed, catastrophic for one it has not: a provisionally adopted row was
  // never replayed, so it is still owed a turn.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, steeredFoldGraceMs: 60_000 });

  const { second, third } = await queueTwoSteersBehindFinishedTurn(runner, turn);
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  await waitFor(() => runner._getProcess().activeCtx?.adoptedFromCompaction === true, { label: 'q-2 provisionally adopted' });
  // Nothing else may be pushed onto the premise that the CLI has not consumed
  // q-2's prompt: a delivery during the provisional adoption is handed back.
  const pushedBefore = turn.pushed.length;
  assert.equal(await runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-4', text: 'later' } }), false);
  assert.equal(turn.pushed.length, pushedBefore);
  const handBack = stub.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'q-4');
  assert.equal(handBack.body.class, 'steering-held');
  turn.emit(userReplay('and another'));
  turn.emit(resultMessage('answering the third', 'native-1'));
  assert.equal(await third, true);

  const answerFor = (id) => stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === id,
  )?.body.text;
  assert.equal(answerFor('q-3'), 'answering the third');
  assert.equal(answerFor('q-2'), undefined, 'q-2 must not be settled as merged');

  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('answering the second', 'native-1'));
  assert.equal(await second, true);
  assert.equal(answerFor('q-2'), 'answering the second');
  turn.endInput();
  await settled(runner);
});

test('a consumed steer is un-marked when its adoption commits, not while it is provisional', { timeout: 15_000 }, async () => {
  // An unwound provisional adoption puts the row back as a pending steer —
  // still consumed — so the un-mark must wait for the adoption to commit.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, steeredFoldGraceMs: 60_000 });
  const unmarks = () => stub.calls.filter((call) => call.routePath === '/api/queue-consumed' && call.body.consumed === false);

  await queueTwoSteersBehindFinishedTurn(runner, turn);
  const hostResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1');
  assert.deepEqual(hostResponse.body.consumedSteerIds.map((entry) => entry.id), ['q-2', 'q-3']);

  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  await waitFor(() => runner._getProcess().activeCtx?.adoptedFromCompaction === true, { label: 'q-2 provisionally adopted' });
  assert.equal(unmarks().length, 0, 'nothing un-marked on a provisional attach');

  turn.emit(assistantText('answering q-2 after the compaction'));
  await waitFor(() => unmarks().length === 1, { label: 'un-marked once the adoption commits' });
  assert.deepEqual(unmarks()[0].body.entries.map((entry) => entry.id), ['q-2']);
  turn.endInput();
  await settled(runner);
});

test('an unwound provisional adoption leaves the steer marked consumed', { timeout: 15_000 }, async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, steeredFoldGraceMs: 60_000 });
  await queueTwoSteersBehindFinishedTurn(runner, turn);
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  await waitFor(() => runner._getProcess().activeCtx?.adoptedFromCompaction === true, { label: 'q-2 provisionally adopted' });
  turn.emit(phantomResultMessage('native-1'));
  await waitFor(() => runner._getProcess().pendingDelivered.length === 2, { label: 'unwound back onto the queue' });
  assert.equal(runner._getProcess().pendingDelivered[0].consumedMarked, true);
  assert.equal(stub.calls.some((call) => call.routePath === '/api/queue-consumed' && call.body.consumed === false), false);
  turn.endInput();
  await settled(runner);
});

test('a phantom result on an adopted turn gives the row back instead of wedging', { timeout: 15_000 }, async () => {
  // A phantom closes the turn with nothing published and is skipped by the
  // normalizer, so a committed adoption would leave the context active with
  // no result ever coming — the queue entry gone from the watchdog's reach and
  // handlePendingPayload never resolving.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit(phantomResultMessage('native-1'));
  await tick(30);
  const proc = runner._getProcess();
  assert.equal(proc.activeCtx, null, 'the phantom released the context');
  assert.equal(proc.pendingDelivered.length, 1, 'the row is back under the watchdog');

  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('the real answer', 'native-1'));
  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.equal(response.body.text, 'the real answer');
  turn.endInput();
  await settled(runner);
});

test('a handed-back row goes to the head of the queue, and only once', { timeout: 15_000 }, async () => {
  // Ordering and idempotence of the restore: the handed-back entry is still
  // the next thing the CLI owes, anything queued behind it stays behind it,
  // and the restored context must lose its provisional flag so a LATER
  // notification cannot unwind it a second time.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, notificationGraceMs: 30, steeredFoldGraceMs: 60_000 });
  const { second, third } = await queueTwoSteersBehindFinishedTurn(runner, turn, { withTask: true });
  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('agent-1'));
  await tick(20);

  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  await tick(20);
  assert.equal(runner._getProcess().activeCtx?.message?.id, 'q-2', 'the head was adopted');
  // Stamped as if the watchdog had already started counting this entry as
  // unattached; the restore has to clear it or the CLI's own compaction time
  // is charged against the row it is about to replay.
  runner._getProcess().activeCtx.deliveredEntry.unattachedSince = 1;
  // Likewise the provisional quiet clock: it is per-adoption, and carried into
  // a later one the row would be reaped on the first poll of a turn that was
  // about to answer it.
  runner._getProcess().activeCtx.provisionalSince = 1;
  turn.emit(taskNotificationReplay());
  await tick(20);
  const proc = runner._getProcess();
  assert.deepEqual(
    proc.pendingDelivered.map((entry) => entry.ctx.message.id),
    ['q-2', 'q-3'],
    'restored to the head, not appended behind q-3',
  );
  assert.equal(proc.pendingDelivered[0].ctx.adoptedFromCompaction, false, 'no longer provisional');
  assert.equal(proc.pendingDelivered[0].unattachedSince, 0, 'the unattached clock restarts');
  assert.equal(proc.pendingDelivered[0].ctx.provisionalSince, 0, 'the provisional clock restarts');
  turn.emit(resultMessage('the agent finished', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the task report gets its own row' },
  );

  // Attached for real now: a notification arriving mid-turn must NOT unwind it.
  turn.emit(userReplay('quick question'));
  await tick(20);
  turn.emit(taskNotificationReplay());
  turn.emit(resultMessage('your answer', 'native-1'));
  assert.equal(await second, true);
  const answerFor = (id) => stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === id,
  )?.body.text;
  assert.equal(answerFor('q-2'), 'your answer');
  turn.emit(userReplay('and another'));
  turn.emit(resultMessage('the third answer', 'native-1'));
  assert.equal(await third, true);
  turn.endInput();
  await settled(runner);
});

test('the delivered message replaying its own text after the summary keeps the turn', { timeout: 15_000 }, async () => {
  // The hand-back triggers on a task notification specifically. The CLI also
  // replays the delivered message's own text after a compaction, and that
  // replay is the confirmation the adoption was RIGHT — unwinding on it would
  // hand the row's own turn to a synthetic continuation.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('here is the answer', 'native-1'));

  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.equal(response.body.text, 'here is the answer');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    undefined,
    'no synthetic row — the turn was the delivered message’s all along',
  );
  turn.endInput();
  await settled(runner);
});

test('a handed-back adoption leaves no control poller running', { timeout: 15_000 }, async () => {
  // activateContext starts a poller per attach, and the restored entry gets
  // another one when it attaches for real; the provisional one has to be
  // stopped or the abort control for a dead context outlives it.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const started = [];
  const stopped = [];
  const controlPoller = {
    start: ({ queueMessageId }) => {
      const state = { queueMessageId };
      started.push(state);
      return state;
    },
    stop: (state) => { if (state) stopped.push(state); },
  };
  const runner = makeRunner({ stub, startImpl: () => turn, controlPoller, notificationGraceMs: 30 });
  await settleOneBackgroundTask(runner, turn, stub);

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(20);
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  await tick(20);
  const provisional = started.at(-1);
  assert.equal(provisional.queueMessageId, 'q-2', 'the adoption started a poller for q-2');
  turn.emit(taskNotificationReplay());
  await tick(20);
  assert.ok(stopped.includes(provisional), 'the provisional poller is stopped on hand-back');

  turn.emit(resultMessage('the agent finished', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the task report gets its own row' },
  );
  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('your answer', 'native-1'));
  assert.equal(await second, true);
  turn.endInput();
  await settled(runner);
  assert.equal(started.length, stopped.length, 'every poller started was stopped');
});

test('a restored row does not inherit the turn that displaced it', { timeout: 15_000 }, async () => {
  // Normalizer inheritance is for a genuine hand-off, where the outgoing
  // context is settled and never used again. A RESTORED one runs its own turn
  // later, and a shared normalizer publishes the displacing turn's streamed
  // text as the restored row's answer — its stream text survives a result.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, steeredFoldGraceMs: 60_000 });

  const { second, third } = await queueTwoSteersBehindFinishedTurn(runner, turn);
  third.catch(() => {});
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  await tick(20);
  turn.emit(userReplay('and another'));
  turn.emit({
    type: 'stream_event',
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'the third answer only' } },
  });
  turn.emit(resultMessage('the third answer only', 'native-1'));
  await tick(30);
  // The stream ends with q-2 still queued: it must be requeued, never answered
  // with text that belongs to q-3.
  turn.endInput();
  await settled(runner);

  const answerFor = (id) => stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === id,
  )?.body.text;
  assert.equal(answerFor('q-3'), 'the third answer only');
  assert.notEqual(answerFor('q-2'), 'the third answer only', 'q-2 must not inherit q-3’s text');
  await second.catch(() => {});
});

test('a settled task does not divert a delivered turn that has no replay', { timeout: 15_000 }, async () => {
  // Suppressing adoption after a task settles must not also divert assistant
  // traffic: a delivered turn whose replay never precedes its output attaches
  // on that output, and marking the turn self-opened would fail the row over
  // while publishing its answer on a synthetic continuation.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    notificationGraceMs: 5_000,
    pendingDeliveredTimeoutMs: 300,
    lifecyclePollMs: 10,
  });
  await settleOneBackgroundTask(runner, turn, stub);

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(20);
  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('your answer'));
  turn.emit(resultMessage('your answer', 'native-1'));

  assert.equal(await second, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-2',
  );
  assert.equal(response.body.text, 'your answer');
  assert.ok(!response.body.terminalError, 'the row must not be failed over');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    undefined,
    'no synthetic row — this turn was the delivered message’s',
  );
  turn.endInput();
  await settled(runner);
});

test('a provisional adoption that produces nothing gives the row back to the watchdog', { timeout: 15_000 }, async () => {
  // Adoption takes the entry out of pendingDelivered on an inference. If the
  // turn then goes silent, nothing can fail the row over and the process is
  // pinned forever by its own guess — worse than the orphan it replaced.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    pendingDeliveredTimeoutMs: 100,
    idleShutdownMs: 5_000,
    lifecyclePollMs: 10,
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  await tick(20);
  assert.equal(runner._getProcess().pendingDelivered.length, 0, 'adopted');

  // Total silence from here: the row comes back and the watchdog fails it
  // over, instead of the process sitting pinned on its own guess forever.
  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.match(response.body.terminalError.message, /never opened a turn for this message/);
  turn.endInput();
  await settled(runner);
});

test('a compaction inside a discarded continuation still reaches the next turn', { timeout: 15_000 }, async () => {
  // A continuation whose registration fails every attempt is `discarded` but
  // still the active context, and dispatchToContext drops everything handed to
  // it. Read as "a context is active", the boundary would be published into
  // that void and the break row would vanish.
  const stub = makeApiStub({ failRoutes: new Set(['/api/continuation-turn']) });
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-0', text: 'first' } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('first'));
  turn.emit(resultMessage('answered', 'native-1'));
  assert.equal(await first, true);

  turn.emit(userReplay('a turn the CLI opened by itself'));
  turn.emit(assistantText('working'));
  await waitFor(
    () => runner._getProcess()?.activeCtx?.discarded,
    { label: 'the continuation gave up registering' },
  );
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(resultMessage('done', 'native-1'));
  await tick(30);

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('the real answer', 'native-1'));
  assert.equal(await pending, true);
  const boundaries = compactionActivities(stub);
  assert.equal(boundaries.length, 1, 'buffered past the discarded context, published once');
  assert.equal(boundaries[0].body.messageId, 'q-1');
  turn.endInput();
  await settled(runner);
});

test('an adoption committed by stream deltas alone is not unwound', { timeout: 15_000 }, async () => {
  // A turn can publish through stream_event deltas without ever emitting a
  // complete assistant frame. Committing only on `assistant` would let a later
  // notification hand back a row whose answer is already on the wire.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit({
    type: 'stream_event',
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'here is the answer' } },
  });
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/stream' && call.body.messageId === 'q-1'),
    { label: 'the adopted turn is already publishing' },
  );
  turn.emit(taskNotificationReplay());
  await tick(20);
  assert.equal(runner._getProcess().pendingDelivered.length, 0, 'committed — no hand-back');
  turn.emit(resultMessage('here is the answer', 'native-1'));

  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.equal(response.body.text, 'here is the answer');
  turn.endInput();
  await settled(runner);
});

test('a live subagent’s chatter does not commit a provisional adoption', { timeout: 15_000 }, async () => {
  // A background task's stream arrives at top level carrying
  // parent_tool_use_id. It is not the adopted turn's output, and a task
  // running while the user's message is queued is the ordinary state of the
  // conversation this whole fix came from — committing on it would disarm the
  // hand-back in exactly the window it exists for.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, notificationGraceMs: 5_000 });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(backgroundTasksMessage([
    { task_id: 'agent-1', task_type: 'local_agent', description: 'job' },
    { task_id: 'agent-2', task_type: 'local_agent', description: 'other job' },
  ]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await first, true);

  // agent-1 settles; agent-2 keeps streaming.
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-2', task_type: 'local_agent', description: 'other job' }]));
  turn.emit(taskNotificationMessage('agent-1'));
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await waitFor(() => runner._getProcess().pendingDelivered.length === 1, { label: 'the question is pushed' });
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  await waitFor(() => runner._getProcess().activeCtx?.adoptedFromCompaction, { label: 'the summary adopts the question' });
  turn.emit({
    type: 'assistant',
    parent_tool_use_id: 'tool-2',
    message: { content: [{ type: 'text', text: 'agent-2 thinking out loud' }] },
  });
  turn.emit({
    type: 'stream_event',
    parent_tool_use_id: 'tool-2',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'more chatter' } },
  });
  await streamHandled(runner);
  turn.emit(taskNotificationReplay());
  await streamHandled(runner);
  assert.equal(runner._getProcess().pendingDelivered.length, 1, 'still provisional — handed back');
  turn.emit(resultMessage('the agent finished its job', 'native-1'));

  const continuation = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the task report gets its own row' },
  );
  assert.equal(continuation.body.text, 'the agent finished its job');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2'),
    undefined,
  );

  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('your real answer', 'native-1'));
  assert.equal(await second, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-2',
  );
  assert.equal(response.body.text, 'your real answer');
  turn.endInput();
  await settled(runner);
});

test('a permission-mode change during a compaction does not release the hold', { timeout: 15_000 }, async () => {
  // `{status:null, permissionMode}` is a mode-change notice and says nothing
  // about compaction — and the user can change the relay mode while a 133 s
  // compaction runs. Read as a terminator it would drop the hold that keeps
  // the watchdog, idle shutdown and the mode-change recycle off the CLI's back.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    idleShutdownMs: 40,
    lifecyclePollMs: 10,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('answered', 'native-1'));
  assert.equal(await first, true);

  turn.emit(compactingStatusMessage());
  await tick(20);
  turn.emit({ type: 'system', subtype: 'status', status: null, permissionMode: 'acceptEdits' });
  await tick(30);
  assert.ok(runner._getProcess()?.compactingSince, 'the hold survives a mode notice');
  await tick(150);
  assert.ok(runner._getProcess(), 'and still guards the process against idling out');

  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit({ type: 'system', subtype: 'status', status: null, compact_result: 'success' });
  turn.endInput();
  await settled(runner);
});

test('a self-opened turn whose first block is not text is not the compaction replay', { timeout: 15_000 }, async () => {
  // The origin test cannot see a message with no readable leading text, so an
  // image- or document-led turn opener would fall through to "not a task
  // notification" and be adopted. Unreadable means not adopted.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit({
    type: 'user',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } },
        { type: 'text', text: 'what is in this screenshot?' },
      ],
    },
  });
  turn.emit(resultMessage('a screenshot of a terminal', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    { label: 'the unreadable turn registers its own row' },
  );
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1'),
    undefined,
    'an unreadable opener must not close the queued row',
  );

  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('the real answer', 'native-1'));
  assert.equal(await pending, true);
  turn.endInput();
  await settled(runner);
});

test('a row restored by the reaper can be adopted again by a later compaction', { timeout: 15_000 }, async (t) => {
  // The quiet clock is per-adoption. Carried over from a previous one, the
  // second adoption is reaped on the first lifecycle poll and the row is
  // failed over on a turn that was about to answer it.
  useFakeClock(t);
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    pendingDeliveredTimeoutMs: 200,
    idleShutdownMs: 10_000,
    lifecyclePollMs: 10,
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  await waitFor(() => runner._getProcess()?.activeCtx?.adoptedFromCompaction, { label: 'the summary adopts the row' });
  await advanceUntil(
    t,
    () => runner._getProcess()?.pendingDelivered.length === 1,
    { label: 'the silent adoption is reaped back onto the queue' },
  );

  // A second compaction, and this time the turn answers.
  turn.emit(compactBoundaryMessage({ preTokens: 400000 }));
  turn.emit(compactSummaryReplay());
  await waitFor(() => runner._getProcess().activeCtx?.adoptedFromCompaction, { label: 'the second summary adopts it' });
  // Half a quiet period, many lifecycle polls: a clock carried over from the
  // first adoption would have run out on the first of them.
  await advance(t, 100);
  assert.equal(runner._getProcess().pendingDelivered.length, 0, 'adopted again');
  assert.ok(runner._getProcess().activeCtx?.adoptedFromCompaction, 'and still provisional');
  turn.emit(assistantText('here is the answer'));
  turn.emit(resultMessage('here is the answer', 'native-1'));

  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.equal(response.body.text, 'here is the answer');
  assert.ok(!response.body.terminalError, 'the second adoption must not inherit the first’s clock');
  turn.endInput();
  await settled(runner);
});

test('a stale settle clock cannot re-open adoption on a bare-init continuation', { timeout: 15_000 }, async () => {
  // The same steal as the bare-init case, but with the settle clock long
  // erased: a turn attached in between (activateContext zeroes the settle
  // timestamps) and the compaction outlives any grace anyway. Suppression has
  // to come from the init itself, not from how recently a task settled.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, notificationGraceMs: 30 });
  await settleOneBackgroundTask(runner, turn, stub);

  // An ordinary turn in between wipes notificationPendingAt / taskSettledAt.
  const middle = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'and this' } });
  await tick(20);
  turn.emit(userReplay('and this'));
  turn.emit(resultMessage('answered the middle one', 'native-1'));
  assert.equal(await middle, true);
  await tick(60);

  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', text: 'quick question' } });
  await tick(20);
  turn.emit(initMessage('native-1'));
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit(assistantText('the background agent finished'));
  turn.emit(resultMessage('the background agent finished', 'native-1'));

  const continuation = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the report gets its own row' },
  );
  assert.equal(continuation.body.text, 'the background agent finished');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-3'),
    undefined,
    'the queued row must not take the report',
  );

  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('here is the real answer', 'native-1'));
  assert.equal(await third, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-3',
  );
  assert.equal(response.body.text, 'here is the real answer');
  turn.endInput();
  await settled(runner);
});

test('a compaction on the spawn’s own init still adopts', { timeout: 15_000 }, async () => {
  // The counterweight to the rule above: compaction AT RESUME — the incident
  // this whole fix exists for — happens right after the spawn's first init,
  // and must still be adopted rather than suppressed along with everything
  // else.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit(assistantText('here is the answer'));
  turn.emit(resultMessage('here is the answer', 'native-1'));

  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.equal(response.body.text, 'here is the answer');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    undefined,
    'the delivered row owns the resume-time compaction’s turn',
  );
  turn.endInput();
  await settled(runner);
});

test('init-time suppression lasts one turn, not the whole process', { timeout: 15_000 }, async () => {
  // The suppression flag says "the turn THIS init opened is the CLI's own". If
  // it never cleared it would latch for the process's life and adoption would
  // be dead for every later compaction — the original orphan bug, silently
  // back.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('answered', 'native-1'));
  assert.equal(await first, true);

  // A bare init with a message queued: suppression on.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(20);
  turn.emit(initMessage('native-1'));
  await tick(20);
  assert.equal(runner._getProcess().continuationInitPending, true);
  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('your answer', 'native-1'));
  assert.equal(await second, true);
  assert.equal(runner._getProcess().continuationInitPending, false, 'cleared by the turn that opened');

  // A later compaction re-opens a third message's turn: adoption must work.
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', text: 'and another' } });
  await tick(20);
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit(assistantText('the third answer'));
  turn.emit(resultMessage('the third answer', 'native-1'));
  assert.equal(await third, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-3',
  );
  assert.equal(response.body.text, 'the third answer');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    undefined,
    'adoption is alive again — no synthetic row',
  );
  turn.endInput();
  await settled(runner);
});

test('a Stop taken during a provisional adoption does not silence the real turn', { timeout: 15_000 }, async () => {
  // activateContext keys a control poller on the adopted row, so the
  // provisional window is the one moment a still-QUEUED message is Stoppable.
  // That abort belongs to the turn that was running; carried on the restored
  // context it would make finalizeContext take its interrupted branch and
  // publish no response when the row finally runs for real.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  let capturedAbort = null;
  const controlPoller = {
    start: ({ queueMessageId, onAbortTurn }) => {
      if (queueMessageId === 'q-1') capturedAbort = onAbortTurn;
      return { queueMessageId };
    },
    stop: () => {},
  };
  const runner = makeRunner({ stub, startImpl: () => turn, controlPoller });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  await waitFor(() => capturedAbort, { label: 'the adopted row is Stoppable' });
  await capturedAbort();
  turn.emit(taskNotificationReplay());
  await tick(20);
  assert.equal(runner._getProcess().pendingDelivered.length, 1, 'handed back');
  turn.emit(resultMessage('the agent finished', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'the continuation settles' },
  );

  turn.emit(userReplay('hello'));
  turn.emit(assistantText('here is your answer'));
  turn.emit(resultMessage('here is your answer', 'native-1'));
  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.ok(response, 'the row must still get a response');
  assert.equal(response.body.text, 'here is your answer');
  turn.endInput();
  await settled(runner);
});

test('the reaper cannot put a settling turn back on the queue', { timeout: 15_000 }, async () => {
  // An adopted turn silent past the provisional timeout whose first output is
  // its own `result`: the lifecycle poll can land inside finalizeContext's
  // awaited publishes. Restoring there puts a FINALIZED context on the queue,
  // and the next turn to attach it wedges the process for good — finalize
  // returns early, so the context is never closed and never released.
  const stub = makeApiStub();
  const slow = {
    calls: stub.calls,
    api: async (method, routePath, body) => {
      const result = await stub.api(method, routePath, body);
      if (routePath === '/api/response') await new Promise((resolve) => setTimeout(resolve, 120));
      return result;
    },
  };
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub: slow,
    startImpl: () => turn,
    pendingDeliveredTimeoutMs: 100,
    idleShutdownMs: 10_000,
    lifecyclePollMs: 10,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('answered', 'native-1'));
  assert.equal(await first, true);

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(20);
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit({ type: 'system', subtype: 'status', status: null, compact_result: 'success' });
  // Late enough that the provisional clock expires DURING finalizeContext's
  // awaited publishes, which is the only window the race has.
  await tick(80);
  turn.emit(resultMessage('the answer', 'native-1'));
  await tick(20);
  assert.equal(
    runner._getProcess().activeCtx?.adoptedFromCompaction,
    false,
    'the result commits the adoption before finalize starts awaiting',
  );
  assert.equal(await second, true);
  await tick(60);
  assert.equal(runner._getProcess().pendingDelivered.length, 0, 'an answered row is not owed again');

  // The process must still be able to run a turn.
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', text: 'and another' } });
  await tick(20);
  turn.emit(assistantText('third answer'));
  turn.emit(resultMessage('third answer', 'native-1'));
  assert.equal(await third, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-3',
  );
  assert.equal(response.body.text, 'third answer');
  turn.endInput();
  await settled(runner);
});

test('a boundary restarts the unattached clock of an entry near the deadline', { timeout: 15_000 }, async () => {
  // The watchdog resets pending clocks only WHILE compacting; an entry that
  // was already close to the deadline when the boundary lands would otherwise
  // be failed over during the post-boundary replay gap — on a turn the CLI is
  // about to open for it.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    pendingDeliveredTimeoutMs: 120,
    idleShutdownMs: 10_000,
    lifecyclePollMs: 10,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('answered', 'native-1'));
  assert.equal(await first, true);

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(100);
  // Not compacting, so the clock has been running the whole time.
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  await tick(60);
  assert.equal(runner._getProcess().pendingDelivered.length, 1, 'not reaped across the boundary');

  turn.emit(compactSummaryReplay());
  turn.emit(assistantText('your answer'));
  turn.emit(resultMessage('your answer', 'native-1'));
  assert.equal(await second, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-2',
  );
  assert.equal(response.body.text, 'your answer');
  assert.ok(!response.body.terminalError);
  turn.endInput();
  await settled(runner);
});

test('the adopted message’s own replay makes the adoption final', { timeout: 15_000 }, async () => {
  // Every unwind rests on "the CLI never consumed this prompt". Once the row's
  // own text replays, that is false: handing the turn back would fail the row
  // over for a message the CLI has already taken, and the answer would land on
  // a synthetic continuation — the exact incident this fix exists to prevent.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit(userReplay('hello'));
  await tick(20);
  assert.equal(
    runner._getProcess().activeCtx?.adoptedFromCompaction,
    false,
    'confirmed by the replay, no longer provisional',
  );
  // A notification arriving now must not unwind it.
  turn.emit(taskNotificationReplay());
  turn.emit(assistantText('here is the answer'));
  turn.emit(resultMessage('here is the answer', 'native-1'));

  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.equal(response.body.text, 'here is the answer');
  assert.ok(!response.body.terminalError, 'the row must not be failed over');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    undefined,
  );
  turn.endInput();
  await settled(runner);
});

test('a mid-turn absorption picks the message it matches, not the queue head', { timeout: 15_000 }, async () => {
  // The 2026-08-18 steering fix matched only the head. With two messages
  // queued the CLI can absorb the second, and head-only matching then lets the
  // running turn keep an answer that belongs to it while BOTH queued rows die
  // to the watchdog.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, pendingDeliveredTimeoutMs: 0 });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(assistantText('working on it'));
  await tick(20);
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'second' } });
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', text: 'third' } });
  await tick(20);
  // The CLI absorbs the THIRD message into the running turn.
  turn.emit(userReplay('third'));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await first, true);
  assert.equal(await third, true);

  const answerFor = (id) => stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === id,
  )?.body.text;
  assert.match(answerFor('q-1'), /Answered together with the next message/);
  assert.equal(answerFor('q-3'), 'done');

  turn.emit(userReplay('second'));
  turn.emit(resultMessage('the second answer', 'native-1'));
  assert.equal(await second, true);
  assert.equal(answerFor('q-2'), 'the second answer');
  turn.endInput();
  await settled(runner);
});

test('a compaction summary delivered as plain string content is still adopted', { timeout: 15_000 }, async () => {
  // `content` is a plain string on real rows as often as a block array. Read
  // only as an array, the summary is "unreadable" and falls through to
  // non-adoption — the orphan bug, back for the common wire shape.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit({
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: 'This session is being continued from a previous conversation…' },
  });
  turn.emit(assistantText('here is the answer'));
  turn.emit(resultMessage('here is the answer', 'native-1'));

  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.equal(response.body.text, 'here is the answer');
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    undefined,
    'the delivered row owns the turn',
  );
  turn.endInput();
  await settled(runner);
});

test('a legacy notification replay with string content and no origin still opens its own turn', { timeout: 15_000 }, async () => {
  // Real notification rows carry `content` as a plain string, not a block
  // array. An emitter predating `origin` leaves only the `<task-notification>`
  // tag to go on, and the tag can only be read if string content is read.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit({
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: '<task-notification id="agent-1">agent-1 completed</task-notification>' },
  });
  turn.emit(resultMessage('the agent finished', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    { label: 'the legacy notification registers its own row' },
  );
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1'),
    undefined,
    'the queued row must not take the task report',
  );

  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('the real answer', 'native-1'));
  assert.equal(await pending, true);
  turn.endInput();
  await settled(runner);
});

test('a compaction alone keeps the process alive past the idle timeout', { timeout: 15_000 }, async () => {
  // A compaction produces no stream traffic for minutes and nothing else is
  // "live" while it runs; an idle shutdown under it kills the CLI mid-flight.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, idleShutdownMs: 40, lifecyclePollMs: 10 });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('answered', 'native-1'));
  assert.equal(await first, true);
  turn.emit(compactingStatusMessage());
  await tick(200);
  assert.ok(runner._getProcess(), 'the process must survive the compaction');

  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit({ type: 'system', subtype: 'status', status: null, compact_result: 'success' });
  turn.endInput();
  await settled(runner);
});

test('a boundary with nothing queued cannot adopt a message delivered after it', { timeout: 15_000 }, async () => {
  // The window is armed for the entries waiting on the compaction. Arming it
  // with an empty queue would leave it open for whatever is pushed next, and
  // the CLI's own next turn would take that row.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('answered', 'native-1'));
  assert.equal(await first, true);
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  await tick(20);
  assert.equal(runner._getProcess().compactReplayUntil, 0, 'nothing was waiting on this compaction');

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(20);
  turn.emit(compactSummaryReplay());
  turn.emit(resultMessage('some other turn', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    { label: 'the CLI turn registers its own row' },
  );
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2'),
    undefined,
    'a boundary that predates the message must not adopt it',
  );

  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('your answer', 'native-1'));
  assert.equal(await second, true);
  turn.endInput();
  await settled(runner);
});

test('two queued messages replayed out of order each get their own answer', { timeout: 15_000 }, async () => {
  // Pairing by queue position alone answers each message with the other's
  // turn; the replay's text is what identifies which entry it opens.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, steeredFoldGraceMs: 60_000 });

  const { second, third } = await queueTwoSteersBehindFinishedTurn(runner, turn);
  turn.emit(userReplay('and another'));
  turn.emit(resultMessage('the third answer', 'native-1'));
  assert.equal(await third, true);
  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('the second answer', 'native-1'));
  assert.equal(await second, true);

  const answerFor = (id) => stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === id,
  )?.body.text;
  assert.equal(answerFor('q-3'), 'the third answer');
  assert.equal(answerFor('q-2'), 'the second answer');
  turn.endInput();
  await settled(runner);
});

test('a second turn-opening delivery before the first attaches is handed back, not pushed', async () => {
  // A turn-opening delivery in flight holds steering ('delivery'), and the
  // socket link no longer drops a different message onto the in-flight one:
  // the runner hands it back, penalty-free, instead of racing the first push.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  assert.equal(runner.isDeliveryHeld(), true, 'held while the first delivery awaits its replay');
  assert.equal(await runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } }), false);
  assert.equal(turn.pushed.length, 1, 'only the first message reached the CLI');
  const handBack = stub.calls.find((call) => call.routePath === '/api/requeue' && call.body.messageId === 'q-2');
  assert.equal(handBack.body.class, 'steering-held');

  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('the first answer', 'native-1'));
  assert.equal(await first, true);
  assert.equal(runner.isDeliveryHeld(), false, 'idle again once the turn settles');
  turn.endInput();
  await settled(runner);
});

test('a task notification for an unknown task leaves a pending delivered row alone', { timeout: 15_000 }, async () => {
  // A notification whose task was never in a live set (a stale worker, a
  // resumed session) must neither adopt the pending row nor make the CLI's own
  // turn look like the compaction's.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(taskNotificationMessage('never-seen-agent'));
  await tick(20);
  turn.emit(userReplay('<task-notification>never-seen-agent completed</task-notification>'));
  turn.emit(resultMessage('stale task report', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation for the unknown task' },
  );
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1'),
    undefined,
    'the pending row must not be closed by a stale task report',
  );

  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('the real answer', 'native-1'));
  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.equal(response.body.text, 'the real answer');
  turn.endInput();
  await settled(runner);
});

test('the adoption window expires instead of waiting for a turn that never comes', { timeout: 15_000 }, async () => {
  // Safety property: an armed window that is never spent must not sit open,
  // or an unrelated self-opened turn minutes later would adopt the row.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, compactReplayAdoptionMs: 30 });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  await tick(80);
  // Past the window: an untagged self-opened turn is no longer the
  // compaction's replay and must not take the delivered row.
  turn.emit(compactSummaryReplay());
  turn.emit(resultMessage('some other turn', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    { label: 'continuation registered after the window expired' },
  );
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1'),
    undefined,
  );

  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('the real answer', 'native-1'));
  assert.equal(await pending, true);
  turn.endInput();
  await settled(runner);
});

test('one boundary can adopt one turn, not every turn after it', { timeout: 15_000 }, async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit(compactSummaryReplay());
  turn.emit(resultMessage('answered after compacting', 'native-1'));
  assert.equal(await first, true);

  // The window was spent by that turn. A second self-opened turn — no new
  // boundary — is the CLI's own and must register a continuation.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(20);
  turn.emit(userReplay('some other self-opened turn'));
  turn.emit(resultMessage('not your answer', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    { label: 'second turn registers its own row' },
  );
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2'),
    undefined,
    'the window is one-shot',
  );

  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('your answer', 'native-1'));
  assert.equal(await second, true);
  turn.endInput();
  await settled(runner);
});

test('a failed compaction disarms the window it opened', { timeout: 15_000 }, async () => {
  // No boundary and no replay follow a failed compaction — the turn carries on
  // uncompacted — so the window must not stay open for a later turn to take.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactingStatusMessage());
  turn.emit({ type: 'system', subtype: 'status', status: null, compact_result: 'failed' });
  await tick(20);
  assert.equal(runner._getProcess().compactReplayUntil, 0, 'window disarmed');
  assert.equal(runner._getProcess().compactingSince, 0, 'hold released');

  turn.emit(userReplay('a turn of the CLI\'s own'));
  turn.emit(resultMessage('not your answer', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    { label: 'continuation after a failed compaction' },
  );
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1'),
    undefined,
  );
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('the real answer', 'native-1'));
  assert.equal(await pending, true);
  turn.endInput();
  await settled(runner);
});

// Bounded: this turn can only end through the watchdog, so a regression
// that keeps the hold standing would otherwise hang rather than fail.
test('a compact_error disarms the window just like compact_result failed', { timeout: 15_000 }, async () => {
  // Both spellings are optional in the SDK type and both mean the compaction
  // produced nothing: no boundary, no replay, the turn carries on uncompacted.
  // A window left armed would only widen the chance of a later self-opened
  // turn taking the row.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactingStatusMessage());
  turn.emit({ type: 'system', subtype: 'status', status: null, compact_error: 'out of memory' });
  await tick(20);
  assert.equal(runner._getProcess().compactReplayUntil, 0, 'window disarmed');
  assert.equal(runner._getProcess().compactingSince, 0, 'hold released');

  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('the real answer', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1'),
    { label: 'the turn carries on uncompacted' },
  );
  turn.endInput();
  await settled(runner);
});

test('an early compact start that compacts nothing releases the hold', { timeout: 5_000 }, async () => {
  // The CLI announces 'compacting', then reports a BARE null status — no
  // compact_result, no boundary. Read as "still compacting", the hold would
  // stand until the staleness cap, delaying the watchdog by minutes.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    pendingDeliveredTimeoutMs: 60,
    lifecyclePollMs: 10,
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(compactingStatusMessage());
  turn.emit({ type: 'system', subtype: 'status', status: null });
  // A permission-mode notice shares the shape but says nothing about
  // compaction, so it must not be mistaken for either edge.
  turn.emit({ type: 'system', subtype: 'status', status: null, permissionMode: 'plan' });

  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.ok(response?.body?.terminalError, 'the watchdog is no longer held off');
  turn.endInput();
  await settled(runner);
});

// Bounded: this turn can only end through the watchdog, so a regression
// that keeps the hold standing would otherwise hang rather than fail.
test('a compaction hold that is never released expires on its own', { timeout: 5_000 }, async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    pendingDeliveredTimeoutMs: 60,
    lifecyclePollMs: 10,
    compactionStaleMs: 50,
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  // Announced and then nothing at all: no boundary, no terminating status.
  turn.emit(compactingStatusMessage());

  assert.equal(await pending, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-1',
  );
  assert.ok(response?.body?.terminalError, 'the hold cannot outlive the staleness cap');
  turn.endInput();
  await settled(runner);
});

test('a buffered boundary survives a flood of between-turn notices', async () => {
  // The buffer is capped, and it used to drop from the front — so a boundary
  // buffered between turns lost its break row to ordinary chatter. Structured
  // entries carry transcript geometry no later line restores.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'job' }]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await first, true);

  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  for (let index = 0; index < 60; index += 1) {
    turn.emit(taskNotificationMessage('agent-1', `settled ${index}`));
  }
  await tick(20);

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'again' } });
  turn.emit(userReplay('again'));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await second, true);

  const boundaries = compactionActivities(stub);
  assert.equal(boundaries.length, 1, 'the boundary outlived the chatter');
  assert.equal(boundaries[0].body.messageId, 'q-2');
  turn.endInput();
  await settled(runner);
});

test('an api_retry between turns tolerates a buffered boundary ahead of it', async () => {
  // The collapse-consecutive-retries peek reads the tail of a buffer that now
  // holds prepared actions as well as prose; treating one as a string throws
  // inside the stream consumer and takes the process down.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await first, true);

  // Between turns, with no delivered row to post onto: both entries buffer.
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  turn.emit({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, error_status: 500, session_id: 'native-1' });
  await tick(20);
  assert.ok(runner._getProcess(), 'the stream consumer must still be alive');

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'again' } });
  turn.emit(userReplay('again'));
  turn.emit(resultMessage('done again', 'native-1'));
  assert.equal(await second, true);

  assert.equal(compactionActivities(stub).length, 1);
  assert.ok(
    stub.calls.find((call) => call.routePath === '/api/activity'
      && call.body.messageId === 'q-2'
      && /500/.test(call.body.text || '')),
    'the retry notice rides along with it',
  );
  turn.endInput();
  await settled(runner);
});

test('a second notification replay after a compaction still opens its own turn', async () => {
  // Two tasks settle with a continuation in between, so the runner has already
  // seen one of the CLI's own turns before the compaction. Every bookkeeping
  // design mis-accounted here — a boolean latch was cleared by the first
  // continuation, a per-task ledger was drained by a turn that opened for an
  // unrelated reason — and the second notification replay then closed the
  // user's queued row with the background task's report. Reading the tag off
  // the message has no state to get wrong.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, notificationGraceMs: 30 });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(backgroundTasksMessage([
    { task_id: 'agent-1', task_type: 'local_agent', description: 'job one' },
    { task_id: 'agent-2', task_type: 'local_agent', description: 'job two' },
  ]));
  turn.emit(resultMessage('dispatched both', 'native-1'));
  assert.equal(await first, true);

  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('agent-1'));
  turn.emit(taskNotificationMessage('agent-2'));
  // Continuation #1 runs and settles exactly one of the two debts.
  turn.emit(userReplay('<task-notification>agent-1 completed</task-notification>'));
  turn.emit(resultMessage('agent-1 finished', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'first continuation response' },
  );

  // The user sends a message, and a compaction lands before the CLI dequeues
  // anything — well past any continuation grace window.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'quick question' } });
  await tick(80);
  turn.emit(compactingStatusMessage());
  turn.emit(compactBoundaryMessage({ preTokens: 614117 }));
  await tick(20);
  // Continuation #2 — still owed — must open its own turn.
  turn.emit(userReplay('<task-notification>agent-2 completed</task-notification>'));
  turn.emit(resultMessage('agent-2 finished', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-2'),
    { label: 'second continuation response' },
  );
  assert.equal(
    stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2'),
    undefined,
    'the queued user row must not be closed by the second background task report',
  );

  turn.emit(userReplay('quick question'));
  turn.emit(resultMessage('answered', 'native-1'));
  assert.equal(await second, true);
  const response = stub.calls.find(
    (call) => call.routePath === '/api/response' && call.body.messageId === 'q-2',
  );
  assert.equal(response.body.text, 'answered');
  turn.endInput();
  await settled(runner);
});

test('an api_retry during a turn surfaces as an activity on that turn', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit({
    type: 'system',
    subtype: 'api_retry',
    attempt: 2,
    max_retries: 10,
    retry_delay_ms: 6110,
    error_status: 529,
    session_id: 'native-1',
  });
  const activity = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/activity' && /529/.test(call.body.text || '')),
    { label: 'api_retry activity' },
  );
  assert.equal(activity.body.messageId, 'q-1');
  assert.match(activity.body.text, /overloaded \(529\) — retrying 2\/10 in ~6s/);
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await pending, true);
  turn.endInput();
  await settled(runner);
});

test('an api_retry before the turn attaches posts immediately on the waiting row', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  // The request stalls before the CLI replays the pushed message: the notice
  // must land on the waiting delivered row NOW, not after the stall ends.
  turn.emit({
    type: 'system',
    subtype: 'api_retry',
    attempt: 1,
    max_retries: 10,
    retry_delay_ms: 611,
    error_status: 529,
    session_id: 'native-1',
  });
  const activity = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/activity' && /529/.test(call.body.text || '')),
    { label: 'immediate api_retry activity' },
  );
  assert.equal(activity.body.messageId, 'q-1');
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await pending, true);
  turn.endInput();
  await settled(runner);
});

test('an api_retry between turns is carried into the next turn as an activity', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await first, true);

  turn.emit({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, error_status: 500, session_id: 'native-1' });
  await tick(20);
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'again' } });
  await tick(20);
  turn.emit(userReplay('again'));
  const carried = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/activity' && /500/.test(call.body.text || '')),
    { label: 'carried api_retry activity' },
  );
  assert.equal(carried.body.messageId, 'q-2');
  turn.emit(resultMessage('done again', 'native-1'));
  assert.equal(await second, true);
  turn.endInput();
  await settled(runner);
});

test('a cold start posts an activity so the wait is explained', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  const activity = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/activity' && /cold start/.test(call.body.text || '')),
    { label: 'cold start activity' },
  );
  assert.equal(activity.body.messageId, 'q-1');
  // A Claude chat keeps its wording; a DeepSeek chat names its backend
  // (claude-session-process.deepseek.test.mjs).
  assert.equal(activity.body.text, 'Starting the Claude CLI (cold start)…');
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await pending, true);
  turn.endInput();
  await settled(runner);
});

test('the process idles out after idleShutdownMs with no work', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    idleShutdownMs: 40,
    lifecyclePollMs: 10,
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await pending, true);
  await waitFor(() => turn.endInputCalls >= 1, { label: 'idle release' });
  await settled(runner);
});

// `cliAlive` is the second half of what the relay's recycle reads: it
// replaces a stale worker only when it is releasable AND its CLI is gone.
// Releasable with the CLI up is the idle window, where a scheduled job (a
// /loop, a cron the CLI runs) may still wake the session, so the relay waits
// for the idle-out instead of cutting it short.
test('between turns the CLI is up: releasable and cliAlive together, the pair the relay waits on', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    // Far beyond the test: the CLI stays in its idle window throughout.
    idleShutdownMs: 60_000,
    lifecyclePollMs: 10,
  });
  assert.equal(runner.steeringState().cliAlive, false, 'no CLI before the first delivery');
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  await waitFor(() => runner.steeringState().turnActive === true, { label: 'a turn is live' });
  assert.equal(runner.steeringState().cliAlive, true, 'the CLI runs the turn');
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await pending, true);
  // The turn ended, the CLI is still up, and nothing new arrives: a session
  // whose scheduled job is due inside the idle window looks exactly so.
  await waitFor(() => runner.steeringState().releasable === true, { label: 'releasable after the turn' });
  await tick(50);
  const between = runner.steeringState();
  assert.equal(between.releasable, true);
  assert.equal(between.releaseHold, null);
  assert.equal(between.cliAlive, true);
  assert.equal(turn.endInputCalls, 0, 'the CLI has not idled out');
  turn.endInput();
  await settled(runner);
});

test('cliAlive turns false once the CLI idles out, and stays true while it is closing', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  // The stream stays open after the idle release asks the CLI to end, as a
  // real CLI winds down for a moment: the process is closing, not gone.
  const endInput = turn.endInput.bind(turn);
  turn.endInput = () => { turn.endInputCalls += 1; };
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    idleShutdownMs: 40,
    lifecyclePollMs: 10,
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await pending, true);
  assert.equal(runner.steeringState().cliAlive, true);
  await waitFor(() => turn.endInputCalls >= 1, { label: 'idle release' });
  const closing = runner.steeringState();
  assert.equal(closing.cliAlive, true, 'a closing CLI is not gone yet');
  assert.equal(closing.releasable, true);
  endInput();
  await settled(runner);
  const gone = runner.steeringState();
  assert.equal(gone.cliAlive, false);
  assert.equal(gone.releasable, true);
});

test('live background tasks defer the idle shutdown', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    idleShutdownMs: 20,
    lifecyclePollMs: 5,
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'e2e suite' }]));
  turn.emit(resultMessage('running', 'native-1'));
  assert.equal(await pending, true);
  await tick(100);
  assert.equal(turn.endInputCalls, 0, 'a live task must hold the process past the idle window');
  turn.endInput();
  await settled(runner);
});

test('the background-task timeout stops every live task', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    idleShutdownMs: 10_000,
    lifecyclePollMs: 5,
    getBackgroundTaskTimeoutMs: () => 30,
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([
    { task_id: 'bash-1', task_type: 'local_bash', description: 'suite' },
    { task_id: 'agent-1', task_type: 'local_agent', description: 'job' },
  ]));
  turn.emit(resultMessage('running', 'native-1'));
  assert.equal(await pending, true);
  await waitFor(() => turn.stoppedTasks.length === 2, { label: 'tasks stopped' });
  assert.deepEqual([...turn.stoppedTasks].sort(), ['agent-1', 'bash-1']);
  turn.endInput();
  await settled(runner);
});

test('subagent tasks publish model, inheritance, and subagent type', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  // The spawn block is the only place a pinned model exists (task events
  // carry subagent_type but no model — live-verified against SDK 0.3.226).
  turn.emit({
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      content: [{
        type: 'tool_use',
        id: 'toolu-pin',
        name: 'Task',
        input: { model: 'haiku', subagent_type: 'Explore', prompt: 'dig' },
      }],
    },
  });
  turn.emit(backgroundTasksMessage([
    { task_id: 'agent-1', task_type: 'local_agent', description: 'pinned job' },
    { task_id: 'agent-2', task_type: 'local_agent', description: 'unpinned job' },
    { task_id: 'bash-1', task_type: 'local_bash', description: 'dev server' },
  ]));
  turn.emit({
    type: 'system', subtype: 'task_started', task_id: 'agent-1', tool_use_id: 'toolu-pin', task_type: 'local_agent', subagent_type: 'Explore', description: 'pinned job',
  });
  turn.emit({
    type: 'system', subtype: 'task_started', task_id: 'agent-2', tool_use_id: 'toolu-unpin', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'unpinned job',
  });
  turn.emit({
    type: 'system', subtype: 'task_progress', task_id: 'agent-2', tool_use_id: 'toolu-unpin', subagent_type: 'general-purpose', last_tool_name: 'Bash', usage: { total_tokens: 12345 },
  });
  // Membership republish flushes the throttled task_started/progress merges
  // into one immediate publish carrying the enriched fields.
  turn.emit(backgroundTasksMessage([
    { task_id: 'agent-1', task_type: 'local_agent', description: 'pinned job' },
    { task_id: 'agent-2', task_type: 'local_agent', description: 'unpinned job' },
    { task_id: 'bash-1', task_type: 'local_bash', description: 'dev server' },
  ]));
  turn.emit(resultMessage('spawned', 'native-1'));
  assert.equal(await pending, true);

  const publish = await waitFor(() => stub.calls.findLast(
    (call) => call.routePath === '/api/background-tasks'
      && call.body.tasks?.length === 3
      && call.body.tasks.some((task) => task.subagentType),
  ), { label: 'enriched task publish' });
  const byId = new Map(publish.body.tasks.map((task) => [task.taskId, task]));
  const pinned = byId.get('agent-1');
  assert.equal(pinned.model, 'haiku', 'the spawn block\'s explicit model wins');
  assert.equal(pinned.modelInherited, false);
  assert.equal(pinned.subagentType, 'Explore');
  const unpinned = byId.get('agent-2');
  assert.equal(unpinned.model, 'claude-sonnet-5', 'no pin falls back to the session model');
  assert.equal(unpinned.modelInherited, true);
  assert.equal(unpinned.subagentType, 'general-purpose');
  assert.equal(unpinned.totalTokens, 12345);
  assert.equal(unpinned.lastToolName, 'Bash');
  const bash = byId.get('bash-1');
  assert.equal(bash.model, null, 'bash tasks run no model of their own');
  assert.equal(bash.modelInherited, false);
  assert.equal(bash.subagentType, null);
  turn.endInput();
  await settled(runner);
});

test('a subagent\'s own frames supply its real model and its current tool call', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { content: [{ type: 'tool_use', id: 'toolu-opus', name: 'Agent', input: { model: 'opus', prompt: 'fix it' } }] },
  });
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'yaw fix' }]));
  turn.emit({ type: 'system', subtype: 'task_started', task_id: 'agent-1', tool_use_id: 'toolu-opus', task_type: 'local_agent', description: 'yaw fix' });
  // The subagent's frames: the API names the real model, and the tool_use
  // input carries the command (multi-line input is flattened to one line).
  turn.emit({
    type: 'assistant',
    parent_tool_use_id: 'toolu-opus',
    message: {
      model: 'claude-opus-5-5',
      content: [{ type: 'tool_use', id: 'toolu-ps', name: 'PowerShell', input: { command: 'cd C:\\Users\\dev\\repo\nGet-Content package.json' } }],
    },
  });
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'yaw fix' }]));
  turn.emit(resultMessage('spawned', 'native-1'));
  assert.equal(await pending, true);

  const publish = await waitFor(() => stub.calls.findLast(
    (call) => call.routePath === '/api/background-tasks' && call.body.tasks?.[0]?.lastToolCall,
  ), { label: 'publish carrying the tool call' });
  const task = publish.body.tasks[0];
  assert.equal(task.model, 'claude-opus-5-5', 'the observed API model beats the spawn alias');
  assert.equal(task.modelInherited, false);
  assert.equal(task.lastToolCall, 'Tool (PowerShell): cd C:\\Users\\dev\\repo Get-Content package.json');
  turn.endInput();
  await settled(runner);
});

test('subagent frames publish only on a change to a live background task, and prose clears the tool call', async (t) => {
  // A changed task publishes after a two-second throttle, on the fake clock.
  useFakeClock(t);
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });
  const publishes = () => stub.calls.filter((call) => call.routePath === '/api/background-tasks').length;

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  // A foreground subagent's frames: no live task owns the parent id, so
  // nothing publishes (there is no background set to update).
  turn.emit({
    type: 'assistant',
    parent_tool_use_id: 'toolu-foreground',
    message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] },
  });
  await waitFor(() => runner._getProcess()?.sawInit, { label: 'the turn is live' });
  await streamHandled(runner);
  await advance(t, 2_200, 100);
  assert.equal(publishes(), 0, 'foreground subagent frames never publish');

  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'bg job' }]));
  turn.emit({ type: 'system', subtype: 'task_started', task_id: 'agent-1', tool_use_id: 'toolu-bg', task_type: 'local_agent', description: 'bg job' });
  const frame = (content) => ({ type: 'assistant', parent_tool_use_id: 'toolu-bg', message: { model: 'claude-opus-5-5', content } });
  turn.emit(frame([{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } }]));
  await streamHandled(runner);
  const withCall = await advanceUntil(t, () => stub.calls.findLast(
    (call) => call.routePath === '/api/background-tasks' && call.body.tasks?.[0]?.lastToolCall,
  ), { label: 'tool call publish', stepMs: 100 });
  assert.equal(withCall.body.tasks[0].lastToolCall, 'Tool (Bash): npm test');
  const settledCount = publishes();
  // An identical frame (thinking only) changes nothing and publishes nothing.
  turn.emit(frame([{ type: 'thinking', thinking: 'hm' }]));
  await streamHandled(runner);
  await advance(t, 2_200, 100);
  assert.equal(publishes(), settledCount, 'an unchanged frame does not republish');
  // The subagent starts writing its answer: the stale command is cleared.
  turn.emit(frame([{ type: 'text', text: 'All tests pass.' }]));
  await streamHandled(runner);
  const cleared = await advanceUntil(t, () => {
    const last = stub.calls.findLast((call) => call.routePath === '/api/background-tasks');
    return last && publishes() > settledCount && last.body.tasks?.[0]?.lastToolCall === null ? last : null;
  }, { label: 'cleared tool call publish', stepMs: 100 });
  assert.equal(cleared.body.tasks[0].model, 'claude-opus-5-5');
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await pending, true);
  turn.endInput();
  await settled(runner);
});

test('an abort control interrupts the turn but keeps the process alive', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  let capturedAbort = null;
  const controlPoller = {
    start: ({ onAbortTurn }) => {
      capturedAbort = onAbortTurn;
      return {};
    },
    stop: () => {},
  };
  const runner = makeRunner({ stub, startImpl: () => turn, controlPoller });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit({
    type: 'stream_event',
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial answer' } },
  });
  await waitFor(() => capturedAbort, { label: 'abort control wired' });
  await capturedAbort();
  assert.equal(turn.interrupts, 1, 'abort maps to interrupt, not process death');
  turn.emit({ ...resultMessage('', 'native-1'), is_interrupt: true });
  assert.equal(await pending, true);
  const finalStream = stub.calls.filter((call) => call.routePath === '/api/stream').at(-1);
  assert.equal(finalStream.body.done, true);
  assert.equal(finalStream.body.text, 'partial answer');
  assert.ok(
    !stub.calls.find((call) => call.routePath === '/api/response'),
    'the abort control owns the queue row; no response is published',
  );
  assert.equal(turn.endInputCalls, 0, 'the process survives the interrupt');
  turn.endInput();
  await settled(runner);
});

test('a pending AskUserQuestion pins the process past the idle window', async () => {
  // The 2026-08-07 incident class: the user is typing an answer while nothing
  // streams; the process must not idle out under the pending question.
  const calls = [];
  let questionPolls = 0;
  const api = async (method, routePath, body) => {
    calls.push({ method, routePath, body });
    if (routePath === '/api/relay-question') return { question: { id: 'rq-1' } };
    if (routePath === '/api/relay-question/rq-1') {
      questionPolls += 1;
      return { question: { id: 'rq-1', status: questionPolls >= 10 ? 'answered' : 'pending', answer: 'option A' } };
    }
    return { ok: true };
  };
  let capturedCanUseTool = null;
  const turn = scriptedTurn();
  const runner = createClaudeSessionRunner({
    api,
    sdkSessionId: 'conv-1',
    cwd: osModule.tmpdir(),
    relocateTranscriptImpl: noopRelocate,
    startClaudeSessionImpl: (params) => {
      capturedCanUseTool = params.canUseTool;
      return turn;
    },
    idleShutdownMs: 20,
    lifecyclePollMs: 5,
    askUserBridgeOptions: { questionPollMs: 10 },
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  await waitFor(() => capturedCanUseTool, { label: 'canUseTool wired' });
  const decision = await capturedCanUseTool('AskUserQuestion', {
    questions: [{ question: 'Proceed?', options: [{ label: 'option A' }, { label: 'option B' }] }],
  }, {});
  assert.equal(decision.behavior, 'allow');
  assert.equal(turn.endInputCalls, 0, 'the process must still be alive when the answer arrives');
  assert.ok(questionPolls >= 10, 'the question stayed pending well past the idle window');
  turn.emit(resultMessage('acted on option A', 'native-1'));
  assert.equal(await pending, true);
  const response = calls.find((call) => call.routePath === '/api/response');
  assert.equal(response.body.text, 'acted on option A');
  turn.endInput();
  await settled(runner);
});

test('an orphan-task replay on resume never creates a continuation turn', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn({ echoPushes: true });
  const runner = makeRunner({ stub, startImpl: () => turn });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage, claudeNativeSessionId: 'native-1' } });
  // The resumed CLI replays the orphaned-task bookkeeping turn first: the
  // notification, its replayed user message, and a zero-work result.
  turn.emit(initMessage('native-1'));
  turn.emit(taskNotificationMessage('orphan-1', 'stopped'));
  turn.emit(userReplay('<task-notification>orphan-1 stopped</task-notification>'));
  turn.emit(phantomResultMessage('native-1'));
  // Then the real delivered turn runs.
  turn.emit(assistantText('real answer'));
  turn.emit(resultMessage('real answer', 'native-1'));
  assert.equal(await pending, true);
  assert.ok(
    !stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    'bookkeeping replays must not become relay turns',
  );
  const response = stub.calls.find((call) => call.routePath === '/api/response');
  assert.equal(response.body.messageId, 'q-1');
  assert.equal(response.body.text, 'real answer');
  // The orphan notification still surfaces, attached to the delivered turn.
  const activity = stub.calls.find((call) => call.routePath === '/api/activity' && /orphan-1/.test(call.body.text || ''));
  assert.equal(activity.body.messageId, 'q-1');
  turn.endInput();
  await settled(runner);
});

test('a mode-append change recycles an idle process but spares one holding tasks', async () => {
  const stub = makeApiStub();
  const spawns = [];
  const turns = [];
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      spawns.push(params);
      const turn = scriptedTurn({ echoPushes: true });
      turns.push(turn);
      return turn;
    },
  });

  // Turn 1 (agent), no background tasks left behind.
  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(resultMessage('one', 'native-1'));
  assert.equal(await first, true);

  // Autopilot needs a different system prompt append → fresh process.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', relayMode: 'autopilot' } });
  await waitFor(() => turns.length === 2, { label: 'recycled spawn' });
  assert.equal(turns[0].endInputCalls >= 1, true, 'idle process released for the mode change');
  turns[1].emit(initMessage('native-1'));
  turns[1].emit(resultMessage('two', 'native-1'));
  assert.equal(await second, true);
  assert.equal(spawns[1].relayMode, 'autopilot');

  // Leave a live task, switch mode again: the process must survive.
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', relayMode: 'autopilot' } });
  await waitFor(() => turns[1].pushed.length === 2, { label: 'third push' });
  turns[1].emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'suite' }]));
  turns[1].emit(resultMessage('three', 'native-1'));
  assert.equal(await third, true);
  const fourth = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-4', relayMode: 'agent' } });
  await waitFor(() => turns[1].pushed.length === 3, { label: 'fourth push on same process' });
  turns[1].emit(resultMessage('four', 'native-1'));
  assert.equal(await fourth, true);
  assert.equal(spawns.length, 2, 'a task-holding process is never recycled for a mode change');
  turns[1].endInput();
  await settled(runner);
});

// Agent → plan → plan on one live process; `answer` is what the fake SDK's
// setPermissionMode resolves to. Returns the modes it was asked for.
async function permissionModeCalls(answer) {
  const stub = makeApiStub();
  const asked = [];
  const turn = scriptedTurn({ echoPushes: true });
  turn.setPermissionMode = async (mode) => {
    asked.push(mode);
    return answer;
  };
  const runner = makeRunner({ stub, startImpl: () => turn });
  const modes = ['agent', 'plan', 'plan'];
  for (let i = 0; i < modes.length; i += 1) {
    const pending = runner.handlePendingPayload({ message: { ...baseMessage, id: `q-${i + 1}`, relayMode: modes[i] } });
    await waitFor(() => turn.pushed.length === i + 1, { label: `push ${i + 1}` });
    if (i === 0) turn.emit(initMessage('native-1'));
    turn.emit(resultMessage(`turn ${i + 1}`, 'native-1'));
    assert.equal(await pending, true);
  }
  turn.endInput();
  await settled(runner);
  return asked;
}

test('the mode setPermissionMode answers is the one recorded: another mode is asked for again', async () => {
  // The SDK applied `default`, not `plan`: the next plan turn asks again.
  assert.deepEqual(await permissionModeCalls({ mode: 'default' }), ['plan', 'plan']);
});

test('a setPermissionMode without an answer records the mode asked for', async () => {
  assert.deepEqual(await permissionModeCalls(undefined), ['plan']);
});

test('the first import delivery to a process spawned without the import hold gets a fresh one, tasks or not', async () => {
  const stub = makeApiStub();
  const spawns = [];
  const turns = [];
  const logged = [];
  const runner = makeRunner({
    stub,
    dbg: (...parts) => logged.push(parts.join(' ')),
    startImpl: (params) => {
      spawns.push(params);
      const turn = scriptedTurn({ echoPushes: true });
      turns.push(turn);
      return turn;
    },
  });

  // A plain turn that leaves a background task running.
  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'dev server' }]));
  turns[0].emit(resultMessage('one', 'native-1'));
  assert.equal(await first, true);
  assert.equal(spawns[0].readOnlyImport(), false);

  // The import's first delivery: the old CLI is released, task and all.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', readOnlyImport: true } });
  await waitFor(() => turns.length === 2, { label: 'import spawn' });
  assert.ok(turns[0].endInputCalls >= 1, 'the process spawned without the hold is released');
  assert.equal(spawns[1].readOnlyImport(), true, 'the fresh CLI is spawned as an import');
  assert.ok(logged.some((line) => /releasing claude session process import \(background tasks: 1\)/.test(line)), logged.join('\n'));
  turns[1].emit(initMessage('native-1'));
  turns[1].emit(resultMessage('two', 'native-1'));
  assert.equal(await second, true);

  // Later import deliveries keep that process.
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', readOnlyImport: true } });
  await waitFor(() => turns[1].pushed.length === 2, { label: 'third push on the import process' });
  turns[1].emit(resultMessage('three', 'native-1'));
  assert.equal(await third, true);
  assert.equal(spawns.length, 2, 'one re-spawn, on the first import delivery only');
  turns[1].endInput();
  await settled(runner);
});

test('a failed continuation registration discards the turn without failing the process', async () => {
  const stub = makeApiStub({ failRoutes: new Set(['/api/continuation-turn']) });
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'suite' }]));
  turn.emit(resultMessage('started', 'native-1'));
  assert.equal(await pending, true);

  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('bash-1'));
  turn.emit(userReplay('<task-notification>bash-1 completed</task-notification>'));
  turn.emit(assistantText('finished'));
  turn.emit(resultMessage('finished', 'native-1'));
  await waitFor(
    () => stub.calls.filter((call) => call.routePath === '/api/continuation-turn').length >= 3,
    { label: 'registration retries' },
  );
  await tick(30);
  const responses = stub.calls.filter((call) => call.routePath === '/api/response');
  assert.equal(responses.length, 1, 'the discarded continuation publishes nothing');
  assert.equal(turn.endInputCalls, 0, 'the process itself survives');
  turn.endInput();
  await settled(runner);
});

// ---------------------------------------------------------------------------
// Persistent-process hardening (2026-08-16 review)

test('a discarded continuation releases the active slot when its turn ends', async () => {
  const stub = makeApiStub({ failRoutes: new Set(['/api/continuation-turn']) });
  const turn = scriptedTurn({ echoPushes: true });
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'watch' }]));
  turn.emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);

  // The CLI opens a continuation on its own; every registration attempt fails.
  turn.emit(taskNotificationMessage('bash-1'));
  turn.emit(userReplay('<task-notification>bash-1 completed</task-notification>'));
  turn.emit(assistantText('continuation prose'));
  await waitFor(() => runner._getProcess()?.activeCtx?.discarded, { label: 'context discarded' });

  // Its top-level result must release the active slot — before the fix the
  // dead context stayed active and every later turn wedged on it.
  turn.emit(resultMessage('continuation prose', 'native-1'));
  await waitFor(() => runner._getProcess()?.activeCtx === null, { label: 'active slot released' });

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'follow-up' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(assistantText('follow-up answer'));
  turn.emit(resultMessage('follow-up answer', 'native-1'));
  assert.equal(await second, true);
  const followUp = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(followUp.body.text, 'follow-up answer');
  turn.endInput();
  await settled(runner);
});

test('between-turn subagent chatter never opens a continuation turn', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'agent', description: 'background research' }]));
  turn.emit(resultMessage('spawned a background agent', 'native-1'));
  assert.equal(await first, true);

  // The background agent streams between turns (parented frames) and a stray
  // top-level tool_result lands. None of it follows a self-opened boundary,
  // so none of it may open a continuation: no top-level result would ever
  // close that context and the process could never idle out.
  turn.emit({ type: 'assistant', parent_tool_use_id: 'tool-1', message: { content: [{ type: 'text', text: 'subagent prose' }] } });
  turn.emit({ type: 'stream_event', parent_tool_use_id: 'tool-1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } } });
  turn.emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'done' }] } });
  await tick(50);
  assert.ok(
    !stub.calls.find((call) => call.routePath === '/api/continuation-turn'),
    'between-turn chatter must not register a continuation',
  );
  assert.equal(runner._getProcess().activeCtx, null);
  turn.endInput();
  await settled(runner);
});

test('a push-race respawn closes the old process and keeps the task panel intact', async () => {
  const stub = makeApiStub();
  const turns = [];
  const runner = makeRunner({
    stub,
    startImpl: () => {
      const turn = scriptedTurn({ echoPushes: true });
      if (turns.length === 0) {
        // The first process's stream dies between the liveness check and the
        // second push: pushUserMessage throws without the runner having seen
        // the stream end yet.
        const originalPush = turn.pushUserMessage;
        let pushes = 0;
        turn.pushUserMessage = (content) => {
          pushes += 1;
          if (pushes >= 2) throw new Error('user message stream already ended');
          originalPush(content);
        };
      }
      turns.push(turn);
      return turn;
    },
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'dev server' }]));
  turns[0].emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'second' } });
  await waitFor(() => turns.length === 2, { label: 'respawn after push race' });
  assert.equal(turns[0].closed, true, 'the superseded process must be torn down');
  turns[1].emit(initMessage('native-1'));
  turns[1].emit(assistantText('second answer'));
  turns[1].emit(resultMessage('second answer', 'native-1'));
  assert.equal(await second, true);

  // The old process died holding bash-1; its cleanup must not blank the panel
  // now owned by the replacement process.
  const emptyPanelPost = stub.calls.find(
    (call) => call.routePath === '/api/background-tasks' && Array.isArray(call.body.tasks) && call.body.tasks.length === 0,
  );
  assert.ok(!emptyPanelPost, 'a superseded process must not clear the replacement\'s task panel');
  turns[1].endInput();
  await settled(runner);
});

test('an AskUserQuestion between turns attaches to a fresh continuation turn instead of being denied', async () => {
  const calls = [];
  const api = async (method, routePath, body) => {
    calls.push({ method, routePath, body });
    if (routePath === '/api/continuation-turn') return { messageId: 'cont-1' };
    if (routePath === '/api/relay-question') return { question: { id: 'rq-1' } };
    if (routePath === '/api/relay-question/rq-1') {
      return { question: { id: 'rq-1', status: 'answered', answer: 'option A' } };
    }
    return { ok: true };
  };
  let capturedCanUseTool = null;
  const turn = scriptedTurn();
  const runner = createClaudeSessionRunner({
    api,
    sdkSessionId: 'conv-1',
    cwd: osModule.tmpdir(),
    relocateTranscriptImpl: noopRelocate,
    startClaudeSessionImpl: (params) => {
      capturedCanUseTool = params.canUseTool;
      return turn;
    },
    continuationRetryDelayMs: 10,
    askUserBridgeOptions: { questionPollMs: 10 },
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'agent', description: 'background agent' }]));
  turn.emit(resultMessage('spawned', 'native-1'));
  assert.equal(await first, true);

  // Between turns, the background agent asks a question. Before the fix the
  // bridge posted queueId undefined, the route 409ed, and the question was
  // silently denied.
  const decision = await capturedCanUseTool('AskUserQuestion', {
    questions: [{ question: 'Proceed?', options: [{ label: 'option A' }, { label: 'option B' }] }],
  }, {});
  assert.equal(decision.behavior, 'allow');
  assert.equal(decision.updatedInput.answers['Proceed?'], 'option A');
  const questionPost = calls.find((call) => call.routePath === '/api/relay-question');
  assert.equal(questionPost.body.queueId, 'cont-1', 'the question must ride the registered continuation turn');

  // The flow's eventual result closes the continuation like any other.
  turn.emit(resultMessage('acted on option A', 'native-1'));
  await waitFor(
    () => calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  turn.endInput();
  await settled(runner);
});

test('a person-only safety ask between turns gets its card on a fresh continuation turn', async () => {
  const calls = [];
  const api = async (method, routePath, body) => {
    calls.push({ method, routePath, body });
    if (routePath === '/api/continuation-turn') return { messageId: 'cont-1' };
    if (routePath === '/api/relay-question') return { question: { id: 'rq-1' } };
    if (routePath === '/api/relay-question/rq-1') {
      return { question: { id: 'rq-1', status: 'answered', answer: 'Allow once' } };
    }
    return { ok: true };
  };
  let capturedCanUseTool = null;
  const turn = scriptedTurn();
  const runner = createClaudeSessionRunner({
    api,
    sdkSessionId: 'conv-1',
    cwd: osModule.tmpdir(),
    relocateTranscriptImpl: noopRelocate,
    startClaudeSessionImpl: (params) => {
      capturedCanUseTool = params.canUseTool;
      return turn;
    },
    continuationRetryDelayMs: 10,
    askUserBridgeOptions: { questionPollMs: 10 },
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'agent', description: 'background agent' }]));
  turn.emit(resultMessage('spawned', 'native-1'));
  assert.equal(await first, true);

  const input = { command: 'rm -rf /srv/sample-app/work' };
  const decision = await capturedCanUseTool('Bash', input, {
    decisionReason: 'Dangerous rm operation on working directory or its ancestor: /srv/sample-app/work',
    decisionReasonType: 'safetyCheck',
    suppressAlwaysAllowRule: true,
    toolUseID: 'toolu_sample_1',
  });
  assert.deepEqual(decision, { behavior: 'allow', updatedInput: input });
  const questionPost = calls.find((call) => call.routePath === '/api/relay-question');
  assert.equal(questionPost.body.queueId, 'cont-1', 'the card must ride the registered continuation turn');
  assert.equal(questionPost.body.context.source, 'ClaudeSafetyCheck');
  assert.deepEqual(questionPost.body.choices, ['Allow once', 'Deny']);
  assert.equal(questionPost.body.allowFreeform, false);

  turn.emit(resultMessage('removed', 'native-1'));
  await waitFor(
    () => calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  turn.endInput();
  await settled(runner);
});

test('a sensitive-file edit ask between turns gets its card on a fresh continuation turn', async () => {
  const calls = [];
  const api = async (method, routePath, body) => {
    calls.push({ method, routePath, body });
    if (routePath === '/api/continuation-turn') return { messageId: 'cont-1' };
    if (routePath === '/api/relay-question') return { question: { id: 'rq-1' } };
    if (routePath === '/api/relay-question/rq-1') {
      return { question: { id: 'rq-1', status: 'answered', answer: 'Allow once' } };
    }
    return { ok: true };
  };
  let capturedCanUseTool = null;
  const turn = scriptedTurn();
  const runner = createClaudeSessionRunner({
    api,
    sdkSessionId: 'conv-1',
    cwd: osModule.tmpdir(),
    relocateTranscriptImpl: noopRelocate,
    startClaudeSessionImpl: (params) => {
      capturedCanUseTool = params.canUseTool;
      return turn;
    },
    continuationRetryDelayMs: 10,
    askUserBridgeOptions: { questionPollMs: 10 },
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'agent', description: 'background agent' }]));
  turn.emit(resultMessage('spawned', 'native-1'));
  assert.equal(await first, true);

  const input = { file_path: '/srv/sample-app/work/.bashrc', content: 'alias ll="ls -l"' };
  const decision = await capturedCanUseTool('Write', input, {
    blockedPath: '/srv/sample-app/work/.bashrc',
    decisionReason: 'Claude requested permissions to edit /srv/sample-app/work/.bashrc which is a sensitive file.',
    decisionReasonType: 'safetyCheck',
    toolUseID: 'toolu_sample_1',
  });
  assert.deepEqual(decision, { behavior: 'allow', updatedInput: input });
  const continuationPost = calls.find((call) => call.routePath === '/api/continuation-turn');
  assert.ok(continuationPost, 'a continuation turn is registered before the card');
  const questionPost = calls.find((call) => call.routePath === '/api/relay-question');
  assert.equal(questionPost.body.queueId, 'cont-1', 'the card must ride the registered continuation turn');
  assert.equal(questionPost.body.context.source, 'ClaudeSafetyCheck');
  assert.equal(questionPost.body.context.kind, 'sensitive-file');
  assert.deepEqual(questionPost.body.choices, ['Allow once', 'Deny']);

  turn.emit(resultMessage('removed', 'native-1'));
  await waitFor(
    () => calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  turn.endInput();
  await settled(runner);
});

// Plan §10 C 28: the sensitive-file card shows in every relay mode, plan
// included; no mode auto-allows it.
for (const relayMode of ['plan', 'ask', 'agent', 'autopilot']) {
  test(`a sensitive-file safety check in ${relayMode} mode gets the person-only Safety check card`, async () => {
    const stub = makeApiStub({
      routeResponses: {
        '/api/relay-question': { question: { id: 'rq-1' } },
        '/api/relay-question/rq-1': { question: { id: 'rq-1', status: 'answered', answer: 'Allow once' } },
      },
    });
    let captured = null;
    const turn = scriptedTurn();
    const runner = makeRunner({
      stub,
      startImpl: (params) => {
        captured = params;
        return turn;
      },
      askUserBridgeOptions: { questionPollMs: 10 },
    });
    const pending = runner.handlePendingPayload({ message: { ...baseMessage, relayMode } });
    turn.emit(initMessage('native-1'));
    await waitFor(() => captured?.canUseTool, { label: 'canUseTool wired' });
    assert.equal(captured.relayMode, relayMode);

    const input = { file_path: '/srv/sample-app/work/.bashrc', content: 'alias ll="ls -l"' };
    const decision = await captured.canUseTool('Write', input, {
      suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
      blockedPath: '/srv/sample-app/work/.bashrc',
      decisionReason: 'Claude requested permissions to edit /srv/sample-app/work/.bashrc which is a sensitive file.',
      decisionReasonType: 'safetyCheck',
      toolUseID: 'toolu_sample_1',
      signal: new AbortController().signal,
    });
    assert.deepEqual(decision, { behavior: 'allow', updatedInput: input });
    const questionPost = stub.calls.find((call) => call.routePath === '/api/relay-question');
    assert.ok(questionPost, 'the card is posted');
    assert.equal(questionPost.body.context.source, 'ClaudeSafetyCheck');
    assert.equal(questionPost.body.context.kind, 'sensitive-file');
    assert.equal(questionPost.body.context.personOnly, true);
    assert.equal(questionPost.body.context.header, 'Safety check');
    assert.equal(questionPost.body.context.relayMode, relayMode);
    assert.equal(questionPost.body.mode, relayMode);
    assert.deepEqual(questionPost.body.choices, ['Allow once', 'Deny']);
    assert.equal(questionPost.body.allowFreeform, false);
    assert.match(questionPost.body.prompt, /File: \/srv\/sample-app\/work\/\.bashrc\n\nChange, 1 line:\n│ alias ll="ls -l"/);

    turn.emit(resultMessage('done', 'native-1'));
    await pending;
    turn.endInput();
    await settled(runner);
  });
}

test('a session-scoped refusal fallback is recorded truthfully and the pinned model is repinned next turn', async () => {
  // Live incident (conv 3366b9d3): a security-audit session pinned to
  // claude-fable-5[1m] tripped Fable's safeguards; the CLI switched the whole
  // session to Opus 4.8 (system/model_refusal_fallback, scope "session") and
  // every later turn silently ran — and was partly mis-recorded as — the
  // wrong model until a process respawn reset it.
  const stub = makeApiStub();
  const turn = scriptedTurn({ echoPushes: true });
  const setModelCalls = [];
  turn.setModel = async (model) => { setModelCalls.push(model); };
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pinned = { ...baseMessage, model: 'claude-fable-5[1m]' };
  const first = runner.handlePendingPayload({ message: pinned });
  turn.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5' });
  // Mid-turn, the API refuses on Fable and the CLI retries on the fallback.
  turn.emit({
    type: 'system',
    subtype: 'model_refusal_fallback',
    direction: 'retry',
    scope: 'session',
    trigger: 'refusal',
    originalModel: 'claude-fable-5',
    fallbackModel: 'claude-opus-4-8',
    content: 'Safeguards flagged this message. Switched to Opus 4.8.',
  });
  turn.emit(assistantText('answer from the fallback model'));
  turn.emit(resultMessage('answer from the fallback model', 'native-1'));
  assert.equal(await first, true);

  const firstResponse = stub.calls.find((call) => call.routePath === '/api/response');
  assert.equal(
    firstResponse.body.model,
    'claude-opus-4-8',
    'the fallback turn must be attributed to the model that actually ran',
  );
  const notice = stub.calls.find(
    (call) => call.routePath === '/api/activity' && /Switched to Opus 4.8/.test(call.body.text || ''),
  );
  assert.ok(notice, 'the model switch must be visible to the user');

  // The next delivered turn re-asserts the pinned model even though the
  // relay-side request never changed.
  const second = runner.handlePendingPayload({ message: { ...pinned, id: 'q-2', text: 'next question' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  assert.deepEqual(setModelCalls, ['claude-fable-5[1m]'], 'the drifted session must be repinned');
  turn.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5' });
  turn.emit(resultMessage('back on the pinned model', 'native-1'));
  assert.equal(await second, true);
  const secondResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(secondResponse.body.model, 'claude-fable-5');
  // The repin is one-shot: a third turn with no new fallback stays quiet.
  const third = runner.handlePendingPayload({ message: { ...pinned, id: 'q-3', text: 'third' } });
  await waitFor(() => turn.pushed.length === 3, { label: 'third push' });
  assert.equal(setModelCalls.length, 1, 'no redundant setModel once repinned');
  turn.emit(resultMessage('third answer', 'native-1'));
  assert.equal(await third, true);
  turn.endInput();
  await settled(runner);
});

test('an auto composer keeps the CLI\'s refusal fallback instead of repinning', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn({ echoPushes: true });
  const setModelCalls = [];
  turn.setModel = async (model) => { setModelCalls.push(model); };
  const runner = makeRunner({ stub, startImpl: () => turn, defaultModel: '' });

  const first = runner.handlePendingPayload({ message: { ...baseMessage, model: 'auto' } });
  turn.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5' });
  turn.emit({
    type: 'system',
    subtype: 'model_refusal_fallback',
    direction: 'retry',
    scope: 'session',
    originalModel: 'claude-fable-5',
    fallbackModel: 'claude-opus-4-8',
    content: 'Safeguards flagged this message. Switched to Opus 4.8.',
  });
  turn.emit(resultMessage('fallback answer', 'native-1'));
  assert.equal(await first, true);

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', model: 'auto', text: 'again' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  assert.deepEqual(setModelCalls, [], 'auto means the CLI owns the model; no repin');
  turn.emit(resultMessage('still on the fallback', 'native-1'));
  assert.equal(await second, true);
  const secondResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(secondResponse.body.model, 'claude-opus-4-8', 'attribution follows what actually runs');
  turn.endInput();
  await settled(runner);
});

// ---------------------------------------------------------------------------
// Workflow progress poller

function makeWorkflowSessionDir(t, runId) {
  const sessionDir = fsSync.mkdtempSync(nodePathModule.join(osModule.tmpdir(), 'wf-session-'));
  t.after(() => fsSync.rmSync(sessionDir, { recursive: true, force: true }));
  const runDir = nodePathModule.join(sessionDir, 'subagents', 'workflows', runId);
  fsSync.mkdirSync(runDir, { recursive: true });
  return { sessionDir, runDir };
}

function digestPublishes(stub) {
  return stub.calls.filter(
    (call) => call.routePath === '/api/background-tasks'
      && call.body.tasks?.some((task) => task.workflowProgress),
  );
}

test('a live workflow task publishes a journal digest, and only on change', async (t) => {
  const { sessionDir, runDir } = makeWorkflowSessionDir(t, 'wf_live-1');
  fsSync.writeFileSync(
    nodePathModule.join(runDir, 'journal.jsonl'),
    '{"type":"started","key":"v2:a","agentId":"agent-a"}\n'
    + '{"type":"started","key":"v2:b","agentId":"agent-b"}\n',
  );
  // agent-a has a transcript whose first line carries the prompt (the live
  // label); agent-b has none yet, so its label falls back.
  fsSync.writeFileSync(
    nodePathModule.join(runDir, 'agent-agent-a.jsonl'),
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Review the logic of shared/model-id.mjs' }, agentId: 'agent-a' })}\n`,
  );

  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    workflowPollMs: 20,
    resolveWorkflowSessionDirImpl: () => sessionDir,
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'wf-task-1', task_type: 'local_workflow', description: 'ultracode run' }]));
  turn.emit(resultMessage('workflow dispatched', 'native-1'));
  assert.equal(await pending, true);

  const withDigest = await waitFor(
    () => digestPublishes(stub)[0],
    { label: 'live digest publish' },
  );
  const digest = withDigest.body.tasks[0].workflowProgress;
  assert.equal(digest.status, 'running');
  assert.equal(digest.runId, 'wf_live-1');
  assert.deepEqual(digest.agents.map((agent) => [agent.label, agent.state]), [
    ['Review the logic of shared/model-id.mjs', 'running'],
    ['agent 2', 'running'],
  ]);

  // Nothing on disk changed: several poll intervals must add no publish.
  const before = digestPublishes(stub).length;
  await tick(150);
  assert.equal(digestPublishes(stub).length, before, 'an unchanged digest must not republish');

  // The journal grows → the digest changes → exactly the changed tree ships.
  fsSync.appendFileSync(
    nodePathModule.join(runDir, 'journal.jsonl'),
    '{"type":"result","key":"v2:a","agentId":"agent-a","result":{"ok":true}}\n',
  );
  await waitFor(() => {
    const latest = digestPublishes(stub).at(-1);
    return latest?.body.tasks[0].workflowProgress.agents?.[0]?.state === 'done';
  }, { label: 'done-state republish' });

  turn.endInput();
  await settled(runner);
});

test('the settle notification publishes the completed run record and the poller stops', async (t) => {
  const { sessionDir, runDir } = makeWorkflowSessionDir(t, 'wf_live-2');
  fsSync.writeFileSync(
    nodePathModule.join(runDir, 'journal.jsonl'),
    '{"type":"started","key":"v2:a","agentId":"agent-a"}\n',
  );

  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    workflowPollMs: 20,
    resolveWorkflowSessionDirImpl: () => sessionDir,
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'wf-task-2', task_type: 'local_workflow', description: 'ultracode run' }]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await pending, true);
  await waitFor(() => digestPublishes(stub).length >= 1, { label: 'live digest publish' });

  // Completion: the CLI writes the run record (the only live→record switch
  // point) and then notifies. The final read must ship the completed tree —
  // with the previews stripped — before the row clears.
  fsSync.mkdirSync(nodePathModule.join(sessionDir, 'workflows'), { recursive: true });
  fsSync.writeFileSync(
    nodePathModule.join(sessionDir, 'workflows', 'wf_live-2.json'),
    JSON.stringify({
      runId: 'wf_live-2',
      taskId: 'wf-task-2',
      status: 'completed',
      workflowName: 'demo-run',
      agentCount: 1,
      totalTokens: 4242,
      phases: [{ title: 'Review' }],
      logs: ['1 finding verified'],
      workflowProgress: [
        { type: 'workflow_phase', index: 1, title: 'Review' },
        {
          type: 'workflow_agent',
          index: 1,
          label: 'review:logic',
          phaseIndex: 1,
          phaseTitle: 'Review',
          model: 'claude-sonnet-5',
          state: 'done',
          attempt: 1,
          lastToolName: 'StructuredOutput',
          tokens: 4242,
          toolCalls: 3,
          durationMs: 1000,
          startedAt: 123,
          promptPreview: 'PREVIEW-MUST-NOT-SHIP',
          resultPreview: 'PREVIEW-MUST-NOT-SHIP',
        },
      ],
    }),
  );
  turn.emit(taskNotificationMessage('wf-task-2'));
  const finalPublish = await waitFor(() => {
    const latest = digestPublishes(stub).at(-1);
    return latest?.body.tasks[0].workflowProgress.status === 'completed' ? latest : null;
  }, { label: 'final record digest' });
  const finalDigest = finalPublish.body.tasks[0].workflowProgress;
  assert.equal(finalDigest.workflowName, 'demo-run');
  assert.equal(finalDigest.totalTokens, 4242);
  assert.deepEqual(finalDigest.phases, [{ index: 1, title: 'Review' }]);
  assert.equal(finalDigest.agents[0].label, 'review:logic');
  assert.ok(!JSON.stringify(finalDigest).includes('PREVIEW-MUST-NOT-SHIP'), 'previews must be stripped');

  // The task leaves the live set: the poller must stop and its state prune.
  turn.emit(backgroundTasksMessage([]));
  await waitFor(() => runner._getProcess()?.workflowPollTimer === null, { label: 'poller stopped' });
  assert.equal(runner._getProcess().workflowStates.size, 0, 'settled workflow state must not linger');

  turn.endInput();
  await settled(runner);
});

test('a workflow task with nothing on disk polls silently and settles clean', async (t) => {
  const missingDir = nodePathModule.join(osModule.tmpdir(), `wf-missing-${process.pid}-${Date.now()}`);
  t.after(() => fsSync.rmSync(missingDir, { recursive: true, force: true }));

  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    workflowPollMs: 10,
    resolveWorkflowSessionDirImpl: () => missingDir,
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'wf-task-3', task_type: 'local_workflow', description: 'authoring' }]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await pending, true);

  // Many poll intervals against a session dir that does not exist: no digest,
  // no error, the row keeps publishing bare.
  await tick(100);
  assert.equal(digestPublishes(stub).length, 0, 'nothing to digest means nothing attached');
  assert.ok(runner._getProcess().workflowPollTimer, 'the poller keeps waiting for the dir to appear');

  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('wf-task-3'));
  await waitFor(() => runner._getProcess()?.workflowPollTimer === null, { label: 'poller stopped' });
  turn.endInput();
  await settled(runner);
});

// ---------------------------------------------------------------------------
// Settled-workflow digests on the summarizing response (`workflowRuns`)

function workflowRunRecordJson(runId, taskId, overrides = {}) {
  return JSON.stringify({
    runId,
    taskId,
    status: 'completed',
    workflowName: 'demo-run',
    agentCount: 1,
    totalTokens: 4242,
    durationMs: 927637,
    phases: [{ title: 'Review' }],
    logs: ['1 finding verified'],
    workflowProgress: [
      { type: 'workflow_phase', index: 1, title: 'Review' },
      { type: 'workflow_agent', index: 1, label: 'review:logic', phaseIndex: 1, phaseTitle: 'Review', state: 'done', tokens: 4242 },
    ],
    ...overrides,
  });
}

test('a settled workflow rides the NEXT response as workflowRuns, exactly once', async (t) => {
  const { sessionDir, runDir } = makeWorkflowSessionDir(t, 'wf_card-1');
  fsSync.writeFileSync(
    nodePathModule.join(runDir, 'journal.jsonl'),
    '{"type":"started","key":"v2:a","agentId":"agent-a"}\n',
  );

  const stub = makeApiStub();
  const turn = scriptedTurn({ echoPushes: true });
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    workflowPollMs: 20,
    resolveWorkflowSessionDirImpl: () => sessionDir,
  });
  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'wf-card-task', task_type: 'local_workflow', description: 'ultracode run' }]));
  turn.emit(resultMessage('workflow dispatched', 'native-1'));
  assert.equal(await first, true);

  // The dispatching turn's own response carries no runs — nothing settled yet.
  const firstResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1');
  assert.equal('workflowRuns' in firstResponse.body, false, 'no workflowRuns before any settle');

  // Completion in the live SDK's order: the run record lands, the task row
  // drops (background_tasks_changed), THEN the notification arrives.
  fsSync.mkdirSync(nodePathModule.join(sessionDir, 'workflows'), { recursive: true });
  fsSync.writeFileSync(
    nodePathModule.join(sessionDir, 'workflows', 'wf_card-1.json'),
    workflowRunRecordJson('wf_card-1', 'wf-card-task'),
  );
  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('wf-card-task'));
  turn.emit(userReplay('<task-notification>wf-card-task completed</task-notification>'));
  turn.emit(assistantText('The workflow finished.'));
  turn.emit(resultMessage('The workflow finished.', 'native-1'));

  const contResponse = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  assert.ok(Array.isArray(contResponse.body.workflowRuns), 'the summarizing response carries workflowRuns');
  assert.equal(contResponse.body.workflowRuns.length, 1);
  const run = contResponse.body.workflowRuns[0];
  assert.equal(run.runId, 'wf_card-1');
  assert.equal(run.status, 'completed');
  assert.equal(run.workflowName, 'demo-run');
  assert.equal(run.durationMs, 927637, 'the record-level run duration rides the digest');
  assert.equal(run.agents[0].label, 'review:logic');

  // A later turn must not re-attach the already-delivered digest.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'status?' } });
  await tick(20);
  turn.emit(assistantText('nothing new'));
  turn.emit(resultMessage('nothing new', 'native-1'));
  assert.equal(await second, true);
  const secondResponse = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal('workflowRuns' in secondResponse.body, false, 'the buffer drains on attach');

  turn.endInput();
  await settled(runner);
});

test('a stopped workflow with no run record attaches its live digest with the notification status', async (t) => {
  const { sessionDir, runDir } = makeWorkflowSessionDir(t, 'wf_card-2');
  fsSync.writeFileSync(
    nodePathModule.join(runDir, 'journal.jsonl'),
    '{"type":"started","key":"v2:a","agentId":"agent-a"}\n',
  );

  const stub = makeApiStub();
  const turn = scriptedTurn({ echoPushes: true });
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    workflowPollMs: 20,
    resolveWorkflowSessionDirImpl: () => sessionDir,
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'wf-stop-task', task_type: 'local_workflow', description: 'ultracode run' }]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await pending, true);
  // The poller must have digested the journal before the settle, or there is
  // no live digest to fall back on.
  await waitFor(() => digestPublishes(stub).length >= 1, { label: 'live digest publish' });

  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('wf-stop-task', 'stopped'));
  turn.emit(userReplay('<task-notification>wf-stop-task stopped</task-notification>'));
  turn.emit(assistantText('The workflow was stopped.'));
  turn.emit(resultMessage('The workflow was stopped.', 'native-1'));

  const contResponse = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  assert.equal(contResponse.body.workflowRuns.length, 1);
  const run = contResponse.body.workflowRuns[0];
  assert.equal(run.runId, 'wf_card-2');
  assert.equal(run.status, 'stopped', "the notification's status replaces the stale 'running'");
  assert.equal(run.durationMs, null, 'the journal knows no run duration');

  turn.endInput();
  await settled(runner);
});

test('a run record that lands after the settle still upgrades the card at drain time', async (t) => {
  // Observed live (session 713eeda8): the task row dropped and the
  // notification fired a beat BEFORE the CLI flushed the run record, so the
  // persisted card froze on the journal snapshot — a done workflow showing a
  // "running" verify agent and no token/duration totals.
  const { sessionDir, runDir } = makeWorkflowSessionDir(t, 'wf_card-3');
  fsSync.writeFileSync(
    nodePathModule.join(runDir, 'journal.jsonl'),
    '{"type":"started","key":"v2:a","agentId":"agent-a"}\n',
  );

  const stub = makeApiStub();
  const turn = scriptedTurn({ echoPushes: true });
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    workflowPollMs: 20,
    resolveWorkflowSessionDirImpl: () => sessionDir,
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'wf-late-task', task_type: 'local_workflow', description: 'ultracode run' }]));
  turn.emit(resultMessage('dispatched', 'native-1'));
  assert.equal(await pending, true);
  await waitFor(() => digestPublishes(stub).length >= 1, { label: 'live digest publish' });

  // Both settle signals arrive with NO record on disk: the buffer holds the
  // stale journal snapshot (agent still 'running').
  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('wf-late-task'));

  // The record lands only now — after the settle, before the summarizing
  // response drains the buffer.
  fsSync.mkdirSync(nodePathModule.join(sessionDir, 'workflows'), { recursive: true });
  fsSync.writeFileSync(
    nodePathModule.join(sessionDir, 'workflows', 'wf_card-3.json'),
    workflowRunRecordJson('wf_card-3', 'wf-late-task'),
  );

  turn.emit(userReplay('<task-notification>wf-late-task completed</task-notification>'));
  turn.emit(assistantText('The workflow finished.'));
  turn.emit(resultMessage('The workflow finished.', 'native-1'));

  const contResponse = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  assert.equal(contResponse.body.workflowRuns.length, 1);
  const run = contResponse.body.workflowRuns[0];
  assert.equal(run.runId, 'wf_card-3');
  assert.equal(run.status, 'completed');
  assert.equal(run.workflowName, 'demo-run', 'the drain-time retry upgraded to the record digest');
  assert.equal(run.durationMs, 927637, 'record-level totals ride the upgraded digest');
  assert.ok(
    run.agents.every((agent) => agent.state !== 'running'),
    'no agent stays frozen in a running state on a finished card',
  );

  turn.endInput();
  await settled(runner);
});

test('the settled-workflow buffer caps at 5, dropping the oldest', async (t) => {
  const sessionDir = fsSync.mkdtempSync(nodePathModule.join(osModule.tmpdir(), 'wf-session-'));
  t.after(() => fsSync.rmSync(sessionDir, { recursive: true, force: true }));
  fsSync.mkdirSync(nodePathModule.join(sessionDir, 'workflows'), { recursive: true });
  const taskIds = Array.from({ length: 6 }, (_, i) => `wf-cap-${i + 1}`);
  for (const [i, taskId] of taskIds.entries()) {
    fsSync.writeFileSync(
      nodePathModule.join(sessionDir, 'workflows', `wf_cap-${i + 1}.json`),
      workflowRunRecordJson(`wf_cap-${i + 1}`, taskId),
    );
  }

  const stub = makeApiStub();
  const turn = scriptedTurn({ echoPushes: true });
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    workflowPollMs: 20,
    resolveWorkflowSessionDirImpl: () => sessionDir,
  });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage(taskIds.map((taskId) => ({
    task_id: taskId, task_type: 'local_workflow', description: `run ${taskId}`,
  }))));
  turn.emit(resultMessage('six workflows dispatched', 'native-1'));
  assert.equal(await pending, true);

  // All six leave the live set at once; the buffer holds only the last five.
  turn.emit(backgroundTasksMessage([]));
  turn.emit(userReplay('<task-notification>all settled</task-notification>'));
  turn.emit(assistantText('All workflows finished.'));
  turn.emit(resultMessage('All workflows finished.', 'native-1'));

  const contResponse = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  assert.equal(contResponse.body.workflowRuns.length, 5, 'capped at 5');
  assert.deepEqual(
    contResponse.body.workflowRuns.map((entry) => entry.runId),
    ['wf_cap-2', 'wf_cap-3', 'wf_cap-4', 'wf_cap-5', 'wf_cap-6'],
    'the oldest settled digest is the one dropped',
  );

  turn.endInput();
  await settled(runner);
});

test('the CLI-reported model backs the response when the composer says auto', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn, defaultModel: '' });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage, model: 'auto' } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('the answer', 'native-1'));
  assert.equal(await pending, true);
  const response = stub.calls.find((call) => call.routePath === '/api/response');
  assert.equal(response.body.model, 'claude-sonnet-5', 'the init model must back the response, not null');
  turn.endInput();
  await settled(runner);
});

test('thinking reaches the spawn and reconciles asymmetrically live', async () => {
  // Probe 2026-08-26 (docs/plans/claude-thinking-control.md): enabling
  // applies live (and must re-send the display, in that order — a session
  // spawned off has no display mode); disabling/reverting is silently
  // ignored by the CLI mid-session, so the runner must NOT pretend it
  // worked — no flag call, state untouched, next spawn honors it.
  const stub = makeApiStub();
  const capturedSpawns = [];
  const turn = scriptedTurn({ echoPushes: true });
  const calls = [];
  turn.applyFlagSettings = async (settings) => { calls.push(['flags', settings]); };
  turn.setMaxThinkingTokens = async (budget, display) => { calls.push(['display', budget, display]); };
  let delivered = { enabled: false, display: 'omitted' };
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      capturedSpawns.push(params);
      return turn;
    },
    getThinking: () => delivered,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('first', 'native-1'));
  assert.equal(await first, true);
  assert.equal(capturedSpawns[0].thinkingEnabled, false, 'spawn carries the pin');
  assert.equal(capturedSpawns[0].thinkingDisplay, 'omitted', 'spawn carries the display');
  assert.deepEqual(calls, [], 'spawn-time state needs no reconcile call');

  // Unchanged: no redundant control requests.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(resultMessage('second', 'native-1'));
  assert.equal(await second, true);
  assert.deepEqual(calls, []);

  // Enabling applies live: settings first, then the display re-sent even
  // though the delivered display did not change.
  delivered = { enabled: true, display: 'omitted' };
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3' } });
  await waitFor(() => turn.pushed.length === 3, { label: 'third push' });
  turn.emit(resultMessage('third', 'native-1'));
  assert.equal(await third, true);
  assert.deepEqual(calls, [
    ['flags', { alwaysThinkingEnabled: true }],
    ['display', null, 'omitted'],
  ]);

  // A display change alone applies live, both directions.
  delivered = { enabled: true, display: 'summarized' };
  const fourth = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-4' } });
  await waitFor(() => turn.pushed.length === 4, { label: 'fourth push' });
  turn.emit(resultMessage('fourth', 'native-1'));
  assert.equal(await fourth, true);
  assert.deepEqual(calls[2], ['display', null, 'summarized']);
  assert.equal(calls.length, 3);

  // Disabling mid-session: the CLI would silently ignore it, so the runner
  // must not call the flag layer or update its own state...
  delivered = { enabled: false, display: 'summarized' };
  const fifth = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-5' } });
  await waitFor(() => turn.pushed.length === 5, { label: 'fifth push' });
  turn.emit(resultMessage('fifth', 'native-1'));
  assert.equal(await fifth, true);
  assert.equal(calls.length, 3, 'disabling must not produce a control request');
  assert.equal(runner._getProcess().thinkingEnabled, true, 'state must reflect the CLI, not the request');

  // ...so a later re-enable is a live no-op (the CLI never left the state).
  delivered = { enabled: true, display: 'summarized' };
  const sixth = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-6' } });
  await waitFor(() => turn.pushed.length === 6, { label: 'sixth push' });
  turn.emit(resultMessage('sixth', 'native-1'));
  assert.equal(await sixth, true);
  assert.equal(calls.length, 3, 'the CLI is already thinking; nothing to send');

  turn.endInput();
  await settled(runner);
});

test('a legacy null thinking setting reads as the relay default, never as a disable', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn({ echoPushes: true });
  const calls = [];
  turn.applyFlagSettings = async (settings) => { calls.push(settings); };
  turn.setMaxThinkingTokens = async () => {};
  let delivered = { enabled: true, display: 'summarized' };
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    getThinking: () => delivered,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('first', 'native-1'));
  assert.equal(await first, true);

  // A row written before the relay took a position carries NULL, which the
  // shared parser resolves to the default (on) — it must NOT be read as a
  // disable, which would silently switch thinking off for old conversations.
  delivered = { enabled: null, display: 'summarized' };
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(resultMessage('second', 'native-1'));
  assert.equal(await second, true);
  assert.deepEqual(calls, [], 'already on: nothing to reconcile');
  assert.equal(runner._getProcess().thinkingEnabled, true, 'a legacy null stays on');

  turn.endInput();
  await settled(runner);
});

test('a disable the CLI ignored is honored by the next spawn, not lost', async () => {
  // The guarantee behind "applies when the CLI session next restarts": the
  // mid-session disable is deliberately never sent (the CLI would ignore it),
  // so the ONLY thing that makes the user's choice real is the next spawn
  // re-reading the delivered setting. Nothing tested that, which is what let
  // a bookkeeping field that no production code read look load-bearing.
  const stub = makeApiStub();
  const capturedSpawns = [];
  let turn = scriptedTurn({ echoPushes: true });
  const flagCalls = [];
  const wire = (t) => {
    t.applyFlagSettings = async (settings) => { flagCalls.push(settings); };
    t.setMaxThinkingTokens = async () => {};
    return t;
  };
  wire(turn);
  let delivered = { enabled: true, display: 'summarized' };
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      capturedSpawns.push(params);
      return turn;
    },
    getThinking: () => delivered,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('first', 'native-1'));
  assert.equal(await first, true);
  assert.equal(capturedSpawns[0].thinkingEnabled, true);

  // The user turns thinking off mid-session: silently ignored by the CLI, so
  // the runner sends nothing and keeps believing thinking is on.
  delivered = { enabled: false, display: 'summarized' };
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(resultMessage('second', 'native-1'));
  assert.equal(await second, true);
  assert.deepEqual(flagCalls, [], 'nothing is sent for a disable');
  assert.equal(runner._getProcess().thinkingEnabled, true);

  // Now force a respawn (a relay-mode change whose system-prompt append class
  // differs recycles the process when nothing lives in it). The replacement
  // must be born with the user's choice.
  const previousTurn = turn;
  turn = wire(scriptedTurn({ echoPushes: true }));
  const third = runner.handlePendingPayload({
    message: { ...baseMessage, id: 'q-3', relayMode: 'ask' },
  });
  await waitFor(() => capturedSpawns.length === 2, { label: 'respawn' });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('third', 'native-1'));
  assert.equal(await third, true);
  assert.equal(capturedSpawns[1].thinkingEnabled, false,
    'the ignored disable must reach the CLI at the next spawn');
  assert.equal(capturedSpawns[1].thinkingDisplay, 'summarized');

  previousTurn.endInput();
  turn.endInput();
  await settled(runner);
});

test('a settings re-init before the push still attributes the turn to the delivered message', async () => {
  // Live incident (conv dad758cd, 2026-09-25): a /model switch between turns
  // made adaptProcess call setModel, the CLI re-inited BEFORE the message was
  // pushed, the init read as "the CLI opened a turn of its own", and the whole
  // answer published on a continuation row while the delivered row sat
  // unattached with an empty live bubble until the session was killed.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });
  turn.setModel = async () => {
    // What the CLI does (probe, CLI 2.1.281): the control request answers
    // with a fresh init on the stream while adaptProcess is still awaiting
    // it — so the init is consumed before the push that follows.
    turn.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5-1' });
    await new Promise((resolve) => setTimeout(resolve, 20));
  };

  const first = runner.handlePendingPayload({ message: { ...baseMessage, model: 'claude-opus-5-5' } });
  turn.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-opus-5-5' });
  turn.emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'after the model switch', model: 'claude-fable-5-1' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(assistantText('answer on the new model'));
  turn.emit(resultMessage('answer on the new model', 'native-1'));
  // Bounded: on regression the delivered row never settles (its answer ran
  // on a continuation), which would otherwise hang the suite.
  assert.equal(await Promise.race([
    second,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error('delivered turn never settled — was it routed to a continuation?')), 5_000)),
  ]), true);

  const response = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.ok(response, 'the delivered message gets its own response');
  assert.equal(response.body.text, 'answer on the new model');
  assert.equal(response.body.model, 'claude-fable-5-1');
  assert.equal(
    stub.calls.filter((call) => call.routePath === '/api/continuation-turn').length,
    0,
    'no continuation row is opened for a settings re-init',
  );
  turn.endInput();
  await settled(runner);
});

/**
 * q-1 starts a background task and ends; the task settles between turns. The
 * returned turn's setModel runs `onSetModel` (the CLI's answer to the control
 * request) and then gives the stream consumer time to drain it, so every init
 * it emits is consumed before the push that follows.
 */
async function settledTaskBeforeModelSwitch({ onSetModel, settle = true }) {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });
  turn.setModel = async () => {
    onSetModel(turn);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  turn.applyFlagSettings = async () => {
    turn.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5-1' });
    await new Promise((resolve) => setTimeout(resolve, 20));
  };

  const first = runner.handlePendingPayload({ message: { ...baseMessage, model: 'claude-opus-5-5' } });
  turn.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-opus-5-5' });
  turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'e2e suite' }]));
  turn.emit(resultMessage('Started; I will be notified.', 'native-1'));
  assert.equal(await first, true);
  if (settle) {
    turn.emit(backgroundTasksMessage([]));
    turn.emit(taskNotificationMessage('bash-1'));
  }
  return { stub, turn, runner };
}

function boundedSettle(promise, label) {
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => realSetTimeout(() => reject(new Error(`${label} never settled`)), 5_000)),
  ]);
}

test('a continuation opening inside a settings change keeps its own answer', async () => {
  // Regression from the settings-re-init fix: a task settled between turns,
  // and the CLI answered the next delivery's setModel with its re-init AND
  // opened the continuation's turn before the push. Ignoring every bare init
  // while a settings change was in flight swallowed the continuation's
  // boundary, so its answer attached to the delivered row and the user's own
  // answer then published on a synthetic continuation row.
  const { stub, turn, runner } = await settledTaskBeforeModelSwitch({
    onSetModel: (t) => {
      t.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5-1' });
      t.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5-1' });
    },
  });

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'after the model switch', model: 'claude-fable-5-1' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(assistantText('continuation answer'));
  turn.emit(resultMessage('continuation answer', 'native-1'));
  // Whichever row it lands on, the first answer publishes before the CLI's
  // next turn starts (that turn is a model round-trip away).
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.text === 'continuation answer'),
    { label: 'first answer published' },
  );
  turn.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5-1' });
  turn.emit(assistantText('user answer'));
  turn.emit(resultMessage('user answer', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);

  const continuation = await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  assert.equal(continuation.body.text, 'continuation answer');
  const response = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(response.body.text, 'user answer');
  turn.endInput();
  await settled(runner);
});

test('a settings re-init after a task settled between turns still belongs to the delivery', async () => {
  // The dad758cd shape with a settle in front of it: the CLI folds the
  // notification into the user's turn, so the only bare init is the one the
  // setModel caused. A settle alone must not turn it into a continuation.
  const { stub, turn, runner } = await settledTaskBeforeModelSwitch({
    onSetModel: (t) => t.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5-1' }),
  });

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'after the model switch', model: 'claude-fable-5-1' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(assistantText('user answer'));
  turn.emit(resultMessage('user answer', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);

  const response = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(response.body.text, 'user answer');
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/continuation-turn').length, 0);
  turn.endInput();
  await settled(runner);
});

/**
 * What the CLI replays when `set_model` changes the model of a conversation
 * another model already answered: the "/model" breadcrumb's stdout line, as a
 * user-role replay with string content and no origin.
 */
function modelSwitchBreadcrumb(model = 'claude-fable-5-1') {
  return {
    type: 'user',
    parent_tool_use_id: null,
    isReplay: true,
    message: { role: 'user', content: `<local-command-stdout>Set model to \`${model}\`</local-command-stdout>` },
  };
}

/** q-1 answered on one model; the returned turn is ready for a switch. */
async function answeredTurnBeforeModelSwitch({ onSetModel }) {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });
  turn.setModel = async () => {
    onSetModel(turn);
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  turn.applyFlagSettings = async () => {
    turn.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5-1' });
    await new Promise((resolve) => setTimeout(resolve, 20));
  };

  const first = runner.handlePendingPayload({ message: { ...baseMessage, model: 'claude-opus-5-5' } });
  turn.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-opus-5-5' });
  turn.emit(assistantText('first answer'));
  turn.emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);
  return { stub, turn, runner };
}

test('the model switch breadcrumb before the push does not strand the delivered message', async () => {
  // Live incident (2026-09-27): a /model switch in a session that had
  // already answered. The CLI replayed its "/model" breadcrumb while
  // adaptProcess awaited setModel; the replay matched no delivered message and
  // armed a self-opened boundary, so the answer ran on a continuation row. The
  // delivered row never attached and held the next message out of the worker
  // until the session was killed.
  const { stub, turn, runner } = await answeredTurnBeforeModelSwitch({
    onSetModel: (t) => {
      t.emit(modelSwitchBreadcrumb());
      t.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5-1' });
    },
  });

  const second = runner.handlePendingPayload({
    message: { ...baseMessage, id: 'q-2', text: 'after the model switch', model: 'claude-fable-5-1', reasoningEffort: 'medium' },
  });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(assistantText('answer on the new model'));
  turn.emit(resultMessage('answer on the new model', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);

  const response = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.ok(response, 'the delivered message gets its own response');
  assert.equal(response.body.text, 'answer on the new model');
  assert.equal(
    stub.calls.filter((call) => call.routePath === '/api/continuation-turn').length,
    0,
    'no continuation row is opened for a model switch breadcrumb',
  );
  assert.equal(runner.isDeliveryHeld(), false, 'the next message is not held behind a stranded row');
  turn.endInput();
  await settled(runner);
});

test('the model switch breadcrumb after the push does not strand the delivered message', async () => {
  // The same replay, read only once the message is registered and pushed.
  const { stub, turn, runner } = await answeredTurnBeforeModelSwitch({ onSetModel: () => {} });

  const second = runner.handlePendingPayload({
    message: { ...baseMessage, id: 'q-2', text: 'after the model switch', model: 'claude-fable-5-1' },
  });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(modelSwitchBreadcrumb());
  turn.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5-1' });
  turn.emit(assistantText('answer on the new model'));
  turn.emit(resultMessage('answer on the new model', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);

  const response = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(response.body.text, 'answer on the new model');
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/continuation-turn').length, 0);
  turn.endInput();
  await settled(runner);
});

test('the model switch breadcrumb with block content is ignored the same way', async () => {
  const { stub, turn, runner } = await answeredTurnBeforeModelSwitch({
    onSetModel: (t) => {
      const breadcrumb = modelSwitchBreadcrumb();
      t.emit({ ...breadcrumb, message: { role: 'user', content: [{ type: 'text', text: breadcrumb.message.content }] } });
    },
  });

  const second = runner.handlePendingPayload({
    message: { ...baseMessage, id: 'q-2', text: 'after the model switch', model: 'claude-fable-5-1' },
  });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(assistantText('answer on the new model'));
  turn.emit(resultMessage('answer on the new model', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/continuation-turn').length, 0);
  turn.endInput();
  await settled(runner);
});

test('a command header or a record with an origin still opens a turn of its own', async () => {
  // Only the CLI's own command OUTPUT is ignored. A `<command-name>` record
  // heads prompt-type commands and skills, and a record with an origin was
  // sent by someone: both are real turn openers.
  const openers = [
    { type: 'user', parent_tool_use_id: null, isReplay: true, message: { role: 'user', content: '<command-name>/report</command-name>' } },
    { ...modelSwitchBreadcrumb(), origin: { kind: 'task-notification' } },
    { ...modelSwitchBreadcrumb(), isReplay: false },
  ];
  for (const opener of openers) {
    const { stub, turn, runner } = await answeredTurnBeforeModelSwitch({ onSetModel: () => {} });
    turn.emit(opener);
    turn.emit(assistantText('the command ran'));
    turn.emit(resultMessage('the command ran', 'native-1'));
    await waitFor(
      () => stub.calls.some((call) => call.routePath === '/api/continuation-turn'),
      { label: `continuation for ${JSON.stringify(opener).slice(0, 60)}` },
    );
    turn.endInput();
    await settled(runner);
  }
});

test('a task continuation behind the model switch breadcrumb still gets its own row', async () => {
  // The breadcrumb is ignored, not turned into a shield: a settled task's
  // notification replay behind it opens the continuation as before, and the
  // delivered message is answered by the turn after it.
  const { stub, turn, runner } = await settledTaskBeforeModelSwitch({
    onSetModel: (t) => {
      t.emit(modelSwitchBreadcrumb());
      t.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5-1' });
      t.emit(taskNotificationReplay());
    },
  });

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'after the model switch', model: 'claude-fable-5-1' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(assistantText('continuation answer'));
  turn.emit(resultMessage('continuation answer', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.text === 'continuation answer'),
    { label: 'first answer published' },
  );
  turn.emit(assistantText('user answer'));
  turn.emit(resultMessage('user answer', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);

  const continuation = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1');
  assert.equal(continuation.body.text, 'continuation answer');
  const response = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(response.body.text, 'user answer');
  turn.endInput();
  await settled(runner);
});

test('a delivered message that reads like a local command record still opens its turn', async () => {
  // The text match runs first: only a replay no delivered message sent is
  // taken for the CLI's own record.
  const stub = makeApiStub();
  const turn = scriptedTurn({ echoPushes: true });
  const runner = makeRunner({ stub, startImpl: () => turn });
  const text = '<local-command-stdout>what does this tag mean?</local-command-stdout>';

  const pending = runner.handlePendingPayload({ message: { ...baseMessage, text } });
  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('It marks the output of a local command.'));
  turn.emit(resultMessage('It marks the output of a local command.', 'native-1'));
  assert.equal(await boundedSettle(pending, 'the delivered turn'), true);

  const response = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-1');
  assert.equal(response.body.text, 'It marks the output of a local command.');
  turn.endInput();
  await settled(runner);
});

test('one re-init per settings request is expected, not only the first', async () => {
  // Model and effort both change: setModel and applyFlagSettings each make
  // the CLI re-init. With no task settled, neither may open a continuation.
  const { stub, turn, runner } = await settledTaskBeforeModelSwitch({
    settle: false,
    onSetModel: (t) => t.emit({ type: 'system', subtype: 'init', session_id: 'native-1', model: 'claude-fable-5-1' }),
  });

  const second = runner.handlePendingPayload({
    message: { ...baseMessage, id: 'q-2', text: 'after the switch', model: 'claude-fable-5-1', reasoningEffort: 'high' },
  });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(assistantText('user answer'));
  turn.emit(resultMessage('user answer', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);

  const response = stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'q-2');
  assert.equal(response.body.text, 'user answer');
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/continuation-turn').length, 0);
  turn.endInput();
  await settled(runner);
});

// ---------------------------------------------------------------------------
// False self-opened boundaries in general. The fixes above each closed one
// trigger; these cover whatever trigger comes next. Preventative: a boundary
// an init armed is dropped once a later init starts another turn for a
// waiting message, unless a task corroborates it. Curative: a message whose
// answer a continuation published is settled once nothing else can be coming
// for it.
//
// The scripts follow the CLI's real order: every turn opens with an init,
// after the CLI has taken the turn's input, and a delivered message's own
// turn has no user replay.

const responsesFor = (stub, id) => stub.calls
  .filter((call) => call.routePath === '/api/response' && call.body.messageId === id)
  .map((call) => call.body);

/** q-1 runs `firstTurn` and is answered; the process is idle afterwards. */
async function idleAfterFirstTurn({ firstTurn = () => {}, ...overrides } = {}) {
  const stub = overrides.stub || makeApiStub();
  const turn = scriptedTurn();
  const lines = [];
  const runner = makeRunner({
    startImpl: () => turn,
    dbg: (...args) => lines.push(args.join(' ')),
    ...overrides,
    stub,
  });
  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  await firstTurn(turn);
  turn.emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);
  return { stub, turn, runner, lines };
}

const continuationOpenings = (lines) => lines
  .filter((line) => /continuation opens while a delivered message waits unattached/.test(line));

/** A bare init with nothing queued arms the boundary; then q-2 is delivered. */
async function deliverBehindBareInit({ stub, turn, runner }) {
  turn.emit(initMessage('native-1'));
  await waitFor(() => runner._getProcess().lastBoundary === 'self-opened', { label: 'the init armed the boundary' });
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'second question' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  assert.equal(stub.calls.some((call) => call.routePath === '/api/continuation-turn'), false);
  // Wrapped: an async function returning the promise itself would await it.
  return { second };
}

/**
 * The turn the armed init opened answers on a continuation row, for `reason`;
 * q-2 then gets its own turn (init, then traffic) and its own answer.
 */
async function expectContinuationThenOwnTurn({ stub, turn, runner, lines }, second, reason) {
  turn.emit(assistantText('the task report'));
  turn.emit(resultMessage('the task report', 'native-1'));
  await waitFor(() => responsesFor(stub, 'cont-1').length, { label: 'continuation response' });
  assert.equal(responsesFor(stub, 'cont-1')[0].text, 'the task report');
  assert.deepEqual(responsesFor(stub, 'q-2'), [], 'the waiting message did not take the task report');
  assert.equal(continuationOpenings(lines).length, 1, 'logged once');
  assert.ok(
    continuationOpenings(lines)[0].endsWith(`q-2 boundary=a bare init with nothing queued reason=${reason}`),
    continuationOpenings(lines)[0],
  );

  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('second answer'));
  turn.emit(resultMessage('second answer', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);
  assert.deepEqual(responsesFor(stub, 'q-2').map((body) => body.text), ['second answer']);
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/continuation-turn').length, 1);
  assert.equal(runner.isDeliveryHeld(), false);
  turn.endInput();
  await settled(runner);
}

test('a stray init between turns does not strand the message delivered after it', async () => {
  // An init nothing asked for (no settings change, no task): the boundary it
  // arms stays armed until a turn opens. The message's own turn then opens
  // with its init, and its answer used to land on a continuation row while
  // its own row never attached.
  const session = await idleAfterFirstTurn();
  const { stub, turn, runner, lines } = session;
  const { second } = await deliverBehindBareInit(session);

  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('second answer'));
  turn.emit(resultMessage('second answer', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);

  assert.deepEqual(responsesFor(stub, 'q-2').map((body) => body.text), ['second answer']);
  assert.equal(stub.calls.some((call) => call.routePath === '/api/continuation-turn'), false);
  assert.equal(runner.isDeliveryHeld(), false, 'the next message is not held behind a stranded row');
  const dropped = lines.filter((line) => /self-opened boundary has no corroboration/.test(line));
  assert.equal(dropped.length, 1, 'logged once');
  assert.match(dropped[0], /q-2 boundary=a bare init with nothing queued/);
  turn.endInput();
  await settled(runner);
});

test('a stray init does not strand a delivered turn that ends on its result alone', async () => {
  const session = await idleAfterFirstTurn();
  const { stub, turn, runner } = session;
  const { second } = await deliverBehindBareInit(session);

  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('second answer', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);
  assert.deepEqual(responsesFor(stub, 'q-2').map((body) => body.text), ['second answer']);
  assert.equal(stub.calls.some((call) => call.routePath === '/api/continuation-turn'), false);
  turn.endInput();
  await settled(runner);
});

test('a turn the CLI opened before the message was pushed keeps its row, with no task to vouch for it', async () => {
  // The init came before the push, so the turn it opened is not the
  // message's own, and its traffic follows with no init in between. Dropping
  // the boundary here put the CLI's report on the message's row and the
  // message's real answer on a continuation row.
  const session = await idleAfterFirstTurn();
  const proc = session.runner._getProcess();
  assert.equal(proc.liveTasks.size, 0);
  assert.equal(proc.taskSettleSeq, 0, 'no task ever settled');
  const { second } = await deliverBehindBareInit(session);
  await expectContinuationThenOwnTurn(
    session,
    second,
    'its init came before the message was pushed and no turn has started since',
  );
});

test('a bare-init continuation of a task that settled between turns keeps its row with a message behind it', async () => {
  const session = await idleAfterFirstTurn({
    firstTurn: (turn) => turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'e2e suite' }])),
  });
  session.turn.emit(backgroundTasksMessage([]));
  session.turn.emit(taskNotificationMessage('bash-1'));
  const { second } = await deliverBehindBareInit(session);
  await expectContinuationThenOwnTurn(session, second, 'a background task settled and no continuation has opened since');
});

test('a task that settled early in a long turn still vouches for its continuation after that turn', async () => {
  // The ordinary case: the task settles, the turn runs on past the
  // notification grace, and the continuation opens by bare init once it ends.
  // Neither the settle clock nor "settled since the turn ended" is left by
  // then; what remains is that no continuation has opened for the settle.
  const session = await idleAfterFirstTurn({
    notificationGraceMs: 30,
    firstTurn: async (turn) => {
      turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'e2e suite' }]));
      turn.emit(assistantText('waiting for the suite'));
      turn.emit(backgroundTasksMessage([]));
      turn.emit(taskNotificationMessage('bash-1'));
      await tick(100);
      turn.emit(assistantText('still working on the rest'));
    },
  });
  const proc = session.runner._getProcess();
  assert.equal(proc.taskSettleSeq, proc.settleSeqAtTurnEnd, 'nothing settled since the turn ended');
  assert.ok(proc.taskSettledAt && Date.now() - proc.taskSettledAt > 30, 'and the grace has run out');
  const { second } = await deliverBehindBareInit(session);
  await expectContinuationThenOwnTurn(session, second, 'a background task settled and no continuation has opened since');
  assert.equal(proc.settleSeqAtContinuationOpen, proc.taskSettleSeq, 'spent by the continuation that opened');
});

test('a bare-init turn opened for a live task keeps its row with a message behind it', async () => {
  // A live task reports back without settling (a monitor's events).
  const session = await idleAfterFirstTurn({
    firstTurn: (turn) => turn.emit(backgroundTasksMessage([{ task_id: 'monitor-1', task_type: 'monitor', description: 'log watch' }])),
  });
  const { second } = await deliverBehindBareInit(session);
  await expectContinuationThenOwnTurn(session, second, 'a live background task can report back');
});

test('a boundary left armed by a message the watchdog failed does not mislead the next self-opened turn', async () => {
  // A stray init arms the boundary; q-2 is pushed and its own init starts a
  // turn that never produces anything, so the watchdog fails q-2. No context
  // opened, so the boundary is still armed, and still marked as superseded by
  // q-2's init. The next turn the CLI opens by itself re-arms it; that turn
  // is superseded by nothing, and its report must not land on q-3's row.
  const session = await idleAfterFirstTurn({ pendingDeliveredTimeoutMs: 150, lifecyclePollMs: 10 });
  const { stub, turn, runner, lines } = session;
  const { second } = await deliverBehindBareInit(session);
  turn.emit(initMessage('native-1'));
  assert.equal(await boundedSettle(second, 'the watchdog'), true);
  assert.ok(responsesFor(stub, 'q-2')[0].terminalError, 'q-2 was failed over');
  assert.equal(runner._getProcess().lastBoundary, 'self-opened', 'no turn opened: the boundary is still armed');
  assert.equal(runner.isDeliveryHeld(), false);

  // The CLI wakes up by itself, q-3 is pushed before that turn's first
  // traffic, and q-3's own turn follows it.
  turn.emit(initMessage('native-1'));
  await tick(20);
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', text: 'third question' } });
  await waitFor(() => turn.pushed.length === 3, { label: 'third push' });
  turn.emit(assistantText('the wake-up report'));
  turn.emit(resultMessage('the wake-up report', 'native-1'));
  await waitFor(() => responsesFor(stub, 'cont-1').length, { label: 'continuation response' });
  assert.equal(responsesFor(stub, 'cont-1')[0].text, 'the wake-up report');
  assert.deepEqual(responsesFor(stub, 'q-3'), [], 'the waiting message did not take the report');
  assert.ok(
    continuationOpenings(lines).at(-1).endsWith(
      'q-3 boundary=a bare init with nothing queued reason=its init came before the message was pushed and no turn has started since',
    ),
    continuationOpenings(lines).at(-1),
  );

  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('third answer'));
  turn.emit(resultMessage('third answer', 'native-1'));
  assert.equal(await boundedSettle(third, 'the delivered turn'), true);
  assert.deepEqual(responsesFor(stub, 'q-3').map((body) => body.text), ['third answer']);
  assert.equal(stub.calls.filter((call) => call.routePath === '/api/continuation-turn').length, 1);
  turn.endInput();
  await settled(runner);
});

/**
 * q-1 is answered and q-2 delivered between turns. Then a record of the CLI's
 * own that the worker does not know replays, and the turn that follows (its
 * init, then the answer to q-2) publishes on a continuation row. Returns with
 * that row settled and q-2 still unattached.
 */
async function answeredOnContinuationRow({ secondId = 'q-2', ...overrides } = {}) {
  const session = await idleAfterFirstTurn({ strandedSettleMs: 150, lifecyclePollMs: 10, ...overrides });
  const { stub, turn, runner } = session;
  const second = runner.handlePendingPayload({
    message: { ...baseMessage, id: secondId, text: 'second question', attemptId: 'attempt-2' },
  });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(userReplay('<cli-record>something the CLI noted for itself</cli-record>'));
  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('second answer'));
  turn.emit(resultMessage('second answer', 'native-1'));
  await waitFor(
    () => responsesFor(stub, 'cont-1').length && !runner._getProcess().activeCtx,
    { label: 'the answer published on a continuation row' },
  );
  assert.equal(responsesFor(stub, 'cont-1')[0].text, 'second answer');
  assert.equal(runner._getProcess().pendingDelivered.length, 1, 'the delivered row is unattached');
  assert.equal(runner.isDeliveryHeld(), true, 'and holds later messages out');
  return { ...session, second };
}

test('a message answered on a continuation row settles after the window and frees the queue', async () => {
  const readiness = [];
  const { stub, turn, runner, second, lines } = await answeredOnContinuationRow({
    secondId: 'msg-0123456789',
    onDeliveryReadinessChange: (ready) => readiness.push(ready),
  });

  assert.equal(await boundedSettle(second, 'the stranded row'), true);
  const [marker, ...rest] = responsesFor(stub, 'msg-0123456789');
  assert.deepEqual(rest, [], 'one response for the row');
  assert.equal(marker.text, DELIVERY_ANSWERED_ELSEWHERE_TEXT);
  assert.equal(marker.attemptId, 'attempt-2');
  assert.equal(marker.kind, ANSWERED_ELSEWHERE_KIND, 'a marker of its own kind: no reply, no steer stub');
  assert.equal(marker.absorbed, undefined);
  assert.equal(marker.terminalError, undefined, 'answered, not failed');
  assert.equal(
    stub.calls.some((call) => call.routePath === '/api/requeue' && call.body.messageId === 'msg-0123456789'),
    false,
    'never handed back: the prompt would run twice',
  );
  const consumed = stub.calls.find((call) => call.routePath === '/api/queue-consumed');
  assert.deepEqual(consumed.body.entries, [{ id: 'msg-0123456789', attemptId: 'attempt-2' }]);
  const order = stub.calls.filter((call) => call.routePath === '/api/response').map((call) => call.body.messageId);
  assert.ok(order.indexOf('cont-1') < order.indexOf('msg-0123456789'), 'the marker follows the answer it points at');

  assert.equal(runner._getProcess().pendingDelivered.length, 0);
  assert.equal(runner.isDeliveryHeld(), false);
  assert.equal(readiness.at(-1), true, 'readiness is re-armed for the next message');
  await waitFor(() => runner.getActiveQueueMessageIds().length === 0, { label: 'the row is released' });

  // Diagnostics: one line when the continuation opened over the message, with
  // the id prefix, the boundary and the reason; one when it was settled.
  const opened = lines.filter((line) => /continuation opens while a delivered message waits unattached/.test(line));
  assert.equal(opened.length, 1);
  assert.match(opened[0], /msg-0123 boundary=an unmatched user replay \(origin none\) reason=an unmatched user replay/);
  assert.equal(opened[0].includes('msg-0123456789'), false, 'the id is logged as a prefix');
  assert.equal(lines.filter((line) => /answered on a continuation row; settling it msg-0123 continuation=cont-1/.test(line)).length, 1);

  // The next message runs as an ordinary turn.
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', text: 'third question' } });
  await waitFor(() => turn.pushed.length === 3, { label: 'third push' });
  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('third answer'));
  turn.emit(resultMessage('third answer', 'native-1'));
  assert.equal(await boundedSettle(third, 'the next turn'), true);
  assert.deepEqual(responsesFor(stub, 'q-3').map((body) => body.text), ['third answer']);
  turn.endInput();
  await settled(runner);
});

test('a stranded row is not settled before the window has passed', async () => {
  const { stub, turn, runner, second } = await answeredOnContinuationRow({ strandedSettleMs: 60_000 });
  await tick(150);
  assert.deepEqual(responsesFor(stub, 'q-2'), []);
  assert.equal(runner.isDeliveryHeld(), true);

  // A continuation that ran ahead of the message: its own turn follows.
  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('the real second answer'));
  turn.emit(resultMessage('the real second answer', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);
  assert.deepEqual(responsesFor(stub, 'q-2').map((body) => body.text), ['the real second answer']);
  turn.endInput();
  await settled(runner);
});

test('a stranded row is held back during a compaction', async () => {
  const { stub, turn, runner, second } = await answeredOnContinuationRow();
  turn.emit(compactingStatusMessage());
  await tick(400);
  assert.deepEqual(responsesFor(stub, 'q-2'), [], 'a compacting CLI is working, not done');
  assert.equal(runner._getProcess().pendingDelivered.length, 1);

  // The compaction ends without a turn: the wait starts over, then settles.
  turn.emit({ type: 'system', subtype: 'status', status: null, compact_result: 'failed' });
  assert.equal(await boundedSettle(second, 'the stranded row'), true);
  assert.deepEqual(responsesFor(stub, 'q-2').map((body) => body.text), [DELIVERY_ANSWERED_ELSEWHERE_TEXT]);
  turn.endInput();
  await settled(runner);
});

test('a stranded row is held back during an API retry', async (t) => {
  // The gate alone is under test, so the retry is scripted without the init
  // that precedes a turn's request (which takes the row out by itself, see
  // the next test but one).
  useFakeClock(t);
  const { stub, turn, runner, second } = await answeredOnContinuationRow();
  turn.emit({
    type: 'system',
    subtype: 'api_retry',
    attempt: 1,
    max_retries: 10,
    retry_delay_ms: 611,
    error_status: 529,
    session_id: 'native-1',
  });
  await waitFor(() => runner._getProcess().lastApiRetryAt, { label: 'the retry notice is seen' });
  await streamHandled(runner);
  // More than two quiet periods of the stranded row.
  await advance(t, 400);
  assert.deepEqual(responsesFor(stub, 'q-2'), [], 'the CLI is mid-request for a turn');
  assert.equal(runner._getProcess().pendingDelivered.length, 1);

  // The request gets through: the turn is the message's own.
  turn.emit(assistantText('the real second answer'));
  turn.emit(resultMessage('the real second answer', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);
  assert.deepEqual(responsesFor(stub, 'q-2').map((body) => body.text), ['the real second answer']);
  turn.endInput();
  await settled(runner);
});

test('a stranded row is held back while a control request is open', async () => {
  const { stub, turn, runner, second } = await answeredOnContinuationRow();
  // A question card or permission prompt (see the steering tests above).
  runner._getProcess().pendingControlRequests += 1;
  await tick(400);
  assert.deepEqual(responsesFor(stub, 'q-2'), [], 'a card is never settled away');
  assert.equal(runner._getProcess().pendingDelivered.length, 1);

  runner._getProcess().pendingControlRequests -= 1;
  assert.equal(await boundedSettle(second, 'the stranded row'), true);
  assert.deepEqual(responsesFor(stub, 'q-2').map((body) => body.text), [DELIVERY_ANSWERED_ELSEWHERE_TEXT]);
  turn.endInput();
  await settled(runner);
});

test('a stranded row is held back while the stream still produces events', async () => {
  const { stub, turn, runner, second } = await answeredOnContinuationRow();
  for (let round = 0; round < 10; round += 1) {
    turn.emit({ type: 'system', subtype: 'status', status: null, permissionMode: 'default' });
    await tick(40);
  }
  assert.deepEqual(responsesFor(stub, 'q-2'), [], 'a CLI that still talks is not done');

  assert.equal(await boundedSettle(second, 'the stranded row'), true);
  assert.equal(runner.isDeliveryHeld(), false);
  turn.endInput();
  await settled(runner);
});

test('a turn starting after the continuation takes the row out of the settle', async () => {
  // The init of the next turn: its first traffic may take longer than the
  // window, and the turn may be the message's own.
  const { stub, turn, runner, second } = await answeredOnContinuationRow();
  turn.emit(initMessage('native-1'));
  await tick(400);
  assert.deepEqual(responsesFor(stub, 'q-2'), []);
  assert.equal(runner._getProcess().pendingDelivered.length, 1);

  turn.emit(assistantText('the real second answer'));
  turn.emit(resultMessage('the real second answer', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);
  assert.deepEqual(responsesFor(stub, 'q-2').map((body) => body.text), ['the real second answer']);
  turn.endInput();
  await settled(runner);
});

test('the init of the message’s own turn takes it out of the settle while the continuation still registers', async () => {
  // The continuation's result arrived while its row was still registering,
  // so it is still the active context when the next turn's init lands. That
  // init was skipped, the row got the pointer after the window, and the real
  // answer was dropped as between-turn chatter.
  let releaseRegistration = null;
  const stub = makeApiStub({
    routeResponses: {
      '/api/continuation-turn': () => new Promise((resolve) => {
        releaseRegistration = () => resolve({ messageId: 'cont-1', attemptId: 'attempt-cont-1' });
      }),
    },
  });
  const { turn, runner } = await idleAfterFirstTurn({ stub, strandedSettleMs: 100, lifecyclePollMs: 10 });
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'second question' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });

  // A turn of the CLI's own, ahead of the message.
  turn.emit(taskNotificationReplay());
  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('the task report'));
  turn.emit(resultMessage('the task report', 'native-1'));
  await waitFor(
    () => releaseRegistration && runner._getProcess().activeCtx?.resultBuffered,
    { label: 'the continuation finished, still registering' },
  );
  // The message's own turn starts.
  turn.emit(initMessage('native-1'));
  await waitFor(
    () => runner._getProcess().pendingDelivered[0].overtakenBy === null,
    { label: 'the init took the row out of the settle' },
  );
  assert.ok(runner._getProcess().activeCtx, 'with the continuation still the active context');
  releaseRegistration();
  await waitFor(
    () => responsesFor(stub, 'cont-1').length && !runner._getProcess().activeCtx,
    { label: 'the continuation published' },
  );

  // Its first traffic takes longer than the window.
  await tick(400);
  assert.deepEqual(responsesFor(stub, 'q-2'), [], 'no pointer in place of the answer');
  turn.emit(assistantText('second answer'));
  turn.emit(resultMessage('second answer', 'native-1'));
  assert.equal(await boundedSettle(second, 'the delivered turn'), true);
  assert.deepEqual(responsesFor(stub, 'cont-1').map((body) => body.text), ['the task report']);
  assert.deepEqual(responsesFor(stub, 'q-2').map((body) => body.text), ['second answer']);
  turn.endInput();
  await settled(runner);
});

test('the quiet period of a stranded row never starts before the row was pushed', async (t) => {
  // Counted from the latest of the continuation's end, the push and the last
  // stream event. In a real run the push precedes the continuation's end; it
  // is moved here to show that the latest of the three is what counts.
  useFakeClock(t);
  const { stub, turn, runner, second } = await answeredOnContinuationRow({ strandedSettleMs: 150 });
  const [entry] = runner._getProcess().pendingDelivered;
  entry.pushedAt = Date.now() + 250;
  // Two quiet periods after the continuation's end, less than one after the push.
  await advance(t, 300);
  assert.deepEqual(responsesFor(stub, 'q-2'), [], 'not counted from the continuation’s end alone');
  assert.equal(await advanceUntilSettled(t, second, 'the stranded row'), true);
  assert.deepEqual(responsesFor(stub, 'q-2').map((body) => body.text), [DELIVERY_ANSWERED_ELSEWHERE_TEXT]);
  turn.endInput();
  await settled(runner);
});

test('a continuation that never reached the relay settles nothing', async () => {
  // Its registration failed, so there is no reply for a marker to point at:
  // the row stays the watchdog's, which fails it with the resend wording.
  const session = await idleAfterFirstTurn({
    stub: makeApiStub({ failRoutes: new Set(['/api/continuation-turn']) }),
    strandedSettleMs: 40,
    pendingDeliveredTimeoutMs: 400,
    lifecyclePollMs: 10,
  });
  const { stub, turn, runner } = session;
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'second question' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(userReplay('<cli-record>something the CLI noted for itself</cli-record>'));
  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('second answer'));
  await waitFor(() => runner._getProcess().activeCtx?.discarded, { label: 'the registration gave up' });
  turn.emit(resultMessage('second answer', 'native-1'));

  assert.equal(await boundedSettle(second, 'the watchdog'), true);
  const [failed, ...rest] = responsesFor(stub, 'q-2');
  assert.deepEqual(rest, []);
  assert.ok(failed.terminalError, 'failed over, not marked answered');
  assert.match(failed.text, /watchdog/);
  turn.endInput();
  await settled(runner);
});

test('a stranded row whose marker cannot be saved at first is retried, never handed back', async () => {
  let refused = 0;
  const stub = makeApiStub({
    routeResponses: {
      '/api/response': (body) => {
        if (body.messageId === 'q-2' && refused < 1) {
          refused += 1;
          throw new Error('stubbed relay outage');
        }
        return { ok: true };
      },
    },
  });
  const { turn, runner, second } = await answeredOnContinuationRow({ stub, settleRetryDelaysMs: [60] });

  await waitFor(() => refused === 1, { label: 'the first attempt was refused' });
  const owned = runner.getActiveQueueMessageIds();
  assert.deepEqual(owned.map((entry) => entry.id), ['q-2'], 'still owned while the marker is retried');
  // What a shutdown in this moment fails the row with: where the answer is,
  // not the steer wording.
  assert.equal(
    owned[0].terminalError.message,
    'Claude answered this message in a reply marked “background continuation” — check the replies next to it.',
  );
  assert.equal(owned[0].terminalError.guidance, 'Resend it only if it went unanswered.');
  assert.equal(await boundedSettle(second, 'the stranded row'), true);
  await waitFor(() => responsesFor(stub, 'q-2').length === 2, { label: 'the retry' });
  assert.ok(responsesFor(stub, 'q-2').every((body) => body.text === DELIVERY_ANSWERED_ELSEWHERE_TEXT && !body.terminalError));
  assert.equal(stub.calls.some((call) => call.routePath === '/api/requeue'), false);
  await waitFor(() => runner.getActiveQueueMessageIds().length === 0, { label: 'released once saved' });
  turn.endInput();
  await settled(runner);
});

test('the settle window can be switched off', async () => {
  const { stub, turn, runner, second } = await answeredOnContinuationRow({
    strandedSettleMs: 0,
    pendingDeliveredTimeoutMs: 300,
  });
  assert.equal(await boundedSettle(second, 'the watchdog'), true);
  assert.ok(responsesFor(stub, 'q-2')[0].terminalError, 'the watchdog alone decides');
  turn.endInput();
  await settled(runner);
});

// ---------------------------------------------------------------------------
// A running turn that went quiet: the worker ends it

function toolUse(id, name = 'Bash') {
  return { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id, name, input: {} }] } };
}

function toolResult(id) {
  return { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } };
}

function interruptedResult(sessionId = 'native-1') {
  return { ...resultMessage('', sessionId), is_interrupt: true };
}

function apiRetryMessage(attempt, retryDelayMs) {
  return { type: 'system', subtype: 'api_retry', attempt, max_retries: 9, retry_delay_ms: retryDelayMs, error_status: 0 };
}

/**
 * CLI stand-ins that end the way the SDK's do when the session's abort
 * controller fires (the worker's way of stopping the CLI): the stream ends.
 * `spawns` holds what each one was started with.
 */
function abortableTurns({ echoPushes = false } = {}) {
  const turns = [];
  const spawns = [];
  return {
    turns,
    spawns,
    startImpl: (params) => {
      const turn = scriptedTurn({ echoPushes });
      params.abortController?.signal.addEventListener('abort', () => turn.close());
      turns.push(turn);
      spawns.push(params);
      return turn;
    },
  };
}

const responsesOf = (stub, id) => stub.calls.filter((call) => call.routePath === '/api/response' && call.body.messageId === id);
const requeuesOf = (stub, id) => stub.calls.filter((call) => call.routePath === '/api/requeue' && call.body.messageId === id);

test('a running turn that goes quiet is interrupted and fails as stalled, and the idle CLI is replaced', async () => {
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns({ echoPushes: true });
  const lines = [];
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 40, tool: 5_000 },
    dbg: (...parts) => lines.push(parts.join(' ')),
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit({
    type: 'stream_event',
    parent_tool_use_id: null,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Looking into it.' } },
  });
  await waitFor(() => turns[0].interrupts === 1, { label: 'the quiet turn is interrupted' });

  const logged = lines.filter((line) => /running turn quiet for/.test(line));
  assert.equal(logged.length, 1, 'once per silence');
  assert.match(logged[0], /ending it/);
  assert.match(logged[0], /q-1/);
  // Not failed before the CLI had its chance to end the turn itself.
  assert.equal(responsesOf(stub, 'q-1').length, 0);
  assert.equal(runner.canAcceptSteering(), false, 'nothing is steered into a turn that is being ended');

  // A CLI that still works ends the turn; the row fails with what was seen.
  turns[0].emit(interruptedResult());
  assert.equal(await pending, true);
  assert.ok(lines.some((line) => /the CLI spoke again after/.test(line)));
  const [response] = responsesOf(stub, 'q-1');
  assert.equal(response.body.terminalError.code, 'turn-stalled');
  assert.equal(response.body.terminalError.stableCode, 'claude.turn-stalled');
  assert.equal(response.body.terminalError.kind, 'claude-turn-failed');
  assert.match(response.body.text, /the Claude runtime sent nothing for \d+s/);
  assert.match(response.body.text, /Send the message again to retry\./);
  assert.doesNotMatch(response.body.text, /did not end the turn/);
  assert.equal(response.body.partialText, 'Looking into it.', 'what the turn had written stays above the note');
  assert.equal(turns[0].interrupts, 1);
  assert.equal(turns[0].closed, false, 'a CLI that ended the turn is not stopped');

  // Nothing lives in the process: it is released, and the next message gets
  // a new CLI on the same session.
  await waitFor(() => turns[0].endInputCalls >= 1, { label: 'the idle CLI is released' });
  await settled(runner);
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'again' } });
  await waitFor(() => turns.length === 2, { label: 'a new CLI' });
  turns[1].emit(initMessage('native-1'));
  turns[1].emit(resultMessage('Done.', 'native-1'));
  assert.equal(await second, true);
  assert.equal(responsesOf(stub, 'q-2')[0].body.text, 'Done.');
  turns[1].endInput();
  await settled(runner);
});

test('a quiet turn the CLI ends keeps the process when background tasks live in it', async () => {
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns({ echoPushes: true });
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 40, tool: 5_000 },
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'suite' }]));
  await waitFor(() => turns[0].interrupts === 1, { label: 'the quiet turn is interrupted' });
  turns[0].emit(interruptedResult());
  assert.equal(await pending, true);
  assert.equal(responsesOf(stub, 'q-1')[0].body.terminalError.code, 'turn-stalled');

  await tick(60);
  assert.equal(turns[0].closed, false, 'the CLI is not stopped');
  assert.equal(turns[0].endInputCalls, 0, 'nor released: its background task goes on');
  assert.ok(runner._getProcess(), 'the process is still there');
  turns[0].emit(backgroundTasksMessage([]));
  turns[0].endInput();
  await settled(runner);
});

test('a quiet turn the CLI does not end is stopped with the CLI; steered messages go back to the queue and run on a new one', async () => {
  // 2026-11-18: the CLI's request after a wake never connected. Three
  // messages had been steered into the turn; nothing ended it but a person.
  const stub = makeApiStub();
  const { turns, spawns, startImpl } = abortableTurns();
  const lines = [];
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 60, tool: 5_000 },
    interruptGraceMs: 40,
    dbg: (...parts) => lines.push(parts.join(' ')),
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(userReplay('hello'));
  turns[0].emit(apiRetryMessage(4, 1));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  const steers = ['q-2', 'q-3'].map((id) => runner.handlePendingPayload({ message: { ...baseMessage, id, text: `steer ${id}` } }));
  await waitFor(() => runner._getProcess()?.pendingDelivered.length === 2, { label: 'steers pushed' });

  // The CLI acknowledges the interrupt and ends nothing.
  await waitFor(() => turns[0].interrupts === 1, { label: 'the quiet turn is interrupted' });
  await waitFor(() => turns[0].closed, { label: 'the CLI is stopped after the grace' });
  assert.equal(await first, true);
  assert.deepEqual(await Promise.all(steers), [false, false], 'handed back, not handled');
  await settled(runner);

  assert.ok(lines.some((line) => /did not end the interrupted turn within/.test(line)));
  const [response] = responsesOf(stub, 'q-1');
  assert.equal(response.body.terminalError.stableCode, 'claude.turn-stalled');
  assert.match(response.body.text, /sent nothing for \d+s/);
  assert.match(response.body.text, /did not end the turn when asked, so the relay stopped it/);
  for (const id of ['q-2', 'q-3']) {
    assert.deepEqual(requeuesOf(stub, id).map((call) => call.body.class), ['steering-held'], `${id} goes back without a retry penalty`);
    assert.equal(responsesOf(stub, id).length, 0, `${id} is neither answered nor failed`);
  }
  assert.equal(stub.calls.some((call) => call.routePath === '/api/queue-consumed'), false, 'nothing is marked consumed');
  assert.deepEqual(runner.getActiveQueueMessageIds(), [], 'no row is still reported as owned');

  // The relay delivers q-2 again: a new CLI resumes the session and runs it.
  const again = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'steer q-2' } });
  await waitFor(() => turns.length === 2, { label: 'a new CLI' });
  assert.equal(spawns[1].resume, 'native-1', 'on the same session');
  turns[1].emit(initMessage('native-1'));
  turns[1].emit(userReplay('steer q-2'));
  turns[1].emit(resultMessage('Answered.', 'native-1'));
  assert.equal(await again, true);
  assert.equal(responsesOf(stub, 'q-2')[0].body.text, 'Answered.');
  turns[1].endInput();
  await settled(runner);
});

test('what was steered into a quiet turn runs on the turn the CLI opens for it', async () => {
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns();
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 60, tool: 5_000 },
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(userReplay('hello'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  const steer = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'and this' } });
  await waitFor(() => runner._getProcess()?.pendingDelivered.length === 1, { label: 'steer pushed' });
  await waitFor(() => turns[0].interrupts === 1, { label: 'the quiet turn is interrupted' });

  // The CLI ends the turn and dequeues the steer into a turn of its own.
  turns[0].emit(interruptedResult());
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(userReplay('and this'));
  turns[0].emit(assistantText('Here it is.'));
  turns[0].emit(resultMessage('Here it is.', 'native-1'));
  assert.equal(await first, true);
  assert.equal(await steer, true);
  assert.equal(responsesOf(stub, 'q-1')[0].body.terminalError.code, 'turn-stalled');
  const [answer] = responsesOf(stub, 'q-2');
  assert.equal(answer.body.text, 'Here it is.');
  assert.ok(!answer.body.terminalError && !answer.body.kind, 'an ordinary answer, not a merge marker');
  assert.equal(requeuesOf(stub, 'q-2').length, 0);
  assert.equal(turns[0].interrupts, 1, 'the follow-up turn is not interrupted');
  assert.equal(turns[0].closed, false);
  turns[0].endInput();
  await settled(runner);
});

test('steered messages the CLI opens no turn for after a quiet turn go back to the queue, on a stopped CLI', async () => {
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns();
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 60, tool: 5_000 },
    steeredFoldGraceMs: 30,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(userReplay('hello'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  const steer = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'and this' } });
  await waitFor(() => runner._getProcess()?.pendingDelivered.length === 1, { label: 'steer pushed' });
  await waitFor(() => turns[0].interrupts === 1, { label: 'the quiet turn is interrupted' });
  turns[0].emit(interruptedResult());
  assert.equal(await first, true);

  // No turn opens for q-2. It is not settled as merged into a turn that
  // answered nothing: the CLI, which still holds it, is stopped instead.
  assert.equal(await steer, false);
  assert.equal(turns[0].closed, true);
  assert.deepEqual(requeuesOf(stub, 'q-2').map((call) => call.body.class), ['steering-held']);
  assert.equal(responsesOf(stub, 'q-2').length, 0);
  await settled(runner);
});

/** q-1 live and silent with `steers` pushed into it, until the watchdog interrupts it. */
async function quietTurnWithSteers(runner, turns, steers) {
  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  const turn = turns[0];
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  const pending = steers.map((text, index) => runner.handlePendingPayload({
    message: { ...baseMessage, id: `q-${index + 2}`, text },
  }));
  await waitFor(() => runner._getProcess()?.pendingDelivered.length === steers.length, { label: 'steers pushed' });
  await waitFor(() => turn.interrupts === 1, { label: 'the quiet turn is interrupted' });
  return [first, ...pending];
}

test('a steer folded into the turn that follows a quiet one settles as merged, on a CLI that stays', async () => {
  // Two steers: the CLI opens a turn for the first and folds the second into
  // it without a replay. That turn answered it; the mark the watchdog left on
  // it must not stop a CLI that works again.
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns();
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 60, tool: 5_000 },
    steeredFoldGraceMs: 30,
  });

  const [first, second, third] = await quietTurnWithSteers(runner, turns, ['and this', 'and that']);
  turns[0].emit(interruptedResult());
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(userReplay('and this'));
  turns[0].emit(assistantText('Both done.'));
  turns[0].emit(resultMessage('Both done.', 'native-1'));
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.equal(await third, true);

  assert.equal(responsesOf(stub, 'q-1')[0].body.terminalError.code, 'turn-stalled');
  assert.equal(responsesOf(stub, 'q-2')[0].body.text, 'Both done.');
  assert.equal(responsesOf(stub, 'q-3')[0].body.kind, 'folded');
  assert.equal(requeuesOf(stub, 'q-3').length, 0);
  await tick(60);
  assert.equal(turns[0].closed, false, 'the CLI is not stopped');
  turns[0].endInput();
  await settled(runner);
});

test('a steer the CLI takes into the turn while the interrupt is on its way carries the stall', async () => {
  // The CLI was only slow: it replays the steer before the interrupt lands.
  // It is one turn, and the interrupt ends it under the steer's row.
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns();
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 60, tool: 5_000 },
  });

  const [first, second] = await quietTurnWithSteers(runner, turns, ['and this']);
  turns[0].emit(userReplay('and this'));
  assert.equal(await first, true);
  const [handedOff] = await waitFor(() => responsesOf(stub, 'q-1'), { label: 'q-1 settled' }).then((list) => list);
  assert.equal(handedOff.body.absorbed, true, 'its reply continues through the next message');
  assert.ok(!handedOff.body.terminalError);
  assert.equal(runner.canAcceptSteering(), false, 'the turn is still being ended');

  turns[0].emit(interruptedResult());
  assert.equal(await second, true);
  const [response] = responsesOf(stub, 'q-2');
  assert.equal(response.body.terminalError.code, 'turn-stalled');
  assert.equal(turns[0].interrupts, 1);
  assert.equal(turns[0].closed, false);
  await settled(runner);
});

test('a Stop on a turn the watchdog is already ending settles its steers as stopped, on a CLI that stays', async () => {
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns();
  const { controlPoller, getAbort } = abortCapturingPoller();
  const runner = makeRunner({
    stub,
    startImpl,
    controlPoller,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 60, tool: 5_000 },
    steeredFoldGraceMs: 30,
    stopFollowUpWindowMs: 60,
  });

  const [first, second] = await quietTurnWithSteers(runner, turns, ['and this']);
  await getAbort()();
  turns[0].emit(interruptedResult());
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.equal(responsesOf(stub, 'q-2')[0].body.kind, 'stopped', 'the user stopped it with the turn');
  assert.equal(requeuesOf(stub, 'q-2').length, 0);
  await tick(60);
  assert.equal(turns[0].closed, false, 'a CLI that obeyed is not stopped');
  turns[0].endInput();
  await settled(runner);
});

test('a delivery waiting behind a continuation that went quiet goes back to the queue too', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      params.abortController.signal.addEventListener('abort', () => turn.close());
      return turn;
    },
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 80, tool: 5_000 },
    interruptGraceMs: 40,
    // Not this test's subject: the row must still wait when the turn ends.
    strandedSettleMs: 0,
    pendingDeliveredTimeoutMs: 0,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);

  // A message arrives, and the CLI opens a turn of its own over it (a replay
  // that is not the message's). Then nothing.
  const waiting = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'second question' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'q-2 pushed' });
  turn.emit(userReplay('<cli-record>something the CLI noted for itself</cli-record>'));
  turn.emit(initMessage('native-1'));
  turn.emit(assistantText('Looking at that.'));
  await waitFor(() => runner._getProcess()?.activeCtx?.kind === 'continuation', { label: 'continuation open' });
  assert.equal(runner._getProcess().pendingDelivered.length, 1, 'q-2 still waits unattached');

  await waitFor(() => turn.closed, { label: 'the CLI is stopped after window and grace' });
  assert.equal(await waiting, false, 'handed back');
  assert.deepEqual(requeuesOf(stub, 'q-2').map((call) => call.body.class), ['steering-held']);
  assert.equal(responsesOf(stub, 'q-2').length, 0);
  const [continuation] = responsesOf(stub, 'cont-1');
  assert.equal(continuation.body.terminalError.code, 'turn-stalled');
  await settled(runner);
});

test('a context opened for a question card between turns is not ended for the CLI being quiet', async () => {
  // A background agent asks while no turn runs. The card's context has no
  // turn of the CLI behind it: an interrupt would end nothing, and the grace
  // would stop an idle CLI that works.
  const calls = [];
  const api = async (method, routePath, body) => {
    calls.push({ method, routePath, body });
    if (routePath === '/api/continuation-turn') return { messageId: 'cont-1', attemptId: 'attempt-cont-1' };
    if (routePath === '/api/relay-question') return { question: { id: 'rq-1' } };
    if (routePath === '/api/relay-question/rq-1') return { question: { id: 'rq-1', status: 'answered', answer: 'option A' } };
    return { ok: true };
  };
  const { turns, spawns, startImpl } = abortableTurns();
  const runner = makeRunner({
    stub: { api },
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 40, tool: 40 },
    interruptGraceMs: 40,
    askUserBridgeOptions: { questionPollMs: 5 },
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(userReplay('hello'));
  turns[0].emit(backgroundTasksMessage([{ task_id: 'agent-1', task_type: 'local_agent', description: 'research' }]));
  turns[0].emit(resultMessage('Started.', 'native-1'));
  assert.equal(await first, true);

  const decision = await spawns[0].canUseTool('AskUserQuestion', {
    questions: [{ question: 'Proceed?', options: [{ label: 'option A' }, { label: 'option B' }] }],
  }, {});
  assert.equal(decision.behavior, 'allow');
  assert.equal(runner._getProcess().activeCtx?.kind, 'continuation', 'the card got a row of its own');
  await tick(200);
  assert.equal(turns[0].interrupts, 0, 'no turn to interrupt');
  assert.equal(turns[0].closed, false);

  // Once the main agent works under it, it is a turn like any other.
  turns[0].emit(backgroundTasksMessage([]));
  turns[0].emit(taskNotificationReplay());
  await waitFor(() => turns[0].interrupts === 1, { label: 'a quiet turn again' });
  turns[0].emit(interruptedResult());
  await waitFor(() => !runner._getProcess()?.activeCtx, { label: 'continuation closed' });
  turns[0].endInput();
  await settled(runner);
});

test('with background tasks in the CLI, steered messages it opens no turn for settle as stopped and the CLI stays', async () => {
  // The CLI obeyed the interrupt. Stopping it for the messages it did not
  // pick up would end its background tasks, after a note that said it stays.
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns();
  const lines = [];
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 60, tool: 5_000 },
    steeredFoldGraceMs: 30,
    dbg: (...parts) => lines.push(parts.join(' ')),
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(userReplay('hello'));
  turns[0].emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'suite' }]));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  const steer = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'and this' } });
  await waitFor(() => runner._getProcess()?.pendingDelivered.length === 1, { label: 'steer pushed' });
  await waitFor(() => turns[0].interrupts === 1, { label: 'the quiet turn is interrupted' });
  turns[0].emit(interruptedResult());
  assert.equal(await first, true);
  assert.doesNotMatch(responsesOf(stub, 'q-1')[0].body.text, /did not end the turn/);

  assert.equal(await steer, true);
  const [marker] = responsesOf(stub, 'q-2');
  assert.equal(marker.body.kind, 'stopped', 'unanswered, with Resend');
  assert.match(marker.body.text, /Stopped with the turn — not answered/);
  assert.equal(requeuesOf(stub, 'q-2').length, 0);
  assert.ok(lines.some((line) => /settling it as stopped.*background tasks kept: 1/.test(line)));
  await tick(60);
  assert.equal(turns[0].closed, false, 'the CLI is not stopped');
  assert.equal(turns[0].endInputCalls, 0, 'nor released');
  assert.equal(runner._getProcess().liveTasks.size, 1, 'its background task goes on');
  turns[0].emit(backgroundTasksMessage([]));
  turns[0].endInput();
  await settled(runner);
});

test('a Stop the CLI acknowledges without ending the turn stops the CLI, and the next message runs on a new one', async () => {
  // The second half of 2026-11-18: 0.4 s after the Stop the CLI sent one
  // system message and no result. The row was shown as stopped, the context
  // stayed open, and the three messages behind it never ran.
  const stub = makeApiStub();
  const { turns, spawns, startImpl } = abortableTurns();
  const { controlPoller, getAbort } = abortCapturingPoller();
  const lines = [];
  const runner = makeRunner({
    stub,
    startImpl,
    controlPoller,
    lifecyclePollMs: 5,
    // The quiet-turn watchdog is off: this is the Stop's own bound.
    quietTurnWindowsMs: { model: 0, tool: 0 },
    interruptGraceMs: 60,
    dbg: (...parts) => lines.push(parts.join(' ')),
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(userReplay('hello'));
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'q-1 is live' });
  const steer = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'steered before the Stop' } });
  await waitFor(() => runner._getProcess()?.pendingDelivered.length === 1, { label: 'steer pushed' });

  await getAbort()();
  assert.equal(turns[0].interrupts, 1);
  turns[0].emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
  await tick(20);
  assert.equal(runner.isDeliveryHeld(), true, 'held while the CLI may still end the turn');
  assert.equal(turns[0].closed, false, 'not stopped inside the grace');

  await waitFor(() => turns[0].closed, { label: 'the CLI is stopped after the grace' });
  assert.equal(await first, true);
  assert.equal(await steer, true);
  await settled(runner);
  assert.ok(lines.some((line) => /did not end the interrupted turn within/.test(line)));
  // The Stop owns the stopped row; the steer went with the turn, as it does
  // when the CLI ends a stopped turn itself.
  assert.equal(responsesOf(stub, 'q-1').length, 0);
  assert.equal(responsesOf(stub, 'q-2')[0].body.kind, 'stopped');
  assert.equal(requeuesOf(stub, 'q-2').length, 0);

  // The next message is neither held nor pushed into the dead process.
  assert.equal(runner.isDeliveryHeld(), false);
  const next = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', text: 'after the Stop' } });
  await waitFor(() => turns.length === 2, { label: 'a new CLI' });
  assert.equal(spawns[1].resume, 'native-1', 'on the same session');
  assert.equal(turns[0].pushed.length, 2, 'nothing more went to the stopped CLI');
  turns[1].emit(initMessage('native-1'));
  turns[1].emit(userReplay('after the Stop'));
  turns[1].emit(resultMessage('Running again.', 'native-1'));
  assert.equal(await next, true);
  assert.equal(responsesOf(stub, 'q-3')[0].body.text, 'Running again.');
  turns[1].endInput();
  await settled(runner);
});

test('a follow-up turn of stopped steers that the CLI never ends stops the CLI too', async () => {
  // The Stop guard interrupts the turn the CLI opens for stopped steers at
  // its init. That turn has no context of its own, and a CLI that does not
  // end it would hold the session like an unended stopped turn.
  const stub = makeApiStub();
  const turn = scriptedTurn();
  const { getAbort, controlPoller } = abortCapturingPoller();
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      params.abortController.signal.addEventListener('abort', () => turn.close());
      return turn;
    },
    controlPoller,
    steeredFoldGraceMs: 30,
    lifecyclePollMs: 5,
    stopFollowUpWindowMs: 500,
    interruptGraceMs: 60,
  });

  const [second] = await stopTurnWithSteers(runner, turn, getAbort, ['and then X']);
  turn.emit(initMessage('native-1'));
  await waitFor(() => turn.interrupts === 2, { label: 'the follow-up turn is interrupted' });
  assert.equal(turn.closed, false, 'not stopped inside the grace');
  await waitFor(() => turn.closed, { label: 'the CLI is stopped after the grace' });
  assert.equal(await second, true);
  assert.equal(responsesOf(stub, 'q-2')[0].body.kind, 'stopped');
  await settled(runner);
  assert.equal(runner.isDeliveryHeld(), false);
});

test('a message pushed to a CLI that says nothing more is handed back and runs on a new CLI, once', async () => {
  // Between turns there is no turn to watch. A CLI that hangs there (live: a
  // suspended one) used to fail the row after the timeout and stay, so every
  // later message waited the timeout out and failed the same way.
  const stub = makeApiStub();
  const { turns, spawns, startImpl } = abortableTurns();
  const lines = [];
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    pendingDeliveredTimeoutMs: 60,
    dbg: (...parts) => lines.push(parts.join(' ')),
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);

  // q-2 reaches the idle CLI, which never speaks again.
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'second question' } });
  await waitFor(() => turns[0].pushed.length === 2, { label: 'q-2 pushed' });
  assert.equal(await second, false, 'handed back, not failed');
  assert.equal(turns[0].closed, true, 'the silent CLI is stopped');
  assert.deepEqual(requeuesOf(stub, 'q-2').map((call) => call.body.class), ['steering-held']);
  assert.equal(responsesOf(stub, 'q-2').length, 0);
  assert.ok(lines.some((line) => /the CLI has said nothing since a message was pushed; stopping it q-2/.test(line)));
  await settled(runner);
  assert.deepEqual(runner.getActiveQueueMessageIds(), []);

  // The relay delivers again. Another message runs first on the new CLI, so
  // that q-2 once more reaches a CLI that is up, and this one hangs too.
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3', text: 'third question' } });
  await waitFor(() => turns.length === 2, { label: 'a new CLI' });
  assert.equal(spawns[1].resume, 'native-1', 'on the same session');
  turns[1].emit(initMessage('native-1'));
  turns[1].emit(userReplay('third question'));
  turns[1].emit(resultMessage('third answer', 'native-1'));
  assert.equal(await third, true);
  assert.equal(responsesOf(stub, 'q-3')[0].body.text, 'third answer');

  const again = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'second question' } });
  await waitFor(() => turns[1].pushed.length === 2, { label: 'q-2 pushed again' });
  assert.equal(await again, true, 'no second round: the row fails as it always did');
  const [failure] = responsesOf(stub, 'q-2');
  assert.match(failure.body.terminalError.message, /never opened a turn for this message/);
  assert.equal(requeuesOf(stub, 'q-2').length, 1, 'handed back once only');
  assert.equal(turns[1].closed, true, 'a silent CLI is not kept either way');
  await settled(runner);
});

test('a CLI that spoke after the push and then dropped the message is kept, and the row fails as before', async () => {
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns();
  const runner = makeRunner({ stub, startImpl, lifecyclePollMs: 5, pendingDeliveredTimeoutMs: 60 });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(resultMessage('first answer', 'native-1'));
  assert.equal(await first, true);

  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', text: 'second question' } });
  await waitFor(() => turns[0].pushed.length === 2, { label: 'q-2 pushed' });
  // A sign of life, but no turn for q-2.
  turns[0].emit({ type: 'system', subtype: 'status', status: null });
  assert.equal(await second, true);
  assert.match(responsesOf(stub, 'q-2')[0].body.terminalError.message, /never opened a turn for this message/);
  assert.equal(requeuesOf(stub, 'q-2').length, 0);
  assert.equal(turns[0].closed, false, 'the CLI stays');
  turns[0].endInput();
  await settled(runner);
});

test('on Windows a stopped CLI takes its process tree with it, and its own echo is not logged as a failure', async () => {
  // The abort ends claude.exe alone there; a build or a dev server it had
  // started would run on. The interrupt the CLI never answered rejects when
  // the CLI is stopped: that is the stop itself, not a second failure.
  const stub = makeApiStub();
  const { controlPoller, getAbort } = abortCapturingPoller();
  const lines = [];
  const killed = [];
  let turn = null;
  let releaseKill = null;
  const runner = makeRunner({
    stub,
    controlPoller,
    startImpl: (params) => {
      turn = scriptedTurn();
      turn.cliPid = () => 4242;
      const { signal } = params.abortController;
      signal.addEventListener('abort', () => turn.close());
      turn.interrupt = () => new Promise((resolve, reject) => {
        turn.interrupts += 1;
        signal.addEventListener('abort', () => reject(new Error('Operation aborted')));
      });
      return turn;
    },
    platform: 'win32',
    killCliTreeImpl: (pid) => new Promise((resolve) => {
      killed.push({ pid, cliClosed: turn.closed });
      releaseKill = () => resolve(true);
    }),
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 0, tool: 0 },
    interruptGraceMs: 40,
    dbg: (...parts) => lines.push(parts.join(' ')),
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  await waitFor(() => getAbort(), { label: 'abort control wired' });
  const stopped = getAbort()();
  await waitFor(() => killed.length === 1, { label: 'the tree is ended after the grace' });
  assert.deepEqual(killed, [{ pid: 4242, cliClosed: false }], 'before the abort, while the CLI still leads to its children');
  await tick(30);
  assert.equal(turn.closed, false, 'the abort waits for the tree');
  assert.equal(killed.length, 1, 'once');

  releaseKill();
  await waitFor(() => turn.closed, { label: 'then the abort' });
  await stopped;
  assert.equal(await first, true);
  await settled(runner);
  assert.equal(lines.some((line) => /interrupt failed, aborting process/.test(line)), false);
});

test('the quiet turn\'s interrupt ending with the worker\'s own stop is not logged as a failure', async () => {
  const stub = makeApiStub();
  const lines = [];
  let turn = null;
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      turn = scriptedTurn();
      const { signal } = params.abortController;
      signal.addEventListener('abort', () => turn.close());
      turn.interrupt = () => new Promise((resolve, reject) => {
        turn.interrupts += 1;
        signal.addEventListener('abort', () => reject(new Error('Operation aborted')));
      });
      return turn;
    },
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 60, tool: 5_000 },
    interruptGraceMs: 40,
    dbg: (...parts) => lines.push(parts.join(' ')),
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(userReplay('hello'));
  await waitFor(() => turn.closed, { label: 'the CLI is stopped after window and grace' });
  assert.equal(await first, true);
  await settled(runner);
  await tick(20);
  assert.ok(lines.some((line) => /did not end the interrupted turn within/.test(line)));
  assert.equal(lines.some((line) => /interrupt of the quiet turn failed/.test(line)), false);
  assert.equal(responsesOf(stub, 'q-1')[0].body.terminalError.code, 'turn-stalled');
});

test('a stopped turn the CLI ends inside the grace keeps its process', async () => {
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns();
  const { controlPoller, getAbort } = abortCapturingPoller();
  const runner = makeRunner({ stub, startImpl, controlPoller, lifecyclePollMs: 5, interruptGraceMs: 40 });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(userReplay('hello'));
  await waitFor(() => getAbort(), { label: 'abort control wired' });
  await getAbort()();
  turns[0].emit(interruptedResult());
  assert.equal(await first, true);
  await tick(120);
  assert.equal(turns[0].closed, false, 'the grace ended with the turn');
  assert.ok(runner._getProcess());
  turns[0].endInput();
  await settled(runner);
});

test('an API retry holds the quiet clock for the wait it announces', async () => {
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns({ echoPushes: true });
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 40, tool: 5_000 },
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(apiRetryMessage(1, 300));
  await tick(200);
  assert.equal(turns[0].interrupts, 0, 'silent by its own announcement');
  // The wait is over and the CLI says nothing more: now the window counts.
  await waitFor(() => turns[0].interrupts === 1, { label: 'ended after the announced wait and the window' });
  turns[0].emit(interruptedResult());
  assert.equal(await pending, true);
  await settled(runner);
});

test('a relay tool call the worker is waiting on holds the quiet clock', async () => {
  let releaseTool = null;
  const stub = makeApiStub({
    routeResponses: {
      '/api/remote-relays/tool': () => new Promise((resolve) => { releaseTool = () => resolve({ ok: true }); }),
    },
  });
  const { turns, spawns, startImpl } = abortableTurns({ echoPushes: true });
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 40, tool: 40 },
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(toolUse('tool-1', 'mcp__relay__relay_tool'));
  // The CLI's relay tools reach the relay through the helper the spawn got.
  const call = spawns[0].api('POST', '/api/remote-relays/tool', { action: 'wait' });
  await waitFor(() => releaseTool, { label: 'the tool call is open' });
  await tick(150);
  assert.equal(turns[0].interrupts, 0, 'the silence is the worker waiting on the relay');

  releaseTool();
  assert.deepEqual(await call, { ok: true });
  turns[0].emit(toolResult('tool-1'));
  turns[0].emit(resultMessage('Done.', 'native-1'));
  assert.equal(await pending, true);
  assert.ok(!responsesOf(stub, 'q-1')[0].body.terminalError);
  turns[0].endInput();
  await settled(runner);
});

test('a compaction holds the quiet clock', async () => {
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns({ echoPushes: true });
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 40, tool: 5_000 },
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(assistantText('Working.'));
  turns[0].emit(compactingStatusMessage());
  await tick(150);
  assert.equal(turns[0].interrupts, 0);
  turns[0].emit(compactBoundaryMessage());
  turns[0].emit(resultMessage('Done.', 'native-1'));
  assert.equal(await pending, true);
  assert.ok(!responsesOf(stub, 'q-1')[0].body.terminalError);
  turns[0].endInput();
  await settled(runner);
});

test('an open question card holds the quiet clock', async () => {
  const calls = [];
  let questionPolls = 0;
  const api = async (method, routePath, body) => {
    calls.push({ method, routePath, body });
    if (routePath === '/api/relay-question') return { question: { id: 'rq-1' } };
    if (routePath === '/api/relay-question/rq-1') {
      questionPolls += 1;
      return { question: { id: 'rq-1', status: questionPolls >= 15 ? 'answered' : 'pending', answer: 'option A' } };
    }
    return { ok: true };
  };
  const { turns, spawns, startImpl } = abortableTurns();
  const runner = makeRunner({
    stub: { api },
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 40, tool: 40 },
    askUserBridgeOptions: { questionPollMs: 10 },
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(userReplay('hello'));
  await waitFor(() => runner._getProcess()?.activeCtx, { label: 'turn open' });
  const decision = await spawns[0].canUseTool('AskUserQuestion', {
    questions: [{ question: 'Proceed?', options: [{ label: 'option A' }, { label: 'option B' }] }],
  }, {});
  assert.equal(decision.behavior, 'allow');
  assert.ok(questionPolls >= 15, 'the card stayed open well past the window');
  assert.equal(turns[0].interrupts, 0, 'a person deciding is not a quiet CLI');
  turns[0].emit(resultMessage('acted on option A', 'native-1'));
  assert.equal(await pending, true);
  turns[0].endInput();
  await settled(runner);
});

test('time the host slept is not counted as the CLI being quiet', async () => {
  // Seven healthy turns were open across a suspend; each spoke within
  // two seconds of the wake. A wall clock that jumped must not end them.
  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns({ echoPushes: true });
  const lines = [];
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 600, tool: 5_000 },
    clockJumpMs: 150,
    dbg: (...parts) => lines.push(parts.join(' ')),
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(assistantText('Working.'));
  await waitFor(() => runner._getProcess()?.activeCtx, { label: 'turn open' });
  await tick(20);
  // No timer of this process runs for longer than the window, as in a sleep.
  const wake = Date.now() + 750;
  while (Date.now() < wake) { /* blocked */ }
  await tick(40);
  assert.ok(lines.some((line) => /passed between two lifecycle ticks/.test(line)), 'the jump is noticed');
  assert.equal(turns[0].interrupts, 0, 'the turn is not ended on the wake');
  assert.equal(lines.filter((line) => /running turn quiet for/.test(line)).length, 0);

  // Awake and still silent for the whole window: now it is the CLI.
  await waitFor(() => turns[0].interrupts === 1, { label: 'ended after a full window awake' });
  turns[0].emit(interruptedResult());
  assert.equal(await pending, true);
  await settled(runner);
});

test('a wall clock set back does not postpone the quiet-turn check', async (t) => {
  const realNow = Date.now;
  let offsetMs = 0;
  Date.now = () => realNow() + offsetMs;
  t.after(() => { Date.now = realNow; });

  const stub = makeApiStub();
  const { turns, startImpl } = abortableTurns({ echoPushes: true });
  const lines = [];
  const runner = makeRunner({
    stub,
    startImpl,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 80, tool: 5_000 },
    dbg: (...parts) => lines.push(parts.join(' ')),
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  // An announced wait far beyond its cap, held at one hour.
  turns[0].emit(apiRetryMessage(1, 10 * 3_600_000));
  await waitFor(() => runner._getProcess()?.quietHoldUntil > Date.now(), { label: 'retry wait held' });

  // Two hours back: counted from the old time, the hold would now last three
  // hours and the silence would not start counting for two.
  offsetMs = -2 * 3_600_000;
  await waitFor(() => lines.some((line) => /the wall clock went back 7200s/.test(line)), { label: 'the jump back is noticed' });
  const proc = runner._getProcess();
  assert.ok(proc.quietHoldUntil <= Date.now() + 3_600_000, 'the retry wait is at most its cap from now');
  assert.ok(proc.liveness.quietMs() < 1_000, 'the silence counts from now');

  // With the announced wait over, the window runs as usual.
  proc.quietHoldUntil = 0;
  await waitFor(() => turns[0].interrupts === 1, { label: 'ended one window after the jump' });
  turns[0].emit(interruptedResult());
  assert.equal(await pending, true);
  await settled(runner);
});

test('a tool that runs in silence is given the tool window, not the model one', async () => {
  const stub = makeApiStub();
  const turn = scriptedTurn({ echoPushes: true });
  const lines = [];
  const runner = makeRunner({
    stub,
    startImpl: () => turn,
    lifecyclePollMs: 5,
    quietTurnWindowsMs: { model: 30, tool: 5_000 },
    dbg: (...parts) => lines.push(parts.join(' ')),
  });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(toolUse('tool-1'));
  await tick(120);
  assert.equal(lines.filter((line) => /running turn quiet for/.test(line)).length, 0);
  assert.equal(turn.interrupts, 0);

  // The tool returns and the model stays silent: now it is the model's window.
  turn.emit(toolResult('tool-1'));
  await waitFor(() => turn.interrupts === 1, { label: 'quiet model request ended' });
  assert.match(lines.find((line) => /running turn quiet for/.test(line)), /tools=0/);

  turn.emit(interruptedResult());
  assert.equal(await pending, true);
  assert.match(responsesOf(stub, 'q-1')[0].body.text, /sent nothing for \d+s/);
  await settled(runner);
});

test('the commit attribution reaches the spawn and follows the delivery when it changes', async () => {
  const stub = makeApiStub();
  const capturedSpawns = [];
  const turn = scriptedTurn({ echoPushes: true });
  const flagCalls = [];
  turn.applyFlagSettings = async (settings) => { flagCalls.push(settings); };
  const oar = { commit: 'Co-authored-by: Open Agent Relay (Claude Sonnet 5) <no-reply@oar.sh>', pr: '🤖 Generated with [Open Agent Relay](https://oar.sh)', sessionUrl: false };
  const renamed = { ...oar, commit: 'Co-authored-by: Open Agent Relay (Claude Opus 5.5) <no-reply@oar.sh>' };
  let delivered = oar;
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      capturedSpawns.push(params);
      return turn;
    },
    getAttribution: () => delivered,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('first', 'native-1'));
  assert.equal(await first, true);
  assert.deepEqual(capturedSpawns[0].attribution, oar, 'the spawn carries the attribution');
  assert.deepEqual(flagCalls, [], 'a spawn-time attribution needs no flag-settings call');

  // The same value again (a fresh object with the same text): nothing is sent.
  delivered = { ...oar };
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(resultMessage('second', 'native-1'));
  assert.equal(await second, true);
  assert.equal(flagCalls.length, 0);

  // A model switch renames the trailer: one flag-settings call.
  delivered = renamed;
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3' } });
  await waitFor(() => turn.pushed.length === 3, { label: 'third push' });
  turn.emit(resultMessage('third', 'native-1'));
  assert.equal(await third, true);
  assert.deepEqual(flagCalls, [{ attribution: renamed }]);

  // Off: the empty strings are pushed, not dropped.
  delivered = { commit: '', pr: '', sessionUrl: false };
  const fourth = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-4' } });
  await waitFor(() => turn.pushed.length === 4, { label: 'fourth push' });
  turn.emit(resultMessage('fourth', 'native-1'));
  assert.equal(await fourth, true);
  assert.deepEqual(flagCalls[1], { attribution: { commit: '', pr: '', sessionUrl: false } });

  turn.endInput();
  await settled(runner);
});

test('the background command limit is read at spawn and a later change waits for the next one', async () => {
  const stub = makeApiStub();
  const spawns = [];
  const turn = scriptedTurn({ echoPushes: true });
  let limitMs = 4 * 3_600_000;
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      spawns.push(params);
      return turn;
    },
    getBackgroundCommandLimitMs: () => limitMs,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('first', 'native-1'));
  assert.equal(await first, true);
  assert.equal(spawns[0].backgroundCommandLimitMs, 4 * 3_600_000);

  // The CLI reads its environment once; the running process keeps its limit.
  limitMs = 3_600_000;
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2' } });
  await waitFor(() => turn.pushed.length === 2, { label: 'second push' });
  turn.emit(resultMessage('second', 'native-1'));
  assert.equal(await second, true);
  assert.equal(spawns.length, 1, 'no respawn for a changed limit');

  turn.endInput();
  await settled(runner);
});

test('a runner without a limit getter spawns without one', async () => {
  const stub = makeApiStub();
  const spawns = [];
  const turn = scriptedTurn({ echoPushes: true });
  const runner = makeRunner({ stub, startImpl: (params) => { spawns.push(params); return turn; } });
  const pending = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('done', 'native-1'));
  assert.equal(await pending, true);
  assert.equal(spawns[0].backgroundCommandLimitMs, null);
  turn.endInput();
  await settled(runner);
});

test('back to vanilla means a fresh process without the key, taken when nothing is live', async () => {
  // A value the CLI was spawned with cannot be unset through the flag layer
  // (probe 2026-10-01), so the runner recycles the idle process instead.
  const stub = makeApiStub();
  const spawns = [];
  const turns = [];
  const flagCalls = [];
  const oar = { commit: 'Co-authored-by: Open Agent Relay (Claude Sonnet 5) <no-reply@oar.sh>', pr: 'x', sessionUrl: false };
  let delivered = oar;
  const runner = makeRunner({
    stub,
    startImpl: (params) => {
      spawns.push(params);
      const turn = scriptedTurn({ echoPushes: true });
      turn.applyFlagSettings = async (settings) => { flagCalls.push(settings); };
      turns.push(turn);
      return turn;
    },
    getAttribution: () => delivered,
  });

  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turns[0].emit(initMessage('native-1'));
  turns[0].emit(resultMessage('one', 'native-1'));
  assert.equal(await first, true);
  assert.deepEqual(spawns[0].attribution, oar);

  delivered = null;
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2' } });
  await waitFor(() => turns.length === 2, { label: 'recycled spawn' });
  assert.equal(turns[0].endInputCalls >= 1, true, 'the idle process is released');
  turns[1].emit(initMessage('native-1'));
  turns[1].emit(resultMessage('two', 'native-1'));
  assert.equal(await second, true);
  assert.equal(spawns[1].attribution, null, 'the new process carries no attribution key');
  assert.deepEqual(flagCalls, [], 'nothing was pushed through the flag layer');

  // With a live task the process survives; the old text stays until it is idle.
  delivered = oar;
  const third = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3' } });
  await waitFor(() => turns[1].pushed.length === 2, { label: 'third push' });
  turns[1].emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'suite' }]));
  turns[1].emit(resultMessage('three', 'native-1'));
  assert.equal(await third, true);
  assert.deepEqual(flagCalls, [{ attribution: oar }], 'a value is pushed live');
  delivered = null;
  const fourth = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-4' } });
  await waitFor(() => turns[1].pushed.length === 3, { label: 'fourth push on the same process' });
  turns[1].emit(resultMessage('four', 'native-1'));
  assert.equal(await fourth, true);
  assert.equal(spawns.length, 2, 'a task-holding process is not recycled for vanilla');
  turns[1].endInput();
  await settled(runner);
});

test('a vanilla session spawns without an attribution key', async () => {
  const stub = makeApiStub();
  const capturedSpawns = [];
  const turn = scriptedTurn({ echoPushes: true });
  const runner = makeRunner({
    stub,
    startImpl: (params) => { capturedSpawns.push(params); return turn; },
    getAttribution: () => null,
  });
  const first = runner.handlePendingPayload({ message: { ...baseMessage } });
  turn.emit(initMessage('native-1'));
  turn.emit(resultMessage('first', 'native-1'));
  assert.equal(await first, true);
  assert.equal(capturedSpawns[0].attribution, null);
  turn.endInput();
  await settled(runner);
});

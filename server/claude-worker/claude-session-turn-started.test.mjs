// The Claude runner tells the relay when a delivered turn began and when its
// first tool call started (shared/worker-runtime/turn-started.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  waitFor,
  makeApiStub,
  scriptedTurn,
  fakeTurn,
  initMessage,
  resultMessage,
  backgroundTasksMessage,
  taskNotificationMessage,
  userReplay,
  assistantText,
  baseMessage,
  makeRunner,
  settled,
} from './claude-session-test-harness.mjs';

function toolUse(id, name, input, parentToolUseId = null) {
  return {
    type: 'assistant',
    parent_tool_use_id: parentToolUseId,
    message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name, input }] },
  };
}

const reportsOf = (stub) => stub.calls.filter((call) => call.routePath === '/api/turn-started');

test('a delivered turn reports its start, then its first tool call once, under its attempt', async () => {
  const stub = makeApiStub();
  const runner = makeRunner({
    stub,
    startImpl: () => fakeTurn([
      initMessage('native-1'),
      assistantText('Looking.'),
      toolUse('tool-1', 'Read', { file_path: '/home/dev/a.txt' }),
      toolUse('tool-2', 'Agent', { description: 'Investigate', subagent_type: 'general-purpose' }),
      // The sub-agent's own tool call inside the turn.
      toolUse('tool-3', 'Bash', { command: 'ls' }, 'tool-2'),
      resultMessage('done', 'native-1'),
    ]),
  });

  await runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'attempt-1' } });
  await waitFor(() => reportsOf(stub).length >= 2, { label: 'both reports' });
  assert.deepEqual(reportsOf(stub).map((call) => call.body), [
    { messageId: 'q-1', attemptId: 'attempt-1', conversationId: 'conv-1' },
    { messageId: 'q-1', attemptId: 'attempt-1', conversationId: 'conv-1', toolStarted: true },
  ]);
  const toolReport = stub.calls.findIndex((call) => call.routePath === '/api/turn-started' && call.body.toolStarted);
  const firstToolLine = stub.calls.findIndex((call) => call.routePath === '/api/activity' && /^Tool \(/.test(call.body.text));
  assert.ok(toolReport >= 0 && toolReport < firstToolLine, 'the tool report goes out no later than the first tool line');
});

test('a redelivery the finished-turn store answers starts no turn and reports nothing', async () => {
  let relayDown = true;
  const stub = makeApiStub({
    routeResponses: {
      '/api/response': () => {
        if (relayDown) throw Object.assign(new Error('HTTP 500 /api/response: SQLITE_FULL'), { status: 500, detail: 'SQLITE_FULL' });
        return { ok: true };
      },
    },
  });
  const runner = makeRunner({
    stub,
    startImpl: () => fakeTurn([initMessage('native-1'), resultMessage('done', 'native-1')]),
  });
  await runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'attempt-1' } });
  const before = reportsOf(stub).length;
  assert.equal(before, 1, 'the delivered turn reported its start');
  relayDown = false;
  assert.equal(runner.finishedTurns.redeliver({ id: 'q-1', attemptId: 'attempt-2', conversationId: 'conv-1' }), true);
  await waitFor(() => stub.calls.some((call) => call.routePath === '/api/response' && call.body.attemptId === 'attempt-2'), { label: 'repost' });
  assert.equal(reportsOf(stub).length, before);
  runner.finishedTurns.stop();
});

test('a background continuation reports nothing, its tool calls included', async () => {
  const stub = makeApiStub({ continuationIds: ['cont-1'] });
  const turn = scriptedTurn();
  const runner = makeRunner({ stub, startImpl: () => turn });

  const pending = runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'attempt-1' } });
  turn.emit(initMessage('native-1'));
  turn.emit(backgroundTasksMessage([{ task_id: 'bash-1', task_type: 'local_bash', description: 'suite' }]));
  turn.emit(resultMessage('Started.', 'native-1'));
  assert.equal(await pending, true);

  turn.emit(backgroundTasksMessage([]));
  turn.emit(taskNotificationMessage('bash-1'));
  turn.emit(userReplay('<task-notification>bash-1 completed</task-notification>'));
  turn.emit(toolUse('tool-c', 'Bash', { command: 'cat log' }));
  turn.emit(assistantText('All passed.'));
  turn.emit(resultMessage('All passed.', 'native-1'));
  await waitFor(
    () => stub.calls.find((call) => call.routePath === '/api/response' && call.body.messageId === 'cont-1'),
    { label: 'continuation response' },
  );
  assert.deepEqual(reportsOf(stub).map((call) => call.body.messageId), ['q-1']);
  turn.endInput();
  await settled(runner);
});

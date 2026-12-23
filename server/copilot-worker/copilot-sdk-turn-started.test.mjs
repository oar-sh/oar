// The Copilot runner tells the relay when a delivered row's turn began and
// when its first tool call started (shared/worker-runtime/turn-started.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  baseMessage,
  createFakeCopilotClient,
  makeApiStub,
  makeRunner,
  waitFor,
} from './copilot-sdk-test-harness.mjs';

const userMessage = (messageId, delivery, content = '') => ({ type: 'user.message', data: { messageId, delivery, content } });
const assistantText = (messageId, content) => ({ type: 'assistant.message', data: { messageId, content } });
const toolStart = (toolCallId, extra = {}) => ({
  type: 'tool.execution_start',
  data: { toolCallId, toolName: 'view', arguments: { path: 'notes.md' } },
  ...extra,
});
const toolDone = (toolCallId, extra = {}) => ({
  type: 'tool.execution_complete',
  data: { toolCallId, success: true, result: { content: 'ok' } },
  ...extra,
});
const idle = () => ({ type: 'session.idle', data: { mode: 'interactive' } });
const reportsOf = (stub) => stub.bodiesFor('/api/turn-started');

/** A client whose Nth send replays `perSend[N](runtimeMessageId)`. */
function scriptedClient(perSend) {
  let sendIndex = 0;
  return createFakeCopilotClient({
    onSend: (session, _options, messageId) => {
      const script = perSend[sendIndex] || (() => []);
      sendIndex += 1;
      session.replay(typeof script === 'function' ? script(messageId) : script);
    },
  });
}

test('a delivered turn reports its start, then its first tool call once, under its attempt', async () => {
  const stub = makeApiStub();
  const client = scriptedClient([
    (id) => [
      userMessage(id, 'idle', 'hello'),
      toolStart('call-1'),
      toolDone('call-1'),
      toolStart('call-2'),
      toolDone('call-2'),
      assistantText('m1', 'Read both.'),
      idle(),
    ],
  ]);
  const { runner } = makeRunner({ stub, client });
  assert.equal(await runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'att-1' } }), true);
  assert.deepEqual(reportsOf(stub), [
    { messageId: 'q-1', attemptId: 'att-1', conversationId: 'conv-1' },
    { messageId: 'q-1', attemptId: 'att-1', conversationId: 'conv-1', toolStarted: true },
  ]);
  const toolReport = stub.calls.findIndex((call) => call.routePath === '/api/turn-started' && call.body.toolStarted);
  const firstToolLine = stub.calls.findIndex((call) => call.routePath === '/api/activity' && /^Tool \(/.test(call.body.text));
  assert.ok(toolReport >= 0 && (firstToolLine === -1 || toolReport < firstToolLine), 'the tool report goes out no later than the first tool line');
});

test('a sub-agent\'s tool call inside the turn counts as the first tool call', async () => {
  const stub = makeApiStub();
  const client = scriptedClient([
    (id) => [
      userMessage(id, 'idle', 'hello'),
      toolStart('call-s', { agentId: 'sub-1' }),
      toolDone('call-s', { agentId: 'sub-1' }),
      assistantText('m1', 'Done.'),
      idle(),
    ],
  ]);
  const { runner } = makeRunner({ stub, client });
  assert.equal(await runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'att-2' } }), true);
  assert.deepEqual(reportsOf(stub).map((body) => Boolean(body.toolStarted)), [false, true]);
});

test('a steered row reports its own start, and a tool after it took the prompt counts for it too', async () => {
  const stub = makeApiStub();
  const client = scriptedClient([
    (id) => [userMessage(id, 'idle', 'hello'), assistantText('m1', 'working on it')],
    (id) => [userMessage(id, 'steering', 'also X'), toolStart('call-3'), toolDone('call-3'), assistantText('m2', 'and X'), idle()],
  ]);
  const { runner } = makeRunner({ stub, client, queueLaneRefreshMs: 1, orphanGraceMs: 30 });
  const first = runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'att-1' } });
  await waitFor(() => client.session?.sends.length === 1, { label: 'first send' });
  await waitFor(() => runner.canAcceptSteering() === true, { label: 'turn live and steerable' });
  const second = runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2', attemptId: 'att-9' } });
  assert.equal(await first, true);
  assert.equal(await second, true);
  const reports = reportsOf(stub).map((body) => `${body.messageId}/${body.attemptId}${body.toolStarted ? ' tool' : ''}`);
  assert.deepEqual(reports.filter((line) => line.startsWith('q-2')), ['q-2/att-9', 'q-2/att-9 tool']);
  assert.ok(reports.includes('q-1/att-1 tool'), 'the row the run answers counts the tool as well');
  assert.equal(reports.length, new Set(reports).size, 'each report once');
});

test('a turn whose runtime never names the prompt still reports its start once the send is taken', async () => {
  const stub = makeApiStub();
  const client = scriptedClient([() => [assistantText('m1', 'Hello.'), idle()]]);
  const { runner } = makeRunner({ stub, client });
  assert.equal(await runner.handlePendingPayload({ message: { ...baseMessage, attemptId: 'att-4' } }), true);
  assert.deepEqual(reportsOf(stub), [{ messageId: 'q-1', attemptId: 'att-4', conversationId: 'conv-1' }]);
});

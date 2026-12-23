// The Claude Cloud runner tells the relay when a delivered turn began and when
// its first tool call started (shared/worker-runtime/turn-started.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';

import { claudeCloudMessageUuid } from './claude-cloud-session-process.mjs';
import {
  CONVERSATION_ID,
  assistantText,
  assistantToolUse,
  makeApi,
  makeCloud,
  makeRunner,
  relayMessage,
  sessionInit,
  toolResult,
  turnResult,
  userPrompt,
  waitFor,
} from './claude-cloud-test-harness.mjs';

test('a delivered cloud turn reports its start, then its first tool call once, under its attempt', async () => {
  const api = makeApi();
  const cloud = makeCloud();
  const { runner } = makeRunner({ api, cloud });
  const message = relayMessage();
  const done = runner.handlePendingPayload({ message });
  const [stream] = await waitFor(() => cloud.streams.length && cloud.streams, 'stream opened');
  stream.emit(
    userPrompt(1, 'Add a licence file', claudeCloudMessageUuid(message.id)),
    sessionInit(2),
    assistantText(3, 'I will add the file.'),
    assistantToolUse(4, 'Write', { file_path: 'LICENSE' }),
    toolResult(5, 'toolu_example_4'),
    assistantToolUse(6, 'Read', { file_path: 'LICENSE' }),
    toolResult(7, 'toolu_example_6'),
    turnResult(8, { result: 'Done.' }),
  );
  assert.equal(await done, true);
  assert.deepEqual(api.posts('/api/turn-started'), [
    { messageId: 'queue-message-1', attemptId: 'attempt-1', conversationId: CONVERSATION_ID },
    { messageId: 'queue-message-1', attemptId: 'attempt-1', conversationId: CONVERSATION_ID, toolStarted: true },
  ]);
  const order = api.calls.map((call) => (call.routePath === '/api/turn-started' && call.body.toolStarted ? 'tool-report' : `${call.routePath} ${call.body?.text || ''}`));
  assert.ok(order.indexOf('tool-report') < order.indexOf('/api/activity Tool (Write): LICENSE'));
  await runner.dispose();
});

test('a turn the cloud session started by itself reports nothing', async () => {
  const api = makeApi({ '/api/continuation-turn': (body) => ({ ok: true, messageId: `cont-${body.trigger}`, attemptId: 'attempt-c1' }) });
  const cloud = makeCloud();
  const { runner } = makeRunner({ api, cloud });
  const done = runner.handlePendingPayload({ message: relayMessage() });
  const [stream] = await waitFor(() => cloud.streams.length && cloud.streams, 'stream opened');
  stream.emit(sessionInit(1), assistantText(2, 'Done.'), turnResult(3, { result: 'Done.' }));
  assert.equal(await done, true);
  const delivered = api.posts('/api/turn-started').length;

  stream.emit(
    userPrompt(4, 'Hello from the browser'),
    sessionInit(5),
    assistantToolUse(6, 'Bash', { command: 'ls' }),
    toolResult(7, 'toolu_example_6'),
    turnResult(8, { result: 'Listed.' }),
  );
  await waitFor(() => api.posts('/api/response').length === 2, 'continuation answered');
  assert.equal(api.posts('/api/turn-started').length, delivered);
  assert.ok(api.posts('/api/turn-started').every((body) => body.messageId === 'queue-message-1'));
  await runner.dispose();
});

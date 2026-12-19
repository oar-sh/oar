import test from 'node:test';
import assert from 'node:assert/strict';

import { createPipelineBusTaps } from './pipeline-bus-taps.mjs';

// The relay-event hooks' side of the pipeline engine's bus: what each tap
// hands the bus, for the sessions the engine watches only.

const QUIET = { warn() {}, log() {} };

function setup(watched = ['conv-step']) {
  const taps = createPipelineBusTaps({ logger: QUIET });
  const heard = [];
  taps.use({ bus: { emit: (event) => heard.push(event) }, watches: (id) => watched.includes(id) });
  return { taps, heard };
}

test('nothing reaches the bus before it is set, nor for a session the engine does not watch', () => {
  const taps = createPipelineBusTaps({ logger: QUIET });
  assert.doesNotThrow(() => taps.turnEnd({ conversationId: 'conv-step', queueMessageId: 'q1' }));
  const { taps: wired, heard } = setup();
  wired.turnEnd({ conversationId: 'conv-other', queueMessageId: 'q1', replyText: 'hi' });
  wired.turnError({ conversationId: 'conv-other', kind: 'worker_died' });
  wired.taskEdge({ type: 'task_started', conversationId: 'conv-other', task: { id: 't1' } });
  wired.gone('conv-other');
  wired.absorbed({ conversationId: 'conv-other', queueMessageId: 'q0' });
  assert.deepEqual(heard, []);
});

test('a turn end carries its own row and the rows absorbed into it, once', () => {
  const { taps, heard } = setup();
  taps.absorbed({ conversationId: 'conv-step', queueMessageId: 'q-steer' });
  taps.turnEnd({ conversationId: 'conv-step', queueMessageId: 'q-host', replyText: 'done it', status: 'done' });
  taps.turnEnd({ conversationId: 'conv-step', queueMessageId: 'q-next', replyText: 'again' });
  assert.deepEqual(heard, [
    { kind: 'turn_end', conversationId: 'conv-step', queueMessageId: 'q-host', queueMessageIds: ['q-host', 'q-steer'], status: 'done', replyText: 'done it' },
    { kind: 'turn_end', conversationId: 'conv-step', queueMessageId: 'q-next', queueMessageIds: ['q-next'], status: 'done', replyText: 'again' },
  ]);
});

test('a usage-limit pause keeps the absorbed rows for the turn that goes on; another error takes them', () => {
  const { taps, heard } = setup();
  taps.absorbed({ conversationId: 'conv-step', queueMessageId: 'q-steer' });
  taps.turnError({ conversationId: 'conv-step', kind: 'usage_limit', message: 'limit', queueMessageId: 'q-host' });
  taps.turnError({ conversationId: 'conv-step', kind: 'worker_died', message: 'x'.repeat(1500), queueMessageId: 'q-host' });
  assert.deepEqual(heard.map((event) => event.queueMessageIds), [['q-host'], ['q-host', 'q-steer']]);
  assert.deepEqual(heard.map((event) => event.errorKind), ['usage_limit', 'worker_died']);
  assert.equal(heard[1].message.length, 1000);
});

test('task edges, a gone session and a compaction reach the bus; absorbed rows follow the move', () => {
  const watched = ['conv-step'];
  const { taps, heard } = setup(watched);
  taps.taskEdge({ type: 'task_finished', conversationId: 'conv-step', task: { id: 't1' } });
  taps.absorbed({ conversationId: 'conv-step', queueMessageId: 'q-steer' });
  taps.moved('conv-step', 'conv-next');
  watched.push('conv-next');
  taps.turnEnd({ conversationId: 'conv-next', queueMessageId: 'q-host' });
  taps.gone('conv-next', { deleted: true });
  assert.deepEqual(heard, [
    { kind: 'task_edge', conversationId: 'conv-step', type: 'task_finished', task: { id: 't1' } },
    { kind: 'session_moved', conversationId: 'conv-step', to: 'conv-next' },
    { kind: 'turn_end', conversationId: 'conv-next', queueMessageId: 'q-host', queueMessageIds: ['q-host', 'q-steer'], status: 'done', replyText: '' },
    { kind: 'session_gone', conversationId: 'conv-next', deleted: true },
  ]);
});

test('a bus that throws never breaks the relay path', () => {
  const taps = createPipelineBusTaps({ logger: QUIET });
  taps.use({ bus: { emit() { throw new Error('boom'); } }, watches: () => true });
  assert.doesNotThrow(() => taps.turnEnd({ conversationId: 'conv-step', queueMessageId: 'q1' }));
  taps.use({ bus: { emit() {} }, watches() { throw new Error('boom'); } });
  assert.doesNotThrow(() => taps.gone('conv-step'));
});

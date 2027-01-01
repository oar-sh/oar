// The image worker's runner: an operation row runs on the relay's execute
// route, a row without one on the generate route (its reply published here),
// a terminal failure is published and never requeued, an execute that did
// not get through is requeued, and a chat row is answered with the note.
// Every relay call is a stub; nothing leaves the process.
import test from 'node:test';
import assert from 'node:assert/strict';

import { IMAGE_CHAT_ONLY_NOTE, createImageSessionRunner, isImageWorkerRow } from './image-session-process.mjs';

function stubApi(handlers = {}) {
  const calls = [];
  const api = async (method, route, body, options) => {
    calls.push({ method, route, body, options });
    for (const [pattern, handler] of Object.entries(handlers)) {
      if (route === pattern || route.startsWith(pattern)) return handler(body);
    }
    return { ok: true };
  };
  return { api, calls };
}

function relayError(status, body) {
  const error = new Error(body?.error || `HTTP ${status}`);
  error.status = status;
  error.body = body;
  return error;
}

const qwenRow = (extra = {}) => ({
  id: 'q-1',
  conversationId: 'conv-1',
  attemptId: 'att-1',
  providerType: 'qwen',
  model: 'qwen-image-3.5',
  text: 'a lighthouse at dusk',
  ...extra,
});

function makeRunner(handlers) {
  const { api, calls } = stubApi(handlers);
  const runner = createImageSessionRunner({ api });
  return { runner, calls, responses: () => calls.filter((call) => call.route === '/api/response') };
}

test('isImageWorkerRow: Qwen rows on its image model or the default; never a chat model or another provider', () => {
  assert.equal(isImageWorkerRow(qwenRow()), true);
  assert.equal(isImageWorkerRow(qwenRow({ model: 'auto' })), true);
  assert.equal(isImageWorkerRow(qwenRow({ model: '' })), true);
  assert.equal(isImageWorkerRow(qwenRow({ model: 'gpt-5.4' })), false);
  assert.equal(isImageWorkerRow({ ...qwenRow(), providerType: 'github', model: 'gpt-5.4' }), false);
});

test('an operation row is executed on the relay with the attempt, as a long call; the relay publishes', async () => {
  const { runner, calls, responses } = makeRunner({
    '/api/image-operations/': () => ({ outcome: 'completed' }),
  });
  assert.equal(await runner.handlePendingPayload({ message: qwenRow({ imageOperationId: 'img_op_1' }) }), true);
  const execute = calls.find((call) => call.route === '/api/image-operations/img_op_1/execute');
  assert.ok(execute);
  assert.deepEqual(execute.body, { messageId: 'q-1' });
  assert.deepEqual(execute.options, { longCall: true });
  assert.equal(responses().length, 0, 'the execute route publishes the reply itself');
  assert.equal(calls.some((call) => call.route === '/api/requeue'), false);
  assert.equal(runner.isTurnActive(), false);
});

test('a row without an operation goes to the provider-neutral generate route and its images are published', async () => {
  const { runner, calls, responses } = makeRunner({
    '/api/images/generate': () => ({ generatedImages: [{ path: '/data/a.png' }], model: 'qwen-image-3.5', usage: { images: 1 } }),
  });
  await runner.handlePendingPayload({
    message: qwenRow({ imageOptions: { size: '1024x1024', count: 2, prompt_extend_mode: 'agent', seed: 7, quality: 'high' }, reasoningEffort: 'high' }),
  });
  const generate = calls.find((call) => call.route === '/api/images/generate');
  assert.equal(generate.body.provider, 'qwen');
  assert.equal(generate.body.model, 'qwen-image-3.5');
  assert.equal(generate.body.size, '1024x1024');
  assert.equal(generate.body.n, 2);
  assert.equal(generate.body.prompt_extend_mode, 'agent');
  assert.equal(generate.body.seed, 7);
  assert.equal('quality' in generate.body, false, 'Qwen has no quality');
  assert.equal(calls.some((call) => call.route === '/api/openai/images/generate'), false);
  const activity = calls.find((call) => call.route === '/api/activity');
  assert.match(activity.body.text, /Qwen Image/);
  assert.equal(activity.body.attemptId, 'att-1', 'the image line takes the attempt fence too');
  const [reply] = responses();
  assert.deepEqual(reply.body.generatedImages, [{ path: '/data/a.png' }]);
  assert.equal(reply.body.attemptId, 'att-1');
  assert.deepEqual(reply.body.imageUsage, { images: 1 });
});

test('a terminal failure is published with the relay\'s note and never requeued', async () => {
  const { runner, calls, responses } = makeRunner({
    '/api/images/generate': () => { throw relayError(429, { error: 'Qwen Image is rate limited; retry later.', code: 'image_provider_rate_limited' }); },
  });
  await runner.handlePendingPayload({ message: qwenRow() });
  const [reply] = responses();
  assert.equal(reply.body.text, 'Qwen Image is rate limited; retry later.');
  assert.equal(reply.body.terminalError.code, 'image-provider-rate-limited');
  assert.equal(reply.body.attemptId, 'att-1');
  assert.equal(calls.some((call) => call.route === '/api/requeue'), false);
});

test('an execute call that did not get through is requeued with the attempt', async () => {
  const { runner, calls, responses } = makeRunner({
    '/api/image-operations/': () => { throw relayError(500, { error: 'boom' }); },
  });
  await runner.handlePendingPayload({ message: qwenRow({ imageOperationId: 'img_op_2' }) });
  const requeue = calls.find((call) => call.route === '/api/requeue');
  assert.deepEqual(requeue.body, { messageId: 'q-1', attemptId: 'att-1' });
  assert.equal(responses().length, 0);
});

test('a chat row is answered with the terminal note and runs nothing', async () => {
  const { runner, calls, responses } = makeRunner({});
  assert.equal(await runner.handlePendingPayload({ message: qwenRow({ model: 'gpt-5.4' }) }), true);
  const [reply] = responses();
  assert.equal(reply.body.text, IMAGE_CHAT_ONLY_NOTE);
  assert.match(IMAGE_CHAT_ONLY_NOTE, /^This is a Qwen Image chat; it only makes images/);
  assert.equal(reply.body.terminalError.code, 'image-chat-only');
  assert.equal(calls.some((call) => /images|image-operations|requeue/.test(call.route)), false);
});

test('the heartbeat and the crash guard see the running image rows', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { runner } = makeRunner({ '/api/image-operations/': () => gate.then(() => ({ outcome: 'completed' })) });
  assert.equal(runner.getActiveQueueMessageId(), '');
  const running = runner.handlePendingPayload({ message: qwenRow({ imageOperationId: 'img_op_3' }) });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runner.getActiveQueueMessageId(), 'q-1');
  assert.deepEqual(runner.getActiveQueueAttempts(), [{ id: 'q-1', attemptId: 'att-1' }]);
  assert.equal(runner.isTurnActive(), true);
  // The same row again while it runs is owned already: nothing runs twice.
  assert.equal(await runner.handlePendingPayload({ message: qwenRow({ imageOperationId: 'img_op_3' }) }), true);
  release();
  await running;
  assert.equal(runner.getActiveQueueMessageId(), '');
  assert.deepEqual(runner.getActiveQueueAttempts(), []);
});

test('a delivery without a message is refused', async () => {
  const { runner } = makeRunner({});
  assert.equal(await runner.handlePendingPayload({}), false);
  assert.equal(await runner.handlePendingPayload(null), false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DIRECT_IMAGE_OUTCOMES,
  OPENAI_IMAGE_TERMINAL_CODE,
  isOpenAIImageTerminalError,
  runDirectOpenAIImageTurn,
  shouldUseDirectOpenAIImageApi,
} from './direct-openai-image.mjs';
import * as shared from './direct-image-turn.mjs';

const message = Object.freeze({
  id: 'q-7',
  conversationId: 'conv-7',
  relayMode: 'agent',
  text: 'a lighthouse at dusk',
  model: 'gpt-image-1',
  providerType: 'openai',
  providerModel: 'gpt-image-1',
  attachments: [],
});

function httpError(status, body) {
  const error = new Error(`HTTP ${status}`);
  error.status = status;
  error.detail = body?.error || '';
  error.body = body;
  return error;
}

function recordingApi(routes = {}) {
  const calls = [];
  async function api(method, routePath, body, options) {
    calls.push({ method, routePath, body, options });
    const handler = routes[routePath];
    if (typeof handler === 'function') return handler(body);
    return handler === undefined ? {} : handler;
  }
  api.calls = calls;
  api.bodyOf = (routePath) => calls.find((c) => c.routePath === routePath)?.body || null;
  return api;
}

test('only OpenAI image models take the direct path', () => {
  for (const model of ['gpt-image-1', 'gpt-image-2', 'GPT-IMAGE-2.5-preview', 'dall-e-3']) {
    assert.equal(shouldUseDirectOpenAIImageApi({ providerType: 'openai', providerModel: model }), true, model);
  }
  assert.equal(shouldUseDirectOpenAIImageApi({ providerType: 'openai', model: 'gpt-image-1' }), true);
  assert.equal(shouldUseDirectOpenAIImageApi({ providerType: 'openai', providerModel: 'gpt-5.4-mini' }), false);
  // A Copilot conversation never does, whatever the model is called.
  assert.equal(shouldUseDirectOpenAIImageApi({ providerType: 'github', providerModel: 'gpt-image-1' }), false);
  assert.equal(shouldUseDirectOpenAIImageApi({}), false);
  assert.equal(shouldUseDirectOpenAIImageApi(), false);
});

test('an image operation reports the outcome the execute route answered', async () => {
  for (const outcome of DIRECT_IMAGE_OUTCOMES) {
    const api = recordingApi({ '/api/image-operations/img_op_7/execute': { ok: true, outcome } });
    const result = await runDirectOpenAIImageTurn({
      api,
      message: { ...message, imageOperationId: 'img_op_7' },
      requestOptions: { longCall: true },
    });
    assert.deepEqual(result, { via: 'operation', outcome, usage: null });
    assert.equal(api.calls.length, 1);
    assert.deepEqual(api.calls[0].body, { messageId: 'q-7' });
    assert.deepEqual(api.calls[0].options, { longCall: true });
  }
});

test('an image operation the route already failed reads its outcome from the error body', async () => {
  const cases = [
    [httpError(409, { outcome: 'uncertain' }), 'uncertain'],
    [httpError(409, { outcome: 'terminal' }), 'terminal'],
    [httpError(503, { outcome: 'retryable' }), 'retryable'],
    [httpError(409, null), 'terminal'],
    [httpError(503, null), 'retryable'],
  ];
  for (const [error, outcome] of cases) {
    const api = recordingApi({ '/api/image-operations/img_op_7/execute': () => { throw error; } });
    const result = await runDirectOpenAIImageTurn({ api, message: { ...message, imageOperationId: 'img_op_7' } });
    assert.equal(result.outcome, outcome);
  }
});

test('an image operation that fails otherwise or answers an unknown outcome throws a plain error', async () => {
  const unreachable = recordingApi({ '/api/image-operations/img_op_7/execute': () => { throw httpError(500, { error: 'boom' }); } });
  await assert.rejects(
    runDirectOpenAIImageTurn({ api: unreachable, message: { ...message, imageOperationId: 'img_op_7' } }),
    (error) => error.status === 500 && !isOpenAIImageTerminalError(error),
  );
  const nonsense = recordingApi({ '/api/image-operations/img_op_7/execute': { outcome: 'perhaps' } });
  await assert.rejects(
    runDirectOpenAIImageTurn({ api: nonsense, message: { ...message, imageOperationId: 'img_op_7' } }),
    /invalid outcome/,
  );
});

test('the direct path generates, then publishes the images with the caller fields and the usage', async () => {
  const usage = { input_tokens: 12, output_tokens: 4160, total_tokens: 4172 };
  const api = recordingApi({
    '/api/openai/images/generate': {
      model: 'gpt-image-1',
      generatedImages: [{ data: 'aGVsbG8=', mimeType: 'image/png', name: 'a' }, { data: 'aGk=', mimeType: 'image/png', name: 'b' }],
      usage,
    },
  });
  const result = await runDirectOpenAIImageTurn({
    api,
    message: { ...message, reasoningEffort: 'medium', contextTier: '1536x1024' },
    responseFields: { attemptId: 'attempt-7' },
  });
  assert.deepEqual(result, { via: 'direct', outcome: 'completed', imageCount: 2, model: 'gpt-image-1', usage });
  assert.deepEqual(api.calls.map((c) => c.routePath), ['/api/activity', '/api/openai/images/generate', '/api/response']);
  const generate = api.bodyOf('/api/openai/images/generate');
  assert.equal(generate.quality, 'medium');
  assert.equal(generate.size, '1536x1024');
  const response = api.bodyOf('/api/response');
  assert.equal(response.text, '');
  assert.equal(response.generatedImages.length, 2);
  assert.equal(response.modelOrigin, 'manual');
  assert.equal(response.attemptId, 'attempt-7');
  assert.deepEqual(response.imageUsage, usage);
  assert.equal('imageNote' in response, false);
});

test('the relay\'s note on a second try goes with the published images', async () => {
  const note = 'The connection to OpenAI broke off on the first try; it was sent once more and the first try may have been billed as well.';
  const api = recordingApi({
    '/api/openai/images/generate': {
      model: 'gpt-image-1',
      generatedImages: [{ data: 'aGVsbG8=', mimeType: 'image/png', name: 'a' }],
      note,
    },
  });
  await runDirectOpenAIImageTurn({ api, message });
  assert.equal(api.bodyOf('/api/response').imageNote, note);
});

test('the direct path sends the turn\'s image options over the composer\'s fields', async () => {
  const api = recordingApi({ '/api/openai/images/generate': { generatedImages: [{ data: 'aGk=' }] } });
  await runDirectOpenAIImageTurn({
    api,
    message: {
      ...message,
      quality: 'low',
      size: '1024x1024',
      imageOptions: { size: '1536x1024', quality: 'high', count: 2, output_format: 'webp', background: 'transparent' },
    },
  });
  const generate = api.bodyOf('/api/openai/images/generate');
  assert.equal(generate.size, '1536x1024');
  assert.equal(generate.quality, 'high');
  assert.equal(generate.n, 2);
  assert.equal(generate.output_format, 'webp');
  assert.equal(generate.background, 'transparent');
});

test('every failure of the direct request is a terminal image error with the relay\'s note', async () => {
  const note = 'OpenAI refused the image request (400): Invalid image size.';
  const refused = recordingApi({
    '/api/openai/images/generate': () => { throw httpError(400, { error: note, code: 'IMAGE_PROVIDER_REJECTED', outcome: 'terminal' }); },
  });
  await assert.rejects(
    runDirectOpenAIImageTurn({ api: refused, message }),
    (error) => isOpenAIImageTerminalError(error)
      && error.code === OPENAI_IMAGE_TERMINAL_CODE
      && error.imageCode === 'image-provider-rejected'
      && error.message === note
      && error.status === 400,
  );
  assert.equal(refused.calls.some((c) => c.routePath === '/api/response'), false);

  // A 5xx the relay already retried once: no requeue either.
  const gateway = recordingApi({
    '/api/openai/images/generate': () => {
      throw httpError(502, { error: 'OpenAI answered 502 (tried twice); the request may have been billed; retry the message.', code: 'IMAGE_PROVIDER_UNAVAILABLE' });
    },
  });
  await assert.rejects(
    runDirectOpenAIImageTurn({ api: gateway, message }),
    (error) => isOpenAIImageTerminalError(error) && error.imageCode === 'image-provider-unavailable' && /may have been billed/.test(error.message),
  );
  assert.equal(gateway.calls.filter((c) => c.routePath === '/api/openai/images/generate').length, 1);

  // The call to the relay broke off while OpenAI may have been working.
  const cut = recordingApi({ '/api/openai/images/generate': () => { throw new Error('socket hang up'); } });
  await assert.rejects(
    runDirectOpenAIImageTurn({ api: cut, message }),
    (error) => isOpenAIImageTerminalError(error)
      && error.message === 'The relay did not finish the image request (socket hang up); the request may have been billed; retry the message.',
  );

  const empty = recordingApi({ '/api/openai/images/generate': { generatedImages: [] } });
  await assert.rejects(runDirectOpenAIImageTurn({ api: empty, message }), (error) => isOpenAIImageTerminalError(error) && /returned no images/.test(error.message));

  await assert.rejects(
    runDirectOpenAIImageTurn({ api: recordingApi(), message: { ...message, text: '  ' } }),
    (error) => isOpenAIImageTerminalError(error) && /missing prompt/.test(error.message),
  );
});

test('a reply the relay could not process is a terminal image error on the direct path, not a requeue', async () => {
  const api = recordingApi({
    '/api/openai/images/generate': () => {
      throw httpError(502, {
        error: 'The relay could not process the image OpenAI returned (Maximum call stack size exceeded). The generation was billed; the message was not retried.',
        code: 'IMAGE_REPLY_UNPROCESSED',
        relayProcessing: true,
      });
    },
  });
  await assert.rejects(
    () => runDirectOpenAIImageTurn({ api, message }),
    (error) => isOpenAIImageTerminalError(error)
      && error.status === 502
      && error.relayProcessing === true
      && error.imageCode === 'image-reply-unprocessed'
      && /could not process the image OpenAI returned \(Maximum call stack size exceeded\)/.test(error.message)
      && /The generation was billed; the message was not retried\./.test(error.message),
  );
  assert.equal(api.calls.some((c) => c.routePath === '/api/response'), false);
});

test('images that cannot be published are a terminal error: the billed request is not run again', async () => {
  const api = recordingApi({
    '/api/openai/images/generate': { generatedImages: [{ data: 'aGk=' }] },
    '/api/response': () => { throw httpError(500, { error: 'disk full' }); },
  });
  await assert.rejects(
    runDirectOpenAIImageTurn({ api, message }),
    (error) => isOpenAIImageTerminalError(error)
      && error.imageCode === 'image-finalization-uncertain'
      && /could not be saved \(disk full\)\. The generation was billed/.test(error.message),
  );
  assert.equal(api.calls.filter((c) => c.routePath === '/api/openai/images/generate').length, 1);
});

test('the old path is a shim: the same functions as direct-image-turn.mjs', () => {
  assert.equal(runDirectOpenAIImageTurn, shared.runDirectImageTurn);
  assert.equal(shouldUseDirectOpenAIImageApi, shared.shouldUseDirectOpenAIImageApi);
  assert.equal(isOpenAIImageTerminalError, shared.isImageTerminalError);
  assert.equal(OPENAI_IMAGE_TERMINAL_CODE, shared.IMAGE_TERMINAL_CODE);
  assert.equal(DIRECT_IMAGE_OUTCOMES, shared.DIRECT_IMAGE_OUTCOMES);
});

test('shouldUseDirectImageApi: OpenAI image models and every Qwen row', () => {
  assert.equal(shared.shouldUseDirectImageApi(message), true);
  assert.equal(shared.shouldUseDirectImageApi({ providerType: 'qwen', model: 'qwen-image-3.5' }), true);
  assert.equal(shared.shouldUseDirectImageApi({ providerType: 'qwen', model: 'gpt-5.4' }), true);
  assert.equal(shared.shouldUseDirectImageApi({ providerType: 'openai', model: 'gpt-5.4' }), false);
  assert.equal(shared.shouldUseDirectImageApi({ providerType: 'github', model: 'qwen-image-3.5' }), false);
  assert.equal(shared.directImageProviderLabel({ providerType: 'qwen' }), 'Qwen Image');
  assert.equal(shared.directImageProviderLabel(message), 'OpenAI');
});

test('a Qwen row without an operation: the neutral generate route with the provider, no quality, notes that name Qwen', async () => {
  const qwen = { ...message, providerType: 'qwen', model: 'auto', providerModel: '', imageOptions: { size: '1024x1024', quality: 'high', output_format: 'png' } };
  const api = recordingApi({ '/api/images/generate': { generatedImages: [{ path: '/data/q.png' }], model: 'qwen-image-3.5' } });
  const result = await shared.runDirectImageTurn({ api, message: qwen });
  assert.equal(result.model, 'qwen-image-3.5');
  const body = api.bodyOf('/api/images/generate');
  assert.equal(body.provider, 'qwen');
  assert.equal(body.model, 'qwen-image-3.5', 'an auto model takes the Qwen default');
  assert.equal('quality' in body, false);
  assert.equal('output_format' in body, false);
  assert.equal(api.bodyOf('/api/openai/images/generate'), null);
  assert.match(api.bodyOf('/api/activity').text, /Qwen Image/);
  const empty = recordingApi({ '/api/images/generate': { generatedImages: [] } });
  await assert.rejects(shared.runDirectImageTurn({ api: empty, message: qwen }), (error) => /^Qwen Image image API returned no images/.test(error.message));
});

test('createDirectImageTurnRunner publishes a terminal failure, requeues an execute that did not get through, and tracks its rows', async () => {
  const published = [];
  let changes = 0;
  const refused = recordingApi({ '/api/openai/images/generate': () => { throw httpError(400, { error: 'Your prompt was refused.', code: 'image_prompt_refused' }); } });
  const runner = shared.createDirectImageTurnRunner({
    api: refused,
    publishResponse: async (row, fields) => { published.push({ row, fields }); return 'published'; },
    onChange: () => { changes += 1; },
  });
  assert.equal(await runner.run({ ...message, attemptId: 'att-7' }), true);
  assert.equal(published.length, 1);
  assert.equal(published[0].fields.text, 'Your prompt was refused.');
  assert.equal(published[0].fields.terminalError.code, 'image-prompt-refused');
  assert.equal(refused.calls.some((call) => call.routePath === '/api/requeue'), false);
  assert.equal(changes, 2);
  assert.equal(runner.running.size, 0);

  const unreachable = recordingApi({ '/api/image-operations/img_op_9/execute': () => { throw httpError(500, {}); } });
  const requeuer = shared.createDirectImageTurnRunner({
    api: unreachable,
    publishResponse: async () => 'published',
    requeueFields: () => ({ toolStarted: true }),
  });
  await requeuer.run({ ...message, attemptId: 'att-9', imageOperationId: 'img_op_9' });
  assert.deepEqual(unreachable.bodyOf('/api/requeue'), { messageId: 'q-7', attemptId: 'att-9', toolStarted: true });
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { createOpenAIImageAdapter } from './image-provider-openai.mjs';

const SETTINGS = Object.freeze({ configured: true, apiKey: 'sk-example', baseUrl: 'https://images.example.test/v1/' });
const BODY = Object.freeze({ messageId: 'q-1', conversationId: 'c-1', model: 'gpt-image-1', prompt: 'a lighthouse', n: 1, size: 'auto', quality: 'auto', attachments: [] });

function stubFetch(t, reply = () => new Response(JSON.stringify({ data: [{ b64_json: 'AAAA' }] }), { status: 200 })) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return reply(url, init);
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

test('the adapter names the provider and refuses settings without a key or base URL', () => {
  assert.equal(createOpenAIImageAdapter().id, 'openai');
  assert.equal(createOpenAIImageAdapter().label, 'OpenAI');
  assert.deepEqual(createOpenAIImageAdapter({ getSettings: () => ({ configured: true, apiKey: ' ' }) }).resolveSettings(), {
    ok: false, status: 503, code: 'IMAGE_PROVIDER_NOT_CONFIGURED', error: 'Set the API key in Settings → Providers → OpenAI API',
  });
  assert.equal(createOpenAIImageAdapter({ getSettings: () => ({ configured: true, apiKey: 'sk-example', baseUrl: '' }) }).resolveSettings().error,
    'OpenAI base URL is not configured');
  assert.equal(createOpenAIImageAdapter({ getSettings: () => SETTINGS }).resolveSettings().settings, SETTINGS);
});

test('a generation goes to /images/generations as JSON, streamed for gpt-image, with the Idempotency-Key', async (t) => {
  const calls = stubFetch(t);
  const adapter = createOpenAIImageAdapter({ getSettings: () => SETTINGS, generateTimeoutMs: 1_234 });
  const { request } = adapter.resolveInputs(BODY);
  assert.equal(request.endpoint, '/images/generations');
  assert.equal(request.timeoutMs, 1_234);
  assert.equal(request.streaming, true);
  const sent = await adapter.send(request, { settings: SETTINGS, idempotencyKey: 'key-a' });
  assert.ok(sent.response);
  assert.equal(calls[0].url, 'https://images.example.test/v1/images/generations');
  assert.deepEqual(calls[0].init.headers, { Authorization: 'Bearer sk-example', 'Idempotency-Key': 'key-a', 'Content-Type': 'application/json' });
  const fields = JSON.parse(calls[0].init.body);
  assert.equal(fields.stream, true);
  assert.ok(fields.partial_images > 0);
});

test('a 400 that names streaming is resent once as the same try, without the stream fields and with its own key', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const calls = stubFetch(t);
  const adapter = createOpenAIImageAdapter({ getSettings: () => SETTINGS });
  const { request } = adapter.resolveInputs(BODY);
  assert.equal(adapter.resendSameTry({ kind: 'refused', status: 429, message: 'stream limit' }, request), false);
  assert.equal(adapter.resendSameTry({ kind: 'refused', status: 400, message: 'stream is not supported', streamed: true }, request), false);
  assert.equal(adapter.resendSameTry({ kind: 'refused', status: 400, message: 'Unknown parameter: partial_images' }, request), true);
  assert.equal(request.streaming, false);
  assert.equal(adapter.resendSameTry({ kind: 'refused', status: 400, message: 'stream is not supported' }, request), false);
  await adapter.send(request, { settings: SETTINGS, idempotencyKey: 'key-a', resent: true });
  assert.equal(calls[0].init.headers['Idempotency-Key'], 'key-a-nostream');
  assert.equal(JSON.parse(calls[0].init.body).stream, undefined);
});

test('a JSON reply is parsed into images and usage; a key in a refusal is scrubbed', async () => {
  const adapter = createOpenAIImageAdapter({ getSettings: () => SETTINGS });
  const { request } = adapter.resolveInputs({ ...BODY, model: 'dall-e-3' });
  assert.equal(request.streaming, false);
  const ok = await adapter.parse(new Response(JSON.stringify({ data: [{ b64_json: 'AAAA' }], usage: { total_tokens: 3 } }), { status: 200 }), { request });
  assert.equal(ok.ok, true);
  assert.equal(ok.generatedImages.length, 1);
  assert.deepEqual(ok.usage, { total_tokens: 3 });
  const refused = await adapter.parse(new Response(JSON.stringify({ error: { message: 'Incorrect API key provided: sk-example' } }), { status: 401 }), { request });
  assert.equal(refused.kind, 'refused');
  assert.doesNotMatch(adapter.scrubError(refused, { settings: SETTINGS }).message, /sk-example/);
});

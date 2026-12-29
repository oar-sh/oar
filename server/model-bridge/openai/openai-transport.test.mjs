import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createOpenAISdkTransport, OPENAI_STRIPPED_HEADERS } from './openai-transport.mjs';
import { loadAgentSdk } from '../../agent-sdk-loader.mjs';
import { listenOnFetchablePort } from '../../../tests/helpers/fetchable-port.mjs';

// The transport on the pinned openai SDK (the test copy: npm run test:sdks)
// against a loopback endpoint. The key is an obvious fake.
const KEY = ['sk', 'proj-FAKEFAKEFAKEFAKE0000wxyz'].join('-');

async function endpoint(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      handler(req, res, seen.length);
    });
  });
  await listenOnFetchablePort(server, '127.0.0.1');
  return { seen, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
}

const COMPLETED = { type: 'response.completed', response: { id: 'r', status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } };

async function drain(iterable) {
  const out = [];
  for await (const event of iterable) out.push(event);
  return out;
}

test('transport: the key as bearer, no platform headers, the host\'s OPENAI_* ignored', async () => {
  const saved = { ...process.env };
  process.env.OPENAI_BASE_URL = 'http://127.0.0.1:9/elsewhere';
  process.env.OPENAI_ORG_ID = 'org-example';
  process.env.OPENAI_PROJECT_ID = 'proj-example';
  // OPENAI_CUSTOM_HEADERS and OPENAI_LOG have no option that overrides
  // them: the worker deletes every OPENAI_* before the SDK loads
  // (takeModelBridgeWorkerEnv, bridge-claude-backend.test.mjs).
  const api = await endpoint((_req, res) => sse(res, [COMPLETED]));
  try {
    const transport = createOpenAISdkTransport({ apiKey: KEY, baseUrl: api.baseUrl, loadSdk: () => loadAgentSdk('openai') });
    const events = await drain(transport.stream({ model: 'gpt-6-luna', input: 'hi', stream: true, store: false }));
    assert.equal(events.at(-1).type, 'response.completed');
    assert.equal(api.seen.length, 1);
    const [call] = api.seen;
    assert.equal(call.method, 'POST');
    assert.equal(call.url, '/v1/responses');
    assert.equal(call.headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(Object.keys(call.headers).filter((name) => name.startsWith('x-stainless')), []);
    assert.equal('openai-organization' in call.headers, false);
    assert.equal('openai-project' in call.headers, false);
    assert.equal(OPENAI_STRIPPED_HEADERS.length >= 8, true);
  } finally {
    await api.close();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  }
});

test('transport: a 500 is not retried (maxRetries 0)', async () => {
  const api = await endpoint((_req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":{"message":"boom","type":"server_error"}}'); });
  try {
    const transport = createOpenAISdkTransport({ apiKey: KEY, baseUrl: api.baseUrl, loadSdk: () => loadAgentSdk('openai') });
    await assert.rejects(drain(transport.stream({ model: 'gpt-6-luna', input: 'hi', stream: true })), (error) => error?.status === 500);
    assert.equal(api.seen.length, 1);
  } finally {
    await api.close();
  }
});

test('transport: a stream that goes quiet ends with a 504 at the idle deadline', { timeout: 10_000 }, async (t) => {
  const api = await endpoint((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'r' } })}\n\n`);
    // and nothing more
  });
  t.after(() => api.close());
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    const transport = createOpenAISdkTransport({ apiKey: KEY, baseUrl: api.baseUrl, loadSdk: () => loadAgentSdk('openai'), idleTimeoutMs: 150 });
    await assert.rejects(drain(transport.stream({ model: 'gpt-6-luna', input: 'hi', stream: true })), (error) => error?.status === 504);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('transport: the caller\'s abort stops the call', { timeout: 10_000 }, async (t) => {
  const api = await endpoint(() => {});
  t.after(() => api.close());
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    const transport = createOpenAISdkTransport({ apiKey: KEY, baseUrl: api.baseUrl, loadSdk: () => loadAgentSdk('openai') });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(drain(transport.stream({ model: 'gpt-6-luna', input: 'hi', stream: true }, { signal: controller.signal })));
  } finally {
    clearTimeout(keepAlive);
  }
});

// A client that hangs up mid-stream: the bridge's signal must reach the SDK's
// call, so OpenAI's connection closes at once and the call stops billing.
test('transport: a client disconnect mid-stream closes the upstream call', { timeout: 10_000 }, async (t) => {
  let upstreamClosed = null;
  const api = await endpoint((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'r' } })}\n\n`);
    upstreamClosed = new Promise((resolve) => res.on('close', () => resolve('closed')));
  });
  t.after(() => api.close());
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    const transport = createOpenAISdkTransport({ apiKey: KEY, baseUrl: api.baseUrl, loadSdk: () => loadAgentSdk('openai') });
    const controller = new AbortController();
    const settled = (async () => {
      for await (const event of transport.stream({ model: 'gpt-6-luna', input: 'hi', stream: true }, { signal: controller.signal })) {
        if (event.type === 'response.created') controller.abort();
      }
    })().then(() => 'settled', () => 'settled');
    const late = (ms) => new Promise((resolve) => setTimeout(() => resolve('still open'), ms).unref());
    assert.equal(await Promise.race([settled, late(2000)]), 'settled', 'the stream ends on the abort');
    assert.equal(await Promise.race([upstreamClosed, late(2000)]), 'closed', 'the upstream connection closes');
  } finally {
    clearTimeout(keepAlive);
  }
});

// Quiet before any byte (no headers yet): the SDK's create() throws its abort
// error, which must still come out as the 504 the CLI retries.
test('transport: a vendor quiet before the stream exists ends with a 504 at the idle deadline', { timeout: 10_000 }, async (t) => {
  const api = await endpoint(() => {});
  t.after(() => api.close());
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    const transport = createOpenAISdkTransport({ apiKey: KEY, baseUrl: api.baseUrl, loadSdk: () => loadAgentSdk('openai'), idleTimeoutMs: 150 });
    await assert.rejects(drain(transport.stream({ model: 'gpt-6-luna', input: 'hi', stream: true })), (error) => error?.status === 504 && error?.type === 'timeout_error');
  } finally {
    clearTimeout(keepAlive);
  }
});

// No loadSdk named: the transport loads the pinned SDK through
// loadAgentSdk('openai') (here the test SDK folder), never the root package,
// which names no openai.
test('transport: by default the SDK comes from loadAgentSdk(\'openai\')', async () => {
  const api = await endpoint((_req, res) => sse(res, [COMPLETED]));
  try {
    const transport = createOpenAISdkTransport({ apiKey: KEY, baseUrl: api.baseUrl });
    const events = await drain(transport.stream({ model: 'gpt-6-luna', input: 'hi', stream: true, store: false }));
    assert.equal(events.at(-1).type, 'response.completed');
    assert.equal(api.seen.length, 1);
    const pinned = await loadAgentSdk('openai');
    assert.equal(typeof (pinned.OpenAI || pinned.default), 'function');
  } finally {
    await api.close();
  }
});

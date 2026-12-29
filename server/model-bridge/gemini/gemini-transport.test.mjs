import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createGeminiSdkTransport, geminiClientOptions, GEMINI_API_VERSION } from './gemini-transport.mjs';
import { mapGeminiError } from './gemini-adapter.mjs';
import { loadAgentSdk } from '../../agent-sdk-loader.mjs';
import { listenOnFetchablePort } from '../../../tests/helpers/fetchable-port.mjs';

// The transport on the pinned @google/genai SDK (the test copy: pnpm run
// test:sdks) against a loopback endpoint. The key is an obvious fake.
const KEY = ['AIza', 'FAKEFAKEFAKEFAKEFAKEFAKE0000wxyz123'].join('');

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
  return { seen, baseUrl: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
  res.end();
}

const DONE = { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 } };
const BODY = { model: 'gemini-3.5-flash-lite', contents: [{ role: 'user', parts: [{ text: 'hi' }] }], config: {} };

async function drain(iterable) {
  const out = [];
  for await (const event of iterable) out.push(event);
  return out;
}

const REDIRECTING_ENV = Object.freeze({
  GOOGLE_API_KEY: ['AIza', 'HOSTHOSTHOSTHOSTHOSTHOSTHOST0000abc'].join(''),
  GEMINI_API_KEY: ['AIza', 'HOSTHOSTHOSTHOSTHOSTHOSTHOST0000def'].join(''),
  GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:9/elsewhere',
  GOOGLE_GENAI_USE_VERTEXAI: 'true',
  GOOGLE_GENAI_API_VERSION: 'v1alpha',
  GOOGLE_CLOUD_PROJECT: 'example-project',
  GOOGLE_CLOUD_LOCATION: 'us-central1',
});

test('transport: the saved key in x-goog-api-key, the saved endpoint, v1beta; the host\'s GOOGLE_* and GEMINI_* change nothing', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, REDIRECTING_ENV);
  const api = await endpoint((_req, res) => sse(res, [DONE]));
  try {
    const transport = createGeminiSdkTransport({ apiKey: KEY, baseUrl: api.baseUrl, loadSdk: () => loadAgentSdk('gemini') });
    const chunks = await drain(transport.stream(BODY));
    assert.equal(chunks.at(-1).candidates[0].finishReason, 'STOP');
    assert.equal(api.seen.length, 1);
    const [call] = api.seen;
    assert.equal(call.method, 'POST');
    assert.equal(call.url, `/${GEMINI_API_VERSION}/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse`);
    assert.equal(call.headers['x-goog-api-key'], KEY);
    assert.equal('authorization' in call.headers, false, 'no bearer token (no ADC)');
    assert.equal('x-goog-user-project' in call.headers, false);
    const body = JSON.parse(call.body);
    assert.deepEqual(body.contents, BODY.contents);
    assert.equal(call.body.includes('HOSTHOST'), false);
  } finally {
    for (const key of Object.keys(REDIRECTING_ENV)) {
      if (Object.hasOwn(saved, key)) process.env[key] = saved[key];
      else delete process.env[key];
    }
    await api.close();
  }
});

test('transport: an empty key is refused before the SDK loads, whatever key the host has; nothing goes out', async () => {
  const saved = Object.fromEntries(Object.keys(REDIRECTING_ENV).map((name) => [name, process.env[name]]));
  Object.assign(process.env, REDIRECTING_ENV);
  let loaded = 0;
  try {
    for (const apiKey of ['', '   ', undefined, null]) {
      assert.throws(() => createGeminiSdkTransport({ apiKey, baseUrl: 'http://127.0.0.1:9', loadSdk: async () => { loaded += 1; return {}; } }), /gemini-api-key-not-configured/);
    }
    assert.throws(() => geminiClientOptions({ apiKey: KEY, baseUrl: '' }), /gemini-base-url-not-configured/);
    assert.equal(loaded, 0);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('transport: the client options name the key, vertexai false, the API version and the endpoint', () => {
  const options = geminiClientOptions({ apiKey: ` ${KEY} `, baseUrl: 'https://generativelanguage.googleapis.com' });
  assert.equal(options.apiKey, KEY);
  assert.equal(options.vertexai, false);
  assert.equal(options.apiVersion, 'v1beta');
  assert.equal(options.httpOptions.baseUrl, 'https://generativelanguage.googleapis.com');
  assert.equal('retryOptions' in options.httpOptions, false, 'no SDK retries: the CLI retries');
});

test('transport: thought signatures come through the SDK and go back out byte for byte', async () => {
  const signature = Buffer.from('opaque-signature-\u0000-bytes').toString('base64');
  const api = await endpoint((_req, res) => sse(res, [
    { candidates: [{ content: { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'Read', args: { file_path: 'a.txt' } }, thoughtSignature: signature }] }, finishReason: 'STOP' }] },
  ]));
  try {
    const transport = createGeminiSdkTransport({ apiKey: KEY, baseUrl: api.baseUrl, loadSdk: () => loadAgentSdk('gemini') });
    const [chunk] = await drain(transport.stream(BODY));
    assert.equal(chunk.candidates[0].content.parts[0].thoughtSignature, signature);
    await drain(transport.stream({ ...BODY, contents: [...BODY.contents, { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'Read', args: {} }, thoughtSignature: signature }] }] }));
    assert.equal(JSON.parse(api.seen[1].body).contents[1].parts[0].thoughtSignature, signature);
  } finally {
    await api.close();
  }
});

test('transport: an error answer throws with Google\'s status; a quiet stream is a 504', async () => {
  const api = await endpoint((_req, res, n) => {
    if (n === 1) {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 429, message: 'You exceeded your current quota.', status: 'RESOURCE_EXHAUSTED' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': open\n\n');
  });
  try {
    const transport = createGeminiSdkTransport({ apiKey: KEY, baseUrl: api.baseUrl, loadSdk: () => loadAgentSdk('gemini'), idleTimeoutMs: 200 });
    await assert.rejects(drain(transport.stream(BODY)), (error) => error.status === 429 && /RESOURCE_EXHAUSTED|quota/.test(error.message));
    assert.equal(api.seen.length, 1, 'no retry inside the SDK');
    await assert.rejects(drain(transport.stream(BODY)), (error) => error.status === 504);
  } finally {
    await api.close();
  }
});

test('transport: a redirect from the saved endpoint is refused; the other origin never sees the key', async () => {
  const other = await endpoint((_req, res) => sse(res, [DONE]));
  const api = await endpoint((req, res) => {
    res.writeHead(307, { location: `${other.baseUrl}${req.url}` });
    res.end();
  });
  try {
    const transport = createGeminiSdkTransport({ apiKey: KEY, baseUrl: api.baseUrl, loadSdk: () => loadAgentSdk('gemini') });
    let thrown = null;
    await assert.rejects(drain(transport.stream(BODY)), (error) => { thrown = error; return true; });
    assert.equal(api.seen.length, 1);
    assert.equal(api.seen[0].headers['x-goog-api-key'], KEY, 'the saved endpoint got the request');
    assert.equal(other.seen.length, 0, 'nothing reached the second origin');
    // What the CLI gets: a 400 that names the redirect, not a retried 5xx.
    const mapped = mapGeminiError(thrown);
    assert.equal(mapped.status, 400);
    assert.equal(mapped.reason, 'redirect');
    assert.match(mapped.message, /redirect \(HTTP 307\); the relay does not follow it with the API key/);
    // No request header is echoed: not the key, not its header, not the target.
    for (const text of [mapped.message, String(thrown?.message), JSON.stringify(thrown)]) {
      assert.equal(text.includes(KEY), false);
      assert.equal(/x-goog-api-key|x-goog-api-client|user-agent|content-type/i.test(text), false, text);
      assert.equal(text.includes(other.baseUrl), false, 'the redirect target is not quoted either');
    }
  } finally {
    await api.close();
    await other.close();
  }
});

test('transport: the client options carry a fetch that refuses redirects', async () => {
  const calls = [];
  const options = geminiClientOptions({
    apiKey: KEY,
    baseUrl: 'https://generativelanguage.googleapis.com',
    fetchImpl: async (url, init) => { calls.push(init); return { status: 302, headers: new Headers({ location: 'https://elsewhere.example.com/' }) }; },
  });
  await assert.rejects(options.httpOptions.fetch('https://generativelanguage.googleapis.com/v1beta/models', { headers: { 'x-goog-api-key': KEY } }), /redirect \(HTTP 302\)/);
  assert.equal(calls[0].redirect, 'manual');
  assert.equal(typeof calls[0].dispatcher?.dispatch, 'function', 'the SDK\'s no-timeout dispatcher is kept');
});

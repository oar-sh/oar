import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { listenOnFetchablePort } from '../../../tests/helpers/fetchable-port.mjs';
import { startFakeMcpSseServer } from '../../../tests/fake-mcp-sse-server.mjs';
import { MCP_REFUSALS_PER_ANSWER } from './upstream-http.mjs';
import { MCP_SSE_PROTOCOL_VERSIONS, createSseParser, createUpstreamSseSession, sseEndpoint, withHeader } from './upstream-sse.mjs';

const AUTH = 'Bearer fake-sse-token-0001';

function session(fake, extra = {}) {
  return createUpstreamSseSession({ url: fake.url, headers: () => ({ authorization: AUTH }), timeoutMs: 2000, readCap: 64 * 1024, ...extra });
}

async function failsWith(promise, kind) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.kind, kind);
    assert.ok(!String(error.message).includes('fake-sse-token-0001'));
    return true;
  });
}

/** A port fetch calls where nothing listens: drawn, then closed again. */
async function closedPort() {
  const server = net.createServer();
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const settle = async (check) => {
  for (let index = 0; index < 100 && !check(); index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};

test('the stream opens at the first request; initialize offers 2024-11-05, then initialized; answers come on the stream', async (t) => {
  const fake = await startFakeMcpSseServer();
  t.after(() => fake.close());
  const upstream = session(fake);
  assert.equal(fake.opened(), 0);
  const { result } = await upstream.request('tools/list');
  assert.ok(result.tools.some((tool) => tool.name === 'echo'));
  assert.equal(fake.opened(), 1);
  const [get, init, initialized, list] = fake.requests;
  assert.equal(get.method, 'GET');
  assert.equal(get.headers.accept, 'text/event-stream');
  assert.equal(get.headers.authorization, AUTH);
  assert.equal(init.body.method, 'initialize');
  assert.equal(init.body.params.protocolVersion, MCP_SSE_PROTOCOL_VERSIONS[0]);
  assert.equal(init.headers.authorization, AUTH);
  assert.equal(initialized.body.method, 'notifications/initialized');
  assert.equal(list.body.method, 'tools/list');
  assert.equal(upstream.protocolVersion(), '2024-11-05');
  assert.equal(upstream.sessionId(), null);
  const echoed = await upstream.request('tools/call', { name: 'echo', arguments: { text: 'hi' } });
  assert.equal(echoed.result.content[0].text, 'hi');
  assert.ok(echoed.bytes > 0);
  // One stream for the session.
  assert.equal(fake.opened(), 1);
  upstream.close();
});

test('the headers are asked for at each request: a rotated secret applies at the next POST', async (t) => {
  const fake = await startFakeMcpSseServer();
  t.after(() => fake.close());
  let value = 'Bearer fake-one';
  const upstream = createUpstreamSseSession({ url: fake.url, headers: () => ({ authorization: value }), timeoutMs: 2000, readCap: 64 * 1024 });
  await upstream.request('tools/list');
  value = 'Bearer fake-two';
  const who = await upstream.request('tools/call', { name: 'whoami', arguments: {} });
  assert.equal(who.result.content[0].text, 'get=Bearer fake-one post=Bearer fake-two');
  upstream.close();
});

test('notifications are dropped; a request from the server is answered -32601', async (t) => {
  const fake = await startFakeMcpSseServer({ sampling: true });
  t.after(() => fake.close());
  const notes = [];
  const upstream = session(fake, { onServerRequest: (method) => notes.push(method) });
  const { result } = await upstream.request('tools/call', { name: 'echo', arguments: { text: 'hi' } });
  assert.equal(result.content[0].text, 'hi');
  assert.ok(notes.includes('sampling/createMessage'));
  await settle(() => fake.responses.length >= 2);
  assert.ok(fake.responses.every((response) => response.error.code === -32601));
  assert.ok(fake.responses.some((response) => String(response.id).startsWith('ask-')));
  upstream.close();
});

test('an endpoint on another origin is refused, and nothing is POSTed there', async (t) => {
  for (const endpoint of ['http://evil.example.com/messages', '//evil.example.com/messages', 'https://127.0.0.1/messages', 'http://user:pw@127.0.0.1/x', 'javascript:alert(1)']) {
    const fake = await startFakeMcpSseServer({ endpoint });
    t.after(() => fake.close());
    const upstream = session(fake);
    await failsWith(upstream.request('tools/list'), 'protocol');
    assert.ok(fake.requests.every((request) => request.method === 'GET'), endpoint);
    upstream.close();
  }
  assert.equal(sseEndpoint('http://127.0.0.1:9/sse', '/messages?s=1'), 'http://127.0.0.1:9/messages?s=1');
  assert.equal(sseEndpoint('http://127.0.0.1:9/a/sse', 'messages'), 'http://127.0.0.1:9/a/messages');
  assert.equal(sseEndpoint('http://127.0.0.1:9/sse', 'http://127.0.0.1:9/m'), 'http://127.0.0.1:9/m');
  assert.equal(sseEndpoint('http://127.0.0.1:9/sse', 'http://127.0.0.1:10/m'), null);
  assert.equal(sseEndpoint('not a url', '/m'), null);
  // Same origin, but with userinfo in it: refused all the same.
  assert.equal(sseEndpoint('http://127.0.0.1:9/sse', 'http://user:pw@127.0.0.1:9/m'), null);
  assert.equal(sseEndpoint('http://127.0.0.1:9/sse', 'http://user@127.0.0.1:9/m'), null);
});

test('a redirect on the GET or a POST is not followed: neither the stream nor the credential goes to the other host', async (t) => {
  const other = await startFakeMcpSseServer();
  t.after(() => other.close());
  const elsewhere = `http://localhost:${other.port}`;
  for (const config of [{ redirectGet: `${elsewhere}/sse` }, { redirectPost: `${elsewhere}/messages?s=1` }]) {
    const fake = await startFakeMcpSseServer(config);
    t.after(() => fake.close());
    const upstream = session(fake);
    await assert.rejects(upstream.request('tools/list'), (error) => {
      assert.ok(['down', 'protocol'].includes(error.kind), error.kind);
      assert.ok(!String(error.message).includes('fake-sse-token-0001'));
      return true;
    });
    upstream.close();
  }
  assert.equal(other.requests.length, 0);
  assert.equal(other.opened(), 0);
});

test('the GET: 401 auth, 403 refused, 429 rate_limited, 500 down, not an event stream protocol, no endpoint timeout', async (t) => {
  for (const [getStatus, kind] of [[401, 'auth'], [403, 'refused'], [429, 'rate_limited'], [500, 'down'], [404, 'protocol']]) {
    const fake = await startFakeMcpSseServer({ getStatus });
    t.after(() => fake.close());
    await failsWith(session(fake).request('tools/list'), kind);
  }
  const plain = await startFakeMcpSseServer({ contentType: 'application/json' });
  t.after(() => plain.close());
  await failsWith(session(plain).request('tools/list'), 'protocol');
  const silent = await startFakeMcpSseServer({ noEndpoint: true });
  t.after(() => silent.close());
  const upstream = session(silent, { timeoutMs: 200 });
  await failsWith(upstream.request('tools/list'), 'timeout');
  upstream.close();
  const unreachable = createUpstreamSseSession({ url: `http://127.0.0.1:${await closedPort()}/sse`, headers: () => ({ authorization: AUTH }), timeoutMs: 2000, readCap: 1024 });
  await assert.rejects(unreachable.request('tools/list'), (error) => error.kind === 'down' && /could not reach the server \(ECONNREFUSED\)/.test(error.message));
});

test('a POST refused: 401 auth, 429 rate_limited, 500 down', async (t) => {
  for (const [postStatus, kind] of [[401, 'auth'], [429, 'rate_limited'], [500, 'down']]) {
    const fake = await startFakeMcpSseServer({ postStatus });
    t.after(() => fake.close());
    const upstream = session(fake);
    await failsWith(upstream.request('tools/list'), kind);
    upstream.close();
  }
});

test('a JSON-RPC error is kind rpc; an unknown protocol version is refused', async (t) => {
  const fake = await startFakeMcpSseServer();
  t.after(() => fake.close());
  const upstream = session(fake);
  await assert.rejects(upstream.request('tools/call', { name: 'fail', arguments: {} }), (error) => error.kind === 'rpc' && error.code === -32602);
  upstream.close();
  const old = await startFakeMcpSseServer({ protocol: '2023-01-01' });
  t.after(() => old.close());
  await failsWith(session(old).request('tools/list'), 'protocol');
  const newer = await startFakeMcpSseServer({ protocol: '2025-06-18' });
  t.after(() => newer.close());
  const accepted = session(newer);
  await accepted.request('tools/list');
  assert.equal(accepted.protocolVersion(), '2025-06-18');
  accepted.close();
});

test('a slow call times out; a stopped call is aborted and the server is told', async (t) => {
  const fake = await startFakeMcpSseServer({ slowMs: 600 });
  t.after(() => fake.close());
  const upstream = session(fake, { timeoutMs: 300 });
  await upstream.request('tools/list');
  await failsWith(upstream.request('tools/call', { name: 'echo', arguments: { text: 'late' } }), 'timeout');
  const controller = new AbortController();
  const call = upstream.request('tools/call', { name: 'echo', arguments: { text: 'stop' } }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await failsWith(call, 'aborted');
  await settle(() => fake.requests.filter((request) => request.body?.method === 'notifications/cancelled').length >= 2);
  const cancelled = fake.requests.filter((request) => request.body?.method === 'notifications/cancelled');
  assert.equal(cancelled.length, 2);
  assert.ok(cancelled.every((request) => Number.isInteger(request.body.params.requestId)));
  // The stream stays: the late answers are dropped, the next call works.
  fake.config.slowMs = 0;
  assert.equal((await upstream.request('tools/call', { name: 'echo', arguments: { text: 'ok' } })).result.content[0].text, 'ok');
  assert.equal(fake.opened(), 1);
  upstream.close();
});

test('an event over the cap ends the stream (too_large); the next call opens a new one and initialises again', async (t) => {
  const fake = await startFakeMcpSseServer({ hugeBytes: 8 * 1024 });
  t.after(() => fake.close());
  const upstream = session(fake, { readCap: 4 * 1024 });
  await upstream.request('tools/list');
  await failsWith(upstream.request('tools/call', { name: 'big', arguments: {} }), 'too_large');
  await settle(() => fake.open() === 0);
  assert.equal(fake.open(), 0);
  assert.equal((await upstream.request('tools/call', { name: 'echo', arguments: { text: 'again' } })).result.content[0].text, 'again');
  assert.equal(fake.opened(), 2);
  assert.equal(fake.requests.filter((request) => request.body?.method === 'initialize').length, 2);
  upstream.close();
});

test('a stream that ends fails what waits on it (down); the next call reopens', async (t) => {
  const fake = await startFakeMcpSseServer({ slowMs: 300 });
  t.after(() => fake.close());
  const upstream = session(fake);
  await upstream.request('tools/list');
  const waiting = upstream.request('tools/call', { name: 'echo', arguments: { text: 'lost' } });
  // End the stream from the server side while the call waits.
  await new Promise((resolve) => setTimeout(resolve, 50));
  await fake.close();
  await failsWith(waiting, 'down');
  assert.equal(upstream.running(), false);
});

test('the stream drops after an answer: the next call opens a new one', async (t) => {
  const fake = await startFakeMcpSseServer({ dropAfter: 2 });
  t.after(() => fake.close());
  const upstream = session(fake);
  await upstream.request('tools/list');
  await settle(() => !upstream.running());
  assert.equal((await upstream.request('tools/call', { name: 'echo', arguments: { text: 'back' } })).result.content[0].text, 'back');
  assert.equal(fake.opened(), 2);
  upstream.close();
});

test('close() ends the stream; a call after it is aborted', async (t) => {
  const fake = await startFakeMcpSseServer();
  t.after(() => fake.close());
  const upstream = session(fake);
  await upstream.request('tools/list');
  assert.equal(fake.open(), 1);
  upstream.close();
  await settle(() => fake.open() === 0);
  assert.equal(fake.open(), 0);
  await failsWith(upstream.request('tools/list'), 'aborted');
});

test('the parser: split chunks, CRLF, data lines joined, comments, the cap', () => {
  const parser = createSseParser(1024);
  assert.deepEqual(parser.write('event: endpoint\r\nda'), []);
  const events = parser.write('ta: /m\r\n\r\n: note\n\ndata: a\ndata: b\n\nevent: x\n\n');
  assert.deepEqual(events.map(({ event, data }) => ({ event, data })), [{ event: 'endpoint', data: '/m' }, { event: 'message', data: 'a\nb' }]);
  const small = createSseParser(16);
  assert.throws(() => small.write(`data: ${'x'.repeat(40)}\n`), (error) => error.kind === 'too_large');
  // An endless line is cut at the cap too, before its newline comes.
  assert.throws(() => createSseParser(16).write('data: '.padEnd(40, 'y')), (error) => error.kind === 'too_large');
  // A \r at the end of a chunk and its \n first in the next are one line end; a lone \r is one too.
  const split = createSseParser(1024);
  assert.deepEqual(split.write('data: a\r'), []);
  assert.deepEqual(split.write('\n\r').map(({ data }) => data), ['a']);
  assert.deepEqual(split.write(''), []);
  assert.deepEqual(split.write('\ndata: b\r\rdata: c\n\n').map(({ data }) => data), ['b', 'c']);
  // The \n after a split \r is not an empty line: it would end the event early.
  const field = createSseParser(1024);
  assert.deepEqual(field.write('event: endpoint\r'), []);
  assert.deepEqual(field.write('\ndata: /m\r\n\r\n').map(({ event, data }) => ({ event, data })), [{ event: 'endpoint', data: '/m' }]);
  const lines = createSseParser(1024);
  assert.deepEqual(lines.write('data: a\r'), []);
  assert.deepEqual(lines.write('\ndata: b\n\n').map(({ data }) => data), ['a\nb']);
  // Bytes count in UTF-8, across chunks.
  const wide = createSseParser(1024);
  wide.write('data: \u00e9\u00e9');
  assert.equal(wide.write('\u00e9\n\n')[0].bytes, Buffer.byteLength('data: \u00e9\u00e9\u00e9') + 1);
});

const MiB = 1024 * 1024;

// Feeds text in chunks of `size`; stops early once the work is past `limit`, so a quadratic parser fails fast.
function feed(parser, stats, text, size, limit) {
  const events = [];
  for (let at = 0; at < text.length; at += size) {
    events.push(...parser.write(text.slice(at, at + size)));
    if (stats.scanned > limit || stats.measured > limit) break;
  }
  return events;
}

test('the parser is linear: one 1 MiB event in 64 B and in 16 B chunks scans and measures each byte once', () => {
  const text = `event: message\ndata: ${'x'.repeat(MiB)}\n\n`;
  for (const size of [64, 16]) {
    const stats = { scanned: 0, measured: 0 };
    const parser = createSseParser(2 * MiB, stats);
    const started = performance.now();
    const events = feed(parser, stats, text, size, 2 * text.length);
    const ms = performance.now() - started;
    assert.ok(stats.scanned <= text.length, `${size} B chunks: scanned ${stats.scanned} of ${text.length}`);
    assert.ok(stats.measured <= text.length, `${size} B chunks: measured ${stats.measured} of ${text.length}`);
    assert.equal(events.length, 1);
    assert.equal(events[0].data.length, MiB);
    // Far below what a rescan of the buffer at every chunk costs (seconds); generous for a loaded CI host.
    assert.ok(ms < 1500, `${size} B chunks took ${Math.round(ms)} ms`);
  }
});

test('an endless line in 16 B chunks stays linear and ends at the cap with too_large', () => {
  const stats = { scanned: 0, measured: 0 };
  const parser = createSseParser(MiB, stats);
  const chunk = 'y'.repeat(16);
  parser.write('data: ');
  let fed = 6;
  let error = null;
  try {
    // Stops early once the counts pass the bytes fed, so a parser that rescans fails fast instead of taking minutes.
    while (fed < 4 * MiB && stats.scanned <= fed && stats.measured <= fed) { fed += chunk.length; parser.write(chunk); }
  } catch (caught) {
    error = caught;
  }
  assert.equal(error?.kind, 'too_large');
  assert.equal(error.message, `an event was over ${MiB} bytes`);
  assert.ok(fed > MiB && fed <= MiB + chunk.length, `ended after ${fed} bytes`);
  assert.ok(stats.scanned <= fed && stats.measured <= fed, `scanned ${stats.scanned}, measured ${stats.measured} of ${fed}`);
});

// A server the test drives by hand: the stream is a ReadableStream it writes into; every request is kept.
// Refusal POSTs (a message with an error) stay open until release() is called.
function scripted() {
  const origin = 'http://127.0.0.1:9';
  const calls = [];
  const held = [];
  let controller;
  const body = new ReadableStream({ start(c) { controller = c; } });
  const encoder = new TextEncoder();
  const push = (text) => { try { controller.enqueue(encoder.encode(text)); } catch {} };
  const emit = (message) => push(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  const fetchImpl = async (url, options) => {
    const call = { url: String(url), method: options.method, headers: { ...options.headers }, body: options.body ? JSON.parse(options.body) : null };
    calls.push(call);
    if (options.method === 'GET') {
      queueMicrotask(() => push('event: endpoint\ndata: /messages?s=1\n\n'));
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const message = call.body;
    if (message.error) return new Promise((resolve) => held.push(() => resolve(new Response(null, { status: 202 }))));
    if (message.method === 'initialize') queueMicrotask(() => emit({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }));
    if (message.method === 'tools/list') queueMicrotask(() => emit({ jsonrpc: '2.0', id: message.id, result: { tools: [] } }));
    return new Response(null, { status: 202 });
  };
  return {
    url: `${origin}/sse`,
    origin,
    calls,
    fetchImpl,
    push,
    emit,
    refusals: () => calls.filter((call) => call.body?.error),
    release: () => { for (const done of held.splice(0)) done(); },
  };
}

const asks = (from, count) => Array.from({ length: count }, (_, index) => ({ jsonrpc: '2.0', id: `ask-${from + index}`, method: 'sampling/createMessage', params: {} }));

test('server requests: at most MCP_REFUSALS_PER_ANSWER refused between two answers, and no more than that at once', async () => {
  assert.equal(MCP_REFUSALS_PER_ANSWER, 8);
  const fake = scripted();
  const upstream = createUpstreamSseSession({ url: fake.url, headers: () => ({ authorization: AUTH }), timeoutMs: 2000, readCap: 4 * MiB, fetchImpl: fake.fetchImpl });
  await upstream.request('tools/list');
  // A burst of 2000 in one JSON array: 8 refused, the rest dropped.
  fake.emit(asks(1, 2000));
  await settle(() => fake.refusals().length >= 8);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fake.refusals().length, 8);
  // Those answered, more come without an answer between: the budget is spent, none refused.
  fake.release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  for (const message of asks(3000, 20)) fake.emit(message);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fake.refusals().length, 8, 'no answer came between: no new refusals');
  // An answer to OAR's request: 8 more may be refused.
  await upstream.request('tools/list');
  for (const message of asks(4000, 20)) fake.emit(message);
  await settle(() => fake.refusals().length >= 16);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fake.refusals().length, 16);
  // Another answer while those 8 are still being POSTed: none more at once.
  await upstream.request('tools/list');
  for (const message of asks(5000, 20)) fake.emit(message);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fake.refusals().length, 16, 'eight refusals in flight: no more POSTed');
  fake.release();
  // Every refusal went to the endpoint, with the credential, and to nothing else.
  for (const call of fake.calls) {
    assert.equal(new URL(call.url).origin, fake.origin, call.url);
    assert.equal(call.headers.authorization, AUTH);
  }
  for (const call of fake.refusals()) {
    assert.equal(call.url, `${fake.origin}/messages?s=1`);
    assert.equal(call.body.error.code, -32601);
  }
  upstream.close();
});

test('the refusal budget is reset only by an answer to a pending request, not by one to an id OAR never sent', async () => {
  const fake = scripted();
  const upstream = createUpstreamSseSession({ url: fake.url, headers: () => ({ authorization: AUTH }), timeoutMs: 2000, readCap: 4 * MiB, fetchImpl: fake.fetchImpl });
  await upstream.request('tools/list');
  fake.emit(asks(1, 20));
  await settle(() => fake.refusals().length >= 8);
  fake.release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fake.refusals().length, 8);
  // Answers to ids OAR never sent, a result and an error: the budget stays spent.
  fake.emit({ jsonrpc: '2.0', id: 'never-sent', result: {} });
  fake.emit({ jsonrpc: '2.0', id: 987654, error: { code: -1, message: 'x' } });
  for (const message of asks(100, 20)) fake.emit(message);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fake.refusals().length, 8, 'an answer to an unknown id gave new refusals');
  // A real answer to a pending request does.
  await upstream.request('tools/list');
  for (const message of asks(200, 20)) fake.emit(message);
  await settle(() => fake.refusals().length >= 16);
  fake.release();
  assert.equal(fake.refusals().length, 16);
  upstream.close();
});

test('the credential goes only to the stream origin: GET, POSTs and refusals of a real server', async (t) => {
  const fake = await startFakeMcpSseServer({ sampling: true });
  t.after(() => fake.close());
  const seen = [];
  const fetchImpl = (url, options) => {
    seen.push({ url: String(url), headers: { ...options.headers }, body: String(options.body || '') });
    return globalThis.fetch(url, options);
  };
  const upstream = session(fake, { fetchImpl });
  await upstream.request('tools/call', { name: 'echo', arguments: { text: 'hi' } });
  await settle(() => fake.responses.length >= 2);
  const origin = new URL(fake.url).origin;
  assert.ok(seen.some((call) => /"error"/.test(call.body)), 'a refusal was POSTed');
  for (const call of seen) {
    assert.equal(new URL(call.url).origin, origin, call.url);
    assert.equal(call.headers.authorization, AUTH);
  }
  upstream.close();
});

test('an endless line on the stream while a call waits: the call fails too_large at the cap and the stream ends', async () => {
  const fake = scripted();
  const upstream = createUpstreamSseSession({ url: fake.url, headers: () => ({ authorization: AUTH }), timeoutMs: 5000, readCap: 64 * 1024, fetchImpl: fake.fetchImpl });
  await upstream.request('tools/list');
  const waiting = upstream.request('tools/call', { name: 'never', arguments: {} });
  await settle(() => fake.calls.some((call) => call.body?.method === 'tools/call'));
  fake.push('data: ');
  for (let index = 0; index < (80 * 1024) / 16; index += 1) fake.push('z'.repeat(16));
  await assert.rejects(waiting, (error) => {
    assert.equal(error.kind, 'too_large');
    assert.equal(error.message, `an event was over ${64 * 1024} bytes`);
    return true;
  });
  assert.equal(upstream.running(), false);
  upstream.close();
});

test("the stream's Accept wins over an owner's header of any case; the POST's content type too", () => {
  assert.deepEqual(withHeader({ Accept: 'application/json', 'X-Key': 'k' }, 'accept', 'text/event-stream'), { 'X-Key': 'k', accept: 'text/event-stream' });
  assert.deepEqual(withHeader({ ACCEPT: 'a', accept: 'b' }, 'accept', 'text/event-stream'), { accept: 'text/event-stream' });
  assert.deepEqual(withHeader({ 'Content-Type': 'text/plain' }, 'content-type', 'application/json'), { 'content-type': 'application/json' });
});

test('an owner Accept header: the GET carries one Accept, text/event-stream', async (t) => {
  const fake = await startFakeMcpSseServer();
  t.after(() => fake.close());
  const upstream = createUpstreamSseSession({ url: fake.url, headers: () => ({ authorization: AUTH, Accept: 'application/json' }), timeoutMs: 2000, readCap: 64 * 1024 });
  await upstream.request('tools/list');
  assert.equal(fake.requests[0].method, 'GET');
  assert.equal(fake.requests[0].headers.accept, 'text/event-stream');
  upstream.close();
});

// The Codex worker's loopback Responses tap, against a scripted fake upstream
// (no key, no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { TAP_ROUTES, createSseReader, startResponsesTap, tapUsageFrom } from './responses-tap.mjs';
import {
  errorReply, fakeUsage, functionCallReply, startFakeResponsesUpstream, textReply,
} from '../../tests/fixtures/fake-responses-upstream.mjs';
import { createCodexSummaryGate } from '../openai-codex-worker/codex-turn-runner.mjs';

// Built from parts, so no line holds a key-shaped literal.
const KEY = ['sk', 'proj', 'FAKEfakeFAKEfake0123456789abcdefABCDEF'].join('-');
const TOKEN = 'tap-token-0123456789abcdefghijklmnopqrstuvwxyz';

function request(port, { method = 'POST', path = '/v1/responses', headers = {}, body = null, host } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path, agent: false,
      headers: { host: host ?? `127.0.0.1:${port}`, ...(body != null ? { 'content-type': 'application/json' } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body ?? undefined);
  });
}

async function setup(script, options = {}) {
  const upstream = await startFakeResponsesUpstream({ script });
  const seen = { usage: [], requests: [], errors: [] };
  const tap = await startResponsesTap({
    apiKey: KEY, baseUrl: upstream.baseUrl, token: TOKEN,
    onUsage: (info) => seen.usage.push(info), onRequest: (info) => seen.requests.push(info), onUpstreamError: (info) => seen.errors.push(info),
    ...options,
  });
  const auth = { authorization: `Bearer ${TOKEN}` };
  return { upstream, tap, seen, auth, close: async () => { await tap.close(); await upstream.close(); } };
}

test('only 127.0.0.1, only with the tap token in constant time, only with the tap\'s own Host', async () => {
  const { upstream, tap, seen, auth, close } = await setup([]);
  try {
    assert.match(tap.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.equal(tap.address, '127.0.0.1', 'the listener itself is bound to loopback only');
    await assert.rejects(startResponsesTap({ apiKey: KEY, host: '0.0.0.0' }), /127\.0\.0\.1 only/);
    await assert.rejects(startResponsesTap({ apiKey: '' }), /no OpenAI key/);
    const body = JSON.stringify({ model: 'gpt-fake', input: [] });
    for (const headers of [{}, { authorization: `Bearer ${TOKEN.slice(0, -1)}x` }, { authorization: `Bearer ${KEY}` }, { 'x-api-key': TOKEN }, { authorization: TOKEN }]) {
      const res = await request(tap.port, { headers, body });
      assert.equal(res.status, 401, JSON.stringify(headers));
      assert.equal(JSON.parse(res.body).error.code, 'oar_tap_token');
    }
    const rebind = await request(tap.port, { headers: auth, body, host: 'evil.example.com' });
    assert.equal(rebind.status, 403);
    assert.equal(upstream.requests.length, 0, 'nothing refused ever went upstream');
    assert.deepEqual(seen.requests.map((r) => r.status), [401, 401, 401, 401, 401, 403]);
  } finally {
    await close();
  }
});

test('only POST /v1/responses, /v1/responses/compact and GET /v1/models go upstream; any other path is a 404 that stays local', async () => {
  const { upstream, tap, auth, close } = await setup([]);
  try {
    assert.deepEqual(Object.keys(TAP_ROUTES), ['POST /v1/responses', 'POST /v1/responses/compact', 'GET /v1/models']);
    for (const [method, path] of [['POST', '/v1/chat/completions'], ['GET', '/v1/responses'], ['POST', '/v1/files'], ['POST', '/v1/responses/x'],
      ['DELETE', '/v1/responses'], ['POST', '/v1/../v1/files'], ['POST', '/responses'], ['GET', '/v1/models/gpt-x']]) {
      const res = await request(tap.port, { method, path, headers: auth, body: method === 'GET' ? null : '{}' });
      assert.equal(res.status, 404, `${method} ${path}`);
    }
    assert.equal(upstream.requests.length, 0);
    const models = await request(tap.port, { method: 'GET', path: '/v1/models?client_version=0.174.0', headers: auth });
    assert.equal(models.status, 200);
    assert.deepEqual(upstream.requests.map((r) => `${r.method} ${r.path}${r.query}`), ['GET /v1/models?client_version=0.174.0']);
  } finally {
    await close();
  }
});

test('a stream passes byte for byte; the body goes up unchanged with the key in place of the token; usage is booked', async () => {
  const reply = textReply('hello', { usage: fakeUsage({ input: 1000, cached: 600, output: 40, reasoning: 8 }) });
  const { upstream, tap, seen, auth, close } = await setup([reply]);
  try {
    const body = Buffer.from(JSON.stringify({ model: 'gpt-fake', stream: true, input: [{ role: 'user', content: 'hi ünïcode' }] }));
    const res = await request(tap.port, {
      body,
      headers: { ...auth, originator: 'oar', 'session-id': 's1', cookie: 'a=b', 'x-api-key': 'k', 'openai-organization': 'org-x', 'accept-encoding': 'gzip' },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /text\/event-stream/);
    const expected = reply.sse.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
    assert.equal(res.body.toString('utf8'), expected, 'the stream arrives as sent');
    const up = upstream.requests[0];
    assert.equal(up.method, 'POST');
    assert.equal(up.path, '/v1/responses');
    assert.ok(up.body.equals(body), 'request body byte for byte');
    assert.equal(up.headers.authorization, `Bearer ${KEY}`);
    assert.equal(up.headers['accept-encoding'], 'identity');
    assert.equal(up.headers.originator, 'oar');
    assert.equal(up.headers['session-id'], 's1');
    for (const name of ['cookie', 'x-api-key', 'openai-organization']) assert.equal(up.headers[name], undefined, name);
    assert.ok(!JSON.stringify(up.headers).includes(TOKEN), 'the tap token never goes upstream');
    assert.equal(seen.usage.length, 1);
    assert.deepEqual(seen.usage[0].usage, { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 40, reasoningTokens: 8, totalTokens: 1040 });
    assert.equal(seen.usage[0].model, 'gpt-fake');
    assert.equal(seen.usage[0].path, 'POST /v1/responses');
    assert.match(seen.usage[0].responseId, /^resp_fake_/);
  } finally {
    await close();
  }
});

test('every call is metered: a tool call, a compact answer as JSON, a failed response with usage', async () => {
  const compact = { json: { id: 'resp_c', object: 'response.compaction', model: 'gpt-fake', output: [], usage: fakeUsage({ input: 5000, output: 300 }) } };
  const failed = { sse: [{ type: 'response.failed', response: { id: 'resp_f', model: 'gpt-fake', status: 'failed', usage: fakeUsage({ input: 7, output: 0 }) } }] };
  const { tap, seen, auth, close } = await setup([functionCallReply('exec_command', { cmd: 'ls' }), compact, failed]);
  try {
    await request(tap.port, { headers: auth, body: '{}' });
    await request(tap.port, { path: '/v1/responses/compact', headers: auth, body: '{}' });
    await request(tap.port, { headers: auth, body: '{}' });
    assert.deepEqual(seen.usage.map((u) => [u.path, u.usage.inputTokens, u.responseStatus]), [
      ['POST /v1/responses', 120, 'completed'], ['POST /v1/responses/compact', 5000, ''], ['POST /v1/responses', 7, 'failed'],
    ]);
  } finally {
    await close();
  }
});

test('the key never comes back: an upstream error that quotes it is scrubbed, in the answer and in the report', async () => {
  const quoted = errorReply(401, { message: `Incorrect API key provided: ${KEY}. Also sk-proj-FAKE****CDEF and ${TOKEN}.`, type: 'invalid_request_error', code: 'invalid_api_key' });
  const quota = errorReply(429, { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' });
  const { tap, seen, auth, close } = await setup([quoted, quota, { status: 500, text: `upstream broke near ${KEY}` }]);
  try {
    const res = await request(tap.port, { headers: auth, body: '{}' });
    assert.equal(res.status, 401);
    const text = res.body.toString('utf8');
    assert.ok(!text.includes(KEY) && !text.includes('CDEF') && !text.includes(TOKEN), text);
    assert.match(text, /\[key\]/);
    assert.equal(JSON.parse(text).error.code, 'invalid_api_key', 'the error shape stays OpenAI\'s');
    assert.deepEqual([seen.errors[0].status, seen.errors[0].code, seen.errors[0].type], [401, 'invalid_api_key', 'invalid_request_error']);
    assert.ok(!seen.errors[0].message.includes(KEY));
    const res429 = await request(tap.port, { headers: auth, body: '{}' });
    assert.equal(res429.status, 429);
    assert.equal(seen.errors[1].code, 'insufficient_quota');
    const res500 = await request(tap.port, { headers: auth, body: '{}' });
    assert.equal(res500.status, 500);
    assert.ok(!res500.body.toString('utf8').includes(KEY));
    assert.ok(!seen.errors[2].message.includes(KEY));
  } finally {
    await close();
  }
});

test('the spend cap refuses a call before it leaves: a 429 in OpenAI\'s shape, nothing upstream', async () => {
  let refuse = true;
  const { upstream, tap, seen, auth, close } = await setup([textReply('ok')], {
    beforeCall: ({ path }) => (refuse ? { status: 429, message: `OAR's monthly OpenAI cap is reached (${path})`, code: 'oar_spend_cap' } : null),
  });
  try {
    const res = await request(tap.port, { headers: auth, body: '{}' });
    assert.equal(res.status, 429);
    assert.deepEqual(JSON.parse(res.body).error, { message: 'OAR\'s monthly OpenAI cap is reached (POST /v1/responses)', type: 'insufficient_quota', param: null, code: 'oar_spend_cap' });
    assert.equal(upstream.requests.length, 0);
    refuse = false;
    assert.equal((await request(tap.port, { headers: auth, body: '{}' })).status, 200);
    assert.equal(upstream.requests.length, 1);
    assert.equal(seen.usage.length, 1);
  } finally {
    await close();
  }
  // A cap check that throws fails closed.
  const broken = await setup([textReply('ok')], { beforeCall: () => { throw new Error('db gone'); } });
  try {
    assert.equal((await request(broken.tap.port, { headers: broken.auth, body: '{}' })).status, 503);
    assert.equal(broken.upstream.requests.length, 0);
  } finally {
    await broken.close();
  }
});

test('Codex hanging up ends the upstream call; an unreachable upstream is a scrubbed 502', async () => {
  const { upstream, tap, auth, close } = await setup([{ hang: true }]);
  try {
    await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: tap.port, method: 'POST', path: '/v1/responses', headers: { ...auth, host: `127.0.0.1:${tap.port}` } });
      req.on('error', () => resolve());
      req.end('{}');
      const wait = setInterval(() => {
        if (upstream.requests.length) {
          clearInterval(wait);
          req.destroy();
          resolve();
        }
      }, 10);
    });
    assert.equal(upstream.requests.length, 1);
  } finally {
    await close();
  }
  const dead = await startResponsesTap({ apiKey: KEY, baseUrl: 'http://127.0.0.1:1/v1', token: TOKEN });
  try {
    const res = await request(dead.port, { headers: { authorization: `Bearer ${TOKEN}` }, body: '{}' });
    assert.equal(res.status, 502);
    assert.equal(JSON.parse(res.body).error.code, 'oar_tap_network');
  } finally {
    await dead.close();
  }
});

// A client that reads until the terminal event and then hangs up, as Codex
// does; resolves with what it read.
function requestUntilTerminal(port, auth) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/responses', agent: false, headers: { ...auth, host: `127.0.0.1:${port}`, 'content-type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (chunk) => {
        text += chunk.toString('utf8');
        if (/data: \{"type":"response\.(completed|failed|incomplete)"[^\n]*\n\n/.test(text)) {
          req.destroy();
          resolve(text);
        }
      });
      res.on('end', () => resolve(text));
    });
    req.on('error', (error) => (error.code === 'ECONNRESET' ? null : reject(error)));
    req.end('{}');
  });
}

test('every call of a multi-call turn is booked when Codex hangs up at the terminal event; the card sums them', async () => {
  const MODEL = 'gpt-6.1-terra';
  const held = (reply) => ({ ...reply, holdOpen: true });
  const usage = (input, cached, output) => ({ usage: fakeUsage({ input, cached, output }), model: MODEL });
  // Turn 1: a tool loop of three calls. Turn 2: a continuation of two calls
  // and a compaction (JSON) between them.
  const script = [
    held(functionCallReply('exec_command', { cmd: 'ls' }, usage(90_000, 89_000, 200))),
    held(functionCallReply('apply_patch', 'x', usage(95_000, 94_000, 300))),
    held(textReply('turn one', usage(100_000, 99_000, 50))),
    held(functionCallReply('exec_command', { cmd: 'npm test' }, usage(105_000, 104_000, 120))),
    { json: { id: 'resp_c', object: 'response.compaction', model: MODEL, output: [], usage: fakeUsage({ input: 110_000, output: 4000 }) } },
    held(textReply('turn two', usage(20_000, 0, 80))),
  ];
  const { Database, applySchema, createTokenUsageService, normalizeTurnTokenUsageReport, createCodexUsageLedger, buildModelBridgePlanCards } = await bookingModules();
  const ledger = createCodexUsageLedger({ now: () => new Date('2026-12-26T20:30:00Z') });
  const { tap, seen, auth, close } = await setup(script, { onUsage: (info) => { seen.usage.push(info); ledger.record(info); } });
  const db = new Database(':memory:');
  applySchema(db);
  const service = createTokenUsageService({ db, now: () => Date.parse('2026-12-26T20:50:00Z'), timeZone: 'UTC', logger: { warn() {}, log() {} } });
  const book = (turnId) => {
    const parsed = normalizeTurnTokenUsageReport({ conversationId: 'conv-1', turnId, runId: `run-${turnId}`, models: ledger.take() });
    assert.equal(parsed.ok, true, parsed.error);
    service.recordTurn({ conversationId: 'conv-1', provider: 'openai-codex', report: parsed.report });
  };
  try {
    for (let i = 0; i < 3; i += 1) assert.match(await requestUntilTerminal(tap.port, auth), /response\.completed/);
    book('turn-1');
    assert.match(await requestUntilTerminal(tap.port, auth), /response\.completed/);
    assert.equal((await request(tap.port, { path: '/v1/responses/compact', headers: auth, body: '{}' })).status, 200);
    assert.match(await requestUntilTerminal(tap.port, auth), /response\.completed/);
    book('turn-2');
    assert.equal(seen.usage.length, 6, 'one meter point per call, none lost to the hang-up');
    const rows = db.prepare('SELECT turn_id, input_tokens, cache_read_tokens, output_tokens, cost_usd FROM turn_token_usage ORDER BY turn_id').all();
    assert.deepEqual(rows.map((row) => [row.turn_id, row.input_tokens, row.cache_read_tokens, row.output_tokens]), [
      ['turn-1', 3000, 282_000, 550],
      ['turn-2', 131_000, 104_000, 4200],
    ]);
    // The sum of every call priced on its own (gpt-6.1-terra: $1 in, $0.05
    // cached, $5 out per million).
    const expected = (3000 + 131_000) * 1 / 1e6 + (282_000 + 104_000) * 0.05 / 1e6 + (550 + 4200) * 5 / 1e6;
    const booked = rows.reduce((sum, row) => sum + row.cost_usd, 0);
    assert.ok(Math.abs(booked - expected) < 1e-9, `${booked} vs ${expected}`);
    const periods = service.readPeriods({ provider: 'openai-codex', now: Date.parse('2026-12-26T20:50:00Z') });
    const month = periods.groups.find((group) => group.billing === '').periods.month;
    assert.equal(month.inputTokens, 134_000);
    assert.ok(Math.abs(month.costUsd - expected) < 1e-9);
    const card = buildModelBridgePlanCards({ getModelBridgeSettings: () => ({ enabled: true }), readPeriods: (opts) => service.readPeriods({ ...opts, now: Date.parse('2026-12-26T20:50:00Z') }) })
      .find((entry) => entry.provider === 'openai-api');
    const note = card.notes.find((entry) => entry.id === 'openai-api-spend-month-openai-codex');
    assert.equal(note.value, `$${expected.toFixed(2)}`);
  } finally {
    await close();
    db.close();
  }
});

async function bookingModules() {
  const [{ default: Database }, { applySchema }, { createTokenUsageService }, { normalizeTurnTokenUsageReport }, { createCodexUsageLedger }, { buildModelBridgePlanCards }] = await Promise.all([
    import('better-sqlite3'), import('../db-schema.mjs'), import('../services/token-usage-service.mjs'), import('../../shared/turn-token-usage.mjs'),
    import('../openai-codex-worker/codex-usage.mjs'), import('../services/plan-usage-model-bridge.mjs'),
  ]);
  return { Database, applySchema, createTokenUsageService, normalizeTurnTokenUsageReport, createCodexUsageLedger, buildModelBridgePlanCards };
}

test('the SSE reader and the usage fields', () => {
  const events = [];
  const reader = createSseReader((event) => events.push(event.type));
  reader.push(Buffer.from('event: a\ndata: {"type":"a"}\n\nevent: b\nda'));
  reader.push(Buffer.from('ta: {"type":"b"}\r\n\r\ndata: [DONE]\n\ndata: not json\n\n'));
  reader.push(Buffer.from('data: {"type":"c"}'));
  reader.end();
  assert.deepEqual(events, ['a', 'b', 'c']);
  // A character split across two chunks arrives whole.
  const texts = [];
  const utf8 = createSseReader((event) => texts.push(event.text));
  const bytes = Buffer.from('data: {"type":"t","text":"ü"}\n\n');
  const cut = bytes.indexOf(0xc3) + 1;
  utf8.push(bytes.subarray(0, cut));
  utf8.push(bytes.subarray(cut));
  assert.deepEqual(texts, ['ü']);
  assert.equal(tapUsageFrom(null), null);
  assert.deepEqual(tapUsageFrom({ input_tokens: -1, output_tokens: 'x' }), { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 });
});

test('retryOnce: the summary refusal goes up once more without reasoning.summary, Codex gets the 200; rewriteBody strips it from later calls; another 400 is not retried', async () => {
  const refusal = errorReply(400, { message: 'Your organization must be verified to generate reasoning summaries.', type: 'invalid_request_error', code: 'unsupported_value' });
  const other = errorReply(400, { message: 'Invalid input', type: 'invalid_request_error', code: 'invalid_value' });
  const gate = createCodexSummaryGate();
  const { upstream, tap, seen, auth, close } = await setup([refusal, textReply('ok'), textReply('again'), other], gate.tapHooks());
  const body = JSON.stringify({ model: 'gpt-fake', stream: true, reasoning: { effort: 'high', summary: 'auto' }, input: [] });
  try {
    const first = await request(tap.port, { headers: auth, body });
    assert.equal(first.status, 200);
    assert.match(first.body.toString('utf8'), /ok/);
    assert.equal(upstream.requests.length, 2);
    assert.deepEqual(upstream.requests[0].json.reasoning, { effort: 'high', summary: 'auto' });
    assert.deepEqual(upstream.requests[1].json.reasoning, { effort: 'high' }, 'resent without the summary');
    assert.equal(upstream.requests[1].headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(seen.errors, [], 'the refused first try is no upstream error');
    assert.equal(gate.refused(), true);
    const second = await request(tap.port, { headers: auth, body });
    assert.equal(second.status, 200);
    assert.deepEqual(upstream.requests[2].json.reasoning, { effort: 'high' }, 'later calls never ask again');
    const third = await request(tap.port, { headers: auth, body });
    assert.equal(third.status, 400, 'another 400 goes back to Codex');
    assert.equal(upstream.requests.length, 4);
    assert.equal(seen.errors.at(-1).code, 'invalid_value');
  } finally {
    await close();
  }
});

test('retryOnce: Codex gone by the time the refusal is read, nothing goes up again', async () => {
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  const refusal = errorReply(400, { message: 'Your organization must be verified to generate reasoning summaries.', type: 'invalid_request_error', code: 'unsupported_value' });
  const script = async (incoming) => (incoming.json?.reasoning?.summary ? (await released, refusal) : textReply('late'));
  let retries = 0;
  const retryOnce = (info, body) => {
    retries += 1;
    return Buffer.from(JSON.stringify({ ...JSON.parse(body), reasoning: { effort: 'high' } }));
  };
  const { upstream, tap, auth, close } = await setup(script, { retryOnce });
  // The race this guards: the whole 400 was in before the hang-up reached the
  // tap. Keep the upstream call alive through the hang-up to stage it.
  const upstreamPort = Number(new URL(upstream.baseUrl).port);
  const realRequest = http.request;
  http.request = (options, ...rest) => {
    const outgoing = realRequest.call(http, options, ...rest);
    if (Number(options?.port) === upstreamPort) outgoing.destroy = () => outgoing;
    return outgoing;
  };
  try {
    await new Promise((resolve) => {
      const headers = { ...auth, host: `127.0.0.1:${tap.port}`, 'content-type': 'application/json' };
      const req = realRequest.call(http, { host: '127.0.0.1', port: tap.port, method: 'POST', path: '/v1/responses', agent: false, headers });
      req.on('error', () => {});
      req.end(JSON.stringify({ model: 'gpt-fake', stream: true, reasoning: { effort: 'high', summary: 'auto' }, input: [] }));
      const wait = setInterval(() => {
        if (upstream.requests.length) {
          clearInterval(wait);
          req.destroy();
          resolve();
        }
      }, 10);
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    release();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(retries, 0, 'no resend for a client that is gone');
    assert.equal(upstream.requests.length, 1);
  } finally {
    http.request = realRequest;
    await close();
  }
});

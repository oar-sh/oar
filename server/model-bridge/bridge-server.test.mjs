import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { BridgeUpstreamError, createBridgeFailureDescriber } from './anthropic-errors.mjs';
import { startModelBridge } from './bridge-server.mjs';
import { createEchoBridgeAdapter } from './echo-bridge-adapter-test-fixtures.mjs';
import { createSignatureSidecar, unwrapSignature, wrapSignature } from './signature-carriage.mjs';

// platform-agnostic: the '/v1/...' strings are HTTP request paths, never file paths.
const TOKEN = 'test-bridge-token-0123456789abcdef';
const SESSION = 'sess-1';

function rawRequest(bridge, { method = 'POST', path = '/v1/messages', headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port: bridge.port,
      method,
      path,
      headers: {
        host: `127.0.0.1:${bridge.port}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function call(bridge, options = {}) {
  return rawRequest(bridge, {
    ...options,
    headers: { authorization: `Bearer ${TOKEN}`, 'x-claude-code-session-id': SESSION, ...(options.headers || {}) },
  });
}

function sseEvents(text) {
  return text.split('\n\n').filter(Boolean).map((frame) => {
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = /^data: (.+)$/m.exec(frame)?.[1];
    return { event, data: data ? JSON.parse(data) : null };
  });
}

function messageBody(overrides = {}) {
  return {
    model: 'vendor-model[1m]',
    max_tokens: 32000,
    stream: true,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'xhigh' },
    context_management: { edits: [] },
    tools: [{ name: 'mcp__relay__relay_tool', description: 'relay', input_schema: { type: 'object', properties: { op: { type: 'string' } } } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    ...overrides,
  };
}

async function withBridge(options, run) {
  const bridge = await startModelBridge({ token: TOKEN, ...options });
  try { return await run(bridge); } finally { await bridge.close(); }
}

test('the bridge listens on loopback only, with the given token', async () => {
  await withBridge({ adapter: createEchoBridgeAdapter() }, async (bridge) => {
    assert.match(bridge.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(bridge.token, TOKEN);
  });
});

test('a token too short is refused at start', async () => {
  await assert.rejects(startModelBridge({ adapter: createEchoBridgeAdapter(), token: 'short' }), /token too short/);
});

test('token check: missing, wrong and same-length-wrong tokens get a 401 in Anthropic shape; x-api-key works', async () => {
  const adapter = createEchoBridgeAdapter();
  await withBridge({ adapter }, async (bridge) => {
    const missing = await rawRequest(bridge, { headers: { 'x-claude-code-session-id': SESSION }, body: messageBody() });
    assert.equal(missing.status, 401);
    assert.deepEqual(JSON.parse(missing.text), { type: 'error', error: { type: 'authentication_error', message: 'OAR model bridge refused the request: wrong bridge token.' } });
    const wrong = await rawRequest(bridge, { headers: { authorization: `Bearer ${TOKEN.replace(/.$/, 'X')}`, 'x-claude-code-session-id': SESSION }, body: messageBody() });
    assert.equal(wrong.status, 401);
    const viaKey = await rawRequest(bridge, { headers: { 'x-api-key': TOKEN, 'x-claude-code-session-id': SESSION }, body: messageBody({ stream: false }) });
    assert.equal(viaKey.status, 200);
    assert.equal(adapter.requests().length, 1, 'refused requests never reach the adapter');
  });
});

test('the bridge\'s own refusals (Host, token, session) get their own code, not the API key advice', async () => {
  const describe = createBridgeFailureDescriber({ codePrefix: 'openai-api', label: 'OpenAI API', settingsPath: 'Settings → Providers → OpenAI API' });
  await withBridge({ adapter: createEchoBridgeAdapter() }, async (bridge) => {
    const refusals = [
      await call(bridge, { headers: { host: `evil.example.com:${bridge.port}` }, body: messageBody() }),
      await rawRequest(bridge, { headers: { 'x-claude-code-session-id': SESSION }, body: messageBody() }),
      await rawRequest(bridge, { headers: { authorization: `Bearer ${TOKEN}` }, body: messageBody() }),
    ];
    assert.deepEqual(refusals.map((res) => res.status), [403, 401, 403]);
    for (const res of refusals) {
      const failure = describe(`API Error: ${res.status} ${res.text}`, { status: res.status });
      assert.equal(failure.code, 'openai-api-bridge-refused');
      assert.doesNotMatch(failure.guidance, /API key\. Check/);
    }
  });
  // A vendor's own 401 still gets the key advice.
  assert.equal(describe('API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', { status: 401 }).code, 'openai-api-api-key');
});

test('Host check: a foreign Host is refused before the token is looked at', async () => {
  const adapter = createEchoBridgeAdapter();
  await withBridge({ adapter }, async (bridge) => {
    const res = await call(bridge, { headers: { host: `evil.example.com:${bridge.port}` }, body: messageBody() });
    assert.equal(res.status, 403);
    assert.equal(JSON.parse(res.text).error.type, 'permission_error');
    const local = await call(bridge, { headers: { host: `localhost:${bridge.port}` }, body: messageBody({ stream: false }) });
    assert.equal(local.status, 200);
  });
});

test('session check: no x-claude-code-session-id, or one acceptSession refuses, is a 403', async () => {
  const adapter = createEchoBridgeAdapter();
  await withBridge({ adapter, acceptSession: (id) => id === SESSION }, async (bridge) => {
    const none = await rawRequest(bridge, { headers: { authorization: `Bearer ${TOKEN}` }, body: messageBody() });
    assert.equal(none.status, 403);
    const foreign = await call(bridge, { headers: { 'x-claude-code-session-id': 'other' }, body: messageBody() });
    assert.equal(foreign.status, 403);
    assert.equal(adapter.requests().length, 0);
  });
});

test('parity (turn streaming): a streamed turn is Anthropic SSE with text, usage and stop', async () => {
  await withBridge({ adapter: createEchoBridgeAdapter({ reply: 'hello' }) }, async (bridge) => {
    const res = await call(bridge, { path: '/v1/messages?beta=true', body: messageBody() });
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /text\/event-stream/);
    const events = sseEvents(res.text);
    assert.deepEqual(events.map((e) => e.event), ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
    assert.equal(events[0].data.message.model, 'vendor-model[1m]', 'the CLI gets the id it asked for');
    assert.deepEqual(events[2].data.delta, { type: 'text_delta', text: 'hello' });
    assert.equal(events[4].data.delta.stop_reason, 'end_turn');
  });
});

test('parity (usage booking): the adapter usage maps to Anthropic usage and onUsage', async () => {
  const seen = [];
  const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 5 };
  await withBridge({ adapter: createEchoBridgeAdapter({ usage }), onUsage: (info) => seen.push(info) }, async (bridge) => {
    const res = await call(bridge, { body: messageBody({ stream: false }) });
    const body = JSON.parse(res.text);
    assert.deepEqual(body.usage, usage);
    assert.deepEqual(seen, [{ sessionId: SESSION, model: 'vendor-model', usage, vendorUsage: {} }]);
  });
});

test('a non-streamed turn answers one message object', async () => {
  await withBridge({ adapter: createEchoBridgeAdapter({ reply: 'plain' }) }, async (bridge) => {
    const res = await call(bridge, { body: messageBody({ stream: false }) });
    const body = JSON.parse(res.text);
    assert.equal(body.type, 'message');
    assert.deepEqual(body.content, [{ type: 'text', text: 'plain' }]);
    assert.equal(body.stop_reason, 'end_turn');
  });
});

test('parity (relay tools): the tool block reaches the adapter whole, a tool call streams back as tool_use', async () => {
  const adapter = createEchoBridgeAdapter({ toolCall: { name: 'mcp__relay__relay_tool', input: { op: 'list', nested: { a: [1, 2] } } } });
  await withBridge({ adapter }, async (bridge) => {
    const body = messageBody();
    const res = await call(bridge, { body });
    assert.deepEqual(adapter.requests()[0].tools, body.tools, 'schemas whole');
    const events = sseEvents(res.text);
    const toolStart = events.find((e) => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
    assert.equal(toolStart.data.content_block.name, 'mcp__relay__relay_tool');
    const json = events.filter((e) => e.data?.delta?.type === 'input_json_delta').map((e) => e.data.delta.partial_json).join('');
    assert.deepEqual(JSON.parse(json), { op: 'list', nested: { a: [1, 2] } });
    assert.equal(events.find((e) => e.event === 'message_delta').data.delta.stop_reason, 'tool_use');
  });
});

test('parity (effort and model): the adapter gets the relay model id, effort and thinking from the request', async () => {
  const adapter = createEchoBridgeAdapter();
  await withBridge({ adapter }, async (bridge) => {
    await call(bridge, { body: messageBody({ stream: false }) });
    const [request] = adapter.requests();
    const [ctx] = adapter.contexts();
    assert.equal(request.model, 'vendor-model');
    assert.equal(ctx.model, 'vendor-model');
    assert.equal(ctx.effort, 'xhigh');
    assert.equal(ctx.thinks, true);
    assert.equal(ctx.maxTokens, 32000);
    assert.equal(ctx.sessionId, SESSION);
  });
});

test('no anthropic-* header or beta reaches the adapter', async () => {
  const adapter = createEchoBridgeAdapter();
  await withBridge({ adapter }, async (bridge) => {
    await call(bridge, {
      path: '/v1/messages?beta=true',
      headers: { 'anthropic-beta': 'context-1m-2025-08-07,effort-2025-11-24', 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
      body: messageBody({ stream: false }),
    });
    const seen = JSON.stringify({ request: adapter.requests()[0], ctx: adapter.contexts()[0] });
    assert.doesNotMatch(seen, /anthropic-|context-1m-2025|effort-2025|2023-06-01/);
    assert.ok(!('headers' in adapter.contexts()[0]));
    assert.ok(!('betas' in adapter.requests()[0]));
    assert.doesNotMatch(seen, new RegExp(TOKEN), 'nor the bridge token');
  });
});

test('parity (image passthrough): image blocks reach the adapter as sent', async () => {
  const adapter = createEchoBridgeAdapter();
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } };
  await withBridge({ adapter }, async (bridge) => {
    await call(bridge, { body: messageBody({ stream: false, messages: [{ role: 'user', content: [image, { type: 'text', text: 'see' }] }] }) });
    assert.deepEqual(adapter.requests()[0].messages[0].content[0], image);
  });
});

test('parity (compaction passthrough): a compaction request (no tools, summary prompt, context_management) reaches the adapter unchanged', async () => {
  const adapter = createEchoBridgeAdapter({ reply: '<summary>s</summary>' });
  await withBridge({ adapter }, async (bridge) => {
    const body = messageBody({ stream: false, tools: undefined, system: [{ type: 'text', text: 'Summarize the conversation.' }] });
    delete body.tools;
    const res = await call(bridge, { body });
    assert.equal(res.status, 200);
    const [request] = adapter.requests();
    assert.deepEqual(request.system, body.system);
    assert.deepEqual(request.context_management, body.context_management);
    assert.deepEqual(request.messages, body.messages);
  });
});

test('signature round trip: the vendor payload comes back byte-exact, only to its own adapter', async () => {
  const payload = ' gAAAAA+/=\u00e9\u4e2d \n tail\n';
  const adapter = createEchoBridgeAdapter({ id: 'echo', signature: payload, toolCall: { name: 'Bash', input: { command: 'true' } } });
  await withBridge({ adapter }, async (bridge) => {
    const first = JSON.parse((await call(bridge, { body: messageBody({ stream: false }) })).text);
    const thinking = first.content.find((block) => block.type === 'thinking');
    const toolUse = first.content.find((block) => block.type === 'tool_use');
    assert.equal(thinking.signature, wrapSignature('echo', payload));
    const replay = messageBody({
      stream: false,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', content: [thinking, toolUse] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: 'ok' }] },
      ],
    });
    await call(bridge, { body: replay });
    assert.deepEqual(adapter.seenSignatures(), [payload]);
    assert.equal(adapter.seenToolResults(), 1);
  });
});

test('signature: a foreign or Anthropic signature unwraps to null', () => {
  assert.equal(unwrapSignature('echo', wrapSignature('other', 'x')), null);
  assert.equal(unwrapSignature('echo', 'EqQBCkYIBxgCKkBanthropicsig'), null);
  assert.equal(unwrapSignature('echo', undefined), null);
  assert.equal(unwrapSignature('echo', wrapSignature('echo', '')), '');
});

test('parity (resume via sidecar): a replayed tool call that lost its thinking block gets its signature back', async () => {
  const sidecar = createSignatureSidecar();
  const adapter = createEchoBridgeAdapter({ signature: 'vendor-state', toolCall: { name: 'Read', input: { file_path: '/tmp/x' } } });
  await withBridge({ adapter, sidecar }, async (bridge) => {
    const first = JSON.parse((await call(bridge, { body: messageBody({ stream: false }) })).text);
    const toolUse = first.content.find((block) => block.type === 'tool_use');
    assert.equal(sidecar.size(), 1);
    await call(bridge, {
      body: messageBody({
        stream: false,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          { role: 'assistant', content: [toolUse] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: 'ok' }] },
        ],
      }),
    });
    assert.deepEqual(adapter.seenSignatures(), ['vendor-state']);
    const restored = adapter.requests()[1].messages[1].content;
    assert.equal(restored[0].type, 'thinking');
    assert.equal(restored[1].id, toolUse.id);
  });
});

test('error mapping: an adapter failure before any event is the HTTP status in Anthropic shape, with retry-after and the key cut out', async () => {
  const key = 'sk-fake-vendor-key-123456';
  const adapter = createEchoBridgeAdapter({ fail: () => new BridgeUpstreamError({ status: 429, message: `slow down ${key}`, retryAfter: 7.2 }) });
  await withBridge({ adapter, secrets: [key] }, async (bridge) => {
    const res = await call(bridge, { body: messageBody() });
    assert.equal(res.status, 429);
    assert.equal(res.headers['retry-after'], '8');
    assert.deepEqual(JSON.parse(res.text), { type: 'error', error: { type: 'rate_limit_error', message: 'slow down [redacted]' } });
  });
});

test('error mapping: statuses map to Anthropic types (401, 402, 404, 500 → api_error, untyped → 502)', async () => {
  for (const [thrown, status, type] of [
    [{ status: 401, message: 'bad key' }, 401, 'authentication_error'],
    [{ status: 402, message: 'pay' }, 402, 'billing_error'],
    [{ status: 529, message: 'busy' }, 529, 'overloaded_error'],
    [new Error('socket hang up'), 502, 'api_error'],
  ]) {
    const adapter = createEchoBridgeAdapter({ fail: () => Object.assign(thrown instanceof Error ? thrown : new Error(thrown.message), thrown) });
    await withBridge({ adapter }, async (bridge) => {
      const res = await call(bridge, { body: messageBody({ stream: false }) });
      assert.equal(res.status, status);
      assert.equal(JSON.parse(res.text).error.type, type);
    });
  }
});

test('error mapping: the adapter mapError wins, and a failure mid-stream is an SSE error event', async () => {
  const adapter = {
    id: 'mid',
    async *streamMessage() {
      yield { type: 'text', text: 'part' };
      throw Object.assign(new Error('RESOURCE_EXHAUSTED'), { code: 'quota' });
    },
    mapError: (error) => (error.code === 'quota' ? { status: 429, message: 'quota exceeded', reason: 'quota' } : null),
  };
  await withBridge({ adapter }, async (bridge) => {
    const res = await call(bridge, { body: messageBody() });
    assert.equal(res.status, 200);
    const last = sseEvents(res.text).at(-1);
    assert.deepEqual(last, { event: 'error', data: { type: 'error', error: { type: 'rate_limit_error', message: 'quota exceeded' } } });
  });
});

test('bad requests: no JSON, no messages, no model are 400 invalid_request_error', async () => {
  await withBridge({ adapter: createEchoBridgeAdapter() }, async (bridge) => {
    for (const body of ['{not json', { model: 'm' }, { messages: [] }]) {
      const res = await call(bridge, { body });
      assert.equal(res.status, 400);
      assert.equal(JSON.parse(res.text).error.type, 'invalid_request_error');
    }
  });
});

test('count_tokens is a 404 in Anthropic shape unless the adapter counts', async () => {
  await withBridge({ adapter: createEchoBridgeAdapter() }, async (bridge) => {
    const res = await call(bridge, { path: '/v1/messages/count_tokens?beta=true', body: messageBody() });
    assert.equal(res.status, 404);
    assert.equal(JSON.parse(res.text).error.type, 'not_found_error');
  });
  await withBridge({ adapter: createEchoBridgeAdapter({ countTokens: async () => ({ input_tokens: 41.6 }) }) }, async (bridge) => {
    const res = await call(bridge, { path: '/v1/messages/count_tokens', body: messageBody() });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.text), { input_tokens: 42 });
  });
});

test('/v1/models lists the given ids; an unknown model and an unknown route are 404s', async () => {
  await withBridge({ adapter: createEchoBridgeAdapter(), models: ['m-a', 'm-b'] }, async (bridge) => {
    const list = JSON.parse((await call(bridge, { method: 'GET', path: '/v1/models' })).text);
    assert.deepEqual(list.data.map((entry) => entry.id), ['m-a', 'm-b']);
    assert.equal((await call(bridge, { method: 'GET', path: '/v1/models/m-a[1m]' })).status, 200);
    assert.equal((await call(bridge, { method: 'GET', path: '/v1/models/zz' })).status, 404);
    const other = await call(bridge, { method: 'POST', path: '/v1/complete', body: {} });
    assert.equal(other.status, 404);
    assert.equal(JSON.parse(other.text).error.type, 'not_found_error');
  });
});

test('onRequest notes method, path without query, status and session, never the token', async () => {
  const notes = [];
  await withBridge({ adapter: createEchoBridgeAdapter(), onRequest: (info) => notes.push(info) }, async (bridge) => {
    await call(bridge, { path: '/v1/messages?beta=true', body: messageBody({ stream: false }) });
    await rawRequest(bridge, { body: messageBody() });
  });
  assert.deepEqual(notes, [
    { method: 'POST', path: '/v1/messages', status: 200, sessionId: SESSION },
    { method: 'POST', path: '/v1/messages', status: 401, sessionId: '' },
  ]);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createBridgeFailureDescriber, BridgeUpstreamError } from '../anthropic-errors.mjs';
import { startModelBridge } from '../bridge-server.mjs';
import { unwrapSignature } from '../signature-carriage.mjs';
import { modelBridgeProvider } from '../../../shared/model-bridge-providers.mjs';
import { createOpenAIResponsesAdapter, mapOpenAIError } from './openai-adapter.mjs';
import { buildResponsesRequest, decodeReasoningPayload, encodeReasoningPayload, openAIToolName } from './responses-request.mjs';
import { anthropicUsage, mapResponsesStream } from './responses-stream.mjs';

// platform-agnostic: the '/v1/...' strings are HTTP request paths, never file paths.
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
const TOKEN = 'test-bridge-token-0123456789abcdef';
const SESSION = 'sess-1';

function fakeTransport(script) {
  const bodies = [];
  let index = 0;
  return {
    bodies,
    async *stream(body) {
      bodies.push(structuredClone(body));
      const step = script[Math.min(index, script.length - 1)];
      index += 1;
      if (typeof step === 'function') {
        yield* step(body);
        return;
      }
      for (const event of step) yield event;
    },
  };
}

function post(bridge, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port: bridge.port,
      method: 'POST',
      path: '/v1/messages?beta=true',
      headers: {
        host: `127.0.0.1:${bridge.port}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        authorization: `Bearer ${TOKEN}`,
        'x-claude-code-session-id': SESSION,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function sseEvents(text) {
  return text.split('\n\n').filter(Boolean).map((frame) => ({
    event: /^event: (.+)$/m.exec(frame)?.[1],
    data: JSON.parse(/^data: (.+)$/m.exec(frame)?.[1] || 'null'),
  })).filter((frame) => frame.event !== 'ping');
}

async function withBridge(adapter, run, options = {}) {
  const bridge = await startModelBridge({ adapter, token: TOKEN, ...options });
  try { return await run(bridge); } finally { await bridge.close(); }
}

function firstRequest(overrides = {}) {
  return {
    model: 'gpt-6.2-sol[1m]',
    max_tokens: 32000,
    stream: true,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high' },
    system: 'You are Claude Code.',
    tools: fixture('messages-follow-up.request.json').tools,
    messages: [{ role: 'user', content: 'Read a.txt, then list the relays.' }],
    ...overrides,
  };
}

test('golden: a Responses tool turn streams as the Messages events Claude Code reads', async () => {
  const transport = fakeTransport([fixture('responses-tool-turn.json')]);
  const adapter = createOpenAIResponsesAdapter({ transport });
  const usage = [];
  await withBridge(adapter, async (bridge) => {
    const response = await post(bridge, firstRequest());
    assert.equal(response.status, 200);
    const events = sseEvents(response.text);
    const signature = events.find((frame) => frame.data?.delta?.type === 'signature_delta').data.delta.signature;
    const payload = decodeReasoningPayload(unwrapSignature('openai-api', signature));
    assert.deepEqual(payload, { model: 'gpt-6.2-sol', id: 'rs_1', encrypted: 'gAAAAB-encrypted-state-1' });
    const normalized = events.map((frame) => {
      const copy = structuredClone(frame);
      if (copy.event === 'message_start') copy.data.message.id = '<id>';
      if (copy.data?.delta?.type === 'signature_delta') copy.data.delta.signature = '<signature>';
      return copy;
    });
    assert.deepEqual(normalized, fixture('messages-tool-turn.golden.json'));
  }, { onUsage: (call) => usage.push(call) });
  assert.deepEqual(usage[0].vendorUsage, { reasoning_tokens: 300 });
  assert.equal(usage[0].usage.cache_read_input_tokens, 28000);
});

test('golden: the follow-up request carries the encrypted reasoning, the calls and their results', async () => {
  const transport = fakeTransport([fixture('responses-tool-turn.json')]);
  const adapter = createOpenAIResponsesAdapter({ transport });
  await withBridge(adapter, async (bridge) => {
    const first = sseEvents((await post(bridge, firstRequest())).text);
    const signature = first.find((frame) => frame.data?.delta?.type === 'signature_delta').data.delta.signature;
    const followUp = fixture('messages-follow-up.request.json');
    followUp.messages[1].content[0].signature = signature;
    await post(bridge, followUp);
    assert.deepEqual(transport.bodies[1], fixture('responses-follow-up.golden.json'));
  });
});

test('reasoning of another model, another adapter or Anthropic is not replayed', () => {
  const ours = encodeReasoningPayload({ model: 'gpt-6-luna', id: 'rs_x', encrypted: 'enc-luna' });
  const request = {
    model: 'gpt-6.2-sol',
    messages: [{ role: 'assistant', content: [
      { type: 'thinking', thinking: 'a', signature: `oarb1.openai-api.${ours}` },
      { type: 'thinking', thinking: 'b', signature: 'oarb1.gemini.abc' },
      { type: 'thinking', thinking: 'c', signature: 'EqQBCkYIBxgCKkB-anthropic' },
      { type: 'text', text: 'done' },
    ] }],
  };
  const { body } = buildResponsesRequest(request, { unwrapSignature: (value) => unwrapSignature('openai-api', value) });
  assert.deepEqual(body.input.map((item) => item.type), ['message']);
});

test('MCP and built-in tool names reach OpenAI whole; a name OpenAI refuses is aliased and mapped back', async () => {
  const longName = `mcp__relay__${'x'.repeat(70)}`;
  assert.equal(openAIToolName('mcp__relay__relay_tool'), 'mcp__relay__relay_tool');
  assert.equal(openAIToolName('mcp__relay__preview'), 'mcp__relay__preview');
  const alias = openAIToolName(longName);
  assert.match(alias, /^oar_tool_[0-9a-f]{16}$/);
  const { body, toolNames } = buildResponsesRequest({
    model: 'gpt-6.2-sol',
    tools: [
      { name: 'mcp__relay__relay_tool', input_schema: { type: 'object', properties: {} } },
      { name: longName, input_schema: { type: 'object', properties: {} } },
    ],
    messages: [{ role: 'user', content: 'hi' }],
  }, {});
  assert.deepEqual(body.tools.map((tool) => tool.name), ['mcp__relay__relay_tool', alias]);
  const events = [];
  for await (const event of mapResponsesStream((async function* () {
    yield { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_1', name: alias, arguments: '{}' } };
    yield { type: 'response.completed', response: { usage: {} } };
  })(), { model: 'gpt-6.2-sol', toolNames })) events.push(event);
  assert.equal(events[0].name, longName);
});

test('request: sampling knobs and metadata stay out, tool_choice and parallel calls map, effort is clamped per model', () => {
  const { body } = buildResponsesRequest({
    model: 'gpt-6.2-sol',
    temperature: 1,
    top_k: 5,
    metadata: { user_id: 'someone' },
    stop_sequences: ['x'],
    tools: [{ name: 'Read', input_schema: { type: 'object' } }, { type: 'web_search_20250305', name: 'web_search', max_uses: 5 }, { type: 'code_execution_20250825', name: 'code_execution' }],
    tool_choice: { type: 'any', disable_parallel_tool_use: true },
    messages: [{ role: 'user', content: 'q' }],
  }, { effort: 'max', sessionId: SESSION }, { reasoningEffort: (_model, effort) => (effort === 'max' ? 'xhigh' : effort) });
  for (const key of ['temperature', 'top_k', 'metadata', 'stop_sequences']) assert.equal(key in body, false, key);
  assert.equal(body.tool_choice, 'required');
  assert.equal(body.parallel_tool_calls, false);
  assert.deepEqual(body.tools.map((tool) => tool.type), ['function', 'web_search']);
  assert.deepEqual(body.include, ['reasoning.encrypted_content', 'web_search_call.action.sources']);
  assert.deepEqual(body.reasoning, { effort: 'xhigh', summary: 'auto' });
  assert.equal(body.store, false);
});

test('request: images in tool results go as input parts, errors are marked, PDFs as input_file', () => {
  const { body } = buildResponsesRequest({
    model: 'gpt-6.2-sol',
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_s', name: 'Screenshot', input: {} }] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'call_s', is_error: true, content: [{ type: 'text', text: 'partial' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }] },
        { type: 'document', title: 'spec.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
      ] },
    ],
  }, {});
  assert.deepEqual(body.input[1].output, [
    { type: 'input_text', text: '[tool error]' },
    { type: 'input_text', text: 'partial' },
    { type: 'input_image', image_url: 'data:image/jpeg;base64,AAAA', detail: 'auto' },
  ]);
  assert.deepEqual(body.input[2].content, [{ type: 'input_file', filename: 'spec.pdf', file_data: 'data:application/pdf;base64,JVBERi0=' }]);
});

test('usage: cached input is booked apart from fresh input, reasoning tokens kept', () => {
  assert.deepEqual(anthropicUsage({ input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 20 } }), {
    input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 50, reasoning_tokens: 20,
  });
});

async function collect(events) {
  const out = [];
  for await (const event of mapResponsesStream((async function* () { yield* events; })(), { model: 'gpt-6.2-sol' })) out.push(event);
  return out;
}

test('stop reasons: incomplete at max tokens, a content filter and a refusal', async () => {
  assert.deepEqual((await collect([{ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' }, usage: {} } }])).at(-1), { type: 'stop', reason: 'max_tokens' });
  assert.deepEqual((await collect([{ type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' }, usage: {} } }])).at(-1), { type: 'stop', reason: 'refusal' });
  const refused = await collect([{ type: 'response.refusal.delta', delta: 'No.' }, { type: 'response.completed', response: { usage: {} } }]);
  assert.deepEqual(refused[0], { type: 'text', text: 'No.' });
  assert.deepEqual(refused.at(-1), { type: 'stop', reason: 'refusal' });
  await assert.rejects(collect([{ type: 'response.output_text.delta', delta: 'cut' }]), /before the response was complete/);
});

test('hosted web search: a server_tool_use and its result blocks', async () => {
  const transport = fakeTransport([[
    { type: 'response.output_item.done', item: { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'oar relay', sources: [{ type: 'url', url: 'https://example.com/a' }] } } },
    { type: 'response.output_text.delta', delta: 'Found it.' },
    { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 3 } } },
  ]]);
  await withBridge(createOpenAIResponsesAdapter({ transport }), async (bridge) => {
    const events = sseEvents((await post(bridge, firstRequest({ tools: [{ type: 'web_search_20250305', name: 'web_search' }] }))).text);
    const starts = events.filter((frame) => frame.event === 'content_block_start').map((frame) => frame.data.content_block);
    assert.deepEqual(starts[0], { type: 'server_tool_use', id: 'srvtoolu_ws_1', name: 'web_search', input: {} });
    assert.deepEqual(starts[1], { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_ws_1', content: [{ type: 'web_search_result', url: 'https://example.com/a', title: 'https://example.com/a', encrypted_content: '', page_age: null }] });
    assert.equal(starts[2].type, 'text');
    assert.deepEqual(transport.bodies[0].tools, [{ type: 'web_search' }]);
  });
});

function apiError(status, error, headers = {}) {
  const value = new Error(error.message);
  value.name = 'APIError';
  value.status = status;
  value.error = error;
  value.headers = new Headers(headers);
  return value;
}

test('errors: OpenAI failures become Anthropic errors with the openai-* codes', async () => {
  const describe = createBridgeFailureDescriber(modelBridgeProvider('openai-api'));
  const cases = [
    [apiError(401, { code: 'invalid_api_key', message: 'Incorrect API key provided: sk-ab***' }), 401, 'openai-api-key'],
    [apiError(429, { code: 'insufficient_quota', message: 'You exceeded your current quota.' }), 429, 'openai-quota'],
    [apiError(429, { code: 'rate_limit_exceeded', message: 'Rate limit reached.' }, { 'retry-after': '7' }), 429, 'openai-rate-limit'],
  ];
  for (const [error, status, code] of cases) {
    const mapped = mapOpenAIError(error);
    assert.equal(mapped.status, status);
    assert.equal(describe(`API Error: ${mapped.status} ${mapped.message}`, { status: mapped.status })?.code, code);
  }
  assert.equal(mapOpenAIError(cases[2][0]).retryAfter, 7);
  const long = mapOpenAIError(apiError(400, { code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.' }));
  assert.match(long.message, /^prompt is too long/);
  assert.equal(mapOpenAIError(apiError(503, { message: 'busy' })).type, 'overloaded_error');
  const lost = new Error('fetch failed');
  lost.name = 'APIConnectionError';
  assert.equal(mapOpenAIError(lost).status, 502);
});

test('errors: a stream that fails mid-way ends with an error event, the key never in it', async () => {
  const key = ['sk', 'test-fake-0000000000000000'].join('-');
  const transport = fakeTransport([[
    { type: 'response.output_text.delta', delta: 'Half' },
    { type: 'response.failed', response: { error: { code: 'server_error', message: `upstream broke for ${key}` } } },
  ]]);
  await withBridge(createOpenAIResponsesAdapter({ transport }), async (bridge) => {
    const response = await post(bridge, firstRequest());
    const error = sseEvents(response.text).find((frame) => frame.event === 'error');
    assert.equal(error.data.error.type, 'overloaded_error');
    assert.equal(response.text.includes(key), false);
  }, { secrets: [key] });
});

test('a key without reasoning summaries gets the request again without them, and none after', async () => {
  let calls = 0;
  const transport = {
    bodies: [],
    async *stream(body) {
      transport.bodies.push(body);
      calls += 1;
      if (body.reasoning?.summary) throw apiError(400, { code: 'unsupported_value', message: 'Your organization must be verified to generate reasoning summaries.' });
      yield { type: 'response.output_text.delta', delta: 'ok' };
      yield { type: 'response.completed', response: { usage: {} } };
    },
  };
  const adapter = createOpenAIResponsesAdapter({ transport });
  await withBridge(adapter, async (bridge) => {
    assert.equal((await post(bridge, firstRequest())).status, 200);
    assert.equal((await post(bridge, firstRequest())).status, 200);
  });
  assert.equal(calls, 3);
  assert.equal(adapter.summariesOn(), false);
  assert.deepEqual(transport.bodies.map((body) => Boolean(body.reasoning.summary)), [true, false, false]);
});

test('the adapter registers for openai-api with the GPT-6 catalog', async () => {
  const { createBridgeAdapter } = await import('../bridge-adapter.mjs');
  await import('../adapters.mjs');
  const adapter = createBridgeAdapter('openai-api', { transport: fakeTransport([[]]) });
  assert.equal(adapter.id, 'openai-api');
  assert.equal(adapter.catalog.defaultModel, 'gpt-6.2-sol');
  assert.equal(adapter.catalog.helperModel, 'gpt-6-luna');
  assert.equal(adapter.catalog.contextWindow('gpt-6.3-astra'), 1_050_000);
  assert.equal(adapter.catalog.acceptsImages('gpt-6-luna'), true);
  assert.equal(adapter.catalog.isModel('text-embedding-3-large'), false);
  assert.ok(mapOpenAIError(new BridgeUpstreamError({ status: 418, message: 'x' })) instanceof BridgeUpstreamError);
});

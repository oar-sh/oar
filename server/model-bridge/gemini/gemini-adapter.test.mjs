import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { BridgeUpstreamError, createBridgeFailureDescriber } from '../anthropic-errors.mjs';
import { startModelBridge } from '../bridge-server.mjs';
import { createSignatureSidecar, unwrapSignature, wrapSignature } from '../signature-carriage.mjs';
import { modelBridgeProvider } from '../../../shared/model-bridge-providers.mjs';
import { createGeminiAdapter, mapGeminiError } from './gemini-adapter.mjs';
import { buildGeminiRequest, decodeGeminiSignature, encodeGeminiSignature, GEMINI_SKIP_SIGNATURE, geminiToolName } from './gemini-request.mjs';
import { geminiAnthropicUsage, mapGeminiStream } from './gemini-stream.mjs';

const TOKEN = 'test-bridge-token-0123456789abcdef';
const SESSION = 'sess-1';
const MODEL = 'gemini-helium';
// Opaque bytes as Google sends them: base64 that must come back unchanged.
const SIG_THOUGHT = Buffer.from('thought-state-\u0001\u00ff-one').toString('base64');
const SIG_CALL = Buffer.from('call-state-\u0002\u00fe-two').toString('base64');
const SIG_TEXT = Buffer.from('text-state-\u0003-three').toString('base64');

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
      for (const chunk of step) yield chunk;
    },
  };
}

const chunk = (parts, extra = {}) => ({ candidates: [{ content: { role: 'model', parts }, ...extra }] });

// A tool turn: a thought (signed), text, then two parallel calls, the first signed.
const TOOL_TURN = [
  chunk([{ text: 'Looking at the file first.', thought: true, thoughtSignature: SIG_THOUGHT }]),
  chunk([{ text: 'I will read it.' }]),
  chunk([
    { functionCall: { id: 'call_a', name: 'Read', args: { file_path: 'a.txt' } }, thoughtSignature: SIG_CALL },
    { functionCall: { id: 'call_b', name: 'mcp__relay__relay_tool', args: { action: 'list_relays' } } },
  ], { finishReason: 'STOP' }),
  { usageMetadata: { promptTokenCount: 12000, cachedContentTokenCount: 9000, candidatesTokenCount: 80, thoughtsTokenCount: 300, toolUsePromptTokenCount: 0 } },
];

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
      res.on('data', (part) => chunks.push(part));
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

// The assistant message as Claude Code keeps it from the stream.
function messageFromSse(events) {
  const content = [];
  for (const { event, data } of events) {
    if (event === 'content_block_start') content[data.index] = { ...data.content_block, _json: '' };
    if (event === 'content_block_delta') {
      const block = content[data.index];
      if (data.delta.type === 'text_delta') block.text += data.delta.text;
      if (data.delta.type === 'thinking_delta') block.thinking += data.delta.thinking;
      if (data.delta.type === 'signature_delta') block.signature = data.delta.signature;
      if (data.delta.type === 'input_json_delta') block._json += data.delta.partial_json;
    }
  }
  return {
    role: 'assistant',
    content: content.map(({ _json, ...block }) => (block.type === 'tool_use' ? { ...block, input: _json ? JSON.parse(_json) : {} } : block)),
  };
}

async function withBridge(adapter, run, options = {}) {
  const bridge = await startModelBridge({ adapter, token: TOKEN, ...options });
  try { return await run(bridge); } finally { await bridge.close(); }
}

const TOOLS = [
  { name: 'Read', description: 'Read a file', input_schema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'], additionalProperties: false } },
  { name: 'mcp__relay__relay_tool', description: 'Relay tool', input_schema: { type: 'object', properties: { action: { type: 'string' } } } },
];

function firstRequest(overrides = {}) {
  return {
    model: `${MODEL}[1m]`,
    max_tokens: 32000,
    stream: true,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'medium' },
    system: [{ type: 'text', text: 'You are Claude Code.' }],
    temperature: 1,
    metadata: { user_id: 'someone' },
    tools: TOOLS,
    messages: [{ role: 'user', content: 'Read a.txt, then list the relays.' }],
    ...overrides,
  };
}

function followUp(assistant) {
  return firstRequest({
    messages: [
      { role: 'user', content: 'Read a.txt, then list the relays.' },
      assistant,
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'call_a', content: 'hello from a.txt' },
        { type: 'tool_result', tool_use_id: 'call_b', content: [{ type: 'text', text: 'relay A' }], is_error: true },
      ] },
    ],
  });
}

test('a Gemini tool turn streams as Messages events: thinking, text, two tool calls, usage', async () => {
  const transport = fakeTransport([TOOL_TURN]);
  const usage = [];
  await withBridge(createGeminiAdapter({ transport }), async (bridge) => {
    const response = await post(bridge, firstRequest());
    assert.equal(response.status, 200);
    const message = messageFromSse(sseEvents(response.text));
    assert.deepEqual(message.content.map((block) => block.type), ['thinking', 'text', 'thinking', 'tool_use', 'tool_use']);
    assert.equal(message.content[0].thinking, 'Looking at the file first.');
    assert.deepEqual(decodeGeminiSignature(unwrapSignature('gemini', message.content[0].signature)), { model: MODEL, signature: SIG_THOUGHT, place: 'thought' });
    assert.deepEqual(decodeGeminiSignature(unwrapSignature('gemini', message.content[2].signature)), { model: MODEL, signature: SIG_CALL, place: 'call' });
    assert.deepEqual(message.content[3], { type: 'tool_use', id: 'call_a', name: 'Read', input: { file_path: 'a.txt' } });
    assert.equal(message.content[4].name, 'mcp__relay__relay_tool');
    const stop = sseEvents(response.text).find((frame) => frame.event === 'message_delta');
    assert.equal(stop.data.delta.stop_reason, 'tool_use');
  }, { onUsage: (call) => usage.push(call) });
  assert.deepEqual(usage[0].usage, { input_tokens: 3000, output_tokens: 380, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0 });
  assert.deepEqual(usage[0].vendorUsage, { reasoning_tokens: 300 });
});

test('round trip: every thought signature goes back on the exact part it came on, byte for byte', async () => {
  const transport = fakeTransport([TOOL_TURN, [chunk([{ text: 'Done.' }], { finishReason: 'STOP' })]]);
  await withBridge(createGeminiAdapter({ transport }), async (bridge) => {
    const assistant = messageFromSse(sseEvents((await post(bridge, firstRequest())).text));
    assert.equal((await post(bridge, followUp(assistant))).status, 200);
  });
  const [first, second] = transport.bodies;
  assert.deepEqual(first.contents, [{ role: 'user', parts: [{ text: 'Read a.txt, then list the relays.' }] }]);
  assert.deepEqual(second.contents[1], {
    role: 'model',
    parts: [
      { text: 'Looking at the file first.', thought: true, thoughtSignature: SIG_THOUGHT },
      { text: 'I will read it.' },
      { functionCall: { name: 'Read', args: { file_path: 'a.txt' }, id: 'call_a' }, thoughtSignature: SIG_CALL },
      { functionCall: { name: 'mcp__relay__relay_tool', args: { action: 'list_relays' }, id: 'call_b' } },
    ],
  });
  assert.deepEqual(second.contents[2], {
    role: 'user',
    parts: [
      { functionResponse: { name: 'Read', response: { output: 'hello from a.txt' }, id: 'call_a' } },
      { functionResponse: { name: 'mcp__relay__relay_tool', response: { error: 'relay A' }, id: 'call_b' } },
    ],
  });
});

test('round trip: a replay that lost its thinking blocks gets the call signature back from the sidecar', async () => {
  const transport = fakeTransport([TOOL_TURN, [chunk([{ text: 'Done.' }], { finishReason: 'STOP' })]]);
  const sidecar = createSignatureSidecar();
  await withBridge(createGeminiAdapter({ transport }), async (bridge) => {
    const assistant = messageFromSse(sseEvents((await post(bridge, firstRequest())).text));
    // Claude Code drops empty thinking blocks; a compaction rewrites them.
    const stripped = { ...assistant, content: assistant.content.filter((block) => block.type !== 'thinking') };
    assert.equal((await post(bridge, followUp(stripped))).status, 200);
  }, { sidecar });
  const call = transport.bodies[1].contents[1].parts.find((part) => part.functionCall?.id === 'call_a');
  assert.equal(call.thoughtSignature, SIG_CALL);
});

test('a text answer\'s signature (on the last, empty part) goes back on its text', async () => {
  const transport = fakeTransport([
    [chunk([{ text: 'All ' }]), chunk([{ text: 'done.' }]), chunk([{ text: '', thoughtSignature: SIG_TEXT }], { finishReason: 'STOP' })],
    [chunk([{ text: 'ok' }], { finishReason: 'STOP' })],
  ]);
  await withBridge(createGeminiAdapter({ transport }), async (bridge) => {
    const assistant = messageFromSse(sseEvents((await post(bridge, firstRequest({ tools: [] }))).text));
    assert.deepEqual(assistant.content.map((block) => block.type), ['text', 'thinking']);
    await post(bridge, firstRequest({ tools: [], messages: [{ role: 'user', content: 'hi' }, assistant, { role: 'user', content: 'thanks' }] }));
  });
  assert.deepEqual(transport.bodies[1].contents[1], { role: 'model', parts: [{ text: 'All done.', thoughtSignature: SIG_TEXT }] });
});

test('a text signature whose thinking block comes ahead of its text (a client that moved the thinking first) still goes on that text', () => {
  const ours = (place, signature) => wrapSignature('gemini', encodeGeminiSignature({ model: MODEL, signature, place }));
  const { body } = buildGeminiRequest(firstRequest({
    model: MODEL,
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: '', signature: ours('text', SIG_TEXT) },
        { type: 'text', text: 'All done.' },
      ] },
    ],
  }), { unwrapSignature: (signature) => unwrapSignature('gemini', signature) });
  assert.deepEqual(body.contents[1].parts, [{ text: 'All done.', thoughtSignature: SIG_TEXT }]);
});

test('signatures of another model, adapter or Anthropic are not replayed; an unsigned first call gets the skip value', () => {
  const ours = (model, place, signature) => wrapSignature('gemini', encodeGeminiSignature({ model, signature, place }));
  const { body } = buildGeminiRequest(firstRequest({
    model: MODEL,
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'x', signature: ours('gemini-4-neon', 'call', SIG_CALL) },
        { type: 'thinking', thinking: 'y', signature: wrapSignature('openai-api', 'abc') },
        { type: 'thinking', thinking: 'z', signature: 'EqQBCkYIBRgCKkAnthropicSignature' },
        { type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: 'a' } },
        { type: 'tool_use', id: 'c2', name: 'Read', input: { file_path: 'b' } },
      ] },
    ],
  }), { unwrapSignature: (signature) => unwrapSignature('gemini', signature) });
  assert.deepEqual(body.contents[1].parts, [
    { functionCall: { name: 'Read', args: { file_path: 'a' }, id: 'c1' }, thoughtSignature: GEMINI_SKIP_SIGNATURE },
    { functionCall: { name: 'Read', args: { file_path: 'b' }, id: 'c2' } },
  ]);
});

test('request: system, thinking level per model and effort, tools as JSON schema, no sampling knobs', () => {
  const { body, toolNames } = buildGeminiRequest(firstRequest({ model: MODEL }), { effort: 'xhigh', thinks: true }, {
    thinkingLevel: (model, effort) => (model === MODEL ? effort : null),
    maxOutputTokens: 65_536,
  });
  assert.equal(body.model, MODEL);
  assert.equal(body.config.systemInstruction, 'You are Claude Code.');
  assert.deepEqual(body.config.thinkingConfig, { includeThoughts: true, thinkingLevel: 'xhigh' });
  assert.equal(body.config.maxOutputTokens, 32000);
  assert.deepEqual(body.config.toolConfig, { functionCallingConfig: { mode: 'AUTO' } });
  const [declarations] = body.config.tools;
  assert.equal('$schema' in declarations.functionDeclarations[0].parametersJsonSchema, false);
  assert.equal(declarations.functionDeclarations[0].parametersJsonSchema.additionalProperties, false);
  assert.equal(toolNames.get('mcp__relay__relay_tool'), 'mcp__relay__relay_tool');
  for (const key of ['temperature', 'topP', 'topK', 'metadata']) assert.equal(key in body.config, false);
  assert.equal(JSON.stringify(body).includes('someone'), false, 'the CLI\'s user id stays out');
});

test('request: tool_choice maps; a name Gemini refuses is aliased and mapped back', async () => {
  const odd = 'tool with spaces/and#signs';
  assert.match(geminiToolName(odd), /^oar_tool_[0-9a-f]{16}$/);
  const { body, toolNames } = buildGeminiRequest(firstRequest({ tools: [{ name: odd, input_schema: { type: 'object' } }], tool_choice: { type: 'tool', name: odd } }));
  assert.deepEqual(body.config.toolConfig.functionCallingConfig, { mode: 'ANY', allowedFunctionNames: [geminiToolName(odd)] });
  const events = [];
  for await (const event of mapGeminiStream((async function* () {
    yield chunk([{ functionCall: { name: geminiToolName(odd), args: {} } }], { finishReason: 'STOP' });
  })(), { model: MODEL, toolNames })) events.push(event);
  assert.equal(events.find((event) => event.type === 'tool_use').name, odd);
  assert.match(events.find((event) => event.type === 'tool_use').id, /^toolu_gem_[0-9a-f]{24}$/);
});

test('request: images, PDFs and image tool results go as inlineData', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } };
  const { body } = buildGeminiRequest(firstRequest({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'look' }, image, { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBE' } }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'a picture' }, image] }] },
    ],
  }));
  assert.deepEqual(body.contents[0].parts, [{ text: 'look' }, { inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } }, { inlineData: { mimeType: 'application/pdf', data: 'JVBE' } }]);
  assert.deepEqual(body.contents[2].parts, [
    { functionResponse: { name: 'Read', response: { output: 'a picture' }, id: 't1' } },
    { inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } },
  ]);
});

test('web search: Google Search alone, its grounding as a server_tool_use and its results', async () => {
  const { body } = buildGeminiRequest(firstRequest({ tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }] }));
  assert.deepEqual(body.config.tools, [{ googleSearch: {} }]);
  assert.equal('toolConfig' in body.config, false);
  const events = [];
  for await (const event of mapGeminiStream((async function* () {
    yield chunk([{ text: 'Found it.' }], { finishReason: 'STOP', groundingMetadata: { webSearchQueries: ['oar relay'], groundingChunks: [{ web: { uri: 'https://example.com/a', title: 'A' } }] } });
  })(), { model: MODEL })) events.push(event);
  const use = events.find((event) => event.type === 'server_tool_use');
  assert.deepEqual(use.input, { query: 'oar relay' });
  assert.deepEqual(events.find((event) => event.type === 'web_search_result').content.map((entry) => entry.url), ['https://example.com/a']);
});

test('usage: cached input apart, thoughts counted as output and kept for the booking', () => {
  assert.deepEqual(geminiAnthropicUsage({ promptTokenCount: 1000, toolUsePromptTokenCount: 50, cachedContentTokenCount: 600, candidatesTokenCount: 40, thoughtsTokenCount: 60 }), {
    input_tokens: 450, cache_read_input_tokens: 600, cache_creation_input_tokens: 0, output_tokens: 100, reasoning_tokens: 60,
  });
});

test('stop reasons: max tokens, a safety stop, a blocked prompt; a malformed call and a cut stream throw', async () => {
  const run = async (chunks) => {
    const events = [];
    for await (const event of mapGeminiStream((async function* () { yield* chunks; })(), { model: MODEL })) events.push(event);
    return events.find((event) => event.type === 'stop')?.reason;
  };
  assert.equal(await run([chunk([{ text: 'a' }], { finishReason: 'MAX_TOKENS' })]), 'max_tokens');
  assert.equal(await run([chunk([{ text: 'a' }], { finishReason: 'SAFETY' })]), 'refusal');
  assert.equal(await run([{ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }]), 'refusal');
  await assert.rejects(run([chunk([], { finishReason: 'MALFORMED_FUNCTION_CALL' })]), (error) => error.status === 500);
  await assert.rejects(run([chunk([], { finishReason: 'MISSING_THOUGHT_SIGNATURE' })]), (error) => error.status === 400);
  await assert.rejects(run([chunk([{ text: 'a' }])]), (error) => error.status === 502);
});

test('errors: Gemini failures become Anthropic errors with the gemini-* codes', () => {
  const describe = createBridgeFailureDescriber(modelBridgeProvider('gemini'));
  const apiError = (status, message, code) => Object.assign(new Error(JSON.stringify({ error: { code: status, message, status: code } })), { status });
  const cases = [
    [apiError(400, 'API key not valid. Please pass a valid API key.', 'INVALID_ARGUMENT'), 401, 'gemini-api-key'],
    [apiError(403, 'Permission denied.', 'PERMISSION_DENIED'), 403, 'gemini-api-key'],
    [apiError(429, 'You exceeded your current quota, please check your plan and billing details.', 'RESOURCE_EXHAUSTED'), 429, 'gemini-quota'],
    [apiError(429, 'Too many requests.', 'RESOURCE_EXHAUSTED'), 429, 'gemini-rate-limit'],
  ];
  for (const [error, status, code] of cases) {
    const mapped = mapGeminiError(error);
    assert.equal(mapped.status, status, error.message);
    assert.equal(describe(mapped.message, { status: mapped.status })?.code, code, mapped.message);
  }
  assert.match(mapGeminiError(apiError(400, 'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).', 'INVALID_ARGUMENT')).message, /^prompt is too long/);
  assert.equal(mapGeminiError(apiError(503, 'The model is overloaded.', 'UNAVAILABLE')).status, 529);
  assert.equal(mapGeminiError(apiError(500, 'Internal error.', 'INTERNAL')).status, 500);
  assert.equal(mapGeminiError(new Error('plain')), null);
  const own = new BridgeUpstreamError({ status: 418, message: 'x' });
  assert.equal(mapGeminiError(own), own);
});

test('errors: a stream that fails mid-way ends with an error event, the key never in it', async () => {
  const key = ['AIza', 'FAKEFAKEFAKEFAKEFAKEFAKE0000wxyz123'].join('');
  const transport = fakeTransport([async function* () {
    yield chunk([{ text: 'partial' }]);
    throw Object.assign(new Error(JSON.stringify({ error: { code: 500, message: `internal for key ${key}`, status: 'INTERNAL' } })), { status: 500 });
  }]);
  await withBridge(createGeminiAdapter({ transport }), async (bridge) => {
    const response = await post(bridge, firstRequest());
    const error = sseEvents(response.text).find((frame) => frame.event === 'error');
    assert.equal(error.data.error.type, 'api_error');
    assert.equal(response.text.includes(key), false);
  }, { secrets: [key] });
});

test('the adapter registers for gemini with the Gemini catalog', async () => {
  const { createBridgeAdapter } = await import('../bridge-adapter.mjs');
  await import('../adapters.mjs');
  const adapter = createBridgeAdapter('gemini', { transport: fakeTransport([[]]) });
  assert.equal(adapter.id, 'gemini');
  assert.equal(adapter.catalog.defaultModel, 'gemini-helium');
  assert.equal(adapter.catalog.helperModel, 'gemini-3.5-flash-lite');
  assert.equal(adapter.catalog.contextWindow('gemini-4-neon'), 1_048_576);
  assert.equal(adapter.catalog.acceptsImages('gemini-3.8-flash'), true);
  assert.equal(adapter.catalog.isModel('gemini-3.1-flash-image'), false);
  assert.equal(adapter.catalog.isModel('gemini-2.5-flash-preview-tts'), false);
  assert.equal(adapter.catalog.isModel('gemini-5-future'), true);
  assert.throws(() => createBridgeAdapter('gemini', { apiKey: '', baseUrl: 'https://generativelanguage.googleapis.com' }), /gemini-api-key-not-configured/);
});

#!/usr/bin/env node
// A proof on the bundled Claude Code CLI for the model bridge
// (server/model-bridge/): what the CLI asks of an Anthropic Messages endpoint
// when it runs on a model that is not Claude's, and that the bridge answers
// all of it. Nothing leaves the loopback interface and no real key is
// involved: every key is a short placeholder, and every connection that is
// not to a loopback listener goes to a proxy trap that refuses it.
//
//   nice -n 19 node scripts/model-bridge-cli-proof.mjs [--mode=capture|bridge]
//
// --mode=capture: the CLI talks to a fake Anthropic API directly, as a
//   bridge backend's spawn sets it up (ANTHROPIC_BASE_URL, a bearer token,
//   a model id of another vendor's with the `[1m]` suffix, the aliases pinned
//   to it). The fake API keeps every request (method, path, query, header
//   names, anthropic-beta and anthropic-version, the body's top-level keys,
//   the tools by name) and answers /v1/messages with a thinking block, a
//   tool call and then text. Two spawns: with Claude Code's defaults, and
//   with the switches the bridge backends set (bridgeCliEnv). This is what
//   the bridge's routes are built from.
// --mode=bridge (the default): the same turn through the bridge itself, on
//   the echo backend the bridge's tests use (no vendor). It checks that every
//   request the CLI made was answered by a route of the bridge, that the
//   bearer token is the bridge's and no vendor key reached the CLI, that the
//   thinking signature the backend gave came back byte for byte in the next
//   request, and that the turn ended with the backend's answer. The relay's
//   own MCP tools (relay_tool, preview) must reach the backend whole, with
//   every field of their schemas, as the switches load all tools up front.
//   Then the session ids: a turn that starts a sub-agent, a /compact on
//   resume and a turn after it, with the x-claude-code-session-id of every
//   request they make.
// --mode=openai: the real `openai-api` worker path: startModelBridgeWorker
//   with the OpenAI Responses adapter, the openai SDK (the pinned test copy)
//   and createBridgeClaudeBackend's spawnEnv and liveFlagSettings, against a
//   fake Responses endpoint on the loopback interface. The worker env is
//   taken as a worker takes it (takeModelBridgeWorkerEnv). It checks that
//   the key reaches the vendor and no CLI env or command line, that the
//   encrypted reasoning comes back on the next call, that relay_tool keeps
//   its whole name, and that the calls are booked. Run once per lever
//   variant ("switches", "levers"); each prints the size of its first
//   main-loop call (bytes, ~tokens at 4 bytes a token, and $ at the default
//   model's input price) for the cost ledger.
//
// It prints what it saw (names and shapes, never a value). Exit code 0 = all
// checks passed.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { startClaudeSession } from '../server/claude-worker/claude-sdk-adapter.mjs';
import { resolveAgentSdkSource } from '../server/agent-sdk-loader.mjs';
import { CLAUDE_CLI_KEY_CHAT_SETTINGS, claudeCliPinnedEnv } from '../server/claude-worker/claude-cli-pinned-env.mjs';
import { createPreviewToolDefinition } from '../server/claude-worker/claude-preview-tool.mjs';
import { createRemoteRelayToolDefinition } from '../server/claude-worker/claude-remote-relay-tool.mjs';
import { bridgeCliEnv } from '../server/model-bridge/bridge-cli-env.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(resolveAgentSdkSource('claude')?.dir || ROOT, 'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude');
const TURN_TIMEOUT_MS = 240_000;
const MODES = ['capture', 'bridge', 'openai'];
const modeArg = process.argv.slice(2).find((arg) => arg.startsWith('--mode='));
const MODE = modeArg ? modeArg.slice('--mode='.length) : 'bridge';
if (!MODES.includes(MODE)) {
  console.error(`usage: node scripts/model-bridge-cli-proof.mjs [--mode=${MODES.join('|')}]`);
  process.exit(2);
}

const PLACEHOLDERS = {
  'the bridge token': 'oar-bridge-test-5560',
  'the vendor key (worker env)': 'sk-vendor-test-5561',
};
const VENDOR_KEY = PLACEHOLDERS['the vendor key (worker env)'];
const MODEL = 'bridge-test-model';
// A signature with every kind of byte JSON could change: quotes, a slash,
// unicode, padding, a newline.
const SIGNATURE = 'sig/+=="\u00e9\u2603\\n\nEND';
function nameOf(value) {
  if (value === undefined) return 'absent';
  const text = String(value).replace(/^Bearer\s+/i, '');
  const name = Object.entries(PLACEHOLDERS).find(([, placeholder]) => placeholder === text)?.[0];
  return `${/^Bearer\s/i.test(String(value)) ? 'Bearer ' : ''}${name || (text ? 'an unknown value' : 'empty')}`;
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

let requests = [];
function record(listener, req, body) {
  let parsed = null;
  try { parsed = JSON.parse(body); } catch { parsed = null; }
  const url = new URL(String(req.url || '/'), 'http://x');
  const entry = {
    listener,
    method: req.method,
    path: url.pathname,
    query: [...url.searchParams.keys()].sort(),
    model: parsed?.model || null,
    stream: parsed?.stream === true,
    xApiKey: nameOf(req.headers['x-api-key']),
    authorization: nameOf(req.headers.authorization),
    anthropicVersion: req.headers['anthropic-version'] || null,
    anthropicBeta: String(req.headers['anthropic-beta'] || '').split(',').map((flag) => flag.trim()).filter(Boolean).sort(),
    headerNames: Object.keys(req.headers).sort(),
    sessionId: String(req.headers['x-claude-code-session-id'] || ''),
    toolsBytes: Array.isArray(parsed?.tools) ? Buffer.byteLength(JSON.stringify(parsed.tools)) : 0,
    bodyKeys: parsed && typeof parsed === 'object' ? Object.keys(parsed).sort() : [],
    tools: Array.isArray(parsed?.tools) ? parsed.tools.map((tool) => tool.name || tool.type).sort() : [],
    serverTools: Array.isArray(parsed?.tools) ? parsed.tools.filter((tool) => tool.type && tool.type !== 'custom' && !tool.input_schema).map((tool) => tool.type) : [],
    thinking: parsed?.thinking ?? null,
    outputConfig: parsed?.output_config ?? null,
    contextManagement: parsed?.context_management ? Object.keys(parsed.context_management) : null,
    maxTokens: parsed?.max_tokens ?? null,
    signatures: Array.isArray(parsed?.messages)
      ? parsed.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .filter((block) => block?.type === 'thinking').map((block) => block.signature)
      : [],
    toolResults: Array.isArray(parsed?.messages)
      ? parsed.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block?.type === 'tool_result').length
      : 0,
  };
  requests.push(entry);
  return { entry, parsed };
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// The fake Anthropic API of --mode=capture: a main-loop request (one that
// carries tools) without a tool result gets a thinking block and a Bash
// call; one with a tool result gets text. Helper requests (no tools: titles,
// summaries) get text.
let messageCount = 0;
function answerMessages(res, parsed, entry) {
  messageCount += 1;
  const id = `msg_fake_${messageCount}`;
  const usage = { input_tokens: 12, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const wantsTool = entry.tools.includes('Bash') && entry.toolResults === 0;
  const blocks = wantsTool
    ? [
      { type: 'thinking', thinking: 'I run echo.', signature: SIGNATURE },
      { type: 'tool_use', id: `toolu_fake_${messageCount}`, name: 'Bash', input: { command: 'echo bridge-proof', description: 'Echo' } },
    ]
    : [{ type: 'text', text: 'PONG' }];
  const stopReason = wantsTool ? 'tool_use' : 'end_turn';
  if (parsed?.stream !== true) {
    res.writeHead(200, { 'content-type': 'application/json', 'request-id': `req_fake_${messageCount}` });
    res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model: parsed?.model, content: blocks, stop_reason: stopReason, stop_sequence: null, usage }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': `req_fake_${messageCount}` });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  send('message_start', { message: { id, type: 'message', role: 'assistant', model: parsed?.model, content: [], stop_reason: null, stop_sequence: null, usage } });
  blocks.forEach((block, index) => {
    if (block.type === 'thinking') {
      send('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      send('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: block.thinking } });
      send('content_block_delta', { index, delta: { type: 'signature_delta', signature: block.signature } });
    } else if (block.type === 'tool_use') {
      send('content_block_start', { index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
      send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    } else {
      send('content_block_start', { index, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } });
    }
    send('content_block_stop', { index });
  });
  send('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 2 } });
  send('message_stop', {});
  res.end();
}
async function fakeApiHandler(req, res) {
  const body = await readBody(req);
  const { entry, parsed } = record('fake API', req, body);
  if (req.method === 'POST' && entry.path === '/v1/messages') return answerMessages(res, parsed, entry);
  if (req.method === 'POST' && entry.path === '/v1/messages/count_tokens') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ input_tokens: 12 }));
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not on the fake API' } }));
}

const trapped = [];
const trap = http.createServer((req, res) => {
  trapped.push(`${req.method} ${String(req.url || '').replace(/\?.*$/, '')}`);
  res.writeHead(502);
  res.end();
});
trap.on('connect', (req, socket) => {
  trapped.push(`CONNECT ${req.url}`);
  socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
});
const trapPort = await listen(trap);

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-model-bridge-cli-proof-'));
const home = path.join(temp, 'home');
const configDir = path.join(temp, 'bridge-claude');
const work = path.join(temp, 'work');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });
fs.mkdirSync(work, { recursive: true });

for (const name of Object.keys(process.env)) {
  if (/^(ANTHROPIC_|CLAUDE_|COPILOT_|OAR_|OPENAI_|GEMINI_|GOOGLE_)/.test(name)) delete process.env[name];
}
Object.assign(process.env, {
  HOME: home,
  XDG_CONFIG_HOME: path.join(temp, 'xdg-config'),
  XDG_CACHE_HOME: path.join(temp, 'xdg-cache'),
  XDG_DATA_HOME: path.join(temp, 'xdg-data'),
  XDG_STATE_HOME: path.join(temp, 'xdg-state'),
  DISABLE_AUTOUPDATER: '1',
  HTTPS_PROXY: `http://127.0.0.1:${trapPort}`,
  HTTP_PROXY: `http://127.0.0.1:${trapPort}`,
  https_proxy: `http://127.0.0.1:${trapPort}`,
  http_proxy: `http://127.0.0.1:${trapPort}`,
  NO_PROXY: '127.0.0.1,localhost',
  no_proxy: '127.0.0.1,localhost',
  // What a worker of a bridge kind holds; it must never reach the CLI.
  OAR_BRIDGE_VENDOR_KEY: VENDOR_KEY,
});

/** A backend as a bridge kind's: endpoint, token, aliases, the bridge switches. */
function captureBackend(baseUrl, { bridgeSwitches }) {
  const cliModel = `${MODEL}[1m]`;
  const spawnEnv = (baseEnv = process.env) => {
    const next = {};
    for (const [key, value] of Object.entries(baseEnv)) {
      if (/^(ANTHROPIC_|CLAUDE_CODE_|OAR_)/.test(key)) continue;
      next[key] = value;
    }
    Object.assign(next, {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: PLACEHOLDERS['the bridge token'],
      ANTHROPIC_MODEL: cliModel,
      ANTHROPIC_DEFAULT_OPUS_MODEL: cliModel,
      ANTHROPIC_DEFAULT_SONNET_MODEL: cliModel,
      ANTHROPIC_DEFAULT_FABLE_MODEL: cliModel,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: cliModel,
      ANTHROPIC_SMALL_FAST_MODEL: cliModel,
      CLAUDE_CODE_SUBAGENT_MODEL: cliModel,
      CLAUDE_CONFIG_DIR: configDir,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_EFFORT_LEVEL: 'high',
      ...(bridgeSwitches ? bridgeCliEnv({ maxContextTokens: 1_000_000 }) : {}),
    });
    return next;
  };
  return {
    id: 'bridge-proof',
    claudeModels: false,
    cliModel: () => cliModel,
    effortOption: () => 'high',
    thinkingEnabled: () => true,
    spawnEnv,
    flagSettings: () => ({ ...CLAUDE_CLI_KEY_CHAT_SETTINGS }),
    liveFlagSettings(cliEnv = spawnEnv()) {
      return { env: { ...claudeCliPinnedEnv(cliEnv), ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: PLACEHOLDERS['the bridge token'] }, apiKeyHelper: '' };
    },
  };
}

// The relay's MCP tools register when the session has an API helper; the
// proof's never answers (no tool is called).
const fakeApi = async () => ({ ok: false, error: 'not in the proof' });
const RELAY_TOOLS = Object.fromEntries([createRemoteRelayToolDefinition({ api: fakeApi }), createPreviewToolDefinition({ api: fakeApi })]
  .map((definition) => [`mcp__relay__${definition.name}`, definition]));

function schemaKeys(inputSchema) {
  const shape = inputSchema?.shape ?? inputSchema;
  return Object.keys(shape || {}).sort();
}

/** What is missing from a relay tool as a request carried it ([] = whole). */
const descriptionCuts = [];
function relayToolGaps(tools) {
  const gaps = [];
  for (const [name, definition] of Object.entries(RELAY_TOOLS)) {
    const tool = (tools || []).find((entry) => entry?.name === name);
    if (!tool) { gaps.push(`${name}: absent`); continue; }
    if (tool.defer_loading) gaps.push(`${name}: deferred`);
    // Claude Code caps an MCP tool's description (a Claude session gets the
    // same cut): the text must be the definition's, or its head.
    const description = String(tool.description || '');
    const head = description.replace(/\s*…\s*\[truncated\]\s*$/, '');
    if (description !== definition.description && !(head.length > 0 && definition.description.startsWith(head))) {
      gaps.push(`${name}: description differs`);
    }
    if (description !== definition.description) descriptionCuts.push(`${name} ${head.length}/${definition.description.length} chars`);
    const keys = Object.keys(tool.input_schema?.properties || {}).sort();
    const expected = schemaKeys(definition.inputSchema);
    if (keys.join(',') !== expected.join(',')) gaps.push(`${name}: schema fields ${keys.length}/${expected.length}`);
  }
  return gaps;
}

function cliVersion() {
  try {
    return execFileSync(CLI, ['--version'], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } }).trim();
  } catch (error) {
    return `unknown (${String(error?.message || error).slice(0, 80)})`;
  }
}

async function runTurn(label, backend, { content = 'Run `echo bridge-proof` with Bash, then reply with the single word PONG.', resume = '', model = MODEL, onTick = null } = {}) {
  requests = [];
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), TURN_TIMEOUT_MS);
  const cliEnvs = [];
  const watched = { ...backend, spawnEnv: (...args) => { const env = backend.spawnEnv(...args); cliEnvs.push(env); return env; } };
  const turn = startClaudeSession({
    content,
    resume,
    api: fakeApi,
    cwd: work,
    model,
    relayMode: 'autopilot',
    abortController,
    canUseTool: async (_name, input) => ({ behavior: 'allow', updatedInput: input }),
    pathToClaudeCodeExecutable: CLI,
    backend: watched,
  });
  let result = null;
  let failure = '';
  const ticker = onTick ? setInterval(onTick, 100) : null;
  try {
    for await (const message of turn) {
      if (message.type === 'result') {
        result = message;
        turn.endInput();
      }
    }
  } catch (error) {
    failure = String(error?.message || error).slice(0, 200);
  } finally {
    clearTimeout(timer);
    if (ticker) clearInterval(ticker);
    turn.endInput?.();
  }
  console.log(`\n== ${label}`);
  for (const entry of requests) {
    console.log(`  ${entry.listener}: ${entry.method} ${entry.path}${entry.query.length ? `?${entry.query.join('&')}` : ''}${entry.model ? ` (${entry.model}${entry.stream ? ', stream' : ''})` : ''} — authorization: ${entry.authorization}; x-api-key: ${entry.xApiKey}; anthropic-version: ${entry.anthropicVersion}`);
    console.log(`    anthropic-beta: ${entry.anthropicBeta.join(', ') || 'none'}`);
    console.log(`    headers: ${entry.headerNames.join(', ')}`);
    console.log(`    body: ${entry.bodyKeys.join(', ')}; max_tokens ${entry.maxTokens}; thinking ${JSON.stringify(entry.thinking)}; output_config ${JSON.stringify(entry.outputConfig)}; context_management ${JSON.stringify(entry.contextManagement)}`);
    console.log(`    tools (${entry.tools.length}, ${entry.toolsBytes} bytes of JSON, ~${Math.round(entry.toolsBytes / 4)} tokens): ${entry.tools.join(', ')}${entry.serverTools.length ? `; server tools: ${entry.serverTools.join(', ')}` : ''}`);
    console.log(`    thinking signatures carried back: ${entry.signatures.length}${entry.signatures.length ? ` (byte-exact: ${entry.signatures.every((sig) => sig === SIGNATURE)})` : ''}; tool results: ${entry.toolResults}`);
  }
  console.log(`result: ${result ? `${result.subtype}${result.is_error ? ' (error)' : ''}: ${String(result.result || '').slice(0, 80)}` : `none${failure ? ` (${failure})` : ''}`}`);
  console.log(`proxy trap: ${trapped.length ? trapped.join(', ') : 'nothing'}`);
  return { result, seen: [...requests], cliEnvs, sessionId: result?.session_id || '' };
}

function vendorKeyIn(env) {
  return Object.entries(env || {}).filter(([, value]) => String(value).includes(VENDOR_KEY)).map(([key]) => key);
}

// The CLI processes this proof started: their command lines and envs, read
// from /proc while a turn runs (Linux), for the vendor key.
const seenCliProcesses = new Map();
function scanCliProcesses() {
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)); } catch { return; }
  for (const pid of pids) {
    let cmdline = '';
    try { cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
    if (!cmdline.includes(CLI)) continue;
    let environ = '';
    try { environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8'); } catch {}
    const prior = seenCliProcesses.get(pid) || { argvHasKey: false, envHasKey: false };
    seenCliProcesses.set(pid, {
      argvHasKey: prior.argvHasKey || cmdline.includes(VENDOR_KEY),
      envHasKey: prior.envHasKey || environ.includes(VENDOR_KEY),
    });
  }
}

// The fake Responses endpoint of --mode=openai. A main-loop call (tools with
// Bash) without a function_call_output gets a reasoning item (encrypted
// state) and a Bash call; with one, text. Calls without tools (titles) get text.
const ENCRYPTED = 'gAAAAB-proof-encrypted-state';
const vendorCalls = [];
function fakeResponsesHandler(req, res) {
  readBody(req).then((body) => {
    let parsed = null;
    try { parsed = JSON.parse(body); } catch { parsed = null; }
    const url = new URL(String(req.url || '/'), 'http://x');
    const input = Array.isArray(parsed?.input) ? parsed.input : [];
    const tools = Array.isArray(parsed?.tools) ? parsed.tools : [];
    const call = {
      method: req.method,
      path: url.pathname,
      authorization: nameOf(req.headers.authorization),
      stainless: Object.keys(req.headers).filter((name) => name.startsWith('x-stainless')),
      bytes: Buffer.byteLength(body),
      toolsBytes: Buffer.byteLength(JSON.stringify(tools)),
      tools: tools.map((tool) => tool.name || tool.type),
      agentToolBytes: Buffer.byteLength(JSON.stringify(tools.find((tool) => tool.name === 'Agent') || null)),
      exploreAgentOffered: /\bExplore\b/.test(JSON.stringify(tools.find((tool) => tool.name === 'Agent') || '')),
      instructionsBytes: Buffer.byteLength(String(parsed?.instructions || '')),
      store: parsed?.store,
      include: parsed?.include || [],
      reasoningBack: input.filter((item) => item?.type === 'reasoning' && item.encrypted_content === ENCRYPTED).length,
      outputs: input.filter((item) => item?.type === 'function_call_output').length,
    };
    vendorCalls.push(call);
    if (req.method !== 'POST' || url.pathname !== '/v1/responses') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'not on the fake endpoint' } }));
    }
    const wantsTool = call.tools.includes('Bash') && call.outputs === 0;
    const inputTokens = Math.round(call.bytes / 4);
    const events = [{ type: 'response.created', response: { id: 'resp_proof', status: 'in_progress' } }];
    if (wantsTool) {
      events.push({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_proof', summary: [], encrypted_content: ENCRYPTED } });
      events.push({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_proof', call_id: `call_${vendorCalls.length}`, name: 'Bash', arguments: JSON.stringify({ command: 'echo bridge-proof', description: 'Echo' }) } });
    } else {
      events.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_proof', role: 'assistant', content: [] } });
      events.push({ type: 'response.output_text.delta', item_id: 'msg_proof', output_index: 0, content_index: 0, delta: 'PONG' });
      events.push({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_proof', role: 'assistant', content: [] } });
    }
    events.push({ type: 'response.completed', response: { id: 'resp_proof', status: 'completed', usage: { input_tokens: inputTokens, input_tokens_details: { cached_tokens: Math.floor(inputTokens / 2) }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 8 }, total_tokens: inputTokens + 20 } } });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
}

async function runOpenAIProof() {
  const { startModelBridgeWorker, takeModelBridgeWorkerEnv } = await import('../server/model-bridge/bridge-session-worker.mjs');
  const { BRIDGE_LEVER_VARIANTS } = await import('../server/model-bridge/bridge-levers.mjs');
  const { openAIApiModel, OPENAI_API_DEFAULT_MODEL } = await import('../shared/openai-api-models.mjs');
  const { MODEL_BRIDGE_PRICE_TABLES, priceRowAt } = await import('../shared/model-bridge-pricing.mjs');
  const fake = http.createServer(fakeResponsesHandler);
  servers.push(fake);
  const fakeUrl = `http://127.0.0.1:${await listen(fake)}/v1`;
  const model = OPENAI_API_DEFAULT_MODEL;
  const price = priceRowAt(MODEL_BRIDGE_PRICE_TABLES['openai-api'], model, new Date().toISOString());
  check('the default model is in the dated table and the price table', !!openAIApiModel(model) && !!price, `${model}, input $${price?.input}/1M`);
  const sizes = [];
  for (const [variant, levers] of Object.entries(BRIDGE_LEVER_VARIANTS)) {
    // The worker's env as the relay's launch sets it; the worker takes the
    // key (and every OPENAI_*) out of it before anything runs.
    const workerEnv = {
      ...process.env,
      COPILOT_WEB_RELAY_WORKER_KIND: 'openai-api',
      MODEL_BRIDGE_API_KEY: VENDOR_KEY,
      MODEL_BRIDGE_RELAY_MODEL: model,
      MODEL_BRIDGE_BASE_URL: fakeUrl,
      MODEL_BRIDGE_CLAUDE_CONFIG_DIR: path.join(temp, `openai-claude-${variant}`),
      MODEL_BRIDGE_LEVERS: JSON.stringify(levers),
      OPENAI_API_KEY: VENDOR_KEY,
      OPENAI_LOG: 'debug',
    };
    const settings = takeModelBridgeWorkerEnv(workerEnv);
    // OAR_BRIDGE_VENDOR_KEY is the proof's own decoy (the CLI env must drop it).
    check(`${variant}: the worker env holds no key after the take`, !Object.entries(workerEnv).some(([key, value]) => key !== 'OAR_BRIDGE_VENDOR_KEY' && String(value).includes(VENDOR_KEY)));
    const { backend, bridge, ledger } = await startModelBridgeWorker({ settings, sessionId: `proof-${variant}` });
    servers.push({ close: (done) => bridge.close().then(done), closeAllConnections() {} });
    vendorCalls.length = 0;
    seenCliProcesses.clear();
    const turn = await runTurn(`openai-api, levers "${variant}"`, backend, { model, onTick: scanCliProcesses });
    const posts = vendorCalls.filter((call) => call.path === '/v1/responses');
    const main = posts.filter((call) => call.tools.includes('Bash'));
    check(`${variant}: every vendor call carried the key as bearer and no X-Stainless header`, posts.length > 0 && posts.every((call) => call.authorization === 'Bearer the vendor key (worker env)' && call.stainless.length === 0));
    check(`${variant}: only POST /v1/responses reached the vendor`, vendorCalls.every((call) => call.method === 'POST' && call.path === '/v1/responses'), [...new Set(vendorCalls.map((call) => `${call.method} ${call.path}`))].join(', '));
    check(`${variant}: store false and the encrypted reasoning asked for`, posts.every((call) => call.store === false && call.include.includes('reasoning.encrypted_content')));
    check(`${variant}: the encrypted reasoning came back on the next call`, main.some((call) => call.outputs > 0 && call.reasoningBack === 1));
    const relayToolWhole = !levers.relayTool || main.some((call) => call.tools.includes('mcp__relay__relay_tool'));
    check(`${variant}: relay_tool reached the vendor under its whole name (when on)`, relayToolWhole);
    check(`${variant}: preview is ${levers.preview ? 'offered' : 'off'}`, main.length > 0 && main.every((call) => call.tools.includes('mcp__relay__preview') === levers.preview));
    check(`${variant}: the vendor key was in no CLI env`, turn.cliEnvs.length > 0 && turn.cliEnvs.every((env) => vendorKeyIn(env).length === 0));
    const live = backend.liveFlagSettings(turn.cliEnvs[0]);
    check(`${variant}: the vendor key is not in the live flag settings`, !JSON.stringify(live).includes(VENDOR_KEY));
    const processes = [...seenCliProcesses.values()];
    check(`${variant}: the vendor key was in no CLI command line or process env`, processes.length > 0 && processes.every((entry) => !entry.argvHasKey && !entry.envHasKey), `${processes.length} CLI process(es) read from /proc`);
    check(`${variant}: the turn ended with the vendor's answer`, turn.result?.subtype === 'success' && /PONG/.test(String(turn.result?.result || '')));
    const booked = ledger.peek(model);
    check(`${variant}: every model call was booked with its cached tokens and a cost`, !!booked && booked.calls >= main.length && booked.cacheReadTokens > 0 && booked.costUsd > 0,
      booked ? `${booked.calls} call(s), $${booked.costUsd?.toFixed(6)}` : 'none');
    const first = main[0];
    if (first) {
      const tokens = Math.round(first.bytes / 4);
      const leverEnv = Object.entries(turn.cliEnvs[0] || {}).filter(([key]) => /^(CLAUDE_CODE_(SUBAGENT_MODEL|DISABLE_EXPLORE_PLAN_AGENTS|SIMPLE_SYSTEM_PROMPT|AUTO_COMPACT_WINDOW|MAX_CONTEXT_TOKENS)|ENABLE_TOOL_SEARCH)$/.test(key));
      sizes.push({ variant, tools: first.tools.length, bytes: first.bytes, toolsBytes: first.toolsBytes, agentToolBytes: first.agentToolBytes, exploreAgentOffered: first.exploreAgentOffered, instructionsBytes: first.instructionsBytes, leverEnv: leverEnv.map(([key, value]) => `${key}=${value}`).join(' '), tokens, usd: (tokens / 1_000_000) * price.input });
    }
  }
  console.log('\nfirst main-loop call, per lever variant (uncached; ~4 bytes a token):');
  for (const size of sizes) {
    console.log(`  ${size.variant}: ${size.tools} tools; ${size.bytes} bytes (${size.toolsBytes} of them tools, ${size.agentToolBytes} the Agent tool, Explore offered: ${size.exploreAgentOffered}; instructions ${size.instructionsBytes}); ~${size.tokens} tokens; ~$${size.usd.toFixed(4)} at ${model}'s input price`);
    console.log(`    lever env: ${size.leverEnv || 'none'}`);
  }
}

const servers = [trap];
try {
  check('the bundled CLI is there', fs.existsSync(CLI), path.relative(ROOT, CLI));
  console.log(`CLI version: ${cliVersion()}; SDK folder: ${path.basename(resolveAgentSdkSource('claude')?.dir || 'checkout')}`);
  if (MODE === 'capture') {
    const fake = http.createServer((req, res) => { fakeApiHandler(req, res); });
    servers.push(fake);
    const fakeUrl = `http://127.0.0.1:${await listen(fake)}`;
    for (const bridgeSwitches of [false, true]) {
      const label = bridgeSwitches ? 'capture with the bridge switches (bridgeCliEnv)' : 'capture with Claude Code\'s defaults';
      const turn = await runTurn(label, captureBackend(fakeUrl, { bridgeSwitches }));
      const routes = [...new Set(turn.seen.map((entry) => `${entry.method} ${entry.path}`))].sort();
      console.log(`routes: ${routes.join(', ')}`);
      console.log(`anthropic-beta union: ${[...new Set(turn.seen.flatMap((entry) => entry.anthropicBeta))].sort().join(', ') || 'none'}`);
      check(`${label}: every request carried the bridge token as bearer`, turn.seen.length > 0 && turn.seen.every((entry) => entry.authorization === 'Bearer the bridge token' && entry.xApiKey === 'absent'));
      check(`${label}: the signature came back byte-exact`, turn.seen.some((entry) => entry.signatures.length > 0 && entry.signatures.every((sig) => sig === SIGNATURE)));
      check(`${label}: the turn ended with the fake answer`, turn.result?.subtype === 'success' && /PONG/.test(String(turn.result?.result || '')));
      check(`${label}: the vendor key was in no CLI env`, turn.cliEnvs.every((env) => vendorKeyIn(env).length === 0));
      const main = turn.seen.filter((entry) => entry.tools.includes('Bash'));
      console.log(`tool block of a main-loop request: ${main.map((entry) => entry.toolsBytes).join(', ')} bytes of JSON`);
    }
  } else if (MODE === 'openai') {
    await runOpenAIProof();
  } else {
    const { startModelBridge } = await import('../server/model-bridge/bridge-server.mjs');
    const { createEchoBridgeAdapter } = await import('../server/model-bridge/echo-bridge-adapter-test-fixtures.mjs');
    const echo = createEchoBridgeAdapter({ toolCall: { name: 'Bash', input: { command: 'echo bridge-proof', description: 'Echo' } }, signature: SIGNATURE, reply: 'PONG' });
    const seenByBridge = [];
    const bridge = await startModelBridge({
      adapter: echo,
      token: PLACEHOLDERS['the bridge token'],
      onRequest: (info) => seenByBridge.push(info),
    });
    servers.push({ close: (done) => bridge.close().then(done), closeAllConnections() {} });
    const turn = await runTurn('the CLI through the bridge on the echo backend', captureBackend(bridge.baseUrl, { bridgeSwitches: true }));
    const unanswered = seenByBridge.filter((info) => info.status === 404);
    check('every request the CLI made had a route on the bridge', seenByBridge.length > 0 && unanswered.length === 0, unanswered.map((info) => `${info.method} ${info.path}`).join(', '));
    check('no request was refused for its token', !seenByBridge.some((info) => info.status === 401));
    check('the echo backend got the signature back byte-exact', echo.seenSignatures().length > 0 && echo.seenSignatures().every((sig) => sig === SIGNATURE), `${echo.seenSignatures().length} seen`);
    check('the echo backend saw the tool result', echo.seenToolResults() > 0);
    check('the vendor key was in no CLI env', turn.cliEnvs.every((env) => vendorKeyIn(env).length === 0));
    check('the turn ended with the backend\'s answer', turn.result?.subtype === 'success' && /PONG/.test(String(turn.result?.result || '')));
    console.log(`bridge routes hit: ${[...new Set(seenByBridge.map((info) => `${info.method} ${info.path} ${info.status}`))].sort().join(', ')}`);
    const mainRequests = echo.requests().filter((request) => (request.tools || []).some((tool) => tool.name === 'Bash'));
    const gaps = mainRequests.length ? relayToolGaps(mainRequests[0].tools) : ['no main-loop request'];
    check('relay_tool and preview reached the backend whole', gaps.length === 0, gaps.join('; '));
    if (descriptionCuts.length) console.log(`MCP descriptions cut by the CLI (as for Claude): ${[...new Set(descriptionCuts)].join(', ')}`);
    check('no request reached the backend with a header or beta field', echo.requests().every((request) => !('headers' in request) && !('betas' in request))
      && echo.contexts().every((ctx) => Object.keys(ctx).sort().join(',') === 'effort,maxTokens,model,sessionId,signal,thinks,unwrapSignature'));
    if (mainRequests.length) {
      const bytes = Buffer.byteLength(JSON.stringify(mainRequests[0].tools));
      console.log(`tool block through the bridge: ${mainRequests[0].tools.length} tools, ${bytes} bytes of JSON (~${Math.round(bytes / 4)} tokens at 4 bytes a token)`);
    }

    // The session ids: a sub-agent, a /compact on resume, a turn after it.
    let subAgentRequests = 0;
    const sessionAdapter = {
      id: 'echo',
      label: 'Echo',
      async *streamMessage(request) {
        const text = JSON.stringify(request.messages);
        const last = request.messages.at(-1);
        const results = Array.isArray(last?.content) ? last.content.filter((block) => block?.type === 'tool_result').length : 0;
        const hasAgent = (request.tools || []).some((tool) => tool.name === 'Agent');
        const first = JSON.stringify(request.messages[0] ?? '');
        if (first.includes('reply SUB-DONE and nothing else')) subAgentRequests += 1;
        if (text.includes('SUB-TASK-MARKER')) {
          if (hasAgent && results === 0 && !text.includes('reply SUB-DONE')) {
            yield { type: 'tool_use', id: `toolu_agent_${Date.now()}`, name: 'Agent', input: { description: 'Sub task', prompt: 'SUB-TASK-MARKER: reply SUB-DONE and nothing else.', subagent_type: 'general-purpose' } };
            yield { type: 'stop', reason: 'tool_use' };
            return;
          }
          yield { type: 'text', text: results ? 'PONG' : 'SUB-DONE' };
        } else {
          yield { type: 'text', text: /summar/i.test(text) ? 'Summary: the proof ran a sub-agent.' : 'PONG' };
        }
        yield { type: 'usage', input_tokens: 5, output_tokens: 2 };
        yield { type: 'stop', reason: 'end_turn' };
      },
    };
    const seenIds = [];
    const idBridge = await startModelBridge({ adapter: sessionAdapter, token: PLACEHOLDERS['the bridge token'], onRequest: (info) => seenIds.push(info) });
    servers.push({ close: (done) => idBridge.close().then(done), closeAllConnections() {} });
    const idBackend = captureBackend(idBridge.baseUrl, { bridgeSwitches: true });
    const phases = [];
    const sub = await runTurn('a turn that starts a sub-agent', idBackend, { content: 'SUB-TASK-MARKER: start the sub-agent, then reply PONG.' });
    phases.push(['sub-agent turn', seenIds.splice(0), sub.sessionId]);
    const compact = sub.sessionId ? await runTurn('/compact on resume', idBackend, { content: '/compact', resume: sub.sessionId }) : null;
    phases.push(['/compact on resume', seenIds.splice(0), compact?.sessionId || '']);
    const after = sub.sessionId ? await runTurn('a turn after the compaction', idBackend, { content: 'Reply PONG.', resume: sub.sessionId }) : null;
    phases.push(['turn after compaction', seenIds.splice(0), after?.sessionId || '']);
    for (const [name, infos, resultId] of phases) {
      const ids = [...new Set(infos.map((info) => info.sessionId || '(none)'))];
      console.log(`session ids, ${name}: ${infos.length} requests, header ids ${ids.map((id) => (id === sub.sessionId ? 'the first session' : id === resultId ? 'this result\'s session' : id)).join(', ')}; result session ${resultId === sub.sessionId ? 'the first session' : resultId || 'none'}`);
    }
    check('every request of those paths carried a session id', phases.every(([, infos]) => infos.length > 0 && infos.every((info) => info.sessionId)));
    check('the sub-agent ran through the bridge', subAgentRequests > 0, `${subAgentRequests} request(s)`);
  }
  check('nothing went to the proxy trap', trapped.length === 0, trapped.join(', '));
} catch (error) {
  check('the proof ran to the end', false, String(error?.stack || error?.message || error).slice(0, 400));
} finally {
  await Promise.all(servers.map((server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); })));
  fs.rmSync(temp, { recursive: true, force: true });
  console.log(`temp folder removed: ${!fs.existsSync(temp)}`);
}
const failed = results.filter((entry) => !entry.ok).length;
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall checks passed');
process.exit(failed ? 1 : 0);

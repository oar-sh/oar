import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import {
  OAR_MCP_CALLER_KIND_ENV,
  OAR_MCP_STEP_ONLY_ENV,
  OAR_MCP_STEP_ONLY_REFUSED,
  stepOnlyRelayArgs,
  OAR_MCP_DEFAULT_PROTOCOL_VERSION,
  OAR_MCP_WAIT_CAPS,
  OAR_MCP_RELAY_ENV_KEYS,
  OAR_MCP_SERVER_SCRIPT_PATH,
  OAR_MCP_TOOLS_UNAVAILABLE,
  buildOarMcpServerLaunch,
  capRelayToolWait,
  createOarMcpServer,
  oarMcpWaitCap,
  parseConversationIdArg,
  parseToolsArg,
  withOarMcpTools,
} from './oar-mcp-server.mjs';
import {
  REMOTE_RELAY_TOOL_DESCRIPTION,
  REMOTE_RELAY_TOOL_INPUT_SCHEMA,
} from '../../shared/remote-relay-contract.mjs';
import { PREVIEW_TOOL_DESCRIPTION, PREVIEW_TOOL_INPUT_SCHEMA } from '../../shared/preview-tool-core.mjs';
import { REMOTE_RELAY_NOTIFY_SENTENCE } from '../../shared/remote-relay-notify.mjs';
import { mintAgentTokenWithKey, mintStepTokenWithKey } from '../../shared/relay-credentials.mjs';
import { loadStepToken } from '../../shared/worker-runtime/config-loader.mjs';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

const TOKEN = 'test-token-oar-mcp';
const LOCKED = {
  ok: false,
  code: 'REMOTE_RELAY_LOCKED',
  error: 'Ask the user to mention @linux-test to allow work on that relay.',
};

// ─── a fake relay ────────────────────────────────────────────────────────────

const SUMMARY_PATH = '/api/remote-relays/summary';

// `summary`: how the relay's summary route answers (no server start may ask it).
async function startFakeRelay({ summary = 'fails', hangTool = false, token = TOKEN } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      const entry = { method: req.method, url: req.url, headers: req.headers, body, dropped: false };
      requests.push(entry);
      // The caller hung up before the answer: what the real route reads as
      // "stop waiting, withdraw the card".
      res.on('close', () => { if (!res.writableEnded) entry.dropped = true; });
      const answer = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.headers.authorization !== `Bearer ${token}`) return answer(401, { error: 'unauthorized' });
      if (req.method === 'GET' && req.url === SUMMARY_PATH) return summary === 'hangs' ? undefined : answer(503, { error: 'busy' });
      if (req.method === 'POST' && req.url === '/api/remote-relays/tool') {
        if (hangTool) return undefined; // a remote turn that never ends
        if (body?.action === 'list_sessions') return answer(403, LOCKED);
        return answer(200, { ok: true, summary: `${body.action} ok`, received: body });
      }
      if (req.method === 'GET' && req.url.split('?')[0] === '/api/previews') return answer(200, { enabled: true, previews: [] });
      return answer(404, { error: 'not found' });
    });
  });
  // The spawned MCP server reaches it by fetch.
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

function writeRelayConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-mcp-test-'));
  const configPath = path.join(dir, 'config.json');
  // The port is deliberately wrong: COPILOT_WEB_RELAY_SERVER_URL must win.
  // No token in it: the config never holds one.
  fs.writeFileSync(configPath, JSON.stringify({ port: 9 }));
  return { dir, configPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// ─── a JSON-RPC client over the child's stdio ────────────────────────────────

function startMcp({ args, env, replaceEnv = false }) {
  const child = spawn(process.execPath, [OAR_MCP_SERVER_SCRIPT_PATH, ...args], {
    env: replaceEnv ? env : { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = [];
  const nonProtocolLines = [];
  let stderr = '';
  let waiters = [];
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      messages.push(JSON.parse(line));
    } catch {
      nonProtocolLines.push(line);
    }
    waiters = waiters.filter((waiter) => !waiter());
  });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  let nextId = 1;

  function waitForMessage(predicate, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}; stderr: ${stderr}`)), 10_000);
      const check = () => {
        const found = messages.find(predicate);
        if (!found) return false;
        clearTimeout(timer);
        resolve(found);
        return true;
      };
      if (!check()) waiters.push(check);
    });
  }

  return {
    child,
    messages,
    nonProtocolLines,
    exited,
    stderr: () => stderr,
    send(message) {
      child.stdin.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
    },
    request(method, params) {
      const id = nextId++;
      this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
      return waitForMessage((message) => message.id === id, `${method} #${id}`);
    },
    notify(method, params) {
      this.send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
    },
    waitForMessage,
    async close() {
      child.stdin.end();
      return exited;
    },
  };
}

// `env`: the session's OAR_AGENT_TOKEN, as the relay sets it for every
// session's processes; `derive`: none, the token comes from the relay's
// secrets file in the data folder instead.
async function withMcp({ summary = 'fails', hangTool = false, derive = false, env: launchEnv = {} } = {}, run) {
  const config = writeRelayConfig();
  let token = TOKEN;
  const extraEnv = { OAR_AGENT_TOKEN: TOKEN, ...launchEnv };
  if (derive) {
    const dataDir = path.join(config.dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const agentKey = crypto.randomBytes(32).toString('base64url');
    fs.writeFileSync(path.join(dataDir, 'relay-secrets.json'), JSON.stringify({ version: 1, owner: { hash: 'a'.repeat(64) }, agentKey }));
    token = mintAgentTokenWithKey(agentKey, { kind: 's', subject: 'conv-mcp-1' });
    delete extraEnv.OAR_AGENT_TOKEN;
    extraEnv.COPILOT_WEB_RELAY_DATA_DIR = dataDir;
  }
  const relay = await startFakeRelay({ summary, hangTool, token });
  // The notify switch comes only from the test's launchEnv, never from the
  // environment the tests run in (a relay with Telegram set up has it on).
  const { OAR_TELEGRAM_NOTIFY: _inheritedNotify, ...parentEnv } = process.env;
  const env = { ...parentEnv, COPILOT_WEB_RELAY_CONFIG: config.configPath, COPILOT_WEB_RELAY_SERVER_URL: relay.url, ...extraEnv };
  if (derive) delete env.OAR_AGENT_TOKEN;
  const mcp = startMcp({
    args: ['--conversation-id', 'conv-mcp-1'],
    env,
    replaceEnv: true,
  });
  try {
    await run({ mcp, relay });
  } finally {
    const code = await mcp.close();
    await relay.close();
    config.cleanup();
    assert.equal(code, 0, 'closing stdin ends the server cleanly');
    assert.deepEqual(mcp.nonProtocolLines, [], 'stdout carries protocol frames only');
  }
}

// ─── end to end over stdio ───────────────────────────────────────────────────

test('initialize echoes a supported protocol version and announces the tools capability', async () => {
  await withMcp({}, async ({ mcp }) => {
    const init = await mcp.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.equal(init.result.serverInfo.name, 'oar');
    assert.equal(typeof init.result.serverInfo.version, 'string');

    const unknown = await mcp.request('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
    assert.equal(unknown.result.protocolVersion, OAR_MCP_DEFAULT_PROTOCOL_VERSION);
    assert.equal(OAR_MCP_DEFAULT_PROTOCOL_VERSION, '2025-06-18');

    const countBefore = mcp.messages.length;
    mcp.notify('notifications/initialized');
    const ping = await mcp.request('ping');
    assert.deepEqual(ping.result, {});
    assert.equal(mcp.messages.length, countBefore + 1, 'a notification gets no answer');
  });
});

test('tools/list offers relay_tool and preview with the shared schemas', async () => {
  await withMcp({ summary: 'hangs' }, async ({ mcp, relay }) => {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const listed = await mcp.request('tools/list', {});
    const byName = Object.fromEntries(listed.result.tools.map((tool) => [tool.name, tool]));
    assert.deepEqual(Object.keys(byName).sort(), ['preview', 'relay_tool']);
    assert.equal(byName.relay_tool.description, REMOTE_RELAY_TOOL_DESCRIPTION);
    assert.deepEqual(byName.relay_tool.inputSchema, REMOTE_RELAY_TOOL_INPUT_SCHEMA);
    assert.equal(byName.preview.description, PREVIEW_TOOL_DESCRIPTION);
    assert.deepEqual(byName.preview.inputSchema, PREVIEW_TOOL_INPUT_SCHEMA);

    // Listed without asking the relay anything.
    await mcp.request('tools/list', {});
    assert.equal(relay.requests.some((request) => request.url === SUMMARY_PATH), false);
  });
});

test('tools/list offers notify on relay_tool exactly when the launch env has the notify switch on', async () => {
  const relayToolOf = async (env) => {
    let relayTool = null;
    await withMcp({ summary: 'hangs', env }, async ({ mcp }) => {
      await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      const listed = await mcp.request('tools/list', {});
      relayTool = listed.result.tools.find((tool) => tool.name === 'relay_tool');
    });
    return relayTool;
  };
  const offered = await relayToolOf({ OAR_TELEGRAM_NOTIFY: '1' });
  assert.equal(offered.description, `${REMOTE_RELAY_TOOL_DESCRIPTION} ${REMOTE_RELAY_NOTIFY_SENTENCE}`);
  assert.deepEqual(offered.inputSchema.properties.action.enum, [...REMOTE_RELAY_TOOL_INPUT_SCHEMA.properties.action.enum, 'notify']);
  assert.equal(offered.inputSchema.properties.forward_reply.type, 'boolean');
  assert.ok(offered.inputSchema.properties.urgency, 'urgency is there for notify');
  for (const env of [{}, { OAR_TELEGRAM_NOTIFY: '0' }]) {
    const plain = await relayToolOf(env);
    assert.equal(plain.description, REMOTE_RELAY_TOOL_DESCRIPTION);
    assert.deepEqual(plain.inputSchema, REMOTE_RELAY_TOOL_INPUT_SCHEMA);
  }
});

test('createOarMcpServer lists notify only when told so', async () => {
  const relayToolOf = async (options) => (await createOarMcpServer({ api: async () => ({}), ...options }).listTools())
    .find((tool) => tool.name === 'relay_tool');
  const offered = await relayToolOf({ notify: true });
  assert.ok(offered.inputSchema.properties.action.enum.includes('notify'));
  assert.ok(offered.description.endsWith(REMOTE_RELAY_NOTIFY_SENTENCE));
  const plain = await relayToolOf({ notify: false });
  assert.deepEqual(plain.inputSchema, REMOTE_RELAY_TOOL_INPUT_SCHEMA);
  assert.equal(plain.description, REMOTE_RELAY_TOOL_DESCRIPTION);
});

test('tools/call relay_tool forwards { conversationId, action, args } with the session\'s agent token', async () => {
  await withMcp({}, async ({ mcp, relay }) => {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const called = await mcp.request('tools/call', {
      name: 'relay_tool',
      arguments: { action: 'send', relay: 'linux-test', session: 'sess-7', text: 'run the report builder tests' },
    });
    assert.equal(called.result.isError, undefined);
    assert.equal(called.result.content.length, 1);
    assert.equal(called.result.content[0].type, 'text');
    const payload = JSON.parse(called.result.content[0].text);
    assert.equal(payload.ok, true);

    const forwarded = relay.requests.find((request) => request.url === '/api/remote-relays/tool');
    assert.equal(forwarded.method, 'POST');
    assert.equal(forwarded.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(forwarded.headers['x-relay-conversation-id'], 'conv-mcp-1');
    assert.equal(forwarded.headers['x-relay-process-pid'], undefined, 'never posing as a session worker');
    assert.deepEqual(forwarded.body, {
      conversationId: 'conv-mcp-1',
      action: 'send',
      args: {
        relay: 'linux-test',
        session: 'sess-7',
        text: 'run the report builder tests',
        wait_seconds: 120,
        if_busy: 'queue',
      },
    });
  });
});

test('the old name remote_relay still dispatches, but only relay_tool is listed', async () => {
  await withMcp({}, async ({ mcp, relay }) => {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const listed = await mcp.request('tools/list', {});
    assert.ok(!listed.result.tools.some((tool) => tool.name === 'remote_relay'), 'never listed');
    const called = await mcp.request('tools/call', { name: 'remote_relay', arguments: { action: 'list_relays' } });
    assert.equal(called.error, undefined);
    assert.equal(JSON.parse(called.result.content[0].text).ok, true);
    const forwarded = relay.requests.filter((request) => request.url === '/api/remote-relays/tool');
    assert.deepEqual(forwarded.map((request) => request.body.action), ['list_relays']);
  });
});

test('a refusal from the relay reaches the model as a readable result', async () => {
  await withMcp({}, async ({ mcp }) => {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const refused = await mcp.request('tools/call', {
      name: 'relay_tool',
      arguments: { action: 'list_sessions', relay: 'linux-test' },
    });
    assert.equal(refused.error, undefined, 'a refusal is a result, not a protocol error');
    const payload = JSON.parse(refused.result.content[0].text);
    assert.equal(payload.ok, false);
    assert.equal(payload.error, LOCKED.error);
    // LOCKED once the api client keeps the error body; the generic code until then.
    assert.ok(['REMOTE_RELAY_LOCKED', 'REMOTE_RELAY_CALL_FAILED'].includes(payload.code), payload.code);

    const invalid = await mcp.request('tools/call', { name: 'relay_tool', arguments: { action: 'destroy' } });
    assert.equal(JSON.parse(invalid.result.content[0].text).code, 'REMOTE_RELAY_INVALID_INPUT');
  });
});

test('tools/call preview runs through the preview core for the bound conversation', async () => {
  await withMcp({}, async ({ mcp, relay }) => {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const listed = await mcp.request('tools/call', { name: 'preview', arguments: { action: 'list' } });
    assert.deepEqual(JSON.parse(listed.result.content[0].text), { ok: true, enabled: true, previews: [] });
    // Scoped to the bound conversation: never the relay-wide list.
    assert.ok(relay.requests.some((request) => request.method === 'GET' && request.url === '/api/previews?conversationId=conv-mcp-1'));
    assert.ok(!relay.requests.some((request) => request.url === '/api/previews'));
  });
});

test('protocol errors: unknown method, unknown tool, bad JSON, invalid request', async () => {
  await withMcp({}, async ({ mcp }) => {
    const unknownMethod = await mcp.request('resources/list', {});
    assert.equal(unknownMethod.error.code, -32601);

    const unknownTool = await mcp.request('tools/call', { name: 'shell', arguments: {} });
    assert.equal(unknownTool.error.code, -32602);

    mcp.send('{not json');
    const parseError = await mcp.waitForMessage((message) => message.error?.code === -32700, 'parse error');
    assert.equal(parseError.id, null);

    mcp.send({ jsonrpc: '1.0', id: 99, method: 'ping' });
    const invalid = await mcp.waitForMessage((message) => message.id === 99, 'invalid request');
    assert.equal(invalid.error.code, -32600);
  });
});

test('a relay whose summary route fails still gets relay_tool listed and called', async () => {
  await withMcp({ summary: 'fails' }, async ({ mcp, relay }) => {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const listed = await mcp.request('tools/list', {});
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), ['relay_tool', 'preview']);
    const called = await mcp.request('tools/call', { name: 'relay_tool', arguments: { action: 'list_relays' } });
    assert.equal(JSON.parse(called.result.content[0].text).summary, 'list_relays ok');
    const unknown = await mcp.request('tools/call', { name: 'no_such_tool', arguments: {} });
    assert.equal(unknown.error.code, -32602);
    assert.equal(unknown.error.message, 'Unknown tool: no_such_tool', 'the name the client called');
    assert.equal(relay.requests.some((request) => request.url === SUMMARY_PATH), false);
  });
});

test('a host that hangs up mid-call does not keep the server alive', async () => {
  await withMcp({ hangTool: true }, async ({ mcp, relay }) => {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    mcp.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'relay_tool', arguments: { action: 'wait', relay: 'linux-test', session: 's', message_id: 'm' } },
    });
    const deadline = Date.now() + 5_000;
    while (!relay.requests.some((request) => request.url === '/api/remote-relays/tool')) {
      assert.ok(Date.now() < deadline, 'the call reached the relay');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const started = Date.now();
    const code = await mcp.close();
    assert.equal(code, 0);
    assert.ok(Date.now() - started < 8_000, 'cut off after the shutdown grace');
    // The call was cancelled, not merely outlived: the relay stops waiting.
    await waitUntil(
      () => /host hung up: cancelled 1 call\(s\) still waiting on the relay/.test(mcp.stderr()),
      `the call was cancelled on shutdown; stderr: ${mcp.stderr()}`,
    );
    const toolRequest = relay.requests.find((request) => request.url === '/api/remote-relays/tool');
    await waitUntil(() => toolRequest.dropped, 'the relay saw the call dropped');
  });
});

async function waitUntil(predicate, label) {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, label);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('notifications/cancelled drops the call at the relay and leaves it unanswered', async () => {
  await withMcp({ hangTool: true }, async ({ mcp, relay }) => {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    mcp.send({
      jsonrpc: '2.0',
      id: 'call-9',
      method: 'tools/call',
      params: { name: 'relay_tool', arguments: { action: 'wait', relay: 'linux-test', session: 's', message_id: 'm' } },
    });
    await waitUntil(() => relay.requests.some((request) => request.url === '/api/remote-relays/tool'), 'the call reached the relay');
    mcp.notify('notifications/cancelled', { requestId: 'call-9', reason: 'user stopped the turn' });
    const toolRequest = relay.requests.find((request) => request.url === '/api/remote-relays/tool');
    await waitUntil(() => toolRequest.dropped, 'the relay saw the call dropped');
    // Still serving, and the cancelled request never gets an answer.
    assert.deepEqual((await mcp.request('ping')).result, {});
    assert.equal(mcp.messages.some((message) => message.id === 'call-9'), false);
  });
});

test('the server refuses to start without a conversation id', async () => {
  const mcp = startMcp({ args: [], env: {} });
  const code = await mcp.exited;
  assert.equal(code, 2);
  assert.match(mcp.stderr(), /--conversation-id/);
  assert.deepEqual(mcp.messages, [], 'nothing on stdout');
});

// ─── pure helpers and the transport-free core ────────────────────────────────

test('conversation id argument, both spellings', () => {
  assert.equal(parseConversationIdArg(['--conversation-id', 'conv-1']), 'conv-1');
  assert.equal(parseConversationIdArg(['--conversation-id=conv-2']), 'conv-2');
  assert.equal(parseConversationIdArg(['--other', 'x']), '');
  assert.equal(parseConversationIdArg(['--conversation-id']), '');
});

test('buildOarMcpServerLaunch names node, this script, the conversation and only the relay env', () => {
  const launch = buildOarMcpServerLaunch({
    nodePath: '/usr/local/bin/node',
    conversationId: 'conv-9',
    scriptPath: '/srv/oar/server/mcp/oar-mcp-server.mjs',
    env: {
      COPILOT_WEB_RELAY_CONFIG: '/srv/oar/server/config.json',
      COPILOT_WEB_RELAY_SERVER_URL: 'http://127.0.0.1:3333',
      COPILOT_PROVIDER_API_KEY: 'sk-never-forwarded',
      PATH: '/usr/bin',
    },
  });
  assert.deepEqual(launch, {
    command: '/usr/local/bin/node',
    args: ['/srv/oar/server/mcp/oar-mcp-server.mjs', '--conversation-id', 'conv-9'],
    env: {
      COPILOT_WEB_RELAY_CONFIG: '/srv/oar/server/config.json',
      COPILOT_WEB_RELAY_SERVER_URL: 'http://127.0.0.1:3333',
    },
  });
  assert.deepEqual([...OAR_MCP_RELAY_ENV_KEYS].sort(), [
    'COPILOT_WEB_RELAY_CONFIG',
    'COPILOT_WEB_RELAY_ROOT',
    'COPILOT_WEB_RELAY_SERVER_DIR',
    'COPILOT_WEB_RELAY_SERVER_URL',
  ]);
  const defaults = buildOarMcpServerLaunch({ nodePath: '/usr/local/bin/node', conversationId: 'conv-9', env: {} });
  assert.equal(defaults.args[0], OAR_MCP_SERVER_SCRIPT_PATH);
  assert.deepEqual(defaults.env, {});
  assert.throws(() => buildOarMcpServerLaunch({ nodePath: '/usr/local/bin/node', env: {} }), /conversation id/);
});

test('buildOarMcpServerLaunch passes the notify switch on when it is on, and nothing else of the worker env', () => {
  const launchEnv = (env) => buildOarMcpServerLaunch({ nodePath: '/usr/local/bin/node', conversationId: 'conv-9', env }).env;
  assert.deepEqual(launchEnv({ OAR_TELEGRAM_NOTIFY: '1', OAR_AGENT_TOKEN: 'fake-never-forwarded', TELEGRAM_BOT_TOKEN: 'fake-never-forwarded' }), { OAR_TELEGRAM_NOTIFY: '1' });
  assert.deepEqual(launchEnv({ OAR_TELEGRAM_NOTIFY: '0' }), {});
  assert.deepEqual(launchEnv({ OAR_TELEGRAM_NOTIFY: 'yes' }), {});
  assert.deepEqual(launchEnv({}), {});
});

test('a long call sends progress when asked for it, and stops when it settles', async () => {
  const sent = [];
  let release = () => {};
  const server = createOarMcpServer({
    api: async () => new Promise((resolve) => { release = () => resolve({ ok: true, status: 'done' }); }),
    conversationId: 'conv-1',
    send: (message) => sent.push(message),
    progressIntervalMs: 10,
  });
  const response = server.handleMessage({
    jsonrpc: '2.0',
    id: 'call-1',
    method: 'tools/call',
    params: { name: 'relay_tool', arguments: { action: 'list_relays' }, _meta: { progressToken: 'tok-1' } },
  });
  await new Promise((resolve) => setTimeout(resolve, 45));
  const progress = sent.filter((message) => message.method === 'notifications/progress');
  assert.ok(progress.length >= 2, `progress while waiting (${progress.length})`);
  assert.deepEqual(progress.map((message) => message.params.progress), progress.map((_, index) => index + 1));
  assert.equal(progress[0].params.progressToken, 'tok-1');
  release();
  const result = await response;
  assert.equal(result.id, 'call-1');
  const countAfter = sent.length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(sent.length, countAfter, 'no progress after the answer');
});

test('a cancelled call is not answered; batches answer their requests only', async () => {
  let release = () => {};
  const server = createOarMcpServer({
    api: async () => new Promise((resolve) => { release = () => resolve({ ok: true }); }),
    conversationId: 'conv-1',
  });
  const pending = server.handleMessage({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'relay_tool', arguments: { action: 'list_relays' } },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } }), null);
  release();
  assert.equal(await pending, null);

  const batch = await server.handleMessage([
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ]);
  assert.deepEqual(batch, [{ jsonrpc: '2.0', id: 1, result: {} }]);
  // A response from the client (to nothing we asked) is ignored.
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', id: 3, result: {} }), null);
});

test('a cancel aborts the relay request; cancelAll aborts every running call', async () => {
  const signals = [];
  const server = createOarMcpServer({
    api: (method, routePath, body, options = {}) => new Promise((_, reject) => {
      signals.push(options.signal);
      options.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      }, { once: true });
    }),
    conversationId: 'conv-1',
  });
  const call = (id) => server.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'relay_tool', arguments: { action: 'list_relays' } },
  });

  const first = call(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, false);
  await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  assert.equal(signals[0].aborted, true, 'the relay request is aborted, not just its answer dropped');
  assert.equal(await first, null);

  // The host went away (stdin closed): nothing is left to read any answer.
  const second = call(2);
  const third = call('three');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(server.cancelAll(), 2);
  assert.deepEqual(signals.slice(1).map((signal) => signal.aborted), [true, true]);
  assert.deepEqual(await Promise.all([second, third]), [null, null]);
});

test('the tool list needs no registration decision', async () => {
  const calls = [];
  const server = createOarMcpServer({ api: async (method, routePath) => { calls.push(`${method} ${routePath}`); return {}; } });
  assert.deepEqual((await server.listTools()).map((tool) => tool.name), ['relay_tool', 'preview']);
  // The option a decision used to fill is gone: passing it changes nothing.
  const stale = createOarMcpServer({ api: async () => ({}), remoteRelay: false });
  assert.deepEqual((await stale.listTools()).map((tool) => tool.name), ['relay_tool', 'preview']);
  assert.deepEqual(calls, []);
});

test('without OAR_AGENT_TOKEN the server derives its conversation\'s agent token from the relay\'s secrets file', async () => {
  await withMcp({ derive: true }, async ({ mcp, relay }) => {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const called = await mcp.request('tools/call', { name: 'relay_tool', arguments: { action: 'list_relays' } });
    assert.equal(JSON.parse(called.result.content[0].text).summary, 'list_relays ok', 'the tool call was accepted');
    const forwarded = relay.requests.find((request) => request.url === '/api/remote-relays/tool');
    assert.match(String(forwarded.headers.authorization), /^Bearer oara1_s\./);
  });
});

// ─── the session's tool selection (--tools) ──────────────────────────────────

test('--tools names the tools the server lists, in its order; absent means both', () => {
  assert.equal(parseToolsArg(['--conversation-id', 'conv-1']), null);
  assert.deepEqual(parseToolsArg(['--tools', 'preview,relay_tool']), ['relay_tool', 'preview']);
  assert.deepEqual(parseToolsArg(['--tools=preview']), ['preview']);
  assert.deepEqual(parseToolsArg(['--tools', 'nope']), []);
  const launch = withOarMcpTools({ command: 'node', args: ['/srv/oar/server/mcp/oar-mcp-server.mjs', '--conversation-id', 'conv-1'], env: {} }, ['relay_tool']);
  assert.deepEqual(launch.args.slice(3), ['--tools', 'relay_tool']);
});

test('tools/list filters on the selection, and a tool it does not list is an unknown tool', async () => {
  const listOf = async (tools) => {
    const server = createOarMcpServer({ api: async () => ({ ok: true }), conversationId: 'conv-1', tools });
    const listed = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    return { server, names: listed.result.tools.map((tool) => tool.name) };
  };
  assert.deepEqual((await listOf(null)).names, ['relay_tool', 'preview']);
  assert.deepEqual((await listOf(['relay_tool', 'preview'])).names, ['relay_tool', 'preview']);
  const { server, names } = await listOf(['relay_tool']);
  assert.deepEqual(names, ['relay_tool']);
  const call = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'preview', arguments: { action: 'list' } } });
  assert.match(call.error.message, /Unknown tool: preview/);
});

test('relay_tool off: its old name remote_relay is an unknown tool too, and reaches no relay', async () => {
  const calls = [];
  const server = createOarMcpServer({ api: async (...args) => { calls.push(args); return { ok: true }; }, conversationId: 'conv-1', tools: ['preview'] });
  for (const name of ['remote_relay', 'relay_tool']) {
    const call = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: { action: 'list_relays' } } });
    assert.equal(call.error?.message, `Unknown tool: ${name}`, name);
  }
  assert.deepEqual(calls.filter((args) => JSON.stringify(args).includes('remote-relays/tool')), [], 'no relay_tool request');
});
// ─── the caller kind's wait cap (agy ends an MCP call after 180 s) ──────────

test('the gemini-plan cap is 150 seconds; no other kind has one', () => {
  assert.deepEqual(OAR_MCP_WAIT_CAPS, { 'gemini-plan': 150 });
  assert.equal(oarMcpWaitCap('gemini-plan'), 150);
  assert.equal(oarMcpWaitCap(' Gemini-Plan '), 150);
  for (const kind of ['', undefined, null, 'grok', 'github', 'constructor', '__proto__']) assert.equal(oarMcpWaitCap(kind), null, String(kind));
});

test('capRelayToolWait only lowers wait_seconds', () => {
  assert.deepEqual(capRelayToolWait({ action: 'send', wait_seconds: 600 }, 150), { action: 'send', wait_seconds: 150 });
  assert.deepEqual(capRelayToolWait({ action: 'wait', wait_seconds: 151 }, 150), { action: 'wait', wait_seconds: 150 });
  const kept = { action: 'send', wait_seconds: 150 };
  assert.equal(capRelayToolWait(kept, 150), kept);
  assert.deepEqual(capRelayToolWait({ action: 'send', wait_seconds: 0 }, 150), { action: 'send', wait_seconds: 0 });
  assert.deepEqual(capRelayToolWait({ action: 'send', wait_seconds: 'lots' }, 150), { action: 'send', wait_seconds: 150 });
  const none = { action: 'send' };
  assert.equal(capRelayToolWait(none, 150), none, 'no wait_seconds: the relay default (120) applies');
  assert.equal(capRelayToolWait(kept, null), kept);
  // A browser op's timeout_ms, in the same clamp.
  assert.deepEqual(capRelayToolWait({ action: 'browser', op: 'dom', timeout_ms: 300000 }, 150), { action: 'browser', op: 'dom', timeout_ms: 150000 });
  const quick = { action: 'browser', op: 'dom', timeout_ms: 60000 };
  assert.equal(capRelayToolWait(quick, 150), quick);
  assert.deepEqual(capRelayToolWait({ action: 'x', wait_seconds: 900, timeout_ms: 200000 }, 150), { action: 'x', wait_seconds: 150, timeout_ms: 150000 });
});

test('a launch names the kind only for a kind with a cap; without one it is unchanged', () => {
  const base = { nodePath: '/usr/local/bin/node', conversationId: 'conv-9', scriptPath: '/srv/oar/server/mcp/oar-mcp-server.mjs', env: { COPILOT_WEB_RELAY_CONFIG: '/srv/oar/server/config.json' } };
  const plain = buildOarMcpServerLaunch(base);
  assert.deepEqual(buildOarMcpServerLaunch({ ...base, callerKind: 'grok' }), plain);
  assert.deepEqual(buildOarMcpServerLaunch({ ...base, callerKind: '' }), plain);
  const gemini = buildOarMcpServerLaunch({ ...base, callerKind: 'gemini-plan' });
  assert.deepEqual(gemini, { ...plain, env: { ...plain.env, [OAR_MCP_CALLER_KIND_ENV]: 'gemini-plan' } });
  // The data folder rides along only with such a kind.
  const withData = { ...base, env: { ...base.env, COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/oar-data' } };
  assert.deepEqual(buildOarMcpServerLaunch(withData).env, { COPILOT_WEB_RELAY_CONFIG: '/srv/oar/server/config.json' });
  assert.deepEqual(buildOarMcpServerLaunch({ ...withData, callerKind: 'grok' }).env, { COPILOT_WEB_RELAY_CONFIG: '/srv/oar/server/config.json' });
  assert.deepEqual(buildOarMcpServerLaunch({ ...withData, callerKind: 'gemini-plan' }).env, {
    COPILOT_WEB_RELAY_CONFIG: '/srv/oar/server/config.json',
    COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/oar-data',
    [OAR_MCP_CALLER_KIND_ENV]: 'gemini-plan',
  });
  assert.equal(OAR_MCP_CALLER_KIND_ENV, 'OAR_MCP_CALLER_KIND');
});

test('without a cap the tool list is byte-identical to the shared definitions', async () => {
  const listed = async (options) => JSON.stringify(await createOarMcpServer({ api: async () => ({}), notify: false, ...options }).listTools());
  const reference = await listed({});
  assert.equal(await listed({ waitCapSeconds: null }), reference);
  assert.equal(await listed({ waitCapSeconds: undefined }), reference);
  const relayTool = JSON.parse(reference)[0];
  assert.deepEqual(relayTool.inputSchema, REMOTE_RELAY_TOOL_INPUT_SCHEMA);
  assert.equal(relayTool.description, REMOTE_RELAY_TOOL_DESCRIPTION);
});

test('with the cap the schema and description say 150 and nothing else changes', async () => {
  const [relayTool, preview] = await createOarMcpServer({ api: async () => ({}), notify: false, waitCapSeconds: 150 }).listTools();
  assert.equal(relayTool.inputSchema.properties.wait_seconds.maximum, 150);
  assert.equal(relayTool.inputSchema.properties.timeout_ms.maximum, 150000);
  assert.match(relayTool.inputSchema.properties.wait_seconds.description, /at most 150 seconds.*call wait again/);
  assert.match(relayTool.description, /at most 150 seconds/);
  assert.ok(relayTool.description.startsWith(REMOTE_RELAY_TOOL_DESCRIPTION));
  const rest = JSON.parse(JSON.stringify(relayTool.inputSchema));
  const reference = JSON.parse(JSON.stringify(REMOTE_RELAY_TOOL_INPUT_SCHEMA));
  delete rest.properties.wait_seconds;
  delete reference.properties.wait_seconds;
  delete rest.properties.timeout_ms.maximum;
  delete reference.properties.timeout_ms.maximum;
  assert.deepEqual(rest, reference);
  assert.equal(preview.name, 'preview');
});

test('a call through the capped server waits at most 150 s; a shorter wait passes as asked', async () => {
  const seen = [];
  const api = async (method, route, body) => { seen.push(body); return { ok: true, status: 'running', message_id: 'msg-1' }; };
  const server = createOarMcpServer({ api, conversationId: 'conv-1', notify: false, waitCapSeconds: 150 });
  await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'relay_tool', arguments: { action: 'wait', relay: 'this', session: 's-1', message_id: 'msg-1', wait_seconds: 600 } } });
  await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'relay_tool', arguments: { action: 'send', relay: 'this', session: 's-1', text: 'hi', wait_seconds: 30 } } });
  assert.equal(seen[0].args.wait_seconds, 150);
  assert.equal(seen[1].args.wait_seconds, 30);
  const uncapped = [];
  const plain = createOarMcpServer({ api: async (m, r, body) => { uncapped.push(body); return { ok: true }; }, conversationId: 'conv-1', notify: false });
  await plain.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'relay_tool', arguments: { action: 'wait', relay: 'this', session: 's-1', message_id: 'msg-1', wait_seconds: 600 } } });
  assert.equal(uncapped[0].args.wait_seconds, 600, 'no kind: nothing lowered');
});

test('the stdio server takes the kind from its env and caps the forwarded wait', async () => {
  await withMcp({ env: { [OAR_MCP_CALLER_KIND_ENV]: 'gemini-plan' } }, async ({ mcp, relay }) => {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const listed = await mcp.request('tools/list', {});
    assert.equal(listed.result.tools[0].inputSchema.properties.wait_seconds.maximum, 150);
    await mcp.request('tools/call', { name: 'relay_tool', arguments: { action: 'send', relay: 'linux-test', session: 'sess-7', text: 'go', wait_seconds: 500 } });
    const forwarded = relay.requests.find((request) => request.url === '/api/remote-relays/tool');
    assert.equal(forwarded.body.args.wait_seconds, 150);
  });
});

test('with the gemini-plan kind and no data dir the tools fail visibly and reach no relay', async () => {
  const config = writeRelayConfig();
  const relay = await startFakeRelay({ token: TOKEN });
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-mcp-nodata-'));
  const env = {
    PATH: process.env.PATH,
    COPILOT_WEB_RELAY_CONFIG: config.configPath,
    COPILOT_WEB_RELAY_SERVER_URL: relay.url,
    COPILOT_WEB_RELAY_DATA_DIR: empty,
    [OAR_MCP_CALLER_KIND_ENV]: 'gemini-plan',
  };
  const mcp = startMcp({ args: ['--conversation-id', 'conv-mcp-1'], env, replaceEnv: true });
  try {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    for (const [name, args] of [['relay_tool', { action: 'list_relays' }], ['preview', { action: 'list' }]]) {
      const called = await mcp.request('tools/call', { name, arguments: args });
      assert.equal(called.result.isError, true, name);
      const payload = JSON.parse(called.result.content[0].text);
      assert.equal(payload.ok, false);
      assert.equal(payload.code, OAR_MCP_TOOLS_UNAVAILABLE);
      assert.match(payload.error, /relay tools unavailable: no data dir/);
    }
    assert.equal(relay.requests.filter((request) => /\/api\//.test(request.url)).length, 0, 'nothing reached the relay');
  } finally {
    await mcp.close();
    await relay.close();
    config.cleanup();
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('createOarMcpServer: unavailable answers every call as an error; without it nothing changes', async () => {
  const calls = [];
  const api = async (...args) => { calls.push(args); return { ok: true }; };
  const down = createOarMcpServer({ api, conversationId: 'conv-1', notify: false, unavailable: 'relay tools unavailable: no data dir' });
  const answer = await down.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'relay_tool', arguments: { action: 'list_relays' } } });
  assert.equal(answer.result.isError, true);
  assert.equal(calls.length, 0);
  const up = createOarMcpServer({ api, conversationId: 'conv-1', notify: false });
  const ok = await up.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'relay_tool', arguments: { action: 'list_relays' } } });
  assert.equal(ok.result.isError, undefined);
});

// A step_result-only session whose host runs this server out of process (agy).
test('step-only: the arguments it sends on are step_result to this relay, nothing else', () => {
  assert.deepEqual(stepOnlyRelayArgs({ action: 'step_result', run: 'r1', step: 's1', status: 'ok' }), { action: 'step_result', run: 'r1', step: 's1', status: 'ok', relay: 'this' });
  assert.deepEqual(stepOnlyRelayArgs({ action: 'step_result', relay: 'self' }), { action: 'step_result', relay: 'this' });
  assert.equal(stepOnlyRelayArgs({ action: 'step_result', relay: 'relay-b' }), null);
  for (const action of ['list_relays', 'send', 'create_session', 'read_session', '']) assert.equal(stepOnlyRelayArgs({ action, relay: 'this' }), null, action);
});

test('step-only: the launch says so and names the data folder; no token rides in its env', () => {
  const launch = buildOarMcpServerLaunch({
    conversationId: 'conv-1',
    env: { COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/.oar-test-data', OAR_AGENT_TOKEN: 'oara1_s.fake', OAR_STEP_TOKEN: 'oart1_fake' },
    stepOnly: true,
  });
  assert.equal(launch.env[OAR_MCP_STEP_ONLY_ENV], '1');
  assert.equal(launch.env.COPILOT_WEB_RELAY_DATA_DIR, '/home/dev/.oar-test-data');
  assert.equal(Object.values(launch.env).some((value) => /^oar[a-z]1_/.test(value)), false);
  assert.equal(OAR_MCP_STEP_ONLY_ENV in buildOarMcpServerLaunch({ conversationId: 'conv-1', env: {} }).env, false);
});

test('step-only: relay_tool alone is listed; other actions are refused without a call, step_result goes to this relay', async () => {
  const calls = [];
  const server = createOarMcpServer({ api: async (...args) => { calls.push(args); return { ok: true }; }, conversationId: 'conv-1', stepOnly: true });
  assert.deepEqual((await server.listTools()).map((tool) => tool.name), ['relay_tool']);
  const refused = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'relay_tool', arguments: { action: 'list_relays' } } });
  assert.match(JSON.stringify(refused.result), new RegExp(OAR_MCP_STEP_ONLY_REFUSED));
  assert.deepEqual(calls, [], 'nothing reached the relay');
  await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'relay_tool', arguments: { action: 'step_result', run: 'run-1', step: 'st-1', status: 'ok', outputs: {} } } });
  assert.equal(calls.length, 1);
  assert.match(JSON.stringify(calls[0]), /step_result/);
});

test('loadStepToken: the conversation\'s step token from the secrets file, never from the environment', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-step-token-'));
  try {
    const agentKey = crypto.randomBytes(32).toString('base64url');
    fs.writeFileSync(path.join(dataDir, 'relay-secrets.json'), JSON.stringify({ version: 1, agentKey }));
    const env = { COPILOT_WEB_RELAY_DATA_DIR: dataDir, OAR_STEP_TOKEN: 'oart1_from-env', OAR_AGENT_TOKEN: 'oara1_s.from-env' };
    assert.equal(loadStepToken({ env, conversationId: 'conv-1' }), mintStepTokenWithKey(agentKey, 'conv-1'));
    assert.equal(loadStepToken({ env, conversationId: '' }), '');
    assert.equal(loadStepToken({ env: { COPILOT_WEB_RELAY_DATA_DIR: path.join(dataDir, 'none') }, conversationId: 'conv-1' }), '');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('step-only server over stdio: the relay call carries the step token from the secrets file, never the env agent token', async () => {
  const config = writeRelayConfig();
  const dataDir = path.join(config.dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const agentKey = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(path.join(dataDir, 'relay-secrets.json'), JSON.stringify({ version: 1, owner: { hash: 'a'.repeat(64) }, agentKey }));
  const stepToken = mintStepTokenWithKey(agentKey, 'conv-mcp-1');
  const envAgentToken = mintAgentTokenWithKey(agentKey, { kind: 's', subject: 'conv-mcp-1' });
  assert.match(stepToken, /^oart1_/);
  assert.notEqual(stepToken, envAgentToken);
  // This relay accepts the step token alone: the agent token gets a 401.
  const relay = await startFakeRelay({ token: stepToken });
  const mcp = startMcp({
    args: ['--conversation-id', 'conv-mcp-1'],
    env: {
      ...process.env,
      COPILOT_WEB_RELAY_CONFIG: config.configPath,
      COPILOT_WEB_RELAY_SERVER_URL: relay.url,
      COPILOT_WEB_RELAY_DATA_DIR: dataDir,
      OAR_AGENT_TOKEN: envAgentToken,
      [OAR_MCP_STEP_ONLY_ENV]: '1',
    },
    replaceEnv: true,
  });
  try {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const called = await mcp.request('tools/call', {
      name: 'relay_tool',
      arguments: { action: 'step_result', run: 'run-1', step: 'st-1', status: 'ok', outputs: {} },
    });
    assert.equal(called.result.isError, undefined);
    assert.equal(JSON.parse(called.result.content[0].text).ok, true);
    const forwarded = relay.requests.filter((request) => request.url === '/api/remote-relays/tool');
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].headers.authorization, `Bearer ${stepToken}`);
    assert.equal(forwarded[0].body.action, 'step_result');
    assert.equal(relay.requests.some((request) => request.headers.authorization === `Bearer ${envAgentToken}`), false);
  } finally {
    const code = await mcp.close();
    await relay.close();
    config.cleanup();
    assert.equal(code, 0);
  }
});

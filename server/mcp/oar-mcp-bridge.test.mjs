import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mintAgentKey } from '../../shared/relay-credentials.mjs';
import { createBridgeHandoff } from '../services/mcp-gateway/bridge-handoff.mjs';
import { argOf, bridgeEndpoint, buildMcpBridgeLaunch, createBridgeCredential, createMcpBridge, gatewayBridgeLaunches, writeGatewayBridgeHandoffs } from './oar-mcp-bridge.mjs';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'oar-mcp-bridge.mjs');
const T0 = Date.parse('2031-03-01T00:00:00Z');
const HOUR = 3_600_000;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bridge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function codeFile(dir, code = createBridgeHandoff().issue('conv-sample', 'docs')) {
  const file = path.join(dir, 'docs.code');
  fs.writeFileSync(file, code, { mode: 0o600 });
  return { file, code };
}

const json = (status, body) => ({ status, text: async () => JSON.stringify(body) });

test('only a loopback gateway and a registry name make an endpoint', () => {
  assert.equal(bridgeEndpoint('http://127.0.0.1:4567', 'docs'), 'http://127.0.0.1:4567/s/docs');
  assert.equal(bridgeEndpoint('http://localhost:4567/', 'my_srv'), 'http://localhost:4567/s/my_srv');
  for (const [url, name] of [['https://127.0.0.1:4567', 'docs'], ['http://example.com:4567', 'docs'], ['http://127.0.0.1:4567/x', 'docs'], ['http://127.0.0.1:4567', '../x'], ['http://127.0.0.1:4567', 'Docs']]) {
    assert.equal(bridgeEndpoint(url, name), '', `${url} ${name}`);
  }
  assert.equal(argOf(['--server', 'docs', '--url=http://127.0.0.1:1'], 'url'), 'http://127.0.0.1:1');
});

test('the launch carries no credential: args name the server, the gateway and the handoff file, the env the data folder only', () => {
  const handoffPath = path.join(path.sep, 'home', 'dev', '.oar', 'data', 'run', 'mcp-bridge', 'c1', 'docs.code');
  const launch = buildMcpBridgeLaunch({
    nodePath: '/usr/bin/node', server: 'docs', url: 'http://127.0.0.1:4567', handoffPath,
    env: { COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/.oar/data', OAR_AGENT_TOKEN: 'oara1_secret', OAR_MCP_GW_TOKEN: 'oarg1_x', HOME: '/srv/home' },
  });
  assert.equal(launch.command, '/usr/bin/node');
  assert.deepEqual(launch.args.slice(1), ['--server', 'docs', '--url', 'http://127.0.0.1:4567', '--handoff', handoffPath]);
  assert.deepEqual(launch.env, { COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/.oar/data' });
  assert.equal(buildMcpBridgeLaunch({ server: 'docs', url: 'http://example.com:1', handoffPath }), null);
  assert.equal(buildMcpBridgeLaunch({ server: 'docs', url: 'http://127.0.0.1:1' }), null, 'no handoff file');
  assert.equal(buildMcpBridgeLaunch({ server: 'docs', url: 'http://127.0.0.1:1', handoffPath: 'docs.code' }), null);
});

test('a new delivery\'s codes leave the launches as they were; the worker writes them to the handoff files', (t) => {
  const dataDir = tempDir(t);
  // USERNAME as a worker's env has it: on Windows the handoff folder's ACL names that user.
  const env = { COPILOT_WEB_RELAY_DATA_DIR: dataDir, USERNAME: os.userInfo().username };
  const handoff = createBridgeHandoff();
  const delivery = () => ({ url: 'http://127.0.0.1:4567', servers: [{ name: 'docs', handoff: handoff.issue('conv-sample', 'docs') }, { name: 'wiki', handoff: handoff.issue('conv-sample', 'wiki') }, { name: 'oar', handoff: 'x' }] });
  const tools = { 'mcp.docs': true, 'mcp.wiki': false, 'mcp.oar': true };
  const first = delivery();
  const second = delivery();
  const launches = gatewayBridgeLaunches({ tools, gateway: first, conversationId: 'conv-sample', env, nodePath: '/usr/bin/node' });
  assert.deepEqual(launches.map((entry) => entry.name), ['docs']);
  assert.equal(JSON.stringify(gatewayBridgeLaunches({ tools, gateway: second, conversationId: 'conv-sample', env, nodePath: '/usr/bin/node' })), JSON.stringify(launches));
  assert.ok(!JSON.stringify(launches).includes(first.servers[0].handoff), 'no code in a launch');

  assert.equal(writeGatewayBridgeHandoffs({ tools, gateway: second, conversationId: 'conv-sample', env }), 1);
  const file = launches[0].launch.args.at(-1);
  assert.equal(file, path.join(dataDir, 'run', 'mcp-bridge', 'conv-sample', 'docs.code'));
  assert.equal(fs.readFileSync(file, 'utf8'), second.servers[0].handoff);
  assert.equal(fs.existsSync(path.join(dataDir, 'run', 'mcp-bridge', 'conv-sample', 'wiki.code')), false, 'off in the session');
  assert.equal(writeGatewayBridgeHandoffs({ tools, gateway: null, conversationId: 'conv-sample', env }), 0);
});

test('the credential claims the code once, deletes the file, renews at 80 % and keeps the token through a gateway that is away', async (t) => {
  const dir = tempDir(t);
  const { file, code } = codeFile(dir);
  let clock = T0;
  const timers = [];
  const posts = [];
  let away = false;
  const fetchImpl = async (url, init) => {
    posts.push({ path: new URL(url).pathname, auth: init.headers.authorization || '', body: JSON.parse(init.body) });
    if (away) throw new TypeError('fetch failed');
    return json(200, { ok: true, token: `oarg2_t${posts.length}`, expiresAt: clock + 24 * HOUR });
  };
  const credential = createBridgeCredential({ handoffPath: file, server: 'docs', baseUrl: 'http://127.0.0.1:4567/', fetchImpl, now: () => clock, setTimer: (fn, ms) => { timers.push(ms); return { unref() {} }; }, clearTimer: () => {} });
  const [a, b] = await Promise.all([credential.token(), credential.token()]);
  assert.deepEqual([a, b], [{ token: 'oarg2_t1' }, { token: 'oarg2_t1' }]);
  assert.deepEqual(posts, [{ path: '/bridge/claim', auth: '', body: { code, server: 'docs' } }]);
  assert.equal(fs.existsSync(file), false);
  assert.equal(timers.at(-1), Math.floor(24 * HOUR * 0.8));

  clock += 19 * HOUR;
  assert.deepEqual(await credential.token(), { token: 'oarg2_t1' }, 'not due yet');
  clock += 1 * HOUR;
  assert.deepEqual(await credential.token(), { token: 'oarg2_t2' });
  assert.deepEqual(posts.at(-1), { path: '/bridge/renew', auth: 'Bearer oarg2_t1', body: {} });

  clock += 20 * HOUR;
  away = true;
  assert.deepEqual(await credential.token(), { token: 'oarg2_t2' }, 'kept while the gateway is away');
  assert.equal(timers.at(-1), 60_000);
  away = false;
  clock += 60_000;
  assert.deepEqual(await credential.token(), { token: `oarg2_t${posts.length}` });
  assert.equal(posts.filter((post) => post.path === '/bridge/claim').length, 1, 'claimed once');
});

test('a refused claim or renew ends the credential: every request then says why', async (t) => {
  const dir = tempDir(t);
  const { file } = codeFile(dir);
  const refusing = createBridgeCredential({ handoffPath: file, server: 'docs', baseUrl: 'http://127.0.0.1:1', fetchImpl: async () => json(401, { ok: false, code: 'BRIDGE_CODE_REFUSED', message: 'The MCP bridge needs a new start.' }), setTimer: () => null });
  assert.deepEqual(await refusing.token(), { error: 'The MCP bridge needs a new start.' });

  let clock = T0;
  let calls = 0;
  const { file: second } = codeFile(dir);
  const fetchImpl = async () => {
    calls += 1;
    return calls === 1 ? json(200, { ok: true, token: 'oarg2_first', expiresAt: clock + 24 * HOUR }) : json(403, { ok: false, code: 'BRIDGE_NOT_ALLOWED', message: 'This session is archived.' });
  };
  const renewRefused = createBridgeCredential({ handoffPath: second, server: 'docs', baseUrl: 'http://127.0.0.1:1', fetchImpl, now: () => clock, setTimer: () => null });
  assert.deepEqual(await renewRefused.token(), { token: 'oarg2_first' });
  clock += 20 * HOUR;
  assert.deepEqual(await renewRefused.token(), { error: 'This session is archived.' });
  clock += 20 * HOUR;
  assert.deepEqual(await renewRefused.token(), { error: 'This session is archived.' });
  assert.equal(calls, 2, 'no more renewing after a refusal');

  const bridge = createMcpBridge({ endpoint: 'http://127.0.0.1:1/s/docs', token: () => renewRefused.token(), fetchImpl: async () => { throw new Error('not sent'); }, server: 'docs' });
  const answer = await bridge.handleLine('{"jsonrpc":"2.0","id":4,"method":"tools/list"}');
  assert.deepEqual(answer.error, { code: -32001, message: 'MCP server docs: This session is archived.' });
});

test('no handoff file: no request goes out, and the answer says so', async () => {
  let posts = 0;
  const credential = createBridgeCredential({ handoffPath: path.join(os.tmpdir(), 'none-such', 'docs.code'), server: 'docs', baseUrl: 'http://127.0.0.1:1', fetchImpl: async () => { posts += 1; return json(200, {}); }, setTimer: () => null });
  assert.match((await credential.token()).error, /no one-time code/);
  assert.equal(posts, 0);
});

test('the bridge never opens relay-secrets.json and holds no agent-key path', async (t) => {
  const source = fs.readFileSync(BRIDGE, 'utf8');
  for (const word of ['relay-secrets', 'agentKey', 'agentKeyBytes', 'mintGatewayToken', 'OAR_MCP_GW_TOKEN']) {
    assert.ok(!source.includes(word), `the bridge holds ${word}`);
  }
  const dir = tempDir(t);
  const { file } = codeFile(dir);
  const opened = [];
  const fsImpl = {
    lstatSync: (p) => { opened.push(p); return fs.lstatSync(p); },
    readFileSync: (p, ...rest) => { opened.push(p); return fs.readFileSync(p, ...rest); },
    rmSync: (p, options) => fs.rmSync(p, options),
  };
  const credential = createBridgeCredential({ handoffPath: file, server: 'docs', baseUrl: 'http://127.0.0.1:1', fsImpl, fetchImpl: async () => json(200, { ok: true, token: 'oarg2_x', expiresAt: Date.now() + HOUR }), setTimer: () => null });
  await credential.token();
  assert.deepEqual([...new Set(opened)], [file]);
});

test('requests are forwarded with the bearer; notifications get no answer; a gateway that is away is an error, not a crash', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
    const message = JSON.parse(init.body);
    if (!Object.hasOwn(message, 'id')) return new Response('', { status: 202 });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { ok: true } }), { status: 200 });
  };
  const bridge = createMcpBridge({ endpoint: 'http://127.0.0.1:1/s/docs', token: async () => ({ token: 'oarg2_t' }), fetchImpl, server: 'docs' });
  assert.deepEqual(await bridge.handleLine('{"jsonrpc":"2.0","id":7,"method":"tools/list"}'), { jsonrpc: '2.0', id: 7, result: { ok: true } });
  assert.equal(await bridge.handleLine('{"jsonrpc":"2.0","method":"notifications/initialized"}'), null);
  assert.equal(seen[0].auth, 'Bearer oarg2_t');
  assert.equal((await bridge.handleLine('not json')).error.code, -32700);
  const away = createMcpBridge({ endpoint: 'http://127.0.0.1:1/s/docs', token: 'oarg2_t', fetchImpl: async () => { throw new TypeError('fetch failed'); }, server: 'docs' });
  assert.match((await away.handleLine('{"jsonrpc":"2.0","id":1,"method":"tools/call"}')).error.message, /not reachable/);
  const noToken = createMcpBridge({ endpoint: 'http://127.0.0.1:1/s/docs', token: '', fetchImpl, server: 'docs' });
  assert.match((await noToken.handleLine('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')).error.message, /no gateway credential/);
});

test('the process claims its code, sends only the token it got, and a relay-secrets.json beside it changes nothing', async (t) => {
  const dir = tempDir(t);
  // A data folder with an agent key: the shim must not use it.
  fs.writeFileSync(path.join(dir, 'relay-secrets.json'), JSON.stringify({ agentKey: mintAgentKey() }));
  const { file, code } = codeFile(dir);
  const seen = [];
  const gateway = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push([req.url, String(req.headers.authorization || ''), JSON.parse(body || '{}')]);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/bridge/claim') return res.end(JSON.stringify({ ok: true, token: 'oarg2_claimed-sample', expiresAt: Date.now() + HOUR }));
      const message = JSON.parse(body);
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [] } }));
    });
  });
  await listenOnFetchablePort(gateway, '127.0.0.1');
  t.after(() => gateway.close());
  const { port } = gateway.address();
  const child = spawn(process.execPath, [BRIDGE, '--server', 'docs', '--url', `http://127.0.0.1:${port}`, '--handoff', file], {
    env: { PATH: process.env.PATH, COPILOT_WEB_RELAY_DATA_DIR: dir }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const line = await new Promise((resolve, reject) => {
    child.stdout.once('data', (chunk) => resolve(String(chunk)));
    child.once('error', reject);
    child.stdin.write('{"jsonrpc":"2.0","id":3,"method":"tools/list"}\n');
  });
  child.stdin.end();
  await new Promise((resolve) => child.once('exit', resolve));
  assert.deepEqual(JSON.parse(line), { jsonrpc: '2.0', id: 3, result: { tools: [] } });
  assert.deepEqual(seen, [
    ['/bridge/claim', '', { code, server: 'docs' }],
    ['/s/docs', 'Bearer oarg2_claimed-sample', { jsonrpc: '2.0', id: 3, method: 'tools/list' }],
  ]);
  assert.equal(fs.existsSync(file), false);
});

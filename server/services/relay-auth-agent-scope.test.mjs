import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import Database from 'better-sqlite3';

import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';
import { AUTH_FAILURE_LIMIT, createAuthFailureLockout, createRelayAuth } from './relay-auth.mjs';
import { createOwnerSecretStore } from './owner-secret-store.mjs';
import { createBrowserSessionService, createSignInCodes } from './browser-session-service.mjs';
import { migrateBrowserSessions } from '../migrations/0041-browser-sessions.mjs';
import { createLocalRequestCheck } from './request-boundary.mjs';
import { principalOf } from './relay-principal.mjs';
import { createRemoteRelayLoopbackClient } from './remote-relay-loopback.mjs';
import {
  AUTH_AGENT_FILE_ROUTES_MESSAGE,
  AUTH_AGENT_TOKEN_REMOTE_MESSAGE,
  AUTH_ERROR_CODES,
  AUTH_PERSON_REQUIRED_MESSAGE,
  RELAY_ROUTE_POLICY,
  ROUTE_ACCESS,
  isAgentFileRoute,
} from '../../shared/relay-route-policy.mjs';
import { AGENT_TOKEN_PREFIX, PEER_KEY_PREFIX, STEP_TOKEN_PREFIX } from '../../shared/relay-credentials.mjs';

// What an agent token reaches: not the person's file routes (drives, files,
// repo, git, uploads), and nothing from anywhere but the relay's own host.
// Every credential is made at run time and never printed.

const COOKIE = 'copilot_auth';
const OWNER_TOKEN = crypto.randomUUID();
const STEP_TOKEN = `${STEP_TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
const PEER_KEY = `${PEER_KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;

const FILE_ROUTES = [
  'POST /api/upload', 'GET /api/files/{*splat}', 'GET /api/files-preview/{*splat}',
  'GET /api/repo/tree', 'GET /api/repo/list', 'POST /api/repo/mkdir', 'POST /api/repo/rename', 'POST /api/repo/delete', 'POST /api/repo/upload',
  'GET /api/drives/roots', 'GET /api/drives/list', 'GET /api/drives/file', 'GET /api/drives/files-preview',
  'POST /api/drives/mkdir', 'POST /api/drives/rename', 'POST /api/drives/delete', 'POST /api/drives/upload',
  'GET /api/session-root/list', 'GET /api/git/remote', 'GET /api/git/status', 'GET /api/git/diff', 'POST /api/git/pull',
];

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(/;\s*/)) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function appendSetCookie(res, value) {
  const existing = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', existing ? [].concat(existing, value) : value);
}

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-agent-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ authToken: OWNER_TOKEN, port: 3333 }));
  const store = createOwnerSecretStore({ dataDir: path.join(dir, 'data'), logger: { log() {}, warn() {} } });
  store.bootstrap({ config: JSON.parse(fs.readFileSync(configPath, 'utf8')), configPath });
  return store;
}

function samplePath(pattern) {
  return pattern.replace('{*splat}', 'some/file.txt').replace(/:([A-Za-z]+)/g, (_match, name) => `sample-${name}`);
}

async function startRelay(t, { lockout = createAuthFailureLockout(), warnings = [], lookups = [] } = {}) {
  const store = makeStore(t);
  const db = new Database(':memory:');
  migrateBrowserSessions(db);
  const app = express();
  app.set('trust proxy', 'loopback');
  // A test header stands in for the TCP peer (another machine on the LAN, ::1).
  app.use((req, _res, next) => {
    const peer = req.headers['x-test-peer'];
    if (peer) {
      delete req.headers['x-test-peer'];
      Object.defineProperty(req, 'socket', { value: { remoteAddress: String(peer), encrypted: false }, configurable: true });
    }
    next();
  });
  app.use(express.json());
  const relayAuth = createRelayAuth({
    app,
    verifyOwnerToken: (value) => store.verifyOwnerToken(value),
    verifyAgentToken: (value) => { lookups.push(value); return store.verifyAgentToken(value); },
    verifyStepToken: (value) => { lookups.push(value); return value === STEP_TOKEN ? { conversationId: 'conv-a' } : null; },
    resolvePeerKey: (value) => (value === PEER_KEY ? { entryId: 'peer-1', relayId: 'relay-peer', name: 'Relay A' } : null),
    browserSessions: createBrowserSessionService({ db, logger: { log() {}, warn() {} } }),
    signInCodes: createSignInCodes(),
    cookieName: COOKIE,
    parseCookies,
    appendSetCookie,
    localRequestCheck: createLocalRequestCheck(),
    lockout,
    logger: { log() {}, warn: (line) => warnings.push(String(line)) },
  });
  app.post('/api/auth/session', relayAuth.signIn);
  for (const key of RELAY_ROUTE_POLICY.keys()) {
    const [method, pattern] = key.split(' ');
    app[method.toLowerCase()](pattern, relayAuth.auth, (req, res) => res.json({ ok: true, kind: principalOf(req)?.kind || null }));
  }
  const server = http.createServer(app);
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = (route, { method = 'GET', headers = {}, body } = {}) => fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const callRoute = (key, headers) => {
    const [method, pattern] = key.split(' ');
    return call(samplePath(pattern), { method, headers, ...(method === 'GET' ? {} : { body: {} }) });
  };
  return { app, store, relayAuth, call, callRoute, warnings };
}

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const tunnel = (clientIp) => ({ 'cf-ray': '8a1b2c3d4e5f6789-AMS', 'x-forwarded-for': clientIp });

async function browserSession(relay) {
  const answer = await relay.call('/api/auth/session', { method: 'POST', headers: { ...bearer(OWNER_TOKEN), 'Sec-Fetch-Site': 'same-origin' }, body: { deviceId: 'dev-test' } });
  assert.equal(answer.status, 200);
  const cookie = String(answer.headers.get('set-cookie') || '').split(';')[0];
  const { proof } = await answer.json();
  return { Cookie: cookie, 'X-OAR-Session-Proof': proof, 'Sec-Fetch-Site': 'same-origin' };
}

test('the file routes are the person\'s in the policy: agent and peer denied, each with the file refusal text', () => {
  for (const key of FILE_ROUTES) {
    const policy = RELAY_ROUTE_POLICY.get(key);
    assert.ok(policy, key);
    assert.equal(policy.agent, ROUTE_ACCESS.deny, key);
    assert.equal(policy.peer, ROUTE_ACCESS.deny, key);
    const [method, pattern] = key.split(' ');
    assert.equal(isAgentFileRoute(method, pattern), true, key);
  }
  const listed = [...RELAY_ROUTE_POLICY.keys()].filter((key) => isAgentFileRoute(...key.split(' ')));
  assert.deepEqual(listed.sort(), [...FILE_ROUTES].sort());
  assert.equal(isAgentFileRoute('GET', '/api/status'), false);
  assert.equal(isAgentFileRoute('GET', ['/api/files/{*splat}']), false);
});

test('agent tokens (session and cli) get 403 on every file route; the owner token and a browser session keep 200, through the tunnel too', async (t) => {
  const relay = await startRelay(t);
  const agents = {
    session: bearer(relay.store.mintAgentToken({ kind: 's', subject: 'conv-a' })),
    cli: bearer(relay.store.mintAgentToken({ kind: 'c' })),
  };
  const browser = await browserSession(relay);
  for (const key of FILE_ROUTES) {
    for (const [who, headers] of Object.entries(agents)) {
      const answer = await relay.callRoute(key, headers);
      assert.equal(answer.status, 403, `${who} ${key}`);
      assert.deepEqual(await answer.json(), { error: AUTH_AGENT_FILE_ROUTES_MESSAGE, code: AUTH_ERROR_CODES.personRequired }, `${who} ${key}`);
    }
    for (const [who, headers] of [
      ['owner', bearer(OWNER_TOKEN)],
      ['owner over the tunnel', { ...tunnel('203.0.113.7'), ...bearer(OWNER_TOKEN) }],
      ['browser', browser],
      ['browser over the tunnel', { ...tunnel('203.0.113.8'), ...browser }],
    ]) {
      const answer = await relay.callRoute(key, headers);
      assert.equal(answer.status, 200, `${who} ${key}`);
    }
  }
  // Another person-only route keeps its own text.
  const other = await relay.call('/api/auth/sessions', { headers: agents.session });
  assert.equal(other.status, 403);
  assert.equal((await other.json()).error, AUTH_PERSON_REQUIRED_MESSAGE);
});

// ── Agent tokens from the relay's own host only (SEC-AGENT-TOKEN-LOCAL) ──

const REMOTE_WAYS = [
  ['a tunnel marker', { 'cf-ray': '8a1b2c3d4e5f6789-AMS' }],
  ['X-Forwarded-For', { 'x-forwarded-for': '203.0.113.9' }],
  ['Forwarded', { forwarded: 'for=203.0.113.9' }],
  ['X-Real-IP', { 'x-real-ip': '203.0.113.9' }],
  ['X-Forwarded-Proto alone', { 'x-forwarded-proto': 'https' }],
  ['a LAN peer', { 'x-test-peer': '192.168.1.20' }],
  ['a LAN peer, IPv4-mapped', { 'x-test-peer': '::ffff:192.168.1.20' }],
];

function tokensOf(relay) {
  return [
    ['session', relay.store.mintAgentToken({ kind: 's', subject: 'conv-a' }), '/api/status', 'GET'],
    ['cli', relay.store.mintAgentToken({ kind: 'c' }), '/api/status', 'GET'],
    ['step', STEP_TOKEN, '/api/remote-relays/tool', 'POST'],
  ];
}

test('agent, cli and step tokens are refused 401 AUTH_AGENT_TOKEN_REMOTE unless the request is from this host; accepted from 127.0.0.1 and ::1', async (t) => {
  const relay = await startRelay(t);
  for (const [who, token, route, method] of tokensOf(relay)) {
    const body = method === 'GET' ? undefined : { action: 'send', args: {} };
    for (const [how, headers] of REMOTE_WAYS) {
      const answer = await relay.call(route, { method, headers: { ...headers, ...bearer(token) }, body });
      assert.equal(answer.status, 401, `${who} over ${how}`);
      assert.deepEqual(await answer.json(), { error: AUTH_AGENT_TOKEN_REMOTE_MESSAGE, code: AUTH_ERROR_CODES.agentTokenRemote }, `${who} over ${how}`);
    }
    for (const [how, headers] of [['127.0.0.1', {}], ['::1', { 'x-test-peer': '::1' }], ['::ffff:127.0.0.1', { 'x-test-peer': '::ffff:127.0.0.1' }]]) {
      const answer = await relay.call(route, { method, headers: { ...headers, ...bearer(token) }, body });
      assert.equal(answer.status, 200, `${who} from ${how}`);
      assert.equal((await answer.json()).kind, who === 'step' ? 'step' : 'agent', `${who} from ${how}`);
    }
  }
  assert.equal(AUTH_ERROR_CODES.agentTokenRemote, 'AUTH_AGENT_TOKEN_REMOTE');
});

test('the refusal is logged once a minute per reason, without the token', async (t) => {
  const warnings = [];
  const relay = await startRelay(t, { warnings });
  const [[, token]] = tokensOf(relay);
  for (let repeat = 0; repeat < 3; repeat += 1) {
    assert.equal((await relay.call('/api/status', { headers: { 'cf-ray': 'x', ...bearer(token) } })).status, 401);
    assert.equal((await relay.call('/api/status', { headers: { 'x-test-peer': '192.168.1.20', ...bearer(token) } })).status, 401);
  }
  const lines = warnings.filter((line) => line.startsWith('[auth] agent token refused: not from this host'));
  assert.deepEqual(lines, [
    '[auth] agent token refused: not from this host (marker: cf-ray)',
    '[auth] agent token refused: not from this host (peer)',
  ]);
  assert.ok(!warnings.some((line) => line.includes(token)), 'no token in the log');
});

test('the refusals count toward the lockout like wrong tokens', async (t) => {
  const clock = { now: 1_000_000 };
  const relay = await startRelay(t, { lockout: createAuthFailureLockout({ nowMs: () => clock.now }) });
  const via = { 'cf-ray': '8a1b2c3d4e5f6789-AMS', 'x-forwarded-for': '203.0.113.9' };
  for (let index = 0; index < AUTH_FAILURE_LIMIT; index += 1) {
    const token = relay.store.mintAgentToken({ kind: 's', subject: `conv-${index}` });
    assert.equal((await relay.call('/api/status', { headers: { ...via, ...bearer(token) } })).status, 401, `refusal ${index}`);
  }
  const locked = await relay.call('/api/status', { headers: { ...via, ...bearer(OWNER_TOKEN) } });
  assert.equal(locked.status, 429, 'the address is locked out');
  // Another address over the tunnel is not, and the host itself never is.
  assert.equal((await relay.call('/api/status', { headers: { ...via, 'x-forwarded-for': '203.0.113.10', ...bearer(OWNER_TOKEN) } })).status, 200);
  assert.equal((await relay.call('/api/status', { headers: bearer(relay.store.mintAgentToken({ kind: 'c' })) })).status, 200);
});

// A wrong agent or step token from another host gets the same answer as a
// valid one at all three places, so the answer never tells which is which,
// and both count toward the lockout (SEC-AGENT-REMOTE-REFUSAL-COUNT).
const REMOTE_REFUSAL = { error: AUTH_AGENT_TOKEN_REMOTE_MESSAGE, code: AUTH_ERROR_CODES.agentTokenRemote };
const wrongOf = (prefix) => `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
const handshake = (relay, token, headers) => {
  let outcome = null;
  relay.relayAuth.socketMiddleware({ request: { headers, socket: { remoteAddress: '127.0.0.1' } }, handshake: { auth: { token }, query: {} } }, (error) => { outcome = error || 'ok'; });
  return outcome;
};

test('from another host a valid and a wrong agent or step token get the same 401 at the gate, the sign-in route and the socket, and each counts', async (t) => {
  const relay = await startRelay(t);
  const pairs = [
    ['agent', relay.store.mintAgentToken({ kind: 's', subject: 'conv-a' }), wrongOf(AGENT_TOKEN_PREFIX)],
    ['step', STEP_TOKEN, wrongOf(STEP_TOKEN_PREFIX)],
  ];
  let address = 20;
  for (const [who, valid, wrong] of pairs) {
    for (const [place, ask] of [
      ['gate', (token, headers) => relay.call('/api/status', { headers: { ...headers, ...bearer(token) } })],
      ['sign-in', (token, headers) => relay.call('/api/auth/session', { method: 'POST', headers: { ...headers, ...bearer(token), 'Sec-Fetch-Site': 'same-origin' }, body: { deviceId: 'dev-x' } })],
    ]) {
      const answers = [];
      for (const token of [valid, wrong]) {
        const before = relay.relayAuth.lockout.size();
        const answer = await ask(token, tunnel(`203.0.113.${address += 1}`));
        answers.push({ status: answer.status, body: await answer.json(), cookie: answer.headers.get('set-cookie') });
        assert.equal(relay.relayAuth.lockout.size(), before + 1, `${who} ${place}: counted`);
      }
      assert.deepEqual(answers[0], answers[1], `${who} ${place}: valid and wrong alike`);
      assert.deepEqual(answers[0], { status: 401, body: REMOTE_REFUSAL, cookie: null }, `${who} ${place}`);
    }
    const sockets = [valid, wrong].map((token) => {
      const before = relay.relayAuth.lockout.size();
      const error = handshake(relay, token, tunnel(`203.0.113.${address += 1}`));
      assert.equal(relay.relayAuth.lockout.size(), before + 1, `${who} socket: counted`);
      return { message: error.message, data: error.data };
    });
    assert.deepEqual(sockets[0], sockets[1], `${who} socket: valid and wrong alike`);
    assert.deepEqual(sockets[0], { message: 'Unauthorized', data: { code: AUTH_ERROR_CODES.agentTokenRemote } }, `${who} socket`);
  }
});

test('from this host a valid agent token at the sign-in route and the socket is still refused as no person, not counted', async (t) => {
  const relay = await startRelay(t);
  const token = relay.store.mintAgentToken({ kind: 's', subject: 'conv-a' });
  const signIn = await relay.call('/api/auth/session', { method: 'POST', headers: { ...bearer(token), 'Sec-Fetch-Site': 'same-origin' }, body: { deviceId: 'dev-x' } });
  assert.equal(signIn.status, 403);
  assert.equal((await signIn.json()).code, AUTH_ERROR_CODES.personRequired);
  assert.equal(handshake(relay, token, {}).data.code, AUTH_ERROR_CODES.personRequired);
  assert.equal(relay.relayAuth.lockout.size(), 0);
});

test('the OAR_AGENT_TOKEN hint reaches only a request from this host with no proxy header', async (t) => {
  const relay = await startRelay(t);
  const hint = await relay.call('/api/status');
  assert.equal(hint.status, 401);
  assert.deepEqual(await hint.json(), { error: 'The relay token is no longer in the config; use OAR_AGENT_TOKEN', code: AUTH_ERROR_CODES.unauthorized });
  for (const [how, headers] of REMOTE_WAYS) {
    const answer = await relay.call('/api/status', { headers });
    assert.equal(answer.status, 401, how);
    assert.deepEqual(await answer.json(), { error: 'Unauthorized', code: AUTH_ERROR_CODES.unauthorized }, how);
  }
});

test('from another host the refusal comes on the token\'s shape: no agent or step token lookup runs at the gate, the sign-in route or the socket', async (t) => {
  const lookups = [];
  const relay = await startRelay(t, { lookups });
  const agent = relay.store.mintAgentToken({ kind: 's', subject: 'conv-a' });
  for (const token of [STEP_TOKEN, agent]) {
    assert.equal((await relay.call('/api/status', { headers: { ...tunnel('203.0.113.70'), ...bearer(token) } })).status, 401);
    assert.equal((await relay.call('/api/auth/session', { method: 'POST', headers: { ...tunnel('203.0.113.71'), ...bearer(token) }, body: {} })).status, 401);
    assert.equal(handshake(relay, token, tunnel('203.0.113.72')).data.code, AUTH_ERROR_CODES.agentTokenRemote);
  }
  assert.deepEqual(lookups, [], 'no lookup before the refusal');
  assert.equal((await relay.call('/api/remote-relays/tool', { method: 'POST', headers: bearer(STEP_TOKEN), body: { action: 'send', args: {} } })).status, 200, 'from this host it is looked up');
  assert.ok(lookups.includes(STEP_TOKEN));
});

// socketAuthToken is the one place a handshake's token is read (auth.token,
// else the session cookie), for the shape check and the lookup alike.
test('from another host an agent or step token in either handshake carrier is refused on its shape, valid or wrong, with no lookup', async (t) => {
  const lookups = [];
  const relay = await startRelay(t, { lookups });
  const agent = relay.store.mintAgentToken({ kind: 's', subject: 'conv-a' });
  let address = 80;
  for (const [carrier, send] of [
    ['auth.token', (token, headers) => handshake(relay, token, headers)],
    ['cookie', (token, headers) => handshake(relay, undefined, { ...headers, cookie: `${COOKIE}=${token}` })],
  ]) {
    for (const token of [agent, wrongOf(AGENT_TOKEN_PREFIX), `${AGENT_TOKEN_PREFIX}x`, STEP_TOKEN, wrongOf(STEP_TOKEN_PREFIX), `${STEP_TOKEN_PREFIX}x`]) {
      const error = send(token, tunnel(`203.0.113.${address += 1}`));
      assert.deepEqual({ message: error.message, data: error.data }, { message: 'Unauthorized', data: { code: AUTH_ERROR_CODES.agentTokenRemote } }, `${carrier} ${token.slice(0, 6)}`);
    }
  }
  // Nothing else carries a token: one in a header or the query is never read.
  for (const token of [agent, STEP_TOKEN]) {
    let outcome = null;
    const headers = { ...tunnel(`203.0.113.${address += 1}`), authorization: `Bearer ${token}`, 'x-oar-token': token };
    relay.relayAuth.socketMiddleware({ request: { headers, socket: { remoteAddress: '127.0.0.1' } }, handshake: { auth: {}, headers, query: { token } } }, (error) => { outcome = error; });
    assert.equal(outcome.message, 'Unauthorized');
    assert.equal(outcome.data, undefined, 'no principal, no refusal code');
  }
  assert.deepEqual(lookups, [], 'no lookup before the refusal');
});

test('valid agent tokens from another host at the sign-in route or the socket lock the address out', async (t) => {
  for (const place of ['sign-in', 'socket']) {
    const relay = await startRelay(t);
    const via = tunnel('203.0.113.9');
    for (let index = 0; index < AUTH_FAILURE_LIMIT; index += 1) {
      const token = relay.store.mintAgentToken({ kind: 's', subject: `conv-${index}` });
      if (place === 'socket') assert.equal(handshake(relay, token, via).data.code, AUTH_ERROR_CODES.agentTokenRemote, `${place} ${index}`);
      else assert.equal((await relay.call('/api/auth/session', { method: 'POST', headers: { ...via, ...bearer(token) }, body: {} })).status, 401, `${place} ${index}`);
    }
    assert.equal((await relay.call('/api/auth/session', { method: 'POST', headers: { ...via, ...bearer(OWNER_TOKEN) }, body: {} })).status, 429, place);
    assert.match(handshake(relay, OWNER_TOKEN, via).message, /Too many/, place);
  }
});

test('the owner token and a browser session keep working over the tunnel and from the LAN', async (t) => {
  const relay = await startRelay(t);
  const browser = await browserSession(relay);
  for (const [how, headers] of REMOTE_WAYS) {
    for (const [who, credential] of [['owner', bearer(OWNER_TOKEN)], ['browser', browser]]) {
      const answer = await relay.call('/api/status', { headers: { ...headers, ...credential } });
      assert.equal(answer.status, 200, `${who} over ${how}`);
      assert.equal((await answer.json()).kind, who, `${who} over ${how}`);
    }
  }
});

test('relay_tool to "this" through the in-process loopback keeps working with the caller\'s agent token', async (t) => {
  const relay = await startRelay(t);
  const token = relay.store.mintAgentToken({ kind: 's', subject: 'conv-a' });
  const loopback = createRemoteRelayLoopbackClient({ handle: relay.app, getOwnRelayId: () => 'relay-self-id', getCallerToken: () => token });
  assert.deepEqual(await loopback.request(null, 'GET', '/api/status', { caller: { conversationId: 'conv-a' } }), { ok: true, kind: 'agent' });
  assert.deepEqual(await loopback.request(null, 'POST', '/api/remote-relays/tool', { caller: { conversationId: 'conv-a' }, body: { action: 'send', args: {} } }), { ok: true, kind: 'agent' });
});

// A same-host proxy may add only X-Forwarded-Proto: the request still comes
// from 127.0.0.1 with no marker, so it looks local to isTrulyLocal. Agent,
// cli and step tokens are refused on it all the same; the owner token and a
// browser session are not.
test('X-Forwarded-Proto alone from 127.0.0.1: agent tokens refused 401, the owner and a browser session keep 200', async (t) => {
  const warnings = [];
  const relay = await startRelay(t, { warnings });
  const xfp = { 'x-forwarded-proto': 'https' };
  for (const [who, token, route, method] of tokensOf(relay)) {
    const body = method === 'GET' ? undefined : { action: 'send', args: {} };
    const answer = await relay.call(route, { method, headers: { ...xfp, ...bearer(token) }, body });
    assert.equal(answer.status, 401, who);
    assert.deepEqual(await answer.json(), { error: AUTH_AGENT_TOKEN_REMOTE_MESSAGE, code: AUTH_ERROR_CODES.agentTokenRemote }, who);
  }
  assert.ok(warnings.includes('[auth] agent token refused: not from this host (forwarded: x-forwarded-proto)'), warnings.join('\n'));
  for (const credential of [bearer(OWNER_TOKEN), await browserSession(relay)]) {
    const answer = await relay.call('/api/status', { headers: { ...xfp, ...credential } });
    assert.equal(answer.status, 200);
    assert.notEqual((await answer.json()).kind, 'agent');
  }
});

// Paired relays sign in with their own peer keys, never agent tokens: the
// tunnel (cf-ray, X-Forwarded-For) does not touch them.
test('a peer key through the tunnel keeps a peer route: GET /api/status answers 200 as the peer', async (t) => {
  const relay = await startRelay(t);
  assert.equal(RELAY_ROUTE_POLICY.get('GET /api/status').peer, ROUTE_ACCESS.allow);
  const answer = await relay.call('/api/status', { headers: { ...tunnel('203.0.113.7'), ...bearer(PEER_KEY) } });
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), { ok: true, kind: 'peer' });
});

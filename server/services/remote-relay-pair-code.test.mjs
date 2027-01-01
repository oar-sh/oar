import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';

import { createRelayAuth, PAIR_CODE_ROUTES } from './relay-auth.mjs';
import { createRemoteRelayClient } from './remote-relay-client.mjs';
import { createRemoteRelayRegistry } from './remote-relay-registry-service.mjs';
import {
  PAIR_CODE_DEFAULT_PERMISSION,
  PAIR_CODE_LIMITS,
  createRelayPairCodes,
  createRemoteRelayPairing,
  pairingName,
} from './remote-relay-pairing.mjs';
import { createPeerKeyService, pairCodeRelayIdOk } from './remote-relay-peer-keys.mjs';
import { registerRemoteRelayRoutes } from '../routes/remote-relay-routes.mjs';
import { RELAY_PAIR_CODE_PREFIX, isRelayCredential, redactRelayCredentials } from '../../shared/relay-credentials.mjs';
import { RELAY_ROUTE_POLICY } from '../../shared/relay-route-policy.mjs';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

// Relay pairing codes (`oar url --pair`): the store, and two real relays in
// this process pairing with one over loopback HTTP. Every token and code is
// made at run time and never printed; names and ids are made up.

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) out[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return out;
}

function quietLogger() {
  const lines = [];
  return {
    lines,
    log: (line) => lines.push(String(line)),
    warn: (line) => lines.push(String(line)),
    error: (line) => lines.push(String(line)),
  };
}

// An address the relay treats as another machine's (the lockout counts it).
const FROM_AFAR = { 'X-Forwarded-For': '203.0.113.9' };

async function startRelay(name, { protocolOne = false, pairLimits = PAIR_CODE_LIMITS } = {}) {
  const settings = new Map();
  const logger = quietLogger();
  const state = {
    ownerToken: `oaro1_${crypto.randomBytes(32).toString('base64url')}`,
    cliToken: `oara1_c.${crypto.randomBytes(32).toString('base64url')}`,
    readyBanner: null,
    paired: [],
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (!protocolOne || req.method !== 'GET' || req.path !== '/api/relay/identity') return next();
    const json = res.json.bind(res);
    res.json = (body) => json({ ...body, version: '0.9.26', remoteRelays: { protocol: 1, inbound: true } });
    return next();
  });
  const server = http.createServer(app);
  await listenOnFetchablePort(server, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let counter = 0;
  const client = createRemoteRelayClient({ getOwnRelayId: () => registry.instanceId() });
  const registry = createRemoteRelayRegistry({
    readSetting: (key) => settings.get(key) ?? null,
    writeSetting: (key, value) => settings.set(key, value),
    client,
    getSelfName: () => name,
    version: '0.9.54',
    randomUUID: () => `${name}-${(counter += 1)}-${crypto.randomUUID()}`,
    logger,
  });
  registry.setSelfSettings({ publicUrl: baseUrl });
  const pairCodes = createRelayPairCodes({ limits: pairLimits });
  const peerKeys = createPeerKeyService({ registry, client, logger, pairCodes });
  registry.setPeerKeys(peerKeys);
  client.setPeerKeyHooks({
    worked: (relay) => peerKeys.noteHeldKeyWorked(relay),
    refused: (relay) => peerKeys.onHeldKeyRefused(relay),
    required: (relay) => peerKeys.noteKeyRequired(relay),
  });
  const pairing = createRemoteRelayPairing({ registry, client, peerKeys, logger, pairCodes, notifyPaired: (paired) => state.paired.push(paired) });
  const inbound = {
    listRelays: () => registry.list().map(({ id, relayId, name: entryName, url, protocol, epoch, identityHold }) => ({ id, relayId, name: entryName, url, protocol, epoch, identityHold: !!identityHold })),
    selfNames: () => [name],
    inboundEnabled: () => true,
  };
  const relayAuth = createRelayAuth({
    app,
    getAuthToken: () => state.ownerToken,
    verifyAgentToken: (value) => (value === state.cliToken ? { kind: 'c', subject: 'cli' } : null),
    resolvePeerKey: (value, req) => peerKeys.resolvePeerKey(value)
      || (req?.route?.path === '/api/remote-relays/peer-key/request' ? peerKeys.resolveRetiredKey(value) : null),
    resolvePairCode: (value) => pairCodes.resolve(value),
    afterPrincipal: (req, res, principal) => peerKeys.gate(req, res, principal),
    browserSessions: { resolve: () => null, proofMatches: () => false, get: () => null },
    cookieName: 'copilot_auth',
    parseCookies,
    appendSetCookie: () => {},
    logger,
  });
  const { auth } = relayAuth;
  app.post('/api/auth/session', (req, res) => relayAuth.signIn(req, res));
  registerRemoteRelayRoutes(app, {
    auth, registry, pairing, peerKeys, remoteRelayInbound: inbound, logger,
    readyBanner: () => state.readyBanner, remotePath: '',
  });
  app.get('/api/status', auth, (_req, res) => res.json({ ok: true }));

  async function call(route, { method = 'GET', token = state.ownerToken, headers = {}, body } = {}) {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await response.json(); } catch {}
    return { status: response.status, body: json, headers: response.headers };
  }

  return {
    name,
    baseUrl,
    state,
    registry,
    pairing,
    pairCodes,
    relayAuth,
    logger,
    call,
    codeOf: (url) => new URL(url).searchParams.get('token'),
    mintCode: () => pairCodes.mint().code,
    entryFor: (other) => registry.listAll().find((entry) => entry.relayId === other.registry.instanceId()) || null,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 15));
}

async function until(fn, what, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const introduce = (from, extra = {}) => ({
  relayId: from.registry.instanceId(), name: from.name, url: from.baseUrl, protocol: 2, ...extra,
});

// ─── The store ────────────────────────────────────────────────────────────────

function clockStore(overrides = {}) {
  let at = 1_000_000;
  const store = createRelayPairCodes({ now: () => at, setTimer: () => {}, ...overrides });
  const ended = [];
  store.setOnEnd((slot, reason) => ended.push(reason));
  return { store, ended, advance: (ms) => { at += ms; } };
}

test('pair code store: one code at a time, its hash only, and every way it ends', () => {
  const { store, ended, advance } = clockStore();
  const first = store.mint();
  assert.ok(first.code.startsWith(RELAY_PAIR_CODE_PREFIX) && isRelayCredential(first.code));
  assert.equal(typeof first.expiresAt, 'string');
  assert.ok(store.resolve(first.code)?.codeId);
  // A new code replaces the open one.
  const second = store.mint();
  assert.equal(store.resolve(first.code), null);
  assert.deepEqual(ended, ['replaced']);
  // 10 minutes.
  advance(PAIR_CODE_LIMITS.ttlMs);
  assert.equal(store.resolve(second.code), null);
  assert.deepEqual(ended, ['replaced', 'expired']);
});

test('pair code store: 12 calls, 2 minutes after binding, bind once', () => {
  const { store, ended, advance } = clockStore();
  const { code } = store.mint();
  for (let i = 0; i < PAIR_CODE_LIMITS.calls; i += 1) assert.ok(store.resolve(code), `call ${i + 1}`);
  assert.equal(store.resolve(code), null, 'the 13th call');
  assert.deepEqual(ended, ['calls']);

  advance(PAIR_CODE_LIMITS.mintWindowMs);
  const next = store.mint();
  const principal = { kind: 'pairing', ...store.resolve(next.code) };
  assert.equal(store.bind(principal, 'relay-x', 'rr_1'), true);
  assert.equal(store.bind(principal, 'relay-y', 'rr_2'), false, 'bound already');
  assert.deepEqual(store.resolve(next.code), { codeId: principal.codeId, entryId: 'rr_1', relayId: 'relay-x' });
  advance(PAIR_CODE_LIMITS.boundMs);
  assert.equal(store.resolve(next.code), null);
  assert.deepEqual(ended, ['calls', 'expired']);
});

test('pair code store: 3 mints per 10 minutes; a code burned by wrong values gives its mint back', () => {
  const { store, ended } = clockStore();
  const { code } = store.mint();
  store.mint();
  store.mint();
  assert.equal(store.mint().limited, true);
  assert.equal(store.resolve(code), null, 'replaced');
  // The open (third) code: 12 wrong values burn it.
  for (let i = 0; i < PAIR_CODE_LIMITS.misses; i += 1) store.resolve(`${RELAY_PAIR_CODE_PREFIX}${'x'.repeat(43)}${i}`);
  assert.equal(ended.at(-1), 'guessed');
  const again = store.mint();
  assert.ok(again.code, 'the person makes another');
  assert.ok(store.resolve(again.code));
});

test('pairing names and relay ids a code binds to', () => {
  assert.equal(pairingName('  relay\u0000 one\u2028\nbeta  '), 'relay  one beta');
  assert.equal(pairingName('x'.repeat(80)).length, 60);
  for (const good of [crypto.randomUUID(), 'relay-alpha-1']) assert.equal(pairCodeRelayIdOk(good), true, good);
  for (const bad of ['', ' relay', 'relay one', 'relay/1', 'x'.repeat(101), null, 7]) assert.equal(pairCodeRelayIdOk(bad), false, String(bad));
});

test('pairing codes are redacted like every relay credential', () => {
  const code = `${RELAY_PAIR_CODE_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  assert.equal(redactRelayCredentials(`GET /?token=${code} 200`), 'GET /?token=[token] 200');
});

// ─── Two relays ───────────────────────────────────────────────────────────────

test('a two-way add with a pairing code: keys both ways, read access, the code spent', async (t) => {
  const a = await startRelay('relay-alpha');
  const b = await startRelay('relay-beta');
  t.after(async () => { await a.close(); await b.close(); });
  const minted = await a.call('/api/remote-relays/pair-codes/terminal', { method: 'POST', token: a.state.cliToken });
  assert.equal(minted.status, 200, JSON.stringify(minted.body));
  assert.deepEqual(Object.keys(minted.body).sort(), ['expiresAt', 'url']);
  assert.equal(minted.headers.get('cache-control'), 'no-store');
  const code = a.codeOf(minted.body.url);
  assert.ok(code.startsWith(RELAY_PAIR_CODE_PREFIX));
  assert.ok(minted.body.url.startsWith(a.baseUrl));

  const added = await b.pairing.addFromLink({ url: minted.body.url });
  assert.equal(added.ok, true, JSON.stringify(added));
  await until(() => a.entryFor(b)?.tokenMode === 'peer' && b.entryFor(a)?.tokenMode === 'peer', 'keys both ways');
  const entry = a.entryFor(b);
  assert.equal(entry.permission, PAIR_CODE_DEFAULT_PERMISSION);
  assert.equal(entry.addedVia, 'pair-code');
  assert.equal(b.entryFor(a).peerToken?.startsWith(RELAY_PAIR_CODE_PREFIX) ? 'code kept' : 'ok', 'ok', 'B never keeps the code');
  await until(() => a.state.paired.length === 1, 'the push');
  assert.deepEqual(a.state.paired, [{ name: 'relay-beta', permission: 'read' }]);
  assert.ok(a.logger.lines.some((line) => line.includes('was paired via a pairing code from the terminal, with read access')));
  // Spent.
  const after = await a.call('/api/relay/identity', { token: code });
  assert.equal(after.status, 401);
  assert.equal(a.logger.lines.some((line) => line.includes(code)), false, 'the code is never logged');
});

test('a one-way add with a pairing code: an inbound-only holder at read, the code spent', async (t) => {
  const a = await startRelay('relay-alpha');
  const b = await startRelay('relay-beta');
  t.after(async () => { await a.close(); await b.close(); });
  const code = a.mintCode();
  const added = await b.pairing.addFromLink({ url: `${a.baseUrl}/?token=${code}`, pairBack: false });
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(added.oneWay, 'inbound-only');
  const holder = a.entryFor(b);
  assert.equal(holder.inboundOnly, true);
  assert.equal(holder.permission, 'read');
  await settle();
  assert.equal(a.entryFor(b)?.id, holder.id, 'kept: it holds a key');
  assert.equal((await a.call('/api/relay/identity', { token: code })).status, 401);
});

test('an unbound code opens identity, /pair and inbound only; other routes refuse and end it', async (t) => {
  const a = await startRelay('relay-alpha', { pairLimits: { ...PAIR_CODE_LIMITS, mints: 50 } });
  const b = await startRelay('relay-beta');
  t.after(async () => { await a.close(); await b.close(); });
  assert.deepEqual([...PAIR_CODE_ROUTES].sort(), [
    'GET /api/relay/identity',
    'POST /api/remote-relays/pair',
    'POST /api/remote-relays/peer-key',
    'POST /api/remote-relays/peer-key/inbound',
    'POST /api/remote-relays/peer-key/request',
  ]);
  let code = a.mintCode();
  assert.equal((await a.call('/api/relay/identity', { token: code })).status, 200);
  assert.equal((await a.call('/api/status', { token: code })).status, 403);
  assert.equal((await a.call('/api/remote-relays', { token: code })).status, 403);
  assert.equal((await a.call('/api/remote-relays/pair-codes/terminal', { method: 'POST', token: code })).status, 403);
  // The key routes before a pairing: refused, and the code ends.
  assert.equal((await a.call('/api/remote-relays/peer-key/request', { method: 'POST', token: code, body: { relayId: b.registry.instanceId() } })).status, 403);
  assert.equal((await a.call('/api/relay/identity', { token: code })).status, 401);
  code = a.mintCode();
  assert.equal((await a.call('/api/remote-relays/peer-key', { method: 'POST', token: code, body: { issuer: b.registry.instanceId(), seq: 1, key: `oarp1_${'a'.repeat(43)}` } })).status, 403);
  assert.equal((await a.call('/api/relay/identity', { token: code })).status, 401);
  assert.equal(a.registry.listAll().length, 0);
});

test('a code binds to no own, empty or malformed relay id', async (t) => {
  const a = await startRelay('relay-alpha', { pairLimits: { ...PAIR_CODE_LIMITS, mints: 50 } });
  const b = await startRelay('relay-beta');
  t.after(async () => { await a.close(); await b.close(); });
  for (const relayId of [a.registry.instanceId(), '', 'relay one', ' x', `${'y'.repeat(100)}z`]) {
    const code = a.mintCode();
    const answer = await a.call('/api/remote-relays/pair', { method: 'POST', token: code, body: introduce(b, { relayId }) });
    assert.equal(answer.status, 400, `relayId ${JSON.stringify(relayId).slice(0, 20)}`);
    assert.equal((await a.call('/api/relay/identity', { token: code })).status, 401, 'ended');
    const inbound = a.mintCode();
    assert.equal((await a.call('/api/remote-relays/peer-key/inbound', { method: 'POST', token: inbound, body: { relayId, name: 'x', protocol: 2 } })).status, 400);
    assert.equal((await a.call('/api/relay/identity', { token: inbound })).status, 401, 'ended');
  }
  assert.equal(a.registry.listAll().length, 0);
});

test('a protocol 1 relay and a second relay are refused, and an unkeyed entry goes', async (t) => {
  const a = await startRelay('relay-alpha');
  const b = await startRelay('relay-beta');
  const c = await startRelay('relay-gamma');
  t.after(async () => { await a.close(); await b.close(); await c.close(); });
  // Protocol 1: the floor.
  let code = a.mintCode();
  let answer = await a.call('/api/remote-relays/pair', { method: 'POST', token: code, body: introduce(b, { protocol: 1 }) });
  assert.equal(answer.status, 409);
  assert.match(answer.body.error, /0\.9\.27 or later, or pair by hand with the relay token/);
  assert.equal(a.registry.listAll().length, 0);
  // Bound to B; C with the same code ends it, and B's entry (no key yet) goes.
  code = a.mintCode();
  answer = await a.call('/api/remote-relays/pair', { method: 'POST', token: code, body: introduce(b) });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.ok(a.entryFor(b));
  answer = await a.call('/api/remote-relays/pair', { method: 'POST', token: code, body: introduce(c) });
  assert.equal(answer.status, 403);
  assert.equal(a.entryFor(b), null, 'the unkeyed entry was removed');
  assert.equal(a.entryFor(c), null);
  assert.ok(a.logger.lines.some((line) => line.includes('did not finish (refused); its entry was removed')));
});

test('a relay listed already is refused with pair-code-relay-listed, and the code ends', async (t) => {
  const a = await startRelay('relay-alpha');
  const b = await startRelay('relay-beta');
  t.after(async () => { await a.close(); await b.close(); });
  const added = await b.pairing.addFromLink({ url: `${a.baseUrl}/?token=${encodeURIComponent(a.state.ownerToken)}` });
  assert.equal(added.ok, true);
  await until(() => a.entryFor(b)?.tokenMode === 'peer', 'a normal pairing');
  const before = a.entryFor(b);
  for (const [route, body] of [['/api/remote-relays/pair', introduce(b)], ['/api/remote-relays/peer-key/inbound', { relayId: b.registry.instanceId(), name: 'x', protocol: 2 }]]) {
    const code = a.mintCode();
    const answer = await a.call(route, { method: 'POST', token: code, body });
    assert.equal(answer.status, 409, route);
    assert.equal(answer.body.code, 'pair-code-relay-listed', route);
    assert.equal((await a.call('/api/relay/identity', { token: code })).status, 401);
  }
  assert.equal(a.entryFor(b).permission, before.permission, 'the listed entry is unchanged');
  assert.equal(a.entryFor(b).id, before.id);
});

test('a flood of wrong pairing codes locks out neither the owner nor the mint, and burns the open code', async (t) => {
  const a = await startRelay('relay-alpha');
  t.after(async () => { await a.close(); });
  const code = a.mintCode();
  let limited = 0;
  for (let i = 0; i < 40; i += 1) {
    const wrong = `${RELAY_PAIR_CODE_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
    const answer = await a.call('/api/relay/identity', { token: wrong, headers: FROM_AFAR });
    if (answer.status === 429) limited += 1;
    else assert.equal(answer.status, 401);
  }
  assert.ok(limited > 0, 'the wrong codes are limited at their source');
  // The owner, from the same address, is not locked out.
  assert.equal((await a.call('/api/status', { headers: FROM_AFAR })).status, 200);
  assert.equal(a.relayAuth.lockout.check('127.0.0.1').ok, true);
  // The source stopped at 10 wrong values; two more from elsewhere make 12
  // on the open code, which burns it (and gives its mint back).
  a.pairCodes.resolve(`${RELAY_PAIR_CODE_PREFIX}${'x'.repeat(43)}`);
  a.pairCodes.resolve(`${RELAY_PAIR_CODE_PREFIX}${'y'.repeat(43)}`);
  assert.equal(a.pairCodes.resolve(code), null);
  const minted = await a.call('/api/remote-relays/pair-codes/terminal', { method: 'POST', token: a.state.cliToken });
  assert.equal(minted.status, 200);
  assert.equal((await a.call('/api/relay/identity', { token: a.codeOf(minted.body.url) })).status, 200);
});

test('a pairing code never opens a socket and does not count as a wrong token there', async (t) => {
  const a = await startRelay('relay-alpha');
  t.after(async () => { await a.close(); });
  const code = a.mintCode();
  const socket = {
    request: { headers: { 'x-forwarded-for': '203.0.113.9' }, socket: { remoteAddress: '127.0.0.1' }, url: '/socket.io/' },
    handshake: { auth: { token: code } },
  };
  const error = await new Promise((resolve) => a.relayAuth.socketMiddleware(socket, resolve));
  assert.ok(error instanceof Error);
  assert.equal(a.relayAuth.lockout.check('127.0.0.1').ok, true);
  assert.ok(a.pairCodes.resolve(code), 'not looked up, not spent');
});

test('sign-in answers a valid and a wrong pairing code alike, counts neither and spends none', async (t) => {
  const a = await startRelay('relay-alpha');
  t.after(async () => { await a.close(); });
  const code = a.mintCode();
  const wrong = `${RELAY_PAIR_CODE_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  const answers = [];
  for (const value of [code, wrong, code]) {
    const answer = await a.call('/api/auth/session', { method: 'POST', token: value, headers: FROM_AFAR, body: { deviceId: 'd1' } });
    answers.push({ status: answer.status, body: answer.body });
  }
  assert.deepEqual(answers[0], answers[1]);
  assert.equal(answers[0].status, 400);
  assert.equal(answers[0].body.code, 'AUTH_PAIR_CODE');
  assert.equal(answers[0].body.error, 'This is a pairing code. Paste it into Add a relay on the other relay.');
  assert.equal(a.relayAuth.lockout.check('127.0.0.1').ok, true);
  assert.ok(a.pairCodes.resolve(code), 'not spent');
});

test('the mint route: the oar command over loopback only, the relay\'s own address, 3 in 10 minutes', async (t) => {
  const a = await startRelay('relay-alpha');
  t.after(async () => { await a.close(); });
  const mint = (token = a.state.cliToken, headers = {}) => a.call('/api/remote-relays/pair-codes/terminal', { method: 'POST', token, headers });
  assert.equal((await mint(a.state.ownerToken)).status, 403, 'the person');
  assert.ok([401, 403].includes((await mint(a.state.cliToken, { 'X-Forwarded-Proto': 'https' })).status), 'through a proxy');
  // A Host or forwarded address never makes the link.
  const spoofed = await mint(a.state.cliToken, { Host: 'evil.example.com' });
  assert.equal(spoofed.status, 200);
  assert.ok(spoofed.body.url.startsWith(a.baseUrl));
  // Without a public URL, the tunnel's; without either, no code.
  a.registry.setSelfSettings({ publicUrl: '' });
  a.state.readyBanner = { remoteUrl: 'https://tunnel.example.com/' };
  const viaTunnel = await mint();
  assert.equal(viaTunnel.status, 200);
  assert.ok(viaTunnel.body.url.startsWith('https://tunnel.example.com/?token=oarrc1_'));
  assert.ok(a.logger.lines.some((line) => /\[remote-relays\] a pairing code was made by the oar command \(single use, until .+\)$/.test(line)));
  a.state.readyBanner = null;
  const none = await mint();
  assert.equal(none.status, 409);
  assert.equal(none.body.code, 'no-address');
  a.state.readyBanner = { remoteUrl: 'https://tunnel.example.com/' };
  assert.equal((await mint()).status, 200, 'the third');
  const limited = await mint();
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});

test('the mint route is in the route policy', () => {
  const row = [...RELAY_ROUTE_POLICY].find(([key]) => key.includes('/api/remote-relays/pair-codes/terminal'));
  assert.ok(row);
  assert.equal(row[1].peer, 'deny');
});

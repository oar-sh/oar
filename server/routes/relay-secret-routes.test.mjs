// Settings → Secrets behind the relay's real `auth`: the person sets,
// replaces, lists and deletes; no answer carries a value; an agent token,
// the cli token, another relay's request and a pair key are refused. Every
// credential and value is made at run time and never printed.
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
import { createRelayAuth } from '../services/relay-auth.mjs';
import { createOwnerSecretStore } from '../services/owner-secret-store.mjs';
import { createBrowserSessionService, createSignInCodes } from '../services/browser-session-service.mjs';
import { migrateBrowserSessions } from '../migrations/0041-browser-sessions.mjs';
import { migrateRelaySecrets } from '../migrations/0064-relay-secrets.mjs';
import { migrateRelaySecretDescription } from '../migrations/0077-relay-secret-description.mjs';
import { migrateRelaySecretMakers } from '../migrations/0087-relay-secret-makers.mjs';
import { createLocalRequestCheck } from '../services/request-boundary.mjs';
import { createRelaySecretService } from '../services/relay-secret-service.mjs';
import { PEER_KEY_PREFIX } from '../../shared/relay-credentials.mjs';
import { ROUTE_ACCESS, routePolicyFor } from '../../shared/relay-route-policy.mjs';
import { RELAY_SECRET_ROUTE_PATHS, registerRelaySecretRoutes } from './relay-secret-routes.mjs';

const OWNER = crypto.randomUUID();
const quiet = { log() {}, warn() {} };

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(/;\s*/)) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

async function boot(t, { migrated = true, secrets: given = null, noStore = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-secret-routes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ authToken: OWNER, port: 3333 }));
  const store = createOwnerSecretStore({ dataDir: path.join(dir, 'data'), logger: quiet });
  store.bootstrap({ config: JSON.parse(fs.readFileSync(configPath, 'utf8')), configPath });
  const db = new Database(':memory:');
  migrateBrowserSessions(db);
  if (migrated) {
    migrateRelaySecrets(db);
    migrateRelaySecretDescription(db);
    migrateRelaySecretMakers(db);
  }
  const secrets = given || createRelaySecretService({ db });
  const peerKey = `${PEER_KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(express.json());
  const relayAuth = createRelayAuth({
    app,
    verifyOwnerToken: (value) => store.verifyOwnerToken(value),
    verifyAgentToken: (value) => store.verifyAgentToken(value),
    resolvePeerKey: (value) => (value === peerKey ? { entryId: 'peer-1', relayId: 'relay-peer', name: 'Peer' } : null),
    browserSessions: createBrowserSessionService({ db, logger: quiet }),
    signInCodes: createSignInCodes(),
    cookieName: 'copilot_auth',
    parseCookies,
    appendSetCookie: () => {},
    localRequestCheck: createLocalRequestCheck(),
    logger: quiet,
  });
  const warnings = [];
  registerRelaySecretRoutes(app, {
    auth: relayAuth.auth,
    secrets: () => (noStore ? null : secrets),
    remoteRelayInbound: { listRelays: () => [], inboundEnabled: () => true },
    logger: { warn: (line) => warnings.push(line) },
  });
  const server = http.createServer(app);
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = async (method, name = '', { body, token = OWNER, headers = {} } = {}) => {
    const url = `http://127.0.0.1:${port}${RELAY_SECRET_ROUTE_PATHS.list}${name ? `/${encodeURIComponent(name)}` : ''}`;
    const response = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
  };
  return {
    call,
    db,
    warnings,
    peerKey,
    agentToken: (conversationId) => store.mintAgentToken({ kind: 's', subject: conversationId }),
    cliToken: () => store.mintAgentToken({ kind: 'c' }),
  };
}

test('the three routes are the person\'s: agents and paired relays are denied', () => {
  for (const [method, routePath] of [['GET', RELAY_SECRET_ROUTE_PATHS.list], ['PUT', RELAY_SECRET_ROUTE_PATHS.one], ['DELETE', RELAY_SECRET_ROUTE_PATHS.one]]) {
    const policy = routePolicyFor(method, routePath);
    assert.deepEqual([policy.agent, policy.peer, policy.listed], [ROUTE_ACCESS.deny, ROUTE_ACCESS.deny, true], `${method} ${routePath}`);
  }
});

test('the person sets (201), replaces (200), lists names and times, and deletes; no answer carries a value', async (t) => {
  const fx = await boot(t);
  const value = `fake-${crypto.randomUUID()}`;
  const again = `fake-${crypto.randomUUID()}`;
  const made = await fx.call('PUT', 'API_KEY', { body: { value } });
  assert.equal(made.status, 201);
  assert.deepEqual([made.body.ok, made.body.created, made.body.secret.name, made.body.secret.lastUsedAt], [true, true, 'API_KEY', null]);
  const replaced = await fx.call('PUT', 'API_KEY', { body: { value: again } });
  assert.deepEqual([replaced.status, replaced.body.created], [200, false]);
  const list = await fx.call('GET');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.secrets.map((row) => row.name), ['API_KEY']);
  for (const answer of [made, replaced, list]) {
    assert.equal(answer.text.includes(value), false);
    assert.equal(answer.text.includes(again), false);
  }
  // The store holds the new value.
  assert.equal(fx.db.prepare('SELECT value FROM relay_secrets WHERE name = ?').get('API_KEY').value, again);
  const gone = await fx.call('DELETE', 'API_KEY');
  assert.deepEqual([gone.status, gone.body], [200, { ok: true }]);
  assert.deepEqual((await fx.call('GET')).body.secrets, []);
});

test('a description: set with the value, changed and cleared alone without the value, listed with the name', async (t) => {
  const fx = await boot(t);
  const value = `fake-${crypto.randomUUID()}`;
  const made = await fx.call('PUT', 'BOT_TOKEN', { body: { value, description: 'Chat bot, platform A' } });
  assert.deepEqual([made.status, made.body.secret.description], [201, 'Chat bot, platform A']);
  const changed = await fx.call('PUT', 'BOT_TOKEN', { body: { description: '  Build bot  ' } });
  assert.deepEqual([changed.status, changed.body.created, changed.body.secret.description], [200, false, 'Build bot']);
  assert.equal(fx.db.prepare('SELECT value FROM relay_secrets WHERE name = ?').get('BOT_TOKEN').value, value);
  const listed = await fx.call('GET');
  assert.deepEqual(listed.body.secrets.map((row) => [row.name, row.description]), [['BOT_TOKEN', 'Build bot']]);
  const cleared = await fx.call('PUT', 'BOT_TOKEN', { body: { description: null } });
  assert.deepEqual([cleared.status, cleared.body.secret.description], [200, null]);
  const tooLong = await fx.call('PUT', 'BOT_TOKEN', { body: { description: 'd'.repeat(201) } });
  assert.deepEqual([tooLong.status, tooLong.body.code, tooLong.body.details], [400, 'SECRET_INVALID', { field: 'description' }]);
  const notSet = await fx.call('PUT', 'NOT_SET', { body: { description: 'x' } });
  assert.deepEqual([notSet.status, notSet.body.code], [404, 'SECRET_NOT_FOUND']);
  for (const answer of [made, changed, listed, cleared, tooLong, notSet]) assert.equal(answer.text.includes(value), false);
  // An agent token cannot change a description either.
  const agent = await fx.call('PUT', 'BOT_TOKEN', { token: fx.agentToken('conv-1'), body: { description: 'agent' } });
  assert.equal(agent.status, 403);
  assert.equal((await fx.call('GET')).body.secrets[0].description, null);
});

test('who made a secret and the "agents may replace" tick: listed; the tick set by the person alone, with a value or without', async (t) => {
  const fx = await boot(t);
  const value = `fake-${crypto.randomUUID()}`;
  const made = await fx.call('PUT', 'DEMO_TOKEN', { body: { value } });
  assert.deepEqual([made.status, made.body.secret.madeBy, made.body.secret.agentsMayReplace], [201, { kind: 'owner' }, false]);
  const ticked = await fx.call('PUT', 'DEMO_TOKEN', { body: { agentsMayReplace: true } });
  assert.deepEqual([ticked.status, ticked.body.created, ticked.body.secret.agentsMayReplace], [200, false, true]);
  assert.equal(fx.db.prepare('SELECT value FROM relay_secrets WHERE name = ?').get('DEMO_TOKEN').value, value);
  const listed = await fx.call('GET');
  assert.deepEqual(listed.body.secrets.map((row) => [row.name, row.madeBy, row.agentsMayReplace]), [['DEMO_TOKEN', { kind: 'owner' }, true]]);
  const both = await fx.call('PUT', 'DEMO_TOKEN', { body: { value, agentsMayReplace: false } });
  assert.deepEqual([both.status, both.body.secret.agentsMayReplace], [200, false]);
  const bad = await fx.call('PUT', 'DEMO_TOKEN', { body: { agentsMayReplace: 'yes' } });
  assert.deepEqual([bad.status, bad.body.code, bad.body.details], [400, 'SECRET_INVALID', { field: 'agentsMayReplace' }]);
  const notSet = await fx.call('PUT', 'NOT_SET', { body: { agentsMayReplace: true } });
  assert.deepEqual([notSet.status, notSet.body.code], [404, 'SECRET_NOT_FOUND']);
  // The tick alone keeps who made an agent-made secret; the owner's replace of its value takes it over.
  fx.db.prepare('UPDATE relay_secrets SET created_by_json = ? WHERE name = ?').run(JSON.stringify({ conversationId: 'conv-1', title: 'Demo session', relay: 'this' }), 'DEMO_TOKEN');
  const tickOnly = await fx.call('PUT', 'DEMO_TOKEN', { body: { agentsMayReplace: false } });
  assert.deepEqual(tickOnly.body.secret.madeBy, { kind: 'agent', conversationId: 'conv-1', title: 'Demo session', relay: 'this' });
  const kept = await fx.call('PUT', 'DEMO_TOKEN', { body: { value } });
  assert.deepEqual(kept.body.secret.madeBy, { kind: 'owner' });
  const agent = await fx.call('PUT', 'DEMO_TOKEN', { token: fx.agentToken('conv-1'), body: { agentsMayReplace: true } });
  assert.equal(agent.status, 403);
  assert.equal((await fx.call('GET')).body.secrets[0].agentsMayReplace, false);
  for (const answer of [made, ticked, listed, both, bad, notSet, kept, agent]) assert.equal(answer.text.includes(value), false);
});

test('refusals carry the store\'s code and status and change nothing', async (t) => {
  const fx = await boot(t);
  const value = `fake-${crypto.randomUUID()}`;
  const bad = await fx.call('PUT', 'api_key', { body: { value } });
  assert.deepEqual([bad.status, bad.body.code, bad.body.details], [400, 'SECRET_INVALID', { field: 'name' }]);
  const noValue = await fx.call('PUT', 'API_KEY', { body: { other: value } });
  assert.deepEqual([noValue.status, noValue.body.code, noValue.body.details], [400, 'SECRET_INVALID', { field: 'value' }]);
  const tooLong = await fx.call('PUT', 'API_KEY', { body: { value: value.padEnd(8193, 'x') } });
  assert.deepEqual([tooLong.status, tooLong.body.code, tooLong.body.details], [400, 'SECRET_INVALID', { field: 'value' }]);
  const notJson = await fx.call('PUT', 'API_KEY', { body: [value] });
  assert.equal(notJson.status, 400);
  const missing = await fx.call('DELETE', 'NOT_SET');
  assert.deepEqual([missing.status, missing.body.code], [404, 'SECRET_NOT_FOUND']);
  for (const answer of [bad, noValue, tooLong, notJson, missing]) assert.equal(answer.text.includes(value), false);
  assert.deepEqual((await fx.call('GET')).body.secrets, []);
});

test('without migration 0064 the store answers 503 SECRET_STORE_UNAVAILABLE; another failure is a plain 500 that names no value', async (t) => {
  const fx = await boot(t, { migrated: false });
  const list = await fx.call('GET');
  assert.deepEqual([list.status, list.body.code], [503, 'SECRET_STORE_UNAVAILABLE']);
  const value = `fake-${crypto.randomUUID()}`;
  const unavailable = await fx.call('PUT', 'API_KEY', { body: { value } });
  assert.deepEqual([unavailable.status, unavailable.body.code, unavailable.text.includes(value)], [503, 'SECRET_STORE_UNAVAILABLE', false]);
  // A relay without a database has no store at all: the same 503.
  const none = await boot(t, { noStore: true });
  for (const answer of [await none.call('GET'), await none.call('PUT', 'API_KEY', { body: { value } }), await none.call('DELETE', 'API_KEY')]) {
    assert.deepEqual([answer.status, answer.body.code, answer.text.includes(value)], [503, 'SECRET_STORE_UNAVAILABLE', false]);
  }
  const broken = await boot(t, { secrets: { set: () => { throw Object.assign(new Error(`disk full near ${value}`), { code: 'SQLITE_FULL' }); } } });
  const answer = await broken.call('PUT', 'API_KEY', { body: { value } });
  assert.equal(answer.status, 500);
  assert.equal(answer.text.includes(value), false);
  assert.deepEqual(broken.warnings, ['[secrets] set failed: SQLITE_FULL']);
});

test('an agent token, the cli token, another relay\'s request on the owner token and a pair key are refused; nothing is set', async (t) => {
  const fx = await boot(t);
  const value = `fake-${crypto.randomUUID()}`;
  const tries = [
    { token: fx.agentToken('conv-1') },
    { token: fx.cliToken() },
    { headers: { 'X-OAR-Remote-Origin': 'relay-other', 'X-OAR-Remote-Hops': '1' } },
    { token: fx.peerKey },
  ];
  for (const options of tries) {
    for (const [method, name, body] of [['GET', '', undefined], ['PUT', 'API_KEY', { value }], ['DELETE', 'API_KEY', undefined]]) {
      const answer = await fx.call(method, name, { ...options, body });
      assert.equal(answer.status, 403, `${method} ${JSON.stringify(Object.keys(options))}`);
      assert.equal(answer.text.includes(value), false);
    }
  }
  assert.deepEqual((await fx.call('GET')).body.secrets, []);
});

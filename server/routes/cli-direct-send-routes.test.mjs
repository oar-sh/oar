// Settings → Security → Direct prompts from host scripts behind the relay's
// real `auth`: the person reads and switches it; a session's agent token, the
// cli token, another relay's request on the owner token and a pair key can
// neither read nor switch it. The stored value is read from the database.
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
import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createRelayAuth } from '../services/relay-auth.mjs';
import { createOwnerSecretStore } from '../services/owner-secret-store.mjs';
import { createBrowserSessionService, createSignInCodes } from '../services/browser-session-service.mjs';
import { migrateBrowserSessions } from '../migrations/0041-browser-sessions.mjs';
import { createLocalRequestCheck } from '../services/request-boundary.mjs';
import { CLI_DIRECT_SEND_SETTING_KEY } from '../services/cli-direct-send-setting.mjs';
import { PEER_KEY_PREFIX } from '../../shared/relay-credentials.mjs';
import { ROUTE_ACCESS, routePolicyFor } from '../../shared/relay-route-policy.mjs';
import { CLI_DIRECT_SEND_ROUTE_PATH, registerCliDirectSendRoutes } from './cli-direct-send-routes.mjs';

const OWNER = crypto.randomUUID();
const quiet = { log() {}, warn() {} };

async function boot(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-direct-send-routes-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ authToken: OWNER, port: 3333 }));
  const store = createOwnerSecretStore({ dataDir: path.join(dir, 'data'), logger: quiet });
  store.bootstrap({ config: JSON.parse(fs.readFileSync(configPath, 'utf8')), configPath });
  const db = new Database(':memory:');
  applySchema(db);
  migrateBrowserSessions(db);
  const stmts = createSessionRepository(db);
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
    parseCookies: () => ({}),
    appendSetCookie: () => {},
    localRequestCheck: createLocalRequestCheck(),
    logger: quiet,
  });
  registerCliDirectSendRoutes(app, { auth: relayAuth.auth, stmts, remoteRelayInbound: { listRelays: () => [], inboundEnabled: () => true }, logger: quiet });
  const server = http.createServer(app);
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = async (method, { body, token = OWNER, headers = {} } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${CLI_DIRECT_SEND_ROUTE_PATH}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const stored = () => db.prepare('SELECT value FROM app_settings WHERE key = ?').get(CLI_DIRECT_SEND_SETTING_KEY)?.value;
  return {
    call, stored, peerKey, db,
    agentToken: (conversationId) => store.mintAgentToken({ kind: 's', subject: conversationId }),
    cliToken: () => store.mintAgentToken({ kind: 'c' }),
  };
}

test('both routes are the person\'s: agents and paired relays are denied by the route policy', () => {
  for (const method of ['GET', 'POST']) {
    const policy = routePolicyFor(method, CLI_DIRECT_SEND_ROUTE_PATH);
    assert.deepEqual([policy.agent, policy.peer, policy.listed], [ROUTE_ACCESS.deny, ROUTE_ACCESS.deny, true], method);
  }
});

test('the person reads it off by default, switches it on and off; the database holds 1 or 0', async (t) => {
  const fx = await boot(t);
  const first = await fx.call('GET');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { ok: true, enabled: false, default: false });
  assert.equal(fx.stored(), undefined);
  const on = await fx.call('POST', { body: { enabled: true } });
  assert.deepEqual([on.status, on.body.enabled], [200, true]);
  assert.equal(fx.stored(), '1');
  assert.equal((await fx.call('GET')).body.enabled, true);
  const off = await fx.call('POST', { body: { enabled: false } });
  assert.deepEqual([off.status, off.body.enabled], [200, false]);
  assert.equal(fx.stored(), '0');
});

test('anything but a strict boolean is refused with 400 and changes nothing', async (t) => {
  const fx = await boot(t);
  await fx.call('POST', { body: { enabled: true } });
  for (const body of [{}, { enabled: 'true' }, { enabled: 1 }, { enabled: null }, [], { on: true }]) {
    const answer = await fx.call('POST', { body });
    assert.equal(answer.status, 400, JSON.stringify(body));
    assert.equal(fx.stored(), '1', JSON.stringify(body));
  }
});

test('an odd stored value reads as off', async (t) => {
  const fx = await boot(t);
  for (const value of ['', 'true', 'on', ' 1', '1 ', '2', 'yes']) {
    fx.db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(CLI_DIRECT_SEND_SETTING_KEY, value, '2026-12-01T09:00:00.000Z');
    assert.equal((await fx.call('GET')).body.enabled, false, JSON.stringify(value));
  }
});

test('a session\'s agent token, the cli token, another relay\'s request and a pair key can neither read nor switch it', async (t) => {
  const fx = await boot(t);
  const tries = [
    ['session token', { token: fx.agentToken('conv-1') }],
    ['cli token', { token: fx.cliToken() }],
    ['remote origin', { headers: { 'X-OAR-Remote-Origin': 'relay-other', 'X-OAR-Remote-Hops': '1' } }],
    ['pair key', { token: fx.peerKey }],
  ];
  for (const [who, options] of tries) {
    for (const [method, body] of [['GET', undefined], ['POST', { enabled: true }]]) {
      const answer = await fx.call(method, { ...options, body });
      assert.equal(answer.status, 403, `${who} ${method}`);
      assert.equal(answer.body.enabled, undefined, `${who} ${method} learns nothing`);
    }
  }
  assert.equal(fx.stored(), undefined, 'never switched');
});

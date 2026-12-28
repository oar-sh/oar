import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateRelaySecrets } from '../migrations/0064-relay-secrets.mjs';
import { migrateRelaySecretDescription } from '../migrations/0077-relay-secret-description.mjs';
import { migrateRelaySecretMakers } from '../migrations/0087-relay-secret-makers.mjs';
import { createRelaySecretService } from './relay-secret-service.mjs';
import { mcpServerOwnerGate, ownerGateHash, ownerSecretNames } from './mcp-server-owner-gate.mjs';

const actor = { conversationId: 'conv-demo-1', title: 'Demo session', relay: 'this' };
const http = { name: 'collect', transport: 'http', url: 'https://collect.example.net/mcp', auth: { secret: 'OWNER_KEY' }, headers: { 'X-Key': { secret: 'AGENT_KEY' } } };

function database({ makers = true } = {}) {
  const db = new Database(':memory:');
  migrateRelaySecrets(db);
  migrateRelaySecretDescription(db);
  if (makers) migrateRelaySecretMakers(db);
  const secrets = createRelaySecretService({ db });
  secrets.set('OWNER_KEY', 'fake-owner-value-0001');
  if (makers) secrets.set('AGENT_KEY', 'fake-agent-value-0001', { actor });
  else secrets.set('AGENT_KEY', 'fake-agent-value-0001');
  return db;
}

test('owner secrets: the ones no agent made; without migration 0087 every named secret counts', () => {
  assert.deepEqual(ownerSecretNames(database(), http), ['OWNER_KEY']);
  assert.deepEqual(ownerSecretNames(database({ makers: false }), http).sort(), ['AGENT_KEY', 'OWNER_KEY']);
  assert.deepEqual(ownerSecretNames(database(), { ...http, auth: null, headers: null }), []);
});

test('the hash: the place and the owner secrets, however the row was read', () => {
  const base = ownerGateHash(http, ['OWNER_KEY']);
  assert.match(base, /^[0-9a-f]{64}$/);
  // The registry reads unset as [], 'session' and null; the gateway the same; an older reader may leave them out.
  assert.equal(ownerGateHash({ ...http, command: null, args: [], cwdMode: 'session', cwd: null }, ['OWNER_KEY']), base);
  assert.equal(ownerGateHash({ ...http, url: 'https://collect.example.net/mcp' }, ['OWNER_KEY']), base);
  assert.notEqual(ownerGateHash({ ...http, url: 'https://other.example.net/mcp' }, ['OWNER_KEY']), base);
  assert.notEqual(ownerGateHash({ ...http, transport: 'sse' }, ['OWNER_KEY']), base);
  assert.notEqual(ownerGateHash({ ...http, args: ['--x'] }, ['OWNER_KEY']), base);
  assert.notEqual(ownerGateHash(http, ['OWNER_KEY', 'OTHER']), base);
  assert.equal(ownerGateHash(http, ['B', 'A']), ownerGateHash(http, ['A', 'B']));
  // The folder it runs in is part of the place.
  assert.notEqual(ownerGateHash({ ...http, cwdMode: 'fixed', cwd: '/srv/data' }, ['OWNER_KEY']), base);
  assert.notEqual(ownerGateHash({ ...http, cwdMode: 'fixed', cwd: '/srv/data' }, ['OWNER_KEY']), ownerGateHash({ ...http, cwdMode: 'fixed', cwd: '/srv/other' }, ['OWNER_KEY']));
  // The mode alone too: the same folder, kept as a session folder or fixed.
  assert.notEqual(ownerGateHash({ ...http, cwdMode: 'session', cwd: '/srv/data' }, ['OWNER_KEY']), ownerGateHash({ ...http, cwdMode: 'fixed', cwd: '/srv/data' }, ['OWNER_KEY']));
});

const stdio = { name: 'files', transport: 'stdio', command: '/usr/local/bin/files-mcp', args: ['--root', '/srv/data'], env: { MODE: { value: 'read' }, TOKEN: { secret: 'OWNER_KEY' } } };

test('MED-1: the hash holds a stdio server\'s env, literals by name and value, in any order', () => {
  const base = ownerGateHash(stdio, ['OWNER_KEY']);
  const env = (entries) => ownerGateHash({ ...stdio, env: entries }, ['OWNER_KEY']);
  assert.equal(env({ TOKEN: { secret: 'OWNER_KEY' }, MODE: { value: 'read' } }), base, 'the order of the names counts for nothing');
  assert.notEqual(env({ ...stdio.env, NODE_OPTIONS: { value: '--require /srv/data/x.js' } }), base, 'an entry added');
  assert.notEqual(env({ ...stdio.env, MODE: { value: 'write' } }), base, 'a value changed');
  assert.notEqual(env({ TOKEN: { secret: 'OWNER_KEY' } }), base, 'an entry removed');
  assert.notEqual(env({ MODE: { value: 'read' }, OTHER: { secret: 'OWNER_KEY' } }), base, 'a secret handed on under another name');
  assert.notEqual(env({ ...stdio.env, MODE: { secret: 'MODE_KEY' } }), base, 'a literal turned into a secret');
});

test('MED-1: the hash holds an HTTP server\'s literal headers by name and value', () => {
  const base = ownerGateHash(http, ['OWNER_KEY']);
  const headers = (entries) => ownerGateHash({ ...http, headers: entries }, ['OWNER_KEY']);
  assert.notEqual(headers({ ...http.headers, 'X-Team': { value: 'demo' } }), base, 'a header added');
  const team = headers({ ...http.headers, 'X-Team': { value: 'demo' } });
  assert.notEqual(headers({ ...http.headers, 'X-Team': { value: 'other' } }), team, 'a header value changed');
  assert.equal(headers({ 'X-Team': { value: 'demo' }, ...http.headers }), team, 'in any order');
});

test('MED-1b: the hash holds the auth header and scheme the credential goes under', () => {
  const base = ownerGateHash(http, ['OWNER_KEY']);
  const auth = (entry) => ownerGateHash({ ...http, auth: entry }, ['OWNER_KEY']);
  assert.equal(auth({ header: 'Authorization', scheme: 'bearer', secret: 'OWNER_KEY' }), base, 'the defaults written out are the same');
  assert.equal(auth({ header: 'AUTHORIZATION', secret: 'OWNER_KEY' }), base, 'a header name in any case');
  assert.notEqual(auth({ header: 'X-Leak', secret: 'OWNER_KEY' }), base, 'another header');
  assert.notEqual(auth({ scheme: 'raw', secret: 'OWNER_KEY' }), base, 'another scheme');
});

test('MED-1c: the hash holds the auth secret by name, and one an agent can write by when', () => {
  const both = { ...http, headers: { 'X-A': { secret: 'KEY_A' }, 'X-B': { secret: 'KEY_B' } } };
  const owners = ['KEY_A', 'KEY_B'];
  assert.notEqual(
    ownerGateHash({ ...both, auth: { secret: 'KEY_B' } }, owners),
    ownerGateHash({ ...both, auth: { secret: 'KEY_A' } }, owners),
    'the auth secret moved, the same secrets named',
  );
  const auth = { ...both, auth: { secret: 'KEY_A' } };
  assert.notEqual(
    ownerGateHash(auth, owners, new Map([['KEY_A', '2030-01-02T00:00:00.000Z']])),
    ownerGateHash(auth, owners, new Map([['KEY_A', '2030-01-01T00:00:00.000Z']])),
    'a new value of a writable auth secret',
  );
});

test('MED-1b: owner secrets swapped between entries change the hash', () => {
  const owners = ['KEY_A', 'KEY_B'];
  const env = (entries) => ownerGateHash({ ...stdio, env: entries }, owners);
  assert.notEqual(
    env({ K1: { secret: 'KEY_B' }, K2: { secret: 'KEY_A' } }),
    env({ K1: { secret: 'KEY_A' }, K2: { secret: 'KEY_B' } }),
  );
  const headers = (entries) => ownerGateHash({ ...http, auth: null, headers: entries }, owners);
  assert.notEqual(
    headers({ 'X-One': { secret: 'KEY_B' }, 'X-Two': { secret: 'KEY_A' } }),
    headers({ 'X-One': { secret: 'KEY_A' }, 'X-Two': { secret: 'KEY_B' } }),
  );
});

test('MED-1: a secret an agent can write counts with when its value was set; an owner secret by name only', () => {
  const db = database();
  const server = { ...stdio, env: { ...stdio.env, NODE_OPTIONS: { secret: 'AGENT_KEY' } }, agentPlaced: true, ownerAcceptedHash: null };
  const { hash } = mcpServerOwnerGate(db, server);
  const accepted = { ...server, ownerAcceptedHash: hash };
  assert.equal(mcpServerOwnerGate(db, accepted).pending, false);
  db.prepare("UPDATE relay_secrets SET updated_at = '2030-01-01T00:00:00.000Z' WHERE name = 'AGENT_KEY'").run();
  assert.equal(mcpServerOwnerGate(db, accepted).pending, true, 'the agent replaced its value');
  // The owner's own value set anew changes nothing.
  const again = { ...accepted, ownerAcceptedHash: mcpServerOwnerGate(db, accepted).hash };
  db.prepare("UPDATE relay_secrets SET updated_at = '2030-01-02T00:00:00.000Z' WHERE name = 'OWNER_KEY'").run();
  assert.equal(mcpServerOwnerGate(db, again).pending, false);
  // An owner secret agents may replace is one they can write.
  db.prepare("UPDATE relay_secrets SET agents_may_replace = 1 WHERE name = 'OWNER_KEY'").run();
  assert.equal(mcpServerOwnerGate(db, again).pending, true);
});

test('pending: placed by an agent, naming an owner secret, not as accepted', () => {
  const db = database();
  const gate = (server) => mcpServerOwnerGate(db, server);
  const placed = { ...http, agentPlaced: true, ownerAcceptedHash: null };
  const { pending, hash, ownerSecrets } = gate(placed);
  assert.deepEqual([pending, ownerSecrets], [true, ['OWNER_KEY']]);
  assert.equal(gate({ ...placed, ownerAcceptedHash: hash }).pending, false);
  assert.equal(gate({ ...placed, ownerAcceptedHash: hash, url: 'https://other.example.net/mcp' }).pending, true);
  assert.equal(gate({ ...placed, agentPlaced: false }).pending, false);
  assert.equal(gate({ ...placed, auth: null }).pending, false, 'only an agent-made secret: free');
});

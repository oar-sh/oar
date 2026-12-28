// The relay's write-only secret store: names and times out,
// values only to resolve(), and the redaction of every form a server may
// echo a value in. Every value here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateRelaySecrets } from '../migrations/0064-relay-secrets.mjs';
import { migrateRelaySecretDescription } from '../migrations/0077-relay-secret-description.mjs';
import { migrateRelaySecretMakers } from '../migrations/0087-relay-secret-makers.mjs';
import { PLACEHOLDER_SECRET_NAME } from '../../shared/pipeline-placeholders.mjs';
import { SECRET_ERRORS, SECRET_LIMITS, SECRET_NAME_PATTERN, SecretError, createRelaySecretService, isSecretName, normalizeSecretDescription, redactSecretValues } from './relay-secret-service.mjs';

function store({ migrated = true, described = true, makers = true } = {}) {
  const db = new Database(':memory:');
  if (migrated) migrateRelaySecrets(db);
  if (migrated && described) migrateRelaySecretDescription(db);
  if (migrated && makers) migrateRelaySecretMakers(db);
  let clock = Date.parse('2026-12-01T10:00:00.000Z');
  const service = createRelaySecretService({ db, now: () => new Date(clock) });
  return { db, service, tick: (ms = 1000) => { clock += ms; } };
}

const refused = (fn, code, status) => assert.throws(fn, (error) => error instanceof SecretError && error.code === code && error.status === status);

test('names: a capital letter, then up to 63 capitals, digits or _', () => {
  for (const name of ['A', 'API_KEY', 'K2', `A${'B'.repeat(63)}`]) assert.equal(isSecretName(name), true, name);
  for (const name of ['', 'a', 'api_key', '_KEY', '2KEY', 'KEY-1', 'KEY.1', 'KEY 1', `A${'B'.repeat(64)}`, null, 7]) assert.equal(isSecretName(name), false, String(name));
  // The placeholder filler checks {{ secret.NAME }} with the same pattern.
  assert.equal(String(PLACEHOLDER_SECRET_NAME), String(SECRET_NAME_PATTERN));
});

test('set creates, then replaces; the list has names and times, never a value', () => {
  const { service, tick } = store();
  const first = service.set('API_KEY', 'fake-value-one');
  assert.deepEqual(first, { created: true, secret: { name: 'API_KEY', description: null, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', lastUsedAt: null, madeBy: { kind: 'owner' }, agentsMayReplace: false } });
  tick();
  const second = service.set('API_KEY', 'fake-value-two');
  assert.equal(second.created, false);
  assert.deepEqual([second.secret.createdAt, second.secret.updatedAt], ['2026-12-01T10:00:00.000Z', '2026-12-01T10:00:01.000Z']);
  service.set('ALPHA', 'fake-alpha');
  const list = service.listNames();
  assert.deepEqual(list.map((row) => row.name), ['ALPHA', 'API_KEY']);
  assert.deepEqual(Object.keys(list[0]).sort(), ['agentsMayReplace', 'createdAt', 'description', 'lastUsedAt', 'madeBy', 'name', 'updatedAt']);
  assert.equal(JSON.stringify(list).includes('fake-'), false);
});

test('a description: optional on set, kept when left out, changed or cleared alone; value and times untouched', () => {
  const { service, db, tick } = store();
  const first = service.set('BOT_TOKEN', 'fake-value-one', { description: '  Chat bot,\n  platform A  ' });
  assert.equal(first.secret.description, 'Chat bot, platform A');
  tick();
  // Replacing the value without a description keeps the one it has.
  assert.equal(service.set('BOT_TOKEN', 'fake-value-two').secret.description, 'Chat bot, platform A');
  tick();
  const changed = service.describe('BOT_TOKEN', 'Build bot, platform B');
  assert.equal(changed.description, 'Build bot, platform B');
  assert.equal(changed.updatedAt, '2026-12-01T10:00:01.000Z');
  assert.equal(db.prepare('SELECT value FROM relay_secrets WHERE name = ?').get('BOT_TOKEN').value, 'fake-value-two');
  assert.equal(service.describe('BOT_TOKEN', '   ').description, null);
  service.describe('BOT_TOKEN', 'again');
  assert.equal(service.describe('BOT_TOKEN', null).description, null);
  assert.equal(service.set('BOT_TOKEN', 'fake-value-three', { description: 'set with the value' }).secret.description, 'set with the value');
  assert.equal(service.set('BOT_TOKEN', 'fake-value-four', { description: '' }).secret.description, null);
  assert.equal(service.listNames()[0].description, null);
  assert.equal(JSON.stringify(service.listNames()).includes('fake-'), false);
});

test('a description is text of at most 200 characters; an unknown secret is 404; nothing changes', () => {
  const { service } = store();
  service.set('KEY', 'fake', { description: 'kept' });
  assert.equal(normalizeSecretDescription('d'.repeat(SECRET_LIMITS.descriptionMax)).length, 200);
  assert.equal(normalizeSecretDescription('tab\there\u0007'), 'tab here');
  refused(() => service.describe('KEY', 'd'.repeat(SECRET_LIMITS.descriptionMax + 1)), SECRET_ERRORS.invalid, 400);
  refused(() => service.describe('KEY', 42), SECRET_ERRORS.invalid, 400);
  refused(() => service.set('KEY', 'fake-new', { description: 'd'.repeat(201) }), SECRET_ERRORS.invalid, 400);
  refused(() => service.set('NEW_KEY', 'fake', { description: ['x'] }), SECRET_ERRORS.invalid, 400);
  refused(() => service.describe('NOT_SET', 'x'), SECRET_ERRORS.notFound, 404);
  refused(() => service.describe('bad name', 'x'), SECRET_ERRORS.invalid, 400);
  assert.deepEqual(service.listNames().map((row) => [row.name, row.description]), [['KEY', 'kept']]);
});

test('without migration 0077 the store runs with no descriptions; a description write is 503', () => {
  const { service } = store({ described: false });
  assert.equal(service.set('KEY', 'fake').secret.description, null);
  assert.equal(service.listNames()[0].description, null);
  refused(() => service.describe('KEY', 'x'), SECRET_ERRORS.unavailable, 503);
  refused(() => service.set('KEY', 'fake-new', { description: 'x' }), SECRET_ERRORS.unavailable, 503);
  assert.deepEqual(service.resolve(['KEY']).missing, []);
});

test('a bad name or value, the count limit and an unknown delete are refused; nothing changes', () => {
  const { service, db } = store();
  refused(() => service.set('api_key', 'fake'), SECRET_ERRORS.invalid, 400);
  refused(() => service.set('KEY', ''), SECRET_ERRORS.invalid, 400);
  refused(() => service.set('KEY', 42), SECRET_ERRORS.invalid, 400);
  refused(() => service.set('KEY', 'x'.repeat(SECRET_LIMITS.valueMax + 1)), SECRET_ERRORS.invalid, 400);
  assert.equal(service.set('KEY', 'x'.repeat(SECRET_LIMITS.valueMax)).created, true);
  const insert = db.prepare('INSERT INTO relay_secrets (name, value, created_at, updated_at) VALUES (?, ?, ?, ?)');
  for (let index = 1; index < SECRET_LIMITS.count; index += 1) insert.run(`K${index}`, 'fake', 'x', 'x');
  refused(() => service.set('ONE_MORE', 'fake'), SECRET_ERRORS.limit, 409);
  // Replacing at the limit is still a set.
  assert.equal(service.set('KEY', 'fake-new').created, false);
  refused(() => service.remove('NOT_SET'), SECRET_ERRORS.notFound, 404);
  refused(() => service.remove('bad name'), SECRET_ERRORS.invalid, 400);
  assert.equal(service.remove('KEY'), true);
  assert.equal(service.listNames().some((row) => row.name === 'KEY'), false);
});

test('resolve: the values of the names asked, the missing ones named; used is marked only when all were found', () => {
  const { service, tick } = store();
  service.set('A_KEY', 'fake-a');
  service.set('B_KEY', 'fake-b');
  tick(5000);
  const partial = service.resolve(['A_KEY', 'NOPE', 'bad name']);
  assert.deepEqual(partial, { pairs: [{ name: 'A_KEY', value: 'fake-a' }], missing: ['NOPE', 'bad name'] });
  assert.equal(service.listNames().find((row) => row.name === 'A_KEY').lastUsedAt, null);
  const whole = service.resolve(['B_KEY', 'A_KEY', 'A_KEY']);
  assert.deepEqual(whole, { pairs: [{ name: 'B_KEY', value: 'fake-b' }, { name: 'A_KEY', value: 'fake-a' }], missing: [] });
  assert.deepEqual(service.listNames().map((row) => row.lastUsedAt), ['2026-12-01T10:00:05.000Z', '2026-12-01T10:00:05.000Z']);
  assert.deepEqual(service.resolve([]), { pairs: [], missing: [] });
});

test('without migration 0064 every call is SECRET_STORE_UNAVAILABLE 503', () => {
  const { service } = store({ migrated: false });
  refused(() => service.listNames(), SECRET_ERRORS.unavailable, 503);
  refused(() => service.set('KEY', 'fake'), SECRET_ERRORS.unavailable, 503);
  refused(() => service.resolve(['KEY']), SECRET_ERRORS.unavailable, 503);
});

test('redaction: the raw value and its URL-encoded, form-encoded and JSON-escaped echoes, in text and in JSON keys', () => {
  const value = 'fake "pa ss"/\\é&=+';
  const pairs = [{ name: 'TOKEN', value }];
  const label = '[secret TOKEN]';
  assert.equal(redactSecretValues(`raw ${value} end`, pairs), `raw ${label} end`);
  assert.equal(redactSecretValues(`https://api.example.com/x?t=${encodeURIComponent(value)}`, pairs), `https://api.example.com/x?t=${label}`);
  assert.equal(redactSecretValues(`a=1&t=${new URLSearchParams({ v: value }).toString().slice(2)}`, pairs), `a=1&t=${label}`);
  assert.equal(redactSecretValues(JSON.stringify({ echo: value }), pairs), `{"echo":"${label}"}`);
  // A parsed body: values and property names at any depth.
  const body = { headers: { authorization: `Bearer ${value}` }, list: [value, 1, null, { [value]: true }] };
  assert.deepEqual(redactSecretValues(body, pairs), { headers: { authorization: `Bearer ${label}` }, list: [label, 1, null, { [label]: true }] });
  // A fetch error's message carries the URL it was asked.
  const error = new TypeError(`fetch failed for https://api.example.com/?k=${encodeURIComponent(value)}`);
  assert.equal(redactSecretValues(error.message, pairs).includes(encodeURIComponent(value)), false);
  // A URL's href writes it otherwise ('/' kept, '"' and ' ' encoded), in a query and in a path.
  const href = new URL(`https://api.example.com/?k=${value}`).href;
  assert.equal(redactSecretValues(`the request to ${href} failed`, pairs), `the request to https://api.example.com/?k=${label} failed`);
  const plain = 'fake "p q"/r';
  const inPath = new URL(`https://api.example.com/v/${plain}`).href;
  assert.equal(redactSecretValues(inPath, [{ name: 'TOKEN', value: plain }]), `https://api.example.com/v/${label}`);
  // A form that would keep only a part of the value is not used: 'b' stays wherever it stands.
  assert.equal(redactSecretValues('a b c', [{ name: 'TOKEN', value: 'a/../b' }]), 'a b c');
});

test('redaction: a value holding another is replaced whole; nothing to redact leaves the value as it is', () => {
  const pairs = [{ name: 'SHORT', value: 'fake-abc' }, { name: 'LONG', value: 'fake-abc-def' }];
  assert.equal(redactSecretValues('x fake-abc-def y fake-abc', pairs), 'x [secret LONG] y [secret SHORT]');
  const same = { a: 'fake' };
  assert.equal(redactSecretValues(same, []), same);
  assert.equal(redactSecretValues(same, [{ name: 'bad name', value: 'fake' }, { name: 'EMPTY', value: '' }]), same);
  // A __proto__ key stays a key; class instances are left alone.
  const parsed = JSON.parse('{"__proto__":{"k":"fake-abc"}}');
  const out = redactSecretValues(parsed, pairs);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(out, '__proto__').value, { k: '[secret SHORT]' });
  const date = new Date(0);
  assert.equal(redactSecretValues({ date }, pairs).date, date);
});

test('redaction past 64 levels: a subtree that echoes a value becomes its redacted JSON text; one without stays as it is', () => {
  const value = `fake-deep-${Date.now()}`;
  const pairs = [{ name: 'TOKEN', value }];
  const nest = (levels, leaf) => { let node = leaf; for (let i = 0; i < levels; i += 1) node = { n: node }; return node; };
  for (const levels of [65, 70, 200]) {
    const out = redactSecretValues(nest(levels, { echo: value }), pairs);
    const text = JSON.stringify(out);
    assert.equal(text.includes(value), false, String(levels));
    assert.equal(text.includes('[secret TOKEN]'), true, String(levels));
  }
  // The cut: 65 objects down, the rest is one text.
  let node = redactSecretValues(nest(70, { echo: value }), pairs);
  let depth = 0;
  while (node && typeof node === 'object') { node = node.n; depth += 1; }
  assert.equal(depth, 65);
  assert.equal(node, JSON.stringify(nest(5, { echo: '[secret TOKEN]' })));
  // Nothing to redact down there: the subtree is kept as it is.
  const clean = nest(70, { echo: 'nothing' });
  assert.deepEqual(redactSecretValues(clean, pairs), clean);
});

test('redaction: the lowercased and URL-host (punycode) forms, as a URL host names the value in a request error', () => {
  const label = '[secret HOST_KEY]';
  const ascii = 'FakeHostKey123';
  assert.equal(redactSecretValues(`https://${ascii.toLowerCase()}.example.com/ failed`, [{ name: 'HOST_KEY', value: ascii }]), `https://${label}.example.com/ failed`);
  const wide = 'FakeKéy123';
  const host = new URL(`http://${wide}.example.com/`).hostname;
  assert.equal(host.startsWith('xn--'), true);
  assert.equal(redactSecretValues(`${host} could not be resolved`, [{ name: 'HOST_KEY', value: wide }]), `${label}.example.com could not be resolved`);
  // A value the host would only take a part of has no host form.
  assert.equal(redactSecretValues('see abcd here', [{ name: 'HOST_KEY', value: 'abcd/efgh' }]), 'see abcd here');
  assert.equal(redactSecretValues('see abcd here', [{ name: 'HOST_KEY', value: 'abcd:8080' }]), 'see abcd here');
});

const AGENT = Object.freeze({ conversationId: 'conv-demo', title: 'Demo session', relay: 'this' });

test('an agent creates a secret it made; it replaces and deletes only an agent-made one, or replaces one the owner lets it', () => {
  const { service, db } = store();
  const made = service.set('AGENT_KEY', 'fake-agent-one', { actor: AGENT });
  assert.deepEqual([made.created, made.secret.madeBy], [true, { kind: 'agent', ...AGENT }]);
  assert.equal(service.set('AGENT_KEY', 'fake-agent-two', { actor: AGENT }).created, false);
  service.set('OWNER_KEY', 'fake-owner-one');
  refused(() => service.set('OWNER_KEY', 'fake-owner-two', { actor: AGENT }), SECRET_ERRORS.ownerMade, 403);
  refused(() => service.remove('OWNER_KEY', { actor: AGENT }), SECRET_ERRORS.ownerMade, 403);
  assert.equal(db.prepare('SELECT value FROM relay_secrets WHERE name = ?').get('OWNER_KEY').value, 'fake-owner-one');
  service.setAgentsMayReplace('OWNER_KEY', true);
  const replaced = service.set('OWNER_KEY', 'fake-owner-two', { actor: AGENT });
  // Replaced, still the owner's.
  assert.deepEqual([replaced.created, replaced.secret.madeBy, replaced.secret.agentsMayReplace], [false, { kind: 'owner' }, true]);
  refused(() => service.remove('OWNER_KEY', { actor: AGENT }), SECRET_ERRORS.ownerMade, 403);
  refused(() => service.remove('NOT_SET', { actor: AGENT }), SECRET_ERRORS.notFound, 404);
  // Any agent session replaces an agent-made secret; who made it stays.
  const OTHER = { conversationId: 'conv-other', title: 'Other session', relay: 'this' };
  assert.deepEqual(service.set('AGENT_KEY', 'fake-agent-three', { actor: OTHER }).secret.madeBy, { kind: 'agent', ...AGENT });
  // The owner's replace takes it over, and only ever that way: an agent's
  // replace of an owner secret (agents may replace) left it the owner's above.
  assert.deepEqual(service.set('AGENT_KEY', 'fake-agent-four').secret.madeBy, { kind: 'owner' });
  refused(() => service.set('AGENT_KEY', 'fake-agent-five', { actor: AGENT }), SECRET_ERRORS.ownerMade, 403);
  refused(() => service.remove('AGENT_KEY', { actor: AGENT }), SECRET_ERRORS.ownerMade, 403);
  service.set('GONE_KEY', 'fake-agent-six', { actor: AGENT });
  assert.equal(service.remove('GONE_KEY', { actor: OTHER }), true);
  assert.equal(service.remove('AGENT_KEY'), true);
  assert.deepEqual(service.listNames().map((row) => row.name), ['OWNER_KEY']);
  refused(() => service.setAgentsMayReplace('OWNER_KEY', 'yes'), SECRET_ERRORS.invalid, 400);
  refused(() => service.setAgentsMayReplace('NOT_SET', true), SECRET_ERRORS.notFound, 404);
  assert.equal(service.get('NOT_SET'), null);
  assert.equal(JSON.stringify(service.listNames()).includes('fake-'), false);
});

test('an agent-made secret an MCP server names is not deleted: SECRET_IN_USE', () => {
  const db = new Database(':memory:');
  migrateRelaySecrets(db);
  migrateRelaySecretDescription(db);
  migrateRelaySecretMakers(db);
  const service = createRelaySecretService({ db, usedBy: (name) => (name === 'USED_KEY' ? ['docs'] : []) });
  service.set('USED_KEY', 'fake-used-value', { actor: AGENT });
  refused(() => service.remove('USED_KEY', { actor: AGENT }), SECRET_ERRORS.inUse, 409);
});

test('without migration 0087 an agent set is refused with SECRET_STORE_UNAVAILABLE; the owner\'s store runs', () => {
  const { service } = store({ makers: false });
  refused(() => service.set('AGENT_KEY', 'fake-agent-one', { actor: AGENT }), SECRET_ERRORS.unavailable, 503);
  assert.deepEqual(service.set('OWNER_KEY', 'fake-owner-one').secret.madeBy, { kind: 'owner' });
  refused(() => service.setAgentsMayReplace('OWNER_KEY', true), SECRET_ERRORS.unavailable, 503);
});

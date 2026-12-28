// The values the worker post scrub gets from the MCP servers: those of the
// secrets a server names, enabled servers first, all of them; nothing without the
// tables. Values are fake and made here.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateRelaySecrets } from '../migrations/0064-relay-secrets.mjs';
import { migrateRelaySecretDescription } from '../migrations/0077-relay-secret-description.mjs';
import { migrateMcpServers } from '../migrations/0082-mcp-servers.mjs';
import { migrateRelaySecretMakers } from '../migrations/0087-relay-secret-makers.mjs';
import { createMcpServerRegistry } from './mcp-server-registry.mjs';
import { createRelaySecretService } from './relay-secret-service.mjs';
import { DEEPSEEK_API_KEY_SETTING_KEY } from './deepseek-settings-service.mjs';
import { mcpReferencedSecretValues } from './mcp-server-secret-refs.mjs';
import { createWorkerPostRedaction, MAX_REMEMBERED_SECRETS, REDACTED_SECRET_TEXT } from './worker-secret-redaction.mjs';

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY)`);
  migrateRelaySecrets(db);
  migrateRelaySecretDescription(db);
  migrateRelaySecretMakers(db);
  migrateMcpServers(db);
  return { db, secrets: createRelaySecretService({ db }), registry: createMcpServerRegistry({ db }) };
}

const server = (name, extra = {}) => ({ name, transport: 'http', url: `https://${name}.example.com/mcp`, ...extra });

test('the values of named secrets only, enabled servers first, with no cap', () => {
  const { db, secrets, registry } = fixture();
  secrets.set('UNUSED_TOKEN', 'fake-unused-value-0000');
  secrets.set('OFF_TOKEN', 'fake-off-value-0001');
  secrets.set('ON_TOKEN', 'fake-on-value-0002');
  secrets.set('ON_HEADER', 'fake-header-value-0003');
  registry.create(server('aaa', { auth: { secret: 'OFF_TOKEN' } }));
  registry.create(server('zzz', { auth: { secret: 'ON_TOKEN' }, headers: { 'X-Api-Key': { secret: 'ON_HEADER' } } }));
  // Switched on as after an accept (the registry wants accepted tools first).
  db.prepare(`UPDATE mcp_servers SET enabled = 1 WHERE name = 'zzz'`).run();
  // Within a server its names come sorted (ON_HEADER before ON_TOKEN).
  assert.deepEqual(mcpReferencedSecretValues(db), ['fake-header-value-0003', 'fake-on-value-0002', 'fake-off-value-0001']);
  for (let i = 0; i < MAX_REMEMBERED_SECRETS + 4; i += 1) {
    secrets.set(`MORE_${i}`, `fake-more-value-${String(i).padStart(4, '0')}`);
    registry.create(server(`more${i}`, { auth: { secret: `MORE_${i}` } }));
  }
  assert.equal(mcpReferencedSecretValues(db).length, MAX_REMEMBERED_SECRETS + 7);
  assert.equal(mcpReferencedSecretValues(db)[0], 'fake-header-value-0003');
});

test('nothing without the tables or a database', () => {
  assert.deepEqual(mcpReferencedSecretValues(null), []);
  assert.deepEqual(mcpReferencedSecretValues(new Database(':memory:')), []);
});

test('the worker post scrub redacts an upstream credential a session posts', () => {
  const { db, secrets, registry } = fixture();
  const value = 'fake-upstream-credential-0042';
  secrets.set('DOCS_TOKEN', value);
  registry.create(server('docs', { auth: { secret: 'DOCS_TOKEN' } }));
  const redaction = createWorkerPostRedaction({ readSetting: () => '', readOtherKeys: () => mcpReferencedSecretValues(db), log: () => {} });
  const req = { method: 'POST', path: '/api/conversations/c1/messages', headers: { 'x-relay-session-id': 's1' }, body: { text: `the key is ${value}` } };
  redaction(req, {}, () => {});
  assert.equal(req.body.text, `the key is ${REDACTED_SECRET_TEXT}`);
});

test('more upstream credentials than the scrub remembers are all redacted, with a provider key', () => {
  const { db, secrets, registry } = fixture();
  const values = [];
  for (let i = 0; i < MAX_REMEMBERED_SECRETS + 4; i += 1) {
    const value = `fake-upstream-credential-${String(i).padStart(4, '0')}`;
    values.push(value);
    secrets.set(`UP_${i}`, value);
    registry.create(server(`up${i}`, { auth: { secret: `UP_${i}` } }));
    // Switched on as a server whose tools are accepted is (create refuses enabled).
    if (i % 2 === 0) db.prepare('UPDATE mcp_servers SET enabled = 1 WHERE name = ?').run(`up${i}`);
  }
  const providerKey = 'fake-provider-key-00009999';
  const redaction = createWorkerPostRedaction({ readSetting: (key) => (key === DEEPSEEK_API_KEY_SETTING_KEY ? providerKey : ''), readOtherKeys: () => mcpReferencedSecretValues(db), log: () => {} });
  const req = { method: 'POST', path: '/api/conversations/c1/messages', headers: { 'x-relay-session-id': 's1' }, body: { text: [providerKey, ...values].join(' ') } };
  redaction(req, {}, () => {});
  assert.equal(req.body.text, Array(values.length + 1).fill(REDACTED_SECRET_TEXT).join(' '));
});

const AGENT = Object.freeze({ conversationId: 'conv-demo', title: 'Demo session', relay: 'this' });

test('a value an agent stores is scrubbed from the next worker post, named by a server or not; so is one agents may replace', () => {
  const { db, secrets } = fixture();
  const redaction = createWorkerPostRedaction({ readSetting: () => '', readOtherKeys: () => mcpReferencedSecretValues(db), log: () => {} });
  const post = (text) => {
    const req = { method: 'POST', path: '/api/conversations/c1/messages', headers: { 'x-relay-session-id': 's1' }, body: { text } };
    redaction(req, {}, () => {});
    return req.body.text;
  };
  const value = 'fake-agent-stored-value-0077';
  secrets.set('AGENT_TOKEN', value, { actor: AGENT });
  assert.equal(post(`echo ${value}`), `echo ${REDACTED_SECRET_TEXT}`);
  secrets.set('OWNER_TOKEN', 'fake-owner-value-00000088');
  assert.equal(post('fake-owner-value-00000088'), 'fake-owner-value-00000088');
  secrets.setAgentsMayReplace('OWNER_TOKEN', true);
  assert.equal(post('fake-owner-value-00000088'), REDACTED_SECRET_TEXT);
  assert.deepEqual(mcpReferencedSecretValues(db), [value, 'fake-owner-value-00000088']);
});

test('the scrub remembers 32 keys', () => {
  assert.equal(MAX_REMEMBERED_SECRETS, 32);
});

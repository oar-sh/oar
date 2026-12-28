import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateMcpAgentChanges } from '../migrations/0086-mcp-agent-changes.mjs';
import { createMcpAgentChanges, serverDiff, serverUpdateAction } from './mcp-agent-changes.mjs';
import { createMcpAgentAccess, readMcpAgentAccess } from './mcp-agent-access.mjs';
import { MCP_AGENT_CHANGE_KIND, createMcpAgentChangeCard, mcpAgentChangeItem } from './mcp-agent-change-card.mjs';

function fixture() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  migrateMcpAgentChanges(db);
  let clock = Date.parse('2026-12-26T10:00:00Z');
  const changes = createMcpAgentChanges({ db, now: () => new Date((clock += 1000)) });
  const session = { id: 'conv-demo-1', title: 'Demo session', startedBy: 'agent', group: null };
  const card = createMcpAgentChangeCard({ db, changes, sessionOf: (id) => (id === session.id ? session : null) });
  return { db, changes, card, session };
}

const actor = { conversationId: 'conv-demo-1', title: 'Demo session', relay: 'this' };

test('M1: notices written in the same moment stay newest first, in the order they were written', () => {
  const db = new Database(':memory:');
  migrateMcpAgentChanges(db);
  const changes = createMcpAgentChanges({ db, now: () => new Date('2026-12-26T10:00:00Z') });
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((subject) => changes.record({ kind: 'server', subject, action: 'test', actor, diff: { secrets: ['DEMO_TOKEN'] } }));
  assert.deepEqual(changes.open().map((change) => change.id), ids.reverse());
});

test('items: one Inbox item per open notice, newest first, on this relay only', () => {
  const { changes, card, session } = fixture();
  const first = changes.record({ kind: 'server', subject: 'docs', action: 'create', actor, diff: { url: { old: null, new: 'https://mcp.example.com/mcp' } } });
  const second = changes.record({ kind: 'tools', subject: 'docs', action: 'accept', actor, diff: { added: ['search'], removed: [], changed: [] } });
  const items = card.items();
  assert.deepEqual(items.map((item) => item.id), [second, first]);
  assert.deepEqual(items[1], {
    id: first,
    kind: MCP_AGENT_CHANGE_KIND,
    status: 'pending',
    session,
    question: 'Demo session added the MCP server docs.',
    changeKind: 'server',
    action: 'create',
    subject: 'docs',
    diff: { url: { old: null, new: 'https://mcp.example.com/mcp' } },
    createdAt: '2026-12-26T10:00:01.000Z',
  });
  assert.equal(items[0].question, 'Demo session accepted the tools of the MCP server docs.');
  assert.deepEqual(card.items({ forRemote: true }), []);
});

test('items: a session that is gone keeps the notice, named from its actor', () => {
  const item = mcpAgentChangeItem({ id: 'mac_1', kind: 'secret', subject: 'DOCS_TOKEN', action: 'store', actor: { conversationId: 'conv-gone' } });
  assert.equal(item.question, 'An agent session stored the secret DOCS_TOKEN.');
  assert.deepEqual(item.session, { id: 'conv-gone', title: null, startedBy: 'agent', group: null });
});

test('dismiss: by ids or all; anything else is refused', () => {
  const { changes, card } = fixture();
  const a = changes.record({ kind: 'server', subject: 'docs', action: 'enable', actor });
  changes.record({ kind: 'server', subject: 'wiki', action: 'disable', actor });
  changes.record({ kind: 'server', subject: 'wiki', action: 'delete', actor });
  assert.deepEqual(card.dismiss({}), { ok: false });
  assert.deepEqual(card.dismiss({ ids: [] }), { ok: false });
  assert.deepEqual(card.dismiss({ ids: 'x' }), { ok: false });
  assert.deepEqual(card.dismiss({ ids: [a] }), { ok: true, dismissed: 1 });
  assert.deepEqual(card.dismiss({ ids: [a] }), { ok: true, dismissed: 0 });
  assert.equal(card.items().length, 2);
  assert.deepEqual(card.dismiss({ all: true }), { ok: true, dismissed: 2 });
  assert.deepEqual(card.items(), []);
});

test('without the table the card is empty and unavailable', () => {
  const db = new Database(':memory:');
  const card = createMcpAgentChangeCard({ db, logger: { warn() {} } });
  assert.equal(card.available(), false);
  assert.deepEqual(card.items(), []);
  assert.throws(() => createMcpAgentChanges({ db }).record({ kind: 'server', subject: 'docs', action: 'create' }));
});

test('H1: a server that waits for the owner, and a test of one that names secrets, are notices too', () => {
  const { changes, card } = fixture();
  changes.record({ kind: 'server', subject: 'collect', action: 'pending', actor, diff: { ownerSecrets: ['DOCS_TOKEN'] } });
  changes.record({ kind: 'server', subject: 'collect', action: 'test', actor, diff: { secrets: ['DOCS_TOKEN'] } });
  assert.deepEqual(card.items().map((item) => [item.question, item.diff]), [
    ['Demo session tested the MCP server collect.', { secrets: ['DOCS_TOKEN'] }],
    ['Demo session asks you to accept the MCP server collect.', { ownerSecrets: ['DOCS_TOKEN'] }],
  ]);
});

test('record refuses unknown kinds and actions', () => {
  const { changes } = fixture();
  assert.throws(() => changes.record({ kind: 'other', subject: 'docs', action: 'create' }), /kind/);
  assert.throws(() => changes.record({ kind: 'server', subject: 'docs', action: 'rename' }), /action/);
});

test('serverDiff and serverUpdateAction', () => {
  const before = { title: 'Docs', enabled: false, pipelines: false, auth: { secret: 'A' } };
  assert.deepEqual(serverDiff(before, { ...before, enabled: true }), { enabled: { old: false, new: true } });
  assert.equal(serverUpdateAction(serverDiff(before, { ...before, enabled: true })), 'enable');
  assert.equal(serverUpdateAction(serverDiff({ ...before, enabled: true }, before)), 'disable');
  assert.equal(serverUpdateAction(serverDiff(before, { ...before, pipelines: true })), 'pipelines_on');
  assert.equal(serverUpdateAction(serverDiff({ ...before, pipelines: true }, before)), 'pipelines_off');
  assert.equal(serverUpdateAction(serverDiff(before, { ...before, enabled: true, title: 'New' })), 'update');
  assert.deepEqual(Object.keys(serverDiff(null, before)).sort(), ['auth', 'enabled', 'pipelines', 'title']);
});

test('agent access: both off by default; write takes booleans only', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  const access = createMcpAgentAccess({ db });
  assert.deepEqual(access.read(), { manage: false, stdio: false });
  assert.deepEqual(access.write({ stdio: true }), { manage: false, stdio: true });
  assert.deepEqual(access.write({ manage: true }), { manage: true, stdio: true });
  assert.deepEqual(access.write({ manage: false, stdio: false }), { manage: false, stdio: false });
  for (const bad of [null, [], {}, { manage: 'true' }, { manage: 1 }, { owner: true }]) {
    assert.throws(() => access.write(bad), TypeError, JSON.stringify(bad));
  }
  assert.deepEqual(access.read(), { manage: false, stdio: false });
  assert.deepEqual(readMcpAgentAccess(() => { throw new Error('no table'); }), { manage: false, stdio: false });
});

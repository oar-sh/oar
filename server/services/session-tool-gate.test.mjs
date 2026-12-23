import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionToolGate } from './session-tool-gate.mjs';
import { tagPrincipal } from './relay-principal.mjs';

function relayDb() {
  const db = new Database(':memory:');
  applySchema(db);
  return db;
}

function addConversation(db, id, toolsJson, sdkSessionId = null) {
  const now = new Date().toISOString();
  db.prepare('INSERT INTO conversations (id, title, sdk_session_id, tools_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, id, sdkSessionId, toolsJson, now, now);
}

const setTools = (db, id, toolsJson) => db.prepare('UPDATE conversations SET tools_json = ? WHERE id = ?').run(toolsJson, id);
const as = (principal) => tagPrincipal({}, principal);
const sessionToken = (conversationId) => as({ kind: 'agent', agentKind: 's', conversationId });

test('a session\'s agent token is refused a tool its map has off, with the tool named', () => {
  const db = relayDb();
  addConversation(db, 'c-off', JSON.stringify({ relay_tool: false, preview: false }));
  const gate = createSessionToolGate(db);

  const relayTool = gate(sessionToken('c-off'), 'relay_tool');
  assert.equal(relayTool.status, 403);
  assert.equal(relayTool.body.code, 'TOOL_DISABLED');
  assert.equal(relayTool.body.tool, 'relay_tool');
  assert.match(relayTool.body.error, /relay_tool is switched off for this session/);
  assert.match(relayTool.body.error, /owner can turn it on in the session settings/);

  const preview = gate(sessionToken('c-off'), 'preview');
  assert.equal(preview.body.code, 'TOOL_DISABLED');
  assert.match(preview.body.error, /preview tool is switched off/);
});

test('each tool is its own switch; on, unset and a session from before the selection pass', () => {
  const db = relayDb();
  addConversation(db, 'c-preview-off', JSON.stringify({ relay_tool: true, preview: false }));
  addConversation(db, 'c-legacy', '');
  addConversation(db, 'c-empty', '{}');
  addConversation(db, 'c-other-keys', JSON.stringify({ 'builtin.shell': false }));
  const gate = createSessionToolGate(db);

  assert.equal(gate(sessionToken('c-preview-off'), 'relay_tool'), null);
  assert.equal(gate(sessionToken('c-preview-off'), 'preview').body.code, 'TOOL_DISABLED');
  for (const id of ['c-legacy', 'c-empty', 'c-other-keys', 'c-missing']) {
    assert.equal(gate(sessionToken(id), 'relay_tool'), null, `${id}: relay_tool`);
    assert.equal(gate(sessionToken(id), 'preview'), null, `${id}: preview`);
  }
});

test('only a session\'s agent token is checked: the person, the cli token, a step token and a paired relay pass', () => {
  const db = relayDb();
  addConversation(db, 'c-off', JSON.stringify({ relay_tool: false, preview: false }));
  const gate = createSessionToolGate(db);
  for (const principal of [
    { kind: 'owner' },
    { kind: 'browser', sessionId: 'b-1' },
    { kind: 'agent', agentKind: 'c' },
    { kind: 'step', conversationId: 'c-off' },
    { kind: 'peer', entryId: 'entry-b', relayId: 'relay-b', epoch: 1 },
    { kind: 'internal', origin: 'pipelines', conversationId: 'c-off' },
  ]) {
    assert.equal(gate(as(principal), 'relay_tool'), null, `${principal.kind}/${principal.agentKind || ''}: relay_tool`);
    assert.equal(gate(as(principal), 'preview'), null, `${principal.kind}/${principal.agentKind || ''}: preview`);
  }
  assert.equal(gate({}, 'relay_tool'), null, 'an untagged request is no session');
  // A paired relay's call that names a switched-off session of this relay (in
  // its principal and its body) is held to that relay's switch, not this one's.
  const peerCall = tagPrincipal(
    { body: { conversationId: 'c-off', origin: { conversationId: 'c-off' } } },
    { kind: 'peer', entryId: 'entry-b', relayId: 'relay-b', epoch: 1, conversationId: 'c-off' },
  );
  assert.equal(gate(peerCall, 'relay_tool'), null, 'a paired call naming c-off: relay_tool');
  assert.equal(gate(peerCall, 'preview'), null, 'a paired call naming c-off: preview');
});

test('the map is read on every call: off, then on, then off again takes effect with the next call', () => {
  const db = relayDb();
  addConversation(db, 'c-1', JSON.stringify({ relay_tool: false }));
  const gate = createSessionToolGate(db);
  assert.equal(gate(sessionToken('c-1'), 'relay_tool').body.code, 'TOOL_DISABLED');
  setTools(db, 'c-1', JSON.stringify({ relay_tool: true }));
  assert.equal(gate(sessionToken('c-1'), 'relay_tool'), null);
  setTools(db, 'c-1', JSON.stringify({ relay_tool: false }));
  assert.equal(gate(sessionToken('c-1'), 'relay_tool').body.code, 'TOOL_DISABLED');
});

test('a token whose subject is the session id reads that conversation\'s map', () => {
  const db = relayDb();
  addConversation(db, 'c-row', JSON.stringify({ preview: false }), 'sdk-1');
  assert.equal(createSessionToolGate(db)(sessionToken('sdk-1'), 'preview').body.code, 'TOOL_DISABLED');
});

test('a session id several rows share reads the newest live row, as the session repository does', () => {
  const db = relayDb();
  const at = (id, iso) => db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(iso, id);
  // The older row comes first: a lookup without the order would take it; one
  // without the status check would take the deleted newest row.
  addConversation(db, 'c-old', JSON.stringify({ preview: true }), 'sdk-shared');
  addConversation(db, 'c-new', JSON.stringify({ preview: false }), 'sdk-shared');
  addConversation(db, 'c-gone', JSON.stringify({ preview: true }), 'sdk-shared');
  at('c-new', '2026-12-02T10:00:00.000Z');
  at('c-old', '2026-12-01T10:00:00.000Z');
  at('c-gone', '2026-12-03T10:00:00.000Z');
  db.prepare(`UPDATE conversations SET status = 'deleted' WHERE id = 'c-gone'`).run();
  assert.equal(createSessionToolGate(db)(sessionToken('sdk-shared'), 'preview').body.code, 'TOOL_DISABLED');
});

test('a map that cannot be read refuses the call instead of letting it run', () => {
  const broken = { prepare() { throw new Error('database is locked'); } };
  const refusal = createSessionToolGate(broken)(sessionToken('c-1'), 'relay_tool');
  assert.equal(refusal.status, 503);
  assert.equal(refusal.body.code, 'TOOLS_UNAVAILABLE');
});

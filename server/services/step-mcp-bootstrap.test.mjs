import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { bootstrapStepMcp, withStepMcpKeys, writeStepMcpAllowLists } from './step-mcp-bootstrap.mjs';

// A pipeline step's MCP servers at its session's bootstrap: only the named
// servers on, every other registered one off, allow-lists stored, and the
// field honoured only from the relay's own pipelines.

const STAMP = '2026-12-01T10:00:00.000Z';

function makeDb(names = ['docs', 'wiki', 'always']) {
  const db = new Database(':memory:');
  applySchema(db);
  for (const name of names) db.prepare(`INSERT INTO mcp_servers (name, transport, created_at, updated_at) VALUES (?, 'http', ?, ?)`).run(name, STAMP, STAMP);
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('conv-1', 'step', STAMP, STAMP);
  return db;
}

const asKind = (principal) => tagPrincipal({ body: {}, headers: {} }, principal);
const INTERNAL = () => asKind({ kind: 'internal' });
// The map a new session would store: the defaults turn `always` on.
const DEFAULT_TOOLS = () => ({ shell: true, 'mcp.always': true });

test('the named servers are on, every other registered one off (a default-on one too); nothing else of the map changes', () => {
  const db = makeDb();
  try {
    const stepMcp = bootstrapStepMcp(db, INTERNAL(), { stepMcp: ['docs'] }, { providerType: 'claude', tools: DEFAULT_TOOLS() });
    assert.deepEqual(stepMcp.servers, [{ server: 'docs', tools: null }]);
    assert.deepEqual(withStepMcpKeys(DEFAULT_TOOLS(), stepMcp), { shell: true, 'mcp.always': false, 'mcp.docs': true, 'mcp.wiki': false });
  } finally {
    db.close();
  }
});

test('an empty list turns every registered server off and needs no wired provider', () => {
  const db = makeDb();
  try {
    const stepMcp = bootstrapStepMcp(db, INTERNAL(), { stepMcp: [] }, { providerType: 'github', tools: DEFAULT_TOOLS() });
    assert.deepEqual(withStepMcpKeys(DEFAULT_TOOLS(), stepMcp), { shell: true, 'mcp.always': false, 'mcp.docs': false, 'mcp.wiki': false });
    writeStepMcpAllowLists(db, 'conv-1', stepMcp);
    assert.equal(db.prepare('SELECT mcp_tools_json FROM conversations WHERE id = ?').get('conv-1').mcp_tools_json, null);
  } finally {
    db.close();
  }
});

test('allow-lists go to mcp_tools_json in the gateway\'s shape, sorted', () => {
  const db = makeDb();
  try {
    const stepMcp = bootstrapStepMcp(db, INTERNAL(), { stepMcp: ['wiki', { server: 'docs', tools: ['search', 'fetch'] }] }, { providerType: 'claude-api', tools: DEFAULT_TOOLS() });
    writeStepMcpAllowLists(db, 'conv-1', stepMcp);
    const stored = JSON.parse(db.prepare('SELECT mcp_tools_json FROM conversations WHERE id = ?').get('conv-1').mcp_tools_json);
    assert.deepEqual(stored, { docs: { tools: ['fetch', 'search'] } });
  } finally {
    db.close();
  }
});

test('from anyone but the relay itself the field is ignored: the map stays as the caller would get it', () => {
  const db = makeDb();
  try {
    for (const principal of [{ kind: 'agent', conversationId: 'conv-x' }, { kind: 'owner' }, { kind: 'peer', relayId: 'relay-b' }]) {
      const stepMcp = bootstrapStepMcp(db, asKind(principal), { stepMcp: [] }, { providerType: 'claude', tools: DEFAULT_TOOLS() });
      assert.deepEqual(stepMcp, { servers: null }, principal.kind);
      assert.deepEqual(withStepMcpKeys(DEFAULT_TOOLS(), stepMcp), DEFAULT_TOOLS(), principal.kind);
    }
    assert.deepEqual(bootstrapStepMcp(db, { body: {} }, { stepMcp: ['docs'] }, { providerType: 'claude', tools: DEFAULT_TOOLS() }), { servers: null });
    assert.deepEqual(bootstrapStepMcp(db, INTERNAL(), {}, { providerType: 'claude', tools: DEFAULT_TOOLS() }), { servers: null });
  } finally {
    db.close();
  }
});

test('a session held to step_result that names no servers gets none: a tools false and a decision maintainer', () => {
  const db = makeDb();
  try {
    for (const toolsPolicy of ['none', 'decision']) {
      const stepMcp = bootstrapStepMcp(db, INTERNAL(), {}, { providerType: 'claude', tools: DEFAULT_TOOLS(), toolsPolicy });
      assert.deepEqual(withStepMcpKeys(DEFAULT_TOOLS(), stepMcp), { shell: true, 'mcp.always': false, 'mcp.docs': false, 'mcp.wiki': false }, toolsPolicy);
      writeStepMcpAllowLists(db, 'conv-1', stepMcp);
      assert.equal(db.prepare('SELECT mcp_tools_json FROM conversations WHERE id = ?').get('conv-1').mcp_tools_json, null, toolsPolicy);
      // One that names servers gets exactly those.
      const named = bootstrapStepMcp(db, INTERNAL(), { stepMcp: ['docs'] }, { providerType: 'claude', tools: DEFAULT_TOOLS(), toolsPolicy });
      assert.deepEqual(withStepMcpKeys(DEFAULT_TOOLS(), named), { shell: true, 'mcp.always': false, 'mcp.docs': true, 'mcp.wiki': false }, toolsPolicy);
    }
    // All tools and no list: the defaults, as for any session.
    assert.deepEqual(bootstrapStepMcp(db, INTERNAL(), {}, { providerType: 'claude', tools: DEFAULT_TOOLS(), toolsPolicy: '' }), { servers: null });
    // From anyone but the relay itself nothing changes (the policy is the relay's alone anyway).
    assert.deepEqual(bootstrapStepMcp(db, asKind({ kind: 'agent', conversationId: 'conv-x' }), {}, { providerType: 'claude', tools: DEFAULT_TOOLS(), toolsPolicy: 'none' }), { servers: null });
  } finally {
    db.close();
  }
});

test('a bad list, an unwired provider or no tools map is refused, and no conversation is made', () => {
  const db = makeDb();
  try {
    for (const [body, options, status, code] of [
      [{ stepMcp: 'docs' }, { providerType: 'claude', tools: DEFAULT_TOOLS() }, 400, 'step_mcp_invalid'],
      [{ stepMcp: [{ server: 'docs', tools: [] }] }, { providerType: 'claude', tools: DEFAULT_TOOLS() }, 400, 'step_mcp_invalid'],
      [{ stepMcp: ['docs', 'docs'] }, { providerType: 'claude', tools: DEFAULT_TOOLS() }, 400, 'step_mcp_invalid'],
      [{ stepMcp: ['docs'] }, { providerType: 'github', tools: DEFAULT_TOOLS() }, 400, 'step_mcp_not_wired'],
      [{ stepMcp: ['docs'] }, { providerType: 'claude', tools: null }, 503, 'step_mcp_unavailable'],
    ]) {
      const { refusal } = bootstrapStepMcp(db, INTERNAL(), body, options);
      assert.equal(refusal?.status, status, JSON.stringify(body));
      assert.equal(refusal.body.code, code, JSON.stringify(body));
      assert.match(refusal.body.error, /No conversation was created\.$/);
    }
  } finally {
    db.close();
  }
});

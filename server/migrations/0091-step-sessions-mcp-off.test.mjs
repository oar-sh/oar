import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema, readSchemaVersion, SCHEMA_VERSION } from '../db-schema.mjs';
import { migrateStepSessionsMcpOff, needsStepSessionsMcpOff, STEP_SESSIONS_MCP_OFF_VERSION } from './0091-step-sessions-mcp-off.mjs';

// Step sessions made before executor `mcp` lose the default-on MCP servers
// they took, once; the owner's sessions and everything else stay.

const STAMP = '2026-12-01T10:00:00.000Z';
const ON = { shell: true, 'mcp.docs': true, 'mcp.wiki': false };
const OFF = { shell: true, 'mcp.docs': false, 'mcp.wiki': false };

function makeDb() {
  const db = new Database(':memory:');
  applySchema(db);
  return db;
}

function conversation(db, id, { tools = ON, policy = '', compactedInto = null } = {}) {
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at, tools_json, tools_policy, compacted_into) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, id, STAMP, STAMP, tools === null ? null : typeof tools === 'string' ? tools : JSON.stringify(tools), policy, compactedInto);
}

function keptRow(db, conversationId, role = 'default') {
  db.prepare(`INSERT INTO pipeline_sessions (id, pipeline_id, role, run_id, item_key, relay, conversation_id, settings_hash, decision_only, created_at)
    VALUES (?, ?, ?, '', '', 'relay-a', ?, 'hash', 0, ?)`).run(`pses-${conversationId}`, `ppl-${conversationId}`, role, conversationId, STAMP);
}

const toolsOf = (db, id) => {
  const raw = db.prepare('SELECT tools_json FROM conversations WHERE id = ?').get(id).tools_json;
  return raw === null ? null : JSON.parse(raw);
};
const rawToolsOf = (db, id) => db.prepare('SELECT tools_json FROM conversations WHERE id = ?').get(id).tools_json;

test('0091: a kept step session (spawned, scope run, all tools too) gets every MCP server off; nothing else of its map changes', () => {
  const db = makeDb();
  try {
    conversation(db, 'spawned');
    keptRow(db, 'spawned', 'default');
    conversation(db, 'segment');
    keptRow(db, 'segment', 'segment:check');
    const result = migrateStepSessionsMcpOff(db);
    assert.deepEqual(result, { applied: true, sessions: 2 });
    assert.deepEqual(toolsOf(db, 'spawned'), OFF);
    assert.deepEqual(toolsOf(db, 'segment'), OFF);
  } finally {
    db.close();
  }
});

test('0091: a maintainer with tools false or decision gets none; one with all tools keeps the defaults it has', () => {
  const db = makeDb();
  try {
    conversation(db, 'maint-none', { policy: 'none' });
    keptRow(db, 'maint-none', 'maintainer');
    conversation(db, 'maint-decision', { policy: 'decision' });
    keptRow(db, 'maint-decision', 'maintainer');
    conversation(db, 'maint-all');
    keptRow(db, 'maint-all', 'maintainer');
    migrateStepSessionsMcpOff(db);
    assert.deepEqual(toolsOf(db, 'maint-none'), OFF);
    assert.deepEqual(toolsOf(db, 'maint-decision'), OFF);
    assert.deepEqual(toolsOf(db, 'maint-all'), ON);
  } finally {
    db.close();
  }
});

test('0091: the owner\'s own session with mcp.docs on stays as it is', () => {
  const db = makeDb();
  try {
    conversation(db, 'owner');
    conversation(db, 'step');
    keptRow(db, 'step');
    const before = rawToolsOf(db, 'owner');
    migrateStepSessionsMcpOff(db);
    assert.equal(rawToolsOf(db, 'owner'), before);
    assert.deepEqual(toolsOf(db, 'owner'), ON);
  } finally {
    db.close();
  }
});

test('0091: the session a step session goes on in after compactions is reached too', () => {
  const db = makeDb();
  try {
    conversation(db, 'step-2');
    conversation(db, 'step-1', { compactedInto: 'step-2' });
    conversation(db, 'step-0', { compactedInto: 'step-1' });
    keptRow(db, 'step-0');
    conversation(db, 'policy-2');
    conversation(db, 'policy-1', { policy: 'decision', compactedInto: 'policy-2' });
    migrateStepSessionsMcpOff(db);
    for (const id of ['step-0', 'step-1', 'step-2', 'policy-1', 'policy-2']) assert.deepEqual(toolsOf(db, id), OFF, id);
  } finally {
    db.close();
  }
});

test('0091: idempotent: a second run writes nothing; empty, not a map, or no mcp key is left alone', () => {
  const db = makeDb();
  try {
    conversation(db, 'step');
    keptRow(db, 'step');
    conversation(db, 'empty', { tools: '', policy: 'none' });
    conversation(db, 'list', { tools: '["mcp.docs"]', policy: 'none' });
    conversation(db, 'broken', { tools: '{not json', policy: 'none' });
    conversation(db, 'plain', { tools: { shell: false }, policy: 'none' });
    assert.equal(migrateStepSessionsMcpOff(db).sessions, 1);
    const after = Object.fromEntries(['step', 'empty', 'list', 'broken', 'plain'].map((id) => [id, rawToolsOf(db, id)]));
    assert.deepEqual(migrateStepSessionsMcpOff(db), { applied: false, sessions: 0 });
    for (const [id, raw] of Object.entries(after)) assert.equal(rawToolsOf(db, id), raw, id);
    assert.equal(after.empty, '');
    assert.equal(after.list, '["mcp.docs"]');
    assert.equal(after.broken, '{not json');
    assert.deepEqual(JSON.parse(after.plain), { shell: false });
  } finally {
    db.close();
  }
});

test('0091: applySchema runs it once, at the upgrade to 91: a step session made after it keeps the servers it names', () => {
  assert.equal(STEP_SESSIONS_MCP_OFF_VERSION, 91);
  assert.ok(SCHEMA_VERSION >= STEP_SESSIONS_MCP_OFF_VERSION);
  assert.equal(needsStepSessionsMcpOff(90), true);
  assert.equal(needsStepSessionsMcpOff(0), true);
  assert.equal(needsStepSessionsMcpOff(91), false);
  const db = makeDb();
  try {
    // An upgrade from 90: the old step session loses its servers.
    conversation(db, 'old-step');
    keptRow(db, 'old-step');
    db.pragma('user_version = 90');
    applySchema(db);
    assert.deepEqual(toolsOf(db, 'old-step'), OFF);
    assert.equal(readSchemaVersion(db), SCHEMA_VERSION);
    // A step session the executor makes later with executor.mcp [docs]: the next boot leaves it.
    conversation(db, 'new-step');
    keptRow(db, 'new-step');
    applySchema(db);
    assert.deepEqual(toolsOf(db, 'new-step'), ON);
  } finally {
    db.close();
  }
});

test('0091: a failed run keeps the stamp below 91, so the next boot tries again', (t) => {
  const db = makeDb();
  try {
    conversation(db, 'old-step');
    keptRow(db, 'old-step');
    db.pragma('user_version = 90');
    // The write fails once (a trigger stands in for a full disk).
    db.exec(`CREATE TRIGGER fail_0091 BEFORE UPDATE OF tools_json ON conversations BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    t.mock.method(console, 'warn', () => {});
    applySchema(db);
    assert.equal(readSchemaVersion(db), 90);
    assert.deepEqual(toolsOf(db, 'old-step'), ON, 'rolled back as one');
    db.exec('DROP TRIGGER fail_0091');
    applySchema(db);
    assert.deepEqual(toolsOf(db, 'old-step'), OFF);
    assert.equal(readSchemaVersion(db), SCHEMA_VERSION);
  } finally {
    db.close();
  }
});

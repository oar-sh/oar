import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { buildDequeuedRelayMessage } from './messages-worker-claim-routes.mjs';
import { registerOpenAICodexWorkerRoutes } from './openai-codex-worker-routes.mjs';

const NOW = '2026-12-26T00:00:00.000Z';

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE runtime_sessions (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL UNIQUE, sdk_session_id TEXT,
      strategy TEXT NOT NULL DEFAULT 'isolated', runtime_key TEXT NOT NULL, model TEXT,
      provider_type TEXT NOT NULL DEFAULT 'github', provider_model TEXT, status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL, last_used_at TEXT NOT NULL, grok_native_session_id TEXT,
      context_usage_json TEXT, context_usage_captured_at TEXT
    );
  `);
  return db;
}

function makeStmts(db) {
  return {
    getRuntimeSessionByConversation: db.prepare('SELECT * FROM runtime_sessions WHERE conversation_id = ?'),
    getRuntimeSessionById: db.prepare('SELECT * FROM runtime_sessions WHERE id = ?'),
    updateRuntimeSessionGrokNativeSessionId: db.prepare('UPDATE runtime_sessions SET grok_native_session_id = ?, last_used_at = ? WHERE conversation_id = ?'),
    updateRuntimeSessionContextUsage: db.prepare('UPDATE runtime_sessions SET context_usage_json = ?, context_usage_captured_at = ? WHERE conversation_id = ?'),
  };
}

function insert(db, id, conversationId, providerType) {
  db.prepare(`INSERT INTO runtime_sessions (id, conversation_id, runtime_key, model, provider_type, provider_model, created_at, last_used_at)
    VALUES (?, ?, ?, 'gpt-6.2-sol', ?, 'gpt-6.2-sol', ?, ?)`).run(id, conversationId, `key-${id}`, providerType, NOW, NOW);
}

function claim(stmts, conversationId, runtimeSessionId) {
  return buildDequeuedRelayMessage({
    msg: { id: 'q-1', conversation_id: conversationId, runtime_session_id: runtimeSessionId, is_new_conversation: 0, model: 'gpt-6.2-sol', text: 'hi', status: 'processing', timestamp: NOW },
    stmts,
    normalizeRelayMode: (value) => String(value || '').trim() || null,
    defaultRelayMode: 'agent',
    defaultModel: 'gpt-6.2-sol',
  });
}

test('a reported Codex thread id comes back with the next claim, for that Codex chat only', async () => {
  const db = makeDb();
  const stmts = makeStmts(db);
  insert(db, 'rs-1', 'conv-1', 'openai-codex');
  insert(db, 'rs-2', 'conv-2', 'grok');
  db.prepare('UPDATE runtime_sessions SET grok_native_session_id = ? WHERE id = ?').run('grok-1', 'rs-2');

  assert.equal(claim(stmts, 'conv-1', 'rs-1').openaiCodexNativeSessionId, null);

  const routes = new Map();
  registerOpenAICodexWorkerRoutes({ post: (path, _auth, handler) => routes.set(path, handler) }, { auth: () => {}, stmts, now: () => NOW });
  let status = 200;
  const res = { status(code) { status = code; return this; }, json() { return this; } };
  await routes.get('/api/openai-codex-native-session')({ body: { conversationId: 'conv-1', nativeSessionId: 'thr-1' } }, res);
  assert.equal(status, 200);

  const message = claim(stmts, 'conv-1', 'rs-1');
  assert.equal(message.providerType, 'openai-codex');
  assert.equal(message.openaiCodexNativeSessionId, 'thr-1');
  // The id goes under Codex's name only: never as a Grok id.
  assert.equal(message.grokNativeSessionId, null);
  // The Grok chat keeps its own id under its own name, and no Codex one.
  const grok = claim(stmts, 'conv-2', 'rs-2');
  assert.equal(grok.grokNativeSessionId, 'grok-1');
  assert.equal(grok.openaiCodexNativeSessionId, null);
});

test('a chat switched from Grok to Codex hands Codex the Grok id (shared column); the resume fails in the worker', () => {
  const db = makeDb();
  const stmts = makeStmts(db);
  insert(db, 'rs-1', 'conv-1', 'grok');
  db.prepare('UPDATE runtime_sessions SET grok_native_session_id = ? WHERE id = ?').run('grok-1', 'rs-1');
  assert.equal(claim(stmts, 'conv-1', 'rs-1').openaiCodexNativeSessionId, null);
  db.prepare("UPDATE runtime_sessions SET provider_type = 'openai-codex' WHERE id = 'rs-1'").run();
  const switched = claim(stmts, 'conv-1', 'rs-1');
  assert.equal(switched.openaiCodexNativeSessionId, 'grok-1');
  assert.equal(switched.grokNativeSessionId, null);
});

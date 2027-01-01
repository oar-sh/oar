import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';
import { captureRoutes, invokeRoute, makeRouteDeps } from './messages-routes-test-harness.mjs';
import { registerMessagesRoutes } from './messages-routes.mjs';

// Registers the routes with each one's whole handler chain, so the route guard
// (agentTargetGuard) runs before the handler, as in express.
const chained = (app, deps) => {
  const chain = (add) => (routePath, ...handlers) => add(routePath, async (req, res) => {
    for (const handler of handlers) {
      let go = false;
      await handler(req, res, () => { go = true; });
      if (!go) return;
    }
  });
  return registerMessagesRoutes({ ...app, get: chain(app.get), post: chain(app.post), patch: chain(app.patch), put: chain(app.put), delete: chain(app.delete) }, deps);
};

// The worker-output routes (stream, thought, sub-agent run and timeline): a
// session's agent token writes into its own conversation alone, even when the
// body and the row agree on another one. The cli token and the owner keep
// writing wherever the row says.

const NOW = '2026-01-01T00:00:00.000Z';
const SESSION_A = { kind: 'agent', agentKind: 's', conversationId: 'conv-a', via: 'bearer' };
const CLI = { kind: 'agent', agentKind: 'c', via: 'bearer' };
// Session tokens bound to no conversation: refused even on A's own ids.
const UNBOUND = [
  { kind: 'agent', agentKind: 's', conversationId: '', via: 'bearer' },
  { kind: 'agent', agentKind: 'x', via: 'bearer' },
];

function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const id of ['conv-a', 'conv-b']) {
    db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at) VALUES (?, 'Widget work', ?, 'active', ?, ?)`)
      .run(id, id, NOW, NOW);
  }
  for (const [id, conv] of [['q-a', 'conv-a'], ['q-b', 'conv-b']]) {
    db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES (?, ?, 'prompt', 'processing', ?)`).run(id, conv, NOW);
  }
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  const emitted = [];
  const routes = captureRoutes(makeRouteDeps({
    db,
    stmts,
    io: {
      emit: (event, payload) => emitted.push({ event, payload }),
      volatile: { emit: (event, payload) => emitted.push({ event, payload }) },
      to: () => ({ emit() {}, volatile: { emit() {} } }),
    },
    subagentTimelineDefer: (flush) => flush(),
    ts: () => NOW,
    uuidv4: () => crypto.randomUUID(),
    DEFAULT_RELAY_MODE: 'agent',
    sanitizeActivityText: (value) => String(value || '').trim().slice(0, 200),
    sameConversation: (id, own) => {
      const row = db.prepare('SELECT id FROM conversations WHERE id = ? OR sdk_session_id = ?').get(id, id);
      return Boolean(row) && row.id === own;
    },
  }), chained);
  const post = (path, body, principal) => invokeRoute(routes, 'POST', path, { body, principal });
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  return { post, count, emitted };
}

function assertRefused(answer, label) {
  assert.equal(answer.status, 403, label);
  assert.equal(answer.body.code, AUTH_ERROR_CODES.conversationMismatch, label);
}

const WRITES = {
  '/api/stream': (messageId, conversationId) => ({ messageId, conversationId, text: 'Reading the cache', mode: 'agent' }),
  '/api/thought': (messageId, conversationId) => ({ messageId, conversationId, text: 'The cache key is stale', done: true, mode: 'agent' }),
};

for (const [path, body] of Object.entries(WRITES)) {
  test(`${path}: a session token writes its own turn, never another conversation's`, async () => {
    const fx = boot();
    const table = path === '/api/stream' ? 'relay_stream_events' : 'relay_thought';
    assertRefused(await fx.post(path, body('q-b', 'conv-b'), SESSION_A), 'row and body of B');
    for (const principal of UNBOUND) assertRefused(await fx.post(path, body('q-a', 'conv-a'), principal), 'unbound');
    assert.equal(fx.count(table), 0);
    assert.equal(fx.emitted.length, 0);
    assert.equal((await fx.post(path, body('q-a', 'conv-a'), SESSION_A)).status, 200);
    assert.equal((await fx.post(path, body('q-b', 'conv-b'), CLI)).status, 200);
    assert.equal((await fx.post(path, body('q-b', 'conv-b'))).status, 200);
    assert.equal(fx.count(table), path === '/api/stream' ? 2 : 3);
  });
}

test('/api/subagent-run: a session token announces and updates runs of its own conversation only', async () => {
  const fx = boot();
  const spawn = (runId, messageId, conversationId, principal) => fx.post('/api/subagent-run', {
    messageId, conversationId, subagentRunId: runId, displayName: 'Survey the widget parser', status: 'running',
  }, principal);
  assertRefused(await spawn('toolu_b1', 'q-b', 'conv-b', SESSION_A), 'new run in B');
  for (const principal of UNBOUND) assertRefused(await spawn('toolu_a0', 'q-a', 'conv-a', principal), 'unbound');
  assert.equal(fx.count('subagent_runs'), 0);
  assert.equal((await spawn('toolu_a1', 'q-a', 'conv-a', SESSION_A)).status, 200);
  assert.equal((await spawn('toolu_b1', 'q-b', 'conv-b', CLI)).status, 200);
  // An update without its turn, as a background agent's end arrives.
  assertRefused(await fx.post('/api/subagent-run', { conversationId: 'conv-b', subagentRunId: 'toolu_b1', status: 'completed' }, SESSION_A), 'update of B');
  assert.equal((await fx.post('/api/subagent-run', { conversationId: 'conv-a', subagentRunId: 'toolu_a1', status: 'completed' }, SESSION_A)).status, 200);
});

test('/api/subagent-timeline: a session token writes entries of its own conversation\'s runs only', async () => {
  const fx = boot();
  for (const [runId, messageId, conversationId] of [['toolu_a1', 'q-a', 'conv-a'], ['toolu_b1', 'q-b', 'conv-b']]) {
    assert.equal((await fx.post('/api/subagent-run', { messageId, conversationId, subagentRunId: runId, status: 'running' })).status, 200);
  }
  const entries = [{ key: 'w:1', kind: 'text', text: 'Reading the parser' }];
  assertRefused(await fx.post('/api/subagent-timeline', { conversationId: 'conv-b', subagentRunId: 'toolu_b1', entries }, SESSION_A), 'run of B');
  // A child under another conversation's run is not created either.
  assertRefused(await fx.post('/api/subagent-timeline', { conversationId: 'conv-b', subagentRunId: 'toolu_b2', header: { parentSubagentId: 'toolu_b1' }, entries }, SESSION_A), 'child of B');
  for (const principal of UNBOUND) assertRefused(await fx.post('/api/subagent-timeline', { conversationId: 'conv-a', subagentRunId: 'toolu_a1', entries }, principal), 'unbound');
  assert.equal(fx.count('subagent_runs'), 2);
  assert.equal((await fx.post('/api/subagent-timeline', { conversationId: 'conv-a', subagentRunId: 'toolu_a1', entries }, SESSION_A)).status, 200);
  assert.equal((await fx.post('/api/subagent-timeline', { conversationId: 'conv-b', subagentRunId: 'toolu_b1', entries }, CLI)).status, 200);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { sanitizeActivityText } from '../repositories/relay-turn-rows.mjs';
import { applySchema } from '../db-schema.mjs';
import { AUTH_ERROR_CODES, routePolicyFor } from '../../shared/relay-route-policy.mjs';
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

// POST /api/activity without an attempt: a session's agent token writes its
// own conversation's rows alone, every line is stored under the row's
// conversation, and a message with no queue row (unknown or pruned) stores
// nothing. A write that names its attempt keeps the attempt fence.

const NOW = '2026-01-01T00:00:00.000Z';
const SESSION_A = { kind: 'agent', agentKind: 's', conversationId: 'conv-a', via: 'bearer' };
const CLI = { kind: 'agent', agentKind: 'c', via: 'bearer' };

function fixture() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const id of ['conv-a', 'conv-b']) {
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Widget cache plan', ?, ?)`).run(id, NOW, NOW);
  }
  db.prepare(`INSERT INTO queue (id, conversation_id, text, timestamp, attempt_id) VALUES ('q-a', 'conv-a', 'prompt', ?, 'att-a')`).run(NOW);
  db.prepare(`INSERT INTO queue (id, conversation_id, text, timestamp, attempt_id) VALUES ('q-b', 'conv-b', 'prompt', ?, 'att-b')`).run(NOW);
  const emitted = [];
  const routes = captureRoutes(makeRouteDeps({
    db,
    stmts: { ...createQuestionRepository(db), findQById: db.prepare(`SELECT * FROM queue WHERE id = ?`) },
    io: { emit: (event, payload) => emitted.push({ event, payload }), volatile: { emit() {} } },
    DEFAULT_RELAY_MODE: 'agent',
    sanitizeActivityText,
    ts: () => NOW,
    sameConversation: (id, own) => id === own,
  }), chained);
  const post = (body, principal) => invokeRoute(routes, 'POST', '/api/activity', { body: { mode: 'agent', text: 'Tool (view): cache.js', ...body }, principal });
  const rows = () => db.prepare(`SELECT queue_message_id AS message_id, conversation_id FROM relay_activity ORDER BY id`).all()
    .map((row) => [row.message_id, row.conversation_id]);
  return { post, rows, emitted };
}

test('a session token writes its own row without an attempt, as older workers do', async () => {
  const fx = fixture();
  assert.equal((await fx.post({ messageId: 'q-a', conversationId: 'conv-a' }, SESSION_A)).status, 200);
  assert.deepEqual(fx.rows(), [['q-a', 'conv-a']]);
  assert.equal(fx.emitted.at(-1).payload.conversationId, 'conv-a');
});

test('a session token cannot write another conversation\'s row, whatever the body says', async () => {
  const fx = fixture();
  for (const conversationId of ['conv-b', 'conv-a']) {
    const answer = await fx.post({ messageId: 'q-b', conversationId }, SESSION_A);
    assert.equal(answer.status, 403, conversationId);
    assert.equal(answer.body.code, AUTH_ERROR_CODES.conversationMismatch);
  }
  // Its own row under another conversation's name is refused too.
  assert.equal((await fx.post({ messageId: 'q-a', conversationId: 'conv-b' }, SESSION_A)).status, 403);
  assert.deepEqual(fx.rows(), []);
  assert.equal(fx.emitted.length, 0);
});

test('the cli token and the owner write under the row\'s conversation, never the body\'s', async () => {
  const fx = fixture();
  assert.equal((await fx.post({ messageId: 'q-b', conversationId: 'conv-a' }, CLI)).status, 200);
  assert.equal((await fx.post({ messageId: 'q-b', conversationId: 'conv-a' })).status, 200);
  assert.deepEqual(fx.rows(), [['q-b', 'conv-b'], ['q-b', 'conv-b']]);
  assert.deepEqual(fx.emitted.map((entry) => entry.payload.conversationId), ['conv-b', 'conv-b']);
});

test('an unknown or pruned message gets 404 and stores nothing; the live turn goes on', async () => {
  const fx = fixture();
  for (const body of [{ messageId: 'q-gone', conversationId: 'conv-a' }, { messageId: 'q-gone', conversationId: 'conv-a', attemptId: 'att-x' }]) {
    const answer = await fx.post(body, SESSION_A);
    assert.equal(answer.status, 404);
    assert.equal(answer.body.error, 'unknown_message');
  }
  assert.equal((await fx.post({ messageId: 'q-gone', conversationId: 'conv-a' })).status, 404);
  assert.deepEqual(fx.rows(), []);
  assert.equal((await fx.post({ messageId: 'q-a', conversationId: 'conv-a', attemptId: 'att-a' }, SESSION_A)).status, 200);
  assert.deepEqual(fx.rows(), [['q-a', 'conv-a']]);
});

test('a write that names its attempt keeps the fence: current passes, stale gets 409', async () => {
  const fx = fixture();
  assert.equal((await fx.post({ messageId: 'q-a', conversationId: 'conv-a', attemptId: 'att-a' }, SESSION_A)).status, 200);
  const stale = await fx.post({ messageId: 'q-a', conversationId: 'conv-a', attemptId: 'att-old' }, SESSION_A);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'stale_attempt');
  assert.deepEqual(fx.rows(), [['q-a', 'conv-a']]);
});

// GET /api/pending: the poller's session header must name the token's own
// conversation (by its id or its SDK session's), else another session's row
// and a fresh attempt for it would be handed out.
function pendingFixture() {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  for (const [conv, sid] of [['conv-x', 'sid-x'], ['conv-z', 'sid-z']]) {
    db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, created_at, updated_at) VALUES (?, 'Widget cache plan', ?, ?, ?)`).run(conv, sid, NOW, NOW);
    db.prepare(`
      INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, created_at, last_used_at)
      VALUES (?, ?, ?, ?, 'claude-sonnet-5-5', 'claude', 'claude-sonnet-5-5', ?, ?)
    `).run(`rs-${conv}`, conv, sid, `rs-${conv}`, NOW, NOW);
    db.prepare(`
      INSERT INTO queue (id, conversation_id, runtime_session_id, text, status, timestamp, owner_sdk_session_id)
      VALUES (?, ?, ?, 'prompt', 'pending', ?, ?)
    `).run(`q-${conv}`, conv, `rs-${conv}`, NOW, sid);
  }
  const conversationOf = (id) => db.prepare(`SELECT id FROM conversations WHERE id = ? OR sdk_session_id = ?`).get(id, id)?.id || id;
  const routes = captureRoutes(makeRouteDeps({
    db,
    stmts,
    io: { emit() {}, volatile: { emit() {} } },
    queueCounts: () => ({ pendingCount: 1, processingCount: 0, parkedCount: 0 }),
    parseAttachments: () => [],
    hydrateAttachment: (value) => value,
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    configuredConversationSessionMode: 'isolated',
    DEFAULT_RELAY_MODE: 'agent',
    sessionWorkerRegistry: { getWorker: () => null, upsertWorker() {} },
    sameConversation: (left, right) => !!left && !!right && conversationOf(left) === conversationOf(right),
    runtimeState: { relayPaused: false },
    ts: () => NOW,
    uuidv4: () => 'uuid-1',
    addMsIso: (ms) => new Date(Date.now() + Math.max(0, Number(ms) || 0)).toISOString(),
    computeRetryDelayMs: () => 0,
    normalizeRelayMode: (value) => String(value || '').trim().toLowerCase() || 'agent',
    getCursorProviderSettings: () => ({ enabledModels: [] }),
    getClaudeCloudProviderSettings: () => null,
    emitSessionWorkerTelemetry: () => {},
  }), chained);
  const poll = (sessionId, principal) => invokeRoute(routes, 'GET', '/api/pending', { headers: { 'x-relay-session-id': sessionId }, principal });
  const row = (id) => db.prepare(`SELECT status, attempt_id FROM queue WHERE id = ?`).get(id);
  return { poll, row };
}

const SESSION_X = { kind: 'agent', agentKind: 's', conversationId: 'conv-x', via: 'bearer' };

test('GET /api/pending: a session token naming another session, in either id form, gets 403 and claims nothing', async () => {
  const fx = pendingFixture();
  for (const sessionId of ['sid-z', 'conv-z']) {
    const answer = await fx.poll(sessionId, SESSION_X);
    assert.equal(answer.status, 403, sessionId);
    assert.equal(answer.body.code, AUTH_ERROR_CODES.conversationMismatch, sessionId);
  }
  assert.deepEqual({ ...fx.row('q-conv-z') }, { status: 'pending', attempt_id: null });
});

test('GET /api/pending: a session token polls its own session; the cli token is unchanged', async () => {
  const fx = pendingFixture();
  const own = await fx.poll('sid-x', SESSION_X);
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(own.body.message?.id, 'q-conv-x', JSON.stringify(own.body));
  const cli = await fx.poll('sid-z', CLI);
  assert.equal(cli.status, 200, JSON.stringify(cli.body));
  assert.equal(cli.body.message?.id, 'q-conv-z', JSON.stringify(cli.body));
});

test('the route policy lets agents in per row, peers never', () => {
  assert.deepEqual({ ...routePolicyFor('POST', '/api/activity') }, { agent: 'row', peer: 'deny', listed: true });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { sanitizeActivityText } from '../repositories/relay-turn-rows.mjs';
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

// The worker routes that name a session by a header, a query or a body id:
// a session's agent token acts for its own session alone (either id form).
// The cli token is unbound by design; a session token with no conversation,
// or an agent token of an unknown kind, is refused like a foreign one.

const NOW = '2026-12-15T12:00:00.000Z';
const X = { kind: 'agent', agentKind: 's', conversationId: 'conv-x', via: 'bearer' };
const CLI = { kind: 'agent', agentKind: 'c', via: 'bearer' };
const UNBOUND = [
  { kind: 'agent', agentKind: 's', conversationId: '', via: 'bearer' },
  { kind: 'agent', agentKind: 'x', via: 'bearer' },
];

function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  for (const [conv, sid] of [['conv-x', 'sid-x'], ['conv-z', 'sid-z']]) {
    db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, created_at, updated_at) VALUES (?, 'Widget cache plan', ?, ?, ?)`).run(conv, sid, NOW, NOW);
    db.prepare(`
      INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, created_at, last_used_at)
      VALUES (?, ?, ?, ?, 'claude-sonnet-5', 'claude-api', 'claude-sonnet-5', ?, ?)
    `).run(`rs-${conv}`, conv, sid, `rs-${conv}`, NOW, NOW);
    db.prepare(`
      INSERT INTO queue (id, conversation_id, runtime_session_id, text, status, timestamp, processing_at, attempt_id, owner_sdk_session_id, owner_lease_expires_at)
      VALUES (?, ?, ?, 'private prompt', 'processing', ?, ?, ?, ?, ?)
    `).run(`q-${conv}`, conv, `rs-${conv}`, NOW, NOW, `att-${conv}`, sid, NOW);
    db.prepare(`
      INSERT INTO relay_control_requests (id, type, conversation_id, queue_message_id, sdk_session_id, status, request, created_at, updated_at)
      VALUES (?, 'abort_turn', ?, ?, ?, 'pending', '{"reason":"user stop"}', ?, ?)
    `).run(`ctl-${conv}`, conv, `q-${conv}`, sid, NOW, NOW);
  }
  const conversationOf = (id) => db.prepare(`SELECT id FROM conversations WHERE id = ? OR sdk_session_id = ?`).get(id, id)?.id || id;
  const usage = [];
  const routes = captureRoutes(makeRouteDeps({
    db,
    stmts,
    io: { emit() {}, volatile: { emit() {} }, to: () => ({ emit() {}, volatile: { emit() {} } }) },
    DEFAULT_RELAY_MODE: 'agent',
    sanitizeActivityText,
    ts: () => NOW,
    uuidv4: (() => { let n = 0; return () => `uuid-${++n}`; })(),
    sameConversation: (left, right) => !!left && !!right && conversationOf(left) === conversationOf(right),
    claudeApiUsageService: { recordReport: (args) => { usage.push(['claude-api', args.conversationId]); return { booked: [], billing: args.billing, basis: 'run' }; } },
    tokenUsageService: {
      recordTurn: (args) => { usage.push(['turn', args.conversationId]); return []; },
      recordCloudSessionTotals: (args) => { usage.push(['cloud', args.conversationId]); return []; },
    },
    queueCounts: () => ({ pendingCount: 0, processingCount: 1, parkedCount: 0 }),
    runtimeState: { relayPaused: false },
    relayActivityForResponse: () => [],
    relayThoughtsForResponse: () => [],
    parseAttachments: () => [],
    hydrateAttachment: (value) => value,
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    configuredConversationSessionMode: 'isolated',
    sessionWorkerRegistry: { getWorker: () => null, upsertWorker() {} },
    addMsIso: (ms) => new Date(Date.parse(NOW) + Math.max(0, Number(ms) || 0)).toISOString(),
    computeRetryDelayMs: () => 0,
    getClaudeCloudProviderSettings: () => null,
    emitSessionWorkerTelemetry: () => {},
  }), chained);
  const call = (method, path, { principal, headers = {}, query = {}, body = {}, params = {} } = {}) => invokeRoute(routes, method, path, { principal, headers, query, body, params });
  const queueRow = (id) => db.prepare(`SELECT status, consumed_at, owner_lease_expires_at FROM queue WHERE id = ?`).get(id) || null;
  const control = (id) => db.prepare(`SELECT status FROM relay_control_requests WHERE id = ?`).get(id)?.status;
  const assistantTexts = (conv) => db.prepare(`SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant'`).all(conv).map((row) => row.text);
  const count = (sql, ...args) => db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get(...args).n;
  return { call, queueRow, control, assistantTexts, usage, count };
}

const sid = (value) => ({ 'x-relay-session-id': value });
const USAGE_REPORT = (conversationId) => ({
  conversationId, billing: 'claude-api', claudeNativeSessionId: 'nat-1', runId: 'run-1', at: NOW,
  runCounts: [{ model: 'claude-sonnet-5', missTokens: 900, outputTokens: 900, costUsd: 0.5 }],
});
const TURN_REPORT = (conversationId) => ({
  conversationId, turnId: 'turn-1', provider: 'claude-api',
  models: [{ model: 'claude-sonnet-5', inputTokens: 900, outputTokens: 900, costUsd: 0.5 }],
});

// Each case as the caller in `principal` would send it for conversation `conv` (session `s`).
const CASES = {
  response: (conv, s, extra = {}) => ['POST', '/api/response', { headers: sid('sid-x'), body: { messageId: `q-${conv}`, conversationId: 'conv-x', text: 'Reply text', mode: 'agent', ...extra } }],
  'control/active by query': (conv, s) => ['GET', '/api/control/active', { headers: sid('sid-x'), query: { sdkSessionId: s } }],
  'control/active by header': (conv, s) => ['GET', '/api/control/active', { headers: sid(s) }],
  'control result': (conv) => ['POST', '/api/control/:controlId/result', { params: { controlId: `ctl-${conv}` }, body: { ok: true } }],
  'queue-consumed': (conv, s) => ['POST', '/api/queue-consumed', { headers: sid(s), body: { conversationId: conv, entries: [{ id: `q-${conv}` }] } }],
  'queue-cancelled': (conv, s) => ['POST', '/api/queue-cancelled', { headers: sid(s), body: { conversationId: conv, messageId: `q-${conv}` } }],
  heartbeat: (conv, s) => ['POST', '/api/heartbeat', { headers: sid(s), body: { activeQueueMessageIds: [`q-${conv}`] } }],
  'claude-api-usage': (conv) => ['POST', '/api/claude-api-usage', { body: USAGE_REPORT(conv) }],
  'turn-token-usage': (conv) => ['POST', '/api/turn-token-usage', { body: TURN_REPORT(conv) }],
  'pending by session id': (conv, s) => ['GET', '/api/pending', { headers: sid(s) }],
  'pending by conversation id': (conv) => ['GET', '/api/pending', { headers: sid(conv) }],
  'continuation-turn': (conv, s) => ['POST', '/api/continuation-turn', { headers: sid(s), body: { conversationId: conv, operationId: `op-${conv}` } }],
  'activity with attempt': (conv) => ['POST', '/api/activity', { body: { messageId: `q-${conv}`, conversationId: conv, text: 'Reading the cache', attemptId: `att-${conv}` } }],
};

async function send(fx, principal, [method, path, options]) {
  return fx.call(method, path, { ...options, principal });
}

function assertZUnchanged(fx, label) {
  assert.deepEqual({ ...fx.queueRow('q-conv-z') }, { status: 'processing', consumed_at: null, owner_lease_expires_at: NOW }, label);
  assert.equal(fx.control('ctl-conv-z'), 'pending', label);
  assert.deepEqual(fx.assistantTexts('conv-z'), [], label);
  assert.deepEqual(fx.usage, [], label);
  assert.equal(fx.count(`queue WHERE conversation_id = 'conv-z' OR owner_sdk_session_id = 'sid-z'`), 1, label);
  assert.equal(fx.count(`relay_activity WHERE conversation_id = 'conv-z'`), 0, label);
}

for (const [name, build] of Object.entries(CASES)) {
  test(`${name}: a session token acting for another session gets 403, and that session is unchanged`, async () => {
    const fx = boot();
    const shapes = name === 'response' ? [build('conv-z', 'sid-z'), build('conv-z', 'sid-z', { attemptId: 'att-conv-z' })] : [build('conv-z', 'sid-z')];
    for (const shape of shapes) {
      const answer = await send(fx, X, shape);
      assert.equal(answer.status, 403, `${name} ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body.code, AUTH_ERROR_CODES.conversationMismatch, name);
    }
    for (const principal of UNBOUND) {
      const answer = await send(fx, principal, build('conv-x', 'sid-x'));
      assert.equal(answer.status, 403, `${name} as ${JSON.stringify(principal)}`);
    }
    assertZUnchanged(fx, name);
  });
}

test('continuation-turn: a session token mints no turn under another session as owner', async () => {
  const fx = boot();
  for (const headers of [sid('sid-z'), {}]) {
    const body = { conversationId: 'conv-x', operationId: 'op-x-2', ...(headers['x-relay-session-id'] ? {} : { sdkSessionId: 'sid-z' }) };
    const answer = await fx.call('POST', '/api/continuation-turn', { principal: X, headers, body });
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
  }
  assertZUnchanged(fx, 'owner sid-z');
  assert.equal(fx.count(`queue WHERE conversation_id = 'conv-x'`), 1);
});

test('a session token still acts for its own session on every route', async () => {
  for (const name of Object.keys(CASES)) {
    const fx = boot();
    const answer = await send(fx, X, CASES[name]('conv-x', 'sid-x'));
    assert.ok(answer.status < 300 || answer.status === 409, `${name}: ${answer.status} ${JSON.stringify(answer.body)}`);
    assert.notEqual(answer.body?.code, AUTH_ERROR_CODES.conversationMismatch, name);
  }
});

test('the cli token and the owner are unbound, as before', async () => {
  for (const principal of [CLI, undefined]) {
    for (const name of ['response', 'heartbeat', 'control/active by header', 'turn-token-usage']) {
      const fx = boot();
      const answer = await send(fx, principal, CASES[name]('conv-z', 'sid-z'));
      assert.equal(answer.status, 200, `${name} as ${principal ? 'cli' : 'owner'}: ${JSON.stringify(answer.body)}`);
    }
  }
});

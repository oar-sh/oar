import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createRelayScheduleService } from '../services/relay-schedule-service.mjs';
import { RelayEventError } from '../services/relay-event-service.mjs';
import { tagPrincipal } from '../services/relay-principal.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';
import { makeRes, makeRouteDeps } from './messages-routes-test-harness.mjs';
import { registerMessagesRoutes } from './messages-routes.mjs';
import { registerAskUserRoutes } from './ask-user-routes.mjs';
import { registerRelayBoardRoutes } from './relay-board-routes.mjs';
import { registerClaudeCloudRoutes } from './claude-cloud-routes.mjs';
import { registerRelayEventRoutes } from './relay-event-routes.mjs';
import { registerRelayScheduleRoutes } from './relay-schedule-routes.mjs';

// The worker routes an agent token may call: a session's token names its own
// session alone (the bridge header, the body's or query's conversation or
// SDK session id, the queue rows it names), or is refused before anything is
// read or written. The cli token and the owner are not bound; a session on
// its own ids gets what the owner gets.

const NOW = '2026-01-01T00:00:00.000Z';
const OWNER = { kind: 'owner' };
const CLI = { kind: 'agent', agentKind: 'c', via: 'bearer' };
const SESSION_A = { kind: 'agent', agentKind: 's', conversationId: 'conv-a', via: 'bearer' };
const UNBOUND = [
  { kind: 'agent', agentKind: 's', conversationId: '', via: 'bearer' },
  { kind: 'agent', agentKind: 'x', via: 'bearer' },
];

function fixture() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const id of ['a', 'b']) {
    db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at) VALUES (?, 'Widget work', ?, 'active', ?, ?)`)
      .run(`conv-${id}`, `sid-${id}`, NOW, NOW);
    db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES (?, ?, 'prompt', 'processing', ?)`).run(`q-${id}`, `conv-${id}`, NOW);
  }
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  const sameConversation = (id, own) => {
    const row = db.prepare('SELECT id FROM conversations WHERE id = ? OR sdk_session_id = ?').get(id, id);
    return Boolean(row) && row.id === own;
  };
  return { db, stmts, sameConversation };
}

// Every handler of a route in order, as Express runs them (the shared
// harness keeps the last one only).
function capture(register, deps, ...rest) {
  const routes = new Map();
  const add = (method) => (routePath, ...handlers) => routes.set(`${method} ${routePath}`, handlers);
  register({ get: add('GET'), post: add('POST'), put: add('PUT'), patch: add('PATCH'), delete: add('DELETE'), use() {} }, deps, ...rest);
  return routes;
}

async function call(routes, key, { body = {}, query = {}, headers = {}, params = {}, principal = OWNER } = {}) {
  const handlers = routes.get(key);
  assert.ok(handlers, `${key} should be registered`);
  const { res, captured } = makeRes();
  const req = tagPrincipal({ body, query, headers, params, socket: {}, get: (name) => headers[String(name).toLowerCase()] }, principal);
  const run = async () => {
    for (const handler of handlers) {
      let go = false;
      await handler(req, res, () => { go = true; });
      if (!go) break;
    }
    return captured;
  };
  try {
    return await Promise.race([run(), new Promise((resolve) => setTimeout(() => resolve({ status: 'slow' }), 1500).unref())]);
  } catch (error) {
    return { status: 'threw', body: String(error?.message || error) };
  }
}

function messagesRoutes() {
  const fx = fixture();
  const quiet = { emit() {}, volatile: { emit() {} }, to: () => ({ emit() {}, volatile: { emit() {} } }) };
  const deps = makeRouteDeps({
    db: fx.db,
    stmts: { ...fx.stmts, getOperation: { get: (id) => ({ 'op-a': 'q-a', 'op-b': 'q-b' }[id] ? { id, queue_message_id: { 'op-a': 'q-a', 'op-b': 'q-b' }[id], conversation_id: id === 'op-a' ? 'conv-a' : 'conv-b', provider: 'openai' } : null) }, listNodesForOperation: { all: () => [] } },
    io: quiet,
    subagentTimelineDefer: (flush) => flush(),
    ts: () => NOW,
    uuidv4: () => crypto.randomUUID(),
    DEFAULT_RELAY_MODE: 'agent',
    sanitizeActivityText: (value) => String(value || '').trim().slice(0, 200),
    isTrulyLocalRequest: () => true,
    // The image execution stops here, past the target check, for everyone alike.
    mintAgentToken: () => { throw new Error('stopped after the check'); },
    sameConversation: fx.sameConversation,
  });
  fx.db.prepare(`UPDATE queue SET image_operation_id = 'op-' || substr(id, 3)`).run();
  for (const id of ['a', 'b']) {
    fx.db.prepare(`INSERT INTO relay_control_requests (id, type, conversation_id, queue_message_id, sdk_session_id, status, request, created_at, updated_at) VALUES (?, 'abort_turn', ?, ?, ?, 'pending', '{"reason":"user stop"}', ?, ?)`)
      .run(`ctl-${id}`, `conv-${id}`, `q-${id}`, `sid-${id}`, NOW, NOW);
  }
  const routes = capture(registerMessagesRoutes, deps);
  routes.db = fx.db;
  routes.control = (id) => fx.db.prepare('SELECT status FROM relay_control_requests WHERE id = ?').get(id)?.status;
  return routes;
}

function assertRefused(answer, label) {
  assert.equal(answer.status, 403, `${label}: ${JSON.stringify(answer.body)}`);
  assert.equal(answer.body?.code, AUTH_ERROR_CODES.conversationMismatch, label);
}

// Each form a session token could name session B in, with A's own ids beside it.
const OTHER_FORMS = {
  'body conversationId': { body: { conversationId: 'conv-b' } },
  'body SDK session id': { body: { conversationId: 'conv-a', sdkSessionId: 'sid-b' } },
  'queue row of messageId': { body: { conversationId: 'conv-a', messageId: 'q-b' } },
  'queue row of queueId': { body: { conversationId: 'conv-a', messageId: 'q-a', queueId: 'q-b' } },
  'bridge header': { body: { conversationId: 'conv-a', messageId: 'q-a' }, headers: { 'x-relay-session-id': 'sid-b' } },
  'nothing named': { body: {} },
};
const OWN = { body: { conversationId: 'conv-a', sdkSessionId: 'sid-a', messageId: 'q-a', text: 'Reading the cache', taskId: 'task-1', tasks: [] }, headers: { 'x-relay-session-id': 'sid-a' } };

const MESSAGES_ROUTES = [
  // High: each on its own.
  'POST /api/requeue', 'POST /api/openai/images/generate', 'POST /api/images/generate',
  'POST /api/grok-native-session', 'POST /api/cursor-agent-id', 'POST /api/gemini-plan-native-session',
  // The live lanes and tasks.
  'POST /api/stream', 'POST /api/thought', 'POST /api/subagent-run', 'POST /api/subagent-timeline',
  'POST /api/background-tasks', 'POST /api/background-task-settled', 'POST /api/background-tasks/:taskId/output-snapshot',
  'POST /api/turn-started',
  // Context, session info and the account meters.
  'POST /api/claude-context-usage', 'POST /api/cursor-context-usage', 'POST /api/grok-context-usage',
  'POST /api/gemini-plan-context-usage', 'POST /api/gemini-plan-session-info', 'POST /api/gemini-plan-models', 'POST /api/gemini-plan-signed-out',
  'POST /api/claude-plan-usage', 'POST /api/claude-usage-limit', 'POST /api/copilot-plan-usage', 'POST /api/cursor-plan-usage',
  'POST /api/grok-plan-usage', 'POST /api/deepseek-plan-usage', 'POST /api/codex-plan-rate-limits', 'POST /api/codex-plan-signed-out',
  'POST /api/claude-api-usage',
];

for (const key of MESSAGES_ROUTES) {
  test(`${key}: a session token names its own session alone`, async () => {
    const params = { taskId: 'task-1' };
    for (const [form, request] of Object.entries(OTHER_FORMS)) {
      assertRefused(await call(messagesRoutes(), key, { ...request, params, principal: SESSION_A }), form);
    }
    for (const principal of UNBOUND) assertRefused(await call(messagesRoutes(), key, { ...OWN, params, principal }), 'unbound');
    const owner = await call(messagesRoutes(), key, { ...OWN, params });
    assert.notEqual(owner.body?.code, AUTH_ERROR_CODES.conversationMismatch);
    for (const principal of [SESSION_A, CLI]) {
      const answer = await call(messagesRoutes(), key, { ...OWN, params, principal });
      assert.equal(answer.status, owner.status, `${principal.agentKind}: ${JSON.stringify(answer.body)} vs ${JSON.stringify(owner.body)}`);
    }
  });
}

test('the live lanes and turn-started stay 2xx for the own session, the cli token and the owner', async () => {
  for (const key of ['POST /api/stream', 'POST /api/thought', 'POST /api/turn-started']) {
    for (const principal of [SESSION_A, CLI, OWNER]) {
      const answer = await call(messagesRoutes(), key, { ...OWN, principal });
      assert.equal(answer.status, 200, `${key} ${principal.kind}: ${JSON.stringify(answer.body)}`);
    }
  }
});

for (const key of ['POST /api/stream', 'POST /api/thought', 'POST /api/activity']) {
  test(`${key} on its own row names a sub-agent run of its own conversation alone: 409, and B's timeline stays empty`, async () => {
    for (const principal of [SESSION_A, CLI, OWNER]) {
      const routes = messagesRoutes();
      for (const id of ['a', 'b']) {
        routes.db.prepare(`INSERT INTO subagent_runs (id, queue_message_id, conversation_id, status, started_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?)`)
          .run(`sr-${id}`, `q-${id}`, `conv-${id}`, NOW, NOW);
      }
      const entries = (run) => routes.db.prepare('SELECT COUNT(*) AS n FROM subagent_timeline WHERE run_id = ?').get(run).n;
      const body = { ...OWN.body, done: true, reasoningId: 'r-1' };
      const other = await call(routes, key, { ...OWN, body: { ...body, subagentRunId: 'sr-b' }, principal });
      assert.equal(other.status, 409, `${key} ${principal.kind}: ${JSON.stringify(other.body)}`);
      assert.equal(entries('sr-b'), 0, `${key} ${principal.kind}`);
      const own = await call(routes, key, { ...OWN, body: { ...body, subagentRunId: 'sr-a' }, principal });
      assert.equal(own.status, 200, `${key} ${principal.kind}: ${JSON.stringify(own.body)}`);
      assert.ok(entries('sr-a') > 0, `${key} ${principal.kind}: the own run gets its entry`);
    }
  });
}

test('POST /api/subagent-run puts a new run under a parent of its own conversation alone; B\'s record lists no foreign child', async () => {
  for (const principal of [SESSION_A, CLI, OWNER]) {
    const routes = messagesRoutes();
    const addRun = (id, conv, queue, parent = null) => routes.db.prepare(`INSERT INTO subagent_runs (id, queue_message_id, conversation_id, parent_subagent_id, status, started_at, updated_at) VALUES (?, ?, ?, ?, 'running', ?, ?)`)
      .run(id, queue, conv, parent, NOW, NOW);
    addRun('sr-a', 'conv-a', 'q-a');
    addRun('sr-b', 'conv-b', 'q-b');
    // A foreign child stored before the check: B's record still does not list it.
    addRun('sr-achild', 'conv-a', 'q-a', 'sr-b');
    const post = (subagentRunId, parentSubagentId) => call(routes, 'POST /api/subagent-run', {
      ...OWN, principal, body: { ...OWN.body, subagentRunId, parentSubagentId, displayName: 'Helper', status: 'running' },
    });
    const children = async (conv, run) => (await call(routes, 'GET /api/conversation/:conversationId/subagent/:subagentRunId', { params: { conversationId: conv, subagentRunId: run } })).body?.children?.map((c) => c.subagentRunId);
    const other = await post('sr-achild3', 'sr-b');
    assert.equal(other.status, 409, `${principal.kind}: ${JSON.stringify(other.body)}`);
    assert.equal(routes.db.prepare(`SELECT COUNT(*) AS n FROM subagent_runs WHERE id = 'sr-achild3'`).get().n, 0, principal.kind);
    assert.deepEqual(await children('conv-b', 'sr-b'), [], principal.kind);
    const own = await post('sr-achild2', 'sr-a');
    assert.equal(own.status, 200, `${principal.kind}: ${JSON.stringify(own.body)}`);
    assert.deepEqual(await children('conv-a', 'sr-a'), ['sr-achild2'], principal.kind);
  }
});

test('POST /api/image-operations/:operationId/execute: a session token runs its own conversation\'s operation alone', async () => {
  const key = 'POST /api/image-operations/:operationId/execute';
  assertRefused(await call(messagesRoutes(), key, { params: { operationId: 'op-b' }, principal: SESSION_A }), 'B');
  for (const principal of UNBOUND) assertRefused(await call(messagesRoutes(), key, { params: { operationId: 'op-a' }, principal }), 'unbound');
  for (const principal of [SESSION_A, CLI, OWNER]) {
    const answer = await call(messagesRoutes(), key, { params: { operationId: 'op-a' }, principal });
    assert.deepEqual(answer, { status: 'threw', body: 'stopped after the check' }, principal.kind);
  }
});

// The guard binds exactly the id the route reads: query, body and header each
// on their own, so one never hides another.
const ACTIVE = 'GET /api/control/active';
const hdr = (value) => ({ 'x-relay-session-id': value });
const SHADOWS = {
  'query under body': [ACTIVE, { headers: hdr('sid-a'), query: { sdkSessionId: 'sid-b' }, body: { sdkSessionId: 'sid-a' } }],
  'query under header': [ACTIVE, { headers: hdr('sid-a'), query: { sdkSessionId: 'sid-b' } }],
  'header under query': [ACTIVE, { headers: hdr('sid-b'), query: { sdkSessionId: 'sid-a' } }],
  'body under query': ['POST /api/stream', { headers: hdr('sid-a'), query: { conversationId: 'conv-a' }, body: { ...OWN.body, conversationId: 'conv-b' } }],
  'body under header': ['POST /api/stream', { headers: hdr('sid-a'), body: { ...OWN.body, sdkSessionId: 'sid-b' } }],
};
// Each of A's own ids given twice, in two forms: the route would read one.
const TWICE = {
  'query and body': [ACTIVE, { query: { sdkSessionId: 'sid-a' }, body: { sdkSessionId: 'conv-a' } }],
  'header and body': ['POST /api/stream', { headers: hdr('sid-a'), body: { ...OWN.body, sdkSessionId: 'conv-a' } }],
  'header and query': [ACTIVE, { headers: hdr('sid-a'), query: { sdkSessionId: 'conv-a' } }],
  'two queue rows': ['POST /api/stream', { headers: hdr('sid-a'), query: { messageId: 'q-a2' }, body: OWN.body }],
};

test('a body, query or header id never hides the one the route reads: 403, and B\'s Stop stays pending', async () => {
  for (const [form, [key, request]] of Object.entries(SHADOWS)) {
    const routes = messagesRoutes();
    assertRefused(await call(routes, key, { ...request, principal: SESSION_A }), form);
    assert.equal(routes.control('ctl-b'), 'pending', form);
  }
});

test('one id given twice with two values is refused with 400 before the route runs', async () => {
  for (const [form, [key, request]] of Object.entries(TWICE)) {
    const routes = messagesRoutes();
    routes.db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES ('q-a2', 'conv-a', 'prompt', 'pending', ?)`).run(NOW);
    const answer = await call(routes, key, { ...request, principal: SESSION_A });
    assert.equal(answer.status, 400, `${form}: ${JSON.stringify(answer.body)}`);
    assert.equal(routes.control('ctl-a'), 'pending', form);
  }
  // Once, in one form, A's own ids still act.
  assert.notEqual((await call(messagesRoutes(), ACTIVE, { headers: hdr('sid-a'), query: { sdkSessionId: 'sid-a' }, principal: SESSION_A })).status, 400);
});

function cardRoutes(register) {
  const fx = fixture();
  return capture(register, makeRouteDeps({
    db: fx.db,
    stmts: fx.stmts,
    io: { emit() {} },
    sameConversation: fx.sameConversation,
    uuidv4: () => crypto.randomUUID(),
    DEFAULT_RELAY_MODE: 'agent',
    formatRelayBoardRow: (row) => row,
  }));
}

for (const [key, register] of [['POST /api/relay-question', registerAskUserRoutes], ['POST /api/relay-board', registerRelayBoardRoutes]]) {
  test(`${key}: a session token opens a card on its own turn alone`, async () => {
    const card = { mode: 'agent', prompt: 'Which cache?', boardType: 'note', title: 'Cache', body: 'Reading the cache' };
    for (const [form, request] of Object.entries(OTHER_FORMS)) {
      assertRefused(await call(cardRoutes(register), key, { ...request, body: { ...card, ...request.body }, principal: SESSION_A }), form);
    }
    for (const principal of UNBOUND) assertRefused(await call(cardRoutes(register), key, { body: { ...card, ...OWN.body }, principal }), 'unbound');
    const owner = await call(cardRoutes(register), key, { body: { ...card, ...OWN.body } });
    assert.ok(owner.status === 200 || owner.status === 'threw' || owner.status < 500, JSON.stringify(owner));
    for (const principal of [SESSION_A, CLI]) {
      assert.equal((await call(cardRoutes(register), key, { body: { ...card, ...OWN.body }, principal })).status, owner.status, principal.kind);
    }
  });
}

function cloudRoutes() {
  const fx = fixture();
  const reports = [];
  return {
    reports,
    routes: capture(registerClaudeCloudRoutes, {
      auth: (_req, _res, next) => next(),
      stmts: fx.stmts,
      sameConversation: fx.sameConversation,
      claudeCloudSessionService: {
        recordWorkerReport: (body) => { reports.push(body); return { ok: true, cloud: { sessionId: 'cse_example' } }; },
        describeStoredBinding: () => ({ ok: true, sessionId: 'cse_example', lastSequence: 3 }),
      },
    }),
  };
}

test('claude-cloud-session: a session token reports and reads its own binding alone', async () => {
  const post = 'POST /api/claude-cloud-session';
  const get = 'GET /api/claude-cloud-session';
  for (const [form, request] of Object.entries(OTHER_FORMS)) {
    const cloud = cloudRoutes();
    assertRefused(await call(cloud.routes, post, { ...request, body: { cloudSessionId: 'cse_example', ...request.body }, principal: SESSION_A }), form);
    assert.equal(cloud.reports.length, 0);
  }
  for (const query of [{ conversationId: 'conv-b' }, { sdkSessionId: 'sid-b' }, {}]) {
    assertRefused(await call(cloudRoutes().routes, get, { query, principal: SESSION_A }), JSON.stringify(query));
  }
  // A body of A's own ids under B's query: refused, and B's binding is not read out.
  for (const [query, body] of [[{ conversationId: 'conv-b' }, { conversationId: 'conv-a' }], [{ sdkSessionId: 'sid-b' }, { sdkSessionId: 'sid-a' }]]) {
    const answer = await call(cloudRoutes().routes, get, { query, body, principal: SESSION_A });
    assertRefused(answer, `shadow ${JSON.stringify(query)}`);
    assert.equal(answer.body?.sessionId, undefined);
  }
  for (const principal of UNBOUND) assertRefused(await call(cloudRoutes().routes, get, { query: { conversationId: 'conv-a' }, principal }), 'unbound');
  for (const principal of [SESSION_A, CLI, OWNER]) {
    assert.equal((await call(cloudRoutes().routes, post, { body: { conversationId: 'conv-a', cloudSessionId: 'cse_example' }, principal })).status, 200);
    for (const query of [{ conversationId: 'conv-a' }, { sdkSessionId: 'sid-a' }]) {
      const answer = await call(cloudRoutes().routes, get, { query, principal });
      assert.deepEqual(answer, { status: 200, body: { ok: true, sessionId: 'cse_example', lastSequence: 3 } }, principal.kind);
    }
  }
});

function scheduleRoutes() {
  const fx = fixture();
  const service = createRelayScheduleService({ db: fx.db, stmts: fx.stmts, logger: { log() {}, warn() {} } });
  const ids = Object.fromEntries(['a', 'b'].map((id) => [id, service.create({ conversationId: `conv-${id}`, createdBy: `conv-${id}`, text: 'check the cache', everyMinutes: 60 }).id]));
  const routes = capture(registerRelayScheduleRoutes, { auth: (_req, _res, next) => next(), relayScheduleService: service, remoteRelayInbound: { listRelays: () => [], inboundEnabled: () => true } });
  return { service, ids, routes };
}

test('DELETE /api/relay-schedules/:id: a session token ends its own conversation\'s schedules alone', async () => {
  const key = 'DELETE /api/relay-schedules/:id';
  const fx = scheduleRoutes();
  assert.equal((await call(fx.routes, key, { params: { id: fx.ids.b }, principal: SESSION_A })).status, 404);
  for (const principal of UNBOUND) assertRefused(await call(fx.routes, key, { params: { id: fx.ids.b }, principal }), 'unbound');
  assert.equal(fx.service.listActive().length, 2);
  assert.equal((await call(fx.routes, key, { params: { id: fx.ids.a }, principal: SESSION_A })).status, 200);
  for (const principal of [CLI, OWNER]) {
    const other = scheduleRoutes();
    assert.equal((await call(other.routes, key, { params: { id: other.ids.b }, principal })).status, 200, principal.kind);
  }
});

test('DELETE /api/relay-schedules/:id: a step token and a pipeline step\'s call end their own conversation\'s schedules alone', async () => {
  const key = 'DELETE /api/relay-schedules/:id';
  for (const principal of [{ kind: 'step', conversationId: 'conv-a', via: 'bearer' }, { kind: 'internal', origin: 'pipelines', conversationId: 'conv-a' }]) {
    const fx = scheduleRoutes();
    assert.equal((await call(fx.routes, key, { params: { id: fx.ids.b }, principal })).status, 404, principal.kind);
    assertRefused(await call(fx.routes, key, { params: { id: fx.ids.b }, principal: { ...principal, conversationId: '' } }), `${principal.kind} unbound`);
    assert.equal(fx.service.listActive().length, 2, principal.kind);
    assert.equal((await call(fx.routes, key, { params: { id: fx.ids.a }, principal })).status, 200, principal.kind);
  }
  const fx = scheduleRoutes();
  assert.equal((await call(fx.routes, key, { params: { id: fx.ids.b }, principal: { kind: 'internal' } })).status, 200, 'the relay\'s own call');
});

function subscriptionRoutes() {
  const watchers = { 'sub-a': 'conv-a', 'sub-b': 'conv-b' };
  const ended = [];
  const relayEventService = {
    isAvailable: () => true,
    unsubscribe: ({ watcherConversationId = '', subscriptionId }) => {
      if (!watchers[subscriptionId] || (watcherConversationId && watchers[subscriptionId] !== watcherConversationId)) {
        throw new RelayEventError('notFound', `No active subscription ${subscriptionId}`);
      }
      ended.push(subscriptionId);
      return [{ id: subscriptionId }];
    },
  };
  const routes = capture(registerRelayEventRoutes, { auth: (_req, _res, next) => next(), relayEventService, remoteRelayInbound: { listRelays: () => [], inboundEnabled: () => true } });
  return { ended, routes };
}

test('DELETE /api/relay-events/subscriptions/:id: a session token ends its own conversation\'s subscriptions alone', async () => {
  const key = 'DELETE /api/relay-events/subscriptions/:id';
  const fx = subscriptionRoutes();
  assert.equal((await call(fx.routes, key, { params: { id: 'sub-b' }, principal: SESSION_A })).status, 404);
  for (const principal of UNBOUND) assertRefused(await call(fx.routes, key, { params: { id: 'sub-b' }, principal }), 'unbound');
  assert.deepEqual(fx.ended, []);
  assert.equal((await call(fx.routes, key, { params: { id: 'sub-a' }, principal: SESSION_A })).status, 200);
  for (const principal of [CLI, OWNER]) assert.equal((await call(fx.routes, key, { params: { id: 'sub-b' }, principal })).status, 200, principal.kind);
  assert.deepEqual(fx.ended, ['sub-a', 'sub-b', 'sub-b']);
});

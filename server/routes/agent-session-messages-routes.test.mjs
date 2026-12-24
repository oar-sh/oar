import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { makeRouteDeps, captureRoutes, invokeRoute } from './messages-routes-test-harness.mjs';
import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createClaudeBillingSwitchService } from '../services/claude-billing-switch-service.mjs';
import { createClaudeApiUsageService } from '../services/claude-api-usage-service.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal, peerPrincipal } from '../services/relay-principal-test-harness.mjs';
import { markRemoteRelayLoopbackRequest } from '../services/remote-relay-inbound.mjs';
import { relayPromptPrefixTextsForTests } from '../services/relay-prompt-sanitizer.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';

// The turn controls, the billing route and the /compact command of POST
// /api/message: an agent token's own request reaches its own session and the
// sessions it started, no other (agent-session-reach.mjs). The person, the
// relay_tool loopback, internal calls and paired relays are unchanged.
// Titles and ids are fictional.

const RELAY_TOOL = AUTH_ERROR_CODES.relayToolRequired;
const PERSON = AUTH_ERROR_CODES.personRequired;
const MODEL = 'claude-sonnet-5-5';
const NOW = '2026-12-01T09:00:00.000Z';
const WHEEL = 'conv-wheel';
const SLIP = 'conv-slip';
const KILN = 'conv-kiln';
const LOCAL_ORIGIN = (conversationId) => JSON.stringify({ relayId: 'relay-id-self', relayName: 'studio', conversationId, hops: 0, local: true });
const PAIRED_ORIGIN = (conversationId) => JSON.stringify({ relayId: 'relay-id-glaze', relayName: 'glaze', conversationId, hops: 1 });
const GLAZE = { id: 'r-glaze', relayId: 'relay-id-glaze', name: 'glaze', url: 'https://relay-b.example.test', epoch: 0 };

function snapshot(db) {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all();
  return JSON.stringify(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
}

function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  // The agent's own chat, one it started here, and one a paired relay's
  // agent started under the same conversation id (not this relay's own).
  for (const [id, origin] of [[WHEEL, null], [SLIP, LOCAL_ORIGIN(WHEEL)], [KILN, PAIRED_ORIGIN(WHEEL)]]) {
    db.prepare(`
      INSERT INTO conversations (id, title, sdk_session_id, status, archived, origin_json, created_at, updated_at)
      VALUES (?, ?, ?, 'active', 0, ?, ?, ?)
    `).run(id, `Chat ${id}`, `sdk-${id}`, origin, NOW, NOW);
    db.prepare(`
      INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, status, created_at, last_used_at)
      VALUES (?, ?, ?, 'isolated', ?, ?, 'claude', ?, 'active', ?, ?)
    `).run(`rs-${id}`, id, `sdk-${id}`, `key-${id}`, MODEL, MODEL, NOW, NOW);
  }
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  const emitted = [];
  const controls = [];
  const compacted = [];
  const claudeSettings = { enabled: true, model: MODEL, models: [MODEL], availableModels: [MODEL], effortsByModel: {} };
  const claudeApiSettings = { enabled: true, configured: true, model: MODEL, models: [MODEL], availableModels: [MODEL], effortsByModel: {} };
  const emit = (event, payload) => emitted.push({ event, payload });
  const deps = makeRouteDeps({
    db,
    stmts,
    io: { emit, volatile: { emit } },
    uuidv4: () => crypto.randomUUID(),
    ts: () => new Date().toISOString(),
    MAX_UPLOAD_ATTACHMENTS: 4,
    ensureSessionId: () => 'client-1',
    DEFAULT_RELAY_MODE: 'agent',
    configuredConversationSessionMode: 'isolated',
    collectReferenceAttachmentsFromText: () => ({ attachments: [], skipped: 0 }),
    attachmentSummary: () => '',
    linkUploadReferences: () => {},
    maybeApplyWorkspaceRootFromMessage: () => ({ attempted: false, changed: false }),
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    getClaudeProviderSettings: () => claudeSettings,
    getClaudeApiProviderSettings: () => claudeApiSettings,
    resolveRequestedReasoningEffort: (_model, effort) => ({ ok: true, effort: effort || null, supported: ['none'] }),
    workspaceRootPayload: () => ({}),
    queueCounts: () => ({ pendingCount: 0, processingCount: 0 }),
    emitToClientsExceptSessionId: emit,
    claudeBillingSwitchService: createClaudeBillingSwitchService({
      db, stmts, emit, getClaudeProviderSettings: () => claudeSettings, getClaudeApiProviderSettings: () => claudeApiSettings, logger: { log() {}, warn() {} },
    }),
    claudeApiUsageService: createClaudeApiUsageService({ db, timeZone: 'UTC', logger: { log() {}, warn() {} } }),
    claudeCloudSessionService: { unarchiveSessionInBackground: () => false },
    sendWorkerControl: (sessionId, control) => { controls.push([sessionId, control]); return true; },
    createCompactedConversation: (id) => {
      compacted.push(id);
      return { sourceConversationId: id, targetConversationId: `${id}-next`, runtimeSessionId: 'rs-next', summarySeed: 'The kiln log so far.' };
    },
    runtimeState: {},
    remoteRelayInbound: { inboundEnabled: () => true },
  });
  const routes = captureRoutes(deps);
  const call = (method, routePath, { body = {}, params = {}, principal, loopback = false } = {}) => invokeRoute(routes, method, routePath, {
    body,
    params,
    // The loopback carries the calling agent's token: here one of another conversation.
    principal: loopback ? agentPrincipal('conv-elsewhere') : principal,
    prepare: loopback ? (req) => markRemoteRelayLoopbackRequest(req) : null,
  });
  const queueRow = async (conversationId) => {
    const sent = await call('POST', '/api/message', { body: { clientId: 'client-1', conversationId, text: `Throw a bowl ${crypto.randomUUID()}`, model: MODEL, relayMode: 'agent' } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    return sent.body.messageId;
  };
  const billing = (id) => db.prepare('SELECT provider_type FROM runtime_sessions WHERE conversation_id = ?').get(id)?.provider_type;
  const state = () => [snapshot(db), emitted.length, controls.length, compacted.length];
  return { db, emitted, controls, compacted, call, queueRow, billing, state };
}

// One route each: the refusal's code, the request, what to set up first and
// how to see that it did its work (null: an answer of 200 is the work).
const ROUTES = [
  {
    name: 'stop a turn',
    group: 'stop',
    code: RELAY_TOOL,
    request: (id) => ['POST', '/api/conversation/:conversationId/cancel-turn', { params: { conversationId: id }, body: {} }],
    did: (fx, _id, answer) => answer.body?.ok === true && typeof answer.body.acknowledgement === 'string',
  },
  {
    name: 'stop a queued turn',
    group: 'stop',
    code: RELAY_TOOL,
    prepare: async (fx, id) => { fx.queued = await fx.queueRow(id); },
    request: (id, fx) => ['POST', '/api/conversation/:conversationId/cancel-queued-turn', { params: { conversationId: id }, body: { messageId: fx.queued } }],
    did: (fx) => fx.db.prepare('SELECT status FROM queue WHERE id = ?').get(fx.queued)?.status !== 'pending',
  },
  {
    name: 'stop a sub-agent',
    group: 'person-only',
    code: PERSON,
    request: (id) => ['POST', '/api/conversation/:conversationId/subagent/:subagentRunId/cancel', { params: { conversationId: id, subagentRunId: 'run-glaze' }, body: {} }],
    did: (_fx, _id, answer) => answer.body?.ok === true,
  },
  {
    name: 'stop a background task',
    group: 'person-only',
    code: PERSON,
    request: (id) => ['POST', '/api/conversation/:conversationId/background-task/:taskId/stop', { params: { conversationId: id, taskId: 'task-trim' } }],
    did: (fx, id) => fx.controls.some(([session, control]) => session === `sdk-${id}` && control.type === 'stop_background_task'),
  },
  {
    name: 'switch the billing',
    group: 'billing',
    code: RELAY_TOOL,
    request: (id) => ['POST', '/api/conversation/:id/billing', { params: { id }, body: { to: 'claude-api' } }],
    did: (fx, id) => fx.billing(id) === 'claude-api',
  },
  {
    name: 'switch the billing with a message',
    group: 'billing',
    code: RELAY_TOOL,
    // A prompt: an agent token sends it only through relay_tool send (agent-direct-send.test.mjs).
    prompts: true,
    request: (id) => ['POST', '/api/conversation/:id/billing', { params: { id }, body: { to: 'claude-api', message: { clientId: 'client-1', text: 'on the key now', model: MODEL, relayMode: 'agent' } } }],
    did: (fx, id) => fx.billing(id) === 'claude-api' && fx.db.prepare('SELECT COUNT(*) AS n FROM queue WHERE conversation_id = ?').get(id).n === 1,
  },
  {
    name: '/compact sent as a message',
    group: 'person-only',
    code: PERSON,
    request: (id) => ['POST', '/api/message', { body: { clientId: 'client-1', conversationId: id, text: '/compact', model: MODEL, relayMode: 'agent' } }],
    did: (fx, id) => fx.compacted.includes(id),
  },
];

async function hit(fx, route, id, options = {}) {
  await route.prepare?.(fx, id);
  const [method, routePath, request] = route.request(id, fx);
  return fx.call(method, routePath, { ...request, ...options });
}

for (const route of ROUTES) {
  test(`${route.name}: an agent token on another session is refused before anything`, async () => {
    // The started chat's agent on its parent, the parent's agent on a chat a
    // paired relay's agent of the same id started, the cli token on any.
    for (const [id, principal] of [[WHEEL, agentPrincipal(SLIP)], [KILN, agentPrincipal(WHEEL)], [SLIP, CLI_AGENT_PRINCIPAL]]) {
      const fx = boot();
      await route.prepare?.(fx, id);
      const before = fx.state();
      const [method, routePath, request] = route.request(id, fx);
      const refused = await fx.call(method, routePath, { ...request, principal });
      assert.equal(refused.status, 403, `${id}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.code, route.code);
      assert.equal(refused.body.session, id);
      assert.doesNotMatch(JSON.stringify(refused.body), /Chat conv-/, 'names no title');
      assert.deepEqual(fx.state(), before, `${id}: no write, no event, no control`);
    }
  });

  test(`${route.name}: an agent token on its own session and on one it started is let through${route.prompts ? ' by relay_tool send, refused directly' : ''}`, async () => {
    for (const [id, caller] of [[WHEEL, WHEEL], [SLIP, SLIP], [SLIP, WHEEL]]) {
      if (route.prompts) {
        const fx = boot();
        const before = fx.state();
        const direct = await hit(fx, route, id, { principal: agentPrincipal(caller) });
        assert.equal(direct.status, 403, `${caller} on ${id}: ${JSON.stringify(direct.body)}`);
        assert.equal(direct.body.code, RELAY_TOOL);
        assert.deepEqual(fx.state(), before, `${caller} on ${id}: nothing switched or queued`);
      }
      const fx = boot();
      const answer = await hit(fx, route, id, { principal: agentPrincipal(caller), loopback: route.prompts === true });
      assert.equal(answer.status, 200, `${caller} on ${id}: ${JSON.stringify(answer.body)}`);
      assert.equal(route.did(fx, id, answer), true, `${caller} on ${id}`);
    }
  });
}

const FREE_CALLERS = {
  person: {},
  loopback: { loopback: true },
  internal: { principal: { kind: 'internal' } },
};
for (const group of ['stop', 'billing', 'person-only']) {
  const route = ROUTES.find((candidate) => candidate.group === group);
  for (const [who, options] of Object.entries(FREE_CALLERS)) {
    test(`${group} (${route.name}): ${who} acts on any session as before`, async () => {
      const fx = boot();
      const answer = await hit(fx, route, KILN, options);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.equal(route.did(fx, KILN, answer), true);
    });
  }
}

test('a paired relay\'s key meets none of this: every route answers it as before', async () => {
  for (const route of ROUTES) {
    const fx = boot();
    const answer = await hit(fx, route, KILN, { principal: peerPrincipal(GLAZE) });
    assert.doesNotMatch(JSON.stringify(answer.body), /neither this agent's own session/, route.name);
  }
});

// The command is recognised by the send's own test, so the gate sees every
// form the handler takes as /compact, and none it does not.
test('/compact on another session: every form the send takes as the command is refused, nothing else is', async () => {
  const forms = ['/compact', ' /COMPACT ', '/Compact\n', '\t/compact\t'];
  for (const text of forms) {
    const fx = boot();
    const before = fx.state();
    const refused = await fx.call('POST', '/api/message', { body: { clientId: 'client-1', conversationId: WHEEL, text, model: MODEL, relayMode: 'agent' }, principal: agentPrincipal(SLIP) });
    assert.equal(refused.status, 403, JSON.stringify(text));
    assert.equal(refused.body.code, PERSON);
    assert.deepEqual(fx.state(), before, JSON.stringify(text));
    // The same form on its own session compacts.
    const own = await fx.call('POST', '/api/message', { body: { clientId: 'client-1', conversationId: SLIP, text, model: MODEL, relayMode: 'agent' }, principal: agentPrincipal(SLIP) });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.deepEqual(fx.compacted, [SLIP]);
  }
  // Not the command: a send like any other, left to the send's rules (no compaction refusal here).
  for (const text of ['/compact now', 'please /compact', '/compacted']) {
    const fx = boot();
    const answer = await fx.call('POST', '/api/message', { body: { clientId: 'client-1', conversationId: SLIP, text, model: MODEL, relayMode: 'agent' }, principal: agentPrincipal(WHEEL) });
    assert.notEqual(answer.body?.command, 'compact', text);
    assert.deepEqual(fx.compacted, [], text);
    assert.doesNotMatch(JSON.stringify(answer.body), /neither this agent's own session/, text);
  }
});

// A send while a turn runs is queued behind it or steered into it by the
// worker; the relay tells the two apart only later, so the command's test
// runs on both alike, a Resend of a cut-off steer included.
test('/compact on another session is refused while a turn runs (queued or steered) and as a Resend', async () => {
  const fx = boot();
  const running = await fx.queueRow(WHEEL);
  fx.db.prepare(`UPDATE queue SET status = 'processing' WHERE id = ?`).run(running);
  await fx.queueRow(WHEEL);
  const before = fx.state();
  for (const extra of [{}, { resendOfMessageId: running }]) {
    const refused = await fx.call('POST', '/api/message', { body: { clientId: 'client-1', conversationId: WHEEL, text: '/compact', model: MODEL, relayMode: 'agent', ...extra }, principal: agentPrincipal(SLIP) });
    assert.equal(refused.status, 403, JSON.stringify(extra));
  }
  assert.deepEqual(fx.state(), before);
});

test('/compact wrapped in the relay\'s prompt context is the command and is refused on another session', async () => {
  const wrappings = [
    `${relayPromptPrefixTextsForTests('agent')[0]}\n\n/compact`,
    '<current_datetime>2026-12-01 09:00</current_datetime>\n/compact',
  ];
  for (const text of wrappings) {
    const fx = boot();
    const before = fx.state();
    const refused = await fx.call('POST', '/api/message', { body: { clientId: 'client-1', conversationId: WHEEL, text, model: MODEL, relayMode: 'agent' }, principal: agentPrincipal(SLIP) });
    assert.equal(refused.status, 403, text);
    assert.equal(refused.body.code, PERSON);
    assert.deepEqual(fx.state(), before);
    const own = await fx.call('POST', '/api/message', { body: { clientId: 'client-1', conversationId: SLIP, text, model: MODEL, relayMode: 'agent' }, principal: agentPrincipal(SLIP) });
    assert.equal(own.body?.command, 'compact', text);
  }
});

test('the billing route: an agent names its own session by its sdk session id and the resolved row is switched', async () => {
  const fx = boot();
  const answer = await fx.call('POST', '/api/conversation/:id/billing', { params: { id: `sdk-${SLIP}` }, body: { to: 'claude-api' }, principal: agentPrincipal(SLIP) });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.conversationId, SLIP);
  assert.equal(fx.billing(SLIP), 'claude-api');
});

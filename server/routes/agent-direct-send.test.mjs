import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

import { makeRouteDeps, captureRoutes, invokeRoute } from './messages-routes-test-harness.mjs';
import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal } from '../services/relay-principal-test-harness.mjs';
import { AGENT_DIRECT_SEND_RULES, setAgentSessionRefusalLogger } from '../services/agent-session-reach.mjs';
import { writeConversationTools } from '../services/session-tools-service.mjs';
import { AUTH_ERROR_CODES, agentDirectSendRefusal } from '../../shared/relay-route-policy.mjs';
import { HOST_SCRIPT_MESSAGE_KIND } from '../../shared/relay-events.mjs';

// An agent token's own POST /api/message: a prompt goes through relay_tool
// send, where the loop guard, the hop and rate limits, the ask-mode card and
// the model check apply. The direct send is refused before anything changes:
// no queue row, no message, no model rewrite, no unarchive, no stored image.
// Three rules (AGENT_DIRECT_SEND_RULES) would let some through; all are off.
// The worker's report of its native session id names its own conversation.
// Titles, ids and folders are fictional.

const MODEL = 'claude-sonnet-5-5';
const OTHER_MODEL = 'claude-opus-5-6';
const NOW = '2026-12-01T09:00:00.000Z';
const WHEEL = 'conv-wheel';
const SLIP = 'conv-slip';
const KILN = 'conv-kiln';
const LOCAL_ORIGIN = (conversationId) => JSON.stringify({ relayId: 'relay-id-self', relayName: 'studio', conversationId, hops: 0, local: true });

function boot({ rules, archived = [], relayToolOff = [] } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  // The agent's own chat, one it started here, and one it has nothing to do with.
  for (const [id, origin] of [[WHEEL, null], [SLIP, LOCAL_ORIGIN(WHEEL)], [KILN, null]]) {
    db.prepare(`
      INSERT INTO conversations (id, title, sdk_session_id, status, archived, origin_json, created_at, updated_at)
      VALUES (?, ?, ?, 'active', ?, ?, ?, ?)
    `).run(id, `Chat ${id}`, id, archived.includes(id) ? 1 : 0, origin, NOW, NOW);
    db.prepare(`
      INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, status, created_at, last_used_at)
      VALUES (?, ?, ?, 'isolated', ?, ?, 'claude', ?, 'active', ?, ?)
    `).run(`rs-${id}`, id, id, `key-${id}`, MODEL, MODEL, NOW, NOW);
  }
  for (const id of relayToolOff) writeConversationTools(db, id, { relay_tool: false });
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  const emitted = [];
  const emit = (event, payload) => emitted.push({ event, payload });
  const stored = [];
  const billingCalls = [];
  const compacted = [];
  const claudeSettings = { enabled: true, model: MODEL, models: [MODEL, OTHER_MODEL], availableModels: [MODEL, OTHER_MODEL], effortsByModel: {} };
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
    createCompactedConversation: (id) => {
      compacted.push(id);
      return null;
    },
    persistUploadBuffer: (bytes, meta) => {
      stored.push(meta);
      return { id: `upl-${stored.length}`, sha256: 'f'.repeat(64), size: bytes.length, ...meta };
    },
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    getClaudeProviderSettings: () => claudeSettings,
    getClaudeApiProviderSettings: () => claudeSettings,
    resolveRequestedReasoningEffort: (_model, effort) => ({ ok: true, effort: effort || null, supported: ['none'] }),
    workspaceRootPayload: () => ({}),
    queueCounts: () => ({ pendingCount: 0, processingCount: 0 }),
    emitToClientsExceptSessionId: emit,
    claudeCloudSessionService: { unarchiveSessionInBackground: () => false },
    claudeBillingSwitchService: {
      checkSwitch: ({ to }) => ({ ok: true, to }),
      switchBilling: (args) => {
        billingCalls.push(args);
        return { ok: true };
      },
    },
    sendWorkerControl: () => true,
    runtimeState: {},
    remoteRelayInbound: { inboundEnabled: () => true },
    ...(rules ? { agentDirectSendRules: rules } : {}),
  });
  const routes = captureRoutes(deps);
  const asExpress = (routePath) => (req) => Object.assign(req, { method: 'POST', route: { path: routePath } });
  const send = (conversationId, body, principal) => invokeRoute(routes, 'POST', '/api/message', {
    principal,
    prepare: asExpress('/api/message'),
    body: { clientId: 'client-1', conversationId, model: MODEL, relayMode: 'agent', ...body },
  });
  const billing = (conversationId, body, principal) => invokeRoute(routes, 'POST', '/api/conversation/:id/billing', {
    principal,
    params: { id: conversationId },
    prepare: asExpress('/api/conversation/:id/billing'),
    body,
  });
  const nativeSession = (body, principal) => invokeRoute(routes, 'POST', '/api/claude-native-session', { principal, body });
  const count = (table, id) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE conversation_id = ?`).get(id).n;
  const runtime = (id) => db.prepare('SELECT model, provider_model AS providerModel, claude_native_session_id AS native FROM runtime_sessions WHERE conversation_id = ?').get(id);
  const archivedFlag = (id) => db.prepare('SELECT archived FROM conversations WHERE id = ?').get(id).archived;
  return { db, emitted, stored, billingCalls, compacted, send, billing, nativeSession, count, runtime, archivedFlag };
}

function captureRefusalLines() {
  const lines = [];
  const before = setAgentSessionRefusalLogger({ warn: (line) => lines.push(line) });
  return { lines, restore: () => setAgentSessionRefusalLogger(before) };
}

test('the three rules that would let an agent token send directly are all off', () => {
  assert.deepEqual({ ...AGENT_DIRECT_SEND_RULES }, { whileRelayToolOff: false, cliToken: false, ownSession: false });
  assert.ok(Object.isFrozen(AGENT_DIRECT_SEND_RULES));
});

test('the refusal names relay_tool send, the session, and that nothing was sent', () => {
  const refusal = agentDirectSendRefusal(KILN);
  assert.deepEqual(Object.keys(refusal), ['ok', 'code', 'session', 'error']);
  assert.equal(refusal.ok, false);
  assert.equal(refusal.code, AUTH_ERROR_CODES.relayToolRequired);
  assert.equal(refusal.session, KILN);
  assert.match(refusal.error, /relay_tool send/);
  assert.match(refusal.error, /does not prompt itself/);
  assert.match(refusal.error, /Nothing was sent\.$/);
  assert.equal(agentDirectSendRefusal('a b<c>').session, 'abc');
  assert.equal(agentDirectSendRefusal('').session, 'unknown');
});

for (const [who, id, principal, label] of [
  ['another session\'s agent, to a session it has nothing to do with', KILN, agentPrincipal(WHEEL), 'agent:conv-whe'],
  ['an agent, to a session it started', SLIP, agentPrincipal(WHEEL), 'agent:conv-whe'],
  ['an agent, to its own session', WHEEL, agentPrincipal(WHEEL), 'agent:conv-whe'],
  ['the cli token', KILN, CLI_AGENT_PRINCIPAL, 'agent:cli'],
]) {
  test(`a direct send by ${who}: 403 before any effect, one log line`, async () => {
    const fx = boot({ archived: [id] });
    const log = captureRefusalLines();
    try {
      const answer = await fx.send(id, {
        text: 'Glaze the second batch',
        model: OTHER_MODEL,
        imagePaths: ['/srv/studio/bowl.png'],
      }, principal);
      assert.equal(answer.status, 403, JSON.stringify(answer.body));
      assert.deepEqual(answer.body, agentDirectSendRefusal(id, { cli: principal === CLI_AGENT_PRINCIPAL }));
      assert.equal(fx.count('queue', id), 0);
      assert.equal(fx.count('messages', id), 0);
      assert.deepEqual(fx.runtime(id), { model: MODEL, providerModel: MODEL, native: null });
      assert.equal(fx.archivedFlag(id), 1);
      assert.equal(fx.stored.length, 0);
      assert.deepEqual(fx.emitted, []);
      assert.equal(log.lines.length, 1);
      assert.match(log.lines[0], /^\[auth\] agent session write refused: POST \/api\/message \(/);
      assert.ok(log.lines[0].includes(label), log.lines[0]);
    } finally {
      log.restore();
    }
  });
}

test('a session with relay_tool switched off does not prompt directly either', async () => {
  const fx = boot({ relayToolOff: [WHEEL] });
  for (const id of [KILN, SLIP, WHEEL]) {
    const answer = await fx.send(id, { text: 'Glaze the second batch' }, agentPrincipal(WHEEL));
    assert.equal(answer.status, 403, `${id}: ${JSON.stringify(answer.body)}`);
    assert.deepEqual(answer.body, agentDirectSendRefusal(id));
    assert.equal(fx.count('queue', id), 0);
  }
});

test('the person\'s send still goes into the queue', async () => {
  const fx = boot();
  const answer = await fx.send(KILN, { text: 'Glaze the second batch' }, undefined);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(fx.count('queue', KILN), 1);
  assert.equal(fx.count('messages', KILN), 1);
});

test('an agent\'s /compact of its own session is not a prompt and still goes through', async () => {
  const fx = boot();
  const answer = await fx.send(WHEEL, { text: '/compact' }, agentPrincipal(WHEEL));
  assert.deepEqual(fx.compacted, [WHEEL], JSON.stringify(answer.body));
  assert.notEqual(answer.body?.code, AUTH_ERROR_CODES.relayToolRequired);
});

test('the billing route with a message from an agent token: refused, the billing is not switched', async () => {
  const fx = boot();
  const answer = await fx.billing(WHEEL, { to: 'claude-api', by: 'agent', message: { text: 'Fire the kiln', model: MODEL, clientId: 'client-1', relayMode: 'agent' } }, agentPrincipal(WHEEL));
  assert.equal(answer.status, 403, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, agentDirectSendRefusal(WHEEL));
  assert.deepEqual(fx.billingCalls, []);
  assert.equal(fx.count('queue', WHEEL), 0);
});

test('the person\'s billing route with a message switches and sends', async () => {
  const fx = boot();
  const answer = await fx.billing(KILN, { to: 'claude-api', message: { text: 'Fire the kiln', model: MODEL, clientId: 'client-1', relayMode: 'agent' } }, undefined);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(fx.billingCalls.length, 1);
  assert.equal(fx.count('queue', KILN), 1);
});

// Each rule alone, so the owner's three choices change separately.
const ONLY = (key) => Object.freeze({ ...AGENT_DIRECT_SEND_RULES, [key]: true });

test('rule ownSession alone: an agent prompts its own session, not one it started nor another', async () => {
  const fx = boot({ rules: ONLY('ownSession') });
  assert.equal((await fx.send(WHEEL, { text: 'Wedge the clay' }, agentPrincipal(WHEEL))).status, 200);
  assert.equal(fx.count('queue', WHEEL), 1);
  assert.equal((await fx.send(SLIP, { text: 'Wedge the clay' }, agentPrincipal(WHEEL))).status, 403);
  assert.equal((await fx.send(KILN, { text: 'Wedge the clay' }, agentPrincipal(WHEEL))).status, 403);
  assert.equal((await fx.send(KILN, { text: 'Wedge the clay' }, CLI_AGENT_PRINCIPAL)).status, 403);
});

test('rule cliToken alone: the cli token prompts a session, a session\'s token does not', async () => {
  const fx = boot({ rules: ONLY('cliToken') });
  assert.equal((await fx.send(KILN, { text: 'Wedge the clay' }, CLI_AGENT_PRINCIPAL)).status, 200);
  assert.equal(fx.count('queue', KILN), 1);
  assert.equal((await fx.send(WHEEL, { text: 'Wedge the clay' }, agentPrincipal(WHEEL))).status, 403);
  assert.equal((await fx.send(KILN, { text: 'Wedge the clay' }, agentPrincipal(WHEEL))).status, 403);
});

test('a direct send let through is a host script\'s: kind host-script, no origin, whatever the body claims; the person\'s has no kind', async () => {
  const fx = boot({ rules: ONLY('cliToken') });
  const row = (id) => fx.db.prepare('SELECT kind, origin_json AS origin FROM messages WHERE id = ?').get(id);
  const forged = await fx.send(KILN, {
    text: 'Wedge the clay',
    kind: 'board-followup',
    origin: { relayName: 'relay A', conversationId: 'conv-far', hops: 0 },
  }, CLI_AGENT_PRINCIPAL);
  assert.equal(forged.status, 200, JSON.stringify(forged.body));
  assert.deepEqual(row(forged.body.messageId), { kind: HOST_SCRIPT_MESSAGE_KIND, origin: null });
  const echo = fx.emitted.find((entry) => entry.event === 'user_message' && entry.payload.messageId === forged.body.messageId);
  assert.equal(echo.payload.message.kind, HOST_SCRIPT_MESSAGE_KIND);
  assert.equal('origin' in echo.payload.message, false);
  const typed = await fx.send(KILN, { text: 'Fire the kiln', kind: 'host-script' }, undefined);
  assert.equal(typed.status, 200, JSON.stringify(typed.body));
  assert.deepEqual(row(typed.body.messageId), { kind: null, origin: null });
  const own = fx.emitted.find((entry) => entry.event === 'user_message' && entry.payload.messageId === typed.body.messageId);
  assert.equal('kind' in own.payload.message, false);
});

test('rule whileRelayToolOff alone: only a session with relay_tool off prompts directly', async () => {
  const fx = boot({ rules: ONLY('whileRelayToolOff'), relayToolOff: [SLIP] });
  assert.equal((await fx.send(KILN, { text: 'Wedge the clay' }, agentPrincipal(SLIP))).status, 200);
  assert.equal(fx.count('queue', KILN), 1);
  assert.equal((await fx.send(KILN, { text: 'Wedge the clay' }, agentPrincipal(WHEEL))).status, 403);
  assert.equal((await fx.send(KILN, { text: 'Wedge the clay' }, CLI_AGENT_PRINCIPAL)).status, 403);
});

// POST /api/claude-native-session: the worker reports for the conversation of
// its --session-id, the one its token is bound to.
test('the native session id from the token of its own conversation is stored', async () => {
  const fx = boot();
  const answer = await fx.nativeSession({ conversationId: WHEEL, claudeNativeSessionId: 'native-wheel-2' }, agentPrincipal(WHEEL));
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(fx.runtime(WHEEL).native, 'native-wheel-2');
});

for (const [who, id, principal] of [
  ['another session\'s token', KILN, agentPrincipal(WHEEL)],
  ['the token of the session that started it', SLIP, agentPrincipal(WHEEL)],
  ['the cli token', KILN, CLI_AGENT_PRINCIPAL],
]) {
  test(`the native session id from ${who}: 403, nothing stored`, async () => {
    const fx = boot();
    const answer = await fx.nativeSession({ conversationId: id, claudeNativeSessionId: 'native-other' }, principal);
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.equal(answer.body.code, AUTH_ERROR_CODES.conversationMismatch);
    assert.equal(fx.runtime(id).native, null);
  });
}

test('the native session id from the person is stored', async () => {
  const fx = boot();
  const answer = await fx.nativeSession({ conversationId: KILN, claudeNativeSessionId: 'native-kiln' }, undefined);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(fx.runtime(KILN).native, 'native-kiln');
});

// The worker side of that rule, for first start, resume, compaction, a new
// SDK session id and a worker adopted after a restart: the id it reports is
// the --session-id it was started with, and its token is bound to the same
// id; only the native id changes.
test('a Claude worker reports the conversation it was started for, whatever its native id', () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const main = read('server/claude-worker/claude-session-worker-main.mjs');
  assert.match(main, /const sdkSessionId = /);
  assert.match(main, /loadAgentToken\(\{[^}]*conversationId: sdkSessionId/);
  const proc = read('server/claude-worker/claude-session-process.mjs');
  // The one caller of the route, and each of its calls passes sdkSessionId.
  assert.equal(proc.match(/'\/api\/claude-native-session'/g)?.length, 1);
  const reports = [...proc.matchAll(/(?<!function )persistNativeSessionId\(([^,)]+)/g)].map((m) => m[1].trim());
  assert.ok(reports.length >= 1, 'persistNativeSessionId is called');
  assert.deepEqual([...new Set(reports)], ['sdkSessionId']);
  assert.doesNotMatch(proc, /sdkSessionId\s*=[^=]/, 'sdkSessionId is never reassigned');
});

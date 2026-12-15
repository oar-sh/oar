import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import {
  dequeuePendingMessage,
  modelRequiredFence,
  registerMessagesWorkerClaimRoutes,
} from './messages-worker-claim-routes.mjs';
import { captureRoutes, invokeRoute } from './messages-routes-test-harness.mjs';
import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';

// The claim's model fence: a row with no model, of a chat with no model of
// its own (an old chat from before providers), fails at the claim with
// "Choose a model in ⚙", against the REAL schema and claim statements. No
// default model runs it, and a row of a chat with a model runs on that one.

const CONV = 'conv-model-1';
const SID = 'sid-model-1';
const NOW = '2026-12-15T12:00:00.000Z';

function boot({ runtimeModel = null, providerModel = null, preferredModel = null, rowModel = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, preferred_model, created_at, updated_at) VALUES (?, 'Old chat', ?, ?, ?, ?)`)
    .run(CONV, SID, preferredModel, NOW, NOW);
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, created_at, last_used_at)
    VALUES ('rs-1', ?, ?, 'rs-1', ?, 'github', ?, ?, ?)
  `).run(CONV, SID, runtimeModel, providerModel, NOW, NOW);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  stmts.upsertAppSetting.run('copilot_enabled', 'true', NOW);
  db.prepare(`
    INSERT INTO queue (id, conversation_id, runtime_session_id, text, model, status, timestamp, owner_sdk_session_id)
    VALUES ('q-1', ?, 'rs-1', 'hello', ?, 'pending', ?, ?)
  `).run(CONV, rowModel, NOW, SID);
  const row = (id) => db.prepare(`SELECT * FROM queue WHERE id = ?`).get(id);
  return { db, stmts, row };
}

test('modelRequiredFence: a row with no model of a chat with none is fenced; any model of the row or the chat lets it run', () => {
  const bare = boot();
  assert.deepEqual(modelRequiredFence({ stmts: bare.stmts, row: bare.row('q-1') }), { conversationId: CONV, messageId: 'q-1', reason: 'model-required' });
  for (const own of [{ rowModel: 'gpt-5.4-mini' }, { runtimeModel: 'gpt-5.4-mini' }, { providerModel: 'claude-sonnet-5' }, { preferredModel: 'gpt-5.4-mini' }]) {
    const app = boot(own);
    assert.equal(modelRequiredFence({ stmts: app.stmts, row: app.row('q-1') }), null, JSON.stringify(own));
  }
});

test('dequeuePendingMessage: a fenced row goes to onModelFence and is not claimed; without the handler it is claimed as before', () => {
  const app = boot();
  const fenced = [];
  const message = dequeuePendingMessage({ db: app.db, stmts: app.stmts, nowIso: NOW, requesterSessionId: SID, onModelFence: (fence) => fenced.push(fence) });
  assert.equal(message, null);
  assert.equal(app.row('q-1').status, 'pending', 'the claim itself fails nothing');
  assert.deepEqual(fenced, [{ conversationId: CONV, messageId: 'q-1', reason: 'model-required', requesterSessionId: SID }]);
  const plain = boot();
  assert.equal(dequeuePendingMessage({ db: plain.db, stmts: plain.stmts, nowIso: NOW, requesterSessionId: SID })?.id, 'q-1');
});

function pendingRoutes(app) {
  const events = [];
  const deps = {
    auth: (_req, _res, next) => next(),
    io: { emit: (event, payload) => events.push({ event, payload }) },
    db: app.db,
    stmts: app.stmts,
    touchCli: () => {},
    ts: () => '00:00:00.000',
    uuidv4: () => crypto.randomUUID(),
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    runtimeState: {},
    DEFAULT_RELAY_MODE: 'agent',
    normalizeRelayMode: (value) => String(value || '').trim().toLowerCase() || null,
    sessionWorkerRegistry: null,
    sessionWorkerSupervisor: null,
  };
  const shared = {
    claudeApiClaimCheck: null,
    onClaudeBillingFence: () => {},
    workersStateTheirKind: () => false,
    workerReplacementFence: null,
    readBridgeIdentity: () => ({ sessionId: SID }),
    emitSessionWorkerTelemetry: () => {},
    staleAttemptLog: { note() {} },
  };
  const routes = captureRoutes(deps, (expressApp, routeDeps) => registerMessagesWorkerClaimRoutes(expressApp, routeDeps, shared));
  return { routes, events };
}

test('GET /api/pending: a row of a chat with no model fails with "Choose a model in ⚙"; none runs on a default model', async () => {
  const app = boot();
  const { routes, events } = pendingRoutes(app);
  const { status, body } = await invokeRoute(routes, 'GET', '/api/pending');
  assert.equal(status, 200);
  assert.equal(body.message, null);
  const failed = app.row('q-1');
  assert.equal(failed.status, 'failed');
  assert.equal(JSON.parse(failed.response).code, 'CONVERSATION_MODEL_REQUIRED');
  const note = app.db.prepare(`SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant'`).get(CONV).text;
  assert.equal(note, 'This conversation has no model of its own, so this turn did not run. Choose a model in ⚙ and send the message again. Error code: relay.model-required.');
  assert.ok(events.some((entry) => entry.event === 'message_status' && entry.payload.status === 'failed'));
});

test('GET /api/pending: a row without a model runs on its chat\'s model', async () => {
  for (const [own, expected] of [[{ runtimeModel: 'gpt-5.2' }, 'gpt-5.2'], [{ preferredModel: 'gpt-5.1' }, 'gpt-5.1'], [{ rowModel: 'gpt-5.4', runtimeModel: 'gpt-5.2' }, 'gpt-5.4']]) {
    const app = boot(own);
    const { routes } = pendingRoutes(app);
    const { body } = await invokeRoute(routes, 'GET', '/api/pending');
    assert.equal(body.message?.id, 'q-1', JSON.stringify(own));
    assert.equal(body.message.model, expected, JSON.stringify(own));
    assert.equal(app.row('q-1').status, 'processing');
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { buildDequeuedRelayMessage, dequeuePendingMessage } from './messages-worker-claim-routes.mjs';
import { makeRouteDeps, captureRoutes, invokeRoute } from './messages-routes-test-harness.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createRelayEventService } from '../services/relay-event-service.mjs';
import { MAY_HAVE_RUN_STABLE_CODE } from '../services/turn-start-ledger.mjs';
import { applySchema } from '../db-schema.mjs';

// The relay's side of delivery, against the real routes and the real schema:
// what a worker reports of a turn it started (POST /api/turn-started) and the
// started-turn rule it feeds (no tool yet: run again; a tool had started:
// relay.may-have-run, no second run), the heartbeat's held results and its
// counted requeue, a result posted twice, and a turn's event written in the
// done mark's transaction.

const CONV = 'conv-delivery-1';
const WATCHER = 'conv-delivery-watcher';
const MODEL = 'claude-sonnet-5';
const NOW = '2026-01-01T00:00:00.000Z';
const LONG_AGO = '2025-12-31T00:00:00.000Z';

function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const id of [CONV, WATCHER]) {
    db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)`).run(id, id, id, NOW, NOW);
  }
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, status, created_at, last_used_at)
    VALUES ('rs-delivery-1', ?, ?, 'isolated', 'runtime-key-delivery', ?, 'claude', ?, 'active', ?, ?)
  `).run(CONV, CONV, MODEL, MODEL, NOW, NOW);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  const emitted = [];
  const io = { emit: (event, payload) => emitted.push({ event, payload }), volatile: { emit() {} } };
  const relayEventService = createRelayEventService({
    db, stmts, emit: () => {}, setTimer: () => ({}), clearTimer: () => {}, logger: { log() {}, warn() {} },
  });
  const deps = makeRouteDeps({
    db,
    stmts,
    io,
    relayEventService,
    uuidv4: () => crypto.randomUUID(),
    ts: () => new Date().toISOString(),
    MAX_UPLOAD_ATTACHMENTS: 4,
    MAX_REQUEUE_RETRIES: 5,
    ensureSessionId: () => 'client-delivery-1',
    DEFAULT_RELAY_MODE: 'agent',
    configuredConversationSessionMode: 'isolated',
    collectReferenceAttachmentsFromText: () => ({ attachments: [], skipped: 0 }),
    attachmentSummary: () => '',
    parseAttachments: (raw) => { try { return JSON.parse(raw || '[]') || []; } catch { return []; } },
    hydrateAttachment: (value) => value,
    linkUploadReferences: () => {},
    maybeApplyWorkspaceRootFromMessage: () => ({ attempted: false, changed: false }),
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    getClaudeProviderSettings: () => ({ enabled: true, model: MODEL, models: [MODEL] }),
    workspaceRootPayload: () => ({}),
    queueCounts: () => ({ pendingCount: 0, processingCount: 0 }),
    emitToClientsExceptSessionId: () => {},
    sanitizeActivityText: (value) => String(value || '').trim().slice(0, 4000),
    relayActivityForResponse: (responseId) => stmts.listActivityByResponse.all(responseId),
    addMsIso: (ms) => new Date(Date.now() + Math.max(0, Number(ms) || 0)).toISOString(),
    computeRetryDelayMs: () => 0,
    formatQuestionRow: (row) => ({ id: row.id }),
    runtimeState: {},
  });
  const routes = captureRoutes(deps);
  const post = (routePath, body) => invokeRoute(routes, 'POST', routePath, { body, headers: { 'x-relay-session-id': CONV } });
  const rowOf = (id) => db.prepare(`SELECT * FROM queue WHERE id = ?`).get(id);
  const assistantTexts = () => db.prepare(`SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY timestamp`).all(CONV).map((row) => row.text);
  return { db, stmts, deps, post, rowOf, assistantTexts, relayEventService, emitted };
}

async function enqueue(fx, text = 'hello') {
  const { status, body } = await fx.post('/api/message', { clientId: 'client-delivery-1', conversationId: CONV, text, model: MODEL, relayMode: 'agent' });
  assert.equal(status, 200, JSON.stringify(body));
  return body.messageId;
}

function claim(fx, nowIso = new Date(Date.now() + 60_000).toISOString()) {
  const row = dequeuePendingMessage({ db: fx.db, stmts: fx.stmts, nowIso, requesterSessionId: CONV });
  return row ? buildDequeuedRelayMessage({
    msg: row,
    stmts: fx.stmts,
    parseAttachments: fx.deps.parseAttachments,
    hydrateAttachment: fx.deps.hydrateAttachment,
    ensureRuntimeSessionBinding: fx.deps.ensureRuntimeSessionBinding,
    configuredConversationSessionMode: fx.deps.configuredConversationSessionMode,
    normalizeRelayMode: fx.deps.normalizeRelayMode,
    defaultRelayMode: fx.deps.DEFAULT_RELAY_MODE,
    defaultModel: MODEL,
  }) : null;
}

// The worker went quiet on the row: its last claim is long past the grace.
function quietSince(fx, id, at = LONG_AGO) {
  fx.db.prepare(`UPDATE queue SET owner_last_claimed_at = ?, processing_at = ? WHERE id = ?`).run(at, at, id);
}

test('turn-started: stores the start and the first tool for the current attempt, fenced like every worker write', async () => {
  const fx = boot();
  const id = await enqueue(fx);
  const delivered = claim(fx);
  assert.deepEqual((await fx.post('/api/turn-started', { messageId: id, attemptId: delivered.attemptId })).body, { ok: true });
  const started = fx.rowOf(id);
  assert.ok(started.started_at);
  assert.equal(started.tool_started_at, null);
  assert.deepEqual((await fx.post('/api/turn-started', { messageId: id, attemptId: delivered.attemptId, toolStarted: true })).body, { ok: true });
  assert.ok(fx.rowOf(id).tool_started_at);
  assert.equal(fx.rowOf(id).started_at, started.started_at, 'the first start stays');

  const stale = await fx.post('/api/turn-started', { messageId: id, attemptId: 'attempt-superseded', toolStarted: true });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, 'stale_attempt');
  assert.equal((await fx.post('/api/turn-started', { messageId: 'no-such-row' })).status, 404);
  assert.equal((await fx.post('/api/turn-started', {})).status, 400);
});

test('turn-started: a claim clears both, so a new attempt starts without them', async () => {
  const fx = boot();
  const id = await enqueue(fx);
  const first = claim(fx);
  await fx.post('/api/turn-started', { messageId: id, attemptId: first.attemptId, toolStarted: true });
  fx.db.prepare(`UPDATE queue SET status = 'pending', attempt_id = NULL, processing_at = NULL WHERE id = ?`).run(id);
  claim(fx, new Date(Date.now() + 120_000).toISOString());
  assert.equal(fx.rowOf(id).started_at, null);
  assert.equal(fx.rowOf(id).tool_started_at, null);
});

test('requeue: a turn that started but ran no tool goes back to the queue', async () => {
  const fx = boot();
  const id = await enqueue(fx);
  const delivered = claim(fx);
  await fx.post('/api/turn-started', { messageId: id, attemptId: delivered.attemptId });
  const { body } = await fx.post('/api/requeue', { messageId: id, attemptId: delivered.attemptId });
  assert.equal(body.terminal, undefined);
  assert.equal(fx.rowOf(id).status, 'pending');
  assert.deepEqual(fx.assistantTexts(), []);
});

test('requeue: once a tool had started the turn is not run again; it fails with relay.may-have-run', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const fx = boot();
  const id = await enqueue(fx);
  const delivered = claim(fx);
  await fx.post('/api/turn-started', { messageId: id, attemptId: delivered.attemptId, toolStarted: true });
  const { body } = await fx.post('/api/requeue', { messageId: id, attemptId: delivered.attemptId });
  assert.deepEqual(body, { ok: true, terminal: true, code: MAY_HAVE_RUN_STABLE_CODE });
  const row = fx.rowOf(id);
  assert.equal(row.status, 'failed');
  assert.equal(JSON.parse(row.response).stableCode, MAY_HAVE_RUN_STABLE_CODE);
  assert.match(fx.assistantTexts()[0], /may have run partly before its worker stopped \(tools had started\)\. Error code: relay\.may-have-run\. It was not run again; send it again if needed\./);
});

test('requeue: a requeue that says toolStarted is not run again even before the tool report arrived', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const fx = boot();
  const id = await enqueue(fx);
  const delivered = claim(fx);
  const { body } = await fx.post('/api/requeue', { messageId: id, attemptId: delivered.attemptId, toolStarted: true });
  assert.deepEqual(body, { ok: true, terminal: true, code: MAY_HAVE_RUN_STABLE_CODE });
  assert.equal(fx.rowOf(id).status, 'failed');
  assert.equal(JSON.parse(fx.rowOf(id).response).stableCode, MAY_HAVE_RUN_STABLE_CODE);
});

test('requeue: without a tool start, stored or said, the turn goes back to the queue', async () => {
  const fx = boot();
  const id = await enqueue(fx);
  const delivered = claim(fx);
  await fx.post('/api/turn-started', { messageId: id, attemptId: delivered.attemptId });
  const { body } = await fx.post('/api/requeue', { messageId: id, attemptId: delivered.attemptId, toolStarted: false });
  assert.notEqual(body.terminal, true);
  assert.equal(fx.rowOf(id).status, 'pending');
});

test('requeue: a steering-held hand-back of a turn whose tool had started is not run again', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const fx = boot();
  const id = await enqueue(fx);
  const delivered = claim(fx);
  await fx.post('/api/turn-started', { messageId: id, attemptId: delivered.attemptId, toolStarted: true });
  const { body } = await fx.post('/api/requeue', { messageId: id, attemptId: delivered.attemptId, class: 'steering-held' });
  assert.deepEqual(body, { ok: true, terminal: true, code: MAY_HAVE_RUN_STABLE_CODE });
  assert.equal(fx.rowOf(id).status, 'failed');
});

test('requeue: a steering-held hand-back without a tool start keeps its hold', async () => {
  const fx = boot();
  const id = await enqueue(fx);
  const delivered = claim(fx);
  const { body } = await fx.post('/api/requeue', { messageId: id, attemptId: delivered.attemptId, class: 'steering-held' });
  assert.deepEqual(body, { ok: true, held: true });
  assert.equal(fx.rowOf(id).status, 'pending');
});

test('heartbeat: a row whose result the worker holds is neither failed nor requeued, and keeps its lease', async () => {
  const fx = boot();
  const id = await enqueue(fx);
  const delivered = claim(fx);
  // Activity rows would make the idle heartbeat fail it as a started turn.
  fx.stmts.insertActivity.run(id, null, CONV, 'agent', 'Read file', NOW, null, null, null);
  quietSince(fx, id);
  const { status } = await fx.post('/api/heartbeat', { heldResultIds: [id] });
  assert.equal(status, 200);
  const row = fx.rowOf(id);
  assert.equal(row.status, 'processing');
  assert.equal(row.attempt_id, delivered.attemptId);
  assert.ok(row.owner_last_claimed_at > LONG_AGO, 'the lease was refreshed');
  assert.deepEqual(fx.assistantTexts(), []);
});

test('heartbeat: a held result is kept also while the worker runs another turn', async () => {
  const fx = boot();
  const id = await enqueue(fx);
  const delivered = claim(fx);
  quietSince(fx, id);
  const { status } = await fx.post('/api/heartbeat', { activeQueueMessageIds: ['q-another-turn'], heldResultIds: [id] });
  assert.equal(status, 200);
  const row = fx.rowOf(id);
  assert.equal(row.status, 'processing');
  assert.equal(row.attempt_id, delivered.attemptId);
  assert.equal(Number(row.retry_count || 0), 0);
});

test('heartbeat: a row the worker no longer lists is requeued and counts a retry', async () => {
  const fx = boot();
  const id = await enqueue(fx);
  const delivered = claim(fx);
  await fx.post('/api/turn-started', { messageId: id, attemptId: delivered.attemptId });
  quietSince(fx, id);
  await fx.post('/api/heartbeat', {});
  const row = fx.rowOf(id);
  assert.equal(row.status, 'pending');
  assert.equal(row.retry_count, 1);
});

test('heartbeat: a requeue past the retry budget fails the row instead', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const fx = boot();
  const id = await enqueue(fx);
  claim(fx);
  fx.db.prepare(`UPDATE queue SET retry_count = 4 WHERE id = ?`).run(id);
  quietSince(fx, id);
  await fx.post('/api/heartbeat', {});
  const row = fx.rowOf(id);
  assert.equal(row.status, 'failed');
  assert.equal(JSON.parse(row.response).stableCode, 'relay.recovery-limit');
});

test('heartbeat: a row whose tool had started fails with relay.may-have-run instead of a second run', async () => {
  const fx = boot();
  const id = await enqueue(fx);
  const delivered = claim(fx);
  await fx.post('/api/turn-started', { messageId: id, attemptId: delivered.attemptId, toolStarted: true });
  quietSince(fx, id);
  await fx.post('/api/heartbeat', { activeQueueMessageIds: ['another-row'] });
  const row = fx.rowOf(id);
  assert.equal(row.status, 'failed');
  assert.equal(JSON.parse(row.response).stableCode, MAY_HAVE_RUN_STABLE_CODE);
});

test('response: a result posted again for a done row answers 200 duplicate and adds no second reply', async () => {
  const fx = boot();
  const id = await enqueue(fx);
  const delivered = claim(fx);
  const body = { messageId: id, conversationId: CONV, text: 'the answer', model: MODEL, mode: 'agent', attemptId: delivered.attemptId };
  assert.deepEqual((await fx.post('/api/response', body)).body, { ok: true });
  const again = await fx.post('/api/response', body);
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.deepEqual(fx.assistantTexts(), ['the answer']);
});

test('response: the turn event is written in the done mark\'s transaction; a failed write takes both back, the retry lands both once', async () => {
  const fx = boot();
  fx.relayEventService.subscribe({ watcherConversationId: WATCHER, sessionIds: [CONV], events: ['turn_end'] });
  const id = await enqueue(fx);
  const delivered = claim(fx);
  const body = { messageId: id, conversationId: CONV, text: 'the answer', model: MODEL, mode: 'agent', attemptId: delivered.attemptId };
  // The write of the event fails the way a full disk fails it.
  fx.db.exec(`CREATE TEMP TRIGGER fail_event BEFORE INSERT ON relay_events BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;`);
  await assert.rejects(fx.post('/api/response', body), /database or disk is full/);
  assert.equal(fx.rowOf(id).status, 'processing', 'the done mark rolled back with the event');
  assert.deepEqual(fx.assistantTexts(), []);
  fx.db.exec(`DROP TRIGGER fail_event`);

  assert.deepEqual((await fx.post('/api/response', body)).body, { ok: true });
  const row = fx.rowOf(id);
  assert.equal(row.status, 'done');
  assert.equal(row.retry_count, 0);
  assert.deepEqual(fx.assistantTexts(), ['the answer']);
  const events = fx.db.prepare(`SELECT type, watcher_conversation_id FROM relay_events`).all();
  assert.deepEqual(events, [{ type: 'turn_end', watcher_conversation_id: WATCHER }]);
});

test('a failed relay-event row gives its events back, and the next flush delivers them in a fresh row', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const fx = boot();
  fx.relayEventService.subscribe({ watcherConversationId: WATCHER, sessionIds: [CONV], events: ['turn_end'] });
  const id = await enqueue(fx);
  const delivered = claim(fx);
  await fx.post('/api/response', { messageId: id, conversationId: CONV, text: 'the answer', model: MODEL, mode: 'agent', attemptId: delivered.attemptId });
  const first = fx.relayEventService.flush(WATCHER);
  assert.ok(first?.messageId);
  assert.equal(fx.db.prepare(`SELECT message_id FROM relay_events`).get().message_id, first.messageId);

  // The watcher's event row fails terminally (its worker's provider refused it).
  fx.db.prepare(`UPDATE queue SET status = 'processing', attempt_id = 'attempt-event-row' WHERE id = ?`).run(first.messageId);
  const failed = await invokeRoute(captureRoutes(fx.deps), 'POST', '/api/response', {
    body: { messageId: first.messageId, conversationId: WATCHER, text: 'refused', attemptId: 'attempt-event-row', terminalError: { code: 'provider-error', message: 'refused' } },
    headers: { 'x-relay-session-id': WATCHER },
  });
  assert.equal(failed.body.terminal, true);
  const released = fx.db.prepare(`SELECT delivered_at, message_id, release_count FROM relay_events`).get();
  assert.deepEqual(released, { delivered_at: null, message_id: null, release_count: 1 });

  const second = fx.relayEventService.flush(WATCHER);
  assert.ok(second?.messageId);
  assert.notEqual(second.messageId, first.messageId);
  assert.equal(fx.db.prepare(`SELECT message_id FROM relay_events`).get().message_id, second.messageId);
});

test('a relay-event row the user stopped keeps its events', async () => {
  const fx = boot();
  fx.relayEventService.subscribe({ watcherConversationId: WATCHER, sessionIds: [CONV], events: ['turn_end'] });
  const id = await enqueue(fx);
  const delivered = claim(fx);
  await fx.post('/api/response', { messageId: id, conversationId: CONV, text: 'the answer', model: MODEL, mode: 'agent', attemptId: delivered.attemptId });
  const first = fx.relayEventService.flush(WATCHER);
  const after = fx.relayEventService.releaseForFailedRowInTx(first.messageId, { code: 'turn-aborted' });
  after();
  assert.equal(fx.db.prepare(`SELECT message_id FROM relay_events`).get().message_id, first.messageId);
});

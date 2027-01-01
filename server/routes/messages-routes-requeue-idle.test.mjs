import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import {
  makeRouteDeps as baseRouteDeps,
  captureRoutes,
  invokeRoute,
} from './messages-routes-test-harness.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createSessionWorkerRegistry } from '../services/session-worker-registry-service.mjs';
import { applySchema } from '../db-schema.mjs';

// A requeue that ends the worker's turn without a response (a dropped
// continuation, a row of the other billing handed back) tells the registry
// the worker is idle. A delivery left the entry 'processing', and since a
// reuse no longer writes 'ready' over it, the relay would otherwise show the
// session busy until its next delivery. A steering-held hand-back is not
// such an end: the worker's live turn goes on.

const CONV = 'conv-idle-4b19';
const RUNTIME_SESSION_ID = 'rs-idle-4b19';
const MODEL = 'claude-sonnet-5';
const NOW = '2026-01-01T00:00:00.000Z';

function seed(db) {
  db.prepare(`
    INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at)
    VALUES (?, ?, ?, 'active', ?, ?)
  `).run(CONV, 'Idle after requeue', CONV, NOW, NOW);
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, status, created_at, last_used_at)
    VALUES (?, ?, ?, 'isolated', ?, ?, 'claude', ?, 'active', ?, ?)
  `).run(RUNTIME_SESSION_ID, CONV, CONV, `runtime-key-${RUNTIME_SESSION_ID}`, MODEL, MODEL, NOW, NOW);
}

function boot({ computeRetryDelayMs = () => 0 } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  seed(db);
  const stmts = {
    ...createSessionRepository(db),
    ...createMessageRepository(db),
    ...createQuestionRepository(db),
  };
  const registry = createSessionWorkerRegistry();
  const idleMarks = [];
  const errorMarks = [];
  const emits = [];
  const queueCounts = () => {
    const map = Object.fromEntries(
      db.prepare(`SELECT status, COUNT(*) AS cnt FROM queue GROUP BY status`).all().map((row) => [row.status, row.cnt]),
    );
    return { pendingCount: map.pending || 0, processingCount: map.processing || 0, parkedCount: map.parked || 0 };
  };
  const deps = baseRouteDeps({
    db,
    stmts,
    io: {
      emit: (event, payload) => { emits.push({ event, payload }); },
      volatile: { emit: () => {} },
    },
    uuidv4: () => crypto.randomUUID(),
    ts: () => new Date().toISOString(),
    MAX_UPLOAD_ATTACHMENTS: 4,
    MAX_REQUEUE_RETRIES: 5,
    ensureSessionId: () => 'client-idle-1',
    DEFAULT_RELAY_MODE: 'agent',
    configuredConversationSessionMode: 'isolated',
    collectReferenceAttachmentsFromText: () => ({ attachments: [], skipped: 0 }),
    attachmentSummary: () => '',
    parseAttachments: (raw) => {
      try {
        return JSON.parse(raw || '[]') || [];
      } catch {
        return [];
      }
    },
    hydrateAttachment: (value) => value,
    linkUploadReferences: () => {},
    maybeApplyWorkspaceRootFromMessage: () => ({ attempted: false, changed: false }),
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    getClaudeProviderSettings: () => ({ enabled: true, model: MODEL, models: [MODEL] }),
    workspaceRootPayload: () => ({}),
    queueCounts,
    emitToClientsExceptSessionId: () => {},
    sanitizeActivityText: (value) => String(value || '').trim().slice(0, 4000),
    addMsIso: (ms) => new Date(Date.now() + Math.max(0, Number(ms) || 0)).toISOString(),
    computeRetryDelayMs,
    runtimeState: {},
    sessionWorkerRegistry: registry,
    sessionWorkerSupervisor: {
      markIdle: (sessionId, depth) => { idleMarks.push({ sessionId, depth }); },
      markError: (sessionId, reason) => { errorMarks.push({ sessionId, reason }); },
    },
  });
  const routes = captureRoutes(deps);
  const headers = { 'x-relay-session-id': CONV };
  const post = (routePath, body) => invokeRoute(routes, 'POST', routePath, { body, headers });
  const pending = () => invokeRoute(routes, 'GET', '/api/pending', { headers });
  return { db, stmts, registry, idleMarks, errorMarks, emits, post, pending };
}

// Sends a message and has the session's worker claim it: the registry entry
// is 'processing' afterwards, as a delivery leaves it.
async function claimTurn(fx) {
  const { status, body } = await fx.post('/api/message', {
    clientId: 'client-idle-1',
    conversationId: CONV,
    text: 'summarise the log',
    model: MODEL,
    relayMode: 'agent',
  });
  assert.equal(status, 200, `enqueue should succeed: ${JSON.stringify(body)}`);
  const claimed = await fx.pending();
  assert.equal(claimed.body?.message?.id, body.messageId, 'the worker claims the row');
  assert.equal(fx.registry.getWorker(CONV)?.status, 'processing');
  fx.idleMarks.length = 0;
  return { messageId: body.messageId, attemptId: claimed.body.message.attemptId };
}

test('a dropped continuation marks its worker idle', async (t) => {
  t.mock.method(console, 'log', () => {});
  const fx = boot();
  const { messageId, attemptId } = await claimTurn(fx);
  fx.db.prepare(`UPDATE queue SET kind = 'continuation' WHERE id = ?`).run(messageId);

  const res = await fx.post('/api/requeue', { messageId, attemptId });

  assert.deepEqual(res.body, { ok: true, dropped: 'continuation' });
  assert.equal(fx.stmts.findQById.get(messageId).status, 'failed');
  assert.equal(fx.registry.getWorker(CONV)?.status, 'ready');
  assert.deepEqual(fx.idleMarks.map((mark) => mark.sessionId), [CONV]);
});

test('a row of the other billing handed back marks its worker idle', async (t) => {
  t.mock.method(console, 'log', () => {});
  const fx = boot();
  const { messageId, attemptId } = await claimTurn(fx);

  const res = await fx.post('/api/requeue', { messageId, attemptId, class: 'kind-mismatch' });

  assert.deepEqual(res.body, { ok: true, held: true });
  assert.equal(fx.stmts.findQById.get(messageId).status, 'pending');
  assert.equal(fx.registry.getWorker(CONV)?.status, 'ready');
  assert.deepEqual(fx.idleMarks, [{ sessionId: CONV, depth: 1 }], 'the row waits again and counts in the depth');
});

test('a steering-held hand-back leaves its worker processing: its live turn goes on', async (t) => {
  t.mock.method(console, 'log', () => {});
  const fx = boot();
  const { messageId, attemptId } = await claimTurn(fx);

  const res = await fx.post('/api/requeue', { messageId, attemptId, class: 'steering-held' });

  assert.deepEqual(res.body, { ok: true, held: true });
  assert.equal(fx.stmts.findQById.get(messageId).status, 'pending');
  assert.equal(fx.registry.getWorker(CONV)?.status, 'processing');
  assert.deepEqual(fx.idleMarks, []);
});

test('the provider-mismatch code takes no branch of its own: the row is requeued with a retry', async (t) => {
  t.mock.method(console, 'log', () => {});
  const fx = boot();
  const { messageId, attemptId } = await claimTurn(fx);

  const res = await fx.post('/api/requeue', { messageId, attemptId, code: 'relay.provider-mismatch' });

  assert.deepEqual(res.body, { ok: true });
  const row = fx.stmts.findQById.get(messageId);
  assert.equal(row.status, 'pending');
  assert.equal(row.retry_count, 1);
});

// A Claude resume on another model that failed before any output is handed
// back once for a fresh CLI (claude-model-switch-resume.mjs). The worker has
// noted that the message runs again, so the hand-back counts no retry: a row
// at the retry limit gets that run as well.
for (const [label, retryCount] of [['below the retry limit', 1], ['at the retry limit', 4]]) {
  test(`a model-switch hand-back ${label} goes back to pending without a retry`, async (t) => {
    t.mock.method(console, 'log', () => {});
    const fx = boot();
    const { messageId, attemptId } = await claimTurn(fx);
    fx.db.prepare('UPDATE queue SET retry_count = ? WHERE id = ?').run(retryCount, messageId);

    const res = await fx.post('/api/requeue', { messageId, attemptId, class: 'model-switch' });

    assert.deepEqual(res.body, { ok: true, held: true });
    const row = fx.stmts.findQById.get(messageId);
    assert.equal(row.status, 'pending');
    assert.equal(row.retry_count, retryCount, 'no retry counted');
    assert.equal(row.next_attempt_at, null, 'no backoff');
    assert.deepEqual(fx.errorMarks, []);
    assert.equal(fx.registry.getWorker(CONV)?.status, 'ready', 'the worker ended its turn');
    assert.deepEqual(fx.idleMarks, [{ sessionId: CONV, depth: 1 }]);
  });
}

test('a plain requeue at the retry limit still fails the row', async (t) => {
  t.mock.method(console, 'log', () => {});
  const fx = boot();
  const { messageId, attemptId } = await claimTurn(fx);
  fx.db.prepare('UPDATE queue SET retry_count = 4 WHERE id = ?').run(messageId);

  const res = await fx.post('/api/requeue', { messageId, attemptId });

  assert.deepEqual(res.body, { ok: true });
  assert.equal(fx.stmts.findQById.get(messageId).status, 'failed');
});

// The backoff: a model-switch hand-back on a row that already has activity
// lines (the failed resume noted itself) waits for nothing, while a plain
// requeue of such a row keeps its ladder (not transient: the turn started).
for (const [label, requeueClass] of [
  ['a model-switch hand-back', 'model-switch'],
  ['a plain requeue', undefined],
  ['a requeue of an unknown class', 'model-switch-fresh'],
  ['a requeue of another case of the class', 'Model-Switch'],
]) {
  const handBack = requeueClass === 'model-switch';
  test(`${label} of a row with activity lines ${handBack ? 'takes no backoff' : 'keeps its backoff'}`, async (t) => {
    t.mock.method(console, 'log', () => {});
    const delays = [];
    const fx = boot({ computeRetryDelayMs: (retryCount, options) => { delays.push({ retryCount, ...options }); return 60_000; } });
    const { messageId, attemptId } = await claimTurn(fx);
    const activity = await fx.post('/api/activity', { messageId, attemptId, conversationId: CONV, text: 'Claude Code could not continue this conversation' });
    assert.equal(activity.status, 200);

    const before = Date.now();
    await fx.post('/api/requeue', { messageId, attemptId, ...(requeueClass ? { class: requeueClass } : {}) });

    const row = fx.stmts.findQById.get(messageId);
    assert.equal(row.status, 'pending');
    if (handBack) {
      assert.deepEqual(delays, []);
      assert.equal(row.next_attempt_at, null, 'runs again at once');
      return;
    }
    assert.deepEqual(delays, [{ retryCount: 1, transient: false }]);
    const waitMs = Date.parse(row.next_attempt_at) - before;
    assert.ok(waitMs >= 59_000 && waitMs <= 61_000, `the ladder's delay: ${waitMs} ms`);
  });
}

test('a model-switch hand-back at the retry limit does not lift it: the row\'s next plain requeue fails it', async (t) => {
  t.mock.method(console, 'log', () => {});
  const fx = boot();
  const { messageId, attemptId } = await claimTurn(fx);
  fx.db.prepare('UPDATE queue SET retry_count = 4 WHERE id = ?').run(messageId);
  assert.deepEqual((await fx.post('/api/requeue', { messageId, attemptId, class: 'model-switch' })).body, { ok: true, held: true });

  const claimed = await fx.pending();
  assert.equal(claimed.body?.message?.id, messageId, 'the fresh run claims the row');
  const res = await fx.post('/api/requeue', { messageId, attemptId: claimed.body.message.attemptId });

  assert.deepEqual(res.body, { ok: true });
  const row = fx.stmts.findQById.get(messageId);
  assert.equal(row.status, 'failed');
});

// The model-switch worker's note that the message runs again rides with its
// hand-back: the relay writes it only once it took the row back under the
// worker's attempt, so the note never lands on a newer attempt's turn.
const NOTE = 'Claude Code could not continue this conversation on claude-beta-4: its transcript was written by claude-alpha-3.';
const noteLines = (fx, messageId) => fx.stmts.listActivityByQueueMessage.all(messageId).map((row) => row.text);
const noteEmits = (fx) => fx.emits.filter((entry) => entry.event === 'relay_activity').map((entry) => entry.payload);

test('an accepted model-switch hand-back writes its note on the row\'s turn', async (t) => {
  t.mock.method(console, 'log', () => {});
  const fx = boot();
  const { messageId, attemptId } = await claimTurn(fx);

  const res = await fx.post('/api/requeue', { messageId, attemptId, class: 'model-switch', note: NOTE });

  assert.deepEqual(res.body, { ok: true, held: true });
  assert.deepEqual(noteLines(fx, messageId), [NOTE]);
  const [emitted] = noteEmits(fx);
  assert.equal(emitted.messageId, messageId);
  assert.equal(emitted.conversationId, CONV);
  assert.equal(emitted.text, NOTE);
});

test('a model-switch hand-back under a stale attempt is refused and writes no note', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const fx = boot();
  const { messageId, attemptId } = await claimTurn(fx);
  // The row was taken back and claimed again: a newer attempt owns it.
  assert.deepEqual((await fx.post('/api/requeue', { messageId, attemptId, class: 'model-switch' })).body, { ok: true, held: true });
  const claimed = await fx.pending();
  assert.notEqual(claimed.body.message.attemptId, attemptId);

  const res = await fx.post('/api/requeue', { messageId, attemptId, class: 'model-switch', note: NOTE });

  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'stale_attempt');
  assert.deepEqual(noteLines(fx, messageId), []);
  assert.deepEqual(noteEmits(fx), []);
  assert.equal(fx.stmts.findQById.get(messageId).status, 'processing', 'the newer attempt keeps the row');
});

for (const [label, prepare, extra, expected] of [
  ['the relay fails (a tool already started)', () => {}, { toolStarted: true }, (body) => body.terminal === true],
  ['the relay drops (a continuation)', (fx, messageId) => fx.db.prepare(`UPDATE queue SET kind = 'continuation' WHERE id = ?`).run(messageId), {}, (body) => body.dropped === 'continuation'],
]) {
  test(`a model-switch hand-back ${label} writes no note`, async (t) => {
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'warn', () => {});
    const fx = boot();
    const { messageId, attemptId } = await claimTurn(fx);
    prepare(fx, messageId);

    const res = await fx.post('/api/requeue', { messageId, attemptId, class: 'model-switch', note: NOTE, ...extra });

    assert.ok(expected(res.body), JSON.stringify(res.body));
    assert.deepEqual(noteLines(fx, messageId), []);
    assert.deepEqual(noteEmits(fx), []);
  });
}

for (const [label, body] of [
  ['without an attempt', { class: 'model-switch', note: NOTE }],
  ['of another class', { class: 'kind-mismatch', note: NOTE }],
  ['with a note that is no text', { class: 'model-switch', note: { text: NOTE } }],
]) {
  test(`a hand-back ${label} writes no note`, async (t) => {
    t.mock.method(console, 'log', () => {});
    const fx = boot();
    const { messageId, attemptId } = await claimTurn(fx);

    const res = await fx.post('/api/requeue', { messageId, ...(label === 'without an attempt' ? {} : { attemptId }), ...body });

    assert.deepEqual(res.body, { ok: true, held: true });
    assert.deepEqual(noteLines(fx, messageId), []);
  });
}

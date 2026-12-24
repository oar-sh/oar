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
import { createRelayStallClock, STALL_GRACE_MS, STALL_SERIES_CAP_MS, STALL_SERIES_QUIET_MS } from '../services/relay-stall-clock.mjs';
import { applySchema } from '../db-schema.mjs';

// The heartbeat's recovery of the rows a worker no longer names, around a
// relay stall: the relay claims a row for the worker and then freezes. The
// heartbeat that waited in the socket meanwhile was sent before the worker
// knew of the claim, and names no row (idle) or another one (mismatch). It
// must not take the row away; the next heartbeat after the stall decides.
// The stall clock runs on fake time; the database times are real, so a row's
// age is set by dating its claim back.

const CONV = 'conv-stall-1';
const MODEL = 'claude-sonnet-5';
const NOW = '2026-01-01T00:00:00.000Z';
const BUSY_BEAT_MS = 10_000;
const IDLE_BEAT_MS = 30_000;

function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)`).run(CONV, CONV, CONV, NOW, NOW);
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, status, created_at, last_used_at)
    VALUES ('rs-stall-1', ?, ?, 'isolated', 'runtime-key-stall', ?, 'claude', ?, 'active', ?, ?)
  `).run(CONV, CONV, MODEL, MODEL, NOW, NOW);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  const t = { mono: 1_000_000, wall: Date.parse(NOW) };
  const immediates = [];
  const logs = [];
  const stallClock = createRelayStallClock({
    nowMono: () => t.mono,
    nowWall: () => t.wall,
    setImmediateImpl: (fn) => immediates.push(fn),
    log: (line) => logs.push(line),
  });
  const deps = makeRouteDeps({
    db,
    stmts,
    io: { emit() {}, volatile: { emit() {} } },
    relayEventService: createRelayEventService({
      db, stmts, emit: () => {}, setTimer: () => ({}), clearTimer: () => {}, logger: { log() {}, warn() {} },
    }),
    uuidv4: () => crypto.randomUUID(),
    ts: () => new Date().toISOString(),
    MAX_UPLOAD_ATTACHMENTS: 4,
    MAX_REQUEUE_RETRIES: 5,
    ensureSessionId: () => 'client-stall-1',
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
    stallClock,
  });
  const routes = captureRoutes(deps);
  const post = (routePath, body) => invokeRoute(routes, 'POST', routePath, { body, headers: { 'x-relay-session-id': CONV } });
  const fx = {
    db,
    stmts,
    deps,
    post,
    t,
    logs,
    stallClock,
    rowOf: (id) => db.prepare(`SELECT * FROM queue WHERE id = ?`).get(id),
    // The sweep's interval timer, as the runtime arms it: due in `inMs`.
    sweepTimer(inMs) {
      const key = Symbol('sweep');
      const due = stallClock.plan(inMs);
      stallClock.expect(key, due);
      return { fire() { stallClock.forget(key); stallClock.noteLate(due); } };
    },
    // The relay is stopped for `ms`; nothing runs.
    freeze(ms) { t.mono += ms; t.wall += ms; },
    pass(ms) { t.mono += ms; t.wall += ms; },
    checkPhase() { while (immediates.length) immediates.shift()(); },
  };
  return fx;
}

async function enqueue(fx, text = 'hello') {
  const { status, body } = await fx.post('/api/message', { clientId: 'client-stall-1', conversationId: CONV, text, model: MODEL, relayMode: 'agent' });
  assert.equal(status, 200, JSON.stringify(body));
  return body.messageId;
}

function claim(fx) {
  const row = dequeuePendingMessage({ db: fx.db, stmts: fx.stmts, nowIso: new Date(Date.now() + 60_000).toISOString(), requesterSessionId: CONV });
  return buildDequeuedRelayMessage({
    msg: row,
    stmts: fx.stmts,
    parseAttachments: fx.deps.parseAttachments,
    hydrateAttachment: fx.deps.hydrateAttachment,
    ensureRuntimeSessionBinding: fx.deps.ensureRuntimeSessionBinding,
    configuredConversationSessionMode: fx.deps.configuredConversationSessionMode,
    normalizeRelayMode: fx.deps.normalizeRelayMode,
    defaultRelayMode: fx.deps.DEFAULT_RELAY_MODE,
    defaultModel: MODEL,
  });
}

// The row was claimed `ms` ago (real time, as the route reads it).
function claimedAgo(fx, id, ms) {
  const at = new Date(Date.now() - ms).toISOString();
  fx.db.prepare(`UPDATE queue SET owner_last_claimed_at = ?, processing_at = ? WHERE id = ?`).run(at, at, id);
}

async function claimThenFreeze(fx, freezeMs, { sweepDueInMs }) {
  const id = await enqueue(fx);
  const sweep = fx.sweepTimer(sweepDueInMs);
  const delivered = claim(fx);
  // The worker started the turn; a started turn the idle heartbeat drops is
  // failed as relay.turn-replay-blocked, the live loss.
  await fx.post('/api/turn-started', { messageId: id, attemptId: delivered.attemptId });
  fx.freeze(freezeMs);
  claimedAgo(fx, id, freezeMs);
  return { id, delivered, sweep };
}

async function completes(fx, id, delivered) {
  const body = { messageId: id, conversationId: CONV, text: 'the answer', model: MODEL, mode: 'agent', attemptId: delivered.attemptId };
  assert.deepEqual((await fx.post('/api/response', body)).body, { ok: true });
  assert.equal(fx.rowOf(id).status, 'done');
}

const STALE_HEARTBEATS = {
  idle: {},
  mismatch: { activeQueueMessageIds: ['q-the-turn-before'] },
};

for (const [kind, staleBeat] of Object.entries(STALE_HEARTBEATS)) {
  test(`${kind}: a 56 s freeze right after the claim; the heartbeat that waited recovers nothing, and the turn completes`, async () => {
    const fx = boot();
    // The sweep's timer was due 14 s into the freeze: the timers phase sees the stall first.
    const { id, delivered, sweep } = await claimThenFreeze(fx, 56_000, { sweepDueInMs: 14_000 });
    sweep.fire();
    await fx.post('/api/heartbeat', staleBeat);
    assert.equal(fx.rowOf(id).status, 'processing');
    assert.equal(fx.rowOf(id).attempt_id, delivered.attemptId);
    await completes(fx, id, delivered);
  });

  test(`${kind}: a 12 s freeze right after the claim that no timer saw (the sweep was due in 14 s) recovers nothing, and the turn completes`, async () => {
    const fx = boot();
    const { id, delivered } = await claimThenFreeze(fx, 12_000, { sweepDueInMs: 14_000 });
    assert.equal(fx.stallClock.inGrace(), false, 'unseen');
    await fx.post('/api/heartbeat', staleBeat);
    assert.equal(fx.rowOf(id).status, 'processing', 'younger than the cutoff of 20 s');
    await completes(fx, id, delivered);
  });

  test(`${kind}: a 12 s freeze the sweep timer saw (due 5 s in) recovers nothing, and the turn completes`, async () => {
    const fx = boot();
    const { id, delivered, sweep } = await claimThenFreeze(fx, 12_000, { sweepDueInMs: 5_000 });
    sweep.fire();
    assert.equal(fx.stallClock.inGrace(), true);
    await fx.post('/api/heartbeat', staleBeat);
    assert.equal(fx.rowOf(id).status, 'processing');
    await completes(fx, id, delivered);
  });
}

test('gap: the waiting heartbeat is read before any timer ran (a long callback in the poll phase); its catch-up sees the stall', async () => {
  const fx = boot();
  const { id, delivered, sweep } = await claimThenFreeze(fx, 56_000, { sweepDueInMs: 14_000 });
  await fx.post('/api/heartbeat', {});
  assert.equal(fx.rowOf(id).status, 'processing');
  assert.equal(fx.stallClock.inGrace(), true);
  // The sweep's timer fires afterwards: the same stall, not a second one.
  fx.checkPhase();
  sweep.fire();
  await completes(fx, id, delivered);
  fx.pass(STALL_SERIES_QUIET_MS);
  fx.stallClock.inGrace();
  assert.deepEqual(fx.logs, [
    'Relay stalled: a timer ran 42s late; workers are not judged by their silence for 30s',
    'Relay stalls over: 1 stall(s), the longest 42s; none for 300s',
  ]);
});

test('a row that was really dropped is recovered by the first heartbeat after the grace', async () => {
  const fx = boot();
  const { id, sweep } = await claimThenFreeze(fx, 56_000, { sweepDueInMs: 14_000 });
  sweep.fire();
  await fx.post('/api/heartbeat', {});
  assert.equal(fx.rowOf(id).status, 'processing');
  fx.checkPhase();
  fx.pass(STALL_GRACE_MS - 1);
  await fx.post('/api/heartbeat', {});
  assert.equal(fx.rowOf(id).status, 'processing', 'still in the grace');
  fx.pass(1);
  await fx.post('/api/heartbeat', {});
  assert.equal(fx.rowOf(id).status, 'pending', 'requeued');
});

// Without a stall the cutoff is the only wait: a busy worker beats every
// 10 s, an idle one every 30 s, so a dropped row goes back at most 30 s (busy)
// or 50 s (idle) after its claim.
for (const [kind, staleBeat, beatMs] of [['idle', STALE_HEARTBEATS.idle, IDLE_BEAT_MS], ['mismatch', STALE_HEARTBEATS.mismatch, BUSY_BEAT_MS]]) {
  test(`${kind}: without a stall a dropped row goes back with the first heartbeat past the 20 s cutoff, within ${(20_000 + beatMs) / 1000} s of the claim`, async () => {
    const fx = boot();
    const id = await enqueue(fx);
    const delivered = claim(fx);
    await fx.post('/api/turn-started', { messageId: id, attemptId: delivered.attemptId });
    claimedAgo(fx, id, 19_000);
    await fx.post('/api/heartbeat', staleBeat);
    assert.equal(fx.rowOf(id).status, 'processing', 'inside the cutoff');
    claimedAgo(fx, id, 19_000 + beatMs);
    await fx.post('/api/heartbeat', staleBeat);
    assert.equal(fx.rowOf(id).status, 'pending');
  });
}

test('the cap used up: a heartbeat read right after a late timer decides nothing; the next one recovers the dropped row', async () => {
  const fx = boot();
  // Spend the series' 5 min of grace.
  for (let spent = 0; spent <= STALL_SERIES_CAP_MS; spent += 21_000) {
    const due = fx.stallClock.plan(0);
    fx.pass(20_000);
    fx.stallClock.noteLate(due);
    fx.checkPhase();
    fx.pass(1_000);
  }
  fx.pass(STALL_GRACE_MS);
  assert.equal(fx.stallClock.inGrace(), false);
  const { id, sweep } = await claimThenFreeze(fx, 56_000, { sweepDueInMs: 14_000 });
  sweep.fire();
  assert.equal(fx.stallClock.inGrace(), false, 'no grace left');
  // The poll phase after the late timer: the waiting heartbeat.
  await fx.post('/api/heartbeat', {});
  assert.equal(fx.rowOf(id).status, 'processing');
  fx.checkPhase();
  // The next heartbeat decides.
  fx.pass(BUSY_BEAT_MS);
  await fx.post('/api/heartbeat', {});
  assert.equal(fx.rowOf(id).status, 'pending');
});

test('the cap used up and the stall unseen by the timers: the waiting heartbeat catches it up and decides nothing either', async () => {
  const fx = boot();
  for (let spent = 0; spent <= STALL_SERIES_CAP_MS; spent += 21_000) {
    const due = fx.stallClock.plan(0);
    fx.pass(20_000);
    fx.stallClock.noteLate(due);
    fx.checkPhase();
    fx.pass(1_000);
  }
  fx.pass(STALL_GRACE_MS);
  const { id } = await claimThenFreeze(fx, 56_000, { sweepDueInMs: 14_000 });
  await fx.post('/api/heartbeat', {});
  assert.equal(fx.rowOf(id).status, 'processing');
  fx.checkPhase();
  await fx.post('/api/heartbeat', {});
  assert.equal(fx.rowOf(id).status, 'pending');
});

test('the lease of the rows a heartbeat names is refreshed also during a grace', async () => {
  const fx = boot();
  const { id, delivered, sweep } = await claimThenFreeze(fx, 56_000, { sweepDueInMs: 14_000 });
  sweep.fire();
  const before = fx.rowOf(id).owner_last_claimed_at;
  await fx.post('/api/heartbeat', { activeQueueMessageIds: [id] });
  assert.ok(fx.rowOf(id).owner_last_claimed_at > before);
  await completes(fx, id, delivered);
});

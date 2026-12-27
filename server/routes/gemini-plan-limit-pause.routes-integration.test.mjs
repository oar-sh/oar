import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { dequeuePendingMessage } from './messages-worker-claim-routes.mjs';
import { makeRouteDeps as baseRouteDeps, captureRoutes, makeApi } from './messages-routes-test-harness.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { applySchema } from '../db-schema.mjs';
import { createUsageLimitPauseService } from '../services/usage-limit-pause-service.mjs';

// Integration: a gemini-plan turn that failed with an exhaustion-looking
// error (what the gemini-plan worker posts, shared/gemini-plan-limit.mjs),
// through the real response route and a real SQLite queue: the row ends with
// the "limit reached?" note, a follow-up is held until the user resumes, and
// the note names the reset only when the last "Check quota now" showed one.
// Ids and texts are invented.

const CONV = 'conv-gemini-limit-1';
const RUNTIME_SESSION_ID = 'rs-gemini-limit-1';
const MODEL = 'gemini-helium-high';
const NOW = '2026-01-01T00:00:00.000Z';

function boot({ lastQuota = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`
    INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at)
    VALUES (?, ?, ?, 'active', ?, ?)
  `).run(CONV, 'Gemini limit integration', CONV, NOW, NOW);
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, status, created_at, last_used_at)
    VALUES (?, ?, ?, 'isolated', ?, ?, 'gemini-plan', ?, 'active', ?, ?)
  `).run(RUNTIME_SESSION_ID, CONV, CONV, `runtime-key-${RUNTIME_SESSION_ID}`, MODEL, MODEL, NOW, NOW);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  const emitted = [];
  const usageLimitPauseService = createUsageLimitPauseService({
    db,
    stmts,
    emit: (event, payload) => emitted.push({ event, payload }),
    formatResetTime: (iso) => iso,
    logger: { log() {}, warn() {} },
  });
  let quotaChecks = 0;
  const deps = baseRouteDeps({
    db,
    stmts,
    io: { emit: (event, payload) => emitted.push({ event, payload }), volatile: { emit() {} } },
    uuidv4: () => crypto.randomUUID(),
    ts: () => new Date().toISOString(),
    DEFAULT_RELAY_MODE: 'agent',
    configuredConversationSessionMode: 'isolated',
    sanitizeActivityText: (value) => String(value || '').trim().slice(0, 4000),
    relayActivityForResponse: (responseId) => stmts.listActivityByResponse.all(responseId),
    queueCounts: () => ({ pendingCount: 0, processingCount: 0 }),
    emitToClientsExceptSessionId: (event, payload) => emitted.push({ event, payload }),
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    hydrateAttachment: (value) => value,
    parseAttachments: () => [],
    usageLimitPauseService,
    // The pause reads the last answer only; it never runs a check itself.
    geminiPlanSettingsService: { lastQuota: () => lastQuota, checkQuota: async () => { quotaChecks += 1; return null; } },
  });
  const api = makeApi(captureRoutes(deps), { headers: { 'x-relay-session-id': CONV } });
  return { db, stmts, api, emitted, usageLimitPauseService, quotaChecks: () => quotaChecks };
}

function deliver(ctx, text) {
  const id = crypto.randomUUID();
  const at = new Date().toISOString();
  ctx.db.prepare(`INSERT INTO messages (id, conversation_id, role, text, model, timestamp) VALUES (?, ?, 'user', ?, ?, ?)`).run(id, CONV, text, MODEL, at);
  ctx.db.prepare(`
    INSERT INTO queue (id, conversation_id, runtime_session_id, model, model_variant_id, relay_mode, text, status, timestamp, provider)
    VALUES (?, ?, ?, ?, ?, 'agent', ?, 'pending', ?, 'gemini-plan')
  `).run(id, CONV, RUNTIME_SESSION_ID, MODEL, MODEL, text, at);
  const row = dequeuePendingMessage({ db: ctx.db, stmts: ctx.stmts, nowIso: new Date().toISOString(), requesterSessionId: CONV });
  assert.equal(row?.id, id);
  return row;
}

const failure = (row) => ({
  kind: 'gemini-plan-usage-limit',
  code: 'gemini-plan.quota',
  stableCode: 'gemini-plan.quota',
  message: 'RESOURCE_EXHAUSTED: quota exceeded',
  failedAt: new Date().toISOString(),
  queueMessageId: row.id,
});

test('an exhaustion-looking gemini-plan failure pauses the chat until Resume, the written text above the note', async () => {
  const ctx = boot();
  const row = deliver(ctx, 'write the report');
  await ctx.api('POST', '/api/response', {
    messageId: row.id,
    conversationId: CONV,
    text: 'Half the report.',
    partialText: 'Half the report.',
    model: MODEL,
    terminalError: failure(row),
    attemptId: row.attempt_id,
  });
  const refused = ctx.stmts.findQById.get(row.id);
  assert.equal(refused.status, 'done', 'not failed: paused');
  const note = ctx.db.prepare(`SELECT * FROM messages WHERE id = ?`).get(refused.response_message_id);
  assert.match(note.text, /^Half the report\.\n\n⏸ Gemini plan limit reached\? agy refused the turn \(RESOURCE_EXHAUSTED: quota exceeded\)\. This chat waits until you resume it\./);
  const held = ctx.db.prepare(`SELECT * FROM queue WHERE usage_limit_pause IS NOT NULL`).get();
  assert.equal(held.status, 'pending');
  assert.equal(held.next_attempt_at, '9999-12-31T00:00:00.000Z');
  assert.match(held.text, /^Automatic message from OAR: the work was paused at what looked like the Gemini plan limit\.\n\nThis request was refused at the limit:\n\n> write the report/);
  const pause = ctx.usageLimitPauseService.getPause(CONV);
  assert.deepEqual([pause.provider, pause.auto, pause.resetsAt], ['gemini-plan', false, null]);
  assert.ok(ctx.emitted.some((entry) => entry.event === 'usage_limit_pause' && entry.payload.pause?.provider === 'gemini-plan'));
  // Not claimed while held.
  assert.equal(dequeuePendingMessage({ db: ctx.db, stmts: ctx.stmts, nowIso: '2030-01-01T00:00:00.000Z', requesterSessionId: CONV }), null);
  // Resume: the follow-up is due at once and a worker takes it.
  assert.equal(ctx.usageLimitPauseService.resumeNow({ conversationId: CONV }).resumed, true);
  assert.equal(dequeuePendingMessage({ db: ctx.db, stmts: ctx.stmts, nowIso: new Date(Date.now() + 1000).toISOString(), requesterSessionId: CONV })?.id, held.id);
  assert.equal(ctx.quotaChecks(), 0, 'a pause runs no agy usage');
});

test('the note names the reset the last quota check showed', async () => {
  const resetAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
  const ctx = boot({ lastQuota: { ok: true, checkedAt: new Date().toISOString(), buckets: [{ id: 'gemini-weekly', remainingFraction: 0, resetAt }] } });
  const row = deliver(ctx, 'go on');
  await ctx.api('POST', '/api/response', { messageId: row.id, conversationId: CONV, text: 'System note: quota', model: MODEL, terminalError: failure(row), attemptId: row.attempt_id });
  const note = ctx.db.prepare(`SELECT text FROM messages WHERE id = ?`).get(ctx.stmts.findQById.get(row.id).response_message_id);
  assert.match(note.text, new RegExp(`The last quota check named the reset: ${resetAt.replace(/[.]/g, '\\.')}\\. This chat waits until you resume it\\.`));
  assert.equal(ctx.usageLimitPauseService.getPause(CONV).resetsAt, resetAt);
  assert.equal(ctx.usageLimitPauseService.getPause(CONV).auto, false);
});

test('an ordinary gemini-plan failure is a failure, not a pause', async () => {
  const ctx = boot();
  const row = deliver(ctx, 'hello');
  await ctx.api('POST', '/api/response', {
    messageId: row.id,
    conversationId: CONV,
    text: 'System note: agy exited',
    model: MODEL,
    terminalError: { kind: 'gemini-plan-turn-failed', code: 'gemini-plan.turn-error', stableCode: 'gemini-plan.turn-error', message: 'agy exited', queueMessageId: row.id },
    attemptId: row.attempt_id,
  });
  assert.equal(ctx.stmts.findQById.get(row.id).status, 'failed');
  assert.equal(ctx.usageLimitPauseService.getPause(CONV), null);
});

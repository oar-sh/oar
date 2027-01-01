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
import { mergeCodexPlanRateLimits } from '../services/plan-usage-codex-plan.mjs';
import { classifyCodexFailure, codexTerminalError } from '../openai-codex-worker/codex-errors.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';

// Integration: a codex-plan turn refused at the ChatGPT plan's usage limit
// (what the Codex worker posts, codex-errors.mjs), through the real response
// route and a real SQLite queue: the row ends with a pause note instead of a
// failure, and a follow-up is held until the reset the stored Check Usage
// reading names (5-hour: by itself; weekly or none: until Resume). Ids and
// texts are invented.

const CONV = 'conv-codex-limit-1';
const RUNTIME_SESSION_ID = 'rs-codex-limit-1';
const MODEL = 'gpt-test-codex';
const NOW = '2026-01-01T00:00:00.000Z';

function boot({ reading = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`
    INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at)
    VALUES (?, ?, ?, 'active', ?, ?)
  `).run(CONV, 'Codex limit integration', CONV, NOW, NOW);
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, status, created_at, last_used_at)
    VALUES (?, ?, ?, 'isolated', ?, ?, 'codex-plan', ?, 'active', ?, ?)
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
    // The stored Check Usage row; the pause reads it, it never reads the limits itself.
    planUsageService: { readSnapshot: (provider) => (provider === 'codex-plan' && reading ? { payload: reading } : null) },
  });
  const api = makeApi(captureRoutes(deps), { headers: { 'x-relay-session-id': CONV } });
  return { db, stmts, api, emitted, usageLimitPauseService };
}

function deliver(ctx, text) {
  const id = crypto.randomUUID();
  const at = new Date().toISOString();
  ctx.db.prepare(`INSERT INTO messages (id, conversation_id, role, text, model, timestamp) VALUES (?, ?, 'user', ?, ?, ?)`).run(id, CONV, text, MODEL, at);
  ctx.db.prepare(`
    INSERT INTO queue (id, conversation_id, runtime_session_id, model, model_variant_id, relay_mode, text, status, timestamp, provider)
    VALUES (?, ?, ?, ?, ?, 'agent', ?, 'pending', ?, 'codex-plan')
  `).run(id, CONV, RUNTIME_SESSION_ID, MODEL, MODEL, text, at);
  const row = dequeuePendingMessage({ db: ctx.db, stmts: ctx.stmts, nowIso: new Date().toISOString(), requesterSessionId: CONV });
  assert.equal(row?.id, id);
  return row;
}

// The worker's own terminal error for a plan turn refused at the limit.
const failure = (row) => codexTerminalError(
  classifyCodexFailure({ plan: true, codexErrorInfo: 'usageLimitExceeded', message: "You've hit your usage limit." }),
  { id: row.id },
);

const epoch = (ms) => Math.floor(ms / 1000);

test('a codex-plan turn at the 5-hour limit pauses and carries on by itself after the reset', async () => {
  const resetMs = Date.now() + 2 * 3_600_000;
  const reading = mergeCodexPlanRateLimits(null, { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: epoch(resetMs) }, secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: epoch(Date.now() + 4 * 86_400_000) } } });
  const ctx = boot({ reading });
  const row = deliver(ctx, 'write the report');
  const terminalError = failure(row);
  assert.equal(terminalError.code, 'codex-plan.usage-limit');
  await ctx.api('POST', '/api/response', {
    messageId: row.id,
    conversationId: CONV,
    text: 'Half the report.',
    partialText: 'Half the report.',
    model: MODEL,
    terminalError,
    attemptId: row.attempt_id,
  });
  const refused = ctx.stmts.findQById.get(row.id);
  assert.equal(refused.status, 'done', 'not failed: paused');
  const note = ctx.db.prepare(`SELECT * FROM messages WHERE id = ?`).get(refused.response_message_id);
  assert.match(note.text, /^Half the report\.\n\n⏸ Paused: the Codex 5-hour limit is reached\. The turn carries on by itself at /);
  assert.doesNotMatch(note.text, /OpenAI API|Claude/);
  const held = ctx.db.prepare(`SELECT * FROM queue WHERE usage_limit_pause IS NOT NULL`).get();
  assert.equal(held.status, 'pending');
  const resumeMs = Date.parse(held.next_attempt_at);
  assert.ok(resumeMs > epoch(resetMs) * 1000 && resumeMs <= epoch(resetMs) * 1000 + 61_000, held.next_attempt_at);
  assert.match(held.text, /^Automatic message from OAR: the work was paused at the Codex usage limit\.\n\nThis request was refused at the limit:\n\n> write the report/);
  const pause = ctx.usageLimitPauseService.getPause(CONV);
  assert.deepEqual([pause.provider, pause.providerLabel, pause.label, pause.auto], ['codex-plan', 'Codex', tEn('planUsage.codexPlan.window.fiveHour'), true]);
  assert.ok(ctx.emitted.some((entry) => entry.event === 'usage_limit_pause' && entry.payload.pause?.provider === 'codex-plan'));
  // Held until the reset, taken after it.
  assert.equal(dequeuePendingMessage({ db: ctx.db, stmts: ctx.stmts, nowIso: new Date(resumeMs - 1000).toISOString(), requesterSessionId: CONV }), null);
  assert.equal(dequeuePendingMessage({ db: ctx.db, stmts: ctx.stmts, nowIso: new Date(resumeMs + 1000).toISOString(), requesterSessionId: CONV })?.id, held.id);
});

test('with no reading that names the reset, the codex-plan chat waits for Resume', async () => {
  const ctx = boot();
  const row = deliver(ctx, 'go on');
  await ctx.api('POST', '/api/response', { messageId: row.id, conversationId: CONV, text: 'System note: limit', model: MODEL, terminalError: failure(row), attemptId: row.attempt_id });
  assert.equal(ctx.stmts.findQById.get(row.id).status, 'done');
  const held = ctx.db.prepare(`SELECT * FROM queue WHERE usage_limit_pause IS NOT NULL`).get();
  assert.equal(held.next_attempt_at, '9999-12-31T00:00:00.000Z');
  assert.deepEqual([ctx.usageLimitPauseService.getPause(CONV).auto, ctx.usageLimitPauseService.getPause(CONV).resetsAt], [false, null]);
  assert.equal(ctx.usageLimitPauseService.resumeNow({ conversationId: CONV }).resumed, true);
  assert.equal(dequeuePendingMessage({ db: ctx.db, stmts: ctx.stmts, nowIso: new Date(Date.now() + 1000).toISOString(), requesterSessionId: CONV })?.id, held.id);
});

test('a codex-plan rate limit is a failure, not a pause', async () => {
  const ctx = boot();
  const row = deliver(ctx, 'hello');
  const terminalError = codexTerminalError(classifyCodexFailure({ plan: true, codexErrorInfo: 'rateLimitExceeded', message: 'Too many requests' }), { id: row.id });
  await ctx.api('POST', '/api/response', { messageId: row.id, conversationId: CONV, text: 'System note: rate limit', model: MODEL, terminalError, attemptId: row.attempt_id });
  assert.equal(ctx.stmts.findQById.get(row.id).status, 'failed');
  assert.equal(ctx.usageLimitPauseService.getPause(CONV), null);
});

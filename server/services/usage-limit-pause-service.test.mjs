import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createUsageLimitPauseService } from './usage-limit-pause-service.mjs';

// Which conversations a refusal at the Claude usage limit pauses: the ones
// bound to Claude Code, locally or in the cloud. The rest of the service is
// covered by claude-usage-limit.routes-integration.test.mjs.

const NOW = Date.parse('2026-10-02T10:00:00.000Z');

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  return createUsageLimitPauseService({ db, stmts, now: () => NOW, logger: { log() {}, warn() {} } });
}

const refusal = {
  kind: 'claude-usage-limit',
  code: 'claude-usage-limit',
  rateLimitType: 'five_hour',
  resetsAt: '2026-10-02T11:00:00.000Z',
  message: "You've hit your session limit",
};

test('a refusal pauses Claude and Claude Cloud conversations, nothing else', () => {
  const service = setup();
  for (const providerType of ['claude', 'claude-cloud', 'Claude-Cloud ']) {
    const plan = service.planPause({ terminalError: refusal, conversationId: 'conv-1', providerType });
    assert.ok(plan, providerType);
    assert.equal(plan.rateLimitType, 'five_hour');
    assert.equal(plan.auto, true);
    assert.match(plan.noteText, /^⏸ Paused: the Claude 5-hour limit is reached\./);
  }
  for (const providerType of ['cursor', 'github', 'grok', 'openai', '', null]) {
    assert.equal(service.planPause({ terminalError: refusal, conversationId: 'conv-1', providerType }), null, String(providerType));
  }
  assert.equal(service.planPause({ terminalError: { kind: 'other' }, conversationId: 'conv-1', providerType: 'claude-cloud' }), null);
});

// A chat moved to the API key: a turn on the key is never held for the
// subscription's usage limit.
function setupChat({ provider = 'claude' } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const at = new Date(NOW).toISOString();
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'Chat', ?, ?)`).run(at, at);
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, created_at, last_used_at)
    VALUES ('rs-1', 'conv-1', 'sid-1', 'rs-1', 'claude-sonnet-5-5', ?, 'claude-sonnet-5-5', ?, ?)
  `).run(provider, at, at);
  db.prepare(`
    INSERT INTO queue (id, conversation_id, runtime_session_id, model, text, status, timestamp, provider)
    VALUES ('q-refused', 'conv-1', 'rs-1', 'claude-sonnet-5-5', 'build it', 'processing', ?, 'claude')
  `).run(at);
  const emitted = [];
  const queueChanges = [];
  const service = createUsageLimitPauseService({
    db,
    stmts,
    emit: (event, payload) => emitted.push({ event, payload }),
    onQueueChanged: (reason) => queueChanges.push(reason),
    now: () => NOW,
    logger: { log() {}, warn() {} },
  });
  const queueRow = () => db.prepare(`SELECT * FROM queue WHERE id = 'q-refused'`).get();
  const followUps = () => db.prepare(`SELECT * FROM queue WHERE id != 'q-refused'`).all();
  return { db, service, emitted, queueChanges, queueRow, followUps };
}

test('a subscription turn refused after the chat moved to the key: its follow-up runs on the key at once', () => {
  const app = setupChat({ provider: 'claude-api' });
  const plan = app.service.planPause({
    terminalError: refusal,
    conversationId: 'conv-1',
    providerType: 'claude',
    chatProviderType: 'claude-api',
    queueRow: app.queueRow(),
  });
  assert.equal(plan.onApiKey, true);
  assert.match(plan.noteText, /Stopped at the Claude 5-hour limit\. This chat now runs on the Claude API key/);
  const scheduled = app.service.schedulePause(plan, { queueRow: app.queueRow() });
  assert.equal(scheduled.created, true);
  assert.equal(scheduled.state, null);
  const [followUp] = app.followUps();
  assert.equal(followUp.status, 'pending');
  assert.equal(followUp.next_attempt_at, null);
  assert.equal(followUp.provider, 'claude-api');
  assert.equal(JSON.parse(followUp.usage_limit_pause).onApiKey, true);
  assert.equal(app.service.getPause('conv-1'), null);
  assert.deepEqual(app.queueChanges, ['usage-limit-on-api-key']);
});

test('a pause written inside the turn\'s transaction goes with it, and is told only after the commit', () => {
  const app = setupChat();
  const plan = app.service.planPause({ terminalError: refusal, conversationId: 'conv-1', providerType: 'claude', chatProviderType: 'claude', queueRow: app.queueRow() });
  assert.throws(() => app.db.transaction(() => {
    const pending = app.service.schedulePauseInTx(plan, { queueRow: app.queueRow() });
    assert.equal(pending.created, true);
    throw new Error('the done mark failed');
  })(), /the done mark failed/);
  assert.deepEqual(app.followUps(), []);
  assert.equal(app.service.getPause('conv-1'), null);
  assert.deepEqual(app.emitted, []);

  const pending = app.db.transaction(() => app.service.schedulePauseInTx(plan, { queueRow: app.queueRow() }))();
  assert.equal(app.followUps().length, 1);
  assert.deepEqual(app.emitted, []);
  pending.announce();
  assert.ok(app.emitted.some((entry) => entry.event === 'usage_limit_pause'));
  assert.ok(app.service.getPause('conv-1'));
});

test('a turn on the key is never paused', () => {
  const app = setupChat({ provider: 'claude-api' });
  assert.equal(app.service.planPause({ terminalError: refusal, conversationId: 'conv-1', providerType: 'claude-api', chatProviderType: 'claude-api' }), null);
});

test('a switch to the key releases the held turn; the clients hear it after the commit', () => {
  const app = setupChat();
  const plan = app.service.planPause({ terminalError: refusal, conversationId: 'conv-1', providerType: 'claude', chatProviderType: 'claude', queueRow: app.queueRow() });
  assert.equal(plan.onApiKey, undefined);
  app.service.schedulePause(plan, { queueRow: app.queueRow() });
  assert.ok(app.service.getPause('conv-1'));
  app.emitted.length = 0;
  const released = app.service.releaseForBillingSwitch({ conversationId: 'conv-1' });
  assert.ok(released.messageId);
  // Nothing said yet: the switch's transaction has not committed.
  assert.deepEqual(app.emitted, []);
  assert.equal(app.service.getPause('conv-1'), null);
  const [followUp] = app.followUps();
  assert.equal(followUp.next_attempt_at, null);
  assert.equal(JSON.parse(followUp.usage_limit_pause).resumedBy, 'billing-switch');
  released.announce();
  assert.deepEqual(app.emitted.map((entry) => entry.event), ['usage_limit_pause', 'message_status']);
  assert.ok(app.queueChanges.includes('usage-limit-billing-switch'));
  // Nothing held any more: nothing to release.
  assert.equal(app.service.releaseForBillingSwitch({ conversationId: 'conv-1' }), null);
});

test('on a plan-only chat a held turn goes on in plan, the "Approve plan" turn in the agent mode it ran in', () => {
  const APPROVE = 'Plan approved by the user. Do not implement. Finish only the plan-only steps you were given, then stop.';
  for (const [text, expected] of [['build it', 'plan'], [APPROVE, 'agent']]) {
    const app = setupChat();
    app.db.prepare(`UPDATE conversations SET plan_only = 1, preferred_relay_mode = 'plan' WHERE id = 'conv-1'`).run();
    app.db.prepare(`UPDATE queue SET relay_mode = 'agent', text = ? WHERE id = 'q-refused'`).run(text);
    const plan = app.service.planPause({ terminalError: refusal, conversationId: 'conv-1', providerType: 'claude', chatProviderType: 'claude', queueRow: app.queueRow() });
    app.service.schedulePause(plan, { queueRow: app.queueRow() });
    const [followUp] = app.followUps();
    assert.equal(followUp.relay_mode, expected, text);
    assert.equal(app.db.prepare(`SELECT preferred_relay_mode FROM conversations WHERE id = 'conv-1'`).get().preferred_relay_mode, 'plan');
  }
});

test('a chat that is not plan-only goes on in the mode the turn ran in', () => {
  const app = setupChat();
  app.db.prepare(`UPDATE queue SET relay_mode = 'autopilot' WHERE id = 'q-refused'`).run();
  const plan = app.service.planPause({ terminalError: refusal, conversationId: 'conv-1', providerType: 'claude', chatProviderType: 'claude', queueRow: app.queueRow() });
  app.service.schedulePause(plan, { queueRow: app.queueRow() });
  assert.equal(app.followUps()[0].relay_mode, 'autopilot');
});

// Archive refuses while a turn runs and cancels a held follow-up, so this
// does not happen; should a refusal still pause a chat that is archived, its
// follow-up brings the chat back, said once, instead of waiting unseen.
test('a follow-up queued into an archived chat unarchives it and says so once', () => {
  const app = setupChat();
  app.db.prepare(`UPDATE conversations SET archived = 1 WHERE id = 'conv-1'`).run();
  const plan = app.service.planPause({ terminalError: refusal, conversationId: 'conv-1', providerType: 'claude', chatProviderType: 'claude', queueRow: app.queueRow() });
  const scheduled = app.service.schedulePause(plan, { queueRow: app.queueRow() });
  assert.equal(scheduled.created, true);
  assert.equal(app.db.prepare(`SELECT archived FROM conversations WHERE id = 'conv-1'`).get().archived, 0);
  const events = app.emitted.map((entry) => entry.event);
  assert.deepEqual(app.emitted.filter((entry) => entry.event === 'conversation_archived').map((entry) => entry.payload), [{ conversationId: 'conv-1', archived: false }]);
  assert.ok(events.indexOf('conversation_archived') < events.indexOf('user_message'), events.join(','));
  // Held until the reset, then claimed.
  const [followUp] = app.followUps();
  const stmts = createMessageRepository(app.db);
  assert.equal(stmts.findPendingForWorker.get('2026-10-02T12:00:00.000Z', 'sid-1')?.id, followUp.id);
});

test('a follow-up into a live chat announces no unarchive', () => {
  const app = setupChat();
  const plan = app.service.planPause({ terminalError: refusal, conversationId: 'conv-1', providerType: 'claude', chatProviderType: 'claude', queueRow: app.queueRow() });
  app.service.schedulePause(plan, { queueRow: app.queueRow() });
  assert.deepEqual(app.emitted.filter((entry) => entry.event === 'conversation_archived'), []);
});
// Gemini on the Google AI plan: an exhaustion-looking failure pauses the chat
// with a held follow-up that waits for the user's Resume (agy reports no quota).
const geminiFailure = {
  kind: 'gemini-plan-usage-limit',
  code: 'gemini-plan.quota',
  stableCode: 'gemini-plan.quota',
  message: 'RESOURCE_EXHAUSTED: quota exceeded',
};

test('a gemini-plan exhaustion failure is paused until resumed, the note asks; other providers and failures are not', () => {
  const service = setup();
  const plan = service.planPause({ terminalError: geminiFailure, conversationId: 'conv-1', providerType: 'gemini-plan' });
  assert.equal(plan.provider, 'gemini-plan');
  assert.equal(plan.auto, false);
  assert.equal(plan.resumeAt, null);
  assert.equal(plan.resetsAt, null);
  assert.match(plan.noteText, /^⏸ Antigravity limit reached\? agy refused the turn \(RESOURCE_EXHAUSTED: quota exceeded\)\. This chat waits until you resume it\./);
  // What the turn wrote stays above the note.
  assert.match(service.planPause({ terminalError: geminiFailure, conversationId: 'conv-1', providerType: 'gemini-plan', partialText: 'Half done.' }).noteText, /^Half done\.\n\n⏸ Antigravity limit reached\?/);
  // A gemini failure on another provider, a Claude refusal on gemini-plan, an ordinary gemini failure: no pause.
  for (const providerType of ['claude', 'claude-cloud', 'grok', 'gemini']) {
    assert.equal(service.planPause({ terminalError: geminiFailure, conversationId: 'conv-1', providerType }), null, providerType);
  }
  assert.equal(service.planPause({ terminalError: refusal, conversationId: 'conv-1', providerType: 'gemini-plan' }), null);
  assert.equal(service.planPause({ terminalError: { kind: 'gemini-plan-turn-failed', code: 'gemini-plan.turn-error' }, conversationId: 'conv-1', providerType: 'gemini-plan' }), null);
  assert.equal(service.planPause({ terminalError: geminiFailure, conversationId: '', providerType: 'gemini-plan' }), null);
});

test('the note names the reset only when the last quota check showed one still ahead', () => {
  const service = setup();
  const ahead = service.planPause({ terminalError: geminiFailure, conversationId: 'conv-1', providerType: 'gemini-plan', quotaReset: { resetAt: '2026-10-05T00:00:00.000Z', checkedAt: '2026-10-02T09:00:00.000Z' } });
  assert.equal(ahead.resetsAt, '2026-10-05T00:00:00.000Z');
  assert.equal(ahead.auto, false, 'a weekly window never resumes by itself');
  assert.match(ahead.noteText, /The last quota check named the reset: .+\. This chat waits until you resume it\./);
  const past = service.planPause({ terminalError: geminiFailure, conversationId: 'conv-1', providerType: 'gemini-plan', quotaReset: { resetAt: '2026-10-01T00:00:00.000Z' } });
  assert.equal(past.resetsAt, null);
  assert.doesNotMatch(past.noteText, /named the reset/);
});

test('the held gemini-plan follow-up waits, is not claimed, says Gemini, and goes on at Resume', () => {
  const app = setupChat({ provider: 'gemini-plan' });
  const plan = app.service.planPause({ terminalError: geminiFailure, conversationId: 'conv-1', providerType: 'gemini-plan', queueRow: app.queueRow() });
  const scheduled = app.service.schedulePause(plan, { queueRow: app.queueRow() });
  assert.equal(scheduled.created, true);
  const [followUp] = app.followUps();
  assert.equal(followUp.next_attempt_at, '9999-12-31T00:00:00.000Z');
  const pause = JSON.parse(followUp.usage_limit_pause);
  assert.equal(pause.provider, 'gemini-plan');
  assert.deepEqual(pause.prompts, ['build it']);
  assert.match(followUp.text, /^Automatic message from OAR: the work was paused at what looked like the Antigravity limit\./);
  assert.doesNotMatch(followUp.text, /Claude/);
  const state = app.service.getPause('conv-1');
  assert.deepEqual([state.provider, state.providerLabel, state.label, state.auto, state.resumeAt], ['gemini-plan', 'Antigravity', 'limit', false, null]);
  // Held: no worker takes it, even years later.
  const stmts = createMessageRepository(app.db);
  assert.equal(stmts.findPendingForWorker.get('2031-01-01T00:00:00.000Z', 'sid-1'), undefined);
  // Resume: due at once, the worker is woken.
  const resumed = app.service.resumeNow({ conversationId: 'conv-1' });
  assert.equal(resumed.resumed, true);
  assert.equal(app.service.getPause('conv-1'), null);
  assert.equal(app.followUps()[0].next_attempt_at, null);
  assert.equal(JSON.parse(app.followUps()[0].usage_limit_pause).resumedBy, 'user');
  assert.ok(app.queueChanges.includes('usage-limit-resume'));
  assert.equal(stmts.findPendingForWorker.get('2026-10-02T10:00:01.000Z', 'sid-1')?.id, followUp.id);
});

// Codex on the ChatGPT plan: a turn refused at the plan's usage limit
// (codex-errors.mjs codex-plan.usage-limit) pauses like Claude's, with the
// reset of the stored Check Usage reading (codexPlanLimitReset).
const codexFailure = {
  kind: 'openai-codex-turn-failed',
  code: 'codex-plan.usage-limit',
  stableCode: 'codex-plan.usage-limit',
  message: "You've hit your usage limit.",
};

test('a codex-plan usage-limit refusal pauses: a 5-hour reset carries on by itself, a weekly or unknown one waits', () => {
  const service = setup();
  const fiveHour = service.planPause({ terminalError: codexFailure, conversationId: 'conv-1', providerType: 'codex-plan', codexPlanLimitReset: { resetAt: '2026-10-02T12:00:00.000Z', label: '5-hour limit' } });
  assert.equal(fiveHour.provider, 'codex-plan');
  assert.equal(fiveHour.auto, true);
  assert.equal(fiveHour.resetsAt, '2026-10-02T12:00:00.000Z');
  assert.equal(fiveHour.resumeAt, '2026-10-02T12:01:00.000Z');
  assert.match(fiveHour.noteText, /^⏸ Paused: the Codex 5-hour limit is reached\. The turn carries on by itself at /);
  const weekly = service.planPause({ terminalError: codexFailure, conversationId: 'conv-1', providerType: 'codex-plan', codexPlanLimitReset: { resetAt: '2026-10-06T10:00:00.000Z', label: 'Weekly limit' } });
  assert.equal(weekly.auto, false);
  assert.equal(weekly.resumeAt, null);
  assert.equal(weekly.resetsAt, '2026-10-06T10:00:00.000Z');
  assert.match(weekly.noteText, /^⏸ Paused: the Codex weekly limit is reached and resets .+\. Resume the turn once it has\.$/);
  for (const codexPlanLimitReset of [null, { resetAt: '2026-10-01T00:00:00.000Z', label: '5-hour limit' }]) {
    const unknown = service.planPause({ terminalError: codexFailure, conversationId: 'conv-1', providerType: 'codex-plan', codexPlanLimitReset });
    assert.deepEqual([unknown.auto, unknown.resetsAt, unknown.resumeAt], [false, null, null]);
    assert.match(unknown.noteText, /^⏸ Paused: the Codex usage limit is reached\. Check Usage shows when it resets; resume the turn once it has\.$/);
  }
  assert.match(service.planPause({ terminalError: codexFailure, conversationId: 'conv-1', providerType: 'codex-plan', partialText: 'Half done.' }).noteText, /^Half done\.\n\n⏸ Paused: the Codex/);
  assert.doesNotMatch(weekly.noteText, /OpenAI|Claude|engine/);
  // A codex-plan refusal on another provider, a Claude or rate-limit failure on codex-plan: no pause.
  for (const providerType of ['claude', 'claude-cloud', 'openai-codex', 'openai-api', 'gemini-plan']) {
    assert.equal(service.planPause({ terminalError: codexFailure, conversationId: 'conv-1', providerType }), null, providerType);
  }
  assert.equal(service.planPause({ terminalError: refusal, conversationId: 'conv-1', providerType: 'codex-plan' }), null);
  assert.equal(service.planPause({ terminalError: { ...codexFailure, code: 'codex-plan.rate-limit', stableCode: 'codex-plan.rate-limit' }, conversationId: 'conv-1', providerType: 'codex-plan' }), null);
  assert.equal(service.planPause({ terminalError: codexFailure, conversationId: '', providerType: 'codex-plan' }), null);
});

test('the held codex-plan follow-up says Codex, is due at the reset, and the pause state names the window', () => {
  const app = setupChat({ provider: 'codex-plan' });
  const plan = app.service.planPause({ terminalError: codexFailure, conversationId: 'conv-1', providerType: 'codex-plan', queueRow: app.queueRow(), codexPlanLimitReset: { resetAt: '2026-10-02T12:00:00.000Z', label: '5-hour limit' } });
  assert.equal(app.service.schedulePause(plan, { queueRow: app.queueRow() }).created, true);
  const [followUp] = app.followUps();
  assert.equal(followUp.next_attempt_at, '2026-10-02T12:01:00.000Z');
  const pause = JSON.parse(followUp.usage_limit_pause);
  assert.deepEqual([pause.provider, pause.windowLabel, pause.prompts], ['codex-plan', '5-hour limit', ['build it']]);
  assert.match(followUp.text, /^Automatic message from OAR: the work was paused at the Codex usage limit\./);
  assert.doesNotMatch(followUp.text, /Claude|Gemini|OpenAI/);
  const state = app.service.getPause('conv-1');
  assert.deepEqual([state.provider, state.providerLabel, state.label, state.auto, state.resumeAt], ['codex-plan', 'Codex', '5-hour limit', true, '2026-10-02T12:01:00.000Z']);
  const stmts = createMessageRepository(app.db);
  assert.equal(stmts.findPendingForWorker.get('2026-10-02T12:00:30.000Z', 'sid-1'), undefined);
  assert.equal(stmts.findPendingForWorker.get('2026-10-02T12:01:01.000Z', 'sid-1')?.id, followUp.id);
});

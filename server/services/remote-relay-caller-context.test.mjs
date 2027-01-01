import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { AGENT_RIGHT_ANSWERS, PIPELINE_GRANT_CHOICES, REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { DEFAULT_QUESTION_TIMEOUT_MS } from '../../shared/question-timeout.mjs';
import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import {
  createRemoteRelayCallerContext,
  formatApprovalSummary,
  formatRemoteRelayApprovalPrompt,
} from './remote-relay-caller-context.mjs';
import { BOT_PRESS_FOREIGN_CHAT, BOT_PRESS_RELAY, createBotPressHarness } from './telegram-bot-press-test-harness.mjs';

const T0 = '2026-09-20T10:00:00.000Z';
const RELAY = Object.freeze({ id: 'rr_linux', name: 'linux-test', url: 'https://relay-b.example.test' });

function setup({ onSleep, ...options } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const repository = createRemoteRelayRepository(db);
  const emitted = [];
  const pushed = [];
  const logs = [];
  let sleeps = 0;
  let uuidCounter = 0;
  const context = createRemoteRelayCallerContext({
    db,
    repository,
    emit: (event, payload) => emitted.push({ event, payload }),
    notifyQuestion: (question) => pushed.push(question),
    uuid: () => `question-${++uuidCounter}`,
    now: () => new Date(T0),
    sleep: async () => {
      sleeps += 1;
      onSleep?.(sleeps);
    },
    logger: { log: (line) => logs.push(line), warn: (line) => logs.push(line) },
    ...options,
  });
  return { db, repository, context, emitted, pushed, logs, sleeps: () => sleeps };
}

function seedConversation(db, {
  id = 'c-1',
  title = 'report builder',
  preferredMode = 'ask',
  provider = 'claude',
  providerModel = 'claude-sonnet-5',
  preferredEffort = null,
} = {}) {
  db.prepare(`
    INSERT INTO conversations (id, title, preferred_relay_mode, preferred_reasoning_effort, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, title, preferredMode, preferredEffort, T0, T0);
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, created_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(`rs-${id}`, id, `sdk-${id}`, `key-${id}`, providerModel, provider, providerModel, T0, T0);
}

function seedTurn(db, {
  id,
  conversationId = 'c-1',
  status = 'processing',
  mode = 'plan',
  model = 'claude-sonnet-5[1m]',
  processingAt = '2026-09-20T09:59:00.000Z',
  attemptId = `attempt-${id}`,
  owner = 'sdk-c-1',
  text = 'please check linux-test',
  effort = null,
} = {}) {
  db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp) VALUES (?, ?, 'user', ?, ?)`)
    .run(id, conversationId, text, processingAt);
  db.prepare(`
    INSERT INTO queue (id, conversation_id, model, reasoning_effort, relay_mode, text, status, timestamp, processing_at, owner_sdk_session_id, attempt_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, conversationId, model, effort, mode, text, status, processingAt, status === 'processing' ? processingAt : null, owner, attemptId);
}

/** A background continuation turn: a processing queue row with no user message behind it. */
function seedContinuation(db, { id, conversationId = 'c-1', at = '2026-09-20T09:58:00.000Z' } = {}) {
  db.prepare(`
    INSERT INTO queue (id, conversation_id, model, relay_mode, text, status, timestamp, processing_at, owner_sdk_session_id, attempt_id, kind)
    VALUES (?, ?, 'claude-sonnet-5', 'agent', '[background continuation]', 'processing', ?, ?, 'sdk-c-1', ?, 'continuation')
  `).run(id, conversationId, at, at, `attempt-${id}`);
}

function questionRow(db, id) {
  return db.prepare(`SELECT * FROM relay_questions WHERE id = ?`).get(id);
}

// ─── getCallerContext ────────────────────────────────────────────────────────

test('the caller context comes from the live turn, the runtime binding and the conversation', () => {
  const { db, context } = setup();
  seedConversation(db);
  seedTurn(db, { id: 'q-1' });
  assert.deepEqual(context.getCallerContext('c-1'), {
    conversationId: 'c-1',
    title: 'report builder',
    provider: 'claude',
    model: 'claude-sonnet-5[1m]',
    effort: '',
    mode: 'plan',
    planOnly: false,
    processingRowId: 'q-1',
    attemptId: 'attempt-q-1',
    userMessageId: 'q-1',
    hops: 0,
    originRelayIds: [],
    origins: [],
    origin: null,
    turnRows: [{ kind: '', origin: null }],
  });
});

test('a plan-only caller\'s mode is its saved one, not its live turn\'s (the "Approve plan" agent turn)', () => {
  const { db, context } = setup();
  seedConversation(db, { preferredMode: 'plan' });
  db.prepare(`UPDATE conversations SET plan_only = 1 WHERE id = 'c-1'`).run();
  seedTurn(db, { id: 'q-1', mode: 'agent' });
  const caller = context.getCallerContext('c-1');
  assert.equal(caller.mode, 'plan');
  assert.equal(caller.planOnly, true);
  // So create_session's default and the approval card see a plan caller.
  assert.match(formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'create_session', args: { text: 'x' }, caller }), /Mode: plan/);

  const free = setup();
  seedConversation(free.db, { preferredMode: 'plan' });
  seedTurn(free.db, { id: 'q-1', mode: 'agent' });
  assert.equal(free.context.getCallerContext('c-1').mode, 'agent', 'any other caller: the live turn decides');
});

test('the cards name planOnly: the settings change and a plan-only create_session', () => {
  assert.match(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'update_session', args: { session: 'conv-remote-1', planOnly: false, mode: 'agent' }, sessionSettings: { session: 'conv-remote-1', title: 'Plan lane' } }),
    /Mode: agent · planOnly: false/,
  );
  assert.match(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'create_session', args: { text: 'x', planOnly: true }, caller: { mode: 'agent' } }),
    /Mode: plan · Plan only · Provider: /,
  );
});

test('the effort is the live turn\'s, else the one the conversation prefers', () => {
  const live = setup();
  seedConversation(live.db, { preferredEffort: 'low' });
  seedTurn(live.db, { id: 'q-1', effort: 'XHigh' });
  assert.equal(live.context.getCallerContext('c-1').effort, 'xhigh', 'the turn in flight decides');

  const continued = setup();
  seedConversation(continued.db, { preferredEffort: 'medium' });
  seedContinuation(continued.db, { id: 'q-cont' });
  assert.equal(continued.context.getCallerContext('c-1').effort, 'medium', 'a turn without an effort of its own');

  const offTurn = setup();
  seedConversation(offTurn.db, { preferredEffort: 'ultracode' });
  seedTurn(offTurn.db, { id: 'q-old', status: 'done', effort: 'high' });
  assert.equal(offTurn.context.getCallerContext('c-1').effort, 'ultracode', 'a finished turn says nothing about the next');

  const unknown = setup();
  seedConversation(unknown.db);
  assert.equal(unknown.context.getCallerContext('c-1').effort, '');
  assert.equal(unknown.context.getCallerContext('c-missing').effort, '');
});

test('hops come from the origin of the message behind the turn, the highest of a steered pair', () => {
  const { db, repository, context } = setup();
  seedConversation(db);
  seedTurn(db, { id: 'q-1' });
  repository.setMessageOrigin('q-1', { relayId: 'relay-a', relayName: 'win-test', hops: 1 });
  assert.equal(context.getCallerContext('c-1').hops, 1);

  seedTurn(db, { id: 'q-2', processingAt: '2026-09-20T09:59:30.000Z' });
  repository.setMessageOrigin('q-2', { relayId: 'relay-a', relayName: 'win-test', hops: 2 });
  const caller = context.getCallerContext('c-1');
  assert.equal(caller.processingRowId, 'q-1', 'without output the oldest processing row is the live turn');
  assert.equal(caller.hops, 2, 'a folded agent prompt counts too');
  assert.deepEqual(caller.originRelayIds, ['relay-a'], 'one relay, named once');
  // The prompt with the most hops, whole: what a schedule of this turn passes on.
  assert.equal(caller.origin.hops, 2);
  assert.equal(caller.origin.relayId, 'relay-a');
});

test('the relays a turn\'s prompts came from are named: none for the user\'s own words', () => {
  const { db, repository, context } = setup();
  seedConversation(db);
  seedTurn(db, { id: 'q-1' });
  assert.deepEqual(context.getCallerContext('c-1').originRelayIds, []);

  // An agent's prompt folded into the user's turn, then one from another relay.
  seedTurn(db, { id: 'q-2', processingAt: '2026-09-20T09:59:30.000Z' });
  repository.setMessageOrigin('q-2', { relayId: 'relay-a', relayName: 'win-test', hops: 1 });
  assert.deepEqual(context.getCallerContext('c-1').originRelayIds, ['relay-a']);
  seedTurn(db, { id: 'q-3', processingAt: '2026-09-20T09:59:40.000Z' });
  repository.setMessageOrigin('q-3', { relayId: 'relay-b', relayName: 'spare-test', hops: 2 });
  assert.deepEqual(context.getCallerContext('c-1').originRelayIds, ['relay-a', 'relay-b']);
});

test('a background continuation counts the hops of the turn it continues', () => {
  const { db, repository, context } = setup();
  seedConversation(db);
  // Another relay's agent started a turn here (hop 1); it left background work.
  seedTurn(db, { id: 'q-agent', status: 'done', processingAt: '2026-09-20T09:50:00.000Z' });
  repository.setMessageOrigin('q-agent', { relayId: 'relay-a', relayName: 'win-test', hops: 1 });
  seedContinuation(db, { id: 'q-cont', at: '2026-09-20T09:58:00.000Z' });
  const caller = context.getCallerContext('c-1');
  assert.equal(caller.processingRowId, 'q-cont');
  assert.equal(caller.hops, 1, 'the continuation does not reset the count to 0');

  // Messages queued after the continuation started do not change its count.
  seedTurn(db, { id: 'q-later', status: 'pending', processingAt: '2026-09-20T09:59:00.000Z' });
  repository.setMessageOrigin('q-later', { relayId: 'relay-a', relayName: 'win-test', hops: 2 });
  assert.equal(context.getCallerContext('c-1').hops, 1);

  // A human message before the continuation: it continues the human's turn.
  const human = setup();
  seedConversation(human.db);
  seedTurn(human.db, { id: 'q-agent', status: 'done', processingAt: '2026-09-20T09:50:00.000Z' });
  human.repository.setMessageOrigin('q-agent', { relayId: 'relay-a', relayName: 'win-test', hops: 1 });
  seedTurn(human.db, { id: 'q-human', status: 'done', processingAt: '2026-09-20T09:55:00.000Z' });
  seedContinuation(human.db, { id: 'q-cont', at: '2026-09-20T09:58:00.000Z' });
  assert.equal(human.context.getCallerContext('c-1').hops, 0);
});

test('an agent prompt queued behind a human turn does not count against that turn', () => {
  const { db, repository, context } = setup();
  seedConversation(db);
  seedTurn(db, { id: 'q-human' });
  seedTurn(db, { id: 'q-queued', status: 'pending', processingAt: '2026-09-20T09:59:30.000Z' });
  repository.setMessageOrigin('q-queued', { relayId: 'relay-a', relayName: 'win-test', hops: 2 });
  assert.equal(context.getCallerContext('c-1').hops, 0);
});

test('off-turn, the conversation preferences and the latest user message decide', () => {
  const { db, repository, context } = setup();
  seedConversation(db, { preferredMode: 'autopilot', provider: 'github', providerModel: '' });
  db.prepare(`UPDATE runtime_sessions SET model = 'gpt-5.6-luna' WHERE conversation_id = 'c-1'`).run();
  seedTurn(db, { id: 'q-old', status: 'done', processingAt: '2026-09-20T09:00:00.000Z' });
  repository.setMessageOrigin('q-old', { relayId: 'relay-a', relayName: 'win-test', hops: 1 });
  const caller = context.getCallerContext('c-1');
  assert.equal(caller.processingRowId, null);
  assert.equal(caller.userMessageId, null);
  assert.equal(caller.mode, 'autopilot');
  assert.equal(caller.provider, 'github');
  assert.equal(caller.model, 'gpt-5.6-luna');
  assert.equal(caller.hops, 1);

  const unknown = context.getCallerContext('c-missing');
  assert.equal(unknown.provider, 'github');
  assert.equal(unknown.mode, 'agent');
  assert.equal(unknown.hops, 0);
});

test('the live turn is the processing row with the newest output, or the runtime\'s pick', () => {
  const { db, context } = setup();
  seedConversation(db);
  seedTurn(db, { id: 'q-1', mode: 'plan' });
  seedTurn(db, { id: 'q-2', mode: 'agent', processingAt: '2026-09-20T09:59:30.000Z' });
  db.prepare(`
    INSERT INTO relay_stream_events (queue_message_id, conversation_id, relay_mode, seq, text, done, created_at)
    VALUES ('q-2', 'c-1', 'agent', 1, 'working', 0, '2026-09-20T09:59:50.000Z')
  `).run();
  const caller = context.getCallerContext('c-1');
  assert.equal(caller.processingRowId, 'q-2');
  assert.equal(caller.mode, 'agent');

  const injected = setup({ resolveLiveTurnQueueRow: () => ({ id: 'q-1' }) });
  seedConversation(injected.db);
  seedTurn(injected.db, { id: 'q-1' });
  seedTurn(injected.db, { id: 'q-2', processingAt: '2026-09-20T09:59:30.000Z' });
  assert.equal(injected.context.getCallerContext('c-1').processingRowId, 'q-1');
});

// ─── requestApproval ─────────────────────────────────────────────────────────

test('approval puts an Allow / Deny card on the calling turn and resolves on Allow', async () => {
  let harness;
  harness = setup({
    onSleep: () => {
      harness.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = 'Allow' WHERE id = 'question-1'`).run();
    },
  });
  const { db, context, emitted, pushed, logs } = harness;
  seedConversation(db);
  seedTurn(db, { id: 'q-1' });
  const caller = context.getCallerContext('c-1');
  const result = await context.requestApproval({
    conversationId: 'c-1',
    callerContext: caller,
    relay: RELAY,
    action: 'send',
    args: { session: 'conv-remote-1', text: 'Rebuild the sidebar polish widgets' },
  });
  assert.deepEqual(result, { approved: true });

  const row = questionRow(db, 'question-1');
  assert.equal(row.queue_id, 'q-1');
  assert.equal(row.message_id, 'q-1');
  assert.equal(row.conversation_id, 'c-1');
  assert.equal(row.relay_mode, 'plan');
  assert.equal(row.sdk_session_id, 'sdk-c-1');
  assert.equal(row.attempt_id, 'attempt-q-1');
  assert.equal(row.owner_worker_id, null);
  assert.deepEqual(JSON.parse(row.choices), ['Allow', 'Deny']);
  // No mode named: the target keeps its own, so the card names none.
  assert.equal(row.prompt, 'Allow the agent to send a prompt on relay "linux-test" (session conv-rem)?\n\n“Rebuild the sidebar polish widgets”');
  const envelope = JSON.parse(row.request);
  assert.equal(envelope.allowFreeform, false);
  assert.equal(envelope.context.header, 'Remote relay');
  assert.equal(envelope.context.source, 'remote_relay');
  assert.equal(envelope.context.queueMessageId, 'q-1');
  assert.equal(envelope.context.relayMode, 'plan');
  assert.equal(Date.parse(row.expires_at) - Date.parse(row.created_at), DEFAULT_QUESTION_TIMEOUT_MS);

  assert.equal(emitted[0].event, 'relay_question');
  assert.equal(emitted[0].payload.question.id, 'question-1');
  assert.equal(pushed.length, 1);
  assert.match(logs[0], /approval question conv=c-1 send linux-test/);
  assert.ok(!logs.join('\n').includes('sidebar polish widgets'), 'the prompt text stays out of the log');
});

test('a pending approval card exempts the turn from stale recovery', async () => {
  let harness;
  let listedWhilePending;
  const stale = { inactiveBefore: '2026-09-20T11:00:00.000Z', ceilingBefore: null };
  harness = setup({
    onSleep: () => {
      listedWhilePending = createMessageRepository(harness.db).listRecoverableProcessing.all(stale).map((row) => row.id);
      harness.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = 'Deny' WHERE id = 'question-1'`).run();
    },
  });
  seedConversation(harness.db);
  seedTurn(harness.db, { id: 'q-1' });
  const messages = createMessageRepository(harness.db);
  assert.deepEqual(messages.listRecoverableProcessing.all(stale).map((row) => row.id), ['q-1']);
  const result = await harness.context.requestApproval({
    conversationId: 'c-1',
    callerContext: harness.context.getCallerContext('c-1'),
    relay: RELAY,
    action: 'stop',
    args: { session: 'conv-remote-1' },
  });
  assert.deepEqual(listedWhilePending, [], 'not recoverable while the card is open');
  assert.deepEqual(result, { approved: false }, 'Deny');
});

test('a timed-out or cancelled card denies, and an answer that is no choice is not taken for a plain Deny', async () => {
  // The answer route refuses such an answer; one that got into the row anyway
  // fails the call with a reason instead of passing for the user's Deny.
  for (const [status, answer, pattern] of [
    ['timed_out', null, /timed out/],
    ['cancelled', null, /cancelled/],
    ['answered', 'allow it I guess', /neither Allow nor Deny\. Go on without it, or ask the user first\./],
  ]) {
    let harness;
    harness = setup({
      onSleep: () => {
        harness.db.prepare(`UPDATE relay_questions SET status = ?, answer = ? WHERE id = 'question-1'`).run(status, answer);
      },
    });
    seedConversation(harness.db);
    seedTurn(harness.db, { id: 'q-1' });
    const result = await harness.context.requestApproval({
      conversationId: 'c-1',
      callerContext: harness.context.getCallerContext('c-1'),
      relay: RELAY,
      action: 'archive',
      args: { session: 'conv-remote-1' },
    });
    assert.equal(result.approved, false, status);
    if (pattern) assert.match(result.error, pattern);
  }
});

test('without a running turn the approval fails closed and creates no card', async () => {
  const { db, context } = setup();
  seedConversation(db);
  const offTurn = await context.requestApproval({
    conversationId: 'c-1',
    callerContext: context.getCallerContext('c-1'),
    relay: RELAY,
    action: 'send',
    args: { session: 'conv-remote-1', text: 'hi' },
  });
  assert.equal(offTurn.approved, false);
  assert.equal(offTurn.code, CODES.noTurn);

  seedTurn(db, { id: 'q-done', status: 'done' });
  const finished = await context.requestApproval({
    conversationId: 'c-1',
    callerContext: { processingRowId: 'q-done' },
    relay: RELAY,
    action: 'send',
    args: {},
  });
  assert.equal(finished.code, CODES.noTurn, 'a row that is no longer processing is not a turn');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM relay_questions`).get().n, 0);
});

test('an abandoned tool call withdraws its card', async () => {
  const controller = new AbortController();
  let harness;
  harness = setup({ onSleep: () => controller.abort() });
  seedConversation(harness.db);
  seedTurn(harness.db, { id: 'q-1' });
  const result = await harness.context.requestApproval({
    conversationId: 'c-1',
    callerContext: harness.context.getCallerContext('c-1'),
    relay: RELAY,
    action: 'create_session',
    args: { text: 'Start the report builder' },
    signal: controller.signal,
  });
  assert.equal(result.approved, false);
  assert.equal(questionRow(harness.db, 'question-1').status, 'timed_out');
  assert.equal(harness.emitted.at(-1).event, 'relay_question_updated');
  assert.equal(harness.emitted.at(-1).payload.question.status, 'timed_out');
});

test('the card text names the action, the relay and what would be sent', () => {
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'answer_question', args: { choices: ['Dark'], answer: 'and hurry' } }),
    'Allow the agent to answer a question on relay "linux-test"?\n\nAnswer: “Dark, and hurry”',
  );
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'stop', args: { session: 'abcdef123456' } }),
    'Allow the agent to stop the running turn on relay "linux-test" (session abcdef12)?',
  );
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'stop', args: {}, agentPrompts: 30 }),
    'The agent has sent 30 prompts to agents on other relays since your last message. Let it go on?\n\n'
      + 'Allow the agent to stop the running turn on relay "linux-test"?',
  );
  const long = formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'create_session', args: { text: 'w'.repeat(500) } });
  assert.ok(long.includes(`“${'w'.repeat(199)}…”`), 'the first 200 characters');
});

test('a create_session card names an inherited project by its key, never by its id, and is unchanged without a key', () => {
  const args = { text: 'Build the export', project: 'prj_demo01', slice: 'slc_demo01' };
  const plain = formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'create_session', args });
  assert.doesNotMatch(plain, /Project:|prj_|slc_/);
  const shown = formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'create_session', args, projectShown: { project: 'demo', slice: 'export' } });
  // The line sits where a paused card has its project line: right under the question.
  assert.equal(shown, plain.replace('?\n\n', '?\n\nProject: demo · Slice: export\n\n'));
  assert.match(formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'create_session', args, projectShown: { project: 'demo' } }), /\n\nProject: demo\n\n/);
  // The local sessions card names it too.
  assert.match(formatRemoteRelayApprovalPrompt({ relay: { ...RELAY, local: true }, action: 'create_session', args, localSessions: true, projectShown: { project: 'demo', slice: 'export' } }), /Project: demo · Slice: export/);
  // No key, an id in place of a key, or a value that throws: the card as it was.
  for (const projectShown of [null, {}, { project: '' }, { project: 'prj_demo01', slice: 'export' }, { get project() { throw new Error('unreadable'); } }]) {
    assert.equal(formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'create_session', args, projectShown }), plain);
  }
  // A paused card keeps its own line alone.
  const paused = formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'create_session', args, pausedProject: { key: 'demo', pausedUntil: null }, projectShown: { project: 'demo' } });
  assert.doesNotMatch(paused, /Project: demo/);
});

test('update_session cards: the write card lists the settings; the approval card names the first session it did not start and covers the rest', async () => {
  const args = { session: 'conv-abcdef1234', model: 'claude-opus-5', effort: 'high', group: null, thinking_enabled: false, cwd: '/home/dev/next' };
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'update_session', args }),
    'Allow the agent to change the settings of a session on relay "linux-test" (session conv-abc)?\n\n'
      + 'Model: claude-opus-5 · Effort: high · Group: none · Thinking: off · Folder: /home/dev/next (its CLI restarts there)',
  );
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'update_session', args: { session: 'conv-abcdef1234', title: 'Docs pass' }, sessionSettings: { session: 'conv-abcdef1234', title: 'sidebar polish' } }),
    'This agent wants to change the settings of sessions on relay "linux-test" that its conversation did not start (yours or other agents\'), first “sidebar polish” (conv-abc).\n\nTitle: “Docs pass”',
  );
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'update_session', args: { session: 'conv-abcdef1234', image: { size: '1536x1024', quality: 'low', output_format: 'webp' } } }),
    'Allow the agent to change the settings of a session on relay "linux-test" (session conv-abc)?\n\n'
      + 'Image defaults: size 1536x1024, quality low, output format webp',
  );

  let card = null;
  const harness = setup({
    // The user denies while the card waits.
    onSleep: () => {
      card = JSON.parse(questionRow(harness.db, 'question-1').request);
      harness.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = 'Deny' WHERE id = 'question-1'`).run();
    },
  });
  seedConversation(harness.db);
  seedTurn(harness.db, { id: 'q-1' });
  const asked = await harness.context.requestApproval({
    conversationId: 'c-1',
    callerContext: harness.context.getCallerContext('c-1'),
    relay: { name: 'win-test', local: true },
    action: 'update_session',
    args: { session: 'conv-2', effort: 'low' },
    sessionSettings: { session: 'conv-2', title: 'owner chat', changed: ['effort'] },
  });
  assert.equal(asked.approved, false);
  assert.equal(card.context.header, 'Agent sessions');
  assert.match(card.context.rationale, /Allow covers this conversation's later changes to sessions on this relay that it did not start/);

  // Without a running turn there is nobody to ask.
  const none = await harness.context.requestApproval({ conversationId: 'c-1', callerContext: {}, relay: RELAY, action: 'update_session', args: {}, sessionSettings: { session: 'conv-2' } });
  assert.equal(none.code, CODES.noTurn);
  assert.match(none.error, /Changing a session this conversation did not start needs the owner's approval once per conversation/);
});

test('the card says how the remote turn would run: mode, provider, model and folder', () => {
  const caller = { mode: 'plan', provider: 'claude', model: 'claude-sonnet-5' };
  assert.equal(
    formatRemoteRelayApprovalPrompt({
      relay: RELAY,
      action: 'create_session',
      args: { text: 'Build the export', provider: 'openai', model: 'gpt-4o', mode: 'autopilot', cwd: '/home/dev/other' },
      caller,
    }),
    'Allow the agent to start a new session on relay "linux-test"?\n\n'
      + 'Mode: autopilot · Provider: openai · Model: gpt-4o · Folder: /home/dev/other\n\n'
      + '“Build the export”',
  );
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'create_session', args: { text: 'Build the export' }, caller }),
    'Allow the agent to start a new session on relay "linux-test"?\n\nMode: plan · Provider: claude\n\n“Build the export”',
    'the defaults the dispatcher applies: the caller\'s mode and provider',
  );
  assert.match(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'create_session', args: { text: 'x' }, caller: { provider: 'copilot-ish' } }),
    /\n\nProvider: github\n\n/,
    'an unknown caller provider falls back like the dispatcher does',
  );
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'send', args: { session: 'conv-remote-1', text: 'Run it', mode: 'autopilot', model: 'claude-opus-5' }, caller }),
    'Allow the agent to send a prompt on relay "linux-test" (session conv-rem)?\n\nMode: autopilot · Model: claude-opus-5\n\n“Run it”',
  );
  // A send that names a Claude billing says what it does to the bill.
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'send', args: { session: 'conv-remote-1', text: 'Go on', provider: 'claude-api' }, caller }),
    'Allow the agent to send a prompt on relay "linux-test" (session conv-rem)?\n\nSwitches billing to API key\n\n“Go on”',
  );
  assert.match(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'send', args: { session: 'conv-remote-1', text: 'Go on', provider: 'claude' }, caller }),
    /Switches billing to subscription/,
  );
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'stop', args: { session: 'abcdef123456', mode: 'autopilot' }, caller }),
    'Allow the agent to stop the running turn on relay "linux-test" (session abcdef12)?',
    'no turn details for actions that start no turn',
  );
});

// ─── Sessions on this relay itself ───────────────────────────────────────────

const SELF = Object.freeze({ id: 'self', name: 'win-test', url: '', local: true });

test('the once-per-conversation card says what the agent wants to start here and whose accounts pay', async () => {
  let harness;
  harness = setup({
    onSleep: () => {
      harness.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = 'Allow' WHERE id = 'question-1'`).run();
    },
  });
  const { db, context } = harness;
  seedConversation(db, { preferredMode: 'agent' });
  seedTurn(db, { id: 'q-1', mode: 'agent' });
  const result = await context.requestApproval({
    conversationId: 'c-1',
    callerContext: context.getCallerContext('c-1'),
    relay: SELF,
    action: 'create_session',
    args: { provider: 'claude-cloud', repo: 'https://github.com/example-org/sample-repo', branch: 'feature/banner', text: 'Fix the sample banner' },
    localSessions: true,
  });
  assert.deepEqual(result, { approved: true });

  const row = questionRow(db, 'question-1');
  assert.equal(row.queue_id, 'q-1');
  assert.deepEqual(JSON.parse(row.choices), ['Allow', 'Deny']);
  assert.equal(
    row.prompt,
    'This agent wants to start sessions on this relay (claude-cloud, example-org/sample-repo, branch feature/banner). Sessions it starts use this relay\'s accounts.'
      + '\n\nMode: agent · Provider: claude-cloud\n\n“Fix the sample banner”',
  );
  const envelope = JSON.parse(row.request);
  assert.equal(envelope.context.header, 'Agent sessions');
  assert.equal(envelope.context.source, 'remote_relay', 'agents can neither see nor answer it');
  assert.match(envelope.context.rationale, /Allow covers every session/);
  assert.equal(envelope.allowFreeform, false);
});

test('the card names the folder of a local session, or the default one', () => {
  const caller = { mode: 'agent', provider: 'claude' };
  const first = (args) => formatRemoteRelayApprovalPrompt({ relay: SELF, action: 'create_session', args, caller, localSessions: true }).split('\n\n')[0];
  assert.equal(
    first({ text: 'x', cwd: '/home/dev/work' }),
    'This agent wants to start sessions on this relay (claude, /home/dev/work). Sessions it starts use this relay\'s accounts.',
  );
  assert.equal(
    first({ text: 'x', provider: 'cursor' }),
    'This agent wants to start sessions on this relay (cursor, the default folder). Sessions it starts use this relay\'s accounts.',
  );
  assert.equal(
    first({ text: 'x', provider: 'claude-cloud', repo: 'https://github.com/example-org/sample-repo' }),
    'This agent wants to start sessions on this relay (claude-cloud, example-org/sample-repo). Sessions it starts use this relay\'s accounts.',
  );
});

test('the other cards of the local target say "this relay", not a relay name', () => {
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: SELF, action: 'send', args: { session: 'abcdef123456', text: 'Run it', mode: 'ask' }, caller: { mode: 'ask' } }),
    'Allow the agent to send a prompt on this relay (session abcdef12)?\n\nMode: ask\n\n“Run it”',
  );
  // A send that names no mode leaves the target's own: the card names none,
  // whatever mode the caller runs in. A new session still takes the caller's.
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: SELF, action: 'send', args: { session: 'abcdef123456', text: 'Run it' }, caller: { mode: 'ask' } }),
    'Allow the agent to send a prompt on this relay (session abcdef12)?\n\n“Run it”',
  );
  assert.equal(
    formatRemoteRelayApprovalPrompt({ relay: SELF, action: 'stop', args: {}, agentPrompts: 30 }),
    'The agent has sent 30 prompts to other agents since your last message. Let it go on?\n\n'
      + 'Allow the agent to stop the running turn on this relay?',
  );
});

test('Deny on the local-sessions card denies; without a running turn it fails closed and says why', async () => {
  let harness;
  harness = setup({
    onSleep: () => {
      harness.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = 'Deny' WHERE id = 'question-1'`).run();
    },
  });
  const { db, context } = harness;
  seedConversation(db, { preferredMode: 'agent' });
  seedTurn(db, { id: 'q-1', mode: 'agent' });
  const request = { conversationId: 'c-1', relay: SELF, action: 'create_session', args: { text: 'x' }, localSessions: true };
  assert.deepEqual(await context.requestApproval({ ...request, callerContext: context.getCallerContext('c-1') }), { approved: false });

  const idle = setup();
  seedConversation(idle.db);
  const refused = await idle.context.requestApproval({ ...request, callerContext: idle.context.getCallerContext('c-1') });
  assert.equal(refused.approved, false);
  assert.equal(refused.code, CODES.noTurn);
  assert.match(refused.error, /Starting sessions on this relay needs the user's approval once per conversation/);
  assert.equal(idle.db.prepare(`SELECT COUNT(*) AS n FROM relay_questions`).get().n, 0);
});

test('the watch card names every session or all, and a transfer says from where', () => {
  const some = formatRemoteRelayApprovalPrompt({ watch: { kind: 'subscribe', all: false, sessions: [{ id: 'conv-fixture-orbit', title: 'Orbit camera' }], events: ['turn_end', 'error'], heartbeatMinutes: 60 } });
  assert.match(some, /watch “Orbit camera” \(conv-fix\) and be woken by their events/);
  assert.match(some, /Events: turn_end, error · heartbeat every 60 min/);
  const all = formatRemoteRelayApprovalPrompt({ watch: { kind: 'subscribe', all: true, events: ['all_idle'] } });
  assert.match(all, /ALL sessions of this relay, including ones created later/);
  const options = formatRemoteRelayApprovalPrompt({ watch: {
    kind: 'subscribe', all: true, events: ['turn_end'], excludeCount: 2, digestMinutes: 30, quietHours: { from: '23:00', to: '06:00', tz: 'Europe/Berlin' },
  } });
  assert.match(options, /ALL sessions of this relay, including ones created later \(except 2 it leaves out\)/);
  assert.match(options, /Events: turn_end · digest every 30 min · quiet 23:00–06:00 Europe\/Berlin/);
  const transfer = formatRemoteRelayApprovalPrompt({ watch: { kind: 'transfer', from: { id: 'conv-fixture-old', title: 'Old watcher' }, count: 3, all: true } });
  assert.match(transfer, /take over 3 event subscriptions from session “Old watcher” \(conv-fix\) → this session/);
  assert.match(transfer, /Among them: ALL sessions/);
});

test('the create_session card names the group', () => {
  const caller = { mode: 'agent', provider: 'claude' };
  const card = formatRemoteRelayApprovalPrompt({
    relay: RELAY,
    action: 'create_session',
    args: { text: 'Write the release notes', provider: 'claude', group: 'release' },
    caller,
    group: { id: 'grp_0123456789abcdef0123', name: 'Release' },
  });
  assert.equal(
    card,
    'Allow the agent to start a new session on relay "linux-test"?'
      + '\n\nMode: agent · Provider: claude · Group: Release (grp_0123456789abcdef0123)'
      + '\n\n“Write the release notes”',
  );
  // No group: no line. A send never names one.
  assert.doesNotMatch(formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'create_session', args: { text: 'x' }, caller }), /Group:/);
  assert.doesNotMatch(formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'send', args: { text: 'x', session: 's' }, caller, group: { id: 'grp_1', name: 'G' } }), /Group:/);
});

test('the once-per-conversation local card names the group', async () => {
  let harness;
  harness = setup({
    onSleep: () => {
      harness.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = 'Allow' WHERE id = 'question-1'`).run();
    },
  });
  const { db, context } = harness;
  seedConversation(db, { preferredMode: 'agent' });
  seedTurn(db, { id: 'q-1', mode: 'agent' });
  const result = await context.requestApproval({
    conversationId: 'c-1',
    callerContext: context.getCallerContext('c-1'),
    relay: SELF,
    action: 'create_session',
    args: { provider: 'claude', text: 'Check the docs', group: 'docs batch' },
    localSessions: true,
    group: { id: 'grp_docs', name: 'Docs batch' },
  });
  assert.deepEqual(result, { approved: true });
  assert.equal(
    questionRow(db, 'question-1').prompt,
    'This agent wants to start sessions on this relay (claude, the default folder). Sessions it starts use this relay\'s accounts.'
      + '\n\nMode: agent · Provider: claude · Group: Docs batch (grp_docs)\n\n“Check the docs”',
  );
});

// ─── The summary another relay's Inbox shows ───────────────────────

test('the approval summary names the kind, the requesting session and the reason, never the words it would send', () => {
  const caller = { conversationId: 'c-lead-123456', title: 'Lead', provider: 'claude', mode: 'ask' };
  const secret = 'SECRET-PROMPT-TEXT';
  const relay = { name: 'relay-c' };
  const cases = [
    [{ relay, action: 'create_session', args: { text: secret, title: 'Docs pass', model: 'claude-sonnet-5', cwd: '/home/dev/app' }, caller },
      'create_session', 'New session requested by \'Lead\': Docs pass, claude-sonnet-5'],
    [{ relay, action: 'create_session', args: { text: secret }, caller: { conversationId: 'c-lead-123456' } },
      'create_session', 'New session requested by \'c-lead-1\''],
    [{ relay, action: 'send', args: { session: 'conv-1', text: secret }, caller, agentPrompts: 30 },
      'loop_guard', 'Loop guard: 30 prompts by \'Lead\''],
    [{ relay, action: 'send', args: { session: 'conv-1', text: secret }, caller },
      'write', 'Send a prompt on relay "relay-c" requested by \'Lead\''],
    [{ relay, action: 'answer_question', args: { answer: secret, choices: [secret] }, caller },
      'write', 'Answer a question on relay "relay-c" requested by \'Lead\''],
    [{ relay, action: 'ask', args: { question: secret, options: [secret] }, caller },
      'write', 'Ask you a question on behalf of another session on relay "relay-c" requested by \'Lead\''],
    [{ relay: { local: true }, action: 'schedule', args: { text: secret, title: 'Nightly' }, caller },
      'write', 'Schedule a prompt on this relay requested by \'Lead\''],
    [{ relay, action: 'update_session', args: { session: 'conv-77777777', model: 'claude-opus-5' }, caller, sessionSettings: { session: 'conv-77777777', title: 'Worker' } },
      'session_settings', 'Change settings of \'Worker\' requested by \'Lead\''],
    [{ relay, action: 'subscribe', caller, watch: { kind: 'subscribe', sessions: [{ id: 's1' }, { id: 's2' }, { id: 's3' }] } },
      'watch', 'Watch 3 sessions requested by \'Lead\''],
    [{ relay, action: 'subscribe', caller, watch: { kind: 'subscribe', all: true } },
      'watch', 'Watch ALL sessions requested by \'Lead\''],
    [{ relay, action: 'transfer_subscriptions', caller, watch: { kind: 'transfer', count: 1, from: { id: 'c-old' } } },
      'watch', 'Take over 1 event subscription requested by \'Lead\''],
    [{ relay: { local: true }, action: 'create_session', args: { text: secret, cwd: '/home/dev/app' }, caller, localSessions: true },
      'local_sessions', 'Start sessions on this relay requested by \'Lead\''],
  ];
  for (const [input, variant, summary] of cases) {
    const result = formatApprovalSummary(input);
    assert.deepEqual(result, { variant, summary });
    assert.ok(!result.summary.includes(secret), `no prompt, answer or question text: ${result.summary}`);
    assert.ok(!result.summary.includes('/home/dev'), 'no folder');
  }
  const long = formatApprovalSummary({ relay, action: 'create_session', args: { title: 'T'.repeat(200), model: 'M'.repeat(200) }, caller: { title: 'L'.repeat(200) } });
  assert.ok(long.summary.length <= 160);
});

test('the approval card carries its variant and summary in its context', async () => {
  let harness;
  harness = setup({
    onSleep: () => {
      harness.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = 'Deny' WHERE id = 'question-1'`).run();
    },
  });
  const { db, context } = harness;
  seedConversation(db);
  seedTurn(db, { id: 'q-1' });
  await context.requestApproval({
    conversationId: 'c-1',
    callerContext: context.getCallerContext('c-1'),
    relay: RELAY,
    action: 'create_session',
    args: { text: 'Rebuild the sidebar polish widgets', title: 'Sidebar', model: 'claude-sonnet-5' },
  });
  const envelope = JSON.parse(questionRow(db, 'question-1').request);
  assert.equal(envelope.context.variant, 'create_session');
  assert.equal(envelope.context.summary, 'New session requested by \'report builder\': Sidebar, claude-sonnet-5');
});

// ─── The loop guard's card ───────────────────────────────────────────────────

/** A loop guard (or plain) card on q-1, answered with `answer` on the first poll. */
async function answeredApproval(answer, { agentPrompts = 30, relay = RELAY } = {}) {
  let harness;
  harness = setup({
    onSleep: () => {
      harness.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = ? WHERE id = 'question-1'`).run(answer);
    },
  });
  seedConversation(harness.db);
  seedTurn(harness.db, { id: 'q-1' });
  const result = await harness.context.requestApproval({
    conversationId: 'c-1',
    callerContext: harness.context.getCallerContext('c-1'),
    relay,
    action: 'send',
    args: { session: 'conv-remote-1', text: 'Next step' },
    agentPrompts,
  });
  return { result, row: questionRow(harness.db, 'question-1'), pushed: harness.pushed };
}

test('a loop guard card has three choices and says where the session choice is revoked; other cards keep two', async () => {
  const loop = await answeredApproval('Allow');
  assert.deepEqual(JSON.parse(loop.row.choices), ['Allow', 'Allow for this session', 'Deny']);
  const context = JSON.parse(loop.row.request).context;
  assert.equal(context.variant, 'loop_guard');
  assert.match(context.rationale, /Allow for this session stops asking in this conversation until you revoke it in Settings → Relays → Agent sessions\./);
  // The push reads the variant off the formatted question.
  assert.equal(loop.pushed[0].context.variant, 'loop_guard');

  const local = await answeredApproval('Allow', { relay: { id: 'local', name: 'win-test', local: true } });
  assert.ok(JSON.parse(local.row.request).context.rationale.length <= 240, 'within the stored rationale cap');

  const plain = await answeredApproval('Allow', { agentPrompts: 0 });
  assert.deepEqual(JSON.parse(plain.row.choices), ['Allow', 'Deny']);
  assert.doesNotMatch(JSON.parse(plain.row.request).context.rationale, /this session/);
});

test('the loop guard card resolves Allow once, Allow for this session and Deny; typed text is still refused', async () => {
  assert.deepEqual((await answeredApproval('Allow')).result, { approved: true, scope: 'once' });
  assert.deepEqual((await answeredApproval(' allow FOR this session ')).result, { approved: true, scope: 'session' });
  assert.deepEqual((await answeredApproval('Deny')).result, { approved: false });
  const typed = (await answeredApproval('yes, for the session')).result;
  assert.equal(typed.approved, false);
  assert.match(typed.error, /neither Allow nor Deny/);
  // Only a loop guard card knows the third choice.
  const plain = (await answeredApproval('Allow for this session', { agentPrompts: 0 })).result;
  assert.equal(plain.approved, false);
  assert.match(plain.error, /neither Allow nor Deny/);
  assert.deepEqual((await answeredApproval('Allow', { agentPrompts: 0 })).result, { approved: true });
});

// ─── An agent right's card ───────────────────────────────────────────────────

/** An agent right's card on q-1, answered with `answer` on the first poll (null: never). */
async function answeredRightCard(answer, { right = 'groups', detail = 'group "Docs" on relay A', relay = RELAY } = {}) {
  let harness;
  harness = setup({
    onSleep: () => {
      if (answer !== null) harness.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = ? WHERE id = 'question-1'`).run(answer);
    },
  });
  seedConversation(harness.db, { title: 'Lead' });
  seedTurn(harness.db, { id: 'q-1' });
  const result = await harness.context.requestApproval({
    conversationId: 'c-1',
    callerContext: harness.context.getCallerContext('c-1'),
    relay,
    action: 'agent_right',
    agentRight: { right, detail },
  });
  return { result, row: questionRow(harness.db, 'question-1'), pushed: harness.pushed };
}

test('an agent right\'s card has four answers, says what the agent wants and where grants are revoked', async () => {
  const { row, pushed } = await answeredRightCard('Allow once');
  assert.deepEqual(JSON.parse(row.choices), ['Allow once', 'Allow for this session', 'Always allow', 'No']);
  assert.match(row.prompt, /^This agent wants to create session groups and place sessions in them on relay "linux-test": group "Docs" on relay A\./);
  assert.match(row.prompt, /Always allow lets every agent on this relay do it without asking\./);
  const context = JSON.parse(row.request).context;
  assert.equal(context.source, 'remote_relay', 'the same card source as every relay_tool card');
  assert.equal(context.variant, 'agent_right');
  assert.equal(context.header, 'Agent rights');
  assert.match(context.rationale, /Settings → Relays → Agent sessions lists what "Allow for this session" granted and revokes it/);
  assert.equal(context.summary, 'Create session groups and place sessions in them on relay "linux-test" requested by \'Lead\'');
  assert.doesNotMatch(context.summary, /Docs/, 'the detail stays in the card');
  assert.equal(pushed[0].context.variant, 'agent_right');
  const local = await answeredRightCard('No', { right: 'projects', detail: '', relay: { id: 'self', name: 'win-test', local: true } });
  assert.match(local.row.prompt, /^This agent wants to create a project on this relay\./);
});

test('an agent right\'s card resolves each answer to its scope; No and typed text refuse', async () => {
  assert.deepEqual((await answeredRightCard('Allow once')).result, { approved: true, scope: 'once' });
  assert.deepEqual((await answeredRightCard('Allow for this session')).result, { approved: true, scope: 'session' });
  assert.deepEqual((await answeredRightCard(' always ALLOW ')).result, { approved: true, scope: 'always' });
  assert.deepEqual((await answeredRightCard('No')).result, { approved: false });
  const typed = await answeredRightCard('Allow');
  assert.equal(typed.result.approved, false, 'the loop guard\'s Allow is no answer here');
  assert.equal(typed.result.error, 'The approval question was answered with none of its choices.');
  assert.doesNotMatch(typed.result.error, /Allow nor Deny/);
});

test('an agent right\'s card fails closed without a running turn', async () => {
  const { db, context } = setup();
  seedConversation(db);
  const refused = await context.requestApproval({ conversationId: 'c-1', callerContext: context.getCallerContext('c-1'), relay: RELAY, action: 'agent_right', agentRight: { right: 'groups' } });
  assert.equal(refused.approved, false);
  assert.equal(refused.code, CODES.noTurn);
  assert.match(refused.error, /needs the owner's approval, but the conversation has no running turn/);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM relay_questions`).get().n, 0);
});

// ─── A pipeline grant's card ─────────────────────────────────────────────────

/** A pipeline grant's card on q-1, answered with `answer` on the first poll. */
async function answeredPipelineCard(answer, { pipelineGrant = { key: 'chain', level: 'run', scripts: [] }, relay = { id: 'self', name: 'relay-a', local: true } } = {}) {
  let harness;
  harness = setup({
    onSleep: () => harness.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = ? WHERE id = 'question-1'`).run(answer),
  });
  seedConversation(harness.db, { title: 'Lead' });
  seedTurn(harness.db, { id: 'q-1' });
  const result = await harness.context.requestApproval({
    conversationId: 'c-1',
    callerContext: harness.context.getCallerContext('c-1'),
    relay,
    action: 'run_pipeline',
    args: { pipeline: pipelineGrant.key },
    pipelineGrant,
  });
  return { result, row: questionRow(harness.db, 'question-1') };
}

test('a pipeline card says what the level allows: an edit grant covers the script commands, a run grant runs them as they are', () => {
  const caller = { conversationId: 'c-lead-123456', title: 'Lead' };
  const scripts = ['render', 'publish'];
  const edit = formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'update_pipeline', caller, pipelineGrant: { key: 'chain', level: 'edit', scripts } });
  assert.match(edit, /^Allow this agent \(“Lead”\) to edit, run and control the pipeline “chain” on relay "linux-test"\?/);
  assert.match(edit, /The pipeline has script segments \(render, publish\): the grant covers their commands, so the agent can set and change what they run without asking again\./);
  const run = formatRemoteRelayApprovalPrompt({ relay: { local: true }, action: 'run_pipeline', caller, pipelineGrant: { key: 'chain', level: 'run', scripts } });
  assert.match(run, /^Allow this agent \(“Lead”\) to run and control the pipeline “chain” on this relay\?/);
  assert.match(run, /The pipeline has script segments \(render, publish\): a run runs their commands as they are; this grant does not let the agent change them\./);
  assert.doesNotMatch(run, /set and change/);
  const plain = formatRemoteRelayApprovalPrompt({ relay: { local: true }, action: 'control_run', caller, pipelineGrant: { key: 'chain', level: 'run', scripts: [] } });
  assert.doesNotMatch(plain, /script segments/);
  assert.match(plain, /Allow once allows this call only\. Allow for this session lets this conversation's agent do it until the session ends\. No refuses it\./);
  assert.deepEqual(formatApprovalSummary({ relay: { local: true }, action: 'run_pipeline', caller, pipelineGrant: { key: 'chain', level: 'run', scripts } }),
    { variant: 'pipeline_grant', summary: 'Run and control pipeline \'chain\' on this relay requested by \'Lead\'' });
  assert.deepEqual(formatApprovalSummary({ relay: { name: 'relay-c' }, action: 'update_pipeline', caller, pipelineGrant: { key: 'chain', level: 'edit', scripts } }),
    { variant: 'pipeline_grant', summary: 'Edit, run and control pipeline \'chain\' on relay "relay-c" requested by \'Lead\'' });
});

test('an edit card says the grant covers the pipeline\'s own scripts and names the one a call changes; a run card says nothing of them', () => {
  const caller = { conversationId: 'c-lead-123456', title: 'Lead' };
  const own = /The grant covers the pipeline's own scripts as well, so the agent can create, change, rename, revert and delete them without asking again\./;
  const named = formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'update_pipeline', caller, pipelineGrant: { key: 'demo', level: 'edit', scripts: ['room'], script: 'room.py' } });
  assert.match(named, own);
  assert.match(named, /without asking again\. This call changes its script “room\.py”\.\n\n/);
  assert.ok(named.indexOf('script segments (room)') < named.indexOf('own scripts'), 'after the script segments');
  const plain = formatRemoteRelayApprovalPrompt({ relay: { local: true }, action: 'update_pipeline', caller, pipelineGrant: { key: 'demo', level: 'edit', scripts: [] } });
  assert.match(plain, own);
  assert.doesNotMatch(plain, /This call changes its script/);
  const run = formatRemoteRelayApprovalPrompt({ relay: { local: true }, action: 'run_pipeline', caller, pipelineGrant: { key: 'demo', level: 'run', scripts: ['room'], script: 'room.py' } });
  assert.doesNotMatch(run, /own scripts|room\.py/);
});

test('a pipeline card lists its calls of pipelines on paired relays as it lists script segments: a run starts them there, an edit grant covers them', () => {
  const caller = { conversationId: 'c-lead-123456', title: 'Lead' };
  const remoteCalls = ['call: render on build-box', 'pack: zip on relay-c'];
  const run = formatRemoteRelayApprovalPrompt({ relay: { local: true }, action: 'run_pipeline', caller, pipelineGrant: { key: 'chain', level: 'run', scripts: [], remoteCalls } });
  assert.match(run, /\n\nThe pipeline calls pipelines on paired relays \(call: render on build-box, pack: zip on relay-c\): a run starts them there\.\n\n/);
  const edit = formatRemoteRelayApprovalPrompt({ relay: RELAY, action: 'update_pipeline', caller, pipelineGrant: { key: 'chain', level: 'edit', scripts: ['make'], remoteCalls } });
  assert.match(edit, /The pipeline calls pipelines on paired relays \(call: render on build-box, pack: zip on relay-c\): the grant covers these calls, so the agent can add and change them without asking again\./);
  assert.ok(edit.indexOf('script segments (make)') < edit.indexOf('calls pipelines on paired relays'), 'after the script segments');
  const many = Array.from({ length: 12 }, (_, i) => `c${i}: k on relay-${i}`);
  const long = formatRemoteRelayApprovalPrompt({ relay: { local: true }, action: 'run_pipeline', caller, pipelineGrant: { key: 'chain', level: 'run', scripts: [], remoteCalls: many } });
  assert.match(long, / and \d+ more\): a run starts them there\./);
  const none = formatRemoteRelayApprovalPrompt({ relay: { local: true }, action: 'run_pipeline', caller, pipelineGrant: { key: 'chain', level: 'run', scripts: [], remoteCalls: [] } });
  assert.doesNotMatch(none, /paired relays/);
});

test('a pipeline card has no Always allow: once, for this session and No; Always allow typed is no answer', async () => {
  const { row } = await answeredPipelineCard('Allow once');
  assert.deepEqual(JSON.parse(row.choices), ['Allow once', 'Allow for this session', 'No']);
  assert.equal(JSON.parse(row.request).context.header, 'Pipeline');
  assert.deepEqual((await answeredPipelineCard('Allow once')).result, { approved: true, scope: 'once' });
  assert.deepEqual((await answeredPipelineCard('Allow for this session')).result, { approved: true, scope: 'session' });
  assert.deepEqual((await answeredPipelineCard('No')).result, { approved: false });
  const always = await answeredPipelineCard('Always allow');
  assert.equal(always.result.approved, false);
  assert.equal(always.result.error, 'The approval question was answered with none of its choices.');
});

// ─── The action browser's card ───────────────────────────────────────────────

/** The browser card on q-1, answered with `answer` on the first poll. */
async function answeredBrowserCard(answer, { browser = { op: 'screenshot', tab: 12, title: 'Checkout', site: 'shop.example.com:8080', debug: false }, relay = { id: 'self', name: 'relay-a', local: true } } = {}) {
  let harness;
  harness = setup({
    onSleep: () => harness.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = ? WHERE id = 'question-1'`).run(answer),
  });
  seedConversation(harness.db, { title: 'Lead' });
  seedTurn(harness.db, { id: 'q-1' });
  const result = await harness.context.requestApproval({
    conversationId: 'c-1',
    callerContext: harness.context.getCallerContext('c-1'),
    relay,
    action: 'browser',
    args: { relay: 'this', op: browser.op, tab: browser.tab },
    browser,
  });
  return { result, row: questionRow(harness.db, 'question-1') };
}

test('the browser card: its header, three answers, the op and the tab, asked in agent mode too', async () => {
  const { row } = await answeredBrowserCard('Allow once');
  assert.deepEqual(JSON.parse(row.choices), ['Allow once', 'Allow for this session', 'No']);
  assert.match(row.prompt, /^This agent wants to use your browser linked to this relay: screenshot in tab 12 “Checkout” \(shop\.example\.com:8080\)\./);
  assert.match(row.prompt, /Allow for this session lets this conversation's agent run any op in the tabs you share there without asking again, debug ops \(eval, navigate, …\) included\. No refuses it\./);
  assert.doesNotMatch(row.prompt, /debug mode/);
  const context = JSON.parse(row.request).context;
  assert.equal(context.header, 'Browser');
  assert.equal(context.source, 'remote_relay');
  assert.equal(context.summary, 'Use your linked browser on this relay requested by \'Lead\'');
  assert.doesNotMatch(context.summary, /Checkout/, 'the tab stays in the card');
  assert.match(context.rationale, /only in the tabs you share/);
  const debug = await answeredBrowserCard('No', { browser: { op: 'eval', tab: 3, debug: true }, relay: RELAY });
  assert.match(debug.row.prompt, /^This agent wants to use your browser linked to relay "linux-test": eval in tab 3\./);
  assert.match(debug.row.prompt, /debug mode: it can run code in the page/);
});

test('the browser card resolves Allow once, Allow for this session and No; anything else refuses', async () => {
  assert.deepEqual((await answeredBrowserCard('Allow once')).result, { approved: true, scope: 'once' });
  assert.deepEqual((await answeredBrowserCard('Allow for this session')).result, { approved: true, scope: 'session' });
  assert.deepEqual((await answeredBrowserCard('No')).result, { approved: false });
  const typed = await answeredBrowserCard('Allow');
  assert.equal(typed.result.approved, false);
  assert.equal(typed.result.error, 'The approval question was answered with none of its choices.');
});

test('the browser card fails closed without a running turn', async () => {
  const { db, context } = setup();
  seedConversation(db);
  const refused = await context.requestApproval({ conversationId: 'c-1', callerContext: context.getCallerContext('c-1'), relay: RELAY, action: 'browser', browser: { op: 'tabs' } });
  assert.equal(refused.code, CODES.noTurn);
  assert.match(refused.error, /^Using the browser needs the user's approval/);
});

test('turnRows name each processing row: the user\'s, an agent\'s, a relay event, a continuation', () => {
  const { db, context, repository } = setup();
  seedConversation(db);
  seedTurn(db, { id: 'q-user', processingAt: '2026-09-20T09:55:00.000Z' });
  seedTurn(db, { id: 'q-agent', processingAt: '2026-09-20T09:56:00.000Z' });
  repository.setMessageOrigin('q-agent', { kind: 'agent', relayId: 'relay-self-id', conversationId: 'c-lead', local: true, hops: 0 });
  seedTurn(db, { id: 'q-event', processingAt: '2026-09-20T09:57:00.000Z' });
  db.prepare(`UPDATE messages SET kind = 'relay-event' WHERE id = 'q-event'`).run();
  seedContinuation(db, { id: 'q-cont', at: '2026-09-20T09:58:00.000Z' });
  const rows = context.getCallerContext('c-1').turnRows;
  assert.deepEqual(rows.map((row) => row.kind), ['', '', 'relay-event', 'continuation']);
  assert.equal(rows[0].origin, null);
  assert.equal(rows[1].origin.conversationId, 'c-lead');
  assert.equal(rows[1].origin.local, true);

  // Off-turn: no rows at all.
  const idle = setup();
  seedConversation(idle.db);
  assert.deepEqual(idle.context.getCallerContext('c-1').turnRows, []);
});

// ─── Answered by a press in the bot's linked chat ────────────────────────────

// Each card kind: its choices in order and what each one resolves to.
const BOT_CARDS = [
  { name: 'plain Allow / Deny', request: { action: 'send_message', args: { session: 's-2' } },
    labels: ['Allow', 'Deny'],
    resolves: [{ approved: true }, { approved: false }] },
  { name: 'the loop guard', request: { action: 'send_message', args: { session: 's-2' }, agentPrompts: 3 },
    labels: ['Allow', 'Allow for this session', 'Deny'],
    resolves: [{ approved: true, scope: 'once' }, { approved: true, scope: 'session' }, { approved: false }] },
  { name: 'an agent right', request: { action: 'agent_right', agentRight: { right: 'groups', detail: 'group "Docs"' } },
    labels: Object.values(AGENT_RIGHT_ANSWERS),
    resolves: [{ approved: true, scope: 'once' }, { approved: true, scope: 'session' }, { approved: true, scope: 'always' }, { approved: false }] },
  { name: 'a pipeline grant', request: { action: 'run_pipeline', args: { pipeline: 'chain' }, pipelineGrant: { key: 'chain', level: 'run', scripts: [] } },
    labels: [...PIPELINE_GRANT_CHOICES],
    resolves: [{ approved: true, scope: 'once' }, { approved: true, scope: 'session' }, { approved: false }] },
  { name: 'the browser', request: { action: 'browser', args: { op: 'screenshot', tab: 12 }, browser: { op: 'screenshot', tab: 12, title: 'Checkout', site: 'shop.example.com' } },
    labels: ['Allow once', 'Allow for this session', 'No'],
    resolves: [{ approved: true, scope: 'once' }, { approved: true, scope: 'session' }, { approved: false }] },
];

// `press(open, harness)`: the callback data for the open card (null: none).
async function askThroughBot(card, press) {
  const harness = createBotPressHarness({ press: press && ((open) => press(open, harness)) });
  const result = await harness.requestApproval({ conversationId: 'conv-fixture-lead', callerContext: harness.callerContext(), relay: BOT_PRESS_RELAY, ...card.request });
  return { result, harness, row: harness.cards()[0] };
}

test('the waiting approval resumes on a bot press exactly as on an Inbox answer, each choice with its own meaning', async () => {
  for (const card of BOT_CARDS) {
    for (const [index, expected] of card.resolves.entries()) {
      const label = card.labels[index];
      const bot = await askThroughBot(card, (open) => {
        assert.deepEqual(open.choices, card.labels, `${card.name}: the card's choices`);
        return `q:${open.id}:${index}`;
      });
      assert.deepEqual(bot.result, expected, `${card.name}, ${label}`);
      assert.equal(bot.row.status, 'answered');
      assert.equal(bot.row.answer, label, 'the stored answer is the choice itself');
      assert.deepEqual(bot.harness.toasts, [`Answered: ${label}`]);

      // The Inbox's answer of the same choice, through the same route function.
      const inbox = await askThroughBot(card, (open, harness) => {
        assert.equal(harness.answerQuestion(open.id, { answer: label }, { ownSession: true }).status, 200);
        return null;
      });
      assert.deepEqual(bot.result, inbox.result, `${card.name}: the bot's "${label}" is the Inbox's`);
      assert.deepEqual({ status: bot.row.status, answer: bot.row.answer }, { status: inbox.row.status, answer: inbox.row.answer });
    }
  }
});

test('a press out of range, malformed or from another chat is no answer: the card stays open until it times out', async () => {
  const card = BOT_CARDS[1];
  for (const data of [(open) => `q:${open.id}:7`, (open) => `q:${open.id}:x`, (open) => `z:${open.id}:0`]) {
    const { result, row, harness } = await askThroughBot(card, data);
    assert.equal(result.approved, false);
    assert.equal(row.status, 'timed_out');
    assert.equal(row.answer, null);
    assert.ok(harness.toasts.every((text) => !/^Answered/.test(text)), harness.toasts.join(' | '));
  }

  let pressedId = null;
  const foreign = createBotPressHarness({
    press: async (open) => {
      pressedId = open.id;
      await foreign.pressData(`q:${open.id}:0`, { from: BOT_PRESS_FOREIGN_CHAT });
      return null;
    },
  });
  const refused = await foreign.requestApproval({ conversationId: 'conv-fixture-lead', callerContext: foreign.callerContext(), relay: BOT_PRESS_RELAY, ...card.request });
  assert.ok(pressedId);
  assert.equal(refused.approved, false);
  assert.equal(foreign.card(pressedId).status, 'timed_out');
  assert.equal(foreign.card(pressedId).answer, null);
  assert.deepEqual(foreign.toasts, [], 'another chat gets no word back');
  assert.ok(foreign.lines.some((line) => /from a chat other than the linked one was ignored/.test(line)));
  assert.ok(foreign.lines.every((line) => !line.includes(String(BOT_PRESS_FOREIGN_CHAT))), 'its chat id is not logged');
});

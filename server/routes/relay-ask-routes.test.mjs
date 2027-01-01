import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createConversationGroupRepository } from '../repositories/conversation-group-repository.mjs';
import { createRelayAskService } from '../services/relay-ask-service.mjs';
import { markRemoteRelayLoopbackRequest } from '../services/remote-relay-inbound.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal, asAgent, asOwner, asPeer, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { createProjectParts } from '../services/project-tool.mjs';
import { AUTH_ERROR_CODES, ROUTE_ACCESS, routePolicyFor } from '../../shared/relay-route-policy.mjs';
import { RELAY_ASK_REMOTE_PATHS } from '../services/relay-ask-link-service.mjs';
import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { questionExpiresAt } from '../../shared/question-timeout.mjs';
import { registerAskUserRoutes } from './ask-user-routes.mjs';
import { pairedAnswerFailure, registerRelayAskRoutes } from './relay-ask-routes.mjs';
import { createPushDispatchService } from '../services/push-dispatch-service.mjs';
import { createMcpAgentChanges } from '../services/mcp-agent-changes.mjs';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';
import express from 'express';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';
import { createAuthFailureLockout, createRelayAuth } from '../services/relay-auth.mjs';
import { createSignInCodes } from '../services/browser-session-service.mjs';
import { createLocalRequestCheck } from '../services/request-boundary.mjs';
import {
  mintAgentKey, mintAgentTokenWithKey, mintGatewayTokenWithKey, mintOwnerToken, mintStepTokenWithKey, verifyAgentTokenWithKey, verifyStepTokenWithKey,
} from '../../shared/relay-credentials.mjs';

// The routes of questions that don't block: the browser's (the session's
// cards, the Inbox), the question routes an ask's id goes through, and the
// paired relays' (ask, status, withdraw, answer from their Inbox). Answers
// over the pairing, card by card: relay-ask-routes.paired-answers.test.mjs.

const SESSION = 'conv-fixture-worker';
const LEAD = 'conv-fixture-lead';
const NOW = '2026-03-02T10:00:00.000Z';
const PAIRED = { id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', url: 'https://relay-b.example.test', lastStatus: 'online' };
const FROM_PAIRED = { 'x-oar-remote-origin': PAIRED.relayId, 'x-oar-remote-hops': '1' };
// A second paired relay (its own key too).
const OTHER = { id: 'r-other', relayId: 'instance-other', name: 'other-relay', url: 'https://relay-d.example.test', lastStatus: 'online' };
// This relay's instance id (a project's actors carry it).
const SELF_INSTANCE = 'instance-self';

function seed(db) {
  for (const [id, title] of [[SESSION, 'Cache layer'], [LEAD, 'Lead']]) {
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`).run(id, title, NOW, NOW);
  }
  db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES ('q-turn', ?, 'go', 'processing', ?)`).run(SESSION, NOW);
  const insertCard = db.prepare(`
    INSERT INTO relay_questions (id, queue_id, conversation_id, message_id, relay_mode, prompt, choices, request, status, created_at, expires_at)
    VALUES (?, 'q-turn', ?, 'q-turn', 'agent', ?, ?, ?, 'pending', ?, '2999-01-01T00:00:00.000Z')
  `);
  insertCard.run('card-approval', SESSION, 'Allow send to linux-test: "Rebuild the sidebar"?', JSON.stringify(['Allow', 'Deny']),
    JSON.stringify({ request: null, context: { source: 'remote_relay', header: 'Remote relay' }, allowFreeform: false }), NOW);
  insertCard.run('card-ask-user', SESSION, 'Which theme?', JSON.stringify(['Light', 'Dark']),
    JSON.stringify({ request: null, context: null, allowFreeform: true }), NOW);
}

function formatQuestionRow(row) {
  if (!row) return null;
  const envelope = JSON.parse(row.request || '{}') || {};
  return {
    id: row.id,
    queueId: row.queue_id,
    conversationId: row.conversation_id,
    sdkSessionId: row.sdk_session_id || null,
    messageId: row.message_id,
    prompt: row.prompt,
    choices: JSON.parse(row.choices || '[]'),
    context: envelope.context || null,
    allowFreeform: envelope.allowFreeform ?? true,
    requestSchema: null,
    status: row.status,
    answer: row.answer || null,
    createdAt: row.created_at,
    answeredAt: row.answered_at || null,
  };
}

function boot({ inboundEnabled = true, client = null, boards = false, questionNotice = null, pairedRelays = null, notifyAsk = undefined, projects = false, checkAnswer = null, pipelines = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  seed(db);
  const projectEvents = { told: [], emitted: [] };
  const projectParts = projects ? createProjectParts({
    db,
    selfRelayId: SELF_INSTANCE,
    relayEvents: { recordProjectVerification: (entry) => { projectEvents.told.push(entry); return entry.conversationId; } },
    emit: (event) => projectEvents.emitted.push(event),
    logger: { warn() {} },
  }) : null;
  const stmts = createQuestionRepository(db);
  const groups = createConversationGroupRepository(db);
  const told = [];
  const asks = createRelayAskService({
    db,
    relayEvents: { noteQuestion() {}, noteQuestionAnswered: (outcome) => told.push(outcome) },
    ...(notifyAsk ? { notifyAsk } : {}),
    ...(checkAnswer ? { checkAnswer } : {}),
    logger: { log() {}, warn() {} },
  });
  const remoteRelayInbound = {
    listRelays: () => [PAIRED, OTHER],
    selfNames: () => ['bench-relay'],
    inboundEnabled: () => inboundEnabled,
  };
  const calls = [];
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete']) {
    app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  }
  const deps = {
    auth: (_req, _res, next) => next(),
    io: { emit() {} },
    db,
    stmts,
    runtimeState: {},
    uuidv4: () => 'unused',
    ts: () => NOW,
    questionExpiresAt,
    sanitizeRelayQuestionPrompt: ({ prompt }) => String(prompt || ''),
    sanitizeRelayQuestionRequest: () => null,
    sanitizeRelayQuestionContext: () => null,
    parseQuestionRequest: (value) => { try { return JSON.parse(value); } catch { return null; } },
    normalizeQuestionChoices: (choices) => (Array.isArray(choices) ? choices.map(String) : []),
    formatQuestionRow,
    conversationGroups: groups,
    ...(boards ? { formatRelayBoardRow: (row) => formatBoardRow(db, row) } : {}),
    ...(questionNotice ? { questionNotice } : {}),
    normalizeRelayMode: (mode) => String(mode || '').trim() || null,
    DEFAULT_RELAY_MODE: 'agent',
    remoteRelayInbound,
    relayAskService: asks,
    ...(projectParts ? { projects: projectParts } : {}),
    ...(pipelines ? { pipelines } : {}),
    remoteRelayRegistry: {
      selfName: () => 'bench-relay',
      list: () => pairedRelays || [PAIRED, { id: 'r-gone', name: 'gone-relay', url: 'https://relay-c.example.test', lastStatus: 'offline' }],
      get: (id) => (id === PAIRED.id ? PAIRED : null),
    },
    remoteRelayClient: client && {
      async request(relay, method, path, options = {}) {
        calls.push({ relay: relay.id, method, path, body: options.body });
        return client(relay, method, path, options);
      },
    },
  };
  registerAskUserRoutes(app, deps);
  registerRelayAskRoutes(app, deps);
  async function call(method, path, { body = {}, headers = {}, params = {}, query = {}, loopback = false, ownerToken = false, principal = undefined } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = {
      setHeader() {},
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; return res; },
    };
    const req = { body, headers, params, query };
    // Who `auth` would have said is calling: this relay's own relay_tool (the
    // loopback) carries the calling agent's token; a paired relay its own key
    // (the entry its origin header names); everyone else the owner token (a
    // relay this one does not list, or an older one: its claim is unverified).
    const claimed = String(headers['x-oar-remote-origin'] || '');
    const pairedEntry = [PAIRED, OTHER].find((entry) => claimed && entry.relayId === claimed) || null;
    // An explicit caller (null: untagged, nobody).
    if (principal !== undefined) withPrincipal(req, principal);
    else if (loopback) asAgent(markRemoteRelayLoopbackRequest(req), body?.origin?.conversationId || 'loopback-caller');
    else if (pairedEntry && !ownerToken) asPeer(req, pairedEntry);
    else asOwner(req);
    await handler(req, res);
    // The Inbox routes answer after an await of their own.
    await new Promise((resolve) => setImmediate(resolve));
    return captured;
  }
  const card = (id) => db.prepare(`SELECT status, answer FROM relay_questions WHERE id = ?`).get(id);
  // The registered handler itself, to mount behind the real auth.
  const handlerOf = (method, path) => routes.get(`${method} ${path}`);
  return { db, stmts, groups, asks, told, calls, call, card, projectParts, projectEvents, handlerOf };
}

// As server-runtime.mjs formats a board row, reduced to what the Inbox reads.
function formatBoardRow(db, row) {
  if (!row) return null;
  const conversation = db.prepare(`SELECT plan_only FROM conversations WHERE id = ?`).get(row.conversation_id);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    boardType: row.board_type,
    title: row.title,
    body: row.body,
    actions: JSON.parse(row.actions_json || '[]'),
    recommendedAction: row.recommended_action || null,
    status: row.status,
    selectedAction: row.selected_action || null,
    actedAt: row.acted_at || null,
    createdAt: row.created_at,
    planOnly: Number(conversation?.plan_only) === 1,
  };
}

let boardCounter = 0;
function seedBoard(db, { conversationId = SESSION, status = 'pending', boardType = 'plan_ready', createdAt = NOW, actedAt = null, title = 'Plan ready for review', body = '1. Split the parser' } = {}) {
  boardCounter += 1;
  const id = `board-${boardCounter}`;
  db.prepare(`
    INSERT INTO relay_boards (id, queue_id, conversation_id, message_id, board_type, relay_mode, title, body, actions_json, recommended_action, context_json, status, selected_action, acted_at, created_at, updated_at)
    VALUES (?, 'q-turn', ?, ?, ?, 'plan', ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)
  `).run(id, conversationId, `msg-${id}`, boardType, title, body, JSON.stringify([{ id: 'approve_only', label: 'Approve plan' }, { id: 'autopilot', label: 'Implement in autopilot' }]),
    status, status === 'pending' ? null : 'approve_only', actedAt, createdAt, createdAt);
  return id;
}

const QUESTION = { question: 'Which database?', options: ['Postgres', 'SQLite'], detail: '<img src=x onerror=alert(1)>' };

test('an approval-kind answer sent with the pairing token is refused on the card\'s own route, and the card stays open', async () => {
  const fx = boot();
  // Over the pairing a card is answered on the paired-answer route alone,
  // with its answer id; a card is never dismissed.
  for (const id of ['card-approval', 'card-ask-user']) {
    const answered = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.answer, { headers: FROM_PAIRED, body: { id, choice: 'Allow', answer: 'Allow' } });
    assert.equal(answered.status, 400, id);
    assert.equal(answered.body.code, CODES.invalidInput);
    const dismissed = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.dismiss, { headers: FROM_PAIRED, body: { id, answerId: `ans-${id}` } });
    assert.equal(dismissed.status, 400, id);
  }
  // Through the question route with the pairing's headers, or an origin in the body.
  const direct = await fx.call('POST', '/api/relay-question/:id/answer', { headers: FROM_PAIRED, params: { id: 'card-approval' }, body: { answer: 'Allow' } });
  assert.equal(direct.status, 403);
  const bodyOrigin = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id: 'card-approval' }, body: { answer: 'Allow', origin: { relayId: PAIRED.relayId, relayName: 'lab', hops: 1 } } });
  assert.equal(bodyOrigin.status, 403);
  assert.deepEqual({ ...fx.card('card-approval') }, { status: 'pending', answer: null });
  // A card cannot be dismissed at all; the user answers it in its session.
  assert.equal((await fx.call('POST', '/api/relay-question/:id/dismiss', { params: { id: 'card-approval' } })).status, 400);
  assert.equal(fx.card('card-approval').status, 'pending');
});

test('an ask is answered and dismissed through the question routes by the user, never by an agent', async () => {
  const fx = boot();
  const ask = fx.asks.create({ conversationId: SESSION, createdBy: LEAD, ...QUESTION });
  const fromAgent = await fx.call('POST', '/api/relay-question/:id/answer', { headers: FROM_PAIRED, params: { id: ask.id }, body: { answer: 'SQLite' } });
  assert.equal(fromAgent.status, 403);
  assert.match(fromAgent.body.error, /Only the person can answer questions/);
  assert.equal(fromAgent.body.code, 'AUTH_PERSON_REQUIRED');
  const fromOwnAgent = await fx.call('POST', '/api/relay-question/:id/answer', { loopback: true, headers: { 'x-oar-remote-origin': 'instance-self' }, params: { id: ask.id }, body: { answer: 'SQLite' } });
  assert.equal(fromOwnAgent.status, 403, 'this relay\'s own agents neither');
  assert.equal(fx.asks.get(ask.id).status, 'pending');
  const wrong = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id: ask.id }, body: { choice: 'MySQL' } });
  assert.equal(wrong.status, 400);
  const answered = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id: ask.id }, body: { answer: 'sqlite' } });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(answered.body.question.status, 'answered');
  assert.equal(answered.body.question.choice, 'SQLite');
  assert.equal(fx.told.length, 1);
  const again = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id: ask.id }, body: { answer: 'Postgres' } });
  assert.equal(again.status, 409);
  const second = fx.asks.create({ conversationId: SESSION, createdBy: LEAD, question: 'Rename it?' });
  const dismissed = await fx.call('POST', '/api/relay-question/:id/dismiss', { params: { id: second.id } });
  assert.equal(dismissed.body.question.status, 'dismissed');
  assert.equal(fx.told.at(-1).detail.dismissed, true);
  assert.equal((await fx.call('GET', '/api/relay-question/:id', { params: { id: second.id } })).body.question.kind, 'ask');
});

test('a plan stub\'s answer on an archived or moving project is refused with 409 and the project\'s code, the card staying open; its dismissal goes through', async () => {
  let block = { code: 'PROJECT_ARCHIVED', message: 'This card is plan stub ps-0001 of project alpha, which is archived: unarchive the project to answer, or dismiss the card.', projectId: 'prj_a', sliceKey: 'ps-0001' };
  const fx = boot({ checkAnswer: () => block });
  const ask = fx.asks.create({ conversationId: SESSION, createdBy: LEAD, ...QUESTION });
  const archived = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id: ask.id }, body: { answer: 'SQLite' } });
  assert.equal(archived.status, 409);
  assert.deepEqual(archived.body, { error: block.message, code: 'PROJECT_ARCHIVED', projectId: 'prj_a', sliceKey: 'ps-0001' });
  assert.equal(fx.asks.get(ask.id).status, 'pending');
  assert.equal(fx.told.length, 0);
  block = { code: 'PROJECT_MOVING', message: 'This card is plan stub ps-0001 of project alpha, which is moving to another relay: try again shortly.' };
  const moving = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id: ask.id }, body: { answer: 'SQLite' } });
  assert.deepEqual([moving.status, moving.body.code, moving.body.error], [409, 'PROJECT_MOVING', block.message]);
  const dismissed = await fx.call('POST', '/api/relay-question/:id/dismiss', { params: { id: ask.id } });
  assert.equal(dismissed.status, 200, JSON.stringify(dismissed.body));
  assert.equal(dismissed.body.question.status, 'dismissed');
  assert.equal(fx.told.at(-1).detail.dismissed, true);
});

test('a paired relay\'s refusal of an answer sent there reaches this relay\'s Inbox as it came: its 4xx status, code and reason', () => {
  const refusal = Object.assign(new Error('Relay lab-relay answered 409'), {
    code: 'HTTP_409', status: 409,
    remoteBody: { error: 'This card is plan stub ps-0001 of project alpha, which is archived: unarchive the project to answer, or dismiss the card.', code: 'PROJECT_ARCHIVED' },
  });
  assert.deepEqual(pairedAnswerFailure(refusal, PAIRED), { status: 409, body: { error: refusal.remoteBody.error, code: 'PROJECT_ARCHIVED' } });
  // A 4xx without a body keeps the client's own words; no answer at all is 502.
  assert.deepEqual(pairedAnswerFailure(Object.assign(new Error('lab-relay: not found'), { code: 'NOT_FOUND', status: 404 }), PAIRED), { status: 404, body: { error: 'lab-relay: not found', code: 'NOT_FOUND' } });
  const offline = pairedAnswerFailure(Object.assign(new Error(''), { code: '', remoteBody: { code: 'IGNORED' } }), PAIRED);
  assert.deepEqual(offline, { status: 502, body: { error: 'Relay "lab-relay" did not answer.', code: CODES.offline } });
});

test('/api/relay-questions names each card\'s kind, and lists asks only when asked to', async () => {
  const fx = boot();
  const ask = fx.asks.create({ conversationId: SESSION, createdBy: LEAD, ...QUESTION });
  const plain = await fx.call('GET', '/api/relay-questions', { query: { conversationId: SESSION } });
  assert.deepEqual(plain.body.questions.map((question) => [question.id, question.kind]).sort(), [['card-approval', 'approval'], ['card-ask-user', 'ask_user']]);
  const all = await fx.call('GET', '/api/relay-questions', { query: { conversationId: SESSION, includeAsks: '1' } });
  assert.deepEqual(all.body.questions.map((question) => question.kind).sort(), ['approval', 'ask', 'ask_user']);
  const asAgent = await fx.call('GET', '/api/relay-questions', { headers: FROM_PAIRED, query: { conversationId: SESSION, includeAsks: '1' } });
  assert.deepEqual(asAgent.body.questions.map((question) => question.id).sort(), [ask.id, 'card-ask-user'].sort(), 'the approval card stays hidden');
  assert.equal(asAgent.body.questions.find((question) => question.id === ask.id).detail, QUESTION.detail, 'agent text goes out as data');
});

test('a paired relay\'s read of the questions never carries the asking turn\'s queue id; this relay\'s does', async () => {
  const fx = boot();
  const ask = fx.asks.create({ conversationId: SESSION, createdBy: SESSION, queueId: 'q-tern-7', ...QUESTION });
  const own = await fx.call('GET', '/api/relay-questions', { query: { conversationId: SESSION, includeAsks: '1' } });
  assert.equal(own.body.questions.find((question) => question.id === ask.id).queueId, 'q-tern-7');
  const paired = await fx.call('GET', '/api/relay-questions', { headers: FROM_PAIRED, query: { conversationId: SESSION, includeAsks: '1' } });
  const seen = paired.body.questions.find((question) => question.id === ask.id);
  assert.ok(seen, 'the ask is listed');
  assert.equal('queueId' in seen, false);
  const one = await fx.call('GET', '/api/relay-question/:id', { headers: FROM_PAIRED, params: { id: ask.id } });
  assert.equal(one.status, 200);
  assert.equal('queueId' in one.body.question, false);
  const oneHere = await fx.call('GET', '/api/relay-question/:id', { params: { id: ask.id } });
  assert.equal(oneHere.body.question.queueId, 'q-tern-7');
});

test('a session\'s card list is the browser\'s, not an agent\'s', async () => {
  const fx = boot();
  fx.asks.create({ conversationId: SESSION, createdBy: LEAD, ...QUESTION });
  fx.asks.create({ conversationId: LEAD, createdBy: LEAD, question: 'Elsewhere?' });
  const listed = await fx.call('GET', '/api/relay-asks', { query: { conversationId: SESSION } });
  assert.deepEqual(listed.body.asks.map((ask) => ask.question), ['Which database?']);
  assert.equal(listed.body.pending, 2);
  assert.equal((await fx.call('GET', '/api/relay-asks', { headers: FROM_PAIRED })).status, 403);
});

test('a paired relay\'s agent asks here; that relay reads the outcome of its own asks and withdraws them', async () => {
  const fx = boot();
  const asked = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.ask, {
    headers: FROM_PAIRED,
    body: { session: SESSION, ...QUESTION, asker: { conversationId: 'conv-far', title: 'Far lead' } },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const { ask } = asked.body;
  assert.deepEqual(ask.askedBy, { relay: 'lab-relay', conversationId: 'conv-far', title: 'Far lead' });
  const unknownSession = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.ask, { headers: FROM_PAIRED, body: { session: 'conv-nope', question: 'Q?' } });
  assert.equal(unknownSession.status, 404);
  const status = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.status, { headers: FROM_PAIRED, body: { ids: [ask.id] } });
  assert.equal(status.body.asks[0].status, 'pending');
  const other = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.status, { headers: { 'x-oar-remote-origin': 'instance-other' }, body: { ids: [ask.id] } });
  assert.equal(other.body.asks[0].status, 'unknown', 'another relay learns nothing of it');
  // That relay's agent cannot answer it over the pairing; this relay's user answers it here.
  const overPairing = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.answer, {
    headers: FROM_PAIRED,
    body: { id: ask.id, choice: 'Postgres', answerId: 'ans-agent', origin: { relayId: PAIRED.relayId, conversationId: 'conv-far', hops: 1 } },
  });
  assert.equal(overPairing.status, 403, JSON.stringify(overPairing.body));
  assert.equal(overPairing.body.code, 'AUTH_PERSON_REQUIRED');
  assert.equal(fx.asks.get(ask.id).status, 'pending');
  const answered = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id: ask.id }, body: { choice: 'Postgres' } });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.deepEqual(fx.told.at(-1).notify, [SESSION]);
  const after = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.status, { headers: FROM_PAIRED, body: { ids: [ask.id] } });
  assert.deepEqual([after.body.asks[0].status, after.body.asks[0].answer], ['answered', 'Postgres']);
  const second = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.ask, { headers: FROM_PAIRED, body: { session: SESSION, question: 'Again?' } });
  const withdrawn = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.withdraw, { headers: FROM_PAIRED, body: { id: second.body.ask.id } });
  assert.equal(withdrawn.body.ask.status, 'withdrawn');
});

test('a paired relay\'s Inbox learns that a card was answered, never the answer; this relay\'s own Inbox shows it', async () => {
  const fx = boot();
  fx.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = 'Dark, the secret theme', answered_at = ? WHERE id = 'card-ask-user'`)
    .run(new Date().toISOString());
  const remote = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED });
  const there = remote.body.items.find((item) => item.id === 'card-ask-user');
  assert.equal(there.status, 'answered');
  assert.equal('answer' in there, false);
  assert.equal(JSON.stringify(remote.body).includes('secret theme'), false, 'the answer text goes nowhere in it');
  const own = await fx.call('GET', '/api/inbox');
  assert.equal(own.body.relays[0].items.find((item) => item.id === 'card-ask-user').answer, 'Dark, the secret theme');
});

test('a relay without a key here (one-way, or an older OAR) is refused with the reason; a paired relay is named by its name here', async () => {
  const fx = boot();
  const oneWay = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.ask, {
    headers: { 'x-oar-remote-origin': 'instance-unpaired' },
    body: { session: SESSION, question: 'Q?', asker: { conversationId: 'conv-far', relayName: 'far-relay\nx' } },
  });
  assert.equal(oneWay.status, 403);
  assert.equal(oneWay.body.code, CODES.peerKeyRequired);
  assert.equal(oneWay.body.originVerified, false);
  assert.match(oneWay.body.error, /not paired with this relay/);
  assert.match(oneWay.body.error, /Re-pair in Settings → Relays/);
  // The paired relay on the owner token (an older OAR): unverified, refused.
  const older = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.ask, { headers: FROM_PAIRED, ownerToken: true, body: { session: SESSION, question: 'Q?' } });
  assert.equal(older.status, 403);
  assert.equal(older.body.code, CODES.peerKeyRequired);
  const paired = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.ask, {
    headers: FROM_PAIRED,
    body: { session: SESSION, question: 'Q2?', asker: { relayName: 'claims-another-name' } },
  });
  assert.equal(paired.body.ask.askedBy.relay, 'lab-relay');
  // Its person's answer over the pairing is filed under its relay id from its key, not a name it sends.
  const answered = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.answer, { headers: FROM_PAIRED, body: { id: paired.body.ask.id, answer: 'ok', via: 'far-relay', answerId: 'ans-1' } });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(fx.db.prepare(`SELECT answered_via FROM relay_asks WHERE id = ?`).get(paired.body.ask.id).answered_via, PAIRED.relayId);
  // Without the key it gave, nothing is answered.
  const unkeyed = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.answer, { headers: FROM_PAIRED, ownerToken: true, body: { id: paired.body.ask.id, answer: 'ok', answerId: 'ans-2' } });
  assert.equal(unkeyed.status, 403);
  assert.equal(unkeyed.body.code, CODES.peerKeyRequired);
});

test('the paired routes take another relay\'s request only, under the inbound switch', async () => {
  const fx = boot();
  assert.equal((await fx.call('POST', RELAY_ASK_REMOTE_PATHS.ask, { body: { session: SESSION, question: 'Q?' } })).status, 403, 'the browser has its own routes');
  assert.equal((await fx.call('POST', RELAY_ASK_REMOTE_PATHS.ask, { loopback: true, headers: { 'x-oar-remote-origin': 'instance-self' }, body: { session: SESSION, question: 'Q?' } })).status, 403);
  const closed = boot({ inboundEnabled: false });
  const refused = await closed.call('POST', RELAY_ASK_REMOTE_PATHS.ask, { headers: FROM_PAIRED, body: { session: SESSION, question: 'Q?' } });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, CODES.inboundDisabled);
  assert.equal((await closed.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED })).status, 403);
});

test('what a paired relay\'s Inbox gets of this relay: asks, cards to open here, approval cards by their header alone', async () => {
  const fx = boot();
  const ask = fx.asks.create({ conversationId: SESSION, createdBy: LEAD, ...QUESTION });
  const inbox = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED });
  assert.equal(inbox.status, 200);
  assert.equal(inbox.body.pending, 3);
  const byId = new Map(inbox.body.items.map((item) => [item.id, item]));
  assert.equal(byId.get(ask.id).kind, 'ask');
  assert.equal(byId.get(ask.id).detail, QUESTION.detail);
  assert.equal(byId.get('card-ask-user').question, 'Which theme?');
  assert.equal('sdkSessionId' in byId.get('card-ask-user'), false, 'nothing that routes an answer');
  assert.deepEqual(byId.get('card-approval'), {
    id: 'card-approval', kind: 'approval', session: { id: SESSION, title: 'Cache layer', startedBy: 'owner', group: null }, header: 'Remote relay', status: 'pending', createdAt: NOW, question: '',
  });
});

test('a relay added one way (it lists no entry for this one) is not asked for its Inbox: a quiet note, never "not reachable"', async () => {
  const fx = boot({
    pairedRelays: [{ ...PAIRED, peerTokenState: 'unlisted' }],
    client: () => { throw new Error('unexpected'); },
  });
  const inbox = await fx.call('GET', '/api/inbox');
  assert.equal(inbox.status, 200);
  const lab = inbox.body.relays[1];
  assert.deepEqual([lab.id, lab.reachable, lab.oneWay, lab.items.length, 'error' in lab], ['r-lab', true, true, 0, false]);
  assert.equal(lab.note, 'Added one way: lab-relay shows its Inbox only to a relay it lists. To see it here, use Re-pair on relay "lab-relay" in Settings → Relays: it adds this relay there, and both relays then sign in to each other with keys.');
  assert.deepEqual(fx.calls, [], 'nothing is sent to that relay');
});

test('the Inbox lists this relay and every paired relay that answers; an ask there is answered through the pairing', async () => {
  const remoteItem = { id: 'ask_there01', kind: 'ask', session: { id: 'conv-there', title: 'Far worker' }, question: 'Deploy?', options: ['Yes'], status: 'pending', createdAt: NOW };
  const fx = boot({
    client: (_relay, method, path, { body }) => {
      if (method === 'GET' && path.split('?')[0] === RELAY_ASK_REMOTE_PATHS.inbox) return { items: [remoteItem] };
      if (path === RELAY_ASK_REMOTE_PATHS.answer) return { ask: { id: body.id, status: 'answered' } };
      throw new Error('unexpected');
    },
  });
  fx.asks.create({ conversationId: SESSION, createdBy: LEAD, ...QUESTION });
  const inbox = await fx.call('GET', '/api/inbox');
  assert.equal(inbox.status, 200);
  assert.deepEqual(inbox.body.relays.map((relay) => [relay.id, relay.reachable, relay.items.length]), [['self', true, 3], ['r-lab', true, 1], ['r-gone', false, 0]]);
  assert.equal(inbox.body.relays[0].name, 'bench-relay');
  assert.equal(inbox.body.pending, 4);
  // The page learns that a paired relay's cards are answered from here.
  assert.equal(inbox.body.pairedAnswers, true);
  assert.equal(inbox.body.relays[1].url, 'https://relay-b.example.test');
  // A relay whose identity did not say `capabilities.answerLink`: "Open there" only.
  assert.equal(inbox.body.relays[1].answerLink, false);
  assert.deepEqual(fx.calls.map((entry) => entry.relay), ['r-lab'], 'an offline relay is not even asked');
  const callsBefore = fx.calls.length;
  const answered = await fx.call('POST', '/api/inbox/relays/:relayId/asks/:id/answer', { params: { relayId: 'r-lab', id: 'ask_there01' }, body: { choice: 'Yes', answerId: 'ans-there-1' } });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.deepEqual(answered.body, { ask: { id: 'ask_there01', status: 'answered' }, ok: true, answerId: 'ans-there-1' });
  assert.deepEqual(fx.calls.slice(callsBefore).map((entry) => [entry.relay, entry.path, entry.body]), [
    ['r-lab', RELAY_ASK_REMOTE_PATHS.answer, { answer: '', choice: 'Yes', id: 'ask_there01', kind: 'ask', answerId: 'ans-there-1' }],
  ]);
  assert.equal((await fx.call('POST', '/api/inbox/relays/:relayId/asks/:id/answer', { params: { relayId: 'r-nope', id: 'x' } })).status, 404);
  assert.equal((await fx.call('GET', '/api/inbox', { headers: FROM_PAIRED })).status, 403, 'another relay\'s agent reads no Inbox');
});

test('an archived session\'s kept ask: out of the Inbox and its count; with ?archived=1 listed, marked, never counted; asked of paired relays too', async () => {
  const remoteKept = { id: 'ask_there02', kind: 'ask', session: { id: 'conv-there', title: 'Far worker', archived: true }, question: 'Merge?', status: 'pending', createdAt: NOW };
  const fx = boot({
    pairedRelays: [PAIRED],
    client: (_relay, method, path) => {
      if (method === 'GET' && path.split('?')[0] === RELAY_ASK_REMOTE_PATHS.inbox) return { items: path.includes('archived=1') ? [remoteKept] : [] };
      throw new Error('unexpected');
    },
  });
  const ask = fx.asks.create({ conversationId: SESSION, createdBy: LEAD, ...QUESTION });
  fx.db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(SESSION);
  fx.asks.noteConversationArchived(SESSION);
  const plain = await fx.call('GET', '/api/inbox');
  assert.equal(plain.body.relays[0].items.some((item) => item.id === ask.id), false);
  assert.equal(fx.calls.at(-1).path.includes('archived=1'), false);
  const shown = await fx.call('GET', '/api/inbox', { query: { archived: '1' } });
  const mine = shown.body.relays[0].items.find((item) => item.id === ask.id);
  assert.deepEqual([mine.status, mine.session.archived], ['pending', true]);
  assert.equal(fx.calls.at(-1).path, `${RELAY_ASK_REMOTE_PATHS.inbox}?kinds=owner_verify,commit_pending&archived=1&answer=1`);
  assert.deepEqual(shown.body.relays[1].items.map((item) => item.id), ['ask_there02']);
  assert.equal(shown.body.pending, plain.body.pending, 'an archived session\'s cards are never counted');
  // What a paired relay's Inbox reads of this one: the same, on request only.
  const remote = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED });
  assert.equal(remote.body.items.some((item) => item.id === ask.id), false);
  const remoteArchived = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED, query: { archived: '1' } });
  assert.equal(remoteArchived.body.items.find((item) => item.id === ask.id).session.archived, true);
  assert.equal(remoteArchived.body.pending, remote.body.pending);
  // Still answered here as any ask.
  const answered = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id: ask.id }, body: { choice: 'SQLite' } });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
});

// ─── Groups ─────────────────────────────────────────────────────────

test('each Inbox item names the group its session sits in, by the name the sidebar shows; a session in none says null', async () => {
  const fx = boot({ boards: true });
  const named = fx.groups.createGroup({ name: 'Storage work', conversationIds: [SESSION] });
  const ask = fx.asks.create({ conversationId: SESSION, createdBy: LEAD, ...QUESTION });
  const leadAsk = fx.asks.create({ conversationId: LEAD, createdBy: LEAD, question: 'Split the module?' });
  const board = seedBoard(fx.db, { createdAt: '2026-03-02T09:00:00.000Z' });
  const own = await fx.call('GET', '/api/inbox');
  const byId = new Map(own.body.relays[0].items.map((item) => [item.id, item]));
  for (const id of [ask.id, 'card-ask-user', 'card-approval', board]) {
    assert.deepEqual(byId.get(id).session.group, { id: named.id, name: 'Storage work' }, id);
  }
  assert.equal(byId.get(leadAsk.id).session.group, null);
  // Unnamed, a group shows its head's title; renamed, the next read has it.
  const headed = fx.groups.createGroup({ parentConversationId: LEAD, conversationIds: [LEAD] });
  fx.groups.renameGroup(named.id, 'Cache rollout');
  const again = new Map((await fx.call('GET', '/api/inbox')).body.relays[0].items.map((item) => [item.id, item]));
  assert.deepEqual(again.get(leadAsk.id).session.group, { id: headed.id, name: 'Lead' });
  assert.deepEqual(again.get(ask.id).session.group, { id: named.id, name: 'Cache rollout' });
});

test('one Inbox read looks up each session\'s group once and each group once, however many items share them', async () => {
  const fx = boot({ boards: true });
  const shared = fx.groups.createGroup({ name: 'Storage work', conversationIds: [SESSION, LEAD] });
  fx.asks.create({ conversationId: SESSION, createdBy: LEAD, ...QUESTION });
  fx.asks.create({ conversationId: SESSION, createdBy: LEAD, question: 'Keep the old index?' });
  fx.asks.create({ conversationId: LEAD, createdBy: LEAD, question: 'Split the module?' });
  seedBoard(fx.db, { createdAt: '2026-03-02T09:00:00.000Z' });
  const counted = { groupOfConversation: [], describeGroup: [] };
  for (const name of Object.keys(counted)) {
    const real = fx.groups[name].bind(fx.groups);
    fx.groups[name] = (id) => {
      counted[name].push(id);
      return real(id);
    };
  }
  const own = await fx.call('GET', '/api/inbox');
  // Two asks, both cards and the plan card share SESSION; one ask is in LEAD.
  assert.ok(own.body.relays[0].items.filter((item) => item.session.id === SESSION).length >= 4);
  assert.deepEqual([...counted.groupOfConversation].sort(), [LEAD, SESSION].sort());
  assert.deepEqual(counted.describeGroup, [shared.id]);
  // The next read looks them up again: nothing is kept between requests.
  await fx.call('GET', '/api/inbox');
  assert.equal(counted.groupOfConversation.length, 4);
  assert.equal(counted.describeGroup.length, 2);
});

test('a paired relay\'s Inbox read carries the groups; this relay\'s Inbox passes a paired relay\'s through as they came', async () => {
  const fx = boot({
    client: (_relay, method, path) => {
      if (method === 'GET' && path.split('?')[0] === RELAY_ASK_REMOTE_PATHS.inbox) {
        return { items: [
          { id: 'ask_there01', kind: 'ask', session: { id: 'conv-there', title: 'Far worker', group: { id: 'grp-far', name: 'Night jobs' } }, question: 'Deploy?', status: 'pending', createdAt: NOW },
          // A relay before 0.9.32 sends no group.
          { id: 'ask_there02', kind: 'ask', session: { id: 'conv-old', title: 'Old relay' }, question: 'Rename?', status: 'pending', createdAt: NOW },
        ] };
      }
      throw new Error('unexpected');
    },
  });
  const group = fx.groups.createGroup({ name: 'Storage work', conversationIds: [SESSION] });
  const ask = fx.asks.create({ conversationId: SESSION, createdBy: LEAD, ...QUESTION });
  const read = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED });
  assert.equal(read.status, 200);
  for (const item of read.body.items) assert.deepEqual(item.session.group, { id: group.id, name: 'Storage work' }, item.id);
  assert.ok(read.body.items.some((item) => item.id === ask.id));
  const inbox = await fx.call('GET', '/api/inbox');
  const lab = inbox.body.relays.find((relay) => relay.id === PAIRED.id);
  assert.deepEqual(lab.items.map((item) => item.session.group ?? null), [{ id: 'grp-far', name: 'Night jobs' }, null]);
});

test('without the group repository (an older wiring) every item says null', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  seed(db);
  const routes = new Map();
  const app = { get: (path, ...handlers) => routes.set(path, handlers.at(-1)), post() {}, delete() {} };
  registerRelayAskRoutes(app, { auth: (_req, _res, next) => next(), db, stmts: createQuestionRepository(db), formatQuestionRow, remoteRelayInbound: { listRelays: () => [], selfNames: () => [], inboundEnabled: () => true } });
  const captured = {};
  const req = asOwner({ headers: {}, query: {}, params: {}, body: {} });
  await routes.get('/api/inbox')(req, { status() { return this; }, json(payload) { captured.body = payload; return this; } });
  assert.ok(captured.body.relays[0].items.length >= 2);
  for (const item of captured.body.relays[0].items) assert.equal(item.session.group, null, item.id);
});

// ─── Plan cards ─────────────────────────────────────────────────────

test('the Inbox lists each session\'s newest pending plan card and the ones settled in the last day', async () => {
  const fx = boot({ boards: true });
  const older = seedBoard(fx.db, { createdAt: '2026-03-01T10:00:00.000Z', title: 'Old plan' });
  const newest = seedBoard(fx.db, { createdAt: '2026-03-02T09:00:00.000Z', title: 'New plan' });
  const lead = seedBoard(fx.db, { conversationId: LEAD, createdAt: '2026-03-02T08:00:00.000Z' });
  seedBoard(fx.db, { boardType: 'generic', title: 'Not a plan card' });
  const settled = seedBoard(fx.db, { conversationId: LEAD, status: 'acted', actedAt: new Date().toISOString(), title: 'Approved plan' });
  seedBoard(fx.db, { conversationId: LEAD, status: 'dismissed', actedAt: '2020-01-01T00:00:00.000Z', title: 'Long ago' });
  fx.db.prepare(`UPDATE conversations SET plan_only = 1 WHERE id = ?`).run(SESSION);
  const own = await fx.call('GET', '/api/inbox');
  const items = own.body.relays[0].items.filter((item) => item.kind === 'plan');
  assert.deepEqual(items.map((item) => item.id).sort(), [newest, lead, settled].sort());
  assert.ok(!items.some((item) => item.id === older), 'an older pending card stays in its session');
  const item = items.find((entry) => entry.id === newest);
  assert.equal(item.title, 'New plan');
  assert.equal(item.body, '1. Split the parser');
  assert.deepEqual(item.actions.map((action) => action.id), ['approve_only', 'autopilot']);
  assert.equal(item.planOnly, true);
  assert.equal(item.status, 'pending');
  assert.equal(item.session.id, SESSION);
  assert.equal(item.session.title, 'Cache layer');
  const done = items.find((entry) => entry.id === settled);
  assert.equal(done.status, 'acted');
  assert.equal(done.selectedAction, 'approve_only');
  assert.ok(done.actedAt);
  // The badge counts the pending ones with the cards.
  const pendingAll = own.body.relays[0].items.filter((entry) => entry.status === 'pending').length;
  assert.equal(own.body.pending, own.body.relays.reduce((sum, relay) => sum + relay.items.filter((entry) => entry.status === 'pending').length, 0));
  assert.ok(pendingAll >= 2, 'the two pending plan cards count');
});

test('no plan card of a deleted or archived session', async () => {
  const fx = boot({ boards: true });
  seedBoard(fx.db);
  seedBoard(fx.db, { conversationId: LEAD });
  fx.db.prepare(`UPDATE conversations SET status = 'deleted' WHERE id = ?`).run(SESSION);
  fx.db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(LEAD);
  const own = await fx.call('GET', '/api/inbox');
  assert.equal(own.body.relays[0].items.filter((item) => item.kind === 'plan').length, 0);
});

test('a paired relay\'s Inbox gets a plan card\'s title and status alone', async () => {
  const fx = boot({ boards: true });
  const id = seedBoard(fx.db, { title: 'Ship the cache', body: 'secret plan body' });
  const remote = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED });
  const there = remote.body.items.find((item) => item.id === id);
  assert.deepEqual(Object.keys(there).sort(), ['createdAt', 'id', 'kind', 'question', 'session', 'status', 'title']);
  assert.equal(there.kind, 'plan');
  assert.equal(there.title, 'Ship the cache');
  assert.equal(there.question, 'Ship the cache', 'an older Inbox shows it as the card\'s question');
  assert.equal(JSON.stringify(remote.body).includes('secret plan body'), false);
  assert.equal(remote.body.pending, remote.body.items.filter((item) => item.status === 'pending').length);
  // A settled one: the same keys, not when it was settled.
  fx.db.prepare(`UPDATE relay_boards SET status = 'acted', selected_action = 'approve_only', acted_at = ? WHERE id = ?`).run(new Date().toISOString(), id);
  const settled = (await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED })).body.items.find((item) => item.id === id);
  assert.deepEqual(Object.keys(settled).sort(), ['createdAt', 'id', 'kind', 'question', 'session', 'status', 'title']);
  assert.equal(settled.status, 'acted');
});

test('without the board formatter the Inbox lists no plan cards (an older wiring)', async () => {
  const fx = boot();
  seedBoard(fx.db);
  const own = await fx.call('GET', '/api/inbox');
  assert.equal(own.body.relays[0].items.filter((item) => item.kind === 'plan').length, 0);
});
test('a paired relay\'s Inbox gets an approval card\'s variant and summary, still without its text', async () => {
  const fx = boot();
  fx.db.prepare(`UPDATE relay_questions SET request = ? WHERE id = 'card-approval'`).run(JSON.stringify({
    request: null,
    context: { source: 'remote_relay', header: 'Remote relay', variant: 'write', summary: 'Send a prompt on relay "linux-test" requested by \'Lead\'' },
    allowFreeform: false,
  }));
  const inbox = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED });
  const item = inbox.body.items.find((entry) => entry.id === 'card-approval');
  assert.equal(item.question, '');
  assert.equal(item.variant, 'write');
  assert.equal(item.summary, 'Send a prompt on relay "linux-test" requested by \'Lead\'');
  assert.ok(!JSON.stringify(item).includes('Rebuild the sidebar'), 'the card text stays here');
  assert.equal('options' in item, false);
});

// ─── Who pushes a card a turn waits on ─────────────────────────────

const FROM_OTHER = { 'x-oar-remote-origin': 'instance-other', 'x-oar-remote-hops': '1' };

function noticesOf(body) {
  return Object.fromEntries(body.items.filter((item) => 'notice' in item).map((item) => [item.id, [item.notice, item.claimed]]));
}

test('?push=1: this relay\'s own push decides first; a missed card is claimed by the first caller, and the claim sticks', async () => {
  const ledger = new Map([['card-approval', 'pending']]);
  const fx = boot({ boards: true, questionNotice: (id) => ledger.get(id) ?? null });
  fx.asks.create({ conversationId: SESSION, createdBy: LEAD, ...QUESTION });
  seedBoard(fx.db);
  const read = async (headers, push = true) => (await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers, query: push ? { push: '1' } : {} })).body;

  // The approval's push is not settled; the ask_user card was never pushed here (from before a restart).
  assert.deepEqual(noticesOf(await read(FROM_PAIRED)), { 'card-approval': ['wait', undefined], 'card-ask-user': ['you', 'now'] });
  // Only cards a turn waits on (relay_questions rows: approvals,
  // ask_user) say who pushes; a non-blocking ask and a plan card never do.
  const listed = (await read(FROM_PAIRED)).items;
  assert.deepEqual(listed.filter((item) => item.kind === 'ask' || item.kind === 'plan').map((item) => [item.kind, 'notice' in item, 'claimed' in item]), [['ask', false, false], ['plan', false, false]]);
  ledger.set('card-approval', 'reached');
  assert.deepEqual(noticesOf(await read(FROM_PAIRED)), { 'card-approval': ['here', undefined], 'card-ask-user': ['you', 'before'] });
  assert.deepEqual(noticesOf(await read(FROM_OTHER)), { 'card-approval': ['here', undefined], 'card-ask-user': ['other', undefined] });
  ledger.set('card-approval', 'missed');
  assert.deepEqual(noticesOf(await read(FROM_OTHER)), { 'card-approval': ['you', 'now'], 'card-ask-user': ['other', undefined] });
  assert.deepEqual(noticesOf(await read(FROM_PAIRED)), { 'card-approval': ['other', undefined], 'card-ask-user': ['you', 'before'] });
});

test('without ?push=1 nothing is claimed and no notice goes out', async () => {
  const fx = boot({ questionNotice: () => null });
  const plain = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED });
  assert.deepEqual(noticesOf(plain.body), {});
  assert.ok(plain.body.items.every((item) => !('claimed' in item)));
  const pushing = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_OTHER, query: { push: '1' } });
  assert.deepEqual(noticesOf(pushing.body), { 'card-approval': ['you', 'now'], 'card-ask-user': ['you', 'now'] }, 'the plain read claimed nothing');
});

test('a card no longer pending loses its claim; a card that was never claimed is claimable at any age', async () => {
  const fx = boot();
  fx.db.prepare(`UPDATE relay_questions SET created_at = '2026-03-01T00:00:00.000Z'`).run();
  const read = async (headers) => noticesOf((await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers, query: { push: '1' } })).body);
  assert.deepEqual(await read(FROM_PAIRED), { 'card-approval': ['you', 'now'], 'card-ask-user': ['you', 'now'] }, 'without a push service here every card is claimable');
  fx.db.prepare(`UPDATE relay_questions SET status = 'answered', answer = 'Dark', answered_at = ? WHERE id = 'card-ask-user'`).run(NOW);
  assert.deepEqual(await read(FROM_OTHER), { 'card-approval': ['other', undefined] });
  fx.db.prepare(`UPDATE relay_questions SET status = 'pending', answer = NULL, answered_at = NULL WHERE id = 'card-ask-user'`).run();
  assert.deepEqual(await read(FROM_OTHER), { 'card-approval': ['other', undefined], 'card-ask-user': ['you', 'now'] }, 'its old claim went with it');
});

test('a restart of this relay forgets the claims: its cards are claimable again', async () => {
  const read = async (fx, headers) => noticesOf((await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers, query: { push: '1' } })).body);
  const before = boot();
  assert.deepEqual(await read(before, FROM_OTHER), { 'card-approval': ['you', 'now'], 'card-ask-user': ['you', 'now'] });
  assert.deepEqual(await read(before, FROM_PAIRED), { 'card-approval': ['other', undefined], 'card-ask-user': ['other', undefined] });
  const after = boot();
  assert.deepEqual(await read(after, FROM_PAIRED), { 'card-approval': ['you', 'now'], 'card-ask-user': ['you', 'now'] });
});

test('a read whose pending cards fail to load keeps the claims, and claims nothing', async () => {
  const fx = boot();
  const read = async (headers) => noticesOf((await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers, query: { push: '1' } })).body);
  assert.deepEqual(await read(FROM_PAIRED), { 'card-approval': ['you', 'now'], 'card-ask-user': ['you', 'now'] });
  const listQuestions = fx.stmts.listQuestions;
  fx.stmts.listQuestions = { all() { throw new Error('database is locked'); } };
  assert.deepEqual(await read(FROM_OTHER), {}, 'no card listed, none offered');
  fx.stmts.listQuestions = listQuestions;
  assert.deepEqual(await read(FROM_OTHER), { 'card-approval': ['other', undefined], 'card-ask-user': ['other', undefined] }, 'the claims survived the failed read');
  assert.deepEqual(await read(FROM_PAIRED), { 'card-approval': ['you', 'before'], 'card-ask-user': ['you', 'before'] });
});

test('a session\'s card list reads the asks in it (listIn): none it asked elsewhere, no mirrors; each with its turn', async () => {
  const fx = boot();
  const own = fx.asks.create({ conversationId: SESSION, createdBy: SESSION, question: 'Own?', queueId: 'q-turn' });
  fx.asks.create({ conversationId: LEAD, createdBy: SESSION, question: 'For the lead?' });
  fx.asks.addMirror({ relayId: PAIRED.id, createdBy: SESSION, remote: { id: 'ask_there01', question: 'Far?', session: { id: SESSION } } });
  fx.asks.listOf = () => { throw new Error('the card list reads listIn'); };
  const listed = await fx.call('GET', '/api/relay-asks', { query: { conversationId: SESSION } });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.asks.map((ask) => [ask.id, ask.queueId]), [[own.id, 'q-turn']]);
  assert.deepEqual((await fx.call('GET', '/api/relay-asks', { query: { conversationId: LEAD } })).body.asks.map((ask) => ask.question), ['For the lead?']);
});

test('a paired relay never gets an ask\'s queueId: ask, answer, dismiss, withdraw, status and its Inbox', async () => {
  const fx = boot();
  fx.asks.create({ conversationId: SESSION, createdBy: SESSION, question: 'Own?', queueId: 'q-turn' });
  const noQueue = (value, what) => assert.equal(JSON.stringify(value).includes('queueId'), false, what);
  const asked = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.ask, { headers: FROM_PAIRED, body: { session: SESSION, ...QUESTION } });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  noQueue(asked.body, 'ask');
  assert.equal(fx.db.prepare(`SELECT queue_id FROM relay_asks WHERE id = ?`).get(asked.body.ask.id).queue_id, null, 'a paired relay\'s ask stores none');
  const answered = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.answer, { headers: FROM_PAIRED, body: { id: asked.body.ask.id, choice: 'SQLite', answerId: 'ans-1' } });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  noQueue(answered.body, 'answer');
  const second = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.ask, { headers: FROM_PAIRED, body: { session: SESSION, question: 'Rename it?' } });
  const dismissed = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.dismiss, { headers: FROM_PAIRED, body: { id: second.body.ask.id, answerId: 'ans-2' } });
  assert.equal(dismissed.status, 200, JSON.stringify(dismissed.body));
  noQueue(dismissed.body, 'dismiss');
  const third = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.ask, { headers: FROM_PAIRED, body: { session: SESSION, question: 'Later?' } });
  const withdrawn = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.withdraw, { headers: FROM_PAIRED, body: { id: third.body.ask.id } });
  assert.equal(withdrawn.body.ask.status, 'withdrawn');
  noQueue(withdrawn.body, 'withdraw');
  noQueue((await fx.call('POST', RELAY_ASK_REMOTE_PATHS.status, { headers: FROM_PAIRED, body: { ids: [asked.body.ask.id] } })).body, 'status');
  const inbox = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED });
  assert.ok(inbox.body.items.some((item) => item.kind === 'ask' && item.question === 'Own?'));
  for (const item of inbox.body.items.filter((entry) => entry.kind === 'ask')) assert.equal('queueId' in item, false, 'Inbox');
});

// A card's push carries a choice button; the service worker answers it with
// the payload's data alone. The chain here: this relay's push of the card,
// the worker's tap on a choice, the answer route.
const SW_SOURCE = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const SW_SCOPE = 'https://relay-a.example.test/';
const CARD_SESSION = 'sdk-fixture-4e2b';

function seedSessionCard(db, { id = 'card-session', continuationId = null, continuationQuestionId = null } = {}) {
  db.prepare(`
    INSERT INTO relay_questions (id, queue_id, conversation_id, message_id, relay_mode, prompt, choices, request, sdk_session_id, continuation_id, continuation_question_id, status, created_at, expires_at)
    VALUES (?, 'q-turn', ?, 'q-turn', 'agent', 'Ship the patch?', ?, ?, ?, ?, ?, 'pending', ?, '2999-01-01T00:00:00.000Z')
  `).run(id, SESSION, JSON.stringify(['Ship', 'Hold']), JSON.stringify({ request: null, context: null, allowFreeform: true }),
    CARD_SESSION, continuationId, continuationQuestionId, NOW);
  return id;
}

async function pushedQuestionData(db, question) {
  const payloads = [];
  const push = createPushDispatchService({
    db,
    webpush: { sendNotification: async (_subscription, body) => { payloads.push(JSON.parse(body)); return { statusCode: 201 }; } },
    hasActiveDevice: () => false,
    uuid: () => 'sub-fixture-1',
    logger: { warn() {}, log() {} },
  });
  push.upsertSubscription({ deviceId: 'device-fixture', endpoint: 'https://push.example.test/device-fixture', keys: { p256dh: 'p', auth: 'a' } });
  await push.notifyQuestion(question);
  assert.equal(payloads.length, 1, 'one push');
  return payloads[0].data;
}

// The service worker's tap on choice `index`; returns the answer POST's body.
async function tapChoice(data, index) {
  const listeners = new Map();
  const posts = [];
  const self = {
    location: { href: `${SW_SCOPE}sw.js?v=1`, origin: new URL(SW_SCOPE).origin },
    registration: { scope: SW_SCOPE, showNotification: async () => {} },
    clients: { matchAll: async () => [], openWindow: async () => null },
    addEventListener: (type, handler) => listeners.set(type, handler),
  };
  const context = vm.createContext({
    self, URL, console, queueMicrotask,
    fetch: async (url, options) => {
      posts.push({ url, body: JSON.parse(options?.body || '{}') });
      const response = { ok: false, status: 500, json: async () => ({}), clone: () => response };
      return response;
    },
  });
  vm.runInContext(SW_SOURCE, context);
  let done = null;
  listeners.get('notificationclick')({
    action: `choice-${index}`,
    notification: { data, close() {} },
    waitUntil: (promise) => { done = promise; },
  });
  await done;
  assert.equal(posts.length, 1, 'one answer POST');
  assert.equal(posts[0].url, `${SW_SCOPE}api/relay-question/${encodeURIComponent(data.questionId)}/answer`);
  return posts[0].body;
}

test('a card with a session is answered from its push notification: the tap names the card\'s session', async () => {
  const fx = boot();
  const id = seedSessionCard(fx.db);
  const data = await pushedQuestionData(fx.db, formatQuestionRow(fx.db.prepare(`SELECT * FROM relay_questions WHERE id = ?`).get(id)));
  const body = await tapChoice(data, 1);
  const answered = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id }, body });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.deepEqual({ ...fx.card(id) }, { status: 'answered', answer: 'Hold' });
});

test('the session check stays: an answer without the card\'s session, or with another, is refused', async () => {
  const fx = boot();
  const id = seedSessionCard(fx.db);
  const bare = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id }, body: { answer: 'Ship' } });
  assert.equal(bare.status, 403);
  assert.equal(bare.body.error, 'session mismatch');
  const other = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id }, body: { answer: 'Ship', sdk_session_id: 'sdk-fixture-other' } });
  assert.equal(other.status, 403);
  assert.equal(fx.card(id).status, 'pending');
});

test('with continuation routing on, a card of a continuation is answered from its push like the in-app card: by its session', async () => {
  const fx = boot();
  const id = seedSessionCard(fx.db, { continuationId: 'cont-fixture-81', continuationQuestionId: 'cq-fixture-3' });
  const data = await pushedQuestionData(fx.db, formatQuestionRow(fx.db.prepare(`SELECT * FROM relay_questions WHERE id = ?`).get(id)));
  const body = await tapChoice(data, 0);
  const answered = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id }, body });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.deepEqual({ ...fx.card(id) }, { status: 'answered', answer: 'Ship' });
});

// A card only the person answers, and a tool permission card, open the app
// from their push: no choice buttons, no session, a tap opens the
// conversation. Other questions keep their one-tap answer.
function seedContextCard(db, id, context) {
  db.prepare(`
    INSERT INTO relay_questions (id, queue_id, conversation_id, message_id, relay_mode, prompt, choices, request, sdk_session_id, status, created_at, expires_at)
    VALUES (?, 'q-turn', ?, 'q-turn', 'agent', 'Go ahead?', ?, ?, ?, 'pending', ?, '2999-01-01T00:00:00.000Z')
  `).run(id, SESSION, JSON.stringify(['Allow', 'Deny']), JSON.stringify({ request: null, context, allowFreeform: false }), CARD_SESSION, NOW);
  return id;
}

// The service worker draws the push, then the person taps its body.
async function showAndTapBody(payload) {
  const listeners = new Map();
  const shown = [];
  const opened = [];
  const posts = [];
  const self = {
    location: { href: `${SW_SCOPE}sw.js?v=1`, origin: new URL(SW_SCOPE).origin },
    registration: { scope: SW_SCOPE, showNotification: async (title, options) => { shown.push(options); } },
    clients: { matchAll: async () => [], openWindow: async (url) => { opened.push(url); return null; } },
    addEventListener: (type, handler) => listeners.set(type, handler),
  };
  const context = vm.createContext({
    self, URL, console, queueMicrotask,
    Notification: { maxActions: 2 },
    fetch: async (url, options) => {
      posts.push({ url, body: options?.body });
      const response = { ok: true, status: 200, json: async () => ({}), clone: () => response };
      return response;
    },
  });
  vm.runInContext(SW_SOURCE, context);
  let done = null;
  listeners.get('push')({ data: { json: () => payload }, waitUntil: (promise) => { done = promise; } });
  await done;
  assert.equal(shown.length, 1, 'one notification');
  listeners.get('notificationclick')({
    action: '',
    notification: { data: shown[0].data, close() {} },
    waitUntil: (promise) => { done = promise; },
  });
  await done;
  return { actions: shown[0].actions, opened, posts };
}

async function pushedQuestionPayload(db, question, method = 'notifyQuestion') {
  const payloads = [];
  const push = createPushDispatchService({
    db,
    webpush: { sendNotification: async (_subscription, body) => { payloads.push(JSON.parse(body)); return { statusCode: 201 }; } },
    hasActiveDevice: () => false,
    uuid: () => 'sub-fixture-2',
    logger: { warn() {}, log() {} },
  });
  push.upsertSubscription({ deviceId: 'device-fixture', endpoint: 'https://push.example.test/device-fixture', keys: { p256dh: 'p', auth: 'a' } });
  await push[method](question);
  assert.equal(payloads.length, 1, 'one push');
  return payloads[0];
}

const OPENS_APP_CARDS = [
  ['a relay approval of its own agent\'s call', { source: 'remote_relay', header: 'Remote relay' }],
  ['a Safety check', { source: 'ClaudeSafetyCheck', personOnly: true }],
  ['a Safety check on a sensitive file', { source: 'ClaudeSafetyCheck', personOnly: true, kind: 'sensitive-file' }],
  ['a Claude Cloud permission', { source: 'ClaudeCloudPermission' }],
  ['a card marked person-only', { source: 'AskUserQuestion', personOnly: true }],
  ['a Copilot tool permission in ask mode', { source: 'onPermissionRequest', permissionKind: 'shell' }],
];

for (const [label, cardContext] of OPENS_APP_CARDS) {
  test(`${label}: its push has no answer buttons and no session, and a tap opens the conversation`, async () => {
    const fx = boot();
    const id = seedContextCard(fx.db, `card-opens-${OPENS_APP_CARDS.findIndex(([name]) => name === label)}`, cardContext);
    const payload = await pushedQuestionPayload(fx.db, formatQuestionRow(fx.db.prepare(`SELECT * FROM relay_questions WHERE id = ?`).get(id)));
    assert.equal(payload.data.questionId, id);
    assert.equal('choices' in payload.data, false, 'no choices');
    assert.equal('sdkSessionId' in payload.data, false, 'no session');
    const tapped = await showAndTapBody(payload);
    assert.equal(tapped.actions.length, 0, 'no buttons drawn');
    assert.deepEqual(tapped.posts, [], 'nothing answered');
    assert.deepEqual(tapped.opened, [`${SW_SCOPE}?push_conv=${SESSION}`]);
    assert.equal(fx.card(id).status, 'pending');
  });
}

test('a Copilot question that is no permission keeps its one-tap answer', async () => {
  const fx = boot();
  const id = seedContextCard(fx.db, 'card-copilot-input', { source: 'onUserInputRequest', rationale: 'Copilot asks.' });
  const payload = await pushedQuestionPayload(fx.db, formatQuestionRow(fx.db.prepare(`SELECT * FROM relay_questions WHERE id = ?`).get(id)));
  assert.deepEqual(payload.data.choices, ['Allow', 'Deny']);
  assert.equal(payload.data.sdkSessionId, CARD_SESSION);
  const body = await tapChoice(payload.data, 0);
  const answered = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id }, body });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.deepEqual({ ...fx.card(id) }, { status: 'answered', answer: 'Allow' });
});

test('an urgent ask keeps its one-tap answer: it is a question, not an approval', async () => {
  const pushed = [];
  const fx = boot({ notifyAsk: (question) => pushed.push(question) });
  const ask = fx.asks.create({ conversationId: SESSION, createdBy: LEAD, urgency: 'now', ...QUESTION });
  assert.equal(pushed.length, 1, 'urgency "now" reaches the push');
  const payload = await pushedQuestionPayload(fx.db, pushed[0], 'notifyAsk');
  assert.deepEqual(payload.data.choices, ['Postgres', 'SQLite']);
  const body = await tapChoice(payload.data, 1);
  const answered = await fx.call('POST', '/api/relay-question/:id/answer', { params: { id: ask.id }, body });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(fx.asks.get(ask.id).status, 'answered');
});

// ─── Owner verifies ─────────────────────────────────────────────────

const ANSWER_ROUTE = '/api/projects/:projectId/verifications/:verificationId/answer';
const PROJECT_PERSON = { kind: 'person' };
const projectAgent = (conversationId) => ({
  kind: 'agent', relayId: SELF_INSTANCE, conversationId, relayName: 'bench-relay', calledAs: conversationId, rights: [],
  lineage: [{ relayId: SELF_INSTANCE, conversationId }],
});

// A slice the owner verifies, implemented by LEAD and proposed verified by SESSION.
// With `repo`: the project has one, and the verify carries a commit and a
// pending commit check (its reason and ref), all of them evidence.
const SEED_REPO = { url: 'https://example.com/fixture-cache.git', branch: 'main' };
const SEED_COMMIT = 'e'.repeat(40);
const SEED_CHECK = { result: 'pending', reason: 'ref_missing', ref: 'refs/remotes/origin/fixture-ref', remote: 'fixture-remote', commit: SEED_COMMIT, relayId: SELF_INSTANCE, checkedAt: '2026-03-02T09:00:00.000Z' };
function seedVerification(fx, { repo = false } = {}) {
  const service = fx.projectParts.service();
  service.createProject(PROJECT_PERSON, { key: 'cache', name: 'Cache rollout', ...(repo ? { repo: SEED_REPO } : {}) });
  service.addMilestone(PROJECT_PERSON, 'cache', { key: 'm1', title: 'First' });
  service.addSlice(PROJECT_PERSON, 'cache', { milestone: 'm1', key: 'parser', title: 'Split the parser', ownerVerifies: true });
  service.setSliceState(projectAgent(LEAD), 'cache', 'parser', { state: 'in_progress' });
  service.setSliceState(projectAgent(LEAD), 'cache', 'parser', { state: 'implemented', ...(repo ? { commit: SEED_COMMIT } : {}) });
  const asked = service.setSliceState(projectAgent(SESSION), 'cache', 'parser', { state: 'verified', checkNote: 'all green', ...(repo ? { commit: SEED_COMMIT } : {}) },
    repo ? { commitCheck: SEED_CHECK } : {});
  return { service, verificationId: asked.verificationId, projectId: service.readProject('cache').project.id };
}
const parserSlice = (fx) => ({ ...fx.db.prepare(`SELECT state, version, verified_json FROM project_slices WHERE key = 'parser'`).get() });
const ownerItems = async (fx) => (await fx.call('GET', '/api/inbox')).body.relays[0].items.filter((item) => item.kind === 'owner_verify');

test('an agent\'s verify of a slice the owner verifies is one Inbox item here, counted as pending; the person verifies it', async () => {
  const fx = boot({ projects: true });
  const pendingBefore = (await fx.call('GET', '/api/inbox')).body.pending;
  const { verificationId, projectId } = seedVerification(fx);
  const inbox = await fx.call('GET', '/api/inbox');
  const items = inbox.body.relays[0].items.filter((item) => item.kind === 'owner_verify');
  assert.equal(items.length, 1);
  assert.equal(inbox.body.pending, pendingBefore + 1);
  const [item] = items;
  assert.equal(item.id, verificationId);
  assert.equal(item.projectId, projectId);
  assert.deepEqual([item.session.id, item.session.title], [SESSION, 'Cache layer']);
  assert.equal(item.evidence.note, 'all green');
  const out = await fx.call('POST', ANSWER_ROUTE, { params: { projectId, verificationId }, body: { decision: 'verify', version: item.version } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const slice = parserSlice(fx);
  assert.equal(slice.state, 'verified');
  const verified = JSON.parse(slice.verified_json);
  assert.equal(verified.by.kind, 'person');
  assert.equal(verified.proposedBy.conversationId, SESSION);
  assert.deepEqual(fx.projectEvents.told.map((entry) => [entry.conversationId, entry.detail.decision]), [[SESSION, 'verify']]);
  assert.deepEqual(await ownerItems(fx), []);
});

test('Reject through the route needs a note and sends the slice back to in_progress', async () => {
  const fx = boot({ projects: true });
  const { verificationId, projectId } = seedVerification(fx);
  const [item] = await ownerItems(fx);
  const bare = await fx.call('POST', ANSWER_ROUTE, { params: { projectId, verificationId }, body: { decision: 'reject', version: item.version } });
  assert.equal(bare.status, 400);
  assert.equal(parserSlice(fx).state, 'implemented');
  const out = await fx.call('POST', ANSWER_ROUTE, { params: { projectId, verificationId }, body: { decision: 'reject', note: 'the docs are missing', version: item.version } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(parserSlice(fx).state, 'in_progress');
});

test('the answer route is the person\'s: the asking agent\'s token, another session\'s, the cli token, a paired relay\'s key and nobody get 403, and nothing changes', async () => {
  const fx = boot({ projects: true });
  const { verificationId, projectId } = seedVerification(fx);
  const before = parserSlice(fx);
  const callers = [
    ['the asking agent', agentPrincipal(SESSION)],
    ['another session', agentPrincipal(LEAD)],
    ['the cli token', CLI_AGENT_PRINCIPAL],
    ['a paired relay', peerPrincipal(PAIRED)],
    ['nobody', null],
  ];
  for (const [who, principal] of callers) {
    for (const decision of ['verify', 'reject']) {
      const out = await fx.call('POST', ANSWER_ROUTE, { principal, params: { projectId, verificationId }, body: { decision, note: 'fine by me', version: before.version } });
      assert.equal(out.status, 403, `${who} ${decision}`);
    }
  }
  // A paired relay on the owner token (an older relay): unverified, refused.
  const older = await fx.call('POST', ANSWER_ROUTE, { headers: FROM_PAIRED, ownerToken: true, params: { projectId, verificationId }, body: { decision: 'verify', version: before.version } });
  assert.equal(older.status, 403);
  assert.deepEqual(parserSlice(fx), before);
  assert.equal((await ownerItems(fx)).length, 1);
  assert.deepEqual(fx.projectEvents.told, []);
  // The policy table refuses both columns before the route runs.
  const policy = routePolicyFor('POST', ANSWER_ROUTE);
  assert.deepEqual([policy.agent, policy.peer, policy.listed], [ROUTE_ACCESS.deny, ROUTE_ACCESS.deny, true]);
});

test('a slice dropped or moved off implemented: the route answers already decided, nothing changes, the item is gone', async () => {
  for (const move of ['dropped', 'in_progress']) {
    const fx = boot({ projects: true });
    const { service, verificationId, projectId } = seedVerification(fx);
    const [item] = await ownerItems(fx);
    service.setSliceState(PROJECT_PERSON, 'cache', 'parser', { state: move, note: 'changed course' });
    const before = parserSlice(fx);
    const out = await fx.call('POST', ANSWER_ROUTE, { params: { projectId, verificationId }, body: { decision: 'verify', version: item.version } });
    assert.equal(out.status, 409, move);
    assert.equal(out.body.code, 'PROJECT_ALREADY_DECIDED');
    assert.equal(out.body.alreadyDecided, true);
    assert.deepEqual(parserSlice(fx), before, move);
    assert.deepEqual(await ownerItems(fx), [], move);
  }
});

test('an answer with the version of a slice changed since is PROJECT_CONFLICT; without a version it is refused', async () => {
  const fx = boot({ projects: true });
  const { service, verificationId, projectId } = seedVerification(fx);
  const [shown] = await ownerItems(fx);
  service.editSlice(PROJECT_PERSON, 'cache', 'parser', { notes: 'one more case' });
  const stale = await fx.call('POST', ANSWER_ROUTE, { params: { projectId, verificationId }, body: { decision: 'verify', version: shown.version } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'PROJECT_CONFLICT');
  assert.equal(parserSlice(fx).state, 'implemented');
  const none = await fx.call('POST', ANSWER_ROUTE, { params: { projectId, verificationId }, body: { decision: 'verify' } });
  assert.equal(none.status, 400);
  const [reloaded] = await ownerItems(fx);
  const out = await fx.call('POST', ANSWER_ROUTE, { params: { projectId, verificationId }, body: { decision: 'verify', version: reloaded.version } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
});

test('a paired relay gets the item only when it asks for the kind, without evidence or the ids that answer it', async () => {
  const fx = boot({ projects: true });
  const { verificationId } = seedVerification(fx, { repo: true });
  const here = (await ownerItems(fx))[0];
  assert.deepEqual([here.evidence.commit, here.evidence.check.reason, here.evidence.check.ref], [SEED_COMMIT, 'ref_missing', SEED_CHECK.ref], 'the evidence is there to leave out');
  const plain = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED });
  assert.equal(plain.body.items.some((item) => item.kind === 'owner_verify'), false, 'an older relay would show it as answerable');
  const asked = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED, query: { kinds: 'owner_verify' } });
  const item = asked.body.items.find((entry) => entry.kind === 'owner_verify');
  assert.ok(item);
  assert.equal(item.id, verificationId);
  assert.equal(asked.body.pending, plain.body.pending + 1);
  // Only these keys, so a new field reaches a paired relay only on purpose.
  assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'id', 'kind', 'projectKey', 'projectName', 'question', 'requestedBy', 'session', 'sliceKey', 'sliceTitle', 'status']);
  assert.deepEqual(Object.keys(item.requestedBy), ['relayName']);
  const copy = JSON.stringify(item);
  for (const text of ['all green', SEED_COMMIT, 'ref_missing', SEED_CHECK.ref, SEED_CHECK.remote, SEED_REPO.url, SESSION]) assert.equal(copy.includes(text), false, text);
});

test('a paired relay\'s verification is listed read-only here and counted; neither answer route takes its id', async () => {
  const remoteItem = {
    id: 'vrf_there01', kind: 'owner_verify', status: 'pending', session: { id: '', title: null, startedBy: 'agent', group: null },
    question: 'Verify parser · Split the parser', projectKey: 'cache', projectName: 'Cache rollout', sliceKey: 'parser', sliceTitle: 'Split the parser',
    requestedBy: { relayName: 'lab-relay' }, createdAt: NOW,
  };
  const fx = boot({
    projects: true,
    client: (_relay, method, path) => {
      if (method === 'GET' && path === `${RELAY_ASK_REMOTE_PATHS.inbox}?kinds=owner_verify,commit_pending&answer=1`) return { items: [remoteItem] };
      throw new Error(`unexpected ${method} ${path}`);
    },
  });
  const inbox = await fx.call('GET', '/api/inbox');
  const lab = inbox.body.relays.find((relay) => relay.id === PAIRED.id);
  assert.deepEqual(lab.items.map((item) => item.id), ['vrf_there01']);
  assert.equal(inbox.body.pending, inbox.body.relays.reduce((sum, relay) => sum + relay.items.filter((item) => item.status === 'pending').length, 0));
  assert.ok(inbox.body.pending >= 1);
  const callsBefore = fx.calls.length;
  const there = await fx.call('POST', '/api/inbox/relays/:relayId/asks/:id/answer', { params: { relayId: PAIRED.id, id: 'vrf_there01' }, body: { kind: 'owner_verify', choice: 'Verify' } });
  assert.equal(there.status, 409);
  assert.equal(there.body.code, 'ANSWER_ON_THAT_RELAY');
  assert.equal(fx.calls.length, callsBefore, 'nothing is sent to that relay');
  // And here, a paired relay cannot answer this relay's verification.
  const { verificationId } = seedVerification(fx);
  const overPairing = await fx.call('POST', RELAY_ASK_REMOTE_PATHS.answer, { headers: FROM_PAIRED, body: { id: verificationId, kind: 'ask_user', choice: 'Verify', answer: 'Verify', answerId: 'ans-vrf' } });
  assert.equal(overPairing.status, 404);
  assert.equal(overPairing.body.code, CODES.notFound);
  assert.equal(parserSlice(fx).state, 'implemented');
});

// A slice verified by an agent with a pending commit check, 3 hours ago: the
// warning commit_pending, and its project's Inbox item.
function seedCommitPending(fx) {
  const service = fx.projectParts.service();
  service.createProject(PROJECT_PERSON, { key: 'cache', name: 'Cache rollout', repo: SEED_REPO });
  service.addMilestone(PROJECT_PERSON, 'cache', { key: 'm1', title: 'First' });
  service.addSlice(PROJECT_PERSON, 'cache', { milestone: 'm1', key: 'parser', title: 'Split the parser' });
  service.setSliceState(projectAgent(LEAD), 'cache', 'parser', { state: 'in_progress' });
  service.setSliceState(projectAgent(LEAD), 'cache', 'parser', { state: 'implemented', commit: SEED_COMMIT });
  service.setSliceState(projectAgent(SESSION), 'cache', 'parser', { state: 'verified', checkNote: 'all green', commit: SEED_COMMIT }, { commitCheck: SEED_CHECK });
  const at = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  fx.db.prepare(`UPDATE project_slices SET verified_json = json_set(verified_json, '$.at', ?) WHERE key = 'parser'`).run(at);
  const projectId = service.readProject('cache').project.id;
  fx.projectParts.warnings().evaluate(projectId);
  return { service, projectId };
}

test('a verified slice whose commit check stays pending is one Inbox item here, counted; a paired relay gets it read-only, only when it asks for the kind', async () => {
  const fx = boot({ projects: true });
  const pendingBefore = (await fx.call('GET', '/api/inbox')).body.pending;
  const { projectId } = seedCommitPending(fx);
  const inbox = await fx.call('GET', '/api/inbox');
  const items = inbox.body.relays[0].items.filter((item) => item.kind === 'commit_pending');
  assert.equal(items.length, 1);
  assert.equal(inbox.body.pending, pendingBefore + 1);
  const [item] = items;
  assert.equal(item.id, `commit_pending:${projectId}`);
  assert.equal(item.projectId, projectId);
  assert.deepEqual(item.slices.map((slice) => [slice.sliceKey, slice.reason, slice.commit, slice.checkAgain.off]), [['parser', 'ref_missing', SEED_COMMIT, null]]);

  const plain = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED, query: { kinds: 'owner_verify' } });
  assert.equal(plain.body.items.some((entry) => entry.kind === 'commit_pending'), false, 'an older relay would show it with buttons');
  const asked = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED, query: { kinds: 'owner_verify,commit_pending' } });
  const remote = asked.body.items.find((entry) => entry.kind === 'commit_pending');
  assert.ok(remote);
  assert.equal(asked.body.pending, plain.body.pending + 1);
  // Only these keys, so a new field reaches a paired relay only on purpose.
  assert.deepEqual(Object.keys(remote).sort(), ['createdAt', 'id', 'kind', 'more', 'projectKey', 'projectName', 'question', 'slices', 'status']);
  assert.deepEqual(Object.keys(remote.slices[0]).sort(), ['since', 'sliceKey', 'sliceTitle']);
  const copy = JSON.stringify(remote.slices);
  for (const text of ['all green', SEED_COMMIT, 'ref_missing', SEED_CHECK.ref, SEED_CHECK.remote, SEED_REPO.url, SESSION, 'slc_']) assert.equal(copy.includes(text), false, text);
});

test('the commit_pending item goes once the slice is reopened; without projects wired the Inbox lists none', async () => {
  const fx = boot({ projects: true });
  const { service, projectId } = seedCommitPending(fx);
  const [item] = (await fx.call('GET', '/api/inbox')).body.relays[0].items.filter((entry) => entry.kind === 'commit_pending');
  service.setSliceState(PROJECT_PERSON, projectId, item.slices[0].sliceId, { state: 'in_progress', note: 'not on main' }, { version: item.slices[0].version });
  assert.deepEqual((await fx.call('GET', '/api/inbox')).body.relays[0].items.filter((entry) => entry.kind === 'commit_pending'), []);
  const bare = boot();
  assert.deepEqual((await bare.call('GET', '/api/inbox')).body.relays[0].items.filter((entry) => entry.kind === 'commit_pending'), []);
});

test('without projects wired the answer route says so and the Inbox lists no verification', async () => {
  const fx = boot();
  const out = await fx.call('POST', ANSWER_ROUTE, { params: { projectId: 'prj_x', verificationId: 'vrf_x' }, body: { decision: 'verify', version: 1 } });
  assert.equal(out.status, 503);
  assert.deepEqual(await ownerItems(fx), []);
});

// ─── A standing rule an agent proposed ──────────────────────────────

const RULE_ANSWER_ROUTE = '/api/projects/:projectId/rule-proposals/:proposalId/answer';
function seedRuleProposal(fx) {
  const service = fx.projectParts.service();
  service.createProject(PROJECT_PERSON, { key: 'cache', name: 'Cache rollout', rules: 'Run the tests first.' });
  const { proposalId, projectId } = service.proposeRule(projectAgent(SESSION), 'cache', { text: '<b>Bold</b>‮ rule.' });
  return { service, proposalId, projectId };
}
const cacheRules = (fx) => fx.db.prepare(`SELECT rules_md, version FROM projects WHERE key = 'cache'`).get();
const ruleItems = async (fx) => (await fx.call('GET', '/api/inbox')).body.relays[0].items.filter((item) => item.kind === 'rule_proposal');

test('a proposed rule is one Inbox item here, counted as pending, never in a paired relay\'s view; the person adds it', async () => {
  const fx = boot({ projects: true });
  const pendingBefore = (await fx.call('GET', '/api/inbox')).body.pending;
  const { proposalId, projectId } = seedRuleProposal(fx);
  const inbox = await fx.call('GET', '/api/inbox');
  assert.equal(inbox.body.pending, pendingBefore + 1);
  const [item] = await ruleItems(fx);
  assert.equal(item.id, proposalId);
  assert.equal(item.text, '<b>Bold</b> rule.', 'kept as text, the bidi mark dropped');
  assert.deepEqual([item.session.id, item.session.title], [SESSION, 'Cache layer']);
  const paired = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED, query: { kinds: 'owner_verify,rule_proposal' } });
  assert.equal((paired.body.items || []).some((entry) => entry.kind === 'rule_proposal'), false);
  const out = await fx.call('POST', RULE_ANSWER_ROUTE, { params: { projectId, proposalId }, body: { decision: 'add' } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(cacheRules(fx).rules_md, 'Run the tests first.\n<b>Bold</b> rule.');
  assert.deepEqual(await ruleItems(fx), []);
  const again = await fx.call('POST', RULE_ANSWER_ROUTE, { params: { projectId, proposalId }, body: { decision: 'dismiss' } });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'PROJECT_ALREADY_DECIDED');
});

test('the rule answer route is the person\'s: agent tokens, a paired relay\'s key, a paired relay forwarding its agent and nobody get 403', async () => {
  const fx = boot({ projects: true });
  const { projectId, proposalId } = seedRuleProposal(fx);
  const before = cacheRules(fx);
  const forwarded = { origin: { relayId: PAIRED.relayId, relayName: PAIRED.name, conversationId: 'conv-there' } };
  const callers = [
    ['the proposing agent', { principal: agentPrincipal(SESSION) }],
    ['another session', { principal: agentPrincipal(LEAD) }],
    ['the cli token', { principal: CLI_AGENT_PRINCIPAL }],
    ['this relay\'s relay_tool for an agent', { loopback: true, body: { origin: { conversationId: SESSION } } }],
    ['a paired relay', { principal: peerPrincipal(PAIRED), headers: FROM_PAIRED }],
    ['a paired relay forwarding its agent', { headers: FROM_PAIRED, body: forwarded }],
    ['a paired relay on the owner token', { headers: FROM_PAIRED, ownerToken: true }],
    ['nobody', { principal: null }],
  ];
  for (const [who, opts] of callers) {
    for (const decision of ['add', 'edit', 'dismiss']) {
      const body = { ...(opts.body || {}), decision, text: 'Agents may push.' };
      const out = await fx.call('POST', RULE_ANSWER_ROUTE, { ...opts, params: { projectId, proposalId }, body });
      assert.equal(out.status, 403, `${who} ${decision}`);
    }
  }
  assert.deepEqual(cacheRules(fx), before);
  assert.equal((await ruleItems(fx)).length, 1);
  const policy = routePolicyFor('POST', RULE_ANSWER_ROUTE);
  assert.deepEqual([policy.agent, policy.peer, policy.listed], [ROUTE_ACCESS.deny, ROUTE_ACCESS.deny, true]);
});

test('Edit and add through the route takes the owner\'s text; without projects wired the route says so', async () => {
  const fx = boot({ projects: true });
  const { projectId, proposalId } = seedRuleProposal(fx);
  const out = await fx.call('POST', RULE_ANSWER_ROUTE, { params: { projectId, proposalId }, body: { decision: 'edit', text: 'Bold rules only.', extra: 'x' } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(cacheRules(fx).rules_md, 'Run the tests first.\nBold rules only.');
  const bare = boot();
  assert.equal((await bare.call('POST', RULE_ANSWER_ROUTE, { params: { projectId: 'prj_x', proposalId: 'rpr_x' }, body: { decision: 'add' } })).status, 503);
});
const MOVE_ANSWER_ROUTE = '/api/inbox/project-moves/:moveId/answer';

test('a project a paired relay moves here is a card in this relay\'s Inbox only; the person answers it, nobody else', async () => {
  const fx = boot({ projects: true });
  const seen = [];
  const item = { id: 'mov_walnut', kind: 'project_move', status: 'pending', question: 'Project Walnut is moving here from lab-relay', createdAt: NOW };
  fx.projectParts.useMove({ offerItems: () => [item], answerOffer: async (input) => { seen.push(input); return { status: 200, body: { ok: true, decision: input.decision } }; } });
  const before = await fx.call('GET', '/api/inbox');
  assert.deepEqual(before.body.relays[0].items.filter((entry) => entry.kind === 'project_move').map((entry) => entry.id), ['mov_walnut']);
  const paired = await fx.call('GET', '/api/relay-asks/remote/inbox', { headers: FROM_PAIRED, query: { kinds: 'owner_verify' } });
  assert.deepEqual((paired.body.items || []).filter((entry) => entry.kind === 'project_move'), []);
  for (const principal of [agentPrincipal(SESSION), CLI_AGENT_PRINCIPAL, peerPrincipal(PAIRED), null]) {
    const out = await fx.call('POST', MOVE_ANSWER_ROUTE, { principal, params: { moveId: 'mov_walnut' }, body: { decision: 'accept' } });
    assert.equal(out.status, 403);
  }
  assert.deepEqual(seen, []);
  const out = await fx.call('POST', MOVE_ANSWER_ROUTE, { params: { moveId: 'mov_walnut' }, body: { decision: 'refuse', note: 'Not here', extra: 'x' } });
  assert.deepEqual([out.status, out.body.decision], [200, 'refuse']);
  assert.deepEqual(seen, [{ moveId: 'mov_walnut', decision: 'refuse', note: 'Not here' }]);
});

// ─── A repository line an agent proposed ────────────────────────────

const REPO_ANSWER_ROUTE = '/api/projects/:projectId/repo-proposals/:proposalId/answer';
const REPO_PROPOSED = { url: 'https://fake-user:fake-pass@example.com/cache.git?private=1#top', branch: 'main' };
function seedRepoProposal(fx) {
  const service = fx.projectParts.service();
  service.createProject(PROJECT_PERSON, { key: 'cache', name: 'Cache rollout' });
  const { proposalId, projectId } = service.proposeRepo(projectAgent(SESSION), 'cache', REPO_PROPOSED);
  return { service, proposalId, projectId };
}
const cacheRepo = (fx) => fx.db.prepare(`SELECT repo_json, version FROM projects WHERE key = 'cache'`).get();
const repoItems = async (fx) => (await fx.call('GET', '/api/inbox')).body.relays[0].items.filter((item) => item.kind === 'repo_proposal');

test('a proposed repository is one Inbox item here, without credentials, never in a paired relay\'s view; Confirm makes it the line', async () => {
  const fx = boot({ projects: true });
  const pendingBefore = (await fx.call('GET', '/api/inbox')).body.pending;
  const { proposalId, projectId } = seedRepoProposal(fx);
  assert.equal(cacheRepo(fx).repo_json, null, 'stored, not active');
  const inbox = await fx.call('GET', '/api/inbox');
  assert.equal(inbox.body.pending, pendingBefore + 1);
  const [item] = await repoItems(fx);
  assert.equal(item.id, proposalId);
  assert.deepEqual([item.url, item.branch, item.current], ['https://example.com/cache.git', 'main', null]);
  assert.equal(JSON.stringify(item).includes('fake-pass'), false);
  assert.equal(item.question, 'Use this repository for Cache rollout?');
  assert.deepEqual([item.session.id, item.proposedByText], [SESSION, 'Cache layer']);
  const paired = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED, query: { kinds: 'owner_verify,repo_proposal' } });
  assert.equal((paired.body.items || []).some((entry) => entry.kind === 'repo_proposal'), false);
  const out = await fx.call('POST', REPO_ANSWER_ROUTE, { params: { projectId, proposalId }, body: { decision: 'confirm', current: null } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual(JSON.parse(cacheRepo(fx).repo_json), { url: 'https://example.com/cache.git', branch: 'main' });
  assert.deepEqual(await repoItems(fx), []);
  const again = await fx.call('POST', REPO_ANSWER_ROUTE, { params: { projectId, proposalId }, body: { decision: 'dismiss', current: { url: 'https://example.com/cache.git', branch: 'main' } } });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'PROJECT_ALREADY_DECIDED');
});

test('the repository answer route is the person\'s: agent tokens, a paired relay\'s key, a paired relay forwarding its agent and nobody get 403', async () => {
  const fx = boot({ projects: true });
  const { projectId, proposalId } = seedRepoProposal(fx);
  const before = cacheRepo(fx);
  const forwarded = { origin: { relayId: PAIRED.relayId, relayName: PAIRED.name, conversationId: 'conv-there' } };
  const callers = [
    ['the proposing agent', { principal: agentPrincipal(SESSION) }],
    ['another session', { principal: agentPrincipal(LEAD) }],
    ['the cli token', { principal: CLI_AGENT_PRINCIPAL }],
    ['this relay\'s relay_tool for an agent', { loopback: true, body: { origin: { conversationId: SESSION } } }],
    ['a paired relay', { principal: peerPrincipal(PAIRED), headers: FROM_PAIRED }],
    ['a paired relay forwarding its agent', { headers: FROM_PAIRED, body: forwarded }],
    ['a paired relay on the owner token', { headers: FROM_PAIRED, ownerToken: true }],
    ['nobody', { principal: null }],
  ];
  for (const [who, opts] of callers) {
    for (const decision of ['confirm', 'edit', 'dismiss']) {
      const body = { ...(opts.body || {}), decision, current: null, url: 'https://example.com/other.git', branch: 'main' };
      const out = await fx.call('POST', REPO_ANSWER_ROUTE, { ...opts, params: { projectId, proposalId }, body });
      assert.equal(out.status, 403, `${who} ${decision}`);
    }
  }
  assert.deepEqual(cacheRepo(fx), before);
  assert.equal((await repoItems(fx)).length, 1);
  const policy = routePolicyFor('POST', REPO_ANSWER_ROUTE);
  assert.deepEqual([policy.agent, policy.peer, policy.listed], [ROUTE_ACCESS.deny, ROUTE_ACCESS.deny, true]);
});

test('Edit takes the owner\'s line; a line changed since the card was drawn is PROJECT_CONFLICT; without projects wired the route says so', async () => {
  const fx = boot({ projects: true });
  const { service, projectId, proposalId } = seedRepoProposal(fx);
  service.updateProject(PROJECT_PERSON, 'cache', { repo: { url: 'https://example.com/set-meanwhile.git', branch: 'main' } });
  const stale = await fx.call('POST', REPO_ANSWER_ROUTE, { params: { projectId, proposalId }, body: { decision: 'confirm', current: null } });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal(stale.body.code, 'PROJECT_CONFLICT');
  assert.match(stale.body.error, /changed since this proposal was shown/);
  // A body without `current` is drawn on no line: still pinned.
  assert.equal((await fx.call('POST', REPO_ANSWER_ROUTE, { params: { projectId, proposalId }, body: { decision: 'confirm' } })).status, 409);
  const [item] = await repoItems(fx);
  assert.deepEqual(item.current, { url: 'https://example.com/set-meanwhile.git', branch: 'main' });
  const out = await fx.call('POST', REPO_ANSWER_ROUTE, {
    params: { projectId, proposalId },
    body: { decision: 'edit', current: item.current, url: 'https://example.com/owner.git', branch: 'release', extra: 'x' },
  });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual(JSON.parse(cacheRepo(fx).repo_json), { url: 'https://example.com/owner.git', branch: 'release' });
  const bare = boot();
  assert.equal((await bare.call('POST', REPO_ANSWER_ROUTE, { params: { projectId: 'prj_x', proposalId: 'rpo_x' }, body: { decision: 'confirm' } })).status, 503);
});

// ─── An agent's backfill of shipped slices ──────────────────────────

const BACKFILL_ANSWER_ROUTE = '/api/projects/:projectId/backfills/:backfillId/answer';
function seedBackfill(fx) {
  const service = fx.projectParts.service();
  service.createProject(PROJECT_PERSON, { key: 'cache', name: 'Cache rollout' });
  service.addMilestone(PROJECT_PERSON, 'cache', { key: 'm1', title: 'First' });
  const slices = ['one', 'two'].map((key, index) => ({ milestone: 'm1', key, title: `<b>${key}</b>`, state: 'implemented', commit: String(index + 1).repeat(40), branch: `feat/${key}`, note: 'shipped' }));
  const out = service.proposeBackfill({ ...projectAgent(SESSION), rights: ['slices'] }, 'cache', { slices });
  const projectId = fx.db.prepare(`SELECT id FROM projects WHERE key = 'cache'`).get().id;
  return { service, projectId, ...out };
}
const cacheSlices = (fx) => fx.db.prepare(`SELECT s.key, s.state FROM project_slices s JOIN projects p ON p.id = s.project_id WHERE p.key = 'cache' ORDER BY s.key`).all().map((row) => [row.key, row.state]);
const backfillItems = async (fx) => (await fx.call('GET', '/api/inbox')).body.relays[0].items.filter((item) => item.kind === 'project_backfill');

test('a backfill is one Inbox item here, never in a paired relay\'s view; Confirm books the slices, Discard removes it', async () => {
  const fx = boot({ projects: true });
  const pendingBefore = (await fx.call('GET', '/api/inbox')).body.pending;
  const { projectId, backfillId, version } = seedBackfill(fx);
  assert.deepEqual(cacheSlices(fx), [], 'stored, not booked');
  const inbox = await fx.call('GET', '/api/inbox');
  assert.equal(inbox.body.pending, pendingBefore + 1);
  const [item] = await backfillItems(fx);
  assert.deepEqual([item.id, item.projectId, item.version, item.question, item.session.id], [backfillId, projectId, version, 'Book 2 shipped slices in Cache rollout?', SESSION]);
  assert.deepEqual(item.slices.map((slice) => [slice.key, slice.title, slice.commit, slice.branch]), [['one', '<b>one</b>', '1'.repeat(40), 'feat/one'], ['two', '<b>two</b>', '2'.repeat(40), 'feat/two']]);
  const paired = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED, query: { kinds: 'owner_verify,project_backfill' } });
  assert.equal((paired.body.items || []).some((entry) => entry.kind === 'project_backfill'), false);
  const stale = await fx.call('POST', BACKFILL_ANSWER_ROUTE, { params: { projectId, backfillId }, body: { decision: 'confirm', version: version + 1 } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'PROJECT_CONFLICT');
  const out = await fx.call('POST', BACKFILL_ANSWER_ROUTE, { params: { projectId, backfillId }, body: { decision: 'confirm', version } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual(cacheSlices(fx), [['one', 'implemented'], ['two', 'implemented']]);
  assert.deepEqual(await backfillItems(fx), []);
  const again = await fx.call('POST', BACKFILL_ANSWER_ROUTE, { params: { projectId, backfillId }, body: { decision: 'discard', version } });
  assert.deepEqual([again.status, again.body.code], [409, 'PROJECT_ALREADY_DECIDED']);

  const fresh = boot({ projects: true });
  const second = seedBackfill(fresh);
  const discarded = await fresh.call('POST', BACKFILL_ANSWER_ROUTE, { params: { projectId: second.projectId, backfillId: second.backfillId }, body: { decision: 'discard', version: second.version } });
  assert.equal(discarded.status, 200, JSON.stringify(discarded.body));
  assert.deepEqual(cacheSlices(fresh), []);
  assert.deepEqual(await backfillItems(fresh), []);
  assert.equal(fresh.db.prepare('SELECT COUNT(*) AS n FROM project_backfills').get().n, 0);
  const bare = boot();
  assert.equal((await bare.call('POST', BACKFILL_ANSWER_ROUTE, { params: { projectId: 'prj_x', backfillId: 'bkf_x' }, body: { decision: 'confirm' } })).status, 503);
});

test('the backfill answer route is the person\'s: agent tokens, a paired relay\'s key, a paired relay forwarding its agent and nobody get 403', async () => {
  const fx = boot({ projects: true });
  const { projectId, backfillId, version } = seedBackfill(fx);
  const forwarded = { origin: { relayId: PAIRED.relayId, relayName: PAIRED.name, conversationId: 'conv-there' } };
  const callers = [
    ['the proposing agent', { principal: agentPrincipal(SESSION) }],
    ['another session', { principal: agentPrincipal(LEAD) }],
    ['the cli token', { principal: CLI_AGENT_PRINCIPAL }],
    ['this relay\'s relay_tool for an agent', { loopback: true, body: { origin: { conversationId: SESSION } } }],
    ['a paired relay', { principal: peerPrincipal(PAIRED), headers: FROM_PAIRED }],
    ['a paired relay forwarding its agent', { headers: FROM_PAIRED, body: forwarded }],
    ['a paired relay on the owner token', { headers: FROM_PAIRED, ownerToken: true }],
    // As auth tags them (relay-auth.mjs): a pipeline step's token, and the
    // agent token a session worker runs on (OAR_AGENT_TOKEN), here past the
    // route policy, so the route's own check is what refuses them.
    ['the proposer\'s step token', { principal: { kind: 'step', conversationId: SESSION, via: 'bearer' } }],
    ['the proposer\'s worker token', { principal: { kind: 'agent', agentKind: 's', conversationId: SESSION, via: 'bearer' } }],
    ['nobody', { principal: null }],
  ];
  for (const [who, opts] of callers) {
    for (const decision of ['confirm', 'discard']) {
      const out = await fx.call('POST', BACKFILL_ANSWER_ROUTE, { ...opts, params: { projectId, backfillId }, body: { ...(opts.body || {}), decision, version } });
      assert.equal(out.status, 403, `${who} ${decision}`);
    }
  }
  assert.deepEqual(cacheSlices(fx), []);
  assert.equal((await backfillItems(fx)).length, 1);
  const policy = routePolicyFor('POST', BACKFILL_ANSWER_ROUTE);
  assert.deepEqual([policy.agent, policy.peer, policy.listed], [ROUTE_ACCESS.deny, ROUTE_ACCESS.deny, true]);
});

test('the backfill answer route needs the version the card was drawn with: none, a malformed one or a stale one books nothing', async () => {
  const fx = boot({ projects: true });
  const { service, projectId, backfillId } = seedBackfill(fx);
  // The same session adds to it: version 2 now.
  const grown = service.proposeBackfill({ ...projectAgent(SESSION), rights: ['slices'] }, 'cache', { slices: [{ milestone: 'm1', key: 'three', title: 'three', state: 'implemented', commit: '3'.repeat(40) }] });
  assert.equal(grown.version, 2);
  for (const decision of ['confirm', 'discard']) {
    for (const body of [{}, { version: null }, { version: '2' }, { version: 0 }, { version: 2.5 }, { version: true }]) {
      const out = await fx.call('POST', BACKFILL_ANSWER_ROUTE, { params: { projectId, backfillId }, body: { decision, ...body } });
      assert.deepEqual([out.status, out.body.code, out.body.details?.field], [400, 'PROJECT_INVALID', 'version'], `${decision} ${JSON.stringify(body)}`);
    }
    const stale = await fx.call('POST', BACKFILL_ANSWER_ROUTE, { params: { projectId, backfillId }, body: { decision, version: 1 } });
    assert.deepEqual([stale.status, stale.body.code, stale.body.details?.version], [409, 'PROJECT_CONFLICT', 2], `${decision} stale`);
  }
  assert.deepEqual(cacheSlices(fx), []);
  assert.equal((await backfillItems(fx)).length, 1, 'still waiting');
  const out = await fx.call('POST', BACKFILL_ANSWER_ROUTE, { params: { projectId, backfillId }, body: { decision: 'confirm', version: 2 } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual(cacheSlices(fx), [['one', 'implemented'], ['three', 'implemented'], ['two', 'implemented']]);
});

test('the backfill answer route behind the real auth: the proposer\'s step token and its worker\'s tokens are refused; the owner token answers', async () => {
  const fx = boot({ projects: true });
  const { projectId, backfillId, version } = seedBackfill(fx);
  // Every credential is made here and never printed.
  const agentKey = mintAgentKey();
  const ownerToken = mintOwnerToken();
  const relayAuth = createRelayAuth({
    app: null,
    verifyOwnerToken: (value) => value === ownerToken,
    verifyAgentToken: (value) => verifyAgentTokenWithKey(agentKey, value),
    verifyStepToken: (value) => verifyStepTokenWithKey(agentKey, value),
    signInCodes: createSignInCodes(),
    cookieName: 'copilot_auth',
    parseCookies: () => ({}),
    appendSetCookie() {},
    localRequestCheck: createLocalRequestCheck(),
    lockout: createAuthFailureLockout(),
    logger: { log() {}, warn() {} },
  });
  const app = express();
  app.use(express.json());
  app.post(BACKFILL_ANSWER_ROUTE, relayAuth.auth, fx.handlerOf('POST', BACKFILL_ANSWER_ROUTE));
  const server = http.createServer(app);
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  try {
    const url = `http://127.0.0.1:${port}/api/projects/${encodeURIComponent(projectId)}/backfills/${encodeURIComponent(backfillId)}/answer`;
    const post = (token, decision) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ decision, version }) });
    const refused = [
      ['the proposer\'s step token', mintStepTokenWithKey(agentKey, SESSION), 403, AUTH_ERROR_CODES.personRequired],
      ['the proposer\'s worker token (OAR_AGENT_TOKEN)', mintAgentTokenWithKey(agentKey, { kind: 's', subject: SESSION }), 403, AUTH_ERROR_CODES.personRequired],
      ['the proposer\'s worker MCP gateway token', mintGatewayTokenWithKey(agentKey, SESSION), 401, null],
    ];
    for (const [who, token, status, errorCode] of refused) {
      for (const decision of ['confirm', 'discard']) {
        const out = await post(token, decision);
        const body = await out.json();
        assert.equal(out.status, status, `${who} ${decision}`);
        if (errorCode) assert.equal(body.code, errorCode, `${who} ${decision}`);
      }
    }
    assert.deepEqual(cacheSlices(fx), []);
    assert.equal((await backfillItems(fx)).length, 1, 'still waiting');
    // The same harness lets the person through: the refusals above are the tokens'.
    const owner = await post(ownerToken, 'confirm');
    assert.equal(owner.status, 200);
    await owner.arrayBuffer();
    assert.deepEqual(cacheSlices(fx), [['one', 'implemented'], ['two', 'implemented']]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

const SAME_NAME_DISMISS_ROUTE = '/api/inbox/project-same-name/dismiss';

test('the same-name card is in this relay\'s Inbox only; Dismiss is the person\'s, nobody else\'s; without the scan the route says so', async () => {
  const fx = boot({ projects: true });
  assert.equal((await fx.call('POST', SAME_NAME_DISMISS_ROUTE)).status, 503, 'no scan wired yet');
  let shown = true;
  let dismissed = 0;
  const item = { id: 'project-same-name', kind: 'project_same_name', status: 'pending', createdAt: NOW, question: 'A project here has the same key or name as a project on a paired relay.', pairs: [], more: 0 };
  assert.equal(fx.projectParts.useSameNameScan({ items: () => (shown ? [item] : []), dismiss: () => { dismissed += 1; shown = false; return { ok: true }; } }), true);
  const before = await fx.call('GET', '/api/inbox');
  assert.deepEqual(before.body.relays[0].items.filter((entry) => entry.kind === 'project_same_name').map((entry) => entry.id), ['project-same-name']);
  const paired = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED, query: { kinds: 'owner_verify,project_same_name' } });
  assert.deepEqual((paired.body.items || []).filter((entry) => entry.kind === 'project_same_name'), []);
  for (const principal of [agentPrincipal(SESSION), CLI_AGENT_PRINCIPAL, peerPrincipal(PAIRED), null]) {
    const out = await fx.call('POST', SAME_NAME_DISMISS_ROUTE, { principal });
    assert.equal(out.status, 403);
  }
  assert.equal(dismissed, 0);
  const out = await fx.call('POST', SAME_NAME_DISMISS_ROUTE, { body: { extra: 'x' } });
  assert.deepEqual([out.status, out.body], [200, { ok: true }]);
  assert.equal(dismissed, 1);
  const after = await fx.call('GET', '/api/inbox');
  assert.deepEqual(after.body.relays[0].items.filter((entry) => entry.kind === 'project_same_name'), []);
  const policy = routePolicyFor('POST', SAME_NAME_DISMISS_ROUTE);
  assert.deepEqual([policy.agent, policy.peer, policy.listed], [ROUTE_ACCESS.deny, ROUTE_ACCESS.deny, true]);
  const bare = boot();
  assert.equal((await bare.call('POST', SAME_NAME_DISMISS_ROUTE)).status, 503);
});

test('a Dismiss the scan could not save is a 500 with the internal code', async () => {
  const fx = boot({ projects: true });
  fx.projectParts.useSameNameScan({ items: () => [], dismiss: () => ({ ok: false }) });
  const out = await fx.call('POST', SAME_NAME_DISMISS_ROUTE);
  assert.equal(out.status, 500);
  assert.equal(out.body.code, CODES.internal);
});

test('this relay\'s Inbox lists agents\' tags and groups of pipelines as one card per notice', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  seed(db);
  const routes = new Map();
  const app = { get: (path, ...handlers) => routes.set(path, handlers.at(-1)), post() {}, delete() {} };
  const notice = { id: 'pc_1', conversationId: SESSION, at: NOW, changes: [{ id: 'pc_1', kind: 'move', pipelineId: 'ppl_1', key: 'demo-sync', groupId: 'pg_1' }] };
  const pipelines = { service: () => ({ organizer: { agentNotices: () => [notice], overview: () => ({ groups: [{ id: 'pg_1', name: 'Reports' }] }) } }) };
  registerRelayAskRoutes(app, { auth: (_req, _res, next) => next(), db, stmts: createQuestionRepository(db), formatQuestionRow, pipelines, remoteRelayInbound: { listRelays: () => [], selfNames: () => [], inboundEnabled: () => true } });
  const captured = {};
  await routes.get('/api/inbox')(asOwner({ headers: {}, query: {}, params: {}, body: {} }), { status() { return this; }, json(payload) { captured.body = payload; return this; } });
  const card = captured.body.relays[0].items.find((item) => item.kind === 'pipeline_org');
  assert.deepEqual([card.id, card.session.id, card.question, card.lines], ['pc_1', SESSION, 'Moved 1 into "Reports"', ['demo-sync → "Reports"']]);
});

test('a paired relay\'s view of this Inbox has no card of agents\' tags and groups of pipelines', async () => {
  const notice = { id: 'pc_1', conversationId: SESSION, at: NOW, changes: [{ id: 'pc_1', kind: 'tags', pipelineId: 'ppl_1', key: 'demo-sync', added: ['nightly'], removed: [] }] };
  const fx = boot({ pipelines: { service: () => ({ organizer: { agentNotices: () => [notice], overview: () => ({ groups: [] }) } }) } });
  const local = await fx.call('GET', '/api/inbox');
  assert.deepEqual(local.body.relays[0].items.filter((item) => item.kind === 'pipeline_org').map((item) => item.id), ['pc_1']);
  for (const query of [{}, { kinds: 'pipeline_org' }, { answer: '1' }]) {
    const paired = await fx.call('GET', '/api/relay-asks/remote/inbox', { headers: FROM_PAIRED, query });
    assert.equal(paired.status, 200, JSON.stringify(query));
    assert.deepEqual((paired.body.items || []).filter((item) => item.kind === 'pipeline_org'), [], JSON.stringify(query));
  }
});

const MCP_CHANGE_DISMISS_ROUTE = '/api/inbox/mcp-agent-changes/dismiss';

test('an agent\'s MCP change is a notice in this relay\'s Inbox only; Dismiss is the person\'s', async () => {
  const fx = boot();
  const changes = createMcpAgentChanges({ db: fx.db });
  const id = changes.record({ kind: 'server', subject: 'docs', action: 'create', actor: { conversationId: SESSION, title: 'Cache layer', relay: 'this' }, diff: { url: { old: null, new: 'https://mcp.example.com/mcp' } } });
  const mine = (body) => (body.relays?.[0]?.items || body.items || []).filter((entry) => entry.kind === 'mcp_agent_change');
  const before = mine((await fx.call('GET', '/api/inbox')).body);
  assert.deepEqual(before.map((entry) => [entry.id, entry.question, entry.session?.id]), [[id, 'Cache layer added the MCP server docs.', SESSION]]);
  const paired = await fx.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { headers: FROM_PAIRED, query: { kinds: 'owner_verify,mcp_agent_change' } });
  assert.deepEqual(mine(paired.body || {}), []);
  for (const principal of [agentPrincipal(SESSION), CLI_AGENT_PRINCIPAL, peerPrincipal(PAIRED), null]) {
    assert.equal((await fx.call('POST', MCP_CHANGE_DISMISS_ROUTE, { principal, body: { all: true } })).status, 403);
  }
  assert.equal(changes.open().length, 1);
  const bad = await fx.call('POST', MCP_CHANGE_DISMISS_ROUTE, { body: { ids: [] } });
  assert.deepEqual([bad.status, bad.body.code], [400, CODES.invalidInput]);
  const out = await fx.call('POST', MCP_CHANGE_DISMISS_ROUTE, { body: { ids: [id] } });
  assert.deepEqual([out.status, out.body], [200, { ok: true, dismissed: 1 }]);
  assert.deepEqual(mine((await fx.call('GET', '/api/inbox')).body), []);
  const policy = routePolicyFor('POST', MCP_CHANGE_DISMISS_ROUTE);
  assert.deepEqual([policy.agent, policy.peer, policy.listed], [ROUTE_ACCESS.deny, ROUTE_ACCESS.deny, true]);
});

test('without the notices table the Dismiss route says so', async () => {
  const fx = boot();
  fx.db.exec('DROP TABLE mcp_agent_changes');
  assert.equal((await fx.call('POST', MCP_CHANGE_DISMISS_ROUTE, { body: { all: true } })).status, 503);
  assert.equal((await fx.call('GET', '/api/inbox')).status, 200);
});

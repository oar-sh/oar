import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createRelayAskService } from '../services/relay-ask-service.mjs';
import { createRelayHeldAnswers } from '../services/relay-held-answers.mjs';
import { RemoteRelayError } from '../services/remote-relay-client.mjs';
import { asAgent, asOwner, asPeer } from '../services/relay-principal-test-harness.mjs';
import { RELAY_ASK_REMOTE_PATHS } from '../services/relay-ask-link-service.mjs';
import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { questionExpiresAt } from '../../shared/question-timeout.mjs';
import { registerAskUserRoutes } from './ask-user-routes.mjs';
import { registerRelayBoardRoutes } from './relay-board-routes.mjs';
import { PAIRED_ASK_ANSWER_THERE_CODE, PAIRED_CARD_ANSWERED_CODE, pairedAnswerAllowed, pairedFullUnset, registerRelayAskRoutes } from './relay-ask-routes.mjs';

// A card of one relay answered from a paired relay's Inbox. Relay X holds
// the cards; relay B's person answers them from B's Inbox, over the pairing.
// X checks its permission for B (B's entry, by B's key) per card kind, files
// the answer under B's relay id, and takes one answer id once. B holds an
// answer while X does not answer, and sends it when X is back.

const SESSION = 'conv-fixture-worker';
const NOW = '2026-03-02T10:00:00.000Z';
const X_URL = 'https://relay-x.example.test';

const SOURCES = {
  approval: { source: 'remote_relay', header: 'Remote relay' },
  cloud_permission: { source: 'ClaudeCloudPermission', header: 'Claude Cloud' },
  safety_check: { source: 'ClaudeSafetyCheck', header: 'Safety check' },
};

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

function formatBoardRow(row) {
  if (!row) return null;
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
    planOnly: false,
  };
}

function seedCards(db) {
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Cache layer', ?, ?)`).run(SESSION, NOW, NOW);
  db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES ('q-turn', ?, 'go', 'processing', ?)`).run(SESSION, NOW);
  const insertCard = db.prepare(`
    INSERT INTO relay_questions (id, queue_id, conversation_id, message_id, relay_mode, prompt, choices, request, sdk_session_id, status, created_at, expires_at)
    VALUES (?, 'q-turn', ?, ?, 'agent', ?, ?, ?, ?, 'pending', ?, '2999-01-01T00:00:00.000Z')
  `);
  // A card that waits in a session: the answer from there names it.
  insertCard.run('card-ask-user', SESSION, 'msg-ask-user', 'Which theme?', JSON.stringify(['Light', 'Dark']),
    JSON.stringify({ request: null, context: null, allowFreeform: true }), 'sdk-fixture-4e2b', NOW);
  for (const kind of ['approval', 'cloud_permission', 'safety_check']) {
    insertCard.run(`card-${kind}`, SESSION, `msg-${kind}`, `Allow the ${kind} step?`, JSON.stringify(['Allow', 'Deny']),
      JSON.stringify({ request: null, context: SOURCES[kind], allowFreeform: false }), null, NOW);
  }
  db.prepare(`
    INSERT INTO relay_boards (id, queue_id, conversation_id, message_id, board_type, relay_mode, title, body, actions_json, recommended_action, context_json, status, selected_action, acted_at, created_at, updated_at)
    VALUES ('board-plan', 'q-turn', ?, 'msg-board', 'plan_ready', 'plan', 'Plan ready for review', '1. Split the parser', ?, NULL, NULL, 'pending', NULL, NULL, ?, ?)
  `).run(SESSION, JSON.stringify([{ id: 'exit_only', label: 'Stop here' }]), NOW, NOW);
}

// Projects moving to X: the open offers, and an answer that settles once
// (as project-move-offer.mjs does: async, its last step guarded).
function moveOffers() {
  const offers = new Map([['move-1', { id: 'move-1', kind: 'project_move', status: 'pending', question: 'Project alpha is moving here from relay-c', projectId: 'prj_a', fromRelay: { relayId: 'instance-c', name: 'relay-c', paired: true }, createdAt: NOW }]]);
  const answers = [];
  return {
    offers,
    answers,
    move: () => ({
      offerItems: () => [...offers.values()],
      async answerOffer({ moveId, decision, note }) {
        await new Promise((resolve) => setImmediate(resolve));
        if (!offers.delete(moveId)) return { status: 409, body: { ok: false, code: 'PROJECT_MOVE_DECIDED', error: 'This move was answered or withdrawn already.' } };
        answers.push({ moveId, decision, note });
        return { status: 200, body: { ok: true, decision, moveId } };
      },
    }),
  };
}

/**
 * Relay X, holding the cards. `entries`: its registry entries for paired
 * relays (B's permission is X's permission for B).
 */
function bootX({ permissionB = 'full', permissionC = 'full', inboundEnabled = true, inboundOnlyB = false, botForwarded = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  seedCards(db);
  const entries = [
    // inboundOnlyB: B added X one way; X's entry for B has the default level.
    inboundOnlyB
      ? { id: 'rx-b', relayId: 'instance-b', name: 'relay-b', url: '', lastStatus: 'unknown', permission: 'full', inboundOnly: true, tokenMode: 'none' }
      : { id: 'rx-b', relayId: 'instance-b', name: 'relay-b', url: 'https://relay-b.example.test', lastStatus: 'online', permission: permissionB },
    { id: 'rx-c', relayId: 'instance-c', name: 'relay-c', url: 'https://relay-c.example.test', lastStatus: 'online', permission: permissionC },
  ];
  const stmts = createQuestionRepository(db);
  const told = [];
  const asks = createRelayAskService({
    db,
    relayEvents: { noteQuestion() {}, noteQuestionAnswered: (outcome) => told.push(outcome) },
    relayNameOf: (relayId) => entries.find((entry) => entry.relayId === relayId)?.name || null,
    logger: { log() {}, warn() {} },
  });
  const projects = moveOffers();
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete']) {
    app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  }
  const remoteRelayInbound = { listRelays: () => entries, selfNames: () => ['relay-x'], inboundEnabled: () => inboundEnabled };
  const deps = {
    auth: (_req, _res, next) => next(),
    io: { emit() {} },
    db,
    stmts,
    runtimeState: {},
    uuidv4: () => 'follow-up-1',
    ts: () => NOW,
    questionExpiresAt,
    sanitizeRelayQuestionPrompt: ({ prompt }) => String(prompt || ''),
    sanitizeRelayQuestionRequest: () => null,
    sanitizeRelayQuestionContext: () => null,
    parseQuestionRequest: (value) => { try { return JSON.parse(value); } catch { return null; } },
    normalizeQuestionChoices: (choices) => (Array.isArray(choices) ? choices.map(String) : []),
    formatQuestionRow,
    formatRelayBoardRow: formatBoardRow,
    normalizeRelayMode: (mode) => String(mode || '').trim() || null,
    DEFAULT_RELAY_MODE: 'agent',
    remoteRelayInbound,
    relayAskService: asks,
    remoteRelayRegistry: {
      selfName: () => 'relay-x',
      list: () => entries,
      listAll: () => entries,
      get: (id) => entries.find((entry) => entry.id === id) || null,
    },
  };
  const { answerQuestion } = registerAskUserRoutes(app, deps);
  const { actOnBoard } = registerRelayBoardRoutes(app, deps);
  registerRelayAskRoutes(app, { ...deps, projects, answerQuestion, actOnBoard, botForwarded });
  const peer = (relayId) => entries.find((entry) => entry.relayId === relayId);
  async function call(method, path, { body = {}, params = {}, query = {}, from = null } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = {
      setHeader() {},
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; return res; },
    };
    const req = { body, params, query, headers: from ? { 'x-oar-remote-origin': from, 'x-oar-remote-hops': '1' } : {} };
    if (from) asPeer(req, peer(from));
    else asOwner(req);
    await handler(req, res);
    // The answer routes finish after awaits of their own.
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
    return captured;
  }
  // Straight to X's peer route, as relay `from` (its relay id) with its key.
  const answerAs = (from, body, action = 'answer') => call('POST', RELAY_ASK_REMOTE_PATHS[action], { from, body });
  const card = (id) => ({ ...db.prepare(`SELECT status, answer FROM relay_questions WHERE id = ?`).get(id) });
  const board = (id) => ({ ...db.prepare(`SELECT status, selected_action FROM relay_boards WHERE id = ?`).get(id) });
  const ask = (id) => ({ ...db.prepare(`SELECT status, answer, choice, answered_via FROM relay_asks WHERE id = ?`).get(id) });
  const newAsk = (question = 'Which database?') => asks.create({ conversationId: SESSION, createdBy: SESSION, question, options: ['Postgres', 'SQLite'] });
  return { db, entries, asks, told, projects, call, answerAs, card, board, ask, newAsk };
}

/**
 * Relay B, whose person answers X's cards from B's Inbox. Its client calls
 * X's routes as B, with B's key; `x.down` makes X not answer.
 */
function bootB(x) {
  const db = new Database(':memory:');
  applySchema(db);
  const xEntry = { id: 'rb-x', relayId: 'instance-x', name: 'relay-x', url: X_URL, lastStatus: 'online' };
  // gate: a promise an answer waits on before it goes (one in flight).
  const link = { down: false, missingRoutes: false, sent: [], gate: null };
  const listeners = new Set();
  const registry = {
    selfName: () => 'relay-b',
    list: () => [xEntry],
    listAll: () => [xEntry],
    get: (id) => (id === xEntry.id ? xEntry : null),
    onOnline: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const client = {
    async request(_relay, method, rawPath, { body } = {}) {
      const [path, search = ''] = rawPath.split('?');
      if (link.gate && path !== RELAY_ASK_REMOTE_PATHS.inbox) await link.gate;
      link.sent.push({ method, path, body });
      if (link.down) throw new RemoteRelayError(CODES.offline, 'Relay "relay-x" is not reachable (ECONNREFUSED)');
      if (link.missingRoutes && path !== RELAY_ASK_REMOTE_PATHS.inbox) {
        throw new RemoteRelayError(CODES.notFound, 'Relay "relay-x" answered 404', { status: 404, remoteText: '<html>Cannot POST</html>' });
      }
      const query = Object.fromEntries(new URLSearchParams(search));
      const out = await x.call(method, path, { body, query, from: 'instance-b' });
      if (out.status >= 400) {
        throw new RemoteRelayError(String(out.body?.code || `REMOTE_RELAY_HTTP_${out.status}`), `Relay "relay-x" answered ${out.status}`, { status: out.status, remoteBody: out.body });
      }
      return out.body;
    },
  };
  const lost = [];
  const changes = { count: 0 };
  let heldIds = 0;
  const heldAnswers = createRelayHeldAnswers({
    db,
    registry,
    client,
    newId: () => `held_${++heldIds}`,
    onLost: (held) => lost.push(held),
    onChange: () => { changes.count += 1; },
    setTimer: () => null,
    clearTimer() {},
    logger: { warn() {} },
  });
  heldAnswers.start();
  const stmts = createQuestionRepository(db);
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete']) {
    app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  }
  let answerIds = 0;
  const { pairedCards } = registerRelayAskRoutes(app, {
    auth: (_req, _res, next) => next(),
    db,
    stmts,
    formatQuestionRow,
    remoteRelayInbound: { listRelays: () => [xEntry], selfNames: () => ['relay-b'], inboundEnabled: () => true },
    remoteRelayRegistry: registry,
    remoteRelayClient: client,
    heldAnswers,
    newAnswerId: () => `ans_b${++answerIds}`,
  });
  async function call(method, path, { body = {}, params = {}, query = {}, agent = false } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = {
      setHeader() {},
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; return res; },
    };
    const req = (agent ? asAgent : asOwner)({ body, params, query, headers: {} });
    await handler(req, res);
    for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
    return captured;
  }
  // The person's answer on B's Inbox to X's card `id`.
  const answerThere = (id, body, action = 'answer') => call('POST', `/api/inbox/relays/:relayId/asks/:id/${action}`, { params: { relayId: xEntry.id, id }, body });
  // X answers again: its online edge, as the registry's probe tells it.
  async function xReturns() {
    link.down = false;
    xEntry.lastStatus = 'online';
    for (const listener of listeners) listener(xEntry);
    await heldAnswers.deliver(xEntry.id);
  }
  function xGoesDown() {
    link.down = true;
    xEntry.lastStatus = 'offline';
  }
  return { db, xEntry, link, heldAnswers, lost, changes, call, answerThere, xReturns, xGoesDown, pairedCards };
}

test('B\'s Inbox lists X\'s cards with what B answers there; B\'s person answers an ask, a question, an approval, a Cloud permission, a plan and a move from it', async () => {
  const x = bootX({ permissionB: 'full' });
  const b = bootB(x);
  const ask = x.newAsk();
  const inbox = await b.call('GET', '/api/inbox');
  assert.equal(inbox.status, 200);
  assert.equal(inbox.body.pairedAnswers, true);
  const there = inbox.body.relays.find((relay) => relay.id === 'rb-x');
  assert.deepEqual(there.answering, { permission: 'full' });
  assert.deepEqual(there.held, []);
  const byId = new Map(there.items.map((item) => [item.id, item]));
  assert.deepEqual(
    [ask.id, 'card-ask-user', 'card-approval', 'card-cloud_permission', 'card-safety_check', 'board-plan', 'move-1'].map((id) => [id, byId.get(id)?.answerKind, byId.get(id)?.answerable]),
    [[ask.id, 'ask', true], ['card-ask-user', 'ask_user', true], ['card-approval', 'approval', true], ['card-cloud_permission', 'cloud_permission', true],
      ['card-safety_check', 'safety_check', false], ['board-plan', 'plan', true], ['move-1', 'project_move', true]],
  );
  // Answerable: the whole card, its choices too.
  assert.deepEqual(byId.get('card-approval').options, ['Allow', 'Deny']);
  assert.equal(byId.get('card-safety_check').kind, 'ask_user', 'relayQuestionKind\'s label, not the kind answers go by');
  assert.equal('sdkSessionId' in byId.get('card-ask-user'), false, 'nothing that routes an answer');
  assert.deepEqual(byId.get('move-1').fromRelay, { relayId: 'instance-c', name: 'relay-c', paired: true });

  const answers = [
    [ask.id, { kind: 'ask', choice: 'SQLite' }],
    ['card-ask-user', { kind: 'ask_user', answer: 'Dark' }],
    ['card-approval', { kind: 'approval', answer: 'Allow' }],
    ['card-cloud_permission', { kind: 'cloud_permission', answer: 'Deny' }],
    ['board-plan', { kind: 'plan', actionId: 'exit_only' }],
    ['move-1', { kind: 'project_move', decision: 'refuse', note: 'not now' }],
  ];
  for (const [id, body] of answers) {
    const answered = await b.answerThere(id, { ...body, answerId: `ans-${id}` });
    assert.equal(answered.status, 200, `${id}: ${JSON.stringify(answered.body)}`);
    assert.equal(answered.body.ok, true);
    assert.equal(answered.body.answerId, `ans-${id}`);
    assert.equal(answered.body.kind, body.kind);
  }
  assert.deepEqual(x.ask(ask.id), { status: 'answered', answer: 'SQLite', choice: 'SQLite', answered_via: 'instance-b' });
  assert.equal(x.asks.get(ask.id).answeredVia, 'relay-b', 'shown by the name X gives B');
  assert.equal(x.told.at(-1).detail.via, 'relay-b');
  assert.deepEqual(x.card('card-ask-user'), { status: 'answered', answer: 'Dark' });
  assert.deepEqual(x.card('card-approval'), { status: 'answered', answer: 'Allow' });
  assert.deepEqual(x.card('card-cloud_permission'), { status: 'answered', answer: 'Deny' });
  assert.deepEqual(x.board('board-plan'), { status: 'dismissed', selected_action: 'exit_only' });
  assert.deepEqual(x.projects.answers, [{ moveId: 'move-1', decision: 'refuse', note: 'not now' }]);
  // The Safety check is answered on X only.
  const safety = await b.answerThere('card-safety_check', { kind: 'approval', answer: 'Allow', answerId: 'ans-safety' });
  assert.equal(safety.status, 409);
  assert.equal(safety.body.code, PAIRED_ASK_ANSWER_THERE_CODE);
  assert.equal(safety.body.openUrl, X_URL);
  assert.equal(x.card('card-safety_check').status, 'pending');
  // Every answer is filed under B's relay id, from its key.
  assert.deepEqual(x.db.prepare(`SELECT DISTINCT relay_id FROM relay_answer_receipts`).all().map((row) => row.relay_id), ['instance-b']);
});

test('the permission matrix: read answers nothing; prompt answers asks, questions, plans and moves, not approvals; full answers approvals and Cloud permissions; a Safety check never', async () => {
  const KINDS = ['ask', 'ask_user', 'approval', 'cloud_permission', 'safety_check', 'plan', 'project_move'];
  const ALLOWED = {
    read: [],
    prompt: ['ask', 'ask_user', 'plan', 'project_move'],
    full: ['ask', 'ask_user', 'approval', 'cloud_permission', 'plan', 'project_move'],
  };
  for (const permission of ['read', 'prompt', 'full']) {
    const x = bootX({ permissionB: permission });
    const ask = x.newAsk();
    const ids = { ask: ask.id, ask_user: 'card-ask-user', approval: 'card-approval', cloud_permission: 'card-cloud_permission', safety_check: 'card-safety_check', plan: 'board-plan', project_move: 'move-1' };
    const bodies = { ask: { choice: 'SQLite' }, plan: { actionId: 'exit_only' }, project_move: { decision: 'refuse' } };
    const inbox = await x.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { from: 'instance-b', query: { answer: '1' } });
    assert.deepEqual(inbox.body.answering, { permission });
    for (const kind of KINDS) {
      const listed = inbox.body.items.find((item) => item.id === ids[kind]);
      const allowed = ALLOWED[permission].includes(kind);
      assert.equal(listed.answerable, allowed, `${permission} lists ${kind}`);
      assert.equal(pairedAnswerAllowed(permission, kind), allowed);
      // The body names another kind: the card's own decides.
      const out = await x.answerAs('instance-b', { id: ids[kind], kind: 'ask_user', answer: 'Allow', ...bodies[kind], answerId: `ans-${permission}-${kind}` });
      if (allowed) {
        assert.equal(out.status, 200, `${permission} answers ${kind}: ${JSON.stringify(out.body)}`);
        assert.equal(out.body.kind, kind);
        continue;
      }
      assert.equal(out.status, 403, `${permission} is refused ${kind}`);
      assert.equal(out.body.code, kind === 'safety_check' ? PAIRED_ASK_ANSWER_THERE_CODE : CODES.permission, `${permission} ${kind}`);
      assert.equal(out.body.cardKind, kind);
    }
    // What was refused is still open.
    const pending = (kind) => (kind === 'ask' ? x.ask(ask.id).status : kind === 'plan' ? x.board('board-plan').status : kind === 'project_move' ? (x.projects.offers.has('move-1') ? 'pending' : 'gone') : x.card(ids[kind]).status);
    for (const kind of KINDS.filter((each) => !ALLOWED[permission].includes(each))) assert.equal(pending(kind), 'pending', `${permission}: ${kind} stays open`);
  }
});

test('an answer is filed under the relay id of the key it came with: a name or an origin in the body changes nothing', async () => {
  const x = bootX();
  const ask = x.newAsk();
  const out = await x.answerAs('instance-b', {
    id: ask.id, kind: 'ask', choice: 'Postgres', answerId: 'ans-spoof', via: 'relay-c', answeredVia: 'relay-c', relayId: 'instance-c',
    origin: { relayId: 'instance-c', relayName: 'relay-c', hops: 1 },
  });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(x.ask(ask.id).answered_via, 'instance-b');
  assert.equal(x.asks.get(ask.id).answeredVia, 'relay-b');
  assert.deepEqual(x.db.prepare(`SELECT relay_id FROM relay_answer_receipts WHERE answer_id = 'ans-spoof'`).all(), [{ relay_id: 'instance-b' }]);
});

test('an agent\'s call over the pairing never answers: only the person\'s, from an Inbox', async () => {
  const x = bootX();
  const ask = x.newAsk();
  for (const [id, body] of [[ask.id, { kind: 'ask', choice: 'SQLite' }], ['card-ask-user', { kind: 'ask_user', answer: 'Dark' }]]) {
    const out = await x.answerAs('instance-b', { id, ...body, answerId: `ans-agent-${id}`, origin: { relayId: 'instance-b', conversationId: 'conv-far', hops: 1 } });
    assert.equal(out.status, 403, id);
    assert.equal(out.body.code, 'AUTH_PERSON_REQUIRED');
  }
  const dismissed = await x.answerAs('instance-b', { id: ask.id, answerId: 'ans-agent-dismiss', origin: { relayId: 'instance-b', conversationId: 'conv-far', hops: 1 } }, 'dismiss');
  assert.equal(dismissed.status, 403);
  assert.equal(x.ask(ask.id).status, 'pending');
  assert.equal(x.card('card-ask-user').status, 'pending');
  // This relay's person, or a request without the pairing's key, is not a paired relay.
  assert.equal((await x.call('POST', RELAY_ASK_REMOTE_PATHS.answer, { body: { id: ask.id, choice: 'SQLite', answerId: 'ans-own' } })).status, 403);
});

test('the inbound switch closes answers over the pairing; an answer needs its answer id; only an ask is dismissed', async () => {
  const closed = bootX({ inboundEnabled: false });
  const ask = closed.newAsk();
  const refused = await closed.answerAs('instance-b', { id: ask.id, choice: 'SQLite', answerId: 'ans-1' });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, CODES.inboundDisabled);
  const x = bootX();
  const open = x.newAsk();
  assert.equal((await x.answerAs('instance-b', { id: open.id, choice: 'SQLite' })).status, 400);
  assert.equal((await x.answerAs('instance-b', { id: 'card-nope', answer: 'x', answerId: 'ans-2' })).status, 404);
  const notAnAsk = await x.answerAs('instance-b', { id: 'card-ask-user', answerId: 'ans-3' }, 'dismiss');
  assert.equal(notAnAsk.status, 400);
  const dismissed = await x.answerAs('instance-b', { id: open.id, answerId: 'ans-4' }, 'dismiss');
  assert.equal(dismissed.status, 200, JSON.stringify(dismissed.body));
  assert.deepEqual([x.ask(open.id).status, x.ask(open.id).answered_via], ['dismissed', 'instance-b']);
});

test('one answer id is taken once: a resend gets the first outcome back, even while the first still runs', async () => {
  const x = bootX();
  const ask = x.newAsk();
  const first = await x.answerAs('instance-b', { id: ask.id, kind: 'ask', choice: 'SQLite', answerId: 'ans-once' });
  assert.equal(first.status, 200);
  const again = await x.answerAs('instance-b', { id: ask.id, kind: 'ask', choice: 'Postgres', answerId: 'ans-once' });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.ask.choice, 'SQLite', 'the first answer, not the resend\'s');
  assert.equal(x.told.length, 1, 'the asker is told once');
  // Another relay's same answer id is its own; on a card answered already it loses.
  const fromC = await x.answerAs('instance-c', { id: ask.id, kind: 'ask', choice: 'Postgres', answerId: 'ans-once' });
  assert.equal(fromC.status, 409);
  // The same id for another card is refused.
  assert.equal((await x.answerAs('instance-b', { id: 'card-ask-user', answer: 'Dark', answerId: 'ans-once' })).status, 409);
  assert.equal(x.card('card-ask-user').status, 'pending');
  // A resend while the first runs (a move answer awaits its relay).
  const [one, two] = await Promise.all([
    x.answerAs('instance-b', { id: 'move-1', kind: 'project_move', decision: 'refuse', answerId: 'ans-move' }),
    x.answerAs('instance-b', { id: 'move-1', kind: 'project_move', decision: 'refuse', answerId: 'ans-move' }),
  ]);
  assert.deepEqual([one.status, two.status], [200, 200]);
  assert.deepEqual([!!one.body.replayed, !!two.body.replayed].sort(), [false, true]);
  assert.equal(x.projects.answers.length, 1);
});

test('both relays answer at once: exactly one wins, the other learns who answered and when', async () => {
  // X's person first, then B's answer over the pairing.
  const x = bootX();
  const ask = x.newAsk();
  const [here, there] = await Promise.all([
    x.call('POST', '/api/relay-question/:id/answer', { params: { id: ask.id }, body: { choice: 'Postgres' } }),
    x.answerAs('instance-b', { id: ask.id, kind: 'ask', choice: 'SQLite', answerId: 'ans-race-1' }),
  ]);
  assert.equal(here.status, 200);
  assert.equal(there.status, 409);
  assert.equal(there.body.code, PAIRED_CARD_ANSWERED_CODE);
  assert.equal(there.body.answeredBy, 'relay-x');
  assert.ok(there.body.answeredAt);
  assert.equal(there.body.error, `This card was already answered by "relay-x" at ${there.body.answeredAt}.`);
  assert.equal(x.ask(ask.id).choice, 'Postgres');
  // B first, then X's person: X's own route finds it answered.
  const [fromB, local] = await Promise.all([
    x.answerAs('instance-b', { id: 'card-ask-user', kind: 'ask_user', answer: 'Dark', answerId: 'ans-race-2' }),
    x.call('POST', '/api/relay-question/:id/answer', { params: { id: 'card-ask-user' }, body: { answer: 'Light', sdk_session_id: 'sdk-fixture-4e2b' } }),
  ]);
  assert.deepEqual([fromB.status, local.status], [200, 409]);
  assert.equal(x.card('card-ask-user').answer, 'Dark');
  // Two paired relays on an answer that awaits (a move): one wins, the other is told by whom.
  const [b, c] = await Promise.all([
    x.answerAs('instance-b', { id: 'move-1', kind: 'project_move', decision: 'refuse', answerId: 'ans-race-b' }),
    x.answerAs('instance-c', { id: 'move-1', kind: 'project_move', decision: 'accept', answerId: 'ans-race-c' }),
  ]);
  assert.deepEqual([b.status, c.status].sort(), [200, 409]);
  assert.equal(x.projects.answers.length, 1);
  const lost = b.status === 409 ? b : c;
  assert.ok([PAIRED_CARD_ANSWERED_CODE, 'PROJECT_MOVE_DECIDED'].includes(lost.body.code), JSON.stringify(lost.body));
  // A later answer to the move names the relay that answered it.
  const late = await x.answerAs('instance-c', { id: 'move-1', kind: 'project_move', decision: 'accept', answerId: 'ans-late' });
  assert.equal(late.status, 409);
  assert.equal(late.body.answeredBy, b.status === 200 ? 'relay-b' : 'relay-c');
});

test('a relay paired one way, whose full is the default: approvals and Cloud permission are answered on X, with the reason; asks as before', async () => {
  const x = bootX({ inboundOnlyB: true });
  const ask = x.newAsk();
  const listed = await x.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { from: 'instance-b', query: { answer: '1' } });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.answering, { permission: 'full' });
  const byId = new Map(listed.body.items.map((item) => [item.id, item]));
  for (const id of ['card-approval', 'card-cloud_permission']) {
    assert.deepEqual([byId.get(id).answerable, byId.get(id).answerRefusal], [false, 'full_not_set'], id);
  }
  assert.equal(byId.get('card-approval').question, '', 'a refused approval goes with its header alone');
  assert.equal('options' in byId.get('card-approval'), false);
  for (const id of [ask.id, 'card-ask-user', 'board-plan']) {
    assert.equal(byId.get(id).answerable, true, id);
    assert.equal('answerRefusal' in byId.get(id), false, id);
  }
  const approval = await x.answerAs('instance-b', { id: 'card-approval', kind: 'approval', answer: 'Allow', answerId: 'ans-full-1' });
  assert.equal(approval.status, 403);
  assert.deepEqual([approval.body.code, approval.body.needed, approval.body.answerRefusal], [CODES.permission, 'full', 'full_not_set']);
  assert.equal(approval.body.error, '"relay-b" may answer approvals only with full set by this relay\'s owner here.');
  const cloud = await x.answerAs('instance-b', { id: 'card-cloud_permission', kind: 'cloud_permission', answer: 'Allow', answerId: 'ans-full-2' });
  assert.deepEqual([cloud.status, cloud.body.answerRefusal], [403, 'full_not_set']);
  assert.deepEqual([x.card('card-approval').status, x.card('card-cloud_permission').status], ['pending', 'pending']);
  const answered = await x.answerAs('instance-b', { id: ask.id, kind: 'ask', choice: 'SQLite', answerId: 'ans-full-3' });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(x.ask(ask.id).status, 'answered');
  // The predicate alone: a level the owner set (any entry listed both ways) counts.
  assert.equal(pairedFullUnset({ inboundOnly: true, permission: 'full' }, 'approval'), true);
  assert.equal(pairedFullUnset({ inboundOnly: true, permission: 'full' }, 'ask'), false);
  assert.equal(pairedFullUnset({ permission: 'full' }, 'cloud_permission'), false);
});

test('held while X does not answer: the card stays open there, and the answers go out in order when X is back', async () => {
  const x = bootX();
  const b = bootB(x);
  const first = x.newAsk('First?');
  b.xGoesDown();
  const held = await b.answerThere(first.id, { kind: 'ask', choice: 'SQLite', card: { question: 'First?' } });
  assert.equal(held.status, 202, JSON.stringify(held.body));
  assert.deepEqual([held.body.held, held.body.answerId, held.body.heldAnswer.state, held.body.heldAnswer.card], [true, 'ans_b1', 'held', { question: 'First?' }]);
  // A blocked question waits on: a held answer is no answer.
  const card = await b.answerThere('card-ask-user', { kind: 'ask_user', answer: 'Dark' });
  assert.equal(card.status, 202);
  assert.equal(x.card('card-ask-user').status, 'pending');
  assert.equal(x.ask(first.id).status, 'pending');
  // The same answer id again: the held answer, not a second one.
  const resent = await b.answerThere(first.id, { kind: 'ask', choice: 'SQLite', answerId: 'ans_b1' });
  assert.equal(resent.status, 202);
  assert.equal(b.heldAnswers.heldCount('rb-x'), 2);
  const inbox = await b.call('GET', '/api/inbox');
  const there = inbox.body.relays.find((relay) => relay.id === 'rb-x');
  assert.deepEqual(there.held.map((answer) => [answer.cardId, answer.state, answer.answerId]), [[first.id, 'held', 'ans_b1'], ['card-ask-user', 'held', 'ans_b2']]);
  // X is back but its probe has not said so: a new answer still goes behind the held ones.
  b.link.down = false;
  b.xEntry.lastStatus = 'online';
  const later = await b.answerThere(x.newAsk('Later?').id, { kind: 'ask', choice: 'Postgres' });
  assert.equal(later.status, 202);
  await b.xReturns();
  const sentAnswers = b.link.sent.filter((entry) => entry.path === RELAY_ASK_REMOTE_PATHS.answer && entry.body.answerId).map((entry) => entry.body.answerId);
  assert.deepEqual(sentAnswers.slice(-3), ['ans_b1', 'ans_b2', 'ans_b3'], 'oldest first');
  assert.deepEqual(x.ask(first.id), { status: 'answered', answer: 'SQLite', choice: 'SQLite', answered_via: 'instance-b' });
  assert.deepEqual(x.card('card-ask-user'), { status: 'answered', answer: 'Dark' });
  assert.equal(b.heldAnswers.heldCount('rb-x'), 0);
  assert.deepEqual(b.heldAnswers.list('rb-x'), [], 'delivered answers leave the list');
  // On its online edge alone: X back after a held answer.
  const edge = x.newAsk('Edge?');
  b.xGoesDown();
  await b.answerThere(edge.id, { kind: 'ask', choice: 'SQLite' });
  b.link.down = false;
  b.xEntry.lastStatus = 'online';
  // (the registry's listener, as start() subscribed it)
  await b.xReturns();
  assert.equal(x.ask(edge.id).status, 'answered');
});

test('a transient failure holds the answer; an old X without the route is opened there', async () => {
  const x = bootX();
  const b = bootB(x);
  const ask = x.newAsk();
  b.link.down = true;
  const held = await b.answerThere(ask.id, { kind: 'ask', choice: 'SQLite' });
  assert.equal(held.status, 202, 'a relay marked online that does not answer: held');
  await b.xReturns();
  assert.equal(x.ask(ask.id).status, 'answered');
  const old = bootB(bootX());
  old.link.missingRoutes = true;
  const refused = await old.answerThere('card-ask-user', { kind: 'ask_user', answer: 'Dark' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, PAIRED_ASK_ANSWER_THERE_CODE);
  assert.equal(refused.body.openUrl, X_URL);
});

test('a held answer X refuses as answered meanwhile is lost, and the person is told once', async () => {
  const x = bootX();
  const b = bootB(x);
  const ask = x.newAsk();
  b.xGoesDown();
  await b.answerThere(ask.id, { kind: 'ask', choice: 'SQLite' });
  // X's own person answers it directly meanwhile.
  assert.equal((await x.call('POST', '/api/relay-question/:id/answer', { params: { id: ask.id }, body: { choice: 'Postgres' } })).status, 200);
  await b.xReturns();
  assert.equal(x.ask(ask.id).choice, 'Postgres', 'the direct answer stands');
  const [lost] = b.heldAnswers.list('rb-x');
  assert.deepEqual([lost.state, lost.lastCode], ['lost', PAIRED_CARD_ANSWERED_CODE]);
  assert.match(lost.lastError, /already answered by "relay-x"/);
  assert.equal(b.lost.length, 1);
  await b.xReturns();
  await b.heldAnswers.pass();
  assert.equal(b.lost.length, 1, 'told once');
  const inbox = await b.call('GET', '/api/inbox');
  assert.deepEqual(inbox.body.relays.find((relay) => relay.id === 'rb-x').held.map((answer) => [answer.state, answer.toldAt]), [['lost', null]], 'not told yet: the Inbox tells it');
});

test('one browser claims telling a lost answer: the first gets told, every other not, and the Inbox reads again', async () => {
  const x = bootX();
  const b = bootB(x);
  const ask = x.newAsk();
  b.xGoesDown();
  const held = await b.answerThere(ask.id, { kind: 'ask', choice: 'SQLite' });
  const id = held.body.heldAnswer.id;
  const tell = (heldId = id, options = {}) => b.call('POST', '/api/inbox/held-answers/:id/told', { params: { id: heldId }, ...options });
  // Still held: nothing to tell.
  assert.deepEqual([(await tell()).status, (await tell()).body.told], [200, false]);
  assert.equal((await x.call('POST', '/api/relay-question/:id/answer', { params: { id: ask.id }, body: { choice: 'Postgres' } })).status, 200);
  await b.xReturns();
  const before = b.changes.count;
  const first = await tell();
  assert.deepEqual([first.status, first.body], [200, { ok: true, told: true }]);
  assert.equal(b.changes.count, before + 1, 'the other Inboxes read again');
  const second = await tell();
  assert.deepEqual(second.body, { ok: true, told: false }, 'told once');
  assert.equal(b.changes.count, before + 1, 'no read again for a claim that took nothing');
  const [listed] = b.heldAnswers.list('rb-x');
  assert.match(listed.toldAt, /^\d{4}-\d\d-\d\dT/);
  // An id not kept here: 404 with its code (a relay without the route answers no code).
  const unknown = await tell('held_nope');
  assert.deepEqual([unknown.status, unknown.body.code], [404, CODES.notFound]);
  // Only this relay's person: an agent is refused, and nothing is claimed.
  const fresh = bootB(x);
  const other = x.newAsk('Other?');
  fresh.xGoesDown();
  const kept = await fresh.answerThere(other.id, { kind: 'ask', choice: 'SQLite' });
  const refused = await fresh.call('POST', '/api/inbox/held-answers/:id/told', { params: { id: kept.body.heldAnswer.id }, agent: true });
  assert.deepEqual([refused.status, refused.body.code], [403, CODES.forbidden]);
});

test('a lost answer no longer listed (past its day) or withdrawn is not claimed', async () => {
  const x = bootX();
  const b = bootB(x);
  const ask = x.newAsk();
  b.xGoesDown();
  const held = await b.answerThere(ask.id, { kind: 'ask', choice: 'SQLite' });
  await x.call('POST', '/api/relay-question/:id/answer', { params: { id: ask.id }, body: { choice: 'Postgres' } });
  await b.xReturns();
  const id = held.body.heldAnswer.id;
  b.db.prepare('UPDATE relay_held_answers SET settled_at = ? WHERE id = ?').run(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), id);
  const late = await b.call('POST', '/api/inbox/held-answers/:id/told', { params: { id } });
  assert.deepEqual([late.status, late.body.told], [200, false]);
  const other = x.newAsk('Other?');
  b.xGoesDown();
  const withdrawnHeld = await b.answerThere(other.id, { kind: 'ask', choice: 'SQLite' });
  await b.call('POST', '/api/inbox/held-answers/:id/withdraw', { params: { id: withdrawnHeld.body.heldAnswer.id } });
  const withdrawn = await b.call('POST', '/api/inbox/held-answers/:id/told', { params: { id: withdrawnHeld.body.heldAnswer.id } });
  assert.deepEqual([withdrawn.status, withdrawn.body.told], [200, false]);
  assert.equal(b.heldAnswers.list('rb-x').find((answer) => answer.id === withdrawnHeld.body.heldAnswer.id).toldAt, undefined, 'only a lost answer says toldAt');
});

test('the person withdraws a held answer before it goes out; it never does', async () => {
  const x = bootX();
  const b = bootB(x);
  const ask = x.newAsk();
  b.xGoesDown();
  const held = await b.answerThere(ask.id, { kind: 'ask', choice: 'SQLite' });
  const withdrawn = await b.call('POST', '/api/inbox/held-answers/:id/withdraw', { params: { id: held.body.heldAnswer.id } });
  assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.body));
  assert.equal(withdrawn.body.heldAnswer.state, 'withdrawn');
  const again = await b.call('POST', '/api/inbox/held-answers/:id/withdraw', { params: { id: held.body.heldAnswer.id } });
  assert.deepEqual([again.status, again.body.code], [409, 'HELD_ANSWER_SETTLED']);
  assert.equal((await b.call('POST', '/api/inbox/held-answers/:id/withdraw', { params: { id: 'held_nope' } })).status, 404);
  const sentBefore = b.link.sent.length;
  await b.xReturns();
  assert.equal(b.link.sent.filter((entry) => entry.path === RELAY_ASK_REMOTE_PATHS.answer).length, b.link.sent.slice(0, sentBefore).filter((entry) => entry.path === RELAY_ASK_REMOTE_PATHS.answer).length, 'nothing goes out');
  assert.equal(x.ask(ask.id).status, 'pending');
  // The same answer id once withdrawn is not taken again.
  const resent = await b.answerThere(ask.id, { kind: 'ask', choice: 'SQLite', answerId: held.body.answerId });
  assert.deepEqual([resent.status, resent.body.code], [409, 'HELD_ANSWER_SETTLED']);
});

test('a held answer withdrawn while the one before it is on its way never goes out', async () => {
  const x = bootX();
  const b = bootB(x);
  const first = x.newAsk('First?');
  const second = x.newAsk('Second?');
  b.xGoesDown();
  const a = await b.answerThere(first.id, { kind: 'ask', choice: 'SQLite' });
  const later = await b.answerThere(second.id, { kind: 'ask', choice: 'Postgres' });
  assert.deepEqual([a.status, later.status], [202, 202]);
  let release;
  b.link.gate = new Promise((resolve) => { release = resolve; });
  const delivery = b.xReturns();
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
  // The first is on its way: still listed as held, no longer withdrawn.
  const listed = b.heldAnswers.list('rb-x');
  assert.deepEqual(listed.map((answer) => [answer.answerId, answer.state, answer.sending === true]), [[a.body.answerId, 'held', true], [later.body.answerId, 'held', false]]);
  const tooLate = await b.call('POST', '/api/inbox/held-answers/:id/withdraw', { params: { id: a.body.heldAnswer.id } });
  assert.deepEqual([tooLate.status, tooLate.body.code], [409, 'HELD_ANSWER_SENDING']);
  const withdrawn = await b.call('POST', '/api/inbox/held-answers/:id/withdraw', { params: { id: later.body.heldAnswer.id } });
  assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.body));
  assert.deepEqual([withdrawn.body.ok, withdrawn.body.heldAnswer.state], [true, 'withdrawn']);
  release();
  b.link.gate = null;
  await delivery;
  const sentIds = b.link.sent.filter((entry) => entry.path === RELAY_ASK_REMOTE_PATHS.answer).map((entry) => entry.body.answerId);
  assert.deepEqual(sentIds.filter((answerId) => answerId === later.body.answerId), [], 'the withdrawn answer never goes out');
  assert.equal(x.ask(first.id).status, 'answered');
  assert.equal(x.ask(second.id).status, 'pending');
  assert.deepEqual(b.heldAnswers.list('rb-x').map((answer) => [answer.answerId, answer.state]), [[later.body.answerId, 'withdrawn']]);
  assert.equal(b.heldAnswers.heldCount('rb-x'), 0);
});

test('an answer on its way when the relay stopped is held again at start, and goes out once', async () => {
  const x = bootX();
  const b = bootB(x);
  const ask = x.newAsk();
  b.xGoesDown();
  const held = await b.answerThere(ask.id, { kind: 'ask', choice: 'SQLite' });
  // A stop mid-send: the row stays claimed.
  b.db.prepare(`UPDATE relay_held_answers SET state = 'sending' WHERE id = ?`).run(held.body.heldAnswer.id);
  b.heldAnswers.stop();
  b.link.down = false;
  b.xEntry.lastStatus = 'online';
  b.heldAnswers.start();
  await b.heldAnswers.deliver('rb-x');
  assert.equal(x.ask(ask.id).status, 'answered');
  assert.deepEqual(b.heldAnswers.list('rb-x'), []);
});

test('an answer that cannot be held gets an error, not silence; the same answer id held first is that answer', async () => {
  const x = bootX();
  const b = bootB(x);
  const ask = x.newAsk();
  b.xGoesDown();
  const first = await b.answerThere(ask.id, { kind: 'ask', choice: 'SQLite', answerId: 'ans-dup' });
  assert.equal(first.status, 202);
  // A resend that passed the check before the first was held: the first.
  const byAnswerId = b.heldAnswers.byAnswerId;
  let calls = 0;
  b.heldAnswers.byAnswerId = (answerId) => (calls++ === 0 ? null : byAnswerId(answerId));
  const resent = await b.answerThere(ask.id, { kind: 'ask', choice: 'SQLite', answerId: 'ans-dup' });
  assert.deepEqual([resent.status, resent.body.heldAnswer.id], [202, first.body.heldAnswer.id]);
  b.heldAnswers.byAnswerId = byAnswerId;
  assert.equal(b.heldAnswers.heldCount('rb-x'), 1);
  // The database refuses to keep it.
  b.heldAnswers.hold = () => { throw new Error('database is locked'); };
  const failed = await b.answerThere(x.newAsk('Other?').id, { kind: 'ask', choice: 'Postgres' });
  assert.equal(failed.status, 500);
  assert.equal(failed.body.code, 'HELD_ANSWER_NOT_HELD');
  assert.match(failed.body.error, /not sent and could not be held: database is locked/);
});

test('the Inbox read without ?answer=1 is as before: no answering, no answerKind, no move offers', async () => {
  const x = bootX();
  x.newAsk();
  const plain = await x.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { from: 'instance-b' });
  assert.equal(plain.status, 200);
  assert.equal('answering' in plain.body, false);
  assert.equal(plain.body.items.some((item) => 'answerKind' in item || 'answerable' in item), false);
  assert.equal(plain.body.items.some((item) => item.id === 'move-1'), false);
  assert.deepEqual(plain.body.items.find((item) => item.id === 'card-approval'), {
    id: 'card-approval', kind: 'approval', session: { id: SESSION, title: 'Cache layer', startedBy: 'owner', group: null }, header: 'Remote relay', status: 'pending', createdAt: NOW, question: '',
  });
  // With ?answer=1 for a 'read' peer: the same cards, none answerable, the approval still by its header.
  const read = bootX({ permissionB: 'read' });
  const listed = await read.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { from: 'instance-b', query: { answer: '1' } });
  assert.deepEqual(listed.body.answering, { permission: 'read' });
  assert.equal(listed.body.items.every((item) => item.answerable === false), true);
  const approval = listed.body.items.find((item) => item.id === 'card-approval');
  assert.equal(approval.question, '');
  assert.equal('options' in approval, false);
});

// ── A bot press on B (telegram-bot-inbound.mjs) through pairedCards ─────────

test('a bot press answers X\'s approval through the Inbox\'s paired answer: X runs its checks, and the answer is taken once', async () => {
  const x = bootX({ permissionB: 'full' });
  const b = bootB(x);
  const read = await b.pairedCards.read('rb-x', 'card-approval');
  assert.equal(read.reachable, true);
  assert.equal(read.name, 'relay-x');
  assert.deepEqual([read.item.id, read.item.answerKind, read.item.answerable, read.item.options], ['card-approval', 'approval', true, ['Allow', 'Deny']]);
  assert.equal((await b.pairedCards.read('rb-x', 'card-none')).item, null, 'gone there');

  // Not one of its choices, a Safety check, a relay ask: refused there, open still.
  const offChoice = await b.pairedCards.answer('rb-x', 'card-approval', { answer: 'Allow forever', answerId: 'tg_fixture_1' });
  assert.notEqual(offChoice.status, 200, JSON.stringify(offChoice.body));
  const safety = await b.pairedCards.answer('rb-x', 'card-safety_check', { answer: 'Allow', answerId: 'tg_fixture_2' });
  assert.notEqual(safety.status, 200, JSON.stringify(safety.body));
  const ask = x.newAsk();
  const notApproval = await b.pairedCards.answer('rb-x', ask.id, { answer: 'SQLite', answerId: 'tg_fixture_3' });
  assert.notEqual(notApproval.status, 200, JSON.stringify(notApproval.body));
  assert.deepEqual([x.card('card-approval').status, x.card('card-safety_check').status, x.ask(ask.id).status], ['pending', 'pending', 'pending']);

  const answered = await b.pairedCards.answer('rb-x', 'card-approval', { answer: 'Deny', answerId: 'tg_fixture_4' });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.deepEqual(x.card('card-approval'), { status: 'answered', answer: 'Deny' });
  const sent = b.link.sent.filter((one) => one.path === RELAY_ASK_REMOTE_PATHS.answer).at(-1);
  assert.deepEqual(sent.body, { answer: 'Deny', id: 'card-approval', kind: 'approval', answerId: 'tg_fixture_4' });
  // The same press again (a redelivered update): taken once, not settled twice.
  const again = await b.pairedCards.answer('rb-x', 'card-approval', { answer: 'Deny', answerId: 'tg_fixture_4' });
  assert.equal(again.status, 200);
  // Another press after it was answered: settled.
  const late = await b.pairedCards.answer('rb-x', 'card-approval', { answer: 'Allow', answerId: 'tg_fixture_5' });
  assert.equal(late.settled, true, JSON.stringify(late));
  assert.deepEqual(x.card('card-approval'), { status: 'answered', answer: 'Deny' });
  assert.equal((await b.pairedCards.answer('rb-none', 'card-approval', { answer: 'Allow' })).status, 404);
});

test('a bot press while X does not answer: unreachable, nothing held for later', async () => {
  const x = bootX({ permissionB: 'full' });
  const b = bootB(x);
  b.xGoesDown();
  const read = await b.pairedCards.read('rb-x', 'card-approval');
  assert.deepEqual([read.reachable, read.item], [false, null]);
  // The registry saw it offline: refused before a request.
  const offline = await b.pairedCards.answer('rb-x', 'card-approval', { answer: 'Allow', answerId: 'tg_fixture_1' });
  assert.equal(offline.unreachable, true);
  // Marked online still, but it does not answer.
  b.xEntry.lastStatus = 'online';
  const silent = await b.pairedCards.answer('rb-x', 'card-approval', { answer: 'Allow', answerId: 'tg_fixture_2' });
  assert.equal(silent.unreachable, true);
  assert.equal(b.heldAnswers.heldCount(b.xEntry.id), 0, 'never held');
  assert.equal(x.card('card-approval').status, 'pending');
});

test('X marks a card a bot of its own sent (botSent): B\'s bots send it no more; its claim is as before', async () => {
  const x = bootX({ permissionB: 'full', botForwarded: (id) => id === 'card-approval' });
  const listed = await x.call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { from: 'instance-b', query: { push: '1', answer: '1' } });
  const byId = new Map(listed.body.items.map((item) => [item.id, item]));
  assert.deepEqual([byId.get('card-approval').botSent, byId.get('card-approval').notice, byId.get('card-approval').claimed], [true, 'you', 'now']);
  assert.equal('botSent' in byId.get('card-ask-user'), false, 'only when a bot sent it');
  const plain = await bootX({ permissionB: 'full' }).call('GET', RELAY_ASK_REMOTE_PATHS.inbox, { from: 'instance-b', query: { push: '1' } });
  assert.equal(plain.body.items.some((item) => 'botSent' in item), false, 'no bots: as before');
});

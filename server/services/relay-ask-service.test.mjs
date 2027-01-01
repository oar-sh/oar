import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { RELAY_ASK_LIMITS, RELAY_ASK_SOCKET_EVENT } from '../../shared/relay-asks.mjs';
import { RelayAskError, createRelayAskService } from './relay-ask-service.mjs';

const T0 = Date.parse('2026-03-02T10:00:00.000Z');
const LEAD = 'conv-fixture-lead';
const WORKER = 'conv-fixture-worker';

function seed(db, id, title, { origin = null } = {}) {
  const at = new Date(T0 - 60_000).toISOString();
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, origin_json) VALUES (?, ?, ?, ?, ?)`)
    .run(id, title, at, at, origin ? JSON.stringify(origin) : null);
}

function setup({ onSystemAnswer, onSystemClosed, onAnswered, checkAnswer } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  seed(db, LEAD, 'Lead');
  seed(db, WORKER, 'Cache layer', { origin: { kind: 'agent', relayId: 'r-self', relayName: 'bench', conversationId: LEAD, local: true, hops: 0 } });
  let clock = T0;
  let counter = 0;
  const emitted = [];
  const asked = [];
  const answered = [];
  const pushed = [];
  const service = createRelayAskService({
    db,
    emit: (event, payload) => emitted.push({ event, payload }),
    relayEvents: {
      noteQuestion: (question) => asked.push(question),
      noteQuestionAnswered: (outcome) => answered.push(outcome),
    },
    notifyAsk: (question) => pushed.push(question),
    ...(onSystemAnswer ? { onSystemAnswer } : {}),
    ...(onSystemClosed ? { onSystemClosed } : {}),
    ...(onAnswered ? { onAnswered } : {}),
    ...(checkAnswer ? { checkAnswer } : {}),
    now: () => clock,
    newId: () => `ask_fixture${String(++counter).padStart(2, '0')}`,
    logger: { log() {}, warn() {} },
  });
  return { db, service, emitted, asked, answered, pushed, advance: (ms) => { clock += ms; } };
}

const QUESTION = { question: 'Which database?', options: ['Postgres', 'SQLite'], recommendation: 'sqlite', detail: '<script>alert(1)</script>' };

test('an ask is stored for its session, shown as kind ask, and told to the watchers of question_asked', () => {
  const { service, emitted, asked, pushed } = setup();
  const ask = service.create({ conversationId: WORKER, createdBy: LEAD, ...QUESTION });
  assert.equal(ask.id, 'ask_fixture01');
  assert.equal(ask.kind, 'ask');
  assert.equal(ask.status, 'pending');
  assert.deepEqual(ask.session, { id: WORKER, title: 'Cache layer', startedBy: 'agent' });
  assert.deepEqual(ask.options, ['Postgres', 'SQLite']);
  assert.equal(ask.recommendation, 'SQLite');
  assert.equal(ask.detail, '<script>alert(1)</script>', 'stored as the agent wrote it; shown as text');
  assert.deepEqual(ask.askedBy, { conversationId: LEAD, title: 'Lead' });
  assert.equal(ask.onBehalf, true);
  assert.equal(emitted.at(-1).event, RELAY_ASK_SOCKET_EVENT);
  assert.equal(emitted.at(-1).payload.pending, 1);
  assert.deepEqual(asked, [{ id: ask.id, conversationId: WORKER, prompt: 'Which database?', choices: ['Postgres', 'SQLite'], kind: 'ask' }]);
  // Every card reaches notifyAsk with its urgency; the web push takes only urgency now (push-dispatch-service).
  assert.deepEqual(pushed, [{ id: ask.id, conversationId: WORKER, prompt: 'Which database?', choices: ['Postgres', 'SQLite'], urgency: 'normal' }]);
  service.create({ conversationId: LEAD, createdBy: LEAD, question: 'Now?', urgency: 'now' });
  assert.equal(pushed.length, 2);
  assert.equal(pushed.at(-1).urgency, 'now');
  assert.equal(service.get('ask_fixture02').session.startedBy, 'owner');
});

test('an ask about an unknown or archived session, or one that is not valid, is refused', () => {
  const { db, service } = setup();
  assert.throws(() => service.create({ conversationId: 'conv-nope', createdBy: LEAD, question: 'Q' }), (error) => error instanceof RelayAskError && error.code === 'notFound');
  db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(WORKER);
  assert.throws(() => service.create({ conversationId: WORKER, createdBy: LEAD, question: 'Q' }), (error) => error.code === 'notFound');
  assert.throws(() => service.create({ conversationId: LEAD, createdBy: LEAD, question: '' }), (error) => error.code === 'invalid');
});

test('a conversation holds at most twenty pending asks', () => {
  const { service } = setup();
  for (let i = 0; i < RELAY_ASK_LIMITS.pendingPerConversation; i += 1) service.create({ conversationId: LEAD, createdBy: LEAD, question: `Q${i}?` });
  assert.throws(() => service.create({ conversationId: LEAD, createdBy: LEAD, question: 'One more?' }), (error) => error.code === 'limit');
  service.withdraw('ask_fixture01', { byConversationId: LEAD });
  assert.equal(service.create({ conversationId: LEAD, createdBy: LEAD, question: 'One more?' }).status, 'pending');
});

test('the answer closes it and tells the session and the conversation that asked', () => {
  const { service, answered, emitted } = setup();
  const ask = service.create({ conversationId: WORKER, createdBy: LEAD, ...QUESTION });
  const done = service.answer(ask.id, { choice: 'sqlite', answer: 'SQLite, for now' });
  assert.equal(done.status, 'answered');
  assert.equal(done.answer, 'SQLite, for now');
  assert.equal(done.choice, 'SQLite');
  assert.deepEqual(answered, [{
    sessionId: WORKER,
    notify: [WORKER, LEAD],
    // No via: this relay's own UI (the event service names this relay).
    detail: { questionId: ask.id, prompt: 'Which database?', answer: 'SQLite, for now', choice: 'SQLite' },
  }]);
  assert.equal(emitted.at(-1).payload.pending, 0);
  assert.throws(() => service.answer(ask.id, { choice: 'Postgres' }), (error) => error.code === 'closed');
  assert.throws(() => service.dismiss(ask.id), (error) => error.code === 'closed');
  assert.throws(() => service.answer('ask_nope01', { answer: 'x' }), (error) => error.code === 'notFound');
});

test('an answer that is no option, or empty, is refused and the ask stays open', () => {
  const { service, answered } = setup();
  const ask = service.create({ conversationId: LEAD, createdBy: LEAD, ...QUESTION });
  assert.throws(() => service.answer(ask.id, { choice: 'MySQL' }), (error) => error.code === 'invalid');
  assert.throws(() => service.answer(ask.id, {}), (error) => error.code === 'invalid');
  assert.equal(service.get(ask.id).status, 'pending');
  assert.equal(answered.length, 0);
});

test('a dismissal tells the askers there will be no answer; a withdrawal tells nobody', () => {
  const { service, answered } = setup();
  const first = service.create({ conversationId: LEAD, createdBy: LEAD, question: 'Deploy?' });
  assert.equal(service.dismiss(first.id).status, 'dismissed');
  assert.deepEqual(answered.at(-1), { sessionId: LEAD, notify: [LEAD], detail: { questionId: first.id, prompt: 'Deploy?', dismissed: true } });
  const second = service.create({ conversationId: WORKER, createdBy: LEAD, question: 'Rename?' });
  assert.throws(() => service.withdraw(second.id, { byConversationId: WORKER }), (error) => error.code === 'forbidden', 'only the conversation that asked');
  assert.equal(service.withdraw(second.id, { byConversationId: LEAD }).status, 'withdrawn');
  assert.equal(answered.length, 1);
});

test('the Inbox lists pending and recently closed asks, newest first; closed ones go after a day', () => {
  const { service, advance } = setup();
  const old = service.create({ conversationId: LEAD, createdBy: LEAD, question: 'Old?' });
  advance(1000);
  service.create({ conversationId: WORKER, createdBy: LEAD, question: 'New?' });
  service.answer(old.id, { answer: 'yes' });
  assert.deepEqual(service.listHere().map((ask) => [ask.question, ask.status]), [['New?', 'pending'], ['Old?', 'answered']]);
  advance(RELAY_ASK_LIMITS.answeredKeepMs + 1);
  assert.deepEqual(service.listHere().map((ask) => ask.question), ['New?']);
  assert.equal(service.pendingCount(), 1);
});

test('list_questions shows the asks in a conversation and those it asked, pending first', () => {
  const { service } = setup();
  const own = service.create({ conversationId: LEAD, createdBy: LEAD, question: 'Mine?' });
  service.create({ conversationId: WORKER, createdBy: LEAD, question: 'For the worker?' });
  service.answer(own.id, { answer: 'yes' });
  assert.deepEqual(service.listOf(LEAD).map((ask) => ask.question), ['For the worker?', 'Mine?']);
  assert.deepEqual(service.listOf(WORKER).map((ask) => ask.question), ['For the worker?']);
});

test('a deleted session\'s pending asks are cancelled; a compaction moves them', () => {
  const { db, service } = setup();
  const ask = service.create({ conversationId: WORKER, createdBy: LEAD, question: 'Q?' });
  seed(db, 'conv-fixture-next', 'Lead (compacted)');
  assert.equal(service.carryToCompacted(LEAD, 'conv-fixture-next'), 1);
  assert.equal(service.get(ask.id).askedBy.conversationId, 'conv-fixture-next');
  assert.equal(service.noteConversationGone(WORKER), 1);
  assert.equal(service.get(ask.id).status, 'cancelled');
});

test('a paired relay\'s agent asks here; that relay alone reads the outcome, and may withdraw it', () => {
  const { service, answered } = setup();
  const ask = service.create({
    conversationId: WORKER,
    creator: { relayId: 'instance-lab', relayName: 'lab-relay\n', conversationId: 'conv-far', conversationTitle: 'Far lead', extra: 'dropped' },
    question: 'Ship?',
    options: ['Yes', 'No'],
  });
  assert.deepEqual(ask.askedBy, { relay: 'lab-relay', conversationId: 'conv-far', title: 'Far lead' });
  assert.equal(ask.onBehalf, true);
  assert.deepEqual(service.statusForRelay({ relayId: 'instance-lab', ids: [ask.id] })[0].status, 'pending');
  assert.deepEqual(service.statusForRelay({ relayId: 'instance-other', ids: [ask.id, 'ask_nope01'] }).map((entry) => entry.status), ['unknown', 'unknown']);
  service.answer(ask.id, { choice: 'Yes', via: 'lab-relay' });
  assert.deepEqual(answered.at(-1).notify, [WORKER], 'the session here is told; the paired relay fetches its own');
  assert.equal(answered.at(-1).detail.via, 'lab-relay', 'and where the answer came from');
  const [state] = service.statusForRelay({ relayId: 'instance-lab', ids: [ask.id] });
  assert.equal(state.status, 'answered');
  assert.equal(state.answer, 'Yes');
  assert.equal(state.answeredVia, 'lab-relay');
  assert.equal(service.get(ask.id).answeredVia, 'lab-relay');
  const second = service.create({ conversationId: WORKER, creator: { relayId: 'instance-lab' }, question: 'Again?' });
  assert.throws(() => service.withdraw(second.id, { byRelayId: 'instance-other' }), (error) => error.code === 'forbidden');
  assert.equal(service.withdraw(second.id, { byRelayId: 'instance-lab' }).status, 'withdrawn');
});

test('a mirror of an ask on a paired relay is closed by that relay\'s status, and its asker told', () => {
  const { service, answered } = setup();
  const mirror = service.addMirror({
    relayId: 'relay-lab',
    createdBy: LEAD,
    remote: { id: 'ask_there01', question: 'Deploy?', options: ['Yes', 'No'], session: { id: 'conv-there', title: 'Far worker' } },
  });
  assert.equal(mirror.id, 'ask_there01');
  assert.equal(mirror.relayId, 'relay-lab');
  assert.deepEqual(service.mirrorRelays(), ['relay-lab']);
  assert.deepEqual(service.pendingMirrorIds('relay-lab'), ['ask_there01']);
  assert.equal(service.applyRemoteStatus('relay-lab', { relayName: 'lab', statuses: [{ id: 'ask_there01', status: 'pending' }] }), 0);
  assert.equal(service.applyRemoteStatus('relay-lab', { relayName: 'lab', statuses: [{ id: 'ask_there01', status: 'answered', answer: 'Yes', choice: 'Yes', answeredVia: 'bench-relay' }] }), 1);
  assert.deepEqual(answered.at(-1), {
    sessionId: 'conv-there',
    sessionTitle: 'Far worker',
    relay: { id: 'relay-lab', name: 'lab' },
    notify: [LEAD],
    detail: { questionId: 'ask_there01', prompt: 'Deploy?', answer: 'Yes', choice: 'Yes', via: 'bench-relay' },
  });
  assert.equal(service.getMirror('relay-lab', 'ask_there01').answeredVia, 'bench-relay');
  assert.equal(service.getMirror('relay-lab', 'ask_there01').status, 'answered');
  assert.deepEqual(service.mirrorRelays(), []);
  assert.equal(service.listOf(LEAD)[0].id, 'ask_there01', 'list_questions shows it');
  assert.equal(service.listHere().length, 0, 'the Inbox lists only this relay\'s own');
  // Withdrawn there: closed here, nobody told.
  service.addMirror({ relayId: 'relay-lab', createdBy: LEAD, remote: { id: 'ask_there02', question: 'Again?', session: { id: 'conv-there' } } });
  service.applyRemoteStatus('relay-lab', { statuses: [{ id: 'ask_there02', status: 'unknown' }] });
  assert.equal(service.getMirror('relay-lab', 'ask_there02').status, 'cancelled');
  assert.equal(answered.length, 1);
});

test('an ask remembers the queue row of the turn that asked; none when not given, a mirror has no queueId', () => {
  const { db, service } = setup();
  const own = service.create({ conversationId: LEAD, createdBy: LEAD, question: 'Mine?', queueId: 'queue-fixture-07' });
  assert.equal(own.queueId, 'queue-fixture-07');
  assert.equal(db.prepare(`SELECT queue_id FROM relay_asks WHERE id = ?`).get(own.id).queue_id, 'queue-fixture-07');
  assert.equal(service.get(own.id).queueId, 'queue-fixture-07');
  const plain = service.create({ conversationId: WORKER, createdBy: LEAD, question: 'For the worker?' });
  assert.equal(plain.queueId, null);
  assert.equal(db.prepare(`SELECT queue_id FROM relay_asks WHERE id = ?`).get(plain.id).queue_id, null);
  const mirror = service.addMirror({ relayId: 'relay-lab', createdBy: LEAD, remote: { id: 'ask_there01', question: 'Deploy?', session: { id: 'conv-there' } } });
  assert.ok(!('queueId' in mirror), 'a mirror shape carries no queueId');
  assert.ok(!('queueId' in service.getMirror('relay-lab', 'ask_there01')));
});

test('without the queue_id column asks still work and store none', () => {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`ALTER TABLE relay_asks DROP COLUMN queue_id`);
  seed(db, LEAD, 'Lead');
  const service = createRelayAskService({ db, now: () => T0, newId: () => 'ask_fixture99', logger: { log() {}, warn() {} } });
  assert.equal(service.isAvailable(), true);
  const ask = service.create({ conversationId: LEAD, createdBy: LEAD, question: 'Still fine?', queueId: 'queue-fixture-01' });
  assert.equal(ask.queueId, null);
  assert.equal(service.listIn(LEAD).length, 1);
});

test('a session\'s cards (listIn): the asks in it here, pending first; none it only asked elsewhere, no mirrors', () => {
  const { service } = setup();
  const own = service.create({ conversationId: LEAD, createdBy: LEAD, question: 'Mine?' });
  service.create({ conversationId: LEAD, createdBy: LEAD, question: 'Mine too?' });
  service.create({ conversationId: WORKER, createdBy: LEAD, question: 'For the worker?' });
  service.addMirror({ relayId: 'relay-lab', createdBy: LEAD, remote: { id: 'ask_there01', question: 'Deploy?', session: { id: LEAD } } });
  service.answer(own.id, { answer: 'yes' });
  assert.deepEqual(service.listIn(LEAD).map((ask) => ask.question), ['Mine too?', 'Mine?']);
  assert.deepEqual(service.listIn(WORKER).map((ask) => ask.question), ['For the worker?']);
  assert.deepEqual(service.listIn(''), []);
});

test('a compaction emits each moved ask of this relay once, with its new conversation; a mirror never', () => {
  const { db, service, emitted } = setup();
  const NEXT = 'conv-fixture-next';
  seed(db, NEXT, 'Lead (compacted)');
  const inAndBy = service.create({ conversationId: LEAD, createdBy: LEAD, question: 'Mine?' });
  const forWorker = service.create({ conversationId: WORKER, createdBy: LEAD, question: 'For the worker?' });
  const fromWorker = service.create({ conversationId: LEAD, createdBy: WORKER, question: 'From the worker?' });
  service.create({ conversationId: WORKER, createdBy: WORKER, question: 'Untouched?' });
  service.addMirror({ relayId: 'relay-lab', createdBy: LEAD, remote: { id: 'ask_there01', question: 'Deploy?', session: { id: 'conv-there' } } });
  emitted.length = 0;
  assert.equal(service.carryToCompacted(LEAD, NEXT), 5, 'two in, three by (the mirror included)');
  const asks = emitted.map((entry) => entry.payload.ask);
  assert.ok(emitted.every((entry) => entry.event === RELAY_ASK_SOCKET_EVENT));
  assert.deepEqual(asks.map((ask) => ask.id).sort(), [inAndBy.id, forWorker.id, fromWorker.id].sort());
  const byId = Object.fromEntries(asks.map((ask) => [ask.id, ask]));
  assert.equal(byId[inAndBy.id].conversationId, NEXT);
  assert.equal(byId[inAndBy.id].askedBy.conversationId, NEXT);
  assert.equal(byId[fromWorker.id].conversationId, NEXT);
  assert.equal(byId[forWorker.id].conversationId, WORKER);
  assert.equal(byId[forWorker.id].askedBy.conversationId, NEXT);
  assert.ok(asks.every((ask) => !ask.relayId), 'no mirror emitted');
  emitted.length = 0;
  assert.equal(service.carryToCompacted(LEAD, NEXT), 0);
  assert.equal(emitted.length, 0, 'nothing moved, nothing emitted');
});

// ─── The loop guard's card ───────────────────────────────────────────────────

const LOOP_CARD = { question: "Schedule 'Night check' into 'Cache layer' is held by the loop guard (30 prompts since your last message).", options: ['Allow once', 'Allow for this session', 'Leave held'] };

test('the loop guard\'s card has no asker, so no agent may withdraw it; it is pushed and found again until closed', () => {
  const { service, db, pushed } = setup();
  const card = service.createLoopGuardCard({ conversationId: LEAD, scheduleId: 'sch_1', ...LOOP_CARD });
  assert.equal(card.system, 'loop_guard');
  assert.equal(card.askedBy, null);
  assert.equal(card.onBehalf, false);
  assert.equal(card.urgency, 'now');
  const row = db.prepare(`SELECT created_by, creator_json FROM relay_asks WHERE id = ?`).get(card.id);
  assert.equal(row.created_by, null);
  assert.deepEqual(JSON.parse(row.creator_json), { system: 'loop_guard', scheduleId: 'sch_1' });
  assert.deepEqual(pushed.at(-1).context, { variant: 'loop_guard' });
  assert.equal(pushed.at(-1).urgency, 'now');
  assert.equal(service.pendingLoopGuardCard(LEAD).id, card.id);
  assert.equal(service.pendingLoopGuardCard(WORKER), null);
  for (const by of [{ byConversationId: LEAD }, { byConversationId: '' }, { byRelayId: 'instance-lab' }]) {
    assert.throws(() => service.withdraw(card.id, by), (error) => error.code === 'forbidden', JSON.stringify(by));
  }
  // The relay takes it back itself.
  assert.equal(service.withdrawLoopGuardCards(LEAD), 1);
  assert.equal(service.pendingLoopGuardCard(LEAD), null);
  assert.equal(service.withdrawLoopGuardCards(LEAD), 0);
});

test('onSystemAnswer is called on the loop guard card\'s answer and dismissal, never for an agent\'s ask', () => {
  const seen = [];
  const { service, answered } = setup({ onSystemAnswer: (ask) => seen.push(ask) });
  const agentAsk = service.create({ conversationId: WORKER, createdBy: LEAD, ...QUESTION });
  service.answer(agentAsk.id, { choice: 'Postgres' });
  const agentDismissed = service.create({ conversationId: WORKER, createdBy: LEAD, ...QUESTION });
  service.dismiss(agentDismissed.id);
  assert.deepEqual(seen, []);

  const card = service.createLoopGuardCard({ conversationId: LEAD, scheduleId: 'sch_1', ...LOOP_CARD });
  service.answer(card.id, { choice: 'Allow once' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].choice, 'Allow once');
  assert.equal(seen[0].conversationId, LEAD);
  // The conversation that set the schedule hears the outcome like any ask's.
  assert.deepEqual(answered.at(-1).notify, [LEAD]);
  const second = service.createLoopGuardCard({ conversationId: LEAD, scheduleId: 'sch_1', ...LOOP_CARD });
  service.dismiss(second.id);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].status, 'dismissed');
});

test('a pipeline run\'s card is the relay\'s own: answers go to onSystemAnswer, the run withdraws it, a delete calls onSystemClosed', () => {
  const seen = [];
  const closed = [];
  const { service, pushed } = setup({ onSystemAnswer: (ask) => seen.push(ask), onSystemClosed: (ask) => closed.push(ask) });
  const id = service.createPipelineCard({ conversationId: LEAD, runId: 'run_1', stepId: 'stp_1', question: 'Step a failed', options: ['Retry step', 'Stop run'], detail: 'it broke' });
  const card = service.get(id);
  assert.deepEqual({ system: card.system, askedBy: card.askedBy, options: card.options, urgency: card.urgency }, { system: 'pipeline_hold', askedBy: null, options: ['Retry step', 'Stop run'], urgency: 'normal' });
  assert.equal(pushed.at(-1).id, id);
  // No agent may withdraw it; the run does.
  assert.throws(() => service.withdraw(id, { byConversationId: LEAD }), (error) => error instanceof RelayAskError && error.code === 'forbidden');
  service.answer(id, { choice: 'Retry step' });
  assert.deepEqual(seen.map((ask) => [ask.system, ask.choice]), [['pipeline_hold', 'Retry step']]);
  const next = service.createPipelineCard({ conversationId: LEAD, runId: 'run_1', question: 'Paused' });
  assert.equal(service.canWithdrawPipelineCard(next), true);
  assert.equal(service.get(next).status, 'pending', 'the check changes nothing');
  assert.equal(service.withdrawPipelineCard(next), true);
  assert.equal(service.get(next).status, 'withdrawn');
  assert.equal(service.canWithdrawPipelineCard(next), false);
  assert.equal(service.withdrawPipelineCard(next), false);
  // A loop guard card is not the run's to withdraw.
  const guard = service.createLoopGuardCard({ conversationId: LEAD, scheduleId: 'sch_1', ...LOOP_CARD });
  assert.equal(service.canWithdrawPipelineCard(guard.id), false);
  assert.equal(service.withdrawPipelineCard(guard.id), false);
  assert.equal(service.canWithdrawPipelineCard('ask_nothere'), false);
  // The session goes: the card is cancelled and the run told, so it raises it elsewhere.
  const third = service.createPipelineCard({ conversationId: WORKER, runId: 'run_2', question: 'Approve?', options: ['approve'] });
  service.noteConversationGone(WORKER);
  assert.deepEqual(closed.map((ask) => [ask.id, ask.status]), [[third, 'cancelled']]);
});

test('an owner_gate step\'s card is the relay\'s own pipeline_gate card; any other system named is a pipeline_hold card', () => {
  const seen = [];
  const closed = [];
  const { service, db } = setup({ onSystemAnswer: (ask) => seen.push(ask), onSystemClosed: (ask) => closed.push(ask) });
  const id = service.createPipelineCard({ conversationId: LEAD, runId: 'run_1', stepId: 'stp_1', system: 'pipeline_gate', question: 'Approve the board?', options: ['approve', 'redo'] });
  assert.deepEqual(JSON.parse(db.prepare('SELECT creator_json FROM relay_asks WHERE id = ?').get(id).creator_json), { system: 'pipeline_gate', runId: 'run_1', stepId: 'stp_1' });
  assert.equal(service.get(id).system, 'pipeline_gate');
  assert.throws(() => service.withdraw(id, { byConversationId: LEAD }), (error) => error instanceof RelayAskError && error.code === 'forbidden');
  service.answer(id, { choice: 'approve' });
  assert.deepEqual(seen.map((ask) => [ask.system, ask.choice]), [['pipeline_gate', 'approve']]);
  const next = service.createPipelineCard({ conversationId: LEAD, runId: 'run_1', stepId: 'stp_2', system: 'pipeline_gate', question: 'Again?' });
  assert.equal(service.withdrawPipelineCard(next), true);
  const other = service.createPipelineCard({ conversationId: WORKER, runId: 'run_2', system: 'loop_guard', question: 'Approve?' });
  assert.equal(service.get(other).system, 'pipeline_hold');
  const gone = service.createPipelineCard({ conversationId: WORKER, runId: 'run_2', system: 'pipeline_gate', question: 'Approve?' });
  service.noteConversationGone(WORKER);
  assert.deepEqual(closed.map((ask) => [ask.id, ask.system]).sort(), [[gone, 'pipeline_gate'], [other, 'pipeline_hold']].sort());
});

test('a maintainer\'s Allow card is the relay\'s own pipeline_maintainer card with its pipeline: answered, withdrawn and closed like the others', () => {
  const seen = [];
  const closed = [];
  const { service, db } = setup({ onSystemAnswer: (ask) => seen.push(ask), onSystemClosed: (ask) => closed.push(ask) });
  const id = service.createPipelineCard({ conversationId: LEAD, pipelineId: 'ppl_one', system: 'pipeline_maintainer', question: 'Allow this maintainer?', options: ['Allow', 'Deny'] });
  assert.deepEqual(JSON.parse(db.prepare('SELECT creator_json FROM relay_asks WHERE id = ?').get(id).creator_json), { system: 'pipeline_maintainer', runId: null, stepId: null, pipelineId: 'ppl_one' });
  assert.equal(service.get(id).system, 'pipeline_maintainer');
  assert.throws(() => service.withdraw(id, { byConversationId: LEAD }), (error) => error instanceof RelayAskError && error.code === 'forbidden');
  service.answer(id, { choice: 'Allow' });
  assert.deepEqual(seen.map((ask) => [ask.system, ask.choice]), [['pipeline_maintainer', 'Allow']]);
  const next = service.createPipelineCard({ conversationId: LEAD, pipelineId: 'ppl_one', system: 'pipeline_maintainer', question: 'Again?' });
  assert.equal(service.withdrawPipelineCard(next), true);
  const gone = service.createPipelineCard({ conversationId: WORKER, pipelineId: 'ppl_two', system: 'pipeline_maintainer', question: 'Allow?' });
  service.noteConversationGone(WORKER);
  assert.deepEqual(closed.map((ask) => [ask.id, ask.system]), [[gone, 'pipeline_maintainer']]);
});

test('a switch-off card is the relay\'s own pipeline_access card in the Inbox: it carries its pipeline and rev, answers go to onSystemAnswer, the pipeline withdraws it', () => {
  const seen = [];
  const { service, db } = setup({ onSystemAnswer: (ask) => seen.push(ask) });
  const id = service.createPipelineCard({ conversationId: '', pipelineId: 'ppl_one', system: 'pipeline_access', question: 'An agent\'s change turned Agents may run off', options: ['Turn on again', 'Show diff'], ref: { key: 'demo', rev: 3, scriptId: 'pls_1', scriptName: 'room.py', scriptRev: 2, extra: 'x'.repeat(5000) } });
  const stored = JSON.parse(db.prepare('SELECT creator_json FROM relay_asks WHERE id = ?').get(id).creator_json);
  assert.deepEqual(stored, { system: 'pipeline_access', runId: null, stepId: null, pipelineId: 'ppl_one', ref: { key: 'demo', rev: 3, scriptId: 'pls_1', scriptName: 'room.py', scriptRev: 2 } });
  const card = service.get(id);
  assert.equal(card.system, 'pipeline_access');
  assert.deepEqual(card.pipeline, { id: 'ppl_one', key: 'demo', rev: 3, scriptId: 'pls_1', scriptName: 'room.py', scriptRev: 2 });
  assert.equal(card.conversationId, '');
  assert.throws(() => service.withdraw(id, { byConversationId: LEAD }), (error) => error instanceof RelayAskError && error.code === 'forbidden');
  service.answer(id, { choice: 'Turn on again' });
  assert.deepEqual(seen.map((ask) => [ask.system, ask.choice, ask.pipeline?.rev]), [['pipeline_access', 'Turn on again', 3]]);
  const next = service.createPipelineCard({ conversationId: '', pipelineId: 'ppl_one', system: 'pipeline_access', question: 'Again', options: ['Turn on again', 'Show diff'], ref: { key: 'demo', rev: 4 } });
  assert.deepEqual(service.get(next).pipeline, { id: 'ppl_one', key: 'demo', rev: 4 });
  assert.equal(service.withdrawPipelineCard(next), true);
  // Another system keeps no ref and shows no pipeline.
  const other = service.createPipelineCard({ conversationId: LEAD, pipelineId: 'ppl_one', system: 'pipeline_maintainer', question: 'Allow?', ref: { key: 'demo', rev: 1 } });
  assert.equal(JSON.parse(db.prepare('SELECT creator_json FROM relay_asks WHERE id = ?').get(other).creator_json).ref, undefined);
  assert.equal(service.get(other).pipeline, undefined);
});

test('a pipeline card of no session is an Inbox card: listed, counted, answered and dismissed like any; a session-gone sweep leaves it', () => {
  const seen = [];
  const closed = [];
  const { service, asked, answered, pushed } = setup({ onSystemAnswer: (ask) => seen.push(ask), onSystemClosed: (ask) => closed.push(ask) });
  const id = service.createPipelineCard({ conversationId: null, runId: 'run_1', stepId: 'stp_1', system: 'pipeline_gate', question: 'Approve the board?', options: ['approve', 'redo'] });
  const card = service.get(id);
  assert.deepEqual({ session: card.session, conversationId: card.conversationId, system: card.system, status: card.status }, { session: { id: '', title: null, startedBy: 'owner' }, conversationId: '', system: 'pipeline_gate', status: 'pending' });
  assert.deepEqual(service.listHere().map((ask) => ask.id), [id]);
  assert.equal(service.pendingCount(), 1);
  // No session to tell; the push and the bots still see it, without a session.
  assert.equal(asked.length, 0);
  assert.equal(pushed.at(-1).conversationId, null);
  service.noteConversationGone(LEAD);
  assert.equal(service.get(id).status, 'pending');
  assert.deepEqual(closed, []);
  service.answer(id, { choice: 'approve' });
  assert.deepEqual(seen.map((ask) => [ask.id, ask.system, ask.choice]), [[id, 'pipeline_gate', 'approve']]);
  assert.deepEqual(answered.at(-1).notify, []);
  assert.throws(() => service.answer(id, { choice: 'redo' }), (error) => error instanceof RelayAskError && error.code === 'closed');
  const next = service.createPipelineCard({ runId: 'run_2', question: 'Step a failed', options: ['Retry a', 'Stop run'] });
  service.dismiss(next);
  assert.deepEqual(seen.map((ask) => [ask.id, ask.status]).at(-1), [next, 'dismissed']);
  const third = service.createPipelineCard({ runId: 'run_3', question: 'Paused' });
  assert.equal(service.withdrawPipelineCard(third), true);
  // A session named but gone is still refused: the run tries its next home.
  assert.throws(() => service.createPipelineCard({ conversationId: 'conv-fixture-gone', runId: 'run_4', question: 'Q' }), (error) => error instanceof RelayAskError && error.code === 'notFound');
});

test('onAnswered is called on an agent\'s ask answered or dismissed, never for the loop guard\'s card or a withdrawal; its failure is logged and the answer stands', () => {
  const seen = [];
  const { service } = setup({ onAnswered: (ask) => seen.push(ask) });
  const first = service.create({ conversationId: WORKER, createdBy: LEAD, ...QUESTION });
  service.answer(first.id, { choice: 'Postgres' });
  const second = service.create({ conversationId: WORKER, createdBy: LEAD, ...QUESTION });
  service.dismiss(second.id);
  const third = service.create({ conversationId: WORKER, createdBy: LEAD, ...QUESTION });
  service.withdraw(third.id, { byConversationId: LEAD });
  const card = service.createLoopGuardCard({ conversationId: LEAD, scheduleId: 'sch_1', ...LOOP_CARD });
  service.answer(card.id, { choice: 'Allow once' });
  assert.deepEqual(seen.map((ask) => [ask.id, ask.status, ask.choice || null]), [[first.id, 'answered', 'Postgres'], [second.id, 'dismissed', null]]);

  const { service: failing } = setup({ onAnswered: () => { throw new Error('archived'); } });
  const ask = failing.create({ conversationId: WORKER, createdBy: LEAD, ...QUESTION });
  failing.answer(ask.id, { choice: 'SQLite' });
  assert.equal(failing.get(ask.id).status, 'answered');
});

test('checkAnswer refuses an agent\'s answer before the card closes: blocked, with the refusal\'s code and where; the card stays open and onAnswered is not called', () => {
  const checked = [];
  const seen = [];
  let block = { code: 'PROJECT_ARCHIVED', message: 'This card is plan stub ps-0001 of project alpha, which is archived: unarchive the project to answer, or dismiss the card.', projectId: 'prj_a', sliceKey: 'ps-0001' };
  const { service, answered } = setup({ checkAnswer: (ask) => { checked.push(ask.id); return block; }, onAnswered: (ask) => seen.push(ask.id) });
  const ask = service.create({ conversationId: WORKER, createdBy: LEAD, ...QUESTION });
  assert.throws(() => service.answer(ask.id, { choice: 'Postgres' }), (error) => {
    assert.ok(error instanceof RelayAskError);
    assert.equal(error.code, 'blocked');
    assert.match(error.message, /archived: unarchive the project to answer, or dismiss the card/);
    assert.deepEqual(error.extra, { code: 'PROJECT_ARCHIVED', projectId: 'prj_a', sliceKey: 'ps-0001' });
    return true;
  });
  assert.equal(service.get(ask.id).status, 'pending', 'the card stays open');
  assert.deepEqual([seen, answered], [[], []], 'nothing written, nobody told');
  assert.deepEqual(checked, [ask.id]);
  // An answer that is no option is refused as before, the check not asked.
  assert.throws(() => service.answer(ask.id, { choice: 'Oracle' }), (error) => error.code === 'invalid');
  assert.deepEqual(checked, [ask.id]);
  // Once the check lets it through, the answer closes the card as usual.
  block = null;
  service.answer(ask.id, { choice: 'Postgres' });
  assert.equal(service.get(ask.id).status, 'answered');
  assert.deepEqual(seen, [ask.id]);
});

test('a dismissal is never checked: it closes the card and calls onAnswered while answers are refused', () => {
  const checked = [];
  const seen = [];
  const { service, answered } = setup({ checkAnswer: (ask) => { checked.push(ask.id); return { code: 'PROJECT_MOVING', message: 'moving: try again shortly.' }; }, onAnswered: (ask) => seen.push([ask.id, ask.status]) });
  const ask = service.create({ conversationId: WORKER, createdBy: LEAD, ...QUESTION });
  assert.throws(() => service.answer(ask.id, { choice: 'SQLite' }), (error) => error.code === 'blocked' && error.extra.code === 'PROJECT_MOVING');
  service.dismiss(ask.id);
  assert.equal(service.get(ask.id).status, 'dismissed');
  assert.deepEqual(seen, [[ask.id, 'dismissed']]);
  assert.equal(answered.length, 1, 'the askers hear of the dismissal');
  assert.deepEqual(checked, [ask.id], 'checked for the answer only');
});

test('the loop guard\'s card is never checked; a check that throws is logged and lets the answer through', () => {
  const checked = [];
  const { service } = setup({ checkAnswer: (ask) => { checked.push(ask.id); return { code: 'PROJECT_ARCHIVED', message: 'no' }; } });
  const card = service.createLoopGuardCard({ conversationId: LEAD, scheduleId: 'sch_1', ...LOOP_CARD });
  service.answer(card.id, { choice: 'Allow once' });
  assert.equal(service.get(card.id).status, 'answered');
  assert.deepEqual(checked, []);

  const { service: broken } = setup({ checkAnswer: () => { throw new Error('db gone'); } });
  const ask = broken.create({ conversationId: WORKER, createdBy: LEAD, ...QUESTION });
  broken.answer(ask.id, { choice: 'SQLite' });
  assert.equal(broken.get(ask.id).status, 'answered');
});

test('a paired relay\'s creator is never read as the system marker', () => {
  const seen = [];
  const { service } = setup({ onSystemAnswer: (ask) => seen.push(ask) });
  const ask = service.create({
    conversationId: LEAD,
    creator: { relayId: 'instance-lab', relayName: 'lab', system: 'loop_guard', scheduleId: 'sch_x' },
    question: 'Ship?',
    options: ['Yes', 'No'],
  });
  assert.equal(ask.system, undefined);
  assert.equal(service.pendingLoopGuardCard(LEAD), null);
  assert.equal(service.withdrawLoopGuardCards(LEAD), 0);
  service.answer(ask.id, { choice: 'Yes' });
  assert.deepEqual(seen, []);
  assert.equal(service.withdraw(service.create({ conversationId: LEAD, creator: { relayId: 'instance-lab' }, question: 'Again?' }).id, { byRelayId: 'instance-lab' }).status, 'withdrawn');
});

test('an archive keeps the session\'s asks and the mirrors it asked; only the loop guard\'s card goes', () => {
  const { db, service } = setup();
  const ask = service.create({ conversationId: WORKER, createdBy: LEAD, question: 'Kept?' });
  const guard = service.createLoopGuardCard({ conversationId: WORKER, scheduleId: 'sch_fixture', question: 'Run it?', options: ['Run', 'Drop'] });
  const mirror = service.addMirror({ relayId: 'instance-lab', createdBy: WORKER, remote: { id: 'ask_remote01', question: 'There?', session: { id: 'conv-far' } } });
  db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(WORKER);
  assert.deepEqual(service.noteConversationArchived(WORKER), { kept: 1, withdrawn: 1 });
  assert.equal(service.get(ask.id).status, 'pending');
  assert.equal(service.get(ask.id).session.archived, true);
  assert.equal(service.get(guard.id).status, 'withdrawn');
  assert.equal(service.getMirror('instance-lab', mirror.id).status, 'pending');
  assert.equal(service.pendingCountIn(WORKER), 1);
  assert.equal(service.pendingCount(), 0, 'the badge leaves the archived session out');
});

test('an archive that withdraws the cards ends them as a delete does, mirrors included', () => {
  const { db, service } = setup();
  const ask = service.create({ conversationId: WORKER, createdBy: LEAD, question: 'Gone?' });
  const mirror = service.addMirror({ relayId: 'instance-lab', createdBy: WORKER, remote: { id: 'ask_remote02', question: 'There?', session: { id: 'conv-far' } } });
  db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(WORKER);
  assert.deepEqual(service.noteConversationArchived(WORKER, { withdraw: true }), { kept: 0, withdrawn: 1 });
  assert.equal(service.get(ask.id).status, 'cancelled');
  assert.equal(service.getMirror('instance-lab', mirror.id).status, 'cancelled');
});

test('the Inbox leaves archived sessions\' asks out unless asked; then pending, cancelled and lately closed ones, marked archived', () => {
  const { db, service } = setup();
  seed(db, 'conv-fixture-gone', 'Deleted one');
  const live = service.create({ conversationId: LEAD, createdBy: LEAD, question: 'Live?' });
  const kept = service.create({ conversationId: WORKER, createdBy: LEAD, question: 'Kept?' });
  const cancelled = service.create({ conversationId: WORKER, createdBy: LEAD, question: 'Cancelled?' });
  const deleted = service.create({ conversationId: 'conv-fixture-gone', createdBy: LEAD, question: 'Deleted?' });
  db.prepare(`UPDATE relay_asks SET status = 'cancelled' WHERE id IN (?, ?)`).run(cancelled.id, deleted.id);
  db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(WORKER);
  db.prepare(`UPDATE conversations SET archived = 1, status = 'deleted' WHERE id = ?`).run('conv-fixture-gone');
  assert.deepEqual(service.listHere().map((ask) => ask.id), [live.id]);
  assert.equal(service.listHere()[0].session.archived, undefined);
  const all = service.listHere({ archived: true });
  assert.deepEqual(all.map((ask) => ask.id).sort(), [live.id, kept.id, cancelled.id].sort(), 'never a deleted session\'s');
  assert.deepEqual(all.filter((ask) => ask.session.archived).map((ask) => ask.status).sort(), ['cancelled', 'pending']);
});

test('the weekly prune never removes a pending ask of an archived session, only closed rows older than a week', () => {
  const { db, service, advance } = setup();
  const kept = service.create({ conversationId: WORKER, createdBy: LEAD, question: 'Still open?' });
  const closed = service.create({ conversationId: WORKER, createdBy: LEAD, question: 'Closed long ago?' });
  service.dismiss(closed.id);
  db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(WORKER);
  service.noteConversationArchived(WORKER);
  advance(RELAY_ASK_LIMITS.closedKeepMs + 2 * 60 * 60_000);
  // A new ask runs the prune (at most hourly).
  service.create({ conversationId: LEAD, createdBy: LEAD, question: 'Prune now?' });
  assert.equal(db.prepare(`SELECT status FROM relay_asks WHERE id = ?`).get(kept.id)?.status, 'pending');
  assert.equal(db.prepare(`SELECT id FROM relay_asks WHERE id = ?`).get(closed.id), undefined, 'the closed one went');
  assert.deepEqual(service.listHere({ archived: true }).filter((ask) => ask.session.archived).map((ask) => ask.id), [kept.id]);
});

test('an archived session\'s kept ask is answered as any: closed, the session and the asker named to the event service', () => {
  const { db, service, answered } = setup();
  const ask = service.create({ conversationId: WORKER, createdBy: LEAD, question: 'Ship?', options: ['Yes', 'No'] });
  db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(WORKER);
  service.noteConversationArchived(WORKER);
  assert.equal(service.answer(ask.id, { choice: 'Yes' }).status, 'answered');
  // The event service tells only the live ones among them (relay-event-service noteQuestionAnswered).
  assert.deepEqual(answered.at(-1).notify, [WORKER, LEAD]);
});

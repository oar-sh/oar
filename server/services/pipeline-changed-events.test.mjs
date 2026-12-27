import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import {
  RELAY_EVENT_PIPELINE_CHANGED_TYPE,
  RELAY_EVENT_DEFAULT_TYPES,
  RELAY_EVENT_PIPELINE_STEP_CHANGED_TYPE,
  RELAY_EVENT_SUBSCRIBABLE_TYPES,
  formatRelayEventLine,
  isPipelineLevelOnly,
  needsNoSessions,
} from '../../shared/relay-events.mjs';
import { RelayEventError, createRelayEventService } from './relay-event-service.mjs';
import { PIPELINE_CHANGED_DETAIL_FIELDS, cleanPipelineDetail, createPipelineEventHooks } from './pipeline-changed-events.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';

// pipeline_changed and pipeline_step_changed: a pipeline's run and step
// edges as events for the watchers of that pipeline on this relay.

const RUN = RELAY_EVENT_PIPELINE_CHANGED_TYPE;
const STEP = RELAY_EVENT_PIPELINE_STEP_CHANGED_TYPE;
const WATCHER = 'conv-fixture-watcher';
const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const SOLO = ['---', 'pipeline: solo', 'version: 1', 'segments:', '  a:', '    type: agent', '---', ''].join('\n');
const OTHER = ['---', 'pipeline: other', 'version: 1', 'segments:', '  a:', '    type: agent', '---', ''].join('\n');

function relay() {
  const db = new Database(':memory:');
  applySchema(db);
  const at = new Date(Date.now() - 60_000).toISOString();
  db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run(WATCHER, WATCHER, at, at);
  const service = createRelayEventService({ db, stmts: { ...createSessionRepository(db), ...createMessageRepository(db) }, relayName: () => 'relay-test',
    setTimer: () => null, clearTimer: () => {}, logger: QUIET });
  service.start();
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-fixture', relayEvents: service, logger: QUIET });
  const started = [];
  parts.engine().registerHandler('agent', { start(ctx) { started.push(ctx); }, onEvent() {}, cancel() {} });
  return { db, service, parts, started };
}

let serial = 0;
function watch(db, pipelineId, types) {
  const id = `sub-fixture-${serial += 1}`;
  db.prepare(`INSERT INTO relay_event_subscriptions
    (id, watcher_conversation_id, relay_id, scope, session_ids_json, events_json, once, match, stalled_minutes, heartbeat_minutes, created_at, pipeline_id)
    VALUES (?, ?, 'self', 'sessions', '[]', ?, 0, NULL, 30, NULL, ?, ?)`).run(id, WATCHER, JSON.stringify(types), new Date().toISOString(), pipelineId);
  return id;
}
// One event row goes to a watcher for all its subscriptions that want it (payload subscriptionIds).
const told = (db, subscriptionId) => db.prepare('SELECT type, payload_json FROM relay_events ORDER BY id').all()
  .map((row) => ({ type: row.type, payload: JSON.parse(row.payload_json) }))
  .filter((row) => (row.payload.subscriptionIds || []).includes(subscriptionId))
  .map((row) => ({ type: row.type, ...row.payload.detail }));

test('the pipeline types are named only: subscribable with the relay_tool field, never the default, no sessions', () => {
  assert.ok(RELAY_EVENT_SUBSCRIBABLE_TYPES.includes(RUN) && RELAY_EVENT_SUBSCRIBABLE_TYPES.includes(STEP));
  assert.ok(!RELAY_EVENT_DEFAULT_TYPES.includes(RUN) && !RELAY_EVENT_DEFAULT_TYPES.includes(STEP));
  assert.equal(isPipelineLevelOnly([RUN, STEP]), true);
  assert.equal(isPipelineLevelOnly([RUN, 'turn_end']), false);
  assert.equal(needsNoSessions([STEP]), true);
  const { service } = relay();
  assert.throws(() => service.subscribe({ watcherConversationId: WATCHER, events: [RUN] }), (error) => error instanceof RelayEventError && error.code === 'invalid');
});

test('the subscribe check: pipeline goes with the pipeline types alone, on its own relay, resolved by id or key', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const error = (code, message) => Object.assign(new Error(message), { code });
  const hooks = createPipelineEventHooks({ db, error });
  const code = (expected) => (err) => err.code === expected;
  assert.equal(hooks.check({ named: ['turn_end'] }), null, 'no pipeline, no pipeline type: not a pipeline subscription');
  assert.throws(() => hooks.check({ named: [RUN] }), code('invalid'));
  assert.throws(() => hooks.check({ pipeline: 'solo', named: [RUN] }), code('unavailable'), 'nothing resolves before usePipelines');
  const api = hooks.api({ isAvailable: () => true, localWatchRows: () => [], wants: () => true, buildEvent: () => ({}), enqueueForRows: () => 0, endSubscription: () => false, broadcast() {}, log() {} });
  api.usePipelines({ resolve: (ref) => (ref === 'solo' || ref === 'ppl_solo' ? { id: 'ppl_solo' } : null) });
  assert.throws(() => hooks.check({ pipeline: 'solo', named: [RUN, 'turn_end'] }), code('invalid'));
  assert.throws(() => hooks.check({ pipeline: 'solo', named: [RUN], ids: ['conv-x'] }), code('invalid'));
  assert.throws(() => hooks.check({ pipeline: 'solo', named: [RUN], all: true }), code('invalid'));
  assert.throws(() => hooks.check({ pipeline: 'solo', named: [RUN], heartbeatMinutes: 30 }), code('invalid'));
  assert.throws(() => hooks.check({ pipeline: 'solo', named: [RUN], local: false }), code('invalid'), 'a paired relay cannot watch a pipeline here');
  assert.throws(() => hooks.check({ pipeline: 'nope', named: [RUN] }), code('notFound'));
  assert.equal(hooks.check({ pipeline: 'solo', named: [RUN, STEP] }), 'ppl_solo');
  assert.equal(hooks.check({ pipeline: 'ppl_solo', named: [STEP] }), 'ppl_solo');
  assert.deepEqual(hooks.shape({ pipeline_id: 'ppl_solo' }), { pipeline: 'ppl_solo' });
  assert.deepEqual(hooks.shape({ pipeline_id: null }), {});
});

test('a detail keeps its fields only: ids, keys, states and the actor class, nothing else', () => {
  assert.deepEqual(Object.keys(PIPELINE_CHANGED_DETAIL_FIELDS).sort(), ['actor', 'caseId', 'caseState', 'change', 'from', 'itemKey', 'parentRun', 'pipelineId', 'pipelineKey', 'rootRunId', 'runId', 'runSeq', 'segment', 'stepId', 'to'].sort());
  assert.deepEqual(cleanPipelineDetail({ pipelineId: ' ppl_1 ', runSeq: 2, runId: 'run_1', prompt: 'secret', result: { a: 1 }, from: '', segment: 'x'.repeat(300) }), {
    pipelineId: 'ppl_1', runId: 'run_1', runSeq: 2, segment: 'x'.repeat(200),
  });
});

test('a run\'s edges go to pipeline_changed watchers, its steps\' edges to pipeline_step_changed watchers only', async () => {
  const { db, parts, started } = relay();
  const solo = parts.service().create(OWNER, { text: SOLO, state: 'active' });
  const other = parts.service().create(OWNER, { text: OTHER, state: 'active' });
  const runOnly = watch(db, solo.pipelineId, [RUN]);
  const both = watch(db, solo.pipelineId, [RUN, STEP]);
  const elsewhere = watch(db, other.pipelineId, [RUN, STEP]);
  const answer = parts.engine().trigger({ pipeline: 'solo', source: MANUAL, inputs: {} });
  await parts.engine().idle();
  started.at(-1).complete({});
  await parts.engine().idle();

  const runEdges = told(db, runOnly);
  assert.ok(runEdges.length >= 2);
  assert.ok(runEdges.every((event) => event.type === RUN && !event.change.startsWith('step_')));
  assert.deepEqual(runEdges.at(-1), {
    type: RUN, pipelineId: solo.pipelineId, pipelineKey: 'solo', runId: answer.runId, runSeq: 1, rootRunId: answer.runId, change: 'run_ended', from: 'running', to: 'succeeded',
  });
  const all = told(db, both);
  assert.ok(all.some((event) => event.type === STEP && event.change === 'step_started' && event.segment === 'a' && event.stepId));
  assert.deepEqual(all.filter((event) => event.type === RUN), runEdges);
  assert.deepEqual(told(db, elsewhere), []);

  const line = formatRelayEventLine({ type: RUN, detail: runEdges.at(-1), at: new Date().toISOString() });
  assert.match(line, /pipeline_changed: pipeline "solo" \(ppl_[^)]+\) run #1 \(run_[^)]+\): run_ended \(running → succeeded\)/);
  parts.close();
});

test('deleting a pipeline tells its watchers last and ends their subscriptions', async () => {
  const { db, parts } = relay();
  const solo = parts.service().create(OWNER, { text: SOLO, state: 'active' });
  const sub = watch(db, solo.pipelineId, [RUN]);
  const stepOnly = watch(db, solo.pipelineId, [STEP]);
  parts.service().remove(OWNER, 'solo');
  await parts.engine().idle();
  assert.deepEqual(told(db, sub).at(-1), { type: RUN, pipelineId: solo.pipelineId, pipelineKey: 'solo', change: 'deleted' });
  const ends = db.prepare('SELECT id, end_reason FROM relay_event_subscriptions WHERE id IN (?, ?) ORDER BY id').all(sub, stepOnly);
  assert.deepEqual(ends.map((row) => row.end_reason), ['pipeline-deleted', 'pipeline-deleted']);
  const line = formatRelayEventLine({ type: RUN, detail: told(db, sub).at(-1), at: new Date().toISOString() });
  assert.match(line, /pipeline "solo" .*deleted; this subscription has ended/);
  parts.close();
});

test('the bus hears a watched step\'s session through relay-event-service\'s hooks', async () => {
  const { service, parts } = relay();
  const heard = [];
  service.usePipelineBus({ bus: { emit: (event) => heard.push(event) }, watches: (id) => id === 'conv-step' });
  service.noteAbsorbed({ conversationId: 'conv-step', queueMessageId: 'q-steer' });
  service.noteTurnEnd({ conversationId: 'conv-step', queueMessageId: 'q-host', replyText: 'ok', status: 'done' });
  service.noteTurnEnd({ conversationId: 'conv-other', queueMessageId: 'q-x', replyText: 'no', status: 'done' });
  service.noteSessionMoved('conv-step', 'conv-next');
  assert.deepEqual(heard.map((event) => [event.kind, event.conversationId, event.queueMessageIds || event.to]), [
    ['turn_end', 'conv-step', ['q-host', 'q-steer']],
    ['session_moved', 'conv-step', 'conv-next'],
  ]);
  parts.close();
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineService } from './pipeline-service.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { createPipelineEngine } from './pipeline-engine.mjs';
import { createPipelineExecutors, stepSessionNote } from './pipeline-executors.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { createPipelineTool } from './pipeline-tool.mjs';
import { RemoteRelayError } from './remote-relay-client.mjs';
import { failure } from './remote-relay-replies.mjs';
import { asPeer, agentPrincipal, withPrincipal } from './relay-principal-test-harness.mjs';
import { REMOTE_RELAY_ERROR_CODES as CODES, validateRemoteRelayToolInput } from '../../shared/remote-relay-contract.mjs';

// PIPE-RUN-STEP-MODEL-OVERRIDE: control_run set_segment puts a model or an
// effort on one segment of a run; the segment's next step start takes it.
// Which of the step's value and the session's own setting wins in a reused
// session is pinned here too (queuePrompt).

const OWNER = { kind: 'person' };
const AGENT = { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-owner' };
const QUIET = { warn() {}, log() {} };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const header = (key, ...body) => ['---', `pipeline: ${key}`, 'version: 1', ...body, '---', ''].join('\n');

const CHAIN = (executor) => header('chain',
  `executor: ${executor}`,
  'segments:',
  '  a:',
  '    type: agent',
  '    outputs: [{ name: x, type: text }]',
  '  b:',
  '    type: agent',
  '    inputs: { x: a.x }',
);

const PICKED = (executor) => header('picked',
  'inputs:',
  '  - { name: model, type: text }',
  `executor: ${executor}`,
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { model: inputs.model }',
);

/** The engine and the executors over a create_session that makes the row a bootstrap would. */
function setup(text) {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse('2026-12-18T08:00:00.000Z');
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({ db, selfRelayId: 'relay-a', now: () => clock, randomId, logger: QUIET });
  pipelines.create(OWNER, { text, state: 'active' });
  const timers = { setTimeout: () => ({}), clearTimeout() {}, setInterval: () => null, clearInterval() {} };
  const engine = createPipelineEngine({
    db,
    pipelines,
    selfRelayId: 'relay-a',
    bus: createPipelineEventBus({ now: () => clock, logger: QUIET }),
    cards: { raise: () => 'ask_1', withdraw() {}, status: () => ({ status: 'pending' }) },
    emit() {},
    onChange() {},
    liveConversationId: (id) => id,
    sessionActivity: () => null,
    now: () => clock,
    randomId,
    timers,
    logger: QUIET,
  });
  const created = [];
  const archived = [];
  const insertConv = db.prepare(`INSERT INTO conversations (id, title, auto_compact_window, created_at, updated_at, origin_json) VALUES (?, ?, ?, ?, ?, '{"local":true,"conversationId":"pipelines"}')`);
  const ports = {
    actions: {
      async create_session(ctx, args) {
        const id = `conv-${created.length + 1}`;
        created.push({ ctx, args, id });
        const at = new Date(clock).toISOString();
        insertConv.run(id, args.title, ctx.autoCompactWindow || null, at, at);
        return { session: id, provider: args.provider || 'claude', model: args.model || 'opus' };
      },
    },
    relays: async () => [],
    async resolveTarget(name) {
      return name === 'this' || name === 'relay-a' ? { relay: { name: 'relay-a', relayId: 'relay-a', local: true } } : { failure: { status: 404, body: { ok: false, code: 'REMOTE_RELAY_UNKNOWN', error: `no relay ${name}` } } };
    },
    refuseLocalCreate: () => null,
    adjustLocalCreates() {},
    async call(ctx, method, path) {
      const id = decodeURIComponent(path.split('/')[3] || '');
      if (method === 'GET' && path.startsWith('/api/context/')) return { autoCompactWindow: db.prepare('SELECT auto_compact_window FROM conversations WHERE id = ?').get(id)?.auto_compact_window ?? null };
      if (method === 'POST' && path.endsWith('/archive')) {
        archived.push(id);
        return { ok: true };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
  const messages = [];
  const queued = [];
  const stmts = {
    getRuntimeSessionByConversation: { get: () => null },
    // The model of the session's last message, as the real statement reads it.
    getLatestConversationModel: { get: (id) => ({ model: [...messages].reverse().find((message) => message.conv === id)?.model ?? null }) },
    insertMsg: { run: (id, conv, role, body, model) => messages.push({ id, conv, body, model }) },
    setMessageKind: { run() {} },
    updateConvTime: { run() {} },
    insertQ: { run: (...args) => queued.push({ conv: args[1], model: args[4], effort: args[6] }), source: 'INSERT INTO queue' },
  };
  const executors = createPipelineExecutors({
    db, engine, selfRelayId: () => 'relay-a', selfName: () => 'home-a', calls: () => ports, stmts,
    wake() {}, now: () => clock, timers, logger: QUIET,
  });
  executors.register();
  engine.registerHandler('agent', {
    start: (ctx) => executors.start(ctx, { text: `work on ${ctx.step.segment}` }),
    onEvent: (ctx, event) => executors.onEvent(ctx, event),
  });
  const h = { db, engine, executors, created, archived, messages, queued };
  h.settle = async () => {
    for (let round = 0; round < 5; round += 1) {
      await engine.idle();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  h.trigger = async (pipeline, inputs = {}) => {
    const { runId } = engine.trigger({ pipeline, source: MANUAL, inputs });
    await h.settle();
    return runId;
  };
  h.steps = (runId) => engine.readRun(runId).steps;
  h.step = (runId, segment) => [...h.steps(runId)].reverse().find((step) => step.segment === segment);
  h.result = async (runId, segment, outputs = {}, status = 'ok') => {
    const step = h.step(runId, segment);
    engine.submitStepResult({ run: runId, step: step.id, outputs, status, ...(status === 'failed' ? { note: 'no' } : {}), caller: { relayId: 'relay-a', conversationId: step.conversationId } });
    await h.settle();
  };
  // What update_session writes on the session's row (conversation-preferences-service).
  h.updateSession = (id, model, effort) => db.prepare('UPDATE conversations SET preferred_model = ?, preferred_reasoning_effort = ? WHERE id = ?').run(model, effort, id);
  h.counters = (runId) => JSON.parse(db.prepare('SELECT counters_json FROM pipeline_runs WHERE id = ?').get(runId).counters_json || '{}');
  h.rows = () => db.prepare('SELECT * FROM pipeline_sessions ORDER BY created_at, rowid').all();
  return h;
}

// ─── A reused session: the step's value and the session's own setting ─────────

test('scope run: a step that names a model and an effort sends them with each prompt; update_session on the shared session does not change them', async () => {
  const h = setup(CHAIN('{ provider: claude, model: opus, effort: high, scope: run }'));
  const runId = await h.trigger('chain');
  const conv = h.step(runId, 'a').conversationId;
  h.updateSession(conv, 'sonnet', 'low');
  await h.result(runId, 'a', { x: '1' });
  assert.equal(h.step(runId, 'b').conversationId, conv, 'b runs in a\'s session');
  assert.deepEqual(h.queued.map(({ model, effort }) => [model, effort]), [['opus', 'high'], ['opus', 'high']]);
});

test('scope run: a step that names neither sends the session\'s own setting, update_session\'s model and effort', async () => {
  const h = setup(CHAIN('{ provider: claude, scope: run }'));
  const runId = await h.trigger('chain');
  const conv = h.step(runId, 'a').conversationId;
  h.updateSession(conv, 'sonnet', 'low');
  await h.result(runId, 'a', { x: '1' });
  assert.equal(h.step(runId, 'b').conversationId, conv);
  assert.deepEqual(h.queued.map(({ model, effort }) => [model, effort]), [[null, null], ['sonnet', 'low']]);
});

// ─── set_segment ──────────────────────────────────────────────────────────────

test('set_segment after a failed step: the step sent back starts on the new model; the earlier attempt keeps its own; the change is logged with its actor', async () => {
  const h = setup(CHAIN('{ provider: claude, model: opus }'));
  const runId = await h.trigger('chain');
  const a1 = h.step(runId, 'a');
  await h.result(runId, 'a', { x: '1' });
  const b1 = h.step(runId, 'b');
  await h.result(runId, 'b', {}, 'failed');
  const answer = h.executors.setSegment(runId, { segment: 'a', model: 'claude-sonnet-5', actor: AGENT });
  assert.equal(answer.appliesFrom, 'next start');
  assert.deepEqual(answer.override, { model: 'claude-sonnet-5' });
  assert.deepEqual(answer.running, [], 'no step of a runs');
  h.engine.controlRun(runId, { action: 'send_back', step: b1.id, segment: 'a', actor: OWNER });
  await h.settle();
  const a2 = h.step(runId, 'a');
  assert.notEqual(a2.id, a1.id);
  assert.deepEqual(h.created.map((made) => made.args.model), ['opus', 'opus', 'claude-sonnet-5']);
  assert.equal(a2.executor.model, 'claude-sonnet-5');
  assert.equal(a2.executor.modelFrom, 'override');
  const earlier = h.steps(runId).find((step) => step.id === a1.id);
  assert.equal(earlier.executor.model, 'opus', 'the earlier attempt keeps the model it ran with');
  assert.equal(earlier.executor.modelFrom, 'step');
  const { overrides, overrideLog } = h.counters(runId);
  assert.deepEqual(Object.keys(overrides), ['a']);
  assert.equal(overrides.a.model, 'claude-sonnet-5');
  assert.deepEqual(overrides.a.by, AGENT);
  assert.equal(overrideLog.length, 1);
  assert.deepEqual({ ...overrideLog[0], at: undefined }, { segment: 'a', model: 'claude-sonnet-5', effort: null, previous: null, by: AGENT, at: undefined });
});

test('set_segment on a running step: it keeps its model; retry_step starts on the new one', async () => {
  const h = setup(PICKED('{ provider: claude, model: "{{ inputs.model }}", effort: high }'));
  const runId = await h.trigger('picked', { model: 'claude-opus-5' });
  const a1 = h.step(runId, 'a');
  const answer = h.executors.setSegment(runId, { segment: 'a', model: 'claude-sonnet-5', actor: OWNER });
  assert.deepEqual(answer.running, [a1.id], 'the running step is named');
  assert.equal(h.step(runId, 'a').executor.model, 'claude-opus-5');
  await h.result(runId, 'a', {}, 'failed');
  h.engine.controlRun(runId, { action: 'retry_step', actor: OWNER });
  await h.settle();
  assert.deepEqual(h.created.map((made) => [made.args.model, made.args.effort]), [['claude-opus-5', 'high'], ['claude-sonnet-5', 'high']], 'the effort stays the file\'s');
});

test('set_segment: an effort alone keeps the filled model; delete goes back to the file; every change is logged with the one before', async () => {
  const h = setup(PICKED('{ provider: claude, model: "{{ inputs.model }}", effort: high }'));
  const runId = await h.trigger('picked', { model: 'claude-opus-5' });
  const retry = async () => {
    await h.result(runId, 'a', {}, 'failed');
    h.engine.controlRun(runId, { action: 'retry_step', actor: OWNER });
    await h.settle();
  };
  h.executors.setSegment(runId, { segment: 'a', effort: 'low', actor: OWNER });
  await retry();
  assert.deepEqual([h.created[1].args.model, h.created[1].args.effort], ['claude-opus-5', 'low']);
  assert.equal(h.step(runId, 'a').executor.modelFrom, 'step', 'the model is the step\'s own');
  const gone = h.executors.setSegment(runId, { segment: 'a', delete: true, actor: OWNER });
  assert.equal(gone.override, null);
  await retry();
  assert.deepEqual([h.created[2].args.model, h.created[2].args.effort], ['claude-opus-5', 'high']);
  const { overrides, overrideLog } = h.counters(runId);
  assert.deepEqual(overrides, {});
  assert.deepEqual(overrideLog.map(({ segment, model, effort, previous }) => [segment, model, effort, previous]), [
    ['a', null, 'low', null],
    ['a', null, null, { effort: 'low' }],
  ]);
});

test('set_segment on a fan-out\'s item segment: an item that starts after it takes the new model, one already running keeps its own', async () => {
  const h = setup(header('fan',
    'executor: { provider: claude, model: opus }',
    'run: { max_steps: 8, parallel: 4 }',
    'inputs:',
    '  - { name: refs, type: list, items: { type: text } }',
    'segments:',
    '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 1 }',
    '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }] }',
    '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
  ));
  const runId = await h.trigger('fan', { refs: ['r-one', 'r-two'] });
  assert.throws(() => h.executors.setSegment(runId, { segment: 'split', model: 'x', actor: OWNER }), /split is a fanout: set the model on its item segment \(sheet\)/);
  const runningSheet = () => h.steps(runId).find((step) => step.segment === 'sheet' && step.state === 'running');
  const first = runningSheet();
  assert.deepEqual(h.executors.setSegment(runId, { segment: 'sheet', model: 'claude-sonnet-5', actor: OWNER }).running, [first.id]);
  h.engine.submitStepResult({ run: runId, step: first.id, outputs: { out: '1' }, status: 'ok', caller: { relayId: 'relay-a', conversationId: first.conversationId } });
  await h.settle();
  const second = runningSheet();
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.itemKey, first.itemKey);
  assert.deepEqual(h.created.map((made) => made.args.model), ['opus', 'claude-sonnet-5']);
  assert.equal(h.steps(runId).find((step) => step.id === first.id).executor.model, 'opus');
});

test('set_segment on scope run: the new model gets a new session and the shared one is retired', async () => {
  const h = setup(CHAIN('{ provider: claude, model: opus, scope: run }'));
  const runId = await h.trigger('chain');
  const conv = h.step(runId, 'a').conversationId;
  h.executors.setSegment(runId, { segment: 'b', model: 'claude-sonnet-5', actor: OWNER });
  await h.result(runId, 'a', { x: '1' });
  const b = h.step(runId, 'b');
  assert.notEqual(b.conversationId, conv, 'another model, another session');
  assert.deepEqual(h.created.map((made) => made.args.model), ['opus', 'claude-sonnet-5']);
  assert.equal(h.queued.at(-1).model, 'claude-sonnet-5');
  assert.notEqual(h.rows().find((row) => row.conversation_id === conv).retired_at, null, 'the old row is retired');
});

test('set_segment refusals: an ended run, an unknown segment, a value with a placeholder, a permanent or spawned executor; nothing is stored', async () => {
  const h = setup(header('kinds',
    'executor: { provider: claude, model: opus }',
    'segments:',
    '  a: { type: agent, outputs: [{ name: x, type: text }] }',
    '  perm: { type: agent, inputs: { x: a.x }, executor: { kind: permanent, session: conv-keep } }',
    '  spawn: { type: agent, inputs: { x: a.x }, executor: { kind: spawned } }',
    '  gate: { type: wait_control, control: go, wait_for: on }',
  ).replace('segments:', 'controls:\n  go: { type: switch, title: Go, default: off }\nsegments:'));
  const runId = await h.trigger('kinds');
  const refused = (input, code, message) => assert.throws(() => h.executors.setSegment(runId, { actor: OWNER, ...input }), (error) => {
    assert.equal(error.code, code, error.message);
    assert.match(error.message, message);
    return true;
  });
  refused({ segment: 'nope', model: 'x' }, 'PIPELINE_RUN_INVALID', /no segment nope/);
  refused({ segment: 'gate', model: 'x' }, 'PIPELINE_RUN_INVALID', /wait_control.*no executor/);
  refused({ segment: 'perm', model: 'x' }, 'PIPELINE_RUN_INVALID', /permanent/);
  refused({ segment: 'spawn', model: 'x' }, 'PIPELINE_RUN_INVALID', /spawned/);
  refused({ segment: 'a', model: '{{ inputs.m }}' }, 'PIPELINE_RUN_INVALID', /placeholder/);
  refused({ segment: 'a' }, 'PIPELINE_RUN_INVALID', /model, an effort or delete/);
  refused({ segment: 'a', model: 'x', delete: true }, 'PIPELINE_RUN_INVALID', /delete takes no model/);
  refused({ segment: 'a', model: 'x'.repeat(201) }, 'PIPELINE_RUN_INVALID', /at most 200/);
  assert.deepEqual(h.counters(runId).overrides, undefined);
  h.engine.controlRun(runId, { action: 'cancel', actor: OWNER });
  await h.settle();
  refused({ segment: 'a', model: 'x' }, 'PIPELINE_RUN_STATE', /cancelled/);
});

// ─── update_session on a step's session: the note ─────────────────────────────

test('update_session on a step\'s session: a note says later steps keep the step\'s pick; none when the step names none or it is no step\'s session', async () => {
  const h = setup(CHAIN('{ provider: claude, model: opus }'));
  const runId = await h.trigger('chain');
  const a = h.step(runId, 'a');
  const ref = (stepId, extra = {}) => ({ pipeline_ref_json: JSON.stringify({ pipelineId: 'p', pipelineKey: 'chain', runId, seq: 1, stepId, segment: 'a', ...extra }) });
  assert.equal(stepSessionNote(h.db, ref(a.id)),
    'This session works for step a of pipeline chain run 1, which names model opus (the file). Your change holds for this session only; later a steps start on model opus unless control_run set_segment changes it.');
  assert.equal(stepSessionNote(h.db, {}), '');
  assert.equal(stepSessionNote(h.db, { pipeline_ref_json: 'not json' }), '');
  assert.match(stepSessionNote(h.db, ref(a.id, { runId: 'run_elsewhere' })), /on another relay: the pipeline on its home relay picks the model of its later steps \(control_run set_segment there\)/);
  const bare = setup(CHAIN('{ provider: claude }'));
  const other = await bare.trigger('chain');
  assert.equal(stepSessionNote(bare.db, { pipeline_ref_json: JSON.stringify({ runId: other, stepId: bare.step(other, 'a').id, segment: 'a', pipelineKey: 'chain', seq: 1 }) }), '');
});

// ─── Through relay_tool: the grant, the maintainer, read_run, a paired relay ──

const TOOL_CHAIN = CHAIN('{ provider: claude, model: opus }');

/** One relay's pipeline parts and relay_tool, its owner's cards answered with `state.answer` (pipeline-tool.test's relay, trimmed). */
function toolRelay({ relayId, name, conversations = ['conv-a', 'conv-b'] }) {
  const db = new Database(':memory:');
  applySchema(db);
  const stamp = '2026-12-01T10:00:00.000Z';
  for (const id of conversations) db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, id, stamp, stamp);
  const state = { answer: { approved: true, scope: 'session' } };
  const cards = [];
  const parts = createPipelineParts({ db, selfRelayId: () => relayId, emit: () => {}, requestApproval: async (request) => { cards.push(request); return state.answer; }, logger: QUIET });
  parts.engine().registerHandler('agent', { start() {}, onEvent() {}, cancel() {} });
  const paired = new Map();
  const client = { request: async () => { throw new Error('no client'); } };
  const tool = createPipelineTool({
    parts,
    agentRights: () => ({ ensureRight: async () => ({ allowed: true, asked: true, scope: 'once' }) }),
    getCallerContext: async (conversationId) => ({ conversationId, hops: 0 }),
    consumeRateLimit: () => null,
    auditWrite() {},
    localTarget: async () => ({ name }),
    registry: {
      get: (id) => [...paired.values()].find((entry) => entry.id === id) || null,
      resolve: async (query) => (paired.get(String(query).toLowerCase()) ? { relay: paired.get(String(query).toLowerCase()) } : null),
      list: async () => [...paired.values()],
    },
    client,
    relayAccess: () => ({ open: true }),
    buildOrigin: async (ctx) => ({ conversationId: ctx.conversationId, relayName: name }),
    mapRemoteError: (error, relay) => failure(502, error.code, error.message, { relay: relay.name }),
    logger: QUIET,
  });
  const call = (conversationId, action, input = {}) => {
    const checked = validateRemoteRelayToolInput({ action, ...input });
    assert.ok(checked.ok, JSON.stringify(checked));
    return tool.run({ conversationId, action, args: checked.args, req: withPrincipal({ body: {}, headers: {} }, agentPrincipal(conversationId)) });
  };
  const counters = (runId) => JSON.parse(db.prepare('SELECT counters_json FROM pipeline_runs WHERE id = ?').get(runId).counters_json || '{}');
  return { relayId, name, db, parts, tool, state, cards, paired, client, call, counters, done: () => { parts.close(); db.close(); } };
}

test('relay_tool set_segment: a session with no grant gets the owner\'s card and, refused, changes nothing; the run grant covers it; read_run names each step\'s model and the run\'s overrides', async () => {
  const relay = toolRelay({ relayId: 'relay-a', name: 'alpha' });
  try {
    relay.parts.service().create(OWNER, { text: TOOL_CHAIN, state: 'active' });
    const runId = (await relay.call('conv-a', 'run_pipeline', { pipeline: 'chain', inputs: {} })).body.run.id;
    await relay.parts.engine().idle();
    assert.deepEqual(relay.cards.map((card) => card.pipelineGrant.level), ['run']);

    relay.state.answer = { approved: false };
    const refused = await relay.call('conv-b', 'control_run', { run: runId, control: 'set_segment', segment: 'b', model: 'claude-sonnet-5' });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.code, CODES.pipelineGrantRequired);
    assert.equal(relay.cards.at(-1).pipelineGrant.level, 'run', 'the card asks for the run grant');
    assert.equal(relay.counters(runId).overrides, undefined, 'nothing was stored');

    const set = await relay.call('conv-a', 'control_run', { run: runId, control: 'set_segment', segment: 'b', model: 'claude-sonnet-5', effort: 'low' });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(relay.cards.length, 2, 'the run grant covers it: no new card');
    assert.deepEqual({ control: set.body.control, segment: set.body.segment, override: set.body.override, appliesFrom: set.body.appliesFrom, run: set.body.run.id },
      { control: 'set_segment', segment: 'b', override: { model: 'claude-sonnet-5', effort: 'low' }, appliesFrom: 'next start', run: runId });
    assert.match(set.body.note, /The model is checked when a step starts: one its relay does not offer fails that step, and the run holds\./);
    assert.deepEqual(relay.counters(runId).overrides.b.by, { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-a' });

    const a = relay.db.prepare('SELECT id FROM pipeline_steps WHERE run_id = ? AND segment = ?').get(runId, 'a');
    relay.db.prepare('UPDATE pipeline_steps SET executor_json = ? WHERE id = ?').run(JSON.stringify({ kind: 'agent', provider: 'claude', model: 'opus', modelFrom: 'step' }), a.id);
    for (const view of ['compact', 'full']) {
      const read = await relay.call('conv-a', 'read_run', { run: runId, view });
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.deepEqual(read.body.run.overrides.b.model, 'claude-sonnet-5', view);
      assert.deepEqual(read.body.steps.find((step) => step.id === a.id).model, { id: 'opus', effort: null, from: 'step' }, view);
    }
  } finally {
    relay.done();
  }
});

test('relay_tool set_segment: the pipeline\'s maintainer may not set it, and the owner is not asked', async () => {
  const relay = toolRelay({ relayId: 'relay-a', name: 'alpha', conversations: ['conv-a', 'conv-maint'] });
  try {
    const text = TOOL_CHAIN.replace('segments:', 'maintainer:\n  kind: permanent\n  session: conv-maint\nsegments:');
    relay.parts.service().create(OWNER, { maintainerAllow: true, state: 'active', text });
    const runId = (await relay.call('conv-a', 'run_pipeline', { pipeline: 'chain', inputs: {} })).body.run.id;
    const cards = relay.cards.length;
    const refused = await relay.call('conv-maint', 'control_run', { run: runId, control: 'set_segment', segment: 'b', model: 'claude-sonnet-5' });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.code, CODES.forbidden);
    assert.match(refused.body.error, /^The maintainer may not set a segment's model or effort: that stays the owner's/);
    assert.equal(relay.cards.length, cards);
    assert.equal(relay.counters(runId).overrides, undefined);
  } finally {
    relay.done();
  }
});

test('relay_tool set_segment naming a paired relay: model, effort and delete reach the home, which sets it on its run', async () => {
  const caller = toolRelay({ relayId: 'relay-a', name: 'alpha' });
  const home = toolRelay({ relayId: 'relay-b', name: 'beta' });
  try {
    const callerEntry = { id: 'entry-alpha', relayId: 'relay-a', name: 'alpha', permission: 'full', epoch: 0 };
    caller.paired.set('beta', { id: 'entry-beta', relayId: 'relay-b', name: 'beta', permission: 'full', epoch: 0 });
    home.paired.set('alpha', callerEntry);
    const posts = [];
    caller.client.request = async (relay, method, path, { body, hops }) => {
      posts.push({ relay: relay.name, method, path, body, hops });
      const reply = await home.tool.peer({ req: asPeer({ body, headers: {} }, callerEntry), inbound: { inboundEnabled: () => true } });
      if (reply.status !== 200) throw new RemoteRelayError(`${CODES.httpPrefix}${reply.status}`, reply.body.error, { status: reply.status, remoteError: reply.body.error, remoteBody: reply.body });
      return reply.body;
    };
    home.parts.service().create(OWNER, { text: TOOL_CHAIN, state: 'active' });
    const ran = await caller.call('conv-a', 'run_pipeline', { relay: 'beta', pipeline: 'chain', inputs: {} });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    const runId = ran.body.run.id;
    const set = await caller.call('conv-a', 'control_run', { relay: 'beta', run: runId, control: 'set_segment', segment: 'b', model: 'claude-sonnet-5', effort: 'high' });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual(posts.at(-1).body.args, { run: runId, control: 'set_segment', segment: 'b', model: 'claude-sonnet-5', effort: 'high' });
    assert.deepEqual(home.counters(runId).overrides.b.model, 'claude-sonnet-5');
    assert.equal(home.counters(runId).overrides.b.by.relayId, 'relay-a', 'the caller\'s relay is the actor');
    const dropped = await caller.call('conv-a', 'control_run', { relay: 'beta', run: runId, control: 'set_segment', segment: 'b', delete: true });
    assert.equal(dropped.status, 200, JSON.stringify(dropped.body));
    assert.deepEqual(home.counters(runId).overrides, {});
  } finally {
    caller.done();
    home.done();
  }
});

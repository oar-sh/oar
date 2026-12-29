import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { migratePipelineMaintainer } from '../migrations/0081-pipeline-maintainer.mjs';
import { REMOTE_RELAY_ERROR_CODES as CODES, validateRemoteRelayToolInput } from '../../shared/remote-relay-contract.mjs';
import { withPrincipal, agentPrincipal, asPeer } from './relay-principal-test-harness.mjs';
import { failure } from './remote-relay-replies.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { PIPELINE_ERRORS } from './pipeline-service.mjs';
import { PIPELINE_RUN_ERRORS } from './pipeline-engine.mjs';
import { createPipelineTool } from './pipeline-tool.mjs';

// The maintainer's actions through relay_tool (S16.5, S16.6): the run
// controls it may use on its own pipeline, the nudge, the keys its saves may
// not change, and the re-pin of its case's run after a graph-equal save.

const QUIET = { warn() {}, log() {} };
const MANUAL = { kind: 'manual', actor: { kind: 'person' } };
// a and c start together; b reads a. The maintainer is a permanent session.
const MAINT = [
  '---',
  'pipeline: chain',
  'version: 1',
  'maintainer:',
  '  kind: permanent',
  '  session: conv-maint',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: x, type: text }]',
  '  b:',
  '    type: agent',
  '    inputs: { x: a.x }',
  '  c:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '---',
  '',
  '## b',
  '',
  'Use the x.',
  '',
].join('\n');
const B_HEAD = '    inputs: { x: a.x }\n';
const OTHER = MAINT.replace('pipeline: chain', 'pipeline: other').replace('maintainer:\n  kind: permanent\n  session: conv-maint\n', '');
const FAN = [
  '---', 'pipeline: fan', 'version: 1', 'run: { max_steps: 8 }',
  'maintainer: { kind: permanent, session: conv-maint }',
  'inputs:', '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 2 }',
  '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }] }',
  '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
  '---', '',
].join('\n');

const PEER_ENTRY = { id: 'entry-beta', relayId: 'relay-b', name: 'beta', permission: 'full', epoch: 0 };

function args(action, input = {}) {
  const checked = validateRemoteRelayToolInput({ action, ...input });
  assert.ok(checked.ok, JSON.stringify(checked));
  return checked.args;
}

function makeRelay() {
  const db = new Database(':memory:');
  applySchema(db);
  migratePipelineMaintainer(db);
  const stamp = '2026-12-01T10:00:00.000Z';
  for (const id of ['conv-a', 'conv-maint', 'conv-step', 'conv-kid']) {
    db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, id, stamp, stamp);
  }
  const state = { answer: { approved: false } };
  const cards = [];
  const parts = createPipelineParts({
    db,
    selfRelayId: () => 'relay-a',
    emit: () => {},
    requestApproval: async (request) => {
      cards.push(request);
      return state.answer;
    },
    logger: QUIET,
  });
  // Each step's session is conv-step; `started` keeps the newest context per segment (and item).
  const started = new Map();
  parts.engine().registerHandler('agent', {
    start(ctx) {
      ctx.setSession({ conversationId: 'conv-step' });
      started.set(ctx.step.itemKey ? `${ctx.step.segment}@${ctx.step.itemKey}` : ctx.step.segment, ctx);
    },
    onEvent() {},
    cancel() {},
  });
  // The messages queued into sessions (the case prompts, the nudges).
  const queued = [];
  parts.executors().maintainerMessage = async (message) => {
    queued.push(message);
    return `msg_${queued.length}`;
  };
  const tool = createPipelineTool({
    parts,
    agentRights: () => ({ ensureRight: async () => ({ allowed: true, asked: true, scope: 'once' }) }),
    getCallerContext: async (conversationId) => ({ conversationId, hops: 0 }),
    consumeRateLimit: () => null,
    auditWrite: () => {},
    localTarget: async () => ({ name: 'alpha' }),
    // One paired relay (relay B), for the calls of its sessions on the peer route.
    registry: { get: (id) => (id === PEER_ENTRY.id ? PEER_ENTRY : null), resolve: async () => null, list: async () => [PEER_ENTRY] },
    client: { request: async () => { throw new Error('no client'); } },
    relayAccess: () => ({ open: true }),
    buildOrigin: async (ctx) => ({ conversationId: ctx.conversationId, relayName: 'alpha' }),
    mapRemoteError: (error, relay) => failure(502, error.code, error.message, { relay: relay.name }),
    logger: QUIET,
  });
  const call = (conversationId, action, input = {}) => tool.run({
    conversationId,
    action,
    args: args(action, input),
    req: withPrincipal({ body: {}, headers: {} }, agentPrincipal(conversationId)),
  });
  // A session of relay B on the peer route: `grantLevels` are those its relay says it holds.
  const peer = (conversationId, action, input = {}, grantLevels) => tool.peer({
    req: asPeer({ body: { action, args: input, origin: { relayId: PEER_ENTRY.relayId, relayName: PEER_ENTRY.name, conversationId }, ...(grantLevels ? { grantLevels } : {}) }, headers: {} }, PEER_ENTRY),
    inbound: { inboundEnabled: () => true },
  });
  // An ordinary grant, as an approved card leaves it.
  const grant = (pipelineId, conversationId, level = 'edit') => db.prepare('INSERT INTO pipeline_grants (pipeline_id, conversation_id, level, granted_by_json, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(pipelineId, conversationId, level, '{"kind":"person"}', stamp);
  const settle = async () => {
    for (let round = 0; round < 3; round += 1) {
      await parts.engine().idle();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const step = (runId, segment) => db.prepare('SELECT * FROM pipeline_steps WHERE run_id = ? AND segment = ? AND superseded_at IS NULL ORDER BY attempt DESC').get(runId, segment);
  const runRow = (runId) => db.prepare('SELECT * FROM pipeline_runs WHERE id = ?').get(runId);
  const casesOf = (runId) => parts.cases().casesOfRun(runId);
  const done = () => {
    parts.close();
    db.close();
  };
  return { db, parts, tool, state, cards, started, queued, call, peer, grant, settle, step, runRow, casesOf, done };
}

// The owner's pipeline with its allowed maintainer, a run, a done, b failed: the run holds for b, a case is open.
async function heldRun(relay, text = MAINT) {
  const made = relay.parts.service().create({ kind: 'person' }, { maintainerAllow: true, state: 'active', text });
  const runId = relay.parts.engine().trigger({ pipeline: made.pipelineId, source: MANUAL, inputs: { id: 'one' } }).runId;
  await relay.settle();
  relay.started.get('a').complete({ x: 'ok' });
  await relay.settle();
  relay.started.get('b').fail({ code: 'boom', message: 'it broke' });
  await relay.settle();
  return { pipelineId: made.pipelineId, runId, b: relay.step(runId, 'b') };
}

test('the maintainer uses retry_step, send_back, cancel_step and nudge on its own pipeline without a card, only inside an open case and on its step', async () => {
  const relay = makeRelay();
  try {
    const { runId, b } = await heldRun(relay);
    assert.equal(b.state, 'failed');
    assert.deepEqual(relay.casesOf(runId).map((kase) => [kase.stepId, kase.state]), [[b.id, 'open']]);
    const control = (input) => relay.call('conv-maint', 'control_run', { run: runId, ...input });
    const refused = (answer, why) => {
      assert.equal(answer.status, 403, JSON.stringify(answer.body));
      assert.equal(answer.body.code, CODES.forbidden);
      assert.match(answer.body.error, why);
    };

    // The case is on b: c is no step of it.
    refused(await control({ control: 'cancel_step', step: relay.step(runId, 'c').id }), /acts only on its case's step \(stp_[\w-]+\), not on step stp_[\w-]+\. Nothing was changed\.$/);
    const retried = await control({ control: 'retry_step' });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    await relay.settle();
    // Its own control fixed the case.
    assert.deepEqual(relay.casesOf(runId).map((kase) => kase.state), ['fixed']);
    assert.equal(relay.step(runId, 'b').state, 'running');

    // No open case on the run: a healthy run is not the maintainer's to steer.
    refused(await control({ control: 'nudge', step: relay.step(runId, 'b').id, text: 'Use the cached input.' }), /only while it has an open case there: run run_[\w-]+ has none/);
    refused(await control({ control: 'cancel_step', step: relay.step(runId, 'c').id }), /has none/);
    refused(await control({ control: 'send_back', segment: 'a', step: relay.step(runId, 'b').id }), /has none/);
    await relay.settle();
    assert.equal(relay.step(runId, 'c').state, 'running');
    assert.deepEqual(relay.casesOf(runId).map((kase) => kase.state), ['fixed'], 'a refused control opens no case');

    relay.started.get('b').fail({ code: 'boom', message: 'again' });
    await relay.settle();
    refused(await control({ control: 'send_back', segment: 'a', step: relay.step(runId, 'c').id }), /acts only on its case's step/);
    const sent = await control({ control: 'send_back', segment: 'a' });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    await relay.settle();
    assert.equal(relay.step(runId, 'a').state, 'running');

    // One stall case (the third case of the run; the other quiet step is past max_cases_per_run): nudge and cancel_step on its step only.
    await afterQuiet(relay, 31, async () => {
      relay.parts.engine().checkStalls();
      await relay.settle();
      const open = relay.casesOf(runId).filter((kase) => kase.state === 'open');
      assert.deepEqual(open.map((kase) => kase.reason), ['stalled']);
      const a = relay.db.prepare('SELECT * FROM pipeline_steps WHERE id = ?').get(open[0].stepId);
      const other = relay.step(runId, a.segment === 'a' ? 'c' : 'a');
      const nudged = await control({ control: 'nudge', step: a.id, text: 'Use the cached input.' });
      assert.equal(nudged.status, 200, JSON.stringify(nudged.body));
      assert.equal(nudged.body.control, 'nudge');
      const message = relay.queued.at(-1);
      assert.equal(message.conversationId, 'conv-step');
      assert.match(message.body, new RegExp(`^From the maintainer of pipeline chain, about step ${a.segment} \\(stp_[\\w-]+\\):\n\nUse the cached input\\.$`));
      refused(await control({ control: 'nudge', step: other.id, text: 'hi' }), /acts only on its case's step/);
      refused(await control({ control: 'cancel_step', step: other.id }), /acts only on its case's step/);
      const cancelled = await control({ control: 'cancel_step', step: a.id });
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
      await relay.settle();
      assert.equal(relay.step(runId, a.segment).state, 'failed');
    });
    assert.equal(relay.cards.length, 0, 'no grant card; the maintainer acted on its own pipeline');
  } finally {
    relay.done();
  }
});

test('the maintainer retries a fanout item\'s failed step (retry_item)', async () => {
  const relay = makeRelay();
  try {
    const made = relay.parts.service().create({ kind: 'person' }, { maintainerAllow: true, state: 'active', text: FAN });
    const runId = relay.parts.engine().trigger({ pipeline: made.pipelineId, source: MANUAL, inputs: { refs: ['a', 'b'] } }).runId;
    await relay.settle();
    relay.started.get('sheet@split#0').fail({ code: 'boom', message: 'it broke' });
    await relay.settle();
    const sheet = () => relay.db.prepare('SELECT state FROM pipeline_steps WHERE run_id = ? AND item_key = ? AND superseded_at IS NULL ORDER BY attempt DESC').get(runId, 'split#0').state;
    assert.equal(sheet(), 'failed');
    const retried = await relay.call('conv-maint', 'control_run', { run: runId, control: 'retry_item', item: 'split#0' });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    await relay.settle();
    assert.equal(sheet(), 'running');
    assert.equal(relay.cards.length, 0);
  } finally {
    relay.done();
  }
});

test('cancel, stop, pause, resume, drop_item and the switches stay the owner\'s: refused before any card, nothing changed', async () => {
  const relay = makeRelay();
  try {
    const { runId } = await heldRun(relay);
    const before = relay.runRow(runId);
    for (const input of [{ control: 'cancel' }, { control: 'stop' }, { control: 'pause' }, { control: 'resume' }, { control: 'drop_item', item: 'split#0' }]) {
      const refused = await relay.call('conv-maint', 'control_run', { run: runId, ...input });
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.code, CODES.forbidden);
      assert.match(refused.body.error, new RegExp(`^The maintainer may not ${input.control.replace('_', ' ')} a run: that stays the owner's;.*Nothing was changed\\.$`));
    }
    const switches = await relay.call('conv-maint', 'control_run', { pipeline: 'chain', controls: { fast: 'on' } });
    assert.equal(switches.status, 403, JSON.stringify(switches.body));
    assert.match(switches.body.error, /may not set the pipeline's switches/);
    // continue is no relay_tool control at all.
    assert.equal(validateRemoteRelayToolInput({ action: 'control_run', run: runId, control: 'continue' }).ok, false);
    assert.equal(relay.cards.length, 0);
    assert.deepEqual([relay.runRow(runId).state, relay.runRow(runId).holds_json], [before.state, before.holds_json]);
    assert.equal(relay.casesOf(runId)[0].state, 'open');

  } finally {
    relay.done();
  }
});

test('the maintainer of one pipeline is no maintainer of another: its writes there ask the owner (refused here)', async () => {
  const relay = makeRelay();
  try {
    await heldRun(relay);
    const other = relay.parts.service().create({ kind: 'person' }, { state: 'active', text: OTHER });
    const otherRun = relay.parts.engine().trigger({ pipeline: other.pipelineId, source: MANUAL, inputs: { id: 'one' } }).runId;
    await relay.settle();
    const cancel = await relay.call('conv-maint', 'control_run', { run: otherRun, control: 'retry_step' });
    assert.equal(cancel.status, 403, JSON.stringify(cancel.body));
    assert.equal(cancel.body.code, CODES.pipelineGrantRequired);
    const nudge = await relay.call('conv-maint', 'control_run', { run: otherRun, control: 'nudge', step: relay.step(otherRun, 'a').id, text: 'hi' });
    assert.equal(nudge.status, 403, JSON.stringify(nudge.body));
    const save = await relay.call('conv-maint', 'update_pipeline', { pipeline: 'other', version: 1, text: OTHER.replace('Use the x.', 'Use the x well.') });
    assert.equal(save.status, 403, JSON.stringify(save.body));
    assert.equal(save.body.code, CODES.pipelineGrantRequired);
    assert.deepEqual(relay.cards.map((card) => card.pipelineGrant.key), ['other', 'other']);
    assert.equal(relay.parts.service().read('other').version, 1);
  } finally {
    relay.done();
  }
});

test('the maintainer is known by identity only: a peer with its conversation id is not it; with an ordinary grant it acts as any granted session; a granted agent is not it', async () => {
  const relay = makeRelay();
  try {
    const { pipelineId, runId, b } = await heldRun(relay);
    // A session of a paired relay whose conversation id is the maintainer's: no maintainer, so no
    // maintainer's refusal either; its relay's grant decides.
    const peerPause = await relay.peer('conv-maint', 'control_run', { run: runId, control: 'pause' }, ['edit']);
    assert.equal(peerPause.status, 200, JSON.stringify(peerPause.body));
    const peerResume = await relay.peer('conv-maint', 'control_run', { run: runId, control: 'resume' }, ['edit']);
    assert.equal(peerResume.status, 200, JSON.stringify(peerResume.body));
    // Without a grant it is refused for the grant, and its nudge is no maintainer's nudge.
    const peerRetry = await relay.peer('conv-maint', 'control_run', { run: runId, control: 'retry_step' });
    assert.equal(peerRetry.status, 403, JSON.stringify(peerRetry.body));
    assert.equal(peerRetry.body.code, CODES.pipelineGrantRequired);
    const peerNudge = await relay.peer('conv-maint', 'control_run', { run: runId, control: 'nudge', step: relay.step(runId, 'c').id, text: 'hi' }, ['edit']);
    assert.equal(peerNudge.status, 403, JSON.stringify(peerNudge.body));
    assert.match(peerNudge.body.error, /Only the pipeline's maintainer nudges a step/);
    assert.equal(relay.queued.filter((message) => /hi$/.test(message.body || '')).length, 0);
    assert.deepEqual(relay.casesOf(runId).map((kase) => kase.state), ['open']);

    // An ordinary agent with a grant is no maintainer: it pauses (the maintainer may not) and nudges nothing.
    relay.grant(pipelineId, 'conv-a');
    const agentPause = await relay.call('conv-a', 'control_run', { run: runId, control: 'pause' });
    assert.equal(agentPause.status, 200, JSON.stringify(agentPause.body));
    assert.equal((await relay.call('conv-a', 'control_run', { run: runId, control: 'resume' })).status, 200);
    const agentNudge = await relay.call('conv-a', 'control_run', { run: runId, control: 'nudge', step: relay.step(runId, 'c').id, text: 'hi' });
    assert.match(agentNudge.body.error, /Only the pipeline's maintainer nudges a step/);

    // The maintainer's session without a grant: pause stays the owner's.
    assert.match((await relay.call('conv-maint', 'control_run', { run: runId, control: 'pause' })).body.error, /^The maintainer may not pause a run/);
    // The same session with an ordinary grant acts as that granted session: it pauses, its save keeps no owner-only key from it.
    relay.grant(pipelineId, 'conv-maint');
    const granted = await relay.call('conv-maint', 'control_run', { run: runId, control: 'pause' });
    assert.equal(granted.status, 200, JSON.stringify(granted.body));
    assert.equal((await relay.call('conv-maint', 'control_run', { run: runId, control: 'resume' })).status, 200);
    const save = await relay.call('conv-maint', 'update_pipeline', { pipeline: 'chain', version: 1, text: MAINT.replace('inputs:\n', 'run: { max_steps: 9 }\ninputs:\n') });
    assert.equal(save.status, 200, JSON.stringify(save.body));
    // A granted save is no maintainer's save: its case's run keeps its revision.
    assert.equal(save.body.repinned, undefined);
    assert.equal(relay.runRow(runId).rev, 1);
    assert.equal(relay.casesOf(runId)[0].stepId, b.id);
    assert.equal(relay.cards.length, 0);
  } finally {
    relay.done();
  }
});

test('a re-pin goes only with the case\'s own session: another agent, a peer with its id or a person moves no run', async () => {
  const relay = makeRelay();
  try {
    const { pipelineId, runId } = await heldRun(relay);
    // The owner saves a graph-equal revision; then each actor asks the cases module to re-pin.
    const saved = relay.parts.service().update({ kind: 'person' }, pipelineId, { version: 1, text: MAINT.replace('Use the x.', 'Use the x, trimmed.') });
    const { model } = relay.parts.service().read(pipelineId);
    const repin = (actor) => relay.parts.cases().afterMaintainerSave({ pipelineId, rev: saved.version, model, actor });
    for (const actor of [
      { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-a' },
      { kind: 'peer', relayId: 'relay-b', conversationId: 'conv-maint', relayName: 'beta' },
      { kind: 'person' },
      null,
    ]) {
      assert.deepEqual(repin(actor), { repinned: [], notRepinned: [] }, JSON.stringify(actor));
      assert.equal(relay.runRow(runId).rev, 1);
    }
    assert.deepEqual(repin({ kind: 'agent', relayId: 'relay-a', conversationId: 'conv-maint' }).repinned, [{ runId, from: 1, to: 2 }]);
    assert.equal(relay.runRow(runId).rev, 2);
  } finally {
    relay.done();
  }
});

test('a maintainer\'s save names each key it may not change, also on a new segment; delete and revert are refused', async () => {
  const relay = makeRelay();
  try {
    await heldRun(relay);
    const save = (text, more = {}) => relay.call('conv-maint', 'update_pipeline', { pipeline: 'chain', version: 1, text, ...more });
    const cases = [
      [MAINT.replace('inputs:\n', 'triggers: [{ kind: manual }, { kind: webhook }]\ninputs:\n'), /may not change triggers:/],
      [MAINT.replace('inputs:\n', 'run: { max_steps: 9 }\ninputs:\n'), /may not change run:/],
      [MAINT.replace('inputs:\n', 'limits: { max_run_minutes: 30 }\ninputs:\n'), /may not change limits:/],
      [MAINT.replace('inputs:\n', 'project: { key: alpha }\ninputs:\n'), /may not change project:/],
      [MAINT.replace('session: conv-maint', 'session: conv-a'), /may not change maintainer:/],
      [MAINT.replace('inputs:\n', 'mirror: pipelines/chain.pipeline.md\ninputs:\n'), /may not change mirror:/],
      [MAINT.replace('inputs:\n', 'executor: { tools: decision, kind: spawned }\ninputs:\n'), /may not change executor\.tools, executor\.kind:/],
      [MAINT.replace(B_HEAD, `${B_HEAD}    executor: { relay: relay-b }\n`), /may not change segments\.b\.executor\.relay:/],
      [MAINT.replace(B_HEAD, `${B_HEAD}    executor: { kind: permanent, session: conv-step }\n`), /may not change segments\.b\.executor\.kind, segments\.b\.executor\.session:/],
      [MAINT.replace('    inputs: { id: inputs.id }\n---', '    inputs: { id: inputs.id }\n  d:\n    type: agent\n    executor: { tools: false }\n---'), /may not change segments\.d\.executor\.tools:/],
    ];
    for (const [text, why] of cases) {
      const refused = await save(text);
      assert.equal(refused.status, 403, `${why} ${JSON.stringify(refused.body)}`);
      assert.match(refused.body.error, why);
      assert.match(refused.body.error, /that stays the owner's/);
    }
    assert.match((await save(undefined, { delete: true, text: undefined })).body.error, /may not delete the pipeline/);
    assert.match((await save(undefined, { revert: 1, text: undefined })).body.error, /may not revert the pipeline/);
    assert.equal(relay.parts.service().read('chain').version, 1);
    assert.equal(relay.cards.length, 0);
  } finally {
    relay.done();
  }
});

test('the service refuses the maintainer\'s keys as it writes, too (a change in between is checked again)', () => {
  const relay = makeRelay();
  try {
    const made = relay.parts.service().create({ kind: 'person' }, { maintainerAllow: true, state: 'active', text: MAINT });
    const actor = { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-maint' };
    assert.throws(() => relay.parts.service().update(actor, made.pipelineId, { version: 1, asMaintainer: true, text: MAINT.replace('inputs:\n', 'executor: { kind: spawned }\ninputs:\n') }),
      (error) => error.code === PIPELINE_ERRORS.ownerOnly && error.status === 403 && /executor\.kind/.test(error.message) && error.details.keys[0] === 'executor.kind');
    assert.throws(() => relay.parts.service().remove(actor, made.pipelineId, { version: 1, asMaintainer: true }), (error) => error.code === PIPELINE_ERRORS.ownerOnly);
    assert.throws(() => relay.parts.service().revert(actor, made.pipelineId, { version: 1, rev: 1, asMaintainer: true }), (error) => error.code === PIPELINE_ERRORS.ownerOnly);
    const fine = relay.parts.service().update(actor, made.pipelineId, { version: 1, asMaintainer: true, text: MAINT.replace('Use the x.', 'Use the x with care.') });
    assert.equal(fine.version, 2);
  } finally {
    relay.done();
  }
});

test('nudge: only to a running step\'s live row; an ended or superseded step is refused; the text is clipped at 2000', async () => {
  const relay = makeRelay();
  try {
    const { runId, b } = await heldRun(relay);
    const nudge = (step, text = 'Look again.') => relay.call('conv-maint', 'control_run', { run: runId, control: 'nudge', step, text });
    const failed = await nudge(b.id);
    assert.equal(failed.body.code, PIPELINE_RUN_ERRORS.runState, JSON.stringify(failed.body));
    assert.match(failed.body.error, /the step is failed, not running/);
    assert.equal((await relay.call('conv-maint', 'control_run', { run: runId, control: 'retry_step' })).status, 200);
    await relay.settle();
    // The maintainer's own retry fixed the case, so the old attempt answers "case closed".
    assert.match((await nudge(b.id)).body.error, /^case closed/);
    // A step superseded without a case of its own: a, after a send_back.
    const oldA = relay.step(runId, 'a').id;
    relay.started.get('b').fail({ code: 'boom', message: 'again' });
    await relay.settle();
    assert.equal((await relay.call('conv-maint', 'control_run', { run: runId, control: 'send_back', segment: 'a' })).status, 200);
    await relay.settle();
    // A superseded step has no case: refused before the step is looked at; the cases module says why.
    assert.equal((await nudge(oldA)).status, 403);
    await assert.rejects(relay.parts.cases().nudge({ runId, stepId: oldA, text: 'hi', pipeline: { key: 'chain' } }), /the step was superseded: nudge its newer attempt/);
    relay.started.get('a').complete({ x: 'ok' });
    await relay.settle();

    // b and c quiet for 30 minutes: the stall case lets the maintainer nudge its step.
    await afterQuiet(relay, 31, async () => {
      relay.parts.engine().checkStalls();
      await relay.settle();
    });
    const stalled = relay.casesOf(runId).find((kase) => kase.state === 'open' && kase.reason === 'stalled');
    const long = await nudge(stalled.stepId, `${'x'.repeat(2400)}`);
    assert.equal(long.status, 200, JSON.stringify(long.body));
    assert.equal(relay.queued.at(-1).body.split('\n\n')[1], 'x'.repeat(2000));
    // The args check clips (it does not refuse); nudge needs step and text.
    assert.equal(args('control_run', { run: runId, control: 'nudge', step: 'stp_x', text: ` ${'z'.repeat(2100)} ` }).text, 'z'.repeat(2000));
    assert.match(validateRemoteRelayToolInput({ action: 'control_run', run: runId, control: 'nudge', step: 'stp_x' }).error, /text/);
    assert.equal(validateRemoteRelayToolInput({ action: 'control_run', run: runId, control: 'retry_step', text: 'hi' }).ok, false);
    // The cases module clips too, for a caller past the args check.
    const direct = await relay.parts.cases().nudge({ runId, stepId: relay.step(runId, 'b').id, text: 'y'.repeat(2400), pipeline: { key: 'chain' } });
    assert.equal(direct.ok, true);
    assert.equal(relay.queued.at(-1).body.split('\n\n')[1], 'y'.repeat(2000));
    // Each nudge is kept on its step for a later attempt (pipeline-carry.mjs); the refused ones are not.
    const sentOf = (stepId) => JSON.parse(relay.db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?').get(stepId).handler_json || '{}').__executor?.sentMessages || [];
    assert.deepEqual(sentOf(relay.step(runId, 'b').id).map((one) => `${one.by}: ${one.text.length}`).slice(-1), ['maintainer: 2000']);
    assert.equal(sentOf(stalled.stepId).at(-1).text, 'x'.repeat(2000));
    assert.equal(sentOf(oldA).length, 0);
    assert.equal((await relay.parts.cases().nudge({ runId, stepId: relay.step(runId, 'b').id, text: '  ', pipeline: { key: 'chain' } })).code, 'invalid');
    // Another session (the owner's agent with a grant) nudges nothing: the nudge is the maintainer's.
    relay.state.answer = { approved: true, scope: 'session' };
    const notMaintainer = await relay.call('conv-a', 'control_run', { run: runId, control: 'nudge', step: relay.step(runId, 'b').id, text: 'hi' });
    assert.equal(notMaintainer.status, 403);
    assert.match(notMaintainer.body.error, /Only the pipeline's maintainer nudges a step/);

    // The run ended: its cases ended with it, so the nudge is refused; the cases module refuses the ended step too.
    relay.parts.engine().controlRun(runId, { action: 'cancel', actor: { kind: 'person' } });
    await relay.settle();
    const ended = await nudge(stalled.stepId);
    assert.equal(ended.status, 403, JSON.stringify(ended.body));
    await assert.rejects(relay.parts.cases().nudge({ runId, stepId: stalled.stepId, text: 'hi', pipeline: { key: 'chain' } }), (error) => error.code === PIPELINE_RUN_ERRORS.runState);
  } finally {
    relay.done();
  }
});

test('a graph-equal save re-pins the case\'s run (running steps keep theirs); a route change applies to new runs only; a tools change is refused', async () => {
  const relay = makeRelay();
  try {
    const { runId } = await heldRun(relay);
    const c = relay.step(runId, 'c');
    assert.equal(c.state, 'running');
    const fixed = MAINT.replace('Use the x.', 'Use the x, trimmed.');
    const saved = await relay.call('conv-maint', 'update_pipeline', { pipeline: 'chain', version: 1, text: fixed });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.repinned, [{ runId, from: 1, to: 2 }]);
    assert.equal(relay.runRow(runId).rev, 2);
    assert.equal(relay.step(runId, 'c').rev, 1, 'the running step keeps its revision');
    // The retry takes the new revision.
    assert.equal((await relay.call('conv-maint', 'control_run', { run: runId, control: 'retry_step' })).status, 200);
    await relay.settle();
    assert.equal(relay.step(runId, 'b').rev, 2);

    relay.started.get('b').fail({ code: 'boom', message: 'again' });
    await relay.settle();
    const routed = fixed.replace(B_HEAD, `${B_HEAD}    failure: { then: a }\n`);
    const changed = await relay.call('conv-maint', 'update_pipeline', { pipeline: 'chain', version: 2, text: routed });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(changed.body.repinned, undefined);
    assert.deepEqual(changed.body.notRepinned, [{ runId, rev: 2, changed: 'segments.b.routes' }]);
    assert.match(changed.body.newRunsOnly, /applies to new runs only/);
    assert.equal(relay.runRow(runId).rev, 2);

    const tools = await relay.call('conv-maint', 'update_pipeline', { pipeline: 'chain', version: 3, text: routed.replace('    failure: { then: a }\n', '    failure: { then: a }\n    executor: { tools: false }\n') });
    assert.equal(tools.status, 403);
    assert.match(tools.body.error, /segments\.b\.executor\.tools/);
    assert.equal(relay.runRow(runId).rev, 2);
  } finally {
    relay.done();
  }
});

test('the owner answered the hold while the case was open: the case is the owner\'s, the maintainer\'s later action on that step is refused as case closed', async () => {
  const relay = makeRelay();
  try {
    const { runId, b } = await heldRun(relay);
    relay.parts.engine().controlRun(runId, { action: 'retry_step', actor: { kind: 'person' } });
    await relay.settle();
    assert.deepEqual(relay.casesOf(runId).map((kase) => kase.state), ['owner']);
    const late = await relay.call('conv-maint', 'control_run', { run: runId, control: 'retry_step', step: b.id });
    assert.equal(late.status, 403, JSON.stringify(late.body));
    assert.match(late.body.error, /^case closed: the case on step stp_[\w-]+ was closed/);
    const cancel = await relay.call('conv-maint', 'control_run', { run: runId, control: 'cancel_step', step: b.id });
    assert.match(cancel.body.error, /^case closed/);
  } finally {
    relay.done();
  }
});

// The engine's clock is Date.now: a stall needs 30 quiet minutes.
async function afterQuiet(relay, minutes, fn) {
  const real = Date.now;
  const shift = minutes * 60_000;
  Date.now = () => real() + shift;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

test('stall: the maintainer\'s keep_waiting on its stall case fixes the case without a card; without a stall case it is refused', async () => {
  const relay = makeRelay();
  try {
    const made = relay.parts.service().create({ kind: 'person' }, { maintainerAllow: true, state: 'active', text: MAINT });
    const runId = relay.parts.engine().trigger({ pipeline: made.pipelineId, source: MANUAL, inputs: { id: 'one' } }).runId;
    await relay.settle();
    const a = relay.step(runId, 'a');
    const bare = validateRemoteRelayToolInput({ action: 'control_run', run: runId, control: 'keep_waiting' });
    assert.equal(bare.ok, false);
    assert.match(bare.error, /control_run keep_waiting needs step/);
    const early = await relay.call('conv-maint', 'control_run', { run: runId, control: 'keep_waiting', step: a.id });
    assert.equal(early.status, 403);
    assert.match(early.body.error, /keep_waiting goes with a stall case: step stp_[\w-]+ has no open stall case/);

    await afterQuiet(relay, 31, async () => {
      assert.equal(relay.parts.engine().checkStalls(), 2, 'a and c are quiet');
      await relay.settle();
      const kase = relay.casesOf(runId).find((row) => row.stepId === a.id);
      assert.equal(kase.reason, 'stalled');
      assert.match(relay.queued.at(-1).body, /has shown no activity for 30 min/);
      const kept = await relay.call('conv-maint', 'control_run', { run: runId, control: 'keep_waiting', step: a.id });
      assert.equal(kept.status, 200, JSON.stringify(kept.body));
      assert.deepEqual(relay.casesOf(runId).filter((row) => row.stepId === a.id).map((row) => [row.state, row.note]), [['fixed', 'the maintainer chose to keep waiting']]);
      assert.equal(relay.step(runId, 'a').state, 'running');
    });
    // Another session's keep_waiting is not the maintainer's: the case stays open.
    const c = relay.step(runId, 'c');
    relay.state.answer = { approved: true, scope: 'once' };
    const other = await relay.call('conv-a', 'control_run', { run: runId, control: 'keep_waiting', step: c.id });
    assert.equal(other.status, 200, JSON.stringify(other.body));
    assert.equal(relay.casesOf(runId).find((row) => row.stepId === c.id).state, 'open');
    assert.equal(relay.cards.length, 1, 'the granted session\'s card only; the maintainer was never carded');
  } finally {
    relay.done();
  }
});

test('a maintainer that also holds a run grant still nudges its stall case\'s step; a run grant alone never nudges; keep_waiting stays the grant\'s for both', async () => {
  const relay = makeRelay();
  try {
    const made = relay.parts.service().create({ kind: 'person' }, { maintainerAllow: true, state: 'active', text: MAINT });
    const runId = relay.parts.engine().trigger({ pipeline: made.pipelineId, source: MANUAL, inputs: { id: 'one' } }).runId;
    await relay.settle();
    relay.grant(made.pipelineId, 'conv-maint', 'run');
    relay.grant(made.pipelineId, 'conv-a', 'run');
    await afterQuiet(relay, 31, async () => {
      assert.equal(relay.parts.engine().checkStalls(), 2, 'a and c are quiet');
      await relay.settle();
      const a = relay.step(runId, 'a');
      const c = relay.step(runId, 'c');
      const before = relay.queued.length;
      // A run grant alone is no maintainer: refused with the same message, nothing sent.
      const agentNudge = await relay.call('conv-a', 'control_run', { run: runId, control: 'nudge', step: a.id, text: 'From the grant.' });
      assert.equal(agentNudge.status, 403, JSON.stringify(agentNudge.body));
      assert.equal(agentNudge.body.code, CODES.forbidden);
      assert.equal(agentNudge.body.error, 'Only the pipeline\'s maintainer nudges a step. Nothing was changed.');
      assert.equal(relay.queued.length, before);
      // The maintainer with a run grant nudges its stall case's step as the maintainer.
      const nudged = await relay.call('conv-maint', 'control_run', { run: runId, control: 'nudge', step: a.id, text: 'Use the cached input.' });
      assert.equal(nudged.status, 200, JSON.stringify(nudged.body));
      assert.equal(nudged.body.control, 'nudge');
      assert.equal(relay.queued.length, before + 1);
      assert.equal(relay.queued.at(-1).conversationId, 'conv-step');
      assert.match(relay.queued.at(-1).body, /^From the maintainer of pipeline chain, about step a \(stp_[\w-]+\):\n\nUse the cached input\.$/);
      // keep_waiting is grant-covered: the granted non-maintainer keeps c waiting and the case on c stays open;
      // the granted maintainer keeps a waiting on its grant and its own stall case on a is fixed.
      const otherKept = await relay.call('conv-a', 'control_run', { run: runId, control: 'keep_waiting', step: c.id });
      assert.equal(otherKept.status, 200, JSON.stringify(otherKept.body));
      assert.equal(relay.casesOf(runId).find((row) => row.stepId === c.id).state, 'open');
      const kept = await relay.call('conv-maint', 'control_run', { run: runId, control: 'keep_waiting', step: a.id });
      assert.equal(kept.status, 200, JSON.stringify(kept.body));
      assert.deepEqual(relay.casesOf(runId).filter((row) => row.stepId === a.id).map((row) => [row.state, row.note]), [['fixed', 'the maintainer chose to keep waiting']]);
      assert.equal(relay.step(runId, 'a').state, 'running');
    });
    assert.equal(relay.cards.length, 0, 'both sessions hold their grant: no card');
  } finally {
    relay.done();
  }
});

test('a maintainer that also holds a run grant keeps the grant\'s caller controls and the owner-keeps refusals; its nudge keeps the maintainer\'s limits', async () => {
  const relay = makeRelay();
  try {
    const { pipelineId, runId, b } = await heldRun(relay);
    relay.grant(pipelineId, 'conv-maint', 'run');
    // As the granted caller, without the maintainer's case checks.
    const retried = await relay.call('conv-maint', 'control_run', { run: runId, control: 'retry_step' });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    await relay.settle();
    assert.equal(relay.step(runId, 'b').state, 'running');
    // The grant does not widen the maintainer's nudge: with no open case on the run it is refused.
    assert.notEqual(relay.casesOf(runId).find((row) => row.stepId === b.id).state, 'open');
    const nudge = await relay.call('conv-maint', 'control_run', { run: runId, control: 'nudge', step: relay.step(runId, 'b').id, text: 'hi' });
    assert.equal(nudge.status, 403, JSON.stringify(nudge.body));
    assert.match(nudge.body.error, /only while it has an open case there: run run_[\w-]+ has none/);
    // c is no step of a case, yet the grant cancels it (the maintainer alone is refused there).
    const cancelled = await relay.call('conv-maint', 'control_run', { run: runId, control: 'cancel_step', step: relay.step(runId, 'c').id });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    // A run grant covers no save: the maintainer's save still may not change what stays the owner's.
    const save = await relay.call('conv-maint', 'update_pipeline', { pipeline: 'chain', version: 1, text: MAINT.replace('inputs:\n', 'run: { max_steps: 9 }\ninputs:\n') });
    assert.equal(save.status, 403, JSON.stringify(save.body));
    assert.match(save.body.error, /may not change run:.*that stays the owner's/);
    assert.equal(relay.parts.service().read('chain').version, 1);
    assert.equal(relay.cards.length, 0);
  } finally {
    relay.done();
  }
});

test('stall: a stalled step in a child run goes to the child pipeline\'s maintainer; the parent\'s call step never stalls', async () => {
  const relay = makeRelay();
  try {
    const kid = [
      '---', 'pipeline: kid', 'version: 1',
      'maintainer: { kind: permanent, session: conv-kid }',
      'outputs: []',
      'segments:', '  work: { type: agent }',
      '---', '',
    ].join('\n');
    const top = ['---', 'pipeline: top', 'version: 1', 'segments:', '  call: { type: pipeline, pipeline: kid }', '---', ''].join('\n');
    relay.parts.service().create({ kind: 'person' }, { maintainerAllow: true, state: 'active', text: kid });
    const made = relay.parts.service().create({ kind: 'person' }, { state: 'active', text: top });
    const runId = relay.parts.engine().trigger({ pipeline: made.pipelineId, source: MANUAL, inputs: {} }).runId;
    await relay.settle();
    const child = relay.db.prepare('SELECT id FROM pipeline_runs WHERE parent_run_id = ?').get(runId);
    assert.ok(child, 'the child run started');
    assert.equal(relay.step(child.id, 'work').state, 'running');
    await afterQuiet(relay, 300, async () => {
      assert.equal(relay.parts.engine().checkStalls(), 1, 'only the child\'s step');
      await relay.settle();
    });
    assert.deepEqual(relay.casesOf(runId), [], 'the parent has no case');
    const [kase] = relay.casesOf(child.id);
    assert.equal(kase.reason, 'stalled');
    assert.equal(kase.conversationId, 'conv-kid');
    assert.equal(relay.queued.at(-1).conversationId, 'conv-kid');
  } finally {
    relay.done();
  }
});

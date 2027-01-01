import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { createRelayScheduleService } from './relay-schedule-service.mjs';
import { HOOK_RUN_LIMITS, gateEditPorts, publicValue } from './pipeline-hook-runs.mjs';

// A webhook run followed by its caller: the run token from the 202, the read,
// the settle of a gate open to hooks, and every refusal as the same 401.
const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const lines = (...parts) => parts.join('\n');
const FORM = lines(
  '---',
  'pipeline: form',
  'version: 1',
  'triggers:',
  '  - { webhook: { hook: form, map: { id: body.id } } }',
  '  - manual',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  draft:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: title, type: text }, { name: hidden, type: text }, { name: sheet, type: json, required: false }]',
  '    hook_visible: [title, sheet]',
  '  approve:',
  '    type: owner_gate',
  '    inputs: { title: draft.title }',
  '    options: [Publish, Drop]',
  '    hook_settle: true',
  '    outputs: [{ name: title, type: text, required: false, constraints: { maxLength: 40 } }]',
  '  review:',
  '    type: owner_gate',
  '    inputs: { title: draft.title }',
  '    options: [Fine, Stop]',
  '  publish:',
  '    type: agent',
  '    inputs: { choice: approve.choice, review: review.choice }',
  '    outputs: [{ name: url, type: text }]',
  '    hook_visible: true',
  '---',
  '',
  '## approve',
  '',
  'Publish {{inputs.title}}?',
  '',
  '## review',
  '',
  'Looks fine?',
  '',
);

function fakeAsks(engine) {
  const rows = new Map();
  let n = 0;
  return {
    rows,
    createPipelineCard: (card) => {
      n += 1;
      const id = `ask-${n}`;
      rows.set(id, { id, relay_id: 'self', status: 'pending', card });
      return id;
    },
    // As the real store: only this relay's own pending card is taken back.
    canWithdrawPipelineCard: (id) => rows.get(id)?.relay_id === 'self' && rows.get(id)?.status === 'pending',
    withdrawPipelineCard: (id) => {
      const row = rows.get(id);
      if (!row || row.relay_id !== 'self' || row.status !== 'pending') return false;
      row.status = 'withdrawn';
      return true;
    },
    get: (id) => rows.get(id) || null,
    // The owner's own answer: the card closes, then the engine hears it (onSystemAnswer).
    answer: (id, value) => {
      const row = rows.get(id);
      if (!row || row.status !== 'pending') throw Object.assign(new Error('closed'), { code: 'closed' });
      row.status = 'answered';
      engine().answerCard({ id, status: 'answered', choice: value.choice || null, answer: value.answer || '', system: row.card?.system || null });
      return row;
    },
  };
}

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  const warned = [];
  const logger = { warn: (line) => warned.push(String(line)), log: (line) => warned.push(String(line)) };
  const schedules = createRelayScheduleService({ db, stmts: {}, setTimer: () => ({}), clearTimer: () => {}, logger: QUIET });
  let parts = null;
  const asks = fakeAsks(() => parts.engine());
  parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', schedules: () => schedules, relayAsks: () => asks, later: (fn) => fn(), logger });
  const started = [];
  parts.engine().registerHandler('agent', { start(ctx) { started.push(ctx); } });
  parts.service().create(OWNER, { text: FORM, state: 'active' });
  const triggers = parts.triggers();
  const hook = triggers.createHook('form', 'form');
  const h = {
    db, parts, asks, started, warned, triggers, hook,
    engine: parts.engine(),
    // The run ended `ago` ms back (the relay's own clock runs on).
    endedAgo: (runId, ago) => db.prepare('UPDATE pipeline_runs SET ended_at = ? WHERE id = ?').run(new Date(Date.now() - ago).toISOString(), runId),
    fire: (body = { id: 'r1' }, extra = {}) => triggers.acceptHook({ hookId: hook.hook.id, secret: hook.secret, body: Buffer.from(JSON.stringify(body)), clientKey: '203.0.113.9', ...extra }),
    ctxOf: (runId, segment) => started.filter((ctx) => ctx.step.runId === runId && ctx.step.segment === segment).at(-1),
    read: (runId, token, extra = {}) => triggers.readHookRun({ hookId: hook.hook.id, runId, token, clientKey: '203.0.113.9', ...extra }),
    settle: (runId, token, body, extra = {}) => triggers.settleHookRun({ hookId: hook.hook.id, runId, token, body: Buffer.from(JSON.stringify(body)), clientKey: '203.0.113.9', ...extra }),
  };
  return h;
}

/** A run waiting at both gates: draft done with a title, a hidden text and a file ref in a json port. */
async function atGates(h) {
  const fired = h.fire();
  assert.equal(fired.status, 202);
  const runId = fired.json.run.id;
  await h.engine.idle();
  h.ctxOf(runId, 'draft').complete({ title: 'Spring flyer', hidden: 'owner only', sheet: { relay: 'relay-a', path: '/home/dev/out/flyer.png', kind: 'image' } });
  await h.engine.idle();
  return { runId, token: fired.json.runToken };
}

const sha = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const gateStep = (h, runId, segment) => h.engine.readRun(runId).steps.find((step) => step.segment === segment && !step.superseded);

test('hook runs: the 202 shows a random token once; only its hash is kept, tied to the run and the hook', async () => {
  const h = setup();
  const one = h.fire({ id: 'a' });
  const two = h.fire({ id: 'b' });
  assert.match(one.json.runToken, /^hrt_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(one.json.runToken, two.json.runToken);
  const rows = h.db.prepare('SELECT * FROM pipeline_hook_run_tokens ORDER BY created_at').all();
  assert.equal(rows.length, 2);
  const row = rows.find((entry) => entry.run_id === one.json.run.id);
  assert.deepEqual({ hook: row.hook_id, hash: row.token_sha256 }, { hook: h.hook.hook.id, hash: sha(one.json.runToken) });
  assert.ok(!JSON.stringify(rows).includes(one.json.runToken), 'the token itself is not stored');
  // A re-delivery answers the run again, without a token.
  const first = h.fire({ id: 'c' }, { delivery: 'd-1' });
  const again = h.fire({ id: 'c' }, { delivery: 'd-1' });
  assert.ok(first.json.runToken);
  assert.equal(again.status, 200);
  assert.equal(again.json.runToken, undefined);
});

test('hook runs: the read shows states, the gates and only hook_visible outputs (files by name); never hidden outputs or inputs', async () => {
  const h = setup();
  const { runId, token } = await atGates(h);
  const read = h.read(runId, token);
  assert.equal(read.status, 200);
  assert.deepEqual(Object.keys(read.json), ['ok', 'run', 'steps', 'gates']);
  assert.deepEqual(Object.keys(read.json.run), ['id', 'seq', 'state', 'createdAt', 'startedAt', 'endedAt']);
  assert.equal(read.json.run.state, 'holding', 'a run at its gates holds');
  const draft = read.json.steps.find((step) => step.segment === 'draft');
  assert.deepEqual(draft.outputs, { title: 'Spring flyer', sheet: { name: 'flyer.png' } });
  const text = JSON.stringify(read.json);
  for (const hidden of ['owner only', '/home/dev', 'r1', 'relay-a']) assert.ok(!text.includes(hidden), hidden);
  const approve = read.json.gates.find((gate) => gate.segment === 'approve');
  assert.deepEqual(
    { settle: approve.settle, options: approve.options, inputs: approve.inputs, edits: approve.edits },
    { settle: true, options: ['Publish', 'Drop'], inputs: { title: 'Spring flyer' }, edits: [{ name: 'title', type: 'text' }] },
  );
  assert.match(approve.question, /approve/);
  // A gate not open to hooks shows only that it waits.
  assert.deepEqual(read.json.gates.find((gate) => gate.segment === 'review'), { segment: 'review', settle: false });
  // An item key only where the segment says hook_visible (draft does, approve does not).
  assert.deepEqual(read.json.steps.find((entry) => entry.segment === 'draft').itemKey, null);
  assert.ok(!Object.hasOwn(read.json.steps.find((entry) => entry.segment === 'approve'), 'itemKey'));
  assert.ok(!Object.hasOwn(approve, 'itemKey'));
  // Bite: without hook_visible a step's outputs are not in the read.
  assert.equal(read.json.steps.find((step) => step.segment === 'approve').outputs, undefined);
});

test('hook runs: a fanout item\'s key shows only on steps whose segment says hook_visible', async () => {
  const h = setup();
  h.parts.service().create(OWNER, { text: lines(
    '---',
    'pipeline: fan',
    'version: 1',
    'triggers:',
    '  - { webhook: { hook: fan, map: { refs: body.refs } } }',
    'inputs:',
    '  - { name: refs, type: list, items: { type: text } }',
    'segments:',
    '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 2 }',
    '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }] }',
    '  shown: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }], hook_visible: true }',
    '  collect: { type: join, fanout: split, inputs: { outs: sheet.out, shows: shown.out } }',
    '---',
    '',
  ), state: 'active' });
  const hook = h.triggers.createHook('fan', 'fan');
  const fired = h.triggers.acceptHook({ hookId: hook.hook.id, secret: hook.secret, body: Buffer.from(JSON.stringify({ refs: ['invoice-a', 'invoice-b'] })), clientKey: '203.0.113.9' });
  assert.equal(fired.status, 202);
  await h.engine.idle();
  const read = h.triggers.readHookRun({ hookId: hook.hook.id, runId: fired.json.run.id, token: fired.json.runToken, clientKey: '203.0.113.9' });
  assert.equal(read.status, 200);
  const of = (segment) => read.json.steps.filter((entry) => entry.segment === segment);
  assert.equal(of('sheet').length, 2, 'both items run');
  for (const entry of of('sheet')) assert.ok(!Object.hasOwn(entry, 'itemKey'), 'no item key without hook_visible');
  assert.deepEqual(of('shown').map((entry) => entry.itemKey).sort(), ['split#0', 'split#1']);
  assert.ok(!Object.hasOwn(of('split')[0], 'itemKey'));
});

test('hook runs: another run, another hook, a wrong or missing token, a rotate and a delete all answer the same 401', async () => {
  const h = setup();
  const { runId, token } = await atGates(h);
  const other = h.fire({ id: 'other' });
  const second = h.triggers.createHook('form', 'spare');
  const refusals = [
    h.read(runId, 'hrt_wrong'),
    h.read(runId, ''),
    h.read(runId, undefined),
    h.read(other.json.run.id, token),
    h.read(runId, other.json.runToken),
    h.read(runId, token, { hookId: second.hook.id }),
    h.read(runId, token, { hookId: 'hk_nothere' }),
    h.read('run_nothere', token),
    h.settle(runId, 'hrt_wrong', { choice: 'Publish' }),
    h.settle(runId, token, { choice: 'Publish' }, { hookId: second.hook.id }),
  ];
  for (const answer of refusals) assert.deepEqual(answer, { status: 401 });
  assert.equal(h.read(runId, token).status, 200, 'the right token still reads');
  // Rotating the secret kills the tokens its calls got, at once.
  h.triggers.rotateHook('form', h.hook.hook.id);
  assert.deepEqual(h.read(runId, token), { status: 401 });
  assert.deepEqual(h.settle(runId, token, { choice: 'Publish' }), { status: 401 });
  // Deleting the hook kills them too.
  const rotated = h.triggers.rotateHook('form', h.hook.hook.id);
  const fresh = h.triggers.acceptHook({ hookId: h.hook.hook.id, secret: rotated.secret, body: Buffer.from('{"id":"n"}') });
  assert.equal(h.read(fresh.json.run.id, fresh.json.runToken).status, 200);
  h.triggers.deleteHook('form', h.hook.hook.id);
  assert.deepEqual(h.read(fresh.json.run.id, fresh.json.runToken), { status: 401 });
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pipeline_hook_run_tokens WHERE hook_id = ?').get(h.hook.hook.id).n, 0);
});

test('hook runs: a settle answers an opted-in gate once; the owner\'s card goes, the step says the hook settled it, edits flow on', async () => {
  const h = setup();
  const { runId, token } = await atGates(h);
  const approveCard = [...h.asks.rows.values()].find((row) => /approve/.test(row.card?.question || ''));
  assert.equal(approveCard.status, 'pending');
  const step = gateStep(h, runId, 'approve');
  // Not one of the options, or edits that do not fit the gate's ports: 422, the gate waits.
  assert.equal(h.settle(runId, token, { step: step.id, choice: 'Maybe' }).status, 422);
  const tooLong = h.settle(runId, token, { step: step.id, choice: 'Publish', edits: { title: 'x'.repeat(41) } });
  assert.equal(tooLong.status, 422);
  assert.equal(tooLong.json.problems[0].code, 'port_value');
  assert.equal(h.settle(runId, token, { step: step.id, choice: 'Publish', edits: { hidden: 'x' } }).json.problems[0].code, 'port_unknown');
  assert.equal(h.settle(runId, token, { step: step.id, choice: 'Publish', edits: { choice: 'Drop' } }).json.problems[0].code, 'port_unknown');
  assert.equal(gateStep(h, runId, 'approve').state, 'held');

  const done = h.settle(runId, token, { step: step.id, choice: 'Publish', note: 'from the form', edits: { title: 'Spring flyer, final' } });
  assert.deepEqual(done, { status: 200, json: { ok: true, step: step.id, choice: 'Publish' } });
  assert.equal(approveCard.status, 'withdrawn', 'the owner\'s Inbox card goes away');
  await h.engine.idle();
  const settled = gateStep(h, runId, 'approve');
  assert.equal(settled.state, 'succeeded');
  assert.deepEqual(settled.outputs, { title: 'Spring flyer, final', choice: 'Publish', note: 'from the form' });
  assert.deepEqual(settled.settledBy, { kind: 'hook', name: 'form' });
  assert.deepEqual(h.read(runId, token).json.steps.find((entry) => entry.segment === 'approve').settledBy, { kind: 'hook', name: 'form' });
  // Twice: the gate is answered, the same 401.
  assert.deepEqual(h.settle(runId, token, { step: step.id, choice: 'Drop' }), { status: 401 });
  assert.equal(gateStep(h, runId, 'approve').outputs.choice, 'Publish');
});

test('hook runs: of two settles in the same turn only the first is taken; an owner\'s answer first wins over a settle', async () => {
  const h = setup();
  const { runId, token } = await atGates(h);
  const step = gateStep(h, runId, 'approve');
  const both = [
    h.settle(runId, token, { step: step.id, choice: 'Publish' }),
    h.settle(runId, token, { step: step.id, choice: 'Drop' }),
  ];
  assert.deepEqual(both.map((answer) => answer.status), [200, 401]);
  await h.engine.idle();
  assert.equal(gateStep(h, runId, 'approve').outputs.choice, 'Publish');

  // The owner answers the card first: the hook's settle finds it closed (401).
  const next = await atGates(h);
  const card = [...h.asks.rows.values()].filter((row) => row.status === 'pending' && /approve/.test(row.card?.question || '')).at(-1);
  const hold = h.engine.readRun(next.runId).run.holds.find((entry) => entry.gate && entry.cardId === card.id);
  card.status = 'answered'; // closed in the store, its event not heard yet
  assert.deepEqual(h.settle(next.runId, next.token, { step: hold.stepId, choice: 'Drop' }), { status: 401 });
  assert.equal(gateStep(h, next.runId, 'approve').state, 'held');
});

test('hook runs: a gate whose card this relay cannot take back is never settled by the hook (409 owner_only); the owner still answers', async () => {
  const h = setup();
  const { runId, token } = await atGates(h);
  const step = gateStep(h, runId, 'approve');
  const hold = h.engine.readRun(runId).run.holds.find((entry) => entry.stepId === step.id);
  // Not this relay's own card: the store neither withdraws nor shows it.
  const own = { withdraw: h.asks.withdrawPipelineCard, get: h.asks.get };
  h.asks.withdrawPipelineCard = (id) => (id === hold.cardId ? false : own.withdraw(id));
  h.asks.get = (id) => (id === hold.cardId ? null : own.get(id));
  assert.deepEqual(h.settle(runId, token, { step: step.id, choice: 'Publish' }), { status: 409, json: { ok: false, code: 'owner_only' } });
  assert.equal(gateStep(h, runId, 'approve').state, 'held', 'fails closed: nothing answered');
  assert.equal(h.asks.rows.get(hold.cardId).status, 'pending', 'the owner\'s card stays');
  // The owner answers it as ever.
  h.engine.answerHold(runId, hold.id, { choice: 'Drop' });
  await h.engine.idle();
  const answered = gateStep(h, runId, 'approve');
  assert.deepEqual({ state: answered.state, choice: answered.outputs.choice, settledBy: answered.settledBy }, { state: 'succeeded', choice: 'Drop', settledBy: undefined });

  // A card gone from the store: the same 409, the gate waits.
  h.asks.withdrawPipelineCard = own.withdraw;
  h.asks.get = own.get;
  const next = await atGates(h);
  const nextStep = gateStep(h, next.runId, 'approve');
  const nextHold = h.engine.readRun(next.runId).run.holds.find((entry) => entry.stepId === nextStep.id);
  h.asks.rows.delete(nextHold.cardId);
  assert.deepEqual(h.read(next.runId, next.token).json.gates.find((gate) => gate.segment === 'approve'), { segment: 'approve', settle: false }, 'the read says so');
  assert.deepEqual(h.settle(next.runId, next.token, { step: nextStep.id, choice: 'Publish' }), { status: 409, json: { ok: false, code: 'owner_only' } });
  assert.equal(gateStep(h, next.runId, 'approve').state, 'held');
});

test('hook runs: a pending card row of another relay is owner_only: the read says settle: false, a settle anyway answers 409, the owner still answers', async () => {
  const h = setup();
  const { runId, token } = await atGates(h);
  const step = gateStep(h, runId, 'approve');
  const hold = h.engine.readRun(runId).run.holds.find((entry) => entry.stepId === step.id);
  const approveOf = (answer) => answer.json.gates.find((gate) => gate.segment === 'approve');
  assert.equal(approveOf(h.read(runId, token)).settle, true, 'this relay\'s own card: open to the hook');
  // The store's row as it is when the card is another relay's: still pending, another relay_id.
  h.asks.rows.get(hold.cardId).relay_id = 'relay-b';
  assert.deepEqual(approveOf(h.read(runId, token)), { segment: 'approve', settle: false });
  assert.deepEqual(h.settle(runId, token, { step: step.id, choice: 'Publish' }), { status: 409, json: { ok: false, code: 'owner_only' } });
  // With only the one opted-in gate, a settle without a step finds it too: the same 409.
  assert.deepEqual(h.settle(runId, token, { choice: 'Publish' }), { status: 409, json: { ok: false, code: 'owner_only' } });
  assert.equal(gateStep(h, runId, 'approve').state, 'held', 'fails closed: nothing answered');
  assert.equal(h.asks.rows.get(hold.cardId).status, 'pending', 'the card stays');
  h.engine.answerHold(runId, hold.id, { choice: 'Drop' });
  await h.engine.idle();
  const answered = gateStep(h, runId, 'approve');
  assert.deepEqual({ state: answered.state, choice: answered.outputs.choice, settledBy: answered.settledBy }, { state: 'succeeded', choice: 'Drop', settledBy: undefined });

  // A store that cannot say whether it takes the card back: the read fails closed (settle: false).
  const next = await atGates(h);
  delete h.asks.canWithdrawPipelineCard;
  assert.deepEqual(approveOf(h.read(next.runId, next.token)), { segment: 'approve', settle: false });
});

test('hook runs: a gate without hook_settle stays the owner\'s (401); agent and manual runs have no token and answer as before', async () => {
  const h = setup();
  const { runId, token } = await atGates(h);
  const review = gateStep(h, runId, 'review');
  assert.deepEqual(h.settle(runId, token, { step: review.id, choice: 'Fine' }), { status: 401 });
  assert.equal(gateStep(h, runId, 'review').state, 'held');
  // The owner answers it from the run view as ever: no settledBy.
  const hold = h.engine.readRun(runId).run.holds.find((entry) => entry.stepId === review.id);
  h.engine.answerHold(runId, hold.id, { choice: 'Fine' });
  await h.engine.idle();
  const answered = gateStep(h, runId, 'review');
  assert.deepEqual({ state: answered.state, outputs: answered.outputs, settledBy: answered.settledBy }, { state: 'succeeded', outputs: { choice: 'Fine', note: '' }, settledBy: undefined });

  // A manual run: no token row, and its gate is not reachable with another run's token.
  const manual = h.triggers.run({ pipeline: 'form', inputs: { id: 'm' }, kind: 'manual', actor: OWNER });
  await h.engine.idle();
  assert.equal(manual.runToken, undefined);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pipeline_hook_run_tokens WHERE run_id = ?').get(manual.run.id).n, 0);
  assert.deepEqual(h.read(manual.run.id, token), { status: 401 });
  // An agent's run the same.
  const agent = h.triggers.run({ pipeline: 'form', inputs: { id: 'g' }, kind: 'agent', actor: { kind: 'agent', conversationId: 'conv-1' } });
  assert.equal(agent.runToken, undefined);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pipeline_hook_run_tokens WHERE run_id = ?').get(agent.run?.id || '').n, 0);
});

test('hook runs: after the run ends, settling is refused at once and reading works for 24 hours, then 401', async () => {
  const h = setup();
  const { runId, token } = await atGates(h);
  h.engine.controlRun(runId, { action: 'cancel', actor: OWNER });
  await h.engine.idle();
  assert.equal(h.engine.readRun(runId).run.state, 'cancelled');
  const approve = gateStep(h, runId, 'approve');
  assert.deepEqual(h.settle(runId, token, { step: approve.id, choice: 'Publish' }), { status: 401 });
  const ended = h.read(runId, token);
  assert.equal(ended.status, 200);
  assert.deepEqual(ended.json.gates, []);
  h.endedAgo(runId, HOOK_RUN_LIMITS.readAfterEndMs - 60_000);
  assert.equal(h.read(runId, token).status, 200);
  h.endedAgo(runId, HOOK_RUN_LIMITS.readAfterEndMs + 1000);
  assert.deepEqual(h.read(runId, token), { status: 401 });
  // Its row is gone.
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pipeline_hook_run_tokens WHERE run_id = ?').get(runId).n, 0);

  // A run that ended while its gate hold is still on record: the settle is refused, the hold untouched.
  const late = await atGates(h);
  const lateStep = gateStep(h, late.runId, 'approve');
  h.db.prepare("UPDATE pipeline_runs SET state = 'failed', ended_at = ? WHERE id = ?").run(new Date().toISOString(), late.runId);
  assert.ok(h.db.prepare('SELECT hold_json FROM pipeline_runs WHERE id = ?').get(late.runId).hold_json, 'the hold is still on record');
  assert.deepEqual(h.settle(late.runId, late.token, { step: lateStep.id, choice: 'Publish' }), { status: 401 });
  assert.equal(gateStep(h, late.runId, 'approve').state, 'held');
  assert.equal(h.read(late.runId, late.token).status, 200, 'it still reads');
});

test('hook runs: calls with a right token are held to the rate per hook (429); wrong tokens never take from it and stay 401', async () => {
  const h = setup();
  const { runId, token } = await atGates(h);
  for (let n = 0; n < HOOK_RUN_LIMITS.failuresPerMinute + 5; n += 1) assert.deepEqual(h.read(runId, `hrt_wrong_${n}`), { status: 401 });
  for (let n = 0; n < HOOK_RUN_LIMITS.callsPerMinute; n += 1) assert.equal(h.read(runId, token).status, 200);
  assert.deepEqual(h.read(runId, token), { status: 429 });
  assert.deepEqual(h.read(runId, 'hrt_wrong'), { status: 401 }, 'a wrong token is never told about the rate');
  assert.deepEqual(h.settle(runId, token, { choice: 'Publish' }), { status: 429 }, 'a settle takes from the same budget');
});

test('hook runs: no token or hash in any log line, run output, run or step record, or error text', async () => {
  const h = setup();
  const { runId, token } = await atGates(h);
  const hash = sha(token);
  const step = gateStep(h, runId, 'approve');
  h.read(runId, token);
  h.read(runId, `${token}x`);
  h.settle(runId, token, { step: step.id, choice: 'Nope' });
  h.settle(runId, token, { step: step.id, choice: 'Publish' });
  h.settle(runId, token, { step: step.id, choice: 'Publish' });
  for (let n = 0; n < HOOK_RUN_LIMITS.failuresPerMinute + 2; n += 1) h.read(runId, 'hrt_wrong');
  assert.ok(h.warned.some((line) => line.includes('refused run token calls')), 'the failure note was written');
  const dump = JSON.stringify([
    h.warned,
    h.engine.readRun(runId),
    h.db.prepare('SELECT * FROM pipeline_runs').all(),
    h.db.prepare('SELECT * FROM pipeline_steps').all(),
    h.read(runId, token),
    h.settle(runId, token, { step: step.id, choice: 'Nope' }),
  ]);
  assert.ok(!dump.includes(token), 'no token');
  assert.ok(!dump.includes(hash), 'no hash');
});

test('hook runs: publicValue keeps file refs to their names; gateEditPorts lists only plain declared ports', () => {
  // platform-agnostic: publicValue splits on both separators itself, on every host.
  assert.deepEqual(publicValue({ a: { path: 'C:\\work\\out\\b.png', size: 3 }, list: [{ path: '/home/dev/c.txt' }], n: 1 }), { a: { name: 'b.png' }, list: [{ name: 'c.txt' }], n: 1 });
  assert.deepEqual(gateEditPorts({ type: 'owner_gate', outputs: [{ name: 'title', type: 'text' }, { name: 'art', type: 'image' }, { name: 'meta', type: 'json' }] }).map((port) => port.name), ['title', 'meta']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { validatePipelineText } from '../../shared/pipeline-format.mjs';
import { PICK_NONE, parseOrderBy, pickCandidate, takesMissingInputs } from '../../shared/pipeline-local-segments.mjs';
import { checkStepOutputs } from './pipeline-engine.mjs';
import { pipelineGraph } from './pipeline-graph.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { createPickHandler, skippedSources } from './pipeline-pick.mjs';
import { regexTestWithin } from './pipeline-segments.mjs';

// The pick segment: the merge node after branches. Candidates in, one out;
// a skipped or missing candidate is left out, never an error.

const QUIET = { warn() {}, log() {} };
const OWNER = { kind: 'person' };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const lines = (...parts) => parts.join('\n');

const BOXES = {
  'build-box': { name: 'build-box', mem_avail_mb: 6000, os: 'linux' },
  'relay-a': { name: 'relay-a', mem_avail_mb: 9000, os: 'windows' },
  'relay-b': { name: 'relay-b', mem_avail_mb: 9000, os: 'linux' },
};
const NAMES = ['build-box', 'relay-a', 'relay-b'];
const verdicts = (picked) => picked.considered.map((entry) => `${entry.input}: ${entry.ok ? 'ok' : 'out'} ${entry.why}`);

test('order_by ranks by a number; a tie keeps the prefer order, then the input order', () => {
  const desc = pickCandidate({ names: NAMES, candidates: BOXES, orderBy: 'mem_avail_mb desc' });
  assert.equal(desc.chosen, 'relay-a');
  assert.deepEqual(desc.value, BOXES['relay-a']);
  assert.equal(desc.reason, 'relay-a: highest mem_avail_mb (9000), tie kept in prefer order');
  assert.deepEqual(verdicts(desc), [
    'build-box: ok passed, ranked 3rd (mem_avail_mb 6000)',
    'relay-a: ok chosen (mem_avail_mb 9000)',
    'relay-b: ok passed, ranked 2nd (mem_avail_mb 9000)',
  ]);
  // prefer breaks the tie the other way.
  assert.equal(pickCandidate({ names: NAMES, candidates: BOXES, orderBy: 'mem_avail_mb desc', prefer: ['relay-b'] }).chosen, 'relay-b');
  const asc = pickCandidate({ names: NAMES, candidates: BOXES, orderBy: 'mem_avail_mb asc' });
  assert.equal(asc.chosen, 'build-box');
  assert.equal(asc.reason, 'build-box: lowest mem_avail_mb (6000)');
  // Without order_by: prefer, then input order.
  assert.equal(pickCandidate({ names: NAMES, candidates: BOXES }).chosen, 'build-box');
  assert.equal(pickCandidate({ names: NAMES, candidates: BOXES, prefer: ['relay-b', 'relay-a'] }).chosen, 'relay-b');
  assert.equal(pickCandidate({ names: NAMES, candidates: BOXES, prefer: ['relay-b'] }).reason, 'relay-b: first in prefer order that passed');
  // A nested field.
  const nested = { a: { load: { now: 3 } }, b: { load: { now: 1 } } };
  assert.equal(pickCandidate({ names: ['a', 'b'], candidates: nested, orderBy: 'load.now asc' }).chosen, 'b');
});

test('a candidate without a number to order by counts but sorts last, with a note', () => {
  const candidates = { x: { mem_avail_mb: 'lots' }, y: { mem_avail_mb: 10 }, z: {} };
  const picked = pickCandidate({ names: ['x', 'y', 'z'], candidates, orderBy: 'mem_avail_mb desc' });
  assert.equal(picked.chosen, 'y');
  assert.deepEqual(verdicts(picked), [
    'x: ok passed, ranked 2nd (no number in mem_avail_mb, sorted last)',
    'y: ok chosen (mem_avail_mb 10)',
    'z: ok passed, ranked 3rd (no number in mem_avail_mb, sorted last)',
  ]);
  const none = pickCandidate({ names: ['x', 'z'], candidates, orderBy: 'mem_avail_mb desc', prefer: ['z'] });
  assert.equal(none.chosen, 'z');
  assert.equal(none.reason, 'z: first in prefer order; none has a number in mem_avail_mb');
});

test('left out: missing, null, skipped, not an object, field missing, where false; nothing left is none', () => {
  const candidates = { gone: undefined, empty: null, skip: undefined, text: 'build-box', list: [1], nofield: { os: 'linux' }, small: { mem_avail_mb: 100 }, big: { mem_avail_mb: 8000 } };
  const names = Object.keys(candidates);
  const picked = pickCandidate({ names, candidates, skipped: ['skip'], where: 'mem_avail_mb >= 4000' });
  assert.equal(picked.chosen, 'big');
  assert.deepEqual(verdicts(picked), [
    'gone: out missing',
    'empty: out missing',
    'skip: out skipped',
    'text: out not an object',
    'list: out not an object',
    'nofield: out field mem_avail_mb missing',
    'small: out where mem_avail_mb >= 4000 does not hold',
    'big: ok chosen',
  ]);
  assert.match(picked.reason, /^big: the only one that passed; left out: gone \(missing\), empty \(missing\), skip \(skipped\)/);

  const nothing = pickCandidate({ names, candidates, skipped: ['skip'], where: 'mem_avail_mb > 100000' });
  assert.equal(nothing.chosen, PICK_NONE);
  assert.equal(nothing.value, null);
  assert.match(nothing.reason, /^nothing passed; left out: /);
  assert.equal(pickCandidate({ names: [], candidates: {} }).reason, 'nothing passed');
  // The outputs fit the fixed ports, none included.
  assert.deepEqual(checkStepOutputs({ type: 'pick' }, picked), []);
  assert.deepEqual(checkStepOutputs({ type: 'pick' }, nothing), []);
});

test('an input named like an Object.prototype key reads only its own value: absent is missing or skipped', () => {
  const names = ['toString', 'constructor', '__proto__', 'real'];
  const picked = pickCandidate({ names, candidates: { real: { mem_avail_mb: 10 } }, skipped: ['constructor'] });
  assert.equal(picked.chosen, 'real');
  assert.deepEqual(verdicts(picked), ['toString: out missing', 'constructor: out skipped', '__proto__: out missing', 'real: ok chosen']);
  // Its own value counts like any other.
  const own = pickCandidate({ names: ['toString'], candidates: { toString: { mem_avail_mb: 5 } } });
  assert.deepEqual([own.chosen, own.value], ['toString', { mem_avail_mb: 5 }]);
  assert.equal(pickCandidate({ names: ['constructor'], candidates: {} }).chosen, PICK_NONE);
});

test('where is the branch grammar on the candidate: text, contains, exists, matches (time-boxed)', () => {
  const pick = (where) => pickCandidate({ names: NAMES, candidates: BOXES, where, match: regexTestWithin }).chosen;
  assert.equal(pick('os == windows'), 'relay-a');
  assert.equal(pick('name contains "y-b"'), 'relay-b');
  assert.equal(pick('os matches /^lin/'), 'build-box');
  assert.equal(pick('os != linux'), 'relay-a');
  assert.equal(pick('mem_avail_mb exists'), 'build-box');
  const missing = pickCandidate({ names: ['a'], candidates: { a: { x: 1 } }, where: 'gpu exists' });
  assert.deepEqual(verdicts(missing), ['a: out field gpu missing']);
  // A match that throws leaves that candidate out with the error.
  const boom = pickCandidate({ names: ['a'], candidates: { a: { os: 'x' } }, where: 'os matches /x/', match: () => { throw new Error('too slow'); } });
  assert.deepEqual(verdicts(boom), ['a: out where: too slow']);
});

test('order_by reads "<field> asc|desc" only', () => {
  assert.deepEqual(parseOrderBy('mem_avail_mb desc'), { field: 'mem_avail_mb', direction: 'desc' });
  assert.deepEqual(parseOrderBy(' load.now  asc '), { field: 'load.now', direction: 'asc' });
  assert.equal(parseOrderBy('mem_avail_mb'), null);
  assert.equal(parseOrderBy('mem_avail_mb DESC'), null);
  assert.equal(parseOrderBy('a b desc'), null);
});

// ─── the file ────────────────────────────────────────────────────────────────

const problemsOf = (text) => {
  const checked = validatePipelineText(text);
  return [...(checked.errors || []), ...(checked.problems || [])].map((problem) => problem.message);
};

// A branch takes one side; the pick meets both again.
const MERGE = lines('---', 'pipeline: merge', 'version: 1', 'run: { parallel: 4 }',
  'inputs:',
  '  - name: side',
  '    type: text',
  '  - name: need',
  '    type: number',
  '    default: 1',
  'segments:',
  '  route:',
  '    type: branch',
  '    inputs: { side: inputs.side }',
  '    when:',
  '      - if: side == a',
  '        then: box-a',
  '    else: box-b',
  '  box-a:',
  '    type: resources',
  '  box-b:',
  '    type: resources',
  '  choose:',
  '    type: pick',
  '    inputs: { relay-a: box-a.all, build-box: box-b.all }',
  '    where: cpus >= 1',
  '    order_by: mem_avail_mb desc',
  '    prefer: [build-box]',
  '  after:',
  '    type: agent',
  '    inputs: { chosen: choose.chosen, value: choose.value }',
  '  only-b:',
  '    type: agent',
  '    inputs: { room: box-b.all }',
  '---', '');

test('the file: a pick saves clean; no inputs, a bad order_by, a bad where, an unknown prefer name and an input named none are problems', () => {
  assert.deepEqual(problemsOf(MERGE), []);
  assert.ok(problemsOf(MERGE.replace('    inputs: { relay-a: box-a.all, build-box: box-b.all }\n', ''))
    .includes('segment choose: a pick needs at least one input: the candidates it chooses from'));
  assert.deepEqual(problemsOf(MERGE.replace('order_by: mem_avail_mb desc', 'order_by: mem_avail_mb')), [
    'segment choose: order_by is "<field> asc" or "<field> desc", e.g. "mem_avail_mb desc"',
  ]);
  assert.ok(problemsOf(MERGE.replace('where: cpus >= 1', 'where: cpus >= lots')).some((message) => /^segment choose: where: >= compares numbers/.test(message)));
  assert.deepEqual(problemsOf(MERGE.replace('prefer: [build-box]', 'prefer: [build-box, relay-c]')), [
    'segment choose: prefer[1] names "relay-c", which is no input of this pick (inputs: relay-a, build-box)',
  ]);
  assert.ok(problemsOf(MERGE.replace('prefer: [build-box]', 'prefer: [build-box, build-box]')).some((message) => /prefer has "build-box" twice/.test(message)));
  assert.ok(problemsOf(MERGE.replace('relay-a: box-a.all', 'none: box-a.all'))
    .includes('segment choose: an input may not be named none: chosen is none when nothing passed'));
  assert.ok(problemsOf(MERGE.replace('    prefer: [build-box]\n', '    prefer: [build-box]\n    outputs: [{ name: chosen, type: text }]\n'))
    .some((message) => /always has the output chosen/.test(message)));
});

test('the graph takes every pick input as optional; other segments keep theirs', () => {
  const model = validatePipelineText(MERGE).model;
  const graph = pipelineGraph(model);
  assert.deepEqual(graph.inputs('choose').map((input) => [input.name, input.port]), [['relay-a', { required: false }], ['build-box', { required: false }]]);
  assert.equal(graph.inputs('only-b')[0].port, null);
  assert.equal(takesMissingInputs({ type: 'pick' }), true);
  assert.equal(takesMissingInputs({ type: 'agent' }), false);
});

test('skippedSources names the inputs whose current source step was skipped, in the step\'s own item first', () => {
  const segment = { inputs: { a: 'x.all', b: 'y.all', c: 'inputs.z', d: { value: 1 } } };
  const steps = [
    { segment: 'x', state: 'skipped', superseded: true },
    { segment: 'x', state: 'succeeded' },
    { segment: 'y', state: 'succeeded', itemKey: 'f#1' },
    { segment: 'y', state: 'skipped' },
  ];
  assert.deepEqual(skippedSources(segment, steps, { itemKey: '' }), ['b']);
  assert.deepEqual(skippedSources(segment, steps, { itemKey: 'f#1' }), []);
  assert.deepEqual(skippedSources(segment, [], {}), []);
});

test('the handler completes with the rule\'s answer and survives a steps reader that throws', () => {
  const handler = createPickHandler({ steps: () => { throw new Error('gone'); } });
  let done = null;
  handler.start({ segment: { type: 'pick', inputs: { a: 'x.all', b: 'y.all' }, order_by: 'n desc' }, inputs: { a: { n: 1 }, b: { n: 2 } }, step: { state: 'running' }, complete: (outputs) => { done = outputs; } });
  assert.equal(done.chosen, 'b');
  done = null;
  handler.restore({ segment: { type: 'pick', inputs: {} }, inputs: {}, step: { state: 'succeeded' }, complete: (outputs) => { done = outputs; } });
  assert.equal(done, null, 'an ended step is not run again');
});

function setup(t, texts) {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, mirrorRoot: () => null, logger: QUIET });
  t.after(() => { parts.close(); db.close(); });
  const started = [];
  parts.engine().registerHandler('agent', { start(ctx) { started.push(ctx); }, onEvent() {}, cancel() {} });
  for (const text of texts) parts.service().create(OWNER, { text, state: 'active' });
  return {
    started,
    async run(key, inputs) {
      const answer = parts.engine().trigger({ pipeline: key, source: MANUAL, inputs });
      await parts.engine().idle();
      return Object.fromEntries(parts.engine().readRun(answer.runId).steps.map((step) => [step.segment, step]));
    },
  };
}

test('a run: the branch skips one side, the pick still runs and chooses the other; a required wire from the skipped side skips its step', async (t) => {
  const h = setup(t, [MERGE]);
  const a = await h.run('merge', { side: 'a' });
  assert.equal(a['box-b'].state, 'skipped');
  assert.equal(a['only-b'].state, 'skipped', 'without pick, a required input from a skipped step skips');
  assert.equal(a.choose.state, 'succeeded', JSON.stringify(a.choose.error));
  assert.equal(a.choose.outputs.chosen, 'relay-a');
  assert.deepEqual(a.choose.outputs.considered.map((entry) => [entry.input, entry.ok, entry.why.split(' (')[0]]), [['relay-a', true, 'chosen'], ['build-box', false, 'skipped']]);
  assert.match(a.choose.outputs.reason, /^relay-a: highest mem_avail_mb \(\d+\); left out: build-box \(skipped\)$/);
  const after = h.started.find((ctx) => ctx.step.segment === 'after');
  assert.equal(after.inputs.chosen, 'relay-a');
  assert.equal(after.inputs.value.cpus, a['box-a'].outputs.cpus);

  const b = await h.run('merge', { side: 'b' });
  assert.equal(b['box-a'].state, 'skipped');
  assert.equal(b.choose.outputs.chosen, 'build-box');
  assert.equal(b['only-b'].state, 'running');
});

test('a run where nothing passes: chosen none, the step succeeds, a wire to value gets null and the run goes on', async (t) => {
  const text = MERGE.replace('where: cpus >= 1', 'where: cpus < 0').replace('pipeline: merge', 'pipeline: merge-none');
  const h = setup(t, [text]);
  const steps = await h.run('merge-none', { side: 'a' });
  assert.equal(steps.choose.state, 'succeeded');
  assert.equal(steps.choose.outputs.chosen, 'none');
  assert.equal(steps.choose.outputs.value, null);
  assert.equal(steps.choose.outputs.reason, 'nothing passed; left out: relay-a (where cpus < 0 does not hold), build-box (skipped)');
  const after = h.started.find((ctx) => ctx.step.segment === 'after');
  assert.ok(after, 'the step after the pick started');
  assert.equal(after.inputs.value, null);
  assert.equal(steps.after.state, 'running');
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CALL_LIMITS,
  CALL_PROBLEMS,
  callGraphProblems,
  callKeys,
  callPortProblems,
  callProblems,
  callInputValue,
  callsAdded,
  checkPipelineOutputs,
  isCallProblem,
  modelCalls,
  outputWarnings,
  pipelineOutputPorts,
  runOutputs,
} from './pipeline-calls.mjs';
import { validatePipelineText } from './pipeline-format.mjs';
import { checkPortDef, checkPortValue, portTypeText, portTypesMatch, readSegmentInput, segmentOutputPorts } from './pipeline-ports.mjs';

const helpers = { readInput: readSegmentInput, outputPorts: segmentOutputPorts, checkPortDef, checkPortValue, portTypesMatch, portTypeText };

// A child with one required text input, one optional number, and two outputs.
const CHILD = {
  inputs: [{ name: 'topic', type: 'text' }, { name: 'size', type: 'number', default: 3 }],
  segments: {
    write: { type: 'agent', inputs: { topic: 'inputs.topic' }, outputs: [{ name: 'draft', type: 'text' }, { name: 'score', type: 'number' }] },
  },
  outputs: [{ name: 'draft', type: 'text', from: 'write.draft' }, { name: 'score', type: 'number', from: 'write.score' }],
};

const caller = (segment, more = {}) => ({
  inputs: [{ name: 'topic', type: 'text' }, { name: 'n', type: 'number' }],
  segments: {
    call: { type: 'pipeline', pipeline: 'child', inputs: { topic: 'inputs.topic' }, ...segment },
    after: { type: 'agent', inputs: { text: 'call.draft' } },
    ...more,
  },
});

const heads = (entries) => new Map(Object.entries(entries).map(([key, head]) => [key, { key, state: 'active', ...head }]));
const lookupOf = (map) => (key) => map.get(key) || null;
const codes = (problems) => problems.map((problem) => `${problem.code} ${problem.path.join('.')}`);
const calling = (...keys) => ({ segments: Object.fromEntries(keys.map((key, index) => [`s${index}`, { type: 'pipeline', pipeline: key }])), outputs: [] });

test('calls of a model: per segment, distinct keys, and the keys a save adds', () => {
  const model = { segments: { a: { type: 'pipeline', pipeline: 'x' }, b: { type: 'agent' }, c: { type: 'pipeline', pipeline: 'y' }, d: { type: 'pipeline', pipeline: 'x' }, e: { type: 'pipeline' } } };
  assert.deepEqual(modelCalls(model), [{ segment: 'a', key: 'x' }, { segment: 'c', key: 'y' }, { segment: 'd', key: 'x' }]);
  assert.deepEqual(callKeys(model), ['x', 'y']);
  assert.deepEqual(callsAdded(calling('x'), model), ['y']);
  assert.deepEqual(callsAdded(model, calling('x')), []);
  assert.deepEqual(callsAdded(null, calling('z')), ['z']);
  assert.equal(isCallProblem({ code: 'call_cycle' }), true);
  assert.equal(isCallProblem({ code: 'wire_unknown_port' }), false);
});

test('pipeline outputs: a caller sees them without from; the model check names a bad source', () => {
  assert.deepEqual(pipelineOutputPorts(CHILD), [{ name: 'draft', type: 'text' }, { name: 'score', type: 'number' }]);
  assert.deepEqual(checkPipelineOutputs(CHILD, { helpers }), []);
  const bad = {
    segments: { write: { type: 'agent', outputs: [{ name: 'draft', type: 'text' }] } },
    outputs: [
      { name: 'a', type: 'text', from: 'write' },
      { name: 'b', type: 'text', from: 'nope.draft' },
      { name: 'c', type: 'text', from: 'write.other' },
      { name: 'd', type: 'number', from: 'write.draft' },
      { name: 'd', type: 'text', from: 'write.draft' },
    ],
  };
  assert.deepEqual(codes(checkPipelineOutputs(bad, { helpers })), [
    'output_from outputs.0.from',
    'output_unknown_segment outputs.1.from',
    'output_unknown_port outputs.2.from',
    'output_type outputs.3.from',
    'port_twice outputs.4',
  ]);
  assert.deepEqual(codes(checkPipelineOutputs({ segments: {}, outputs: {} }, { helpers })), ['shape outputs']);
  assert.deepEqual(checkPipelineOutputs({ segments: {} }, { helpers }), []);
});

test('pipeline outputs read from a pipeline segment: shape only without lookup, the child\'s ports with it', () => {
  const model = caller({}, {});
  model.outputs = [{ name: 'out', type: 'number', from: 'call.draft' }, { name: 'gone', type: 'text', from: 'call.nope' }];
  assert.deepEqual(checkPipelineOutputs(model, { helpers }), []);
  const lookup = lookupOf(heads({ child: { model: CHILD } }));
  assert.deepEqual(codes(checkPipelineOutputs(model, { lookup, helpers })), [
    `${CALL_PROBLEMS.outputType} outputs.0.from`,
    `${CALL_PROBLEMS.outputUnknown} outputs.1.from`,
  ]);
});

test('editor warning: an output from a segment only a route starts', () => {
  const model = {
    segments: {
      pick: { type: 'branch', when: [{ if: 'x > 1', then: 'big' }], else: 'small' },
      big: { type: 'agent', outputs: [{ name: 'r', type: 'text' }] },
      small: { type: 'agent', outputs: [{ name: 'r', type: 'text' }] },
    },
    outputs: [{ name: 'r', type: 'text', from: 'big.r' }, { name: 's', type: 'text', required: false, from: 'small.r' }],
  };
  const warnings = outputWarnings(model);
  assert.deepEqual(codes(warnings), ['output_route_target outputs.0.from', 'output_route_target outputs.1.from']);
  assert.match(warnings[0].message, /fails with "output r missing"/);
  assert.match(warnings[1].message, /has no s/);
});

test('run outputs: values of the newest steps, defaults, missing and wrong values', () => {
  const model = {
    outputs: [
      { name: 'draft', type: 'text', from: 'write.draft' },
      { name: 'score', type: 'number', default: 0, from: 'write.score' },
      { name: 'note', type: 'text', required: false, from: 'write.note' },
      { name: 'must', type: 'text', from: 'write.must' },
      { name: 'count', type: 'number', from: 'write.count' },
    ],
  };
  const values = { 'write.draft': 'hello', 'write.count': 'many' };
  const result = runOutputs(model, (segment, port) => values[`${segment}.${port}`], { helpers });
  assert.deepEqual(result.outputs, { draft: 'hello', score: 0 });
  assert.deepEqual(result.missing, ['must']);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0].message, /output count/);
});

test('call ports: a well wired call has no problems', () => {
  const lookup = lookupOf(heads({ child: { model: CHILD } }));
  assert.deepEqual(callPortProblems(caller({}), { lookup, helpers }), []);
  assert.deepEqual(callPortProblems(caller({ inputs: { topic: { value: 'cats' }, size: 'inputs.n' } }), { lookup, helpers }), []);
});

test('call ports: missing, draft and silent children, declared outputs, bad and missing inputs, unknown outputs', () => {
  const map = heads({ child: { model: CHILD }, draft: { state: 'draft', model: CHILD }, silent: { model: { inputs: [], segments: { a: { type: 'agent' } } } } });
  const lookup = lookupOf(map);
  assert.deepEqual(codes(callPortProblems(caller({ pipeline: 'nope' }), { lookup, helpers })), [`${CALL_PROBLEMS.missing} segments.call.pipeline`]);
  assert.deepEqual(codes(callPortProblems(caller({ pipeline: 'draft' }), { lookup, helpers })), [`${CALL_PROBLEMS.childDraft} segments.call.pipeline`]);
  const silent = codes(callPortProblems(caller({ pipeline: 'silent', inputs: {} }), { lookup, helpers }));
  assert.ok(silent.includes(`${CALL_PROBLEMS.childOutputs} segments.call.pipeline`), silent.join());
  assert.deepEqual(codes(callPortProblems(caller({ outputs: [{ name: 'x', type: 'text' }] }), { lookup, helpers })), [`${CALL_PROBLEMS.outputsDeclared} segments.call.outputs`]);
  assert.deepEqual(codes(callPortProblems(caller({ inputs: { topic: 'inputs.n', extra: 'inputs.topic' } }), { lookup, helpers })), [
    `${CALL_PROBLEMS.inputType} segments.call.inputs.topic`,
    `${CALL_PROBLEMS.inputUnknown} segments.call.inputs.extra`,
  ]);
  assert.deepEqual(codes(callPortProblems(caller({ inputs: { size: { value: 'big' } } }), { lookup, helpers })), [
    `${CALL_PROBLEMS.inputType} segments.call.inputs.size`,
    `${CALL_PROBLEMS.inputUnwired} segments.call.inputs`,
  ]);
  const reads = caller({}, { after: { type: 'agent', inputs: { text: 'call.nope', n: { from: 'call.draft', type: 'number' } } } });
  assert.deepEqual(codes(callPortProblems(reads, { lookup, helpers })), [
    `${CALL_PROBLEMS.outputUnknown} segments.after.inputs.text`,
    `${CALL_PROBLEMS.outputType} segments.after.inputs.n`,
  ]);
});

test('call input values: a finite number into text is its text, "true"/"false" into a boolean the boolean; nothing else changes', () => {
  const textPort = { name: 't', type: 'text' };
  const boolPort = { name: 'b', type: 'boolean' };
  assert.equal(callInputValue(textPort, 42), '42');
  assert.equal(callInputValue(textPort, -1.5), '-1.5');
  assert.equal(callInputValue(boolPort, 'true'), true);
  assert.equal(callInputValue(boolPort, 'false'), false);
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, { a: 1 }, ['a'], true]) assert.equal(callInputValue(textPort, value), value);
  for (const value of ['yes', 'True', ' true', 1]) assert.equal(callInputValue(boolPort, value), value);
  assert.equal(callInputValue({ name: 'n', type: 'number' }, '3'), '3');
});

test('call ports: a caller\'s number into a text input and "true"/"false" into a boolean fit; other text, objects and lists do not', () => {
  const child = { ...CHILD, inputs: [...CHILD.inputs, { name: 'on', type: 'boolean', required: false }] };
  const lookup = lookupOf(heads({ child: { model: child } }));
  assert.deepEqual(callPortProblems(caller({ inputs: { topic: { value: 42 }, on: { value: 'true' } } }), { lookup, helpers }), []);
  assert.deepEqual(callPortProblems(caller({ inputs: { topic: 7, on: 'false' } }), { lookup, helpers }), []);
  const yes = callPortProblems(caller({ inputs: { topic: 'cats', on: { value: 'yes' } } }), { lookup, helpers });
  assert.deepEqual(codes(yes), [`${CALL_PROBLEMS.inputType} segments.call.inputs.on`]);
  assert.match(yes[0].message, /expected true or false, got string/);
  for (const value of [{ a: 1 }, ['a']]) {
    const refused = callPortProblems(caller({ inputs: { topic: { value } } }), { lookup, helpers });
    assert.deepEqual(codes(refused), [`${CALL_PROBLEMS.inputType} segments.call.inputs.topic`], JSON.stringify(value));
    assert.match(refused[0].message, /expected text, got/);
  }
});

test('call ports: a pipeline on another relay is refused, by its key or by a relay on the segment', () => {
  const lookup = lookupOf(heads({ child: { model: CHILD } }));
  for (const pipeline of ['relay-a/child', 'child@relay-a', 'relay-a:child']) {
    const problems = callPortProblems(caller({ pipeline }), { lookup, helpers });
    assert.deepEqual(codes(problems), [`${CALL_PROBLEMS.otherRelay} segments.call.pipeline`], pipeline);
    assert.match(problems[0].message, /a pipeline of this relay only/);
  }
  assert.deepEqual(codes(callPortProblems(caller({ executor: { relay: 'relay-a' } }), { lookup, helpers })), [
    `${CALL_PROBLEMS.otherRelay} segments.call.executor.relay`,
  ]);
  const heads1 = heads({ child: { model: CHILD } });
  const refused = callProblems('parent', caller({ executor: { relay: 'relay-a' } }), { heads: heads1, helpers });
  assert.deepEqual(codes(refused), [`${CALL_PROBLEMS.otherRelay} segments.call.executor.relay`]);
});

test('call graph: a call to itself, a cycle through others, and a chain deeper than three levels', () => {
  assert.equal(CALL_LIMITS.levels, 3);
  const self = callGraphProblems('a', calling('a'), heads({}));
  assert.deepEqual(codes(self), [`${CALL_PROBLEMS.cycle} segments.s0.pipeline`]);
  assert.match(self[0].message, /pipeline a calls itself/);

  const loop = callGraphProblems('a', calling('b'), heads({ b: { model: calling('c') }, c: { model: calling('a') } }));
  assert.deepEqual(codes(loop), [`${CALL_PROBLEMS.cycle} segments.s0.pipeline`]);
  assert.match(loop[0].message, /a → b → c → a/);

  // Exactly three levels passes, both ways round.
  const leaf = { model: { segments: {}, outputs: [] } };
  assert.deepEqual(callGraphProblems('a', calling('b'), heads({ b: { model: calling('c') }, c: leaf })), []);
  assert.deepEqual(callGraphProblems('b', calling('c'), heads({ a: { model: calling('b') }, c: leaf })), []);

  // Four levels: below, above (active callers) and across.
  const below = callGraphProblems('a', calling('b'), heads({ b: { model: calling('c') }, c: { model: calling('d') }, d: leaf }));
  assert.deepEqual(codes(below), [`${CALL_PROBLEMS.tooDeep} segments.s0.pipeline`]);
  assert.match(below[0].message, /a → b → c → d has 4 levels/);
  const above = callGraphProblems('c', calling('d'), heads({ a: { model: calling('b') }, b: { model: calling('c') }, d: leaf }));
  assert.match(above[0].message, /a → b → c → d/);
  // A draft caller does not count until it is made active.
  assert.deepEqual(callGraphProblems('c', calling('d'), heads({ a: { state: 'draft', model: calling('b') }, b: { model: calling('c') }, d: leaf })), []);
});

test('call graph: 32 layers of drafts that each call both of the next layer are walked at once, and still too deep', () => {
  const layers = 32;
  const entries = {};
  for (let layer = 0; layer < layers; layer += 1) {
    for (const side of ['l', 'r']) {
      entries[`${side}${layer}`] = { state: 'draft', model: layer + 1 < layers ? calling(`l${layer + 1}`, `r${layer + 1}`) : { segments: {}, outputs: [] } };
    }
  }
  // Drafts above call back into the layers too: the callers' side counts active ones only.
  entries.top = { state: 'draft', model: calling('a') };
  const started = performance.now();
  const found = callGraphProblems('a', calling('l0', 'r0'), heads(entries));
  assert.ok(performance.now() - started < 250, `took ${performance.now() - started} ms`);
  assert.deepEqual(codes(found), [`${CALL_PROBLEMS.tooDeep} segments.s0.pipeline`]);
  assert.match(found[0].message, /^the call chain a → l0 → l1 → l2 → l3 has at least 5 levels/);
});

test('the file: a pipeline segment and the pipeline\'s outputs are checked for their shape; the child\'s ports wait for the save', () => {
  const file = (...body) => ['---', 'pipeline: top', 'version: 1', 'inputs:', '  - { name: topic, type: text }', ...body, '---', ''].join('\n');
  const good = validatePipelineText(file(
    'segments:',
    '  call: { type: pipeline, pipeline: child, inputs: { topic: inputs.topic } }',
    '  after: { type: agent, inputs: { text: call.draft }, outputs: [{ name: done, type: text }] }',
    'outputs:',
    '  - { name: draft, type: text, from: call.draft }',
    '  - { name: done, type: text, from: after.done }',
  ));
  assert.deepEqual(good.problems, []);
  assert.deepEqual(callKeys(good.model), ['child']);

  const bad = validatePipelineText(file(
    'segments:',
    '  call: { type: pipeline, pipeline: Not_A_Key }',
    '  after: { type: agent, outputs: [{ name: done, type: text }] }',
    'outputs:',
    '  - { name: done, type: number, from: after.done }',
    '  - { name: gone, type: text, from: nope.x }',
  ));
  assert.deepEqual(bad.problems.map((problem) => problem.code), ['property_value', 'output_type', 'output_unknown_segment']);
  assert.ok(bad.problems.every((problem) => Number.isInteger(problem.line)));
});

test('call problems of a save: ports first, then the graph; the pipeline itself counts as a draft', () => {
  const map = heads({ child: { model: CHILD } });
  assert.deepEqual(callProblems('top', caller({}), { heads: map, helpers }), []);
  const self = codes(callProblems('top', { segments: { me: { type: 'pipeline', pipeline: 'top' } }, outputs: [] }, { heads: map, helpers }));
  assert.deepEqual(self, [`${CALL_PROBLEMS.childDraft} segments.me.pipeline`, `${CALL_PROBLEMS.cycle} segments.me.pipeline`]);
});

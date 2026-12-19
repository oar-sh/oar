import test from 'node:test';
import assert from 'node:assert/strict';

import { compareItemKeys, fanoutPlan, fanoutWarnings, itemKeyOf, readItemKey } from './pipeline-fanout.mjs';
import { parsePipelineText, validatePipelineText } from './pipeline-format.mjs';
import { checkPipelineModel, readSegmentInput, segmentOutputPorts } from './pipeline-ports.mjs';

const text = (...segments) => [
  '---',
  'pipeline: fan',
  'version: 1',
  'inputs:',
  '  - { name: refs, type: list, items: { type: image, constraints: { maxBytes: 100 } } }',
  '  - { name: one, type: text }',
  'segments:',
  ...segments.map((line) => `  ${line}`),
  '---',
  '',
].join('\n');

// The plan's S13.2 example, with typed ports.
const EXAMPLE = [
  'split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 4 }',
  'sheet: { type: agent, inputs: { ref: split.item, at: split.index }, outputs: [{ name: image, type: image }] }',
  'check: { type: check, inputs: { sheet: sheet.image }, failure: { retries: 1, then: sheet } }',
  'collect: { type: join, fanout: split, inputs: { sheets: sheet.image } }',
  'pack: { type: agent, inputs: { sheets: collect.sheets } }',
];

const modelOf = (...segments) => {
  const parsed = parsePipelineText(text(...segments));
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  return parsed.model;
};
const codes = (model) => checkPipelineModel(model).map((problem) => `${problem.code} ${problem.path.join('.')}`);

test('item keys: made, read back and ordered by index', () => {
  assert.equal(itemKeyOf('split', 3), 'split#3');
  assert.equal(itemKeyOf('inner', 0, 'split#3'), 'split#3/inner#0');
  assert.deepEqual(readItemKey('split#12'), { fanout: 'split', index: 12 });
  assert.deepEqual(readItemKey('split#3/inner#0'), { fanout: 'inner', index: 0 });
  assert.equal(readItemKey(''), null);
  assert.equal(readItemKey('split#x'), null);
  assert.deepEqual(['split#10', 'split#2', '', 'split#1'].sort(compareItemKeys), ['', 'split#1', 'split#2', 'split#10']);
});

test('the example: a body up to its join, no problems', () => {
  const model = modelOf(...EXAMPLE);
  assert.deepEqual(checkPipelineModel(model), []);
  const plan = fanoutPlan(model, readSegmentInput);
  assert.deepEqual([...plan.fanouts.get('split').body].sort(), ['check', 'sheet']);
  assert.deepEqual(plan.fanouts.get('split').joins, ['collect']);
  assert.equal(plan.joinOf.get('collect'), 'split');
  assert.equal(plan.bodyOf.has('pack'), false);
});

test('derived ports: item from list<image>, the join\'s list<T>, dropped and skipped', () => {
  const model = modelOf(...EXAMPLE);
  assert.deepEqual(segmentOutputPorts(model.segments.split, model), [
    { type: 'image', constraints: { maxBytes: 100 }, name: 'item' },
    { name: 'index', type: 'number' },
  ]);
  assert.deepEqual(segmentOutputPorts(model.segments.collect, model), [
    { name: 'sheets', type: 'list', items: { type: 'image' } },
    { name: 'dropped', type: 'list', items: { type: 'number' } },
    { name: 'skipped', type: 'list', items: { type: 'number' } },
  ]);
  // Without the model: the fixed ports only.
  assert.deepEqual(segmentOutputPorts(model.segments.split).map((port) => `${port.name}:${port.type}`), ['item:json', 'index:number']);
  assert.deepEqual(segmentOutputPorts(model.segments.collect).map((port) => port.name), ['dropped', 'skipped']);
});

test('a wire is checked against the derived types', () => {
  const model = modelOf(
    'split: { type: fanout, inputs: { items: inputs.refs } }',
    'sheet: { type: agent, inputs: { ref: { from: split.item, type: text } } }',
    'collect: { type: join, fanout: split, inputs: { refs: sheet.done } }',
    'after: { type: agent, inputs: { all: { from: collect.refs, type: list, items: { type: number } } } }',
  );
  const found = codes(model);
  assert.ok(found.includes('wire_type segments.sheet.inputs.ref'), found.join('\n'));
  assert.ok(found.includes('wire_unknown_port segments.collect.inputs.refs'), found.join('\n'));
});

test('the count of a fanout is no port: a wire to it is refused (FANOUT ruling 4)', () => {
  const model = modelOf(...EXAMPLE, 'tail: { type: agent, inputs: { n: split.count } }');
  assert.deepEqual(codes(model), ['wire_unknown_port segments.tail.inputs.n']);
});

test('items must be one list input', () => {
  assert.deepEqual(codes(modelOf(
    'split: { type: fanout, inputs: { items: inputs.one } }',
    'sheet: { type: agent, inputs: { ref: split.item } }',
    'collect: { type: join, fanout: split, inputs: { r: sheet.x } }',
  )).filter((line) => line.startsWith('fanout')), ['fanout_items_list segments.split.inputs.items']);
  assert.deepEqual(codes(modelOf(
    'split: { type: fanout, inputs: { other: inputs.refs } }',
    'sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: x, type: text }] }',
    'collect: { type: join, fanout: split, inputs: { r: sheet.x } }',
  )), ['fanout_items_list segments.split.inputs.other', 'fanout_items_list segments.split']);
});

test('exactly one join per fanout and one fanout per join', () => {
  assert.deepEqual(codes(modelOf(
    'split: { type: fanout, inputs: { items: inputs.refs } }',
    'sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: x, type: text }] }',
  )), ['fanout_join segments.split']);
  assert.deepEqual(codes(modelOf(
    'split: { type: fanout, inputs: { items: inputs.refs } }',
    'sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: x, type: text }] }',
    'one: { type: join, fanout: split, inputs: { r: sheet.x } }',
    'two: { type: join, fanout: split, inputs: { r: sheet.x } }',
  )), ['fanout_join segments.split']);
  assert.deepEqual(codes(modelOf(
    'plain: { type: agent, outputs: [{ name: x, type: text }] }',
    'collect: { type: join, fanout: plain, inputs: { r: plain.x } }',
  )), ['fanout_join segments.collect.fanout']);
  // A join without its fanout key is a property problem.
  const missing = codes(modelOf('collect: { type: join }'));
  assert.ok(missing.includes('property_missing segments.collect'), missing.join('\n'));
});

test('a join input reads a body port', () => {
  assert.deepEqual(codes(modelOf(
    'before: { type: agent, outputs: [{ name: y, type: text }] }',
    'split: { type: fanout, inputs: { items: inputs.refs } }',
    'sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: x, type: text }] }',
    'collect: { type: join, fanout: split, inputs: { r: sheet.x, y: before.y, raw: inputs.one } }',
  )), ['join_input_not_body segments.collect.inputs.y', 'join_input_not_body segments.collect.inputs.raw']);
});

test('wire_out_of_fanout: a body port read outside the body, and a body reading its join', () => {
  const outside = codes(modelOf(
    ...EXAMPLE,
    'other: { type: fanout, inputs: { items: inputs.refs } }',
    'osheet: { type: agent, inputs: { ref: other.item }, outputs: [{ name: x, type: text }] }',
    'ojoin: { type: join, fanout: other, inputs: { x: osheet.x, stolen: sheet.image } }',
  ));
  assert.ok(outside.includes('wire_out_of_fanout segments.ojoin.inputs.stolen'), outside.join('\n'));
  const own = codes(modelOf(
    'split: { type: fanout, inputs: { items: inputs.refs } }',
    'sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: x, type: text }] }',
    'collect: { type: join, fanout: split, inputs: { r: sheet.x } }',
    'late: { type: agent, inputs: { at: split.index, all: collect.r } }',
  ));
  assert.ok(own.includes('wire_out_of_fanout segments.late.inputs.all'), own.join('\n'));
});

test('route_into_fanout: routes stay in their body, none come in from outside', () => {
  const out = codes(modelOf(
    'before: { type: agent, outputs: [{ name: y, type: text }] }',
    'split: { type: fanout, inputs: { items: inputs.refs } }',
    'sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: x, type: text }], failure: { retries: 1, then: before } }',
    'pick: { type: branch, inputs: { x: sheet.x }, when: [{ if: "x == 1", then: sheet }], else: pack }',
    'collect: { type: join, fanout: split, inputs: { r: sheet.x } }',
    'pack: { type: agent, inputs: { all: collect.r } }',
    'gate: { type: owner_gate, inputs: { all: collect.r }, options: [redo], on: { redo: sheet } }',
  ));
  assert.deepEqual(out.filter((line) => line.startsWith('route_into_fanout')), [
    'route_into_fanout segments.sheet.failure.then',
    'route_into_fanout segments.pick.else',
    'route_into_fanout segments.gate.on.redo',
  ]);
  // A route inside one body is fine.
  assert.deepEqual(codes(modelOf(
    'split: { type: fanout, inputs: { items: inputs.refs } }',
    'sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: x, type: text }] }',
    'review: { type: check, inputs: { x: sheet.x }, failure: { retries: 1, then: sheet } }',
    'collect: { type: join, fanout: split, inputs: { r: sheet.x } }',
  )), []);
});

test('no fanout inside a body in 0.9.45', () => {
  const out = codes(modelOf(
    'split: { type: fanout, inputs: { items: inputs.refs } }',
    'sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: parts, type: list, items: { type: text } }] }',
    'inner: { type: fanout, inputs: { items: sheet.parts } }',
    'part: { type: agent, inputs: { p: inner.item }, outputs: [{ name: x, type: text }] }',
    'innerjoin: { type: join, fanout: inner, inputs: { r: part.x } }',
    'collect: { type: join, fanout: split, inputs: { r: sheet.parts } }',
  ));
  assert.ok(out.includes('fanout_nested segments.inner'), out.join('\n'));
});

test('the text check reports fanout problems with their lines and keeps them off active', () => {
  const checked = validatePipelineText(text(
    'split: { type: fanout, inputs: { items: inputs.refs } }',
    'sheet: { type: agent, inputs: { ref: split.item } }',
  ));
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.problems.map((problem) => [problem.code, problem.line]), [['fanout_join', 8]]);
});

test('property bounds: max_parallel 1-16, max_items 1-1000, run.max_steps 1-16', () => {
  const model = modelOf(
    'split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 17, max_items: 0 }',
    'sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: x, type: text }] }',
    'collect: { type: join, fanout: split, inputs: { r: sheet.x } }',
  );
  model.run = { max_steps: 0 };
  assert.deepEqual(codes(model), [
    'property_value run.max_steps',
    'property_value segments.split.max_parallel',
    'property_value segments.split.max_items',
  ]);
});

test('editor warnings: max_parallel over max_steps, a join reading a route target, gate cards over max_parallel', () => {
  const model = modelOf(
    'split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 8, max_items: 20 }',
    'pick: { type: branch, inputs: { r: split.item }, when: [{ if: "r exists", then: big }], else: gate }',
    'big: { type: agent, inputs: { r: split.item }, outputs: [{ name: x, type: text }] }',
    'gate: { type: owner_gate, inputs: { r: split.item }, options: [ok] }',
    'collect: { type: join, fanout: split, inputs: { xs: big.x } }',
  );
  model.run = { max_steps: 4 };
  assert.deepEqual(fanoutWarnings(model, readSegmentInput).map((warning) => `${warning.code} ${warning.path.join('.')}`), [
    'fanout_parallel_over_steps segments.split.max_parallel',
    'fanout_gate_cards segments.split',
    'join_reads_route_target segments.collect.inputs.xs',
  ]);
  // Warnings never block: the model check has no problem here.
  assert.deepEqual(checkPipelineModel(model), []);
  assert.deepEqual(fanoutWarnings(modelOf(...EXAMPLE), readSegmentInput), []);
});

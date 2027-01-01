import test from 'node:test';
import assert from 'node:assert/strict';

import { RESERVED_SEGMENT_KEYS as SHARED_RESERVED, SEGMENT_KEY_RE as SHARED_KEY_RE, parsePipelineText } from '../../../shared/pipeline-format.mjs';
import { fanoutPlan } from '../../../shared/pipeline-fanout.mjs';
import { PORT_NAME_RE as SHARED_PORT_NAME_RE, listItemPort as sharedListItemPort, portTypesMatch as sharedPortTypesMatch, readSegmentInput } from '../../../shared/pipeline-ports.mjs';
import { checkPipelineDraft, pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { hasPermanentExecutor as engineHasPermanentExecutor } from '../../services/pipeline-engine.mjs';
import { tEn } from './i18n-test-helper.mjs';
import {
  INPUTS_NODE,
  PORT_NAME_RE,
  RESERVED_SEGMENT_KEYS,
  SEGMENT_KEY_RE,
  addSegment,
  arrangedPositions,
  checkWire,
  connectWire,
  controlKeyProblem,
  disconnectWire,
  edgesOf,
  fanoutFrames,
  getAt,
  removeControl,
  renameControl,
  hasPermanentExecutor,
  layoutOf,
  listItemPort,
  moveNode,
  newSegmentKey,
  portTypesMatch,
  problemsByNode,
  removeSegment,
  renameSegment,
  segmentInputPorts,
  segmentKeyProblem,
  segmentOutputPorts,
  setAt,
  withAutoLayout,
} from './pipeline-model-edit.mjs';

// The editor's model operations, and that what they make is a file the
// relay reads back as the same model (checkPipelineDraft, the check route).

const schema = JSON.parse(JSON.stringify(pipelineSchema()));
const lines = (...parts) => parts.join('\n');
const TEXT = lines(
  '---',
  '# the demo pipeline',
  'pipeline: demo',
  'title: Demo',
  'version: 1',
  'inputs:',
  '  - { name: id, type: text }',
  '  - { name: refs, type: folder }',
  'segments:',
  '  design:',
  '    type: agent',
  '    inputs: { id: inputs.id, refs: { from: inputs.refs, type: folder } }',
  '    outputs: [{ name: board, type: image }, { name: facts, type: json }]',
  '  review:',
  '    type: check',
  '    inputs: { board: { from: design.board, type: image } }',
  '  gate:',
  '    type: owner_gate',
  '    inputs: { board: design.board }',
  '    options: [approve, redo]',
  '    on: { redo: design }',
  '    failure: { then: design }',
  '---',
  '',
  '## design',
  '',
  'Draw {{inputs.id}}.',
  '',
);
const MODEL = parsePipelineText(TEXT).model;

/** The model written as a file over TEXT and read back: its errors and problems, and the model. */
function roundTrip(model) {
  const result = checkPipelineDraft({ model, base: TEXT });
  assert.deepEqual(result.errors, [], JSON.stringify(result.errors));
  return result;
}

test('the mirrored rules equal shared/ (the browser cannot import it)', () => {
  assert.equal(SEGMENT_KEY_RE.source, SHARED_KEY_RE.source);
  assert.equal(PORT_NAME_RE.source, SHARED_PORT_NAME_RE.source);
  assert.deepEqual([...RESERVED_SEGMENT_KEYS], [...SHARED_RESERVED]);
  const ports = [
    { type: 'text' }, { type: 'image' }, { type: 'list' }, { type: 'list', items: 'image' }, { type: 'list', items: { type: 'text' } },
    { type: 'list', constraints: { items: { type: 'image' } } }, { type: 'list', items: { type: 'list', items: 'text' } }, { type: 'list', items: { type: 'list', items: 'json' } },
  ];
  for (const a of ports) {
    assert.deepEqual(listItemPort(a), sharedListItemPort(a), JSON.stringify(a));
    for (const b of ports) assert.equal(portTypesMatch(a, b), sharedPortTypesMatch(a, b), `${JSON.stringify(a)} → ${JSON.stringify(b)}`);
  }
});

test('fanoutFrames gives the bodies of shared fanoutPlan, in file order, with the join', () => {
  const fan = parsePipelineText(lines(
    '---',
    'pipeline: fan',
    'version: 1',
    'inputs:',
    '  - { name: refs, type: list, items: { type: text } }',
    'segments:',
    '  first: { type: agent, outputs: [{ name: x, type: text }] }',
    '  split: { type: fanout, inputs: { items: inputs.refs } }',
    '  check: { type: check, inputs: { s: sheet.out } }',
    '  sheet: { type: agent, inputs: { ref: split.item, x: first.x }, outputs: [{ name: out, type: text }] }',
    '  pick: { type: branch, inputs: { at: split.index }, when: [{ if: "at > 0", then: sheet }] }',
    '  plain: { type: agent, inputs: { n: split.count } }',
    '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
    '  after: { type: agent, inputs: { outs: collect.outs } }',
    '  other: { type: fanout, inputs: { items: inputs.refs } }',
    '  stray: { type: join, inputs: { xs: { from: other.item } } }',
    '---',
    '',
  )).model;
  const shared = fanoutPlan(fan, readSegmentInput).fanouts;
  for (const model of [fan, MODEL, {}, { segments: { a: null } }]) {
    const frames = fanoutFrames(model);
    assert.deepEqual(frames.map((frame) => frame.fanout), [...fanoutPlan(model, readSegmentInput).fanouts.keys()]);
    for (const frame of frames) assert.deepEqual(new Set(frame.body), fanoutPlan(model, readSegmentInput).fanouts.get(frame.fanout).body);
  }
  // A join never sits in a body; a segment reading another port of the fanout is not in it.
  assert.deepEqual(fanoutFrames(fan), [
    { fanout: 'split', body: ['check', 'sheet', 'pick'], join: 'collect' },
    { fanout: 'other', body: [], join: null },
  ]);
  assert.deepEqual([...shared.get('split').body].sort(), ['check', 'pick', 'sheet']);
});

test('ports: the inputs of a segment, its fixed and declared outputs', () => {
  assert.deepEqual(segmentInputPorts(MODEL.segments.design).map((port) => [port.name, port.type || '', port.source.kind]), [['id', '', 'input'], ['refs', 'folder', 'input']]);
  assert.deepEqual(segmentOutputPorts(MODEL.segments.review, schema).map((port) => [port.name, port.type, !!port.fixed]), [['verdict', 'json', true]]);
  assert.deepEqual(segmentOutputPorts(MODEL.segments.design, schema).map((port) => port.name), ['board', 'facts']);
});

test('edges: wires from inputs and segments, routes from on: and failure.then', () => {
  const edges = edgesOf(MODEL).map((edge) => (edge.kind === 'wire'
    ? `wire ${edge.from.node}.${edge.from.port}>${edge.to.node}.${edge.to.port}`
    : `route ${edge.from.node}>${edge.to.node} ${edge.label}`));
  assert.deepEqual(edges, [
    'wire inputs.id>design.id',
    'wire inputs.refs>design.refs',
    'wire design.board>review.board',
    'wire design.board>gate.board',
    'route gate>design redo',
    `route gate>design ${tEn('pipelineEditor.route.onFailure')}`,
  ]);
});

test('checkWire refuses a wrong type with the reason, a self wire, a cycle and an unknown port', () => {
  const wrong = checkWire(MODEL, schema, { node: 'design', port: 'facts' }, { node: 'review', port: 'board' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.reason, tEn('pipelineEditor.wire.typeMismatch', { input: 'board', segment: 'review', wants: 'image', source: 'design.facts', gives: 'json' }));
  assert.match(checkWire(MODEL, schema, { node: 'design', port: 'board' }, { node: 'design' }).reason, /cannot feed itself/);
  assert.match(checkWire(MODEL, schema, { node: 'review', port: 'verdict' }, { node: 'design' }).reason, /cycle/);
  assert.match(checkWire(MODEL, schema, { node: 'design', port: 'nope' }, { node: 'gate' }).reason, /has no output nope/);
  assert.match(checkWire(MODEL, schema, { node: 'design', port: 'board' }, { node: INPUTS_NODE }).reason, /into a segment/);
  // An untyped (short form) input takes anything.
  assert.equal(checkWire(MODEL, schema, { node: 'design', port: 'facts' }, { node: 'gate', port: 'board' }).ok, true);
});

test('connectWire: onto a segment adds a free input; onto a long form keeps its facts', () => {
  const added = connectWire(MODEL, schema, { node: 'design', port: 'facts' }, { node: 'gate' });
  assert.equal(added.segments.gate.inputs.facts, 'design.facts');
  const again = connectWire(added, schema, { node: 'design', port: 'facts' }, { node: 'gate' });
  assert.equal(again.segments.gate.inputs.facts2, 'design.facts');
  const long = connectWire(MODEL, schema, { node: INPUTS_NODE, port: 'refs' }, { node: 'design', port: 'refs' });
  assert.deepEqual(long.segments.design.inputs.refs, { type: 'folder', from: 'inputs.refs' });
  assert.throws(() => connectWire(MODEL, schema, { node: 'design', port: 'facts' }, { node: 'review', port: 'board' }), /takes image/);
  assert.equal(MODEL.segments.gate.inputs.facts, undefined, 'the model given stays as it was');
  const { model, problems } = roundTrip(added);
  assert.equal(model.segments.gate.inputs.facts, 'design.facts');
  assert.deepEqual(problems, []);
});

test('disconnectWire: a short form goes, a typed long form stays without from', () => {
  const short = disconnectWire(MODEL, 'gate', 'board');
  assert.equal(short.segments.gate.inputs, undefined);
  const long = disconnectWire(MODEL, 'review', 'board');
  assert.deepEqual(long.segments.review.inputs.board, { type: 'image' });
  // A typed input without a source is a problem the editor shows.
  const { problems } = roundTrip(long);
  assert.deepEqual(problems.map((problem) => problem.code), ['input_unwired']);
});

test('addSegment: a free key, its required properties, a place on the canvas, a file that reads', () => {
  assert.equal(newSegmentKey(MODEL, 'owner_gate'), 'owner-gate');
  assert.equal(newSegmentKey(MODEL, 'check'), 'check');
  const { model, key } = addSegment(MODEL, schema, 'script', [120.4, 300]);
  assert.equal(key, 'script');
  assert.deepEqual(model.segments.script, { type: 'script', command: ['command'] });
  assert.deepEqual(model.layout.script, [120, 300]);
  const gate = addSegment(model, schema, 'owner_gate');
  assert.deepEqual(gate.model.segments['owner-gate'], { type: 'owner_gate', options: ['ok'] });
  assert.ok(Array.isArray(gate.model.layout['owner-gate']));
  const http = addSegment(gate.model, schema, 'http').model;
  // A fanout and a join come as a wired pair (the editor adds both from the
  // palette); alone each is a draft problem the editor shows.
  // A wait_control takes the first control the pipeline declares; with none
  // it names none yet, a draft problem the editor shows.
  for (const type of schema.segmentTypes.filter((name) => name !== 'fanout' && name !== 'join' && name !== 'wait_control' && name !== 'pick' && name !== 'maintainer_gate' && name !== 'relay_reboot')) {
    const { problems } = roundTrip(addSegment(http, schema, type).model);
    assert.deepEqual(problems, [], `a new ${type} segment has no problems`);
  }
  // A maintainer_gate needs the pipeline's maintainer named: a draft problem the editor shows.
  assert.deepEqual(roundTrip(addSegment(http, schema, 'maintainer_gate').model).problems.map(({ code }) => code), ['maintainer_gate_unnamed']);
  // A relay_reboot has no hold_id until the gate's output is wired: a draft problem the editor shows.
  assert.deepEqual(roundTrip(addSegment(http, schema, 'relay_reboot').model).problems.map(({ code }) => code), ['property_missing']);
  // A pick has no candidates until they are wired: a draft problem the editor shows.
  assert.deepEqual(roundTrip(addSegment(http, schema, 'pick').model).problems.map(({ code, message }) => ({ code, message })), [
    { code: 'property_missing', message: 'segment pick: a pick needs at least one input: the candidates it chooses from' },
  ]);
  assert.deepEqual(roundTrip(addSegment(http, schema, 'wait_control').model).problems.map((problem) => problem.code), ['property_missing']);
  const switched = addSegment({ ...http, controls: { window: { type: 'switch', title: 'Maintenance window' } } }, schema, 'wait_control').model;
  assert.deepEqual(switched.segments['wait-control'], { type: 'wait_control', control: 'window' });
  assert.deepEqual(roundTrip(switched).problems, []);
  assert.deepEqual(roundTrip(addSegment(http, schema, 'fanout').model).problems.map((problem) => problem.code), ['fanout_items_list', 'fanout_join']);
  // A join alone names no fanout: these two problems and no other.
  assert.deepEqual(roundTrip(addSegment(http, schema, 'join').model).problems.map(({ code, message, path }) => ({ code, message, path })), [
    { code: 'property_missing', message: 'segment join: fanout is required', path: ['segments', 'join'] },
    { code: 'fanout_join', message: 'segment join: fanout must name a fanout segment', path: ['segments', 'join', 'fanout'] },
  ]);
});

test('removeSegment: its wires and the routes to it go, and the counts are answered', () => {
  const { model, wires, routes } = removeSegment(MODEL, 'design');
  assert.equal(wires, 2);
  assert.equal(routes, 2);
  assert.deepEqual(Object.keys(model.segments), ['review', 'gate']);
  assert.deepEqual(model.segments.review.inputs, { board: { type: 'image' } });
  assert.equal(model.segments.gate.inputs, undefined);
  assert.equal(model.segments.gate.on, undefined);
  assert.equal(model.segments.gate.failure, undefined);
  assert.ok(MODEL.segments.design, 'the model given stays as it was');
  const { problems } = roundTrip(model);
  assert.deepEqual(problems.map((problem) => problem.code), ['input_unwired']);
});

test('renameSegment: wires, routes and layout follow; the order of segments stays', () => {
  const placed = moveNode(MODEL, 'design', [10, 20]);
  const renamed = renameSegment(placed, 'design', 'draw');
  assert.deepEqual(Object.keys(renamed.segments), ['draw', 'review', 'gate']);
  assert.deepEqual(renamed.segments.review.inputs.board, { from: 'draw.board', type: 'image' });
  assert.equal(renamed.segments.gate.inputs.board, 'draw.board');
  assert.deepEqual(renamed.segments.gate.on, { redo: 'draw' });
  assert.deepEqual(renamed.segments.gate.failure, { then: 'draw' });
  assert.deepEqual(renamed.layout, { draw: [10, 20] });
  assert.equal(renamed.segments.draw.prompt, 'Draw {{inputs.id}}.');
  const { model, problems, text } = roundTrip(renamed);
  assert.deepEqual(problems, []);
  assert.match(text, /^## draw$/m);
  assert.equal(model.segments.draw.prompt, 'Draw {{inputs.id}}.');
  assert.equal(segmentKeyProblem(MODEL, 'design', 'gate'), tEn('pipelineEditor.key.segmentTaken', { key: 'gate' }));
  assert.match(segmentKeyProblem(MODEL, 'design', 'inputs'), /cannot name a segment/);
  assert.match(segmentKeyProblem(MODEL, 'design', 'bad key'), /Letters, digits/);
  assert.throws(() => renameSegment(MODEL, 'design', 'gate'), /named gate already/);
});

test('renameSegment and removeSegment carry the header\'s finally: with the segment', () => {
  const cleaned = setAt(MODEL, ['finally'], 'design');
  const renamed = renameSegment(cleaned, 'design', 'draw');
  assert.equal(renamed.finally, 'draw');
  assert.deepEqual(roundTrip(renamed).problems, []);
  assert.equal(renameSegment(cleaned, 'review', 'look').finally, 'design', 'another rename leaves it');

  const removed = removeSegment(cleaned, 'design');
  assert.equal(removed.model.finally, undefined);
  assert.equal(removed.routes, 3, 'the finally: reference counts with the routes');
  assert.ok(!roundTrip(removed.model).problems.some((problem) => problem.code === 'segment_unknown'));
  assert.equal(removeSegment(cleaned, 'review').model.finally, 'design');
});

test('setAt and getAt: set, remove, and empty maps above it go (not a segment)', () => {
  let model = setAt(MODEL, ['executor', 'kind'], 'temporary');
  assert.equal(getAt(model, ['executor', 'kind']), 'temporary');
  model = setAt(model, ['executor', 'kind'], undefined);
  assert.equal(model.executor, undefined);
  model = setAt(model, ['segments', 'gate', 'failure', 'then'], undefined);
  assert.equal(model.segments.gate.failure, undefined);
  model = setAt(model, ['segments', 'gate', 'on', 'redo'], undefined);
  assert.equal(model.segments.gate.on, undefined);
  assert.ok(model.segments.gate, 'the segment stays');
  assert.equal(getAt(MODEL, ['executor', 'kind']), undefined);
  assert.deepEqual(setAt(MODEL, ['nothing', 'here'], undefined), MODEL); // i18n-ignore: a path in the model
});

test('layout: with no positions the pipeline is arranged; given positions are kept', () => {
  const { positions, placed } = layoutOf(MODEL);
  assert.equal(placed, true);
  assert.deepEqual(positions, arrangedPositions(MODEL));
  assert.deepEqual(positions.get(INPUTS_NODE), [40, positions.get(INPUTS_NODE)[1]]);
  assert.ok(positions.get(INPUTS_NODE)[0] < positions.get('design')[0]);
  assert.ok(positions.get('design')[0] < positions.get('review')[0]);
  assert.equal(positions.get('review')[0], positions.get('gate')[0], 'review and gate share the column after design');
  const laid = withAutoLayout(MODEL);
  assert.deepEqual(Object.keys(laid.layout).sort(), [INPUTS_NODE, 'design', 'gate', 'review'].sort());
  assert.equal(withAutoLayout(laid), laid, 'a full layout stays');
  const { model, problems } = roundTrip(laid);
  assert.deepEqual(problems, []);
  assert.deepEqual(model.layout.design, laid.layout.design);
  const moved = moveNode(laid, 'design', [900, 700]);
  assert.deepEqual(layoutOf(moved).positions.get('design'), [900, 700], 'a hand-placed position is not arranged away');
});

test('problemsByNode: by the segment a path names, the rest the pipeline\'s', () => {
  const byNode = problemsByNode([
    { message: 'a', path: ['segments', 'gate', 'inputs', 'x'] },
    { message: 'b', path: ['inputs', 0] },
    { message: 'c', path: ['segments', 'gate'] },
    { message: 'd' },
  ]);
  assert.deepEqual([...byNode.keys()], ['gate', '']);
  assert.deepEqual(byNode.get('gate').map((p) => p.message), ['a', 'c']);
  assert.deepEqual(byNode.get('').map((p) => p.message), ['b', 'd']);
});

test('hasPermanentExecutor: the pipeline\'s or a segment\'s executor, as the engine reads it', () => {
  const permanent = { kind: 'permanent', session: 'conv-1' };
  const models = [
    [{ executor: permanent, segments: { a: { type: 'agent' } } }, true],
    [{ executor: { kind: 'temporary' }, segments: { a: { type: 'agent' }, b: { type: 'agent', executor: permanent } } }, true],
    [{ executor: { kind: 'temporary' }, segments: { a: { type: 'agent', executor: { kind: 'spawned' } } } }, false],
    [{ segments: { a: null, b: 'text', c: [permanent] } }, false],
    [{ segments: [{ executor: permanent }] }, false],
    [{ executor: 'permanent' }, false],
    [null, false],
  ];
  for (const [model, expected] of models) {
    assert.equal(hasPermanentExecutor(model), expected, JSON.stringify(model));
    assert.equal(engineHasPermanentExecutor(model), expected, `engine: ${JSON.stringify(model)}`);
  }
});

test('renameControl: the key keeps its place; the gate and the wires follow; a taken or bad key is refused', () => {
  const model = {
    pipeline: 'demo',
    controls: { window: { type: 'switch', title: 'Maintenance window' }, reviewer: { type: 'switch' } },
    segments: {
      hold: { type: 'wait_control', control: 'window' },
      other: { type: 'wait_control', control: 'reviewer' },
      work: { type: 'script', command: ['python', 'a.py'], inputs: { open: 'controls.window', long: { from: 'controls.window', required: false }, keep: 'controls.reviewer' } },
    },
  };
  assert.equal(controlKeyProblem(model, 'window', 'reviewer'), tEn('pipelineEditor.key.controlTaken', { key: 'reviewer' }));
  assert.match(controlKeyProblem(model, 'window', 'bad key'), /Letters, digits/);
  assert.equal(controlKeyProblem(model, 'window', 'window'), '');
  assert.equal(controlKeyProblem(model, '', 'fresh'), '');
  assert.throws(() => renameControl(model, 'window', 'reviewer'), /already/);
  const next = renameControl(model, 'window', 'maintenance');
  assert.deepEqual(Object.keys(next.controls), ['maintenance', 'reviewer']);
  assert.equal(next.controls.maintenance.title, 'Maintenance window');
  assert.equal(next.segments.hold.control, 'maintenance');
  assert.equal(next.segments.other.control, 'reviewer');
  assert.deepEqual(next.segments.work.inputs, { open: 'controls.maintenance', long: { from: 'controls.maintenance', required: false }, keep: 'controls.reviewer' });
  assert.equal(model.segments.hold.control, 'window', 'the model is not mutated');
  assert.deepEqual(renameControl(model, 'gone', 'x'), model, 'an unknown key changes nothing');
});

test('removeControl: the entry, its wires and its gates\' control go; the other control stays', () => {
  const model = {
    pipeline: 'demo',
    controls: { window: { type: 'switch' }, reviewer: { type: 'switch' } },
    segments: {
      hold: { type: 'wait_control', control: 'window', wait_for: 'on' },
      other: { type: 'wait_control', control: 'reviewer' },
      work: { type: 'script', command: ['python', 'a.py'], inputs: { open: 'controls.window', typed: { from: 'controls.window', type: 'boolean' }, keep: 'controls.reviewer' } },
      only: { type: 'agent', inputs: { open: 'controls.window' } },
    },
  };
  const { model: next, wires, gates } = removeControl(model, 'window');
  assert.deepEqual({ wires, gates }, { wires: 3, gates: 1 });
  assert.deepEqual(Object.keys(next.controls), ['reviewer']);
  assert.deepEqual(next.segments.hold, { type: 'wait_control', wait_for: 'on' }, 'not set: the check names the gate');
  assert.equal(next.segments.other.control, 'reviewer');
  assert.deepEqual(next.segments.work.inputs, { typed: { type: 'boolean' }, keep: 'controls.reviewer' });
  assert.equal(next.segments.only.inputs, undefined);
  assert.equal(model.controls.window.type, 'switch', 'the model is not mutated');
  assert.equal(removeControl(next, 'reviewer').model.controls, undefined, 'the last one takes controls: with it');
  assert.deepEqual(removeControl(model, 'gone'), { model, wires: 0, gates: 0 });
});

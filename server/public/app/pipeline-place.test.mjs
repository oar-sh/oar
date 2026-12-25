import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePipelineText } from '../../../shared/pipeline-format.mjs';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { ARRANGE_TRIES, arrangeAgain, blockedLines, nodeSize, routeCanvas } from './pipeline-canvas.mjs';
import { LAYOUT_GAPS, blockedCurves, labelBox, lineHitsBox, routingStats, seededRandom } from './pipeline-layout.mjs';
import { arrangeModel, arrangedPositions, clearPositions, drawnLines, layoutOf, withAutoLayout } from './pipeline-model-edit.mjs';
import { PLACE_MAX_CARDS, placeCards, placingStats } from './pipeline-place.mjs';
import { generatedPipelineText } from '../../../scripts/pipeline-routing-bench.mjs';

// Arrange+: every line runs as the plain curve from port to port,
// no card in its way, so the routing has nothing to go round.

const schema = JSON.parse(JSON.stringify(pipelineSchema()));
const parsed = (text) => {
  const { model, errors } = parsePipelineText(text);
  assert.deepEqual(errors, [], JSON.stringify(errors));
  return model;
};

// Two jobs behind one branch, four labelled routes into one end segment.
const CHECKS = parsed([
  '---',
  'pipeline: checks',
  'controls:',
  '  allow: { type: switch, title: Allow }',
  'inputs:',
  '  - { name: job, type: text }',
  'segments:',
  '  start:',
  '    type: branch',
  '    inputs: { job: inputs.job }',
  '    when: [{ if: job == restart, then: plan }]',
  '    else: check',
  '  plan:',
  '    type: script',
  '    command: [plan]',
  '    outputs: [{ name: restart, type: boolean }, { name: why, type: text }, { name: packages, type: json }]',
  '  wanted:',
  '    type: branch',
  '    inputs: { restart: plan.restart, allowed: controls.allow }',
  '    when: [{ if: allowed == false, then: done }, { if: restart == true, then: announce }]',
  '    else: done',
  '  announce:',
  '    type: agent',
  '    inputs: { why: plan.why, packages: plan.packages }',
  '    outputs: [{ name: working, type: number }, { name: question_id, type: text }]',
  '  idle:',
  '    type: branch',
  '    inputs: { working: announce.working, allowed: controls.allow }',
  '    when: [{ if: allowed == false, then: done }, { if: working == 0, then: go }]',
  '    else: done',
  '  go:',
  '    type: script',
  '    command: [go]',
  '    outputs: [{ name: restart_at, type: text }]',
  '  check:',
  '    type: script',
  '    command: [check]',
  '    outputs: [{ name: notify, type: boolean }, { name: urgency, type: text }, { name: report, type: json }]',
  '  due:',
  '    type: branch',
  '    inputs: { notify: check.notify }',
  '    when: [{ if: notify == true, then: tell }]',
  '    else: done',
  '  tell:',
  '    type: agent',
  '    inputs: { report: check.report, urgency: check.urgency, restart_switch: controls.allow }',
  '    outputs: [{ name: question_id, type: text }]',
  '  mark:',
  '    type: script',
  '    command: [mark]',
  '    inputs: { report: check.report, question_id: tell.question_id }',
  '    outputs: [{ name: marked, type: number }]',
  '  done:',
  '    type: resources',
  '---',
  '',
].join('\n'));

// Many inputs, half of them into one script, two pipelines each behind a
// branch, routes on failure, and segments that hang on one line or on none.
const ROOMS = parsed([
  '---',
  'pipeline: where-to-run',
  'controls:',
  '  ask_hosts: { type: switch, title: Ask the hosts }',
  '  allow_here: { type: switch, title: Run here }',
  'inputs:',
  '  - { name: on, type: text }',
  '  - { name: needs, type: text }',
  '  - { name: label, type: text }',
  '  - { name: minutes, type: number }',
  '  - { name: alpha_room, type: json }',
  '  - { name: beta_room, type: json }',
  'segments:',
  '  ask_alpha:',
  '    type: branch',
  '    inputs: { on: inputs.on, given: inputs.alpha_room }',
  '    when: [{ if: on != alpha, then: alpha }, { if: given.machine == alpha, then: alpha_given }]',
  '    else: alpha',
  '  alpha_given:',
  '    type: resources',
  '  alpha:',
  '    type: pipeline',
  '    pipeline: room',
  '    inputs: { ask: controls.ask_hosts, needs: inputs.needs }',
  '    failure: { then: choose }',
  '  ask_beta:',
  '    type: branch',
  '    inputs: { on: inputs.on, given: inputs.beta_room }',
  '    when: [{ if: on != beta-host, then: beta }, { if: given.machine == beta-host, then: beta_given }]',
  '    else: beta',
  '  beta_given:',
  '    type: resources',
  '  beta:',
  '    type: pipeline',
  '    pipeline: room',
  '    inputs: { ask: controls.ask_hosts, needs: inputs.needs }',
  '    failure: { then: choose }',
  '  free:',
  '    type: resources',
  '  here:',
  '    type: script',
  '    command: [here]',
  '    inputs: { allow: controls.allow_here, room: free.all, enough: free.enough, why: free.why, needs: inputs.needs }',
  '    outputs: [{ name: room, type: json }]',
  '    failure: { then: done }',
  '  choose:',
  '    type: pick',
  '    inputs: { alpha: alpha.room, beta: beta.room, local: here.room }',
  '  answer:',
  '    type: script',
  '    command: [answer]',
  '    inputs: { on: inputs.on, alpha: alpha.room, alpha_room: inputs.alpha_room, beta: beta.room, beta_room: inputs.beta_room, local: here.room, chosen: choose.chosen, room: choose.value, reason: choose.reason, considered: choose.considered, needs: inputs.needs, label: inputs.label, minutes: inputs.minutes }',
  '    outputs: [{ name: where, type: text }, { name: how, type: text }, { name: reason, type: text }, { name: rooms, type: json }, { name: valid_until, type: text }]',
  '    failure: { then: done }',
  '  done:',
  '    type: resources',
  '---',
  '',
].join('\n'));

const FANOUT = parsed([
  '---',
  'pipeline: fan',
  'inputs:',
  '  - { name: items, type: json }',
  'segments:',
  '  list:',
  '    type: script',
  '    command: [list]',
  '    outputs: [{ name: items, type: json }, { name: note, type: text }]',
  '  each:',
  '    type: fanout',
  '    inputs: { items: list.items }',
  '  work:',
  '    type: agent',
  '    inputs: { item: each.item }',
  '    outputs: [{ name: found, type: text }]',
  '  test:',
  '    type: agent',
  '    inputs: { found: work.found }',
  '    outputs: [{ name: ok, type: text }]',
  '  all:',
  '    type: join',
  '    fanout: each',
  '    inputs: { ok: test.ok }',
  '  before:',
  '    type: agent',
  '    inputs: { note: list.note }',
  '    outputs: [{ name: text, type: text }]',
  '  report:',
  '    type: agent',
  '    inputs: { all: all.results, text: before.text, note: list.note }',
  '---',
  '',
].join('\n'));

const generated = (count, seed) => parsed(generatedPipelineText(count, seed));
const MODELS = [['checks', CHECKS], ['rooms', ROOMS], ['generated 20', generated(20)], ['fan-out', FANOUT]];

const boxesOf = (model, positions) => new Map([...positions].map(([node, [x, y]]) => [node, { x, y, ...nodeSize(model, schema, node) }]));
const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Every line of the drawn canvas is the plain curve, through no card (measured on the drawn points) and through no label; the routing searched nothing. */
function assertAllCurves(model, positions, what) {
  assert.equal(blockedLines(model, schema, positions), 0, `${what}: a card is in the way of a line`);
  const { boxes, wires, routes } = routeCanvas(model, schema, positions);
  const drawn = [...wires.values(), ...routes.map((route) => route.points)];
  assert.equal(drawn.length, drawnLines(model, schema).length);
  assert.deepEqual([routingStats.curved, routingStats.searched, routingStats.cheap], [drawn.length, 0, 0], `${what}: a line goes round`);
  for (const points of drawn) {
    assert.ok(points.curve, `${what}: a line is no curve`);
    for (const [node, box] of boxes) assert.equal(lineHitsBox(points, box), false, `${what}: a line runs through ${node}`);
  }
  for (const { edge, label } of routes) {
    const box = labelBox(edge.label, label.x, label.y);
    for (const points of drawn) assert.equal(lineHitsBox(points, box), false, `${what}: a line runs through the label ${edge.label}`);
    for (const card of boxes.values()) assert.equal(overlap(box, card), false, `${what}: the label ${edge.label} lies on a card`);
  }
}

function assertGaps(model, positions, what) {
  const boxes = [...boxesOf(model, positions)];
  boxes.forEach(([ka, A], a) => {
    for (const [kb, B] of boxes.slice(a + 1)) {
      const apartX = Math.max(B.x - A.x - A.width, A.x - B.x - B.width);
      const apartY = Math.max(B.y - A.y - A.height, A.y - B.y - B.height);
      assert.ok(apartX >= LAYOUT_GAPS.column || apartY >= LAYOUT_GAPS.row, `${what}: ${ka} and ${kb} keep the gap`);
    }
  });
}

test('Arrange+: every line a plain curve, no card in its way; the layout in columns has some', () => {
  for (const [name, model] of MODELS) {
    const positions = clearPositions(model, schema);
    assertAllCurves(model, positions, name);
    assertGaps(model, positions, name);
    assert.deepEqual([...positions.keys()], [...arrangedPositions(model, schema).keys()]);
    for (const at of positions.values()) assert.ok(at.every(Number.isInteger));
    assert.equal(Math.min(...[...positions.values()].map(([x]) => x)), LAYOUT_GAPS.margin);
    assert.equal(Math.min(...[...positions.values()].map(([, y]) => y)), LAYOUT_GAPS.margin);
    if (model !== FANOUT) assert.ok(blockedLines(model, schema, arrangedPositions(model, schema)) > 0, `${name}: nothing to do for Arrange+`);
  }
});

test('Arrange+: the wires run to the right; the lines cross less and are much shorter than in columns', () => {
  const side = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const meet = ([p, q], [r, s]) => side(p, q, r) * side(p, q, s) < 0 && side(r, s, p) * side(r, s, q) < 0;
  const drawn = (model, positions) => {
    const { wires, routes } = routeCanvas(model, schema, positions, { budgetMs: Infinity });
    const lines = [...wires.values(), ...routes.map((route) => route.points)].map((points) => points.slice(1).map((end, k) => [points[k], end]));
    let crossings = 0;
    lines.forEach((a, n) => { for (const b of lines.slice(n + 1)) for (const s of a) for (const t of b) if (meet(s, t)) crossings++; });
    return { crossings, length: lines.flat().reduce((sum, [a, b]) => sum + Math.hypot(b[0] - a[0], b[1] - a[1]), 0) };
  };
  for (const [name, model] of MODELS) {
    const positions = clearPositions(model, schema);
    for (const { edge } of drawnLines(model, schema)) {
      if (edge.kind !== 'wire') continue;
      const from = positions.get(edge.from.node)[0] + nodeSize(model, schema, edge.from.node).width;
      assert.ok(positions.get(edge.to.node)[0] >= from, `${name}: ${edge.from.node} > ${edge.to.node} runs back`);
    }
    if (model === FANOUT) continue;
    const [placed, columns] = [drawn(model, positions), drawn(model, arrangedPositions(model, schema))];
    assert.ok(placed.crossings < columns.crossings, `${name}: ${placed.crossings} crossings, ${columns.crossings} in columns`);
    assert.ok(placed.length < columns.length * 0.85, `${name}: ${placed.length} long, ${columns.length} in columns`);
  }
});

test('Arrange+: every press gives another layout, every line a plain curve again', () => {
  for (const [name, model] of MODELS.slice(0, 3)) {
    let shown = arrangeModel(model, schema, { clear: true });
    let seed = 1;
    const seen = new Set([JSON.stringify(shown.layout)]);
    for (let press = 1; press <= 6; press++) {
      const again = arrangeAgain(shown, schema, seed, { clear: true });
      assert.equal(again.found, true, `${name}: press ${press} finds a layout`);
      assert.ok(again.seed > seed);
      assert.deepEqual(again.model.layout, arrangeModel(model, schema, { seed: again.seed - 1, clear: true }).layout);
      const { positions } = layoutOf(again.model, schema);
      assertAllCurves(model, positions, `${name}, press ${press}`);
      assertGaps(model, positions, `${name}, press ${press}`);
      seen.add(JSON.stringify(again.model.layout));
      ({ model: shown, seed } = again);
    }
    assert.equal(seen.size, 7, `${name}: every press another layout`);
  }
});

test('Arrange+, bigger generated pipelines: still every line a plain curve', () => {
  for (const [count, seed] of [[22, 4], [60, 1], [100, 1]]) {
    const model = generated(count, seed);
    const positions = clearPositions(model, schema);
    assertAllCurves(model, positions, `generated ${count}`);
    assertGaps(model, positions, `generated ${count}`);
  }
});

test('Arrange+, 200 segments: hardly a line goes round', () => {
  const model = generated(200);
  let blocked = 0;
  for (const seed of [1, 2, 3]) blocked += blockedLines(model, schema, clearPositions(model, schema, { seed }));
  assert.ok(blocked <= 3, `${blocked} blocked lines in three placements`);
});

test('after Arrange+ a card dragged onto a line: the line goes round it, the others keep their curves', () => {
  for (const [name, model] of MODELS.slice(0, 3)) {
    const positions = clearPositions(model, schema);
    const { wires } = routeCanvas(model, schema, positions);
    // The longest wire has room for a card at its middle; one with no line to its own drags none along.
    const [key, points] = [...wires].sort(([, a], [, b]) => (b.at(-1)[0] - b[0][0]) - (a.at(-1)[0] - a[0][0]))[0];
    const middle = points[points.length >> 1];
    const ends = key.split('>').map((end) => end.split('.')[0]);
    const node = [...positions.keys()].find((other) => !ends.includes(other) && other !== 'inputs');
    const { width, height } = nodeSize(model, schema, node);
    const moved = new Map(positions).set(node, [Math.round(middle[0] - width / 2), Math.round(middle[1] - height / 2)]);
    assert.ok(blockedLines(model, schema, moved) > 0, `${name}: ${node} is in the way of ${key}`);
    const routed = routeCanvas(model, schema, moved);
    assert.ok(routingStats.searched > 0);
    const round = routed.wires.get(key);
    assert.ok(!round.curve, `${name}: ${key} goes round ${node}`);
    assert.equal(lineHitsBox(round, routed.boxes.get(node)), false, `${name}: ${key} clears ${node}`);
    assert.ok([...routed.wires.values()].some((line) => line.curve), `${name}: other lines keep their curves`);
  }
});

test('small cycles: every line a plain curve again, and little work for it', () => {
  const step = (from, then) => ({ type: 'script', command: ['x'], ...(from ? { inputs: { in: `${from}.out` } } : {}), outputs: [{ name: 'out', type: 'text' }], ...(then ? { failure: { then } } : {}) });
  for (const [name, segments] of Object.entries({
    'two wires': { a: step('b'), b: step('a') },
    'two routes': { a: step(null, 'b'), b: step(null, 'a') },
    'a wire and a route': { a: step(), b: step('a', 'a') },
    'three wires': { a: step('c'), b: step('a'), c: step('b') },
  })) {
    for (let seed = 0; seed < 4; seed++) {
      assertAllCurves({ segments }, clearPositions({ segments }, schema, { seed }), `${name}, seed ${seed}`);
      assert.ok(placingStats.work < 1e6, `${name}, seed ${seed}: ${JSON.stringify(placingStats)}`);
    }
  }
  // Two of each: no placement clears them all, and the search ends soon all the same.
  const both = { segments: { a: step('b', 'b'), b: step('a', 'a') } };
  assert.ok(blockedLines(both, schema, clearPositions(both, schema)) > 0);
  assert.ok(placingStats.work < 1.6e6, JSON.stringify(placingStats));
});

test('opening a pipeline without positions lays it out in columns and places nothing', () => {
  clearPositions(CHECKS, schema);
  const before = { ...placingStats };
  placingStats.work = -1;
  assert.deepEqual(withAutoLayout(CHECKS, schema).layout, Object.fromEntries(arrangedPositions(CHECKS, schema)));
  assert.equal(placingStats.work, -1);
  Object.assign(placingStats, before);
});

test('a fan-out: no other card inside the frame around it', () => {
  for (let seed = 0; seed < 4; seed++) {
    const boxes = boxesOf(FANOUT, clearPositions(FANOUT, schema, { seed }));
    const members = ['each', 'work', 'test', 'all'].map((key) => boxes.get(key));
    const [left, top] = [Math.min(...members.map((b) => b.x)) - 16, Math.min(...members.map((b) => b.y)) - 30];
    const frame = { x: left, y: top, width: Math.max(...members.map((b) => b.x + b.width)) + 16 - left, height: Math.max(...members.map((b) => b.y + b.height)) + 16 - top };
    for (const key of ['inputs', 'list', 'before', 'report']) assert.equal(overlap(frame, boxes.get(key)), false, `seed ${seed}: ${key} lies in the frame`);
  }
});

test('blockedLines: a route from a segment to itself does not count, a card in the way does', () => {
  const segments = {
    again: { type: 'script', command: ['x'], failure: { then: 'again' }, outputs: [{ name: 'out', type: 'text' }] },
    between: { type: 'script', command: ['x'] },
    last: { type: 'script', command: ['x'], inputs: { in: 'again.out' } },
  };
  const at = (y) => new Map([['again', [0, 0]], ['between', [400, y]], ['last', [800, 0]]]);
  assert.equal(drawnLines({ segments }, schema).length, 2);
  assert.equal(blockedLines({ segments }, schema, at(400)), 0);
  assert.equal(blockedLines({ segments }, schema, at(0)), 1);
});

// ─── placeCards itself ──────────────────────────────────────────────────────

const size = { width: 200, height: 72 };
const wire = (from, to) => ({ from, to, wire: true, fromAt: [200, 51], toAt: [0, 51] });
const route = (from, to, label = '') => ({ from, to, wire: false, fromAt: [100, 72], toAt: [100, 0], label });
const inRow = (nodes) => new Map(nodes.map((id, index) => [id, [index * 320, 0]]));
const place = (nodes, edges, options = {}) => placeCards({ nodes, edges, sizeOf: () => size, start: inRow(nodes), ...options });

test('placeCards: the same seed gives the same places, another one others', () => {
  const [a, b] = [seededRandom(5), seededRandom(5)];
  for (let n = 0; n < 20; n++) assert.equal(a(), b());
  const nodes = [...'abcdefghij'];
  const edges = [...'bcdef'].map((to) => wire('a', to)).concat([wire('b', 'g'), wire('d', 'g'), wire('c', 'h'), wire('f', 'h'), route('c', 'i'), route('e', 'i'), route('g', 'j')]);
  const key = (seed) => JSON.stringify([...place(nodes, edges, { seed })]);
  const keys = [0, 1, 2, 3].map(key);
  assert.deepEqual([0, 1, 2, 3].map(key), keys);
  assert.ok(new Set(keys).size >= 3, `${new Set(keys).size} layouts from 4 seeds`);
});

test('placeCards: a card between two of a group stays out of the frame around them', () => {
  for (let seed = 0; seed < 4; seed++) {
    const at = place(['a', 'x', 'd'], [wire('a', 'x'), wire('x', 'd')], { groups: [['a', 'd']], seed });
    const [a, x, d] = ['a', 'x', 'd'].map((id) => at.get(id));
    const [top, bottom] = [Math.min(a[1], d[1]) - 30, Math.max(a[1], d[1]) + size.height + 16];
    assert.ok(x[1] + size.height <= top || x[1] >= bottom, `seed ${seed}: ${JSON.stringify([a, x, d])}`);
  }
});

test('placeCards: what it cannot clear does not stop it: a card routed to itself, a line to no card, a loop', () => {
  const nodes = ['a', 'b', 'c'];
  const places = place(nodes, [route('a', 'a'), wire('a', 'gone'), wire('a', 'b'), wire('b', 'c'), wire('c', 'a')]);
  assert.deepEqual([...places.keys()], nodes);
  assert.ok([...places.values()].flat().every(Number.isInteger));
  assert.deepEqual([...place(['only'], [])], [['only', [0, 0]]]);
  assert.equal(place([], []).size, 0);
});

test('placeCards: more cards than its limit stay where they were; a tangle costs a bounded search', () => {
  const many = Array.from({ length: PLACE_MAX_CARDS + 1 }, (_, index) => `n${index}`);
  assert.deepEqual(place(many, [wire('n0', 'n5')]), inRow(many));
  // No placement clears these: three lines a card, to anywhere. The search is bounded all the same, in steps of work.
  const cost = (count) => {
    const random = seededRandom(3);
    const nodes = many.slice(0, count);
    const edges = Array.from({ length: count * 3 }, () => {
      const to = 1 + Math.floor(random() * (count - 1));
      return wire(`n${Math.floor(random() * to)}`, `n${to}`);
    });
    assert.equal(place(nodes, edges).size, count);
    return { ...placingStats };
  };
  const [middle, big] = [cost(60), cost(300)];
  assert.ok(middle.tries <= 3 && middle.work < 19e6, JSON.stringify(middle));
  assert.ok(big.tries === 1 && big.work < 6.5e6, JSON.stringify(big));
});

test('blockedCurves: a card on the curve, one close beside it, and one out of its way', () => {
  const line = { from: [0, 0], fromDir: 'right', to: [600, 0], toDir: 'right' };
  const card = (y) => ({ x: 250, y, width: 100, height: 50 });
  assert.deepEqual(blockedCurves([card(-25)], [line]), [line]);
  assert.deepEqual(blockedCurves([card(3)], [line]), [line]);
  assert.deepEqual(blockedCurves([card(10)], [line]), []);
});

// ─── The presses that find nothing ───────────────────────────────────────────

test('Arrange+: with no other placement the model stays and the seed moves on', () => {
  const start = arrangeModel({ pipeline: 'one', segments: { only: { type: 'script', command: ['x'] } } }, schema, { clear: true });
  // One more than its tries: the first seed that gives the layout shown costs none.
  assert.deepEqual(arrangeAgain(start, schema, 3, { clear: true }), { model: start, seed: 3 + ARRANGE_TRIES.clear + 1, found: false });
});

test('Arrange+: a big pipeline saved as its first seed places it and opened again: the first press finds another', () => {
  const model = generated(60);
  const saved = arrangeModel(model, schema, { clear: true });
  const again = arrangeAgain(saved, schema, 0, { clear: true });
  assert.equal(again.found, true);
  assert.notDeepEqual(again.model.layout, saved.layout);
});

test('Arrange+: never a layout with more blocked lines than the one shown', () => {
  // Each segment wired from every one before it: no placement clears them all.
  const segments = {};
  for (let n = 0; n < 18; n++) {
    const inputs = {};
    for (let from = 0; from < n; from++) inputs[`in${from}`] = `s${from}.out`;
    segments[`s${n}`] = { type: 'script', command: ['x'], ...(n ? { inputs } : {}), outputs: [{ name: 'out', type: 'text' }] };
  }
  let shown = arrangeModel({ pipeline: 'tangle', segments }, schema, { clear: true });
  let blocked = blockedLines(shown, schema, layoutOf(shown, schema).positions);
  assert.ok(blocked > 0, 'the tangle cannot be cleared');
  let refused = 0;
  for (let press = 0, seed = 1; press < 3; press++) {
    const again = arrangeAgain(shown, schema, seed, { clear: true });
    const now = blockedLines(again.model, schema, layoutOf(again.model, schema).positions);
    assert.ok(now <= blocked, `${now} blocked lines after ${blocked}`);
    if (!again.found) refused++;
    assert.equal(again.model === shown, !again.found);
    [shown, blocked, seed] = [again.model, now, again.seed];
  }
  assert.ok(refused > 0, 'some press found nothing as clear');
});

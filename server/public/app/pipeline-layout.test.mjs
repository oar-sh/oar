import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { parsePipelineText } from '../../../shared/pipeline-format.mjs';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { nodeSize, renderCanvas, routeCanvas } from './pipeline-canvas.mjs';
import { LAYOUT_GAPS, PADDING, labelBox, layeredLayout, lineHitsBox, orthogonalPath, placeLabels, routeEdges, routingStats, simplifyPoints, spreadShared } from './pipeline-layout.mjs';
import { benchRouting, generatedPipelineText, scatteredPositions } from '../../../scripts/pipeline-routing-bench.mjs';
import { INPUTS_NODE, arrangeModel, arrangedPositions, layoutOf, withAutoLayout } from './pipeline-model-edit.mjs';

// Arrange and the routing: lines clear of the cards, gaps kept, the same
// answer every time, and positions written by hand left as they are.

const { document: doc } = new JSDOM('<!doctype html><body></body>').window;
const schema = JSON.parse(JSON.stringify(pipelineSchema()));
const lines = (...parts) => parts.join('\n');

// The shape of a host-check pipeline: two jobs behind one branch, routes
// back to one end segment, wires across the columns.
const CHECKS = lines(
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
);
const parsed = parsePipelineText(CHECKS);
assert.deepEqual(parsed.errors, [], JSON.stringify(parsed.errors));
const MODEL = parsed.model;

const boxesOf = (model, positions) => new Map([...positions].map(([node, at]) => [node, { x: at[0], y: at[1], ...nodeSize(model, schema, node) }]));

function assertClear(model, positions) {
  const { boxes, wires, routes } = routeCanvas(model, schema, positions);
  const all = [...[...wires].map(([key, points]) => [key, points]), ...routes.map(({ edge, points }) => [`${edge.from.node}>${edge.to.node} (${edge.label})`, points])];
  assert.ok(all.length > 0);
  for (const [key, points] of all) {
    assert.ok(points.length >= 2, `${key} has a line`);
    // A line is the old S curve or right angles only.
    for (let k = 0; k + 1 < points.length && !points.curve; k++) {
      assert.ok(points[k][0] === points[k + 1][0] || points[k][1] === points[k + 1][1], `${key}: right angles only`);
    }
    for (const [node, box] of boxes) assert.equal(lineHitsBox(points, box), false, `${key} runs behind ${node}`);
  }
  return { boxes, wires, routes };
}

test('Arrange: every node gets a place, no two boxes closer than the row gap, columns left to right', () => {
  const positions = arrangedPositions(MODEL, schema);
  assert.deepEqual([...positions.keys()].sort(), [INPUTS_NODE, ...Object.keys(MODEL.segments)].sort());
  const boxes = [...boxesOf(MODEL, positions)];
  for (let a = 0; a < boxes.length; a++) {
    for (let b = a + 1; b < boxes.length; b++) {
      const [ka, A] = boxes[a];
      const [kb, B] = boxes[b];
      const apartX = A.x + A.width + LAYOUT_GAPS.column <= B.x || B.x + B.width + LAYOUT_GAPS.column <= A.x;
      const apartY = A.y + A.height + LAYOUT_GAPS.row <= B.y || B.y + B.height + LAYOUT_GAPS.row <= A.y;
      assert.ok(apartX || apartY, `${ka} and ${kb} keep the gap`);
    }
  }
  const x = (node) => positions.get(node)[0];
  assert.equal(x(INPUTS_NODE), LAYOUT_GAPS.margin);
  assert.ok(x(INPUTS_NODE) < x('start') && x('start') < x('plan') && x('plan') < x('wanted') && x('check') < x('tell') && x('tell') < x('mark'));
  for (const [, at] of positions) assert.ok(at.every(Number.isInteger));
});

test('Arrange is the same every time', () => {
  assert.deepEqual([...arrangedPositions(MODEL, schema)], [...arrangedPositions(MODEL, schema)]);
  const a = routeCanvas(MODEL, schema, arrangedPositions(MODEL, schema));
  const b = routeCanvas(MODEL, schema, new Map([...arrangedPositions(MODEL, schema)]));
  assert.deepEqual([...a.wires], [...b.wires]);
});

test('arranged: no wire or route runs behind a card, and the route labels do not overlap', () => {
  const { boxes, routes } = assertClear(MODEL, arrangedPositions(MODEL, schema));
  const placed = routes.filter((route) => route.label).map(({ edge, label }) => labelBox(edge.label, label.x, label.y));
  for (let a = 0; a < placed.length; a++) {
    for (const box of boxes.values()) {
      const p = placed[a];
      assert.ok(!(p.x < box.x + box.width && box.x < p.x + p.width && p.y < box.y + box.height && box.y < p.y + p.height), `label ${routes[a].edge.label} sits on a card`);
    }
    for (let b = a + 1; b < placed.length; b++) {
      const [p, q] = [placed[a], placed[b]];
      assert.ok(!(p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height), 'two labels overlap');
    }
  }
});

test('arranged: no line runs through a route label', () => {
  const { wires, routes } = routeCanvas(MODEL, schema, arrangedPositions(MODEL, schema));
  const lines = [...wires.values(), ...routes.map((route) => route.points)];
  for (const { edge, label } of routes.filter((route) => route.label)) {
    const box = labelBox(edge.label, label.x, label.y);
    for (const points of lines) assert.equal(lineHitsBox(points, box), false, `a line strikes through ${edge.label}`);
  }
});

test('arranged: no two lines run side by side closer than the spread', () => {
  const { wires, routes } = routeCanvas(MODEL, schema, arrangedPositions(MODEL, schema));
  const lines = [...wires.values(), ...routes.map((route) => route.points)];
  const stretches = lines.flatMap((points, line) => (points.curve ? [] : points).slice(1).map((b, k) => {
    const a = points[k];
    const horizontal = a[1] === b[1];
    const [lo, hi] = horizontal ? [Math.min(a[0], b[0]), Math.max(a[0], b[0])] : [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
    return { line, horizontal, at: horizontal ? a[1] : a[0], lo, hi };
  }));
  for (const s of stretches) {
    for (const t of stretches) {
      if (t.line <= s.line || t.horizontal !== s.horizontal) continue;
      const along = Math.min(s.hi, t.hi) - Math.max(s.lo, t.lo);
      const apart = Math.abs(s.at - t.at);
      assert.ok(along <= 20 || apart >= 6, `two lines run ${along.toFixed(0)} units side by side only ${apart.toFixed(1)} apart`);
    }
  }
});

test('arranged generated pipelines: no more bends or close parallel lines than the plain search gives', () => {
  // Sums over seeds 1–5 as the search with no lean toward the goal drew them
  // (bends; pairs of lines more than 20 side by side less than 6 apart), plus
  // a small margin. A search that leans toward the goal too early draws far more.
  const limits = { 60: { bends: 1264, close: 10 }, 100: { bends: 2158, close: 26 } };
  for (const [size, limit] of Object.entries(limits)) {
    let bends = 0;
    let close = 0;
    for (let seed = 1; seed <= 5; seed++) {
      const model = parsePipelineText(generatedPipelineText(Number(size), seed)).model;
      // The step budget only: the safety cap on time would make it depend on the load.
      const { wires, routes } = routeCanvas(model, schema, arrangedPositions(model, schema), { budgetMs: Infinity });
      const drawn = [...wires.values(), ...routes.map((route) => route.points)];
      const stretches = [];
      drawn.forEach((points, line) => {
        // A curve turns as a line with two bends does.
        bends += points.curve ? 2 : Math.max(0, points.length - 2);
        if (points.curve) return;
        for (let k = 0; k + 1 < points.length; k++) {
          const [a, b] = [points[k], points[k + 1]];
          const horizontal = a[1] === b[1];
          stretches.push({ line, horizontal, at: horizontal ? a[1] : a[0], lo: Math.min(a[horizontal ? 0 : 1], b[horizontal ? 0 : 1]), hi: Math.max(a[horizontal ? 0 : 1], b[horizontal ? 0 : 1]) });
        }
      });
      for (let x = 0; x < stretches.length; x++) {
        for (let y = x + 1; y < stretches.length; y++) {
          const [s, t] = [stretches[x], stretches[y]];
          if (s.line !== t.line && s.horizontal === t.horizontal && Math.min(s.hi, t.hi) - Math.max(s.lo, t.lo) > 20 && Math.abs(s.at - t.at) < 6) close++;
        }
      }
    }
    assert.ok(bends <= limit.bends * 1.03, `${size} segments: ${bends} bends (plain search: ${limit.bends})`);
    assert.ok(close <= limit.close + 3, `${size} segments: ${close} close parallel pairs (plain search: ${limit.close})`);
  }
});

test('arranged: no line crosses the straight last piece of another, and clear lines keep the S curve', () => {
  const models = [MODEL, parsePipelineText(generatedPipelineText(60, 1)).model];
  for (const model of models) {
    const { wires, routes } = routeCanvas(model, schema, arrangedPositions(model, schema), { budgetMs: Infinity });
    const lines = [...wires.values(), ...routes.map((route) => route.points)];
    assert.ok(lines.some((points) => points.curve), 'some lines are curves');
    assert.ok(lines.some((points) => !points.curve), 'some lines are routed');
    for (const points of lines) {
      if (points.curve) {
        assert.match(orthogonalPath(points), /^M [\d.-]+ [\d.-]+ C [\d.-]+ [\d.-]+, [\d.-]+ [\d.-]+, [\d.-]+ [\d.-]+$/);
        continue;
      }
      // The last piece, 28 into a top and 20 into a side, without its very end.
      const [q, p] = [points[points.length - 1], points[points.length - 2]];
      const down = p[0] === q[0];
      const length = Math.min(down ? 28 : 20, down ? q[1] - p[1] : q[0] - p[0]);
      assert.ok(length >= (down ? 28 : 20) - 1e-9, `the last piece runs ${length} straight`);
      const piece = down ? { x: q[0] - 0.5, y: q[1] - length + 1, width: 1, height: length - 3 } : { x: q[0] - length + 1, y: q[1] - 0.5, width: length - 3, height: 1 };
      for (const other of lines) if (other !== points) assert.equal(lineHitsBox(other, piece), false, 'a line crosses another one\'s way into its end');
    }
  }
});

test('placeLabels: a label moves off a line that crosses its first place', () => {
  const route = [[0, 100], [200, 100]];
  const across = [[100, 0], [100, 200]];
  const alone = placeLabels([{ id: 'r', text: 'go', points: route }], new Map());
  assert.equal(lineHitsBox(across, labelBox('go', alone.get('r').x, alone.get('r').y)), true, 'without the other line it would sit on it');
  const at = placeLabels([{ id: 'r', text: 'go', points: route }], new Map(), [route, across]).get('r');
  assert.equal(lineHitsBox(across, labelBox('go', at.x, at.y)), false);
});

test('hand-placed, crowded positions (a column of cards like the old layout): the lines still go round', () => {
  // The old auto layout: columns 260 apart, rows 150 apart in file order.
  const old = { inputs: [40, 40], start: [300, 40], plan: [300, 250], wanted: [670, 40], announce: [670, 250], idle: [1040, 40], go: [300, 460], check: [300, 680], due: [670, 460], tell: [670, 680], mark: [1040, 250], done: [300, 890] };
  const model = { ...MODEL, layout: old };
  const { positions, placed } = layoutOf(model, schema);
  assert.equal(placed, false);
  assertClear(model, positions);
});

test('random graphs, arranged: lines clear of every card', () => {
  let seed = 7;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let round = 0; round < 12; round++) {
    const count = 3 + Math.floor(random() * 9);
    const keys = Array.from({ length: count }, (_, i) => `s${i}`);
    const segments = {};
    keys.forEach((key, i) => {
      const inputs = {};
      for (let j = 0; j < i; j++) if (random() < 0.3) inputs[`in${j}`] = `s${j}.out${Math.floor(random() * 2)}`;
      const segment = { type: 'script', command: ['x'], outputs: [{ name: 'out0', type: 'text' }, { name: 'out1', type: 'text' }] };
      if (Object.keys(inputs).length) segment.inputs = inputs;
      if (i > 0 && random() < 0.25) segment.failure = { then: keys[Math.floor(random() * i)] };
      segments[key] = segment;
    });
    const model = { pipeline: 'random', segments };
    assertClear(model, arrangedPositions(model, schema));
  }
});

test('loading never writes positions given by hand; Arrange writes them all; a new text is arranged', () => {
  const layout = { inputs: [0, 0], start: [10, 500], plan: [900, 10] };
  const partial = { ...MODEL, layout };
  const laid = withAutoLayout(partial, schema);
  for (const [node, at] of Object.entries(layout)) assert.deepEqual(laid.layout[node], at, `${node} stays`);
  // Placed ones keep the gap to the given ones.
  const boxes = boxesOf(laid, new Map(Object.entries(laid.layout)));
  for (const [node, box] of boxes) {
    if (Object.hasOwn(layout, node)) continue;
    for (const fixed of Object.keys(layout)) {
      const other = boxes.get(fixed);
      const touch = box.x < other.x + other.width && other.x < box.x + box.width && box.y < other.y + other.height && other.y < box.y + box.height;
      assert.equal(touch, false, `${node} lies on ${fixed}`);
    }
  }
  const full = withAutoLayout(laid, schema);
  assert.equal(full, laid, 'a full layout stays as it is');
  const arranged = arrangeModel(laid, schema);
  assert.deepEqual(arranged.layout, Object.fromEntries(arrangedPositions(MODEL, schema)));
  assert.deepEqual(laid.layout.start, [10, 500], 'arrangeModel leaves the model it was given');
  const fresh = withAutoLayout(MODEL, schema);
  assert.deepEqual(fresh.layout, Object.fromEntries(arrangedPositions(MODEL, schema)));
});

test('layeredLayout: a cycle is laid out, a group stays together in its column', () => {
  const positions = layeredLayout({
    nodes: ['a', 'b', 'c', 'd', 'e'],
    edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'c', to: 'a' }, { from: 'a', to: 'd' }, { from: 'a', to: 'e' }],
    sizeOf: () => ({ width: 200, height: 80 }),
    groups: [['b', 'e']],
  });
  assert.equal(positions.size, 5);
  assert.ok(positions.get('a')[0] < positions.get('b')[0] && positions.get('b')[0] < positions.get('c')[0]);
  const column = ['b', 'd', 'e'].sort((p, q) => positions.get(p)[1] - positions.get(q)[1]);
  assert.notEqual(column[1], 'd', 'd does not sit between b and e');
});

test('routeEdges: round a box in the way; lines from one channel spread apart', () => {
  const boxes = new Map([['a', { x: 0, y: 0, width: 100, height: 100 }], ['wall', { x: 200, y: -20, width: 100, height: 400 }], ['b', { x: 400, y: 0, width: 100, height: 100 }]]);
  const routes = routeEdges({
    boxes,
    edges: [
      { id: 'one', from: [100, 40], fromDir: 'right', to: [400, 40], toDir: 'right' },
      { id: 'two', from: [100, 60], fromDir: 'right', to: [400, 60], toDir: 'right' },
    ],
  });
  for (const points of routes.values()) {
    for (const box of boxes.values()) assert.equal(lineHitsBox(points, box), false);
    assert.deepEqual(points[0][1] === 40 || points[0][1] === 60, true);
  }
  const verticals = (points) => points.slice(1, -1).map((p) => p[0]);
  assert.notDeepEqual(verticals(routes.get('one')), verticals(routes.get('two')), 'they do not lie on each other');
  const top = Math.min(...routes.get('one').map((p) => p[1]));
  assert.ok(top <= -20 - PADDING + 0.5, 'round the wall, with the padding');
});

test('spreadShared: lines a little apart in one channel spread as if they shared it', () => {
  const routes = new Map([
    ['one', [[0, 0], [10, 0], [10, 100], [300, 100], [300, 150], [310, 150]]],
    ['two', [[0, 20], [10, 20], [10, 102], [300, 102], [300, 50], [310, 50]]],
  ]);
  spreadShared(routes);
  const one = routes.get('one')[2][1];
  const two = routes.get('two')[2][1];
  assert.ok(Math.abs(one - two) >= 6, `${one} and ${two} lie apart`);
  assert.ok(two < one, 'the one that turns up runs above, so they do not cross');
});

test('spreadShared: a stretch whose move would cross a card stays where it was', () => {
  const routes = new Map([
    ['one', [[0, 0], [10, 0], [10, 100], [300, 100], [300, 150], [310, 150]]],
    ['two', [[0, 20], [10, 20], [10, 102], [300, 102], [300, 50], [310, 50]]],
  ]);
  const card = { x: 100, y: 103, width: 50, height: 40 };
  spreadShared(routes, [card]);
  assert.equal(routes.get('one')[2][1], 100, 'one stays above the card');
  for (const points of routes.values()) assert.equal(lineHitsBox(points, card), false);
});

test('routing: big and scattered canvases, no searched line through a card', () => {
  // Arranged at 100 and 150 segments, and cards strewn at random (at least 30
  // apart) at 60 and 100. Only a line that took the cheap way may cross a card.
  const cases = [[100, 0], [150, 0], [60, 1], [60, 2], [60, 3], [100, 1], [100, 2]];
  for (const [size, seed] of cases) {
    const model = parsePipelineText(generatedPipelineText(size)).model;
    const positions = seed ? scatteredPositions(model, schema, seed, 30) : arrangedPositions(model, schema);
    const { boxes, wires, routes } = routeCanvas(model, schema, positions);
    const cheap = new Set(routingStats.cheapIds);
    const searched = [
      ...[...wires].filter(([key]) => !cheap.has(`w:${key}`)).map(([, points]) => points),
      ...routes.filter((_, index) => !cheap.has(`r:${index}`)).map((route) => route.points),
    ];
    const through = searched.filter((points) => [...boxes.values()].some((box) => lineHitsBox(points, box)));
    assert.equal(through.length, 0, `${size} segments, ${seed ? `scattered (seed ${seed})` : 'arranged'}: ${through.length} searched lines through a card`);
  }
});

test('routing time: generated pipelines route within budget, every line searched and clear of the cards', () => {
  // The targets are ~16 ms at 30 segments and ~50 ms at 60 (scripts/bench-pipeline-routing.mjs);
  // the limits here leave room for a slow, busy test machine.
  for (const row of benchRouting([30, 60], { moves: 3 })) {
    assert.equal(row.cheap, 0, `${row.segments} segments: every line searched`);
    assert.equal(row.throughCards, 0, `${row.segments} segments: no line through a card`);
    assert.ok(row.moveMedian < row.segments * 4, `${row.segments} segments: a move routes in ${row.moveMedian.toFixed(1)} ms`);
  }
});

test('routing: a render with the same cards and lines does not route again', () => {
  const model = parsePipelineText(generatedPipelineText(20)).model;
  const positions = arrangedPositions(model, schema);
  const first = routeCanvas(model, schema, positions);
  routingStats.ms = -1;
  const again = routeCanvas(model, schema, new Map(positions));
  assert.equal(routingStats.ms, -1, 'routeEdges was not called');
  assert.deepEqual([...again.wires], [...first.wires]);
});

test('routeEdges: past its budget a line takes the cheap way, still round the cards where it can', () => {
  const boxes = new Map([['a', { x: 0, y: 0, width: 100, height: 100 }], ['wall', { x: 200, y: 0, width: 100, height: 100 }], ['b', { x: 400, y: 0, width: 100, height: 100 }]]);
  const routes = routeEdges({ boxes, edges: [{ id: 'one', from: [100, 50], fromDir: 'right', to: [400, 50], toDir: 'right' }], budgetSteps: 0 });
  assert.equal(routingStats.cheap, 1);
  const points = routes.get('one');
  for (let k = 0; k + 1 < points.length; k++) assert.ok(points[k][0] === points[k + 1][0] || points[k][1] === points[k + 1][1]);
  for (const box of boxes.values()) assert.equal(lineHitsBox(points, box), false);
});

test('orthogonalPath rounds the corners; simplifyPoints drops the middle of straight runs', () => {
  assert.equal(orthogonalPath([[0, 0], [20, 0], [20, 20]]), 'M 0 0 L 12 0 Q 20 0 20 8 L 20 20');
  assert.deepEqual(simplifyPoints([[0, 0], [5, 0], [10, 0], [10, 0], [10, 5]]), [[0, 0], [10, 0], [10, 5]]);
});

test('the canvas: orthogonal wire paths, routes with arrows and their labels, and the Arrange button in the editor only', () => {
  const model = withAutoLayout(MODEL, schema);
  const editor = renderCanvas(doc, { model, schema, arrange: true });
  assert.ok(editor.querySelector('[data-canvas-action="arrange"]'));
  const wire = editor.querySelector('.pipeline-wire[data-wire="check.report>mark.report"]');
  assert.match(wire.getAttribute('d'), /^M [\d.]+ [\d.]+ L/);
  assert.equal(editor.querySelectorAll('.pipeline-route').length, 10);
  assert.equal(editor.querySelectorAll('.pipeline-route-label').length, 10);
  assert.equal(renderCanvas(doc, { model, schema, arrange: true, readOnly: true }).querySelector('[data-canvas-action="arrange"]'), null);
  assert.equal(renderCanvas(doc, { model, schema }).querySelector('[data-canvas-action="arrange"]'), null);
});

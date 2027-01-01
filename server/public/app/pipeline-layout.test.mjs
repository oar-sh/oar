import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';

import { parsePipelineText } from '../../../shared/pipeline-format.mjs';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { arrangeAgain, fitView, nodeSize, renderCanvas, routeCanvas } from './pipeline-canvas.mjs';
import { LAYOUT_GAPS, PADDING, labelBox, layeredLayout, lineHitsBox, orthogonalPath, placeLabels, routeEdges, routingStats, simplifyPoints, spreadShared } from './pipeline-layout.mjs';
import { benchRouting, generatedPipelineText, scatteredPositions } from '../../../scripts/pipeline-routing-bench.mjs';
import { INPUTS_NODE, arrangeModel, arrangedPositions, layoutOf, withAutoLayout } from './pipeline-model-edit.mjs';
import { tEn } from './i18n-test-helper.mjs';

// The layout in columns and the routing: lines clear of the cards, gaps kept,
// the same answer every time, and positions written by hand left as they are.
// Where Arrange puts the cards from there: pipeline-place.test.mjs.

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

// A long lane: thirteen inputs, a build, checks that send back, a pick and a
// maintainer's gate, twelve columns in one row.
const LONG_LANE = lines(
  '---',
  'pipeline: long-lane',
  'inputs:',
  '  - { name: topic, type: text, required: true }',
  '  - { name: notes, type: text, required: true }',
  '  - { name: area, type: text, default: demo }',
  '  - { name: origin, type: text, default: upstream }',
  '  - { name: trunk, type: text, default: trunk }',
  '  - { name: folder, type: text, default: /home/dev/demo }',
  '  - { name: place, type: text, default: example.com }',
  '  - { name: budget, type: text, default: \'20\' }',
  '  - { name: again, type: boolean, default: false }',
  '  - { name: manual, type: boolean, default: false }',
  '  - { name: strict, type: boolean, default: false }',
  '  - { name: extra, type: boolean, default: false }',
  '  - { name: change, type: text, default: none }',
  'segments:',
  '  setup:',
  '    type: script',
  '    inputs: { topic: inputs.topic, origin: inputs.origin, trunk: inputs.trunk, folder: inputs.folder, again: inputs.again }',
  '    command: [setup]',
  '    outputs: [{ name: tree, type: text }, { name: line, type: text }, { name: first, type: text }, { name: start, type: text }, { name: resumed, type: boolean }]',
  '  build:',
  '    type: agent',
  '    inputs: { notes: inputs.notes, change: inputs.change, topic: inputs.topic, area: inputs.area, origin: inputs.origin, trunk: inputs.trunk, line: setup.line, tree: setup.tree, resumed: setup.resumed, start: setup.start }',
  '    outputs: [{ name: commit, type: text }, { name: tests, type: list, items: { type: text } }, { name: summary, type: text }]',
  '  find:',
  '    type: pipeline',
  '    pipeline: find-room',
  '    inputs: { place: inputs.place, needs: { value: cpu }, minutes: inputs.budget }',
  '  test:',
  '    type: check',
  '    inputs: { topic: inputs.topic, commit: build.commit, line: setup.line, tests: build.tests, room: find.room, how: find.how, until: find.until }',
  '    failure: { retries: 0, then: build, max_sendbacks: 2 }',
  '  probe_pick:',
  '    type: branch',
  '    inputs: { extra: inputs.extra, test: test.verdict }',
  '    when: [{ if: extra == true, then: probe }]',
  '    else: probe_skipped',
  '  probe:',
  '    type: pipeline',
  '    pipeline: probe-run',
  '    inputs: { ref: build.commit }',
  '    failure: { retries: 0, then: build, max_sendbacks: 2 }',
  '  probe_skipped:',
  '    type: resources',
  '  reviewer:',
  '    type: branch',
  '    inputs: { strict: inputs.strict, probe: { from: probe.verdict, required: false }, skipped: { from: probe_skipped.enough, required: false } }',
  '    when: [{ if: strict == true, then: review_strict }]',
  '    else: review',
  '  review:',
  '    type: check',
  '    inputs: { topic: inputs.topic, area: inputs.area, notes: inputs.notes, first: setup.first, commit: build.commit, summary: build.summary, tests: build.tests, test: test.verdict, probe: { from: probe.table, required: false }, manual: inputs.manual, trunk: inputs.trunk }',
  '    failure: { retries: 0, then: build, max_sendbacks: 2 }',
  '  review_strict:',
  '    type: check',
  '    inputs: { topic: inputs.topic, area: inputs.area, notes: inputs.notes, first: setup.first, commit: build.commit, summary: build.summary, tests: build.tests, test: test.verdict, probe: { from: probe.table, required: false }, manual: inputs.manual, trunk: inputs.trunk }',
  '    failure: { retries: 0, then: build, max_sendbacks: 2 }',
  '  outcome:',
  '    type: pick',
  '    inputs: { plain: review.verdict, strict: review_strict.verdict }',
  '    where: ok exists',
  '    prefer: [strict, plain]',
  '  land_pick:',
  '    type: branch',
  '    inputs: { manual: inputs.manual, outcome: outcome.value }',
  '    when: [{ if: manual == true, then: manual_done }]',
  '    else: land',
  '  manual_done:',
  '    type: resources',
  '  land:',
  '    type: maintainer_gate',
  '    inputs: { topic: inputs.topic, line: setup.line, commit: build.commit, origin: inputs.origin, trunk: inputs.trunk, first: setup.first, outcome: outcome.value, test: test.verdict, summary: build.summary }',
  '    options: [landed, send_back, stop]',
  '    on: { send_back: build }',
  '  tidy:',
  '    type: script',
  '    inputs: { tree: setup.tree, line: setup.line, folder: inputs.folder, origin: inputs.origin, trunk: inputs.trunk, choice: { from: land.choice, required: false }, note: { from: land.note, required: false }, manual: { from: manual_done.enough, required: false } }',
  '    command: [tidy]',
  '    outputs: [{ name: removed, type: boolean }, { name: note, type: text }]',
  '---',
  '',
  '## build',
  '',
  'Build it.',
  '',
  '## test',
  '',
  'Test it.',
  '',
  '## review',
  '',
  'Review it.',
  '',
  '## review_strict',
  '',
  'Review it closely.',
  '',
  '## land',
  '',
  'Land it?',
  '',
);

test('Arrange: a long lane wraps into bands near the canvas shape, whole and readable at Fit', () => {
  const parsedLane = parsePipelineText(LONG_LANE);
  assert.deepEqual(parsedLane.errors, [], JSON.stringify(parsedLane.errors));
  const model = parsedLane.model;
  const extent = (positions) => {
    const boxes = [...boxesOf(model, positions).values()];
    return { boxes, width: Math.max(...boxes.map((b) => b.x + b.width)) - LAYOUT_GAPS.margin, height: Math.max(...boxes.map((b) => b.y + b.height)) - LAYOUT_GAPS.margin };
  };
  const row = extent(arrangedPositions(model, schema, { aspect: null }));
  assert.ok(row.width > 4000, `one row: ${row.width} wide`);
  const positions = arrangedPositions(model, schema);
  const { boxes, width, height } = extent(positions);
  assert.ok(width <= 2000 && height <= 1700, `${width}x${height}`);
  assert.ok(Math.min(...boxes.map((b) => b.x)) === LAYOUT_GAPS.margin && Math.min(...boxes.map((b) => b.y)) === LAYOUT_GAPS.margin);
  // A canvas in its own window, and the editor's: the whole lane at a zoom where titles read.
  assert.ok(fitView(boxes, 1424, 840).k >= 0.5, `window: ${fitView(boxes, 1424, 840).k}`);
  assert.ok(fitView(boxes, 699, 630).k >= 0.33, `editor: ${fitView(boxes, 699, 630).k}`);
  boxes.forEach((A, a) => {
    for (const B of boxes.slice(a + 1)) {
      const apartX = Math.max(B.x - A.x - A.width, A.x - B.x - B.width);
      const apartY = Math.max(B.y - A.y - A.height, A.y - B.y - B.height);
      assert.ok(apartX >= LAYOUT_GAPS.column || apartY >= LAYOUT_GAPS.row, 'the boxes keep their gaps');
    }
  });
  assertClear(model, positions);
  // Positions given by hand stay where they are.
  const saved = { ...model, layout: Object.fromEntries([...positions].map(([node, [x, y]]) => [node, [x + 7, y + 3]])) };
  assert.equal(withAutoLayout(saved, schema), saved);
});

const generated = (count) => parsePipelineText(generatedPipelineText(count)).model;

test('Arrange: the same every time, pinned', () => {
  const digest = (positions) => createHash('sha256').update(JSON.stringify([...positions])).digest('hex');
  assert.equal(digest(arrangedPositions(MODEL, schema)), '7b9f14cbc9a9290a95242b0a40033fd69ae8db79b4c191a5d89b55832022effe');
  assert.equal(digest(arrangedPositions(generated(20), schema)), '5cf8a329be9c7632531929f9039a237e09556fce353d55bcfb8549e3564efe77');
  assert.equal(digest(arrangedPositions(generated(60), schema)), '3e6e09535566fe7d84b2716d99f01f9f100d3ab3cf330007d037b3dcdc8f554b');
  assert.deepEqual([...arrangedPositions(MODEL, schema)], [...arrangedPositions(MODEL, schema)]);
  const a = routeCanvas(MODEL, schema, arrangedPositions(MODEL, schema));
  const b = routeCanvas(MODEL, schema, new Map([...arrangedPositions(MODEL, schema)]));
  assert.deepEqual([...a.wires], [...b.wires]);
});

test('Arrange: no wire or route runs behind a card, and the route labels do not overlap', () => {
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

test('Arrange: no line runs through a route label', () => {
  const { wires, routes } = routeCanvas(MODEL, schema, arrangedPositions(MODEL, schema));
  const lines = [...wires.values(), ...routes.map((route) => route.points)];
  for (const { edge, label } of routes.filter((route) => route.label)) {
    const box = labelBox(edge.label, label.x, label.y);
    for (const points of lines) assert.equal(lineHitsBox(points, box), false, `a line strikes through ${edge.label}`);
  }
});

test('Arrange: no two lines run side by side closer than the spread', () => {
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

test('Arrange, generated pipelines: no more bends or close parallel lines than the plain search gives', () => {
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
      // One row, as the limits were taken (bands add lines back to the left).
      const { wires, routes } = routeCanvas(model, schema, arrangedPositions(model, schema, { aspect: null }), { budgetMs: Infinity });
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

test('Arrange: no line crosses the straight last piece of another, and clear lines keep the S curve', () => {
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

test('placeLabels: the place is clear as it is drawn, in whole units', () => {
  // Beside the route at 200.6 the label would just miss the line on its right; moved to a whole unit it would touch it.
  const route = [[200.6, 0], [200.6, 100]];
  const right = labelBox('go', 206.6, 0);
  const beside = [[right.x + right.width + 0.2, 0], [right.x + right.width + 0.2, 100]];
  const at = placeLabels([{ id: 'r', text: 'go', points: route }], new Map(), [route, beside]).get('r');
  assert.ok(Number.isInteger(at.x) && Number.isInteger(at.y));
  for (const line of [route, beside]) assert.equal(lineHitsBox(line, labelBox('go', at.x, at.y)), false);
});

test('hand-placed, crowded positions (a column of cards like the old layout): the lines still go round', () => {
  // The old auto layout: columns 260 apart, rows 150 apart in file order.
  const old = { inputs: [40, 40], start: [300, 40], plan: [300, 250], wanted: [670, 40], announce: [670, 250], idle: [1040, 40], go: [300, 460], check: [300, 680], due: [670, 460], tell: [670, 680], mark: [1040, 250], done: [300, 890] };
  const model = { ...MODEL, layout: old };
  const { positions, placed } = layoutOf(model, schema);
  assert.equal(placed, false);
  assertClear(model, positions);
});

test('random graphs in columns: lines clear of every card', () => {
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
  // In columns at 100 and 150 segments, and cards strewn at random (at least 30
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
    assert.equal(through.length, 0, `${size} segments, ${seed ? `scattered (seed ${seed})` : 'in columns'}: ${through.length} searched lines through a card`);
  }
});

test('routing time: generated pipelines route within budget, every line searched and clear of the cards', () => {
  // The targets are ~16 ms at 30 segments and ~50 ms at 60 (scripts/bench-pipeline-routing.mjs).
  // Milliseconds say as much about the machine as about the router, so the budget is in two
  // measures that do not: the search steps of a move (the same on every machine: 78,656 and
  // 311,456 here, the limit about 1.3 times that), and a move's time over the time of a fixed
  // loop run right before and after it (about 0.3 and 1.4; the limit, 0.15 per segment, is a
  // wide net for a router whose every step got slow). The router's own time cap is off
  // (budgetMs: Infinity), so only its step budget can send a line the cheap way, and a
  // move that gave up early (fewer steps than its search needs) shows as a cheap line.
  const stepLimit = { 30: 100000, 60: 400000 };
  for (const row of benchRouting([30, 60], { moves: 3, calibrated: true, budget: { budgetMs: Infinity } })) {
    assert.equal(row.cheap, 0, `${row.segments} segments: every line searched`);
    assert.equal(row.moveCheap, 0, `${row.segments} segments: every line of every move searched`);
    assert.equal(row.throughCards, 0, `${row.segments} segments: no line through a card`);
    assert.ok(row.moveSteps < stepLimit[row.segments], `${row.segments} segments: a move routes in ${row.moveSteps} search steps`);
    assert.ok(row.moveRatio < row.segments * 0.15, `${row.segments} segments: a move routes in ${row.moveRatio.toFixed(2)} calibration loops (${row.moveMedian.toFixed(1)} ms)`);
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
  const model = { ...MODEL, layout: Object.fromEntries(arrangedPositions(MODEL, schema)) };
  const editor = renderCanvas(doc, { model, schema, arrange: true });
  assert.ok(editor.querySelector('[data-canvas-action="arrange"]'));
  const wire = editor.querySelector('.pipeline-wire[data-wire="check.report>mark.report"]');
  assert.match(wire.getAttribute('d'), /^M [\d.]+ [\d.]+ L/);
  assert.equal(editor.querySelectorAll('.pipeline-route').length, 10);
  assert.equal(editor.querySelectorAll('.pipeline-route-label').length, 10);
  assert.equal(editor.querySelector('[data-canvas-action="arrange-plus"]').textContent, tEn('pipelineEditor.canvas.arrangePlus'));
  assert.match(editor.querySelector('[data-canvas-action="arrange"]').title, /in columns.*each press/);
  assert.match(editor.querySelector('[data-canvas-action="arrange-plus"]').title, /lines run clear.*each press/);
  for (const action of ['arrange', 'arrange-plus']) {
    assert.equal(renderCanvas(doc, { model, schema, arrange: true, readOnly: true }).querySelector(`[data-canvas-action="${action}"]`), null);
    assert.equal(renderCanvas(doc, { model, schema }).querySelector(`[data-canvas-action="${action}"]`), null);
  }
});

// ─── A seed: another order in the columns, at every press of Arrange ─────────

const layoutKey = (positions) => JSON.stringify([...positions]);

test('Arrange with a seed: the same seed the same layout, another seed mostly another one, as wide as the plain one', () => {
  for (const [name, model] of [['checks', MODEL], ['generated 20', generated(20)]]) {
    const plain = arrangedPositions(model, schema);
    assert.equal(layoutKey(arrangedPositions(model, schema, { seed: 0 })), layoutKey(plain));
    const keys = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((seed) => layoutKey(arrangedPositions(model, schema, { seed })));
    assert.deepEqual([0, 1, 2, 3].map((seed) => layoutKey(arrangedPositions(model, schema, { seed }))), keys.slice(0, 4));
    assert.ok(new Set(keys).size >= 7, `${name}: ${new Set(keys).size} layouts from 9 seeds`);
    for (let seed = 1; seed <= 8; seed++) {
      const seeded = arrangedPositions(model, schema, { seed });
      for (const [node, [x]] of seeded) assert.equal(x < 300, plain.get(node)[0] < 300, `${name}, seed ${seed}: ${node} leaves the first column`);
      const columns = (positions) => new Set([...positions.values()].map(([x]) => x)).size;
      assert.equal(columns(seeded), columns(plain));
    }
  }
});

test('Arrange with a seed: the boxes keep their gaps, a fan-out stays together, no line runs through a card', () => {
  for (const [name, model] of [['checks', MODEL], ['generated 20', generated(20)]]) {
    for (let seed = 1; seed <= 8; seed++) {
      const positions = arrangedPositions(model, schema, { seed });
      assertClear(model, positions);
      const boxes = [...boxesOf(model, positions)];
      boxes.forEach(([ka, A], a) => {
        for (const [kb, B] of boxes.slice(a + 1)) {
          const apartX = Math.max(B.x - A.x - A.width, A.x - B.x - B.width);
          const apartY = Math.max(B.y - A.y - A.height, A.y - B.y - B.height);
          assert.ok(apartX >= LAYOUT_GAPS.column || apartY >= LAYOUT_GAPS.row, `${name}, seed ${seed}: ${ka} and ${kb} keep the gap`);
        }
      });
    }
  }
  const nodes = ['a', 'b', 'c', 'd', 'e', 'f'];
  const edges = nodes.slice(1).map((to) => ({ from: 'a', to }));
  for (let seed = 0; seed < 12; seed++) {
    const at = layeredLayout({ nodes, edges, sizeOf: () => ({ width: 200, height: 60 }), groups: [['b', 'e']], seed });
    const order = nodes.slice(1).sort((p, q) => at.get(p)[1] - at.get(q)[1]);
    assert.equal(Math.abs(order.indexOf('b') - order.indexOf('e')), 1, `seed ${seed}: ${order}`);
  }
});

test('Arrange with a seed: only a few more crossings than the plain order', () => {
  // Columns of eight: each box wired to three scattered ones of the next, or to
  // the two beside it (that one drawn without a crossing, which a shuffled
  // start seldom finds again).
  const nodes = Array.from({ length: 40 }, (_, n) => `n${n}`);
  const between = (rows) => nodes.slice(0, 32).flatMap((from, n) => rows(n % 8).filter((row) => row < 8).map((row) => ({ from, to: nodes[8 * (1 + Math.floor(n / 8)) + row] })));
  for (const [name, edges] of [['scattered', between((n) => [0, 1, 2].map((k) => (n * 3 + k * 5) % 8))], ['a grid', between((n) => [n, n + 1])]]) {
    const crossings = (seed) => {
      const at = layeredLayout({ nodes, edges, sizeOf: () => ({ width: 200, height: 60 }), seed });
      let count = 0;
      edges.forEach((a, i) => {
        for (const b of edges.slice(i + 1)) {
          if (at.get(a.from)[0] === at.get(b.from)[0] && (at.get(a.from)[1] - at.get(b.from)[1]) * (at.get(a.to)[1] - at.get(b.to)[1]) < 0) count++;
        }
      });
      return count;
    };
    const plain = crossings(0);
    assert.equal(plain > 0, name === 'scattered', `${name}: ${plain} crossings in the plain order`);
    for (let seed = 1; seed <= 20; seed++) assert.ok(crossings(seed) <= plain + Math.max(2, Math.ceil(plain / 4)), `${name}, seed ${seed}: ${crossings(seed)} crossings, ${plain} in the plain order`);
  }
});

test('a press of Arrange: the plain layout first, then another one at every press', () => {
  for (const model of [MODEL, generated(20)]) {
    let shown = { ...model, layout: Object.fromEntries([...arrangedPositions(model, schema).keys()].map((node, n) => [node, [n * 50, 0]])) };
    let seed = 0;
    for (let press = 0; press < 6; press++) {
      const again = arrangeAgain(shown, schema, seed);
      assert.equal(again.found, true, `press ${press + 1} finds a layout`);
      assert.ok(again.seed > seed);
      assert.notDeepEqual(again.model.layout, shown.layout);
      assert.deepEqual(again.model.layout, Object.fromEntries(arrangedPositions(model, schema, { seed: again.seed - 1 })));
      if (!press) assert.deepEqual(again.model.layout, Object.fromEntries(arrangedPositions(model, schema)));
      ({ model: shown, seed } = again);
    }
    // Opened again with the plain layout: the first press gives another one at once.
    const first = arrangeAgain({ ...model, layout: Object.fromEntries(arrangedPositions(model, schema)) }, schema);
    assert.equal(first.found, true);
    assert.notDeepEqual(first.model.layout, Object.fromEntries(arrangedPositions(model, schema)));
  }
  const single = arrangeModel({ pipeline: 'one', segments: { only: { type: 'script', command: ['x'] } } }, schema);
  const none = arrangeAgain(single, schema, 3);
  assert.equal(none.found, false);
  assert.equal(none.model, single);
  assert.ok(none.seed > 3);
});

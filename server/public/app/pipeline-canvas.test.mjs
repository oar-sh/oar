import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { parsePipelineText } from '../../../shared/pipeline-format.mjs';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { withAutoLayout } from './pipeline-model-edit.mjs';
import {
  bindCanvas,
  CANVAS_GEOMETRY,
  PIPELINE_CANVAS_CSS,
  ZOOM_LIMITS,
  fitView,
  nodeSize,
  portPosition,
  renderCanvas,
  renderPalette,
  wireKey,
  wirePath,
  zoomAt,
} from './pipeline-canvas.mjs';

const { document: doc } = new JSDOM('<!doctype html><body></body>').window;
const schema = JSON.parse(JSON.stringify(pipelineSchema()));
const MODEL = withAutoLayout(parsePipelineText([
  '---',
  'pipeline: demo',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  design:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: board, type: image }, { name: n, type: list, items: image }]',
  '  review:',
  '    type: check',
  '    inputs: { board: { from: design.board, type: image } }',
  '    on: { redo: design }',
  '---',
  '',
].join('\n')).model);

test('cards, typed port dots, wires and dashed routes', () => {
  const root = renderCanvas(doc, { model: MODEL, schema });
  const nodes = [...root.querySelectorAll('.pipeline-node')].map((node) => [node.dataset.node, node.getAttribute('class')]);
  assert.deepEqual(nodes, [
    ['inputs', 'pipeline-node is-inputs'],
    ['design', 'pipeline-node type-agent'],
    ['review', 'pipeline-node type-check'],
  ]);
  const ports = [...root.querySelectorAll('circle.pipeline-port')].map((dot) => `${dot.dataset.node}.${dot.dataset.side}.${dot.dataset.port}:${dot.getAttribute('class').split(' ').pop()}`);
  assert.deepEqual(ports, [
    'inputs.out.id:type-text',
    'design.in.id:type-untyped',
    'design.out.board:type-image',
    'design.out.n:type-list',
    'review.in.board:type-image',
    'review.out.verdict:type-json',
  ]);
  const wires = [...root.querySelectorAll('path.pipeline-wire[data-wire]')].map((path) => path.dataset.wire);
  assert.deepEqual(wires, ['inputs.id>design.id', 'design.board>review.board']);
  assert.equal(root.querySelectorAll('.pipeline-route').length, 1);
  assert.equal(root.querySelector('.pipeline-route-label').textContent, 'redo');
  assert.equal(root.querySelector('.pipeline-wire[data-wire] title').textContent, 'inputs.id → design.id');
  assert.match(root.querySelector('circle.pipeline-port[data-port="n"] title').textContent, /list<image>/);
});

test('selection, problems, the view transform, read-only and the remove-wire tool', () => {
  const problems = [{ line: 9, message: 'broken', path: ['segments', 'review', 'inputs', 'board'] }];
  const root = renderCanvas(doc, { model: MODEL, schema, selection: { segment: 'design' }, problems, view: { x: 10, y: -5, k: 1.5 } });
  assert.ok(root.querySelector('.pipeline-node[data-node="design"]').classList.contains('is-selected'));
  const review = root.querySelector('.pipeline-node[data-node="review"]');
  assert.ok(review.classList.contains('has-problems'));
  assert.equal(review.querySelector('.pipeline-node-problems text').textContent, '1');
  assert.equal(review.querySelector('.pipeline-node-problems title').textContent, 'line 9: broken');
  assert.equal(root.querySelector('.pipeline-viewport').getAttribute('transform'), 'translate(10 -5) scale(1.5)');
  assert.equal(root.querySelector('[data-canvas-action="remove-wire"]'), null);
  const wired = renderCanvas(doc, { model: MODEL, schema, selection: { wire: { node: 'review', port: 'board' } } });
  assert.ok(wired.querySelector('[data-canvas-action="remove-wire"]'));
  assert.ok(wired.querySelector('.pipeline-wire[data-wire="design.board>review.board"]').classList.contains('is-selected'));
  const readOnly = renderCanvas(doc, { model: MODEL, schema, readOnly: true, readOnlyNote: 'Read-only.', selection: { wire: { node: 'review', port: 'board' } } });
  assert.ok(readOnly.classList.contains('is-read-only'));
  assert.equal(readOnly.querySelector('[data-canvas-action="remove-wire"]'), null);
  assert.equal(readOnly.querySelector('.pipeline-canvas-note').textContent, 'Read-only.');
  assert.deepEqual([...readOnly.querySelectorAll('[data-canvas-action]')].map((b) => b.dataset.canvasAction), ['zoom-in', 'zoom-out', 'fit']);
  const empty = renderCanvas(doc, { model: { pipeline: 'x' }, schema });
  assert.match(empty.querySelector('.pipeline-canvas-empty').textContent, /add one from the palette/);
});

test('the run-viewer hook: step states mark the cards, active wires animate', () => {
  const root = renderCanvas(doc, {
    model: MODEL,
    schema,
    stepStates: new Map([['design', { state: 'running', attempt: 2 }], ['review', { state: 'bogus' }]]),
    activeWires: new Set(['design.board>review.board']),
  });
  const design = root.querySelector('.pipeline-node[data-node="design"]');
  assert.ok(design.classList.contains('is-state-running'));
  assert.equal(design.querySelector('.pipeline-node-type').textContent, 'agent · running (attempt 2)');
  assert.equal([...root.querySelector('.pipeline-node[data-node="review"]').classList].some((name) => name.startsWith('is-state-')), false, 'an unknown state adds no class');
  assert.ok(root.querySelector('.pipeline-wire[data-wire="design.board>review.board"]').classList.contains('is-active'));
  const cancelled = renderCanvas(doc, { model: MODEL, schema, stepStates: new Map([['design', { state: 'cancelled', attempt: 1, label: 'cancelled' }]]) });
  assert.ok(cancelled.querySelector('.pipeline-node[data-node="design"]').classList.contains('is-state-cancelled'));
  assert.match(PIPELINE_CANVAS_CSS, /\.type-owner_gate\.is-state-held[^{]*\{ animation: pipeline-gate-glow/);
});

test('a fan-out is framed with its body and join, behind the wires; the run view can add its progress', () => {
  const fan = withAutoLayout(parsePipelineText([
    '---',
    'pipeline: fan',
    'inputs:',
    '  - { name: refs, type: list, items: { type: text } }',
    'segments:',
    '  split: { type: fanout, inputs: { items: inputs.refs } }',
    '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }] }',
    '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
    '  pack: { type: agent, inputs: { outs: collect.outs } }',
    '---',
    '',
  ].join('\n')).model);
  const root = renderCanvas(doc, { model: fan, schema });
  const frames = [...root.querySelectorAll('.pipeline-fanout')];
  assert.deepEqual(frames.map((frame) => frame.dataset.fanout), ['split']);
  assert.equal(root.querySelector('.pipeline-fanout-label').textContent, 'fan-out split');
  assert.equal(root.querySelector('.pipeline-fanout-frame title').textContent, 'fan-out split: split, sheet, collect');
  // The frame encloses the fanout, its body and its join, and not pack.
  const rect = root.querySelector('.pipeline-fanout-frame');
  const [x, y, width, height] = ['x', 'y', 'width', 'height'].map((name) => Number(rect.getAttribute(name)));
  const inside = (node) => {
    const [left, top] = root.querySelector(`.pipeline-node[data-node="${node}"]`).getAttribute('transform').match(/-?[\d.]+/g).map(Number);
    const size = nodeSize(fan, schema, node);
    return left >= x && top >= y && left + size.width <= x + width && top + size.height <= y + height;
  };
  assert.deepEqual(['split', 'sheet', 'collect', 'pack'].map(inside), [true, true, true, false]);
  // Behind the wires and the cards.
  const layers = [...root.querySelector('.pipeline-viewport').children].map((node) => node.getAttribute('class'));
  assert.deepEqual(layers.slice(0, 3), ['pipeline-fanouts', 'pipeline-wires', 'pipeline-nodes']);
  const running = renderCanvas(doc, { model: fan, schema, fanoutProgress: new Map([['split', 'items 3/10 done']]) });
  assert.equal(running.querySelector('.pipeline-fanout-label').textContent, 'fan-out split · items 3/10 done');
  // No fanout, no frame.
  assert.equal(renderCanvas(doc, { model: MODEL, schema }).querySelectorAll('.pipeline-fanout').length, 0);
  assert.match(PIPELINE_CANVAS_CSS, /\.pipeline-fanout-frame \{[^}]*pointer-events: none/);
});

test('geometry: sizes, port places, wire paths, fit and zoom', () => {
  assert.deepEqual(nodeSize(MODEL, schema, 'design'), { width: CANVAS_GEOMETRY.width, height: CANVAS_GEOMETRY.head + 2 * CANVAS_GEOMETRY.row + CANVAS_GEOMETRY.pad });
  assert.deepEqual(portPosition([100, 50], 'in', 1), [100, 50 + CANVAS_GEOMETRY.head + CANVAS_GEOMETRY.row * 1.5]);
  assert.deepEqual(portPosition([100, 50], 'out', 0), [100 + CANVAS_GEOMETRY.width, 50 + CANVAS_GEOMETRY.head + CANVAS_GEOMETRY.row / 2]);
  assert.equal(wirePath([0, 0], [100, 50]), 'M 0 0 C 50 0, 50 50, 100 50');
  assert.equal(wireKey({ from: { node: 'a', port: 'x' }, to: { node: 'b', port: 'y' } }), 'a.x>b.y');
  assert.deepEqual(fitView([], 100, 100), { x: 0, y: 0, k: 1 });
  const fit = fitView([{ x: 0, y: 0, width: 200, height: 100 }, { x: 1000, y: 400, width: 200, height: 100 }], 620, 280);
  assert.ok(fit.k > ZOOM_LIMITS.min && fit.k < 1);
  assert.deepEqual(fitView([{ x: 30, y: 30, width: 10, height: 10 }], 1000, 1000), { x: 0, y: 0, k: 1 });
  const zoomed = zoomAt({ x: 0, y: 0, k: 1 }, 2, 100, 100);
  assert.deepEqual(zoomed, { x: -100, y: -100, k: 2 });
  assert.equal(zoomAt({ x: 0, y: 0, k: 2.4 }, 2, 0, 0).k, ZOOM_LIMITS.max);
  assert.equal(zoomAt({ x: 0, y: 0, k: 0.31 }, 0.5, 0, 0).k, ZOOM_LIMITS.min);
});

test('the palette: one entry per segment type, disabled on request', () => {
  const palette = renderPalette(doc, schema);
  assert.deepEqual([...palette.querySelectorAll('[data-segment-type]')].map((b) => b.dataset.segmentType), schema.segmentTypes);
  const ownerGate = palette.querySelector('[data-segment-type="owner_gate"]');
  assert.equal(ownerGate.querySelector('.pipeline-palette-label').textContent, 'owner gate');
  assert.equal(ownerGate.querySelector('.pipeline-palette-icon').getAttribute('aria-hidden'), 'true');
  for (const button of palette.querySelectorAll('[data-segment-type]')) {
    assert.ok(button.querySelector('.pipeline-palette-icon').textContent, `${button.dataset.segmentType} has an icon`);
  }
  assert.ok([...renderPalette(doc, schema, { disabled: true }).querySelectorAll('button')].every((b) => b.disabled));
});

test('texts from the file are drawn as text, never as markup', () => {
  const model = withAutoLayout({ pipeline: 'x', segments: { 'a-b': { type: 'agent', outputs: [{ name: 'x_img', type: 'text', description: '<img src=x onerror=alert(1)>' }] } } });
  const root = renderCanvas(doc, { model, schema });
  assert.equal(root.querySelector('img'), null);
  assert.equal(root.querySelector('.pipeline-node-title').textContent, 'a-b');
  assert.match(PIPELINE_CANVAS_CSS, /\.pipeline-port\.type-image/);
});

test('the canvas tools: Arrange and Arrange+ sit after the zoom buttons; a press calls its handler', () => {
  const { window } = new JSDOM('<!doctype html><body></body>');
  const model = withAutoLayout(MODEL, schema);
  const host = window.document.createElement('div');
  host.append(renderCanvas(window.document, { model, schema, arrange: true }));
  window.document.body.append(host);
  assert.deepEqual([...host.querySelectorAll('[data-canvas-action]')].map((b) => b.dataset.canvasAction), ['zoom-in', 'zoom-out', 'fit', 'arrange', 'arrange-plus']);
  const calls = [];
  const was = globalThis.Element;
  globalThis.Element = window.Element;
  try {
    bindCanvas(host, () => ({ view: { x: 0, y: 0, k: 1 }, readOnly: false, positionOf: () => null }), {
      onView: () => calls.push('view'), onArrange: () => calls.push('arrange'), onArrangePlus: () => calls.push('arrange-plus'),
    });
    host.querySelector('[data-canvas-action="arrange-plus"]').click();
    host.querySelector('[data-canvas-action="arrange"]').click();
    host.querySelector('[data-canvas-action="arrange-plus"]').click();
  } finally {
    globalThis.Element = was;
  }
  assert.deepEqual(calls, ['arrange-plus', 'arrange', 'arrange-plus']);
});

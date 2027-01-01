import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { parsePipelineText } from '../../../shared/pipeline-format.mjs';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { withAutoLayout } from './pipeline-model-edit.mjs';
import { HOVER_DELAY_MS, PIPELINE_CANVAS_CSS, bindHoverCard, renderCanvas, renderHoverCard, segmentCardFacts } from './pipeline-canvas.mjs';
import { stepCardFor } from './pipeline-run-viewer.mjs';
import { tEn } from './i18n-test-helper.mjs';

const schema = JSON.parse(JSON.stringify(pipelineSchema()));
const MODEL = withAutoLayout(parsePipelineText([
  '---',
  'pipeline: sketch-lane',
  'executor: { provider: claude, model: opus, effort: medium }',
  'inputs:',
  '  - { name: brief, type: text }',
  'segments:',
  '  draw:',
  '    type: agent',
  '    executor: { effort: high }',
  '    inputs: { brief: inputs.brief }',
  '    outputs: [{ name: board, type: image }]',
  '  judge:',
  '    type: check',
  '    inputs: { board: { from: draw.board, type: image }, notes: { type: text, required: false } }',
  '    on: { redo: draw }',
  '  tidy:',
  '    type: script',
  '    script: tidy.mjs',
  '  nested:',
  '    type: pipeline',
  '    pipeline: other-lane',
  '  speak:',
  '    type: audio',
  '---',
  '',
].join('\n')).model);

test('the facts: name, type, what it runs on, ports with their sources, problems', () => {
  const facts = segmentCardFacts({ model: MODEL, schema, node: 'judge', problems: [{ line: 14, message: 'a gap', path: ['segments', 'judge', 'on'] }, { message: 'elsewhere', path: ['segments', 'draw'] }] });
  assert.equal(facts.title, 'judge');
  assert.equal(facts.type, 'check');
  assert.equal(facts.typeLabel, tEn('pipelineEditor.segmentType.check'));
  assert.equal(facts.runs, tEn('pipelineEditor.hover.inheritedValue', { value: 'claude · opus · medium' }));
  assert.deepEqual(facts.inputs, [{ name: 'board', type: 'image', from: 'draw.board' }, { name: 'notes', type: 'text', optional: true, from: '' }]);
  assert.equal(facts.outputs[0].name, 'verdict');
  assert.deepEqual(facts.problems, ['line 14: a gap']);
  assert.equal(facts.step, null);
  // The segment's own executor wins key by key.
  assert.equal(segmentCardFacts({ model: MODEL, schema, node: 'draw' }).runs, 'claude · opus · high');
  assert.equal(segmentCardFacts({ model: MODEL, schema, node: 'draw' }).inputs[0].from, 'inputs.brief');
  assert.equal(segmentCardFacts({ model: MODEL, schema, node: 'tidy' }).runs, 'script tidy.mjs');
  assert.equal(segmentCardFacts({ model: MODEL, schema, node: 'nested' }).runs, 'calls other-lane');
  assert.equal(segmentCardFacts({ model: MODEL, schema, node: 'speak' }).runs, 'gpt-realtime-2.1-mini · voice marin');
  assert.equal(segmentCardFacts({ model: { segments: { solo: { type: 'agent' } } }, schema, node: 'solo' }).runs, tEn('pipelineEditor.hover.defaultExecutor'));
  const inputs = segmentCardFacts({ model: MODEL, schema, node: 'inputs' });
  assert.equal(inputs.title, tEn('pipelineEditor.canvas.inputs'));
  assert.deepEqual(inputs.outputs, [{ name: 'brief', type: 'text' }]);
  assert.equal(segmentCardFacts({ model: MODEL, schema, node: 'gone' }), null);
});

test('the card: a big name, the type icon, the step of a run', () => {
  const { document: doc } = new JSDOM('<!doctype html><body></body>').window;
  const facts = segmentCardFacts({ model: MODEL, schema, node: 'judge', step: { state: 'failed', label: 'failed', attempt: 2, times: 'started 10:01', wait: '' } });
  const card = renderHoverCard(doc, facts);
  assert.equal(card.getAttribute('class'), 'pipeline-hover-card type-check');
  assert.equal(card.getAttribute('role'), 'tooltip');
  assert.equal(card.querySelector('.pipeline-hover-card-name').textContent, 'judge');
  assert.ok(card.querySelector('svg.pipeline-type-icon.type-check'));
  assert.equal(card.querySelector('.pipeline-hover-card-runs').textContent, tEn('pipelineEditor.hover.inheritedValue', { value: 'claude · opus · medium' }));
  assert.equal(card.querySelector('.pipeline-hover-card-step strong').textContent, 'failed · attempt 2');
  assert.ok(card.querySelector('.pipeline-hover-card-step.is-state-failed'));
  assert.deepEqual([...card.querySelectorAll('.pipeline-hover-card-ports li')].map((li) => li.textContent), [
    'board: image ← draw.board',
    `${tEn('pipelineEditor.port.nameOptional', { name: 'notes: text' })} ← ${tEn('pipelineEditor.hover.notWired')}`,
    'verdict: json',
  ]);
  assert.match(PIPELINE_CANVAS_CSS, /\.pipeline-hover-card-name \{ font-size: 18px/);
  assert.match(PIPELINE_CANVAS_CSS, /\.pipeline-hover-card \{ position: fixed;[^}]*pointer-events: none/);
});

test('a run step for the card: label, attempt, times, wait reason', () => {
  const steps = [
    { id: 's1', segment: 'draw', attempt: 1, state: 'succeeded', startedAt: '2026-12-18T08:00:00.000Z', endedAt: '2026-12-18T08:03:05.000Z' },
    { id: 's2', segment: 'judge', attempt: 2, state: 'waiting', waitReason: 'the queue is full' },
  ];
  const done = stepCardFor(MODEL, steps, 'draw');
  assert.equal(done.label, 'ok');
  assert.match(done.times, /^started .+ · ended .+ · took 3 min 5 s$/);
  const waiting = stepCardFor(MODEL, steps, 'judge');
  assert.equal(waiting.attempt, 2);
  assert.equal(waiting.label, 'waiting: the queue is full');
  assert.equal(waiting.wait, '');
  assert.equal(stepCardFor(MODEL, steps, 'tidy'), null);
});

function setup() {
  const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>', { pretendToBeVisual: true });
  const { window } = dom;
  const host = window.document.getElementById('host');
  const paint = () => host.replaceChildren(renderCanvas(window.document, { model: MODEL, schema }));
  paint();
  const asked = [];
  const card = bindHoverCard(host, (node) => {
    asked.push(node);
    return segmentCardFacts({ model: MODEL, schema, node });
  });
  const node = (id) => host.querySelector(`.pipeline-node[data-node="${id}"]`);
  const pointer = (target, type, pointerType, init = {}) => {
    const event = new window.MouseEvent(type, { bubbles: true, clientX: 50, clientY: 50, ...init });
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    target.dispatchEvent(event);
  };
  return { window, host, paint, card, node, pointer, asked };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('mouse: the card shows after the delay, goes on leave and on a press', async () => {
  const { window, node, pointer, card } = setup();
  pointer(node('draw'), 'pointerover', 'mouse');
  assert.equal(window.document.querySelector('.pipeline-hover-card'), null, 'not at once');
  await wait(HOVER_DELAY_MS + 30);
  const shown = window.document.querySelector('.pipeline-hover-card');
  assert.equal(shown?.dataset.node, 'draw');
  assert.equal(node('draw').getAttribute('aria-describedby'), 'pipeline-hover-card');
  pointer(node('draw'), 'pointerout', 'mouse', { relatedTarget: window.document.body });
  assert.equal(window.document.querySelector('.pipeline-hover-card'), null);
  // Over and out again before the delay: nothing.
  pointer(node('judge'), 'pointerover', 'mouse');
  pointer(node('judge'), 'pointerout', 'mouse', { relatedTarget: window.document.body });
  await wait(HOVER_DELAY_MS + 30);
  assert.equal(card.node(), null);
  // A press (a drag or a pan begins) closes it.
  card.show('judge');
  pointer(node('judge'), 'pointerdown', 'mouse');
  assert.equal(card.node(), null);
});

test('touch: a tap pins the card through repaints; a tap on the background closes it', async () => {
  const { window, host, paint, node, pointer, card } = setup();
  pointer(node('judge'), 'pointerdown', 'touch');
  pointer(node('judge'), 'pointerup', 'touch');
  assert.equal(card.node(), 'judge');
  assert.ok(window.document.querySelector('.pipeline-hover-card.is-pinned'));
  paint();
  await wait(5);
  assert.equal(card.node(), 'judge', 'follows the new card');
  assert.equal(window.document.querySelectorAll('.pipeline-hover-card').length, 1);
  const background = host.querySelector('.pipeline-canvas-svg');
  pointer(background, 'pointerdown', 'touch');
  pointer(background, 'pointerup', 'touch');
  assert.equal(card.node(), null);
  // A drag is no tap.
  pointer(node('draw'), 'pointerdown', 'touch');
  pointer(node('draw'), 'pointerup', 'touch', { clientX: 90 });
  assert.equal(card.node(), null);
});

test('keyboard: a focused card shows it, Escape closes it; a repaint without the node closes it', async () => {
  const { window, host, node, card } = setup();
  const key = (name) => node('draw').dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: name }));
  key('Tab');
  node('draw').dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  assert.equal(card.node(), 'draw');
  key('Escape');
  assert.equal(card.node(), null);
  // Escape with the focus elsewhere on the page closes a pinned card too.
  card.show('draw', undefined, { pinned: true });
  assert.equal(card.node(), 'draw');
  window.document.body.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
  assert.equal(card.node(), null);
  card.show('tidy');
  host.replaceChildren();
  await wait(5);
  assert.equal(card.node(), null);
  assert.equal(window.document.querySelector('.pipeline-hover-card'), null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { parsePipelineText } from '../../../shared/pipeline-format.mjs';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { withAutoLayout } from './pipeline-model-edit.mjs';
import { bindCanvas, renderCanvas } from './pipeline-canvas.mjs';
import { canvasWindowName, createCanvasLink, pipelineCanvasLink, popoutHears, readPipelineDeepLink } from './pipelines-view.mjs';
import { tEn } from './i18n-test-helper.mjs';

const schema = JSON.parse(JSON.stringify(pipelineSchema()));
const MODEL = withAutoLayout(parsePipelineText([
  '---',
  'pipeline: kite-lane',
  'inputs:',
  '  - { name: brief, type: text }',
  'segments:',
  '  sketch:',
  '    type: agent',
  '    inputs: { brief: inputs.brief }',
  '---',
  '',
].join('\n')).model, schema);

// One in-memory channel per name, delivering to every other end of that name, as a browser does.
function fakeChannels() {
  const ends = new Map();
  return class FakeChannel {
    constructor(name) {
      this.name = name;
      if (!ends.has(name)) ends.set(name, new Set());
      ends.get(name).add(this);
    }
    postMessage(data) {
      for (const end of ends.get(this.name)) if (end !== this) end.onmessage?.({ data: structuredClone(data) });
    }
    close() {
      ends.get(this.name).delete(this);
    }
  };
}

test('the pop-out link: `&canvas=1` with the pipeline (and its run), read back and left in place by name', () => {
  const link = pipelineCanvasLink('https://relay.example.com/app?x=1#top', 'ppl_1');
  assert.equal(link, 'https://relay.example.com/app?x=1&pipeline=ppl_1&canvas=1');
  assert.deepEqual(readPipelineDeepLink(link), { pipelineId: 'ppl_1', runId: '', canvas: true, cleanedPath: '/app?x=1' });
  const run = pipelineCanvasLink('https://relay.example.com/', 'ppl_1', 'run_2');
  assert.deepEqual(readPipelineDeepLink(run), { pipelineId: 'ppl_1', runId: 'run_2', canvas: true, cleanedPath: '/' });
  assert.equal(readPipelineDeepLink('https://relay.example.com/?pipeline=ppl_1&canvas=0').canvas, false);
  assert.equal(canvasWindowName('ppl_1'), 'oar-pipeline-canvas-ppl_1');
  assert.equal(canvasWindowName('a b', 'run/2'), 'oar-pipeline-canvas-a_b-run_2');
});

test('the channel: own messages, messages for another end and kinds of the other role are dropped', () => {
  const Channel = fakeChannels();
  const heard = { main: [], pop: [], other: [] };
  const main = createCanvasLink({ role: 'main', pipelineId: 'ppl_1', Channel, me: 'main-a', onMessage: (m) => heard.main.push(m) });
  const pop = createCanvasLink({ role: 'popout', pipelineId: 'ppl_1', Channel, me: 'pop-a', onMessage: (m) => heard.pop.push(m) });
  const other = createCanvasLink({ role: 'popout', pipelineId: 'ppl_2', Channel, me: 'pop-b', onMessage: (m) => heard.other.push(m) });
  pop.post('hello');
  pop.post('state', { model: {} });
  pop.post('edit', { seq: 1 }, 'main-z');
  main.post('state', { ack: {} });
  main.post('edit', { seq: 9 });
  main.post('bye');
  assert.deepEqual(heard.main.map((m) => [m.kind, m.from]), [['hello', 'pop-a']]);
  assert.deepEqual(heard.pop.map((m) => m.kind), ['state', 'bye']);
  assert.deepEqual(heard.other, []);
  main.close();
  pop.close();
  other.close();
  assert.equal(createCanvasLink({ role: 'main', pipelineId: 'ppl_1', Channel: null }), null);
  assert.equal(createCanvasLink({ role: 'judge', pipelineId: 'ppl_1', Channel }), null);
});

test('the pop-out follows one editor tab; a state older than its own last edit is not taken', () => {
  let link = { main: '', sent: 0 };
  let heard = popoutHears(link, { kind: 'state', from: 'main-a', ack: {} }, 'pop-a');
  assert.deepEqual(heard, { link: { main: 'main-a', sent: 0 }, act: 'link' });
  link = heard.link;
  assert.equal(popoutHears(link, { kind: 'state', from: 'main-b', ack: {} }, 'pop-a').act, '');
  link = { ...link, sent: 2 };
  assert.equal(popoutHears(link, { kind: 'state', from: 'main-a', ack: { 'pop-a': 1 } }, 'pop-a').act, '');
  assert.equal(popoutHears(link, { kind: 'state', from: 'main-a', ack: { 'pop-a': 2 } }, 'pop-a').act, 'take');
  assert.equal(popoutHears(link, { kind: 'here', from: 'main-b' }, 'pop-a').act, '');
  assert.equal(popoutHears(link, { kind: 'bye', from: 'main-b' }, 'pop-a').act, '');
  heard = popoutHears(link, { kind: 'bye', from: 'main-a' }, 'pop-a');
  assert.deepEqual(heard, { link: { main: '', sent: 2 }, act: 'unlink' });
  assert.equal(popoutHears(heard.link, { kind: 'here', from: 'main-b' }, 'pop-a').act, 'hello');
  // The next tab (the same one loaded again, or another) knows none of the earlier edits.
  heard = popoutHears(heard.link, { kind: 'state', from: 'main-b', ack: {} }, 'pop-a');
  assert.deepEqual(heard, { link: { main: 'main-b', sent: 0 }, act: 'link' });
  assert.equal(popoutHears(heard.link, { kind: 'state', from: 'main-b', ack: {} }, 'pop-a').act, 'take');
});

test('the window button: pop-out, full screen or close after the zoom buttons; a press calls onWindowTool', () => {
  const { window } = new JSDOM('<!doctype html><body></body>');
  const actions = (windowTool) => [...renderCanvas(window.document, { model: MODEL, schema, windowTool }).querySelectorAll('[data-canvas-action]')].map((b) => b.dataset.canvasAction);
  assert.deepEqual(actions(''), ['zoom-in', 'zoom-out', 'fit']);
  assert.deepEqual(actions('popout'), ['zoom-in', 'zoom-out', 'fit', 'popout']);
  assert.deepEqual(actions('full'), ['zoom-in', 'zoom-out', 'fit', 'full-screen']);
  assert.deepEqual(actions('close'), ['zoom-in', 'zoom-out', 'fit', 'close-full-screen']);
  const host = window.document.createElement('div');
  host.append(renderCanvas(window.document, { model: MODEL, schema, windowTool: 'popout', readOnly: true }));
  window.document.body.append(host);
  assert.equal(host.querySelector('[data-canvas-action="popout"]').getAttribute('aria-label'), tEn('pipelineEditor.canvas.popout'));
  const calls = [];
  const was = globalThis.Element;
  globalThis.Element = window.Element;
  try {
    bindCanvas(host, () => ({ view: { x: 0, y: 0, k: 1 }, readOnly: true, positionOf: () => null }), {
      onView: () => calls.push('view'), onWindowTool: (action) => calls.push(action),
    });
    host.querySelector('[data-canvas-action="popout"]').click();
    host.replaceChildren(renderCanvas(window.document, { model: MODEL, schema, windowTool: 'full' }));
    host.querySelector('[data-canvas-action="full-screen"]').click();
    host.replaceChildren(renderCanvas(window.document, { model: MODEL, schema, windowTool: 'close' }));
    host.querySelector('[data-canvas-action="close-full-screen"]').click();
  } finally {
    globalThis.Element = was;
  }
  assert.deepEqual(calls, ['popout', 'full-screen', 'close-full-screen']);
});

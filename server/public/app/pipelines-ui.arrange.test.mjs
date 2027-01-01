// Arrange and Arrange+ on the Pipelines page: each goes on from its own last
// seed at every press. The page module itself, over a fake relay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { parsePipelineText } from '../../../shared/pipeline-format.mjs';
import { generatedPipelineText } from '../../../scripts/pipeline-routing-bench.mjs';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { arrangedPositions, clearPositions } from './pipeline-model-edit.mjs';

const { window } = new JSDOM('<!doctype html><html><head></head><body><div id="chat-title"></div><div id="messages"></div></body></html>', { url: 'http://localhost/' });
Object.assign(globalThis, {
  window, document: window.document, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
  Element: window.Element, MutationObserver: window.MutationObserver,
  addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window),
});
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true });

const schema = JSON.parse(JSON.stringify(pipelineSchema()));
const text = generatedPipelineText(20);
const { model } = parsePipelineText(text);
const answers = {
  '/api/pipelines': { ok: true, pipelines: [] },
  '/api/pipelines/schema': schema,
  '/api/pipelines/ppl_1': { ok: true, pipeline: { id: 'ppl_1', key: 'demo', title: 'Demo', version: 1, text, model, errors: [], problems: [], state: 'draft', scripts: [] } }, // i18n-ignore: pipeline state value as data
  '/api/pipelines/check': { ok: true, errors: [], problems: [], model: null },
};
globalThis.fetch = async (target) => {
  const body = answers[new URL(String(target), 'http://localhost/').pathname];
  return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({ error: 'not here' }) };
};
console.error = () => {};

const ui = await import('./pipelines-ui.js');
ui.startPipelines();
const ticks = async (count = 4) => { for (let at = 0; at < count; at += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const press = async (action) => {
  document.querySelector(`[data-canvas-action="${action}"]`).dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await ticks();
};
const shown = () => Object.fromEntries([...document.querySelectorAll('.pipeline-node[data-node]')].map((node) => [node.dataset.node, node.getAttribute('transform').match(/-?[\d.]+/g).map(Number)]));
const columns = (seed) => Object.fromEntries(arrangedPositions(model, schema, { seed }));
const clear = (seed) => Object.fromEntries(clearPositions(model, schema, { seed }));

test('opens in columns; every press of Arrange and of Arrange+ takes the next seed of its own', async () => {
  await ui.togglePipelinesView({ focus: 'ppl_1' });
  await ticks();
  assert.deepEqual(shown(), columns(0), 'a text without positions opens in columns');
  await press('arrange');
  assert.deepEqual(shown(), columns(1), 'the plain columns are shown already');
  await press('arrange-plus');
  assert.deepEqual(shown(), clear(0));
  await press('arrange-plus');
  assert.deepEqual(shown(), clear(1));
  await press('arrange');
  assert.deepEqual(shown(), columns(2));
  await press('arrange');
  assert.deepEqual(shown(), columns(3));
  await press('arrange-plus');
  assert.deepEqual(shown(), clear(2));
  assert.equal(new Set([0, 1, 2, 3].flatMap((seed) => [columns(seed), clear(seed)]).map((layout) => JSON.stringify(layout))).size, 8, 'eight different layouts');
});

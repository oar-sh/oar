// A deep link opens a pipeline before the list answers: its Paused switch
// shows at once (the organizer is assumed there), and goes when the list
// then says this relay has no organizer. The page module itself, over a fake
// relay whose list answers only when the test lets it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { pipelineSchema } from '../../routes/pipeline-routes.mjs';

const dom = new JSDOM('<!doctype html><html><head></head><body><div id="chat-title"></div><div id="messages"></div></body></html>', { url: 'http://localhost/' });
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.localStorage = window.localStorage;
globalThis.sessionStorage = window.sessionStorage;
globalThis.Element = window.Element;
globalThis.MutationObserver = window.MutationObserver;
globalThis.addEventListener = window.addEventListener.bind(window);
globalThis.removeEventListener = window.removeEventListener.bind(window);
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true });

const PIPELINE = { id: 'ppl_1', key: 'demo-sync', title: 'Demo sync', version: 1, text: '---\npipeline: demo-sync\n---\n', model: null, errors: [], problems: [], state: 'draft', paused: false, pausedBy: [] }; // i18n-ignore: pipeline state value as data
let answerList = null;
const listAnswered = new Promise((resolve) => { answerList = resolve; });
const json = (body) => ({ ok: true, status: 200, json: async () => body });
globalThis.fetch = async (target, options = {}) => {
  const key = `${options.method || 'GET'} ${new URL(String(target), 'http://localhost/').pathname}`;
  if (key === 'GET /api/pipelines') return json(await listAnswered);
  if (key === 'GET /api/pipelines/schema') return json(JSON.parse(JSON.stringify(pipelineSchema())));
  if (key === 'GET /api/pipelines/ppl_1') return json({ ok: true, pipeline: PIPELINE });
  return { ok: false, status: 404, json: async () => ({ error: 'not here' }) };
};
console.error = () => {};

const ui = await import('./pipelines-ui.js');
const ticks = async (count = 8) => { for (let at = 0; at < count; at += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const pauseSwitch = () => document.querySelector('#messages [data-pipeline-pause="ppl_1"]');

test('opened before the list answers, the Paused switch shows; a list without the organizer takes it away', async () => {
  await ui.togglePipelinesView({ focus: 'ppl_1' });
  await ticks();
  assert.ok(ui.isPipelineEditorOpen());
  assert.ok(pauseSwitch(), 'the switch shows before the list answers');
  answerList({ ok: true, pipelines: [{ ...PIPELINE, org: { pinned: null, tags: [] } }] });
  await ticks();
  assert.ok(ui.isPipelineEditorOpen());
  assert.equal(pauseSwitch(), null, 'the open page repaints without it');
});

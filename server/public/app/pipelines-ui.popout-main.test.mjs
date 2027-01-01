// The editor's tab of a canvas pop-out on the Pipelines page: it takes a
// pop-out's edit made on its current draft (or right after that pop-out's own
// last edit), and answers any other with its state instead: a draft that
// changed meanwhile, or a tab that is read-only (narrow). The page module
// itself, over a fake relay and a fake channel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { parsePipelineText } from '../../../shared/pipeline-format.mjs';
import { generatedPipelineText } from '../../../scripts/pipeline-routing-bench.mjs';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';

const { window } = new JSDOM('<!doctype html><html><head></head><body><div id="chat-title"></div><div id="messages"></div></body></html>', { url: 'http://localhost/' });
Object.assign(globalThis, {
  window, document: window.document, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
  Element: window.Element, MutationObserver: window.MutationObserver,
  addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window),
});
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true });
// A screen that turns narrow on demand.
const narrow = { matches: false, addEventListener() {} };
window.matchMedia = () => narrow;

const channels = [];
globalThis.BroadcastChannel = class {
  constructor(name) {
    this.name = name;
    this.posted = [];
    this.onmessage = null;
    channels.push(this);
  }
  postMessage(message) { this.posted.push(message); }
  close() { this.closed = true; }
};
const link = () => channels.filter((channel) => !channel.closed).at(-1);
const hear = (message) => link().onmessage({ data: message });
const lastState = () => link().posted.filter((message) => message.kind === 'state').at(-1);

const schema = JSON.parse(JSON.stringify(pipelineSchema()));
const modelOf = (count) => parsePipelineText(generatedPipelineText(count)).model;
const checks = [];
const answers = {
  '/api/pipelines': { ok: true, pipelines: [] },
  '/api/pipelines/schema': schema,
  '/api/pipelines/ppl_1': { ok: true, pipeline: { id: 'ppl_1', key: 'demo', title: 'Demo', version: 1, text: generatedPipelineText(3), model: modelOf(3), errors: [], problems: [], state: 'draft', scripts: [] } }, // i18n-ignore: pipeline state value as data
};
globalThis.fetch = async (target, options = {}) => {
  const path = new URL(String(target), 'http://localhost/').pathname;
  if (path === '/api/pipelines/check') {
    const sent = JSON.parse(options.body || '{}');
    checks.push(sent);
    return { ok: true, status: 200, json: async () => ({ ok: true, errors: [], problems: [], model: sent.model ?? null }) };
  }
  const body = answers[path];
  return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({ error: 'not here' }) };
};
console.error = () => {};

const ui = await import('./pipelines-ui.js');
ui.startPipelines();
const ticks = async (count = 6) => { for (let at = 0; at < count; at += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const segmentsOf = (state) => Object.keys(state.model.segments).sort();
const edit = (from, model, seq, base) => hear({ kind: 'edit', from, model, selection: null, seq, base });

test('a pop-out greets the tab: its state carries the draft number', async () => {
  await ui.togglePipelinesView({ focus: 'ppl_1' });
  await ticks();
  hear({ kind: 'hello', from: 'pop-1' });
  hear({ kind: 'hello', from: 'pop-2' });
  await ticks();
  assert.ok(lastState().draft > 0);
  assert.equal(lastState().readOnly, false);
});

test('an edit on the current draft is taken; the next one from the same pop-out too, before it heard back', async () => {
  const base = lastState().draft;
  edit('pop-1', modelOf(4), 1, base);
  await ticks();
  assert.deepEqual(segmentsOf(lastState()), Object.keys(modelOf(4).segments).sort());
  edit('pop-1', modelOf(5), 2, base);
  await ticks();
  assert.deepEqual(segmentsOf(lastState()), Object.keys(modelOf(5).segments).sort());
});

test('an edit on a draft that changed meanwhile (another pop-out\'s edit) is refused: the state comes back', async () => {
  const stale = lastState().draft - 1;
  const before = checks.length;
  edit('pop-2', modelOf(2), 1, stale);
  await ticks();
  assert.equal(checks.length, before, 'nothing checked');
  assert.deepEqual(segmentsOf(lastState()), Object.keys(modelOf(5).segments).sort());
  assert.equal(lastState().ack['pop-2'], 1, 'its edit is answered');
});

test('a narrow tab is read-only: a pop-out\'s edit is refused', async () => {
  narrow.matches = true;
  const before = checks.length;
  edit('pop-1', modelOf(6), 3, lastState().draft);
  await ticks();
  assert.equal(checks.length, before);
  assert.equal(lastState().readOnly, true);
  assert.deepEqual(segmentsOf(lastState()), Object.keys(modelOf(5).segments).sort());
  narrow.matches = false;
});

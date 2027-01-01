// The canvas pop-out (`&canvas=1`) on the Pipelines page: it follows an
// editor's tab over the link, and a saved revision read while it had no
// tab never replaces the draft of a tab that answered meanwhile. Its edits
// name the draft they were made on. The page module itself, over a fake
// relay and a fake channel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

import { parsePipelineText } from '../../../shared/pipeline-format.mjs';
import { generatedPipelineText } from '../../../scripts/pipeline-routing-bench.mjs';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';

const { window } = new JSDOM('<!doctype html><html><head></head><body><div id="chat-title"></div><div id="messages"></div></body></html>', { url: 'http://localhost/?pipeline=ppl_1&canvas=1' });
Object.assign(globalThis, {
  window, document: window.document, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
  Element: window.Element, MutationObserver: window.MutationObserver,
  addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window),
});
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true });

// The link: every channel made, what it posted, and a way to be heard on it.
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

const schema = JSON.parse(JSON.stringify(pipelineSchema()));
const saved = parsePipelineText(generatedPipelineText(3)).model;
const draftOf = (count) => parsePipelineText(generatedPipelineText(count)).model;
const savedPipeline = { id: 'ppl_1', key: 'demo', title: 'Demo', version: 1, text: generatedPipelineText(3), model: saved, errors: [], problems: [], state: 'draft', scripts: [] }; // i18n-ignore: pipeline state value as data

// The pipeline's read: answered at once, or held until let go.
let held = null;
const answers = {
  '/api/pipelines': { ok: true, pipelines: [] },
  '/api/pipelines/schema': schema,
  '/api/pipelines/ppl_1': { ok: true, pipeline: savedPipeline },
};
globalThis.fetch = async (target) => {
  const path = new URL(String(target), 'http://localhost/').pathname;
  const body = answers[path];
  if (path === '/api/pipelines/ppl_1' && held) await held.promise;
  return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({ error: 'not here' }) };
};
console.error = () => {};

const ui = await import('./pipelines-ui.js');
window.togglePipelinesView = ui.togglePipelinesView;
ui.startPipelines();
const ticks = async (count = 6) => { for (let at = 0; at < count; at += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const shownNodes = () => [...document.querySelectorAll('.pipeline-node[data-node]')].map((node) => node.dataset.node).filter((node) => node !== 'inputs').sort();
const nodesOf = (model) => Object.keys(model.segments).sort();
const state = (from, model, extra = {}) => ({ kind: 'state', from, pipelineId: 'ppl_1', model, errors: [], problems: [], selection: null, dirty: true, version: 1, ack: {}, draft: 1, ...extra });

test('the pop-out opens on the saved revision, then takes the first tab that answers', async () => {
  await ui.openPipelineFromAddress();
  await ticks();
  assert.deepEqual(shownNodes(), nodesOf(saved));
  assert.ok(link().posted.some((message) => message.kind === 'hello'));
  hear(state('main-a', draftOf(4)));
  await ticks();
  assert.deepEqual(shownNodes(), nodesOf(draftOf(4)));
});

test('its tab closes and another answers before the saved revision comes: the other tab\'s draft stays', async () => {
  let release;
  held = { promise: new Promise((resolve) => { release = resolve; }) };
  hear({ kind: 'bye', from: 'main-a' });
  await ticks();
  hear(state('main-b', draftOf(5), { draft: 9 }));
  await ticks();
  assert.deepEqual(shownNodes(), nodesOf(draftOf(5)));
  held = null;
  release();
  await ticks();
  assert.deepEqual(shownNodes(), nodesOf(draftOf(5)), 'the late saved revision is dropped');
});

test('an edit in the pop-out names the draft it was made on', async () => {
  const before = link().posted.length;
  document.querySelector('[data-canvas-action="arrange"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await ticks();
  const edit = link().posted.slice(before).find((message) => message.kind === 'edit');
  assert.ok(edit, 'an edit went out');
  assert.equal(edit.to, 'main-b');
  assert.equal(edit.base, 9);
});

test('a tab that is read-only (narrow) makes the pop-out read-only too', async () => {
  hear(state('main-b', draftOf(5), { draft: 10, readOnly: true, ack: { [link().posted[0].from]: 99 } }));
  await ticks();
  assert.equal(document.querySelector('[data-canvas-action="arrange"]'), null);
  assert.match(document.getElementById('messages').textContent, new RegExp(escapeRe(tEn('pipelines.editor.readOnlyMainNarrow'))));
});

// After an edit of its own: the editor loaded again, opened again in the same
// tab, or a second tab once the first closed: each is a new tab on the link.
for (const [how, next] of [['loaded again', 'main-c'], ['opened again in the same tab', 'main-d'], ['a second tab after the first closed', 'main-e']]) {
  test(`after a pop-out edit, a new tab (${how}) is followed, and the next edit goes to it`, async () => {
    const posted = () => link().posted;
    const editsBefore = posted().filter((message) => message.kind === 'edit').length;
    if (!document.querySelector('[data-canvas-action="arrange"]')) hear(state(link().posted.find((m) => m.kind === 'edit')?.to || 'main-b', draftOf(5), { draft: 11, ack: { [posted()[0].from]: 99 } }));
    await ticks();
    document.querySelector('[data-canvas-action="arrange"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await ticks();
    const own = posted().filter((message) => message.kind === 'edit');
    assert.equal(own.length, editsBefore + 1, 'an edit of its own went out');
    hear({ kind: 'bye', from: own.at(-1).to });
    await ticks();
    hear(state(next, draftOf(4), { draft: 2 }));
    await ticks();
    assert.deepEqual(shownNodes(), nodesOf(draftOf(4)));
    hear(state(next, draftOf(6), { draft: 3 }));
    await ticks();
    assert.deepEqual(shownNodes(), nodesOf(draftOf(6)), 'its next state is taken too');
    document.querySelector('[data-canvas-action="arrange"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await ticks();
    const edit = posted().filter((message) => message.kind === 'edit').at(-1);
    assert.equal(edit.to, next);
    assert.equal(edit.seq, 1, 'counted from 1 again');
    assert.equal(edit.base, 3);
  });
}

test('what the pop-out covers takes no focus', async () => {
  const canvas = document.querySelector('.pipeline-tab-body.is-canvas .pipeline-canvas-tab');
  assert.ok(canvas);
  assert.ok(!canvas.closest('[inert]'), 'the canvas itself stays live');
  assert.ok(document.querySelector('[data-pipeline-tab]').closest('[inert]'), 'the editor\'s tabs under it are inert');
  assert.ok(document.getElementById('chat-title').hasAttribute('inert'), 'the page around it is inert');
});

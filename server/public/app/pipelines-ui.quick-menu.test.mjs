// ⚡ in the header: the Quick switches outside the pipelines view. The
// button counts the bar's entries (the header shows it only with some), the
// menu is the bar without ✎, and its taps go to the routes the bar's go to.
// The page module itself, over a fake relay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { HEADER_ACTIONS_CHANGE_EVENT } from './header-priority-actions.mjs';

const dom = new JSDOM('<!doctype html><html><head></head><body><div id="chat-title"></div><button id="quick-switches-btn" hidden>⚡</button><button id="chat-actions-menu-btn">︙</button><div id="messages"></div></body></html>', { url: 'http://localhost/' });
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.localStorage = window.localStorage;
globalThis.sessionStorage = window.sessionStorage;
globalThis.Element = window.Element;
globalThis.MutationObserver = window.MutationObserver;
globalThis.CustomEvent = window.CustomEvent;
globalThis.addEventListener = window.addEventListener.bind(window);
globalThis.removeEventListener = window.removeEventListener.bind(window);
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true });

const pipeline = (over = {}) => ({
  id: 'ppl_1', key: 'demo-sync', title: 'Demo sync', version: 1, state: 'active', agentsMayRun: false, paused: false, pausedBy: [], // i18n-ignore: pipeline state value as data
  controls: [{ key: 'window', type: 'switch', title: 'Window', value: 'off' }], org: { tags: [], pin: null }, ...over,
});
const QUICK = [
  { id: 'q1', pipelineId: 'ppl_1', kind: 'control', controlKey: 'window' },
  { id: 'q2', pipelineId: 'ppl_1', kind: 'agents_may_run' },
  { id: 'q3', pipelineId: 'ppl_1', kind: 'pause' },
];
let listed = { ok: true, pipelines: [pipeline()], organizer: { quick: QUICK, sort: 'name', tags: [] } };
const calls = [];
globalThis.fetch = async (target, options = {}) => {
  const url = new URL(String(target), 'http://localhost/');
  const key = `${options.method || 'GET'} ${url.pathname}`;
  calls.push(options.body ? `${key} ${options.body}` : key);
  if (key === 'GET /api/pipelines') return { ok: true, status: 200, json: async () => listed };
  if (key === 'POST /api/pipelines/ppl_1/controls') return { ok: true, status: 200, json: async () => ({ ok: true, controls: [{ key: 'window', type: 'switch', title: 'Window', value: 'on' }] }) };
  if (key.startsWith('POST /api/pipelines/ppl_1/')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
  return { ok: false, status: 404, json: async () => ({ error: 'not here' }) };
};
console.error = () => {};

let passes = 0;
window.addEventListener(HEADER_ACTIONS_CHANGE_EVENT, () => { passes += 1; });

const ui = await import('./pipelines-ui.js');
ui.startPipelines();

const ticks = async (count = 6) => { for (let at = 0; at < count; at += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const button = () => document.getElementById('quick-switches-btn');
const menu = () => document.querySelector('.pipelines-quick-menu');
const tap = (selector) => {
  const node = menu()?.querySelector(selector);
  assert.ok(node, `${selector} in ${menu()?.innerHTML.slice(0, 300)}`);
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
};

test('at boot the list is read once: ⚡ counts the entries and asks the header for a pass', async () => {
  await ticks();
  assert.equal(button().dataset.count, '3');
  assert.ok(passes >= 1);
  assert.equal(menu(), null);
});

test('the menu is the bar without ✎; its switches take the bar\'s routes', async () => {
  ui.toggleQuickSwitchesMenu();
  assert.equal(button().getAttribute('aria-expanded'), 'true');
  assert.equal(menu().getAttribute('role'), 'dialog');
  assert.equal(menu().querySelectorAll('[data-pipeline-quick-entry]').length, 3);
  assert.equal(menu().querySelector('[data-pipeline-quick-edit]'), null);
  await ticks();
  calls.length = 0;
  tap('[data-pipeline-quick-control="window"]');
  await ticks();
  assert.deepEqual(calls.slice(0, 1), ['POST /api/pipelines/ppl_1/controls {"key":"window","value":"on"}']);
  assert.equal(menu().querySelector('[data-pipeline-quick-control="window"]').getAttribute('aria-checked'), 'true');
  calls.length = 0;
  listed = { ...listed, pipelines: [pipeline({ agentsMayRun: true, controls: [{ key: 'window', type: 'switch', title: 'Window', value: 'on' }] })] };
  tap('[data-pipeline-quick-agents="ppl_1"]');
  await ticks();
  assert.deepEqual(calls.slice(0, 2), ['POST /api/pipelines/ppl_1/agents-may-run {"on":true}', 'GET /api/pipelines']);
  assert.equal(menu().querySelector('[data-pipeline-quick-agents="ppl_1"]').getAttribute('aria-checked'), 'true');
  calls.length = 0;
  tap('[data-pipeline-quick-pause="ppl_1"]');
  await ticks();
  assert.deepEqual(calls.slice(0, 1), ['POST /api/pipelines/ppl_1/pause {"on":true}']);
});

test('Escape, a tap outside and the pipelines view close it; ⚡ again closes it too', async () => {
  const close = (event) => {
    if (!menu()) ui.toggleQuickSwitchesMenu();
    assert.ok(menu());
    event();
    assert.equal(menu(), null);
    assert.equal(button().getAttribute('aria-expanded'), 'false');
  };
  close(() => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  close(() => document.getElementById('chat-title').dispatchEvent(new window.Event('pointerdown', { bubbles: true })));
  close(() => ui.toggleQuickSwitchesMenu());
  ui.toggleQuickSwitchesMenu({ anchor: 'chat-actions-menu-btn' });
  // A tap inside keeps it open.
  menu().dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  assert.ok(menu());
  await ui.togglePipelinesView();
  assert.equal(menu(), null);
  await ticks();
});

test('the last entry gone: ⚡ counts 0 and an open menu closes', async () => {
  listed = { ...listed, organizer: { ...listed.organizer, quick: [] } };
  const before = passes;
  // Opened, it shows what it knew, then reads the relay's current list.
  ui.toggleQuickSwitchesMenu();
  assert.ok(menu());
  await ticks();
  assert.equal(button().dataset.count, '0');
  assert.equal(menu(), null);
  assert.ok(passes > before);
});

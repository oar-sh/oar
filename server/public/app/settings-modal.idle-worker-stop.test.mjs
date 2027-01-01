import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeRe, tEn } from './i18n-test-helper.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// "Stop idle session workers after" in Settings › General: 1 … 24 h and one
// step past 24 h for Never (the default), its help line, the load and the
// save. Rendered against the real index.html.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const { refreshIdleWorkerStopSetting } = await import('./idle-worker-stop-settings-ui.mjs');

const slider = () => document.getElementById('idle-worker-stop-slider');
const label = () => document.getElementById('idle-worker-stop-value');
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

test('the row sits in Settings › General after the quiet-task row: 1 … 25 (Never), Never by default, with its help line', () => {
  assert.ok(slider().closest('#settings-panel-general'));
  assert.equal(slider().type, 'range');
  assert.deepEqual([slider().min, slider().max, slider().step, slider().value], ['1', '25', '1', '25']);
  assert.equal(label().textContent, tEn('bots.idleStop.never'));
  assert.match(document.querySelector('label[for="idle-worker-stop-slider"]').textContent, new RegExp('^' + escapeRe(tEn('shell.settings.general.stopIdleSessionWorkers'))));
  const help = slider().closest('.settings-row').nextElementSibling;
  assert.ok(help.classList.contains('settings-help'));
  assert.match(help.textContent, /^Stops the worker of a session idle this long; the session wakes on its next message/);
  const following = dom.window.Node.DOCUMENT_POSITION_FOLLOWING;
  assert.ok(document.getElementById('task-stall-minutes-slider').compareDocumentPosition(slider()) & following);
});

test('a loaded value lands on the slider; dragging moves the label; a change posts the hours; the last step posts Never', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url: String(url), method: options.method || 'GET', body });
    return json({ hours: body ? body.hours : 3, min: 1, max: 24, never: 0, default: 0 });
  });
  await refreshIdleWorkerStopSetting();
  assert.equal(slider().value, '3');
  assert.equal(label().textContent, tEn('bots.idleStop.hours', { count: 3 }));
  slider().value = '1';
  slider().dispatchEvent(new dom.window.Event('input'));
  assert.equal(label().textContent, tEn('bots.idleStop.hours', { count: 1 }), 'dragging only moves the label');
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
  slider().value = '12';
  slider().dispatchEvent(new dom.window.Event('change'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  slider().value = '25';
  slider().dispatchEvent(new dom.window.Event('change'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const posts = calls.filter((call) => call.method === 'POST');
  assert.ok(posts.every((call) => /\/api\/settings\/idle-worker-stop$/.test(call.url)));
  assert.deepEqual(posts.map((call) => call.body), [{ hours: 12 }, { hours: 0 }]);
  assert.equal(slider().value, '25');
  assert.equal(label().textContent, tEn('bots.idleStop.never'));
  // A second open binds no second listener.
  await refreshIdleWorkerStopSetting();
  slider().value = '2';
  slider().dispatchEvent(new dom.window.Event('change'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.filter((call) => call.method === 'POST').length, 3);
});

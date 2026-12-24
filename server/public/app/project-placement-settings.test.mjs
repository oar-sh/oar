import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Settings → General → Projects: New milestones and New slices, Bottom or
// Top, against the real index.html and a relay double.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
globalThis.Event = dom.window.Event;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const relay = { milestones: 'bottom', slices: 'bottom' };
let refuse = false;
let hold = null;
const requests = [];
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ method, path: url.pathname, body });
  if (url.pathname !== '/api/settings/project-placement') return reply(200, {});
  if (method === 'POST') {
    if (hold) await hold;
    if (refuse) return reply(500, { error: 'Project settings are unavailable' });
    Object.assign(relay, body);
  }
  return reply(200, { ...relay, default: { milestones: 'bottom', slices: 'bottom' } });
};

const settings = await import('./project-placement-settings.js');
const el = (id) => document.getElementById(id);
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('the section is General\'s "Projects", with New milestones and New slices, each Bottom or Top', () => {
  const section = el('settings-section-projects');
  assert.ok(el('settings-panel-general').contains(section));
  assert.equal(section.querySelector('h3').textContent, 'Projects');
  for (const [id, label] of [['project-new-milestones-select', 'New milestones'], ['project-new-slices-select', 'New slices']]) {
    const select = el(id);
    assert.equal(document.querySelector(`label[for="${id}"]`).textContent, label);
    assert.deepEqual([...select.options].map((option) => [option.value, option.textContent]), [['bottom', 'Bottom'], ['top', 'Top']]);
    assert.equal(select.value, 'bottom');
  }
  assert.match(section.textContent, /with Top a new milestone becomes the current one/);
});

test('placementOf: bottom unless a kind says top', () => {
  assert.deepEqual(settings.placementOf(null), { milestones: 'bottom', slices: 'bottom' });
  assert.deepEqual(settings.placementOf({ milestones: 'top', slices: 'up' }), { milestones: 'top', slices: 'bottom' });
});

test('the section loads the relay\'s value; a change saves that kind alone and says so; a refusal shows the value kept', async () => {
  settings.resetProjectPlacementSettingsForTest();
  relay.milestones = 'top';
  await settings.refreshProjectPlacementSection();
  assert.equal(el('project-new-milestones-select').value, 'top');
  assert.equal(el('project-new-slices-select').value, 'bottom');
  assert.equal(el('project-new-slices-select').disabled, false);
  requests.length = 0;
  const slices = el('project-new-slices-select');
  slices.value = 'top';
  slices.dispatchEvent(new window.Event('change'));
  await wait(10);
  assert.deepEqual(requests, [{ method: 'POST', path: '/api/settings/project-placement', body: { slices: 'top' } }]);
  assert.equal(el('project-placement-status').textContent, 'New slices go on top of their milestone.');
  refuse = true;
  const milestones = el('project-new-milestones-select');
  milestones.value = 'bottom';
  milestones.dispatchEvent(new window.Event('change'));
  await wait(10);
  assert.equal(el('project-placement-status').dataset.state, 'error');
  assert.equal(milestones.value, 'top', 'the relay kept top');
  refuse = false;
});

test('while a choice saves both selects are off and a second change sends nothing; they come back with the answer', async () => {
  settings.resetProjectPlacementSettingsForTest();
  relay.milestones = 'bottom';
  relay.slices = 'bottom';
  await settings.refreshProjectPlacementSection();
  requests.length = 0;
  let release;
  hold = new Promise((resolve) => { release = resolve; });
  const milestones = el('project-new-milestones-select');
  const slices = el('project-new-slices-select');
  milestones.value = 'top';
  milestones.dispatchEvent(new window.Event('change'));
  await wait(10);
  assert.equal(milestones.disabled, true, 'off while it saves');
  assert.equal(slices.disabled, true, 'the other one too');
  const second = settings.saveProjectPlacement('slices', 'top');
  await wait(10);
  assert.equal(requests.filter((request) => request.method === 'POST').length, 1, 'a second save sends nothing');
  release();
  hold = null;
  assert.equal(await second, false);
  await wait(10);
  assert.equal(milestones.disabled, false);
  assert.equal(slices.disabled, false);
  assert.equal(milestones.value, 'top');
  assert.equal(slices.value, 'bottom', 'the second change was not saved');
  assert.deepEqual(requests.filter((request) => request.method === 'POST').map((request) => request.body), [{ milestones: 'top' }]);
});

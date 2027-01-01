import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// Settings → General → Pipelines: Agents may tag and group pipelines, against
// the real index.html and a relay double.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Event = dom.window.Event;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const relay = { agentsMayOrganize: false };
let refuse = false;
const requests = [];
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push([method, url.pathname, body]);
  if (url.pathname !== '/api/pipeline-organizer/settings') return reply(200, {});
  if (method === 'POST') {
    if (refuse) return reply(403, { error: 'Only the owner changes this' });
    Object.assign(relay, body);
  }
  return reply(200, { ok: true, sort: 'name', ...relay });
};

const settings = await import('./pipeline-agent-settings.js');
const box = () => document.getElementById('pipeline-agents-organize-toggle');
const line = () => document.getElementById('pipeline-agents-organize-status');
const wait = () => new Promise((resolve) => setTimeout(resolve, 0));

test('General\'s "Pipelines" holds the switch, off and locked until the relay answers; a change saves it; a refusal puts it back', async () => {
  const section = document.getElementById('settings-section-pipelines');
  assert.ok(document.getElementById('settings-panel-general').contains(section));
  assert.equal(document.querySelector('label[for="pipeline-agents-organize-toggle"]').textContent, tEn('shell.settings.general.agentsMayTagGroup'));
  assert.deepEqual([box().checked, box().disabled], [false, true]);
  await settings.refreshPipelineAgentsSection();
  assert.deepEqual([box().checked, box().disabled], [false, false]);
  box().checked = true;
  box().dispatchEvent(new window.Event('change'));
  await wait();
  await wait();
  assert.deepEqual(requests.at(-1), ['POST', '/api/pipeline-organizer/settings', { agentsMayOrganize: true }]);
  assert.deepEqual([box().checked, relay.agentsMayOrganize, line().textContent], [true, true, tEn('pipelineEditor.organize.agentsMay')]);
  refuse = true;
  await settings.savePipelineAgentsOrganize(false);
  assert.deepEqual([box().checked, box().disabled, line().dataset.state, line().textContent], [true, false, 'error', 'Only the owner changes this']);
});

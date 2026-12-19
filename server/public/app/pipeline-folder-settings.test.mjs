import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Settings → Security → Pipeline folder renders into markup that lives in
// index.html, so this runs against the real file.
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

// The relay double: one folder, set by config or by the environment.
const relay = { value: '', source: 'unset', problem: '', workspaceRoot: '/home/dev/ws' };
const requests = [];
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const answer = () => ({ ok: true, ...relay, envName: 'COPILOT_PIPELINE_ROOT' });

globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ method, path: url.pathname, body });
  if (url.pathname !== '/api/settings/pipeline-root') return reply(200, {});
  if (method === 'GET') return reply(200, answer());
  if (method === 'PUT') {
    if (relay.source === 'env') return reply(409, { ok: false, code: 'env', error: 'The pipeline folder is set by the environment (COPILOT_PIPELINE_ROOT); change it there and restart the relay.' });
    if (body.value && !body.value.startsWith('/')) return reply(400, { ok: false, code: 'invalid', error: 'The pipeline folder must be an absolute path (for example /home/dev/pipelines).' });
    relay.value = body.value;
    relay.source = body.value ? 'config' : 'unset';
    return reply(200, answer());
  }
  return reply(405, {});
};

const settings = await import('./pipeline-folder-settings.js');
const el = (id) => document.getElementById(id);

test('the section sits in the Security panel, after Secrets, with its controls', () => {
  const panel = el('settings-panel-security');
  assert.ok(panel.contains(el('pipeline-folder-section')));
  assert.ok(el('secrets-section').compareDocumentPosition(el('pipeline-folder-section')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
  for (const id of ['pipeline-folder-form', 'pipeline-folder-input', 'pipeline-folder-save-btn', 'pipeline-folder-status', 'pipeline-folder-form-status']) assert.ok(el(id), id);
});

test('describePipelineFolder: unset, set, without a workspace root, from the environment, with a problem', () => {
  assert.equal(settings.describePipelineFolder({ value: '', source: 'unset', workspaceRoot: '/home/dev/ws' }), 'Not set: pipeline steps work inside the workspace root (/home/dev/ws).');
  assert.equal(settings.describePipelineFolder({ value: '', source: 'unset', workspaceRoot: '' }), 'Not set, and this relay has no workspace root: it runs no pipeline scripts.');
  assert.equal(settings.describePipelineFolder({ value: '/home/dev/pipelines', source: 'config' }), 'Pipeline steps work inside /home/dev/pipelines.');
  assert.match(settings.describePipelineFolder({ value: 'D:\\pipelines', source: 'env', envName: 'COPILOT_PIPELINE_ROOT' }), /^Set by the environment \(COPILOT_PIPELINE_ROOT\); change it there and restart the relay\. Pipeline steps work inside D:\\pipelines\.$/); // platform-agnostic: the folder is opaque text the relay sent
  assert.match(settings.describePipelineFolder({ value: '/gone', source: 'config', problem: 'The pipeline folder /gone does not exist or cannot be read.' }), /does not exist or cannot be read\. Pipeline steps that need it fail until it is fixed\.$/);
});

test('the person saves, is refused for a relative path, and clears; the status follows', async () => {
  settings.resetPipelineFolderSettingsForTest();
  await settings.refreshPipelineFolderSection();
  assert.match(el('pipeline-folder-status').textContent, /Not set: pipeline steps work inside the workspace root \(\/home\/dev\/ws\)/);
  assert.equal(el('pipeline-folder-input').value, '');
  assert.equal(await settings.savePipelineFolder('relative'), false);
  assert.match(el('pipeline-folder-form-status').textContent, /absolute path/);
  assert.equal(el('pipeline-folder-form-status').dataset.state, 'error');
  assert.equal(await settings.savePipelineFolder('  /home/dev/pipelines  '), true);
  assert.deepEqual(requests.at(-1), { method: 'PUT', path: '/api/settings/pipeline-root', body: { value: '/home/dev/pipelines' } });
  assert.equal(el('pipeline-folder-input').value, '/home/dev/pipelines');
  assert.match(el('pipeline-folder-form-status').textContent, /Saved\. Steps that start from now on use it\./);
  assert.equal(await settings.savePipelineFolder(''), true);
  assert.match(el('pipeline-folder-form-status').textContent, /Cleared/);
  assert.match(el('pipeline-folder-status').textContent, /Not set/);
});

test('set by the environment: the field is read only, Save is hidden and no save is sent', async () => {
  Object.assign(relay, { value: '/home/dev/pipelines', source: 'env' });
  settings.resetPipelineFolderSettingsForTest();
  await settings.refreshPipelineFolderSection();
  assert.equal(el('pipeline-folder-input').readOnly, true);
  assert.equal(el('pipeline-folder-save-btn').hidden, true);
  assert.match(el('pipeline-folder-status').textContent, /^Set by the environment \(COPILOT_PIPELINE_ROOT\)/);
  const before = requests.length;
  assert.equal(await settings.savePipelineFolder('/home/dev/other'), false);
  assert.equal(requests.length, before);
});

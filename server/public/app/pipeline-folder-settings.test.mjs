import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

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
  assert.equal(settings.describePipelineFolder({ value: '', source: 'unset', workspaceRoot: '/home/dev/ws' }), tEn('pipelines.folder.unsetWorkspace', { folder: '/home/dev/ws' }));
  assert.equal(settings.describePipelineFolder({ value: '', source: 'unset', workspaceRoot: '' }), tEn('pipelines.folder.unsetNoWorkspace'));
  assert.equal(settings.describePipelineFolder({ value: '/home/dev/pipelines', source: 'config' }), tEn('pipelines.folder.inside', { folder: '/home/dev/pipelines' }));
  assert.match(settings.describePipelineFolder({ value: 'D:\\pipelines', source: 'env', envName: 'COPILOT_PIPELINE_ROOT' }), new RegExp(`^${escapeRe(`${tEn('pipelines.folder.fromEnv', { name: 'COPILOT_PIPELINE_ROOT' })} ${tEn('pipelines.folder.inside', { folder: 'D:\\pipelines' })}`)}$`)); // platform-agnostic: the folder is opaque text the relay sent
  assert.match(settings.describePipelineFolder({ value: '/gone', source: 'config', problem: 'The pipeline folder /gone does not exist or cannot be read.' }), new RegExp(`does not exist or cannot be read\\. ${escapeRe(tEn('pipelines.folder.problemFails'))}$`));
});

test('the person saves, is refused for a relative path, and clears; the status follows', async () => {
  settings.resetPipelineFolderSettingsForTest();
  await settings.refreshPipelineFolderSection();
  assert.match(el('pipeline-folder-status').textContent, new RegExp(escapeRe(tEn('pipelines.folder.unsetWorkspace', { folder: '/home/dev/ws' }))));
  assert.equal(el('pipeline-folder-input').value, '');
  assert.equal(await settings.savePipelineFolder('relative'), false);
  assert.match(el('pipeline-folder-form-status').textContent, /absolute path/);
  assert.equal(el('pipeline-folder-form-status').dataset.state, 'error');
  assert.equal(await settings.savePipelineFolder('  /home/dev/pipelines  '), true);
  assert.deepEqual(requests.at(-1), { method: 'PUT', path: '/api/settings/pipeline-root', body: { value: '/home/dev/pipelines' } });
  assert.equal(el('pipeline-folder-input').value, '/home/dev/pipelines');
  assert.match(el('pipeline-folder-form-status').textContent, new RegExp(escapeRe(tEn('pipelines.folder.saved'))));
  assert.equal(await settings.savePipelineFolder(''), true);
  assert.equal(el('pipeline-folder-form-status').textContent, tEn('pipelines.folder.cleared'));
  assert.match(el('pipeline-folder-status').textContent, /Not set/);
});

test('set by the environment: the field is read only, Save is hidden and no save is sent', async () => {
  Object.assign(relay, { value: '/home/dev/pipelines', source: 'env' });
  settings.resetPipelineFolderSettingsForTest();
  await settings.refreshPipelineFolderSection();
  assert.equal(el('pipeline-folder-input').readOnly, true);
  assert.equal(el('pipeline-folder-save-btn').hidden, true);
  assert.match(el('pipeline-folder-status').textContent, new RegExp(`^${escapeRe(tEn('pipelines.folder.fromEnv', { name: 'COPILOT_PIPELINE_ROOT' }))}`));
  const before = requests.length;
  assert.equal(await settings.savePipelineFolder('/home/dev/other'), false);
  assert.equal(requests.length, before);
});

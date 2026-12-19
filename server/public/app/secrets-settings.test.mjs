import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Settings → Security → Secrets renders into markup that lives in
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

const MINUTE = 60 * 1000;
const VALUE = 'fake-value-not-a-real-key-0001';
const iso = (minutesAgo) => new Date(Date.now() - minutesAgo * MINUTE).toISOString();

// The relay double keeps values apart and never answers one.
const store = new Map([
  ['API_TOKEN', { createdAt: iso(120), updatedAt: iso(5), lastUsedAt: iso(1), value: 'stored-elsewhere' }],
]);
const requests = [];

function reply(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const listBody = () => ({
  ok: true,
  secrets: [...store].map(([name, { createdAt, updatedAt, lastUsedAt }]) => ({ name, createdAt, updatedAt, lastUsedAt })),
});

globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ method, path: url.pathname, body });
  if (url.pathname === '/api/settings/secrets' && method === 'GET') return reply(200, listBody());
  const match = /^\/api\/settings\/secrets\/([^/]+)$/.exec(url.pathname);
  if (match && method === 'PUT') {
    const name = decodeURIComponent(match[1]);
    if (name === 'BROKEN') return reply(503, { ok: false, error: 'The secret store is not available on this relay.', code: 'SECRET_STORE_UNAVAILABLE' });
    const created = !store.has(name);
    const at = new Date().toISOString();
    store.set(name, { createdAt: store.get(name)?.createdAt || at, updatedAt: at, lastUsedAt: null, value: body.value });
    return reply(created ? 201 : 200, { ok: true, created, secret: { name, createdAt: store.get(name).createdAt, updatedAt: at, lastUsedAt: null } });
  }
  if (match && method === 'DELETE') {
    const name = decodeURIComponent(match[1]);
    if (!store.delete(name)) return reply(404, { ok: false, error: 'No such secret' });
    return reply(200, { ok: true });
  }
  return reply(200, {});
};

const settings = await import('./secrets-settings.js');

const el = (id) => document.getElementById(id);
const rows = () => [...el('secrets-list').querySelectorAll('.secret-row')];

test('the section sits in the Security panel with its controls', () => {
  const panel = el('settings-panel-security');
  assert.ok(panel.contains(el('secrets-section')));
  for (const id of ['secrets-list', 'secrets-status', 'secrets-form', 'secrets-name-input', 'secrets-value-input', 'secrets-save-btn', 'secrets-form-status']) {
    assert.ok(el(id), id);
  }
  assert.equal(el('secrets-value-input').type, 'password');
  assert.equal(el('secrets-value-input').getAttribute('autocomplete'), 'new-password');
});

test('the name and value fields have their visible names as labels', () => {
  assert.deepEqual([...el('secrets-name-input').labels].map((label) => label.textContent), ['Name']);
  assert.deepEqual([...el('secrets-value-input').labels].map((label) => label.textContent), ['Value']);
  assert.equal(el('secrets-name-input').getAttribute('aria-label'), null);
  assert.equal(el('secrets-value-input').getAttribute('aria-label'), null);
});

test('pure helpers: the form check and a row line', () => {
  assert.equal(settings.secretFormProblem('', 'x'), 'Enter a name.');
  const badName = 'A name is a capital letter, then up to 63 capital letters, digits or _.';
  assert.equal(settings.secretFormProblem('api_token', 'x'), badName);
  assert.equal(settings.secretFormProblem('A'.repeat(65), 'x'), badName);
  assert.equal(settings.secretFormProblem('API_TOKEN', ''), 'Enter a value.');
  assert.equal(settings.secretFormProblem('API_TOKEN', 'x'.repeat(8193)), 'A value is 8192 characters at most.');
  assert.equal(settings.secretFormProblem('API_TOKEN', 'x'.repeat(8192)), '');
  assert.equal(settings.describeSecret({ createdAt: iso(120), updatedAt: iso(120), lastUsedAt: null }), 'set 2 h ago · not used yet');
  assert.equal(settings.describeSecret({ createdAt: iso(120), updatedAt: iso(5), lastUsedAt: iso(1) }), 'set 2 h ago · changed 5 min ago · last used 1 min ago');
});

test('the list shows names and times, never a value', async () => {
  settings.resetSecretsSettingsForTest();
  await settings.refreshSecretsSection();
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].dataset.secretName, 'API_TOKEN');
  assert.deepEqual(
    [...rows()[0].querySelectorAll('.security-session-name, .security-session-meta, button')].map((node) => node.textContent),
    ['API_TOKEN', 'set 2 h ago · changed 5 min ago · last used 1 min ago', 'Delete'],
  );
  assert.doesNotMatch(el('secrets-section').textContent, /stored-elsewhere/);
  assert.equal(el('secrets-status').hidden, true);
});

test('saving sends the value once with PUT and empties both fields; the page never shows it', async () => {
  settings.resetSecretsSettingsForTest();
  await settings.refreshSecretsSection();
  requests.length = 0;
  el('secrets-name-input').value = 'HOOK_KEY';
  el('secrets-value-input').value = VALUE;
  el('secrets-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const puts = requests.filter((r) => r.method === 'PUT');
  assert.equal(puts.length, 1);
  assert.equal(puts[0].path, '/api/settings/secrets/HOOK_KEY');
  assert.deepEqual(puts[0].body, { value: VALUE });
  assert.equal(el('secrets-value-input').value, '');
  assert.equal(el('secrets-name-input').value, '');
  assert.equal(el('secrets-form-status').textContent, 'HOOK_KEY was set.');
  assert.deepEqual(rows().map((row) => row.dataset.secretName), ['API_TOKEN', 'HOOK_KEY']);
  assert.ok(!document.body.innerHTML.includes(VALUE));

  assert.equal(await settings.saveSecret('HOOK_KEY', 'another-fake-value'), true);
  assert.equal(el('secrets-form-status').textContent, 'HOOK_KEY was replaced.');
});

test('a bad name is not sent; the value field is emptied anyway', async () => {
  settings.resetSecretsSettingsForTest();
  await settings.refreshSecretsSection();
  requests.length = 0;
  el('secrets-value-input').value = VALUE;
  assert.equal(await settings.saveSecret('lower', VALUE), false);
  assert.equal(requests.length, 0);
  assert.equal(el('secrets-value-input').value, '');
  assert.equal(el('secrets-form-status').dataset.state, 'error');
});

test('a relay without a store: the error shows, the value field is empty', async () => {
  settings.resetSecretsSettingsForTest();
  await settings.refreshSecretsSection();
  el('secrets-value-input').value = VALUE;
  assert.equal(await settings.saveSecret('BROKEN', VALUE), false);
  assert.equal(el('secrets-value-input').value, '');
  assert.equal(el('secrets-form-status').textContent, 'The secret store is not available on this relay.');
  assert.ok(!document.body.innerHTML.includes(VALUE));
});

test('delete takes the row away', async () => {
  settings.resetSecretsSettingsForTest();
  await settings.refreshSecretsSection();
  const before = rows().length;
  assert.equal(await settings.deleteSecret('HOOK_KEY'), true);
  assert.equal(rows().length, before - 1);
  assert.ok(!rows().some((row) => row.dataset.secretName === 'HOOK_KEY'));
  assert.equal(await settings.deleteSecret('NOT_THERE'), false);
});

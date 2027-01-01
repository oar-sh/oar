import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from './i18n-test-helper.mjs';

const minAgo = (count) => tEn('common.ago.round.min', { count });
const hAgo = (count) => tEn('common.ago.round.h', { count });
const SET_CHANGED_USED = [
  tEn('security.secrets.set', { when: hAgo(2) }),
  tEn('security.secrets.changed', { when: minAgo(5) }),
  tEn('security.secrets.lastUsed', { when: minAgo(1) }),
].join(' · ');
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
  secrets: [...store].map(([name, { description = null, createdAt, updatedAt, lastUsedAt, madeBy = { kind: 'owner' }, agentsMayReplace = false }]) => ({ name, description, createdAt, updatedAt, lastUsedAt, madeBy, agentsMayReplace })),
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
    const old = store.get(name);
    if (body.value === undefined && 'agentsMayReplace' in body) {
      if (!old) return reply(404, { ok: false, error: `No secret ${name} is set on this relay.`, code: 'SECRET_NOT_FOUND' });
      old.agentsMayReplace = body.agentsMayReplace === true;
      return reply(200, { ok: true, created: false, secret: { name, agentsMayReplace: old.agentsMayReplace } });
    }
    if (body.value === undefined) {
      if (!old) return reply(404, { ok: false, error: `No secret ${name} is set on this relay.`, code: 'SECRET_NOT_FOUND' });
      old.description = body.description ? String(body.description).trim() : null;
      return reply(200, { ok: true, created: false, secret: { name, description: old.description, createdAt: old.createdAt, updatedAt: old.updatedAt, lastUsedAt: old.lastUsedAt } });
    }
    const at = new Date().toISOString();
    const description = 'description' in body ? body.description || null : old?.description ?? null;
    store.set(name, { description, createdAt: old?.createdAt || at, updatedAt: at, lastUsedAt: null, value: body.value });
    return reply(created ? 201 : 200, { ok: true, created, secret: { name, description, createdAt: store.get(name).createdAt, updatedAt: at, lastUsedAt: null } });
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
  for (const id of ['secrets-list', 'secrets-status', 'secrets-form', 'secrets-name-input', 'secrets-value-input', 'secrets-description-input', 'secrets-save-btn', 'secrets-form-status']) {
    assert.ok(el(id), id);
  }
  assert.equal(el('secrets-value-input').type, 'password');
  assert.equal(el('secrets-value-input').getAttribute('autocomplete'), 'new-password');
});

test('the name and value fields have their visible names as labels', () => {
  assert.deepEqual([...el('secrets-name-input').labels].map((label) => label.textContent), [tEn('shell.settings.security.name')]);
  assert.deepEqual([...el('secrets-value-input').labels].map((label) => label.textContent), ['Value']);
  assert.deepEqual([...el('secrets-description-input').labels].map((label) => label.textContent), ['Description']);
  assert.equal(el('secrets-description-input').maxLength, 200);
  assert.equal(el('secrets-name-input').getAttribute('aria-label'), null);
  assert.equal(el('secrets-value-input').getAttribute('aria-label'), null);
});

test('pure helpers: the form check and a row line', () => {
  assert.equal(settings.secretFormProblem('', 'x'), tEn('security.secrets.enterName'));
  const badName = tEn('security.secrets.namePattern');
  assert.equal(settings.secretFormProblem('api_token', 'x'), badName);
  assert.equal(settings.secretFormProblem('A'.repeat(65), 'x'), badName);
  assert.equal(settings.secretFormProblem('API_TOKEN', ''), tEn('security.secrets.enterValue'));
  assert.equal(settings.secretFormProblem('API_TOKEN', 'x'.repeat(8193)), tEn('security.secrets.valueTooLong', { max: 8192 }));
  assert.equal(settings.secretFormProblem('API_TOKEN', 'x'.repeat(8192)), '');
  assert.equal(settings.secretDescriptionProblem('d'.repeat(200)), '');
  assert.equal(settings.secretDescriptionProblem('d'.repeat(201)), tEn('security.secrets.descriptionTooLong', { max: 200 }));
  // One value for both: two iso() calls a millisecond apart would read as a change.
  const setAt = iso(120);
  assert.equal(settings.describeSecret({ createdAt: setAt, updatedAt: setAt, lastUsedAt: null }), `${tEn('security.secrets.set', { when: hAgo(2) })} · ${tEn('security.secrets.notUsed')}`);
  assert.equal(settings.describeSecret({ createdAt: iso(120), updatedAt: iso(5), lastUsedAt: iso(1) }), SET_CHANGED_USED);
});

test('the list shows names, a description (a muted dash when empty) and times, never a value', async () => {
  settings.resetSecretsSettingsForTest();
  await settings.refreshSecretsSection();
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].dataset.secretName, 'API_TOKEN');
  assert.deepEqual(
    [...rows()[0].querySelectorAll('.security-session-name, .security-session-meta, button')].map((node) => node.textContent),
    ['API_TOKEN', '—', SET_CHANGED_USED, tEn('common.action.delete')],
  );
  assert.equal(rows()[0].querySelector('.secret-description').dataset.empty, 'true');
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
  assert.equal(rows()[1].querySelector('.secret-description').textContent, '—');
  assert.equal(el('secrets-value-input').value, '');
  assert.equal(el('secrets-name-input').value, '');
  assert.equal(el('secrets-form-status').textContent, tEn('security.secrets.wasSet', { name: 'HOOK_KEY' }));
  assert.deepEqual(rows().map((row) => row.dataset.secretName), ['API_TOKEN', 'HOOK_KEY']);
  assert.ok(!document.body.innerHTML.includes(VALUE));

  assert.equal(await settings.saveSecret('HOOK_KEY', 'another-fake-value'), true);
  assert.equal(el('secrets-form-status').textContent, tEn('security.secrets.replaced', { name: 'HOOK_KEY' }));
});

test('a description typed in the form goes with the value; an empty one is not sent, so a replace keeps it', async () => {
  settings.resetSecretsSettingsForTest();
  await settings.refreshSecretsSection();
  requests.length = 0;
  el('secrets-name-input').value = 'CHAT_BOT';
  el('secrets-value-input').value = VALUE;
  el('secrets-description-input').value = '  Chat bot, platform A ';
  el('secrets-form').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(requests.find((r) => r.method === 'PUT').body, { value: VALUE, description: 'Chat bot, platform A' });
  assert.equal(el('secrets-description-input').value, '');
  const row = () => rows().find((entry) => entry.dataset.secretName === 'CHAT_BOT');
  assert.equal(row().querySelector('.secret-description').textContent, 'Chat bot, platform A');
  assert.equal(row().querySelector('.secret-description').dataset.empty, 'false');
  requests.length = 0;
  assert.equal(await settings.saveSecret('CHAT_BOT', 'another-fake-value', ''), true);
  assert.deepEqual(requests.find((r) => r.method === 'PUT').body, { value: 'another-fake-value' });
  assert.equal(row().querySelector('.secret-description').textContent, 'Chat bot, platform A');
  requests.length = 0;
  assert.equal(await settings.saveSecret('CHAT_BOT', 'another-fake-value', 'd'.repeat(201)), false);
  assert.equal(requests.length, 0);
  assert.equal(el('secrets-form-status').textContent, tEn('security.secrets.descriptionTooLong', { max: 200 }));
});

test('a description is edited in place: Enter saves without the value, Escape keeps it, empty clears it', async () => {
  settings.resetSecretsSettingsForTest();
  await settings.refreshSecretsSection();
  const row = () => rows().find((entry) => entry.dataset.secretName === 'API_TOKEN');
  const key = (input, name) => input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  row().querySelector('.secret-description').click();
  let input = row().querySelector('.secret-description-input');
  assert.ok(input);
  assert.equal(input.value, '');
  assert.equal(input.getAttribute('aria-label'), tEn('security.secrets.descriptionOf', { name: 'API_TOKEN' }));
  requests.length = 0;
  input.value = 'Build bot, platform B';
  key(input, 'Enter');
  await settle();
  assert.deepEqual(requests.filter((r) => r.method === 'PUT').map((r) => [r.path, r.body]), [['/api/settings/secrets/API_TOKEN', { description: 'Build bot, platform B' }]]);
  assert.equal(row().querySelector('.secret-description-input'), null);
  assert.equal(row().querySelector('.secret-description').textContent, 'Build bot, platform B');

  row().querySelector('.secret-description').click();
  input = row().querySelector('.secret-description-input');
  assert.equal(input.value, 'Build bot, platform B');
  requests.length = 0;
  input.value = 'not kept';
  key(input, 'Escape');
  await settle();
  assert.equal(requests.length, 0);
  assert.equal(row().querySelector('.secret-description').textContent, 'Build bot, platform B');

  // Unchanged: nothing is sent.
  row().querySelector('.secret-description').click();
  key(row().querySelector('.secret-description-input'), 'Enter');
  await settle();
  assert.equal(requests.length, 0);

  row().querySelector('.secret-description').click();
  input = row().querySelector('.secret-description-input');
  input.value = '   ';
  key(input, 'Enter');
  await settle();
  assert.deepEqual(requests.filter((r) => r.method === 'PUT').map((r) => r.body), [{ description: null }]);
  assert.equal(row().querySelector('.secret-description').textContent, '—');
  assert.ok(!document.body.innerHTML.includes('stored-elsewhere'));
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

test('an agent-made secret reads who made it and has no tick; an owner-made one has the "agents may replace" tick, sent alone', async () => {
  // One stamp: set and never changed (two iso() calls can fall a millisecond apart).
  const setAt = iso(10);
  store.set('AGENT_TOKEN', { createdAt: setAt, updatedAt: setAt, lastUsedAt: null, value: 'stored-elsewhere', madeBy: { kind: 'agent', conversationId: 'conv-1', title: 'Demo session', relay: 'this' } });
  store.set('OWNER_TOKEN', { createdAt: setAt, updatedAt: setAt, lastUsedAt: null, value: 'stored-elsewhere' });
  settings.resetSecretsSettingsForTest();
  await settings.refreshSecretsSection();
  const byName = (name) => rows().find((row) => row.dataset.secretName === name);
  assert.equal(byName('AGENT_TOKEN').querySelector('.security-session-meta').textContent, [tEn('security.secrets.madeByAgent', { title: 'Demo session' }), tEn('security.secrets.set', { when: minAgo(10) }), tEn('security.secrets.notUsed')].join(' · '));
  assert.equal(byName('AGENT_TOKEN').querySelector('.secret-replace-input'), null);
  const tick = byName('OWNER_TOKEN').querySelector('.secret-replace-input');
  assert.equal(byName('OWNER_TOKEN').querySelector('.secret-replace').textContent, ` ${tEn('security.secrets.agentsMayReplace')}`);
  assert.equal(tick.checked, false);
  requests.length = 0;
  tick.checked = true;
  tick.dispatchEvent(new Event('change'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(requests, [{ method: 'PUT', path: '/api/settings/secrets/OWNER_TOKEN', body: { agentsMayReplace: true } }]);
  assert.equal(byName('OWNER_TOKEN').querySelector('.secret-replace-input').checked, true);
  assert.equal(settings.describeSecretMaker({ madeBy: { kind: 'owner' } }), '');
  assert.equal(settings.describeSecretMaker({ madeBy: { kind: 'agent', title: '' } }), tEn('security.secrets.madeByAgentSession'));
  assert.equal(el('secrets-list').textContent.includes('stored-elsewhere'), false);
  store.delete('AGENT_TOKEN');
  store.delete('OWNER_TOKEN');
});

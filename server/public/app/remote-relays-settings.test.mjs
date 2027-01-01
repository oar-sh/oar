import test from 'node:test';
import assert from 'node:assert/strict';

import { tEn, escapeRe } from './i18n-test-helper.mjs';
import { setActiveLocale } from './i18n-core.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';


// Settings → Relays renders into markup that lives in index.html, so this runs
// against the real file: a renamed or dropped id fails here, not in the
// browser. JSDOM does not execute the page's scripts or inline handlers, so the
// handlers bootstrap.js exposes are called directly.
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

const nativeSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
  const timer = nativeSetInterval(...args);
  timer?.unref?.();
  return timer;
};

let confirmAnswer = true;
const confirmPrompts = [];
const alerts = [];
globalThis.confirm = (text) => { confirmPrompts.push(String(text)); return confirmAnswer; };
globalThis.alert = (text) => { alerts.push(String(text)); };
window.confirm = globalThis.confirm;
window.alert = globalThis.alert;

const MINUTE = 60 * 1000;
const LINUX = {
  id: 'rr-1',
  relayId: 'relay-b',
  name: 'linux-test',
  url: 'https://relay-b.example.test',
  host: 'relay-b.example.test',
  permission: 'full',
  addedBy: 'user',
  addedAt: '2026-09-27T08:00:00.000Z',
  version: '0.9.4',
  platform: 'linux',
  lastSeenAt: new Date(Date.now() - 5 * MINUTE).toISOString(),
  lastStatus: 'online',
  lastError: null,
  protocol: 1,
  tokenMode: 'own',
  httpWarning: null,
};
const WIN = {
  id: 'rr-2',
  relayId: 'relay-c',
  name: 'win-test-2',
  url: 'http://127.0.0.1:3351',
  host: '127.0.0.1',
  permission: 'prompt',
  addedBy: 'pairing',
  addedAt: '2026-09-27T08:00:00.000Z',
  version: '0.9.4',
  platform: 'win32',
  lastSeenAt: null,
  lastStatus: 'offline',
  lastError: 'connect ECONNREFUSED 127.0.0.1:3351',
  protocol: 1,
  tokenMode: 'custom',
  httpWarning: 'Plain http on loopback (for example an SSH port forward).',
};
const SELF = { relayId: 'relay-a', name: 'win-test', version: '0.9.4', platform: 'win32', publicUrl: 'https://relay-a.example.test', inboundEnabled: true, defaultName: 'devbox' };

// ─── A scripted relay ────────────────────────────────────────────────────────
const requests = [];
let listPayload = { relays: [LINUX, WIN], self: SELF };
let relaySettings = { publicUrl: 'https://relay-a.example.test', inboundEnabled: true };
let pwaAppName = 'win-test';
let onPwaAppNamePost = null;
const addAnswers = [];

function reply(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ method, path: url.pathname, body });
  if (url.pathname === '/api/remote-relays' && method === 'GET') return reply(200, listPayload);
  if (url.pathname === '/api/remote-relays' && method === 'POST') {
    const [status, answer] = addAnswers.shift() || [500, { ok: false, error: 'no scripted answer' }];
    return reply(status, answer);
  }
  if (url.pathname === '/api/settings/pwa-app-name' && method === 'GET') return reply(200, { appName: pwaAppName, defaultName: 'OAR' });
  if (url.pathname === '/api/settings/pwa-app-name' && method === 'POST') {
    pwaAppName = body.appName;
    // The relay announces the rename (remote_relays_updated) before it answers.
    onPwaAppNamePost?.(pwaAppName);
    return reply(200, { appName: pwaAppName, defaultName: 'OAR' });
  }
  if (url.pathname === '/api/settings/remote-relays' && method === 'GET') return reply(200, relaySettings);
  if (url.pathname === '/api/settings/remote-relays' && method === 'POST') {
    if (body?.publicUrl && !/^https?:\/\//.test(body.publicUrl)) {
      return reply(400, { ok: false, error: 'Only https:// (or http:// on loopback and private networks) is supported' });
    }
    relaySettings = { ...relaySettings, ...body };
    return reply(200, { ok: true, ...relaySettings });
  }
  const rowMatch = /^\/api\/remote-relays\/([^/]+)(\/check)?$/.exec(url.pathname);
  if (rowMatch) {
    const id = decodeURIComponent(rowMatch[1]);
    const relay = listPayload.relays.find((entry) => entry.id === id)
      || (listPayload.inbound || []).find((entry) => entry.id === id);
    if (!relay) return reply(404, { ok: false, error: 'Unknown remote relay' });
    if (rowMatch[2] && method === 'POST') {
      const checked = { ...relay, lastStatus: 'online', lastError: null, lastSeenAt: new Date().toISOString() };
      listPayload = { ...listPayload, relays: listPayload.relays.map((entry) => (entry.id === id ? checked : entry)) };
      return reply(200, { ok: true, relay: checked });
    }
    if (method === 'PATCH') {
      const patched = { ...relay, ...body };
      listPayload = { ...listPayload, relays: listPayload.relays.map((entry) => (entry.id === id ? patched : entry)) };
      return reply(200, { ok: true, relay: patched });
    }
    if (method === 'DELETE') {
      listPayload = { ...listPayload, relays: listPayload.relays.filter((entry) => entry.id !== id), inbound: (listPayload.inbound || []).filter((entry) => entry.id !== id) };
      return reply(200, { ok: true });
    }
  }
  return reply(200, {});
};

const store = await import('./remote-relays-store.mjs');
const { selectSettingsTab } = await import('./settings-tabs.js');
const settings = await import('./remote-relays-settings.js');

const el = (id) => document.getElementById(id);
const rows = () => [...el('remote-relays-list').querySelectorAll('.remote-relay-row')];
const row = (id) => rows().find((node) => node.dataset.relayId === id);
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function freshSection() {
  store.resetRemoteRelaysStoreForTests();
  settings.resetRemoteRelaysSettingsForTests();
  listPayload = { relays: [LINUX, WIN], self: SELF };
  relaySettings = { publicUrl: 'https://relay-a.example.test', inboundEnabled: true };
  addAnswers.length = 0;
  requests.length = 0;
  alerts.length = 0;
  confirmPrompts.length = 0;
  confirmAnswer = true;
  el('remote-relays-add-url-input').value = '';
  el('remote-relays-add-token-input').value = '';
  el('remote-relays-add-token-row').hidden = true;
  el('remote-relays-use-token-btn').hidden = false;
  el('remote-relays-pair-back-toggle').checked = true;
  await settings.refreshRemoteRelaysSection();
}

test('the Relays tab is a deep-linkable settings tab', () => {
  const { tab } = selectSettingsTab('relays');
  assert.equal(tab, 'relays');
  assert.equal(el('settings-tab-relays').getAttribute('aria-selected'), 'true');
  assert.equal(el('settings-panel-relays').hidden, false);
  assert.equal(el('settings-panel-general').hidden, true);
  assert.equal(el('settings-tab-relays').textContent.trim(), tEn('shell.settings.tabs.relays'));
});

test('Relays leads with the editable "Relay name" (the PWA app name), ids unchanged', () => {
  const label = document.querySelector('label[for="pwa-app-name-input"]');
  assert.equal(label.textContent.trim(), tEn('shell.settings.relays.relayName'));
  const input = el('pwa-app-name-input');
  assert.equal(input.getAttribute('aria-label'), tEn('shell.settings.relays.relayName'));
  assert.match(input.parentElement.querySelector('.settings-help').textContent, /^Shown to other relays and used as the installed app's name\./);
  assert.equal(input.closest('[data-settings-panel]').id, 'settings-panel-relays');
  assert.equal(input.closest('#remote-relays-self-section'), el('settings-panel-relays').firstElementChild);
  // The name is edited here only: no read-only copy pointing elsewhere.
  assert.equal(document.querySelectorAll('[id="pwa-app-name-input"]').length, 1);
  assert.equal(el('remote-relays-self-name'), null);
  assert.doesNotMatch(el('settings-panel-relays').textContent, /Change it under General/);
});

test('"This relay": name, public address, the restart settings, then the inbound switch', async () => {
  await freshSection();
  const order = ['pwa-app-name-input', 'remote-relays-public-url-input', 'restart-resume-toggle', 'relay-restart-max-wait-select', 'remote-relays-inbound-toggle'];
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(el(order[i - 1]).compareDocumentPosition(el(order[i])) & document.defaultView.Node.DOCUMENT_POSITION_FOLLOWING, `${order[i - 1]} before ${order[i]}`);
    assert.ok(el(order[i]).closest('#settings-panel-relays'), `${order[i]} in Relays`);
  }
  assert.equal(el('remote-relays-public-url-input').value, 'https://relay-a.example.test');
  // Opened on localhost: no useful default to offer another relay.
  assert.equal(el('remote-relays-public-url-input').placeholder, 'https://…');
  assert.equal(el('remote-relays-inbound-toggle').checked, true);
  assert.equal(el('remote-relays-inbound-toggle').disabled, false);
  assert.equal(document.querySelector('label[for="remote-relays-inbound-toggle"]').textContent.trim(), tEn('shell.settings.relays.acceptPromptsOtherRelays'));
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('an empty Relay name shows the name the relay goes by then, not "OAR"', async () => {
  await freshSection();
  assert.equal(el('pwa-app-name-input').placeholder, 'devbox');
  store.setRemoteRelaysSnapshot({ relays: [LINUX], self: { ...SELF, defaultName: 'devbox-2' } });
  assert.equal(el('pwa-app-name-input').placeholder, 'devbox-2');
});

test('a rename on another device reaches the field, but not while it is being typed in', async () => {
  await freshSection();
  const input = el('pwa-app-name-input');
  input.blur();
  // The relay announces the new name with the list (remote_relays_updated).
  pwaAppName = 'renamed-elsewhere';
  requests.length = 0;
  store.setRemoteRelaysSnapshot({ relays: [LINUX], self: { ...SELF, name: 'renamed-elsewhere' } });
  await tick();
  assert.ok(requests.some((r) => r.method === 'GET' && r.path === '/api/settings/pwa-app-name'), 'the name is read again');
  assert.equal(input.value, 'renamed-elsewhere');

  // Same name again: nothing to read.
  requests.length = 0;
  store.setRemoteRelaysSnapshot({ relays: [LINUX], self: { ...SELF, name: 'renamed-elsewhere' } });
  await tick();
  assert.equal(requests.some((r) => r.path === '/api/settings/pwa-app-name'), false);

  // Typing: the field keeps what is typed.
  input.focus();
  input.value = 'half-typ';
  pwaAppName = 'renamed-again';
  store.setRemoteRelaysSnapshot({ relays: [LINUX], self: { ...SELF, name: 'renamed-again' } });
  await tick();
  assert.equal(input.value, 'half-typ');
  input.blur();
  pwaAppName = 'win-test';
});

test('your own renames each say so and tell the Relays tab; the announcement starts no read', async () => {
  await freshSection();
  const pwa = await import('./pwa-install.js');
  const told = [];
  const listen = (event) => told.push(event.detail.name);
  window.addEventListener(settings.RELAY_NAME_CHANGED_EVENT, listen);
  onPwaAppNamePost = (name) => {
    listPayload = { relays: [LINUX], self: { ...SELF, name } };
    store.setRemoteRelaysSnapshot(listPayload);
  };
  try {
    for (const name of ['Mine 1', 'Mine 2', 'Mine 3']) {
      requests.length = 0;
      await pwa.updatePwaAppName(name);
      assert.equal(el('relay-toast').textContent, tEn('core.relayName.updated', { name }), name);
      assert.equal(el('pwa-app-name-input').value, name);
      await tick();
      assert.equal(requests.some((r) => r.method === 'GET' && r.path === '/api/settings/pwa-app-name'), false, `${name}: no read of a name this page saved`);
    }
    assert.deepEqual(told, ['Mine 1', 'Mine 2', 'Mine 3']);
  } finally {
    onPwaAppNamePost = null;
    listPayload = { relays: [LINUX, WIN], self: SELF };
    window.removeEventListener(settings.RELAY_NAME_CHANGED_EVENT, listen);
    pwaAppName = 'win-test';
  }
});

test('a rename still says so when a read of the name started while it was saved', async () => {
  await freshSection();
  const pwa = await import('./pwa-install.js');
  const told = [];
  const listen = (event) => told.push(event.detail.name);
  window.addEventListener(settings.RELAY_NAME_CHANGED_EVENT, listen);
  // A read that overtakes the save (it bumps the request sequence).
  onPwaAppNamePost = () => pwa.syncPwaAppNameInput();
  try {
    await pwa.updatePwaAppName('Overtaken');
    assert.equal(el('relay-toast').textContent, tEn('core.relayName.updated', { name: 'Overtaken' }));
    assert.deepEqual(told, ['Overtaken']);
    // The read, the newest request, paints the field.
    await tick();
    assert.equal(el('pwa-app-name-input').value, 'Overtaken');
  } finally {
    onPwaAppNamePost = null;
    window.removeEventListener(settings.RELAY_NAME_CHANGED_EVENT, listen);
    pwaAppName = 'win-test';
  }
});

test('switching to the Relays tab reads the relay name again', async () => {
  await freshSection();
  const input = el('pwa-app-name-input');
  input.blur();
  selectSettingsTab('general');
  pwaAppName = 'renamed-meanwhile';
  requests.length = 0;
  selectSettingsTab('relays');
  await tick();
  assert.ok(requests.some((r) => r.method === 'GET' && r.path === '/api/settings/pwa-app-name'));
  assert.ok(requests.some((r) => r.method === 'GET' && r.path === '/api/remote-relays'));
  assert.equal(input.value, 'renamed-meanwhile');
  // Already on Relays: selecting it again reads nothing.
  requests.length = 0;
  selectSettingsTab('relays');
  await tick();
  assert.equal(requests.some((r) => r.path === '/api/settings/pwa-app-name'), false);
  pwaAppName = 'win-test';
});

test('each remote renders its dot, name, host, version, last seen and controls', async () => {
  await freshSection();
  assert.deepEqual(rows().map((node) => node.dataset.relayId), ['rr-1', 'rr-2']);
  assert.equal(el('remote-relays-empty').hidden, true);

  const linux = row('rr-1');
  assert.equal(linux.querySelector('.remote-relay-dot').dataset.status, 'online');
  assert.equal(linux.querySelector('.remote-relay-dot').title, tEn('common.status.online'));
  assert.equal(linux.querySelector('.remote-relay-name').textContent, 'linux-test');
  assert.equal(linux.querySelector('.remote-relay-tag'), null);
  assert.equal(linux.querySelector('.remote-relay-detail').textContent, `relay-b.example.test · OAR 0.9.4 · ${tEn('relays.row.seen', { when: tEn('relays.ago.minutes', { count: 5 }) })}`);
  assert.equal(linux.querySelector('.remote-relay-http-warning'), null);
  const select = linux.querySelector('select.remote-relay-permission-select');
  assert.equal(select.value, 'full');
  assert.deepEqual([...select.options].map((option) => [option.value, option.textContent]), [
    ['read', tEn('relays.permission.read')],
    ['prompt', tEn('relays.permission.prompt')],
    ['full', tEn('relays.permission.full')],
  ]);
  assert.match(linux.querySelector('.remote-relay-permission').textContent, new RegExp(`^${escapeRe(tEn('relays.row.agentsMay'))}`));
  const open = linux.querySelector('a.remote-relay-open');
  assert.equal(open.getAttribute('href'), 'https://relay-b.example.test');
  assert.equal(open.target, '_blank');
  assert.equal(open.rel, 'noopener');
  assert.equal(linux.querySelector('.remote-relay-check').textContent, tEn('relays.row.check'));
  assert.equal(linux.querySelector('.remote-relay-remove').textContent, tEn('common.action.remove'));

  const win = row('rr-2');
  const dot = win.querySelector('.remote-relay-dot');
  assert.equal(dot.dataset.status, 'offline');
  assert.equal(dot.title, 'connect ECONNREFUSED 127.0.0.1:3351');
  assert.equal(win.querySelector('.remote-relay-tag').textContent, tEn('relays.row.pairedAuto'));
  assert.equal(win.querySelector('.remote-relay-detail').textContent, `127.0.0.1 · OAR 0.9.4 · ${tEn('relays.row.notReached')}`);
  assert.equal(win.querySelector('.remote-relay-error').textContent, 'connect ECONNREFUSED 127.0.0.1:3351');
  assert.match(win.querySelector('.remote-relay-http-warning').textContent, /Plain http on loopback/);
  assert.equal(win.querySelector('select').value, 'prompt');
});

test('unknown and error states get grey and red dots with the reason as tooltip', async () => {
  await freshSection();
  store.setRemoteRelaysSnapshot({
    relays: [
      { ...LINUX, lastStatus: 'unknown', lastSeenAt: null }, // i18n-ignore: protocol values, not shown
      { ...WIN, lastStatus: 'unauthorized', lastError: 'The other relay rejected the token (401)' },
    ],
  });
  assert.equal(row('rr-1').querySelector('.remote-relay-dot').dataset.status, 'unknown'); // i18n-ignore: protocol values, not shown
  assert.equal(row('rr-1').querySelector('.remote-relay-dot').title, tEn('relays.status.unknown'));
  assert.equal(row('rr-2').querySelector('.remote-relay-dot').dataset.status, 'unauthorized');
  assert.equal(row('rr-2').querySelector('.remote-relay-dot').title, 'The other relay rejected the token (401)');
});

test('an empty list says so', async () => {
  await freshSection();
  store.setRemoteRelaysSnapshot({ relays: [], self: SELF });
  assert.equal(rows().length, 0);
  assert.equal(el('remote-relays-empty').hidden, false);
  assert.match(el('remote-relays-empty').textContent, new RegExp(escapeRe(tEn('relays.list.empty'))));
});

test('"Agents may" saves the permission', async () => {
  await freshSection();
  const select = row('rr-1').querySelector('select');
  select.value = 'read';
  select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await settle();
  const patch = requests.find((entry) => entry.method === 'PATCH');
  assert.deepEqual(patch, { method: 'PATCH', path: '/api/remote-relays/rr-1', body: { permission: 'read' } });
  assert.equal(row('rr-1').querySelector('select').value, 'read');
  assert.deepEqual(alerts, []);
});

test('each relay\'s two checkboxes have ids of that relay, and the label around each is its label', async () => {
  await freshSection();
  const boxes = [...row('rr-1').querySelectorAll('input[type="checkbox"]')];
  assert.deepEqual(boxes.map((node) => node.id), ['remote-relay-browser-access-rr-1', 'remote-relay-pipeline-scripts-rr-1']);
  for (const node of boxes) {
    assert.equal(document.querySelectorAll(`#${node.id}`).length, 1, `${node.id} once on the page`);
    assert.equal(node.parentElement.tagName, 'LABEL');
    assert.equal(node.labels.length, 1);
    assert.equal(node.labels[0], node.parentElement);
  }
  assert.deepEqual(boxes.map((node) => node.labels[0].textContent.trim()), [tEn('relays.row.browserLabel'), tEn('relays.row.scriptsLabel')]);
  // Any other character of a relay's id is spelled out, so the id stays a plain CSS name.
  assert.equal(settings.relayIdPart('rr-1'), 'rr-1');
  assert.equal(settings.relayIdPart('a b/c.d'), 'a_20_b_2f_c_2e_d');
});

test('"may use my linked browsers" is off by default and saves browserAccess', async () => {
  await freshSection();
  const box = row('rr-1').querySelector('input.remote-relay-browser-access-toggle');
  assert.equal(box.type, 'checkbox');
  assert.equal(box.checked, false);
  assert.equal(box.getAttribute('aria-label'), tEn('relays.row.browserAria', { name: 'linux-test' }));
  assert.match(row('rr-1').querySelector('.remote-relay-browser-access').textContent, new RegExp(`${escapeRe(tEn('relays.row.browserLabel'))}$`));
  box.checked = true;
  box.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await settle();
  assert.deepEqual(requests.find((entry) => entry.method === 'PATCH'), { method: 'PATCH', path: '/api/remote-relays/rr-1', body: { browserAccess: true } });
  assert.equal(row('rr-1').querySelector('input.remote-relay-browser-access-toggle').checked, true);
  assert.deepEqual(alerts, []);
});

test('"run pipeline scripts for it" is off by default, says a script runs any command as this relay\'s user, and saves pipelineScripts', async () => {
  await freshSection();
  const box = row('rr-1').querySelector('input.remote-relay-pipeline-scripts-toggle');
  assert.equal(box.checked, false);
  assert.equal(box.getAttribute('aria-label'), tEn('relays.row.scriptsAria', { name: 'linux-test' }));
  const label = row('rr-1').querySelector('label.remote-relay-pipeline-scripts');
  assert.equal(label.title, tEn('relays.row.scriptsTitle', { name: 'linux-test' }));
  assert.doesNotMatch(label.title, /workspace root/);
  box.checked = true;
  box.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await settle();
  assert.deepEqual(requests.find((entry) => entry.method === 'PATCH'), { method: 'PATCH', path: '/api/remote-relays/rr-1', body: { pipelineScripts: true } });
  assert.deepEqual(alerts, []);
});

test('Check re-probes the relay and repaints its dot', async () => {
  await freshSection();
  row('rr-2').querySelector('.remote-relay-check').click();
  assert.equal(row('rr-2').querySelector('.remote-relay-check').textContent, tEn('common.status.checking'));
  await settle();
  assert.ok(requests.some((entry) => entry.method === 'POST' && entry.path === '/api/remote-relays/rr-2/check'));
  assert.equal(row('rr-2').querySelector('.remote-relay-dot').dataset.status, 'online');
  assert.equal(row('rr-2').querySelector('.remote-relay-check').textContent, tEn('relays.row.check'));
});

test('Remove asks first and only deletes when confirmed', async () => {
  await freshSection();
  confirmAnswer = false;
  row('rr-1').querySelector('.remote-relay-remove').click();
  await settle();
  assert.equal(confirmPrompts.length, 1);
  assert.match(confirmPrompts[0], new RegExp(escapeRe(tEn('relays.remove.question', { name: 'linux-test' }))));
  assert.equal(requests.some((entry) => entry.method === 'DELETE'), false);
  assert.ok(row('rr-1'));

  confirmAnswer = true;
  row('rr-1').querySelector('.remote-relay-remove').click();
  await settle();
  assert.ok(requests.some((entry) => entry.method === 'DELETE' && entry.path === '/api/remote-relays/rr-1'));
  assert.equal(row('rr-1'), undefined);
  assert.ok(row('rr-2'));
});

test('an inbound-only relay gets its own row: what it is, and Remove that revokes its key', async () => {
  await freshSection();
  const at = Date.now();
  const holder = {
    id: 'rr-9',
    relayId: 'relay-d',
    name: 'report-box',
    url: '',
    host: '',
    inboundOnly: true,
    version: '0.9.27',
    addedAt: new Date(at - 10 * MINUTE).toISOString(),
    protocol: 2,
    tokenMode: 'own',
    refusedClaims: 0,
    peerKey: { status: 'active', lastUsedAt: new Date(at - 2 * MINUTE).toISOString(), inboundOnly: true },
  };
  listPayload = { relays: [LINUX], inbound: [holder], self: SELF };
  store.setRemoteRelaysSnapshot(listPayload);
  assert.deepEqual(rows().map((node) => node.dataset.relayId), ['rr-1', 'rr-9']);
  const inboundRow = row('rr-9');
  assert.equal(inboundRow.dataset.inboundOnly, 'true');
  assert.equal(inboundRow.querySelector('.remote-relay-name').textContent, 'report-box');
  assert.equal(inboundRow.querySelector('.remote-relay-key-tag').textContent, tEn('relays.inbound.label'));
  assert.match(inboundRow.querySelector('.remote-relay-peer-key').textContent, new RegExp(`${escapeRe(tEn('relays.inbound.text', { name: 'report-box', used: tEn('relays.inbound.keyLastUsed', { when: tEn('relays.ago.minutes', { count: 2 }) }) }))}$`));
  // Nothing to check, re-pair, open or set: Remove only, and whether it may use the linked browsers.
  assert.deepEqual([...inboundRow.querySelectorAll('button, a, select')].map((node) => node.className), ['preview-close remote-relay-remove']);
  const box = inboundRow.querySelector('input.remote-relay-browser-access-toggle');
  assert.equal(box.checked, false);
  box.checked = true;
  box.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await settle();
  assert.deepEqual(requests.find((entry) => entry.method === 'PATCH'), { method: 'PATCH', path: '/api/remote-relays/rr-9', body: { browserAccess: true } });
  assert.equal(row('rr-9').querySelector('input.remote-relay-browser-access-toggle').checked, true);
  assert.deepEqual(store.getInboundOnlyRelays().map((relay) => [relay.id, relay.browserAccess]), [['rr-9', true]], 'it stays an inbound-only row');
  // Not offered to @mention.
  assert.deepEqual(store.getRemoteRelays().map((relay) => relay.id), ['rr-1']);
  assert.deepEqual(store.getInboundOnlyRelays().map((relay) => relay.id), ['rr-9']);
  confirmAnswer = true;
  inboundRow.querySelector('.remote-relay-remove').click();
  await settle();
  assert.match(confirmPrompts.at(-1), new RegExp(`^${escapeRe(tEn('relays.remove.questionInbound', { name: 'report-box' }))}`));
  assert.ok(requests.some((entry) => entry.method === 'DELETE' && entry.path === '/api/remote-relays/rr-9'));
  assert.equal(row('rr-9'), undefined);
  assert.equal(el('remote-relays-empty').hidden, true);
  // Only an inbound-only relay: the list is not "empty".
  store.setRemoteRelaysSnapshot({ relays: [], inbound: [holder], self: SELF });
  assert.equal(el('remote-relays-empty').hidden, true);
  assert.equal(settings.describeInboundOnlyRelay({ ...holder, peerKey: { status: 'waiting' } }).text.includes(tEn('relays.inbound.keyUnused')), true);
});

test('a remote_relays_updated snapshot repaints the list live', async () => {
  await freshSection();
  store.setRemoteRelaysSnapshot({ relays: [LINUX, WIN, { ...LINUX, id: 'rr-3', name: 'report-box', host: 'relay-d.example.test', url: 'https://relay-d.example.test' }] });
  assert.deepEqual(rows().map((node) => node.dataset.relayId), ['rr-1', 'rr-2', 'rr-3']);
});

test('the add form: a 401 brings up the token field, the retry sends it once', async () => {
  await freshSection();
  const status = el('remote-relays-add-status');
  // Nothing pasted yet.
  await settings.addRemoteRelayFromForm();
  assert.equal(status.dataset.state, 'error'); // i18n-ignore: protocol values, not shown
  assert.equal(requests.some((entry) => entry.method === 'POST' && entry.path === '/api/remote-relays'), false);

  el('remote-relays-add-url-input').value = 'https://relay-d.example.test/?token=from-link';
  addAnswers.push([401, { ok: false, needsToken: true, error: 'The other relay needs its token' }]);
  const first = await settings.addRemoteRelayFromForm();
  assert.equal(first.state, 'needs-token');
  assert.equal(status.dataset.state, 'needs-token');
  assert.equal(status.hidden, false);
  assert.equal(el('remote-relays-add-token-row').hidden, false);
  assert.equal(el('remote-relays-use-token-btn').hidden, true);
  const firstPost = requests.filter((entry) => entry.method === 'POST' && entry.path === '/api/remote-relays')[0];
  // Opened on localhost: no selfUrl a remote could use is sent.
  assert.deepEqual(firstPost.body, { url: 'https://relay-d.example.test/?token=from-link', pairBack: true });
  assert.equal(el('remote-relays-add-token-input').type, 'password');
  assert.equal(el('remote-relays-add-token-input').getAttribute('autocomplete'), 'off');

  // A wrong token: still refused, and the field is empty again for the next try.
  el('remote-relays-add-token-input').value = 'wrong-token';
  addAnswers.push([401, { ok: false, needsToken: true }]);
  const second = await settings.addRemoteRelayFromForm();
  assert.equal(second.state, 'needs-token');
  assert.match(status.textContent, new RegExp(escapeRe(tEn('relays.add.tokenRefusedAgain'))));
  assert.equal(el('remote-relays-add-token-input').value, '');

  el('remote-relays-add-token-input').value = 'right-token';
  const added = { ...LINUX, id: 'rr-4', name: 'report-box', url: 'https://relay-d.example.test', host: 'relay-d.example.test' };
  addAnswers.push([200, { ok: true, relay: added, pairedBack: true }]);
  listPayload = { ...listPayload, relays: [...listPayload.relays, added] };
  const third = await settings.addRemoteRelayFromForm();
  await settle();
  assert.equal(third.state, 'paired');
  assert.equal(status.dataset.state, 'paired');
  assert.equal(status.textContent, `${tEn('relays.add.added', { name: 'report-box' })} ${tEn('relays.add.addedBack')}`);
  const posts = requests.filter((entry) => entry.method === 'POST' && entry.path === '/api/remote-relays');
  assert.equal(posts[2].body.token, 'right-token');
  // The token never stays in the page; the form is ready for the next relay.
  assert.equal(el('remote-relays-add-token-input').value, '');
  assert.equal(el('remote-relays-add-token-row').hidden, true);
  assert.equal(el('remote-relays-add-url-input').value, '');
  assert.ok(row('rr-4'));
});

test('the add form reports a failed pair-back, a plain add, self and errors', async () => {
  await freshSection();
  const status = el('remote-relays-add-status');
  const url = el('remote-relays-add-url-input');

  url.value = 'https://relay-d.example.test';
  addAnswers.push([200, { ok: true, relay: { ...LINUX, id: 'rr-5', name: 'report-box' }, pairedBack: false, pairBackError: 'this relay has no public address yet' }]);
  await settings.addRemoteRelayFromForm();
  assert.equal(status.dataset.state, 'pair-failed');
  assert.equal(status.textContent, tEn('relays.add.addedPairFailed', { name: 'report-box', reason: 'this relay has no public address yet' }));

  url.value = 'https://relay-d.example.test';
  el('remote-relays-pair-back-toggle').checked = false;
  addAnswers.push([200, { ok: true, relay: { ...LINUX, id: 'rr-5', name: 'report-box' }, pairedBack: false, warning: 'Plain http: the token crosses your network unencrypted.' }]);
  await settings.addRemoteRelayFromForm();
  assert.equal(status.dataset.state, 'added');
  assert.equal(status.textContent, `${tEn('relays.add.added', { name: 'report-box' })} Plain http: the token crosses your network unencrypted.`);
  assert.equal(requests.filter((entry) => entry.path === '/api/remote-relays' && entry.method === 'POST').at(-1).body.pairBack, false);

  url.value = 'http://localhost:3333/';
  addAnswers.push([409, { ok: false, code: 'SELF', error: 'That is this relay' }]);
  await settings.addRemoteRelayFromForm();
  assert.equal(status.dataset.state, 'self');
  assert.match(status.textContent, new RegExp(escapeRe(tEn('relays.add.self'))));
  // A refused add keeps the address so it can be corrected.
  assert.equal(url.value, 'http://localhost:3333/');

  url.value = 'http://relay-b.example.test';
  addAnswers.push([400, { ok: false, code: 'INVALID_URL', error: 'Plain http is only allowed for loopback and private network addresses; use https://' }]);
  await settings.addRemoteRelayFromForm();
  assert.equal(status.dataset.state, 'error'); // i18n-ignore: protocol values, not shown
  assert.equal(status.textContent, 'Plain http is only allowed for loopback and private network addresses; use https://');
});

test('"Use a different token" reveals the token field before any failure', async () => {
  await freshSection();
  settings.showRemoteRelayTokenField();
  assert.equal(el('remote-relays-add-token-row').hidden, false);
  el('remote-relays-add-url-input').value = 'https://relay-d.example.test';
  el('remote-relays-add-token-input').value = 'other-token';
  addAnswers.push([200, { ok: true, relay: { ...LINUX, id: 'rr-6', name: 'report-box' }, pairedBack: true }]);
  await settings.addRemoteRelayFromForm();
  const post = requests.filter((entry) => entry.method === 'POST' && entry.path === '/api/remote-relays').at(-1);
  assert.equal(post.body.token, 'other-token');
  assert.equal(el('remote-relays-add-token-input').value, '');
});

test('the public address and the inbound switch save to the relay', async () => {
  await freshSection();
  await settings.saveRemoteRelayPublicUrl(' https://relay-a2.example.test ');
  const save = requests.find((entry) => entry.method === 'POST' && entry.path === '/api/settings/remote-relays');
  assert.deepEqual(save.body, { publicUrl: 'https://relay-a2.example.test' });
  assert.equal(el('remote-relays-self-status').dataset.state, 'active');
  assert.equal(el('remote-relays-public-url-input').value, 'https://relay-a2.example.test');

  await settings.toggleRemoteRelayInbound(false);
  const toggle = requests.filter((entry) => entry.method === 'POST' && entry.path === '/api/settings/remote-relays').at(-1);
  assert.deepEqual(toggle.body, { inboundEnabled: false });
  assert.equal(el('remote-relays-inbound-toggle').checked, false);
});

test('a refused public address stays in the field with the reason, until the modal reopens', async () => {
  await freshSection();
  const input = el('remote-relays-public-url-input');
  input.value = 'ftp://relay-a.example.test';
  await settings.saveRemoteRelayPublicUrl(input.value);
  assert.equal(el('remote-relays-self-status').dataset.state, 'error'); // i18n-ignore: protocol values, not shown
  assert.match(el('remote-relays-self-status').textContent, /Only https:\/\//);
  assert.equal(input.value, 'ftp://relay-a.example.test');
  // A live list update does not wipe it either.
  store.setRemoteRelaysSnapshot({ relays: [LINUX], self: SELF });
  assert.equal(input.value, 'ftp://relay-a.example.test');
  await settings.refreshRemoteRelaysSection();
  assert.equal(input.value, 'https://relay-a.example.test');
  assert.equal(el('remote-relays-self-status').hidden, true);
});

test('a change made on another device arrives with the live list', async () => {
  await freshSection();
  store.setRemoteRelaysSnapshot({ relays: [LINUX, WIN], self: { ...SELF, publicUrl: 'https://relay-a3.example.test', inboundEnabled: false } });
  assert.equal(el('remote-relays-public-url-input').value, 'https://relay-a3.example.test');
  assert.equal(el('remote-relays-inbound-toggle').checked, false);
});

test('a relay without the endpoint shows a load error instead of a spinner', async () => {
  store.resetRemoteRelaysStoreForTests();
  settings.resetRemoteRelaysSettingsForTests();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => reply(404, { error: 'Not found' });
  try {
    await settings.refreshRemoteRelaysSection();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(el('remote-relays-status').dataset.state, 'error'); // i18n-ignore: protocol values, not shown
  assert.equal(el('remote-relays-empty').textContent, tEn('relays.list.loadFailed'));
});

test('describeAddRemoteRelayResult covers every outcome', () => {
  const describe = settings.describeAddRemoteRelayResult;
  assert.equal(describe(null).state, 'error'); // i18n-ignore: protocol values, not shown
  assert.deepEqual(
    [describe({ ok: false, needsToken: true }).state, describe({ ok: false, needsToken: true }).showToken],
    ['needs-token', true],
  );
  assert.equal(describe({ ok: true, relay: { name: 'x' }, pairedBack: true }).state, 'paired');
  assert.equal(describe({ ok: true, relay: { name: 'x' }, pairedBack: false }).state, 'pair-failed');
  assert.match(describe({ ok: true, relay: { name: 'x' }, pairedBack: false }).text, new RegExp(escapeRe(tEn('relays.add.notConfirmed'))));
  assert.equal(describe({ ok: true, relay: { name: 'x' } }, { pairBack: false }).state, 'added');
  assert.equal(describe({ ok: false, code: 'SELF' }).state, 'self');
  assert.equal(describe({ ok: false, code: 'NETWORK', error: 'Failed to fetch' }).text, 'Failed to fetch');
  assert.equal(describe({ ok: true, updated: true, relay: { name: 'x' } }, { pairBack: false }).text, tEn('relays.add.updated', { name: 'x' }));
  // One way on purpose: an inbound-only key, and no token kept.
  const inboundOnly = describe({ ok: true, relay: { name: 'linux-test' }, pairedBack: false, oneWay: 'inbound-only', keys: { ours: { ok: false, inboundOnly: true }, theirs: { ok: true, inboundOnly: true } } }, { pairBack: false });
  assert.deepEqual([inboundOnly.state, inboundOnly.added], ['added', true]);
  assert.equal(inboundOnly.text, `${tEn('relays.add.addedOneWay', { name: 'linux-test' })} ${tEn('relays.add.oneWayInbound', { name: 'linux-test' })}`);
  // One way with an OAR older than 0.9.27: the token stays, said so.
  const older = describe({ ok: true, relay: { name: 'linux-test' }, pairedBack: false, oneWay: 'older' }, { pairBack: false });
  assert.equal(older.state, 'added');
  assert.match(older.text, new RegExp(`^${escapeRe(`${tEn('relays.add.addedOneWay', { name: 'linux-test' })} ${tEn('relays.add.oneWayOlder', { name: 'linux-test' })}`)}`));
  // A protocol-2 relay without inbound-only keys: no key either way.
  const oneWay = describe({ ok: true, relay: { name: 'linux-test' }, pairedBack: false, keys: { ours: { ok: false }, theirs: { ok: false, unlisted: true } } }, { pairBack: false });
  assert.equal(oneWay.state, 'added');
  assert.equal(oneWay.added, true);
  assert.match(oneWay.text, new RegExp(`^${escapeRe(`${tEn('relays.add.addedOneWay', { name: 'linux-test' })} ${tEn('relays.add.oneWayUnlisted', { name: 'linux-test' })}`)}`));
  assert.match(oneWay.text, new RegExp(`${escapeRe(tEn('relays.add.oneWayUnlisted', { name: 'linux-test' }))}$`));
});

test('browserSelfUrl offers the page address only when another relay could use it', () => {
  assert.equal(settings.browserSelfUrl({ origin: 'http://localhost:3333', hostname: 'localhost' }, ''), '');
  assert.equal(settings.browserSelfUrl({ origin: 'http://127.0.0.1:3333', hostname: '127.0.0.1' }, ''), '');
  assert.equal(settings.browserSelfUrl({ origin: 'http://[::1]:3333', hostname: '[::1]' }, ''), '');
  assert.equal(settings.browserSelfUrl({ origin: 'https://relay-a.example.test', hostname: 'relay-a.example.test' }, '/oar'), 'https://relay-a.example.test/oar');
  assert.equal(settings.browserSelfUrl({ origin: 'http://192.168.1.20:3333', hostname: '192.168.1.20' }, ''), 'http://192.168.1.20:3333');
});

test('formatRelativeTime', () => {
  const now = Date.parse('2026-09-27T12:00:00.000Z');
  const ago = (ms) => new Date(now - ms).toISOString();
  assert.equal(settings.formatRelativeTime(null, now), tEn('relays.time.never'));
  assert.equal(settings.formatRelativeTime('garbage', now), tEn('relays.time.unknown'));
  assert.equal(settings.formatRelativeTime(ago(10 * 1000), now), tEn('common.time.justNow'));
  assert.equal(settings.formatRelativeTime(ago(5 * MINUTE), now), tEn('relays.ago.minutes', { count: 5 }));
  assert.equal(settings.formatRelativeTime(ago(3 * 60 * MINUTE), now), tEn('relays.ago.hours', { count: 3 }));
  assert.equal(settings.formatRelativeTime(ago(2 * 24 * 60 * MINUTE), now), tEn('relays.ago.days', { count: 2 }));
});

test('the peer-key line: keyed, legacy token, old version; refused claims; what Re-pair says', () => {
  const at = Date.parse('2026-11-11T12:00:00.000Z');
  const keyed = settings.describeRelayPeerKey({ ...LINUX, protocol: 2, peerKey: { status: 'active', lastUsedAt: new Date(at - 5 * MINUTE).toISOString(), theirKey: true } }, at);
  assert.deepEqual([keyed.state, keyed.label], ['keyed', tEn('relays.peer.keyedLabel')]);
  assert.match(keyed.text, new RegExp(escapeRe(tEn('relays.peer.keyedUsed', { name: 'linux-test', when: tEn('relays.ago.minutes', { count: 5 }), theirs: tEn('relays.peer.holdsKey') }))));
  const legacy = settings.describeRelayPeerKey({ ...LINUX, protocol: 2, tokenMode: 'custom', peerKey: { status: 'waiting', theirKey: false } }, at);
  assert.deepEqual([legacy.state, legacy.label], ['legacy', tEn('relays.peer.legacyLabel')]);
  assert.match(legacy.text, new RegExp(escapeRe(tEn('relays.peer.legacy', { name: 'linux-test' }))));
  const older = settings.describeRelayPeerKey({ ...LINUX, protocol: 1, peerKey: { status: 'older' } }, at);
  assert.deepEqual([older.state, older.label], ['older', tEn('relays.peer.olderLabel')]);
  assert.match(older.text, new RegExp(escapeRe(tEn('relays.peer.older', { name: 'linux-test' }))));
  assert.equal(settings.describeRelayPeerKey({ ...LINUX, protocol: 2, peerKey: { status: 'held' } }).state, 'held');
  assert.equal(settings.describeRelayPeerKey({ ...LINUX, protocol: 2, peerKey: { status: 'revoked' } }).state, 'revoked');
  // Refused there for want of a key it takes: re-add it from its link,
  // whatever this relay's side of the row says.
  for (const [theirKeyState, whyKey] of [
    ['required', 'relays.peer.whyRequired'],
    ['gone', 'relays.peer.whyGone'],
    ['revoked', 'relays.peer.whyRevoked'],
  ]) {
    const why = tEn(whyKey, { name: 'linux-test' });
    const relink = settings.describeRelayPeerKey({ ...LINUX, protocol: 2, peerKey: { status: 'active', theirKey: false, theirKeyState } }, at);
    assert.deepEqual([relink.state, relink.label], ['relink', tEn('relays.peer.relinkLabel')], theirKeyState);
    assert.match(relink.text, new RegExp(escapeRe(why)));
    assert.match(relink.text, new RegExp(`${escapeRe(tEn('relays.peer.relink', { why, name: 'linux-test' }))}$`));
  }
  assert.equal(settings.describeRelayPeerKey({ ...LINUX, protocol: 2, peerKey: { status: 'held', theirKeyState: 'required' } }).state, 'held', 'a held identity comes first');
  // Added one way with an inbound-only key: verified, no token; only the
  // pairing link with "Also add this relay there" makes it two-way.
  const inboundOnly = settings.describeRelayPeerKey({ ...LINUX, protocol: 2, tokenMode: 'peer', peerKey: { status: 'waiting', theirKey: true, listedInboundOnly: true, leastPrivilege: true } }, at);
  assert.deepEqual([inboundOnly.state, inboundOnly.label], ['one-way', tEn('relays.peer.oneWayLabel')]);
  assert.equal(inboundOnly.text, tEn('relays.peer.oneWayInbound', { name: 'linux-test' }));
  // Its key revoked there (Remove): re-add from the link.
  assert.equal(settings.describeRelayPeerKey({ ...LINUX, protocol: 2, tokenMode: 'peer', peerKey: { status: 'waiting', theirKey: false, theirKeyState: 'revoked', listedInboundOnly: true } }, at).state, 'relink');
  // Added one way to an older OAR: not a fault, and not "Re-add from link"
  // (that would not make the other relay list this one); Re-pair does.
  const oneWay = settings.describeRelayPeerKey({ ...LINUX, protocol: 2, tokenMode: 'custom', peerKey: { status: 'waiting', theirKey: false, theirKeyState: 'unlisted' } }, at);
  assert.deepEqual([oneWay.state, oneWay.label], ['one-way', tEn('relays.peer.oneWayLabel')]);
  assert.match(oneWay.text, new RegExp(`^${escapeRe(tEn('relays.peer.oneWayUnlisted', { name: 'linux-test' }))}`));
  assert.match(oneWay.text, new RegExp(`${escapeRe(tEn('relays.peer.oneWayUnlisted', { name: 'linux-test' }))}$`));
  assert.doesNotMatch(oneWay.text, /Re-add/);
  assert.equal(settings.refusedClaimsText({ refusedClaims: 0 }), '');
  assert.equal(settings.refusedClaimsText({ refusedClaims: 1 }), tEn('relays.refusedClaims', { count: 1 }));
  assert.equal(settings.refusedClaimsText({ refusedClaims: 3 }), tEn('relays.refusedClaims', { count: 3 }));
  assert.equal(settings.describeRepairResult({ ok: true, keys: { ours: { ok: true }, theirs: { ok: true } } }, LINUX).text, tEn('relays.repair.bothWays', { name: 'linux-test' }));
  assert.equal(
    settings.describeRepairResult({ ok: true, pairedBack: false, pairBackError: 'This relay\'s public URL is not set, so the other relay cannot reach it', keys: { ours: { ok: false }, theirs: { ok: false, unlisted: true } } }, LINUX).text,
    tEn('relays.repair.pairBackFailed', { name: 'linux-test', reason: 'This relay\'s public URL is not set, so the other relay cannot reach it' }),
  );
  const needsLink = settings.describeRepairResult({ ok: false, needsLink: true, error: 'linux-test runs an older OAR.' }, LINUX);
  assert.equal(needsLink.openLink, true);
});

// ─── This browser on the paired relays (agent auth §13.2, 1b/1c) ────────────

test('"This browser on your paired relays": Sign in there and Turn on push there per relay, new windows without an opener', async () => {
  await freshSection();
  const section = el('remote-relays-browser-section');
  assert.equal(section.hidden, false);
  assert.equal(el('remote-relays-browser-title').textContent, tEn('shell.settings.relays.browserYourPairedRelays'));
  assert.match(section.textContent, new RegExp(escapeRe(tEn('common.relayOwnSignIn'))));
  const entries = [...el('remote-relays-browser-list').querySelectorAll('.remote-relays-browser-row')];
  assert.deepEqual(entries.map((node) => node.dataset.relayId), ['rr-1', 'rr-2']);
  const signIn = entries[0].querySelector('.remote-relays-browser-signin');
  const push = entries[0].querySelector('.remote-relays-browser-push');
  assert.equal(signIn.textContent, tEn('relays.browsers.signIn'));
  assert.equal(signIn.getAttribute('href'), 'https://relay-b.example.test/');
  assert.equal(push.textContent, tEn('relays.browsers.push'));
  assert.equal(push.getAttribute('href'), 'https://relay-b.example.test/?settings=notifications');
  for (const link of [signIn, push]) {
    assert.equal(link.target, '_blank');
    assert.equal(link.rel, 'noopener noreferrer');
  }
  // Neither shares this page's host (localhost) on another port.
  assert.equal(section.querySelectorAll('.remote-relays-browser-warning').length, 0);
});

test('a relay on this page\'s host but another port is warned about; a bad address or an inbound-only relay gets no row', () => {
  const rows = settings.browserChecklistRows([
    { id: 'a', name: 'same-host', url: 'http://localhost:3352' },
    { id: 'b', name: 'same-port', url: 'http://localhost:3351' },
    { id: 'c', name: 'odd', url: 'javascript:alert(1)' },
    { id: 'd', name: 'tunnel', url: 'https://relay-c.example.test' },
    { id: 'e', name: 'inbound only', url: 'https://relay-e.example.test', inboundOnly: true }, // i18n-ignore: a relay's name (fixture data)
    { id: 'f', name: 'no address', url: null, inboundOnly: true },
  ], 'http://localhost:3351/?conv=c-1');
  assert.deepEqual(rows.map((entry) => [entry.id, entry.sameHost]), [['a', true], ['b', false], ['d', false]]);
  assert.equal(rows[0].push, 'http://localhost:3352/?settings=notifications');
  assert.equal(settings.sameHostWarning(), tEn('relays.browsers.sameHost'));
});

test('?settings=relays&add-relay=1 brings the Add a relay form up, empty', () => {
  el('remote-relays-add-url-input').value = '';
  assert.equal(settings.revealAddRemoteRelayForm(), true);
  assert.equal(document.activeElement, el('remote-relays-add-url-input'));
  assert.equal(el('remote-relays-add-url-input').value, '');
});

test('a refused Renew key says why on the row: the relay\'s text, or its errors.* translation by code', async (t) => {
  const scripted = globalThis.fetch;
  t.after(() => { globalThis.fetch = scripted; setActiveLocale('en', {}); });
  const english = 'The relay id of that relay is not known yet';
  globalThis.fetch = async (rawUrl, opts) => (new URL(String(rawUrl), 'http://localhost/').pathname === '/api/remote-relays/rr-1/renew-key'
    ? reply(409, { ok: false, code: 'unknown-id', error: english })
    : scripted(rawUrl, opts));
  const renew = async () => {
    await freshSection();
    listPayload = { ...listPayload, relays: [{ ...LINUX, protocol: 2, peerKey: { status: 'active', theirKey: true } }, WIN] };
    await settings.refreshRemoteRelaysSection();
    row('rr-1').querySelector('.remote-relay-renew').click();
    await settle();
    return row('rr-1').querySelector('.remote-relay-repair-status')?.textContent;
  };
  assert.equal(await renew(), english);
  setActiveLocale('de', { 'errors.unknownId': 'fixture-de' });
  assert.equal(await renew(), 'fixture-de');
});

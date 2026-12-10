import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Settings → Browser link renders into markup that lives in index.html, so
// this runs against the real file: a renamed or dropped id fails here.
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

const MINUTE = 60 * 1000;
const EXT = 'abcdefghijklmnopabcdefghijklmnop';
const LINK = {
  id: 'bl_one',
  label: 'Chrome on Linux',
  extensionId: EXT,
  createdAt: new Date(Date.now() - 90 * MINUTE).toISOString(),
  lastSeenAt: new Date(Date.now() - 2 * MINUTE).toISOString(),
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0',
  connected: true,
  tabs: [
    { tabId: 7, url: 'https://example.com/a', title: 'Example A', site: 'example.com', mode: 'look', paused: false, expiresAt: null },
    { tabId: 9, url: 'http://127.0.0.1:5173/', title: 'Dev', site: '127.0.0.1:5173', mode: 'debug', paused: true, expiresAt: null },
  ],
};

let payload = { links: [LINK], agentsEnabled: false, relayUrl: 'http://127.0.0.1:3333' };
const requests = [];

function reply(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ method, path: url.pathname, body });
  if (url.pathname === '/api/browser-link' && method === 'GET') return reply(200, payload);
  if (url.pathname === '/api/browser-link/codes' && method === 'POST') {
    return reply(200, { code: 'oarbc1_FAKE-pairing-code', expiresAt: new Date(Date.now() + 10 * MINUTE).toISOString(), relayUrl: payload.relayUrl });
  }
  if (url.pathname === '/api/settings/browser-link' && method === 'POST') {
    payload = { ...payload, agentsEnabled: body.enabled === true };
    return reply(200, { enabled: payload.agentsEnabled, default: false });
  }
  const match = /^\/api\/browser-link\/([^/]+)$/.exec(url.pathname);
  if (match && method === 'DELETE') {
    const id = decodeURIComponent(match[1]);
    if (!payload.links.some((link) => link.id === id)) return reply(404, { error: 'No such browser link' });
    payload = { ...payload, links: payload.links.filter((link) => link.id !== id) };
    return reply(200, { ok: true });
  }
  return reply(200, {});
};

const { SETTINGS_TABS } = await import('./settings-tabs.js');
const settings = await import('./browser-link-settings.js');

const el = (id) => document.getElementById(id);
const rows = () => [...el('browser-link-list').querySelectorAll('.browser-link-row')];

test('the tab is in the strip, its panel in the page', () => {
  assert.ok(SETTINGS_TABS.includes('browser-link'));
  assert.ok(el('settings-tab-browser-link'));
  assert.equal(el('settings-panel-browser-link').dataset.settingsPanel, 'browser-link');
  for (const id of ['browser-link-agents-toggle', 'browser-link-code-btn', 'browser-link-code-input', 'browser-link-copy-btn', 'browser-link-relay-url', 'browser-link-list', 'browser-link-status']) {
    assert.ok(el(id), id);
  }
});

test('pure helpers: expiry, a shared tab, a link', () => {
  const now = Date.parse('2026-12-01T10:00:00.000Z');
  assert.equal(settings.describePairingExpiry('2026-12-01T09:59:00.000Z', now), '');
  assert.match(settings.describePairingExpiry('2026-12-01T10:09:30.000Z', now), /^Works once, until .+ \(10 min left\)\.$/);
  assert.match(settings.describePairingExpiry('2026-12-01T10:00:30.000Z', now), /\(30 s left\)/);
  assert.equal(settings.describeSharedTab(LINK.tabs[0]), 'example.com · Example A (look)');
  assert.equal(settings.describeSharedTab(LINK.tabs[1]), '127.0.0.1:5173 · Dev (debug, paused)');
  const described = settings.describeBrowserLink(LINK);
  assert.equal(described.name, 'Chrome on Linux');
  assert.match(described.meta, /^Connected · linked 2 h ago · last seen 2 min ago · 2 shared tabs$/);
  assert.equal(described.extension, EXT);
  assert.equal(described.tabs.length, 2);
  const offline = settings.describeBrowserLink({ ...LINK, connected: false, lastSeenAt: null });
  assert.match(offline.meta, /^Not connected · linked .* · never connected$/);
  assert.deepEqual(offline.tabs, []);
});

test('the list: one row per link with its tabs, the relay URL, the toggle off', async () => {
  settings.resetBrowserLinkSettingsForTest();
  await settings.refreshBrowserLinkSection();
  assert.equal(rows().length, 1);
  const row = rows()[0];
  assert.equal(row.dataset.linkId, 'bl_one');
  assert.equal(row.dataset.connected, 'true');
  assert.match(row.textContent, /Chrome on Linux/);
  assert.match(row.textContent, new RegExp(`Extension ${EXT}`));
  assert.equal(row.querySelectorAll('.browser-link-tabs li').length, 2);
  assert.equal(el('browser-link-relay-url').textContent, 'http://127.0.0.1:3333');
  assert.equal(el('browser-link-agents-toggle').checked, false);
  assert.equal(el('browser-link-status').hidden, true);
});

test('a pairing code shows with its expiry; Settings closing clears it', async () => {
  settings.resetBrowserLinkSettingsForTest();
  await settings.refreshBrowserLinkSection();
  assert.equal(el('browser-link-code').hidden, true);
  await settings.makePairingCode();
  assert.equal(el('browser-link-code').hidden, false);
  assert.equal(el('browser-link-code-input').value, 'oarbc1_FAKE-pairing-code');
  assert.match(el('browser-link-expiry').textContent, /^Works once/);
  assert.equal(el('browser-link-code-btn').textContent, 'Make a new pairing code');
  settings.clearPairingCode();
  assert.equal(el('browser-link-code').hidden, true);
  assert.equal(el('browser-link-code-input').value, '');
});

test('a new link after the code was made takes the code off the page', async () => {
  settings.resetBrowserLinkSettingsForTest();
  await settings.refreshBrowserLinkSection();
  await settings.makePairingCode();
  payload = { ...payload, links: [...payload.links, { ...LINK, id: 'bl_two', label: 'Chrome on macOS', tabs: [] }] };
  await settings.refreshBrowserLinkSection();
  assert.equal(el('browser-link-code').hidden, true);
  assert.equal(rows().length, 2);
  payload = { ...payload, links: payload.links.filter((link) => link.id !== 'bl_two') };
});

test('the toggle saves the setting; Revoke deletes the link', async () => {
  settings.resetBrowserLinkSettingsForTest();
  await settings.refreshBrowserLinkSection();
  assert.equal(await settings.setBrowserLinkAgents(true), true);
  assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/settings/browser-link', body: { enabled: true } });
  assert.equal(el('browser-link-agents-toggle').checked, true);
  assert.equal(await settings.revokeBrowserLink(LINK), true);
  assert.deepEqual(requests.at(-1), { method: 'DELETE', path: '/api/browser-link/bl_one', body: null });
  assert.equal(rows().length, 0);
  assert.equal(el('browser-link-status').textContent, 'No browser is linked.');
});

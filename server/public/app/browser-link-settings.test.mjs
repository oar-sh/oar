import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';
import { setActiveLocale } from './i18n-core.mjs';

// Settings → Browser link renders into markup that lives in index.html, so
// this runs against the real file: a renamed or dropped id fails here.
// A link's line as describeBrowserLink joins it, its times in fmtAgo's round style.
const ago = (unit, count) => tEn(`common.ago.round.${unit}_other`, { count });
const metaLine = (...parts) => parts.map((part) => (part instanceof RegExp ? part.source : escapeRe(part))).join(escapeRe(' · '));
const linked = (when) => tEn('general.browserLink.linked', { when });
const replacedWhen = (when) => tEn('general.browserLink.replaced', { when });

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
  assert.match(described.meta, new RegExp(`^${metaLine(tEn('general.browserLink.connected'), linked(ago('h', 2)), tEn('general.browserLink.lastSeen', { when: ago('min', 2) }), tEn('general.browserLink.sharedTabs_other', { count: 2 }))}$`));
  assert.equal(described.extension, EXT);
  assert.equal(described.tabs.length, 2);
  const offline = settings.describeBrowserLink({ ...LINK, connected: false, lastSeenAt: null });
  assert.match(offline.meta, new RegExp(`^${metaLine(tEn('general.browserLink.notConnected'), new RegExp(escapeRe(linked('{when}')).replace(escapeRe('{when}'), '.*')), tEn('general.browserLink.neverConnected'))}$`));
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
  assert.match(el('browser-link-expiry').textContent, new RegExp(`^${tEn('general.browserLink.codeExpiry').split('{')[0]}`));
  assert.equal(el('browser-link-code-btn').textContent, tEn('general.browserLink.newCode'));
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

test('pure helpers: a later pairing under the same browser name marks the older one replaced', () => {
  const now = Date.parse('2026-12-01T10:00:00.000Z');
  const older = { id: 'bl_a', label: 'Chrome', extensionId: 'a'.repeat(32), createdAt: '2026-12-01T07:00:00.000Z' };
  const newer = { id: 'bl_b', label: ' chrome ', extensionId: 'b'.repeat(32), createdAt: '2026-12-01T09:00:00.000Z' };
  const other = { id: 'bl_c', label: 'Work laptop', extensionId: 'c'.repeat(32), createdAt: '2026-12-01T09:30:00.000Z' };
  const unnamed = { id: 'bl_d', label: '', extensionId: 'd'.repeat(32), createdAt: '2026-12-01T09:40:00.000Z' };
  const replaced = settings.replacedLinks([newer, other, older, unnamed].map((link) => ({ ...link, connected: false })));
  assert.deepEqual([...replaced], [['bl_a', newer.createdAt]]);

  const old = settings.describeBrowserLink({ ...older, connected: false, lastSeenAt: null }, now, { replacedAt: replaced.get('bl_a') });
  assert.match(old.meta, new RegExp(`^${metaLine(tEn('general.browserLink.notConnected'), linked(ago('h', 3)), replacedWhen(ago('h', 1)), tEn('general.browserLink.neverConnected'))}$`));
  assert.equal(old.replaced, true);
  assert.equal(old.hint, '', 'the replaced entry carries no hint');
  const current = settings.describeBrowserLink({ ...newer, connected: true, lastSeenAt: newer.createdAt, tabs: [] }, now);
  assert.equal(current.replaced, false);
  assert.doesNotMatch(current.meta, /replaced/);
  assert.equal(current.hint, tEn('general.browserLink.secondCopyHint'));
});

test('pure helpers: two connected browsers with the same name are both working; neither is marked replaced', () => {
  const first = { id: 'bl_a', label: 'Chrome', extensionId: 'a'.repeat(32), createdAt: '2026-12-01T07:00:00.000Z', connected: true };
  const second = { id: 'bl_b', label: 'Chrome', extensionId: 'b'.repeat(32), createdAt: '2026-12-01T09:00:00.000Z', connected: true };
  assert.deepEqual([...settings.replacedLinks([first, second])], []);
  // The older one is marked only while it is not connected.
  assert.deepEqual([...settings.replacedLinks([{ ...first, connected: false }, second])], [['bl_a', second.createdAt]]);
  for (const link of [first, second]) {
    const described = settings.describeBrowserLink({ ...link, lastSeenAt: link.createdAt, tabs: [] }, Date.parse('2026-12-01T10:00:00.000Z'), { replacedAt: settings.replacedLinks([first, second]).get(link.id) });
    assert.equal(described.replaced, false, link.id);
    assert.equal(described.hint, tEn('general.browserLink.secondCopyHint'), link.id);
  }
});

test('the list: two connected rows with the same name, both with the hint, neither replaced', async () => {
  const saved = payload;
  const twin = { ...LINK, id: 'bl_twin', extensionId: 'ponmlkjihgfedcbaponmlkjihgfedcba', createdAt: new Date(Date.now() - 300 * MINUTE).toISOString() };
  try {
    payload = { ...payload, links: [twin, LINK] };
    settings.resetBrowserLinkSettingsForTest();
    await settings.refreshBrowserLinkSection();
    assert.equal(rows().length, 2);
    for (const row of rows()) {
      assert.equal(row.dataset.replaced, undefined, row.dataset.linkId);
      assert.doesNotMatch(row.querySelector('.security-session-meta').textContent, /replaced/);
      assert.equal(row.querySelector('.browser-link-hint').textContent, tEn('general.browserLink.secondCopyHint'));
    }
  } finally {
    payload = saved;
  }
});

test('the list: the hint on a row that is not replaced; "replaced" on the older, unconnected entry until it is revoked', async () => {
  const saved = payload;
  const OTHER_EXT = 'ponmlkjihgfedcbaponmlkjihgfedcba';
  const older = { ...LINK, id: 'bl_old', label: 'Chrome on Linux', extensionId: OTHER_EXT, connected: false, tabs: [], createdAt: new Date(Date.now() - 300 * MINUTE).toISOString() };
  try {
    payload = { ...payload, links: [older, LINK] };
    settings.resetBrowserLinkSettingsForTest();
    await settings.refreshBrowserLinkSection();
    const [oldRow, newRow] = rows();
    assert.equal(oldRow.dataset.linkId, 'bl_old');
    assert.equal(oldRow.dataset.replaced, 'true');
    assert.match(oldRow.querySelector('.security-session-meta').textContent, new RegExp(escapeRe(` · ${replacedWhen(ago('h', 2))} · `)));
    assert.equal(oldRow.querySelector('.browser-link-hint'), null);
    assert.equal(newRow.dataset.replaced, undefined);
    assert.doesNotMatch(newRow.textContent, /replaced/);
    assert.equal(newRow.querySelector('.browser-link-hint').textContent, tEn('general.browserLink.secondCopyHint'));
    assert.equal(newRow.querySelector('.browser-link-extension').textContent, `Extension ${EXT}`);

    // Revoked: the marker goes with the entry; the remaining one keeps its hint.
    assert.equal(await settings.revokeBrowserLink(older), true);
    assert.deepEqual(rows().map((row) => row.dataset.linkId), ['bl_one']);
    assert.ok(rows()[0].querySelector('.browser-link-hint'));
  } finally {
    payload = saved;
  }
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
  assert.equal(el('browser-link-status').textContent, tEn('general.browserLink.none'));
});

test('an English UI keeps the RC3 countdown digits in en-US, de-DE and ar-EG browsers', (t) => {
  t.after(() => setActiveLocale('en'));
  const now = Date.parse('2026-12-01T10:00:00.000Z');
  for (const browser of ['en-US', 'de-DE', 'ar-EG']) {
    setActiveLocale('en', {}, browser);
    assert.match(settings.describePairingExpiry('2026-12-01T10:09:30.000Z', now), /\(10 min left\)\.$/, browser);
    assert.match(settings.describePairingExpiry('2026-12-01T10:00:30.000Z', now), /\(30 s left\)/, browser);
  }
});

// The common.sep.* separators as the ja catalog has them, nothing else translated.
const SEP_JA = { 'common.sep.list': '{a}、{b}', 'common.sep.clauses': '{a}；{b}', 'common.sep.label': '{label}：{value}' };

test('a shared tab\'s flags join through common.sep.list, RC3\'s \', \' in en', (t) => {
  t.after(() => setActiveLocale('en'));
  setActiveLocale('ja', SEP_JA);
  assert.equal(settings.describeSharedTab(LINK.tabs[1]), `127.0.0.1:5173 · Dev (debug、${tEn('general.browserLink.paused')})`);
  assert.equal(settings.describeSharedTab(LINK.tabs[0]), 'example.com · Example A (look)');
});

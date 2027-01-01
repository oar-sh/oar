import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeRe, tEn } from './i18n-test-helper.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// The maintenance hold's row in the pending-action banner (maintenance-hold-ui.js),
// rendered against the real index.html; the status poll reaches it through
// host-suspend-ui.js applyPendingActionsFromStatus, as after a reload.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const ui = await import('./maintenance-hold-ui.js');
const suspend = await import('./host-suspend-ui.js');
const server = await import('../../services/relay-maintenance-hold.mjs');
const routes = await import('../../routes/relay-maintenance-hold-routes.mjs');

// The clock of the test: UTC hours and minutes, whatever zone the machine is in.
const utc = (date) => date.toISOString().slice(11, 16);
const WAITING = Object.freeze({ since: '2030-01-01T02:05:00.000Z', phase: 'waiting', until: '2030-01-01T03:06:00.000Z', by: { pipeline: 'night-maintenance', run: 7 } });
const banner = () => document.getElementById('pending-action-banner');
const row = () => banner()?.querySelector('[data-pending="maintenance-hold"]') ?? null;

test.beforeEach(() => {
  ui.__resetMaintenanceHoldUiForTests();
  suspend.__resetHostSuspendUiForTests();
  ui.setMaintenanceHoldRender(suspend.renderPendingActionBanner);
  suspend.renderPendingActionBanner();
});

test('the page and the relay name the same event and route', () => {
  assert.equal(ui.MAINTENANCE_HOLD_SOCKET_EVENT, server.MAINTENANCE_HOLD_SOCKET_EVENT);
  assert.equal(ui.MAINTENANCE_HOLD_RELEASE_PATH, routes.MAINTENANCE_HOLD_RELEASE_PATH);
});

const since = (time) => tEn('bots.hold.since', { time });
const by = tEn('bots.hold.byPipeline', { pipeline: 'night-maintenance' });

test('the banner line: waiting, idle with the lease\'s end, rebooting', () => {
  assert.equal(ui.maintenanceHoldBannerText(WAITING, utc), tEn('bots.hold.held', { since: since('02:05'), by }));
  assert.equal(ui.maintenanceHoldBannerText({ ...WAITING, phase: 'idle', until: '2030-01-01T02:40:00.000Z' }, utc),
    tEn('bots.hold.idleUntil', { time: '02:40', since: since('02:05'), by }));
  assert.equal(ui.maintenanceHoldBannerText({ ...WAITING, phase: 'idle', until: '2030-01-01T02:40:00.000Z' }, utc),
    'Held for planned maintenance: idle, the host may reboot until 02:40, since 02:05, by pipeline night-maintenance',
    'the English line with an end time is unchanged');
  assert.equal(ui.maintenanceHoldBannerText({ ...WAITING, phase: 'idle', until: null }, utc),
    tEn('bots.hold.idle', { since: since('02:05'), by }));
  assert.equal(ui.maintenanceHoldBannerText({ ...WAITING, phase: 'idle', until: null }, utc),
    'Held for planned maintenance: idle, the host may reboot, since 02:05, by pipeline night-maintenance',
    'the English line without an end time is unchanged');
  assert.equal(ui.maintenanceHoldBannerText({ ...WAITING, phase: 'rebooting' }, utc), tEn('bots.hold.rebooting', { by }));
  assert.equal(ui.maintenanceHoldBannerText({ phase: 'waiting' }, utc), tEn('bots.hold.held', { since: '', by: '' }));
  assert.equal(ui.maintenanceHoldBannerText(null, utc), '');
  assert.equal(ui.maintenanceHoldClock('not a time', utc), '');
  assert.match(ui.maintenanceHoldClock(WAITING.since), /^\d{2}:\d{2}$/, 'the device\'s own clock: 24 hours');
});

test('after a reload the status poll shows the row with "Release now"; a status without the field changes nothing', () => {
  assert.equal(row(), null);
  suspend.applyPendingActionsFromStatus({ hostSuspend: null, relayShutdown: null, maintenanceHold: WAITING });
  assert.equal(banner().hidden, false);
  assert.ok(banner().classList.contains('visible'));
  assert.match(row().querySelector('.pending-action-text').textContent, new RegExp(`${escapeRe(tEn('bots.hold.held', { since: since('HHMM'), by })).replace('HHMM', '\\d{2}:\\d{2}')}$`));
  assert.equal(row().querySelector('button.pending-action-cancel').textContent, tEn('bots.hold.release'));
  suspend.applyPendingActionsFromStatus({ hostSuspend: null });
  assert.ok(row(), 'an older relay\'s status');
  suspend.applyPendingActionsFromStatus({ maintenanceHold: null });
  assert.equal(row(), null);
  assert.equal(banner().hidden, true);
});

test('the socket event shows the row, changes it and takes it away; it stands first, above a queued restart', () => {
  suspend.applyRelayShutdownState({ status: 'queued', action: 'restart', queue: { pendingCount: 0, processingCount: 1, parkedCount: 0 } });
  ui.applyMaintenanceHoldEvent({ held: true, hold: WAITING });
  const rows = [...banner().querySelectorAll('.pending-action-row')].map((element) => element.dataset.pending);
  assert.deepEqual(rows, ['maintenance-hold', 'relay-shutdown']);
  ui.applyMaintenanceHoldEvent({ held: true, hold: { ...WAITING, phase: 'idle' } });
  assert.ok(row().textContent.includes(tEn('bots.hold.idle', { until: '', since: '', by: '' })));
  ui.applyMaintenanceHoldEvent({ held: true, hold: { ...WAITING, phase: 'rebooting' } });
  assert.ok(row().textContent.includes(tEn('bots.hold.rebooting', { by })));
  assert.equal(row().querySelector('button'), null, 'nothing to release once the host goes down');
  ui.applyMaintenanceHoldEvent(null);
  assert.ok(row(), 'an empty event changes nothing');
  ui.applyMaintenanceHoldEvent({ held: false, hold: null });
  assert.equal(row(), null);
  assert.equal(ui.getMaintenanceHold(), null);
});

test('"Release now" posts the release once and the row goes with the answer', async () => {
  ui.applyMaintenanceHoldEvent({ held: true, hold: WAITING });
  const realFetch = globalThis.fetch;
  const posts = [];
  let answer = null;
  globalThis.fetch = async (url, options) => {
    posts.push({ url: String(url), method: options?.method });
    await new Promise((resolve) => { answer = resolve; });
    return new Response(JSON.stringify({ ok: true, released: true, hold: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    row().querySelector('button').click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(row().querySelector('button').disabled, true);
    assert.equal(row().querySelector('button').textContent, tEn('bots.hold.releasing'));
    row().querySelector('button').click();
    assert.equal(await ui.releaseMaintenanceHold(), null, 'one release at a time');
    answer();
    for (let turn = 0; turn < 5 && row(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(row(), null);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].method, 'POST');
    assert.match(posts[0].url, /\/api\/relay\/maintenance-hold\/release$/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a refused release leaves the row and the button', async () => {
  ui.applyMaintenanceHoldEvent({ held: true, hold: WAITING });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'refused' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
  try {
    await ui.releaseMaintenanceHold();
    assert.ok(row());
    assert.equal(row().querySelector('button').disabled, false);
    assert.equal(row().querySelector('button').textContent, tEn('bots.hold.release'));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the hold clock reads as RC3 did: hour and minute, 24 h, in en-US and de-DE', async () => {
  const { setActiveLocale } = await import('./i18n-core.mjs');
  const options = { hour: '2-digit', minute: '2-digit', hour12: false };
  const at = new Date(2026, 11, 31, 14, 5);
  try {
    for (const [app, intl] of [['en', 'en-US'], ['de', 'de-DE']]) {
      setActiveLocale(app);
      assert.equal(ui.maintenanceHoldClock(at.toISOString()), at.toLocaleTimeString(intl, options), intl);
    }
  } finally {
    setActiveLocale('en');
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { tEn } from './i18n-test-helper.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// The storage hold's red bar and green note (storage-hold-ui.js), rendered
// against the real index.html; the status poll reaches it through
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

const ui = await import('./storage-hold-ui.js');
const { applyPendingActionsFromStatus } = await import('./host-suspend-ui.js');
const shared = await import('../../../shared/relay-events.mjs');

const HOLD = Object.freeze({ held: true, since: '2026-03-02T10:00:00.000Z', cause: 'low-space', freeBytes: 0, volume: '/home/dev/.oar/data' });
const banner = () => document.getElementById('storage-hold-banner');
const resumed = () => document.getElementById('storage-hold-resumed');
const visible = (element) => Boolean(element) && !element.hidden && element.classList.contains('visible');

test.beforeEach(() => ui.__resetStorageHoldUiForTests());

test('after a reload the status poll shows the red bar with the cause and the button', () => {
  assert.equal(visible(banner()), false);
  applyPendingActionsFromStatus({ hostSuspend: null, relayShutdown: null, storageHold: HOLD });
  assert.equal(visible(banner()), true);
  assert.equal(banner().getAttribute('role'), 'alert');
  assert.equal(banner().querySelector('.storage-hold-text').textContent, 'Relay on hold: the disk with the database has 0 MB free. Nothing new is accepted; reading works.');
  assert.equal(banner().querySelector('button.storage-hold-check').textContent, tEn('usage.hold.checkResume'));
  // A status without the field (an older relay) changes nothing.
  applyPendingActionsFromStatus({ hostSuspend: null });
  assert.equal(visible(banner()), true);
});

test('leaving the hold hides the bar and shows "Relay resumed"; no note without a hold before', () => {
  ui.applyStorageHoldFromStatus({ storageHold: null });
  assert.equal(visible(resumed()), false, 'not held before: no note');
  ui.applyStorageHoldEvent({ held: true, hold: { ...HOLD, cause: 'sqlite-full' } });
  assert.match(banner().textContent, /^Relay on hold: database writes fail \(SQLITE_FULL\)\./);
  ui.applyStorageHoldEvent({ held: false, hold: null, resumed: { since: HOLD.since, cause: 'sqlite-full', how: 'probe' } });
  assert.equal(visible(banner()), false);
  assert.equal(visible(resumed()), true);
  assert.equal(resumed().textContent, tEn('usage.hold.resumed'));
});

test('the cause words are the relay event line\'s', () => {
  for (const [cause, free] of [['sqlite-full', null], ['sqlite-cantopen', null], ['sqlite-ioerr', null], ['low-space', 5 * 1024 * 1024], ['low-space', null], ['preflight', null], ['odd-cause', null], ['', null]]) {
    assert.equal(ui.storageHoldCauseText(cause, free), shared.storageHoldCauseText(cause, free), `${cause} ${free}`);
  }
});

test('"Check now and resume" posts the check; a pass resumes, a refusal keeps the bar and says why', async () => {
  const calls = [];
  const answers = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options?.method });
    const { status, body } = answers.shift();
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    ui.applyStorageHold(HOLD);
    answers.push({ status: 503, body: { ok: false, held: true, resumed: false, reason: 'low-space', freeBytes: 300 * 1024 * 1024, hold: HOLD, code: 'RELAY_STORAGE_HOLD' } });
    await ui.checkNow();
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/api\/relay\/storage-hold\/check$/);
    assert.equal(calls[0].method, 'POST');
    assert.equal(visible(banner()), true, 'still held');
    assert.match(document.getElementById('relay-toast')?.textContent || '', /Still on hold: the disk with the database has 300 MB free\./);
    answers.push({ status: 200, body: { ok: true, held: false, resumed: true, hold: null } });
    await ui.checkNow();
    assert.equal(visible(banner()), false);
    assert.equal(visible(resumed()), true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

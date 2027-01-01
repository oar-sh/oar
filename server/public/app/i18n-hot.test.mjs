import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// The hot helpers on the library: store.js fmtDate and the session usage
// line, the api-client error-code hook, and the regional formats under them.
const dom = new JSDOM('<!doctype html><html><body><div id="chat-title"></div><div id="chat-title-session-usage"></div></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const core = await import('./i18n-core.mjs');
const { apiFetchOrThrow, errorCodeKey, errorText } = await import('./api-client.js');
const { updateSessionPill } = await import('./store.js');

// The UI locale with its catalog and the browser's locale, as loadLocale sets them.
function inLocale(locale, catalog, fn, browserLocale = '') {
  core.setActiveLocale(locale, catalog, browserLocale);
  try {
    return fn();
  } finally {
    core.setActiveLocale('en');
  }
}

const AT = new Date(Date.UTC(2031, 3, 1, 9, 5));
const TIME = { hour: '2-digit', minute: '2-digit' };

test('a translated locale formats with the browser tag of the same language, else with itself', () => {
  inLocale('de', {}, () => {
    assert.equal(core.fmtDate(AT, { month: 'long' }), new Intl.DateTimeFormat('de-AT', { month: 'long' }).format(AT));
  }, 'de-AT');
  inLocale('de', {}, () => {
    assert.equal(core.fmtDate(AT, { month: 'long' }), new Intl.DateTimeFormat('de', { month: 'long' }).format(AT));
    assert.equal(core.fmtNumber(1234.5), new Intl.NumberFormat('de').format(1234.5));
  }, 'fr-FR');
});

test('English formats in the browser locale, as toLocaleString did there; plurals stay English', () => {
  inLocale('en', {}, () => {
    assert.equal(core.fmtDate(AT, TIME), AT.toLocaleTimeString('en-GB', TIME));
    assert.equal(core.fmtNumber(1234.5), (1234.5).toLocaleString('en-GB'));
    assert.equal(core.tp('x.files', { one: '{count} file', other: '{count} files' }, { count: 1 }), '1 file');
  }, 'en-GB');
  inLocale('en', {}, () => {
    assert.equal(core.fmtDate(AT, TIME), AT.toLocaleTimeString('de-DE', TIME));
  }, 'de-DE');
});

test('the session usage line counts premium requests with the library plural', () => {
  const usage = document.getElementById('chat-title-session-usage');
  updateSessionPill({ sdkSessionId: 'sdk-1', sessionUsageSummary: { totalPremiumRequests: 1 } }, null);
  assert.equal(usage.textContent, tEn('core.usage.premiumRequests', { count: 1 }));
  updateSessionPill({ sdkSessionId: 'sdk-1', sessionUsageSummary: { totalPremiumRequests: 3.7 } }, null);
  assert.equal(usage.textContent, tEn('core.usage.premiumRequests', { count: 3 }));
  assert.equal(usage.hidden, false);
});

test('errorCodeKey: a relay code in camelCase under errors., nothing for no code', () => {
  assert.equal(errorCodeKey('SESSION_NOT_KEPT'), 'errors.sessionNotKept');
  assert.equal(errorCodeKey('session-proof-required'), 'errors.sessionProofRequired');
  assert.equal(errorCodeKey('remote_relay_2'), 'errors.remoteRelay2');
  assert.equal(errorCodeKey(''), '');
  assert.equal(errorCodeKey(null), '');
  assert.equal(errorCodeKey('42_codes'), '');
});

test('errorText: the translation of the code when there is one, else the relay\'s own text', () => {
  const err = Object.assign(new Error('The session was not kept.'), { code: 'SESSION_NOT_KEPT' });
  assert.equal(errorText(err), 'The session was not kept.');
  assert.equal(errorText(new Error('Plain failure')), 'Plain failure');
  assert.equal(errorText({ code: 'NOT_KEPT', error: 'From a result' }), 'From a result');
  assert.equal(errorText(null), '');
  inLocale('de', { 'errors.sessionNotKept': 'Die Sitzung wurde nicht behalten.' }, () => {
    assert.equal(errorText(err), 'Die Sitzung wurde nicht behalten.');
    assert.equal(errorText(Object.assign(new Error('Other'), { code: 'OTHER_CODE' })), 'Other', 'no translation: English');
  });
});

test('apiFetchOrThrow hands the relay\'s error code on with its text', async () => {
  const original = globalThis.fetch;
  const originalError = console.error;
  console.error = () => {};
  try {
    globalThis.fetch = async () => ({ ok: false, status: 409, json: async () => ({ error: 'Busy', code: 'WORKER_BUSY' }) });
    await assert.rejects(apiFetchOrThrow('/api/x'), (error) => error.message === 'Busy' && error.code === 'WORKER_BUSY' && error.status === 409);
    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: 'Broken' }) });
    await assert.rejects(apiFetchOrThrow('/api/x'), (error) => error.code === null);
  } finally {
    globalThis.fetch = original;
    console.error = originalError;
  }
});

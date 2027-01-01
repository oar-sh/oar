import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import * as core from './i18n-core.mjs';
import { tEn } from './i18n-test-helper.mjs';

// bootstrap.js touches window/document at module scope, so its formatter swap
// is checked through its source: Select Models' "Refreshed:" time was
// Date#toLocaleString() and is fmtDate now, the same output in an English UI.
const source = fs.readFileSync(fileURLToPath(new URL('./bootstrap.js', import.meta.url)), 'utf8');

function refreshedLabelOptions() {
  const match = source.match(/const refreshedLabel = modelVariantCatalogState\.refreshedAt[^?]*\?\s*\(?fmtDate\(modelVariantCatalogState\.refreshedAt, (\{[^}]*\})\)/);
  assert.ok(match, 'expected the refreshed label to format with fmtDate');
  return new Function(`return ${match[1]};`)();
}

function inLocale(locale, browserLocale, fn) {
  core.setActiveLocale(locale, {}, browserLocale);
  try {
    return fn();
  } finally {
    core.setActiveLocale('en');
  }
}

const AT = new Date(Date.UTC(2031, 3, 1, 9, 5, 7));

test('the Select Models refresh time reads as toLocaleString did, in en-US and de-DE browsers', () => {
  const options = refreshedLabelOptions();
  for (const browserLocale of ['en-US', 'de-DE']) {
    inLocale('en', browserLocale, () => {
      assert.equal(core.fmtDate(AT, options), AT.toLocaleString(browserLocale), browserLocale);
    });
  }
  // A German UI formats as German, whatever the host's own locale is.
  inLocale('de', 'de-DE', () => {
    assert.equal(core.fmtDate(AT, options), AT.toLocaleString('de-DE'));
  });
});

function refreshedLabelValue() {
  const match = source.match(/const refreshedLabel = modelVariantCatalogState\.refreshedAt[^?]*\?\s*(\(fmtDate\([\s\S]*?\)\s*\|\|\s*t\([^)]*\)\))/);
  assert.ok(match, 'expected the refreshed label to fall back for a date fmtDate cannot read');
  return new Function('fmtDate', 't', 'modelVariantCatalogState', `return ${match[1]};`);
}

test('a refresh time that is no date reads as RC3 did in an English UI', () => {
  const label = refreshedLabelValue();
  const state = { refreshedAt: 'not a date' };
  inLocale('en', 'en-US', () => {
    assert.equal(label(core.fmtDate, core.t, state), new Date(state.refreshedAt).toLocaleString('en-US'));
    assert.equal(label(core.fmtDate, core.t, state), tEn('app.selectModels.invalidDate'));
  });
  inLocale('en', 'en-US', () => {
    assert.equal(label(core.fmtDate, core.t, { refreshedAt: AT.toISOString() }), AT.toLocaleString('en-US'));
  });
});

// I18N-FIX-SHARE-LOCALE: only the signed-in app tells the relay its UI
// locale. bootstrap.js's own start and sign-out code (taken from its source,
// as above, since the module starts the whole app on import) runs against the
// real index.html, api-client.js and i18n.mjs; everything else it calls is a
// no-op. The mark it sets (<html data-app-signed-in>) is what i18n.mjs asks.
const indexHtml = fs.readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');

function bootstrapFunction(name) {
  const at = source.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
  assert.ok(at >= 0, `bootstrap.js has ${name}()`);
  return source.slice(at, source.indexOf('\n}\n', at) + 2);
}

const STARTED_FUNCTIONS = ['resolveSharedTokenFromLocation', 'isSharedReaderMode', 'getTokenFromUrl', 'getSignInCodeFromUrl',
  'isAuthGateVisible', 'handleSignedOut', 'startAppWithErrorHandling', 'showAuthGate', 'bootstrap'];

function bootstrapHarness(overrides) {
  const noop = () => undefined;
  const scope = new Proxy({}, {
    has: (_target, name) => typeof name === 'string',
    get: (_target, name) => {
      if (typeof name !== 'string') return undefined;
      if (Object.hasOwn(overrides, name)) return overrides[name];
      return name in globalThis ? globalThis[name] : noop;
    },
  });
  const body = `with (scope) { return (function () {
    let appStartedOnce = false;
    let appSharedMode = false;
    // initApp's one line that counts here: the shared mode it found.
    async function initApp() { appSharedMode = isSharedReaderMode(); }
    ${STARTED_FUNCTIONS.map(bootstrapFunction).join('\n')}
    return { bootstrap, handleSignedOut };
  })(); }`;
  return new Function('scope', body)(scope);
}

// Imported once a window is there (store.js reads it on import).
let api = null;
let i18n = null;

async function signInRun({ url = 'http://localhost/', shared = false, session = { ok: true }, afterStart = async () => {}, then = async () => {} } = {}) {
  const dom = new JSDOM(indexHtml, { url });
  Object.defineProperty(dom.window.navigator, 'languages', { value: ['en-US'], configurable: true });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage, location: dom.window.location, MutationObserver: dom.window.MutationObserver });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
  const calls = [];
  globalThis.fetch = async (input, options) => {
    const target = String(input);
    calls.push({ url: target, method: options?.method || 'GET' });
    return new Response('{}', { status: target.includes('/api/demo-signed-out') ? 401 : 200, headers: { 'Content-Type': 'application/json' } });
  };
  api ||= await import('./api-client.js');
  i18n ||= await import('./i18n.mjs');
  const document = dom.window.document;
  let reloaded = 0;
  const select = i18n.initLanguageSelect(document, { reload: () => { reloaded += 1; } });
  await i18n.loadLocale({ fetchImpl: async () => ({ ok: false }), doc: document });
  const sharedToken = shared ? 'ab'.repeat(16) : '';
  const harness = bootstrapHarness({
    t: (_key, english) => english,
    ensureTrailingSlashPath: () => false,
    IS_SHARED_VIEW: shared,
    IS_SHARE_PREVIEW: false,
    SHARED_CONVERSATION_TOKEN: sharedToken,
    onSignedOut: api.onSignedOut,
    consumeLegacyPersistedAuthToken: () => '',
    verifyExistingSession: async () => session,
    resolveAuthErrorMessage: () => 'demo-auth-error',
    signedOutMessage: () => 'demo-signed-out-message',
    answerThereSignInHint: () => '',
    replayAutoCompactCloseSave: async () => {},
    announceDeviceId: afterStart,
  });
  const reports = () => calls.filter((call) => call.url.endsWith('/api/settings/ui-locale')).length;
  const root = document.documentElement;
  const wait = () => new Promise((resolve) => setTimeout(resolve, 30));
  try {
    await harness.bootstrap();
    await wait();
    const state = { mark: root.dataset.appSignedIn, started: root.dataset.appStart, gate: document.getElementById('auth-gate').style.display, onStart: reports() };
    await then({ harness, state });
    await wait();
    select.value = 'fr';
    select.dispatchEvent(new dom.window.Event('change'));
    await wait();
    return { ...state, after: { mark: root.dataset.appSignedIn, gate: document.getElementById('auth-gate').style.display }, total: reports(), reloaded };
  } finally {
    api.onSignedOut(null);
    delete globalThis.fetch;
    localStorage.removeItem('oar_locale');
    core.setActiveLocale('en');
  }
}

test('bootstrap: a share link starts with no signed-in mark and no locale call; a verified start is marked and reports once', async () => {
  const shared = await signInRun({ url: `http://localhost/shared/${'ab'.repeat(16)}`, shared: true });
  assert.deepEqual([shared.started, shared.mark, shared.onStart, shared.total], ['done', undefined, 0, 0]);
  assert.equal(shared.reloaded, 1);
  const signedIn = await signInRun();
  assert.deepEqual([signedIn.started, signedIn.mark, signedIn.gate], ['done', '1', '']);
  assert.equal(signedIn.onStart, 1);
  assert.equal(signedIn.total, 2, 'one more after the Language change');
});

test('bootstrap: a ?token landing with a bad token shows the gate, no mark, no locale call', async () => {
  const result = await signInRun({ url: 'http://localhost/?token=not-a-valid-token', session: { ok: false, status: 401 } });
  assert.equal(result.gate, 'flex');
  assert.deepEqual([result.started, result.mark, result.onStart, result.total], [undefined, undefined, 0, 0]);
  assert.equal(result.reloaded, 1);
});

test('bootstrap: after a sign-out (a 401, or Settings → Security) a Language change makes no locale call', async () => {
  assert.match(bootstrapFunction('handleSignedOut'), /\n {2}delete document\.documentElement\.dataset\.appSignedIn;\n/);
  const viaRefusal = await signInRun({ then: async () => { await api.apiFetch('/api/demo-signed-out'); } });
  assert.deepEqual([viaRefusal.mark, viaRefusal.onStart], ['1', 1]);
  assert.deepEqual(viaRefusal.after, { mark: undefined, gate: 'flex' });
  assert.equal(viaRefusal.total, 1, 'nothing after the sign-out');
  const viaSettings = await signInRun({ then: async () => { api.reportSignedOut('demo-signed-out-message'); } });
  assert.deepEqual(viaSettings.after, { mark: undefined, gate: 'flex' });
  assert.equal(viaSettings.total, 1, 'nothing after the sign-out');
});

test('bootstrap: a 401 while the start is still running (afterStart) leaves no signed-in mark', async () => {
  const result = await signInRun({ afterStart: async () => { await api.apiFetch('/api/demo-signed-out'); } });
  assert.equal(result.started, 'done');
  assert.equal(result.gate, 'flex');
  assert.equal(result.mark, undefined);
  assert.deepEqual([result.onStart, result.total], [0, 0]);
});

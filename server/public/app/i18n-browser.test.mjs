import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

import { tEn } from './i18n-test-helper.mjs';

// app/i18n.mjs against the real index.html: the Language select, the static
// markup, lang/dir and the one bundle fetch. The browser's languages are set
// per test; nothing reads the host's locale.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');

function freshDom({ languages = ['en-US'], url = 'http://localhost/' } = {}) {
  const dom = new JSDOM(indexHtml, { url });
  Object.defineProperty(dom.window.navigator, 'languages', { value: languages, configurable: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.localStorage = dom.window.localStorage;
  globalThis.location = dom.window.location;
  globalThis.MutationObserver = dom.window.MutationObserver;
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
  return dom;
}

freshDom();
const core = await import('./i18n-core.mjs');
const i18n = await import('./i18n.mjs');

function fakeFetch(bodies, calls = []) {
  return async (url, options) => {
    calls.push({ url, options });
    if (!Object.hasOwn(bodies, url)) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => bodies[url] };
  };
}

test('the inline pre-paint matcher in index.html matches the library', () => {
  const start = indexHtml.indexOf('// i18n-locale:start');
  const end = indexHtml.indexOf('// i18n-locale:end');
  assert.ok(start > 0 && end > start, 'index.html has the i18n-locale block');
  const context = {};
  vm.runInNewContext(`${indexHtml.slice(start, end)}\nthis.resolve = __resolveUiLocale;`, context);
  const tags = ['', 'en', 'en-US', 'de-AT', 'de_CH', 'fr-CA', 'es-419', 'ja-JP', 'zh', 'zh-CN', 'zh-SG', 'zh-Hans-HK', 'zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant', 'pt-BR', 'ko'];
  for (const tag of tags) {
    assert.equal(context.resolve('auto', [tag]), core.resolveLocaleSetting('auto', [tag]), `auto + ${tag}`);
    assert.equal(context.resolve(tag, ['ja']), core.resolveLocaleSetting(tag, ['ja']), `setting ${tag}`);
  }
  assert.equal(context.resolve('en-XA', ['de']), core.resolveLocaleSetting('en-XA', ['de']));
});

test('the setting: auto by default, a stored locale, a stored nonsense value is auto', () => {
  freshDom();
  assert.equal(i18n.readLocaleSetting(), 'auto');
  assert.equal(i18n.writeLocaleSetting('fr'), 'fr');
  assert.equal(localStorage.getItem('oar_locale'), 'fr');
  assert.equal(i18n.readLocaleSetting(), 'fr');
  assert.equal(i18n.writeLocaleSetting('auto'), 'auto');
  assert.equal(localStorage.getItem('oar_locale'), null);
  localStorage.setItem('oar_locale', 'klingon');
  assert.equal(i18n.readLocaleSetting(), 'auto');
});

test('English: no fetch, lang en, the markup untouched; the Language select is filled', async () => {
  const dom = freshDom({ languages: ['en-GB', 'de'] });
  const calls = [];
  assert.equal(await i18n.loadLocale({ base: '', fetchImpl: fakeFetch({}, calls), doc: dom.window.document }), 'en');
  assert.deepEqual(calls, []);
  assert.equal(document.documentElement.getAttribute('lang'), 'en');
  assert.equal(document.documentElement.getAttribute('dir'), 'ltr');
  const select = document.getElementById('language-select');
  assert.deepEqual([...select.options].map((option) => option.value), ['auto', 'en', 'de', 'es', 'fr', 'ja', 'zh-CN', 'zh-TW']);
  assert.deepEqual([...select.options].map((option) => option.textContent), [tEn('common.language.auto'), 'English', 'Deutsch', 'Español', 'Français', '日本語', '简体中文', '繁體中文']);
  assert.equal(select.options[3].lang, 'es');
  assert.equal(select.value, 'auto');
  assert.equal(document.querySelector('label[for="language-select"]').textContent, tEn('common.language.label'));
  // In Appearance, first, before Theme, under the line saying it stays in this browser.
  const panel = document.getElementById('settings-panel-appearance');
  assert.equal(select.closest('[data-settings-panel]'), panel);
  assert.ok(select.compareDocumentPosition(document.getElementById('theme-select')) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(select.getAttribute('aria-describedby'), 'appearance-browser-note');
});

test('another language: one fetch of its bundle, then lang and the markup follow', async () => {
  const dom = freshDom({ languages: ['de-DE'] });
  const calls = [];
  const bodies = { '/base/app/i18n/dist/de.json': { 'common.language.label': 'Sprache', 'common.language.auto': 'Automatisch (Browser)' } };
  try {
    assert.equal(await i18n.loadLocale({ base: '/base/', fetchImpl: fakeFetch(bodies, calls), doc: dom.window.document }), 'de');
    assert.deepEqual(calls.map((call) => [call.url, call.options.cache]), [['/base/app/i18n/dist/de.json', 'no-store']]);
    assert.equal(document.documentElement.lang, 'de');
    assert.equal(document.querySelector('label[for="language-select"]').textContent, 'Sprache');
    assert.equal(document.getElementById('language-select').options[0].textContent, 'Automatisch (Browser)');
    assert.equal(core.t('common.language.label', 'Language'), 'Sprache');
  } finally {
    core.setActiveLocale('en');
  }
});

test('loadLocale: an English page formats dates and numbers in the browser locale, words stay English', async () => {
  const dom = freshDom({ languages: ['en-GB', 'de'] });
  try {
    assert.equal(await i18n.loadLocale({ fetchImpl: fakeFetch({}), doc: dom.window.document }), 'en');
    const at = new Date(Date.UTC(2026, 11, 31, 14, 5));
    assert.equal(core.fmtDate(at, { timeZone: 'UTC', timeStyle: 'short' }), '14:05');
    assert.equal(core.fmtRelative(at.getTime() - 3 * 60_000, { now: at.getTime() }), '3 minutes ago');
    freshDom({ languages: ['en-US'] });
    await i18n.loadLocale({ fetchImpl: fakeFetch({}), doc: null });
    assert.equal(core.fmtDate(at, { timeZone: 'UTC', timeStyle: 'short' }).replace(/\u202f/g, ' '), '2:05 PM');
  } finally {
    core.setActiveLocale('en');
  }
});

test('a bundle that cannot be read leaves the page English', async (t) => {
  const dom = freshDom({ languages: ['ja'] });
  t.mock.method(console, 'warn', () => {});
  assert.equal(await i18n.loadLocale({ fetchImpl: fakeFetch({}), doc: dom.window.document }), 'en');
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(core.activeLocale(), 'en');
});

test('the stored setting wins over the browser; ?i18n=pseudo turns the pseudo-locale on', async () => {
  let dom = freshDom({ languages: ['de'] });
  localStorage.setItem('oar_locale', 'zh-TW');
  const calls = [];
  try {
    assert.equal(await i18n.loadLocale({ fetchImpl: fakeFetch({ '/app/i18n/dist/zh-tw.json': {} }, calls), doc: dom.window.document }), 'zh-TW');
    assert.equal(calls[0].url, '/app/i18n/dist/zh-tw.json');
    assert.equal(document.getElementById('language-select').value, 'zh-TW');
    dom = freshDom({ languages: ['de'], url: 'http://localhost/?i18n=pseudo' });
    assert.equal(await i18n.loadLocale({ fetchImpl: fakeFetch({}), doc: dom.window.document }), 'en-XA');
    assert.equal(document.documentElement.lang, 'en-XA');
    assert.match(document.querySelector('label[for="language-select"]').textContent, /^⟦Ĺáñĝúáĝé ~+⟧$/);
  } finally {
    core.setActiveLocale('en');
  }
});

test('applyI18n: text, restricted markup and attributes; English stays the fallback', () => {
  const dom = freshDom();
  const root = dom.window.document.createElement('div');
  root.innerHTML = '<span data-i18n="demo.a">Alpha</span><p data-i18n-html="demo.rich">Press <b>Go</b></p>'
    + '<input data-i18n-attr="title:demo.tip;placeholder:demo.missing" title="Tip" placeholder="Type">';
  try {
    core.setActiveLocale('fr', { 'demo.a': 'Alpha FR', 'demo.rich': 'Appuyez sur <b>Go</b><img src=x>', 'demo.tip': 'Astuce' });
    i18n.applyI18n(root);
    assert.equal(root.querySelector('span').textContent, 'Alpha FR');
    assert.equal(root.querySelector('p').innerHTML, 'Appuyez sur <b>Go</b>&lt;img src=x&gt;');
    assert.equal(root.querySelector('input').title, 'Astuce');
    assert.equal(root.querySelector('input').placeholder, 'Type');
    // Applying twice (a re-used template) keeps the English it started from.
    core.setActiveLocale('es', {});
    i18n.applyI18n(root);
    assert.equal(root.querySelector('span').textContent, 'Alpha');
    assert.equal(root.querySelector('input').title, 'Tip');
  } finally {
    core.setActiveLocale('en');
  }
});

test('a change of the Language select saves, tells the relay and reloads', async () => {
  const dom = freshDom();
  const document = dom.window.document;
  // The signed-in app (bootstrap's marks once its start is done).
  document.documentElement.dataset.appSignedIn = '1';
  document.documentElement.dataset.appStart = 'done';
  let reloaded = 0;
  // A fresh select: the module's own init ran on another document.
  const select = i18n.initLanguageSelect(document, { reload: () => { reloaded += 1; } });
  const posted = [];
  globalThis.fetch = async (url, options) => { posted.push({ url: String(url), body: options?.body }); return { ok: true, status: 200, json: async () => ({}) }; };
  try {
    select.value = 'ja';
    select.dispatchEvent(new dom.window.Event('change'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(localStorage.getItem('oar_locale'), 'ja');
    assert.equal(reloaded, 1);
    const report = posted.find((call) => call.url.endsWith('/api/settings/ui-locale'));
    assert.ok(report, JSON.stringify(posted));
    const body = JSON.parse(report.body);
    assert.equal(body.locale, 'ja');
    // The device's id, so its push subscriptions take the locale (SRV-PUSH).
    assert.equal(typeof body.deviceId, 'string');
    assert.ok(body.deviceId.length > 0);
  } finally {
    delete globalThis.fetch;
  }
});

// The locale goes to the relay only from the signed-in app (I18N-FIX-SHARE-LOCALE):
// the sign-in page, a share link and the share preview make no call, neither
// on start nor on a change of the Language select.
async function localeReports({ url, signIn = false, sharedStart = false, change = true }) {
  const dom = freshDom({ url });
  const document = dom.window.document;
  const root = document.documentElement;
  const posted = [];
  globalThis.fetch = async (input, options) => {
    posted.push({ url: String(input), method: options?.method || 'GET', body: options?.body });
    return { ok: true, status: 200, json: async () => ({}) };
  };
  let reloaded = 0;
  try {
    // Wired first, with a reload to count; loadLocale then finds it ready.
    const select = i18n.initLanguageSelect(document, { reload: () => { reloaded += 1; } });
    await i18n.loadLocale({ fetchImpl: fakeFetch({}), doc: document });
    // What bootstrap does once its start is done: the signed-in app marks
    // itself signed in; a shared view (link or preview) only ends its start.
    if (signIn) root.dataset.appSignedIn = '1';
    if (signIn || sharedStart) root.dataset.appStart = 'done';
    await new Promise((resolve) => setTimeout(resolve, 20));
    const onStart = posted.filter((call) => call.url.endsWith(i18n.UI_LOCALE_ROUTE)).length;
    if (change) {
      select.value = 'fr';
      select.dispatchEvent(new dom.window.Event('change'));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const reports = posted.filter((call) => call.url.endsWith(i18n.UI_LOCALE_ROUTE));
    return { onStart, total: reports.length, reports, reloaded, signedIn: i18n.isSignedInApp(document) };
  } finally {
    delete globalThis.fetch;
    localStorage.removeItem('oar_locale');
    core.setActiveLocale('en');
  }
}

test('a share link, the share preview and the sign-in page never report the locale', async () => {
  const pages = [
    ['share link', { url: `http://localhost/shared/${'a1'.repeat(16)}`, sharedStart: true }],
    ['share preview', { url: 'http://localhost/share-preview/conv_demo', sharedStart: true }],
    ['sign-in page', { url: 'http://localhost/' }],
  ];
  for (const [name, options] of pages) {
    const result = await localeReports(options);
    assert.equal(result.signedIn, false, name);
    assert.equal(result.onStart, 0, `${name}: no call on start`);
    assert.equal(result.total, 0, `${name}: no call after a language change`);
    // The change itself still works: saved and reloaded.
    assert.equal(result.reloaded, 1, name);
  }
});

test('the signed-in app reports the locale once on start and once after a language change', async () => {
  const result = await localeReports({ url: 'http://localhost/', signIn: true });
  assert.equal(result.signedIn, true);
  assert.equal(result.onStart, 1);
  assert.equal(result.total, 2);
  assert.deepEqual(result.reports.map((call) => [call.method, JSON.parse(call.body).locale]), [['POST', 'en'], ['POST', 'fr']]);
  assert.equal(result.reloaded, 1);
});

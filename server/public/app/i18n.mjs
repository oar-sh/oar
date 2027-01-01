// The browser side of OAR's i18n: the per-device Language setting, the one
// bundle fetch, `lang`/`dir`, static markup (data-i18n*), the Language select
// in Settings → Appearance, and telling the relay which locale this device
// uses last (app_settings.ui_locale_last, for cards, Telegram and push).
//
// index.html awaits loadLocale() before it imports bootstrap.js, so the
// first render already has the catalog. English needs no fetch.

import {
  LOCALE_DIRS,
  LOCALE_NAMES,
  PSEUDO_LOCALE,
  SOURCE_LOCALE,
  SUPPORTED_LOCALES,
  activeLocale,
  catalogFileName,
  resolveLocaleSetting,
  setActiveLocale,
  t,
  tHtml,
} from './i18n-core.mjs';

export const LOCALE_STORAGE_KEY = 'oar_locale';
export const LOCALE_AUTO = 'auto';
export const UI_LOCALE_ROUTE = '/api/settings/ui-locale';

function storage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

/** The stored setting: 'auto' (default), a supported locale, or the pseudo-locale. */
export function readLocaleSetting() {
  let raw = '';
  try { raw = String(storage()?.getItem(LOCALE_STORAGE_KEY) || '').trim(); } catch {}
  if (raw.toLowerCase() === PSEUDO_LOCALE.toLowerCase()) return PSEUDO_LOCALE;
  return SUPPORTED_LOCALES.find((locale) => locale.toLowerCase() === raw.toLowerCase()) || LOCALE_AUTO;
}

export function writeLocaleSetting(value) {
  const setting = value === LOCALE_AUTO ? LOCALE_AUTO
    : SUPPORTED_LOCALES.find((locale) => locale === value) || (value === PSEUDO_LOCALE ? PSEUDO_LOCALE : LOCALE_AUTO);
  try {
    if (setting === LOCALE_AUTO) storage()?.removeItem(LOCALE_STORAGE_KEY);
    else storage()?.setItem(LOCALE_STORAGE_KEY, setting);
  } catch {}
  return setting;
}

function browserLanguages() {
  const nav = globalThis.navigator;
  if (!nav) return [];
  if (Array.isArray(nav.languages) && nav.languages.length) return nav.languages;
  return nav.language ? [nav.language] : [];
}

/** `?i18n=pseudo` in the address turns the pseudo-locale on for this page (development). */
function pseudoRequested() {
  try { return new URL(globalThis.location?.href || '').searchParams.get('i18n') === 'pseudo'; } catch { return false; }
}

/** The locale this page uses now, from the setting and the browser's languages. */
export function resolvePageLocale() {
  if (pseudoRequested()) return PSEUDO_LOCALE;
  return resolveLocaleSetting(readLocaleSetting(), browserLanguages());
}

/** The bundle's address under the app's base path. */
export function bundleUrl(locale, base = '') {
  return `${String(base || '').replace(/\/+$/, '')}/app/i18n/dist/${catalogFileName(locale)}.json`;
}

/** Sets `<html lang>` and `dir` for a locale. */
export function applyDocumentLocale(locale, doc = globalThis.document) {
  const root = doc?.documentElement;
  if (!root) return;
  root.setAttribute('lang', locale === PSEUDO_LOCALE ? PSEUDO_LOCALE : locale);
  root.setAttribute('dir', LOCALE_DIRS[locale] || 'ltr');
}

/**
 * Loads the page's locale: one fetch of its bundle unless it is English or
 * the pseudo-locale. A bundle that cannot be read leaves the page English.
 * Then applies `lang`/`dir`, the static markup and the Language select.
 */
export async function loadLocale({ base = '', fetchImpl = globalThis.fetch, doc = globalThis.document } = {}) {
  const locale = resolvePageLocale();
  let catalog = {};
  if (locale !== SOURCE_LOCALE && locale !== PSEUDO_LOCALE) {
    try {
      const response = await fetchImpl(bundleUrl(locale, base), { cache: 'no-store', credentials: 'same-origin' });
      if (!response?.ok) throw new Error(`HTTP ${response?.status}`);
      const parsed = await response.json();
      catalog = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
      console.warn(`[i18n] the ${locale} texts could not be loaded; the app stays in English.`, error); // i18n-ignore: console note
      catalog = null;
    }
  }
  // Dates and numbers follow the browser's own locale (formatLocale), as before RC4.
  const browserLocale = browserLanguages()[0] || '';
  const used = catalog === null ? setActiveLocale(SOURCE_LOCALE, {}, browserLocale) : setActiveLocale(locale, catalog, browserLocale);
  applyDocumentLocale(used, doc);
  if (doc) {
    applyI18n(doc);
    initLanguageSelect(doc);
    reportUiLocaleOnStart(doc);
  }
  return used;
}

function parseAttrSpec(spec) {
  const pairs = [];
  for (const item of String(spec || '').split(';')) {
    const at = item.indexOf(':');
    if (at <= 0) continue;
    const attr = item.slice(0, at).trim();
    const key = item.slice(at + 1).trim();
    if (attr && key) pairs.push([attr, key]);
  }
  return pairs;
}

/**
 * Translates the static markup under `root`: data-i18n (text),
 * data-i18n-html (the restricted tags) and data-i18n-attr
 * ("title:key;placeholder:key;aria-label:key"). The English in the markup
 * is the fallback, so in English nothing changes.
 */
export function applyI18n(root = globalThis.document) {
  if (!root?.querySelectorAll || activeLocale() === SOURCE_LOCALE) return;
  const within = (selector) => {
    const found = [...root.querySelectorAll(selector)];
    if (root.matches?.(selector)) found.unshift(root);
    return found;
  };
  for (const el of within('[data-i18n]')) {
    const english = el.dataset.i18nEn ?? el.textContent.trim().replace(/\s+/g, ' ');
    el.dataset.i18nEn = english;
    el.textContent = t(el.dataset.i18n, english); // i18n-ignore: the markup's own key and English (extracted from index.html)
  }
  for (const el of within('[data-i18n-html]')) {
    const english = el.dataset.i18nEn ?? el.innerHTML.trim();
    el.dataset.i18nEn = english;
    el.innerHTML = tHtml(el.dataset.i18nHtml, english); // i18n-ignore: the markup's own key and English
  }
  for (const el of within('[data-i18n-attr]')) {
    for (const [attr, key] of parseAttrSpec(el.dataset.i18nAttr)) {
      const store = `i18nEn${attr.replace(/(^|-)([a-z])/g, (_m, _d, c) => c.toUpperCase())}`;
      const english = el.dataset[store] ?? el.getAttribute(attr) ?? '';
      el.dataset[store] = english;
      el.setAttribute(attr, t(key, english)); // i18n-ignore: the markup's own key and English
    }
  }
}

/** The Language select's options: Automatic first, then each language in its own name. */
export function languageOptions() {
  return [
    { value: LOCALE_AUTO, label: t('common.language.auto', 'Automatic (browser)') },
    ...SUPPORTED_LOCALES.map((locale) => ({ value: locale, label: LOCALE_NAMES[locale] })),
  ];
}

/**
 * Fills Settings → Appearance → Language (#language-select) and wires it:
 * a change saves the setting, tells the relay, and reloads the app.
 */
export function initLanguageSelect(doc = globalThis.document, { reload = () => globalThis.location?.reload() } = {}) {
  const select = doc?.getElementById?.('language-select');
  if (!select || select.dataset.i18nReady === '1') return select || null;
  select.dataset.i18nReady = '1';
  select.replaceChildren(...languageOptions().map(({ value, label }) => {
    const option = doc.createElement('option');
    option.value = value;
    option.textContent = label;
    if (value !== LOCALE_AUTO) option.lang = value;
    return option;
  }));
  const setting = readLocaleSetting();
  select.value = setting === PSEUDO_LOCALE ? LOCALE_AUTO : setting;
  select.addEventListener('change', async () => {
    const saved = writeLocaleSetting(select.value);
    const next = resolveLocaleSetting(saved, browserLanguages());
    await reportUiLocale(next, doc).catch(() => null);
    reload();
  });
  return select;
}

/**
 * Whether this page is the signed-in app: bootstrap set <html
 * data-app-signed-in="1"> when its start was done. The sign-in page, a
 * shared view, the share preview and any other public page never are.
 */
export function isSignedInApp(doc = globalThis.document) {
  const data = doc?.documentElement?.dataset;
  return data?.appStart === 'done' && data?.appSignedIn === '1';
}

/**
 * Tells the relay this device's locale (the last active device's locale
 * wins), with its device id, so its push subscriptions take it too. Only
 * the signed-in app does; any other page makes no call.
 */
export async function reportUiLocale(locale = activeLocale(), doc = globalThis.document) {
  if (!SUPPORTED_LOCALES.includes(locale) || !isSignedInApp(doc)) return null;
  const { apiFetch } = await import('./api-client.js');
  const { DEVICE_ID } = await import('./store.js');
  return apiFetch(UI_LOCALE_ROUTE, { method: 'POST', body: JSON.stringify({ locale, ...(DEVICE_ID ? { deviceId: String(DEVICE_ID) } : {}) }) });
}

/**
 * Once the app has started (bootstrap sets <html data-app-start="done">),
 * reports the locale one time, if the page is the signed-in app.
 */
function reportUiLocaleOnStart(doc) {
  const root = doc?.documentElement;
  if (!root || root.dataset.i18nReported === '1') return;
  root.dataset.i18nReported = '1';
  const send = () => { void reportUiLocale(activeLocale(), doc).catch(() => null); };
  if (root.dataset.appStart === 'done') { send(); return; }
  const Observer = globalThis.MutationObserver;
  if (typeof Observer !== 'function') return;
  const observer = new Observer(() => {
    if (root.dataset.appStart !== 'done') return;
    observer.disconnect();
    send();
  });
  observer.observe(root, { attributes: true, attributeFilter: ['data-app-start'] });
}

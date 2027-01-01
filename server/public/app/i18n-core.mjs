// OAR's own i18n core: pure, no DOM, Node-safe. The browser (i18n.mjs) and
// the relay (server/i18n.mjs) both build on it.
//
// English stays in the code: t('composer.send', 'Send') returns the active
// locale's catalog value for the key, or the English argument when the
// catalog has none. English needs no catalog at all, and `en.json` per area
// is generated from these calls (scripts/i18n-tools.mjs).
//
//   t('composer.editing', 'Editing {name}', { name })
//   tp('explorer.files', { one: '{count} file', other: '{count} files' }, { count })
//   tHtml('journal.toolDenied', 'Denied <b>{tool}</b>', { tool })
//
// Placeholders are `{name}` ([a-zA-Z][a-zA-Z0-9]*); `{{` and `}}` are literal
// braces. A param is inserted as String(value): callers format numbers and
// dates with fmtNumber / fmtDate first where they want grouping, so English
// output stays exactly what the code wrote.

export const SOURCE_LOCALE = 'en';
export const PSEUDO_LOCALE = 'en-XA';
export const SUPPORTED_LOCALES = Object.freeze(['en', 'de', 'es', 'fr', 'ja', 'zh-CN', 'zh-TW']);
/** The locales that have a catalog bundle (all but English). */
export const TRANSLATED_LOCALES = Object.freeze(SUPPORTED_LOCALES.filter((locale) => locale !== SOURCE_LOCALE));
/** Each language's name in its own language, for the Language select. */
export const LOCALE_NAMES = Object.freeze({
  en: 'English',
  de: 'Deutsch',
  es: 'Español',
  fr: 'Français',
  ja: '日本語',
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
});
/** Writing direction per locale; all seven are left to right. */
export const LOCALE_DIRS = Object.freeze(Object.fromEntries(SUPPORTED_LOCALES.map((locale) => [locale, 'ltr'])));
/** The CLDR plural categories a catalog key may carry as a suffix. */
export const PLURAL_SUFFIXES = Object.freeze(['zero', 'one', 'two', 'few', 'many', 'other']);
/** Tags a tHtml value may hold; everything else in it is escaped. */
export const HTML_TAGS = Object.freeze(['b', 'i', 'code', 'br']);

const SUPPORTED_BY_LOWER = new Map(SUPPORTED_LOCALES.map((locale) => [locale.toLowerCase(), locale]));
const TRADITIONAL_REGIONS = new Set(['tw', 'hk', 'mo']);
const SIMPLIFIED_REGIONS = new Set(['cn', 'sg']);

/** The bundle file name of a locale: lowercase, as the catalog folders. */
export function catalogFileName(locale) {
  return String(locale || '').toLowerCase();
}

/**
 * One language tag → a supported locale, or '' when none fits.
 * Exact (any case) first; zh-Hant* / zh-TW / zh-HK / zh-MO → zh-TW;
 * zh, zh-Hans*, zh-CN, zh-SG (and any other zh) → zh-CN; xx-YY → xx.
 */
export function matchLocale(tag) {
  const raw = String(tag || '').trim().replace(/_/g, '-');
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (SUPPORTED_BY_LOWER.has(lower)) return SUPPORTED_BY_LOWER.get(lower);
  const parts = lower.split('-');
  const language = parts[0];
  if (language === 'zh') {
    if (parts.includes('hant')) return 'zh-TW';
    if (parts.includes('hans')) return 'zh-CN';
    if (parts.slice(1).some((part) => TRADITIONAL_REGIONS.has(part))) return 'zh-TW';
    if (parts.slice(1).some((part) => SIMPLIFIED_REGIONS.has(part))) return 'zh-CN';
    return 'zh-CN';
  }
  return SUPPORTED_BY_LOWER.get(language) || '';
}

/** A list of language tags (navigator.languages) → the first that fits, else English. */
export function matchLocaleList(tags) {
  for (const tag of Array.isArray(tags) ? tags : [tags]) {
    const locale = matchLocale(tag);
    if (locale) return locale;
  }
  return SOURCE_LOCALE;
}

/** A stored setting ('auto', a locale code or the pseudo-locale) → the locale to use. */
export function resolveLocaleSetting(setting, browserLanguages = []) {
  const value = String(setting || '').trim();
  if (value.toLowerCase() === PSEUDO_LOCALE.toLowerCase()) return PSEUDO_LOCALE;
  if (value && value !== 'auto') {
    const exact = SUPPORTED_BY_LOWER.get(value.toLowerCase());
    if (exact) return exact;
  }
  return matchLocaleList(browserLanguages);
}

/** The locale the Intl formatters get: the pseudo-locale formats as English. */
function intlLocale(locale) {
  return locale === PSEUDO_LOCALE ? SOURCE_LOCALE : locale;
}

/** A browser language tag Intl takes, else ''. */
function validTag(tag) {
  const raw = String(tag || '').trim().replace(/_/g, '-');
  if (!raw) return '';
  try { return Intl.getCanonicalLocales(raw)[0] || ''; } catch { return ''; }
}

/**
 * The locale dates and numbers are formatted in, for UI `locale` and the
 * browser's first language `browserLocale`. An English UI (and the
 * pseudo-locale) keeps the browser's own locale whatever its language, so a
 * de-DE or en-GB browser keeps 24-hour time with English words. Another UI
 * takes the browser's locale when it maps to the same UI locale (de-AT for
 * de, zh-HK for zh-TW), else the UI locale. Words (relative times, lists,
 * plurals) always follow the UI locale.
 */
export function formatLocale(locale, browserLocale = '') {
  const ui = intlLocale(locale);
  const browser = validTag(browserLocale);
  if (!browser) return ui;
  if (ui === SOURCE_LOCALE) return browser;
  return matchLocale(browser) === ui ? browser : ui;
}

/**
 * A cached Intl formatter. A date formatter keeps the time zone it was built
 * in, so its key holds the zone's offset now: a new zone builds anew.
 */
const formatterCache = new Map();
function cachedFormatter(kind, locale, options) {
  const zone = kind === 'DateTimeFormat' ? new Date().getTimezoneOffset() : '';
  const cacheKey = `${kind}|${locale}|${zone}|${options ? JSON.stringify(options) : ''}`;
  let formatter = formatterCache.get(cacheKey);
  if (!formatter) {
    const Ctor = Intl[kind];
    formatter = new Ctor(intlLocale(locale), options || undefined);
    formatterCache.set(cacheKey, formatter);
  }
  return formatter;
}

/** The plural category of `count` in `locale` (cached Intl.PluralRules). */
export function pluralCategory(locale, count) {
  return cachedFormatter('PluralRules', locale, null).select(Number(count) || 0);
}

/** The plural categories a locale's catalog needs for a plural key. */
export function pluralCategoriesOf(locale) {
  return cachedFormatter('PluralRules', locale, null).resolvedOptions().pluralCategories.slice()
    .sort((a, b) => PLURAL_SUFFIXES.indexOf(a) - PLURAL_SUFFIXES.indexOf(b));
}

const PLACEHOLDER_NAME = /^[a-zA-Z][a-zA-Z0-9]*$/;

/**
 * A template → its parts: { text } and { name } in order. `{{` / `}}` are
 * literal braces; a brace that opens no valid placeholder stays as text.
 */
export function parseTemplate(template) {
  const source = String(template ?? '');
  const parts = [];
  let text = '';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if ((ch === '{' || ch === '}') && source[i + 1] === ch) {
      text += ch;
      i += 1;
      continue;
    }
    if (ch === '{') {
      const end = source.indexOf('}', i + 1);
      const name = end > i ? source.slice(i + 1, end) : '';
      if (PLACEHOLDER_NAME.test(name)) {
        if (text) parts.push({ text });
        text = '';
        parts.push({ name });
        i = end;
        continue;
      }
    }
    text += ch;
  }
  if (text) parts.push({ text });
  return parts;
}

/** The placeholder names of a template, sorted and unique. */
export function placeholderNames(template) {
  return [...new Set(parseTemplate(template).filter((part) => part.name).map((part) => part.name))].sort();
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

const ALLOWED_TAG = /^<\/?(b|i|code)>$|^<br\s*\/?>$/i;

/** The tags of a tHtml text that pass (sorted, normalized), e.g. ['</b>', '<b>']. */
export function htmlTagsOf(text) {
  const tags = [];
  const source = String(text ?? '');
  let at = source.indexOf('<');
  while (at >= 0) {
    const end = source.indexOf('>', at + 1);
    if (end < 0) break;
    const tag = source.slice(at, end + 1);
    if (ALLOWED_TAG.test(tag)) tags.push(/^<br/i.test(tag) ? '<br>' : tag.toLowerCase());
    at = source.indexOf('<', end + 1);
  }
  return tags.sort();
}

/** Escapes a text piece of a tHtml template, keeping only the allowed tags. */
function escapeKeepingTags(text) {
  let out = '';
  let rest = String(text);
  while (rest) {
    const at = rest.indexOf('<');
    if (at < 0) { out += escapeHtml(rest); break; }
    out += escapeHtml(rest.slice(0, at));
    const end = rest.indexOf('>', at + 1);
    const tag = end > at ? rest.slice(at, end + 1) : '';
    if (tag && ALLOWED_TAG.test(tag)) {
      out += /^<br/i.test(tag) ? '<br>' : tag.toLowerCase();
      rest = rest.slice(end + 1);
    } else {
      out += '&lt;';
      rest = rest.slice(at + 1);
    }
  }
  return out;
}

function fill(template, params, { html = false } = {}) {
  let out = '';
  for (const part of parseTemplate(template)) {
    if (part.text !== undefined) {
      out += html ? escapeKeepingTags(part.text) : part.text;
    } else if (params && Object.hasOwn(params, part.name) && params[part.name] !== undefined && params[part.name] !== null) {
      out += html ? escapeHtml(params[part.name]) : String(params[part.name]);
    } else {
      out += `{${part.name}}`;
    }
  }
  return out;
}

const PSEUDO_MAP = {
  a: 'á', b: 'ƀ', c: 'ç', d: 'ď', e: 'é', f: 'ƒ', g: 'ĝ', h: 'ĥ', i: 'í', j: 'ĵ', k: 'ķ', l: 'ĺ', m: 'ɱ',
  n: 'ñ', o: 'ó', p: 'þ', q: 'ǫ', r: 'ŕ', s: 'š', t: 'ţ', u: 'ú', v: 'ṽ', w: 'ŵ', x: 'ẋ', y: 'ý', z: 'ž',
  A: 'Á', B: 'Ɓ', C: 'Ç', D: 'Ď', E: 'É', F: 'Ƒ', G: 'Ĝ', H: 'Ĥ', I: 'Í', J: 'Ĵ', K: 'Ķ', L: 'Ĺ', M: 'Ṁ',
  N: 'Ñ', O: 'Ó', P: 'Þ', Q: 'Ǫ', R: 'Ŕ', S: 'Š', T: 'Ţ', U: 'Ú', V: 'Ṽ', W: 'Ŵ', X: 'Ẋ', Y: 'Ý', Z: 'Ž',
};

/**
 * The pseudo-locale's text: letters accented, about 35 % longer, in ⟦…⟧.
 * Placeholders and tags stay as they are, so filling them still works.
 */
export function pseudoLocalize(template) {
  let out = '';
  let letters = 0;
  for (const part of parseTemplate(template)) {
    if (part.name) { out += `{${part.name}}`; continue; }
    let inTag = false;
    for (const ch of part.text) {
      if (ch === '<') inTag = true;
      if (inTag) {
        out += ch;
        if (ch === '>') inTag = false;
        continue;
      }
      if (ch === '{' || ch === '}') { out += ch + ch; continue; }
      out += PSEUDO_MAP[ch] || ch;
      if (PSEUDO_MAP[ch]) letters += 1;
    }
  }
  const pad = Math.ceil(letters * 0.35);
  return `⟦${out}${pad ? ` ${'~'.repeat(Math.max(pad - 1, 1))}` : ''}⟧`;
}

/**
 * A translator for one locale and its catalog (a flat key → text map).
 * The browser keeps one (setActiveLocale); the relay one per locale.
 */
export function createTranslator(locale = SOURCE_LOCALE, catalog = {}, { browserLocale = '' } = {}) {
  const active = SUPPORTED_BY_LOWER.get(String(locale).toLowerCase()) || (locale === PSEUDO_LOCALE ? PSEUDO_LOCALE : SOURCE_LOCALE);
  // Dates and numbers: formatLocale(); words: the UI locale (active).
  const formats = formatLocale(active, browserLocale);
  const entries = active === SOURCE_LOCALE || active === PSEUDO_LOCALE || !catalog || typeof catalog !== 'object' ? {} : catalog;
  const lookup = (key) => (Object.hasOwn(entries, key) && typeof entries[key] === 'string' && entries[key] !== '' ? entries[key] : undefined);
  const source = (english) => (active === PSEUDO_LOCALE ? pseudoLocalize(english) : english);

  function t(key, english, params) {
    return fill(lookup(key) ?? source(english), params);
  }

  function tHtml(key, english, params) {
    return fill(lookup(key) ?? source(english), params, { html: true });
  }

  function pluralTemplate(key, forms, count) {
    const englishForms = forms && typeof forms === 'object' ? forms : {};
    if (count === 0 && englishForms.zero !== undefined) {
      return lookup(`${key}_zero`) ?? source(englishForms.zero);
    }
    const category = pluralCategory(active, count);
    const translated = lookup(`${key}_${category}`);
    if (translated !== undefined) return translated;
    const englishCategory = pluralCategory(SOURCE_LOCALE, count);
    return source(englishForms[englishCategory] ?? englishForms.other ?? '');
  }

  function tp(key, forms, params = {}) {
    const count = Number(params?.count);
    return fill(pluralTemplate(key, forms, Number.isFinite(count) ? count : 0), params);
  }

  function fmtDate(value, style = 'short') {
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) return '';
    const options = typeof style === 'object' && style ? style : DATE_STYLES[style] || DATE_STYLES.short;
    return cachedFormatter('DateTimeFormat', formats, options).format(date);
  }

  function fmtNumber(value, options) {
    return cachedFormatter('NumberFormat', formats, options || null).format(Number(value) || 0);
  }

  function fmtPercent(fraction, options = {}) {
    return cachedFormatter('NumberFormat', formats, { style: 'percent', maximumFractionDigits: 0, ...options }).format(Number(fraction) || 0);
  }

  function fmtBytes(bytes, { binary = true } = {}) {
    const size = Math.max(0, Number(bytes) || 0);
    const step = binary ? 1024 : 1000;
    let unitIndex = 0;
    let scaled = size;
    while (scaled >= step && unitIndex < BYTE_UNITS.length - 1) {
      scaled /= step;
      unitIndex += 1;
    }
    // A fixed number of digits, as toFixed wrote them: "10.0 MB", not "10 MB".
    const digits = unitIndex === 0 || scaled >= 100 ? 0 : 1;
    // An English UI writes "1024 KB" as RC3 did; other UIs group as their locale does.
    const parts = cachedFormatter('NumberFormat', formats, {
      style: 'unit',
      unit: BYTE_UNITS[unitIndex],
      unitDisplay: 'short',
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      ...(active === SOURCE_LOCALE ? { useGrouping: false } : {}),
    }).formatToParts(scaled);
    // Where the locale data has no short form for a byte, Intl prints the
    // unit's id ("512 byte"); write the symbol B instead. Steps of 1024 write
    // the binary KB, not the decimal kB.
    return parts.map(({ type, value }) => {
      if (type !== 'unit') return value;
      if (value === 'byte') return 'B';
      if (binary && value === 'kB') return 'KB';
      return value;
    }).join('');
  }

  function fmtRelative(value, { now = Date.now() } = {}) {
    const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
    if (!Number.isFinite(time)) return '';
    const seconds = Math.round((time - Number(now)) / 1000);
    const abs = Math.abs(seconds);
    if (abs < 45) return t('common.time.justNow', 'just now');
    const format = cachedFormatter('RelativeTimeFormat', active, { numeric: 'auto' });
    for (const [unit, size, below] of RELATIVE_STEPS) {
      if (abs < below) return format.format(Math.round(seconds / size), unit);
    }
    return format.format(Math.round(seconds / YEAR_SECONDS), 'year');
  }

  function fmtList(items, options = {}) {
    return cachedFormatter('ListFormat', active, { style: 'long', type: 'conjunction', ...options }).format((items || []).map(String));
  }

  function fmtCurrency(amount, currency = 'USD', options = {}) {
    return cachedFormatter('NumberFormat', formats, { style: 'currency', currency, ...options }).format(Number(amount) || 0);
  }

  return Object.freeze({
    locale: active,
    formatLocale: formats,
    has: (key) => lookup(key) !== undefined,
    t,
    tp,
    tHtml,
    fmtDate,
    fmtNumber,
    fmtPercent,
    fmtBytes,
    fmtRelative,
    fmtList,
    fmtCurrency,
  });
}

const DATE_STYLES = Object.freeze({
  short: Object.freeze({ month: 'short', day: 'numeric' }),
  long: Object.freeze({ dateStyle: 'long' }),
  time: Object.freeze({ timeStyle: 'short' }),
  dateTime: Object.freeze({ dateStyle: 'medium', timeStyle: 'short' }),
});
const BYTE_UNITS = Object.freeze(['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte']);
const YEAR_SECONDS = 365 * 86400;
// [unit, seconds per unit, use it while |seconds| is below this]
const RELATIVE_STEPS = Object.freeze([
  ['second', 1, 45],
  ['minute', 60, 45 * 60],
  ['hour', 3600, 22 * 3600],
  ['day', 86400, 26 * 86400],
  ['month', 30 * 86400, 320 * 86400],
]);

// The page's one active translator. English until setActiveLocale.
let activeTranslator = createTranslator(SOURCE_LOCALE);

/**
 * Makes `locale` with its catalog the active one for t, tp, tHtml and the
 * formats; `browserLocale` (the browser's first language) picks the date and
 * number locale (formatLocale).
 */
export function setActiveLocale(locale, catalog = {}, browserLocale = '') {
  activeTranslator = createTranslator(locale, catalog, { browserLocale });
  return activeTranslator.locale;
}

export function activeLocale() {
  return activeTranslator.locale;
}

export const t = (key, english, params) => activeTranslator.t(key, english, params);
export const tp = (key, forms, params) => activeTranslator.tp(key, forms, params);
export const tHtml = (key, english, params) => activeTranslator.tHtml(key, english, params);
export const fmtDate = (value, style) => activeTranslator.fmtDate(value, style);
export const fmtNumber = (value, options) => activeTranslator.fmtNumber(value, options);
export const fmtPercent = (fraction, options) => activeTranslator.fmtPercent(fraction, options);
export const fmtBytes = (bytes, options) => activeTranslator.fmtBytes(bytes, options);
export const fmtRelative = (value, options) => activeTranslator.fmtRelative(value, options);
export const fmtList = (items, options) => activeTranslator.fmtList(items, options);
export const fmtCurrency = (amount, currency, options) => activeTranslator.fmtCurrency(amount, currency, options);

// Formats for values RC3 wrote by hand ("110%", toFixed) or in en-US: an
// English UI keeps that output in any browser locale, another UI formats them
// in its own locale.
const SOURCE_FORMATS = createTranslator(SOURCE_LOCALE);
export function sourceFormats() {
  return activeLocale() === SOURCE_LOCALE ? SOURCE_FORMATS : activeTranslator;
}

// ─── RC3's hand-made formats, by name ───────────────────────────────────────
// RC3 wrote these with padStart, toFixed and template strings. An English UI
// keeps that output byte for byte in any browser; another UI gets its own
// locale's digits, currency and percent signs. The clocks read the same in
// every language, as RC3's did.

const pad2 = (n) => String(n).padStart(2, '0');

// A stamp as RC3 read it: Date.parse(String(value || '')); a Date passes as is.
function localDate(value) {
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value || ''));
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** "14:05" in the reader's clock; '' for no time. */
export function fmtClock(value) {
  const date = localDate(value);
  return date ? `${pad2(date.getHours())}:${pad2(date.getMinutes())}` : '';
}

/** "2026-12-31 14:05" in the reader's clock; '' for no time. */
export function fmtStamp(value) {
  const date = localDate(value);
  return date ? `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${fmtClock(date)}` : '';
}

/** "m:ss" of an elapsed time in milliseconds (negative counts as 0). */
export function fmtElapsed(ms) {
  const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return `${Math.floor(seconds / 60)}:${pad2(seconds % 60)}`;
}

/**
 * A number with `digits` fixed decimals and no thousands groups ("1234.50").
 * English keeps toFixed, which rounds the binary value (1.005 → "1.00");
 * `intl` adds NumberFormat options for other languages.
 */
export function fmtFixed(number, digits, intl = {}) {
  const value = Number(number) || 0;
  if (activeLocale() === SOURCE_LOCALE) return value.toFixed(digits);
  return fmtNumber(value, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false, ...intl });
}

/**
 * US dollars: "USD 12.50" (sign 'code') or "$12.50" (sign 'symbol') in an
 * English UI, the locale's currency format in another.
 */
export function fmtUsd(amount, { digits = 2, sign = 'code', ...intl } = {}) {
  const value = Number(amount) || 0;
  if (activeLocale() === SOURCE_LOCALE) return `${sign === 'symbol' ? '$' : 'USD '}${value.toFixed(digits)}`;
  return fmtCurrency(value, 'USD', { currencyDisplay: sign === 'symbol' ? 'narrowSymbol' : 'code', minimumFractionDigits: digits, maximumFractionDigits: digits, ...intl });
}

/** A percent given in percent ("42.3%" for 42.27, digits 1); `intl` as fmtFixed. */
export function fmtPercentText(percent, { digits = 0, ...intl } = {}) {
  const value = Number(percent) || 0;
  if (activeLocale() === SOURCE_LOCALE) return `${value.toFixed(digits)}%`;
  return fmtPercent(value / 100, { minimumFractionDigits: digits, maximumFractionDigits: digits, ...intl });
}

/**
 * How long ago `value` was, in one of RC3's styles. Only the units are
 * translated; each style keeps its RC3 steps.
 *   'round': rounded; "just now" under 45 s, hours under 24 h; "never" for no
 *            time, "unknown" for one that does not read (formatRelativeTime).
 *   'floor': floored; "just now" under 1 min, hours under 48 h; '' for no
 *            time (a preview's age).
 */
export function fmtAgo(value, style = 'round', { now = Date.now() } = {}) {
  if (style === 'floor') {
    const at = localDate(value)?.getTime();
    if (!(at > 0)) return '';
    const minutes = Math.floor(Math.max(0, now - at) / 60_000);
    if (minutes < 1) return t('common.ago.floor.justNow', 'just now');
    if (minutes < 60) return tp('common.ago.floor.min', { other: '{count} min ago' }, { count: minutes });
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return tp('common.ago.floor.h', { other: '{count} h ago' }, { count: hours });
    return tp('common.ago.floor.d', { other: '{count} d ago' }, { count: Math.floor(hours / 24) });
  }
  if (!value) return t('common.ago.round.never', 'never');
  const at = Date.parse(String(value));
  if (!Number.isFinite(at)) return t('common.ago.round.unknown', 'unknown');
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return t('common.ago.round.justNow', 'just now');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return tp('common.ago.round.min', { other: '{count} min ago' }, { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return tp('common.ago.round.h', { other: '{count} h ago' }, { count: hours });
  return tp('common.ago.round.d', { other: '{count} d ago' }, { count: Math.round(hours / 24) });
}

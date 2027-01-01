// The relay's side of OAR's i18n: texts a person reads that the relay itself
// renders (Telegram bot texts, OAR's chrome on cards, push titles). It reads
// the same language bundles the browser does (server/public/app/i18n/dist/),
// once, and keeps one translator per locale.
//
// Texts an agent reads (tool results, injected notes, errors returned to
// agents) never go through here: they stay English.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SOURCE_LOCALE,
  SUPPORTED_LOCALES,
  TRANSLATED_LOCALES,
  catalogFileName,
  createTranslator,
} from './public/app/i18n-core.mjs';

export const UI_LOCALE_LAST_SETTING_KEY = 'ui_locale_last';
export const BUNDLE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public', 'app', 'i18n', 'dist');

/** A stored or posted locale → a supported locale, or '' (English is a locale too). */
export function normalizeUiLocale(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  return SUPPORTED_LOCALES.find((locale) => locale.toLowerCase() === raw) || '';
}

/**
 * Reads the bundles of `dir` (default: the packaged ones). A bundle that is
 * missing or cannot be parsed counts as empty, so its locale falls back to
 * English per key.
 */
export function readBundles(dir = BUNDLE_DIR, { readFile = fs.readFileSync } = {}) {
  const bundles = new Map();
  for (const locale of TRANSLATED_LOCALES) {
    let catalog = {};
    try {
      const parsed = JSON.parse(readFile(path.join(dir, `${catalogFileName(locale)}.json`), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) catalog = parsed;
    } catch {}
    bundles.set(locale, catalog);
  }
  return bundles;
}

/** A set of translators over `bundles`, one per locale, made on first use. */
export function createServerI18n(bundles = null) {
  let loaded = bundles;
  const translators = new Map();
  function translator(locale) {
    const resolved = normalizeUiLocale(locale) || SOURCE_LOCALE;
    let found = translators.get(resolved);
    if (!found) {
      if (!loaded) loaded = readBundles();
      found = createTranslator(resolved, loaded.get(resolved) || {});
      translators.set(resolved, found);
    }
    return found;
  }
  return {
    translator,
    tServer: (locale, key, english, params) => translator(locale).t(key, english, params),
    tpServer: (locale, key, forms, params) => translator(locale).tp(key, forms, params),
    tError(locale, err) {
      const { code, message } = errorText(err);
      if (!message) return '';
      const key = errorCodeKey(code);
      return key && translator(locale).has(key) ? translator(locale).t(key, message) : message;
    },
  };
}

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * The errors.* key of a relay code, as the client's errorCodeKey (api-client.js)
 * maps it: SESSION_NOT_KEPT → errors.sessionNotKept; '' for no code or one that
 * starts with a digit. One mapping, so a key reaches screens and bots alike.
 */
export function errorCodeKey(code) {
  const words = String(code ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length || !/^[a-z]/.test(words[0])) return '';
  return `errors.${words[0]}${words.slice(1).map((word) => word[0].toUpperCase() + word.slice(1)).join('')}`;
}

// What an error says and its code: a paired relay's own text and code when it
// sent one (RemoteRelayError: remoteError, remoteBody.code), else the error's.
function errorText(err) {
  const remote = text(err?.remoteError);
  if (remote) return { message: remote, code: text(err?.remoteBody?.code) };
  return { message: text(err?.message), code: text(err?.code) };
}

const relayI18n = createServerI18n();

/** The relay's translation of a person text: `english` when the locale has none. */
export function tServer(locale, key, english, params) {
  return relayI18n.tServer(locale, key, english, params);
}

/** tServer for a plural text ({ one, other, … } with params.count). */
export function tpServer(locale, key, forms, params) {
  return relayI18n.tpServer(locale, key, forms, params);
}

/**
 * An error's message as a person reads it: the `errors.<code>` text of the
 * locale when the error has a code with such a key, else its message as it
 * was written (uncoded messages, a paired relay's raw text, English). '' when
 * there is no message.
 */
export function tError(locale, err) {
  return relayI18n.tError(locale, err);
}

// Numbers, money, dates and lists on the cards the relay renders: an English
// card keeps RC3's hand-made output byte for byte; another language gets its
// locale's formats.
const isSourceLocale = (locale) => (normalizeUiLocale(locale) || SOURCE_LOCALE) === SOURCE_LOCALE;

/** Whether a card for `locale` keeps RC3's English formats. */
export const isSourceLocaleServer = isSourceLocale;

/** A calendar date in UTC ("Oct 1"); `options` as toLocaleDateString takes them. */
export function fmtUtcDateServer(locale, date, options = { month: 'short', day: 'numeric' }) {
  const utc = { ...options, timeZone: 'UTC' };
  return isSourceLocale(locale) ? date.toLocaleDateString('en-US', utc) : relayI18n.translator(locale).fmtDate(date, utc);
}

/** A count of 1000 or more, short: "1.2k", "3.4M" in English, the locale's compact form otherwise. */
export function fmtThousandsServer(locale, number) {
  if (isSourceLocale(locale)) return Math.abs(number) < 1_000_000 ? `${(number / 1000).toFixed(1)}k` : `${(number / 1_000_000).toFixed(1)}M`;
  return relayI18n.translator(locale).fmtNumber(number, { notation: 'compact', maximumFractionDigits: 1 });
}

/** A number as en-US's toLocaleString writes it, in the locale's own format otherwise. */
export function fmtNumberServer(locale, number) {
  return isSourceLocale(locale) ? number.toLocaleString('en-US') : relayI18n.translator(locale).fmtNumber(number);
}

// The currency whose narrow sign, in that locale, is the locale's own currency's sign (¥).
const MONEY_CODE_DISPLAY = Object.freeze({ ja: 'CNY', 'zh-CN': 'JPY', 'zh-TW': 'JPY' });

/** An amount of `currency` with `digits` decimals (two by default) in the locale's format; null in English (the caller keeps its own). USD keeps its full sign (US$, $US), other currencies take the narrow one (¥, €), except where that
 * sign is the locale's own other currency: CNY under ja and JPY under zh write the code (CNY 2.00, JPY 300). */
export function fmtMoneyServer(locale, amount, currency, digits = 2) {
  if (isSourceLocale(locale)) return null;
  const own = MONEY_CODE_DISPLAY[normalizeUiLocale(locale)];
  const currencyDisplay = currency === 'USD' ? 'symbol' : (own === currency ? 'code' : 'narrowSymbol');
  return relayI18n.translator(locale).fmtCurrency(amount, currency, { currencyDisplay, minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Items joined with the locale's list separator ("a, b, c"); '' for none. */
export function sepListServer(locale, items) {
  return items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => tServer(locale, 'common.sep.list', '{a}, {b}', { a, b })) : '';
}

/**
 * The locale of a bot's texts: the bot's own Language setting when it has
 * one, else the last active device's locale, else English.
 */
export function resolveBotLocale(bot, { uiLocaleLast = '' } = {}) {
  return normalizeUiLocale(bot?.locale) || normalizeUiLocale(uiLocaleLast) || SOURCE_LOCALE;
}

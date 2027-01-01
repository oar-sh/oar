import test from 'node:test';
import assert from 'node:assert/strict';

import {
  sourceFormats,
  fmtAgo,
  fmtClock,
  fmtElapsed,
  fmtFixed,
  fmtPercentText,
  fmtStamp,
  fmtUsd,
  LOCALE_NAMES,
  PSEUDO_LOCALE,
  SUPPORTED_LOCALES,
  activeLocale,
  catalogFileName,
  createTranslator,
  formatLocale,
  escapeHtml,
  htmlTagsOf,
  matchLocale,
  matchLocaleList,
  parseTemplate,
  placeholderNames,
  pluralCategoriesOf,
  pseudoLocalize,
  resolveLocaleSetting,
  setActiveLocale,
  t,
  tp,
} from './i18n-core.mjs';
import { tEn } from './i18n-test-helper.mjs';

// The library against a tiny fixture catalog, never real translations, so
// translation edits never break these tests.
const FIXTURE = {
  'demo.greeting': 'Hallo {name}',
  'demo.files_one': '{count} Datei',
  'demo.files_other': '{count} Dateien',
  'demo.denied': 'Abgelehnt: <b>{tool}</b>',
};

test('locale matching: exact, Chinese scripts and regions, language only, else nothing', () => {
  const table = [
    ['en', 'en'], ['EN', 'en'], ['en-US', 'en'], ['en-GB', 'en'],
    ['de', 'de'], ['de-DE', 'de'], ['de-AT', 'de'], ['de_CH', 'de'],
    ['es-419', 'es'], ['fr-CA', 'fr'], ['ja-JP', 'ja'],
    ['zh', 'zh-CN'], ['zh-CN', 'zh-CN'], ['zh-cn', 'zh-CN'], ['zh-SG', 'zh-CN'], ['zh-Hans', 'zh-CN'], ['zh-Hans-CN', 'zh-CN'],
    ['zh-TW', 'zh-TW'], ['zh-HK', 'zh-TW'], ['zh-MO', 'zh-TW'], ['zh-Hant', 'zh-TW'], ['zh-Hant-HK', 'zh-TW'], ['zh-Hans-HK', 'zh-CN'],
    ['pt-BR', ''], ['ko', ''], ['', ''], [null, ''], ['en-XA', 'en'],
  ];
  for (const [tag, expected] of table) assert.equal(matchLocale(tag), expected, String(tag));
  assert.equal(matchLocaleList(['pt-BR', 'ko', 'fr-BE', 'de']), 'fr');
  assert.equal(matchLocaleList(['pt-BR']), 'en');
  assert.equal(matchLocaleList([]), 'en');
});

test('the setting: auto follows the browser, a locale wins, the pseudo-locale only by name', () => {
  assert.equal(resolveLocaleSetting('auto', ['ja-JP']), 'ja');
  assert.equal(resolveLocaleSetting('', ['zh-HK', 'en']), 'zh-TW');
  assert.equal(resolveLocaleSetting('de', ['ja']), 'de');
  assert.equal(resolveLocaleSetting('zh-tw', ['ja']), 'zh-TW');
  assert.equal(resolveLocaleSetting('pt', ['es-MX']), 'es');
  assert.equal(resolveLocaleSetting('en-XA', ['de']), PSEUDO_LOCALE);
  assert.equal(resolveLocaleSetting('auto', ['en-XA']), 'en');
});

test('the seven locales, their names in their own language, lowercase bundle names', () => {
  assert.deepEqual(SUPPORTED_LOCALES, ['en', 'de', 'es', 'fr', 'ja', 'zh-CN', 'zh-TW']);
  assert.equal(LOCALE_NAMES.de, 'Deutsch');
  assert.equal(LOCALE_NAMES['zh-TW'], '繁體中文');
  assert.equal(catalogFileName('zh-CN'), 'zh-cn');
});

test('t: the catalog value, else the English argument; English never reads a catalog', () => {
  const de = createTranslator('de', FIXTURE);
  assert.equal(de.t('demo.greeting', 'Hello {name}', { name: 'Ada' }), 'Hallo Ada');
  assert.equal(de.t('demo.missing', 'Only {what} in English', { what: 'this' }), 'Only this in English');
  const en = createTranslator('en', FIXTURE);
  assert.equal(en.t('demo.greeting', 'Hello {name}', { name: 'Ada' }), 'Hello Ada');
  // zh-TW never falls back to zh-CN: a key missing there is English.
  const zhTw = createTranslator('zh-TW', {});
  assert.equal(zhTw.t('demo.greeting', 'Hello {name}', { name: 'Ada' }), 'Hello Ada');
  // An empty translation is no translation.
  assert.equal(createTranslator('fr', { 'demo.x': '' }).t('demo.x', 'Shown'), 'Shown');
  // An unknown locale is English.
  assert.equal(createTranslator('xx', FIXTURE).locale, 'en');
});

test('placeholders: {name}, literal braces, a missing param stays visible, values as text', () => {
  const en = createTranslator('en');
  assert.equal(en.t('demo.a', '{{literal}} and {name}', { name: 'x' }), '{literal} and x');
  assert.equal(en.t('demo.a', 'Missing {name}', {}), 'Missing {name}');
  assert.equal(en.t('demo.a', 'Count {n}', { n: 1234 }), 'Count 1234');
  assert.equal(en.t('demo.a', 'Odd { name } and {1x}', { name: 'x' }), 'Odd { name } and {1x}');
  assert.deepEqual(placeholderNames('{b} {a} {b} {{c}}'), ['a', 'b']);
  assert.deepEqual(parseTemplate('a {x} b'), [{ text: 'a ' }, { name: 'x' }, { text: ' b' }]);
});

test('plurals: every locale picks its category; English forms are the fallback', () => {
  const forms = { one: '{count} file', other: '{count} files' };
  const de = createTranslator('de', FIXTURE);
  assert.equal(de.tp('demo.files', forms, { count: 1 }), '1 Datei');
  assert.equal(de.tp('demo.files', forms, { count: 3 }), '3 Dateien');
  const en = createTranslator('en');
  assert.equal(en.tp('demo.files', forms, { count: 1 }), '1 file');
  assert.equal(en.tp('demo.files', forms, { count: 0 }), '0 files');
  assert.equal(en.tp('demo.files', { zero: 'No files', ...forms }, { count: 0 }), 'No files');
  // A locale whose catalog lacks the key: English by English's own rule.
  const ja = createTranslator('ja', {});
  assert.equal(ja.tp('demo.files', forms, { count: 1 }), '1 file');
  const expected = {
    en: ['one', 'other'],
    de: ['one', 'other'],
    es: ['one', 'many', 'other'],
    fr: ['one', 'many', 'other'],
    ja: ['other'],
    'zh-CN': ['other'],
    'zh-TW': ['other'],
  };
  for (const locale of SUPPORTED_LOCALES) {
    assert.deepEqual(pluralCategoriesOf(locale), expected[locale], locale);
    // English reads no catalog: its forms come from the code.
    if (locale === 'en') continue;
    const catalog = Object.fromEntries(expected[locale].map((category) => [`demo.n_${category}`, `${category}:{count}`]));
    const translator = createTranslator(locale, catalog);
    for (const count of [0, 1, 2, 5, 1000000]) {
      const out = translator.tp('demo.n', { one: 'x', other: 'y' }, { count });
      assert.match(out, new RegExp(`^(${expected[locale].join('|')}):${count}$`), `${locale} ${count}`);
    }
  }
  // fr: 0 and 1 are "one"; a million is "many".
  const fr = createTranslator('fr', { 'demo.n_one': 'un', 'demo.n_many': 'beaucoup', 'demo.n_other': 'autres' });
  assert.equal(fr.tp('demo.n', { one: 'x', other: 'y' }, { count: 0 }), 'un');
  assert.equal(fr.tp('demo.n', { one: 'x', other: 'y' }, { count: 1000000 }), 'beaucoup');
  assert.equal(fr.tp('demo.n', { one: 'x', other: 'y' }, { count: 2 }), 'autres');
});

test('tHtml: params escaped, only <b> <i> <code> <br> kept, everything else escaped', () => {
  const de = createTranslator('de', FIXTURE);
  assert.equal(de.tHtml('demo.denied', 'Denied <b>{tool}</b>', { tool: '<img src=x onerror=1>' }), 'Abgelehnt: <b>&lt;img src=x onerror=1&gt;</b>');
  const evil = createTranslator('de', { 'demo.evil': '<script>x</script><i>ok</i><br/><a href="y">z</a>' });
  assert.equal(evil.tHtml('demo.evil', 'Fine'), '&lt;script&gt;x&lt;/script&gt;<i>ok</i><br>&lt;a href=&quot;y&quot;&gt;z&lt;/a&gt;');
  assert.equal(escapeHtml(`a&b<"'>`), 'a&amp;b&lt;&quot;&#39;&gt;');
  assert.deepEqual(htmlTagsOf('<b>x</b> <BR /> <a>y</a> <code>z</code>'), ['</b>', '</code>', '<b>', '<br>', '<code>']);
});

// Intl puts no-break spaces in some formats; the tests read them as spaces.
const sp = (text) => text.replace(/[  ]/g, ' ');

test('formats follow the locale', () => {
  const date = new Date(Date.UTC(2026, 11, 31, 15, 4, 5));
  const en = createTranslator('en');
  const de = createTranslator('de');
  assert.equal(en.fmtDate(date, { timeZone: 'UTC', dateStyle: 'medium' }), 'Dec 31, 2026');
  assert.equal(de.fmtDate(date, { timeZone: 'UTC', dateStyle: 'medium' }), '31.12.2026');
  assert.equal(en.fmtDate('not a date'), '');
  // A mid-year noon, so the preset (which uses the local time zone) shows 2026 in every zone.
  assert.ok(en.fmtDate(new Date(Date.UTC(2026, 5, 15, 12)), 'long').includes('2026'));
  assert.equal(en.fmtNumber(1234567.5), '1,234,567.5');
  assert.equal(de.fmtNumber(1234567.5), '1.234.567,5');
  assert.equal(en.fmtPercent(0.42), '42%');
  assert.equal(sp(de.fmtPercent(0.42)), '42 %');
  assert.equal(sp(en.fmtBytes(512)), '512 B');
  assert.equal(sp(en.fmtBytes(1536)), '1.5 KB');
  assert.equal(sp(en.fmtBytes(1500, { binary: false })), '1.5 kB');
  assert.equal(sp(en.fmtBytes(10 * 1024 * 1024)), '10.0 MB');
  assert.equal(sp(createTranslator('ja').fmtBytes(512)), '512 B');
  assert.equal(sp(createTranslator('fr').fmtBytes(512)), '512 o');
  assert.equal(sp(en.fmtBytes(5 * 1024 * 1024 * 1024)), '5.0 GB');
  // An English UI never groups thousands, in any browser locale; other UIs do.
  for (const browserLocale of ['en-US', 'de-DE']) {
    const english = createTranslator('en', {}, { browserLocale });
    assert.match(sp(english.fmtBytes(1023.95)), /^1024 /, browserLocale);
    assert.match(sp(english.fmtBytes(1030060)), /^1006 /, browserLocale);
    assert.match(sp(english.fmtBytes(1048575)), /^1024 /, browserLocale);
  }
  assert.equal(sp(de.fmtBytes(1048575)), '1.024 KB');
  assert.equal(en.fmtList(['a', 'b', 'c']), 'a, b, and c');
  assert.equal(de.fmtList(['a', 'b', 'c']), 'a, b und c');
  assert.equal(en.fmtCurrency(3.5), '$3.50');
  assert.equal(sp(de.fmtCurrency(3.5)), '3,50 $');
  const now = date.getTime();
  assert.equal(en.fmtRelative(now - 10_000, { now }), tEn('common.time.justNow'));
  assert.equal(en.fmtRelative(now - 3 * 60_000, { now }), '3 minutes ago');
  assert.equal(en.fmtRelative(now - 86_400_000, { now }), 'yesterday');
  assert.equal(de.fmtRelative(now - 3 * 60_000, { now }), 'vor 3 Minuten');
  assert.equal(en.fmtRelative(now + 2 * 3600_000, { now }), 'in 2 hours');
  assert.equal(en.fmtRelative(now - 400 * 86_400_000, { now }), 'last year');
  assert.equal(createTranslator('de', { 'common.time.justNow': 'gerade eben' }).fmtRelative(now, { now }), 'gerade eben');
});

test('formatLocale: an English UI keeps the browser locale; another UI takes it only for its own language', () => {
  assert.equal(formatLocale('en', 'de-DE'), 'de-DE');
  assert.equal(formatLocale('en', 'en-GB'), 'en-GB');
  assert.equal(formatLocale('en', 'en-US'), 'en-US');
  assert.equal(formatLocale('en-XA', 'de-DE'), 'de-DE');
  assert.equal(formatLocale('en', ''), 'en');
  assert.equal(formatLocale('en', 'not a tag!'), 'en');
  assert.equal(formatLocale('en', 'de_DE'), 'de-DE');
  assert.equal(formatLocale('de', 'de-AT'), 'de-AT');
  assert.equal(formatLocale('de', 'en-US'), 'de');
  assert.equal(formatLocale('ja', 'en-US'), 'ja');
  assert.equal(formatLocale('fr', 'fr-CA'), 'fr-CA');
  assert.equal(formatLocale('zh-TW', 'zh-HK'), 'zh-HK');
  assert.equal(formatLocale('zh-CN', 'zh-TW'), 'zh-CN');
  assert.equal(formatLocale('zh-CN', 'zh-SG'), 'zh-SG');
});

test('dates and numbers follow the browser locale as formatLocale says; words follow the UI', () => {
  const date = new Date(Date.UTC(2026, 0, 31, 15, 4, 5));
  const time = { timeZone: 'UTC', timeStyle: 'short' };
  const enDe = createTranslator('en', {}, { browserLocale: 'de-DE' });
  const enUs = createTranslator('en', {}, { browserLocale: 'en-US' });
  const enGb = createTranslator('en', {}, { browserLocale: 'en-GB' });
  assert.equal(enDe.locale, 'en');
  assert.equal(enDe.formatLocale, 'de-DE');
  assert.equal(enDe.fmtDate(date, time), '15:04');
  assert.equal(sp(enUs.fmtDate(date, time)), '3:04 PM');
  assert.equal(enGb.fmtDate(date, time), '15:04');
  assert.equal(enDe.fmtNumber(1234.5), '1.234,5');
  assert.equal(enUs.fmtNumber(1234.5), '1,234.5');
  // Words stay English with a de-DE browser.
  const now = date.getTime();
  assert.equal(enDe.fmtRelative(now - 3 * 60_000, { now }), '3 minutes ago');
  assert.equal(enDe.fmtList(['a', 'b', 'c']), 'a, b, and c');
  assert.equal(enDe.tp('demo.files', { one: '{count} file', other: '{count} files' }, { count: 1 }), '1 file');

  const month = { timeZone: 'UTC', month: 'long' };
  const deAt = createTranslator('de', {}, { browserLocale: 'de-AT' });
  const deUs = createTranslator('de', {}, { browserLocale: 'en-US' });
  assert.equal(deAt.fmtDate(date, month), 'Jänner');
  assert.equal(deUs.formatLocale, 'de');
  assert.equal(deUs.fmtDate(date, month), 'Januar');
  assert.equal(deUs.fmtDate(date, time), '15:04');
  assert.equal(deUs.fmtRelative(now - 3 * 60_000, { now }), 'vor 3 Minuten');
  assert.equal(createTranslator('ja', {}, { browserLocale: 'en-US' }).formatLocale, 'ja');
  const frCa = createTranslator('fr', {}, { browserLocale: 'fr-CA' });
  assert.equal(frCa.fmtDate(date, { timeZone: 'UTC', dateStyle: 'short' }), '2026-01-31');
  assert.equal(createTranslator('fr').fmtDate(date, { timeZone: 'UTC', dateStyle: 'short' }), '31/01/2026');
  const zhHk = createTranslator('zh-TW', {}, { browserLocale: 'zh-HK' });
  assert.equal(zhHk.locale, 'zh-TW');
  assert.equal(zhHk.formatLocale, 'zh-HK');
  assert.equal(zhHk.fmtRelative(now - 3 * 60_000, { now }), createTranslator('zh-TW').fmtRelative(now - 3 * 60_000, { now }));
  // The relay's translators get no browser locale: the UI locale formats.
  assert.equal(createTranslator('en').formatLocale, 'en');
});

test('the pseudo-locale wraps, lengthens and accents, and keeps placeholders and tags', () => {
  const out = pseudoLocalize('Open {name} <b>now</b>');
  assert.match(out, /^⟦Óþéñ \{name\} <b>ñóŵ<\/b> ~+⟧$/);
  const pseudo = createTranslator(PSEUDO_LOCALE, FIXTURE);
  assert.equal(pseudo.locale, PSEUDO_LOCALE);
  const text = pseudo.t('demo.greeting', 'Hello {name}', { name: 'Ada' });
  assert.ok(text.startsWith('⟦') && text.endsWith('⟧') && text.includes('Ada'), text);
  assert.ok(text.length >= 'Hello Ada'.length * 1.3, text);
  assert.equal(pseudo.t('demo.b', '{{x}}'), '⟦{ẋ} ~⟧');
  assert.match(pseudo.tp('demo.files', { one: '{count} file', other: '{count} files' }, { count: 2 }), /^⟦2 ƒíĺéš ~*⟧$/);
  assert.equal(pseudo.fmtNumber(1234), '1,234');
});

test('the active locale: English by default; setActiveLocale switches t and tp', () => {
  assert.equal(activeLocale(), 'en');
  assert.equal(t('demo.greeting', 'Hello {name}', { name: 'Ada' }), 'Hello Ada');
  try {
    assert.equal(setActiveLocale('de', FIXTURE), 'de');
    assert.equal(t('demo.greeting', 'Hello {name}', { name: 'Ada' }), 'Hallo Ada');
    assert.equal(tp('demo.files', { one: '{count} file', other: '{count} files' }, { count: 2 }), '2 Dateien');
  } finally {
    setActiveLocale('en');
  }
  assert.equal(activeLocale(), 'en');
});

test('sourceFormats keeps English output in an English UI and follows another UI', (t) => {
  t.after(() => setActiveLocale('en'));
  setActiveLocale('en', {}, 'de-DE');
  assert.equal(sourceFormats().fmtNumber(1234.5), '1,234.5');
  assert.equal(sourceFormats().fmtPercent(1.1), '110%');
  setActiveLocale('en', {}, 'ar-EG');
  assert.equal(sourceFormats().fmtNumber(5), '5');
  setActiveLocale('de', {}, 'de-DE');
  assert.equal(sourceFormats().fmtNumber(1234.5), new Intl.NumberFormat('de-DE').format(1234.5));
});

test('the RC3 helpers read the same in an English UI under en-US and de-DE, and follow a German UI', (t) => {
  t.after(() => setActiveLocale('en'));
  const at = new Date(2026, 11, 31, 14, 5).toISOString();
  const now = Date.parse(at);
  const english = () => [
    fmtClock(at), fmtStamp(at), fmtClock(null), fmtElapsed(65_400), fmtElapsed(-5),
    fmtFixed(1.005, 2), fmtFixed(1234.5, 1), fmtUsd(1234.5), fmtUsd(0.005, { digits: 3, sign: 'symbol' }),
    fmtPercentText(42.27, { digits: 1 }), fmtPercentText(1234),
    fmtAgo(null, 'round', { now }), fmtAgo('not a date', 'round', { now }), fmtAgo(new Date(now - 44_000).toISOString(), 'round', { now }),
    fmtAgo(new Date(now - 90 * 60_000), 'round', { now }), fmtAgo(new Date(now - 36 * 3_600_000), 'round', { now }),
    fmtAgo(null, 'floor', { now }), fmtAgo(new Date(now - 59_000), 'floor', { now }), fmtAgo(new Date(now - 47 * 3_600_000), 'floor', { now }),
  ];
  const expected = [
    '14:05', '2026-12-31 14:05', '', '1:05', '0:00',
    '1.00', '1234.5', 'USD 1234.50', '$0.005',
    '42.3%', '1234%',
    'never', 'unknown', 'just now', '2 h ago', '2 d ago', '', 'just now', '47 h ago', // i18n-ignore: RC3 output, pinned byte for byte
  ];
  for (const browser of ['en-US', 'de-DE']) {
    setActiveLocale('en', {}, browser);
    assert.deepEqual(english(), expected, browser);
  }
  const catalog = { 'common.ago.round.min_other': 'vor {count} Min.', 'common.ago.floor.h_other': 'vor {count} Std.' };
  setActiveLocale('de', catalog, 'de-DE');
  const sp = (text) => text.replace(/\s/g, ' ');
  assert.equal(fmtClock(at), '14:05');
  assert.equal(fmtFixed(1234.5, 2), '1234,50');
  assert.equal(sp(fmtUsd(1234.5, { useGrouping: false })), '1234,50 USD');
  assert.equal(sp(fmtPercentText(42.27, { digits: 1 })), '42,3 %');
  assert.equal(fmtAgo(new Date(now - 5 * 60_000).toISOString(), 'round', { now }), 'vor 5 Min.');
  assert.equal(fmtAgo(new Date(now - 3 * 3_600_000).toISOString(), 'floor', { now }), 'vor 3 Std.');
});

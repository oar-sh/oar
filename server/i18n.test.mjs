import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUNDLE_DIR,
  createServerI18n,
  errorCodeKey,
  fmtMoneyServer,
  fmtNumberServer,
  fmtThousandsServer,
  fmtUtcDateServer,
  normalizeUiLocale,
  readBundles,
  resolveBotLocale,
  sepListServer,
  tError,
  tServer,
} from './i18n.mjs';

// The relay's translations over fixture bundles, never real translations.
const BUNDLES = new Map([
  ['de', { 'telegram.welcome': 'Willkommen, {name}', 'telegram.cards_one': '{count} Karte', 'telegram.cards_other': '{count} Karten' }],
  ['ja', {}],
]);

test('tServer: the locale\'s text, else the English; one translator per locale', () => {
  const i18n = createServerI18n(BUNDLES);
  assert.equal(i18n.tServer('de', 'telegram.welcome', 'Welcome, {name}', { name: 'Ada' }), 'Willkommen, Ada');
  assert.equal(i18n.tServer('ja', 'telegram.welcome', 'Welcome, {name}', { name: 'Ada' }), 'Welcome, Ada');
  assert.equal(i18n.tServer('', 'telegram.welcome', 'Welcome, {name}', { name: 'Ada' }), 'Welcome, Ada');
  assert.equal(i18n.tServer('xx', 'telegram.welcome', 'Welcome'), 'Welcome');
  assert.equal(i18n.tpServer('de', 'telegram.cards', { one: '{count} card', other: '{count} cards' }, { count: 2 }), '2 Karten');
  assert.equal(i18n.translator('de'), i18n.translator('DE'));
});

test('tError: a coded error in the locale\'s errors.* text, an uncoded one as it was written', () => {
  const i18n = createServerI18n(new Map([['de', { 'errors.notFound': 'Nicht gefunden.' }]]));
  const coded = Object.assign(new Error('No such ask on this relay.'), { code: 'NOT_FOUND' });
  assert.equal(i18n.tError('de', coded), 'Nicht gefunden.');
  assert.equal(i18n.tError('en', coded), 'No such ask on this relay.', 'English: the message itself');
  assert.equal(i18n.tError('de', Object.assign(new Error('Too long.'), { code: 'invalid' })), 'Too long.', 'a code without a key');
  assert.equal(i18n.tError('de', new Error('Something broke.')), 'Something broke.', 'no code');
  // A paired relay's own text and code win over the client error's.
  const remote = Object.assign(new Error('relay-b: not found (No such ask there.)'), { code: 'REMOTE_RELAY_FAILED', remoteError: 'No such ask there.', remoteBody: { code: 'not-found' } });
  assert.equal(i18n.tError('de', remote), 'Nicht gefunden.');
  assert.equal(i18n.tError('de', { ...remote, remoteBody: null }), 'No such ask there.', 'a raw remote text stays as written');
  assert.equal(i18n.tError('de', null), '');
  assert.equal(i18n.tError('de', { message: '  ' }), '');
  // The relay's own translator: English passes through.
  assert.equal(tError('en', coded), 'No such ask on this relay.');
});

test('errorCodeKey: a relay code\'s errors.* key, as the client maps it', () => {
  assert.equal(errorCodeKey('SESSION_NOT_KEPT'), 'errors.sessionNotKept');
  assert.equal(errorCodeKey('session-proof-required'), 'errors.sessionProofRequired');
  assert.equal(errorCodeKey('codex-plan.browser_not_local'), 'errors.codexPlanBrowserNotLocal');
  assert.equal(errorCodeKey('remote_relay_2'), 'errors.remoteRelay2');
  assert.equal(errorCodeKey('notFound'), 'errors.notfound', 'one word as written');
  for (const none of ['', null, undefined, '42_codes', '__']) assert.equal(errorCodeKey(none), '', String(none));
});

test('the bot\'s locale: its own setting, else the last active device, else English', () => {
  assert.equal(resolveBotLocale({ locale: 'fr' }, { uiLocaleLast: 'de' }), 'fr');
  assert.equal(resolveBotLocale({ locale: '' }, { uiLocaleLast: 'zh-tw' }), 'zh-TW');
  assert.equal(resolveBotLocale({}, { uiLocaleLast: 'nonsense' }), 'en');
  assert.equal(resolveBotLocale(null), 'en');
  assert.equal(normalizeUiLocale('ZH-cn'), 'zh-CN');
  assert.equal(normalizeUiLocale('en-XA'), '');
});

test('the packaged bundles: six, readable, objects; a missing one is empty', () => {
  const bundles = readBundles();
  assert.deepEqual([...bundles.keys()], ['de', 'es', 'fr', 'ja', 'zh-CN', 'zh-TW']);
  for (const catalog of bundles.values()) assert.equal(typeof catalog, 'object');
  const reads = [];
  const fromNowhere = readBundles(BUNDLE_DIR, { readFile: (file) => { reads.push(file); throw new Error('ENOENT'); } });
  assert.equal(reads.length, 6);
  assert.deepEqual([...fromNowhere.values()], [{}, {}, {}, {}, {}, {}]);
  // The relay's own translator reads the packaged bundles; English is the fallback.
  assert.equal(tServer('de', 'telegram.none', 'Plain English'), 'Plain English');
});

test('card formats: English as RC3 wrote them, another language in its own locale', () => {
  const day = new Date('2026-10-01T00:00:00.000Z');
  assert.equal(fmtUtcDateServer('en', day), 'Oct 1');
  assert.equal(fmtUtcDateServer('en', day, { month: 'short', day: 'numeric', year: 'numeric' }), 'Oct 1, 2026');
  assert.equal(fmtUtcDateServer('de', day), '1. Okt.');
  assert.equal(fmtThousandsServer('en', 1234), '1.2k');
  assert.equal(fmtThousandsServer('en', -5000), '-5.0k');
  assert.equal(fmtThousandsServer('en', 3_400_000), '3.4M');
  assert.equal(fmtThousandsServer('de', 3_400_000), '3,4\u00a0Mio.');
  assert.equal(fmtThousandsServer('ja', 12_345), '1.2万');
  assert.equal(fmtNumberServer('en', 1234567.5), '1,234,567.5');
  assert.equal(fmtNumberServer('de', 1234567.5), '1.234.567,5');
  assert.equal(fmtMoneyServer('en', 12.5, 'USD'), null);
  assert.equal(fmtMoneyServer('de', 12.5, 'EUR'), '12,50\u00a0€');
  assert.equal(fmtMoneyServer('es', 0.0042, 'USD', 4), '0,0042\u00a0US$');
  assert.equal(fmtMoneyServer('fr', 12.5, 'USD'), '12,50\u00a0$US');
  assert.equal(fmtMoneyServer('ja', 2, 'CNY'), 'CNY\u00a02.00');
  assert.equal(fmtMoneyServer('zh-CN', 300, 'JPY', 0), 'JPY\u00a0300');
  assert.equal(fmtMoneyServer('zh-TW', 300, 'JPY', 0), 'JPY\u00a0300');
  assert.equal(fmtMoneyServer('zh-CN', 2, 'CNY'), '¥2.00');
  assert.equal(fmtMoneyServer('ja', 300, 'JPY', 0), '￥300');
  assert.equal(sepListServer('en', ['a', 'b', 'c']), 'a, b, c');
  assert.equal(sepListServer('en', []), '');
});

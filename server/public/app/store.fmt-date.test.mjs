import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// fmtDate (the time of a message, a row, a card) must give the text that
// toLocaleTimeString / toLocaleDateString gave it, in every locale and time
// zone: the reference below is fmtDate as it was before it kept its
// formatters. No literal strings: ICU versions differ in their spaces.
//
// store.js touches window/document at import time — the same browser-global
// stub the other store-importing suites install.
const STUBS = `
globalThis.window = { location: { pathname: '/' }, innerHeight: 0, addEventListener() {} };
globalThis.document = { documentElement: { clientHeight: 0 }, addEventListener() {}, getElementById() { return null; } };
globalThis.sessionStorage = { getItem() { return ''; }, setItem() {} };
globalThis.localStorage = { getItem() { return null; }, setItem() {}, removeItem() {} };
`;
new Function(STUBS)(); // the same stubs here as in the child processes below

const store = await import('./store.js');
const core = await import('./i18n-core.mjs');

// An English page formats in the browser's own locale (loadLocale hands it
// to setActiveLocale). Here the browser locale is the runtime's, which is
// what toLocaleTimeString([]) in the reference uses, under any LANG.
const RUNTIME_LOCALE = new Intl.DateTimeFormat().resolvedOptions().locale;
const BROWSER_AS_RUNTIME = `core.setActiveLocale('en', {}, new Intl.DateTimeFormat().resolvedOptions().locale);`;
core.setActiveLocale('en', {}, RUNTIME_LOCALE);

function reference(iso) {
  if (!iso) return '';
  const timestampMs = store.parseTimestampMs(iso);
  if (!timestampMs) return '';
  const d = new Date(timestampMs);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

// Today and other days, midnight and noon, the formats the relay stores
// (ISO with Z or an offset, SQLite's "YYYY-MM-DD HH:MM:SS"), and what gives ''.
function samples() {
  const now = Date.now();
  const hour = 3_600_000;
  const local = new Date();
  const midnight = new Date(local.getFullYear(), local.getMonth(), local.getDate()).getTime();
  const at = [now, now - hour, now - 23 * hour, now - 25 * hour, now - 40 * 24 * hour, now - 400 * 24 * hour,
    midnight, midnight - 1, midnight + 12 * hour, Date.UTC(2031, 3, 1, 9, 5), Date.UTC(2031, 11, 31, 23, 59, 59), Date.UTC(2000, 0, 1, 0, 0)];
  return [
    ...at.map((ms) => new Date(ms).toISOString()),
    '2031-04-01T09:05:00+05:30', '2031-04-01 09:05:00', '2031-04-01 09:05:00.123',
    '', null, undefined, 'not a date', '0',
  ];
}

const mismatches = (fmt) => samples().map((iso) => [iso, fmt(iso), reference(iso)]).filter(([, got, want]) => got !== want);

test('fmtDate gives the text of toLocaleTimeString/toLocaleDateString for every sample, here and on a second call', () => {
  assert.deepEqual(mismatches(store.fmtDate), []);
  assert.deepEqual(mismatches(store.fmtDate), [], 'the same on the second pass');
  assert.equal(store.fmtDate(''), '');
  assert.equal(store.fmtDate('not a date'), '');
});

// Counts the Intl.DateTimeFormat fmtDate builds while `run` runs.
function formattersBuilt(run) {
  const Native = Intl.DateTimeFormat;
  let built = 0;
  Intl.DateTimeFormat = function DateTimeFormat(...args) {
    built += 1;
    return new Native(...args);
  };
  try {
    run();
  } finally {
    Intl.DateTimeFormat = Native;
  }
  return built;
}

const OTHER_DAY = '2031-04-01T09:05:00Z';

test('fmtDate keeps its formatters: many calls build at most the two it needs', () => {
  store.fmtDate(OTHER_DAY);
  assert.equal(formattersBuilt(() => { for (let i = 0; i < 200; i += 1) store.fmtDate(OTHER_DAY); }), 0);
  assert.deepEqual(mismatches(store.fmtDate), []);
});

test('a change of the time zone builds them again: the text is the new zone\'s', (t) => {
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  process.env.TZ = 'UTC';
  const inUtc = store.fmtDate(OTHER_DAY);
  assert.equal(inUtc, reference(OTHER_DAY));
  process.env.TZ = 'Asia/Kolkata';
  const inKolkata = store.fmtDate(OTHER_DAY);
  assert.equal(inKolkata, reference(OTHER_DAY));
  assert.notEqual(inKolkata, inUtc, 'the two zones give two times');
  assert.deepEqual(mismatches(store.fmtDate), []);
});

test('a change of the browser locale builds them again', (t) => {
  t.after(() => core.setActiveLocale('en', {}, RUNTIME_LOCALE));
  // A browser locale this process has not formatted in yet, whatever LANG is.
  const other = RUNTIME_LOCALE.startsWith('de') ? 'fr-FR' : 'de-DE';
  store.fmtDate(OTHER_DAY);
  assert.equal(formattersBuilt(() => store.fmtDate(OTHER_DAY)), 0, 'the same locale: kept');
  core.setActiveLocale('en', {}, other);
  assert.equal(formattersBuilt(() => store.fmtDate(OTHER_DAY)), 2, 'another locale: both built again');
  assert.equal(formattersBuilt(() => store.fmtDate(OTHER_DAY)), 0, 'and kept again');
  core.setActiveLocale('en', {}, RUNTIME_LOCALE);
  assert.deepEqual(mismatches(store.fmtDate), []);
});

// Each locale and time zone in a process of its own (the default locale is
// read at start; LANG sets it where ICU reads it).
const ENVIRONMENTS = [
  { LANG: 'en_US.UTF-8', TZ: 'UTC' },
  { LANG: 'de_DE.UTF-8', TZ: 'Europe/Berlin' },
  { LANG: 'ja_JP.UTF-8', TZ: 'Asia/Tokyo' },
  { LANG: 'en_GB.UTF-8', TZ: 'America/New_York' },
  { LANG: 'fr_FR.UTF-8', TZ: 'Asia/Kolkata' },
];

test('fmtDate gives the same text as before in other locales and time zones', () => {
  const storeUrl = new URL('./store.js', import.meta.url).href;
  const coreUrl = new URL('./i18n-core.mjs', import.meta.url).href;
  const child = `${STUBS}
const store = await import(${JSON.stringify(storeUrl)});
const core = await import(${JSON.stringify(coreUrl)});
${BROWSER_AS_RUNTIME}
${reference.toString()}
${samples.toString()}
const rows = samples().map((iso) => [iso, store.fmtDate(iso), reference(iso)]);
console.log(JSON.stringify({ locale: new Intl.DateTimeFormat().resolvedOptions().locale, wrong: rows.filter(([, got, want]) => got !== want), shown: rows.length }));`;
  for (const env of ENVIRONMENTS) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', child], {
      env: { ...process.env, ...env, LC_ALL: env.LANG },
      encoding: 'utf8',
    });
    const result = JSON.parse(out.trim().split('\n').at(-1));
    assert.deepEqual(result.wrong, [], `${env.LANG} ${env.TZ} (${result.locale})`);
    assert.equal(result.shown, samples().length);
  }
});

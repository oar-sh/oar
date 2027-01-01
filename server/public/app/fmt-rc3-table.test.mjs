// RC3's English formats, call site by call site (FMT-RC3-TABLE). RC3 had no
// single English format: some sites wrote their own ("14:05", "$1.20",
// "5 min ago", Jan…Dec, en-US grouping), others left it to Intl's defaults
// (toLocaleString() and toLocale*(undefined), which follow the browser's
// locale). An English UI keeps each site's own RC3 output, so every row runs
// with an English UI in an en-US and in a de-DE browser:
//   - `rc3`: RC3's fixed output, byte for byte, in both browsers;
//   - `rc3Intl(tag)`: RC3 followed the browser's locale there, so the row
//     asserts what Intl writes for the browser locale `tag`.
// Fixed instants and TZ=UTC. A row whose function a lane adds (`needs`) is
// skipped until that lane lands; once its area is converted it must run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

process.env.TZ = 'UTC';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.Event = dom.window.Event;

const { SOURCE_LOCALE, setActiveLocale } = await import('./i18n-core.mjs');
const { AREAS } = await import('./i18n/areas.mjs');

const BROWSERS = ['en-US', 'de-DE'];
const NOW = Date.UTC(2026, 11, 16, 14, 5, 0); // 2026-12-16 14:05 UTC
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();

// Intl as it is, before the browser stand-in below changes its defaults.
const RealDateTimeFormat = Intl.DateTimeFormat;
const intlDate = (tag, value, options) => new RealDateTimeFormat(tag, options).format(new Date(value));
// What toLocaleString() writes without options.
const TO_LOCALE_STRING = Object.freeze({ year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });

/**
 * Runs `fn` as a page in a browser whose locale is `tag`: Intl and the
 * toLocale* methods default to `tag` (as a browser's do), and the English UI
 * formats in that locale, as loadLocale() sets it.
 */
function inBrowser(tag, fn) {
  const pick = (locales) => (locales === undefined || (Array.isArray(locales) && locales.length === 0) ? tag : locales);
  const saved = [];
  const swap = (owner, name, value) => { saved.push([owner, name, owner[name]]); owner[name] = value; };
  for (const kind of ['DateTimeFormat', 'NumberFormat', 'RelativeTimeFormat', 'ListFormat', 'PluralRules', 'Collator']) {
    const Real = Intl[kind];
    const Stand = function (locales, options) { return new Real(pick(locales), options); };
    Stand.prototype = Real.prototype;
    Stand.supportedLocalesOf = Real.supportedLocalesOf.bind(Real);
    swap(Intl, kind, Stand);
  }
  for (const name of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
    const real = Date.prototype[name];
    swap(Date.prototype, name, function (locales, options) { return real.call(this, pick(locales), options); });
  }
  const realNumber = Number.prototype.toLocaleString;
  swap(Number.prototype, 'toLocaleString', function (locales, options) { return realNumber.call(this, pick(locales), options); });
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { language: tag, languages: [tag] }, configurable: true, writable: true });
  setActiveLocale(SOURCE_LOCALE, {}, tag);
  try {
    return fn();
  } finally {
    for (const [owner, name, value] of saved.reverse()) owner[name] = value;
    if (navigator) Object.defineProperty(globalThis, 'navigator', navigator);
    else delete globalThis.navigator;
    setActiveLocale(SOURCE_LOCALE);
  }
}

// A DeepSeek schedule over 2026-12-16 (UTC): peak 01:30–09:30 and 17:00–20:00.
const PEAK = Object.freeze({
  schedule: {
    from: '2026-12-15T00:00:00.000Z',
    to: '2026-12-18T00:00:00.000Z',
    peakAtStart: false,
    switches: ['2026-12-16T01:30:00.000Z', '2026-12-16T09:30:00.000Z', '2026-12-16T17:00:00.000Z', '2026-12-16T20:00:00.000Z'],
  },
});

// [file, call site, area, rows]; a row: { input, run(mod), rc3 | rc3Intl(tag), needs? }.
const SITES = [
  ['preview-cards.mjs', 'formatPreviewAge', 'commands', [
    { input: '20 s', run: (m) => m.formatPreviewAge(NOW - 20_000, NOW), rc3: 'just now' }, // i18n-ignore: RC3 output
    { input: '1 min', run: (m) => m.formatPreviewAge(NOW - MIN, NOW), rc3: '1 min ago' },
    { input: '5 min', run: (m) => m.formatPreviewAge(NOW - 5 * MIN, NOW), rc3: '5 min ago' },
    { input: '2 h', run: (m) => m.formatPreviewAge(NOW - 2 * HOUR, NOW), rc3: '2 h ago' },
    { input: '1500 d', run: (m) => m.formatPreviewAge(NOW - 1500 * DAY, NOW), rc3: '1500 d ago' },
  ]],
  ['inbox-view.mjs', 'formatInboxAge', 'inbox', [
    { input: '20 s', run: (m) => m.formatInboxAge(iso(NOW - 20_000), NOW), rc3: 'just now' }, // i18n-ignore: RC3 output
    { input: '5 min', run: (m) => m.formatInboxAge(iso(NOW - 5 * MIN), NOW), rc3: '5 min' },
    { input: '47 h', run: (m) => m.formatInboxAge(iso(NOW - 47 * HOUR), NOW), rc3: '47 h' },
    { input: '1500 d', run: (m) => m.formatInboxAge(iso(NOW - 1500 * DAY), NOW), rc3: '1500 d' },
  ]],
  // RC3 wrote `${age} ago` beside formatInboxAge, and "just now" alone.
  ['project-page-view.mjs', 'agoText', 'project', [
    { needs: 'agoText', input: '20 s', run: (m) => m.agoText(iso(NOW - 20_000), NOW), rc3: 'just now' }, // i18n-ignore: RC3 output
    { needs: 'agoText', input: '5 min', run: (m) => m.agoText(iso(NOW - 5 * MIN), NOW), rc3: '5 min ago' },
    { needs: 'agoText', input: '3 d', run: (m) => m.agoText(iso(NOW - 3 * DAY), NOW), rc3: '3 d ago' },
  ]],
  ['inbox-view.mjs', 'ruleEditCount (en-US grouping)', 'inbox', [
    { input: '950', run: (m) => m.ruleEditCount(950), rc3: { text: '950 / 1,000 characters', band: 'near', live: '50 characters left of 1,000.' } },
    { input: '1000', run: (m) => m.ruleEditCount(1000), rc3: { text: '1,000 / 1,000 characters', band: 'at', live: 'The limit is 1,000 characters.' } },
  ]],
  ['project-settings-view.mjs', 'rulesCount (en-US grouping)', 'projects', [
    { input: '1500', run: (m) => m.rulesCount(1500), rc3: { text: '1,500 / 4,000 characters', band: 'under', live: '' } },
    { input: '3700', run: (m) => m.rulesCount(3700), rc3: { text: '3,700 / 4,000 characters', band: 'near', live: '300 characters left of 4,000.' } },
  ]],
  ['conversation-window-retention.mjs', 'formatWindowRetention (en-US grouping)', 'transcript', [
    { input: '1000', run: (m) => m.formatWindowRetention(1000), rc3: '1,000 messages' },
    { input: '300', run: (m) => m.formatWindowRetention(300), rc3: '300 messages' },
  ]],
  ['project-usage-modal.mjs', 'usageCostText ($ and toFixed(2))', 'projects', [
    { input: '1.2', run: (m) => m.usageCostText({ costUsd: 1.2 }), rc3: '$1.20' },
    { input: '0.004', run: (m) => m.usageCostText({ costUsd: 0.004 }), rc3: 'under $0.01' },
    { input: '1234.5 + 3.4 estimate', run: (m) => m.usageCostText({ costUsd: 1234.5, estimateUsd: 3.4 }), rc3: '$1234.50 + $3.40 estimate' },
  ]],
  ['project-usage-modal.mjs', 'usageTimeText (HH:MM, MONTHS)', 'projects', [
    { input: 'today', run: (m) => m.usageTimeText('2026-12-16T09:07:00.000Z', NOW), rc3: '09:07' },
    { input: '3 Dec', run: (m) => m.usageTimeText('2026-12-03T10:42:00.000Z', NOW), rc3: '3 Dec, 10:42' },
  ]],
  ['inbox-paired.mjs', 'heldSinceText (HH:MM, YYYY-MM-DD)', 'inbox', [
    { input: 'today', run: (m) => m.heldSinceText('2026-12-16T09:07:00.000Z', NOW), rc3: '09:07' },
    { input: '3 Dec', run: (m) => m.heldSinceText('2026-12-03T10:42:00.000Z', NOW), rc3: '2026-12-03 10:42' },
  ]],
  ['model-refresh-ui.mjs', 'formatModelRefreshLastChecked', 'newChat', [
    { input: 'ok 5 min', run: (m) => m.formatModelRefreshLastChecked({ at: iso(NOW - 5 * MIN), ok: true }, NOW), rc3: 'Last checked 5 min ago' }, // i18n-ignore: RC3 output
    { input: 'failed 2 h', run: (m) => m.formatModelRefreshLastChecked({ at: iso(NOW - 2 * HOUR), ok: false, error: 'timeout' }, NOW), rc3: 'Last check failed 2 h ago: timeout' }, // i18n-ignore: RC3 output
  ]],
  ['model-refresh-ui.mjs', 'formatModelRefreshIntervalLabel', 'newChat', [
    { input: '6', run: (m) => m.formatModelRefreshIntervalLabel(6), rc3: 'Every 6 h' }, // i18n-ignore: RC3 output
    { input: '168', run: (m) => m.formatModelRefreshIntervalLabel(168), rc3: 'Every 7 days' }, // i18n-ignore: RC3 output
  ]],
  ['deepseek-peak-bar.mjs', 'formatPeakWait', 'providers', [
    { input: '135 min', run: (m) => m.formatPeakWait(135 * MIN), rc3: '2h 15m' },
    { input: '2 d 15 h', run: (m) => m.formatPeakWait(2 * DAY + 15 * HOUR), rc3: '2d 15h' },
  ]],
  ['deepseek-peak-bar.mjs', 'deepseekPeakBarModel (en-GB clock)', 'providers', [
    {
      input: 'peak at 03:00',
      run: (m) => {
        const model = m.deepseekPeakBarModel(PEAK, { now: new Date('2026-12-16T03:00:00.000Z'), timeZone: 'UTC' });
        return { subtitle: model.subtitle, windowsText: model.windowsText, altText: model.altText };
      },
      rc3: {
        subtitle: '6h 30m until off-peak', // i18n-ignore: RC3 output
        windowsText: '01:30–09:30 and 17:00–20:00',
        altText: 'Peak prices now, 6h 30m until off-peak. Peak hours today in your time zone: 01:30–09:30 and 17:00–20:00.', // i18n-ignore: RC3 output
      },
    },
  ]],
  ['projects-view.mjs', 'formatPausedUntil (toLocaleString(undefined, …))', 'projects', [
    { input: '2026-12-20 09:30', run: (m) => m.formatPausedUntil('2026-12-20T09:30:00.000Z'), rc3Intl: (tag) => intlDate(tag, '2026-12-20T09:30:00.000Z', { dateStyle: 'medium', timeStyle: 'short' }) },
  ]],
  ['answer-there.js', 'buildAnswerThereCard head (toLocaleString())', 'inbox', [
    {
      input: '2026-12-16 09:07:05',
      run: (m) => m.buildAnswerThereCard(document, { createdAt: '2026-12-16T09:07:05.000Z', prompt: 'Ship it?' }).querySelector('.relay-question-head').textContent,
      rc3Intl: (tag) => `Question · ${intlDate(tag, '2026-12-16T09:07:05.000Z', TO_LOCALE_STRING)}`,
    },
  ]],
  ['about-view.mjs', 'formatCount (en-US grouping)', 'general', [
    { input: '1234567', run: (m) => m.formatCount(1234567), rc3: '1,234,567' },
  ]],
  ['about-view.mjs', 'formatAmount (toFixed, en-US grouping)', 'general', [
    { input: '1234', run: (m) => m.formatAmount(1234), rc3: '1,234' },
    { input: '2.5', run: (m) => m.formatAmount(2.5), rc3: '2.50' },
    { input: '12345', run: (m) => m.formatAmount(12345), rc3: '12.3 k' },
    { input: '3456789', run: (m) => m.formatAmount(3456789), rc3: '3.46 M' },
    { input: '1.2e9', run: (m) => m.formatAmount(1.2e9), rc3: '1.20 B' },
  ]],
  ['about-view.mjs', 'formatUsd (USD and toFixed(2))', 'general', [
    { input: '1.2', run: (m) => m.formatUsd(1.2), rc3: 'USD 1.20' },
    { input: '1234.5', run: (m) => m.formatUsd(1234.5), rc3: 'USD 1234.50' },
  ]],
  ['about-view.mjs', 'formatBytes (B, KB, MB)', 'general', [
    { input: '512', run: (m) => m.formatBytes(512), rc3: '512 B' },
    { input: '1536', run: (m) => m.formatBytes(1536), rc3: '1.5 KB' },
    { input: '5 MiB', run: (m) => m.formatBytes(5 * 1024 * 1024), rc3: '5.0 MB' },
    { input: '200 MiB', run: (m) => m.formatBytes(200 * 1024 * 1024), rc3: '200 MB' },
  ]],
  ['about-view.mjs', 'formatUptime', 'general', [
    { input: '90061 s', run: (m) => m.formatUptime(90061), rc3: '1 d 1 h' },
    { input: '3700 s', run: (m) => m.formatUptime(3700), rc3: '1 h 1 min' },
    { input: '125 s', run: (m) => m.formatUptime(125), rc3: '2 min' },
    { input: '42 s', run: (m) => m.formatUptime(42), rc3: '42 s' },
  ]],
  ['about-view.mjs', 'aboutDayLabel (en-US, UTC)', 'general', [
    { input: '2026-12-03', run: (m) => m.aboutDayLabel('2026-12-03'), rc3: 'Dec\u00a03,\u00a02026' },
  ]],
  // toLocaleTimeString([], …): the browser's locale.
  ['browser-link-settings.js', 'describePairingExpiry', 'general', [
    { input: '8.5 min', run: (m) => m.describePairingExpiry(iso(NOW + 510_000), NOW), rc3Intl: (tag) => `Works once, until ${intlDate(tag, NOW + 510_000, { hour: '2-digit', minute: '2-digit' })} (9 min left).` },
    { input: '30 s', run: (m) => m.describePairingExpiry(iso(NOW + 30_000), NOW), rc3Intl: (tag) => `Works once, until ${intlDate(tag, NOW + 30_000, { hour: '2-digit', minute: '2-digit' })} (30 s left).` },
  ]],
  ['composer-paste.mjs', 'overCapNoticeText', 'composer', [
    { input: '3 of 6', run: (m) => m.overCapNoticeText(3, 6), rc3: 'Only 6 attachments allowed — 3 files were dropped.' }, // i18n-ignore: RC3 output
    { input: '1 of 6', run: (m) => m.overCapNoticeText(1, 6), rc3: 'Only 6 attachments allowed — 1 file was dropped.' }, // i18n-ignore: RC3 output
  ]],
  ['context-usage-view.mjs', 'formatCompactTokens', 'media', [
    { input: '950', run: (m) => m.formatCompactTokens(950), rc3: '950' },
    { input: '12345', run: (m) => m.formatCompactTokens(12345), rc3: '12.3k' },
    { input: '2500000', run: (m) => m.formatCompactTokens(2_500_000), rc3: '2.5M' },
  ]],
  ['context-usage-view.mjs', 'formatUsagePercent (toFixed)', 'media', [
    { input: '42.27', run: (m) => m.formatUsagePercent(42.27), rc3: '42.3%' },
    { input: '7.6, 0 digits', run: (m) => m.formatUsagePercent(7.6, { digits: 0 }), rc3: '8%' },
  ]],
  // RC3 wrote `${percent}%` in syncFontScaleSelect.
  ['font-scaling.js', 'fontScaleLabel', 'general', [
    { needs: 'fontScaleLabel', input: '110', run: (m) => m.fontScaleLabel(110), rc3: '110%' },
  ]],
  ['media-gallery-model.mjs', 'formatMediaSize (B, KB, MB)', 'media', [
    { input: '512', run: (m) => m.formatMediaSize(512), rc3: '512 B' },
    { input: '2048', run: (m) => m.formatMediaSize(2048), rc3: '2.0 KB' },
    { input: '20480', run: (m) => m.formatMediaSize(20480), rc3: '20 KB' },
    { input: '5 MiB', run: (m) => m.formatMediaSize(5 * 1024 * 1024), rc3: '5.0 MB' },
  ]],
  // toLocaleString(undefined, …) and toLocaleDateString(undefined, …): the browser's locale.
  ['media-gallery-model.mjs', 'formatMediaDate', 'media', [
    { input: '2026-12-03 10:42', run: (m) => m.formatMediaDate('2026-12-03T10:42:00.000Z'), rc3Intl: (tag) => intlDate(tag, '2026-12-03T10:42:00.000Z', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) },
  ]],
  ['media-gallery-model.mjs', 'groupByMonth label', 'media', [
    { input: '2026-12-03', run: (m) => m.groupByMonth([{ timestamp: '2026-12-03T10:42:00.000Z' }], { timeZone: 'UTC' })[0].label, rc3Intl: (tag) => intlDate(tag, '2026-12-03T10:42:00.000Z', { year: 'numeric', month: 'long', timeZone: 'UTC' }) },
  ]],
  ['openai-image-spend.mjs', 'formatOpenAIImageUsd (USD and toFixed)', 'images', [
    { input: '1.2', run: (m) => m.formatOpenAIImageUsd(1.2), rc3: 'USD 1.20' },
    { input: '0.004', run: (m) => m.formatOpenAIImageUsd(0.004), rc3: 'USD 0.004' },
    { input: '1234.5', run: (m) => m.formatOpenAIImageUsd(1234.5), rc3: 'USD 1234.50' },
  ]],
  // RC3 wrote formatOpenAIImageUsd's text where formatImageMoney is used now.
  ['openai-image-spend.mjs', 'formatImageMoney', 'images', [
    { needs: 'formatImageMoney', input: '1.2', run: (m) => m.formatImageMoney(1.2), rc3: 'USD 1.20' },
    { needs: 'formatImageMoney', input: '0.004', run: (m) => m.formatImageMoney(0.004), rc3: 'USD 0.004' },
    { needs: 'formatImageMoney', input: '1234.5', run: (m) => m.formatImageMoney(1234.5), rc3: 'USD 1234.50' },
  ]],
  // toLocaleString(): the browser's locale.
  ['security-settings.js', 'formatSecurityTimestamp', 'security', [
    { input: '2026-12-03 10:42:05', run: (m) => m.formatSecurityTimestamp('2026-12-03T10:42:05.000Z'), rc3Intl: (tag) => intlDate(tag, '2026-12-03T10:42:05.000Z', TO_LOCALE_STRING) },
  ]],
  ['security-settings.js', 'describeSigninExpiry', 'security', [
    { input: '8.5 min', run: (m) => m.describeSigninExpiry(iso(NOW + 510_000), NOW), rc3Intl: (tag) => `Works once, until ${intlDate(tag, NOW + 510_000, { hour: '2-digit', minute: '2-digit' })} (9 min left).` },
  ]],
  ['security-settings.js', 'describeBrowserSession meta', 'security', [
    {
      input: 'signed in 3 Dec, seen 5 min ago',
      run: (m) => m.describeBrowserSession({ createdAt: '2026-12-03T10:42:05.000Z', lastSeenAt: iso(NOW - 5 * MIN), lastIp: '203.0.113.7', label: 'Firefox' }, NOW).meta,
      rc3Intl: (tag) => `Signed in ${intlDate(tag, '2026-12-03T10:42:05.000Z', TO_LOCALE_STRING)} · last seen 5 min ago · from 203.0.113.7`,
    },
  ]],
  ['secrets-settings.js', 'describeSecret', 'security', [
    { input: 'set 2 h, changed 5 min', run: (m) => m.describeSecret({ createdAt: iso(NOW - 2 * HOUR), updatedAt: iso(NOW - 5 * MIN) }, NOW), rc3: 'set 2 h ago · changed 5 min ago · not used yet' },
  ]],
  // toLocaleString(locale, …) without a locale: the browser's.
  ['share-format.mjs', 'describeShareOpen', 'security', [
    {
      input: '2026-12-03 10:42',
      run: (m) => m.describeShareOpen({ openedAt: '2026-12-03T10:42:00.000Z', country: 'DE', ip: '203.0.113.7', viewer: '1a2b3c4d' }),
      rc3Intl: (tag) => `${intlDate(tag, '2026-12-03T10:42:00.000Z', { dateStyle: 'medium', timeStyle: 'short' })} · DE · 203.0.113.7 · viewer 1a2b3c4d`,
    },
  ]],
  ['subagent-timeline-view.mjs', 'formatByteSize', 'tasks', [
    { input: '512', run: (m) => m.formatByteSize(512), rc3: '512 chars' },
    { input: '2048', run: (m) => m.formatByteSize(2048), rc3: '2.0 KB' },
    { input: '20480', run: (m) => m.formatByteSize(20480), rc3: '20 KB' },
    { input: '3 MiB', run: (m) => m.formatByteSize(3 * 1024 * 1024), rc3: '3.0 MB' },
  ]],
  ['task-row-format.mjs', 'formatTaskTokens', 'tasks', [
    { input: '950', run: (m) => m.formatTaskTokens(950), rc3: '950 tok' },
    { input: '12345', run: (m) => m.formatTaskTokens(12345), rc3: '12.3k tok' },
    { input: '456789', run: (m) => m.formatTaskTokens(456789), rc3: '457k tok' },
    { input: '2500000', run: (m) => m.formatTaskTokens(2_500_000), rc3: '2.5M tok' },
  ]],
  // toLocaleDateString([], …) for other days: the browser's locale.
  ['transcript-separators.mjs', 'formatDayLabel', 'tasks', [
    { input: 'today', run: (m) => m.formatDayLabel(NOW - HOUR, NOW), rc3: 'Today' },
    { input: 'yesterday', run: (m) => m.formatDayLabel(NOW - DAY, NOW), rc3: 'Yesterday' },
    { input: '3 Dec', run: (m) => m.formatDayLabel('2026-12-03T10:00:00.000Z', NOW), rc3Intl: (tag) => intlDate(tag, '2026-12-03T10:00:00.000Z', { weekday: 'short', day: 'numeric', month: 'short' }) },
    { input: '1 Jun 2025', run: (m) => m.formatDayLabel('2025-06-01T10:00:00.000Z', NOW), rc3Intl: (tag) => intlDate(tag, '2025-06-01T10:00:00.000Z', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) },
  ]],
  // Intl.DateTimeFormat([], …): the browser's locale; another day than today.
  ['store.js', 'fmtDate', 'core', [
    {
      input: '2025-06-01 10:42',
      run: (m) => m.fmtDate('2025-06-01T10:42:00.000Z'),
      rc3Intl: (tag) => `${intlDate(tag, '2025-06-01T10:42:00.000Z', { month: 'short', day: 'numeric' })} ${intlDate(tag, '2025-06-01T10:42:00.000Z', { hour: '2-digit', minute: '2-digit' })}`,
    },
  ]],
];

// JSON, with every character outside printable ASCII as \uXXXX (a no-break space shows).
const shown = (value) => JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const modules = new Map();
for (const file of new Set(SITES.map(([file]) => file))) modules.set(file, await import(`./${file}`));
const converted = new Set(AREAS.filter((area) => area.status === 'converted').map((area) => area.key));

for (const [file, site, area, rows] of SITES) {
  for (const row of rows) {
    const mod = modules.get(file);
    const missing = row.needs && typeof mod[row.needs] !== 'function';
    const skip = missing && !converted.has(area) ? `${file} has no ${row.needs} before area ${area} lands` : false;
    // A known drift, sent to the lane that owns the site: reported, not failed, until its fix lands.
    const todo = row.drift ? `drifts from RC3, fix with ${row.drift}` : false;
    test(`${file} ${site}, ${row.input}: RC3's English output in an en-US and a de-DE browser`, { skip, todo }, () => {
      assert.ok(!missing, `${file} lost ${row.needs}, which its converted area ${area} must keep`);
      const drift = [];
      for (const tag of BROWSERS) {
        const got = inBrowser(tag, () => row.run(mod));
        const want = row.rc3Intl ? row.rc3Intl(tag) : row.rc3;
        if (JSON.stringify(got) !== JSON.stringify(want)) drift.push(`${tag}: ${shown(got)} where RC3 wrote ${shown(want)}`);
      }
      assert.deepEqual(drift, [], `${file} ${site} (${row.input})`);
    });
  }
}

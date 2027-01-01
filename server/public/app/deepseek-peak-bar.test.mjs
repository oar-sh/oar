import assert from 'node:assert/strict';
import test from 'node:test';

import { deepseekPeakSchedule, deepseekPeakSegments, deepseekPriceFor } from '../../../shared/deepseek-pricing.mjs';
import {
  cutPeakSchedule,
  deepseekPeakBarModel,
  formatPeakWait,
  localDayOf,
  renderDeepSeekPeakBarHtml,
  startDeepSeekPeakBarTick,
  stopDeepSeekPeakBarTick,
  updateDeepSeekPeakBars,
} from './deepseek-peak-bar.mjs';
import { setActiveLocale } from './i18n-core.mjs';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

// The page's texts, from the catalog (the waits and clock times are data).
// A wait as formatPeakWait writes it ('2h 15m'), each part from the catalog.
const WAIT_UNITS = { d: 'providers.deepseek.waitDays', h: 'providers.deepseek.waitHours', m: 'providers.deepseek.waitMinutes' };
const wait = (text) => text.split(' ').map((part) => tEn(WAIT_UNITS[part.slice(-1)], { count: Number(part.slice(0, -1)) })).join(' ');
const offPeakIn = (wait) => tEn('providers.deepseek.untilOffPeak', { wait });
const peakIn = (wait) => tEn('providers.deepseek.untilPeak', { wait });
const windowsOf = (list, last) => tEn('providers.deepseek.listAnd', { list, last });
const peakNowAlt = (subtitle, windows) => `${tEn('providers.deepseek.peakNowAlt', { subtitle })} ${tEn('providers.deepseek.peakHoursToday', { windows })}`;
const offPeakNowNoHoursAlt = (subtitle) => `${tEn('providers.deepseek.offPeakNowAlt', { subtitle })} ${tEn('providers.deepseek.noPeakHoursToday')}`;

/** The card's `peak` as the relay builds its schedule around `at`. */
function peakAround(at) {
  const ms = Date.parse(at);
  return { schedule: deepseekPeakSchedule(ms - 2 * DAY_MS, ms + 9 * DAY_MS) };
}

const iso = (ms) => new Date(ms).toISOString();

test('the local day is two instants: 24 hours, across two UTC days, 23 hours and 25 hours', () => {
  const day = (now, timeZone) => {
    const found = localDayOf(new Date(now), timeZone);
    return [iso(found.start), iso(found.end), found.hours.map((mark) => iso(mark.at))];
  };
  assert.deepEqual(day('2026-10-21T07:45:00.000Z', 'UTC'), [
    '2026-10-21T00:00:00.000Z', '2026-10-22T00:00:00.000Z',
    ['2026-10-21T06:00:00.000Z', '2026-10-21T12:00:00.000Z', '2026-10-21T18:00:00.000Z'],
  ]);
  // UTC-8 without a clock change, and UTC+13.
  assert.deepEqual(day('2026-10-21T07:45:00.000Z', 'Etc/GMT+8').slice(0, 2), ['2026-10-20T08:00:00.000Z', '2026-10-21T08:00:00.000Z']);
  assert.deepEqual(day('2026-10-19T02:00:00.000Z', 'Pacific/Tongatapu').slice(0, 2), ['2026-10-18T11:00:00.000Z', '2026-10-19T11:00:00.000Z']);
  // New York: the 23-hour Sunday (06 and later are an hour early) and the 25-hour one.
  assert.deepEqual(day('2027-03-14T20:00:00.000Z', 'America/New_York'), [
    '2027-03-14T05:00:00.000Z', '2027-03-15T04:00:00.000Z',
    ['2027-03-14T10:00:00.000Z', '2027-03-14T16:00:00.000Z', '2027-03-14T22:00:00.000Z'],
  ]);
  assert.deepEqual(day('2026-11-01T20:00:00.000Z', 'America/New_York'), [
    '2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z',
    ['2026-11-01T11:00:00.000Z', '2026-11-01T17:00:00.000Z', '2026-11-01T23:00:00.000Z'],
  ]);
  assert.equal(localDayOf(new Date('2026-10-21T07:45:00.000Z'), 'Not/A_Zone'), null);
  assert.equal(localDayOf('not a time', 'UTC'), null);
});

test('the day cut from the card\'s schedule is the day cut by the pricing rule', () => {
  // The reader's day in several zones, on weekdays, weekends and the two
  // clock-change days: the browser's cut of the schedule against the shared
  // helper's cut of the same instants.
  const cases = [
    ['2026-10-21T07:45:00.000Z', 'UTC'],
    ['2026-10-21T07:45:00.000Z', 'Etc/GMT+8'],
    ['2026-10-19T02:00:00.000Z', 'Pacific/Tongatapu'],
    ['2026-10-23T20:00:00.000Z', 'Pacific/Tongatapu'],
    ['2026-10-24T12:00:00.000Z', 'Asia/Tokyo'],
    ['2026-10-26T00:30:00.000Z', 'Europe/Berlin'],
    ['2027-03-14T20:00:00.000Z', 'America/New_York'],
    ['2026-11-01T20:00:00.000Z', 'America/New_York'],
    ['2026-10-21T07:45:00.000Z', 'Asia/Kolkata'],
  ];
  for (const [now, timeZone] of cases) {
    const day = localDayOf(new Date(now), timeZone);
    const cut = cutPeakSchedule(peakAround(now).schedule, day.start, day.end);
    const ruled = deepseekPeakSegments(day.start, day.end).map((segment) => ({ from: segment.from.getTime(), to: segment.to.getTime(), peak: segment.peak }));
    assert.deepEqual(cut, ruled, `${now} ${timeZone}`);
    const model = deepseekPeakBarModel(peakAround(now), { now: new Date(now), timeZone });
    assert.equal(model.period === 'peak', deepseekPriceFor({ model: 'deepseek-flash', at: now }).peak, `${now} ${timeZone}`);
    // The segments fill the bar from 0 to 100 without a gap.
    assert.equal(model.segments[0].left, 0);
    assert.ok(Math.abs(model.segments.reduce((sum, segment) => sum + segment.width, 0) - 100) < 0.01, `${now} ${timeZone}`);
  }
});

test('the marker\'s place and the wait at a fixed clock, during peak, off-peak and on a weekend', () => {
  // Wednesday 07:45 UTC, read in UTC: 7.75 of 24 hours, inside the second window.
  const peak = deepseekPeakBarModel(peakAround('2026-10-21T07:45:00.000Z'), { now: new Date('2026-10-21T07:45:00.000Z'), timeZone: 'UTC' });
  assert.equal(peak.period, 'peak');
  assert.equal(peak.marker, 32.292);
  assert.equal(peak.subtitle, offPeakIn(wait('2h 15m')));
  assert.equal(iso(peak.nextSwitchAt), '2026-10-21T10:00:00.000Z');
  assert.equal(peak.windowsText, windowsOf('01:00–04:00', '06:00–10:00'));
  assert.equal(peak.altText, peakNowAlt(offPeakIn(wait('2h 15m')), windowsOf('01:00–04:00', '06:00–10:00')));
  assert.deepEqual(peak.segments.map((segment) => [segment.left, segment.width, segment.peak]), [
    [0, 4.167, false],
    [4.167, 12.5, true],
    [16.667, 8.333, false],
    [25, 16.667, true],
    [41.667, 58.333, false],
  ]);
  assert.deepEqual(peak.ticks, [
    { label: '00', left: 0 }, { label: '06', left: 25 }, { label: '12', left: 50 }, { label: '18', left: 75 }, { label: '24', left: 100 },
  ]);

  // The same instant in Tokyo (UTC+9): 16:45 of a day with the windows at 10:00 and 15:00.
  const tokyo = deepseekPeakBarModel(peakAround('2026-10-21T07:45:00.000Z'), { now: new Date('2026-10-21T07:45:00.000Z'), timeZone: 'Asia/Tokyo' });
  assert.equal(tokyo.marker, 69.792);
  assert.equal(tokyo.subtitle, offPeakIn(wait('2h 15m')));
  assert.equal(tokyo.windowsText, windowsOf('10:00–13:00', '15:00–19:00'));

  // Off-peak after the day's last window: the next switch is tomorrow's first.
  const evening = deepseekPeakBarModel(peakAround('2026-10-21T12:00:00.000Z'), { now: new Date('2026-10-21T12:00:00.000Z'), timeZone: 'UTC' });
  assert.equal(evening.period, 'off-peak');
  assert.equal(evening.marker, 50);
  assert.equal(evening.subtitle, peakIn(wait('13h')));

  // Saturday: one off-peak stretch, and the wait reaches Monday 01:00 UTC.
  const saturday = deepseekPeakBarModel(peakAround('2026-10-24T12:00:00.000Z'), { now: new Date('2026-10-24T12:00:00.000Z'), timeZone: 'UTC' });
  assert.equal(saturday.period, 'off-peak');
  assert.deepEqual(saturday.segments.map((segment) => [segment.left, segment.width, segment.peak]), [[0, 100, false]]);
  assert.equal(saturday.subtitle, peakIn(wait('1d 13h')));
  assert.equal(saturday.altText, offPeakNowNoHoursAlt(peakIn(wait('1d 13h'))));
  // Friday evening: the same Monday.
  const friday = deepseekPeakBarModel(peakAround('2026-10-23T18:30:00.000Z'), { now: new Date('2026-10-23T18:30:00.000Z'), timeZone: 'UTC' });
  assert.equal(friday.subtitle, peakIn(wait('2d 6h 30m')));
  assert.equal(iso(friday.nextSwitchAt), '2026-10-26T01:00:00.000Z');

  // A window that ends at the local midnight reads 24:00 (UTC-10: 06:00–10:00 UTC is 20:00–24:00).
  const honolulu = deepseekPeakBarModel(peakAround('2026-10-21T07:45:00.000Z'), { now: new Date('2026-10-21T07:45:00.000Z'), timeZone: 'Pacific/Honolulu' });
  assert.equal(honolulu.windowsText, windowsOf('15:00–18:00', '20:00–24:00'));

  // On the 23-hour day the marker is measured against 23 hours.
  const short = deepseekPeakBarModel(peakAround('2027-03-14T16:30:00.000Z'), { now: new Date('2027-03-14T16:30:00.000Z'), timeZone: 'America/New_York' });
  assert.equal(short.marker, 50);
  assert.equal(short.windowsText, '21:00–24:00');
});

test('the wait is in whole minutes, rounded up', () => {
  assert.equal(formatPeakWait(1), wait('1m'));
  assert.equal(formatPeakWait(60_000), wait('1m'));
  assert.equal(formatPeakWait(60_001), wait('2m'));
  assert.equal(formatPeakWait(HOUR_MS), wait('1h'));
  assert.equal(formatPeakWait(2 * HOUR_MS + 15 * 60_000), wait('2h 15m'));
  assert.equal(formatPeakWait(DAY_MS), wait('1d'));
  assert.equal(formatPeakWait(2 * DAY_MS + 5 * 60_000), wait('2d 5m'));
});

test('no bar from a schedule that does not cover the day, names no later switch or is not one', () => {
  const now = new Date('2026-10-21T07:45:00.000Z');
  assert.equal(deepseekPeakBarModel(null, { now, timeZone: 'UTC' }), null);
  assert.equal(deepseekPeakBarModel({}, { now, timeZone: 'UTC' }), null);
  // A report kept for weeks: the day lies after the schedule's end.
  assert.equal(deepseekPeakBarModel(peakAround('2026-09-21T07:45:00.000Z'), { now, timeZone: 'UTC' }), null);
  // The day is covered, but no switch after `now` is.
  const tight = { schedule: deepseekPeakSchedule('2026-10-21T00:00:00.000Z', '2026-10-22T00:00:00.000Z') };
  assert.equal(deepseekPeakBarModel(tight, { now: new Date('2026-10-21T12:00:00.000Z'), timeZone: 'UTC' }), null);
  assert.notEqual(deepseekPeakBarModel(tight, { now, timeZone: 'UTC' }), null);
  for (const schedule of [
    { from: '2026-10-19T00:00:00.000Z', to: '2026-10-30T00:00:00.000Z', peakAtStart: 'no', switches: [] },
    { from: '2026-10-19T00:00:00.000Z', to: '2026-10-30T00:00:00.000Z', peakAtStart: false, switches: ['2026-10-22T00:00:00.000Z', '2026-10-21T00:00:00.000Z'] },
    { from: '2026-10-19T00:00:00.000Z', to: '2026-10-30T00:00:00.000Z', peakAtStart: false, switches: ['soon'] },
    { from: '2026-10-30T00:00:00.000Z', to: '2026-10-19T00:00:00.000Z', peakAtStart: false, switches: [] },
  ]) {
    assert.equal(deepseekPeakBarModel({ schedule }, { now, timeZone: 'UTC' }), null);
    assert.equal(renderDeepSeekPeakBarHtml({ schedule }, { now, timeZone: 'UTC' }), '');
  }
});

test('the bar\'s HTML: segments, the marker, the wait and a text for a reader who cannot see it', () => {
  const html = renderDeepSeekPeakBarHtml(peakAround('2026-10-21T07:45:00.000Z'), { now: new Date('2026-10-21T07:45:00.000Z'), timeZone: 'UTC' });
  assert.match(html, /^<div class="plan-usage-peak" data-deepseek-peak-bar data-peak-period="peak" data-peak-schedule="\{&quot;from&quot;:/);
  assert.ok(html.includes(`<span class="plan-usage-peak-title">${tEn('providers.deepseek.peakNow')}</span><span class="plan-usage-peak-subtitle" data-peak-subtitle>${offPeakIn(wait('2h 15m'))}</span>`));
  assert.ok(html.includes(`<div class="plan-usage-peak-track" role="img" aria-label="${peakNowAlt(offPeakIn(wait('2h 15m')), windowsOf('01:00–04:00', '06:00–10:00'))}">`));
  assert.equal(html.match(/class="plan-usage-peak-seg plan-usage-peak-seg-peak" data-peak="peak"/g).length, 2);
  assert.equal(html.match(/class="plan-usage-peak-seg" data-peak="off-peak"/g).length, 3);
  assert.match(html, /<span class="plan-usage-peak-seg plan-usage-peak-seg-peak" data-peak="peak" style="left:25%;width:16\.667%"><\/span>/);
  assert.match(html, /<span class="plan-usage-peak-now" data-peak-marker style="left:32\.292%"><\/span>/);
  assert.match(html, /<div class="plan-usage-peak-scale" aria-hidden="true"><span class="plan-usage-peak-tick" style="left:0%">00<\/span>/);
  const weekend = renderDeepSeekPeakBarHtml(peakAround('2026-10-24T12:00:00.000Z'), { now: new Date('2026-10-24T12:00:00.000Z'), timeZone: 'UTC' });
  assert.match(weekend, /data-peak-period="off-peak"/);
  assert.ok(weekend.includes(`${tEn('providers.deepseek.offPeakNow')}</span><span class="plan-usage-peak-subtitle" data-peak-subtitle>${peakIn(wait('1d 13h'))}<`));
  assert.equal(weekend.includes('plan-usage-peak-seg-peak" data-peak'), false);
});

/** A stand-in for the modal body: elements that keep attributes and take a new outerHTML. */
function fakeRoot(html) {
  const elements = [];
  const add = (source) => {
    const attributes = Object.fromEntries([...source.matchAll(/ (data-[a-z-]+)(?:="([^"]*)")?/g)]
      .map((match) => [match[1], (match[2] || '').replaceAll('&quot;', '"').replaceAll('&amp;', '&')]));
    const element = {
      html: source,
      getAttribute: (name) => (name in attributes ? attributes[name] : null),
      set outerHTML(next) {
        elements.splice(elements.indexOf(element), 1);
        if (next) add(next);
      },
    };
    elements.push(element);
  };
  if (html) add(html.slice(0, html.indexOf('>') + 1) + html.slice(html.indexOf('>') + 1));
  return { elements, querySelectorAll: () => [...elements] };
}

test('the minute tick moves the marker and the wait, and stops when the modal is left or no bar remains', () => {
  let clock = Date.parse('2026-10-21T07:45:20.000Z');
  const now = () => new Date(clock);
  const timers = [];
  const cleared = [];
  const options = {
    now,
    setTimeout: (run, delay) => { timers.push({ run, delay }); return timers.length; },
    clearTimeout: (id) => { cleared.push(id); },
  };
  const root = fakeRoot(renderDeepSeekPeakBarHtml(peakAround('2026-10-21T07:45:00.000Z'), { now: now(), timeZone: 'UTC' }));
  assert.match(root.elements[0].html, new RegExp(escapeRe(`data-peak-subtitle>${offPeakIn(wait('2h 15m'))}<`)));
  startDeepSeekPeakBarTick(() => root, options);
  // The first redraw is at the next full minute.
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 40_050);

  clock = Date.parse('2026-10-21T08:00:00.050Z');
  timers[0].run();
  assert.match(root.elements[0].html, new RegExp(escapeRe(`data-peak-subtitle>${offPeakIn(wait('2h'))}<`)));
  assert.match(root.elements[0].html, /data-peak-marker style="left:33\.333%"/);
  assert.equal(timers.length, 2);
  assert.equal(timers[1].delay, 60_000);

  // Past the window's end the bar says off-peak, and counts to the next day.
  clock = Date.parse('2026-10-21T10:00:00.000Z');
  timers[1].run();
  assert.match(root.elements[0].html, /data-peak-period="off-peak"/);
  assert.match(root.elements[0].html, new RegExp(escapeRe(`data-peak-subtitle>${peakIn(wait('15h'))}<`)));
  assert.equal(timers.length, 3);

  // Leaving the modal clears the pending timer; a late firing does nothing.
  stopDeepSeekPeakBarTick();
  assert.deepEqual(cleared, [3]);
  clock = Date.parse('2026-10-21T11:00:00.000Z');
  timers[2].run();
  assert.match(root.elements[0].html, new RegExp(escapeRe(`data-peak-subtitle>${peakIn(wait('15h'))}<`)));
  assert.equal(timers.length, 3);
  stopDeepSeekPeakBarTick();
  assert.deepEqual(cleared, [3]);

  // A second start replaces the first: one tick at a time.
  startDeepSeekPeakBarTick(() => root, options);
  startDeepSeekPeakBarTick(() => root, options);
  assert.deepEqual(cleared, [3, 4]);
  assert.equal(timers.length, 5);
  // With no bar under the root (another tab's report, a closed modal) the tick ends itself.
  const empty = fakeRoot('');
  startDeepSeekPeakBarTick(() => empty, options);
  timers[timers.length - 1].run();
  const armed = timers.length;
  assert.equal(updateDeepSeekPeakBars(empty, { now: now() }), 0);
  assert.equal(timers.length, armed);
  stopDeepSeekPeakBarTick();
  // A bar whose schedule ran out goes.
  clock = Date.parse('2026-12-01T00:00:00.000Z');
  assert.equal(updateDeepSeekPeakBars(root, { now: now() }), 0);
  assert.equal(root.elements.length, 0);
  assert.equal(updateDeepSeekPeakBars(null), 0);
});

test('the tick calls its timer functions bare, as a browser\'s own must be called', () => {
  // A browser's setTimeout and clearTimeout throw 'Illegal invocation' when
  // they are called as a method of any object but the global one.
  const asBrowser = (self) => {
    if (self !== undefined && self !== globalThis) throw new TypeError('Illegal invocation');
  };
  const calls = [];
  const options = {
    now: () => new Date('2026-10-21T07:45:20.000Z'),
    setTimeout: function setTimeout(run) { asBrowser(this); calls.push(['set', typeof run]); return calls.length; },
    clearTimeout: function clearTimeout(id) { asBrowser(this); calls.push(['clear', id]); },
  };
  const root = fakeRoot(renderDeepSeekPeakBarHtml(peakAround('2026-10-21T07:45:00.000Z'), { now: options.now(), timeZone: 'UTC' }));
  // Open, close, open again, close: what a second look at the usage does.
  startDeepSeekPeakBarTick(() => root, options);
  stopDeepSeekPeakBarTick();
  startDeepSeekPeakBarTick(() => root, options);
  // A start over a running tick stops that one first.
  startDeepSeekPeakBarTick(() => root, options);
  stopDeepSeekPeakBarTick();
  assert.deepEqual(calls, [['set', 'function'], ['clear', 1], ['set', 'function'], ['clear', 3], ['set', 'function'], ['clear', 5]]);
});

test('eachMinute rides the tick: it runs with the bars and keeps the tick going while it says so', () => {
  let clock = Date.parse('2026-10-21T07:45:20.000Z');
  const timers = [];
  const cleared = [];
  const seen = [];
  let more = true;
  const empty = fakeRoot('');
  startDeepSeekPeakBarTick(() => empty, {
    now: () => new Date(clock),
    setTimeout: (run, delay) => { timers.push({ run, delay }); return timers.length; },
    clearTimeout: (id) => { cleared.push(id); },
    eachMinute: (root) => { seen.push(root === empty); return more; },
  });
  assert.equal(timers.length, 1);
  assert.deepEqual(seen, []);
  // No bar under the root, but the callback has more to follow: armed again.
  clock += 40_050;
  timers[0].run();
  assert.deepEqual(seen, [true]);
  assert.equal(timers.length, 2);
  // The callback is done and there is no bar: the tick ends itself.
  more = false;
  timers[1].run();
  assert.deepEqual(seen, [true, true]);
  assert.equal(timers.length, 2);
  stopDeepSeekPeakBarTick();
  assert.deepEqual(cleared, []);

  // With a bar on screen the tick goes on whatever the callback answers, and a stop ends both.
  const root = fakeRoot(renderDeepSeekPeakBarHtml(peakAround('2026-10-21T07:45:00.000Z'), { now: new Date(clock), timeZone: 'UTC' }));
  let runs = 0;
  startDeepSeekPeakBarTick(() => root, {
    now: () => new Date(clock),
    setTimeout: (run, delay) => { timers.push({ run, delay }); return timers.length; },
    clearTimeout: (id) => { cleared.push(id); },
    eachMinute: () => { runs += 1; return false; },
  });
  timers[2].run();
  assert.equal(runs, 1);
  assert.equal(timers.length, 4);
  stopDeepSeekPeakBarTick();
  assert.deepEqual(cleared, [4]);
  timers[3].run();
  assert.equal(runs, 1);
});

test('three peak windows join through common.sep.list before "and", as RC3 wrote them', (t) => {
  // A made-up day in UTC with three peak hours; the next switch is the next day.
  const schedule = {
    from: '2026-10-20T00:00:00.000Z',
    to: '2026-10-23T00:00:00.000Z',
    peakAtStart: false,
    switches: ['01', '02', '05', '06', '09', '10'].map((hour) => `2026-10-21T${hour}:00:00.000Z`).concat('2026-10-22T01:00:00.000Z'),
  };
  const model = (now) => deepseekPeakBarModel({ schedule }, { now: new Date(now), timeZone: 'UTC' });
  const list = (a, b) => tEn('common.sep.list', { a, b });
  assert.equal(model('2026-10-21T12:00:00.000Z').windowsText, windowsOf(list('01:00–02:00', '05:00–06:00'), '09:00–10:00'));
  assert.equal(list('a', 'b'), 'a, b');
  t.after(() => setActiveLocale('en'));
  setActiveLocale('ja', { 'common.sep.list': '{a}、{b}', 'providers.deepseek.listAnd': '{list}、{last}' });
  assert.equal(model('2026-10-21T12:00:00.000Z').windowsText, '01:00–02:00、05:00–06:00、09:00–10:00');
});

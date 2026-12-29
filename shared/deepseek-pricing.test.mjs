import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEEPSEEK_PRICING_SOURCE,
  DEEPSEEK_SEARCH_PRICING,
  deepseekPeakSchedule,
  deepseekPeakSegments,
  deepseekPeakStatus,
  deepseekPriceFor,
  deepseekPricedModel,
  estimateCost,
  estimateSearchCost,
  isDeepSeekPeakTime,
} from './deepseek-pricing.mjs';

// 2026-10-21 is a Wednesday, 2026-10-24 a Saturday, 2026-10-25 a Sunday.
const WEDNESDAY = '2026-10-21';

test('the peak window\'s edges, in UTC, on a weekday', () => {
  const cases = [
    ['00:59', false],
    ['01:00', true],
    ['03:59', true],
    ['04:00', false],
    ['05:59', false],
    ['06:00', true],
    ['09:59', true],
    ['10:00', false],
    ['23:30', false],
  ];
  for (const [time, peak] of cases) {
    assert.equal(isDeepSeekPeakTime(`${WEDNESDAY}T${time}:00.000Z`), peak, time);
  }
  // The same instant written in another zone is the same instant.
  assert.equal(isDeepSeekPeakTime('2026-10-21T09:30:00+08:00'), true, '01:30 UTC');
  assert.equal(isDeepSeekPeakTime(new Date('2026-10-21T07:00:00Z')), true);
  assert.equal(isDeepSeekPeakTime(Date.parse('2026-10-21T11:00:00Z')), false);
});

test('weekends are off-peak all day, Monday and Friday are weekdays', () => {
  for (const day of ['2026-10-24', '2026-10-25']) {
    for (const time of ['01:00', '02:30', '06:00', '09:59']) {
      assert.equal(isDeepSeekPeakTime(`${day}T${time}:00Z`), false, `${day} ${time}`);
    }
  }
  assert.equal(isDeepSeekPeakTime('2026-10-19T01:00:00Z'), true, 'Monday');
  assert.equal(isDeepSeekPeakTime('2026-10-23T09:59:00Z'), true, 'Friday');
  // Sunday 23:59 UTC is Monday morning in Beijing, but DeepSeek's window is UTC.
  assert.equal(isDeepSeekPeakTime('2026-10-25T23:59:00Z'), false);
});

test('an unreadable time is neither peak nor off-peak', () => {
  for (const value of ['', 'not a time', null, undefined, Number.NaN]) {
    assert.equal(isDeepSeekPeakTime(value), null, String(value));
  }
});

test('flash prices in both currencies, peak exactly double', () => {
  const offPeak = `${WEDNESDAY}T12:00:00Z`;
  const peak = `${WEDNESDAY}T02:00:00Z`;
  assert.deepEqual(deepseekPriceFor({ model: 'deepseek-flash', at: offPeak, currency: 'USD' }), { hit: 0.003, miss: 0.15, output: 0.6, peak: false });
  assert.deepEqual(deepseekPriceFor({ model: 'deepseek-flash', at: offPeak, currency: 'CNY' }), { hit: 0.02, miss: 1, output: 4, peak: false });
  assert.deepEqual(deepseekPriceFor({ model: 'deepseek-flash', at: peak, currency: 'USD' }), { hit: 0.006, miss: 0.3, output: 1.2, peak: true });
  assert.deepEqual(deepseekPriceFor({ model: 'deepseek-flash', at: peak, currency: 'cny' }), { hit: 0.04, miss: 2, output: 8, peak: true });

  const tokens = { hitTokens: 1_000_000, missTokens: 1_000_000, outputTokens: 1_000_000 };
  assert.equal(estimateCost({ model: 'deepseek-flash', at: offPeak, currency: 'USD', ...tokens }), 0.753);
  assert.equal(estimateCost({ model: 'deepseek-flash', at: peak, currency: 'USD', ...tokens }), 1.506);
  assert.equal(estimateCost({ model: 'deepseek-flash', at: offPeak, currency: 'CNY', ...tokens }), 5.02);
  assert.equal(estimateCost({ model: 'deepseek-flash', at: peak, currency: 'CNY', ...tokens }), 10.04);
});

test('v4-pro prices in both currencies', () => {
  const offPeak = '2026-10-24T02:00:00Z';
  const peak = `${WEDNESDAY}T08:00:00Z`;
  const tokens = { hitTokens: 1_000_000, missTokens: 1_000_000, outputTokens: 1_000_000 };
  assert.equal(estimateCost({ model: 'deepseek-v4-pro', at: offPeak, currency: 'USD', ...tokens }), 2.662);
  assert.equal(estimateCost({ model: 'deepseek-v4-pro', at: peak, currency: 'USD', ...tokens }), 5.324);
  assert.equal(estimateCost({ model: 'deepseek-v4-pro', at: offPeak, currency: 'CNY', ...tokens }), 18.15);
  assert.equal(estimateCost({ model: 'deepseek-v4-pro', at: peak, currency: 'CNY', ...tokens }), 36.3);
  // A real-sized turn: 120k cached, 8k fresh input, 2k output, off-peak.
  assert.equal(
    estimateCost({ model: 'deepseek-v4-pro', at: offPeak, hitTokens: 120_000, missTokens: 8_000, outputTokens: 2_000 }),
    0.01188,
  );
});

test('a missing count is zero; the aliases and the CLI\'s suffix are priced as flash', () => {
  const at = `${WEDNESDAY}T12:00:00Z`;
  assert.equal(estimateCost({ model: 'deepseek-flash', at, missTokens: 1_000_000 }), 0.15);
  assert.equal(estimateCost({ model: 'deepseek-flash', at, missTokens: 1_000_000, hitTokens: undefined, outputTokens: null }), 0.15);
  assert.equal(estimateCost({ model: 'deepseek-flash', at }), 0);
  for (const model of ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-flash[1m]', 'DeepSeek-Flash']) {
    assert.equal(deepseekPricedModel(model), 'deepseek-flash', model);
    assert.equal(estimateCost({ model, at, outputTokens: 1_000_000 }), 0.6, model);
  }
  // A negative count is not a refund.
  assert.equal(estimateCost({ model: 'deepseek-flash', at, missTokens: -1_000_000, outputTokens: 1_000_000 }), 0.6);
});

test('an unknown model, currency or time has no estimate', () => {
  const at = `${WEDNESDAY}T12:00:00Z`;
  const tokens = { missTokens: 1000, outputTokens: 1000 };
  for (const model of ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v5', 'claude-sonnet-5', '']) {
    assert.equal(deepseekPricedModel(model), '', model);
    assert.equal(estimateCost({ model, at, ...tokens }), null, model);
  }
  assert.equal(estimateCost({ model: 'deepseek-flash', at, currency: 'EUR', ...tokens }), null);
  assert.equal(estimateCost({ model: 'deepseek-flash', at: 'later', ...tokens }), null);
  assert.equal(estimateCost({ model: 'deepseek-flash', ...tokens }), null);
});

test('the table names its source and date', () => {
  assert.equal(DEEPSEEK_PRICING_SOURCE.date, '2026-12-29');
  assert.match(DEEPSEEK_PRICING_SOURCE.url, /^https:\/\/api-docs\.deepseek\.com\//);
  assert.equal(DEEPSEEK_SEARCH_PRICING.date, '2026-12-26');
  assert.match(DEEPSEEK_SEARCH_PRICING.url, /^https:\/\/api-docs\.deepseek\.com\//);
});

test('searches and fetches are flat per request, in both currencies, from 2026-10-31 16:00 UTC', () => {
  // $0.75 / ¥5 per 1,000 of either; the cutoff is 00:00 Beijing time on 2026-11-01.
  const before = '2026-10-31T15:59:59.999Z';
  const from = '2026-10-31T16:00:00.000Z';
  assert.equal(DEEPSEEK_SEARCH_PRICING.chargedFrom, from);
  assert.equal(estimateSearchCost({ at: before, searchRequests: 1000, fetchRequests: 1000 }), 0);
  assert.equal(estimateSearchCost({ at: from, searchRequests: 1000 }), 0.75);
  assert.equal(estimateSearchCost({ at: from, fetchRequests: 1000, currency: 'CNY' }), 5);
  assert.equal(estimateSearchCost({ at: from, searchRequests: 3, fetchRequests: 1 }), 0.003);
  assert.equal(estimateSearchCost({ at: from, searchRequests: 3, fetchRequests: 1, currency: 'cny' }), 0.02);
  // A peak-hour weekday costs the same: Monday 2026-11-02 02:00 UTC.
  assert.equal(isDeepSeekPeakTime('2026-11-02T02:00:00Z'), true);
  assert.equal(estimateSearchCost({ at: '2026-11-02T02:00:00Z', searchRequests: 1000 }), 0.75);
  // Nothing requested is nothing; a negative count is not a refund.
  assert.equal(estimateSearchCost({ at: from }), 0);
  assert.equal(estimateSearchCost({ at: from, searchRequests: -5 }), 0);
  // An unreadable time or an unknown currency has no estimate.
  assert.equal(estimateSearchCost({ at: 'later', searchRequests: 1 }), null);
  assert.equal(estimateSearchCost({ searchRequests: 1 }), null);
  assert.equal(estimateSearchCost({ at: from, searchRequests: 1, currency: 'EUR' }), null);
});

test('searches and fetches are free again from 2026-11-18 04:00 UTC, and still counted by the caller', () => {
  // 12:00 Beijing time on 2026-11-18.
  const until = '2026-11-18T04:00:00.000Z';
  assert.equal(DEEPSEEK_SEARCH_PRICING.chargedUntil, until);
  assert.equal(estimateSearchCost({ at: '2026-11-18T03:59:59.999Z', searchRequests: 1000 }), 0.75);
  assert.equal(estimateSearchCost({ at: '2026-11-18T03:59:59.999Z', searchRequests: 1000, currency: 'CNY' }), 5);
  assert.equal(estimateSearchCost({ at: until, searchRequests: 1000, fetchRequests: 1000 }), 0);
  assert.equal(estimateSearchCost({ at: '2026-12-01T02:00:00Z', searchRequests: 1000, currency: 'CNY' }), 0);
  // An unknown currency still has no estimate after the window.
  assert.equal(estimateSearchCost({ at: until, searchRequests: 1, currency: 'EUR' }), null);
});

// The peak helpers: everything below is asked of isDeepSeekPeakTime, the rule
// the prices use, so the Check Usage bar cannot disagree with a booked turn.
const iso = (date) => (date ? date.toISOString() : null);
const segmentsIso = (from, to) => deepseekPeakSegments(from, to).map((segment) => [iso(segment.from), iso(segment.to), segment.peak ? 'peak' : 'offPeak']);
const HOUR_MS = 3_600_000;

test('a weekday inside and outside the windows: the period, the next switch and the wait', () => {
  const inside = deepseekPeakStatus(`${WEDNESDAY}T07:45:00.000Z`);
  assert.equal(inside.peak, true);
  assert.equal(iso(inside.nextSwitchAt), `${WEDNESDAY}T10:00:00.000Z`);
  assert.equal(inside.untilMs, 2.25 * HOUR_MS);
  const between = deepseekPeakStatus(`${WEDNESDAY}T04:30:00.000Z`);
  assert.equal(between.peak, false);
  assert.equal(iso(between.nextSwitchAt), `${WEDNESDAY}T06:00:00.000Z`);
  assert.equal(between.untilMs, 1.5 * HOUR_MS);
  // After the day's last window the next switch is on the next day.
  const evening = deepseekPeakStatus(`${WEDNESDAY}T12:00:00.000Z`);
  assert.equal(evening.peak, false);
  assert.equal(iso(evening.nextSwitchAt), '2026-10-22T01:00:00.000Z');
  assert.equal(evening.untilMs, 13 * HOUR_MS);
  // Seconds count: the switch is an instant, not a whole number of minutes away.
  assert.equal(deepseekPeakStatus(`${WEDNESDAY}T09:59:30.000Z`).untilMs, 30_000);
});

test('today\'s peak windows are those of the UTC day, and none on a weekend', () => {
  for (const time of ['00:00:00.000', '07:45:00.000', '23:59:59.999']) {
    const status = deepseekPeakStatus(`${WEDNESDAY}T${time}Z`);
    assert.equal(status.utcDay, WEDNESDAY);
    assert.deepEqual(status.peakWindowsUtc.map((window) => [iso(window.from), iso(window.to)]), [
      [`${WEDNESDAY}T01:00:00.000Z`, `${WEDNESDAY}T04:00:00.000Z`],
      [`${WEDNESDAY}T06:00:00.000Z`, `${WEDNESDAY}T10:00:00.000Z`],
    ], time);
  }
  assert.deepEqual(deepseekPeakStatus('2026-10-24T12:00:00.000Z').peakWindowsUtc, []);
  assert.equal(deepseekPeakStatus('2026-10-24T12:00:00.000Z').utcDay, '2026-10-24');
});

test('Saturday, Sunday and Friday after 10:00 UTC are off-peak until Monday 01:00 UTC', () => {
  const monday = '2026-10-26T01:00:00.000Z';
  const cases = [
    ['2026-10-23T10:00:00.000Z', 63],
    ['2026-10-23T18:30:00.000Z', 54.5],
    ['2026-10-24T00:00:00.000Z', 49],
    ['2026-10-24T12:00:00.000Z', 37],
    ['2026-10-25T12:00:00.000Z', 13],
    ['2026-10-25T23:59:00.000Z', 1 + 1 / 60],
  ];
  for (const [at, hours] of cases) {
    const status = deepseekPeakStatus(at);
    assert.equal(status.peak, false, at);
    assert.equal(iso(status.nextSwitchAt), monday, at);
    assert.equal(status.untilMs, Math.round(hours * HOUR_MS), at);
  }
  // A weekend day is one off-peak stretch.
  assert.deepEqual(segmentsIso('2026-10-24T00:00:00.000Z', '2026-10-25T00:00:00.000Z'), [
    ['2026-10-24T00:00:00.000Z', '2026-10-25T00:00:00.000Z', 'offPeak'],
  ]);
  assert.deepEqual(segmentsIso('2026-10-25T00:00:00.000Z', '2026-10-26T00:00:00.000Z'), [
    ['2026-10-25T00:00:00.000Z', '2026-10-26T00:00:00.000Z', 'offPeak'],
  ]);
});

test('the minute before each window edge and the edge itself', () => {
  const edges = [
    ['01:00', true, '04:00'],
    ['04:00', false, '06:00'],
    ['06:00', true, '10:00'],
    ['10:00', false, null],
  ];
  for (const [edge, peakFrom, next] of edges) {
    const at = Date.parse(`${WEDNESDAY}T${edge}:00.000Z`);
    const before = deepseekPeakStatus(at - 60_000);
    assert.equal(before.peak, !peakFrom, `the minute before ${edge}`);
    assert.equal(iso(before.nextSwitchAt), new Date(at).toISOString(), `the minute before ${edge}`);
    assert.equal(before.untilMs, 60_000);
    const on = deepseekPeakStatus(at);
    assert.equal(on.peak, peakFrom, edge);
    assert.equal(iso(on.nextSwitchAt), next ? `${WEDNESDAY}T${next}:00.000Z` : '2026-10-22T01:00:00.000Z', edge);
  }
});

test('a local day that lies across two UTC days is cut by its own instants', () => {
  // UTC-8: Wednesday there is 2026-10-21T08:00Z to 2026-10-22T08:00Z. It has
  // the end of Wednesday's second window and both of Thursday's first ones.
  assert.deepEqual(segmentsIso('2026-10-21T08:00:00.000Z', '2026-10-22T08:00:00.000Z'), [
    ['2026-10-21T08:00:00.000Z', '2026-10-21T10:00:00.000Z', 'peak'],
    ['2026-10-21T10:00:00.000Z', '2026-10-22T01:00:00.000Z', 'offPeak'],
    ['2026-10-22T01:00:00.000Z', '2026-10-22T04:00:00.000Z', 'peak'],
    ['2026-10-22T04:00:00.000Z', '2026-10-22T06:00:00.000Z', 'offPeak'],
    ['2026-10-22T06:00:00.000Z', '2026-10-22T08:00:00.000Z', 'peak'],
  ]);
  // UTC+13: Monday there is 2026-10-18T11:00Z (a Sunday in UTC) to
  // 2026-10-19T11:00Z: off-peak until Monday's first window by UTC.
  assert.deepEqual(segmentsIso('2026-10-18T11:00:00.000Z', '2026-10-19T11:00:00.000Z'), [
    ['2026-10-18T11:00:00.000Z', '2026-10-19T01:00:00.000Z', 'offPeak'],
    ['2026-10-19T01:00:00.000Z', '2026-10-19T04:00:00.000Z', 'peak'],
    ['2026-10-19T04:00:00.000Z', '2026-10-19T06:00:00.000Z', 'offPeak'],
    ['2026-10-19T06:00:00.000Z', '2026-10-19T10:00:00.000Z', 'peak'],
    ['2026-10-19T10:00:00.000Z', '2026-10-19T11:00:00.000Z', 'offPeak'],
  ]);
  // UTC+13 on a Saturday there (2026-10-23T11:00Z, a Friday in UTC, on):
  // nothing of it is peak, though Friday by UTC is a weekday.
  assert.deepEqual(segmentsIso('2026-10-23T11:00:00.000Z', '2026-10-24T11:00:00.000Z'), [
    ['2026-10-23T11:00:00.000Z', '2026-10-24T11:00:00.000Z', 'offPeak'],
  ]);
});

test('a local day of 23 hours and one of 25 hours are cut as long as they are', () => {
  // New York, Sunday 2027-03-14, the clock goes forward: the day runs from
  // 05:00Z to 04:00Z, 23 hours, and its evening is Monday's first window.
  const short = deepseekPeakSegments('2027-03-14T05:00:00.000Z', '2027-03-15T04:00:00.000Z');
  assert.equal(short.reduce((sum, segment) => sum + (segment.to - segment.from), 0), 23 * HOUR_MS);
  assert.deepEqual(short.map((segment) => [iso(segment.from), iso(segment.to), segment.peak]), [
    ['2027-03-14T05:00:00.000Z', '2027-03-15T01:00:00.000Z', false],
    ['2027-03-15T01:00:00.000Z', '2027-03-15T04:00:00.000Z', true],
  ]);
  // New York, Sunday 2026-11-01, the clock goes back: 04:00Z to 05:00Z, 25
  // hours, with all of Monday's first window and an hour after it.
  const long = deepseekPeakSegments('2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z');
  assert.equal(long.reduce((sum, segment) => sum + (segment.to - segment.from), 0), 25 * HOUR_MS);
  assert.deepEqual(long.map((segment) => [iso(segment.from), iso(segment.to), segment.peak]), [
    ['2026-11-01T04:00:00.000Z', '2026-11-02T01:00:00.000Z', false],
    ['2026-11-02T01:00:00.000Z', '2026-11-02T04:00:00.000Z', true],
    ['2026-11-02T04:00:00.000Z', '2026-11-02T05:00:00.000Z', false],
  ]);
});

test('a stretch that starts or ends inside a minute keeps its own ends', () => {
  assert.deepEqual(segmentsIso('2026-10-21T00:59:30.500Z', '2026-10-21T01:00:30.250Z'), [
    ['2026-10-21T00:59:30.500Z', '2026-10-21T01:00:00.000Z', 'offPeak'],
    ['2026-10-21T01:00:00.000Z', '2026-10-21T01:00:30.250Z', 'peak'],
  ]);
  assert.deepEqual(deepseekPeakSegments('2026-10-21T01:00:00.000Z', '2026-10-21T01:00:00.000Z'), []);
  assert.deepEqual(deepseekPeakSegments('2026-10-21T02:00:00.000Z', '2026-10-21T01:00:00.000Z'), []);
  assert.deepEqual(deepseekPeakSegments('not a time', '2026-10-21T01:00:00.000Z'), []);
  assert.equal(deepseekPeakStatus('not a time'), null);
  assert.equal(deepseekPeakSchedule('not a time', null), null);
});

test('a Chinese public holiday reads as the prices book it: its peak hours are peak', () => {
  // 2026-10-01 (a Thursday) is China's National Day. DeepSeek charges
  // off-peak all day; the prices do not know the date and neither does the
  // helper, so both say peak and the bar shows what a turn is booked at.
  const at = '2026-10-01T02:00:00.000Z';
  assert.equal(deepseekPriceFor({ model: 'deepseek-flash', at }).peak, true);
  const status = deepseekPeakStatus(at);
  assert.equal(status.peak, true);
  assert.equal(iso(status.nextSwitchAt), '2026-10-01T04:00:00.000Z');
  assert.equal(status.peakWindowsUtc.length, 2);
});

test('the helpers and the prices agree on peak for every quarter hour of a week', () => {
  const start = Date.parse('2026-10-19T00:00:00.000Z');
  const end = start + 7 * 24 * HOUR_MS;
  const segments = deepseekPeakSegments(start, end);
  const schedule = deepseekPeakSchedule(start, end);
  assert.equal(schedule.from, '2026-10-19T00:00:00.000Z');
  assert.equal(schedule.to, '2026-10-26T00:00:00.000Z');
  assert.equal(schedule.peakAtStart, false);
  // Two windows on each of five weekdays: twenty switches.
  assert.equal(schedule.switches.length, 20);
  assert.deepEqual(schedule.switches, segments.slice(1).map((segment) => iso(segment.from)));
  let checked = 0;
  // Off the quarter hour by seven minutes and a few seconds, so the sample
  // is not only whole hours.
  for (let at = start + 7 * 60_000 + 13_000; at < end; at += 15 * 60_000) {
    const priced = deepseekPriceFor({ model: 'deepseek-v4-pro', at: new Date(at), currency: 'CNY' }).peak;
    const segment = segments.find((entry) => at >= entry.from.getTime() && at < entry.to.getTime());
    assert.equal(segment.peak, priced, new Date(at).toISOString());
    assert.equal(deepseekPeakStatus(at).peak, priced, new Date(at).toISOString());
    const switchesBefore = schedule.switches.filter((entry) => Date.parse(entry) <= at).length;
    assert.equal(switchesBefore % 2 === 1 ? !schedule.peakAtStart : schedule.peakAtStart, priced, new Date(at).toISOString());
    checked += 1;
  }
  assert.equal(checked, 7 * 24 * 4);
});

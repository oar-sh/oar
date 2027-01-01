/**
 * The DeepSeek card's peak bar: the reader's local day from 00:00 to 24:00,
 * coloured peak and off-peak, a line at the current time and the wait until
 * the price changes next.
 *
 * The browser holds no copy of DeepSeek's hours. The card brings a schedule
 * of price changes (`peak.schedule`: `{ from, to, peakAtStart, switches }` in
 * ISO time, from shared/deepseek-pricing.mjs on the relay, the rule the
 * turns are priced by); this module cuts the local day out of it. A local
 * day is taken as two instants, so one of 23 or 25 hours and one that lies
 * across two UTC days are drawn as they are.
 *
 * DOM-free up to updateDeepSeekPeakBars and the tick.
 */
import { escapeHtml } from './context-usage-view.mjs';
import { t } from './i18n-core.mjs';

const MINUTE_MS = 60_000;

function validDate(value) {
  const date = value instanceof Date ? value : new Date(value ?? NaN);
  return Number.isNaN(date.getTime()) ? null : date;
}

function zoneFormatter(timeZone) {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23', timeZone,
    });
  } catch {
    return null;
  }
}

/** The wall clock of an instant in the formatter's zone, as if it were UTC. */
function wallClock(formatter, ms) {
  const parts = {};
  for (const part of formatter.formatToParts(new Date(ms))) parts[part.type] = Number(part.value);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/** The instant a wall-clock time (as if UTC) has in the formatter's zone. */
function instantOfWall(formatter, wall) {
  let at = wall - (wallClock(formatter, wall) - wall);
  at = wall - (wallClock(formatter, at) - at);
  return at;
}

/**
 * The local day `now` lies in: its first instant, the next day's first
 * instant, and where the hours 06, 12 and 18 fall. `timeZone` is for tests;
 * the browser leaves it to Intl. Null when the zone or the time is unreadable.
 */
export function localDayOf(now, timeZone = undefined) {
  const date = validDate(now);
  const formatter = zoneFormatter(timeZone);
  if (!date || !formatter) return null;
  const wall = new Date(wallClock(formatter, date.getTime()));
  const midnight = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate());
  const start = instantOfWall(formatter, midnight);
  const end = instantOfWall(formatter, midnight + 24 * 60 * MINUTE_MS);
  if (!(end > start) || date.getTime() < start || date.getTime() >= end) return null;
  const hours = [6, 12, 18].map((hour) => ({ hour, at: instantOfWall(formatter, midnight + hour * 60 * MINUTE_MS) }))
    .filter((mark) => mark.at > start && mark.at < end);
  return { start, end, hours };
}

function readSchedule(schedule) {
  const from = validDate(schedule?.from)?.getTime();
  const to = validDate(schedule?.to)?.getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from)) return null;
  if (typeof schedule.peakAtStart !== 'boolean' || !Array.isArray(schedule.switches)) return null;
  const switches = [];
  for (const entry of schedule.switches) {
    const at = validDate(entry)?.getTime();
    const last = switches.length ? switches[switches.length - 1] : from;
    if (!Number.isFinite(at) || at <= last || at >= to) return null;
    switches.push(at);
  }
  return { from, to, peakAtStart: schedule.peakAtStart, switches };
}

/**
 * The stretch from `from` to `to` (ms) cut at the schedule's price changes:
 * `[{ from, to, peak }]` in ms, or null when the schedule does not cover it.
 */
export function cutPeakSchedule(schedule, from, to) {
  const known = readSchedule(schedule);
  if (!known || !(to > from) || from < known.from || to > known.to) return null;
  const segments = [];
  let peak = known.peakAtStart;
  let segmentStart = from;
  for (const at of known.switches) {
    if (at <= from) {
      peak = !peak;
      continue;
    }
    if (at >= to) break;
    segments.push({ from: segmentStart, to: at, peak });
    segmentStart = at;
    peak = !peak;
  }
  segments.push({ from: segmentStart, to, peak });
  return segments;
}

/** "2h 15m", "45m", "2d 15h": a wait in whole minutes, rounded up, at least one. */
export function formatPeakWait(ms) {
  const total = Math.max(1, Math.ceil(Number(ms) / MINUTE_MS));
  if (!Number.isFinite(total)) return '';
  const parts = [
    [Math.floor(total / 1440), (count) => t('providers.deepseek.waitDays', '{count}d', { count })],
    [Math.floor((total % 1440) / 60), (count) => t('providers.deepseek.waitHours', '{count}h', { count })],
    [total % 60, (count) => t('providers.deepseek.waitMinutes', '{count}m', { count })],
  ];
  return parts.filter(([count]) => count > 0).map(([count, text]) => text(count)).join(' ');
}

const percent = (value) => Number((value * 100).toFixed(3));

/**
 * What the bar shows at `now`: the local day's segments with their place on
 * the bar, the marker's place, the period, the next switch and the texts.
 * Null when the card's schedule does not cover the reader's day or names no
 * switch after `now` (a report kept too long): then there is no bar.
 */
export function deepseekPeakBarModel(peak, { now = new Date(), timeZone = undefined } = {}) {
  const date = validDate(now);
  const known = readSchedule(peak?.schedule);
  const day = localDayOf(date, timeZone);
  if (!date || !known || !day) return null;
  const cut = cutPeakSchedule(peak.schedule, day.start, day.end);
  const nowMs = date.getTime();
  const nextSwitchAt = known.switches.find((at) => at > nowMs);
  if (!cut || !nextSwitchAt) return null;
  const span = day.end - day.start;
  const segments = cut.map((segment) => ({
    ...segment,
    left: percent((segment.from - day.start) / span),
    width: percent((segment.to - segment.from) / span),
  }));
  const isPeak = cut.find((segment) => nowMs >= segment.from && nowMs < segment.to).peak;
  const clockFormatter = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
  const clock = (ms) => (ms === day.end ? '24:00' : clockFormatter.format(new Date(ms)));
  const windows = cut.filter((segment) => segment.peak).map((segment) => `${clock(segment.from)}–${clock(segment.to)}`);
  const windowsText = windows.length > 1
    ? t('providers.deepseek.listAnd', '{list} and {last}', { list: windows.slice(0, -1).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })), last: windows[windows.length - 1] })
    : (windows[0] || '');
  const wait = formatPeakWait(nextSwitchAt - nowMs);
  const subtitle = isPeak
    ? t('providers.deepseek.untilOffPeak', '{wait} until off-peak', { wait })
    : t('providers.deepseek.untilPeak', '{wait} until peak', { wait });
  return {
    dayStart: day.start,
    dayEnd: day.end,
    segments,
    marker: percent((nowMs - day.start) / span),
    period: isPeak ? 'peak' : 'off-peak',
    nextSwitchAt,
    subtitle,
    windowsText,
    // What a reader who cannot see the bar gets instead.
    altText: `${isPeak
      ? t('providers.deepseek.peakNowAlt', 'Peak prices now, {subtitle}.', { subtitle })
      : t('providers.deepseek.offPeakNowAlt', 'Off-peak prices now, {subtitle}.', { subtitle })} `
      + (windowsText
        ? t('providers.deepseek.peakHoursToday', 'Peak hours today in your time zone: {windows}.', { windows: windowsText })
        : t('providers.deepseek.noPeakHoursToday', 'No peak hours today in your time zone.')),
    ticks: [
      { label: '00', left: 0 },
      ...day.hours.map((mark) => ({ label: String(mark.hour).padStart(2, '0'), left: percent((mark.at - day.start) / span) })),
      { label: '24', left: 100 },
    ],
  };
}

/**
 * The bar's HTML for a card's `peak`, or '' when there is none to draw. The
 * element keeps the schedule (`data-peak-schedule`), so the minute tick
 * redraws it without the report.
 */
export function renderDeepSeekPeakBarHtml(peak, { now = new Date(), timeZone = undefined } = {}) {
  const model = deepseekPeakBarModel(peak, { now, timeZone });
  if (!model) return '';
  const segments = model.segments.map((segment) => (
    `<span class="plan-usage-peak-seg${segment.peak ? ' plan-usage-peak-seg-peak' : ''}" data-peak="${segment.peak ? 'peak' : 'off-peak'}" style="left:${segment.left}%;width:${segment.width}%"></span>`
  )).join('');
  const ticks = model.ticks.map((tick) => (
    `<span class="plan-usage-peak-tick" style="left:${tick.left}%">${escapeHtml(tick.label)}</span>` // i18n-ignore: markup and CSS
  )).join('');
  const zone = timeZone ? ` data-peak-time-zone="${escapeHtml(timeZone)}"` : '';
  return `<div class="plan-usage-peak" data-deepseek-peak-bar data-peak-period="${model.period}" data-peak-schedule="${escapeHtml(JSON.stringify(peak.schedule))}"${zone}>`
    + `<div class="plan-usage-peak-head"><span class="plan-usage-peak-title">${escapeHtml(model.period === 'peak' ? t('providers.deepseek.peakNow', 'Peak prices now') : t('providers.deepseek.offPeakNow', 'Off-peak prices now'))}</span>`
    + `<span class="plan-usage-peak-subtitle" data-peak-subtitle>${escapeHtml(model.subtitle)}</span></div>`
    + `<div class="plan-usage-peak-track" role="img" aria-label="${escapeHtml(model.altText)}">${segments}`
    + `<span class="plan-usage-peak-now" data-peak-marker style="left:${model.marker}%"></span></div>` // i18n-ignore: markup and CSS
    + `<div class="plan-usage-peak-scale" aria-hidden="true">${ticks}</div>`
    + '<div class="plan-usage-peak-legend" aria-hidden="true">'
    + `<span><span class="plan-usage-peak-swatch plan-usage-peak-swatch-peak"></span>${escapeHtml(t('providers.deepseek.legendPeak', 'Peak'))}</span>`
    + `<span><span class="plan-usage-peak-swatch"></span>${escapeHtml(t('providers.deepseek.legendOffPeak', 'Off-peak'))}</span>`
    + `<span>${escapeHtml(t('providers.deepseek.legendLocalDay', 'Your local day'))}</span></div></div>`;
}

/**
 * Redraw every peak bar under `root` for `now` (marker, wait, and the day
 * itself after midnight). A bar whose schedule no longer covers the day
 * goes. Returns how many bars are left.
 */
export function updateDeepSeekPeakBars(root, { now = new Date() } = {}) {
  let left = 0;
  for (const element of root?.querySelectorAll?.('[data-deepseek-peak-bar]') || []) {
    let schedule = null;
    try {
      schedule = JSON.parse(element.getAttribute('data-peak-schedule') || 'null');
    } catch {
      schedule = null;
    }
    const html = renderDeepSeekPeakBarHtml({ schedule }, { now, timeZone: element.getAttribute('data-peak-time-zone') || undefined });
    if (html) left += 1;
    element.outerHTML = html;
  }
  return left;
}

let tick = null;

/** Stop the minute tick (the modal closed, or another one took its place). */
export function stopDeepSeekPeakBarTick() {
  if (!tick) return;
  // Called bare: a browser's clearTimeout refuses to be another object's method.
  const cancel = tick.clearTimeout;
  cancel(tick.timer);
  tick = null;
}

/**
 * Keep the peak bars under `getRoot()` current while they are on screen: a
 * redraw at each full minute. One tick at a time; it ends itself when no bar
 * is left to draw. `eachMinute(root)` rides the same tick for whatever else
 * in the modal follows the clock, and keeps it going while it returns true.
 * The clock and the timers can be passed in for tests.
 */
export function startDeepSeekPeakBarTick(getRoot, {
  now = () => new Date(),
  setTimeout: schedule = globalThis.setTimeout,
  clearTimeout: cancel = globalThis.clearTimeout,
  eachMinute = null,
} = {}) {
  stopDeepSeekPeakBarTick();
  const own = { timer: null, clearTimeout: cancel };
  const arm = () => {
    own.timer = schedule(() => {
      if (tick !== own) return;
      const root = getRoot();
      const bars = updateDeepSeekPeakBars(root, { now: now() });
      const more = eachMinute ? eachMinute(root) === true : false;
      if (bars > 0 || more) arm();
      else tick = null;
    }, MINUTE_MS - (now().getTime() % MINUTE_MS) + 50);
  };
  tick = own;
  arm();
}

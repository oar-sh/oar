/**
 * Renders the plan-usage ("Check Usage") modal body from the multi-provider
 * payload `/api/usage` returns.
 *
 * Plan-first by design: subscription credits, limits and resets lead, and the
 * token/cost diagnostics sit in collapsed sections underneath. Kept DOM-free so
 * it can be unit tested directly, mirroring `context-usage-view.mjs` — whose
 * bar/table vocabulary this deliberately reuses so the two modals look related.
 */

import { escapeHtml } from './context-usage-view.mjs';
import { activeLocale, fmtDate, fmtFixed, t, tp } from './i18n-core.mjs';
import { CHART_UNITS, CHART_WINDOWS, normalizeChartUnit, normalizeChartWindow, readChartUnit, readChartWindow } from './plan-usage-chart-window.mjs';
import { cardHasTokenFigures, figureIsMoney, figureTokens, figureUnitHtml, meterIsMoney, moneyMarkHtml } from './plan-usage-figure-unit.mjs';
import { sortTabsByLabel } from './tab-strip-fade.mjs';
import { renderDeepSeekPeakBarHtml } from './deepseek-peak-bar.mjs';
import {
  imageUsageBadgesHtml,
  imageUsageCardFacts,
  imageUsageCardMessage,
  normalizeImageSpendState,
  qwenImageUsageCardFacts,
  qwenImageUsageCardMessage,
  renderImageUsageMeterHtml,
  renderQwenImageUsageMeterHtml,
  QWEN_IMAGE_ROW_IDS,
} from './openai-image-spend.mjs';

// common.sep.*: a language sets its own list and label punctuation
// ("a, b", "label: value"); English keeps RC3's.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');
const sepLabel = (label, value) => t('common.sep.label', '{label}: {value}', { label, value });

// Null-prototype so an unrecognized `status`/`source` can only ever miss —
// a plain literal would resolve keys like `constructor` off the prototype and
// stringify a function into a badge.
// Getters: each read gives the text in the page's locale.
const STATUS_BADGES = Object.freeze(Object.defineProperties(Object.create(null), {
  ok: { value: null, enumerable: true },
  partial: { get: () => t('usage.badge.partial', 'Partial'), enumerable: true },
  unavailable: { get: () => t('usage.badge.unavailable', 'Unavailable'), enumerable: true },
  'not-configured': { get: () => t('usage.badge.notConfigured', 'Not configured'), enumerable: true },
  error: { get: () => t('common.status.error', 'Error'), enumerable: true },
}));

const SOURCE_LABELS = Object.freeze(Object.defineProperties(Object.create(null), {
  live: { get: () => t('usage.source.live', 'Live'), enumerable: true },
  cache: { get: () => t('usage.source.cache', 'Cached'), enumerable: true },
  worker: { get: () => t('usage.source.worker', 'From last turn'), enumerable: true },
  manual: { get: () => t('usage.source.manual', 'Estimated'), enumerable: true },
}));

/** Short tab captions; the card keeps the long label ("GitHub Copilot"). */
const TAB_LABELS = Object.freeze(Object.defineProperties(Object.create(null), {
  github: { value: 'Copilot', enumerable: true },
  claude: { value: 'Claude', enumerable: true },
  'claude-cloud': { value: 'Claude Cloud', enumerable: true }, // i18n-ignore: a product name
  cursor: { value: 'Cursor', enumerable: true },
  grok: { value: 'Grok', enumerable: true },
  deepseek: { value: 'DeepSeek', enumerable: true },
  'gemini-plan': { get: () => t('usage.tab.geminiPlan', 'Antigravity'), enumerable: true },
}));

// The composer speaks 'github'/'openai'/… while the usage report keys Copilot as
// 'github'; fold the spellings that mean the same provider onto one id so a
// session's provider can be matched against a card.
const PROVIDER_ALIASES = Object.freeze(Object.assign(Object.create(null), {
  copilot: 'github',
  'github-copilot': 'github',
  'copilot-github': 'github',
  // An image chat's provider: its spend is the 'openai' card's.
  'openai-image': 'openai',
  // An OpenAI API (Codex engine) chat: its cost is on the openai-api card.
  'openai-codex': 'openai-api',
}));

/** @returns {string} the canonical usage-card id for a provider spelling. */
export function normalizeUsageProvider(value) {
  const key = String(value ?? '').trim().toLowerCase();
  if (!key) return '';
  return PROVIDER_ALIASES[key] || key;
}

/**
 * Which tab opens selected: the requested provider when it has a card (so a
 * Claude session lands on Claude), otherwise the first card — 'openai' sessions
 * have no card of their own and must not open onto an empty modal.
 */
export function resolveActiveUsageProvider(providers, activeProvider = '') {
  const ids = (Array.isArray(providers) ? providers : [])
    .filter(Boolean)
    .map((card) => normalizeUsageProvider(card.provider));
  const wanted = normalizeUsageProvider(activeProvider);
  if (wanted && ids.includes(wanted)) return wanted;
  return ids[0] || '';
}

function toNullableNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Green → amber → red, matching the composer's context-usage indicator ramp. */
export function utilizationColor(utilization) {
  const value = toNullableNumber(utilization);
  if (value === null) return '#6e7681';
  if (value >= 90) return '#f85149';
  if (value >= 75) return '#e3b341';
  if (value >= 50) return '#d29922';
  return '#3fb950';
}

// 999, 12.3k, 4.6M, 1.2B, as the server's formatTokenCount (plan-usage-tokens.mjs).
function formatTokens(n) {
  const abs = Math.abs(n);
  const scaled = (divisor, suffix) => `${(n / divisor).toFixed(1).replace(/\.0$/, '')}${suffix}`;
  if (abs < 1000) return String(Math.round(n));
  if (abs < 999_950) return scaled(1000, 'k');
  if (abs < 999_950_000) return scaled(1_000_000, 'M');
  return scaled(1_000_000_000, 'B');
}

export function formatAmount(value, unit) {
  const n = toNullableNumber(value);
  if (n === null) return null;
  if (unit === 'tokens') return formatTokens(n);
  if (unit === 'usd' || unit === 'cny') {
    const rounded = Math.round(n * 100) / 100;
    return `${rounded < 0 ? '-' : ''}${unit === 'cny' ? '¥' : '$'}${Math.abs(rounded).toFixed(2)}`;
  }
  if (unit === 'percent') return `${Math.round(n * 10) / 10}%`;
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${fmtFixed(n / 1_000_000, 1)}M`;
  if (abs >= 10_000) return `${fmtFixed(n / 1000, 1)}k`;
  return String(Math.round(n * 100) / 100);
}

/**
 * @param {object} [options]
 * @param {boolean} [options.expiry] the date is when the allowance ends for
 *   good (a credit), so it reads "expires …" instead of "resets …"
 */
export function formatResetCountdown(resetAt, now = new Date(), { expiry = false } = {}) {
  const parts = resetCountdownParts(resetAt, now);
  if (!parts) return null;
  if (parts.kind === 'now') return expiry ? t('usage.reset.expired', 'expired') : t('usage.reset.now', 'resets now');
  if (parts.kind === 'in') {
    return expiry ? t('usage.reset.expiresIn', 'expires in {time}', { time: parts.time }) : t('usage.reset.in', 'resets in {time}', { time: parts.time });
  }
  return expiry ? t('usage.reset.expiresOn', 'expires {date}', { date: parts.date }) : t('usage.reset.on', 'resets {date}', { date: parts.date });
}

/** How far off a reset is: { kind: 'now' } | { kind: 'in', time: '3 h 5 min' } | { kind: 'on', date: '2026-01-31' }, or null. */
function resetCountdownParts(resetAt, now = new Date()) {
  if (!resetAt) return null;
  const target = new Date(resetAt);
  if (Number.isNaN(target.getTime())) return null;
  const reference = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const diffMs = target.getTime() - reference.getTime();
  if (diffMs <= 0) return { kind: 'now' };
  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 60) return { kind: 'in', time: t('usage.duration.minutes', '{minutes} min', { minutes: Math.max(1, minutes) }) };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const remainderMinutes = minutes % 60;
    return { kind: 'in', time: remainderMinutes ? t('usage.duration.hoursMinutes', '{hours} h {minutes} min', { hours, minutes: remainderMinutes }) : t('usage.duration.hours', '{hours} h', { hours }) };
  }
  const days = Math.floor(hours / 24);
  if (days <= 14) {
    const remainderHours = hours % 24;
    return { kind: 'in', time: remainderHours ? t('usage.duration.daysHours', '{days} d {hours} h', { days, hours: remainderHours }) : t('usage.duration.days', '{days} d', { days }) };
  }
  return { kind: 'on', date: target.toISOString().slice(0, 10) };
}

/**
 * The headline under a meter label: what is left, out of what, and how it was
 * derived. Providers that only report a percentage get just the percentage.
 */
export function meterSummaryText(meter) {
  if (!meter || typeof meter !== 'object') return '';
  if (meter.unlimited) return t('usage.meter.unlimited', 'Unlimited');
  const unit = meter.unit || 'credits';
  const used = formatAmount(meter.used, unit);
  const allowance = formatAmount(meter.allowance, unit);
  const remaining = formatAmount(meter.remaining, unit);
  const utilization = toNullableNumber(meter.utilization);

  if (allowance !== null && used !== null) {
    const parts = [t('usage.meter.usedOf', '{used} of {allowance} used', { used, allowance })];
    if (remaining !== null) {
      const remainingNumber = toNullableNumber(meter.remaining);
      // Overage reads as a magnitude ("9989 over"), not a signed value.
      parts.push(remainingNumber < 0
        ? t('usage.meter.over', '{amount} over', { amount: formatAmount(Math.abs(remainingNumber), unit) })
        : t('usage.meter.left', '{amount} left', { amount: remaining }));
    }
    return parts.join(' · ');
  }
  if (remaining !== null && allowance !== null) return t('usage.meter.leftOf', '{remaining} of {allowance} left', { remaining, allowance });
  if (used !== null) return t('usage.meter.used', '{amount} used', { amount: used });
  if (utilization !== null) return t('usage.meter.percentUsed', '{percent}% used', { percent: Math.round(utilization * 10) / 10 });
  return '';
}

function renderMeter(meter, now, unit) {
  const utilization = toNullableNumber(meter.utilization);
  const width = meter.unlimited ? 100 : Math.max(0, Math.min(100, utilization ?? 0));
  const color = meter.unlimited ? '#3fb950' : utilizationColor(utilization);
  const summary = meterSummaryText(meter);
  const countdown = formatResetCountdown(meter.resetAt, now, { expiry: meter.resetKind === 'expiry' });
  const percentLabel = meter.unlimited
    ? '∞'
    : (utilization === null ? '—' : `${Math.round(utilization)}%`);
  // The provider's own severity word; "normal" is the absence of a warning.
  const severity = String(meter.severity ?? '').trim().toLowerCase();
  const flags = [
    meter.estimated ? `<span class="plan-usage-flag">${escapeHtml(t('usage.meter.estimated', 'estimated'))}</span>` : '',
    severity && severity !== 'normal'
      ? `<span class="plan-usage-flag plan-usage-flag-severity" data-severity="${escapeHtml(severity)}">${escapeHtml(severity.replace(/[_-]+/g, ' '))}</span>`
      : '',
    meterIsMoney(meter) ? moneyMarkHtml(unit) : '',
  ].filter(Boolean).join('');
  const meta = [summary, countdown].filter(Boolean).join(' · ');

  return `
    <div class="plan-usage-meter plan-usage-meter-${escapeHtml(meter.emphasis || 'primary')}" data-meter-id="${escapeHtml(meter.id)}">
      <div class="plan-usage-meter-head">
        <span class="plan-usage-meter-label">${escapeHtml(meter.label)}${flags}</span>
        <span class="plan-usage-meter-pct">${escapeHtml(percentLabel)}</span>
      </div>
      <div class="plan-usage-bar" role="img" aria-label="${escapeHtml(t('usage.meter.barAria', '{label}: {percent} used', { label: meter.label, percent: percentLabel }))}">
        <span class="plan-usage-bar-fill${utilization === null && !meter.unlimited ? ' plan-usage-bar-unknown' : ''}" style="width:${width}%;background:${color}"></span>
      </div>
      ${meta ? `<div class="plan-usage-meter-meta">${escapeHtml(meta)}</div>` : ''}
      ${meter.note ? `<div class="plan-usage-meter-note">${escapeHtml(meter.note)}</div>` : ''}
    </div>
  `;
}

// The theme's series colours (index.html --plan-usage-series-1 to -8).
const SERIES_COLORS = 8;

/**
 * A chart from `buildChart` data: stacked `columns` (one per item, e.g. a
 * day), horizontal stacked `bars` (one per item, e.g. a model, each as long
 * as its total against the largest), or a `share` (one item, e.g. a window,
 * drawn as one line cut into its series, with a list of each part's amount
 * and share), drawn with plain HTML and CSS. Colours come from the theme's series variables (fixed
 * order, so a series keeps its colour between reads); every item has a text
 * equivalent as its label, a tooltip on hover, focus or tap, and the chart
 * has a legend for more than one series and a table view of the same data.
 */
function renderChart(chart, shown = {}) {
  const series = Array.isArray(chart?.series) ? chart.series.filter((entry) => entry && entry.key) : [];
  const items = Array.isArray(chart?.items) ? chart.items.filter((entry) => entry && entry.key) : [];
  if (!series.length || !items.length) return '';
  const unit = chart.unit || 'credits';
  // Money under a cent keeps four decimals, as the card's estimates do.
  const amount = (value) => {
    const n = toNullableNumber(value) ?? 0;
    if ((unit === 'usd' || unit === 'cny') && n !== 0 && Math.abs(n) < 0.01) {
      return `${n < 0 ? '-' : ''}${unit === 'cny' ? '¥' : '$'}${Math.abs(n).toFixed(4)}`;
    }
    if (unit === 'tokens') return t('usage.chart.tokens', '{amount} tokens', { amount: formatTokens(n) });
    return formatAmount(n, unit) ?? '0';
  };
  const valueOf = (item, key) => Math.max(0, toNullableNumber(item.values?.[key]) ?? 0);
  const totalOf = (item) => series.reduce((sum, entry) => sum + valueOf(item, entry.key), 0);
  // Eight series colours in a fixed order; "other" and anything past the eighth are grey.
  const colorKeys = series.map((entry) => entry.key);
  const seriesColor = (index) => (colorKeys[index] === 'other' || index >= SERIES_COLORS
    ? 'var(--plan-usage-series-other)'
    : `var(--plan-usage-series-${index + 1})`);
  const partsText = (item) => {
    const total = totalOf(item);
    return sepList(series
      .map((entry) => ({ entry, value: valueOf(item, entry.key) }))
      .filter(({ value }) => value > 0)
      .map(({ entry, value }) => `${entry.label} ${amount(value)}${series.length > 1 && total > 0 ? ` (${Math.round((value / total) * 100)}%)` : ''}`));
  };
  const itemText = (item) => {
    const total = totalOf(item);
    if (total <= 0) return t('usage.chart.nothing', '{label}: nothing', { label: item.label });
    const parts = series.length > 1 ? partsText(item) : '';
    return sepLabel(item.label, `${amount(total)}${parts ? ` (${parts})` : ''}`);
  };
  const max = Math.max(0, ...items.map(totalOf));
  // A column's tooltip opens towards the chart's middle in its first and
  // last fifth (index.html), so it stays on screen at any column count.
  const edge = Math.ceil(items.length * 0.2);
  const columnEdge = (index) => {
    if (index < edge) return ' plan-usage-chart-col-start';
    return index >= items.length - edge ? ' plan-usage-chart-col-end' : '';
  };
  // Every column and every bar against the largest, so their lengths compare.
  const segments = (item, dimension) => series.map((entry, index) => {
    const value = valueOf(item, entry.key);
    if (value <= 0) return '';
    const share = max > 0 ? (value / max) * 100 : 0;
    return `<span class="plan-usage-chart-seg" data-series="${escapeHtml(entry.key)}" style="${dimension}:${share.toFixed(2)}%;background:${seriesColor(index)}" title="${escapeHtml(`${entry.label} ${amount(value)}`)}"></span>`;
  }).join('');

  if (chart.kind === 'share') return renderShareChart(chart, { series, item: items[0], amount, valueOf, seriesColor, windowAttrs: chartShownAttrs(chart, shown) });

  const columnsStyle = `--plan-usage-columns:${items.length}`;
  const plot = chart.kind === 'bars'
    ? `<div class="plan-usage-chart-bars">${items.map((item) => `
        <div class="plan-usage-chart-row" tabindex="0" aria-label="${escapeHtml(itemText(item))}">
          <span class="plan-usage-chart-row-label">${escapeHtml(item.label)}</span>
          <span class="plan-usage-chart-bar" aria-hidden="true">${segments(item, 'width')}</span>
          <span class="plan-usage-chart-row-value">${escapeHtml(amount(totalOf(item)))}</span>
          <span class="plan-usage-chart-tip" role="tooltip">${escapeHtml(itemText(item))}</span>
        </div>`).join('')}</div>`
    : `<div class="plan-usage-chart-columns" style="${columnsStyle}">${items.map((item, index) => `
        <div class="plan-usage-chart-col${totalOf(item) > 0 ? '' : ' plan-usage-chart-col-empty'}${columnEdge(index)}" tabindex="0" aria-label="${escapeHtml(itemText(item))}" data-item="${escapeHtml(item.key)}">
          <span class="plan-usage-chart-stack" aria-hidden="true">${segments(item, 'height')}</span>
          <span class="plan-usage-chart-tip" role="tooltip">${escapeHtml(itemText(item))}</span>
        </div>`).join('')}
        <span class="plan-usage-chart-axis" aria-hidden="true">${axisLabels(items).map((label) => `<span>${escapeHtml(label)}</span>`).join('')}</span>
      </div>`;

  // A columns chart says its peak day and its total in words above the plot,
  // and its legend gives each series' total, so a narrow screen has the
  // figures without a tooltip; a series with nothing in the window is left out.
  const columns = chart.kind !== 'bars';
  const seriesTotal = (entry) => items.reduce((sum, item) => sum + valueOf(item, entry.key), 0);
  const peakItem = columns ? items.reduce((best, item) => (totalOf(item) > totalOf(best) ? item : best), items[0]) : null;
  const scale = columns && max > 0
    ? `<div class="plan-usage-chart-scale"><span>${escapeHtml(t('usage.chart.peak', 'Peak {amount} · {label}', { amount: amount(max), label: peakItem.label }))}</span><span>${escapeHtml(t('usage.chart.total', 'Total {amount}', { amount: amount(items.reduce((sum, item) => sum + totalOf(item), 0)) }))}</span></div>`
    : '';
  const legendEntries = series
    .map((entry, index) => ({ entry, index, total: seriesTotal(entry) }))
    .filter((part) => !columns || part.total > 0);
  const legend = series.length > 1
    ? `<ul class="plan-usage-chart-legend">${legendEntries.map(({ entry, index, total }) => `<li><span class="plan-usage-chart-swatch" style="background:${seriesColor(index)}" aria-hidden="true"></span>${escapeHtml(entry.label)}${columns ? `<span class="plan-usage-chart-legend-value">${escapeHtml(amount(total))}</span>` : ''}</li>`).join('')}</ul>` // i18n-ignore: markup, not text
    : '';
  const table = `
    <details class="plan-usage-chart-table">
      <summary>${escapeHtml(t('usage.chart.asTable', 'As a table'))}</summary>
      <table class="plan-usage-detail-table">
        <thead><tr><th scope="col"></th>${series.map((entry) => `<th scope="col">${escapeHtml(entry.label)}</th>`).join('')}${series.length > 1 ? `<th scope="col">${escapeHtml(t('usage.chart.totalHead', 'Total'))}</th>` : ''}</tr></thead>
        <tbody>${items.filter((item) => totalOf(item) > 0).map((item) => `<tr><th scope="row">${escapeHtml(item.label)}</th>${series.map((entry) => `<td class="plan-usage-detail-value">${escapeHtml(amount(valueOf(item, entry.key)))}</td>`).join('')}${series.length > 1 ? `<td class="plan-usage-detail-value">${escapeHtml(amount(totalOf(item)))}</td>` : ''}</tr>`).join('')}</tbody>
      </table>
    </details>`;
  const windowAttrs = chartShownAttrs(chart, shown);
  return `
    <figure class="plan-usage-chart plan-usage-chart-kind-${chart.kind === 'bars' ? 'bars' : 'columns'}" data-chart-id="${escapeHtml(chart.id)}" role="group" aria-label="${escapeHtml(chart.label)}"${windowAttrs}>
      <figcaption class="plan-usage-chart-head">
        <span class="plan-usage-chart-label">${escapeHtml(chart.label)}</span>
        ${chart.summary ? `<span class="plan-usage-chart-summary">${escapeHtml(chart.summary)}</span>` : ''}
      </figcaption>
      ${scale}
      ${plot}
      ${legend}
      ${chart.note ? `<div class="plan-usage-meter-note">${escapeHtml(chart.note)}</div>` : ''}
      ${table}
    </figure>
  `;
}

/** The axis under the columns: the first, the middle and the last item's label (two when there are fewer than five). */
function axisLabels(items) {
  if (items.length < 5) return [items[0].label, items[items.length - 1].label];
  return [items[0].label, items[Math.floor((items.length - 1) / 2)].label, items[items.length - 1].label];
}

/**
 * One of the card's 7, 30 and 90 days charts is hidden unless its window is
 * picked, and a money chart with a token twin (`mode` 'cost') or that twin
 * (`mode` 'tokens') unless its unit is.
 */
function chartShownAttrs(chart, { chartWindow = null, mode = null, chartUnit = null }) {
  const windowDays = normalizeChartWindow(chart?.windowDays);
  const shown = (windowDays === null || windowDays === chartWindow) && (mode === null || mode === chartUnit);
  return `${windowDays === null ? '' : ` data-window="${windowDays}"`}${mode === null ? '' : ` data-unit="${mode}"`}${shown ? '' : ' hidden'}`;
}

/** "46%", or "<1%" for a part too small to round to one. */
function shareText(value, total) {
  if (!(total > 0) || !(value > 0)) return '0%';
  const percent = (value / total) * 100;
  return percent < 1 ? '<1%' : `${Math.round(percent)}%`;
}

/**
 * A `share` chart: one line cut into the item's series, each part as long as
 * its value and in its series' colour (the same as in the daily chart above
 * it), largest first with "other" last; below it a list of the parts with
 * their amount and share, which is also the legend. The parts' names,
 * amounts and shares are the line's accessible name and each part's tooltip.
 */
function renderShareChart(chart, { series, item, amount, valueOf, seriesColor, windowAttrs }) {
  const parts = series
    .map((entry, index) => ({ entry, index, value: valueOf(item, entry.key) }))
    .filter((part) => part.value > 0)
    .sort((a, b) => (a.entry.key === 'other') - (b.entry.key === 'other') || b.value - a.value || a.index - b.index);
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  if (!(total > 0)) return '';
  const partText = (part) => `${part.entry.label} ${amount(part.value)} (${shareText(part.value, total)})`;
  const strip = `<div class="plan-usage-chart-strip" role="img" aria-label="${escapeHtml(`${item.label}: ${amount(total)}; ${parts.map(partText).join(', ')}`)}">${parts.map((part) => `<span class="plan-usage-chart-seg" data-series="${escapeHtml(part.entry.key)}" style="width:${((part.value / total) * 100).toFixed(2)}%;background:${seriesColor(part.index)}" title="${escapeHtml(partText(part))}"></span>`).join('')}</div>`;
  const list = `<ul class="plan-usage-chart-share-list">${parts.map((part) => `
      <li data-series="${escapeHtml(part.entry.key)}"><span class="plan-usage-chart-swatch" style="background:${seriesColor(part.index)}" aria-hidden="true"></span><span class="plan-usage-chart-share-name">${escapeHtml(part.entry.label)}</span><span class="plan-usage-chart-share-value">${escapeHtml(amount(part.value))}</span><span class="plan-usage-chart-share-pct">${escapeHtml(shareText(part.value, total))}</span></li>`).join('')}</ul>`; // i18n-ignore: markup, not text
  const table = `
    <details class="plan-usage-chart-table">
      <summary>${escapeHtml(t('usage.chart.asTable', 'As a table'))}</summary>
      <table class="plan-usage-detail-table">
        <thead><tr><th scope="col"></th><th scope="col">${escapeHtml(item.label)}</th><th scope="col">${escapeHtml(t('usage.chart.share', 'Share'))}</th></tr></thead>
        <tbody>${parts.map((part) => `<tr><th scope="row">${escapeHtml(part.entry.label)}</th><td class="plan-usage-detail-value">${escapeHtml(amount(part.value))}</td><td class="plan-usage-detail-value">${escapeHtml(shareText(part.value, total))}</td></tr>`).join('')}<tr><th scope="row">${escapeHtml(t('usage.chart.totalHead', 'Total'))}</th><td class="plan-usage-detail-value">${escapeHtml(amount(total))}</td><td class="plan-usage-detail-value">100%</td></tr></tbody>
      </table>
    </details>`;
  return `
    <figure class="plan-usage-chart plan-usage-chart-kind-share" data-chart-id="${escapeHtml(chart.id)}" role="group" aria-label="${escapeHtml(chart.label)}"${windowAttrs}>
      <figcaption class="plan-usage-chart-head">
        <span class="plan-usage-chart-label">${escapeHtml(chart.label)}</span>
        ${chart.summary ? `<span class="plan-usage-chart-summary">${escapeHtml(chart.summary)}</span>` : ''}
      </figcaption>
      ${strip}
      ${list}
      ${chart.note ? `<div class="plan-usage-meter-note">${escapeHtml(chart.note)}</div>` : ''}
      ${table}
    </figure>
  `;
}

/**
 * A card's charts. When some come in windows (7, 30 and 90 days), a picker
 * (native radios, plan-usage-chart-window.mjs) goes above them and only the
 * picked window's charts show; a window without any says so instead (with
 * nothing to chart: no turns, or turns without a cost on a cost tab), so a
 * longer one can be picked. Charts without a window always show.
 *
 * A card with money charts gets the Cost / Tokens switch beside the picker:
 * every money chart is drawn with its token twin (`chart.tokens`), and the
 * switch shows one of the two. A money chart without a twin stays in both
 * modes; the image tab's (`chart.tokensNote`) says so in Tokens mode.
 * The switch also flips the card's figures outside the charts
 * (plan-usage-figure-unit.mjs), so a card with such figures (`figures`) has
 * it even without a chart.
 */
function renderCharts(charts, { chartWindow, chartUnit, panelId, figures = false }) {
  if (!charts.length && !figures) return '';
  const windowed = new Set(charts.map((chart) => normalizeChartWindow(chart?.windowDays)).filter((days) => days !== null));
  const unitNote = charts.find((chart) => chart?.tokensNote)?.tokensNote || '';
  const switched = figures || !!unitNote || charts.some((chart) => chart?.tokens);
  if (!windowed.size && !switched) return charts.map((chart) => renderChart(chart)).join('');
  const picked = normalizeChartWindow(chartWindow) ?? readChartWindow();
  const unit = switched ? normalizeChartUnit(chartUnit) ?? readChartUnit() : null;
  const picker = windowed.size ? `
    <fieldset class="plan-usage-chart-window">
      <legend class="plan-usage-chart-window-legend">${escapeHtml(t('usage.chart.window', 'Window'))}</legend>
      ${CHART_WINDOWS.map((days) => `<label><input type="radio" name="plan-usage-chart-window-${escapeHtml(panelId)}" value="${days}"${days === picked ? ' checked' : ''}><span>${escapeHtml(tp('usage.chart.days', { other: '{count} days' }, { count: days }))}</span></label>`).join('')}
    </fieldset>` : '';
  const controls = switched ? `
    <div class="plan-usage-chart-controls">
      <fieldset class="plan-usage-chart-unit">
        <legend class="plan-usage-chart-window-legend">${escapeHtml(t('usage.chart.show', 'Charts show'))}</legend>
        ${CHART_UNITS.map((value) => `<label><input type="radio" name="plan-usage-chart-unit-${escapeHtml(panelId)}" value="${value}"${value === unit ? ' checked' : ''}><span>${escapeHtml(value === 'tokens' ? t('usage.chart.unitTokens', 'Tokens') : t('usage.chart.unitCost', 'Cost'))}</span></label>`).join('')}
      </fieldset>${picker}
    </div>
    ${unitNote ? `<div class="plan-usage-chart-unit-note plan-usage-meter-note" data-unit="tokens"${unit === 'tokens' ? '' : ' hidden'}>${escapeHtml(unitNote)}</div>` : ''}` : picker;
  const empty = windowed.size ? CHART_WINDOWS.filter((days) => !windowed.has(days))
    .map((days) => `<div class="plan-usage-chart-empty plan-usage-meter-note" data-window="${days}"${days === picked ? '' : ' hidden'}>${escapeHtml(tp('usage.chart.empty', { other: 'Nothing to chart in the last {count} days.' }, { count: days }))}</div>`)
    .join('') : '';
  const drawn = charts.map((chart) => (chart?.tokens
    ? `${renderChart(chart, { chartWindow: picked, mode: 'cost', chartUnit: unit })}${renderChart(chart.tokens, { chartWindow: picked, mode: 'tokens', chartUnit: unit })}`
    : renderChart(chart, { chartWindow: picked }))).join('');
  return `
    <div class="plan-usage-charts" data-chart-window="${picked}"${switched ? ` data-chart-unit="${unit}"` : ''}>
      ${controls}
      ${drawn}
      ${empty}
    </div>`;
}

// A figure's hint: the token twin's own beside it when it has one (alone,
// for Tokens mode, under a figure without a hint).
function renderFigureHint(hint, twin, unit, className) {
  if (twin?.hint && twin.hint !== hint) {
    const both = figureUnitHtml(hint, twin.hint, unit, { className });
    return hint ? both : both.slice(both.indexOf('</span>') + '</span>'.length);
  }
  return hint ? `<span class="${className}">${escapeHtml(hint)}</span>` : '';
}

function renderDetailSection(section, unit) {
  const parts = (value) => String(value).split(' · ').map((part) => `<span class="plan-usage-detail-part">${escapeHtml(part)}</span>`).join(' · ');
  const rows = section.rows.map((row) => {
    const twin = figureTokens(row);
    const value = twin ? figureUnitHtml(row.value, twin.value, unit, { render: parts }) : `${parts(row.value)}${figureIsMoney(row) ? moneyMarkHtml(unit) : ''}`;
    return `
    <tr${row.title ? ` title="${escapeHtml(row.title)}"` : ''}>
      <td class="plan-usage-detail-label">${escapeHtml(row.label)}${renderFigureHint(row.hint, twin, unit, 'plan-usage-detail-hint')}</td>
      <td class="plan-usage-detail-value">${value}</td>
    </tr>
  `;
  }).join('');
  return `
    <details class="plan-usage-details" data-section-id="${escapeHtml(section.id)}"${section.open ? ' open' : ''}>
      <summary>${escapeHtml(section.label)}</summary>
      ${section.note ? `<div class="plan-usage-detail-note">${escapeHtml(section.note)}</div>` : ''}
      <table class="plan-usage-detail-table"><tbody>${rows}</tbody></table>
    </details>
  `;
}

/**
 * Hours of the day the card note names, shown in the reader's own time zone.
 * `utcRanges` are `[start, end)` whole hours in UTC; the day is `now`'s, so
 * daylight-saving time is the reader's current one. "03:00–06:00 and
 * 08:00–12:00 in your time zone" for `[[1, 4], [6, 10]]` read in Berlin in
 * summer. `timeZone` is for tests; the browser leaves it to Intl.
 */
export function formatLocalHourRanges(utcRanges, { now = new Date(), timeZone = undefined } = {}) {
  if (!Array.isArray(utcRanges) || !utcRanges.length) return null;
  let formatter;
  try {
    const options = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(timeZone ? { timeZone } : {}) };
    // RC3 printed en-GB here; an English UI keeps it.
    if (activeLocale() === 'en') formatter = new Intl.DateTimeFormat('en-GB', options);
    else {
      fmtDate(new Date(0), options);
      formatter = { format: (date) => fmtDate(date, options) };
    }
  } catch {
    return null;
  }
  const day = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const clock = (hour) => formatter.format(new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), hour, 0, 0)));
  const parts = [];
  for (const range of utcRanges) {
    if (!Array.isArray(range) || range.length !== 2) return null;
    const start = Number(range[0]);
    const end = Number(range[1]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 24 || start >= end) return null;
    parts.push(`${clock(start)}–${clock(end)}`);
  }
  const joined = parts.length > 1 ? t('usage.hours.and', '{list} and {last}', { list: parts.slice(0, -1).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })), last: parts[parts.length - 1] }) : parts[0];
  return t('usage.hours.local', '{hours} in your time zone', { hours: joined });
}

/** The note's text with its UTC hours replaced by the reader's local ones, when it names any. */
function noteTextForReader(note, { now, timeZone } = {}) {
  const text = String(note?.text ?? '').trim();
  const utcText = String(note?.hours?.utcText ?? '').trim();
  if (!text || !utcText || !text.includes(utcText)) return text;
  const local = formatLocalHourRanges(note.hours.utcRanges, { now, timeZone });
  return local ? text.split(utcText).join(local) : text;
}

/**
 * A note that is a figure (buildCardNote's label and value): one row of the
 * card's figures, the hint under the label, the whole sentence as its title.
 */
function renderFact(note, unit) {
  const hint = String(note?.hint ?? '').trim();
  const twin = figureTokens(note);
  const value = twin ? figureUnitHtml(note.value, twin.value, unit) : `${escapeHtml(note.value)}${figureIsMoney(note) ? moneyMarkHtml(unit) : ''}`;
  return `<div class="plan-usage-fact" data-note-id="${escapeHtml(note?.id ?? '')}" title="${escapeHtml(String(note?.text ?? '').trim())}">`
    + `<dt>${escapeHtml(note.label)}${renderFigureHint(hint, twin, unit, 'plan-usage-fact-hint')}</dt>`
    + `<dd>${value}</dd></div>`;
}

const isFactNote = (note) => Boolean(String(note?.label ?? '').trim() && String(note?.value ?? '').trim());

function renderNote(note, { now, timeZone } = {}) {
  const text = noteTextForReader(note, { now, timeZone });
  if (!text) return '';
  const url = String(note?.link?.url ?? '').trim();
  const label = String(note?.link?.label ?? '').trim();
  // Same rule as the server's: only an absolute https link becomes an href.
  const link = label && /^https:\/\//i.test(url)
    ? ` <a class="plan-usage-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
    : '';
  // The UTC wording stays on the element for a reader who wants it.
  const utcTitle = note?.hours?.utcText && text !== String(note.text ?? '').trim()
    ? ` title="${escapeHtml(String(note.text).trim())}"`
    : '';
  return `<div class="plan-usage-detail-note plan-usage-note" data-note-id="${escapeHtml(note?.id ?? '')}"${utcTitle}>${escapeHtml(text)}${link}</div>`;
}

/**
 * The signed-in account under the card title. Three distinct states, because
 * "we could not ask" must not be drawn as "you are logged out": no `account`
 * key renders nothing at all, `{loggedIn:false}` says so, anything else shows
 * whatever identity we have.
 */
function renderAccountLine(account) {
  if (!account || typeof account !== 'object') return '';
  if (account.loggedIn === false) {
    return `<span class="plan-usage-account plan-usage-account-signed-out">${escapeHtml(t('usage.account.signedOut', 'Not logged in'))}</span>`;
  }
  const parts = [account.email, account.plan]
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
  if (!parts.length) {
    return account.loggedIn === true
      ? `<span class="plan-usage-account">${escapeHtml(t('usage.account.signedIn', 'Logged in'))}</span>`
      : '';
  }
  return `<span class="plan-usage-account">${parts.map(escapeHtml).join(' · ')}</span>`;
}

// The figures of the OpenAI images card the spend state draws (the relay's
// own ones of the same things give way).
const IMAGE_SPEND_FACT_IDS = new Set(['openai-images-today', 'openai-images-month', 'openai-images-override']);

function shownQwenSpend(card, imageSpend) {
  const qwen = imageSpend?.qwen;
  if (!qwen) return null;
  const hasRow = [...(Array.isArray(card.meters) ? card.meters : []), ...(Array.isArray(card.notes) ? card.notes : [])]
    .some((entry) => String(entry?.id || '').startsWith('qwen-images-'));
  return hasRow || qwen.monthUsd > 0 || qwen.spentUsd > 0 || qwen.reservedUsd > 0 ? qwen : null;
}

// The figure a card's peak bar goes above: the DeepSeek card's spend.
const PEAK_BAR_BEFORE_FACT_ID = 'deepseek-spend';

export { runUsageCardAction } from './plan-usage-actions.mjs';

// A card's buttons (`actions`: { id, label, title, hint, busy, tone }), e.g.
// Gemini's "Check quota now"; plan-usage-actions.mjs runs them on a click
// only. Amber (the toast's warning look) only for tone 'warn'; any other tone
// is the neutral look. `hint` is a visible line beside the button (a title
// tooltip alone never shows on a phone).
function renderCardActions(card) {
  const actions = (Array.isArray(card?.actions) ? card.actions : [])
    .filter((action) => /^[a-z0-9-]+$/.test(String(action?.id || '')) && String(action?.label || '').trim());
  return actions.map((action) => {
    const button = `<button type="button" class="relay-toast-action plan-usage-action${action.tone === 'warn' ? '' : ' plan-usage-action-neutral'}" data-usage-action="${escapeHtml(action.id)}" data-provider="${escapeHtml(card.provider)}"${action.title ? ` title="${escapeHtml(action.title)}"` : ''}${action.busy ? ' disabled aria-busy="true"' : ''}>${escapeHtml(action.label)}</button>`;
    const hint = String(action.hint || '').trim();
    return hint ? `<span class="plan-usage-action-wrap"><span class="plan-usage-action-hint">${escapeHtml(hint)}</span>${button}</span>` : button;
  }).join('');
}

function renderCard(card, now, { active = true, timeZone = undefined, chartWindow = null, chartUnit = null } = {}) {
  // OpenAI images: the spend state (`imageSpend`, live from the socket
  // event too) draws the meter with the cap's 80 % mark, the figures, the
  // badges and the message, in "USD 1.23".
  const imageSpend = card.imageSpend ? normalizeImageSpendState(card.imageSpend) : null;
  // What the figures outside the charts show: the switch's unit.
  const unit = normalizeChartUnit(chartUnit) ?? readChartUnit();
  // Qwen images, against their own cap, are a row of the same card: when the
  // relay's card has one (Qwen set up or booked), or the live state has spend.
  const qwenSpend = shownQwenSpend(card, imageSpend);
  const meters = (Array.isArray(card.meters) ? card.meters : [])
    .filter((meter) => !imageSpend || meter?.id !== 'openai-images-daily-cap')
    .filter((meter) => !qwenSpend || !QWEN_IMAGE_ROW_IDS.includes(meter?.id));
  const charts = Array.isArray(card.charts) ? card.charts.filter(Boolean) : [];
  const details = Array.isArray(card.details) ? card.details : [];
  const allNotes = (Array.isArray(card.notes) ? card.notes.filter(Boolean) : [])
    .filter((note) => !imageSpend || !IMAGE_SPEND_FACT_IDS.has(note?.id))
    .filter((note) => !qwenSpend || !QWEN_IMAGE_ROW_IDS.includes(note?.id));
  // Figures go in one list under the bars; sentences stay notes, and on a
  // card with figures they come last, after the tables, so the numbers read
  // first.
  const facts = [
    ...(imageSpend ? imageUsageCardFacts(imageSpend) : []),
    ...qwenImageUsageCardFacts(qwenSpend),
    ...allNotes.filter(isFactNote),
  ];
  const notes = allNotes.filter((note) => !isFactNote(note));
  const notesHtml = notes.map((note) => renderNote(note, { now, timeZone })).join('');
  // The peak bar (a card with `peak`: DeepSeek) sits near the top: under the
  // balance figures and above the spend figure, which starts a list of its
  // own below the bar; on a card without a spend figure, under all figures.
  const peakHtml = card.peak ? renderDeepSeekPeakBarHtml(card.peak, { now, timeZone }) : '';
  const spendAt = facts.findIndex((fact) => fact?.id === PEAK_BAR_BEFORE_FACT_ID);
  const factGroups = peakHtml && spendAt >= 0 ? [facts.slice(0, spendAt), facts.slice(spendAt)] : [facts, []];
  const factsHtml = (group) => (group.length ? `<dl class="plan-usage-facts">${group.map((fact) => renderFact(fact, unit)).join('')}</dl>` : '');
  const detailsHtml = details.map((section) => renderDetailSection(section, unit)).join('');
  const links = Array.isArray(card.links) ? card.links : [];

  const statusBadge = STATUS_BADGES[card.status];
  const sourceBadge = SOURCE_LABELS[card.source];
  const badges = [
    imageSpend ? imageUsageBadgesHtml(imageSpend) : '',
    card.planName ? `<span class="plan-usage-badge plan-usage-badge-plan">${escapeHtml(card.planName)}</span>` : '',
    statusBadge ? `<span class="plan-usage-badge plan-usage-badge-status">${escapeHtml(statusBadge)}</span>` : '',
    sourceBadge ? `<span class="plan-usage-badge">${escapeHtml(sourceBadge)}</span>` : '',
  ].filter(Boolean).join('');

  const primary = meters.filter((meter) => meter.emphasis !== 'secondary');
  const secondary = meters.filter((meter) => meter.emphasis === 'secondary');

  const metersHtml = `${imageSpend ? renderImageUsageMeterHtml(imageSpend, { markHtml: moneyMarkHtml(unit) }) : ''}${renderQwenImageUsageMeterHtml(qwenSpend, { markHtml: moneyMarkHtml(unit) })}${meters.length
    ? `${primary.map((meter) => renderMeter(meter, now, unit)).join('')}${
      secondary.length
        ? `<div class="plan-usage-secondary">${secondary.map((meter) => renderMeter(meter, now, unit)).join('')}</div>`
        : ''
    }`
    : ''}`;
  const message = imageSpend
    ? [imageUsageCardMessage(imageSpend), qwenImageUsageCardMessage(qwenSpend)].filter(Boolean).join(' ')
    : card.message;

  const capturedLabel = card.capturedAt
    ? escapeHtml(t('usage.card.updated', 'Updated {time} UTC', { time: String(card.capturedAt).replace('T', ' ').slice(0, 16) }))
    : '';

  const panelId = normalizeUsageProvider(card.provider);
  return `
    <section class="plan-usage-card plan-usage-card-${escapeHtml(card.provider)}" data-provider="${escapeHtml(card.provider)}" data-usage-panel="${escapeHtml(panelId)}" data-status="${escapeHtml(card.status)}" role="tabpanel" id="plan-usage-panel-${escapeHtml(panelId)}" aria-labelledby="plan-usage-tab-${escapeHtml(panelId)}" tabindex="0"${active ? '' : ' hidden'}>
      <header class="plan-usage-card-head">
        <span class="plan-usage-card-titles">
          <span class="plan-usage-card-title">${escapeHtml(card.label)}</span>
          ${renderAccountLine(card.account)}
        </span>
        <span class="plan-usage-badges">${badges}</span>
      </header>
      ${message ? `<div class="plan-usage-message">${escapeHtml(message)}</div>` : ''}
      ${metersHtml}
      ${factsHtml(factGroups[0])}${peakHtml}${factsHtml(factGroups[1])}
      ${renderCharts(charts, { chartWindow, chartUnit: unit, panelId, figures: cardHasTokenFigures(card) })}
      ${facts.length ? `${detailsHtml}${notesHtml}` : `${notesHtml}${detailsHtml}`}
      <div class="plan-usage-card-foot">
        ${capturedLabel ? `<span class="plan-usage-captured">${capturedLabel}</span>` : ''}
        ${links.map((link) => `<a class="plan-usage-link" href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.label)}</a>`).join('')}
        ${renderCardActions(card)}
      </div>
    </section>
  `;
}

/**
 * One card alone, for a live redraw in the open modal (the OpenAI images
 * card on a new spend state). `chartWindow`, `chartUnit`: the charts' window
 * and unit, else the ones stored in this browser.
 */
export function renderPlanUsageCardHtml(card, { now = new Date(), active = true, timeZone = undefined, chartWindow = null, chartUnit = null } = {}) {
  return card ? renderCard(card, now, { active, timeZone, chartWindow, chartUnit }) : '';
}

function usageTabLabel(card) {
  const id = normalizeUsageProvider(card.provider);
  return TAB_LABELS[id] || card.label || id;
}

function renderTab(card, activeProvider) {
  const id = normalizeUsageProvider(card.provider);
  const active = id === activeProvider;
  const label = usageTabLabel(card);
  return `<button type="button" class="plan-usage-tab${active ? ' active' : ''}" role="tab" id="plan-usage-tab-${escapeHtml(id)}" aria-controls="plan-usage-panel-${escapeHtml(id)}" aria-selected="${active ? 'true' : 'false'}" tabindex="${active ? '0' : '-1'}" data-usage-tab="${escapeHtml(id)}">${escapeHtml(label)}</button>`;
}

/**
 * @param {object|null} report the `/api/usage` payload
 * @param {object} [options]
 * @param {Date} [options.now] injectable clock so countdowns are testable
 * @param {string} [options.activeProvider] the session's provider; selects its
 *   tab when that provider has a card
 * @param {number} [options.chartWindow] the charts' window (7, 30 or 90);
 *   the one stored in this browser by default, else 30
 * @param {string} [options.chartUnit] what the money charts show ('cost' or
 *   'tokens'); the one stored in this browser by default, else cost
 * @returns {string} modal body HTML, or '' when there is nothing to render
 */
export function renderPlanUsageHtml(report, { now = new Date(), activeProvider = '', timeZone = undefined, chartWindow = null, chartUnit = null } = {}) {
  // Tabs A to Z by their caption; with no chat provider the first one is selected.
  const providers = sortTabsByLabel(Array.isArray(report?.providers) ? report.providers.filter(Boolean) : [], usageTabLabel);
  if (!providers.length) return '';
  const active = resolveActiveUsageProvider(providers, activeProvider);
  const picked = normalizeChartWindow(chartWindow) ?? readChartWindow();
  const unit = normalizeChartUnit(chartUnit) ?? readChartUnit();
  const tabs = providers.map((card) => renderTab(card, active)).join('');
  const cards = providers
    .map((card) => renderCard(card, now, { active: normalizeUsageProvider(card.provider) === active, timeZone, chartWindow: picked, chartUnit: unit }))
    .join('');
  return `<div class="plan-usage"><div class="plan-usage-tab-strip" role="tablist" aria-label="${escapeHtml(t('usage.tabs.aria', 'Usage providers'))}">${tabs}</div>${cards}</div>`;
}

/**
 * `{loggedIn:false}` and "the status call failed" are different answers, so a
 * failure returns null (the card then says nothing) rather than a logged-out
 * claim we cannot back up.
 */
export function claudeAccountFromAuthStatus(payload) {
  const status = payload?.status;
  if (!status || typeof status !== 'object') return null;
  if (status.loggedIn !== true) return { loggedIn: false };
  return {
    loggedIn: true,
    email: status.email || '',
    plan: status.subscriptionType || '',
  };
}

/** Joins the Claude account onto its usage card without mutating the payload. */
export function withClaudeAccount(report, account) {
  if (!account || !Array.isArray(report?.providers)) return report;
  return {
    ...report,
    providers: report.providers.map((card) => (
      card && normalizeUsageProvider(card.provider) === 'claude' ? { ...card, account } : card
    )),
  };
}

/** Subtitle for the modal header: the healthiest available "what matters now" line. */
export function planUsageSubtitle(report) {
  const providers = Array.isArray(report?.providers) ? report.providers.filter(Boolean) : [];
  if (!providers.length) return t('usage.subtitle.none', 'No usage data available');
  // A card without meters may still report a limit (Gemini plan's checked quota).
  const available = providers.filter((card) => (Array.isArray(card.meters) && card.meters.length) || card.limitsReported === true);
  if (!available.length) return t('usage.subtitle.noLimits', 'No plan limits reported yet');
  // A credit's expiry is not a reset: nothing refills on that date.
  const soonest = available
    .flatMap((card) => (Array.isArray(card.meters) ? card.meters : []).map((meter) => (meter?.resetKind === 'expiry' ? null : meter?.resetAt)))
    .filter(Boolean)
    .sort()[0];
  const reporting = tp('usage.subtitle.reporting', { one: '{count} provider reporting', other: '{count} providers reporting' }, { count: available.length });
  const next = resetCountdownParts(soonest);
  if (!next) return reporting;
  const reset = next.kind === 'now' ? t('usage.subtitle.nextResetNow', 'next reset now')
    : next.kind === 'in' ? t('usage.subtitle.nextResetIn', 'next reset in {time}', { time: next.time })
      : t('usage.subtitle.nextResetOn', 'next reset {date}', { date: next.date });
  return `${reporting} · ${reset}`;
}

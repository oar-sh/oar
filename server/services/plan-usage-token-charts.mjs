'use strict';

/**
 * The charts of every Check Usage tab but DeepSeek's (which keeps its own,
 * plan-usage-deepseek.mjs): what the turns on a provider cost or ran per
 * day, and where it went by model, from the token booking's day rows
 * (token-usage-service.mjs `readPeriods`, a group's `days`).
 *
 * Per billing group and per window (7, 30 and 90 relay-local days; the
 * browser shows the one picked), two charts through `buildChart`:
 * - the daily chart, one column per day of the window, oldest first, stacked
 *   by model, every model: the money (`usd`) on the tabs whose turns carry a cost, the
 *   tokens (all four kinds, cache reads included) on the others;
 * - the split, one line over the same window cut into every model, each
 *   part as long as its cost, or its tokens, in the window.
 * The Claude subscription tabs show Claude Code's figure at API prices, said
 * to be not billed; the Gemini plan tab OAR's estimate at Gemini API prices
 * (gemini-plan-cost.mjs), the same way, labelled "estimate, unconfirmed",
 * with the models without a price named. Both charts have the same series, every model of the 90
 * days, largest first, so a model keeps its colour in both and in every
 * window; nothing is folded into "Other models". A window with nothing in it
 * has no charts; a group with nothing in 90 days has none at all.
 *
 * The cost is the one booked per turn (Claude Code's, the provider's, the
 * image price table's): OAR adds no price here. A day without a cost counts
 * 0 in its column, and the note says how many tokens had none.
 *
 * Every money chart also carries its token twin (`tokens`, a chart of the
 * same kind over the same days): the tokens of all four kinds by model, for
 * the card's Cost / Tokens switch. Its series are the money chart's, in that
 * order, then the models that ran tokens without a cost. The image charts
 * have none: an image call has a price and no tokens, and they say so
 * (`tokensNote`).
 */

import { CHART_WINDOW_DAYS, buildChart } from './plan-usage-contract.mjs';
import { MODEL_BRIDGE_PROVIDER_TYPES, modelBridgeProvider } from '../../shared/model-bridge-providers.mjs';
// plan-usage-tokens.mjs imports this module too; both only call each
// other's functions, never at load time.
import { formatTokenCount, ownKeyName } from './plan-usage-tokens.mjs';
import { shiftDay } from './token-usage-service.mjs';
import { fmtUtcDateServer, sepListServer, tServer, tpServer } from '../i18n.mjs';

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN_FIELDS = Object.freeze(['inputTokens', 'outputTokens', 'cacheWriteTokens', 'cacheReadTokens']);

// The tabs whose turns carry a cost; the others chart tokens.
const COST_PROVIDERS = new Set(['claude', 'claude-cloud', 'claude-api', 'grok', 'openai', ...MODEL_BRIDGE_PROVIDER_TYPES, 'openai-codex', 'gemini-plan']);
/** The providers whose charts carry a cost (the parity test's view). */
export function costChartProviders() {
  return new Set(COST_PROVIDERS);
}
// A subscription billed flat: the cost is what the turns would cost at API prices.
const API_PRICE_PROVIDERS = new Set(['claude', 'claude-cloud', 'gemini-plan']);
// Their figure is OAR's estimate: the chart names say how sure it is (the
// English is gemini-plan-cost.mjs's GEMINI_PLAN_ESTIMATE_LABEL).
function estimateLabel(provider, locale) {
  return provider === 'gemini-plan' ? tServer(locale, 'planUsage.tokenCharts.geminiEstimate', 'estimate, unconfirmed') : null;
}
// The tabs that name each model without a price, not only count them.
const NAMED_UNPRICED_PROVIDERS = new Set(['gemini-plan']);
// Product names stay as they are; the one with words in it is a text.
const PROVIDER_NAME = Object.freeze({
  claude: 'Claude Code', // i18n-ignore: product name
  'claude-cloud': 'Claude Code', // i18n-ignore: product name
  'claude-api': 'Claude Code', // i18n-ignore: product name
  github: 'Copilot',
  cursor: 'Cursor',
  grok: 'Grok',
  openai: 'OpenAI',
  ...Object.fromEntries(MODEL_BRIDGE_PROVIDER_TYPES.map((kind) => [kind, modelBridgeProvider(kind).label])),
  'openai-codex': 'OpenAI API',
  'codex-plan': 'Codex',
});
function providerName(provider, locale) {
  if (provider === 'gemini-plan') return tServer(locale, 'planUsage.tokenCharts.provider.geminiPlan', 'Antigravity (Google AI plan)');
  return PROVIDER_NAME[provider] || provider;
}
// What a money chart's figure is, per tab; null for a tab without one.
function figureNote(provider, locale) {
  if (provider === 'claude' || provider === 'claude-cloud') {
    return tServer(locale, 'planUsage.tokenCharts.figure.apiPrices', "Claude Code's figure at API prices; the subscription is billed flat, this is not charged.");
  }
  if (provider === 'claude-api') return tServer(locale, 'planUsage.tokenCharts.figure.claudeApi', "Claude Code's estimate of the turns on this key.");
  if (provider === 'grok') return tServer(locale, 'planUsage.tokenCharts.figure.grok', "The cost Grok's agent reports per turn.");
  if (provider === 'openai') return tServer(locale, 'planUsage.tokenCharts.figure.openaiImage', "OAR's estimate of each image call at OpenAI's prices.");
  if (MODEL_BRIDGE_PROVIDER_TYPES.includes(provider)) {
    return tServer(locale, 'planUsage.tokenCharts.figure.modelBridge', "OAR's estimate of each model call at {provider}'s dated prices.", { provider: modelBridgeProvider(provider).label });
  }
  if (provider === 'gemini-plan') {
    return tServer(locale, 'planUsage.tokenCharts.figure.geminiPlan', "OAR's {estimate}, of each turn at Gemini API prices; the plan is billed flat, this is not charged.", { estimate: estimateLabel(provider, locale) });
  }
  return undefined;
}
// OpenAI images: money with no token equivalent.
const IMAGE_PROVIDER = 'openai';

/** "Oct 29" for a `YYYY-MM-DD` day (a calendar date, no zone). */
function dayLabel(day, locale = 'en') {
  const date = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return day;
  return fmtUtcDateServer(locale, date);
}

const sumOf = (rows, valueOf) => rows.reduce((sum, row) => sum + valueOf(row), 0);
const tokensOf = (row) => TOKEN_FIELDS.reduce((sum, field) => sum + (Number(row[field]) || 0), 0);
const costOf = (row) => Number(row.costUsd) || 0;
const unpricedTokensOf = (row) => (row.costUsd === null || row.costUsd === undefined ? tokensOf(row) : Number(row.unknownCostTokens) || 0);

/**
 * "Without a price: a (1.2k tokens), b (300 tokens)." for the models of
 * `rows` booked as cost unknown; '' for none. A day before the estimates
 * began has no cost either, but is not named: its model may have a price.
 */
function unpricedModelsNote(rows, labelOf, locale = 'en') {
  const named = byModel(rows, labelOf)
    .map(([label, modelRows]) => [label, sumOf(modelRows, (row) => Number(row.unknownCostTokens) || 0)])
    .filter(([, tokens]) => tokens > 0);
  if (!named.length) return '';
  const models = sepListServer(locale, named
    .map(([label, tokens]) => tServer(locale, 'planUsage.tokenCharts.unpricedModel', '{model} ({tokens} tokens)', { model: label, tokens: formatTokenCount(tokens, locale) })));
  return tServer(locale, 'planUsage.tokenCharts.unpricedModels', 'Without a price: {models}.', { models });
}

/**
 * The charts' series, the same in every window and in both charts: every
 * model of the 90 days with something to show, largest first (ties by
 * name), so a model keeps its colour everywhere. None is folded away; the
 * page colours the first eight and draws the rest grey.
 */
function modelSeries(rows, labelOf, valueOf) {
  const totals = new Map();
  for (const row of rows) {
    const label = labelOf(row);
    totals.set(label, (totals.get(label) || 0) + valueOf(row));
  }
  const labels = [...totals.keys()]
    .filter((label) => totals.get(label) > 0)
    .sort((a, b) => totals.get(b) - totals.get(a) || a.localeCompare(b, 'en'));
  return labels.map((label) => ({ key: `model:${label}`, label }));
}

/** Per model name, the rows of a window, ordered by name. */
function byModel(rows, labelOf) {
  const models = new Map();
  for (const row of rows) {
    const label = labelOf(row);
    if (!models.has(label)) models.set(label, []);
    models.get(label).push(row);
  }
  return [...models.entries()].sort(([a], [b]) => a.localeCompare(b, 'en'));
}

/**
 * The charts of one billing group (a `readPeriods` group with `days`): two
 * per window with something in it, each with `windowDays`. `today` is the
 * relay's local day (`readPeriods().today`); `modelLabel(model)` names a
 * model as the tab does, the raw id where it gives none. `[]` when the group
 * has nothing in its longest window.
 */
export function buildTokenCharts(group, { today, modelLabel = null, windows = CHART_WINDOW_DAYS, locale = 'en' } = {}) {
  const windowList = [...new Set((Array.isArray(windows) ? windows : []).filter((days) => CHART_WINDOW_DAYS.includes(days)))]
    .sort((a, b) => a - b);
  if (!group?.provider || !DAY_PATTERN.test(String(today || '')) || !windowList.length) return [];
  const longestStart = shiftDay(today, -(windowList[windowList.length - 1] - 1));
  const rows = (Array.isArray(group.days) ? group.days : [])
    .filter((row) => row && DAY_PATTERN.test(String(row.day || '')) && row.day >= longestStart && row.day <= today);
  if (!rows.length) return [];

  const provider = group.provider;
  const costTab = COST_PROVIDERS.has(provider);
  // A cost tab whose turns carried no cost at all charts their tokens.
  const usd = costTab && rows.some((row) => costOf(row) > 0);
  const valueOf = usd ? costOf : tokensOf;
  const labelOf = (row) => (typeof modelLabel === 'function' ? String(modelLabel(row.model) || '').trim() : '') || row.model;
  const series = modelSeries(rows, labelOf, valueOf);
  const keyOf = (label) => `model:${label}`;
  if (!series.length) return [];

  const ownKey = String(group.billing || '').startsWith('byok-');
  const idSuffix = group.billing ? `-${group.billing}` : '';
  const keyName = ownKey ? ownKeyName(group.billing, locale) : '';
  const apiPrices = usd && API_PRICE_PROVIDERS.has(provider);
  const who = ownKey
    ? tServer(locale, 'planUsage.tokenCharts.ownKeyWho', 'The own {key} key', { key: keyName })
    : providerName(provider, locale);
  const namesUnpriced = NAMED_UNPRICED_PROVIDERS.has(provider);
  let figure;
  if (usd) figure = figureNote(provider, locale);
  else if (namesUnpriced) figure = tServer(locale, 'planUsage.tokenCharts.figure.noEstimate', '{who} turns here have no estimate at API prices; tokens are what they ran.', { who });
  else if (costTab) figure = tServer(locale, 'planUsage.tokenCharts.figure.noCostReported', '{who} reported no cost for these turns; tokens are what they ran.', { who });
  else figure = tServer(locale, 'planUsage.tokenCharts.figure.noCostPerTurn', '{who} reports no cost per turn; tokens are what the turns ran.', { who });
  const estimate = estimateLabel(provider, locale);
  const dailyTokensName = tServer(locale, 'planUsage.tokenCharts.name.dailyTokens', 'Daily tokens');
  const tokenSharesName = tServer(locale, 'planUsage.tokenCharts.name.tokenShares', 'Where the tokens go');
  let names;
  if (apiPrices && estimate) {
    names = {
      daily: tServer(locale, 'planUsage.tokenCharts.name.dailyApiEstimate', 'Daily use at API prices ({estimate})', { estimate }),
      split: tServer(locale, 'planUsage.tokenCharts.name.sharesApiEstimate', 'Where it would go at API prices ({estimate})', { estimate }),
    };
  } else if (apiPrices) {
    names = {
      daily: tServer(locale, 'planUsage.tokenCharts.name.dailyApi', 'Daily use at API prices'),
      split: tServer(locale, 'planUsage.tokenCharts.name.sharesApi', 'Where it would go at API prices'),
    };
  } else if (usd) {
    names = {
      daily: tServer(locale, 'planUsage.tokenCharts.name.dailySpend', 'Daily spend'),
      split: tServer(locale, 'planUsage.tokenCharts.name.moneyShares', 'Where the money goes'),
    };
  } else {
    names = { daily: dailyTokensName, split: tokenSharesName };
  }
  const ids = usd
    ? { daily: `${provider}-daily-spend${idSuffix}`, split: `${provider}-spend-shares${idSuffix}` }
    : { daily: `${provider}-daily-tokens${idSuffix}`, split: `${provider}-token-shares${idSuffix}` };
  const unit = usd ? 'usd' : 'tokens';
  // The token twin of the money charts: the money series first, so a model
  // keeps its colour in both modes, then the models without a cost.
  const twinned = usd && provider !== IMAGE_PROVIDER;
  const moneyKeys = new Set(series.map((entry) => entry.key));
  const twinSeries = twinned
    ? [...series, ...modelSeries(rows, labelOf, tokensOf).filter((entry) => !moneyKeys.has(entry.key))]
    : [];
  const tokensNote = usd && !twinned
    ? tServer(locale, 'planUsage.tokenCharts.imageTokensNote', 'Image calls are priced per image and have no token count: these figures stay in money.')
    : null;
  const twinNote = tServer(locale, 'planUsage.tokenCharts.twinNote', 'Input, output, cache reads and cache writes together.');
  const sinceNote = (start) => (group.since && group.since > start
    ? tServer(locale, 'planUsage.tokenCharts.countingSince', 'Counting since {day}.', { day: dayLabel(group.since, locale) })
    : '');

  const charts = [];
  for (const windowDays of windowList) {
    const start = shiftDay(today, -(windowDays - 1));
    const inWindow = rows.filter((row) => row.day >= start);
    if (!(sumOf(inWindow, valueOf) > 0)) continue;
    // One text for every window (7, 30 and 90 days).
    const label = (name) => (ownKey
      ? tServer(locale, 'planUsage.tokenCharts.windowLabelOwnKey', '{name}, last {days} days — own {key} key', { name, days: windowDays, key: keyName })
      : tServer(locale, 'planUsage.tokenCharts.windowLabel', '{name}, last {days} days', { name, days: windowDays }));
    const windowItemLabel = tServer(locale, 'planUsage.tokenCharts.windowItem', 'Last {days} days', { days: windowDays });

    const items = [];
    const twinItems = [];
    for (let day = start; day <= today; day = shiftDay(day, 1)) {
      const values = {};
      const twinValues = {};
      for (const row of inWindow) {
        if (row.day !== day) continue;
        const key = keyOf(labelOf(row));
        values[key] = (values[key] || 0) + valueOf(row);
        twinValues[key] = (twinValues[key] || 0) + tokensOf(row);
      }
      items.push({ key: day, label: dayLabel(day, locale), values });
      twinItems.push({ key: day, label: dayLabel(day, locale), values: twinValues });
    }
    // The twin of this window: none when its turns ran no tokens.
    const twin = twinned && sumOf(inWindow, tokensOf) > 0;
    // A day without a cost counts 0; its tokens are named instead.
    const unpricedTokens = usd ? sumOf(inWindow, unpricedTokensOf) : 0;
    let unpricedNote = unpricedTokens > 0
      ? tServer(locale, 'planUsage.tokenCharts.unpricedTokens', '{tokens} tokens without a price are not in the chart.', { tokens: formatTokenCount(unpricedTokens, locale) })
      : '';
    if (namesUnpriced) unpricedNote = [unpricedNote, unpricedModelsNote(inWindow, labelOf, locale)].filter(Boolean).join(' ');
    const dailyNote = [figure, sinceNote(start), unpricedNote].filter(Boolean).join(' ');
    charts.push(buildChart({
      id: `${ids.daily}-${windowDays}d`,
      label: label(names.daily),
      kind: 'columns',
      unit,
      series,
      items,
      note: dailyNote,
      windowDays,
      tokens: twin ? {
        id: `${provider}-daily-tokens${idSuffix}-${windowDays}d`,
        label: label(dailyTokensName),
        series: twinSeries,
        items: twinItems,
        note: [twinNote, sinceNote(start)].filter(Boolean).join(' '),
      } : null,
      tokensNote,
    }));

    // One line for the window, cut into every model.
    const shares = {};
    const twinShares = {};
    for (const row of inWindow) {
      const key = keyOf(labelOf(row));
      shares[key] = (shares[key] || 0) + valueOf(row);
      twinShares[key] = (twinShares[key] || 0) + tokensOf(row);
    }
    const backfillNote = inWindow.some((row) => row.backfill)
      ? tServer(locale, 'planUsage.tokenCharts.backfillNote', 'On the days copied from before the upgrade, input includes cache writes.')
      : null;
    let splitNote = null;
    if (usd) {
      const models = byModel(inWindow, labelOf);
      const unpricedModels = models.filter(([, modelRows]) => !(sumOf(modelRows, costOf) > 0) && sumOf(modelRows, tokensOf) > 0).length;
      if (unpricedModels) {
        splitNote = tpServer(locale, 'planUsage.tokenCharts.unpricedModelCount', {
          one: '{count} model without a cost is not in the chart.',
          other: '{count} models without a cost are not in the chart.',
        }, { count: unpricedModels });
      }
      if (namesUnpriced) splitNote = [splitNote, unpricedModelsNote(inWindow, labelOf, locale)].filter(Boolean).join(' ') || null;
    } else {
      splitNote = backfillNote;
      if (namesUnpriced) splitNote = [splitNote, unpricedModelsNote(inWindow, labelOf, locale)].filter(Boolean).join(' ') || null;
    }
    const split = {
      series,
      items: [{ key: `last-${windowDays}d`, label: windowItemLabel, values: shares }],
      note: splitNote,
    };
    charts.push(buildChart({
      id: `${ids.split}-${windowDays}d`,
      label: label(names.split),
      kind: 'share',
      unit,
      ...split,
      windowDays,
      tokens: twin ? {
        id: `${provider}-token-shares${idSuffix}-${windowDays}d`,
        label: label(tokenSharesName),
        series: twinSeries,
        items: [{ key: `last-${windowDays}d`, label: windowItemLabel, values: twinShares }],
        note: backfillNote,
      } : null,
      tokensNote,
    }));
  }
  return charts.filter(Boolean);
}

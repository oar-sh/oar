'use strict';

/**
 * The Tokens sections of every Check Usage tab: what the turns on
 * a provider ran, from the token booking (token-usage-service.mjs,
 * `readPeriods`), with fresh input, output, cache writes and cache reads
 * apart.
 *
 * Per billing group (the plan, then each own key on Copilot), two sections,
 * `<provider>-token-usage` and `<provider>-token-usage-by-model` (an own
 * key's with `-byok-<type>` after; DeepSeek's own `deepseek-tokens-by-model`
 * stays beside them):
 * - "Tokens": today, this month and all time, with the share of input the
 *   cache served as the hint;
 * - "Tokens by model, this month": one row per model, today and all time in
 *   the hint.
 * A field nobody reported is "—", and the note says why; it also says since
 * when the tab counts, and, on a tab with days copied at the upgrade, that
 * their input includes cache writes. Values stay within the agent card's
 * 120 characters (remote-relay-dispatcher.mjs).
 */

import { buildDetailSection } from './plan-usage-contract.mjs';
import { fmtThousandsServer, fmtUtcDateServer, isSourceLocaleServer, tServer, tpServer } from '../i18n.mjs';
import { buildTokenCharts } from './plan-usage-token-charts.mjs';
import { partlyReportedFields } from './token-usage-service.mjs';
import { MODEL_BRIDGE_PROVIDER_TYPES, modelBridgeProvider } from '../../shared/model-bridge-providers.mjs';

export const TOKEN_SHOWN_FIELDS = Object.freeze(['inputTokens', 'outputTokens', 'cacheWriteTokens', 'cacheReadTokens']);

// "in 1.2M": a field's count with its short name.
function fieldShort(field, count, locale) {
  if (field === 'inputTokens') return tServer(locale, 'planUsage.tokens.short.input', 'in {count}', { count });
  if (field === 'outputTokens') return tServer(locale, 'planUsage.tokens.short.output', 'out {count}', { count });
  if (field === 'cacheWriteTokens') return tServer(locale, 'planUsage.tokens.short.cacheWrite', 'cache w {count}', { count });
  return tServer(locale, 'planUsage.tokens.short.cacheRead', 'cache r {count}', { count });
}

// "<who> does not report <field>." for a field nobody reported.
function fieldNotReported(field, who, locale) {
  if (field === 'inputTokens') return tServer(locale, 'planUsage.tokens.notReported.input', '{who} does not report fresh input.', { who });
  if (field === 'outputTokens') return tServer(locale, 'planUsage.tokens.notReported.output', '{who} does not report output.', { who });
  if (field === 'cacheWriteTokens') return tServer(locale, 'planUsage.tokens.notReported.cacheWrite', '{who} does not report cache writes.', { who });
  return tServer(locale, 'planUsage.tokens.notReported.cacheRead', '{who} does not report cache reads.', { who });
}

// "<Field> not reported for some turns." for a field some turns left out.
function fieldPartlyReported(field, locale) {
  if (field === 'inputTokens') return tServer(locale, 'planUsage.tokens.partly.input', 'Fresh input not reported for some turns.');
  if (field === 'outputTokens') return tServer(locale, 'planUsage.tokens.partly.output', 'Output not reported for some turns.');
  if (field === 'cacheWriteTokens') return tServer(locale, 'planUsage.tokens.partly.cacheWrite', 'Cache writes not reported for some turns.');
  return tServer(locale, 'planUsage.tokens.partly.cacheRead', 'Cache reads not reported for some turns.');
}

// Product names stay as they are; the names with words in them are texts.
const PROVIDER_NAME = Object.freeze({
  github: 'Copilot',
  claude: 'Claude',
  deepseek: 'DeepSeek',
  cursor: 'Cursor',
  grok: 'Grok',
  ...Object.fromEntries(MODEL_BRIDGE_PROVIDER_TYPES.map((kind) => [kind, modelBridgeProvider(kind).label])),
  'openai-codex': 'OpenAI API',
  'codex-plan': 'Codex',
});

function providerName(provider, locale) {
  if (provider === 'claude-api') return tServer(locale, 'planUsage.tokens.provider.claudeApi', 'The Claude API');
  if (provider === 'claude-cloud') return tServer(locale, 'planUsage.tokens.provider.claudeCloud', 'Claude cloud');
  if (provider === 'openai-api') return tServer(locale, 'planUsage.tokens.provider.openaiApi', 'OpenAI API (Claude Code engine)');
  if (provider === 'gemini-plan') return tServer(locale, 'planUsage.tokens.provider.geminiPlan', 'Antigravity (Google AI plan)');
  return PROVIDER_NAME[provider] || provider;
}

const KEY_NAME = Object.freeze({
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  azure: 'Azure OpenAI', // i18n-ignore: product name
});

// Only these tabs carry days copied at the upgrade (migration 0036).
const BACKFILLED_PROVIDERS = Object.freeze(['claude-api', 'deepseek']);

/**
 * A token count for a card: "—" for unknown (null), else 999, 1.2k, 3.4M or
 * 5.6B. Unlike the older card formatters it does not stop at millions and
 * never shows an unknown count as 0.
 */
export function formatTokenCount(value, locale = 'en') {
  if (value === null || value === undefined) return '—';
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return '—';
  if (number >= 1000 && !isSourceLocaleServer(locale)) return fmtThousandsServer(locale, number);
  const scaled = (divisor, unit) => `${(number / divisor).toFixed(1).replace(/\.0$/, '')}${unit}`;
  if (number < 1000) return String(Math.round(number));
  if (number < 999_950) return scaled(1000, 'k');
  if (number < 999_950_000) return scaled(1_000_000, 'M');
  return scaled(1_000_000_000, 'B');
}

/** "in 1.2M · out 340k · cache w 1.1M · cache r 45.3M". */
export function formatTokenSplit(totals, locale = 'en') {
  return TOKEN_SHOWN_FIELDS.map((field) => fieldShort(field, formatTokenCount(totals?.[field], locale), locale)).join(' · ');
}

/** The four token kinds of `totals` together; null when none was reported. */
export function totalTokens(totals) {
  let sum = null;
  for (const field of TOKEN_SHOWN_FIELDS) {
    const value = totals?.[field];
    if (value !== null && value !== undefined) sum = (sum ?? 0) + value;
  }
  return sum;
}

/**
 * A money figure's token twin for the Cost / Tokens switch (buildCardNote's
 * and buildDetailSection's `tokens`): `{ value: "1.2M tokens" }`, with
 * `hint` when the hint changes too. Null for an unknown count: the figure
 * then stays in money, and no count is made up.
 */
export function tokenTwin(count, hint = null, locale = 'en') {
  if (count === null || count === undefined || !Number.isFinite(Number(count)) || Number(count) < 0) return null;
  const shown = formatTokenCount(count, locale);
  return { value: tpServer(locale, 'planUsage.tokens.twinCount', { other: '{shown} tokens' }, { count: Number(count), shown }), ...(hint ? { hint } : {}) };
}

/** "45% of input from the cache", or null when there is nothing to say. */
function cacheShareHint(totals, locale = 'en') {
  if (totals?.cacheReadTokens === null || totals?.cacheReadTokens === undefined) return null;
  const input = (totals.inputTokens || 0) + (totals.cacheReadTokens || 0) + (totals.cacheWriteTokens || 0);
  if (input <= 0) return null;
  return tServer(locale, 'planUsage.tokens.cacheShare', '{percent}% of input from the cache', { percent: Math.round((totals.cacheReadTokens / input) * 100) });
}

/** "Oct 1, 2026" for a `YYYY-MM-DD` day (a calendar date, no zone). */
export function tokenDayLabel(day, locale = 'en') {
  const date = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return String(day || '');
  return fmtUtcDateServer(locale, date, { month: 'short', day: 'numeric', year: 'numeric' });
}

/** "OpenAI" for an own key's billing (`byok-openai`), as the tab names it. */
export function ownKeyName(billing, locale = 'en') {
  const type = String(billing || '').replace(/^byok-/, '');
  return KEY_NAME[type] || (type ? type.charAt(0).toUpperCase() + type.slice(1) : tServer(locale, 'planUsage.tokens.ownKey', 'Own key'));
}

/**
 * The note under a group's "Tokens" section: why a field is "—", which
 * fields some turns left out, the copied days, since when it counts.
 */
export function tokenSectionNote(group, { locale = 'en' } = {}) {
  const who = group.billing ? ownKeyName(group.billing, locale) : providerName(group.provider, locale);
  const backfill = BACKFILLED_PROVIDERS.includes(group.provider) && group.backfilled?.allTime === true;
  const allTime = group.periods.allTime;
  const partly = new Set(partlyReportedFields(allTime));
  const lines = [];
  for (const field of TOKEN_SHOWN_FIELDS) {
    // The copied days never split cache writes out; the backfill line says so.
    const explainedByBackfill = backfill && field === 'cacheWriteTokens';
    if (allTime[field] === null && !explainedByBackfill) {
      lines.push(fieldNotReported(field, who, locale));
    } else if (partly.has(field) && !explainedByBackfill) {
      lines.push(fieldPartlyReported(field, locale));
    }
  }
  if (backfill) {
    lines.push(group.firstTurnsDay
      ? tServer(locale, 'planUsage.tokens.backfillBefore', 'Before {day}, input includes cache writes.', { day: tokenDayLabel(group.firstTurnsDay, locale) })
      : tServer(locale, 'planUsage.tokens.backfillDays', 'On the days copied from before the upgrade, input includes cache writes.'));
  }
  if (group.since) lines.push(tServer(locale, 'planUsage.tokens.countingSince', 'Counting since {day}.', { day: tokenDayLabel(group.since, locale) }));
  return lines.join(' ');
}

// `a` and `b` (a model's totals of one period, emptyTotals() of
// token-usage-service.mjs) added up as the booking adds its rows: a field
// nobody reported stays null.
function addTotals(a, b) {
  const sum = { ...a, reported: { ...(a.reported || {}) } };
  for (const field of Object.keys(b || {})) {
    if (field === 'reported') {
      for (const [name, count] of Object.entries(b.reported || {})) sum.reported[name] = (sum.reported[name] || 0) + count;
    } else if (b[field] !== null && b[field] !== undefined) {
      sum[field] = (sum[field] ?? 0) + b[field];
    }
  }
  return sum;
}

/**
 * A group's models by the name the tab shows: ids with one name (a dated and
 * an undated Claude id) become one entry, with their totals added up and the
 * ids in `models`; sorted by that name.
 */
export function mergeModelsByLabel(models, modelLabel = null) {
  const byLabel = new Map();
  for (const entry of models || []) {
    const label = (typeof modelLabel === 'function' ? String(modelLabel(entry.model) || '').trim() : '') || entry.model;
    const merged = byLabel.get(label);
    if (!merged) {
      byLabel.set(label, { label, models: [entry.model], today: entry.today, month: entry.month, allTime: entry.allTime });
      continue;
    }
    merged.models.push(entry.model);
    for (const period of ['today', 'month', 'allTime']) merged[period] = addTotals(merged[period], entry[period]);
  }
  return [...byLabel.values()]
    .map((entry) => ({ ...entry, models: [...entry.models].sort() }))
    .sort((a, b) => a.label.localeCompare(b.label, 'en'));
}

/**
 * The two sections of one billing group, open. `modelLabel(model)` names a
 * model as the tab does elsewhere (the Claude API tab: the Console's display
 * name); the raw id where it has none. Ids with one name are one row, the ids
 * in its title.
 */
export function buildTokenSections(group, { modelLabel = null, locale = 'en' } = {}) {
  if (!group || !group.periods) return [];
  const suffix = group.billing ? `-${group.billing}` : '';
  const key = group.billing ? ownKeyName(group.billing, locale) : '';
  const periodRow = (label, totals) => ({
    label,
    value: totals.rows ? formatTokenSplit(totals, locale) : tServer(locale, 'planUsage.tokens.noTurns', 'no turns'),
    hint: totals.rows ? cacheShareHint(totals, locale) : null,
  });
  const sections = [
    buildDetailSection({
      id: `${group.provider}-token-usage${suffix}`,
      label: key
        ? tServer(locale, 'planUsage.tokens.sectionOwnKey', 'Tokens — own {key} key', { key })
        : tServer(locale, 'planUsage.tokens.section', 'Tokens'),
      rows: [
        periodRow(tServer(locale, 'planUsage.tokens.period.today', 'Today'), group.periods.today),
        periodRow(tServer(locale, 'planUsage.tokens.period.month', 'This month'), group.periods.month),
        periodRow(tServer(locale, 'planUsage.tokens.period.allTime', 'All time'), group.periods.allTime),
      ],
      note: tokenSectionNote(group, { locale }),
      open: true,
    }),
    buildDetailSection({
      id: `${group.provider}-token-usage-by-model${suffix}`,
      label: key
        ? tServer(locale, 'planUsage.tokens.byModelOwnKey', 'Tokens by model, this month — own {key} key', { key })
        : tServer(locale, 'planUsage.tokens.byModel', 'Tokens by model, this month'),
      rows: mergeModelsByLabel(group.models, modelLabel)
        .filter((entry) => entry.month.rows > 0)
        .map((entry) => ({
          label: entry.label,
          value: formatTokenSplit(entry.month, locale),
          hint: tServer(locale, 'planUsage.tokens.modelHint', 'today {today} · all time {allTime}', {
            today: entry.today.rows ? formatTokenCount(totalTokens(entry.today), locale) : tServer(locale, 'planUsage.tokens.none', 'none'),
            allTime: formatTokenCount(totalTokens(entry.allTime), locale),
          }),
          ...(entry.models.length > 1 ? { title: tServer(locale, 'planUsage.tokens.modelIds', 'Model ids: {ids}', { ids: entry.models.join(', ') }) } : {}),
        })),
      open: true,
    }),
  ];
  return sections.filter(Boolean);
}

/**
 * Append the Tokens sections to every provider card the report holds,
 * from `readPeriods({ provider })`; `modelLabelFor(provider)` may give a
 * tab its model names. A provider with nothing booked gets
 * none; the plan's group comes before the own keys'. Every card but
 * DeepSeek's (which draws its own) also gets each group's charts
 * (plan-usage-token-charts.mjs) after its own. Cards are changed in
 * place; a failing read leaves them as they were.
 */
export function appendTokenSections(cards, readPeriods, { modelLabelFor = null, pathsFor = null, locale = 'en' } = {}) {
  if (!Array.isArray(cards) || typeof readPeriods !== 'function') return cards;
  for (const card of cards) {
    if (!card || !card.provider) continue;
    // A card that counts several paths (pathsFor: [{provider, label}]) gets
    // each path's sections and charts, named after the path.
    const paths = (typeof pathsFor === 'function' && pathsFor(card.provider)) || [];
    const sources = paths.length > 1 ? paths : [{ provider: card.provider, label: '' }];
    for (const source of sources) {
      let periods = null;
      try {
        periods = readPeriods({ provider: source.provider });
      } catch {
        periods = null;
      }
      const groups = periods?.groups || [];
      if (!groups.length) continue;
      // A money chart's token twin (`tokens`) is named after the path too.
      const tag = (item) => (source.label && item?.label
        ? { ...item, label: `${item.label} — ${source.label}`, ...(item.tokens ? { tokens: tag(item.tokens) } : {}) }
        : item);
      const modelLabel = typeof modelLabelFor === 'function' ? modelLabelFor(card.provider) : null;
      const sections = groups.flatMap((group) => buildTokenSections(group, { modelLabel, locale })).map(tag);
      if (sections.length) card.details = [...(Array.isArray(card.details) ? card.details : []), ...sections];
      if (card.provider === 'deepseek') continue;
      const charts = groups.flatMap((group) => buildTokenCharts(group, { today: periods.today, modelLabel, locale })).map(tag);
      if (charts.length) card.charts = [...(Array.isArray(card.charts) ? card.charts : []), ...charts];
    }
  }
  return cards;
}

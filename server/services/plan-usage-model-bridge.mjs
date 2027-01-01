'use strict';

/**
 * The Check Usage card of each bridge provider with a key, a switch on or
 * booked turns: today's and this month's estimated cost from the per-call
 * booking in turn_token_usage (the dated price table of
 * shared/model-bridge-pricing.mjs, long-context step included), and a link
 * to the vendor's billing page. A provider whose key also runs other worker
 * kinds (alsoRuns: OpenAI's Codex) counts them on the same card, split per
 * path, and a monthly cap in its settings shows what is left. The Tokens
 * sections and charts are added after it like every card's
 * (plan-usage-tokens.mjs, per path through modelBridgeCardPaths).
 *
 * Provider-neutral: a new bridge provider is a row in
 * shared/model-bridge-providers.mjs, not a branch here.
 */

import { MODEL_BRIDGE_PROVIDER_TYPES, modelBridgeKeyOwner, modelBridgeKeyWorkerKinds, modelBridgeProvider } from '../../shared/model-bridge-providers.mjs';
import { modelBridgeCatalog } from '../../shared/model-bridge-catalogs.mjs';
import { buildMeter, buildProviderCard, SOURCE_WORKER, STATUS_OK } from './plan-usage-contract.mjs';
import { tokenTwin, totalTokens } from './plan-usage-tokens.mjs';
import { tServer } from '../i18n.mjs';

/** "$1.23"; an amount under one cent keeps four decimals; null is "—". */
export function formatBridgeUsd(value) {
  if (value === null || value === undefined) return '—';
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '$0.00';
  return `$${number.toFixed(number < 0.01 ? 4 : 2)}`;
}

function plainGroup(periods) {
  return (periods?.groups || []).find((group) => !group.billing) || null;
}

/**
 * The paths a card counts, its own provider first: [{provider, label}].
 * One path for a provider whose key runs nothing else. Codex on the ChatGPT
 * plan (codex-plan) is no worker kind of a key, so it is never one.
 */
export function modelBridgeCardPaths(kind) {
  const provider = modelBridgeProvider(kind);
  if (!provider) return [];
  return modelBridgeKeyWorkerKinds(kind)
    .map((id) => ({ provider: id, label: provider.pathLabels?.[id] || provider.label }));
}

// A period's cost over the paths: 0 with no turns, null when turns ran but
// none has a price. readPeriods gives a period without rows `costUsd: null`,
// so only periods with rows count (a total without a `rows` count does).
function sumCost(groups, period) {
  const booked = groups.map((group) => group?.periods?.[period])
    .filter((totals) => totals && (totals.rows === undefined || Number(totals.rows) > 0));
  if (!booked.length) return 0;
  const costs = booked.map((totals) => totals.costUsd).filter((cost) => cost !== null && cost !== undefined && Number.isFinite(Number(cost)));
  return costs.length ? costs.reduce((total, cost) => total + Number(cost), 0) : null;
}

// A period's tokens over the paths, all four kinds together: 0 with no
// turns, null when turns ran but none reported a count.
function sumTokens(groups, period) {
  const booked = groups.map((group) => group?.periods?.[period])
    .filter((totals) => totals && (totals.rows === undefined || Number(totals.rows) > 0));
  if (!booked.length) return 0;
  const counts = booked.map(totalTokens).filter((count) => count !== null);
  return counts.length ? counts.reduce((total, count) => total + count, 0) : null;
}

function capOf(value) {
  const number = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(number) && number > 0 ? number : null;
}

/**
 * The monthly spend cap of the key a worker kind runs on, for the cap check
 * before each model call (MODEL_BRIDGE_SPEND_CAP_PATH): the month's booked
 * cost over every path of that key, against the cap. Throws when it cannot
 * say (an unknown kind, a cap that does not read, no token usage storage):
 * the caller refuses the call then.
 *
 * Unpriced turns add nothing (no price to add); the relay's local month, the
 * one the day rows use, starts over on the 1st.
 *
 * @returns {{kind: string, capUsd: number|null, spentUsd: number|null, month: string|null, reached: boolean}}
 */
export function modelBridgeCapState({ workerKind, getModelBridgeSettings, readPeriods, now = undefined } = {}) {
  const kind = modelBridgeKeyOwner(workerKind);
  if (!kind) throw new Error(`Not a worker kind on a bridge provider's key: ${String(workerKind || '')}`);
  const settings = getModelBridgeSettings(kind);
  const raw = settings?.monthlyCapUsd;
  if (raw === null || raw === undefined) return { kind, capUsd: null, spentUsd: null, month: null, reached: false };
  const capUsd = Number(raw);
  if (!Number.isFinite(capUsd) || capUsd <= 0) throw new Error('The stored monthly cap does not read as an amount');
  let spentUsd = 0;
  let month = null;
  for (const provider of modelBridgeKeyWorkerKinds(kind)) {
    const periods = readPeriods({ provider, ...(now === undefined ? {} : { now }) });
    if (!periods) throw new Error('Token usage storage is unavailable');
    month = periods.month || month;
    const cost = Number(plainGroup(periods)?.periods?.month?.costUsd);
    if (Number.isFinite(cost) && cost > 0) spentUsd += cost;
  }
  spentUsd = Math.round(spentUsd * 1e6) / 1e6;
  return { kind, capUsd, spentUsd, month, reached: spentUsd >= capUsd };
}

/**
 * @param {object} deps
 * @param {(kind: string) => object|null} deps.getModelBridgeSettings `monthlyCapUsd` optional
 * @param {(options: {provider: string}) => object|null} deps.readPeriods token-usage-service readPeriods
 * @returns {object[]} one card per provider with a key, a switch on, or booked turns on any path
 */
export function buildModelBridgePlanCards({ getModelBridgeSettings = null, readPeriods = null, locale = 'en' } = {}) {
  const cards = [];
  for (const kind of MODEL_BRIDGE_PROVIDER_TYPES) {
    if (!modelBridgeCatalog(kind)) continue;
    const provider = modelBridgeProvider(kind);
    let settings = null;
    try { settings = getModelBridgeSettings?.(kind) || null; } catch { settings = null; }
    const paths = modelBridgeCardPaths(kind).map((path) => {
      let periods = null;
      try { periods = typeof readPeriods === 'function' ? readPeriods({ provider: path.provider }) : null; } catch { periods = null; }
      return { ...path, group: plainGroup(periods) };
    });
    const groups = paths.map((path) => path.group);
    // On once a key is set ($0.00 and the cap until the first turn); off only
    // when no switch of the key is on (the bridge's, nor Codex's).
    const switchedOn = settings?.enabled === true || settings?.codexEnabled === true;
    if (settings?.configured !== true && !switchedOn && !groups.some(Boolean)) continue;
    const today = sumCost(groups, 'today');
    const month = sumCost(groups, 'month');
    const notes = [
      {
        id: `${kind}-spend-today`,
        label: tServer(locale, 'planUsage.modelBridge.today.label', 'Estimated today'),
        value: formatBridgeUsd(today),
        text: tServer(locale, 'planUsage.modelBridge.today.text', 'Estimated spend today: {amount}', { amount: formatBridgeUsd(today) }),
        tokens: tokenTwin(sumTokens(groups, 'today'), null, locale),
      },
      {
        id: `${kind}-spend-month`,
        label: tServer(locale, 'planUsage.modelBridge.month.label', 'Estimated this month'),
        value: formatBridgeUsd(month),
        text: tServer(locale, 'planUsage.modelBridge.month.text', 'Estimated spend this month: {amount}', { amount: formatBridgeUsd(month) }),
        tokens: tokenTwin(sumTokens(groups, 'month'), null, locale),
      },
    ];
    if (paths.length > 1) {
      for (const path of paths) {
        const pathMonth = sumCost([path.group], 'month');
        const pathToday = sumCost([path.group], 'today');
        notes.push({
          id: `${kind}-spend-month-${path.provider}`,
          label: tServer(locale, 'planUsage.modelBridge.path.label', '{path}, this month', { path: path.label }),
          value: formatBridgeUsd(pathMonth),
          hint: tServer(locale, 'planUsage.modelBridge.path.today', 'today {amount}', { amount: formatBridgeUsd(pathToday) }),
          tokens: tokenTwin(sumTokens([path.group], 'month'), tServer(locale, 'planUsage.modelBridge.path.today', 'today {amount}', { amount: tokenTwin(sumTokens([path.group], 'today'), null, locale)?.value ?? '—' }), locale),
          text: tServer(locale, 'planUsage.modelBridge.path.text', '{path}: {month} this month, {today} today', { path: path.label, month: formatBridgeUsd(pathMonth), today: formatBridgeUsd(pathToday) }),
        });
      }
    }
    const via = paths.length > 1
      ? paths.map((path) => path.label).reduce((first, second) => tServer(locale, 'planUsage.modelBridge.pathList', '{first} and {second}', { first, second }))
      : '';
    notes.push({
      id: `${kind}-estimate`,
      text: via
        ? tServer(locale, 'planUsage.modelBridge.estimatePaths', 'Estimated by OAR from {provider}\'s dated prices, per model call (sub-agents, titles and compaction included), for the turns on the saved key on this relay: {paths}. {provider}\'s own billing is what is charged.', { provider: provider.label, paths: via })
        : tServer(locale, 'planUsage.modelBridge.estimate', 'Estimated by OAR from {provider}\'s dated prices, per model call (sub-agents, titles and compaction included), for the turns on the saved key on this relay. {provider}\'s own billing is what is charged.', { provider: provider.label }),
    });
    const cap = capOf(settings?.monthlyCapUsd);
    const spent = Number(month) || 0;
    const meters = cap === null ? [] : [buildMeter({
      id: `${kind}-monthly-cap`,
      label: tServer(locale, 'planUsage.modelBridge.cap.label', 'Monthly cap'),
      unit: 'usd',
      used: spent,
      allowance: cap,
      remaining: Math.max(0, Math.round((cap - spent) * 100) / 100),
      estimated: true,
      note: via
        ? tServer(locale, 'planUsage.modelBridge.cap.notePaths', 'This relay\'s estimated spend on the {provider} key this month: {paths}; starts over on the 1st.', { provider: provider.label, paths: via })
        : tServer(locale, 'planUsage.modelBridge.cap.note', 'This relay\'s estimated spend on the {provider} key this month; starts over on the 1st.', { provider: provider.label }),
    })].filter(Boolean);
    cards.push(buildProviderCard({
      provider: kind,
      label: provider.label,
      status: STATUS_OK,
      message: switchedOn ? null : tServer(locale, 'planUsage.modelBridge.switchedOff', '{provider} is switched off; the turns it ran are still counted.', { provider: provider.label }),
      source: SOURCE_WORKER,
      meters,
      notes,
      links: [{ label: tServer(locale, 'planUsage.modelBridge.billingLink', '{provider} billing', { provider: provider.label }), url: provider.billingUrl }],
    }));
  }
  return cards.filter(Boolean);
}

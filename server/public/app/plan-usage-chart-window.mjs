/**
 * The Check Usage charts' window (7, 30 or 90 days) and their unit (cost or
 * tokens): one choice of each for every tab, remembered in this browser. The
 * server sends the charts of all three windows with the report, and with
 * every money chart its token twin (plan-usage-token-charts.mjs); the
 * renderer (plan-usage-view.mjs) marks each chart with its window and its
 * unit and hides the others, and a change of a picker here only shows and
 * hides them: no re-render, no fetch.
 *
 * Kept importable in Node for the renderer's tests: the change listener is
 * installed only where there is a `document`.
 */

import { applyFigureUnit } from './plan-usage-figure-unit.mjs';

export const CHART_WINDOWS = Object.freeze([7, 30, 90]);
export const DEFAULT_CHART_WINDOW = 30;
export const CHART_WINDOW_STORAGE_KEY = 'oar.usage.chartWindow.v1';
export const CHART_UNITS = Object.freeze(['cost', 'tokens']);
export const DEFAULT_CHART_UNIT = 'cost';
export const CHART_UNIT_STORAGE_KEY = 'oar.usage.chartUnit.v1';

/** 7, 30 or 90 from a number or its text; null for anything else. */
export function normalizeChartWindow(value) {
  const text = typeof value === 'number' ? String(value) : String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const days = Number(text);
  return CHART_WINDOWS.includes(days) ? days : null;
}

// Private mode, a blocked or full storage, or Node: no storage, never an error.
function defaultStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** 'cost' or 'tokens'; null for anything else. */
export function normalizeChartUnit(value) {
  const text = String(value ?? '').trim();
  return CHART_UNITS.includes(text) ? text : null;
}

/**
 * A choice kept in this browser. `read`: the stored value, else the one last
 * picked on this page, else `fallback`; a pick the storage did not take (it
 * is missing, refuses, or is full and keeps the value before) wins over what
 * it holds. `store`: remember a valid value on this page, and in the storage
 * when there is one; true when stored.
 */
function storedChoice(key, normalize, fallback) {
  let lastPicked = null;
  let lastPickStored = false;
  return {
    read(storage) {
      if (lastPicked !== null && !lastPickStored) return lastPicked;
      let stored = null;
      try {
        stored = normalize(storage?.getItem(key));
      } catch {
        stored = null;
      }
      return stored ?? lastPicked ?? fallback;
    },
    store(picked, storage) {
      const value = normalize(picked);
      if (value === null) return false;
      lastPicked = value;
      lastPickStored = false;
      if (!storage) return false;
      try {
        storage.setItem(key, String(value));
        lastPickStored = true;
      } catch {
        lastPickStored = false;
      }
      return lastPickStored;
    },
  };
}

const windowChoice = storedChoice(CHART_WINDOW_STORAGE_KEY, normalizeChartWindow, DEFAULT_CHART_WINDOW);
const unitChoice = storedChoice(CHART_UNIT_STORAGE_KEY, normalizeChartUnit, DEFAULT_CHART_UNIT);

/** The stored window, else the one last picked on this page, else 30. */
export function readChartWindow(storage = defaultStorage()) {
  return windowChoice.read(storage);
}

/** Remember `days` (7, 30 or 90; anything else is ignored). True when stored. */
export function storeChartWindow(days, storage = defaultStorage()) {
  return windowChoice.store(days, storage);
}

/** The stored unit, else the one last picked on this page, else cost. */
export function readChartUnit(storage = defaultStorage()) {
  return unitChoice.read(storage);
}

/** Remember `unit` ('cost' or 'tokens'; anything else is ignored). True when stored. */
export function storeChartUnit(unit, storage = defaultStorage()) {
  return unitChoice.store(unit, storage);
}

// What a block shows: the charts of its window in its unit. An element of
// another window or of the other unit is hidden; one without a window (or
// without a unit) fits every window (every unit).
function showPicked(block) {
  const days = block.getAttribute('data-chart-window');
  const unit = block.getAttribute('data-chart-unit');
  for (const element of block.querySelectorAll('[data-window], [data-unit]')) {
    const ofWindow = element.getAttribute('data-window');
    const ofUnit = element.getAttribute('data-unit');
    element.hidden = (ofWindow !== null && ofWindow !== days) || (ofUnit !== null && unit !== null && ofUnit !== unit);
  }
}

/**
 * Show `days`' charts in every chart block under `root`: its radio checked,
 * the charts and the "no turns" line of another window hidden. Charts
 * without a window (DeepSeek's all-time split) stay as they are.
 */
export function applyChartWindow(root, days) {
  const value = normalizeChartWindow(days) ?? DEFAULT_CHART_WINDOW;
  if (!root || typeof root.querySelectorAll !== 'function') return value;
  for (const block of root.querySelectorAll('.plan-usage-charts')) {
    block.setAttribute('data-chart-window', String(value));
    for (const input of block.querySelectorAll('.plan-usage-chart-window input')) {
      input.checked = normalizeChartWindow(input.value) === value;
    }
    showPicked(block);
  }
  return value;
}

/**
 * Show the charts in `unit` in every chart block under `root` that has the
 * Cost / Tokens switch: its radio checked, a money chart with a token twin
 * and that twin swapped, the image tab's note shown in tokens. A block
 * without the switch stays as it is.
 */
export function applyChartUnit(root, unit) {
  const value = normalizeChartUnit(unit) ?? DEFAULT_CHART_UNIT;
  if (!root || typeof root.querySelectorAll !== 'function') return value;
  // The figures outside the charts follow, on every card (one without the
  // switch has its "money" marks).
  applyFigureUnit(root, value);
  for (const block of root.querySelectorAll('.plan-usage-charts[data-chart-unit]')) {
    block.setAttribute('data-chart-unit', value);
    for (const input of block.querySelectorAll('.plan-usage-chart-unit input')) {
      input.checked = input.value === value;
    }
    showPicked(block);
  }
  return value;
}

function onChange(event) {
  const input = event?.target;
  if (!input || typeof input.closest !== 'function') return;
  const root = input.ownerDocument || document;
  if (input.closest('.plan-usage-chart-window')) {
    const days = normalizeChartWindow(input.value);
    if (days === null) return;
    storeChartWindow(days);
    applyChartWindow(root, days);
  } else if (input.closest('.plan-usage-chart-unit')) {
    const unit = normalizeChartUnit(input.value);
    if (unit === null) return;
    storeChartUnit(unit);
    applyChartUnit(root, unit);
  }
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('change', onChange);
}

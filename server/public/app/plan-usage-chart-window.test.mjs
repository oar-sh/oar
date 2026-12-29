import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHART_UNIT_STORAGE_KEY,
  CHART_UNITS,
  CHART_WINDOW_STORAGE_KEY,
  applyChartUnit,
  applyChartWindow,
  normalizeChartUnit,
  normalizeChartWindow,
  readChartUnit,
  readChartWindow,
  storeChartUnit,
  storeChartWindow,
} from './plan-usage-chart-window.mjs';

function fakeStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
  };
}

const throwing = {
  getItem() { throw new Error('SecurityError'); },
  setItem() { throw new Error('QuotaExceededError'); },
};

test('the window is 7, 30 or 90, as a number or its text; anything else is none', () => {
  assert.deepEqual([7, 30, 90, '7', ' 90 '].map(normalizeChartWindow), [7, 30, 90, 7, 90]);
  for (const value of [0, 31, 30.5, '30d', '', null, undefined, Number.NaN, {}, '1e1']) {
    assert.equal(normalizeChartWindow(value), null, String(value));
  }
});

// The tests below run in order: nothing is picked on this page until the second.
test('read: the stored window, else 30 while nothing was picked; no storage or a broken one is never an error', () => {
  assert.equal(readChartWindow(fakeStorage()), 30);
  assert.equal(readChartWindow(fakeStorage({ [CHART_WINDOW_STORAGE_KEY]: '90' })), 90);
  assert.equal(readChartWindow(fakeStorage({ [CHART_WINDOW_STORAGE_KEY]: 'week' })), 30);
  assert.equal(readChartWindow(fakeStorage({ [CHART_WINDOW_STORAGE_KEY]: '31' })), 30);
  assert.equal(readChartWindow(null), 30);
  assert.equal(readChartWindow(throwing), 30);
  assert.equal(CHART_WINDOW_STORAGE_KEY, 'oar.usage.chartWindow.v1');
});

test('store: the storage keeps the pick, and without a working one the page still does', () => {
  const storage = fakeStorage();
  assert.equal(storeChartWindow(7, storage), true);
  assert.equal(storage.values.get(CHART_WINDOW_STORAGE_KEY), '7');
  assert.equal(readChartWindow(storage), 7);
  assert.equal(storeChartWindow(45, storage), false);
  assert.equal(readChartWindow(storage), 7);
  // Stored: the storage answers (another tab may have picked since).
  assert.equal(readChartWindow(fakeStorage({ [CHART_WINDOW_STORAGE_KEY]: '30' })), 30);
  // A pick the storage did not take (none, or a full one that keeps the
  // value before): the page's pick, not 30 and not the old value.
  assert.equal(storeChartWindow(90, null), false);
  assert.equal(readChartWindow(null), 90);
  assert.equal(readChartWindow(throwing), 90);
  assert.equal(readChartWindow(storage), 90);
  assert.equal(storeChartWindow(7, throwing), false);
  assert.equal(readChartWindow(throwing), 7);
  assert.equal(readChartWindow(fakeStorage({ [CHART_WINDOW_STORAGE_KEY]: '30' })), 7);
  // Stored again: the storage answers again.
  assert.equal(storeChartWindow(30, storage), true);
  assert.equal(readChartWindow(fakeStorage({ [CHART_WINDOW_STORAGE_KEY]: '90' })), 90);
});

// Just what applyChartWindow touches: blocks, their radios and their windowed elements.
function fakeElement(attributes = {}) {
  const attrs = new Map(Object.entries(attributes));
  return {
    hidden: attrs.has('hidden'),
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => attrs.set(name, String(value)),
  };
}

function fakeBlock(windows, { emptyWindows = [] } = {}) {
  const inputs = [7, 30, 90].map((days) => ({ value: String(days), checked: days === 30 }));
  const windowed = [
    ...windows.map((days) => fakeElement({ 'data-window': String(days), ...(days === 30 ? {} : { hidden: '' }) })),
    ...emptyWindows.map((days) => fakeElement({ 'data-window': String(days), hidden: '' })),
  ];
  const block = fakeElement({ 'data-chart-window': '30' });
  block.inputs = inputs;
  block.windowed = windowed;
  block.querySelectorAll = (selector) => (selector === '.plan-usage-chart-window input' ? inputs : (selector === '[data-window], [data-unit]' ? windowed : []));
  return block;
}

test('apply: every block gets the window, its radio checked, the other windows hidden', () => {
  const grok = fakeBlock([7, 7, 30, 30, 90, 90]);
  const cursor = fakeBlock([30, 30, 90, 90], { emptyWindows: [7] });
  const root = { querySelectorAll: (selector) => (selector === '.plan-usage-charts' ? [grok, cursor] : []) };
  assert.equal(applyChartWindow(root, 7), 7);
  for (const block of [grok, cursor]) {
    assert.equal(block.getAttribute('data-chart-window'), '7');
    assert.deepEqual(block.inputs.map((input) => input.checked), [true, false, false]);
  }
  assert.deepEqual(grok.windowed.map((element) => element.hidden), [false, false, true, true, true, true]);
  // The card without a 7-day chart shows its "no turns" line instead.
  assert.deepEqual(cursor.windowed.map((element) => element.hidden), [true, true, true, true, false]);
  // A bad window applies 30; no root is no error.
  assert.equal(applyChartWindow(root, 'x'), 30);
  assert.deepEqual(grok.windowed.map((element) => element.hidden), [true, true, false, false, true, true]);
  assert.equal(applyChartWindow(null, 90), 90);
});

test('the unit is cost or tokens; anything else is none', () => {
  assert.deepEqual(CHART_UNITS, ['cost', 'tokens']);
  assert.deepEqual(['cost', 'tokens', ' tokens '].map(normalizeChartUnit), ['cost', 'tokens', 'tokens']);
  for (const value of ['Cost', 'TOKENS', 'usd', 'money', '', '1', 0, 30, null, undefined, {}, ['tokens', 'cost']]) {
    assert.equal(normalizeChartUnit(value), null, String(value));
  }
});

// As above, the unit's tests run in order: nothing is picked until the second.
test('the switch reads Cost by default, the stored choice when there is one, and Cost for a bad stored value', () => {
  assert.equal(CHART_UNIT_STORAGE_KEY, 'oar.usage.chartUnit.v1');
  assert.notEqual(CHART_UNIT_STORAGE_KEY, CHART_WINDOW_STORAGE_KEY);
  assert.equal(readChartUnit(fakeStorage()), 'cost');
  assert.equal(readChartUnit(fakeStorage({ [CHART_UNIT_STORAGE_KEY]: 'tokens' })), 'tokens');
  assert.equal(readChartUnit(fakeStorage({ [CHART_UNIT_STORAGE_KEY]: 'cost' })), 'cost');
  for (const bad of ['Tokens', 'usd', '', '30', 'null', '{"unit":"tokens"}']) {
    assert.equal(readChartUnit(fakeStorage({ [CHART_UNIT_STORAGE_KEY]: bad })), 'cost', bad);
  }
  assert.equal(readChartUnit(null), 'cost');
  assert.equal(readChartUnit(throwing), 'cost');
});

test('the switch stores the choice and restores it; without a working storage the page keeps it', () => {
  const storage = fakeStorage();
  assert.equal(storeChartUnit('tokens', storage), true);
  assert.equal(storage.values.get(CHART_UNIT_STORAGE_KEY), 'tokens');
  assert.equal(readChartUnit(storage), 'tokens');
  // A bad value is not stored and changes nothing.
  assert.equal(storeChartUnit('usd', storage), false);
  assert.equal(storage.values.get(CHART_UNIT_STORAGE_KEY), 'tokens');
  assert.equal(readChartUnit(storage), 'tokens');
  assert.equal(storeChartUnit('cost', storage), true);
  assert.equal(readChartUnit(storage), 'cost');
  // Stored: the storage answers (another tab may have picked since).
  assert.equal(readChartUnit(fakeStorage({ [CHART_UNIT_STORAGE_KEY]: 'tokens' })), 'tokens');
  // A pick the storage did not take: the page's pick.
  assert.equal(storeChartUnit('tokens', throwing), false);
  assert.equal(readChartUnit(throwing), 'tokens');
  assert.equal(readChartUnit(fakeStorage({ [CHART_UNIT_STORAGE_KEY]: 'cost' })), 'tokens');
  assert.equal(storeChartUnit('cost', null), false);
  assert.equal(readChartUnit(null), 'cost');
  assert.equal(readChartUnit(storage), 'cost');
});

test('the window and the switch do not disturb each other: each has its own key and its own pick', () => {
  const storage = fakeStorage();
  assert.equal(storeChartWindow(90, storage), true);
  assert.equal(storeChartUnit('tokens', storage), true);
  assert.deepEqual([...storage.values], [[CHART_WINDOW_STORAGE_KEY, '90'], [CHART_UNIT_STORAGE_KEY, 'tokens']]);
  assert.deepEqual([readChartWindow(storage), readChartUnit(storage)], [90, 'tokens']);
  assert.equal(storeChartWindow(7, storage), true);
  assert.deepEqual([readChartWindow(storage), readChartUnit(storage)], [7, 'tokens']);
  assert.equal(storeChartUnit('cost', storage), true);
  assert.deepEqual([readChartWindow(storage), readChartUnit(storage)], [7, 'cost']);
  // One value in the other's key is a bad value there, not a choice.
  const crossed = fakeStorage({ [CHART_WINDOW_STORAGE_KEY]: 'tokens', [CHART_UNIT_STORAGE_KEY]: '90' });
  assert.deepEqual([readChartWindow(crossed), readChartUnit(crossed)], [7, 'cost']);
  // A pick only the page holds (no storage) stays the other's business too.
  assert.equal(storeChartUnit('tokens', null), false);
  assert.deepEqual([readChartWindow(storage), readChartUnit(storage)], [7, 'tokens']);
  assert.equal(storeChartWindow(30, null), false);
  assert.deepEqual([readChartWindow(null), readChartUnit(null)], [30, 'tokens']);
  assert.equal(storeChartWindow(30, storage), true);
  assert.equal(storeChartUnit('cost', storage), true);
});

// A money card's block: per window a money chart and its token twin, an
// all-time pair, a chart without a twin, the "nothing to chart" line of an
// empty window and the image tab's note.
function fakeUnitBlock({ unit = 'cost', windowDays = 30 } = {}) {
  const hiddenAt = (days, of) => ((days !== null && days !== windowDays) || (of !== null && of !== unit) ? { hidden: '' } : {});
  const element = (days, of) => fakeElement({
    ...(days === null ? {} : { 'data-window': String(days) }),
    ...(of === null ? {} : { 'data-unit': of }),
    ...hiddenAt(days, of),
  });
  const parts = {
    money30: element(30, 'cost'),
    twin30: element(30, 'tokens'),
    money90: element(90, 'cost'),
    twin90: element(90, 'tokens'),
    moneyAllTime: element(null, 'cost'),
    twinAllTime: element(null, 'tokens'),
    alone90: element(90, null),
    empty7: element(7, null),
    note: element(null, 'tokens'),
  };
  const windowInputs = [7, 30, 90].map((days) => ({ value: String(days), checked: days === windowDays }));
  const unitInputs = ['cost', 'tokens'].map((value) => ({ value, checked: value === unit }));
  const block = fakeElement({ 'data-chart-window': String(windowDays), 'data-chart-unit': unit });
  Object.assign(block, { parts, windowInputs, unitInputs });
  block.querySelectorAll = (selector) => ({
    '.plan-usage-chart-window input': windowInputs,
    '.plan-usage-chart-unit input': unitInputs,
    '[data-window], [data-unit]': Object.values(parts),
  }[selector] || []);
  block.shown = () => Object.entries(parts).filter(([, part]) => !part.hidden).map(([name]) => name);
  return block;
}

test('apply: the switch swaps each money chart with its twin in the picked window, and the window keeps the unit', () => {
  const money = fakeUnitBlock();
  // A block without the switch (a tokens tab) is not the switch's business.
  const plain = fakeBlock([7, 30, 90]);
  const root = { querySelectorAll: (selector) => ({ '.plan-usage-charts': [money, plain], '.plan-usage-charts[data-chart-unit]': [money] }[selector] || []) };
  assert.deepEqual(money.shown(), ['money30', 'moneyAllTime']);

  assert.equal(applyChartUnit(root, 'tokens'), 'tokens');
  assert.equal(money.getAttribute('data-chart-unit'), 'tokens');
  assert.equal(money.getAttribute('data-chart-window'), '30');
  assert.deepEqual(money.unitInputs.map((input) => input.checked), [false, true]);
  assert.deepEqual(money.windowInputs.map((input) => input.checked), [false, true, false]);
  assert.deepEqual(money.shown(), ['twin30', 'twinAllTime', 'note']);
  assert.equal(plain.getAttribute('data-chart-unit'), null);
  assert.deepEqual(plain.windowed.map((element) => element.hidden), [true, false, true]);

  // Another window in Tokens mode: its twin, and the chart that has none.
  assert.equal(applyChartWindow(root, 90), 90);
  assert.equal(money.getAttribute('data-chart-unit'), 'tokens');
  assert.deepEqual(money.unitInputs.map((input) => input.checked), [false, true]);
  assert.deepEqual(money.shown(), ['twin90', 'twinAllTime', 'alone90', 'note']);
  assert.deepEqual(plain.windowed.map((element) => element.hidden), [true, true, false]);

  // An empty window says so in both modes.
  applyChartWindow(root, 7);
  assert.deepEqual(money.shown(), ['twinAllTime', 'empty7', 'note']);
  assert.equal(applyChartUnit(root, 'cost'), 'cost');
  assert.equal(money.getAttribute('data-chart-window'), '7');
  assert.deepEqual(money.windowInputs.map((input) => input.checked), [true, false, false]);
  assert.deepEqual(money.shown(), ['moneyAllTime', 'empty7']);

  // A bad unit applies Cost; no root is no error.
  applyChartUnit(root, 'tokens');
  assert.equal(applyChartUnit(root, 'usd'), 'cost');
  assert.deepEqual(money.shown(), ['moneyAllTime', 'empty7']);
  assert.equal(applyChartUnit(null, 'tokens'), 'tokens');
});

test('apply: the switch flips the figures outside the charts too, and the "money" marks show in Tokens mode only', () => {
  const figures = {
    money: fakeElement({ 'data-figure-unit': 'cost' }),
    twin: fakeElement({ 'data-figure-unit': 'tokens', hidden: '' }),
    mark: fakeElement({ 'data-figure-unit': 'tokens', hidden: '' }),
  };
  const shown = () => Object.entries(figures).filter(([, element]) => !element.hidden).map(([name]) => name);
  // A card of figures alone: the block has the switch and no chart.
  const block = fakeElement({ 'data-chart-unit': 'cost' });
  const unitInputs = ['cost', 'tokens'].map((value) => ({ value, checked: value === 'cost' }));
  block.querySelectorAll = (selector) => (selector === '.plan-usage-chart-unit input' ? unitInputs : []);
  const root = {
    querySelectorAll: (selector) => ({
      '.plan-usage-charts': [block],
      '.plan-usage-charts[data-chart-unit]': [block],
      '[data-figure-unit]': Object.values(figures),
    }[selector] || []),
  };
  assert.deepEqual(shown(), ['money']);
  assert.equal(applyChartUnit(root, 'tokens'), 'tokens');
  assert.deepEqual(shown(), ['twin', 'mark']);
  assert.deepEqual(unitInputs.map((input) => input.checked), [false, true]);
  // Back to Cost: as it was.
  assert.equal(applyChartUnit(root, 'cost'), 'cost');
  assert.deepEqual(shown(), ['money']);
  assert.deepEqual(unitInputs.map((input) => input.checked), [true, false]);
  // A bad unit is Cost for the figures as well.
  applyChartUnit(root, 'tokens');
  applyChartUnit(root, 'usd');
  assert.deepEqual(shown(), ['money']);
});

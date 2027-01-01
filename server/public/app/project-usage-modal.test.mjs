import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  PROJECT_USAGE_CSS,
  USAGE_GEMINI_PLAN_NOTE,
  USAGE_GROK_NOTE,
  USAGE_LOADING_TEXT,
  itemUsage,
  itemUsageText,
  selectUsageTab,
  sumsOf,
  usageCostText,
  usageModalBody,
  usageModalModel,
  usageModalNode,
  usageModel,
  usageTabKey,
  usageTimeText,
  usageTokenText,
} from './project-usage-modal.mjs';
import { PROJECT_PAGE_CSS } from './project-page-view.mjs';
import { tEn } from './i18n-test-helper.mjs';
import { setActiveLocale } from './i18n-core.mjs';

// The project page's 📈 modal, its tabs and the small sums an unfolded item shows.
const { window } = new JSDOM('<!doctype html><body></body>');
const doc = window.document;
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const HOSTILE = '<img src=x onerror="window.hit=1">Walnut';

function sums(extra = {}) {
  return { turns: 0, inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, estimateUsd: null, noCostTurns: 0, costIncomplete: false, ...extra };
}

function usage(extra = {}) {
  // Counted since Wednesday 18 November: three weeks, the oldest in part.
  const weeks = ['2026-11-30', '2026-11-23', '2026-11-16']
    .map((week, i) => ({ week, ...(i === 2 ? { from: '2026-11-18' } : {}), ...sums(i === 0 ? { turns: 3, inputTokens: 1200, outputTokens: 300, cacheTokens: 4_500_000, costUsd: 1.2, estimateUsd: 3.4, noCostTurns: 1 } : { turns: i === 2 ? 2 : 0 }) }));
  return {
    measure: 'tokens+cost',
    since: '2026-11-18',
    currentWeek: '2026-11-30',
    totals: sums({ turns: 5, inputTokens: 12_500, outputTokens: 980, cacheTokens: 4_500_000, costUsd: 1.2, estimateUsd: 3.4, noCostTurns: 2, costIncomplete: true }),
    noSlice: sums({ turns: 2, inputTokens: 800, noCostTurns: 2 }),
    milestones: [{ milestoneId: 'mil_2', key: 'm2', ...sums({ turns: 3, inputTokens: 11_700, outputTokens: 980, cacheTokens: 4_500_000, costUsd: 1.2, estimateUsd: 3.4 }) }],
    slices: [{ sliceId: 'slc_s2', key: 's2', milestoneId: 'mil_2', ...sums({ turns: 3, inputTokens: 11_700, outputTokens: 980, cacheTokens: 4_500_000, costUsd: 1.2, estimateUsd: 3.4 }) }],
    weeks,
    ...extra,
  };
}

const share = (extra = {}) => ({ since: '2026-11-30', ...sums({ turns: 2, inputTokens: 900, outputTokens: 40, costUsd: 0.4 }), ...extra });

// The page's read with its usage (`?usage=1`): what the modal is built from.
function usagePage(extra = {}, activity = null) {
  const data = {
    project: { id: 'prj_walnut', key: 'walnut', name: 'Walnut' },
    milestones: [
      { id: 'mil_1', key: 'm1', title: 'Roots', slices: [{ id: 'slc_s1', key: 's1', title: 'Slice s1' }] },
      { id: 'mil_2', key: 'm2', title: 'Beds', slices: [{ id: 'slc_s2', key: 's2', title: 'Slice s2' }, { id: 'slc_s3', key: 's3', title: 'Slice s3' }] },
    ],
    activity: [
      { id: 'self', self: true, reachable: true, usage: share({ turns: 3 }) },
      { id: 'r-lab', relayId: 'instance-lab', name: 'relay A', self: false, reachable: false, usage: share(), usageAt: new Date(2026, 11, 3, 10, 42).toISOString() },
    ],
    usage: usage(extra),
  };
  if (activity) data.activity = activity(data.activity);
  return data;
}

const model = (data, options = {}) => usageModel(data, { now: NOW, ...options });
const modal = (data, options = {}) => usageModalModel(data, { now: NOW, ...options });
const body = (data, options = {}) => usageModalBody(doc, { model: modal(data, options) });
const tabsOf = (root) => [...root.querySelectorAll('[data-usage-tab]')].map((tab) => [tab.dataset.usageTab, tab.textContent, tab.getAttribute('aria-selected')]);
const shownPanels = (root) => [...root.querySelectorAll('[data-usage-panel]')].filter((panel) => !panel.hidden).map((panel) => panel.dataset.usagePanel);

test('usage: sumsOf adds items\' sums as one: turns add up, a token or cost field only where one counted it, part of the cost unknown if any', () => {
  assert.deepEqual(sumsOf([
    { turns: 2, inputTokens: 100, outputTokens: null, costUsd: 0.5, noCostTurns: 1 },
    null,
    { turns: 1, inputTokens: 50, estimateUsd: 0.25, costIncomplete: true },
  ]), { turns: 3, inputTokens: 150, outputTokens: null, cacheTokens: null, costUsd: 0.5, estimateUsd: 0.25, noCostTurns: 1, costIncomplete: true });
  assert.deepEqual(sumsOf([]), { turns: 0, inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, estimateUsd: null, noCostTurns: 0, costIncomplete: false });
});

test('usage: counts and costs read short, an estimate says so, and no cost reads as a dash', () => {
  assert.deepEqual([null, 0, 980, 12_500, 999_999, 4_500_000, 2_000_000_000].map(usageTokenText), ['—', '0', '980', '12.5k', '1000k', '4.5M', '2B']);
  assert.equal(usageCostText(sums({ costUsd: 1.2 })), '$1.20');
  assert.equal(usageCostText(sums({ estimateUsd: 3.4 })), '$3.40 estimate');
  assert.equal(usageCostText(sums({ costUsd: 1.2, estimateUsd: 3.4 })), '$1.20 + $3.40 estimate');
  assert.equal(usageCostText(sums({ costUsd: 0 })), '$0.00');
  assert.equal(usageCostText(sums({ costUsd: 0.004 })), 'under $0.01');
  assert.equal(usageCostText(sums()), '—');
});

test('usage: the totals, per milestone, per slice with the turns without a slice, and per week', () => {
  const usageOf = model(usagePage());
  assert.equal(usageOf.totalsText, 'In all: 5 turns · 12.5k input · 980 output · 4.5M cache · $1.20 + $3.40 estimate (2 turns without a cost · part of the cost not known)');
  assert.equal(usageOf.sinceText, 'Counted since 18 Nov 2026. A session linked later brings its earlier turns along, its newest 2000 turn rows at most; turns from before OAR counted usage do not count.');
  assert.deepEqual(usageOf.columns.map((column) => column.title), [tEn('projects.usage.turns'), tEn('projects.usage.input'), tEn('projects.usage.output'), tEn('projects.usage.cache'), tEn('projects.usage.cost')]);
  const [milestones, slices, weeks] = usageOf.tables;
  assert.deepEqual(milestones.rows.map((row) => [row.label, row.turns, row.input, row.cost]), [['Beds', '3', '11.7k', '$1.20 + $3.40 estimate']]);
  assert.deepEqual(slices.rows.map((row) => [row.label, row.sub || '', row.turns, row.output, row.cost, row.costNote]), [
    ['s2', 'Slice s2', '3', '980', '$1.20 + $3.40 estimate', ''],
    // Only turns without a cost: the dash, and how many they are.
    [tEn('projects.usage.noSlice'), '', '2', '—', '—', '2 turns without a cost'],
  ]);
  assert.deepEqual(weeks.rows.map((row) => [row.label, row.sub, row.current, row.turns, row.cost, row.costNote]), [
    ['Week of 30 Nov', tEn('projects.usage.thisWeek'), true, '3', '$1.20 + $3.40 estimate', '1 turn without a cost'],
    ['Week of 23 Nov', '', false, '0', '—', ''],
    ['Week of 16 Nov', 'from 18 Nov', false, '2', '—', ''],
  ]);
  // Each table its own tab, captioned as the page's block was.
  const root = body(usagePage());
  assert.deepEqual([...root.querySelectorAll('caption')].map((node) => node.textContent), [tEn('projects.usage.byMilestone'), tEn('projects.usage.bySlice'), tEn('projects.usage.byWeek')]);
  const cell = root.querySelector('.project-usage-weeks tbody tr.is-current .project-usage-cost');
  assert.equal(cell.dataset.label, tEn('projects.usage.cost'));
  assert.equal(cell.textContent, '$1.20 + $3.40 estimate1 turn without a cost');
  assert.ok(root.querySelector('.project-usage-slices tr.is-loose'));
  assert.equal(root.querySelector('.project-usage-weeks tbody tr:last-child .project-usage-sub').textContent, 'from 18 Nov');
});

test('usage: the week counting began in reads "from" that day, this week too', () => {
  const started = usagePage({ since: '2026-12-01', weeks: [{ week: '2026-11-30', from: '2026-12-01', ...sums({ turns: 1 }) }] });
  const [row] = model(started).tables.find((table) => table.id === 'weeks').rows;
  assert.deepEqual([row.label, row.sub, row.current], ['Week of 30 Nov', 'this week · from 1 Dec', true]);
});

test('usage: a Grok cost carries its note; a Gemini plan cost is marked an estimate, unconfirmed; without either there is none', () => {
  assert.deepEqual(model(usagePage({ grokEstimate: true })).notes, [USAGE_GROK_NOTE]);
  assert.match(USAGE_GROK_NOTE, /API key can't be told apart/);
  assert.deepEqual(model(usagePage()).notes, []);
  assert.deepEqual(model(usagePage({ geminiPlanEstimate: true })).notes, [USAGE_GEMINI_PLAN_NOTE]);
  assert.match(USAGE_GEMINI_PLAN_NOTE, /estimate, unconfirmed/);
  assert.deepEqual(model(usagePage({ grokEstimate: true, geminiPlanEstimate: true })).notes, [USAGE_GROK_NOTE, USAGE_GEMINI_PLAN_NOTE]);
  const root = body(usagePage({ grokEstimate: true }), { active: 'notes' });
  assert.equal(root.querySelector('[data-usage-panel="notes"] .project-usage-note').textContent, USAGE_GROK_NOTE);
});

test('usage: each relay\'s share; a sleeping one with its last known values and their time, an older one needing a newer OAR', () => {
  const fixed = (value) => (value ? 'at 10:42' : '');
  assert.deepEqual(model(usagePage(), { formatTime: fixed }).relays, [
    'This relay: 3 turns · 900 input · 40 output · — cache · $0.40.',
    'relay A: asleep, last known values from at 10:42: 2 turns · 900 input · 40 output · — cache · $0.40.',
  ]);
  const older = usagePage({}, (relays) => [relays[0], { ...relays[1], reachable: true, usage: null, usageAt: null, usageMissing: true }]);
  assert.equal(model(older).relays[1], 'relay A: usage needs a newer OAR there.');
  const unknown = usagePage({}, (relays) => [relays[0], { ...relays[1], usage: null, usageAt: null }]);
  assert.equal(model(unknown).relays[1], 'relay A: asleep, no usage known yet.');
  const cut = usagePage({}, (relays) => [relays[0], { ...relays[1], reachable: true, usage: share({ truncated: true }) }]);
  assert.equal(model(cut).relays[1], 'relay A: 2 turns · 900 input · 40 output · — cache · $0.40. Its oldest turns without a slice are left out.');
  // A paired relay's view of the home's page: the home's share shows; a third relay's is on the home's
  // page only if the home has one (it may need a newer OAR there, or know none yet), so the line promises none.
  const viewed = usagePage({}, (relays) => [{ ...relays[0], self: true }, { relayId: 'rly_home', name: 'relay B', home: true, reachable: true, usage: share() }, { relayId: 'rly_c', name: 'relay C', reachable: false, seenAt: null }, { relayId: 'rly_d', name: 'relay D', reachable: true, seenAt: null }]);
  assert.deepEqual(model({ ...viewed, homeRelayId: 'rly_home' }).relays.slice(1), [
    'relay B: 2 turns · 900 input · 40 output · — cache · $0.40.',
    tEn('projects.usage.asleepOnHome', { name: 'relay C' }),
    tEn('projects.usage.onHome', { name: 'relay D' }),
  ]);
  for (const key of ['projects.usage.asleepOnHome', 'projects.usage.onHome']) assert.match(tEn(key, { name: 'relay C' }), /if the home relay has one/, key);
  // This relay alone: no share lines, and no Relays tab.
  assert.deepEqual(model(usagePage({}, (relays) => [relays[0]])).relays, []);
  assert.equal(modal(usagePage({}, (relays) => [relays[0]])).tabs.some((tab) => tab.id === 'relays'), false);
  assert.equal(body(usagePage(), { formatTime: fixed }).querySelectorAll('[data-usage-panel="relays"] .project-usage-relay').length, 2);
});

test('usage: the time a sleeping relay was last known reads as this browser\'s clock time, with the day once it is not today', () => {
  const at = new Date(2026, 11, 3, 10, 42);
  assert.equal(usageTimeText(at.toISOString(), new Date(2026, 11, 3, 18, 0).getTime()), '10:42');
  assert.equal(usageTimeText(at.toISOString(), new Date(2026, 11, 5, 9, 0).getTime()), '3 Dec, 10:42');
  assert.equal(usageTimeText('', NOW), '');
  assert.equal(usageTimeText('not a time', NOW), '');
});

test('usage: each measure shows only its columns', () => {
  const tokens = model(usagePage({ measure: 'tokens' }));
  assert.deepEqual(tokens.columns.map((column) => column.id), ['turns', 'input', 'output', 'cache']);
  assert.equal(tokens.totalsText, 'In all: 5 turns · 12.5k input · 980 output · 4.5M cache');
  const cost = model(usagePage({ measure: 'cost' }));
  assert.deepEqual(cost.columns.map((column) => column.id), ['turns', 'cost']);
  assert.equal(cost.totalsText, 'In all: 5 turns · $1.20 + $3.40 estimate (2 turns without a cost · part of the cost not known)');
  assert.deepEqual([...body(usagePage({ measure: 'cost' })).querySelectorAll('.project-usage-slices thead th')].map((node) => node.textContent), [tEn('projects.usage.slice'), tEn('projects.usage.turns'), tEn('projects.usage.cost')]);
  assert.deepEqual(model(usagePage()).columns.map((column) => column.id), ['turns', 'input', 'output', 'cache', 'cost']);
});

test('usage: nothing counted yet says counting starts now; a relay that cannot count says so', () => {
  const none = usagePage({ since: null, totals: sums(), noSlice: null, milestones: [], slices: [] });
  const usageOf = model(none);
  assert.equal(usageOf.emptyText, tEn('projects.usage.empty'));
  assert.deepEqual([usageOf.totalsText, usageOf.sinceText, usageOf.tables.length], ['', '', 0]);
  const notCounted = { ...usagePage(), usage: null };
  assert.equal(model(notCounted).emptyText, tEn('projects.usage.notCounted'));
  assert.equal(body(notCounted).querySelector('[data-usage-panel="totals"] .project-usage-empty').textContent, tEn('projects.usage.notCounted'));
  // A paired relay's view of the home's page: an older OAR on either side, never "not counted".
  const remote = { ...notCounted, homeRelayId: 'rly_home' };
  assert.equal(model(remote).emptyText, tEn('projects.usage.missingRemote'));
});

test('usage: slice and milestone titles and relay names are text', () => {
  const data = usagePage();
  data.milestones[1].title = HOSTILE;
  data.milestones[1].slices[0].title = HOSTILE;
  data.activity[1].name = HOSTILE;
  const root = usageModalNode(doc, { projectName: HOSTILE, model: modal(data, { formatTime: () => '10:42' }) });
  assert.equal(root.querySelector('img'), null);
  assert.equal(root.querySelector('#project-usage-title').textContent, `Usage: ${HOSTILE}`);
  assert.equal(root.querySelector('.project-usage-milestones .project-usage-label').textContent, HOSTILE);
  assert.equal(root.querySelector('.project-usage-slices .project-usage-sub').textContent, HOSTILE);
  assert.ok([...root.querySelectorAll('.project-usage-relay')].some((node) => node.textContent.startsWith(`${HOSTILE}: asleep`)));
});

test('modal model: a tab per part in order, each with something to show, the first one active unless another is asked for', () => {
  const all = modal(usagePage({ grokEstimate: true }));
  assert.deepEqual(all.tabs.map((tab) => [tab.id, tab.label, tab.active]), [
    ['totals', tEn('projects.usage.inAll'), true], ['milestones', tEn('projects.usage.byMilestone'), false], ['slices', tEn('projects.usage.bySlice'), false], ['weeks', tEn('projects.usage.byWeek'), false], ['relays', tEn('projects.usage.relays'), false], ['notes', tEn('projects.usage.notes'), false],
  ]);
  assert.equal(all.active, 'totals');
  assert.equal(modal(usagePage(), { active: 'weeks' }).active, 'weeks');
  assert.equal(modal(usagePage(), { active: 'notes' }).active, 'totals', 'a tab not there falls back to the first');
  // Nothing counted, this relay alone: the totals tab only.
  const none = usagePage({ since: null, totals: sums(), noSlice: null, milestones: [], slices: [], weeks: [] }, (relays) => [relays[0]]);
  assert.deepEqual(modal(none).tabs.map((tab) => tab.id), ['totals']);
  assert.deepEqual(modal({ usage: null }).tabs.map((tab) => tab.id), ['totals']);
});

test('modal body: one panel per tab, only the active one shown; In all holds the totals and "Counted since"', () => {
  const root = body(usagePage());
  assert.equal(root.querySelector('[role="tablist"]').classList.contains('plan-usage-tab-strip'), true, 'the provider modals\' tab look');
  assert.deepEqual(tabsOf(root), [['totals', tEn('projects.usage.inAll'), 'true'], ['milestones', tEn('projects.usage.byMilestone'), 'false'], ['slices', tEn('projects.usage.bySlice'), 'false'], ['weeks', tEn('projects.usage.byWeek'), 'false'], ['relays', tEn('projects.usage.relays'), 'false']]);
  assert.deepEqual(shownPanels(root), ['totals']);
  const totals = root.querySelector('[data-usage-panel="totals"]');
  assert.match(totals.querySelector('.project-usage-totals').textContent, /^In all: 5 turns/);
  assert.equal(totals.querySelector('.project-page-note').textContent, 'Counted since 18 Nov 2026. A session linked later brings its earlier turns along, its newest 2000 turn rows at most; turns from before OAR counted usage do not count.');
  for (const tab of root.querySelectorAll('[role="tab"]')) {
    const panel = root.querySelector(`#${tab.getAttribute('aria-controls')}`);
    assert.equal(panel.getAttribute('aria-labelledby'), tab.id);
  }
  const loading = usageModalBody(doc, {});
  assert.deepEqual([loading.querySelectorAll('[role="tab"]').length, loading.textContent], [0, USAGE_LOADING_TEXT]);
  assert.equal(usageModalBody(doc, { text: 'No answer.' }).textContent, 'No answer.');
});

test('modal: switching tabs shows that panel alone; an unknown tab changes nothing', () => {
  const root = usageModalNode(doc, { projectName: 'Walnut', model: modal(usagePage()) });
  assert.equal(root.tagName, 'DIALOG');
  assert.equal(root.querySelector('.project-usage-close').getAttribute('aria-label'), tEn('common.action.close'));
  assert.equal(selectUsageTab(root, 'weeks'), true);
  assert.deepEqual(shownPanels(root), ['weeks']);
  assert.deepEqual(tabsOf(root).filter(([, , on]) => on === 'true').map(([id]) => id), ['weeks']);
  assert.equal(root.querySelector('[data-usage-tab="weeks"]').classList.contains('active'), true);
  assert.equal(selectUsageTab(root, 'nope'), false);
  assert.deepEqual(shownPanels(root), ['weeks']);
  // Still loading: the title and Close, a line, no tabs.
  const waiting = usageModalNode(doc, { projectName: 'Walnut' });
  assert.equal(waiting.querySelector('#project-usage-title').textContent, 'Usage: Walnut');
  assert.equal(waiting.querySelector('.project-usage-message').textContent, USAGE_LOADING_TEXT);
});

test('modal keys: ←/→ go round the tabs, Home and End to the first and last, each shown and focused; other keys and other targets do nothing', () => {
  const root = usageModalNode(doc, { projectName: 'Walnut', model: modal(usagePage()) });
  doc.body.append(root);
  const press = (key, target = doc.activeElement) => {
    const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    Object.defineProperty(event, 'target', { value: target });
    return [usageTabKey(root, event), event.defaultPrevented];
  };
  const focused = () => doc.activeElement?.dataset.usageTab;
  root.querySelector('[data-usage-tab="totals"]').focus();
  assert.deepEqual(press('ArrowRight'), [true, true]);
  assert.deepEqual([focused(), shownPanels(root)], ['milestones', ['milestones']]);
  assert.equal(root.querySelector('[data-usage-tab="milestones"]').tabIndex, 0);
  assert.equal(root.querySelector('[data-usage-tab="totals"]').tabIndex, -1);
  press('End');
  assert.deepEqual([focused(), shownPanels(root)], ['relays', ['relays']]);
  press('ArrowRight');
  assert.deepEqual([focused(), shownPanels(root)], ['totals', ['totals']], 'round past the last');
  press('ArrowLeft');
  assert.equal(focused(), 'relays', 'round before the first');
  press('Home');
  assert.deepEqual([focused(), shownPanels(root)], ['totals', ['totals']]);
  assert.deepEqual(press('Enter'), [false, false]);
  assert.deepEqual(press('ArrowRight', root.querySelector('.project-usage-close')), [false, false]);
  assert.deepEqual(shownPanels(root), ['totals']);
  root.remove();
});

test('item sums: from the read\'s usageSums, or from an older home\'s whole usage block; a line per item, none without turns', () => {
  const fromSums = itemUsage({ usageSums: {
    measure: 'tokens',
    slices: { slc_s2: sums({ turns: 3, inputTokens: 1200, outputTokens: 300, cacheTokens: 0 }) },
    milestones: { mil_2: sums({ turns: 4 }) },
    releaseGroups: { rel_a: sums({ turns: 1, inputTokens: 5 }) },
  }, usage: usage() });
  assert.equal(fromSums.measure, 'tokens');
  assert.deepEqual([...fromSums.slices.keys()], ['slc_s2']);
  assert.equal(itemUsageText(fromSums.slices.get('slc_s2'), fromSums.measure), 'Usage: 3 turns · 1.2k input · 300 output · 0 cache');
  assert.equal(itemUsageText(fromSums.milestones.get('mil_2'), 'cost'), 'Usage: 4 turns · —');
  assert.equal(fromSums.releaseGroups.get('rel_a').turns, 1);
  // An older home sends the whole block on every read: its rows by id.
  const older = itemUsage({ usage: usage({ releaseGroups: [{ releaseGroupId: 'rel_a', key: '1.0', ...sums({ turns: 2 }) }] }) });
  assert.equal(older.measure, 'tokens+cost');
  assert.equal(itemUsageText(older.slices.get('slc_s2'), older.measure), 'Usage: 3 turns · 11.7k input · 980 output · 4.5M cache · $1.20 + $3.40 estimate');
  assert.equal(older.milestones.get('mil_2').turns, 3);
  assert.equal(older.releaseGroups.get('rel_a').turns, 2);
  const none = itemUsage({});
  assert.deepEqual([none.measure, none.slices.size, none.milestones.size, none.releaseGroups.size], ['', 0, 0, 0]);
  assert.equal(itemUsageText(sums(), 'tokens'), '');
  assert.equal(itemUsageText(null, 'tokens'), '');
});

test('usage: the tables stack at phone width, and line up from table to table on a wide screen', () => {
  assert.ok(PROJECT_PAGE_CSS.includes(PROJECT_USAGE_CSS), 'the page carries the modal\'s look');
  const phone = PROJECT_USAGE_CSS.slice(PROJECT_USAGE_CSS.indexOf('@media (max-width: 640px)'));
  assert.match(phone, /\.project-usage-table thead \{ display: none; \}/);
  assert.match(phone, /\.project-usage-table td::before \{ content: attr\(data-label\)/);
  // A caption left as table-caption would be as narrow as a letter.
  assert.match(phone, /\.project-usage-table caption \{ display: block; \}/);
  const wide = PROJECT_USAGE_CSS.slice(0, PROJECT_USAGE_CSS.indexOf('@media'));
  assert.match(wide, /\.project-usage-table \{[^}]*table-layout: fixed;/);
  assert.match(wide, /\.project-usage-table th:first-child \{ width: \d+%; \}/);
  assert.match(wide, /\.project-usage-panel\[hidden\] \{ display: none; \}/);
});

test('an English page keeps the fixed dollar amounts and month names; another language formats its own', () => {
  const at = new Date(2026, 8, 3, 10, 42);
  const later = new Date(2026, 8, 5, 9, 0).getTime();
  assert.equal(usageCostText(sums({ costUsd: 1234.5 })), '$1234.50');
  assert.equal(usageTimeText(at.toISOString(), later), '3 Sep, 10:42');
  setActiveLocale('de', {});
  try {
    const money = new Intl.NumberFormat('de', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const month = new Intl.DateTimeFormat('de', { month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2000, 8, 15)));
    assert.equal(usageCostText(sums({ costUsd: 1234.5 })), money.format(1234.5));
    assert.equal(usageTimeText(at.toISOString(), later), `3 ${month}, 10:42`);
  } finally {
    setActiveLocale('en');
  }
  // An English page in a de-DE browser formats in de-DE elsewhere, yet keeps these.
  setActiveLocale('en', {}, 'de-DE');
  try {
    assert.equal(usageCostText(sums({ costUsd: 1234.5 })), '$1234.50');
    assert.equal(usageTimeText(at.toISOString(), later), '3 Sep, 10:42');
  } finally {
    setActiveLocale('en');
  }
});

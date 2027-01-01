import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { tEn } from './i18n-test-helper.mjs';

import {
  arrangePipelines,
  createOrganizerActions,
  matchesSearch,
  normalizeTag,
  paintQuickBar,
  renderPauseSwitch,
  renderQuickBar,
  sectionPipelines,
  sortPipelines,
} from './pipeline-org-view.mjs';
import { normalizeTag as serverNormalizeTag } from '../../services/pipeline-organizer.mjs';
import { renderPipelineList } from './pipelines-view.mjs';

const { document: doc } = new JSDOM('<!doctype html><body></body>').window;

const row = (key, extra = {}) => ({ id: `ppl_${key}`, key, title: '', state: 'active', version: 1, updatedAt: '2026-12-01T08:00:00.000Z', controls: [], ...extra }); // i18n-ignore: state, attention and group-by values are data
const EMPTY_ORG = { quick: [], sort: 'name', tagCounts: {} };
const VIEW = { search: '', tags: [], attention: false };
const orgState = (organizer = EMPTY_ORG, view = VIEW, extra = {}) => ({ view, tagEditor: null, picker: null, quickEdit: false, organizer, ...extra });
const keys = (root) => [...root.querySelectorAll('.pipeline-row')].map((node) => node.dataset.pipelineId.replace('ppl_', ''));

// -- FIND ---------------------------------------------------------------------------

test('the tag normaliser is the relay\'s', () => {
  for (const raw of ['  Night  Build ', 'A/B', '', 'Ünïcode.v2_x', 'x'.repeat(30)]) assert.equal(normalizeTag(raw), serverNormalizeTag(raw), raw);
});

test('search: key, title and the use line, case-insensitive', () => {
  const pipeline = row('nightly-build', { title: 'Asset Builder', use: 'Run after a merge, with the ticket id' });
  assert.equal(matchesSearch(pipeline, 'NIGHTLY'), true);
  assert.equal(matchesSearch(pipeline, 'asset'), true);
  assert.equal(matchesSearch(pipeline, 'ticket id'), true, 'the use line counts');
  assert.equal(matchesSearch(pipeline, 'deploy'), false);
  assert.equal(matchesSearch(pipeline, '  '), true);
});

test('chips AND together; Needs attention keeps only pipelines with a reason', () => {
  const list = [
    row('a', { org: { pinned: null, tags: ['nightly', 'assets'] }, attention: [] }),
    row('b', { org: { pinned: null, tags: ['nightly'] }, attention: ['problems'] }), // i18n-ignore: state, attention and group-by values are data
    row('c', { org: { pinned: null, tags: ['assets'] }, attention: ['agents_off_by_edit'] }),
  ];
  assert.deepEqual(arrangePipelines(list, { tags: ['nightly'] }).rest.map((p) => p.key), ['a', 'b']);
  assert.deepEqual(arrangePipelines(list, { tags: ['nightly', 'assets'] }).rest.map((p) => p.key), ['a']);
  assert.deepEqual(arrangePipelines(list, { attention: true }).rest.map((p) => p.key), ['b', 'c']);
  assert.equal(arrangePipelines(list, {}).attentionCount, 2);
});

test('sort: name keeps the relay\'s order, last run puts never-run last, last change by updatedAt', () => {
  const list = [
    row('a', { updatedAt: '2026-12-01T08:00:00.000Z' }),
    row('b', { updatedAt: '2026-12-03T08:00:00.000Z', runs: { last: { state: 'succeeded', at: '2026-12-02T08:00:00.000Z' } } }),
    row('c', { updatedAt: '2026-12-02T08:00:00.000Z', runs: { last: { state: 'failed', at: '2026-12-04T08:00:00.000Z' } } }), // i18n-ignore: state, attention and group-by values are data
  ];
  assert.deepEqual(sortPipelines(list, 'name').map((p) => p.key), ['a', 'b', 'c']);
  assert.deepEqual(sortPipelines(list, 'last_run').map((p) => p.key), ['c', 'b', 'a']);
  assert.deepEqual(sortPipelines(list, 'last_change').map((p) => p.key), ['b', 'c', 'a']);
});

test('no organizer data: the plain list; an empty organizer: the same rows plus the search line and each row\'s tools', () => {
  const list = [row('alpha', { title: 'Alpha' }), row('beta', { controls: [{ key: 'window', type: 'switch', title: 'Window', value: 'off' }] })];
  const plain = renderPipelineList(doc, { pipelines: list });
  assert.equal(plain.querySelector('.pipelines-org-head'), null);
  assert.equal(plain.querySelector('.pipeline-row-org'), null);
  const organized = renderPipelineList(doc, { pipelines: list, org: orgState() });
  assert.ok(organized.querySelector('[data-pipeline-org-search]'));
  assert.ok(organized.querySelector('[data-pipeline-org-sort]'));
  assert.equal(organized.querySelector('.pipelines-org-chips'), null, 'no chips without tags or attention');
  assert.equal(organized.querySelector('.pipelines-quick-bar'), null, 'no bar without entries');
  assert.equal(organized.querySelector('.pipelines-group-heading'), null, 'no headings without pins');
  // The rows are today's, apart from the row tools.
  const strip = (root) => {
    const copy = root.querySelector('.pipelines-list').cloneNode(true);
    for (const node of copy.querySelectorAll('.pipeline-row-org')) node.remove();
    return copy.outerHTML;
  };
  assert.equal(strip(organized), strip(plain));
  const tools = organized.querySelector('.pipeline-row-org');
  assert.deepEqual([...tools.querySelectorAll('button')].map((node) => node.textContent || node.querySelector('.pipeline-switch-label')?.textContent), ['🏷', '📌', tEn('pipelines.org.agentsMayRun'), '⚡']);
});

test('a tag an agent added carries 🤖 on its row; the owner\'s does not', () => {
  const list = [row('alpha', { org: { pinned: null, tags: ['nightly', 'ops'], agentTags: ['ops'] } })];
  const root = renderPipelineList(doc, { pipelines: list, org: orgState({ quick: [], sort: 'name', tagCounts: { nightly: 1, ops: 1 } }) });
  assert.deepEqual([...root.querySelectorAll('.pipeline-row-org [data-pipeline-org-chip]')].map((node) => [node.textContent, node.title]), [['nightly', ''], ['ops 🤖', tEn('pipelines.org.tagByAgent', { tag: 'ops' })]]);
});

test('a header chip that filters lets go on a right click or Shift+Delete, by its own click; one that does not only keeps the browser menu off; each says so in its name', () => {
  const list = [row('alpha', { org: { pinned: null, tags: ['nightly', 'ops'] }, attention: ['last_run_failed'] })]; // i18n-ignore: state, attention and group-by values are data
  const root = renderPipelineList(doc, { pipelines: list, org: orgState({ quick: [], sort: 'name', tagCounts: { nightly: 1, ops: 1 } }, { search: '', tags: ['nightly'], attention: true }) });
  doc.body.replaceChildren(root);
  const clicked = [];
  root.addEventListener('click', (event) => clicked.push(event.target.dataset.pipelineOrgChip || event.target.dataset.pipelineOrgAttention));
  const chip = (name) => root.querySelector(`.pipelines-org-chips [data-pipeline-org-chip="${name}"]`);
  const attention = root.querySelector('.pipelines-org-chips [data-pipeline-org-attention]');
  const rightClick = (node) => {
    const event = new doc.defaultView.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    node.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const hint = tEn('common.filter.resetHint');
  assert.deepEqual([chip('nightly').title, chip('nightly').getAttribute('aria-label')], [`nightly 1 · ${hint}`, `nightly 1 · ${hint}`]);
  assert.equal(attention.title, `${tEn('pipelines.org.needsAttention', { count: 1 })} · ${hint}`);
  assert.equal(rightClick(chip('ops')), true, 'no browser menu on a chip');
  assert.deepEqual(clicked, [], 'not chosen: nothing to let go');
  assert.equal(rightClick(chip('nightly')), true);
  assert.equal(rightClick(attention), true);
  assert.deepEqual(clicked, ['nightly', '1'], 'each by its own click');
  chip('nightly').dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Delete', shiftKey: true, bubbles: true, cancelable: true })); // i18n-ignore: a KeyboardEvent key name
  assert.deepEqual(clicked, ['nightly', '1', 'nightly']);
  assert.equal(rightClick(root.querySelector('[data-pipeline-org-search]')), false, 'elsewhere the browser menu stays');
  const rowChip = root.querySelector('.pipeline-row-org [data-pipeline-org-chip="nightly"]');
  assert.equal(rightClick(rowChip), false, 'a row\'s tag is no filter');
  assert.equal(rowChip.title, '');
  doc.body.replaceChildren();
});

test('the header: chips with counts, the attention chip with its count, the sort read back; Clear on an empty result', () => {
  const list = [
    row('alpha', { org: { pinned: null, tags: ['nightly'] }, attention: ['last_run_failed'], runs: { last: { state: 'failed', at: '2026-12-01T09:00:00.000Z' } } }), // i18n-ignore: state, attention and group-by values are data
    row('beta', { org: { pinned: null, tags: [] }, attention: ['agents_off_by_edit'], agentsMayRun: false }),
  ];
  const organizer = { quick: [], sort: 'last_change', tagCounts: { nightly: 1 } };
  const root = renderPipelineList(doc, { pipelines: list, org: orgState(organizer) });
  assert.deepEqual([...root.querySelectorAll('.pipelines-org-chips button')].map((node) => node.textContent), [tEn('pipelines.org.needsAttention', { count: 2 }), 'nightly 1']);
  assert.equal(root.querySelector('[data-pipeline-org-sort]').value, 'last_change');
  const badges = (key) => [...root.querySelector(`[data-pipeline-id="ppl_${key}"]`).querySelectorAll('.pipeline-warn-badge')].map((node) => node.textContent);
  assert.deepEqual(badges('alpha'), [tEn('pipelines.org.attentionLastRunFailed')]);
  assert.deepEqual(badges('beta'), [tEn('pipelines.org.attentionAgentsOff')]);
  const none = renderPipelineList(doc, { pipelines: list, org: orgState(organizer, { search: 'zzz', tags: [], attention: false }) });
  assert.match(none.querySelector('.pipelines-empty').textContent, /No pipeline matches/);
  assert.ok(none.querySelector('[data-pipeline-org-clear]'));
  // A match is marked in the name and the key; the use line shows under the row.
  const marked = renderPipelineList(doc, { pipelines: [row('alpha', { title: 'Alpha one', use: 'when alpha is due' })], org: orgState(EMPTY_ORG, { search: 'alp', tags: [], attention: false }) });
  assert.deepEqual([...marked.querySelectorAll('mark')].map((node) => node.textContent), ['Alp', 'alp']);
  assert.equal(marked.querySelector('.pipeline-use').textContent, 'when alpha is due');
});

// -- PINS ---------------------------------------------------------------------------

test('pins: pinned rows first in pin order (never sorted), under Pinned and All pipelines', () => {
  const list = [
    row('a', { org: { pinned: null, tags: [] }, updatedAt: '2026-12-05T08:00:00.000Z' }),
    row('b', { org: { pinned: 1, tags: [] }, updatedAt: '2026-12-09T08:00:00.000Z' }),
    row('c', { org: { pinned: 0, tags: [] }, updatedAt: '2026-12-01T08:00:00.000Z' }),
    row('d', { org: { pinned: null, tags: [] }, updatedAt: '2026-12-07T08:00:00.000Z' }),
  ];
  const root = renderPipelineList(doc, { pipelines: list, org: orgState({ ...EMPTY_ORG, sort: 'last_change' }) });
  assert.deepEqual([...root.querySelectorAll('.pipelines-group-heading')].map((node) => node.textContent), [tEn('pipelines.view.pinned'), tEn('pipelines.view.allPipelines')]);
  assert.deepEqual(keys(root), ['c', 'b', 'd', 'a']);
  assert.ok(root.querySelector('[data-pipeline-id="ppl_c"] [data-pipeline-org-drag]'), 'a pinned row has its handle');
  assert.equal(root.querySelector('[data-pipeline-id="ppl_a"] [data-pipeline-org-drag]'), null);
});

test('the Quick switches bar: hidden with no entries; each kind as a toggle; a draft greyed; pause locked while the file pauses', () => {
  assert.equal(renderQuickBar(doc, { organizer: EMPTY_ORG, pipelines: [row('a')] }), null);
  const a = row('a', { title: 'Alpha', controls: [{ key: 'window', type: 'switch', title: 'Window', value: 'on' }], agentsMayRun: true });
  const b = row('b', { state: 'draft', paused: true, pausedBy: ['file'] }); // i18n-ignore: state, attention and group-by values are data
  const organizer = { ...EMPTY_ORG, quick: [
    { id: 'pq_1', pipelineId: a.id, kind: 'control', controlKey: 'window' },
    { id: 'pq_2', pipelineId: a.id, kind: 'agents_may_run', controlKey: '' },
    { id: 'pq_3', pipelineId: b.id, kind: 'pause', controlKey: '' },
    { id: 'pq_4', pipelineId: 'ppl_gone', kind: 'pause', controlKey: '' },
  ] };
  const bar = renderQuickBar(doc, { organizer, pipelines: [a, b] });
  const entries = [...bar.querySelectorAll('.pipelines-quick-entry')];
  assert.equal(entries.length, 3, 'an entry of a pipeline not listed is not shown');
  assert.deepEqual(entries.map((node) => node.querySelector('.pipeline-switch-label').textContent), [tEn('pipelines.org.quickLabel', { name: 'Alpha', switch: 'Window' }), tEn('pipelines.org.quickLabel', { name: 'Alpha', switch: tEn('pipelines.org.agentsMayRun') }), tEn('pipelines.org.quickPausedInFile', { label: tEn('pipelines.org.quickLabelDraft', { name: 'b', switch: tEn('pipelines.org.paused') }) })]);
  assert.deepEqual(entries.map((node) => node.querySelector('[role="switch"]').getAttribute('aria-checked')), ['true', 'true', 'true']);
  assert.ok(entries[2].classList.contains('is-draft'));
  assert.equal(entries[2].querySelector('button').disabled, true);
  assert.equal(bar.querySelector('[data-pipeline-quick-remove]'), null, 'no × outside edit mode');
  assert.ok(renderQuickBar(doc, { organizer, pipelines: [a, b], editing: true }).querySelector('[data-pipeline-quick-remove="pq_1"]'));
  // A flip elsewhere: the bar's control toggle painted in place.
  a.controls = [{ key: 'window', type: 'switch', title: 'Window', value: 'off' }];
  paintQuickBar(bar, [a, b]);
  assert.equal(entries[0].querySelector('[role="switch"]').getAttribute('aria-checked'), 'false');
});

test('the pause switch on the pipeline page: locked while the file pauses', () => {
  const free = renderPauseSwitch(doc, row('a', { paused: true, pausedBy: ['switch'] }));
  assert.equal(free.querySelector('[data-pipeline-pause]').disabled, false);
  assert.equal(free.querySelector('[data-pipeline-pause]').getAttribute('aria-checked'), 'true');
  const filed = renderPauseSwitch(doc, row('a', { paused: true, pausedBy: ['file'] })); // i18n-ignore: state, attention and group-by values are data
  assert.equal(filed.querySelector('[data-pipeline-pause]').disabled, true);
  assert.match(filed.textContent, /edit the file to resume/);
  // No organizer (0088 failed): no switch, as the list shows none of it.
  assert.equal(renderPauseSwitch(doc, row('a'), { available: false }), null);
});

// -- the actions ------------------------------------------------------------------------

const mapStorage = (map) => ({ getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) });

function actions(list, organizer = { ...EMPTY_ORG }, { store = new Map(), local = new Map(), keepStorage = mapStorage(local) } = {}) {
  const calls = [];
  const flips = [];
  const notices = [];
  let renders = 0;
  let reloads = 0;
  const org = createOrganizerActions({
    request: async (method, url, body) => {
      calls.push([method, url, body]);
      return { ok: true, body: { ok: true } };
    },
    pipelineUrl: (id, rest = '') => `/api/pipelines/${encodeURIComponent(id)}${rest}`,
    pipelines: () => list,
    organizer: () => organizer,
    reload: async () => { reloads += 1; },
    renderNow: () => { renders += 1; },
    notice: (text) => notices.push(text),
    flip: async (id, key) => flips.push([id, key]),
    storage: mapStorage(store),
    keepStorage,
  });
  return { org, calls, flips, notices, store, local, renders: () => renders, reloads: () => reloads };
}

const node = (html) => {
  const box = doc.createElement('div');
  box.innerHTML = html;
  return box.firstElementChild;
};

test('the tag editor posts the normalised list; × posts the list without it', async () => {
  const list = [row('a', { org: { pinned: null, tags: ['assets'] } })];
  const h = actions(list);
  await h.org.addTag('ppl_a', '  Night  Build ');
  assert.deepEqual(h.calls.at(-1), ['POST', '/api/pipeline-organizer/pipelines/ppl_a', { tags: ['assets', 'night-build'] }]);
  await h.org.addTag('ppl_a', 'a/b');
  assert.equal(h.calls.length, 1, 'a tag that cannot be one is not sent');
  assert.match(h.org.state().tagEditor.error, /Letters, digits/);
  h.org.click(node('<button data-pipeline-org-tag-remove="assets" data-pipeline-org-tag-of="ppl_a"></button>'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls.at(-1), ['POST', '/api/pipeline-organizer/pipelines/ppl_a', { tags: [] }]);
});

test('the sort saves; chips and search are kept in the browser', async () => {
  const organizer = { ...EMPTY_ORG };
  const h = actions([row('a')], organizer);
  const select = node('<select data-pipeline-org-sort><option value="last_run">x</option></select>');
  select.value = 'last_run';
  assert.equal(h.org.change(select), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls.at(-1), ['POST', '/api/pipeline-organizer/settings', { sort: 'last_run' }]);
  assert.equal(organizer.sort, 'last_run');
  h.org.click(node('<button data-pipeline-org-chip="nightly"></button>'));
  const search = node('<input data-pipeline-org-search>');
  search.value = 'deploy';
  h.org.input(search);
  assert.deepEqual(JSON.parse(h.store.get('oar-pipelines-organizer-view')), { search: 'deploy', tags: ['nightly'], attention: false });
  assert.equal(h.calls.length, 1, 'filters are not sent to the relay');
});

const GROUP_BY_KEY = 'oar-pipelines-group-by';
const pickGroupBy = (h, value) => {
  const pick = node(`<select data-pipeline-org-group-by><option value="${value}">x</option></select>`);
  pick.value = value;
  h.org.change(pick);
};

test('Group by is kept in localStorage across a reload; search and chips stay with the tab', () => {
  const local = new Map();
  const first = actions([row('a')], undefined, { local });
  pickGroupBy(first, 'family');
  const search = node('<input data-pipeline-org-search>');
  search.value = 'deploy';
  first.org.input(search);
  assert.equal(local.get(GROUP_BY_KEY), 'family');
  // A reload or relaunch: a new tab session, the same localStorage.
  const again = actions([row('a')], undefined, { local });
  assert.equal(again.org.state().view.groupBy, 'family');
  assert.equal(again.org.state().view.search, '');
  assert.deepEqual(again.org.state().view.tags, []);
  // The same tab keeps its search.
  const sameTab = actions([row('a')], undefined, { local, store: first.store });
  assert.equal(sameTab.org.state().view.search, 'deploy');
});

test('Group by: another tab\'s filters never overwrite a newer choice', () => {
  const local = new Map();
  const tabA = actions([row('a')], undefined, { local });
  const tabB = actions([row('a')], undefined, { local });
  pickGroupBy(tabB, 'family');
  const search = node('<input data-pipeline-org-search>');
  search.value = 'deploy';
  tabA.org.input(search);
  tabA.org.click(node('<button data-pipeline-org-chip="nightly"></button>'));
  tabA.org.click(node('<button data-pipeline-org-attention="1"></button>'));
  tabA.org.click(node('<button data-pipeline-org-clear="1"></button>'));
  assert.equal(local.get(GROUP_BY_KEY), 'family');
  assert.equal(actions([row('a')], undefined, { local }).org.state().view.groupBy, 'family');
});

test('Group by moves once from the old per-session entry, then localStorage wins', () => {
  const store = new Map([['oar-pipelines-organizer-view', JSON.stringify({ search: '', tags: [], attention: false, groupBy: 'group' })]]);
  const local = new Map();
  const h = actions([row('a')], undefined, { store, local });
  assert.equal(h.org.state().view.groupBy, 'group');
  assert.equal(local.get(GROUP_BY_KEY), 'group', 'the old choice is written to localStorage');
  local.set(GROUP_BY_KEY, 'none'); // i18n-ignore: state, attention and group-by values are data
  assert.equal(actions([row('a')], undefined, { store, local }).org.state().view.groupBy, 'none', 'localStorage wins over the old entry'); // i18n-ignore: state, attention and group-by values are data
  pickGroupBy(h, 'family');
  assert.equal(JSON.parse(store.get('oar-pipelines-organizer-view')).groupBy, undefined, 'the session entry no longer carries it');
});

test('Group by: missing, unknown or broken values and throwing storage fall back to none', () => {
  const groupBy = (opts) => actions([row('a')], undefined, opts).org.state().view.groupBy;
  assert.equal(groupBy({}), 'none'); // i18n-ignore: state, attention and group-by values are data
  assert.equal(groupBy({ local: new Map([[GROUP_BY_KEY, 'colour']]) }), 'none'); // i18n-ignore: state, attention and group-by values are data
  assert.equal(groupBy({ local: new Map([[GROUP_BY_KEY, '']]) }), 'none'); // i18n-ignore: state, attention and group-by values are data
  assert.equal(groupBy({ store: new Map([['oar-pipelines-organizer-view', '{not json']]) }), 'none'); // i18n-ignore: state, attention and group-by values are data
  assert.equal(groupBy({ store: new Map([['oar-pipelines-organizer-view', JSON.stringify({ groupBy: 42 })]]) }), 'none'); // i18n-ignore: state, attention and group-by values are data
  const throwing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  const h = actions([row('a')], undefined, { keepStorage: throwing, store: new Map([['oar-pipelines-organizer-view', JSON.stringify({ groupBy: 'family' })]]) });
  assert.equal(h.org.state().view.groupBy, 'none', 'a throwing localStorage keeps nothing'); // i18n-ignore: state, attention and group-by values are data
  assert.doesNotThrow(() => pickGroupBy(h, 'group'));
  assert.equal(h.org.state().view.groupBy, 'group');
  assert.equal(groupBy({ keepStorage: null }), 'none'); // i18n-ignore: state, attention and group-by values are data
});

test('each Quick switch kind calls its existing route; pause calls /pause, never the save', async () => {
  const list = [row('a', { pausedBy: [] }), row('b', { paused: true, pausedBy: ['switch'] })];
  const h = actions(list);
  h.org.click(node('<button data-pipeline-quick-control="window" data-pipeline-quick-of="ppl_a"></button>'));
  assert.deepEqual(h.flips, [['ppl_a', 'window']], 'a control flips through the controls route (createControlFlips)');
  h.org.click(node('<button data-pipeline-quick-agents="ppl_a"></button>'));
  h.org.click(node('<button data-pipeline-quick-pause="ppl_a"></button>'));
  h.org.click(node('<button data-pipeline-quick-pause="ppl_b"></button>'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls, [
    ['POST', '/api/pipelines/ppl_a/agents-may-run', { on: true }],
    ['POST', '/api/pipelines/ppl_a/pause', { on: true }],
    ['POST', '/api/pipelines/ppl_b/pause', { on: false }],
  ]);
  assert.ok(h.calls.every(([method]) => method === 'POST'), 'no PATCH: the text is never saved');
});

test('the row\'s Agents may run calls the owner route; pin and Quick add their organizer routes', async () => {
  const list = [row('a', { agentsMayRun: true, org: { pinned: null, tags: [] } })];
  const h = actions(list);
  h.org.click(node('<button data-pipeline-org-agents="ppl_a"></button>'));
  h.org.click(node('<button data-pipeline-org-pin="ppl_a"></button>'));
  h.org.click(node('<button data-pipeline-quick-add="control" data-pipeline-quick-add-of="ppl_a" data-pipeline-quick-add-key="window"></button>'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls, [
    ['POST', '/api/pipelines/ppl_a/agents-may-run', { on: false }],
    ['POST', '/api/pipeline-organizer/pipelines/ppl_a', { pinned: true }],
    ['POST', '/api/pipeline-organizer/quick', { add: { pipelineId: 'ppl_a', kind: 'control', controlKey: 'window' } }],
  ]);
});

test('the keyboard reorder: Alt+↓ on a pinned row posts the whole new pin order', async () => {
  const list = [row('a', { org: { pinned: 0, tags: [] } }), row('b', { org: { pinned: 1, tags: [] } }), row('c', { org: { pinned: null, tags: [] } })];
  const h = actions(list);
  const rowNode = node('<li class="pipeline-row" data-pipeline-id="ppl_a" data-pipeline-pinned="0"></li>');
  assert.equal(h.org.keydown({ target: rowNode, key: 'ArrowDown', altKey: true }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls, [['POST', '/api/pipeline-organizer/order', { pins: ['ppl_b', 'ppl_a'] }]]);
  // The first one up, the last one down: nothing to send.
  assert.equal(await h.org.move('pins', 'ppl_b', { step: 1 }), false);
  assert.equal(h.org.keydown({ target: rowNode, key: 'ArrowDown', altKey: false }), false);
  // A drop before another pinned row: the whole list too.
  assert.equal(await h.org.move('pins', 'ppl_b', { beforeId: 'ppl_a' }), true);
  assert.deepEqual(h.calls.at(-1), ['POST', '/api/pipeline-organizer/order', { pins: ['ppl_b', 'ppl_a'] }]);
});

// -- FAMILIES-GROUPS ----------------------------------------------------------------

const GROUPS = [
  { id: 'pg_1', name: 'Nightly', parentId: null, position: 0, collapsed: false, members: ['ppl_b', 'ppl_a'] },
  { id: 'pg_2', name: 'Assets', parentId: 'pg_1', position: 0, collapsed: false, members: ['ppl_c'] },
  { id: 'pg_3', name: 'Reports', parentId: null, position: 1, collapsed: false, members: [], byAgent: true },
];
const grouped = () => [
  row('a', { org: { pinned: null, tags: [], group: 'pg_1' } }),
  row('b', { org: { pinned: 0, tags: [], group: 'pg_1' } }),
  row('c', { org: { pinned: null, tags: [], group: 'pg_2' } }),
  row('d', { org: { pinned: null, tags: [] } }),
];
const GROUP_ORG = { ...EMPTY_ORG, groups: GROUPS, families: [{ id: 'fam:a', name: 'a', ids: ['ppl_a', 'ppl_c'] }] };
const by = (groupBy) => ({ ...VIEW, groupBy });
const sectionNames = (root) => [...root.querySelectorAll('.pipelines-org-section .pipelines-group-heading')].map((node) => node.textContent);

test('Group by: group: sections in the owner\'s order, sub-groups after their parent, then Not in a group; a pinned row stays on top and shows muted in its group', () => {
  const root = renderPipelineList(doc, { pipelines: grouped(), org: orgState(GROUP_ORG, by('group')) });
  assert.equal(root.querySelector('[data-pipeline-org-group-by]').value, 'group');
  assert.ok(root.querySelector('[data-pipeline-org-group-new]'));
  assert.deepEqual(sectionNames(root), ['Nightly (2)', 'Assets (1)', 'Reports 🤖 (0)', `${tEn('pipelines.org.notInGroup')} (1)`]);
  assert.deepEqual(keys(root), ['b', 'a', 'c', 'd'], 'the pinned row first, then each group in its order');
  const nightly = root.querySelector('[data-pipeline-org-section="pg_1"]');
  assert.equal(nightly.querySelector('li.pipeline-row-copy').textContent, tEn('pipelines.org.pinnedAbove', { name: 'b' }));
  assert.equal(nightly.querySelector('[data-pipeline-id="ppl_b"]'), null, 'the copy is no second row');
  assert.ok(root.querySelector('[data-pipeline-org-section="pg_2"].is-sub'));
  assert.ok(root.querySelector('[data-pipeline-org-section=""] [data-pipeline-org-drag-row="ppl_d"]'), 'rows in a section have a drag handle');
  assert.equal(root.querySelector('[data-pipeline-org-section="pg_2"] [data-pipeline-org-group-sub]'), null, 'a sub-group has no sub-groups');
  assert.ok(root.querySelector('[data-pipeline-org-section="pg_1"] [data-pipeline-org-group-sub]'));
  // Collapsed: the rows and the sub-groups go; the arrow says so.
  const folded = renderPipelineList(doc, { pipelines: grouped(), org: orgState({ ...GROUP_ORG, groups: GROUPS.map((g) => (g.id === 'pg_1' ? { ...g, collapsed: true } : g)) }, by('group')) });
  assert.deepEqual(sectionNames(folded), ['Nightly (2)', 'Reports 🤖 (0)', `${tEn('pipelines.org.notInGroup')} (1)`]);
  assert.equal(folded.querySelector('[data-pipeline-org-collapse="pg_1"]').getAttribute('aria-expanded'), 'false');
  assert.deepEqual(keys(folded), ['b', 'd']);
  // A search hides empty groups; no grouping is the plain arrangement.
  const searched = renderPipelineList(doc, { pipelines: grouped(), org: orgState(GROUP_ORG, { ...by('group'), search: 'd' }) });
  assert.deepEqual(sectionNames(searched), [`${tEn('pipelines.org.notInGroup')} (1)`]);
  assert.equal(sectionPipelines({ pinned: [], rest: [] }, GROUP_ORG, 'none'), null); // i18n-ignore: state, attention and group-by values are data
});

test('Group by: family: a frame per family with Make a group from this family, then Not in a family', () => {
  const root = renderPipelineList(doc, { pipelines: grouped(), org: orgState(GROUP_ORG, by('family')) });
  assert.deepEqual(sectionNames(root), ['a (2)', `${tEn('pipelines.org.notInFamily')} (1)`]);
  assert.ok(root.querySelector('.pipelines-org-section.is-family [data-pipeline-org-family="fam:a"]'));
  assert.equal(root.querySelector('[data-pipeline-org-section]'), null, 'families take no drops');
  assert.equal(root.querySelector('[data-pipeline-org-group-new]'), null);
});

test('the row\'s 📁 opens Move to group…; an entry posts the groupId (none: null)', async () => {
  const list = grouped();
  const h = actions(list, GROUP_ORG);
  h.org.click(node('<button data-pipeline-org-move="ppl_d"></button>'));
  assert.equal(h.org.state().moveMenu, 'ppl_d');
  const root = renderPipelineList(doc, { pipelines: list, org: { ...h.org.state(), organizer: GROUP_ORG } });
  const items = [...root.querySelectorAll('[data-pipeline-org-move-of="ppl_d"]')];
  assert.deepEqual(items.map((item) => [item.textContent, item.disabled]), [['Nightly', false], ['↳ Assets', false], ['Reports', false], [tEn('pipelines.org.notInGroup'), true]]);
  assert.ok(items.every((item) => item.getAttribute('role') === 'menuitem'));
  h.org.click(items[1]);
  h.org.click(node('<button data-pipeline-org-move-to="" data-pipeline-org-move-of="ppl_a"></button>'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls, [
    ['POST', '/api/pipeline-organizer/pipelines/ppl_d', { groupId: 'pg_2' }],
    ['POST', '/api/pipeline-organizer/pipelines/ppl_a', { groupId: null }],
  ]);
  assert.equal(h.org.state().moveMenu, null);
});

test('group writes: new, sub-group, rename, a family\'s group with a free name, collapse, delete on the second press', async () => {
  const h = actions(grouped(), { ...GROUP_ORG, families: [{ id: 'fam:a', name: 'Nightly', ids: ['ppl_a', 'ppl_c'] }] });
  const type = async (value, key = 'Enter') => {
    const input = node('<input data-pipeline-org-group-input>');
    input.value = value;
    h.org.input(input);
    h.org.keydown({ target: input, key });
    await new Promise((resolve) => setImmediate(resolve));
  };
  h.org.click(node('<button data-pipeline-org-group-new></button>'));
  await type('Weekly');
  h.org.click(node('<button data-pipeline-org-group-sub="pg_1"></button>'));
  await type('Fonts');
  h.org.click(node('<button data-pipeline-org-group-rename="pg_3"></button>'));
  assert.equal(h.org.state().groupEdit.draft, 'Reports');
  await type('Monthly');
  h.org.click(node('<button data-pipeline-org-family="fam:a"></button>'));
  assert.equal(h.org.state().groupEdit.draft, 'Nightly 2', 'a taken name gets a number');
  h.org.click(node('<button data-pipeline-org-group-save></button>'));
  await new Promise((resolve) => setImmediate(resolve));
  h.org.click(node('<button data-pipeline-org-collapse="pg_1"></button>'));
  await new Promise((resolve) => setImmediate(resolve));
  h.org.click(node('<button data-pipeline-org-group-delete="pg_3"></button>'));
  assert.equal(h.org.state().armed, 'pg_3');
  await new Promise((resolve) => setImmediate(resolve));
  h.org.click(node('<button data-pipeline-org-group-delete="pg_3"></button>'));
  await new Promise((resolve) => setImmediate(resolve));
  const G = '/api/pipeline-organizer/groups';
  assert.deepEqual(h.calls, [
    ['POST', G, { create: { name: 'Weekly' } }],
    ['POST', G, { create: { name: 'Fonts', parentId: 'pg_1' } }],
    ['POST', G, { rename: { id: 'pg_3', name: 'Monthly' } }],
    ['POST', G, { create: { name: 'Nightly 2', members: ['ppl_a', 'ppl_c'] } }],
    ['POST', G, { collapse: { id: 'pg_1', collapsed: true } }],
    ['POST', G, { delete: 'pg_3' }],
  ]);
  h.org.click(node('<button data-pipeline-org-group-new></button>'));
  await type('x', 'Escape');
  assert.equal(h.org.state().groupEdit, null);
  assert.equal(h.calls.length, 6);
  // Group by is the browser's.
  const pick = node('<select data-pipeline-org-group-by><option value="family">f</option></select>');
  pick.value = 'family';
  h.org.change(pick);
  assert.equal(h.local.get('oar-pipelines-group-by'), 'family');
  assert.equal(h.calls.length, 6);
});

test('group order: Alt+↓ on a group head posts every group id with the siblings swapped; Alt+↑ on a grouped row posts its group\'s members', async () => {
  const h = actions(grouped(), GROUP_ORG);
  const head = node('<div data-pipeline-org-group-drag="pg_1" tabindex="0"></div>');
  assert.equal(h.org.keydown({ target: head, key: 'ArrowDown', altKey: true }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls.at(-1), ['POST', '/api/pipeline-organizer/order', { groups: ['pg_3', 'pg_2', 'pg_1'] }]);
  const section = node('<section data-pipeline-org-section="pg_1"><ul><li class="pipeline-row" data-pipeline-id="ppl_a" tabindex="0"></li></ul></section>');
  assert.equal(h.org.keydown({ target: section.querySelector('li'), key: 'ArrowUp', altKey: true }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls.at(-1), ['POST', '/api/pipeline-organizer/order', { members: { pg_1: ['ppl_a', 'ppl_b'] } }]);
  assert.equal(await h.org.move('groups', 'pg_2', { step: 1 }), false, 'a lone sub-group has nowhere to go');
});

test('drag: a row onto another group\'s section moves it; onto a row of its own group reorders; a group head before a sibling', async () => {
  const list = grouped();
  const h = actions(list, GROUP_ORG);
  const root = renderPipelineList(doc, { pipelines: list, org: orgState(GROUP_ORG, by('group')) });
  const event = (target) => ({ target, preventDefault() {}, dataTransfer: { setData() {} } });
  assert.equal(h.org.dragstart(event(root.querySelector('[data-pipeline-org-drag-row="ppl_d"]'))), true);
  const reports = root.querySelector('[data-pipeline-org-section="pg_3"] .pipelines-org-section-head');
  assert.equal(h.org.dragover(event(reports)), true);
  assert.ok(root.querySelector('[data-pipeline-org-section="pg_3"]').classList.contains('is-drop'), 'the drop zone lights up');
  assert.equal(h.org.drop(event(reports)), true);
  assert.equal(root.querySelector('.is-drop'), null);
  h.org.dragstart(event(root.querySelector('[data-pipeline-org-drag-row="ppl_a"]')));
  h.org.drop(event(root.querySelector('[data-pipeline-org-section="pg_1"] .pipeline-row-head')));
  h.org.dragstart(event(root.querySelector('[data-pipeline-org-group-drag="pg_3"]')));
  h.org.drop(event(root.querySelector('[data-pipeline-org-group-drag="pg_1"]')));
  h.org.dragstart(event(root.querySelector('[data-pipeline-org-drag-row="ppl_c"]')));
  assert.equal(h.org.dragover(event(root.querySelector('.pipelines-list'))), false, 'the Pinned list takes no row');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls, [
    ['POST', '/api/pipeline-organizer/pipelines/ppl_d', { groupId: 'pg_3' }],
    ['POST', '/api/pipeline-organizer/order', { groups: ['pg_3', 'pg_2', 'pg_1'] }],
  ], 'a drop onto its own row is none');
});

test('drag: a row onto a row of another group lands before that row', async () => {
  const list = grouped();
  const h = actions(list, GROUP_ORG);
  const root = renderPipelineList(doc, { pipelines: list, org: orgState(GROUP_ORG, by('group')) });
  const event = (target) => ({ target, preventDefault() {}, dataTransfer: { setData() {} } });
  h.org.dragstart(event(root.querySelector('[data-pipeline-org-drag-row="ppl_d"]')));
  assert.equal(h.org.drop(event(root.querySelector('[data-pipeline-org-section="pg_1"] .pipeline-row[data-pipeline-id="ppl_a"]'))), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls, [
    ['POST', '/api/pipeline-organizer/pipelines/ppl_d', { groupId: 'pg_1' }],
    ['POST', '/api/pipeline-organizer/order', { members: { pg_1: ['ppl_b', 'ppl_d', 'ppl_a'] } }],
  ]);
});

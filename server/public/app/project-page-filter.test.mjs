import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { RELEASE_FILTER_MODES, filterPopoverNode, releaseFilter, releaseGroupsOfSlice, releaseHiddenText, releaseModeHides, releaseModeOf, updateFilterPopover } from './project-page-filter.mjs';
import { tEn } from './i18n-test-helper.mjs';

// The page funnel's release groups and the filter popover's sections. Names are invented.
const { document } = new JSDOM('<!doctype html><body></body>').window;

const GROUPS = [
  { id: 'rel_s', key: '1.3.0', state: 'released', milestones: ['mil_s'] },
  { id: 'rel_a', key: '1.4.0', state: 'open', milestones: ['mil_b'] },
  { id: 'rel_n', key: '1.5.0', state: 'open', milestones: [] },
];
const optionsOf = (filter) => filter.options.map((option) => [option.value, option.label, option.count, option.checked]);

test('the Releases choices: All, Open, Released; anything else reads as All; Open leaves out the released groups, Released the open ones', () => {
  assert.deepEqual(RELEASE_FILTER_MODES, ['all', 'open', 'released']);
  assert.deepEqual(['open', 'released', 'all', 'sideways', undefined].map(releaseModeOf), ['open', 'released', 'all', 'all', 'all']);
  const shed = { state: 'released' };
  const spring = { released: false };
  assert.deepEqual(['all', 'open', 'released'].map((mode) => [releaseModeHides(mode, shed), releaseModeHides(mode, spring)]), [[false, false], [true, false], [false, true]]);
  assert.equal(releaseModeHides('open', { released: true }), true, 'as releasesModel has it');
});

test('releaseFilter: All by default with every group counted; Open and Released leave out the others and count them; a group shown anyway stays', () => {
  const all = releaseFilter(GROUPS);
  assert.deepEqual([all.mode, all.label, all.active, [...all.hidden], all.count, all.emptyText], ['all', tEn('project.filter.all'), false, [], 0, '']);
  assert.deepEqual(optionsOf(all), [['all', tEn('project.filter.all'), 3, true], ['open', tEn('project.card.open'), 2, false], ['released', tEn('project.filter.releasesReleased'), 1, false]]);

  const open = releaseFilter(GROUPS, { mode: 'open' });
  assert.deepEqual([open.label, open.active, [...open.hidden], open.count], [tEn('project.card.open'), true, ['rel_s'], 1]);
  assert.deepEqual(optionsOf(open).map(([value, , , checked]) => [value, checked]), [['all', false], ['open', true], ['released', false]]);
  assert.equal(releaseHiddenText(open), '1 release group');

  const released = releaseFilter(GROUPS, { mode: 'released' });
  assert.deepEqual([...released.hidden], ['rel_a', 'rel_n']);
  assert.equal(releaseHiddenText(released), '2 release groups');

  const anyway = releaseFilter(GROUPS, { mode: 'released', shownAnyway: new Set(['rel_a']) });
  assert.deepEqual([...anyway.hidden], ['rel_n']);
  assert.equal(anyway.options[0].count, 3, 'the counts count every group');
  assert.equal(releaseHiddenText(releaseFilter(GROUPS, { mode: 'open', shownAnyway: ['rel_s'] })), '');
  assert.equal(releaseFilter(GROUPS, { mode: 'sideways' }).mode, 'all');
});

test('releaseFilter: every group left out says why; with no group nothing is active; groups with no id are not counted', () => {
  const open = GROUPS.filter((group) => group.state === 'open');
  assert.equal(releaseFilter(open, { mode: 'released' }).emptyText, tEn('project.filter.noneReleased'));
  assert.equal(releaseFilter(GROUPS.slice(0, 1), { mode: 'open' }).emptyText, tEn('project.filter.allReleasedHidden'));
  const none = releaseFilter([], { mode: 'released' });
  assert.deepEqual([none.active, none.count, none.emptyText, releaseHiddenText(none)], [false, 0, '', '']);
  assert.equal(releaseFilter(null).options[0].count, 0);
  assert.equal(releaseFilter([{ state: 'released' }, ...GROUPS]).options[0].count, 3);
  assert.equal(releaseHiddenText(null), '');
});

test('releaseGroupsOfSlice: a slice put into a group on its own is in that group, else in its milestone\'s; by id or key', () => {
  const milestones = [
    { id: 'mil_b', slices: [{ id: 'slc_t1', key: 't1' }, { id: 'slc_t2', key: 't2', releaseGroupId: 'rel_n' }, { id: 'slc_t3', key: 't3', releaseGroupId: 'rel_gone' }] },
    { id: 'mil_o', slices: [{ id: 'slc_x1', key: 'x1' }] },
  ];
  assert.deepEqual(releaseGroupsOfSlice(GROUPS, milestones, 'mil_b', 'slc_t1'), ['rel_a']);
  assert.deepEqual(releaseGroupsOfSlice(GROUPS, milestones, 'mil_b', 't2'), ['rel_n']);
  assert.deepEqual(releaseGroupsOfSlice(GROUPS, milestones, 'mil_b', 'slc_t3'), ['rel_a'], 'a group the page does not know: its milestone\'s');
  assert.deepEqual(releaseGroupsOfSlice(GROUPS, milestones, 'mil_o', 'slc_x1'), [], 'in no group');
  assert.deepEqual(releaseGroupsOfSlice(null, null, 'mil_b', 'slc_t1'), []);
});

test('the filter popover: a section per choice below the first, each with its legend, its own radio name and counts; updateFilterPopover sets one section by name', () => {
  const node = filterPopoverNode(document, {
    id: 'pop', label: tEn('project.filter.button'), searchLabel: 'Search', name: 'milestone-mode', legend: tEn('project.filter.milestonesLegend'),
    options: [{ value: 'all', label: 'All', count: 4, checked: true }, { value: 'finished', label: tEn('project.filter.finished'), count: 1 }],
    sections: [{ name: 'release-mode', legend: tEn('project.filter.releasesLegend'), options: releaseFilter(GROUPS).options }],
    actions: [{ id: 'reset', label: 'Reset' }],
  });
  const sets = [...node.querySelectorAll('fieldset.project-filter-options')];
  assert.deepEqual(sets.map((set) => [set.dataset.filterName, set.querySelector('legend').textContent]), [['milestone-mode', tEn('project.filter.milestonesLegend')], ['release-mode', tEn('project.filter.releasesLegend')]]);
  assert.deepEqual([...sets[1].querySelectorAll('input')].map((input) => [input.type, input.name, input.value, input.checked]), [['radio', 'release-mode', 'all', true], ['radio', 'release-mode', 'open', false], ['radio', 'release-mode', 'released', false]]);
  assert.deepEqual([...sets[1].querySelectorAll('.project-filter-option-count')].map((count) => count.textContent), ['3', '2', '1']);
  assert.equal(node.lastElementChild.className, 'project-filter-actions', 'the actions after every section');

  // Both sections have an "all": the name keeps each to its own.
  updateFilterPopover(node, releaseFilter(GROUPS.slice(1), { mode: 'open' }).options, 'release-mode');
  assert.deepEqual([...sets[1].querySelectorAll('input')].map((input) => input.checked), [false, true, false]);
  assert.deepEqual([...sets[1].querySelectorAll('.project-filter-option-count')].map((count) => count.textContent), ['2', '2', '0']);
  assert.equal(sets[0].querySelector('input[value="all"]').checked, true, 'the milestones as they were');
  updateFilterPopover(node, [{ value: 'all', count: 5 }, { value: 'finished', count: 0, checked: true }], 'milestone-mode');
  assert.deepEqual([...sets[0].querySelectorAll('input')].map((input) => input.checked), [false, true]);
  assert.equal(sets[1].querySelector('input[value="open"]').checked, true);

  const plain = filterPopoverNode(document, { id: 'one', label: tEn('project.filter.button'), searchLabel: 'Search', name: 'm', options: [{ value: 'all', label: 'All', count: 1 }] });
  assert.equal(plain.querySelectorAll('fieldset').length, 1, 'no sections: one fieldset, as before');
  updateFilterPopover(plain, [{ value: 'all', count: 2, checked: true }]);
  assert.equal(plain.querySelector('.project-filter-option-count').textContent, '2');
});

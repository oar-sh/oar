import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import Database from 'better-sqlite3';
import { applySchema } from '../../db-schema.mjs';
import { createProjectPage } from '../../services/project-page.mjs';
import { createProjectParts } from '../../services/project-tool.mjs';
import { milestoneListOf, releaseNesting, singlesFoldId, withListOrder } from './project-page-releases.mjs';
import { pageModel, renderProjectPage } from './project-page-view.mjs';
import { itemUsageText } from './project-usage-modal.mjs';
import { tEn } from './i18n-test-helper.mjs';
// A funnel's tooltip ends with how to reset it.
const HINT = ' · ' + tEn('common.filter.resetHint');

// The project page nested by release group: each group a fold with its
// milestones and its Single slices, a slice of another group greyed in its
// milestone, the milestones in no group below. Names are invented.
const { document } = new JSDOM('<!doctype html><body></body>').window;

const progress = { verified: 0, total: 2, dropped: 0, label: '0 of 2 verified' };
const slice = (id, key, state, extra = {}) => ({ id, key, title: key.toUpperCase(), state, version: 1, commitCheck: 'none', claimed: null, awaitingOwner: false, verified: null, ...extra });
const group = (id, key, state, extra = {}) => ({
  id, key, title: `Group ${key}`, goal: '', state, position: 0, version: 1, milestones: [], slices: [], keptOut: [], effective: [], progress: null,
  merged: { merged: 0, pending: 0, dropped: 0, total: 0 }, open: [], release: state === 'released' ? { releaseVersion: key, commit: 'a'.repeat(40), tag: '', notes: '' } : null, notesDraft: null, ...extra,
});
// Spring (open): beds and gates. Summer (open): t2 on its own. Shed (released): old.
// In no group: other (x1 put into Spring on its own, x2 in no group).
const page = (extra = {}) => ({
  project: { id: 'prj_walnut', key: 'walnut', name: 'Walnut', state: 'active', version: 7 },
  progress,
  milestones: [
    { id: 'mil_o', key: 'other', title: 'Other', state: 'open', version: 2, progress, slices: [slice('slc_x1', 'x1', 'ready', { releaseGroupId: 'rel_a' }), slice('slc_x2', 'x2', 'planned')] },
    { id: 'mil_b', key: 'beds', title: 'Raised beds', state: 'open', version: 5, progress, slices: [slice('slc_t1', 't1', 'ready', { releaseGroupId: 'rel_a' }), slice('slc_t2', 't2', 'planned', { releaseGroupId: 'rel_n' })] },
    { id: 'mil_s', key: 'old', title: 'Old shed', state: 'closed', version: 3, progress, slices: [slice('slc_s1', 's1', 'verified', { releaseGroupId: 'rel_s' })] },
    { id: 'mil_g', key: 'gates', title: 'Gates', state: 'open', version: 1, progress, slices: [slice('slc_g1', 'g1', 'planned', { releaseGroupId: 'rel_a' })] },
  ],
  releaseGroups: [
    group('rel_s', '1.3.0', 'released', { milestones: ['mil_s'] }),
    group('rel_a', '1.4.0', 'open', { milestones: ['mil_g', 'mil_b'], slices: ['slc_x1'] }),
    group('rel_n', '1.5.0', 'open', { slices: ['slc_t2'] }),
    group('rel_e', '1.6.0', 'open'),
  ],
  links: [],
  history: { entries: [] },
  activity: [],
  ...extra,
});
const keysOf = (slices) => slices.map((each) => each.key);

test('releaseNesting: each group with its milestones in page order and its single slices; a released group folded; the milestones in no group apart', () => {
  const { nest } = pageModel(page()).blocks.milestones;
  assert.deepEqual(nest.groups.map((item) => [item.group.id, item.open]), [['rel_s', false], ['rel_a', true], ['rel_n', true], ['rel_e', true]]);
  const [shed, spring, summer, empty] = nest.groups;
  assert.deepEqual(spring.milestones.map((m) => m.id), ['mil_b', 'mil_g'], 'the page\'s order, not the group\'s list');
  assert.deepEqual(shed.milestones.map((m) => m.id), ['mil_s']);
  assert.deepEqual(keysOf(spring.singles), ['x1']);
  assert.deepEqual(keysOf(summer.singles), ['t2']);
  assert.deepEqual([summer.milestones, empty.milestones, empty.singles], [[], [], []]);
  assert.deepEqual(nest.ungrouped.map((m) => m.id), ['mil_o']);
});

test('releaseNesting: a slice in another group than its milestone\'s: a grouped milestone counts it by that group\'s key, one of no group keeps a greyed copy; one of no group or of its milestone\'s group is as it was', () => {
  const { nest } = pageModel(page()).blocks.milestones;
  const beds = nest.groups[1].milestones[0];
  assert.deepEqual(beds.slices.map((s) => [s.key, s.elsewhere ?? null]), [['t1', null]]);
  assert.deepEqual([...beds.away], [['1.5.0', 1]]);
  assert.deepEqual([beds.progress.verified, beds.progress.total], [0, 1]);
  const other = nest.ungrouped[0];
  assert.deepEqual(other.slices.map((s) => [s.key, s.elsewhere ?? null]), [['x1', '1.4.0'], ['x2', null]]);
  assert.equal(nest.groups[2].singles[0].elsewhere, undefined, 'under its group it is the slice itself');
  // No group: no nesting at all.
  assert.equal(releaseNesting(pageModel(page()).blocks.milestones.milestones, { groups: [] }), null);
  assert.equal(pageModel(page({ releaseGroups: [] })).blocks.milestones.nest, null);
  // A group id the page does not know: the slice stays where it is.
  const lost = releaseNesting([{ id: 'mil_q', slices: [{ id: 'slc_q', releaseGroupId: 'rel_gone' }] }], { groups: [{ id: 'rel_a', key: 'k', milestones: [] }] });
  assert.equal(lost.ungrouped[0].slices[0].elsewhere, undefined);
  assert.deepEqual(lost.groups[0].singles, []);
  // A released group's milestone's slice in no group (added since the release) leaves it for `loose`; an open group's stays.
  const late = releaseNesting([{ id: 'mil_s', slices: [{ id: 'slc_s1', releaseGroupId: 'rel_s' }, { id: 'slc_s9' }] }, { id: 'mil_b', slices: [{ id: 'slc_b9' }] }], { groups: [{ id: 'rel_s', key: 's', released: true, milestones: ['mil_s'] }, { id: 'rel_a', key: 'a', milestones: ['mil_b'] }] });
  assert.deepEqual([late.groups[0].milestones[0].slices, late.loose, late.groups[1].milestones[0].slices].map((slices) => slices.map((each) => each.id)), [['slc_s1'], ['slc_s9'], ['slc_b9']]);
  assert.deepEqual(lost.loose, []);
  // A released group's milestone left with none of its own (all added since) is not drawn in it (its bar counts them).
  const gone = releaseNesting([{ id: 'mil_z', slices: [{ id: 'slc_z9' }] }, { id: 'mil_y', slices: [] }], { groups: [{ id: 'rel_z', key: 'z', released: true, milestones: ['mil_z', 'mil_y'] }] });
  assert.deepEqual([gone.groups[0].milestones.map((each) => each.id), gone.loose.map((each) => each.id)], [['mil_y'], ['slc_z9']]);
});

test('milestoneListOf and withListOrder: a milestone moves among its own list; the full order keeps the other lists in place', () => {
  const data = page();
  assert.deepEqual(milestoneListOf(data.milestones, data.releaseGroups, 'mil_g'), ['mil_b', 'mil_g']);
  assert.deepEqual(milestoneListOf(data.milestones, data.releaseGroups, 'mil_o'), ['mil_o']);
  assert.deepEqual(milestoneListOf(data.milestones, [], 'mil_o'), ['mil_o', 'mil_b', 'mil_s', 'mil_g']);
  const all = data.milestones.map((m) => m.id);
  assert.deepEqual(withListOrder(all, ['mil_b', 'mil_g'], ['mil_g', 'mil_b']), ['mil_o', 'mil_g', 'mil_s', 'mil_b']);
  assert.equal(singlesFoldId('rel_a'), 'singles:rel_a');
});

test('the page: Releases holds each group as a fold (head: key, title, state, progress, merged count) with its milestones and Single slices; then the milestones in no group under their heading', () => {
  const data = page();
  data.releaseGroups[1].progress = { verified: 1, total: 4, dropped: 0, label: '1 of 4 verified' };
  data.releaseGroups[0].merged = { merged: 1, pending: 0, dropped: 0, total: 1 };
  data.releaseGroups[0].release.shipped = [{ sliceId: 'slc_s1', key: 's1' }];
  const root = renderProjectPage(document, data);
  const block = root.querySelector('[data-block="milestones"]');
  const groups = [...block.querySelectorAll('.project-release-list > li.project-release')];
  assert.deepEqual(groups.map((row) => row.dataset.releaseId), ['rel_s', 'rel_a', 'rel_n', 'rel_e']);
  const fold = (id) => block.querySelector(`li.project-release[data-release-id="${id}"] > details.project-release-fold`);
  assert.deepEqual(['rel_s', 'rel_a', 'rel_n', 'rel_e'].map((id) => [fold(id).dataset.foldId, fold(id).open]), [['rel_s', false], ['rel_a', true], ['rel_n', true], ['rel_e', true]]);
  const head = fold('rel_a').querySelector(':scope > summary.project-release-head');
  const HEAD = ['project-release-key', 'project-release-title', 'project-release-state', 'project-release-progress', 'project-release-merged'];
  assert.deepEqual([...head.children].map((node) => HEAD.find((name) => node.classList.contains(name))), HEAD);
  assert.equal(head.querySelector('.project-progress-label').textContent, '1 of 4 verified');
  // The merged count is in the head, so a folded (released) group shows it too: what it shipped.
  assert.equal(fold('rel_s').querySelector(':scope > summary > .project-release-merged').textContent, tEn('project.release.shipped', { count: 1 }));
  assert.equal(fold('rel_s').querySelector(':scope > .project-release-merged'), null);
  // Its milestones, each the fold it was, with its slices.
  const inner = [...fold('rel_a').querySelectorAll(':scope > .project-release-milestones .project-milestone-fold')];
  assert.deepEqual(inner.map((node) => [node.dataset.milestoneId, node.dataset.foldId]), [['mil_b', 'mil_b'], ['mil_g', 'mil_g']]);
  assert.ok(inner[0].querySelector('li.project-slice[data-slice-id="slc_t1"]'));
  // Its Single slices: a fold of its own, the slice a full row (its ⋮ too).
  const singles = fold('rel_a').querySelector(':scope > details.project-release-singles');
  assert.equal(singles.dataset.foldId, 'singles:rel_a');
  assert.equal(singles.querySelector('summary > .project-release-singles-title').textContent, 'Single slices (1)');
  assert.deepEqual([...singles.querySelectorAll('li.project-slice')].map((row) => row.dataset.sliceId), ['slc_x1']);
  assert.ok(singles.querySelector('li.project-slice[data-slice-id="slc_x1"] [data-page-action="slice-menu"], li.project-slice[data-slice-id="slc_x1"] .project-slice-menu'));
  assert.equal(fold('rel_n').querySelector('.project-release-milestones'), null);
  assert.equal(fold('rel_e').querySelector('.project-page-empty').textContent, tEn('project.releases.empty'));
  // The ⋮ of a group beside its fold, not in its head.
  assert.equal(head.querySelector('[data-page-action="release-menu"]'), null);
  assert.ok(block.querySelector('li.project-release[data-release-id="rel_a"] > .project-release-tools [data-page-action="release-menu"]'));
  // Below: the heading, then the milestones in no group; none drawn twice.
  const title = block.querySelector(':scope > .project-ungrouped-title');
  assert.equal(title.textContent, tEn('project.milestones.ungrouped'));
  const below = [...block.children].filter((node) => title.compareDocumentPosition(node) & 4).map((node) => (node.querySelector('.project-milestone-fold') || node).dataset.milestoneId);
  assert.deepEqual(below, ['mil_o']);
  assert.equal(block.querySelectorAll('.project-milestone-fold').length, 4);
  assert.equal(block.querySelector('.project-releases').compareDocumentPosition(title) & 4, 4, 'Releases first');
  assert.ok(block.querySelector('.project-releases > .project-releases-head > [data-page-action="add-release"]'));
});

test('the page: a slice of another group is greyed in its milestone with "→ key", inert (no slice id, fold or menu); shown once as a row', () => {
  const root = renderProjectPage(document, page());
  const ghost = root.querySelector('.project-milestone-fold[data-milestone-id="mil_o"] li.project-slice.is-elsewhere');
  assert.equal(ghost.dataset.elsewhereSliceId, 'slc_x1');
  assert.equal(ghost.dataset.sliceId, undefined);
  assert.equal(ghost.querySelector('.project-slice-release').textContent, '→ 1.4.0');
  assert.equal(ghost.querySelector('.project-slice-key').textContent, 'x1');
  assert.equal(ghost.querySelector('button, [data-page-action], [data-slice-fold]'), null);
  for (const id of ['slc_t2', 'slc_x1']) assert.equal(root.querySelectorAll(`li.project-slice[data-slice-id="${id}"]`).length, 1, id);
  assert.ok(root.querySelector('.project-release[data-release-id="rel_n"] li.project-slice[data-slice-id="slc_t2"]'));
  // A slice of no group: a plain row, no chip.
  const x2 = root.querySelector('li.project-slice[data-slice-id="slc_x2"]');
  assert.equal(x2.classList.contains('is-elsewhere'), false);
  assert.equal(x2.querySelector('.project-slice-release'), null);
});

test('the page: a milestone in a group counts and bars only that group\'s slices; one line names the other group and how many; the groups\' totals as they were', () => {
  const root = renderProjectPage(document, page());
  const beds = root.querySelector('.project-milestone-fold[data-milestone-id="mil_b"]');
  assert.equal(beds.querySelector(':scope > summary .project-bar').getAttribute('aria-valuemax'), '1');
  assert.equal(beds.querySelector('[data-elsewhere-slice-id]'), null);
  assert.deepEqual([...beds.querySelectorAll('p.project-page-empty')].map((p) => p.textContent), [`${tEn('project.slice.elsewhere', { group: '1.5.0' })} · ${tEn('project.count.slices', { count: 1 })}`]);
  assert.deepEqual([...beds.querySelectorAll('li.project-slice')].map((row) => row.dataset.sliceId), ['slc_t1']);
  assert.equal(root.querySelector('li.project-release[data-release-id="rel_n"] li.project-slice[data-slice-id="slc_t2"]') !== null, true);
});

test('the page: a single slice the page search leaves out is not shown under its group; none left, a line says how many it hides; its milestone\'s funnel leaves it in', () => {
  const singlesOf = (root, id) => [...root.querySelectorAll(`li.project-release[data-release-id="${id}"] .project-release-singles li.project-slice`)].map((row) => row.dataset.sliceId);
  assert.deepEqual(singlesOf(renderProjectPage(document, page()), 'rel_n'), ['slc_t2'], 'unfiltered, it is there');
  const searched = renderProjectPage(document, page(), { search: 't1' });
  assert.deepEqual(singlesOf(searched, 'rel_n'), []);
  const summer = searched.querySelector('li.project-release[data-release-id="rel_n"]');
  assert.equal(summer.querySelector('.project-release-singles'), null);
  assert.equal(summer.querySelector('.project-release-fold > p.project-page-empty').textContent, tEn('project.filter.hidden', { what: tEn('project.count.slices', { count: 1 }) }));
  assert.ok(searched.querySelector('li.project-slice[data-slice-id="slc_t1"]'), 'what it finds is shown');
  const funneled = renderProjectPage(document, page(), { sliceFilters: new Map([['mil_o', { search: 'x2' }]]) });
  assert.deepEqual(singlesOf(funneled, 'rel_a'), ['slc_x1'], 'x1 stays: its milestone\'s funnel filters only its own rows');
  assert.ok(funneled.querySelector('li.project-slice[data-slice-id="slc_x2"]'));
});

test('the page: a milestone funnel with Verified unticked still lets another group list that milestone\'s verified slices; its greyed rows follow the funnel', () => {
  const data = page();
  data.milestones[0].slices.push(...['x6', 'x7', 'x8'].map((key) => slice(`slc_${key}`, key, 'verified', { releaseGroupId: 'rel_n' })));
  const root = renderProjectPage(document, data, { sliceFilters: new Map([['mil_o', { states: ['planned', 'ready', 'in_progress', 'implemented', 'dropped'] }]]) });
  const listed = [...root.querySelectorAll('li.project-release[data-release-id="rel_n"] .project-release-singles li.project-slice')].map((row) => row.dataset.sliceId);
  assert.deepEqual(listed, ['slc_x6', 'slc_x7', 'slc_x8', 'slc_t2']);
  assert.equal(root.querySelectorAll('.project-milestone-fold[data-milestone-id="mil_o"] [data-elsewhere-slice-id]').length, 1, 'only x1 (ready) keeps its greyed row');
});

test('the page: Single slices has a milestone\'s bar (a dropped slice counts out, a verified one only with a usable check; every slice, filtered too), its dropped count and, unfolded, its usage', () => {
  const data = page({ usageSums: { measure: 'tokens', slices: { slc_x1: { turns: 2, inputTokens: 1000, outputTokens: 10, cacheTokens: 0 }, slc_x3: { turns: 1, inputTokens: 500, outputTokens: 5, cacheTokens: null } }, milestones: {}, releaseGroups: {} } });
  data.milestones[0].slices.push(
    slice('slc_x3', 'x3', 'verified', { releaseGroupId: 'rel_a', commitCheck: 'ok' }),
    slice('slc_x4', 'x4', 'verified', { releaseGroupId: 'rel_a', commitCheck: 'missing' }),
    slice('slc_x5', 'x5', 'dropped', { releaseGroupId: 'rel_a' }),
  );
  for (const sliceFilters of [null, new Map([['mil_o', { states: ['ready'] }]])]) {
    const root = renderProjectPage(document, data, { sliceFilters });
    const box = root.querySelector('li.project-release[data-release-id="rel_a"] details.project-release-singles');
    const bar = box.querySelector(':scope > summary > .project-release-progress .project-bar');
    assert.deepEqual(['aria-valuenow', 'aria-valuemax'].map((name) => bar.getAttribute(name)), ['1', '3']);
    const title = box.querySelector(':scope > summary > .project-release-singles-title').textContent;
    assert.equal(bar.getAttribute('aria-label'), tEn('project.progress.name', { name: title }));
    assert.equal(box.querySelector(':scope > summary > .project-release-merged').textContent, tEn('project.release.dropped', { count: 1 }));
    assert.equal(box.querySelector(':scope > .project-release-usage').textContent, itemUsageText({ turns: 3, inputTokens: 1500, outputTokens: 15, cacheTokens: 0 }, 'tokens'));
  }
  // None dropped and no usage: the bar alone.
  const other = renderProjectPage(document, data).querySelector('li.project-release[data-release-id="rel_n"] details.project-release-singles');
  assert.equal(other.querySelector('.project-release-progress .project-bar').getAttribute('aria-valuemax'), '1');
  assert.equal(other.querySelector('.project-release-merged, .project-release-usage'), null);
});

test('the page: no group means no nesting, the milestones as before with no heading', () => {
  const root = renderProjectPage(document, page({ releaseGroups: [] }));
  assert.equal(root.querySelector('.project-release, .project-ungrouped-title, .is-elsewhere'), null);
  assert.deepEqual([...root.querySelectorAll('.project-milestone-fold')].map((node) => node.dataset.milestoneId), ['mil_o', 'mil_b', 'mil_s', 'mil_g']);
});

test('the page as the relay reads it: a group of two milestones, a released one folded, a slice of another group greyed, the milestone of no group below', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: () => 'instance-bench', logger: { log() {}, warn() {} } });
  const service = parts.service();
  const owner = { kind: 'person' };
  service.createProject(owner, { key: 'hazel', name: 'Hazel' });
  for (const [key, title] of [['m1', 'Hedges'], ['m2', 'Ponds'], ['m3', 'Paths'], ['m4', 'Gravel']]) service.addMilestone(owner, 'hazel', { key, title });
  service.addSlice(owner, 'hazel', { milestone: 'm1', key: 'h1', title: 'Hedge one' });
  service.addSlice(owner, 'hazel', { milestone: 'm1', key: 'h2', title: 'Hedge two' });
  service.addSlice(owner, 'hazel', { milestone: 'm2', key: 'p1', title: 'Pond one' });
  service.addSlice(owner, 'hazel', { milestone: 'm3', key: 'w1', title: 'Walk' });
  service.addSlice(owner, 'hazel', { milestone: 'm4', key: 'g1', title: 'Gravel one' });
  const { releaseGroupId: water } = service.addReleaseGroup(owner, 'hazel', { key: '0.3.0', title: 'Water' });
  const { releaseGroupId: later } = service.addReleaseGroup(owner, 'hazel', { key: '0.4.0', title: 'Later' });
  const { releaseGroupId: shipped } = service.addReleaseGroup(owner, 'hazel', { key: '0.2.0', title: 'Shipped' });
  service.setReleaseMembers(owner, 'hazel', water, { add: { milestones: ['m1', 'm2'] } });
  service.setReleaseMembers(owner, 'hazel', later, { add: { slices: ['h2'] } });
  service.setReleaseMembers(owner, 'hazel', shipped, { add: { milestones: ['m4'] } });
  const g1 = service.readProject('hazel', { historyLimit: 0 }).milestones.flatMap((m) => m.slices).find((s) => s.key === 'g1');
  service.setSliceState(owner, 'hazel', g1.id, { state: 'dropped', note: 'not needed' });
  service.closeRelease(owner, 'hazel', shipped, { commit: 'b'.repeat(40) });
  const data = await createProjectPage({ parts }).read('hazel');
  const root = renderProjectPage(document, data);
  const idOf = (key) => data.milestones.flatMap((m) => m.slices).find((s) => s.key === key).id;
  const midOf = (key) => data.milestones.find((m) => m.key === key).id;
  const fold = (id) => root.querySelector(`li.project-release[data-release-id="${id}"] > details`);
  assert.equal(fold(water).open, true);
  assert.equal(fold(shipped).open, false);
  assert.deepEqual([...fold(water).querySelectorAll('.project-milestone-fold')].map((node) => node.dataset.milestoneId), [midOf('m1'), midOf('m2')]);
  assert.deepEqual([...fold(shipped).querySelectorAll('.project-milestone-fold')].map((node) => node.dataset.milestoneId), [midOf('m4')]);
  assert.equal(fold(later).querySelector(`.project-release-singles li.project-slice[data-slice-id="${idOf('h2')}"]`) !== null, true);
  assert.equal(fold(water).querySelector(`[data-elsewhere-slice-id="${idOf('h2')}"]`), null);
  assert.equal(fold(water).querySelector(`[data-milestone-id="${midOf('m1')}"] p.project-page-empty`).textContent, `${tEn('project.slice.elsewhere', { group: '0.4.0' })} · ${tEn('project.count.slices', { count: 1 })}`);
  const title = root.querySelector('.project-ungrouped-title');
  assert.ok(title);
  const below = [...root.querySelectorAll('[data-block="milestones"] .project-milestone-fold')].filter((node) => title.compareDocumentPosition(node) & 4).map((node) => node.dataset.milestoneId);
  assert.deepEqual(below, [midOf('m3')]);
  assert.equal(root.querySelector('.project-releases > .project-release-singles'), null);
  // A slice added to the released group's milestone since: not in its fold, under the groups as a Single slice, shown once.
  service.addSlice(owner, 'hazel', { milestone: 'm4', key: 'g2', title: 'Gravel two' });
  const after = await createProjectPage({ parts }).read('hazel');
  const again = renderProjectPage(document, after);
  const g2 = after.milestones.flatMap((m) => m.slices).find((s) => s.key === 'g2').id;
  assert.equal(again.querySelector(`li.project-release[data-release-id="${shipped}"] [data-slice-id="${g2}"]`), null);
  const loose = again.querySelector('.project-releases > details.project-release-singles');
  assert.deepEqual([loose.dataset.foldId, loose.open, loose.querySelector('summary > .project-release-singles-title').textContent], ['singles:', true, tEn('project.releases.singles', { count: 1 })]);
  // It has the bar too: g2 not verified yet.
  assert.deepEqual(['aria-valuenow', 'aria-valuemax'].map((name) => loose.querySelector(':scope > summary .project-bar').getAttribute(name)), ['0', '1']);
  assert.deepEqual([...loose.querySelectorAll('li.project-slice')].map((row) => row.dataset.sliceId), [g2]);
  assert.equal(again.querySelectorAll(`li[data-slice-id="${g2}"], li[data-elsewhere-slice-id="${g2}"]`).length, 1);
  assert.ok(again.querySelector(`li.project-release[data-release-id="${shipped}"] [data-slice-id="${idOf('g1')}"]`), 'what it shipped stays in it');
});

test('the counts as the relay reads them: a group counts only its members; its milestone on the page only that group\'s slices', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: () => 'instance-bench', logger: { log() {}, warn() {} } });
  const service = parts.service();
  const owner = { kind: 'person' };
  service.createProject(owner, { key: 'rowan', name: 'Rowan' });
  service.addMilestone(owner, 'rowan', { key: 'm1', title: 'Hedges' });
  service.addSlice(owner, 'rowan', { milestone: 'm1', key: 'h1', title: 'Hedge one' });
  service.addSlice(owner, 'rowan', { milestone: 'm1', key: 'h2', title: 'Hedge two' });
  const { releaseGroupId: water } = service.addReleaseGroup(owner, 'rowan', { key: '0.3.0', title: 'Water' });
  const { releaseGroupId: later } = service.addReleaseGroup(owner, 'rowan', { key: '0.4.0', title: 'Later' });
  service.setReleaseMembers(owner, 'rowan', water, { add: { milestones: ['m1'] } });
  service.setReleaseMembers(owner, 'rowan', later, { add: { slices: ['h2'] } });
  const data = await createProjectPage({ parts }).read('rowan');
  const groupOf = (id) => data.releaseGroups.find((group) => group.id === id);
  assert.deepEqual([data.milestones[0].progress.label, groupOf(water).progress.label, groupOf(later).progress.label], ['0 of 2 verified', '0 of 1 verified', '0 of 1 verified']);
  const root = renderProjectPage(document, data);
  const label = (node) => node.querySelector('.project-progress-label').textContent;
  const head = (id) => root.querySelector(`li.project-release[data-release-id="${id}"] > details > summary`);
  assert.equal(label(head(water)), '0 of 1 verified');
  assert.equal(label(head(later)), '0 of 1 verified');
  assert.equal(label(root.querySelector(`.project-milestone-fold[data-milestone-id="${data.milestones[0].id}"] > summary`)), '0 of 1 verified');
});

// ─── The page funnel's Releases ─────────────────────────────────────────────

const shownGroups = (root) => [...root.querySelectorAll('.project-release-list > li.project-release')].map((row) => row.dataset.releaseId);
const shownMilestones = (root) => [...root.querySelectorAll('[data-block="milestones"] .project-milestone-fold')].map((node) => node.dataset.milestoneId);
const pageFunnel = (root) => root.querySelector('.project-page-toolbar [data-page-action="page-filter"]');

test('the page funnel\'s Releases: Open leaves out the released group with its milestones, Released every open one with theirs and their Single slices; the milestones in no group stay; the funnel lit and counting the groups', () => {
  const all = renderProjectPage(document, page());
  assert.deepEqual(shownGroups(all), ['rel_s', 'rel_a', 'rel_n', 'rel_e'], 'All by default');
  assert.equal(pageFunnel(all).classList.contains('is-filtered'), false);
  assert.equal(pageFunnel(all).title, 'Filter: All' + HINT);

  const open = renderProjectPage(document, page(), { releaseMode: 'open' });
  assert.deepEqual(shownGroups(open), ['rel_a', 'rel_n', 'rel_e']);
  assert.deepEqual(shownMilestones(open), ['mil_b', 'mil_g', 'mil_o'], 'Old shed goes with its group, not into no group');
  assert.equal(pageFunnel(open).classList.contains('is-filtered'), true);
  assert.equal(pageFunnel(open).querySelector('.project-funnel-count').textContent, '1');
  assert.equal(pageFunnel(open).title, 'Filter: All · Releases: Open · 1 release group hidden' + HINT);
  assert.equal(open.querySelector('.project-releases-empty'), null);

  const released = renderProjectPage(document, page(), { releaseMode: 'released' });
  assert.deepEqual(shownGroups(released), ['rel_s']);
  assert.deepEqual(shownMilestones(released), ['mil_s', 'mil_o']);
  assert.equal(released.querySelector('li.project-slice[data-slice-id="slc_t2"]'), null, 'a Single slice goes with its group');
  assert.ok(released.querySelector('[data-elsewhere-slice-id="slc_x1"]'), 'a slice of no group\'s milestone keeps its greyed copy');
  assert.equal(pageFunnel(released).querySelector('.project-funnel-count').textContent, '3');

  // Both sections: the counts add up; the milestones' words are as they were.
  const both = pageModel(page(), { filterMode: 'unfinished', releaseMode: 'open' }).blocks.milestones;
  assert.equal(both.funnel.count, both.milestones.filter((m) => m.hidden).length + 1);
  assert.match(both.funnel.title, /^Filter: Unfinished · Releases: Open · /);
  assert.deepEqual([...both.releaseFilter.hidden], ['rel_s']);
});

test('the page funnel\'s Releases: a group asked for shows anyway; every group left out says so; with no group the choice lights nothing', () => {
  const anyway = renderProjectPage(document, page(), { releaseMode: 'open', shownReleases: new Set(['rel_s']) });
  assert.deepEqual(shownGroups(anyway), ['rel_s', 'rel_a', 'rel_n', 'rel_e']);
  assert.equal(pageFunnel(anyway).querySelector('.project-funnel-count'), null, 'lit, nothing counted');

  const none = page();
  none.releaseGroups = none.releaseGroups.filter((group) => group.state === 'open');
  const empty = renderProjectPage(document, none, { releaseMode: 'released' });
  assert.deepEqual(shownGroups(empty), []);
  assert.equal(empty.querySelector('.project-releases-empty').textContent, tEn('project.filter.noneReleased'));
  const shed = page();
  shed.releaseGroups = shed.releaseGroups.filter((group) => group.state === 'released');
  assert.equal(renderProjectPage(document, shed, { releaseMode: 'open' }).querySelector('.project-releases-empty').textContent, tEn('project.filter.allReleasedHidden'));

  const plain = renderProjectPage(document, page({ releaseGroups: [] }), { releaseMode: 'released' });
  assert.equal(pageFunnel(plain).classList.contains('is-filtered'), false);
  assert.equal(pageFunnel(plain).title, 'Filter: All' + HINT);
  assert.equal(plain.querySelector('.project-releases-empty'), null);
});

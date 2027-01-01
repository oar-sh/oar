import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import Database from 'better-sqlite3';
import { applySchema } from '../../db-schema.mjs';
import { createProjectPage } from '../../services/project-page.mjs';
import { createProjectParts } from '../../services/project-tool.mjs';
import {
  keyList, pageModel, releaseCloseDialogNode, releaseGroupDialogNode, releaseMembersDialogNode, releaseMenuItems, releaseNotesDialogNode, releasesModel, renderProjectPage,
  sliceMenuItems, sliceReleaseGroupDialogNode,
} from './project-page-view.mjs';
import { releaseMergedText } from './project-page-releases.mjs';
import { tEn } from './i18n-test-helper.mjs';

// Release groups on the project page: the section above the milestones, the
// group chip on a slice, the owner's menus and dialogs, without the page.
const { document } = new JSDOM('<!doctype html><body></body>').window;

const progress = { verified: 1, total: 2, dropped: 0, label: '1 of 2 verified' };
const slice = (id, key, state, extra = {}) => ({ id, key, title: key.toUpperCase(), state, version: 1, commitCheck: 'none', claimed: null, awaitingOwner: false, verified: null, ...extra });
const OPEN = () => ({
  id: 'rel_a', key: '1.4.0', title: 'Spring', goal: 'Beds and paths', state: 'open', position: 1, version: 3,
  milestones: ['mil_b'], slices: ['slc_x1'], keptOut: [], effective: ['slc_t1', 'slc_t2', 'slc_x1'],
  progress, merged: { merged: 1, pending: 1, dropped: 1, total: 3 },
  open: [{ id: 'slc_t1', key: 't1', title: 'T1', state: 'ready', merged: 'none' }],
  release: null, notesDraft: '## 1.4.0\n\n### Raised beds\n- T2 (t2)\n',
});
const SHIPPED = () => ({
  id: 'rel_s', key: '1.3.0', title: '', goal: '', state: 'released', position: 0, version: 7,
  milestones: [], slices: [], keptOut: [], effective: [], progress: null, merged: { merged: 2, pending: 0, dropped: 0, total: 2 }, open: [],
  release: { releaseVersion: '1.3.0', commit: '0123456789abcdef0123456789abcdef01234567', tag: 'v1.3.0', notes: '## 1.3.0\n- Shed', shipped: [], dropped: [] },
  notesDraft: null,
});
const page = (extra = {}) => ({
  project: { id: 'prj_walnut', key: 'walnut', name: 'Walnut', state: 'active', version: 7 },
  progress,
  milestones: [
    { id: 'mil_b', key: 'beds', title: 'Raised beds', state: 'open', version: 5, progress, slices: [slice('slc_t1', 't1', 'ready', { releaseGroupId: 'rel_a' }), slice('slc_t2', 't2', 'verified', { releaseGroupId: 'rel_a' })] },
    { id: 'mil_o', key: 'other', title: 'Other', state: 'open', version: 2, progress, slices: [slice('slc_x1', 'x1', 'ready', { releaseGroupId: 'rel_a' }), slice('slc_x2', 'x2', 'planned')] },
  ],
  releaseGroups: [SHIPPED(), OPEN()],
  links: [],
  history: { entries: [] },
  activity: [],
  ...extra,
});

test('releaseMergedText: merged of the slices not dropped, then pending and dropped; none says so', () => {
  assert.equal(releaseMergedText({ merged: 1, pending: 1, dropped: 1, total: 3 }), '1 of 2 merged · 1 pending · 1 dropped');
  assert.equal(releaseMergedText({ merged: 2, pending: 0, dropped: 0, total: 2 }), '2 of 2 merged');
  assert.equal(releaseMergedText({ merged: 0, pending: 0, dropped: 0, total: 0 }), tEn('project.release.noSlices'));
  assert.equal(releaseMergedText(null), tEn('project.release.noSlices'));
});

test('releasesModel: each group with its state, counts, open slice keys, members as keys, the release record (commit short) or the notes draft; edits only where the ops are allowed', () => {
  const sliceKeys = new Map([['slc_t1', 't1'], ['slc_x1', 'x1']]);
  const milestoneKeys = new Map([['mil_b', 'beds']]);
  const model = releasesModel([OPEN(), SHIPPED()], { can: () => true, sliceKeys, milestoneKeys });
  assert.equal(model.add, true);
  const [open, shipped] = model.groups;
  assert.deepEqual([open.key, open.title, open.state, open.released, open.version, open.menu], ['1.4.0', 'Spring', 'open', false, 3, true]);
  assert.deepEqual(open.openKeys, ['t1']);
  assert.deepEqual(open.milestoneKeys, ['beds']);
  assert.deepEqual(open.sliceKeys, ['x1']);
  assert.equal(open.mergedText, '1 of 2 merged · 1 pending · 1 dropped');
  assert.equal(open.progress.label, tEn('projects.progress.verifiedOf', { verified: 1, total: 2 }));
  assert.match(open.notesDraft, /### Raised beds/);
  assert.equal(open.release, null);
  assert.deepEqual(shipped.release, { releaseVersion: '1.3.0', commit: '0123456789ab', tag: 'v1.3.0', notes: '## 1.3.0\n- Shed' });
  assert.equal(shipped.notesDraft, '');
  // A released group is frozen to its record: the head counts what it shipped, a slice sent back since has its line.
  assert.deepEqual([shipped.mergedText, shipped.sinceText, open.sinceText], [tEn('project.release.shipped', { count: 0 }), '', '']);
  const sentBack = SHIPPED();
  sentBack.release.shipped = [{ sliceId: 'slc_s1', key: 's1' }, { sliceId: 'slc_s2', key: 's2' }];
  sentBack.release.dropped = [{ sliceId: 'slc_s3', key: 's3' }];
  sentBack.open = [{ id: 'slc_s1', key: 's1', title: 'S1', state: 'in_progress', merged: 'none' }];
  const [later] = releasesModel([sentBack]).groups;
  const headline = `${tEn('project.release.shipped', { count: 2 })} · ${tEn('project.release.dropped', { count: 1 })}`;
  const since = tEn('project.release.since', { slices: tEn('project.release.notMerged', { key: 's1', state: tEn('project.state.inProgress') }) });
  assert.equal(headline, '2 shipped · 1 dropped');
  assert.equal(since, 'Since the release: s1 not merged (In progress)');
  assert.equal(later.mergedText, headline);
  assert.equal(later.sinceText, since);
  const row = renderProjectPage(document, page({ releaseGroups: [sentBack] })).querySelector('.project-release[data-release-id="rel_s"]');
  assert.equal(row.querySelector('.project-release-merged').textContent, headline);
  assert.equal(row.querySelector('.project-release-since').textContent, since);
  assert.equal(row.querySelector('.project-release-open'), null);
  const read = releasesModel([OPEN()], { can: () => false });
  assert.deepEqual([read.add, read.groups[0].menu], [false, false]);
  assert.deepEqual(releasesModel(null), { groups: [], add: false, sorted: false, hint: '' });
});

test('releaseMenuItems: an open group Change, Milestones and slices, Close as release, Delete; a released one Change, Edit notes, Reopen, Delete', () => {
  assert.deepEqual(releaseMenuItems({ state: 'open' }).map((item) => item.label), [tEn('project.releaseMenu.change'), tEn('project.releaseMenu.fill'), tEn('project.releaseMenu.close'), tEn('project.releaseMenu.delete')]);
  assert.deepEqual(releaseMenuItems({ state: 'released' }).map((item) => item.id), ['change', 'notes', 'reopen', 'delete']);
});

test('sliceMenuItems: Release group… after Move while the project has release groups', () => {
  assert.deepEqual(sliceMenuItems({ state: 'ready', move: true, releaseGroup: true }).map((item) => item.id), ['edit', 'move', 'release-group', 'drop']);
  assert.equal(sliceMenuItems({ state: 'ready' }).some((item) => item.id === 'release-group'), false);
});

test('keyList: keys split by commas or spaces, each once; what is not a key is named', () => {
  assert.deepEqual(keyList(' beds, paths  beds\nx1 '), { keys: ['beds', 'paths', 'x1'], bad: [] });
  assert.deepEqual(keyList('a/b, c'), { keys: ['a/b', 'c'], bad: ['a/b'] });
  assert.deepEqual(keyList(''), { keys: [], bad: [] });
});

test('the page: Releases above the milestones, each group with key, title, state, progress, counts and open keys; a released one its record and notes; a slice its group chip', () => {
  const root = renderProjectPage(document, page());
  const block = root.querySelector('[data-block="milestones"]');
  const section = block.querySelector('.project-releases');
  assert.ok(section);
  assert.equal(block.querySelector('.project-milestone, .project-milestone-fold').compareDocumentPosition(section) & 2, 2, 'before the milestones');
  assert.equal(section.querySelector('.project-releases-title').textContent, tEn('project.filter.releasesLegend'));
  const rows = [...section.querySelectorAll('.project-release')];
  assert.deepEqual(rows.map((row) => row.dataset.releaseId), ['rel_s', 'rel_a']);
  const open = rows[1];
  assert.equal(open.querySelector('.project-release-key').textContent, '1.4.0');
  assert.equal(open.querySelector('.project-release-title').textContent, 'Spring');
  assert.equal(open.querySelector('.project-release-state').textContent, 'open');
  assert.equal(open.querySelector('.project-release-merged').textContent, '1 of 2 merged · 1 pending · 1 dropped');
  assert.equal(open.querySelector('.project-release-open').textContent, 'Open: t1');
  assert.equal(open.querySelector('.project-progress-label').textContent, tEn('projects.progress.verifiedOf', { verified: 1, total: 2 }));
  assert.equal(open.querySelector('.project-release-record'), null);
  const shipped = rows[0];
  assert.equal(shipped.querySelector('.project-release-state').textContent, 'released');
  assert.equal(shipped.querySelector('.project-release-record').textContent, 'Released 1.3.0 · commit 0123456789ab · tag v1.3.0');
  assert.equal(shipped.querySelector('.project-release-notes').textContent, '## 1.3.0\n- Shed');
  assert.equal(shipped.querySelector('.project-release-open'), null);
  // The owner's ⋮ per group, and "+ add Release" in the section's head beside the heading (nowhere else).
  const adds = [...section.querySelectorAll('[data-page-action="add-release"]')];
  assert.equal(adds.length, 1);
  assert.equal(adds[0].textContent, '+ add Release');
  assert.equal(adds[0].getAttribute('aria-haspopup'), 'dialog');
  assert.equal(adds[0].parentNode, section.querySelector('.project-releases > .project-releases-head'));
  assert.equal(adds[0].previousElementSibling, section.querySelector('.project-releases-title'));
  assert.equal(section.lastElementChild.matches('ul.project-release-list'), true, 'nothing below the groups');
  assert.deepEqual([...section.querySelectorAll('[data-page-action="release-menu"]')].map((node) => node.dataset.releaseId), ['rel_s', 'rel_a']);
  assert.equal(section.querySelector('[data-page-action="release-menu"]').getAttribute('aria-label'), 'Release group 1.3.0: actions');
  assert.ok(section.querySelector('[data-page-action="add-release"]'));
  // The chip: the group's key on its slices, none on a slice of no group.
  const chip = (id) => root.querySelector(`.project-slice[data-slice-id="${id}"] .project-slice-release`);
  assert.equal(chip('slc_t1').textContent, '1.4.0');
  assert.equal(chip('slc_t1').getAttribute('aria-label'), 'Release group 1.4.0');
  assert.equal(chip('slc_x1').textContent, '1.4.0');
  assert.equal(chip('slc_x2'), null);
});

test('the page: read-only and a paired relay\'s page show the groups without any edit; no group and no right shows no section', () => {
  for (const options of [{}, { allowed: new Set(['slice.change', 'milestone.change', 'slice.move']) }]) {
    const data = options.allowed ? page() : page({ readOnly: true, readOnlyReason: 'archived' });
    const root = renderProjectPage(document, data, options);
    assert.equal(root.querySelectorAll('.project-release').length, 2);
    assert.equal(root.querySelector('[data-page-action="release-menu"]'), null);
    assert.equal(root.querySelector('[data-page-action="add-release"]'), null);
    assert.ok(root.querySelector('.project-slice-release'), 'the chip is read for everyone');
  }
  const none = renderProjectPage(document, page({ releaseGroups: [], readOnly: true, readOnlyReason: 'archived' }));
  assert.equal(none.querySelector('.project-releases'), null);
  // The owner with no group yet: the section's head alone, with "+ add Release".
  const first = renderProjectPage(document, page({ releaseGroups: [] }));
  assert.equal(first.querySelector('.project-releases-title').textContent, tEn('project.filter.releasesLegend'));
  assert.equal(first.querySelector('.project-releases > .project-releases-head > [data-page-action="add-release"]').textContent, '+ add Release');
  assert.equal(first.querySelector('.project-release-list'), null);
  assert.equal(first.querySelector('.project-page-milestones .project-page-empty'), null, 'no empty text of its own');
});

test('pageModel: a slice carries its release group id and key', () => {
  const model = pageModel(page());
  const [t1] = model.blocks.milestones.milestones[0].slices;
  assert.deepEqual([t1.releaseGroupId, t1.releaseKey], ['rel_a', '1.4.0']);
  const x2 = model.blocks.milestones.milestones[1].slices[1];
  assert.deepEqual([x2.releaseGroupId, x2.releaseKey], ['', '']);
});

test('the group dialog: Add with key, title and goal; Change prefilled; a released group keeps its key read-only', () => {
  const add = releaseGroupDialogNode(document);
  assert.equal(add.querySelector('#project-release-group-title').textContent, tEn('project.releaseDialog.addTitle'));
  assert.deepEqual([...add.querySelectorAll('input, textarea')].map((node) => [node.name, node.value]), [['key', ''], ['title', ''], ['goal', '']]);
  assert.equal(add.querySelector('[name="key"]').required, true);
  assert.equal(add.querySelector('.project-reopen-submit').textContent, tEn('common.action.add'));
  const change = releaseGroupDialogNode(document, { group: OPEN() });
  assert.equal(change.querySelector('#project-release-group-title').textContent, 'Change 1.4.0');
  assert.deepEqual([...change.querySelectorAll('input, textarea')].map((node) => node.value), ['1.4.0', 'Spring', 'Beds and paths']);
  assert.equal(change.querySelector('[name="key"]').readOnly, false);
  const released = releaseGroupDialogNode(document, { group: SHIPPED() });
  assert.equal(released.querySelector('[name="key"]').readOnly, true);
  assert.match(released.textContent, /A released group keeps its key/);
});

test('the close dialog: release version prefilled with the key, commit required, tag optional, notes the draft; open slices named in the lead', () => {
  const dialog = releaseCloseDialogNode(document, { group: { ...OPEN(), openKeys: ['t1'] } });
  assert.equal(dialog.querySelector('#project-release-close-title').textContent, 'Close 1.4.0 as a release');
  const value = (name) => dialog.querySelector(`[name="${name}"]`);
  assert.deepEqual(['releaseVersion', 'commit', 'tag', 'notes'].map((name) => value(name).value), ['1.4.0', '', '', OPEN().notesDraft.trim()]);
  assert.deepEqual(['releaseVersion', 'commit', 'tag'].map((name) => value(name).required), [true, true, false]);
  assert.match(dialog.querySelector('.project-reopen-lead').textContent, /Not merged or dropped yet: t1/);
  assert.equal(dialog.querySelector('.project-reopen-submit').textContent, tEn('project.closeDialog.submit'));
  const ready = releaseCloseDialogNode(document, { group: { ...OPEN(), openKeys: [] } });
  assert.match(ready.querySelector('.project-reopen-lead').textContent, /Every slice is merged or dropped/);
});

test('the close dialog: the notes\' heading follows the version while untouched; an edited heading stays; the rest of the notes is the same', () => {
  const dialog = releaseCloseDialogNode(document, { group: { ...OPEN(), openKeys: [] } });
  const version = dialog.querySelector('[name="releaseVersion"]');
  const notes = dialog.querySelector('[name="notes"]');
  const rest = OPEN().notesDraft.trim().slice('## 1.4.0'.length);
  const type = (value) => { version.value = value; version.dispatchEvent(new document.defaultView.Event('input')); };
  type('1.4.1');
  assert.equal(notes.value, `## 1.4.1${rest}`);
  type(' 1.5.0 ');
  assert.equal(notes.value, `## 1.5.0${rest}`);
  notes.value = notes.value.replace('## 1.5.0', '## Spring 1.5');
  type('1.6.0');
  assert.equal(notes.value, `## Spring 1.5${rest}`);
  const edited = releaseCloseDialogNode(document, { group: { ...OPEN(), notesDraft: '## 1.4.0 beta\n- T2' } });
  edited.querySelector('[name="releaseVersion"]').value = '1.4.1';
  edited.querySelector('[name="releaseVersion"]').dispatchEvent(new document.defaultView.Event('input'));
  assert.equal(edited.querySelector('[name="notes"]').value, '## 1.4.0 beta\n- T2');
});

test('the notes and members dialogs: the release\'s notes; the members\' keys', () => {
  const notes = releaseNotesDialogNode(document, { group: SHIPPED() });
  assert.equal(notes.querySelector('#project-release-notes-title').textContent, 'Release notes of 1.3.0');
  assert.equal(notes.querySelector('[name="notes"]').value, '## 1.3.0\n- Shed');
  const members = releaseMembersDialogNode(document, { group: { ...OPEN(), milestoneKeys: ['beds'], sliceKeys: ['x1', 'x2'] } });
  assert.deepEqual([members.querySelector('[name="milestones"]').value, members.querySelector('[name="slices"]').value], ['beds', 'x1, x2']);
});

test('the slice\'s Release group dialog: the open groups and None, the current one checked; a released current group is shown too', () => {
  const choices = (dialog) => [...dialog.querySelectorAll('input[type="radio"]')].map((node) => `${node.value || '-'}${node.checked ? '*' : ''}`);
  const labels = (dialog) => [...dialog.querySelectorAll('.project-reopen-state-label')].map((node) => node.textContent);
  const open = sliceReleaseGroupDialogNode(document, { slice: { key: 't1' }, groups: [SHIPPED(), OPEN()], current: 'rel_a' });
  assert.equal(open.querySelector('#project-slice-release-title').textContent, 'Release group of t1');
  assert.deepEqual(choices(open), ['rel_a*', '-']);
  assert.deepEqual(labels(open), ['1.4.0', tEn('project.filter.none')]);
  const none = sliceReleaseGroupDialogNode(document, { slice: { key: 'x2' }, groups: [OPEN()], current: '' });
  assert.deepEqual(choices(none), ['rel_a', '-*']);
  const shipped = sliceReleaseGroupDialogNode(document, { slice: { key: 'z' }, groups: [SHIPPED(), OPEN()], current: 'rel_s' });
  assert.deepEqual(labels(shipped), ['1.3.0 (released)', '1.4.0', tEn('project.filter.none')]);
});

test('the page as the relay reads it: a release group of a milestone and a single slice shows its row and its chips', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: () => 'instance-bench', logger: { log() {}, warn() {} } });
  const service = parts.service();
  const owner = { kind: 'person' };
  service.createProject(owner, { key: 'hazel', name: 'Hazel' });
  for (const [key, title] of [['m1', 'Hedges'], ['m2', 'Ponds']]) service.addMilestone(owner, 'hazel', { key, title });
  service.addSlice(owner, 'hazel', { milestone: 'm1', key: 'h1', title: 'Hedge one' });
  service.addSlice(owner, 'hazel', { milestone: 'm1', key: 'h2', title: 'Hedge two' });
  service.addSlice(owner, 'hazel', { milestone: 'm2', key: 'p1', title: 'Pond one' });
  const { releaseGroupId: id } = service.addReleaseGroup(owner, 'hazel', { key: '0.3.0', title: 'Water' });
  service.setReleaseMembers(owner, 'hazel', id, { add: { milestones: ['m2'], slices: ['h1'] } });
  const data = await createProjectPage({ parts }).read('hazel');
  const root = renderProjectPage(document, data);
  const rows = [...root.querySelectorAll('.project-releases .project-release')];
  assert.deepEqual(rows.map((row) => row.dataset.releaseId), [id]);
  assert.equal(rows[0].querySelector('.project-release-key').textContent, '0.3.0');
  assert.equal(rows[0].querySelector('.project-release-title').textContent, 'Water');
  const idOf = (key) => data.milestones.flatMap((m) => m.slices).find((s) => s.key === key).id;
  const chip = (key) => root.querySelector(`.project-slice[data-slice-id="${idOf(key)}"] .project-slice-release`);
  assert.equal(chip('h1').textContent, '0.3.0');
  assert.equal(chip('p1').textContent, '0.3.0');
  assert.equal(chip('h2'), null);
});

test('a release group shows its own usage sums where it unfolds; one without turns shows none', () => {
  const usageSums = { measure: 'tokens', slices: {}, milestones: {}, releaseGroups: { rel_a: { turns: 2, inputTokens: 1500, outputTokens: 20, cacheTokens: 0 } } };
  const [shipped, open] = pageModel(page({ usageSums })).blocks.milestones.releases.groups;
  assert.equal(open.usageText, 'Usage: 2 turns · 1.5k input · 20 output · 0 cache');
  assert.equal(shipped.usageText, '');
  const root = renderProjectPage(document, page({ usageSums }));
  assert.equal(root.querySelector('.project-release[data-release-id="rel_a"] .project-release-usage').textContent, open.usageText);
  assert.equal(root.querySelector('.project-release[data-release-id="rel_s"] .project-release-usage'), null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { PROJECT_LIMITS } from '../../services/project-service.mjs';
import {
  FORM_LIMITS, ITEM_KEY_PATTERN, RELEASE_NOTE, closeBlockText, dependencyKeysOf, dependencyKeysText, dropDialogNode, formDialogNode, milestoneDialogNode, milestoneMenuItems, pageModel, releaseDialogNode, releaseNote, removeLinkDialogNode, sliceDialogNode,
} from './project-page-view.mjs';
import { tEn } from './i18n-test-helper.mjs';

// The owner's controls for milestones, slices and links: what the menus offer
// and what the dialogs hold, without the page.
const { document } = new JSDOM('<!doctype html><body></body>').window;

test('the form limits are the relay\'s own', () => {
  for (const name of Object.keys(FORM_LIMITS)) assert.equal(FORM_LIMITS[name], PROJECT_LIMITS[name], name);
  const key = new RegExp(`^${ITEM_KEY_PATTERN}$`, 'u');
  for (const ok of ['a', 'm-1', 'v0.9.40', 'x_y']) assert.equal(key.test(ok), true, ok);
  for (const bad of ['', 'a b', 'ä', 'a/b']) assert.equal(key.test(bad), false, bad);
});

test('closeBlockText: parked first, then the slices not verified or dropped (the first five), then a verification waiting; an empty or finished one may close', () => {
  const s = (key, state, extra = {}) => ({ key, state, ...extra });
  assert.equal(closeBlockText('parked', [s('a', 'ready')]), tEn('project.milestone.closeParked'));
  assert.equal(closeBlockText('closed', [s('a', 'ready')]), '');
  assert.equal(closeBlockText('open', []), '');
  assert.equal(closeBlockText('open', [s('a', 'verified'), s('b', 'dropped')]), '');
  assert.equal(closeBlockText('open', [s('a', 'verified'), s('b', 'implemented')]), '1 slice is not verified or dropped: b.');
  const many = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((key) => s(key, 'planned'));
  assert.equal(closeBlockText('open', many), '7 slices are not verified or dropped: a, b, c, d, e and 2 more.');
  assert.equal(closeBlockText('open', [s('a', 'verified', { awaitingOwner: true })]), tEn('project.milestone.closeWaits'));
});

test('milestoneMenuItems: Rename, then Close (off with its reason) or Reopen, then Park or Unpark, then Add slice while not closed', () => {
  const ids = (m) => milestoneMenuItems(m).map((item) => `${item.note ? '–' : ''}${item.id}${item.disabled ? ':off' : ''}`);
  assert.deepEqual(ids({ state: 'open', closeBlock: '' }), ['rename', 'close', 'park', 'add-slice']);
  assert.deepEqual(ids({ state: 'open', closeBlock: 'why' }), ['rename', 'close:off', '–close-why', 'park', 'add-slice']);
  assert.deepEqual(ids({ state: 'parked', closeBlock: tEn('project.milestone.closeParked') }), ['rename', 'close:off', '–close-why', 'unpark', 'add-slice']);
  assert.deepEqual(ids({ state: 'closed' }), ['rename', 'reopen']);
});

test('pageModel: a milestone carries its version, goal, menu and close reason; the project its version and Add milestone; read-only has none', () => {
  const page = {
    project: { id: 'prj_a', key: 'a', name: 'A', version: 4 },
    milestones: [{ id: 'mil_1', key: 'm1', title: 'One', goal: 'G', state: 'open', version: 3, slices: [{ id: 'slc_1', key: 's1', state: 'ready' }] }],
  };
  const model = pageModel(page);
  const [m] = model.blocks.milestones.milestones;
  assert.deepEqual({ version: m.version, goal: m.goal, menu: m.menu, closeBlock: m.closeBlock, state: m.state }, { version: 3, goal: 'G', menu: true, closeBlock: '1 slice is not verified or dropped: s1.', state: 'open' });
  assert.equal(model.version, 4);
  assert.equal(model.addMilestone, true);
  const shut = pageModel({ ...page, readOnly: true, readOnlyReason: 'archived' });
  assert.equal(shut.addMilestone, false);
  assert.equal(shut.blocks.milestones.milestones[0].menu, false);
});

test('milestoneDialogNode: Add is empty with Add; Rename holds title, goal and key; a closed one shows its key read-only', () => {
  const add = milestoneDialogNode(document);
  assert.equal(add.querySelector('h3').textContent, tEn('project.milestoneDialog.addTitle'));
  assert.equal(add.querySelector('.project-reopen-submit').textContent, tEn('common.action.add'));
  assert.deepEqual([...add.querySelectorAll('[name]')].map((node) => [node.name, node.value, node.maxLength]), [['title', '', 200], ['goal', '', 2000], ['key', '', 40]]);
  const rename = milestoneDialogNode(document, { milestone: { key: 'm1', ownTitle: 'One', goal: 'G', state: 'open' } });
  assert.equal(rename.querySelector('h3').textContent, 'Rename m1');
  assert.deepEqual([...rename.querySelectorAll('[name]')].map((node) => node.value), ['One', 'G', 'm1']);
  assert.equal(rename.querySelector('[name="key"]').readOnly, false);
  const closed = milestoneDialogNode(document, { milestone: { key: 'm1', ownTitle: 'One', state: 'closed' } });
  assert.equal(closed.querySelector('[name="key"]').readOnly, true);
  assert.equal(closed.querySelector('[name="key"]').getAttribute('aria-describedby'), 'project-milestone-key-hint');
  assert.equal(closed.querySelector('#project-milestone-key-hint').textContent, tEn('project.milestoneDialog.keyKept'));
});

test('the Add dialogs say where a new row goes in both settings, for a project kept here or on a paired relay', () => {
  assert.equal(milestoneDialogNode(document).querySelector('.project-reopen-lead').textContent, tEn('project.milestoneDialog.addLead'));
  assert.equal(sliceDialogNode(document, { milestone: { key: 'm1' } }).querySelector('.project-reopen-lead').textContent, tEn('project.sliceDialog.addLead'));
  assert.doesNotMatch(milestoneDialogNode(document, { milestone: { key: 'm1', state: 'open' } }).textContent, /on top/);
});

test('formDialogNode: every text goes in as text; radios check the value given; labels point at their inputs', () => {
  const dialog = formDialogNode(document, {
    id: 't',
    title: '<b>T</b>',
    fields: [
      { name: 'x', label: '<i>X</i>', value: '<img src=x>' },
      { name: 'state', label: tEn('project.sliceDialog.state'), kind: 'radio', value: 'ready', options: [['planned', tEn('project.state.planned')], ['ready', tEn('project.state.ready'), 'hint']] },
    ],
  });
  assert.equal(dialog.querySelector('h3').textContent, '<b>T</b>');
  assert.equal(dialog.querySelector('b, i, img'), null);
  assert.equal(dialog.querySelector('label[for="project-t-x"]').textContent, '<i>X</i>');
  assert.equal(dialog.querySelector('#project-t-x').value, '<img src=x>');
  assert.equal(dialog.querySelector('input[name="state"]:checked').value, 'ready');
});

test('sliceDialogNode: Add has key, title, notes and planned (checked) or ready; Edit has title, notes, spec, depends on, and the state only while planned or ready', () => {
  const names = (dialog) => [...dialog.querySelectorAll('input:not([type="radio"]), textarea')].map((node) => node.name);
  const add = sliceDialogNode(document, { milestone: { key: 'm1', title: 'Beds' } });
  assert.equal(add.querySelector('h3').textContent, 'Add slice to Beds');
  assert.deepEqual(names(add), ['key', 'title', 'notes']);
  assert.deepEqual([...add.querySelectorAll('input[name="state"]')].map((node) => [node.value, node.checked]), [['planned', true], ['ready', false]]);
  assert.equal(add.querySelector('[name="notes"]').maxLength, 20000);
  const edit = sliceDialogNode(document, { slice: { key: 's1', title: 'Dig', notes: 'n', specRef: 'docs/x.md', state: 'ready' }, dependsOn: 's0, s2' });
  assert.equal(edit.querySelector('h3').textContent, 'Edit s1');
  assert.deepEqual(names(edit), ['title', 'notes', 'specRef', 'dependsOn']);
  assert.deepEqual([...edit.querySelectorAll('[name]:not([type="radio"])')].map((node) => node.value), ['Dig', 'n', 'docs/x.md', 's0, s2']);
  assert.equal(edit.querySelector('label[for="' + edit.querySelector('[name="dependsOn"]').id + '"]').textContent, tEn('project.sliceDialog.dependsOn'));
  assert.equal(sliceDialogNode(document, { slice: { key: 's1', title: 'Dig', state: 'ready' } }).querySelector('[name="dependsOn"]').value, '', 'none: empty');
  assert.equal(edit.querySelector('input[name="state"]:checked').value, 'ready');
  for (const state of ['in_progress', 'implemented', 'verified', 'dropped']) {
    assert.equal(sliceDialogNode(document, { slice: { key: 's1', title: 'Dig', state } }).querySelector('input[name="state"]'), null, state);
  }
});

test('dependencyKeysText shows a slice\'s dependencies as keys of any milestone, in its order; an id the page lacks stays; dependencyKeysOf reads them back', () => {
  const page = { milestones: [
    { id: 'mil_1', slices: [{ id: 'slc_a', key: 'a' }, { id: 'slc_b', key: 'b' }] },
    { id: 'mil_2', slices: [{ id: 'slc_c', key: 'c' }] },
  ] };
  assert.equal(dependencyKeysText({ dependsOn: ['slc_c', 'slc_a', 'slc_gone'] }, page), 'c, a, slc_gone');
  assert.equal(dependencyKeysText({ dependsOn: [] }, page), '');
  assert.equal(dependencyKeysText({}, page), '', 'an old row without a list');
  assert.equal(dependencyKeysText({ dependsOn: ['slc_a'] }, null), 'slc_a');
  assert.deepEqual(dependencyKeysOf(' c, a  b,,c\n'), ['c', 'a', 'b']);
  assert.deepEqual(dependencyKeysOf('  '), []);
  assert.deepEqual(dependencyKeysOf(undefined), []);
});

test('dropDialogNode: asks why, up to 4000 characters, and says Restore takes it back', () => {
  const dialog = dropDialogNode(document, { sliceKey: '<b>s1</b>' });
  assert.equal(dialog.querySelector('h3').textContent, 'Drop <b>s1</b>');
  assert.equal(dialog.querySelector('b'), null);
  const note = dialog.querySelector('textarea[name="note"]');
  assert.deepEqual([note.required, note.maxLength], [true, 4000]);
  assert.match(dialog.textContent, /Restore takes it back to planned/);
  assert.deepEqual([...dialog.querySelectorAll('button')].map((node) => node.textContent), [tEn('common.action.cancel'), tEn('project.dropDialog.submit')]);
});

test('removeLinkDialogNode: names the link and the slice as text; Cancel and Remove', () => {
  const dialog = removeLinkDialogNode(document, { linkText: 'url: <b>x</b>', sliceKey: 's1' });
  assert.equal(dialog.querySelector('h3').textContent, 'Remove the link from s1?');
  assert.equal(dialog.querySelector('b'), null);
  assert.match(dialog.querySelector('.project-reopen-lead').textContent, /^url: <b>x<\/b>\./);
  assert.deepEqual([...dialog.querySelectorAll('button')].map((node) => node.textContent), [tEn('common.action.cancel'), tEn('common.action.remove')]);
});

test('releaseDialogNode: names the slice and the session that holds it as text, an optional reason, Cancel and Release', () => {
  const dialog = releaseDialogNode(document, { sliceKey: '<b>s1</b>', holder: '<i>Soil session</i>' });
  assert.equal(dialog.querySelector('h3').textContent, 'Release the claim on <b>s1</b>');
  assert.equal(dialog.querySelector('#project-release-title'), dialog.querySelector('h3'));
  assert.equal(dialog.querySelector('b, i'), null, 'the key and the holder are text');
  assert.equal(dialog.querySelector('.project-reopen-lead').textContent, 'Held by <i>Soil session</i>. It goes back to ready, for any session to take.');
  const note = dialog.querySelector('textarea[name="note"]');
  assert.deepEqual([note.required, note.maxLength], [false, FORM_LIMITS.note - `${RELEASE_NOTE}: `.length]);
  assert.equal(dialog.querySelector(`label[for="${note.id}"]`).textContent, tEn('project.releaseClaimDialog.note'));
  assert.deepEqual([...dialog.querySelectorAll('button')].map((node) => [node.textContent, node.type]), [[tEn('common.action.cancel'), 'button'], [tEn('project.releaseClaimDialog.submit'), 'submit']]);
  assert.equal(releaseDialogNode(document, { sliceKey: 's1' }).querySelector('.project-reopen-lead').textContent, tEn('project.releaseClaimDialog.lead'));
});

test('releaseNote: "claim released by the owner", with the reason trimmed after a colon, never past the relay\'s note limit', () => {
  assert.equal(RELEASE_NOTE, 'claim released by the owner');
  for (const empty of ['', '   \n ', undefined, null]) assert.equal(releaseNote(empty), 'claim released by the owner', JSON.stringify(empty));
  assert.equal(releaseNote('  the session went quiet  '), 'claim released by the owner: the session went quiet');
  const long = releaseNote('x'.repeat(PROJECT_LIMITS.note + 10));
  assert.equal(long.length, PROJECT_LIMITS.note);
  assert.ok(long.startsWith('claim released by the owner: xxx'));
});

test('on a phone the "…" menus stay low; a slice row does not stretch, a milestone row grows to the ⋮ height', async () => {
  const { PROJECT_PAGE_CSS } = await import('./project-page-view.mjs');
  const phone = PROJECT_PAGE_CSS.slice(PROJECT_PAGE_CSS.indexOf('@media (max-width: 680px)'), PROJECT_PAGE_CSS.indexOf('@media (max-width: 640px)'));
  for (const name of ['project-slice-menu', 'project-milestone-menu']) {
    const rule = phone.match(new RegExp(String.raw`\.${name} \{([^}]*)\}`))?.[1] ?? '';
    assert.match(rule, /min-height: 24px;/, name);
    assert.match(rule, /min-width: 38px;/, name);
  }
  assert.doesNotMatch(phone, /\.project-slice\.has-menu \{[^}]*min-height/);
  assert.match(phone, /\.project-milestone-head \{ align-items: center; min-height: calc\(26px - 6px \* var\(--ui-scale\)\); \}/);
});

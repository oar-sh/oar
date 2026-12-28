import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// The owner's release groups on a project's page, against the real
// index.html, with the project routes faked: Add release group, a group's ⋮
// (Change, Milestones and slices, Close as release, Edit notes, Reopen,
// Delete), a slice's Release group…; what they send and what is said.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.MutationObserver = dom.window.MutationObserver;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);

const progress = { verified: 0, total: 1, dropped: 0, label: '0 of 1 verified' };
const slice = (id, key, state, extra = {}) => ({ id, key, title: key.toUpperCase(), state, version: 1, commitCheck: 'none', claimed: null, awaitingOwner: false, verified: null, ...extra });
const BEDS = () => ({ id: 'mil_b', key: 'beds', title: 'Raised beds', goal: '', state: 'open', version: 5, progress, slices: [slice('slc_t1', 't1', 'ready', { releaseGroupId: 'rel_a' }), slice('slc_t2', 't2', 'planned')] });
const PATHS = () => ({ id: 'mil_p', key: 'paths', title: 'Paths', goal: '', state: 'open', version: 2, progress, slices: [] });
const OPEN = () => ({
  id: 'rel_a', key: '1.4.0', title: 'Spring', goal: '', state: 'open', position: 1, version: 3, milestones: ['mil_b'], slices: [], keptOut: [], effective: ['slc_t1'],
  progress, merged: { merged: 0, pending: 0, dropped: 0, total: 1 }, open: [{ id: 'slc_t1', key: 't1', title: 'T1', state: 'ready', merged: 'none' }], release: null, notesDraft: '## 1.4.0\n\n### Raised beds\n- T1 (t1)\n',
});
const NEXT = () => ({ ...OPEN(), id: 'rel_n', key: '1.5.0', title: 'Summer', version: 1, milestones: [], effective: [], open: [], merged: { merged: 0, pending: 0, dropped: 0, total: 0 }, notesDraft: '## 1.5.0\n' });
const SHIPPED = () => ({
  id: 'rel_s', key: '1.3.0', title: '', goal: '', state: 'released', position: 0, version: 7, milestones: [], slices: [], keptOut: [], effective: [], progress: null,
  merged: { merged: 1, pending: 0, dropped: 0, total: 1 }, open: [], release: { releaseVersion: '1.3.0', commit: 'a'.repeat(40), tag: 'v1.3.0', notes: 'Shed.' }, notesDraft: null,
});
let milestones = [];
let releaseGroups = [];
let readOnly = false;
function pageBody(id) {
  return {
    ok: true,
    relay: { id: 'instance-bench' },
    project: { id, key: 'walnut', name: 'Walnut', state: 'active', pausedUntil: null, archived: false, version: 7 },
    readOnly,
    readOnlyReason: readOnly ? 'archived' : null,
    progress,
    currentMilestoneId: 'mil_b',
    milestones,
    releaseGroups,
    links: [],
    groups: [],
    verifications: [],
    activity: [{ id: 'self', self: true, reachable: true, sessions: [], cards: [] }],
    history: { entries: [], before: null, more: false },
    moveStuck: null,
  };
}

const requests = [];
// The answer to the next write: { status, body }.
let answer = null;
globalThis.fetch = async (rawUrl, options = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = options.method || 'GET';
  requests.push({ method, path: url.pathname, body: options.body ? JSON.parse(options.body) : null });
  const pageMatch = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (method === 'GET' && pageMatch) return Response.json(pageBody(decodeURIComponent(pageMatch[1])));
  const { status = 200, body = { ok: true } } = answer || {};
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./project-page-ui.js');
const { MILESTONE_FOLDS_PREFIX } = await import('./project-page-view.mjs');
const host = document.getElementById('messages');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const repaint = () => ui.renderProjectPageInto(host);
ui.bindProjectPageHost(host, { back: () => {} });
const clear = () => { requests.length = 0; };
const writes = () => requests.filter((request) => request.method !== 'GET').map((request) => [request.method, request.path, request.body]);
const reads = () => requests.filter((request) => request.method === 'GET').length;
const toast = () => document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '';
const menu = () => document.querySelector('body > .context-menu');
const entries = () => [...menu().children].filter((node) => node.matches('button')).map((node) => node.textContent);
const formDialog = (id) => document.querySelector(`body > dialog.project-${id}-dialog`);
const releaseMenu = (id) => host.querySelector(`[data-page-action="release-menu"][data-release-id="${id}"]`);
const sliceMenu = (id) => host.querySelector(`[data-page-action="slice-menu"][data-slice-id="${id}"]`);
const submit = (dialog) => dialog.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
const field = (dialog, name) => dialog.querySelector(`[name="${name}"]`);
const errorText = (dialog) => dialog.querySelector('.project-reopen-error').textContent;
const click = (node) => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

async function load(list, groups) {
  milestones = list;
  releaseGroups = groups;
  await ui.openProjectPage('prj_walnut', { repaint });
  clear();
}
async function openMenuOf(button) {
  click(button);
  await wait(0);
  assert.ok(menu(), 'the menu is open');
}
async function choose(label) {
  const item = [...menu().querySelectorAll('button')].find((node) => node.textContent === label);
  assert.ok(item, `${label} is in the menu`);
  item.click();
  await wait(30);
}
async function done(dialog) {
  submit(dialog);
  await wait(30);
}

test('Add release group: key, title and goal go with the project\'s version; a bad key is said in the dialog without a request', async () => {
  await load([BEDS()], []);
  const add = host.querySelector('.project-page-milestones [data-page-action="add-release"]');
  assert.ok(add, 'under Milestones, above the list');
  click(add);
  await wait(0);
  let dialog = formDialog('release-group');
  assert.ok(dialog);
  field(dialog, 'key').value = 'a b';
  await done(dialog);
  assert.match(errorText(dialog), /letters, digits/);
  assert.deepEqual(requests, []);
  field(dialog, 'key').value = ' 1.4.0 ';
  field(dialog, 'title').value = 'Spring';
  field(dialog, 'goal').value = 'Beds first';
  answer = { body: { ok: true, releaseGroupId: 'rel_a', key: '1.4.0', state: 'open', version: 1 } };
  await done(dialog);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/releases', { key: '1.4.0', title: 'Spring', goal: 'Beds first', version: 7 }]]);
  assert.equal(reads(), 1, 'reloads');
  dialog = formDialog('release-group');
  assert.equal(dialog, null, 'closed');
  answer = null;
});

test('a group\'s ⋮: an open one Change, Milestones and slices, Close as release, Delete; a released one Change, Edit notes, Reopen, Delete', async () => {
  await load([BEDS()], [SHIPPED(), OPEN()]);
  await openMenuOf(releaseMenu('rel_a'));
  assert.deepEqual(entries(), ['Change…', 'Milestones and slices…', 'Close as release…', 'Delete…']);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(0);
  assert.equal(document.activeElement, releaseMenu('rel_a'));
  await openMenuOf(releaseMenu('rel_s'));
  assert.deepEqual(entries(), ['Change…', 'Edit notes…', 'Reopen', 'Delete…']);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.deepEqual(requests, []);
});

test('Change: only what changed goes, with the group\'s version; nothing changed sends nothing', async () => {
  await load([BEDS()], [OPEN()]);
  await openMenuOf(releaseMenu('rel_a'));
  await choose('Change…');
  let dialog = formDialog('release-group');
  assert.deepEqual(['key', 'title', 'goal'].map((name) => field(dialog, name).value), ['1.4.0', 'Spring', '']);
  await done(dialog);
  assert.equal(formDialog('release-group'), null);
  assert.deepEqual(requests, []);
  await openMenuOf(releaseMenu('rel_a'));
  await choose('Change…');
  dialog = formDialog('release-group');
  field(dialog, 'title').value = 'Spring planting';
  await done(dialog);
  assert.deepEqual(writes(), [['PATCH', '/api/projects/prj_walnut/releases/rel_a', { title: 'Spring planting', version: 3 }]]);
});

test('Milestones and slices: the keys typed against the members now; what is new is added, what is gone removed; an unknown key is said', async () => {
  await load([BEDS(), PATHS()], [OPEN()]);
  await openMenuOf(releaseMenu('rel_a'));
  await choose('Milestones and slices…');
  const dialog = formDialog('release-members');
  assert.deepEqual([field(dialog, 'milestones').value, field(dialog, 'slices').value], ['beds', '']);
  field(dialog, 'milestones').value = 'paths';
  field(dialog, 'slices').value = 'nope';
  await done(dialog);
  assert.match(errorText(dialog), /No slice nope in this project/);
  assert.deepEqual(requests, []);
  field(dialog, 'slices').value = 't2';
  await done(dialog);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/releases/rel_a/members', { add: { milestones: ['paths'], slices: ['t2'] }, remove: { milestones: ['beds'] }, version: 3 }]]);
});

test('Close as release: version prefilled with the key, the notes with the draft; no commit is said; a close refused for open slices keeps the dialog with the relay\'s words', async () => {
  await load([BEDS()], [OPEN()]);
  await openMenuOf(releaseMenu('rel_a'));
  await choose('Close as release…');
  const dialog = formDialog('release-close');
  assert.equal(field(dialog, 'releaseVersion').value, '1.4.0');
  assert.equal(field(dialog, 'notes').value, OPEN().notesDraft.trim());
  assert.match(dialog.textContent, /Not merged or dropped yet: t1/);
  await done(dialog);
  assert.match(errorText(dialog), /Name the commit/);
  assert.deepEqual(requests, []);
  field(dialog, 'commit').value = 'b'.repeat(40);
  answer = { status: 409, body: { ok: false, error: 'not every slice is merged or dropped: t1 (ready, not merged)', code: 'PROJECT_RELEASE_NOT_DONE', details: { open: [{ id: 'slc_t1', key: 't1', state: 'ready' }] } } };
  await done(dialog);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/releases/rel_a/close', { releaseVersion: '1.4.0', commit: 'b'.repeat(40), notes: OPEN().notesDraft.trim(), version: 3 }]]);
  assert.ok(formDialog('release-close'), 'stays open');
  assert.match(errorText(dialog), /t1 \(ready, not merged\)/);
  assert.equal(reads(), 0);
  clear();
  field(dialog, 'tag').value = 'v1.4.0';
  answer = { body: { ok: true, releaseGroupId: 'rel_a', state: 'released', version: 4 } };
  await done(dialog);
  assert.equal(writes()[0][2].tag, 'v1.4.0');
  assert.equal(formDialog('release-close'), null);
  assert.match(toast(), /Released 1\.4\.0/);
  answer = null;
});

test('Edit notes, Reopen and Delete of a released group: the group\'s version goes; a refused delete says the relay\'s words', async () => {
  await load([BEDS()], [SHIPPED()]);
  await openMenuOf(releaseMenu('rel_s'));
  await choose('Edit notes…');
  const dialog = formDialog('release-notes');
  assert.equal(field(dialog, 'notes').value, 'Shed.');
  field(dialog, 'notes').value = 'Shed and fence.';
  await done(dialog);
  assert.deepEqual(writes(), [['PATCH', '/api/projects/prj_walnut/releases/rel_s/notes', { notes: 'Shed and fence.', version: 7 }]]);
  clear();
  await openMenuOf(releaseMenu('rel_s'));
  await choose('Reopen');
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/releases/rel_s/reopen', { version: 7 }]]);
  assert.match(toast(), /Release 1\.3\.0 reopened/);
  clear();
  const asked = [];
  window.confirm = (text) => { asked.push(text); return true; };
  answer = { status: 409, body: { ok: false, error: 'the release group is released: reopen it before deleting it', code: 'PROJECT_RELEASE_CLOSED' } };
  await openMenuOf(releaseMenu('rel_s'));
  await choose('Delete…');
  assert.match(asked[0], /Delete the release group 1\.3\.0\?/);
  assert.deepEqual(writes(), [['DELETE', '/api/projects/prj_walnut/releases/rel_s', { version: 7 }]]);
  assert.match(toast(), /reopen it before deleting it/);
  assert.equal(reads(), 0);
  clear();
  window.confirm = () => false;
  await openMenuOf(releaseMenu('rel_s'));
  await choose('Delete…');
  assert.deepEqual(requests, [], 'not confirmed: nothing goes');
  answer = null;
});

test('a slice\'s Release group…: moves it into the chosen open group with that group\'s version, None takes it out of its own; no group means no entry', async () => {
  await load([BEDS()], [OPEN(), NEXT()]);
  assert.equal(host.querySelector('.project-slice[data-slice-id="slc_t1"] .project-slice-release').textContent, '1.4.0');
  await openMenuOf(sliceMenu('slc_t1'));
  assert.ok(entries().includes('Release group…'));
  await choose('Release group…');
  let dialog = formDialog('slice-release');
  const checked = () => dialog.querySelector('input[type="radio"]:checked').value;
  assert.equal(checked(), 'rel_a');
  dialog.querySelector('input[value="rel_n"]').checked = true;
  await done(dialog);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/releases/rel_n/members', { add: { slices: ['slc_t1'] }, version: 1 }]]);
  clear();
  await openMenuOf(sliceMenu('slc_t1'));
  await choose('Release group…');
  dialog = formDialog('slice-release');
  dialog.querySelector('input[value=""]').checked = true;
  await done(dialog);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/releases/rel_a/members', { remove: { slices: ['slc_t1'] }, version: 3 }]]);
  clear();
  await load([BEDS()], []);
  await openMenuOf(sliceMenu('slc_t2'));
  assert.equal(entries().includes('Release group…'), false);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
});

test('a read-only page shows the groups and offers no edit', async () => {
  readOnly = true;
  await load([BEDS()], [OPEN()]);
  assert.ok(host.querySelector('.project-release[data-release-id="rel_a"]'));
  assert.equal(releaseMenu('rel_a'), null);
  assert.equal(host.querySelector('[data-page-action="add-release"]'), null);
  readOnly = false;
});

// ─── The page nested by release group: folds, the search, a milestone's drag ───

const keptFolds = () => {
  const key = Object.keys(window.localStorage).find((each) => each.startsWith(MILESTONE_FOLDS_PREFIX));
  const { open = [], closed = [] } = key ? JSON.parse(window.localStorage.getItem(key)) : {};
  return { open: [...open].sort(), closed: [...closed].sort() };
};
const foldOf = (id) => host.querySelector(`details[data-fold-id="${id}"]`);
const foldsOpen = (...ids) => ids.map((id) => foldOf(id)?.open ?? null);
const clickHead = (id) => click(foldOf(id).querySelector(':scope > summary'));
// Spring holds beds and gates and t3 of paths on its own; 1.3.0 is released; paths in no group.
const GATES = () => ({ id: 'mil_g', key: 'gates', title: 'Gates', goal: '', state: 'open', version: 1, progress, slices: [slice('slc_g1', 'g1', 'planned', { releaseGroupId: 'rel_a' })] });
const PATHS_T3 = () => ({ ...PATHS(), slices: [slice('slc_t3', 't3', 'planned', { releaseGroupId: 'rel_a' }), slice('slc_t4', 't4', 'planned')] });
const SPRING = () => ({ ...OPEN(), milestones: ['mil_b', 'mil_g'], slices: ['slc_t3'] });

test('nested: an open group unfolded, a released one folded; one folded or opened by hand (group, Single slices) is kept with the milestones\' and through a fresh page; a group gone is dropped from it', async () => {
  window.localStorage.clear();
  try {
    await load([BEDS(), PATHS_T3(), GATES()], [SHIPPED(), SPRING()]);
    assert.deepEqual(foldsOpen('rel_s', 'rel_a', 'singles:rel_a'), [false, true, true]);
    repaint();
    assert.deepEqual(keptFolds(), { open: [], closed: [] }, 'drawing keeps nothing');
    clickHead('rel_s');
    clickHead('rel_a');
    clickHead('singles:rel_a');
    clickHead('mil_g');
    assert.deepEqual(keptFolds(), { open: ['mil_g', 'rel_s'], closed: ['rel_a', 'singles:rel_a'] });
    foldOf('rel_s').open = true;
    foldOf('rel_a').open = false;
    foldOf('singles:rel_a').open = false;
    repaint();
    assert.deepEqual(foldsOpen('rel_s', 'rel_a', 'singles:rel_a'), [true, false, false], 'a repaint keeps them');
    ui.closeProjectPage();
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(foldsOpen('rel_s', 'rel_a', 'singles:rel_a', 'mil_g'), [true, false, false, true], 'a fresh page keeps them');
    // 1.3.0 deleted: its entry goes when the page loads; Spring's stay.
    ui.closeProjectPage();
    await load([BEDS(), PATHS_T3(), GATES()], [SPRING()]);
    assert.deepEqual(keptFolds(), { open: ['mil_g'], closed: ['rel_a', 'singles:rel_a'] });
    ui.closeProjectPage();
  } finally {
    window.localStorage.clear();
  }
});

test('nested: a page search opens the groups (also a folded one and its folded Single slices) to what it finds; cleared, they are as before', async () => {
  window.localStorage.clear();
  try {
    await load([BEDS(), PATHS_T3(), GATES()], [SHIPPED(), SPRING()]);
    clickHead('rel_a');
    foldOf('rel_a').open = false;
    clickHead('singles:rel_a');
    foldOf('singles:rel_a').open = false;
    host.querySelector('[data-page-action="page-filter"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    const field = host.querySelector(':scope > .project-filter-popover .project-filter-search');
    field.value = 't3';
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.deepEqual(foldsOpen('rel_a', 'singles:rel_a'), [true, true], 'what is found is shown');
    assert.ok(foldOf('singles:rel_a').querySelector('li.project-slice[data-slice-id="slc_t3"]'));
    field.value = '';
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.deepEqual(foldsOpen('rel_s', 'rel_a', 'singles:rel_a'), [false, false, false]);
    ui.closeProjectPage();
  } finally {
    window.localStorage.clear();
  }
});

test('nested: a milestone dragged within its group goes as the full order, the milestone of no group between them in its place', async () => {
  window.localStorage.clear();
  const frames = [window.requestAnimationFrame, window.cancelAnimationFrame];
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  try {
    // Page order: beds (Spring), paths (no group), gates (Spring).
    await load([BEDS(), PATHS_T3(), GATES()], [SPRING()]);
    const box = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });
    host.getBoundingClientRect = () => box(0, 0, 600, 4000);
    const rowOf = (id) => {
      const fold = host.querySelector(`.project-milestone-fold[data-milestone-id="${id}"]`);
      return fold.parentElement.matches('.project-milestone') ? fold.parentElement : fold;
    };
    [['mil_b', 100], ['mil_g', 160], ['mil_p', 400]].forEach(([id, top]) => { rowOf(id).getBoundingClientRect = () => box(0, top, 600, 50); });
    const head = host.querySelector('.project-milestone-fold[data-milestone-id="mil_g"] > summary');
    assert.equal(head.dataset.milestoneDrag, 'on');
    const pointer = (target, type, x, y) => target.dispatchEvent(new window.PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y,
    }));
    clear();
    pointer(head, 'pointerdown', 40, 170);
    pointer(head, 'pointermove', 40, 180);
    pointer(document, 'pointermove', 40, 105);
    pointer(document, 'pointerup', 40, 105);
    await wait(30);
    const sent = requests.find((request) => request.path === '/api/projects/prj_walnut/milestones/order');
    assert.deepEqual(sent?.body.order, ['mil_g', 'mil_p', 'mil_b']);
    ui.closeProjectPage();
  } finally {
    [window.requestAnimationFrame, window.cancelAnimationFrame] = frames;
    window.localStorage.clear();
  }
});

// 1.3.0 (released) holds the shed milestone, and v1 of paths on its own.
const SHEDS = () => ({ id: 'mil_s', key: 'sheds', title: 'Sheds', goal: '', state: 'closed', version: 4, progress, slices: [slice('slc_s9', 's9', 'verified', { releaseGroupId: 'rel_s' })] });
const PATHS_V1 = () => ({ ...PATHS(), slices: [slice('slc_v1', 'v1', 'verified', { releaseGroupId: 'rel_s', targetBranch: 'gravel' }), slice('slc_t4', 't4', 'planned')] });
const SHIPPED_V1 = () => ({ ...SHIPPED(), milestones: ['mil_s'], slices: ['slc_v1'], effective: ['slc_s9', 'slc_v1'] });
const headOf = (id) => [...host.querySelectorAll('button.project-slice-head[data-slice-fold]')].find((head) => head.dataset.sliceFold === id);
// The slice's body drawn and not hidden: unfolded on screen, not only said so by its head.
const bodyShown = (id) => {
  const body = headOf(id)?.closest('.project-slice')?.querySelector(':scope > .project-slice-body');
  return !!body && !body.hidden;
};
const reopenDialog = () => document.querySelector('body > dialog.project-reopen-dialog');
const shownOnScreen = (id) => {
  const row = host.querySelector(`li.project-slice[data-slice-id="${id}"]`);
  const shut = [];
  for (let fold = row?.closest('details'); fold; fold = fold.parentElement?.closest('details')) if (!fold.open) shut.push(fold.dataset.foldId);
  return row ? shut : null;
};

test('nested: the Inbox\'s Reopen of a single slice of a released (folded) group opens the group and its Single slices, kept so; the dialog opens', async () => {
  window.localStorage.clear();
  try {
    await load([BEDS(), PATHS_V1(), SHEDS()], [SHIPPED_V1(), OPEN()]);
    clickHead('singles:rel_s');
    foldOf('singles:rel_s').open = false;
    assert.deepEqual(foldsOpen('rel_s', 'singles:rel_s'), [false, false]);
    assert.deepEqual(shownOnScreen('slc_v1'), ['singles:rel_s', 'rel_s'], 'hidden before');
    assert.equal(headOf('slc_v1').getAttribute('aria-expanded'), 'false', 'folded to its head before');
    assert.equal(ui.openSliceReopen('slc_v1'), true);
    assert.ok(reopenDialog(), 'its dialog is open');
    assert.deepEqual(shownOnScreen('slc_v1'), [], 'every fold it is in is open');
    assert.equal(headOf('slc_v1').getAttribute('aria-expanded'), 'true', 'the slice unfolded');
    assert.deepEqual(keptFolds(), { open: ['rel_s', 'singles:rel_s'], closed: [] });
    reopenDialog().querySelector('.project-reopen-cancel').click();
    await wait(20);
    ui.closeProjectPage();
  } finally {
    window.localStorage.clear();
  }
});

test('nested: the Inbox\'s Reopen of a single slice of a released (folded) group that is no longer verified: no dialog, but its group and Single slices open and it unfolded, for the scroll', async () => {
  window.localStorage.clear();
  try {
    const paths = PATHS_V1();
    paths.slices[0] = slice('slc_v1', 'v1', 'in_progress', { releaseGroupId: 'rel_s', targetBranch: 'gravel' });
    await load([BEDS(), paths, SHEDS()], [SHIPPED_V1(), OPEN()]);
    // Its Single slices folded by hand too.
    clickHead('singles:rel_s');
    foldOf('singles:rel_s').open = false;
    assert.deepEqual(shownOnScreen('slc_v1'), ['singles:rel_s', 'rel_s'], 'hidden before');
    assert.equal(headOf('slc_v1').getAttribute('aria-expanded'), 'false', 'folded to its head before');
    assert.equal(bodyShown('slc_v1'), false, 'its body hidden before');
    assert.equal(ui.openSliceReopen('slc_v1'), false);
    assert.equal(reopenDialog(), null, 'no dialog');
    assert.deepEqual(shownOnScreen('slc_v1'), [], 'every fold it is in is open');
    assert.equal(headOf('slc_v1').getAttribute('aria-expanded'), 'true', 'the slice unfolded');
    assert.equal(bodyShown('slc_v1'), true, 'its body shown');
    assert.deepEqual(keptFolds().open, ['rel_s', 'singles:rel_s']);
    ui.closeProjectPage();
  } finally {
    window.localStorage.clear();
  }
});

test('nested: the Inbox\'s Reopen of a slice in a milestone of a released (folded) group opens that milestone and the group', async () => {
  window.localStorage.clear();
  try {
    await load([BEDS(), PATHS_V1(), SHEDS()], [SHIPPED_V1(), OPEN()]);
    assert.deepEqual(shownOnScreen('slc_s9'), ['mil_s', 'rel_s'], 'hidden before');
    assert.equal(ui.openSliceReopen('slc_s9'), true);
    assert.ok(reopenDialog());
    assert.deepEqual(shownOnScreen('slc_s9'), []);
    assert.deepEqual(keptFolds().open, ['mil_s', 'rel_s']);
    reopenDialog().querySelector('.project-reopen-cancel').click();
    await wait(20);
    ui.closeProjectPage();
  } finally {
    window.localStorage.clear();
  }
});

test('nested: a single slice moved to a milestone of no group stays its group\'s: after the reload its group and Single slices are open, kept so', async () => {
  window.localStorage.clear();
  const QUARRY = () => ({ id: 'mil_q', key: 'quarry', title: 'Quarry', goal: '', state: 'open', version: 6, progress, slices: [] });
  // t3 with a body to fold.
  const T3 = () => {
    const paths = PATHS_T3();
    paths.slices[0] = { ...paths.slices[0], targetBranch: 'gravel' };
    return paths;
  };
  try {
    // t3 of paths is Spring's on its own; Spring and its Single slices folded by hand.
    await load([BEDS(), T3(), GATES(), QUARRY()], [SPRING()]);
    clickHead('rel_a');
    foldOf('rel_a').open = false;
    clickHead('singles:rel_a');
    foldOf('singles:rel_a').open = false;
    assert.equal(bodyShown('slc_t3'), false, 'its body hidden before');
    await openMenuOf(sliceMenu('slc_t3'));
    await choose('Move to milestone…');
    const dialog = document.querySelector('body > dialog.project-move-dialog');
    assert.ok(dialog);
    const target = dialog.querySelector('select[name="milestone"]');
    target.value = 'mil_q';
    target.dispatchEvent(new window.Event('change', { bubbles: true }));
    // The relay's page after the move: t3 in quarry, still Spring's.
    const moved = T3();
    const t3 = moved.slices.shift();
    milestones = [BEDS(), moved, GATES(), { ...QUARRY(), slices: [t3] }];
    clear();
    await done(dialog);
    assert.equal(writes()[0]?.[1], '/api/projects/prj_walnut/slices/slc_t3/move');
    assert.ok(foldOf('mil_q').querySelector('[data-elsewhere-slice-id="slc_t3"]'), 'greyed in quarry');
    assert.deepEqual(shownOnScreen('slc_t3'), [], 'its group and Single slices open');
    assert.equal(headOf('slc_t3').getAttribute('aria-expanded'), 'true', 'the slice unfolded');
    assert.equal(bodyShown('slc_t3'), true, 'its body shown');
    assert.deepEqual(keptFolds(), { open: ['mil_q', 'rel_a', 'singles:rel_a'], closed: [] });
    ui.closeProjectPage();
  } finally {
    window.localStorage.clear();
  }
});

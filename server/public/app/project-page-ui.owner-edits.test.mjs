import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// The owner's controls on a project's page, against the real index.html,
// with the project routes faked: a milestone's "…" menu (Rename, Close,
// Reopen, Park, Unpark, Add slice) and Add milestone; a slice's "…" menu
// (Edit, Release claim, Drop, Restore) and a link's Remove; what they send, the focus after.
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
const BEDS = () => ({ id: 'mil_b', key: 'beds', title: 'Raised beds', goal: 'Grow herbs', state: 'open', version: 5, progress, slices: [slice('slc_t1', 't1', 'ready'), slice('slc_t2', 't2', 'verified')] });
const DONE = () => ({ id: 'mil_d', key: 'done', title: 'Paths', goal: '', state: 'open', version: 2, progress, slices: [slice('slc_d1', 'd1', 'verified'), slice('slc_d2', 'd2', 'dropped')] });
const SHED = () => ({ id: 'mil_p', key: 'shed', title: 'Shed', goal: '', state: 'parked', version: 3, progress, slices: [] });
const SHUT = () => ({ id: 'mil_c', key: 'shut', title: 'Fence', goal: '', state: 'closed', version: 9, progress, slices: [] });
let milestones = [];
let readOnly = false;
let links = [];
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
    links,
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
const host = document.getElementById('messages');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const repaint = () => ui.renderProjectPageInto(host);
ui.bindProjectPageHost(host, { back: () => {} });
const clear = () => { requests.length = 0; };
const writes = () => requests.filter((request) => request.method !== 'GET').map((request) => [request.method, request.path, request.body]);
const reads = () => requests.filter((request) => request.method === 'GET').length;
const toast = () => document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '';
const menuButton = (id) => host.querySelector(`[data-page-action="milestone-menu"][data-milestone-id="${id}"]`);
const menu = () => document.querySelector('body > .context-menu');
const entries = () => [...menu().children].map((node) => (node.matches('button') ? `${node.textContent}${node.disabled ? ' (off)' : ''}` : `– ${node.textContent}`));
const formDialog = (id = 'milestone') => document.querySelector(`body > dialog.project-${id}-dialog`);
const sliceMenu = (id) => host.querySelector(`[data-page-action="slice-menu"][data-slice-id="${id}"]`);
async function openSliceMenu(id) {
  sliceMenu(id).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(0);
  assert.ok(menu(), 'the menu is open');
}
const submit = (dialog) => dialog.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
const field = (dialog, name) => dialog.querySelector(`[name="${name}"]`);

async function load(list) {
  milestones = list;
  await ui.openProjectPage('prj_walnut', { repaint });
  clear();
}
async function openMenu(id) {
  menuButton(id).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(0);
  assert.ok(menu(), 'the menu is open');
}
async function choose(label) {
  const item = [...menu().querySelectorAll('button')].find((node) => node.textContent === label);
  assert.ok(item, `${label} is in the menu`);
  item.click();
  await wait(30);
}

test('each milestone has a "…" menu outside its summary, and Add milestone is in the pinned bar; a read-only page has neither', async () => {
  await load([BEDS(), SHED(), SHUT()]);
  for (const id of ['mil_b', 'mil_p', 'mil_c']) {
    const button = menuButton(id);
    assert.ok(button, id);
    assert.equal(button.closest('summary'), null, `${id}: no button inside the summary`);
    assert.equal(button.getAttribute('aria-haspopup'), 'menu');
  }
  assert.equal(menuButton('mil_b').getAttribute('aria-label'), 'Milestone Raised beds: actions');
  const add = host.querySelector('[data-page-action="add-milestone"]');
  assert.equal(add.closest('.project-page-toolbar-actions')?.firstElementChild, add, 'first of the bar\'s controls');
  assert.equal(add.getAttribute('aria-label'), tEn('project.milestoneDialog.addTitle'));
  assert.equal(host.querySelector('.project-page-milestones [data-page-action="add-milestone"]'), null, 'no longer under the list');
  // In tab order: ← Projects, then Add milestone, then the funnel.
  const bar = [...host.querySelector('.project-page-toolbar').querySelectorAll('button')].map((node) => node.dataset.pageAction);
  assert.deepEqual(bar.slice(0, 3), ['back', 'add-milestone', 'page-filter']);
  // A project with no milestone yet has it too.
  await load([]);
  assert.ok(host.querySelector('.project-page-toolbar [data-page-action="add-milestone"]'));
  readOnly = true;
  await load([BEDS()]);
  assert.equal(menuButton('mil_b'), null);
  assert.equal(host.querySelector('[data-page-action="add-milestone"]'), null);
  readOnly = false;
});

test('the menu: Close off with the reason while slices are open, on once all are verified or dropped; Reopen for a closed one; Park or Unpark; Escape gives the button the focus back', async () => {
  await load([BEDS(), DONE(), SHED(), SHUT()]);
  await openMenu('mil_b');
  assert.equal(menuButton('mil_b').getAttribute('aria-expanded'), 'true');
  assert.deepEqual(entries(), [tEn('project.milestoneMenu.rename'), 'Close (off)', '– 1 slice is not verified or dropped: t1.', tEn('project.milestoneMenu.park'), tEn('project.milestoneMenu.addSlice')]);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(0);
  assert.equal(menu(), null);
  assert.equal(document.activeElement, menuButton('mil_b'));
  assert.equal(menuButton('mil_b').getAttribute('aria-expanded'), 'false');
  await openMenu('mil_d');
  assert.deepEqual(entries(), [tEn('project.milestoneMenu.rename'), tEn('project.milestoneMenu.close'), tEn('project.milestoneMenu.park'), tEn('project.milestoneMenu.addSlice')]);
  await openMenu('mil_p');
  assert.deepEqual(entries(), [tEn('project.milestoneMenu.rename'), 'Close (off)', '– Parked: unpark it first.', tEn('project.milestoneMenu.unpark'), tEn('project.milestoneMenu.addSlice')]);
  await openMenu('mil_c');
  assert.deepEqual(entries(), [tEn('project.milestoneMenu.rename'), tEn('common.action.reopen')]);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.deepEqual(requests, []);
});

test('Close, Reopen, Park and Unpark post the milestone\'s version as shown, say what happened, reload and focus its "…" again', async () => {
  await load([BEDS(), DONE(), SHED(), SHUT()]);
  const cases = [['mil_d', tEn('project.milestoneMenu.close'), 'close', 2, /Milestone closed/], ['mil_c', tEn('common.action.reopen'), 'reopen', 9, /reopened/], ['mil_b', tEn('project.milestoneMenu.park'), 'park', 5, /parked/], ['mil_p', tEn('project.milestoneMenu.unpark'), 'unpark', 3, /unparked/]];
  for (const [id, label, step, version, said] of cases) {
    clear();
    await openMenu(id);
    await choose(label);
    assert.deepEqual(writes(), [['POST', `/api/projects/prj_walnut/milestones/${id}/${step}`, { version }]], label);
    assert.equal(reads(), 1, `${label}: reloads`);
    assert.match(toast(), said);
    assert.equal(document.activeElement, menuButton(id), `${label}: focus on its "…"`);
  }
});

test('a close with pending commit checks says so; a refused close names the open slices and reloads; another refusal is said and reloads nothing', async () => {
  await load([DONE()]);
  answer = { body: { ok: true, state: 'closed', pendingChecks: [{ id: 'slc_d1', key: 'd1' }] } };
  await openMenu('mil_d');
  await choose(tEn('project.milestoneMenu.close'));
  assert.match(toast(), /One commit check is still pending/);
  clear();
  answer = { status: 409, body: { ok: false, error: 'open slices: d3 (ready)', code: 'PROJECT_MILESTONE_NOT_DONE', details: { open: [{ id: 'slc_d3', key: 'd3', title: 'D3', state: 'ready' }] } } };
  await openMenu('mil_d');
  await choose(tEn('project.milestoneMenu.close'));
  assert.match(toast(), /Not closed: 1 slice is not verified or dropped: d3/);
  assert.equal(reads(), 1);
  clear();
  answer = { status: 403, body: { ok: false, error: 'only the owner may do that', code: 'PROJECT_OWNER_ONLY' } };
  await openMenu('mil_d');
  await choose(tEn('project.milestoneMenu.park'));
  assert.match(toast(), /only the owner/);
  assert.equal(reads(), 0);
  answer = null;
});

test('Rename: the dialog shows title, goal and key; only what changed goes, with the version; nothing changed sends nothing; focus back on its "…"', async () => {
  await load([BEDS(), SHUT()]);
  await openMenu('mil_b');
  await choose(tEn('project.milestoneMenu.rename'));
  let dialog = formDialog();
  assert.ok(dialog);
  assert.equal(dialog.querySelector('#project-milestone-title').textContent, 'Rename beds');
  assert.deepEqual(['title', 'goal', 'key'].map((name) => field(dialog, name).value), ['Raised beds', 'Grow herbs', 'beds']);
  submit(dialog);
  await wait(30);
  assert.equal(formDialog(), null, 'unchanged: it just closes');
  assert.deepEqual(requests, []);
  assert.equal(document.activeElement, menuButton('mil_b'));
  await openMenu('mil_b');
  await choose(tEn('project.milestoneMenu.rename'));
  dialog = formDialog();
  field(dialog, 'title').value = '  Raised beds, north  ';
  field(dialog, 'key').value = 'beds-north';
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['PATCH', '/api/projects/prj_walnut/milestones/mil_b', { title: 'Raised beds, north', key: 'beds-north', version: 5 }]]);
  assert.equal(formDialog(), null);
  assert.equal(document.activeElement, menuButton('mil_b'));
});

test('Rename of a closed milestone: the key is read-only and never sent', async () => {
  await load([SHUT()]);
  await openMenu('mil_c');
  await choose(tEn('project.milestoneMenu.rename'));
  const dialog = formDialog();
  assert.equal(field(dialog, 'key').readOnly, true);
  assert.match(dialog.textContent, /A closed milestone keeps its key/);
  field(dialog, 'goal').value = 'Keep the deer out';
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['PATCH', '/api/projects/prj_walnut/milestones/mil_c', { goal: 'Keep the deer out', version: 9 }]]);
});

test('Rename: no title or a bad key is said in the dialog without a request; a refusal stays in it; a stale version closes it, says so and reloads', async () => {
  await load([BEDS()]);
  await openMenu('mil_b');
  await choose(tEn('project.milestoneMenu.rename'));
  const dialog = formDialog();
  field(dialog, 'title').value = ' ';
  submit(dialog);
  await wait(10);
  assert.match(dialog.querySelector('[role="alert"]').textContent, /title/);
  assert.equal(document.activeElement, field(dialog, 'title'));
  field(dialog, 'title').value = 'Beds';
  field(dialog, 'key').value = 'beds north';
  submit(dialog);
  await wait(10);
  assert.match(dialog.querySelector('[role="alert"]').textContent, /letters, digits/);
  assert.deepEqual(requests, []);
  field(dialog, 'key').value = 'paths';
  answer = { status: 409, body: { ok: false, error: 'a milestone with the key "paths" exists', code: 'PROJECT_KEY_TAKEN' } };
  submit(dialog);
  await wait(30);
  assert.equal(formDialog(), dialog, 'stays open');
  assert.match(dialog.querySelector('[role="alert"]').textContent, /key "paths" exists/);
  assert.equal(reads(), 0);
  clear();
  answer = { status: 409, body: { ok: false, error: 'the milestone changed meanwhile', code: 'PROJECT_CONFLICT' } };
  submit(dialog);
  await wait(30);
  assert.equal(formDialog(), null);
  assert.equal(reads(), 1);
  assert.match(toast(), /changed meanwhile/);
  answer = null;
});

test('Add milestone: key, title and goal go with the project\'s version; the new milestone shows open and its "…" has the focus; Cancel sends nothing', async () => {
  await load([BEDS()]);
  host.querySelector('[data-page-action="add-milestone"]').click();
  let dialog = formDialog();
  assert.equal(dialog.querySelector('#project-milestone-title').textContent, tEn('project.milestoneDialog.addTitle'));
  dialog.querySelector('.project-reopen-cancel').click();
  await wait(10);
  assert.equal(formDialog(), null);
  assert.deepEqual(requests, []);
  assert.equal(document.activeElement, host.querySelector('[data-page-action="add-milestone"]'));
  host.querySelector('[data-page-action="add-milestone"]').click();
  dialog = formDialog();
  field(dialog, 'title').value = 'Greenhouse';
  field(dialog, 'key').value = 'glass';
  answer = { body: { ok: true, milestoneId: 'mil_g', state: 'open', version: 1, projectVersion: 8 } };
  milestones = [{ id: 'mil_g', key: 'glass', title: 'Greenhouse', goal: '', state: 'open', version: 1, progress, slices: [] }, BEDS()];
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/milestones', { key: 'glass', title: 'Greenhouse', goal: '', version: 7 }]]);
  assert.equal(host.querySelector('.project-milestone-fold[data-milestone-id="mil_g"]').open, true);
  assert.equal(document.activeElement, menuButton('mil_g'));
  answer = null;
});

test('Add milestone under the page funnel or a search that would leave it out: it is shown all the same and its "…" has the focus', async () => {
  const filterPopover = () => host.querySelector(':scope > .project-filter-popover');
  const clickFunnel = () => host.querySelector(':scope > .project-page .project-page-toolbar [data-page-action="page-filter"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const openFunnel = () => { if (!filterPopover()) clickFunnel(); };
  const chooseMode = (mode) => {
    const input = filterPopover().querySelector(`.project-filter-option > input[value="${mode}"]`);
    input.checked = true;
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const addGreenhouse = async (key) => {
    host.querySelector('[data-page-action="add-milestone"]').click();
    const dialog = formDialog();
    field(dialog, 'title').value = 'Greenhouse';
    field(dialog, 'key').value = key;
    answer = { body: { ok: true, milestoneId: `mil_${key}`, state: 'open', version: 1, projectVersion: 8 } };
    milestones = [{ id: `mil_${key}`, key, title: 'Greenhouse', goal: '', state: 'open', version: 1, progress, slices: [] }, ...milestones];
    submit(dialog);
    await wait(30);
    answer = null;
  };
  window.localStorage.clear();
  try {
    // Finished: the funnel leaves out every open milestone, the new one too.
    await load([BEDS(), SHUT()]);
    openFunnel();
    chooseMode('finished');
    assert.equal(menuButton('mil_b'), null, 'the open milestone is left out');
    await addGreenhouse('glass');
    assert.ok(menuButton('mil_glass'), 'shown anyway');
    assert.equal(document.activeElement, menuButton('mil_glass'));
    assert.equal(menuButton('mil_b'), null, 'the funnel still leaves out the others');
    // A search that its title does not hold is cleared.
    window.localStorage.clear();
    await load([BEDS(), SHUT()]);
    openFunnel();
    chooseMode('all');
    assert.ok(menuButton('mil_b'), 'All shows the beds');
    const search = filterPopover().querySelector('.project-filter-search');
    search.value = 'fence';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(menuButton('mil_b'), null, 'the search leaves out the beds');
    await addGreenhouse('pane');
    assert.ok(menuButton('mil_pane'), 'shown: the search is cleared');
    assert.equal(document.activeElement, menuButton('mil_pane'));
    assert.equal(filterPopover()?.querySelector('.project-filter-search')?.value || '', '');
  } finally {
    openFunnel();
    chooseMode('all');
    clickFunnel();
    window.localStorage.clear();
  }
});

test('Add slice (a milestone\'s menu): key, title, notes and planned or ready go with the milestone\'s version; the new slice\'s "…" has the focus; none for a closed milestone', async () => {
  await load([BEDS(), SHUT()]);
  await openMenu('mil_b');
  await choose(tEn('project.milestoneMenu.addSlice'));
  const dialog = formDialog('slice');
  assert.equal(dialog.querySelector('#project-slice-title').textContent, 'Add slice to Raised beds');
  assert.equal(dialog.querySelector('input[name="state"]:checked').value, 'planned');
  field(dialog, 'key').value = 't3';
  field(dialog, 'title').value = 'Soil';
  field(dialog, 'notes').value = 'Two bags';
  dialog.querySelector('input[name="state"][value="ready"]').checked = true;
  answer = { body: { ok: true, sliceId: 'slc_t3', milestoneId: 'mil_b', state: 'ready', version: 1, milestoneVersion: 6 } };
  milestones = [{ ...BEDS(), version: 6, slices: [...BEDS().slices, slice('slc_t3', 't3', 'ready')] }, SHUT()];
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/slices', { milestone: 'mil_b', key: 't3', title: 'Soil', notes: 'Two bags', state: 'ready', milestoneVersion: 5 }]]);
  assert.equal(formDialog('slice'), null);
  assert.equal(document.activeElement, sliceMenu('slc_t3'));
  answer = null;
});

test('Edit (a slice\'s menu): title, notes, spec and planned/ready; only what changed goes with the slice\'s version, in one request; focus back on its "…"', async () => {
  await load([{ ...BEDS(), slices: [slice('slc_t1', 't1', 'ready', { notes: 'old', specRef: 'docs/a.md', version: 4 })] }]);
  await openSliceMenu('slc_t1');
  assert.deepEqual(entries(), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.verify'), tEn('project.sliceMenu.drop')]);
  await choose(tEn('project.sliceMenu.edit'));
  const dialog = formDialog('slice');
  assert.equal(dialog.querySelector('#project-slice-title').textContent, 'Edit t1');
  assert.equal(field(dialog, 'key'), null, 'the key is not edited here');
  assert.deepEqual(['title', 'notes', 'specRef'].map((name) => field(dialog, name).value), ['T1', 'old', 'docs/a.md']);
  assert.equal(dialog.querySelector('input[name="state"]:checked').value, 'ready');
  field(dialog, 'notes').value = 'new notes';
  dialog.querySelector('input[name="state"][value="planned"]').checked = true;
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['PATCH', '/api/projects/prj_walnut/slices/slc_t1', { notes: 'new notes', state: 'planned', version: 4 }]]);
  assert.equal(document.activeElement, sliceMenu('slc_t1'));
});

test('Edit shows the slice\'s dependencies as keys; a change sends the whole list as keys, [] when emptied; untouched sends none', async () => {
  const deps = slice('slc_t1', 't1', 'ready', { dependsOn: ['slc_d1', 'slc_t2'], version: 4 });
  await load([{ ...BEDS(), slices: [deps, slice('slc_t2', 't2', 'verified')] }, DONE()]);
  await openSliceMenu('slc_t1');
  await choose(tEn('project.sliceMenu.edit'));
  let dialog = formDialog('slice');
  assert.equal(field(dialog, 'dependsOn').value, 'd1, t2');
  field(dialog, 'title').value = 'Renamed';
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['PATCH', '/api/projects/prj_walnut/slices/slc_t1', { title: 'Renamed', version: 4 }]], 'untouched: no dependsOn');

  requests.length = 0;
  await openSliceMenu('slc_t1');
  await choose(tEn('project.sliceMenu.edit'));
  dialog = formDialog('slice');
  field(dialog, 'dependsOn').value = ' t2,  d2 t2 ';
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['PATCH', '/api/projects/prj_walnut/slices/slc_t1', { dependsOn: ['t2', 'd2'], version: 4 }]]);

  requests.length = 0;
  await openSliceMenu('slc_t1');
  await choose(tEn('project.sliceMenu.edit'));
  dialog = formDialog('slice');
  field(dialog, 'dependsOn').value = '  ';
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['PATCH', '/api/projects/prj_walnut/slices/slc_t1', { dependsOn: [], version: 4 }]]);
});

test('Edit of a slice in progress: no state to choose', async () => {
  await load([{ ...BEDS(), slices: [slice('slc_t1', 't1', 'in_progress')] }]);
  await openSliceMenu('slc_t1');
  await choose(tEn('project.sliceMenu.edit'));
  assert.equal(formDialog('slice').querySelector('input[name="state"]'), null);
  formDialog('slice').querySelector('.project-reopen-cancel').click();
  await wait(10);
  assert.deepEqual(requests, []);
});

test('Drop asks why (no reason, no request), then sends dropped with the note and the version; a stale version closes it and reloads', async () => {
  await load([BEDS()]);
  await openSliceMenu('slc_t1');
  await choose(tEn('project.sliceMenu.drop'));
  const dialog = formDialog('drop');
  assert.equal(dialog.querySelector('#project-drop-title').textContent, 'Drop t1');
  submit(dialog);
  await wait(10);
  assert.match(dialog.querySelector('[role="alert"]').textContent, /why/);
  assert.deepEqual(requests, []);
  field(dialog, 'note').value = '  Not needed after all  ';
  answer = { status: 409, body: { ok: false, error: 'the slice changed meanwhile', code: 'PROJECT_CONFLICT' } };
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['PATCH', '/api/projects/prj_walnut/slices/slc_t1', { state: 'dropped', note: 'Not needed after all', version: 1 }]]);
  assert.equal(formDialog('drop'), null);
  assert.equal(reads(), 1);
  assert.match(toast(), /changed meanwhile/);
  assert.equal(document.activeElement, sliceMenu('slc_t1'));
  answer = null;
});

test('Restore of a dropped slice: planned again, with its version, no dialog; Reopen and Move are offered from the same menu', async () => {
  await load([{ ...BEDS(), slices: [slice('slc_t1', 't1', 'dropped', { version: 6 }), slice('slc_t2', 't2', 'verified')] }, DONE()]);
  await openSliceMenu('slc_t2');
  assert.deepEqual(entries(), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.reopen'), tEn('project.sliceMenu.move')]);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(document.activeElement, sliceMenu('slc_t2'));
  await openSliceMenu('slc_t1');
  assert.deepEqual(entries(), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.move'), tEn('project.sliceMenu.restore')]);
  await choose(tEn('project.sliceMenu.restore'));
  assert.deepEqual(writes(), [['PATCH', '/api/projects/prj_walnut/slices/slc_t1', { state: 'planned', version: 6 }]]);
  assert.match(toast(), /t1 is planned again/);
  assert.equal(reads(), 1);
  assert.equal(document.activeElement, sliceMenu('slc_t1'));
});

const HERE = { relayId: 'instance-bench', conversationId: 'c-soil', at: '2026-12-01T08:00:00.000Z', local: true, title: 'Soil session', relayName: '' };
const FAR = { relayId: 'instance-lab', conversationId: 'c-far-away-0001', at: '2026-12-01T08:00:00.000Z', local: false, title: null, relayName: 'lab-relay' };

test('Release claim… only on a slice in progress that a session holds; the dialog names the holder; Cancel sends nothing and focuses its "…" again', async () => {
  await load([{ ...BEDS(), slices: [slice('slc_t1', 't1', 'in_progress', { claimed: HERE, version: 3 }), slice('slc_t3', 't3', 'in_progress'), slice('slc_t4', 't4', 'ready', { claimed: FAR })] }]);
  await openSliceMenu('slc_t3');
  assert.deepEqual(entries(), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.verify'), tEn('project.sliceMenu.drop')], 'in progress with no holder');
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await openSliceMenu('slc_t4');
  assert.deepEqual(entries(), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.verify'), tEn('project.sliceMenu.drop')], 'not in progress');
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await openSliceMenu('slc_t1');
  assert.deepEqual(entries(), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.verify'), tEn('project.sliceMenu.release'), tEn('project.sliceMenu.drop')]);
  await choose(tEn('project.sliceMenu.release'));
  const dialog = formDialog('release');
  assert.ok(dialog);
  assert.equal(dialog.querySelector('#project-release-title').textContent, 'Release the claim on t1');
  assert.match(dialog.querySelector('.project-reopen-lead').textContent, /^Held by Soil session\. It goes back to ready/);
  dialog.querySelector('.project-reopen-cancel').click();
  await wait(10);
  assert.equal(formDialog('release'), null);
  assert.deepEqual(requests, []);
  assert.equal(document.activeElement, sliceMenu('slc_t1'));
});

test('Release claim sends ready with "claim released by the owner: <reason>" and the version shown, says so, reloads and focuses its "…"', async () => {
  await load([{ ...BEDS(), slices: [slice('slc_t1', 't1', 'in_progress', { claimed: HERE, version: 3 })] }]);
  await openSliceMenu('slc_t1');
  await choose(tEn('project.sliceMenu.release'));
  const dialog = formDialog('release');
  field(dialog, 'note').value = '  the session went quiet  ';
  answer = { body: { ok: true, sliceId: 'slc_t1', state: 'ready', version: 4 } };
  milestones = [{ ...BEDS(), slices: [slice('slc_t1', 't1', 'ready', { version: 4 })] }];
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['PATCH', '/api/projects/prj_walnut/slices/slc_t1', { state: 'ready', note: 'claim released by the owner: the session went quiet', version: 3 }]]);
  assert.equal(formDialog('release'), null);
  assert.equal(reads(), 1);
  assert.match(toast(), /t1 is ready again; its claim is released/);
  assert.equal(host.querySelector('[data-slice-id="slc_t1"] .project-slice-chip').textContent, tEn('project.state.ready'));
  assert.equal(document.activeElement, sliceMenu('slc_t1'));
  answer = null;
});

test('Release claim without a reason sends the bare note; a claim that changed since the page was drawn (409) closes the dialog, says so and reloads', async () => {
  await load([{ ...BEDS(), slices: [slice('slc_t4', 't4', 'in_progress', { claimed: FAR, version: 8 })] }]);
  await openSliceMenu('slc_t4');
  await choose(tEn('project.sliceMenu.release'));
  const dialog = formDialog('release');
  assert.match(dialog.querySelector('.project-reopen-lead').textContent, /^Held by lab-relay · c-far-aw\./);
  answer = { status: 409, body: { ok: false, error: 'the slice changed meanwhile', code: 'PROJECT_CONFLICT' } };
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['PATCH', '/api/projects/prj_walnut/slices/slc_t4', { state: 'ready', note: 'claim released by the owner', version: 8 }]]);
  assert.equal(formDialog('release'), null);
  assert.equal(reads(), 1);
  assert.match(toast(), /changed meanwhile/);
  assert.equal(document.activeElement, sliceMenu('slc_t4'));
  answer = null;
});

test('a read-only page offers no Release claim: a claimed slice in progress has no "…"', async () => {
  readOnly = true;
  await load([{ ...BEDS(), slices: [slice('slc_t1', 't1', 'in_progress', { claimed: HERE })] }]);
  assert.ok(host.querySelector('[data-slice-id="slc_t1"]'));
  assert.equal(sliceMenu('slc_t1'), null);
  readOnly = false;
});

test('a click on a "…" while its menu is open closes it: a pointer\'s press and click, or a key\'s click; the next click opens it again', async () => {
  await load([BEDS(), DONE()]);
  const press = (node) => node.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
  const click = (node) => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  // A pointer: the press closes the menu (a press outside it), the click must not open it again.
  await openSliceMenu('slc_t2');
  press(sliceMenu('slc_t2'));
  click(sliceMenu('slc_t2'));
  await wait(0);
  assert.equal(menu(), null, 'the slice menu stays closed');
  assert.equal(sliceMenu('slc_t2').getAttribute('aria-expanded'), 'false');
  press(sliceMenu('slc_t2'));
  click(sliceMenu('slc_t2'));
  await wait(0);
  assert.ok(menu(), 'the next click opens it again');
  // Another "…" pressed while one menu is open opens its own.
  press(menuButton('mil_d'));
  click(menuButton('mil_d'));
  await wait(0);
  assert.deepEqual(entries(), [tEn('project.milestoneMenu.rename'), tEn('project.milestoneMenu.close'), tEn('project.milestoneMenu.park'), tEn('project.milestoneMenu.addSlice')]);
  assert.equal(menuButton('mil_d').getAttribute('aria-expanded'), 'true');
  // A key's click (no press) closes it too, and the next opens it.
  click(menuButton('mil_d'));
  await wait(0);
  assert.equal(menu(), null, 'the milestone menu closed');
  assert.equal(menuButton('mil_d').getAttribute('aria-expanded'), 'false');
  click(menuButton('mil_d'));
  await wait(0);
  assert.ok(menu());
  // A press on the "…" that never clicked, then a key: the key's click opens as usual.
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(0);
  press(sliceMenu('slc_t1'));
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  click(sliceMenu('slc_t1'));
  await wait(0);
  assert.ok(menu(), 'opened');
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.deepEqual(requests, []);
});

test('the page routes no Reopen or Move button of its own: only the slice\'s "…" menu opens them', async () => {
  await load([{ ...BEDS(), slices: [slice('slc_t2', 't2', 'verified')] }, DONE()]);
  for (const action of ['reopen', 'move']) {
    const stray = document.createElement('button');
    Object.assign(stray.dataset, { pageAction: action, sliceId: 'slc_t2', sliceKey: 't2', projectId: 'prj_walnut', version: '1' });
    host.querySelector('.project-page').append(stray);
    stray.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await wait(10);
    assert.equal(document.querySelector('body > dialog.project-reopen-dialog'), null, action);
    stray.remove();
  }
  await openSliceMenu('slc_t2');
  await choose(tEn('project.sliceMenu.reopen'));
  const dialog = document.querySelector('body > dialog.project-reopen-dialog');
  assert.ok(dialog, 'the menu still opens Reopen');
  dialog.querySelector('.project-reopen-cancel').click();
  await wait(10);
  assert.deepEqual(requests, []);
});

test('a slice link has Remove: it asks first (Cancel sends nothing), then deletes it, reloads and puts the focus on the next Remove; a link gone meanwhile closes, says so and reloads', async () => {
  const link = (id, title) => ({ id, sliceId: 'slc_t1', kind: 'url', ref: `https://example.com/${title}`, title });
  links = [link(11, 'a'), link(12, 'b'), { id: 13, sliceId: null, kind: 'url', ref: 'https://example.com/p', title: 'p' }];
  await load([BEDS()]);
  const remove = (id) => host.querySelector(`[data-page-action="remove-link"][data-link-id="${id}"]`);
  assert.equal(remove(13), null, 'a project link has no Remove here');
  assert.equal(remove(11).getAttribute('aria-label'), 'Remove link url: a');
  remove(11).click();
  let dialog = formDialog('link');
  assert.equal(dialog.querySelector('#project-link-title').textContent, 'Remove the link from t1?');
  assert.match(dialog.textContent, /url: a\. The history keeps that it was removed\./);
  dialog.querySelector('.project-reopen-cancel').click();
  await wait(10);
  assert.deepEqual(requests, []);
  assert.equal(document.activeElement, remove(11));
  remove(11).click();
  dialog = formDialog('link');
  links = [link(12, 'b')];
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['DELETE', '/api/projects/prj_walnut/links/11', null]]);
  assert.equal(reads(), 1);
  assert.equal(formDialog('link'), null);
  assert.equal(document.activeElement, remove(12));
  clear();
  remove(12).click();
  answer = { status: 404, body: { ok: false, error: 'There is no such link in this project.', code: 'PROJECT_LINK_NOT_FOUND' } };
  links = [];
  submit(formDialog('link'));
  await wait(30);
  assert.equal(formDialog('link'), null);
  assert.equal(reads(), 1);
  assert.match(toast(), /no such link/);
  assert.equal(document.activeElement, sliceMenu('slc_t1'), "no link left: the slice's …");
  answer = null;
});

test('a read-only page has no link Remove', async () => {
  links = [{ id: 11, sliceId: 'slc_t1', kind: 'url', ref: 'https://example.com/a', title: 'a' }];
  readOnly = true;
  await load([BEDS()]);
  assert.equal(host.querySelector('[data-page-action="remove-link"]'), null);
  assert.ok(host.querySelector('.project-page-link'));
  readOnly = false;
  links = [];
});

test('Dismiss… on a commit-check warning asks why (no note, no request), then posts kind, mode, note and the commit shown; Undo posts the kind and the dismissal\'s commit; both reload', async () => {
  const warning = { kind: 'commit_pending', sliceId: 'slc_t2', sliceKey: 't2', since: '2026-12-01T10:00:00.000Z', text: 'The commit check is still pending.' };
  const beds = BEDS();
  beds.slices[1] = { ...beds.slices[1], state: 'verified', verified: { commit: 'c'.repeat(40) }, warnings: [warning] };
  await load([beds]);
  const dismiss = () => host.querySelector('[data-page-action="warning-dismiss"][data-slice-id="slc_t2"]');
  dismiss().click();
  let dialog = formDialog('warning-dismiss');
  assert.ok(dialog, 'the dialog is open');
  assert.match(dialog.textContent, /The commit check is still pending\./);
  submit(dialog);
  await wait(10);
  assert.deepEqual(writes(), []);
  assert.match(dialog.querySelector('.project-reopen-error').textContent, /Say why/);
  field(dialog, 'note').value = 'its commit is in another repository';
  dialog.querySelector('input[name="mode"][value="confirmed"]').checked = true;
  const dismissed = BEDS();
  dismissed.slices[1] = { ...dismissed.slices[1], dismissedWarnings: [{ kind: 'commit_pending', commit: 'c'.repeat(40), mode: 'confirmed', note: 'its commit is in another repository' }] };
  milestones = [dismissed];
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/slices/slc_t2/warnings/dismiss', { kind: 'commit_pending', mode: 'confirmed', note: 'its commit is in another repository', commit: 'c'.repeat(40) }]]);
  assert.equal(reads(), 1);
  assert.equal(formDialog('warning-dismiss'), null);
  const undo = host.querySelector('[data-page-action="warning-undismiss"][data-slice-id="slc_t2"]');
  assert.equal(document.activeElement, undo, 'focus on its Undo');
  clear();
  milestones = [beds];
  undo.click();
  await wait(30);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/slices/slc_t2/warnings/undismiss', { kind: 'commit_pending', commit: 'c'.repeat(40), undo: true }]]);
  assert.equal(reads(), 1);
  assert.ok(dismiss(), 'the warning is back');
});

test('Dismiss… after the slice\'s commit changed: the conflict closes the dialog, is said, and the page reloads', async () => {
  const warning = { kind: 'commit_check', sliceId: 'slc_t2', sliceKey: 't2', since: '2026-12-01T10:00:00.000Z', text: 'The commit check failed.' };
  const beds = BEDS();
  beds.slices[1] = { ...beds.slices[1], state: 'implemented', implemented: { commit: 'd'.repeat(40) }, warnings: [warning] };
  await load([beds]);
  host.querySelector('[data-page-action="warning-dismiss"][data-slice-id="slc_t2"]').click();
  const dialog = formDialog('warning-dismiss');
  field(dialog, 'note').value = 'checked by hand';
  answer = { status: 409, body: { ok: false, error: 'the slice\'s commit changed since the page was drawn; read it again', code: 'PROJECT_CONFLICT' } };
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/slices/slc_t2/warnings/dismiss', { kind: 'commit_check', mode: 'dismissed', note: 'checked by hand', commit: 'd'.repeat(40) }]]);
  assert.equal(formDialog('warning-dismiss'), null);
  assert.equal(reads(), 1);
  assert.match(toast(), /commit changed/);
  answer = null;
});

test('Undo after the slice\'s commit changed: the conflict is said and the page reloads', async () => {
  const beds = BEDS();
  beds.slices[1] = { ...beds.slices[1], state: 'implemented', implemented: { commit: 'e'.repeat(40) }, dismissedWarnings: [{ kind: 'commit_check', commit: 'e'.repeat(40), mode: 'dismissed', note: 'checked by hand' }] };
  await load([beds]);
  answer = { status: 409, body: { ok: false, error: 'the slice\'s commit changed since the page was drawn; read it again', code: 'PROJECT_CONFLICT' } };
  host.querySelector('[data-page-action="warning-undismiss"][data-slice-id="slc_t2"]').click();
  await wait(30);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/slices/slc_t2/warnings/undismiss', { kind: 'commit_check', commit: 'e'.repeat(40), undo: true }]]);
  assert.equal(reads(), 1);
  assert.match(toast(), /commit changed/);
  answer = null;
});

test('Mark verified…: the note and the commit go with the version; a failed commit check asks once, and "Verify anyway" sends force for that commit only', async () => {
  const commit = 'a'.repeat(40);
  await load([{ ...BEDS(), slices: [slice('slc_t1', 't1', 'implemented', { implemented: { commit }, version: 4 })] }]);
  await openSliceMenu('slc_t1');
  await choose(tEn('project.sliceMenu.verify'));
  const dialog = formDialog('verify');
  assert.equal(dialog.querySelector('#project-verify-title').textContent, 'Mark t1 verified');
  assert.equal(field(dialog, 'commit').value, commit);
  field(dialog, 'note').value = '<b>Looked</b> at it';
  answer = { status: 409, body: { ok: false, error: 'the commit check failed', code: 'PROJECT_COMMIT_CHECK_FAILED', details: { check: { result: 'missing', evidence: 'the commit is not in the repository' } } } };
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/slices/slc_t1/verify', { note: '<b>Looked</b> at it', commit, version: 4 }]]);
  assert.equal(formDialog('verify'), dialog, 'the dialog stays');
  assert.equal(dialog.querySelector('.project-reopen-submit').textContent, tEn('project.verifyDialog.anyway'));
  assert.equal(dialog.querySelector('.project-reopen-error').textContent, 'The commit check failed: the commit is not in the repository. Verify anyway, or Cancel.');
  assert.equal(dialog.querySelector('b'), null, 'text only');
  clear();
  answer = { body: { ok: true, state: 'verified', version: 5, overridden: true } };
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/slices/slc_t1/verify', { note: '<b>Looked</b> at it', commit, force: true, version: 4 }]]);
  assert.equal(formDialog('verify'), null);
  answer = null;
});

test('Mark verified…: another commit typed after a failed check is checked again, without force; one in progress asks first', async () => {
  const commit = 'a'.repeat(40);
  await load([{ ...BEDS(), slices: [slice('slc_t1', 't1', 'implemented', { implemented: { commit }, version: 4 }), slice('slc_t3', 't3', 'in_progress', { version: 2 })] }]);
  await openSliceMenu('slc_t1');
  await choose(tEn('project.sliceMenu.verify'));
  const dialog = formDialog('verify');
  answer = { status: 409, body: { ok: false, error: 'failed', code: 'PROJECT_COMMIT_CHECK_FAILED', details: { check: { result: 'not_on_target', evidence: 'not on main' } } } };
  submit(dialog);
  await wait(30);
  clear();
  field(dialog, 'commit').value = 'b'.repeat(40);
  field(dialog, 'commit').dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(dialog.querySelector('.project-reopen-submit').textContent, tEn('project.verifyDialog.submit'));
  submit(dialog);
  await wait(30);
  assert.deepEqual(writes(), [['POST', '/api/projects/prj_walnut/slices/slc_t1/verify', { note: '', commit: 'b'.repeat(40), version: 4 }]]);
  dialog.querySelector('.project-reopen-cancel').click();
  await wait(10);
  answer = null;
  clear();
  const asked = [];
  const confirm = window.confirm;
  window.confirm = (text) => { asked.push(text); return false; };
  try {
    await openSliceMenu('slc_t3');
    await choose(tEn('project.sliceMenu.verify'));
    assert.deepEqual(asked, ['No implementer handed in t3. Mark it verified by hand?']);
    assert.equal(formDialog('verify'), null, 'Cancel opens nothing');
  } finally {
    window.confirm = confirm;
  }
  assert.deepEqual(writes(), []);
});

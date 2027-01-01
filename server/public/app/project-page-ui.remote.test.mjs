import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// A paired relay's project page, read through this relay (GET
// /api/projects/remote/:relayId/:projectId) and changed through its owner
// ops (POST …/write), against the real index.html with the routes faked.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
window.openConversation = async () => {};
let visibility = 'visible';
Object.defineProperty(document, 'visibilityState', { get: () => visibility, configurable: true });

const HOME = 'inst-home';
const HOME_URL = 'https://relay-b.example.com/';
// The home's clock runs two hours ahead of the browser's: ages go by the home's.
const HOME_NOW = Date.now() + 2 * 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const ALL_BUT = (...left) => ['slice.check_again', 'slice.reopen', 'slice.move', 'slice.change', 'slice.add', 'slices.order', 'milestones.order', 'milestone.add', 'milestone.change', 'milestone.reopen', 'milestone.park', 'milestone.unpark', 'link.remove', 'verification.answer', 'rule_proposal.answer'].filter((op) => !left.includes(op));
let allowedOps = ALL_BUT('slice.move', 'milestone.add');
// The home's release groups, for the tests that draw some.
let releaseGroups = [];
const releaseGroup = (id, key, version) => ({
  id, key, title: '', goal: '', state: 'open', position: 0, version, milestones: [], slices: [], keptOut: [], effective: [],
  progress: null, merged: { merged: 0, pending: 0, dropped: 0, total: 0 }, open: [], release: null, notesDraft: '',
});

function pageBody() {
  return {
    ok: true,
    relay: { id: HOME },
    homeRelayId: HOME,
    project: { id: 'prj_pond', key: 'pond', name: 'Pond', state: 'active', pausedUntil: null, archived: false, version: 2 },
    readOnly: false,
    readOnlyReason: null,
    progress: { verified: 0, total: 1, dropped: 0, pendingChecks: 0, label: '0 of 1 verified' },
    currentMilestoneId: 'mil_1',
    milestones: [
      { id: 'mil_1', key: 'm1', title: 'Banks', state: 'open', version: 5, progress: { verified: 0, total: 1, dropped: 0, label: '0 of 1 verified' }, slices: [
        { id: 'slc_s1', key: 's1', title: 'Dig', state: 'verified', version: 3, commitCheck: 'pending', claimed: null, awaitingOwner: false, verified: { commit: 'abc1234', note: '', check: { result: 'pending' } } },
      ] },
      { id: 'mil_2', key: 'm2', title: 'Reeds', state: 'open', version: 1, progress: { verified: 0, total: 0, dropped: 0, label: 'no slices' }, slices: [] },
    ],
    ...(releaseGroups.length ? { releaseGroups } : {}),
    links: [],
    groups: [],
    verifications: [{ id: 'ver_1', status: 'pending', projectId: 'prj_pond', projectKey: 'pond', sliceId: 'slc_s1', sliceKey: 's1', sliceTitle: 'Dig', version: 3, evidence: { note: 'done' }, session: { id: 'c-reed', title: 'Reed' }, createdAt: iso(HOME_NOW - 60_000) }],
    activity: [
      { id: 'self', self: true, reachable: true, sessions: [], cards: [] },
      { relayId: HOME, name: 'relay B', self: false, home: true, reachable: true, sessions: [{ id: 'c-reed', title: 'Reed', sliceKey: 's1', working: true, lastActivityAt: iso(HOME_NOW - 5 * 60_000) }], cards: [] },
      { relayId: 'inst-c', name: 'relay C', reachable: true, seenAt: iso(HOME_NOW - 60_000), counts: { sessionsRunning: 2, sessionsTotal: 3, cardsOpen: 1 } },
    ],
    history: { entries: [{ seq: 7, at: iso(HOME_NOW - 3 * 3_600_000), action: 'slice.state', who: 'owner', sliceId: 'slc_s1', before: { state: 'implemented' }, after: { state: 'verified' } }], before: null, more: false },
    home: { name: 'relay B', self: false, relayId: HOME, url: HOME_URL },
    now: iso(HOME_NOW),
    remoteAllowed: { ops: allowedOps },
    moveStuck: null,
  };
}

const requests = [];
// Answers queued per route: { status, body }; none queued answers as usual.
const queued = { page: [], write: [] };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const offlineBody = (extra = {}) => ({ ok: false, error: 'the home relay is offline', code: 'PROJECT_HOME_OFFLINE', details: { homeRelayId: HOME, relayName: 'relay B', url: HOME_URL, lastSeenAt: iso(Date.now() - 4 * 60_000), ...extra } });
globalThis.fetch = async (rawUrl, options = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  requests.push({ method: options.method || 'GET', path: url.pathname, search: url.search, body: options.body ? JSON.parse(options.body) : null });
  if (url.pathname === `/api/projects/remote/${HOME}/prj_pond/write`) {
    const next = queued.write.shift();
    return next ? json(next.status, next.body) : json(200, { ok: true, result: 'ok', homeRelayId: HOME });
  }
  if (url.pathname === `/api/projects/remote/${HOME}/prj_pond`) {
    const next = queued.page.shift();
    if (next?.unreachable) throw new TypeError('Failed to fetch');
    return next ? json(next.status, next.body) : json(200, pageBody());
  }
  if (url.pathname === '/api/projects/prj_pond') return json(200, { ...pageBody(), relay: { id: 'instance-bench' }, homeRelayId: undefined, home: { self: true }, remoteAllowed: undefined, now: undefined });
  return json(200, { ok: true });
};

const ui = await import('./project-page-ui.js');
const host = document.getElementById('messages');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const repaint = () => ui.renderProjectPageInto(host);
const clear = () => { requests.length = 0; };
const pageReads = () => requests.filter((request) => request.method === 'GET').map((request) => request.path + request.search);
const writes = () => requests.filter((request) => request.method === 'POST').map((request) => [request.path, request.body]);
const toast = () => document.getElementById('relay-toast')?.textContent || '';
ui.bindProjectPageHost(host, { back: () => {} });
const click = (selector) => host.querySelector(selector).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
function menuLabels(selector) {
  host.querySelector(selector).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const menu = document.querySelector('body > .context-menu');
  const labels = menu ? [...menu.querySelectorAll('button')].map((node) => node.textContent) : [];
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  return labels;
}
const pageNode = () => host.querySelector(':scope > .project-page');

// The poll's 30 s, ticked by hand.
mock.timers.enable({ apis: ['setInterval'] });

async function openPond() {
  ui.closeProjectPage();
  allowedOps = ALL_BUT('slice.move', 'milestone.add');
  clear();
  await ui.openProjectPage('prj_pond', { repaint, relayId: HOME, relayName: 'relay B' });
  await wait(10);
}

test('each change route maps to its owner op and params; a route with none maps to null', () => {
  assert.deepEqual(ui.remoteOpOf('POST', '/slices/slc_s1/check-again'), { op: 'slice.check_again', params: { sliceId: 'slc_s1' } });
  assert.deepEqual(ui.remoteOpOf('PATCH', '/slices/slc%2Fx'), { op: 'slice.change', params: { sliceId: 'slc/x' } });
  assert.deepEqual(ui.remoteOpOf('POST', '/slices'), { op: 'slice.add', params: {} });
  assert.deepEqual(ui.remoteOpOf('POST', '/milestones/mil_1/park'), { op: 'milestone.park', params: { milestoneId: 'mil_1' } });
  assert.deepEqual(ui.remoteOpOf('POST', '/milestones/mil_1/slices/order'), { op: 'slices.order', params: { milestoneId: 'mil_1' } });
  assert.deepEqual(ui.remoteOpOf('POST', '/milestones/order'), { op: 'milestones.order', params: {} });
  assert.deepEqual(ui.remoteOpOf('DELETE', '/links/12'), { op: 'link.remove', params: { linkId: 12 } });
  assert.deepEqual(ui.remoteOpOf('POST', '/verifications/ver_1/answer'), { op: 'verification.answer', params: { verificationId: 'ver_1' } });
  assert.equal(ui.remoteOpOf('GET', '/slices/slc_s1'), null);
  assert.equal(ui.remoteOpOf('POST', '/settings'), null);
});

test('a paired relay\'s page reads through this relay, names its home, and links there for what is done there', async () => {
  await openPond();
  assert.deepEqual(pageReads(), [`/api/projects/remote/${HOME}/prj_pond`]);
  assert.equal(ui.openProjectPageRelayId(), HOME);
  assert.equal(pageNode().dataset.projectId, 'prj_pond');
  assert.equal(host.querySelector('.project-page-settings'), null, 'no settings here');
  const link = host.querySelector('a.project-page-home-link');
  assert.equal(link.textContent, 'Do this on relay B');
  assert.equal(link.getAttribute('href'), `${HOME_URL}?project=prj_pond`);
  assert.equal(link.target, '_blank');
});

test('controls its home does not allow are hidden; the milestone\'s Close says to do it there', async () => {
  await openPond();
  assert.equal(host.querySelector('[data-page-action="add-milestone"]'), null, 'milestone.add not allowed');
  assert.deepEqual(menuLabels('[data-slice-id="slc_s1"] [data-page-action="slice-menu"]'), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.reopen')], 'no Move');
  assert.deepEqual(menuLabels('[data-page-action="milestone-menu"][data-milestone-id="mil_2"]'), [tEn('project.milestoneMenu.rename'), 'Close: do this on relay B', tEn('project.milestoneMenu.park'), tEn('project.milestoneMenu.addSlice')]);
  allowedOps = ALL_BUT('slice.change', 'slice.reopen', 'slice.move', 'verification.answer', 'slice.check_again');
  clear();
  click('[data-page-action="refresh"]');
  await wait(10);
  assert.equal(host.querySelector('[data-slice-id="slc_s1"] [data-page-action="slice-menu"]'), null, 'no slice op: no ⋮');
  assert.equal(host.querySelector('[data-inbox-action="verify"]'), null, 'no answer here');
  assert.equal(host.querySelector('[data-page-action="check-again"]'), null);
});

test('ages go by the home\'s clock; a third relay shows its count line only', async () => {
  await openPond();
  const text = pageNode().textContent;
  assert.match(text, /last activity 5 min ago/);
  assert.match(text, /relay C: 2 running, 1 card open/);
});

test('a change goes as its owner op to …/write, and the page is read again', async () => {
  await openPond();
  clear();
  host.querySelector('.inbox-answer-text').value = 'looks right';
  click('[data-inbox-action="verify"]');
  await wait(20);
  assert.deepEqual(writes(), [[`/api/projects/remote/${HOME}/prj_pond/write`, { op: 'verification.answer', params: { verificationId: 'ver_1' }, body: { decision: 'verify', note: 'looks right', version: 3 } }]]);
  assert.ok(requests.every((request) => request.path.startsWith(`/api/projects/remote/${HOME}/`)), 'nothing goes to this relay\'s own routes');
});

test('Add milestone, when its home allows it: in the pinned bar, through …/write (its home places it)', async () => {
  await openPond();
  allowedOps = ALL_BUT('slice.move');
  click('[data-page-action="refresh"]');
  await wait(10);
  clear();
  click('.project-page-toolbar [data-page-action="add-milestone"]');
  const dialog = document.querySelector('body > dialog.project-milestone-dialog');
  dialog.querySelector('[name="title"]').value = 'Lilies';
  dialog.querySelector('[name="key"]').value = 'm0';
  queued.write.push({ status: 200, body: { ok: true, milestoneId: 'mil_0', state: 'open', version: 1, projectVersion: 3, homeRelayId: HOME } });
  dialog.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await wait(30);
  assert.deepEqual(writes(), [[`/api/projects/remote/${HOME}/prj_pond/write`, { op: 'milestone.add', params: {}, body: { key: 'm0', title: 'Lilies', goal: '', version: 2 } }]]);
});

test('a write whose outcome is unknown says so and reads the page at once; the page greys only when that read fails too', async () => {
  await openPond();
  clear();
  queued.write.push({ status: 503, body: offlineBody({ outcome: 'unknown', writeId: 'w-1' }) });
  click('[data-page-action="check-again"]');
  await wait(20);
  assert.match(toast(), /The change may have reached relay B; reading the page again\./);
  assert.deepEqual(pageReads(), [`/api/projects/remote/${HOME}/prj_pond`]);
  assert.equal(pageNode().classList.contains('is-offline'), false, 'the read went through: not grey');
  clear();
  queued.write.push({ status: 503, body: offlineBody({ outcome: 'unknown', writeId: 'w-2' }) });
  queued.page.push({ status: 503, body: offlineBody() });
  click('[data-page-action="check-again"]');
  await wait(20);
  assert.equal(pageNode().classList.contains('is-offline'), true);
});

test('its home offline: the page stays as it was, greyed, read-only, with when it was seen and shown; back online it reads again', async () => {
  await openPond();
  queued.page.push({ status: 503, body: offlineBody() });
  click('[data-page-action="refresh"]');
  await wait(10);
  const node = pageNode();
  assert.ok(node.classList.contains('is-offline'));
  assert.match(node.querySelector('.project-page-read-only').textContent, /^Home relay relay B offline, last seen 4 min ago; shown as of \d/);
  assert.equal(node.querySelector('[data-page-action="check-again"]'), null);
  assert.equal(node.querySelector('[data-page-action="slice-menu"]'), null);
  assert.equal(node.querySelector('[data-page-action="milestone-menu"]'), null);
  assert.equal(node.querySelector('[data-inbox-action="verify"]'), null);
  clear();
  window.dispatchEvent(new window.Event('online'));
  await wait(10);
  assert.deepEqual(pageReads(), [`/api/projects/remote/${HOME}/prj_pond`]);
  assert.equal(pageNode().classList.contains('is-offline'), false);
});

test('a fresh open while its home is offline: the error and "Open there" only', async () => {
  ui.closeProjectPage();
  queued.page.push({ status: 503, body: offlineBody() });
  await ui.openProjectPage('prj_pond', { repaint, relayId: HOME, relayName: 'relay B' });
  await wait(10);
  assert.equal(pageNode().querySelector('.project-page-name'), null);
  assert.equal(pageNode().querySelector('a.project-page-open-there')?.getAttribute('href'), `${HOME_URL}?project=prj_pond`);
});

test('a home too old or one that refuses this relay: a change reads the page again, which closes to its error with "Open there"', async () => {
  await openPond();
  queued.write.push({ status: 403, body: { ok: false, error: 'relay B refuses this relay; add it again from its link', code: 'PROJECT_HOME_NOT_PAIRED', details: { homeRelayId: HOME, relayName: 'relay B', url: HOME_URL } } });
  queued.page.push({ status: 403, body: { ok: false, error: 'relay B refuses this relay; add it again from its link', code: 'PROJECT_HOME_NOT_PAIRED', details: { homeRelayId: HOME, relayName: 'relay B', url: HOME_URL } } });
  click('[data-page-action="check-again"]');
  await wait(20);
  assert.match(pageNode().querySelector('.projects-message').textContent, /add it again from its link/);
  assert.equal(pageNode().querySelector('a.project-page-open-there')?.getAttribute('href'), `${HOME_URL}?project=prj_pond`);
});

test('a conflict reads the page again, as on its home', async () => {
  await openPond();
  clear();
  queued.write.push({ status: 409, body: { ok: false, error: 'the slice changed meanwhile', code: 'PROJECT_CONFLICT' } });
  click('[data-inbox-action="verify"]');
  await wait(20);
  assert.equal(writes().length, 1);
  assert.deepEqual(pageReads(), [`/api/projects/remote/${HOME}/prj_pond`]);
});

test('a project that moved here opens this relay\'s own page', async () => {
  ui.closeProjectPage();
  clear();
  queued.page.push({ status: 409, body: { ok: false, error: 'the project moved', code: 'PROJECT_MOVED', details: { here: true } } });
  await ui.openProjectPage('prj_pond', { repaint, relayId: HOME });
  await wait(10);
  assert.deepEqual(pageReads(), [`/api/projects/remote/${HOME}/prj_pond`, '/api/projects/prj_pond']);
  assert.equal(ui.openProjectPageRelayId(), '');
  assert.equal(pageNode().querySelector('.project-page-name')?.textContent, 'Pond');
});

// No home lists a release op for a paired relay today; the page holds even if one did.
test('release groups stay the home\'s, also when it lists their op: the ⋮ opens no menu (no Move up, no Move down) and a head dropped moves nothing', async () => {
  const frames = [window.requestAnimationFrame, window.cancelAnimationFrame];
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  releaseGroups = [releaseGroup('rel_a', '1.4.0', 3), releaseGroup('rel_b', '1.5.0', 1), releaseGroup('rel_c', '1.6.0', 7)];
  try {
    await openPond();
    allowedOps = [...ALL_BUT(), 'release.change'];
    click('[data-page-action="refresh"]');
    await wait(10);
    const shown = () => [...host.querySelectorAll('ul.project-release-list > li.project-release[data-release-id]')].map((row) => row.dataset.releaseId);
    assert.deepEqual(shown(), ['rel_a', 'rel_b', 'rel_c']);
    assert.ok(host.querySelector('[data-page-action="release-menu"][data-release-id="rel_b"]'), 'the ⋮ is drawn for the op');
    assert.deepEqual(menuLabels('[data-page-action="release-menu"][data-release-id="rel_b"]'), [], 'no menu, so no Move up or Move down');
    // The rows get boxes (JSDOM lays nothing out): one group every 60 px from 100.
    const box = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });
    host.getBoundingClientRect = () => box(0, 0, 600, 4000);
    const rows = [...host.querySelectorAll('ul.project-release-list > li.project-release[data-release-id]')];
    rows.forEach((row, index) => { row.getBoundingClientRect = () => box(0, 100 + index * 60, 600, 50); });
    rows[0].parentElement.getBoundingClientRect = () => box(0, 100, 600, rows.length * 60);
    const pointer = (target, type, x, y) => target.dispatchEvent(new window.PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y,
    }));
    // The last group held over the top half of the first.
    const head = host.querySelector('li.project-release[data-release-id="rel_c"] summary.project-release-head');
    assert.equal(head.dataset.releaseDrag, 'on', 'the head drags for the op');
    const said = toast();
    clear();
    pointer(head, 'pointerdown', 40, 230);
    pointer(head, 'pointermove', 40, 240);
    pointer(document, 'pointermove', 40, 105);
    assert.ok(rows[0].classList.contains('project-drop-before'), 'the drop is a real one');
    pointer(document, 'pointerup', 40, 105);
    assert.deepEqual(shown(), ['rel_a', 'rel_b', 'rel_c'], 'not shown moved');
    await wait(30);
    assert.deepEqual(requests, [], 'nothing sent, nothing read');
    assert.equal(toast(), said, 'nothing said');
    assert.deepEqual(shown(), ['rel_a', 'rel_b', 'rel_c']);
  } finally {
    releaseGroups = [];
    [window.requestAnimationFrame, window.cancelAnimationFrame] = frames;
    delete host.getBoundingClientRect;
  }
});

test('📈 on a paired relay\'s page reads its usage through this relay (?usage=1) only when it opens; a refusal, or no answer, says so in the modal', async () => {
  await openPond();
  assert.deepEqual(pageReads(), [`/api/projects/remote/${HOME}/prj_pond`], 'the page read asks for no usage');
  const turns = { turns: 2, inputTokens: 1500, outputTokens: 20, cacheTokens: 0, costUsd: null, estimateUsd: null, noCostTurns: 0, costIncomplete: false };
  queued.page.push({ status: 200, body: { ...pageBody(), usage: { measure: 'tokens', since: '2026-11-18', currentWeek: '2026-11-30', totals: turns, milestones: [{ milestoneId: 'mil_1', key: 'm1', ...turns }], slices: [], weeks: [] } } });
  const open = async () => {
    clear();
    click('[data-page-action="usage"]');
    await wait(10);
    return document.querySelector('body > dialog.project-usage-dialog');
  };
  const close = (dialog) => dialog.querySelector('.project-usage-close').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  let dialog = await open();
  assert.deepEqual(pageReads(), [`/api/projects/remote/${HOME}/prj_pond?usage=1`]);
  assert.equal(dialog.querySelector('#project-usage-title').textContent, 'Usage: Pond');
  assert.deepEqual([...dialog.querySelectorAll('[data-usage-tab]')].map((tab) => tab.textContent).slice(0, 2), [tEn('projects.usage.inAll'), tEn('projects.usage.byMilestone')]);
  assert.match(dialog.querySelector('.project-usage-totals').textContent, /^In all: 2 turns/);
  close(dialog);
  assert.equal(document.querySelector('body > dialog.project-usage-dialog'), null);

  queued.page.push({ status: 502, body: offlineBody() });
  dialog = await open();
  assert.deepEqual(pageReads(), [`/api/projects/remote/${HOME}/prj_pond?usage=1`]);
  assert.equal(dialog.querySelector('[data-usage-tab]'), null);
  assert.equal(dialog.querySelector('.project-usage-message').textContent, 'the home relay is offline');
  close(dialog);

  queued.page.push({ unreachable: true });
  dialog = await open();
  assert.equal(dialog.querySelector('.project-usage-message').textContent, tEn('project.notice.usageFailed'));
  close(dialog);
  assert.equal(pageNode().dataset.projectId, 'prj_pond', 'the page stays');
});

test('every 30 s while visible the page reads again; hidden, or closed, it does not', async () => {
  await openPond();
  clear();
  mock.timers.tick(30_000);
  await wait(10);
  assert.deepEqual(pageReads(), [`/api/projects/remote/${HOME}/prj_pond`]);
  clear();
  visibility = 'hidden';
  mock.timers.tick(30_000);
  await wait(10);
  visibility = 'visible';
  assert.deepEqual(pageReads(), []);
  ui.closeProjectPage();
  mock.timers.tick(30_000);
  await wait(10);
  assert.deepEqual(pageReads(), []);
});

test('the page funnel\'s Releases on a paired relay\'s page: the same section and choice, kept under its home\'s id', async () => {
  window.localStorage.clear();
  releaseGroups = [releaseGroup('rel_a', '1.4.0', 3), { ...releaseGroup('rel_s', '1.3.0', 2), state: 'released', release: { releaseVersion: '1.3.0', commit: 'a'.repeat(40), tag: '', notes: '' } }];
  try {
    await openPond();
    const shown = () => [...host.querySelectorAll('ul.project-release-list > li.project-release[data-release-id]')].map((row) => row.dataset.releaseId);
    const funnel = () => host.querySelector(':scope > .project-page .project-page-toolbar [data-page-action="page-filter"]');
    assert.deepEqual(shown(), ['rel_a', 'rel_s']);
    funnel().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    const set = host.querySelector(':scope > .project-filter-popover fieldset[data-filter-name="project-page-release-mode"]');
    assert.equal(set.querySelector('legend').textContent, tEn('project.filter.releasesLegend'));
    assert.deepEqual([...set.querySelectorAll('.project-filter-option-count')].map((node) => node.textContent), ['2', '1', '1']);
    const open = set.querySelector('input[value="open"]');
    open.checked = true;
    open.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.deepEqual(shown(), ['rel_a']);
    assert.equal(funnel().classList.contains('is-filtered'), true);
    assert.equal(funnel().querySelector('.project-funnel-count').textContent, '1');
    assert.equal(JSON.parse(window.localStorage.getItem(`oar.projectPage.hideFinished.${HOME}.prj_pond`)).releases, 'open');
    assert.deepEqual(writes(), [], 'view only: nothing goes to its home');
    await openPond();
    assert.deepEqual(shown(), ['rel_a'], 'a fresh page keeps it');
    ui.closeProjectPage();
  } finally {
    releaseGroups = [];
    window.localStorage.clear();
  }
});

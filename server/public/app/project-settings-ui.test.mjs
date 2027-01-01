import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

// The project settings dialog (behind the page's ⚙) against the real index.html,
// with the project routes faked: what each button sends, and what the page does
// with the answer.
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
const confirms = [];
let confirmAnswer = true;
window.confirm = (text) => { confirms.push(text); return confirmAnswer; };

const SELF = 'instance-bench';
let project = null;
let pending = 0;
let proposal = null;
function resetProject() {
  project = { id: 'prj_walnut', key: 'walnut', name: 'Walnut', goal: 'Beds', state: 'active', version: 4, pausedUntil: null, pauseNote: null, archived: false, moving: false, repo: { url: 'https://git.example.test/walnut.git', branch: 'main' }, staleDays: 14 };
  pending = 0;
  proposal = null;
}
resetProject();
let move = null;
function pageBody() {
  return {
    ok: true,
    relay: { id: SELF },
    project,
    readOnly: project.archived || project.moving,
    readOnlyReason: project.moving ? 'moving' : project.archived ? 'archived' : null,
    progress: { verified: 0, total: 0, dropped: 0, pendingChecks: 0, label: '0 of 0 verified' },
    currentMilestoneId: null,
    milestones: [],
    links: [],
    groups: [],
    verifications: [],
    activity: [{ id: 'self', self: true, reachable: true, sessions: [], cards: [] }],
    history: { entries: [], before: null, more: false },
    moveStuck: null,
    home: { self: true, relayId: SELF },
    move: project.moving ? move : null,
    pendingVerifications: pending,
    repoProposal: proposal,
  };
}

const requests = [];
// path suffix → [status, body] for the next answer.
const answers = new Map();
globalThis.fetch = async (rawUrl, options = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(options.body) : null;
  requests.push({ method, path: url.pathname, body });
  const key = `${method} ${url.pathname}`;
  if (answers.has(key)) {
    const [status, answer] = answers.get(key);
    answers.delete(key);
    return new Response(JSON.stringify(answer), { status, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify(method === 'GET' && /^\/api\/projects\/[^/]+$/.test(url.pathname) ? pageBody() : { ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./project-page-ui.js');
const { RULES_KEPT_TEXT } = await import('./project-settings-view.mjs');
const host = document.getElementById('messages');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = () => wait(60);
const repaint = () => ui.renderProjectPageInto(host);
ui.bindProjectPageHost(host, { back: () => {} });
const click = (selector) => host.querySelector(selector).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const dialogOf = () => host.querySelector('.project-settings-dialog');
const fold = () => host.querySelector('.project-settings-dialog .project-settings');
const gear = () => host.querySelector('.project-page [data-page-action="settings"]');
const openGear = () => click('.project-page [data-page-action="settings"]');
const notice = () => document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '';
const writes = () => requests.filter((request) => request.method !== 'GET');
const typeInto = (name, value) => { fold().querySelector(`[name="${name}"]`).value = value; };

async function openFresh() {
  resetProject();
  move = null;
  ui.closeProjectPage();
  await ui.openProjectPage('prj_walnut', { repaint });
  await settle();
  openGear();
  requests.length = 0;
  confirms.length = 0;
  confirmAnswer = true;
}

test('the ⚙ in the page\'s toolbar opens the settings in a dialog beside the page, with the project\'s values; no fold on the page', async () => {
  await openFresh();
  ui.closeProjectPage();
  await ui.openProjectPage('prj_walnut', { repaint });
  await settle();
  assert.equal(host.querySelector('.project-page .project-settings'), null, 'no settings inline');
  assert.equal(dialogOf(), null, 'closed until the gear is pressed');
  assert.ok(gear().closest('.project-page-toolbar'));
  assert.equal(gear().getAttribute('aria-label'), tEn('project.toolbar.settings'));
  assert.equal(gear().getAttribute('aria-haspopup'), 'dialog');
  assert.deepEqual([...host.querySelectorAll('.project-page-toolbar [data-page-action]')].map((node) => node.dataset.pageAction).slice(-4), ['page-filter', 'settings', 'usage', 'refresh']);
  openGear();
  assert.equal(dialogOf().parentElement, host, 'a sibling of the page');
  assert.ok(dialogOf().hasAttribute('open'));
  assert.equal(dialogOf().querySelector('h2').textContent, tEn('projects.settings.title'));
  const node = fold();
  assert.ok(node);
  assert.equal(node.dataset.mode, 'edit');
  assert.equal(node.querySelector('[name="name"]').value, 'Walnut');
  assert.ok(document.getElementById('project-settings-style'));
});

test('Save sends only what changed, with the version shown, and keeps typed values over a repaint', async () => {
  await openFresh();
  typeInto('name', 'Walnut two');
  repaint();
  assert.ok(dialogOf()?.hasAttribute('open'), 'the dialog stays open over a repaint');
  assert.equal(fold().querySelector('[name="name"]').value, 'Walnut two');
  answers.set('PATCH /api/projects/prj_walnut', [200, { ok: true, projectId: 'prj_walnut', state: 'active', version: 5 }]);
  click('[data-page-action="settings-save"]');
  await settle();
  assert.deepEqual(writes(), [{ method: 'PATCH', path: '/api/projects/prj_walnut', body: { name: 'Walnut two', version: 4 } }]);
  assert.match(notice(), new RegExp(escapeRe(tEn('projects.settings.saved'))));
});

test('Save with nothing changed sends nothing', async () => {
  await openFresh();
  click('[data-page-action="settings-save"]');
  await settle();
  assert.deepEqual(writes(), []);
  assert.match(notice(), /Nothing changed/);
});

test('a project changed meanwhile: the page shows the new values and says so', async () => {
  await openFresh();
  typeInto('name', 'Mine');
  project = { ...project, name: 'Theirs', version: 5 };
  answers.set('PATCH /api/projects/prj_walnut', [409, { ok: false, error: 'The project changed.', code: 'PROJECT_CONFLICT' }]);
  click('[data-page-action="settings-save"]');
  await settle();
  assert.match(notice(), /changed meanwhile: it shows the new values now/);
  assert.equal(fold().dataset.version, '5');
  assert.equal(fold().querySelector('[name="name"]').value, 'Theirs');
});

test('the standing rules: Save sends them with the version shown; the counter follows the typing', async () => {
  await openFresh();
  const box = fold().querySelector('textarea[name="rules"]');
  box.value = 'Run the tests first.';
  box.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(fold().querySelector('.project-settings-count').textContent, '20 / 4,000 characters');
  repaint();
  assert.equal(fold().querySelector('textarea[name="rules"]').value, 'Run the tests first.');
  assert.equal(fold().querySelector('.project-settings-count').textContent, '20 / 4,000 characters', 'a repaint counts what it kept');
  answers.set('PATCH /api/projects/prj_walnut', [200, { ok: true, projectId: 'prj_walnut', state: 'active', version: 5 }]);
  project = { ...project, rules: 'Run the tests first.', version: 5 };
  click('[data-page-action="settings-save"]');
  await settle();
  assert.deepEqual(writes(), [{ method: 'PATCH', path: '/api/projects/prj_walnut', body: { rules: 'Run the tests first.', version: 4 } }]);
  assert.equal(fold().dataset.version, '5');
  assert.equal(fold().querySelector('.project-settings-rules-kept'), null, 'saved rules are not kept as typed');
});

test('rules typed while the project changed stay, with a warning, over every repaint until saved; other typed fields show the new values', async () => {
  await openFresh();
  typeInto('name', 'Mine');
  typeInto('rules', 'My long rules');
  project = { ...project, name: 'Theirs', rules: 'Their rules', version: 5 };
  answers.set('PATCH /api/projects/prj_walnut', [409, { ok: false, error: 'The project changed.', code: 'PROJECT_CONFLICT' }]);
  click('[data-page-action="settings-save"]');
  await settle();
  assert.equal(fold().dataset.version, '5');
  assert.equal(fold().querySelector('[name="name"]').value, 'Theirs');
  assert.equal(fold().querySelector('textarea[name="rules"]').value, 'My long rules');
  assert.equal(fold().querySelector('textarea[name="rules"]').defaultValue, 'Their rules');
  assert.equal(fold().querySelector('.project-settings-rules-kept').textContent, RULES_KEPT_TEXT);
  repaint();
  assert.equal(fold().querySelector('textarea[name="rules"]').value, 'My long rules');
  assert.ok(fold().querySelector('.project-settings-rules-kept'), 'the warning stays over a repaint');
  // Another change while they wait: still kept.
  project = { ...project, goal: 'Paths', version: 6 };
  ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
  await wait(400);
  await settle();
  assert.equal(fold().dataset.version, '6');
  assert.equal(fold().querySelector('textarea[name="rules"]').value, 'My long rules');
  assert.ok(fold().querySelector('.project-settings-rules-kept'));
  requests.length = 0;
  answers.set('PATCH /api/projects/prj_walnut', [200, { ok: true, projectId: 'prj_walnut', state: 'active', version: 7 }]);
  project = { ...project, rules: 'My long rules', version: 7 };
  click('[data-page-action="settings-save"]');
  await settle();
  assert.deepEqual(writes(), [{ method: 'PATCH', path: '/api/projects/prj_walnut', body: { rules: 'My long rules', version: 6 } }]);
  assert.equal(fold().querySelector('.project-settings-rules-kept'), null);
});

test('a new repository with Verify cards waiting asks first; No sends nothing', async () => {
  await openFresh();
  pending = 2;
  await ui.openProjectPage('prj_walnut', { repaint });
  await settle();
  requests.length = 0;
  typeInto('repoBranch', 'release');
  confirmAnswer = false;
  click('[data-page-action="settings-save"]');
  await settle();
  assert.equal(confirms.length, 1);
  assert.match(confirms[0], /2 Verify cards wait on you/);
  assert.deepEqual(writes(), []);
  confirmAnswer = true;
  answers.set('PATCH /api/projects/prj_walnut', [200, { ok: true, projectId: 'prj_walnut', version: 5, verificationsWithdrawn: 2 }]);
  click('[data-page-action="settings-save"]');
  await settle();
  assert.deepEqual(writes()[0].body, { repo: { url: 'https://git.example.test/walnut.git', branch: 'release' }, version: 4 });
  assert.match(notice(), /Saved\. 2 Verify cards were withdrawn\./);
});

test('Archive asks first, then Unarchive brings it back', async () => {
  await openFresh();
  confirmAnswer = false;
  click('[data-page-action="settings-archive"]');
  await settle();
  assert.deepEqual(writes(), []);
  confirmAnswer = true;
  project = { ...project };
  answers.set('PATCH /api/projects/prj_walnut', [200, { ok: true, projectId: 'prj_walnut', version: 5 }]);
  project.archived = true;
  project.version = 5;
  click('[data-page-action="settings-archive"]');
  await settle();
  assert.deepEqual(writes()[0].body, { version: 4, archived: true });
  assert.equal(fold().dataset.mode, 'archived');
  requests.length = 0;
  project = { ...project, archived: false, version: 6 };
  click('[data-page-action="settings-unarchive"]');
  await settle();
  assert.deepEqual(writes()[0].body, { version: 5, archived: false });
  assert.equal(fold().dataset.mode, 'edit');
});

test('the picker asks the relays only when opened; Move asks first and sends the chosen relay', async () => {
  await openFresh();
  assert.equal(requests.filter((request) => request.path.endsWith('/move-targets')).length, 0);
  answers.set('GET /api/projects/prj_walnut/move-targets', [200, { ok: true, targets: [{ relayId: 'relay-elm', name: 'elm', offered: true }, { relayId: 'relay-fig', name: 'fig', offered: false, reason: 'it does not answer' }] }]);
  click('[data-page-action="settings-targets"]');
  await settle();
  assert.deepEqual(requests.map((request) => `${request.method} ${request.path}`), ['GET /api/projects/prj_walnut/move-targets']);
  assert.deepEqual([...fold().querySelectorAll('select[name="toRelayId"] option')].map((node) => node.value), ['relay-elm']);
  assert.match(fold().querySelector('.project-settings-others').textContent, /fig: it does not answer/);

  confirmAnswer = false;
  click('[data-page-action="settings-move"]');
  await settle();
  assert.match(confirms[0], /Move "walnut" to elm\?/);
  assert.equal(writes().length, 0);

  confirmAnswer = true;
  answers.set('POST /api/projects/prj_walnut/move', [200, { ok: true, state: 'moving', unresolved: true, projectId: 'prj_walnut', toRelayId: 'relay-elm' }]);
  project = { ...project, moving: true, version: 5 };
  move = { toRelayId: 'relay-elm', toRelayName: 'elm', since: new Date().toISOString(), stuck: null };
  click('[data-page-action="settings-move"]');
  await settle();
  assert.deepEqual(writes(), [{ method: 'POST', path: '/api/projects/prj_walnut/move', body: { toRelayId: 'relay-elm' } }]);
  assert.match(notice(), /has not answered yet/);
  assert.equal(dialogOf(), null, 'the dialog closes once the project moves');
  assert.equal(document.activeElement, gear(), 'focus back on the gear');
  const status = host.querySelector('.project-page .project-move-status');
  assert.ok(status, 'the move shows on the page, under its head');
  assert.ok(host.querySelector('.project-page-head').nextElementSibling === status || host.querySelector('.project-page-head').compareDocumentPosition(status) & window.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.match(status.textContent, /Moving to elm since /);
  assert.ok(gear().querySelector('.project-page-gear-dot'), 'the gear has a dot while it moves');

  requests.length = 0;
  answers.set('POST /api/projects/prj_walnut/move/resolve', [200, { ok: true, state: 'cancelled', projectId: 'prj_walnut', toRelayId: 'relay-elm', code: 'PROJECT_MOVE_UNRESOLVED' }]);
  project = { ...project, moving: false, version: 6 };
  click('[data-page-action="settings-resolve"]');
  await settle();
  assert.deepEqual(writes(), [{ method: 'POST', path: '/api/projects/prj_walnut/move/resolve', body: {} }]);
  assert.match(notice(), new RegExp(escapeRe(tEn('projects.move.cancelled'))));
  assert.equal(host.querySelector('.project-move-status'), null);
  assert.equal(gear().querySelector('.project-page-gear-dot'), null);
  openGear();
  assert.equal(fold().dataset.mode, 'edit');
});

test('a refused move says why, and the project stays', async () => {
  await openFresh();
  answers.set('GET /api/projects/prj_walnut/move-targets', [200, { ok: true, targets: [{ relayId: 'relay-elm', name: 'elm', offered: true }] }]);
  click('[data-page-action="settings-targets"]');
  await settle();
  answers.set('POST /api/projects/prj_walnut/move', [409, { ok: false, error: 'Refused.', code: 'PROJECT_MOVE_REFUSED', details: { reason: 'not_paired' } }]);
  click('[data-page-action="settings-move"]');
  await settle();
  assert.match(notice(), /Not moved: that relay is not paired with this one now\. The project stays here\./);
  assert.equal(fold().dataset.mode, 'edit');
});

test('Cancel move while the other relay cannot be asked: one withdraw, no question, the reason shows and the project stays moving', async () => {
  await openFresh();
  project = { ...project, moving: true, version: 5 };
  move = { toRelayId: 'relay-elm', toRelayName: 'elm', since: new Date().toISOString(), stuck: { since: new Date().toISOString(), case: 'unpaired' } };
  await ui.openProjectPage('prj_walnut', { repaint });
  await settle();
  assert.match(host.querySelector('.project-move-status').textContent, new RegExp(escapeRe(tEn('projects.move.endsUnpaired'))));
  requests.length = 0;
  const words = 'The other relay is not paired with this one now, so it can\'t be asked. The project stays moving until the relays are paired again and that relay answers.';
  answers.set('POST /api/projects/prj_walnut/move/resolve', [409, { ok: false, error: words, code: 'PROJECT_MOVE_UNRESOLVED', details: { case: 'unpaired' } }]);
  click('[data-page-action="settings-cancel-move"]');
  await settle();
  assert.deepEqual(writes(), [{ method: 'POST', path: '/api/projects/prj_walnut/move/resolve', body: { withdraw: true } }]);
  assert.deepEqual(confirms, []);
  assert.ok(notice().includes(words), notice());
  assert.ok(host.querySelector('.project-move-status'), 'still moving');
});

const PROPOSAL = { proposalId: 'rpo_walnut01', url: 'https://example.com/fork.git', branch: 'release', proposedByText: 'Setup pass', status: 'pending' };
async function openWithProposal() {
  await openFresh();
  proposal = { ...PROPOSAL };
  await ui.openProjectPage('prj_walnut', { repaint });
  await settle();
  openGear();
  requests.length = 0;
}

test('a waiting repository proposal: Confirm posts the answer with the confirmed line shown, and the page reloads', async () => {
  await openWithProposal();
  assert.ok(fold().querySelector('.project-settings-proposal'));
  answers.set('POST /api/projects/prj_walnut/repo-proposals/rpo_walnut01/answer', [200, { ok: true, decision: 'confirm', version: 5, verificationsWithdrawn: 1 }]);
  click('[data-page-action="settings-repo-confirm"]');
  await settle();
  assert.deepEqual(writes(), [{
    method: 'POST',
    path: '/api/projects/prj_walnut/repo-proposals/rpo_walnut01/answer',
    body: { decision: 'confirm', current: { url: 'https://git.example.test/walnut.git', branch: 'main' } },
  }]);
  assert.match(notice(), /Confirmed: commit checks use this repository now\. 1 Verify card was withdrawn\./);
  assert.ok(requests.some((request) => request.method === 'GET' && request.path === '/api/projects/prj_walnut'), 'the page was read again');
});

test('Dismiss posts dismiss; a line changed meanwhile says so and reloads', async () => {
  await openWithProposal();
  answers.set('POST /api/projects/prj_walnut/repo-proposals/rpo_walnut01/answer', [409, { ok: false, error: 'the repository line changed since this proposal was shown; look at it again', code: 'PROJECT_CONFLICT' }]);
  click('[data-page-action="settings-repo-dismiss"]');
  await settle();
  assert.deepEqual(writes().map((request) => request.body), [{ decision: 'dismiss', current: { url: 'https://git.example.test/walnut.git', branch: 'main' } }]);
  assert.match(notice(), /changed since this proposal was shown/);
  assert.ok(requests.some((request) => request.method === 'GET' && request.path === '/api/projects/prj_walnut'));
});

test('Edit puts the proposed line in the repository fields and sends nothing; Save then sends it as a repo change', async () => {
  await openWithProposal();
  click('[data-page-action="settings-repo-edit"]');
  await settle();
  assert.deepEqual(writes(), []);
  assert.equal(fold().querySelector('[name="repoUrl"]').value, 'https://example.com/fork.git');
  assert.equal(fold().querySelector('[name="repoBranch"]').value, 'release');
  answers.set('PATCH /api/projects/prj_walnut', [200, { ok: true, projectId: 'prj_walnut', version: 5 }]);
  click('[data-page-action="settings-save"]');
  await settle();
  assert.deepEqual(writes()[0].body, { repo: { url: 'https://example.com/fork.git', branch: 'release' }, version: 4 });
});

test('Esc, ✕ and a press on the backdrop close the dialog, and focus goes back to the gear', async () => {
  await openFresh();
  fold().querySelector('[name="name"]').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(dialogOf(), null, 'Esc closes it');
  assert.equal(document.activeElement, gear());
  openGear();
  click('.project-settings-dialog [data-settings-close]');
  assert.equal(dialogOf(), null, '✕ closes it');
  assert.equal(document.activeElement, gear());
  openGear();
  dialogOf().dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }));
  dialogOf().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(dialogOf(), null, 'the backdrop closes it');
  assert.equal(document.activeElement, gear());
  openGear();
  fold().querySelector('[name="goal"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.ok(dialogOf(), 'a press inside stays open');
  assert.deepEqual(writes(), [], 'closing sends nothing');
});

test('the open dialog keeps the field in focus and its caret over a repaint; another project closes it', async () => {
  await openFresh();
  const field = fold().querySelector('[name="name"]');
  field.value = 'Walnut grove';
  field.focus();
  field.setSelectionRange(3, 5);
  repaint();
  const again = fold().querySelector('[name="name"]');
  assert.notEqual(again, field, 'the settings were drawn anew');
  assert.equal(again.value, 'Walnut grove');
  assert.equal(document.activeElement, again);
  assert.deepEqual([again.selectionStart, again.selectionEnd], [3, 5]);
  ui.closeProjectPage();
  assert.equal(dialogOf(), null, 'it goes with the page');
});

test('a text selection dragged out of a field onto the backdrop leaves the dialog open, with what was typed', async () => {
  await openFresh();
  const field = fold().querySelector('[name="name"]');
  field.value = 'Walnut grove';
  // Down inside the field, up on the backdrop: the click lands on the dialog.
  field.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }));
  dialogOf().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.ok(dialogOf()?.hasAttribute('open'), 'the dialog stays open');
  assert.equal(fold().querySelector('[name="name"]').value, 'Walnut grove');
  // A click on the dialog with no press before it closes nothing either.
  dialogOf().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.ok(dialogOf(), 'no press, no close');
  assert.deepEqual(writes(), []);
});

test('a button in focus (Save, Archive) keeps its focus over a repaint', async () => {
  await openFresh();
  for (const action of ['settings-save', 'settings-archive']) {
    const button = fold().querySelector(`[data-page-action="${action}"]`);
    button.focus();
    repaint();
    const again = fold().querySelector(`[data-page-action="${action}"]`);
    assert.notEqual(again, button, `${action}: drawn anew`);
    assert.equal(document.activeElement, again, action);
  }
  assert.deepEqual(writes(), [], 'a repaint sends nothing');
});

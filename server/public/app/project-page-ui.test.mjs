import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// A project's page against the real index.html, with the project routes
// faked: what loads it, from where, and what its buttons send.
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
const opened = [];
window.openConversation = async (id) => { opened.push(id); };

const SELF = 'instance-bench';
const NOW = new Date().toISOString();
function pageBody(id) {
  return {
    ok: true,
    relay: { id: SELF },
    project: { id, key: 'walnut', name: 'Walnut', state: 'active', pausedUntil: null, archived: false },
    readOnly: false,
    readOnlyReason: null,
    progress: { verified: 0, total: 1, dropped: 0, pendingChecks: 1, label: '0 of 1 verified' },
    currentMilestoneId: 'mil_1',
    milestones: [{ id: 'mil_1', key: 'm1', title: 'Beds', state: 'open', progress: { verified: 0, total: 1, dropped: 0, label: '0 of 1 verified' }, slices: [
      { id: 'slc_s1', key: 's1', title: 'Dig', state: 'verified', version: 3, commitCheck: 'pending', claimed: null, awaitingOwner: false, verified: { commit: 'abc1234', note: '', check: { result: 'pending' } } },
    ] }],
    links: [],
    groups: [],
    verifications: [{ id: 'ver_1', status: 'pending', projectId: id, projectKey: 'walnut', sliceId: 'slc_s1', sliceKey: 's1', sliceTitle: 'Dig', version: 3, evidence: { note: 'done' }, session: { id: 'c-soil', title: 'Soil' }, createdAt: NOW }],
    activity: [{ id: 'self', self: true, reachable: true, sessions: [{ id: 'c-soil', title: 'Soil', sliceKey: 's1', working: true, lastActivityAt: NOW }], cards: [] }],
    history: { entries: [{ seq: 4, at: NOW, action: 'slice.state', who: 'owner', sliceId: 'slc_s1', before: { state: 'implemented' }, after: { state: 'verified' } }], before: null, more: false },
    moveStuck: null,
  };
}

const requests = [];
let checkAnswer = { ok: true, result: 'ok' };
let verifyRefusal = null;
globalThis.fetch = async (rawUrl, options = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  requests.push({ method: options.method || 'GET', path: url.pathname, search: url.search, body: options.body ? JSON.parse(options.body) : null });
  let body = { ok: true };
  const pageMatch = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (pageMatch) body = pageBody(decodeURIComponent(pageMatch[1]));
  else if (url.pathname.endsWith('/check-again')) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    body = checkAnswer;
  } else if (url.pathname.endsWith('/answer') && verifyRefusal) {
    return new Response(JSON.stringify(verifyRefusal), { status: 409, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./project-page-ui.js');
const host = document.getElementById('messages');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const DEBOUNCE = 450;
const repaint = () => ui.renderProjectPageInto(host);
const pageReads = () => requests.filter((request) => /^\/api\/projects\/[^/]+$/.test(request.path));
const clear = () => { requests.length = 0; };
let backs = 0;
ui.bindProjectPageHost(host, { back: () => { backs += 1; } });
const click = (selector) => host.querySelector(selector).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

test('with no page open, a card asked or answered, or a project changed, loads nothing', async () => {
  assert.equal(ui.isProjectPageOpen(), false);
  ui.noteProjectPageCards();
  ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
  await wait(DEBOUNCE);
  assert.deepEqual(requests, []);
});

test('opening the page asks the paired relays as well; a card event then reloads from this relay only, once', async () => {
  await ui.openProjectPage('prj_walnut', { repaint });
  assert.deepEqual(pageReads().map((request) => [request.path, request.search]), [['/api/projects/prj_walnut', '?paired=1']]);
  assert.equal(host.querySelector('.project-page').dataset.projectId, 'prj_walnut');
  clear();
  ui.noteProjectPageCards();
  ui.noteProjectPageCards();
  await wait(DEBOUNCE);
  assert.deepEqual(requests.map((request) => [request.path, request.search]), [['/api/projects/prj_walnut', '']]);
});

test('a change of another project leaves the page alone; a change of this one reloads it, locally', async () => {
  clear();
  ui.noteProjectPageChanged({ projectId: 'prj_other' });
  await wait(DEBOUNCE);
  assert.deepEqual(requests, []);
  ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
  await wait(DEBOUNCE);
  assert.deepEqual(pageReads().map((request) => request.search), ['']);
});

test('Refresh asks the paired relays again', async () => {
  clear();
  click('[data-page-action="refresh"]');
  await wait(20);
  assert.deepEqual(pageReads().map((request) => request.search), ['?paired=1']);
});

test('Check again posts once for a double click, says what the check found, and reloads', async () => {
  clear();
  checkAnswer = { ok: true, result: 'not_on_target' };
  click('[data-page-action="check-again"]');
  click('[data-page-action="check-again"]');
  await wait(80);
  const posts = requests.filter((request) => request.method === 'POST');
  assert.deepEqual(posts.map((request) => request.path), ['/api/projects/prj_walnut/slices/slc_s1/check-again']);
  assert.match(document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '', /not on the target branch/);
  assert.deepEqual(pageReads().map((request) => request.search), ['']);
});

test('Reject needs a note; Verify sends the decision with the card\'s version', async () => {
  clear();
  click('[data-inbox-action="reject"]');
  await wait(20);
  assert.deepEqual(requests, [], 'no note, no request');
  host.querySelector('.inbox-answer-text').value = 'looks right';
  click('[data-inbox-action="verify"]');
  await wait(20);
  const post = requests.find((request) => request.method === 'POST');
  assert.equal(post.path, '/api/projects/prj_walnut/verifications/ver_1/answer');
  assert.deepEqual(post.body, { decision: 'verify', note: 'looks right', version: 3 });
});

test('a Verify refused because the project is moving, or moved, reloads the page from this relay', async () => {
  for (const code of ['PROJECT_MOVING', 'PROJECT_MOVED']) {
    await wait(DEBOUNCE);
    clear();
    verifyRefusal = { ok: false, error: 'the project is moving to another relay', code };
    host.querySelector('.inbox-answer-text').value = 'looks right';
    click('[data-inbox-action="verify"]');
    await wait(50);
    assert.deepEqual(requests.map((request) => [request.method, request.path, request.search]), [
      ['POST', '/api/projects/prj_walnut/verifications/ver_1/answer', ''],
      ['GET', '/api/projects/prj_walnut', ''],
    ], code);
  }
  verifyRefusal = null;
});

test('a session opens in place; Back leaves the page to the list; a closed page loads nothing', async () => {
  click('.project-page-session');
  assert.deepEqual(opened, ['c-soil']);
  click('[data-page-action="back"]');
  assert.equal(backs, 1);
  ui.closeProjectPage();
  clear();
  ui.noteProjectPageCards();
  await wait(DEBOUNCE);
  assert.deepEqual(requests, []);
});

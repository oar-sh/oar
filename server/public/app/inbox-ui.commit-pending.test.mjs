import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

// Verified slices whose commit check stays pending, as their project's card
// in the Inbox against the real index.html: Check again posts the project
// page's route and says what it answered; one that cannot answer is off with
// why; Reopen opens the project's page at the slice's Reopen dialog; a paired
// relay's card only opens there.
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
window.renderConvList = () => {};
const projectViews = [];
window.toggleProjectsView = async (options) => { projectViews.push(options); };
const reopened = [];
let reopenShown = true;
window.openProjectSliceReopen = (sliceId) => { reopened.push(sliceId); return reopenShown; };

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const ITEM = {
  id: 'commit_pending:prj_walnut', kind: 'commit_pending', status: 'pending', question: 'Commit check still pending on 3 verified slices',
  projectId: 'prj_walnut', projectKey: 'walnut', projectName: 'Walnut', more: 1, createdAt: minutesAgo(10),
  slices: [
    { sliceKey: 'parser', sliceTitle: 'Split the parser', since: minutesAgo(10), reason: 'ref_missing', sliceId: 'slc_parser', version: 4, commit: 'c'.repeat(40), checkAgain: { off: null } },
    { sliceKey: 'lexer', sliceTitle: 'Lex', since: minutesAgo(20), reason: 'no_checkout', sliceId: 'slc_lexer', version: 2, commit: 'd'.repeat(40), checkAgain: { off: 'no_checkout', text: 'The relay that checked has no checkout of the repo, so a check cannot answer.' } },
  ],
};
const REMOTE = {
  id: 'commit_pending:prj_hazel', kind: 'commit_pending', status: 'pending', question: 'Commit check still pending on 1 verified slice',
  projectKey: 'hazel', projectName: 'Hazel', more: 0, createdAt: minutesAgo(30), slices: [{ sliceKey: 'docs', sliceTitle: 'Docs', since: minutesAgo(30) }],
};
let selfItems = [ITEM];
let inboxReads = 0;
const posts = [];
let checkAnswer = () => ({ status: 200, body: { ok: true, projectId: 'prj_walnut', sliceId: 'slc_parser', result: 'pending', checkedAt: minutesAgo(0) } });
globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET');
  let status = 200;
  let body = {};
  if (url.pathname.endsWith('/api/inbox')) {
    inboxReads += 1;
    body = {
      relays: [
        { id: 'self', name: 'bench-relay', self: true, reachable: true, items: selfItems },
        { id: 'r-lab', name: 'lab-relay', url: 'https://relay-b.example.test', reachable: true, items: [REMOTE] },
      ],
    };
  } else if (method === 'POST') {
    posts.push({ path: url.pathname, body: opts.body ? JSON.parse(opts.body) : null });
    if (url.pathname.endsWith('/check-again')) ({ status, body } = checkAnswer());
  }
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./inbox-ui.js');
const messages = document.getElementById('messages');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async () => { for (let i = 0; i < 5; i += 1) await wait(); };
const card = (relayId = 'self') => messages.querySelector(`.inbox-commit-pending[data-relay-id="${relayId}"]`);
const row = (key) => [...card().querySelectorAll('.inbox-commit-pending-slice')].find((node) => node.textContent.startsWith(key));
const notice = () => document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '';
const checkPath = '/api/projects/prj_walnut/slices/slc_parser/check-again';

test('the card lists the slices with why each is pending, counts the rest, and offers Check again and Reopen per slice', async () => {
  ui.startInbox();
  await ui.toggleInboxView();
  const own = card();
  assert.ok(own, 'the card is drawn');
  assert.equal(own.dataset.kind, 'commit_pending');
  assert.equal(own.querySelector('.inbox-item-kind').textContent, tEn('inbox.commitPending.label'));
  assert.equal(own.querySelector('.inbox-item-header').textContent, tEn('inbox.card.project', { name: 'Walnut' }));
  assert.equal(own.querySelector('.inbox-item-question').textContent, 'Commit check still pending on 3 verified slices');
  assert.equal(row('parser').querySelector('.inbox-commit-pending-name').textContent, tEn('inbox.commitPending.sliceReason', { name: 'parser · Split the parser', reason: 'ref_missing' }));
  assert.deepEqual([...row('parser').querySelectorAll('button')].map((node) => [node.textContent, node.disabled]), [[tEn('inbox.commitPending.checkAgain'), false], [tEn('common.action.reopen'), false]]);
  assert.equal(own.querySelector('.inbox-commit-pending-more').textContent, tEn('inbox.card.andMore', { count: 1 }));
  assert.equal(own.querySelector('.inbox-answer-text'), null, 'nothing to type, nothing that dismisses it');
});

test('Check again is off, with why, when the check cannot answer; Reopen stays', async () => {
  const check = row('lexer').querySelector('.inbox-commit-pending-check');
  assert.equal(check.disabled, true);
  assert.equal(check.dataset.off, 'no_checkout');
  assert.equal(row('lexer').querySelector('.inbox-item-note').textContent, ITEM.slices[1].checkAgain.text);
  assert.equal(row('lexer').querySelector('.inbox-commit-pending-reopen').disabled, false);
  posts.length = 0;
  check.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await settle();
  assert.deepEqual(posts, [], 'an off button sends nothing');
});

test('Check again posts the project page\'s route, says what it answered and reloads the Inbox; a refusal is shown', async () => {
  posts.length = 0;
  const reads = inboxReads;
  row('parser').querySelector('.inbox-commit-pending-check').click();
  await settle();
  assert.deepEqual(posts, [{ path: checkPath, body: {} }]);
  assert.match(notice(), new RegExp(escapeRe(tEn('inbox.checkAgain.pending'))));
  assert.ok(inboxReads > reads, 'the Inbox reloads');
  assert.equal(row('lexer').querySelector('.inbox-commit-pending-check').disabled, true, 'the off button stays off after a redraw');

  checkAnswer = () => ({ status: 200, body: { ok: true, result: 'ok', checkedAt: minutesAgo(0) } });
  row('parser').querySelector('.inbox-commit-pending-check').click();
  await settle();
  assert.match(notice(), new RegExp(escapeRe(tEn('inbox.checkAgain.ok'))));

  // An older relay that made the check knows no slice target: another branch was checked.
  checkAnswer = () => ({ status: 200, body: { ok: true, result: 'ok', applied: false, otherBranch: true, checkedAt: minutesAgo(0) } });
  row('parser').querySelector('.inbox-commit-pending-check').click();
  await settle();
  assert.match(notice(), new RegExp(escapeRe(tEn('inbox.checkAgain.otherBranch'))));

  checkAnswer = () => ({ status: 410, body: { error: 'the re-check of that slice ran its week and ended', code: 'PROJECT_RECHECK_EXPIRED' } });
  row('parser').querySelector('.inbox-commit-pending-check').click();
  await settle();
  assert.match(notice(), /ran its week and ended/);
  assert.equal(row('parser').querySelector('.inbox-commit-pending-check').disabled, false);
});

test('Reopen opens the project\'s page at the slice\'s Reopen dialog; a slice that shows no Reopen there says so', async () => {
  posts.length = 0;
  row('parser').querySelector('.inbox-commit-pending-reopen').click();
  await settle();
  // The slice asked for: the page opens at it, not where it was left.
  assert.deepEqual(projectViews, [{ focus: 'prj_walnut', slice: 'slc_parser' }]);
  assert.deepEqual(reopened, ['slc_parser']);
  assert.deepEqual(posts, [], 'the dialog asks first: nothing is sent');

  reopenShown = false;
  row('lexer').querySelector('.inbox-commit-pending-reopen').click();
  await settle();
  assert.deepEqual(reopened, ['slc_parser', 'slc_lexer']);
  assert.match(notice(), new RegExp(escapeRe(tEn('inbox.commitPending.noReopen', { slice: 'lexer' }))));
});

test('a paired relay\'s card lists its slices and only opens there', async () => {
  if (!card('r-lab')) {
    await ui.toggleInboxView();
    await settle();
  }
  const there = card('r-lab');
  assert.ok(there);
  assert.equal(there.querySelector('.inbox-commit-pending-name').textContent, 'docs · Docs');
  assert.equal(there.querySelectorAll('button.inbox-commit-pending-check, button.inbox-commit-pending-reopen').length, 0);
  assert.equal(there.querySelector('a.inbox-open-there').getAttribute('href').startsWith('https://relay-b.example.test'), true);
});

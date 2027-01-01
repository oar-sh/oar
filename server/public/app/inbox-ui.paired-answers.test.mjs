import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

// A paired relay's card answered in this Inbox against the real index.html:
// what is sent (kind, answer id, the card's question), an answer held while
// that relay does not answer, the same answer id when sent again, Withdraw,
// and a lost answer told once, by the page that claims it on the relay.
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

const LAB = { id: 'r-lab', name: 'lab-relay', url: 'https://relay-b.example.test', reachable: true };
const created = new Date(Date.now() - 3 * 60_000).toISOString();
const far = {
  id: 'far', kind: 'ask', status: 'pending', session: { id: 'conv-far', title: 'Far worker', startedBy: 'owner' },
  question: 'Run the migration tonight?', options: ['Tonight', 'Tomorrow'], createdAt: created, answerKind: 'ask', answerable: true,
};
const board = {
  id: 'board-1', kind: 'plan', status: 'pending', session: { id: 'conv-p', title: 'Planner', startedBy: 'agent' },
  title: 'Parser plan', body: '1. Split the parser', actions: [{ id: 'autopilot', label: 'Implement in autopilot' }],
  planOnly: true, createdAt: created, answerKind: 'plan', answerable: true,
};
let lab = { ...LAB, items: [far], held: [] };
let answerReply = { status: 200, body: { ok: true, answerId: 'x' } };
let withdrawReply = { status: 200, body: { ok: true } };
// The relay's claims on telling a lost answer: told once, then listed as told.
const toldHere = new Map();
let toldReply = null;
const posts = [];
let inboxLoads = 0;

globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET').toUpperCase();
  let reply = { status: 200, body: {} };
  if (url.pathname === '/api/inbox') {
    inboxLoads += 1;
    const listed = { ...lab, held: lab.held.map((answer) => (toldHere.has(answer.id) ? { ...answer, toldAt: toldHere.get(answer.id) } : answer)) };
    reply.body = { relays: [{ id: 'self', name: 'bench-relay', self: true, reachable: true, items: [] }, listed], pending: 0, pairedAnswers: true };
  } else if (method === 'POST') {
    posts.push({ path: url.pathname, body: JSON.parse(String(opts.body || '{}')), timed: !!opts.signal });
    const told = url.pathname.match(/^\/api\/inbox\/held-answers\/([^/]+)\/told$/);
    if (told && toldReply) reply = toldReply;
    else if (told) {
      const id = decodeURIComponent(told[1]);
      reply.body = { ok: true, told: !toldHere.has(id) };
      if (!toldHere.has(id)) toldHere.set(id, created);
    } else reply = url.pathname.endsWith('/withdraw') ? withdrawReply : answerReply;
  }
  if (typeof reply.body === 'string') return new Response(reply.body, { status: reply.status, headers: { 'Content-Type': 'text/html' } });
  return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
};

const { bindInboxActionHost, refreshInbox, toggleInboxView } = await import('./inbox-ui.js');
bindInboxActionHost(document.getElementById('messages'));
const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
// The told notice up to its reason.
const toldPrefix = tEn('inbox.paired.lostToldQuestion', { question: 'Run the migration tonight?', relay: 'lab-relay', reason: '\u0000' }).split('\u0000')[0];
const notice = () => document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '';
const clearNotice = () => {
  for (const id of ['relay-toast', 'model-banner']) {
    const node = document.getElementById(id);
    if (node) node.textContent = '';
  }
};
const click = async (selector) => {
  const node = document.querySelector(selector);
  assert.ok(node, `${selector} is drawn`);
  node.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  await settle();
  return node;
};

await toggleInboxView();
await settle();

test('an option on a paired relay\'s ask is sent through this relay with its kind, an answer id and the question', async () => {
  posts.length = 0;
  answerReply = { status: 200, body: { ok: true, answerId: 'x' } };
  await click('[data-item-id="far"] .inbox-choice[data-choice="Tonight"]');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, '/api/inbox/relays/r-lab/asks/far/answer');
  const { answerId, ...rest } = posts[0].body;
  assert.match(answerId, /^ans_[0-9a-f]{32}$/);
  assert.deepEqual(rest, { choice: 'Tonight', answer: '', kind: 'ask', card: { question: 'Run the migration tonight?' } });
  assert.equal(posts[0].timed, true, 'the page waits a bounded time');
});

test('a send that failed is sent again with the same answer id; a held answer says so', async () => {
  posts.length = 0;
  answerReply = { status: 502, body: { error: 'That relay did not answer.', code: 'REMOTE_RELAY_UNREACHABLE' } };
  const button = await click('[data-item-id="far"] .inbox-choice[data-choice="Tomorrow"]');
  assert.match(notice(), /That relay did not answer\./);
  assert.equal(button.disabled, false, 'the card stays open');
  answerReply = { status: 202, body: { ok: true, held: true, answerId: posts[0].body.answerId, heldAnswer: { id: 'h1', state: 'held' } } };
  await click('[data-item-id="far"] .inbox-choice[data-choice="Tomorrow"]');
  assert.equal(posts.length, 2);
  assert.equal(posts[1].body.answerId, posts[0].body.answerId, 'the same answer, not a second one');
  assert.match(notice(), new RegExp(`^${escapeRe(tEn('inbox.paired.heldNotice', { relay: 'lab-relay' }))}`));
});

test('a card answered there meanwhile: the refusal shows and the Inbox reloads', async () => {
  posts.length = 0;
  answerReply = { status: 409, body: { error: 'That card was already answered on lab-relay.', code: 'CARD_ALREADY_ANSWERED' } };
  const before = inboxLoads;
  await click('[data-item-id="far"] .inbox-choice[data-choice="Tonight"]');
  assert.match(notice(), /already answered on lab-relay/);
  assert.ok(inboxLoads > before, 'reloaded');
});

test('Withdraw on a held answer withdraws it here', async () => {
  lab = {
    ...LAB,
    items: [{ ...far, heldAnswerId: 'h1' }],
    held: [{ id: 'h1', relayId: 'r-lab', cardKind: 'ask', cardId: 'far', action: 'answer', answer: { choice: 'Tomorrow', answer: '' }, card: { question: far.question }, state: 'held', createdAt: created, tries: 1 }],
  };
  await refreshInbox();
  await settle();
  assert.equal(document.querySelector('[data-item-id="far"] .inbox-choice'), null, 'no second answer while one is held');
  assert.match(document.querySelector('[data-item-id="far"] .inbox-held-state').textContent, new RegExp(`^${escapeRe(tEn('inbox.paired.waitingSince', { relay: 'lab-relay', since: '' }))}`));
  posts.length = 0;
  withdrawReply = { status: 200, body: { ok: true } };
  await click('[data-item-id="far"] .inbox-held-withdraw');
  assert.deepEqual(posts.map((entry) => entry.path), ['/api/inbox/held-answers/h1/withdraw']);
  assert.match(notice(), new RegExp(`^${escapeRe(tEn('inbox.notice.withdrawn'))}`));
});

test('a plan-only plan card asks before an action that leaves plan mode', async () => {
  lab = { ...LAB, items: [board], held: [] };
  await refreshInbox();
  await settle();
  const asked = [];
  window.confirm = (text) => { asked.push(text); return false; };
  posts.length = 0;
  await click('[data-item-id="board-1"] .inbox-plan-action[data-action-id="autopilot"]');
  assert.equal(asked.length, 1);
  assert.match(asked[0], /plan-only/);
  assert.equal(posts.length, 0, 'nothing sent without a yes');
  window.confirm = () => true;
  answerReply = { status: 200, body: { ok: true, answerId: 'x' } };
  await click('[data-item-id="board-1"] .inbox-plan-action[data-action-id="autopilot"]');
  assert.equal(posts[0].path, '/api/inbox/relays/r-lab/asks/board-1/answer');
  assert.equal(posts[0].body.actionId, 'autopilot');
  assert.equal(posts[0].body.kind, 'plan');
});

const lostAnswer = (id) => ({ id, relayId: 'r-lab', cardKind: 'ask', cardId: 'far', action: 'answer', answer: { choice: 'Tonight' }, card: { question: far.question }, state: 'lost', lastError: 'That card is closed there.', createdAt: created, settledAt: created, tries: 3, toldAt: null });
const toldPosts = () => posts.filter((entry) => entry.path.endsWith('/told')).map((entry) => entry.path);
let visibility = 'visible';
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
const show = async (state) => {
  visibility = state;
  document.dispatchEvent(new dom.window.Event('visibilitychange'));
  await settle();
};

test('a lost answer is told once: this page claims it on the relay, then the list says it is told', async () => {
  lab = { ...LAB, items: [far], held: [lostAnswer('h9')] };
  posts.length = 0;
  clearNotice();
  await refreshInbox();
  await settle();
  assert.equal(notice(), tEn('inbox.paired.lostToldQuestion', { question: 'Run the migration tonight?', relay: 'lab-relay', reason: 'That card is closed there' }));
  assert.deepEqual(toldPosts(), ['/api/inbox/held-answers/h9/told']);
  assert.equal(posts.at(-1).timed, true, 'the claim waits a bounded time');
  assert.match(document.querySelector('[data-item-id="far"] .inbox-held-lost').textContent, new RegExp(escapeRe(tEn('inbox.paired.lost', { reason: 'That card is closed there.' }))));
  clearNotice();
  await refreshInbox();
  await settle();
  assert.equal(notice(), '', 'not told again');
  assert.deepEqual(toldPosts(), ['/api/inbox/held-answers/h9/told'], 'listed as told: not claimed again');
  assert.deepEqual(JSON.parse(localStorage.getItem('oar_inbox_lost_told')), ['h9']);
});

test('another browser claimed it first: nothing is told here', async () => {
  lab = { ...LAB, items: [far], held: [lostAnswer('h10')] };
  toldReply = { status: 200, body: { ok: true, told: false } };
  posts.length = 0;
  clearNotice();
  await refreshInbox();
  await settle();
  toldReply = null;
  assert.deepEqual(toldPosts(), ['/api/inbox/held-answers/h10/told']);
  assert.equal(notice(), '', 'told: false tells nothing');
  assert.equal(localStorage.getItem('oar_inbox_lost_told'), null, 'nothing listed is in the mark: the key goes');
});

test('a hidden page claims nothing; shown, it looks again with the same list, once', async () => {
  lab = { ...LAB, items: [far], held: [lostAnswer('h11')] };
  posts.length = 0;
  clearNotice();
  visibility = 'hidden';
  await refreshInbox();
  await settle();
  await refreshInbox();
  await settle();
  assert.deepEqual(toldPosts(), [], 'not claimed while hidden');
  await show('visible');
  assert.deepEqual(toldPosts(), ['/api/inbox/held-answers/h11/told']);
  assert.match(notice(), new RegExp(`^${escapeRe(toldPrefix)}`));
  await show('hidden');
  await show('visible');
  assert.deepEqual(toldPosts(), ['/api/inbox/held-answers/h11/told'], 'one listener, no claim when nothing waits');
});

test('a relay without the route: told from the mark; an answer the relay no longer keeps: nothing', async () => {
  lab = { ...LAB, items: [far], held: [lostAnswer('h12')] };
  toldReply = { status: 404, body: '<!doctype html><title>Not Found</title>' };
  posts.length = 0;
  clearNotice();
  await refreshInbox();
  await settle();
  assert.match(notice(), new RegExp(`^${escapeRe(toldPrefix)}`));
  assert.ok(JSON.parse(localStorage.getItem('oar_inbox_lost_told')).includes('h12'));
  clearNotice();
  await refreshInbox();
  await settle();
  assert.equal(notice(), '', 'not twice from the mark');
  assert.equal(toldPosts().length, 2, 'one claim per list, no loop');
  lab = { ...LAB, items: [far], held: [lostAnswer('h13')] };
  toldReply = { status: 404, body: { error: 'No held answer with that id.', code: 'REMOTE_RELAY_NOT_FOUND' } };
  clearNotice();
  await refreshInbox();
  await settle();
  toldReply = null;
  assert.equal(notice(), '', 'gone: no notice, no error');
  assert.equal(localStorage.getItem('oar_inbox_lost_told'), null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { PAIRED_ANSWER_KINDS as SERVER_PAIRED_ANSWER_KINDS } from '../../routes/relay-ask-routes.mjs';
import {
  PAIRED_ANSWER_KINDS,
  buildHeldLine,
  heldAnswerOf,
  heldAnswerText,
  heldSinceText,
  LOST_TOLD_KEY,
  lostAnswerText,
  newPairedAnswerId,
  pairedAnswerRequest,
  pairedAnswerable,
  pairedHeldText,
  relayOnlineText,
  tellLostAnswersOnce,
} from './inbox-paired.mjs';
import { inboxBadge, inboxPendingCount, renderInbox } from './inbox-view.mjs';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

// A paired relay's cards answered in this Inbox: which are, what is sent,
// the relay's online state, and the answers from here that wait for it.
const NOW = Date.parse('2026-03-02T12:00:00.000Z');
const doc = new JSDOM('<!doctype html><body></body>').window.document;
const minutesAgo = (minutes) => new Date(NOW - minutes * 60_000).toISOString();

const SELF = { id: 'self', name: 'bench-relay', self: true, reachable: true, items: [] };
const LAB = { id: 'r-lab', name: 'lab-relay', url: 'https://relay-b.example.test', reachable: true };
const TAKES = (answerKind) => ({ answerKind, answerable: true });

function ask(id, extra = {}) {
  return {
    id, kind: 'ask', session: { id: `conv-${id}`, title: `Session ${id}`, startedBy: 'owner' },
    question: `Question ${id}?`, options: ['Ship', 'Wait'], status: 'pending', createdAt: minutesAgo(5), ...TAKES('ask'), ...extra,
  };
}

function held(id, extra = {}) {
  return {
    id, relayId: 'r-lab', cardKind: 'ask', cardId: 'far', action: 'answer', answer: { answer: '', choice: 'Ship' },
    answerId: `ans_${id}`, card: { question: 'Question far?' }, state: 'held', createdAt: minutesAgo(20), tries: 2, ...extra,
  };
}

test('the kinds answered here are the server\'s', () => {
  assert.deepEqual([...PAIRED_ANSWER_KINDS], [...SERVER_PAIRED_ANSWER_KINDS]);
});

test('a paired item is answered here only when the Inbox carries answers and that relay said it takes one', () => {
  const item = ask('far');
  assert.equal(pairedAnswerable(item, LAB, true), true);
  assert.equal(pairedAnswerable(item, LAB, false), false, 'the Inbox carries no answers');
  assert.equal(pairedAnswerable(item, SELF, true), false, 'this relay\'s own');
  assert.equal(pairedAnswerable({ ...item, answerKind: undefined, answerable: undefined }, LAB, true), false, 'an older relay says nothing');
  assert.equal(pairedAnswerable({ ...item, answerable: false }, LAB, true), false, 'not allowed from here');
  assert.equal(pairedAnswerable({ ...item, answerKind: 'verification' }, LAB, true), false, 'a kind not answered over the pairing');
  assert.equal(pairedAnswerable({ ...item, status: 'answered' }, LAB, true), false);
  assert.equal(pairedAnswerable({ ...item, heldAnswerId: 'h-1' }, LAB, true), false, 'an answer to it is held');
  assert.equal(pairedAnswerable({ ...item, structured: true }, LAB, true), false, 'a form is answered there');
  assert.equal(pairedAnswerable({ ...item, multiSelect: true }, LAB, true), false, 'several picks are answered there');
});

test('the request carries the kind, an answer id that a resend keeps, and the card\'s question', () => {
  const ids = new Map();
  let minted = 0;
  const newId = () => `ans_${++minted}`;
  const first = pairedAnswerRequest({ relayId: 'r-lab', item: ask('far'), fields: { choice: 'Ship', answer: '' }, ids, newId });
  assert.equal(first.url, '/api/inbox/relays/r-lab/asks/far/answer');
  assert.deepEqual(first.body, { choice: 'Ship', answer: '', kind: 'ask', answerId: 'ans_1', card: { question: 'Question far?' } });
  const again = pairedAnswerRequest({ relayId: 'r-lab', item: ask('far'), fields: { choice: 'Ship', answer: '' }, ids, newId });
  assert.equal(again.body.answerId, 'ans_1', 'the same answer sent again is the same answer');
  const other = pairedAnswerRequest({ relayId: 'r-lab', item: ask('far'), fields: { choice: 'Wait', answer: '' }, ids, newId });
  assert.equal(other.body.answerId, 'ans_2', 'another answer is another');
  const dismiss = pairedAnswerRequest({ relayId: 'r-lab', item: ask('far'), dismiss: true, ids, newId });
  assert.equal(dismiss.url, '/api/inbox/relays/r-lab/asks/far/dismiss');
  assert.deepEqual(dismiss.body, { kind: 'ask', answerId: 'ans_3', card: { question: 'Question far?' } });
  ids.delete(first.key);
  assert.equal(pairedAnswerRequest({ relayId: 'r-lab', item: ask('far'), fields: { choice: 'Ship', answer: '' }, ids, newId }).body.answerId, 'ans_4');
  const plan = pairedAnswerRequest({ relayId: 'r-lab', item: { id: 'b/1', kind: 'plan', answerKind: 'plan', title: 'Plan ready' }, fields: { actionId: 'autopilot' }, ids, newId });
  assert.equal(plan.url, '/api/inbox/relays/r-lab/asks/b%2F1/answer');
  assert.deepEqual(plan.body, { actionId: 'autopilot', kind: 'plan', answerId: 'ans_5', card: { question: 'Plan ready' } });
  assert.match(newPairedAnswerId(), /^ans_[0-9a-f]{32}$/);
  assert.match(newPairedAnswerId(), /^[A-Za-z0-9_.:-]{1,80}$/, 'what the server takes as an answer id');
});

test('held since: the time today, the date before', () => {
  const at = new Date(NOW);
  at.setHours(9, 5, 0, 0);
  assert.equal(heldSinceText(at.toISOString(), NOW), '09:05');
  const before = new Date(at.getTime() - 2 * 24 * 60 * 60_000);
  assert.match(heldSinceText(before.toISOString(), NOW), /^\d{4}-\d{2}-\d{2} 09:05$/);
  assert.equal(heldSinceText('', NOW), '');
  assert.equal(heldAnswerText(held('h1')), 'Ship');
  assert.equal(heldAnswerText(held('h1', { action: 'dismiss', answer: {} })), tEn('common.action.dismiss'));
  assert.equal(heldAnswerText(held('h1', { answer: { answer: '\n  Second thought\nmore' } })), 'Second thought');
  assert.equal(heldAnswerText(held('h1', { answer: { actionId: 'autopilot' } })), 'autopilot');
  assert.equal(heldAnswerText(held('h1', { answer: { decision: 'refuse', note: '' } })), 'refuse');
});

test('a held line: waiting with Withdraw, sending without, lost with the reason, withdrawn; text only', () => {
  const relay = { ...LAB, name: 'lab <b>relay</b>' };
  const line = buildHeldLine(doc, held('h1'), relay, { now: NOW });
  assert.equal(line.className, 'inbox-held inbox-held-held');
  assert.equal(line.querySelector('.inbox-held-answer').textContent, tEn('inbox.paired.yourAnswer', { answer: 'Ship' }));
  assert.match(line.querySelector('.inbox-held-state').textContent, new RegExp(`^${escapeRe(tEn('inbox.paired.waitingSince', { relay: 'lab <b>relay</b>', since: '@@' })).replace('@@', '\\d{2}:\\d{2}')}$`));
  assert.equal(line.querySelector('b'), null);
  const withdraw = line.querySelector('.inbox-held-withdraw');
  assert.deepEqual({ ...withdraw.dataset }, { inboxAction: 'held-withdraw', heldId: 'h1', relayId: 'r-lab' });
  assert.equal(withdraw.getAttribute('aria-label'), tEn('inbox.paired.withdrawLabel', { relay: 'lab <b>relay</b>' }));
  const lost = buildHeldLine(doc, held('h2', { state: 'lost', lastError: 'That card was answered there.' }), LAB, { now: NOW, withCard: true });
  assert.equal(lost.querySelector('.inbox-held-card').textContent, 'Question far?');
  assert.equal(lost.querySelector('.inbox-held-state').textContent, tEn('inbox.paired.lost', { reason: 'That card was answered there.' }));
  assert.equal(lost.querySelector('button'), null);
  const gone = buildHeldLine(doc, held('h3', { state: 'withdrawn' }), LAB, { now: NOW });
  assert.equal(gone.querySelector('.inbox-held-state').textContent, tEn('inbox.paired.withdrawn'));
  assert.equal(gone.querySelector('button'), null);
  // On its way: no Withdraw.
  const sending = buildHeldLine(doc, held('h4', { sending: true }), LAB, { now: NOW });
  assert.equal(sending.className, 'inbox-held inbox-held-held');
  assert.equal(sending.querySelector('.inbox-held-state').textContent, tEn('inbox.paired.sending', { relay: 'lab-relay' }));
  assert.equal(sending.querySelector('button'), null);
  assert.equal(pairedHeldText(LAB), tEn('inbox.paired.heldNotice', { relay: 'lab-relay' }));
});

test('a card with an answer held for it: the held line, no answer buttons, and it no longer counts as waiting', () => {
  const relays = [SELF, { ...LAB, items: [ask('far', { heldAnswerId: 'h1' }), ask('near')], held: [held('h1')] }];
  const root = renderInbox(doc, { relays, now: NOW, pairedAnswers: true });
  const far = root.querySelector('[data-item-id="far"]');
  assert.equal(far.querySelector('.inbox-answer'), null);
  assert.equal(far.querySelectorAll('.inbox-choice').length, 0);
  assert.equal(far.querySelector('.inbox-held .inbox-held-withdraw').dataset.heldId, 'h1');
  assert.ok(far.querySelector('.inbox-open-there-button'), 'Open there stays');
  assert.equal(root.querySelector('.inbox-held-list'), null, 'drawn on its card, not again below');
  const near = root.querySelector('[data-item-id="near"]');
  assert.deepEqual({ ...near.querySelector('.inbox-answer').dataset }, { relayId: 'r-lab', itemId: 'near', inboxAction: 'answer' });
  assert.equal(inboxPendingCount(relays), 1);
  assert.deepEqual(inboxBadge(relays), inboxBadge([SELF, { ...LAB, items: [ask('near')] }]));
});

test('a lost answer shows on its card; one whose card is not drawn shows under the relay', () => {
  const lost = held('h2', { state: 'lost', lastError: 'Refused there.', settledAt: minutesAgo(1) });
  const root = renderInbox(doc, { relays: [SELF, { ...LAB, items: [ask('far')], held: [lost] }], now: NOW, pairedAnswers: true });
  const far = root.querySelector('[data-item-id="far"]');
  assert.equal(far.querySelector('.inbox-held-lost .inbox-held-state').textContent, tEn('inbox.paired.lost', { reason: 'Refused there.' }));
  assert.ok(far.querySelector('.inbox-answer'), 'it can be answered again');
  assert.equal(heldAnswerOf({ held: [lost] }, { id: 'far' }), lost);

  // That relay does not answer: its card is not listed, the held answer is.
  const offline = { ...LAB, reachable: false, error: 'timeout', items: [], held: [held('h1'), held('h3', { cardId: 'other', card: { question: 'Other?' }, state: 'withdrawn' })] };
  const away = renderInbox(doc, { relays: [SELF, offline], now: NOW, pairedAnswers: true });
  const list = away.querySelector('[data-relay-id="r-lab"] .inbox-held-list, .inbox-held-list');
  assert.ok(list, 'listed under the relay');
  assert.deepEqual([...list.querySelectorAll('.inbox-held-card')].map((node) => node.textContent), ['Question far?', 'Other?']);
  assert.equal(list.querySelectorAll('.inbox-held-withdraw').length, 1, 'only the one still held');
});

test('a paired relay\'s online state on its heading and its cards', () => {
  assert.equal(relayOnlineText(LAB), tEn('inbox.paired.online'));
  assert.equal(relayOnlineText({ ...LAB, reachable: false }), tEn('inbox.paired.offline'));
  const root = renderInbox(doc, { relays: [SELF, { ...LAB, items: [ask('far')] }], now: NOW, pairedAnswers: true });
  const states = [...root.querySelectorAll('.inbox-relay-state')];
  assert.deepEqual(states.map((node) => node.textContent), [tEn('inbox.paired.online')], 'the paired relay\'s heading only');
  assert.equal(states[0].title, tEn('inbox.paired.relayOnlineTitle', { relay: 'lab-relay' }));
  assert.equal(root.querySelector('[data-item-id="far"] .inbox-item-relay-state.is-online').textContent, tEn('inbox.paired.online'));
  const away = renderInbox(doc, { relays: [SELF, { ...LAB, reachable: false, items: [] }], now: NOW });
  assert.equal(away.querySelector('.inbox-relay-state.is-offline').textContent, tEn('inbox.paired.offline'));
});

test('a paired approval, plan and project move answered here, with "Open there" beside', () => {
  const approval = {
    id: 'card-1', kind: 'approval', session: { id: 'conv-a', title: 'Caller' }, question: 'Run rm -rf build?', options: ['Allow', 'Deny'],
    status: 'pending', createdAt: minutesAgo(3), ...TAKES('approval'),
  };
  const planItem = {
    id: 'board-1', kind: 'plan', session: { id: 'conv-p', title: 'Planner', startedBy: 'agent' }, title: 'Parser plan',
    body: '1. Split the parser', actions: [{ id: 'approve_only', label: 'Approve plan' }, { id: 'Autopilot', label: 'Implement in autopilot' }],
    recommendedAction: 'autopilot', planOnly: true, status: 'pending', createdAt: minutesAgo(4), ...TAKES('plan'),
  };
  const move = {
    id: 'move-1', kind: 'project_move', projectName: 'Walnut', fromRelay: { name: 'bench-relay' },
    status: 'pending', createdAt: minutesAgo(2), ...TAKES('project_move'),
  };
  const root = renderInbox(doc, { relays: [SELF, { ...LAB, items: [approval, planItem, move] }], now: NOW, pairedAnswers: true });
  const card = root.querySelector('[data-item-id="card-1"]');
  assert.equal(card.querySelector('.inbox-item-question').textContent, 'Run rm -rf build?');
  const choices = [...card.querySelectorAll('[data-inbox-action="card-choice"]')];
  assert.deepEqual(choices.map((node) => node.dataset.choice), ['Allow', 'Deny']);
  assert.equal(choices[0].dataset.relayId, 'r-lab');
  assert.ok(card.querySelector('.inbox-open-there-link'));
  const board = root.querySelector('[data-item-id="board-1"]');
  assert.equal(board.querySelector('.inbox-plan-text').textContent, '1. Split the parser');
  assert.deepEqual([...board.querySelectorAll('.inbox-plan-action')].map((node) => ({ ...node.dataset })), [
    { relayId: 'r-lab', itemId: 'board-1', inboxAction: 'plan-action', boardId: 'board-1', actionId: 'approve_only' },
    { relayId: 'r-lab', itemId: 'board-1', inboxAction: 'plan-action', boardId: 'board-1', actionId: 'autopilot' },
  ]);
  assert.ok(board.querySelector('.inbox-open-there-link'));
  const offer = root.querySelector('[data-item-id="move-1"]');
  assert.equal(offer.querySelector('[data-inbox-action="move-accept"]').dataset.relayId, 'r-lab');
  assert.equal(offer.querySelector('[data-inbox-action="move-refuse"]').dataset.relayId, 'r-lab');

  // The same cards from a relay that takes no answer from here: read-only.
  const plain = (item) => ({ ...item, answerKind: undefined, answerable: undefined });
  const readOnly = renderInbox(doc, { relays: [SELF, { ...LAB, items: [approval, planItem, move].map(plain) }], now: NOW, pairedAnswers: true });
  for (const id of ['card-1', 'board-1', 'move-1']) {
    assert.equal(readOnly.querySelectorAll(`[data-item-id="${id}"] button[data-inbox-action]`).length, 0, id);
  }
  assert.equal(readOnly.querySelector('[data-item-id="board-1"] .inbox-plan-text'), null, 'the plan is not shown');
});

test('an approval or Cloud permission refused for a level its owner did not set says why, and keeps "Open there"', () => {
  const refused = (id, answerKind, extra = {}) => ({
    id, kind: answerKind === 'approval' ? 'approval' : 'ask_user', session: { id: `conv-${id}`, title: 'Caller' }, header: 'Remote relay', question: '',
    status: 'pending', createdAt: minutesAgo(3), answerKind, answerable: false, answerRefusal: 'full_not_set', ...extra,
  });
  const items = [refused('card-a', 'approval'), refused('card-c', 'cloud_permission', { header: 'Claude Cloud' }), refused('card-done', 'approval', { status: 'answered' })];
  const root = renderInbox(doc, { relays: [SELF, { ...LAB, items }], now: NOW, pairedAnswers: true });
  const approval = root.querySelector('[data-item-id="card-a"]');
  assert.equal(approval.querySelector('.inbox-answer-refusal').textContent, tEn('inbox.paired.refusalApprovals', { relay: 'lab-relay' }));
  assert.equal(approval.querySelectorAll('button[data-inbox-action="card-choice"]').length, 0);
  assert.equal(approval.querySelector('.inbox-open-there').getAttribute('href'), 'https://relay-b.example.test/?conv=conv-card-a');
  assert.equal(root.querySelector('[data-item-id="card-c"] .inbox-answer-refusal').textContent, tEn('inbox.paired.refusalCloud', { relay: 'lab-relay' }));
  assert.equal(root.querySelector('[data-item-id="card-done"] .inbox-answer-refusal'), null, 'an answered card says nothing');
  // An Inbox that carries no answers says nothing either.
  const off = renderInbox(doc, { relays: [SELF, { ...LAB, items }], now: NOW, pairedAnswers: false });
  assert.equal(off.querySelector('.inbox-answer-refusal'), null);
});

// One browser's localStorage, shared by its tabs.
function browserStorage(ids = null) {
  const items = new Map(ids ? [[LOST_TOLD_KEY, JSON.stringify(ids)]] : []);
  return {
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => items.set(key, String(value)),
    removeItem: (key) => items.delete(key),
    mark: () => (items.has(LOST_TOLD_KEY) ? JSON.parse(items.get(LOST_TOLD_KEY)) : null),
  };
}

// The relay's claim: the first takes it (told_at), as one UPDATE does.
function relayClaims(lostIds = ['h2']) {
  const told = new Set();
  const calls = [];
  return {
    calls,
    told,
    claim: (id) => {
      calls.push(id);
      if (!lostIds.includes(id)) return { gone: true };
      if (told.has(id)) return { told: false };
      told.add(id);
      return { told: true };
    },
  };
}

const lostIn = (...items) => [SELF, { ...LAB, held: items }];
const toldIds = (tell) => tell.map(({ held: answer }) => answer.id);

test('a lost answer is told once for the person: the first claim tells it, the list says it after', async () => {
  const lostA = held('h2', { state: 'lost', lastError: 'Refused there.' });
  const relay = relayClaims();
  const storage = browserStorage();
  const tell = await tellLostAnswersOnce({ relays: lostIn(held('h1'), lostA), storage, claim: relay.claim });
  assert.deepEqual(toldIds(tell), ['h2']);
  assert.deepEqual(relay.calls, ['h2'], 'only a lost answer is claimed');
  assert.deepEqual(storage.mark(), ['h2']);
  assert.deepEqual(toldIds(await tellLostAnswersOnce({ relays: lostIn(lostA), storage: browserStorage(), claim: relay.claim })), [], 'another browser: not twice');
  // Told says the list: nothing is claimed again.
  const calls = relay.calls.length;
  assert.deepEqual(await tellLostAnswersOnce({ relays: lostIn({ ...lostA, toldAt: minutesAgo(1) }), storage, claim: relay.claim }), []);
  assert.equal(relay.calls.length, calls);
  // No longer listed: dropped from the mark, and the key goes when it is empty.
  await tellLostAnswersOnce({ relays: lostIn(), storage, claim: relay.claim });
  assert.equal(storage.mark(), null);
  assert.equal(lostAnswerText(lostA, LAB), tEn('inbox.paired.lostToldQuestion', { question: 'Question far?', relay: 'lab-relay', reason: 'Refused there' }));
});

test('a browser that told a lost answer by its old mark claims it with nothing told, so no other browser tells it', async () => {
  const lostA = held('h2', { state: 'lost', toldAt: null });
  const relay = relayClaims();
  const storage = browserStorage(['h2', 'h-gone-long']);
  assert.deepEqual(await tellLostAnswersOnce({ relays: lostIn(lostA), storage, claim: relay.claim }), []);
  assert.deepEqual(relay.calls, ['h2']);
  assert.deepEqual(storage.mark(), ['h2'], 'kept while listed; the rest pruned');
  assert.deepEqual(await tellLostAnswersOnce({ relays: lostIn(lostA), storage: browserStorage(), claim: relay.claim }), [], 'the other browser');
  // A silent claim that keeps failing tells nothing, once per call.
  const failing = [];
  for (let load = 0; load < 3; load += 1) {
    assert.deepEqual(await tellLostAnswersOnce({ relays: lostIn(lostA), storage, claim: (id) => { failing.push(id); return null; } }), []);
  }
  assert.deepEqual(failing, ['h2', 'h2', 'h2'], 'one claim per list');
});

test('a claim the relay took but whose answer never came, or that never settles, is told from the mark: twice at worst, never not at all', async () => {
  const lostA = held('h2', { state: 'lost' });
  const relay = relayClaims();
  const storage = browserStorage();
  // Taken there, then the answer is lost on the way.
  const tell = await tellLostAnswersOnce({ relays: lostIn(lostA), storage, claim: (id) => { relay.claim(id); throw new TypeError('Failed to fetch'); } });
  assert.deepEqual(toldIds(tell), ['h2']);
  assert.deepEqual(storage.mark(), ['h2']);
  assert.deepEqual(await tellLostAnswersOnce({ relays: lostIn(lostA), storage, claim: () => null }), [], 'not again in this browser');
  // No answer in time: told once the bound is up.
  const hanging = browserStorage();
  const started = Date.now();
  const late = await tellLostAnswersOnce({ relays: lostIn(lostA), storage: hanging, claim: () => new Promise(() => {}), timeoutMs: 30 });
  assert.deepEqual(toldIds(late), ['h2']);
  assert.ok(Date.now() - started < 2_000, 'bounded');
  assert.deepEqual(hanging.mark(), ['h2']);
});

test('an answer gone (404 with its code) or no longer listed tells nothing and marks nothing', async () => {
  const storage = browserStorage();
  assert.deepEqual(await tellLostAnswersOnce({ relays: lostIn(held('h7', { state: 'lost' })), storage, claim: () => ({ gone: true }) }), []);
  assert.deepEqual(await tellLostAnswersOnce({ relays: lostIn(held('h8', { state: 'lost' })), storage, claim: () => ({ told: false }) }), []);
  assert.equal(storage.mark(), null);
});

test('two tabs of one browser: the mark is shared, the claim decides, in either order', async () => {
  for (const firstAnswers of ['a', 'b']) {
    const lostA = held('h2', { state: 'lost' });
    const relay = relayClaims();
    const storage = browserStorage();
    // Both claim before either answer arrives; the answers come in `firstAnswers` order.
    const gates = { a: Promise.withResolvers(), b: Promise.withResolvers() };
    const claimIn = (tab) => async (id) => { const answer = relay.claim(id); await gates[tab].promise; return answer; };
    const tabA = tellLostAnswersOnce({ relays: lostIn(lostA), storage, claim: claimIn('a') });
    const tabB = tellLostAnswersOnce({ relays: lostIn(lostA), storage, claim: claimIn('b') });
    const order = firstAnswers === 'a' ? ['a', 'b'] : ['b', 'a'];
    gates[order[0]].resolve();
    await new Promise((resolve) => setImmediate(resolve));
    gates[order[1]].resolve();
    const [toldA, toldB] = await Promise.all([tabA, tabB]);
    assert.deepEqual([toldIds(toldA), toldIds(toldB)], [['h2'], []], `tab a claimed first (${firstAnswers} answered first)`);
    assert.deepEqual(storage.mark(), ['h2']);
  }
  // A tab whose list is older than the other tab's claim, and that cannot claim: the mark says it was told.
  const storage = browserStorage();
  const relay = relayClaims();
  assert.equal((await tellLostAnswersOnce({ relays: lostIn(held('h2', { state: 'lost' })), storage, claim: relay.claim })).length, 1);
  assert.deepEqual(await tellLostAnswersOnce({ relays: lostIn(held('h2', { state: 'lost' })), storage, claim: () => null }), []);
});

test('a lost answer whose claim is on its way is not claimed again', async () => {
  const claiming = new Set();
  const lostA = held('h2', { state: 'lost' });
  const gate = Promise.withResolvers();
  const calls = [];
  const claim = async (id) => { calls.push(id); await gate.promise; return { told: true }; };
  const first = tellLostAnswersOnce({ relays: lostIn(lostA), storage: browserStorage(), claim, claiming });
  assert.deepEqual(await tellLostAnswersOnce({ relays: lostIn(lostA), storage: browserStorage(), claim, claiming }), []);
  gate.resolve();
  assert.equal((await first).length, 1);
  assert.deepEqual(calls, ['h2']);
  assert.equal(claiming.size, 0);
});

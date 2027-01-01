// Shared setup of the journal-view.own-sends tests (journal-view.own-sends.test.mjs and
// the order table's parts, journal-view.own-sends.order-<post>-<reply>.test.mjs): the page in
// JSDOM, the fake relay, the helpers, and the order table, run by post and reply. Moved as it was
// from journal-view.own-sends.test.mjs; each test file that imports it gets its own copy.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

// A message the user sends while a chat opens (own-sends-since-open.mjs).
// The real index.html in JSDOM, the real send (conversation-view.js) and
// the real socket handlers on a fake socket.io client (harness as in
// message-search-view.test.mjs). The fake relay stores a sent message at
// once and answers reads with what it holds when it reads; reads and sends
// wait while a test holds them, so an answer can be one read before the
// send. Titles and texts are fictional.
const nativeSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
  const timer = nativeSetInterval(...args);
  timer?.unref?.();
  return timer;
};
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const dom = new JSDOM(html, { url: 'http://localhost/' });
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.Element = window.Element;
globalThis.Node = window.Node;
globalThis.HTMLElement = window.HTMLElement;
globalThis.HTMLDetailsElement = window.HTMLDetailsElement;
globalThis.NodeFilter = window.NodeFilter;
globalThis.CustomEvent = window.CustomEvent;
globalThis.localStorage = window.localStorage;
globalThis.sessionStorage = window.sessionStorage;
globalThis.CSS = { escape: (value) => String(value).replace(/["\\]/g, '\\$&') };
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.scrollTo = () => {};
window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
window.alert = () => {};
globalThis.alert = () => {};

const rows = [
  { id: 'conv-kiln', title: 'Fire the kiln schedule' },
  { id: 'conv-glaze', title: 'Mix the glaze batches' },
].map((row, index) => ({ ...row, messageCount: 60, updatedAt: `2031-04-0${3 - index}T10:00:00.000Z`, sdkSessionId: `sid-${row.id}` }));

const freshHistory = (row) => Array.from({ length: 60 }, (_, index) => ({
  id: `${row.id}-${String(index + 1).padStart(3, '0')}`,
  role: index % 2 ? 'assistant' : 'user',
  text: `Line ${index + 1} of ${row.title}`,
  timestamp: new Date(Date.UTC(2031, 3, 1, 9, 0, index)).toISOString(),
}));
const history = new Map();
// Off: a read of the rows after a message answers none. On: the next page.
let pagesOn = false;

function page(conversationId, params) {
  const all = history.get(conversationId);
  const limit = Math.min(100, Number(params.get('limit')) || 20);
  const around = params.get('aroundMessageId');
  const before = params.get('beforeMessageId');
  const after = params.get('afterMessageId');
  if (after && pagesOn) {
    const start = all.findIndex((message) => message.id === after) + 1;
    return { slice: all.slice(start, start + limit), start, end: Math.min(all.length, start + limit) };
  }
  if (after) return { slice: [], start: all.length, end: all.length };
  let start = Math.max(0, all.length - limit);
  if (around) {
    const at = all.findIndex((message) => message.id === around);
    if (at < 0) return { slice: [], start: 0, end: 0 };
    start = Math.max(0, Math.min(all.length - limit, at - Math.floor((limit - 1) / 2)));
  } else if (before) {
    const at = all.findIndex((message) => message.id === before);
    start = Math.max(0, at - limit);
    return { slice: all.slice(start, at), start, end: at };
  }
  return { slice: all.slice(start, start + limit), start, end: Math.min(all.length, start + limit) };
}

// A hold: requests it matches wait until it is released.
const holds = [];
function hold(matches) {
  let release;
  const entry = { matches, gate: new Promise((resolve) => { release = resolve; }) };
  entry.release = () => {
    holds.splice(holds.indexOf(entry), 1);
    release();
  };
  holds.push(entry);
  return entry;
}
const isRead = (id, { around = null } = {}) => (request) => request.method === 'GET'
  && request.path === `/api/conversation/${id}`
  && !request.params.get('beforeMessageId')
  && !request.params.get('afterMessageId')
  // The send's own look at the chat (one message) is not a read of the open.
  && request.params.get('limit') !== '1'
  && (around === null ? true : !!request.params.get('aroundMessageId') === around);
const isSend = (id) => (request) => request.method === 'POST' && request.path === '/api/message' && JSON.parse(request.body).conversationId === id;

// A send the relay stored whose answer waits (its echo may come first).
const answerHolds = [];
function holdAnswer(matches) {
  let release;
  const entry = { matches, gate: new Promise((resolve) => { release = resolve; }) };
  entry.release = () => {
    answerHolds.splice(answerHolds.indexOf(entry), 1);
    release();
  };
  answerHolds.push(entry);
  return entry;
}

// A failure: the next request it matches gets this answer instead (once).
// `stores`: a send the relay stored before the answer went wrong.
const failures = [];
function fail(matches, { status = 500, payload = { error: 'The kiln room is closed.' }, stores = false } = {}) {
  failures.push({ matches, status, payload, stores });
}
const takeFailure = (request) => {
  const at = failures.findIndex((entry) => entry.matches(request));
  return at < 0 ? null : failures.splice(at, 1)[0];
};

let refuseSends = false;
const requests = [];
// Every send of a test, so the next test starts with none pending.
const posted = [];
globalThis.fetch = async (url, opts = {}) => {
  const parsed = new URL(String(url), 'http://localhost');
  const method = String(opts.method || 'GET');
  const request = { path: parsed.pathname, method, params: parsed.searchParams, body: opts.body };
  requests.push(request);
  const respond = (payload, status = 200) => ({ ok: status < 400, status, headers: new window.Headers(), json: async () => payload });
  const held = holds.find((entry) => entry.matches(request));
  // A send waits before the relay stores it; a read reads now and its answer waits.
  if (held && method === 'POST') await held.gate;
  if (parsed.pathname === '/api/message' && method === 'POST') {
    const body = JSON.parse(opts.body);
    posted.push(body);
    const failure = takeFailure(request);
    if (failure) {
      if (failure.stores) history.get(body.conversationId).push({ id: body.messageId, role: 'user', text: body.text, timestamp: new Date(Date.UTC(2031, 3, 2, 9, 0, history.get(body.conversationId).length)).toISOString() });
      return respond(failure.payload, failure.status);
    }
    if (refuseSends) return respond({ error: 'The kiln model is no longer available.', code: 'MODEL_UNAVAILABLE' }, 409);
    history.get(body.conversationId).push({ id: body.messageId, role: 'user', text: body.text, timestamp: new Date(Date.UTC(2031, 3, 2, 9, 0, history.get(body.conversationId).length)).toISOString() });
    await answerHolds.find((entry) => entry.matches(request))?.gate;
    // The relay says when it stored it (it echoes a send to every page but the sender's).
    return respond({ conversationId: body.conversationId, messageId: body.messageId, timestamp: history.get(body.conversationId).at(-1).timestamp });
  }
  if (parsed.pathname === '/api/conversations') {
    return respond({ conversations: rows, knownConversationIds: rows.map((row) => row.id), pageInfo: { hasMore: false, nextCursor: null } });
  }
  const conversation = parsed.pathname.match(/^\/api\/conversation\/([^/]+)$/);
  const row = conversation ? rows.find((candidate) => candidate.id === conversation[1]) : null;
  if (row && method === 'GET') {
    const { slice, start, end } = page(row.id, parsed.searchParams);
    const all = [...history.get(row.id)];
    const first = slice[0];
    const last = slice[slice.length - 1];
    const answer = respond({
      id: row.id,
      title: row.title,
      sdkSessionId: row.sdkSessionId,
      runtimeSession: { sdkSessionId: row.sdkSessionId },
      draftText: '',
      draftUpdatedAt: null,
      messages: slice,
      pageInfo: {
        hasMore: start > 0,
        hasMoreOlder: start > 0,
        hasMoreNewer: end < all.length,
        nextCursor: first ? { beforeMessageId: first.id, beforeTimestamp: first.timestamp } : null,
        olderCursor: first ? { beforeMessageId: first.id, beforeTimestamp: first.timestamp } : null,
        newerCursor: last ? { afterMessageId: last.id, afterTimestamp: last.timestamp } : null,
      },
    });
    const failure = takeFailure(request);
    if (held) await held.gate;
    return failure ? respond(failure.payload, failure.status) : answer;
  }
  if (held) await held.gate;
  return respond({});
};

const socketHandlers = new Map();
globalThis.io = () => ({
  connected: true,
  on: (event, handler) => socketHandlers.set(event, handler),
  emit() {},
  connect() {},
});

const store = await import('./store.js');
const journal = await import('./journal-view.js');
const conversationView = await import('./conversation-view.js');
const { conversationPayloadCache } = await import('./conversation-payload-cache.mjs');
const { connectSocket } = await import('./socket-handlers.js');
await connectSocket({
  refreshCurrentView: async () => {},
  refreshSessionWorkerStatus: async () => {},
  refreshModelCatalog: async () => {},
  updateModelCatalogState: () => {},
  applyConversationWorkspaceRootUpdate: () => {},
  applyConversationTitleUpdate: () => {},
  syncChatTitleControls: () => {},
  applyConversationPreferencesForConversation: () => {},
});

const el = (id) => document.getElementById(id);
const settle = async () => {
  for (let round = 0; round < 10; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};
// The pane's own .msg[data-message-id] rows, in order: what `:scope > .msg[data-message-id]`
// selects, read from the children (JSDOM's selector engine walks the whole page for
// `:scope >`, most of these tests' own time).
const messageRows = () => [...el('messages').children].filter((node) => node.classList.contains('msg') && node.hasAttribute('data-message-id'));
const shownIds = () => messageRows().map((node) => node.dataset.messageId);
const readsOf = (id) => requests.filter(isRead(id));
const shownTexts = (text) => [...el('messages').querySelectorAll('.msg.user')].filter((node) => node.textContent.includes(text));

// The composer's send, as the Send button makes it; resolves when the POST
// was answered.
function send(text) {
  for (const [id, value] of [['model-select', 'claude-sonnet-5-5'], ['reasoning-effort-select', 'high'], ['mode-select', 'agent']]) {
    el(id).innerHTML = `<option value="${value}">${value}</option>`;
    el(id).value = value;
  }
  el('msg-input').value = text;
  return conversationView.sendMessage();
}
const sentIdOf = (text) => {
  const post = requests.find((request) => request.method === 'POST' && request.path === '/api/message' && JSON.parse(request.body).text === text);
  return post ? JSON.parse(post.body).messageId : null;
};
// What the relay says over the socket once it has the message: the echo to
// this page, then a worker claiming it (which ends its pending entry).
function echo(conversationId, text) {
  const messageId = sentIdOf(text);
  assert.ok(messageId, 'the message was posted');
  // The relay's echo carries the timestamp it stored the message at.
  const timestamp = history.get(conversationId)?.find((message) => message.id === messageId)?.timestamp;
  socketHandlers.get('user_message')({ conversationId, messageId, senderClientId: store.CLIENT_ID, message: { id: messageId, role: 'user', text, ...(timestamp ? { timestamp } : {}) } });
}
function claim(conversationId, text) {
  socketHandlers.get('message_status')({ conversationId, messageId: sentIdOf(text), status: 'processing' });
}
function relayTakes(conversationId, text) {
  echo(conversationId, text);
  claim(conversationId, text);
  assert.equal(store.hasPendingUserMessageForConversation(conversationId), false, 'nothing is pending any more');
}

test.before(async () => {
  await journal.refreshConversations({ preservePagination: false });
});

test.beforeEach(async () => {
  while (holds.length) holds[0].release();
  await settle();
  // A send no worker took in its test is taken now.
  for (const body of posted.splice(0)) socketHandlers.get('message_status')({ conversationId: body.conversationId, messageId: body.messageId, status: 'processing' });
  failures.length = 0;
  refuseSends = false;
  pagesOn = false;
  for (const row of rows) history.set(row.id, freshHistory(row));
  conversationPayloadCache.clear();
  localStorage.clear();
  await journal.openConversation('conv-glaze');
  await settle();
  requests.length = 0;
});

// The tests set these two switches of the fake relay.
export const setPagesOn = (on) => { pagesOn = on; };
export const setRefuseSends = (on) => { refuseSends = on; };

const anchorAt = (messageId) => store.saveConversationReadingAnchor('conv-kiln', { messageId, offsetPx: 0, atTail: false });
const aroundOf = (id) => readsOf(id).map((read) => read.params.get('aroundMessageId'));

// A row the open put back itself (the end read failed) is provisional: the
// newer pages put it in the relay's order once one holds it.
const isAfter = (id) => (request) => request.method === 'GET' && request.path === `/api/conversation/${id}` && !!request.params.get('afterMessageId');
const relayIds = () => history.get('conv-kiln').map((message) => message.id);
const inRelayOrder = (ids) => {
  const order = relayIds();
  return [...ids].sort((a, b) => order.indexOf(a) - order.indexOf(b));
};
const keptIds = () => conversationPayloadCache.peekWindow('conv-kiln').messages.map((message) => message.id);
const nodeOf = (id) => messageRows().find((node) => node.dataset.messageId === id) ?? null;
function pushRows(count, label) {
  const all = history.get('conv-kiln');
  for (let index = 0; index < count; index += 1) {
    all.push({ id: `conv-kiln-${label}-${index + 1}`, role: index % 2 ? 'user' : 'assistant', text: `${label} ${index + 1}`, timestamp: new Date(Date.UTC(2031, 3, 2, 9, 0, all.length)).toISOString() });
  }
}

// The order of a chat with a row the page put back (own-sends-since-open.mjs,
// its invariant): one table over the send's POST (out, echoed before its
// answer, answered, answered late (after the switch back), failed), a reply (none, stored just before the send, landing under it), the
// one end read of the open (answers, fails), what is written while away (0,
// under a page, over a page), where the reader is on the switch back (the
// end, the history) and what they do then (page down, switch away and back).
// At every step the rows the relay holds are in its order, each once, an
// unconfirmed own row last, the kept window as shown (its rows and which are
// unconfirmed); a live row from the relay is shown where the window reaches
// the end, else held back below it; an echo confirms the own row there and
// nowhere else. Paged to the end, the window is every row from its first on,
// nothing missing. Each case has its own row ids: the page leaves out a live
// row it has seen.
const messagesPane = el('messages');
// The rows, not the live bubble a claim draws (it carries the message's id too).
const rowIds = () => messageRows().filter((node) => node.id !== 'thinking-indicator').map((node) => node.dataset.messageId);
let readerInHistory = false;
Object.defineProperty(messagesPane, 'scrollHeight', { configurable: true, get: () => (readerInHistory ? 10000 : 0) });
Object.defineProperty(messagesPane, 'clientHeight', { configurable: true, get: () => (readerInHistory ? 500 : 0) });
const liveReply = (row) => socketHandlers.get('assistant_message')({ conversationId: 'conv-kiln', messageId: row.id, message: { ...row } });
let caseNo = 0;
function storeReply(label) {
  pushRows(1, `${label}-c${caseNo}`);
  const row = history.get('conv-kiln').at(-1);
  liveReply({ ...row, role: 'assistant' });
  return row.id;
}
// Where the window on the page reaches the end the live row is on it, else it waits below.
function assertLiveRow(id, step) {
  if (conversationView.isConversationWindowAtTail()) assert.ok(rowIds().includes(id), `${step}: the live row is shown (${rowIds().slice(-4).join(' ')})`);
  else assert.ok(conversationView.getHeldBackLiveRowIds().includes(id), `${step}: the live row waits below the window`);
}
const unconfirmed = (id) => nodeOf(id)?.dataset.ownSendProvisional === '1';
async function awayAndBack({ inHistory }) {
  await journal.openConversation('conv-glaze');
  await settle();
  readerInHistory = inHistory;
  const kept = keptIds().filter((id) => relayIds().includes(id));
  store.saveConversationReadingAnchor('conv-kiln', inHistory
    ? { messageId: kept[Math.min(5, kept.length - 1)], offsetPx: 0, atTail: false }
    : { messageId: kept.at(-1), offsetPx: 0, atTail: true });
}
async function backAgain() {
  await journal.openConversation('conv-kiln');
  await settle();
}
function assertOrder(ownId, { stored, failed }, step) {
  const shown = rowIds();
  // An own row the relay holds but the page has not seen confirmed (its echo missed) floats on, last.
  const held = shown.filter((id) => relayIds().includes(id) && !unconfirmed(id));
  assert.deepEqual(held, inRelayOrder(held), `${step}: the relay's rows in its order (${shown.join(' ')})`);
  assert.equal(new Set(shown).size, shown.length, `${step}: each row once (${shown.filter((id, at) => shown.indexOf(id) !== at).join(' ')} twice; ${shown.slice(-4).join(' ')})`);
  if (failed) assert.equal(shown.includes(ownId), false, `${step}: no row for the failed send`);
  else if (!stored || unconfirmed(ownId)) assert.equal(shown.at(-1), ownId, `${step}: the unconfirmed own row last (${shown.slice(-3).join(' ')})`);
  if (!stored && !failed) assert.ok(unconfirmed(ownId), `${step}: a row the relay does not hold is not confirmed`);
  assert.deepEqual(keptIds(), shown, `${step}: the kept window is what the page shows`);
  const keptUnconfirmed = conversationPayloadCache.peekWindow('conv-kiln').messages.filter((message) => message.ownSendProvisional).map((message) => message.id);
  assert.deepEqual(keptUnconfirmed, shown.filter(unconfirmed), `${step}: the kept window's unconfirmed rows are the page's`);
}
async function pageToEnd(ownId, flags, step) {
  for (let pages = 0; !conversationView.isConversationWindowAtTail() && pages < 12; pages += 1) {
    await conversationView.loadNewerConversationMessages();
    await settle();
    assertOrder(ownId, flags, `${step}, page ${pages + 1}`);
  }
  assert.equal(conversationView.isConversationWindowAtTail(), true, `${step}: paged on to the end`);
  const shown = rowIds();
  const relay = shown.filter((id) => relayIds().includes(id));
  const all = relayIds();
  assert.deepEqual(relay, all.slice(all.indexOf(relay[0])), `${step}: every row from the window's first on (${relay.join(' ')})`);
  if (flags.stored) assert.ok(shown.includes(ownId), `${step}: the own row is there`);
  // The relay pages on from the cursor's timestamp when its id is gone: it is the relay row's, never a floating row's.
  for (const read of requests.slice(caseRequestsFrom).filter(isAfter('conv-kiln'))) {
    const row = history.get('conv-kiln').find((message) => message.id === read.params.get('afterMessageId'));
    assert.ok(row, `${step}: pages on from a row of the relay`);
    assert.equal(read.params.get('afterTimestamp') || row.timestamp, row.timestamp, `${step}: the cursor's timestamp is its row's`);
  }
}
let caseRequestsFrom = 0;

const table = [];
for (const post of ['out', 'echoed', 'answered', 'late', 'failed']) { // i18n-ignore: the cases' ids
  for (const reply of ['none', 'before', 'under']) {
    for (const endRead of ['answers', 'fails']) {
      for (const away of [0, 7, 25]) {
        for (const reader of ['end', 'history']) {
          for (const action of ['page down', 'switch back']) table.push({ post, reply, endRead, away, reader, action });
        }
      }
    }
  }
}
// The cases of one post value (out, echoed, answered, late, failed) and one reply value (none, before, under).
export function orderTable(only, reply) {
const rows = table.filter((entry) => entry.post === only && entry.reply === reply);
if (rows.length === 0) throw new Error(`order table: no cases for post ${only}, reply ${reply}`);
for (const row of rows) {
  const name = Object.entries(row).map(([key, value]) => `${key} ${value}`).join(', ');
  test(`order table: ${name}`, async () => {
    const { post, reply, endRead, away, reader, action } = row;
    pagesOn = true;
    readerInHistory = false;
    caseNo += 1;
    // 42 rows: the read around 012 (40) does not reach the end, 25 more are over a page (20).
    history.get('conv-kiln').length = 42;
    history.get('conv-glaze').length = 2;
    caseRequestsFrom = requests.length;
    anchorAt('conv-kiln-012');
    const around = hold(isRead('conv-kiln', { around: true }));
    if (endRead === 'fails') fail(isRead('conv-kiln', { around: false }));
    const postHeld = hold(isSend('conv-kiln'));
    if (post === 'failed') fail(isSend('conv-kiln'), { status: 502, payload: { error: 'Gateway' }, stores: false }); // i18n-ignore: the case id
    const opening = journal.openConversation('conv-kiln');
    await settle();
    // Stored after the open's first read, before the send.
    const before = reply === 'before' ? storeReply('before') : null;
    const text = `Glaze the pitcher (${name})`;
    const sending = send(text);
    await settle();
    around.release();
    await opening;
    await settle();
    const ownId = sentIdOf(text);
    const flags = { stored: post === 'echoed' || post === 'answered', failed: post === 'failed' }; // i18n-ignore: the case id
    const answerHeld = post === 'echoed' ? holdAnswer(isSend('conv-kiln')) : null;
    assert.equal(rowIds().at(-1), ownId, 'the row the open put back, last');
    if (before) assert.ok(rowIds().includes(before), 'the row stored while the chat opened is shown');
    // The POST's answer says when the relay stored it; the relay echoes to every page but the
    // sender's, so 'echoed' is an echo before that answer, should one come.
    const answer = async () => {
      postHeld.release();
      await settle();
      if (post === 'echoed') {
        const atEnd = conversationView.isConversationWindowAtTail();
        echo('conv-kiln', text);
        await settle();
        assert.equal(unconfirmed(ownId), !atEnd, atEnd ? 'echoed at the end: the relay\'s row' : 'echoed above the end: it floats on');
        answerHeld.release();
      }
      await sending;
      await settle();
      // A worker takes it (no bubble of a queued message stays).
      if (post !== 'failed') claim('conv-kiln', text); // i18n-ignore: the case id
      await settle();
    };
    if (post !== 'out' && post !== 'late') await answer();
    assertOrder(ownId, flags, 'after the POST');
    if (reply === 'under') {
      const under = storeReply('under');
      await settle();
      assertLiveRow(under, 'the reply');
    }
    assertOrder(ownId, flags, 'after the reply');
    await awayAndBack({ inHistory: reader === 'history' });
    pushRows(away, `away-c${caseNo}`);
    await backAgain();
    assertOrder(ownId, flags, 'after the switch back');
    if (post === 'late') {
      // Answered only now, the reader where they came back to.
      await answer();
      flags.stored = true;
      assertOrder(ownId, flags, 'after the late POST');
    }
    if (action === 'switch back') {
      await awayAndBack({ inHistory: reader === 'history' });
      await backAgain();
      assertOrder(ownId, flags, 'after the second switch back');
    }
    await pageToEnd(ownId, flags, action);
    // Away and back once more, at the end: nothing is lost on the next switch.
    await awayAndBack({ inHistory: false });
    await backAgain();
    assertOrder(ownId, flags, 'after the last switch back');
    await pageToEnd(ownId, flags, 'after the last switch back');
    readerInHistory = false;
  });
}
}

export {
  el,
  settle,
  shownIds,
  readsOf,
  shownTexts,
  send,
  sentIdOf,
  echo,
  claim,
  relayTakes,
  history,
  requests,
  posted,
  hold,
  holds,
  holdAnswer,
  fail,
  isRead,
  isSend,
  socketHandlers,
  store,
  journal,
  conversationView,
  conversationPayloadCache,
  anchorAt,
  aroundOf,
  isAfter,
  relayIds,
  inRelayOrder,
  keptIds,
  nodeOf,
  pushRows,
};

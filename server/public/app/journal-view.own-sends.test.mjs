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
const shownIds = () => [...el('messages').querySelectorAll(':scope > .msg[data-message-id]')].map((node) => node.dataset.messageId);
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

test('after a reload, a send whose claim comes before the window around the place read keeps its row: the end is read after the send', async () => {
  store.saveConversationReadingAnchor('conv-kiln', { messageId: 'conv-kiln-012', offsetPx: 0, atTail: false });
  const jumps = conversationView.getTranscriptJumpEpoch();
  const around = hold(isRead('conv-kiln', { around: true }));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  await send('Stack the clay jars');
  relayTakes('conv-kiln', 'Stack the clay jars');
  around.release();
  await opening;
  await settle();
  assert.equal(shownTexts('Stack the clay jars').length, 1, 'the message is on the page');
  assert.equal(conversationView.getTranscriptJumpEpoch(), jumps, 'no jump into the history is counted: the end is shown');
  assert.equal(conversationView.isConversationWindowAtTail(), true, 'the end, where the message is');
  assert.equal(shownIds().at(-1), sentIdOf('Stack the clay jars'));
});

test('a claim that comes before the send\'s own answer, and an end read answered after both: one row, at the end', async () => {
  store.saveConversationReadingAnchor('conv-kiln', { messageId: 'conv-kiln-012', offsetPx: 0, atTail: false });
  const around = hold(isRead('conv-kiln', { around: true }));
  const end = hold(isRead('conv-kiln', { around: false }));
  const post = hold(isSend('conv-kiln'));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  const sending = send('Wedge the clay');
  await settle();
  around.release();
  await settle();
  // A worker took the message; the send's HTTP answer is late, and the
  // answer of a read of the end made before it later still.
  relayTakes('conv-kiln', 'Wedge the clay');
  post.release();
  await sending;
  await settle();
  end.release();
  await opening;
  await settle();
  assert.equal(shownTexts('Wedge the clay').length, 1, 'the message is on the page');
  assert.equal(conversationView.isConversationWindowAtTail(), true);
});

test('a refused send leaves the reader at the place read', async () => {
  store.saveConversationReadingAnchor('conv-kiln', { messageId: 'conv-kiln-012', offsetPx: 0, atTail: false });
  refuseSends = true;
  const around = hold(isRead('conv-kiln', { around: true }));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  await send('Glaze the urn');
  around.release();
  await opening;
  // Before the loaders page on from the window's edges.
  assert.equal(readsOf('conv-kiln').length, 1, 'no read of the end');
  assert.ok(shownIds().includes('conv-kiln-012'));
  assert.equal(conversationView.isConversationWindowAtTail(), false, 'the window around the place read');
  await settle();
});

test('a send while the end is read (the message read is gone) is in what is drawn, once, with no second read of the end', async () => {
  store.saveConversationReadingAnchor('conv-kiln', { messageId: 'conv-kiln-gone', offsetPx: 0, atTail: false });
  const end = hold(isRead('conv-kiln', { around: false }));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  assert.equal(readsOf('conv-kiln').length, 2, 'the end is being read');
  await send('Trim the bowl');
  relayTakes('conv-kiln', 'Trim the bowl');
  end.release();
  await opening;
  await settle();
  assert.equal(shownTexts('Trim the bowl').length, 1, 'the message is on the page');
  assert.equal(readsOf('conv-kiln').length, 2, 'the end is not read again');
  assert.equal(shownIds().at(-1), sentIdOf('Trim the bowl'));
});

test('a send during the switch back to a kept window is in the merged window', async () => {
  await journal.openConversation('conv-kiln');
  await settle();
  await journal.openConversation('conv-glaze');
  await settle();
  requests.length = 0;
  const end = hold(isRead('conv-kiln'));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  await send('Load the vase shelf');
  relayTakes('conv-kiln', 'Load the vase shelf');
  end.release();
  await opening;
  await settle();
  assert.equal(shownTexts('Load the vase shelf').length, 1, 'the message is on the page');
  assert.equal(shownIds().at(-1), sentIdOf('Load the vase shelf'));
});

test('a send before a search jump lands: the end is shown, where the message is, not the message jumped to', async () => {
  const jumps = conversationView.getTranscriptJumpEpoch();
  const around = hold(isRead('conv-kiln', { around: true }));
  const opening = journal.openConversation('conv-kiln', { focusMessageId: 'conv-kiln-012' });
  await settle();
  await send('Sand the urn base');
  relayTakes('conv-kiln', 'Sand the urn base');
  around.release();
  await opening;
  await settle();
  assert.equal(shownTexts('Sand the urn base').length, 1, 'the message is on the page');
  assert.equal(conversationView.isConversationWindowAtTail(), true);
  assert.deepEqual(readsOf('conv-kiln').map((read) => read.params.get('aroundMessageId')), ['conv-kiln-012', null], 'the end after the jump\'s read');
  assert.equal(shownIds().at(-1), sentIdOf('Sand the urn base'));
  assert.equal(conversationView.getTranscriptJumpEpoch(), jumps, 'the jump is not counted');
});

test('a send in another chat does not cost this chat its place read', async () => {
  store.saveConversationReadingAnchor('conv-kiln', { messageId: 'conv-kiln-012', offsetPx: 0, atTail: false });
  // Sent in the chat on screen; its answer comes once the next chat is open.
  const post = hold(isSend('conv-glaze'));
  const sending = send('Order more glaze');
  await settle();
  const opening = journal.openConversation('conv-kiln');
  post.release();
  await opening;
  // Before the loaders page on from the window's edges.
  assert.equal(readsOf('conv-kiln').length, 1, 'no read of the end');
  assert.ok(shownIds().includes('conv-kiln-012'));
  assert.equal(conversationView.isConversationWindowAtTail(), false, 'the window around the place read');
  await sending;
  await settle();
});

const anchorAt = (messageId) => store.saveConversationReadingAnchor('conv-kiln', { messageId, offsetPx: 0, atTail: false });
const aroundOf = (id) => readsOf(id).map((read) => read.params.get('aroundMessageId'));

test('the one end read fails: the window around the place read stands, the sent row at its bottom, newer messages to jump to', async () => {
  anchorAt('conv-kiln-012');
  const around = hold(isRead('conv-kiln', { around: true }));
  fail(isRead('conv-kiln', { around: false }));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  await send('Fill the clay jars');
  around.release();
  await opening;
  assert.deepEqual(aroundOf('conv-kiln'), ['conv-kiln-012', null], 'the end was read once');
  assert.ok(shownIds().includes('conv-kiln-012'), 'not an empty chat: the answer held');
  assert.equal(shownIds().at(-1), sentIdOf('Fill the clay jars'));
  assert.equal(shownTexts('Fill the clay jars').length, 1);
  assert.equal(conversationView.isConversationWindowAtTail(), false, 'newer messages exist: the jump to the end is offered');
  await settle();
  assert.equal(shownTexts('Fill the clay jars').length, 1);
});

test('the one end read fails on a reopened chat: the drawn copy is not blanked, the sent row at its bottom', async () => {
  await journal.openConversation('conv-kiln');
  await settle();
  await journal.openConversation('conv-glaze');
  await settle();
  anchorAt('conv-kiln-012');
  requests.length = 0;
  const first = hold(isRead('conv-kiln'));
  let reads = 0;
  // The open's first read is held; the read after the send fails.
  fail((request) => isRead('conv-kiln')(request) && (reads += 1) === 2);
  const opening = journal.openConversation('conv-kiln');
  await settle();
  await send('Wrap the urn');
  first.release();
  await opening;
  await settle();
  assert.equal(reads, 2, 'one more read after the first');
  assert.ok(shownIds().length > 10, 'not an empty chat');
  assert.ok(shownIds().every((id) => id.startsWith('conv-kiln-') || id === sentIdOf('Wrap the urn')), 'the chat opened, not the one before');
  assert.equal(shownIds().at(-1), sentIdOf('Wrap the urn'));
  assert.equal(shownTexts('Wrap the urn').length, 1);
});

test('a send whose POST never answers: the open does not wait for it, the new chat shows at once with the row at its end', async () => {
  anchorAt('conv-kiln-012');
  const around = hold(isRead('conv-kiln', { around: true }));
  const post = hold(isSend('conv-kiln'));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  const sending = send('Glaze the tall vase');
  await settle();
  around.release();
  await opening;
  assert.ok(shownIds().includes('conv-kiln-060'), 'the chat\'s rows, not the previous chat\'s');
  assert.ok(!shownIds().some((id) => id.startsWith('conv-glaze-')));
  assert.equal(shownIds().at(-1), sentIdOf('Glaze the tall vase'), 'the row at the end');
  assert.equal(shownTexts('Glaze the tall vase').length, 1);
  post.release();
  await sending;
  echo('conv-kiln', 'Glaze the tall vase');
  await settle();
  assert.equal(shownTexts('Glaze the tall vase').length, 1, 'once, also when the echo comes');
});

const steps = {
  echo: (text) => echo('conv-kiln', text),
  claim: (text) => claim('conv-kiln', text),
};
const orders = [['echo', 'claim', 'lands'], ['echo', 'lands', 'claim'], ['claim', 'echo', 'lands'], ['claim', 'lands', 'echo'], ['lands', 'echo', 'claim'], ['lands', 'claim', 'echo']];
for (const order of orders) {
  test(`claim, echo and the open's answer as ${order.join(', ')}, then a later read: one row`, async () => {
    anchorAt('conv-kiln-012');
    const text = `Fire batch ${order.join(' ')}`;
    const around = hold(isRead('conv-kiln', { around: true }));
    const opening = journal.openConversation('conv-kiln');
    await settle();
    await send(text);
    for (const step of order) {
      if (step === 'lands') {
        around.release();
        await opening;
      } else steps[step](text);
      await settle();
      if (step === 'lands' || order.indexOf('lands') < order.indexOf(step)) assert.equal(shownTexts(text).length, 1, `after ${step}`);
    }
    assert.equal(shownIds().at(-1), sentIdOf(text));
    // A later read of the chat (away and back): it holds the message.
    await journal.openConversation('conv-glaze');
    await settle();
    await journal.openConversation('conv-kiln');
    await settle();
    assert.equal(shownTexts(text).length, 1, 'after the later read');
    assert.equal(shownIds().filter((id) => id === sentIdOf(text)).length, 1);
  });
}

test('a send during the one end read: both rows once, in the order sent', async () => {
  anchorAt('conv-kiln-012');
  const around = hold(isRead('conv-kiln', { around: true }));
  const end = hold(isRead('conv-kiln', { around: false }));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  await send('Sort the bowls');
  around.release();
  await settle();
  assert.deepEqual(aroundOf('conv-kiln'), ['conv-kiln-012', null], 'the end is being read');
  await send('Sort the urns');
  end.release();
  await opening;
  await settle();
  assert.deepEqual(aroundOf('conv-kiln'), ['conv-kiln-012', null], 'no further read of the end');
  assert.equal(shownTexts('Sort the bowls').length, 1);
  assert.equal(shownTexts('Sort the urns').length, 1);
  assert.deepEqual(shownIds().slice(-2), [sentIdOf('Sort the bowls'), sentIdOf('Sort the urns')]);
});

for (const status of [502, 504, 408]) {
  test(`a ${status} on the POST is no refusal (the message may be stored): the end is shown, the row once`, async () => {
    anchorAt('conv-kiln-012');
    const text = `Cool the kiln ${status}`;
    fail(isSend('conv-kiln'), { status, payload: { error: 'Gateway' }, stores: true });
    const around = hold(isRead('conv-kiln', { around: true }));
    const opening = journal.openConversation('conv-kiln');
    await settle();
    await send(text);
    around.release();
    await opening;
    assert.deepEqual(aroundOf('conv-kiln'), ['conv-kiln-012', null]);
    assert.equal(shownTexts(text).length, 1);
    assert.equal(shownIds().at(-1), sentIdOf(text));
    await settle();
  });
}

test('a 409 for a message id the relay already holds is no refusal: the end is shown, the row once', async () => {
  anchorAt('conv-kiln-012');
  fail(isSend('conv-kiln'), { status: 409, payload: { error: 'Already sent.', code: 'DUPLICATE_MESSAGE_ID' }, stores: true });
  const around = hold(isRead('conv-kiln', { around: true }));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  await send('Stack the saggars');
  around.release();
  await opening;
  assert.deepEqual(aroundOf('conv-kiln'), ['conv-kiln-012', null]);
  assert.equal(shownTexts('Stack the saggars').length, 1);
  assert.equal(conversationView.isConversationWindowAtTail(), true);
  await settle();
});

const refusals = [
  ['a 400', { status: 400, payload: { error: 'The text is too long for the kiln log.' } }],
  ['a 403', { status: 403, payload: { error: 'Not allowed in the kiln room.' } }],
  ['a 409 of another kind', { status: 409, payload: { error: 'The kiln model left.', code: 'MODEL_UNAVAILABLE' } }],
  ['an answer that the same text was just sent', { status: 200, payload: { ok: true, duplicate: true, queued: false } }],
];
for (const [label, answer] of refusals) {
  test(`${label} on the POST: nothing was stored under the id, the reader stays at the place read`, async () => {
    anchorAt('conv-kiln-012');
    const text = `Bisque the cups (${label})`;
    fail(isSend('conv-kiln'), answer);
    const around = hold(isRead('conv-kiln', { around: true }));
    const opening = journal.openConversation('conv-kiln');
    await settle();
    await send(text);
    around.release();
    await opening;
    // Before the loaders page on from the window's edges.
    assert.equal(readsOf('conv-kiln').length, 1, 'no read of the end');
    assert.ok(shownIds().includes('conv-kiln-012'));
    assert.equal(shownTexts(text).length, 0, 'no row for it');
    assert.equal(conversationView.isConversationWindowAtTail(), false);
    await settle();
  });
}

test('an open the reader left while it ends applies nothing more', async () => {
  let first = true;
  const questions = hold((request) => request.path === '/api/relay-questions' && first && !(first = false));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  assert.equal(holds.includes(questions) && !first, true, 'the open waits at the questions');
  await journal.openConversation('conv-glaze');
  await settle();
  requests.length = 0;
  questions.release();
  await opening;
  await settle();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(requests.filter((request) => request.path.startsWith('/api/context/')).map((request) => request.path), [], 'no context look-up for the chat left');
  assert.ok(shownIds().every((id) => id.startsWith('conv-glaze-')));
});

test('the end read after a first answer that was the end fails: that answer stands with the row, newer messages to jump to', async () => {
  const end = hold(isRead('conv-kiln', { around: false }));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  await send('Pack the kiln shelf');
  fail(isRead('conv-kiln', { around: false }));
  end.release();
  await opening;
  assert.deepEqual(aroundOf('conv-kiln'), [null, null], 'the end, then the end once more');
  assert.ok(shownIds().includes('conv-kiln-060'), 'the first answer');
  assert.equal(shownIds().at(-1), sentIdOf('Pack the kiln shelf'));
  assert.equal(conversationView.isConversationWindowAtTail(), false, 'newer messages may exist past the first answer');
  await settle();
});

test('a jump to a message in the end, with a send while it loads: the message jumped to is not scrolled to', async () => {
  const end = hold(isRead('conv-kiln'));
  const opening = journal.openConversation('conv-kiln', { focusMessageId: 'conv-kiln-055' });
  await settle();
  await send('Check the cones');
  end.release();
  await opening;
  await settle();
  const target = el('messages').querySelector('.msg[data-message-id="conv-kiln-055"]');
  assert.ok(target, 'the message is in the window');
  assert.equal(target.classList.contains('msg-search-target'), false, 'not marked as jumped to');
  assert.equal(shownIds().at(-1), sentIdOf('Check the cones'));
});

test('a jump to a message in the end, with no send: it is scrolled to (the test above can fail)', async () => {
  await journal.openConversation('conv-kiln', { focusMessageId: 'conv-kiln-055' });
  await settle();
  assert.equal(el('messages').querySelector('.msg[data-message-id="conv-kiln-055"]')?.classList.contains('msg-search-target'), true);
});

test('another chat opened while the one end read is out: the first open draws nothing', async () => {
  anchorAt('conv-kiln-012');
  const around = hold(isRead('conv-kiln', { around: true }));
  const end = hold(isRead('conv-kiln', { around: false }));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  await send('Sweep the kiln room');
  around.release();
  await settle();
  assert.deepEqual(aroundOf('conv-kiln'), ['conv-kiln-012', null], 'the end is being read');
  await journal.openConversation('conv-glaze');
  await settle();
  end.release();
  await opening;
  await settle();
  assert.ok(shownIds().length > 0);
  assert.ok(shownIds().every((id) => id.startsWith('conv-glaze-')), 'the chat opened last');
});

// A row the open put back itself (the end read failed) is provisional: the
// newer pages put it in the relay's order once one holds it.
const isAfter = (id) => (request) => request.method === 'GET' && request.path === `/api/conversation/${id}` && !!request.params.get('afterMessageId');
const relayIds = () => history.get('conv-kiln').map((message) => message.id);
const inRelayOrder = (ids) => {
  const order = relayIds();
  return [...ids].sort((a, b) => order.indexOf(a) - order.indexOf(b));
};
const keptIds = () => conversationPayloadCache.peekWindow('conv-kiln').messages.map((message) => message.id);
const nodeOf = (id) => el('messages').querySelector(`:scope > .msg[data-message-id="${id}"]`);
function pushRows(count, label) {
  const all = history.get('conv-kiln');
  for (let index = 0; index < count; index += 1) {
    all.push({ id: `conv-kiln-${label}-${index + 1}`, role: index % 2 ? 'user' : 'assistant', text: `${label} ${index + 1}`, timestamp: new Date(Date.UTC(2031, 3, 2, 9, 0, all.length)).toISOString() });
  }
}

const places = [
  ['the first', 'conv-kiln-050', 40],
  ['a middle', 'conv-kiln-012', 30],
  ['the last', 'conv-kiln-012', 0],
];
for (const [place, anchor, trailing] of places) {
  for (const variant of ['plain', 'a foreign reply first, away and back between pages']) {
    test(`after a failed end read, the newer pages: the own row in ${place} of them takes the relay's place (${variant})`, async () => {
      const foreign = variant !== 'plain';
      pagesOn = true;
      anchorAt(anchor);
      const around = hold(isRead('conv-kiln', { around: true }));
      fail(isRead('conv-kiln', { around: false }));
      let after = hold(isAfter('conv-kiln'));
      const opening = journal.openConversation('conv-kiln');
      await settle();
      // A reply stored after the first read, before the send.
      if (foreign) pushRows(1, 'reply');
      const text = `Glaze the jar (${place}, ${variant})`;
      await send(text);
      const ownId = sentIdOf(text);
      pushRows(trailing, 'later');
      around.release();
      await opening;
      await settle();
      const firstShown = shownIds()[0];
      let own = nodeOf(ownId);
      assert.ok(own, 'the row is on the page');
      assert.equal(shownIds().at(-1), ownId, 'last, before any newer page');
      assert.equal(own.dataset.ownSendProvisional, '1');
      let ownHtml = own.innerHTML;
      let pages = 0;
      let switched = false;
      let held = false;
      while (!conversationView.isConversationWindowAtTail() && pages < 10) {
        // The first page was asked for by the open; the next ones as the reader scrolls on.
        if (pages === 0) after.release();
        else await conversationView.loadNewerConversationMessages();
        await settle();
        pages += 1;
        assert.deepEqual(shownIds(), inRelayOrder(shownIds()), `the page in the relay's order after page ${pages}`);
        assert.deepEqual(keptIds(), inRelayOrder(keptIds()), `the kept window in the relay's order after page ${pages}`);
        assert.equal(shownIds().filter((id) => id === ownId).length, 1, 'one row');
        assert.equal(nodeOf(ownId), own, 'the same node');
        assert.equal(own.innerHTML, ownHtml, 'its content and state as they were');
        const kept = conversationPayloadCache.peekWindow('conv-kiln').messages.find((message) => message.id === ownId);
        const relay = history.get('conv-kiln').find((message) => message.id === ownId);
        if (!own.dataset.ownSendProvisional && !held) {
          held = true;
          assert.equal(own.dataset.messageTimestamp, relay.timestamp, 'the relay\'s timestamp on the node');
          assert.equal(kept.timestamp, relay.timestamp, 'and in the kept window');
          assert.equal(kept.ownSendProvisional, undefined);
        }
        if (!held) assert.equal(shownIds().at(-1), ownId, 'last while no page holds it');
        if (foreign && !switched && pages === 1 && !conversationView.isConversationWindowAtTail()) {
          switched = true;
          // Away and back: the drawn copy is the kept window.
          await journal.openConversation('conv-glaze');
          await settle();
          const back = hold(isRead('conv-kiln'));
          const reopening = journal.openConversation('conv-kiln');
          await settle();
          assert.deepEqual(shownIds(), inRelayOrder(shownIds()), 'the drawn copy in the relay\'s order');
          assert.equal(shownIds().filter((id) => id === ownId).length, 1, 'one row in the drawn copy');
          back.release();
          await reopening;
          await settle();
          own = nodeOf(ownId);
          ownHtml = own?.innerHTML;
          if (!own) break;
        }
      }
      assert.ok(pages >= 1, 'newer pages loaded');
      assert.equal(switched, foreign, 'away and back between pages');
      assert.equal(conversationView.isConversationWindowAtTail(), true, 'paged on to the end');
      const all = relayIds();
      assert.deepEqual(shownIds(), all.slice(all.indexOf(switched ? shownIds()[0] : firstShown)), 'every row from the window on, none skipped, in order');
      assert.deepEqual(keptIds(), shownIds(), 'the kept window is what the page shows');
      // A page held the row (or, after the switch, the read of the chat did).
      assert.equal(held || switched, true, 'a page held the row');
      const relayOwn = history.get('conv-kiln').find((message) => message.id === ownId);
      assert.equal(nodeOf(ownId).dataset.ownSendProvisional, undefined, 'the relay\'s row now');
      assert.equal(nodeOf(ownId).dataset.messageTimestamp, relayOwn.timestamp);
      assert.equal(conversationPayloadCache.peekWindow('conv-kiln').messages.find((message) => message.id === ownId).timestamp, relayOwn.timestamp);
      await settle();
    });
  }
}

test('a 502 where nothing was stored, during an open: no row, the text back in the composer, the banner (as without an open)', async () => {
  anchorAt('conv-kiln-012');
  const text = 'Wax the lid rims';
  fail(isSend('conv-kiln'), { status: 502, payload: { error: 'Gateway' }, stores: false });
  const around = hold(isRead('conv-kiln', { around: true }));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  await send(text);
  around.release();
  await opening;
  await settle();
  assert.equal(shownTexts(text).length, 0, 'no row');
  assert.equal(el('msg-input').value, text, 'the text is back');
  assert.match(el('model-banner').textContent, /could not be sent/);
});

test('the same 502 without an open: the same', async () => {
  await journal.openConversation('conv-kiln');
  await settle();
  const text = 'Wax the jar rims';
  fail(isSend('conv-kiln'), { status: 502, payload: { error: 'Gateway' }, stores: false });
  await send(text);
  await settle();
  assert.equal(shownTexts(text).length, 0, 'no row');
  assert.equal(el('msg-input').value, text, 'the text is back');
  assert.match(el('model-banner').textContent, /could not be sent/);
});

test('a 502 where nothing was stored, after the open put the row back: the row goes, and the kept window does not bring it back', async () => {
  anchorAt('conv-kiln-012');
  const text = 'Wax the vase foot';
  fail(isSend('conv-kiln'), { status: 502, payload: { error: 'Gateway' }, stores: false });
  const around = hold(isRead('conv-kiln', { around: true }));
  const post = hold(isSend('conv-kiln'));
  const opening = journal.openConversation('conv-kiln');
  await settle();
  const sending = send(text);
  await settle();
  around.release();
  await opening;
  await settle();
  assert.equal(shownTexts(text).length, 1, 'the open put the row back');
  post.release();
  await sending;
  await settle();
  assert.equal(shownTexts(text).length, 0, 'the failed send took it off');
  await journal.openConversation('conv-glaze');
  await settle();
  const back = hold(isRead('conv-kiln'));
  const reopening = journal.openConversation('conv-kiln');
  await settle();
  assert.ok(shownIds().some((id) => id.startsWith('conv-kiln-')), 'the drawn copy is on the page');
  assert.equal(shownTexts(text).length, 0, 'not in the drawn copy');
  back.release();
  await reopening;
  await settle();
  assert.equal(shownTexts(text).length, 0);
});

test('a Resend refused with a 502 where nothing was stored, during a reopen: the open does not bring its row back', async () => {
  const kiln = history.get('conv-kiln');
  kiln[59] = { ...kiln[59], kind: 'stopped', sourceMessageId: 'conv-kiln-059', text: '_(Stopped with the turn — not answered.)_' };
  const text = kiln[58].text;
  // The page binds its bubble buttons at start; this harness does it here.
  conversationView.initBubbleActionHandlers();
  await journal.openConversation('conv-kiln');
  await settle();
  await journal.openConversation('conv-glaze');
  await settle();
  for (const [id, value] of [['model-select', 'claude-sonnet-5-5'], ['reasoning-effort-select', 'high'], ['mode-select', 'agent']]) {
    el(id).innerHTML = `<option value="${value}">${value}</option>`;
    el(id).value = value;
  }
  const back = hold(isRead('conv-kiln'));
  const reopening = journal.openConversation('conv-kiln');
  await settle();
  const resend = el('messages').querySelector('[data-action="resend-stopped-steer"][data-message-id="conv-kiln-060"]');
  assert.ok(resend, 'the drawn copy offers Resend');
  fail(isSend('conv-kiln'), { status: 502, payload: { error: 'Gateway' }, stores: false });
  resend.click();
  await settle();
  back.release();
  await reopening;
  await settle();
  assert.ok(posted.some((body) => body.conversationId === 'conv-kiln' && body.text === text), 'the Resend was posted');
  assert.equal(shownTexts(text).length, 1, 'only the stopped message itself');
  await journal.openConversation('conv-glaze');
  await settle();
  const again = hold(isRead('conv-kiln'));
  const reopeningAgain = journal.openConversation('conv-kiln');
  await settle();
  assert.equal(shownTexts(text).length, 1, 'not in the drawn copy');
  again.release();
  await reopeningAgain;
  await settle();
  assert.equal(shownTexts(text).length, 1);
});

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
const rowIds = () => [...messagesPane.querySelectorAll(':scope > .msg[data-message-id]')].filter((node) => node.id !== 'thinking-indicator').map((node) => node.dataset.messageId);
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
for (const post of ['out', 'echoed', 'answered', 'late', 'failed']) {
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
for (const row of table) {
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
    if (post === 'failed') fail(isSend('conv-kiln'), { status: 502, payload: { error: 'Gateway' }, stores: false });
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
    const flags = { stored: post === 'echoed' || post === 'answered', failed: post === 'failed' };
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
      if (post !== 'failed') claim('conv-kiln', text);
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

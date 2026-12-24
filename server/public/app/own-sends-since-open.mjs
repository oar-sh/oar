// The user's own sends, per conversation, for the reads that open one
// (openConversation in journal-view.js). A read answers with what the relay
// held when it read the conversation: a message the user sent meanwhile can
// be missing from it, and drawing that answer would take the message's bubble
// off the page. The pending-message entries (store.js) do not tell: a worker
// claiming the message, or its echo, ends them before such an answer lands.
// So each send is recorded here from its POST (api-client.js sendMessage)
// with the row the page drew for it, and an open appends the rows its answer
// lacks: the page has what the user sent, it does not wait for the relay to
// show it. A send leaves the record once an answer an open applied holds it,
// or once the relay refused it (it is nowhere to be shown); an open counts
// only the sends made after it began or still on their way then, so an older
// one left over is harmless.

// A row an open put back this way is provisional: the page drew it, not the
// relay. Its message carries OWN_SEND_PROVISIONAL, and its node
// data-own-send-provisional (markOwnSendRow). The order of a window with such
// rows (the kept one in conversation-payload-cache.mjs and the page) holds:
// 1. A confirmed row has the relay's place and is never moved. A row is
//    confirmed once a read or a page from the relay that the window takes
//    holds it (where it holds it), or once the relay says when it stored it
//    while the window reaches the end: the POST's answer (the relay echoes a
//    send to every page but the sender's) or an echo. It takes that timestamp
//    and its place among the relay's rows by it (the relay orders by time).
// 2. Only an unconfirmed own row floats, and always last: a live row from the
//    relay goes above it (keepOwnRowsLast), a newer page that lacks it too.
// 3. The cursor paging goes on from comes from the relay's rows only
//    (lastRelayRow), its id and timestamp from the same row: the relay reads
//    the timestamp when the row is gone.
// 4. The window has no hole paging cannot fill: a read is merged into a kept
//    window by the relay's rows alone (relayRowsOf), a floating row joins no
//    two parts of it.

/** The mark of a row an open put back itself, on its message. */
export const OWN_SEND_PROVISIONAL = 'ownSendProvisional';

/** Sends kept; the oldest go first. An open lasts seconds, not this many sends. */
export const OWN_SENDS_KEPT = 64;

let tick = 0;
const sends = new Map();
// The ids of rows the page took off (forgetOwnSend): a kept window that still
// holds one as provisional leaves it out (isDroppedOwnRow).
const dropped = new Set();

/** Taken when an open begins: the sends after it are the open's. */
export function ownSendMark() {
  return tick;
}

/** A send's POST goes out; `row` is the message as the page drew it (its id the send's). */
export function noteOwnSend(conversationId, row) {
  const conversation = String(conversationId || '').trim();
  const id = String(row?.id || '').trim();
  if (!conversation || !id) return;
  sends.delete(id);
  sends.set(id, { conversation, row: { ...row, id }, seq: ++tick, answeredAt: null });
  while (sends.size > OWN_SENDS_KEPT) sends.delete(sends.keys().next().value);
}

/**
 * The send's row left the page (its POST failed with no echo, and the page
 * took the row off): no open puts it back, and no kept window. An open still
 * reads the end for it: the relay may have stored it.
 */
export function forgetOwnSend(messageId) {
  const id = String(messageId || '').trim();
  if (!id) return;
  const entry = sends.get(id);
  if (entry) entry.dropped = true;
  dropped.delete(id);
  dropped.add(id);
  while (dropped.size > OWN_SENDS_KEPT) dropped.delete(dropped.values().next().value);
}

// Told when the relay said when it stored a send (socket-handlers.js confirms its row).
let onStored = null;
/** `listener(conversationId, messageId, timestamp)`: the relay stored the send then. */
export function onOwnSendStored(listener) {
  onStored = typeof listener === 'function' ? listener : null;
}

/**
 * The send's POST is over: `refused` when the relay said no (the message was
 * not stored). Else the message may have been stored after a read began;
 * `timestamp`, from the relay's answer, is when it was.
 */
export function settleOwnSend(messageId, { refused = false, timestamp = '' } = {}) {
  const id = String(messageId || '').trim();
  const entry = sends.get(id);
  if (!entry || entry.answeredAt !== null) return;
  if (refused) sends.delete(id);
  else entry.answeredAt = ++tick;
  if (refused || !timestamp) return;
  // Stored then, like an echo: an open's answer from the end that lacks it was read before.
  noteOwnSendEcho(id, timestamp);
  onStored?.(entry.conversation, id, String(timestamp));
}

/**
 * The relay's echo of the send came (socket-handlers.js): it is stored, after
 * every row the socket brought before, at `timestamp`. An open's answer from
 * the end that lacks it was read before: the row goes after that answer as
 * the relay's, with the relay's timestamp (a cursor's is its row's).
 */
export function noteOwnSendEcho(messageId, timestamp = '') {
  const entry = sends.get(String(messageId || '').trim());
  if (!entry) return;
  entry.echoed = true;
  if (timestamp) entry.row = { ...entry.row, timestamp: String(timestamp) };
}

// Made after the open began, or still on its way then: the open's read may lack it.
const countsFor = (entry, conversation, mark) => entry.conversation === conversation
  && (entry.seq > mark || entry.answeredAt === null || entry.answeredAt > mark);

/** Whether a send of this conversation counts for the open marked `mark`. */
export function ownSendSinceOpen(conversationId, mark) {
  const conversation = String(conversationId || '').trim();
  return [...sends.values()].some((entry) => countsFor(entry, conversation, mark));
}

const timeOf = (message) => {
  const ms = Date.parse(message?.timestamp || '');
  return Number.isFinite(ms) ? ms : 0;
};

/**
 * The answer with the rows of this conversation's sends since `mark` that it
 * lacks at its end, matched by id; a send the answer holds leaves the record.
 * The page orders rows by time: a row is stamped no older than the one before
 * it (this device's clock may be behind the relay's). An echoed send after an
 * answer that is the end is the relay's row there (confirmed); else it floats.
 */
export function withOwnSends(conversationId, answer, mark) {
  const conversation = String(conversationId || '').trim();
  if (!answer || !Array.isArray(answer.messages)) return answer;
  const held = new Set(answer.messages.map((message) => String(message?.id || '').trim()));
  const reachesEnd = !answer.hasMoreNewer && !answer.pageInfo?.hasMoreNewer;
  const confirmed = [];
  const floating = [];
  for (const [id, entry] of sends) {
    if (entry.conversation !== conversation) continue;
    if (held.has(id)) sends.delete(id);
    else if (!entry.dropped && countsFor(entry, conversation, mark)) {
      if (entry.echoed && reachesEnd) confirmed.push({ ...entry.row });
      else floating.push({ ...entry.row, [OWN_SEND_PROVISIONAL]: true });
    }
  }
  if (!confirmed.length && !floating.length) return answer;
  return { ...answer, messages: keepOwnRowsLast([...answer.messages, ...stampedAfter(answer.messages, confirmed), ...floating]) };
}

const idOf = (message) => String(message?.id || '').trim();
export const isProvisionalOwnRow = (message) => message?.[OWN_SEND_PROVISIONAL] === true;
/** A row the page put back and then took off again: no kept window brings it back. */
export const isDroppedOwnRow = (message) => isProvisionalOwnRow(message) && dropped.has(idOf(message));
/** The last row of a list that came from the relay: where the relay pages on from. */
export const lastRelayRow = (messages) => messages.findLast((message) => !isProvisionalOwnRow(message)) || null;

/** createMessageNode: the node of a provisional row says so. */
export function markOwnSendRow(node, message) {
  if (node && isProvisionalOwnRow(message)) node.dataset.ownSendProvisional = '1';
}

// Rows that go after `before`, stamped no older than its last row or one another.
function stampedAfter(before, rows) {
  let newest = Math.max(0, ...before.map(timeOf));
  return rows.map((message) => {
    const stamp = Math.max(timeOf(message), newest + 1);
    newest = stamp;
    return stamp === timeOf(message) ? message : { ...message, timestamp: new Date(stamp).toISOString() };
  });
}

/** The relay's rows of a list, without the floating ones. */
export const relayRowsOf = (messages) => (Array.isArray(messages) ? messages : []).filter((message) => !isProvisionalOwnRow(message));

/**
 * The list with its floating rows last, in their order, stamped no older than
 * the relay's rows (the page and the kept window order by time).
 */
export function keepOwnRowsLast(messages) {
  const relay = relayRowsOf(messages);
  if (relay.length === messages.length) return messages;
  return [...relay, ...stampedAfter(relay, messages.filter(isProvisionalOwnRow))];
}

/**
 * The relay's rows of `relayList` with the floating rows of `from` (an
 * answer) after them, and those of `kept` (the window drawn) that neither
 * holds: they float on until a page from the relay holds them. A row of
 * `from` the window does not take (a reader in the history keeps theirs)
 * confirms nothing: the page still shows the kept one.
 */
export function withFloatingRowsOf(from, relayList, kept = relayList) {
  const relay = relayRowsOf(relayList);
  const floating = (from || []).filter(isProvisionalOwnRow);
  const known = new Set([...relay, ...floating].map(idOf));
  const left = (kept || []).filter((message) => isProvisionalOwnRow(message) && !isDroppedOwnRow(message) && !known.has(idOf(message)));
  return keepOwnRowsLast([...relay, ...floating, ...left]);
}

// Where a row stored at `timestamp` goes among the relay's rows: after the last one not newer.
const placeAmong = (relay, timestamp) => {
  const stamp = timeOf({ timestamp });
  let at = relay.length;
  while (timestamp && at > 0 && timeOf(relay[at - 1]) > stamp) at -= 1;
  return at;
};

/**
 * The relay stored a floating row's send at `timestamp` while the window
 * reaches the end: it is the relay's row now, at its place among the relay's
 * rows by that time (without one, after them), above any other floating one.
 */
export function confirmOwnRowIn(messages, messageId, timestamp = '') {
  const id = String(messageId || '').trim();
  const at = messages.findIndex((message) => isProvisionalOwnRow(message) && idOf(message) === id);
  if (at < 0) return messages;
  const { [OWN_SEND_PROVISIONAL]: _mark, ...row } = messages[at];
  if (timestamp) row.timestamp = String(timestamp);
  const relay = relayRowsOf(messages);
  const place = placeAmong(relay, timestamp);
  return keepOwnRowsLast([...relay.slice(0, place), row, ...relay.slice(place), ...messages.filter((message, index) => index !== at && isProvisionalOwnRow(message))]);
}

/**
 * A kept window with a newer page from the relay below it: the page's rows
 * it does not hold, in the page's order. A provisional row the page holds
 * gives way to the relay's (its place, its timestamp); the others stay last.
 */
export function joinNewerPage(windowMessages, pageMessages) {
  const page = (Array.isArray(pageMessages) ? pageMessages : []).filter((message) => idOf(message));
  const inPage = new Set(page.map(idOf));
  const waiting = windowMessages.filter((message) => isProvisionalOwnRow(message) && !inPage.has(idOf(message)));
  const held = relayRowsOf(windowMessages);
  const known = new Set(held.map(idOf));
  const fresh = page.filter((message) => !known.has(idOf(message)) && known.add(idOf(message)));
  return keepOwnRowsLast([...held, ...fresh, ...waiting]);
}

const ROW = ':scope > .msg[data-message-id]:not(#thinking-indicator)';

/**
 * The page after a live row from the relay was drawn (socket-handlers.js):
 * the floating rows go back below the relay's last row, stamped no older.
 */
export function keepOwnRowNodesLast(container) {
  const rows = container ? [...container.querySelectorAll(ROW)] : [];
  const lastRelay = rows.findLast((node) => !node.dataset.ownSendProvisional);
  const floating = rows.filter((node) => node.dataset.ownSendProvisional);
  if (!lastRelay || !floating.length || rows.indexOf(lastRelay) < rows.indexOf(floating[0])) return;
  let newest = timeOf({ timestamp: lastRelay.dataset.messageTimestamp });
  for (const node of floating) {
    newest = Math.max(timeOf({ timestamp: node.dataset.messageTimestamp }), newest + 1);
    node.dataset.messageTimestamp = new Date(newest).toISOString();
  }
  lastRelay.after(...floating);
}

/**
 * The rows on the page a merge of an answer keeps as they are
 * (mergeMessagesIntoTranscript): a floating row the answer holds as the
 * relay's leaves the page, node and seen id, and is drawn again at the
 * answer's place. The merge moves no node it keeps.
 */
export function rowsKeptOnMerge(previous, next, container, seen) {
  const list = Array.isArray(previous) ? previous : [];
  const relay = new Set(relayRowsOf(next).map(idOf));
  const placed = new Set(list.filter((message) => isProvisionalOwnRow(message) && relay.has(idOf(message))).map(idOf));
  if (!placed.size) return list;
  for (const node of container ? [...container.querySelectorAll(ROW)] : []) {
    if (placed.has(node.dataset.messageId)) node.remove();
  }
  for (const id of placed) seen?.delete(id);
  return list.filter((message) => !placed.has(idOf(message)));
}

/** confirmOwnRowIn on the page: the node is the relay's, at its place among the relay's rows. */
export function confirmOwnRowNode(container, messageId, timestamp = '') {
  const rows = container ? [...container.querySelectorAll(ROW)] : [];
  const node = rows.find((row) => row.dataset.ownSendProvisional && row.dataset.messageId === String(messageId || '').trim());
  if (!node) return;
  delete node.dataset.ownSendProvisional;
  if (timestamp) node.dataset.messageTimestamp = String(timestamp);
  const relay = rows.filter((row) => row !== node && !row.dataset.ownSendProvisional);
  const place = placeAmong(relay.map((row) => ({ timestamp: row.dataset.messageTimestamp })), timestamp);
  if (place > 0) relay[place - 1].after(node);
  else relay[0]?.before(node);
}

// The reader's place while rows move: the first row on screen that stays
// where it is, else the last one above the moving rows; it is put back at
// the same height.
function holdPlace(container, moving) {
  const still = [...container.querySelectorAll(':scope > .msg[data-message-id]')].filter((row) => !moving.includes(row));
  const paneTop = container.getBoundingClientRect().top;
  const anchor = still.find((row) => row.getBoundingClientRect().bottom > paneTop) || still.at(-1);
  if (!anchor) return () => {};
  const top = anchor.getBoundingClientRect().top;
  return () => {
    const delta = anchor.getBoundingClientRect().top - top;
    if (Math.abs(delta) > 0.5) container.scrollTop += delta;
  };
}

/**
 * A newer page from the relay goes below the rows on the page; `append(message,
 * id)` draws one (conversation-view.js appendMessage, which answers the node
 * already there for an id on the page). A provisional row the page holds is
 * moved to its place in the page's order (above a row of the page already
 * shown): the same node, with the relay's timestamp, and the relay's from then
 * on. The ones it does not hold stay last, stamped no older than the page.
 * The reader stays where they are. Answers how many rows were placed.
 */
export function appendNewerPage(container, ordered, append) {
  if (!container) return 0;
  const waiting = [...container.querySelectorAll(':scope > .msg[data-own-send-provisional]')];
  const putBack = waiting.length ? holdPlace(container, waiting) : null;
  // The relay's rows already on the page, by id: a page row after the held one may be one.
  const shown = new Map([...container.children].filter((node) => node.dataset?.messageId && !waiting.includes(node)).map((node) => [node.dataset.messageId, node]));
  let placed = 0;
  ordered.forEach((message, at) => {
    const id = idOf(message);
    const row = id ? waiting.find((node) => node.dataset.messageId === id) : null;
    if (row) {
      delete row.dataset.ownSendProvisional;
      row.dataset.messageTimestamp = String(message.timestamp || '').trim();
      const next = ordered.slice(at + 1).map((later) => shown.get(idOf(later))).find(Boolean);
      container.insertBefore(row, next || null);
      placed += 1;
    } else if (append(message, id || null)) placed += 1;
  });
  let newest = timeOf({ timestamp: ordered.at(-1)?.timestamp });
  for (const row of waiting.filter((node) => node.dataset.ownSendProvisional)) {
    newest = Math.max(timeOf({ timestamp: row.dataset.messageTimestamp }), newest + 1);
    if (ordered.length) row.dataset.messageTimestamp = new Date(newest).toISOString();
    container.appendChild(row);
  }
  putBack?.();
  return placed;
}

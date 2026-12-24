import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  OWN_SEND_PROVISIONAL,
  OWN_SENDS_KEPT,
  appendNewerPage,
  confirmOwnRowIn,
  confirmOwnRowNode,
  forgetOwnSend,
  isDroppedOwnRow,
  isProvisionalOwnRow,
  joinNewerPage,
  keepOwnRowNodesLast,
  keepOwnRowsLast,
  lastRelayRow,
  markOwnSendRow,
  noteOwnSend,
  noteOwnSendEcho,
  onOwnSendStored,
  ownSendMark,
  ownSendSinceOpen,
  settleOwnSend,
  withFloatingRowsOf,
  withOwnSends,
} from './own-sends-since-open.mjs';

// Each test uses its own conversation ids: the record is the page's.
const row = (id, text = `Text of ${id}`) => ({ id, role: 'user', text });
const answerOf = (...ids) => ({ id: 'any', messages: ids.map((id) => ({ id, role: 'assistant', text: id })), pageInfo: { hasMoreNewer: false } });
const idsOf = (answer) => answer.messages.map((message) => message.id);

test('a send made after the open began counts, answered or not; one answered before it began does not', () => {
  noteOwnSend('conv-urn', row('msg-urn-1'));
  settleOwnSend('msg-urn-1');
  const mark = ownSendMark();
  assert.equal(ownSendSinceOpen('conv-urn', mark), false);
  assert.deepEqual(idsOf(withOwnSends('conv-urn', answerOf('a'), mark)), ['a'], 'an older send is not appended');
  noteOwnSend('conv-urn', row('msg-urn-2'));
  assert.equal(ownSendSinceOpen('conv-urn', mark), true, 'on its way');
  settleOwnSend('msg-urn-2');
  assert.equal(ownSendSinceOpen('conv-urn', mark), true, 'answered');
  assert.equal(ownSendSinceOpen('conv-urn', ownSendMark()), false, 'an open begun after its answer reads it');
});

test('a send made before the open but still on its way then counts, also once its answer came', () => {
  noteOwnSend('conv-jar', row('msg-jar-1'));
  const mark = ownSendMark();
  assert.equal(ownSendSinceOpen('conv-jar', mark), true);
  settleOwnSend('msg-jar-1');
  assert.equal(ownSendSinceOpen('conv-jar', mark), true, 'answered after the open began');
  assert.deepEqual(idsOf(withOwnSends('conv-jar', answerOf('a'), mark)), ['a', 'msg-jar-1']);
});

test('the rows an answer lacks go at its end, as drawn; the answer itself is not changed', () => {
  const mark = ownSendMark();
  noteOwnSend('conv-shelf', row('msg-shelf-1', 'Dust the shelf'));
  noteOwnSend('conv-shelf', row('msg-shelf-2', 'Label the jars'));
  const answer = answerOf('a', 'b');
  const shown = withOwnSends('conv-shelf', answer, mark);
  assert.deepEqual(idsOf(shown), ['a', 'b', 'msg-shelf-1', 'msg-shelf-2']);
  assert.equal(shown.messages[2].text, 'Dust the shelf');
  assert.deepEqual(shown.pageInfo, answer.pageInfo);
  assert.deepEqual(idsOf(answer), ['a', 'b']);
  settleOwnSend('msg-shelf-1');
  settleOwnSend('msg-shelf-2');
});

test('a send an answer holds is not appended and leaves the record', () => {
  const mark = ownSendMark();
  noteOwnSend('conv-glaze-pot', row('msg-pot-1'));
  noteOwnSend('conv-glaze-pot', row('msg-pot-2'));
  assert.deepEqual(idsOf(withOwnSends('conv-glaze-pot', answerOf('a', 'msg-pot-1'), mark)), ['a', 'msg-pot-1', 'msg-pot-2']);
  // A later answer without it (a window further up): it was held once, it is not drawn again.
  assert.deepEqual(idsOf(withOwnSends('conv-glaze-pot', answerOf('a'), mark)), ['a', 'msg-pot-2']);
  assert.deepEqual(idsOf(withOwnSends('conv-glaze-pot', answerOf('a', 'msg-pot-2'), mark)), ['a', 'msg-pot-2']);
  assert.equal(ownSendSinceOpen('conv-glaze-pot', mark), false, 'both left');
});

test('an answer that lacks nothing comes back as it is; one without messages too', () => {
  const answer = answerOf('a');
  assert.equal(withOwnSends('conv-none', answer, ownSendMark()), answer);
  assert.equal(withOwnSends('conv-none', null, 0), null);
  const bare = { id: 'conv-none' };
  assert.equal(withOwnSends('conv-none', bare, 0), bare);
});

test('a refused send leaves the record; an answer after that does not bring it back', () => {
  const mark = ownSendMark();
  noteOwnSend('conv-bowl', row('msg-bowl-1'));
  settleOwnSend('msg-bowl-1', { refused: true });
  assert.equal(ownSendSinceOpen('conv-bowl', mark), false);
  settleOwnSend('msg-bowl-1');
  assert.equal(ownSendSinceOpen('conv-bowl', mark), false);
  assert.deepEqual(idsOf(withOwnSends('conv-bowl', answerOf('a'), mark)), ['a']);
});

test('a refusal after the answer came does not take the send back', () => {
  const mark = ownSendMark();
  noteOwnSend('conv-bowl-2', row('msg-bowl-2'));
  settleOwnSend('msg-bowl-2');
  settleOwnSend('msg-bowl-2', { refused: true });
  assert.equal(ownSendSinceOpen('conv-bowl-2', mark), true);
  withOwnSends('conv-bowl-2', answerOf('msg-bowl-2'), mark);
});

test('a send counts for its own conversation only', () => {
  const mark = ownSendMark();
  noteOwnSend('conv-vase', row('msg-vase-1'));
  assert.equal(ownSendSinceOpen('conv-kiln-room', mark), false);
  assert.deepEqual(idsOf(withOwnSends('conv-kiln-room', answerOf('a', 'msg-vase-1'), mark)), ['a', 'msg-vase-1']);
  assert.equal(ownSendSinceOpen('conv-vase', mark), true, 'another chat\'s answer does not end it');
  assert.deepEqual(idsOf(withOwnSends('conv-vase', answerOf('a'), mark)), ['a', 'msg-vase-1']);
  settleOwnSend('msg-vase-1', { refused: true });
});

test('no conversation or no message id: nothing is recorded', () => {
  const mark = ownSendMark();
  noteOwnSend('', row('msg-new-chat'));
  noteOwnSend('conv-shelf-2', row(''));
  noteOwnSend('conv-shelf-2', null);
  assert.equal(ownSendMark(), mark);
});

test('only the newest sends are kept', () => {
  const mark = ownSendMark();
  noteOwnSend('conv-old', row('msg-old-1'));
  for (let index = 0; index < OWN_SENDS_KEPT; index += 1) noteOwnSend('conv-many', row(`msg-many-${index}`));
  assert.equal(ownSendSinceOpen('conv-old', mark), false, 'the oldest went');
  assert.equal(withOwnSends('conv-many', answerOf(), mark).messages.length, OWN_SENDS_KEPT);
  for (let index = 0; index < OWN_SENDS_KEPT; index += 1) settleOwnSend(`msg-many-${index}`, { refused: true });
});

test('an appended row is stamped no older than the row before it (this clock behind the relay\'s), and keeps a newer stamp', () => {
  const mark = ownSendMark();
  noteOwnSend('conv-clock', { ...row('msg-clock-1'), timestamp: '2020-01-01T00:00:00.000Z' });
  noteOwnSend('conv-clock', { ...row('msg-clock-2'), timestamp: '2020-01-01T00:00:00.000Z' });
  noteOwnSend('conv-clock', { ...row('msg-clock-3'), timestamp: '2040-01-01T00:00:00.000Z' });
  const answer = { messages: [{ id: 'a', role: 'assistant', timestamp: '2031-04-01T09:00:00.000Z' }, { id: 'b', role: 'assistant', timestamp: '2030-01-01T00:00:00.000Z' }] };
  const shown = withOwnSends('conv-clock', answer, mark).messages.slice(2).map((message) => message.timestamp);
  assert.deepEqual(shown, ['2031-04-01T09:00:00.001Z', '2031-04-01T09:00:00.002Z', '2040-01-01T00:00:00.000Z']);
  assert.equal(withOwnSends('conv-clock', { messages: [] }, mark).messages[0].timestamp, '2020-01-01T00:00:00.000Z', 'an empty answer: its own stamp');
  for (const id of ['msg-clock-1', 'msg-clock-2', 'msg-clock-3']) settleOwnSend(id, { refused: true });
});

test('an appended row is provisional, on its message and on its node; the answer\'s rows are not', () => {
  const mark = ownSendMark();
  noteOwnSend('conv-mark', row('msg-mark-1'));
  const shown = withOwnSends('conv-mark', answerOf('a'), mark).messages;
  assert.deepEqual(shown.map(isProvisionalOwnRow), [false, true]);
  const { document } = new JSDOM('<div></div>').window;
  const nodes = shown.map((message) => {
    const node = document.createElement('div');
    markOwnSendRow(node, message);
    return node.dataset.ownSendProvisional;
  });
  assert.deepEqual(nodes, [undefined, '1']);
  markOwnSendRow(null, shown[1]);
  assert.equal(lastRelayRow(shown).id, 'a', 'the relay pages on from its own last row');
  assert.equal(lastRelayRow([shown[1]]), null);
  settleOwnSend('msg-mark-1', { refused: true });
});

test('a send whose row the page took off: no answer brings it back, the open still reads the end for it, a kept window leaves it out', () => {
  const mark = ownSendMark();
  noteOwnSend('conv-drop', row('msg-drop-1'));
  const provisional = withOwnSends('conv-drop', answerOf('a'), mark).messages[1];
  settleOwnSend('msg-drop-1');
  assert.equal(isDroppedOwnRow(provisional), false);
  forgetOwnSend('msg-drop-1');
  forgetOwnSend('');
  assert.equal(ownSendSinceOpen('conv-drop', mark), true, 'it may have been stored: the end is read');
  assert.deepEqual(idsOf(withOwnSends('conv-drop', answerOf('a'), mark)), ['a'], 'not put back');
  assert.equal(isDroppedOwnRow(provisional), true);
  assert.equal(isDroppedOwnRow({ id: 'msg-drop-1', role: 'user' }), false, 'the relay\'s row of it is shown');
  assert.deepEqual(idsOf(withOwnSends('conv-drop', answerOf('a', 'msg-drop-1'), mark)), ['a', 'msg-drop-1'], 'an answer that holds it leaves the record');
  assert.equal(ownSendSinceOpen('conv-drop', mark), false);
  for (let index = 0; index <= OWN_SENDS_KEPT; index += 1) forgetOwnSend(`msg-drop-many-${index}`);
  assert.equal(isDroppedOwnRow(provisional), false, 'only the newest are kept');
});

const kept = (id, at, extra = {}) => ({ id, role: 'assistant', timestamp: new Date(Date.UTC(2031, 3, 1, 9, 0, at)).toISOString(), ...extra });
const own = (id, at) => kept(id, at, { role: 'user', [OWN_SEND_PROVISIONAL]: true });

test('a newer page and the kept window: a provisional row the page holds takes its place and the relay\'s copy; the others stay last, stamped after the page', () => {
  const window = [kept('w1', 1), kept('w2', 2), own('mine', 3), own('mine-2', 4)];
  const first = joinNewerPage(window, [kept('p1', 10), kept('p2', 11), kept('w2', 2)]);
  assert.deepEqual(first.map((m) => m.id), ['w1', 'w2', 'p1', 'p2', 'mine', 'mine-2'], 'a row already held is not doubled');
  assert.deepEqual(first.slice(-2).map((m) => m.timestamp), ['2031-04-01T09:00:11.001Z', '2031-04-01T09:00:11.002Z']);
  assert.ok(first.slice(-2).every(isProvisionalOwnRow));
  assert.equal(window[2].timestamp, kept('x', 3).timestamp, 'the window itself is not changed');
  const second = joinNewerPage(first, [kept('p3', 12), kept('mine', 13, { role: 'user', text: 'relay' }), kept('p4', 14)]);
  assert.deepEqual(second.map((m) => m.id), ['w1', 'w2', 'p1', 'p2', 'p3', 'mine', 'p4', 'mine-2']);
  assert.equal(second[5].text, 'relay');
  assert.equal(isProvisionalOwnRow(second[5]), false);
  const later = joinNewerPage([kept('w1', 1), own('mine', 99)], [kept('p1', 10), { role: 'assistant' }]);
  assert.equal(later.at(-1).timestamp, kept('x', 99).timestamp, 'a newer stamp is kept');
  assert.deepEqual(later.map((m) => m.id), ['w1', 'p1', 'mine'], 'a page row without an id is left out');
});

// A pane of 100 px rows in a JSDOM document: tops follow the order and the scroll.
function pane(ids) {
  const { document } = new JSDOM('<div id="messages"></div>').window;
  const container = document.getElementById('messages');
  let scrollTop = 0;
  Object.defineProperty(container, 'scrollTop', { get: () => scrollTop, set: (value) => { scrollTop = value; } });
  container.getBoundingClientRect = () => ({ top: 0, bottom: 300 });
  const make = (message) => {
    const node = document.createElement('div');
    node.className = `msg ${message.role || 'assistant'}`;
    node.dataset.messageId = message.id;
    node.dataset.messageTimestamp = message.timestamp || '';
    markOwnSendRow(node, message);
    node.innerHTML = `<span>${message.id}</span><button class="cancel">Cancel</button>`;
    node.getBoundingClientRect = () => {
      const top = [...container.children].indexOf(node) * 100 - scrollTop;
      return { top, bottom: top + 100 };
    };
    return node;
  };
  for (const message of ids) container.appendChild(make(message));
  const append = (message, id) => {
    const there = container.querySelector(`[data-message-id="${id}"]`);
    if (there) return there;
    return container.appendChild(make(message));
  };
  const order = () => [...container.children].map((node) => node.dataset.messageId);
  const node = (id) => container.querySelector(`[data-message-id="${id}"]`);
  return { container, append, order, node, scroll: (value) => { scrollTop = value; } };
}

test('a newer page on the page: the held provisional row moves to its place, the same node; the relay\'s rows never move; the rest stays last', () => {
  const view = pane([kept('w1', 1), kept('w2', 2), own('mine', 3), own('mine-2', 4)]);
  const mine = view.node('mine');
  const w2 = view.node('w2');
  mine.querySelector('button').dataset.state = 'armed';
  assert.equal(appendNewerPage(view.container, [kept('p1', 10)], view.append), 1);
  assert.deepEqual(view.order(), ['w1', 'w2', 'p1', 'mine', 'mine-2'], 'not held: still last');
  assert.equal(mine.dataset.ownSendProvisional, '1');
  assert.deepEqual([mine.dataset.messageTimestamp, view.node('mine-2').dataset.messageTimestamp], ['2031-04-01T09:00:10.001Z', '2031-04-01T09:00:10.002Z']);
  assert.equal(appendNewerPage(view.container, [kept('w2', 2), kept('p2', 11), kept('mine', 12), kept('p3', 13)], view.append), 4);
  assert.deepEqual(view.order(), ['w1', 'w2', 'p1', 'p2', 'mine', 'p3', 'mine-2']);
  assert.equal(view.node('mine'), mine, 'one node');
  assert.equal(view.node('w2'), w2);
  assert.equal(mine.querySelector('button').dataset.state, 'armed', 'its state and Cancel button stay');
  assert.equal(mine.dataset.ownSendProvisional, undefined);
  assert.equal(mine.dataset.messageTimestamp, kept('x', 12).timestamp, 'the relay\'s timestamp');
  assert.equal(appendNewerPage(view.container, [kept('mine', 12), kept('p4', 14)], view.append), 2, 'held once: it is the relay\'s row now');
  assert.deepEqual(view.order(), ['w1', 'w2', 'p1', 'p2', 'mine', 'p3', 'p4', 'mine-2']);
  assert.equal(appendNewerPage(null, [kept('p5', 15)], view.append), 0);
});

test('a held provisional row goes above a row of the page already shown', () => {
  const view = pane([kept('w1', 1), own('mine', 3), kept('live', 4)]);
  appendNewerPage(view.container, [kept('mine', 3), kept('live', 4), kept('p1', 5)], view.append);
  assert.deepEqual(view.order(), ['w1', 'mine', 'live', 'p1']);
});

test('a newer page with no provisional row: rows appended as before, the scroll untouched', () => {
  const view = pane([kept('w1', 1), kept('w2', 2)]);
  view.scroll(40);
  assert.equal(appendNewerPage(view.container, [kept('p1', 10), kept('w2', 2)], view.append), 2);
  assert.deepEqual(view.order(), ['w1', 'w2', 'p1']);
  assert.equal(view.container.scrollTop, 40);
});

test('the reader stays at the row they read while a provisional row moves from above it', () => {
  // w1, mine (provisional), live: the reader reads `live`; the page holds mine after a new row.
  const view = pane([kept('w1', 1), own('mine', 3), kept('live', 4), kept('tail', 5)]);
  view.scroll(150);
  const before = view.node('live').getBoundingClientRect().top;
  appendNewerPage(view.container, [kept('p1', 6), kept('mine', 7)], view.append);
  assert.deepEqual(view.order(), ['w1', 'live', 'tail', 'p1', 'mine']);
  assert.equal(view.node('live').getBoundingClientRect().top, before, 'the row read is where it was');
  assert.equal(view.container.scrollTop, 50);
  // Moved in below the reader, above a row of the page already shown: the scroll stays.
  const below = pane([kept('w1', 1), kept('live', 2), kept('tail', 4), own('mine', 3)]);
  below.scroll(150);
  appendNewerPage(below.container, [kept('mine', 3), kept('tail', 4)], below.append);
  assert.deepEqual(below.order(), ['w1', 'live', 'mine', 'tail']);
  assert.equal(below.container.scrollTop, 150, 'the row read holds the place, not the last one');
  // Scrolled past every row: the last row that stays holds the place, never the moving one.
  const past = pane([kept('w1', 1), own('mine', 3)]);
  past.scroll(500);
  appendNewerPage(past.container, [kept('p1', 4)], past.append);
  assert.deepEqual(past.order(), ['w1', 'p1', 'mine']);
  assert.equal(past.container.scrollTop, 500);
  // Nothing moves above the reader: the scroll stays.
  const still = pane([kept('w1', 1), kept('w2', 2), own('mine', 3)]);
  still.scroll(20);
  appendNewerPage(still.container, [kept('mine', 3)], still.append);
  assert.equal(still.container.scrollTop, 20);
  // Only provisional rows on the page: nothing to hold to.
  const alone = pane([own('mine', 3)]);
  appendNewerPage(alone.container, [kept('p1', 4)], alone.append);
  assert.deepEqual(alone.order(), ['p1', 'mine']);
});

test('an echoed send after an answer that is the end is the relay\'s row there, at the echo\'s time; after one that is not, it floats', () => {
  const echoAt = kept('x', 30).timestamp;
  const mark = ownSendMark();
  noteOwnSend('conv-kettle', { ...row('msg-kettle-1'), timestamp: kept('x', 5).timestamp });
  noteOwnSendEcho('msg-kettle-1', echoAt);
  const atEnd = withOwnSends('conv-kettle', { messages: [kept('k1', 1)], pageInfo: { hasMoreNewer: false } }, mark);
  assert.deepEqual(atEnd.messages.map((m) => m.id), ['k1', 'msg-kettle-1']);
  assert.equal(isProvisionalOwnRow(atEnd.messages[1]), false, 'confirmed');
  assert.equal(atEnd.messages[1].timestamp, echoAt, 'the relay\'s timestamp');
  assert.equal(lastRelayRow(atEnd.messages).id, 'msg-kettle-1');
  for (const answer of [
    { messages: [kept('k1', 1)], pageInfo: { hasMoreNewer: true } },
    { messages: [kept('k1', 1)], hasMoreNewer: true, pageInfo: {} },
  ]) {
    const shown = withOwnSends('conv-kettle', answer, mark);
    assert.deepEqual(shown.messages.map((m) => m.id), ['k1', 'msg-kettle-1']);
    assert.equal(isProvisionalOwnRow(shown.messages[1]), true, 'rows lie between: it floats');
    assert.equal(lastRelayRow(shown.messages).id, 'k1', 'paging goes on from the relay\'s last row');
  }
  noteOwnSend('conv-kettle', row('msg-kettle-2'));
  const unechoed = withOwnSends('conv-kettle', { messages: [kept('k1', 1)], pageInfo: { hasMoreNewer: false } }, mark);
  assert.equal(isProvisionalOwnRow(unechoed.messages.at(-1)), true, 'no echo yet: it floats, last');
  assert.deepEqual(unechoed.messages.map((m) => m.id), ['k1', 'msg-kettle-1', 'msg-kettle-2']);
  settleOwnSend('msg-kettle-1');
  settleOwnSend('msg-kettle-2');
});

test('a kept floating row stays while the window does not take a row of the answer that holds it', () => {
  const window = [kept('w1', 1), kept('w2', 2), own('mine', 3)];
  const answer = [kept('a1', 20), kept('mine', 21, { role: 'user' })];
  assert.deepEqual(withFloatingRowsOf(answer, window).map((m) => m.id), ['w1', 'w2', 'mine'], 'the answer is not taken: the kept row floats on');
  assert.equal(isProvisionalOwnRow(withFloatingRowsOf(answer, window).at(-1)), true);
  const taken = [kept('w1', 1), kept('w2', 2), ...answer];
  assert.deepEqual(withFloatingRowsOf(answer, taken, window).map((m) => m.id), ['w1', 'w2', 'a1', 'mine'], 'taken: the relay\'s row, once');
  const floatingInAnswer = [kept('a1', 20), own('mine', 4)];
  assert.deepEqual(withFloatingRowsOf(floatingInAnswer, window).map((m) => m.id), ['w1', 'w2', 'mine'], 'the answer\'s floating copy, once');
});

test('a relay row goes above the floating rows; a confirmed row takes the place after the relay\'s rows and the echo\'s time', () => {
  const list = [kept('w1', 1), own('mine', 3), own('mine-2', 4), kept('live', 2)];
  assert.deepEqual(keepOwnRowsLast(list).map((m) => m.id), ['w1', 'live', 'mine', 'mine-2']);
  const plain = [kept('w1', 1), kept('w2', 2)];
  assert.equal(keepOwnRowsLast(plain), plain, 'nothing floats: the same list');
  const confirmed = confirmOwnRowIn(keepOwnRowsLast(list), 'mine-2', kept('x', 40).timestamp);
  assert.deepEqual(confirmed.map((m) => m.id), ['w1', 'live', 'mine-2', 'mine']);
  assert.equal(isProvisionalOwnRow(confirmed[2]), false);
  assert.equal(confirmed[2].timestamp, kept('x', 40).timestamp);
  assert.equal(isProvisionalOwnRow(confirmed[3]), true, 'the other still floats, last');
  assert.ok(Date.parse(confirmed[3].timestamp) > Date.parse(confirmed[2].timestamp), 'stamped after');
});

test('on the page: a live row from the relay goes above the floating rows; a confirmed one goes right after the relay\'s rows, at the echo\'s time', () => {
  const view = pane([kept('w1', 1), own('mine', 3), own('mine-2', 4)]);
  view.container.appendChild(pane([kept('live', 2)]).node('live'));
  keepOwnRowNodesLast(view.container);
  assert.deepEqual(view.order(), ['w1', 'live', 'mine', 'mine-2']);
  confirmOwnRowNode(view.container, 'mine-2', kept('x', 40).timestamp);
  assert.deepEqual(view.order(), ['w1', 'live', 'mine-2', 'mine'], 'the confirmed row above the one still floating');
  assert.equal(view.node('mine-2').dataset.ownSendProvisional, undefined);
  assert.equal(view.node('mine-2').dataset.messageTimestamp, kept('x', 40).timestamp);
  assert.equal(view.node('mine').dataset.ownSendProvisional, '1');
  confirmOwnRowNode(view.container, 'w1', kept('x', 50).timestamp);
  assert.equal(view.node('w1').dataset.messageTimestamp, kept('x', 1).timestamp, 'a relay row is not touched');
});

test('the POST\'s answer says when the relay stored the send: the listener hears it; a refusal or an answer without a time says nothing', () => {
  const heard = [];
  onOwnSendStored((...args) => heard.push(args));
  try {
    const mark = ownSendMark();
    noteOwnSend('conv-crock', row('msg-crock-1'));
    settleOwnSend('msg-crock-1', { timestamp: kept('x', 7).timestamp });
    assert.deepEqual(heard, [['conv-crock', 'msg-crock-1', kept('x', 7).timestamp]]);
    const after = withOwnSends('conv-crock', answerOf('a'), mark).messages.at(-1);
    assert.equal(after.id, 'msg-crock-1');
    assert.equal(isProvisionalOwnRow(after), false, 'an answer from the end read before it: the relay\'s row');
    assert.equal(after.timestamp, kept('x', 7).timestamp, 'at the time stored');
    settleOwnSend('msg-crock-1', { timestamp: kept('x', 8).timestamp });
    assert.equal(heard.length, 1, 'one answer per send');
    noteOwnSend('conv-crock', row('msg-crock-2'));
    settleOwnSend('msg-crock-2', { refused: true, timestamp: kept('x', 9).timestamp });
    noteOwnSend('conv-crock', row('msg-crock-3'));
    settleOwnSend('msg-crock-3');
    assert.equal(heard.length, 1);
  } finally {
    onOwnSendStored(null);
  }
});

test('a confirmed row takes its place among the relay\'s rows by the time the relay stored it: a live row stored after it stays below', () => {
  const list = keepOwnRowsLast([kept('w1', 1), kept('reply', 30), own('mine', 20), own('mine-2', 40)]);
  assert.deepEqual(list.map((m) => m.id), ['w1', 'reply', 'mine', 'mine-2']);
  const confirmed = confirmOwnRowIn(list, 'mine', kept('x', 20).timestamp);
  assert.deepEqual(confirmed.map((m) => m.id), ['w1', 'mine', 'reply', 'mine-2'], 'above the reply stored after it');
  assert.deepEqual(confirmOwnRowIn(list, 'mine', kept('x', 30).timestamp).map((m) => m.id), ['w1', 'reply', 'mine', 'mine-2'], 'the same time: after');
  assert.deepEqual(confirmOwnRowIn(list, 'mine', kept('x', 0).timestamp).map((m) => m.id), ['mine', 'w1', 'reply', 'mine-2'], 'before every row');
  assert.deepEqual(confirmOwnRowIn(list, 'mine').map((m) => m.id), ['w1', 'reply', 'mine', 'mine-2'], 'no time: after the relay\'s rows');
  const view = pane([kept('w1', 1), kept('reply', 30), own('mine', 20), own('mine-2', 40)]);
  confirmOwnRowNode(view.container, 'mine', kept('x', 20).timestamp);
  assert.deepEqual(view.order(), ['w1', 'mine', 'reply', 'mine-2'], 'on the page too');
  confirmOwnRowNode(view.container, 'mine-2', kept('x', 0).timestamp);
  assert.deepEqual(view.order(), ['mine-2', 'w1', 'mine', 'reply']);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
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
  fail,
  isRead,
  isSend,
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
  setPagesOn,
  setRefuseSends,
  orderTable,
} from './journal-view.own-sends-test-harness.mjs';

// The order table (its 360 cases) runs from journal-view.own-sends.order-<post>-<reply>.test.mjs,
// one file per post and reply value (24 cases each).

test('the order table refuses a post and reply that match no case, so a part cannot pass with none', () => {
  assert.throws(() => orderTable('sent', 'none'), { message: 'order table: no cases for post sent, reply none' });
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
  setRefuseSends(true);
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


const places = [
  ['the first', 'conv-kiln-050', 40],
  ['a middle', 'conv-kiln-012', 30],
  ['the last', 'conv-kiln-012', 0],
];
for (const [place, anchor, trailing] of places) {
  for (const variant of ['plain', 'a foreign reply first, away and back between pages']) {
    test(`after a failed end read, the newer pages: the own row in ${place} of them takes the relay's place (${variant})`, async () => {
      const foreign = variant !== 'plain';
      setPagesOn(true);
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
  kiln[59] = { ...kiln[59], kind: 'stopped', sourceMessageId: 'conv-kiln-059', text: '_(Stopped with the turn — not answered.)_' }; // i18n-ignore: the marker kind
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

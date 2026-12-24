import test from 'node:test';
import assert from 'node:assert/strict';

// The bookkeeping of journal-view.js's opens: the newest open, and whether the
// person opened a session. Each test has a fresh copy of the module (its state
// lives for the page).
let copies = 0;
const fresh = () => import(`./conversation-open-order.mjs?copy=${copies += 1}`);

test('an open that did not start (version 0) is not the newest and is not the person\'s', async () => {
  const order = await fresh();
  const done = Promise.resolve('kept');
  assert.equal(order.noteOpen('conv-wren', done, 0), done);
  assert.equal(order.conversationOpenedByPerson(), false);
  assert.equal(order.overtakenOpen('conv-wren', -1), undefined);
});

test('an automatic open (the start\'s, a question\'s) is the newest but not the person\'s', async () => {
  const order = await fresh();
  const done = Promise.resolve();
  order.noteOpen('conv-wren', done, 1, true);
  assert.equal(order.conversationOpenedByPerson(), false);
  assert.equal(order.overtakenOpen('conv-wren', 0), done);
});

test('the person\'s open counts; an overtaken open waits only for a newer open of the same session', async () => {
  const order = await fresh();
  const first = Promise.resolve('first');
  const second = Promise.resolve('second');
  order.noteOpen('conv-wren', first, 1);
  assert.equal(order.conversationOpenedByPerson(), true);
  order.noteOpen(' conv-wren ', second, 2, true);
  assert.equal(order.overtakenOpen('conv-wren', 1), second, 'the same session: the newer open');
  assert.equal(order.overtakenOpen('conv-heron', 1), undefined, 'another session: at once');
  assert.equal(order.overtakenOpen('conv-wren', 2), undefined, 'not overtaken: the newest itself');
  assert.equal(order.conversationOpenedByPerson(), true, 'an automatic open does not undo it');
});

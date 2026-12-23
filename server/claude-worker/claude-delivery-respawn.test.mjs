import test from 'node:test';
import assert from 'node:assert/strict';

import { createDeliveryRespawn, takeSettingsRespawn } from './claude-delivery-respawn.mjs';

const allOn = null;
const recorder = () => {
  const posts = [];
  return { posts, publisher: { postActivity: (...args) => posts.push(args) } };
};
const proc = (over = {}) => ({ autoCompactWindow: null, sessionTools: null, nativeSessionId: ' native-1 ', ...over });

test('no setting changed: no release, and canRelease is not asked', () => {
  const delivery = createDeliveryRespawn({ message: {}, publisher: recorder().publisher });
  const canRelease = () => { throw new Error('asked'); };
  assert.equal(takeSettingsRespawn(delivery, proc(), { autoCompactWindow: null, getSessionTools: () => allOn, canRelease }), '');
  assert.equal(delivery.resume(), '');
});

test('a changed window releases first and records from, to and the session', () => {
  const { posts, publisher } = recorder();
  const message = { id: 'm1' };
  const delivery = createDeliveryRespawn({ message, publisher });
  const reason = takeSettingsRespawn(delivery, proc({ autoCompactWindow: 150000 }), {
    autoCompactWindow: 500000, getSessionTools: () => ({ preview: false }), canRelease: () => true,
  });
  assert.equal(reason, 'compact-window');
  assert.deepEqual(delivery.windowRespawn, { from: 150000, to: 500000, resume: 'native-1' });
  assert.equal(delivery.toolsRespawn, null);
  assert.equal(delivery.resume(), 'native-1');
  delivery.note();
  delivery.note();
  assert.equal(posts.length, 1);
  assert.equal(posts[0][0], message);
  assert.deepEqual(posts[0][3], { kind: 'compact_window_respawn', from: 150000, to: 500000 });
});

test('a changed tool selection releases once, with one plain note', () => {
  const { posts, publisher } = recorder();
  const delivery = createDeliveryRespawn({ message: {}, publisher });
  const opts = { autoCompactWindow: null, getSessionTools: () => ({ preview: false }), canRelease: () => true };
  assert.equal(takeSettingsRespawn(delivery, proc(), opts), 'session-tools');
  assert.deepEqual(delivery.toolsRespawn, { resume: 'native-1' });
  assert.equal(takeSettingsRespawn(delivery, proc(), opts), '', 'one respawn per delivery');
  assert.equal(delivery.resume(), 'native-1');
  delivery.note();
  delivery.note();
  assert.deepEqual(posts, [[{}, 'Restarted the session to apply the tool selection']]);
});

test('busy (no release allowed): nothing is recorded', () => {
  const { posts, publisher } = recorder();
  const delivery = createDeliveryRespawn({ message: {}, publisher });
  const reason = takeSettingsRespawn(delivery, proc({ autoCompactWindow: 150000 }), {
    autoCompactWindow: 500000, getSessionTools: () => ({ preview: false }), canRelease: () => false,
  });
  assert.equal(reason, '');
  assert.equal(delivery.windowRespawn, null);
  assert.equal(delivery.toolsRespawn, null);
  delivery.note();
  assert.deepEqual(posts, []);
});

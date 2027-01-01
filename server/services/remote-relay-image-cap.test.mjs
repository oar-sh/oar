// create_session's cap check of a new image session: an OpenAI image
// session against OpenAI's cap (the words as before), a Qwen Image session
// against Qwen's own cap (the usage answer's `qwen` state).
import test from 'node:test';
import assert from 'node:assert/strict';

import { imageCapCreateRefusal, imageSendCapRefusal } from './remote-relay-image-cap.mjs';

const reached = { day: '2026-12-31', spentUsd: 5.2, reservedUsd: 0, capUsd: 5, reached: true, allowedToday: false };
const below = { day: '2026-12-31', spentUsd: 1, reservedUsd: 0, capUsd: 5, reached: false, allowedToday: false };

test('an OpenAI image session is held to OpenAI\'s cap, in the words it had', () => {
  const refused = imageCapCreateRefusal({ ...reached, qwen: { ...below, configured: true } }, { provider: 'openai', where: 'Relay "relay-b"' });
  assert.equal(refused.error, 'Relay "relay-b" has reached its daily cap of OpenAI image spend: USD 5.20 today of USD 5.00. No session was created.');
  assert.equal(refused.extra.remoteCode, 'OPENAI_IMAGE_DAILY_CAP_REACHED');
  assert.match(refused.extra.note, /Settings → Providers → OpenAI on that relay/);
  assert.equal(imageCapCreateRefusal({ ...reached, allowedToday: true }, { provider: 'openai' }), null);
});

test('a Qwen Image session is held to Qwen\'s own cap, never OpenAI\'s', () => {
  // OpenAI at its cap, Qwen below its own: the Qwen session goes on.
  assert.equal(imageCapCreateRefusal({ ...reached, qwen: { ...below, configured: true } }, { provider: 'qwen' }), null);
  const refused = imageCapCreateRefusal({ ...below, qwen: { ...reached, configured: true } }, { provider: 'qwen', where: 'This relay' });
  assert.equal(refused.error, 'This relay has reached its daily cap of Qwen image spend: USD 5.20 today of USD 5.00. No session was created.');
  assert.equal(refused.extra.remoteCode, 'QWEN_IMAGE_DAILY_CAP_REACHED');
  assert.match(refused.extra.note, /Settings → Providers → Qwen Image on that relay/);
  // Allowed for today, or a target that says nothing of Qwen (an older OAR): no refusal.
  assert.equal(imageCapCreateRefusal({ ...below, qwen: { ...reached, allowedToday: true, configured: true } }, { provider: 'qwen' }), null);
  assert.equal(imageCapCreateRefusal(below, { provider: 'qwen' }), null);
});

test('a send the target\'s cap refused: OpenAI\'s code and Qwen\'s alike, each with its own place to allow more', () => {
  const openai = imageSendCapRefusal({ remoteBody: { code: 'OPENAI_IMAGE_DAILY_CAP_REACHED', error: 'The daily cap of $5.00 is reached.' } }, { where: 'Relay "studio"' });
  assert.equal(openai.error, 'Relay "studio" refused the image turn: The daily cap of $5.00 is reached. Nothing was sent.');
  assert.equal(openai.extra.remoteCode, 'OPENAI_IMAGE_DAILY_CAP_REACHED');
  assert.match(openai.extra.note, /Settings → Providers → OpenAI/);
  const qwen = imageSendCapRefusal({ remoteBody: { code: 'QWEN_IMAGE_DAILY_CAP_REACHED', error: 'Qwen image spend reached its cap. Nothing was sent.' } });
  assert.equal(qwen.error, 'This relay refused the image turn: Qwen image spend reached its cap. Nothing was sent.');
  assert.equal(qwen.extra.remoteCode, 'QWEN_IMAGE_DAILY_CAP_REACHED');
  assert.match(qwen.extra.note, /Settings → Providers → Qwen Image/);
  assert.match(imageSendCapRefusal({ remoteBody: { code: 'QWEN_IMAGE_DAILY_CAP_REACHED' } }).error, /daily cap of Qwen image spend is reached\. Nothing was sent\./);
  assert.equal(imageSendCapRefusal({ remoteBody: { code: 'SESSION_BUSY', error: 'busy' } }), null);
  assert.equal(imageSendCapRefusal(new Error('socket hang up')), null);
});

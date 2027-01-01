import test from 'node:test';
import assert from 'node:assert/strict';

import { tEn } from './i18n-test-helper.mjs';
import { describeRelayRestartError } from './relay-restart-error.mjs';

test('an HTTP answer is a refusal and names the relay\'s reason', () => {
  assert.deepEqual(
    describeRelayRestartError(Object.assign(new Error('Unauthorized'), { status: 401 })),
    { kind: 'refused', text: tEn('relays.restart.refused', { reason: 'Unauthorized' }) },
  );
  assert.equal(
    describeRelayRestartError({ status: 500, message: '' }).text,
    tEn('relays.restart.refused', { reason: 'HTTP 500' }),
  );
});

test('no answer is not reported as a refusal or as a success', () => {
  const result = describeRelayRestartError(Object.assign(new Error('The relay did not answer in time.'), { status: 0 }));
  assert.equal(result.kind, 'unanswered');
  assert.equal(result.text, tEn('relays.restart.unanswered', { reason: 'The relay did not answer in time.' }));
  assert.equal(describeRelayRestartError(null).kind, 'unanswered');
});

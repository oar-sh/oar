import test from 'node:test';
import assert from 'node:assert/strict';

import { tEn } from './i18n-test-helper.mjs';
import { openAIKeyStateLine } from './openai-key-state.mjs';

test('the key line: untested until a real call, then that call\'s result; nothing without a key', () => {
  assert.equal(openAIKeyStateLine(null), null, 'an older relay sends no lastCall');
  assert.equal(openAIKeyStateLine({ state: 'none' }), null);
  assert.deepEqual(openAIKeyStateLine({ state: 'untested' }), { state: 'untested', text: tEn('images.key.untested') });
  const ok = openAIKeyStateLine({ state: 'ok', source: 'models', at: 'nonsense' });
  assert.deepEqual(ok, { state: 'ok', text: 'Key: the last call to OpenAI worked (model list).' });
  const failed = openAIKeyStateLine({ state: 'failed', source: 'audio', error: 'OpenAI answered: Incorrect API key provided: [key].' });
  assert.deepEqual(failed, { state: 'failed', text: 'Key: the last call to OpenAI failed (audio step): OpenAI answered: Incorrect API key provided: [key].' });
  const text = openAIKeyStateLine({ state: 'failed', source: 'image', at: '2026-12-21T10:05:00.000Z' }).text;
  assert.match(text, /^Key: the last call to OpenAI failed \(image turn, 2026-12-21 \d\d:\d\d\): no reason given$/);
  const when = text.match(/2026-12-21 \d\d:\d\d/)[0];
  const tail = tEn('images.key.tailWhen', { what: tEn('images.key.source.image'), when });
  assert.equal(text, tEn('images.key.failed', { tail, error: tEn('images.key.noReason') }));
});

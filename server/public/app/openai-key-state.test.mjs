import test from 'node:test';
import assert from 'node:assert/strict';

import { openAIKeyStateLine } from './openai-key-state.mjs';

test('the key line: untested until a real call, then that call\'s result; nothing without a key', () => {
  assert.equal(openAIKeyStateLine(null), null, 'an older relay sends no lastCall');
  assert.equal(openAIKeyStateLine({ state: 'none' }), null);
  assert.deepEqual(openAIKeyStateLine({ state: 'untested' }), { state: 'untested', text: 'Key: saved, not tested yet. It is tested by the next model list, image turn or audio step.' });
  const ok = openAIKeyStateLine({ state: 'ok', source: 'models', at: 'nonsense' });
  assert.deepEqual(ok, { state: 'ok', text: 'Key: the last call to OpenAI worked (model list).' });
  const failed = openAIKeyStateLine({ state: 'failed', source: 'audio', error: 'OpenAI answered: Incorrect API key provided: [key].' });
  assert.deepEqual(failed, { state: 'failed', text: 'Key: the last call to OpenAI failed (audio step): OpenAI answered: Incorrect API key provided: [key].' });
  assert.match(openAIKeyStateLine({ state: 'failed', source: 'image', at: '2026-12-21T10:05:00.000Z' }).text, /^Key: the last call to OpenAI failed \(image turn, 2026-12-21 \d\d:\d\d\): no reason given$/);
});

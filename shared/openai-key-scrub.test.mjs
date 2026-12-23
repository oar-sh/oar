import test from 'node:test';
import assert from 'node:assert/strict';

import { OPENAI_KEY_SCRUBBED, scrubOpenAIKey, scrubOpenAIKeyFields } from './openai-key-scrub.mjs';

// An obviously fake key of the sk-proj- shape.
const KEY = 'sk-proj-FAKE0123456789WXYZ';

test('the whole key and each line of a key pasted in pieces', () => {
  assert.equal(scrubOpenAIKey(`Bearer ${KEY} refused`, KEY), `Bearer ${OPENAI_KEY_SCRUBBED} refused`);
  const pasted = 'sk-proj-FAKEfake\nFAKEfake0123456789';
  assert.doesNotMatch(scrubOpenAIKey('got sk-proj-FAKEfake and FAKEfake0123456789', pasted), /FAKEfake/);
});

test('OpenAI\'s masked wrong-key answer loses its prefix and its tail', () => {
  const said = 'Incorrect API key provided: sk-proj-************************************WXYZ. You can find your API key at https://platform.openai.com/account/api-keys.';
  const out = scrubOpenAIKey(said, KEY);
  assert.equal(out, 'Incorrect API key provided: [key]. You can find your API key at https://platform.openai.com/account/api-keys.');
  assert.doesNotMatch(out, /sk-|WXYZ/);
  // Without the configured key the masked form goes as well.
  assert.equal(scrubOpenAIKey(said), out);
  // Shortened forms: an ellipsis or three dots.
  assert.equal(scrubOpenAIKey('key sk-proj-…WXYZ refused', KEY), 'key [key] refused');
  assert.equal(scrubOpenAIKey('key sk-...WXYZ refused', KEY), 'key [key] refused');
});

test('a masked tail alone, and any longer run of the configured key, are cut', () => {
  assert.equal(scrubOpenAIKey('ends in ****WXYZ', KEY), 'ends in [key]');
  assert.equal(scrubOpenAIKey('ends in ****ABCD', KEY), 'ends in ****ABCD', 'another tail is not the key\'s');
  assert.equal(scrubOpenAIKey('prefix FAKE0123456 seen', KEY), 'prefix [key] seen');
  assert.equal(scrubOpenAIKey('short FAKE run', KEY), 'short FAKE run', 'below 8 characters stays');
  // Any whole sk- key, configured or not.
  assert.equal(scrubOpenAIKey('other sk-anotherFakeKey012345 here'), 'other [key] here');
});

test('ordinary text is left alone', () => {
  const text = 'the Realtime connection closed before the speech was done (1006). Loading...done';
  assert.equal(scrubOpenAIKey(text, KEY), text);
  assert.equal(scrubOpenAIKey(null, KEY), '');
});

test('an outcome\'s message, detail and error fields are scrubbed, the rest kept', () => {
  const outcome = { kind: 'refused', status: 401, message: `wrong key ${KEY}`, detail: 'sk-proj-****WXYZ', error: 'fine', usage: { n: 1 } };
  assert.deepEqual(scrubOpenAIKeyFields(outcome, KEY), { kind: 'refused', status: 401, message: 'wrong key [key]', detail: '[key]', error: 'fine', usage: { n: 1 } });
  assert.equal(scrubOpenAIKeyFields(null, KEY), null);
});

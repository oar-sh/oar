import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MESSAGE_SEARCH_SCOPE_STORAGE_KEY,
  SEARCH_SCOPE_CONVERSATION,
  SEARCH_SCOPE_RELAY,
  effectiveSearchScope,
  normalizeSearchScope,
  readSearchScope,
  searchScopePlaceholder,
  storeSearchScope,
} from './message-search-scope.mjs';
import { tEn } from './i18n-test-helper.mjs';

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
  };
}

test('the whole relay until a tab is picked; the tab picked last is kept', () => {
  const storage = memoryStorage();
  assert.equal(readSearchScope(storage), SEARCH_SCOPE_RELAY);
  storeSearchScope(storage, SEARCH_SCOPE_CONVERSATION);
  assert.equal(storage.values.get(MESSAGE_SEARCH_SCOPE_STORAGE_KEY), 'conversation'); // i18n-ignore: the stored scope value, not a text
  assert.equal(readSearchScope(storage), SEARCH_SCOPE_CONVERSATION);
  storeSearchScope(storage, SEARCH_SCOPE_RELAY);
  assert.equal(readSearchScope(storage), SEARCH_SCOPE_RELAY);
});

test('an unknown stored value, no storage or a failing one mean the whole relay', () => {
  assert.equal(readSearchScope(memoryStorage({ [MESSAGE_SEARCH_SCOPE_STORAGE_KEY]: 'everything' })), SEARCH_SCOPE_RELAY);
  assert.equal(readSearchScope(null), SEARCH_SCOPE_RELAY);
  const failing = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); } };
  assert.equal(readSearchScope(failing), SEARCH_SCOPE_RELAY);
  assert.doesNotThrow(() => storeSearchScope(failing, SEARCH_SCOPE_CONVERSATION));
  const storage = memoryStorage();
  storeSearchScope(storage, 'bogus');
  assert.equal(storage.values.get(MESSAGE_SEARCH_SCOPE_STORAGE_KEY), 'relay');
  assert.equal(normalizeSearchScope(undefined), SEARCH_SCOPE_RELAY);
});

test('"This conversation" covers the open chat; with none open the search covers the whole relay', () => {
  assert.deepEqual(effectiveSearchScope(SEARCH_SCOPE_CONVERSATION, 'conv-1'), { scope: 'conversation', conversationId: 'conv-1' }); // i18n-ignore: the scope value, not a text
  assert.deepEqual(effectiveSearchScope(SEARCH_SCOPE_CONVERSATION, ' '), { scope: 'relay', conversationId: '' });
  assert.deepEqual(effectiveSearchScope(SEARCH_SCOPE_CONVERSATION, null), { scope: 'relay', conversationId: '' });
  assert.deepEqual(effectiveSearchScope(SEARCH_SCOPE_RELAY, 'conv-1'), { scope: 'relay', conversationId: '' });
});

test('the field says what it searches', () => {
  assert.equal(searchScopePlaceholder(SEARCH_SCOPE_CONVERSATION), tEn('inbox.search.placeholderConversation'));
  assert.equal(searchScopePlaceholder(SEARCH_SCOPE_RELAY), tEn('inbox.search.placeholderRelay'));
});

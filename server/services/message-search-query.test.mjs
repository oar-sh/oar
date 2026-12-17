import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MESSAGE_SEARCH_MAX_TERMS,
  buildMessageSearchMatchQuery,
  parseMessageSearchQuery,
} from './message-search-query.mjs';

test('several words: each must occur, each matching a word start', () => {
  assert.deepEqual(parseMessageSearchQuery('target  language'), [
    { kind: 'word', text: 'target' },
    { kind: 'word', text: 'language' },
  ]);
  assert.equal(buildMessageSearchMatchQuery('target language'), '"target"* AND "language"*');
});

test('text in double quotes is one exact phrase; words and phrases mix', () => {
  assert.deepEqual(parseMessageSearchQuery('"target language"'), [
    { kind: 'phrase', text: 'target language', open: false },
  ]);
  assert.equal(buildMessageSearchMatchQuery('"target language"'), '"target language"');
  assert.equal(
    buildMessageSearchMatchQuery('switch "target language" to"German  UI"now'),
    '"switch"* AND "target language" AND "to"* AND "German UI" AND "now"*',
  );
});

test('a quote left open while typing is a phrase whose last word is still a word start', () => {
  assert.deepEqual(parseMessageSearchQuery('menu "target lang'), [
    { kind: 'word', text: 'menu' },
    { kind: 'phrase', text: 'target lang', open: true },
  ]);
  assert.equal(buildMessageSearchMatchQuery('menu "target lang'), '"menu"* AND "target lang"*');
  assert.equal(buildMessageSearchMatchQuery('"'), '');
});

test('no OR, NOT, NEAR or other FTS5 syntax: typed operators are only text', () => {
  assert.equal(buildMessageSearchMatchQuery('apple OR pear'), '"apple"* AND "OR"* AND "pear"*');
  assert.equal(buildMessageSearchMatchQuery('NOT apple'), '"NOT"* AND "apple"*');
  assert.equal(buildMessageSearchMatchQuery('NEAR(a b) text:foo ^start'), '"NEAR(a"* AND "b)"* AND "text:foo"* AND "^start"*');
  assert.equal(buildMessageSearchMatchQuery('pre*'), '"pre*"*');
});

test('terms without a letter or digit are left out; empty quotes too', () => {
  assert.deepEqual(parseMessageSearchQuery('-- "" " " && ok'), [{ kind: 'word', text: 'ok' }]);
  assert.equal(buildMessageSearchMatchQuery('-- && ...'), '');
  assert.equal(buildMessageSearchMatchQuery(''), '');
  assert.equal(buildMessageSearchMatchQuery(null), '');
  assert.equal(buildMessageSearchMatchQuery('ab-1234'), '"ab-1234"*');
});

test('umlauts and accents reach FTS5 as typed (its tokenizer folds them); NFC first', () => {
  assert.equal(buildMessageSearchMatchQuery('Schön "Über alles"'), '"Schön"* AND "Über alles"');
  assert.equal(buildMessageSearchMatchQuery('Schön'), '"Schön"*');
  assert.equal(buildMessageSearchMatchQuery('検索 テスト'), '"検索"* AND "テスト"*');
});

test(`at most ${MESSAGE_SEARCH_MAX_TERMS} terms are kept`, () => {
  const words = Array.from({ length: 20 }, (_, i) => `w${i}`);
  const terms = parseMessageSearchQuery(words.join(' '));
  assert.equal(terms.length, MESSAGE_SEARCH_MAX_TERMS);
  assert.equal(terms.at(-1).text, `w${MESSAGE_SEARCH_MAX_TERMS - 1}`);
});

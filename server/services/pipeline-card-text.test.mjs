import test from 'node:test';
import assert from 'node:assert/strict';

import { CARD_LIMITS, GATE_NOTE_ROOM, cardDetail, clipNoted } from './pipeline-card-text.mjs';
import * as segments from './pipeline-segments.mjs';

const MARKER = /…\n\[clipped: (\d+) of (\d+) characters shown\]$/;

test('clipNoted: exactly max stays whole; one more is cut with the marker, never past max', () => {
  const exact = 'e'.repeat(2000);
  assert.equal(clipNoted(exact, 2000), exact);
  const over = clipNoted(`${exact}f`, 2000);
  assert.equal(over.length <= 2000, true);
  const [, shown, all] = over.match(MARKER);
  assert.deepEqual([Number(all), over.startsWith('e'.repeat(Number(shown)))], [2001, true]);
  assert.equal(over.length, 2000, 'the marker fills the room that is left');
});

test('clipNoted: the cut never leaves half of a surrogate pair', () => {
  const max = 100;
  // Where a plain text is cut at this max, put an emoji across the cut.
  const keep = clipNoted('a'.repeat(500), max).match(MARKER)[1] * 1;
  for (const shift of [0, 1]) {
    const value = `${'a'.repeat(keep - 1 + shift)}😀${'b'.repeat(500)}`;
    const cut = clipNoted(value, max);
    const body = cut.replace(MARKER, '');
    assert.equal(/[\uD800-\uDBFF]$/.test(body), false, `no lone high surrogate (shift ${shift})`);
    assert.equal(body.isWellFormed(), true);
    assert.equal(cut.length <= max, true);
    assert.equal(value.startsWith(body), true);
  }
});

test('cardDetail: a long note after a short text keeps its end visible; a long text and a long note share the room, each with its marker', () => {
  assert.equal(cardDetail('body', ''), 'body');
  assert.equal(cardDetail('', 'note'), 'note');
  assert.equal(cardDetail('body', 'note'), 'body\n\nnote');
  const note = `Why: ${'n'.repeat(1495)}`;
  const short = cardDetail('board: b1', note);
  assert.equal(short, `board: b1\n\n${note}`, 'whole while both fit');
  const text = 't'.repeat(1500);
  const both = cardDetail(text, note);
  assert.equal(both.length <= CARD_LIMITS.detail, true);
  const [head, tail] = both.split('\n\n');
  assert.equal(head, text, 'a gate text kept under its room stays whole');
  assert.match(tail, MARKER);
  assert.equal(tail.length, GATE_NOTE_ROOM - 2);
  assert.ok(tail.startsWith('Why: n'));
  const long = cardDetail('t'.repeat(3000), note);
  assert.equal(long.length <= CARD_LIMITS.detail, true);
  const [longHead, longTail] = long.split('\n\n');
  assert.match(longHead, MARKER);
  assert.match(longTail, MARKER);
  assert.equal(cardDetail('', 'x'.repeat(2500)).length <= CARD_LIMITS.detail, true);
});

test('pipeline-segments still answers clipNoted and GATE_NOTE_ROOM', () => {
  assert.equal(segments.clipNoted, clipNoted);
  assert.equal(segments.GATE_NOTE_ROOM, GATE_NOTE_ROOM);
});
